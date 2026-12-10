// Tiny typed event bus for decoupled, low-frequency events (NOT per-particle traffic).
import type { ImpactEvent, LapEvent } from './types';

export interface GameEvents {
  /** car hit something (obstacle, fence, hard landing) */
  impact: ImpactEvent;
  /** car is pushing through a soft bush */
  bushContact: { id: string; intensity: number; x: number; z: number; vx: number; vz: number; car?: number };
  /** on-screen toast */
  notify: { text: string; duration?: number; kind?: 'info' | 'good' | 'warn' };
  lap: LapEvent;
  /**
   * the player's car was reset / respawned (opponents never emit it). `inPlace`: put back on its wheels where it was (R), not moved to a start line; a
   * listener such as the lap timer may keep the running lap then (no shortcut is possible). Absent = treat as a move.
   */
  carReset: { inPlace?: boolean };
  /** ground deformation was reset to pristine */
  groundReset: Record<string, never>;
  /** 0 = full day, 1 = full night (fired when it changes noticeably) */
  nightChanged: { night: number };
  cameraMode: { mode: string; label: string };
  /** an active track was chosen / edited */
  trackChanged: { id: string | null };
}

type Handler<T> = (payload: T) => void;

class EventBus {
  private handlers = new Map<keyof GameEvents, Set<Handler<any>>>();

  on<K extends keyof GameEvents>(type: K, fn: Handler<GameEvents[K]>): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(fn);
    return () => set!.delete(fn);
  }

  emit<K extends keyof GameEvents>(type: K, payload: GameEvents[K]): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (e) {
        console.error(`[bus] handler for ${String(type)} failed`, e);
      }
    }
  }
}

export const bus = new EventBus();
