// Camera modes:
//  - chase    cinematic spring-damped follow cam behind the car (drift-aware yaw, speed-dependent distance / FOV,
//             look-ahead, gentle banking), never inside the fence, trunks, shed, rocks, bushes or the ground. Swings
//             round to look along the direction of travel when reversing for a while. Sub-view 1 = high chase (the
//             default view at start).
//  - cockpit  "sitting in the car": attached at car.cockpitEye, yaw rigid (steering stays direct); pitch and roll are
//             low-passed and partly levelled (setting 'stableCockpit'), so bumps and body roll are felt without the
//             suspension chatter. Looks into turns. Sub-view 1 = bumper cam at car.hoodEye. Switching between the two
//             is a cut (a blend would fly through the dashboard); leaving the car starts from just behind it.
//  - standing a spectator at a layout VIEWPOINT tracking the car with human-like lag, zooming in as the car gets far
//             away (like watching your RC car from the patio). view = 0..N-1 fixed, N = auto (nearest spot with
//             line of sight, TV-style cuts after 0.5 s without one). When a trunk / bush / the shed hides the car —
//             now or ~0.35 s ahead — the spectator steps aside (up to 2.4 m; standTune.inView optionally also for a
//             trunk in the middle third of the telephoto frame).
//  - orbit    mouse / touch / right-stick orbit around the car, wheel / pinch zoom, collision aware.
//  - top      debug view from high above the car (used by tests).
// Mode / view switches blend smoothly (car-relative start pose, eased, slight arc). Mouse drag / right stick look
// around in every mode; impacts shake the camera (setting). Owner: camera-input-hud.
import * as THREE from 'three';
import { bus } from '../core/events';
import { clamp, damp, lerp, noise2, smoothstep, wrapAngle } from '../core/math';
import type { CameraMode } from '../core/params';
import type { VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { settings } from '../ui/settings';
import type { CarModel } from '../vehicle/CarModel';
import { VIEWPOINTS } from '../world/layout';
import { CameraCollision } from './cameraCollision';
import { FollowSolver, type FollowOptions } from './cameraFollow';
import { AngleSpring, DEG, Spring, easeInOutCubic, yawOf } from './cameraMath';
import { lookInput } from './inputShared';

export const CAMERA_MODES: CameraMode[] = ['chase', 'cockpit', 'standing', 'orbit'];

/** number of sub-views cycled by next() before moving to the next mode */
const SUBVIEWS: Record<CameraMode, number> = { chase: 2, cockpit: 2, standing: 1, orbit: 1, top: 1 };
const NEAR: Record<CameraMode, number> = { chase: 0.03, cockpit: 0.01, standing: 0.05, orbit: 0.03, top: 0.1 };
const MAX_BLEND = 0.95;
const CHASE_FOLLOW: FollowOptions = { minDist: 0.5, clearance: 0.1, crane: 0.55, smooth: 18, hardSwing: 1.0 };
const ORBIT_FOLLOW: FollowOptions = { minDist: 0.7, clearance: 0.08, crane: 0.3, smooth: 22 };
/** spectator: auto director cut delay without line of sight (s) */
const AUTO_CUT_NO_LOS = 0.5;

/** spectator sidestep tuning (CameraRig.standTune; tests may change it at runtime) */
export interface StandTune {
  /** re-check interval (s) */
  check: number;
  /** also keep the car's position this far ahead (s) in view (0 = off) */
  lookahead: number;
  /** step aside for a nearer trunk / foreground bush in the middle third of the frame */
  inView: boolean;
  /** sidestep candidates per side (0.6 m apart) */
  steps: number;
}

const _Y = new THREE.Vector3(0, 1, 0);

export class CameraRig {
  readonly camera = new THREE.PerspectiveCamera(62, 16 / 9, 0.03, 300);
  mode: CameraMode = 'chase';
  /**
   * sub-view of the current mode (chase: 0 near / 1 high; cockpit: 0 driver / 1 bumper). The game starts in the high
   * chase cam; ?cam=chase (and setMode('chase')) picks the near one.
   */
  sub = 1;
  /** viewpoint chosen by the auto spectator */
  autoView = 0;

  private viewIdx = VIEWPOINTS.length; // auto by default
  private readonly col: CameraCollision;
  private initialized = false;
  private modeInit = true;
  private readonly lastCarPos = new THREE.Vector3();
  private time = 0;
  private labelCache = '';
  private labelDirty = true;

  // target pose of the active mode
  private readonly tPos = new THREE.Vector3();
  private readonly tQuat = new THREE.Quaternion();
  private tFov = 62;
  private tNear = 0.03;

  // mode transition
  private blendT = 1;
  private blendDur = 0;
  private blendPending = false;
  private blendArc = 0;
  private blendFov = 62;
  private blendNear = 0.03;
  private readonly blendOff = new THREE.Vector3();
  private readonly blendQuat = new THREE.Quaternion();
  private blendFrom: CameraMode = 'chase';
  private blendOrbit = false;
  private blendStraight = false;
  private readonly blendBow = new THREE.Vector3();
  /** start pose's aim point relative to the car, and its orientation relative to looking at it */
  private readonly blendAim = new THREE.Vector3();
  private readonly blendRel = new THREE.Quaternion();

  // chase
  private readonly chaseYaw = new AngleSpring(4);
  private readonly chaseY = new Spring(7);
  private readonly chaseDist = new Spring(2.6);
  private readonly chaseH = new Spring(3);
  private readonly chaseFollow: FollowSolver;
  private readonly lookYawSm = new AngleSpring(6);
  private aheadSm = 0.2;
  private lastHeading = 0;
  private speedSm = 0;
  private yawRateSm = 0;
  private spinning = false;
  private spinRamp = 0;
  /** 0..1: how much the follow cams hold their yaw because the car is spinning */
  private spin = 0;
  private vySm = 0;
  private bank = 0;
  private zoomChase = 1;

  // cockpit
  private cockLook = 0;
  /** low-passed car pitch / roll (rad) for the stabilised driver / bumper view */
  private readonly cockPitch = new Spring(20);
  private readonly cockRoll = new Spring(20);
  private cockInit = true;

  // chase: reversing for a while swings the camera round to look along the direction of travel (0..1)
  private revT = 0;
  private revOn = false;
  private readonly revBlend = new Spring(3);

  // standing
  private readonly standYaw = new AngleSpring(4.2);
  private readonly standPitch = new Spring(4.2);
  private readonly standFov = new Spring(2.2);
  private zoomStanding = 1;
  private autoTimer = 0;
  private noLosTime = 0;
  private betterTime = 0;
  /**
   * spectator sidestep tuning. inView is off: over 30 s autopilot laps per spot it did not measurably reduce the
   * frames with a trunk splitting the frame (the sidestep cannot get round the garden's big bushes either), it only
   * made the spectator wander more. The look-ahead and the quicker re-check keep the auto view's blocked runs short.
   */
  readonly standTune: StandTune = { check: 0.1, lookahead: 0.35, inView: false, steps: 4 };
  /** spectator sidestep: smoothed offset from the viewpoint and its target (m), re-checked every standTune.check s */
  private readonly standOff = new THREE.Vector3();
  private readonly standOffT = new THREE.Vector3();
  private readonly standOffX = new Spring(3.6);
  private readonly standOffZ = new Spring(3.6);
  private standCheck = 0;
  private standClear = 0;
  private standSide = 1;

  // orbit
  /** orbit azimuth relative to the lazily followed car heading */
  private orbitAz = 0;
  private readonly orbitHeading = new AngleSpring(1.6);
  private orbitEl = 0.35;
  private orbitR = 2.2;
  private orbitVAz = 0;
  private orbitVEl = 0;
  private readonly orbitFollow: FollowSolver;
  private readonly orbitTX = new Spring(14);
  private readonly orbitTY = new Spring(10);
  private readonly orbitTZ = new Spring(14);

  // user look (mouse drag / right stick) offsets
  private lookYaw = 0;
  private lookPitch = 0;
  private lookHold = 0;
  private stickLook = false;

  // shake
  private shake = 0;

  // pointer
  private dragging = false;
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private pinchDist = 0;
  private lastMoveT = 0;

  // scratch
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly q3 = new THREE.Quaternion();
  private readonly m4 = new THREE.Matrix4();
  private readonly v4 = new THREE.Vector3();
  private readonly v5 = new THREE.Vector3();
  private readonly v6 = new THREE.Vector3();
  private readonly e1 = new THREE.Euler(0, 0, 0, 'YXZ');

  constructor(private readonly dom: HTMLElement, ground: GroundSim) {
    this.col = new CameraCollision(ground);
    this.chaseFollow = new FollowSolver(this.col);
    this.orbitFollow = new FollowSolver(this.col);
    this.camera.rotation.order = 'YXZ';
    this.installPointer();
    bus.on('impact', (e) => {
      // only what the player's car feels shakes the view (an opponent hitting a tree across the garden does not)
      if (e.speed < 0.7 || (e.car ?? 0) !== 0) return;
      const k = clamp((e.speed - 0.7) / 4.5, 0, 1) * (e.target === 'ground' ? 0.65 : 1);
      this.shake = Math.min(1, this.shake + k);
    });
  }

  // ---- public API --------------------------------------------------------------------------------

  /** viewpoint index used by 'standing': 0..N-1 fixed viewpoints, N = auto */
  get view(): number {
    return this.viewIdx;
  }

  set view(v: number) {
    const n = VIEWPOINTS.length + 1;
    const idx = (((Math.round(v) || 0) % n) + n) % n;
    if (idx === this.viewIdx) return;
    this.viewIdx = idx;
    this.labelDirty = true;
    if (this.mode === 'standing') {
      // walking to another spectator spot is a cut (like the auto director): flying 20+ m across the garden in
      // under a second only whips the view. Mid-blend (just switched into 'standing') it retargets smoothly.
      if (this.blendPending || this.blendT < this.blendDur) this.beginBlend();
      this.modeInit = true;
    }
  }

  get isAutoView(): boolean {
    return this.viewIdx >= VIEWPOINTS.length;
  }

  get label(): string {
    if (this.labelDirty) {
      this.labelDirty = false;
      this.labelCache = this.makeLabel();
    }
    return this.labelCache;
  }

  setMode(m: CameraMode, sub = 0): void {
    if (m === this.mode && sub === this.sub) return;
    if (m === 'cockpit' && this.mode === 'cockpit') {
      // driver <-> bumper: a cut (a blend would fly through the dashboard and chassis)
      this.blendT = 1;
      this.blendDur = 0;
      this.blendPending = false;
    } else this.beginBlend();
    this.mode = m;
    this.sub = clamp(sub, 0, SUBVIEWS[m] - 1);
    this.modeInit = true;
    this.labelDirty = true;
  }

  next(): void {
    if (this.sub + 1 < SUBVIEWS[this.mode]) {
      this.setMode(this.mode, this.sub + 1);
      return;
    }
    const i = CAMERA_MODES.indexOf(this.mode);
    this.setMode(CAMERA_MODES[(i + 1) % CAMERA_MODES.length], 0);
  }

  resize(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  update(dt: number, s: VehicleState, car: CarModel): void {
    this.time += dt;
    const p = s.position;
    const teleported = !this.initialized || p.distanceToSquared(this.lastCarPos) > 2.5 * 2.5;
    if (teleported) {
      this.blendT = 1;
      this.blendDur = 0;
      this.blendPending = false;
      this.modeInit = true;
      this.spinning = false;
      this.spinRamp = 0;
    }
    if (this.modeInit) {
      this.initMode(s, teleported);
      this.modeInit = false;
    }
    this.updateUserLook(dt);
    // low-passed rates for feed-forward: follow jumps and steady turns, not suspension chatter
    const kf = damp(6, dt);
    this.yawRateSm += ((s.airborne ? 0 : s.angularVelocity.y) - this.yawRateSm) * kf;
    // spin / donut detector with hysteresis: follow cams hold their yaw while the car rotates in frame (chasing a
    // heading that turns faster than ~4 rad/s either whips the view round or, once the lag passes pi, flips the
    // spring's direction). Ramps in fast so the in-between lag band is only ever crossed briefly.
    const aw = Math.abs(this.yawRateSm);
    if (aw > 4.2) this.spinning = true;
    else if (aw < 2.6) this.spinning = false;
    this.spinRamp = this.spinning ? Math.min(1, this.spinRamp + 5 * dt) : Math.max(0, this.spinRamp - 2 * dt);
    this.spin = smoothstep(0, 1, this.spinRamp);
    this.vySm += (s.velocity.y - this.vySm) * kf;

    switch (this.mode) {
      case 'chase':
        this.updateChase(dt, s);
        break;
      case 'cockpit':
        this.updateCockpit(dt, s, car);
        break;
      case 'standing':
        this.updateStanding(dt, s);
        break;
      case 'orbit':
        this.updateOrbit(dt, s);
        break;
      default:
        this.updateTop(s);
        break;
    }

    const cam = this.camera;
    let fov = this.tFov;
    let near = this.tNear;
    if (this.blendT < this.blendDur || this.blendPending) {
      if (this.blendPending) {
        this.blendPending = false;
        const start = this.v1.copy(p).add(this.blendOff);
        const d = start.distanceTo(this.tPos);
        const intoCar = this.mode === 'cockpit';
        // car-framing blend (chase / orbit / spectator): swing around the car instead of cutting across it
        this.blendOrbit = !intoCar && this.mode !== 'top' && this.blendFrom !== 'cockpit' && this.blendFrom !== 'top' &&
          this.blendOff.lengthSq() > 0.25;
        let path = d;
        if (this.blendOrbit) {
          const o1x = this.tPos.x - p.x;
          const o1z = this.tPos.z - p.z;
          const r0 = Math.hypot(this.blendOff.x, this.blendOff.z);
          const r1 = Math.hypot(o1x, o1z);
          // far to far (spectator spot to spot): a straight move is shorter and stays inside the garden
          this.blendStraight = Math.min(r0, r1) > 4;
          const swing = Math.abs(wrapAngle(Math.atan2(o1x, o1z) - Math.atan2(this.blendOff.x, this.blendOff.z)));
          if (!this.blendStraight) path = Math.max(d, swing * 0.5 * (r0 + r1));
          else this.bowAway(start, p);
          // start orientation relative to "looking at its aim point" (a pure roll for the car-framing modes)
          this.lookAtQuat(start, this.v2.copy(p).add(this.blendAim), this.q2);
          this.blendRel.copy(this.q2).invert().multiply(this.blendQuat);
        }
        this.blendDur = intoCar ? 0.55 : clamp(0.45 + 0.06 * path, 0.5, MAX_BLEND);
        this.blendArc = intoCar ? 0 : Math.min(1.4, 0.1 * d);
        this.blendT = 0;
      }
      this.blendT += dt;
      const u = easeInOutCubic(clamp(this.blendT / this.blendDur, 0, 1));
      if (this.blendOrbit) this.orbitBlend(p, u);
      else {
        const start = this.v1.copy(p).add(this.blendOff);
        cam.position.lerpVectors(start, this.tPos, u);
        cam.position.y += this.blendArc * Math.sin(Math.PI * u);
        cam.quaternion.slerpQuaternions(this.blendQuat, this.tQuat, u);
      }
      fov = lerp(this.blendFov, this.tFov, u);
      near = Math.min(this.blendNear, this.tNear);
    } else {
      cam.position.copy(this.tPos);
      cam.quaternion.copy(this.tQuat);
    }

    // impact shake (+ a whisper of high-speed vibration in the cockpit)
    this.shake *= Math.exp(-4.2 * dt);
    let amp = 0;
    if (settings.cameraShake) {
      const modeAmp = this.mode === 'cockpit' ? 0.05 : this.mode === 'chase' ? 0.032 : this.mode === 'orbit' ? 0.012 : 0;
      amp = this.shake * this.shake * modeAmp;
      if (this.mode === 'cockpit') amp += 0.0018 * smoothstep(3, 16, this.speedSm);
    }
    if (amp > 1e-5) {
      const t = this.time * 21;
      this.e1.set(noise2(t, 3.1) * amp, noise2(t, 7.7) * amp, noise2(t, 12.9) * amp * 0.7, 'YXZ');
      cam.quaternion.multiply(this.q1.setFromEuler(this.e1));
    }

    if (Math.abs(cam.fov - fov) > 1e-3 || cam.near !== near) {
      cam.fov = fov;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    this.lastCarPos.copy(p);
    this.initialized = true;
  }

  // ---- internals ---------------------------------------------------------------------------------

  private makeLabel(): string {
    switch (this.mode) {
      case 'chase':
        return this.sub === 0 ? 'Chase cam' : 'Chase cam · high';
      case 'cockpit':
        return this.sub === 0 ? 'Driver cam' : 'Bumper cam';
      case 'standing': {
        if (this.isAutoView) return `Spectator · ${VIEWPOINTS[this.autoView % VIEWPOINTS.length].name} (auto)`;
        return `Spectator · ${VIEWPOINTS[this.viewIdx].name}`;
      }
      case 'orbit':
        return 'Orbit cam';
      default:
        return 'Top view';
    }
  }

  private beginBlend(): void {
    // (several switches before the next update — e.g. setMode + view — keep the original start pose and mode)
    if (!this.initialized || this.blendPending) return;
    const cam = this.camera;
    this.blendOff.copy(cam.position).sub(this.lastCarPos);
    this.blendQuat.copy(cam.quaternion);
    this.blendFov = cam.fov;
    this.blendNear = cam.near;
    this.blendFrom = this.mode;
    if (this.mode === 'cockpit') {
      // leaving the car: start from just behind and above it (a cut), never fly out through the dash and body
      const hd = this.lastHeading;
      this.blendOff.set(Math.sin(hd) * 1.0, 0.45, Math.cos(hd) * 1.0);
      this.lookAtQuat(this.v1.copy(this.lastCarPos).add(this.blendOff), this.v2.copy(this.lastCarPos).setY(this.lastCarPos.y + 0.1), this.blendQuat);
      this.blendFov = 60;
      this.blendNear = NEAR.chase;
      this.blendFrom = 'chase';
      this.aimOffset(this.v1, this.blendQuat, this.lastCarPos, this.blendAim);
      this.blendPending = true;
      return;
    }
    this.aimOffset(cam.position, cam.quaternion, this.lastCarPos, this.blendAim);
    this.blendPending = true;
  }

  /** Straight blend path: bow it sideways so it passes >= ~3.5 m from the car, never over it (fast swivel). */
  private bowAway(start: THREE.Vector3, p: THREE.Vector3): void {
    const dx = this.tPos.x - start.x;
    const dz = this.tPos.z - start.z;
    const l2 = dx * dx + dz * dz;
    this.blendBow.set(0, 0, 0);
    if (l2 < 1e-6) return;
    const t = clamp(((p.x - start.x) * dx + (p.z - start.z) * dz) / l2, 0, 1);
    let nx = start.x + dx * t - p.x;
    let nz = start.z + dz * t - p.z;
    const dmin = Math.hypot(nx, nz);
    const bow = 3.5 - dmin;
    if (bow <= 0) return;
    if (dmin > 1e-3) {
      nx /= dmin;
      nz /= dmin;
    } else {
      const l = Math.sqrt(l2);
      nx = -dz / l;
      nz = dx / l;
    }
    this.blendBow.set(nx * bow, 0, nz * bow);
  }

  /** Point a pose looks at near the car (closest point of its view ray to the car), relative to the car. */
  private aimOffset(eye: THREE.Vector3, q: THREE.Quaternion, car: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const f = this.v4.set(0, 0, -1).applyQuaternion(q);
    const dx = car.x - eye.x;
    const dy = car.y - eye.y;
    const dz = car.z - eye.z;
    const t = Math.max(f.x * dx + f.y * dy + f.z * dz, 0.6);
    return out.set(eye.x + f.x * t - car.x, eye.y + f.y * t - car.y, eye.z + f.z * t - car.z);
  }

  /**
   * Mode blend between two car-framing poses: the camera swings around the car (cylindrical interpolation of its
   * car-relative offset, lifted for long moves, kept inside the fence; straight for spot-to-spot moves) while
   * looking at an aim point that slides from the old pose's to the new one's, so the car stays in frame.
   */
  private orbitBlend(p: THREE.Vector3, u: number): void {
    const cam = this.camera;
    const o0 = this.blendOff;
    const pos = cam.position;
    if (this.blendStraight) {
      pos.copy(p).add(o0).lerp(this.tPos, u).addScaledVector(this.blendBow, Math.sin(Math.PI * u));
    } else {
      const o1x = this.tPos.x - p.x;
      const o1z = this.tPos.z - p.z;
      const r = lerp(Math.hypot(o0.x, o0.z), Math.hypot(o1x, o1z), u);
      const a0 = Math.atan2(o0.x, o0.z);
      const a = a0 + wrapAngle(Math.atan2(o1x, o1z) - a0) * u;
      pos.set(p.x + r * Math.sin(a), lerp(p.y + o0.y, this.tPos.y, u), p.z + r * Math.cos(a));
    }
    pos.y += this.blendArc * Math.sin(Math.PI * u);
    if (u < 1) {
      this.col.pushOut(pos, 0.1);
      pos.y = Math.max(pos.y, this.col.groundAt(pos.x, pos.z) + 0.06);
    }
    // aim points (world) of both ends and the end pose's roll relative to looking at its aim
    const endAim = this.aimOffset(this.tPos, this.tQuat, p, this.v5).add(p);
    this.lookAtQuat(this.tPos, endAim, this.q3);
    this.q3.invert().multiply(this.tQuat);
    const aim = this.v6.copy(p).add(this.blendAim).lerp(endAim, u);
    this.lookAtQuat(pos, aim, cam.quaternion);
    cam.quaternion.multiply(this.q2.slerpQuaternions(this.blendRel, this.q3, u));
  }

  private heading(s: VehicleState): number {
    const f = this.v3.set(0, 0, -1).applyQuaternion(s.quaternion);
    if (f.x * f.x + f.z * f.z > 0.04) this.lastHeading = yawOf(f.x, f.z);
    return this.lastHeading;
  }

  private upY(s: VehicleState): number {
    return this.v3.set(0, 1, 0).applyQuaternion(s.quaternion).y;
  }

  private initMode(s: VehicleState, snap: boolean): void {
    const p = s.position;
    const heading = this.heading(s);
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.stickLook = false;
    const vh = Math.hypot(s.velocity.x, s.velocity.z);
    if (snap) this.speedSm = vh;
    switch (this.mode) {
      case 'chase':
        this.chaseYaw.reset(heading);
        this.lookYawSm.reset(heading);
        this.chaseY.reset(p.y, 0);
        this.yawRateSm = 0;
        this.vySm = 0;
        this.chaseDist.reset(this.chaseBaseDist());
        this.chaseH.reset(this.chaseBaseHeight());
        this.aheadSm = 0.2;
        this.revT = 0;
        this.revOn = false;
        this.revBlend.reset(0);
        this.v4.set(
          p.x + Math.sin(heading) * this.chaseDist.x,
          p.y + this.chaseH.x,
          p.z + Math.cos(heading) * this.chaseDist.x,
        );
        this.chaseFollow.reset(p, this.v4);
        break;
      case 'cockpit':
        this.cockLook = 0;
        this.cockInit = true;
        break;
      case 'standing': {
        if (this.isAutoView) {
          this.autoView = this.pickViewpoint(p, -1);
          this.noLosTime = 0;
          this.betterTime = 0;
          this.autoTimer = 0.3;
          this.labelDirty = true;
        }
        this.resetStandOffset();
        this.snapStandingAim(s);
        break;
      }
      case 'orbit': {
        this.orbitTX.reset(p.x);
        this.orbitTY.reset(p.y + 0.08);
        this.orbitTZ.reset(p.z);
        const cam = this.camera.position;
        const ox = cam.x - p.x;
        const oy = cam.y - (p.y + 0.08);
        const oz = cam.z - p.z;
        const r = Math.hypot(ox, oy, oz);
        // the orbit angle is relative to a lazily followed heading: a chosen view (side-on, front 3/4...) stays
        // while the car drives around
        this.orbitHeading.reset(heading);
        if (!snap && r > 0.3 && r < 4.5) {
          // continue from a nearby camera (chase / cockpit) without a jump
          this.orbitR = clamp(r, 1.0, 3.5);
          this.orbitAz = Math.atan2(ox, oz) - heading;
          this.orbitEl = clamp(Math.asin(clamp(oy / r, -1, 1)), 0.05, 1.4);
        } else {
          // a flattering front three-quarter view
          this.orbitR = 1.9;
          this.orbitAz = -2.3;
          this.orbitEl = 0.32;
        }
        this.orbitVAz = 0;
        this.orbitVEl = 0;
        const az = heading + this.orbitAz;
        this.v4.set(
          p.x + this.orbitR * Math.cos(this.orbitEl) * Math.sin(az),
          p.y + 0.08 + this.orbitR * Math.sin(this.orbitEl),
          p.z + this.orbitR * Math.cos(this.orbitEl) * Math.cos(az),
        );
        this.v2.set(p.x, p.y + 0.08, p.z);
        this.orbitFollow.reset(this.v2, this.v4);
        break;
      }
      default:
        break;
    }
  }

  private updateUserLook(dt: number): void {
    if (this.mode === 'orbit' || this.mode === 'top') {
      this.lookYaw = 0;
      this.lookPitch = 0;
      return;
    }
    const stick = lookInput.x !== 0 || lookInput.y !== 0;
    if (stick) {
      const k = damp(9, dt);
      const maxYaw = this.mode === 'standing' ? 0.6 : 2.6;
      this.lookYaw += (-lookInput.x * maxYaw - this.lookYaw) * k;
      this.lookPitch += (lookInput.y * 0.45 - this.lookPitch) * k;
      this.lookHold = 0;
      this.stickLook = true;
    } else if (this.dragging) {
      this.lookHold = 0;
    } else {
      this.lookHold += dt;
      if (this.lookHold > (this.stickLook ? 0 : 0.9)) {
        const k = damp(this.stickLook ? 7 : 2.4, dt);
        this.lookYaw -= this.lookYaw * k;
        this.lookPitch -= this.lookPitch * k;
        if (Math.abs(this.lookYaw) < 1e-3 && Math.abs(this.lookPitch) < 1e-3) this.stickLook = false;
      }
    }
  }

  // ---- chase -------------------------------------------------------------------------------------

  private chaseBaseDist(): number {
    const k = smoothstep(0.5, 14, this.speedSm);
    return (this.sub === 1 ? 2.5 + 0.9 * k : 1.3 + 0.62 * k) * this.zoomChase;
  }

  private chaseBaseHeight(): number {
    const k = smoothstep(0.5, 14, this.speedSm);
    return (this.sub === 1 ? 1.0 + 0.25 * k : 0.47 + 0.15 * k) * Math.pow(this.zoomChase, 0.85);
  }

  private updateChase(dt: number, s: VehicleState): void {
    const p = s.position;
    const v = s.velocity;
    const heading = this.heading(s);
    const upY = this.upY(s);
    const vh = Math.hypot(v.x, v.z);
    this.speedSm += (vh - this.speedSm) * damp(2.5, dt);

    // yaw target: heading blended towards the direction of travel, so slides and drifts read beautifully
    // (fades back to the heading for big slip angles: spins and reversing stay continuous at |slip| = pi)
    let desired = heading;
    if (vh > 0.8) {
      const slip = wrapAngle(yawOf(v.x, v.z) - heading);
      desired = heading + slip * 0.5 * smoothstep(1, 6, vh) * (1 - smoothstep(1.3, 2.1, Math.abs(slip)));
    }
    // reversing for more than a second: swing round to look along the direction of travel (and back once driving
    // forwards again) — otherwise the player backs blindly towards the camera
    if (s.forwardSpeed < -1.5 && !s.airborne) this.revT = Math.min(1.5, this.revT + dt);
    else if (s.forwardSpeed > 0.5) this.revT = Math.max(0, this.revT - 5 * dt);
    if (!this.revOn && this.revT > 1.0) this.revOn = true;
    else if (this.revOn && this.revT < 0.4) this.revOn = false;
    const rb = clamp(this.revBlend.update(this.revOn ? 1 : 0, dt), 0, 1);
    desired += Math.PI * rb;
    let omega = 3.0 + 0.22 * Math.min(this.speedSm, 14);
    if (s.airborne) omega *= 0.35;
    if (upY < 0.35) omega *= 0.3; // on its side / roof: hold the view steady
    // spins / donuts: hold the yaw while the car rotates in frame, re-acquire once the spin ends (this.spin).
    // Otherwise feed the yaw rate forward so normal corners lag ~20-35 deg instead of showing the car side-on.
    const spin = this.spin;
    const cy = this.chaseYaw.x;
    this.chaseYaw.update(cy + wrapAngle(desired - cy) * (1 - spin), dt, this.yawRateSm * 0.75 * (1 - spin), omega);

    const dist = this.chaseDist.update(this.chaseBaseDist(), dt);
    const h = this.chaseH.update(this.chaseBaseHeight(), dt);
    // vertical follow: filters bumps, feed-forward keeps up with jumps (as stiff in the air: a soft spring left the
    // camera high at touchdown, looking steeply down with the car at the bottom edge)
    const fy = this.chaseY.update(p.y, dt, this.vySm, 7);

    // camera on a sphere around the pivot (user look orbits it)
    const pivotY = fy + 0.16;
    const yaw = this.chaseYaw.x + this.lookYaw;
    const dirX = -Math.sin(yaw);
    const dirZ = -Math.cos(yaw);
    const r = Math.hypot(dist, h - 0.16);
    const el = clamp(Math.atan2(h - 0.16, dist) + this.lookPitch, -0.1, 1.35);
    const des = this.v4.set(p.x - dirX * r * Math.cos(el), pivotY + r * Math.sin(el), p.z - dirZ * r * Math.cos(el));
    const pivot = this.v1.set(p.x, pivotY, p.z);
    // offsets are measured from the vertically smoothed follow point, so body bounce never reaches the camera
    const base = this.v3.set(p.x, fy, p.z);
    const pos = this.chaseFollow.solve(dt, base, pivot, des, CHASE_FOLLOW, this.tPos);

    // look slightly ahead of the car along its (drift-aware) direction of travel — in turns the target swings into
    // the corner ahead of the lagging camera, so the car drifts towards the outside of the frame (a little behind
    // it when reversing)
    const ly = this.lookYawSm.x;
    this.lookYawSm.update(ly + wrapAngle(desired - ly) * (1 - spin), dt, this.yawRateSm * 0.5 * (1 - spin), 6);
    const fwdYaw = this.lookYawSm.x;
    let aheadT = s.forwardSpeed >= -0.3 ? Math.min(0.22 + 0.045 * this.speedSm, 0.8) : -Math.min(0.1 + 0.04 * this.speedSm, 0.35) * (1 - 2 * rb);
    aheadT *= 1 - spin; // spinning: look at the car itself
    this.aheadSm += (aheadT - this.aheadSm) * damp(2.5, dt);
    const tgt = this.v2.set(p.x - Math.sin(fwdYaw) * this.aheadSm, fy + 0.09, p.z - Math.cos(fwdYaw) * this.aheadSm);
    // keep the car in the frame when the smoothed height lags (landings, drops): never look down at a point more
    // than ~12 deg above the car (the car stays above the lower quarter of the screen)
    const hd = Math.max(0.3, Math.hypot(tgt.x - pos.x, tgt.z - pos.z));
    tgt.y = Math.min(tgt.y, p.y + 0.09 + hd * 0.21);
    this.lookAtQuat(pos, tgt, this.tQuat);

    // subtle bank into turns
    const bankT = clamp(this.yawRateSm * this.speedSm * 0.006, -0.045, 0.045);
    this.bank += (bankT - this.bank) * damp(3, dt);
    if (Math.abs(this.bank) > 1e-5) this.tQuat.multiply(this.q1.setFromAxisAngle(this.v3.set(0, 0, 1), this.bank));

    this.tFov = (this.sub === 1 ? 56 : 63) + 9 * smoothstep(1.5, 16, this.speedSm);
    this.tNear = NEAR.chase;
  }

  private lookAtQuat(eye: THREE.Vector3, target: THREE.Vector3, out: THREE.Quaternion): void {
    this.m4.lookAt(eye, target, _Y);
    out.setFromRotationMatrix(this.m4);
  }

  // ---- cockpit -----------------------------------------------------------------------------------

  private updateCockpit(dt: number, s: VehicleState, car: CarModel): void {
    const p = s.position;
    const q = s.quaternion;
    const eye = this.sub === 0 ? car.cockpitEye : car.hoodEye;
    this.tPos.copy(eye).applyQuaternion(q).add(p);
    const vh = Math.hypot(s.velocity.x, s.velocity.z);
    this.speedSm += (vh - this.speedSm) * damp(2.5, dt);

    // look into the turn (steer right -> look right = negative yaw)
    const lookT = clamp(-s.steer * 0.11 + this.yawRateSm * 0.05, -0.3, 0.3) * (this.sub === 0 ? 1 : 0.5);
    this.cockLook += (lookT - this.cockLook) * damp(4.5, dt);

    // neck stabilisation: yaw stays rigid (steering is direct); pitch and roll are low-passed (~3 Hz, filters the
    // suspension chatter and lawn lumpiness, keeps the slow body motion: squat, dive, lean) and partly levelled
    const heading = this.heading(s);
    const upY = this.upY(s);
    const upright = smoothstep(0.3, 0.8, upY);
    if (settings.stableCockpit) {
      const f = this.v3.set(0, 0, -1).applyQuaternion(q);
      const pitch = Math.asin(clamp(f.y, -1, 1));
      const r = this.v4.set(1, 0, 0).applyQuaternion(q);
      const roll = Math.asin(clamp(r.y / Math.max(Math.cos(pitch), 0.2), -1, 1));
      if (this.cockInit) {
        this.cockPitch.reset(pitch);
        this.cockRoll.reset(roll);
      }
      const keep = 1 - (this.sub === 0 ? 0.45 : 0.3) * upright;
      const pf = this.cockPitch.update(pitch, dt) * keep;
      const rf = this.cockRoll.update(roll, dt) * keep;
      this.e1.set(pf, heading, rf, 'YXZ');
      this.q2.setFromEuler(this.e1);
      // tumbling (on its side / roof): the angle decomposition breaks down, hand over to the rigid view
      const b = smoothstep(0.35, 0.6, upY);
      if (b < 1) this.tQuat.copy(q).slerp(this.q2, b);
      else this.tQuat.copy(this.q2);
    } else {
      this.q2.setFromAxisAngle(_Y, heading);
      this.tQuat.copy(q).slerp(this.q2, (this.sub === 0 ? 0.22 : 0.06) * upright);
    }
    this.cockInit = false;
    this.e1.set(this.lookPitch * 0.7, this.cockLook + this.lookYaw, 0, 'YXZ');
    this.tQuat.multiply(this.q1.setFromEuler(this.e1));

    // driver view: a natural lens (wider showed the cab frame and both front tyres all the time, the garden a strip)
    const k = smoothstep(2, 16, this.speedSm);
    this.tFov = this.sub === 0 ? 64 + 6 * k : 68 + 6 * k;
    this.tNear = NEAR.cockpit;
  }

  // ---- standing (spectator) ----------------------------------------------------------------------

  private standingIndex(): number {
    return this.isAutoView ? this.autoView % VIEWPOINTS.length : this.viewIdx;
  }

  /** Viewpoint closest to `p` with line of sight (penalised otherwise). `exclude` < 0 = none. */
  private pickViewpoint(p: THREE.Vector3, exclude: number): number {
    let best = 0;
    let bestScore = Infinity;
    for (let i = 0; i < VIEWPOINTS.length; i++) {
      if (i === exclude) continue;
      const sc = this.viewScore(i, p);
      if (sc < bestScore) {
        bestScore = sc;
        best = i;
      }
    }
    return best;
  }

  private viewScore(i: number, p: THREE.Vector3): number {
    const vp = VIEWPOINTS[i];
    const ey = this.col.groundAt(vp.x, vp.z) + vp.eye;
    const d = Math.hypot(vp.x - p.x, vp.z - p.z);
    const los = !this.col.blocked(vp.x, ey, vp.z, p.x, p.y + 0.08, p.z);
    return d * (los ? 1 : 3.5);
  }

  private updateAutoView(dt: number, s: VehicleState): void {
    this.autoTimer -= dt;
    if (this.autoTimer > 0) return;
    const step = 0.125;
    this.autoTimer = step;
    const p = s.position;
    const cur = this.autoView % VIEWPOINTS.length;
    const vp = VIEWPOINTS[cur];
    const curLos = !this.col.blocked(vp.x, this.col.groundAt(vp.x, vp.z) + vp.eye, vp.z, p.x, p.y + 0.08, p.z);
    const curScore = this.viewScore(cur, p);
    const best = this.pickViewpoint(p, cur);
    const bestScore = this.viewScore(best, p);
    this.noLosTime = curLos ? 0 : this.noLosTime + step;
    this.betterTime = bestScore < curScore * 0.6 ? this.betterTime + step : 0;
    if ((this.noLosTime >= AUTO_CUT_NO_LOS && bestScore < curScore) || this.betterTime >= 1.5) {
      // TV-style cut to the better spectator position
      this.autoView = best;
      this.noLosTime = 0;
      this.betterTime = 0;
      this.labelDirty = true;
      this.resetStandOffset();
      this.snapStandingAim(s);
    }
  }

  /** Point the spectator straight at the car (new viewpoint / cut). */
  private snapStandingAim(s: VehicleState): void {
    const vp = VIEWPOINTS[this.standingIndex()];
    const ey = this.col.groundAt(vp.x, vp.z) + vp.eye;
    const p = s.position;
    const dx = p.x - vp.x;
    const dy = p.y + 0.05 - ey;
    const dz = p.z - vp.z;
    const hd = Math.hypot(dx, dz);
    this.standYaw.reset(yawOf(dx, dz));
    this.standPitch.reset(Math.atan2(dy, hd));
    this.standFov.reset(this.standingFov(Math.hypot(hd, dy)));
  }

  private standingFov(dist: number): number {
    // visible height at the car's distance grows slowly with distance: the car stays readable without
    // feeling like a telephoto lens
    const frame = (2.1 + 0.085 * dist) * this.zoomStanding;
    return clamp((2 * Math.atan(frame / 2 / Math.max(dist, 0.5))) / DEG, 9, 60);
  }

  private resetStandOffset(): void {
    this.standOff.set(0, 0, 0);
    this.standOffT.set(0, 0, 0);
    this.standOffX.reset(0);
    this.standOffZ.reset(0);
    this.standCheck = 0;
    this.standClear = 0;
  }

  /**
   * true if a trunk, bush, rock or the shed hides (or nearly hides) the car from an eye at (x, y, z) — now or where it
   * will be in standTune.lookahead s (`ahead`) — or a nearer trunk stands in the middle third of the frame (`halfFov`, rad:
   * at a telephoto FOV a trunk next to the line of sight is a pillar through the middle of the picture)
   */
  private standBlocked(x: number, y: number, z: number, p: THREE.Vector3, ahead: THREE.Vector3 | null = null, halfFov = 0): boolean {
    if (this.col.blocked(x, y, z, p.x, p.y + 0.08, p.z, 0.12)) return true;
    if (ahead && this.col.blocked(x, y, z, ahead.x, ahead.y + 0.08, ahead.z, 0.12)) return true;
    return halfFov > 0 && this.col.trunkInView(x, y, z, p.x, p.y + 0.08, p.z, halfFov / 3);
  }

  /**
   * Spectator sidestep: when the car is hidden from the viewpoint (or about to be, or a trunk splits the frame), step
   * sideways (up to ~2.4 m, keeping the side already chosen) to a spot with a clear view; walk back once the viewpoint
   * itself is clear again for a moment.
   */
  private updateStandOffset(dt: number, vx: number, vy: number, vz: number, s: VehicleState): void {
    this.standCheck -= dt;
    if (this.standCheck <= 0) {
      const tune = this.standTune;
      this.standCheck = tune.check;
      const p = s.position;
      const ahead = tune.lookahead > 0 ? this.v6.copy(s.velocity).multiplyScalar(tune.lookahead).add(p) : null;
      const halfFov = tune.inView ? (this.standFov.x * DEG) / 2 : 0;
      const T = this.standOffT;
      const baseClear = !this.standBlocked(vx, vy, vz, p, ahead, halfFov);
      if (baseClear) {
        this.standClear += tune.check;
        if (this.standClear > 1.0) T.set(0, 0, 0);
      } else {
        this.standClear = 0;
        if (T.lengthSq() < 1e-6 || this.standBlocked(vx + T.x, vy, vz + T.z, p, ahead, halfFov)) {
          // perpendicular to the line of sight
          const dx = p.x - vx;
          const dz = p.z - vz;
          const l = Math.hypot(dx, dz) || 1;
          const px = -dz / l;
          const pz = dx / l;
          let found = false;
          for (let k = 1; k <= tune.steps && !found; k++) {
            for (let side = 0; side < 2; side++) {
              const sg = side === 0 ? this.standSide : -this.standSide;
              const c = this.v5.set(vx + px * 0.6 * k * sg, vy, vz + pz * 0.6 * k * sg);
              this.col.pushOut(c, 0.3);
              if (!this.standBlocked(c.x, vy, c.z, p, ahead, halfFov)) {
                T.set(c.x - vx, 0, c.z - vz);
                this.standSide = sg;
                found = true;
                break;
              }
            }
          }
        }
      }
    }
    this.standOff.set(this.standOffX.update(this.standOffT.x, dt), 0, this.standOffZ.update(this.standOffT.z, dt));
  }

  private updateStanding(dt: number, s: VehicleState): void {
    if (this.isAutoView) this.updateAutoView(dt, s);
    const vp = VIEWPOINTS[this.standingIndex()];
    const t = this.time;
    const eye0 = this.col.groundAt(vp.x, vp.z) + vp.eye;
    this.updateStandOffset(dt, vp.x, eye0, vp.z, s);
    // a real person: breathing, a little sway
    const ox = vp.x + this.standOff.x;
    const oz = vp.z + this.standOff.z;
    const ex = ox + 0.012 * noise2(t * 0.35, 1.7);
    const ez = oz + 0.012 * noise2(t * 0.31, 5.3);
    const ey = this.col.groundAt(ox, oz) + vp.eye + 0.006 * Math.sin(t * 1.35);
    this.tPos.set(ex, ey, ez);

    const p = s.position;
    const v = s.velocity;
    // aim slightly ahead of the car (people anticipate)
    const ax = p.x + v.x * 0.16;
    const ay = p.y + 0.05 + this.vySm * 0.05;
    const az = p.z + v.z * 0.16;
    const dx = ax - ex;
    const dy = ay - ey;
    const dz = az - ez;
    const hd = Math.max(Math.hypot(dx, dz), 0.05);
    // angular velocity of the aim point (feed-forward: a person tracks a moving car smoothly, with a little lag)
    const h2 = hd * hd;
    const yawRate = (dz * v.x - dx * v.z) / h2;
    const hdRate = (dx * v.x + dz * v.z) / hd;
    const pitchRate = (this.vySm * hd - dy * hdRate) / (h2 + dy * dy);
    const yaw = this.standYaw.update(yawOf(dx, dz), dt, yawRate * 0.8);
    const pitch = this.standPitch.update(Math.atan2(dy, hd), dt, pitchRate * 0.8);
    const jitter = 0.0018;
    this.e1.set(
      pitch + this.lookPitch + jitter * noise2(t * 0.9, 9.1),
      yaw + this.lookYaw + jitter * noise2(t * 0.8, 3.3),
      0.004 * noise2(t * 0.25, 6.6),
      'YXZ',
    );
    this.tQuat.setFromEuler(this.e1);
    this.tFov = this.standFov.update(this.standingFov(Math.hypot(hd, dy)), dt);
    this.tNear = NEAR.standing;
  }

  // ---- orbit -------------------------------------------------------------------------------------

  private updateOrbit(dt: number, s: VehicleState): void {
    const p = s.position;
    const v = s.velocity;
    // right stick: rate control
    this.orbitAz -= lookInput.x * 2.4 * dt;
    this.orbitEl += lookInput.y * 1.5 * dt;
    if (!this.dragging) {
      this.orbitAz += this.orbitVAz * dt;
      this.orbitEl += this.orbitVEl * dt;
      const k = Math.exp(-4 * dt);
      this.orbitVAz *= k;
      this.orbitVEl *= k;
    }
    this.orbitEl = clamp(this.orbitEl, -0.05, 1.45);
    if (this.orbitAz > Math.PI * 4 || this.orbitAz < -Math.PI * 4) this.orbitAz = wrapAngle(this.orbitAz);
    // lazily follow the car's heading, with yaw-rate feed-forward so the lag stays well below pi in tight turns
    // (past pi the spring flips direction and the view swings chaotically); held while the car tumbles or spins
    const heading = this.heading(s);
    const follow = (this.upY(s) > 0.3 ? 1 : 0) * (1 - this.spin);
    const oh = this.orbitHeading.x;
    this.orbitHeading.update(oh + wrapAngle(heading - oh) * follow, dt, this.yawRateSm * 0.8 * follow, 1.6);
    const tx = this.orbitTX.update(p.x, dt, v.x);
    const ty = this.orbitTY.update(p.y + 0.08, dt, this.vySm);
    const tz = this.orbitTZ.update(p.z, dt, v.z);
    const r = this.orbitR;
    const ce = Math.cos(this.orbitEl);
    const az = this.orbitHeading.x + this.orbitAz;
    const base = this.v2.set(tx, ty, tz);
    const des = this.v4.set(tx + r * ce * Math.sin(az), ty + r * Math.sin(this.orbitEl), tz + r * ce * Math.cos(az));
    const pos = this.orbitFollow.solve(dt, base, base, des, ORBIT_FOLLOW, this.tPos);
    this.lookAtQuat(pos, base, this.tQuat);
    this.tFov = 55;
    this.tNear = NEAR.orbit;
  }

  // ---- top (debug) -------------------------------------------------------------------------------

  private updateTop(s: VehicleState): void {
    const p = s.position;
    this.tPos.set(p.x, p.y + 6, p.z + 0.01);
    this.lookAtQuat(this.tPos, p, this.tQuat);
    this.tFov = 60;
    this.tNear = NEAR.top;
  }

  // ---- pointer (mouse / touch) -------------------------------------------------------------------

  private installPointer(): void {
    const el = this.dom;
    el.style.touchAction = 'none';
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2) return;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.dragging = true;
      this.orbitVAz = 0;
      this.orbitVEl = 0;
      if (this.pointers.size === 2) this.pinchDist = this.pinchSpan();
      this.lastMoveT = e.timeStamp;
    });
    el.addEventListener('pointermove', (e) => {
      const prev = this.pointers.get(e.pointerId);
      if (!prev) return;
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      prev.x = e.clientX;
      prev.y = e.clientY;
      if (this.pointers.size >= 2) {
        const span = this.pinchSpan();
        if (this.pinchDist > 0 && span > 0) this.zoom(this.pinchDist / span);
        this.pinchDist = span;
        return;
      }
      this.drag(dx, dy, e.timeStamp);
    });
    const end = (e: PointerEvent): void => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinchDist = 0;
      if (this.pointers.size === 0) {
        this.dragging = false;
        if (e.timeStamp - this.lastMoveT > 80) {
          this.orbitVAz = 0;
          this.orbitVEl = 0;
        }
      }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        this.zoom(Math.exp(clamp(dy, -200, 200) * 0.0012));
      },
      { passive: false },
    );
  }

  private pinchSpan(): number {
    let ax = 0, ay = 0, bx = 0, by = 0, n = 0;
    for (const p of this.pointers.values()) {
      if (n === 0) {
        ax = p.x;
        ay = p.y;
      } else if (n === 1) {
        bx = p.x;
        by = p.y;
      }
      n++;
    }
    return n >= 2 ? Math.hypot(bx - ax, by - ay) : 0;
  }

  private drag(dx: number, dy: number, t: number): void {
    const h = Math.max(200, this.dom.clientHeight || 720);
    const sx = dx / h;
    const sy = dy / h;
    const mt = Math.max(1, t - this.lastMoveT) / 1000;
    this.lastMoveT = t;
    if (this.mode === 'orbit') {
      const dAz = -sx * 3.2;
      const dEl = sy * 2.4;
      this.orbitAz += dAz;
      this.orbitEl = clamp(this.orbitEl + dEl, -0.05, 1.45);
      this.orbitVAz = clamp(dAz / mt, -6, 6) * 0.6;
      this.orbitVEl = clamp(dEl / mt, -4, 4) * 0.6;
      return;
    }
    if (this.mode === 'top') return;
    const gain = this.mode === 'standing' ? 0.9 : 2.6;
    this.lookYaw = clamp(this.lookYaw - sx * gain, -Math.PI, Math.PI);
    this.lookPitch = clamp(this.lookPitch - sy * 1.6, -0.5, 0.9);
    this.lookHold = 0;
    this.stickLook = false;
  }

  private zoom(f: number): void {
    switch (this.mode) {
      case 'orbit':
        this.orbitR = clamp(this.orbitR * f, 0.6, 8);
        break;
      case 'chase':
        this.zoomChase = clamp(this.zoomChase * f, 0.7, 2.3);
        break;
      case 'standing':
        this.zoomStanding = clamp(this.zoomStanding * f, 0.35, 2.5);
        break;
      default:
        break;
    }
  }
}
