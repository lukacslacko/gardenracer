// Garden lamp posts ("lights on sticks"): dark metal post with a glass lantern head, warm bulb, a pool of light on
// the ground, a bloom-able bulb, a soft glow halo and a faint light shaft. Lamps switch on one by one at dusk, wobble
// when hit, and their shadow maps update only when useful (ARCHITECTURE.md lights policy).
//
// Light budget: every SpotLight costs shading time in every lit fragment of the scene, and beyond ~5 spot lights
// (lamps + the car's two headlights) the big terrain / grass / car shaders fall off a GPU cliff (measured at night on
// 'high': 6 lamp lights + car lights cost about twice the frame of 3 + car). So only MAX_REAL real SpotLights exist.
// They roam to the lamps that matter most (the car is in or near their pool, then the ones most prominent in view)
// and cross-fade when they move. Every other lit lamp draws its pool with a cheap decal: a ground-hugging disc that
// multiplies what is already on screen by (1 + lamp irradiance / ambient irradiance) per channel, i.e. the same pool
// shape, colour and strength the real light gives, without a light. Owner: garden agent.
import * as THREE from 'three';
import { WORLD } from '../core/config';
import type { QualitySettings } from '../core/config';
import { clamp, damp, rng, smoothstep } from '../core/math';
import { GROUND_GLSL, type GroundUniforms } from '../ground/GroundTextures';
import type { Obstacle } from './layout';
import { srgb, type HeightSource } from './gardenShared';
import type { GardenTextures } from './gardenTextures';

/** Peak luminous intensity of a lamp (candela). Tune together with the night exposure of the lighting module. */
export const LAMP_CANDELA = 9;
/** spot cone half-angle / penumbra / cut-off: a clear-glass lantern lights a wide pool that fades out gently */
const LAMP_ANGLE = 1.36;
const LAMP_PENUMBRA = 0.42;
const LAMP_RANGE = 10;
const BULB_Y = 1.45;
/** the light sits this far below the bulb centre (inside the lantern) */
const LIGHT_Y = BULB_Y - 0.03;
/** height of the light shaft below the bulb */
const CONE_H = 1.38;
const WARM = srgb(0xffb46b);
/**
 * Lamp shadow maps render only objects on this layer (three r187 uses a shadow camera's own layers when it has any
 * besides layer 0): the car, the lamp posts and small caster proxies of the scenery near the lamps. Re-rendering the
 * whole merged garden + every plant for each lamp update was most of the night-time shadow cost.
 */
export const LAMP_SHADOW_LAYER = 3;
/** scenery within this distance (m) of a lamp, and below this height above its base, casts lamp shadows */
export const LAMP_CASTER_R = 4.6;
export const LAMP_CASTER_H = 1.5;
/** number of real lamp SpotLights (see the header) */
const MAX_REAL = 3;
/** other spot lights the pool decals account for (the real lamp lights + the car's headlights) */
const MAX_OTHER = 6;
/**
 * seconds for a roaming light to fade out at one lamp (and in at the next; slow enough that the remaining few %
 * real-vs-decal difference reads as a drift, not a step); minimum stay at a lamp
 */
const FADE_S = 0.7;
const MIN_STAY_S = 2;
/** pool decal: outer radius (m) and height above the ground (above the lawn blades, so they are lit too) */
const POOL_R = 4.6;
const POOL_LIFT = 0.07;
/**
 * Decal gain: the analytic irradiance ratio assumes flat, horizontal ground; the real light also hits upright blades,
 * plants and posts from the side (more light far out in the pool), with normal maps and translucency. Fitted per lamp
 * (its surroundings: dirt, lawn, flower bed) so a pool keeps its mean brightness when its real light hands over to the
 * decal and back: night, top view of each lamp from 5.5 m, mean linear luminance 0.3-3.5 m around the lamp with the
 * real light (shadowed and unshadowed slot) vs. the decal, bisected on the gain. Mismatch at gain 1 was -8 % .. +7 %;
 * after the fit the pool means agree within 1 %, inner (< 1.2 m) and outer rings within ±6 %.
 */
const POOL_GAIN = 1;
const POOL_GAIN_BY_LAMP: Record<string, number> = {
  'lamp-1': 1.021, 'lamp-2': 0.92, 'lamp-3': 1.026, 'lamp-4': 0.958, 'lamp-5': 1.076, 'lamp-6': 1.047,
};
/** score bonus that keeps a real light on the lamp it serves while that lamp is in view (fewer visible hand-overs) */
const HOLD_IN_VIEW = 22;
/**
 * The ambient irradiance the decal divides by: the hemisphere light is only the lighting module's extra fill (0.3x the
 * sky irradiance); the environment map supplies the physical sky light (1x), i.e. this multiple of the hemisphere.
 */
const ENV_AMBIENT = 3.3;
/**
 * Lamps whose light leans towards the dirt patch, the main riding area: [target x, target z, lean (tan of the tilt)].
 * The lantern still lights the ground under itself (the cone is wide); the brightest part moves towards the riders.
 */
const LEAN: Record<string, [number, number, number]> = { 'lamp-4': [-4.0, -3.8, 0.38], 'lamp-6': [-0.5, -5.0, 0.3], 'lamp-2': [-0.6, -0.5, 0.25] };
/**
 * The car only throws a visible shadow inside a lamp's pool of light: refresh a lamp's shadow map every frame only
 * while the car is this close.
 */
const SHADOW_RANGE = 4.5;
/**
 * Shadow frustum = this fraction of the light cone. Outside it the light is a few % of the pool centre, so nothing
 * visible is lost, and the map's texels are denser across the pool (crisper shadows).
 */
const SHADOW_FOCUS = 0.82;

interface LampState {
  o: Obstacle;
  group: THREE.Group;
  bulbMat: THREE.MeshStandardMaterial;
  glassMat: THREE.MeshPhysicalMaterial;
  /** switch-on threshold (night factor) and current brightness 0..1 */
  threshold: number;
  on: number;
  flicker: number;
  /** brightness this frame (warm-up, flicker) 0..1 */
  b: number;
  /** wobble spring (tilt about x/z) */
  wx: number; wz: number; vx: number; vz: number;
  wob: boolean;
  /** horizontal lean of the light axis (world, tan of the tilt) */
  leanX: number; leanZ: number;
  /** real-light slot currently serving this lamp (-1: the pool decal stands in) */
  slot: number;
  /** pool decal gain fitted to this lamp's surroundings (POOL_GAIN_BY_LAMP) */
  gain: number;
}

interface LightSlot {
  light: THREE.SpotLight;
  /** lamp it serves (-1 none) and the lamp it is moving to (-1 none) */
  owner: number;
  target: number;
  /** cross-fade weight 0..1 */
  w: number;
  /** seconds since it arrived at its lamp; seconds since its last shadow swap */
  age: number;
  swapAge: number;
  /** moved: refresh the shadow map when it matters */
  stale: boolean;
  carIn: boolean;
  lastCarX: number; lastCarZ: number;
  shadowAge: number;
}

const HALO_VERT = /* glsl */ `
uniform vec4 uLamp[6];
uniform float uSize;
attribute float aLamp;
attribute vec2 aCorner;
varying vec2 vC;
varying float vI;
void main() {
  vec4 L = uLamp[int(aLamp + 0.5)];
  vec4 mv = viewMatrix * vec4(L.xyz, 1.0);
  float dist = max(length(mv.xyz), 1e-3);
  // a minimum apparent size far away, smaller close up (a big glow ball would swallow the lantern frame)
  float size = uSize * clamp(dist / 4.0, 0.45, 1.0) * (1.0 + dist * 0.015);
  // pull the quad towards the camera along the view ray (so it is not clipped by the lantern glass) and shrink it
  // by the same ratio: it stays centred on the bulb with the same apparent size at any distance
  float pull = max(dist - 0.15, 0.05) / dist;
  mv.xyz *= pull;
  mv.xy += aCorner * size * pull;
  gl_Position = projectionMatrix * mv;
  vC = aCorner;
  vI = L.w * smoothstep(0.5, 2.5, dist);
}`;

const HALO_FRAG = /* glsl */ `
uniform vec3 uColor;
varying vec2 vC;
varying float vI;
void main() {
  float r2 = dot(vC, vC);
  float a = exp(-r2 * 5.0) * 0.35 + exp(-r2 * 30.0) * 1.0 + exp(-r2 * 160.0) * 1.2;
  a *= 1.0 - smoothstep(0.7, 1.0, r2);
  gl_FragColor = vec4(uColor * a * vI, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// faint light shaft under each lantern (night mist): additive, soft edges, fades towards the ground
const CONE_VERT = /* glsl */ `
uniform vec4 uLamp[6];
attribute float aLamp;
varying float vI;
varying float vH;
varying vec3 vN;
varying vec3 vV;
void main() {
  vec4 L = uLamp[int(aLamp + 0.5)];
  vec3 wp = position + L.xyz;
  vH = clamp(-position.y / ${CONE_H.toFixed(3)}, 0.0, 1.0);
  vI = L.w;
  vN = normalize(normal);
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vV = normalize(cameraPosition - wp);
  gl_Position = projectionMatrix * mv;
}`;

const CONE_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uStrength;
varying float vI;
varying float vH;
varying vec3 vN;
varying vec3 vV;
void main() {
  float facing = abs(dot(normalize(vN), normalize(vV)));
  float edge = facing * facing * facing;
  float along = exp(-vH * 3.2) * smoothstep(0.0, 0.05, vH) * (1.0 - smoothstep(0.8, 1.0, vH));
  float a = edge * along * vI * uStrength;
  gl_FragColor = vec4(uColor * a, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// light-pool decal for lamps without a real light (see the header): position.xz = world xz, position.y = r / POOL_R
const POOL_VERT = /* glsl */ `
${GROUND_GLSL}
uniform vec4 uPool[6];
uniform vec4 uAxis[6];
uniform float uLift;
attribute float aLamp;
varying vec3 vW;
varying vec3 vB;
varying vec3 vAx;
varying float vI;
varying float vR;
void main() {
  int i = int(aLamp + 0.5);
  vec4 P = uPool[i];
  vI = P.w;
  vB = P.xyz;
  vAx = uAxis[i].xyz;
  vR = position.y;
  vW = vec3(position.x, groundHeight(position.xz) + uLift, position.z);
  // pools of lamps served by a real light (or switched off) collapse outside the clip volume: no fragments
  gl_Position = P.w > 0.0 ? projectionMatrix * viewMatrix * vec4(vW, 1.0) : vec4(0.0, 0.0, 2.0, 1.0);
}`;

const POOL_FRAG = /* glsl */ `
uniform vec3 uWarm;
uniform vec3 uSkyAmb;
uniform vec3 uMoonIrr;
uniform vec3 uCone;
uniform float uLift;
// the other spot lights already lighting the scene (the real lamp lights, the car's headlights): pos.xyz, cone cos;
// dir.xyz, penumbra cos; colour * intensity, cut-off distance (0 = off)
uniform vec4 uOPos[${MAX_OTHER}];
uniform vec4 uODir[${MAX_OTHER}];
uniform vec4 uOCol[${MAX_OTHER}];
#ifdef USE_MOON_SHADOW
uniform sampler2DShadow uMoonShadow;
uniform mat4 uMoonMat;
#endif
varying vec3 vW;
varying vec3 vB;
varying vec3 vAx;
varying float vI;
varying float vR;
void main() {
  // the irradiance three.js computes for this spot light on a horizontal surface (same cone and distance terms), on
  // the ground under the decal (it floats uLift above it to cover the lawn blades: at the lift height the pool centre
  // came out ~10 % brighter than the real light's)
  vec3 gW = vW - vec3(0.0, uLift, 0.0);
  vec3 L = vB - gW;
  float d2 = max(dot(L, L), 1e-4);
  float d = sqrt(d2);
  vec3 l = L / d;
  float cone = smoothstep(uCone.x, uCone.y, dot(-l, vAx));
  float cut = clamp(1.0 - pow(d / uCone.z, 4.0), 0.0, 1.0);
  float E = vI * max(l.y, 0.0) * cone * cut * cut / d2;
  float edge = 1.0 - smoothstep(0.8, 1.0, vR);
  // the ambient irradiance already in dst: sky light everywhere, the moon (or a low sun) only where it is not shadowed
  float vis = 1.0;
  #ifdef USE_MOON_SHADOW
  vec4 sc = uMoonMat * vec4(vW, 1.0);
  sc.xyz /= sc.w;
  if (sc.x > 0.0 && sc.x < 1.0 && sc.y > 0.0 && sc.y < 1.0 && sc.z < 1.0) {
    vec2 t = vec2(1.5 / float(textureSize(uMoonShadow, 0).x), 0.0);
    vis = 0.25 * (texture(uMoonShadow, vec3(sc.xy + t.xy, sc.z - 0.0005)) + texture(uMoonShadow, vec3(sc.xy - t.xy, sc.z - 0.0005))
      + texture(uMoonShadow, vec3(sc.xy + t.yx, sc.z - 0.0005)) + texture(uMoonShadow, vec3(sc.xy - t.yx, sc.z - 0.0005)));
  }
  #endif
  vec3 amb = uSkyAmb + uMoonIrr * vis;
  // ... plus whatever other spot light reaches this point (a headlight beam or a real lamp's pool running into the
  // decal would otherwise be amplified too)
  for (int k = 0; k < ${MAX_OTHER}; k++) {
    vec4 C = uOCol[k];
    if (C.w <= 0.0) continue;
    vec3 Lo = uOPos[k].xyz - gW;
    float od2 = max(dot(Lo, Lo), 1e-4);
    float od = sqrt(od2);
    vec3 lo = Lo / od;
    float oc = smoothstep(uOPos[k].w, uODir[k].w, dot(-lo, uODir[k].xyz));
    float ocut = clamp(1.0 - pow(od / C.w, 4.0), 0.0, 1.0);
    amb += C.rgb * (max(lo.y, 0.0) * oc * ocut * ocut / od2);
  }
  amb = max(amb, vec3(1e-4));
  // blended as dst * (1 + src): lamp irradiance relative to that ambient, per channel (dst = albedo/pi * ambient)
  gl_FragColor = vec4(uWarm * (E * edge) / amb, 0.0);
}`;

export class Lamps {
  /** the real lamp lights (roaming; never added/removed, visibility is Game's business) */
  readonly lights: THREE.SpotLight[] = [];
  readonly root = new THREE.Group();
  private readonly lamps: LampState[] = [];
  private readonly slots: LightSlot[] = [];
  private readonly haloU: { uLamp: THREE.IUniform<THREE.Vector4[]>; uSize: THREE.IUniform<number>; uColor: THREE.IUniform<THREE.Color> };
  private readonly poolMat: THREE.ShaderMaterial;
  private readonly poolMesh: THREE.Mesh;
  private readonly poolU: THREE.Vector4[] = [];
  private readonly axisU: THREE.Vector4[] = [];
  private readonly skyAmb = new THREE.Color();
  private readonly moonIrr = new THREE.Color();
  private moonTex: THREE.Texture | null = null;
  private readonly oPos: THREE.Vector4[] = [];
  private readonly oDir: THREE.Vector4[] = [];
  private readonly oCol: THREE.Vector4[] = [];
  /** spot lights of other modules (the car's headlights), found once they exist */
  private readonly others: THREE.SpotLight[] = [];
  private readonly shadows: boolean;
  private time = 0;
  private readonly tmp = new THREE.Vector3();
  private readonly tmp2 = new THREE.Vector3();
  /** number of shadow-casting lamp lights (quality dependent) */
  readonly nShadow: number;
  /** decal strength relative to the analytic irradiance (calibrated against the real SpotLight's pool, see POOL_GAIN) */
  poolGain = POOL_GAIN;
  private readonly score: Float32Array;
  private readonly order: Int32Array;
  private readonly want: Uint8Array;
  private readonly frustum = new THREE.Frustum();
  private readonly pm = new THREE.Matrix4();
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(), 3.2);
  private readonly camPos = new THREE.Vector3();

  constructor(obstacles: Obstacle[], ground: HeightSource, quality: QualitySettings, tex: GardenTextures) {
    this.shadows = quality.spotShadowMapSize > 0;
    const metal = new THREE.MeshStandardMaterial({
      color: srgb(0x1c1d1f), roughness: 0.5, metalness: 0.7, roughnessMap: tex.grunge.ormMap ?? null,
    });
    // The lantern frame sits a few cm from its own light: lit by the SpotLight at that range (inverse square) the base
    // plate under the bulb blew out into a second hotspot. The frame takes sky / moon / env light only; the bulb and
    // the glowing glass carry the lamp's own light.
    const headMetal = metal.clone();
    headMetal.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace(
        '#include <lights_fragment_begin>',
        THREE.ShaderChunk.lights_fragment_begin.replace('#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )', '#if 0'),
      );
    };
    headMetal.customProgramCacheKey = () => 'lamp-head-nospot';
    const postGeo = buildLampMetal('post');
    const headGeo = buildLampMetal('head');
    const glassGeo = buildLampGlass();
    const bulbGeo = new THREE.SphereGeometry(0.028, 16, 12);
    const r = rng(77);
    const lampObs = obstacles.filter((o) => o.kind === 'lamp').slice(0, 6);
    const haloVec: THREE.Vector4[] = [];
    for (let i = 0; i < MAX_OTHER; i++) {
      this.oPos.push(new THREE.Vector4());
      this.oDir.push(new THREE.Vector4(0, -1, 0, 1));
      this.oCol.push(new THREE.Vector4());
    }
    for (let i = 0; i < 6; i++) {
      haloVec.push(new THREE.Vector4(0, -100, 0, 0));
      this.poolU.push(new THREE.Vector4(0, -100, 0, 0));
      this.axisU.push(new THREE.Vector4(0, -1, 0, 0));
    }
    this.haloU = { uLamp: { value: haloVec }, uSize: { value: 0.3 }, uColor: { value: WARM.clone() } };
    for (const o of lampObs) {
      const gy = ground.heightAt(o.x, o.z);
      const group = new THREE.Group();
      group.position.set(o.x, gy - 0.01, o.z);
      group.rotation.y = r() * Math.PI;
      // the post casts shadows; the lantern head does not (it would black out the ground right under its own bulb)
      const m = new THREE.Mesh(postGeo, metal);
      m.castShadow = true;
      m.receiveShadow = true;
      m.layers.enable(LAMP_SHADOW_LAYER);
      group.add(m);
      const hm = new THREE.Mesh(headGeo, headMetal);
      hm.receiveShadow = true;
      group.add(hm);
      const glassMat = new THREE.MeshPhysicalMaterial({
        color: srgb(0xfff4e0), roughness: 0.05, metalness: 0, transparent: true, opacity: 0.12,
        emissive: WARM, emissiveIntensity: 0, depthWrite: false, side: THREE.DoubleSide,
      });
      const glass = new THREE.Mesh(glassGeo, glassMat);
      glass.renderOrder = 2;
      group.add(glass);
      const bulbMat = new THREE.MeshStandardMaterial({ color: srgb(0xe8e2d0), roughness: 0.2, emissive: WARM, emissiveIntensity: 0 });
      const bulb = new THREE.Mesh(bulbGeo, bulbMat);
      bulb.position.y = BULB_Y;
      group.add(bulb);
      this.root.add(group);
      group.updateMatrixWorld();
      const lean = LEAN[o.id];
      let leanX = 0, leanZ = 0;
      if (lean) {
        const dx = lean[0] - o.x, dz = lean[1] - o.z;
        const dl = Math.hypot(dx, dz) || 1;
        leanX = (dx / dl) * lean[2];
        leanZ = (dz / dl) * lean[2];
      }
      // garden lamps with dusk sensors: on between sunset and civil twilight, staggered (and a flicker when starting)
      this.lamps.push({
        o, group, bulbMat, glassMat, threshold: 0.05 + r() * 0.08, on: 0, flicker: 0, b: 0,
        wx: 0, wz: 0, vx: 0, vz: 0, wob: false, leanX, leanZ, slot: -1, gain: POOL_GAIN_BY_LAMP[o.id] ?? 1.05,
      });
    }
    const n = this.lamps.length;
    // Real lights: a few, roaming (position / target / intensity only — castShadow and visible never toggle).
    const K = Math.min(MAX_REAL, n);
    this.nShadow = !this.shadows ? 0 : Math.min(K, quality.level === 'ultra' ? 3 : quality.level === 'high' ? 2 : 1);
    for (let j = 0; j < K; j++) {
      const light = new THREE.SpotLight(WARM, 0, LAMP_RANGE, LAMP_ANGLE, LAMP_PENUMBRA, 2);
      light.name = `lampLight${j}`;
      if (j < this.nShadow) {
        light.castShadow = true;
        light.shadow.mapSize.set(quality.spotShadowMapSize, quality.spotShadowMapSize);
        light.shadow.camera.near = 0.08;
        light.shadow.camera.far = LAMP_RANGE;
        light.shadow.focus = SHADOW_FOCUS;
        light.shadow.bias = -0.0004;
        light.shadow.normalBias = 0.02;
        light.shadow.autoUpdate = false;
        light.shadow.needsUpdate = true;
        light.shadow.camera.layers.set(LAMP_SHADOW_LAYER);
      }
      this.root.add(light, light.target);
      this.lights.push(light);
      this.slots.push({ light, owner: j, target: -1, w: 0, age: 0, swapAge: 0, stale: true, carIn: false, lastCarX: 1e9, lastCarZ: 1e9, shadowAge: 0 });
      this.lamps[j].slot = j;
      this.placeLight(this.slots[j]);
    }
    this.score = new Float32Array(n);
    this.order = new Int32Array(n);
    this.want = new Uint8Array(n);

    // halo billboards (one draw call for all lamps)
    const corners: number[] = [];
    const ids: number[] = [];
    const idx: number[] = [];
    const posArr: number[] = [];
    for (let i = 0; i < n; i++) {
      const b = i * 4;
      corners.push(-1, -1, 1, -1, 1, 1, -1, 1);
      ids.push(i, i, i, i);
      posArr.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    const hg = new THREE.BufferGeometry();
    hg.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
    hg.setAttribute('aCorner', new THREE.Float32BufferAttribute(corners, 2));
    hg.setAttribute('aLamp', new THREE.Float32BufferAttribute(ids, 1));
    hg.setIndex(idx);
    const hm = new THREE.ShaderMaterial({
      vertexShader: HALO_VERT, fragmentShader: HALO_FRAG, uniforms: this.haloU,
      blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: true, toneMapped: true,
    });
    const halo = new THREE.Mesh(hg, hm);
    halo.frustumCulled = false;
    halo.renderOrder = 5;
    halo.name = 'lampHalos';
    this.root.add(halo);

    // light shafts: one merged cone per lamp, positioned on the bulb in the vertex shader (follows the wobble)
    const coneParts: THREE.BufferGeometry[] = [];
    const coneIds: number[] = [];
    for (let i = 0; i < n; i++) {
      const cg = new THREE.CylinderGeometry(0.07, 1.25, CONE_H, 28, 1, true).toNonIndexed();
      cg.translate(0, -CONE_H / 2 - 0.06, 0);
      coneParts.push(cg);
      for (let k = 0; k < cg.getAttribute('position').count; k++) coneIds.push(i);
    }
    const coneGeo = mergeSimple(coneParts);
    for (const c of coneParts) c.dispose();
    coneGeo.setAttribute('aLamp', new THREE.Float32BufferAttribute(coneIds, 1));
    const coneMat = new THREE.ShaderMaterial({
      vertexShader: CONE_VERT, fragmentShader: CONE_FRAG,
      uniforms: { uLamp: this.haloU.uLamp, uColor: { value: WARM.clone() }, uStrength: { value: 0.03 } },
      blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: true, side: THREE.DoubleSide,
    });
    const cones = new THREE.Mesh(coneGeo, coneMat);
    cones.frustumCulled = false;
    cones.renderOrder = 4;
    cones.name = 'lampShafts';
    this.root.add(cones);

    // light-pool decals (one draw call for all lamps; a lamp's disc collapses while a real light serves it)
    const RINGS = 14, SEG = 40;
    const pp: number[] = [];
    const pl: number[] = [];
    const pi: number[] = [];
    for (let i = 0; i < n; i++) {
      const L = this.lamps[i];
      // centre the disc on the brightest part of the (possibly leaning) pool
      const cx = L.o.x + L.leanX * LIGHT_Y * 0.6, cz = L.o.z + L.leanZ * LIGHT_Y * 0.6;
      const base = pp.length / 3;
      pp.push(cx, 0, cz);
      pl.push(i);
      for (let k = 1; k <= RINGS; k++) {
        const t = k / RINGS;
        const rr = POOL_R * t * t * (0.35 + 0.65 * t) / 1.0;
        for (let s = 0; s < SEG; s++) {
          const a = (s / SEG) * Math.PI * 2;
          pp.push(cx + Math.cos(a) * rr, rr / POOL_R, cz + Math.sin(a) * rr);
          pl.push(i);
        }
      }
      for (let s = 0; s < SEG; s++) pi.push(base, base + 1 + ((s + 1) % SEG), base + 1 + s);
      for (let k = 1; k < RINGS; k++) {
        const r0 = base + 1 + (k - 1) * SEG, r1 = base + 1 + k * SEG;
        for (let s = 0; s < SEG; s++) {
          const s1 = (s + 1) % SEG;
          pi.push(r0 + s, r0 + s1, r1 + s1, r0 + s, r1 + s1, r1 + s);
        }
      }
    }
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.Float32BufferAttribute(pp, 3));
    pg.setAttribute('aLamp', new THREE.Float32BufferAttribute(pl, 1));
    pg.setIndex(pi);
    const placeholder = new THREE.DataTexture(new Float32Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
    placeholder.needsUpdate = true;
    this.poolMat = new THREE.ShaderMaterial({
      vertexShader: POOL_VERT, fragmentShader: POOL_FRAG,
      uniforms: {
        uHeightTex: { value: placeholder }, uSurfaceTex: { value: placeholder }, uSurfaceTex2: { value: placeholder },
        uGroundMin: { value: new THREE.Vector2(WORLD.minX, WORLD.minZ) }, uGroundSize: { value: new THREE.Vector2(WORLD.width, WORLD.depth) }, uGroundTexel: { value: new THREE.Vector2(1, 1) },
        uPool: { value: this.poolU }, uAxis: { value: this.axisU }, uLift: { value: POOL_LIFT },
        uWarm: { value: WARM.clone() }, uSkyAmb: { value: this.skyAmb }, uMoonIrr: { value: this.moonIrr },
        uMoonShadow: { value: null }, uMoonMat: { value: new THREE.Matrix4() },
        uOPos: { value: this.oPos }, uODir: { value: this.oDir }, uOCol: { value: this.oCol },
        uCone: { value: new THREE.Vector3(Math.cos(LAMP_ANGLE), Math.cos(LAMP_ANGLE * (1 - LAMP_PENUMBRA)), LAMP_RANGE) },
      },
      transparent: true, depthWrite: false, depthTest: true, toneMapped: false, fog: false,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.DstColorFactor, blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.AddEquation, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    });
    this.poolMesh = new THREE.Mesh(pg, this.poolMat);
    this.poolMesh.name = 'lampPools';
    // first among the transparent passes: it scales the opaque scene only (not water, gate strips, glows, particles)
    this.poolMesh.renderOrder = -1;
    this.poolMesh.frustumCulled = false;
    this.poolMesh.visible = false; // until the live ground heights are wired (setGroundUniforms)
    this.root.add(this.poolMesh);
  }

  /** Live ground heights for the pool decals (call once after construction). */
  setGroundUniforms(g: GroundUniforms): void {
    const u = this.poolMat.uniforms;
    u.uHeightTex = g.uHeightTex;
    u.uSurfaceTex = g.uSurfaceTex;
    u.uSurfaceTex2 = g.uSurfaceTex2;
    u.uGroundMin = g.uGroundMin;
    u.uGroundSize = g.uGroundSize;
    u.uGroundTexel = g.uGroundTexel;
    this.poolMesh.visible = true;
  }

  /** Spot lights of other modules (the car's headlights) the pool decals must account for. */
  setOtherLights(lights: THREE.SpotLight[]): void {
    this.others.length = 0;
    for (const l of lights) if (!this.lights.includes(l) && this.others.length + this.lights.length < MAX_OTHER) this.others.push(l);
  }

  /** Lamp hit by the car: wobble the post. */
  hit(id: string, nx: number, nz: number, impulse: number): void {
    const l = this.lamps.find((p) => p.o.id === id);
    if (!l) return;
    const k = clamp(impulse * 0.25, 0, 1.2);
    l.vx += -nz * k;
    l.vz += nx * k;
  }

  /** world position of a lamp's light and its (leaning) aim point; follows the wobble */
  private lampLightPos(l: LampState, pos: THREE.Vector3, target: THREE.Vector3): void {
    pos.set(0, LIGHT_Y, 0).applyMatrix4(l.group.matrixWorld);
    target.set(0, 0, 0).applyMatrix4(l.group.matrixWorld);
    target.x += l.leanX * LIGHT_Y;
    target.z += l.leanZ * LIGHT_Y;
  }

  private placeLight(s: LightSlot): void {
    if (s.owner < 0) return;
    this.lampLightPos(this.lamps[s.owner], s.light.position, s.light.target.position);
  }

  /**
   * Which lamps get a real light: the ones the car is in or near (its shadow and its paint pick up the light), then
   * the ones most prominent in view; a lamp already holding a light keeps it unless another clearly matters more.
   * Allocation-free.
   */
  private chooseReal(carX: number, carZ: number, carFx: number, carFz: number, camera: THREE.Camera): void {
    const n = this.lamps.length;
    const K = this.slots.length;
    this.scoreLamps(carX, carZ, carFx, carFz, camera);
    // insertion sort, best first (n = 6)
    for (let i = 0; i < n; i++) this.order[i] = i;
    for (let i = 1; i < n; i++) {
      const v = this.order[i];
      let j = i - 1;
      while (j >= 0 && this.score[this.order[j]] < this.score[v]) {
        this.order[j + 1] = this.order[j];
        j--;
      }
      this.order[j + 1] = v;
    }
    this.want.fill(0);
    for (let a = 0; a < K; a++) this.want[this.order[a]] = 1;
    // slots serving an unwanted lamp head for a wanted lamp that has no light (and is not already being approached)
    for (let j = 0; j < K; j++) {
      const s = this.slots[j];
      // keep a light that only just arrived (no ping-pong between two lamps of similar importance)
      if (s.owner >= 0 && (this.want[s.owner] || (s.age < MIN_STAY_S && this.lamps[s.owner].b > 0.01))) {
        s.target = -1;
        continue;
      }
      if (s.target >= 0 && this.want[s.target] && this.lamps[s.target].slot < 0) continue;
      s.target = -1;
      for (let a = 0; a < K; a++) {
        const cand = this.order[a];
        if (this.lamps[cand].slot >= 0) continue;
        let taken = false;
        for (let k = 0; k < K; k++) if (this.slots[k].target === cand) taken = true;
        if (taken) continue;
        s.target = cand;
        break;
      }
    }
  }

  /** importance of each lamp's pool this frame (higher = more deserving of a real light) -> this.score */
  private scoreLamps(carX: number, carZ: number, carFx: number, carFz: number, camera: THREE.Camera): void {
    const n = this.lamps.length;
    const K = this.slots.length;
    this.pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pm);
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    for (let i = 0; i < n; i++) {
      const l = this.lamps[i];
      // the car is in or near the pool, or heading for it (its headlights reach a pool ahead first)
      const dx = l.o.x - carX, dz = l.o.z - carZ;
      const dc = Math.hypot(dx, dz);
      const ahead = dc > 1e-3 ? (dx * carFx + dz * carFz) / dc : 0;
      let s = Math.max(0, 9 - dc * (1 - 0.4 * smoothstep(0.5, 0.95, ahead))) * 9;
      this.sphere.center.set(l.o.x + l.leanX, l.group.position.y + 0.4, l.o.z + l.leanZ);
      // prominent in view (a lamp right next to a spectator matters as much as one the car is passing)
      const inView = this.frustum.intersectsSphere(this.sphere);
      if (inView) s += 48 / (1 + 0.2 * this.sphere.center.distanceTo(this.camPos));
      // hysteresis: a lamp that has a light keeps it unless another clearly matters more; more so while it is in view
      // (a hand-over there shows: the decal has no shadows)
      if (l.slot >= 0) s += inView ? HOLD_IN_VIEW : 10;
      for (let j = 0; j < K; j++) if (this.slots[j].target === i) s += 6;
      if (l.b < 0.01 && l.on < 0.01) s -= 1000;
      this.score[i] = s;
    }
  }

  /** Swap settled real lights so the shadow-casting ones serve the lamps nearest the car (with hysteresis). */
  private assignShadows(carX: number, carZ: number): void {
    const ns = this.nShadow;
    const K = this.slots.length;
    if (ns <= 0 || ns >= K) return;
    // rank the slots' lamps by car distance
    for (let j = 0; j < K; j++) {
      const s = this.slots[j];
      const l = s.owner >= 0 ? this.lamps[s.owner] : null;
      this.score[j] = l ? Math.hypot(carX - l.o.x, carZ - l.o.z) - (s.light.castShadow ? 2.5 : 0) : 1e9;
      this.order[j] = j;
    }
    for (let i = 1; i < K; i++) {
      const v = this.order[i];
      let j = i - 1;
      while (j >= 0 && this.score[this.order[j]] > this.score[v]) {
        this.order[j + 1] = this.order[j];
        j--;
      }
      this.order[j + 1] = v;
    }
    for (let a = 0; a < ns; a++) {
      const want = this.slots[this.order[a]];
      if (want.light.castShadow || want.owner < 0 || want.w < 0.999 || want.target >= 0 || want.swapAge < 1) continue;
      for (let b = ns; b < K; b++) {
        const other = this.slots[this.order[b]];
        if (!other.light.castShadow || other.owner < 0 || other.w < 0.999 || other.target >= 0 || other.swapAge < 1) continue;
        // exchange the lamps the two lights serve (both are at full strength: only the shadows move)
        const o = want.owner;
        want.owner = other.owner;
        other.owner = o;
        this.lamps[want.owner].slot = this.order[a];
        this.lamps[other.owner].slot = this.order[b];
        want.stale = true;
        other.stale = true;
        want.swapAge = 0;
        other.swapAge = 0;
        break;
      }
    }
  }

  /**
   * @param hemi / moon the lighting module's sky light and sun/moon: the pool decals scale the ambient light already
   *   on screen, so they need to know how strong it is (and where the moon is shadowed)
   */
  update(
    dt: number, night: number, carX: number, carZ: number, carFx: number, carFz: number, camera: THREE.Camera,
    hemi: THREE.HemisphereLight | null, moon: THREE.DirectionalLight | null,
  ): void {
    this.time += dt;
    const n = this.lamps.length;
    for (let i = 0; i < n; i++) {
      const l = this.lamps[i];
      // switching on/off with a short warm-up and a flicker when starting
      const want = night > l.threshold ? 1 : night < l.threshold - 0.02 ? 0 : l.on > 0.5 ? 1 : 0;
      const prev = l.on;
      l.on += (want - l.on) * damp(want > l.on ? 1.6 : 3, dt);
      if (prev < 0.05 && l.on >= 0.05) l.flicker = 0.9;
      l.flicker = Math.max(0, l.flicker - dt);
      let fl = 1;
      if (l.flicker > 0) fl = 0.35 + 0.65 * (Math.sin(this.time * 61 + i) > 0.2 - l.flicker * 0.6 ? 1 : 0.15);
      const b = smoothstep(0, 1, l.on) * fl;
      l.b = b;
      l.bulbMat.emissiveIntensity = 60 * b;
      l.glassMat.emissiveIntensity = 1.4 * b;
      // wobble spring (critically under-damped)
      const k = 120, c = 3.5;
      l.vx += (-k * l.wx - c * l.vx) * dt;
      l.vz += (-k * l.wz - c * l.vz) * dt;
      l.wx += l.vx * dt;
      l.wz += l.vz * dt;
      l.wob = Math.abs(l.wx) + Math.abs(l.wz) > 1e-4;
      l.group.rotation.x = l.wx * 0.12;
      l.group.rotation.z = l.wz * 0.12;
      l.group.updateMatrixWorld();
      // halo
      this.tmp.set(0, BULB_Y, 0).applyMatrix4(l.group.matrixWorld);
      this.haloU.uLamp.value[i].set(this.tmp.x, this.tmp.y, this.tmp.z, b * 2.2);
    }

    // roam the real lights: fade out where no longer needed, jump, fade in at the lamp that needs one
    this.chooseReal(carX, carZ, carFx, carFz, camera);
    const K = this.slots.length;
    const step = dt / FADE_S;
    for (let j = 0; j < K; j++) {
      const s = this.slots[j];
      s.age += dt;
      s.swapAge += dt;
      if (s.target >= 0 && s.target !== s.owner) {
        s.w = s.owner >= 0 ? Math.max(0, s.w - step) : 0;
        if (s.w <= 0) {
          if (s.owner >= 0 && this.lamps[s.owner].slot === j) this.lamps[s.owner].slot = -1;
          s.owner = -1;
          // hand over (unless another light got there first; then this one is free for the next choice)
          if (this.lamps[s.target].slot < 0) {
            s.owner = s.target;
            this.lamps[s.owner].slot = j;
            s.stale = true;
            s.age = 0;
          }
          s.target = -1;
        }
      } else if (s.owner >= 0) {
        s.w = Math.min(1, s.w + step);
      }
    }
    this.assignShadows(carX, carZ);

    let updates = 0;
    for (let j = 0; j < K; j++) {
      const s = this.slots[j];
      const light = s.light;
      if (s.owner < 0) {
        light.intensity = 0;
        continue;
      }
      const l = this.lamps[s.owner];
      this.placeLight(s);
      light.intensity = LAMP_CANDELA * l.b * smoothstep(0, 1, s.w);
      // shadows: only when lit and the car is near (moving), plus once after it leaves / the light moved
      if (light.castShadow) {
        s.shadowAge += dt;
        const dx = carX - l.o.x, dz = carZ - l.o.z;
        const inRange = dx * dx + dz * dz < SHADOW_RANGE * SHADOW_RANGE;
        const moved = Math.abs(carX - s.lastCarX) + Math.abs(carZ - s.lastCarZ) > 0.01;
        let need = false;
        if (night > 0.02 && l.b > 0.02) {
          if (s.stale || (inRange && (moved || l.wob))) need = true;
          if (!inRange && s.carIn) need = true;
          // slow refresh for swaying foliage while the car is parked nearby (never for lamps the car is far from)
          if (inRange && s.shadowAge > 5) need = true;
        }
        if (need && updates < 2) {
          light.shadow.needsUpdate = true;
          s.stale = false;
          s.lastCarX = carX;
          s.lastCarZ = carZ;
          s.carIn = inRange;
          s.shadowAge = 0;
          updates++;
        }
      }
    }

    // pool decals stand in for the lamps without a (fully faded-in) real light
    for (let i = 0; i < n; i++) {
      const l = this.lamps[i];
      const real = l.slot >= 0 ? smoothstep(0, 1, this.slots[l.slot].w) : 0;
      this.lampLightPos(l, this.tmp, this.tmp2);
      const P = this.poolU[i];
      P.set(this.tmp.x, this.tmp.y, this.tmp.z, LAMP_CANDELA * this.poolGain * l.gain * l.b * (1 - real));
      if (P.w < 1e-3) P.w = 0;
      this.tmp2.sub(this.tmp).normalize();
      this.axisU[i].set(this.tmp2.x, this.tmp2.y, this.tmp2.z, 0);
    }
    this.updateAmbient(hemi, moon);
    // the spot lights already in the picture (real lamp lights, headlights)
    let k = 0;
    for (const l of this.lights) this.packOther(l, k++);
    for (const l of this.others) this.packOther(l, k++);
    for (; k < MAX_OTHER; k++) this.oCol[k].set(0, 0, 0, 0);
  }

  private packOther(l: THREE.SpotLight, k: number): void {
    const col = this.oCol[k];
    if (!l.visible || l.intensity <= 0 || (l.parent !== null && !l.parent.visible)) {
      col.set(0, 0, 0, 0);
      return;
    }
    l.getWorldPosition(this.tmp);
    l.target.getWorldPosition(this.tmp2);
    this.tmp2.sub(this.tmp).normalize();
    this.oPos[k].set(this.tmp.x, this.tmp.y, this.tmp.z, Math.cos(l.angle));
    this.oDir[k].set(this.tmp2.x, this.tmp2.y, this.tmp2.z, Math.cos(l.angle * (1 - l.penumbra)));
    col.set(l.color.r * l.intensity, l.color.g * l.intensity, l.color.b * l.intensity, l.distance > 0 ? l.distance : 1e6);
  }

  /** ambient irradiance on a horizontal surface: sky light (+ the env map's share) and the moon (with its shadow map) */
  private updateAmbient(hemi: THREE.HemisphereLight | null, moon: THREE.DirectionalLight | null): void {
    if (hemi) this.skyAmb.copy(hemi.color).multiplyScalar(hemi.intensity * (1 + ENV_AMBIENT));
    else this.skyAmb.setRGB(0.02, 0.025, 0.035);
    this.moonIrr.setRGB(0, 0, 0);
    const u = this.poolMat.uniforms;
    let tex: THREE.Texture | null = null;
    if (moon && moon.visible) {
      const dx = moon.position.x - moon.target.position.x, dy = moon.position.y - moon.target.position.y, dz = moon.position.z - moon.target.position.z;
      const k = (Math.max(0, dy) / (Math.hypot(dx, dy, dz) || 1)) * moon.intensity;
      this.moonIrr.copy(moon.color).multiplyScalar(k);
      if (moon.castShadow && moon.shadow.map) tex = moon.shadow.map.depthTexture ?? null;
      if (tex) u.uMoonMat.value = moon.shadow.matrix;
    }
    // the shadow map appears after the first render (and is re-created when resized): switch the shader variant
    if (tex !== this.moonTex) {
      const had = this.moonTex !== null;
      this.moonTex = tex;
      u.uMoonShadow.value = tex;
      if (had !== (tex !== null)) {
        if (tex) this.poolMat.defines.USE_MOON_SHADOW = '';
        else delete this.poolMat.defines.USE_MOON_SHADOW;
        this.poolMat.needsUpdate = true;
      }
    }
  }
}

/** merged lamp post + lantern frame (local, base at y = 0) */
function buildLampMetal(part: 'post' | 'head'): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const add = (g: THREE.BufferGeometry, x: number, y: number, z: number, ry = 0) => {
    g.rotateY(ry);
    g.translate(x, y, z);
    parts.push(g.index ? g.toNonIndexed() : g);
  };
  if (part === 'post') {
    add(new THREE.CylinderGeometry(0.048, 0.058, 0.035, 20), 0, 0.0175, 0);
    add(new THREE.CylinderGeometry(0.04, 0.047, 0.08, 16), 0, 0.075, 0);
    add(new THREE.CylinderGeometry(0.0325, 0.038, 0.99, 14, 1, true), 0, 0.605, 0);
    add(new THREE.TorusGeometry(0.036, 0.008, 6, 16).rotateX(Math.PI / 2), 0, 0.13, 0);
    const merged = mergeSimple(parts);
    for (const p of parts) p.dispose();
    return merged;
  }
  add(new THREE.CylinderGeometry(0.031, 0.0325, 0.23, 14, 1, true), 0, 1.215, 0);
  add(new THREE.CylinderGeometry(0.045, 0.03, 0.05, 14), 0, 1.345, 0);
  add(new THREE.CylinderGeometry(0.075, 0.05, 0.025, 4, 1), 0, 1.38, 0, Math.PI / 4);
  // bulb holder
  add(new THREE.CylinderGeometry(0.014, 0.018, 0.05, 10), 0, 1.415, 0);
  // corner posts and rings
  const hw = 0.072;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(new THREE.BoxGeometry(0.012, 0.19, 0.012), sx * hw, 1.485, sz * hw);
  for (const y of [1.39, 1.58]) {
    for (const s of [-1, 1]) {
      add(new THREE.BoxGeometry(hw * 2 + 0.012, 0.014, 0.012), 0, y, s * hw);
      add(new THREE.BoxGeometry(0.012, 0.014, hw * 2 + 0.012), s * hw, y, 0);
    }
  }
  // roof pyramid + finial
  add(new THREE.ConeGeometry(0.13, 0.085, 4, 1), 0, 1.63, 0, Math.PI / 4);
  add(new THREE.CylinderGeometry(0.11, 0.11, 0.012, 4, 1), 0, 1.585, 0, Math.PI / 4);
  add(new THREE.CylinderGeometry(0.006, 0.01, 0.03, 8), 0, 1.685, 0);
  add(new THREE.SphereGeometry(0.016, 10, 8), 0, 1.705, 0);
  const merged = mergeSimple(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildLampGlass(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const hw = 0.069;
  for (let k = 0; k < 4; k++) {
    const g = new THREE.PlaneGeometry(hw * 2, 0.18);
    g.translate(0, 0, hw);
    g.rotateY((k * Math.PI) / 2);
    g.translate(0, 1.485, 0);
    parts.push(g.toNonIndexed());
  }
  const m = mergeSimple(parts);
  for (const p of parts) p.dispose();
  return m;
}

/** merge non-indexed geometries with position/normal/uv */
export function mergeSimple(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let n = 0;
  for (const p of parts) n += p.getAttribute('position').count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const uv = new Float32Array(n * 2);
  let o = 0;
  for (const p of parts) {
    const pa = p.getAttribute('position') as THREE.BufferAttribute;
    const na = p.getAttribute('normal') as THREE.BufferAttribute;
    const ua = p.getAttribute('uv') as THREE.BufferAttribute | undefined;
    for (let i = 0; i < pa.count; i++) {
      pos[(o + i) * 3] = pa.getX(i);
      pos[(o + i) * 3 + 1] = pa.getY(i);
      pos[(o + i) * 3 + 2] = pa.getZ(i);
      nor[(o + i) * 3] = na.getX(i);
      nor[(o + i) * 3 + 1] = na.getY(i);
      nor[(o + i) * 3 + 2] = na.getZ(i);
      if (ua) {
        uv[(o + i) * 2] = ua.getX(i);
        uv[(o + i) * 2 + 1] = ua.getY(i);
      }
    }
    o += pa.count;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.computeBoundingSphere();
  return g;
}
