// Detour planner for the AI drivers: a way round a car that stops on (or blocks) the racing line, when simply moving
// sideways along the line does not fit (a car crossways, parked in a narrow gate, next to a tree, or the opponent has
// already nosed into it). A small hybrid A* over the car's own moves: arcs of the car's turning circle forwards and
// backwards (three-point turns come out of it), from where the car is to a stretch of the racing line past the
// blocker. Static obstacles come from a clearance field of the garden (built once per track); the other cars are
// rectangles at their current place. Gates are ignored: going round a gate somebody blocks is fine in a race for fun.
// Owner: opponents.
import { WORLD } from '../core/config';
import { FENCE_INSET, obstacleSurfaceDist } from '../track/trackGeom';
import { OBSTACLES } from '../world/layout';
import type { RacingLine } from './RacingLine';

/** clearance field cell (m) and the largest distance it stores (m) */
const CELL = 0.08;
const CAP = 0.8;
/** the car's footprint as three circles along its axis (forward offsets, m) and their radius (m) */
const CIRC = [-0.15, 0, 0.15];
const RAD = 0.235;
/** extra distance kept to obstacles / to other cars (m) */
const MARGIN_STATIC = 0.03;
const MARGIN_CAR = 0.07;
/** half-size of another car (m): a box, half-width and half-length (bumpers and wheels) */
const CAR_HW = 0.215;
const CAR_HL = 0.29;
/** search lattice: step length (m), heading bins, position cell (m) */
const STEP = 0.2;
const HBINS = 32;
const PCELL = 0.1;
/** search effort limits: expanded states, time (ms) */
const MAX_EXPAND = 6000;
const MAX_MS = 5;
/** a car that starts out touching something may move up to this far (m) while not getting any closer (getting out) */
const ESCAPE_LEN = 1.2;
/** cost factors: reversing, changing gear, steering */
const W_REV = 2.2;
const W_SWITCH = 0.9;
const W_STEER = 0.04;

/** Distance (m) from every cell centre to the nearest obstacle surface or the fence, capped at CAP. */
export class ClearanceField {
  readonly nx: number;
  readonly nz: number;
  readonly x0: number;
  readonly z0: number;
  readonly d: Float32Array;

  constructor() {
    this.x0 = WORLD.minX;
    this.z0 = WORLD.minZ;
    this.nx = Math.ceil((WORLD.maxX - WORLD.minX) / CELL);
    this.nz = Math.ceil((WORLD.maxZ - WORLD.minZ) / CELL);
    const d = (this.d = new Float32Array(this.nx * this.nz));
    for (let j = 0; j < this.nz; j++) {
      const z = this.z0 + (j + 0.5) * CELL;
      const fz = Math.min(z - WORLD.minZ, WORLD.maxZ - z) - FENCE_INSET;
      for (let i = 0; i < this.nx; i++) {
        const x = this.x0 + (i + 0.5) * CELL;
        const fx = Math.min(x - WORLD.minX, WORLD.maxX - x) - FENCE_INSET;
        d[j * this.nx + i] = Math.min(CAP, fx, fz);
      }
    }
    // each obstacle writes its distance into the cells it can reach
    for (const o of OBSTACLES) {
      const ext = (o.shape === 'box' ? Math.hypot(o.halfX ?? o.radius, o.halfZ ?? o.radius) : o.radius) + CAP;
      const i0 = Math.max(0, Math.floor((o.x - ext - this.x0) / CELL));
      const i1 = Math.min(this.nx - 1, Math.floor((o.x + ext - this.x0) / CELL));
      const j0 = Math.max(0, Math.floor((o.z - ext - this.z0) / CELL));
      const j1 = Math.min(this.nz - 1, Math.floor((o.z + ext - this.z0) / CELL));
      for (let j = j0; j <= j1; j++) {
        const z = this.z0 + (j + 0.5) * CELL;
        for (let i = i0; i <= i1; i++) {
          const k = j * this.nx + i;
          const s = obstacleSurfaceDist(o, this.x0 + (i + 0.5) * CELL, z);
          if (s < d[k]) d[k] = s;
        }
      }
    }
  }

  /** clearance (m) at a point (bilinear; negative inside an obstacle, -1 outside the garden) */
  at(x: number, z: number): number {
    const fx = (x - this.x0) / CELL - 0.5;
    const fz = (z - this.z0) / CELL - 0.5;
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    if (i < 0 || j < 0 || i >= this.nx - 1 || j >= this.nz - 1) return -1;
    const tx = fx - i, tz = fz - j;
    const k = j * this.nx + i;
    const d = this.d;
    return (d[k] * (1 - tx) + d[k + 1] * tx) * (1 - tz) + (d[k + this.nx] * (1 - tx) + d[k + this.nx + 1] * tx) * tz;
  }
}

/** Another car, as the planner sees it: centre and unit heading. */
export interface CarBox {
  x: number;
  z: number;
  hx: number;
  hz: number;
}

/** A planned way round: points every STEP metres, the gear (+1 forwards, -1 backwards) to drive towards each. */
export interface DetourPath {
  n: number;
  x: Float32Array;
  z: Float32Array;
  /** heading angle (rad; heading = (cos a, sin a)) at each point */
  a: Float32Array;
  dir: Int8Array;
  /** clearance to the other cars when planned (m; negative where the car started out touching one) */
  cm: Float32Array;
}

/** game time (s; Opponents.step advances it) and when the last search ran: searches are spread out, one per 40 ms
 * for all the cars, so two never land in the same frame */
export const planClock = { t: 0 };
let lastPlanAt = -1e9;
/** may a search run now? */
export function planSlotFree(): boolean {
  return planClock.t - lastPlanAt > 0.04 || planClock.t < lastPlanAt;
}

/** tests / tuning: what the last search did */
export const planInfo = { expanded: 0, startMargin: 0, found: false, window: 0, timedOut: false };

/** distance (m) from a point to a car's rectangle (negative inside) */
function boxDist(c: CarBox, x: number, z: number): number {
  const dx = x - c.x, dz = z - c.z;
  const lon = dx * c.hx + dz * c.hz;
  const lat = -dx * c.hz + dz * c.hx;
  const qx = Math.abs(lat) - CAR_HW, qz = Math.abs(lon) - CAR_HL;
  return Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0);
}

/** clearance (m) of the footprint at a pose to the cars (beyond the margin kept to them; Infinity without cars) */
function carMargin(cars: readonly CarBox[], px: number, pz: number, ax: number, az: number): number {
  let m = Infinity;
  for (const o of CIRC) {
    const cx = px + ax * o, cz = pz + az * o;
    for (const c of cars) {
      const t = boxDist(c, cx, cz) - RAD - MARGIN_CAR;
      if (t < m) m = t;
    }
  }
  return m;
}

/** what arcFree ran into: the index of the car in its `cars` (-1: an obstacle or nothing) */
export const arcHit = { car: -1 };

/**
 * How far (m, up to `dist`) the car can drive forwards from a pose along an arc of curvature k (1/m, + = right)
 * before its footprint touches a static obstacle, the fence or one of `cars` (or gets any closer, if it already
 * touches). arcHit tells which car.
 */
export function arcFree(field: ClearanceField, x: number, z: number, hx: number, hz: number, k: number, dist: number, cars: readonly CarBox[] = []): number {
  arcHit.car = -1;
  let a = Math.atan2(hz, hx);
  const step = 0.1;
  let prev = Infinity;
  for (let d = 0; d < dist; d += step) {
    const am = a + (k * step) / 2;
    x += Math.cos(am) * step;
    z += Math.sin(am) * step;
    a += k * step;
    const ax = Math.cos(a), az = Math.sin(a);
    let m = Infinity;
    let hit = -1;
    for (const o of CIRC) {
      const cx = x + ax * o, cz = z + az * o;
      const s = field.at(cx, cz) - RAD;
      if (s < m) {
        m = s;
        hit = -1;
      }
      for (let q = 0; q < cars.length; q++) {
        const t = boxDist(cars[q], cx, cz) - RAD;
        if (t < m) {
          m = t;
          hit = q;
        }
      }
    }
    if (m < -0.02 && m < prev - 0.002) {
      arcHit.car = hit;
      return d;
    }
    prev = m;
  }
  return dist;
}

/**
 * Is the path from point `from` to `to` still clear of the cars (one may have moved into it since it was planned)?
 * A little closer than planned is fine.
 */
export function pathClearOfCars(P: DetourPath, from: number, to: number, cars: readonly CarBox[]): boolean {
  for (let k = Math.max(0, from); k <= to && k < P.n; k++) {
    const m = carMargin(cars, P.x[k], P.z[k], Math.cos(P.a[k]), Math.sin(P.a[k]));
    if (m < Math.min(P.cm[k], 0) - 0.045) return false;
  }
  return true;
}

// ---- search state (shared by all planners: planning is synchronous) ----
let cap = 0;
let sx = new Float32Array(0), sz = new Float32Array(0), sa = new Float32Array(0), sg = new Float32Array(0);
let sf = new Float32Array(0), sL = new Float32Array(0), sM = new Float32Array(0);
let sPar = new Int32Array(0);
let sDir = new Int8Array(0), sK = new Int8Array(0);
let heap = new Int32Array(0);
let closed = new Uint8Array(0);

function ensure(n: number, cells: number): void {
  if (n > cap) {
    cap = n;
    sx = new Float32Array(n);
    sz = new Float32Array(n);
    sa = new Float32Array(n);
    sg = new Float32Array(n);
    sf = new Float32Array(n);
    sL = new Float32Array(n);
    sM = new Float32Array(n);
    sPar = new Int32Array(n);
    sDir = new Int8Array(n);
    sK = new Int8Array(n);
    heap = new Int32Array(n);
  }
  if (cells > closed.length) closed = new Uint8Array(cells);
  else closed.fill(0, 0, cells);
}

// ---- the heuristic: distance (m) to the goal for the car's centre round the obstacles (grid Dijkstra) ----
let hd = new Float32Array(0);
let blk = new Uint8Array(0);
let dq = new Int32Array(0);
let dk = new Float32Array(0);
let dn = 0;
function dpush(c: number, k: number): void {
  let i = dn++;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (dk[p] <= k) break;
    dq[i] = dq[p];
    dk[i] = dk[p];
    i = p;
  }
  dq[i] = c;
  dk[i] = k;
}
/** pops the cheapest cell; its key is left in dTop */
let dTop = 0;
function dpop(): number {
  const c = dq[0];
  dTop = dk[0];
  const lc = dq[--dn], lk = dk[dn];
  let i = 0;
  for (;;) {
    let ch = 2 * i + 1;
    if (ch >= dn) break;
    if (ch + 1 < dn && dk[ch + 1] < dk[ch]) ch++;
    if (dk[ch] >= lk) break;
    dq[i] = dq[ch];
    dk[i] = dk[ch];
    i = ch;
  }
  dq[i] = lc;
  dk[i] = lk;
  return c;
}

let hn = 0;
function push(i: number): void {
  let k = hn++;
  while (k > 0) {
    const p = (k - 1) >> 1;
    if (sf[heap[p]] <= sf[i]) break;
    heap[k] = heap[p];
    k = p;
  }
  heap[k] = i;
}
function pop(): number {
  const top = heap[0];
  const last = heap[--hn];
  let k = 0;
  for (;;) {
    let c = 2 * k + 1;
    if (c >= hn) break;
    if (c + 1 < hn && sf[heap[c + 1]] < sf[heap[c]]) c++;
    if (sf[heap[c]] >= sf[last]) break;
    heap[k] = heap[c];
    k = c;
  }
  heap[k] = last;
  return top;
}

/**
 * Plan from the car's pose (x, z, heading hx/hz) to the racing line between indices goalA and goalB (forwards
 * along the line), arriving roughly along the line. kMax: the tightest curvature the car can drive (1/m). cars: the
 * other cars to keep clear of. Returns null when there is no way (or the search gives up).
 */
export function planDetour(
  field: ClearanceField,
  line: RacingLine,
  x: number,
  z: number,
  hx: number,
  hz: number,
  goalA: number,
  goalB: number,
  kMax: number,
  cars: readonly CarBox[],
): DetourPath | null {
  const n = line.n;
  lastPlanAt = planClock.t;
  // the goal stretch (line points), its centre for the heuristic
  const gCount = ((goalB - goalA + n) % n) + 1;
  let gcx = 0, gcz = 0;
  for (let k = 0; k < gCount; k++) {
    const j = (goalA + k) % n;
    gcx += line.x[j];
    gcz += line.z[j];
  }
  gcx /= gCount;
  gcz /= gCount;
  const gHalf = (gCount * line.length) / n / 2;

  // search window: around the car and the goal
  const pad = 2.5;
  const wx0 = Math.min(x, gcx) - pad - gHalf, wx1 = Math.max(x, gcx) + pad + gHalf;
  const wz0 = Math.min(z, gcz) - pad - gHalf, wz1 = Math.max(z, gcz) + pad + gHalf;
  const cw = Math.ceil((wx1 - wx0) / PCELL), ch = Math.ceil((wz1 - wz0) / PCELL);
  if (cw * ch > 200 * 200) return null;
  ensure(MAX_EXPAND * 10 + 16, cw * ch * HBINS);

  // only the cars near the window matter
  const near: CarBox[] = [];
  for (const c of cars) if (c.x > wx0 - 1 && c.x < wx1 + 1 && c.z > wz0 - 1 && c.z < wz1 + 1) near.push(c);

  /** how far (m) the footprint at a pose is from touching anything (negative: overlapping) */
  const margin = (px: number, pz: number, ax: number, az: number): number => {
    let m = Infinity;
    for (const o of CIRC) {
      const cx = px + ax * o, cz = pz + az * o;
      const s = field.at(cx, cz) - RAD - MARGIN_STATIC;
      if (s < m) m = s;
      for (const c of near) {
        const t = boxDist(c, cx, cz) - RAD - MARGIN_CAR;
        if (t < m) m = t;
      }
    }
    return m;
  };
  const start = margin(x, z, hx, hz);

  const cell = (px: number, pz: number, a: number): number => {
    const i = Math.floor((px - wx0) / PCELL), j = Math.floor((pz - wz0) / PCELL);
    if (i < 0 || j < 0 || i >= cw || j >= ch) return -1;
    let b = Math.round((a / (Math.PI * 2)) * HBINS) % HBINS;
    if (b < 0) b += HBINS;
    return (j * cw + i) * HBINS + b;
  };
  const atGoal = (px: number, pz: number, a: number): boolean => {
    if (Math.hypot(px - gcx, pz - gcz) > gHalf + 0.4) return false;
    const ax = Math.cos(a), az = Math.sin(a);
    for (let k = 0; k < gCount; k++) {
      const j = (goalA + k) % n;
      const dx = px - line.x[j], dz = pz - line.z[j];
      if (dx * dx + dz * dz < 0.3 * 0.3 && ax * line.tx[j] + az * line.tz[j] > 0.8) return true;
    }
    return false;
  };
  // heuristic: shortest way for the car's centre to the goal stretch round everything (cells the centre cannot be in
  // are blocked), from a Dijkstra over the window's cells; where that is unknown (starting out touching something),
  // the straight distance plus a penalty
  const nc = cw * ch;
  if (hd.length < nc) {
    hd = new Float32Array(nc);
    blk = new Uint8Array(nc);
    dq = new Int32Array(nc * 8);
    dk = new Float32Array(nc * 8);
  }
  for (let j = 0; j < ch; j++) {
    const cz = wz0 + (j + 0.5) * PCELL;
    for (let i = 0; i < cw; i++) {
      const cx = wx0 + (i + 0.5) * PCELL;
      let b = field.at(cx, cz) < RAD + MARGIN_STATIC - 0.02;
      if (!b) for (const c of near) if (boxDist(c, cx, cz) < RAD + MARGIN_CAR - 0.02) b = true;
      blk[j * cw + i] = b ? 1 : 0;
      hd[j * cw + i] = Infinity;
    }
  }
  dn = 0;
  for (let k = 0; k < gCount; k++) {
    const j = (goalA + k) % n;
    const ci = Math.floor((line.x[j] - wx0) / PCELL), cj = Math.floor((line.z[j] - wz0) / PCELL);
    if (ci < 0 || cj < 0 || ci >= cw || cj >= ch) continue;
    const c = cj * cw + ci;
    if (blk[c] || hd[c] === 0) continue;
    hd[c] = 0;
    dpush(c, 0);
  }
  const D1 = PCELL, D2 = PCELL * Math.SQRT2;
  while (dn > 0) {
    const c = dpop();
    const k = dTop;
    if (k > hd[c]) continue;
    const ci = c % cw, cj = (c - ci) / cw;
    for (let oj = -1; oj <= 1; oj++) {
      const nj = cj + oj;
      if (nj < 0 || nj >= ch) continue;
      for (let oi = -1; oi <= 1; oi++) {
        const ni = ci + oi;
        if ((oi === 0 && oj === 0) || ni < 0 || ni >= cw) continue;
        const nb = nj * cw + ni;
        if (blk[nb]) continue;
        const nd = k + (oi !== 0 && oj !== 0 ? D2 : D1);
        if (nd < hd[nb]) {
          hd[nb] = nd;
          dpush(nb, nd);
        }
      }
    }
  }
  const h = (px: number, pz: number): number => {
    const i = Math.floor((px - wx0) / PCELL), j = Math.floor((pz - wz0) / PCELL);
    const d = i >= 0 && j >= 0 && i < cw && j < ch ? hd[j * cw + i] : Infinity;
    return (d < Infinity ? d : Math.max(0, Math.hypot(px - gcx, pz - gcz) - gHalf) + 3) * 1.3;
  };

  let count = 0;
  hn = 0;
  const a0 = Math.atan2(hz, hx);
  sx[0] = x;
  sz[0] = z;
  sa[0] = a0;
  sg[0] = 0;
  sf[0] = h(x, z);
  sL[0] = 0;
  sM[0] = start;
  sPar[0] = -1;
  sDir[0] = 0;
  sK[0] = 0;
  count = 1;
  push(0);
  let found = -1;
  let expanded = 0;
  const curv = [-1, -0.5, 0, 0.5, 1];
  const t0 = performance.now();
  let timedOut = false;
  while (hn > 0 && expanded < MAX_EXPAND) {
    if ((expanded & 127) === 127 && performance.now() - t0 > MAX_MS) {
      timedOut = true;
      break;
    }
    const cur = pop();
    const c0 = cell(sx[cur], sz[cur], sa[cur]);
    if (c0 >= 0) {
      if (closed[c0] && cur !== 0) continue;
      closed[c0] = 1;
    }
    expanded++;
    if (cur !== 0 && sDir[cur] > 0 && atGoal(sx[cur], sz[cur], sa[cur])) {
      found = cur;
      break;
    }
    for (const dir of [1, -1]) {
      for (let ki = 0; ki < curv.length; ki++) {
        const k = curv[ki] * kMax;
        // arc of length STEP in 2 sub-steps (collision checked at both)
        let px = sx[cur], pz = sz[cur], a = sa[cur];
        let ok = true;
        let m = 0;
        for (let sub = 0; sub < 2; sub++) {
          const ds = (STEP / 2) * dir;
          const am = a + (k * ds) / 2;
          px += Math.cos(am) * ds;
          pz += Math.sin(am) * ds;
          a += k * ds;
          m = margin(px, pz, Math.cos(a), Math.sin(a));
          // a car that already touches something may move a little as long as it does not get any closer (getting out)
          if (m < 0 && !(sL[cur] + STEP <= ESCAPE_LEN && m >= sM[cur] - 0.01)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        const c1 = cell(px, pz, a);
        if (c1 < 0 || closed[c1]) continue;
        if (count >= cap) break;
        let g = sg[cur] + STEP * (dir > 0 ? 1 : W_REV);
        if (sDir[cur] !== 0 && sDir[cur] !== dir) g += W_SWITCH;
        g += W_STEER * Math.abs(curv[ki] - sK[cur] / 2) + W_STEER * Math.abs(curv[ki]);
        // keep a little away from things when there is room
        if (m < 0.08) g += (0.08 - Math.max(m, -0.05)) * 1.5;
        const i = count++;
        sL[i] = sL[cur] + STEP;
        sM[i] = m;
        sx[i] = px;
        sz[i] = pz;
        sa[i] = a;
        sg[i] = g;
        sf[i] = g + h(px, pz);
        sPar[i] = cur;
        sDir[i] = dir;
        sK[i] = ki - 2;
        push(i);
      }
    }
  }
  planInfo.expanded = expanded;
  planInfo.startMargin = start;
  planInfo.found = found >= 0;
  planInfo.window = cw * ch;
  planInfo.timedOut = timedOut || expanded >= MAX_EXPAND;
  if (found < 0) return null;
  // walk back
  let len = 0;
  for (let i = found; i >= 0; i = sPar[i]) len++;
  const out: DetourPath = {
    n: len,
    x: new Float32Array(len),
    z: new Float32Array(len),
    a: new Float32Array(len),
    dir: new Int8Array(len),
    cm: new Float32Array(len),
  };
  let k = len - 1;
  for (let i = found; i >= 0; i = sPar[i], k--) {
    out.x[k] = sx[i];
    out.z[k] = sz[i];
    out.a[k] = sa[i];
    out.dir[k] = sDir[i];
    out.cm[k] = Math.min(10, carMargin(near, sx[i], sz[i], Math.cos(sa[i]), Math.sin(sa[i])));
  }
  out.dir[0] = out.dir[1] ?? 1;
  return out;
}
