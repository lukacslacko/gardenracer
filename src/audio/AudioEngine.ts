// Procedural WebAudio: motor whine, drivetrain, tyre/gravel noise, impacts. STUB (owner: fx-audio agent).
import type * as THREE from 'three';
import type { VehicleState } from '../core/types';

export class AudioEngine {
  muted = false;

  /** Must be called from a user gesture (keydown / pointerdown) to start the AudioContext. */
  unlock(): void {}

  setMuted(m: boolean): void {
    this.muted = m;
  }

  update(_dt: number, _state: VehicleState, _listener: THREE.Camera, _paused: boolean): void {}
}
