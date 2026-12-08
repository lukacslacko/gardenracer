// WebGL renderer, scene, post-processing chain, quality handling. STUB (owner: lighting-post agent).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';

export class RenderPipeline {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();

  constructor(container: HTMLElement, private readonly quality: QualitySettings) {
    this.renderer = new THREE.WebGLRenderer({ antialias: quality.antialias === 'msaa', powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, quality.pixelRatio));
    this.renderer.setSize(container.clientWidth || window.innerWidth, container.clientHeight || window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);
  }

  setSize(w: number, h: number): void {
    this.renderer.setSize(w, h);
  }

  render(camera: THREE.Camera, _dt: number, _night: number): void {
    void this.quality;
    this.renderer.render(this.scene, camera);
  }
}
