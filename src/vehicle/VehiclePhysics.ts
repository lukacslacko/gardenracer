// Vehicle dynamics of the 1:8 electric 4WD truggy on the live, deformable garden ground.
//
//  * 6-DOF rigid chassis (spec inertia tensor), 10 substeps per 120 Hz tick (1200 Hz), semi-implicit integration.
//  * Per wheel: suspension with its own unsprung mass (spring + preload, progressive bump stop, linear+quadratic
//    bump/rebound oil damping, anti-roll bars, droop / bump limits), a disc tyre with a crowned (rounded) tread
//    whose footprint (4 x 9 samples) is pressed into the live heightfield along the local ground normals (rut walls
//    and berms push the tyre: worn tracks steer the car; leading samples hitting a step slow it; rut walls narrower
//    than the 2 cm grid can resolve are steepened laterally, see FOOTPRINT in physicsTerrain.ts), progressive
//    radial tyre compliance. Walls are soil: a tyre sliding sideways bulldozes them (the sub-grid steepening fades
//    with its sideways speed) and loose berms / gravel grooves yield (wall strength cap by looseness).
//  * Hot loop is allocation-free: no double crosses a call the JIT may not inline (boxing), see HQ / FootprintQuery.
//  * Transient combined-slip tyre model (physicsTire.ts) with stiction at standstill; surface mu / rolling
//    resistance / softness / water from GroundSim.sample(); bore torque; wading & mud ploughing drag; slip-sinkage
//    lateral bite of a spinning tyre on diggable ground (power slides instead of pirouettes on turf).
//  * Drivetrain (physicsDrivetrain.ts): ESC logic, brushless motor curve, centre/front/rear viscous diffs,
//    brakes, drag brake, standstill hold, handbrake. Wheel spin dynamics with drive reaction on the chassis
//    (throttle / brake pitch the car in the air) and gyroscopic wheel torque.
//  * Rigid collisions (physicsCollision.ts) vs obstacles, shed, fence, ground; soft bushes (drag + weak spring).
//  * Ground coupling: GroundSim.applyWheel once per tick per wheel with the swept contact patch (tick-averaged
//    load & slips); a parked, non-slipping wheel is not re-applied (it would dig itself in forever).
//
// Public API (contract): state, prevPosition, prevQuaternion, spec, reset(x, z, yaw, inPlace?), step(dt, input).
// Extensions: debug (telemetry, see PhysicsDebug), upsideDown, steerLimit(speed), setForwardSpeed(v) (tests),
// groundCoupling (tests), gyroScale. Numeric test scenarios: physicsTests.ts (dev-server dynamic import, not bundled).
import * as THREE from 'three';
import { GRAVITY, WORLD } from '../core/config';
import { bus, type GameEvents } from '../core/events';
import { clamp, saturate } from '../core/math';
import {
  makeSurfaceSample,
  type ControlInput,
  type ImpactEvent,
  type VehicleState,
  type WheelGroundContact,
  type WheelState,
} from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { RigidBody } from './physicsBody';
import { CollisionSystem } from './physicsCollision';
import { Drivetrain } from './physicsDrivetrain';
import {
  FOOTPRINT, footprintStaticDeflection, heightAt, heightQ, HQ, makeFootprintContact, makeFootprintQuery, sampleFootprint, type FootprintContact,
} from './physicsTerrain';
import { TireState, type TireParams } from './physicsTire';
import { DEFAULT_SPEC, type VehicleSpec } from './VehicleSpec';

/** Internal integration rate: step(TICK_DT = 1/120) runs 10 substeps (1200 Hz). */
export const PHYSICS_HZ = 1200;
const SOLVER_ITERATIONS = 6;

/** Per-wheel simulation state (internal). */
interface WheelSim {
  c: number;
  cv: number;
  omega: number;
  spin: number;
  steer: number;
  tire: TireState;
  fp: FootprintContact;
  contact: boolean;
  wasContact: boolean;
  load: number;
  vLong: number;
  vLat: number;
  slipSpeed: number;
  fx: number;
  fy: number;
  /** lateral (car-right) component of the ground normal force (N): + pushes the wheel to the right */
  rutLat: number;
  driveT: number;
  brakeT: number;
  // last substep geometry (world)
  px: number;
  py: number;
  pz: number;
  nx: number;
  ny: number;
  nz: number;
  fwdX: number;
  fwdZ: number;
  // tick aggregates for GroundSim.applyWheel
  aggN: number;
  aggLoad: number;
  aggSlipLong: number;
  aggSlipLat: number;
  aggSpeed: number;
  firstX: number;
  firstZ: number;
  lastX: number;
  lastZ: number;
  chainX: number;
  chainZ: number;
  chainValid: boolean;
  touchdown: number;
  bottomOut: number;
  // per-tick surface derived values
  mu: number;
  rr: number;
  slide: number;
  soft: number;
  water: number;
  /** effective depth of soft wet soil the tyre ploughs through (m) */
  mud: number;
  /** 0..1 how deep a spinning tyre digs in here (slip-sinkage lateral grip) */
  dig: number;
  /** rut wall / berm strength here (FootprintQuery.wallCap) */
  wallCap: number;
}

export interface WheelDebug {
  load: number;
  fx: number;
  fy: number;
  rutLat: number;
  slipRatio: number;
  slipAngle: number;
  sliding: boolean;
  compression: number;
  compressionVel: number;
  omega: number;
  vLong: number;
  vLat: number;
  mu: number;
  driveTorque: number;
  brakeTorque: number;
  samples: number;
}

export interface PhysicsDebug {
  wheels: WheelDebug[];
  /** lateral / longitudinal acceleration in g (car frame, + = right / forward) */
  latG: number;
  longG: number;
  yawRate: number;
  rollDeg: number;
  pitchDeg: number;
  hullContacts: number;
  /** max rigid contact depth this tick (m) */
  maxPenetration: number;
  bushDepth: number;
  escMode: string;
  motorTorque: number;
  stepMs: number;
  impacts: number;
}

export class VehiclePhysics {
  readonly spec: VehicleSpec;
  readonly state: VehicleState;
  /** pose at the start of the last step() (for render interpolation) */
  readonly prevPosition = new THREE.Vector3();
  readonly prevQuaternion = new THREE.Quaternion();
  /** telemetry for tests / debug overlays (updated every step) */
  readonly debug: PhysicsDebug;
  /** set false to stop deforming the ground (tests) */
  groundCoupling = true;
  /** scale of the wheels' gyroscopic reaction (defaults to spec.wheelGyroScale; 1 = physical) */
  gyroScale: number;

  private readonly body: RigidBody;
  private readonly drivetrain: Drivetrain;
  private readonly collisions: CollisionSystem;
  private readonly ws: WheelSim[] = [];
  private readonly tireParams: TireParams;
  private readonly omegas = new Float64Array(4);
  private readonly comp0 = new Float64Array(4);
  /** effective wheel spin inertia incl. the reflected motor rotor */
  private readonly wheelI: number;
  /** wheel's own share of wheelI (its angular momentum / reaction acts on the chassis) */
  private readonly wheelOwnFrac: number;
  private readonly kRow: number;
  private readonly staticLoad: number;
  private readonly pv = new Float64Array(6);
  /** substep length (s) for wheelSubstep() */
  private hSub = 1 / PHYSICS_HZ;
  /** wheel spin angular momentum (world) summed by wheelSubstep() */
  private readonly spinL = new Float64Array(3);
  /** footprint query (inputs of sampleFootprint), reused */
  private readonly fq = makeFootprintQuery();
  private steerAngle = 0;
  /** substeps used by the last step() */
  private substeps = 10;
  private readonly contactMsg: WheelGroundContact = {
    wheel: 0, x0: 0, z0: 0, x1: 0, z1: 0, fwdX: 0, fwdZ: -1, width: 0, radius: 0, load: 0,
    slipLong: 0, slipLat: 0, speed: 0, omega: 0, dt: 0,
  };
  // impacts: per target accumulators (index = collision target)
  private readonly impJ: Float64Array;
  private readonly impV: Float64Array;
  private readonly impBest: Float64Array;
  private readonly impP: Float64Array;
  private readonly impCooldown: Float64Array;
  private readonly impLast: Float64Array;
  private readonly impactMsg: ImpactEvent = { x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, impulse: 0, speed: 0, target: 'ground' };
  private readonly bushI: Float64Array;
  private readonly bushCool: Float64Array;
  private readonly prevVel = new THREE.Vector3();
  private bottomCool = 0;
  private warnedNaN = false;

  /**
   * `carId`: 0 = the player's car; opponents 1.. (their wheels get their own slots in the ground model, their
   * events carry the id, and they never emit 'carReset', which is the player's lap / camera / cone reset).
   */
  constructor(private readonly ground: GroundSim, spec: VehicleSpec = DEFAULT_SPEC, readonly carId = 0) {
    this.spec = spec;
    this.gyroScale = spec.wheelGyroScale;
    this.body = new RigidBody(spec.mass, spec.inertia);
    this.drivetrain = new Drivetrain(spec);
    this.collisions = new CollisionSystem(spec);
    const t = spec.tire;
    this.tireParams = {
      radius: spec.wheelRadius,
      peakSlipRatio: t.peakSlipRatio,
      tanPeakAngle: Math.tan(t.peakSlipAngle),
      relaxLong: t.relaxationLong,
      relaxLat: t.relaxation,
      longGrip: t.longGrip,
      latGrip: t.latGrip,
      lowSpeedDamping: t.lowSpeedDamping,
    };
    const d = spec.drivetrain;
    this.wheelI = spec.wheelInertia + (d.motorInertia * d.gearRatio * d.gearRatio) / 4;
    this.wheelOwnFrac = spec.wheelInertia / this.wheelI;
    this.kRow = t.radialStiffness;
    this.staticLoad = (spec.mass * GRAVITY) / 4;

    const wheels: WheelState[] = spec.wheels.map(() => ({
      compression: 0, steer: 0, spin: 0, omega: 0, contact: false,
      contactPoint: new THREE.Vector3(), contactNormal: new THREE.Vector3(0, 1, 0), center: new THREE.Vector3(),
      load: 0, slipRatio: 0, slipAngle: 0, slipSpeed: 0, surface: makeSurfaceSample(),
    }));
    for (let i = 0; i < 4; i++) {
      this.ws.push({
        c: 0, cv: 0, omega: 0, spin: 0, steer: 0, tire: new TireState(), fp: makeFootprintContact(),
        contact: false, wasContact: false, load: 0, vLong: 0, vLat: 0, slipSpeed: 0, fx: 0, fy: 0, rutLat: 0,
        driveT: 0, brakeT: 0, px: 0, py: 0, pz: 0, nx: 0, ny: 1, nz: 0, fwdX: 0, fwdZ: -1,
        aggN: 0, aggLoad: 0, aggSlipLong: 0, aggSlipLat: 0, aggSpeed: 0, firstX: 0, firstZ: 0, lastX: 0, lastZ: 0,
        chainX: 0, chainZ: 0, chainValid: false, touchdown: 0, bottomOut: 0,
        mu: 0.8, rr: 0.03, slide: t.slideRatio, soft: 0, water: 0, mud: 0, dig: 0, wallCap: FOOTPRINT.wallCapFirm,
      });
    }
    this.state = {
      position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(),
      angularVelocity: new THREE.Vector3(), forwardSpeed: 0, wheels, motorRpm: 0, motorLoad: 0, throttle: 0,
      braking: false, reversing: false, steer: 0, airborne: false, time: 0,
    };
    const nt = this.collisions.targets.length;
    this.impJ = new Float64Array(nt);
    this.impV = new Float64Array(nt);
    this.impBest = new Float64Array(nt);
    this.impP = new Float64Array(nt * 6);
    this.impCooldown = new Float64Array(nt);
    this.impLast = new Float64Array(nt);
    const nb = this.collisions.bushes.length;
    this.bushI = new Float64Array(nb);
    this.bushCool = new Float64Array(nb);
    this.debug = {
      wheels: spec.wheels.map(() => ({
        load: 0, fx: 0, fy: 0, rutLat: 0, slipRatio: 0, slipAngle: 0, sliding: false, compression: 0, compressionVel: 0,
        omega: 0, vLong: 0, vLat: 0, mu: 0, driveTorque: 0, brakeTorque: 0, samples: 0,
      })),
      latG: 0, longG: 0, yawRate: 0, rollDeg: 0, pitchDeg: 0, hullContacts: 0, maxPenetration: 0, bushDepth: 0,
      escMode: 'neutral', motorTorque: 0, stepMs: 0, impacts: 0,
    };
  }

  /** the spec's tuned values before any driver car setup (setTuning scales from these) */
  private readonly tuneBase = {
    maxMotorRpm: 0, stallTorque: 0, throttleResponse: 0, servoRate: 0, maxAngle: 0,
  };

  /**
   * Driver's car setup (Settings → Car setup), applied live:
   * - topSpeedKmh: the ESC caps the motor's free speed so the car tops out near this speed (calibrated, see below)
   * - accel 0.15..1: ESC current limit (caps low-speed torque) and a softer throttle ramp
   * - turning 0.2..1: steering servo speed
   * - lock 0.5..1: maximum wheel angle
   */
  setTuning(topSpeedKmh: number, accel: number, turning: number, lock: number): void {
    const b = this.tuneBase;
    if (b.maxMotorRpm === 0) {
      const d0 = this.spec.drivetrain, s0 = this.spec.steering;
      b.maxMotorRpm = d0.maxMotorRpm;
      b.stallTorque = d0.stallTorque;
      b.throttleResponse = d0.throttleResponse;
      b.servoRate = s0.servoRate;
      b.maxAngle = s0.maxAngle;
    }
    const d = this.spec.drivetrain, st = this.spec.steering;
    d.maxMotorRpm = b.maxMotorRpm * Math.min(1.05, freeSpeedFraction(topSpeedKmh));
    d.torqueLimit = clamp(accel, 0.05, 1);
    d.throttleResponse = b.throttleResponse + 0.28 * (1 - clamp(accel, 0, 1));
    st.servoRate = b.servoRate * clamp(turning, 0.1, 1);
    st.maxAngle = b.maxAngle * clamp(lock, 0.3, 1);
  }

  /**
   * Wheel angle (rad) that ControlInput.steer = 1 commands at the given speed (speed-sensitive servo range), e.g. for
   * a path follower: steer = atan(curvature * wheelbase) / steerLimit(speed).
   */
  steerLimit(speed: number): number {
    const st = this.spec.steering;
    return st.maxAngle / (1 + st.speedSensitivity * Math.abs(speed));
  }

  /** True when the car lies on its side or roof. */
  get upsideDown(): boolean {
    return this.body.R[4] < 0.2;
  }

  /**
   * Place the car at rest at (x, z) with heading yaw (forward = (-sin yaw, 0, -cos yaw)), upright on the ground.
   * inPlace: the player put the car back on its wheels where it is (R) rather than respawning it elsewhere; passed on
   * in the 'carReset' event so a running lap can continue.
   */
  reset(x: number, z: number, yaw: number, inPlace = false): void {
    const sp = this.spec;
    const sus = sp.suspension;
    const b = this.body;
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      x = 0;
      z = 0;
    }
    if (!Number.isFinite(yaw)) yaw = 0;
    x = clamp(x, WORLD.minX + 0.45, WORLD.maxX - 0.45);
    z = clamp(z, WORLD.minZ + 0.45, WORLD.maxZ - 0.45);
    const H = this.ground.height;
    const cs = clamp((this.staticLoad - sus.preload) / sus.spring, 0, sus.travel * 0.8);
    const defl = footprintStaticDeflection(this.staticLoad, sp.wheelRadius, this.kRow, sp.tire.radialProgressive, sp.tire.crown);
    const wcy = sp.wheels[0].mount[1] - (sus.restLength - cs);
    // ground plane under the wheels (heading only)
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    const rx = -fz, rz = fx;
    const hw = sp.track / 2, hl = sp.wheelbase / 2;
    const hFL = heightAt(H, x + fx * hl - rx * hw, z + fz * hl - rz * hw);
    const hFR = heightAt(H, x + fx * hl + rx * hw, z + fz * hl + rz * hw);
    const hRL = heightAt(H, x - fx * hl - rx * hw, z - fz * hl - rz * hw);
    const hRR = heightAt(H, x - fx * hl + rx * hw, z - fz * hl + rz * hw);
    const pitch = Math.atan2((hFL + hFR - hRL - hRR) * 0.5, sp.wheelbase);
    const roll = Math.atan2((hFR + hRR - hFL - hRL) * 0.5, sp.track);
    _qa.setFromAxisAngle(_ax, yaw);
    _qb.setFromAxisAngle(_ay, pitch);
    _qc.setFromAxisAngle(_az, roll);
    b.quat.copy(_qa).multiply(_qb).multiply(_qc);
    const havg = 0.25 * (hFL + hFR + hRL + hRR);
    b.updateFrame();
    b.pos.set(x, havg + (sp.wheelRadius - defl - wcy) / Math.max(0.5, b.R[4]), z);
    b.vel.set(0, 0, 0);
    b.angVel.set(0, 0, 0);
    this.collisions.depenetrate(b, H);
    b.pos.x = clamp(b.pos.x, WORLD.minX + 0.3, WORLD.maxX - 0.3);
    b.pos.z = clamp(b.pos.z, WORLD.minZ + 0.3, WORLD.maxZ - 0.3);
    // a bump between the wheels must not intersect the chassis: lift clear
    const gd = this.collisions.groundDepth(b, H);
    if (gd > 0) b.pos.y += gd + 0.002;
    b.updateFrame();
    for (const w of this.ws) {
      w.c = cs;
      w.cv = 0;
      w.omega = 0;
      w.steer = 0;
      w.tire.reset();
      w.contact = w.wasContact = false;
      w.chainValid = false;
      w.load = this.staticLoad;
    }
    this.steerAngle = 0;
    this.drivetrain.reset();
    this.impCooldown.fill(0);
    this.bushCool.fill(0);
    this.prevVel.set(0, 0, 0);
    this.publish(0);
    for (let i = 0; i < 4; i++) {
      const st = this.state.wheels[i];
      st.contact = true;
      st.load = this.staticLoad;
    }
    this.prevPosition.copy(b.pos);
    this.prevQuaternion.copy(b.quat);
    // (cast: the payload type gained `inPlace` in core/events; keep compiling against either declaration)
    if (this.carId === 0) bus.emit('carReset', { inPlace } as unknown as GameEvents['carReset']);
  }

  /**
   * Light dynamic props (traffic cones, world/Cones.ts) collide with the chassis themselves, between ticks: they read
   * the chassis shapes from `spec` (hull, spheres) and `state` (pose, velocities, wheel centres) and push back through
   * these two. 1 / effective mass of the chassis for an impulse along unit n at world point p (current pose):
   */
  propInvMass(nx: number, ny: number, nz: number, px: number, py: number, pz: number): number {
    const b = this.body;
    return b.invEffMass(nx, ny, nz, px - b.pos.x, py - b.pos.y, pz - b.pos.z);
  }

  /** Apply a world impulse j at world point p to the chassis (a prop pushing back); `state` velocities follow. */
  applyPropImpulse(jx: number, jy: number, jz: number, px: number, py: number, pz: number): void {
    const b = this.body;
    if (!Number.isFinite(jx + jy + jz + px + py + pz)) return;
    b.applyImpulse(jx, jy, jz, px - b.pos.x, py - b.pos.y, pz - b.pos.z);
    this.state.velocity.copy(b.vel);
    this.state.angularVelocity.copy(b.angVel);
  }

  /** Test helper: set the car's speed along its heading, wheels rolling accordingly. */
  setForwardSpeed(v: number): void {
    const b = this.body;
    b.updateFrame();
    b.vel.set(-b.R[2] * v, -b.R[5] * v, -b.R[8] * v);
    for (const w of this.ws) {
      w.omega = v / this.spec.wheelRadius;
      w.tire.reset();
    }
    this.state.velocity.copy(b.vel);
    this.state.forwardSpeed = v;
    this.prevVel.copy(b.vel);
  }

  /** Advance by dt (Game calls this with TICK_DT; substeps internally). */
  step(dt: number, input: ControlInput): void {
    const t0 = performance.now();
    const st = this.state;
    const b = this.body;
    this.prevPosition.copy(b.pos);
    this.prevQuaternion.copy(b.quat);
    this.prevVel.copy(b.vel);
    if (!(dt > 0)) return;
    dt = Math.min(dt, 1 / 30);
    const sp = this.spec;

    const thr = Number.isFinite(input.throttle) ? clamp(input.throttle, -1, 1) : 0;
    const steerIn = Number.isFinite(input.steer) ? clamp(input.steer, -1, 1) : 0;

    // ESC (with the mean wheel surface speed so brake/reverse logic sees spinning wheels)
    let wsum = 0;
    for (const w of this.ws) wsum += w.omega;
    this.drivetrain.updateEsc(dt, thr, !!input.handbrake, st.forwardSpeed, (wsum / 4) * sp.wheelRadius);

    // steering servo, speed-sensitive range, Ackermann. Counter-steering a slide (steering against the car's
    // rotation, towards where the front axle is actually travelling) may always turn the wheels up to that travel
    // direction (+ a few degrees), so a sliding car can be caught although the speed-sensitive range is small at speed.
    const st8 = sp.steering;
    let maxA = this.steerLimit(st.forwardSpeed);
    if (steerIn !== 0 && st.forwardSpeed > 0.5) {
      const R = b.R;
      const w = b.angVel;
      const yawUp = w.x * R[1] + w.y * R[4] + w.z * R[7]; // + = turning left
      if (steerIn * yawUp >= 0) {
        const a = sp.wheelbase / 2;
        // front axle centre velocity (world) = v + w x r, r = a * forward = -a * (R2, R5, R8)
        const rx = -R[2] * a, ry = -R[5] * a, rz = -R[8] * a;
        const vx = b.vel.x + w.y * rz - w.z * ry;
        const vy = b.vel.y + w.z * rx - w.x * rz;
        const vz = b.vel.z + w.x * ry - w.y * rx;
        const vLat = vx * R[0] + vy * R[3] + vz * R[6];
        const vFwd = -(vx * R[2] + vy * R[5] + vz * R[8]);
        if (vFwd > 0.5 && vLat * steerIn > 0) {
          const slide = Math.atan2(Math.abs(vLat), vFwd) + st8.counterMargin;
          if (slide > maxA) maxA = Math.min(st8.maxAngle, slide);
        }
      }
    }
    const target = steerIn * maxA;
    const maxD = st8.servoRate * dt;
    this.steerAngle += clamp(target - this.steerAngle, -maxD, maxD);
    this.applyAckermann(this.steerAngle);

    // per-tick surface properties under each wheel
    for (let i = 0; i < 4; i++) this.sampleSurface(i);

    for (const w of this.ws) {
      w.aggN = 0;
      w.aggLoad = w.aggSlipLong = w.aggSlipLat = w.aggSpeed = 0;
      w.touchdown = 0;
      w.bottomOut = 0;
    }
    this.impJ.fill(0);
    this.impV.fill(0);
    this.impBest.fill(0);
    this.bushI.fill(0);
    this.debug.hullContacts = 0;
    this.debug.maxPenetration = 0;
    this.debug.bushDepth = 0;

    const H = this.ground.height;
    const n = Math.max(1, Math.round(dt * PHYSICS_HZ));
    this.substeps = n;
    const h = dt / n;
    for (let s = 0; s < n; s++) this.substep(h, H);

    if (!this.checkFinite()) this.recover();
    this.publish(dt);
    this.coupleGround(dt);
    this.emitEvents(dt);
    st.time += dt;
    this.debug.stepMs = performance.now() - t0;
  }

  // ---- internals -------------------------------------------------------------------------------

  private applyAckermann(delta: number): void {
    const sp = this.spec;
    const L = sp.wheelbase;
    const t2 = sp.track / 2;
    const A = sp.steering.ackermann;
    const td = Math.tan(delta);
    for (let i = 0; i < 4; i++) {
      const w = sp.wheels[i];
      if (!w.front) {
        this.ws[i].steer = 0;
        continue;
      }
      if (Math.abs(td) < 1e-6) {
        this.ws[i].steer = delta;
        continue;
      }
      // turning right (delta > 0): the right wheel is the inner one
      const inner = delta > 0 ? !w.left : w.left;
      const a = Math.abs(td);
      const exact = Math.atan((L * a) / (L + (inner ? -t2 : t2) * a));
      const mag = Math.abs(delta) + A * (exact - Math.abs(delta));
      this.ws[i].steer = Math.sign(delta) * mag;
    }
  }

  private sampleSurface(i: number): void {
    const w = this.ws[i];
    const surf = this.state.wheels[i].surface;
    const sp = this.spec;
    let x: number, z: number;
    if (w.contact) {
      x = w.px;
      z = w.pz;
    } else {
      const c = this.state.wheels[i].center;
      x = c.x;
      z = c.z;
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    this.ground.sample(x, z, surf);
    w.mu = Math.max(0.05, surf.mu) * sp.tire.grip;
    // a wet film makes a sliding tyre lose more; loose soil / gravel do not (the knobs plough through, the force
    // stays flat past the peak)
    w.slide = clamp(sp.tire.slideRatio - 0.1 * surf.wetness, 0.5, 0.95);
    w.soft = saturate(surf.softness);
    // mud: soft wet ground bogs the tyres down
    w.rr = Math.max(0, surf.rollingResistance) + 0.12 * w.soft * w.soft * surf.wetness;
    w.water = Math.max(0, Math.min(surf.water, sp.wheelRadius * 1.2));
    // the tyre sinks into soft, wet, loose soil and ploughs it (bulldozing drag ~ v^2 like wading)
    w.mud = Math.min(0.02, Math.max(0, surf.loose) * surf.wetness * surf.wetness * (0.5 + w.soft));
    // spinning knobs dig into turf, loose soil, gravel and mud; packed dirt resists
    w.dig = saturate(0.05 + 0.7 * w.soft + 25 * Math.max(0, surf.loose) + 0.25 * surf.grass);
    // rut walls and berms: packed soil and turf hold the tyre, heaps of loose soil / gravel yield. The berms lie
    // beside the tyre (material it pushed aside): looseness is the largest under and ~8 cm either side of it.
    let looseness = this.looseness(surf.gravel, surf.loose);
    const R = this.body.R;
    const g = this.ground;
    for (let s = -1; s <= 1; s += 2) {
      const bx = x + R[0] * 0.08 * s, bz = z + R[6] * 0.08 * s;
      const l = this.looseness(g.sampleField(g.gravel, bx, bz), g.sampleField(g.loose, bx, bz));
      if (l > looseness) looseness = l;
    }
    w.wallCap = FOOTPRINT.wallCapFirm + (FOOTPRINT.wallCapLoose - FOOTPRINT.wallCapFirm) * looseness;
  }

  /** 0..1 how loose (yielding) heaped ground material is: a gravel layer or >= 25 mm of loose soil = 1. */
  private looseness(gravel: number, loose: number): number {
    let gw = (gravel - 0.003) / 0.017;
    gw = gw < 0 ? 0 : gw > 1 ? 1 : gw * gw * (3 - 2 * gw);
    const lw = 40 * (loose > 0 ? loose : 0);
    return gw > lw ? gw : lw > 1 ? 1 : lw;
  }

  private substep(h: number, H: Float32Array): void {
    const sp = this.spec;
    const b = this.body;
    b.updateFrame();
    b.clearForces();
    const R = b.R;
    const ux = R[1], uy = R[4], uz = R[7];
    const pos = b.pos;
    const v = b.vel;
    const w = b.angVel;

    b.addForce(0, -sp.mass * GRAVITY, 0);
    const speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    if (speed > 1e-4) {
      const k = -sp.drag * speed;
      b.addForce(k * v.x, k * v.y, k * v.z);
    }
    b.addTorque(-sp.angularDrag * w.x, -sp.angularDrag * w.y, -sp.angularDrag * w.z);
    // rear wing: normal force from the vertical airspeed at the wing (pitch damping, weathervane in the air)
    {
      const c = sp.wing.center;
      const rx = R[0] * c[0] + R[1] * c[1] + R[2] * c[2];
      const ry = R[3] * c[0] + R[4] * c[1] + R[5] * c[2];
      const rz = R[6] * c[0] + R[7] * c[1] + R[8] * c[2];
      const vwx = v.x + w.y * rz - w.z * ry;
      const vwy = v.y + w.z * rx - w.x * rz;
      const vwz = v.z + w.x * ry - w.y * rx;
      const vf = -(vwx * R[2] + vwy * R[5] + vwz * R[8]);
      const vu = vwx * ux + vwy * uy + vwz * uz;
      const fw = -sp.wing.coef * Math.abs(vf) * vu;
      if (fw !== 0) b.addForceAt(ux * fw, uy * fw, uz * fw, pos.x + rx, pos.y + ry, pos.z + rz);
    }

    let grounded = false;
    for (let i = 0; i < 4; i++) {
      this.omegas[i] = this.ws[i].omega;
      this.comp0[i] = this.ws[i].c;
      if (this.ws[i].contact) grounded = true;
    }
    // airborne = no wheel touched the ground in the previous substep
    this.drivetrain.computeTorques(this.omegas, !grounded);

    // the wheels: own method (a size the JIT optimises whole; no double crosses a call boundary, see physicsTerrain HQ)
    this.hSub = h;
    const L = this.spinL;
    L[0] = L[1] = L[2] = 0;
    for (let i = 0; i < 4; i++) this.wheelSubstep(i, H);
    let Lx = L[0], Ly = L[1], Lz = L[2]; // wheel spin angular momentum (world)
    // gyroscopic reaction of the spinning wheels: chassis feels -(w x L). The ground-contact compromise
    // (wheelGyroScale < 1, see VehicleSpec) is not needed in the air: there the full, physical gyro steadies the
    // car's roll / yaw over jumps.
    const gs = grounded ? this.gyroScale : Math.min(1, this.gyroScale / Math.max(1e-6, this.spec.wheelGyroScale));
    if (gs !== 1) {
      Lx *= gs;
      Ly *= gs;
      Lz *= gs;
    }
    b.addTorque(-(w.y * Lz - w.z * Ly), -(w.z * Lx - w.x * Lz), -(w.x * Ly - w.y * Lx));

    this.bushForces();
    b.integrateVelocity(h);

    // rigid contacts
    this.collisions.upY = uy;
    this.collisions.sideY = Math.abs(R[3]);
    const n = this.collisions.detect(b, H);
    if (n > 0) {
      this.collisions.solve(b, h, SOLVER_ITERATIONS, this.pv);
      this.recordContacts(n);
    } else this.pv.fill(0);
    const pv = this.pv;
    b.integratePosePseudo(h, pv);
  }

  /** One wheel for one substep (h = this.hSub): footprint contact, tyre forces, wheel spin, suspension. */
  private wheelSubstep(i: number, H: Float32Array): void {
    const sp = this.spec;
    const sus = sp.suspension;
    const b = this.body;
    const R = b.R;
    const ux = R[1], uy = R[4], uz = R[7];
    const pos = b.pos;
    const v = b.vel;
    const w = b.angVel;
    const r = sp.wheelRadius;
    const h = this.hSub;
    const WW = this.collisions.wheelW;
    const ws = this.ws[i];
    const wsp = sp.wheels[i];
    const m = wsp.mount;
    const Mx = pos.x + R[0] * m[0] + R[1] * m[1] + R[2] * m[2];
    const My = pos.y + R[3] * m[0] + R[4] * m[1] + R[5] * m[2];
    const Mz = pos.z + R[6] * m[0] + R[7] * m[1] + R[8] * m[2];
    const ext = sus.restLength - ws.c;
    const Cx = Mx - ux * ext, Cy = My - uy * ext, Cz = Mz - uz * ext;
    WW[i * 4] = Cx;
    WW[i * 4 + 1] = Cy;
    WW[i * 4 + 2] = Cz;
    WW[i * 4 + 3] = r;
    const sd = Math.sin(ws.steer), cd = Math.cos(ws.steer);
    // wheel rolling direction (chassis (sin d, 0, -cos d)) and axle (cos d, 0, sin d)
    const fwx = R[0] * sd - R[2] * cd, fwy = R[3] * sd - R[5] * cd, fwz = R[6] * sd - R[8] * cd;
    const awx = R[0] * cd + R[2] * sd, awy = R[3] * cd + R[5] * sd, awz = R[6] * cd + R[8] * sd;
    // wheel centre velocity (rigid point + suspension stroke)
    const rcx = Cx - pos.x, rcy = Cy - pos.y, rcz = Cz - pos.z;
    const vCx = v.x + w.y * rcz - w.z * rcy + ux * ws.cv;
    const vCy = v.y + w.z * rcx - w.x * rcz + uy * ws.cv;
    const vCz = v.z + w.x * rcy - w.y * rcx + uz * ws.cv;

    let contact = false;
    let Fz = 0, Fx = 0;
    let Gx = 0, Gy = 0, Gz = 0;
    let Px = 0, Py = 0, Pz = 0;
    const fp = ws.fp;
    if (uy > 0.15) {
      // sideways speed of the tyre across the ground (along its axle): a tyre sliding or running at a big slip
      // angle cuts / bulldozes the soft rut walls (its own fresh track included) at that rate instead of riding them
      const vSide = (vCx * awx + vCy * awy + vCz * awz) / FOOTPRINT.slideFade;
      const q = this.fq;
      q.cx = Cx;
      q.cy = Cy;
      q.cz = Cz;
      q.ux = ux;
      q.uy = uy;
      q.uz = uz;
      q.fx = fwx;
      q.fy = fwy;
      q.fz = fwz;
      q.ax = awx;
      q.ay = awy;
      q.az = awz;
      q.radius = r;
      q.width = sp.wheelWidth;
      q.kRow = this.kRow * (1 - 0.45 * ws.soft);
      q.prog = sp.tire.radialProgressive;
      q.crown = sp.tire.crown;
      q.hold = 1 / (1 + vSide * vSide); // wallHold()
      q.wallCap = ws.wallCap;
      sampleFootprint(H, q, fp);
      contact = fp.count > 0;
    } else fp.count = 0;
    const tire = ws.tire;
    if (contact) {
      const nx = fp.nx, ny = fp.ny, nz = fp.nz;
      const vn = vCx * nx + vCy * ny + vCz * nz;
      const springF = Math.sqrt(fp.fx * fp.fx + fp.fy * fp.fy + fp.fz * fp.fz);
      const ramp = springF < 3 ? springF / 3 : 1;
      const cT = sp.tire.radialDamping * (1 + 1.2 * ws.soft);
      Fz = springF - cT * vn * ramp;
      if (Fz < 0) Fz = 0;
      else if (Fz > 900) Fz = 900;
      if (!ws.wasContact && -vn > ws.touchdown) ws.touchdown = -vn;
      // tangent basis on the contact plane
      const dot = fwx * nx + fwy * ny + fwz * nz;
      let tfx = fwx - nx * dot, tfy = fwy - ny * dot, tfz = fwz - nz * dot;
      const tl = Math.sqrt(tfx * tfx + tfy * tfy + tfz * tfz) || 1;
      tfx /= tl;
      tfy /= tl;
      tfz /= tl;
      // right = tf x n
      const trx = tfy * nz - tfz * ny, try_ = tfz * nx - tfx * nz, trz = tfx * ny - tfy * nx;
      Px = fp.px;
      Py = fp.py;
      Pz = fp.pz;
      const rpx = Px - pos.x, rpy = Py - pos.y, rpz = Pz - pos.z;
      const vPx = v.x + w.y * rpz - w.z * rpy + ux * ws.cv;
      const vPy = v.y + w.z * rpx - w.x * rpz + uy * ws.cv;
      const vPz = v.z + w.x * rpy - w.y * rpx + uz * ws.cv;
      const vLong = vPx * tfx + vPy * tfy + vPz * tfz;
      const vLat = vPx * trx + vPy * try_ + vPz * trz;
      let lf = 1 - sp.tire.loadSensitivity * (Fz / this.staticLoad - 1);
      lf = lf < 0.62 ? 0.62 : lf > 1.15 ? 1.15 : lf;
      tire.vLong = vLong;
      tire.vLat = vLat;
      tire.omega = ws.omega;
      tire.load = Fz;
      tire.mu = ws.mu * lf;
      tire.slide = ws.slide;
      tire.h = h;
      tire.update(this.tireParams);
      Fx = tire.fx;
      let Fy = tire.fy;
      // slip-sinkage: a spinning tyre digs a trench; its walls and the knobs keep biting sideways although the
      // wheelspin has used up the friction ellipse (keeps power slides from turning into pirouettes on turf)
      const tg = sp.tire.trenchGrip * ws.dig;
      if (tg > 0) {
        const vAbs = vLong > 1 ? vLong : vLong < -1 ? -vLong : 1;
        const wr = ws.omega * r;
        // tread surface speed in excess of the ground speed (wheelspin either way; a locked wheel skids instead)
        const excess = wr * vLong >= 0 ? Math.abs(wr) - Math.abs(vLong) : Math.abs(wr);
        let k = (excess / vAbs - sp.tire.trenchSlip) * 1.5;
        if (k > 0) {
          if (k > 1) k = 1;
          let lat = vLat * 4;
          if (lat > 1) lat = 1;
          else if (lat < -1) lat = -1;
          Fy -= tg * k * lat * Fz;
        }
      }
      Gx = nx * Fz + tfx * Fx + trx * Fy;
      Gy = ny * Fz + tfy * Fx + try_ * Fy;
      Gz = nz * Fz + tfz * Fx + trz * Fy;
      // bore (spin-slip) torque: the contact patch resists twisting about the normal. A rolling tyre keeps
      // renewing its patch, so the twist (turn slip) fades with rolling speed: it matters when pivoting /
      // pirouetting, and is negligible in normal cornering.
      const spinN = w.x * nx + w.y * ny + w.z * nz;
      if (spinN > 0.05 || spinN < -0.05) {
        const a = sp.tire.boreRadius;
        const x = (spinN * a) / (0.08 + 0.12 * Math.abs(vLong));
        const sat = x > 1 ? 1 : x < -1 ? -1 : x;
        const Mb = -ws.mu * Fz * a * sat;
        // (RigidBody accumulators written inline in this method: no double crosses a call boundary)
        b.tx += nx * Mb;
        b.ty += ny * Mb;
        b.tz += nz * Mb;
      }
      // wading through the puddle / ploughing through mud
      const wade = ws.water + ws.mud;
      if (wade > 0.002) {
        const vh = Math.sqrt(vPx * vPx + vPz * vPz);
        if (vh > 0.05) {
          const fw = (sp.waterDrag * wade * vh * vh + 2 * wade * vh) / vh;
          Gx -= fw * vPx;
          Gz -= fw * vPz;
        }
      }
      ws.vLong = vLong;
      ws.vLat = vLat;
      ws.slipSpeed = Math.sqrt((ws.omega * r - vLong) ** 2 + vLat * vLat);
      ws.fx = Fx;
      ws.fy = Fy;
      ws.rutLat = (nx * R[0] + ny * R[3] + nz * R[6]) * Fz;
      ws.px = Px;
      ws.py = Py;
      ws.pz = Pz;
      ws.nx = nx;
      ws.ny = ny;
      ws.nz = nz;
      const hl = Math.sqrt(tfx * tfx + tfz * tfz);
      if (hl > 0.1) {
        ws.fwdX = tfx / hl;
        ws.fwdZ = tfz / hl;
      }
      // tick aggregates for the ground
      if (ws.aggN === 0) {
        ws.firstX = Px;
        ws.firstZ = Pz;
      }
      ws.aggN++;
      ws.aggLoad += Fz;
      ws.aggSlipLong += ws.omega * r - vLong;
      ws.aggSlipLat += vLat;
      ws.aggSpeed += Math.sqrt(vLong * vLong + vLat * vLat);
      ws.lastX = Px;
      ws.lastZ = Pz;
    } else {
      tire.relax(h);
      ws.fx = ws.fy = ws.rutLat = 0;
      ws.slipSpeed = 0;
    }
    ws.contact = contact;
    ws.wasContact = contact;
    ws.load = Fz;

    // ---- wheel spin ----
    const I = this.wheelI;
    const Td = this.drivetrain.wheelTorque[i];
    const wFree = ws.omega + (h / I) * (Td - Fx * r);
    const capB = this.drivetrain.brakeCapacity[i];
    const capR = contact ? ws.rr * Fz * r : 0.002;
    const cap = capB + capR;
    const stop = (cap * h) / I;
    let wNew: number;
    if (wFree > stop) wNew = wFree - stop;
    else if (wFree < -stop) wNew = wFree + stop;
    else wNew = 0;
    const Tapplied = ((wFree - wNew) * I) / h;
    const Tbrake = cap > 0 ? (Tapplied * capB) / cap : 0;
    ws.omega = wNew;
    ws.spin += wNew * h;
    ws.driveT = Td;
    ws.brakeT = Tbrake;
    // reaction of the wheel's spin acceleration on the chassis (tyre force is applied at the patch, so this
    // is what remains: throttle / brake pitch the car in the air). The reflected motor rotor spins about its
    // own axis 1/gearRatio as fast, so only the wheel's own inertia share counts here and for the gyro term.
    const react = (Td - Tbrake - Fx * r) * this.wheelOwnFrac;
    b.tx += awx * react;
    b.ty += awy * react;
    b.tz += awz * react;
    const Ls = -sp.wheelInertia * wNew;
    const L = this.spinL;
    L[0] += Ls * awx;
    L[1] += Ls * awy;
    L[2] += Ls * awz;

    // ---- suspension (wheel vertical DOF along the chassis up axis) ----
    const gU = Gx * ux + Gy * uy + Gz * uz;
    const c = ws.c;
    const cv = ws.cv;
    let Fs = sus.preload + sus.spring * c;
    const bs0 = sus.travel - sus.bumpStopLength;
    if (c > bs0) {
      const x = c - bs0;
      Fs += sus.bumpStopRate * x * (1 + (2 * x) / sus.bumpStopLength);
    }
    // oil damper: linear (bleed) + quadratic (piston orifice) term, separate bump / rebound (cv > 0 = bump)
    Fs += cv > 0 ? sus.damperBump * cv + sus.damperQuadBump * cv * cv : sus.damperRebound * cv - sus.damperQuadRebound * cv * cv;
    // anti-roll bar: compression difference to the other wheel of the axle (start-of-substep values)
    Fs += (wsp.front ? sus.antiRollFront : sus.antiRollRear) * (c - this.comp0[i ^ 1]);
    const mu_ = sus.unsprungMass;
    let cvN = cv + ((gU - Fs) / mu_) * h;
    let cN = c + cvN * h;
    let Fax = Fs;
    let J = 0;
    if (cN <= 0) {
      cN = 0;
      if (cvN < 0) {
        J = mu_ * cvN;
        cvN = 0;
      }
      if (gU < Fs) Fax = gU;
    } else if (cN >= sus.travel) {
      cN = sus.travel;
      if (cvN > 0) {
        J = mu_ * cvN;
        if (cvN > ws.bottomOut) ws.bottomOut = cvN;
        cvN = 0;
      }
      if (gU > Fs) Fax = gU;
    }
    ws.c = cN;
    ws.cv = cvN;
    {
      // b.addForceAt(u * Fax, M)
      const sfx = ux * Fax, sfy = uy * Fax, sfz = uz * Fax;
      b.fx += sfx;
      b.fy += sfy;
      b.fz += sfz;
      const rx = Mx - pos.x, ry = My - pos.y, rz = Mz - pos.z;
      b.tx += ry * sfz - rz * sfy;
      b.ty += rz * sfx - rx * sfz;
      b.tz += rx * sfy - ry * sfx;
    }
    if (J !== 0) b.applyImpulse(ux * J, uy * J, uz * J, Mx - pos.x, My - pos.y, Mz - pos.z);
    if (contact) {
      // in-plane part of the ground force goes through the linkage at the roll centre
      const gpx = Gx - ux * gU, gpy = Gy - uy * gU, gpz = Gz - uz * gU;
      const rc = wsp.front ? sus.rollCenterFront : sus.rollCenterRear;
      // b.addForceAt(gp, P + u * rc)
      b.fx += gpx;
      b.fy += gpy;
      b.fz += gpz;
      const rx = Px + ux * rc - pos.x, ry = Py + uy * rc - pos.y, rz = Pz + uz * rc - pos.z;
      b.tx += ry * gpz - rz * gpy;
      b.ty += rz * gpx - rx * gpz;
      b.tz += rx * gpy - ry * gpx;
    }
  }

  private bushForces(): void {
    const b = this.body;
    const bushes = this.collisions.bushes;
    const p = b.pos;
    const v = b.vel;
    for (let i = 0; i < bushes.length; i++) {
      const bu = bushes[i];
      const dx = p.x - bu.x;
      const dz = p.z - bu.z;
      const reach = bu.r + 0.16;
      const d2 = dx * dx + dz * dz;
      if (d2 >= reach * reach || p.y > bu.y1 + 0.1) continue;
      const d = Math.sqrt(d2);
      const pen = reach - d;
      const f = saturate(pen / (bu.r * 0.9 + 0.16));
      const sp = v.length();
      // twigs and leaves: viscous + quadratic drag and a snagging (Coulomb-like) part that holds a slow car
      const c = f * (12 + 10 * sp + 30 / Math.max(sp, 0.5));
      b.addForce(-c * v.x, -c * v.y * 0.5, -c * v.z);
      const k = 45 * pen;
      if (d > 1e-4) b.addForce((dx / d) * k, 0, (dz / d) * k);
      const ca = 0.08 * f;
      b.addTorque(-ca * b.angVel.x, -ca * b.angVel.y, -ca * b.angVel.z);
      const inten = saturate(f * sp * 0.4 + f * 0.15);
      if (inten > this.bushI[i]) this.bushI[i] = inten;
      if (f > this.debug.bushDepth) this.debug.bushDepth = f;
    }
  }

  private recordContacts(n: number): void {
    const cs = this.collisions;
    const ground = cs.groundTarget;
    for (let i = 0; i < n; i++) {
      const c = cs.contacts[i];
      const t = c.target;
      if (t === ground) this.debug.hullContacts++;
      if (c.depth > this.debug.maxPenetration) this.debug.maxPenetration = c.depth;
      this.impJ[t] += c.jn;
      const sp = -c.vn0;
      if (sp > this.impV[t]) this.impV[t] = sp;
      if (c.jn > this.impBest[t]) {
        this.impBest[t] = c.jn;
        const o = t * 6;
        this.impP[o] = c.px;
        this.impP[o + 1] = c.py;
        this.impP[o + 2] = c.pz;
        this.impP[o + 3] = c.nx;
        this.impP[o + 4] = c.ny;
        this.impP[o + 5] = c.nz;
      }
    }
  }

  private emitEvents(dt: number): void {
    const cs = this.collisions;
    const msg = this.impactMsg;
    let count = 0;
    for (let t = 0; t < cs.targets.length; t++) {
      this.impCooldown[t] = Math.max(0, this.impCooldown[t] - dt);
      const J = this.impJ[t];
      const sp = this.impV[t];
      const isGround = t === cs.groundTarget;
      if (J < (isGround ? 0.3 : 0.2) || sp < (isGround ? 0.9 : 0.5)) continue;
      if (this.impCooldown[t] > 0 && J < this.impLast[t] * 2) continue;
      const tg = cs.targets[t];
      const o = t * 6;
      msg.x = this.impP[o];
      msg.y = this.impP[o + 1];
      msg.z = this.impP[o + 2];
      msg.nx = this.impP[o + 3];
      msg.ny = this.impP[o + 4];
      msg.nz = this.impP[o + 5];
      msg.impulse = J;
      msg.speed = sp;
      msg.target = tg.kind;
      msg.targetId = tg.id;
      msg.car = this.carId;
      bus.emit('impact', { ...msg });
      this.impCooldown[t] = 0.15;
      this.impLast[t] = J;
      count++;
    }
    // hard landings on the wheels / suspension bottoming out
    let td = 0, tdi = -1, bo = 0;
    for (let i = 0; i < 4; i++) {
      const w = this.ws[i];
      if (w.touchdown > td) {
        td = w.touchdown;
        tdi = i;
      }
      if (w.bottomOut > bo) bo = w.bottomOut;
    }
    const g = cs.groundTarget;
    if (td > 1.4 && tdi >= 0 && this.impCooldown[g] <= 0) {
      const w = this.ws[tdi];
      bus.emit('impact', {
        x: w.px, y: w.py, z: w.pz, nx: w.nx, ny: w.ny, nz: w.nz,
        impulse: (this.spec.mass / 4) * td, speed: td, target: 'ground', car: this.carId,
      });
      this.impCooldown[g] = 0.15;
      count++;
    }
    this.bottomCool = Math.max(0, this.bottomCool - dt);
    if (bo > 0.6 && this.bottomCool <= 0) {
      this.bottomCool = 0.15;
      const p = this.body.pos;
      bus.emit('impact', {
        x: p.x, y: p.y, z: p.z, nx: this.body.R[1], ny: this.body.R[4], nz: this.body.R[7],
        impulse: this.spec.suspension.unsprungMass * bo * 4, speed: bo, target: 'chassis', car: this.carId,
      });
      count++;
    }
    // bushes (throttled)
    const bushes = cs.bushes;
    const v = this.body.vel;
    const p = this.body.pos;
    for (let i = 0; i < bushes.length; i++) {
      this.bushCool[i] = Math.max(0, this.bushCool[i] - dt);
      const inten = this.bushI[i];
      if (inten < 0.04 || this.bushCool[i] > 0) continue;
      bus.emit('bushContact', { id: bushes[i].id, intensity: inten, x: p.x, z: p.z, vx: v.x, vz: v.z, car: this.carId });
      this.bushCool[i] = 0.1;
    }
    this.debug.impacts = count;
  }

  /** GroundSim.applyWheel once per tick per wheel in contact (swept patch, tick-averaged load & slips). */
  private coupleGround(dt: number): void {
    const sp = this.spec;
    const c = this.contactMsg;
    for (let i = 0; i < 4; i++) {
      const w = this.ws[i];
      if (w.aggN === 0) {
        w.chainValid = false;
        continue;
      }
      const inv = 1 / w.aggN;
      const load = w.aggLoad / this.substeps;
      const x0 = w.chainValid ? w.chainX : w.firstX;
      const z0 = w.chainValid ? w.chainZ : w.firstZ;
      w.chainX = w.lastX;
      w.chainZ = w.lastZ;
      w.chainValid = true;
      const slipLong = w.aggSlipLong * inv;
      const slipLat = w.aggSlipLat * inv;
      const moved = Math.hypot(w.lastX - x0, w.lastZ - z0);
      // a parked wheel does not keep digging itself in
      if (!this.groundCoupling || load < 0.3 || (moved < 5e-4 && Math.abs(slipLong) + Math.abs(slipLat) < 0.03)) continue;
      c.wheel = this.carId * 4 + i;
      c.x0 = x0;
      c.z0 = z0;
      c.x1 = w.lastX;
      c.z1 = w.lastZ;
      c.fwdX = w.fwdX;
      c.fwdZ = w.fwdZ;
      c.width = sp.wheelWidth;
      c.radius = sp.wheelRadius;
      c.load = load;
      c.slipLong = slipLong;
      c.slipLat = slipLat;
      c.speed = w.aggSpeed * inv;
      c.omega = w.omega;
      c.dt = dt;
      this.ground.applyWheel(c);
    }
  }

  /** Copy the simulation into the public VehicleState (+ debug telemetry). */
  private publish(dt: number): void {
    const st = this.state;
    const b = this.body;
    const sp = this.spec;
    b.updateFrame();
    const R = b.R;
    st.position.copy(b.pos);
    st.quaternion.copy(b.quat);
    st.velocity.copy(b.vel);
    st.angularVelocity.copy(b.angVel);
    const fwdx = -R[2], fwdy = -R[5], fwdz = -R[8];
    st.forwardSpeed = b.vel.x * fwdx + b.vel.y * fwdy + b.vel.z * fwdz;
    const dtr = this.drivetrain;
    st.motorRpm = dtr.motorRpm;
    st.motorLoad = dtr.motorLoad;
    st.throttle = dtr.drive;
    st.braking = dtr.brakeCmd > 0.05 || dtr.handbrake;
    st.reversing = dtr.mode === 'reverse';
    st.steer = this.steerAngle / sp.steering.maxAngle;
    let anyContact = false;
    const ux = R[1], uy = R[4], uz = R[7];
    for (let i = 0; i < 4; i++) {
      const w = this.ws[i];
      const o = st.wheels[i];
      const m = sp.wheels[i].mount;
      const ext = sp.suspension.restLength - w.c;
      o.center.set(
        b.pos.x + R[0] * m[0] + R[1] * m[1] + R[2] * m[2] - ux * ext,
        b.pos.y + R[3] * m[0] + R[4] * m[1] + R[5] * m[2] - uy * ext,
        b.pos.z + R[6] * m[0] + R[7] * m[1] + R[8] * m[2] - uz * ext,
      );
      o.compression = w.c;
      o.steer = w.steer;
      w.spin %= Math.PI * 2;
      o.spin = w.spin;
      o.omega = w.omega;
      const inContact = dt > 0 ? w.aggN > 0 : w.contact;
      o.contact = inContact;
      if (inContact) anyContact = true;
      if (w.contact) {
        o.contactPoint.set(w.px, w.py, w.pz);
        o.contactNormal.set(w.nx, w.ny, w.nz);
      } else {
        const gx = o.center.x, gz = o.center.z;
        o.contactPoint.set(gx, this.ground.heightAt(gx, gz), gz);
        this.ground.normalAt(gx, gz, o.contactNormal);
      }
      o.load = dt > 0 ? w.aggLoad / this.substeps : w.load;
      o.slipRatio = w.tire.slipRatio;
      o.slipAngle = w.tire.slipAngle;
      o.slipSpeed = w.slipSpeed;
      const d = this.debug.wheels[i];
      d.load = o.load;
      d.fx = w.fx;
      d.fy = w.fy;
      d.rutLat = w.rutLat;
      d.slipRatio = w.tire.slipRatio;
      d.slipAngle = w.tire.slipAngle;
      d.sliding = w.tire.sliding;
      d.compression = w.c;
      d.compressionVel = w.cv;
      d.omega = w.omega;
      d.vLong = w.vLong;
      d.vLat = w.vLat;
      d.mu = w.mu;
      d.driveTorque = w.driveT;
      d.brakeTorque = w.brakeT;
      d.samples = w.fp.count;
    }
    st.airborne = dt > 0 ? !anyContact : false;
    // telemetry
    const dbg = this.debug;
    if (dt > 0) {
      const ax = (b.vel.x - this.prevVel.x) / dt;
      const ay = (b.vel.y - this.prevVel.y) / dt;
      const az = (b.vel.z - this.prevVel.z) / dt;
      const lat = ax * R[0] + ay * R[3] + az * R[6];
      const lon = ax * fwdx + ay * fwdy + az * fwdz;
      dbg.latG += (lat / GRAVITY - dbg.latG) * 0.2;
      dbg.longG += (lon / GRAVITY - dbg.longG) * 0.2;
    } else {
      dbg.latG = dbg.longG = 0;
    }
    dbg.yawRate = b.angVel.x * ux + b.angVel.y * uy + b.angVel.z * uz;
    dbg.rollDeg = (Math.asin(clamp(R[3], -1, 1)) * 180) / Math.PI;
    dbg.pitchDeg = (Math.asin(clamp(fwdy, -1, 1)) * 180) / Math.PI;
    dbg.escMode = dtr.mode;
    dbg.motorTorque = dtr.motorTorque;
  }

  private checkFinite(): boolean {
    const b = this.body;
    // a sum is finite only if every term is (NaN / Infinity propagate); no closure, no boxed arguments
    if (!Number.isFinite(b.pos.x + b.pos.y + b.pos.z + b.vel.x + b.vel.y + b.vel.z)) return false;
    if (!Number.isFinite(b.angVel.x + b.angVel.y + b.angVel.z + b.quat.x + b.quat.y + b.quat.z + b.quat.w)) return false;
    for (const w of this.ws) if (!Number.isFinite(w.c + w.cv + w.omega + w.tire.zx + w.tire.zy)) return false;
    // safety net: fell through the world or exploded
    const v = b.vel, w = b.angVel;
    if (v.x * v.x + v.y * v.y + v.z * v.z > 60 * 60 || w.x * w.x + w.y * w.y + w.z * w.z > 200 * 200) return false;
    HQ[0] = b.pos.x;
    HQ[1] = b.pos.z;
    HQ[2] = 0;
    heightQ(this.ground.height);
    if (b.pos.y < HQ[3] - 0.5) return false;
    return true;
  }

  private recover(): void {
    if (!this.warnedNaN) {
      console.warn('[physics] invalid state detected, recovering');
      this.warnedNaN = true;
    }
    const okPos = Number.isFinite(this.prevPosition.x + this.prevPosition.y + this.prevPosition.z);
    const okQ = Number.isFinite(this.prevQuaternion.x + this.prevQuaternion.y + this.prevQuaternion.z + this.prevQuaternion.w);
    const x = okPos ? this.prevPosition.x : 0;
    const z = okPos ? this.prevPosition.z : 0;
    _v.set(0, 0, -1).applyQuaternion(okQ ? this.prevQuaternion : _qa.identity());
    const yaw = Math.atan2(-_v.x, -_v.z);
    const sc = this.state.time;
    this.reset(x, z, Number.isFinite(yaw) ? yaw : 0, true);
    this.state.time = sc;
  }
}

const _ax = new THREE.Vector3(0, 1, 0);
const _ay = new THREE.Vector3(1, 0, 0);
const _az = new THREE.Vector3(0, 0, 1);
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _qc = new THREE.Quaternion();
const _v = new THREE.Vector3();

/**
 * Motor free-speed fraction (of the spec's) that makes the car top out at `kmh` on flat ground. Measured
 * calibration: with the linear torque-speed motor the achieved top speed sits below the free speed by an amount that
 * grows with speed (drag, rolling resistance); interpolated from flat-ground runs (see setTuning).
 */
function freeSpeedFraction(kmh: number): number {
  const T = TOP_SPEED_CAL;
  if (kmh <= T[0][0]) return (T[0][1] * kmh) / T[0][0];
  for (let i = 1; i < T.length; i++) {
    if (kmh <= T[i][0]) {
      const f = (kmh - T[i - 1][0]) / (T[i][0] - T[i - 1][0]);
      return T[i - 1][1] + (T[i][1] - T[i - 1][1]) * f;
    }
  }
  return T[T.length - 1][1];
}
/** [achieved top speed km/h, free-speed fraction]: full throttle on flat lawn / dirt, measured in a 50 m garden */
const TOP_SPEED_CAL: ReadonlyArray<readonly [number, number]> = [
  [8.1, 0.1], [16.2, 0.2], [24.3, 0.3], [35.8, 0.45], [46.8, 0.6], [57, 0.75], [66.5, 0.9], [72.8, 1.0], [75, 1.035],
];

