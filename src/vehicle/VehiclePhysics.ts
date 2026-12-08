// Vehicle dynamics. STUB (owner: vehicle-physics agent): a kinematic bicycle model glued to the ground so other
// modules have something that drives. The real version is a rigid body with raycast suspension, tyre model,
// drivetrain, obstacle collisions and ground interaction. The public API below is the contract.
import * as THREE from 'three';
import { WORLD } from '../core/config';
import { bus } from '../core/events';
import { clamp } from '../core/math';
import { makeSurfaceSample, type ControlInput, type VehicleState, type WheelGroundContact, type WheelState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { DEFAULT_SPEC, type VehicleSpec } from './VehicleSpec';

export class VehiclePhysics {
  readonly spec: VehicleSpec;
  readonly state: VehicleState;
  /** pose at the start of the last step() (for render interpolation) */
  readonly prevPosition = new THREE.Vector3();
  readonly prevQuaternion = new THREE.Quaternion();

  private yaw = 0;
  private speed = 0;
  private steerAngle = 0;
  private readonly contact: WheelGroundContact = {
    wheel: 0, x0: 0, z0: 0, x1: 0, z1: 0, fwdX: 0, fwdZ: -1, width: 0, radius: 0, load: 0,
    slipLong: 0, slipLat: 0, speed: 0, omega: 0, dt: 0,
  };
  private readonly lastContact: Array<{ x: number; z: number; valid: boolean }> = [];

  constructor(private readonly ground: GroundSim, spec: VehicleSpec = DEFAULT_SPEC) {
    this.spec = spec;
    const wheels: WheelState[] = spec.wheels.map(() => ({
      compression: spec.suspension.travel * 0.45, steer: 0, spin: 0, omega: 0, contact: true,
      contactPoint: new THREE.Vector3(), contactNormal: new THREE.Vector3(0, 1, 0), center: new THREE.Vector3(),
      load: (spec.mass * 9.81) / 4, slipRatio: 0, slipAngle: 0, slipSpeed: 0, surface: makeSurfaceSample(),
    }));
    for (let i = 0; i < 4; i++) this.lastContact.push({ x: 0, z: 0, valid: false });
    this.state = {
      position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(),
      angularVelocity: new THREE.Vector3(), forwardSpeed: 0, wheels, motorRpm: 0, motorLoad: 0, throttle: 0,
      braking: false, reversing: false, steer: 0, airborne: false, time: 0,
    };
  }

  /** Place the car at rest at (x, z) with heading yaw (forward = (-sin yaw, 0, -cos yaw)). */
  reset(x: number, z: number, yaw: number): void {
    this.yaw = yaw;
    this.speed = 0;
    this.steerAngle = 0;
    this.state.position.set(x, this.ground.heightAt(x, z) + 0.08, z);
    this.state.velocity.set(0, 0, 0);
    this.state.angularVelocity.set(0, 0, 0);
    for (const c of this.lastContact) c.valid = false;
    this.updatePose(0);
    this.prevPosition.copy(this.state.position);
    this.prevQuaternion.copy(this.state.quaternion);
    bus.emit('carReset', {});
  }

  /** Advance by dt (Game calls this with TICK_DT; substep internally as needed). */
  step(dt: number, input: ControlInput): void {
    const st = this.state;
    this.prevPosition.copy(st.position);
    this.prevQuaternion.copy(st.quaternion);
    const sp = this.spec;

    // ESC logic
    let drive = 0;
    let brake = 0;
    st.reversing = false;
    if (input.throttle > 0.02) drive = input.throttle;
    else if (input.throttle < -0.02) {
      if (this.speed > 0.4) brake = -input.throttle;
      else {
        drive = input.throttle * sp.drivetrain.reverseScale;
        st.reversing = true;
      }
    }
    st.throttle = drive;
    st.braking = brake > 0;

    const accel = drive * 9 - brake * 14 * Math.sign(this.speed) - 0.4 * this.speed - 0.012 * this.speed * Math.abs(this.speed);
    this.speed += accel * dt;
    if (brake > 0 && Math.abs(this.speed) < 0.2) this.speed = 0;

    const target = clamp(input.steer, -1, 1) * sp.steering.maxAngle / (1 + sp.steering.speedSensitivity * Math.abs(this.speed));
    const maxD = sp.steering.servoRate * dt;
    this.steerAngle += clamp(target - this.steerAngle, -maxD, maxD);
    st.steer = input.steer;

    // + steer = right turn = negative yaw rate (yaw is CCW about +Y)
    const yawRate = (-this.speed / sp.wheelbase) * Math.tan(this.steerAngle);
    this.yaw += yawRate * dt;
    const fx = -Math.sin(this.yaw);
    const fz = -Math.cos(this.yaw);
    st.position.x = clamp(st.position.x + fx * this.speed * dt, WORLD.minX + 0.4, WORLD.maxX - 0.4);
    st.position.z = clamp(st.position.z + fz * this.speed * dt, WORLD.minZ + 0.4, WORLD.maxZ - 0.4);
    st.velocity.set(fx * this.speed, 0, fz * this.speed);
    st.angularVelocity.set(0, yawRate, 0);
    st.forwardSpeed = this.speed;
    st.motorRpm = Math.abs(this.speed / sp.wheelRadius) * sp.drivetrain.gearRatio * (60 / (2 * Math.PI));
    st.motorLoad = Math.abs(drive);
    st.time += dt;
    this.updatePose(dt);

    // ground interaction
    const c = this.contact;
    for (let w = 0; w < 4; w++) {
      const ws = st.wheels[w];
      const lc = this.lastContact[w];
      if (lc.valid) {
        const wheelSlip = (drive * 3 - brake * 2) * (sp.wheels[w].front ? 0.8 : 1);
        c.wheel = w;
        c.x0 = lc.x;
        c.z0 = lc.z;
        c.x1 = ws.contactPoint.x;
        c.z1 = ws.contactPoint.z;
        const steer = sp.wheels[w].front ? this.steerAngle : 0;
        c.fwdX = -Math.sin(this.yaw - steer);
        c.fwdZ = -Math.cos(this.yaw - steer);
        c.width = sp.wheelWidth;
        c.radius = sp.wheelRadius;
        c.load = ws.load;
        c.slipLong = wheelSlip;
        c.slipLat = yawRate * this.speed * 0.05;
        c.speed = Math.abs(this.speed);
        c.omega = ws.omega;
        c.dt = dt;
        ws.slipSpeed = Math.abs(wheelSlip);
        this.ground.applyWheel(c);
      }
      lc.x = ws.contactPoint.x;
      lc.z = ws.contactPoint.z;
      lc.valid = true;
    }
  }

  private updatePose(dt: number): void {
    const st = this.state;
    const sp = this.spec;
    const p = st.position;
    const h = this.ground.heightAt(p.x, p.z);
    p.y = h + 0.078;
    this.ground.normalAt(p.x, p.z, _n, 0.18);
    _q.setFromAxisAngle(_up, this.yaw);
    _q2.setFromUnitVectors(_up, _n);
    st.quaternion.copy(_q2.multiply(_q));
    for (let w = 0; w < 4; w++) {
      const ws = st.wheels[w];
      const m = sp.wheels[w].mount;
      _v.set(m[0], m[1] - (sp.suspension.restLength - ws.compression), m[2]).applyQuaternion(st.quaternion).add(p);
      ws.center.copy(_v);
      const gh = this.ground.heightAt(_v.x, _v.z);
      ws.compression = clamp(sp.suspension.travel * 0.45 + (gh + sp.wheelRadius - _v.y), 0, sp.suspension.travel);
      ws.contactPoint.set(_v.x, gh, _v.z);
      this.ground.normalAt(_v.x, _v.z, ws.contactNormal);
      ws.steer = sp.wheels[w].front ? this.steerAngle : 0;
      ws.omega = this.speed / sp.wheelRadius;
      ws.spin += ws.omega * dt;
      ws.contact = true;
      this.ground.sample(_v.x, _v.z, ws.surface);
    }
  }
}

const _up = new THREE.Vector3(0, 1, 0);
const _n = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
