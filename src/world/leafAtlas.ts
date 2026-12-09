// Procedurally drawn foliage atlas (canvas 2D): leaf twigs per species, flower heads, fern, ivy, grass tufts.
// Colour and coverage are drawn on two canvases and merged so transparent texels carry the leaf colour (no dark
// mip fringes on alpha-tested cards). Card "base" is at v = 0 of each cell, growing towards v = 1.
// Owner: garden agent.
import * as THREE from 'three';
import { rng } from '../core/math';

export const LEAF = {
  oak: 0, birch: 1, apple: 2, spruce: 3,
  maple: 4, box: 5, laurel: 6, hydLeaf: 7,
  hydBlue: 8, rhodo: 9, privet: 10, hydPink: 11,
  fern: 12, ivy: 13, tuft: 14, meadow: 15,
  sycamore: 16, beech: 17, weeds: 18, rose: 19,
} as const;

export interface LeafAtlas {
  texture: THREE.DataTexture;
  /** texture width / height in texels */
  size: number;
  height: number;
  cols: number;
  rows: number;
  /** uv rect of a cell (u0, v0, u1, v1) with a small padding */
  rect(cell: number): [number, number, number, number];
}

type Ctx = CanvasRenderingContext2D;
type ShapeFn = (c: Ctx, r: () => number) => void;

const S = 512; // cell size
const GX = 4;
const GY = 5;

// ---- leaf outlines: base at (0,0), tip at (0,1), unit length --------------------------------------------------

const ovate = (w: number, tipSharp = 0.7): ShapeFn => (c) => {
  c.moveTo(0, 0);
  c.bezierCurveTo(w * 1.1, 0.12, w * 0.9, tipSharp, 0, 1);
  c.bezierCurveTo(-w * 0.9, tipSharp, -w * 1.1, 0.12, 0, 0);
};

const serrated = (w: number, teeth: number, depth: number): ShapeFn => (c, r) => {
  const pts: Array<[number, number]> = [];
  const n = teeth * 2;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    // ovate-ish half width profile
    let hw = w * Math.sin(Math.PI * Math.pow(t, 0.75)) * (1 - 0.25 * t);
    if (i % 2 === 1) hw *= 1 - depth * (0.7 + 0.6 * r());
    pts.push([hw, t]);
  }
  c.moveTo(0, 0);
  for (const p of pts) c.lineTo(p[0], p[1]);
  for (let i = pts.length - 1; i >= 0; i--) c.lineTo(-pts[i][0] * (0.95 + 0.1 * r()), pts[i][1]);
  c.closePath();
};

const oakShape: ShapeFn = (c, r) => {
  const lobes = 4 + Math.floor(r() * 2);
  const pts: Array<[number, number]> = [];
  const n = 48;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const env = 0.34 * Math.sin(Math.PI * Math.pow(t, 0.85)) + 0.04;
    const lobe = 0.55 + 0.45 * Math.cos(t * lobes * Math.PI * 2 + 0.3);
    pts.push([env * (0.45 + 0.55 * lobe), t]);
  }
  c.moveTo(0, 0);
  for (const p of pts) c.lineTo(p[0], p[1]);
  for (let i = pts.length - 1; i >= 0; i--) c.lineTo(-pts[i][0] * (0.9 + 0.2 * r()), pts[i][1]);
  c.closePath();
};

const palmate = (lobes: number, sharp: number): ShapeFn => (c, r) => {
  // centred at (0, 0.45): petiole joins at base
  const cx = 0, cy = 0.42;
  const n = 120;
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    // lobes pointing away from the base (angle measured from +y)
    const rel = a;
    const lobeW = Math.pow(Math.abs(Math.cos((rel * lobes) / 2)), sharp);
    const front = 0.55 + 0.45 * Math.cos(rel); // shorter lobes towards the petiole
    const rr = (0.12 + 0.48 * lobeW * front) * (0.95 + 0.1 * r());
    const x = cx + Math.sin(a) * rr;
    const y = cy + Math.cos(a) * rr;
    if (i === 0) c.moveTo(x, y);
    else c.lineTo(x, y);
  }
  c.closePath();
};

const ivyShape: ShapeFn = (c) => {
  const pts: Array<[number, number]> = [[0, 0], [0.32, 0.12], [0.45, 0.38], [0.22, 0.45], [0.18, 0.75], [0, 1], [-0.18, 0.75], [-0.22, 0.45], [-0.45, 0.38], [-0.32, 0.12]];
  c.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1], p1 = pts[i];
    c.quadraticCurveTo((p0[0] + p1[0]) / 2 * 1.15, (p0[1] + p1[1]) / 2, p1[0], p1[1]);
  }
  c.closePath();
};

// ---- painter -----------------------------------------------------------------------------------------------

interface Painter {
  c: Ctx;
  alpha: boolean;
  r: () => number;
}

function hsl(h: number, s: number, l: number): string {
  return `hsl(${h.toFixed(1)},${(s * 100).toFixed(1)}%,${(l * 100).toFixed(1)}%)`;
}

interface LeafStyle {
  h: number; s: number; l: number;
  /** random variation */
  dh: number; dl: number;
  vein?: number; // vein lightness boost
  gloss?: number;
}

function leaf(p: Painter, x: number, y: number, ang: number, len: number, shape: ShapeFn, st: LeafStyle, veins = true): void {
  const { c, r } = p;
  c.save();
  c.translate(x, y);
  c.rotate(ang);
  c.scale(len, len);
  c.beginPath();
  shape(c, r);
  if (p.alpha) {
    c.fillStyle = '#fff';
    c.fill();
    c.restore();
    return;
  }
  const h = st.h + (r() - 0.5) * st.dh;
  const l = st.l + (r() - 0.5) * st.dl;
  const g = c.createLinearGradient(-0.3, 0, 0.3, 1);
  g.addColorStop(0, hsl(h, st.s, l * 0.82));
  g.addColorStop(0.5, hsl(h + 2, st.s, l));
  g.addColorStop(1, hsl(h + 5, st.s * 0.95, l * (1.08 + (st.gloss ?? 0))));
  c.fillStyle = g;
  c.fill();
  // darker rim
  c.lineWidth = 1.2 / len;
  c.strokeStyle = hsl(h, st.s, l * 0.6);
  c.stroke();
  if (veins) {
    c.strokeStyle = hsl(h + 6, st.s * 0.7, Math.min(0.9, l * (1.25 + (st.vein ?? 0))));
    c.lineWidth = 1.6 / len;
    c.beginPath();
    c.moveTo(0, 0.02);
    c.lineTo(0, 0.93);
    c.stroke();
    c.lineWidth = 0.8 / len;
    c.globalAlpha = 0.6;
    for (let i = 1; i < 6; i++) {
      const t = i / 6.5;
      c.beginPath();
      c.moveTo(0, t);
      c.lineTo(0.22, t + 0.12);
      c.moveTo(0, t);
      c.lineTo(-0.22, t + 0.12);
      c.stroke();
    }
    c.globalAlpha = 1;
  }
  c.restore();
}

function stem(p: Painter, pts: Array<[number, number]>, w0: number, w1: number, color: string): void {
  const { c } = p;
  c.strokeStyle = p.alpha ? '#fff' : color;
  c.lineCap = 'round';
  for (let i = 0; i + 1 < pts.length; i++) {
    const t = i / (pts.length - 1);
    c.lineWidth = w0 + (w1 - w0) * t;
    c.beginPath();
    c.moveTo(pts[i][0], pts[i][1]);
    c.lineTo(pts[i + 1][0], pts[i + 1][1]);
    c.stroke();
  }
}

/** quadratic curve sampled into points */
function curve(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, n = 12): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, d = t * t;
    out.push([a * x0 + b * cx + d * x1, a * y0 + b * cy + d * y1]);
  }
  return out;
}

function at(pts: Array<[number, number]>, t: number): [number, number, number] {
  const f = t * (pts.length - 1);
  const i = Math.min(pts.length - 2, Math.floor(f));
  const u = f - i;
  const x = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * u;
  const y = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * u;
  const ang = Math.atan2(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  return [x, y, ang];
}

const BARK_COL = '#4a3a2c';

/** Generic twig with alternate leaves. Leaves in canvas are drawn with rotate(); canvas angle 0 = +y. */
function twig(
  p: Painter, opts: {
    bend: number; length: number; leaves: number; leafLen: [number, number]; shape: ShapeFn; style: LeafStyle;
    spread: number; t0: number; petiole: number; side?: number; width?: number; cluster?: number; veins?: boolean;
  },
): void {
  const { r } = p;
  const x0 = S / 2;
  const main = curve(x0, 4, x0 + opts.bend * 0.5, opts.length * 0.5, x0 + opts.bend, opts.length);
  stem(p, main, opts.width ?? 6, 1.5, BARK_COL);
  for (let i = 0; i < opts.leaves; i++) {
    let t = opts.t0 + (1 - opts.t0) * (i / Math.max(1, opts.leaves - 1));
    if (opts.cluster) t = 1 - Math.pow(1 - t, 1 + opts.cluster);
    const [x, y, a] = at(main, Math.min(t, 0.999));
    const side = i % 2 === 0 ? 1 : -1;
    const la = -a + side * (opts.spread * (0.7 + 0.5 * r())) * (1 - 0.6 * t * t);
    const L = opts.leafLen[0] + (opts.leafLen[1] - opts.leafLen[0]) * r();
    const px = x + Math.sin(-la) * opts.petiole * 0 + 0;
    const pe = opts.petiole * L;
    const ex = px + Math.sin(la) * -pe;
    const ey = y + Math.cos(la) * pe;
    if (pe > 1) stem(p, [[x, y], [ex, ey]], 1.6, 1.2, '#5a5a2a');
    leaf(p, ex, ey, la, L, opts.shape, opts.style, opts.veins ?? true);
  }
  // terminal leaf
  const [tx, ty, ta] = at(main, 1);
  const L = opts.leafLen[1];
  leaf(p, tx, ty, -ta + (r() - 0.5) * 0.3, L, opts.shape, opts.style, opts.veins ?? true);
}

// ---- species cells ------------------------------------------------------------------------------------------

function drawCell(p: Painter, id: number): void {
  const { c, r } = p;
  switch (id) {
    case LEAF.oak: {
      for (let k = 0; k < 3; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 1) * 0.45 + (r() - 0.5) * 0.2);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 80, length: 300 + r() * 90, leaves: 10, leafLen: [75, 110], shape: oakShape,
          style: { h: 86, s: 0.42, l: 0.33, dh: 12, dl: 0.08 }, spread: 1.0, t0: 0.3, petiole: 0.08, cluster: 0.6, width: 5 });
        c.restore();
      }
      break;
    }
    case LEAF.birch: {
      // drooping string of small leaves with side twiglets
      const main = curve(S / 2, 4, S / 2 + 40, 250, S / 2 - 10, 500);
      stem(p, main, 3, 1, '#3c3028');
      for (let i = 0; i < 26; i++) {
        const t = 0.06 + 0.94 * (i / 25);
        const [x, y, a] = at(main, t);
        const side = i % 2 === 0 ? 1 : -1;
        const la = -a + side * (0.6 + 0.6 * r());
        leaf(p, x, y, la, 42 + r() * 26, serrated(0.42, 7, 0.25), { h: 80, s: 0.5, l: 0.36, dh: 12, dl: 0.08 }, true);
      }
      break;
    }
    case LEAF.apple: {
      for (let k = 0; k < 2; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 0.5) * 0.6);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 60, length: 330 + r() * 80, leaves: 8, leafLen: [90, 125], shape: serrated(0.36, 12, 0.08),
          style: { h: 86, s: 0.36, l: 0.33, dh: 8, dl: 0.07, vein: 0.1 }, spread: 0.9, t0: 0.25, petiole: 0.15, cluster: 0.4, width: 5 });
        c.restore();
      }
      break;
    }
    case LEAF.spruce: {
      // frond: main axis + side shoots covered in short needles
      const drawShoot = (pts: Array<[number, number]>, nl: number, w: number) => {
        stem(p, pts, w, 1, '#5a4030');
        for (let i = 0; i < nl; i++) {
          const t = i / nl;
          const [x, y, a] = at(pts, t);
          for (const sd of [-1, 1]) {
            const ang = -a + sd * (0.7 + r() * 0.6);
            const L = 14 + r() * 10;
            c.strokeStyle = p.alpha ? '#fff' : hsl(105 + r() * 35, 0.36, 0.22 + r() * 0.16);
            c.lineWidth = 2.2;
            c.beginPath();
            c.moveTo(x, y);
            c.lineTo(x - Math.sin(ang) * L, y + Math.cos(ang) * L);
            c.stroke();
          }
        }
      };
      const main = curve(S / 2, 4, S / 2 + 10, 260, S / 2, 500);
      drawShoot(main, 120, 4);
      for (let i = 0; i < 9; i++) {
        const t = 0.12 + i * 0.095;
        const [x, y, a] = at(main, t);
        const sd = i % 2 === 0 ? 1 : -1;
        const ang = -a + sd * (0.75 + r() * 0.2);
        const L = (190 - 150 * t) * (0.8 + 0.4 * r());
        const ex = x - Math.sin(ang) * L, ey = y + Math.cos(ang) * L;
        drawShoot(curve(x, y, (x + ex) / 2, (y + ey) / 2 + 10, ex, ey, 6), Math.floor(L / 4), 2);
      }
      break;
    }
    case LEAF.maple: {
      for (let k = 0; k < 3; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 1) * 0.5);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 50, length: 280 + r() * 60, leaves: 4, leafLen: [120, 160], shape: palmate(5, 0.6),
          style: { h: 356, s: 0.55, l: 0.28, dh: 14, dl: 0.08, vein: 0.2 }, spread: 1.1, t0: 0.3, petiole: 0.35, width: 4, veins: false });
        c.restore();
      }
      break;
    }
    case LEAF.box:
    case LEAF.privet: {
      const small = id === LEAF.box;
      for (let k = 0; k < 7; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 3) * 0.28 + (r() - 0.5) * 0.15);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 70, length: 280 + r() * 200, leaves: small ? 18 : 12, leafLen: small ? [26, 36] : [40, 58], shape: ovate(small ? 0.42 : 0.36),
          style: small ? { h: 95, s: 0.45, l: 0.24, dh: 12, dl: 0.08, gloss: 0.25 } : { h: 92, s: 0.42, l: 0.28, dh: 10, dl: 0.08, gloss: 0.15 },
          spread: 0.9, t0: 0.15, petiole: 0.05, width: 2.5, veins: !small });
        c.restore();
      }
      break;
    }
    case LEAF.laurel:
    case LEAF.rhodo: {
      const rh = id === LEAF.rhodo;
      for (let k = 0; k < 3; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 1) * 0.5);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 40, length: rh ? 220 : 300, leaves: rh ? 7 : 7, leafLen: rh ? [120, 160] : [120, 170], shape: ovate(0.24, 0.8),
          style: { h: 100, s: 0.45, l: 0.22, dh: 8, dl: 0.06, gloss: 0.35, vein: 0.3 }, spread: rh ? 1.3 : 0.75, t0: rh ? 0.55 : 0.2, petiole: 0.06, width: 5, cluster: rh ? 1.5 : 0 });
        c.restore();
      }
      if (rh) {
        // pink truss at the tip
        for (let i = 0; i < 16; i++) {
          const a = r() * Math.PI * 2;
          const d = r() * 70;
          const x = S / 2 + Math.cos(a) * d, y = 300 + Math.sin(a) * d * 0.8 + 40;
          for (let k = 0; k < 5; k++) {
            leaf(p, x, y, (k / 5) * Math.PI * 2 + r(), 26 + r() * 8, ovate(0.55, 0.6), { h: 330 + r() * 12, s: 0.55, l: 0.62, dh: 6, dl: 0.08 }, false);
          }
          if (!p.alpha) {
            c.fillStyle = '#f4e0b0';
            c.beginPath();
            c.arc(x, y, 3, 0, Math.PI * 2);
            c.fill();
          }
        }
      }
      break;
    }
    case LEAF.hydLeaf: {
      for (let k = 0; k < 2; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 0.5) * 0.5);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 30, length: 250, leaves: 4, leafLen: [170, 220], shape: serrated(0.5, 14, 0.06),
          style: { h: 92, s: 0.45, l: 0.32, dh: 8, dl: 0.06, vein: 0.2 }, spread: 1.2, t0: 0.3, petiole: 0.08, width: 6 });
        c.restore();
      }
      break;
    }
    case LEAF.hydBlue:
    case LEAF.hydPink: {
      const blue = id === LEAF.hydBlue;
      // a couple of leaves at the base
      for (let k = 0; k < 3; k++) leaf(p, S / 2 + (k - 1) * 60, 20, (k - 1) * 0.9, 170, serrated(0.5, 12, 0.06), { h: 92, s: 0.45, l: 0.3, dh: 8, dl: 0.06 }, true);
      const cx = S / 2, cy = 300;
      // a solid, shaded dome under the florets: no see-through holes in the head, depth between the florets
      {
        c.save();
        c.beginPath();
        c.arc(cx, cy, 150, 0, Math.PI * 2);
        if (p.alpha) {
          c.fillStyle = '#fff';
        } else {
          const gr = c.createRadialGradient(cx - 30, cy + 40, 10, cx, cy, 155);
          gr.addColorStop(0, blue ? hsl(228, 0.5, 0.5) : hsl(335, 0.48, 0.58));
          gr.addColorStop(1, blue ? hsl(232, 0.45, 0.26) : hsl(330, 0.4, 0.34));
          c.fillStyle = gr;
        }
        c.fill();
        c.restore();
      }
      for (let i = 0; i < 300; i++) {
        const a = r() * Math.PI * 2;
        const d = Math.sqrt(r()) * 175;
        const x = cx + Math.cos(a) * d, y = cy + Math.sin(a) * d * 0.95;
        const shade = 1 - (d / 175) * 0.25;
        const st: LeafStyle = blue
          ? { h: 225 + r() * 35, s: 0.45 + r() * 0.15, l: (0.62 + r() * 0.12) * shade, dh: 8, dl: 0.05 }
          : { h: 330 + r() * 20, s: 0.5, l: (0.68 + r() * 0.1) * shade, dh: 6, dl: 0.05 };
        const rot = r() * Math.PI;
        for (let k = 0; k < 4; k++) leaf(p, x, y, rot + (k * Math.PI) / 2, 17 + r() * 7, ovate(0.75, 0.6), st, false);
      }
      break;
    }
    case LEAF.sycamore: {
      for (let k = 0; k < 3; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 1) * 0.55);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 50, length: 280 + r() * 60, leaves: 4, leafLen: [115, 150], shape: palmate(5, 0.9),
          style: { h: 88, s: 0.42, l: 0.33, dh: 10, dl: 0.07, vein: 0.2 }, spread: 1.1, t0: 0.3, petiole: 0.35, width: 4, veins: false });
        c.restore();
      }
      break;
    }
    case LEAF.beech: {
      for (let k = 0; k < 4; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 1.5) * 0.4 + (r() - 0.5) * 0.15);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 90, length: 330 + r() * 120, leaves: 11, leafLen: [55, 80], shape: serrated(0.36, 8, 0.12),
          style: { h: 84, s: 0.45, l: 0.34, dh: 10, dl: 0.08, gloss: 0.2 }, spread: 0.9, t0: 0.12, petiole: 0.05, width: 3 });
        c.restore();
      }
      break;
    }
    case LEAF.weeds: {
      // dandelion rosette + clover, with two dandelion flowers
      for (let i = 0; i < 9; i++) {
        const a = -1.3 + (i / 8) * 2.6;
        leaf(p, S / 2, 6, a, 150 + r() * 120, serrated(0.18, 9, 0.55), { h: 92, s: 0.45, l: 0.3, dh: 8, dl: 0.06 }, true);
      }
      for (let i = 0; i < 14; i++) {
        const x = S / 2 + (r() - 0.5) * 300, y = 20 + r() * 90;
        for (let k = 0; k < 3; k++) leaf(p, x, y, (k / 3) * Math.PI * 2, 22, ovate(0.6, 0.5), { h: 100, s: 0.4, l: 0.3, dh: 6, dl: 0.05 }, false);
      }
      for (let f = 0; f < 2; f++) {
        const x0 = S / 2 + (f - 0.5) * 120;
        const pts = curve(x0, 0, x0 + (r() - 0.5) * 60, 200, x0 + (r() - 0.5) * 80, 330 + r() * 100);
        stem(p, pts, 4, 3, '#6a8a40');
        const [fx, fy] = at(pts, 1);
        for (let k = 0; k < 22; k++) leaf(p, fx, fy, (k / 22) * Math.PI * 2, 34 + r() * 6, ovate(0.25, 0.8), { h: 50, s: 0.85, l: 0.55, dh: 6, dl: 0.05 }, false);
      }
      break;
    }
    case LEAF.rose: {
      const main = curve(S / 2, 4, S / 2 + 80, 250, S / 2 - 20, 490);
      stem(p, main, 5, 2, '#4a5a2a');
      for (let i = 0; i < 9; i++) {
        const [x, y, a] = at(main, 0.08 + i * 0.1);
        const sd = i % 2 === 0 ? 1 : -1;
        // compound leaf: 5 leaflets
        const la = -a + sd * 0.9;
        for (let k = 0; k < 5; k++) {
          const t = k / 4;
          const lx = x - Math.sin(la) * 70 * t, ly = y + Math.cos(la) * 70 * t;
          for (const s2 of k === 4 ? [0] : [-1, 1]) leaf(p, lx, ly, la + s2 * 0.9, 40 + r() * 10, serrated(0.45, 7, 0.12), { h: 100, s: 0.4, l: 0.26, dh: 8, dl: 0.05, gloss: 0.3 }, true);
        }
      }
      for (let f = 0; f < 6; f++) {
        const [x, y] = at(main, 0.25 + f * 0.13);
        const cx = x + (r() - 0.5) * 120, cy = y + (r() - 0.5) * 50;
        const hue = f % 2 === 0 ? 345 : 355;
        for (let ring = 0; ring < 3; ring++) {
          const rad = 30 - ring * 9;
          for (let k = 0; k < 7; k++) {
            leaf(p, cx, cy, (k / 7) * Math.PI * 2 + ring * 0.4, rad, ovate(0.75, 0.6), { h: hue, s: 0.6, l: 0.55 - ring * 0.08, dh: 6, dl: 0.05 }, false);
          }
        }
      }
      break;
    }
    case LEAF.fern: {
      const main = curve(S / 2, 4, S / 2 + 60, 260, S / 2 + 20, 500);
      stem(p, main, 3, 1, '#4a5a28');
      for (let i = 0; i < 30; i++) {
        const t = 0.05 + 0.95 * (i / 29);
        const [x, y, a] = at(main, t);
        for (const sd of [-1, 1]) {
          const la = -a + sd * 1.25;
          const L = (150 * Math.sin(Math.PI * (0.15 + 0.85 * t))) * (0.9 + 0.2 * r());
          // pinna: long narrow serrated leaflet
          leaf(p, x, y, la, L, serrated(0.13, 10, 0.5), { h: 95, s: 0.5, l: 0.32, dh: 6, dl: 0.05 }, false);
        }
      }
      break;
    }
    case LEAF.ivy: {
      for (let k = 0; k < 2; k++) {
        c.save();
        c.translate(S / 2, 0);
        c.rotate((k - 0.5) * 0.7);
        c.translate(-S / 2, 0);
        twig(p, { bend: (r() - 0.5) * 120, length: 420, leaves: 9, leafLen: [80, 120], shape: ivyShape,
          style: { h: 100, s: 0.4, l: 0.27, dh: 8, dl: 0.05, vein: 0.6, gloss: 0.3 }, spread: 1.2, t0: 0.1, petiole: 0.4, width: 3 });
        c.restore();
      }
      break;
    }
    case LEAF.tuft: {
      for (let i = 0; i < 70; i++) {
        const x0 = S / 2 + (r() - 0.5) * 120;
        const lean = (r() - 0.5) * 260;
        const L = 260 + r() * 230;
        const pts = curve(x0, 0, x0 + lean * 0.3, L * 0.5, x0 + lean, L);
        if (p.alpha) {
          stem(p, pts, 7, 1, '#fff');
        } else {
          const col = hsl(78 + r() * 30, 0.45, 0.22 + r() * 0.2);
          stem(p, pts, 7, 1, col);
        }
      }
      break;
    }
    case LEAF.meadow: {
      // mixed wild flowers on thin stems
      for (let i = 0; i < 24; i++) {
        const x0 = S / 2 + (r() - 0.5) * 200;
        const L = 200 + r() * 280;
        const lean = (r() - 0.5) * 140;
        const pts = curve(x0, 0, x0 + lean * 0.3, L * 0.5, x0 + lean, L);
        stem(p, pts, 4, 2, hsl(90, 0.4, 0.25));
        const [lx, ly] = at(pts, 0.4);
        leaf(p, lx, ly, (r() - 0.5) * 2, 70, ovate(0.2), { h: 92, s: 0.4, l: 0.3, dh: 8, dl: 0.05 }, false);
        const kind = r();
        const hue = kind < 0.3 ? 50 : kind < 0.55 ? 0 : kind < 0.8 ? 270 : 210;
        const light = kind < 0.3 ? 0.6 : 0.55;
        const [fx, fy] = at(pts, 1);
        for (let k = 0; k < 6; k++) leaf(p, fx, fy, (k / 6) * Math.PI * 2, 20 + r() * 8, ovate(0.5), { h: hue, s: 0.7, l: light, dh: 10, dl: 0.08 }, false);
        if (!p.alpha) {
          c.fillStyle = '#e8c030';
          c.beginPath();
          c.arc(fx, fy, 5, 0, Math.PI * 2);
          c.fill();
        }
      }
      break;
    }
  }
}

/** average background colour per cell (bleeds into transparent texels) */
const CELL_BG: Record<number, string> = {
  [LEAF.oak]: '#34481c', [LEAF.birch]: '#55702a', [LEAF.apple]: '#46602a', [LEAF.spruce]: '#1f3020',
  [LEAF.maple]: '#5a1d1c', [LEAF.box]: '#2a4219', [LEAF.laurel]: '#25401a', [LEAF.hydLeaf]: '#3d6424',
  [LEAF.hydBlue]: '#7080b8', [LEAF.rhodo]: '#2a4219', [LEAF.privet]: '#33501e', [LEAF.hydPink]: '#c88aa6',
  [LEAF.fern]: '#3d5a22', [LEAF.ivy]: '#2f4a22', [LEAF.tuft]: '#4a6428', [LEAF.meadow]: '#4a6030',
  [LEAF.sycamore]: '#4a6a28', [LEAF.beech]: '#4a6a26', [LEAF.weeds]: '#4a6828', [LEAF.rose]: '#3a5022',
};

export function buildLeafAtlas(aniso: number): LeafAtlas {
  const size = S * GX;
  const height = S * GY;
  const mk = () => {
    const cv = document.createElement('canvas');
    cv.width = size;
    cv.height = height;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2d canvas unavailable');
    return ctx;
  };
  const col = mk();
  const alp = mk();
  alp.fillStyle = '#000';
  alp.fillRect(0, 0, size, height);
  for (let id = 0; id < GX * GY; id++) {
    const ox = (id % GX) * S;
    const oy = Math.floor(id / GX) * S;
    for (const [ctx, alpha] of [[col, false], [alp, true]] as Array<[Ctx, boolean]>) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox, oy, S, S);
      ctx.clip();
      if (!alpha) {
        ctx.fillStyle = CELL_BG[id] ?? '#304020';
        ctx.fillRect(ox, oy, S, S);
      }
      ctx.translate(ox, oy);
      drawCell({ c: ctx, alpha, r: rng(1000 + id * 77) }, id);
      ctx.restore();
    }
  }
  const a = col.getImageData(0, 0, size, height).data;
  const m = alp.getImageData(0, 0, size, height).data;
  const out = new Uint8Array(size * height * 4);
  for (let i = 0; i < size * height; i++) {
    const o = i * 4;
    out[o] = a[o];
    out[o + 1] = a[o + 1];
    out[o + 2] = a[o + 2];
    out[o + 3] = m[o];
  }
  const tex = new THREE.DataTexture(out, size, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = aniso;
  tex.flipY = false;
  tex.needsUpdate = true;
  const pu = 2 / size, pv = 2 / height;
  return {
    texture: tex,
    size,
    height,
    cols: GX,
    rows: GY,
    rect(cell: number) {
      const u0 = (cell % GX) / GX, v0 = Math.floor(cell / GX) / GY;
      return [u0 + pu, v0 + pv, u0 + 1 / GX - pu, v0 + 1 / GY - pv];
    },
  };
}
