// Binary codec for the garden's wear. Owner: ground-sim.
//
// Only "touched" 16x16 tiles (those that differ from the pristine garden) are stored. Each persistent field is
// quantized to Int16 as a delta against its pristine value (height/gravel/loose in 0.1 / 0.02 mm, fractions in
// 1/16000) and run through a "Sub" predictor (difference to the previous value in tile order) so the stream
// gzips very well: an untouched garden is a few hundred bytes, a heavily driven one a few hundred kB.
//
// Layout (little endian):  u32 headerBytes | header JSON (utf8, padded to 4) | u32 tile index[nTiles] |
//                          per field: i16[cells of the touched tiles]
import type { GroundSim } from '../ground/GroundSim';

export const CODEC_VERSION = 1;

/** quantization step per field (value units per Int16 step) */
const SCALE: Record<string, number> = {
  height: 1e-4,
  gravel: 2e-5,
  loose: 2e-5,
  grass: 1 / 16000,
  grassFlat: 1 / 16000,
  flatDirX: 1 / 16000,
  flatDirZ: 1 / 16000,
  compaction: 1 / 16000,
};
const DEFAULT_SCALE = 1 / 16000;

interface Header {
  v: number;
  nx: number;
  nz: number;
  tile: number;
  fp: number;
  nTiles: number;
  fields: Array<{ name: string; scale: number }>;
}

/** Cheap fingerprint of the pristine garden (detects layout changes between versions). */
export function layoutFingerprint(g: GroundSim): number {
  const arrays = [g.base, g.grass0, g.gravel0, g.loose0, g.compaction0];
  let h = 0x811c9dc5 | 0;
  for (const a of arrays) {
    const u = new Uint32Array(a.buffer, a.byteOffset, a.length);
    for (let k = 0; k < u.length; k += 7919) {
      h ^= u[k];
      h = Math.imul(h, 16777619);
    }
  }
  return h >>> 0;
}

/** Cells of tile t in a fixed order (row-major within the grid-clipped tile). */
function tileRange(g: GroundSim, t: number): [number, number, number, number] {
  const T = g.tiles;
  const ts = g.tileSize;
  const ti = t % T.tx;
  const tj = (t - ti) / T.tx;
  const i0 = ti * ts;
  const j0 = tj * ts;
  return [i0, j0, Math.min(g.nx, i0 + ts), Math.min(g.nz, j0 + ts)];
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const yieldToFrame = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/**
 * Encode the current state. Work is sliced into chunks of ~`sliceMs` with yields in between (unless `isUrgent()`,
 * which is polled so a save that is already running can switch to unsliced mode when the page gets hidden).
 * `isCancelled` is polled between slices.
 */
export async function encodeGround(
  g: GroundSim, fingerprint: number, isUrgent: () => boolean, isCancelled: () => boolean, sliceMs = 3,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const it = encodeSteps(g, fingerprint, sliceMs);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    if (!isUrgent()) {
      await yieldToFrame();
      if (isCancelled()) return null;
    }
  }
}

/**
 * Encode the current state synchronously, in one go (page being hidden / unloaded: the result must be handed to
 * IndexedDB before the event handler returns). ~10-40 ms for a heavily driven garden.
 */
export function encodeGroundSync(g: GroundSim, fingerprint: number): Uint8Array<ArrayBuffer> {
  const it = encodeSteps(g, fingerprint, Infinity);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/** The encoder; yields (without a value) whenever a work slice of `sliceMs` is used up. */
function* encodeSteps(g: GroundSim, fingerprint: number, sliceMs: number): Generator<void, Uint8Array<ArrayBuffer>, void> {
  const fields = g.persistentFields();
  const pristine = g.pristineFields();
  const names = Object.keys(fields);
  const T = g.tiles;
  const tiles: number[] = [];
  for (let t = 0; t < T.count; t++) if (T.touched[t]) tiles.push(t);
  let cells = 0;
  for (const t of tiles) {
    const [i0, j0, i1, j1] = tileRange(g, t);
    cells += (i1 - i0) * (j1 - j0);
  }
  const header: Header = {
    v: CODEC_VERSION, nx: g.nx, nz: g.nz, tile: g.tileSize, fp: fingerprint, nTiles: tiles.length,
    fields: names.map((name) => ({ name, scale: SCALE[name] ?? DEFAULT_SCALE })),
  };
  const hb = new TextEncoder().encode(JSON.stringify(header));
  const hLen = (hb.length + 3) & ~3;
  const total = 4 + hLen + tiles.length * 4 + names.length * cells * 2;
  const buf = new ArrayBuffer(total);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  dv.setUint32(0, hb.length, true);
  bytes.set(hb, 4);
  let off = 4 + hLen;
  const tIdx = new Uint32Array(buf, off, tiles.length);
  for (let q = 0; q < tiles.length; q++) tIdx[q] = tiles[q];
  off += tiles.length * 4;

  let sliceStart = now();
  for (let f = 0; f < names.length; f++) {
    const name = names[f];
    const src = fields[name];
    const ref = pristine[name] ?? null;
    const inv = 1 / (SCALE[name] ?? DEFAULT_SCALE);
    const out = new Int16Array(buf, off, cells); // off is a multiple of 2 (header/tile list are 4-aligned)
    let o = 0;
    let prev = 0;
    for (let q = 0; q < tiles.length; q++) {
      const [i0, j0, i1, j1] = tileRange(g, tiles[q]);
      for (let j = j0; j < j1; j++) {
        const row = j * g.nx;
        for (let i = i0; i < i1; i++) {
          const k = row + i;
          let d = Math.round((src[k] - (ref ? ref[k] : 0)) * inv);
          if (d !== d) d = 0; // NaN
          else if (d > 32767) d = 32767;
          else if (d < -32767) d = -32767;
          out[o++] = (d - prev) << 16 >> 16;
          prev = d;
        }
      }
      if ((q & 15) === 15 && now() - sliceStart > sliceMs) {
        yield;
        sliceStart = now();
      }
    }
    off += cells * 2;
  }
  return bytes;
}

/**
 * Decode into the ground. Returns the touched tile list, or null if the data does not fit this garden (then nothing
 * was written). Tiles flagged in `keep` are left as they are (merging with another tab's save: this tab's own
 * unsaved work wins there); every other stored tile is overwritten.
 */
export function decodeGround(g: GroundSim, data: ArrayBuffer, fingerprint: number, keep: Uint8Array | null = null): Uint32Array | null {
  const dv = new DataView(data);
  if (data.byteLength < 8) return null;
  const hLenRaw = dv.getUint32(0, true);
  if (hLenRaw > data.byteLength - 4) return null;
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, hLenRaw))) as Header;
  if (header.v !== CODEC_VERSION || header.nx !== g.nx || header.nz !== g.nz || header.tile !== g.tileSize) return null;
  if (header.fp !== fingerprint) return null;
  const hLen = (hLenRaw + 3) & ~3;
  let off = 4 + hLen;
  const nT = header.nTiles;
  if (off + nT * 4 > data.byteLength) return null;
  const tiles = new Uint32Array(data.slice(off, off + nT * 4));
  off += nT * 4;
  const T = g.tiles;
  let cells = 0;
  for (let q = 0; q < nT; q++) {
    if (tiles[q] >= T.count) return null;
    const [i0, j0, i1, j1] = tileRange(g, tiles[q]);
    cells += (i1 - i0) * (j1 - j0);
  }
  if (off + header.fields.length * cells * 2 > data.byteLength) return null;
  const fields = g.persistentFields();
  const pristine = g.pristineFields();
  for (const fd of header.fields) {
    const dst = fields[fd.name];
    const src = new Int16Array(data.slice(off, off + cells * 2));
    off += cells * 2;
    if (!dst) continue;
    const ref = pristine[fd.name] ?? null;
    let o = 0;
    let acc = 0;
    for (let q = 0; q < nT; q++) {
      const [i0, j0, i1, j1] = tileRange(g, tiles[q]);
      const skip = keep !== null && keep[tiles[q]] === 1;
      for (let j = j0; j < j1; j++) {
        const row = j * g.nx;
        for (let i = i0; i < i1; i++) {
          acc = (acc + src[o++]) << 16 >> 16; // (the Sub predictor runs on through skipped tiles)
          if (!skip) dst[row + i] = (ref ? ref[row + i] : 0) + acc * fd.scale;
        }
      }
    }
  }
  // keep the column consistent: layers are never negative
  for (let q = 0; q < nT; q++) {
    if (keep !== null && keep[tiles[q]] === 1) continue;
    const [i0, j0, i1, j1] = tileRange(g, tiles[q]);
    for (let j = j0; j < j1; j++) {
      const row = j * g.nx;
      for (let i = i0; i < i1; i++) {
        const k = row + i;
        if (g.gravel[k] < 0) g.gravel[k] = 0;
        if (g.loose[k] < 0) g.loose[k] = 0;
        if (g.grass[k] < 0) g.grass[k] = 0;
        if (g.grassFlat[k] < 0) g.grassFlat[k] = 0;
      }
    }
  }
  return tiles;
}

/** Put tile t of every persistent field back to its pristine value (merging: a tile the stored garden lacks). */
export function restorePristineTile(g: GroundSim, t: number): void {
  const fields = g.persistentFields();
  const pristine = g.pristineFields();
  const [i0, j0, i1, j1] = tileRange(g, t);
  for (const name of Object.keys(fields)) {
    const dst = fields[name];
    const ref = pristine[name] ?? null;
    for (let j = j0; j < j1; j++) {
      const a = j * g.nx + i0;
      const b = j * g.nx + i1;
      if (ref) dst.set(ref.subarray(a, b), a);
      else dst.fill(0, a, b);
    }
  }
}
