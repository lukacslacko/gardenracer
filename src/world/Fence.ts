// Weathered close-board fence: posts every ~1.85 m, back rails, gravel boards, individual vertical boards with
// gaps and per-board variation (width, height, tilt, tone, the odd replaced board), capping strips, plus the
// ledged-and-braced double garden gate in the south fence and ivy patches. Owner: garden agent.
import * as THREE from 'three';
import { rng } from '../core/math';
import { FENCE, GARDEN_GATE } from './layout';
import type { GeoBuilder } from './geoBuilder';
import { srgb, type HeightSource } from './gardenShared';
import { LEAF, type LeafAtlas } from './leafAtlas';

const POST = 0.09;
const GATE_POST = 0.12;
const BOARD_T = 0.016;
const PITCH = 0.106;
const PANEL = 1.85;

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();

export interface FenceBuild {
  /** wood parts (shared fence material) */
  wood: GeoBuilder;
  /** black ironmongery */
  iron: GeoBuilder;
  /** ivy cards (foliage material) */
  ivy: GeoBuilder;
}

/** Matrix with local X along (tx,tz), Y up, Z = X x Y, at position p (+ optional tilt about local Z and lean about X). */
function frame(px: number, py: number, pz: number, tx: number, tz: number, tilt = 0, lean = 0): THREE.Matrix4 {
  _x.set(tx, 0, tz);
  _y.set(0, 1, 0);
  _z.crossVectors(_x, _y);
  _m.makeBasis(_x, _y, _z).setPosition(px, py, pz);
  if (tilt) _m.multiply(_r.makeRotationZ(tilt));
  if (lean) _m.multiply(_r.makeRotationX(lean));
  return _m;
}

/** Matrix whose local Y runs horizontally along (tx,tz) (for rails): X up, Y along, Z = X x Y. */
function railFrame(px: number, py: number, pz: number, tx: number, tz: number, roll = 0): THREE.Matrix4 {
  _x.set(0, 1, 0);
  _y.set(tx, 0, tz);
  _z.crossVectors(_x, _y);
  _m.makeBasis(_x, _y, _z).setPosition(px, py, pz);
  if (roll) _m.multiply(_r.makeRotationY(roll));
  return _m;
}

export function buildFence(out: FenceBuild, ground: HeightSource, atlas: LeafAtlas): void {
  const r = rng(4242);
  const W = out.wood;
  const I = out.iron;
  const baseCol = new THREE.Color(1, 1, 1);
  const postCol = srgb(0xc8bcae);
  const railCol = srgb(0xb0a494);
  const gateCol = srgb(0xd8cbb8);
  const uvU = 0.5, uvV = 1.0; // wood texture covers 0.5 m x 1.0 m

  for (let side = 0; side < FENCE.length; side++) {
    const f = FENCE[side];
    const L = Math.hypot(f.bx - f.ax, f.bz - f.az);
    const tx = (f.bx - f.ax) / L, tz = (f.bz - f.az) / L;
    // inward normal (towards the garden centre)
    let nx = -tz, nz = tx;
    const mx = (f.ax + f.bx) / 2, mz = (f.az + f.bz) / 2;
    if (nx * -mx + nz * -mz < 0) { nx = -nx; nz = -nz; }
    const at = (s: number, off: number): [number, number] => [f.ax + tx * s - nx * off, f.az + tz * s - nz * off];

    // fixed post stations along this side (gate posts on the south side)
    const stations: number[] = [0];
    let gate: [number, number] | null = null;
    if (Math.abs(f.az - GARDEN_GATE.z) < 1e-3 && Math.abs(f.bz - GARDEN_GATE.z) < 1e-3) {
      const s0 = Math.abs(GARDEN_GATE.x1 - f.ax) - GATE_POST / 2 - 0.01;
      const s1 = Math.abs(GARDEN_GATE.x0 - f.ax) + GATE_POST / 2 + 0.01;
      gate = [Math.min(s0, s1), Math.max(s0, s1)];
      stations.push(gate[0], gate[1]);
    }
    stations.push(L);
    const posts: Array<{ s: number; big: boolean }> = [];
    for (let k = 0; k + 1 < stations.length; k++) {
      const s0 = stations[k], s1 = stations[k + 1];
      if (gate && s0 === gate[0]) continue; // gate opening
      const n = Math.max(1, Math.round((s1 - s0) / PANEL));
      for (let p = 0; p < n; p++) posts.push({ s: s0 + ((s1 - s0) * p) / n, big: gate !== null && s0 === gate[1] && p === 0 });
      if (gate && s1 === gate[0]) posts.push({ s: s1, big: true });
    }

    // posts
    for (const p of posts) {
      const sz = p.big ? GATE_POST : POST;
      const [px, pz] = at(p.s, 0.012);
      const gy = ground.heightAt(px, pz);
      const top = gy + f.height + (p.big ? 0.14 : 0.08);
      const bot = gy - 0.35;
      W.setColor(postCol, 0.9 + r() * 0.15);
      W.box(frame(px, (top + bot) / 2, pz, tx, tz, (r() - 0.5) * 0.01), sz, top - bot, sz, uvU, uvV, r(), r());
      // cap
      W.setColor(postCol, 0.8);
      W.box(frame(px, top + 0.012, pz, tx, tz), sz + 0.03, 0.024, sz + 0.03, uvU, uvV, r(), r());
    }

    // panels between consecutive posts (skip the gate opening)
    for (let k = 0; k < posts.length; k++) {
      const pA = posts[k];
      const sA = pA.s;
      const sB = k + 1 < posts.length ? posts[k + 1].s : L;
      if (gate && sA >= gate[0] - 1e-6 && sB <= gate[1] + 1e-6) continue;
      const halfA = (pA.big ? GATE_POST : POST) / 2;
      const halfB = (k + 1 < posts.length && posts[k + 1].big ? GATE_POST : POST) / 2;
      const s0 = sA + halfA, s1 = sB - halfB;
      const span = s1 - s0;
      if (span < 0.05) continue;
      const mid = (s0 + s1) / 2;
      const [cx, cz] = at(mid, 0.03);
      const gyMid = ground.heightAt(cx, cz);
      // back rails (outside face)
      for (const h of [0.32, 0.86, 1.38]) {
        const [rx, rz] = at(mid, 0.055);
        W.setColor(railCol, 0.85 + r() * 0.2);
        W.box(railFrame(rx, gyMid + h, rz, tx, tz), 0.075, span + 0.02, 0.04, uvU, uvV, r(), r());
      }
      // gravel board (inside face, in front of the board bottoms)
      {
        const [gx, gz] = at(mid, -0.004);
        W.setColor(baseCol, 0.62);
        W.box(railFrame(gx, gyMid + 0.04, gz, tx, tz), 0.17, span, 0.022, uvU, uvV, r(), r());
      }
      // close-board backing between the boards and the rails: the panel is opaque (lit windows behind the fence
      // never shine through the joints), the joints read as dark shadow lines
      {
        const [qx, qz] = at(mid, 0.027);
        const qBot = Math.min(ground.heightAt(...at(s0, 0.027)), ground.heightAt(...at(s1, 0.027))) - 0.03;
        const qTop = gyMid + f.height - 0.02;
        W.setColor(railCol, 0.42);
        W.box(railFrame(qx, (qTop + qBot) / 2, qz, tx, tz), qTop - qBot, span + 0.02, 0.012, uvU, uvV, r(), r());
      }
      // boards
      const nb = Math.max(1, Math.round(span / PITCH));
      const pitch = span / nb;
      for (let b = 0; b < nb; b++) {
        const s = s0 + pitch * (b + 0.5);
        const [bx, bz] = at(s, 0.012);
        const gy = ground.heightAt(bx, bz);
        const w = pitch - 0.003 - r() * 0.004;
        // boards run up into the capping strip (no light gap under it)
        const top = gy + f.height - 0.018 + (r() - 0.5) * 0.008;
        const bot = gy + 0.02;
        const replaced = r() < 0.035;
        const tone = replaced ? 1.25 : 0.82 + r() * 0.3;
        const warm = replaced ? 1.08 : 0.96 + r() * 0.08;
        W.setColor([tone * warm, tone, tone * (2 - warm)]);
        W.box(frame(bx, (top + bot) / 2, bz, tx, tz, (r() - 0.5) * 0.012, (r() - 0.5) * 0.01), w, top - bot, BOARD_T, uvU, uvV, r(), r());
      }
      // capping strip on top of the boards
      {
        const [ex, ez] = at(mid, 0.012);
        const gy = ground.heightAt(ex, ez);
        W.setColor(railCol, 0.8 + r() * 0.1);
        W.box(railFrame(ex, gy + f.height - 0.02, ez, tx, tz), 0.022, span, 0.05, uvU, uvV, r(), r());
      }
    }

    // ---- garden gate: double ledged & braced gate --------------------------------------------------------------
    if (gate) {
      const g0 = gate[0] + GATE_POST / 2 + 0.008;
      const g1 = gate[1] - GATE_POST / 2 - 0.008;
      const leafW = (g1 - g0 - 0.01) / 2;
      for (let leafI = 0; leafI < 2; leafI++) {
        const ls0 = g0 + leafI * (leafW + 0.01);
        const lmid = ls0 + leafW / 2;
        const [lx, lz] = at(lmid, 0.01);
        const gy = ground.heightAt(lx, lz);
        const bottom = gy + 0.06;
        const height = f.height - 0.06;
        // vertical boards (tight tongue & groove)
        const nb = 8;
        const bw = leafW / nb;
        for (let b = 0; b < nb; b++) {
          const s = ls0 + bw * (b + 0.5);
          const [bx, bz] = at(s, 0.01);
          W.setColor(gateCol, 0.92 + r() * 0.12);
          W.box(frame(bx, bottom + height / 2, bz, tx, tz), bw - 0.003, height, 0.02, uvU, uvV, r(), r());
        }
        // the tongues: a dark strip behind the joints (and lapping over the meeting / hanging gaps) so the gate is
        // as opaque as the panels
        {
          const lap = 0.014;
          const [qx, qz] = at(lmid, 0.024 + leafI * 0.004);
          W.setColor(gateCol, 0.4);
          W.box(frame(qx, bottom + height / 2, qz, tx, tz), leafW + 2 * lap, height - 0.01, 0.004, uvU, uvV, r(), r());
        }
        // ledges and braces on the garden side
        const [ix, iz] = at(lmid, -0.012);
        const ledgeH = [0.18, 0.78, 1.32];
        W.setColor(gateCol, 0.85);
        for (const h of ledgeH) W.box(railFrame(ix, bottom + h, iz, tx, tz), 0.11, leafW - 0.04, 0.025, uvU, uvV, r(), r());
        const hingeLeft = leafI === 1; // hinges on the outer posts
        for (let k = 0; k < 2; k++) {
          const h0 = bottom + ledgeH[k] + 0.06, h1 = bottom + ledgeH[k + 1] - 0.06;
          const dy = h1 - h0;
          const dx = leafW - 0.2;
          const len = Math.hypot(dx, dy);
          // brace rises away from the hinge side
          const ang = Math.atan2(dy, dx) * (hingeLeft ? -1 : 1);
          const m = frame(ix, (h0 + h1) / 2, iz, tx, tz).clone().multiply(_r.makeRotationZ(Math.PI / 2 + ang));
          W.box(m, 0.1, len, 0.024, uvU, uvV, r(), r());
        }
        // T-hinges
        for (const h of [ledgeH[0], ledgeH[2]]) {
          const hs = hingeLeft ? ls0 + leafW - 0.18 : ls0 + 0.18;
          const [hx, hz] = at(hs, -0.026);
          I.box(railFrame(hx, bottom + h, hz, tx, tz), 0.035, 0.36, 0.006);
          const [kx, kz] = at(hingeLeft ? ls0 + leafW + 0.02 : ls0 - 0.02, -0.02);
          I.box(railFrame(kx, bottom + h, kz, tx, tz), 0.09, 0.03, 0.012);
        }
        // ring latch on the meeting stile
        if (leafI === 0) {
          const [hx, hz] = at(ls0 + leafW - 0.08, -0.03);
          I.box(frame(hx, bottom + 1.0, hz, tx, tz), 0.03, 0.12, 0.008);
          const ring = new THREE.TorusGeometry(0.035, 0.006, 6, 14);
          I.addGeometry(ring, frame(hx, bottom + 0.97, hz - nz * 0.012, tx, tz));
          ring.dispose();
        } else {
          // drop bolt
          const [hx, hz] = at(ls0 + 0.08, -0.03);
          I.box(frame(hx, bottom + 0.18, hz, tx, tz), 0.018, 0.3, 0.018);
        }
      }
    }
  }
  buildIvy(out.ivy, ground, atlas, r);
}

/** Ivy patches climbing the inside of the fence (cards flat against the boards). */
function buildIvy(g: GeoBuilder, ground: HeightSource, atlas: LeafAtlas, r: () => number): void {
  const rect = atlas.rect(LEAF.ivy);
  // side index, centre along the side (s), half width, max height
  const patches: Array<[number, number, number, number]> = [
    [0, 8.5, 2.2, 1.7],   // north fence (behind the flower bed, west part)
    [0, 22.5, 1.4, 1.2],  // north fence east
    [1, 9.5, 1.8, 1.65],  // east fence
    [3, 13.0, 1.6, 1.5],  // west fence (north part)
    [2, 4.0, 1.2, 1.3],   // south fence east part
  ];
  // near-white tint: the atlas cell supplies the (dark, glossy) ivy green, as for every other foliage card
  const col = srgb(0xe8eee0);
  for (const [side, sc, hw, hmax] of patches) {
    const f = FENCE[side];
    const L = Math.hypot(f.bx - f.ax, f.bz - f.az);
    const tx = (f.bx - f.ax) / L, tz = (f.bz - f.az) / L;
    let nx = -tz, nz = tx;
    const mx = (f.ax + f.bx) / 2, mz = (f.az + f.bz) / 2;
    if (nx * -mx + nz * -mz < 0) { nx = -nx; nz = -nz; }
    const n = Math.round(hw * hmax * 70);
    for (let i = 0; i < n; i++) {
      // blob: denser low down, ragged top
      const u = (r() * 2 - 1);
      const s = sc + u * hw * (0.6 + 0.4 * r());
      const hTop = hmax * (1 - 0.6 * u * u) * (0.75 + 0.25 * r());
      const hh = Math.pow(r(), 0.8) * hTop;
      const off = 0.02 + r() * 0.05 * (1 - hh / (hmax + 0.01));
      const px = f.ax + tx * s + nx * off, pz = f.az + tz * s + nz * off;
      const gy = ground.heightAt(px, pz);
      const py = gy + hh;
      const size = 0.28 + r() * 0.18;
      const ang = r() * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      // in-plane axes: along fence (tx,tz) and up, rotated by ang; slight outward tilt
      const ux = tx * ca, uy = sa, uz = tz * ca;
      const vx = -tx * sa, vy = ca, vz = -tz * sa;
      const tilt = 0.25 + r() * 0.3;
      const ao = 0.55 + 0.45 * (off / 0.07) * (0.6 + 0.4 * r());
      g.setColor(col, ao * (0.85 + r() * 0.3));
      g.setSway(0.15, r(), -1, 0.35);
      const nnx = nx + uy * 0, nny = 0.35, nnz = nz;
      const nl = Math.hypot(nnx, nny, nnz);
      const base = g.vertexCount;
      for (let k = 0; k < 4; k++) {
        const a = k === 0 || k === 3 ? -0.5 : 0.5;
        const b = k < 2 ? 0 : 1;
        const lift = b * tilt * size * 0.5;
        g.v(
          px + ux * a * size + vx * b * size + nx * lift,
          py + uy * a * size + vy * b * size,
          pz + uz * a * size + vz * b * size + nz * lift,
          nnx / nl, nny / nl, nnz / nl,
          rect[0] + (rect[2] - rect[0]) * (a + 0.5), rect[1] + (rect[3] - rect[1]) * b,
        );
      }
      g.quad(base, base + 1, base + 2, base + 3);
    }
  }
}
