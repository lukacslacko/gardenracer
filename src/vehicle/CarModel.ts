// Visual RC car driven by VehicleState: a procedurally built 1:8 electric 4WD truggy (original design) with a
// kinematic suspension rig (A-arms, camber links, coil-over shocks whose springs visibly compress, steering
// knuckles + tie rods, CVDs), knobby tyres, clear-coated lexan body with a painted livery, tinted glass, wing,
// electronics (battery, ESC with spinning fan, motor, radio box), LED lights, secondary motion (body wobble on its
// posts, whipping antenna) and gradual dirt / mud build-up.
//
// Rendering: every part is merged by material into a handful of SkinnedMeshes sharing ONE skeleton whose bones
// carry the moving parts (identity inverse-bind matrices: part geometry is authored in its bone frame). ~6 draw
// calls for the whole car (+ shadow passes). Owner: car-model.
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { clamp, damp } from '../core/math';
import type { VehicleState } from '../core/types';
import { makeCarMaterials, makeDirtUniforms, makeGhostMaterial, type CarMaterials, type DirtUniforms } from './modelMaterials';
import { buildCarParts, type CarParts } from './modelParts';
import { CarRig, SPUR, PINION } from './modelRig';
import { SpringSet } from './modelSpring';
import { makeDirtNoise, paintAtlas, paintLivery, paintTyreSidewall } from './modelTextures';
import type { VehicleSpec } from './VehicleSpec';

export interface CarModelOptions {
  /** translucent replay ghost: no lights, no shadows */
  ghost?: boolean;
  /** quality preset (spot shadow map size, texture resolution). Defaults to 'high'-like settings. */
  quality?: QualitySettings;
}

/** Built once per spec and shared by every CarModel instance (player car + ghost). */
interface SharedGeometry {
  parts: CarParts;
  uber: THREE.BufferGeometry;
  tyre: THREE.BufferGeometry;
  shell: THREE.BufferGeometry;
  glass: THREE.BufferGeometry;
  led: THREE.BufferGeometry;
}

const geometryCache = new WeakMap<VehicleSpec, SharedGeometry>();
let sharedTextures: { atlas: THREE.Texture; livery: THREE.Texture; pbr: THREE.Texture; sidewall: THREE.Texture; noise: THREE.Texture } | null = null;

function getTextures(quality?: QualitySettings) {
  if (!sharedTextures) {
    const liverySize = quality && quality.level === 'low' ? 1024 : 2048;
    const liv = paintLivery(liverySize);
    sharedTextures = { atlas: paintAtlas(1024), livery: liv.map, pbr: liv.pbr, sidewall: paintTyreSidewall(), noise: makeDirtNoise(256) };
  }
  return sharedTextures;
}

/**
 * Headlights: the two LED pods drive two SpotLights with different jobs. A light 9 cm above the ground lights the
 * ground with E = I h / r^3, so one symmetric cone either burns out the first metre or never reaches the garden. So:
 *  - [1] "beam": narrow, aimed slightly UP, casts the shadow: its lower edge meets the ground ~1 m out and it lights
 *        tree trunks / fence / bushes far ahead (what the cockpit camera needs at night);
 *  - [0] "flood": wide, dim, aimed down: the pool of light right in front of the car.
 * Intensities in candela, angles in rad, aim = elevation of the cone axis (rad, + up). Tunable at integration.
 */
export const HEADLIGHT = {
  beam: { cd: 40, angle: 0.22, penumbra: 0.7, aim: 0.06, distance: 24 },
  flood: { cd: 1.3, angle: 0.85, penumbra: 1.0, aim: -0.2, distance: 6 },
  /** LED lens emissive level (bloom) */
  lens: 14,
};
/** tail/brake glow point light (candela) at level 1 (tail ~0.1, brake ~0.4) */
const TAIL_CD = 0.05;
const IDENTITY = new THREE.Matrix4();
const G_UP = 9.81;
/** sim substep */
const SIM_DT = 1 / 240;

export class CarModel {
  readonly root = new THREE.Group();
  /**
   * cockpit ("sitting in the car") eye position in chassis-local coordinates: a scale driver's eyes inside the cab,
   * ~5 cm behind the steering wheel, 3 cm under the roof; the A-pillars, roof and dash frame the view (works with a
   * near plane down to 0.01 and a vertical FOV up to ~80 deg). Set from the built geometry.
   */
  readonly cockpitEye = new THREE.Vector3(0, 0.094, -0.004);
  /** bumper camera position in chassis-local coordinates (just above the front bumper, ahead of the nose) */
  readonly hoodEye = new THREE.Vector3(0, 0.0065, -0.268);
  headlightsOn = false;

  /** current dirt state 0..1 (read-only for HUD/debug; use setDirt()/clean() to change) */
  readonly dirt = { chassis: 0, body: 0, tyre: 0, wet: 0, mud: 0 };

  private readonly ghost: boolean;
  private readonly chassis = new THREE.Group();
  private readonly rig: CarRig;
  private readonly springs: SpringSet;
  private readonly meshes: THREE.SkinnedMesh[] = [];
  private readonly mats: CarMaterials | null = null;
  private readonly dirtU: DirtUniforms | null = null;
  private readonly headSpots: THREE.SpotLight[] = [];
  private readonly tailGlow: THREE.PointLight | null = null;
  private headLevel = 0;
  private brakeLevel = 0;
  private reverseLevel = 0;
  private tailLevel = 0;
  private time = 0;

  // secondary motion state
  private hasPrev = false;
  private readonly prevPos = new THREE.Vector3();
  private readonly prevVel = new THREE.Vector3();
  private readonly prevAngVel = new THREE.Vector3();
  /** filtered specific force in the chassis frame (m/s^2, gravity included: rest = (0, 9.81, 0)) */
  private readonly felt = new THREE.Vector3(0, G_UP, 0);
  /** filtered angular acceleration in the chassis frame */
  private readonly angAcc = new THREE.Vector3();
  private roll = 0;
  private rollV = 0;
  private pitch = 0;
  private pitchV = 0;
  private heave = 0;
  private heaveV = 0;
  private antX = 0;
  private antXV = 0;
  private antZ = 0;
  private antZV = 0;
  private fan = 0;
  private spur = 0;
  private simAcc = 0;
  /** wall-clock of the last light update (light fades keep running while the game is paused: dt = 0) */
  private lightClock = -1;
  /** wall-clock of the last update() call (ghost: self-animate only while nobody drives it) */
  private updateClock = -1e9;
  // ghost self-animation (wheels roll / steer from the replayed root motion when update() is never called)
  private ghostClock = -1;
  private readonly ghostPos = new THREE.Vector3();
  private readonly ghostFwd = new THREE.Vector3();
  private ghostSpin = 0;
  private ghostSteer = 0;

  constructor(private readonly spec: VehicleSpec, opts: CarModelOptions = {}) {
    this.ghost = !!opts.ghost;
    this.root.name = this.ghost ? 'car-ghost' : 'car';
    this.chassis.name = 'car-chassis';
    this.root.add(this.chassis);
    this.rig = new CarRig(spec, this.chassis);
    let shared = geometryCache.get(spec);
    if (!shared) {
      const parts = buildCarParts(this.rig);
      shared = {
        parts,
        uber: parts.uber.build(true),
        tyre: parts.tyre.build(false),
        shell: parts.shell.build(false),
        glass: parts.glass.build(false),
        led: parts.led.build(true, true),
      };
      geometryCache.set(spec, shared);
    }
    this.cockpitEye.copy(shared.parts.cockpitEye);
    this.hoodEye.copy(shared.parts.hoodEye);
    this.springs = new SpringSet(this.rig);

    const skeleton = new THREE.Skeleton(this.rig.bones, this.rig.bones.map(() => new THREE.Matrix4()));
    const sphere = new THREE.Sphere(new THREE.Vector3(0, 0.03, 0), 0.4);
    const add = (geo: THREE.BufferGeometry, mat: THREE.Material, cast: boolean, receive: boolean, name: string, order = 0) => {
      const m = new THREE.SkinnedMesh(geo, mat);
      m.name = name;
      m.bind(skeleton, IDENTITY);
      m.boundingSphere = sphere.clone();
      m.castShadow = cast && !this.ghost;
      m.receiveShadow = receive && !this.ghost;
      m.renderOrder = order;
      this.chassis.add(m);
      this.meshes.push(m);
      return m;
    };

    if (this.ghost) {
      const gm = makeGhostMaterial(1);
      const { time, gain } = gm.userData as { time: { value: number }; gain: { value: number } };
      const gp = makeGhostMaterial(0.55, time, gain);
      add(shared.uber, gp, false, false, 'ghost-parts', 2);
      add(shared.tyre, gp, false, false, 'ghost-tyres', 2);
      add(this.springs.geometry, gp, false, false, 'ghost-springs', 2);
      const sh = add(shared.shell, gm, false, false, 'ghost-shell', 2);
      sh.onBeforeRender = (renderer) => {
        const now = performance.now();
        time.value = now / 1000;
        // additive light: keep the hologram equally readable under the bright-day and the night exposure
        gain.value = Math.pow(Math.max(renderer.toneMappingExposure, 0.25), -0.75);
        // Game only places the ghost's root: roll and steer its wheels from that motion (shows up next frame)
        if (now - this.updateClock > 250) this.animateGhost(now);
      };
    } else {
      const tex = getTextures(opts.quality);
      this.dirtU = makeDirtUniforms(tex.noise);
      this.mats = makeCarMaterials(this.dirtU, tex);
      const sb = this.mats.spinBones.value;
      sb.set(this.rig.corners[0].bSpin, this.rig.corners[1].bSpin, this.rig.corners[2].bSpin, this.rig.corners[3].bSpin);
      add(shared.uber, this.mats.uber, true, true, 'car-parts');
      add(shared.tyre, this.mats.tyre, true, true, 'car-tyres');
      add(this.springs.geometry, this.mats.spring, true, true, 'car-springs');
      add(shared.shell, this.mats.shell, true, true, 'car-shell');
      add(shared.glass, this.mats.glass, false, false, 'car-glass', 1);
      add(shared.led, this.mats.led, false, false, 'car-leds');

      // lights: created once, only intensities animate afterwards (see ARCHITECTURE.md)
      const spotShadow = opts.quality ? opts.quality.spotShadowMapSize : 1024;
      shared.parts.headlights.forEach((p, i) => {
        const h = i === 1 ? HEADLIGHT.beam : HEADLIGHT.flood;
        const s = new THREE.SpotLight(0xfff1de, 0, h.distance, h.angle, h.penumbra, 2);
        s.name = `car-headlight-${i === 1 ? 'beam' : 'flood'}`;
        s.position.copy(p);
        const t = new THREE.Object3D();
        t.position.set(p.x, p.y + Math.tan(h.aim) * 4, p.z - 4.0);
        this.root.add(t);
        s.target = t;
        if (i === 1 && spotShadow > 0) {
          s.castShadow = true;
          s.shadow.mapSize.set(spotShadow, spotShadow);
          s.shadow.camera.near = 0.04;
          s.shadow.camera.far = 16;
          s.shadow.bias = -0.00015;
          s.shadow.normalBias = 0.012;
          s.shadow.autoUpdate = false;
        }
        this.root.add(s);
        this.headSpots.push(s);
      });
      const pl = new THREE.PointLight(0xff2412, 0, 0.42, 2);
      pl.name = 'car-tailglow';
      pl.position.copy(shared.parts.tailLight);
      this.root.add(pl);
      this.tailGlow = pl;

      // shadow LOD: only the major parts go into shadow maps (screws, gear teeth, tread knobs... are skipped via the
      // draw range), and nothing at all into our own headlight's map (the whole car sits behind that light)
      const own = this.headSpots[1]?.castShadow ? this.headSpots[1].shadow.camera : null;
      for (const m of this.meshes) {
        if (!m.castShadow) continue;
        const major = (m.geometry.userData.shadowCount as number | undefined) ?? Infinity;
        m.onBeforeShadow = (_r, _o, _c, shadowCamera, geometry) => {
          geometry.drawRange.count = shadowCamera === own ? 0 : major;
        };
        m.onAfterShadow = (_r, _o, _c, _s, geometry) => {
          geometry.drawRange.count = Infinity;
        };
      }

      bus.on('carReset', () => {
        this.hasPrev = false;
      });
      // "restore the garden" is a fresh start: the car comes back washed too
      bus.on('groundReset', () => this.clean());
    }
    this.rig.poseRest();
    this.springs.update();
    this.updateLevels();
  }

  setHeadlights(on: boolean): void {
    this.headlightsOn = on;
  }

  /** All real light objects of the car (Game toggles their visibility via `lightsActive`, see ARCHITECTURE.md). */
  get lights(): THREE.Light[] {
    const out: THREE.Light[] = [...this.headSpots];
    if (this.tailGlow) out.push(this.tailGlow);
    return out;
  }

  /** True while any car light is (fading) on — Game hides the light objects otherwise to save GPU time. */
  get lightsActive(): boolean {
    return this.headlightsOn || this.headLevel > 0.002 || this.tailLevel > 0.002;
  }

  /** Wash the car (removes all dust and mud). */
  clean(): void {
    this.dirt.chassis = this.dirt.body = this.dirt.tyre = this.dirt.wet = this.dirt.mud = 0;
    this.updateLevels();
  }

  /** Directly set dirt levels 0..1 (tests / persistence). */
  setDirt(chassis: number, body = chassis, tyre = chassis, wet = 0, mud = 0): void {
    const d = this.dirt;
    d.chassis = clamp(chassis, 0, 1);
    d.body = clamp(body, 0, 1);
    d.tyre = clamp(tyre, 0, 1);
    d.wet = clamp(wet, 0, 1);
    d.mud = clamp(mud, 0, 1);
    this.updateLevels();
  }

  /** Update from a render-interpolated state. */
  update(dt: number, state: VehicleState, night: number): void {
    this.root.position.copy(state.position);
    this.root.quaternion.copy(state.quaternion);
    this.time += dt;
    const now = performance.now();
    this.updateClock = now;
    const rig = this.rig;
    const sus = this.spec.suspension;

    // --- suspension, steering, wheel spin
    let steerSum = 0, steerN = 0;
    for (let i = 0; i < 4; i++) {
      const ws = state.wheels[i];
      const c = rig.corners[i];
      const comp = ws.compression >= 0 ? Math.min(ws.compression, sus.travel) : 0; // NaN-safe
      const steer = Number.isFinite(ws.steer) ? ws.steer : 0;
      rig.poseCorner(c, comp, steer, Number.isFinite(ws.spin) ? ws.spin % 6283.185307179586 : 0);
      if (c.front) {
        steerSum += steer;
        steerN++;
      }
    }
    rig.poseRack(steerN ? steerSum / steerN : 0);
    this.springs.update();

    // --- secondary motion (body on its posts, antenna whip), driven by the chassis' felt acceleration
    if (dt > 0) this.simulate(dt, state);
    rig.poseBody(this.roll, this.pitch, this.heave);
    rig.poseAntenna(this.antX, this.antZ);
    const motorRad = (Math.abs(state.motorRpm) * Math.PI * 2) / 60;
    this.fan += dt * (70 + 160 * Math.abs(state.throttle) + 0.002 * motorRad);
    this.spur += dt * motorRad * (PINION.r / SPUR.r) * Math.sign(state.forwardSpeed || 1);
    if (this.fan > 1e4) this.fan -= Math.PI * 2 * 1000;
    if (Math.abs(this.spur) > 1e4) this.spur %= Math.PI * 2;
    rig.poseSpin(this.fan, this.spur);

    if (this.ghost) return;

    // --- lights (faded on the wall clock as well: Game passes dt = 0 while paused, and the headlight toggle or a
    // day/night switch must still show)
    const wall = this.lightClock < 0 ? 0 : Math.min(Math.max((now - this.lightClock) / 1000, 0), 0.1);
    this.lightClock = now;
    const ldt = Math.max(dt, wall);
    const k = damp(this.headlightsOn ? 7 : 10, ldt);
    this.headLevel += ((this.headlightsOn ? 1 : 0) - this.headLevel) * k;
    this.brakeLevel += ((state.braking ? 1 : 0) - this.brakeLevel) * damp(state.braking ? 30 : 9, ldt);
    this.reverseLevel += ((state.reversing ? 1 : 0) - this.reverseLevel) * damp(18, ldt);
    const tailOn = this.headlightsOn || night > 0.35 ? 1 : 0;
    this.tailLevel += (tailOn - this.tailLevel) * damp(6, ldt);
    const head = this.headLevel * this.headLevel * (3 - 2 * this.headLevel);
    const hs = this.headSpots;
    if (hs.length === 2) {
      hs[0].intensity = HEADLIGHT.flood.cd * head;
      hs[1].intensity = HEADLIGHT.beam.cd * head;
      if (hs[1].castShadow) hs[1].shadow.autoUpdate = head > 0.01;
    }
    // the glow on the ground only reads in the dark (in daylight it would just tint the rear parts red)
    const n = clamp((night - 0.08) / 0.55, 0, 1);
    const dark = n * n * (3 - 2 * n);
    if (this.tailGlow) this.tailGlow.intensity = TAIL_CD * dark * (this.tailLevel * 0.1 + this.brakeLevel * 0.4 + this.reverseLevel * 0.12);
    const lv = this.mats!.ledLevels.value;
    lv.x = head * HEADLIGHT.lens;
    lv.y = this.tailLevel * 1.8 + this.brakeLevel * 5;
    lv.z = this.reverseLevel * 7;
    lv.w = 1.2 + 0.8 * Math.max(0, Math.sin(this.time * 3.2));
    this.mats!.ledLevels2.value.x = 0.25 + head * 0.9;
    const tb = this.mats!.tyreBlur.value;
    const w = state.wheels;
    tb.set(tyreBlur(w[0].omega), tyreBlur(w[1].omega), tyreBlur(w[2].omega), tyreBlur(w[3].omega));

    // --- dirt build-up from what the tyres are doing
    if (dt > 0) this.accumulateDirt(dt, state);
  }

  private simulate(dt: number, s: VehicleState): void {
    const q = s.quaternion;
    if (!this.hasPrev || this.prevPos.distanceToSquared(s.position) > 1) {
      this.prevPos.copy(s.position);
      this.prevVel.copy(s.velocity);
      this.prevAngVel.copy(s.angularVelocity);
      this.felt.set(0, G_UP, 0);
      this.angAcc.set(0, 0, 0);
      this.hasPrev = true;
      return;
    }
    // specific force (what an accelerometer on the chassis reads), in the chassis frame
    const inv = _qi.copy(q).invert();
    _a.subVectors(s.velocity, this.prevVel).multiplyScalar(1 / dt);
    _a.y += G_UP;
    _a.applyQuaternion(inv);
    _a.clampScalar(-60, 60);
    this.felt.lerp(_a, damp(30, dt));
    _w.subVectors(s.angularVelocity, this.prevAngVel).multiplyScalar(1 / dt).applyQuaternion(inv);
    _w.clampScalar(-200, 200);
    this.angAcc.lerp(_w, damp(30, dt));
    this.prevVel.copy(s.velocity);
    this.prevAngVel.copy(s.angularVelocity);
    this.prevPos.copy(s.position);

    const fx = this.felt.x, fy = this.felt.y - G_UP, fz = this.felt.z;
    const v = s.forwardSpeed;
    this.simAcc = Math.min(this.simAcc + dt, 0.1);
    // body on posts: ~7 Hz, light damping; antenna: ~3.2 Hz, very light damping
    const wb = 2 * Math.PI * 7, zb = 0.22;
    const wa = 2 * Math.PI * 3.2, za = 0.07;
    while (this.simAcc >= SIM_DT) {
      this.simAcc -= SIM_DT;
      const h = SIM_DT;
      this.rollV += (-wb * wb * this.roll - 2 * zb * wb * this.rollV + 5.0 * fx - 0.25 * this.angAcc.z) * h;
      this.roll += this.rollV * h;
      this.pitchV += (-wb * wb * this.pitch - 2 * zb * wb * this.pitchV - 4.0 * fz - 0.25 * this.angAcc.x) * h;
      this.pitch += this.pitchV * h;
      this.heaveV += (-wb * wb * this.heave - 2 * zb * wb * this.heaveV - 0.55 * fy) * h;
      this.heave += this.heaveV * h;
      const drag = 0.0016 * v * Math.abs(v);
      this.antXV += (-wa * wa * (this.antX - drag) - 2 * za * wa * this.antXV - 4.6 * fz - 0.9 * this.angAcc.x) * h;
      this.antX += this.antXV * h;
      this.antZV += (-wa * wa * this.antZ - 2 * za * wa * this.antZV + 4.6 * fx - 0.9 * this.angAcc.z) * h;
      this.antZ += this.antZV * h;
    }
    this.roll = clamp(this.roll, -0.06, 0.06);
    this.pitch = clamp(this.pitch, -0.045, 0.045);
    this.heave = clamp(this.heave, -0.007, 0.005);
    this.antX = clamp(this.antX, -1.0, 1.0);
    this.antZ = clamp(this.antZ, -1.0, 1.0);
    // a single non-finite state sample (physics blow-up, bad teleport) must not latch the body/antenna at NaN
    if (!Number.isFinite(this.roll + this.rollV + this.pitch + this.pitchV + this.heave + this.heaveV + this.antX + this.antXV + this.antZ + this.antZV)) {
      this.resetMotion();
    }
  }

  private resetMotion(): void {
    this.roll = this.rollV = this.pitch = this.pitchV = this.heave = this.heaveV = 0;
    this.antX = this.antXV = this.antZ = this.antZV = 0;
    this.simAcc = 0;
    this.hasPrev = false;
  }

  /**
   * Ghost replay: Game only sets the ghost root's pose, so derive wheel roll and steering from that motion (forward
   * speed -> spin, yaw rate / speed -> steer angle) and pose the rig at static ride height. Runs from the ghost's
   * onBeforeRender, i.e. only while the ghost is actually drawn; the bones pick it up on the next frame.
   */
  private animateGhost(now: number): void {
    const root = this.root;
    _fw.set(0, 0, -1).applyQuaternion(root.quaternion);
    const dt = this.ghostClock < 0 ? 0 : (now - this.ghostClock) / 1000;
    if (this.ghostClock >= 0 && dt < 0.004) return; // several render passes in one frame
    this.ghostClock = now;
    const moved = this.ghostPos.distanceToSquared(root.position);
    if (!(dt > 0) || dt > 0.25 || !(moved < 1)) {
      // first frame, a long pause or a jump (new lap / reset): just remember where we are
      this.ghostPos.copy(root.position);
      this.ghostFwd.copy(_fw);
      return;
    }
    // forward speed along the chassis heading, yaw rate from the heading change
    _a.subVectors(root.position, this.ghostPos);
    const v = (_a.x * _fw.x + _a.y * _fw.y + _a.z * _fw.z) / dt;
    // heading change about +y (+ = turning left): forward = (-sin yaw, 0, -cos yaw)
    const cross = this.ghostFwd.z * _fw.x - this.ghostFwd.x * _fw.z;
    const dotF = this.ghostFwd.x * _fw.x + this.ghostFwd.z * _fw.z;
    const yawRate = Math.atan2(cross, dotF) / dt;
    this.ghostPos.copy(root.position);
    this.ghostFwd.copy(_fw);
    if (!Number.isFinite(v) || !Number.isFinite(yawRate)) return;
    const spec = this.spec;
    this.ghostSpin = (this.ghostSpin + (v / spec.wheelRadius) * dt) % 6283.185307179586;
    // kinematic bicycle model, right-positive steer: tan(steer) = -yawRate * L / v (only meaningful while rolling)
    const target = Math.abs(v) > 0.3 ? clamp(Math.atan((-yawRate * spec.wheelbase) / v), -spec.steering.maxAngle, spec.steering.maxAngle) : this.ghostSteer;
    this.ghostSteer += (target - this.ghostSteer) * damp(12, dt);
    const rig = this.rig;
    for (const c of rig.corners) rig.poseCorner(c, rig.staticCompression, c.front ? this.ghostSteer : 0, this.ghostSpin);
    rig.poseRack(this.ghostSteer);
  }

  private accumulateDirt(dt: number, s: VehicleState): void {
    const d = this.dirt;
    const speed = Math.abs(s.forwardSpeed);
    let tyreGain = 0, bodyGain = 0, wetGain = 0, splash = 0, wipe = 0;
    for (let i = 0; i < 4; i++) {
      const w = s.wheels[i];
      if (!w.contact) continue;
      const f = w.surface;
      const bare = (1 - clamp(f.grass, 0, 1)) * (1 - 0.75 * clamp(f.gravel / 0.012, 0, 1));
      const loose = clamp(f.loose / 0.008, 0, 1);
      // ordinary garden soil carries ~0.1-0.2 moisture: that is dust, not mud. Only properly wet ground (the
      // puddle margins, the shade under the oak) or standing water makes the dirt wet.
      const wm = clamp((f.wetness - 0.3) / 0.45, 0, 1);
      const wet = Math.max(wm * wm * (3 - 2 * wm), f.water > 0.002 ? 1 : 0);
      const agit = speed * 0.22 + w.slipSpeed;
      tyreGain += bare * (0.35 + loose + wet) * agit;
      bodyGain += bare * (0.15 + loose + 1.5 * wet) * (w.slipSpeed * 0.8 + speed * 0.08) * (w.slipSpeed > 0.3 || speed > 1.5 ? 1 : 0.2);
      wetGain += wet * (0.2 + agit);
      if (f.water > 0.002) splash += speed * Math.min(f.water / 0.02, 1.5);
      wipe += clamp(f.grass, 0, 1) * speed;
    }
    // tyres load up fastest (and from puddles almost at once); rolling through grass wipes them a little
    d.tyre += (1 - d.tyre) * Math.min(1, tyreGain * dt * 0.0045 + splash * dt * 0.06) - d.tyre * Math.min(1, wipe * dt * 0.0012);
    d.chassis += (1 - d.chassis) * Math.min(1, bodyGain * dt * 0.0022);
    d.body += (1 - d.body) * Math.min(1, bodyGain * dt * 0.0013);
    // wet dirt: soaks up quickly on wet ground, dries over ~1.5 minutes elsewhere
    d.wet += (1 - d.wet) * Math.min(1, wetGain * dt * 0.08);
    d.wet = Math.max(0, d.wet - (dt / 90) * (1 - Math.min(1, wetGain)));
    d.mud = clamp(d.mud + splash * dt * 0.02 - dt * 0.0012, 0, 1);
    // drying mud turns into dust that stays
    if (d.mud > 0 && wetGain < 0.05) d.body = Math.max(d.body, d.mud * 0.6);
    this.updateLevels();
  }

  private updateLevels(): void {
    if (!this.dirtU) return;
    const d = this.dirt;
    this.dirtU.uDirt.value.set(d.chassis, d.body, d.tyre, Math.max(d.wet, d.mud * 0.8));
    this.dirtU.uMud.value.set(d.mud, 0);
  }
}

/** tread blur amount for a wheel angular velocity (rad/s): none below ~2.5 m/s, most above ~9 m/s */
function tyreBlur(omega: number): number {
  const a = Math.abs(omega);
  if (!(a > 35)) return 0;
  const t = Math.min(1, (a - 35) / 95);
  return 0.85 * t * t * (3 - 2 * t);
}

const _qi = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _w = new THREE.Vector3();
const _fw = new THREE.Vector3();
