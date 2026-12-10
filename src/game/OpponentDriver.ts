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
}

/** surface grip the planner's accelerations are given for (pristine dirt patch, like the autopilot) */
const MU_REF = 0.86;
/** lateral distance (m) between car centres the driver wants when side by side / passing */
const SIDE = CAR_WIDTH + 0.16;

export class OpponentDriver {
  /** 0 (beginner) .. 1 (ace) */
  skill = 0.6;
  /** top speed of the car (m/s) and its grip factor relative to the reference car */
  vTop = 15;
  grip = 1;
  /** line index the car is at, laps driven (curiosity only) */
  idx = 0;
  laps = 0;
  /** tests / tuning: last lap times (s), times put back on the line or righted, times it had to back out */
  readonly lapTimes: number[] = [];
  rescues = 0;
  reverses = 0;
  private lapT0 = -1;
  /** what the driver is doing (debug / tests) */
  mode: 'race' | 'follow' | 'pass' | 'reverse' | 'rescue' = 'race';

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
  private trafficT = 0;
  private followV = Infinity;
  /** time spent stuck behind a slow car (s) */
  private blockedT = 0;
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

  setLine(line: RacingLine | null): void {
    this.line = line;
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
    this.stuckT = this.reverseT = this.flippedT = 0;
    this.attempts = 0;
    this.followV = Infinity;
    this.blockedT = 0;
    this.mode = 'race';
    this.lapT0 = -1;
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

    const speed = s.forwardSpeed;
    const v = Math.abs(speed);

    // ---- traffic (30 Hz): pass on the side with room, else follow; keep apart when side by side ----
    this.trafficT -= dt;
    if (this.trafficT <= 0) {
      this.trafficT = 1 / 30;
      this.traffic(me, others);
    }
    // personal line: a gentle wave around the racing line (bigger for beginners)
    const pAmp = (0.06 + 0.22 * (1 - this.skill)) * this.pers[0];
    const pOff = pAmp * Math.sin((L.s[i] / L.length) * Math.PI * 2 * this.pers[1] + this.pers[2]);
    let target = this.offsetT + pOff;
    const [rr, rl] = this.roomAhead(i, 1 + v * 0.4);
    target = clamp(target, -rl, rr);
    // lateral moves are gradual (~1.2 m/s sideways)
    const step = 1.2 * dt;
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

    // ---- speed: the profile a little ahead (reaction), capped when following ----
    let vT = Infinity;
    const react = Math.max(2, Math.round((0.15 + 0.25 * (1 - this.skill)) * Math.max(v, 2) / ds));
    for (let k = 0; k <= react; k++) vT = Math.min(vT, this.profile[(i + k) % n]);
    // off the line (pushed wide, recovering): slower until back on it
    const offLine = Math.abs(me.off - this.offset);
    if (offLine > 0.5) vT *= clamp(1.25 - offLine * 0.5, 0.45, 1);
    if (this.followV < vT) vT = this.followV;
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
      if (++this.attempts > 2) return this.putBack(i, out, rescue);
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
    // awareness: an ace looks further ahead and reacts earlier
    const look = 1.2 + v * (0.35 + 0.45 * this.skill);
    let wantOff = 0;
    let follow = Infinity;
    let passing = false;
    let pushSide = 0;
    let blocker: CarOnLine | null = null;
    for (const c of others) {
      let ds = c.s - me.s;
      if (ds > len / 2) ds -= len;
      else if (ds < -len / 2) ds += len;
      const dOff = c.off - this.offset;
      if (ds > 0.3 && ds < look && Math.abs(dOff) < SIDE) {
        // a car ahead on (or near) my line
        const closing = v - c.v;
        if (closing > -0.3) {
          const [rr, rl] = this.roomAhead(me.idx, ds + 2.5);
          const goRight = c.off + SIDE;
          const goLeft = c.off - SIDE;
          const okR = goRight <= rr;
          const okL = -goLeft <= rl;
          if (okR || okL) {
            // the side with room nearest to where I am (prefer the inside of the coming corner on a tie)
            const kAhead = L.k[(me.idx + Math.round(3 / ds0)) % n];
            let right = okR && (!okL || Math.abs(goRight - this.offset) < Math.abs(goLeft - this.offset));
            if (okR && okL && Math.abs(Math.abs(goRight - this.offset) - Math.abs(goLeft - this.offset)) < 0.15) right = kAhead > 0;
            wantOff = right ? goRight : goLeft;
            passing = true;
          }
          if (!passing || ds < 0.9) {
            // no room (or too close to dive past): keep a gap
            const gap = 0.75 + 0.25 * (1 - this.skill);
            const cap = Math.max(0, c.v + (ds - gap) * 1.5);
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
    // stuck behind a stopped / crawling car: after a moment (beginners hesitate longer) go round it on the side with
    // the most room right there, slowly if it is tight
    if (blocker && blocker.v < 1.2) this.blockedT += 1 / 30;
    else this.blockedT = Math.max(0, this.blockedT - 2 / 30);
    if (blocker && this.blockedT > 0.7 + 1.3 * (1 - this.skill)) {
      let rr = Infinity, rl = Infinity;
      for (let k = -3; k <= 6; k++) {
        const j = (((blocker.idx + k) % n) + n) % n;
        rr = Math.min(rr, L.right[j]);
        rl = Math.min(rl, L.left[j]);
      }
      const spaceR = rr - blocker.off, spaceL = rl + blocker.off;
      const right = spaceR >= spaceL;
      wantOff = right ? Math.min(rr, blocker.off + SIDE) : -Math.min(rl, SIDE - blocker.off);
      passing = true;
      const tight = (right ? spaceR : spaceL) < SIDE;
      follow = tight ? 0.8 : Math.max(follow, 1.5);
    }
    if (pushSide !== 0) wantOff = this.offset + pushSide;
    this.offsetT = passing || pushSide !== 0 ? wantOff : this.offsetT * 0.92;
    this.followV = follow;
    this.mode = follow < Infinity && !passing ? 'follow' : passing ? 'pass' : 'race';
  }

  /**
   * Stuck: back on the line a little ahead. On its roof (`atX`, `atZ` given): righted where it lies, facing along
   * the line.
   */
  private putBack(i: number, out: ControlInput, rescue: (x: number, z: number, yaw: number) => void, atX?: number, atZ?: number): ControlInput {
    const L = this.line!;
    const j = atX === undefined ? (i + Math.round(1.0 / (L.length / L.n))) % L.n : i;
    rescue(atX ?? L.x[j], atZ ?? L.z[j], Math.atan2(-L.tx[j], -L.tz[j]));
    this.rescues++;
    this.mode = 'rescue';
    this.stuckT = this.reverseT = this.flippedT = 0;
    this.attempts = 0;
    this.attemptT0 = this.clock;
    this.offset = this.offsetT = 0;
    out.throttle = 0;
    out.steer = 0;
    return out;
  }
}
