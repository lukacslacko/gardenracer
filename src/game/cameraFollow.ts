// Collision-aware placement for follow cameras (chase, orbit). Pipeline per frame:
//  1. desired position (from the camera mode)
//  2. rise so the line of sight clears the ground (mounds, the jump)
//  3. crane up a little when the spot is squeezed by the fence / shed
//  4. occluders (trunks, shed, bushes) hiding the car for more than a moment pull the camera in (eased)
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
  private readonly lift = new Spring(9);
  private readonly des = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private readonly prev = new THREE.Vector3();
  private readonly lastGoal = new THREE.Vector3();
  private hasPrev = false;
  private readonly hit: SweepHit = { t: 1, id: '' };
  /** id of the occluder currently pulling the camera in ('' = none) — for debugging */
  occluder = '';

  constructor(private readonly col: CameraCollision) {}

  reset(base: THREE.Vector3, cam: THREE.Vector3): void {
    this.ox.reset(cam.x - base.x);
    this.oy.reset(cam.y - base.y);
    this.oz.reset(cam.z - base.z);
    this.clip = 1;
    this.occT = 0;
    this.lift.reset(0);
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
    let target = 1;
    this.occluder = '';
    if (occluded && this.occT > 0.15) {
      target = Math.max(Math.min(1, o.minDist / len), (this.hit.t * len - 0.25) / len);
      this.occluder = this.hit.id;
    }
    this.clip += (target - this.clip) * damp(target < this.clip ? 7 : 2, dt);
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

    // soft lift over bushes and rocks, hard ground clearance
    const ground = this.col.groundAt(out.x, out.z) + o.clearance;
    if (out.y < ground) out.y = ground;
    const need = Math.max(0, this.col.terrainTop(out.x, out.z) + o.clearance - out.y);
    const lift = Math.max(0, this.lift.update(need, dt, 0, need > this.lift.x ? 11 : 4));
    out.y += lift;
    this.prev.y = out.y;
    return out;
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
