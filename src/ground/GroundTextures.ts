// GPU mirrors of the GroundSim fields with cheap dirty-rectangle uploads.
// Owner: terrain-render agent (may extend; the exported names/channels below are a contract used by Grass etc.).
//
//   heightTex   R32F  : absolute surface height (m)                      (shares memory with GroundSim.height)
//   surfaceTex  RGBA8 : R grass cover, G gravel/SURFACE_REF.gravel, B loose/SURFACE_REF.loose, A compaction
//   surfaceTex2 RGBA8 : R grassFlat, G flatDirX*0.5+0.5, B flatDirZ*0.5+0.5, A wetness
//
// Extension (terrain-render): detailTex RGBA16F, mip-mapped, derived on the GPU from heightTex for dirty rects:
//   R dh/dx, G dh/dz, B height - base (m), A cavity (height - local mean, m). See terrainDetail.ts.
// Extension (terrain-render): wearTex RGBA8, the terrain's view of the driven state relative to the pristine garden
//   (the terrain colour program samples it instead of surfaceTex2, so it costs no extra texture unit):
//   R grassFlat, G wetness, B (compaction - compaction0) / WEAR_REF.comp,
//   A 0.5 + 0.5 * (loose - loose0) / WEAR_REF.loose
//
// heightTex is R32F with linear filtering, which needs OES_texture_float_linear. Without it (some mobile GPUs) a
// linearly filtered R32F texture is incomplete and samples as 0 (flat ground, no ruts): heightTex then falls back to
// a half-float (R16F, always filterable in WebGL2) mirror, ~0.1-0.2 mm precision at garden heights.
//
// Texel (i, j) <-> cell (i, j); uv = ((x - minX) / width, (z - minZ) / depth); linear filtering; no flipY.
import * as THREE from 'three';
import { GRID, SURFACE_REF, WORLD } from '../core/config';
import type { DirtyRect } from '../core/types';
import type { GroundSim } from './GroundSim';
import { TerrainDetailMap } from './terrainDetail';

/** GLSL helpers; include in any shader after declaring nothing else — it declares the uniforms itself. */
export const GROUND_GLSL = /* glsl */ `
uniform sampler2D uHeightTex;
uniform sampler2D uSurfaceTex;
uniform sampler2D uSurfaceTex2;
uniform vec2 uGroundMin;
uniform vec2 uGroundSize;
uniform vec2 uGroundTexel;
vec2 groundUV(vec2 xz) { return (xz - uGroundMin) / uGroundSize; }
float groundHeight(vec2 xz) { return texture2D(uHeightTex, groundUV(xz)).r; }
vec4 groundSurface(vec2 xz) { return texture2D(uSurfaceTex, groundUV(xz)); }
vec4 groundSurface2(vec2 xz) { return texture2D(uSurfaceTex2, groundUV(xz)); }
vec3 groundNormal(vec2 xz, float span) {
  float hx = groundHeight(xz + vec2(span, 0.0)) - groundHeight(xz - vec2(span, 0.0));
  float hz = groundHeight(xz + vec2(0.0, span)) - groundHeight(xz - vec2(0.0, span));
  return normalize(vec3(-hx, 2.0 * span, -hz));
}
`;

/**
 * Optional extra helpers (include after GROUND_GLSL, add `detailUniforms` to the material):
 * groundDetail(xz) = (dh/dx, dh/dz, height - base, cavity); groundDetailNormal(xz) = smooth, mip-filtered normal.
 */
export const GROUND_DETAIL_GLSL = /* glsl */ `
uniform sampler2D uGroundDetailTex;
vec4 groundDetail(vec2 xz) { return texture2D(uGroundDetailTex, groundUV(xz)); }
vec3 groundDetailNormal(vec2 xz) { vec4 d = groundDetail(xz); return normalize(vec3(-d.x, 1.0, -d.y)); }
`;

export interface GroundUniforms {
  [name: string]: THREE.IUniform;
  uHeightTex: THREE.IUniform<THREE.Texture>;
  uSurfaceTex: THREE.IUniform<THREE.Texture>;
  uSurfaceTex2: THREE.IUniform<THREE.Texture>;
  uGroundMin: THREE.IUniform<THREE.Vector2>;
  uGroundSize: THREE.IUniform<THREE.Vector2>;
  uGroundTexel: THREE.IUniform<THREE.Vector2>;
}

export interface GroundDetailUniforms {
  [name: string]: THREE.IUniform;
  uGroundDetailTex: THREE.IUniform<THREE.Texture>;
}

const MAX_RECTS = 48;

/** Ranges of the wear texture's pristine-relative channels (see header). */
export const WEAR_REF = {
  /** compaction rise above pristine that maps to 255 in wearTex.B */
  comp: 0.4,
  /** loose-soil change (m) that maps to 0 / 255 in wearTex.A (128 = unchanged) */
  loose: 0.012,
} as const;

interface WebGLTextureProps {
  __webglTexture?: WebGLTexture;
}

export class GroundTextures {
  readonly heightTex: THREE.DataTexture;
  readonly surfaceTex: THREE.DataTexture;
  readonly surfaceTex2: THREE.DataTexture;
  /** Terrain-only: grassFlat, wetness, compaction and loose soil relative to pristine (RGBA8, see header). */
  readonly wearTex: THREE.DataTexture;
  /** false when OES_texture_float_linear is missing and heightTex is a half-float mirror */
  readonly floatHeight: boolean;
  /** Derived gradient / dig depth / cavity (RGBA16F, mip-mapped). */
  readonly detailTex: THREE.Texture;
  /** Shared uniform objects — put them into any material's uniforms (by reference) together with GROUND_GLSL. */
  readonly uniforms: GroundUniforms;
  readonly detailUniforms: GroundDetailUniforms;
  /** { uTerrainWearTex } for the terrain material */
  readonly wearUniforms: { [name: string]: THREE.IUniform; uTerrainWearTex: THREE.IUniform<THREE.Texture> };
  readonly detail: TerrainDetailMap;

  /** Diagnostics: CPU ms of the last sync and the number of (merged) rects it uploaded. */
  lastSyncMs = 0;
  lastSyncRects = 0;
  lastSyncCells = 0;

  private readonly surf: Uint8ClampedArray;
  private readonly surf2: Uint8ClampedArray;
  private readonly surf3: Uint8ClampedArray;
  /** half-float height mirror (only without OES_texture_float_linear) */
  private readonly half: Uint16Array | null;
  private readonly nx = GRID.nx;
  private readonly nz = GRID.nz;
  /** merged rect scratch (no per-frame allocation) */
  private readonly rects: DirtyRect[] = [];
  private nRects = 0;

  constructor(private readonly ground: GroundSim, readonly renderer: THREE.WebGLRenderer) {
    const n = this.nx * this.nz;
    this.surf = new Uint8ClampedArray(n * 4);
    this.surf2 = new Uint8ClampedArray(n * 4);
    this.surf3 = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < MAX_RECTS; i++) this.rects.push({ i0: 0, j0: 0, i1: 0, j1: 0 });

    // (has() also enables the extension; three already does so at startup when it exists)
    this.floatHeight = renderer.extensions.has('OES_texture_float_linear');
    if (this.floatHeight) {
      this.half = null;
      this.heightTex = new THREE.DataTexture(ground.height, this.nx, this.nz, THREE.RedFormat, THREE.FloatType);
      this.heightTex.internalFormat = 'R32F';
    } else {
      this.half = new Uint16Array(n);
      this.heightTex = new THREE.DataTexture(this.half, this.nx, this.nz, THREE.RedFormat, THREE.HalfFloatType);
      this.heightTex.internalFormat = 'R16F';
      console.info('[ground] OES_texture_float_linear unavailable: using a half-float height texture');
    }
    this.surfaceTex = new THREE.DataTexture(this.surf, this.nx, this.nz, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.surfaceTex2 = new THREE.DataTexture(this.surf2, this.nx, this.nz, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.wearTex = new THREE.DataTexture(this.surf3, this.nx, this.nz, THREE.RGBAFormat, THREE.UnsignedByteType);
    for (const t of [this.heightTex, this.surfaceTex, this.surfaceTex2, this.wearTex]) {
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearFilter;
      t.wrapS = THREE.ClampToEdgeWrapping;
      t.wrapT = THREE.ClampToEdgeWrapping;
      t.generateMipmaps = false;
      t.flipY = false;
      t.colorSpace = THREE.NoColorSpace;
    }
    this.heightTex.name = 'groundHeight';
    this.surfaceTex.name = 'groundSurface';
    this.surfaceTex2.name = 'groundSurface2';
    this.wearTex.name = 'groundWear';
    // consume whatever is dirty now and build the 8-bit mirrors completely
    ground.takeDirtyRects();
    this.refresh(0, 0, this.nx, this.nz);
    this.heightTex.needsUpdate = true;
    this.surfaceTex.needsUpdate = true;
    this.surfaceTex2.needsUpdate = true;
    this.wearTex.needsUpdate = true;

    this.uniforms = {
      uHeightTex: { value: this.heightTex },
      uSurfaceTex: { value: this.surfaceTex },
      uSurfaceTex2: { value: this.surfaceTex2 },
      uGroundMin: { value: new THREE.Vector2(WORLD.minX, WORLD.minZ) },
      uGroundSize: { value: new THREE.Vector2(WORLD.width, WORLD.depth) },
      uGroundTexel: { value: new THREE.Vector2(1 / this.nx, 1 / this.nz) },
    };

    this.detail = new TerrainDetailMap(renderer, this.heightTex, ground.base);
    this.detailTex = this.detail.target.texture;
    this.detailUniforms = { uGroundDetailTex: { value: this.detailTex } };
    this.wearUniforms = { uTerrainWearTex: { value: this.wearTex } };
    this.detail.queue(0, 0, this.nx, this.nz);
    this.detail.flush();
    this.detail.updateMips(true);
  }

  /** Rebuild 8-bit mirrors for a rect (Uint8Clamped: assignment clamps + rounds). */
  private refresh(i0: number, j0: number, i1: number, j1: number): void {
    const g = this.ground;
    const nx = this.nx;
    const gRef = 255 / SURFACE_REF.gravel;
    const lRef = 255 / SURFACE_REF.loose;
    const cRef = 255 / WEAR_REF.comp;
    const dlRef = 127.5 / WEAR_REF.loose;
    const s = this.surf;
    const s2 = this.surf2;
    const s3 = this.surf3;
    const grass = g.grass, gravel = g.gravel, loose = g.loose, comp = g.compaction;
    const flat = g.grassFlat, fdx = g.flatDirX, fdz = g.flatDirZ, wet = g.wetness;
    const comp0 = g.compaction0, loose0 = g.loose0;
    for (let j = j0; j < j1; j++) {
      let k = j * nx + i0;
      let o = k * 4;
      for (let i = i0; i < i1; i++, k++, o += 4) {
        const l = loose[k];
        const c = comp[k];
        s[o] = grass[k] * 255;
        s[o + 1] = gravel[k] * gRef;
        s[o + 2] = l * lRef;
        s[o + 3] = c * 255;
        s2[o] = flat[k] * 255;
        s2[o + 1] = fdx[k] * 127.5 + 127.5;
        s2[o + 2] = fdz[k] * 127.5 + 127.5;
        s2[o + 3] = wet[k] * 255;
        // byte copies (no second float -> clamped conversion)
        s3[o] = s2[o];
        s3[o + 1] = s2[o + 3];
        s3[o + 2] = (c - comp0[k]) * cRef;
        s3[o + 3] = (l - loose0[k]) * dlRef + 127.5;
      }
    }
    const hf = this.half;
    if (hf) {
      const h = g.height;
      const toHalf = THREE.DataUtils.toHalfFloat;
      for (let j = j0; j < j1; j++) {
        const k1 = j * nx + i1;
        for (let k = j * nx + i0; k < k1; k++) hf[k] = toHalf(h[k]);
      }
    }
  }

  /** Merge the sim's dirty rects: overlapping / nearby rects are unioned when that does not waste much area. */
  private mergeRects(src: DirtyRect[]): number {
    let n = 0;
    const rs = this.rects;
    for (const r of src) {
      const i0 = Math.max(0, r.i0), j0 = Math.max(0, r.j0);
      const i1 = Math.min(this.nx, r.i1), j1 = Math.min(this.nz, r.j1);
      if (i1 <= i0 || j1 <= j0) continue;
      if (n < MAX_RECTS) {
        const d = rs[n++];
        d.i0 = i0; d.j0 = j0; d.i1 = i1; d.j1 = j1;
      } else {
        // too many: fold into the last one
        const d = rs[MAX_RECTS - 1];
        d.i0 = Math.min(d.i0, i0); d.j0 = Math.min(d.j0, j0);
        d.i1 = Math.max(d.i1, i1); d.j1 = Math.max(d.j1, j1);
      }
    }
    // greedy pairwise merge
    let merged = true;
    while (merged && n > 1) {
      merged = false;
      for (let a = 0; a < n && !merged; a++) {
        const A = rs[a];
        const aArea = (A.i1 - A.i0) * (A.j1 - A.j0);
        for (let b = a + 1; b < n; b++) {
          const B = rs[b];
          const ui0 = Math.min(A.i0, B.i0), uj0 = Math.min(A.j0, B.j0);
          const ui1 = Math.max(A.i1, B.i1), uj1 = Math.max(A.j1, B.j1);
          const uArea = (ui1 - ui0) * (uj1 - uj0);
          const bArea = (B.i1 - B.i0) * (B.j1 - B.j0);
          // per-rect overhead (GL calls) is worth ~1500 cells of conversion/upload
          if (uArea <= aArea + bArea + 1500) {
            A.i0 = ui0; A.j0 = uj0; A.i1 = ui1; A.j1 = uj1;
            const last = rs[n - 1];
            B.i0 = last.i0; B.j0 = last.j0; B.i1 = last.i1; B.j1 = last.j1;
            n--;
            merged = true;
            break;
          }
        }
      }
    }
    return n;
  }

  /** Pull dirty rects from the sim, refresh mirrors, upload sub-rectangles. Call once per frame before rendering. */
  sync(): void {
    const src = this.ground.takeDirtyRects();
    if (src.length === 0) {
      this.lastSyncRects = 0;
      this.detail.updateMips();
      return;
    }
    const t0 = performance.now();
    const n = this.mergeRects(src);
    this.nRects = n;
    let cells = 0;
    let full = false;
    for (let q = 0; q < n; q++) {
      const r = this.rects[q];
      this.refresh(r.i0, r.j0, r.i1, r.j1);
      cells += (r.i1 - r.i0) * (r.j1 - r.j0);
      if (r.i0 === 0 && r.j0 === 0 && r.i1 === this.nx && r.j1 === this.nz) full = true;
    }
    // a full-grid change means reset / reload: the pristine base may have changed as well
    if (full) this.detail.invalidateBase();

    const props = this.renderer.properties;
    const hOk = !!(props.get(this.heightTex) as WebGLTextureProps).__webglTexture;
    const sOk = !!(props.get(this.surfaceTex) as WebGLTextureProps).__webglTexture;
    const s2Ok = !!(props.get(this.surfaceTex2) as WebGLTextureProps).__webglTexture;
    const s3Ok = !!(props.get(this.wearTex) as WebGLTextureProps).__webglTexture;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const state = this.renderer.state;
    if (hOk || sOk || s2Ok || s3Ok) {
      state.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      state.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      state.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, this.nx);
      for (let q = 0; q < n; q++) {
        const r = this.rects[q];
        const w = r.i1 - r.i0;
        const h = r.j1 - r.j0;
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.i0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.j0);
        if (hOk) {
          if (this.half) this.upload(this.heightTex, gl.RED, gl.HALF_FLOAT, r.i0, r.j0, w, h, this.half);
          else this.upload(this.heightTex, gl.RED, gl.FLOAT, r.i0, r.j0, w, h, this.ground.height);
        }
        if (sOk) this.upload(this.surfaceTex, gl.RGBA, gl.UNSIGNED_BYTE, r.i0, r.j0, w, h, this.surf);
        if (s2Ok) this.upload(this.surfaceTex2, gl.RGBA, gl.UNSIGNED_BYTE, r.i0, r.j0, w, h, this.surf2);
        if (s3Ok) this.upload(this.wearTex, gl.RGBA, gl.UNSIGNED_BYTE, r.i0, r.j0, w, h, this.surf3);
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }
    // Textures not on the GPU yet keep their pending full upload, which already includes these changes.

    for (let q = 0; q < n; q++) {
      const r = this.rects[q];
      this.detail.queue(r.i0, r.j0, r.i1, r.j1);
    }
    this.detail.flush();
    this.detail.updateMips(full);
    this.lastSyncRects = n;
    this.lastSyncCells = cells;
    this.lastSyncMs = performance.now() - t0;
  }

  /** Number of merged rects of the last sync. */
  get rectCount(): number {
    return this.nRects;
  }

  private upload(
    tex: THREE.DataTexture, format: number, type: number,
    x: number, y: number, w: number, h: number, data: ArrayBufferView,
  ): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const p = this.renderer.properties.get(tex) as { __webglTexture: WebGLTexture };
    this.renderer.state.bindTexture(gl.TEXTURE_2D, p.__webglTexture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, format, type, data);
  }
}
