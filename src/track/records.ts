// Per-track lap records (best lap, splits, compact ghost) in localStorage. Shared by TrackStore and LapTimer.
import type { TrackDef } from '../core/types';
import { trackSignature } from './trackGeom';

const RECORD_PREFIX = 'gardenracer.trackRecord.v1.';

/** Best-lap ghost: uniformly sampled poses, Int16-quantised (pos in mm, quaternion * 32767), base64. */
export interface GhostData {
  /** samples per second */
  hz: number;
  /** sample count */
  n: number;
  /** base64 of Int16Array(n * 7): x, y, z (mm), qx, qy, qz, qw (* 32767) */
  data: string;
}

export interface LapRecord {
  /** trackSignature() of the gates the record was set on */
  sig: string;
  bestLap: number;
  bestSplits: number[];
  /** epoch ms */
  date: number;
  ghost?: GhostData;
}

const cache = new Map<string, LapRecord | null>();
const listeners = new Set<() => void>();

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function lsSet(key: string, v: string): boolean {
  try {
    localStorage.setItem(key, v);
    return true;
  } catch {
    return false;
  }
}

/** Best-lap record for the track's current gates (null if none, or the gates changed since it was set). */
export function getRecord(t: TrackDef): LapRecord | null {
  let rec = cache.get(t.id);
  if (rec === undefined) {
    rec = null;
    const raw = lsGet(RECORD_PREFIX + t.id);
    if (raw) {
      try {
        const r = JSON.parse(raw) as LapRecord;
        if (r && typeof r.bestLap === 'number' && Number.isFinite(r.bestLap) && typeof r.sig === 'string') rec = r;
      } catch {
        rec = null;
      }
    }
    cache.set(t.id, rec);
  }
  if (rec && rec.sig !== trackSignature(t)) return null;
  return rec;
}

/** Store a record for the track's current gates (rec.sig is filled in here). */
export function setRecord(t: TrackDef, rec: LapRecord): void {
  rec.sig = trackSignature(t);
  if (!rec.ghost) delete rec.ghost;
  cache.set(t.id, rec);
  if (!lsSet(RECORD_PREFIX + t.id, JSON.stringify(rec)) && rec.ghost) {
    // storage full: keep the time, drop the ghost
    const lite: LapRecord = { ...rec };
    delete lite.ghost;
    lsSet(RECORD_PREFIX + t.id, JSON.stringify(lite));
  }
  notify();
}

export function clearRecord(id: string): void {
  cache.set(id, null);
  try {
    localStorage.removeItem(RECORD_PREFIX + id);
  } catch {
    /* ignore */
  }
  notify();
}

/** Subscribe to record changes (new best lap, cleared). */
export function onRecordsChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch (e) {
      console.error('[tracks] record listener failed', e);
    }
  }
}

// ---- ghost encoding ----------------------------------------------------------------------------------

export function encodeGhost(samples: Float32Array, n: number, hz: number): GhostData {
  const q = new Int16Array(n * 7);
  for (let i = 0; i < n; i++) {
    const s = i * 7;
    q[s] = clampI16(samples[s] * 1000);
    q[s + 1] = clampI16(samples[s + 1] * 1000);
    q[s + 2] = clampI16(samples[s + 2] * 1000);
    for (let k = 3; k < 7; k++) q[s + k] = clampI16(samples[s + k] * 32767);
  }
  const bytes = new Uint8Array(q.buffer);
  let bin = '';
  const CH = 0x2000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  return { hz, n, data: btoa(bin) };
}

/** Decode into `out` (grown if needed); returns the buffer holding n*7 floats, or null if corrupt. */
export function decodeGhost(g: GhostData): Float32Array | null {
  try {
    if (!(g.n > 0) || !(g.hz > 0)) return null;
    const bin = atob(g.data);
    if (bin.length !== g.n * 14) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const q = new Int16Array(bytes.buffer);
    const out = new Float32Array(g.n * 7);
    for (let i = 0; i < g.n; i++) {
      const s = i * 7;
      out[s] = q[s] / 1000;
      out[s + 1] = q[s + 1] / 1000;
      out[s + 2] = q[s + 2] / 1000;
      for (let k = 3; k < 7; k++) out[s + k] = q[s + k] / 32767;
    }
    return out;
  } catch {
    return null;
  }
}

function clampI16(v: number): number {
  const r = Math.round(v);
  return r < -32767 ? -32767 : r > 32767 ? 32767 : r;
}
