// The racing line of a track for the AI opponents: one smooth closed line through every gate's passage (crossed in
// the gate's direction), as straight and as wide-cornered as the garden allows — the out-in-out line of a racing
// driver — kept clear of trees, bushes, rocks, lamps, the shed and the fence. Owner: integration (opponents).
//
// Method: a dense closed polyline starts as Hermite curves from gate to gate (leaving and entering each gate along
// its crossing direction). It is then relaxed: each iteration takes a small step down the gradient of its bending
// energy (sum of squared second differences = curvature), evens out the spacing along the line, pushes points out of
// obstacle clearances and inside the fence, and puts every gate point back onto its passage (gate points slide along
// the passage, so the line uses the whole width of every gate). Between gates the garden is open, so the line
// swings as wide as obstacles allow. Finally it is resampled at STEP, with per-point curvature and the free lateral
// room on each side (for overtaking).
import { WORLD } from '../core/config';
import type { Gate, TrackDef } from '../core/types';
import { CAR_WIDTH, FENCE_INSET, gateNormal, gateOpening, inferDir, obstacleSurfaceDist, passageCentre } from '../track/trackGeom';
import { OBSTACLES, type Obstacle } from '../world/layout';

/** spacing of the final line (m) */
export const LINE_STEP = 0.25;
/** clearance of the car's centre line from obstacle bodies (m): half a car plus a margin */
const CLEAR = CAR_WIDTH * 0.5 + 0.16;
/** lateral room is measured with a smaller margin (overtaking may come closer to things than the line does) */
const ROOM_CLEAR = CAR_WIDTH * 0.5 + 0.06;
const ROOM_MAX = 2.5;
const ITERATIONS = 500;
/**
 * Tuning (tests): weight of the path-length term against the bending (curvature) term. Pure minimum curvature swings
 * very wide in open garden space; a real line trades a little curvature for a shorter way round.
 */
export const LINE_TUNE = { shorten: 0.13 };

export interface RacingLine {
  n: number;
  /** line points, unit tangents (direction of travel) */
  x: Float32Array;
  z: Float32Array;
  tx: Float32Array;
  tz: Float32Array;
  /** signed curvature (1/m), + = turning right (towards the right normal (-tz, tx)) */
  k: Float32Array;
  /** distance along the line (m) */
  s: Float32Array;
  length: number;
  /** free lateral room for the car's centre (m), to the right (+ offset) and to the left of the line point */
  right: Float32Array;
  left: Float32Array;
  /** line index where each gate is crossed */
  gateIdx: Int32Array;
}

interface GateInfo {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  nx: number;
  nz: number;
}

/** Usable passage of each gate (shrunk by the clearance) and its crossing direction. */
function gateInfos(gates: Gate[]): GateInfo[] {
  const out: GateInfo[] = [];
  const n = gates.length;
  for (let i = 0; i < n; i++) {
    const g = gates[i];
    const op = gateOpening(g);
    const len = op.length || 1;
    const m = CLEAR / len;
    let t0 = op.t0 + m;
    let t1 = op.t1 - m;
    if (t1 < t0) t0 = t1 = (op.t0 + op.t1) * 0.5;
    const ax = g.a.x + (g.b.x - g.a.x) * t0;
    const az = g.a.z + (g.b.z - g.a.z) * t0;
    const bx = g.a.x + (g.b.x - g.a.x) * t1;
    const bz = g.a.z + (g.b.z - g.a.z) * t1;
    // crossing direction: the gate's own, else inferred from its neighbours, else from the way to the next gate
    let dir = g.dir;
    if (dir === 0) dir = inferDir(gates, i);
    let nrm = gateNormal({ ...g, dir: dir === 0 ? 1 : dir }, { x: 0, z: 0 });
    if (dir === 0) {
      const c = passageCentre(g, { x: 0, z: 0 });
      const q = passageCentre(gates[(i + 1) % n], { x: 0, z: 0 });
      if ((q.x - c.x) * nrm.x + (q.z - c.z) * nrm.z < 0) nrm = { x: -nrm.x, z: -nrm.z };
    }
    out.push({ ax, az, bx, bz, nx: nrm.x, nz: nrm.z });
  }
  return out;
}

/** Obstacles with a precomputed reach for the quick reject. */
const near = (o: Obstacle): number => (o.shape === 'box' ? Math.hypot(o.halfX ?? o.radius, o.halfZ ?? o.radius) : o.radius) + CLEAR + 0.05;

/** Push (x, z) out of every obstacle's clearance `clear` and inside the fence. Writes into out. */
function clearPoint(x: number, z: number, clear: number, obs: Obstacle[], reach: Float32Array, out: { x: number; z: number }): void {
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 0; k < obs.length; k++) {
      const o = obs[k];
      const dx0 = x - o.x, dz0 = z - o.z;
      if (dx0 * dx0 + dz0 * dz0 > reach[k] * reach[k]) continue;
      const d = obstacleSurfaceDist(o, x, z);
      if (d >= clear) continue;
      // gradient of the distance (numerical: works for cylinders and yawed boxes alike)
      const e = 0.01;
      let gx = obstacleSurfaceDist(o, x + e, z) - obstacleSurfaceDist(o, x - e, z);
      let gz = obstacleSurfaceDist(o, x, z + e) - obstacleSurfaceDist(o, x, z - e);
      let gl = Math.hypot(gx, gz);
      if (gl < 1e-9) {
        gx = dx0;
        gz = dz0;
        gl = Math.hypot(gx, gz) || 1;
      }
      x += (gx / gl) * (clear - d);
      z += (gz / gl) * (clear - d);
    }
  }
  const m = FENCE_INSET + clear;
  out.x = Math.min(WORLD.maxX - m, Math.max(WORLD.minX + m, x));
  out.z = Math.min(WORLD.maxZ - m, Math.max(WORLD.minZ + m, z));
}

/** Build the racing line of a track (null for fewer than 2 gates). */
export function buildRacingLine(track: TrackDef): RacingLine | null {
  const gates = track.gates;
  if (gates.length < 2) return null;
  const G = gateInfos(gates);
  const obs = OBSTACLES;
  const reach = new Float32Array(obs.map(near));

  // ---- initial line: Hermite curves gate to gate --------------------------------------------------------------
  const px: number[] = [];
  const pz: number[] = [];
  const gateOf: number[] = []; // gate index for gate points, -1 for free points
  for (let i = 0; i < G.length; i++) {
    const A = G[i];
    const B = G[(i + 1) % G.length];
    const cx = (A.ax + A.bx) * 0.5, cz = (A.az + A.bz) * 0.5;
    const dx = (B.ax + B.bx) * 0.5, dz = (B.az + B.bz) * 0.5;
    const D = Math.max(1, Math.hypot(dx - cx, dz - cz));
    const T = D * 0.8;
    const m = Math.max(4, Math.ceil(D / 0.3));
    for (let k = 0; k < m; k++) {
      const t = k / m;
      const t2 = t * t, t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
      px.push(h00 * cx + h10 * T * A.nx + h01 * dx + h11 * T * B.nx);
      pz.push(h00 * cz + h10 * T * A.nz + h01 * dz + h11 * T * B.nz);
      gateOf.push(k === 0 ? i : -1);
    }
  }
  const n0 = px.length;
  const X = Float64Array.from(px);
  const Z = Float64Array.from(pz);
  const DX = new Float64Array(n0);
  const DZ = new Float64Array(n0);
  const tmp = { x: 0, z: 0 };
  const wrap = (i: number) => ((i % n0) + n0) % n0;

  // ---- relaxation ------------------------------------------------------------------------------------------
  for (let it = 0; it < ITERATIONS; it++) {
    // bending energy gradient (Jacobi)
    for (let i = 0; i < n0; i++) {
      const a = wrap(i - 2), b = wrap(i - 1), c = wrap(i + 1), d = wrap(i + 2);
      DX[i] = X[a] - 4 * X[b] + 6 * X[i] - 4 * X[c] + X[d];
      DZ[i] = Z[a] - 4 * Z[b] + 6 * Z[i] - 4 * Z[c] + Z[d];
    }
    const alpha = 0.045;
    const beta = LINE_TUNE.shorten;
    for (let i = 0; i < n0; i++) {
      // bending (fourth difference) down, length (second difference: towards the neighbours' middle) down
      const b = wrap(i - 1), c = wrap(i + 1);
      X[i] += -alpha * DX[i] + beta * ((X[b] + X[c]) * 0.5 - X[i]);
      Z[i] += -alpha * DZ[i] + beta * ((Z[b] + Z[c]) * 0.5 - Z[i]);
    }
    // even spacing: move free points along the local tangent towards the middle of their neighbours
    for (let i = 0; i < n0; i++) {
      if (gateOf[i] >= 0) continue;
      const b = wrap(i - 1), c = wrap(i + 1);
      let tx = X[c] - X[b], tz = Z[c] - Z[b];
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      const mx = (X[b] + X[c]) * 0.5 - X[i], mz = (Z[b] + Z[c]) * 0.5 - Z[i];
      const along = (mx * tx + mz * tz) * 0.4;
      X[i] += tx * along;
      Z[i] += tz * along;
    }
    // constraints: obstacles + fence for every point; gate points back onto their passage
    for (let i = 0; i < n0; i++) {
      clearPoint(X[i], Z[i], CLEAR, obs, reach, tmp);
      X[i] = tmp.x;
      Z[i] = tmp.z;
      const gi = gateOf[i];
      if (gi >= 0) {
        const g = G[gi];
        const ex = g.bx - g.ax, ez = g.bz - g.az;
        const l2 = ex * ex + ez * ez;
        let t = l2 > 1e-9 ? ((X[i] - g.ax) * ex + (Z[i] - g.az) * ez) / l2 : 0.5;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        X[i] = g.ax + ex * t;
        Z[i] = g.az + ez * t;
      }
    }
  }

  // ---- resample at LINE_STEP ------------------------------------------------------------------------------
  const cum = new Float64Array(n0 + 1);
  for (let i = 0; i < n0; i++) cum[i + 1] = cum[i] + Math.hypot(X[wrap(i + 1)] - X[i], Z[wrap(i + 1)] - Z[i]);
  const total = cum[n0];
  const n = Math.max(8, Math.round(total / LINE_STEP));
  const step = total / n;
  const x = new Float32Array(n), z = new Float32Array(n);
  let seg = 0;
  for (let k = 0; k < n; k++) {
    const sk = k * step;
    while (seg < n0 - 1 && cum[seg + 1] < sk) seg++;
    const l = cum[seg + 1] - cum[seg] || 1;
    const f = (sk - cum[seg]) / l;
    const a = seg, b = wrap(seg + 1);
    x[k] = X[a] + (X[b] - X[a]) * f;
    z[k] = Z[a] + (Z[b] - Z[a]) * f;
  }
  const gateIdx = new Int32Array(G.length);
  for (let i = 0; i < n0; i++) if (gateOf[i] >= 0) gateIdx[gateOf[i]] = Math.round(cum[i] / step) % n;

  // ---- tangents, curvature (over +-2 points, then smoothed), distance ------------------------------------------
  const tx = new Float32Array(n), tz = new Float32Array(n), k = new Float32Array(n), s = new Float32Array(n);
  const w = (i: number) => ((i % n) + n) % n;
  for (let i = 0; i < n; i++) {
    const ax = x[w(i + 1)] - x[w(i - 1)], az = z[w(i + 1)] - z[w(i - 1)];
    const l = Math.hypot(ax, az) || 1;
    tx[i] = ax / l;
    tz[i] = az / l;
    s[i] = i * step;
  }
  const kr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    // turning angle over 4 steps / arc length; sign: + when the tangent turns towards the right normal
    const a = w(i - 2), b = w(i + 2);
    const cross = tx[a] * tz[b] - tz[a] * tx[b];
    const dot = tx[a] * tx[b] + tz[a] * tz[b];
    kr[i] = Math.atan2(cross, dot) / (4 * step);
  }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = -2; j <= 2; j++) sum += kr[w(i + j)] * (3 - Math.abs(j));
    k[i] = sum / 9;
  }

  // ---- lateral room ----------------------------------------------------------------------------------------
  const right = new Float32Array(n), left = new Float32Array(n);
  const free = (px0: number, pz0: number): boolean => {
    const m = FENCE_INSET + ROOM_CLEAR;
    if (px0 < WORLD.minX + m || px0 > WORLD.maxX - m || pz0 < WORLD.minZ + m || pz0 > WORLD.maxZ - m) return false;
    for (let q = 0; q < obs.length; q++) {
      const o = obs[q];
      const ddx = px0 - o.x, ddz = pz0 - o.z;
      if (ddx * ddx + ddz * ddz > reach[q] * reach[q]) continue;
      if (obstacleSurfaceDist(o, px0, pz0) < ROOM_CLEAR) return false;
    }
    return true;
  };
  for (let i = 0; i < n; i++) {
    const rx = -tz[i], rz = tx[i];
    let r = 0;
    while (r < ROOM_MAX && free(x[i] + rx * (r + 0.1), z[i] + rz * (r + 0.1))) r += 0.1;
    let l = 0;
    while (l < ROOM_MAX && free(x[i] - rx * (l + 0.1), z[i] - rz * (l + 0.1))) l += 0.1;
    right[i] = r;
    left[i] = l;
  }
  // at the gates the passage limits the room (+- 2 points around the crossing)
  for (let gi = 0; gi < G.length; gi++) {
    const g = G[gi];
    const ext = (CLEAR - ROOM_CLEAR) / (Math.hypot(g.bx - g.ax, g.bz - g.az) || 1);
    const ax = g.ax - (g.bx - g.ax) * ext, az = g.az - (g.bz - g.az) * ext;
    const bx = g.bx + (g.bx - g.ax) * ext, bz = g.bz + (g.bz - g.az) * ext;
    for (let j = -2; j <= 2; j++) {
      const i = w(gateIdx[gi] + j);
      const rx = -tz[i], rz = tx[i];
      const oa = (ax - x[i]) * rx + (az - z[i]) * rz;
      const ob = (bx - x[i]) * rx + (bz - z[i]) * rz;
      right[i] = Math.min(right[i], Math.max(0, Math.max(oa, ob)));
      left[i] = Math.min(left[i], Math.max(0, -Math.min(oa, ob)));
    }
  }
  return { n, x, z, tx, tz, k, s, length: total, right, left, gateIdx };
}
