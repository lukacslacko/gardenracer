// Traffic cones of a custom garden (layout CONES): light plastic props the car knocks over, shoves and rolls.
// Owner: garden agent.
//
// Each cone is a small rigid body (0.35 kg, the centre of mass low in the heavy base) stepped NSUB times per tick
// while awake: gravity; its base corners and tip against the live ground (sequential impulses with Coulomb friction,
// so a cone stands, tips, rolls around its tip and comes to rest on a base edge and its tip); the fence; the other
// cones; and the car. The car is a moving collider (hull box, extra spheres, wheels — its pose interpolated through
// the tick) that exchanges two-body impulses with the cone, so a cone flies off a fast car while the car hardly
// notices it. Cones at rest fall asleep and cost nothing. Knocked cones stay where they end up until a marshal sets
// them up at home again: when the lap restarts (T, choosing a track), the car is respawned elsewhere, or the garden
// is restored.
import * as THREE from 'three';
import { GRAVITY, WORLD } from '../core/config';
import { bus } from '../core/events';
import type { GroundSim } from '../ground/GroundSim';
import type { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { srgb } from './gardenShared';
import { CONES, type ConeSpot } from './layout';

/** height of the tip above the bottom of the base (m) */
export const CONE_HEIGHT = 0.28;
const BASE_HALF = 0.085;
const BASE_T = 0.022;
const MASS = 0.35;
const INV_MASS = 1 / MASS;
/** centre of mass above the bottom of the base */
const COM_Y = 0.068;
const INV_I = [1 / 0.0021, 1 / 0.0012, 1 / 0.0021];
const NSUB = 4;
/** contact points against the ground (body frame, relative to the centre of mass): base corners + tip */
const GROUND_PTS = [
  [-BASE_HALF, -COM_Y, -BASE_HALF], [BASE_HALF, -COM_Y, -BASE_HALF], [-BASE_HALF, -COM_Y, BASE_HALF], [BASE_HALF, -COM_Y, BASE_HALF],
  [0, CONE_HEIGHT - COM_Y, 0],
];

/** body radius at the top of the base plate and at the tip */
const BODY_R0 = 0.066;
const BODY_R1 = 0.011;
/**
 * points on the cone's surface (relative to the centre of mass) tested against the car's hull box: rings around the
 * body, the tip and the corners of the base plate (top and bottom)
 */
const SAMPLES = (() => {
  const pts: number[] = [];
  for (const y of [0.04, 0.075, 0.11, 0.145, 0.18, 0.215, 0.25]) {
    const r = BODY_R0 + (BODY_R1 - BODY_R0) * ((y - BASE_T) / (CONE_HEIGHT - BASE_T));
    for (let k = 0; k < 8; k++) pts.push(r * Math.cos((k * Math.PI) / 4), y - COM_Y, r * Math.sin((k * Math.PI) / 4));
  }
  pts.push(0, CONE_HEIGHT - COM_Y, 0);
  for (const y of [0, BASE_T]) for (const sx of [-1, 1]) for (const sz of [-1, 1]) pts.push(sx * BASE_HALF, y - COM_Y, sz * BASE_HALF);
  return new Float64Array(pts);
})();
/**
 * The car collides with the cone's real shape (see sphereContact / boxContact): its bumper passes over the 2 cm base
 * plate and strikes the body above the centre of mass, so a hit cone tips over instead of being bulldozed upright.
 * Cone against cone uses spheres along the body: (x, height above the base bottom, z, radius).
 */
const BODY = [[0, 0.06, 0, 0.056], [0, 0.1, 0, 0.048], [0, 0.14, 0, 0.04], [0, 0.18, 0, 0.032], [0, 0.22, 0, 0.023], [0, 0.255, 0, 0.014]];
const MU_CAR = 0.45;
const E_GROUND = 0.15;
const SLOP = 0.0005;
const BETA = 0.2;

const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);

export class Cones {
  /** null when the garden has no cones */
  readonly mesh: THREE.InstancedMesh | null = null;
  readonly n: number;
  /** cones awake at the end of the last tick (stats) */
  awakeCount = 0;
  /**
   * Tuning (live, for tests): friction of the base on the ground, rising to muPlough while the base slides fast (its
   * leading edge digs into turf and soil and trips the cone); restitution of car hits.
   */
  // (calibrated with head-on hits: at 2 m/s a cone rocks and stays up; at 4 - 6 m/s it is bowled over and lands on its
  // side 3 - 4 m away. With a constant 0.8 it was bulldozed upright for metres.)
  readonly tune = { muGround: 0.8, muPlough: 1.6, ploughSpeed: 2, eCar: 0.35 };
  /** the last car contact (tests / tuning): car part (-1 hull box, else sphere index), height above the cone's
   * centre of mass, normal from the car towards the cone, normal impulse */
  readonly lastHit = { part: -2, aboveCom: 0, nx: 0, ny: 0, nz: 0, jn: 0 };

  private readonly spots: ConeSpot[];
  // state per cone: centre of mass, velocity, orientation, angular velocity, the same at the start of the tick
  private readonly pos: Float64Array;
  private readonly vel: Float64Array;
  private readonly quat: Float64Array;
  private readonly ang: Float64Array;
  private readonly ppos: Float64Array;
  private readonly pquat: Float64Array;
  private readonly awake: Uint8Array;
  private readonly rest: Float32Array;
  private readonly soundCool: Float32Array;
  private renderDirty = true;
  // per-substep scratch: the current cone's rotation, inverse world inertia; the car's pose
  private readonly R = new Float64Array(9);
  private readonly Iw = new Float64Array(9);
  private readonly R2 = new Float64Array(9);
  private readonly Iw2 = new Float64Array(9);
  // the car being tested (one of `poses`): its rotation, centre of mass, hull centre, spheres (world)
  private car!: VehiclePhysics;
  private carR: Float64Array = new Float64Array(9);
  private carP: Float64Array = new Float64Array(3);
  private carHull: Float64Array = new Float64Array(3);
  private carSph: Float64Array = new Float64Array(4 * 9);
  private carSphN = 0;
  /** per car on the track: its pose at the current substep */
  private readonly poses: Array<{ R: Float64Array; P: Float64Array; hull: Float64Array; sph: Float64Array; sphN: number }> = [];
  /** the cars near any cone this tick (indices into the cars list) */
  private readonly carsNear: number[] = [];
  private cars: VehiclePhysics[] = [];
  private readonly hit = new Float64Array(7);
  private readonly cont = new Float64Array(5 * 16);
  private readonly near: number[] = [];

  /** `getCars`: every car on the track (the player's first); the cones collide with all of them */
  constructor(scene: THREE.Scene, private readonly ground: GroundSim, private readonly getCars: () => VehiclePhysics[]) {
    this.spots = CONES;
    const n = (this.n = CONES.length);
    this.pos = new Float64Array(n * 3);
    this.vel = new Float64Array(n * 3);
    this.quat = new Float64Array(n * 4);
    this.ang = new Float64Array(n * 3);
    this.ppos = new Float64Array(n * 3);
    this.pquat = new Float64Array(n * 4);
    this.awake = new Uint8Array(n);
    this.rest = new Float32Array(n);
    this.soundCool = new Float32Array(n);
    if (n > 0) {
      const mesh = new THREE.InstancedMesh(coneGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0 }), n);
      mesh.name = 'cones';
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      // cones move: the instanced bounding sphere would go stale (and they are cheap)
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      scene.add(mesh);
      this.mesh = mesh;
    }
    this.reset();
    bus.on('carReset', (e) => {
      if (!e.inPlace) this.reset();
    });
    bus.on('groundReset', () => this.reset());
  }

  /** Every cone back upright on its home spot (the marshal sets them up), asleep. */
  reset(): void {
    const g = this.ground;
    for (let i = 0; i < this.n; i++) {
      const s = this.spots[i];
      const h = g.heightAt(s.x, s.z);
      // stand on the local slope: up axis along the ground normal, base turned by the spot's yaw
      g.normalAt(s.x, s.z, _n, 0.12);
      _qa.setFromUnitVectors(_p.set(0, 1, 0), _n);
      _qb.setFromAxisAngle(_p.set(0, 1, 0), s.rot);
      _q.multiplyQuaternions(_qa, _qb);
      const o = i * 3;
      this.pos[o] = s.x + _n.x * COM_Y;
      this.pos[o + 1] = h + _n.y * COM_Y + 0.001;
      this.pos[o + 2] = s.z + _n.z * COM_Y;
      this.quat[i * 4] = _q.x;
      this.quat[i * 4 + 1] = _q.y;
      this.quat[i * 4 + 2] = _q.z;
      this.quat[i * 4 + 3] = _q.w;
      this.vel.fill(0, o, o + 3);
      this.ang.fill(0, o, o + 3);
      this.awake[i] = 0;
      this.rest[i] = 0;
    }
    this.ppos.set(this.pos);
    this.pquat.set(this.quat);
    this.awakeCount = 0;
    this.renderDirty = true;
  }

  /** Is cone i lying down / knocked off its spot (for stats and tests)? */
  isKnocked(i: number): boolean {
    const s = this.spots[i];
    const upY = 1 - 2 * (this.quat[i * 4] ** 2 + this.quat[i * 4 + 2] ** 2);
    return upY < 0.85 || Math.hypot(this.pos[i * 3] - s.x, this.pos[i * 3 + 2] - s.z) > 0.12;
  }

  /** One simulation tick (Game.tick, after the car's physics step). */
  step(dt: number): void {
    const n = this.n;
    if (n === 0 || !(dt > 0)) return;
    this.ppos.set(this.pos);
    this.pquat.set(this.quat);
    for (let i = 0; i < n; i++) this.soundCool[i] = Math.max(0, this.soundCool[i] - dt);
    // broadphase: cones near a car's path this tick, and the awake ones; the cars near any cone
    const cars = (this.cars = this.getCars());
    const near = this.near;
    near.length = 0;
    const carsNear = this.carsNear;
    carsNear.length = 0;
    const reach = 0.75;
    for (let c = 0; c < cars.length; c++) {
      const p1 = cars[c].state.position;
      const p0 = cars[c].prevPosition;
      let hit = false;
      for (let i = 0; i < n; i++) {
        const x = this.pos[i * 3], z = this.pos[i * 3 + 2];
        if (distToSeg2(x, z, p0.x, p0.z, p1.x, p1.z) >= reach * reach) continue;
        hit = true;
        if (!near.includes(i)) near.push(i);
      }
      if (hit) carsNear.push(c);
    }
    for (let i = 0; i < n; i++) if (this.awake[i] && !near.includes(i)) near.push(i);
    if (near.length === 0) {
      this.awakeCount = 0;
      return;
    }
    // awake cones can roll into any car: test them against every car
    if (this.awakeCount > 0 || near.some((i) => this.awake[i])) {
      carsNear.length = 0;
      for (let c = 0; c < cars.length; c++) carsNear.push(c);
    }
    while (this.poses.length < cars.length) {
      this.poses.push({ R: new Float64Array(9), P: new Float64Array(3), hull: new Float64Array(3), sph: new Float64Array(4 * 9), sphN: 0 });
    }
    const h = dt / NSUB;
    for (let s = 0; s < NSUB; s++) {
      for (const c of carsNear) {
        this.use(c);
        this.carPose((s + 1) / NSUB);
        this.poses[c].sphN = this.carSphN;
      }
      for (const i of near) this.substepCone(i, h);
      // cone against cone (only pairs with an awake cone)
      for (const i of near) {
        if (!this.awake[i]) continue;
        for (let j = 0; j < n; j++) if (j !== i && (j > i || !this.awake[j])) this.conePair(i, j);
      }
    }
    let awake = 0;
    for (let i = 0; i < n; i++) awake += this.awake[i];
    this.awakeCount = awake;
    this.renderDirty = true;
  }

  /** Instance matrices from the state, interpolated between the last two ticks (alpha 0..1). */
  update(alpha: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.renderDirty) return;
    this.renderDirty = this.awakeCount > 0;
    const a = Math.min(1, Math.max(0, alpha));
    for (let i = 0; i < this.n; i++) {
      const o = i * 3, q = i * 4;
      _qa.set(this.pquat[q], this.pquat[q + 1], this.pquat[q + 2], this.pquat[q + 3]);
      _qb.set(this.quat[q], this.quat[q + 1], this.quat[q + 2], this.quat[q + 3]);
      _q.slerpQuaternions(_qa, _qb, a);
      // the mesh origin is the bottom of the base: centre of mass - up * COM_Y
      _p.set(0, -COM_Y, 0).applyQuaternion(_q);
      _p.x += this.ppos[o] + (this.pos[o] - this.ppos[o]) * a;
      _p.y += this.ppos[o + 1] + (this.pos[o + 1] - this.ppos[o + 1]) * a;
      _p.z += this.ppos[o + 2] + (this.pos[o + 2] - this.ppos[o + 2]) * a;
      mesh.setMatrixAt(i, _m.compose(_p, _q, _s));
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  // ---- the cars as colliders -------------------------------------------------------------------------

  /** Make car c (index into this.cars) the one carPose / boxContact / sphereContact work with. */
  private use(c: number): void {
    const p = this.poses[c];
    this.car = this.cars[c];
    this.carR = p.R;
    this.carP = p.P;
    this.carHull = p.hull;
    this.carSph = p.sph;
    this.carSphN = p.sphN;
  }

  /** Car pose at fraction t of the tick: rotation, centre of mass, hull centre, spheres + wheels (world). */
  private carPose(t: number): void {
    const car = this.car;
    const st = car.state;
    _q.slerpQuaternions(car.prevQuaternion, st.quaternion, t);
    quatToMat(_q.x, _q.y, _q.z, _q.w, this.carR);
    const R = this.carR;
    const p0 = car.prevPosition, p1 = st.position;
    const px = p0.x + (p1.x - p0.x) * t, py = p0.y + (p1.y - p0.y) * t, pz = p0.z + (p1.z - p0.z) * t;
    this.carP[0] = px;
    this.carP[1] = py;
    this.carP[2] = pz;
    const sp = car.spec;
    const hc = sp.hull.center;
    this.carHull[0] = px + R[0] * hc[0] + R[1] * hc[1] + R[2] * hc[2];
    this.carHull[1] = py + R[3] * hc[0] + R[4] * hc[1] + R[5] * hc[2];
    this.carHull[2] = pz + R[6] * hc[0] + R[7] * hc[1] + R[8] * hc[2];
    let k = 0;
    const S = this.carSph;
    for (const s of sp.spheres) {
      const c = s.center;
      S[k * 4] = px + R[0] * c[0] + R[1] * c[1] + R[2] * c[2];
      S[k * 4 + 1] = py + R[3] * c[0] + R[4] * c[1] + R[5] * c[2];
      S[k * 4 + 2] = pz + R[6] * c[0] + R[7] * c[1] + R[8] * c[2];
      S[k * 4 + 3] = s.radius;
      if (++k >= 9) break;
    }
    // wheels: their centres at the end of the tick, moved with the chassis
    for (const w of st.wheels) {
      if (k >= 9) break;
      S[k * 4] = w.center.x + (px - p1.x);
      S[k * 4 + 1] = w.center.y + (py - p1.y);
      S[k * 4 + 2] = w.center.z + (pz - p1.z);
      S[k * 4 + 3] = sp.wheelRadius;
      k++;
    }
    this.carSphN = k;
  }

  /**
   * Contact of the car's hull box with cone i: the deepest of the cone's surface sample points inside the box, out
   * through the nearest box face. hit[0..2] contact point, hit[3..5] normal from the car towards the cone, hit[6]
   * depth. Returns false when they do not touch.
   */
  private boxContact(i: number): boolean {
    const o = i * 3;
    const P = this.pos;
    const R = this.R;
    const C = this.carR;
    const half = this.car.spec.hull.half;
    const hit = this.hit;
    let best = 0;
    for (let k = 0; k < SAMPLES.length; k += 3) {
      const lx0 = SAMPLES[k], ly0 = SAMPLES[k + 1], lz0 = SAMPLES[k + 2];
      const px = P[o] + R[0] * lx0 + R[1] * ly0 + R[2] * lz0;
      const py = P[o + 1] + R[3] * lx0 + R[4] * ly0 + R[5] * lz0;
      const pz = P[o + 2] + R[6] * lx0 + R[7] * ly0 + R[8] * lz0;
      const dx = px - this.carHull[0], dy = py - this.carHull[1], dz = pz - this.carHull[2];
      const lx = dx * C[0] + dy * C[3] + dz * C[6];
      const ly = dx * C[1] + dy * C[4] + dz * C[7];
      const lz = dx * C[2] + dy * C[5] + dz * C[8];
      const fx = half[0] - Math.abs(lx), fy = half[1] - Math.abs(ly), fz = half[2] - Math.abs(lz);
      if (fx <= 0 || fy <= 0 || fz <= 0) continue;
      let depth: number, ex = 0, ey = 0, ez = 0;
      if (fx <= fy && fx <= fz) {
        depth = fx;
        ex = lx >= 0 ? 1 : -1;
      } else if (fy <= fz) {
        depth = fy;
        ey = ly >= 0 ? 1 : -1;
      } else {
        depth = fz;
        ez = lz >= 0 ? 1 : -1;
      }
      if (depth <= best) continue;
      best = depth;
      hit[0] = px;
      hit[1] = py;
      hit[2] = pz;
      hit[3] = C[0] * ex + C[1] * ey + C[2] * ez;
      hit[4] = C[3] * ex + C[4] * ey + C[5] * ez;
      hit[5] = C[6] * ex + C[7] * ey + C[8] * ez;
      hit[6] = depth;
    }
    return best > 0;
  }

  /**
   * Contact of car sphere k (bumpers, cab, wing tips, wheels) with cone i: against the tapered body in the plane
   * through the cone axis and the sphere centre (so the normal follows the cone's slant), and against the corners of
   * the base plate. Fills hit like boxContact.
   */
  private sphereContact(i: number, k: number): boolean {
    const S = this.carSph;
    const sx = S[k * 4], sy = S[k * 4 + 1], sz = S[k * 4 + 2], sr = S[k * 4 + 3];
    const o = i * 3;
    const P = this.pos;
    const R = this.R;
    const hit = this.hit;
    // base bottom centre and axis
    const ux = R[1], uy = R[4], uz = R[7];
    const bx = P[o] - ux * COM_Y, by = P[o + 1] - uy * COM_Y, bz = P[o + 2] - uz * COM_Y;
    const dx = sx - bx, dy = sy - by, dz = sz - bz;
    const a = dx * ux + dy * uy + dz * uz;
    if (a < -sr || a > CONE_HEIGHT + sr) return false;
    let wx = dx - a * ux, wy = dy - a * uy, wz = dz - a * uz;
    const rho = Math.sqrt(wx * wx + wy * wy + wz * wz);
    if (rho > BASE_HALF * 1.5 + sr) return false;
    if (rho > 1e-6) {
      wx /= rho;
      wy /= rho;
      wz /= rho;
    } else {
      wx = R[0];
      wy = R[3];
      wz = R[6];
    }
    let best = 0;
    // body: the profile segment (r0, y0) -> (r1, y1) in the (radius, height) half-plane
    {
      const pr = BODY_R0, pa = BASE_T, qr = BODY_R1, qa = CONE_HEIGHT;
      const er = qr - pr, ea = qa - pa;
      let t = ((rho - pr) * er + (a - pa) * ea) / (er * er + ea * ea);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const cr = pr + er * t, ca = pa + ea * t;
      let vr = rho - cr, va = a - ca;
      let d = Math.sqrt(vr * vr + va * va);
      const inside = a > pa && a < qa && rho < pr + er * ((a - pa) / ea);
      if (inside) {
        // centre inside the body: out along the profile's outward normal
        const nl = Math.sqrt(ea * ea + er * er);
        vr = ea / nl;
        va = -er / nl;
        d = -d;
      } else if (d > 1e-9) {
        vr /= d;
        va /= d;
      }
      const depth = sr - d;
      if (depth > best) {
        best = depth;
        // outward cone normal (towards the sphere) in 3D; the contact normal from the car towards the cone is minus it
        const ox = wx * vr + ux * va, oy = wy * vr + uy * va, oz = wz * vr + uz * va;
        hit[3] = -ox;
        hit[4] = -oy;
        hit[5] = -oz;
        hit[0] = sx - ox * sr;
        hit[1] = sy - oy * sr;
        hit[2] = sz - oz * sr;
        hit[6] = depth;
      }
    }
    // base plate corners (a wheel rolling onto the plate, a bumper low over the ground)
    for (let c = 0; c < 4; c++) {
      const lx = c & 1 ? BASE_HALF : -BASE_HALF, lz = c & 2 ? BASE_HALF : -BASE_HALF, ly = BASE_T * 0.5 - COM_Y;
      const cx = P[o] + R[0] * lx + R[1] * ly + R[2] * lz;
      const cy = P[o + 1] + R[3] * lx + R[4] * ly + R[5] * lz;
      const cz = P[o + 2] + R[6] * lx + R[7] * ly + R[8] * lz;
      const ex = cx - sx, ey = cy - sy, ez = cz - sz;
      const d = Math.sqrt(ex * ex + ey * ey + ez * ez);
      const depth = sr + BASE_T * 0.5 - d;
      if (depth <= best || d < 1e-9) continue;
      best = depth;
      hit[3] = ex / d;
      hit[4] = ey / d;
      hit[5] = ez / d;
      hit[0] = sx + hit[3] * sr;
      hit[1] = sy + hit[4] * sr;
      hit[2] = sz + hit[5] * sr;
      hit[6] = depth;
    }
    return best > 0;
  }

  // ---- one cone, one substep --------------------------------------------------------------------------

  private substepCone(i: number, h: number): void {
    const o = i * 3;
    const P = this.pos, V = this.vel, W = this.ang;
    this.frame(i, this.R, this.Iw);
    const R = this.R;
    // 1. the cars: each one's hull box, then each sphere (bumpers, cab, wings, wheels); each contact resolved at once
    let carHit = 0;
    for (const c of this.carsNear) {
      this.use(c);
      for (let k = -1; k < this.carSphN; k++) {
        if (!(k < 0 ? this.boxContact(i) : this.sphereContact(i, k))) continue;
        const hit = this.hit;
        const nx = hit[3], ny = hit[4], nz = hit[5];
        // the light cone gives way: push it out of the car
        const push = hit[6] * 0.9;
        P[o] += nx * push;
        P[o + 1] += ny * push;
        P[o + 2] += nz * push;
        const hx = hit[0], hy = hit[1], hz = hit[2];
        const rx = hx - P[o], ry = hy - P[o + 1], rz = hz - P[o + 2];
        const cv = this.car.state.velocity, cw = this.car.state.angularVelocity;
        const ax = hx - this.carP[0], ay = hy - this.carP[1], az = hz - this.carP[2];
        // relative velocity cone - car at the contact
        const vrx = V[o] + W[o + 1] * rz - W[o + 2] * ry - (cv.x + cw.y * az - cw.z * ay);
        const vry = V[o + 1] + W[o + 2] * rx - W[o] * rz - (cv.y + cw.z * ax - cw.x * az);
        const vrz = V[o + 2] + W[o] * ry - W[o + 1] * rx - (cv.z + cw.x * ay - cw.y * ax);
        const vn = vrx * nx + vry * ny + vrz * nz;
        if (vn >= 0) continue;
        const kc = invEff(this.Iw, nx, ny, nz, rx, ry, rz);
        const kk = this.car.propInvMass(nx, ny, nz, hx, hy, hz);
        const jn = (-(1 + this.tune.eCar) * vn) / (kc + kk);
        let jx = nx * jn, jy = ny * jn, jz = nz * jn;
        // friction: the car drags the cone sideways / spins it
        const tx0 = vrx - vn * nx, ty0 = vry - vn * ny, tz0 = vrz - vn * nz;
        const vt = Math.sqrt(tx0 * tx0 + ty0 * ty0 + tz0 * tz0);
        if (vt > 1e-5) {
          const tx = tx0 / vt, ty = ty0 / vt, tz = tz0 / vt;
          const kt = invEff(this.Iw, tx, ty, tz, rx, ry, rz) + this.car.propInvMass(tx, ty, tz, hx, hy, hz);
          const jt = Math.min(MU_CAR * jn, vt / kt);
          jx -= tx * jt;
          jy -= ty * jt;
          jz -= tz * jt;
        }
        this.applyImpulse(i, this.Iw, jx, jy, jz, rx, ry, rz);
        this.car.applyPropImpulse(-jx, -jy, -jz, hx, hy, hz);
        const lh = this.lastHit;
        lh.part = k;
        lh.aboveCom = rx * R[1] + ry * R[4] + rz * R[7];
        lh.nx = nx;
        lh.ny = ny;
        lh.nz = nz;
        lh.jn = jn;
        this.awake[i] = 1;
        this.rest[i] = 0;
        if (-vn > carHit) carHit = -vn;
        if (-vn > 0.35 && this.soundCool[i] <= 0) {
          this.soundCool[i] = 0.12;
          bus.emit('impact', { x: hx, y: hy, z: hz, nx: -nx, ny: -ny, nz: -nz, impulse: jn, speed: -vn, target: 'cone', targetId: this.spots[i].id, car: this.car.carId });
        }
      }
    }
    if (!this.awake[i]) return;

    // 2. free flight
    V[o + 1] -= GRAVITY * h;

    // 3. ground contacts (base corners + tip), sequential impulses
    const g = this.ground;
    const C = this.cont;
    let nc = 0;
    for (const l of GROUND_PTS) {
      const px = P[o] + R[0] * l[0] + R[1] * l[1] + R[2] * l[2];
      const py = P[o + 1] + R[3] * l[0] + R[4] * l[1] + R[5] * l[2];
      const pz = P[o + 2] + R[6] * l[0] + R[7] * l[1] + R[8] * l[2];
      const gh = g.heightAt(px, pz);
      if (py > gh + 0.001) continue;
      g.normalAt(px, pz, _n);
      const depth = (gh - py) * _n.y;
      const rx = px - P[o], ry = py - P[o + 1], rz = pz - P[o + 2];
      const b = nc * 16;
      C[b] = rx;
      C[b + 1] = ry;
      C[b + 2] = rz;
      C[b + 3] = _n.x;
      C[b + 4] = _n.y;
      C[b + 5] = _n.z;
      C[b + 6] = invEff(this.Iw, _n.x, _n.y, _n.z, rx, ry, rz);
      const vn0 = this.pointVel(i, rx, ry, rz, _n.x, _n.y, _n.z);
      const bias = depth > SLOP ? Math.min(1, (BETA / h) * (depth - SLOP)) : 0;
      C[b + 7] = Math.max(bias, vn0 < -0.7 ? -E_GROUND * vn0 : 0);
      C[b + 8] = 0; // accumulated normal impulse
      C[b + 9] = C[b + 10] = C[b + 11] = 0; // accumulated friction impulse
      if (vn0 < -0.9 && this.soundCool[i] <= 0) {
        this.soundCool[i] = 0.15;
        // (no car: a cone landing never shakes the player's view)
        bus.emit('impact', { x: px, y: py, z: pz, nx: _n.x, ny: _n.y, nz: _n.z, impulse: MASS * -vn0, speed: -vn0 * 0.6, target: 'cone', targetId: this.spots[i].id, car: -1 });
      }
      nc++;
    }
    const T = this.tune;
    const slide = Math.hypot(V[o], V[o + 2]);
    const mu = T.muGround + (T.muPlough - T.muGround) * Math.min(1, slide / T.ploughSpeed);
    for (let it = 0; it < 8 && nc > 0; it++) {
      for (let c = 0; c < nc; c++) {
        const b = c * 16;
        const rx = C[b], ry = C[b + 1], rz = C[b + 2], nx = C[b + 3], ny = C[b + 4], nz = C[b + 5];
        const vn = this.pointVel(i, rx, ry, rz, nx, ny, nz);
        let jn = C[b + 8] + (C[b + 7] - vn) / C[b + 6];
        if (jn < 0) jn = 0;
        const dj = jn - C[b + 8];
        C[b + 8] = jn;
        if (dj !== 0) this.applyImpulse(i, this.Iw, nx * dj, ny * dj, nz * dj, rx, ry, rz);
        // friction (accumulated, clamped to the friction cone)
        const vx = V[o] + W[o + 1] * rz - W[o + 2] * ry;
        const vy = V[o + 1] + W[o + 2] * rx - W[o] * rz;
        const vz = V[o + 2] + W[o] * ry - W[o + 1] * rx;
        const vnn = vx * nx + vy * ny + vz * nz;
        const tx0 = vx - vnn * nx, ty0 = vy - vnn * ny, tz0 = vz - vnn * nz;
        const vt = Math.sqrt(tx0 * tx0 + ty0 * ty0 + tz0 * tz0);
        if (vt < 1e-7) continue;
        const tx = tx0 / vt, ty = ty0 / vt, tz = tz0 / vt;
        const kt = invEff(this.Iw, tx, ty, tz, rx, ry, rz);
        let fx = C[b + 9] - (tx * vt) / kt, fy = C[b + 10] - (ty * vt) / kt, fz = C[b + 11] - (tz * vt) / kt;
        const fl = Math.sqrt(fx * fx + fy * fy + fz * fz);
        const lim = mu * jn;
        if (fl > lim) {
          const k = lim / fl;
          fx *= k;
          fy *= k;
          fz *= k;
        }
        const dx = fx - C[b + 9], dy = fy - C[b + 10], dz = fz - C[b + 11];
        C[b + 9] = fx;
        C[b + 10] = fy;
        C[b + 11] = fz;
        this.applyImpulse(i, this.Iw, dx, dy, dz, rx, ry, rz);
      }
    }

    // 4. integrate, with a little air drag and rolling resistance on the ground
    const lin = Math.exp(-0.15 * h);
    const rot = Math.exp(-(nc > 0 ? 2.5 : 0.2) * h);
    V[o] *= lin;
    V[o + 1] *= lin;
    V[o + 2] *= lin;
    W[o] *= rot;
    W[o + 1] *= rot;
    W[o + 2] *= rot;
    P[o] += V[o] * h;
    P[o + 1] += V[o + 1] * h;
    P[o + 2] += V[o + 2] * h;
    this.integrateRotation(i, h);
    this.keepInside(i);

    // 5. sleep once it lies still on the ground
    const v2 = V[o] * V[o] + V[o + 1] * V[o + 1] + V[o + 2] * V[o + 2];
    const w2 = W[o] * W[o] + W[o + 1] * W[o + 1] + W[o + 2] * W[o + 2];
    if (nc > 0 && v2 < 0.004 && w2 < 0.06 && carHit === 0) {
      this.rest[i] += h;
      if (this.rest[i] > 0.4) {
        this.awake[i] = 0;
        V.fill(0, o, o + 3);
        W.fill(0, o, o + 3);
      }
    } else this.rest[i] = 0;
    // lost (numerical blow-up, fell through): back home
    if (!Number.isFinite(P[o] + P[o + 1] + P[o + 2]) || P[o + 1] < g.heightAt(P[o], P[o + 2]) - 0.3) this.resetOne(i);
  }

  /** Cone i against cone j (cone i is awake): deepest sphere pair, two-body impulse. */
  private conePair(i: number, j: number): void {
    const P = this.pos;
    const oi = i * 3, oj = j * 3;
    const dx0 = P[oj] - P[oi], dy0 = P[oj + 1] - P[oi + 1], dz0 = P[oj + 2] - P[oi + 2];
    if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 > 0.45 * 0.45) return;
    this.frame(i, this.R, this.Iw);
    this.frame(j, this.R2, this.Iw2);
    const Ri = this.R, Rj = this.R2;
    let best = 0;
    let bnx = 0, bny = 0, bnz = 0, bpx = 0, bpy = 0, bpz = 0;
    for (const [, ya, , ra] of BODY) {
      const la = ya - COM_Y;
      const ax = P[oi] + Ri[1] * la, ay = P[oi + 1] + Ri[4] * la, az = P[oi + 2] + Ri[7] * la;
      for (const [, yb, , rb] of BODY) {
        const lb = yb - COM_Y;
        const bx = P[oj] + Rj[1] * lb, by = P[oj + 1] + Rj[4] * lb, bz = P[oj + 2] + Rj[7] * lb;
        const dx = bx - ax, dy = by - ay, dz = bz - az;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const depth = ra + rb - d;
        if (depth <= best || d < 1e-6) continue;
        best = depth;
        bnx = dx / d;
        bny = dy / d;
        bnz = dz / d;
        bpx = ax + bnx * ra;
        bpy = ay + bny * ra;
        bpz = az + bnz * ra;
      }
    }
    if (best <= 0) return;
    // split the overlap, then a two-body impulse along the normal (i -> j)
    P[oi] -= bnx * best * 0.5;
    P[oi + 1] -= bny * best * 0.5;
    P[oi + 2] -= bnz * best * 0.5;
    P[oj] += bnx * best * 0.5;
    P[oj + 1] += bny * best * 0.5;
    P[oj + 2] += bnz * best * 0.5;
    const rix = bpx - P[oi], riy = bpy - P[oi + 1], riz = bpz - P[oi + 2];
    const rjx = bpx - P[oj], rjy = bpy - P[oj + 1], rjz = bpz - P[oj + 2];
    const vn = this.pointVel(j, rjx, rjy, rjz, bnx, bny, bnz) - this.pointVel(i, rix, riy, riz, bnx, bny, bnz);
    if (vn >= 0) return;
    const jn = (-(1 + this.tune.eCar) * vn) / (invEff(this.Iw, bnx, bny, bnz, rix, riy, riz) + invEff(this.Iw2, bnx, bny, bnz, rjx, rjy, rjz));
    this.applyImpulse(i, this.Iw, -bnx * jn, -bny * jn, -bnz * jn, rix, riy, riz);
    this.applyImpulse(j, this.Iw2, bnx * jn, bny * jn, bnz * jn, rjx, rjy, rjz);
    this.awake[j] = 1;
    this.rest[j] = 0;
  }

  // ---- rigid body helpers ------------------------------------------------------------------------------

  /** Rotation matrix and inverse world inertia of cone i. */
  private frame(i: number, R: Float64Array, Iw: Float64Array): void {
    const q = i * 4;
    quatToMat(this.quat[q], this.quat[q + 1], this.quat[q + 2], this.quat[q + 3], R);
    // Iw = R diag(INV_I) R^T
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) {
        Iw[a * 3 + b] = R[a * 3] * INV_I[0] * R[b * 3] + R[a * 3 + 1] * INV_I[1] * R[b * 3 + 1] + R[a * 3 + 2] * INV_I[2] * R[b * 3 + 2];
      }
    }
  }

  /** Velocity of the point at offset r of cone i along n. */
  private pointVel(i: number, rx: number, ry: number, rz: number, nx: number, ny: number, nz: number): number {
    const o = i * 3;
    const V = this.vel, W = this.ang;
    const vx = V[o] + W[o + 1] * rz - W[o + 2] * ry;
    const vy = V[o + 1] + W[o + 2] * rx - W[o] * rz;
    const vz = V[o + 2] + W[o] * ry - W[o + 1] * rx;
    return vx * nx + vy * ny + vz * nz;
  }

  private applyImpulse(i: number, Iw: Float64Array, jx: number, jy: number, jz: number, rx: number, ry: number, rz: number): void {
    const o = i * 3;
    const V = this.vel, W = this.ang;
    V[o] += jx * INV_MASS;
    V[o + 1] += jy * INV_MASS;
    V[o + 2] += jz * INV_MASS;
    const cx = ry * jz - rz * jy, cy = rz * jx - rx * jz, cz = rx * jy - ry * jx;
    W[o] += Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
    W[o + 1] += Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
    W[o + 2] += Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
  }

  private integrateRotation(i: number, h: number): void {
    const q = i * 4, o = i * 3;
    const Q = this.quat, W = this.ang;
    const wx = W[o], wy = W[o + 1], wz = W[o + 2];
    const x = Q[q], y = Q[q + 1], z = Q[q + 2], w = Q[q + 3];
    // dq = 0.5 * (0, w) * q
    let nx = x + 0.5 * h * (wx * w + wy * z - wz * y);
    let ny = y + 0.5 * h * (wy * w + wz * x - wx * z);
    let nz = z + 0.5 * h * (wz * w + wx * y - wy * x);
    let nw = w + 0.5 * h * (-wx * x - wy * y - wz * z);
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    nw /= l;
    Q[q] = nx;
    Q[q + 1] = ny;
    Q[q + 2] = nz;
    Q[q + 3] = nw;
  }

  /** The fence keeps every cone in the garden. */
  private keepInside(i: number): void {
    const o = i * 3;
    const P = this.pos, V = this.vel;
    const m = 0.1;
    if (P[o] < WORLD.minX + m) {
      P[o] = WORLD.minX + m;
      if (V[o] < 0) V[o] *= -0.3;
    } else if (P[o] > WORLD.maxX - m) {
      P[o] = WORLD.maxX - m;
      if (V[o] > 0) V[o] *= -0.3;
    }
    if (P[o + 2] < WORLD.minZ + m) {
      P[o + 2] = WORLD.minZ + m;
      if (V[o + 2] < 0) V[o + 2] *= -0.3;
    } else if (P[o + 2] > WORLD.maxZ - m) {
      P[o + 2] = WORLD.maxZ - m;
      if (V[o + 2] > 0) V[o + 2] *= -0.3;
    }
  }

  private resetOne(i: number): void {
    // reset() recomputes all homes; keep the others where they are
    const keepP = this.pos.slice();
    const keepQ = this.quat.slice();
    const keepV = this.vel.slice();
    const keepW = this.ang.slice();
    const keepA = this.awake.slice();
    this.reset();
    for (let k = 0; k < this.n; k++) {
      if (k === i) continue;
      this.pos.set(keepP.subarray(k * 3, k * 3 + 3), k * 3);
      this.vel.set(keepV.subarray(k * 3, k * 3 + 3), k * 3);
      this.ang.set(keepW.subarray(k * 3, k * 3 + 3), k * 3);
      this.quat.set(keepQ.subarray(k * 4, k * 4 + 4), k * 4);
      this.awake[k] = keepA[k];
    }
  }
}

// ---- helpers ------------------------------------------------------------------------------------------

function quatToMat(x: number, y: number, z: number, w: number, R: Float64Array): void {
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  R[0] = 1 - 2 * (yy + zz);
  R[1] = 2 * (xy - wz);
  R[2] = 2 * (xz + wy);
  R[3] = 2 * (xy + wz);
  R[4] = 1 - 2 * (xx + zz);
  R[5] = 2 * (yz - wx);
  R[6] = 2 * (xz - wy);
  R[7] = 2 * (yz + wx);
  R[8] = 1 - 2 * (xx + yy);
}

/** 1 / effective mass of a cone for an impulse along unit n at offset r. */
function invEff(Iw: Float64Array, nx: number, ny: number, nz: number, rx: number, ry: number, rz: number): number {
  const cx = ry * nz - rz * ny, cy = rz * nx - rx * nz, cz = rx * ny - ry * nx;
  const ax = Iw[0] * cx + Iw[1] * cy + Iw[2] * cz;
  const ay = Iw[3] * cx + Iw[4] * cy + Iw[5] * cz;
  const az = Iw[6] * cx + Iw[7] * cy + Iw[8] * cz;
  return INV_MASS + cx * ax + cy * ay + cz * az;
}

/** Squared distance from (x, z) to the segment a-b. */
function distToSeg2(x: number, z: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 1e-12 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = x - ax - dx * t, ez = z - az - dz * t;
  return ex * ex + ez * ez;
}

/** A small traffic cone: square black base, orange body with two white reflective collars. Origin: base bottom. */
function coneGeometry(): THREE.BufferGeometry {
  const orange = srgb(0xf05a14);
  const white = srgb(0xf2f2ea);
  const black = srgb(0x1f1f1e);
  // body: lathe profile (radius, height) with duplicated rows at colour edges (hard colour bands)
  const bands: Array<[number, THREE.Color]> = [[0.0, orange], [0.118, white], [0.158, orange], [0.19, white], [0.214, orange]];
  const rAt = (y: number) => 0.066 - (0.066 - 0.011) * ((y - BASE_T) / (CONE_HEIGHT - 0.008 - BASE_T));
  const prof: Array<[number, number, THREE.Color]> = [[0.074, BASE_T, orange], [0.068, BASE_T + 0.006, orange]];
  for (let b = 1; b < bands.length; b++) {
    const y = bands[b][0];
    prof.push([rAt(y), y, bands[b - 1][1]], [rAt(y), y, bands[b][1]]);
  }
  prof.push([rAt(CONE_HEIGHT - 0.008), CONE_HEIGHT - 0.008, orange], [0.006, CONE_HEIGHT, orange], [0, CONE_HEIGHT, orange]);
  const seg = 24;
  const lathe = new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(r, y)), seg);
  {
    const cols = new Float32Array(lathe.attributes.position.count * 3);
    // LatheGeometry: (segments + 1) columns of profile.length vertices
    for (let s = 0; s <= seg; s++) {
      for (let k = 0; k < prof.length; k++) {
        const c = prof[k][2];
        const v = (s * prof.length + k) * 3;
        cols[v] = c.r;
        cols[v + 1] = c.g;
        cols[v + 2] = c.b;
      }
    }
    lathe.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  }
  // base plate with a small chamfer look (two stacked boxes)
  const plate = new THREE.BoxGeometry(BASE_HALF * 2, BASE_T * 0.7, BASE_HALF * 2);
  plate.translate(0, BASE_T * 0.35, 0);
  const lip = new THREE.BoxGeometry(BASE_HALF * 2 - 0.012, BASE_T * 0.3, BASE_HALF * 2 - 0.012);
  lip.translate(0, BASE_T * 0.85, 0);
  const paint = (geo: THREE.BufferGeometry, c: THREE.Color) => {
    const n = geo.attributes.position.count;
    const cols = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) {
      cols[v * 3] = c.r;
      cols[v * 3 + 1] = c.g;
      cols[v * 3 + 2] = c.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    return geo.index ? geo.toNonIndexed() : geo;
  };
  const parts = [paint(plate, black), paint(lip, black), lathe.index ? lathe.toNonIndexed() : lathe];
  // merge (position, normal, color)
  let count = 0;
  for (const p of parts) count += p.attributes.position.count;
  const pos = new Float32Array(count * 3);
  const nor = new Float32Array(count * 3);
  const col = new Float32Array(count * 3);
  let at = 0;
  for (const p of parts) {
    pos.set(p.attributes.position.array as Float32Array, at * 3);
    nor.set(p.attributes.normal.array as Float32Array, at * 3);
    col.set(p.attributes.color.array as Float32Array, at * 3);
    at += p.attributes.position.count;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeBoundingSphere();
  for (const p of [plate, lip, lathe, ...parts]) if (p !== g) p.dispose();
  return g;
}

