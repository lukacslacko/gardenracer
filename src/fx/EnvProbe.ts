// Measures the diffuse irradiance that scene.environment (the PMREM env map set by the lighting module) gives a
// white Lambert-ish surface, so the custom-lit billboard particles (dust, mist, droplets) get the same image-based
// ambient light as MeshStandardMaterial surfaces around them. Renders a tiny white sphere into an 8x8 float target
// about once a second and reads it back asynchronously (no pipeline stall).
import * as THREE from 'three';

const N = 8;

export class EnvProbe {
  /** irradiance (linear RGB, same units as three's light irradiance: pixel * PI) */
  readonly value = new THREE.Vector3();
  /** true once at least one measurement succeeded */
  valid = false;

  private rt: THREE.WebGLRenderTarget | null = null;
  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-0.55, 0.55, 0.55, -0.55, 0.1, 10);
  private readonly buf = new Float32Array(N * N * 4);
  private pending = false;
  private disabled = false;
  private lastEnv: THREE.Texture | null = null;

  constructor() {
    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 12),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 }),
    );
    this.scene.add(sphere);
    this.cam.position.set(0, 0, 3);
    this.cam.lookAt(0, 0, 0);
    this.cam.updateMatrixWorld();
  }

  measure(renderer: THREE.WebGLRenderer, src: THREE.Scene): void {
    if (this.disabled || this.pending) return;
    const env = src.environment;
    if (!env) {
      this.value.set(0, 0, 0);
      this.valid = true;
      this.lastEnv = null;
      return;
    }
    try {
      if (!this.rt) {
        if (!renderer.extensions.has('EXT_color_buffer_float')) {
          this.disabled = true;
          return;
        }
        this.rt = new THREE.WebGLRenderTarget(N, N, { type: THREE.FloatType, depthBuffer: true });
      }
      this.scene.environment = env;
      this.scene.environmentIntensity = src.environmentIntensity;
      this.scene.environmentRotation.copy(src.environmentRotation);
      const prev = renderer.getRenderTarget();
      const prevXR = renderer.xr.enabled;
      renderer.xr.enabled = false;
      renderer.setRenderTarget(this.rt);
      renderer.render(this.scene, this.cam);
      renderer.setRenderTarget(prev);
      renderer.xr.enabled = prevXR;
      this.lastEnv = env;
      this.pending = true;
      renderer
        .readRenderTargetPixelsAsync(this.rt, 0, 0, N, N, this.buf)
        .then(() => {
          this.pending = false;
          let r = 0, g = 0, b = 0;
          const B = this.buf;
          for (let i = 0; i < N * N; i++) {
            r += B[i * 4];
            g += B[i * 4 + 1];
            b += B[i * 4 + 2];
          }
          const k = Math.PI / (N * N);
          if (Number.isFinite(r + g + b)) {
            this.value.set(r * k, g * k, b * k);
            this.valid = true;
          }
        })
        .catch(() => {
          this.pending = false;
          this.disabled = true;
        });
    } catch {
      this.disabled = true;
    }
  }

  /** env map object changed since the last measurement */
  changed(src: THREE.Scene): boolean {
    return src.environment !== this.lastEnv;
  }
}
