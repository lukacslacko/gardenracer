// Fast heightfield queries for the vehicle physics + the tyre footprint contact model.
//
// The tyre is a disc of radius r and width w. Its footprint is sampled on a grid (across the width x along the
// rolling direction). Each sample point lies on the tyre's circular profile; where it sinks below the live ground
// surface it produces a radial spring force along the LOCAL ground normal at that point. Summing those gives the
// contact force vector, the effective contact normal and the contact point. On a rut wall or a berm the samples
// on the higher side penetrate more and their normals lean towards the rut centre -> the net force pushes the
// tyre back into the rut: worn tracks steer the car (with the sub-grid wall correction described at FOOTPRINT, a
// 7 mm rut from ~30 passes holds the car against ~2 deg of steer). Leading samples hitting a step tilt the force backwards ->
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

/**
 * Allocation-free height queries for the 1200 Hz loops. A double passed to or returned from a call the JIT does not
 * inline is boxed into a fresh heap number, and the footprint / hull contact loops make ~10^5 queries a second, so
 * they exchange coordinates and results through this scratch array instead of arguments:
 *   in:  HQ[0] = x, HQ[1] = z, HQ[2] = span (0: height only)
 *   out: HQ[3] = height (as heightAt); with span > 0 also HQ[4..6] = smooth normal (as heightNormal).
 */
export const HQ = new Float64Array(7);
const HQ_H = new Float64Array(5);
const HQ_DX = [0, 1, -1, 0, 0];
const HQ_DZ = [0, 0, 0, 1, -1];
export function heightQ(H: Float32Array): void {
  const x = HQ[0], z = HQ[1], span = HQ[2];
  const n = span > 0 ? 5 : 1;
  for (let q = 0; q < n; q++) {
    let fx = (x + HQ_DX[q] * span - MIN_X) * INV_CELL - 0.5;
    let fz = (z + HQ_DZ[q] * span - MIN_Z) * INV_CELL - 0.5;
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
    HQ_H[q] = (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  }
  HQ[3] = HQ_H[0];
  if (n > 1) {
    const gx = (HQ_H[1] - HQ_H[2]) / (2 * span);
    const gz = (HQ_H[3] - HQ_H[4]) / (2 * span);
    const inv = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
    HQ[4] = -gx * inv;
    HQ[5] = inv;
    HQ[6] = -gz * inv;
  }
}

/**
 * sampleFootprint inputs (one reused object; numeric fields, not call arguments, see HQ).
 * (cx,cy,cz): wheel centre; (ux,uy,uz): wheel "up" (chassis up); (fx,fy,fz): wheel rolling direction;
 * (ax,ay,az): axle direction (right). kRow: radial stiffness of one footprint row (N/m); prog: progressive depth.
 * crown: how much higher (m) the tread shoulder (tyre edge) sits than the centre line (parabolic profile): a rounded
 * tyre settles into a rut like a ball in a groove and climbs its wall with a growing restoring force.
 * hold: 0..1 share of the sub-grid wall gain that applies (wallHold(sideways speed); 1 = full).
 */
export interface FootprintQuery {
  cx: number; cy: number; cz: number;
  ux: number; uy: number; uz: number;
  fx: number; fy: number; fz: number;
  ax: number; ay: number; az: number;
  radius: number; width: number; kRow: number; prog: number; crown: number; hold: number;
  /**
   * Strength of rut walls / berms here: the most the contact normal may lean sideways (along the axle) relative to
   * the ground's slope across the whole footprint, as a fraction of the normal force (see FOOTPRINT.wallCap*).
   */
  wallCap: number;
}

export function makeFootprintQuery(): FootprintQuery {
  // non-integer initial values: the fields start out with a double representation (stores update in place)
  const v = 0.5;
  return {
    cx: v, cy: v, cz: v, ux: v, uy: v, uz: v, fx: v, fy: v, fz: v, ax: v, ay: v, az: v,
    radius: v, width: v, kRow: v, prog: v, crown: v, hold: v, wallCap: v,
  };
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
  /** sideways normal lean removed by the wall strength cap (debug) */
  capped: number;
}

export function makeFootprintContact(): FootprintContact {
  return { fx: 0, fy: 0, fz: 0, sum: 0, nx: 0, ny: 1, nz: 0, px: 0, py: 0, pz: 0, maxPen: 0, count: 0, capped: 0 };
}

/** Footprint layout: offsets across the width (fraction of width) and along the rolling direction (fraction of r). */
const LAT = [-0.44, -0.15, 0.15, 0.44];
// rows reach +-72 deg around the rim: steps, rut ends and steep nose / tail landings meet the compliant rolling tyre
const LONG = [-0.95, -0.8, -0.58, -0.3, 0, 0.3, 0.58, 0.8, 0.95];
/**
 * Footprint tuning (mutable for tests). normalSpan: half-baseline (m) of the central-difference ground normal at each
 * sample: half a grid cell, so 6-8 cm wide rut walls keep their slope instead of being smeared over 4 cm.
 *
 * wallGain / wallSlope / refSpan — sub-grid rut walls. A rut is pressed by the tyre itself, so its true cross-section
 * is the tyre's own crowned profile with steep shoulders. The 2 cm ground grid (bilinear) can only hold a smooth
 * 3-4 cell bowl whose walls are ~2-3x too shallow, which lets a tyre climb out of a 7-9 mm rut with ~1 deg of steer.
 * The lateral (axle-direction) slope each sample sees is therefore taken relative to the slope of the ground across
 * the whole footprint (central difference over +-refSpan) and that local part is scaled by up to wallGain; the gain
 * fades for local slopes beyond ~wallSlope, which the grid already resolves (deep ruts keep their real wall angle,
 * so a car can still steer out of a 3 cm mud rut). Uniform slopes, camber, undulation and the jump (all wider than
 * the tyre) are unaffected; only features narrower than the tyre (ruts, berms, wheelspin holes) push harder.
 * Longitudinal slopes (steps, bumps) are untouched.
 *
 * slideFade (m/s): the steep sub-grid wall is soil, not rock. A tyre sliding sideways across the ground (power slide,
 * drift, a slide across someone else's rut) shears / bulldozes it instead of being held by it, so the extra wall gain
 * fades with the wheel's sideways speed: hold = 1 / (1 + (v / slideFade)^2) (see sampleFootprint's wallHold). Without
 * this the rear tyres ride the front tyres' fresh 1-3 mm tracks like rails and a car on fresh dirt cannot slide.
 *
 * wallCapFirm / wallCapLoose: wall strength (see FootprintQuery.wallCap and the end of sampleFootprint) on packed soil
 * or turf vs on loose soil (>= 25 mm) or a gravel layer; VehiclePhysics blends them by the looseness under and beside
 * the tyre (where its berms are). capSpan: half-width (m) of the ground slope the wall lean is measured against (wider
 * than a groove plus its berms).
 */
export const FOOTPRINT = {
  normalSpan: GRID.cell * 0.5, wallGain: 2.8, wallSlope: 0.5, refSpan: 0.06, slideFade: 0.35,
  wallCapFirm: 1.0, wallCapLoose: 0.2, capSpan: 0.12,
};

/** Share (0..1) of the sub-grid rut wall gain that still holds a wheel moving sideways at `vSide` m/s. */
export function wallHold(vSide: number): number {
  const q = vSide / FOOTPRINT.slideFade;
  return 1 / (1 + q * q);
}
const MAX_PEN = 0.035;

/** Sample the tyre footprint (inputs: q, see FootprintQuery) against the heightfield into `out`. */
export function sampleFootprint(H: Float32Array, q: FootprintQuery, out: FootprintContact): FootprintContact {
  out.fx = out.fy = out.fz = 0;
  out.sum = 0;
  out.px = out.py = out.pz = 0;
  out.maxPen = 0;
  out.count = 0;
  out.capped = 0;
  const cx = q.cx, cy = q.cy, cz = q.cz;
  const ux = q.ux, uy = q.uy, uz = q.uz;
  const fx = q.fx, fy = q.fy, fz = q.fz;
  const ax = q.ax, ay = q.ay, az = q.az;
  const radius = q.radius, width = q.width, crown = q.crown;
  const kS = q.kRow / LAT.length;
  const invProg = 1 / q.prog;
  const span = FOOTPRINT.normalSpan;
  // horizontal axle direction for the sub-grid rut wall slope (skipped when the wheel lies nearly flat)
  const ahl = Math.sqrt(ax * ax + az * az);
  const gain = ahl > 0.5 ? (FOOTPRINT.wallGain - 1) * q.hold : 0;
  const invWall = 1 / FOOTPRINT.wallSlope;
  const ahx = gain !== 0 ? ax / ahl : 0;
  const ahz = gain !== 0 ? az / ahl : 0;
  let refSlope = NaN;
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
      // ground height at the sample (heightAt, written out: the hottest query, 36 per wheel and substep)
      let gx0 = (px - MIN_X) * INV_CELL - 0.5;
      let gz0 = (pz - MIN_Z) * INV_CELL - 0.5;
      gx0 = gx0 < 0 ? 0 : gx0 > MAX_FX ? MAX_FX : gx0;
      gz0 = gz0 < 0 ? 0 : gz0 > MAX_FZ ? MAX_FZ : gz0;
      const ci = gx0 | 0;
      const cj = gz0 | 0;
      const ctx = gx0 - ci;
      const ctz = gz0 - cj;
      const ck = cj * NX + ci;
      const ha = H[ck];
      const hb = H[ck + 1];
      const hc = H[ck + NX];
      const hd = H[ck + NX + 1];
      const h = (ha + (hb - ha) * ctx) * (1 - ctz) + (hc + (hd - hc) * ctx) * ctz;
      const dy = h - py;
      if (dy <= 0) continue;
      HQ[0] = px;
      HQ[1] = pz;
      HQ[2] = span;
      heightQ(H);
      let nx = HQ[4], ny = HQ[5], nz = HQ[6];
      let pen = dy * ny;
      if (pen > MAX_PEN) pen = MAX_PEN;
      const f = kS * pen * (1 + pen * invProg);
      if (gain !== 0) {
        if (refSlope !== refSlope) {
          // lateral ground slope across the whole footprint (below the wheel centre)
          const qx = cx - ux * radius, qz = cz - uz * radius;
          const d = FOOTPRINT.refSpan;
          HQ[2] = 0;
          HQ[0] = qx + ahx * d;
          HQ[1] = qz + ahz * d;
          heightQ(H);
          const hp = HQ[3];
          HQ[0] = qx - ahx * d;
          HQ[1] = qz - ahz * d;
          heightQ(H);
          refSlope = (hp - HQ[3]) / (2 * d);
        }
        // height gradient at the sample from its normal; its local lateral part is scaled by up to wallGain
        const inv = 1 / ny;
        let gx = -nx * inv, gz = -nz * inv;
        const sl = gx * ahx + gz * ahz - refSlope;
        const qq = sl * invWall;
        const dl = (gain * sl) / (1 + qq * qq);
        gx += dl * ahx;
        gz += dl * ahz;
        const l = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
        nx = -gx * l;
        ny = l;
        nz = -gz * l;
      }
      out.fx += f * nx;
      out.fy += f * ny;
      out.fz += f * nz;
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
    // Rut walls and berms are soil, not rock: the sideways lean of the contact normal beyond the ground's slope across
    // the footprint (what a wall / berm adds) is limited by the wall's strength. Loose gravel or soil pushed up by
    // the tyres yields long before it could hold a tyre with a sideways force near the load (that rigid-wall push
    // made the rear tyres ride the front tyres' gravel grooves like rails and tripped slides on rutted ground).
    if (ahl > 0.5) {
      const hx = ax / ahl, hz = az / ahl;
      const qx = cx - ux * radius, qz = cz - uz * radius;
      const d = FOOTPRINT.capSpan;
      HQ[2] = 0;
      HQ[0] = qx + hx * d;
      HQ[1] = qz + hz * d;
      heightQ(H);
      const hp = HQ[3];
      HQ[0] = qx - hx * d;
      HQ[1] = qz - hz * d;
      heightQ(H);
      const wideSlope = (hp - HQ[3]) / (2 * d);
      const nRef = -wideSlope / Math.sqrt(1 + wideSlope * wideSlope);
      const ex = out.nx * hx + out.nz * hz - nRef;
      const cap = q.wallCap;
      if (ex > cap || ex < -cap) {
        const shift = ex > 0 ? ex - cap : ex + cap;
        let nx = out.nx - hx * shift, nz = out.nz - hz * shift;
        const ny = out.ny;
        const il = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
        nx *= il;
        out.nx = nx;
        out.ny = ny * il;
        out.nz = nz * il;
        out.capped = shift;
      } else out.capped = 0;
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
