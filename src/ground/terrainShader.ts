// GLSL for the terrain: CDLOD vertex morph + height displacement (shared by the colour and shadow passes) and the
// per-pixel ground material (injected into MeshStandardMaterial so three's lights, shadows, fog, env map apply).
// Owner: terrain-render.
import { FENCE } from '../world/layout';
import { GROUND_GLSL, TREAD, WEAR_REF } from './GroundTextures';
import { LAYER, LAYER_RELIEF } from './terrainMaterials';
import { SURROUND_BLEND, SURROUND_GLSL } from './terrainSurround';

/** Vertex-side declarations: ground sampling, surroundings, CDLOD morph. */
export function terrainVertexPars(levels: number): string {
  return /* glsl */ `
${GROUND_GLSL}
${SURROUND_GLSL}
#define TERRAIN_LEVELS ${levels}
attribute vec4 aNode;                 // x0, z0, size, level
uniform vec3 uTerrainCam;             // camera position (morph distances; y relative to the y=0 reference plane)
uniform vec2 uTerrainMorph[TERRAIN_LEVELS];
uniform float uTerrainGridN;

uniform sampler2D uGroundDetailTex;
// height (x) and gradient (yz) of the rendered ground; gradient from the mip-mapped detail map at a mip level
// matching the vertex spacing (smooth normals for coarse vertices, 2 taps per vertex)
vec3 terrainHeightGrad(vec2 p, float lod) {
  vec2 uv = groundUV(p);
  float hIn = textureLod(uHeightTex, uv, 0.0).r;   // clamp-to-edge outside the garden
  vec2 gIn = textureLod(uGroundDetailTex, uv, lod).xy;
  float dOut = gardenOutsideDist(p);
  if (dOut <= 0.0) return vec3(hIn, gIn);
  float t = smoothstep(0.0, ${SURROUND_BLEND.toFixed(2)}, dOut);
  return vec3(mix(hIn, surroundFreeHeight(p), t), surroundFreeGrad(p) * t);
}

// morphed world xz of this vertex (xy) and the node's vertex spacing (z)
vec3 terrainMorphXZ(out float morphK) {
  float spacing = aNode.z / uTerrainGridN;
  vec2 g = position.xz;
  vec2 p = aNode.xy + g * spacing;
  vec2 d = p - uTerrainCam.xz;
  float dist = sqrt(dot(d, d) + uTerrainCam.y * uTerrainCam.y);
  vec2 m = uTerrainMorph[int(aNode.w + 0.5)];
  morphK = clamp((dist - m.x) * m.y, 0.0, 1.0);
  p -= mod(g, 2.0) * spacing * morphK;
  return vec3(p, spacing);
}
`;
}

/** Computes tXZ, tH, tN (world) for this vertex. */
export const TERRAIN_VERTEX_MAIN = /* glsl */ `
  float tMorphK;
  vec3 tMorph = terrainMorphXZ(tMorphK);
  vec2 tXZ = tMorph.xy;
  vec3 tHG = terrainHeightGrad(tXZ, log2(max(tMorph.z * 50.0, 1.0)));
  float tH = tHG.x;
  vec3 tN = normalize(vec3(-tHG.y, 1.0, -tHG.z));
`;

export const TERRAIN_FRAGMENT_PARS = /* glsl */ `
${GROUND_GLSL}
${SURROUND_GLSL}
uniform vec3 uTerrainCam;
uniform sampler2D uGroundDetailTex;
// layer 0: R grassFlat, G wetness, B compaction rise, A loose change; layer 1: tyre prints (GroundTextures header)
uniform highp sampler2DArray uTerrainWearTex;
uniform highp sampler2DArray uMatA;
uniform highp sampler2DArray uMatB;
uniform float uTileInv[5];
uniform vec4 uTerrainMisc;      // x: debug view, y: micro-normal strength, z: height-blend contrast, w: blend depth
uniform vec4 uTerrainLook;      // x: albedo gain, y: wet darkening, z: cavity AO strength, w: stripe strength
uniform float uTerrainPom;      // gravel parallax-occlusion strength (0 = off)
varying vec2 vTerrainXZ;
varying vec3 vTerrainN;
varying float vTerrainLevel;
varying float vTerrainMorphK;
varying float vTerrainY;

const mat2 TR_ROT = mat2(0.7986355, 0.6018150, -0.6018150, 0.7986355);

// One layer, two decorrelated taps (rotated + rescaled) blended by a macro mask with height awareness.
void terrainSampleLayer(int L, vec2 xz, vec2 dx, vec2 dy, float mask, out vec4 A, out vec4 B) {
  float inv = uTileInv[L];
  float fl = float(L);
  vec2 uv1 = xz * inv + vec2(0.137, 0.71) * fl;
  vec4 a1 = textureGrad(uMatA, vec3(uv1, fl), dx * inv, dy * inv);
  vec4 b1 = textureGrad(uMatB, vec3(uv1, fl), dx * inv, dy * inv);
  float s2 = inv * 0.578;
  vec2 uv2 = (TR_ROT * xz) * s2 + vec2(0.43, 0.29) + vec2(0.31, 0.17) * fl;
  vec2 dx2 = (TR_ROT * dx) * s2, dy2 = (TR_ROT * dy) * s2;
  vec4 a2 = textureGrad(uMatA, vec3(uv2, fl), dx2, dy2);
  vec4 b2 = textureGrad(uMatB, vec3(uv2, fl), dx2, dy2);
  // the rotated tap's tangent normal is in rotated texture space: bring it back to world xz
  vec2 n2 = b2.xy * 2.0 - 1.0;
  n2 = n2 * TR_ROT;   // = transpose(TR_ROT) * n2
  b2.xy = n2 * 0.5 + 0.5;
  float t = clamp((mask - 0.5) * 6.0 + (a2.a - a1.a) * 0.8 + 0.5, 0.0, 1.0);
  A = mix(a1, a2, t);
  B = mix(b1, b2, t);
}

// ---- tyre prints: the knob pattern of the car's tyres (CarModel: 4 staggered rows of 8.4 x 8.6 mm knobs at
// +-6.6 / +-19.8 mm, 34 per row = 13.3 mm pitch; two tilted shoulder rows at +-30 mm that only print in soft soil).
// sig: tyre-surface coordinate (m), v: lateral position on the tyre (m). Returns how far the soil is pressed in
// (1 = under a knob). e = edge softness (m) along sig / v; fade -> 1 band-limits the pattern to its mean coverage
// once a pixel spans about half a pitch (no shimmer at distance). grow: crumbs breaking into / out of the hole
// edges (m); hard: 0 soft .. 1 firm soil, where the crowned tyre's outer rows and shoulders print shallower.
#define TR_PITCH ${TREAD.pitch.toFixed(6)}
#define TR_PERIOD ${TREAD.period.toFixed(6)}
#define TR_VREF ${TREAD.vRef.toFixed(4)}
float trBox(float x, float h, float e) { return 1.0 - smoothstep(h - e, h + e, abs(x)); }
float treadDent(float sig, float v, vec2 e, vec2 fade, float grow, float hard) {
  float vc, off, ha, hb, k, row;
  if (abs(v) < 0.0264) {
    row = clamp(floor((v + 0.0264) * (1.0 / 0.0132)), 0.0, 3.0);
    vc = row * 0.0132 - 0.0198;
    off = mod(row, 2.0) * 0.5;
    ha = 0.0039; hb = 0.004; k = 1.0 - 0.35 * hard * step(0.013, abs(vc));
  } else {
    row = v > 0.0 ? 4.0 : 5.0;
    vc = sign(v) * 0.0302;
    off = v > 0.0 ? 0.75 : 0.25;
    ha = 0.003; hb = 0.0036; k = 0.6 * (1.0 - 0.7 * hard);
  }
  float q = sig * (1.0 / TR_PITCH) - off;
  float b = (fract(q + 0.5) - 0.5) * TR_PITCH;
  // knobs wear unevenly and soil gives way unevenly: per-knob depth
  k *= 0.72 + 0.28 * fract(sin(floor(q + 0.5) * 12.9898 + row * 78.233) * 43758.5453);
  float dv = mix(trBox(v - vc, ha + grow, e.y), 0.6, fade.y);
  float ds = mix(trBox(b, hb + grow, e.x), 0.6, fade.x);
  return dv * ds * k * trBox(v, 0.0335, 0.0015 + e.y);
}
`;

/** Replaces <map_fragment>: computes the whole ground surface into tAlbedo/tRough/tAO/tNormalW. */
export const TERRAIN_FRAGMENT_MAIN = /* glsl */ `
  vec2 xz = vTerrainXZ;
  vec2 dxz = dFdx(xz);
  vec2 dyz = dFdy(xz);
  vec2 guv = groundUV(xz);
  float dOut = gardenOutsideDist(xz);
  vec4 S = texture2D(uSurfaceTex, guv);
  vec4 S2 = texture(uTerrainWearTex, vec3(guv, 0.0));
#ifndef TERRAIN_NO_PRINTS
  vec4 TP = texture(uTerrainWearTex, vec3(guv, 1.0));
#else
  vec4 TP = vec4(0.5, 0.5, 0.5, 0.0);   // perf A/B probe: no prints
#endif
  // lateral position on the printing tyre; its screen derivatives give the tyre's axes (uniform control flow here)
  float tvN = TP.b * 2.0 - 1.0;
  vec2 tvD = vec2(dFdx(tvN), dFdy(tvN));
  vec4 D = texture2D(uGroundDetailTex, guv);
  vec4 N1 = texture(uMatB, vec3(xz * (1.0 / 14.0), 5.0));
  vec4 N2 = texture(uMatB, vec3(xz * (1.0 / 3.3) + 0.5, 5.0));
  float inside = 1.0 - smoothstep(0.0, 0.3, dOut);
  if (inside < 1.0) {
    // neighbours' ground beyond the fence: lawn with a few worn patches, a weedy soil strip along the fence
    float strip = 1.0 - smoothstep(0.2, 0.8, dOut + (N2.r - 0.5) * 0.9);
    // explicit gradients: this branch is non-uniform along the garden edge
    vec4 N3 = textureGrad(uMatB, vec3(xz * (1.0 / 37.0) + 0.27, 5.0), dxz * (1.0 / 37.0), dyz * (1.0 / 37.0));
    float worn = smoothstep(0.68, 0.8, N3.r + (N2.a - 0.5) * 0.25) * smoothstep(2.0, 5.0, dOut);
    float gO = (1.0 - strip * 0.75) * (1.0 - worn * 0.6) * (0.9 + 0.1 * N1.g);
    vec4 So = vec4(gO, 0.0, (1.0 - gO) * 0.2, 0.4);
    vec4 S2o = vec4(0.0, 0.14 + 0.1 * N1.r, 0.0, 0.5);
    vec3 nv = normalize(vTerrainN);
    vec4 Do = vec4(-nv.x / nv.y, -nv.z / nv.y, 0.0, 0.0);
    S = mix(So, S, inside);
    S2 = mix(S2o, S2, inside);
    D = mix(Do, D, inside);
  }
  float grass = S.r;
  float gravelT = S.g * 0.04;
  float looseT = S.b * 0.03;
  float comp = S.a;
  float flatG = S2.r;
  float wet = S2.g;
  float dig = D.z;
  float cav = D.w;

  // ---- driving wear, measured against the untouched garden (absolute packing / loose depth vary by area)
  // press: the first passes squeeze the crumbly top layer flat (loose soil drops by mm) -> smooth darker bands
  // wear:  repeated passes keep packing the line (compaction above pristine) -> dark, dense, faintly polished
  // piled: loosened / thrown soil above pristine (berms, spray, wheelspin scoops) -> light, dry, rough crumbs
  float dComp = S2.b * ${WEAR_REF.comp.toFixed(3)};
  float dLoose = (S2.a - 0.5) * ${(2 * WEAR_REF.loose).toFixed(4)};
  float press = max(smoothstep(0.0005, 0.0026, -dLoose), smoothstep(0.012, 0.07, dComp));
  float wear = smoothstep(0.03, 0.3, dComp);
  float piled = smoothstep(0.0006, 0.006, dLoose);

  // ---- layer weights from the simulated surface state
  // gravel shows soil between the stones as it thins (pristine ~26-35 mm, ruts ~15 mm, scattered < 5 mm)
  float wGrav = smoothstep(0.003, 0.025, gravelT);
  float lawn = smoothstep(0.55, 0.95, grass);
  float worn = smoothstep(0.03, 0.45, grass) * (1.0 - lawn);
  float soil = max(1.0 - lawn - worn, 0.0);
  // tyres press the crumbly top into the packed layer
  float looseAmt = smoothstep(0.0015, 0.012, looseT) * (1.0 - press);
  looseAmt = max(looseAmt, piled);
  looseAmt = max(looseAmt, clamp(dig / 0.012, 0.0, 1.0) * 0.8);
  looseAmt *= 1.0 - 0.6 * smoothstep(0.5, 1.0, comp) * (1.0 - piled);
  float keep = 1.0 - wGrav;
  bool skipLayers = abs(uTerrainMisc.x - 9.0) < 0.5;   // debug view 9: perf probe without material layers
  if (skipLayers) { wGrav = 0.0; lawn = 0.0; worn = 0.0; soil = 0.0; keep = 0.0; }
  float wl[5];
  wl[0] = soil * (1.0 - looseAmt) * keep;
  wl[1] = soil * looseAmt * keep;
  wl[2] = wGrav;
  wl[3] = lawn * keep;
  wl[4] = worn * keep;

  float mask = N2.b * 0.6 + N1.a * 0.4;

  // ---- parallax occlusion on gravel near the camera: at RC-car eye height the stones must hide the gaps
  // between them (a flat texture reads as crazy paving). Marches the gravel height along the view ray (the
  // dominant one of terrainSampleLayer's two taps, one fetch per step); every layer is then sampled at the found
  // point. Faded out by 2.8 m and with the gravel weight.
  vec2 lxz = xz;
  if (wGrav > 0.05 && uTerrainPom > 0.0 && !skipLayers) {
    vec3 Vw = uTerrainCam - vec3(xz.x, vTerrainY, xz.y);
    float vd = length(Vw);
    float pomK = min(uTerrainPom, 1.0) * wGrav * (1.0 - smoothstep(1.2, 2.8, vd));
    if (pomK > 0.02) {
      Vw /= vd;
      // xz shift per unit of layer height (h 0..1 spans the layer relief)
      vec2 dirH = Vw.xz / max(Vw.y, 0.12) * (${(LAYER_RELIEF[LAYER.gravel] * 0.85).toFixed(5)} * pomK);
      const float HREF = 0.45;   // the rasterised surface sits at this layer height
      const float GL = ${LAYER.gravel.toFixed(1)};
      float inv = uTileInv[${LAYER.gravel}];
      // the tap's uv is affine in xz: uv(xz + dirH * k) = uv0 + duv * k
      vec2 uv0, duv, gx, gy;
      if (mask < 0.5) {
        uv0 = xz * inv + vec2(0.137, 0.71) * GL;
        duv = dirH * inv; gx = dxz * inv; gy = dyz * inv;
      } else {
        float s2 = inv * 0.578;
        uv0 = (TR_ROT * xz) * s2 + vec2(0.43, 0.29) + vec2(0.31, 0.17) * GL;
        duv = (TR_ROT * dirH) * s2; gx = (TR_ROT * dxz) * s2; gy = (TR_ROT * dyz) * s2;
      }
      float nSteps = floor(mix(10.0, 4.0, smoothstep(0.15, 0.6, Vw.y)));
      float ds = 1.0 / nSteps;
      // linear search from the top of the relief down, then one secant step between the bracketing levels
      float sA = 1.0, dA = -1.0;   // last level above the surface and (height - level) there (< 0)
      for (int i = 0; i <= 10; i++) {
        float sl = 1.0 - float(i) * ds;
        float d = textureGrad(uMatA, vec3(uv0 + duv * (sl - HREF), GL), gx, gy).a - sl;
        if (d >= 0.0) {
          float sHit = i == 0 ? sl : mix(sA, sl, -dA / max(d - dA, 1e-4));
          lxz = xz + dirH * (sHit - HREF);
          break;
        }
        sA = sl;
        dA = d;
        if (sl <= 0.0) break;
      }
    }
  }

  // ---- sample active layers, height-blend
  vec4 la[5];
  vec4 lb[5];
  float sc[5];
  float smax = -1.0;
  for (int L = 0; L < 5; L++) {
    sc[L] = -1.0;
    la[L] = vec4(0.0);
    lb[L] = vec4(0.5, 0.5, 1.0, 1.0);
    if (wl[L] < 0.004) continue;
    terrainSampleLayer(L, lxz, dxz, dyz, mask, la[L], lb[L]);
    sc[L] = wl[L] + la[L].a * uTerrainMisc.z * min(wl[L] * 3.0, 1.0);
    smax = max(smax, sc[L]);
  }
  float floorS = smax - uTerrainMisc.w;
  vec4 accA = vec4(0.0);
  vec4 accB = vec4(0.0);
  float accW = 0.0;
  for (int L = 0; L < 5; L++) {
    float b = max(sc[L] - floorS, 0.0);
    accA += la[L] * b;
    accB += lb[L] * b;
    accW += b;
  }
  accA /= max(accW, 1e-5);
  accB /= max(accW, 1e-5);
  vec3 albedo = accA.rgb;
  float hMicro = accA.a;
  vec2 nxy = accB.xy * 2.0 - 1.0;
  float rough = accB.z;
  float ao = accB.w;

  float lawnW = (wl[3] + 0.5 * wl[4]);
  float soilW = wl[0] + wl[1];
  // dielectric specular strength (MeshPhysical specularIntensity, scales F0 and F90): dry porous soil is dull
  float tSpec = (wl[0] * 0.34 + wl[1] * 0.22 + wl[2] * 0.6 + wl[3] * 0.4 + wl[4] * 0.3)
              / max(wl[0] + wl[1] + wl[2] + wl[3] + wl[4], 1e-4);

  // ---- macro variation (breaks tiling, adds life at distance)
  float mac = N1.r - 0.5;
  float mac2 = N2.g - 0.5;
  albedo *= uTerrainLook.x * (1.0 + 0.24 * mac + 0.12 * mac2);
  vec3 lush = vec3(0.82, 1.0, 0.78);
  vec3 dry = vec3(1.22, 1.1, 0.72);
  albedo *= mix(vec3(1.0), mix(lush, dry, smoothstep(0.3, 0.75, N1.g)), lawnW * 0.55);
  albedo *= mix(vec3(1.0), vec3(1.06, 0.98, 0.92), soilW * smoothstep(0.4, 0.8, N1.b) * 0.8);
  // mowing stripes (garden: east-west passes, neighbours: north-south)
  float stripeC = inside > 0.5 ? xz.y : xz.x;
  float stripe = smoothstep(-0.25, 0.25, sin(stripeC * 3.14159 / 0.85));
  albedo *= 1.0 + lawnW * (stripe - 0.5) * uTerrainLook.w;
  // flattened grass shows lighter, yellower, slightly glossy blade backs
  albedo = mix(albedo, albedo * vec3(1.32, 1.24, 0.86), flatG * lawnW * 0.75);
  rough -= flatG * lawnW * 0.12;
  // compaction: packed soil is a little darker (fewer air voids; warm, it must not go grey) and slightly smoother
  albedo *= mix(vec3(1.0), vec3(0.94, 0.925, 0.91), comp * soilW);
  rough -= 0.03 * comp * soilW * (1.0 - looseAmt);
  // the driving line (relative to the untouched ground, so it reads from the first pass on): pressed bands are
  // darker and smoother; a line packed by many passes is clearly darker and dense. Packed soil darkens warm (a
  // uniform darkening under the blue sky light reads as tarmac / concrete in shade) and stays matte while dry —
  // only a damp line gets the dull polish. Loosened and thrown soil dries out lighter and rougher, so lanes +
  // berms read as a two-tone band from the standing cameras.
  float pressS = press * soilW;
  float wearS = wear * soilW;
  float piledS = piled * soilW * (1.0 - pressS);
  albedo *= mix(vec3(1.0), vec3(0.87, 0.82, 0.76), pressS) * mix(vec3(1.0), vec3(0.84, 0.76, 0.67), wearS);
  albedo *= 1.0 + 0.12 * piledS;
  float damp = smoothstep(0.3, 0.55, wet);
  rough += (-0.06 * pressS - 0.08 * wearS) * (0.4 + 0.6 * damp) + 0.05 * piledS;
  rough = mix(rough, max(rough, 0.76), soilW * (1.0 - damp));
  tSpec += (0.02 * pressS + 0.06 * wearS) * damp - 0.04 * wearS * (1.0 - damp) - 0.05 * piledS;
  // dug below the pristine surface: subsoil is darker, redder and holds moisture
  float dug = smoothstep(0.002, 0.025, -dig) * keep * (1.0 - lawnW);
  albedo *= mix(vec3(1.0), vec3(0.94, 0.9, 0.87), dug);
  // gravel ruts: stones pushed down and aside, dusty fines churned up between them, shadowed floors
  albedo *= 1.0 - 0.2 * smoothstep(0.003, 0.018, -dig) * wGrav;
  wet = clamp(wet + dug * wet * 0.5, 0.0, 1.0);

  // ---- tyre print: knob pattern of the last tyre that rolled over the cell (GroundTextures.stampWheel). Only soil
  // takes it (stones and turf don't); deep and crisp in loose / soft / wet soil, faint on a hard-packed line,
  // covered by thrown soil. Smeared prints (wheelspin, slides) come with a low crispness (TP.a).
  float tAmp = TP.a * inside * min(soilW + 0.7 * wl[4], 1.0) * (1.0 - 0.75 * smoothstep(0.6, 0.92, comp))
             * (1.0 - 0.7 * piledS);
  float dent = 0.0;
  float dentRes = 0.0;   // 1 = pattern resolved, 0 = averaged out (far / grazing)
  vec2 tGrad = vec2(0.0);
  if (tAmp > 0.02 && !skipLayers) {
    // the tyre's right axis = world gradient of the stored lateral position (screen derivatives -> world xz)
    float det = dxz.x * dyz.y - dxz.y * dyz.x;
    vec2 gv = vec2(tvD.x * dyz.y - tvD.y * dxz.y, tvD.y * dxz.x - tvD.x * dyz.x) / (abs(det) > 1e-14 ? det : 1e-14);
    float gvl = length(gv);
    vec2 cs = TP.rg * 2.0 - 1.0;
    float csl = length(cs);
    // |grad| = 1 / TR_VREF = 20 inside a print; much steeper in the texel between a print's edge and unprinted
    // ground (the stored position jumps there) or between two prints, where the pattern would be garbage; there the
    // interpolated phase vector also shrinks (and atan(0, 0) is undefined)
    tAmp *= smoothstep(2.0, 6.0, gvl) * (1.0 - smoothstep(30.0, 45.0, gvl)) * smoothstep(0.25, 0.5, csl);
    if (tAmp > 0.02) {
      vec2 rgt = gv / gvl;
      vec2 fwd = vec2(rgt.y, -rgt.x);
      float sig = atan(cs.y, cs.x) * (TR_PERIOD / 6.2831853);
      float vv = tvN * TR_VREF;
      // pixel footprint along the tyre's circumference / across it
      vec2 fp = vec2(length(vec2(dot(dxz, fwd), dot(dyz, fwd))), length(vec2(dot(dxz, rgt), dot(dyz, rgt))));
      vec2 fade = smoothstep(vec2(0.2 * TR_PITCH), vec2(0.5 * TR_PITCH), fp);
      vec2 e = min(vec2(0.0006) + 0.5 * fp, vec2(0.0022));
      float grow = (hMicro - 0.45) * 0.0016 * (1.0 - max(fade.x, fade.y));
      float hard = smoothstep(0.45, 0.85, comp) * (1.0 - damp);
      dent = treadDent(sig, vv, e, fade, grow, hard);
      vec2 h = max(0.5 * e, vec2(0.0003));
      float dS = treadDent(sig + h.x, vv, e, fade, grow, hard) - dent;
      float dV = treadDent(sig, vv + h.y, e, fade, grow, hard) - dent;
      tGrad = (dS / h.x) * fwd + (dV / h.y) * rgt;
      dentRes = 1.0 - max(fade.x, fade.y);
    }
  }
  float dk = dent * tAmp;
  // knob holes are pressed smooth and a little darker; the soil squeezed up between the knobs stays crumbly and
  // dry (zero mean: the averaged-out pattern leaves the band's tone to the press / wear terms above)
  albedo *= 1.0 + tAmp * (0.03 - 0.085 * dent);
  rough -= 0.08 * dk;
  ao *= 1.0 - 0.18 * dk * dentRes;

  // ---- wetness: darker, glossier, smoother mud; water pools in rut floors
  // A smooth moisture gradient would read as a soft dark blob: break the drying front up into irregular damp
  // patches and let crumb / stone tops dry first (only inside the transition band; puddles and dry soil stay put).
  float wetBand = smoothstep(0.1, 0.35, wet) * (1.0 - smoothstep(0.8, 1.0, wet));
  float wetN = wet + wetBand * ((N2.g - 0.5) * 0.45 + (N2.a - 0.5) * 0.35 - (hMicro - 0.45) * 0.4);
  float wetS = smoothstep(0.22, 0.85, wetN);
  float porosity = mix(1.0, 0.35, wGrav) * mix(1.0, 0.55, lawnW);
  albedo *= 1.0 - uTerrainLook.y * wetS * porosity;
  float wetRough = mix(0.55, 0.36, smoothstep(0.6, 1.0, wet));
  rough = mix(rough, min(rough, wetRough), wetS * mix(1.0, 0.4, lawnW));
  // pressed driving lines are smoother; wet soil slumps
  float microK = (1.0 - 0.6 * wetS * keep * (1.0 - lawnW)) * (1.0 - 0.4 * pressS - 0.25 * wearS);
  // standing water only where it is very wet AND locally concave (rut floors, tyre scoops), filling the
  // micro-relief from the bottom up
  float pool = smoothstep(0.7, 0.98, wet) * clamp(-cav / 0.003 - dig / 0.08, 0.0, 1.0);
  float water = clamp(pool * 1.5 - hMicro, 0.0, 1.0) * (1.0 - lawnW);
  albedo *= 1.0 - 0.3 * water;
  rough = mix(rough, 0.03, water);
  // wet films: F0 of water ~0.02 => specularIntensity ~0.5-0.6 (three scales F90 with it too)
  tSpec = mix(tSpec, 0.6, max(wetS * mix(1.0, 0.5, lawnW), water));
  microK *= 1.0 - water;
  // knob holes in wet mud: smeared smooth, glossy floors
  rough = mix(rough, rough * 0.65, dk * wetS);

  // ---- cavity occlusion (rut floors, hoof prints of the tyres), slight crest lift
  ao *= clamp(1.0 + cav * uTerrainLook.z, 0.45, 1.0);
  albedo *= 1.0 + clamp(cav * 6.0, 0.0, 0.06);

  // ---- normal: macro (live height field) + micro (material), UDN-style
  vec3 Nm = normalize(vec3(-D.x, 1.0, -D.y));
  vec3 Tm = normalize(vec3(1.0, D.x, 0.0));
  vec3 Bm = normalize(vec3(0.0, D.y, 1.0));
  nxy *= uTerrainMisc.y * microK;
  // tyre print: the knob faces press the crumb relief smooth, the hole walls tilt the normal (~2.4 mm deep holes)
  nxy = nxy * (1.0 - 0.6 * dk) + tGrad * (0.0024 * tAmp * (1.0 - water));
  nxy *= min(1.0, 0.9 / max(length(nxy), 1e-4));
  vec3 nT = vec3(nxy, sqrt(max(1.0 - dot(nxy, nxy), 0.04)));
  vec3 tNormalW = normalize(Tm * nT.x + Bm * nT.y + Nm * nT.z);
  // specular anti-aliasing: normal variance within the pixel footprint raises roughness
  vec3 nfw = fwidth(tNormalW);
  rough = clamp(rough + 0.6 * max(max(nfw.x, nfw.y), nfw.z), 0.03, 1.0);

  vec3 tAlbedo = clamp(albedo, 0.0, 1.0);
  float tRough = rough;
  float tAO = clamp(ao, 0.0, 1.0);

  if (uTerrainMisc.x > 0.5) {
    int dbg = int(uTerrainMisc.x + 0.5);
    if (dbg == 1) {
      int lv = int(vTerrainLevel + 0.5);
      vec3 lc = lv == 0 ? vec3(1.0, 0.2, 0.2) : lv == 1 ? vec3(1.0, 0.7, 0.1) : lv == 2 ? vec3(0.9, 1.0, 0.1)
              : lv == 3 ? vec3(0.2, 1.0, 0.3) : lv == 4 ? vec3(0.1, 0.8, 1.0) : lv == 5 ? vec3(0.3, 0.3, 1.0)
              : lv == 6 ? vec3(0.8, 0.3, 1.0) : vec3(1.0);
      tAlbedo = lc * mix(0.35, 1.0, 1.0 - vTerrainMorphK);
    } else if (dbg == 2) {
      tAlbedo = tNormalW * 0.5 + 0.5;
    } else if (dbg == 3) {
      tAlbedo = vec3(soilW, lawnW, wGrav);
    } else if (dbg == 4) {
      tAlbedo = vec3(tRough);
    } else if (dbg == 5) {
      tAlbedo = vec3(tSpec);
    } else if (dbg == 6) {
      tAlbedo = vec3(tAO);
    } else if (dbg == 7) {
      tAlbedo = vec3(clamp(-dig / 0.03, 0.0, 1.0), clamp(dig / 0.015, 0.0, 1.0), clamp(-cav / 0.01, 0.0, 1.0));
    } else if (dbg == 8) {
      tAlbedo = vec3(press, wear, piled);
    } else if (dbg == 10) {
      tAlbedo = vec3(dent, tAmp, TP.a);
    }
  }
  diffuseColor.rgb = tAlbedo;
`;

export const TERRAIN_AO_FRAGMENT = /* glsl */ `
  {
    float dotNVao = saturate(dot(geometryNormal, geometryViewDir));
    reflectedLight.indirectDiffuse *= tAO;
    float specOcc = saturate(pow(dotNVao + tAO, exp2(-16.0 * material.roughness - 1.0)) - 1.0 + tAO);
    // skyline occlusion: the env map is open sky, but the garden is walled in (fence along the grid edge, the
    // hedges, trees and houses beyond). Reflection rays below that skyline see dark wood and foliage, not sky;
    // without this, wet / glossy ground mirrors bright sky (a pale halo round the puddle at dusk) where the
    // planar water next to it shows dark trees.
    vec3 Rw = reflect(-geometryViewDir, normal) * mat3(viewMatrix);   // view -> world (rotation only)
    float rl = max(length(Rw.xz), 1e-4);
    vec2 dh = Rw.xz / rl;
    vec2 sgn = step(0.0, dh) * 2.0 - 1.0;
    vec2 tt = (uGroundMin + uGroundSize * step(0.0, dh) - vTerrainXZ) / (sgn * max(abs(dh), vec2(1e-3)));
    float tf = max(min(tt.x, tt.y), 0.05);
    tf = mix(tf, 40.0, step(0.001, gardenOutsideDist(vTerrainXZ)));
    float skyTan = max(${FENCE[0].height.toFixed(2)} / tf, 6.0 / (tf + 12.0));
    float sw = 0.05 + 0.4 * material.roughness * material.roughness;
    specOcc *= mix(0.22, 1.0, smoothstep(skyTan - sw, skyTan + sw, Rw.y / rl));
    reflectedLight.indirectSpecular *= specOcc;
    // micro-shadowing: crevices also lose some direct light
    float micro = mix(1.0, tAO, 0.55);
    reflectedLight.directDiffuse *= micro;
    reflectedLight.directSpecular *= micro;
  }
`;
