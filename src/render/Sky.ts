// Sky rendering: a precomputed atmosphere cube (re-rendered only when the sun/moon move), a full-screen-cost-free sky
// dome drawn after all opaque geometry (only fills empty pixels) that adds per-pixel sun disk, moon, stars and a
// drifting cloud layer, and an environment cube (sky + clouds + ground + garden-edge silhouettes) that is turned
// into scene.environment via PMREM. Owner: lighting-post.
import * as THREE from 'three';
import { ATMOSPHERE_GLSL } from './Atmosphere';

/** Uniforms shared (by reference) by every sky material. Written by Lighting. */
export interface SkyUniforms {
  [k: string]: THREE.IUniform;
  uSunDir: THREE.IUniform<THREE.Vector3>;
  uMoonDir: THREE.IUniform<THREE.Vector3>;
  /** dominant light direction (sun by day, moon by night) for cloud self-shadowing */
  uLightDir: THREE.IUniform<THREE.Vector3>;
  /** top-of-atmosphere irradiance used for sky radiance (already multiplied by the sky gain) */
  uSunE: THREE.IUniform<THREE.Vector3>;
  uMoonE: THREE.IUniform<THREE.Vector3>;
  uTurbidity: THREE.IUniform<number>;
  uMieG: THREE.IUniform<number>;
  uMultiScatter: THREE.IUniform<number>;
  uObserverAlt: THREE.IUniform<number>;
  uSkyCube: THREE.IUniform<THREE.Texture | null>;
  uNoise: THREE.IUniform<THREE.Texture>;
  /** sun disk radiance (RGB) and cos(angular radius) */
  uSunDisk: THREE.IUniform<THREE.Vector3>;
  uSunCos: THREE.IUniform<number>;
  uMoonDisk: THREE.IUniform<THREE.Vector3>;
  uMoonCos: THREE.IUniform<number>;
  uCloudCover: THREE.IUniform<number>;
  uCloudOffset: THREE.IUniform<THREE.Vector2>;
  /** light reaching the cloud layer from the sun / moon (RGB irradiance) and ambient sky light on the clouds */
  uCloudSun: THREE.IUniform<THREE.Vector3>;
  uCloudMoon: THREE.IUniform<THREE.Vector3>;
  uCloudAmbient: THREE.IUniform<THREE.Vector3>;
  uStars: THREE.IUniform<number>;
  uTime: THREE.IUniform<number>;
  /** radiance of the ground seen below the horizon (env) and of fence/tree silhouettes around the garden */
  uGround: THREE.IUniform<THREE.Vector3>;
  uSilhouette: THREE.IUniform<THREE.Vector3>;
  uSilhouetteLit: THREE.IUniform<THREE.Vector3>;
  /** haze colour used below the horizon on the dome */
  uHorizonHaze: THREE.IUniform<THREE.Vector3>;
  uLightPollution: THREE.IUniform<THREE.Vector3>;
  uNightFloor: THREE.IUniform<THREE.Vector3>;
  /** multiplier applied to the environment cube (normalisation; scene.environmentIntensity restores it) */
  uEnvScale: THREE.IUniform<number>;
}

export function createSkyUniforms(noise: THREE.Texture): SkyUniforms {
  const v3 = () => ({ value: new THREE.Vector3() });
  return {
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
    uLightDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunE: v3(),
    uMoonE: v3(),
    uTurbidity: { value: 2.5 },
    uMieG: { value: 0.8 },
    uMultiScatter: { value: 0.3 },
    uObserverAlt: { value: 0.2 },
    uSkyCube: { value: null },
    uNoise: { value: noise },
    uSunDisk: v3(),
    uSunCos: { value: Math.cos(0.0055) },
    uMoonDisk: v3(),
    uMoonCos: { value: Math.cos(0.013) },
    uCloudCover: { value: 0.3 },
    uCloudOffset: { value: new THREE.Vector2() },
    uCloudSun: v3(),
    uCloudMoon: v3(),
    uCloudAmbient: v3(),
    uStars: { value: 0 },
    uTime: { value: 0 },
    uGround: v3(),
    uSilhouette: v3(),
    uSilhouetteLit: v3(),
    uHorizonHaze: v3(),
    uLightPollution: v3(),
    uNightFloor: v3(),
    uEnvScale: { value: 1 },
  };
}

// ---- procedural tileable noise texture (RGBA8): R fbm, G/B warp noise, A fine noise --------------

function valueNoiseTile(size: number, period: number, seed: number, out: Float32Array, amp: number): void {
  const lat = new Float32Array(period * period);
  let s = seed >>> 0;
  for (let i = 0; i < lat.length; i++) {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    lat[i] = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const cell = size / period;
  for (let y = 0; y < size; y++) {
    const fy = y / cell;
    const iy = Math.floor(fy);
    let ty = fy - iy;
    ty = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
    const y0 = iy % period;
    const y1 = (iy + 1) % period;
    for (let x = 0; x < size; x++) {
      const fx = x / cell;
      const ix = Math.floor(fx);
      let tx = fx - ix;
      tx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
      const x0 = ix % period;
      const x1 = (ix + 1) % period;
      const a = lat[y0 * period + x0];
      const b = lat[y0 * period + x1];
      const c = lat[y1 * period + x0];
      const d = lat[y1 * period + x1];
      out[y * size + x] += amp * (a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty);
    }
  }
}

export function createNoiseTexture(size = 128): THREE.DataTexture {
  const ch = [new Float32Array(size * size), new Float32Array(size * size), new Float32Array(size * size), new Float32Array(size * size)];
  // R: 4-octave fbm, G/B: low-frequency warp fields, A: high-frequency detail
  valueNoiseTile(size, 4, 11, ch[0], 0.5);
  valueNoiseTile(size, 8, 12, ch[0], 0.25);
  valueNoiseTile(size, 16, 13, ch[0], 0.15);
  valueNoiseTile(size, 32, 14, ch[0], 0.1);
  valueNoiseTile(size, 4, 21, ch[1], 0.65);
  valueNoiseTile(size, 8, 22, ch[1], 0.35);
  valueNoiseTile(size, 4, 31, ch[2], 0.65);
  valueNoiseTile(size, 8, 32, ch[2], 0.35);
  valueNoiseTile(size, 16, 41, ch[3], 0.6);
  valueNoiseTile(size, 32, 42, ch[3], 0.4);
  const data = new Uint8Array(size * size * 4);
  for (let c = 0; c < 4; c++) {
    // normalise each channel to 0..1 (contrast stretch)
    const a = ch[c];
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < a.length; i++) {
      if (a[i] < lo) lo = a[i];
      if (a[i] > hi) hi = a[i];
    }
    const k = 1 / Math.max(hi - lo, 1e-6);
    for (let i = 0; i < a.length; i++) data[i * 4 + c] = Math.round((a[i] - lo) * k * 255);
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.name = 'sky.noise';
  tex.needsUpdate = true;
  return tex;
}

// ---- GLSL -------------------------------------------------------------------------------------

const UNIFORMS_GLSL = /* glsl */ `
uniform vec3 uSunDir, uMoonDir, uLightDir, uSunE, uMoonE;
uniform float uTurbidity, uMieG, uMultiScatter, uObserverAlt;
uniform samplerCube uSkyCube;
uniform sampler2D uNoise;
uniform vec3 uSunDisk, uMoonDisk;
uniform float uSunCos, uMoonCos;
uniform float uCloudCover;
uniform vec2 uCloudOffset;
uniform vec3 uCloudSun, uCloudMoon, uCloudAmbient;
uniform float uStars, uTime;
uniform vec3 uGround, uSilhouette, uSilhouetteLit, uHorizonHaze, uLightPollution, uNightFloor;
uniform float uEnvScale;
`;

const COMMON_GLSL = /* glsl */ `
float s_hash13(vec3 p3) {
  p3 = fract(p3 * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}
float s_hg(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (12.566370 * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}
// ---- clouds: one thin layer at ~1.6 km, lit by sun + moon with cheap self-shadowing --------------
float c_fbm(vec2 p, float lod) {
  float s = 0.0;
  float a = 0.5;
  const mat2 R = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    s += a * textureLod(uNoise, p, lod).r;
    p = R * p * 2.07 + 0.137;
    a *= 0.5;
  }
  return s / 0.9375;
}
float c_density(vec2 km, float lod) {
  vec2 q = km * 0.055 + uCloudOffset;
  vec2 w = vec2(textureLod(uNoise, q * 0.31, lod).g, textureLod(uNoise, q * 0.31 + 0.37, lod).b) - 0.5;
  float n = c_fbm(q + w * 0.45, lod);
  // large-scale coverage modulation so clouds come in groups
  float big = textureLod(uNoise, q * 0.07 + 0.11, lod).g;
  float cov = clamp(uCloudCover * (0.55 + 0.9 * big), 0.0, 1.0);
  return smoothstep(1.0 - cov, 1.0 - cov + 0.32, n);
}
// returns premultiplied cloud colour (rgb) and opacity (a)
vec4 c_clouds(vec3 d, float lodBias) {
  if (uCloudCover <= 0.001 || d.y <= 0.004) return vec4(0.0);
  const float H = 1.6;
  float t = H / max(d.y, 0.004);
  vec2 p = d.xz * t;
  float lod = clamp(log2(t / 2.0) * 0.9 + lodBias, 0.0, 6.0);
  float dens = c_density(p, lod);
  if (dens <= 0.002) return vec4(0.0);
  // self-shadowing towards the dominant light
  vec2 ld = uLightDir.xz;
  float ll = length(ld);
  ld = ll > 1e-4 ? ld / ll : vec2(0.0, 1.0);
  float sh = c_density(p + ld * 0.45, lod) + 0.7 * c_density(p + ld * 1.2, lod);
  float trans = exp(-sh * 1.6 - dens * 0.6);
  float powder = 1.0 - exp(-dens * 3.0);
  float nuS = dot(d, uSunDir);
  float nuM = dot(d, uMoonDir);
  float phS = 0.6 * s_hg(nuS, 0.6) + 0.4 * s_hg(nuS, -0.2);
  float phM = 0.6 * s_hg(nuM, 0.6) + 0.4 * s_hg(nuM, -0.2);
  vec3 direct = (uCloudSun * phS + uCloudMoon * phM) * 12.566370 * (trans * 0.85 + 0.15) * mix(0.6, 1.0, powder);
  vec3 amb = uCloudAmbient * (1.05 - 0.45 * dens);
  vec3 col = (direct + amb) * 0.9;
  float alpha = clamp(dens * 1.25, 0.0, 1.0) * smoothstep(0.012, 0.12, d.y);
  // aerial perspective: far clouds dissolve into the sky
  alpha *= exp(-t / 30.0);
  return vec4(col * alpha, alpha);
}
`;

// Atmosphere into the sky cube (no clouds / sun disk): background base + env base.
const SKYCUBE_FRAG = /* glsl */ `
${UNIFORMS_GLSL}
${ATMOSPHERE_GLSL}
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  // keep the horizon continuous: below the horizon reuse a direction just above it (haze is added later)
  vec3 dd = d;
  dd.y = max(dd.y, 0.0015);
  dd = normalize(dd);
  vec3 tr;
  vec3 L = a_skyRadiance(dd, uSunDir, uSunE, uMoonDir, uMoonE, tr);
  // light pollution glow (town to the south-east) + airglow floor
  float az = atan(dd.x, -dd.z);
  float lpAz = 0.55 + 0.45 * cos(az - 2.3);
  L += uLightPollution * lpAz * exp(-dd.y * 9.0) + uNightFloor * (0.6 + 0.4 * (1.0 - dd.y));
  gl_FragColor = vec4(L, 1.0);
}
`;

const CUBE_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// Environment: sky cube + clouds + ground + garden-edge silhouettes (fence, hedges, trees). No sun disk: the
// DirectionalLight provides the sun's specular.
const ENV_FRAG = /* glsl */ `
${UNIFORMS_GLSL}
${COMMON_GLSL}
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  vec3 sky = textureLod(uSkyCube, d, 0.0).rgb;
  vec4 cl = c_clouds(d, 1.0);
  sky = sky * (1.0 - cl.a) + cl.rgb;
  float az = atan(d.x, -d.z);
  // silhouette of the garden's surroundings: fence (~10 deg) + hedges/trees with a ragged top
  float n1 = textureLod(uNoise, vec2(az * 0.318, 0.13), 0.0).r;
  float n2 = textureLod(uNoise, vec2(az * 1.27, 0.61), 0.0).a;
  float top = 0.10 + 0.22 * pow(n1, 2.0) + 0.05 * n2;
  float el = asin(clamp(d.y, -1.0, 1.0));
  // silhouette side facing the sun is lit
  vec2 lh = uLightDir.xz;
  float facing = clamp(-dot(normalize(d.xz + 1e-5), normalize(lh + 1e-5)), 0.0, 1.0);
  vec3 sil = uSilhouette + uSilhouetteLit * facing;
  vec3 col = sky;
  float silMask = smoothstep(top + 0.012, top - 0.012, el);
  col = mix(col, sil, silMask);
  // ground below the horizon
  float g = smoothstep(0.02, -0.06, d.y);
  col = mix(col, uGround, g);
  gl_FragColor = vec4(col * uEnvScale, 1.0);
}
`;

const DOME_VERT = /* glsl */ `
varying vec3 vWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
  gl_Position.z = gl_Position.w * 0.999999;
}
`;

const DOME_FRAG = /* glsl */ `
${UNIFORMS_GLSL}
${COMMON_GLSL}
varying vec3 vWorldPos;

vec3 starField(vec3 d, float pixAng) {
  vec3 a = abs(d);
  vec2 uv;
  float fid;
  if (a.x >= a.y && a.x >= a.z) { uv = d.yz / a.x; fid = d.x > 0.0 ? 0.0 : 1.0; }
  else if (a.y >= a.z) { uv = d.xz / a.y; fid = d.y > 0.0 ? 2.0 : 3.0; }
  else { uv = d.xy / a.z; fid = d.z > 0.0 ? 4.0 : 5.0; }
  const float CELLS = 170.0;
  vec2 g = (uv * 0.5 + 0.5) * CELLS;
  // pixel footprint in cell units from the (seam-free) direction derivative
  float footprint = max(pixAng * CELLS * 0.5, 1e-4);
  vec2 cell = floor(g);
  vec2 f = g - cell;
  vec3 seed = vec3(cell, fid * 17.0);
  float h = s_hash13(seed);
  if (h > 0.22) return vec3(0.0);
  vec2 c = vec2(s_hash13(seed + 7.1), s_hash13(seed + 13.7)) * 0.6 + 0.2;
  float m = s_hash13(seed + 21.3);
  float mag = pow(m, 16.0) * 30.0 + pow(m, 4.0) * 1.2 + 0.05;
  float dist = length(f - c) / footprint;
  float core = exp(-dist * dist * 1.6);
  float tw = 0.7 + 0.3 * sin(uTime * (1.7 + 4.0 * h) + h * 91.0);
  float tc = s_hash13(seed + 3.3);
  vec3 col = mix(vec3(1.0, 0.72, 0.5), vec3(0.72, 0.84, 1.0), tc);
  col = mix(col, vec3(1.0), 0.5);
  return col * mag * core * tw;
}

// soft disk (1 inside, 0 outside) with an elliptical footprint, for the lunar maria
float m_blob(vec2 q, vec2 c, vec2 r) {
  vec2 e = (q - c) / r;
  return 1.0 - smoothstep(0.25, 1.0, dot(e, e));
}
// albedo of the lunar near side as seen from the northern hemisphere (disk coordinates: x right, y up, radius 1):
// the dark basins of the "man in the moon" (noise-warped so their shores are ragged and they run into each other),
// mottled highlands, bright ray craters
float moonAlbedo(vec2 q) {
  vec2 w = vec2(textureLod(uNoise, q * 0.55 + vec2(0.71, 0.13), 0.0).g, textureLod(uNoise, q * 0.55 + vec2(0.29, 0.83), 0.0).b) - 0.5;
  vec2 p = q + w * 0.3;
  float m = 0.0;
  m += m_blob(p, vec2(-0.34, 0.40), vec2(0.40, 0.35));  // Imbrium
  m += m_blob(p, vec2(0.14, 0.38), vec2(0.25, 0.24));   // Serenitatis
  m += m_blob(p, vec2(0.32, 0.06), vec2(0.32, 0.26));   // Tranquillitatis
  m += m_blob(p, vec2(0.72, 0.30), vec2(0.15, 0.13));   // Crisium
  m += m_blob(p, vec2(0.54, -0.24), vec2(0.17, 0.24));  // Fecunditatis
  m += m_blob(p, vec2(0.29, -0.27), vec2(0.13, 0.12));  // Nectaris
  m += m_blob(p, vec2(-0.62, 0.0), vec2(0.35, 0.61));   // Procellarum
  m += m_blob(p, vec2(-0.22, -0.34), vec2(0.26, 0.19)); // Nubium / Cognitum
  m += m_blob(p, vec2(-0.50, -0.45), vec2(0.13, 0.12)); // Humorum
  m += m_blob(p, vec2(-0.05, 0.76), vec2(0.54, 0.11));  // Frigoris
  m += m_blob(p, vec2(-0.02, 0.15), vec2(0.18, 0.14));  // Vaporum / Medii
  float n1 = textureLod(uNoise, q * 0.8 + vec2(0.31, 0.57), 0.0).r;
  float n2 = textureLod(uNoise, q * 1.7 + vec2(0.11, 0.23), 0.0).a;
  m = clamp(m * (0.45 + 0.9 * n1), 0.0, 1.0);
  float alb = mix(1.0, 0.52, m) * (0.82 + 0.18 * n2);
  // Tycho and Copernicus with a hint of their ray systems
  float ty = length(q - vec2(-0.12, -0.74));
  float co = length(q - vec2(-0.32, 0.10));
  alb += 0.35 * exp(-ty * ty * 900.0) + 0.08 * exp(-ty * 9.0) + 0.25 * exp(-co * co * 1400.0) + 0.05 * exp(-co * 12.0);
  return alb;
}

vec3 milkyWay(vec3 d) {
  const vec3 N = normalize(vec3(0.35, 0.42, 0.84));
  float b = dot(d, N);
  float band = exp(-b * b / 0.025);
  vec2 p = vec2(atan(d.x, d.z) * 0.6, b * 2.0);
  float n = textureLod(uNoise, p * 0.9 + 0.2, 0.0).r * textureLod(uNoise, p * 2.3 + 0.7, 0.0).a;
  return vec3(0.75, 0.8, 1.0) * band * (0.25 + 1.6 * n * n);
}

void main() {
  vec3 d = normalize(vWorldPos - cameraPosition);
  // angular size of a pixel (radians); derivatives taken in uniform control flow
  float pixAng = max(length(fwidth(d)), 1e-6);
  vec3 sky = textureLod(uSkyCube, d, 0.0).rgb;
  float lum = dot(sky, vec3(0.2126, 0.7152, 0.0722));
  vec3 col = sky;
  float above = smoothstep(-0.004, 0.006, d.y);

  // stars + milky way (fade with sky brightness and towards the horizon)
  if (uStars > 0.001) {
    float vis = uStars * (1.0 - smoothstep(0.0004, 0.012, lum)) * smoothstep(0.0, 0.18, d.y);
    if (vis > 0.001) col += (starField(d, pixAng) * 0.01 + milkyWay(d) * 0.0016) * vis;
  }
  // moon
  float cm = dot(d, uMoonDir);
  if (cm > uMoonCos - 0.002) {
    float sinR = sqrt(1.0 - uMoonCos * uMoonCos);
    vec3 right = normalize(cross(uMoonDir, vec3(0.0, 1.0, 0.0)));
    vec3 up = cross(right, uMoonDir);
    vec2 q = vec2(dot(d, right), dot(d, up)) / sinR;
    float r = length(q);
    float aa = max(pixAng / sinR, 1e-3);
    float mask = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
    vec3 n = vec3(q, sqrt(max(0.0, 1.0 - r * r)));
    vec3 L = vec3(dot(uSunDir, right), dot(uSunDir, up), -dot(uSunDir, uMoonDir));
    float lit = smoothstep(-0.04, 0.12, dot(n, normalize(L)));
    // maria + ray craters, mild limb darkening (the full moon is nearly flat-lit)
    float alb = moonAlbedo(q);
    vec3 moonCol = uMoonDisk * (lit * alb * (1.0 - 0.3 * (1.0 - n.z)) + 0.012);
    col = mix(col, moonCol + sky * 0.25, mask * above);
  }
  // sun disk with limb darkening + tight aureole
  float cs = dot(d, uSunDir);
  if (cs > uSunCos - 0.0005) {
    float sinR = sqrt(1.0 - uSunCos * uSunCos);
    float r = sqrt(max(0.0, 1.0 - cs * cs)) / sinR;
    float aa = max(pixAng / sinR, 1e-3);
    float mask = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
    float mu = sqrt(max(0.0, 1.0 - r * r));
    float limb = 1.0 - 0.6 * (1.0 - mu) - 0.15 * (1.0 - mu) * (1.0 - mu);
    col += uSunDisk * limb * mask * above;
  }
  float ang = acos(clamp(cs, -1.0, 1.0));
  col += uSunDisk * 2.5e-5 * exp(-ang * 70.0) * above;

  // clouds in front of everything
  vec4 cl = c_clouds(d, 0.0);
  col = col * (1.0 - cl.a) + cl.rgb;

  // below the horizon: hazy distant land fading into the ground colour (normally hidden by the surroundings)
  float below = smoothstep(0.0, -0.03, d.y);
  vec3 land = mix(uHorizonHaze, uGround, smoothstep(-0.02, -0.35, d.y));
  col = mix(col, land, below);
  gl_FragColor = vec4(col, 1.0);
}
`;

export function createSkyCubeMaterial(u: SkyUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'sky.atmosphere',
    uniforms: u,
    vertexShader: CUBE_VERT,
    fragmentShader: SKYCUBE_FRAG,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
}

export function createEnvMaterial(u: SkyUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'sky.env',
    uniforms: u,
    vertexShader: CUBE_VERT,
    fragmentShader: ENV_FRAG,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
}

export function createDomeMaterial(u: SkyUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'sky.dome',
    uniforms: u,
    vertexShader: DOME_VERT,
    fragmentShader: DOME_FRAG,
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
}

const _camPos = new THREE.Vector3();

/** Sky dome mesh: follows whichever camera renders it, drawn after all opaque objects (renderOrder). */
export function createDome(material: THREE.ShaderMaterial): THREE.Mesh {
  const geo = new THREE.IcosahedronGeometry(100, 3);
  const dome = new THREE.Mesh(geo, material);
  dome.name = 'sky.dome';
  dome.frustumCulled = false;
  dome.renderOrder = 1e6;
  dome.matrixAutoUpdate = false;
  dome.castShadow = false;
  dome.receiveShadow = false;
  dome.onBeforeRender = (_r, _s, camera) => {
    _camPos.setFromMatrixPosition(camera.matrixWorld);
    dome.matrixWorld.makeTranslation(_camPos.x, _camPos.y, _camPos.z);
  };
  return dome;
}

/** Renders a material into all 6 faces of a cube render target (box around a CubeCamera at the origin). */
export class CubeBaker {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.CubeCamera;
  private readonly box: THREE.Mesh;

  constructor(readonly target: THREE.WebGLCubeRenderTarget) {
    this.camera = new THREE.CubeCamera(0.1, 10, target);
    this.box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), undefined);
    this.box.frustumCulled = false;
    this.scene.add(this.box, this.camera);
    this.scene.matrixWorldAutoUpdate = true;
  }

  bake(renderer: THREE.WebGLRenderer, material: THREE.Material): void {
    this.box.material = material;
    const ac = renderer.autoClear;
    renderer.autoClear = true;
    this.camera.update(renderer, this.scene);
    renderer.autoClear = ac;
  }
}
