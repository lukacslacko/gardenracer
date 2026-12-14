// Small garden props, all tucked against the fence or the shed so nothing rigid stands in drivable space:
// a teak bench on the patio against the west fence, terracotta pots, watering can by the shed door, a
// wheelbarrow and compost bin behind the shed, a spade leaning on the shed. Owner: garden agent.
import * as THREE from 'three';
import { rng } from '../core/math';
import type { GeoBuilder } from './geoBuilder';
import { srgb, type HeightSource } from './gardenShared';
import { GRAVEL_AREA, IS_CUSTOM_GARDEN, OBSTACLES } from './layout';
import { LEAF, type LeafAtlas } from './leafAtlas';

export interface PropsOut {
  wood: GeoBuilder;
  iron: GeoBuilder;
  /** painted / terracotta / plastic (vertex coloured, dielectric) */
  paint: GeoBuilder;
  /** galvanised metal */
  metal: GeoBuilder;
  /** leaf cards */
  cards: GeoBuilder;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();

function M(x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.Matrix4 {
  return _m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s);
}

function lathe(g: GeoBuilder, profile: Array<[number, number]>, m: THREE.Matrix4, seg = 20): void {
  const geo = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), seg);
  g.addGeometry(geo, m);
  geo.dispose();
}

export function buildProps(out: PropsOut, ground: HeightSource, atlas: LeafAtlas): void {
  // only the original garden includes the patio furniture, pots and shed clutter
  if (IS_CUSTOM_GARDEN) return;
  const r = rng(555);
  // ---- bench on the patio, back against the west fence ----------------------------------------------------
  {
    const bz = (GRAVEL_AREA.z0 + GRAVEL_AREA.z1) / 2 + 0.2;
    const bx = -14 + 0.06 + 0.27; // back of the bench ~6 cm from the fence boards
    const gy = ground.heightAt(bx, bz);
    const L = 1.5;
    const W = out.wood;
    const teak = srgb(0xe8c8a0);
    // seat slats (run along z)
    for (let i = 0; i < 5; i++) {
      const x = bx + 0.2 - i * 0.1;
      W.setColor(teak, 0.9 + r() * 0.15);
      W.box(M(x, gy + 0.44, bz, Math.PI / 2, 0, 0), 0.08, L, 0.025, 0.5, 1.0, r(), r());
    }
    // back slats (leaning)
    for (let i = 0; i < 3; i++) {
      const y = gy + 0.58 + i * 0.12;
      W.setColor(teak, 0.9 + r() * 0.15);
      W.box(M(bx - 0.24 - i * 0.025, y, bz, Math.PI / 2, 0, 0), 0.022, L - 0.06, 0.09, 0.5, 1.0, r(), r());
    }
    // cast-iron ends + arm rests
    const I = out.iron;
    for (const s of [-1, 1]) {
      const z = bz + s * (L / 2 - 0.06);
      I.box(M(bx + 0.18, gy + 0.22, z), 0.04, 0.44, 0.04);
      I.box(M(bx - 0.22, gy + 0.45, z, 0, 0, -0.12), 0.04, 0.9, 0.04);
      I.box(M(bx, gy + 0.43, z), 0.5, 0.035, 0.035);
      I.box(M(bx - 0.02, gy + 0.08, z), 0.46, 0.03, 0.03);
      W.setColor(teak, 0.85);
      W.box(M(bx - 0.02, gy + 0.66, z), 0.5, 0.035, 0.07, 0.5, 1.0, r(), r());
      I.box(M(bx + 0.18, gy + 0.55, z), 0.03, 0.22, 0.03);
    }
  }

  // ---- terracotta pots against fences ---------------------------------------------------------------------
  const terracotta = srgb(0xb8683e);
  const pots: Array<[number, number, number, 'box' | 'flowers' | 'grass']> = [
    [-13.62, 9.62, 0.24, 'box'],
    [-13.05, 9.7, 0.16, 'flowers'],
    [-13.66, 6.55, 0.2, 'grass'],
    [-3.42, 9.7, 0.2, 'box'],
    [-0.58, 9.72, 0.17, 'flowers'],
  ];
  for (const [x, z, rad, plant] of pots) {
    const gy = ground.heightAt(x, z);
    const h = rad * 1.45;
    out.paint.setColor(terracotta, 0.85 + r() * 0.2);
    out.paint.setSway(0, 0, -1, 0);
    lathe(out.paint, [[rad * 0.62, 0], [rad * 0.66, 0.01], [rad * 0.95, h * 0.85], [rad * 1.08, h * 0.86], [rad * 1.08, h], [rad * 0.98, h], [rad * 0.94, h * 0.9]], M(x, gy - 0.01, z));
    // soil
    out.paint.setColor(srgb(0x3a2a1c));
    lathe(out.paint, [[0, h * 0.86], [rad * 0.93, h * 0.86]], M(x, gy - 0.01, z), 16);
    // plant
    const top = gy + h * 0.86;
    const g = out.cards;
    if (plant === 'box') {
      const rect = atlas.rect(LEAF.box);
      const R = rad * 1.25;
      for (let i = 0; i < 70; i++) {
        const th = r() * Math.PI * 2, u = r() * 2 - 1;
        const s = Math.sqrt(1 - u * u);
        const n = new THREE.Vector3(Math.cos(th) * s, u, Math.sin(th) * s);
        const c = new THREE.Vector3(x, top + R * 0.95, z).addScaledVector(n, R * (0.85 + r() * 0.15));
        card(g, rect, c, n, 0.2, r, srgb(0xeef4e8), 0.6 + 0.4 * (u * 0.5 + 0.5));
      }
    } else {
      const rect = atlas.rect(plant === 'flowers' ? LEAF.meadow : LEAF.tuft);
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI;
        const w = rad * 2.6, hh = plant === 'flowers' ? 0.38 : 0.5;
        const base = g.vertexCount;
        g.setColor(plant === 'flowers' ? new THREE.Color(1, 1, 1) : srgb(0xc8d8a8));
        const ph = r(); // one phase per card: per-vertex phases shear the card
        for (let i = 0; i < 4; i++) {
          const uu = i === 0 || i === 3 ? -0.5 : 0.5, vv = i < 2 ? 0 : 1;
          g.setSway(vv * 0.8, ph, -1, vv * 0.6);
          g.v(x + Math.cos(a) * uu * w, top + vv * hh, z + Math.sin(a) * uu * w, 0, 1, 0, rect[0] + (rect[2] - rect[0]) * (uu + 0.5), rect[1] + (rect[3] - rect[1]) * vv);
        }
        g.quad(base, base + 1, base + 2, base + 3);
      }
    }
  }

  // ---- shed corner: watering can, wheelbarrow, compost bin, spade -------------------------------------------
  const shed = OBSTACLES.find((o) => o.id === 'shed');
  if (shed) {
    const x0 = shed.x - (shed.halfX ?? 1.6), x1 = shed.x + (shed.halfX ?? 1.6);
    const z0 = shed.z - (shed.halfZ ?? 1.4), z1 = shed.z + (shed.halfZ ?? 1.4);
    // watering can by the door (west of it), against the south wall
    {
      const x = x0 + 0.22, z = z1 + 0.14;
      const gy = ground.heightAt(x, z);
      const Mt = out.metal;
      Mt.setColor(srgb(0xb8bcbc));
      Mt.setSway(0, 0, -1, 0);
      const ry = 0.4;
      const body = new THREE.CylinderGeometry(0.095, 0.11, 0.24, 18);
      Mt.addGeometry(body, M(x, gy + 0.12, z, 0, ry, 0));
      body.dispose();
      const spout = new THREE.CylinderGeometry(0.012, 0.02, 0.38, 8);
      const dx = Math.cos(ry), dz = -Math.sin(ry);
      Mt.addGeometry(spout, M(x + dx * 0.2, gy + 0.2, z + dz * 0.2, 0, ry, -0.9));
      spout.dispose();
      const rose = new THREE.CylinderGeometry(0.03, 0.016, 0.04, 10);
      Mt.addGeometry(rose, M(x + dx * 0.36, gy + 0.32, z + dz * 0.36, 0, ry, -0.9));
      rose.dispose();
      const handle = new THREE.TorusGeometry(0.1, 0.01, 6, 14, Math.PI);
      Mt.addGeometry(handle, M(x, gy + 0.24, z, 0, ry, 0));
      handle.dispose();
    }
    // wheelbarrow in the gap behind the shed's east wall (north of the water butt)
    {
      const x = (x1 + 14) / 2 + 0.02, z = shed.z - 0.25;
      const gy = ground.heightAt(x, z);
      const P = out.paint;
      P.setColor(srgb(0x2e6a3a));
      P.setSway(0, 0, -1, 0);
      // tray: tapered open box from a lathe with 4 segments
      const tray = new THREE.CylinderGeometry(0.42, 0.26, 0.28, 4, 1, true);
      tray.scale(0.75, 1, 1.25);
      P.addGeometry(tray, M(x, gy + 0.45, z, 0, Math.PI / 4, 0).multiply(new THREE.Matrix4().makeScale(1, 1, 1)));
      tray.dispose();
      const trayIn = new THREE.CylinderGeometry(0.26, 0.26, 0.01, 4, 1);
      trayIn.scale(0.75, 1, 1.25);
      P.setColor(srgb(0x224a2a));
      P.addGeometry(trayIn, M(x, gy + 0.31, z, 0, Math.PI / 4, 0));
      trayIn.dispose();
      // wheel
      P.setColor(srgb(0x1a1a1a));
      const tyre = new THREE.TorusGeometry(0.15, 0.05, 8, 18);
      P.addGeometry(tyre, M(x, gy + 0.2, z - 0.55, 0, Math.PI / 2, 0));
      tyre.dispose();
      P.setColor(srgb(0xc0301e));
      const hub = new THREE.CylinderGeometry(0.1, 0.1, 0.05, 14);
      P.addGeometry(hub, M(x, gy + 0.2, z - 0.55, 0, 0, Math.PI / 2));
      hub.dispose();
      // frame + handles
      const I = out.iron;
      for (const s of [-1, 1]) {
        I.box(M(x + s * 0.2, gy + 0.3, z + 0.05, -0.32, 0, 0), 0.03, 0.03, 1.25);
        I.box(M(x + s * 0.18, gy + 0.16, z + 0.3), 0.025, 0.32, 0.025);
        out.wood.setColor(srgb(0xc8a070));
        out.wood.box(M(x + s * 0.22, gy + 0.52, z + 0.68, Math.PI / 2 - 0.3, 0, 0), 0.04, 0.4, 0.04, 0.5, 1.0, r(), r());
      }
    }
    // compost bin in the gap behind the shed
    {
      const x = x1 - 0.2, z = (z0 - 10) / 2 - 0.02;
      const gy = ground.heightAt(x, z);
      out.paint.setColor(srgb(0x1e3a22));
      out.paint.setSway(0, 0, -1, 0);
      lathe(out.paint, [[0.34, 0], [0.33, 0.6], [0.28, 0.82], [0.12, 0.92], [0, 0.93]], M(x, gy - 0.02, z), 18);
      out.paint.setColor(srgb(0x182e1a));
      const hatch = new THREE.BoxGeometry(0.22, 0.2, 0.02);
      out.paint.addGeometry(hatch, M(x, gy + 0.15, z + 0.33));
      hatch.dispose();
    }
    // spade leaning on the west wall near the north corner
    {
      const x = x0 - 0.12, z = z0 + 0.35;
      const gy = ground.heightAt(x, z);
      out.wood.setColor(srgb(0xd0a878));
      out.wood.box(M(x + 0.05, gy + 0.55, z, 0, 0, -0.12), 0.035, 0.9, 0.035, 0.5, 1.0, r(), r());
      out.metal.setColor(srgb(0x8a8a88));
      out.metal.box(M(x - 0.01, gy + 0.1, z, 0, 0, -0.12), 0.012, 0.28, 0.19);
      out.iron.box(M(x + 0.1, gy + 1.02, z, 0, 0, -0.12), 0.03, 0.04, 0.14);
    }
  }
}

function card(g: GeoBuilder, rect: [number, number, number, number], c: THREE.Vector3, n: THREE.Vector3, size: number, r: () => number, col: THREE.Color, ao: number): void {
  const up = new THREE.Vector3(n.x + (r() - 0.5), n.y + 0.8, n.z + (r() - 0.5)).normalize();
  const side = new THREE.Vector3().crossVectors(up, n);
  if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
  side.normalize();
  g.setColor(col, ao * (0.85 + r() * 0.3));
  g.setSway(0.4, r(), -1, 0.6);
  const base = g.vertexCount;
  const bx = c.x - up.x * size * 0.4, by = c.y - up.y * size * 0.4, bz = c.z - up.z * size * 0.4;
  for (let i = 0; i < 4; i++) {
    const a = i === 0 || i === 3 ? -0.5 : 0.5, b = i < 2 ? 0 : 1;
    g.v(bx + side.x * a * size + up.x * b * size, by + side.y * a * size + up.y * b * size, bz + side.z * a * size + up.z * b * size,
      n.x, n.y, n.z, rect[0] + (rect[2] - rect[0]) * (a + 0.5), rect[1] + (rect[3] - rect[1]) * b);
  }
  g.quad(base, base + 1, base + 2, base + 3);
}
