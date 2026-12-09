// Pure paint-grid operations for the garden designer (no DOM): brush / strip stamping, fills, puddle clamping,
// lamp spots. Grid layout as in gardenDef.ts: cell (i, j) covers x in [-width/2 + i*c, ...), z likewise, row-major.
import { GARDEN_LIMITS, PAINT, PAINT_CELL, paintDims, type PaintKind, type PuddleDef } from '../world/gardenDef';

export interface Grid {
  /** cells */
  w: number;
  h: number;
  /** metres */
  width: number;
  depth: number;
  data: Uint8Array;
}

/** Cell rectangle, i0/j0 inclusive, i1/j1 exclusive. */
export interface Rect {
  i0: number;
  j0: number;
  i1: number;
  j1: number;
}

export const PUDDLE_MIN_R = 0.4;
export const PUDDLE_MAX_R = 3;
/** keep the whole dip this far inside the fence (same rule as sanitizeGarden) */
const PUDDLE_FENCE_MARGIN = 0.3;
export const BRUSH_MIN = 0.1;
export const BRUSH_MAX = 4;

export function makeGrid(width: number, depth: number, data?: Uint8Array): Grid {
  const { w, h } = paintDims(width, depth);
  const d = data && data.length === w * h ? data : new Uint8Array(w * h);
  return { w, h, width, depth, data: d };
}

/** Counts of each paint kind. */
export function countKinds(data: Uint8Array, out: number[] = [0, 0, 0]): number[] {
  out[0] = out[1] = out[2] = 0;
  for (let k = 0; k < data.length; k++) out[data[k]]++;
  return out;
}

/**
 * Paints every cell whose centre lies within `r` metres of the segment (x0,z0)-(x1,z1) (a capsule — a round brush
 * dragged along the segment, so consecutive pointer samples join without gaps). Updates `counts` if given.
 * Returns the rectangle of changed cells, or null when nothing changed.
 */
export function stampCapsule(
  g: Grid, x0: number, z0: number, x1: number, z1: number, r: number, kind: PaintKind, counts?: number[],
): Rect | null {
  const c = PAINT_CELL;
  // cell-centre coordinates: cell i's centre is at u = i
  const u0 = (x0 + g.width / 2) / c - 0.5;
  const v0 = (z0 + g.depth / 2) / c - 0.5;
  const u1 = (x1 + g.width / 2) / c - 0.5;
  const v1 = (z1 + g.depth / 2) / c - 0.5;
  // at least the cell under the brush centre is always painted
  const R = Math.max(0.5, r / c);
  const R2 = R * R + 1e-6;
  const ia = Math.max(0, Math.floor(Math.min(u0, u1) - R));
  const ib = Math.min(g.w - 1, Math.ceil(Math.max(u0, u1) + R));
  const ja = Math.max(0, Math.floor(Math.min(v0, v1) - R));
  const jb = Math.min(g.h - 1, Math.ceil(Math.max(v0, v1) + R));
  if (ia > ib || ja > jb) return null;
  const du = u1 - u0;
  const dv = v1 - v0;
  const len2 = du * du + dv * dv;
  const inv = len2 > 1e-9 ? 1 / len2 : 0;
  const data = g.data;
  let ci0 = g.w;
  let cj0 = g.h;
  let ci1 = -1;
  let cj1 = -1;
  for (let j = ja; j <= jb; j++) {
    const row = j * g.w;
    const pv = j - v0;
    for (let i = ia; i <= ib; i++) {
      const pu = i - u0;
      let t = (pu * du + pv * dv) * inv;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const eu = pu - t * du;
      const ev = pv - t * dv;
      if (eu * eu + ev * ev > R2) continue;
      const k = row + i;
      const old = data[k];
      if (old === kind) continue;
      data[k] = kind;
      if (counts) {
        counts[old]--;
        counts[kind]++;
      }
      if (i < ci0) ci0 = i;
      if (i > ci1) ci1 = i;
      if (j < cj0) cj0 = j;
      if (j > cj1) cj1 = j;
    }
  }
  return ci1 < 0 ? null : { i0: ci0, j0: cj0, i1: ci1 + 1, j1: cj1 + 1 };
}

/** Paint a closed or open polyline (world metres, flat [x0, z0, x1, z1, ...]) with a round brush. */
export function stampPolyline(g: Grid, pts: number[], r: number, kind: PaintKind, closed: boolean): void {
  const n = pts.length / 2;
  for (let p = 0; p < n - (closed ? 0 : 1); p++) {
    const q = (p + 1) % n;
    stampCapsule(g, pts[p * 2], pts[p * 2 + 1], pts[q * 2], pts[q * 2 + 1], r, kind);
  }
}

/** Fill a (rotated) ellipse. */
export function fillEllipse(g: Grid, x: number, z: number, rx: number, rz: number, rot: number, kind: PaintKind): void {
  const c = PAINT_CELL;
  const m = Math.max(rx, rz);
  const i0 = Math.max(0, Math.floor((x - m + g.width / 2) / c));
  const i1 = Math.min(g.w - 1, Math.ceil((x + m + g.width / 2) / c));
  const j0 = Math.max(0, Math.floor((z - m + g.depth / 2) / c));
  const j1 = Math.min(g.h - 1, Math.ceil((z + m + g.depth / 2) / c));
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  for (let j = j0; j <= j1; j++) {
    const pz = -g.depth / 2 + (j + 0.5) * c - z;
    for (let i = i0; i <= i1; i++) {
      const px = -g.width / 2 + (i + 0.5) * c - x;
      const u = (px * cs + pz * sn) / rx;
      const v = (-px * sn + pz * cs) / rz;
      if (u * u + v * v <= 1) g.data[j * g.w + i] = kind;
    }
  }
}

/** Fill an axis-aligned world rectangle. */
export function fillRect(g: Grid, x0: number, z0: number, x1: number, z1: number, kind: PaintKind): void {
  const c = PAINT_CELL;
  const i0 = Math.max(0, Math.round((Math.min(x0, x1) + g.width / 2) / c));
  const i1 = Math.min(g.w, Math.round((Math.max(x0, x1) + g.width / 2) / c));
  const j0 = Math.max(0, Math.round((Math.min(z0, z1) + g.depth / 2) / c));
  const j1 = Math.min(g.h, Math.round((Math.max(z0, z1) + g.depth / 2) / c));
  for (let j = j0; j < j1; j++) g.data.fill(kind, j * g.w + i0, j * g.w + i1);
}

/** The paint kind under a world point (grass outside). */
export function kindAt(g: Grid, x: number, z: number): PaintKind {
  const i = Math.floor((x + g.width / 2) / PAINT_CELL);
  const j = Math.floor((z + g.depth / 2) / PAINT_CELL);
  if (i < 0 || j < 0 || i >= g.w || j >= g.h) return PAINT.grass;
  return g.data[j * g.w + i] as PaintKind;
}

// ---- puddles ---------------------------------------------------------------------------------------

/** Clamp radii to [0.4, 3] and keep the whole dip inside the fence (the same rule sanitizeGarden applies). */
export function clampPuddle(p: PuddleDef, width: number, depth: number): PuddleDef {
  // radii also limited so the dip fits the garden (then sanitizeGarden leaves the puddle exactly as it is)
  const maxR = Math.max(PUDDLE_MIN_R, Math.min(PUDDLE_MAX_R, Math.min(width, depth) / 2 - PUDDLE_FENCE_MARGIN - 0.01));
  const rx = Math.min(maxR, Math.max(PUDDLE_MIN_R, p.rx));
  const rz = Math.min(maxR, Math.max(PUDDLE_MIN_R, p.rz));
  const m = Math.max(rx, rz) + PUDDLE_FENCE_MARGIN;
  const cx = (lo: number, hi: number, v: number) => Math.min(hi, Math.max(lo, v));
  return {
    x: cx(-width / 2 + m, width / 2 - m, p.x),
    z: cx(-depth / 2 + m, depth / 2 - m, p.z),
    rx,
    rz,
    rot: Number.isFinite(p.rot) ? wrapRot(p.rot) : 0,
  };
}

/** Wrap an ellipse rotation into (-PI/2, PI/2] (an ellipse looks the same turned by PI). */
export function wrapRot(a: number): number {
  let r = a % Math.PI;
  if (r > Math.PI / 2) r -= Math.PI;
  if (r <= -Math.PI / 2) r += Math.PI;
  return r;
}

/** Is the world point inside the puddle's dip (scaled by `grow`)? */
export function insidePuddle(p: PuddleDef, x: number, z: number, grow = 1): boolean {
  const dx = x - p.x;
  const dz = z - p.z;
  const cs = Math.cos(p.rot);
  const sn = Math.sin(p.rot);
  const u = (dx * cs + dz * sn) / (p.rx * grow);
  const v = (-dx * sn + dz * cs) / (p.rz * grow);
  return u * u + v * v <= 1;
}

export const puddleArea = (p: PuddleDef): number => Math.PI * p.rx * p.rz;

export const MAX_PUDDLES = GARDEN_LIMITS.maxPuddles;

// ---- lamps -----------------------------------------------------------------------------------------

/**
 * Where "Along the fence" lamp posts stand in the designer preview: inside the fence, roughly every 7 m, one in
 * each corner region, evenly spaced per side.
 */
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
