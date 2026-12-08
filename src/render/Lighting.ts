// Sky, sun/moon, ambient, environment map and day/night cycle. STUB (owner: lighting-post agent).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { bus } from '../core/events';

export class Lighting {
  /** the single directional light: sun by day, moon by night (never removed — see ARCHITECTURE.md) */
  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  /** 0 = full day, 1 = full night */
  night = 0;
  /** hours 0..24 */
  timeOfDay = 13;

  constructor(private readonly scene: THREE.Scene, _renderer: THREE.WebGLRenderer, quality: QualitySettings) {
    this.sun = new THREE.DirectionalLight(0xfff2dd, 3);
    this.sun.position.set(8, 14, 5);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
    const c = this.sun.shadow.camera;
    c.left = -16; c.right = 16; c.top = 16; c.bottom = -16; c.near = 1; c.far = 60;
    this.sun.shadow.bias = -0.0003;
    scene.add(this.sun, this.sun.target);
    this.hemi = new THREE.HemisphereLight(0xbfd8ff, 0x4a3a28, 0.8);
    scene.add(this.hemi);
    scene.background = new THREE.Color(0x8fb8e8);
  }

  /** hours 0..24. instant=false animates smoothly. */
  setTimeOfDay(hours: number, _instant = true): void {
    this.timeOfDay = ((hours % 24) + 24) % 24;
    const day = this.timeOfDay > 6.5 && this.timeOfDay < 19.5;
    this.night = day ? 0 : 1;
    this.sun.intensity = day ? 3 : 0.15;
    this.hemi.intensity = day ? 0.8 : 0.05;
    (this.scene.background as THREE.Color).set(day ? 0x8fb8e8 : 0x05070d);
    bus.emit('nightChanged', { night: this.night });
  }

  toggleDayNight(): void {
    this.setTimeOfDay(this.night > 0.5 ? 13 : 23, false);
  }

  /** focus: point the shadow frustum should cover best (usually the car) */
  update(_dt: number, _focus: THREE.Vector3, _camera: THREE.Camera): void {}
}
