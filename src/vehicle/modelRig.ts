// Kinematic rig of the RC car: suspension hardpoints derived from VehicleSpec, the bone set shared by all skinned
// car meshes, and the per-frame posing (double wishbone-ish geometry: lower A-arm + upper camber link, coilover
// shock between tower and arm, CVD from the diff to the hub, steering knuckle in a C-hub, tie rods + rack).
// Every bone's local frame is the frame its part geometry is authored in (identity inverse-bind matrices).
// Owner: car-model.
import * as THREE from 'three';
import type { VehicleSpec } from './VehicleSpec';

/** kingpin (steering axis) inboard offset from the wheel centre */
export const KP_OFF = 0.016;
export const ARM_PIVOT = { x: 0.034, y: -0.026 };
/** lower / upper ball joint heights relative to the wheel centre */
export const BALL_LO = -0.018;
export const BALL_HI = 0.024;
/** shock: lower mount along the lower arm (local, before stretch) */
export const SHOCK_ON_ARM = { x: 0.0845, y: 0.007 };
export const SHOCK_TOP = { x: 0.072, y: 0.078 };
/** shock geometry along its axis (from the top eye): cap, body, collar; from the lower eye: cup */
export const SHOCK = {
  collarBottom: 0.0215,
  cupTop: 0.0125,
  /** spring wire diameter, coil centre-line radius, total turns, closed turns per end */
  wire: 0.0019,
  coilR: 0.0104,
  turns: 7.5,
  closed: 0.85,
};
export const DIFF_OUT = { x: 0.036, y: -0.011 };
export const STEER_ARM = { x: 0.012, y: 0.004, z: 0.03 };
export const RACK = { x: 0.03, y: 0.0, z: 0.03 };
export const BODY_PIVOT = new THREE.Vector3(0, -0.025, 0.0);
export const ANTENNA = { base: new THREE.Vector3(0.1, 0.004, -0.068), segs: 5, segLen: 0.027 };
export const FAN = new THREE.Vector3(0.083, -0.0045, -0.012);
export const SPUR = { x: 0, y: -0.008, z: 0.034, r: 0.025 };
export const PINION = { x: 0.03, y: 0.006, z: 0.036, r: 0.0082 };
/** cockpit steering wheel: hub position and column tilt (rad, about x) */
export const STEERING_WHEEL = { pos: new THREE.Vector3(0, 0.0705, -0.063), tilt: -0.7, ratio: 1.8 };

export interface CornerRig {
  i: number;
  front: boolean;
  left: boolean;
  /** +1 right, -1 left */
  sx: number;
  /** -1 front axle, +1 rear axle (direction from the car centre) */
  sz: number;
  axleZ: number;
  wheelX: number;
  kingX: number;
  armPivot: THREE.Vector3;
  armLen0: number;
  linkInner: THREE.Vector3;
  linkOuterLocal: THREE.Vector3;
  linkLen0: number;
  shockTop: THREE.Vector3;
  shockLocalZ: number;
  diffOut: THREE.Vector3;
  cvdLen0: number;
  steerArmLocal: THREE.Vector3;
  tieInner0: THREE.Vector3;
  tieLen0: number;
  bArm: number;
  bLink: number;
  bCarrier: number;
  bKnuckle: number;
  bSpin: number;
  bShockBody: number;
  bShockShaft: number;
  bCvd: number;
  bTie: number;
  /** live: current shock eye-to-eye length */
  shockLen: number;
  /** static (rest pose) shock length */
  shockLen0: number;
}

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qs = new THREE.Quaternion();
const _e = new THREE.Euler();
const X_POS = new THREE.Vector3(1, 0, 0);
const X_NEG = new THREE.Vector3(-1, 0, 0);
const Y_NEG = new THREE.Vector3(0, -1, 0);
const _zAxis = new THREE.Vector3(0, 0, 1);

export class CarRig {
  readonly bones: THREE.Bone[] = [];
  readonly corners: CornerRig[] = [];
  /** bone 0: chassis (identity) */
  readonly bRoot: number;
  readonly bBody: number;
  readonly bFan: number;
  readonly bSpur: number;
  readonly bPinion: number;
  readonly bRack: number;
  readonly bSteering: number;
  readonly bAntenna: number[] = [];
  readonly staticCompression: number;
  /** steering wheel rotation (rad) about its column */
  private wheelAngle = 0;

  constructor(readonly spec: VehicleSpec, parent: THREE.Object3D) {
    this.staticCompression = spec.suspension.travel * 0.45;
    this.bRoot = this.addBone(parent);
    this.bBody = this.addBone(parent);
    this.bFan = this.addBone(parent);
    this.bSpur = this.addBone(parent);
    this.bPinion = this.addBone(parent);
    this.bRack = this.addBone(parent);
    this.bSteering = this.addBone(parent);
    let prev: THREE.Object3D = parent;
    for (let k = 0; k <= ANTENNA.segs; k++) {
      const b = this.addBone(prev);
      this.bAntenna.push(b);
      prev = this.bones[b];
    }
    const sus = spec.suspension;
    for (let i = 0; i < 4; i++) {
      const w = spec.wheels[i];
      const sx = w.left ? -1 : 1;
      const sz = w.front ? -1 : 1;
      const axleZ = w.mount[2];
      const wheelX = w.mount[0];
      const kingX = wheelX - sx * KP_OFF;
      const armPivot = new THREE.Vector3(sx * ARM_PIVOT.x, ARM_PIVOT.y, axleZ);
      const linkInner = new THREE.Vector3(sx * 0.046, 0.02, axleZ - sz * 0.034);
      const linkOuterLocal = new THREE.Vector3(-sx * 0.006, BALL_HI, -sz * 0.014);
      const shockTop = new THREE.Vector3(sx * SHOCK_TOP.x, SHOCK_TOP.y, axleZ - sz * 0.008);
      const diffOut = new THREE.Vector3(sx * DIFF_OUT.x, DIFF_OUT.y, axleZ);
      const wy0 = w.mount[1] - sus.restLength + this.staticCompression;
      const armLen0 = Math.abs(kingX - armPivot.x);
      _v.set(kingX, wy0, axleZ).add(linkOuterLocal);
      const linkLen0 = _v.distanceTo(linkInner);
      const cvdLen0 = Math.hypot(kingX - diffOut.x, wy0 - diffOut.y);
      const steerArmLocal = new THREE.Vector3(-sx * STEER_ARM.x, STEER_ARM.y, -sz * STEER_ARM.z);
      const tieInner0 = new THREE.Vector3(sx * RACK.x, wy0 + STEER_ARM.y, axleZ - sz * RACK.z);
      _v.set(kingX, wy0, axleZ).add(steerArmLocal);
      const tieLen0 = _v.distanceTo(tieInner0);
      const c: CornerRig = {
        i, front: w.front, left: w.left, sx, sz, axleZ, wheelX, kingX, armPivot, armLen0, linkInner, linkOuterLocal,
        linkLen0, shockTop, shockLocalZ: -sz * 0.008, diffOut, cvdLen0, steerArmLocal, tieInner0, tieLen0,
        bArm: this.addBone(parent),
        bLink: this.addBone(parent),
        bCarrier: this.addBone(parent),
        bKnuckle: -1,
        bSpin: -1,
        bShockBody: this.addBone(parent),
        bShockShaft: this.addBone(parent),
        bCvd: this.addBone(parent),
        bTie: w.front ? this.addBone(parent) : -1,
        shockLen: 0.1,
        shockLen0: 0.1,
      };
      c.bKnuckle = this.addBone(this.bones[c.bCarrier]);
      c.bSpin = this.addBone(this.bones[c.bKnuckle]);
      this.corners.push(c);
    }
    this.poseRest();
    for (const c of this.corners) c.shockLen0 = c.shockLen;
  }

  private addBone(parent: THREE.Object3D): number {
    const b = new THREE.Bone();
    parent.add(b);
    this.bones.push(b);
    return this.bones.length - 1;
  }

  bone(i: number): THREE.Bone {
    return this.bones[i];
  }

  /** Static pose (used at construction and for the ghost). */
  poseRest(): void {
    for (const c of this.corners) this.poseCorner(c, this.staticCompression, 0, 0);
    this.poseRack(0);
    this.poseBody(0, 0, 0);
    this.poseAntenna(0, 0);
    this.poseSpin(0, 0);
  }

  /** Wheel centre (chassis frame) for a compression. */
  wheelY(c: CornerRig, compression: number): number {
    const sus = this.spec.suspension;
    return this.spec.wheels[c.i].mount[1] - sus.restLength + compression;
  }

  poseCorner(c: CornerRig, compression: number, steer: number, spin: number): void {
    const B = this.bones;
    const wy = this.wheelY(c, compression);
    // C-hub / hub carrier (does not steer)
    const carrier = B[c.bCarrier];
    carrier.position.set(c.kingX, wy, c.axleZ);
    // steering knuckle rotates about the kingpin
    B[c.bKnuckle].rotation.set(0, -steer, 0);
    // wheel spinner
    const sp = B[c.bSpin];
    sp.position.set(c.sx * KP_OFF, 0, 0);
    sp.rotation.set(-spin, 0, 0);

    // lower A-arm: hinge about z at the inner pivot, stretched so the ball joint meets the C-hub exactly
    const dx = Math.abs(c.kingX - c.armPivot.x);
    const dy = wy + BALL_LO - c.armPivot.y;
    const len = Math.hypot(dx, dy);
    const th = Math.atan2(dy, dx);
    const arm = B[c.bArm];
    arm.position.copy(c.armPivot);
    arm.rotation.set(0, 0, c.sx * th);
    const k = len / c.armLen0;
    arm.scale.set(k, 1, 1);

    // shock: top eye fixed on the tower, bottom eye on the arm
    const lx = c.sx * SHOCK_ON_ARM.x * k, ly = SHOCK_ON_ARM.y;
    const a = c.sx * th;
    const ca = Math.cos(a), sa = Math.sin(a);
    _v.set(c.armPivot.x + lx * ca - ly * sa, c.armPivot.y + lx * sa + ly * ca, c.armPivot.z + c.shockLocalZ);
    _d.subVectors(_v, c.shockTop);
    const L = _d.length();
    c.shockLen = L;
    _q.setFromUnitVectors(Y_NEG, _d.multiplyScalar(1 / L));
    const sb = B[c.bShockBody];
    sb.position.copy(c.shockTop);
    sb.quaternion.copy(_q);
    const ss = B[c.bShockShaft];
    ss.position.copy(_v);
    ss.quaternion.copy(_q);

    // upper camber link
    _v.set(c.kingX, wy, c.axleZ).add(c.linkOuterLocal);
    _d.subVectors(_v, c.linkInner);
    let l = _d.length();
    const link = B[c.bLink];
    link.position.copy(c.linkInner);
    link.quaternion.setFromUnitVectors(c.sx > 0 ? X_POS : X_NEG, _d.multiplyScalar(1 / l));
    link.scale.set(l / c.linkLen0, 1, 1);

    // CVD driveshaft from the diff outdrive to the outer joint (on the kingpin axis)
    _d.set(c.kingX - c.diffOut.x, wy - c.diffOut.y, 0);
    l = _d.length();
    const cvd = B[c.bCvd];
    cvd.position.copy(c.diffOut);
    _q.setFromUnitVectors(c.sx > 0 ? X_POS : X_NEG, _d.multiplyScalar(1 / l));
    _qs.setFromAxisAngle(X_POS, -spin);
    cvd.quaternion.multiplyQuaternions(_q, _qs);
    cvd.scale.set(l / c.cvdLen0, 1, 1);
  }

  /** Rack + tie rods (front). Call after poseCorner for the front corners. */
  poseRack(steerAvg: number): void {
    const B = this.bones;
    const dx = -RACK.z * Math.sin(steerAvg);
    B[this.bRack].position.set(dx, 0, 0);
    this.wheelAngle = -steerAvg * STEERING_WHEEL.ratio;
    this.poseSteeringWheel();
    for (const c of this.corners) {
      if (c.bTie < 0) continue;
      const carrier = B[c.bCarrier];
      const steer = -B[c.bKnuckle].rotation.y;
      // steering arm ball in chassis frame: carrier + Ry(-steer) * local
      const cs = Math.cos(-steer), sn = Math.sin(-steer);
      const lx = c.steerArmLocal.x, lz = c.steerArmLocal.z;
      _v.set(
        carrier.position.x + lx * cs + lz * sn,
        carrier.position.y + c.steerArmLocal.y,
        carrier.position.z - lx * sn + lz * cs,
      );
      const tie = B[c.bTie];
      tie.position.set(c.tieInner0.x + dx, c.tieInner0.y, c.tieInner0.z);
      _d.subVectors(_v, tie.position);
      const l = _d.length();
      tie.quaternion.setFromUnitVectors(c.sx > 0 ? X_POS : X_NEG, _d.multiplyScalar(1 / l));
      tie.scale.set(l / c.tieLen0, 1, 1);
    }
  }

  /** Steering wheel: lives in the cab, so it rides on the body (wobble) like the dash around it. */
  private poseSteeringWheel(): void {
    const body = this.bones[this.bBody];
    const sw = this.bones[this.bSteering];
    sw.position.copy(STEERING_WHEEL.pos).applyQuaternion(body.quaternion).add(body.position);
    _e.set(STEERING_WHEEL.tilt, 0, 0);
    _q.setFromEuler(_e);
    _qs.setFromAxisAngle(_zAxis, this.wheelAngle);
    sw.quaternion.multiplyQuaternions(body.quaternion, _q).multiply(_qs);
  }

  /** Body shell wobble on its posts: roll (about z), pitch (about x), heave (m). */
  poseBody(roll: number, pitch: number, heave: number): void {
    const b = this.bones[this.bBody];
    _e.set(pitch, 0, roll);
    b.quaternion.setFromEuler(_e);
    // rotate about BODY_PIVOT: p' = P + R (p - P)  =>  translation = P - R P
    _v.copy(BODY_PIVOT).applyQuaternion(b.quaternion);
    b.position.copy(BODY_PIVOT).sub(_v);
    b.position.y += heave;
    this.poseSteeringWheel();
  }

  /** Antenna whip: total bend angles about x (fore/aft) and z (sideways), distributed along the segments. */
  poseAntenna(bendX: number, bendZ: number): void {
    const n = this.bAntenna.length;
    for (let k = 0; k < n; k++) {
      const b = this.bones[this.bAntenna[k]];
      if (k === 0) b.position.copy(ANTENNA.base);
      else b.position.set(0, ANTENNA.segLen, 0);
      // more curvature near the base (cantilever), whip near the tip
      const w = k === 0 ? 0.3 : (n - k + 0.6) / (n * 0.5 * (n + 1.2));
      b.rotation.set(bendX * w, 0, bendZ * w);
    }
  }

  /** Spinning parts: ESC fan angle, spur/pinion angle. */
  poseSpin(fan: number, spur: number): void {
    const B = this.bones;
    B[this.bFan].position.copy(FAN);
    B[this.bFan].rotation.set(0, fan, 0);
    B[this.bSpur].position.set(SPUR.x, SPUR.y, SPUR.z);
    B[this.bSpur].rotation.set(0, 0, spur);
    B[this.bPinion].position.set(PINION.x, PINION.y, PINION.z);
    B[this.bPinion].rotation.set(0, 0, (-spur * SPUR.r) / PINION.r);
  }
}
