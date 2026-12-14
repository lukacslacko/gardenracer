// The garden's authored layout: obstacles, fence, surfaces, base terrain, puddles, viewpoints.
// Pure data + pure functions (no three.js). Shared by GroundSim, physics, Garden visuals, Grass, track editor, cameras.
//
// Map orientation (as drawn in the track editor): +x = east (right), +z = south (down).
//   north fence: flower beds + bushes      south fence: garden gate where the gravel path starts
//   NE corner: shed                        SW corner: gravel sitting area
//   centre-west: bare dirt patch with a jump and a puddle   elsewhere: lawn

import * as back from './backGarden';
import { SCENERY, type SceneryDef } from './scenery';
import { WORLD } from '../core/config';
import { clamp, fbm2, noise2, saturate, smoothstep } from '../core/math';
import type { ObstacleKind } from '../core/types';
import {
  activeGarden, BACK_GARDEN_ID, decodeHeights, decodePaint, decodeSoft, fenceLampSpots, gardenSignature, PAINT, PAINT_CELL, paintDims,
  SOFT_MAX, type GardenDef,
} from './gardenDef';
import {
  dirtCompaction, dirtLooseFactor, dirtWetness, gravelCompaction, gravelDepth, gravelLooseFactor, gravelWetness,
  lawnCompaction, lawnDensity, lawnWetness,
} from './softness';

// ---- which garden ------------------------------------------------------------------------------------------
// main.ts chooses the garden and world size before this module loads. The built-in circuits and
// player-made gardens both use painted grids.
const CUSTOM: GardenDef | null = activeGarden();
export const IS_CUSTOM_GARDEN = CUSTOM !== null;
export const GARDEN_ID = CUSTOM ? CUSTOM.id : BACK_GARDEN_ID;
export const GARDEN_NAME = CUSTOM ? CUSTOM.name : 'Back garden';
/**
 * Changes whenever the shape of a custom garden's ground changes (paint, softness, heights, puddles, size,
 * bumpiness); 0 for the authored garden. Persistence mixes it into its layout fingerprint, so wear dug into an
 * earlier version of a garden is never restored onto an edited one.
 */
export const LAYOUT_SIGNATURE = CUSTOM ? gardenSignature(CUSTOM) : 0;
/** an area that is nowhere (custom gardens have no flower bed, veg patch, patio, jump...) */
const NOWHERE = { x0: 1e5, x1: 1e5, z0: 1e5, z1: 1e5 };
// paint, softness and height grids of the custom garden (declared up here: PUDDLES evaluates the terrain at load)
const PAINT_DIMS = CUSTOM ? paintDims(CUSTOM.width, CUSTOM.depth) : { w: 1, h: 1 };
const PAINT_GRID: Uint8Array = CUSTOM ? decodePaint(CUSTOM.paint, PAINT_DIMS.w * PAINT_DIMS.h) : new Uint8Array(1);
const SOFT_GRID: Uint8Array = CUSTOM ? decodeSoft(CUSTOM.soft, PAINT_DIMS.w * PAINT_DIMS.h) : new Uint8Array(1);
const HEIGHT_GRID: Int16Array = CUSTOM ? decodeHeights(CUSTOM.heights, PAINT_DIMS.w * PAINT_DIMS.h) : new Int16Array(1);
/** 8 x 8-cell blocks that have painted height within 2 cells (the bicubic footprint): everywhere else it is 0 */
const HB = 8;
const HB_W = Math.ceil(PAINT_DIMS.w / HB);
const HEIGHT_BLOCKS = buildHeightBlocks();
const BUMP = CUSTOM ? CUSTOM.bumpiness : 0;
const _w = { grass: 0, dirt: 0, gravel: 0, soft: 0 };
/** Catmull-Rom weight scratch of paintedHeight */
const _cwx = new Float64Array(4);
const _cwz = new Float64Array(4);


export interface Obstacle {
  /** unique id, used as gate anchor */
  id: string;
  kind: ObstacleKind;
  /** human-readable label for the track editor */
  name: string;
  /** base centre (world) */
  x: number;
  z: number;
  /** collision shape: vertical cylinder (radius) or yawed box (halfX, halfZ, rotY) */
  shape: 'cylinder' | 'box';
  radius: number;
  halfX?: number;
  halfZ?: number;
  rotY?: number;
  /** collision / visual height above ground (m) */
  height: number;
  /** soft obstacles (bushes) are penetrable with heavy drag instead of rigid */
  soft?: boolean;
  /** visual hint: canopy / foliage radius */
  canopyRadius?: number;
  /** visual variety seed */
  variant: number;
}

export interface FenceSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  height: number;
  thickness: number;
}

export interface Puddle {
  id: string;
  x: number;
  z: number;
  /** ellipse radii of the dip (water covers the inner part) */
  rx: number;
  rz: number;
  rot: number;
  /** dip depth at centre (m) */
  depth: number;
  /** absolute water surface height (m) */
  level: number;
}

export interface Viewpoint {
  id: string;
  name: string;
  x: number;
  z: number;
  /** eye height above ground (m) */
  eye: number;
}

/** Lamp posts just inside the fence of a custom garden (same spots as the designer's preview). */
function fenceLamps(def: GardenDef): Obstacle[] {
  if (def.lamps !== 'fence') return [];
  return fenceLampSpots(WORLD.width, WORLD.depth).map(({ x, z }, i) => ({
    id: `fence-lamp-${i + 1}`, kind: 'lamp' as const, name: `Lamp ${i + 1}`, x, z, shape: 'cylinder' as const,
    radius: 0.05, height: 1.6, variant: (i % 6) + 1,
  }));
}

/** Use the same meshes, physics and gate anchors in edited gardens and the originals. */
function sceneryObstacle(o: SceneryDef, i: number): Obstacle {
  const { id, kind, x, z, radius } = o;
  const n = i + 1;
  if (kind === 'lamp') return { ...back.lamp(n, x, z), id };
  if (kind === 'bush' || kind === 'rock') {
    const r = radius ?? 0.5;
    const model = kind === 'bush' ? back.bush(n, x, z, r, r * 1.38) : back.rock(n, x, z, r, r * 0.8);
    const original = /^(?:bush|rock)-(\d+)$/.exec(id);
    return { ...model, id, variant: original ? Number(original[1]) : n };
  }
  const model = back.AUTHORED_OBSTACLES.find(m => m.id === kind)!;
  if (kind === 'shed') return { ...model, id, x, z };
  return { ...model, id, name: SCENERY[kind], x, z, canopyRadius: Math.min(model.canopyRadius!, 1.8) };
}

/** Fixed obstacles: the car, particles and cameras collide with these. */
export const OBSTACLES: Obstacle[] = CUSTOM
  ? [...fenceLamps(CUSTOM), ...CUSTOM.scenery.map(sceneryObstacle)]
  : back.AUTHORED_OBSTACLES;

/** A traffic cone's home: where it stands upright (it can be knocked over; see world/Cones.ts). */
export interface ConeSpot {
  id: string;
  name: string;
  x: number;
  z: number;
  /** yaw of its square base (rad) */
  rot: number;
}

/** Traffic cones of a custom garden (none in the authored garden). */
export const CONES: ConeSpot[] = (CUSTOM?.cones ?? []).map((c, i) => ({
  id: `cone-${i + 1}`, name: `Cone ${i + 1}`, x: c.x, z: c.z,
  // each cone a little turned, the same every time
  rot: (((Math.sin((i + 1) * 12.9898) * 43758.5453) % 1) + 1) % 1 * (Math.PI / 2),
}));

/**
 * The cones as obstacles at their home spots, for the track planner (gate anchors, map) only: they move, so physics,
 * particles and cameras do not treat them as fixed obstacles.
 */
export const CONE_OBSTACLES: Obstacle[] = CONES.map((c, i) => ({
  id: c.id, kind: 'cone' as const, name: c.name, x: c.x, z: c.z, shape: 'cylinder' as const, radius: 0.09, height: 0.28,
  rotY: c.rot, variant: i,
}));

/** Everything the track planner shows and snaps gates to: the fixed obstacles and the cones. */
export const MAP_OBSTACLES: Obstacle[] = [...OBSTACLES, ...CONE_OBSTACLES];

export const OBSTACLE_BY_ID: ReadonlyMap<string, Obstacle> = new Map(MAP_OBSTACLES.map((o) => [o.id, o]));

const FENCE_H = 1.6;
const FENCE_T = 0.05;
/** Perimeter fence, counter-clockwise on the map. The south side has a (closed) garden gate at x in [-3, -1]. */
export const FENCE: FenceSegment[] = [
  { ax: WORLD.minX, az: WORLD.minZ, bx: WORLD.maxX, bz: WORLD.minZ, height: FENCE_H, thickness: FENCE_T },
  { ax: WORLD.maxX, az: WORLD.minZ, bx: WORLD.maxX, bz: WORLD.maxZ, height: FENCE_H, thickness: FENCE_T },
  { ax: WORLD.maxX, az: WORLD.maxZ, bx: WORLD.minX, bz: WORLD.maxZ, height: FENCE_H, thickness: FENCE_T },
  { ax: WORLD.minX, az: WORLD.maxZ, bx: WORLD.minX, bz: WORLD.minZ, height: FENCE_H, thickness: FENCE_T },
];
export const GARDEN_GATE = CUSTOM ? { x0: -1, x1: 1, z: WORLD.maxZ } : { x0: -3, x1: -1, z: WORLD.maxZ };

export const GRAVEL_PATH = CUSTOM ? [] : back.GRAVEL_PATH;
export const GRAVEL_PATH_HALF_WIDTH = back.GRAVEL_PATH_HALF_WIDTH;
export const GRAVEL_AREA = CUSTOM ? { ...NOWHERE } : back.GRAVEL_AREA;
export const DIRT_PATCH = CUSTOM ? { x: 1e5, z: 1e5, rx: 0.01, rz: 0.01 } : back.DIRT_PATCH;
export const PLAY_AREA = CUSTOM
  ? { x: 0, z: 0, rx: Math.min(4.6, WORLD.width * 0.3), rz: Math.min(3.1, WORLD.depth * 0.3) }
  : back.DIRT_PATCH;
export const FLOWER_BED = CUSTOM ? { ...NOWHERE, raise: 0 } : back.FLOWER_BED;
export const VEG_PATCH = CUSTOM ? { ...NOWHERE, rowSpacing: 0.5, rowHeight: 0 } : back.VEG_PATCH;
export const JUMP = CUSTOM ? { x: 1e5, z: 1e5, rx: 0.01, rz: 0.01, height: 0 } : back.JUMP;

const PUDDLE_DEPTH = 0.08;
const { PUDDLE_DEF, ellipseR } = back;

// ---- terrain functions -------------------------------------------------------------------------

function puddleDip(x: number, z: number): number {
  const r = ellipseR(x, z, PUDDLE_DEF.x, PUDDLE_DEF.z, PUDDLE_DEF.rx, PUDDLE_DEF.rz, PUDDLE_DEF.rot);
  if (r >= 1) return 0;
  const t = 1 - r * r;
  return PUDDLE_DEF.depth * t * t;
}

/** Pristine ground surface height (m) at (x, z). */
export function baseHeightAt(x: number, z: number): number {
  return CUSTOM ? customBaseNoPuddle(x, z) - customPuddleDip(x, z) : back.authoredBaseNoPuddle(x, z) - puddleDip(x, z);
}

export const PUDDLES: Puddle[] = CUSTOM
  ? CUSTOM.puddles.map((p, i) => ({
      id: `puddle-${i + 1}`, x: p.x, z: p.z, rx: p.rx, rz: p.rz, rot: p.rot, depth: PUDDLE_DEPTH,
      level: customBaseNoPuddle(p.x, p.z) - 0.03,
    }))
  : [{ ...PUDDLE_DEF, level: back.authoredBaseNoPuddle(PUDDLE_DEF.x, PUDDLE_DEF.z) - 0.03 }];

export interface SurfaceInit {
  /** grass cover 0..1 */
  grass: number;
  /** gravel layer thickness (m) */
  gravel: number;
  /** initial loose soil depth (m) */
  loose: number;
  /** initial compaction 0..1 */
  compaction: number;
  /** moisture 0..1 */
  wetness: number;
}

/** Pristine surface composition at (x, z). Writes into `out` (no allocation). */
export function surfaceAt(x: number, z: number, out: SurfaceInit): SurfaceInit {
  return CUSTOM ? customSurfaceAt(x, z, out) : back.authoredSurfaceAt(x, z, out);
}

/** Static moisture map 0..1 (puddle surroundings, shade under the oak). */
export function wetnessAt(x: number, z: number): number {
  return CUSTOM ? customWetnessAt(x, z) : back.authoredWetnessAt(x, z);
}

// ---- gameplay data -------------------------------------------------------------------------

/** Where the car starts: on the dirt patch, just east of the start gate, facing west. yaw: forward = (-sin yaw, 0, -cos yaw). */
export const SPAWN = CUSTOM ? { x: 0, z: 0, yaw: 0 } : { x: -3.6, z: -2.9, yaw: Math.PI / 2 };

/** Spots where a person can stand and watch ("standing in the garden" camera). */
export const VIEWPOINTS: Viewpoint[] = CUSTOM ? [
  { id: 'south', name: 'South fence', x: WORLD.width * 0.18, z: WORLD.maxZ - 0.5, eye: 1.7 },
  { id: 'east', name: 'East fence', x: WORLD.maxX - 0.5, z: WORLD.depth * 0.15, eye: 1.7 },
  { id: 'north', name: 'North fence', x: -WORLD.width * 0.18, z: WORLD.minZ + 0.5, eye: 1.7 },
  { id: 'west', name: 'West fence', x: WORLD.minX + 0.5, z: -WORLD.depth * 0.15, eye: 1.7 },
] : [
  { id: 'patio', name: 'Patio', x: -11.2, z: 8.3, eye: 1.68 },
  { id: 'shed', name: 'By the shed', x: 9.4, z: -5.6, eye: 1.7 },
  { id: 'beds', name: 'Flower beds', x: -3.0, z: -9.3, eye: 1.65 },
  { id: 'gate', name: 'Garden gate', x: -0.6, z: 9.4, eye: 1.72 },
];

// ---- custom gardens: painted surfaces, gentle undulation, puddle dips ------------------------------------------


/**
 * Bilinear one-hot weights of the paint around (x, z), with a little edge noise so borders look natural, and the
 * bilinear softness there (0..1).
 */
function paintWeights(x: number, z: number): typeof _w {
  const n = 0.07 * fbm2(x * 2.1, z * 2.1, 2, 5);
  const W = PAINT_DIMS.w, H = PAINT_DIMS.h;
  let fx = (x + n - WORLD.minX) / PAINT_CELL - 0.5;
  let fz = (z - n - WORLD.minZ) / PAINT_CELL - 0.5;
  fx = clamp(fx, 0, W - 1.0001);
  fz = clamp(fz, 0, H - 1.0001);
  const i = Math.floor(fx), j = Math.floor(fz);
  const tx = fx - i, tz = fz - j;
  const i1 = Math.min(W - 1, i + 1), j1 = Math.min(H - 1, j + 1);
  _w.grass = _w.dirt = _w.gravel = _w.soft = 0;
  const add = (k: number, wt: number) => {
    const v = PAINT_GRID[k];
    if (v === PAINT.dirt) _w.dirt += wt;
    else if (v === PAINT.gravel) _w.gravel += wt;
    else _w.grass += wt;
    _w.soft += SOFT_GRID[k] * wt;
  };
  add(j * W + i, (1 - tx) * (1 - tz));
  add(j * W + i1, tx * (1 - tz));
  add(j1 * W + i, (1 - tx) * tz);
  add(j1 * W + i1, tx * tz);
  _w.soft /= SOFT_MAX;
  return _w;
}

function buildHeightBlocks(): Uint8Array {
  const W = PAINT_DIMS.w, H = PAINT_DIMS.h;
  const blocks = new Uint8Array(HB_W * Math.ceil(H / HB));
  if (!CUSTOM?.heights) return blocks;
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      if (HEIGHT_GRID[j * W + i] === 0) continue;
      const bi0 = Math.max(0, i - 2) >> 3, bi1 = Math.min(W - 1, i + 2) >> 3;
      const bj0 = Math.max(0, j - 2) >> 3, bj1 = Math.min(H - 1, j + 2) >> 3;
      for (let bj = bj0; bj <= bj1; bj++) for (let bi = bi0; bi <= bi1; bi++) blocks[bj * HB_W + bi] = 1;
    }
  }
  return blocks;
}

/** Catmull-Rom weights for fraction t. */
function catmullRom(t: number, w: Float64Array): void {
  const t2 = t * t, t3 = t2 * t;
  w[0] = 0.5 * (-t3 + 2 * t2 - t);
  w[1] = 0.5 * (3 * t3 - 5 * t2 + 2);
  w[2] = 0.5 * (-3 * t3 + 4 * t2 + t);
  w[3] = 0.5 * (t3 - t2);
}

/** Painted ground height (m) at (x, z): bicubic (Catmull-Rom) through the mm grid, so mounds stay smooth to drive. */
function paintedHeight(x: number, z: number): number {
  const W = PAINT_DIMS.w, H = PAINT_DIMS.h;
  const fx = (x - WORLD.minX) / PAINT_CELL - 0.5;
  const fz = (z - WORLD.minZ) / PAINT_CELL - 0.5;
  const i = Math.floor(fx), j = Math.floor(fz);
  const ci = i < 0 ? 0 : i >= W ? W - 1 : i;
  const cj = j < 0 ? 0 : j >= H ? H - 1 : j;
  if (!HEIGHT_BLOCKS[(cj >> 3) * HB_W + (ci >> 3)]) return 0;
  catmullRom(fx - i, _cwx);
  catmullRom(fz - j, _cwz);
  let sum = 0;
  for (let b = 0; b < 4; b++) {
    let jj = j - 1 + b;
    jj = jj < 0 ? 0 : jj >= H ? H - 1 : jj;
    const row = jj * W;
    let r = 0;
    for (let a = 0; a < 4; a++) {
      let ii = i - 1 + a;
      ii = ii < 0 ? 0 : ii >= W ? W - 1 : ii;
      r += _cwx[a] * HEIGHT_GRID[row + ii];
    }
    sum += _cwz[b] * r;
  }
  return sum * 0.001;
}

function customBaseNoPuddle(x: number, z: number): number {
  let h = 0;
  h += BUMP * (0.05 * Math.sin(x * 0.33 + 1.3) * Math.cos(z * 0.41 - 0.7) + 0.035 * fbm2(x * 0.18, z * 0.18, 3, 11));
  h += 0.006 * fbm2(x * 1.7, z * 1.7, 2, 23);
  // bare soil sits a little lower than the turf next to it
  h -= 0.02 * smoothstep(0.2, 0.8, paintWeights(x, z).dirt);
  const edge = Math.min(x - WORLD.minX, WORLD.maxX - x, z - WORLD.minZ, WORLD.maxZ - z);
  h += 0.04 * (1 - smoothstep(0, 0.6, edge));
  // painted mounds, ridges and hollows (the outside ground blends from the fence-line height, so no seam)
  h += paintedHeight(x, z);
  return h;
}

function ellipseDip(x: number, z: number, p: { x: number; z: number; rx: number; rz: number; rot: number }, depth: number): number {
  const r = ellipseR(x, z, p.x, p.z, p.rx, p.rz, p.rot);
  if (r >= 1) return 0;
  const t = 1 - r * r;
  return depth * t * t;
}

function customPuddleDip(x: number, z: number): number {
  let d = 0;
  for (const p of CUSTOM!.puddles) d = Math.max(d, ellipseDip(x, z, p, PUDDLE_DEPTH));
  return d;
}

/** `pw`: paintWeights(x, z) when the caller has them already (saves the edge-noise evaluation). */
function customWetnessAt(x: number, z: number, pw: typeof _w = paintWeights(x, z)): number {
  // painted softness sets the soil moisture of each surface (0.12 everywhere at normal softness)
  const s = pw.soft;
  let w = pw.grass * lawnWetness(s) + pw.dirt * dirtWetness(s) + pw.gravel * gravelWetness(s) + 0.05 * noise2(x * 0.7, z * 0.7, 31);
  for (const p of CUSTOM!.puddles) w = Math.max(w, 1 - smoothstep(0.6, 1.6, ellipseR(x, z, p.x, p.z, p.rx, p.rz, p.rot)));
  return saturate(w);
}

function customSurfaceAt(x: number, z: number, out: SurfaceInit): SurfaceInit {
  const fine = noise2(x * 6.0, z * 6.0, 9);
  const pw = paintWeights(x, z);
  // painted softness (see softness.ts; normal softness gives exactly the composition used before it existed)
  const s = pw.soft;
  const lawn = smoothstep(0.15, 0.85, pw.grass);
  const bare = smoothstep(0.15, 0.85, pw.dirt);
  const gravel = smoothstep(0.15, 0.85, pw.gravel);
  const looseK = pw.grass + pw.dirt * dirtLooseFactor(s) + pw.gravel * gravelLooseFactor(s);
  // puddle beds are bare, wet soil
  let pud = 0;
  for (const p of CUSTOM!.puddles) pud = Math.max(pud, 1 - smoothstep(0.85, 1.15, ellipseR(x, z, p.x, p.z, p.rx, p.rz, p.rot)));
  // a thin worn strip along the fence, like in any real lawn
  const edge = Math.min(x - WORLD.minX, WORLD.maxX - x, z - WORLD.minZ, WORLD.maxZ - z);
  const fenceBare = (1 - smoothstep(0.05, 0.3, edge)) * 0.6;
  const dirt = Math.max(bare, pud, fenceBare);
  out.gravel = gravelDepth(s) * gravel * (1 - pud) * (0.85 + 0.15 * fine);
  out.grass = saturate((1 - dirt) * (1 - gravel) * (0.92 + 0.08 * fine) * lawnDensity(s));
  out.loose = clamp((0.003 + 0.002 * (0.5 + 0.5 * fine)) * looseK, 0, 0.03) * (1 - out.grass);
  out.compaction = saturate(dirtCompaction(s) * bare + gravelCompaction(s) * gravel + lawnCompaction(s) * lawn);
  out.wetness = customWetnessAt(x, z, pw);
  return out;
}
