// 3D visualisation of the active track's gates in the garden. STUB (owner: track agent).
import * as THREE from 'three';
import type { LapState, TrackDef } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';

export class GateMarkers {
  readonly root = new THREE.Group();

  constructor(scene: THREE.Scene, _ground: GroundSim) {
    scene.add(this.root);
  }

  setTrack(_t: TrackDef | null): void {}

  update(_dt: number, _lap: LapState, _night: number, _time: number): void {}
}
