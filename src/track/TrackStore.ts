// Track persistence (localStorage) + the built-in default track. STUB (owner: track agent).
import type { TrackDef } from '../core/types';
import { DEFAULT_TRACK } from '../world/layout';

const KEY = 'gardenracer.tracks.v1';
const ACTIVE_KEY = 'gardenracer.activeTrack.v1';

export class TrackStore {
  private tracks: TrackDef[] = [];

  constructor() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) this.tracks = JSON.parse(raw) as TrackDef[];
    } catch {
      this.tracks = [];
    }
    if (!this.tracks.some((t) => t.id === DEFAULT_TRACK.id)) this.tracks.unshift(structuredClone(DEFAULT_TRACK));
  }

  list(): TrackDef[] {
    return this.tracks;
  }

  get(id: string): TrackDef | null {
    return this.tracks.find((t) => t.id === id) ?? null;
  }

  save(t: TrackDef): void {
    const i = this.tracks.findIndex((x) => x.id === t.id);
    if (i >= 0) this.tracks[i] = t;
    else this.tracks.push(t);
    this.persist();
  }

  remove(id: string): void {
    this.tracks = this.tracks.filter((t) => t.id !== id);
    this.persist();
  }

  get activeId(): string | null {
    try {
      return localStorage.getItem(ACTIVE_KEY) ?? DEFAULT_TRACK.id;
    } catch {
      return DEFAULT_TRACK.id;
    }
  }

  set activeId(id: string | null) {
    try {
      if (id) localStorage.setItem(ACTIVE_KEY, id);
      else localStorage.removeItem(ACTIVE_KEY);
    } catch {
      /* ignore */
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.tracks));
    } catch {
      /* ignore */
    }
  }
}
