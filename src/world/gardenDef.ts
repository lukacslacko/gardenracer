// Custom gardens: data contract, encoding and storage. Pure TypeScript — no three.js, no imports of layout or
// any game module, because main.ts uses this BEFORE the game modules are loaded (the chosen garden decides the
// world size, the ground grid and the layout every module is built from).
//
// The authored back garden (src/world/layout.ts) is the built-in garden with id BACK_GARDEN_ID. Custom gardens
// are a fenced rectangle of any size within GARDEN_LIMITS, painted per PAINT_CELL with lawn / dirt / gravel (each
// cell with its own softness), with painted ground height (mounds, ridges, hollows), optional puddles, optional lamp
// posts along the fence and traffic cones, and optional fixed scenery.
import { cleanScenery, type SceneryDef } from './scenery';

/** Paint resolution (m). Softness and height use the same grid. */
export const PAINT_CELL = 0.1;

export const GARDEN_LIMITS = { minWidth: 8, maxWidth: 50, minDepth: 6, maxDepth: 40, maxPuddles: 6, maxCones: 80 } as const;

/** Painted surface kinds (values stored in the paint grid). */
export const PAINT = { grass: 0, dirt: 1, gravel: 2 } as const;
export type PaintKind = (typeof PAINT)[keyof typeof PAINT];

/**
 * Softness levels stored per paint cell: 0 = firmest .. SOFT_MAX = softest (how easily the ground ruts). SOFT_NORMAL
 * is the ground as it was before softness could be painted; what a level means per surface is in world/softness.ts.
 */
export const SOFT_MAX = 20;
export const SOFT_NORMAL = 8;

/** Painted height offsets are stored in whole millimetres, within +-HEIGHT_LIMIT_MM. */
export const HEIGHT_LIMIT_MM = 600;

/** A traffic cone standing upright at (x, z) (world coordinates). */
export interface ConeDef {
  x: number;
  z: number;
}

/** A puddle: an elliptical dip filled with water (world coordinates; the garden is centred on the origin). */
export interface PuddleDef {
  x: number;
  z: number;
  /** ellipse radii of the dip (m), each within [0.4, 3] */
  rx: number;
  rz: number;
  /** rotation (rad) */
  rot: number;
}

export interface GardenDef {
  version: 1;
  id: string;
  name: string;
  /** x extent (m), z extent (m); the fence runs along x = ±width/2, z = ±depth/2 */
  width: number;
  depth: number;
  /** paint grid, encodePaint() of a Uint8Array of size paintDims(width, depth) (row-major, row j = z) */
  paint: string;
  /** softness per paint cell, encodeSoft() ('' = all SOFT_NORMAL) */
  soft: string;
  /** ground height offsets per paint cell in mm, encodeHeights() ('' = flat) */
  heights: string;
  puddles: PuddleDef[];
  cones: ConeDef[];
  scenery: SceneryDef[];
  /** Supply the original race routes in an independently editable copy. */
  basedOn?: string;
  /** lamp posts for night riding: none, or along the inside of the fence */
  lamps: 'none' | 'fence';
  /** gentle ground undulation 0..1 (0 = flat) */
  bumpiness: number;
  /** ms since epoch */
  updated: number;
}

export const BACK_GARDEN_ID = 'default';
export const DEFAULT_GARDEN_ID = 'orchard';

/** Paint grid dimensions for a garden size. Cell (i, j) covers x in [-w/2 + i*c, ...), z in [-d/2 + j*c, ...). */
export function paintDims(width: number, depth: number): { w: number; h: number } {
  return { w: Math.max(1, Math.ceil(width / PAINT_CELL - 1e-6)), h: Math.max(1, Math.ceil(depth / PAINT_CELL - 1e-6)) };
}

export function clampSize(width: number, depth: number): { width: number; depth: number } {
  const L = GARDEN_LIMITS;
  const r = (v: number) => Math.round(v * 2) / 2; // half-metre steps
  return {
    width: r(Math.min(L.maxWidth, Math.max(L.minWidth, width || L.minWidth))),
    depth: r(Math.min(L.maxDepth, Math.max(L.minDepth, depth || L.minDepth))),
  };
}

/** Lamp posts along the inside of the fence (shared by the game layout and the designer preview). */
export function fenceLampSpots(width: number, depth: number, inset = 0.45, spacing = 7): Array<{ x: number; z: number }> {
  const out: Array<{ x: number; z: number }> = [];
  const hx = width / 2 - inset;
  const hz = depth / 2 - inset;
  const side = (ax: number, az: number, bx: number, bz: number, len: number) => {
    const n = Math.max(1, Math.round(len / spacing));
    // posts at segment midpoints: corners stay free, spacing is even
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      out.push({ x: ax + (bx - ax) * t, z: az + (bz - az) * t });
    }
  };
  side(-hx, -hz, hx, -hz, width);
  side(hx, hz, -hx, hz, width);
  side(-hx, hz, -hx, -hz, depth);
  side(hx, -hz, hx, hz, depth);
  return out;
}

// ---- grid encodings ---------------------------------------------------------------------------------
// Paint and softness: run-length (value byte + LEB128 run length) -> base64.
// Heights: row-major deltas between consecutive cells, run-length coded (zig-zag LEB128 delta + LEB128 run of equal
// deltas) -> base64, so flat ground and even slopes cost a few bytes and smooth mounds ~2 bytes per cell.

function pushVarint(out: number[], v: number): void {
  let r = v >>> 0;
  do {
    let b = r & 0x7f;
    r >>>= 7;
    if (r) b |= 0x80;
    out.push(b);
  } while (r);
}

function bytesToB64(out: number[]): string {
  let s = '';
  const bytes = Uint8Array.from(out);
  for (let k = 0; k < bytes.length; k += 0x8000) s += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
  return btoa(s);
}

function b64ToBin(s: string): string {
  try {
    return atob(s || '');
  } catch {
    return '';
  }
}

/** Reads one LEB128 value at p.i (advances it); -1 when the data ends inside the value. */
function readVarint(bin: string, p: { i: number }): number {
  let r = 0;
  let shift = 0;
  let b = 0;
  do {
    if (p.i >= bin.length) return -1;
    b = bin.charCodeAt(p.i++);
    r += (b & 0x7f) * 2 ** shift;
    shift += 7;
  } while (b & 0x80 && shift < 35);
  return r;
}

function encodeBytes(data: Uint8Array): string {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const v = data[i];
    let n = 1;
    while (i + n < data.length && data[i + n] === v) n++;
    out.push(v);
    pushVarint(out, n);
    i += n;
  }
  return bytesToB64(out);
}

/** Byte grid of exactly `n` cells: missing cells and values above `max` become `fill`, extra data is ignored. */
function decodeBytes(s: string, n: number, max: number, fill: number): Uint8Array {
  const grid = new Uint8Array(n).fill(fill);
  const bin = b64ToBin(s);
  const p = { i: 0 };
  let o = 0;
  while (p.i < bin.length && o < n) {
    const v = bin.charCodeAt(p.i++);
    const r = readVarint(bin, p);
    if (r < 0) break;
    const end = Math.min(n, o + r);
    grid.fill(v <= max ? v : fill, o, end);
    o = end;
  }
  return grid;
}

export function encodePaint(data: Uint8Array): string {
  return encodeBytes(data);
}

/** Decodes into a grid of exactly `n` cells (missing cells = grass, extra data ignored, invalid values = grass). */
export function decodePaint(s: string, n: number): Uint8Array {
  return decodeBytes(s, n, 2, PAINT.grass);
}

/** Softness grid -> string; '' when every cell is SOFT_NORMAL. */
export function encodeSoft(data: Uint8Array): string {
  for (let k = 0; k < data.length; k++) if (data[k] !== SOFT_NORMAL) return encodeBytes(data);
  return '';
}

/** Softness grid of exactly `n` cells ('' or missing cells = SOFT_NORMAL). */
export function decodeSoft(s: string, n: number): Uint8Array {
  return decodeBytes(s, n, SOFT_MAX, SOFT_NORMAL);
}

/** Height grid (mm) -> string; '' when the ground is flat. */
export function encodeHeights(h: Int16Array): string {
  let any = false;
  for (let k = 0; k < h.length && !any; k++) any = h[k] !== 0;
  if (!any) return '';
  const out: number[] = [];
  let prev = 0;
  let i = 0;
  while (i < h.length) {
    const d = h[i] - prev;
    let run = 1;
    while (i + run < h.length && h[i + run] - h[i + run - 1] === d) run++;
    pushVarint(out, d >= 0 ? d * 2 : -d * 2 - 1);
    pushVarint(out, run);
    prev = h[i + run - 1];
    i += run;
  }
  return bytesToB64(out);
}

/** Height grid (mm) of exactly `n` cells ('' or missing cells = 0, values clamped to +-HEIGHT_LIMIT_MM). */
export function decodeHeights(s: string, n: number): Int16Array {
  const h = new Int16Array(n);
  if (!s) return h;
  const bin = b64ToBin(s);
  const p = { i: 0 };
  let o = 0;
  let prev = 0;
  while (p.i < bin.length && o < n) {
    const z = readVarint(bin, p);
    const run = readVarint(bin, p);
    if (z < 0 || run < 0) break;
    const d = z % 2 === 0 ? z / 2 : -(z + 1) / 2;
    const end = Math.min(n, o + run);
    for (; o < end; o++) {
      prev += d;
      h[o] = Math.max(-HEIGHT_LIMIT_MM, Math.min(HEIGHT_LIMIT_MM, prev));
    }
  }
  return h;
}

/** Resize a cell grid keeping it centred (new area filled with `fill`). */
export function resizeGrid<T extends Uint8Array | Int16Array>(old: T, ow: number, oh: number, nw: number, nh: number, fill: number): T {
  const g = (old instanceof Int16Array ? new Int16Array(nw * nh) : new Uint8Array(nw * nh)) as T;
  g.fill(fill);
  const dx = Math.round((nw - ow) / 2);
  const dz = Math.round((nh - oh) / 2);
  for (let j = 0; j < oh; j++) {
    const nj = j + dz;
    if (nj < 0 || nj >= nh) continue;
    for (let i = 0; i < ow; i++) {
      const ni = i + dx;
      if (ni < 0 || ni >= nw) continue;
      g[nj * nw + ni] = old[j * ow + i];
    }
  }
  return g;
}

/** Resize a paint grid keeping it centred (new area filled with `fill`). */
export function resizePaint(old: Uint8Array, ow: number, oh: number, nw: number, nh: number, fill: PaintKind = PAINT.grass): Uint8Array {
  return resizeGrid(old, ow, oh, nw, nh, fill);
}

/** Keep a cone inside the fence (its base is 0.17 m across). */
export function clampCone(c: ConeDef, width: number, depth: number): ConeDef {
  const m = 0.15;
  return {
    x: Math.min(width / 2 - m, Math.max(-width / 2 + m, c.x)),
    z: Math.min(depth / 2 - m, Math.max(-depth / 2 + m, c.z)),
  };
}

/**
 * Hash of everything that shapes the ground of a custom garden (size, paint, softness, heights, puddles,
 * bumpiness). Saved wear is only restored onto the garden it was dug into (see Persistence).
 */
export function gardenSignature(def: GardenDef): number {
  const parts = [
    `${def.width}x${def.depth}`, def.paint, def.soft, def.heights, def.bumpiness.toFixed(3),
    def.puddles.map((p) => [p.x, p.z, p.rx, p.rz, p.rot].map((v) => v.toFixed(3)).join(',')).join(';'),
  ];
  let h = 0x811c9dc5 | 0;
  for (const s of parts) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 0x7c;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function newId(): string {
  const r = Math.random().toString(36).slice(2, 8);
  return `garden-${Date.now().toString(36)}-${r}`;
}

/** The authored garden is identified by its stable id. Custom designs carry all encoded grids. */
export function gardenFile(def: GardenDef | null) {
  return {
    format: 'gardenracer-garden',
    ...(def ?? { version: 1, id: BACK_GARDEN_ID, name: 'Back garden', builtin: true, width: 28, depth: 20 }),
  };
}

/** A fresh custom garden: a lawn with a dirt oval in the middle (a sensible obstacle-free playground). */
export function newGardenDef(name = 'My garden', width = 24, depth = 16): GardenDef {
  const sz = clampSize(width, depth);
  const { w, h } = paintDims(sz.width, sz.depth);
  const g = new Uint8Array(w * h);
  // dirt oval ring
  const cx = w / 2, cz = h / 2;
  const rx = w * 0.36, rz = h * 0.32;
  const ring = Math.max(8, Math.min(w, h) * 0.12);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5 - cx) / rx;
      const v = (j + 0.5 - cz) / rz;
      const d = (Math.sqrt(u * u + v * v) - 1) * Math.min(rx, rz);
      if (Math.abs(d) < ring) g[j * w + i] = PAINT.dirt;
    }
  }
  return {
    version: 1, id: newId(), name, width: sz.width, depth: sz.depth, paint: encodePaint(g), soft: '', heights: '',
    puddles: [], cones: [], scenery: [], lamps: 'fence', bumpiness: 0.4, updated: Date.now(),
  };
}

/** Validate / repair a definition from storage or import. Returns null when unusable. */
export function sanitizeGarden(x: unknown): GardenDef | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Partial<GardenDef>;
  if (typeof o.id !== 'string' || !o.id || o.id === BACK_GARDEN_ID) return null;
  const sz = clampSize(Number(o.width), Number(o.depth));
  const puddles = Array.isArray(o.puddles) ? o.puddles : [];
  const clean: PuddleDef[] = [];
  for (const p of puddles.slice(0, GARDEN_LIMITS.maxPuddles)) {
    if (!p || ![p.x, p.z, p.rx, p.rz].every((v) => Number.isFinite(v))) continue;
    const rx = Math.min(3, Math.max(0.4, p.rx));
    const rz = Math.min(3, Math.max(0.4, p.rz));
    // keep the whole dip inside the fence
    const m = Math.max(rx, rz) + 0.3;
    clean.push({
      x: Math.min(sz.width / 2 - m, Math.max(-sz.width / 2 + m, p.x)),
      z: Math.min(sz.depth / 2 - m, Math.max(-sz.depth / 2 + m, p.z)),
      rx, rz, rot: Number.isFinite(p.rot) ? p.rot : 0,
    });
  }
  const cones: ConeDef[] = [];
  for (const c of Array.isArray(o.cones) ? o.cones : []) {
    if (cones.length >= GARDEN_LIMITS.maxCones) break;
    if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.z)) continue;
    cones.push(clampCone(c, sz.width, sz.depth));
  }
  return {
    version: 1,
    id: o.id,
    name: typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 60) : 'Garden',
    width: sz.width,
    depth: sz.depth,
    paint: typeof o.paint === 'string' ? o.paint : '',
    soft: typeof o.soft === 'string' ? o.soft : '',
    heights: typeof o.heights === 'string' ? o.heights : '',
    scenery: cleanScenery(o.scenery, sz.width, sz.depth),
    basedOn: typeof o.basedOn === 'string' ? o.basedOn : undefined,
    puddles: clean,
    cones,
    lamps: o.lamps === 'none' ? 'none' : 'fence',
    bumpiness: Number.isFinite(o.bumpiness) ? Math.min(1, Math.max(0, o.bumpiness as number)) : 0.4,
    updated: Number.isFinite(o.updated) ? (o.updated as number) : Date.now(),
  };
}

// ---- storage ---------------------------------------------------------------------------------------

const KEY = 'gardenracer.gardens.v1';
const ACTIVE_KEY = 'gardenracer.activeGarden.v1';

function lsGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k: string, v: string | null): void {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* storage full or blocked */
  }
}

export const GardenStore = {
  /** custom gardens (the built-in back garden is not listed here) */
  list(): GardenDef[] {
    try {
      const raw = JSON.parse(lsGet(KEY) ?? '[]') as unknown[];
      return (Array.isArray(raw) ? raw : []).map(sanitizeGarden).filter((g): g is GardenDef => !!g);
    } catch {
      return [];
    }
  },
  get(id: string): GardenDef | null {
    return this.list().find((g) => g.id === id) ?? null;
  },
  save(def: GardenDef): void {
    const all = this.list();
    const i = all.findIndex((g) => g.id === def.id);
    const d = { ...def, updated: Date.now() };
    if (i >= 0) all[i] = d;
    else all.push(d);
    lsSet(KEY, JSON.stringify(all));
  },
  remove(id: string): void {
    lsSet(KEY, JSON.stringify(this.list().filter((g) => g.id !== id)));
    if (this.activeId === id) this.activeId = DEFAULT_GARDEN_ID;
  },
  /** id of the garden the game loads ('default' = the authored back garden) */
  get activeId(): string {
    return lsGet(ACTIVE_KEY) ?? DEFAULT_GARDEN_ID;
  },
  set activeId(id: string) {
    lsSet(ACTIVE_KEY, id);
  },
  newId,
};

// ---- the garden this page runs (set once by main.ts before the game modules load) ------------------

let active: GardenDef | null = null;

export function setActiveGarden(def: GardenDef | null): void {
  active = def;
}

/** The custom garden being played, or null for the authored back garden. */
export function activeGarden(): GardenDef | null {
  return active;
}
