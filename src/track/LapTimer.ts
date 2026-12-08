// Gate-crossing detection and lap timing (+ best-lap ghost recording). STUB (owner: track agent).
import type * as THREE from 'three';
import { bus } from '../core/events';
import { segmentIntersect } from '../core/math';
import type { LapState, TrackDef } from '../core/types';

export interface GhostPose {
  x: number; y: number; z: number;
  qx: number; qy: number; qz: number; qw: number;
}

export class LapTimer {
  track: TrackDef | null = null;
  readonly state: LapState = {
    trackName: '', running: false, lap: 0, lapTime: 0, lastLap: null, bestLap: null, nextGate: 0, gateCount: 0,
    splits: [], bestSplits: [],
  };

  setTrack(t: TrackDef | null): void {
    this.track = t;
    this.restart();
    this.state.bestLap = null;
    this.state.bestSplits = [];
  }

  /** Abort the current lap (e.g. car reset); timing restarts at the start gate. */
  restart(): void {
    const s = this.state;
    s.trackName = this.track?.name ?? '';
    s.running = false;
    s.lapTime = 0;
    s.nextGate = 0;
    s.gateCount = this.track?.gates.length ?? 0;
    s.splits = [];
  }

  /** Called every fixed tick with the car's previous and current position. */
  tick(dt: number, prev: THREE.Vector3, pos: THREE.Vector3, _quat: THREE.Quaternion): void {
    const s = this.state;
    const t = this.track;
    if (!t || t.gates.length === 0) return;
    if (s.running) s.lapTime += dt;
    const g = t.gates[s.nextGate];
    if (segmentIntersect(prev.x, prev.z, pos.x, pos.z, g.a.x, g.a.z, g.b.x, g.b.z) < 0) return;
    if (s.nextGate === 0) {
      if (s.running) {
        const lt = s.lapTime;
        s.lap++;
        s.lastLap = lt;
        const best = s.bestLap === null || lt < s.bestLap;
        if (best) {
          s.bestLap = lt;
          s.bestSplits = s.splits.slice();
        }
        bus.emit('lap', { type: 'lap', gate: 0, time: lt, lapTime: lt, best });
      } else bus.emit('lap', { type: 'start', gate: 0, time: 0 });
      s.running = true;
      s.lapTime = 0;
      s.splits = [];
    } else {
      s.splits.push(s.lapTime);
      bus.emit('lap', { type: 'gate', gate: s.nextGate, time: s.lapTime });
    }
    s.nextGate = (s.nextGate + 1) % t.gates.length;
  }

  /** Ghost of the best lap at the current lap time (null if none). */
  ghostPose(): GhostPose | null {
    return null;
  }
}
