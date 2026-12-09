// Dense leafy shrubs. Loose shrubs (laurel, privet, rhododendron, hydrangea) are a volume of alpha-tested leaf cards
// around a small, dark inner core that only reads as the shadowed inside of the bush. Clipped box balls are a lumpy
// leaf-textured core covered by a dense shell of small leaf cards lying on the surface plus short sprigs poking out
// of it, so their outline is ragged at leaf scale. Every bush sits on a broad base sunk into the ground, skirted
// by low cards. They sway in the wind, part around the car driving through them and shake on contact.
// Owner: garden agent.
import * as THREE from 'three';
import { hash2, rng } from '../core/math';
import type { Obstacle } from './layout';
import type { GeoBuilder } from './geoBuilder';
import { srgb, type HeightSource } from './gardenShared';
import { LEAF, type LeafAtlas } from './leafAtlas';

export type BushKind = 'rhodo' | 'hydBlue' | 'hydPink' | 'box' | 'laurel' | 'privet';

export const BUSH_KINDS: Record<number, BushKind> = {
  1: 'rhodo', 2: 'hydBlue', 3: 'box', 4: 'laurel', 5: 'hydPink', 6: 'privet', 7: 'box', 8: 'hydBlue',
};

interface BushStyle {
  leafCell: number;
  leafColor: THREE.Color;
  coreColor: THREE.Color;
  cardSize: number;
  density: number;
  flowerCell?: number;
  flowers?: number;
  /** flower head card size (m) */
  flowerSize?: number;
  /** clipped topiary (leaf-textured core, shell of small cards) */
  clipped?: boolean;
}

function style(kind: BushKind): BushStyle {
  const leaf = srgb(0xf4f4f0);
  const core = srgb(0xd8e0d0);
  switch (kind) {
    case 'rhodo': return { leafCell: LEAF.rhodo, leafColor: leaf, coreColor: core, cardSize: 0.4, density: 1.0 };
    case 'hydBlue': return { leafCell: LEAF.hydLeaf, leafColor: leaf, coreColor: core, cardSize: 0.38, density: 0.7, flowerCell: LEAF.hydBlue, flowers: 34, flowerSize: 0.4 };
    case 'hydPink': return { leafCell: LEAF.hydLeaf, leafColor: leaf, coreColor: core, cardSize: 0.4, density: 0.7, flowerCell: LEAF.hydPink, flowers: 38, flowerSize: 0.42 };
    case 'box': return { leafCell: LEAF.box, leafColor: srgb(0xe8eee0), coreColor: srgb(0xdce4d2), cardSize: 0.16, density: 1.0, clipped: true };
    case 'laurel': return { leafCell: LEAF.laurel, leafColor: leaf, coreColor: core, cardSize: 0.42, density: 1.1 };
    case 'privet':
    default: return { leafCell: LEAF.privet, leafColor: leaf, coreColor: core, cardSize: 0.32, density: 1.1 };
  }
}

// ---- small 3D value noise (smooth lumps over the bush envelope, no pole / seam artefacts) ---------------------

function hash3(ix: number, iy: number, iz: number, seed: number): number {
  return hash2(ix + iy * 7919, iz - iy * 3571, seed + iy * 131);
}

function noise3(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number) => hash3(ix + dx, iy + dy, iz + dz, seed);
  const x00 = l(c(0, 0, 0), c(1, 0, 0), ux), x10 = l(c(0, 1, 0), c(1, 1, 0), ux);
  const x01 = l(c(0, 0, 1), c(1, 0, 1), ux), x11 = l(c(0, 1, 1), c(1, 1, 1), ux);
  return l(l(x00, x10, uy), l(x01, x11, uy), uz) * 2 - 1;
}

const _n = new THREE.Vector3();
const _t = new THREE.Vector3();
const _u = new THREE.Vector3();
const _s = new THREE.Vector3();
const _f = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const WHITE = new THREE.Color(1, 1, 1);

export interface BushOut {
  /** core lumps (hedge material, sway + push) */
  core: GeoBuilder;
  /** leaf/flower cards (foliage material) */
  cards: GeoBuilder;
}

/**
 * One alpha-tested card: base centre (bx,by,bz), growing `h` along the unit vector `up`, `w` wide along the unit
 * vector `side`. `sn` is the shading normal (both faces; the foliage material lights both sides alike).
 */
function card(
  g: GeoBuilder, rect: [number, number, number, number], bx: number, by: number, bz: number,
  up: THREE.Vector3, side: THREE.Vector3, w: number, h: number, sn: THREE.Vector3, flip: boolean,
): void {
  const u0 = flip ? rect[2] : rect[0], u1 = flip ? rect[0] : rect[2];
  const i0 = g.vertexCount;
  for (let k = 0; k < 4; k++) {
    const a = k === 0 || k === 3 ? -0.5 : 0.5;
    const b = k < 2 ? 0 : 1;
    g.v(
      bx + side.x * a * w + up.x * b * h,
      by + side.y * a * w + up.y * b * h,
      bz + side.z * a * w + up.z * b * h,
      sn.x, sn.y, sn.z,
      u0 + (u1 - u0) * (a + 0.5), rect[1] + (rect[3] - rect[1]) * b,
    );
  }
  g.quad(i0, i0 + 1, i0 + 2, i0 + 3);
}

/** any unit vector perpendicular to n, rotated by angle `ang` about n */
function tangent(n: THREE.Vector3, ang: number, out: THREE.Vector3): THREE.Vector3 {
  const ref = Math.abs(n.y) < 0.9 ? _f.set(0, 1, 0) : _f.set(1, 0, 0);
  const t1 = _a.crossVectors(n, ref).normalize();
  const t2 = _b.crossVectors(n, t1);
  return out.copy(t1).multiplyScalar(Math.cos(ang)).addScaledVector(t2, Math.sin(ang));
}

/** Build one bush into the shared core / card builders. */
export function buildBush(o: Obstacle, out: BushOut, ground: HeightSource, atlas: LeafAtlas, shake: number): void {
  const kind = BUSH_KINDS[o.variant] ?? 'laurel';
  const st = style(kind);
  const clipped = !!st.clipped;
  const r = rng(o.variant * 131 + 7);
  const R = o.canopyRadius ?? o.radius;
  const H = o.height;
  const gy = ground.heightAt(o.x, o.z);
  // envelope: an ellipsoid whose top is at gy + H and whose lower part is sunk into the ground, so the bush sits on
  // a broad base instead of balancing on a point
  const cy = gy + H * (clipped ? 0.4 : 0.44);
  const ry = gy + H - cy;
  const floorY = gy - 0.04;
  const seed = o.variant * 3.7;

  // envelope radius factor in direction d (unit): soft lobes plus finer lumps
  const lump = (dx: number, dy: number, dz: number): number => {
    const n1 = noise3(dx * 1.5 + seed, dy * 1.5, dz * 1.5, o.variant) * 0.65 + noise3(dx * 3 - seed, dy * 3, dz * 3, o.variant + 3) * 0.35;
    const n2 = noise3(dx * 6.5, dy * 6.5 + seed, dz * 6.5, o.variant + 7);
    return clipped ? 1 + 0.1 * n1 + 0.035 * n2 : 1 + 0.22 * n1 + 0.06 * n2;
  };
  // point on the envelope (scaled by k) in direction d
  const envPoint = (dx: number, dy: number, dz: number, k: number, outP: THREE.Vector3): THREE.Vector3 => {
    const l = lump(dx, dy, dz) * k;
    return outP.set(o.x + dx * R * l, cy + dy * ry * l, o.z + dz * R * l);
  };
  // outward normal of the plain ellipsoid in direction d
  const ellN = (dx: number, dy: number, dz: number, outN: THREE.Vector3): THREE.Vector3 =>
    outN.set(dx / R, dy / ry, dz / R).normalize();
  // the bush bends as one body (smooth phase over the envelope), stiffer low down and when clipped
  const corePh = (o.variant * 0.6180339) % 1;
  const bendAt = (y: number): number => {
    const hf = Math.min(1, Math.max(0, (y - gy) / H));
    return clipped ? 0.2 + 0.25 * hf : 0.3 + 0.4 * hf;
  };
  const phaseAt = (dx: number, dz: number): number => corePh + 0.08 * (dx + dz);

  // ---- core: displaced ellipsoid, flat bottom below the ground ------------------------------------------------
  {
    const geo = new THREE.IcosahedronGeometry(1, clipped ? 9 : 5);
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const core = out.core;
    // loose shrubs: a small, near-black core = the shaded inside of the bush. Box: the visible clipped surface.
    const coreScale = clipped ? 0.96 : 0.6;
    const coreCol = clipped ? st.coreColor : st.coreColor.clone().multiplyScalar(0.45);
    const v = new THREE.Vector3();
    const tri: THREE.Vector3[] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const nrm: THREE.Vector3[] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const ao: number[] = [0, 0, 0];
    const ph: number[] = [0, 0, 0];
    const surfAt = (d: THREE.Vector3, outP: THREE.Vector3): THREE.Vector3 => {
      envPoint(d.x, d.y, d.z, coreScale, outP);
      if (outP.y < floorY) outP.y = floorY;
      return outP;
    };
    const base = core.vertexCount;
    for (let i = 0; i < pos.count; i += 3) {
      for (let k = 0; k < 3; k++) {
        v.fromBufferAttribute(pos, i + k).normalize();
        surfAt(v, tri[k]);
        // normal of the displaced surface (finite differences): the lumps shade, not just the ellipsoid gradient
        const n = ellN(v.x, v.y, v.z, nrm[k]);
        tangent(n, 0, _t);
        _u.crossVectors(n, _t);
        const e = 0.04;
        surfAt(_s.copy(v).addScaledVector(_t, e).normalize(), _c);
        surfAt(_s.copy(v).addScaledVector(_t, -e).normalize(), _d);
        _c.sub(_d);
        surfAt(_s.copy(v).addScaledVector(_u, e).normalize(), _d);
        surfAt(_s.copy(v).addScaledVector(_u, -e).normalize(), _s);
        _d.sub(_s);
        _s.crossVectors(_c, _d);
        if (_s.lengthSq() > 1e-12) {
          _s.normalize();
          if (_s.dot(n) < 0) _s.negate();
          n.lerp(_s, 0.85).normalize();
        }
        // cavity / ambient occlusion: dark underneath and in the dips between lobes
        const dip = lump(v.x, v.y, v.z) - 1;
        const up = THREE.MathUtils.smoothstep(v.y, -0.5, 0.75);
        ao[k] = clipped
          ? (0.42 + 0.58 * up) * (1 + 2.2 * Math.min(0, dip))
          : (0.3 + 0.7 * up) * (0.75 + 1.5 * Math.min(0.15, dip));
        ph[k] = phaseAt(v.x, v.z);
      }
      // per-triangle box mapping in world metres (0.6 m texture): no stretching, no pole, no seam band
      _s.subVectors(tri[1], tri[0]).cross(_c.subVectors(tri[2], tri[0]));
      const ax = Math.abs(_s.x), ay = Math.abs(_s.y), az = Math.abs(_s.z);
      for (let k = 0; k < 3; k++) {
        const p = tri[k];
        let uu: number, ww: number;
        if (ay >= ax && ay >= az) { uu = p.x; ww = p.z; }
        else if (ax >= az) { uu = p.z; ww = p.y; }
        else { uu = p.x; ww = p.y; }
        core.setColor(coreCol, Math.max(0.12, ao[k]));
        core.setSway(bendAt(p.y), ph[k], shake, 0.12);
        core.v(p.x, p.y, p.z, nrm[k].x, nrm[k].y, nrm[k].z, uu / 0.6, ww / 0.6);
      }
      core.tri(base + i, base + i + 1, base + i + 2);
    }
    geo.dispose();
  }

  // envelope area (approximate ellipsoid surface) drives the card counts
  const area = 4 * Math.PI * ((R * R * 2 + ry * ry) / 3);
  const cards = out.cards;
  const leafRect = atlas.rect(st.leafCell);
  const P = new THREE.Vector3();
  const N = new THREE.Vector3();
  const up = new THREE.Vector3();
  const side = new THREE.Vector3();
  const sn = new THREE.Vector3();
  const tint = (c: THREE.Color, ao: number): void => {
    const vv = 0.85 + r() * 0.3;
    cards.setColor([c.r * vv * ao, c.g * vv * ao, c.b * vv * ao]);
  };
  // random direction on the unit sphere with dy >= minDy
  const dir = (minDy: number, outD: THREE.Vector3): THREE.Vector3 => {
    const dy = minDy + (1 - minDy) * r();
    const th = r() * Math.PI * 2;
    const s = Math.sqrt(Math.max(0, 1 - dy * dy));
    return outD.set(Math.cos(th) * s, dy, Math.sin(th) * s);
  };
  const D = new THREE.Vector3();

  if (clipped) {
    // ---- clipped box: shingles of small leaf cards lying on the surface, tilted slightly outwards -------------
    const nShingle = Math.round((area / (st.cardSize * st.cardSize)) * 1.7 * st.density);
    for (let i = 0; i < nShingle; i++) {
      dir(-0.45, D);
      envPoint(D.x, D.y, D.z, 0.975 + 0.035 * r(), P);
      if (P.y < gy + 0.03) continue;
      ellN(D.x, D.y, D.z, N);
      tangent(N, r() * Math.PI * 2, _t);
      const tilt = 0.12 + 0.38 * r();
      up.copy(_t).multiplyScalar(Math.cos(tilt)).addScaledVector(N, Math.sin(tilt)).normalize();
      side.crossVectors(up, N).normalize();
      const size = st.cardSize * (0.8 + 0.45 * r());
      sn.copy(N);
      const hf = (P.y - gy) / H;
      tint(st.leafColor, (0.6 + 0.4 * THREE.MathUtils.smoothstep(D.y, -0.4, 0.7)) * (0.9 + 0.1 * hf));
      cards.setSway(bendAt(P.y), phaseAt(D.x, D.z) + 0.03 * r(), shake, 0.35);
      card(cards, leafRect, P.x - up.x * size * 0.4, P.y - up.y * size * 0.4, P.z - up.z * size * 0.4, up, side, size, size, sn, r() < 0.5);
    }
    // ---- sprigs: short radial cards whose leafy tips poke 1-4 cm out of the clipped surface (ragged outline) ----
    const nSprig = Math.round((area / 0.01) * 0.6 * st.density);
    for (let i = 0; i < nSprig; i++) {
      dir(-0.35, D);
      ellN(D.x, D.y, D.z, N);
      envPoint(D.x, D.y, D.z, 0.96, P);
      if (P.y < gy + 0.04) continue;
      tangent(N, r() * Math.PI * 2, _t);
      up.copy(N).addScaledVector(_t, 0.25 + 0.4 * r()).normalize();
      tangent(up, r() * Math.PI * 2, side);
      const size = 0.075 + 0.055 * r();
      const poke = 0.015 + 0.035 * r();
      sn.copy(N);
      tint(st.leafColor, 0.75 + 0.3 * THREE.MathUtils.smoothstep(D.y, -0.3, 0.8));
      cards.setSway(bendAt(P.y), phaseAt(D.x, D.z) + 0.05 * r(), shake, 0.6);
      const b = poke - size;
      card(cards, leafRect, P.x + up.x * b, P.y + up.y * b, P.z + up.z * b, up, side, size * 1.1, size, sn, r() < 0.5);
    }
  } else {
    // ---- loose shrub: leaf sprays through the outer half of the volume, rising outwards -------------------------
    const nCards = Math.round((area / (st.cardSize * st.cardSize)) * 6.5 * st.density);
    for (let i = 0; i < nCards; i++) {
      dir(-0.5, D);
      // most sprays near the envelope, some deeper inside to fill the volume
      const depth = Math.sqrt(r());
      const k = 0.62 + 0.44 * depth;
      envPoint(D.x, D.y, D.z, k, P);
      if (P.y < gy + 0.03) P.y = gy + 0.03 + r() * 0.05;
      ellN(D.x, D.y, D.z, N);
      emitSpray(cards, leafRect, P, N, st.cardSize * (0.75 + 0.45 * r()), r);
      tint(st.leafColor, (0.42 + 0.58 * depth * depth) * (0.72 + 0.28 * THREE.MathUtils.smoothstep(D.y, -0.5, 0.8)));
      cards.setSway(bendAt(P.y), phaseAt(D.x, D.z) + 0.06 * r(), shake, 0.85);
      flushSpray(cards);
    }
  }

  // ---- skirt: low cards around the foot, leaning out over the ground (no hard bottom edge / floating look) -----
  {
    const circ = 2 * Math.PI * R;
    const sz = clipped ? st.cardSize * 1.1 : st.cardSize * 0.85;
    const nSkirt = Math.round((circ / sz) * (clipped ? 2.2 : 1.8));
    for (let i = 0; i < nSkirt; i++) {
      const th = (i / nSkirt) * Math.PI * 2 + (r() - 0.5) * 0.3;
      const ca = Math.cos(th), sa = Math.sin(th);
      // where the envelope meets the ground in this direction
      const env = lump(ca, -0.3, sa) * (clipped ? 0.97 : 0.88);
      const rad = R * env * (clipped ? 0.62 + 0.12 * r() : 0.62 + 0.25 * r());
      const px = o.x + ca * rad, pz = o.z + sa * rad;
      const py = ground.heightAt(px, pz) - 0.02;
      N.set(ca, 0.35, sa).normalize();
      const lean = clipped ? 0.35 + 0.35 * r() : 0.45 + 0.4 * r();
      up.set(ca * lean, 1, sa * lean).normalize();
      _t.set(-sa, 0, ca);
      side.copy(_t).addScaledVector(up, -_t.dot(up)).normalize();
      const size = sz * (0.8 + 0.4 * r());
      sn.copy(N);
      tint(st.leafColor, clipped ? 0.5 + 0.15 * r() : 0.45 + 0.2 * r());
      cards.setSway(bendAt(py) * 0.8, phaseAt(ca, sa) + 0.05 * r(), shake, 0.5);
      card(cards, leafRect, px, py, pz, up, side, size, size, sn, r() < 0.5);
    }
  }

  // ---- flower heads ------------------------------------------------------------------------------------------
  if (st.flowerCell !== undefined && st.flowers) {
    const fr = atlas.rect(st.flowerCell);
    const fs = st.flowerSize ?? 0.4;
    for (let i = 0; i < st.flowers; i++) {
      dir(0.0, D);
      D.y = 0.05 + 0.8 * D.y;
      D.normalize();
      // heads sit on the outside of the leaf mass
      envPoint(D.x, D.y, D.z, 1.03 + r() * 0.08, P);
      ellN(D.x, D.y, D.z, N);
      const size = fs * (0.85 + 0.3 * r());
      tint(WHITE, 0.9 + r() * 0.15);
      cards.setSway(bendAt(P.y), phaseAt(D.x, D.z) + 0.1 * r(), shake, 0.4);
      flowerHead(cards, fr, P, N, size, r);
    }
  }
}

// a leaf spray rising outwards from the bush (shared by the loose shrubs); emitted in two steps so the caller can set
// colour/sway between orientation and geometry without allocating
const _spray = { rect: [0, 0, 0, 0] as [number, number, number, number], b: new THREE.Vector3(), up: new THREE.Vector3(), side: new THREE.Vector3(), sn: new THREE.Vector3(), size: 0, flip: false };
function emitSpray(_g: GeoBuilder, rect: [number, number, number, number], P: THREE.Vector3, outN: THREE.Vector3, size: number, r: () => number): void {
  const s = _spray;
  s.rect = rect;
  // card plane roughly tangent to the surface, rising outwards; base inside the bush
  s.up.set(outN.x + (r() - 0.5) * 0.8, outN.y + 0.5 + r() * 0.5, outN.z + (r() - 0.5) * 0.8).normalize();
  const nrm = _a.set(outN.x + (r() - 0.5), outN.y + 0.3, outN.z + (r() - 0.5)).normalize();
  s.side.crossVectors(s.up, nrm);
  if (s.side.lengthSq() < 1e-6) s.side.set(1, 0, 0);
  s.side.normalize();
  const fn = _b.crossVectors(s.side, s.up).normalize();
  s.sn.copy(outN).multiplyScalar(0.75).addScaledVector(fn, fn.dot(outN) >= 0 ? 0.25 : -0.25).normalize();
  s.size = size;
  s.flip = r() < 0.5;
  s.b.copy(P).addScaledVector(s.up, -size * 0.35);
}
function flushSpray(g: GeoBuilder): void {
  const s = _spray;
  card(g, s.rect, s.b.x, s.b.y, s.b.z, s.up, s.side, s.size, s.size, s.sn, s.flip);
}

/**
 * A round mophead: three floret discs facing outwards, one square to the head's axis and two tilted ~40° away from
 * it in perpendicular directions (a faceted dome). From any outside view at least two discs are seen well off
 * edge-on, so the head keeps its round shape from the side, and no card ever shows as a line across the others.
 */
const _hn = new THREE.Vector3();
const _q = new THREE.Quaternion();
function flowerHead(g: GeoBuilder, rect: [number, number, number, number], P: THREE.Vector3, outN: THREE.Vector3, size: number, r: () => number): void {
  const axis = _c.copy(outN).add(_d.set(0, 0.6, 0)).normalize();
  const a0 = r() * Math.PI * 2;
  for (let k = 0; k < 3; k++) {
    // disc normal: the axis, or tilted about a tangent direction
    _hn.copy(axis);
    if (k > 0) {
      tangent(axis, a0 + (k - 1) * Math.PI * 0.5, _t);
      _q.setFromAxisAngle(_t, (k === 1 ? 1 : -1) * (0.62 + 0.15 * r()));
      _hn.applyQuaternion(_q);
    }
    // card "up" = the uphill tangent so the cell's base leaves hang below the head
    const upT = _u.set(0, 1, 0).addScaledVector(_hn, -_hn.y);
    if (upT.lengthSq() < 1e-4) tangent(_hn, 0, upT);
    upT.normalize();
    const side = _t.crossVectors(upT, _hn).normalize();
    const s = size * (k === 0 ? 1 : 0.82);
    // the floret disc (centred at v ~0.59 of the cell) lands on the dome: the square one in front, tilted ones a
    // little behind and off to their side
    const b = _s.copy(P).addScaledVector(_hn, (k === 0 ? 0.04 : -0.02) * size).addScaledVector(upT, -0.59 * s);
    card(g, rect, b.x, b.y, b.z, upT, side, s, s, axis, r() < 0.5);
  }
}

/**
 * Legacy card helper (used by the hedges in Surroundings): a leaf card roughly tangent to the surface, rising
 * outwards, with its base inside the foliage.
 */
export function addCard(
  g: GeoBuilder, _atlas: LeafAtlas, rect: [number, number, number, number],
  px: number, py: number, pz: number, outN: THREE.Vector3, size: number, r: () => number,
  col: THREE.Color, ao: number, hf: number, shake: number, flower = false,
): void {
  const up = new THREE.Vector3(outN.x + (r() - 0.5) * 0.8, outN.y + 0.6 + r() * 0.5, outN.z + (r() - 0.5) * 0.8).normalize();
  let nrm = new THREE.Vector3(outN.x + (r() - 0.5), outN.y + 0.3, outN.z + (r() - 0.5)).normalize();
  if (flower) nrm = outN.clone().add(new THREE.Vector3(0, 0.5, 0)).normalize();
  const side = new THREE.Vector3().crossVectors(up, nrm);
  if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
  side.normalize();
  const fn = new THREE.Vector3().crossVectors(side, up).normalize();
  const sn = outN.clone().multiplyScalar(0.75).addScaledVector(fn, fn.dot(outN) >= 0 ? 0.25 : -0.25).normalize();
  const v = 0.85 + r() * 0.3;
  g.setColor([col.r * v * ao, col.g * v * ao, col.b * v * ao]);
  g.setSway(0.55 + 0.45 * Math.min(1, Math.max(0, hf)), r(), shake, flower ? 0.4 : 0.9);
  const flip = r() < 0.5;
  const back = flower ? 0.45 : 0.35;
  card(g, rect, px - up.x * size * back, py - up.y * size * back, pz - up.z * size * back, up, side, size, size, sn, flip);
  if (flower) {
    const sn2 = outN.clone().multiplyScalar(0.75).addScaledVector(side, side.dot(outN) >= 0 ? 0.25 : -0.25).normalize();
    card(g, rect, px - up.x * size * back, py - up.y * size * back, pz - up.z * size * back, up, fn.multiplyScalar(0.85), size, size, sn2, flip);
  }
}
