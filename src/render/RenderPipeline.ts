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
//
// Dynamic resolution: the GPU time of every frame is measured with timer queries (EXT_disjoint_timer_query_webgl2,
// whole animation frame: shadow maps, reflections, scene, post). While the frame rate is low (< ~54 fps) and the GPU
// time is above `targetGpuMs`, the internal render scale of the scene / AO / bloom / shafts targets drops in 5-10 %
// steps (down to `minRenderScale`); the final pass upscales to the full-resolution canvas (the HUD is DOM, always
// native). It climbs back in 5 % steps when the GPU has clear headroom, with a growing wait after each climb that did
// not hold, so it does not oscillate. Off with ?test=1 (deterministic screenshots) unless ?dynres=1; ?dynres=0
// disables it. `renderScale`, `gpuFrameMs` and `setRenderScale()` are there for debugging.
import * as THREE from 'three';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import type { QualitySettings } from '../core/config';
import { smoothstep } from '../core/math';
import { parseParams } from '../core/params';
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
    lookPower: 1.1,
    lookSat: 1.25,
    lookOffset: 0,
    saturation: 1.04,
    saturationNight: 0.88,
    vignette: 0.22,
    scotopic: 0.55,
    // azure (hue ~205 deg, the complement of warm soil) so brown fades to blue-grey, not mauve; luminance ~0.85
    scotopicTint: new THREE.Color(0.7, 0.88, 1.06),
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
  /** dynamic resolution on/off (see the header); needs the timer-query extension */
  dynamicResolution: boolean;
  /** GPU time budget (ms) per frame the dynamic resolution aims for (60 fps with some headroom) */
  targetGpuMs = 14.5;
  /** lowest internal render scale the dynamic resolution may use */
  minRenderScale = 0.6;
  /** frame interval (ms) above which the dynamic resolution considers the game too slow (~54 fps) */
  slowFrameMs = 18.5;

  private readonly quality: QualitySettings;
  private scale = 1;
  // ---- GPU frame timing (timer queries)
  private readonly gl: WebGL2RenderingContext;
  private readonly timerExt: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private readonly queries: WebGLQuery[] = [];
  private readonly queryFree: boolean[] = [];
  /** indices of queries waiting for their result, oldest first */
  private readonly queryPending: number[] = [];
  private activeQuery = -1;
  private gpuEma = -1;
  private gpuSkip = 0;
  /** smoothed frame interval (s) */
  private dtEma = 1 / 60;
  private lastScaleChange = 0;
  private lastScaleUp = -1e9;
  private upWait = 4000;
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
    this.gl = r.getContext() as WebGL2RenderingContext;
    this.timerExt = this.gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
    if (this.timerExt) {
      for (let i = 0; i < 4; i++) {
        const q = this.gl.createQuery();
        if (!q) break;
        this.queries.push(q);
        this.queryFree.push(true);
      }
    }
    const search = typeof location !== 'undefined' ? location.search : '';
    const dynres = new URLSearchParams(search).get('dynres');
    this.dynamicResolution = this.queries.length > 0 && (dynres !== null ? dynres !== '0' : !parseParams(search).test);
    // grace period: the first seconds include shader compilation and asset baking
    this.lastScaleChange = performance.now() + 3000;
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
    // output (canvas) resolution: final pass, post-AA
    const bw = Math.max(1, Math.floor(this.width * this.pixelRatio));
    const bh = Math.max(1, Math.floor(this.height * this.pixelRatio));
    this.ldrRT?.setSize(bw, bh);
    this.smaa?.setSize(bw, bh);
    if (this.fxaaMat) this.fxaaMat.uniforms.resolution.value.set(1 / bw, 1 / bh);
    for (const f of [this.final, this.finalAO, this.finalNoAO]) f?.material.uniforms.uResolution.value.set(bw, bh);
    this.applyRenderScale();
  }

  /** internal (scene / AO / bloom / shafts) resolution = output resolution * render scale */
  private applyRenderScale(): void {
    const s = this.scale;
    const iw = Math.max(1, Math.round(this.width * this.pixelRatio * s));
    const ih = Math.max(1, Math.round(this.height * this.pixelRatio * s));
    this.sceneRT.setSize(iw, ih);
    this.ao?.setSize(iw, ih);
    this.bloom?.setSize(iw, ih);
    this.shafts?.setSize(iw, ih);
  }

  /** current internal render scale (1 = full resolution; < 1 while dynamic resolution saves GPU time) */
  get renderScale(): number {
    return this.scale;
  }

  /** Set the internal render scale by hand (debug / tests; dynamic resolution may change it again). */
  setRenderScale(s: number): void {
    const v = Math.min(1, Math.max(0.25, s));
    if (Math.abs(v - this.scale) < 1e-3) return;
    this.scale = v;
    this.applyRenderScale();
    this.lastScaleChange = performance.now();
    this.gpuEma = -1;
    this.gpuSkip = 8;
  }

  /** smoothed GPU time (ms) of a whole frame from timer queries; -1 when not measured (dynamic resolution off) */
  get gpuFrameMs(): number {
    return this.gpuEma;
  }

  /** internal scene-buffer size in device pixels (scaled by the dynamic resolution) */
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
    // time the whole animation frame on the GPU (ended at the end of render())
    if (this.dynamicResolution && this.timerExt && this.activeQuery < 0) {
      for (let i = 0; i < this.queries.length; i++) {
        if (!this.queryFree[i]) continue;
        this.gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, this.queries[i]);
        this.queryFree[i] = false;
        this.activeQuery = i;
        break;
      }
    }
  }

  /** end this frame's timer query, collect finished ones and adapt the render scale */
  private endFrameTiming(): void {
    const ext = this.timerExt;
    if (!ext) return;
    const gl = this.gl;
    if (this.activeQuery >= 0) {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      this.queryPending.push(this.activeQuery);
      this.activeQuery = -1;
    }
    while (this.queryPending.length > 0) {
      const idx = this.queryPending[0];
      const q = this.queries[idx];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      this.queryPending.shift();
      this.queryFree[idx] = true;
      if (!disjoint && ns > 0) this.gpuSample(ns / 1e6);
    }
  }

  private gpuSample(ms: number): void {
    if (this.gpuSkip > 0) {
      // frames right after a resize include the reallocation
      this.gpuSkip--;
      return;
    }
    this.gpuEma = this.gpuEma < 0 ? ms : this.gpuEma + (ms - this.gpuEma) * 0.08;
    if (this.dynamicResolution) this.adaptScale();
  }

  /**
   * Under ANGLE/Metal a frame's timer query measures its GPU latency: the real GPU time while the GPU keeps up, but a
   * multiple of it once frames queue up. So the scale only drops when the frame rate is low too (and not when the CPU
   * is the bottleneck: the GPU time is then below budget), and only climbs while the GPU clearly has headroom.
   */
  private adaptScale(): void {
    const now = performance.now();
    const since = now - this.lastScaleChange;
    const T = this.targetGpuMs;
    const ema = this.gpuEma;
    const frameMs = this.dtEma * 1000;
    if (frameMs > this.slowFrameMs && ema > T && this.scale > this.minRenderScale + 1e-3 && since > 1500) {
      const step = frameMs > 30 ? 0.1 : 0.05;
      const s = Math.max(this.minRenderScale, Math.round((this.scale - step) * 20) / 20);
      // a climb that did not hold: wait longer before the next one
      if (now - this.lastScaleUp < 8000) this.upWait = Math.min(this.upWait * 2, 64000);
      this.setRenderScale(s);
    } else if (this.scale < 1 && ema < T * 0.7 && since > this.upWait) {
      // GPU cost grows at most with the pixel count (scale^2)
      const s = Math.min(1, Math.round((this.scale + 0.05) * 20) / 20);
      if ((ema * s * s) / (this.scale * this.scale) < T * 0.85) {
        this.setRenderScale(s);
        this.lastScaleUp = now;
      }
    } else if (since > 30000) {
      this.upWait = 4000;
    }
  }

  render(camera: THREE.Camera, dt: number, night: number): void {
    const r = this.renderer;
    if (!this.frameBegun) r.info.reset();
    this.frameBegun = false;
    this.time += dt;
    if (dt > 0) this.dtEma += (Math.min(dt, 0.1) - this.dtEma) * 0.05;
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
    // mesopic vision: less colour at night (the amber lamp pools turned dirt neon orange and the lawn acid yellow)
    // (from when the lamps switch on, night 0.05..0.13)
    u.uSaturation.value = g.saturation + (g.saturationNight - g.saturation) * smoothstep(0.03, 0.25, night);
    u.uVignette.value = g.vignette * (1 + 0.6 * night);
    u.uScotopic.value = g.scotopic * smoothstep(0.3, 1, night);
    u.uScotopicTint.value.copy(g.scotopicTint);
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
    this.endFrameTiming();
  }

  /**
   * Debug: GPU cost (ms) of the scene render and of each post pass. Every timed loop ends with a 1-pixel draw that
   * samples the loop's own output and is read back, so the CPU waits for exactly that work (reading the default
   * framebuffer does not wait for off-screen passes under ANGLE/Metal, which booked the whole scene as 'post').
   * Each figure is the best of `trials` runs (timings are noisy under load); `probe` is the sync overhead already
   * subtracted. Usage from the console / shot harness: __game.pipeline.profile(__game.cameraRig.camera)
   */
  profile(camera: THREE.Camera, n = 20, trials = 3): Record<string, number> {
    const r = this.renderer;
    const gl = r.getContext();
    const px = new Uint8Array(4);
    const probeRT = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, generateMipmaps: false });
    const probeMat = new THREE.ShaderMaterial({
      name: 'debug.profileProbe',
      uniforms: { tSrc: { value: null } },
      vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: 'uniform sampler2D tSrc; void main() { gl_FragColor = vec4(textureLod(tSrc, vec2(0.5), 0.0).rgb * 1e-3, 1.0); }',
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const probe = new FullScreenQuad(probeMat);
    /** a 1-px draw into another target that depends on `tex` */
    const probeDraw = (tex: THREE.Texture) => {
      probeMat.uniforms.tSrc.value = tex;
      r.setRenderTarget(probeRT);
      probe.render(r);
    };
    /** wait until the GPU has produced `tex` (null: the default framebuffer) */
    const sync = (tex: THREE.Texture | null) => {
      if (tex) {
        probeDraw(tex);
        r.readRenderTargetPixels(probeRT, 0, 0, 1, 1, px);
      } else {
        r.setRenderTarget(null);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      }
    };
    const time = (fn: () => void, output: THREE.Texture | null) => {
      let best = Infinity;
      const brk = output ?? this.sceneRT.texture;
      for (let k = 0; k < Math.max(1, trials); k++) {
        fn();
        sync(output);
        const t0 = performance.now();
        for (let i = 0; i < n; i++) {
          fn();
          // end the render pass: a tile-based GPU (Apple) would otherwise merge identical consecutive passes into one
          // and hidden-surface-remove all but the last full-screen quad
          probeDraw(brk);
        }
        sync(output);
        best = Math.min(best, (performance.now() - t0) / n);
      }
      return best;
    };
    const round = (v: number) => Math.round(Math.max(v, 0) * 100) / 100;
    const out: Record<string, number> = {};
    const probeCost = time(() => {}, this.sceneRT.texture);
    const timed = (fn: () => void, output: THREE.Texture | null) => round(time(fn, output) - probeCost);
    out.probe = round(probeCost);
    out.scene = timed(() => {
      r.setRenderTarget(this.sceneRT);
      r.render(this.scene, camera);
    }, this.sceneRT.texture);
    out.frame = timed(() => this.render(camera, 0, renderEnv.night), null);
    const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? (camera as THREE.PerspectiveCamera) : null;
    const depth = this.sceneRT.depthTexture;
    if (this.ao && persp && depth) {
      const ao = this.ao;
      out.ao = timed(() => ao.render(r, depth, persp), ao.texture);
    }
    if (this.bloom) {
      const b = this.bloom;
      out.bloom = timed(() => b.render(r, this.sceneRT.texture, this.sceneRT.width, this.sceneRT.height, r.toneMappingExposure), b.texture);
    }
    if (this.shafts && depth) {
      const s = this.shafts;
      out.shafts = timed(() => s.render(r, this.sceneRT.texture, depth, this.sunUV, r.toneMappingExposure), s.texture);
    }
    const fin = this.ao ? (this.aoEnabled ? this.finalAO! : this.finalNoAO!) : this.final;
    const tmp = new THREE.WebGLRenderTarget(this.ldrRT?.width ?? this.sceneRT.width, this.ldrRT?.height ?? this.sceneRT.height, { depthBuffer: false });
    out.final = timed(() => fin.render(r, tmp), tmp.texture);
    out.finalToScreen = timed(() => fin.render(r, null), null);
    tmp.dispose();
    if (this.smaa && this.ldrRT) {
      const s = this.smaa, l = this.ldrRT;
      out.smaa = timed(() => s.render(r, l, l, 0, false), null);
    }
    out.post = round(out.frame - out.scene);
    out.renderScale = this.scale;
    probe.dispose();
    probeMat.dispose();
    probeRT.dispose();
    // leave the screen showing a normal frame
    this.render(camera, 0, renderEnv.night);
    return out;
  }
}

const _v = new THREE.Vector3();
