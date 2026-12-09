// Physically based clear-sky model shared by the CPU (light colours, fog, ambient, exposure) and the GPU (sky dome,
// environment cube). Single scattering (Rayleigh + Mie + ozone absorption) along the view ray with analytic
// (Chapman-function) optical depth towards the light, plus a cheap isotropic multiple-scattering term.
// Units: kilometres for the planet, light quantities are relative (1 = top-of-atmosphere irradiance of the light).
// Owner: lighting-post.

export const EARTH_R = 6360.0;
export const ATMO_R = 6440.0;
const HR = 8.0; // Rayleigh scale height (km)
const HM = 1.2; // Mie scale height (km)
const OZONE_C = 25.0; // ozone layer centre altitude (km)
const OZONE_W = 15.0; // equivalent thickness (km) of the tent profile
/** Rayleigh scattering coefficients (1/km) for R, G, B */
export const BETA_R: readonly [number, number, number] = [5.802e-3, 13.558e-3, 33.1e-3];
/** ozone absorption (1/km) */
export const BETA_O: readonly [number, number, number] = [0.65e-3, 1.881e-3, 0.085e-3];
/** base Mie scattering (1/km); multiplied by turbidity */
export const BETA_M = 3.996e-3;
export const MIE_EXT = 1.11;

export interface AtmosphereParams {
  /** aerosol multiplier (1 = very clean air, 2..4 = typical suburban haze) */
  turbidity: number;
  /** Mie anisotropy */
  mieG: number;
  /** strength of the isotropic multiple-scattering approximation */
  multiScatter: number;
  /** observer altitude (km) */
  observerAlt: number;
}

export const DEFAULT_ATMOSPHERE: AtmosphereParams = {
  turbidity: 6.0,
  mieG: 0.8,
  multiScatter: 0.32,
  observerAlt: 0.25,
};

// ---------------------------------------------------------------------------------------------
// CPU implementation (float64). Mirrors ATMOSPHERE_GLSL exactly.
// ---------------------------------------------------------------------------------------------

/** exp(-h) * Chapman(X + h, chi) approximation (Schüler 2012). X = R/H, h = alt/H. */
function chH(X: number, h: number, coschi: number): number {
  const c = Math.sqrt(X + h);
  if (coschi >= 0) return (c / (c * coschi + 1)) * Math.exp(-h);
  const x0 = Math.sqrt(Math.max(0, 1 - coschi * coschi)) * (X + h);
  const c0 = Math.sqrt(x0);
  return 2 * c0 * Math.exp(X - x0) - (c / (1 - c * coschi)) * Math.exp(-h);
}

/** Does a ray from radius r with cos-zenith mu hit the planet? */
function hitsGround(r: number, mu: number): boolean {
  return mu < 0 && r * r * (mu * mu - 1) + EARTH_R * EARTH_R >= 0;
}

/** Optical depth (Rayleigh-density, Mie-density, ozone path) from radius r along cos-zenith mu to space. */
function opticalDepthToSpace(r: number, mu: number, out: Float64Array): void {
  const h = Math.max(r - EARTH_R, 0);
  out[0] = HR * chH(EARTH_R / HR, h / HR, mu);
  out[1] = HM * chH(EARTH_R / HM, h / HM, mu);
  // ozone: thin shell at OZONE_C, path length ~ thickness / cos(zenith at the shell)
  const rs = EARTH_R + OZONE_C;
  const s = (r / rs) * Math.sqrt(Math.max(0, 1 - mu * mu));
  const muS = Math.sqrt(Math.max(1e-4, 1 - s * s));
  out[2] = h < OZONE_C ? OZONE_W / Math.max(muS, 0.03) : 0;
}

const _od = new Float64Array(3);

/** Transmittance (RGB) from altitude `alt` km towards a direction with cos-zenith mu. */
export function transmittance(alt: number, mu: number, turbidity: number, out: number[]): number[] {
  const r = EARTH_R + alt;
  if (hitsGround(r, mu)) {
    out[0] = out[1] = out[2] = 0;
    return out;
  }
  opticalDepthToSpace(r, mu, _od);
  const bm = BETA_M * turbidity * MIE_EXT;
  for (let c = 0; c < 3; c++) out[c] = Math.exp(-(BETA_R[c] * _od[0] + bm * _od[1] + BETA_O[c] * _od[2]));
  return out;
}

function phaseR(nu: number): number {
  return (3 / (16 * Math.PI)) * (1 + nu * nu);
}
function phaseM(nu: number, g: number): number {
  // Cornette-Shanks
  const g2 = g * g;
  return ((3 / (8 * Math.PI)) * ((1 - g2) * (1 + nu * nu))) / ((2 + g2) * Math.pow(1 + g2 - 2 * g * nu, 1.5));
}

const VIEW_STEPS = 24;

/**
 * In-scattered radiance (RGB) seen from the observer in unit direction (dx, dy, dz) (y up), lit by a light of
 * top-of-atmosphere irradiance `e` (RGB) from unit direction l (towards the light). Accumulates into `out`.
 */
export function skyRadiance(
  dx: number, dy: number, dz: number,
  lx: number, ly: number, lz: number,
  e: readonly number[],
  p: AtmosphereParams,
  out: number[],
): void {
  const r0 = EARTH_R + p.observerAlt;
  const mu = dy;
  const nu = dx * lx + dy * ly + dz * lz;
  const muS = ly;
  // ray length: to the ground or to the top of the atmosphere
  let tMax: number;
  const discTop = r0 * r0 * (mu * mu - 1) + ATMO_R * ATMO_R;
  tMax = -r0 * mu + Math.sqrt(Math.max(discTop, 0));
  if (hitsGround(r0, mu)) {
    const discG = r0 * r0 * (mu * mu - 1) + EARTH_R * EARTH_R;
    tMax = -r0 * mu - Math.sqrt(Math.max(discG, 0));
  }
  const bm = BETA_M * p.turbidity;
  const bme = bm * MIE_EXT;
  let odR = 0, odM = 0, odO = 0;
  let sR0 = 0, sR1 = 0, sR2 = 0, sM0 = 0, sM1 = 0, sM2 = 0, ms0 = 0, ms1 = 0, ms2 = 0;
  let tPrev = 0;
  for (let i = 0; i < VIEW_STEPS; i++) {
    const a = (i + 1) / VIEW_STEPS;
    const t1 = tMax * a * a;
    const ds = t1 - tPrev;
    const t = 0.5 * (t1 + tPrev);
    tPrev = t1;
    const r = Math.sqrt(r0 * r0 + t * t + 2 * r0 * mu * t);
    const h = Math.max(r - EARTH_R, 0);
    const dR = Math.exp(-h / HR);
    const dM = Math.exp(-h / HM);
    const dO = Math.max(0, 1 - Math.abs(h - OZONE_C) / OZONE_W);
    odR += dR * ds;
    odM += dM * ds;
    odO += dO * ds;
    const muSt = (r0 * muS + t * nu) / r;
    let lR = 0, lM = 0, lO = 0;
    let lit = 1;
    if (hitsGround(r, muSt)) lit = 0;
    else {
      opticalDepthToSpace(r, muSt, _od);
      lR = _od[0];
      lM = _od[1];
      lO = _od[2];
    }
    // multiple scattering: isotropic, driven by a softened sun transmittance (no hard earth shadow)
    const muMs = Math.max(muSt, 0.02);
    opticalDepthToSpace(r, muMs, _od);
    const msFade = smooth(-0.25, 0.08, muSt);
    for (let c = 0; c < 3; c++) {
      const tv = BETA_R[c] * odR + bme * odM + BETA_O[c] * odO;
      const att = Math.exp(-(tv + BETA_R[c] * lR + bme * lM + BETA_O[c] * lO)) * lit;
      const ams = Math.exp(-(tv + BETA_R[c] * _od[0] + bme * _od[1] + BETA_O[c] * _od[2])) * msFade;
      const msv = (BETA_R[c] * dR + bm * dM) * ams * ds;
      if (c === 0) { sR0 += dR * att * ds; sM0 += dM * att * ds; ms0 += msv; }
      else if (c === 1) { sR1 += dR * att * ds; sM1 += dM * att * ds; ms1 += msv; }
      else { sR2 += dR * att * ds; sM2 += dM * att * ds; ms2 += msv; }
    }
  }
  const pr = phaseR(nu);
  const pm = phaseM(nu, p.mieG);
  const k = p.multiScatter / (4 * Math.PI);
  out[0] += e[0] * (sR0 * BETA_R[0] * pr + sM0 * bm * pm + ms0 * k);
  out[1] += e[1] * (sR1 * BETA_R[1] * pr + sM1 * bm * pm + ms1 * k);
  out[2] += e[2] * (sR2 * BETA_R[2] * pr + sM2 * bm * pm + ms2 * k);
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------------------------------------
// GLSL implementation (float32, kilometres). Requires uniforms declared by the includer:
//   uniform float uTurbidity, uMieG, uMultiScatter, uObserverAlt;
// ---------------------------------------------------------------------------------------------

export const ATMOSPHERE_GLSL = /* glsl */ `
#define A_RE ${EARTH_R.toFixed(1)}
#define A_RA ${ATMO_R.toFixed(1)}
#define A_HR ${HR.toFixed(2)}
#define A_HM ${HM.toFixed(2)}
#define A_OZC ${OZONE_C.toFixed(2)}
#define A_OZW ${OZONE_W.toFixed(2)}
#define A_PI 3.14159265359
const vec3 A_BETA_R = vec3(${BETA_R.map((v) => v.toExponential(4)).join(', ')});
const vec3 A_BETA_O = vec3(${BETA_O.map((v) => v.toExponential(4)).join(', ')});
const float A_BETA_M = ${BETA_M.toExponential(4)};
const float A_MIE_EXT = ${MIE_EXT.toFixed(3)};

float a_chH(float X, float h, float coschi) {
  float c = sqrt(X + h);
  if (coschi >= 0.0) return c / (c * coschi + 1.0) * exp(-h);
  float x0 = sqrt(max(0.0, 1.0 - coschi * coschi)) * (X + h);
  float c0 = sqrt(x0);
  return 2.0 * c0 * exp(X - x0) - c / (1.0 - c * coschi) * exp(-h);
}
bool a_hitsGround(float r, float mu) {
  return mu < 0.0 && (A_RE - r) * (A_RE + r) + r * r * mu * mu >= 0.0;
}
vec3 a_odToSpace(float r, float mu) {
  float h = max(r - A_RE, 0.0);
  vec3 od;
  od.x = A_HR * a_chH(A_RE / A_HR, h / A_HR, mu);
  od.y = A_HM * a_chH(A_RE / A_HM, h / A_HM, mu);
  float rs = A_RE + A_OZC;
  float s = (r / rs) * sqrt(max(0.0, 1.0 - mu * mu));
  float muS = sqrt(max(1e-4, 1.0 - s * s));
  od.z = h < A_OZC ? A_OZW / max(muS, 0.03) : 0.0;
  return od;
}
float a_phaseR(float nu) { return 3.0 / (16.0 * A_PI) * (1.0 + nu * nu); }
float a_phaseM(float nu, float g) {
  float g2 = g * g;
  return 3.0 / (8.0 * A_PI) * ((1.0 - g2) * (1.0 + nu * nu)) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * nu, 1e-4), 1.5));
}

// In-scattered radiance for view direction d lit by two lights (sun l1/e1 and moon l2/e2).
// tMaxOut: length of the view ray (km). transOut: view transmittance to the end of the ray.
vec3 a_skyRadiance(vec3 d, vec3 l1, vec3 e1, vec3 l2, vec3 e2, out vec3 transOut) {
  float r0 = A_RE + uObserverAlt;
  float mu = d.y;
  float nu1 = dot(d, l1);
  float nu2 = dot(d, l2);
  float tMax = -r0 * mu + sqrt(max((A_RA - r0) * (A_RA + r0) + r0 * r0 * mu * mu, 0.0));
  if (a_hitsGround(r0, mu)) tMax = -r0 * mu - sqrt(max((A_RE - r0) * (A_RE + r0) + r0 * r0 * mu * mu, 0.0));
  float bm = A_BETA_M * uTurbidity;
  float bme = bm * A_MIE_EXT;
  vec3 od = vec3(0.0);
  vec3 sR1 = vec3(0.0), sM1 = vec3(0.0), sR2 = vec3(0.0), sM2 = vec3(0.0), ms1 = vec3(0.0), ms2 = vec3(0.0);
  float tPrev = 0.0;
  const int N = 24;
  for (int i = 0; i < N; i++) {
    float a = float(i + 1) / float(N);
    float t1 = tMax * a * a;
    float ds = t1 - tPrev;
    float t = 0.5 * (t1 + tPrev);
    tPrev = t1;
    float r = sqrt(r0 * r0 + t * t + 2.0 * r0 * mu * t);
    float h = max(r - A_RE, 0.0);
    float dR = exp(-h / A_HR);
    float dM = exp(-h / A_HM);
    float dO = max(0.0, 1.0 - abs(h - A_OZC) / A_OZW);
    od += vec3(dR, dM, dO) * ds;
    vec3 tv = A_BETA_R * od.x + bme * od.y + A_BETA_O * od.z;
    vec3 scat = (A_BETA_R * dR + bm * dM) * ds;
    // light 1
    float muS1 = (r0 * l1.y + t * nu1) / r;
    if (!a_hitsGround(r, muS1)) {
      vec3 lo = a_odToSpace(r, muS1);
      vec3 att = exp(-(tv + A_BETA_R * lo.x + bme * lo.y + A_BETA_O * lo.z));
      sR1 += dR * att * ds;
      sM1 += dM * att * ds;
    }
    vec3 lm1 = a_odToSpace(r, max(muS1, 0.02));
    ms1 += scat * exp(-(tv + A_BETA_R * lm1.x + bme * lm1.y + A_BETA_O * lm1.z)) * smoothstep(-0.25, 0.08, muS1);
    // light 2
    float muS2 = (r0 * l2.y + t * nu2) / r;
    if (!a_hitsGround(r, muS2)) {
      vec3 lo = a_odToSpace(r, muS2);
      vec3 att = exp(-(tv + A_BETA_R * lo.x + bme * lo.y + A_BETA_O * lo.z));
      sR2 += dR * att * ds;
      sM2 += dM * att * ds;
    }
    vec3 lm2 = a_odToSpace(r, max(muS2, 0.02));
    ms2 += scat * exp(-(tv + A_BETA_R * lm2.x + bme * lm2.y + A_BETA_O * lm2.z)) * smoothstep(-0.25, 0.08, muS2);
  }
  transOut = exp(-(A_BETA_R * od.x + bme * od.y + A_BETA_O * od.z));
  float k = uMultiScatter / (4.0 * A_PI);
  vec3 L1 = e1 * (sR1 * A_BETA_R * a_phaseR(nu1) + sM1 * bm * a_phaseM(nu1, uMieG) + ms1 * k);
  vec3 L2 = e2 * (sR2 * A_BETA_R * a_phaseR(nu2) + sM2 * bm * a_phaseM(nu2, uMieG) + ms2 * k);
  return L1 + L2;
}
`;
