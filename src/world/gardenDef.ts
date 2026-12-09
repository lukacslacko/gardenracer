// Custom gardens: data contract, encoding and storage. Pure TypeScript — no three.js, no imports of layout or
// any game module, because main.ts uses this BEFORE the game modules are loaded (the chosen garden decides the
// world size, the ground grid and the layout every module is built from).
//
// The authored back garden (src/world/layout.ts) is the built-in garden with id DEFAULT_GARDEN_ID. Custom gardens
// are a fenced rectangle of any size within GARDEN_LIMITS, painted per PAINT_CELL with lawn / dirt / gravel, with
// optional puddles and optional lamp posts along the fence, and no other obstacles.

/** Paint resolution (m). */
export const PAINT_CELL = 0.1;

export const GARDEN_LIMITS = { minWidth: 8, maxWidth: 50, minDepth: 6, maxDepth: 40, maxPuddles: 6 } as const;

/** Painted surface kinds (values stored in the paint grid). */
export const PAINT = { grass: 0, dirt: 1, gravel: 2 } as const;
export type PaintKind = (typeof PAINT)[keyof typeof PAINT];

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
  puddles: PuddleDef[];
  /** lamp posts for night riding: none, or along the inside of the fence */
  lamps: 'none' | 'fence';
  /** gentle ground undulation 0..1 (0 = flat) */
  bumpiness: number;
  /** ms since epoch */
  updated: number;
}

export const DEFAULT_GARDEN_ID = 'default';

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

// ---- paint encoding: run-length (value byte + LEB128 run length) -> base64 -------------------------

export function encodePaint(data: Uint8Array): string {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const v = data[i];
    let n = 1;
    while (i + n < data.length && data[i + n] === v) n++;
    out.push(v);
    let r = n;
    do {
      let b = r & 0x7f;
      r >>>= 7;
      if (r) b |= 0x80;
      out.push(b);
    } while (r);
    i += n;
  }
  let s = '';
  const bytes = Uint8Array.from(out);
  for (let k = 0; k < bytes.length; k += 0x8000) s += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
  return btoa(s);
}

/** Decodes into a grid of exactly `n` cells (missing cells = grass, extra data ignored, invalid values = grass). */
export function decodePaint(s: string, n: number): Uint8Array {
  const grid = new Uint8Array(n);
  let bin = '';
  try {
    bin = atob(s || '');
  } catch {
    return grid;
  }
  let p = 0;
  let o = 0;
  while (p < bin.length && o < n) {
    const v = bin.charCodeAt(p++);
    let r = 0;
    let shift = 0;
    let b = 0;
    do {
      if (p >= bin.length) return grid;
      b = bin.charCodeAt(p++);
      r |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80 && shift < 35);
    const val = v <= 2 ? v : 0;
    const end = Math.min(n, o + r);
    grid.fill(val, o, end);
    o = end;
  }
  return grid;
}

/** Resize a paint grid keeping it centred (new area filled with `fill`). */
export function resizePaint(old: Uint8Array, ow: number, oh: number, nw: number, nh: number, fill: PaintKind = PAINT.grass): Uint8Array {
  const g = new Uint8Array(nw * nh).fill(fill);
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

function newId(): string {
  const r = Math.random().toString(36).slice(2, 8);
  return `garden-${Date.now().toString(36)}-${r}`;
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
    version: 1, id: newId(), name, width: sz.width, depth: sz.depth, paint: encodePaint(g), puddles: [],
    lamps: 'fence', bumpiness: 0.4, updated: Date.now(),
  };
}

/** Validate / repair a definition from storage or import. Returns null when unusable. */
export function sanitizeGarden(x: unknown): GardenDef | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Partial<GardenDef>;
  if (typeof o.id !== 'string' || !o.id || o.id === DEFAULT_GARDEN_ID) return null;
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
  return {
    version: 1,
    id: o.id,
    name: typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 60) : 'Garden',
    width: sz.width,
    depth: sz.depth,
    paint: typeof o.paint === 'string' ? o.paint : '',
    puddles: clean,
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
