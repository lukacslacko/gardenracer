// GPU mirrors of the GroundSim fields with cheap dirty-rectangle uploads.
// Owner: terrain-render agent (may extend; the exported names/channels below are a contract used by Grass etc.).
//
//   heightTex   R32F  : absolute surface height (m)                      (shares memory with GroundSim.height)
//   surfaceTex  RGBA8 : R grass cover, G gravel/SURFACE_REF.gravel, B loose/SURFACE_REF.loose, A compaction
//   surfaceTex2 RGBA8 : R grassFlat, G flatDirX*0.5+0.5, B flatDirZ*0.5+0.5, A wetness
//
// Texel (i, j) <-> cell (i, j); uv = ((x - minX) / width, (z - minZ) / depth); linear filtering; no flipY.
import * as THREE from 'three';
import { GRID, SURFACE_REF, WORLD } from '../core/config';
import type { DirtyRect } from '../core/types';
import type { GroundSim } from './GroundSim';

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

export interface GroundUniforms {
  [name: string]: THREE.IUniform;
  uHeightTex: THREE.IUniform<THREE.Texture>;
  uSurfaceTex: THREE.IUniform<THREE.Texture>;
  uSurfaceTex2: THREE.IUniform<THREE.Texture>;
  uGroundMin: THREE.IUniform<THREE.Vector2>;
  uGroundSize: THREE.IUniform<THREE.Vector2>;
  uGroundTexel: THREE.IUniform<THREE.Vector2>;
}

export class GroundTextures {
  readonly heightTex: THREE.DataTexture;
  readonly surfaceTex: THREE.DataTexture;
  readonly surfaceTex2: THREE.DataTexture;
  /** Shared uniform objects — put them into any material's uniforms (by reference) together with GROUND_GLSL. */
  readonly uniforms: GroundUniforms;

  private readonly surf: Uint8Array;
  private readonly surf2: Uint8Array;
  private readonly nx = GRID.nx;
  private readonly nz = GRID.nz;

  constructor(private readonly ground: GroundSim, private readonly renderer: THREE.WebGLRenderer) {
    const n = this.nx * this.nz;
    this.surf = new Uint8Array(n * 4);
    this.surf2 = new Uint8Array(n * 4);

    this.heightTex = new THREE.DataTexture(ground.height, this.nx, this.nz, THREE.RedFormat, THREE.FloatType);
    this.heightTex.internalFormat = 'R32F';
    this.surfaceTex = new THREE.DataTexture(this.surf, this.nx, this.nz, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.surfaceTex2 = new THREE.DataTexture(this.surf2, this.nx, this.nz, THREE.RGBAFormat, THREE.UnsignedByteType);
    for (const t of [this.heightTex, this.surfaceTex, this.surfaceTex2]) {
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearFilter;
      t.wrapS = THREE.ClampToEdgeWrapping;
      t.wrapT = THREE.ClampToEdgeWrapping;
      t.generateMipmaps = false;
      t.flipY = false;
      t.colorSpace = THREE.NoColorSpace;
    }
    // consume whatever is dirty now and build the 8-bit mirrors completely
    ground.takeDirtyRects();
    this.refresh({ i0: 0, j0: 0, i1: this.nx, j1: this.nz });
    this.heightTex.needsUpdate = true;
    this.surfaceTex.needsUpdate = true;
    this.surfaceTex2.needsUpdate = true;

    this.uniforms = {
      uHeightTex: { value: this.heightTex },
      uSurfaceTex: { value: this.surfaceTex },
      uSurfaceTex2: { value: this.surfaceTex2 },
      uGroundMin: { value: new THREE.Vector2(WORLD.minX, WORLD.minZ) },
      uGroundSize: { value: new THREE.Vector2(WORLD.width, WORLD.depth) },
      uGroundTexel: { value: new THREE.Vector2(1 / this.nx, 1 / this.nz) },
    };
  }

  /** Rebuild 8-bit mirrors for a rect. */
  private refresh(r: DirtyRect): void {
    const g = this.ground;
    const nx = this.nx;
    const gRef = 255 / SURFACE_REF.gravel;
    const lRef = 255 / SURFACE_REF.loose;
    const s = this.surf;
    const s2 = this.surf2;
    for (let j = r.j0; j < r.j1; j++) {
      for (let i = r.i0; i < r.i1; i++) {
        const k = j * nx + i;
        const o = k * 4;
        s[o] = Math.min(255, Math.max(0, g.grass[k] * 255 + 0.5));
        s[o + 1] = Math.min(255, Math.max(0, g.gravel[k] * gRef + 0.5));
        s[o + 2] = Math.min(255, Math.max(0, g.loose[k] * lRef + 0.5));
        s[o + 3] = Math.min(255, Math.max(0, g.compaction[k] * 255 + 0.5));
        s2[o] = Math.min(255, Math.max(0, g.grassFlat[k] * 255 + 0.5));
        s2[o + 1] = Math.min(255, Math.max(0, (g.flatDirX[k] * 0.5 + 0.5) * 255 + 0.5));
        s2[o + 2] = Math.min(255, Math.max(0, (g.flatDirZ[k] * 0.5 + 0.5) * 255 + 0.5));
        s2[o + 3] = Math.min(255, Math.max(0, g.wetness[k] * 255 + 0.5));
      }
    }
  }

  /** Pull dirty rects from the sim, refresh mirrors, upload sub-rectangles. Call once per frame before rendering. */
  sync(): void {
    const rects = this.ground.takeDirtyRects();
    if (rects.length === 0) return;
    for (const r of rects) this.refresh(r);
    const props = this.renderer.properties;
    const ready =
      (props.get(this.heightTex) as { __webglTexture?: WebGLTexture }).__webglTexture &&
      (props.get(this.surfaceTex) as { __webglTexture?: WebGLTexture }).__webglTexture &&
      (props.get(this.surfaceTex2) as { __webglTexture?: WebGLTexture }).__webglTexture;
    if (!ready) {
      // Not on the GPU yet: the pending full upload will include these changes.
      return;
    }
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const state = this.renderer.state;
    state.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    state.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    state.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, this.nx);
    for (const r of rects) {
      const w = r.i1 - r.i0;
      const h = r.j1 - r.j0;
      if (w <= 0 || h <= 0) continue;
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.i0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.j0);
      this.upload(this.heightTex, gl.RED, gl.FLOAT, r.i0, r.j0, w, h, this.ground.height);
      this.upload(this.surfaceTex, gl.RGBA, gl.UNSIGNED_BYTE, r.i0, r.j0, w, h, this.surf);
      this.upload(this.surfaceTex2, gl.RGBA, gl.UNSIGNED_BYTE, r.i0, r.j0, w, h, this.surf2);
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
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
