// Grass blade material (owner: grass): MeshStandardMaterial + onBeforeCompile so the lawn gets three's lighting
// (sun/moon + its soft shadow, hemisphere, environment IBL, fog). Local lights (lamp & headlight spots, tail glow)
// do NOT go through three's per-light loops: those evaluate every light, every spot shadow with the 9-tap tent
// filter and a per-vertex shadow coordinate for each blade, which made the lawn cost ~2-3x more at night. They come
// from grassLights.ts instead (a dynamic, culled list of the visible lights, one-tap spot shadows).
//
// Vertex stage builds every blade procedurally:
//   tile instance + blade index -> stable world position (R2 sequence + per-tile rotation + jitter)
//   live ground: height (GROUND_GLSL), grass cover (thins/shortens), loose soil & gravel on top (buries),
//                grassFlat + flatDir (blades lie down along the driving direction -> mowed-lawn sheen stripes)
//   static mask: obstacle exclusion, unmowed fringes, dry patches, clover / daisy clumps
//   wind gusts + flutter, real-time push from the car's chassis and tyres
//   curved, tapered blade (quadratic Bezier with length preservation), LOD fade by rank, >= 1 px width;
//   three blade kinds share one draw: grass blades, white-clover leaflets, lawn daisies
// Fragment stage: per-blade colour, root AO, rounded cross-section normal, far-field normal blend,
//   thin-leaf translucency in RE_Direct (back light & forward scattering, shadowed like the light itself).
// No discard / alpha anywhere, so early-z stays effective (tiles are submitted front to back).
//
// Texture units used by this material besides three's own (directional shadow map, env map, DFG LUT):
//   uHeightTex, uSurfaceTex, uSurfaceTex2 (GroundTextures) + uGrassMask  = 4, + up to GRASS_MAX_SHADOWS (4) spot
//   shadow maps (grassLights.ts). three's own spot shadow samplers are unused, so the compiler drops them.
import * as THREE from 'three';
import { SURFACE_REF } from '../core/config';
import { GROUND_GLSL, type GroundUniforms } from './GroundTextures';
import { GRASS_TILE } from './grassGeometry';
import { GRASS_LIGHTS_LOOP, GRASS_LIGHTS_PARS, type GrassLightUniforms } from './grassLights';

export interface GrassUniforms {
  [name: string]: THREE.IUniform;
  uTime: THREE.IUniform<number>;
  uCamPos: THREE.IUniform<THREE.Vector3>;
  /** world size of one pixel per metre of distance */
  uPixelAngle: THREE.IUniform<number>;
  /** x full-density radius D0, y density falloff exponent, z max range, w LOD distance scale (telephoto zoom, <= 1) */
  uLod: THREE.IUniform<THREE.Vector4>;
  /** x min height, y max height, z base width, w root jitter amplitude (m) */
  uBlade: THREE.IUniform<THREE.Vector4>;
  /** xy wind direction, z strength (rad of lean), w unused */
  uWind: THREE.IUniform<THREE.Vector4>;
  /** gust field advection offset (m), integrated on the CPU */
  uWindOfs: THREE.IUniform<THREE.Vector2>;
  uCarMat: THREE.IUniform<THREE.Matrix4>;
  /** x halfX, y halfZ, z chassis bottom (local y), w active 0/1 */
  uCarHull: THREE.IUniform<THREE.Vector4>;
  /** xy horizontal velocity, z horizontal speed */
  uCarVel: THREE.IUniform<THREE.Vector4>;
  /** wheel centre xyz + radius */
  uWheelPos: THREE.IUniform<THREE.Vector4[]>;
  /** wheel heading xz (unit), z half tyre width */
  uWheelDir: THREE.IUniform<THREE.Vector4[]>;
  uGrassMask: THREE.IUniform<THREE.Texture>;
  uMaskXform: THREE.IUniform<THREE.Vector4>;
  uColLush: THREE.IUniform<THREE.Color>;
  uColMid: THREE.IUniform<THREE.Color>;
  uColYellow: THREE.IUniform<THREE.Color>;
  uColDry: THREE.IUniform<THREE.Color>;
  uColTip: THREE.IUniform<THREE.Color>;
  uColWorn: THREE.IUniform<THREE.Color>;
  uColClover: THREE.IUniform<THREE.Color>;
  uColSoil: THREE.IUniform<THREE.Color>;
  /** x translucency strength, y stripe sheen strength, z AO strength, w distant-lawn calming strength */
  uLook: THREE.IUniform<THREE.Vector4>;
}

const lin = (hex: number) => new THREE.Color().setHex(hex, THREE.SRGBColorSpace);

export function createGrassUniforms(mask: THREE.Texture, maskXform: THREE.Vector4): GrassUniforms {
  return {
    uTime: { value: 0 },
    uCamPos: { value: new THREE.Vector3() },
    uPixelAngle: { value: 0.001 },
    uLod: { value: new THREE.Vector4(2.5, 1.4, 20, 1) },
    uBlade: { value: new THREE.Vector4(0.03, 0.065, 0.004, 0.004) },
    uWind: { value: new THREE.Vector4(0.8, 0.6, 0.08, 0) },
    uWindOfs: { value: new THREE.Vector2() },
    uCarMat: { value: new THREE.Matrix4() },
    uCarHull: { value: new THREE.Vector4(0.14, 0.28, -0.04, 0) },
    uCarVel: { value: new THREE.Vector4() },
    uWheelPos: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
    uWheelDir: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
    uGrassMask: { value: mask },
    uMaskXform: { value: maskXform },
    // linear-space albedos (authored in sRGB)
    uColLush: { value: lin(0x336c26) },
    uColMid: { value: lin(0x4f8a30) },
    uColYellow: { value: lin(0x88a644) },
    uColDry: { value: lin(0x9d9550) },
    uColTip: { value: lin(0xb8b06a) },
    uColWorn: { value: lin(0x8a7d45) },
    uColClover: { value: lin(0x3a6e31) },
    uColSoil: { value: lin(0x5a4430) },
    uLook: { value: new THREE.Vector4(1, 1, 1, 1) },
  };
}

const VERT_PARS = /* glsl */ `
${GROUND_GLSL}
#define GRASS_TILE ${GRASS_TILE.toFixed(4)}
#define GRAVEL_REF ${SURFACE_REF.gravel.toFixed(4)}
#define LOOSE_REF ${SURFACE_REF.loose.toFixed(4)}
// white clover plants: leaflets whose roots fall into one cell of this size (m) share a root
#define CLOVER_CELL 0.035
attribute vec2 aTile;
uniform float uTime;
uniform vec3 uCamPos;
uniform float uPixelAngle;
uniform vec4 uLod;
uniform vec4 uBlade;
uniform vec4 uWind;
uniform vec2 uWindOfs;
uniform mat4 uCarMat;
uniform vec4 uCarHull;
uniform vec4 uCarVel;
uniform vec4 uWheelPos[4];
uniform vec4 uWheelDir[4];
uniform sampler2D uGrassMask;
uniform vec4 uMaskXform;
uniform vec3 uColLush;
uniform vec3 uColMid;
uniform vec3 uColYellow;
uniform vec3 uColDry;
uniform vec3 uColTip;
uniform vec3 uColWorn;
uniform vec3 uColClover;
uniform vec3 uColSoil;
uniform vec4 uLook;
varying vec4 vGrassA;   // t, side, ao, kind (0 grass, 1 clover, 2 daisy)
varying vec3 vGrassCol; // linear albedo
varying vec4 vGrassB;   // roughness, translucency, far blend, specular scale
varying vec3 vGrassRound; // view-space cross-section rounding (added after the double-side flip)

uint gHash(uint x) {
  x ^= x >> 16; x *= 0x7feb352du;
  x ^= x >> 15; x *= 0x846ca68bu;
  x ^= x >> 16;
  return x;
}
float gB(uint h, int k) { return float((h >> uint(8 * k)) & 255u) * (1.0 / 255.0); }
float gU(uint h) { return float(h >> 8) * (1.0 / 16777216.0); }
// cheap float hash of an integer cell (no integer multiplies), 4 values in [0, 1) (Hoskins' hash42)
vec4 gHash42(vec2 p) {
  vec4 p4 = fract(p.xyxy * vec4(0.1031, 0.1030, 0.0973, 0.1099));
  p4 += dot(p4, p4.wzxy + 33.33);
  return fract((p4.xxyz + p4.yzzw) * p4.zywx);
}
// gusts: interfering travelling waves advected downwind (cheap: 3 sines per vertex)
float gGust(vec2 p) {
  vec2 q = p - uWindOfs;
  float a = sin(dot(q, vec2(0.41, 0.23)) + 1.3) * sin(dot(q, vec2(-0.17, 0.47)) + 0.4);
  float b = sin(dot(q, vec2(1.13, -0.71)) + 2.1);
  return smoothstep(-0.25, 0.95, a + 0.3 * b);
}
`;

// Replaces <beginnormal_vertex>. Produces objectNormal + gPos (consumed at <begin_vertex>).
const VERT_MAIN = /* glsl */ `
  float gT = position.x;
  float gSide = position.y;
  // z = blade index + (segments + 16 * row) / 256 (see grassGeometry.ts)
  float gIdxF = floor(position.z);
  uint gIdx = uint(gIdxF);
  float gCode = floor((position.z - gIdxF) * 256.0 + 0.5);
  float gSegs = mod(gCode, 16.0);
  float gRow = floor(gCode * (1.0 / 16.0));
  ivec2 gTile = ivec2(floor(aTile + 0.5));
  uint gTh = gHash(uint(gTile.x + 4096) * 73856093u ^ uint(gTile.y + 4096) * 19349663u);
  uint gH0 = gHash(gIdx * 0x9E3779B9u ^ gTh);
  uint gH2 = gHash(gH0 + 0x85157AF5u);

  // stable world position: R2 point (precomputed in 'normal'), rotated per tile, jittered per blade
  vec2 gOff = fract(normal.xy + vec2(gU(gTh), gU(gHash(gTh ^ 0x5bd1e995u))));
  gOff += (vec2(gB(gH2, 0), gB(gH2, 1)) - 0.5) * (uBlade.w * (1.0 / GRASS_TILE));
  vec2 gRoot = (vec2(gTile) + gOff) * GRASS_TILE;
  float gRank = normal.z;

  vec2 gFromCam = gRoot - uCamPos.xz;
  float gDh = length(gFromCam);
  // the 3D distance below is >= gDh, so blades whose rank is above the density at gDh are gone anyway:
  // reject them before any texture fetch (the LOD buckets over-provision blades by up to ~40 %)
  // (density follows the on-screen size: uLod.w < 1 scales the distance down for zoomed-in cameras)
  if (gDh > uLod.z || gRank >= min(1.0, pow(uLod.x / max(gDh * uLod.w, 0.01), uLod.y))) {
    gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return;
  }
  float gGround = groundHeight(gRoot);
  float gD = length(vec3(gFromCam.x, gGround - uCamPos.y, gFromCam.y));
  // LOD: blades of rank above the local density shrink away smoothly
  float gDens = min(1.0, pow(uLod.x / max(gD * uLod.w, 0.01), uLod.y));
  float gFade = (1.0 - smoothstep(gDens * 0.72, gDens, gRank)) * (1.0 - smoothstep(uLod.z * 0.62, uLod.z, gD));
  if (gFade <= 0.002) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }

  uint gH1 = gHash(gH0 + 0x632BE5ABu);
  uint gH3 = gHash(gH2 + 0x2C1B3C6Du);
  uint gH4 = gHash(gH1 + 0x165667B1u);
  uint gH5 = gHash(gH4 + 0x27D4EB2Fu);
  // LOD band: a distant blade stands for the lawn around it, so it takes the wear state from a random point of
  // that footprint (a dithered dilation). Wheel tracks are only 5-15 cm wide: at the standing cameras' grazing
  // angles a 6 cm blade hides ~35 cm of lawn behind it, so tracks kept to their own width vanish behind the
  // blades next to them. Near the camera every blade uses its own root.
  float gFarK = smoothstep(4.0, 10.0, gD);
  vec2 gSp = gRoot + (vec2(gB(gH5, 0), gB(gH5, 1)) - 0.5) * (2.0 * smoothstep(2.5, 7.0, gD) * min(0.0065 * gD, 0.1));
  vec4 gS1 = groundSurface(gSp);
  vec4 gS2 = groundSurface2(gSp);
  vec4 gM = texture2D(uGrassMask, (gRoot - uMaskXform.xy) * uMaskXform.zw);
  float gCover = gS1.r * gM.r;
  // worn lawn thins out first, then gets shorter
  if (gB(gH0, 0) >= smoothstep(0.03, 0.7, gCover)) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }

  float gClover = step(gB(gH1, 3), gM.a * 0.5) * step(0.3, gCover);
  // lawn daisies in the weed clumps (picked among low-rank blades so they stay visible further out)
  float gFlower = (1.0 - gClover) * step(0.5, gCover) * step(gRank, 0.14)
                * step(gB(gH4, 0) + gB(gH4, 3) * 0.004, (gM.a * 0.045 + 0.0006) * (1.0 - gS2.r));
  float gLeafy = max(gClover, gFlower);
  // white clover grows as small plants: the leaflets whose roots fall into one CLOVER_CELL share that plant's
  // root, petiole height and a rosette of three directions (~1-3 leaflets per plant at full density).
  // (Branch-free and without re-sampling the height at the moved root: branches with texture fetches cost
  // ~15 % of this vertex shader; a plant's leaflets start within ~1 mm of each other on a lawn.)
  vec2 gCell = floor(gRoot * (1.0 / CLOVER_CELL));
  vec4 gPh = gHash42(gCell);
  gRoot = mix(gRoot, (gCell + 0.5 + (gPh.xy - 0.5) * 0.5) * CLOVER_CELL, gClover);
  float gPlantPhi = gPh.z * 6.2831853 + 2.0943951 * floor(gB(gH0, 3) * 2.999);
  float gPlantH = gPh.w;
  float gBladeH = mix(uBlade.x, uBlade.y, pow(gB(gH0, 1), 0.85)) * gM.g * 2.0;
  gBladeH = mix(gBladeH * (1.0 - 0.3 * gM.a), mix(0.024, 0.04, gPlantH) * (0.92 + 0.16 * gB(gH3, 1)) * min(gM.g * 2.0, 1.2), gClover);
  // daisies: heads just above the mown grass
  gBladeH = mix(gBladeH, mix(0.042, 0.07, gB(gH4, 1)) * min(gM.g * 2.0, 1.3), gFlower);
  // damaged turf (the simulation's cover; a pristine lawn is >= 0.84) is markedly shorter
  gBladeH *= mix(0.25, 1.0, smoothstep(0.12, 0.9, gCover)) * mix(0.6, 1.0, smoothstep(0.35, 0.82, gS1.r));
  // material thrown onto the lawn buries the lower part of the blades
  float gBury = max(0.0, gS1.b * LOOSE_REF - 0.0015) + max(0.0, gS1.g * GRAVEL_REF - 0.0015);
  gBladeH = (gBladeH - gBury) * mix(0.5, 1.0, gFade);
  if (gBladeH < 0.003) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }

  float gW = mix(0.55, 1.0, gB(gH0, 2)) * uBlade.z;
  gW = mix(gW, mix(0.012, 0.017, gB(gH3, 1)), gClover);
  gW = mix(gW, mix(0.016, 0.022, gB(gH4, 2)), gFlower);
  gW = max(gW, gD * uPixelAngle * 1.15) * mix(0.25, 1.0, gFade);

  // facing; distant blades turn toward the camera so they keep their coverage
  float gPhi = mix(gB(gH0, 3) * 6.2831853, gPlantPhi, gClover);
  vec2 gFace = vec2(cos(gPhi), sin(gPhi));
  vec2 gToCam = -gFromCam / max(gDh, 1e-3);
  float gBill = max(smoothstep(1.0, 7.0, gD) * 0.75 * (1.0 - gClover), gFlower);
  gFace = normalize(mix(gFace, gToCam * (dot(gFace, gToCam) >= 0.0 ? 1.0 : -1.0), gBill) + 1e-5);

  // lean = natural + wind + flattening (+ car)
  float gLean0 = mix(0.06, 0.8, pow(gB(gH1, 0), 1.5));
  gLean0 = mix(gLean0, 0.1 + 0.25 * gB(gH1, 0), gClover);
  gLean0 = mix(gLean0, 0.06 + 0.2 * gB(gH1, 0), gFlower);
  // a single wheel pass already lays the blades down visibly; more passes add little
  float gFlat = 1.0 - (1.0 - gS2.r) * (1.0 - gS2.r);
  vec2 gFdir = gS2.gb * 2.0 - 1.0;
  float gFl = length(gFdir);
  gFdir = gFl > 0.08 ? gFdir / gFl : gFace;
  float gFa = (gB(gH3, 0) - 0.5) * 0.95;
  float gCa = cos(gFa);
  float gSa = sin(gFa);
  vec2 gFdirB = vec2(gFdir.x * gCa - gFdir.y * gSa, gFdir.x * gSa + gFdir.y * gCa);
  float gGu = gGust(gRoot);
  float gFlut = sin(uTime * (3.5 + 3.0 * gB(gH2, 3)) + gB(gH2, 2) * 6.2831853 + dot(gRoot, uWind.xy) * 3.0);
  vec2 gWindV = uWind.xy * (uWind.z * (0.2 + 1.2 * gGu)) + gFace * (uWind.z * 0.35 * (0.3 + gGu) * gFlut);
  // (far away, blades lying flat would just disappear behind their neighbours: in the LOD band pressed blades only
  // tilt, so the band of tilted, bruised, sheened blades carries the track like a mowing stripe)
  vec2 gLean = gFace * gLean0 * (1.0 - 0.85 * gFlat) + gWindV * (1.0 - 0.8 * gFlat) * (1.0 - 0.6 * gClover)
             + gFdirB * (gFlat * mix(1.45, 0.8, gFarK) * (1.0 - gClover));

  // car: tyres and chassis push blades aside / press them down
  float gMaxH = 1e3;
  vec2 gPushDir = gFace;
  if (uCarHull.w > 0.5) {
    vec3 gCarP = uCarMat[3].xyz;
    vec2 gRel = gRoot - gCarP.xz;
    if (dot(gRel, gRel) < 0.45) {
      mat3 gCr = mat3(uCarMat);
      vec3 gLoc = transpose(gCr) * vec3(gRel.x, gGround - gCarP.y, gRel.y);
      vec2 gIn = abs(gLoc.xz) - uCarHull.xy;
      if (max(gIn.x, gIn.y) < 0.0) {
        float gBottom = gCarP.y + dot(vec3(gCr[0].y, gCr[1].y, gCr[2].y), vec3(gLoc.x, uCarHull.z, gLoc.z));
        gMaxH = gBottom - gGround - 0.004;
        vec2 gSideOut = normalize(gCr[0].xz + 1e-5) * (gLoc.x >= 0.0 ? 1.0 : -1.0);
        vec2 gBack = -uCarVel.xy / max(uCarVel.z, 1e-3);
        gPushDir = normalize(mix(gSideOut, gBack, smoothstep(0.15, 0.8, uCarVel.z)) + 1e-5);
      }
      for (int i = 0; i < 4; i++) {
        vec4 gWp = uWheelPos[i];
        vec4 gWd = uWheelDir[i];
        vec2 gDl = gRoot - gWp.xz;
        vec2 gRt = vec2(-gWd.y, gWd.x);
        float gU1 = dot(gDl, gWd.xy);
        float gV1 = dot(gDl, gRt);
        float gR1 = gWp.w;
        if (abs(gU1) < gR1 && abs(gV1) < gWd.z + 0.07) {
          float gHb = (gWp.y - gGround) - sqrt(max(gR1 * gR1 - gU1 * gU1, 0.0));
          if (abs(gV1) < gWd.z) {
            if (gHb < gMaxH) {
              gMaxH = gHb;
              gPushDir = normalize(gWd.xy * (gU1 >= 0.0 ? 1.0 : -1.0) + gRt * (gV1 / gWd.z) * 0.7 + 1e-5);
            }
          } else if (gHb < gBladeH) {
            float gK = (1.0 - smoothstep(0.0, 0.07, abs(gV1) - gWd.z)) * (1.0 - smoothstep(gR1 * 0.45, gR1, abs(gU1)));
            gLean += gRt * (gV1 >= 0.0 ? 1.0 : -1.0) * gK * 1.1;
          }
        }
      }
    }
  }
  float gLl = length(gLean);
  float gTheta = min(gLl, 1.5);
  vec2 gDir = gLl > 1e-4 ? gLean / gLl : gFace;
  if (gMaxH < gBladeH) {
    float gNeed = min(acos(clamp(gMaxH / gBladeH, 0.0, 1.0)) * 1.08, 1.53);
    if (gNeed > gTheta) {
      gTheta = gNeed;
      gDir = normalize(mix(gDir, gPushDir, 0.85) + 1e-5);
    }
  }

  // how much this blade lies pressed into the lawn (drives its shape and its bruised colour)
  float gLie0 = gFlat * smoothstep(0.5, 1.2, gTheta) * (1.0 - gLeafy);
  // curved spine: quadratic Bezier with length preservation (Jahrmann & Wimmer); pressed blades keep a low arch
  // at the crease near the root and lie along the ground toward the tip
  vec3 gP0 = vec3(gRoot.x, gGround - 0.003, gRoot.y);
  float gSt = sin(gTheta);
  vec3 gP2 = gP0 + vec3(gDir.x * gSt, cos(gTheta), gDir.y * gSt) * gBladeH;
  vec3 gP1 = gP0 + vec3(0.0, gBladeH * max(1.0 - gSt, 0.05 + 0.12 * gLie0), 0.0);
  float gL0 = distance(gP0, gP2);
  float gL1 = distance(gP0, gP1) + distance(gP1, gP2);
  float gRat = gBladeH / max((2.0 * gL0 + gL1) / 3.0, 1e-5);
  vec3 gQ1 = gP0 + (gP1 - gP0) * gRat;
  vec3 gQ2 = gQ1 + (gP2 - gP1) * gRat;
  // clover: upright petiole, then the leaflet held out nearly flat
  vec2 gCd = normalize(gFace + gDir * gSt + 1e-5);
  float gCs = clamp(min(gMaxH / gBladeH, 1.0 - 0.6 * gFlat), 0.08, 1.0); // squashed by tyres / flattening
  gQ1 = mix(gQ1, gP0 + vec3(0.0, gBladeH * gCs, 0.0), gClover);
  gQ2 = mix(gQ2, gP0 + vec3(gCd.x * 0.66 * gBladeH, 0.72 * gBladeH * gCs, gCd.y * 0.66 * gBladeH), gClover);
  // strongly bent blades rest on a mat of other blades instead of sinking into the soil
  float gMat = min(mix(0.002, 0.007, gB(gH3, 1)) * smoothstep(0.6, 1.35, gTheta), max(gMaxH, 0.0));
  gQ1.y = max(gQ1.y, gP0.y + 0.003 + gMat * 0.9);
  gQ2.y = max(gQ2.y, gP0.y + 0.003 + gMat);
  // row layout of this LOD: t of the last row, first daisy-head row (t >= 0.55) and the stalk's top row
  // (x^1.25 = x * sqrt(sqrt(x)), see buildBladePatch)
  float gInvN = 1.0 / max(gSegs, 1.0);
  float gTLast = 1.0 - gInvN * sqrt(sqrt(gInvN));
  float gHeadK = ceil(0.472 * gSegs - 1e-3);
  float gTTopA = max(1.0 - (gHeadK - 1.0) * gInvN, 0.0);
  float gTTop = 1.0 - gTTopA * sqrt(sqrt(gTTopA));
  float gTs = gT;
  // clover: pull the tip vertex in so the leaflet ends bluntly (obovate) instead of in a point
  if (gClover > 0.5 && gSide == 0.0 && gSegs > 1.5) gTs = gTLast + 0.2 * (1.0 - gTLast);
  // daisy: the stalk rows span the whole spine (top row just below the head); the head is placed below
  if (gFlower > 0.5 && gT < 0.55) gTs = 0.94 * gT / max(gTTop, 1e-3);
  vec3 gA = mix(gP0, gQ1, gTs);
  vec3 gBz = mix(gQ1, gQ2, gTs);
  vec3 gSpine = mix(gA, gBz, gTs);
  vec3 gTan = gBz - gA;
  gTan = dot(gTan, gTan) > 1e-12 ? normalize(gTan) : vec3(0.0, 1.0, 0.0);

  // width axis: own facing, rotating to lie face-up when strongly bent
  vec3 gS0 = vec3(-gFace.y, 0.0, gFace.x);
  vec3 gSb = vec3(-gDir.y, 0.0, gDir.x);
  gSb *= dot(gSb, gS0) >= 0.0 ? 1.0 : -1.0;
  vec3 gSv = normalize(mix(gS0, gSb, smoothstep(0.35, 1.2, gTheta)) + 1e-5);
  float gWp = pow(max(1.0 - gT, 0.0), 0.6);
  // pressed blades: a narrow ribbon that tapers only near the tip (a wide-based triangle lying on the ground reads
  // as a pale paper fin / shark tooth from the low cameras)
  gWp = mix(gWp, sqrt(clamp((1.0 - gT) * 3.0, 0.0, 1.0)) * 0.85, gLie0);
  // clover leaflet: thin petiole, then a wedge widening to a blunt end (obovate), whatever the LOD
  // (no pow of a possibly negative sin here: pow(<0) is NaN and mix(x, NaN, 0) stays NaN)
  float gLeafT = clamp((gT - 0.42) / max(gTLast - 0.42, 0.05), 0.0, 1.0);
  gWp = mix(gWp, gT < 0.42 ? 0.1 : 0.12 + 0.88 * sqrt(gLeafT), gClover);
  // daisy stalk
  gWp = mix(gWp, 0.1, gFlower);
  // pressed blades form a mat: our blade count is ~10x below a real lawn's, so widen them to hide the soil (with
  // the ribbon shape this covers about as much as the old 2.2x wide triangles did)
  float gMatW = 1.0 + 0.7 * gLie0;
  vec3 gPos = gSpine + gSv * (gSide * 0.5 * gW * gWp * gMatW);
  // must match the winding: rows go (left, right, next left), so the CCW front face's normal is Sv x Tan.
  // (three flips the normal of DoubleSide back faces by gl_FrontFacing; with the opposite sign every blade
  // was shaded with a normal facing away from the viewer: front light lit nothing but the translucency term
  // and back light lit the blades' visible side)
  vec3 objectNormal = normalize(cross(gSv, gTan));
  // daisy head: a disc on top of the stalk facing up, tilted toward the viewer by 15-40 degrees (a camera-
  // facing disc reads as a lollipop from the low cameras). Its rows form a hexagon: back row, front row,
  // front point (fewer rows at coarse LODs). vec2(gDiscV, gDiscU) are disc coordinates for the fragment stage.
  float gHn = gSegs - gHeadK;
  // with a single head row (coarse LODs) the stalk's top row becomes the disc's back point -> a rhombus
  // instead of a triangle
  float gHeadBack = gFlower * step(gHn, 1.5) * step(1.5, gHeadK) * step(abs(gRow - (gHeadK - 1.0)), 0.5);
  float gHead = max(gFlower * step(0.55, gT), gHeadBack);
  // (branch-free, see the clover note)
  float gDiscV = gSide == 0.0 ? 1.0 : (gHn < 1.5 ? -0.1 : mix(-0.72, 0.3, (gRow - gHeadK) / max(gHn - 1.0, 1.0)));
  float gDiscU = gSide * 1.08 * sqrt(max(1.0 - gDiscV * gDiscV, 0.0));
  gDiscV = mix(gDiscV, -1.0, gHeadBack);
  gDiscU = mix(gDiscU, gSide * 0.08, gHeadBack);
  // disc normal tilted toward the viewer by atan(k) = 15-40 degrees; gBack = gR x gN in closed form
  float gTk = mix(0.27, 0.84, gB(gH4, 2));
  float gTn = inversesqrt(1.0 + gTk * gTk);
  vec3 gN = vec3(gToCam.x * gTk, 1.0, gToCam.y * gTk) * gTn;
  vec3 gBack = vec3(-gToCam.x, gTk, -gToCam.y) * gTn;
  vec3 gR = vec3(-gToCam.y, 0.0, gToCam.x);
  vec3 gHeadPos = gQ2 + vec3(0.0, 0.002, 0.0) + (0.5 * gW) * (gR * gDiscU - gBack * gDiscV);
  gPos = gHead > 0.5 ? gHeadPos : gPos;
  objectNormal = gHead > 0.5 ? gN : objectNormal;

  // ---- appearance ----
  float gFar = 0.22 + 0.6 * smoothstep(2.0, 14.0, gD);
  // Distant lawn: a blade there stands for a patch of lawn and is drawn >= 1 px wide, so its own highlights (a sun-
  // bleached tip, the specular sheen at grazing angles, mostly toward the sun or the bright sky) and single straw-
  // coloured blades of a dry patch turn into pale upright whiskers / a frosted look, far brighter than the lawn
  // they stand for. They fade out with distance so the pristine lawn converges to a smooth, slightly varied green
  // (dry patches to a muted, uniform tint); pressed blades (the tracks' mowing-stripe sheen) keep theirs.
  float gCalm = smoothstep(2.5, 9.0, gD) * uLook.w;
  float gCalmS = gCalm * (1.0 - gFlat);
  float gDry = gM.b;
  // large-scale lushness follows the mask's height variation (taller = lusher, darker, bluer)
  float gLushV = clamp((gM.g * 2.0 - 1.0) * 5.0, -1.0, 1.0);
  // per-blade shade variation; far away pulled 60 % toward its mean (0.5 resp. E[smoothstep(0.55, 1, u)] * 0.55),
  // so single yellow-green blades do not read as pale strokes either
  float gVarK = 1.0 - 0.6 * gCalm;
  vec3 gCol = mix(uColLush, uColMid, clamp(mix(0.5, gB(gH1, 1), gVarK) - 0.35 * gLushV, 0.0, 1.0));
  gCol = mix(gCol, uColYellow, mix(0.124, smoothstep(0.55, 1.0, gB(gH3, 2)) * 0.55, gVarK));
  gCol *= 1.0 - 0.12 * gLushV;
  // (far away the straw colour is also darkened: the terrain under the blades has no dry patches, and straw blades
  // ~2x brighter than the green would stand out against it one by one)
  gCol = mix(gCol, uColDry * (1.0 - 0.25 * gCalm), smoothstep(0.1, 0.8, gDry) * mix(0.3 + 0.7 * gB(gH3, 3), 0.3, gCalm) * 0.9);
  float gTipK = gB(gH1, 2) < 0.22 + 0.5 * gDry ? 0.8 : 0.15;
  // pressed blades are bruised rather than sun-bleached at the tips
  gTipK *= (1.0 - 0.8 * gFlat) * (1.0 - 0.85 * gCalm);
  gCol = mix(gCol, uColTip, smoothstep(0.5, 1.0, gT) * gTipK);
  float gWear = 1.0 - smoothstep(0.35, 0.95, gS1.r);
  gCol = mix(gCol, uColWorn, gWear * 0.7);
  gCol = mix(gCol, uColClover * (0.85 + 0.3 * gB(gH1, 1)), gClover);
  gCol = mix(gCol, uColMid * 0.8, gFlower);
  float gDust = smoothstep(0.0, 0.004, gS1.b * LOOSE_REF) * (1.0 - 0.5 * gT);
  gCol = mix(gCol, uColSoil, gDust * 0.55);
  float gWet = smoothstep(0.3, 1.0, gS2.a);
  gCol *= 1.0 - 0.3 * gWet;
  // pressed lawn: crushed blades bruise slightly olive, and the track reads like a mowing stripe - blades lying
  // away from the viewer show their lighter, yellowed backs, blades lying toward the viewer their darker bases.
  // The stripe gets stronger with distance, where it has to carry the track on its own; right in front of a low
  // camera it is toned down (there single blades are seen, and pale ones look like paper).
  float gAway = dot(gFdir, -gToCam);
  float gSheen = gFlat * uLook.y;
  float gLie = gSheen * smoothstep(0.5, 1.2, gTheta);
  gCol = mix(gCol, gCol * vec3(0.86, 0.9, 0.66) + vec3(0.007, 0.007, 0.001), min(gSheen * 0.5, 1.0));
  float gStripe = gSheen * mix(0.8, 1.2, gFarK) * mix(0.5, 1.0, smoothstep(0.4, 1.8, gD));
  gCol = gCol * (1.0 + gStripe * (0.25 * gAway + 0.1)) + gStripe * (0.3 + 0.7 * max(gAway, 0.0)) * vec3(0.015, 0.02, 0.008);
  float gAoMin = mix(0.3, 0.75, max(gFlat, 1.0 - smoothstep(0.2, 0.9, gCover)));
  gAoMin = mix(gAoMin, 0.65, gLeafy);
  float gAo = mix(mix(1.0, gAoMin, uLook.z), 1.0, pow(gT, 0.75));

  // daisy heads pass disc coordinates: x = 0.775 + 0.2 * v (> 0.55 marks the head), y = u
  vGrassA = vec4(mix(gT, 0.775 + 0.2 * gDiscV, gHead), mix(gSide, gDiscU, gHead), gAo, gClover + 2.0 * gFlower);
  vGrassCol = gCol;
  // roughness: blades 0.5 (wet 0.28; crushed blades up close are duller - face-up at grazing angles they would
  // mirror the sky as near-white - while further out the stripe gets a glossier sheen along the lay),
  // clover 0.66 (a lower value mirrors the blue sky and turns the leaves teal), daisies 0.55
  float gNearK = 1.0 - smoothstep(0.8, 2.5, gD);
  float gRough = mix(0.5, 0.28, gWet) + gLie * (0.1 * gNearK - 0.06 * (1.0 - gNearK) * max(gAway, 0.0));
  gRough = mix(gRough, 0.66, gClover);
  gRough = mix(gRough, 0.55, gFlower);
  // distant pristine lawn: duller, weaker specular (w = specular scale, applied to F0 and F90 in the fragment stage)
  gRough = mix(gRough, max(gRough, 0.7), gCalmS * (1.0 - 0.6 * gWet));
  float gSpec = 1.0 - 0.8 * gCalmS;
  vGrassB = vec4(gRough, uLook.x * mix(0.45, 1.0, gT) * mix(1.0, 0.6, gLeafy) * (1.0 - gDust) * (1.0 - 0.35 * gCalmS), mix(gFar, 0.25 * gHead, gFlower), gSpec);
  vGrassRound = normalMatrix * (gSv * (gSide * 0.6 * (1.0 - gFar) * (1.0 - 0.7 * gLeafy) * (1.0 - gHead)));
`;

const FRAG_PARS = /* glsl */ `
varying vec4 vGrassA;
varying vec3 vGrassCol;
varying vec4 vGrassB;
varying vec3 vGrassRound;
`;

// Thin-leaf translucency: light arriving at the back face, plus forward scattering when looking toward the
// light. directLight.color already carries that light's shadow, so shadowed blades do not glow.
const FRAG_LIGHT = /* glsl */ `
void RE_Direct_Grass( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  float nl = dot( geometryNormal, directLight.direction );
  float back = saturate( - nl );
  float vl = saturate( dot( - geometryViewDir, directLight.direction ) );
  float fwd = vl * vl;
  fwd *= fwd * vl;
  vec3 tint = material.diffuseColor * vec3( 1.0, 1.4, 0.45 ) + vec3( 0.004, 0.01, 0.0 );
  reflectedLight.directDiffuse += directLight.color * tint * ( back * 0.75 + fwd * 0.6 * ( 1.0 - 0.5 * abs( nl ) ) ) * vGrassB.y;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Grass
`;

const FRAG_COLOR = /* glsl */ `
  vec3 gAlb = vGrassCol;
  if ( vGrassA.w > 1.5 ) {
    // daisy head: white rays (some pink-tipped), golden disc in the middle
    if ( vGrassA.x > 0.55 ) {
      // disc coordinates (v, u): golden centre, white rays (some pink-tipped), a hint of the gaps between rays
      vec2 gDc = vec2( ( vGrassA.x - 0.775 ) * 5.0, vGrassA.y );
      float gR = length( gDc );
      float gRay = 0.5 + 0.5 * cos( atan( gDc.y, gDc.x ) * 15.0 );
      vec3 gPetal = mix( vec3( 0.86, 0.86, 0.8 ), vec3( 0.85, 0.45, 0.55 ), smoothstep( 0.75, 1.0, gR ) * step( 0.5, fract( vGrassCol.r * 97.0 ) ) * 0.6 );
      gPetal *= 1.0 - 0.22 * ( 1.0 - gRay ) * smoothstep( 0.45, 0.75, gR );
      gAlb = mix( vec3( 0.95, 0.62, 0.04 ), gPetal, smoothstep( 0.26, 0.36, gR ) );
    }
  } else if ( vGrassA.w > 0.5 ) {
    // white clover: pale chevron across the leaf
    float gCh = 0.62 + 0.16 * abs( vGrassA.y );
    float gBand = ( 1.0 - smoothstep( 0.02, 0.06, abs( vGrassA.x - gCh ) ) ) * step( 0.5, vGrassA.x );
    gAlb = mix( gAlb, vec3( 0.15, 0.21, 0.13 ), gBand * 0.45 );
  }
  diffuseColor.rgb = gAlb * vGrassA.z;
`;

// specular scale (distant pristine lawn): F0 and F90, so direct and IBL specular both drop and the diffuse layer
// keeps the energy (three's 1 - F weighting)
const FRAG_SPECULAR = /* glsl */ `
  material.specularColor *= vGrassB.w;
  material.specularColorBlended *= vGrassB.w;
  material.specularF90 *= vGrassB.w;
`;

const FRAG_NORMAL = /* glsl */ `
  normal = normalize( normal + vGrassRound );
  normal = normalize( mix( normal, normalize( viewMatrix[ 1 ].xyz ), vGrassB.z ) );
  nonPerturbedNormal = normal;
`;

// three's <shadowmap_vertex> minus the per-vertex point / spot shadow coordinates (local lights are handled per
// fragment by grassLights.ts); keeps the directional (sun / moon) shadow coordinate.
const SHADOWMAP_VERTEX_DIR_ONLY = /* glsl */ `
#if defined( USE_SHADOWMAP ) && ( NUM_DIR_LIGHT_SHADOWS > 0 || NUM_SUN_LIGHT_SHADOWS > 0 )
  vec3 shadowWorldNormal = transformNormalByInverseViewMatrix( transformedNormal, viewMatrix );
  #if NUM_SUN_LIGHT_SHADOWS > 0
  vSunShadowWorldPosition = vec4( worldPosition.xyz, - mvPosition.z );
  vSunShadowWorldNormal = shadowWorldNormal;
  #endif
  #if NUM_DIR_LIGHT_SHADOWS > 0
  vec4 shadowWorldPosition;
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i ++ ) {
    shadowWorldPosition = worldPosition + vec4( shadowWorldNormal * directionalLightShadows[ i ].shadowNormalBias, 0 );
    vDirectionalShadowCoord[ i ] = directionalShadowMatrix[ i ] * shadowWorldPosition;
  }
  #pragma unroll_loop_end
  #endif
#endif
`;

/**
 * three's <lights_fragment_begin> with its point and spot light loops replaced by GRASS_LIGHTS_LOOP (directional,
 * hemisphere, probes and IBL set-up unchanged). Returns null if three's chunk layout is not recognised.
 */
function lightsFragmentBegin(): string | null {
  const src = THREE.ShaderChunk.lights_fragment_begin;
  const a = src.indexOf('#if ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct )');
  const b = src.indexOf('#if ( NUM_SUN_LIGHTS > 0 ) && defined( RE_Direct )');
  const c = src.indexOf('#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )');
  if (a < 0 || b < 0 || c < a || c > b) return null;
  return src.slice(0, a) + GRASS_LIGHTS_LOOP + '\n' + src.slice(b);
}

export function createGrassMaterial(
  uniforms: GrassUniforms,
  ground: GroundUniforms,
  lights: GrassLightUniforms,
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.5,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  mat.name = 'grass-blades';
  const chunk = lightsFragmentBegin();
  if (!chunk) console.warn("[grass] unrecognised three lights chunk: blades use three's light loops");
  // userData.threeLights = true (+ needsUpdate) switches back to three's own light loops (A/B debugging)
  mat.userData.threeLights = false;
  const useOwn = () => !!chunk && !mat.userData.threeLights;
  mat.onBeforeCompile = (shader) => {
    const lightsBegin = useOwn() ? chunk : null;
    Object.assign(shader.uniforms, ground, uniforms, lights);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <beginnormal_vertex>', VERT_MAIN)
      .replace('#include <begin_vertex>', 'vec3 transformed = gPos;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <lights_physical_pars_fragment>', `#include <lights_physical_pars_fragment>\n${FRAG_LIGHT}`)
      .replace('#include <color_fragment>', FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vGrassB.x;')
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>\n${FRAG_SPECULAR}`)
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>\n${FRAG_NORMAL}`)
      .replace(
        '#include <lights_fragment_end>',
        '#include <lights_fragment_end>\nreflectedLight.indirectSpecular *= vGrassA.z;',
      );
    if (lightsBegin) {
      shader.vertexShader = shader.vertexShader.replace('#include <shadowmap_vertex>', SHADOWMAP_VERTEX_DIR_ONLY);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <shadowmap_pars_fragment>', `#include <shadowmap_pars_fragment>\n${GRASS_LIGHTS_PARS}`)
        .replace('#include <lights_fragment_begin>', lightsBegin);
    }
  };
  mat.customProgramCacheKey = () => (useOwn() ? 'grass-blades-v3' : 'grass-blades-v3-three-lights');
  return mat;
}
