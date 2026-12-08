// Flying dirt clods, gravel stones, grass clippings, dust and water spray. Material-carrying particles must call
// ground.deposit() where they land so thrown dirt piles up. STUB (owner: fx-audio agent).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import type { Ejecta } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';

export class Particles {
  readonly object = new THREE.Group();

  constructor(scene: THREE.Scene, private readonly ground: GroundSim, _quality: QualitySettings) {
    scene.add(this.object);
  }

  /** Called synchronously from GroundSim.onEjecta (the Ejecta object may be reused by the caller — copy it). */
  spawn(e: Ejecta): void {
    if (e.volume > 0) this.ground.deposit(e.x + e.vx * 0.3, e.z + e.vz * 0.3, e.volume, e.kind);
  }

  update(_dt: number, _camera: THREE.Camera, _night: number): void {}

  /** live particle count (for stats) */
  get count(): number {
    return 0;
  }
}
