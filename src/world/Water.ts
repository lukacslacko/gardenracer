// Puddle water: a flat surface at puddle.level that only exists where the live ground is below the water level
// (dig a rut out of the puddle and the water follows), with a soft muddy shoreline, depth-based turbidity,
// procedural wind wavelets, ring ripples from the car's wheels and drips from the oak, and a cropped planar
// reflection (rendered only for the puddle's screen rectangle) when quality.reflections is on.
// Owner: garden agent.
import * as THREE from 'three';
import { GRID, WORLD, type QualitySettings } from '../core/config';
import { clamp, rng } from '../core/math';
import type { VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { GROUND_GLSL, type GroundUniforms } from '../ground/GroundTextures';
import type { Puddle } from './layout';

const NRIP = 32;
/** resolution of the stirred-mud grid over the puddle */
const STIR = 64;

const WATER_PARS = /* glsl */ `
${GROUND_GLSL}
uniform float uLevel;
uniform float uWTime;
uniform vec4 uRip[${NRIP}];
uniform vec4 uWWind;
uniform float uMud;
uniform float uSpecGain;
uniform sampler2D uReflTex;
uniform float uReflMix;
uniform vec4 uReflScale;
uniform vec3 uSkyRad;
uniform vec4 uEll;
uniform vec3 uDisc;
uniform sampler2D uMaskTex;
uniform vec2 uMaskMin;
uniform vec2 uMaskSize;
uniform sampler2D uStirTex;
uniform vec4 uStirBox;
varying vec3 vWPos;
varying vec4 vReflUv;

float wavelets(vec2 p, float t) {
  float h = 0.0;
  h += sin(dot(p, vec2(0.83, 0.55)) * 31.0 + t * 2.9) * 0.6;
  h += sin(dot(p, vec2(-0.45, 0.89)) * 43.0 + t * 3.7) * 0.4;
  h += sin(dot(p, vec2(0.98, -0.2)) * 57.0 - t * 4.3) * 0.3;
  h += sin(dot(p, vec2(-0.7, -0.71)) * 73.0 + t * 5.1) * 0.2;
  // gust patches
  float g = 0.5 + 0.5 * sin(p.x * 2.3 + t * 0.9) * sin(p.y * 1.9 - t * 0.7);
  return h * 0.00045 * uWWind.z * (0.3 + g);
}

float ripH(vec2 p) {
  float h = 0.0;
  for (int i = 0; i < ${NRIP}; i++) {
    vec4 r = uRip[i];
    float age = uWTime - r.z;
    if (r.w <= 0.0 || age < 0.0 || age > 2.4) continue;
    float d = distance(p, r.xy);
    float x = d - age * 0.34;
    float env = exp(-x * x * 260.0) * exp(-age * 1.6) * r.w / (1.0 + d * 9.0);
    h += sin(x * 95.0) * env;
  }
  return h * 0.0022;
}

float waterH(vec2 p) { return wavelets(p, uWTime) + ripH(p); }

// centimetre-scale relief of the muddy bed (clods, foot / tyre dents) the smooth authored basin lacks: it gives the
// waterline its irregular outline and the shallows their patchiness. Same function on the CPU (bedRelief in TS).
float bedRelief(vec2 p) {
  return 0.0045 * sin(dot(p, vec2(5.3, 2.1)) + 1.3) + 0.0035 * sin(dot(p, vec2(-2.7, 6.1)) + 0.4)
    + 0.0025 * sin(dot(p, vec2(9.7, -7.3)) + 2.2) + 0.0018 * sin(dot(p, vec2(-13.1, -11.9)) + 0.9);
}
`;

/** CPU twin of the shader's bedRelief (m): keeps the physics water depth on the drawn waterline. */
function bedRelief(x: number, z: number): number {
  return 0.0045 * Math.sin(x * 5.3 + z * 2.1 + 1.3) + 0.0035 * Math.sin(-x * 2.7 + z * 6.1 + 0.4)
    + 0.0025 * Math.sin(x * 9.7 - z * 7.3 + 2.2) + 0.0018 * Math.sin(-x * 13.1 - z * 11.9 + 0.9);
}

export class PuddleWater {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.MeshPhysicalMaterial;
  private readonly u: Record<string, THREE.IUniform>;
  private readonly rt: THREE.WebGLRenderTarget | null;
  private readonly reflCam = new THREE.PerspectiveCamera();
  private readonly texMatrix = new THREE.Matrix4();
  private readonly rip: THREE.Vector4[] = [];
  private ripNext = 0;
  private readonly wheelT = [0, 0, 0, 0];
  private dripT = 2;
  private mud = 0;
  private readonly r = rng(31337);
  private readonly sphere: THREE.Sphere;
  // fallback ground height texture (when the shared GroundTextures uniforms are not provided)
  private local: { tex: THREE.DataTexture; data: Float32Array; i0: number; j0: number; w: number; h: number; t: number } | null = null;
  // connectivity mask (flood fill from the basin over cells below the water level), with a soft distance falloff
  private readonly reg: { i0: number; j0: number; w: number; h: number };
  private readonly maskData: Uint8Array;
  private readonly maskTex: THREE.DataTexture;
  private readonly visit: Uint8Array;
  private readonly stack: Int32Array;
  private readonly dist: Uint16Array;
  private maskT = 0;
  private maskForce = true;
  private readonly heapK: Float32Array;
  private readonly heapV: Int32Array;
  /** region cells [i0, j0, i1, j1] the current mask texture is non-zero in (inclusive; empty when i1 < i0) */
  private readonly maskBox = new Int32Array([0, 0, -1, -1]);
  /** 1 = cell lies outside the simulated water disc: water that reaches it runs away (spill / outflow) */
  private readonly edge: Uint8Array;
  /** radius (m) of the disc that can hold water (a little inside the drawn circle, which fades out at its rim) */
  private readonly holdR: number;
  /** water volume (m^3) held by the basin; conserved when ruts drain it or dirt is dumped into it */
  private volume = -1;
  /** current water surface height (m); starts at puddle.level and moves to conserve the volume */
  level: number;
  get id(): string {
    return this.p.id;
  }
  private shared = false;
  private skyFound = false;
  // stirred-up mud: STIR x STIR grid over the puddle's square (CPU float + uploaded bytes)
  private readonly stir = new Float32Array(STIR * STIR);
  private readonly stirTmp = new Float32Array(STIR * STIR);
  private readonly stirBytes = new Uint8Array(STIR * STIR);
  private readonly stirTex: THREE.DataTexture;
  private stirMax = 0;
  private stirT = 0;

  // scratch
  private readonly frustum = new THREE.Frustum();
  private readonly pm = new THREE.Matrix4();
  private readonly v = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly plane = new THREE.Plane();
  private readonly clip = new THREE.Vector4();
  private readonly q = new THREE.Vector4();
  private readonly crop = new THREE.Matrix4();
  private readonly corners: THREE.Vector3[] = [];
  private readonly bufSize = new THREE.Vector2();
  /** used part of the reflection target: uv scale x, y and half-texel clamp margins */
  private readonly reflScale = new THREE.Vector4(1, 1, 0, 0);
  /** objects left out of the reflection pass (lawn blades and gate markers: barely visible in a muddy puddle) */
  private skip: THREE.Object3D[] | null = null;
  private readonly skipVis: boolean[] = [];
  private night = 0;

  constructor(
    private readonly p: Puddle,
    private readonly ground: GroundSim,
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    quality: QualitySettings,
  ) {
    const R = Math.max(p.rx, p.rz) + 1.0;
    this.level = p.level;
    this.stirTex = new THREE.DataTexture(this.stirBytes, STIR, STIR, THREE.RedFormat, THREE.UnsignedByteType);
    this.stirTex.magFilter = this.stirTex.minFilter = THREE.LinearFilter;
    this.stirTex.generateMipmaps = false;
    this.stirTex.colorSpace = THREE.NoColorSpace;
    this.stirTex.needsUpdate = true;
    this.sphere = new THREE.Sphere(new THREE.Vector3(p.x, p.level, p.z), R);
    for (let i = 0; i < NRIP; i++) this.rip.push(new THREE.Vector4(0, 0, -100, 0));
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      this.corners.push(new THREE.Vector3(p.x + Math.cos(a) * R, p.level, p.z + Math.sin(a) * R));
    }
    if (quality.reflections) {
      const hi = quality.level === 'high' || quality.level === 'ultra';
      this.rt = new THREE.WebGLRenderTarget(hi ? 640 : 384, hi ? 320 : 192, { type: THREE.HalfFloatType, samples: 0 });
      this.rt.texture.generateMipmaps = false;
      this.rt.texture.minFilter = THREE.LinearFilter;
    } else this.rt = null;

    {
      const RR = R + 0.1;
      const i0 = Math.max(0, Math.floor((p.x - RR - WORLD.minX) / GRID.cell));
      const j0 = Math.max(0, Math.floor((p.z - RR - WORLD.minZ) / GRID.cell));
      const i1 = Math.min(GRID.nx, Math.ceil((p.x + RR - WORLD.minX) / GRID.cell));
      const j1 = Math.min(GRID.nz, Math.ceil((p.z + RR - WORLD.minZ) / GRID.cell));
      this.reg = { i0, j0, w: i1 - i0, h: j1 - j0 };
      const n = this.reg.w * this.reg.h;
      this.maskData = new Uint8Array(n);
      this.visit = new Uint8Array(n);
      this.stack = new Int32Array(n);
      this.dist = new Uint16Array(n);
      this.heapK = new Float32Array(n);
      this.heapV = new Int32Array(n);
      this.holdR = R - 0.15;
      this.edge = new Uint8Array(n);
      for (let j = 0; j < this.reg.h; j++) {
        for (let i = 0; i < this.reg.w; i++) {
          const x = WORLD.minX + (this.reg.i0 + i + 0.5) * GRID.cell, z = WORLD.minZ + (this.reg.j0 + j + 0.5) * GRID.cell;
          this.edge[j * this.reg.w + i] = Math.hypot(x - p.x, z - p.z) > this.holdR ? 1 : 0;
        }
      }
      this.maskTex = new THREE.DataTexture(this.maskData, this.reg.w, this.reg.h, THREE.RedFormat, THREE.UnsignedByteType);
      this.maskTex.magFilter = this.maskTex.minFilter = THREE.LinearFilter;
      this.maskTex.generateMipmaps = false;
      this.maskTex.colorSpace = THREE.NoColorSpace;
      this.fillMask();
    }
    // fallback local height texture around the puddle (replaced by setGroundUniforms)
    this.makeLocal();
    const L = this.local!;
    const dummy = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
    dummy.needsUpdate = true;
    this.u = {
      uHeightTex: { value: L.tex },
      uSurfaceTex: { value: dummy },
      uSurfaceTex2: { value: dummy },
      uGroundMin: { value: new THREE.Vector2(WORLD.minX + L.i0 * GRID.cell, WORLD.minZ + L.j0 * GRID.cell) },
      uGroundSize: { value: new THREE.Vector2(L.w * GRID.cell, L.h * GRID.cell) },
      uGroundTexel: { value: new THREE.Vector2(1 / L.w, 1 / L.h) },
      uLevel: { value: p.level },
      uWTime: { value: 0 },
      uRip: { value: this.rip },
      uWWind: { value: new THREE.Vector4(1, 0, 0.6, 0) },
      uMud: { value: 0 },
      uSpecGain: { value: 1 },
      uReflTex: { value: this.rt ? this.rt.texture : dummy },
      uReflMix: { value: 0 },
      uReflScale: { value: this.reflScale },
      uSkyRad: { value: new THREE.Color(0.5, 0.6, 0.75) },
      uTexMatrix: { value: this.texMatrix },
      uEll: { value: new THREE.Vector4(p.x, p.z, Math.cos(p.rot), Math.sin(p.rot)) },
      uDisc: { value: new THREE.Vector3(p.x, p.z, this.holdR) },
      uMaskTex: { value: this.maskTex },
      uMaskMin: { value: new THREE.Vector2(WORLD.minX + this.reg.i0 * GRID.cell, WORLD.minZ + this.reg.j0 * GRID.cell) },
      uMaskSize: { value: new THREE.Vector2(this.reg.w * GRID.cell, this.reg.h * GRID.cell) },
      uStirTex: { value: this.stirTex },
      uStirBox: { value: new THREE.Vector4(p.x - R, p.z - R, 2 * R, 2 * R) },
    };

    const geo = new THREE.CircleGeometry(R, 64);
    geo.rotateX(-Math.PI / 2);
    geo.translate(p.x, p.level, p.z);
    const mat = new THREE.MeshPhysicalMaterial({
      // ior above water's 1.33 (F0 ~0.05 instead of 0.02): the sky and the oak stay visible in the puddle from standing
      // height too (a thin film of floating silt / pollen makes real puddles more mirror-like than clean water)
      color: new THREE.Color(0.06, 0.041, 0.021), roughness: 0.05, metalness: 0, ior: 1.6, transparent: true,
      depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.u);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform mat4 uTexMatrix;\nvarying vec3 vWPos;\nvarying vec4 vReflUv;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvReflUv = uTexMatrix * vec4(vWPos, 1.0);');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${WATER_PARS}`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
          float wGround = groundHeight(vWPos.xz);
          // only ground connected to the puddle basin holds water (CPU flood fill of the live height field):
          // dig a rut out of the puddle and the water follows it; separate low spots stay dry
          float wMask = texture2D(uMaskTex, (vWPos.xz - uMaskMin) / uMaskSize).r;
          float wDepth = uLevel - wGround - bedRelief(vWPos.xz) - (1.0 - wMask) * 0.04;
          // a thin band of wet, darker mud outside the waterline (soft shoreline); ground that is not connected to
          // the water body stays dry however deep it is
          if (wDepth <= -0.014 || wMask < 0.015) discard;
          // the simulated window ends at uDisc.z: water running out of it fades away instead of ending on a hard arc
          float wRim = 1.0 - smoothstep(uDisc.z - 0.3, uDisc.z + 0.12, distance(vWPos.xz, uDisc.xy));
          float wE = 0.006;
          float wh0 = waterH(vWPos.xz);
          vec3 wN = normalize(vec3(-(waterH(vWPos.xz + vec2(wE, 0.0)) - wh0) / wE, 1.0, -(waterH(vWPos.xz + vec2(0.0, wE)) - wh0) / wE));
          // shallow edges: the surface hugs the mud, so calm it down
          wN = normalize(mix(vec3(0.0, 1.0, 0.0), wN, smoothstep(0.0, 0.012, wDepth)));
          // mud stirred up by the wheels (CPU grid: deposited where tyres churn the water, drifts and settles)
          float wStir = texture2D(uStirTex, (vWPos.xz - uStirBox.xy) / uStirBox.zw).r;
          float wTurb = 12.0 + uMud * 60.0 + wStir * 160.0;
          float wIn = smoothstep(0.0, 0.004, wDepth);
          // murk opacity grows with depth (the muddy bed shows through the shallows); the bed under / around the water
          // is darkened a little (wet mud absorbs light), fading out over the shoreline instead of drawing a rim
          float wBody = (1.0 - exp(-max(wDepth, 0.0) * wTurb)) * wIn;
          float wWet = mix(0.16 * (1.0 - smoothstep(0.0, 0.014, -wDepth)), 0.2, wIn);
          float wA = min(1.0 - (1.0 - wWet) * (1.0 - wBody), 0.95);`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          // churned-up silt: murky, saturated brown water (darker than the wet bed, never milky); the silt film dulls
          // the surface a little, so the sky sheen does not grey it out
          float wSilt = clamp(uMud * 0.7 + wStir * 0.9, 0.0, 0.85);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.075, 0.040, 0.014), wSilt);`)
        .replace('#include <normal_fragment_maps>', `normal = normalize(mat3(viewMatrix) * wN);`)
        .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>
          #if defined( RE_IndirectSpecular )
          {
            #ifndef USE_ENVMAP
              radiance = uSkyRad;
            #endif
            vec2 ruv = vReflUv.xy / vReflUv.w + wN.xz * 0.35;
            // the reflection is rendered into the corner of the target that matches the puddle's size on screen
            ruv = clamp(ruv, uReflScale.zw, 1.0 - uReflScale.zw) * uReflScale.xy;
            vec3 refl = texture2D(uReflTex, ruv).rgb;
            radiance = mix(radiance, refl, uReflMix);
          }
          #endif`)
        .replace('#include <opaque_fragment>', `
          // the night lift applies to the weak reflection seen from above, not to the strong grazing one (it would
          // then reflect more than all the light)
          float wGain = mix(uSpecGain, 1.0, pow(1.0 - saturate(dot(geometryNormal, geometryViewDir)), 3.0));
          gl_FragColor = vec4(totalDiffuse * wBody + totalSpecular * wGain * mix(0.12, 1.0, wIn) * (1.0 - 0.3 * wSilt) * smoothstep(-0.014, 0.0, wDepth) + totalEmissiveRadiance, wA) * wRim;`);
    };
    mat.customProgramCacheKey = () => 'garden-puddle';
    this.mat = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = 'puddle';
    this.mesh.renderOrder = 1;
    this.mesh.receiveShadow = true;
  }

  /**
   * Depth (m) of the visible water at (x, z): 0 outside the water body (dry ground, or a low spot that is not
   * connected to the puddle). Cheap enough for per-wheel physics queries.
   */
  depthAt(x: number, z: number): number {
    const dx = x - this.p.x, dz = z - this.p.z;
    if (dx * dx + dz * dz > this.holdR * this.holdR) return 0;
    const i = Math.floor((x - WORLD.minX) / GRID.cell) - this.reg.i0;
    const j = Math.floor((z - WORLD.minZ) / GRID.cell) - this.reg.j0;
    if (i < 0 || j < 0 || i >= this.reg.w || j >= this.reg.h) return 0;
    if (this.maskData[j * this.reg.w + i] < 128) return 0;
    return Math.max(0, this.level - this.ground.heightAt(x, z) - bedRelief(x, z));
  }

  /** Use the shared live ground textures instead of the local fallback copy. */
  setGroundUniforms(g: GroundUniforms): void {
    // copy values (uniform objects may already be bound to a compiled program)
    this.u.uHeightTex.value = g.uHeightTex.value;
    this.u.uSurfaceTex.value = g.uSurfaceTex.value;
    this.u.uSurfaceTex2.value = g.uSurfaceTex2.value;
    (this.u.uGroundMin.value as THREE.Vector2).copy(g.uGroundMin.value);
    (this.u.uGroundSize.value as THREE.Vector2).copy(g.uGroundSize.value);
    (this.u.uGroundTexel.value as THREE.Vector2).copy(g.uGroundTexel.value);
    this.shared = true;
    if (this.local) {
      this.local.tex.dispose();
      this.local = null;
    }
  }

  private makeLocal(): void {
    const R = this.sphere.radius + 0.1;
    const i0 = Math.max(0, Math.floor((this.p.x - R - WORLD.minX) / GRID.cell));
    const j0 = Math.max(0, Math.floor((this.p.z - R - WORLD.minZ) / GRID.cell));
    const i1 = Math.min(GRID.nx, Math.ceil((this.p.x + R - WORLD.minX) / GRID.cell));
    const j1 = Math.min(GRID.nz, Math.ceil((this.p.z + R - WORLD.minZ) / GRID.cell));
    const w = i1 - i0, h = j1 - j0;
    const data = new Float32Array(w * h);
    const tex = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.FloatType);
    tex.internalFormat = 'R32F';
    tex.magFilter = tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.NoColorSpace;
    this.local = { tex, data, i0, j0, w, h, t: 1 };
    this.refreshLocal();
  }

  private refreshLocal(): void {
    const L = this.local!;
    const src = this.ground.height;
    for (let j = 0; j < L.h; j++) {
      const so = (L.j0 + j) * GRID.nx + L.i0;
      L.data.set(src.subarray(so, so + L.w), j * L.w);
    }
    L.tex.needsUpdate = true;
  }

  /** Force a mask rebuild (e.g. after the garden was reset). */
  invalidate(): void {
    // the garden was restored: the basin holds its original water again
    this.volume = -1;
    this.maskForce = true;
    this.stir.fill(0);
    this.stirMax = 1e-3;
    if (this.local) this.local.t = 10;
  }

  /**
   * Water body = cells reached by a priority flood from the deepest basin cell, filled up to the level that holds
   * the basin's (conserved) volume. Dig a rut out of the puddle and the water runs into it (and the level drops);
   * a rut that leads out of the simulated disc drains the puddle down to the rut's spill height (that water is gone
   * until the garden is restored); separate low spots stay dry. Then a soft chamfer falloff for the shader mask.
   */
  private fillMask(): void {
    const { i0, j0, w, h } = this.reg;
    const H = this.ground.height;
    const nx = GRID.nx;
    const vis = this.visit;
    vis.fill(0);
    const area = GRID.cell * GRID.cell;
    // seed: lowest cell in the central part of the basin
    const ci = Math.floor((this.p.x - WORLD.minX) / GRID.cell) - i0;
    const cj = Math.floor((this.p.z - WORLD.minZ) / GRID.cell) - j0;
    const sr = Math.max(2, Math.round((Math.min(this.p.rx, this.p.rz) * 0.5) / GRID.cell));
    let best = -1;
    let bestH = Infinity;
    for (let j = Math.max(0, cj - sr); j <= Math.min(h - 1, cj + sr); j++) {
      for (let i = Math.max(0, ci - sr); i <= Math.min(w - 1, ci + sr); i++) {
        const hh = H[(j0 + j) * nx + i0 + i];
        if (hh < bestH) {
          bestH = hh;
          best = j * w + i;
        }
      }
    }
    if (best < 0) return;
    const hk = this.heapK, hv = this.heapV;
    let hn = 0;
    const push = (k: number, v: number) => {
      let c = hn++;
      while (c > 0) {
        const p = (c - 1) >> 1;
        if (hk[p] <= k) break;
        hk[c] = hk[p];
        hv[c] = hv[p];
        c = p;
      }
      hk[c] = k;
      hv[c] = v;
    };
    const pop = (): number => {
      const top = hv[0];
      const k = hk[--hn], v = hv[hn];
      let c = 0;
      for (;;) {
        let m = 2 * c + 1;
        if (m >= hn) break;
        if (m + 1 < hn && hk[m + 1] < hk[m]) m++;
        if (hk[m] >= k) break;
        hk[c] = hk[m];
        hv[c] = hv[m];
        c = m;
      }
      hk[c] = k;
      hv[c] = v;
      return top;
    };
    // first call: the volume the pristine basin holds at puddle.level
    const fixedLevel = this.volume < 0;
    const target = this.p.level;
    let n = 0, sumH = 0, cur = -Infinity, vol = 0;
    let level = target;
    let spill = -Infinity;
    const edge = this.edge;
    const stack = this.stack; // list of water cells
    vis[best] = 2;
    push(H[(j0 + (best / w | 0)) * nx + i0 + best % w], best);
    while (hn > 0) {
      const ch = hk[0];
      const lv = Math.max(cur, ch);
      if (fixedLevel) {
        if (ch >= target) break;
      } else if (n > 0 && n * lv - sumH >= this.volume) {
        break;
      }
      if (edge[hv[0]] && n > 0) {
        // the water reaches the rim of the simulated window below its level (a rut leading away, a lower part of the
        // garden): it runs out there, so the body drains down to that spill height and the excess is lost
        spill = lv;
        break;
      }
      const c = pop();
      cur = lv;
      stack[n++] = c;
      sumH += ch;
      const i = c % w, j = (c - i) / w;
      for (let k = 0; k < 4; k++) {
        const ni = i + (k === 0 ? 1 : k === 1 ? -1 : 0), nj = j + (k === 2 ? 1 : k === 3 ? -1 : 0);
        if (ni < 0 || nj < 0 || ni >= w || nj >= h) continue;
        const nc = nj * w + ni;
        if (vis[nc]) continue;
        vis[nc] = 2;
        push(H[(j0 + nj) * nx + i0 + ni], nc);
      }
    }
    if (spill > -Infinity) {
      level = spill;
      this.volume = Math.max(0, n * level - sumH);
    } else if (fixedLevel) {
      for (let k = 0; k < n; k++) {
        const c = stack[k];
        vol += target - H[(j0 + ((c - (c % w)) / w)) * nx + i0 + (c % w)];
      }
      this.volume = vol;
      level = target;
    } else {
      level = n > 0 ? (this.volume + sumH) / n : target;
    }
    this.level = level;
    if (this.u) this.u.uLevel.value = level;
    vis.fill(0);
    // bounding box of the water (+ the falloff margin): the distance transform only needs to run there
    let bi0 = w, bj0 = h, bi1 = -1, bj1 = -1;
    for (let k = 0; k < n; k++) {
      const c = stack[k];
      vis[c] = 1;
      const i = c % w, j = (c - i) / w;
      if (i < bi0) bi0 = i;
      if (i > bi1) bi1 = i;
      if (j < bj0) bj0 = j;
      if (j > bj1) bj1 = j;
    }
    void area;
    const MARGIN = 12; // cells; the mask falls to 0 at chamfer distance 33 (= 11 cells)
    const ri0 = Math.max(0, bi0 - MARGIN), ri1 = Math.min(w - 1, bi1 + MARGIN);
    const rj0 = Math.max(0, bj0 - MARGIN), rj1 = Math.min(h - 1, bj1 + MARGIN);
    // chamfer (3-4) distance from the water, mapped to a soft 0..255 falloff over ~10 cells
    const D = this.dist;
    const INF = 60000;
    for (let j = rj0; j <= rj1; j++) for (let i = ri0; i <= ri1; i++) D[j * w + i] = vis[j * w + i] ? 0 : INF;
    for (let j = rj0; j <= rj1; j++) {
      for (let i = ri0; i <= ri1; i++) {
        const c = j * w + i;
        let d = D[c];
        if (d === 0) continue;
        if (i > ri0) d = Math.min(d, D[c - 1] + 3);
        if (j > rj0) {
          d = Math.min(d, D[c - w] + 3);
          if (i > ri0) d = Math.min(d, D[c - w - 1] + 4);
          if (i < ri1) d = Math.min(d, D[c - w + 1] + 4);
        }
        D[c] = d;
      }
    }
    for (let j = rj1; j >= rj0; j--) {
      for (let i = ri1; i >= ri0; i--) {
        const c = j * w + i;
        let d = D[c];
        if (d === 0) continue;
        if (i < ri1) d = Math.min(d, D[c + 1] + 3);
        if (j < rj1) {
          d = Math.min(d, D[c + w] + 3);
          if (i < ri1) d = Math.min(d, D[c + w + 1] + 4);
          if (i > ri0) d = Math.min(d, D[c + w - 1] + 4);
        }
        D[c] = d;
      }
    }
    const M = this.maskData;
    let changed = false;
    // clear what the previous mask covered outside the new box, then write the new box
    const pb = this.maskBox;
    for (let j = pb[1]; j <= pb[3]; j++) {
      for (let i = pb[0]; i <= pb[2]; i++) {
        if (i >= ri0 && i <= ri1 && j >= rj0 && j <= rj1) continue;
        const c = j * w + i;
        if (M[c] !== 0) {
          M[c] = 0;
          changed = true;
        }
      }
    }
    for (let j = rj0; j <= rj1; j++) {
      for (let i = ri0; i <= ri1; i++) {
        const c = j * w + i;
        const v = D[c] <= 3 ? 255 : Math.max(0, Math.round(255 * (1 - (D[c] - 3) / 30)));
        if (M[c] !== v) {
          M[c] = v;
          changed = true;
        }
      }
    }
    pb[0] = ri0;
    pb[1] = rj0;
    pb[2] = ri1;
    pb[3] = rj1;
    if (changed) this.maskTex.needsUpdate = true;
  }

  /** add stirred mud around (x, z) (Gaussian blob, ~12 cm) */
  private stirAt(x: number, z: number, amount: number): void {
    if (amount <= 0) return;
    const R = this.sphere.radius;
    const cs = (2 * R) / STIR;
    const fi = (x - (this.p.x - R)) / cs - 0.5, fj = (z - (this.p.z - R)) / cs - 0.5;
    const i0 = Math.floor(fi), j0 = Math.floor(fj);
    for (let dj = -2; dj <= 3; dj++) {
      const j = j0 + dj;
      if (j < 0 || j >= STIR) continue;
      for (let di = -2; di <= 3; di++) {
        const i = i0 + di;
        if (i < 0 || i >= STIR) continue;
        const ddx = i - fi, ddz = j - fj;
        const k = j * STIR + i;
        this.stir[k] = Math.min(1, this.stir[k] + amount * Math.exp(-(ddx * ddx + ddz * ddz) * 0.35));
      }
    }
    this.stirMax = 1;
  }

  /** the cloud spreads a little and settles over ~10 s; uploaded only while there is any */
  private updateStir(dt: number): void {
    if (this.stirMax <= 0) return;
    this.stirT += dt;
    if (this.stirT < 1 / 20) return;
    const step = this.stirT;
    this.stirT = 0;
    const S = this.stir, T = this.stirTmp;
    const decay = Math.exp(-step / 9);
    const blur = Math.min(0.5, step * 1.5);
    let mx = 0;
    for (let j = 0; j < STIR; j++) {
      for (let i = 0; i < STIR; i++) {
        const k = j * STIR + i;
        const n = (i > 0 ? S[k - 1] : S[k]) + (i < STIR - 1 ? S[k + 1] : S[k]) + (j > 0 ? S[k - STIR] : S[k]) + (j < STIR - 1 ? S[k + STIR] : S[k]);
        const v = (S[k] + (n * 0.25 - S[k]) * blur) * decay;
        T[k] = v < 0.004 ? 0 : v;
        if (T[k] > mx) mx = T[k];
      }
    }
    S.set(T);
    for (let k = 0; k < S.length; k++) this.stirBytes[k] = Math.round(Math.min(1, S[k]) * 255);
    this.stirTex.needsUpdate = true;
    this.stirMax = mx;
  }

  private spawn(x: number, z: number, amp: number, t: number): void {
    const r = this.rip[this.ripNext];
    this.ripNext = (this.ripNext + 1) % NRIP;
    r.set(x, z, t, amp);
  }

  update(dt: number, time: number, camera: THREE.Camera, car: VehicleState, wind: THREE.Vector4, night = 0): void {
    const u = this.u;
    this.night = night;
    u.uWTime.value = time;
    (u.uWWind.value as THREE.Vector4).copy(wind);
    if (!this.skyFound) this.findSky();
    // fallback height copy
    // the ground near the puddle only changes when the car (or what it throws) is close: refresh then
    const cdx = car.position.x - this.p.x, cdz = car.position.z - this.p.z;
    const near = cdx * cdx + cdz * cdz < (this.sphere.radius + 2.5) * (this.sphere.radius + 2.5);
    this.maskT += dt;
    if (this.maskForce || (near && this.maskT > 0.25) || this.maskT > 4) {
      this.maskT = 0;
      this.maskForce = false;
      this.fillMask();
    }
    if (!this.shared && this.local) {
      this.local.t += dt;
      if ((near && this.local.t > 0.1) || this.local.t > 4) {
        this.local.t = 0;
        this.refreshLocal();
      }
    }
    // wheel ripples + mud
    const sp = Math.hypot(car.velocity.x, car.velocity.z);
    let inWater = 0;
    for (let i = 0; i < 4; i++) {
      const w = car.wheels[i];
      if (!w) continue;
      const c = w.contact ? w.contactPoint : w.center;
      if (this.depthAt(c.x, c.z) <= 0.001) continue;
      inWater++;
      this.wheelT[i] -= dt;
      const ws = Math.max(sp, Math.abs(w.omega) * 0.05);
      if (this.wheelT[i] <= 0 && ws > 0.05) {
        this.spawn(c.x, c.z, clamp(0.35 + ws * 0.25, 0, 1.6), time);
        this.wheelT[i] = clamp(0.32 / (ws + 0.5), 0.07, 0.3);
      }
      // churned tyres cloud the water around them (more when spinning / fast)
      this.stirAt(c.x, c.z, dt * clamp(ws, 0, 6) * 0.9);
    }
    this.updateStir(dt);
    if (inWater > 0) this.mud = Math.min(1, this.mud + dt * sp * 0.08 * inWater);
    this.mud = Math.max(0, this.mud - dt * 0.03);
    u.uMud.value = this.mud;
    // at night the dark-adapted eye picks out the puddle as a dark mirror of the sky glow and the lamps: lift the
    // reflection so it reads as water rather than a black hole in the dirt
    u.uSpecGain.value = 1 + 1.6 * night;
    // occasional drips from the oak canopy
    this.dripT -= dt;
    if (this.dripT <= 0) {
      this.dripT = 1.5 + this.r() * 4;
      const a = this.r() * Math.PI * 2, rr = Math.sqrt(this.r()) * 0.8;
      this.spawn(this.p.x + Math.cos(a) * rr * this.p.rx, this.p.z + Math.sin(a) * rr * this.p.rz, 0.25 + this.r() * 0.25, time);
    }
    this.renderReflection(camera);
  }

  private findSky(): void {
    this.skyFound = true;
    let hemi: THREE.HemisphereLight | null = null;
    this.scene.traverse((o) => {
      if ((o as THREE.HemisphereLight).isHemisphereLight) hemi = o as THREE.HemisphereLight;
    });
    if (hemi) {
      const h = hemi as THREE.HemisphereLight;
      (this.u.uSkyRad.value as THREE.Color).copy(h.color).multiplyScalar(h.intensity * 0.6);
      this.skyHemi = h;
    }
  }

  private skyHemi: THREE.HemisphereLight | null = null;
  private shadowsOk = false;

  /**
   * Shadow maps are created by the first main render. Rendering the reflection before that would bind empty
   * shadow samplers (GL sampler-type mismatch warnings), so wait until every shadow-casting light has its map.
   */
  private shadowsReady(): boolean {
    if (this.shadowsOk) return true;
    if (!this.renderer.shadowMap.enabled) return (this.shadowsOk = true);
    let ok = true;
    this.scene.traverseVisible((o) => {
      const l = o as THREE.Light & { shadow?: THREE.LightShadow };
      if (l.isLight && l.castShadow && l.shadow && !l.shadow.map) ok = false;
    });
    this.shadowsOk = ok;
    return ok;
  }

  private renderReflection(camera: THREE.Camera): void {
    if (this.skyHemi) (this.u.uSkyRad.value as THREE.Color).copy(this.skyHemi.color).multiplyScalar(this.skyHemi.intensity * 0.6);
    const rt = this.rt;
    this.u.uReflMix.value = 0;
    if (!rt || !this.shadowsReady()) return;
    const cam = camera as THREE.PerspectiveCamera;
    if (!cam.isPerspectiveCamera) return;
    cam.updateMatrixWorld();
    this.pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pm);
    if (!this.frustum.intersectsSphere(this.sphere)) return;
    const cp = this.v.setFromMatrixPosition(cam.matrixWorld);
    const level = this.level;
    if (cp.y <= level + 0.003) return;
    if (cp.distanceTo(this.sphere.center) > 45) return;

    // mirrored camera
    const rc = this.reflCam;
    rc.position.set(cp.x, 2 * level - cp.y, cp.z);
    const fwd = this.v2.set(0, 0, -1).applyQuaternion(cam.quaternion);
    fwd.y = -fwd.y;
    const up = this.up.set(0, 1, 0).applyQuaternion(cam.quaternion);
    up.y = -up.y;
    rc.up.copy(up);
    rc.lookAt(rc.position.x + fwd.x, rc.position.y + fwd.y, rc.position.z + fwd.z);
    rc.near = cam.near;
    rc.far = cam.far;
    rc.updateMatrixWorld();
    rc.projectionMatrix.copy(cam.projectionMatrix);
    rc.projectionMatrix.elements[8] *= -1;
    rc.projectionMatrix.elements[12] *= -1;

    // crop the projection to the puddle's rectangle in the reflection view
    this.pm.multiplyMatrices(rc.projectionMatrix, rc.matrixWorldInverse);
    let x0 = 1, x1 = -1, y0 = 1, y1 = -1;
    let behind = false;
    for (const c of this.corners) {
      const q = this.q.set(c.x, c.y, c.z, 1).applyMatrix4(this.pm);
      if (q.w <= 0.05) { behind = true; break; }
      const nx = q.x / q.w, ny = q.y / q.w;
      x0 = Math.min(x0, nx); x1 = Math.max(x1, nx); y0 = Math.min(y0, ny); y1 = Math.max(y1, ny);
    }
    if (behind) { x0 = -1; x1 = 1; y0 = -1; y1 = 1; }
    // a distant puddle covering a few dozen pixels is not worth a second scene pass: fade to the sky/env radiance
    const screenFrac = (Math.max(0, Math.min(1, x1) - Math.max(-1, x0)) * Math.max(0, Math.min(1, y1) - Math.max(-1, y0))) / 4;
    const reflMix = THREE.MathUtils.smoothstep(screenFrac, 0.0012, 0.004);
    if (reflMix <= 0) return;
    const mx = 0.04;
    x0 = Math.max(-1, x0 - mx); x1 = Math.min(1, x1 + mx); y0 = Math.max(-1, y0 - mx); y1 = Math.min(1, y1 + mx);
    if (x1 - x0 < 0.01 || y1 - y0 < 0.01) return;
    const sx = 2 / (x1 - x0), sy = 2 / (y1 - y0);
    this.crop.set(sx, 0, 0, -(x1 + x0) / (x1 - x0), 0, sy, 0, -(y1 + y0) / (y1 - y0), 0, 0, 1, 0, 0, 0, 0, 1);
    // Resolution follows the puddle's size on screen (about half the screen's pixel density by day, less at night when
    // every pixel pays for all the lamp / headlight shading; the ripples blur the image anyway), so a puddle in the
    // corner of the view costs a few thousand pixels, not the whole target.
    this.renderer.getDrawingBufferSize(this.bufSize);
    const dens = 0.55 - 0.2 * this.night;
    const vw = Math.max(16, Math.min(rt.width, Math.round(((x1 - x0) / 2) * this.bufSize.x * dens)));
    const vh = Math.max(16, Math.min(rt.height, Math.round(((y1 - y0) / 2) * this.bufSize.y * dens)));
    rt.viewport.set(0, 0, vw, vh);
    rt.scissor.set(0, 0, vw, vh);
    rt.scissorTest = true;
    this.reflScale.set(vw / rt.width, vh / rt.height, 0.5 / vw, 0.5 / vh);
    rc.projectionMatrix.premultiply(this.crop);
    rc.projectionMatrixInverse.copy(rc.projectionMatrix).invert();

    // texture matrix (world -> reflection uv)
    this.texMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    this.texMatrix.multiply(rc.projectionMatrix).multiply(rc.matrixWorldInverse);

    // oblique near plane = water plane (Lengyel)
    this.plane.set(this.up.set(0, 1, 0), -level);
    this.plane.applyMatrix4(rc.matrixWorldInverse);
    const clip = this.clip.set(this.plane.normal.x, this.plane.normal.y, this.plane.normal.z, this.plane.constant);
    const e = rc.projectionMatrix.elements;
    const q = this.q.set((Math.sign(clip.x) + e[8]) / e[0], (Math.sign(clip.y) + e[9]) / e[5], -1, (1 + e[10]) / e[14]);
    clip.multiplyScalar(2 / clip.dot(q));
    e[2] = clip.x;
    e[6] = clip.y;
    e[10] = clip.z + 1;
    e[14] = clip.w;
    rc.projectionMatrixInverse.copy(rc.projectionMatrix).invert();

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevShadow = r.shadowMap.autoUpdate;
    const prevXr = r.xr.enabled;
    r.xr.enabled = false;
    r.shadowMap.autoUpdate = false;
    this.mesh.visible = false;
    if (!this.skip) {
      this.skip = [];
      for (const name of ['grass', 'gate-markers']) {
        const o = this.scene.getObjectByName(name);
        if (o) this.skip.push(o);
      }
    }
    for (let i = 0; i < this.skip.length; i++) {
      this.skipVis[i] = this.skip[i].visible;
      this.skip[i].visible = false;
    }
    r.setRenderTarget(rt);
    r.state.buffers.depth.setMask(true);
    r.clear();
    r.render(this.scene, rc);
    r.setRenderTarget(prevTarget);
    for (let i = 0; i < this.skip.length; i++) this.skip[i].visible = this.skipVis[i];
    this.mesh.visible = true;
    r.shadowMap.autoUpdate = prevShadow;
    r.xr.enabled = prevXr;
    this.u.uReflMix.value = reflMix;
  }
}
