// Saves / restores the garden's wear (GroundSim persistent fields) in IndexedDB. Owner: ground-sim.
//
// * Only touched tiles are stored, quantized to Int16 deltas vs the pristine garden, Sub-filtered and gzipped
//   (CompressionStream) — see groundCodec.ts.
// * Versioned key ("ground-v<codec>-<nx>x<nz>") + a fingerprint of the pristine layout: a save from a different
//   garden layout is ignored instead of being applied to the wrong terrain.
// * Regular saves are asynchronous and sliced: encoding yields every ~3 ms and gzip is fed in chunks, so a save
//   never blocks a frame noticeably.
// * Saves when the page is being hidden / unloaded (visibilitychange → hidden, pagehide) are SYNCHRONOUS: the
//   garden is encoded in one go and the uncompressed record is handed to IndexedDB (transaction created and
//   committed) before the event handler returns — an async chain would only open its transaction after the page
//   is gone. A running sliced save is superseded (its older snapshot is dropped, never written over the newer one).
// * Autosave while driving: at most every min(intervalS, 10) s, after completed laps (≥ 6 s apart) and ~1.5 s after
//   the wheels stop working the ground (car stopped, game paused, menu or map open). Changes made only by the slow
//   processes (grass standing back up, tracks drying) are saved at the regular `intervalS` (≥ 30 s).
// * Fails gracefully: without IndexedDB (private mode, file://, quota) everything resolves quietly and the game
//   simply starts with a fresh garden.
import { bus } from '../core/events';
import type { GroundSim } from '../ground/GroundSim';
import { CODEC_VERSION, decodeGround, encodeGround, encodeGroundSync, layoutFingerprint } from './groundCodec';

const DB_NAME = 'gardenracer';
const STORE = 'ground';

/** longest time (s) between two autosaves while the car is working the ground */
const MAX_ACTIVE_INTERVAL = 10;
/** interval (s) for changes made only by the slow processes (grass recovery, drying) */
const MIN_PASSIVE_INTERVAL = 30;
/** the driver counts as stopped when no wheel touched the ground for this long (s) → save soon */
const SETTLE_TIME = 1.5;
/** minimum time (s) between two saves triggered by stopping / laps */
const MIN_GAP = 6;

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
  /** saves written synchronously while the page was being hidden / unloaded */
  urgentSaves: number;
  available: boolean;
}

export class GroundPersistence {
  readonly stats: PersistenceStats = {
    lastSaveMs: 0, lastSaveBytes: 0, lastRawBytes: 0, lastLoadMs: 0, saves: 0, urgentSaves: 0, available: true,
  };
  private db: Promise<IDBDatabase | null> | null = null;
  /** the opened database (null until the open request resolved) — needed for synchronous saves */
  private dbHandle: IDBDatabase | null = null;
  private fp = 0;
  private generation = 0;
  private saving: Promise<void> | null = null;
  /** the running save should stop yielding (page hidden) */
  private urgent = false;
  private savedVersion = -1;
  /** snapshot sequence numbers: a save only writes if no newer snapshot was written meanwhile */
  private snapSeq = 0;
  private writtenSeq = 0;
  /** performance.now() of the last save start / of the last observed wheel work on the ground */
  private lastSaveAt = 0;
  private lastDriveAt = 0;
  /** last seen GroundSim.stats.applyWheelCalls; the car worked the ground since the last save started */
  private seenWheelCalls = -1;
  private drivenSinceSave = false;
  private activeIntervalMs = MAX_ACTIVE_INTERVAL * 1000;
  private passiveIntervalMs = MIN_PASSIVE_INTERVAL * 1000;
  private timer: ReturnType<typeof setInterval> | null = null;
  private offLap: (() => void) | null = null;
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
      this.dbHandle = db;
      return db;
    });
    return this.db;
  }

  /**
   * One request in its own transaction. The transaction is created synchronously (inside the Promise executor),
   * so a caller running in a pagehide handler gets it registered before the page goes away. `commit` asks
   * IndexedDB to commit right after the request instead of waiting for the transaction to go idle.
   */
  private request<T>(
    db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>, commit = false,
  ): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve) => {
      try {
        const tx = db.transaction(STORE, mode, mode === 'readwrite' ? { durability: 'relaxed' } : undefined);
        const req = fn(tx.objectStore(STORE));
        let result: T | undefined;
        req.onsuccess = () => {
          result = req.result;
          if (mode === 'readonly') resolve(result);
        };
        req.onerror = () => resolve(undefined);
        tx.oncomplete = () => resolve(result ?? (true as unknown as T));
        tx.onabort = () => resolve(undefined);
        tx.onerror = () => resolve(undefined);
        if (commit && typeof tx.commit === 'function') tx.commit();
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
   * Save now. `urgent` = the page is being hidden / unloaded: encode and hand the (uncompressed) record to
   * IndexedDB synchronously, before this call returns (if the database is open). A regular save already running
   * is returned instead of starting a second one.
   */
  save(urgent = false): Promise<void> {
    if (urgent) {
      const p = this.saveSync();
      if (p) return p;
      // database not open yet: best effort with the async path, unsliced
      this.urgent = true;
    }
    if (this.saving) return this.saving;
    const gen = this.generation;
    const version = this.ground.version;
    const seq = ++this.snapSeq;
    const isUrgent = () => this.urgent;
    this.lastSaveAt = performance.now();
    this.drivenSinceSave = false;
    this.saving = (async () => {
      const t0 = performance.now();
      try {
        const db = await this.openDb();
        if (!db || gen !== this.generation) return;
        const raw = await encodeGround(this.ground, this.fingerprint(), isUrgent, () => gen !== this.generation);
        if (!raw || gen !== this.generation) return;
        const packed = await gzip(raw, isUrgent);
        // superseded by a newer (synchronous) snapshot, or the garden was cleared meanwhile
        if (gen !== this.generation || seq < this.writtenSeq) return;
        const rec: SaveRecord = {
          fp: this.fingerprint(), savedAt: Date.now(), compressed: packed !== null,
          data: packed ?? raw.buffer,
        };
        this.writtenSeq = seq;
        const ok = await this.request(db, 'readwrite', (s) => s.put(rec, this.key));
        if (ok === undefined) return;
        if (seq === this.writtenSeq) this.savedVersion = version;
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

  /**
   * Synchronous snapshot + put (page hide / unload). Returns null when the database is not open yet. The returned
   * promise resolves when IndexedDB confirmed the write (the page may be gone by then — the data was handed over).
   */
  private saveSync(): Promise<void> | null {
    const db = this.dbHandle;
    if (!db) return null;
    const t0 = performance.now();
    const gen = this.generation;
    const version = this.ground.version;
    const seq = ++this.snapSeq;
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = encodeGroundSync(this.ground, this.fingerprint());
    } catch (e) {
      console.info('[persist] save failed', e);
      return Promise.resolve();
    }
    const rec: SaveRecord = { fp: this.fingerprint(), savedAt: Date.now(), compressed: false, data: raw.buffer };
    this.writtenSeq = seq; // a sliced save still running will drop its older snapshot
    this.savedVersion = version;
    this.lastSaveAt = performance.now();
    this.drivenSinceSave = false;
    return this.request(db, 'readwrite', (s) => s.put(rec, this.key), true).then((ok) => {
      if (ok === undefined) {
        // not written: let the next autosave retry
        if (gen === this.generation && this.savedVersion === version) this.savedVersion = -1;
        return;
      }
      const st = this.stats;
      st.saves++;
      st.urgentSaves++;
      st.lastSaveMs = performance.now() - t0;
      st.lastRawBytes = raw.byteLength;
      st.lastSaveBytes = raw.byteLength;
    });
  }

  /** Delete the saved garden (and cancel a save in progress). */
  async clear(): Promise<void> {
    this.generation++;
    this.savedVersion = this.ground.version;
    this.drivenSinceSave = false;
    const db = await this.openDb();
    if (!db) return;
    await this.request(db, 'readwrite', (s) => s.delete(this.key));
  }

  private maybeSave(urgent: boolean): void {
    if (this.ground.version !== this.savedVersion) void this.save(urgent);
  }

  /** Once per second: save while driving (≤ every active interval), soon after the driving stops, and rarely for
   *  slow-process-only changes. */
  private readonly onTimer = (): void => {
    const now = performance.now();
    const wc = this.ground.stats.applyWheelCalls;
    if (wc !== this.seenWheelCalls) {
      this.seenWheelCalls = wc;
      this.lastDriveAt = now;
      this.drivenSinceSave = true;
    }
    if (this.ground.version === this.savedVersion || this.saving) return;
    const sinceSave = now - this.lastSaveAt;
    if (this.drivenSinceSave) {
      if (sinceSave >= this.activeIntervalMs) this.maybeSave(false);
      else if (now - this.lastDriveAt >= SETTLE_TIME * 1000 && sinceSave >= MIN_GAP * 1000) this.maybeSave(false);
    } else if (sinceSave >= this.passiveIntervalMs) this.maybeSave(false);
  };

  private readonly onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') this.maybeSave(true);
  };

  private readonly onPageHide = (): void => this.maybeSave(true);

  /** Autosave (see the header: while driving every ≤ min(intervalS, 10) s, after laps and when the driving stops;
   *  slow-process-only changes every max(intervalS, 30) s) + synchronous save on page hide. */
  startAutoSave(intervalS = 20): void {
    if (this.timer !== null) return;
    this.activeIntervalMs = Math.max(2, Math.min(intervalS, MAX_ACTIVE_INTERVAL)) * 1000;
    this.passiveIntervalMs = Math.max(intervalS, MIN_PASSIVE_INTERVAL) * 1000;
    this.lastSaveAt = performance.now();
    this.lastDriveAt = this.lastSaveAt;
    this.seenWheelCalls = this.ground.stats.applyWheelCalls;
    this.drivenSinceSave = false;
    // open the database now so a page-hide save can run synchronously
    void this.openDb();
    this.timer = setInterval(this.onTimer, 1000);
    this.offLap = bus.on('lap', (e) => {
      if (e.type === 'lap' && !this.saving && performance.now() - this.lastSaveAt >= MIN_GAP * 1000) this.maybeSave(false);
    });
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
  }

  /** Stop the periodic autosave and the save-on-hide listeners. */
  stopAutoSave(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.offLap) this.offLap();
    this.offLap = null;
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
