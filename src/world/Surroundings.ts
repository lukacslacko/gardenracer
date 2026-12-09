// The world beyond the fence: backs of the neighbouring brick houses (windows that light up at night, one with a
// flickering TV), hedges and trees in the neighbours' gardens, a neighbour's shed roof, and a distant ring of
// treeline / rooftop silhouettes, so every camera direction looks like a real suburban place. Owner: garden agent.
import * as THREE from 'three';
import { WORLD } from '../core/config';
import { fbm2, rng } from '../core/math';
import { weldPositions, type GeoBuilder } from './geoBuilder';
import { srgb } from './gardenShared';
import { addCard } from './Bushes';
import { LEAF, type LeafAtlas } from './leafAtlas';
import type { TreeGenerator } from './Trees';

export interface SurroundOut {
  brick: GeoBuilder;
  roof: GeoBuilder;
  trim: GeoBuilder;
  windows: GeoBuilder;
  tv: GeoBuilder;
  paint: GeoBuilder;
  hedge: GeoBuilder;
  cards: GeoBuilder;
  shedWood: GeoBuilder;
  shedRoof: GeoBuilder;
}

const WIN_COLS = 8, WIN_ROWS = 4;

interface HouseDef {
  /** centre of the back facade (x, z), facade normal (towards the garden) */
  cx: number; cz: number; nx: number; nz: number;
  width: number; depth: number; eave: number; ridge: number;
  tint: number;
  seed: number;
  chimney: boolean;
  extension?: boolean;
  tv?: boolean;
}

// Everything here was placed around the authored 28 x 20 m garden; for other garden sizes each piece keeps its
// distance to the nearest fence (identity for the authored size).
const shiftX = (x: number) => (x > 14 ? x + (WORLD.maxX - 14) : x < -14 ? x + (WORLD.minX + 14) : x);
const shiftZ = (z: number) => (z > 10 ? z + (WORLD.maxZ - 10) : z < -10 ? z + (WORLD.minZ + 10) : z);

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();

export function buildSurroundings(out: SurroundOut, atlas: LeafAtlas, trees: TreeGenerator): void {
  const houses: HouseDef[] = [
    // south row (our side of the street): backs face north towards the garden
    { cx: -6.0, cz: 17.0, nx: 0, nz: -1, width: 7, depth: 8.5, eave: 5.3, ridge: 8.6, tint: 0xffffff, seed: 1, chimney: true, extension: true },
    { cx: 1.0, cz: 17.0, nx: 0, nz: -1, width: 7, depth: 8.5, eave: 5.3, ridge: 8.6, tint: 0xf0e0d8, seed: 2, chimney: true, tv: true },
    { cx: 11.5, cz: 17.6, nx: 0, nz: -1, width: 7, depth: 8.5, eave: 5.4, ridge: 8.9, tint: 0xe8d8c8, seed: 3, chimney: true },
    { cx: 18.5, cz: 17.6, nx: 0, nz: -1, width: 7, depth: 8.5, eave: 5.4, ridge: 8.9, tint: 0xffeedd, seed: 4, chimney: false, extension: true },
    { cx: -14.0, cz: 17.2, nx: 0, nz: -1, width: 7, depth: 8.5, eave: 5.3, ridge: 8.6, tint: 0xe0c8b8, seed: 5, chimney: true },
    { cx: -21.0, cz: 17.2, nx: 0, nz: -1, width: 7, depth: 8.5, eave: 5.3, ridge: 8.6, tint: 0xfff0e0, seed: 6, chimney: true },
    // north: houses of the next street, backs facing south
    { cx: -16.5, cz: -31, nx: 0, nz: 1, width: 7, depth: 8, eave: 5.5, ridge: 9, tint: 0xd8c8b8, seed: 7, chimney: true },
    { cx: -9.5, cz: -31, nx: 0, nz: 1, width: 7, depth: 8, eave: 5.5, ridge: 9, tint: 0xffffff, seed: 8, chimney: true },
    { cx: 1.5, cz: -32, nx: 0, nz: 1, width: 8, depth: 8, eave: 5.5, ridge: 9.4, tint: 0xf0d8c8, seed: 9, chimney: true },
    { cx: 9.5, cz: -32, nx: 0, nz: 1, width: 8, depth: 8, eave: 5.5, ridge: 9.4, tint: 0xe8e0d0, seed: 10, chimney: false },
    { cx: 20, cz: -31, nx: 0, nz: 1, width: 7, depth: 8, eave: 5.4, ridge: 8.8, tint: 0xffe8d8, seed: 11, chimney: true },
    // east and west neighbours (side-on)
    { cx: 34, cz: -6, nx: -1, nz: 0, width: 8, depth: 8, eave: 5.4, ridge: 8.8, tint: 0xe8d0c0, seed: 12, chimney: true },
    { cx: 34, cz: 7, nx: -1, nz: 0, width: 8, depth: 8, eave: 5.4, ridge: 8.8, tint: 0xfff0e8, seed: 13, chimney: true },
    { cx: -34, cz: -5, nx: 1, nz: 0, width: 8, depth: 8, eave: 5.4, ridge: 8.8, tint: 0xf0e0d0, seed: 14, chimney: true },
    { cx: -34, cz: 8, nx: 1, nz: 0, width: 8, depth: 8, eave: 5.4, ridge: 8.8, tint: 0xe0d0c8, seed: 15, chimney: false },
  ];
  for (const h of houses) {
    h.cx = shiftX(h.cx);
    h.cz = shiftZ(h.cz);
    house(out, h);
  }

  // ---- hedges just beyond the fence ---------------------------------------------------------------------
  hedge(out, atlas, shiftX(-15.3), shiftZ(-4.5), 1.6, 15, 2.7, 0, 21);
  hedge(out, atlas, shiftX(15.2), shiftZ(3.0), 1.4, 12, 2.4, 0, 22);
  hedge(out, atlas, shiftX(0.5), shiftZ(-11.4), 12, 1.4, 2.2, 0, 23);
  hedge(out, atlas, shiftX(-9.5), shiftZ(11.2), 8, 1.2, 1.9, 0, 24);

  // ---- neighbours' trees --------------------------------------------------------------------------------
  const T: Array<[Parameters<TreeGenerator['build']>[0]['kind'], number, number, number, number, number]> = [
    ['sycamore', -19, -16, 13, 5.5, 0.4],
    ['sycamore', 13, -18, 11, 4.6, 0.35],
    ['conifer', 19.5, 2, 10, 2.4, 0.3],
    ['conifer', -18.5, -3, 8.5, 2.0, 0.25],
    ['birch', -20, 9, 10, 2.6, 0.2],
    ['poplar', -4, -25, 16, 2.2, 0.35],
    ['poplar', 0.5, -26, 15, 2.0, 0.33],
    ['poplar', 5, -25, 16.5, 2.2, 0.35],
    ['apple', 17.5, 12.5, 5, 2.6, 0.18],
    ['maple', 24, -10, 9, 3.2, 0.25],
    ['sycamore', -27, 14, 12, 5, 0.4],
    ['oak', 28, 14, 11, 5, 0.45],
  ];
  let seed = 200;
  for (const [kind, x, z, h, c, rad] of T) {
    trees.build({ kind, x: shiftX(x), z: shiftZ(z), y: 0, height: h, canopy: c, radius: rad, seed: seed++, shake: -1, density: 0.55 });
  }

  // ---- neighbour's shed peeking over the east fence ----------------------------------------------------------
  {
    const x = shiftX(17.8), z = shiftZ(-6.5);
    out.shedWood.setColor(srgb(0xb89878));
    out.shedWood.box(_m.makeTranslation(x, 1.0, z), 2.4, 2.0, 2.0, 0.5, 1.0);
    const ang = 0.35;
    for (const s of [1, -1]) {
      const m = new THREE.Matrix4().makeTranslation(x + s * 0.62, 2.2, z).multiply(_r.makeRotationZ(-s * ang));
      out.shedRoof.setColor([1, 1, 1]);
      out.shedRoof.box(m.multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2)), 1.45, 2.3, 0.05, 1, 1);
    }
  }
}

function house(out: SurroundOut, h: HouseDef): void {
  const r = rng(h.seed * 97 + 5);
  // local frame: X along the facade, Y up, Z = facade normal (towards the garden). Origin at facade centre, y=0.
  const nx = h.nx, nz = h.nz;
  const tx = nz, tz = -nx; // facade direction (right-handed basis: X x Y = facade normal)
  const basis = new THREE.Matrix4().makeBasis(new THREE.Vector3(tx, 0, tz), new THREE.Vector3(0, 1, 0), new THREE.Vector3(nx, 0, nz));
  basis.setPosition(h.cx, 0, h.cz);
  const L = (x: number, y: number, z: number, extra?: THREE.Matrix4) => {
    const m = basis.clone().multiply(new THREE.Matrix4().makeTranslation(x, y, z));
    if (extra) m.multiply(extra);
    return m;
  };
  const tint = srgb(h.tint);
  const W = h.width, D = h.depth;
  const B = out.brick;
  B.setColor(tint);
  // main walls (box centred behind the facade)
  B.box(L(0, h.eave / 2 - 0.3, -D / 2), W, h.eave + 0.6, D, 3.6, 3.6, r(), r());
  // gable ends: triangles at x = +-W/2 (ridge runs along the facade)
  const yE = h.eave, yR = h.ridge;
  for (const s of [-1, 1]) {
    const base = B.vertexCount;
    const x = s * W / 2;
    const pts: Array<[number, number]> = [[0, yE], [-D, yE], [-D / 2, yR]];
    for (const [z, y] of pts) {
      const p = new THREE.Vector3(x, y, z).applyMatrix4(basis);
      const n = new THREE.Vector3(s * tx, 0, s * tz);
      B.v(p.x, p.y, p.z, n.x, n.y, n.z, (z + r()) / 3.6, y / 3.6);
    }
    if (s > 0) B.tri(base, base + 1, base + 2);
    else B.tri(base, base + 2, base + 1);
  }
  // roof slabs
  const over = 0.3;
  const run = D / 2 + over;
  const rise = (yR - yE) * (run / (D / 2));
  const slope = Math.hypot(run, rise);
  const ang = Math.atan2(rise, run);
  const R = out.roof;
  R.setColor([1, 1, 1]);
  for (const s of [1, -1]) {
    // s = +1: slope towards the facade (+Z local)
    const zc = -D / 2 + s * run / 2;
    const yc = yR - rise / 2 + 0.05;
    const ex = new THREE.Vector3(1, 0, 0);
    const ey = new THREE.Vector3(0, Math.sin(ang), -s * Math.cos(ang));
    const ez = new THREE.Vector3().crossVectors(ex, ey);
    if (ez.y < 0) { ex.negate(); ez.negate(); }
    const m = basis.clone().multiply(new THREE.Matrix4().makeBasis(ex, ey, ez).setPosition(0, yc, zc));
    R.box(m, W + 0.3, slope, 0.12, 1, 1, r(), 0);
  }
  // ridge tiles
  R.setColor([0.75, 0.7, 0.68]);
  R.box(L(0, yR + 0.1, -D / 2, new THREE.Matrix4().makeRotationZ(Math.PI / 2)), 0.12, W + 0.32, 0.3, 1, 1);
  // fascia + gutter on the facade side
  const T = out.trim;
  T.setColor(srgb(0xf2f0ea));
  T.box(L(0, yR - rise - 0.1, over - 0.02), W + 0.3, 0.2, 0.04, 1, 1);
  out.paint.setColor(srgb(0x1c1c1c));
  out.paint.box(L(0, yR - rise - 0.15, over + 0.06), W + 0.3, 0.1, 0.12, 1, 1);
  // downpipe
  out.paint.box(L(W / 2 - 0.25, (yR - rise) / 2, 0.08), 0.08, yR - rise, 0.08, 1, 1);
  // chimney on one gable end
  if (h.chimney) {
    const cx = (r() < 0.5 ? -1 : 1) * (W / 2 - 0.45);
    B.setColor(tint, 0.9);
    B.box(L(cx, yR + 0.2, -D / 2), 0.75, 2.0, 0.55, 3.6, 3.6, r(), r());
    T.setColor(srgb(0xcfcac0));
    T.box(L(cx, yR + 1.22, -D / 2), 0.85, 0.06, 0.65, 1, 1);
    out.paint.setColor(srgb(0xa85a38));
    for (const o of [-0.17, 0.17]) {
      const pot = new THREE.CylinderGeometry(0.09, 0.11, 0.4, 10);
      out.paint.addGeometry(pot, L(cx + o, yR + 1.45, -D / 2));
      pot.dispose();
    }
  }
  // single-storey rear extension with a flat roof
  let extD = 0;
  if (h.extension) {
    extD = 3.2;
    B.setColor(tint, 0.95);
    B.box(L(-W * 0.15, 1.45, extD / 2), W * 0.7, 2.9, extD, 3.6, 3.6, r(), r());
    T.setColor(srgb(0x3a3a3a));
    T.box(L(-W * 0.15, 2.95, extD / 2), W * 0.7 + 0.2, 0.12, extD + 0.2, 1, 1);
  }
  // ---- windows -------------------------------------------------------------------------------------------
  const win = (x: number, y: number, z: number, w: number, hgt: number, door = false) => {
    const lit = r();
    // atlas cell: 0..13 lit variants, 16..27 dark
    const cell = lit < 0.55 ? Math.floor(r() * 14) : 16 + Math.floor(r() * 12);
    const tvCell = 28;
    const useTv = h.tv && !door && y < 3 && !out.tv.p.length;
    const g = useTv ? out.tv : out.windows;
    const c = useTv ? tvCell : cell;
    const u0 = (c % WIN_COLS) / WIN_COLS, v0 = Math.floor(c / WIN_COLS) / WIN_ROWS;
    const du = 1 / WIN_COLS, dv = 1 / WIN_ROWS;
    const base = g.vertexCount;
    const n = new THREE.Vector3(nx, 0, nz);
    for (let k = 0; k < 4; k++) {
      const a = k === 0 || k === 3 ? -0.5 : 0.5, b = k < 2 ? -0.5 : 0.5;
      const p = new THREE.Vector3(x + a * w, y + b * hgt, z).applyMatrix4(basis);
      g.v(p.x, p.y, p.z, n.x, n.y, n.z, u0 + du * (a + 0.5) * 0.98 + du * 0.01, v0 + dv * (b + 0.5) * 0.98 + dv * 0.01);
    }
    g.quad(base, base + 1, base + 2, base + 3);
    // white uPVC frame, mullion, sill
    T.setColor(srgb(0xf4f2ee));
    const fz = z + 0.03;
    T.box(L(x, y + hgt / 2 + 0.04, fz), w + 0.16, 0.08, 0.08, 1, 1);
    T.box(L(x, y - hgt / 2 - 0.04, fz), w + 0.16, 0.08, 0.08, 1, 1);
    T.box(L(x - w / 2 - 0.04, y, fz), 0.08, hgt + 0.16, 0.08, 1, 1);
    T.box(L(x + w / 2 + 0.04, y, fz), 0.08, hgt + 0.16, 0.08, 1, 1);
    T.box(L(x, y, fz), 0.05, hgt, 0.06, 1, 1);
    if (!door) {
      T.setColor(srgb(0xd8d4cc));
      T.box(L(x, y - hgt / 2 - 0.1, z + 0.08), w + 0.3, 0.06, 0.16, 1, 1);
    }
  };
  const zf = 0.02;
  // ground floor
  if (h.extension) {
    // patio doors in the extension + a roof lantern
    win(-W * 0.15, 1.1, extD + zf, 1.9, 2.1, true);
    win(W * 0.32, 1.5, zf, 1.0, 1.1);
  } else {
    win(-W * 0.22, 1.1, zf, 1.8, 2.1, true);
    win(W * 0.26, 1.5, zf, 1.1, 1.15);
  }
  // first floor
  win(-W * 0.27, 4.0, zf, 1.2, 1.2);
  win(W * 0.25, 4.0, zf, 1.0, 1.15);
  if (W >= 7.5) win(0, 4.1, zf, 0.6, 0.8);
  // windows on the side/back are never seen; skip
}

function hedge(out: SurroundOut, atlas: LeafAtlas, cx: number, cz: number, sx: number, sz: number, h: number, ry: number, seed: number): void {
  const r = rng(seed);
  const g = out.hedge;
  // subdivided box with rounded top edges / corners, displaced by lumpy noise (a clipped privet / laurel hedge)
  const res = 3.2;
  const geo0 = new THREE.BoxGeometry(sx, h, sz, Math.max(3, Math.round(sx * res)), Math.max(6, Math.round(h * res)), Math.max(3, Math.round(sz * res)));
  const pos = geo0.getAttribute('position') as THREE.BufferAttribute;
  const hx = sx / 2, hy = h / 2, hz = sz / 2;
  const rr = Math.min(0.26, hx * 0.5, hz * 0.5);
  const inner = new THREE.Vector3();
  const p = new THREE.Vector3();
  const lumpN = (x: number, y: number, z: number) =>
    Math.sin(x * 2.1 + seed) * Math.cos(z * 1.7 + y * 1.3) * 0.045 + Math.sin(x * 5.3 + z * 4.1 + y * 3.1) * 0.025 + Math.sin(x * 0.9 + z * 0.7 + seed * 2) * 0.035
    + 0.06 * fbm2(x * 1.2 + seed, z * 1.2 + y * 0.9, 2, seed);
  // an old hedge is never cut level: its height wanders along the run and the top is a row of soft bumps
  const run = (x: number, z: number) => 0.13 * fbm2((x + z) * 0.28 + seed * 1.7, seed * 0.37, 2, seed + 2);
  const bumps = (x: number, z: number) => 0.05 * Math.sin(x * 1.3 + z * 1.1 + seed) + 0.09 * fbm2(x * 0.9 + seed * 3, z * 0.9, 3, seed + 1);
  const topY = (x: number, z: number) => hy + run(x, z) + bumps(x, z);
  for (let i = 0; i < pos.count; i++) {
    p.fromBufferAttribute(pos, i);
    inner.set(THREE.MathUtils.clamp(p.x, -hx + rr, hx - rr), Math.min(p.y, hy - rr), THREE.MathUtils.clamp(p.z, -hz + rr, hz - rr));
    const d = p.clone().sub(inner);
    const dl = d.length();
    if (dl > 1e-5) p.copy(inner).addScaledVector(d, rr / dl);
    const nrm = d.normalize();
    const n = lumpN(p.x, p.y, p.z) * (p.y > -hy + 0.2 ? 1 : 0.3);
    const up = (p.y + hy) / h;
    const top = THREE.MathUtils.smoothstep(p.y, hy - rr - 0.2, hy) * bumps(p.x, p.z) + run(p.x, p.z) * up;
    pos.setXYZ(i, p.x + nrm.x * n, p.y + nrm.y * n + top, p.z + nrm.z * n);
  }
  // weld the six faces so the rounded edges shade smoothly
  const geo = weldPositions(geo0);
  geo0.dispose();
  geo.computeVertexNormals();
  const wpos = geo.getAttribute('position') as THREE.BufferAttribute;
  // world-scale uvs: planar per dominant axis
  const uv = new THREE.BufferAttribute(new Float32Array(wpos.count * 2), 2);
  geo.setAttribute('uv', uv);
  const nn = geo.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < wpos.count; i++) {
    const x = wpos.getX(i) + cx, y = wpos.getY(i) + h / 2, z = wpos.getZ(i) + cz;
    const ax = Math.abs(nn.getX(i)), ay = Math.abs(nn.getY(i));
    if (ay > 0.6) uv.setXY(i, x / 0.6, z / 0.6);
    else if (ax > 0.6) uv.setXY(i, z / 0.6, y / 0.6);
    else uv.setXY(i, x / 0.6, y / 0.6);
  }
  g.setColor(srgb(0xe8f0e0));
  g.setSway(0.1, r(), -1, 0.05);
  const xf = new THREE.Matrix4().makeRotationY(ry).setPosition(cx, h / 2 - 0.05, cz);
  const vBase = g.vertexCount;
  g.addGeometry(geo, xf);
  geo.dispose();
  // shade: dense and dark inside / low down, lighter where the clipped top catches the sky
  for (let v = vBase; v < g.vertexCount; v++) {
    const yRel = THREE.MathUtils.clamp(g.p[v * 3 + 1] / h, 0, 1.1);
    const k = (0.55 + 0.45 * THREE.MathUtils.smoothstep(yRel, 0.05, 0.95)) * (0.9 + 0.2 * fbm2(g.p[v * 3] * 2.3, g.p[v * 3 + 2] * 2.3, 2, seed + 5));
    g.c[v * 3] *= k;
    g.c[v * 3 + 1] *= k;
    g.c[v * 3 + 2] *= k;
  }

  // leaf sprigs over the parts seen from the garden (upper sides + top): fuzzy, leafy surface and silhouette
  const rect = atlas.rect(LEAF.privet);
  const col = srgb(0xe4eed8);
  const outN = new THREE.Vector3();
  const surf = (lx: number, ly: number, lz: number, nx: number, ny: number, nz: number, size: number) => {
    outN.set(nx, ny, nz).transformDirection(xf);
    p.set(lx, ly, lz).applyMatrix4(xf);
    const yRel = (p.y + 0.05) / h;
    addCard(out.cards, atlas, rect, p.x, p.y, p.z, outN, size, r, col, 0.62 + 0.38 * yRel + (ny > 0.5 ? 0.12 : 0), 0.25 + 0.4 * yRel, -1);
  };
  const dens = 3.2;
  // top: densely sprigged, or the sunlit top reads as one smooth, glossy tube
  const nTop = Math.round(sx * sz * dens * 2.2);
  for (let i = 0; i < nTop; i++) {
    const lx = (r() - 0.5) * (sx - 0.1), lz = (r() - 0.5) * (sz - 0.1);
    surf(lx, topY(lx, lz) - 0.06 + lumpN(lx, hy, lz) * 0.6, lz, (r() - 0.5) * 0.5, 1, (r() - 0.5) * 0.5, 0.45 + r() * 0.2);
  }
  // sprigs sticking out along the clipped top edges: a ragged, leafy silhouette against the sky
  for (const [axis, len, half] of [[0, sz, hx], [1, sx, hz]] as const) {
    const n = Math.round(len * 7);
    for (let i = 0; i < n; i++) {
      const a = (r() - 0.5) * (len - 0.1);
      const sgn = r() < 0.5 ? -1 : 1;
      const o = half - 0.08 - r() * 0.06;
      const lx = axis === 0 ? sgn * o : a, lz = axis === 0 ? a : sgn * o;
      const ly = topY(lx, lz) - 0.05 - r() * 0.08;
      if (axis === 0) surf(lx, ly, lz, sgn * 0.8, 0.6 + r() * 0.4, (r() - 0.5) * 0.4, 0.5 + r() * 0.25);
      else surf(lx, ly, lz, (r() - 0.5) * 0.4, 0.6 + r() * 0.4, sgn * 0.8, 0.5 + r() * 0.25);
    }
  }
  // sides: only the upper band above the neighbouring fences is visible from inside the garden
  const y0 = Math.max(-hy, 1.25 - hy);
  const sides: Array<[number, number, number, number]> = [
    // [axis: 0 = x faces, 1 = z faces, sign, length along face, half thickness]
    [0, 1, sz, hx], [0, -1, sz, hx], [1, 1, sx, hz], [1, -1, sx, hz],
  ];
  for (const [axis, sgn, len, half] of sides) {
    const n = Math.round(len * (hy - y0) * dens * 1.3);
    for (let i = 0; i < n; i++) {
      const a = (r() - 0.5) * (len - 0.1);
      const ly = y0 + (hy + (axis === 0 ? run(sgn * half, a) : run(a, sgn * half)) - y0) * Math.sqrt(r()) - 0.05;
      const o = half - 0.04 + lumpN(axis === 0 ? sgn * half : a, ly, axis === 0 ? a : sgn * half) * 0.6;
      if (axis === 0) surf(sgn * o, ly, a, sgn, 0.15 + r() * 0.2, (r() - 0.5) * 0.4, 0.42 + r() * 0.18);
      else surf(a, ly, sgn * o, (r() - 0.5) * 0.4, 0.15 + r() * 0.2, sgn, 0.42 + r() * 0.18);
    }
  }
}

/** Interior images for neighbours' windows: lit rooms with curtains, blinds, dark rooms, a TV room. */
export function windowAtlas(): THREE.CanvasTexture {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S * WIN_COLS;
  c.height = S * WIN_ROWS;
  const g = c.getContext('2d')!;
  const r = rng(4711);
  for (let i = 0; i < WIN_COLS * WIN_ROWS; i++) {
    const x0 = (i % WIN_COLS) * S, y0 = Math.floor(i / WIN_COLS) * S;
    g.save();
    g.translate(x0, y0);
    if (i < 14) {
      // lit room: warm gradient + curtains / blinds + furniture silhouettes
      const warm = [['#ffd890', '#a86a30'], ['#ffe6b0', '#b88048'], ['#ffc878', '#8a5020'], ['#fff0d0', '#c0a080']][i % 4];
      const grd = g.createRadialGradient(S * (0.3 + r() * 0.4), S * 0.85, 4, S * 0.5, S * 0.5, S * 0.9);
      grd.addColorStop(0, warm[0]);
      grd.addColorStop(1, warm[1]);
      g.fillStyle = grd;
      g.fillRect(0, 0, S, S);
      if (i >= 10 && i < 12) {
        // closed curtains glowing
        g.fillStyle = i === 10 ? '#d07838' : '#c8a060';
        g.fillRect(0, 0, S, S);
        g.globalAlpha = 0.25;
        for (let x = 0; x < S; x += 9) { g.fillStyle = '#000'; g.fillRect(x, 0, 3, S); }
        g.globalAlpha = 1;
      } else if (i >= 12) {
        // blinds
        for (let y = 0; y < S; y += 10) { g.fillStyle = 'rgba(80,50,20,0.55)'; g.fillRect(0, y, S, 4); }
      } else {
        // furniture / plant silhouettes and side curtains
        g.fillStyle = 'rgba(40,24,12,0.75)';
        g.fillRect(S * 0.1, S * (0.55 + r() * 0.15), S * (0.3 + r() * 0.3), S);
        if (r() < 0.6) { g.beginPath(); g.arc(S * 0.75, S * 0.62, S * 0.1, 0, Math.PI * 2); g.fill(); g.fillRect(S * 0.72, S * 0.66, S * 0.06, S * 0.4); }
        const cc = ['#7a3020', '#3a4a6a', '#6a5a30', '#4a2a4a'][Math.floor(r() * 4)];
        g.fillStyle = cc;
        g.fillRect(0, 0, S * 0.16, S);
        g.fillRect(S * 0.84, 0, S * 0.16, S);
      }
    } else if (i === 28) {
      // TV room: dark with a bluish glow (colour animated in the material)
      const grd = g.createRadialGradient(S * 0.5, S * 0.6, 4, S * 0.5, S * 0.6, S * 0.8);
      grd.addColorStop(0, '#c8d8ff');
      grd.addColorStop(1, '#101830');
      g.fillStyle = grd;
      g.fillRect(0, 0, S, S);
      g.fillStyle = 'rgba(10,10,20,0.8)';
      g.fillRect(S * 0.15, S * 0.7, S * 0.7, S * 0.3);
    } else {
      // unlit: black (no emission)
      g.fillStyle = '#000';
      g.fillRect(0, 0, S, S);
    }
    g.restore();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Distant silhouette ring (treeline, roofs, chimneys) with a few lit windows for the night. */
export function silhouetteRing(): THREE.Mesh {
  const Wd = 2048, Ht = 256;
  const cc = document.createElement('canvas');
  cc.width = Wd;
  cc.height = Ht;
  const g = cc.getContext('2d')!;
  const ce = document.createElement('canvas');
  ce.width = Wd;
  ce.height = Ht;
  const ge = ce.getContext('2d')!;
  ge.fillStyle = '#000';
  ge.fillRect(0, 0, Wd, Ht);
  const r = rng(808);
  // canvas y=0 is the TOP of the band (texture flipY = true). 0.1 m per px vertically, ~0.14 m per px around;
  // the band starts 2 m below the ground, so ground level is ~20 px above the bottom edge.
  const GY = Ht - 20;
  // the map multiplies the material colour: roofs / walls a warm grey-brown, tree crowns a muted green, both lighter
  // and bluer with distance (aerial perspective) so overlapping shapes separate; the shader adds the sky's haze on top
  let tint: [number, number, number] = [118, 108, 104];
  const HOUSE: [number, number, number] = [124, 110, 104];
  const TREE: [number, number, number] = [86, 108, 82];
  const FAR: [number, number, number] = [128, 142, 148];
  const shade = (v: number) => {
    // v ~0.7 (near, dark) .. 1 (far, light): blend towards the far tone as v rises
    const f = THREE.MathUtils.clamp((v - 0.75) / 0.25, 0, 1) * 0.55;
    const c0 = Math.round((tint[0] + (FAR[0] - tint[0]) * f) * v);
    const c1 = Math.round((tint[1] + (FAR[1] - tint[1]) * f) * v);
    const c2 = Math.round((tint[2] + (FAR[2] - tint[2]) * f) * v);
    g.fillStyle = `rgb(${c0},${c1},${c2})`;
  };
  const lit = (x: number, y: number, w: number, h: number) => {
    ge.fillStyle = r() < 0.8 ? '#ffc070' : r() < 0.5 ? '#a0c0ff' : '#ffe0b0';
    ge.fillRect(Math.round(x), Math.round(y), w, h);
  };
  const tree = (cx: number, rad: number, top: number, v: number) => {
    tint = TREE;
    shade(v);
    if (r() < 0.18) {
      // conifer: a jagged, tiered spire on a short bare trunk
      const tip = top - rad * 0.2, foot = GY - rad * 0.25, steps = 8;
      const ws: number[] = [];
      for (let k = 1; k <= steps; k++) ws.push(rad * 0.6 * Math.pow(k / steps, 0.85) * (0.8 + r() * 0.4));
      g.beginPath();
      g.moveTo(cx, tip);
      for (let k = 1; k <= steps; k++) {
        const y = tip + ((foot - tip) * k) / steps;
        g.lineTo(cx + ws[k - 1], y);
        if (k < steps) g.lineTo(cx + ws[k - 1] * 0.55, y + 1.5);
      }
      g.lineTo(cx + rad * 0.07, foot);
      g.lineTo(cx + rad * 0.07, GY);
      g.lineTo(cx - rad * 0.07, GY);
      g.lineTo(cx - rad * 0.07, foot);
      for (let k = steps; k >= 1; k--) {
        const y = tip + ((foot - tip) * k) / steps;
        if (k < steps) g.lineTo(cx - ws[k - 1] * 0.55, y + 1.5);
        g.lineTo(cx - ws[k - 1], y);
      }
      g.closePath();
      g.fill();
      return;
    }
    // deciduous: a ragged cauliflower crown of many small lobes, short trunk showing underneath
    const rw = rad * (0.8 + r() * 0.4), rh = rad * (0.75 + r() * 0.4);
    const cy = top + rh;
    g.fillRect(cx - rad * 0.07, cy, rad * 0.14, GY - cy);
    const lobes = 16 + Math.floor(r() * 12);
    for (let b = 0; b < lobes; b++) {
      const a = r() * Math.PI * 2, d = Math.sqrt(r()) * 0.78;
      const lr = rad * (0.16 + r() * 0.24) * (1.15 - 0.5 * d);
      g.beginPath();
      g.arc(cx + Math.cos(a) * d * rw, cy + Math.sin(a) * d * rh, lr, 0, Math.PI * 2);
      g.fill();
    }
    // a few small twiggy lobes on the outline
    for (let b = 0; b < 8; b++) {
      const a = r() * Math.PI * 2;
      g.beginPath();
      g.arc(cx + Math.cos(a) * rw * 0.92, cy + Math.sin(a) * rh * 0.88, rad * (0.06 + r() * 0.08), 0, Math.PI * 2);
      g.fill();
    }
    // sky-lit upper lobes: a lighter cap on the crown gives it volume
    shade(Math.min(1, v * 1.12));
    for (let b = 0; b < 7; b++) {
      const a = -Math.PI * (0.15 + r() * 0.7), d = 0.35 + r() * 0.4;
      g.beginPath();
      g.arc(cx + Math.cos(a) * d * rw, cy + Math.sin(a) * d * rh, rad * (0.12 + r() * 0.12), 0, Math.PI * 2);
      g.fill();
    }
    // speckled edge: a few stray leaves / twig tips around the crown (breaks the cut-out outline)
    for (let b = 0; b < 26; b++) {
      const a = r() * Math.PI * 2, d = 0.9 + r() * 0.2;
      g.fillRect(cx + Math.cos(a) * rw * d, cy + Math.sin(a) * rh * d, 1 + r() * 2, 1 + r() * 2);
    }
  };
  // a far, hazy treeline behind everything (third depth layer)
  for (let fx = -20; fx < Wd + 20; fx += 10 + r() * 14) {
    tint = TREE;
    shade(0.97 + r() * 0.03);
    const rad = 10 + r() * 14;
    g.beginPath();
    g.arc(fx, GY - 58 - r() * 30, rad, 0, Math.PI * 2);
    g.fill();
    g.fillRect(fx - rad, GY - 58, rad * 2, 60);
  }
  let x = 0;
  while (x < Wd) {
    const t = r();
    tint = HOUSE;
    if (t < 0.42) {
      // the backs of a terrace / pair of semis: long roof seen side-on, chimney stacks on the party walls
      const units = 2 + Math.floor(r() * 4);
      const uw = 36 + r() * 22;
      const w = units * uw;
      const eave = GY - 44 - r() * 18;
      const pitch = 20 + r() * 14;
      const hip = r() < 0.35 ? pitch * 0.9 : 0;
      const v = 0.86 + r() * 0.14;
      shade(v);
      g.fillRect(x, eave, w, Ht - eave);
      g.beginPath();
      g.moveTo(x - 3, eave + 1);
      g.lineTo(x + hip, eave - pitch);
      g.lineTo(x + w - hip, eave - pitch);
      g.lineTo(x + w + 3, eave + 1);
      g.closePath();
      g.fill();
      for (let k = 0; k <= units; k++) {
        if ((k === 0 || k === units) && hip > 0) continue;
        if (r() < 0.7) g.fillRect(x + k * uw - 4 + (k === 0 ? 6 : k === units ? -6 : 0), eave - pitch - 9 - r() * 5, 8, 14);
      }
      if (r() < 0.4) {
        // a TV aerial
        const ax = x + r() * w;
        g.fillRect(ax, eave - pitch - 22, 1.5, 22);
        g.fillRect(ax - 7, eave - pitch - 18, 14, 1.5);
      }
      if (r() < 0.3) {
        // rear extension / garage roof
        const ew = uw * (0.6 + r() * 0.5), ex = x + r() * (w - ew);
        g.fillRect(ex, eave + 18, ew, Ht - eave - 18);
      }
      for (let k = 0; k < units; k++) {
        for (const wy of [eave + 7, eave + 28]) {
          for (const wx of [0.22, 0.62]) if (r() < 0.22) lit(x + k * uw + uw * wx, wy, 5, 7);
        }
      }
      // garden trees in front of the houses
      const nt = Math.floor(r() * 3);
      for (let k = 0; k < nt; k++) tree(x + r() * w, 14 + r() * 16, eave - r() * 30, Math.max(0.7, v - 0.1 - r() * 0.1));
      tint = HOUSE;
      x += w + 2 + r() * 26;
    } else if (t < 0.5) {
      // a detached house with its gable end towards the garden
      const w = 48 + r() * 30;
      const eave = GY - 46 - r() * 14;
      const ridge = eave - w * (0.42 + r() * 0.12);
      shade(0.88 + r() * 0.12);
      g.beginPath();
      g.moveTo(x, Ht);
      g.lineTo(x, eave);
      g.lineTo(x + w / 2, ridge);
      g.lineTo(x + w, eave);
      g.lineTo(x + w, Ht);
      g.closePath();
      g.fill();
      if (r() < 0.7) g.fillRect(x + w * (0.15 + r() * 0.15), ridge + (eave - ridge) * 0.2 - 12, 8, 20);
      for (const wy of [eave + 8, eave + 30]) for (const wx of [0.25, 0.65]) if (r() < 0.3) lit(x + w * wx, wy, 5, 7);
      x += w + 4 + r() * 20;
    } else {
      // a belt of trees (street trees, the big ash at the end of the road ...), overlapping whatever is behind
      x -= r() * 18;
      const n = 2 + Math.floor(r() * 5);
      for (let k = 0; k < n; k++) {
        const rad = 16 + r() * 30;
        tree(x + rad * 0.5, rad, GY - 40 - r() * 70 - rad, 0.78 + r() * 0.2);
        x += rad * (0.7 + r() * 0.7);
      }
      x += r() * 16;
    }
  }
  // bottom band fully opaque
  tint = TREE;
  shade(0.72);
  g.fillRect(0, Ht - 40, Wd, 40);
  const map = new THREE.CanvasTexture(cc);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  const em = new THREE.CanvasTexture(ce);
  em.colorSpace = THREE.SRGBColorSpace;
  em.wrapS = THREE.RepeatWrapping;
  const geo = new THREE.CylinderGeometry(90, 90, 26, 48, 1, true);
  const uvA = geo.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < uvA.count; i++) uvA.setX(i, uvA.getX(i) * 2);
  // normals inwards
  const nA = geo.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < nA.count; i++) nA.setXYZ(i, nA.getX(i), -0.3, nA.getZ(i)); // flipped by BackSide
  geo.translate(0, 26 / 2 - 2, 0);
  const mat = new THREE.MeshStandardMaterial({
    map, alphaTest: 0.5, color: srgb(0xc8ccc8), roughness: 1, side: THREE.BackSide,
    emissive: srgb(0xffffff), emissiveMap: em, emissiveIntensity: 0, fog: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'silhouettes';
  return mesh;
}
