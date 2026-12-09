// 6-DOF rigid body for the chassis: state, cached world frame / inverse inertia, force & impulse helpers,
// semi-implicit integration. Scalar math only (no allocations in hot paths).
import * as THREE from 'three';

/** Operand scratch of RigidBody.invEffMassQ / applyImpulseQ. */
export const IMP = new Float64Array(7);

export class RigidBody {
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  /** angular velocity, world frame (rad/s) */
  readonly angVel = new THREE.Vector3();

  readonly mass: number;
  readonly invMass: number;
  readonly I: Float64Array;
  readonly invI: Float64Array;
  /** body -> world rotation matrix, row-major: R[r*3+c]; columns are the body axes (right, up, back) in world */
  readonly R = new Float64Array(9);
  /** inverse inertia tensor in world frame, row-major */
  readonly Iw = new Float64Array(9);

  // force / torque accumulators (world)
  fx = 0;
  fy = 0;
  fz = 0;
  tx = 0;
  ty = 0;
  tz = 0;

  constructor(mass: number, inertia: [number, number, number]) {
    this.mass = mass;
    this.invMass = 1 / mass;
    this.I = new Float64Array(inertia);
    this.invI = new Float64Array([1 / inertia[0], 1 / inertia[1], 1 / inertia[2]]);
    this.updateFrame();
  }

  /** Recompute R and the world inverse inertia from the current orientation. */
  updateFrame(): void {
    const q = this.quat;
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    const R = this.R;
    R[0] = 1 - (yy + zz); R[1] = xy - wz; R[2] = xz + wy;
    R[3] = xy + wz; R[4] = 1 - (xx + zz); R[5] = yz - wx;
    R[6] = xz - wy; R[7] = yz + wx; R[8] = 1 - (xx + yy);
    const a = this.invI[0], b = this.invI[1], c = this.invI[2];
    const Iw = this.Iw;
    for (let i = 0; i < 3; i++) {
      const ri0 = R[i * 3] * a, ri1 = R[i * 3 + 1] * b, ri2 = R[i * 3 + 2] * c;
      for (let j = i; j < 3; j++) {
        const v = ri0 * R[j * 3] + ri1 * R[j * 3 + 1] + ri2 * R[j * 3 + 2];
        Iw[i * 3 + j] = v;
        Iw[j * 3 + i] = v;
      }
    }
  }

  clearForces(): void {
    this.fx = this.fy = this.fz = 0;
    this.tx = this.ty = this.tz = 0;
  }

  addForce(fx: number, fy: number, fz: number): void {
    this.fx += fx;
    this.fy += fy;
    this.fz += fz;
  }

  addTorque(tx: number, ty: number, tz: number): void {
    this.tx += tx;
    this.ty += ty;
    this.tz += tz;
  }

  /** Force applied at world point (px, py, pz). */
  addForceAt(fx: number, fy: number, fz: number, px: number, py: number, pz: number): void {
    this.fx += fx;
    this.fy += fy;
    this.fz += fz;
    const rx = px - this.pos.x, ry = py - this.pos.y, rz = pz - this.pos.z;
    this.tx += ry * fz - rz * fy;
    this.ty += rz * fx - rx * fz;
    this.tz += rx * fy - ry * fx;
  }

  /** v += F/m h; angular update in body frame including the gyroscopic term. */
  integrateVelocity(h: number): void {
    const im = this.invMass * h;
    this.vel.x += this.fx * im;
    this.vel.y += this.fy * im;
    this.vel.z += this.fz * im;
    const R = this.R;
    const w = this.angVel;
    // to body frame (R^T)
    const bx = R[0] * w.x + R[3] * w.y + R[6] * w.z;
    const by = R[1] * w.x + R[4] * w.y + R[7] * w.z;
    const bz = R[2] * w.x + R[5] * w.y + R[8] * w.z;
    const tbx = R[0] * this.tx + R[3] * this.ty + R[6] * this.tz;
    const tby = R[1] * this.tx + R[4] * this.ty + R[7] * this.tz;
    const tbz = R[2] * this.tx + R[5] * this.ty + R[8] * this.tz;
    const I = this.I;
    const lx = I[0] * bx, ly = I[1] * by, lz = I[2] * bz;
    // w x L
    const gx = by * lz - bz * ly;
    const gy = bz * lx - bx * lz;
    const gz = bx * ly - by * lx;
    const nbx = bx + (tbx - gx) * this.invI[0] * h;
    const nby = by + (tby - gy) * this.invI[1] * h;
    const nbz = bz + (tbz - gz) * this.invI[2] * h;
    w.x = R[0] * nbx + R[1] * nby + R[2] * nbz;
    w.y = R[3] * nbx + R[4] * nby + R[5] * nbz;
    w.z = R[6] * nbx + R[7] * nby + R[8] * nbz;
  }

  /** Impulse j at offset r (world, relative to COM). */
  applyImpulse(jx: number, jy: number, jz: number, rx: number, ry: number, rz: number): void {
    const im = this.invMass;
    this.vel.x += jx * im;
    this.vel.y += jy * im;
    this.vel.z += jz * im;
    const cx = ry * jz - rz * jy;
    const cy = rz * jx - rx * jz;
    const cz = rx * jy - ry * jx;
    const Iw = this.Iw;
    this.angVel.x += Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
    this.angVel.y += Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
    this.angVel.z += Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
  }

  /**
   * Allocation-free forms of invEffMass / applyImpulse for the contact solver's inner loop (a double argument or
   * result of a call the JIT does not inline is boxed into a fresh heap number): operands in IMP[0..2] (direction /
   * impulse) and IMP[3..5] (offset r), invEffMassQ's result in IMP[6]. Same arithmetic as the argument forms.
   */
  invEffMassQ(): void {
    const nx = IMP[0], ny = IMP[1], nz = IMP[2], rx = IMP[3], ry = IMP[4], rz = IMP[5];
    const cx = ry * nz - rz * ny;
    const cy = rz * nx - rx * nz;
    const cz = rx * ny - ry * nx;
    const Iw = this.Iw;
    const ax = Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
    const ay = Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
    const az = Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
    IMP[6] = this.invMass + cx * ax + cy * ay + cz * az;
  }

  applyImpulseQ(): void {
    const jx = IMP[0], jy = IMP[1], jz = IMP[2], rx = IMP[3], ry = IMP[4], rz = IMP[5];
    const im = this.invMass;
    this.vel.x += jx * im;
    this.vel.y += jy * im;
    this.vel.z += jz * im;
    const cx = ry * jz - rz * jy;
    const cy = rz * jx - rx * jz;
    const cz = rx * jy - ry * jx;
    const Iw = this.Iw;
    this.angVel.x += Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
    this.angVel.y += Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
    this.angVel.z += Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
  }

  /** 1 / effective mass for an impulse along unit n at offset r: 1/m + (r x n) . Iw^-1 (r x n). */
  invEffMass(nx: number, ny: number, nz: number, rx: number, ry: number, rz: number): number {
    const cx = ry * nz - rz * ny;
    const cy = rz * nx - rx * nz;
    const cz = rx * ny - ry * nx;
    const Iw = this.Iw;
    const ax = Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
    const ay = Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
    const az = Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
    return this.invMass + cx * ax + cy * ay + cz * az;
  }

  /**
   * Advance the pose with the body's velocity plus a pseudo velocity pv = (vx, vy, vz, wx, wy, wz) (the contact
   * solver's position correction). Array argument: no boxed doubles in the 1200 Hz loop.
   */
  integratePosePseudo(h: number, pv: Float64Array): void {
    const v = this.vel;
    const w = this.angVel;
    this.pos.x += (v.x + pv[0]) * h;
    this.pos.y += (v.y + pv[1]) * h;
    this.pos.z += (v.z + pv[2]) * h;
    const wx = w.x + pv[3], wy = w.y + pv[4], wz = w.z + pv[5];
    const q = this.quat;
    const hh = 0.5 * h;
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    // dq = 0.5 * (w, 0) * q
    q.x = qx + hh * (wx * qw + wy * qz - wz * qy);
    q.y = qy + hh * (wy * qw + wz * qx - wx * qz);
    q.z = qz + hh * (wz * qw + wx * qy - wy * qx);
    q.w = qw + hh * (-wx * qx - wy * qy - wz * qz);
    q.normalize();
  }
}
