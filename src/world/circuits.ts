// Two built-in painted gardens. Shared by the designer, world and track store.
// Coordinates are in metres, with +z down on the map. A corner is the intersection
// of its approach and exit tangents, followed by the radius of the connecting arc.
import type { Gate, TrackDef } from '../core/types';
import {
  DEFAULT_GARDEN_ID, encodeHeights, encodePaint, encodeSoft, PAINT, PAINT_CELL, paintDims, SOFT_NORMAL, type GardenDef, type PuddleDef,
} from './gardenDef';

type Corner = [x: number, z: number, radius: number];
export interface CircuitDesign {
  id: string;
  name: string;
  width: number;
  depth: number;
  halfWidth: number;
  corners: Corner[];
  puddles: PuddleDef[];
  /** Infield trees in species order (apple, birch, maple, spruce), bushes and rocks. */
  trees: [number, number][];
  bushes: [number, number, number][];
  rocks: [number, number, number][];
  // One low ridge on each of the two diagonals and the home straight.
  ridges: [outgoingCorner: number, fraction: number, heightMm: number][];
}

const orchard: CircuitDesign = {
  id: DEFAULT_GARDEN_ID, name: 'Orchard Circuit', width: 32, depth: 24, halfWidth: 0.98,
  corners: [
    [-17.35, 9.95, 3.12], [-7.35, 0.55, 3.88], [-17.35, -9.95, 3.16], // west
    [-1.1, -9.95, 2.75], [2.7, -6.18, 2.5], [6.5, -9.95, 2.75], // chicane
    [13.72, -9.95, 3.65], [13.72, -1.94, 3.68], [5.36, -1.94, 6.5],
    [-10.9, -8.96, 1.95], [0.12, 8.3, 2.78], // inner hairpin and south bend
    [13.72, -2.8, 4.06], [13.72, 9.95, 4.17],
  ],
  puddles: [
    { x: 1.55, z: 0.55, rx: 1.65, rz: 1.08, rot: -0.32 },
    // Graze the north and east straights, leaving their centres dry.
    { x: -6.35, z: -8.65, rx: 1.5, rz: 1.04, rot: 0.05 },
    { x: 8.38, z: -0.66, rx: 1.36, rz: 1, rot: -0.08 },
  ],
  trees: [[-7.1, 5.35], [9.7, -6], [9.45, 5.95], [-10.45, -7.05]],
  bushes: [[-8.3, 6.54, 0.66], [-6.6, 6.7, 0.43], [10.95, -6.9, 0.67], [8.05, -6.6, 0.46],
    [1, 2.05, 0.56], [0.13, 1.72, 0.38], [11.1, 5.36, 0.66]],
  rocks: [[2.68, -9.85, 0.38], [-5.74, -4.6, 0.3], [3.33, 0.32, 0.33], [3.54, 0.82, 0.19], [-4.45, 7.18, 0.32]],
  ridges: [[8, 0.36, 155], [9, 0.53, 175], [12, 0.74, 180]],
};

// Open out the hairpin and flatten the chicane for digital steering. The linked
// bends on the east side have nearly equal radii so one steering rhythm covers both.
const short: CircuitDesign = {
  id: 'orchard-short', name: 'Orchard Short', width: 26, depth: 20, halfWidth: 1.1,
  corners: [
    [-14.6, 8.05, 3], [-7.05, 0.35, 3.6], [-13.9, -8.05, 3],
    [-1.55, -8.05, 3], [2.23, -5.38, 3], [6.01, -8.05, 3],
    [11.05, -8.05, 3.03], [11.05, -1.65, 3.02], [4.3, -1.65, 5.9],
    [-12.6, -9.15, 3], [0.22, 6.45, 3],
    [11, -2.1, 3.22], [11, 8.05, 3.26],
  ],
  puddles: [{ x: 1.7, z: 0.47, rx: 1.12, rz: 0.76, rot: -0.3 }],
  trees: [[-5.5, 4.37], [7.95, -4.9], [7.84, 4.76], [-7.94, -5.23]],
  bushes: [[-6.56, 5.12, 0.55], [-5.2, 5.55, 0.38], [8.96, -4.24, 0.5], [0.64, 1.13, 0.4], [2.65, 1.34, 0.34]],
  rocks: [[2.2, -8.46, 0.32], [-2.6, -1.5, 0.28], [3, 0.36, 0.23], [-10.95, 0.45, 0.35]],
  ridges: [[8, 0.43, 50], [9, 0.52, 60], [12, 0.78, 70]],
};

export const CIRCUITS = [orchard, short];
export const circuitById = (id: string) => CIRCUITS.find(c => c.id === id);

/** Each segment consists of a circular bend and the straight to the next bend. */
export function circuitSegments({ corners }: CircuitDesign) {
  const n = corners.length;
  const headings = corners.map(([x, z], i) => {
    const [nx, nz] = corners[(i + 1) % n];
    return Math.atan2(nz - z, nx - x);
  });
  const arcs = corners.map(([x, z, radius], i) => {
    const start = headings[(i + n - 1) % n];
    const delta = headings[i] - start;
    const turn = Math.atan2(Math.sin(delta), Math.cos(delta));
    const r = Math.sign(turn) * radius;
    const setback = r * Math.tan(turn / 2);
    const cx = x - setback * Math.cos(start) - r * Math.sin(start);
    const cz = z - setback * Math.sin(start) + r * Math.cos(start);
    function at(t: number) {
      const a = start + t * turn;
      const dx = Math.cos(a), dz = Math.sin(a);
      return { x: cx + r * dz, z: cz - r * dx, dx, dz };
    }
    return { at, turn, length: r * turn };
  });
  return arcs.map((arc, i) => {
    const end = arc.at(1), next = arcs[(i + 1) % n].at(0);
    const distance = Math.hypot(next.x - end.x, next.z - end.z);
    function* samples(step: number) {
      for (let d = 0; d < arc.length; d += step) yield arc.at(d / arc.length);
      for (let d = 0; d < distance; d += step) yield { x: end.x + end.dx * d, z: end.z + end.dz * d };
    }
    return { ...arc, end, distance, samples };
  });
}

function gate(x: number, z: number, dx: number, dz: number, half: number): Gate {
  const end = (d: number) => ({ x: +(x - dz * d).toFixed(3), z: +(z + dx * d).toFixed(3) });
  return { a: end(half), b: end(-half), dir: 1 };
}

export function circuitTracks(c: CircuitDesign): TrackDef[] {
  const arcs = circuitSegments(c);
  const home = arcs.at(-1)!.end;
  const half = c.halfWidth + 0.36;
  const gates = [gate(2.1, home.z, -1, 0, half)];
  // Move the chicane entry and the two eastern gates upstream to line up the exits.
  const gateFraction: Record<number, number> = { 3: 0.22, 11: 0.3, 12: 0 };
  for (const [i, arc] of arcs.entries()) {
    const { x, z, dx, dz } = arc.at(gateFraction[i] ?? 0.5);
    gates.push(gate(x, z, dx, dz, half));
  }
  gates.push(gate(home.x - 0.65, home.z, -1, 0, half));
  // Both directions use the same physical start line and have separate lap records.
  const reverse: Gate[] = [gates[0], ...gates.slice(1).reverse()].map(g => ({ ...g, dir: -1 }));
  return [
    { id: c.id + '-forward', name: c.name, gates },
    { id: c.id + '-reverse', name: c.name + ' · Reverse', gates: reverse },
  ];
}

const cache = new Map<string, GardenDef>();

/** Rasterise the tangent arcs and their connecting straights once at the designer's resolution. */
export function circuitGarden(c: CircuitDesign): GardenDef {
  const existing = cache.get(c.id);
  if (existing) return existing;
  const { width, depth, halfWidth } = c;
  const compact = c.id === short.id;
  const { w, h } = paintDims(width, depth);
  const paint = new Uint8Array(w * h);
  const heights = new Int16Array(w * h);
  const soft = new Uint8Array(w * h).fill(SOFT_NORMAL);
  const cell = PAINT_CELL;
  function disc(x: number, z: number, radius: number, kind: number) {
    const u = (x + width / 2) / cell - 0.5, v = (z + depth / 2) / cell - 0.5;
    const r = radius / cell;
    for (let j = Math.max(0, Math.ceil(v - r)); j <= Math.min(h - 1, v + r); j++) {
      const span = Math.sqrt(Math.max(0, r * r - (j - v) ** 2));
      const k = j * w;
      paint.fill(kind, k + Math.max(0, Math.ceil(u - span)), k + Math.min(w, Math.floor(u + span) + 1));
    }
  }
  const arcs = circuitSegments(c);
  // Lay gravel just inside the bends, then cut a continuous dirt lane through it.
  for (const arc of arcs) {
    if (Math.abs(arc.turn) < 0.5) continue;
    const side = Math.sign(arc.turn) * halfWidth;
    const steps = Math.ceil(arc.length / cell);
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const { x, z, dx, dz } = arc.at(t);
      disc(x - side * dz, z + side * dx, (compact ? 0.48 : 0.72) * Math.min(1, 6 * t, 6 - 6 * t), PAINT.gravel);
    }
  }
  for (const [i, arc] of arcs.entries()) {
    const { end, distance } = arc;
    for (const p of arc.samples(cell / 2)) disc(p.x, p.z, halfWidth, PAINT.dirt);
    const ridge = c.ridges.find(r => r[0] === i);
    if (!ridge) continue;
    // Symmetric entries for reverse racing. Keep both wheels level even off centre.
    const cosine = (t: number) => 0.5 + 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
    for (let j = 0; j < h; j++) {
      for (let k = 0; k < w; k++) {
        const x = (k + 0.5) * cell - width / 2 - end.x;
        const z = (j + 0.5) * cell - depth / 2 - end.z;
        const along = Math.abs(x * end.dx + z * end.dz - distance * ridge[1]);
        const across = Math.abs(x * end.dz - z * end.dx);
        if (along < 1.55 && across < 2) {
          heights[j * w + k] = Math.round(ridge[2] * cosine(along / 1.55) * cosine(across - 1));
        }
      }
    }
  }
  if (compact) {
    for (let i = 0; i < paint.length; i++) if (paint[i] === PAINT.dirt) soft[i] = 4;
  }
  const species = ['apple', 'birch', 'maple', 'spruce'] as const;
  const garden: GardenDef = {
    id: c.id, name: c.name, version: 1, width, depth, updated: 0,
    paint: encodePaint(paint), soft: encodeSoft(soft), heights: encodeHeights(heights),
    lamps: 'fence', bumpiness: compact ? 0.1 : 0.3, cones: [], puddles: c.puddles,
    scenery: [
      ...c.trees.map(([x, z], i) => ({ id: species[i], kind: species[i], x, z })),
      ...c.bushes.map(([x, z, radius], i) => ({ id: `bush-${i + 1}`, kind: 'bush' as const, x, z, radius })),
      ...c.rocks.map(([x, z, radius], i) => ({ id: `rock-${i + 1}`, kind: 'rock' as const, x, z, radius })),
    ],
  };
  cache.set(c.id, garden);
  return garden;
}
