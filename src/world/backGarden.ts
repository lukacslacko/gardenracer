// Original procedural garden. Keep its geometry independent of the currently loaded world
// so the designer can sample it into editable paint and height layers from any other garden.
import { clamp, distToSegment, fbm2, noise2, saturate, smoothstep } from '../core/math';
import { BACK_GARDEN_ID, encodeHeights, encodePaint, encodeSoft, PAINT, PAINT_CELL, paintDims, SOFT_NORMAL, type GardenDef } from './gardenDef';
import type { Obstacle, SurfaceInit } from './layout';
import type { SceneryKind } from './scenery';

const width = 28, depth = 20;
const edgeDistance = (x: number, z: number) => Math.min(width / 2 - Math.abs(x), depth / 2 - Math.abs(z));

const tree = (id: string, name: string, x: number, z: number, radius: number, height: number, canopyRadius: number, variant: number): Obstacle =>
  ({ id, kind: 'tree', name, x, z, shape: 'cylinder', radius, height, canopyRadius, variant });
export const lamp = (n: number, x: number, z: number): Obstacle =>
  ({ id: `lamp-${n}`, kind: 'lamp', name: `Lamp ${n}`, x, z, shape: 'cylinder', radius: 0.05, height: 1.6, variant: n });
export const bush = (n: number, x: number, z: number, r: number, h: number): Obstacle =>
  ({ id: `bush-${n}`, kind: 'bush', name: `Bush ${n}`, x, z, shape: 'cylinder', radius: r, height: h, soft: true, canopyRadius: r, variant: n });
export const rock = (n: number, x: number, z: number, r: number, h: number): Obstacle =>
  ({ id: `rock-${n}`, kind: 'rock', name: `Rock ${n}`, x, z, shape: 'cylinder', radius: r, height: h, variant: n });

export const AUTHORED_OBSTACLES: Obstacle[] = [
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

/** Gravel path from the garden gate (south) to the shed door (north-east). */
export const GRAVEL_PATH: Array<[number, number]> = [
  [-2.0, 10.2], [-2.1, 7.5], [-0.8, 5.2], [1.8, 3.6], [5.5, 1.6], [8.6, -1.2], [10.4, -4.2], [11.0, -6.3],
];
export const GRAVEL_PATH_HALF_WIDTH = 0.6;
/** Gravel sitting area in the south-west corner. */
export const GRAVEL_AREA = { x0: -13.7, x1: -8.6, z0: 6.3, z1: 9.7 };

/** Bare dirt patch (ellipse) — the obvious place to make a track. */
export const DIRT_PATCH = { x: -4.0, z: -4.0, rx: 4.6, rz: 3.1 };
/** Flower beds along the north fence (slightly raised, dirt). */
export const FLOWER_BED = { x0: -13.8, x1: 7.0, z0: -9.95, z1: -8.5, raise: 0.06 };
/** Vegetable patch with ridged rows (dirt). */
export const VEG_PATCH = { x0: 6.5, x1: 10.5, z0: 5.0, z1: 8.5, rowSpacing: 0.5, rowHeight: 0.045 };
/** Jump: smooth mound in the dirt patch. */
export const JUMP = { x: -1.8, z: -3.2, rx: 1.2, rz: 0.9, height: 0.28 };

const AUTHORED_OAK = AUTHORED_OBSTACLES.find((o) => o.id === 'oak')!;
export const PUDDLE_DEF = { id: 'puddle-1', x: -5.6, z: -5.9, rx: 1.4, rz: 0.9, rot: 0.4, depth: 0.08 };

export function ellipseR(x: number, z: number, cx: number, cz: number, rx: number, rz: number, rot = 0): number {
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
export function authoredBaseNoPuddle(x: number, z: number): number {
  let h = 0;
  // gentle large-scale undulation
  h += 0.05 * Math.sin(x * 0.33 + 1.3) * Math.cos(z * 0.41 - 0.7);
  h += 0.035 * fbm2(x * 0.18, z * 0.18, 3, 11);
  // fine lumpiness (a real garden is never flat)
  h += 0.006 * fbm2(x * 1.7, z * 1.7, 2, 23);
  return h + relief(x, z) + 0.04 * (1 - smoothstep(0, 0.6, edgeDistance(x, z)));
}

// Features baked into the height layer when copying into the designer.
function relief(x: number, z: number): number {
  let h = 0;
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
  return h;
}

export function authoredSurfaceAt(x: number, z: number, out: SurfaceInit): SurfaceInit {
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
  const edge = edgeDistance(x, z);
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

export function authoredWetnessAt(x: number, z: number): number {
  let w = 0.12 + 0.05 * noise2(x * 0.7, z * 0.7, 31);
  const p = PUDDLE_DEF;
  const r = ellipseR(x, z, p.x, p.z, p.rx, p.rz, p.rot);
  w = Math.max(w, 1 - smoothstep(0.6, 1.6, r));
  const oak = AUTHORED_OAK;
  w = Math.max(w, 0.35 * (1 - smoothstep(1.0, 3.0, Math.hypot(x - oak.x, z - oak.z))));
  return saturate(w);
}

export function editableBackGarden(): GardenDef {
  const { w, h } = paintDims(width, depth);
  const paint = new Uint8Array(w * h);
  const heights = new Int16Array(w * h);
  const soft = new Uint8Array(w * h).fill(SOFT_NORMAL);
  const sample: SurfaceInit = { grass: 0, gravel: 0, loose: 0, compaction: 0, wetness: 0 };
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const x = (i + 0.5) * PAINT_CELL - width / 2, z = (j + 0.5) * PAINT_CELL - depth / 2;
      const k = j * w + i;
      authoredSurfaceAt(x, z, sample);
      paint[k] = sample.gravel > 0.016 ? PAINT.gravel : sample.grass > 0.5 ? PAINT.grass : PAINT.dirt;
      if (sample.loose > 0.01) soft[k] = 15;
      // Painted dirt already sits 2 cm below grass. The garden adds bumps and the pond at load.
      heights[k] = Math.round(1000 * relief(x, z)) + (paint[k] === PAINT.dirt ? 20 : 0);
    }
  }
  const { x, z, rx, rz, rot } = PUDDLE_DEF;
  return {
    id: BACK_GARDEN_ID, name: 'Back garden', version: 1, width, depth, updated: 0,
    paint: encodePaint(paint), soft: encodeSoft(soft), heights: encodeHeights(heights),
    lamps: 'none', bumpiness: 1, cones: [], puddles: [{ x, z, rx, rz, rot }],
    scenery: AUTHORED_OBSTACLES.map(o => ({
      id: o.id, kind: (o.kind === 'tree' ? o.id : o.kind) as SceneryKind, x: o.x, z: o.z,
      radius: o.kind === 'bush' || o.kind === 'rock' ? o.radius : undefined,
    })),
  };
}
