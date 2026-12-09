// GPU texture baking: renders a procedural fragment shader once into a mip-mapped render target.
// Much faster than per-pixel JS for noise-heavy textures (bark, wood, stone, bricks...). Owner: garden agent.
import * as THREE from 'three';

/** Tileable noise library. All functions take a period `per` (in lattice cells) so textures wrap seamlessly. */
export const NOISE_GLSL = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
float vnoise(vec2 p, vec2 per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(mod(i, per));
  float b = hash12(mod(i + vec2(1.0, 0.0), per));
  float c = hash12(mod(i + vec2(0.0, 1.0), per));
  float d = hash12(mod(i + vec2(1.0, 1.0), per));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
// gradient noise in [-1,1]
float gnoise(vec2 p, vec2 per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 ga = hash22(mod(i, per)) * 2.0 - 1.0;
  vec2 gb = hash22(mod(i + vec2(1.0, 0.0), per)) * 2.0 - 1.0;
  vec2 gc = hash22(mod(i + vec2(0.0, 1.0), per)) * 2.0 - 1.0;
  vec2 gd = hash22(mod(i + vec2(1.0, 1.0), per)) * 2.0 - 1.0;
  float va = dot(ga, f);
  float vb = dot(gb, f - vec2(1.0, 0.0));
  float vc = dot(gc, f - vec2(0.0, 1.0));
  float vd = dot(gd, f - vec2(1.0, 1.0));
  return 1.6 * mix(mix(va, vb, u.x), mix(vc, vd, u.x), u.y);
}
float fbm(vec2 p, vec2 per, int oct) {
  float s = 0.0, a = 0.5, nrm = 0.0;
  for (int o = 0; o < 8; o++) {
    if (o >= oct) break;
    s += a * gnoise(p, per);
    nrm += a;
    p *= 2.0;
    per *= 2.0;
    a *= 0.5;
  }
  return s / nrm;
}
// periodic voronoi: returns (F1, F2, cell hash)
vec3 voronoi(vec2 p, vec2 per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0, f2 = 8.0, id = 0.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 c = mod(i + g, per);
      vec2 o = hash22(c);
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; id = hash12(c + 17.0); }
      else if (d < f2) { f2 = d; }
    }
  return vec3(sqrt(f1), sqrt(f2), id);
}
vec3 srgbToLinear(vec3 c) { return pow(c, vec3(2.2)); }
`;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export interface BakeOptions {
  /** albedo-like data: stored sRGB (shader writes LINEAR colour) */
  srgb?: boolean;
  uniforms?: Record<string, THREE.IUniform>;
  /** defines injected into the shader */
  defines?: Record<string, string | number>;
  wrap?: THREE.Wrapping;
}

/**
 * The fragment source must define `vec4 bake(vec2 uv)` and may use NOISE_GLSL helpers; `uMode` (int) selects
 * outputs when one shader produces several maps (0 = colour, 1 = normal, 2 = roughness/extra).
 */
export class TexBaker {
  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly mesh: THREE.Mesh;
  private readonly targets: THREE.WebGLRenderTarget[] = [];
  readonly maxAniso: number;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.mesh = new THREE.Mesh(geo);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    this.maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  }

  /** Create a material for a bake source; reuse it for several bake() calls with different uMode. */
  material(frag: string, opts: BakeOptions = {}): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: `uniform int uMode;\nvarying vec2 vUv;\n${NOISE_GLSL}\n${frag}\nvoid main() { gl_FragColor = bake(vUv); }`,
      uniforms: { uMode: { value: 0 }, ...(opts.uniforms ?? {}) },
      defines: opts.defines ?? {},
      depthTest: false,
      depthWrite: false,
    });
  }

  bake(mat: THREE.ShaderMaterial, w: number, h: number, mode: number, srgb: boolean, wrap: THREE.Wrapping = THREE.RepeatWrapping): THREE.Texture {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      colorSpace: srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: wrap,
      wrapT: wrap,
      depthBuffer: false,
      stencilBuffer: false,
      anisotropy: this.maxAniso,
    });
    mat.uniforms.uMode.value = mode;
    this.mesh.material = mat;
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    const prevShadow = r.shadowMap.autoUpdate;
    r.shadowMap.autoUpdate = false;
    r.autoClear = true;
    r.setRenderTarget(rt);
    r.render(this.scene, this.cam);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAuto;
    r.shadowMap.autoUpdate = prevShadow;
    this.targets.push(rt);
    return rt.texture;
  }

  dispose(): void {
    (this.mesh.geometry as THREE.BufferGeometry).dispose();
  }
}
