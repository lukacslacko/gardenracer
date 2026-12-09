// Rigid collisions of the chassis (oriented hull box + spheres for cab, wing, bumpers and the four tyres)
// against the garden: vertical capped cylinders (trees, lamps, rocks), the shed (yawed box), the fence (one-sided
// slabs: the inside of the garden is the free side, so nothing can tunnel out) and the heightfield (hull points
// scraping / bottoming out / landing on the roof). Contacts are resolved with sequential impulses (restitution +
// Coulomb friction, accumulated & clamped) and a split-impulse (pseudo velocity) penetration correction that
// adds no energy. Soft bushes are handled by VehiclePhysics (forces, not contacts).
import type { ObstacleKind } from '../core/types';
import { FENCE, OBSTACLES, baseHeightAt } from '../world/layout';
import type { RigidBody } from './physicsBody';
import { heightAt, heightNormal, type HeightGrad } from './physicsTerrain';
import type { VehicleSpec } from './VehicleSpec';

export type TargetKind = ObstacleKind | 'fence' | 'ground' | 'chassis';

export interface Contact {
  px: number;
  py: number;
  pz: number;
  nx: number;
  ny: number;
  nz: number;
  depth: number;
  mu: number;
  e: number;
  /** index into CollisionSystem.targets */
  target: number;
  // solver scratch
  rx: number;
  ry: number;
  rz: number;
  kn: number;
  vn0: number;
  jn: number;
  jtx: number;
  jty: number;
  jtz: number;
  jp: number;
}

export interface CollisionTarget {
  kind: TargetKind;
  id: string | undefined;
  restitution: number;
  friction: number;
}

interface Cyl {
  target: number;
  x: number;
  z: number;
  r: number;
  y0: number;
  y1: number;
  /** short obstacle: the top cap is a surface the car can land on */
  cap: boolean;
}

interface Box {
  target: number;
  x: number;
  z: number;
  hx: number;
  hz: number;
  c: number;
  s: number;
  y0: number;
  y1: number;
}

interface FencePlane {
  /** inward unit normal (towards the garden) */
  nx: number;
  nz: number;
  /** inner face offset: inside when n.p >= d */
  d: number;
  ax: number;
  az: number;
  tx: number;
  tz: number;
  len: number;
}

export interface Bush {
  id: string;
  x: number;
  z: number;
  r: number;
  y0: number;
  y1: number;
}

const MAX_CONTACTS = 64;
const SLOP = 0.0015;
const BAUMGARTE = 0.25;
const MAX_PUSH = 1.5;

export class CollisionSystem {
  readonly targets: CollisionTarget[] = [];
  readonly contacts: Contact[] = [];
  count = 0;
  readonly bushes: Bush[] = [];
  readonly groundTarget: number;
  readonly fenceTarget: number;

  private readonly cyls: Cyl[] = [];
  private readonly boxes: Box[] = [];
  private readonly fence: FencePlane[] = [];
  /** chassis-local hull points used vs ground & fence */
  private readonly hullLocal: Float64Array;
  private readonly hullN: number;
  /** chassis-local extra spheres */
  private readonly sphLocal: Float64Array;
  private readonly sphN: number;
  /** world positions (per substep) */
  private readonly hullW: Float64Array;
  private readonly sphW: Float64Array;
  /** wheel spheres (world centre + radius), set by the physics each substep */
  readonly wheelW = new Float64Array(16);
  /** car up-vector y component and |right-vector y| (roll): enable tyre-sidewall vs ground on the side / roof */
  upY = 1;
  sideY = 0;
  // hull box (world)
  private hcx = 0;
  private hcy = 0;
  private hcz = 0;
  private readonly hh: [number, number, number];
  private readonly hc: [number, number, number];
  private readonly g: HeightGrad = { h: 0, nx: 0, ny: 1, nz: 0 };
  /** bounding radius of the car around the COM (broadphase) */
  private readonly carRadius: number;

  constructor(spec: VehicleSpec) {
    const col = spec.collision;
    const tgt = (kind: TargetKind, id: string | undefined, e: number, mu: number): number => {
      this.targets.push({ kind, id, restitution: e, friction: mu });
      return this.targets.length - 1;
    };
    for (const o of OBSTACLES) {
      const y0 = baseHeightAt(o.x, o.z) - 0.3;
      if (o.soft) {
        this.bushes.push({ id: o.id, x: o.x, z: o.z, r: o.radius, y0, y1: y0 + 0.3 + o.height });
        continue;
      }
      const e = o.kind === 'lamp' ? col.restitution + 0.08 : o.kind === 'rock' ? col.restitution - 0.08 : col.restitution;
      const t = tgt(o.kind, o.id, e, col.friction);
      if (o.shape === 'box') {
        const rot = o.rotY ?? 0;
        this.boxes.push({
          target: t, x: o.x, z: o.z, hx: o.halfX ?? o.radius, hz: o.halfZ ?? o.radius, c: Math.cos(rot), s: Math.sin(rot),
          y0, y1: y0 + 0.3 + o.height,
        });
      } else {
        this.cyls.push({ target: t, x: o.x, z: o.z, r: o.radius, y0, y1: y0 + 0.3 + o.height, cap: o.height < 0.8 });
      }
    }
    this.fenceTarget = tgt('fence', 'fence', col.restitution, col.friction);
    this.groundTarget = tgt('ground', undefined, col.restitutionGround, col.frictionGround);
    for (const f of FENCE) {
      const dx = f.bx - f.ax;
      const dz = f.bz - f.az;
      const len = Math.hypot(dx, dz);
      const tx = dx / len;
      const tz = dz / len;
      let nx = -tz;
      let nz = tx;
      // point the normal towards the garden centre
      if (nx * (0 - f.ax) + nz * (0 - f.az) < 0) {
        nx = -nx;
        nz = -nz;
      }
      this.fence.push({ nx, nz, d: nx * f.ax + nz * f.az + f.thickness * 0.5, ax: f.ax, az: f.az, tx, tz, len });
    }

    const [hx, hy, hz] = spec.hull.half;
    const [cx, cy, cz] = spec.hull.center;
    this.hh = [hx, hy, hz];
    this.hc = [cx, cy, cz];
    const pts: number[] = [];
    for (const sy of [-1, 1]) for (const sx of [-1, 1]) for (const sz of [-1, 1]) pts.push(cx + sx * hx, cy + sy * hy, cz + sz * hz);
    // extra points on the chassis plate (bottom) so it can rest / scrape on bumps
    pts.push(cx, cy - hy, cz, cx - hx, cy - hy, cz, cx + hx, cy - hy, cz, cx, cy - hy, cz - hz, cx, cy - hy, cz + hz);
    // extra points on the top so a flipped car rests stably
    pts.push(cx, cy + hy, cz - hz * 0.5, cx, cy + hy, cz + hz * 0.5);
    this.hullLocal = new Float64Array(pts);
    this.hullN = pts.length / 3;
    this.hullW = new Float64Array(pts.length);
    const sp: number[] = [];
    for (const s of spec.spheres) sp.push(s.center[0], s.center[1], s.center[2], s.radius);
    this.sphLocal = new Float64Array(sp);
    this.sphN = spec.spheres.length;
    this.sphW = new Float64Array(sp.length);
    let rad = 0;
    for (let i = 0; i < this.hullN; i++) rad = Math.max(rad, Math.hypot(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]));
    for (const w of spec.wheels) rad = Math.max(rad, Math.hypot(w.mount[0], w.mount[2]) + spec.wheelRadius + spec.wheelWidth);
    this.carRadius = rad;

    for (let i = 0; i < MAX_CONTACTS; i++) {
      this.contacts.push({
        px: 0, py: 0, pz: 0, nx: 0, ny: 1, nz: 0, depth: 0, mu: 0, e: 0, target: 0,
        rx: 0, ry: 0, rz: 0, kn: 0, vn0: 0, jn: 0, jtx: 0, jty: 0, jtz: 0, jp: 0,
      });
    }
  }

  // ---- detection -------------------------------------------------------------------------------

  /** Transform hull points / spheres to world for the body's current pose (body.updateFrame() done). */
  private transform(b: RigidBody): void {
    const R = b.R;
    const p = b.pos;
    const L = this.hullLocal;
    const W = this.hullW;
    for (let i = 0; i < this.hullN; i++) {
      const x = L[i * 3], y = L[i * 3 + 1], z = L[i * 3 + 2];
      W[i * 3] = p.x + R[0] * x + R[1] * y + R[2] * z;
      W[i * 3 + 1] = p.y + R[3] * x + R[4] * y + R[5] * z;
      W[i * 3 + 2] = p.z + R[6] * x + R[7] * y + R[8] * z;
    }
    const S = this.sphLocal;
    const SW = this.sphW;
    for (let i = 0; i < this.sphN; i++) {
      const x = S[i * 4], y = S[i * 4 + 1], z = S[i * 4 + 2];
      SW[i * 4] = p.x + R[0] * x + R[1] * y + R[2] * z;
      SW[i * 4 + 1] = p.y + R[3] * x + R[4] * y + R[5] * z;
      SW[i * 4 + 2] = p.z + R[6] * x + R[7] * y + R[8] * z;
      SW[i * 4 + 3] = S[i * 4 + 3];
    }
    const [cx, cy, cz] = this.hc;
    this.hcx = p.x + R[0] * cx + R[1] * cy + R[2] * cz;
    this.hcy = p.y + R[3] * cx + R[4] * cy + R[5] * cz;
    this.hcz = p.z + R[6] * cx + R[7] * cy + R[8] * cz;
  }

  private add(px: number, py: number, pz: number, nx: number, ny: number, nz: number, depth: number, target: number): void {
    if (this.count >= MAX_CONTACTS) {
      // replace the shallowest contact if this one is deeper
      let mi = 0;
      for (let i = 1; i < MAX_CONTACTS; i++) if (this.contacts[i].depth < this.contacts[mi].depth) mi = i;
      if (this.contacts[mi].depth >= depth) return;
      this.fill(this.contacts[mi], px, py, pz, nx, ny, nz, depth, target);
      return;
    }
    this.fill(this.contacts[this.count++], px, py, pz, nx, ny, nz, depth, target);
  }

  private fill(c: Contact, px: number, py: number, pz: number, nx: number, ny: number, nz: number, depth: number, target: number): void {
    const t = this.targets[target];
    c.px = px;
    c.py = py;
    c.pz = pz;
    c.nx = nx;
    c.ny = ny;
    c.nz = nz;
    c.depth = depth;
    c.target = target;
    c.e = t.restitution;
    c.mu = t.friction;
    c.jn = c.jtx = c.jty = c.jtz = c.jp = 0;
  }

  /** Generate all rigid contacts for the current pose. includeGround=false for reset depenetration. */
  detect(b: RigidBody, H: Float32Array, includeGround = true): number {
    this.count = 0;
    this.Rcur = b.R;
    this.transform(b);
    const p = b.pos;
    if (includeGround) this.detectGround(H);
    this.detectFence();
    const reach = this.carRadius;
    for (const c of this.cyls) {
      const dx = c.x - p.x;
      const dz = c.z - p.z;
      const rr = reach + c.r;
      if (dx * dx + dz * dz > rr * rr) continue;
      this.detectCylinder(c.x, c.z, c.r, c.y0, c.y1, c.cap, c.target);
    }
    for (const bx of this.boxes) {
      const dx = bx.x - p.x;
      const dz = bx.z - p.z;
      const rr = reach + Math.hypot(bx.hx, bx.hz);
      if (dx * dx + dz * dz > rr * rr) continue;
      this.detectBox(bx);
    }
    return this.count;
  }

  private detectGround(H: Float32Array): void {
    const g = this.g;
    const t = this.groundTarget;
    const W = this.hullW;
    for (let i = 0; i < this.hullN; i++) {
      const x = W[i * 3], y = W[i * 3 + 1], z = W[i * 3 + 2];
      const h = heightAt(H, x, z);
      if (y >= h) continue;
      heightNormal(H, x, z, 0.03, g);
      const depth = (h - y) * g.ny;
      this.add(x, h, z, g.nx, g.ny, g.nz, depth, t);
    }
    const SW = this.sphW;
    for (let i = 0; i < this.sphN; i++) this.sphereGround(H, SW[i * 4], SW[i * 4 + 1], SW[i * 4 + 2], SW[i * 4 + 3], t);
    if (this.sideY > 0.5 || this.upY < 0.2) {
      // Tyre sidewalls vs ground once the car is rolled beyond ~30 deg or lies on its roof: the footprint samples the
      // tread around chassis-down only, so a strongly rolled tyre would otherwise sink its edge into the ground.
      // (Pitch is covered by the footprint rows reaching +-72 deg around the rim; upright the 0.92 r sphere is clear.)
      const WW = this.wheelW;
      for (let i = 0; i < 4; i++) this.sphereGround(H, WW[i * 4], WW[i * 4 + 1], WW[i * 4 + 2], WW[i * 4 + 3] * 0.92, t);
    }
  }

  private sphereGround(H: Float32Array, x: number, y: number, z: number, r: number, t: number): void {
    const h = heightAt(H, x, z);
    if (y - r >= h + 0.01) return;
    const g = this.g;
    heightNormal(H, x, z, 0.03, g);
    const dist = (y - h) * g.ny;
    const depth = r - dist;
    if (depth <= 0) return;
    this.add(x - g.nx * r, y - g.ny * r, z - g.nz * r, g.nx, g.ny, g.nz, depth, t);
  }

  private detectFence(): void {
    const W = this.hullW;
    const SW = this.sphW;
    const WW = this.wheelW;
    const t = this.fenceTarget;
    for (const f of this.fence) {
      for (let i = 0; i < 8; i++) this.pointFence(f, W[i * 3], W[i * 3 + 1], W[i * 3 + 2], 0, t);
      for (let i = 0; i < this.sphN; i++) this.pointFence(f, SW[i * 4], SW[i * 4 + 1], SW[i * 4 + 2], SW[i * 4 + 3], t);
      for (let i = 0; i < 4; i++) this.pointFence(f, WW[i * 4], WW[i * 4 + 1], WW[i * 4 + 2], WW[i * 4 + 3], t);
    }
  }

  private pointFence(f: FencePlane, x: number, y: number, z: number, r: number, t: number): void {
    const dist = f.nx * x + f.nz * z - f.d;
    if (dist >= r) return;
    const along = (x - f.ax) * f.tx + (z - f.az) * f.tz;
    if (along < -0.5 || along > f.len + 0.5) return;
    this.add(x - f.nx * r, y, z - f.nz * r, f.nx, 0, f.nz, r - dist, t);
  }

  /** Hull box + spheres vs a vertical capped cylinder. */
  private detectCylinder(ox: number, oz: number, R: number, y0: number, y1: number, cap: boolean, t: number): void {
    // spheres
    const SW = this.sphW;
    for (let i = 0; i < this.sphN; i++) this.sphereCyl(SW[i * 4], SW[i * 4 + 1], SW[i * 4 + 2], SW[i * 4 + 3], ox, oz, R, y0, y1, cap, t);
    const WW = this.wheelW;
    for (let i = 0; i < 4; i++) this.sphereCyl(WW[i * 4], WW[i * 4 + 1], WW[i * 4 + 2], WW[i * 4 + 3], ox, oz, R, y0, y1, cap, t);
    this.boxLine(ox, oz, R, y0, y1, cap, t);
  }

  private sphereCyl(sx: number, sy: number, sz: number, rs: number, ox: number, oz: number, R: number, y0: number, y1: number, cap: boolean, t: number): void {
    if (sy < y0 - rs || sy > y1 + rs) return;
    const dx = sx - ox;
    const dz = sz - oz;
    const d2 = dx * dx + dz * dz;
    const rr = R + rs;
    if (d2 >= rr * rr) return;
    const dh = Math.sqrt(d2);
    let hx = 1;
    let hz = 0;
    if (dh > 1e-6) {
      hx = dx / dh;
      hz = dz / dh;
    } else {
      // centre on the axis: push away from the car's hull centre
      const ex = this.hcx - ox, ez = this.hcz - oz;
      const el = Math.hypot(ex, ez);
      if (el > 1e-6) {
        hx = ex / el;
        hz = ez / el;
      }
    }
    if (sy <= y1) {
      let depth = rr - dh;
      if (cap) {
        const capDepth = y1 - sy + rs;
        if (capDepth < depth) {
          this.add(sx, sy - rs, sz, 0, 1, 0, capDepth, t);
          return;
        }
      }
      if (depth > 0) this.add(sx - hx * rs, sy, sz - hz * rs, hx, 0, hz, depth, t);
      return;
    }
    // above the top: closest point on the cap disc / rim
    const cl = dh < R ? dh : R;
    const qx = ox + hx * cl;
    const qz = oz + hz * cl;
    const vx = sx - qx, vy = sy - y1, vz = sz - qz;
    const dist = Math.sqrt(vx * vx + vy * vy + vz * vz);
    if (dist >= rs || dist < 1e-9) return;
    this.add(qx, y1, qz, vx / dist, vy / dist, vz / dist, rs - dist, t);
  }

  /** Closest point on the hull box to (x,y,z), written to _q. */
  private closestOnHull(R: Float64Array, x: number, y: number, z: number): void {
    const dx = x - this.hcx, dy = y - this.hcy, dz = z - this.hcz;
    const h = this.hh;
    let a = dx * R[0] + dy * R[3] + dz * R[6];
    let b = dx * R[1] + dy * R[4] + dz * R[7];
    let c = dx * R[2] + dy * R[5] + dz * R[8];
    a = a < -h[0] ? -h[0] : a > h[0] ? h[0] : a;
    b = b < -h[1] ? -h[1] : b > h[1] ? h[1] : b;
    c = c < -h[2] ? -h[2] : c > h[2] ? h[2] : c;
    _q[0] = this.hcx + R[0] * a + R[1] * b + R[2] * c;
    _q[1] = this.hcy + R[3] * a + R[4] * b + R[5] * c;
    _q[2] = this.hcz + R[6] * a + R[7] * b + R[8] * c;
  }

  private Rcur: Float64Array = new Float64Array(9);

  /** Hull box vs vertical segment with radius (cylinder side, optional cap). */
  private boxLine(ox: number, oz: number, R: number, y0: number, y1: number, cap: boolean, t: number): void {
    const M = this.Rcur;
    let y = this.hcy < y0 ? y0 : this.hcy > y1 ? y1 : this.hcy;
    for (let it = 0; it < 4; it++) {
      this.closestOnHull(M, ox, y, oz);
      const ny = _q[1] < y0 ? y0 : _q[1] > y1 ? y1 : _q[1];
      if (Math.abs(ny - y) < 1e-6) break;
      y = ny;
    }
    const qx = _q[0], qy = _q[1], qz = _q[2];
    if (qy > y1 + 1e-6 || qy < y0 - 1e-6) return; // box is above the top (or below ground)
    const dx = qx - ox, dz = qz - oz;
    const dh = Math.sqrt(dx * dx + dz * dz);
    if (dh >= R) return;
    if (dh > 1e-5) {
      const depth = R - dh;
      if (cap && y1 - qy < depth) {
        this.add(qx, qy, qz, 0, 1, 0, y1 - qy, t);
        return;
      }
      this.add(qx, qy, qz, dx / dh, 0, dz / dh, depth, t);
      return;
    }
    // the axis passes through the box: minimum overlap along the car's horizontal axes (or up for a cap)
    const h = this.hh;
    let best = Infinity;
    let bnx = 0, bnz = 0;
    for (let k = 0; k < 2; k++) {
      const col = k === 0 ? 0 : 2;
      let nx = M[col], nz = M[6 + col];
      const nl = Math.hypot(nx, nz);
      if (nl < 0.2) continue;
      nx /= nl;
      nz /= nl;
      if ((this.hcx - ox) * nx + (this.hcz - oz) * nz < 0) {
        nx = -nx;
        nz = -nz;
      }
      const ext = h[0] * Math.abs(M[0] * nx + M[6] * nz) + h[1] * Math.abs(M[1] * nx + M[7] * nz) + h[2] * Math.abs(M[2] * nx + M[8] * nz);
      const overlap = ox * nx + oz * nz + R - (this.hcx * nx + this.hcz * nz - ext);
      if (overlap < best) {
        best = overlap;
        bnx = nx;
        bnz = nz;
      }
    }
    if (cap) {
      const extY = h[0] * Math.abs(M[3]) + h[1] * Math.abs(M[4]) + h[2] * Math.abs(M[5]);
      const overlapY = y1 - (this.hcy - extY);
      if (overlapY < best) {
        this.add(ox, y1, oz, 0, 1, 0, overlapY, t);
        return;
      }
    }
    if (best === Infinity || best <= 0) return;
    this.add(ox + bnx * (R - best * 0.5), qy, oz + bnz * (R - best * 0.5), bnx, 0, bnz, best, t);
  }

  private detectBox(bx: Box): void {
    const t = bx.target;
    const W = this.hullW;
    for (let i = 0; i < this.hullN; i++) this.pointBox(bx, W[i * 3], W[i * 3 + 1], W[i * 3 + 2], 0, t);
    const SW = this.sphW;
    for (let i = 0; i < this.sphN; i++) this.pointBox(bx, SW[i * 4], SW[i * 4 + 1], SW[i * 4 + 2], SW[i * 4 + 3], t);
    const WW = this.wheelW;
    for (let i = 0; i < 4; i++) this.pointBox(bx, WW[i * 4], WW[i * 4 + 1], WW[i * 4 + 2], WW[i * 4 + 3], t);
    // the box's vertical edges poking into the hull's sides
    for (let k = 0; k < 4; k++) {
      const lx = k & 1 ? bx.hx : -bx.hx;
      const lz = k & 2 ? bx.hz : -bx.hz;
      const wx = bx.x + lx * bx.c + lz * bx.s;
      const wz = bx.z - lx * bx.s + lz * bx.c;
      this.boxLine(wx, wz, 0.004, bx.y0, bx.y1, false, t);
    }
  }

  /** Point / sphere vs yawed box (rotation.y convention of three.js). */
  private pointBox(bx: Box, x: number, y: number, z: number, r: number, t: number): void {
    if (y < bx.y0 - r || y > bx.y1 + r) return;
    const dx = x - bx.x, dz = z - bx.z;
    const lx = dx * bx.c - dz * bx.s;
    const lz = dx * bx.s + dz * bx.c;
    const ox = Math.abs(lx) - bx.hx;
    const oz = Math.abs(lz) - bx.hz;
    const oy = y - bx.y1;
    if (ox > r || oz > r || oy > r) return;
    if (ox <= 0 && oz <= 0 && oy <= 0) {
      // inside: push out through the nearest side (or the top)
      const px = -ox + r, pz = -oz + r, py = -oy + r;
      let lnx = 0, lnz = 0, ny = 0, depth: number;
      if (px <= pz && px <= py) {
        lnx = lx >= 0 ? 1 : -1;
        depth = px;
      } else if (pz <= py) {
        lnz = lz >= 0 ? 1 : -1;
        depth = pz;
      } else {
        ny = 1;
        depth = py;
      }
      const wnx = lnx * bx.c + lnz * bx.s;
      const wnz = -lnx * bx.s + lnz * bx.c;
      this.add(x - wnx * r, y - ny * r, z - wnz * r, wnx, ny, wnz, depth, t);
      return;
    }
    if (r <= 0) return;
    // sphere outside: closest point on the box
    const cx = lx < -bx.hx ? -bx.hx : lx > bx.hx ? bx.hx : lx;
    const cz = lz < -bx.hz ? -bx.hz : lz > bx.hz ? bx.hz : lz;
    const cy = y > bx.y1 ? bx.y1 : y;
    const vlx = lx - cx, vlz = lz - cz, vy = y - cy;
    const dist = Math.sqrt(vlx * vlx + vlz * vlz + vy * vy);
    if (dist >= r || dist < 1e-9) return;
    const nlx = vlx / dist, nlz = vlz / dist, ny = vy / dist;
    const wnx = nlx * bx.c + nlz * bx.s;
    const wnz = -nlx * bx.s + nlz * bx.c;
    this.add(x - wnx * r, y - ny * r, z - wnz * r, wnx, ny, wnz, r - dist, t);
  }

  // ---- solver ----------------------------------------------------------------------------------

  /**
   * Resolve contacts at velocity level (restitution + friction), then compute split-impulse pseudo velocities
   * for penetration recovery into pv / pw (to be added for the position update only).
   */
  solve(b: RigidBody, h: number, iterations: number, pv: Float64Array): void {
    const n = this.count;
    if (n === 0) {
      pv.fill(0);
      return;
    }
    const v = b.vel;
    const w = b.angVel;
    const p = b.pos;
    for (let i = 0; i < n; i++) {
      const c = this.contacts[i];
      c.rx = c.px - p.x;
      c.ry = c.py - p.y;
      c.rz = c.pz - p.z;
      c.kn = 1 / b.invEffMass(c.nx, c.ny, c.nz, c.rx, c.ry, c.rz);
      const vx = v.x + w.y * c.rz - w.z * c.ry;
      const vy = v.y + w.z * c.rx - w.x * c.rz;
      const vz = v.z + w.x * c.ry - w.y * c.rx;
      c.vn0 = vx * c.nx + vy * c.ny + vz * c.nz;
    }
    for (let it = 0; it < iterations; it++) {
      for (let i = 0; i < n; i++) {
        const c = this.contacts[i];
        let vx = v.x + w.y * c.rz - w.z * c.ry;
        let vy = v.y + w.z * c.rx - w.x * c.rz;
        let vz = v.z + w.x * c.ry - w.y * c.rx;
        const vn = vx * c.nx + vy * c.ny + vz * c.nz;
        const target = c.vn0 < -0.5 ? -c.e * c.vn0 : 0;
        let dj = (target - vn) * c.kn;
        const jn = c.jn + dj > 0 ? c.jn + dj : 0;
        dj = jn - c.jn;
        c.jn = jn;
        if (dj !== 0) b.applyImpulse(dj * c.nx, dj * c.ny, dj * c.nz, c.rx, c.ry, c.rz);
        // friction
        vx = v.x + w.y * c.rz - w.z * c.ry;
        vy = v.y + w.z * c.rx - w.x * c.rz;
        vz = v.z + w.x * c.ry - w.y * c.rx;
        const vn2 = vx * c.nx + vy * c.ny + vz * c.nz;
        const tx = vx - vn2 * c.nx, ty = vy - vn2 * c.ny, tz = vz - vn2 * c.nz;
        const vt = Math.sqrt(tx * tx + ty * ty + tz * tz);
        if (vt > 1e-7) {
          const ux = tx / vt, uy = ty / vt, uz = tz / vt;
          const kt = 1 / b.invEffMass(ux, uy, uz, c.rx, c.ry, c.rz);
          const djt = -vt * kt;
          let jx = c.jtx + djt * ux, jy = c.jty + djt * uy, jz = c.jtz + djt * uz;
          const jl = Math.sqrt(jx * jx + jy * jy + jz * jz);
          const lim = c.mu * c.jn;
          if (jl > lim) {
            const k = lim / jl;
            jx *= k;
            jy *= k;
            jz *= k;
          }
          b.applyImpulse(jx - c.jtx, jy - c.jty, jz - c.jtz, c.rx, c.ry, c.rz);
          c.jtx = jx;
          c.jty = jy;
          c.jtz = jz;
        }
      }
    }
    // split impulse: pseudo velocities that only move the pose
    let pvx = 0, pvy = 0, pvz = 0, pwx = 0, pwy = 0, pwz = 0;
    const Iw = b.Iw;
    const im = b.invMass;
    for (let it = 0; it < 4; it++) {
      for (let i = 0; i < n; i++) {
        const c = this.contacts[i];
        const err = c.depth - SLOP;
        if (err <= 0) continue;
        let target = (BAUMGARTE * err) / h;
        if (target > MAX_PUSH) target = MAX_PUSH;
        const vx = pvx + pwy * c.rz - pwz * c.ry;
        const vy = pvy + pwz * c.rx - pwx * c.rz;
        const vz = pvz + pwx * c.ry - pwy * c.rx;
        const vn = vx * c.nx + vy * c.ny + vz * c.nz;
        let dj = (target - vn) * c.kn;
        const jp = c.jp + dj > 0 ? c.jp + dj : 0;
        dj = jp - c.jp;
        c.jp = jp;
        if (dj === 0) continue;
        const jx = dj * c.nx, jy = dj * c.ny, jz = dj * c.nz;
        pvx += jx * im;
        pvy += jy * im;
        pvz += jz * im;
        const cx = c.ry * jz - c.rz * jy, cy = c.rz * jx - c.rx * jz, cz = c.rx * jy - c.ry * jx;
        pwx += Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
        pwy += Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
        pwz += Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
      }
    }
    pv[0] = pvx;
    pv[1] = pvy;
    pv[2] = pvz;
    pv[3] = pwx;
    pv[4] = pwy;
    pv[5] = pwz;
  }

  /** Deepest penetration (m, vertical) of the hull points / spheres into the heightfield for the current pose. */
  groundDepth(b: RigidBody, H: Float32Array): number {
    b.updateFrame();
    this.transform(b);
    let d = 0;
    const W = this.hullW;
    for (let i = 0; i < this.hullN; i++) {
      const pen = heightAt(H, W[i * 3], W[i * 3 + 2]) - W[i * 3 + 1];
      if (pen > d) d = pen;
    }
    const SW = this.sphW;
    for (let i = 0; i < this.sphN; i++) {
      const pen = heightAt(H, SW[i * 4], SW[i * 4 + 2]) - (SW[i * 4 + 1] - SW[i * 4 + 3]);
      if (pen > d) d = pen;
    }
    return d;
  }

  /**
   * Push the body out of rigid obstacles / fence (used by reset). Translational only.
   * Returns the total displacement applied.
   */
  depenetrate(b: RigidBody, H: Float32Array): number {
    let moved = 0;
    for (let it = 0; it < 24; it++) {
      b.updateFrame();
      const n = this.detect(b, H, false);
      if (n === 0) break;
      let best = 0;
      let bi = -1;
      for (let i = 0; i < n; i++) {
        if (this.contacts[i].depth > best) {
          best = this.contacts[i].depth;
          bi = i;
        }
      }
      if (bi < 0) break;
      const c = this.contacts[bi];
      const d = best + 0.005;
      b.pos.x += c.nx * d;
      b.pos.z += c.nz * d;
      moved += d;
    }
    return moved;
  }
}

const _q = new Float64Array(3);
