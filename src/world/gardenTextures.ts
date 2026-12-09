// All procedural garden textures. Noise-heavy surfaces are baked on the GPU (TexBaker); organic shapes (leaves,
// flowers, windows, silhouettes) are drawn on 2D canvases. Owner: garden agent.
import * as THREE from 'three';
import { TexBaker } from './texBaker';
import { buildLeafAtlas, type LeafAtlas } from './leafAtlas';

export interface PbrSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  /** G = roughness (three's roughnessMap convention), R = cavity/ao */
  ormMap?: THREE.Texture;
}

/** Wraps a surface function `float surf(vec2 uv, out vec3 col)` (sets gRough/gAO) into the 3-mode bake(). */
function surfShader(body: string, w: number, h: number, normalStrength: number): string {
  return /* glsl */ `
float gRough = 0.85;
float gAO = 1.0;
${body}
vec4 bake(vec2 uv) {
  vec3 col;
  if (uMode == 0) { surf(uv, col); return vec4(col, 1.0); }
  if (uMode == 2) { surf(uv, col); return vec4(gAO, gRough, 0.0, 1.0); }
  vec2 e = 1.0 / vec2(${w.toFixed(1)}, ${h.toFixed(1)});
  vec3 d;
  float hl = surf(uv - vec2(e.x, 0.0), d);
  float hr = surf(uv + vec2(e.x, 0.0), d);
  float hd = surf(uv - vec2(0.0, e.y), d);
  float hu = surf(uv + vec2(0.0, e.y), d);
  vec3 n = normalize(vec3((hl - hr) * ${normalStrength.toFixed(3)}, (hd - hu) * ${normalStrength.toFixed(3)}, 1.0));
  return vec4(n * 0.5 + 0.5, 1.0);
}`;
}

// ---- surface functions -------------------------------------------------------------------------------------

/** weathered fence board wood. uv: 0.5 m across x 1.0 m along the grain */
const WOOD = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  // knots on a coarse periodic grid
  vec2 q = uv * vec2(5.0, 4.0);
  vec2 qi = floor(q);
  vec2 qf = fract(q);
  float kr = 9.0;
  vec2 kd = vec2(9.0);
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 c = mod(qi + g, vec2(5.0, 4.0));
      float has = hash12(c + 3.1);
      if (has > 0.28) continue;
      vec2 o = hash22(c + 7.7) * 0.6 + 0.2;
      vec2 dm = (g + o - qf) / vec2(5.0, 4.0) * vec2(0.5, 1.0);
      dm /= vec2(0.007 + 0.025 * has, 0.014 + 0.05 * has);
      float r = length(dm);
      if (r < kr) { kr = r; kd = dm; }
    }
  float warp = fbm(uv * vec2(4.0, 2.0), vec2(4.0, 2.0), 3);
  float kw = exp(-kr * kr * 0.08) * 3.5 * sign(kd.x) * smoothstep(0.0, 1.2, abs(kd.x));
  float s = uv.x * 46.0 + warp * 3.2 + kw + fbm(uv * vec2(6.0, 1.0), vec2(6.0, 1.0), 2) * 1.6;
  float ring = sin(s * 3.14159);
  float late = smoothstep(0.35, 0.95, ring * 0.5 + 0.5);
  float fiber = gnoise(uv * vec2(400.0, 5.0), vec2(400.0, 5.0));
  float fiber2 = gnoise(uv * vec2(160.0, 14.0), vec2(160.0, 14.0));
  float crackN = gnoise(uv * vec2(12.0, 2.0) + 3.0, vec2(12.0, 2.0));
  float crackMask = smoothstep(0.15, 0.5, fbm(uv * vec2(5.0, 3.0) + 11.0, vec2(5.0, 3.0), 2));
  float crack = (1.0 - smoothstep(0.0, 0.03, abs(crackN))) * crackMask;
  float knot = 1.0 - smoothstep(0.75, 1.05, kr);
  float knotRing = smoothstep(0.95, 1.15, kr) * (1.0 - smoothstep(1.2, 1.9, kr));
  float h = late * 0.45 + fiber * 0.22 + fiber2 * 0.12 - crack * 1.2 - knot * 0.25 + knotRing * 0.15;
  vec3 base = srgbToLinear(vec3(0.50, 0.40, 0.31));
  vec3 dark = srgbToLinear(vec3(0.30, 0.23, 0.17));
  vec3 grey = srgbToLinear(vec3(0.60, 0.58, 0.54));
  float weather = smoothstep(-0.35, 0.55, fbm(uv * vec2(3.0, 2.0) + 5.0, vec2(3.0, 2.0), 4));
  vec3 c = mix(base, dark, late * 0.55);
  c *= 0.86 + 0.14 * fiber + 0.06 * fiber2;
  c = mix(c, grey * (0.88 + 0.12 * fiber), weather * 0.5);
  c = mix(c, dark * 0.45, knot * 0.9);
  c = mix(c, dark * 0.75, knotRing * 0.5);
  c = mix(c, dark * 0.2, crack);
  col = c;
  gRough = 0.78 + 0.15 * weather;
  gAO = 1.0 - crack * 0.7 - knot * 0.2;
  return h;
}`;

/** rough furrowed bark (oak, apple, spruce, maple — tinted per species). uv: 0.4 m around x 0.8 m along */
const BARK = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  vec2 w = vec2(fbm(uv * vec2(3.0, 2.0), vec2(3.0, 2.0), 3), fbm(uv * vec2(3.0, 2.0) + 7.3, vec2(3.0, 2.0), 3));
  vec2 q = uv * vec2(7.0, 3.0) + w * vec2(0.7, 0.35);
  vec3 vo = voronoi(q, vec2(7.0, 3.0));
  float edge = vo.y - vo.x;
  float fiss = 1.0 - smoothstep(0.0, 0.25, edge);
  float plate = smoothstep(0.02, 0.45, edge);
  float detail = fbm(uv * vec2(24.0, 10.0), vec2(24.0, 10.0), 4);
  float strands = gnoise(uv * vec2(70.0, 5.0), vec2(70.0, 5.0));
  float crs = gnoise(uv * vec2(10.0, 40.0), vec2(10.0, 40.0));
  float h = plate * 0.9 + detail * 0.3 + strands * 0.12 + crs * 0.08 - fiss * 0.7;
  vec3 pc = mix(srgbToLinear(vec3(0.33, 0.29, 0.25)), srgbToLinear(vec3(0.52, 0.50, 0.46)), smoothstep(-0.25, 0.55, detail) * plate);
  pc *= 0.82 + 0.36 * vo.z;
  vec3 deep = srgbToLinear(vec3(0.07, 0.055, 0.045));
  vec3 c = mix(pc, deep, fiss);
  float lic = smoothstep(0.3, 0.62, fbm(uv * vec2(5.0, 3.0) + 3.0, vec2(5.0, 3.0), 4)) * plate;
  c = mix(c, srgbToLinear(vec3(0.55, 0.60, 0.46)), lic * 0.4);
  col = c;
  gRough = 0.92;
  gAO = 1.0 - fiss * 0.8;
  return h;
}`;

/** silver birch bark. uv: 0.5 m around x 1.0 m along */
const BIRCH = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float n1 = fbm(uv * vec2(6.0, 3.0), vec2(6.0, 3.0), 4);
  vec3 white = srgbToLinear(vec3(0.92, 0.91, 0.87));
  vec3 cream = srgbToLinear(vec3(0.84, 0.80, 0.72));
  vec3 c = mix(white, cream, smoothstep(-0.3, 0.7, n1));
  // horizontal lenticels
  float l = gnoise(uv * vec2(12.0, 90.0), vec2(12.0, 90.0));
  float l2 = gnoise(uv * vec2(20.0, 140.0) + 4.0, vec2(20.0, 140.0));
  float lent = smoothstep(0.42, 0.62, l) + smoothstep(0.5, 0.7, l2) * 0.7;
  lent = clamp(lent, 0.0, 1.0);
  // dark patches with horizontal cracking
  float bp = fbm(uv * vec2(5.0, 3.0) + 9.0, vec2(5.0, 3.0), 5);
  float black = smoothstep(0.22, 0.32, bp);
  float crackl = gnoise(uv * vec2(8.0, 60.0) + 1.0, vec2(8.0, 60.0));
  // papery peeling bands
  float peel = smoothstep(0.55, 0.75, gnoise(uv * vec2(4.0, 30.0) + 2.0, vec2(4.0, 30.0)));
  c = mix(c, srgbToLinear(vec3(0.80, 0.70, 0.62)), peel * 0.35);
  c = mix(c, srgbToLinear(vec3(0.18, 0.16, 0.15)), lent * 0.85);
  vec3 bc = srgbToLinear(vec3(0.10, 0.09, 0.085)) * (0.8 + 0.4 * abs(crackl));
  c = mix(c, bc, black);
  col = c;
  float h = -lent * 0.35 + n1 * 0.1 + peel * 0.2 + black * (0.3 + 0.4 * abs(crackl)) - black * smoothstep(0.0, 0.2, 0.2 - abs(crackl)) * 0.6;
  gRough = mix(0.55, 0.9, max(black, lent));
  gAO = 1.0 - lent * 0.3;
  return h;
}`;

/** granite/sandstone with lichen. uv: tile (triplanar, ~0.6 m) */
const ROCK = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float n = fbm(uv * 4.0, vec2(4.0), 6);
  float n2 = fbm(uv * 9.0 + 5.0, vec2(9.0), 4);
  // a few sparse, wandering cracks (voronoi edges masked by noise) instead of a regular cell pattern
  vec3 vo = voronoi(uv * 3.0 + vec2(n * 0.45, n2 * 0.3), vec2(3.0));
  float e = vo.y - vo.x;
  float crackMask = smoothstep(0.0, 0.3, fbm(uv * 3.0 + 9.0, vec2(3.0), 3));
  float crev = (1.0 - smoothstep(0.0, 0.045, e)) * crackMask;
  // granite-like grain: quartz, feldspar and dark mica flecks
  float sp = gnoise(uv * 160.0, vec2(160.0));
  float sp2 = gnoise(uv * 90.0 + 3.0, vec2(90.0));
  float grain = gnoise(uv * 300.0 + 7.0, vec2(300.0));
  vec3 c = mix(srgbToLinear(vec3(0.37, 0.36, 0.34)), srgbToLinear(vec3(0.57, 0.55, 0.51)), smoothstep(-0.5, 0.6, n));
  c *= 0.9 + 0.1 * sp + 0.06 * sp2;
  c = mix(c, srgbToLinear(vec3(0.19, 0.18, 0.17)), smoothstep(0.45, 0.8, grain) * 0.55);
  c = mix(c, srgbToLinear(vec3(0.76, 0.74, 0.70)), smoothstep(0.55, 0.85, sp2) * 0.35);
  c = mix(c, srgbToLinear(vec3(0.47, 0.40, 0.34)), smoothstep(0.2, 0.7, n2) * 0.25);
  c = mix(c, srgbToLinear(vec3(0.16, 0.15, 0.14)), crev * 0.65);
  // lichen: irregular pale-green / grey blotches with slightly brighter rims
  float lf = fbm(uv * 6.0 + 13.0, vec2(6.0), 5) + 0.12 * sp;
  float lich = smoothstep(0.26, 0.31, lf);
  float rim = lich * (1.0 - smoothstep(0.31, 0.42, lf));
  vec3 lc = mix(srgbToLinear(vec3(0.66, 0.69, 0.52)), srgbToLinear(vec3(0.80, 0.79, 0.70)), smoothstep(-0.3, 0.3, n2));
  c = mix(c, lc * (0.88 + 0.12 * sp), lich * 0.75 * (1.0 - crev));
  c = mix(c, lc * 1.12, rim * 0.25);
  col = c;
  gRough = 0.88 - lich * 0.06;
  gAO = 1.0 - crev * 0.6;
  return n * 0.9 + n2 * 0.25 + sp * 0.05 - crev * 0.45 + lich * 0.05;
}`;

/** felt roof shingles (shed) / interlocking roof tiles (houses, TILE defined). uv: 1 m x 1 m, v up-slope */
const ROOF = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float rows = ROWS;
  float cols = COLS;
  float rv = uv.y * rows;
  float row = floor(rv);
  float fy = fract(rv);
  float offs = mod(row, 2.0) * 0.5;
  #ifdef TILE
  offs = 0.0;
  #endif
  float cu = uv.x * cols + offs;
  float tab = floor(cu);
  float fx = fract(cu);
  float id = hash12(vec2(mod(tab, cols), mod(row, rows)) + 1.3);
  float gran = gnoise(uv * 420.0, vec2(420.0));
  float gran2 = gnoise(uv * 180.0 + 7.0, vec2(180.0));
  float h = (1.0 - fy) * 0.55;
  #ifdef TILE
  h += 0.35 * sin(fx * 6.2831853) * 0.5 + 0.2 * smoothstep(0.0, 0.08, fx) * smoothstep(1.0, 0.9, fx);
  float slot = 0.0;
  #else
  float slot = (1.0 - smoothstep(0.006 * cols, 0.012 * cols, min(fx, 1.0 - fx))) * step(fy, 0.97);
  #endif
  h -= slot * 0.5;
  h += gran * 0.05;
  float edgeShadow = smoothstep(0.82, 1.0, fy);
  vec3 c = mix(BASE_A, BASE_B, id);
  c *= 0.86 + 0.14 * gran + 0.08 * gran2;
  float moss = smoothstep(0.35, 0.7, fbm(uv * 3.0 + 4.0, vec2(3.0), 4)) * MOSS;
  c = mix(c, srgbToLinear(vec3(0.30, 0.36, 0.14)) * (0.8 + 0.3 * gran2), moss * (0.3 + 0.7 * smoothstep(0.6, 1.0, fy)));
  c *= 1.0 - edgeShadow * 0.55;
  c *= 1.0 - slot * 0.6;
  col = c;
  gRough = ROUGH;
  gAO = 1.0 - edgeShadow * 0.6 - slot * 0.5;
  return h;
}`;

/** painted shiplap cladding (shed). uv: 1 m x 1 m, 8 boards */
const SHIPLAP = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float rv = uv.y * 8.0;
  float fy = fract(rv);
  float row = floor(rv);
  float h = 0.5 + (1.0 - fy) * 0.25;
  float groove = smoothstep(0.84, 0.88, fy) * (1.0 - smoothstep(0.95, 0.99, fy));
  h -= groove * 0.7;
  float grain = gnoise(vec2(uv.x * 6.0 + row * 0.37, uv.y * 160.0), vec2(6.0, 160.0));
  float grain2 = gnoise(vec2(uv.x * 24.0, uv.y * 320.0) + row, vec2(24.0, 320.0));
  float wear = smoothstep(0.42, 0.62, fbm(uv * vec2(6.0, 12.0) + row * 0.13, vec2(6.0, 12.0), 5));
  vec3 paint = PAINT * (0.94 + 0.06 * grain);
  vec3 wood = srgbToLinear(vec3(0.45, 0.36, 0.27)) * (0.85 + 0.15 * grain2);
  vec3 c = mix(paint, wood, wear * 0.75);
  c *= 1.0 - groove * 0.55;
  c *= 0.96 + 0.08 * (1.0 - fy);
  col = c;
  h += grain * 0.04 + grain2 * 0.03 - wear * 0.05;
  gRough = mix(0.6, 0.85, wear);
  gAO = 1.0 - groove * 0.6;
  return h;
}`;

/** stretcher-bond brick. uv: 3.6 m square = 16 bricks x 48 courses */
const BRICK = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float cv = uv.y * 48.0;
  float course = floor(cv);
  float fy = fract(cv);
  float cu = uv.x * 16.0 + mod(course, 2.0) * 0.5;
  float bi = floor(cu);
  float fx = fract(cu);
  vec2 id = vec2(mod(bi, 16.0), course);
  float r = hash12(id);
  float r2 = hash12(id + 9.1);
  float chip = gnoise(uv * vec2(220.0, 220.0), vec2(220.0)) * 0.0016;
  float mx = min(fx, 1.0 - fx) * 0.225;
  float my = min(fy, 1.0 - fy) * 0.075;
  float m = min(mx, my) + chip;
  float brick = smoothstep(0.0042, 0.0062, m);
  vec3 c1 = srgbToLinear(vec3(0.58, 0.30, 0.21));
  vec3 c2 = srgbToLinear(vec3(0.44, 0.22, 0.16));
  vec3 c3 = srgbToLinear(vec3(0.66, 0.46, 0.33));
  vec3 c4 = srgbToLinear(vec3(0.36, 0.23, 0.22));
  vec3 bc = r < 0.45 ? mix(c1, c2, r2) : r < 0.75 ? mix(c2, c4, r2) : r < 0.9 ? mix(c1, c3, r2) : mix(c3, c4, r2 * 0.5);
  float sp = gnoise(uv * 600.0, vec2(600.0));
  float sp2 = gnoise(uv * 140.0 + 2.0, vec2(140.0));
  bc *= 0.85 + 0.12 * sp + 0.1 * sp2;
  float fire = smoothstep(0.6, 0.95, fx) * step(0.85, r2);
  bc *= 1.0 - fire * 0.3;
  vec3 mort = srgbToLinear(vec3(0.62, 0.59, 0.53)) * (0.9 + 0.15 * sp);
  float streak = smoothstep(0.4, 0.8, gnoise(vec2(uv.x * 40.0, uv.y * 2.0), vec2(40.0, 2.0))) * 0.12;
  vec3 c = mix(mort, bc, brick) * (1.0 - streak);
  col = c;
  gRough = mix(0.95, 0.85, brick);
  gAO = mix(0.6, 1.0, brick);
  return brick * 0.8 + sp * 0.05 + sp2 * 0.05;
}`;

/**
 * Dense small-leaved hedge / clipped shrub surface (privet, box, yew): several overlapping layers of scattered
 * pointed leaves at random angles, each a little dome with a midrib, over a dark twiggy interior. Reads as a mass
 * of individual leaves (not bumps) both in colour and in the normal map. uv: 0.6 m square (leaves ~2-3.5 cm).
 */
const HEDGE = /* glsl */ `
// one layer of scattered leaves: height of the topmost leaf over this texel (-1 = none); lid = leaf id, lt = along
float leafLayer(vec2 p, vec2 per, float seed, float len, inout float lid, inout float lt) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float best = -1.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 c = mod(i + g, per);
      vec2 o = hash22(c + seed);
      float a = hash12(c + seed + 3.7) * 6.2831853;
      vec2 d = f - (g + o);
      float ca = cos(a), sa = sin(a);
      vec2 q = vec2(ca * d.x + sa * d.y, -sa * d.x + ca * d.y);
      float hr = hash12(c + seed + 9.1);
      float L = len * (0.8 + 0.4 * hr);
      float t = q.x / L;
      if (abs(t) >= 1.0) continue;
      // pointed leaf: widest a little behind the middle, tapering to the tip
      float wAt = L * 0.4 * sqrt(1.0 - t * t) * (1.0 - 0.3 * t);
      float e = abs(q.y) / max(wAt, 1e-4);
      if (e >= 1.0) continue;
      float tilt = (hash12(c + seed + 5.3) - 0.5) * 0.5;
      float hgt = 0.3 * sqrt(1.0 - t * t) * (1.0 - e * e) + tilt * t - 0.05 * (1.0 - smoothstep(0.0, 0.16, e));
      if (hgt > best) { best = hgt; lid = hash12(c + seed + 1.3); lt = t; }
    }
  return best;
}
float surf(vec2 uv, out vec3 col) {
  float h = -0.75 + 0.12 * fbm(uv * 12.0, vec2(12.0), 3);
  float id = 0.0, lt = 0.0, layer = -1.0;
  for (int k = 0; k < 4; k++) {
    float fk = float(k);
    float per = k == 0 ? 20.0 : (k == 1 ? 26.0 : (k == 2 ? 30.0 : 24.0));
    float lid = 0.0, llt = 0.0;
    float lh = leafLayer(uv * per + fk * 0.37, vec2(per), 11.0 * fk + 2.0, 0.85, lid, llt);
    if (lh < -0.5) continue;
    lh += fk * 0.22 - 0.35;
    if (lh > h) { h = lh; id = lid; lt = llt; layer = fk; }
  }
  float leafy = layer < 0.0 ? 0.0 : 1.0;
  // deeper layers sit in the shade of the outer ones
  float depth = leafy * (0.55 + 0.15 * layer);
  vec3 dark = srgbToLinear(vec3(0.05, 0.07, 0.03));
  vec3 g1 = srgbToLinear(vec3(0.13, 0.24, 0.07));
  vec3 g2 = srgbToLinear(vec3(0.28, 0.40, 0.12));
  vec3 g3 = srgbToLinear(vec3(0.40, 0.48, 0.16));
  vec3 c = mix(g1, g2, id);
  c = mix(c, g3, smoothstep(0.86, 0.98, id) * 0.8);
  c *= 0.85 + 0.25 * smoothstep(-0.8, 0.9, lt);
  c = mix(dark, c, depth);
  col = c;
  // small leaves at every angle scatter the highlight: no coherent sheen over a clipped surface
  gRough = mix(0.95, 0.8 + 0.12 * id, leafy);
  gAO = mix(0.35, 0.65 + 0.12 * layer, leafy);
  return h * 0.6;
}`;

/** painted render / plaster. uv: 2 m square */
const PLASTER = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float n = fbm(uv * 8.0, vec2(8.0), 6);
  float sp = gnoise(uv * 300.0, vec2(300.0));
  float stain = smoothstep(0.2, 0.7, fbm(vec2(uv.x * 10.0, uv.y * 1.0) + 3.0, vec2(10.0, 1.0), 3));
  vec3 c = vec3(0.93) * (0.93 + 0.05 * n + 0.03 * sp);
  c *= 1.0 - stain * 0.12;
  col = c;
  gRough = 0.9;
  return n * 0.3 + sp * 0.15;
}`;

/** generic grunge (roughness variation / AO for painted metal etc). */
const GRUNGE = /* glsl */ `
float surf(vec2 uv, out vec3 col) {
  float n = fbm(uv * 6.0, vec2(6.0), 6);
  float sp = gnoise(uv * 120.0, vec2(120.0));
  col = vec3(0.8 + 0.15 * n + 0.05 * sp);
  gRough = clamp(0.5 + 0.35 * n + 0.1 * sp, 0.2, 1.0);
  gAO = 0.85 + 0.15 * n;
  return n * 0.5 + sp * 0.2;
}`;

export class GardenTextures {
  readonly wood: PbrSet;
  readonly bark: PbrSet;
  readonly birch: PbrSet;
  readonly rock: PbrSet;
  readonly shingle: PbrSet;
  readonly tiles: PbrSet;
  readonly shiplap: PbrSet;
  readonly brick: PbrSet;
  readonly hedge: PbrSet;
  readonly plaster: PbrSet;
  readonly grunge: PbrSet;
  readonly leaves: LeafAtlas;
  readonly maxAniso: number;

  constructor(renderer: THREE.WebGLRenderer) {
    const b = new TexBaker(renderer);
    this.maxAniso = b.maxAniso;
    const set = (src: string, w: number, h: number, ns: number, defines: Record<string, string | number> = {}, orm = false): PbrSet => {
      const m = b.material(surfShader(src, w, h, ns), { defines });
      const s: PbrSet = { map: b.bake(m, w, h, 0, true), normalMap: b.bake(m, w, h, 1, false) };
      if (orm) s.ormMap = b.bake(m, w / 2, h / 2, 2, false);
      m.dispose();
      return s;
    };
    const v3 = (r: number, g: number, bb: number) => `srgbToLinear(vec3(${r.toFixed(3)}, ${g.toFixed(3)}, ${bb.toFixed(3)}))`;
    this.wood = set(WOOD, 512, 1024, 3.0, {}, true);
    this.bark = set(BARK, 512, 1024, 4.0);
    this.birch = set(BIRCH, 512, 1024, 2.5, {}, true);
    this.rock = set(ROCK, 512, 512, 3.0, {}, true);
    this.shingle = set(ROOF, 512, 512, 3.0, { ROWS: '5.0', COLS: '3.0', BASE_A: v3(0.22, 0.24, 0.22), BASE_B: v3(0.30, 0.31, 0.28), MOSS: '0.5', ROUGH: '0.9' }, true);
    this.tiles = set(ROOF, 512, 512, 2.5, { ROWS: '3.0', COLS: '3.0', BASE_A: v3(0.42, 0.24, 0.18), BASE_B: v3(0.33, 0.20, 0.16), MOSS: '0.8', ROUGH: '0.8', TILE: 1 }, true);
    this.shiplap = set(SHIPLAP, 512, 512, 3.0, { PAINT: v3(0.50, 0.57, 0.47) }, true);
    this.brick = set(BRICK, 1024, 1024, 2.0, {}, true);
    this.hedge = set(HEDGE, 512, 512, 2.5, {}, true);
    this.plaster = set(PLASTER, 256, 256, 1.0);
    this.grunge = set(GRUNGE, 256, 256, 1.0, {}, true);
    b.dispose();
    this.leaves = buildLeafAtlas(this.maxAniso);
  }
}
