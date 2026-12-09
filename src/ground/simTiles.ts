// Tile bookkeeping for the ground sim: dirty regions (GPU upload), touched tiles (persistence), and the two
// work queues of the slow processes (slope relaxation; grass recovery / drying). Owner: ground-sim.
//
// One granularity for everything: 16 x 16 cells (32 cm). 88 x 63 tiles on the 1400 x 1000 grid.
import type { DirtyRect } from '../core/types';

export const TILE_SHIFT = 4;
export const TILE = 1 << TILE_SHIFT;

/** Ring-buffer queue of tile indices with membership flags (each tile at most once). */
export class TileQueue {
  readonly member: Uint8Array;
  private readonly q: Int32Array;
  private head = 0;
  length = 0;

  constructor(capacity: number) {
    this.member = new Uint8Array(capacity);
    this.q = new Int32Array(capacity);
  }

  push(t: number): void {
    if (this.member[t]) return;
    this.member[t] = 1;
    const cap = this.q.length;
    this.q[(this.head + this.length) % cap] = t;
    this.length++;
  }

  /** Remove and return the front tile (caller guarantees length > 0). */
  pop(): number {
    const t = this.q[this.head];
    this.head = (this.head + 1) % this.q.length;
    this.length--;
    this.member[t] = 0;
    return t;
  }

  peek(): number {
    return this.q[this.head];
  }

  clear(): void {
    this.member.fill(0);
    this.head = 0;
    this.length = 0;
  }
}

export class TileTracker {
  readonly tx: number;
  readonly tz: number;
  readonly count: number;
  /** 1 = tile differs (or may differ) from the pristine garden; used by persistence */
  readonly touched: Uint8Array;
  /**
   * 1 = tile was worked (wheels, deposits, relaxation — every `touch` mark) since persistence last synced with the
   * stored garden. Persistence clears it after a save and uses it to merge with a garden saved by another tab.
   */
  readonly changed: Uint8Array;
  /** 1 = tile changed since the last takeDirtyRects() */
  readonly dirty: Uint8Array;
  /** relaxation keeps running on a tile at least until this sim time */
  readonly relaxUntil: Float32Array;
  readonly relax: TileQueue;
  /** relaxation height moved since the tile was last flagged dirty (tiny moves are batched) */
  readonly relaxPending: Float32Array;
  /** sim time of the last slow-process update of a tile */
  readonly slowLast: Float32Array;
  readonly slow: TileQueue;
  /** tiles of interest (e.g. the puddle's surroundings); `watchHit` is set when any of them is marked dirty */
  readonly watch: Uint8Array;
  watchHit = false;
  private anyDirty = false;
  private readonly openA: DirtyRect[] = [];
  private readonly openB: DirtyRect[] = [];

  constructor(readonly nx: number, readonly nz: number) {
    this.tx = Math.ceil(nx / TILE);
    this.tz = Math.ceil(nz / TILE);
    this.count = this.tx * this.tz;
    this.touched = new Uint8Array(this.count);
    this.changed = new Uint8Array(this.count);
    this.dirty = new Uint8Array(this.count);
    this.relaxUntil = new Float32Array(this.count);
    this.relax = new TileQueue(this.count);
    this.relaxPending = new Float32Array(this.count);
    this.slowLast = new Float32Array(this.count);
    this.slow = new TileQueue(this.count);
    this.watch = new Uint8Array(this.count);
  }

  /** Watch the tiles overlapping the cell rect [i0,i1) x [j0,j1) (see `watchHit`). */
  addWatch(i0: number, j0: number, i1: number, j1: number): void {
    i0 = Math.max(0, i0);
    j0 = Math.max(0, j0);
    i1 = Math.min(this.nx, i1);
    j1 = Math.min(this.nz, j1);
    if (!(i1 > i0 && j1 > j0)) return;
    for (let u = j0 >> TILE_SHIFT; u <= (j1 - 1) >> TILE_SHIFT; u++) {
      for (let t = i0 >> TILE_SHIFT; t <= (i1 - 1) >> TILE_SHIFT; t++) this.watch[u * this.tx + t] = 1;
    }
  }

  reset(): void {
    this.touched.fill(0);
    this.changed.fill(0);
    this.relaxUntil.fill(0);
    this.relax.clear();
    this.relaxPending.fill(0);
    this.slowLast.fill(0);
    this.slow.clear();
  }

  /** Mark the cell rect [i0,i1) x [j0,j1) dirty (and optionally touched). Coordinates are clamped. */
  mark(i0: number, j0: number, i1: number, j1: number, touch: boolean): void {
    if (i0 < 0) i0 = 0;
    if (j0 < 0) j0 = 0;
    if (i1 > this.nx) i1 = this.nx;
    if (j1 > this.nz) j1 = this.nz;
    if (!(i1 > i0 && j1 > j0)) return;
    const ta = i0 >> TILE_SHIFT;
    const tb = (i1 - 1) >> TILE_SHIFT;
    const ua = j0 >> TILE_SHIFT;
    const ub = (j1 - 1) >> TILE_SHIFT;
    const tx = this.tx;
    for (let u = ua; u <= ub; u++) {
      const row = u * tx;
      for (let t = ta; t <= tb; t++) {
        this.dirty[row + t] = 1;
        if (touch) this.touched[row + t] = this.changed[row + t] = 1;
        if (this.watch[row + t]) this.watchHit = true;
      }
    }
    this.anyDirty = true;
  }

  markTile(t: number, touch: boolean): void {
    this.dirty[t] = 1;
    if (touch) this.touched[t] = this.changed[t] = 1;
    if (this.watch[t]) this.watchHit = true;
    this.anyDirty = true;
  }

  /** Queue the tiles overlapping a cell rect for slope relaxation until `until`. */
  activateRelax(i0: number, j0: number, i1: number, j1: number, until: number): void {
    if (i0 < 0) i0 = 0;
    if (j0 < 0) j0 = 0;
    if (i1 > this.nx) i1 = this.nx;
    if (j1 > this.nz) j1 = this.nz;
    if (!(i1 > i0 && j1 > j0)) return;
    const ta = i0 >> TILE_SHIFT;
    const tb = (i1 - 1) >> TILE_SHIFT;
    const ua = j0 >> TILE_SHIFT;
    const ub = (j1 - 1) >> TILE_SHIFT;
    for (let u = ua; u <= ub; u++) {
      for (let t = ta; t <= tb; t++) {
        const k = u * this.tx + t;
        if (this.relaxUntil[k] < until) this.relaxUntil[k] = until;
        this.relax.push(k);
      }
    }
  }

  activateRelaxTile(t: number, until: number): void {
    if (this.relaxUntil[t] < until) this.relaxUntil[t] = until;
    this.relax.push(t);
  }

  /** Queue the tiles overlapping a cell rect for slow processes (grass recovery, drying). */
  activateSlow(i0: number, j0: number, i1: number, j1: number, now: number): void {
    if (i0 < 0) i0 = 0;
    if (j0 < 0) j0 = 0;
    if (i1 > this.nx) i1 = this.nx;
    if (j1 > this.nz) j1 = this.nz;
    if (!(i1 > i0 && j1 > j0)) return;
    const ta = i0 >> TILE_SHIFT;
    const tb = (i1 - 1) >> TILE_SHIFT;
    const ua = j0 >> TILE_SHIFT;
    const ub = (j1 - 1) >> TILE_SHIFT;
    for (let u = ua; u <= ub; u++) {
      for (let t = ta; t <= tb; t++) {
        const k = u * this.tx + t;
        if (!this.slow.member[k]) {
          this.slowLast[k] = now;
          this.slow.push(k);
        }
      }
    }
  }

  /**
   * Dirty tiles merged into rectangles: horizontal runs per tile row, then vertically stacked runs with the same
   * column span are joined. Returns fresh objects (consumers may keep them, e.g. for budgeted uploads); typically
   * only a handful per frame.
   */
  takeRects(): DirtyRect[] {
    if (!this.anyDirty) return EMPTY;
    this.anyDirty = false;
    const out: DirtyRect[] = [];
    const tx = this.tx;
    let open = this.openA;
    let next = this.openB;
    open.length = 0;
    for (let u = 0; u < this.tz; u++) {
      next.length = 0;
      const row = u * tx;
      let t = 0;
      while (t < tx) {
        if (!this.dirty[row + t]) {
          t++;
          continue;
        }
        let e = t;
        while (e < tx && this.dirty[row + e]) {
          this.dirty[row + e] = 0;
          e++;
        }
        const i0 = t << TILE_SHIFT;
        const i1 = Math.min(this.nx, e << TILE_SHIFT);
        const j0 = u << TILE_SHIFT;
        const j1 = Math.min(this.nz, (u + 1) << TILE_SHIFT);
        let r: DirtyRect | null = null;
        for (let q = 0; q < open.length; q++) {
          const o = open[q];
          if (o.i0 === i0 && o.i1 === i1 && o.j1 === j0) {
            r = o;
            break;
          }
        }
        if (r) {
          r.j1 = j1;
        } else {
          r = { i0, j0, i1, j1 };
          out.push(r);
        }
        next.push(r);
        t = e;
      }
      const tmp = open;
      open = next;
      next = tmp;
    }
    open.length = 0;
    next.length = 0;
    return out;
  }
}

const EMPTY: DirtyRect[] = [];
