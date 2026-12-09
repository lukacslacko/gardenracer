// Polycarbonate body shell of the RC truggy: a loft of analytic cross-sections (side-pod superellipse smoothly
// merged with a cab "greenhouse"), plus the window glass and the rear wing. UVs are body coordinates:
//   u = (z - Z0) / (Z1 - Z0)          (along the car, nose -> tail)
//   v = V_MID + s / (2 * S_MAX) * V_SPAN   (s = signed arc length from the top centre line, + = right side)
// so the livery painter (modelTextures.ts) can draw directly in metres. Owner: car-model.
import * as THREE from 'three';

export const SHELL_Z0 = -0.252;
export const SHELL_Z1 = 0.152;
/** max half arc length (top centre -> trim) over all stations; fixed so the texture layout is stable */
export const S_MAX = 0.215;
/** texture band used by the shell (v range); below it lives the wing */
export const SHELL_V0 = 0.2;
export const SHELL_V1 = 1.0;
export const WING_V0 = 0.0;
export const WING_V1 = 0.185;

const PROFILE_N = 105; // points per cross-section (odd: centre vertex)
const STATIONS = 78;
const DENSE = 900;

type Keys = Array<[number, number]>;

/** Monotone cubic (Fritsch–Carlson) interpolation through key points (z sorted). Clamped outside. */
class Spline {
  private readonly xs: number[];
  private readonly ys: number[];
  private readonly ms: number[];
  constructor(keys: Keys) {
    this.xs = keys.map((k) => k[0]);
    this.ys = keys.map((k) => k[1]);
    const n = keys.length;
    const d: number[] = [];
    for (let i = 0; i < n - 1; i++) d.push((this.ys[i + 1] - this.ys[i]) / (this.xs[i + 1] - this.xs[i]));
    const m: number[] = new Array(n).fill(0);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (d[i] === 0) {
        m[i] = 0;
        m[i + 1] = 0;
        continue;
      }
      const a = m[i] / d[i], b = m[i + 1] / d[i];
      const h = a * a + b * b;
      if (h > 9) {
        const t = 3 / Math.sqrt(h);
        m[i] = t * a * d[i];
        m[i + 1] = t * b * d[i];
      }
    }
    this.ms = m;
  }
  at(x: number): number {
    const xs = this.xs, n = xs.length;
    if (x <= xs[0]) return this.ys[0];
    if (x >= xs[n - 1]) return this.ys[n - 1];
    let i = 0;
    while (i < n - 2 && x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i];
    const t = (x - xs[i]) / h;
    const t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * this.ys[i] + (t3 - 2 * t2 + t) * h * this.ms[i] +
      (-2 * t3 + 3 * t2) * this.ys[i + 1] + (t3 - t2) * h * this.ms[i + 1];
  }
}

// ---- shape design (metres, chassis frame; z forward is negative) ----------------------------------
const W = new Spline([
  [-0.252, 0.032], [-0.225, 0.049], [-0.19, 0.053], [-0.155, 0.055], [-0.132, 0.064], [-0.112, 0.084],
  [-0.09, 0.108], [-0.062, 0.124], [0.04, 0.127], [0.075, 0.122], [0.11, 0.108], [0.152, 0.088],
]);
const YT = new Spline([
  [-0.252, -0.004], [-0.2, -0.007], [-0.14, -0.012], [-0.1, -0.02], [0.09, -0.02], [0.152, -0.01],
]);
const HD = new Spline([
  [-0.252, -0.0025], [-0.244, 0.016], [-0.232, 0.033], [-0.21, 0.049], [-0.17, 0.06], [-0.135, 0.066], [-0.11, 0.058],
  [-0.07, 0.046], [0.05, 0.046], [0.1, 0.056], [0.152, 0.06],
]);
const CAB_H = new Spline([
  [-0.14, 0.04], [-0.118, 0.076], [-0.1, 0.089], [-0.075, 0.105], [-0.05, 0.118], [-0.028, 0.1245],
  [0.012, 0.126], [0.04, 0.122], [0.07, 0.108], [0.1, 0.09], [0.128, 0.075], [0.152, 0.068],
]);
const CAB_W = new Spline([
  [-0.14, 0.046], [-0.115, 0.067], [-0.085, 0.076], [-0.03, 0.078], [0.04, 0.078], [0.09, 0.073], [0.152, 0.06],
]);
const LOW_N = new Spline([[-0.252, 2.3], [-0.15, 2.7], [-0.09, 4.6], [0.152, 4.4]]);
const LOW_M = new Spline([[-0.252, 2.0], [-0.15, 2.2], [-0.09, 3.0], [0.152, 2.8]]);
const CAB_P = new Spline([[-0.14, 2.4], [-0.08, 3.8], [0.06, 3.8], [0.152, 3.0]]);
const CAB_Q = 1.35;
const BLEND_K = 0.016;
/** first z of the cab greenhouse (there it is still well inside the nose: no seam) */
const CAB_Z0 = -0.14;

/** front/back edges of the windscreen + side windows (z) */
export const WINDSCREEN = { z0: -0.114, z1: -0.044, pillar: 0.0068 };
export const SIDE_WINDOW = { z0: -0.101, z1: 0.064, top: 0.0055, bottom: 0.0045 };
export const REAR_WINDOW = { z0: 0.062, z1: 0.106, halfX: 0.036 };

function smax(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + h * h * k * 0.25;
}

export interface Station {
  z: number;
  /** profile points from left trim (index 0) to right trim (index N-1) */
  x: Float64Array;
  y: Float64Array;
  /** signed arc length from the top centre */
  s: Float64Array;
  /** right-half arc length of features */
  sRoofEdge: number;
  sBelt: number;
  sTrim: number;
  halfW: number;
  trimY: number;
}

const _dx = new Float64Array(DENSE + 1);
const _dy = new Float64Array(DENSE + 1);
const _ds = new Float64Array(DENSE + 1);
const _cab = new Float64Array(DENSE + 1);
const _low = new Float64Array(DENSE + 1);

/** Cross-section at z (exact analytic evaluation; used for stations and arbitrary queries). */
export function stationAt(z: number, n = PROFILE_N): Station {
  const w = W.at(z), yt = YT.at(z), hd = HD.at(z);
  const ln = LOW_N.at(z), lm = LOW_M.at(z);
  const ch = CAB_H.at(z), cw = CAB_W.at(z), cp = CAB_P.at(z);
  const cabBase = yt + (hd - yt) * 0.35;
  // the greenhouse only exists from the cowl back (its splines clamp outside their keys, which would otherwise leave
  // a 4 cm arch standing open at the nose tip)
  const hasCab = z >= CAB_Z0;
  // dense right half: x from 0 to w with sin spacing (dense near the vertical side)
  for (let i = 0; i <= DENSE; i++) {
    const t = i / DENSE;
    const x = w * Math.sin((t * Math.PI) / 2);
    const u = Math.min(x / w, 1);
    const low = yt + (hd - yt) * Math.pow(Math.max(1 - Math.pow(u, ln), 0), 1 / lm);
    let cab = -1;
    if (hasCab && x < cw) {
      const uc = x / cw;
      cab = cabBase + (ch - cabBase) * Math.pow(Math.max(1 - Math.pow(uc, cp), 0), 1 / CAB_Q);
    }
    _low[i] = low;
    _cab[i] = cab;
    _dx[i] = x;
    _dy[i] = cab > 0 ? smax(low, cab, BLEND_K) : low;
  }
  _dy[DENSE] = yt;
  _ds[0] = 0;
  for (let i = 1; i <= DENSE; i++) _ds[i] = _ds[i - 1] + Math.hypot(_dx[i] - _dx[i - 1], _dy[i] - _dy[i - 1]);
  const total = _ds[DENSE];
  // features (right half)
  let sRoofEdge = 0, sBelt = total * 0.5;
  let foundRoof = false, foundBelt = false;
  for (let i = 1; i <= DENSE; i++) {
    const slope = (_dy[i] - _dy[i - 1]) / Math.max(_dx[i] - _dx[i - 1], 1e-9);
    if (!foundRoof && slope < -0.9 && _cab[i] > _low[i]) {
      sRoofEdge = _ds[i];
      foundRoof = true;
    }
    if (!foundBelt && _cab[i] <= _low[i]) {
      sBelt = _ds[i];
      foundBelt = true;
    }
  }
  if (!foundRoof) sRoofEdge = sBelt;
  const half = (n - 1) / 2;
  const xs = new Float64Array(n), ys = new Float64Array(n), ss = new Float64Array(n);
  let j = 0;
  for (let k = 0; k <= half; k++) {
    const target = (k / half) * total;
    while (j < DENSE - 1 && _ds[j + 1] < target) j++;
    const f = (target - _ds[j]) / Math.max(_ds[j + 1] - _ds[j], 1e-12);
    const x = _dx[j] + (_dx[j + 1] - _dx[j]) * f;
    const y = _dy[j] + (_dy[j + 1] - _dy[j]) * f;
    xs[half + k] = x;
    ys[half + k] = y;
    ss[half + k] = target;
    xs[half - k] = -x;
    ys[half - k] = y;
    ss[half - k] = -target;
  }
  return { z, x: xs, y: ys, s: ss, sRoofEdge, sBelt, sTrim: total, halfW: w, trimY: yt };
}

/** Point on the right side of the shell surface at (z, s) — s = arc length from the top centre (>= 0). */
export function surfacePoint(z: number, s: number, out: THREE.Vector3): THREE.Vector3 {
  const st = stationAt(z, 241);
  const half = 120;
  const sAbs = Math.min(Math.abs(s), st.sTrim);
  let k = half;
  while (k < st.s.length - 2 && st.s[k + 1] < sAbs) k++;
  const f = (sAbs - st.s[k]) / Math.max(st.s[k + 1] - st.s[k], 1e-12);
  const x = st.x[k] + (st.x[k + 1] - st.x[k]) * f;
  return out.set(s < 0 ? -x : x, st.y[k] + (st.y[k + 1] - st.y[k]) * f, z);
}

/** Arc length on the right side at height y below the belt (side pods / nose side), measured downward. */
export function sAtSideY(z: number, y: number): number {
  const st = stationAt(z, 241);
  for (let k = st.s.length - 1; k > 120; k--) {
    if (st.y[k - 1] >= y && st.y[k] <= y) {
      const f = (st.y[k - 1] - y) / Math.max(st.y[k - 1] - st.y[k], 1e-12);
      return st.s[k - 1] + (st.s[k] - st.s[k - 1]) * f;
    }
  }
  return st.sTrim;
}

/** Arc length on the right half at lateral position x (top view). */
export function sAtX(z: number, x: number): number {
  const st = stationAt(z, 241);
  for (let k = 121; k < st.s.length; k++) {
    if (st.x[k] >= x) {
      const f = (x - st.x[k - 1]) / Math.max(st.x[k] - st.x[k - 1], 1e-12);
      return st.s[k - 1] + (st.s[k] - st.s[k - 1]) * f;
    }
  }
  return st.sTrim;
}

export function uOf(z: number): number {
  return (z - SHELL_Z0) / (SHELL_Z1 - SHELL_Z0);
}
export function vOf(s: number): number {
  return SHELL_V0 + (0.5 + s / (2 * S_MAX)) * (SHELL_V1 - SHELL_V0);
}

export interface ShellData {
  stations: Station[];
  geometry: THREE.BufferGeometry;
}

/** Shell surface geometry (indexed grid, smooth normals, body-coordinate UVs). */
export function buildShell(): ShellData {
  const stations: Station[] = [];
  for (let i = 0; i < STATIONS; i++) {
    // slightly denser towards the nose and the windscreen
    const t = i / (STATIONS - 1);
    const z = SHELL_Z0 + (SHELL_Z1 - SHELL_Z0) * (t - 0.06 * Math.sin(t * Math.PI * 2));
    stations.push(stationAt(z));
  }
  const n = PROFILE_N;
  const pos = new Float32Array(STATIONS * n * 3);
  const uv = new Float32Array(STATIONS * n * 2);
  for (let i = 0; i < STATIONS; i++) {
    const st = stations[i];
    for (let k = 0; k < n; k++) {
      const o = i * n + k;
      pos[o * 3] = st.x[k];
      pos[o * 3 + 1] = st.y[k];
      pos[o * 3 + 2] = st.z;
      uv[o * 2] = uOf(st.z);
      uv[o * 2 + 1] = vOf(st.s[k]);
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < STATIONS - 1; i++) {
    for (let k = 0; k < n - 1; k++) {
      const a = i * n + k, b = a + 1, c = a + n, d = c + 1;
      // outward normals: stations go towards +z, profile goes left->right over the top
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return { stations, geometry: g };
}

/** True if (z, s) is inside a window (with margin m, metres). */
export function inWindow(st: Station, z: number, s: number, m: number): boolean {
  const as = Math.abs(s);
  // windscreen
  if (z > WINDSCREEN.z0 - m && z < WINDSCREEN.z1 + m && as < st.sRoofEdge - WINDSCREEN.pillar + m) return true;
  // side windows: between roof edge and belt; front edge follows the A pillar
  if (z > SIDE_WINDOW.z0 - m && z < SIDE_WINDOW.z1 + m && as > st.sRoofEdge + SIDE_WINDOW.top - m &&
    as < st.sBelt - SIDE_WINDOW.bottom + m) return true;
  // rear window
  if (z > REAR_WINDOW.z0 - m && z < REAR_WINDOW.z1 + m && Math.abs(s) < REAR_WINDOW.halfX + m) return true;
  return false;
}

/** Window glass: the shell cells around the windows, pushed 0.7 mm inwards. Exact edges come from the mask. */
export function buildGlass(shell: ShellData): THREE.BufferGeometry {
  const g0 = shell.geometry;
  const pos = g0.getAttribute('position') as THREE.BufferAttribute;
  const nor = g0.getAttribute('normal') as THREE.BufferAttribute;
  const uvA = g0.getAttribute('uv') as THREE.BufferAttribute;
  const n = PROFILE_N;
  const used = new Map<number, number>();
  const P: number[] = [], N: number[] = [], U: number[] = [], I: number[] = [];
  const vid = (o: number): number => {
    let id = used.get(o);
    if (id === undefined) {
      id = P.length / 3;
      used.set(o, id);
      const nx = nor.getX(o), ny = nor.getY(o), nz = nor.getZ(o);
      P.push(pos.getX(o) - nx * 0.0007, pos.getY(o) - ny * 0.0007, pos.getZ(o) - nz * 0.0007);
      N.push(nx, ny, nz);
      U.push(uvA.getX(o), uvA.getY(o));
    }
    return id;
  };
  const st = shell.stations;
  for (let i = 0; i < st.length - 1; i++) {
    for (let k = 0; k < n - 1; k++) {
      const zc = (st[i].z + st[i + 1].z) / 2;
      const sc = (st[i].s[k] + st[i].s[k + 1]) / 2;
      if (!inWindow(st[i], zc, sc, 0.012)) continue;
      const a = i * n + k, b = a + 1, c = a + n, d = c + 1;
      I.push(vid(a), vid(c), vid(b), vid(b), vid(c), vid(d));
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  g.setIndex(I);
  return g;
}

// ---- rear wing -----------------------------------------------------------------------------------

export const WING = {
  halfSpan: 0.106,
  z0: 0.176, // leading edge
  z1: 0.284, // trailing edge
  y0: 0.142, // leading edge height
  y1: 0.158, // trailing edge height (before the gurney lip)
  lip: 0.009,
  plateH: 0.04,
};

/** UV region of the wing top surface inside the livery atlas. */
export const WING_UV = { u0: 0.02, u1: 0.66, v0: 0.015, v1: 0.17 };
export const ENDPLATE_UV = { u0: 0.7, u1: 0.98, v0: 0.015, v1: 0.17 };

/** Cambered wing plate with a gurney lip and two end plates (double-sided material). */
export function buildWing(): THREE.BufferGeometry {
  const P: number[] = [], U: number[] = [], I: number[] = [];
  const NX = 24, NZ = 22;
  const w = WING;
  const chordPt = (t: number): [number, number] => {
    // t 0..1 along chord; last 12% rises into the lip
    const z = w.z0 + (w.z1 - w.z0) * Math.min(t / 0.9, 1);
    let y = w.y0 + (w.y1 - w.y0) * Math.min(t / 0.9, 1) - Math.sin(Math.min(t / 0.9, 1) * Math.PI) * 0.007;
    if (t > 0.9) y += ((t - 0.9) / 0.1) * w.lip;
    return [y, z];
  };
  for (let j = 0; j <= NZ; j++) {
    const t = j / NZ;
    const [y, z] = chordPt(t);
    for (let i = 0; i <= NX; i++) {
      const s = i / NX;
      const x = -w.halfSpan + 2 * w.halfSpan * s;
      // slight dihedral droop towards the tips
      P.push(x, y - 0.003 * (2 * s - 1) * (2 * s - 1), z);
      U.push(WING_UV.u0 + (WING_UV.u1 - WING_UV.u0) * s, WING_UV.v1 - (WING_UV.v1 - WING_UV.v0) * t);
    }
  }
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const a = j * (NX + 1) + i, b = a + 1, c = a + NX + 1, d = c + 1;
      I.push(a, c, b, b, c, d);
    }
  }
  // end plates (flat, in the YZ plane at x = ±halfSpan)
  for (const side of [-1, 1]) {
    const base = P.length / 3;
    const x = side * w.halfSpan;
    const NP = 12;
    for (let j = 0; j <= NP; j++) {
      const t = j / NP;
      const z = w.z0 - 0.006 + (w.z1 + 0.004 - (w.z0 - 0.006)) * t;
      const top = w.y0 + 0.01 + (w.y1 + w.lip + 0.007 - (w.y0 + 0.01)) * Math.pow(t, 1.3);
      const bot = w.y0 - 0.016 + 0.014 * t * t;
      P.push(x, bot, z, x, top, z);
      const u = ENDPLATE_UV.u0 + (ENDPLATE_UV.u1 - ENDPLATE_UV.u0) * t;
      U.push(u, ENDPLATE_UV.v0, u, ENDPLATE_UV.v1);
    }
    for (let j = 0; j < NP; j++) {
      const a = base + j * 2, b = a + 1, c = a + 2, d = a + 3;
      if (side > 0) I.push(a, c, b, b, c, d);
      else I.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  g.setIndex(I);
  g.computeVertexNormals();
  return g;
}
