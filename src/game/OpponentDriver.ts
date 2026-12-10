// AI driver of one opponent car: follows the track's racing line (RacingLine.ts) as fast as its skill and its car
// allow, avoids the other cars, and gets itself out of trouble. Owner: integration (opponents).
//
// Speed: from the line's curvature and the grip under the wheels (read from the live ground, so dug-in packed lines
// and mud matter), with a braking pass backwards along the line. Steering: pure pursuit towards a point ahead on the
// line, shifted sideways by the current lateral offset (overtaking / making room). Skill (0..1) sets how much of
// the available grip the driver dares to use, how late it brakes, how precisely it steers (noise), how often it
// misjudges a corner, how it treats the throttle (wheelspin) and how early it reacts to traffic. Every driver also
// has a small personal deviation from the line, so a field does not drive nose to tail on one rail.
import * as THREE from 'three';
import { clamp } from '../core/math';
import type { ControlInput } from '../core/types';
import type { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { CAR_WIDTH } from '../track/trackGeom';
import type { RacingLine } from './RacingLine';
import { arcFree, arcHit, pathClearOfCars, planDetour, planInfo, planSlotFree, type ClearanceField, type DetourPath } from './Detour';

/** where another car is relative to the line (filled by Opponents once per tick) */
export interface CarOnLine {
  /** line index nearest to the car, distance along the line (m), lateral offset (m, + right) */
  idx: number;
  s: number;
  off: number;
  /** speed along the line (m/s) */
  v: number;
  x: number;
  z: number;
  /** horizontal heading (unit vector) */
  hx: number;
  hz: number;
  /** an opponent manoeuvring round a stopped car (wait behind it rather than go round it as well) */
  busy: boolean;
}

/** surface grip the planner's accelerations are given for (pristine dirt patch, like the autopilot) */
const MU_REF = 0.86;
/** lateral distance (m) between car centres the driver wants when side by side / passing */
const SIDE = CAR_WIDTH + 0.16;
/** half-width and half-length (m) of a car's footprint (wheels, bumpers) */
const HALF_W = 0.215;
const HALF_L = 0.29;
/** a car slower than this (m/s) counts as stopped: a detour goes round it */
const SLOW = 1.2;

export class OpponentDriver {
  /** 0 (beginner) .. 1 (ace) */
  skill = 0.6;
  /** top speed of the car (m/s) and its grip factor relative to the reference car */
  vTop = 15;
  grip = 1;
  /** line index the car is at, laps driven (curiosity only) */
  idx = 0;
  laps = 0;
  /** tests / tuning: last lap times (s), times put back on the line (stuck), times it had to back out blindly */
  readonly lapTimes: number[] = [];
  rescues = 0;
  /** times righted after a roll (in place) */
  rights = 0;
  reverses = 0;
  private lapT0 = -1;
  /** what the driver is doing (debug / tests) */
  mode: 'race' | 'follow' | 'pass' | 'reverse' | 'rescue' | 'detour' = 'race';
  /** tests / tuning: detours planned, planner failures, slowest plan (ms) */
  detours = 0;
  planFailures = 0;
  planMsMax = 0;

  private line: RacingLine | null = null;
  private profile = new Float32Array(0);
  private mu = new Float32Array(0);
  /** per-corner misjudgement factors, re-rolled every lap */
  private slip = new Float32Array(0);
  private muCursor = 0;
  private profileT = 0;
  private offset = 0;
  private offsetT = 0;
  private integ = 0;
  private clock = 0;
  private stuckT = 0;
  private reverseT = 0;
  private reverseSteer = 0;
  private attempts = 0;
  private attemptT0 = -1e9;
  private flippedT = 0;
  /** time spent pushing hard without moving at all (s) */
  private lockT = 0;
  private trafficT = 0;
  private followV = Infinity;
  /** time spent stuck behind a slow car (s) */
  private blockedT = 0;

  // ---- detour round a stopped car (see Detour.ts) ----
  private field: ClearanceField | null = null;
  private path: DetourPath | null = null;
  /** path point the car has reached; time without progress (s); time to the next check against the cars (s) */
  private pIdx = 0;
  private pStallT = 0;
  private pCheckT = 0;
  private pInteg = 0;
  /** the detour goes round a car (aborted when that car has gone) */
  private pForCar = false;
  /** line index of a stopped car to go round (-1: none), set by traffic() */
  private wantPast = -1;
  private planCool = 0;
  /** failed detours in a row (planner found nothing / the car did not get along it) */
  private fails = 0;
  private readonly boxes: CarOnLine[] = [];
  private readonly fwd = new THREE.Vector3();
  /** personal line: amplitude (m), waves per lap, phase */
  private readonly pers: [number, number, number];
  private readonly noisePh: [number, number, number];
  private seed: number;

  /** vertical curvature of the ground along the line (1/m, + = crest): jumps */
  private crest = new Float32Array(0);
  /** at jump crests: sin(2 x take-off angle) and the run-out (m) to the next corner (0 elsewhere) */
  private jumpSin = new Float32Array(0);
  private runout = new Float32Array(0);

  constructor(
    readonly id: number,
    private readonly surfaceMu: (x: number, z: number) => number,
    private readonly heightAt: (x: number, z: number) => number = () => 0,
  ) {
    this.seed = 1234567 + id * 7919;
    this.pers = [this.rand(), 1 + Math.floor(this.rand() * 3), this.rand() * Math.PI * 2];
    this.noisePh = [this.rand() * 10, this.rand() * 10, this.rand() * 10];
  }

  private rand(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  setLine(line: RacingLine | null, field: ClearanceField | null = null): void {
    this.line = line;
    this.field = field;
    const n = line?.n ?? 0;
    this.profile = new Float32Array(n);
    this.mu = new Float32Array(n).fill(MU_REF);
    this.slip = new Float32Array(n).fill(1);
    this.crest = new Float32Array(n);
    this.jumpSin = new Float32Array(n);
    this.runout = new Float32Array(n);
    if (line) {
      for (let i = 0; i < n; i++) this.mu[i] = this.sampleMu(i);
      this.measureCrests();
      this.rollMistakes();
      this.computeProfile();
    }
    this.reset();
  }

  /** forget the running manoeuvres (placed on the grid) */
  reset(idx = 0): void {
    this.idx = idx;
    this.offset = 0;
    this.offsetT = 0;
    this.integ = 0;
    this.stuckT = this.reverseT = this.flippedT = this.lockT = 0;
    this.attempts = 0;
    this.followV = Infinity;
    this.blockedT = 0;
    this.path = null;
    this.wantPast = -1;
    this.planCool = 0;
    this.fails = 0;
    this.reverseT = 0;
    this.mode = 'race';
    this.lapT0 = -1;
  }

  /** manoeuvring round a stopped car (others wait behind rather than go round it as well) */
  get busy(): boolean {
    return this.path !== null || this.reverseT > 0;
  }

  /** the car's capabilities changed (settings): plan again */
  replan(): void {
    if (this.line) this.computeProfile();
  }

  /** lateral acceleration (m/s^2) the driver uses at reference grip (an ace ~80 % of what the tyres give) */
  private get aLat(): number {
    return (3.8 + 3.0 * this.skill) * this.grip;
  }

  private get aBrake(): number {
    return (3.4 + 3.2 * this.skill) * this.grip;
  }

  private sampleMu(i: number): number {
    const L = this.line!;
    const h = 0.18;
    const rx = -L.tz[i], rz = L.tx[i];
    const m = 0.5 * (this.surfaceMu(L.x[i] + rx * h, L.z[i] + rz * h) + this.surfaceMu(L.x[i] - rx * h, L.z[i] - rz * h));
    return clamp(Number.isFinite(m) ? m : MU_REF, 0.35, 1.15);
  }

  /** Vertical curvature of the ground along the line (smoothed over ~0.5 m): where the car would take off. */
  private measureCrests(): void {
    const L = this.line!;
    const n = L.n;
    const ds = L.length / n;
    const h = new Float32Array(n);
    for (let i = 0; i < n; i++) h[i] = this.heightAt(L.x[i], L.z[i]);
    const w = (i: number) => ((i % n) + n) % n;
    for (let i = 0; i < n; i++) {
      // second derivative over +-2 points, negated: + on a crest
      this.crest[i] = -(h[w(i - 2)] - 2 * h[i] + h[w(i + 2)]) / (4 * ds * ds);
    }
    // jumps: the steepest climb over the 1.5 m before a crest (take-off angle) and the straight-ish run after it
    const back = Math.max(2, Math.round(1.5 / ds));
    for (let i = 0; i < n; i++) {
      if (this.crest[i] < 0.25) continue;
      let slope = 0;
      for (let k = 1; k <= back; k++) slope = Math.max(slope, (h[w(i - k + 1)] - h[w(i - k)]) / ds);
      if (slope < 0.08) continue;
      const th = Math.atan(slope);
      let run = 0;
      for (let k = 1; k < n && run < 12; k++) {
        if (Math.abs(L.k[w(i + k)]) > 0.15) break;
        run += ds;
      }
      this.jumpSin[i] = Math.sin(2 * th);
      this.runout[i] = run;
    }
  }

  /** beginners misjudge corners: entry speed off by a few % (re-rolled each lap, smooth along the line) */
  private rollMistakes(): void {
    const L = this.line!;
    const spread = 0.13 * (1 - this.skill) * (1 - this.skill) + 0.01;
    const knots = Math.max(4, Math.round(L.length / 6));
    const vals: number[] = [];
    for (let k = 0; k < knots; k++) vals.push(1 + spread * (this.rand() * 1.6 - 0.6));
    for (let i = 0; i < L.n; i++) {
      const f = (i / L.n) * knots;
      const a = Math.floor(f) % knots;
      const t = f - Math.floor(f);
      const s = t * t * (3 - 2 * t);
      this.slip[i] = vals[a] * (1 - s) + vals[(a + 1) % knots] * s;
    }
  }

  private computeProfile(): void {
    const L = this.line!;
    const n = L.n;
    const P = this.profile;
    const aLat = this.aLat;
    for (let i = 0; i < n; i++) {
      const g = this.mu[i] / MU_REF;
      let vk = Math.sqrt((aLat * g) / Math.max(Math.abs(L.k[i]), 1e-3)) * this.slip[i];
      // a crest throws the car into the air above sqrt(g / curvature): beginners take jumps gently, aces fly — but
      // land before the next corner (flight ~ v^2 sin(2 angle) / g; an ace uses more of the run-out)
      const c = this.crest[i];
      if (c > 0.25) {
        vk = Math.min(vk, Math.sqrt(9.81 / c) * (1.3 + 1.3 * this.skill));
        if (this.jumpSin[i] > 0) vk = Math.min(vk, Math.sqrt(((0.3 + 0.2 * this.skill) * this.runout[i] * 9.81) / this.jumpSin[i]));
      }
      P[i] = Math.min(this.vTop, vk);
    }
    // braking: going backwards, a point may only be as fast as allows braking down to the next one (twice round)
    const ds = L.length / n;
    const aB = this.aBrake;
    for (let pass = 0; pass < 2; pass++) {
      for (let k = n - 1; k >= 0; k--) {
        const j = (k + 1) % n;
        const lim = Math.sqrt(P[j] * P[j] + 2 * aB * (this.mu[k] / MU_REF) * ds);
        if (lim < P[k]) P[k] = lim;
      }
    }
  }

  /** room (m) to the right (+) and left (-) of the line over the next `ahead` metres from index i */
  private roomAhead(i: number, ahead: number): [number, number] {
    const L = this.line!;
    const m = Math.max(1, Math.round(ahead / (L.length / L.n)));
    let r = Infinity, l = Infinity;
    for (let k = 0; k <= m; k++) {
      const j = (i + k) % L.n;
      if (L.right[j] < r) r = L.right[j];
      if (L.left[j] < l) l = L.left[j];
    }
    return [r, l];
  }

  /**
   * Controls for this tick. `me`: where this car is on the line; `others`: every other car (player first).
   * `rescue(x, z, yaw)` puts the car on its wheels at a spot (no other car there).
   */
  drive(car: VehiclePhysics, me: CarOnLine, others: CarOnLine[], dt: number, out: ControlInput, rescue: (x: number, z: number, yaw: number) => void): ControlInput {
    out.handbrake = false;
    const L = this.line;
    if (!L) {
      out.throttle = 0;
      out.steer = 0;
      return out;
    }
    this.clock += dt;
    const n = L.n;
    const s = car.state;
    const p = s.position;
    if (me.idx < this.idx && this.idx - me.idx > n / 2) {
      this.laps++;
      if (this.lapT0 >= 0) {
        this.lapTimes.push(+(this.clock - this.lapT0).toFixed(2));
        if (this.lapTimes.length > 20) this.lapTimes.shift();
      }
      this.lapT0 = this.clock;
      this.rollMistakes();
      this.computeProfile();
    }
    this.idx = me.idx;
    const i = me.idx;
    // keep the grip along the line current (ruts, mud), re-plan twice a second
    for (let k = 0; k < 3; k++) {
      this.mu[this.muCursor] = this.sampleMu(this.muCursor);
      this.muCursor = (this.muCursor + 1) % n;
    }
    this.profileT -= dt;
    if (this.profileT <= 0) {
      this.profileT = 0.5;
      this.computeProfile();
    }

    // ---- on its side / roof: a marshal puts it back on its wheels (like the player's R) ----
    const q = s.quaternion;
    const upY = 1 - 2 * (q.x * q.x + q.z * q.z);
    this.flippedT = upY < 0.3 ? this.flippedT + dt : 0;
    if (this.flippedT > 1.6) return this.putBack(i, out, rescue, p.x, p.z);
    // caught on something (riding on another car, wedged): trying hard either way and not moving at all for long
    const vGround = Math.hypot(s.velocity.x, s.velocity.z);
    if (Math.abs(out.throttle) > 0.5 && vGround < 0.15) this.lockT += dt;
    else if (vGround > 0.3) this.lockT = 0;
    if (this.lockT > 5) return this.putBack(i, out, rescue);

    const speed = s.forwardSpeed;
    const v = Math.abs(speed);

    // ---- on a planned detour round a stopped car ----
    this.planCool -= dt;
    if (this.path) {
      if (this.followPath(car, me, others, dt, out)) return out;
      if (this.fails >= 4) return this.putBack(i, out, rescue);
    }

    // ---- traffic (30 Hz): pass on the side with room, else follow; keep apart when side by side ----
    this.trafficT -= dt;
    if (this.trafficT <= 0) {
      this.trafficT = 1 / 30;
      this.traffic(me, others);
    }
    // stuck behind a stopped car with no room beside it on the line: plan a way round it
    if (this.wantPast >= 0 && this.planCool <= 0) {
      if (this.startDetour(car, me, others, this.wantPast, true) && this.followPath(car, me, others, dt, out)) return out;
      if (this.fails >= 4) return this.putBack(i, out, rescue);
    }
    // personal line: a gentle wave around the racing line (bigger for beginners)
    const pAmp = (0.06 + 0.22 * (1 - this.skill)) * this.pers[0];
    const pOff = pAmp * Math.sin((L.s[i] / L.length) * Math.PI * 2 * this.pers[1] + this.pers[2]);
    let target = this.offsetT + pOff;
    const [rr, rl] = this.roomAhead(i, 1 + v * 0.4);
    target = clamp(target, -rl, rr);
    // lateral moves are gradual (at least ~1.2 m/s sideways, a gentle slope at speed)
    const step = Math.max(1.2, 0.3 * v) * dt;
    this.offset += clamp(target - this.offset, -step, step);
    this.offset = clamp(this.offset, -L.left[i], L.right[i]);

    // ---- steering: pure pursuit towards the (offset) line ahead ----
    const look = 0.75 + 0.21 * v + 0.3 * (1 - this.skill);
    let j = i;
    let d = 0;
    const ds = L.length / n;
    while (d < look) {
      j = (j + 1) % n;
      d += ds;
    }
    const o = clamp(this.offset, -L.left[j], L.right[j]);
    const tx = L.x[j] - L.tz[j] * o;
    const tz = L.z[j] + L.tx[j] * o;
    this.fwd.set(0, 0, -1).applyQuaternion(q);
    const fx = this.fwd.x, fz = this.fwd.z;
    const fl = Math.hypot(fx, fz) || 1;
    const dx = tx - p.x, dz = tz - p.z;
    const lat = (dx * -fz + dz * fx) / fl; // + = target to the right
    const lon = (dx * fx + dz * fz) / fl;
    const L2 = Math.max(0.25, dx * dx + dz * dz);
    const kappa = (2 * lat) / L2;
    const lim = Math.max(0.05, car.steerLimit(v));
    let steer = Math.atan(kappa * 0.36) / lim;
    if (lon < 0) steer = Math.sign(lat || 1);
    // a beginner's hands are not steady
    const nAmp = 0.1 * (1 - this.skill) ** 1.5;
    if (nAmp > 0) {
      const t = this.clock;
      steer += nAmp * (Math.sin(t * 1.7 + this.noisePh[0]) * 0.6 + Math.sin(t * 3.9 + this.noisePh[1]) * 0.3 + Math.sin(t * 7.3 + this.noisePh[2]) * 0.1);
    }

    // ---- slides: catch them with counter-steer (an ace early and firmly, a beginner late and weakly) ----
    const vx = s.velocity.x, vz = s.velocity.z;
    const vh = Math.hypot(vx, vz);
    let beta = 0;
    if (vh > 1.5 && lon >= 0) beta = Math.atan2((fx * vz - fz * vx) / fl, (fx * vx + fz * vz) / fl); // + = sliding right
    const catchW = clamp((Math.abs(beta) - 0.14) / 0.25, 0, 1) * (0.35 + 0.65 * this.skill);
    if (catchW > 0 && Math.abs(beta) < 1.6) steer = steer * (1 - catchW) + clamp(beta / lim, -1, 1) * catchW;
    // in the air: wheels straight, a little throttle keeps the nose level for the landing
    if (s.airborne) steer *= 0.2 * (1 - this.skill);

    // ---- slow and turned across the line (after squeezing past a car, a spin): don't drive the arc into a tree or
    // into a stopped car (pushing it, climbing onto it) ----
    let guardV = Infinity;
    if (this.field && !s.airborne && speed > -0.2 && v < 5) {
      const wb = car.spec.wheelbase;
      // how far ahead: obstacles a little further than cars (a car next to the line is passed close by on purpose)
      const d = 0.35 + 0.35 * v;
      const dCar = 0.3 + 0.2 * v;
      const k = Math.tan(clamp(steer, -1, 1) * lim) / wb;
      this.refreshBoxes(others);
      const free = arcFree(this.field, p.x, p.z, me.hx, me.hz, k, d, this.boxes);
      if (free < (arcHit.car >= 0 ? dCar : d)) {
        const blockCar = arcHit.car >= 0 ? this.boxes[arcHit.car] : null;
        // the tightest turn either way at a crawl (the servo's full range)
        const kl = Math.tan(car.steerLimit(0.8)) / wb;
        const dr = arcFree(this.field, p.x, p.z, me.hx, me.hz, kl, d, this.boxes);
        const dl = arcFree(this.field, p.x, p.z, me.hx, me.hz, -kl, d, this.boxes);
        if (dr >= d || dl >= d) {
          steer = dr >= d && (dl < d || steer >= 0) ? 1 : -1;
          guardV = 1;
        } else {
          guardV = 0;
          // boxed in: a planned way out (backwards first; past the stopped car if that is what is in the way)
          if (v < 0.4 && this.planCool <= 0 && this.startDetour(car, me, others, blockCar ? blockCar.idx : i, !!blockCar) && this.followPath(car, me, others, dt, out)) return out;
          if (this.fails >= 4) return this.putBack(i, out, rescue);
        }
      }
    }

    // ---- speed: the profile a little ahead (reaction), capped when following ----
    let vT = Infinity;
    const react = Math.max(2, Math.round((0.15 + 0.25 * (1 - this.skill)) * Math.max(v, 2) / ds));
    for (let k = 0; k <= react; k++) vT = Math.min(vT, this.profile[(i + k) % n]);
    // off the line (pushed wide, recovering): slower until back on it
    const offLine = Math.abs(me.off - this.offset);
    if (offLine > 0.5) vT *= clamp(1.25 - offLine * 0.5, 0.45, 1);
    if (this.followV < vT) vT = this.followV;
    if (guardV < vT) vT = guardV;
    // turning back to the line much tighter than the line itself (after going round a car, pushed off it): not faster
    // than that turn allows, or the arc widens into whatever is beside the line
    const kAbs = Math.abs(kappa);
    if (kAbs > 0.25) vT = Math.min(vT, Math.max(1.2, Math.sqrt((this.aLat * 1.2 * this.mu[i]) / MU_REF / kAbs)));
    let thr: number;
    const err = vT - v;
    if (err < -0.25) {
      thr = -clamp(-err * (0.8 + 0.7 * this.skill), 0.15, 1);
      this.integ = Math.max(0, this.integ - dt);
    } else {
      this.integ = clamp(this.integ + err * dt * 0.6, -0.2, 0.6);
      thr = clamp(0.9 * err + this.integ + 0.12, 0, 1);
    }
    // wheelspin: a skilled driver feathers the throttle, a beginner keeps his foot in
    let slip = 0;
    for (const w of s.wheels) slip += w.omega * car.spec.wheelRadius - speed;
    slip /= 4;
    if (thr > 0 && slip > 1.2) thr *= 1 - 0.55 * this.skill * clamp((slip - 1.2) / 2, 0, 1);
    // a sliding tail: ease off; in the air: neutral-ish throttle
    if (thr > 0 && Math.abs(beta) > 0.3) thr *= 1 - 0.5 * (0.3 + 0.7 * this.skill) * clamp((Math.abs(beta) - 0.3) / 0.4, 0, 1);
    // told to stand (behind a stopped car, boxed in): stand, don't creep
    if (vT <= 0.01 && v < 0.5) thr = Math.min(thr, 0);
    if (s.airborne) thr = 0.3;

    // ---- stuck: back out, then try again; repeatedly stuck -> put back on the line ----
    if (this.reverseT > 0) {
      this.reverseT -= dt;
      if (this.reverseT < 0.7 && v < 0.1) this.reverseT = 0;
      this.mode = 'reverse';
      out.throttle = -0.65;
      out.steer = this.reverseSteer;
      return out;
    }
    if (thr > 0.3 && v < 0.25) this.stuckT += dt;
    else this.stuckT = Math.max(0, this.stuckT - dt * 2);
    if (this.stuckT > 1.3) {
      this.stuckT = 0;
      if (this.clock - this.attemptT0 > 10) {
        this.attempts = 0;
        this.attemptT0 = this.clock;
      }
      if (++this.attempts > 3) return this.putBack(i, out, rescue);
      // a planned way out (round the car in front, if that is what stops it); else back out blindly
      const front = this.carInFront(me, others);
      if (this.planCool <= 0 && this.startDetour(car, me, others, front ? front.idx : i, !!front) && this.followPath(car, me, others, dt, out)) return out;
      this.reverseT = 1.3;
      this.reverses++;
      this.reverseSteer = lat >= 0 ? -1 : 1;
      out.throttle = -0.65;
      out.steer = this.reverseSteer;
      return out;
    }
    out.throttle = thr;
    out.steer = clamp(steer, -1, 1);
    return out;
  }

  /** Decide the lateral target and a speed cap from the cars around. */
  private traffic(me: CarOnLine, others: CarOnLine[]): void {
    const L = this.line!;
    const len = L.length;
    const n = L.n;
    const ds0 = len / n;
    const v = Math.max(0, me.v);
    // awareness: an ace looks further ahead and reacts earlier; everybody sees a stopped car in time to stop
    const look = Math.max(1.2 + v * (0.35 + 0.45 * this.skill), (v * v) / (2 * 0.6 * this.aBrake) + 2);
    let wantOff = 0;
    let follow = Infinity;
    let passing = false;
    let pushSide = 0;
    let blocker: CarOnLine | null = null;
    let holding = false;
    let waiting = false;
    /** the nearest stopped car ahead near the line (jump caution), line index and distance */
    let stopIdx = -1;
    let stopDs = Infinity;
    for (const c of others) {
      let ds = c.s - me.s;
      if (ds > len / 2) ds -= len;
      else if (ds < -len / 2) ds += len;
      const dOff = c.off - this.offset;
      if (c.v < SLOW && ds > 0.3 && ds < stopDs && Math.abs(c.off) < 1.2) {
        stopDs = ds;
        stopIdx = c.idx;
      }
      // the other car's footprint along / across the line (a car standing crossways takes more of the width)
      const ct = Math.min(1, Math.abs(c.hx * L.tx[c.idx] + c.hz * L.tz[c.idx]));
      const cs = Math.sqrt(1 - ct * ct);
      const side = HALF_W + ct * HALF_W + cs * HALF_L + 0.14;
      const lonHalf = ct * HALF_L + cs * HALF_W;
      if (ds > 0.3 && ds < look && Math.abs(dOff) >= side && Math.abs(dOff) < side + 0.35 && v - c.v > -0.3 && !passing && pushSide === 0) {
        // beside my line just clear of it (I moved over to pass it): hold this line until past it
        wantOff = this.offsetT;
        holding = true;
      }
      if (ds > 0.3 && ds < look && Math.abs(dOff) < side) {
        // a car ahead on (or near) my line
        const closing = v - c.v;
        if (closing > -0.3) {
          const [rr, rl] = this.roomAhead(me.idx, ds + 2.5);
          const goRight = c.off + side;
          const goLeft = c.off - side;
          const okR = goRight <= rr;
          const okL = -goLeft <= rl;
          // a car going round a stopped one (busy): wait behind it, out of its way
          if (c.busy) {
            const cap = Math.max(0, Math.min(c.v, 0) + (ds - (HALF_L + lonHalf + 1.1)) * 1.5);
            if (cap < follow) follow = cap;
            waiting = true;
            continue;
          }
          if (okR || okL) {
            // the side with room nearest to where I am (prefer the inside of the coming corner on a tie)
            const kAhead = L.k[(me.idx + Math.round(3 / ds0)) % n];
            let right = okR && (!okL || Math.abs(goRight - this.offset) < Math.abs(goLeft - this.offset));
            if (okR && okL && Math.abs(Math.abs(goRight - this.offset) - Math.abs(goLeft - this.offset)) < 0.15) right = kAhead > 0;
            wantOff = right ? goRight : goLeft;
            passing = true;
          }
          if (!passing || ds < HALF_L + lonHalf + 0.3) {
            // no room (or too close to dive past): keep a gap (more behind a stopped car: room to go round it), and
            // brake in time for it
            const gap = HALF_L + lonHalf + (c.v < SLOW ? 0.45 + 0.2 * (1 - this.skill) : 0.17 + 0.25 * (1 - this.skill));
            const cv = Math.max(0, c.v);
            const room = ds - gap;
            const cap = room <= 0 ? Math.max(0, cv + room * 2) : Math.min(cv + room * 2.2, Math.sqrt(cv * cv + 2 * 0.6 * this.aBrake * room));
            if (cap < follow) {
              follow = cap;
              blocker = c;
            }
          }
        }
      } else if (Math.abs(ds) <= 0.7 && Math.abs(dOff) < SIDE) {
        // side by side: make room
        pushSide += dOff >= 0 ? -(SIDE - Math.abs(dOff)) : SIDE - Math.abs(dOff);
      }
    }
    // stuck behind a stopped / crawling car with no room beside it on the line: after a moment (beginners hesitate
    // longer) plan a way round it (drive() does, Detour.ts)
    if (blocker && blocker.v < SLOW) this.blockedT += 1 / 30;
    else this.blockedT = Math.max(0, this.blockedT - 2 / 30);
    this.wantPast = blocker && !waiting && blocker.v < SLOW && this.blockedT > 0.3 + 0.9 * (1 - this.skill) ? blocker.idx : -1;
    if (pushSide !== 0) wantOff = this.offset + pushSide;
    this.offsetT = passing || holding || pushSide !== 0 ? wantOff : this.offsetT * 0.92;
    // a stopped car just beyond a crest (a jump): stay on the ground there, don't land on it
    if (stopIdx >= 0 && stopDs < look + 6) {
      const lim = this.crestLimit(me.idx, stopIdx);
      if (lim < follow) follow = lim;
    }
    if (waiting) this.blockedT = 0;
    this.followV = follow;
    this.mode = follow < Infinity && !passing ? 'follow' : passing ? 'pass' : 'race';
  }

  /**
   * Stuck: back on the line a little ahead. On its roof (`atX`, `atZ` given): righted where it lies, facing along
   * the line.
   */
  /**
   * Speed (m/s) to drive now so the car stays on the ground over the crests between line index `from` and `to`
   * (braking for them in time); Infinity without crests.
   */
  private crestLimit(from: number, to: number): number {
    const L = this.line!;
    const n = L.n;
    const ds = L.length / n;
    const aB = 0.6 * this.aBrake;
    let lim = Infinity;
    for (let k = 1, j = (from + 1) % n; j !== to && k < n; k++, j = (j + 1) % n) {
      const c = this.crest[j];
      if (c > 0.05) {
        const vc = Math.sqrt(9.81 / c) * 0.7;
        const v = Math.sqrt(vc * vc + 2 * aB * k * ds);
        if (v < lim) lim = v;
      }
    }
    return lim;
  }

  /** the nearest car just in front of this one (touching or nearly), or null */
  private carInFront(me: CarOnLine, others: CarOnLine[]): CarOnLine | null {
    const len = this.line!.length;
    let best: CarOnLine | null = null;
    let bd = Infinity;
    for (const c of others) {
      let ds = c.s - me.s;
      if (ds > len / 2) ds -= len;
      else if (ds < -len / 2) ds += len;
      const d = Math.hypot(c.x - me.x, c.z - me.z);
      if (ds > -0.15 && d < 1.0 && d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  /**
   * Plan a detour from where the car is to the racing line past line index `pastIdx` (a stopped car there), keeping
   * clear of the slow cars. True when there is one (then followed by followPath).
   */
  private startDetour(car: VehiclePhysics, me: CarOnLine, others: CarOnLine[], pastIdx: number, forCar: boolean): boolean {
    const L = this.line!;
    this.wantPast = -1;
    if (!this.field) return false;
    // another car planned a moment ago: try again shortly (no two searches in one frame)
    if (!planSlotFree()) {
      this.planCool = 0.05;
      return false;
    }
    const n = L.n;
    const ds = L.length / n;
    if ((pastIdx - me.idx + n) % n > n / 2) pastIdx = me.idx;
    this.refreshBoxes(others);
    const q = car.state.quaternion;
    const hx = -2 * (q.x * q.z + q.w * q.y), hz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const hl = Math.hypot(hx, hz) || 1;
    // the tightest turn it can make (a little margin for the servo and the tyres)
    const kMax = (Math.tan(car.steerLimit(0)) / car.spec.wheelbase) * 0.8;
    const p = car.state.position;
    const t0 = performance.now();
    let path: DetourPath | null = null;
    for (const past of [1.4, 2.8]) {
      const a = (pastIdx + Math.round(past / ds)) % n;
      const b = (a + Math.round(1.5 / ds)) % n;
      path = planDetour(this.field, L, p.x, p.z, hx / hl, hz / hl, a, b, kMax, this.boxes);
      // (a search that ran out of time is not followed by another one at once: try again in a moment)
      if (path || planInfo.timedOut) break;
    }
    const ms = performance.now() - t0;
    if (ms > this.planMsMax) this.planMsMax = ms;
    if (!path) {
      this.planCool = 0.8;
      this.planFailures++;
      this.fails++;
      return false;
    }
    this.path = path;
    this.pIdx = 0;
    this.pStallT = 0;
    this.pCheckT = 0.25;
    this.pInteg = 0;
    this.pForCar = forCar;
    this.detours++;
    this.mode = 'detour';
    return true;
  }

  /** the cars a detour keeps clear of: the slow ones (live objects, they keep their places updated) */
  private refreshBoxes(others: CarOnLine[]): void {
    this.boxes.length = 0;
    for (const c of others) if (Math.abs(c.v) < 1.5) this.boxes.push(c);
  }

  /** last point of the stretch driven in one gear, from path point k */
  private static segEnd(P: DetourPath, k: number): number {
    const gear = P.dir[Math.min(k + 1, P.n - 1)];
    let e = Math.min(k + 1, P.n - 1);
    while (e + 1 < P.n && P.dir[e + 1] === gear) e++;
    return e;
  }

  /** the detour is over (done, given up, or to be planned again): back to racing from where the car is */
  private endPath(me: CarOnLine, how: 'done' | 'failed' | 'replan'): false {
    const L = this.line!;
    this.path = null;
    this.mode = 'race';
    if (how === 'done') {
      this.fails = 0;
      this.attempts = 0;
    } else if (how === 'failed') {
      this.fails++;
      this.planCool = 0.3;
    }
    this.offset = clamp(me.off, -L.left[me.idx], L.right[me.idx]);
    this.offsetT = 0;
    this.blockedT = 0;
    this.stuckT = 0;
    this.integ = 0;
    return false;
  }

  /**
   * Drive along the planned detour: pure pursuit on its points, forwards or backwards as planned, slowly. False when
   * the detour is over (finished, the stopped car drove off, or it failed): the caller drives normally.
   */
  private followPath(car: VehiclePhysics, me: CarOnLine, others: CarOnLine[], dt: number, out: ControlInput): boolean {
    const P = this.path!;
    const L = this.line!;
    const s = car.state;
    const p = s.position;
    let e = OpponentDriver.segEnd(P, this.pIdx);
    // progress: the nearest point of this gear's stretch (looking a little ahead)
    let best = this.pIdx, bd = Infinity;
    for (let k = this.pIdx; k <= Math.min(e, this.pIdx + 10); k++) {
      const d = (P.x[k] - p.x) ** 2 + (P.z[k] - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    if (best > this.pIdx) {
      this.pIdx = best;
      this.pStallT = 0;
    } else this.pStallT += dt;
    // the end of the stretch reached (close to it, or past it in the direction of travel): next gear, or done
    for (let guard = 0; guard < 4; guard++) {
      const ex = P.x[e], ez = P.z[e];
      const mx = P.x[e] - P.x[e - 1], mz = P.z[e] - P.z[e - 1];
      const past = ((p.x - ex) * mx + (p.z - ez) * mz) / (Math.hypot(mx, mz) || 1);
      const last = e >= P.n - 1;
      if (Math.hypot(p.x - ex, p.z - ez) > (last ? 0.35 : 0.18) && past < 0 && !(last && P.dir[e] > 0 && e - this.pIdx <= 2)) break;
      if (last) return this.endPath(me, 'done');
      this.pIdx = e;
      this.pStallT = 0;
      e = OpponentDriver.segEnd(P, e);
    }
    const gear = P.dir[Math.min(this.pIdx + 1, P.n - 1)];
    // pushed off it, or not getting along it: plan again (counts as a failure)
    if (bd > 0.5 * 0.5 || this.pStallT > 2.2) {
      this.endPath(me, 'failed');
      return this.fails < 4 && this.startDetour(car, me, others, this.idxPast(me), this.pForCar) && this.followPath(car, me, others, dt, out);
    }
    // 4 times a second: has the stopped car gone (then race on), or has a car moved into the way (plan again)?
    this.pCheckT -= dt;
    if (this.pCheckT <= 0) {
      this.pCheckT = 0.25;
      this.refreshBoxes(others);
      if (this.pForCar && gear > 0) {
        // still a stopped car ahead of / beside me near the line? (else it drove off, or I am past it)
        let near = false;
        for (const c of this.boxes) {
          let ds = c.s - me.s;
          if (ds > L.length / 2) ds -= L.length;
          else if (ds < -L.length / 2) ds += L.length;
          if (ds > -0.8 && ds < 4 && Math.abs(c.off - me.off) < 1.5) near = true;
        }
        const f = me.hx * L.tx[me.idx] + me.hz * L.tz[me.idx];
        if (!near && f > 0.8) return this.endPath(me, 'done');
      }
      if (!pathClearOfCars(P, this.pIdx, Math.min(P.n - 1, this.pIdx + 14), this.boxes)) {
        this.endPath(me, 'replan');
        return this.startDetour(car, me, others, this.idxPast(me), this.pForCar) && this.followPath(car, me, others, dt, out);
      }
    }

    const sp = s.forwardSpeed;
    // ---- steering: pure pursuit on the path (the same circle forwards and backwards) ----
    const look = gear > 0 ? 0.3 + 0.1 * Math.abs(sp) : 0.3;
    let t = this.pIdx;
    let acc = 0;
    while (t < e && acc < look) {
      acc += Math.hypot(P.x[t + 1] - P.x[t], P.z[t + 1] - P.z[t]);
      t++;
    }
    const fx = me.hx, fz = me.hz;
    const dx = P.x[t] - p.x, dz = P.z[t] - p.z;
    const lat = dx * -fz + dz * fx;
    const lon = dx * fx + dz * fz;
    const lim = Math.max(0.05, car.steerLimit(Math.abs(sp)));
    let steer = Math.atan(((2 * lat) / Math.max(0.04, dx * dx + dz * dz)) * car.spec.wheelbase) / lim;
    if (gear > 0 && lon < 0) steer = Math.sign(lat || 1);

    // ---- speed: slow, easing into the gear changes; stop if a car is right in the way ----
    let rem = 0;
    for (let k = this.pIdx; k < e; k++) rem += Math.hypot(P.x[k + 1] - P.x[k], P.z[k + 1] - P.z[k]);
    let vT = gear > 0 ? 1.1 + 1.2 * this.skill : 0.9;
    if (e < P.n - 1) vT = Math.min(vT, Math.sqrt(2 * 1.2 * Math.max(0, rem - 0.05)) + 0.12);
    // the bends just ahead: slow enough for the servo's range there (it shrinks with speed)
    let kPath = 0;
    for (let k = this.pIdx; k < Math.min(e, this.pIdx + 4); k++) {
      let da = P.a[k + 1] - P.a[k];
      da -= Math.round(da / (Math.PI * 2)) * Math.PI * 2;
      const dk = Math.abs(da) / (Math.hypot(P.x[k + 1] - P.x[k], P.z[k + 1] - P.z[k]) || 1);
      if (dk > kPath) kPath = dk;
    }
    if (kPath > 0.2) {
      const need = Math.atan(kPath * car.spec.wheelbase * 1.1);
      const max0 = car.steerLimit(0);
      vT = Math.min(vT, need >= max0 ? 0.6 : Math.max(0.6, (max0 / need - 1) / Math.max(0.01, car.spec.steering.speedSensitivity)));
    }
    if (!pathClearOfCars(P, this.pIdx, Math.min(e, this.pIdx + 2), this.boxes)) vT = 0;
    let thr: number;
    if (gear > 0) {
      if (sp < -0.3) thr = 0.6;
      else {
        const err = vT - sp;
        if (err >= 0) {
          this.pInteg = clamp(this.pInteg + err * dt * 0.8, 0, 0.5);
          thr = clamp(0.22 + 0.4 * err + this.pInteg, 0, 0.8);
        } else {
          this.pInteg = Math.max(0, this.pInteg - dt);
          thr = sp > 0.3 ? clamp(err * 0.8, -0.7, -0.06) : 0;
        }
      }
    } else {
      const vr = -sp;
      if (sp > 0.3) thr = -0.7;
      else {
        const err = vT - vr;
        if (err >= 0) {
          this.pInteg = clamp(this.pInteg + err * dt * 1.2, 0, 0.6);
          thr = -clamp(0.45 + 0.5 * err + this.pInteg, 0.06, 1);
        } else {
          this.pInteg = Math.max(0, this.pInteg - dt);
          thr = vr > 0.8 && err < -0.3 ? 0.3 : -0.06;
        }
      }
    }
    if (vT === 0 && Math.abs(sp) < 0.3) thr = 0;
    this.mode = 'detour';
    out.throttle = thr;
    out.steer = clamp(steer, -1, 1);
    return true;
  }

  /** line index to rejoin past: the stopped car nearest ahead (within a few metres), else where the car is */
  private idxPast(me: CarOnLine): number {
    const L = this.line!;
    const len = L.length;
    let best = me.idx;
    let bd = 4;
    for (const c of this.boxes) {
      let ds = c.s - me.s;
      if (ds > len / 2) ds -= len;
      else if (ds < -len / 2) ds += len;
      if (ds > -0.5 && ds < bd) {
        bd = ds;
        best = c.idx;
      }
    }
    return best;
  }

  private putBack(i: number, out: ControlInput, rescue: (x: number, z: number, yaw: number) => void, atX?: number, atZ?: number): ControlInput {
    const L = this.line!;
    const j = atX === undefined ? (i + Math.round(1.0 / (L.length / L.n))) % L.n : i;
    rescue(atX ?? L.x[j], atZ ?? L.z[j], Math.atan2(-L.tx[j], -L.tz[j]));
    if (atX === undefined) this.rescues++;
    else this.rights++;
    this.mode = 'rescue';
    this.path = null;
    this.stuckT = this.reverseT = this.flippedT = this.lockT = 0;
    this.attempts = 0;
    this.attemptT0 = this.clock;
    this.offset = this.offsetT = 0;
    out.throttle = 0;
    out.steer = 0;
    return out;
  }
}
