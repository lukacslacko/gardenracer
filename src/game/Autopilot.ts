// Simple pure-pursuit driver used for demos, test warps (?autopilot=...&warp=...) and attract mode.
//
// Speed planning reads the ground's grip along the path (under both wheel lines), so a packed racing line that
// the car has dug in itself is driven faster, and lawn or gravel slower. Recovery: blocked -> reverse out with
// the nose swinging towards the line, then aim further along the path for a moment; still stuck after two
// tries, or lying on its side / roof -> put back onto the path (like a player pressing R).
import * as THREE from 'three';
import { clamp } from '../core/math';
import type { ControlInput, TrackDef, VehicleState } from '../core/types';
import { DIRT_PATCH } from '../world/layout';
import { passageCentre } from '../track/trackGeom';

export type AutopilotMode = 'off' | 'circle' | 'figure8' | 'track' | 'wander';

/** surface grip (SurfaceSample.mu) the nominal latAccel / brakeDecel are tuned for: the pristine dirt patch */
const MU_REF = 0.86;
/** path grip samples refreshed per drive() call (round robin; the whole path is re-read within a second) */
const MU_REFRESH = 3;
/** blocked: reverse this long (s) ... */
const REVERSE_TIME = 1.5;
/** ... then aim this much further along the path (m) for RECOVER_TIME seconds */
const RECOVER_LOOKAHEAD = 1.8;
const RECOVER_TIME = 1.5;
/** unstick attempts within ATTEMPT_WINDOW seconds before the car is put back onto the path */
const MAX_ATTEMPTS = 2;
const ATTEMPT_WINDOW = 10;

export class Autopilot {
  mode: AutopilotMode = 'off';
  /** target cruise speed (m/s) */
  targetSpeed = 6;
  /** steering wheelbase / max angle used for the pursuit law */
  wheelbase = 0.36;
  maxSteer = 0.52;
  /** speed-dependent steering limit of the vehicle (set by Game to physics.steerLimit) */
  steerLimit: ((speed: number) => number) | null = null;
  /** peak surface friction at (x, z) (GroundSim SurfaceSample.mu; set by Game). Null: MU_REF everywhere. */
  surfaceMu: ((x: number, z: number) => number) | null = null;
  /** put the car back on its wheels at (x, z) facing yaw (set by Game to physics.reset) */
  respawn: ((x: number, z: number, yaw: number) => void) | null = null;
  /** half the distance between left and right wheels: grip is read under both wheel lines */
  halfTrack = 0.18;
  /** lateral acceleration the planner allows (m/s^2) and braking deceleration it assumes, at grip MU_REF */
  latAccel = 5.5;
  brakeDecel = 5;
  path: Array<[number, number]> = [];
  /** number of times the car was put back onto the path (tests) */
  respawns = 0;

  private pathMu = new Float32Array(0);
  private muCursor = 0;
  private idx = 0;
  private clock = 0;
  private stuckT = 0;
  private reverseT = 0;
  private reverseSteer = 0;
  private recoverT = 0;
  private attempts = 0;
  private attemptT0 = -1e9;
  private flippedT = 0;
  private readonly fwd = new THREE.Vector3();

  setMode(mode: string, track: TrackDef | null = null): void {
    const m = (['off', 'circle', 'figure8', 'track', 'wander'].includes(mode) ? mode : 'off') as AutopilotMode;
    this.mode = m;
    this.path = [];
    this.idx = 0;
    const cx = DIRT_PATCH.x - 0.5;
    const cz = DIRT_PATCH.z - 0.2;
    if (m === 'circle') {
      for (let i = 0; i < 96; i++) {
        const t = (i / 96) * Math.PI * 2;
        this.path.push([cx + 2.3 * Math.cos(t), cz + 2.3 * Math.sin(t)]);
      }
    } else if (m === 'figure8') {
      for (let i = 0; i < 160; i++) {
        const t = (i / 160) * Math.PI * 2;
        this.path.push([DIRT_PATCH.x + 3.3 * Math.sin(t), DIRT_PATCH.z + 2.1 * Math.sin(2 * t)]);
      }
    } else if (m === 'track' && track && track.gates.length >= 2) {
      const c = { x: 0, z: 0 };
      const mids = track.gates.map((g) => {
        passageCentre(g, c);
        return [c.x, c.z] as [number, number];
      });
      this.path = catmullRomClosed(mids, 24);
    } else if (m === 'wander' || m === 'track') {
      const pts: Array<[number, number]> = [[-8, -2.5], [-10.5, 1.8], [-4, 6.2], [3.7, 5.4], [10.4, 1.2], [4.5, -6.4]];
      this.path = catmullRomClosed(pts, 24);
      this.mode = m;
    }
    this.pathMu = new Float32Array(this.path.length);
    for (let i = 0; i < this.path.length; i++) this.pathMu[i] = this.sampleMu(i);
    this.muCursor = 0;
    this.stuckT = this.reverseT = this.recoverT = this.flippedT = 0;
    this.attempts = 0;
  }

  /** Writes controls for the current state into `out` and returns it. */
  drive(s: VehicleState, out: ControlInput, dt: number): ControlInput {
    out.handbrake = false;
    if (this.mode === 'off' || this.path.length < 3) {
      out.throttle = 0;
      out.steer = 0;
      return out;
    }
    this.clock += dt;
    const p = s.position;
    const n = this.path.length;
    // advance closest index (local search)
    let best = this.idx;
    let bestD = Infinity;
    for (let k = -5; k < 25; k++) {
      const i = (((this.idx + k) % n) + n) % n;
      const q = this.path[i];
      const d = (q[0] - p.x) ** 2 + (q[1] - p.z) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (bestD > 9) {
      // lost: global search
      for (let i = 0; i < n; i++) {
        const q = this.path[i];
        const d = (q[0] - p.x) ** 2 + (q[1] - p.z) ** 2;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
    }
    this.idx = best;
    for (let k = 0; k < MU_REFRESH; k++) {
      this.pathMu[this.muCursor] = this.sampleMu(this.muCursor);
      this.muCursor = (this.muCursor + 1) % n;
    }

    // on its side or roof for a while: back onto the path
    const qt = s.quaternion;
    const upY = 1 - 2 * (qt.x * qt.x + qt.z * qt.z);
    this.flippedT = upY < 0.3 ? this.flippedT + dt : 0;
    if (this.flippedT > 1.5) return this.putBack(best, out);

    const speed = s.forwardSpeed;
    if (this.recoverT > 0) this.recoverT -= dt;
    // after backing away from an obstacle, aim further along so the car does not head straight back into it
    const look = 1.0 + 0.22 * Math.abs(speed) + (this.recoverT > 0 ? RECOVER_LOOKAHEAD : 0);
    let acc = 0;
    let ti = best;
    while (acc < look) {
      const a = this.path[ti];
      const b = this.path[(ti + 1) % n];
      acc += Math.hypot(b[0] - a[0], b[1] - a[1]);
      ti = (ti + 1) % n;
      if (ti === best) break;
    }
    const tgt = this.path[ti];
    this.fwd.set(0, 0, -1).applyQuaternion(s.quaternion);
    const fx = this.fwd.x;
    const fz = this.fwd.z;
    const fl = Math.hypot(fx, fz) || 1;
    const dx = tgt[0] - p.x;
    const dz = tgt[1] - p.z;
    const lat = (dx * -fz + dz * fx) / fl; // + = target to the right
    const lon = (dx * fx + dz * fz) / fl;
    const L2 = Math.max(0.25, dx * dx + dz * dz);
    const kappa = (2 * lat) / L2;
    const lim = this.steerLimit ? Math.max(0.05, this.steerLimit(Math.abs(speed))) : this.maxSteer;
    let steer = Math.atan(kappa * this.wheelbase) / lim;
    if (lon < 0) steer = Math.sign(lat || 1);
    // speed planning: lateral-grip limit from the path curvature and surface grip ahead, with braking distance
    const vT = this.plannedSpeed(best, Math.abs(speed));
    let throttle = clamp(0.6 * (vT - speed) + 0.15, -1, 1);

    // unstick: reverse out if blocked
    if (this.reverseT > 0) {
      this.reverseT -= dt;
      // blocked behind as well: give up reversing early
      if (this.reverseT < REVERSE_TIME - 0.6 && Math.abs(speed) < 0.1) this.reverseT = 0;
      if (this.reverseT <= 0) this.recoverT = RECOVER_TIME;
      out.throttle = -0.7;
      out.steer = this.reverseSteer;
      return out;
    }
    if (throttle > 0.3 && Math.abs(speed) < 0.25) this.stuckT += dt;
    else this.stuckT = Math.max(0, this.stuckT - dt);
    // pushing against something: do not dig a hole spinning the wheels
    if (this.stuckT > 0.4 && Math.abs(speed) < 0.3) throttle = Math.min(throttle, 0.4);
    if (this.stuckT > 1.5) {
      this.stuckT = 0;
      if (this.clock - this.attemptT0 > ATTEMPT_WINDOW) {
        this.attempts = 0;
        this.attemptT0 = this.clock;
      }
      if (++this.attempts > MAX_ATTEMPTS) return this.putBack(best, out);
      this.reverseT = REVERSE_TIME;
      // reversing with the wheels turned away from the target swings the nose towards it
      this.reverseSteer = lat >= 0 ? -1 : 1;
      out.throttle = -0.7;
      out.steer = this.reverseSteer;
      return out;
    }
    out.throttle = throttle;
    out.steer = clamp(steer, -1, 1);
    return out;
  }

  /** Put the car back on the path a little ahead of path point `from`, facing along it. */
  private putBack(from: number, out: ControlInput): ControlInput {
    const n = this.path.length;
    let i = from;
    let d = 0;
    while (d < 1.2) {
      const a = this.path[i];
      const b = this.path[(i + 1) % n];
      d += Math.hypot(b[0] - a[0], b[1] - a[1]);
      i = (i + 1) % n;
      if (i === from) break;
    }
    const a = this.path[i];
    const b = this.path[(i + 2) % n];
    this.respawn?.(a[0], a[1], Math.atan2(-(b[0] - a[0]), -(b[1] - a[1])));
    this.respawns++;
    this.idx = i;
    this.stuckT = this.reverseT = this.recoverT = this.flippedT = 0;
    this.attempts = 0;
    this.attemptT0 = this.clock;
    out.throttle = 0;
    out.steer = 0;
    return out;
  }

  /** grip at path point i: mean of the two wheel lines (the worn ruts, not the hump between them) */
  private sampleMu(i: number): number {
    const f = this.surfaceMu;
    if (!f) return MU_REF;
    const n = this.path.length;
    const a = this.path[(i - 1 + n) % n];
    const b = this.path[(i + 1) % n];
    const c = this.path[i];
    let tx = b[0] - a[0];
    let tz = b[1] - a[1];
    const l = Math.hypot(tx, tz) || 1;
    tx /= l;
    tz /= l;
    const h = this.halfTrack;
    const mu = 0.5 * (f(c[0] - tz * h, c[1] + tx * h) + f(c[0] + tz * h, c[1] - tx * h));
    return clamp(Number.isFinite(mu) ? mu : MU_REF, 0.4, 1.15);
  }

  private plannedSpeed(from: number, v: number): number {
    const n = this.path.length;
    const mu = this.pathMu;
    const horizon = 2 + (v * v) / (2 * this.brakeDecel);
    let dist = 0;
    let vMax = this.targetSpeed;
    // the worst grip between here and a point limits how hard the car can brake for it
    let gMin = 2;
    let i = from;
    for (let k = 0; k < n && dist < horizon; k++) {
      const a = this.path[i];
      const b = this.path[(i + 1) % n];
      const c = this.path[(i + 2) % n];
      const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
      let dh = Math.abs(Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0]));
      if (dh > Math.PI) dh = 2 * Math.PI - dh;
      const kappa = dh / Math.max(1e-3, 0.5 * (l1 + l2));
      const g = (mu.length === n ? mu[(i + 1) % n] : MU_REF) / MU_REF;
      if (g < gMin) gMin = g;
      const vCurve = Math.sqrt((this.latAccel * g) / Math.max(kappa, 1e-4));
      // speed we may still carry here given we can brake over `dist` metres before reaching it
      vMax = Math.min(vMax, Math.sqrt(vCurve * vCurve + 2 * this.brakeDecel * gMin * dist));
      dist += l1;
      i = (i + 1) % n;
    }
    return Math.max(1.5, vMax);
  }
}

function catmullRomClosed(pts: Array<[number, number]>, per: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    for (let s = 0; s < per; s++) {
      const t = s / per;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  return out;
}
