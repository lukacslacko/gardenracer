// Derived per-cell terrain data computed on the GPU from the live height field, refreshed for dirty rects only.
// Owner: terrain-render.
//
//   detail RGBA16F (same layout as heightTex, mip-mapped):
//     R  dh/dx   (Sobel-ish gradient, m/m)
//     G  dh/dz
//     B  height - base   (m; < 0 = dug / rut floor, > 0 = piled / berm)
//     A  cavity = height - local mean height over ~6-14 cm (m; < 0 = concave rut floor, > 0 = crest)
//
// Mip-mapping makes distant ruts resolve to a stable average instead of shimmering.
import * as THREE from 'three';
import { GRID } from '../core/config';
import type { DirtyRect } from '../core/types';

/** Texels the kernel reaches; dirty rects are grown by this so every affected output texel is recomputed. */
export const DETAIL_KERNEL_RADIUS = 7;
const MAX_QUADS = 64;

const VERT = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const FRAG = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uH;
uniform sampler2D uB;
uniform ivec2 uSize;
uniform float uCell;
out vec4 fragColor;
float H(ivec2 p) { return texelFetch(uH, clamp(p, ivec2(0), uSize - 1), 0).r; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float hc = H(p);
  float a = H(p + ivec2(-1, -1)), b = H(p + ivec2(0, -1)), c = H(p + ivec2(1, -1));
  float d = H(p + ivec2(-1, 0)),                           f = H(p + ivec2(1, 0));
  float g = H(p + ivec2(-1, 1)),  h = H(p + ivec2(0, 1)),  i = H(p + ivec2(1, 1));
  // gradient: central differences with a light [1 4 1] cross smoothing (keeps rut edges crisp, kills cell noise)
  float gx = ((c + 4.0 * f + i) - (a + 4.0 * d + g)) / (12.0 * uCell);
  float gz = ((g + 4.0 * h + i) - (a + 4.0 * b + c)) / (12.0 * uCell);
  // cavity: centre minus mean of two 8-tap rings (r = 3 and 7 texels)
  float s = 0.0;
  s += H(p + ivec2( 3, 0)) + H(p + ivec2(-3, 0)) + H(p + ivec2(0, 3)) + H(p + ivec2(0, -3));
  s += H(p + ivec2( 2, 2)) + H(p + ivec2(-2, 2)) + H(p + ivec2(2, -2)) + H(p + ivec2(-2, -2));
  float s2 = 0.0;
  s2 += H(p + ivec2( 7, 0)) + H(p + ivec2(-7, 0)) + H(p + ivec2(0, 7)) + H(p + ivec2(0, -7));
  s2 += H(p + ivec2( 5, 5)) + H(p + ivec2(-5, 5)) + H(p + ivec2(5, -5)) + H(p + ivec2(-5, -5));
  float mean = (s * 0.6 + s2 * 0.4) / 8.0;
  float base = texelFetch(uB, clamp(p, ivec2(0), uSize - 1), 0).r;
  fragColor = vec4(gx, gz, hc - base, hc - mean);
}
`;

export class TerrainDetailMap {
  readonly target: THREE.WebGLRenderTarget;
  readonly baseTex: THREE.DataTexture;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly geo: THREE.BufferGeometry;
  private readonly pos: Float32Array;
  private quads = 0;
  private bbox: DirtyRect = { i0: 0, j0: 0, i1: 0, j1: 0 };
  private overflow = false;
  /** CPU time of the last flush (ms, excludes GPU work) */
  lastMs = 0;
  /** rebuild the mip chain at most every this many frames while the field keeps changing */
  mipInterval = 4;
  private mipDirty = false;
  private framesSinceMip = 0;

  constructor(private readonly renderer: THREE.WebGLRenderer, heightTex: THREE.Texture, base: Float32Array) {
    const nx = GRID.nx;
    const nz = GRID.nz;
    const useHalf = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
    this.target = new THREE.WebGLRenderTarget(nx, nz, {
      type: useHalf ? THREE.HalfFloatType : THREE.FloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      colorSpace: THREE.NoColorSpace,
    });
    this.target.texture.name = 'terrainDetail';
    // ruts seen at grazing angles (chase camera, 0.6 m up) would otherwise blur into coarse mips
    this.target.texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    // mips are rebuilt by updateMips() (throttled), not after every flush
    this.target.texture.mipmapsAutoUpdate = false;

    this.baseTex = new THREE.DataTexture(base, nx, nz, THREE.RedFormat, THREE.FloatType);
    this.baseTex.internalFormat = 'R32F';
    this.baseTex.magFilter = THREE.NearestFilter;
    this.baseTex.minFilter = THREE.NearestFilter;
    this.baseTex.generateMipmaps = false;
    this.baseTex.flipY = false;
    this.baseTex.needsUpdate = true;

    const mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uH: { value: heightTex },
        uB: { value: this.baseTex },
        uSize: { value: new THREE.Vector2(nx, nz) },
        uCell: { value: GRID.cell },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.pos = new Float32Array(MAX_QUADS * 6 * 3);
    this.geo = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.pos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', attr);
    this.geo.setDrawRange(0, 0);
    const mesh = new THREE.Mesh(this.geo, mat);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this.scene.matrixWorldAutoUpdate = false;
  }

  /** The pristine height changed (garden reset / reload): re-upload it on the next flush. */
  invalidateBase(): void {
    this.baseTex.needsUpdate = true;
  }

  /** Queue a changed cell rect (half-open). The rect is grown by the kernel radius. */
  queue(i0: number, j0: number, i1: number, j1: number): void {
    const r = DETAIL_KERNEL_RADIUS;
    i0 = Math.max(0, i0 - r);
    j0 = Math.max(0, j0 - r);
    i1 = Math.min(GRID.nx, i1 + r);
    j1 = Math.min(GRID.nz, j1 + r);
    if (i1 <= i0 || j1 <= j0) return;
    const b = this.bbox;
    if (this.quads === 0 && !this.overflow) {
      b.i0 = i0; b.j0 = j0; b.i1 = i1; b.j1 = j1;
    } else {
      b.i0 = Math.min(b.i0, i0); b.j0 = Math.min(b.j0, j0);
      b.i1 = Math.max(b.i1, i1); b.j1 = Math.max(b.j1, j1);
    }
    if (this.quads >= MAX_QUADS) {
      this.overflow = true;
      return;
    }
    this.writeQuad(this.quads++, i0, j0, i1, j1);
  }

  private writeQuad(q: number, i0: number, j0: number, i1: number, j1: number): void {
    const x0 = (i0 / GRID.nx) * 2 - 1;
    const x1 = (i1 / GRID.nx) * 2 - 1;
    const y0 = (j0 / GRID.nz) * 2 - 1;
    const y1 = (j1 / GRID.nz) * 2 - 1;
    const p = this.pos;
    let o = q * 18;
    p[o++] = x0; p[o++] = y0; p[o++] = 0;
    p[o++] = x1; p[o++] = y0; p[o++] = 0;
    p[o++] = x1; p[o++] = y1; p[o++] = 0;
    p[o++] = x0; p[o++] = y0; p[o++] = 0;
    p[o++] = x1; p[o++] = y1; p[o++] = 0;
    p[o++] = x0; p[o++] = y1; p[o++] = 0;
  }

  get pending(): boolean {
    return this.quads > 0 || this.overflow;
  }

  /** Recompute all queued rects in one draw (+ one mip-chain rebuild). */
  flush(): void {
    if (!this.pending) return;
    const t0 = performance.now();
    if (this.overflow) {
      const b = this.bbox;
      this.quads = 1;
      this.writeQuad(0, b.i0, b.j0, b.i1, b.j1);
    }
    const attr = this.geo.getAttribute('position') as THREE.BufferAttribute;
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, this.quads * 18);
    attr.needsUpdate = true;
    this.geo.setDrawRange(0, this.quads * 6);

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevXr = r.xr.enabled;
    r.xr.enabled = false;
    r.autoClear = false;
    r.setRenderTarget(this.target);
    r.render(this.scene, this.camera);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
    r.xr.enabled = prevXr;

    this.quads = 0;
    this.overflow = false;
    this.mipDirty = true;
    this.lastMs = performance.now() - t0;
  }

  /** Call once per frame: rebuilds the (full) mip chain when due. Level 0 is always current. */
  updateMips(force = false): void {
    this.framesSinceMip++;
    if (!this.mipDirty || (!force && this.framesSinceMip < this.mipInterval)) return;
    const p = this.renderer.properties.get(this.target.texture) as { __webglTexture?: WebGLTexture };
    if (!p.__webglTexture) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.renderer.state.bindTexture(gl.TEXTURE_2D, p.__webglTexture);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.renderer.state.unbindTexture();
    this.mipDirty = false;
    this.framesSinceMip = 0;
  }

  dispose(): void {
    this.target.dispose();
    this.baseTex.dispose();
    this.geo.dispose();
  }
}
