// Fast heightfield queries for the vehicle physics + the tyre footprint contact model.
//
// The tyre is a disc of radius r and width w. Its footprint is sampled on a grid (across the width x along the
// rolling direction). Each sample point lies on the tyre's circular profile; where it sinks below the live ground
// surface it produces a radial spring force along the LOCAL ground normal at that point. Summing those gives the
// contact force vector, the effective contact normal and the contact point. On a rut wall or a berm the samples
// on the higher side penetrate more and their normals lean towards the rut centre -> the net force pushes the
// tyre back into the rut: worn tracks steer the car. Leading samples hitting a step tilt the force backwards ->
// bumps and the bow wave in front of a sunk tyre slow the car.
import { GRID, WORLD } from '../core/config';

const NX = GRID.nx;
const NZ = GRID.nz;
const INV_CELL = 1 / GRID.cell;
const MIN_X = WORLD.minX;
const MIN_Z = WORLD.minZ;
const MAX_FX = NX - 1.001;
const MAX_FZ = NZ - 1.001;

/** Bilinear height of the live ground (identical to GroundSim.heightAt, inlined for speed). */
export function heightAt(H: Float32Array, x: number, z: number): number {
  let fx = (x - MIN_X) * INV_CELL - 0.5;
  let fz = (z - MIN_Z) * INV_CELL - 0.5;
  fx = fx < 0 ? 0 : fx > MAX_FX ? MAX_FX : fx;
  fz = fz < 0 ? 0 : fz > MAX_FZ ? MAX_FZ : fz;
  const i = fx | 0;
  const j = fz | 0;
  const tx = fx - i;
  const tz = fz - j;
  const k = j * NX + i;
  const a = H[k];
  const b = H[k + 1];
  const c = H[k + NX];
  const d = H[k + NX + 1];
  return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
}

/** Result of a gradient query (reused object). */
export interface HeightGrad {
  h: number;
  /** unit normal */
  nx: number;
  ny: number;
  nz: number;
}

/** Height + smooth normal (central differences over +-span; continuous because the surface is). */
export function heightNormal(H: Float32Array, x: number, z: number, span: number, out: HeightGrad): HeightGrad {
  out.h = heightAt(H, x, z);
  const gx = (heightAt(H, x + span, z) - heightAt(H, x - span, z)) / (2 * span);
  const gz = (heightAt(H, x, z + span) - heightAt(H, x, z - span)) / (2 * span);
  const inv = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
  out.nx = -gx * inv;
  out.ny = inv;
  out.nz = -gz * inv;
  return out;
}

/** Footprint contact output (reused per wheel). */
export interface FootprintContact {
  /** spring force vector sum (N, world) */
  fx: number;
  fy: number;
  fz: number;
  /** sum of sample spring force magnitudes (N) */
  sum: number;
  /** effective unit contact normal (direction of the force vector) */
  nx: number;
  ny: number;
  nz: number;
  /** force-weighted contact point on the ground (world) */
  px: number;
  py: number;
  pz: number;
  /** deepest normal penetration (m) */
  maxPen: number;
  /** samples in contact */
  count: number;
}

export function makeFootprintContact(): FootprintContact {
  return { fx: 0, fy: 0, fz: 0, sum: 0, nx: 0, ny: 1, nz: 0, px: 0, py: 0, pz: 0, maxPen: 0, count: 0 };
}

/** Footprint layout: offsets across the width (fraction of width) and along the rolling direction (fraction of r). */
const LAT = [-0.44, -0.15, 0.15, 0.44];
// rows reach +-72 deg around the rim: steps, rut ends and steep nose / tail landings meet the compliant rolling tyre
const LONG = [-0.95, -0.8, -0.58, -0.3, 0, 0.3, 0.58, 0.8, 0.95];
/**
 * Footprint tuning (mutable for tests). normalSpan: half-baseline (m) of the central-difference ground normal at each
 * sample: half a grid cell, so 6-8 cm wide rut walls keep their slope instead of being smeared over 4 cm.
 */
export const FOOTPRINT = { normalSpan: GRID.cell * 0.5 };
const MAX_PEN = 0.035;
const _g: HeightGrad = { h: 0, nx: 0, ny: 1, nz: 0 };

/**
 * Sample the tyre footprint against the heightfield.
 * (cx,cy,cz): wheel centre; (ux,uy,uz): wheel "up" (chassis up); (fx,fy,fz): wheel rolling direction;
 * (ax,ay,az): axle direction (right). kRow: radial stiffness of one footprint row (N/m); prog: progressive depth.
 * crown: how much higher (m) the tread shoulder (tyre edge) sits than the centre line (parabolic profile): a rounded
 * tyre settles into a rut like a ball in a groove and climbs its wall with a growing restoring force.
 */
export function sampleFootprint(
  H: Float32Array,
  cx: number, cy: number, cz: number,
  ux: number, uy: number, uz: number,
  fx: number, fy: number, fz: number,
  ax: number, ay: number, az: number,
  radius: number, width: number, kRow: number, prog: number, crown: number,
  out: FootprintContact,
): FootprintContact {
  out.fx = out.fy = out.fz = 0;
  out.sum = 0;
  out.px = out.py = out.pz = 0;
  out.maxPen = 0;
  out.count = 0;
  const kS = kRow / LAT.length;
  const invProg = 1 / prog;
  const span = FOOTPRINT.normalSpan;
  for (let j = 0; j < LONG.length; j++) {
    const s = LONG[j] * radius;
    const drop = Math.sqrt(radius * radius - s * s);
    // row centre on the tyre profile
    const rx = cx + fx * s - ux * drop;
    const ry = cy + fy * s - uy * drop;
    const rz = cz + fz * s - uz * drop;
    for (let k = 0; k < LAT.length; k++) {
      const a = LAT[k] * width;
      const lift = crown * 4 * LAT[k] * LAT[k];
      const px = rx + ax * a + ux * lift;
      const py = ry + ay * a + uy * lift;
      const pz = rz + az * a + uz * lift;
      const h = heightAt(H, px, pz);
      const dy = h - py;
      if (dy <= 0) continue;
      heightNormal(H, px, pz, span, _g);
      let pen = dy * _g.ny;
      if (pen > MAX_PEN) pen = MAX_PEN;
      const f = kS * pen * (1 + pen * invProg);
      out.fx += f * _g.nx;
      out.fy += f * _g.ny;
      out.fz += f * _g.nz;
      out.sum += f;
      out.px += f * px;
      out.py += f * h;
      out.pz += f * pz;
      if (pen > out.maxPen) out.maxPen = pen;
      out.count++;
    }
  }
  if (out.sum > 0) {
    const inv = 1 / out.sum;
    out.px *= inv;
    out.py *= inv;
    out.pz *= inv;
    const l = Math.sqrt(out.fx * out.fx + out.fy * out.fy + out.fz * out.fz);
    if (l > 1e-9) {
      out.nx = out.fx / l;
      out.ny = out.fy / l;
      out.nz = out.fz / l;
    } else {
      out.nx = 0;
      out.ny = 1;
      out.nz = 0;
    }
  }
  return out;
}

/** Static radial deflection (m) of the tyre on flat ground under `load` (N), consistent with sampleFootprint(). */
export function footprintStaticDeflection(load: number, radius: number, kRow: number, prog: number, crown: number): number {
  const kS = kRow / LAT.length;
  const force = (d: number): number => {
    let f = 0;
    for (let j = 0; j < LONG.length; j++) {
      const s = LONG[j] * radius;
      const rowLift = radius - Math.sqrt(radius * radius - s * s);
      for (let k = 0; k < LAT.length; k++) {
        let pen = d - rowLift - crown * 4 * LAT[k] * LAT[k];
        if (pen <= 0) continue;
        if (pen > MAX_PEN) pen = MAX_PEN;
        f += kS * pen * (1 + pen / prog);
      }
    }
    return f;
  };
  let lo = 0, hi = MAX_PEN;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    if (force(mid) < load) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}
