// Static "lawn character" mask for the 3D grass (owner: grass). Built once from the authored layout.
//
//   R  growth allowed 0..1   (0 inside tree trunks, rocks, lamp posts, the shed, under the fence board)
//   G  height multiplier / 2 (unmowed fringes around trunks, posts, rocks, bushes and along the fence are taller;
//                             gentle large-scale variation elsewhere)
//   B  dryness 0..1          (patches of yellowing / straw-coloured blades)
//   A  weed / clover density (clumps of broad-leaved weeds in the lawn)
//
// The live wear state (grass cover, flattening) comes from GroundTextures; this only adds what the ground
// simulation does not model.
import * as THREE from 'three';
import { WORLD } from '../core/config';
import { fbm2, smoothstep } from '../core/math';
import { OBSTACLES } from '../world/layout';

/** Mask resolution (m per texel). */
export const GRASS_MASK_CELL = 0.05;

export interface GrassMask {
  texture: THREE.DataTexture;
  /** (minX, minZ, 1/width, 1/depth) for uv = (xz - min) * inv */
  xform: THREE.Vector4;
}

export function buildGrassMask(): GrassMask {
  const cell = GRASS_MASK_CELL;
  const nx = Math.round(WORLD.width / cell);
  const nz = Math.round(WORLD.depth / cell);
  const n = nx * nz;
  const growth = new Float32Array(n).fill(1);
  const height = new Float32Array(n).fill(1);
  const dry = new Float32Array(n);
  const weeds = new Float32Array(n);

  // ---- smooth variation fields (coarse grid, bilinear upsampled for speed) ----
  const cs = 0.25; // coarse cell (m)
  const cnx = Math.ceil(WORLD.width / cs) + 2;
  const cnz = Math.ceil(WORLD.depth / cs) + 2;
  const cDry = new Float32Array(cnx * cnz);
  const cH = new Float32Array(cnx * cnz);
  const cWeed = new Float32Array(cnx * cnz);
  for (let j = 0; j < cnz; j++) {
    for (let i = 0; i < cnx; i++) {
      const x = WORLD.minX + i * cs;
      const z = WORLD.minZ + j * cs;
      const k = j * cnx + i;
      // dry patches: broad, irregular, mostly mild
      const d = fbm2(x * 0.22, z * 0.22, 3, 501);
      cDry[k] = smoothstep(0.0, 0.45, d) * 0.9 + 0.15 * smoothstep(-0.1, 0.5, fbm2(x * 0.9, z * 0.9, 2, 502));
      // height variation: lusher (taller) and thinner (shorter) regions of the lawn
      cH[k] = 1 + 0.16 * fbm2(x * 0.35, z * 0.35, 3, 503);
      // weed / clover clumps: a handful of distinct patches plus a light sprinkle
      const w = fbm2(x * 0.55, z * 0.55, 3, 504);
      cWeed[k] = smoothstep(0.2, 0.48, w) + 0.012;
    }
  }
  const sampleC = (f: Float32Array, x: number, z: number): number => {
    const fx = (x - WORLD.minX) / cs;
    const fz = (z - WORLD.minZ) / cs;
    const i = Math.min(cnx - 2, Math.max(0, Math.floor(fx)));
    const j = Math.min(cnz - 2, Math.max(0, Math.floor(fz)));
    const tx = fx - i;
    const tz = fz - j;
    const k = j * cnx + i;
    const a = f[k] + (f[k + 1] - f[k]) * tx;
    const b = f[k + cnx] + (f[k + cnx + 1] - f[k + cnx]) * tx;
    return a + (b - a) * tz;
  };
  for (let j = 0; j < nz; j++) {
    const z = WORLD.minZ + (j + 0.5) * cell;
    for (let i = 0; i < nx; i++) {
      const x = WORLD.minX + (i + 0.5) * cell;
      const k = j * nx + i;
      dry[k] = sampleC(cDry, x, z);
      height[k] = sampleC(cH, x, z);
      weeds[k] = sampleC(cWeed, x, z);
    }
  }

  // ---- fence: nothing grows under the boards, a taller unmowed strip in front of them ----
  for (let j = 0; j < nz; j++) {
    const z = WORLD.minZ + (j + 0.5) * cell;
    for (let i = 0; i < nx; i++) {
      const x = WORLD.minX + (i + 0.5) * cell;
      const k = j * nx + i;
      const edge = Math.min(x - WORLD.minX, WORLD.maxX - x, z - WORLD.minZ, WORLD.maxZ - z);
      growth[k] *= smoothstep(0.03, 0.07, edge);
      const fringe = 1 - smoothstep(0.08, 0.45, edge);
      height[k] = Math.max(height[k], 1 + 0.75 * fringe);
      dry[k] = Math.max(dry[k], 0.35 * fringe);
    }
  }

  // ---- obstacles ----
  const stamp = (
    cx: number, cz: number, reach: number,
    dist: (x: number, z: number) => number,
    inner: number, fringeW: number, fringeH: number, innerGrowth: number,
  ) => {
    const i0 = Math.max(0, Math.floor((cx - reach - WORLD.minX) / cell));
    const i1 = Math.min(nx - 1, Math.ceil((cx + reach - WORLD.minX) / cell));
    const j0 = Math.max(0, Math.floor((cz - reach - WORLD.minZ) / cell));
    const j1 = Math.min(nz - 1, Math.ceil((cz + reach - WORLD.minZ) / cell));
    for (let j = j0; j <= j1; j++) {
      const z = WORLD.minZ + (j + 0.5) * cell;
      for (let i = i0; i <= i1; i++) {
        const x = WORLD.minX + (i + 0.5) * cell;
        const k = j * nx + i;
        const d = dist(x, z); // signed distance to the obstacle outline (m), < 0 inside
        const g = innerGrowth + (1 - innerGrowth) * smoothstep(inner - 0.015, inner + 0.015, d);
        growth[k] = Math.min(growth[k], g);
        if (fringeW > 0) {
          const f = 1 - smoothstep(inner, inner + fringeW, d);
          height[k] = Math.max(height[k], 1 + fringeH * f * (d > inner ? 1 : 0));
        }
      }
    }
  };
  for (const o of OBSTACLES) {
    if (o.shape === 'box') {
      const hx = o.halfX ?? 1;
      const hz = o.halfZ ?? 1;
      const c = Math.cos(o.rotY ?? 0);
      const s = Math.sin(o.rotY ?? 0);
      const dist = (x: number, z: number) => {
        const dx = x - o.x;
        const dz = z - o.z;
        const u = Math.abs(dx * c - dz * s) - hx;
        const v = Math.abs(dx * s + dz * c) - hz;
        const ou = Math.max(u, 0);
        const ov = Math.max(v, 0);
        return Math.sqrt(ou * ou + ov * ov) + Math.min(Math.max(u, v), 0);
      };
      stamp(o.x, o.z, Math.hypot(hx, hz) + 0.5, dist, 0.02, 0.3, 0.7, 0);
      continue;
    }
    const r = o.radius;
    const dist = (x: number, z: number) => Math.hypot(x - o.x, z - o.z) - r;
    switch (o.kind) {
      case 'tree': {
        stamp(o.x, o.z, r + 0.4, dist, 0.015, 0.3, 0.85, 0);
        // shade under the canopy: a little longer, sparser, darker (dryness 0, handled in shader by cover)
        const cr = o.canopyRadius ?? 1.5;
        const reach = cr + 0.3;
        const i0 = Math.max(0, Math.floor((o.x - reach - WORLD.minX) / cell));
        const i1 = Math.min(nx - 1, Math.ceil((o.x + reach - WORLD.minX) / cell));
        const j0 = Math.max(0, Math.floor((o.z - reach - WORLD.minZ) / cell));
        const j1 = Math.min(nz - 1, Math.ceil((o.z + reach - WORLD.minZ) / cell));
        for (let j = j0; j <= j1; j++) {
          const z = WORLD.minZ + (j + 0.5) * cell;
          for (let i = i0; i <= i1; i++) {
            const x = WORLD.minX + (i + 0.5) * cell;
            const k = j * nx + i;
            const sh = 1 - smoothstep(cr * 0.5, cr * 1.05, Math.hypot(x - o.x, z - o.z));
            height[k] *= 1 + 0.12 * sh;
            growth[k] *= 1 - 0.18 * sh;
            dry[k] *= 1 - 0.5 * sh;
          }
        }
        break;
      }
      case 'lamp':
        // post with a small concrete footing
        stamp(o.x, o.z, r + 0.35, dist, 0.04, 0.22, 0.9, 0);
        break;
      case 'rock':
        // the rock mesh hides its own footprint; blades poke out around its base
        stamp(o.x, o.z, r + 0.35, dist, -0.06 * r, 0.18, 0.6, 0);
        break;
      case 'bush':
        // dense shade under the bush, tall tufts around its skirt
        stamp(o.x, o.z, r + 0.35, dist, -0.25 * r, 0.25, 0.55, 0.25);
        break;
      case 'shed':
        break;
    }
  }

  const data = new Uint8Array(n * 4);
  for (let k = 0; k < n; k++) {
    const o = k * 4;
    data[o] = Math.round(Math.min(1, Math.max(0, growth[k])) * 255);
    data[o + 1] = Math.round(Math.min(1, Math.max(0, height[k] * 0.5)) * 255);
    data[o + 2] = Math.round(Math.min(1, Math.max(0, dry[k])) * 255);
    data[o + 3] = Math.round(Math.min(1, Math.max(0, weeds[k])) * 255);
  }
  const tex = new THREE.DataTexture(data, nx, nz, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return {
    texture: tex,
    xform: new THREE.Vector4(WORLD.minX, WORLD.minZ, 1 / WORLD.width, 1 / WORLD.depth),
  };
}
