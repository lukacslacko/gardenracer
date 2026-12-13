// AI opponents: a few RC cars that race round the active track with the player, just for fun (no scores, no start
// or finish). Owner: integration (opponents).
//
// Each opponent is a full VehiclePhysics car (its own carId: own ground wheel slots, events tagged, no 'carReset')
// with a CarModel in its own colours (no real headlight: lens LEDs and tail glow only) and an OpponentDriver on the
// track's racing line (RacingLine.ts). Two knobs (Settings → Opponents): the drivers' skill, and how good their car
// is compared to the player's — the player's current car setup scaled in top speed, motor torque and tyre grip.
// Cars touch each other: car against car contacts (sphere sets of hull, cab, wing, bumpers and wheels) exchange
// two-body impulses once per tick. T (restart lap) and choosing a track line everybody up behind the start.
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { makeControlInput, type ControlInput, type TrackDef, type VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { CarModel } from '../vehicle/CarModel';
import { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import { OpponentDriver } from './OpponentDriver';
import { buildRacingLine, type RacingLine } from './RacingLine';
import type { CarOnLine } from './Racecraft';
import { TerrainLine } from './TerrainLine';
import { ClearanceField, planClock } from './Detour';

export const MAX_OPPONENTS = 5;

/**
 * The opponents' team colours: hue rotation (rad, in the shader's linear YIQ) that turns the livery's blue into the
 * team colour, and the tint the white bodywork takes (computed from the target colours #d8211b, #1fa33a, #f2c218,
 * #8a2be2, #12b5b0).
 */
const PALETTE: Array<{ name: string; hue: number; tint: readonly [number, number, number] }> = [
  { name: 'red', hue: -2.142, tint: [1.0, 0.32, 0.31] },
  { name: 'green', hue: 1.691, tint: [0.33, 1.0, 0.38] },
  { name: 'yellow', hue: -2.717, tint: [1.0, 0.73, 0.31] },
  { name: 'purple', hue: -0.563, tint: [0.53, 0.32, 1.0] },
  { name: 'teal', hue: 1.043, tint: [0.31, 1.0, 0.96] },
];
export const CAR_NAMES = ['player', ...PALETTE.map(p => p.name)];

/** each driver a little different around the chosen skill */
const SKILL_SPREAD = [0, -0.07, 0.05, -0.11, 0.08];

/** the car setup the opponents start from (the player's, see settings.ts) */
export interface OpponentCarSetup {
  carTopSpeed: number;
  carAccel: number;
  carTurning: number;
  carLock: number;
}

interface Opponent {
  physics: VehiclePhysics;
  model: CarModel;
  driver: OpponentDriver;
  ctl: ControlInput;
  render: VehicleState;
  onLine: CarOnLine;
  base: { stallTorque: number; grip: number };
  /** puts this car back on its wheels (marshal) — made once, the driver calls it */
  rescue: (x: number, z: number, yaw: number) => void;
}

/** car-to-car collision spheres in the chassis frame (x, y, z, r): hull, cab, wing tips, bumpers (+ the wheels) */
const CAR_SPHERES: Array<[number, number, number, number]> = [
  [-0.07, 0.01, -0.15, 0.06], [0.07, 0.01, -0.15, 0.06], [-0.07, 0.01, 0, 0.06], [0.07, 0.01, 0, 0.06],
  [-0.07, 0.01, 0.15, 0.06], [0.07, 0.01, 0.15, 0.06],
  ...DEFAULT_SPEC.spheres.map((s) => [s.center[0], s.center[1], s.center[2], s.radius] as [number, number, number, number]),
];
const NSPH = CAR_SPHERES.length + 4;
const E_CAR = 0.15;
const MU_CAR = 0.25;

export class Opponents {
  readonly list: Opponent[] = [];
  /** how many race (0..MAX_OPPONENTS) */
  count = 0;
  skill = 0.6;
  /** opponents' car vs the player's: 0.7 .. 1.3 */
  carFactor = 1;
  private setup: OpponentCarSetup = { carTopSpeed: 55, carAccel: 0.85, carTurning: 0.9, carLock: 1 };
  private line: RacingLine | null = null;
  private terrain: TerrainLine | null = null;
  private field: ClearanceField | null = null;
  private track: TrackDef | null = null;
  private readonly all: CarOnLine[] = [];
  private readonly sph: Float64Array[] = [];
  private readonly pairCool = new Map<number, number>();
  private warnedNoTrack = false;
  private readonly others: CarOnLine[] = [];
  private readonly soundArr: VehicleState[] = [];
  private readonly playerOnLine: CarOnLine = { idx: 0, s: 0, off: 0, lateral: 0, v: 0, x: 0, z: 0, hx: 0, hz: -1, busy: false };
  private playerIdx = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly ground: GroundSim,
    private readonly quality: QualitySettings,
    private readonly player: VehiclePhysics,
  ) {}

  /** The opponents that are racing now (kept up to date by refresh(); do not modify). */
  get active(): readonly Opponent[] {
    return this.activeList;
  }

  /** Every car on the track, the player's first (cones, contacts; do not modify). */
  get cars(): VehiclePhysics[] {
    return this.carList;
  }

  private readonly activeList: Opponent[] = [];
  private readonly carList: VehiclePhysics[] = [];

  /** after a change of count or track: the racing list, the car list, which models show */
  private refresh(): void {
    this.activeList.length = 0;
    this.carList.length = 0;
    this.carList.push(this.player);
    if (this.line) {
      for (let i = 0; i < this.count; i++) {
        this.activeList.push(this.list[i]);
        this.carList.push(this.list[i].physics);
      }
    }
    this.list.forEach((o, i) => {
      o.model.root.visible = !!this.line && i < this.count;
    });
  }

  /** the racing opponents' car states (for their sounds; reused array) */
  get soundStates(): VehicleState[] {
    const a = this.soundArr;
    a.length = 0;
    for (const o of this.active) a.push(o.physics.state);
    return a;
  }

  get racingLine(): RacingLine | null {
    return this.line;
  }

  /** Apply the settings. A change in the number of opponents lines everybody up again. */
  configure(count: number, skill: number, carFactor: number, setup: OpponentCarSetup): void {
    const n = Math.max(0, Math.min(MAX_OPPONENTS, Math.round(count)));
    const grew = n !== this.count;
    this.skill = Math.max(0, Math.min(1, skill));
    this.carFactor = Math.max(0.5, Math.min(1.5, carFactor));
    this.setup = { ...setup };
    if (this.line && !this.terrain && n > 0) this.terrain = new TerrainLine(this.line, this.ground);
    while (this.list.length < n) this.create(this.list.length);
    this.count = n;
    for (let i = 0; i < this.list.length; i++) this.tune(this.list[i]);
    this.refresh();
    if (grew && n > 0) {
      if (!this.line) {
        if (!this.warnedNoTrack) bus.emit('notify', { text: 'Opponents race on a track — press M and pick or make one', kind: 'info', duration: 4 });
        this.warnedNoTrack = true;
      } else this.regroup();
    }
  }

  /**
   * The active track changed or was edited: a new racing line (the drivers find it from wherever they are). Game
   * lines everybody up with regroup() once the player's car is on the start line.
   */
  setTrack(t: TrackDef | null): void {
    this.track = t;
    this.line = t && t.gates.length >= 2 ? buildRacingLine(t) : null;
    // the garden's clearance field for the drivers' detour planner (static obstacles + fence)
    this.field = this.line ? new ClearanceField() : null;
    this.terrain = this.line && this.list.length ? new TerrainLine(this.line, this.ground) : null;
    for (const o of this.list) o.driver.setLine(this.terrain, this.field);
    this.refresh();
  }

  get trackId(): string | null {
    return this.track?.id ?? null;
  }

  /**
   * Line the opponents up on the racing line behind the start (staggered left / right, a car length apart), clear of
   * the player's car.
   */
  regroup(): void {
    const L = this.line;
    if (!L) return;
    const ds = L.length / L.n;
    const g0 = L.gateIdx[0];
    const pp = this.player.state.position;
    let back = 2.3;
    for (let k = 0; k < this.count; k++) {
      const o = this.list[k];
      let i = 0, x = 0, z = 0;
      for (let tries = 0; tries < 20; tries++) {
        i = (((g0 - Math.round(back / ds)) % L.n) + L.n) % L.n;
        const side = k % 2 === 0 ? 1 : -1;
        const off = Math.max(-L.left[i], Math.min(L.right[i], 0.27 * side));
        x = L.x[i] - L.tz[i] * off;
        z = L.z[i] + L.tx[i] * off;
        if (Math.hypot(x - pp.x, z - pp.z) > 0.75) break;
        back += 0.4;
      }
      back += 0.55;
      o.physics.reset(x, z, Math.atan2(-L.tx[i], -L.tz[i]));
      o.driver.reset(i);
      this.syncRender(o, 1);
    }
  }

  /** One tick: every opponent's driver decides, its car moves. */
  step(dt: number): void {
    const act = this.active;
    if (!act.length) return;
    planClock.t += dt;
    this.terrain!.update();
    // where everybody is on the line (the player first)
    const all = this.all;
    all.length = 0;
    all.push(this.locate(this.player, -1, this.playerOnLine));
    for (const o of act) {
      all.push(this.locate(o.physics, o.driver.idx, o.onLine));
      o.onLine.busy = o.driver.busy;
    }
    for (let k = 0; k < act.length; k++) {
      const o = act[k];
      const others = this.others;
      others.length = 0;
      for (let m = 0; m < all.length; m++) if (m !== k + 1) others.push(all[m]);
      o.driver.drive(o.physics, all[k + 1], others, dt, o.ctl, o.rescue);
      o.physics.step(dt, o.ctl);
    }
  }

  /** Nearest line point (local search around `hint`, global when lost), offset and speed along the line. */
  private locate(car: VehiclePhysics, hint: number, out: CarOnLine): CarOnLine {
    const L = this.line!;
    const p = car.state.position;
    const h = hint >= 0 ? hint : this.playerIdx;
    let best = h, bd = Infinity;
    for (let k = -12; k <= 40; k++) {
      const i = (((h + k) % L.n) + L.n) % L.n;
      const d = (L.x[i] - p.x) ** 2 + (L.z[i] - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (bd > 2.5 * 2.5) {
      for (let i = 0; i < L.n; i++) {
        const d = (L.x[i] - p.x) ** 2 + (L.z[i] - p.z) ** 2;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
    }
    if (hint < 0) this.playerIdx = best;
    const v = car.state.velocity;
    out.idx = best;
    // Resolve gaps below the 25 cm line spacing for side-by-side driving.
    out.s = L.s[best] + (p.x - L.x[best]) * L.tx[best] + (p.z - L.z[best]) * L.tz[best];
    out.off = (p.x - L.x[best]) * -L.tz[best] + (p.z - L.z[best]) * L.tx[best];
    out.lateral = v.z * L.tx[best] - v.x * L.tz[best];
    out.v = v.x * L.tx[best] + v.z * L.tz[best];
    out.x = p.x;
    out.z = p.z;
    // heading (car forward = -Z of the chassis), horizontal
    const q = car.state.quaternion;
    const hx = -2 * (q.x * q.z + q.w * q.y), hz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const hl = Math.hypot(hx, hz) || 1;
    out.hx = hx / hl;
    out.hz = hz / hl;
    return out;
  }

  /** Put an opponent back on its wheels (marshal), unless another car is right there: then a little further on. */
  private rescue(o: Opponent, x: number, z: number, yaw: number): void {
    const L = this.line!;
    let px = x, pz = z;
    for (let tries = 0; tries < 8; tries++) {
      let clear = true;
      for (const c of this.cars) {
        if (c === o.physics) continue;
        const q = c.state.position;
        if (Math.hypot(q.x - px, q.z - pz) < 0.7) clear = false;
      }
      if (clear) break;
      const i = (o.driver.idx + Math.round(((tries + 1) * 0.8) / (L.length / L.n))) % L.n;
      px = L.x[i];
      pz = L.z[i];
      yaw = Math.atan2(-L.tx[i], -L.tz[i]);
    }
    o.physics.reset(px, pz, yaw, true);
  }

  // ---- car against car ---------------------------------------------------------------------------------------

  /** Contacts between all cars on the track (the player's included), resolved with two-body impulses. */
  contacts(dt: number): void {
    const cars = this.cars;
    if (cars.length < 2) return;
    for (const [k, t] of this.pairCool) this.pairCool.set(k, t - dt);
    for (let a = 0; a < cars.length; a++) this.spheres(cars[a], a);
    for (let a = 0; a < cars.length; a++) {
      for (let b = a + 1; b < cars.length; b++) {
        const pa = cars[a].state.position, pb = cars[b].state.position;
        const dx = pa.x - pb.x, dy = pa.y - pb.y, dz = pa.z - pb.z;
        if (dx * dx + dy * dy + dz * dz > 0.9 * 0.9) continue;
        this.pair(cars[a], cars[b], this.sph[a], this.sph[b], dt, a, b);
      }
    }
  }

  /** world collision spheres of car k into this.sph[k] (x, y, z, r) */
  private spheres(car: VehiclePhysics, k: number): void {
    let S = this.sph[k];
    if (!S) S = this.sph[k] = new Float64Array(NSPH * 4);
    const st = car.state;
    const q = st.quaternion, p = st.position;
    let j = 0;
    const v = _v;
    for (const [x, y, z, r] of CAR_SPHERES) {
      v.set(x, y, z).applyQuaternion(q);
      S[j++] = p.x + v.x;
      S[j++] = p.y + v.y;
      S[j++] = p.z + v.z;
      S[j++] = r;
    }
    for (const w of st.wheels) {
      S[j++] = w.center.x;
      S[j++] = w.center.y;
      S[j++] = w.center.z;
      S[j++] = car.spec.wheelRadius * 0.95;
    }
  }

  private pair(A: VehiclePhysics, B: VehiclePhysics, SA: Float64Array, SB: Float64Array, dt: number, ia: number, ib: number): void {
    let deepest = 0;
    let hitSpeed = 0;
    let hx = 0, hy = 0, hz = 0, hnx = 0, hnz = 0;
    for (let i = 0; i < NSPH; i++) {
      const ax = SA[i * 4], ay = SA[i * 4 + 1], az = SA[i * 4 + 2], ar = SA[i * 4 + 3];
      for (let j = 0; j < NSPH; j++) {
        const bx = SB[j * 4], by = SB[j * 4 + 1], bz = SB[j * 4 + 2], br = SB[j * 4 + 3];
        const dx = bx - ax, dy = by - ay, dz = bz - az;
        const rr = ar + br;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= rr * rr || d2 < 1e-12) continue;
        const d = Math.sqrt(d2);
        const depth = rr - d;
        // normal from A towards B, mostly horizontal (cars push each other sideways, not into the ground)
        let nx = dx / d, ny = (dy / d) * 0.3, nz = dz / d;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl;
        ny /= nl;
        nz /= nl;
        const px = ax + (dx / d) * ar, py = ay + (dy / d) * ar, pz = az + (dz / d) * ar;
        const va = A.state.velocity, wa = A.state.angularVelocity, ca = A.state.position;
        const vb = B.state.velocity, wb = B.state.angularVelocity, cb = B.state.position;
        const rax = px - ca.x, ray = py - ca.y, raz = pz - ca.z;
        const rbx = px - cb.x, rby = py - cb.y, rbz = pz - cb.z;
        // relative velocity of B against A at the contact
        const vrx = vb.x + wb.y * rbz - wb.z * rby - (va.x + wa.y * raz - wa.z * ray);
        const vry = vb.y + wb.z * rbx - wb.x * rbz - (va.y + wa.z * rax - wa.x * raz);
        const vrz = vb.z + wb.x * rby - wb.y * rbx - (va.z + wa.x * ray - wa.y * rax);
        const vn = vrx * nx + vry * ny + vrz * nz;
        // separate at a modest speed proportional to the overlap (no position correction: the bodies are not ours)
        const bias = depth > 0.003 ? Math.min(0.6, ((depth - 0.003) * 0.25) / dt) : 0;
        if (vn >= bias) continue;
        const k = A.propInvMass(nx, ny, nz, px, py, pz) + B.propInvMass(nx, ny, nz, px, py, pz);
        const jn = (Math.max(-(1 + E_CAR) * vn, bias - vn)) / k;
        let jx = nx * jn, jy = ny * jn, jz = nz * jn;
        const tx0 = vrx - vn * nx, ty0 = vry - vn * ny, tz0 = vrz - vn * nz;
        const vt = Math.sqrt(tx0 * tx0 + ty0 * ty0 + tz0 * tz0);
        if (vt > 1e-4) {
          const tx = tx0 / vt, ty = ty0 / vt, tz = tz0 / vt;
          const kt = A.propInvMass(tx, ty, tz, px, py, pz) + B.propInvMass(tx, ty, tz, px, py, pz);
          const jt = Math.min(MU_CAR * jn, vt / kt);
          jx += tx * jt;
          jy += ty * jt;
          jz += tz * jt;
        }
        B.applyPropImpulse(jx, jy, jz, px, py, pz);
        A.applyPropImpulse(-jx, -jy, -jz, px, py, pz);
        if (depth > deepest) {
          deepest = depth;
          hx = px;
          hy = py;
          hz = pz;
          hnx = nx;
          hnz = nz;
        }
        if (-vn > hitSpeed) hitSpeed = -vn;
      }
    }
    // a knock you can hear (and feel, when it is your car)
    const key = ia * 16 + ib;
    if (hitSpeed > 0.6 && (this.pairCool.get(key) ?? 0) <= 0) {
      this.pairCool.set(key, 0.25);
      const car = ia === 0 ? 0 : A.carId;
      bus.emit('impact', { x: hx, y: hy, z: hz, nx: -hnx, ny: 0, nz: -hnz, impulse: hitSpeed * 0.8, speed: hitSpeed, target: 'car', car });
    }
  }

  // ---- visuals ---------------------------------------------------------------------------------------------

  /** Per frame: interpolated poses into the car models. */
  update(alpha: number, dt: number, night: number): void {
    const lights = night > 0.06;
    for (const o of this.active) {
      this.syncRender(o, alpha);
      o.model.setHeadlights(lights);
      o.model.update(dt, o.render, night);
    }
  }

  private syncRender(o: Opponent, alpha: number): void {
    const s = o.physics.state;
    const r = o.render;
    const pos = r.position, quat = r.quaternion;
    Object.assign(r, s);
    r.position = pos;
    r.quaternion = quat;
    pos.lerpVectors(o.physics.prevPosition, s.position, alpha);
    quat.slerpQuaternions(o.physics.prevQuaternion, s.quaternion, alpha);
  }

  // ---- cars ------------------------------------------------------------------------------------------------

  private create(k: number): void {
    const spec = structuredClone(DEFAULT_SPEC);
    const physics = new VehiclePhysics(this.ground, spec, k + 1);
    const pal = PALETTE[k % PALETTE.length];
    const model = new CarModel(DEFAULT_SPEC, { quality: this.quality, opponent: { hue: pal.hue, tint: pal.tint, name: `opponent-${pal.name}` } });
    this.scene.add(model.root);
    const driver = new OpponentDriver(k + 1);
    driver.setLine(this.terrain, this.field);
    const s = physics.state;
    const o: Opponent = {
      physics, model, driver, ctl: makeControlInput(),
      render: { ...s, position: s.position.clone(), quaternion: s.quaternion.clone() },
      onLine: { idx: 0, s: 0, off: 0, lateral: 0, v: 0, x: 0, z: 0, hx: 0, hz: -1, busy: false },
      base: { stallTorque: spec.drivetrain.stallTorque, grip: spec.tire.grip },
      rescue: (x, z, yaw) => this.rescue(o, x, z, yaw),
    };
    this.list.push(o);
    // park it out of the way until it races
    physics.reset(0, 0, 0);
  }

  /** The player's car setup scaled by carFactor (top speed, torque, grip) and this driver's skill. */
  private tune(o: Opponent): void {
    const f = this.carFactor;
    const s = this.setup;
    const ph = o.physics;
    ph.setTuning(s.carTopSpeed, s.carAccel, s.carTurning, s.carLock);
    const d = ph.spec.drivetrain;
    d.maxMotorRpm *= f;
    d.stallTorque = o.base.stallTorque * f;
    ph.spec.tire.grip = o.base.grip * (1 + 0.6 * (f - 1));
    const dr = o.driver;
    const k = this.list.indexOf(o);
    // Keep the whole field close to Ace when the slider is at the top.
    const topFifth = Math.max(0, (this.skill - 0.8) / 0.2);
    const spread = SKILL_SPREAD[k % SKILL_SPREAD.length] * (1 - 0.7 * topFifth);
    dr.skill = Math.max(0, Math.min(1, this.skill + spread));
    dr.vTop = (s.carTopSpeed / 3.6) * f;
    dr.grip = 1 + 0.6 * (f - 1);
    dr.replan();
  }

  /** for tests / stats */
  info(): Array<Record<string, unknown>> {
    return this.active.map((o, i) => ({
      name: PALETTE[i % PALETTE.length].name, skill: +o.driver.skill.toFixed(2), mode: o.driver.mode, laps: o.driver.laps,
      speed: +o.physics.state.forwardSpeed.toFixed(2),
    }));
  }
}

const _v = new THREE.Vector3();
