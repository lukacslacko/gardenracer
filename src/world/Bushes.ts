// Dense leafy shrubs: a lumpy leafy core (hedge texture) wrapped in alpha-tested leaf cards and flower heads.
// They sway in the wind, part around the car driving through them and shake on contact. Owner: garden agent.
import * as THREE from 'three';
import { fbm2, rng } from '../core/math';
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
  /** clipped topiary (smooth, few cards) */
  clipped?: boolean;
}

function style(kind: BushKind): BushStyle {
  switch (kind) {
    case 'rhodo': return { leafCell: LEAF.rhodo, leafColor: srgb(0xf4f4f0), coreColor: srgb(0xd8e0d0), cardSize: 0.5, density: 1.0, flowerCell: LEAF.rhodo, flowers: 0 };
    case 'hydBlue': return { leafCell: LEAF.hydLeaf, leafColor: srgb(0xf4f4f0), coreColor: srgb(0xd8e0d0), cardSize: 0.48, density: 0.9, flowerCell: LEAF.hydBlue, flowers: 26 };
    case 'hydPink': return { leafCell: LEAF.hydLeaf, leafColor: srgb(0xf4f4f0), coreColor: srgb(0xd8e0d0), cardSize: 0.5, density: 0.9, flowerCell: LEAF.hydPink, flowers: 30 };
    case 'box': return { leafCell: LEAF.box, leafColor: srgb(0xf4f4f0), coreColor: srgb(0xd8e0d0), cardSize: 0.32, density: 0.8, clipped: true };
    case 'laurel': return { leafCell: LEAF.laurel, leafColor: srgb(0xf4f4f0), coreColor: srgb(0xd8e0d0), cardSize: 0.55, density: 1.1 };
    case 'privet':
    default: return { leafCell: LEAF.privet, leafColor: srgb(0xf4f4f0), coreColor: srgb(0xd8e0d0), cardSize: 0.4, density: 1.1 };
  }
}

export interface BushOut {
  /** core lumps (hedge material, sway + push) */
  core: GeoBuilder;
  /** leaf/flower cards (foliage material) */
  cards: GeoBuilder;
}

/** Build one bush. Returns its centre (for shake bookkeeping). */
export function buildBush(o: Obstacle, out: BushOut, ground: HeightSource, atlas: LeafAtlas, shake: number): void {
  const kind = BUSH_KINDS[o.variant] ?? 'laurel';
  const st = style(kind);
  const r = rng(o.variant * 131 + 7);
  const R = o.canopyRadius ?? o.radius;
  const H = o.height;
  const gy = ground.heightAt(o.x, o.z);
  const cy = gy + H * 0.48;
  const ry = H * 0.52;
  const seed = o.variant * 3.7;

  // radius of the lumpy envelope in direction (dx, dy, dz)
  const lump = (dx: number, dy: number, dz: number): number => {
    const a = Math.atan2(dz, dx);
    const n = fbm2(Math.cos(a) * 1.3 + seed, dy * 1.6 + Math.sin(a) * 1.3, 3, o.variant);
    return st.clipped ? 1 + 0.04 * n : 1 + 0.2 * n;
  };

  // ---- core: displaced sphere, flattened at the bottom -----------------------------------------------------
  const geo = new THREE.IcosahedronGeometry(1, st.clipped ? 4 : 3);
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  const core = out.core;
  const coreScale = st.clipped ? 0.98 : 0.8;
  // The icosahedron is non-indexed: every corner exists once per triangle. The wind phase must therefore be a smooth
  // function of the (shared) direction, never a per-vertex random number, or neighbouring triangles sway apart and
  // the core tears into a see-through cage. A clipped topiary is stiffer than a loose shrub.
  const corePh = (o.variant * 0.6180339) % 1;
  const coreBend = st.clipped ? 0.55 : 1;
  const base = core.vertexCount;
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const k = lump(v.x, v.y, v.z) * coreScale;
    let px = v.x * R * k, py = v.y * ry * k, pz = v.z * R * k;
    // flatten the bottom into the ground
    if (cy + py < gy - 0.05) py = gy - 0.05 - cy;
    px += o.x;
    pz += o.z;
    py += cy;
    // AO: darker low down and underneath
    const ao = 0.45 + 0.55 * THREE.MathUtils.smoothstep(v.y, -0.6, 0.7);
    core.setColor(st.coreColor, ao);
    const hf = Math.max(0, (py - gy) / H);
    r(); // keep the random sequence (and so the card layout) as it was
    core.setSway((0.25 + 0.75 * hf) * coreBend, corePh + 0.08 * (v.x + v.z), shake, 0.15);
    // normal: ellipsoid gradient
    const nx = v.x / R, ny = v.y / ry, nz = v.z / R;
    const nl = Math.hypot(nx, ny, nz);
    // uv: cylindrical (texture world size 0.6 m)
    const u = (Math.atan2(v.z, v.x) / (Math.PI * 2)) * (Math.PI * 2 * R) / 0.6;
    const w = (py - gy) / 0.6;
    core.v(px, py, pz, nx / nl, ny / nl, nz / nl, u, w);
  }
  const idx = geo.getIndex();
  if (idx) for (let i = 0; i < idx.count; i += 3) core.tri(base + idx.getX(i), base + idx.getX(i + 1), base + idx.getX(i + 2));
  else for (let i = 0; i < pos.count; i += 3) core.tri(base + i, base + i + 1, base + i + 2);
  geo.dispose();
  // fix the cylindrical uv seam roughly by leaving it (texture is busy enough)

  // ---- leaf cards over the surface -------------------------------------------------------------------------
  const area = 4 * Math.PI * Math.pow((R * R * 2 + ry * ry) / 3, 1);
  const nCards = Math.round((area / (st.cardSize * st.cardSize)) * 2.2 * st.density * (st.clipped ? 0.5 : 1));
  const cards = out.cards;
  const leafRect = atlas.rect(st.leafCell);
  for (let i = 0; i < nCards; i++) {
    // random direction biased to the upper hemisphere
    const u = r() * 2 - 1;
    const th = r() * Math.PI * 2;
    let dy = u * 0.9 + 0.1;
    const s = Math.sqrt(Math.max(0, 1 - dy * dy));
    let dx = Math.cos(th) * s, dz = Math.sin(th) * s;
    if (dy < -0.55) dy = -0.55;
    const k = lump(dx, dy, dz) * (st.clipped ? 0.94 + r() * 0.1 : 0.78 + r() * 0.3);
    const px = o.x + dx * R * k, pz = o.z + dz * R * k;
    let py = cy + dy * ry * k;
    if (py < gy + 0.04) py = gy + 0.04 + r() * 0.05;
    const nrm = new THREE.Vector3(dx / R, dy / ry, dz / R).normalize();
    addCard(cards, atlas, leafRect, px, py, pz, nrm, st.cardSize * (0.8 + 0.4 * r()), r, st.leafColor,
      0.5 + 0.5 * Math.pow(k, 2) * (0.6 + 0.4 * (dy * 0.5 + 0.5)), (py - gy) / H, shake);
  }
  // ---- flower heads ------------------------------------------------------------------------------------------
  if (st.flowerCell !== undefined && st.flowers) {
    const fr = atlas.rect(st.flowerCell);
    for (let i = 0; i < st.flowers; i++) {
      const th = r() * Math.PI * 2;
      const dy = 0.05 + r() * 0.8;
      const s = Math.sqrt(1 - dy * dy);
      const dx = Math.cos(th) * s, dz = Math.sin(th) * s;
      const k = lump(dx, dy, dz) * (0.98 + r() * 0.08);
      const px = o.x + dx * R * k, pz = o.z + dz * R * k, py = cy + dy * ry * k;
      const nrm = new THREE.Vector3(dx / R, dy / ry, dz / R).normalize();
      addCard(cards, atlas, fr, px, py, pz, nrm, 0.42 + r() * 0.12, r, new THREE.Color(1, 1, 1), 0.9 + r() * 0.15, (py - gy) / H, shake, true);
    }
  }
}

export function addCard(
  g: GeoBuilder, _atlas: LeafAtlas, rect: [number, number, number, number],
  px: number, py: number, pz: number, outN: THREE.Vector3, size: number, r: () => number,
  col: THREE.Color, ao: number, hf: number, shake: number, flower = false,
): void {
  // card plane roughly tangent to the surface, rising outwards; base inside the bush
  const up = new THREE.Vector3(outN.x + (r() - 0.5) * 0.8, outN.y + 0.6 + r() * 0.5, outN.z + (r() - 0.5) * 0.8).normalize();
  let nrm = new THREE.Vector3(outN.x + (r() - 0.5), outN.y + 0.3, outN.z + (r() - 0.5)).normalize();
  if (flower) {
    // flower heads face outwards / up and sit on the surface
    nrm = outN.clone().add(new THREE.Vector3(0, 0.5, 0)).normalize();
  }
  const side = new THREE.Vector3().crossVectors(up, nrm);
  if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
  side.normalize();
  const fn = new THREE.Vector3().crossVectors(side, up).normalize();
  const sn = outN.clone().multiplyScalar(0.75).addScaledVector(fn, fn.dot(outN) >= 0 ? 0.25 : -0.25).normalize();
  const v = 0.85 + r() * 0.3;
  g.setColor([col.r * v * ao, col.g * v * ao, col.b * v * ao]);
  g.setSway(0.55 + 0.45 * Math.min(1, Math.max(0, hf)), r(), shake, flower ? 0.4 : 0.9);
  const flip = r() < 0.5;
  const u0 = flip ? rect[2] : rect[0], u1 = flip ? rect[0] : rect[2];
  const back = flower ? 0.45 : 0.35;
  const bx = px - up.x * size * back, by = py - up.y * size * back, bz = pz - up.z * size * back;
  const quad = (sx: number, sy: number, sz: number, nx: number, ny: number, nz: number) => {
    const i0 = g.vertexCount;
    for (let k = 0; k < 4; k++) {
      const a = k === 0 || k === 3 ? -0.5 : 0.5;
      const b = k < 2 ? 0 : 1;
      g.v(
        bx + sx * a * size + up.x * b * size,
        by + sy * a * size + up.y * b * size,
        bz + sz * a * size + up.z * b * size,
        nx, ny, nz,
        u0 + (u1 - u0) * (a + 0.5), rect[1] + (rect[3] - rect[1]) * b,
      );
    }
    g.quad(i0, i0 + 1, i0 + 2, i0 + 3);
  };
  quad(side.x, side.y, side.z, sn.x, sn.y, sn.z);
  if (flower) {
    // flower heads are round: a second card crossing the first (about the card's up axis) so a mophead never
    // collapses into a thin blade when seen edge-on
    const sn2 = outN.clone().multiplyScalar(0.75).addScaledVector(side, side.dot(outN) >= 0 ? 0.25 : -0.25).normalize();
    quad(fn.x * 0.85, fn.y * 0.85, fn.z * 0.85, sn2.x, sn2.y, sn2.z);
  }
}
