// 3D grass blades over the lawn that flatten / disappear where the ground is worn.
// STUB (owner: grass agent).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import type { GroundSim } from './GroundSim';
import type { GroundTextures } from './GroundTextures';

export class Grass {
  readonly object = new THREE.Group();

  constructor(scene: THREE.Scene, _ground: GroundSim, _textures: GroundTextures, _quality: QualitySettings) {
    scene.add(this.object);
  }

  /** time: seconds since start (wind animation); night 0..1 */
  update(_dt: number, _camera: THREE.Camera, _time: number, _night: number): void {}
}
