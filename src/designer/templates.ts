// Starting points for "New garden": obstacle-free layouts generated procedurally for any size.
import { decodePaint, newGardenDef, PAINT, type ConeDef, type PaintKind, type PuddleDef } from '../world/gardenDef';
import { beginHeightStroke, clampPuddle, fillEllipse, fillRect, makeGrid, stampCapsule, stampHeight, stampPolyline, type Grid } from './paintOps';

export interface TemplateResult {
  data: Uint8Array;
  puddles: PuddleDef[];
  bumpiness: number;
  /** optional softness per cell (default: all normal) */
  soft?: Uint8Array;
  /** optional ground height per cell (mm, default: flat) */
  heights?: Int16Array;
  cones?: ConeDef[];
}

export interface GardenTemplate {
  id: string;
  name: string;
  blurb: string;
  build(width: number, depth: number): TemplateResult;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Track half-width that suits the garden size (a 1:8 car is 0.58 m long). */
const trackHalf = (w: number, d: number) => clamp(Math.min(w, d) * 0.045, 0.65, 1.25);

/**
 * Closed curve sampled in a frame where the long side of the garden is "a" (x) and the short side "b" (z); mapped
 * back so that tall gardens get the figure turned by 90 degrees.
 */
function curve(width: number, depth: number, n: number, f: (t: number, a: number, b: number) => [number, number]): number[] {
  const tall = depth > width;
  const a = tall ? depth : width;
  const b = tall ? width : depth;
  const out: number[] = [];
  for (let k = 0; k < n; k++) {
    const [x, z] = f((k / n) * Math.PI * 2, a, b);
    if (tall) out.push(z, x);
    else out.push(x, z);
  }
  return out;
}

function lawnEdge(g: Grid, m: number, kind: PaintKind): void {
  const hw = g.width / 2;
  const hd = g.depth / 2;
  fillRect(g, -hw, -hd, hw, -hd + m, kind);
  fillRect(g, -hw, hd - m, hw, hd, kind);
  fillRect(g, -hw, -hd, -hw + m, hd, kind);
  fillRect(g, hw - m, -hd, hw, hd, kind);
}

const puddle = (g: Grid, x: number, z: number, rx: number, rz: number, rot: number): PuddleDef =>
  clampPuddle({ x, z, rx, rz, rot }, g.width, g.depth);

export const TEMPLATES: GardenTemplate[] = [
  {
    id: 'oval',
    name: 'Oval on lawn',
    blurb: 'A dirt oval around the middle of a mown lawn',
    build(width, depth) {
      const g = makeGrid(width, depth);
      const def = newGardenDef('t', width, depth);
      return { data: decodePaint(def.paint, g.w * g.h), puddles: [], bumpiness: 0.4 };
    },
  },
  {
    id: 'lawn',
    name: 'Lawn',
    blurb: 'Fresh grass everywhere — a blank canvas',
    build(width, depth) {
      const g = makeGrid(width, depth);
      return { data: g.data, puddles: [], bumpiness: 0.3 };
    },
  },
  {
    id: 'yard',
    name: 'Dirt yard',
    blurb: 'Bare earth to dig up, a grass edge and two puddles',
    build(width, depth) {
      const g = makeGrid(width, depth);
      g.data.fill(PAINT.dirt);
      lawnEdge(g, Math.min(1.2, Math.min(width, depth) * 0.06), PAINT.grass);
      const r = clamp(Math.min(width, depth) * 0.08, 0.9, 2.2);
      return {
        data: g.data,
        puddles: [puddle(g, -width * 0.2, depth * 0.14, r, r * 0.66, 0.5), puddle(g, width * 0.22, -depth * 0.16, r * 0.8, r * 0.55, -0.3)],
        bumpiness: 0.55,
      };
    },
  },
  {
    id: 'eight',
    name: 'Figure-eight',
    blurb: 'A dirt figure-eight with a crossing and a splash',
    build(width, depth) {
      const g = makeGrid(width, depth);
      const hw = trackHalf(width, depth);
      const m = 1.2 + hw;
      const pts = curve(width, depth, 320, (t, a, b) => [(a / 2 - m) * Math.sin(t), (b / 2 - m) * Math.sin(2 * t)]);
      stampPolyline(g, pts, hw, PAINT.dirt, true);
      // splash at the far end of one loop
      const tall = depth > width;
      const ex = tall ? 0 : width / 2 - m;
      const ez = tall ? depth / 2 - m : 0;
      return { data: g.data, puddles: [puddle(g, ex, ez, tall ? hw * 1.25 : hw * 0.9, tall ? hw * 0.9 : hw * 1.25, 0)], bumpiness: 0.35 };
    },
  },
  {
    id: 'pit',
    name: 'Gravel pit with dirt track',
    blurb: 'Loose gravel all over, a twisty dirt loop through it',
    build(width, depth) {
      const g = makeGrid(width, depth);
      g.data.fill(PAINT.gravel);
      lawnEdge(g, Math.min(0.9, Math.min(width, depth) * 0.05), PAINT.grass);
      const hw = trackHalf(width, depth);
      const m = 1.3 + hw;
      const wob = 0.16;
      const pts = curve(width, depth, 360, (t, a, b) => {
        const k = 1 + wob * Math.sin(3 * t + 0.6);
        return [((a / 2 - m) / (1 + wob)) * k * Math.cos(t), ((b / 2 - m) / (1 + wob)) * k * Math.sin(t)];
      });
      stampPolyline(g, pts, hw, PAINT.dirt, true);
      // a dirt paddock in the middle to play in
      fillEllipse(g, 0, 0, width * 0.1, depth * 0.1, 0, PAINT.dirt);
      return { data: g.data, puddles: [], bumpiness: 0.45 };
    },
  },
  {
    id: 'rally',
    name: 'Rally stage',
    blurb: 'A winding lane on the lawn: dirt, a gravel sector, two water splashes',
    build(width, depth) {
      const g = makeGrid(width, depth);
      const hw = trackHalf(width, depth) * 0.9;
      const m = 1.2 + hw;
      const n = 400;
      const pts = curve(width, depth, n, (t, a, b) => {
        const ax = a / 2 - m;
        const bz = (b / 2 - m) / 1.3;
        return [ax * Math.cos(t), bz * (Math.sin(t) + 0.3 * Math.sin(3 * t))];
      });
      // dirt lane, with one sector in gravel
      for (let p = 0; p < n; p++) {
        const q = (p + 1) % n;
        const kind = p > n * 0.58 && p < n * 0.82 ? PAINT.gravel : PAINT.dirt;
        stampCapsule(g, pts[p * 2], pts[p * 2 + 1], pts[q * 2], pts[q * 2 + 1], hw, kind);
      }
      const at = (f: number) => {
        const p = Math.floor(f * n) % n;
        const q = (p + 1) % n;
        return { x: pts[p * 2], z: pts[p * 2 + 1], rot: Math.atan2(pts[q * 2 + 1] - pts[p * 2 + 1], pts[q * 2] - pts[p * 2]) };
      };
      const s1 = at(0.12);
      const s2 = at(0.42);
      return {
        data: g.data,
        puddles: [puddle(g, s1.x, s1.z, hw * 1.6, hw * 1.0, s1.rot), puddle(g, s2.x, s2.z, hw * 1.5, hw * 0.95, s2.rot)],
        bumpiness: 0.5,
      };
    },
  },
];

// a loop with jumps, a muddy corner and a cone chicane (shows off heights, softness and cones)
TEMPLATES.push({
  id: 'moto',
  name: 'Motocross',
  blurb: 'A dirt loop with two jumps, a muddy hairpin and a cone chicane',
  build(width, depth) {
    const g = makeGrid(width, depth);
    const hw = trackHalf(width, depth);
    const m = 1.3 + hw;
    const n = 360;
    const pts = curve(width, depth, n, (t, a, b) => [(a / 2 - m) * Math.cos(t), (b / 2 - m) * Math.sin(t)]);
    stampPolyline(g, pts, hw, PAINT.dirt, true);
    const at = (f: number) => {
      const p = Math.floor(f * n) % n;
      const q = (p + 1) % n;
      return { x: pts[p * 2], z: pts[p * 2 + 1], dx: pts[q * 2] - pts[p * 2], dz: pts[q * 2 + 1] - pts[p * 2 + 1] };
    };
    // muddy hairpin at one end of the loop
    for (let p = Math.round(n * 0.92); p < Math.round(n * 1.08); p++) {
      const q = (p + 1) % n;
      const a = p % n;
      stampCapsule(g, pts[a * 2], pts[a * 2 + 1], pts[q * 2], pts[q * 2 + 1], hw, PAINT.dirt, undefined, 18);
    }
    // two jumps across the long straights: ridges laid across the track
    const jumps = [0.27, 0.73].map((f) => at(f));
    for (const j of jumps) {
      const l = Math.hypot(j.dx, j.dz) || 1;
      const ux = -j.dz / l, uz = j.dx / l;
      const st = beginHeightStroke(g);
      stampHeight(g, st, j.x - ux * hw, j.z - uz * hw, j.x + ux * hw, j.z + uz * hw, Math.min(1.1, hw * 1.2), 260, false);
    }
    // a cone chicane on the bend before the far hairpin
    const c = at(0.39);
    const cones = [-1, 0, 1].map((k) => {
      const along = k * 1.6;
      const side = (k % 2 === 0 ? 1 : -1) * hw * 0.45;
      const l = Math.hypot(c.dx, c.dz) || 1;
      const fx = c.dx / l, fz = c.dz / l;
      return { x: c.x + fx * along - fz * side, z: c.z + fz * along + fx * side };
    });
    return { data: g.data, soft: g.soft, heights: g.height, cones, puddles: [], bumpiness: 0.3 };
  },
});

export const TEMPLATE_BY_ID: ReadonlyMap<string, GardenTemplate> = new Map(TEMPLATES.map((t) => [t.id, t]));
