// URL-gated developer hooks for the terrain (all inert unless the parameter is present). Owner: terrain-render.
//   terrainStats=1                 log terrain + renderer stats to the console every ~1.5 s (and once after 0.5 s)
//   terrainCam=x,y,z,tx,ty,tz      pin the render camera to a pose (inspect LOD seams, close-ups, tiling)
//   terrainLights=1|2              test lights for night checks when the garden lamps are not available:
//                                  1 = warm spots on the six lamp posts, 2 = + a "headlight" spot at the camera
//   terrainGpu=1                   measure the terrain colour draw with EXT_disjoint_timer_query_webgl2 (if exposed)
//   terrainEnv=1|2                 test sky environment map (1 day, 2 night) when lighting provides none
//   terrainSun=elevDeg,azimDeg      move the scene's directional light (test low-sun rut self-shadowing)
//   terrainNoCast=1                terrain casts no shadows (A/B test)
//   terrainBench=1                 once, ~1.5 s after start: GPU-synced render loop (readPixels fence) with and without
//                                  the terrain / its shadow casting / its material layers, plus detail-map passes;
//                                  logs "[terrain-bench] {...}" (ms per frame; robust where timer queries are not)
//   terrainCarve=1                 test fixture: carve a realistic lap of tyre ruts, berms, spoil, a wheelspin hole
//                                  and muddy wet ruts into the sim fields (to judge rendering with the stub sim)
// terrainCam heights are relative to the ground under the camera / target.
import * as THREE from 'three';
import { OBSTACLES } from '../world/layout';
import type { GroundSim } from './GroundSim';
import type { TerrainRenderer } from './TerrainRenderer';

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export class TerrainDebug {
  readonly active: boolean;
  private readonly statsOn: boolean;
  private readonly pose: number[] | null;
  private readonly headlight: THREE.SpotLight | null = null;
  private lastLog = 0;
  private firstLogDone = false;
  private frames = 0;
  private frameAcc = 0;
  private lastT = 0;
  private gpuExt: TimerExt | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private readonly queries: WebGLQuery[] = [];
  private gpuMs = -1;
  private gpuSamples: number[] = [];
  private readonly detailQueries: WebGLQuery[] = [];
  private detailGpuMs = -1;
  private sunDir: THREE.Vector3 | null = null;
  private readonly scene: THREE.Scene;
  private benchFrames = -1;

  constructor(
    scene: THREE.Scene,
    private readonly renderer: THREE.WebGLRenderer,
    private readonly terrain: TerrainRenderer,
    private readonly ground: GroundSim,
  ) {
    this.scene = scene;
    let q: URLSearchParams;
    try {
      q = new URLSearchParams(location.search);
    } catch {
      q = new URLSearchParams();
    }
    this.statsOn = q.get('terrainStats') === '1';
    const camS = q.get('terrainCam');
    const p = camS ? camS.split(',').map(parseFloat) : null;
    this.pose = p && p.length >= 6 && p.every(Number.isFinite) ? p : null;
    if (q.get('terrainCarve') === '1') carveTestTracks(ground);
    if (q.get('terrainNoCast') === '1') terrain.object.castShadow = false;
    const sunS = q.get('terrainSun');
    if (sunS) {
      const [el, az] = sunS.split(',').map((v) => (parseFloat(v) * Math.PI) / 180);
      if (Number.isFinite(el) && Number.isFinite(az)) {
        this.sunDir = new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), -Math.cos(el) * Math.cos(az));
      }
    }
    const env = parseInt(q.get('terrainEnv') ?? '0', 10) || 0;
    if (env > 0 && !scene.environment) scene.environment = makeTestEnv(renderer, env === 2 ? 0.03 : 1);
    const lights = parseInt(q.get('terrainLights') ?? '0', 10) || 0;
    if (lights > 0) {
      for (const o of OBSTACLES) {
        if (o.kind !== 'lamp') continue;
        const y = ground.heightAt(o.x, o.z) + o.height;
        const s = new THREE.SpotLight(0xffc58a, 6, 0, 1.0, 0.65, 2);
        s.position.set(o.x, y, o.z);
        s.target.position.set(o.x, y - 2, o.z);
        s.castShadow = false;
        scene.add(s, s.target);
      }
      if (lights > 1) {
        const h = new THREE.SpotLight(0xf4f6ff, 18, 0, 0.5, 0.45, 2);
        h.castShadow = true;
        h.shadow.mapSize.set(1024, 1024);
        h.shadow.camera.near = 0.05;
        h.shadow.camera.far = 30;
        h.shadow.bias = -0.0002;
        scene.add(h, h.target);
        this.headlight = h;
      }
    }
    if (q.get('terrainGpu') === '1') {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
      if (ext) {
        this.gl = gl;
        this.gpuExt = ext;
        const mesh = terrain.object;
        let pending: WebGLQuery | null = null;
        // chain the renderer's own hooks (override-material skip)
        const before = mesh.onBeforeRender.bind(mesh);
        const after = mesh.onAfterRender.bind(mesh);
        mesh.onBeforeRender = (r, s, c, g, m, grp) => {
          before(r, s, c, g, m, grp);
          if (pending) return;
          const qq = gl.createQuery();
          if (!qq) return;
          gl.beginQuery(ext.TIME_ELAPSED_EXT, qq);
          pending = qq;
        };
        mesh.onAfterRender = (r, s, c, g, m, grp) => {
          after(r, s, c, g, m, grp);
          if (!pending) return;
          gl.endQuery(ext.TIME_ELAPSED_EXT);
          this.queries.push(pending);
          pending = null;
        };
        // detail-map pass (incl. its mip rebuild), measured separately
        const det = this.terrain.groundTextures.detail;
        const flush = det.flush.bind(det);
        det.flush = () => {
          if (!det.pending || this.detailQueries.length > 4) return flush();
          const qq = gl.createQuery();
          if (!qq) return flush();
          gl.beginQuery(ext.TIME_ELAPSED_EXT, qq);
          flush();
          gl.endQuery(ext.TIME_ELAPSED_EXT);
          this.detailQueries.push(qq);
        };
      } else {
        console.log('[terrain] EXT_disjoint_timer_query_webgl2 not available');
      }
    }
    if (q.get('terrainBench') === '1') this.benchFrames = 0;
    this.active = this.statsOn || !!this.pose || lights > 0 || !!this.gpuExt || !!this.sunDir || this.benchFrames >= 0;
  }

  update(camera: THREE.Camera): void {
    if (this.sunDir) {
      const d = this.sunDir;
      this.scene.traverse((o) => {
        const l = o as THREE.DirectionalLight;
        if (!l.isDirectionalLight) return;
        l.position.copy(l.target.position).addScaledVector(d, 20);
        l.updateMatrixWorld();
      });
    }
    if (this.pose) {
      const p = this.pose;
      const g = this.ground;
      camera.position.set(p[0], g.heightAt(p[0], p[2]) + p[1], p[2]);
      camera.lookAt(p[3], g.heightAt(p[3], p[5]) + p[4], p[5]);
      camera.updateMatrixWorld();
    }
    if (this.headlight) {
      camera.updateMatrixWorld();
      const h = this.headlight;
      h.position.setFromMatrixPosition(camera.matrixWorld);
      h.position.y -= 0.03;
      _v.set(0, -0.12, -1).applyQuaternion(camera.quaternion);
      h.target.position.copy(h.position).add(_v);
      h.target.updateMatrixWorld();
      h.shadow.needsUpdate = true;
    }
    this.pollGpu();
    if (this.benchFrames >= 0 && ++this.benchFrames === 90) this.bench(camera);
    if (!this.statsOn) return;
    const now = performance.now();
    if (this.lastT > 0) {
      this.frameAcc += now - this.lastT;
      this.frames++;
    } else {
      this.lastLog = now;
    }
    this.lastT = now;
    const due = !this.firstLogDone ? now - this.lastLog > 500 : now - this.lastLog > 1500;
    if (!due) return;
    this.firstLogDone = true;
    this.lastLog = now;
    const s = this.terrain.stats();
    const frameMs = this.frames ? Math.round((this.frameAcc / this.frames) * 100) / 100 : 0;
    const cam = [camera.position.x, camera.position.y, camera.position.z].map((v) => Math.round(v * 100) / 100);
    const groundH = Math.round(this.ground.heightAt(camera.position.x, camera.position.z) * 1000) / 1000;
    const region = this.regionStats(-3.2, -6.0, 0.0, -2.5);
    this.frames = 0;
    this.frameAcc = 0;
    // renderer.info is reset by every render() call: read it after this frame's main render
    setTimeout(() => {
      const info = this.renderer.info;
      const out = {
        ...s, frameMs, gpuTerrainMs: this.gpuMs, gpuDetailMs: this.detailGpuMs, calls: info.render.calls, tris: info.render.triangles,
        programs: info.programs?.length ?? 0, textures: info.memory.textures, cam, groundH, region,
      };
      console.log('[terrain] ' + JSON.stringify(out));
    }, 0);
  }

  /** GPU-synced timing: n renders between two readPixels fences (the GPU must finish everything queued). */
  private bench(camera: THREE.Camera): void {
    const r = this.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    const px = new Uint8Array(4);
    const scene = this.scene;
    const t = this.terrain;
    const mesh = t.object;
    const fence = (): void => {
      r.setRenderTarget(null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    };
    const loop = (n: number): number => {
      fence();
      const t0 = performance.now();
      for (let i = 0; i < n; i++) r.render(scene, camera);
      fence();
      return (performance.now() - t0) / n;
    };
    const med = (f: () => number): number => {
      const a: number[] = [];
      for (let k = 0; k < 7; k++) a.push(f());
      a.sort((x, y) => x - y);
      return Math.round(a[3] * 1000) / 1000;
    };
    t.update(camera);
    loop(10);
    const full = med(() => loop(15));
    mesh.visible = false;
    loop(5);
    const none = med(() => loop(15));
    mesh.visible = true;
    mesh.castShadow = false;
    loop(5);
    const noCast = med(() => loop(15));
    mesh.castShadow = true;
    const prevDbg = t.debugView;
    t.debugView = 9;
    t.update(camera);
    loop(5);
    const noLayers = med(() => loop(15));
    t.debugView = prevDbg;
    t.update(camera);
    const det = t.groundTextures.detail;
    const detLoop = (n: number, i0: number, j0: number, i1: number, j1: number, mips: boolean): number => {
      fence();
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        det.queue(i0, j0, i1, j1);
        det.flush();
        if (mips) det.updateMips(true);
      }
      fence();
      return (performance.now() - t0) / n;
    };
    const detFull = med(() => detLoop(5, 0, 0, 1400, 1000, false));
    const detCar = med(() => detLoop(20, 400, 300, 440, 340, false));
    const detCarMips = med(() => detLoop(20, 400, 300, 440, 340, true));
    const s = t.stats();
    const out = {
      frameMs: full, frameNoTerrainMs: none, terrainMs: Math.round((full - none) * 1000) / 1000,
      terrainCastMs: Math.round((full - noCast) * 1000) / 1000, terrainLayersMs: Math.round((full - noLayers) * 1000) / 1000,
      detailFullMs: detFull, detailCarRectMs: detCar, detailCarRectPlusMipsMs: detCarMips,
      instances: s.instances, triangles: s.triangles, selectMs: s.selectMs,
      size: [r.domElement.width, r.domElement.height],
    };
    console.log('[terrain-bench] ' + JSON.stringify(out));
  }

  /** height-field statistics of a world rectangle (diagnostics) */
  private regionStats(x0: number, z0: number, x1: number, z1: number): Record<string, number> {
    const g = this.ground;
    const i0 = Math.floor((x0 - g.minX) / g.cell), i1 = Math.floor((x1 - g.minX) / g.cell);
    const j0 = Math.floor((z0 - g.minZ) / g.cell), j1 = Math.floor((z1 - g.minZ) / g.cell);
    let dMin = 1e9, dMax = -1e9, gMax = 0, gSum = 0, n = 0, comp = 0, loose = 0, wet = 0;
    for (let j = j0; j < j1; j++) {
      for (let i = i0; i < i1; i++) {
        const k = j * g.nx + i;
        const d = g.height[k] - g.base[k];
        dMin = Math.min(dMin, d);
        dMax = Math.max(dMax, d);
        const gx = (g.height[k + 1] - g.height[k - 1]) / (2 * g.cell);
        const gz = (g.height[k + g.nx] - g.height[k - g.nx]) / (2 * g.cell);
        const gm = Math.hypot(gx, gz);
        gMax = Math.max(gMax, gm);
        gSum += gm;
        comp += g.compaction[k];
        loose += g.loose[k];
        wet += g.wetness[k];
        n++;
      }
    }
    const r = (v: number) => Math.round(v * 10000) / 10000;
    return { digMin: r(dMin), digMax: r(dMax), gradMax: r(gMax), gradMean: r(gSum / n), comp: r(comp / n), loose: r(loose / n), wet: r(wet / n) };
  }

  private pollGpu(): void {
    const gl = this.gl;
    const ext = this.gpuExt;
    if (!gl || !ext) return;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
    while (this.detailQueries.length > 0) {
      const q = this.detailQueries[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      gl.deleteQuery(q);
      this.detailQueries.shift();
      if (!disjoint) this.detailGpuMs = Math.round((ns / 1e6) * 1000) / 1000;
    }
    while (this.queries.length > 0) {
      const q = this.queries[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      gl.deleteQuery(q);
      this.queries.shift();
      if (!disjoint) {
        this.gpuSamples.push(ns / 1e6);
        if (this.gpuSamples.length > 30) this.gpuSamples.shift();
        const sorted = [...this.gpuSamples].sort((a, b) => a - b);
        this.gpuMs = Math.round(sorted[sorted.length >> 1] * 1000) / 1000;
      }
    }
  }
}

const _v = new THREE.Vector3();

/** Simple sky-gradient environment (PMREM) for judging reflections without the lighting module. */
function makeTestEnv(renderer: THREE.WebGLRenderer, scale: number): THREE.Texture {
  const envScene = new THREE.Scene();
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: { uScale: { value: scale } },
    vertexShader: 'varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform float uScale; varying vec3 vDir;
      void main() {
        float y = vDir.y;
        vec3 zen = vec3(0.18, 0.34, 0.75), hor = vec3(0.75, 0.82, 0.92), gnd = vec3(0.09, 0.08, 0.06);
        vec3 c = y > 0.0 ? mix(hor, zen, pow(y, 0.6)) : mix(hor * 0.5, gnd, pow(-y, 0.4));
        // a band of trees / houses at the horizon
        c = mix(c, vec3(0.06, 0.08, 0.05), smoothstep(0.02, 0.0, abs(y - 0.06)) * 0.8);
        gl_FragColor = vec4(c * uScale, 1.0);
      }`,
  });
  envScene.add(new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), mat));
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(envScene, 0.02);
  pm.dispose();
  return rt.texture;
}

/** Carve a plausible, well-driven lap into the ground fields (test fixture only). */
function carveTestTracks(g: GroundSim): void {
  const nx = g.nx, nz = g.nz, cell = g.cell;
  const n = nx * nz;
  const dig = new Float32Array(n);
  const berm = new Float32Array(n);
  const flat = new Float32Array(n);
  const touched = new Uint8Array(n);
  const ctrl: Array<[number, number]> = [
    [-8.0, -3.0], [-6.0, -5.6], [-3.0, -6.3], [-0.5, -4.5], [1.0, -1.5], [2.5, 1.2], [3.6, 2.7], [2.0, 4.6],
    [-1.5, 3.2], [-4.0, 1.0], [-6.5, -0.8],
  ];
  const m = ctrl.length;
  const pt = (i: number, t: number, out: number[]): void => {
    const p0 = ctrl[(i - 1 + m) % m], p1 = ctrl[i % m], p2 = ctrl[(i + 1) % m], p3 = ctrl[(i + 2) % m];
    const t2 = t * t, t3 = t2 * t;
    for (let k = 0; k < 2; k++) {
      out[k] = 0.5 * (2 * p1[k] + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 +
        (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3);
    }
  };
  const a = [0, 0], b = [0, 0];
  const halfW = 0.036;
  for (let i = 0; i < m; i++) {
    for (let s = 0; s < 400; s++) {
      pt(i, s / 400, a);
      pt(i, (s + 1) / 400, b);
      let fx = b[0] - a[0], fz = b[1] - a[1];
      const l = Math.hypot(fx, fz) || 1;
      fx /= l; fz /= l;
      const rx = -fz, rz = fx;
      for (const side of [-0.165, 0.165]) {
        for (let o = -halfW * 2.6; o <= halfW * 2.6; o += cell * 0.5) {
          const x = a[0] + rx * (side + o), z = a[1] + rz * (side + o);
          const ci = Math.floor((x - g.minX) / cell), cj = Math.floor((z - g.minZ) / cell);
          if (ci < 0 || cj < 0 || ci >= nx || cj >= nz) continue;
          const k = cj * nx + ci;
          const u = Math.abs(o) / halfW;
          const soft = 1 - g.compaction[k] * 0.5;
          const depth = (0.012 + 0.02 * soft) * (1 - g.grass[k] * 0.65) * (0.8 + 0.4 * Math.sin(x * 1.7 + z));
          if (u < 1) dig[k] = Math.max(dig[k], depth * (1 - u ** 4));
          else if (u < 2.6) berm[k] = Math.max(berm[k], depth * 0.45 * Math.sin((Math.PI * (u - 1)) / 1.6));
          if (u < 3) {
            touched[k] = 1;
            flat[k] = Math.max(flat[k], u < 1.3 ? 1 : 0.6);
            g.flatDirX[k] = fx;
            g.flatDirZ[k] = fz;
          }
        }
      }
    }
  }
  // wheelspin hole with spoil thrown backwards
  const hx = -2.2, hz = -4.8;
  for (let j = 0; j < nz; j++) {
    const z = g.minZ + (j + 0.5) * cell;
    if (Math.abs(z - hz) > 0.8) continue;
    for (let i = 0; i < nx; i++) {
      const x = g.minX + (i + 0.5) * cell;
      if (Math.abs(x - hx) > 0.8) continue;
      const k = j * nx + i;
      const r = Math.hypot((x - hx) / 0.14, (z - hz) / 0.1);
      if (r < 1) dig[k] = Math.max(dig[k], 0.045 * (1 - r * r));
      const sr = Math.hypot((x - hx - 0.3) / 0.3, (z - hz) / 0.22);
      if (sr < 1) berm[k] = Math.max(berm[k], 0.012 * (1 - sr) * (0.6 + 0.4 * Math.sin(x * 90) * Math.sin(z * 77)));
      if (r < 1 || sr < 1) touched[k] = 1;
    }
  }
  for (let k = 0; k < n; k++) {
    if (!touched[k]) continue;
    const d = dig[k], bm = berm[k];
    const gravel0 = g.gravel[k];
    g.height[k] += bm - d;
    if (d > 0.002) {
      g.compaction[k] = Math.min(1, 0.75 + d * 8);
      g.grass[k] *= Math.max(0, 1 - d * 120);
      g.gravel[k] = gravel0 * 0.25;
      g.loose[k] *= 0.3;
      g.wetness[k] = Math.min(1, g.wetness[k] + d * 6);
    }
    if (bm > 0.0005) {
      g.loose[k] = Math.min(0.03, g.loose[k] + bm * 0.9);
      g.grass[k] *= 0.6;
      g.compaction[k] *= 0.4;
      g.gravel[k] = Math.min(0.04, g.gravel[k] + gravel0 * 0.4);
    }
    g.grassFlat[k] = Math.max(g.grassFlat[k], flat[k]);
  }
  g.markDirty(0, 0, nx, nz);
}
