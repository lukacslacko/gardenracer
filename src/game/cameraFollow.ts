// Collision-aware placement for follow cameras (chase, orbit). Pipeline per frame:
//  1. desired position (from the camera mode), swung sideways around the car when a bush is in the way (a camera
//     operator steps round a shrub rather than into it or over it; spring-smoothed, keeps its side)
//  2. rise so the line of sight clears the ground (mounds, the jump)
//  3. crane up a little when the spot is squeezed by the fence / shed
//  4. occluders (trunks, shed) hiding the car for more than a moment pull the camera in (eased); bushes pull it in
//     at once (fast): their foliage envelope is big and the camera must never end up among the leaf cards
//  5. the offset from the car is spring-smoothed (filters discontinuities from 3 and 4)
//  6. the camera body *slides* from its previous position to that goal in small sub-steps, each projected out of
//     hard geometry (trunks, lamp posts, shed, fence). It therefore wraps around a trunk instead of tunnelling
//     through it and popping to the other side.
//  7. soft lift over bushes / rocks (spring-smoothed: brushing through foliage is fine, popping is not) and a hard
//     ground clearance.
// Allocation-free. Owner: camera-input-hud.
import * as THREE from 'three';
import { damp } from '../core/math';
import type { CameraCollision, SweepHit } from './cameraCollision';
import { Spring } from './cameraMath';

/** camera body radius kept from hard geometry (m) */
export const CAM_RADIUS = 0.13;
const SLIDE_STEP = 0.06;
/** how fast the camera may move relative to the car when catching up after being held back (m/s) */
const MAX_CATCHUP = 5;
/** bush avoidance: candidate swing step (rad) and number of steps per side */
const SWING_STEP = 0.16;
const SWING_STEPS = 6;

export interface FollowOptions {
  /** closest allowed distance to the pivot when pulled in (m) */
  minDist: number;
  /** clearance above ground / bushes (m) */
  clearance: number;
  /** how much to rise per metre lost to a wall (0 = none) */
  crane: number;
  /** offset smoothing stiffness (rad/s) */
  smooth: number;
}

export class FollowSolver {
  private clip = 1;
  private occT = 0;
  private readonly ox = new Spring(18);
  private readonly oy = new Spring(18);
  private readonly oz = new Spring(18);
  private readonly lift = new Spring(10);
  /** bush avoidance: yaw offset of the desired position around the pivot (rad) and the preferred side */
  private readonly swing = new Spring(9);
  private swingSide = 1;
  private readonly hit2: SweepHit = { t: 1, id: '', dome: false };
  private readonly des = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private readonly prev = new THREE.Vector3();
  private readonly lastGoal = new THREE.Vector3();
  /** horizontal velocity of the solved camera (m/s, smoothed) — the soft lift looks ahead along it */
  private vx = 0;
  private vz = 0;
  private hasPrev = false;
  private readonly hit: SweepHit = { t: 1, id: '', dome: false };
  /** id of the occluder currently pulling the camera in ('' = none) — for debugging */
  occluder = '';
  /** how far ahead (s) along its own motion the soft lift looks for bushes / rocks */
  liftLookAhead = 0.2;

  constructor(private readonly col: CameraCollision) {}

  reset(base: THREE.Vector3, cam: THREE.Vector3): void {
    this.ox.reset(cam.x - base.x);
    this.oy.reset(cam.y - base.y);
    this.oz.reset(cam.z - base.z);
    this.clip = 1;
    this.occT = 0;
    this.lift.reset(0);
    this.swing.reset(0);
    this.vx = 0;
    this.vz = 0;
    this.hasPrev = false;
  }

  /** Raise cy so the straight line from the pivot clears the ground by `clear`. */
  clearLine(px: number, py: number, pz: number, cx: number, cy: number, cz: number, clear: number, maxRise = 2.0): number {
    for (let i = 2; i <= 8; i++) {
      const t = i / 8;
      const g = this.col.groundAt(px + (cx - px) * t, pz + (cz - pz) * t) + clear;
      const ly = py + (cy - py) * t;
      if (ly < g) cy = py + (g - py) / t;
    }
    return Math.min(cy, py + maxRise);
  }

  /**
   * base: point the offset is measured from (the car / orbit target); pivot: line-of-sight origin (usually base
   * lifted a little); desired: wanted camera position. Writes the solved camera position to `out`.
   */
  solve(dt: number, base: THREE.Vector3, pivot: THREE.Vector3, desired: THREE.Vector3, o: FollowOptions, out: THREE.Vector3): THREE.Vector3 {
    const d = this.des.copy(desired);
    this.avoidBushes(dt, pivot, d);
    d.y = this.clearLine(pivot.x, pivot.y, pivot.z, d.x, d.y, d.z, o.clearance);

    // squeezed against the fence / shed: crane up to keep the car framed
    if (o.crane > 0) {
      const t = this.tmp.copy(d);
      this.col.pushOut(t, CAM_RADIUS);
      const lost = Math.hypot(d.x - pivot.x, d.z - pivot.z) - Math.hypot(t.x - pivot.x, t.z - pivot.z);
      if (lost > 0.02) d.y += Math.min(1.0, lost * o.crane);
    }

    // occlusion by trunks / shed / bushes (the fence is handled by the projection)
    const lx = d.x - pivot.x;
    const ly = d.y - pivot.y;
    const lz = d.z - pivot.z;
    const len = Math.hypot(lx, ly, lz) || 1;
    this.col.sweep(pivot.x, pivot.y, pivot.z, d.x, d.y, d.z, 0.04, this.hit, true, false, true);
    const occluded = this.hit.t * len < len - 0.2;
    this.occT = occluded ? this.occT + dt : 0;
    // a bush between the car and the camera: the camera is about to enter (or look through) a big leaf shell
    const bush = occluded && !!this.hit.dome;
    let target = 1;
    this.occluder = '';
    if (occluded && (this.occT > 0.15 || bush)) {
      target = Math.max(Math.min(1, o.minDist / len), (this.hit.t * len - 0.25) / len);
      this.occluder = this.hit.id;
    }
    this.clip += (target - this.clip) * damp(target < this.clip ? (bush ? 16 : 7) : 2, dt);
    const k = Math.min(1, this.clip);
    const cx = pivot.x + lx * k;
    const cy = pivot.y + ly * k;
    const cz = pivot.z + lz * k;

    // smooth the offset relative to the base point
    const w = o.smooth;
    const goal = this.tmp.set(
      base.x + this.ox.update(cx - base.x, dt, 0, w),
      base.y + this.oy.update(cy - base.y, dt, 0, w),
      base.z + this.oz.update(cz - base.z, dt, 0, w),
    );

    // slide the camera body from where it was to the goal (speed-limited relative to the goal's own motion, so
    // being held back by a trunk never ends in a jump)
    let maxMove = Infinity;
    const px0 = this.prev.x;
    const pz0 = this.prev.z;
    const had = this.hasPrev;
    if (!this.hasPrev) {
      this.prev.copy(goal);
      this.col.pushOut(this.prev, CAM_RADIUS);
      this.hasPrev = true;
    } else {
      // remove last frame's soft lift before sliding (it is re-applied below)
      this.prev.y -= Math.max(0, this.lift.x);
      // the goal itself moves continuously (spring-smoothed offset around the car), so allow its own motion —
      // incl. the swing of a rotating offset in tight turns, which the car's displacement alone underestimates —
      // plus a capped catch-up speed
      maxMove = this.lastGoal.distanceTo(goal) + MAX_CATCHUP * dt + 1e-4;
    }
    this.lastGoal.copy(goal);
    this.slide(this.prev, goal, out, maxMove);
    this.prev.copy(out);

    // soft lift over bushes and rocks (looking ~0.25 s ahead along the camera's own motion, so it is already up when
    // the camera reaches the foliage), hard ground clearance
    if (had && dt > 1e-4) {
      const k = damp(12, dt);
      this.vx += ((out.x - px0) / dt - this.vx) * k;
      this.vz += ((out.z - pz0) / dt - this.vz) * k;
    }
    const ground = this.col.groundAt(out.x, out.z) + o.clearance;
    if (out.y < ground) out.y = ground;
    let top = this.col.terrainTop(out.x, out.z);
    for (let i = 1; i <= 3 && this.liftLookAhead > 0; i++) {
      const la = (this.liftLookAhead * i) / 3;
      top = Math.max(top, this.col.terrainTop(out.x + this.vx * la, out.z + this.vz * la));
    }
    const need = Math.max(0, top + o.clearance - out.y);
    const lift = Math.max(0, this.lift.update(need, dt, 0, need > this.lift.x ? 10 : 4));
    out.y += lift;
    this.prev.y = out.y;
    return out;
  }

  /** true if a camera at c would sit in a bush's foliage or look at the pivot through one */
  private bushBlocked(p: THREE.Vector3, cx: number, cy: number, cz: number): boolean {
    if (this.col.inFoliage(cx, cy, cz, 0.12)) return true;
    this.col.sweep(p.x, p.y, p.z, cx, cy, cz, 0.06, this.hit2, true, false, true);
    return this.hit2.t < 0.97 && !!this.hit2.dome;
  }

  /**
   * Swing the desired position around the pivot (yaw) by the smallest angle that clears the bushes, preferring the
   * side it already swung to. Smoothed; returns to the original bearing once the bush is passed. When no angle within
   * +-55 deg is clear (the car is in the leaves itself) the swing is held and pull-in / soft lift take over.
   */
  private avoidBushes(dt: number, p: THREE.Vector3, d: THREE.Vector3): void {
    const ax = d.x - p.x;
    const az = d.z - p.z;
    let want = 0;
    if (ax * ax + az * az > 0.04 && this.bushBlocked(p, d.x, d.y, d.z)) {
      want = this.swing.x;
      if (Math.abs(this.swing.x) > 0.02) this.swingSide = this.swing.x > 0 ? 1 : -1;
      search: for (let k = 1; k <= SWING_STEPS; k++) {
        for (let side = 0; side < 2; side++) {
          const a = (side === 0 ? this.swingSide : -this.swingSide) * k * SWING_STEP;
          const c = Math.cos(a);
          const s = Math.sin(a);
          if (!this.bushBlocked(p, p.x + ax * c + az * s, d.y, p.z - ax * s + az * c)) {
            want = a;
            break search;
          }
        }
      }
    }
    const a = this.swing.update(want, dt, 0, want === 0 ? 3 : 9);
    if (Math.abs(a) < 1e-4) return;
    const c = Math.cos(a);
    const s = Math.sin(a);
    d.x = p.x + ax * c + az * s;
    d.z = p.z - ax * s + az * c;
  }

  private slide(from: THREE.Vector3, to: THREE.Vector3, out: THREE.Vector3, maxMove: number): void {
    out.copy(from);
    const dist = Math.min(from.distanceTo(to), maxMove);
    if (dist < 1e-6) {
      this.col.pushOut(out, CAM_RADIUS);
      return;
    }
    const n = Math.min(24, Math.max(1, Math.ceil(dist / SLIDE_STEP)));
    const step = dist / n;
    for (let i = 0; i < n; i++) {
      const dx = to.x - out.x;
      const dy = to.y - out.y;
      const dz = to.z - out.z;
      const rem = Math.hypot(dx, dy, dz);
      if (rem < 1e-5) break;
      const f = Math.min(1, step / rem);
      // (each sub-step covers dist / n of the way at most)
      out.x += dx * f;
      out.y += dy * f;
      out.z += dz * f;
      this.col.pushOut(out, CAM_RADIUS);
    }
  }
}
