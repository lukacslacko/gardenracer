// Saves / restores the garden's wear (GroundSim persistent fields) in IndexedDB. Owner: ground-sim.
//
// * Only touched tiles are stored, quantized to Int16 deltas vs the pristine garden, Sub-filtered and gzipped
//   (CompressionStream) — see groundCodec.ts.
// * Versioned key ("ground-v<codec>-<nx>x<nz>") + a fingerprint of the pristine layout: a save from a different
//   garden layout is ignored instead of being applied to the wrong terrain.
// * Asynchronous and sliced: encoding yields every ~3 ms so a save never blocks a frame noticeably; when the
//   page is being hidden it runs without yielding (no frames are rendered then).
// * Autosave every ~20 s (only when the ground changed) and on pagehide / visibilitychange → hidden.
// * Fails gracefully: without IndexedDB (private mode, file://, quota) everything resolves quietly and the game
//   simply starts with a fresh garden.
import type { GroundSim } from '../ground/GroundSim';
import { CODEC_VERSION, decodeGround, encodeGround, layoutFingerprint } from './groundCodec';

const DB_NAME = 'gardenracer';
const STORE = 'ground';

interface SaveRecord {
  fp: number;
  savedAt: number;
  compressed: boolean;
  data: ArrayBuffer;
}

export interface PersistenceStats {
  lastSaveMs: number;
  lastSaveBytes: number;
  lastRawBytes: number;
  lastLoadMs: number;
  saves: number;
  available: boolean;
}

export class GroundPersistence {
  readonly stats: PersistenceStats = { lastSaveMs: 0, lastSaveBytes: 0, lastRawBytes: 0, lastLoadMs: 0, saves: 0, available: true };
  private db: Promise<IDBDatabase | null> | null = null;
  private fp = 0;
  private generation = 0;
  private saving: Promise<void> | null = null;
  /** the running save should stop yielding (page hidden) */
  private urgent = false;
  private savedVersion = -1;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly key: string;

  constructor(private readonly ground: GroundSim) {
    this.key = `ground-v${CODEC_VERSION}-${ground.nx}x${ground.nz}`;
  }

  private fingerprint(): number {
    if (!this.fp) this.fp = layoutFingerprint(this.ground);
    return this.fp;
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.db) return this.db;
    this.db = new Promise<IDBDatabase | null>((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') {
          resolve(null);
          return;
        }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }).then((db) => {
      if (!db) {
        this.stats.available = false;
        console.info('[persist] IndexedDB unavailable — the garden will not be saved');
      }
      return db;
    });
    return this.db;
  }

  private request<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve) => {
      try {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
        tx.onabort = () => resolve(undefined);
      } catch {
        resolve(undefined);
      }
    });
  }

  /** Restore saved state into the GroundSim. Resolves true if something was loaded. */
  async load(): Promise<boolean> {
    const t0 = performance.now();
    const db = await this.openDb();
    if (!db) return false;
    const rec = (await this.request<SaveRecord>(db, 'readonly', (s) => s.get(this.key) as IDBRequest<SaveRecord>)) ?? null;
    if (!rec || !(rec.data instanceof ArrayBuffer)) return false;
    try {
      const raw = rec.compressed ? await gunzip(rec.data) : rec.data;
      if (!raw) return false;
      const tiles = decodeGround(this.ground, raw, this.fingerprint());
      if (!tiles) {
        console.info('[persist] saved garden does not match this layout — starting fresh');
        return false;
      }
      this.ground.afterExternalLoad(tiles);
      this.savedVersion = this.ground.version;
      this.stats.lastLoadMs = performance.now() - t0;
      return true;
    } catch (e) {
      console.info('[persist] could not restore the saved garden', e);
      this.ground.reset();
      return false;
    }
  }

  /**
   * Save now. `urgent` = do not yield between work slices (page being hidden: timers are throttled there). If a
   * save is already running it is returned instead — switched to urgent mode when this call is urgent.
   */
  save(urgent = false): Promise<void> {
    if (urgent) this.urgent = true;
    if (this.saving) return this.saving;
    const gen = this.generation;
    const version = this.ground.version;
    const isUrgent = () => this.urgent;
    this.saving = (async () => {
      const t0 = performance.now();
      try {
        const db = await this.openDb();
        if (!db || gen !== this.generation) return;
        const raw = await encodeGround(this.ground, this.fingerprint(), isUrgent, () => gen !== this.generation);
        if (!raw || gen !== this.generation) return;
        const packed = await gzip(raw, isUrgent);
        if (gen !== this.generation) return;
        const rec: SaveRecord = {
          fp: this.fingerprint(), savedAt: Date.now(), compressed: packed !== null,
          data: packed ?? raw.buffer,
        };
        await this.request(db, 'readwrite', (s) => s.put(rec, this.key));
        this.savedVersion = version;
        const st = this.stats;
        st.saves++;
        st.lastSaveMs = performance.now() - t0;
        st.lastRawBytes = raw.byteLength;
        st.lastSaveBytes = rec.data.byteLength;
      } catch (e) {
        console.info('[persist] save failed', e);
      }
    })().finally(() => {
      this.saving = null;
      this.urgent = false;
    });
    return this.saving;
  }

  /** Delete the saved garden (and cancel a save in progress). */
  async clear(): Promise<void> {
    this.generation++;
    this.savedVersion = this.ground.version;
    const db = await this.openDb();
    if (!db) return;
    await this.request(db, 'readwrite', (s) => s.delete(this.key));
  }

  private maybeSave(urgent: boolean): void {
    if (this.ground.version !== this.savedVersion) void this.save(urgent);
  }

  private readonly onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') this.maybeSave(true);
  };

  private readonly onPageHide = (): void => this.maybeSave(true);

  /** Periodic autosave + save on page hide. */
  startAutoSave(intervalS = 20): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.maybeSave(false), Math.max(2, intervalS) * 1000);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
  }

  /** Stop the periodic autosave and the save-on-hide listeners. */
  stopAutoSave(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
  }
}

/** gzip via CompressionStream, fed in chunks with yields so a large buffer never blocks a frame for long. */
async function gzip(data: Uint8Array<ArrayBuffer>, isUrgent: () => boolean): Promise<ArrayBuffer | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const result = new Response(cs.readable).arrayBuffer();
    result.catch(() => undefined); // a failed write rejects this too; handled via the outer try
    const CHUNK = 1 << 18;
    for (let off = 0; off < data.byteLength; off += CHUNK) {
      await writer.write(data.subarray(off, Math.min(data.byteLength, off + CHUNK)));
      if (!isUrgent()) await new Promise((r) => setTimeout(r, 0));
    }
    await writer.close();
    return await result;
  } catch {
    return null;
  }
}

async function gunzip(data: ArrayBuffer): Promise<ArrayBuffer | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}
