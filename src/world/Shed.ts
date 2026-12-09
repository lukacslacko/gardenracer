// Apex garden shed: painted shiplap walls, felt-shingle roof, cream trims, door facing the gravel path, two windows
// (reflective glass with a dim interior by day and a warm lamp-lit interior at night), gutter, downpipe and water
// butt. The footprint exactly matches the 'shed' box obstacle. Owner: garden agent.
import * as THREE from 'three';
import type { Obstacle } from './layout';
import type { GeoBuilder } from './geoBuilder';
import { srgb, type HeightSource } from './gardenShared';

export interface ShedOut {
  walls: GeoBuilder;
  roof: GeoBuilder;
  trim: GeoBuilder;
  iron: GeoBuilder;
  plastic: GeoBuilder;
  glass: GeoBuilder;
}

interface Opening { s0: number; s1: number; y0: number; y1: number }

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();

/** world frame: local X along (tx, tz), Y up, Z = X x Y (outward for walls built counter-clockwise) */
function frameAt(x: number, y: number, z: number, tx: number, tz: number): THREE.Matrix4 {
  return _m.makeBasis(new THREE.Vector3(tx, 0, tz), new THREE.Vector3(0, 1, 0), new THREE.Vector3(-tz, 0, tx)).setPosition(x, y, z);
}

export interface ShedInfo {
  /** window glass centres and outward normals (for light spill) */
  windows: Array<{ x: number; y: number; z: number; nx: number; nz: number; w: number }>;
  y0: number;
}

export function buildShed(o: Obstacle, out: ShedOut, ground: HeightSource): ShedInfo {
  const hx = o.halfX ?? 1.6, hz = o.halfZ ?? 1.4;
  const x0 = o.x - hx, x1 = o.x + hx, z0 = o.z - hz, z1 = o.z + hz;
  let gmax = -1e9, gmin = 1e9;
  for (const [x, z] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1], [o.x, o.z]]) {
    const h = ground.heightAt(x, z);
    gmax = Math.max(gmax, h);
    gmin = Math.min(gmin, h);
  }
  const y0 = gmax + 0.1; // floor level on a timber/concrete base
  const yE = y0 + 1.72; // eaves
  const yR = gmax + 2.36; // ridge (wall top at ridge)
  const T = 0.045; // wall thickness
  const W = out.walls;
  const cream = srgb(0xe8e0cc);
  const darkBase = srgb(0x55524c);
  const info: ShedInfo = { windows: [], y0 };

  // base
  out.trim.setColor(darkBase);
  out.trim.box(_m.makeTranslation(o.x, (gmin - 0.25 + y0) / 2, o.z), hx * 2 + 0.06, y0 - gmin + 0.25, hz * 2 + 0.06, 1, 1);

  /**
   * Wall from corner a to b (counter-clockwise seen from above so local +Z points outward), with openings.
   * The wall's outer face sits on the footprint line.
   */
  const wall = (ax: number, az: number, bx: number, bz: number, openings: Opening[], gable: boolean) => {
    const L = Math.hypot(bx - ax, bz - az);
    const tx = (bx - ax) / L, tz = (bz - az) / L;
    const ox = -tz, oz = tx; // outward
    const cuts = new Set<number>([0, L]);
    for (const op of openings) { cuts.add(op.s0); cuts.add(op.s1); }
    const cs = [...cuts].sort((a, b) => a - b);
    W.setColor([1, 1, 1]);
    for (let i = 0; i + 1 < cs.length; i++) {
      const s0 = cs[i], s1 = cs[i + 1];
      const sm = (s0 + s1) / 2;
      // solid y intervals in this column
      let ys: Array<[number, number]> = [[y0, yE]];
      for (const op of openings) {
        if (op.s0 <= s0 + 1e-6 && op.s1 >= s1 - 1e-6) {
          const next: Array<[number, number]> = [];
          for (const [a, b] of ys) {
            if (op.y1 <= a || op.y0 >= b) { next.push([a, b]); continue; }
            if (op.y0 > a) next.push([a, op.y0]);
            if (op.y1 < b) next.push([op.y1, b]);
          }
          ys = next;
        }
      }
      for (const [ya, yb] of ys) {
        const cx = ax + tx * sm - ox * T / 2, cz = az + tz * sm - oz * T / 2;
        W.box(frameAt(cx, (ya + yb) / 2, cz, tx, tz), s1 - s0, yb - ya, T, 1, 1, sm, (ya + yb) / 2 - y0);
      }
    }
    if (gable) {
      // triangle prism from eave to ridge
      const cxm = (ax + bx) / 2 - ox * T / 2, czm = (az + bz) / 2 - oz * T / 2;
      const base = W.vertexCount;
      const hh = yR - yE;
      for (const side of [1, -1]) {
        const off = side * T / 2;
        const px = (s: number, y: number): [number, number, number] => [cxm + tx * s + ox * off, y, czm + tz * s + oz * off];
        const pts: Array<[number, number]> = [[-L / 2, yE], [L / 2, yE], [0, yR]];
        for (const [s, y] of pts) {
          const p = px(s, y);
          W.v(p[0], p[1], p[2], ox * side, 0, oz * side, s + L / 2, y - y0);
        }
      }
      W.tri(base, base + 1, base + 2);
      W.tri(base + 5, base + 4, base + 3);
      void hh;
    }
    return { tx, tz, ox, oz, L };
  };

  // footprint corners counter-clockwise seen from above (x east, z south): NW -> SW -> SE -> NE
  // south wall (door + window), faces +z
  const doorS0 = 0.45, doorS1 = 1.25; // from the SW corner going east
  const winS0 = 2.0, winS1 = 2.75;
  const south = wall(x0, z1, x1, z1, [{ s0: doorS0, s1: doorS1, y0: y0 - 0.01, y1: y0 + 1.66 }, { s0: winS0, s1: winS1, y0: y0 + 0.88, y1: y0 + 1.42 }], false);
  // east wall (gable), faces +x
  wall(x1, z1, x1, z0, [], true);
  // north wall, faces -z
  wall(x1, z0, x0, z0, [], false);
  // west wall (gable, window facing the garden), faces -x
  const wS0 = hz - 0.4, wS1 = hz + 0.4;
  const west = wall(x0, z0, x0, z1, [{ s0: wS0, s1: wS1, y0: y0 + 0.9, y1: y0 + 1.48 }], true);

  // ---- roof: two slabs, ridge along x ------------------------------------------------------------------------
  const over = 0.16; // gable overhang
  const eaveOver = 0.18;
  const run = hz + eaveOver;
  const rise = (yR - yE) * (run / hz);
  const slopeLen = Math.hypot(run, rise);
  const ang = Math.atan2(rise, run);
  const roofT = 0.05;
  const R = out.roof;
  const len = hx * 2 + over * 2;
  for (const side of [1, -1]) {
    // side +1: south slope (descends towards +z)
    const cz = o.z + side * (run / 2);
    const cy = yR - rise / 2 + roofT * 0.5 / Math.cos(ang);
    // local: X along ridge, Y up the slope (towards the ridge), Z = slab normal
    const ex = new THREE.Vector3(1, 0, 0);
    const ey = new THREE.Vector3(0, Math.sin(ang), -side * Math.cos(ang));
    const ez = new THREE.Vector3().crossVectors(ex, ey);
    if (ez.y < 0) { ex.negate(); ez.negate(); }
    _m.makeBasis(ex, ey, ez).setPosition(o.x, cy, cz);
    R.setColor([1, 1, 1]);
    R.box(_m, len, slopeLen, roofT, 1, 1, 0.3 * side, 0);
    // fascia board under the eave edge
    out.trim.setColor(cream);
    const fz = o.z + side * (run + 0.01);
    out.trim.box(_r.makeTranslation(o.x, yR - rise - 0.04, fz), len, 0.13, 0.025, 1, 1);
    // barge boards along the gable roof edges
    for (const gx of [x0 - over + 0.012, x1 + over - 0.012]) {
      const bx = new THREE.Vector3(1, 0, 0), by = ey.clone();
      const bz = new THREE.Vector3().crossVectors(bx, by);
      const m = new THREE.Matrix4().makeBasis(bx, by, bz).setPosition(gx, cy - 0.05, cz);
      out.trim.box(m, 0.025, slopeLen, 0.14, 1, 1);
    }
  }
  // ridge cap
  R.setColor([0.7, 0.7, 0.7]);
  R.box(_m.makeTranslation(o.x, yR + roofT + 0.01, o.z).multiply(_r.makeRotationZ(Math.PI / 2)), 0.05, len + 0.02, 0.14, 1, 1);

  // ---- trims: corner boards -------------------------------------------------------------------------------------
  out.trim.setColor(cream);
  for (const [cx, cz] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]]) {
    const sx = cx < o.x ? 1 : -1, sz = cz < o.z ? 1 : -1;
    out.trim.box(_m.makeTranslation(cx + sx * 0.03 - sx * 0.035, (y0 + yE) / 2, cz + sz * 0.03 - sz * 0.035), 0.07, yE - y0, 0.07, 1, 1);
  }

  // ---- door (south wall) -------------------------------------------------------------------------------------
  {
    const { tx, tz, ox, oz } = south;
    const s = (doorS0 + doorS1) / 2;
    const dw = doorS1 - doorS0, dh = 1.66;
    const cx = x0 + tx * s - ox * 0.025, cz = z1 + tz * s - oz * 0.025;
    // vertical boards: rotate the shiplap so its boards run vertically
    const m = frameAt(cx, y0 + dh / 2, cz, tx, tz).clone().multiply(_r.makeRotationZ(Math.PI / 2));
    W.setColor([0.92, 0.95, 0.92]);
    W.box(m, dh, dw - 0.02, 0.035, 1, 1, 0.37, 0.11);
    // frame
    out.trim.setColor(cream);
    const fr = (ss: number, yy: number, w: number, h: number) => {
      const fx = x0 + tx * ss + ox * 0.012, fz = z1 + tz * ss + oz * 0.012;
      out.trim.box(frameAt(fx, yy, fz, tx, tz), w, h, 0.03, 1, 1);
    };
    fr(doorS0 - 0.035, y0 + dh / 2 + 0.03, 0.07, dh + 0.06);
    fr(doorS1 + 0.035, y0 + dh / 2 + 0.03, 0.07, dh + 0.06);
    fr(s, y0 + dh + 0.035, dw + 0.14, 0.07);
    // hinges, handle, lock
    for (const yy of [y0 + 0.3, y0 + 1.36]) {
      const hx2 = x0 + tx * (doorS0 + 0.2) + ox * 0.004, hz2 = z1 + tz * (doorS0 + 0.2) + oz * 0.004;
      out.iron.box(frameAt(hx2, yy, hz2, tx, tz), 0.4, 0.035, 0.008);
    }
    const hx3 = x0 + tx * (doorS1 - 0.1) + ox * 0.01, hz3 = z1 + tz * (doorS1 - 0.1) + oz * 0.01;
    out.iron.box(frameAt(hx3, y0 + 0.98, hz3, tx, tz), 0.04, 0.16, 0.012);
    out.iron.box(frameAt(hx3 - tx * 0.02 + ox * 0.03, y0 + 0.98, hz3 - tz * 0.02 + oz * 0.03, tx, tz), 0.11, 0.022, 0.022);
    out.iron.box(frameAt(hx3, y0 + 0.86, hz3, tx, tz), 0.035, 0.05, 0.01);
  }

  // ---- windows ------------------------------------------------------------------------------------------------
  const windowAt = (wl: { tx: number; tz: number; ox: number; oz: number }, ax: number, az: number, s0: number, s1: number, ya: number, yb: number) => {
    const { tx, tz, ox, oz } = wl;
    const s = (s0 + s1) / 2;
    const w = s1 - s0, h = yb - ya;
    const at = (ss: number, off: number): [number, number] => [ax + tx * ss + ox * off, az + tz * ss + oz * off];
    // glass set back into the opening
    const [gx, gz] = at(s, -0.03);
    const gb = out.glass;
    const base = gb.vertexCount;
    const nxw = ox, nzw = oz;
    for (let k = 0; k < 4; k++) {
      const a = k === 0 || k === 3 ? -0.5 : 0.5;
      const b = k < 2 ? -0.5 : 0.5;
      gb.v(gx + tx * a * w, (ya + yb) / 2 + b * h, gz + tz * a * w, nxw, 0, nzw, a + 0.5, b + 0.5);
    }
    gb.quad(base, base + 1, base + 2, base + 3);
    info.windows.push({ x: gx, y: (ya + yb) / 2, z: gz, nx: ox, nz: oz, w });
    // frame + glazing bars + sill
    const tr = out.trim;
    tr.setColor(cream);
    const fb = (ss: number, yy: number, ww: number, hh: number, d: number, off: number) => {
      const [fx, fz] = at(ss, off);
      tr.box(frameAt(fx, yy, fz, tx, tz), ww, hh, d, 1, 1);
    };
    fb(s0 - 0.03, (ya + yb) / 2, 0.07, h + 0.12, 0.06, 0.0);
    fb(s1 + 0.03, (ya + yb) / 2, 0.07, h + 0.12, 0.06, 0.0);
    fb(s, yb + 0.03, w + 0.12, 0.06, 0.06, 0.0);
    fb(s, ya - 0.02, w + 0.2, 0.05, 0.11, 0.03); // sill
    fb(s, (ya + yb) / 2, w, 0.025, 0.03, -0.02);
    fb(s, (ya + yb) / 2, 0.025, h, 0.03, -0.02);
    // inner reveal (dark)
    tr.setColor([0.25, 0.22, 0.2]);
    fb(s, ya + 0.005, w, 0.01, 0.05, -0.035);
  };
  windowAt(south, x0, z1, winS0, winS1, y0 + 0.88, y0 + 1.42);
  windowAt(west, x0, z0, wS0, wS1, y0 + 0.9, y0 + 1.48);

  // ---- gutter, downpipe, water butt ------------------------------------------------------------------------
  {
    const P = out.plastic;
    const gzz = o.z + run + 0.06;
    const gyy = yR - rise - 0.08;
    P.setColor(srgb(0x2a2c2c));
    P.box(_m.makeTranslation(o.x, gyy, gzz), len - 0.1, 0.07, 0.09, 1, 1);
    // the butt stands in the gap between the shed's east wall and the fence (not on the drivable lawn: it has no
    // collision), fed by a downpipe from the east end of the south gutter
    const butZ = z1 - 0.34, butX = x1 + 0.34;
    const gb = ground.heightAt(butX, butZ);
    const dpx = x1 + 0.06;
    P.box(_m.makeTranslation(dpx, gyy - 0.02, gzz - 0.04), 0.07, 0.06, 0.12, 1, 1);
    const pipeTop = gyy - 0.03, pipeKnee = gb + 1.18;
    const pz = gzz - 0.09;
    P.box(_m.makeTranslation(dpx, (pipeTop + pipeKnee) / 2, pz), 0.065, pipeTop - pipeKnee, 0.065, 1, 1);
    {
      // offset bend down into the lid
      const a = new THREE.Vector3(dpx, pipeKnee + 0.03, pz);
      const b = new THREE.Vector3(butX - 0.1, gb + 0.93, butZ + 0.12);
      const d = b.clone().sub(a);
      const L = d.length();
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
      _m.compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1));
      P.box(_m, 0.065, L + 0.05, 0.065, 1, 1);
    }
    P.setColor(srgb(0x2f4a2c));
    const cyl = new THREE.CylinderGeometry(0.29, 0.25, 0.92, 22, 1);
    P.addGeometry(cyl, _m.makeTranslation(butX, gb + 0.46, butZ));
    cyl.dispose();
    for (const yy of [0.2, 0.7]) {
      const ring = new THREE.TorusGeometry(0.278 - yy * 0.03, 0.012, 6, 22).rotateX(Math.PI / 2);
      P.addGeometry(ring, _m.makeTranslation(butX, gb + yy, butZ));
      ring.dispose();
    }
    P.setColor(srgb(0x223822));
    const lid = new THREE.CylinderGeometry(0.31, 0.31, 0.04, 22, 1);
    P.addGeometry(lid, _m.makeTranslation(butX, gb + 0.94, butZ));
    lid.dispose();
    P.setColor(srgb(0x2a2c2c));
    const tap = new THREE.CylinderGeometry(0.015, 0.015, 0.08, 8).rotateX(Math.PI / 2);
    P.addGeometry(tap, _m.makeTranslation(butX, gb + 0.12, butZ + 0.27));
    tap.dispose();
  }
  return info;
}

/** Canvas interior for the shed windows (shelves, tools, a bulb). R/G/B = colour; used as emissive map. */
export function shedInteriorTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(140, 40, 10, 128, 110, 220);
  grd.addColorStop(0, '#ffe2a8');
  grd.addColorStop(0.35, '#c08a50');
  grd.addColorStop(1, '#2a1a10');
  g.fillStyle = grd;
  g.fillRect(0, 0, 256, 256);
  // back wall planks
  g.globalAlpha = 0.25;
  for (let x = 0; x < 256; x += 22) {
    g.fillStyle = '#000';
    g.fillRect(x, 0, 2, 256);
  }
  g.globalAlpha = 1;
  // shelves with pots / tins
  const shelf = (y: number) => {
    g.fillStyle = '#3a2516';
    g.fillRect(10, y, 236, 8);
    for (let x = 18; x < 236; x += 14 + Math.random() * 18) {
      const h = 14 + Math.random() * 26;
      const w = 10 + Math.random() * 14;
      g.fillStyle = ['#5a3a22', '#7a5030', '#405040', '#6a6a6a', '#8a3a28'][Math.floor(Math.random() * 5)];
      g.fillRect(x, y - h, w, h);
    }
  };
  shelf(110);
  shelf(170);
  // hanging tools silhouettes
  g.strokeStyle = '#1e140c';
  g.lineWidth = 5;
  for (const x of [40, 70, 200, 225]) {
    g.beginPath();
    g.moveTo(x, 190);
    g.lineTo(x + 4, 256);
    g.stroke();
  }
  // bulb
  g.fillStyle = '#fff6dc';
  g.beginPath();
  g.arc(140, 36, 9, 0, Math.PI * 2);
  g.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
