// The garden's authored layout: obstacles, fence, surfaces, base terrain, puddles, viewpoints, default track.
// Pure data + pure functions (no three.js). Shared by GroundSim, physics, Garden visuals, Grass, track editor, cameras.
//
// Map orientation (as drawn in the track editor): +x = east (right), +z = south (down).
//   north fence: flower beds + bushes      south fence: garden gate where the gravel path starts
//   NE corner: shed                        SW corner: gravel sitting area
//   centre-west: bare dirt patch with a jump and a puddle   elsewhere: lawn

import { circuitById } from './circuits';
import { WORLD } from '../core/config';
import { clamp, distToSegment, fbm2, noise2, saturate, smoothstep } from '../core/math';
import type { ObstacleKind, TrackDef } from '../core/types';
import {
  activeGarden, decodeHeights, decodePaint, decodeSoft, fenceLampSpots, gardenSignature, PAINT, PAINT_CELL, paintDims,
  SOFT_MAX, type GardenDef,
} from './gardenDef';
import {
  dirtCompaction, dirtLooseFactor, dirtWetness, gravelCompaction, gravelDepth, gravelLooseFactor, gravelWetness,
  lawnCompaction, lawnDensity, lawnWetness,
} from './softness';

// ---- which garden ------------------------------------------------------------------------------------------
// main.ts chooses the garden and world size before this module loads. The built-in circuits and
// player-made gardens both use painted grids. Only the built-in circuits add fixed infield scenery.
const CUSTOM: GardenDef | null = activeGarden();
export const IS_CUSTOM_GARDEN = CUSTOM !== null;
export const GARDEN_ID = CUSTOM ? CUSTOM.id : 'default';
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

const tree = (id: string, name: string, x: number, z: number, radius: number, height: number, canopyRadius: number, variant: number): Obstacle =>
  ({ id, kind: 'tree', name, x, z, shape: 'cylinder', radius, height, canopyRadius, variant });
const lamp = (n: number, x: number, z: number): Obstacle =>
  ({ id: `lamp-${n}`, kind: 'lamp', name: `Lamp ${n}`, x, z, shape: 'cylinder', radius: 0.05, height: 1.6, variant: n });
const bush = (n: number, x: number, z: number, r: number, h: number): Obstacle =>
  ({ id: `bush-${n}`, kind: 'bush', name: `Bush ${n}`, x, z, shape: 'cylinder', radius: r, height: h, soft: true, canopyRadius: r, variant: n });
const rock = (n: number, x: number, z: number, r: number, h: number): Obstacle =>
  ({ id: `rock-${n}`, kind: 'rock', name: `Rock ${n}`, x, z, shape: 'cylinder', radius: r, height: h, variant: n });

const AUTHORED_OBSTACLES: Obstacle[] = [
  tree('oak', 'Old oak', -9, -4.5, 0.28, 7.5, 3.4, 1),
  tree('birch', 'Birch', 5.5, -5.5, 0.13, 6.5, 1.8, 2),
  tree('apple', 'Apple tree', -5, 5, 0.16, 3.8, 2.2, 3),
  tree('spruce', 'Spruce', 12, 6.5, 0.2, 7, 1.7, 4),
  tree('maple', 'Young maple', 1.5, -2, 0.1, 4.2, 1.5, 5),

  lamp(1, -2.8, 7.2),
  lamp(2, -2.3, -1.4), // south edge of the dirt patch: lights the start area and the jump for night riding
  lamp(3, 8.2, 0.2),
  lamp(4, -7.0, -0.5),
  lamp(5, -11.5, 4.0),
  lamp(6, 3.5, -7.5),

  bush(1, -12.6, -8.6, 0.9, 1.2),
  bush(2, -6.0, -9.1, 0.8, 1.0),
  bush(3, 0.5, -9.2, 0.7, 0.9),
  bush(4, -13.0, 1.0, 1.0, 1.4),
  bush(5, 13.0, 2.5, 0.9, 1.2),
  bush(6, 8.5, 9.1, 1.0, 1.3),
  bush(7, -3.5, 1.5, 0.6, 0.8),
  bush(8, 4.8, 6.3, 0.7, 0.9),

  rock(1, 2.8, 4.6, 0.35, 0.3),
  rock(2, -8.0, 2.5, 0.45, 0.4),
  rock(3, 9.5, 3.5, 0.3, 0.25),

  { id: 'shed', kind: 'shed', name: 'Shed', x: 11.6, z: -7.8, shape: 'box', radius: 2.2, halfX: 1.6, halfZ: 1.4, rotY: 0, height: 2.4, variant: 1 },
];

/** Lamp posts just inside the fence of a custom garden (same spots as the designer's preview). */
function fenceLamps(def: GardenDef): Obstacle[] {
  if (def.lamps !== 'fence') return [];
  return fenceLampSpots(WORLD.width, WORLD.depth).map(({ x, z }, i) => ({
    id: `fence-lamp-${i + 1}`, kind: 'lamp' as const, name: `Lamp ${i + 1}`, x, z, shape: 'cylinder' as const,
    radius: 0.05, height: 1.6, variant: (i % 6) + 1,
  }));
}

/** Fixed obstacles: the car, particles and cameras collide with these. */
export const OBSTACLES: Obstacle[] = CUSTOM ? fenceLamps(CUSTOM) : AUTHORED_OBSTACLES;
const circuit = circuitById(GARDEN_ID);
if (circuit) {
  // Use the same trunks, collision shapes and foliage as the back garden.
  const species = ['apple', 'birch', 'maple', 'spruce'];
  circuit.trees.forEach(([x, z], i) => {
    const model = AUTHORED_OBSTACLES.find(o => o.id === species[i])!;
    OBSTACLES.push({ ...model, x, z, canopyRadius: Math.min(model.canopyRadius!, 1.8) });
  });
  circuit.bushes.forEach(([x, z, r], i) => OBSTACLES.push(bush(i + 1, x, z, r, r * 1.38)));
  circuit.rocks.forEach(([x, z, r], i) => OBSTACLES.push(rock(i + 1, x, z, r, r * 0.8)));
}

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

/** Gravel path from the garden gate (south) to the shed door (north-east). */
export const GRAVEL_PATH: Array<[number, number]> = CUSTOM ? [] : [
  [-2.0, 10.2], [-2.1, 7.5], [-0.8, 5.2], [1.8, 3.6], [5.5, 1.6], [8.6, -1.2], [10.4, -4.2], [11.0, -6.3],
];
export const GRAVEL_PATH_HALF_WIDTH = 0.6;
/** Gravel sitting area in the south-west corner. */
export const GRAVEL_AREA = CUSTOM ? { ...NOWHERE } : { x0: -13.7, x1: -8.6, z0: 6.3, z1: 9.7 };

/** Bare dirt patch (ellipse) — the obvious place to make a track. */
export const DIRT_PATCH = CUSTOM ? { x: 1e5, z: 1e5, rx: 0.01, rz: 0.01 } : { x: -4.0, z: -4.0, rx: 4.6, rz: 3.1 };
/** The main riding area (autopilot demos circle here): the dirt patch, or the middle of a custom garden. */
export const PLAY_AREA = CUSTOM
  ? { x: 0, z: 0, rx: Math.min(4.6, WORLD.width * 0.3), rz: Math.min(3.1, WORLD.depth * 0.3) }
  : { x: -4.0, z: -4.0, rx: 4.6, rz: 3.1 };
/** Flower beds along the north fence (slightly raised, dirt). */
export const FLOWER_BED = CUSTOM ? { ...NOWHERE, raise: 0 } : { x0: -13.8, x1: 7.0, z0: -9.95, z1: -8.5, raise: 0.06 };
/** Vegetable patch with ridged rows (dirt). */
export const VEG_PATCH = CUSTOM ? { ...NOWHERE, rowSpacing: 0.5, rowHeight: 0 } : { x0: 6.5, x1: 10.5, z0: 5.0, z1: 8.5, rowSpacing: 0.5, rowHeight: 0.045 };
/** Jump: smooth mound in the dirt patch. */
export const JUMP = CUSTOM ? { x: 1e5, z: 1e5, rx: 0.01, rz: 0.01, height: 0 } : { x: -1.8, z: -3.2, rx: 1.2, rz: 0.9, height: 0.28 };

const AUTHORED_OAK = AUTHORED_OBSTACLES.find((o) => o.id === 'oak')!;
const PUDDLE_DEPTH = 0.08;
const PUDDLE_DEF = { id: 'puddle-1', x: -5.6, z: -5.9, rx: 1.4, rz: 0.9, rot: 0.4, depth: 0.08 };

// ---- terrain functions -------------------------------------------------------------------------

function ellipseR(x: number, z: number, cx: number, cz: number, rx: number, rz: number, rot = 0): number {
  const dx = x - cx;
  const dz = z - cz;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const u = (dx * c + dz * s) / rx;
  const v = (-dx * s + dz * c) / rz;
  return Math.sqrt(u * u + v * v);
}

function rectInside(x: number, z: number, r: { x0: number; x1: number; z0: number; z1: number }, soft: number): number {
  const dx = Math.min(x - r.x0, r.x1 - x);
  const dz = Math.min(z - r.z0, r.z1 - z);
  return smoothstep(-soft, soft, Math.min(dx, dz));
}

/** Height without the puddle dip (used to place the water level). */
function authoredBaseNoPuddle(x: number, z: number): number {
  let h = 0;
  // gentle large-scale undulation
  h += 0.05 * Math.sin(x * 0.33 + 1.3) * Math.cos(z * 0.41 - 0.7);
  h += 0.035 * fbm2(x * 0.18, z * 0.18, 3, 11);
  // fine lumpiness (a real garden is never flat)
  h += 0.006 * fbm2(x * 1.7, z * 1.7, 2, 23);
  // dirt patch sits ~3 cm lower than the lawn (worn)
  const dp = ellipseR(x, z, DIRT_PATCH.x, DIRT_PATCH.z, DIRT_PATCH.rx, DIRT_PATCH.rz);
  h -= 0.03 * (1 - smoothstep(0.85, 1.1, dp));
  // jump mound (cosine bump)
  const jr = ellipseR(x, z, JUMP.x, JUMP.z, JUMP.rx, JUMP.rz, 0.2);
  if (jr < 1) h += JUMP.height * 0.5 * (1 + Math.cos(Math.PI * jr));
  // raised flower bed with a soft edge
  h += FLOWER_BED.raise * rectInside(x, z, FLOWER_BED, 0.08);
  // vegetable patch rows (ridges running east-west)
  const vp = rectInside(x, z, VEG_PATCH, 0.1);
  if (vp > 0) h += vp * VEG_PATCH.rowHeight * (0.5 + 0.5 * Math.cos((z - VEG_PATCH.z0) * ((2 * Math.PI) / VEG_PATCH.rowSpacing)));
  // slight rise towards the fence (soil heaped along the edges)
  const edge = Math.min(x - WORLD.minX, WORLD.maxX - x, z - WORLD.minZ, WORLD.maxZ - z);
  h += 0.04 * (1 - smoothstep(0, 0.6, edge));
  return h;
}

function puddleDip(x: number, z: number): number {
  const r = ellipseR(x, z, PUDDLE_DEF.x, PUDDLE_DEF.z, PUDDLE_DEF.rx, PUDDLE_DEF.rz, PUDDLE_DEF.rot);
  if (r >= 1) return 0;
  const t = 1 - r * r;
  return PUDDLE_DEF.depth * t * t;
}

/** Pristine ground surface height (m) at (x, z). */
export function baseHeightAt(x: number, z: number): number {
  return CUSTOM ? customBaseNoPuddle(x, z) - customPuddleDip(x, z) : authoredBaseNoPuddle(x, z) - puddleDip(x, z);
}

export const PUDDLES: Puddle[] = CUSTOM
  ? CUSTOM.puddles.map((p, i) => ({
      id: `puddle-${i + 1}`, x: p.x, z: p.z, rx: p.rx, rz: p.rz, rot: p.rot, depth: PUDDLE_DEPTH,
      level: customBaseNoPuddle(p.x, p.z) - 0.03,
    }))
  : [{ ...PUDDLE_DEF, level: authoredBaseNoPuddle(PUDDLE_DEF.x, PUDDLE_DEF.z) - 0.03 }];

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
  return CUSTOM ? customSurfaceAt(x, z, out) : authoredSurfaceAt(x, z, out);
}

function authoredSurfaceAt(x: number, z: number, out: SurfaceInit): SurfaceInit {
  const edgeNoise = 0.18 * fbm2(x * 1.3, z * 1.3, 3, 5);
  const fine = noise2(x * 6.0, z * 6.0, 9);

  // gravel: path + sitting area
  let dPath = 1e9;
  for (let i = 0; i + 1 < GRAVEL_PATH.length; i++) {
    const a = GRAVEL_PATH[i];
    const b = GRAVEL_PATH[i + 1];
    dPath = Math.min(dPath, distToSegment(x, z, a[0], a[1], b[0], b[1]));
  }
  const pathIn = 1 - smoothstep(GRAVEL_PATH_HALF_WIDTH - 0.08, GRAVEL_PATH_HALF_WIDTH + 0.12, dPath + edgeNoise * 0.25);
  const areaIn = rectInside(x, z, GRAVEL_AREA, 0.12);
  const gravelCover = Math.max(pathIn, areaIn);

  // dirt zones
  const dp = ellipseR(x, z, DIRT_PATCH.x, DIRT_PATCH.z, DIRT_PATCH.rx, DIRT_PATCH.rz) + edgeNoise;
  const dirtPatch = 1 - smoothstep(0.85, 1.05, dp);
  const bed = rectInside(x, z, FLOWER_BED, 0.1);
  const veg = rectInside(x, z, VEG_PATCH, 0.12);
  // worn ring under the oak (shade kills the lawn)
  const oak = AUTHORED_OAK;
  const oakD = Math.hypot(x - oak.x, z - oak.z) + edgeNoise * 2;
  const underOak = 1 - smoothstep(1.2, 2.4, oakD);
  // bare spots worn into the lawn along the fence
  const edge = Math.min(x - WORLD.minX, WORLD.maxX - x, z - WORLD.minZ, WORLD.maxZ - z);
  const fenceBare = (1 - smoothstep(0.05, 0.35, edge + edgeNoise * 0.3)) * 0.8;
  const dirt = Math.max(dirtPatch, bed, veg, underOak * 0.85, fenceBare);

  out.gravel = 0.035 * gravelCover * (0.85 + 0.15 * fine);
  out.grass = saturate((1 - dirt) * (1 - gravelCover) * (0.92 + 0.08 * fine));
  // loose soil: flower beds and veg patch are dug (loose), the dirt patch is fairly packed
  out.loose = clamp(0.003 + 0.012 * Math.max(bed, veg) + 0.003 * dirtPatch * (0.5 + 0.5 * fine), 0, 0.03) * (1 - out.grass);
  out.compaction = saturate(0.55 * dirtPatch + 0.15 * underOak + 0.6 * gravelCover - 0.4 * Math.max(bed, veg));
  out.wetness = authoredWetnessAt(x, z);
  return out;
}

/** Static moisture map 0..1 (puddle surroundings, shade under the oak). */
export function wetnessAt(x: number, z: number): number {
  return CUSTOM ? customWetnessAt(x, z) : authoredWetnessAt(x, z);
}

function authoredWetnessAt(x: number, z: number): number {
  let w = 0.12 + 0.05 * noise2(x * 0.7, z * 0.7, 31);
  const p = PUDDLES[0] ?? PUDDLE_DEF;
  const r = ellipseR(x, z, p.x, p.z, p.rx, p.rz, p.rot);
  w = Math.max(w, 1 - smoothstep(0.6, 1.6, r));
  const oak = AUTHORED_OAK;
  w = Math.max(w, 0.35 * (1 - smoothstep(1.0, 3.0, Math.hypot(x - oak.x, z - oak.z))));
  return saturate(w);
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

const g = (a: string, b: string, dir: -1 | 0 | 1 = 0) => {
  const oa = AUTHORED_OBSTACLES.find((o) => o.id === a)!;
  const ob = AUTHORED_OBSTACLES.find((o) => o.id === b)!;
  return { a: { x: oa.x, z: oa.z, anchor: a }, b: { x: ob.x, z: ob.z, anchor: b }, dir };
};

/** Built-in track: a clockwise-on-the-map loop around the garden, starting west out of the dirt patch. */
export const DEFAULT_TRACK: TrackDef = {
  id: 'default-garden-loop',
  name: 'Garden Loop',
  gates: [
    g('oak', 'lamp-4'), // start/finish, heading west out of the dirt patch
    g('rock-2', 'bush-4'), // heading south along the west lawn
    g('apple', 'lamp-1'), // heading east across the gravel path
    g('rock-1', 'bush-8'), // tight gap, heading east
    g('lamp-3', 'bush-5'), // heading north on the east lawn
    g('birch', 'lamp-6'), // heading west behind the birch, then back over the jump
  ],
};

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
