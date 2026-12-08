// WebGL renderer, scene, post-processing chain, quality handling. Owner: lighting-post.
//
// Chain (all HDR until the final pass):
//   scene -> sceneRT (RGBA16F, 4x MSAA on 'msaa', resolved float depth texture on medium+)
//         -> AOPass (half res, depth only, bilateral blur)                     [quality.ao]
//         -> BloomPass (13-tap Karis prefilter + mip chain, soft threshold)    [quality.bloom]
//         -> ShaftsPass (quarter-res crepuscular rays when the sun is in view)  [quality.bloom]
//         -> FinalPass: AO + exposure + bloom + shafts + night vision + AgX look + grade + vignette + dither
//            -> screen, or ldrRT when post-AA is used
//         -> FXAA / SMAA                                                       [quality.antialias = 'fxaa' | 'smaa']
// This is a lean custom chain rather than EffectComposer's ping-pong buffers: no full-screen copies, one
// full-resolution HDR buffer, and the composite/tone-map/grade run in a single pass.
// Exposure comes from Lighting (renderer.toneMappingExposure, auto-exposure by time of day).
// Also installs a smooth tent-filtered PCF shadow filter for all lights (ShadowFilter.ts).
import * as THREE from 'three';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import type { QualitySettings } from '../core/config';
import { smoothstep } from '../core/math';
import { AOPass, BloomPass, FinalPass, ShaftsPass, type GradeSettings } from './PostPasses';
import { renderEnv } from './RenderEnv';
import { installShadowFilter } from './ShadowFilter';

export class RenderPipeline {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly grade: GradeSettings = {
    bloomStrength: 0.9,
    shaftStrength: 0.3,
    aoStrength: 0.85,
    lookPower: 1.18,
    lookSat: 1.25,
    lookOffset: 0,
    saturation: 1.04,
    vignette: 0.22,
    scotopic: 0.55,
    dither: 1.0,
    grain: 0.018,
    shadowTint: new THREE.Color(0.985, 1.0, 1.03),
    highlightTint: new THREE.Color(1.03, 1.0, 0.97),
  };
  /** debug output: 0 normal, 1 ambient occlusion, 2 bloom, 3 un-graded scene */
  debugView = 0;
  /** runtime toggles (only effective if the quality preset allocated the pass) */
  aoEnabled: boolean;
  bloomEnabled: boolean;
  shaftsEnabled: boolean;
  /** CPU time (ms) spent issuing the last frame's post chain / scene render */
  readonly timings = { scene: 0, post: 0 };

  private readonly quality: QualitySettings;
  private readonly sceneRT: THREE.WebGLRenderTarget;
  private readonly ldrRT: THREE.WebGLRenderTarget | null = null;
  private readonly ao: AOPass | null = null;
  private readonly bloom: BloomPass | null = null;
  private readonly shafts: ShaftsPass | null = null;
  private readonly sunUV = new THREE.Vector2();
  private shaftFade = 0;
  private readonly final: FinalPass;
  private readonly finalAO: FinalPass | null = null;
  private readonly finalNoAO: FinalPass | null = null;
  private readonly smaa: SMAAPass | null = null;
  private readonly fxaaMat: THREE.ShaderMaterial | null = null;
  private readonly fxaaQuad: FullScreenQuad | null = null;
  private width = 1;
  private height = 1;
  private pixelRatio = 1;
  private frameBegun = false;
  private time = 0;

  constructor(container: HTMLElement, quality: QualitySettings) {
    this.quality = quality;
    // smooth tent-filtered PCF for every shadow-casting light (must precede any shader compilation)
    installShadowFilter();
    const r = new THREE.WebGLRenderer({
      antialias: false, // MSAA lives in the HDR scene target
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
      alpha: false,
    });
    this.renderer = r;
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, quality.pixelRatio);
    r.setPixelRatio(this.pixelRatio);
    r.outputColorSpace = THREE.SRGBColorSpace;
    // the HDR target is tone-mapped in FinalPass; this only matters for anything drawn straight to the screen
    r.toneMapping = THREE.AgXToneMapping;
    r.toneMappingExposure = 1;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.setClearColor(0x000000, 1);
    r.info.autoReset = false;
    // reset renderer.info once per animation frame (before any module renders) so Game.stats() reports the whole
    // frame: shadow maps, env bakes, reflections, scene and every post pass
    const setLoop = r.setAnimationLoop.bind(r);
    r.setAnimationLoop = (cb) => {
      setLoop(cb ? (t, f) => {
        this.beginFrame();
        cb(t, f);
      } : null);
    };

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    r.setSize(w, h);
    container.appendChild(r.domElement);

    const msaa = quality.antialias === 'msaa';
    this.sceneRT = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      samples: msaa ? 4 : 0,
      depthBuffer: true,
      stencilBuffer: false,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
    this.sceneRT.texture.name = 'scene.hdr';
    if (quality.ao || quality.bloom) {
      const dt = new THREE.DepthTexture(1, 1, THREE.FloatType);
      dt.format = THREE.DepthFormat;
      dt.minFilter = THREE.NearestFilter;
      dt.magFilter = THREE.NearestFilter;
      dt.name = 'scene.depth';
      this.sceneRT.depthTexture = dt;
    }
    if (quality.ao) this.ao = new AOPass(quality.level === 'ultra' ? 16 : 12);
    if (quality.bloom) {
      this.bloom = new BloomPass(quality.level === 'medium' ? 5 : 6);
      this.shafts = new ShaftsPass();
    }
    this.aoEnabled = this.ao !== null;
    this.bloomEnabled = this.bloom !== null;
    this.shaftsEnabled = this.shafts !== null;
    if (this.ao) {
      this.finalAO = new FinalPass(true, this.bloom !== null, 'agx');
      this.finalNoAO = new FinalPass(false, this.bloom !== null, 'agx');
      this.final = this.finalAO;
    } else {
      this.final = new FinalPass(false, this.bloom !== null, 'agx');
    }

    if (quality.antialias === 'fxaa' || quality.antialias === 'smaa') {
      this.ldrRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, generateMipmaps: false });
      this.ldrRT.texture.name = 'scene.ldr';
      if (quality.antialias === 'smaa') {
        this.smaa = new SMAAPass();
        this.smaa.renderToScreen = true;
      } else {
        this.fxaaMat = new THREE.ShaderMaterial({
          name: 'post.fxaa',
          uniforms: THREE.UniformsUtils.clone(FXAAShader.uniforms),
          vertexShader: FXAAShader.vertexShader,
          fragmentShader: FXAAShader.fragmentShader,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        });
        this.fxaaQuad = new FullScreenQuad(this.fxaaMat);
      }
    }
    this.setSize(w, h);
  }

  /** CSS-pixel size of the canvas. */
  setSize(w: number, h: number): void {
    this.width = Math.max(1, w);
    this.height = Math.max(1, h);
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, this.quality.pixelRatio);
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(this.width, this.height);
    const bw = Math.max(1, Math.floor(this.width * this.pixelRatio));
    const bh = Math.max(1, Math.floor(this.height * this.pixelRatio));
    this.sceneRT.setSize(bw, bh);
    this.ao?.setSize(bw, bh);
    this.bloom?.setSize(bw, bh);
    this.shafts?.setSize(bw, bh);
    this.ldrRT?.setSize(bw, bh);
    this.smaa?.setSize(bw, bh);
    if (this.fxaaMat) this.fxaaMat.uniforms.resolution.value.set(1 / bw, 1 / bh);
    for (const f of [this.final, this.finalAO, this.finalNoAO]) f?.material.uniforms.uResolution.value.set(bw, bh);
  }

  /** drawing-buffer size in device pixels */
  get bufferSize(): { width: number; height: number } {
    return { width: this.sceneRT.width, height: this.sceneRT.height };
  }

  /**
   * Resolved (float) scene depth of the last rendered frame, medium quality and up. Valid for full-screen effects run
   * after render(); do NOT sample it from materials drawn in the main scene pass (feedback loop without MSAA).
   */
  get depthTexture(): THREE.DepthTexture | null {
    return this.sceneRT.depthTexture;
  }

  private beginFrame(): void {
    this.renderer.info.reset();
    this.frameBegun = true;
  }

  render(camera: THREE.Camera, dt: number, night: number): void {
    const r = this.renderer;
    if (!this.frameBegun) r.info.reset();
    this.frameBegun = false;
    this.time += dt;
    const t0 = performance.now();

    r.setRenderTarget(this.sceneRT);
    r.render(this.scene, camera);
    const t1 = performance.now();

    const exposure = r.toneMappingExposure;
    const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? (camera as THREE.PerspectiveCamera) : null;
    const useAO = !!(this.ao && this.aoEnabled && persp && this.sceneRT.depthTexture);
    if (useAO && persp) this.ao!.render(r, this.sceneRT.depthTexture!, persp);
    const useBloom = !!(this.bloom && this.bloomEnabled);
    if (useBloom) {
      const b = this.bloom!;
      b.threshold = renderEnv.bloomThreshold;
      b.render(r, this.sceneRT.texture, this.sceneRT.width, this.sceneRT.height, exposure);
    }

    // sun shafts: only while the sun is up, in front of the camera and not too far off-screen
    const g = this.grade;
    let shaftK = 0;
    if (this.shafts && this.shaftsEnabled && this.sceneRT.depthTexture && renderEnv.sunVisible > 0.01) {
      _v.setFromMatrixPosition(camera.matrixWorld).addScaledVector(renderEnv.sunDir, 1000);
      _v.applyMatrix4(camera.matrixWorldInverse);
      if (_v.z < 0) {
        _v.applyMatrix4(camera.projectionMatrix);
        this.sunUV.set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5);
        const off = Math.max(Math.abs(_v.x), Math.abs(_v.y));
        const low = 1 - smoothstep(0.35, 0.9, renderEnv.sunDir.y);
        shaftK = renderEnv.sunVisible * (1 - smoothstep(1.1, 1.8, off)) * (0.35 + 0.65 * low);
      }
    }
    this.shaftFade += (shaftK - this.shaftFade) * Math.min(1, dt * 6 + (dt === 0 ? 1 : 0));
    if (this.shaftFade > 0.002 && this.shafts) {
      this.shafts.render(r, this.sceneRT.texture, this.sceneRT.depthTexture!, this.sunUV, exposure);
    }

    const fin = this.ao ? (useAO ? this.finalAO! : this.finalNoAO!) : this.final;
    const u = fin.material.uniforms;
    u.tScene.value = this.sceneRT.texture;
    u.uExposure.value = exposure;
    u.tBloom.value = useBloom ? this.bloom!.texture : null;
    if (useAO && persp) {
      const e = persp.projectionMatrix.elements;
      u.tAO.value = this.ao!.texture;
      u.tDepth.value = this.sceneRT.depthTexture;
      u.uAORes.value.set(this.ao!.rtA.width, this.ao!.rtA.height);
      u.uNear.value = persp.near;
      u.uFar.value = persp.far;
      u.uProjInv.value.set(1 / e[0], 1 / e[5]);
      // AO darkens ambient light; at night the lamps dominate and AO should be gentler
      u.uAOStrength.value = g.aoStrength * (1 - 0.35 * night);
    }
    u.uNight.value = night;
    u.uTime.value = this.time;
    u.uLookPower.value = g.lookPower + (1 - g.lookPower) * night;
    u.uLookSat.value = g.lookSat;
    u.uLookOffset.value = g.lookOffset;
    u.uSaturation.value = g.saturation;
    u.uVignette.value = g.vignette * (1 + 0.6 * night);
    u.uScotopic.value = g.scotopic * smoothstep(0.3, 1, night);
    u.uDither.value = g.dither;
    u.uGrain.value = g.grain * smoothstep(0.4, 1, night);
    u.uShadowTint.value.copy(g.shadowTint);
    u.uHighlightTint.value.copy(g.highlightTint);
    u.uDebug.value = this.debugView;
    u.uShaftStrength.value = this.shaftFade > 0.002 && this.shafts ? g.shaftStrength * this.shaftFade : 0;
    u.tShafts.value = this.shafts ? this.shafts.texture : null;
    u.uBloomStrength.value = useBloom ? g.bloomStrength * (1 + 0.5 * night) : 0;

    if (this.ldrRT) {
      fin.render(r, this.ldrRT);
      if (this.smaa) {
        this.smaa.render(r, this.ldrRT, this.ldrRT, 0, false);
      } else if (this.fxaaQuad && this.fxaaMat) {
        this.fxaaMat.uniforms.tDiffuse.value = this.ldrRT.texture;
        r.setRenderTarget(null);
        this.fxaaQuad.render(r);
      }
    } else {
      fin.render(r, null);
    }
    const t2 = performance.now();
    this.timings.scene = t1 - t0;
    this.timings.post = t2 - t1;
  }

  /**
   * Debug: measure GPU cost (ms) of the scene render and the post chain by forcing synchronisation.
   * Usage from the console / shot harness: __game.pipeline.profile(__game.cameraRig.camera)
   */
  profile(camera: THREE.Camera, n = 20): Record<string, number> {
    const r = this.renderer;
    const gl = r.getContext();
    const px = new Uint8Array(4);
    const sync = () => {
      r.setRenderTarget(null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    };
    const time = (fn: () => void) => {
      fn();
      sync();
      const t0 = performance.now();
      for (let i = 0; i < n; i++) fn();
      sync();
      return (performance.now() - t0) / n;
    };
    const round = (v: number) => Math.round(v * 100) / 100;
    const out: Record<string, number> = {};
    out.scene = round(time(() => {
      r.setRenderTarget(this.sceneRT);
      r.render(this.scene, camera);
    }));
    out.frame = round(time(() => this.render(camera, 0, renderEnv.night)));
    const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? (camera as THREE.PerspectiveCamera) : null;
    if (this.ao && persp && this.sceneRT.depthTexture) {
      const ao = this.ao;
      const depth = this.sceneRT.depthTexture;
      out.ao = round(time(() => ao.render(r, depth, persp)));
    }
    if (this.bloom) {
      const b = this.bloom;
      out.bloom = round(time(() => b.render(r, this.sceneRT.texture, this.sceneRT.width, this.sceneRT.height, r.toneMappingExposure)));
    }
    const fin = this.ao ? (this.aoEnabled ? this.finalAO! : this.finalNoAO!) : this.final;
    const tmp = new THREE.WebGLRenderTarget(this.sceneRT.width, this.sceneRT.height, { depthBuffer: false });
    out.final = round(time(() => fin.render(r, tmp)));
    out.finalToScreen = round(time(() => fin.render(r, null)));
    tmp.dispose();
    if (this.smaa && this.ldrRT) {
      const s = this.smaa, l = this.ldrRT;
      out.smaa = round(time(() => s.render(r, l, l, 0, false)));
    }
    out.post = round(out.frame - out.scene);
    return out;
  }
}

const _v = new THREE.Vector3();
