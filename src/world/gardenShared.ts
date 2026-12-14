// Shared garden shader plumbing: wind sway, impact shake and "car pushes through vegetation" displacement,
// foliage lighting (wrap diffuse + translucency), plus material patch helpers used by every scenery builder.
// Owner: garden agent.
import * as THREE from 'three';
import { MAX_FOLIAGE } from './scenery';

/** One independent shake slot per tree or bush. */
export const NSHAKE = MAX_FOLIAGE;

export interface GardenUniforms {
  [k: string]: THREE.IUniform;
  uTime: THREE.IUniform<number>;
  /** x,z wind direction, z strength (0..1.5), w gustiness */
  uWind: THREE.IUniform<THREE.Vector4>;
  /** car centre x,y,z + push radius (w = 0 disables) */
  uCar: THREE.IUniform<THREE.Vector4>;
  /** car velocity x,z, speed, unused */
  uCarVel: THREE.IUniform<THREE.Vector4>;
  /** per object: amplitude, dirX, dirZ, start time */
  uShake: THREE.IUniform<THREE.Vector4[]>;
  /** 0 day .. 1 night */
  uNight: THREE.IUniform<number>;
}

export function makeGardenUniforms(): GardenUniforms {
  const shake: THREE.Vector4[] = [];
  for (let i = 0; i < NSHAKE; i++) shake.push(new THREE.Vector4(0, 1, 0, -100));
  return {
    uTime: { value: 0 },
    uWind: { value: new THREE.Vector4(0.8, 0.6, 0.6, 0.5) },
    uCar: { value: new THREE.Vector4(0, -100, 0, 0) },
    uCarVel: { value: new THREE.Vector4(0, 0, 0, 0) },
    uShake: { value: shake },
    uNight: { value: 0 },
  };
}

/**
 * Vertex-side GLSL. aSway: x = bend weight 0..1 (0 = rigid base), y = phase 0..1, z = shake index (-1 none),
 * w = leaf flutter 0..1.
 */
export const SWAY_GLSL = /* glsl */ `
uniform float uTime;
uniform vec4 uWind;
uniform vec4 uCar;
uniform vec4 uCarVel;
uniform vec4 uShake[${NSHAKE}];
attribute vec4 aSway;

vec3 gardenSway(vec3 wp, vec4 sw, float extraPhase) {
  float t = uTime;
  vec2 wd = uWind.xy;
  float str = uWind.z;
  float ph = (sw.y + extraPhase) * 6.2831853;
  float w = sw.x * sw.x;
  // gust fronts travelling across the garden
  float gust = 0.5 + 0.5 * sin(t * 0.55 - dot(wp.xz, wd) * 0.28);
  gust = gust * gust;
  float lean = str * (0.45 + 0.75 * uWind.w * gust);
  float osc = sin(t * 1.15 + ph) * 0.55 + sin(t * 2.3 + ph * 1.7) * 0.3 + sin(t * 0.37 + ph * 0.3) * 0.4;
  vec3 off = vec3(wd.x, 0.0, wd.y) * w * lean * (0.55 + osc * 0.6);
  off.y -= w * lean * 0.08;
  // leaf / twig flutter
  float fl = sw.w * (0.3 + str) * (0.5 + gust);
  off += vec3(sin(t * 7.3 + ph * 5.0 + wp.y * 2.1), 0.7 * sin(t * 9.7 + ph * 7.0), cos(t * 6.1 + ph * 3.0 + wp.x * 1.7)) * 0.018 * fl;
  // impact / contact shake (damped oscillation driven from the CPU)
  int si = int(sw.z + 0.5);
  if (sw.z > -0.5) {
    vec4 s = uShake[si];
    if (s.x > 0.0005) {
      float tt = max(t - s.w, 0.0);
      float k = sin(tt * 13.0 + ph * 0.6);
      vec3 rnd = vec3(sin(tt * 23.0 + ph * 9.0), 0.4 * sin(tt * 19.0 + ph * 4.0), cos(tt * 21.0 + ph * 7.0));
      off += (vec3(s.y, 0.0, s.z) * k * (0.35 + w) + rnd * (0.25 * w + 0.6 * sw.w)) * s.x;
    }
  }
  return off;
}

// the car parts vegetation it drives through: anything inside the car's footprint is moved out to its edge
vec3 gardenPush(vec3 wp, float bend) {
  if (uCar.w <= 0.0) return vec3(0.0);
  vec2 vdir = uCarVel.z > 0.05 ? uCarVel.xy / uCarVel.z : vec2(0.0);
  vec2 d = wp.xz - uCar.xz;
  float along = dot(d, vdir);
  vec2 dd = d - vdir * along * 0.4;
  float dist = length(dd);
  float r = uCar.w;
  float hf = 1.0 - smoothstep(uCar.y + 0.1, uCar.y + 0.5, wp.y);
  float amt = (max(r - dist, 0.0) + 0.25 * r * (1.0 - smoothstep(r, r * 1.8, dist))) * hf;
  if (amt <= 0.0) return vec3(0.0);
  vec2 dir = dist > 1e-4 ? dd / dist : vec2(1.0, 0.0);
  dir = normalize(dir + vdir * min(uCarVel.z, 4.0) * 0.1);
  return vec3(dir.x, -0.3, dir.y) * amt * bend;
}
`;

/** Foliage lighting: wrapped diffuse, softened specular, back-light translucency (respects shadows). */
const FOLIAGE_LIGHT_GLSL = /* glsl */ `
void RE_Direct_Foliage( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  float ndl = dot( geometryNormal, directLight.direction );
  float wrapD = saturate( ( ndl + FOLIAGE_WRAP ) / ( 1.0 + FOLIAGE_WRAP ) );
  reflectedLight.directDiffuse += wrapD * directLight.color * BRDF_Lambert( material.diffuseContribution );
  reflectedLight.directSpecular += saturate( ndl ) * directLight.color * BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material ) * 0.6;
  float vl = pow( saturate( dot( geometryViewDir, - directLight.direction ) ), 3.0 );
  float back = saturate( - ndl );
  reflectedLight.directDiffuse += directLight.color * material.diffuseContribution * FOLIAGE_TRANSL * ( 0.4 * back + vl );
}
`;

export interface PatchOptions {
  /** apply wind/shake (needs aSway attribute) */
  sway?: boolean;
  /** apply car push displacement */
  push?: boolean;
  /** extra per-instance phase from the instance origin (instanced meshes) */
  instancePhase?: boolean;
  /** foliage lighting + no back-face normal flip */
  foliage?: boolean;
  /** wrap amount for foliage diffuse */
  wrap?: number;
  /** translucency strength */
  translucency?: number;
  /** multiplier on indirect diffuse for foliage */
  ambientBoost?: number;
  /** atlas size in texels: boosts alpha in smaller mips so alpha-tested cards don't thin out */
  mipAlpha?: [number, number];
  /** extra code key */
  key?: string;
  /** additional fragment hook injected right before <lights_fragment_begin> */
  fragmentPreLights?: string;
  /** extra fragment declarations */
  fragmentPars?: string;
  /** extra uniforms */
  uniforms?: Record<string, THREE.IUniform>;
  /** extra vertex declarations */
  vertexPars?: string;
  /** vertex code appended after <begin_vertex> (after displacement); `transformed` is local position */
  vertexMain?: string;
  /** fragment code appended after <color_fragment> */
  fragmentColor?: string;
  /** arbitrary fragment replacements [search, replacement] applied last */
  fragReplace?: Array<[string, string]>;
}

function vertexPatch(src: string, opts: PatchOptions): string {
  if (!opts.sway && !opts.push) return src;
  src = src.replace('#include <common>', `#include <common>\n${SWAY_GLSL}`);
  const body = /* glsl */ `#include <begin_vertex>
  {
    #ifdef USE_INSTANCING
      mat4 gIM = modelMatrix * instanceMatrix;
    #else
      mat4 gIM = modelMatrix;
    #endif
    vec3 gwp = (gIM * vec4(transformed, 1.0)).xyz;
    float gExtra = 0.0;
    ${opts.instancePhase ? 'gExtra = fract(sin(dot(gIM[3].xz, vec2(12.9898, 78.233))) * 43758.5453);' : ''}
    vec3 goff = vec3(0.0);
    ${opts.sway ? 'goff += gardenSway(gwp, aSway, gExtra);' : ''}
    ${opts.push ? 'goff += gardenPush(gwp, aSway.x);' : ''}
    transformed += inverse(mat3(gIM)) * goff;
  }`;
  return src.replace('#include <begin_vertex>', body);
}

function mipAlphaPatch(src: string, size: [number, number]): string {
  return src.replace(
    '#include <alphatest_fragment>',
    `#ifdef USE_MAP
    {
      vec2 gTs = vMapUv * vec2(${size[0].toFixed(1)}, ${size[1].toFixed(1)});
      vec2 gdx = dFdx(gTs), gdy = dFdy(gTs);
      float gLod = 0.5 * log2(max(max(dot(gdx, gdx), dot(gdy, gdy)), 1e-8));
      diffuseColor.a *= 1.0 + max(gLod, 0.0) * 0.28;
    }
    #endif
    #include <alphatest_fragment>`,
  );
}

/** Patch a MeshStandardMaterial / MeshPhysicalMaterial in place. */
export function patchMaterial(mat: THREE.Material, u: GardenUniforms, opts: PatchOptions): void {
  const key = `garden:${opts.sway ? 's' : ''}${opts.push ? 'p' : ''}${opts.instancePhase ? 'i' : ''}${opts.foliage ? 'f' : ''}${opts.wrap ?? ''}${opts.translucency ?? ''}${opts.mipAlpha ? opts.mipAlpha[0] : ''}:${opts.key ?? ''}`;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    if (opts.uniforms) Object.assign(shader.uniforms, opts.uniforms);
    let vs = vertexPatch(shader.vertexShader, opts);
    if (opts.vertexPars) vs = vs.replace('#include <common>', `#include <common>\n${opts.vertexPars}`);
    if (opts.vertexMain) vs = vs.replace('#include <project_vertex>', `${opts.vertexMain}\n#include <project_vertex>`);
    shader.vertexShader = vs;
    let fs = shader.fragmentShader;
    if (opts.fragmentColor) fs = fs.replace('#include <color_fragment>', `#include <color_fragment>\n${opts.fragmentColor}`);
    if (opts.fragmentPars) fs = fs.replace('#include <common>', `#include <common>\n${opts.fragmentPars}`);
    if (opts.mipAlpha) fs = mipAlphaPatch(fs, opts.mipAlpha);
    if (opts.foliage) {
      fs = fs.replace(
        '#include <lights_physical_pars_fragment>',
        `#include <lights_physical_pars_fragment>\n#define FOLIAGE_WRAP ${(opts.wrap ?? 0.5).toFixed(3)}\n#define FOLIAGE_TRANSL ${(opts.translucency ?? 0.35).toFixed(3)}\n${FOLIAGE_LIGHT_GLSL}`,
      );
      fs = fs.replace(
        '#include <normal_fragment_begin>',
        '#include <normal_fragment_begin>\n  normal = normalize( vNormal );\n  nonPerturbedNormal = normal;',
      );
      fs = fs.replace('#include <lights_fragment_begin>', '#undef RE_Direct\n#define RE_Direct RE_Direct_Foliage\n#include <lights_fragment_begin>');
      // skylight reaches leaves from both sides and scatters inside the canopy
      fs = fs.replace('#include <lights_fragment_end>', `#include <lights_fragment_end>\n  reflectedLight.indirectDiffuse *= ${(opts.ambientBoost ?? 1.6).toFixed(2)};`);
    }
    if (opts.fragmentPreLights) fs = fs.replace('#include <lights_fragment_begin>', `${opts.fragmentPreLights}\n#include <lights_fragment_begin>`);
    if (opts.fragReplace) for (const [a, b] of opts.fragReplace) fs = fs.replace(a, b);
    shader.fragmentShader = fs;
  };
  mat.customProgramCacheKey = () => key;
}

/** Depth material for shadows of displaced / alpha-tested geometry (map + alphaTest are copied by three). */
export function makeDepthMaterial(u: GardenUniforms, opts: PatchOptions): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  const key = `gardenDepth:${opts.sway ? 's' : ''}${opts.push ? 'p' : ''}${opts.instancePhase ? 'i' : ''}${opts.mipAlpha ? opts.mipAlpha[0] : ''}`;
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    // push casters slightly away from the light: double-sided cards otherwise self-shadow (acne)
    shader.vertexShader = vertexPatch(shader.vertexShader, opts).replace(
      '#include <project_vertex>', '#include <project_vertex>\n  gl_Position.z += 0.0015 * gl_Position.w;');
    if (opts.mipAlpha) shader.fragmentShader = mipAlphaPatch(shader.fragmentShader, opts.mipAlpha);
  };
  m.customProgramCacheKey = () => key;
  return m;
}

/** Ground height helper: inside the simulated garden use the live ground, outside assume y = 0. */
export interface HeightSource {
  heightAt(x: number, z: number): number;
}

/** Linear <- sRGB for colour constants written as hex. */
export function srgb(hex: number): THREE.Color {
  return new THREE.Color().setHex(hex, THREE.SRGBColorSpace);
}
