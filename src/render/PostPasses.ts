// Post-processing passes used by RenderPipeline: half-resolution scalable ambient obscurance, energy-conserving
// mip-chain bloom, and the final composite (AO + bloom + exposure + AgX tone mapping + grading + dither).
// Owner: lighting-post.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

function makeMaterial(name: string, frag: string, uniforms: Record<string, THREE.IUniform>, defines: Record<string, string | number> = {}): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name,
    uniforms,
    defines,
    vertexShader: VERT,
    fragmentShader: frag,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    blending: THREE.NoBlending,
  });
}

const DEPTH_GLSL = /* glsl */ `
uniform sampler2D tDepth;
uniform float uNear, uFar;
uniform vec2 uProjInv; // 1/P[0][0], 1/P[1][1]
float linDepth(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
float sampleLinDepth(vec2 uv) { return linDepth(textureLod(tDepth, uv, 0.0).r); }
vec3 viewPos(vec2 uv, float z) { return vec3((uv * 2.0 - 1.0) * uProjInv * z, -z); }
`;

// ------------------------------------------------------------------------------------------------
// Ambient obscurance (SAO-style, half resolution, depth-only, normals reconstructed from depth)
// ------------------------------------------------------------------------------------------------

const AO_FRAG = /* glsl */ `
${DEPTH_GLSL}
uniform vec2 uFullTexel;
uniform vec2 uHalfRes;
uniform float uRadius, uIntensity, uBias, uProjScale, uMaxDistance;
varying vec2 vUv;
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
// snap to the centre of the full-resolution depth texel so position and depth always agree
vec2 snapUV(vec2 uv) { return (floor(uv / uFullTexel) + 0.5) * uFullTexel; }
void main() {
  vec2 uv0 = snapUV(vUv);
  float d = textureLod(tDepth, uv0, 0.0).r;
  if (d >= 0.99999) { gl_FragColor = vec4(1.0, 1e4, 0.0, 1.0); return; }
  float z = linDepth(d);
  vec3 P = viewPos(uv0, z);
  // normal from depth: pick the smaller-gradient side to avoid smearing across silhouettes
  vec2 dx = vec2(uFullTexel.x * 2.0, 0.0);
  vec2 dy = vec2(0.0, uFullTexel.y * 2.0);
  vec3 Pr = viewPos(uv0 + dx, sampleLinDepth(uv0 + dx));
  vec3 Pl = viewPos(uv0 - dx, sampleLinDepth(uv0 - dx));
  vec3 Pu = viewPos(uv0 + dy, sampleLinDepth(uv0 + dy));
  vec3 Pd = viewPos(uv0 - dy, sampleLinDepth(uv0 - dy));
  vec3 ddx = abs(Pr.z - P.z) < abs(P.z - Pl.z) ? Pr - P : P - Pl;
  vec3 ddy = abs(Pu.z - P.z) < abs(P.z - Pd.z) ? Pu - P : P - Pd;
  vec3 N = normalize(cross(ddx, ddy));
  if (dot(N, P) > 0.0) N = -N;

  float rPx = uRadius * uProjScale / z; // projected radius in half-res pixels
  float fade = 1.0 - smoothstep(uMaxDistance * 0.6, uMaxDistance, z);
  if (rPx < 1.0 || fade <= 0.0) { gl_FragColor = vec4(1.0, z, 0.0, 1.0); return; }
  rPx = min(rPx, 90.0);
  // static (not per-frame) rotation noise: without temporal accumulation an animated pattern only adds flicker
  float rnd = ign(gl_FragCoord.xy) * 6.2831853;
  float jitter = ign(gl_FragCoord.yx * 1.37 + 11.0);
  float r2 = uRadius * uRadius;
  float occ = 0.0;
  const int N_S = SAMPLES;
  for (int i = 0; i < N_S; i++) {
    float a = (float(i) + jitter) / float(N_S);
    float ang = a * 6.2831853 * 7.0 + rnd;
    float rr = max(a * a, 0.04) * rPx;
    vec2 suv = snapUV(uv0 + vec2(cos(ang), sin(ang)) * rr / uHalfRes);
    if (suv.x < 0.0 || suv.y < 0.0 || suv.x > 1.0 || suv.y > 1.0) continue;
    vec3 Q = viewPos(suv, sampleLinDepth(suv));
    vec3 v = Q - P;
    float vv = dot(v, v);
    float vn = dot(v, N) * inversesqrt(vv + 1e-6);
    float f = max(r2 - vv, 0.0) / r2;
    occ += max(vn - uBias, 0.0) * f * f;
  }
  float ao = 1.0 - occ / float(N_S) * uIntensity * 2.2;
  ao = clamp(ao, 0.0, 1.0);
  ao = mix(1.0, ao, fade);
  gl_FragColor = vec4(ao, z, 0.0, 1.0);
}
`;

const AO_BLUR_FRAG = /* glsl */ `
uniform sampler2D tAO;
uniform vec2 uDir; // texel step
varying vec2 vUv;
void main() {
  vec2 c = textureLod(tAO, vUv, 0.0).rg;
  float zc = c.g;
  float sum = c.r;
  float wsum = 1.0;
  for (int i = -4; i <= 4; i++) {
    if (i == 0) continue;
    float fi = float(i);
    vec2 s = textureLod(tAO, vUv + uDir * fi, 0.0).rg;
    float w = exp(-fi * fi * 0.08) * max(0.0, 1.0 - abs(s.g - zc) / (0.03 * zc + 0.02));
    sum += s.r * w;
    wsum += w;
  }
  gl_FragColor = vec4(sum / wsum, zc, 0.0, 1.0);
}
`;

export class AOPass {
  radius = 0.4;
  intensity = 1.5;
  bias = 0.1;
  maxDistance = 45;
  readonly rtA: THREE.WebGLRenderTarget;
  readonly rtB: THREE.WebGLRenderTarget;
  private readonly quad = new FullScreenQuad();
  private readonly aoMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  private halfW = 1;
  private halfH = 1;

  constructor(samples: number) {
    const opts = { type: THREE.HalfFloatType, format: THREE.RGFormat, depthBuffer: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, generateMipmaps: false } as const;
    this.rtA = new THREE.WebGLRenderTarget(1, 1, opts);
    this.rtB = new THREE.WebGLRenderTarget(1, 1, opts);
    this.rtA.texture.name = 'ao.a';
    this.rtB.texture.name = 'ao.b';
    this.aoMat = makeMaterial('post.ao', AO_FRAG, {
      tDepth: { value: null },
      uNear: { value: 0.1 },
      uFar: { value: 100 },
      uProjInv: { value: new THREE.Vector2(1, 1) },
      uFullTexel: { value: new THREE.Vector2() },
      uHalfRes: { value: new THREE.Vector2() },
      uRadius: { value: this.radius },
      uIntensity: { value: this.intensity },
      uBias: { value: this.bias },
      uProjScale: { value: 1 },
      uMaxDistance: { value: this.maxDistance },
    }, { SAMPLES: samples });
    this.blurMat = makeMaterial('post.aoBlur', AO_BLUR_FRAG, { tAO: { value: null }, uDir: { value: new THREE.Vector2() } });
  }

  get texture(): THREE.Texture {
    return this.rtA.texture;
  }

  setSize(w: number, h: number): void {
    this.halfW = Math.max(1, Math.ceil(w / 2));
    this.halfH = Math.max(1, Math.ceil(h / 2));
    this.rtA.setSize(this.halfW, this.halfH);
    this.rtB.setSize(this.halfW, this.halfH);
    this.aoMat.uniforms.uFullTexel.value.set(1 / w, 1 / h);
    this.aoMat.uniforms.uHalfRes.value.set(this.halfW, this.halfH);
  }

  render(renderer: THREE.WebGLRenderer, depth: THREE.Texture, camera: THREE.PerspectiveCamera): void {
    const u = this.aoMat.uniforms;
    const e = camera.projectionMatrix.elements;
    u.tDepth.value = depth;
    u.uNear.value = camera.near;
    u.uFar.value = camera.far;
    u.uProjInv.value.set(1 / e[0], 1 / e[5]);
    u.uProjScale.value = 0.5 * this.halfH * e[5];
    u.uRadius.value = this.radius;
    u.uIntensity.value = this.intensity;
    u.uBias.value = this.bias;
    u.uMaxDistance.value = this.maxDistance;
    this.quad.material = this.aoMat;
    renderer.setRenderTarget(this.rtA);
    this.quad.render(renderer);
    // separable depth-aware blur: A -> B (horizontal) -> A (vertical)
    const b = this.blurMat.uniforms;
    this.quad.material = this.blurMat;
    b.tAO.value = this.rtA.texture;
    b.uDir.value.set(1 / this.halfW, 0);
    renderer.setRenderTarget(this.rtB);
    this.quad.render(renderer);
    b.tAO.value = this.rtB.texture;
    b.uDir.value.set(0, 1 / this.halfH);
    renderer.setRenderTarget(this.rtA);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.rtA.dispose();
    this.rtB.dispose();
    this.aoMat.dispose();
    this.blurMat.dispose();
    this.quad.dispose();
  }
}

// ------------------------------------------------------------------------------------------------
// Bloom: 13-tap Karis-weighted prefilter with soft threshold, mip-chain downsample, tent upsample with scatter.
// ------------------------------------------------------------------------------------------------

const DOWN_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel; // source texel size
uniform float uExposure, uThreshold, uKnee, uClamp;
varying vec2 vUv;
vec3 s(vec2 o) { return textureLod(tSrc, vUv + o * uTexel, 0.0).rgb; }
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec3 a = s(vec2(-2.0, -2.0)), b = s(vec2(0.0, -2.0)), c = s(vec2(2.0, -2.0));
  vec3 d = s(vec2(-1.0, -1.0)), e = s(vec2(1.0, -1.0));
  vec3 f = s(vec2(-2.0, 0.0)), g = s(vec2(0.0, 0.0)), h = s(vec2(2.0, 0.0));
  vec3 i = s(vec2(-1.0, 1.0)), j = s(vec2(1.0, 1.0));
  vec3 k = s(vec2(-2.0, 2.0)), l = s(vec2(0.0, 2.0)), m = s(vec2(2.0, 2.0));
#ifdef PREFILTER
  vec3 b0 = (d + e + i + j) * 0.25;
  vec3 b1 = (a + b + f + g) * 0.25;
  vec3 b2 = (b + c + g + h) * 0.25;
  vec3 b3 = (f + g + k + l) * 0.25;
  vec3 b4 = (g + h + l + m) * 0.25;
  // Karis average (suppresses fireflies from tiny specular glints)
  float w0 = 0.5 / (1.0 + luma(b0) * uExposure);
  float w1 = 0.125 / (1.0 + luma(b1) * uExposure);
  float w2 = 0.125 / (1.0 + luma(b2) * uExposure);
  float w3 = 0.125 / (1.0 + luma(b3) * uExposure);
  float w4 = 0.125 / (1.0 + luma(b4) * uExposure);
  vec3 col = (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / (w0 + w1 + w2 + w3 + w4);
  col *= uExposure;
  float br = max(col.r, max(col.g, col.b));
  float rq = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  rq = rq * rq / (4.0 * uKnee + 1e-5);
  float contrib = max(rq, br - uThreshold) / max(br, 1e-5);
  col *= contrib;
  col = min(col, vec3(uClamp));
#else
  vec3 col = (d + e + i + j) * 0.125 + (a + c + k + m) * 0.03125 + (b + f + h + l) * 0.0625 + g * 0.125;
#endif
  gl_FragColor = vec4(col, 1.0);
}
`;

const UP_FRAG = /* glsl */ `
uniform sampler2D tLow;   // coarser (already upsampled) level
uniform sampler2D tHigh;  // this level's downsample
uniform vec2 uTexel;      // texel of tLow
uniform float uScatter;
varying vec2 vUv;
void main() {
  vec4 o = uTexel.xyxy * vec4(1.0, 1.0, -1.0, 0.0);
  vec3 s = textureLod(tLow, vUv - o.xy, 0.0).rgb;
  s += textureLod(tLow, vUv - o.wy, 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv - o.zy, 0.0).rgb;
  s += textureLod(tLow, vUv + o.zw, 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv, 0.0).rgb * 4.0;
  s += textureLod(tLow, vUv + o.xw, 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv + o.zy, 0.0).rgb;
  s += textureLod(tLow, vUv + o.wy, 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv + o.xy, 0.0).rgb;
  s *= 1.0 / 16.0;
  vec3 hi = textureLod(tHigh, vUv, 0.0).rgb;
  gl_FragColor = vec4(mix(hi, s, uScatter), 1.0);
}
`;

export class BloomPass {
  threshold = 1.6;
  knee = 1.2;
  /** max exposed radiance fed into the bloom (prevents the sun disk from flooding the screen) */
  clampMax = 60;
  /** 0..1 how far light spreads (energy-conserving) */
  scatter = 0.66;
  private readonly down: THREE.WebGLRenderTarget[] = [];
  private readonly up: THREE.WebGLRenderTarget[] = [];
  private readonly quad = new FullScreenQuad();
  private readonly preMat: THREE.ShaderMaterial;
  private readonly downMat: THREE.ShaderMaterial;
  private readonly upMat: THREE.ShaderMaterial;
  private levels = 0;

  constructor(private readonly maxLevels = 6) {
    const mk = (n: string) => {
      const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, generateMipmaps: false });
      rt.texture.name = n;
      return rt;
    };
    for (let i = 0; i < maxLevels; i++) {
      this.down.push(mk(`bloom.down${i}`));
      if (i < maxLevels - 1) this.up.push(mk(`bloom.up${i}`));
    }
    const du = () => ({ tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uExposure: { value: 1 }, uThreshold: { value: 1 }, uKnee: { value: 0.5 }, uClamp: { value: 60 } });
    this.preMat = makeMaterial('post.bloomPre', DOWN_FRAG, du(), { PREFILTER: 1 });
    this.downMat = makeMaterial('post.bloomDown', DOWN_FRAG, du());
    this.upMat = makeMaterial('post.bloomUp', UP_FRAG, { tLow: { value: null }, tHigh: { value: null }, uTexel: { value: new THREE.Vector2() }, uScatter: { value: 0.7 } });
  }

  /** half-resolution bloom texture (exposed units) */
  get texture(): THREE.Texture {
    return this.levels > 1 ? this.up[0].texture : this.down[0].texture;
  }

  setSize(w: number, h: number): void {
    let lw = w, lh = h;
    this.levels = 0;
    for (let i = 0; i < this.maxLevels; i++) {
      lw = Math.max(1, Math.floor(lw / 2));
      lh = Math.max(1, Math.floor(lh / 2));
      this.down[i].setSize(lw, lh);
      if (i < this.maxLevels - 1) this.up[i].setSize(lw, lh);
      this.levels++;
      if (lw <= 8 || lh <= 8) break;
    }
  }

  render(renderer: THREE.WebGLRenderer, src: THREE.Texture, srcW: number, srcH: number, exposure: number): void {
    const q = this.quad;
    // prefilter + first downsample
    const pu = this.preMat.uniforms;
    pu.tSrc.value = src;
    pu.uTexel.value.set(1 / srcW, 1 / srcH);
    pu.uExposure.value = exposure;
    pu.uThreshold.value = this.threshold;
    pu.uKnee.value = Math.max(this.knee, 1e-3);
    pu.uClamp.value = this.clampMax;
    q.material = this.preMat;
    renderer.setRenderTarget(this.down[0]);
    q.render(renderer);
    // downsample chain
    const du = this.downMat.uniforms;
    q.material = this.downMat;
    for (let i = 1; i < this.levels; i++) {
      const s = this.down[i - 1];
      du.tSrc.value = s.texture;
      du.uTexel.value.set(1 / s.width, 1 / s.height);
      renderer.setRenderTarget(this.down[i]);
      q.render(renderer);
    }
    // upsample chain
    const uu = this.upMat.uniforms;
    uu.uScatter.value = this.scatter;
    q.material = this.upMat;
    for (let i = this.levels - 2; i >= 0; i--) {
      const low = i === this.levels - 2 ? this.down[i + 1] : this.up[i + 1];
      uu.tLow.value = low.texture;
      uu.tHigh.value = this.down[i].texture;
      uu.uTexel.value.set(1 / low.width, 1 / low.height);
      renderer.setRenderTarget(this.up[i]);
      q.render(renderer);
    }
  }

  dispose(): void {
    for (const r of this.down) r.dispose();
    for (const r of this.up) r.dispose();
    this.preMat.dispose();
    this.downMat.dispose();
    this.upMat.dispose();
    this.quad.dispose();
  }
}

// ------------------------------------------------------------------------------------------------
// Sun shafts (crepuscular rays): sky pixels around the sun, radially blurred towards the sun, quarter res.
// ------------------------------------------------------------------------------------------------

const SHAFT_MASK_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform vec2 uFullTexel;
uniform vec2 uSunUV;
uniform float uAspect, uExposure, uRadius;
varying vec2 vUv;
void main() {
  // 2x2 depth taps -> soft sky coverage
  vec2 o = uFullTexel * 0.75;
  float sky = 0.25 * (step(0.99999, textureLod(tDepth, vUv + vec2(-o.x, -o.y), 0.0).r)
    + step(0.99999, textureLod(tDepth, vUv + vec2(o.x, -o.y), 0.0).r)
    + step(0.99999, textureLod(tDepth, vUv + vec2(-o.x, o.y), 0.0).r)
    + step(0.99999, textureLod(tDepth, vUv + vec2(o.x, o.y), 0.0).r));
  vec3 c = textureLod(tScene, vUv, 0.0).rgb * uExposure;
  vec2 dv = vUv - uSunUV;
  dv.x *= uAspect;
  float fall = exp(-dot(dv, dv) / (uRadius * uRadius));
  gl_FragColor = vec4(min(c, vec3(6.0)) * sky * fall, 1.0);
}
`;

const SHAFT_BLUR_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uSunUV;
uniform float uLength, uDecay;
varying vec2 vUv;
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  const int N = 40;
  vec2 delta = (uSunUV - vUv) * (uLength / float(N));
  vec2 uv = vUv + delta * ign(gl_FragCoord.xy);
  vec3 sum = vec3(0.0);
  float w = 1.0;
  float wsum = 0.0;
  for (int i = 0; i < N; i++) {
    sum += textureLod(tSrc, uv, 0.0).rgb * w;
    wsum += w;
    w *= uDecay;
    uv += delta;
  }
  gl_FragColor = vec4(sum / wsum, 1.0);
}
`;

export class ShaftsPass {
  /** fraction of the way towards the sun each ray integrates */
  length = 0.65;
  decay = 0.965;
  /** screen-space radius (fraction of screen height) of the sky region around the sun that emits rays */
  radius = 0.2;
  readonly rtA: THREE.WebGLRenderTarget;
  readonly rtB: THREE.WebGLRenderTarget;
  private readonly quad = new FullScreenQuad();
  private readonly maskMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;

  constructor() {
    const opts = { type: THREE.HalfFloatType, depthBuffer: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, generateMipmaps: false } as const;
    this.rtA = new THREE.WebGLRenderTarget(1, 1, opts);
    this.rtB = new THREE.WebGLRenderTarget(1, 1, opts);
    this.rtA.texture.name = 'shafts.a';
    this.rtB.texture.name = 'shafts.b';
    this.maskMat = makeMaterial('post.shaftMask', SHAFT_MASK_FRAG, {
      tScene: { value: null }, tDepth: { value: null }, uFullTexel: { value: new THREE.Vector2() }, uSunUV: { value: new THREE.Vector2() },
      uAspect: { value: 1 }, uExposure: { value: 1 }, uRadius: { value: 0.4 },
    });
    this.blurMat = makeMaterial('post.shaftBlur', SHAFT_BLUR_FRAG, { tSrc: { value: null }, uSunUV: { value: new THREE.Vector2() }, uLength: { value: 0.8 }, uDecay: { value: 0.97 } });
  }

  get texture(): THREE.Texture {
    return this.rtA.texture;
  }

  setSize(w: number, h: number): void {
    const qw = Math.max(1, Math.ceil(w / 4));
    const qh = Math.max(1, Math.ceil(h / 4));
    this.rtA.setSize(qw, qh);
    this.rtB.setSize(qw, qh);
    this.maskMat.uniforms.uFullTexel.value.set(1 / w, 1 / h);
    this.maskMat.uniforms.uAspect.value = w / h;
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Texture, depth: THREE.Texture, sunUV: THREE.Vector2, exposure: number): void {
    const m = this.maskMat.uniforms;
    m.tScene.value = scene;
    m.tDepth.value = depth;
    m.uSunUV.value.copy(sunUV);
    m.uExposure.value = exposure;
    m.uRadius.value = this.radius;
    this.quad.material = this.maskMat;
    renderer.setRenderTarget(this.rtA);
    this.quad.render(renderer);
    const b = this.blurMat.uniforms;
    b.tSrc.value = this.rtA.texture;
    b.uSunUV.value.copy(sunUV);
    b.uLength.value = this.length;
    b.uDecay.value = this.decay;
    this.quad.material = this.blurMat;
    renderer.setRenderTarget(this.rtB);
    this.quad.render(renderer);
    // second, short pass smooths the jitter noise
    b.tSrc.value = this.rtB.texture;
    b.uLength.value = this.length * 0.12;
    b.uDecay.value = 1;
    renderer.setRenderTarget(this.rtA);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.rtA.dispose();
    this.rtB.dispose();
    this.maskMat.dispose();
    this.blurMat.dispose();
    this.quad.dispose();
  }
}

// ------------------------------------------------------------------------------------------------
// Final composite: AO (joint-bilateral upsample) + exposure + bloom + night vision + AgX + grade + dither
// ------------------------------------------------------------------------------------------------

const FINAL_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform sampler2D tAO;
uniform sampler2D tShafts;
uniform vec2 uAORes;
uniform float uExposure, uBloomStrength, uAOStrength, uNight, uTime, uShaftStrength;
uniform float uLookPower, uLookSat, uLookOffset, uSaturation, uVignette, uScotopic, uDither, uGrain, uDebug;
uniform vec3 uShadowTint, uHighlightTint, uScotopicTint;
uniform vec2 uResolution;
${DEPTH_GLSL}
varying vec2 vUv;

const mat3 LIN_SRGB_TO_REC2020 = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
const mat3 LIN_REC2020_TO_SRGB = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 color) {
  const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  const float minEv = -12.47393;
  const float maxEv = 4.026069;
  color = LIN_SRGB_TO_REC2020 * color;
  color = inset * color;
  color = max(color, 1e-10);
  color = log2(color);
  color = (color - minEv) / (maxEv - minEv);
  color = clamp(color, 0.0, 1.0);
  color = agxContrast(color);
  // look (ASC CDL in AgX space)
  color = pow(max(color + uLookOffset, 0.0), vec3(uLookPower));
  float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
  color = l + uLookSat * (color - l);
  color = outset * color;
  color = pow(max(vec3(0.0), color), vec3(2.2));
  color = LIN_REC2020_TO_SRGB * color;
  return clamp(color, 0.0, 1.0);
}
vec3 aces(vec3 color) {
  const mat3 ACESInputMat = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  const mat3 ACESOutputMat = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  color *= 1.0 / 0.6;
  color = ACESInputMat * color;
  vec3 a = color * (color + 0.0245786) - 0.000090537;
  vec3 b = color * (0.983729 * color + 0.4329510) + 0.238081;
  color = a / b;
  return clamp(ACESOutputMat * color, 0.0, 1.0);
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec3 toSRGB(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}

#ifdef USE_AO
float upsampleAO(vec2 uv) {
  float zf = sampleLinDepth(uv);
  vec2 p = uv * uAORes - 0.5;
  vec2 f = fract(p);
  ivec2 b = ivec2(floor(p));
  ivec2 mx = ivec2(uAORes) - 1;
  vec2 s00 = texelFetch(tAO, clamp(b, ivec2(0), mx), 0).rg;
  vec2 s10 = texelFetch(tAO, clamp(b + ivec2(1, 0), ivec2(0), mx), 0).rg;
  vec2 s01 = texelFetch(tAO, clamp(b + ivec2(0, 1), ivec2(0), mx), 0).rg;
  vec2 s11 = texelFetch(tAO, clamp(b + ivec2(1, 1), ivec2(0), mx), 0).rg;
  float tol = 0.02 * zf + 0.01;
  vec4 w = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
  w *= vec4(1.0) / (vec4(abs(s00.g - zf), abs(s10.g - zf), abs(s01.g - zf), abs(s11.g - zf)) / tol + 0.05);
  float ws = w.x + w.y + w.z + w.w;
  return ws > 1e-5 ? dot(w, vec4(s00.r, s10.r, s01.r, s11.r)) / ws : 1.0;
}
#endif

void main() {
  vec3 c = textureLod(tScene, vUv, 0.0).rgb;
#ifdef USE_AO
  float ao = upsampleAO(vUv);
  c *= mix(1.0, ao, uAOStrength);
#endif
  c *= uExposure;
#ifdef USE_BLOOM
  c += textureLod(tBloom, vUv, 0.0).rgb * uBloomStrength;
#endif
  if (uShaftStrength > 0.0) c += textureLod(tShafts, vUv, 0.0).rgb * uShaftStrength;
  // night vision (Purkinje): dim regions lose colour and shift to blue-grey; lamp-lit regions keep their warmth. The
  // tint must stay close to the complement of warm soil (azure, not deep blue), or mixing brown with it reads mauve
  // (and lamp-lit dirt salmon, when the window reached up to the pools).
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float sc = uScotopic * (1.0 - smoothstep(0.004, 0.08, lum));
  c = mix(c, lum * uScotopicTint, sc);
  // split toning (scene-referred): cool shadows, warm highlights
  float tl = clamp(log2(max(lum, 1e-5) / 0.18) * 0.18 + 0.5, 0.0, 1.0);
  c *= mix(uShadowTint, uHighlightTint, tl);
#ifdef TONEMAP_ACES
  c = aces(c);
#else
  c = agx(c);
#endif
  float l2 = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(l2), c, uSaturation), 0.0);
  // vignette
  vec2 q = vUv - 0.5;
  q.x *= uResolution.x / uResolution.y;
  float v = 1.0 - uVignette * smoothstep(0.25, 1.05, length(q));
  c *= v;
  c = toSRGB(clamp(c, 0.0, 1.0));
  // grain (night) + triangular dither against banding
  vec2 fc = gl_FragCoord.xy + fract(uTime * 7.123) * 97.0;
  float n1 = hash12(fc);
  float n2 = hash12(fc + 17.31);
  c += (n1 + n2 - 1.0) * uDither / 255.0;
  c += (n1 - 0.5) * uGrain * (1.0 - l2);
  if (uDebug > 0.5) {
    // 1: ambient occlusion, 2: bloom, 3: un-graded exposed scene
#ifdef USE_AO
    if (uDebug < 1.5) c = vec3(upsampleAO(vUv));
#endif
#ifdef USE_BLOOM
    if (uDebug > 1.5 && uDebug < 2.5) c = toSRGB(clamp(textureLod(tBloom, vUv, 0.0).rgb * uBloomStrength, 0.0, 1.0));
#endif
    if (uDebug > 2.5) c = toSRGB(clamp(textureLod(tScene, vUv, 0.0).rgb * uExposure, 0.0, 1.0));
  }
  gl_FragColor = vec4(c, 1.0);
}
`;

export interface GradeSettings {
  bloomStrength: number;
  /** sun shafts (crepuscular rays) strength */
  shaftStrength: number;
  aoStrength: number;
  lookPower: number;
  lookSat: number;
  lookOffset: number;
  saturation: number;
  vignette: number;
  /** night-vision strength at full night */
  scotopic: number;
  /** colour dim regions shift to at night (times their luminance; luminance of the tint < 1 also dims them) */
  scotopicTint: THREE.Color;
  /** colour-grade saturation at full night (mesopic vision; `saturation` by day) */
  saturationNight: number;
  dither: number;
  /** film grain at full night (0 by day) */
  grain: number;
  shadowTint: THREE.Color;
  highlightTint: THREE.Color;
}

export class FinalPass {
  readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;

  constructor(useAO: boolean, useBloom: boolean, tonemap: 'agx' | 'aces') {
    const defines: Record<string, string | number> = {};
    if (useAO) defines.USE_AO = 1;
    if (useBloom) defines.USE_BLOOM = 1;
    if (tonemap === 'aces') defines.TONEMAP_ACES = 1;
    this.material = makeMaterial('post.final', FINAL_FRAG, {
      tScene: { value: null },
      tBloom: { value: null },
      tAO: { value: null },
      tShafts: { value: null },
      uShaftStrength: { value: 0 },
      tDepth: { value: null },
      uAORes: { value: new THREE.Vector2(1, 1) },
      uNear: { value: 0.1 },
      uFar: { value: 100 },
      uProjInv: { value: new THREE.Vector2(1, 1) },
      uExposure: { value: 1 },
      uBloomStrength: { value: 1 },
      uAOStrength: { value: 1 },
      uNight: { value: 0 },
      uTime: { value: 0 },
      uLookPower: { value: 1 },
      uLookSat: { value: 1 },
      uLookOffset: { value: 0 },
      uSaturation: { value: 1 },
      uVignette: { value: 0.2 },
      uScotopic: { value: 0 },
      uDither: { value: 1 },
      uGrain: { value: 0 },
      uShadowTint: { value: new THREE.Color(1, 1, 1) },
      uHighlightTint: { value: new THREE.Color(1, 1, 1) },
      uScotopicTint: { value: new THREE.Color(0.7, 0.88, 1.06) },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uDebug: { value: 0 },
    }, defines);
    this.quad = new FullScreenQuad(this.material);
  }

  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null): void {
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.material.dispose();
    this.quad.dispose();
  }
}
