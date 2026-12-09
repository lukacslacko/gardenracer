// Garden lamp posts ("lights on sticks"): dark metal post with a glass lantern head, warm bulb, SpotLight pool of
// light on the ground, bloom-able bulb and a soft glow halo. Lamps switch on one by one as night falls, wobble when
// hit, and their shadow maps update only when useful (ARCHITECTURE.md lights policy). Owner: garden agent.
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { clamp, damp, rng, smoothstep } from '../core/math';
import type { Obstacle } from './layout';
import { srgb, type HeightSource } from './gardenShared';
import type { GardenTextures } from './gardenTextures';

/** Peak luminous intensity of a lamp (candela). Tune together with the night exposure of the lighting module. */
export const LAMP_CANDELA = 7;
const BULB_Y = 1.45;
/** height of the light shaft below the bulb */
const CONE_H = 1.38;
const WARM = srgb(0xffb46b);
/**
 * The car only throws a visible shadow inside a lamp's pool of light (~3.5 m radius at the ground, and the spot
 * falls off to a few % beyond ~2.3 m): refresh a lamp's shadow map every frame only while the car is this close.
 */
const SHADOW_RANGE = 4.2;
/**
 * Shadow frustum = this fraction of the light cone (115° instead of 135°). Outside it the light is < 3 % of the pool
 * centre, so nothing visible is lost, and the map's texels are ~1.5x denser across the pool (crisper shadows).
 */
const SHADOW_FOCUS = 0.85;

interface LampState {
  o: Obstacle;
  group: THREE.Group;
  /** index into Lamps.lights of the light currently serving this lamp (shadow lights follow the car) */
  lightIdx: number;
  /** its light was (re)assigned: refresh the shadow map when it matters */
  stale: boolean;
  bulbMat: THREE.MeshStandardMaterial;
  glassMat: THREE.MeshPhysicalMaterial;
  /** switch-on threshold (night factor) and current brightness 0..1 */
  threshold: number;
  on: number;
  flicker: number;
  /** wobble spring (tilt about x/z) */
  wx: number; wz: number; vx: number; vz: number;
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
  float dist = -mv.z;
  // keep a minimum apparent size at distance and fade very close
  float size = uSize * (1.0 + dist * 0.015);
  mv.xy += aCorner * size;
  mv.z += 0.15;
  gl_Position = projectionMatrix * mv;
  vC = aCorner;
  vI = L.w * smoothstep(0.3, 1.2, dist);
}`;

const HALO_FRAG = /* glsl */ `
uniform vec3 uColor;
varying vec2 vC;
varying float vI;
void main() {
  float r2 = dot(vC, vC);
  float a = exp(-r2 * 5.0) * 0.35 + exp(-r2 * 30.0) * 1.2 + exp(-r2 * 160.0) * 3.0;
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

export class Lamps {
  readonly lights: THREE.SpotLight[] = [];
  readonly root = new THREE.Group();
  private readonly lamps: LampState[] = [];
  private readonly haloU: { uLamp: THREE.IUniform<THREE.Vector4[]>; uSize: THREE.IUniform<number>; uColor: THREE.IUniform<THREE.Color> };
  private readonly shadows: boolean;
  private time = 0;
  private readonly tmp = new THREE.Vector3();
  /** number of shadow-casting lamp lights (quality dependent) */
  readonly nShadow: number;
  private readonly rank: Float32Array;
  private readonly order: Int32Array;

  constructor(obstacles: Obstacle[], ground: HeightSource, quality: QualitySettings, tex: GardenTextures) {
    this.shadows = quality.spotShadowMapSize > 0;
    const metal = new THREE.MeshStandardMaterial({
      color: srgb(0x1c1d1f), roughness: 0.5, metalness: 0.7, roughnessMap: tex.grunge.ormMap ?? null,
    });
    const postGeo = buildLampMetal('post');
    const headGeo = buildLampMetal('head');
    const glassGeo = buildLampGlass();
    const bulbGeo = new THREE.SphereGeometry(0.028, 16, 12);
    const r = rng(77);
    const lampObs = obstacles.filter((o) => o.kind === 'lamp');
    const haloVec: THREE.Vector4[] = [];
    for (let i = 0; i < 6; i++) haloVec.push(new THREE.Vector4(0, -100, 0, 0));
    this.haloU = { uLamp: { value: haloVec }, uSize: { value: 0.32 }, uColor: { value: WARM.clone() } };
    for (const o of lampObs) {
      const gy = ground.heightAt(o.x, o.z);
      const group = new THREE.Group();
      group.position.set(o.x, gy - 0.01, o.z);
      group.rotation.y = r() * Math.PI;
      // the post casts shadows; the lantern head does not (it would black out the ground right under its own bulb)
      const m = new THREE.Mesh(postGeo, metal);
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
      const hm = new THREE.Mesh(headGeo, metal);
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
      this.lamps.push({
        o, group, lightIdx: this.lamps.length, stale: true, bulbMat, glassMat, threshold: 0.18 + r() * 0.17, on: 0, flicker: 0,
        wx: 0, wz: 0, vx: 0, vz: 0, carIn: false, lastCarX: 1e9, lastCarZ: 1e9, shadowAge: 0,
      });
    }
    // One SpotLight per lamp (never added/removed; intensity animates). Every spot shadow costs a shadow lookup in
    // every lit fragment of the scene, so only a few lights cast shadows; they are moved to the lamps nearest the
    // car (position changes only — castShadow / visible never toggle).
    this.nShadow = !this.shadows ? 0 : quality.level === 'ultra' ? this.lamps.length : quality.level === 'high' ? 3 : 2;
    for (let i = 0; i < this.lamps.length; i++) {
      const light = new THREE.SpotLight(WARM, 0, 9, 1.18, 0.75, 2);
      light.name = `lampLight${i}`;
      const g0 = this.lamps[i].group;
      g0.updateMatrixWorld();
      light.position.set(0, BULB_Y - 0.03, 0).applyMatrix4(g0.matrixWorld);
      light.target.position.set(0, 0, 0).applyMatrix4(g0.matrixWorld);
      if (i < this.nShadow) {
        light.castShadow = true;
        light.shadow.mapSize.set(quality.spotShadowMapSize, quality.spotShadowMapSize);
        light.shadow.camera.near = 0.08;
        light.shadow.camera.far = 9;
        light.shadow.focus = SHADOW_FOCUS;
        light.shadow.bias = -0.0004;
        light.shadow.normalBias = 0.02;
        light.shadow.autoUpdate = false;
        light.shadow.needsUpdate = true;
      }
      this.root.add(light, light.target);
      this.lights.push(light);
    }
    this.rank = new Float32Array(this.lamps.length);
    this.order = new Int32Array(this.lamps.length);
    // halo billboards (one draw call for all lamps)
    const n = this.lamps.length;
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
  }

  /** Lamp hit by the car: wobble the post. */
  hit(id: string, nx: number, nz: number, impulse: number): void {
    const l = this.lamps.find((p) => p.o.id === id);
    if (!l) return;
    const k = clamp(impulse * 0.25, 0, 1.2);
    l.vx += -nz * k;
    l.vz += nx * k;
  }

  /** Give the shadow-casting lights to the lamps nearest the car (with hysteresis); allocation-free. */
  private assignShadows(carX: number, carZ: number): void {
    const n = this.lamps.length;
    const ns = this.nShadow;
    if (ns <= 0 || ns >= n) return;
    for (let i = 0; i < n; i++) {
      const l = this.lamps[i];
      const d = Math.hypot(carX - l.o.x, carZ - l.o.z);
      this.rank[i] = d - (this.lights[l.lightIdx].castShadow ? 1.5 : 0);
      this.order[i] = i;
    }
    // insertion sort (n = 6)
    for (let i = 1; i < n; i++) {
      const v = this.order[i];
      let j = i - 1;
      while (j >= 0 && this.rank[this.order[j]] > this.rank[v]) {
        this.order[j + 1] = this.order[j];
        j--;
      }
      this.order[j + 1] = v;
    }
    for (let a = 0; a < ns; a++) {
      const want = this.lamps[this.order[a]];
      if (this.lights[want.lightIdx].castShadow) continue;
      // swap with a lamp outside the wanted set that holds a shadow light
      for (let b = ns; b < n; b++) {
        const other = this.lamps[this.order[b]];
        if (!this.lights[other.lightIdx].castShadow) continue;
        const t = want.lightIdx;
        want.lightIdx = other.lightIdx;
        other.lightIdx = t;
        want.stale = true;
        other.stale = true;
        break;
      }
    }
  }

  update(dt: number, night: number, carX: number, carZ: number): void {
    this.time += dt;
    let updates = 0;
    this.assignShadows(carX, carZ);
    // closest lamps first for the shadow budget
    for (let i = 0; i < this.lamps.length; i++) {
      const l = this.lamps[i];
      // switching on/off with a short warm-up and a flicker when starting
      const want = night > l.threshold ? 1 : night < l.threshold - 0.05 ? 0 : l.on > 0.5 ? 1 : 0;
      const prev = l.on;
      l.on += (want - l.on) * damp(want > l.on ? 1.6 : 3, dt);
      if (prev < 0.05 && l.on >= 0.05) l.flicker = 0.9;
      l.flicker = Math.max(0, l.flicker - dt);
      let fl = 1;
      if (l.flicker > 0) fl = 0.35 + 0.65 * (Math.sin(this.time * 61 + i) > 0.2 - l.flicker * 0.6 ? 1 : 0.15);
      const b = smoothstep(0, 1, l.on) * fl;
      const light = this.lights[l.lightIdx];
      light.intensity = LAMP_CANDELA * b;
      l.bulbMat.emissiveIntensity = 60 * b;
      l.glassMat.emissiveIntensity = 1.4 * b;
      // wobble spring (critically under-damped)
      const k = 120, c = 3.5;
      l.vx += (-k * l.wx - c * l.vx) * dt;
      l.vz += (-k * l.wz - c * l.vz) * dt;
      l.wx += l.vx * dt;
      l.wz += l.vz * dt;
      const wob = Math.abs(l.wx) + Math.abs(l.wz) > 1e-4;
      l.group.rotation.x = l.wx * 0.12;
      l.group.rotation.z = l.wz * 0.12;
      l.group.updateMatrixWorld();
      // the light sits in the lantern and points down the (possibly wobbling) post
      light.position.set(0, BULB_Y - 0.03, 0).applyMatrix4(l.group.matrixWorld);
      light.target.position.set(0, 0, 0).applyMatrix4(l.group.matrixWorld);
      // halo
      this.tmp.set(0, BULB_Y, 0).applyMatrix4(l.group.matrixWorld);
      this.haloU.uLamp.value[i].set(this.tmp.x, this.tmp.y, this.tmp.z, b * 2.2);
      // shadows: only when lit and the car is near (moving), plus once after it leaves
      if (light.castShadow) {
        l.shadowAge += dt;
        const dx = carX - l.o.x, dz = carZ - l.o.z;
        const inRange = dx * dx + dz * dz < SHADOW_RANGE * SHADOW_RANGE;
        const moved = Math.abs(carX - l.lastCarX) + Math.abs(carZ - l.lastCarZ) > 0.01;
        let need = false;
        if (night > 0.1 && b > 0.02) {
          if (l.stale || (inRange && (moved || wob))) need = true;
          if (!inRange && l.carIn) need = true;
          // slow refresh for swaying foliage while the car is parked nearby (never for lamps the car is far from)
          if (inRange && l.shadowAge > 5) need = true;
        }
        if (need && updates < 3) {
          light.shadow.needsUpdate = true;
          l.stale = false;
          l.lastCarX = carX;
          l.lastCarZ = carZ;
          l.carIn = inRange;
          l.shadowAge = 0;
          updates++;
        }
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
