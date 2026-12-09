// Small allocation-free helpers for the camera rig: critically damped springs (frame-rate independent, exact
// solution), angle springs and easing. Owner: camera-input-hud.
import { wrapAngle } from '../core/math';

/**
 * Critically damped spring that tracks a (possibly moving) target. Uses the exact closed-form solution, so it is
 * stable for any dt. Passing the target's velocity (feed-forward) removes the steady-state lag of following a
 * moving target while still filtering high-frequency noise (bumps, suspension chatter).
 */
export class Spring {
  x = 0;
  v = 0;

  constructor(public omega: number) {}

  reset(x: number, v = 0): void {
    this.x = x;
    this.v = v;
  }

  /** `target` is the target's value at the END of the step; it moved with `targetVel` during the step. */
  update(target: number, dt: number, targetVel = 0, omega = this.omega): number {
    // error relative to where the target was at the start of the step, evolved over dt (exact solution)
    const e0 = this.x - (target - targetVel * dt);
    const ev0 = this.v - targetVel;
    const ex = Math.exp(-omega * dt);
    const tmp = (ev0 + omega * e0) * dt;
    this.x = target + (e0 + tmp) * ex;
    this.v = targetVel + (ev0 - omega * tmp) * ex;
    return this.x;
  }
}

/** Spring on an angle (radians); always takes the short way round. */
export class AngleSpring extends Spring {
  override update(target: number, dt: number, targetVel = 0, omega = this.omega): number {
    // unwrap the target next to the current value
    const t = this.x - wrapAngle(this.x - target);
    super.update(t, dt, targetVel, omega);
    if (this.x > 1000 || this.x < -1000) this.x = wrapAngle(this.x);
    return this.x;
  }
}

export const easeInOutCubic = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const easeOutCubic = (t: number): number => 1 - Math.pow(1 - t, 3);

/** Yaw (about +Y) of a horizontal direction, using the project's convention forward = (-sin ψ, 0, -cos ψ). */
export const yawOf = (dx: number, dz: number): number => Math.atan2(-dx, -dz);

export const DEG = Math.PI / 180;
