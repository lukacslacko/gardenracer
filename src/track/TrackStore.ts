// Track persistence (localStorage): CRUD, built-in tracks, duplicate/rename, JSON import/export, and per-track
// lap records (best lap, splits, compact best-lap ghost). Owner: track agent.
import type { TrackDef } from '../core/types';
import { BACK_GARDEN_ID } from '../world/gardenDef';
import { GARDEN_ID } from '../world/layout';
import { BUILTIN_TRACKS, LEGACY_BUILTINS } from './builtinTracks';
import { clearRecord, getRecord, onRecordsChanged, setRecord, type LapRecord } from './records';
import { cloneTrack, refreshAutoDirs, resolveEndpoint, sanitizeTrack, trackSignature, type TrackGate } from './trackGeom';

// each garden has its own tracks (gates are anchored to its obstacles / fence); the authored garden keeps the
// original keys so existing tracks survive
const suffix = (id: string) => id === BACK_GARDEN_ID ? '' : '.' + id;
const KEY = 'gardenracer.tracks.v1' + suffix(GARDEN_ID);
const activeKey = (id: string) => 'gardenracer.activeTrack.v1' + suffix(id);
const ACTIVE_KEY = activeKey(GARDEN_ID);

export type { LapRecord, GhostData } from './records';
export type TrackListener = () => void;

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, v: string): boolean {
    try {
      localStorage.setItem(key, v);
      return true;
    } catch {
      return false;
    }
  },
  del(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};

export class TrackStore {
  private tracks: TrackDef[] = [];
  private readonly listeners = new Set<TrackListener>();

  constructor() {
    let loaded: unknown[] = [];
    const raw = store.get(KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) loaded = parsed;
      } catch {
        loaded = [];
      }
    }
    const seen = new Set<string>();
    for (const r of loaded) {
      const t = sanitizeTrack(r);
      if (!t || !t.id || seen.has(t.id)) continue;
      // Some browsers saved the whole shipped list. Retire only stock Garden Loop versions,
      // keeping renamed or reshaped tracks under their original IDs.
      if (GARDEN_ID === BACK_GARDEN_ID && t.id === 'default-garden-loop' && t.name === 'Garden Loop' &&
          ['sk6kxg', '6e5o54', 'ykak80', '1tnserf', 'j1fwjd'].includes(trackSignature(t))) continue;
      seen.add(t.id);
      this.tracks.push(t);
    }
    // built-ins: always present (in front, in their defined order); a saved edited copy wins
    const builtins: TrackDef[] = [];
    for (const b of BUILTIN_TRACKS) {
      let saved = this.tracks.find((t) => t.id === b.id);
      // an unedited copy of a superseded built-in (e.g. saved by an older build) gets the current version
      if (saved && LEGACY_BUILTINS.some((l) => l.id === b.id && l.name === saved!.name && trackSignature(prepare(cloneTrack(l))) === trackSignature(saved!))) {
        saved = undefined;
      }
      builtins.push(saved ?? prepare(cloneTrack(b)));
    }
    this.tracks = [...builtins, ...this.tracks.filter((t) => !BUILTIN_TRACKS.some((b) => b.id === t.id))];
    for (const t of this.tracks) prepare(t);
    onRecordsChanged(() => this.emit());
  }

  /** The designer can choose a direction before the selected garden loads. */
  static selectForGarden(gardenId: string, trackId: string): void {
    store.set(activeKey(gardenId), trackId);
  }

  // ---- queries -----------------------------------------------------------------------------------

  list(): TrackDef[] {
    return this.tracks;
  }

  get(id: string): TrackDef | null {
    return this.tracks.find((t) => t.id === id) ?? null;
  }

  isBuiltin(id: string): boolean {
    return BUILTIN_TRACKS.some((b) => b.id === id);
  }

  /** Has a built-in track been edited away from its shipped gates? */
  isModifiedBuiltin(id: string): boolean {
    const b = BUILTIN_TRACKS.find((x) => x.id === id);
    const t = this.get(id);
    if (!b || !t) return false;
    return trackSignature(prepare(cloneTrack(b))) !== trackSignature(t) || b.name !== t.name;
  }

  get activeId(): string | null {
    const v = store.get(ACTIVE_KEY);
    if (v === null) return (BUILTIN_TRACKS[0]?.id ?? null);
    if (v === '') return null;
    return this.get(v) ? v : (BUILTIN_TRACKS[0]?.id ?? null);
  }

  set activeId(id: string | null) {
    store.set(ACTIVE_KEY, id ?? '');
  }

  // ---- mutations -----------------------------------------------------------------------------------

  /** Insert or replace a track (by id) and persist. */
  save(t: TrackDef): void {
    prepare(t);
    const i = this.tracks.findIndex((x) => x.id === t.id);
    if (i >= 0) this.tracks[i] = t;
    else this.tracks.push(t);
    this.persist();
  }

  remove(id: string): boolean {
    if (this.isBuiltin(id)) return false;
    const before = this.tracks.length;
    this.tracks = this.tracks.filter((t) => t.id !== id);
    if (this.tracks.length === before) return false;
    clearRecord(id);
    if (store.get(ACTIVE_KEY) === id) this.activeId = (BUILTIN_TRACKS[0]?.id ?? null);
    this.persist();
    return true;
  }

  create(name = 'New track'): TrackDef {
    const t: TrackDef = { id: newId(), name: this.uniqueName(name), gates: [] };
    this.tracks.push(t);
    this.persist();
    return t;
  }

  duplicate(id: string): TrackDef | null {
    const src = this.get(id);
    if (!src) return null;
    const t = cloneTrack(src);
    t.id = newId();
    t.name = this.uniqueName(`${src.name} copy`);
    const i = this.tracks.indexOf(src);
    this.tracks.splice(i + 1, 0, t);
    this.persist();
    return t;
  }

  rename(id: string, name: string): void {
    const t = this.get(id);
    const n = name.trim().slice(0, 48);
    if (!t || !n || n === t.name) return;
    t.name = n;
    this.persist();
  }

  /** Reset a built-in track to its shipped gates. */
  restoreBuiltin(id: string): TrackDef | null {
    const b = BUILTIN_TRACKS.find((x) => x.id === id);
    if (!b) return null;
    const t = prepare(cloneTrack(b));
    const i = this.tracks.findIndex((x) => x.id === id);
    if (i >= 0) this.tracks[i] = t;
    else this.tracks.unshift(t);
    this.persist();
    return t;
  }

  /** Pretty JSON of one track (for the copy/paste exchange box). */
  exportJSON(id: string): string {
    const t = this.get(id);
    if (!t) return '';
    const out = {
      format: 'gardenracer-track',
      version: 1,
      id: t.id,
      name: t.name,
      gates: t.gates.map((g) => {
        const tg = g as TrackGate;
        const ep = (e: TrackGate['a']) => (e.anchor ? { anchor: e.anchor, x: r3(e.x), z: r3(e.z) } : { x: r3(e.x), z: r3(e.z) });
        return { a: ep(g.a), b: ep(g.b), dir: g.dir, ...(tg.autoDir ? { autoDir: true } : {}) };
      }),
    };
    return JSON.stringify(out, null, 1);
  }

  /** Import one track object or an array of them. New ids are assigned on conflict. */
  importJSON(text: string): { tracks: TrackDef[]; error?: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return { tracks: [], error: `Not valid JSON (${(e as Error).message})` };
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const added: TrackDef[] = [];
    for (const it of items) {
      const t = sanitizeTrack(it);
      if (!t) continue;
      // gates were given but none of them was usable: that is not a track, it is garbage
      const rawGates = (it as { gates?: unknown[] }).gates;
      if (t.gates.length === 0 && Array.isArray(rawGates) && rawGates.length > 0) continue;
      if (!t.id || this.get(t.id)) t.id = newId();
      t.name = this.uniqueName(t.name);
      prepare(t);
      this.tracks.push(t);
      added.push(t);
    }
    if (!added.length) return { tracks: [], error: 'No track found in that text (expected {"name", "gates": [...]}).' };
    this.persist();
    return { tracks: added };
  }

  // ---- lap records -----------------------------------------------------------------------------------

  /** Best-lap record for the track's current gates (null if none or the gates changed since). */
  getRecord(t: TrackDef): LapRecord | null {
    return getRecord(t);
  }

  setRecord(t: TrackDef, rec: LapRecord): void {
    setRecord(t, rec);
  }

  clearRecord(id: string): void {
    clearRecord(id);
  }

  // ---- change notification -----------------------------------------------------------------------------

  onChange(fn: TrackListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch (e) {
        console.error('[tracks] listener failed', e);
      }
    }
  }

  private uniqueName(base: string): string {
    const names = new Set(this.tracks.map((t) => t.name));
    if (!names.has(base)) return base;
    for (let i = 2; ; i++) {
      const n = `${base} ${i}`;
      if (!names.has(n)) return n;
    }
  }

  private persist(): void {
    if (!store.set(KEY, JSON.stringify(this.tracks))) console.info('[tracks] could not save tracks (storage unavailable)');
    this.emit();
  }
}

function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function newId(): string {
  return `t-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/** Normalise a track in place: re-resolve anchors from the layout and refresh auto directions. */
function prepare<T extends TrackDef>(t: T): T {
  for (const g of t.gates) {
    resolveEndpoint(g.a);
    resolveEndpoint(g.b);
  }
  refreshAutoDirs(t.gates as TrackGate[]);
  return t;
}
