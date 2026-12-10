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
// * Several tabs share one garden. Every write also stores a small meta record (`stamp`, writer tab) in the same
//   transaction and is announced on a BroadcastChannel. The in-memory garden of a tab is "synced" with one stamp;
//   when another tab has stored a newer garden the tab is stale: it never writes over that garden. A regular save
//   checks the stored stamp inside its write transaction; a stale tab (or a save that lost that race) first merges:
//   it reloads the stored garden but keeps the 32 cm tiles it worked itself since its last sync (TileTracker
//   .changed), then saves the union. A stale tab re-syncs (merge) as soon as it is visible (announcement while
//   visible, or the stored stamp checked when the tab becomes visible again), so an old background tab that is
//   brought back picks up the garden dug in another tab before the player drives on. The synchronous save on a
//   tab switch reads the stamp in its own write transaction too (refused → merge when visible again); only a page
//   that is unloading writes unchecked, and not at all while it knows it is stale.
// * Fails gracefully: without IndexedDB (private mode, file://, quota) everything resolves quietly and the game
//   simply starts with a fresh garden.
import { GARDEN_ID, IS_CUSTOM_GARDEN, LAYOUT_SIGNATURE } from '../world/layout';
import { bus } from '../core/events';
import type { GroundSim } from '../ground/GroundSim';
import { CODEC_VERSION, decodeGround, encodeGround, encodeGroundSync, layoutFingerprint, restorePristineTile } from './groundCodec';

const DB_NAME = 'gardenracer';
const STORE = 'ground';
const CHANNEL = 'gardenracer-ground';

/** longest time (s) between two autosaves while the car is working the ground */
const MAX_ACTIVE_INTERVAL = 10;
/** interval (s) for changes made only by the slow processes (grass recovery, drying) */
const MIN_PASSIVE_INTERVAL = 30;
/** the driver counts as stopped when no wheel touched the ground for this long (s) → save soon */
const SETTLE_TIME = 1.5;
/** minimum time (s) between two saves triggered by stopping / laps */
const MIN_GAP = 6;
/** a visible tab merges another tab's announced save after this delay (ms; saves come in bursts) */
const RESYNC_DELAY = 400;

interface SaveRecord {
  fp: number;
  savedAt: number;
  compressed: boolean;
  data: ArrayBuffer;
  /** identity of this snapshot (also in the meta record); missing in saves of older versions */
  stamp?: string;
}

/** Small record stored next to the garden in the same transaction: who wrote the stored garden, and which one. */
interface SaveMeta {
  stamp: string;
  savedAt: number;
  writer: string;
  /** the garden was restored to pristine (record deleted) */
  cleared?: boolean;
}

interface ChannelMessage {
  key: string;
  stamp: string;
  writer: string;
}

export interface PersistenceStats {
  lastSaveMs: number;
  lastSaveBytes: number;
  lastRawBytes: number;
  lastLoadMs: number;
  saves: number;
  /** saves written synchronously while the page was being hidden / unloaded */
  urgentSaves: number;
  /** merges with a garden saved by another tab */
  merges: number;
  /** writes refused because another tab had stored a newer garden meanwhile (followed by a merge) */
  conflicts: number;
  available: boolean;
}

export class GroundPersistence {
  readonly stats: PersistenceStats = {
    lastSaveMs: 0, lastSaveBytes: 0, lastRawBytes: 0, lastLoadMs: 0, saves: 0, urgentSaves: 0, merges: 0, conflicts: 0,
    available: true,
  };
  /** identity of this page (tab) as a writer */
  readonly tabId: string = makeId();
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
  private readonly metaKey: string;
  /** stamp of the stored garden the in-memory one is based on ('' = nothing stored, or a save of an older version) */
  private syncedStamp = '';
  /** another tab has stored a newer garden: never write over it without merging first */
  private stale = false;
  private stampSeq = 0;
  /** tile flags (TileTracker.changed) taken by saves in flight; given back if the save does not land */
  private readonly inFlight = new Set<Uint8Array>();
  private resyncing: Promise<boolean> | null = null;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private channel: BroadcastChannel | null = null;
  private listening = false;

  constructor(private readonly ground: GroundSim) {
    this.key = `ground-v${CODEC_VERSION}-${ground.nx}x${ground.nz}${IS_CUSTOM_GARDEN ? `-${GARDEN_ID}` : ''}`;
    this.metaKey = `${this.key}-meta`;
  }

  private fingerprint(): number {
    // the sampled ground fingerprint misses small edits (a painted bump between its samples): a custom garden's
    // content signature catches every change of its layout (0 for the authored garden: its saves stay valid)
    if (!this.fp) this.fp = (layoutFingerprint(this.ground) ^ LAYOUT_SIGNATURE) >>> 0;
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

  // ---- IndexedDB primitives ------------------------------------------------------------------------

  /** Stored garden + meta in one read transaction; null when the read failed (not: when nothing is stored). */
  private readStored(db: IDBDatabase, withData: boolean): Promise<{ rec: SaveRecord | null; meta: SaveMeta | null } | null> {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readonly');
        const st = tx.objectStore(STORE);
        const r1 = withData ? st.get(this.key) : null;
        const r2 = st.get(this.metaKey);
        tx.oncomplete = () => {
          const rec = (r1?.result as SaveRecord | undefined) ?? null;
          const meta = (r2.result as SaveMeta | undefined) ?? null;
          resolve({ rec: rec && rec.data instanceof ArrayBuffer ? rec : null, meta: meta && typeof meta.stamp === 'string' ? meta : null });
        };
        tx.onabort = () => resolve(null);
        tx.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Write the garden (`rec`, or delete it when null) and its meta in one transaction. `expect` (unless null): only if
   * the stored garden is still that one (stamp read inside the same transaction, so no other tab can write in
   * between; a garden last written by this tab also passes); resolves 'conflict' otherwise. `commit` asks IndexedDB
   * to commit as soon as the put is issued (page hide). Unchecked, the put is issued synchronously, before this call
   * returns (unload: callbacks may never run).
   */
  private write(
    db: IDBDatabase, rec: SaveRecord | null, meta: SaveMeta, expect: string | null, commit = false,
  ): Promise<'ok' | 'conflict' | 'error'> {
    return new Promise((resolve) => {
      let conflict = false;
      try {
        const tx = db.transaction(STORE, 'readwrite', { durability: 'relaxed' });
        const st = tx.objectStore(STORE);
        const done = () => {
          if (commit && typeof tx.commit === 'function') tx.commit();
        };
        const put = () => {
          if (rec) st.put(rec, this.key);
          else st.delete(this.key);
          st.put(meta, this.metaKey);
          done();
        };
        if (expect !== null) {
          const g = st.get(this.metaKey);
          g.onsuccess = () => {
            const cur = g.result as SaveMeta | undefined;
            if (cur && typeof cur.stamp === 'string' && cur.stamp !== expect && cur.writer !== this.tabId) {
              conflict = true;
              done();
              return;
            }
            put();
          };
        } else put();
        tx.oncomplete = () => resolve(conflict ? 'conflict' : 'ok');
        tx.onabort = () => resolve('error');
        tx.onerror = () => resolve('error');
      } catch {
        resolve('error');
      }
    });
  }

  private newStamp(): string {
    return `${Date.now().toString(36)}.${this.tabId}.${(++this.stampSeq).toString(36)}`;
  }

  /** Move the tiles worked since the last sync into a save's in-flight set (cleared again when it lands). */
  private takeChanged(): Uint8Array {
    const c = this.ground.tiles.changed;
    const f = c.slice();
    c.fill(0);
    this.inFlight.add(f);
    return f;
  }

  /** A save did not land: its tiles are unsaved local work again. */
  private giveBack(f: Uint8Array): void {
    if (!this.inFlight.delete(f)) return;
    const c = this.ground.tiles.changed;
    for (let t = 0; t < f.length; t++) if (f[t]) c[t] = 1;
  }

  private announce(stamp: string): void {
    try {
      if (!this.channel && typeof BroadcastChannel !== 'undefined') this.channel = new BroadcastChannel(CHANNEL);
      const m: ChannelMessage = { key: this.key, stamp, writer: this.tabId };
      this.channel?.postMessage(m);
    } catch {
      /* ignore */
    }
  }

  // ---- load / save -------------------------------------------------------------------------------------

  /** Restore saved state into the GroundSim. Resolves true if something was loaded. */
  async load(): Promise<boolean> {
    const t0 = performance.now();
    const db = await this.openDb();
    if (!db) return false;
    const stored = await this.readStored(db, true);
    if (!stored) return false;
    const { rec, meta } = stored;
    this.syncedStamp = meta?.stamp ?? rec?.stamp ?? '';
    this.stale = false;
    if (!rec) return false;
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
   * IndexedDB synchronously, before this call returns (if the database is open and no other tab stored a newer
   * garden). A regular save already running is returned instead of starting a second one.
   */
  save(urgent = false): Promise<void> {
    return this.saveNow(urgent, false);
  }

  /** `unload`: the page is going away (pagehide) — the write is issued unchecked (no callback may ever run). */
  private saveNow(urgent: boolean, unload: boolean): Promise<void> {
    if (urgent) {
      const p = this.stale ? null : this.saveSync(!unload);
      if (p) return p;
      // database not open yet, or another tab saved meanwhile (merge first): best effort, unsliced
      this.urgent = true;
    }
    if (this.saving) return this.saving;
    const isUrgent = () => this.urgent;
    this.lastSaveAt = performance.now();
    this.drivenSinceSave = false;
    this.saving = (async () => {
      try {
        const db = await this.openDb();
        if (!db) return;
        // a write refused because another tab stored a newer garden meanwhile is merged and tried again
        for (let attempt = 0; attempt < 3; attempt++) {
          if (this.stale && !(await this.resync())) return;
          const t0 = performance.now();
          const gen = this.generation;
          const version = this.ground.version;
          const seq = ++this.snapSeq;
          const flags = this.takeChanged();
          const raw = await encodeGround(this.ground, this.fingerprint(), isUrgent, () => gen !== this.generation);
          const packed = raw && gen === this.generation ? await gzip(raw, isUrgent) : null;
          // superseded by a newer (synchronous) snapshot, a merge, or the garden was cleared meanwhile
          if (!raw || gen !== this.generation || seq < this.writtenSeq) {
            this.giveBack(flags);
            return;
          }
          const stamp = this.newStamp();
          const savedAt = Date.now();
          const rec: SaveRecord = {
            fp: this.fingerprint(), savedAt, compressed: packed !== null, data: packed ?? raw.buffer, stamp,
          };
          const res = await this.write(db, rec, { stamp, savedAt, writer: this.tabId }, this.syncedStamp);
          if (res !== 'ok') {
            this.giveBack(flags);
            if (res === 'error') return;
            this.stats.conflicts++;
            this.stale = true;
            continue;
          }
          this.inFlight.delete(flags);
          if (seq > this.writtenSeq) {
            this.writtenSeq = seq;
            this.syncedStamp = stamp;
            this.savedVersion = version;
          }
          const st = this.stats;
          st.saves++;
          st.lastSaveMs = performance.now() - t0;
          st.lastRawBytes = raw.byteLength;
          st.lastSaveBytes = rec.data.byteLength;
          this.announce(stamp);
          return;
        }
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
   * Synchronous snapshot + write (page hide / unload). Returns null when the database is not open yet. The returned
   * promise resolves when IndexedDB confirmed the write (the page may be gone by then — the data was handed over).
   * `checked`: the stored stamp is compared inside the write transaction (tab switch: the page lives on, so the put
   * can follow the read); on a conflict nothing is written and the tab merges when it is visible again. Unchecked
   * (unload) the put is issued right away.
   */
  private saveSync(checked: boolean): Promise<void> | null {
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
    const flags = this.takeChanged();
    const stamp = this.newStamp();
    const savedAt = Date.now();
    const rec: SaveRecord = { fp: this.fingerprint(), savedAt, compressed: false, data: raw.buffer, stamp };
    const prevStamp = this.syncedStamp;
    this.writtenSeq = seq; // a sliced save still running will drop its older snapshot
    this.savedVersion = version;
    this.syncedStamp = stamp;
    this.lastSaveAt = performance.now();
    this.drivenSinceSave = false;
    return this.write(db, rec, { stamp, savedAt, writer: this.tabId }, checked ? prevStamp : null, true).then((ok) => {
      if (ok !== 'ok') {
        // not written: let the next autosave retry (after merging, if another tab saved meanwhile)
        this.giveBack(flags);
        if (this.syncedStamp === stamp) this.syncedStamp = prevStamp;
        if (gen === this.generation && this.savedVersion === version) this.savedVersion = -1;
        if (ok === 'conflict') {
          this.stats.conflicts++;
          this.stale = true;
        }
        return;
      }
      this.inFlight.delete(flags);
      const st = this.stats;
      st.saves++;
      st.urgentSaves++;
      st.lastSaveMs = performance.now() - t0;
      st.lastRawBytes = raw.byteLength;
      st.lastSaveBytes = raw.byteLength;
      this.announce(stamp);
    });
  }

  /** Delete the saved garden (and cancel a save in progress). Other tabs pick the pristine garden up. */
  async clear(): Promise<void> {
    this.generation++;
    this.savedVersion = this.ground.version;
    this.drivenSinceSave = false;
    this.ground.tiles.changed.fill(0);
    this.inFlight.clear();
    const stamp = this.newStamp();
    this.syncedStamp = stamp;
    this.stale = false;
    const db = await this.openDb();
    if (!db) return;
    const ok = await this.write(db, null, { stamp, savedAt: Date.now(), writer: this.tabId, cleared: true }, null);
    if (ok === 'ok') this.announce(stamp);
  }

  /**
   * Merge with the garden another tab stored: reload it, but keep the tiles this tab worked since its last sync
   * (they stay flagged as unsaved, so the next autosave writes the union). Resolves false if the stored garden could
   * not be read. Emits `groundReset` (renderers / particles / water refresh) and a toast when something changed.
   */
  resync(): Promise<boolean> {
    if (this.resyncing) return this.resyncing;
    this.resyncing = (async () => {
      const db = await this.openDb();
      if (!db) return false;
      const stored = await this.readStored(db, true);
      if (!stored) return false;
      const { rec, meta } = stored;
      const stamp = meta?.stamp ?? rec?.stamp ?? '';
      if (stamp === this.syncedStamp || meta?.writer === this.tabId) {
        this.stale = false;
        return true;
      }
      let raw: ArrayBuffer | null = null;
      try {
        if (rec) raw = rec.compressed ? await gunzip(rec.data) : rec.data;
      } catch {
        raw = null;
      }
      if (rec && !raw) return false;
      // ---- synchronous from here (the game may have run during the awaits) ----
      const g = this.ground;
      const T = g.tiles;
      this.generation++; // a sliced save in flight holds a pre-merge snapshot: drop it (its tiles come back below)
      for (const f of this.inFlight) for (let t = 0; t < f.length; t++) if (f[t]) T.changed[t] = 1;
      this.inFlight.clear();
      const keep = T.changed.slice();
      // tiles this tab has worn but not worked since the last sync: back to pristine, then the stored garden
      for (let t = 0; t < T.count; t++) if (T.touched[t] && !keep[t]) restorePristineTile(g, t);
      const tiles = raw ? decodeGround(g, raw, this.fingerprint(), keep) : null;
      const union = keep.slice();
      let kept = 0;
      for (let t = 0; t < union.length; t++) kept += union[t];
      if (tiles) for (let q = 0; q < tiles.length; q++) union[tiles[q]] = 1;
      const list: number[] = [];
      for (let t = 0; t < union.length; t++) if (union[t]) list.push(t);
      g.afterExternalLoad(list);
      T.changed.set(keep);
      this.syncedStamp = stamp;
      this.stale = false;
      this.savedVersion = kept > 0 ? -1 : g.version;
      this.stats.merges++;
      bus.emit('groundReset', {});
      bus.emit('notify', { text: 'Garden updated from another tab', kind: 'info' });
      return true;
    })().finally(() => {
      this.resyncing = null;
    });
    return this.resyncing;
  }

  /** Compare the stored stamp with ours (cheap: meta record only); merge when another tab saved meanwhile. */
  private async checkStored(): Promise<void> {
    const db = await this.openDb();
    if (!db || this.resyncing) return;
    const stored = await this.readStored(db, false);
    const meta = stored?.meta;
    if (!meta || meta.stamp === this.syncedStamp || meta.writer === this.tabId) return;
    this.stale = true;
    await this.resync();
  }

  private scheduleResync(): void {
    if (this.resyncTimer !== null) return;
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      if (this.stale) void this.resync();
    }, RESYNC_DELAY);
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
    if (this.ground.version === this.savedVersion || this.saving || this.resyncing) return;
    const sinceSave = now - this.lastSaveAt;
    if (this.drivenSinceSave) {
      if (sinceSave >= this.activeIntervalMs) this.maybeSave(false);
      else if (now - this.lastDriveAt >= SETTLE_TIME * 1000 && sinceSave >= MIN_GAP * 1000) this.maybeSave(false);
    } else if (sinceSave >= this.passiveIntervalMs) this.maybeSave(false);
  };

  private readonly onVisibility = (): void => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') this.maybeSave(true);
    else if (this.stale) void this.resync();
    else void this.checkStored();
  };

  private readonly onPageHide = (): void => {
    if (this.ground.version !== this.savedVersion) void this.saveNow(true, true);
  };

  /** Another tab announced a save: our garden is out of date (merged right away while this tab is visible). */
  private readonly onMessage = (e: MessageEvent): void => {
    const m = e.data as ChannelMessage | null;
    if (!m || m.key !== this.key || m.writer === this.tabId || m.stamp === this.syncedStamp) return;
    this.stale = true;
    if (typeof document === 'undefined' || document.visibilityState === 'visible') this.scheduleResync();
  };

  /** Autosave (see the header: while driving every ≤ min(intervalS, 10) s, after laps and when the driving stops;
   *  slow-process-only changes every max(intervalS, 30) s) + synchronous save on page hide + cross-tab sync. */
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
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageHide);
      window.addEventListener('focus', this.onVisibility);
    }
    try {
      if (!this.channel && typeof BroadcastChannel !== 'undefined') this.channel = new BroadcastChannel(CHANNEL);
      if (this.channel && !this.listening) {
        this.channel.addEventListener('message', this.onMessage);
        this.listening = true;
      }
    } catch {
      /* no cross-tab announcements: the stamp check on save / when visible still protects the garden */
    }
  }

  /** Stop the periodic autosave and the save-on-hide / cross-tab listeners. */
  stopAutoSave(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.offLap) this.offLap();
    this.offLap = null;
    if (this.resyncTimer !== null) clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('focus', this.onVisibility);
    }
    if (this.channel && this.listening) this.channel.removeEventListener('message', this.onMessage);
    this.listening = false;
  }
}

function makeId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID().slice(0, 13);
  } catch {
    /* ignore */
  }
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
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
