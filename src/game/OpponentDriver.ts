// One driver follows TerrainLine's route using its own speed profile and steering.
// Racecraft handles traffic. Detour handles blocked passages and recovery.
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
import { Racecraft, type CarOnLine } from './Racecraft';
import type { TerrainLine } from './TerrainLine';
import type { RacingLine } from './RacingLine';
import { arcFree, arcHit, pathClearOfCars, planDetour, planInfo, planSlotFree, type ClearanceField, type DetourPath } from './Detour';

/** surface grip the planner's accelerations are given for (pristine dirt patch, like the autopilot) */
const MU_REF = 0.86;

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
  mode: Racecraft['mode'] | 'reverse' | 'rescue' | 'detour' = 'race';
  /** tests / tuning: detours planned, planner failures, slowest plan (ms) */
  detours = 0;
  planFailures = 0;
  planMsMax = 0;

  private get line(): RacingLine | null {
    return this.terrain?.line ?? null;
  }

  private profile = new Float32Array(0);
  private terrain: TerrainLine | null = null;
  private version = -1;
  /** per-corner misjudgement factors, re-rolled every lap */
  private slip = new Float32Array(0);
  private offset = 0;
  /** Diagnostic values for race recordings. Negative speed means no active limit/target. */
  targetSpeed = -1;
  get targetOffset(): number { return this.offset; }
  get trafficLimit(): number {
    return !this.busy && Number.isFinite(this.followV) ? this.followV : -1;
  }
  private readonly traffic = new Racecraft();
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
  private planCool = 0;
  /** failed detours in a row (planner found nothing / the car did not get along it) */
  private fails = 0;
  private readonly boxes: CarOnLine[] = [];
  private readonly fwd = new THREE.Vector3();
  /** Slowly changing aim error, normalised. Each driver draws new targets independently of lap position. */
  private aim = 0;
  private aimGoal = 0;
  private aimT = 0;
  private steering = 0;
  private readonly noisePh: [number, number, number];
  private seed: number;

  constructor(readonly id: number) {
    this.seed = 1234567 + id * 7919;
    this.noisePh = [this.rand() * 10, this.rand() * 10, this.rand() * 10];
  }

  private rand(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  setLine(terrain: TerrainLine | null, field: ClearanceField | null = null): void {
    this.terrain = terrain;
    const line = this.line;
    this.version = -1;
    this.field = field;
    const n = line?.n ?? 0;
    this.profile = new Float32Array(n);
    this.slip = new Float32Array(n).fill(1);
    if (line) {
      this.rollMistakes();
      this.computeProfile();
    }
    this.reset();
  }

  /** forget the running manoeuvres (placed on the grid) */
  reset(idx = 0): void {
    this.idx = idx;
    this.aim = this.aimGoal = this.aimT = this.steering = 0;
    this.trafficT = 0;
    this.offset = 0;
    this.traffic.reset();
    this.integ = 0;
    this.stuckT = this.reverseT = this.flippedT = this.lockT = 0;
    this.attempts = 0;
    this.followV = Infinity;
    this.path = null;
    this.planCool = 0;
    this.fails = 0;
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

  /** lateral acceleration (m/s^2) the driver uses at reference grip (aces use nearly all the available grip) */
  private get aLat(): number {
    return (3.8 + 3.0 * this.skill + 1.3 * this.skill ** 4) * this.grip;
  }

  private get aBrake(): number {
    return (3.4 + 3.2 * this.skill + 0.7 * this.skill ** 4) * this.grip;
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
    const route = this.terrain!;
    this.version = route.version;
    const aLat = this.aLat;
    for (let i = 0; i < n; i++) {
      const g = route.mu[i] / MU_REF;
      let vk = Math.sqrt((aLat * g) / Math.max(Math.abs(route.k[i]), 1e-3)) * this.slip[i];
      // a crest throws the car into the air above sqrt(g / curvature): beginners take jumps gently, aces fly — but
      // land before the next corner (flight ~ v^2 sin(2 angle) / g; an ace uses more of the run-out)
      const c = route.crest[i];
      if (c > 0.25) {
        vk = Math.min(vk, Math.sqrt(9.81 / c) * (1.3 + 1.3 * this.skill));
        if (route.jumpSin[i] > 0) vk = Math.min(vk, Math.sqrt(((0.3 + 0.2 * this.skill) * route.runout[i] * 9.81) / route.jumpSin[i]));
      }
      // A ripple on the edge of a puddle in a corner can have zero run-out.
      // Cross it at a crawl: only a real obstruction should request a stop.
      P[i] = Math.min(this.vTop, Math.max(1.5, vk));
    }
    // braking: going backwards, a point may only be as fast as allows braking down to the next one (twice round)
    const ds = L.length / n;
    const aB = this.aBrake;
    for (let pass = 0; pass < 2; pass++) {
      for (let k = n - 1; k >= 0; k--) {
        const j = (k + 1) % n;
        const lim = Math.sqrt(P[j] * P[j] + 2 * aB * (route.mu[k] / MU_REF) * ds);
        if (lim < P[k]) P[k] = lim;
      }
    }
  }

  /**
   * Controls for this tick. `me`: where this car is on the line; `others`: every other car (player first).
   * `rescue(x, z, yaw)` puts the car on its wheels at a spot (no other car there).
   */
  drive(car: VehiclePhysics, me: CarOnLine, others: CarOnLine[], dt: number, out: ControlInput, rescue: (x: number, z: number, yaw: number) => void): ControlInput {
    this.targetSpeed = -1;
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
    const route = this.terrain!;
    if (this.version !== route.version) this.computeProfile();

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
      this.trafficT += 1 / 30;
      this.traffic.update(route, me, others, this.skill, this.aBrake);
      this.mode = this.traffic.mode;
      this.followV = this.traffic.speed;
      const stop = this.traffic.stopIdx;
      if (stop >= 0) this.followV = Math.min(this.followV, this.crestLimit(i, stop));
    }
    // stuck behind a stopped car with no room beside it on the line: plan a way round it
    if (this.traffic.wantPast >= 0 && this.planCool <= 0) {
      if (this.startDetour(car, me, others, this.traffic.wantPast, true) && this.followPath(car, me, others, dt, out)) return out;
      if (this.fails >= 4) return this.putBack(i, out, rescue);
    }
    // Aim a little differently on each approach. Smooth errors over time (not track
    // position), with a floor even for an ace. Allow more scatter on loose ground.
    this.aimT -= dt;
    if (this.aimT <= 0) {
      this.aimT = 0.6 + this.rand() * 0.9;
      this.aimGoal = 2 * this.rand() - 1;
    }
    this.aim += (this.aimGoal - this.aim) * (dt / 0.34);
    const scatter = 0.12 + 0.22 * (1 - this.skill) + 0.14 * clamp((0.75 - route.mu[i]) / 0.18, 0, 1);

    // ---- steering: pure pursuit towards the (offset) line ahead ----
    // On a straight, reach for the gap sooner than on a normal overtake.
    // A short lane change can use a sharper steering input than a sustained turn.
    const evade = this.traffic.evade && Math.abs(route.k[i]) < 0.12;
    const look = 0.75 + (evade ? 0.1 : 0.21) * v + 0.3 * (1 - this.skill);
    const ds = L.length / n;
    const j = (i + Math.ceil(look / ds)) % n;
    const racing = this.traffic.target === null;
    // Settle the car before take-off, when a small error puts one wheel down the flank.
    const precision = route.crest[j] > 0.25 || route.crest[(j + 2) % n] > 0.25 ? 0.3 : 1;
    const target = this.traffic.target ?? (route.off[j] + this.aim * scatter * precision);
    const step = Math.max(1.2, (evade ? 1.6 : racing ? 0.5 : 0.35) * v) * dt;
    this.offset += clamp(target - this.offset, -step, step);
    // Unwind the steering before reaching the gap, especially on loose ground.
    const drift = evade ? clamp(me.lateral * 0.32, -0.85, 0.85) : 0;
    const o = clamp(this.offset - drift, -L.left[j], L.right[j]);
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
    let steer = Math.atan(kappa * car.spec.wheelbase) / lim;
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

    // Driver response precedes the car's own servo. A rut can kick the car off course
    // before even the quickest driver catches it. The low-speed collision guard still wins.
    this.steering += (clamp(steer, -1, 1) - this.steering) * Math.min(1, dt / (0.04 + 0.07 * (1 - this.skill)));
    steer = this.steering;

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
    // Use a little of the braking margin on a clear passing run. No extra grip or motor power.
    const attack = this.mode === 'pass' && route.mu[i] > 0.6 && this.followV === Infinity;
    const reaction = 0.15 + 0.25 * (1 - this.skill) - (attack ? 0.12 * this.skill : 0.08 * this.skill ** 4);
    const react = Math.max(1, Math.round(reaction * Math.max(v, 2) / ds));
    for (let k = 0; k <= react; k++) vT = Math.min(vT, this.profile[(i + k) % n]);
    // off the line (pushed wide, recovering): slower until back on it
    const offLine = Math.abs(me.off - (racing ? route.off[i] : this.offset));
    if (!evade && offLine > 0.5) vT *= clamp(1.25 - offLine * 0.5, 0.45, 1);
    if (this.followV < vT) vT = this.followV;
    if (guardV < vT) vT = guardV;
    // turning back to the line much tighter than the line itself (after going round a car, pushed off it): not faster
    // than that turn allows, or the arc widens into whatever is beside the line
    const kAbs = Math.abs(kappa);
    if (kAbs > (evade ? 0.75 : 0.25)) {
      // On a pass or a slide the tyres may be on a different material from the planned bend.
      let grip = 0;
      for (const w of s.wheels) grip += w.surface.mu;
      const mu = Math.min(route.mu[i], grip / 4);
      vT = Math.min(vT, Math.max(1.2, Math.sqrt((this.aLat * 1.2 * mu) / MU_REF / kAbs)));
    }
    let thr: number;
    this.targetSpeed = vT;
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
      this.targetSpeed = -1;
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

  /**
   * Speed (m/s) to drive now so the car stays on the ground over the crests between line index `from` and `to`
   * (braking for them in time); Infinity without crests.
   */
  private crestLimit(from: number, to: number): number {
    const L = this.line!;
    const n = L.n;
    const ds = L.length / n;
    const route = this.terrain!;
    const aB = 0.6 * this.aBrake;
    let lim = Infinity;
    for (let k = 1, j = (from + 1) % n; j !== to && k < n; k++, j = (j + 1) % n) {
      const c = route.crest[j];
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
    this.traffic.wantPast = -1;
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
    for (const c of others) if (Math.hypot(c.v, c.lateral) < 1.5) this.boxes.push(c);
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
    this.traffic.reset();
    this.trafficT = this.steering = 0;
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
    this.targetSpeed = vT;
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
    this.offset = 0;
    this.traffic.reset();
    this.trafficT = this.steering = 0;
    out.throttle = 0;
    out.steer = 0;
    return out;
  }
}
