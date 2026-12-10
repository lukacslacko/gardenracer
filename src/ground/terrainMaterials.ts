// Procedural ground material textures, generated on the GPU at startup into two texture arrays (MRT):
//   matA (sRGB RGBA8): albedo.rgb, height.a (0..1, used for height-based blending and parallax)
//   matB (linear RGBA8): tangent normal.xy * 0.5 + 0.5, roughness, ambient occlusion
// Layers (all tileable, physically scaled — see LAYER_TILE):
//   0 packed dirt   1 loose soil   2 gravel   3 lawn   4 worn lawn   5 noise (matB only: 4 tileable macro noises)
// Two passes per layer: FRAG (one program per layer, chosen by the LAYER define) evaluates the material once per texel
// into a half-float scratch target; NORMAL_FRAG derives the normal from the neighbouring texels' heights and writes the
// final layer. Keep it that way: on Windows, Chrome's default ANGLE/Direct3D backend compiles shaders with FXC, which
// inlines and unrolls everything. One program holding all layers, with the material re-evaluated at four neighbours
// for the normal, took FXC minutes; the GPU watchdog then killed Chrome's GPU process ("Error creating WebGL context").
// Owner: terrain-render.
import * as THREE from 'three';

export const LAYER = { packed: 0, loose: 1, gravel: 2, lawn: 3, worn: 4, noise: 5 } as const;
export const LAYER_COUNT = 6;
/** World size (m) of one texture tile per layer. */
export const LAYER_TILE = [1.0, 0.75, 0.44, 0.4, 0.5, 1.0];
/** Height (m) of a 0..1 height-channel step per layer, used to derive normals. */
export const LAYER_RELIEF = [0.0032, 0.007, 0.0085, 0.006, 0.004, 0.001];

const VERT = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const FRAG = /* glsl */ `
precision highp float;
precision highp int;
// LAYER (define): which layer this program generates
uniform float uSize;
// scratch outputs: outA = albedo, height; outB = roughness, AO (noise layer: the final matB values)
layout(location = 0) out vec4 outA;
layout(location = 1) out vec4 outB;

#define PI 3.14159265
float saturate(float x) { return clamp(x, 0.0, 1.0); }
vec3 lin(vec3 c) { return pow(c, vec3(2.2)); }

uint ihash(uint x) {
  x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16;
  return x;
}
uint chash(vec2 c, float s) {
  uvec2 q = uvec2(ivec2(c) + ivec2(8192));
  return ihash(q.x ^ ihash(q.y ^ ihash(uint(s * 977.0) + 0x9e3779b9u)));
}
float hash1(vec2 c, float s) { return float(chash(c, s)) * (1.0 / 4294967295.0); }
vec2 hash2(vec2 c, float s) {
  uint h = chash(c, s);
  return vec2(float(h & 0xffffu), float(h >> 16)) * (1.0 / 65535.0);
}
vec4 hash4(vec2 c, float s) {
  uint h = chash(c, s);
  uint g = ihash(h ^ 0x5bd1e995u);
  return vec4(float(h & 0xffffu), float(h >> 16), float(g & 0xffffu), float(g >> 16)) * (1.0 / 65535.0);
}

// periodic gradient noise, period P cells over uv in [0,1)
float gnoiseP(vec2 x, float P, float s) {
  vec2 i = floor(x);
  vec2 f = x - i;
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a0 = hash1(mod(i, P), s) * 6.2831853;
  float a1 = hash1(mod(i + vec2(1.0, 0.0), P), s) * 6.2831853;
  float a2 = hash1(mod(i + vec2(0.0, 1.0), P), s) * 6.2831853;
  float a3 = hash1(mod(i + vec2(1.0, 1.0), P), s) * 6.2831853;
  float v0 = dot(vec2(cos(a0), sin(a0)), f);
  float v1 = dot(vec2(cos(a1), sin(a1)), f - vec2(1.0, 0.0));
  float v2 = dot(vec2(cos(a2), sin(a2)), f - vec2(0.0, 1.0));
  float v3 = dot(vec2(cos(a3), sin(a3)), f - vec2(1.0, 1.0));
  return mix(mix(v0, v1, u.x), mix(v2, v3, u.x), u.y) * 1.5;
}
float fbm(vec2 uv, float P, int oct, float s) {
  float sum = 0.0, amp = 0.5, norm = 0.0;
  vec2 x = uv * P;
  for (int i = 0; i < 8; i++) {
    if (i >= oct) break;
    sum += amp * gnoiseP(x, P, s + float(i) * 7.0);
    norm += amp;
    x *= 2.0; P *= 2.0; amp *= 0.5;
  }
  return sum / norm;
}
// periodic voronoi with exact border distance (IQ). returns (borderDist, centreDist, cellId.xy) in cell units
vec4 voronoiB(vec2 uv, float P, float s, float jit) {
  vec2 x = uv * P;
  vec2 n = floor(x);
  vec2 f = x - n;
  vec2 mg = vec2(0.0), mr = vec2(0.0);
  float md = 8.0;
  for (int j = -1; j <= 1; j++)
  for (int i = -1; i <= 1; i++) {
    vec2 g = vec2(float(i), float(j));
    vec2 o = 0.5 + jit * (hash2(mod(n + g, P), s) - 0.5);
    vec2 r = g + o - f;
    float d = dot(r, r);
    if (d < md) { md = d; mr = r; mg = g; }
  }
  md = 8.0;
  for (int j = -2; j <= 2; j++)
  for (int i = -2; i <= 2; i++) {
    vec2 g = mg + vec2(float(i), float(j));
    vec2 o = 0.5 + jit * (hash2(mod(n + g, P), s) - 0.5);
    vec2 r = g + o - f;
    vec2 dr = r - mr;
    if (dot(dr, dr) > 1e-5) md = min(md, dot(0.5 * (mr + r), normalize(dr)));
  }
  return vec4(md, length(mr), mod(n + mg, P));
}
vec2 warp(vec2 uv, float P, float amt, float s) {
  return uv + amt * vec2(fbm(uv, P, 3, s), fbm(uv, P, 3, s + 31.0));
}

struct Mat { vec3 albedo; float h; float rough; float ao; };

// scattered rounded crumbs/pebbles: per cell (period P) one blob with probability presence; returns the
// highest blob surface at uv (or -1) and info = (colour hash, normalised radius pos, hash2, blob height)
float blobs(vec2 uv, float P, float s, float presence, float rMin, float rMax, float hMin, float hMax, float smoothB, out vec4 info) {
  vec2 x = uv * P;
  vec2 n = floor(x);
  vec2 f = x - n;
  float best = -1.0;
  info = vec4(0.0);
  for (int j = -1; j <= 1; j++)
  for (int i = -1; i <= 1; i++) {
    vec2 g = vec2(float(i), float(j));
    vec4 r = hash4(mod(n + g, P), s);
    if (r.w > presence) continue;
    vec4 r2 = hash4(mod(n + g, P), s + 17.0);
    vec2 c = g + 0.2 + 0.6 * r.xy;
    vec2 d = f - c;
    // slightly elongated, randomly oriented
    float a = r2.x * 6.2831853;
    vec2 dir = vec2(cos(a), sin(a));
    d = vec2(dot(d, dir), dot(d, vec2(-dir.y, dir.x)) * (1.0 + 0.5 * r2.y));
    float rad = mix(rMin, rMax, r.z);
    float q = length(d) / rad;
    if (q >= 1.0) continue;
    float hb = mix(hMin, hMax, r2.z);
    float v = hb * mix(sqrt(1.0 - q * q), (1.0 - q * q) * (1.0 - q * q), smoothB);
    if (v > best) { best = v; info = vec4(r2.w, q, r.z, hb); }
  }
  return best;
}

// ---- 1: loose / fresh-dug soil (tile 0.75 m): irregular crumbs / clods of several sizes over fine tilth -------
// Aggregates are the same soil as the tilth between them, only drier on top: their shape must come from relief
// and shading, not from pale discs on a dark ground (that reads as terrazzo / leopard print from low cameras).
Mat layerLoose(vec2 uv) {
  Mat m;
  // strongly warped domains: lumpy, angular-ish outlines instead of round discs
  vec2 w1 = warp(warp(uv, 18.0, 0.007, 30.0), 56.0, 0.0028, 37.0);
  vec2 w2 = warp(uv, 40.0, 0.0035, 38.0);
  float base = 0.22 + 0.06 * fbm(uv, 48.0, 4, 31.0) + 0.04 * fbm(uv, 256.0, 2, 32.0);
  // clumping: some areas cloddy, others fine tilth (scales the crumb sizes smoothly)
  float clump = saturate(0.5 + 1.1 * fbm(uv, 5.0, 3, 39.0));
  float s1 = mix(0.55, 1.2, clump), s2 = mix(0.75, 1.1, clump);
  vec4 i1, i2, i3;
  float b1 = blobs(w1, 28.0, 33.0, 0.42, 0.26 * s1, 0.48 * s1, 0.5, 0.95, 0.15, i1);
  float b2 = blobs(w2, 64.0, 34.0, 0.6, 0.22 * s2, 0.46 * s2, 0.35, 0.7, 0.1, i2);
  float b3 = blobs(uv, 150.0, 35.0, 0.7, 0.24, 0.5, 0.3, 0.5, 0.0, i3);
  float tex = fbm(uv, 110.0, 3, 36.0);
  float h = base;
  vec4 inf = vec4(0.5, 1.0, 0.5, 0.0);
  float lvl = 0.0;
  if (b3 + base * 0.6 > h) { h = b3 + base * 0.6; inf = i3; lvl = 1.0; }
  if (b2 + base * 0.5 + 0.03 * tex > h) { h = b2 + base * 0.5 + 0.03 * tex; inf = i2; lvl = 2.0; }
  if (b1 + base * 0.4 + 0.05 * tex > h) { h = b1 + base * 0.4 + 0.05 * tex; inf = i1; lvl = 3.0; }
  // crumb surfaces are rough themselves (surface pores, grit)
  h += 0.035 * fbm(uv, 300.0, 2, 40.0) * step(0.5, lvl);
  m.h = saturate(h);
  // loose dry soil is lighter than tyre-packed soil (air voids, dry tops): berms and spray read light. Crumbs are
  // only slightly lighter and greyer-brown than the tilth (dry skin), a few darker humus bits.
  vec3 dry = lin(vec3(0.47, 0.395, 0.32));
  vec3 moist = lin(vec3(0.405, 0.33, 0.258));
  vec3 fines = lin(vec3(0.385, 0.31, 0.24));
  vec3 c = lvl > 0.5 ? mix(moist, dry, 0.1 + 0.55 * inf.x * smoothstep(-0.3, 0.3, tex)) : fines;
  c = mix(c, lin(vec3(0.24, 0.185, 0.135)), lvl > 0.5 ? step(0.93, inf.x) * 0.6 : 0.0);  // humus bits
  c *= 0.92 + 0.16 * tex;
  // crumb flanks turn away from the light / are less dusty; small dark voids between the clods
  c *= lvl > 0.5 ? mix(1.03, 0.9, inf.y * inf.y) : 0.95;
  float gapV = (1.0 - smoothstep(0.17, 0.24, base)) * step(lvl, 0.5);
  c *= 1.0 - 0.25 * gapV;
  m.albedo = c;
  m.rough = 0.92 + 0.06 * tex;
  m.ao = lvl > 0.5 ? mix(1.0, 0.85, inf.y * inf.y) : mix(0.72, 0.92, saturate((base - 0.18) * 6.0)) * (1.0 - 0.2 * gapV);
  return m;
}

// ---- 0: packed dirt (tile 1.0 m): tyre-pressed soil with flattened crumbs, grit, a few small stones ---------
Mat layerPacked(vec2 uv) {
  Mat m;
  float broad = fbm(uv, 4.0, 5, 50.0);
  float mid = fbm(uv, 24.0, 4, 56.0);
  float grain = fbm(uv, 280.0, 2, 51.0);
  float mott = fbm(uv, 6.0, 5, 52.0);
  vec4 ic;
  float cr = blobs(warp(uv, 12.0, 0.007, 58.0), 52.0, 59.0, 0.5, 0.3, 0.55, 0.08, 0.2, 1.0, ic);
  vec4 is;
  float st = blobs(warp(uv, 24.0, 0.002, 61.0), 110.0, 54.0, 0.11, 0.22, 0.42, 0.3, 0.55, 0.4, is);
  // sand / grit grains (1-3 mm) pressed into the surface
  vec4 ig;
  float gr = blobs(uv, 180.0, 63.0, 0.4, 0.25, 0.45, 0.05, 0.14, 1.0, ig);
  vec4 vc = voronoiB(warp(uv, 8.0, 0.012, 57.0), 7.0, 53.0, 0.9);
  float crackMask = smoothstep(0.3, 0.55, fbm(uv, 3.0, 3, 55.0));
  float crack = (1.0 - smoothstep(0.0, 0.01, vc.x)) * crackMask;
  float hb = 0.4 + 0.1 * broad + 0.06 * mid + 0.035 * grain;
  float h = hb;
  vec3 soil = lin(vec3(0.385, 0.315, 0.245));
  vec3 damp = lin(vec3(0.31, 0.25, 0.19));
  // gentle, continuous moisture mottling: a thresholded mottle reads as a camouflage pattern from the standing
  // and top cameras; larger-scale variation comes from the terrain shader's macro noise
  vec3 c = mix(soil, damp, saturate(0.5 + 1.6 * mott) * 0.44);
  c *= 0.94 + 0.08 * mid + 0.06 * grain;
  float rough = 0.82 + 0.06 * grain;
  float ao = 1.0;
  if (cr > 0.0 && hb + cr > h) {
    h = hb + cr;
    c *= mix(1.04, 0.95, ic.x);
  }
  if (gr > 0.0 && hb + gr > h) {
    h = hb + gr;
    c *= ig.x < 0.3 ? 0.8 : (ig.x > 0.75 ? 1.22 : 1.06);
    rough -= 0.06;
  }
  // dry dust on the micro-crests, damper soil in the dips: breaks up the smooth "clay" look
  c *= mix(0.9, 1.1, smoothstep(0.36, 0.52, h));
  rough += 0.08 * grain;
  if (st > 0.0 && hb + st > h) {
    h = hb + st;
    c = lin(mix(vec3(0.4, 0.36, 0.31), vec3(0.31, 0.27, 0.23), is.x)) * mix(1.0, 0.88, is.y * is.y);
    rough = 0.62;
    ao = mix(1.0, 0.8, is.y * is.y);
  }
  c *= 1.0 - 0.3 * crack;
  m.h = saturate(h - 0.1 * crack);
  m.albedo = c;
  m.rough = rough;
  m.ao = ao * (1.0 - 0.3 * crack);
  return m;
}

// ---- 2: gravel (tile 0.44 m, ~1.2 cm stones): individual domed pebbles over fines -----------------------
Mat layerGravel(vec2 uv) {
  Mat m;
  vec2 w = warp(uv, 20.0, 0.0035, 1.0);
  vec4 v = voronoiB(w, 38.0, 3.0, 0.95);
  vec4 r = hash4(v.zw, 11.0);
  vec4 rc = hash4(v.zw, 12.0);
  float gap = 0.05 + 0.11 * r.x;
  float present = step(0.07, r.y);
  float e = v.x - gap;
  // rounding radius ~ the stone's inscribed radius: domed pebbles (flat-topped plates read as crazy paving)
  float stoneR = 0.36 + 0.16 * r.z;
  float te = saturate(e / stoneR);
  float prof = sqrt(te * (2.0 - te)) * (1.0 - 0.45 * v.y * v.y);
  float h1 = present * step(0.0, e) * (0.5 + 0.5 * r.w) * prof;
  // second, smaller stones under / between
  vec4 v2 = voronoiB(warp(uv, 30.0, 0.002, 4.0), 92.0, 5.0, 0.95);
  vec4 r2 = hash4(v2.zw, 13.0);
  float e2 = v2.x - (0.07 + 0.1 * r2.x);
  float te2 = saturate(e2 / 0.25);
  float h2 = step(0.0, e2) * 0.42 * (0.55 + 0.45 * r2.y) * sqrt(te2 * (2.0 - te2));
  float fines = 0.1 + 0.06 * fbm(uv, 80.0, 3, 7.0);
  float speck = fbm(uv, 300.0, 2, 8.0);
  float h = max(max(h1, h2), fines);
  m.h = saturate(h + 0.015 * speck);
  // stone colours
  vec3 pal;
  float pk = rc.x;
  if (pk < 0.24) pal = vec3(0.56, 0.55, 0.52);        // grey
  else if (pk < 0.46) pal = vec3(0.66, 0.6, 0.5);     // beige
  else if (pk < 0.62) pal = vec3(0.6, 0.5, 0.4);      // tan
  else if (pk < 0.72) pal = vec3(0.52, 0.41, 0.33);   // brown
  else if (pk < 0.84) pal = vec3(0.4, 0.39, 0.37);    // dark grey
  else if (pk < 0.93) pal = vec3(0.5, 0.51, 0.52);    // blue-grey
  else pal = vec3(0.74, 0.72, 0.67);                  // pale
  vec3 stone = lin(pal) * (0.85 + 0.22 * rc.y);
  stone *= 0.9 + 0.2 * speck * step(0.5, rc.z);       // granite speckle on some
  stone *= mix(0.75, 1.0, smoothstep(0.0, 0.25, prof)); // dirty rims
  vec3 small = lin(mix(vec3(0.5, 0.46, 0.4), vec3(0.36, 0.33, 0.3), r2.z)) * (0.85 + 0.3 * r2.w);
  vec3 fineC = lin(vec3(0.27, 0.225, 0.18)) * (0.9 + 0.2 * speck);
  bool top1 = h1 >= h2 && h1 > fines;
  bool top2 = !top1 && h2 > fines;
  m.albedo = top1 ? stone : (top2 ? small : fineC);
  m.rough = top1 ? (0.55 + 0.2 * rc.w) : (top2 ? 0.7 : 0.95);
  float ao = top1 ? mix(0.6, 1.0, smoothstep(0.0, 0.3, prof)) : (top2 ? 0.7 : 0.35 + 0.3 * smoothstep(0.0, 0.12, max(e, e2)));
  m.ao = ao;
  return m;
}

// ---- grass blades seen from above ----------------------------------------------------------------
// returns best blade "height" (-1 if none) and fills colour info
float blades(vec2 uv, float P, float seed, float lenMin, float lenMax, float wid, float density, out vec4 info) {
  vec2 x = uv * P;
  vec2 n = floor(x);
  vec2 f = x - n;
  float best = -1.0;
  info = vec4(0.0);
  for (int j = -1; j <= 1; j++)
  for (int i = -1; i <= 1; i++) {
    vec2 g = vec2(float(i), float(j));
    vec2 c = mod(n + g, P);
    for (int k = 0; k < 4; k++) {
      vec4 r = hash4(c, seed + float(k) * 3.0);
      if (r.w > density) continue;
      vec4 r2 = hash4(c, seed + 50.0 + float(k) * 3.0);
      vec2 ctr = g + r.xy;
      float ang = r.z * 6.2831853;
      vec2 dir = vec2(cos(ang), sin(ang));
      float len = mix(lenMin, lenMax, r2.x);
      vec2 d = f - ctr;
      float t = dot(d, dir) / (0.5 * len);
      if (abs(t) >= 1.0) continue;
      // slight curvature
      float s = dot(d, vec2(-dir.y, dir.x)) - 0.12 * len * (t * t - 0.3) * (r2.w - 0.5);
      float wt = wid * (0.6 + 0.4 * r2.y) * (t < 0.0 ? 1.0 : sqrt(1.0 - t * t));
      float q = abs(s) / max(wt, 1e-4);
      if (q >= 1.0) continue;
      float hb = 0.25 + 0.55 * r2.z + 0.2 * (1.0 - q * q) - 0.1 * t;
      if (hb > best) { best = hb; info = vec4(r2.y, t, r2.z, r.z); }
    }
  }
  return best;
}

// ---- 3: lawn (tile 0.4 m) ---------------------------------------------------------------------------
Mat layerLawn(vec2 uv) {
  Mat m;
  vec4 bi;
  float b = blades(uv, 56.0, 20.0, 0.9, 2.2, 0.12, 0.92, bi);
  vec4 bi2;
  float b2 = blades(uv + vec2(0.37, 0.11), 41.0, 70.0, 1.1, 2.6, 0.13, 0.7, bi2) - 0.08;
  float patchN = fbm(uv, 4.0, 3, 21.0);
  float clv = smoothstep(0.25, 0.4, fbm(uv, 3.0, 2, 22.0));
  vec3 dark = lin(vec3(0.13, 0.24, 0.06));
  vec3 mid = lin(vec3(0.24, 0.39, 0.11));
  vec3 light = lin(vec3(0.37, 0.51, 0.17));
  vec3 yel = lin(vec3(0.5, 0.52, 0.24));
  vec3 gapC = lin(vec3(0.07, 0.085, 0.04));
  float top = max(b, b2);
  vec4 inf = b >= b2 ? bi : bi2;
  if (top < 0.0) {
    m.albedo = gapC * (0.8 + 0.4 * patchN);
    m.h = 0.05;
    m.rough = 0.9;
    m.ao = 0.3;
    return m;
  }
  vec3 c = mix(dark, mid, smoothstep(0.0, 0.6, inf.x));
  c = mix(c, light, smoothstep(0.55, 1.0, inf.x));
  c = mix(c, yel, step(0.93, inf.w) * 0.6);             // a few yellowed blades
  c = mix(c, c * vec3(1.12, 1.08, 0.8), saturate(inf.y) * 0.5); // lighter tips
  c *= 0.55 + 0.45 * smoothstep(0.2, 0.95, top);        // lower blades are shadowed
  c *= 0.92 + 0.16 * patchN;
  m.albedo = mix(c, c * vec3(0.85, 1.05, 0.9), clv * 0.4);
  m.h = saturate(0.15 + 0.85 * top);
  m.rough = 0.72 + 0.1 * inf.z;
  m.ao = mix(0.35, 1.0, smoothstep(0.15, 0.9, top));
  return m;
}

// ---- 4: worn lawn: soil with flattened / dead blades and roots (tile 0.5 m) ----------------------------
Mat layerWorn(vec2 uv) {
  Mat m;
  // soil base: fine soil with a few crumbs
  vec4 ib;
  float tex = fbm(uv, 70.0, 3, 63.0);
  float crumb = blobs(warp(uv, 16.0, 0.004, 60.0), 48.0, 61.0, 0.35, 0.25, 0.45, 0.25, 0.5, 0.5, ib);
  float soilH = 0.2 + 0.06 * tex + max(crumb, 0.0);
  vec3 soil = mix(lin(vec3(0.34, 0.26, 0.19)), lin(vec3(0.44, 0.345, 0.25)), crumb > 0.0 ? ib.x : 0.3) * (0.9 + 0.2 * tex);
  float crumbs = crumb > 0.0 ? 1.0 - ib.y : 0.0;
  // roots: isolines of warped noise
  vec2 wu = warp(uv, 6.0, 0.03, 64.0);
  float rn = fbm(wu, 9.0, 3, 65.0);
  float rootMask = smoothstep(0.0, 0.3, fbm(uv, 4.0, 2, 66.0));
  float root = (1.0 - smoothstep(0.004, 0.018, abs(rn))) * rootMask;
  // flattened blades, patchy
  float dens = 0.25 + 0.5 * smoothstep(-0.2, 0.4, fbm(uv, 5.0, 3, 67.0));
  vec4 bi;
  float b = blades(uv, 34.0, 68.0, 1.6, 3.4, 0.09, dens, bi);
  float h = soilH;
  vec3 c = soil;
  float rough = 0.9;
  float ao = mix(0.6, 1.0, crumbs);
  if (root > 0.3 && 0.45 > h) {
    h = 0.45 + 0.1 * root;
    c = lin(vec3(0.56, 0.46, 0.33)) * (0.85 + 0.3 * tex);
    rough = 0.75;
    ao = 1.0;
  }
  if (b > 0.0 && 0.45 + 0.4 * b > h) {
    h = 0.45 + 0.4 * b;
    vec3 straw = lin(vec3(0.46, 0.41, 0.27));
    vec3 dgreen = lin(vec3(0.3, 0.35, 0.16));
    vec3 green = lin(vec3(0.21, 0.34, 0.1));
    vec3 bc = bi.w < 0.12 ? straw : (bi.w < 0.45 ? dgreen : green);
    c = bc * (0.65 + 0.45 * bi.x);
    rough = 0.72;
    ao = mix(0.6, 1.0, b);
  }
  m.albedo = c;
  m.h = saturate(h);
  m.rough = rough;
  m.ao = ao;
  return m;
}

Mat evalLayer(vec2 uv) {
#if LAYER == 0
  return layerPacked(uv);
#elif LAYER == 1
  return layerLoose(uv);
#elif LAYER == 2
  return layerGravel(uv);
#elif LAYER == 3
  return layerLawn(uv);
#else
  return layerWorn(uv);
#endif
}

void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
#if LAYER == 5
  float a = fbm(uv, 4.0, 6, 90.0);
  float b = fbm(uv, 6.0, 5, 91.0);
  vec4 v = voronoiB(warp(uv, 4.0, 0.05, 92.0), 5.0, 93.0, 1.0);
  float c = hash1(v.zw, 94.0) * 0.7 + 0.3 * smoothstep(0.0, 0.25, v.x);
  float d = fbm(uv, 24.0, 4, 95.0);
  outA = vec4(0.5, 0.5, 0.5, 0.5);
  outB = vec4(saturate(a * 0.9 + 0.5), saturate(b * 0.9 + 0.5), c, saturate(d * 0.9 + 0.5));
#else
  Mat m = evalLayer(uv);
  outA = vec4(clamp(m.albedo, 0.0, 1.0), m.h);
  outB = vec4(clamp(m.rough, 0.03, 1.0), clamp(m.ao, 0.0, 1.0), 0.0, 0.0);
#endif
}
`;

// Second pass: copies albedo/height and turns the scratch heights into the tangent normal (central differences one
// texel apart; every layer tiles, so the neighbours wrap around the edges).
const NORMAL_FRAG = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D tA;
uniform sampler2D tB;
uniform float uScale;   // relief (m) / tile (m) * size / 2: height difference across two texels -> slope
uniform bool uCopy;     // noise layer: tB already holds the final values
layout(location = 0) out vec4 outA;
layout(location = 1) out vec4 outB;

float hAt(ivec2 p, ivec2 size) { return texelFetch(tA, (p + size) % size, 0).a; }

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(tA, 0);
  vec4 a = texelFetch(tA, p, 0);
  vec4 b = texelFetch(tB, p, 0);
  outA = a;
  if (uCopy) {
    outB = b;
    return;
  }
  vec2 g = vec2(hAt(p + ivec2(1, 0), size) - hAt(p - ivec2(1, 0), size),
                hAt(p + ivec2(0, 1), size) - hAt(p - ivec2(0, 1), size)) * uScale;
  g = clamp(g, vec2(-3.0), vec2(3.0));
  vec3 n = normalize(vec3(-g, 1.0));
  outB = vec4(n.xy * 0.5 + 0.5, b.x, b.y);
}
`;

export interface GroundMaterialTextures {
  /** albedo (sRGB) + height */
  albedoHeight: THREE.Texture;
  /** normal.xy, roughness, AO (linear) */
  normalRough: THREE.Texture;
  target: THREE.WebGLArrayRenderTarget;
  size: number;
  ms: number;
}

/** Generate the ground material texture arrays on the GPU. size: 512 or 1024. */
export function generateGroundMaterials(renderer: THREE.WebGLRenderer, size: number): GroundMaterialTextures {
  const t0 = performance.now();
  const target = new THREE.WebGLArrayRenderTarget(size, size, LAYER_COUNT, {
    count: 2,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
  });
  // three's WebGLArrayRenderTarget only upgrades textures[0] to a DataArrayTexture; the extra MRT attachment
  // stays a plain Texture (no wrapR -> INVALID_ENUM). Replace it with a proper array texture.
  const extra = new THREE.DataArrayTexture(null, size, size, LAYER_COUNT);
  extra.isRenderTargetTexture = true;
  (extra as unknown as { renderTarget: THREE.WebGLArrayRenderTarget }).renderTarget = target;
  extra.format = THREE.RGBAFormat;
  extra.type = THREE.UnsignedByteType;
  target.textures[1] = extra;
  const [texA, texB] = target.textures;
  texA.colorSpace = THREE.SRGBColorSpace;
  texB.colorSpace = THREE.NoColorSpace;
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  for (const t of target.textures) {
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = aniso;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
  }
  texA.name = 'groundMatAlbedoHeight';
  texB.name = 'groundMatNormalRoughAO';

  // scratch for one layer: albedo + height, roughness + AO (half float keeps the heights smooth for the normals)
  const scratch = new THREE.WebGLRenderTarget(size, size, {
    count: 2,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
  });
  const normalMat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: VERT,
    fragmentShader: NORMAL_FRAG,
    uniforms: {
      tA: { value: scratch.textures[0] },
      tB: { value: scratch.textures[1] },
      uScale: { value: 0 },
      uCopy: { value: false },
    },
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const mesh = new THREE.Mesh(geo, normalMat);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  renderer.autoClear = false;
  for (let layer = 0; layer < LAYER_COUNT; layer++) {
    const last = layer === LAYER_COUNT - 1;
    for (const t of target.textures) t.mipmapsAutoUpdate = last;
    const mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERT,
      fragmentShader: FRAG,
      defines: { LAYER: layer },
      uniforms: { uSize: { value: size } },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    mesh.material = mat;
    renderer.setRenderTarget(scratch);
    renderer.render(scene, cam);
    mat.dispose();
    normalMat.uniforms.uScale.value = ((LAYER_RELIEF[layer] / LAYER_TILE[layer]) * size) / 2;
    normalMat.uniforms.uCopy.value = layer === LAYER.noise;
    mesh.material = normalMat;
    renderer.setRenderTarget(target, layer);
    renderer.render(scene, cam);
  }
  renderer.setRenderTarget(prevTarget);
  renderer.autoClear = prevAutoClear;
  for (const t of target.textures) t.mipmapsAutoUpdate = false;
  geo.dispose();
  normalMat.dispose();
  scratch.dispose();
  return { albedoHeight: texA, normalRough: texB, target, size, ms: performance.now() - t0 };
}
