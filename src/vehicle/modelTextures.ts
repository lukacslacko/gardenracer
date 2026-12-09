// Procedural textures for the RC car: body livery (+ PBR/glass mask map) painted in body metres, a small label
// atlas for electronics, a tyre sidewall map and a 2-channel dirt noise. No network assets. Owner: car-model.
import * as THREE from 'three';
import { rng } from '../core/math';
import { DEFAULT_SPEC } from './VehicleSpec';
import {
  ENDPLATE_UV, REAR_WINDOW, S_MAX, SHELL_V0, SHELL_V1, SHELL_Z0, SHELL_Z1, SIDE_WINDOW, WINDSCREEN, WING, WING_UV,
  sAtSideY, sAtX, stationAt, type Station,
} from './modelShell';

export const LIVERY = {
  white: '#eef0f3',
  blue: '#1747d6',
  navy: '#0c1a46',
  orange: '#ff5418',
  graphite: '#26292e',
  black: '#0a0b0d',
  number: '27',
};

const FONT = '"Helvetica Neue", Helvetica, Arial, sans-serif';

/** Holes cut through the shell (z, x on the right (+) or left (-) side top, radius) — also used for 3D parts. */
export const SHELL_HOLES = {
  fan: { z: -0.012, x: 0.092, r: 0.0145 },
  antenna: { z: -0.068, x: 0.1, r: 0.0034 },
  postFront: { z: -0.214, x: 0, r: 0.0032 },
  postRear: { z: 0.128, x: 0.036, r: 0.0032 },
};

interface Paint {
  /** colour (sRGB css) */
  c: string;
  rough: number;
  metal: number;
}

const P_WHITE: Paint = { c: LIVERY.white, rough: 0.42, metal: 0.18 };
const P_BLUE: Paint = { c: LIVERY.blue, rough: 0.34, metal: 0.42 };
const P_NAVY: Paint = { c: LIVERY.navy, rough: 0.36, metal: 0.35 };
const P_ORANGE: Paint = { c: LIVERY.orange, rough: 0.45, metal: 0.0 };
const P_GRAPHITE: Paint = { c: LIVERY.graphite, rough: 0.55, metal: 0.25 };
const P_BLACK: Paint = { c: LIVERY.black, rough: 0.6, metal: 0.0 };
const P_SILVER: Paint = { c: '#c9ccd2', rough: 0.18, metal: 1.0 };

function pbrStyle(p: Paint, glass = 0): string {
  return `rgb(${Math.round(glass * 255)},${Math.round(p.rough * 255)},${Math.round(p.metal * 255)})`;
}

/**
 * Paints into the livery (colour + alpha) and PBR (R glass mask, G roughness, B metalness) canvases at once, in
 * body coordinates (z, s) [metres].
 */
class LiveryPainter {
  readonly col: CanvasRenderingContext2D;
  readonly pbr: CanvasRenderingContext2D;
  private readonly sx: number;
  private readonly sy: number;
  private readonly ox: number;
  private readonly oy: number;
  private readonly pbrScale: number;

  constructor(readonly colCanvas: HTMLCanvasElement, readonly pbrCanvas: HTMLCanvasElement) {
    this.col = colCanvas.getContext('2d')!;
    this.pbr = pbrCanvas.getContext('2d')!;
    const W = colCanvas.width, H = colCanvas.height;
    this.sx = W / (SHELL_Z1 - SHELL_Z0);
    this.ox = -SHELL_Z0 * this.sx;
    const vspan = SHELL_V1 - SHELL_V0;
    this.sy = (-H * vspan) / (2 * S_MAX);
    this.oy = H * (1 - SHELL_V0 - 0.5 * vspan);
    this.pbrScale = pbrCanvas.width / W;
  }

  /** set both contexts to body-metre space */
  body(): void {
    this.col.setTransform(this.sx, 0, 0, this.sy, this.ox, this.oy);
    const k = this.pbrScale;
    this.pbr.setTransform(this.sx * k, 0, 0, this.sy * k, this.ox * k, this.oy * k);
  }

  /** set both contexts to an arbitrary uv-space rectangle mapping (u right, v up) */
  uvSpace(): void {
    const W = this.colCanvas.width, H = this.colCanvas.height;
    this.col.setTransform(W, 0, 0, -H, 0, H);
    const k = this.pbrScale;
    this.pbr.setTransform(W * k, 0, 0, -H * k, 0, H * k);
  }

  fillPath(build: (c: CanvasRenderingContext2D) => void, p: Paint): void {
    for (const [ctx, style] of [[this.col, p.c], [this.pbr, pbrStyle(p)]] as const) {
      ctx.beginPath();
      build(ctx);
      ctx.fillStyle = style;
      ctx.fill();
    }
  }

  strokePath(build: (c: CanvasRenderingContext2D) => void, p: Paint, width: number): void {
    for (const [ctx, style] of [[this.col, p.c], [this.pbr, pbrStyle(p)]] as const) {
      ctx.beginPath();
      build(ctx);
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  /** cut (alpha = 0) in the colour canvas; mark glass in the PBR canvas when `glass` */
  cut(build: (c: CanvasRenderingContext2D) => void, glass: boolean): void {
    const c = this.col;
    c.save();
    c.globalCompositeOperation = 'destination-out';
    c.beginPath();
    build(c);
    c.fillStyle = '#000';
    c.fill();
    c.restore();
    const p = this.pbr;
    p.beginPath();
    build(p);
    p.fillStyle = glass ? 'rgb(255,13,0)' : 'rgb(0,128,0)';
    p.fill();
  }

  /**
   * Text centred at body point (z, s); `rot` rotates in the (z, -s) "canvas-upright" frame; size = cap height (m).
   * Colour canvas only + roughness/metal in pbr.
   */
  text(str: string, z: number, s: number, size: number, p: Paint, rot = 0, weight = '800', stretch = 1, outline?: { p: Paint; w: number }): void {
    for (const [ctx, style, ostyle] of [
      [this.col, p.c, outline?.p.c],
      [this.pbr, pbrStyle(p), outline ? pbrStyle(outline.p) : undefined],
    ] as const) {
      ctx.save();
      ctx.translate(z, s);
      ctx.scale(1, -1);
      ctx.rotate(rot);
      const k = size / 100;
      ctx.scale(k * stretch, k);
      ctx.font = `italic ${weight} 138px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (outline && ostyle) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = outline.w / k;
        ctx.strokeStyle = ostyle;
        ctx.strokeText(str, 0, 0);
      }
      ctx.fillStyle = style;
      ctx.fillText(str, 0, 0);
      ctx.restore();
    }
  }
}

/** height (arc length above the trim) of the graphite lower band along the car */
function bandRise(z: number): number {
  const nose = Math.max(0, Math.min(1, (z + 0.25) / 0.07));
  const rear = Math.max(0, Math.min(1, (z + 0.02) / 0.12));
  return (0.009 + 0.015 * nose * nose * (3 - 2 * nose)) + 0.012 * rear;
}

/** Sample a side feature line s(z) for z in [z0, z1]. */
function sampleLine(z0: number, z1: number, n: number, f: (z: number, st: Station) => number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) {
    const z = z0 + ((z1 - z0) * i) / n;
    pts.push([z, f(z, stationAt(z, 241))]);
  }
  return pts;
}

export interface LiveryTextures {
  map: THREE.CanvasTexture;
  pbr: THREE.CanvasTexture;
}

/** Paint the body + wing livery. `size` = colour texture resolution (square). */
export function paintLivery(size = 2048): LiveryTextures {
  const colCanvas = document.createElement('canvas');
  colCanvas.width = colCanvas.height = size;
  const pbrCanvas = document.createElement('canvas');
  pbrCanvas.width = pbrCanvas.height = size / 2;
  const L = new LiveryPainter(colCanvas, pbrCanvas);
  const rnd = rng(27);

  // base: pearl white everywhere (also the wing region)
  L.uvSpace();
  L.fillPath((c) => c.rect(0, 0, 1, 1), P_WHITE);

  L.body();
  const Z0 = SHELL_Z0 - 0.01, Z1 = SHELL_Z1 + 0.01;
  const SM = S_MAX + 0.01;

  // feature lines
  const belt = sampleLine(Z0, Z1, 80, (_z, st) => st.sBelt);
  const trim = sampleLine(Z0, Z1, 80, (_z, st) => st.sTrim);
  void belt;

  for (const side of [1, -1]) {
    const sg = (s: number) => s * side;
    // --- graphite lower band with a diagonal rise at the front of the side pods
    L.fillPath((c) => {
      c.moveTo(Z0, sg(SM));
      for (const [z, s] of trim) {
        const rise = bandRise(z);
        c.lineTo(z, sg(s - rise));
      }
      c.lineTo(Z1, sg(SM));
      c.closePath();
    }, P_GRAPHITE);

    // --- blue shard: nose fully blue, sweeping back along the side pods, then up over the tail
    const upper = (z: number, st: Station): number => {
      // s of the upper boundary of the blue area (measured from the top centre)
      if (z < -0.135) return 0;
      const tBelt = st.sBelt + 0.006;
      if (z < -0.095) {
        const t = (z + 0.135) / 0.04;
        return tBelt * t * t * (3 - 2 * t);
      }
      if (z < 0.07) {
        const t = (z + 0.095) / 0.165;
        return tBelt + 0.024 * t;
      }
      const t = Math.min(1, (z - 0.07) / 0.08);
      const s0 = st.sBelt + 0.03;
      return s0 + (0.01 - s0) * t * t * (3 - 2 * t);
    };
    const up = sampleLine(Z0, Z1, 120, upper);
    const lowEdge = sampleLine(Z0, Z1, 120, (z, st) => st.sTrim - bandRise(z));
    L.fillPath((c) => {
      c.moveTo(up[0][0], sg(up[0][1]));
      for (const [z, s] of up) c.lineTo(z, sg(s));
      for (let i = lowEdge.length - 1; i >= 0; i--) c.lineTo(lowEdge[i][0], sg(lowEdge[i][1] + 0.001));
      c.closePath();
    }, P_BLUE);
    // navy fade strip along the lower edge of the blue
    L.fillPath((c) => {
      c.moveTo(lowEdge[0][0], sg(lowEdge[0][1] - 0.008));
      for (const [z, s] of lowEdge) c.lineTo(z, sg(s - 0.008));
      for (let i = lowEdge.length - 1; i >= 0; i--) c.lineTo(lowEdge[i][0], sg(lowEdge[i][1] + 0.001));
      c.closePath();
    }, P_NAVY);
    // orange accent stripe offset above the blue boundary
    L.strokePath((c) => {
      let first = true;
      for (const [z, s] of up) {
        if (z < -0.128) continue;
        const ss = Math.max(0, s - 0.0065);
        if (first) c.moveTo(z, sg(ss));
        else c.lineTo(z, sg(ss));
        first = false;
      }
    }, P_ORANGE, 0.0032);
    // thin silver pinstripe on the graphite/blue border
    L.strokePath((c) => {
      for (let i = 0; i < lowEdge.length; i++) {
        const [z, s] = lowEdge[i];
        if (i === 0) c.moveTo(z, sg(s + 0.0018));
        else c.lineTo(z, sg(s + 0.0018));
      }
    }, P_SILVER, 0.0011);
  }

  // nose: orange chevron + twin stripes over the top centre line
  L.fillPath((c) => {
    c.moveTo(-0.262, -0.02);
    c.lineTo(-0.2, 0);
    c.lineTo(-0.262, 0.02);
    c.closePath();
  }, P_ORANGE);
  for (const off of [-0.0085, 0.0085]) {
    L.fillPath((c) => c.rect(-0.2, off - 0.0022, 0.075, 0.0044), P_ORANGE);
    // roof + rear deck stripes
    L.fillPath((c) => c.rect(WINDSCREEN.z1 + 0.004, off - 0.0022, 0.112, 0.0044), P_ORANGE);
  }
  // roof number panel
  L.fillPath((c) => {
    c.roundRect(-0.03, -0.032, 0.056, 0.064, 0.008);
  }, P_WHITE);
  L.strokePath((c) => c.roundRect(-0.03, -0.032, 0.056, 0.064, 0.008), P_BLACK, 0.0018);
  L.text(LIVERY.number, -0.002, 0, 0.032, P_BLACK, -Math.PI / 2, '900');

  // side roundels with the race number + side decals
  for (const side of [1, -1]) {
    const zc = 0.012;
    const yc = 0.017;
    const sc = side * sAtSideY(zc, yc);
    const rotUp = side > 0 ? Math.PI : 0; // right side is rotated 180° in the texture
    L.fillPath((c) => c.ellipse(zc, sc, 0.0205, 0.0205, 0, 0, Math.PI * 2), P_WHITE);
    L.strokePath((c) => c.ellipse(zc, sc, 0.0205, 0.0205, 0, 0, Math.PI * 2), P_ORANGE, 0.003);
    L.text(LIVERY.number, zc, sc, 0.026, P_NAVY, rotUp, '900');
    // sponsor decals (fictional)
    const decal = (str: string, z: number, y: number, h: number, p: Paint, w = '800', stretch = 1) =>
      L.text(str, z, side * sAtSideY(z, y), h, p, rotUp, w, stretch);
    decal('HEDGEHOG', -0.062, 0.022, 0.0105, P_WHITE, '900', 0.92);
    decal('KNOBBY TYRES', -0.062, 0.0105, 0.0052, P_WHITE, '700', 1);
    decal('LOAM LABS', 0.082, 0.013, 0.0085, P_WHITE, '800', 0.95);
    decal('MOLEHILL', -0.186, 0.012, 0.0072, P_WHITE, '900', 1.0);
    decal('MOTORSPORT', -0.186, 0.0035, 0.0044, P_ORANGE, '700', 1.0);
  }

  // hood decal (top of the nose, readable from the front/chase cam) + small tech stickers
  L.text('GR', -0.172, 0, 0.012, P_WHITE, -Math.PI / 2, '900');

  // --- windows: black frame, then cut glass
  const win = (c: CanvasRenderingContext2D, m: number, side: number) => {
    // side window polygon in (z, s): top = roof edge + top, bottom = belt - bottom
    const n = 36;
    const z0 = SIDE_WINDOW.z0, z1 = SIDE_WINDOW.z1;
    const topL: Array<[number, number]> = [], botL: Array<[number, number]> = [];
    for (let i = 0; i <= n; i++) {
      const z = z0 + ((z1 - z0) * i) / n;
      const st = stationAt(z, 241);
      // round the front/rear ends by pulling the top & bottom lines together
      const t = i / n;
      const pinch = Math.pow(Math.max(0, 1 - Math.min(t / 0.18, (1 - t) / 0.32)), 2);
      const top = st.sRoofEdge + SIDE_WINDOW.top - m;
      const bot = st.sBelt - SIDE_WINDOW.bottom + m;
      const mid = (top + bot) / 2;
      topL.push([z, top + (mid - top) * pinch * (t < 0.5 ? 0.9 : 0.6)]);
      botL.push([z, bot + (mid - bot) * pinch * (t < 0.5 ? 0.15 : 0.9)]);
    }
    c.moveTo(topL[0][0] - m, side * topL[0][1]);
    for (const [z, s] of topL) c.lineTo(z, side * s);
    c.lineTo(z1 + m, side * (topL[n][1] + botL[n][1]) / 2);
    for (let i = n; i >= 0; i--) c.lineTo(botL[i][0], side * botL[i][1]);
    c.lineTo(z0 - m, side * (topL[0][1] + botL[0][1]) / 2);
    c.closePath();
  };
  const screen = (c: CanvasRenderingContext2D, m: number) => {
    const n = 30;
    const z0 = WINDSCREEN.z0 - m, z1 = WINDSCREEN.z1 + m;
    const right: Array<[number, number]> = [];
    for (let i = 0; i <= n; i++) {
      const z = z0 + ((z1 - z0) * i) / n;
      const st = stationAt(z, 241);
      right.push([z, Math.max(0.004, st.sRoofEdge - WINDSCREEN.pillar + m)]);
    }
    const r = 0.006;
    c.moveTo(right[0][0], 0);
    for (const [z, s] of right) c.lineTo(z, s - (z === right[0][0] || z === right[n][0] ? r * 0.3 : 0));
    for (let i = n; i >= 0; i--) c.lineTo(right[i][0], -right[i][1]);
    c.closePath();
  };
  const rear = (c: CanvasRenderingContext2D, m: number) => {
    const z0 = REAR_WINDOW.z0 - m, z1 = REAR_WINDOW.z1 + m;
    const hx0 = REAR_WINDOW.halfX + m, hx1 = REAR_WINDOW.halfX * 0.72 + m;
    c.moveTo(z0, -sAtX(z0, hx0));
    c.lineTo(z0, sAtX(z0, hx0));
    c.lineTo(z1, sAtX(z1, hx1));
    c.lineTo(z1, -sAtX(z1, hx1));
    c.closePath();
  };
  L.fillPath((c) => screen(c, 0.0032), P_BLACK);
  L.fillPath((c) => win(c, 0.003, 1), P_BLACK);
  L.fillPath((c) => win(c, 0.003, -1), P_BLACK);
  L.fillPath((c) => rear(c, 0.003), P_BLACK);
  L.cut((c) => screen(c, 0), true);
  L.cut((c) => win(c, 0, 1), true);
  L.cut((c) => win(c, 0, -1), true);
  L.cut((c) => rear(c, 0), true);
  // windscreen banner (opaque decal over the top of the glass)
  {
    const z0 = WINDSCREEN.z1 - 0.0105, z1 = WINDSCREEN.z1 + 0.002;
    const sHalf = stationAt(z1, 241).sRoofEdge;
    L.fillPath((c) => c.rect(z0, -sHalf, z1 - z0, 2 * sHalf), P_BLACK);
    L.text('GARDEN RACER', (z0 + z1) / 2 - 0.0005, 0, 0.0062, P_WHITE, -Math.PI / 2, '900', 1.05);
  }

  // --- cut-outs: fan vent, antenna, body posts
  {
    const h = SHELL_HOLES.fan;
    const s = sAtX(h.z, h.x);
    L.fillPath((c) => c.ellipse(h.z, s, h.r + 0.0032, h.r + 0.0032, 0, 0, Math.PI * 2), P_BLACK);
    L.cut((c) => c.ellipse(h.z, s, h.r, h.r, 0, 0, Math.PI * 2), false);
    const a = SHELL_HOLES.antenna;
    const sa = sAtX(a.z, a.x);
    L.fillPath((c) => c.ellipse(a.z, sa, a.r + 0.002, a.r + 0.002, 0, 0, Math.PI * 2), P_BLACK);
    L.cut((c) => c.ellipse(a.z, sa, a.r, a.r, 0, 0, Math.PI * 2), false);
    for (const p of [SHELL_HOLES.postFront, SHELL_HOLES.postRear, { ...SHELL_HOLES.postRear, x: -SHELL_HOLES.postRear.x }]) {
      const sp = p.x === 0 ? 0 : Math.sign(p.x) * sAtX(p.z, Math.abs(p.x));
      L.cut((c) => c.ellipse(p.z, sp, p.r, p.r, 0, 0, Math.PI * 2), false);
    }
  }
  // notches where the front shock tower passes through the nose sides
  {
    const tz = -DEFAULT_SPEC.wheelbase / 2 + 0.022;
    for (const side of [1, -1]) {
      const notch = (c: CanvasRenderingContext2D, m: number) => {
        const z0 = tz - 0.0036 - m, z1 = tz + 0.0036 + m;
        const sTop = sAtX(tz, 0.034) - m;
        const sBot = sAtSideY(tz, 0.012) + m;
        c.moveTo(z0, side * sTop);
        c.lineTo(z1, side * sTop);
        c.lineTo(z1, side * sBot);
        c.lineTo(z0, side * sBot);
        c.closePath();
      };
      L.fillPath((c) => notch(c, 0.0018), P_BLACK);
      L.cut((c) => notch(c, 0), false);
    }
  }
  // tiny trim-line detail: a thin black edge along the trim (cut lexan edge)
  for (const side of [1, -1]) {
    L.strokePath((c) => {
      trim.forEach(([z, s], i) => (i === 0 ? c.moveTo(z, side * s) : c.lineTo(z, side * s)));
    }, P_BLACK, 0.0016);
  }

  // --- wing (uv space)
  L.uvSpace();
  const wu = WING_UV;
  const wingRect = (u0: number, v0: number, u1: number, v1: number) => (c: CanvasRenderingContext2D) => {
    c.rect(wu.u0 + (wu.u1 - wu.u0) * u0, wu.v0 + (wu.v1 - wu.v0) * v0, (wu.u1 - wu.u0) * (u1 - u0), (wu.v1 - wu.v0) * (v1 - v0));
  };
  // wing: blue with a white centre panel and orange trailing edge (v: 1 = leading edge, 0 = trailing)
  L.fillPath(wingRect(0, 0, 1, 1), P_BLUE);
  L.fillPath(wingRect(0, 0, 1, 0.14), P_ORANGE);
  L.fillPath(wingRect(0.3, 0.18, 0.7, 0.95), P_WHITE);
  L.fillPath(wingRect(0.0, 0.96, 1.0, 1.0), P_BLACK);
  // number on the wing (readable from behind: u right = +x, v down = trailing edge = towards the viewer)
  {
    const cx = wu.u0 + (wu.u1 - wu.u0) * 0.5;
    const cy = wu.v0 + (wu.v1 - wu.v0) * 0.56;
    for (const [ctx, style] of [[L.col, LIVERY.navy], [L.pbr, pbrStyle(P_NAVY)]] as const) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, -1);
      // wing uv: u spans 0.236 m over (u1-u0); v spans 0.122 m over (v1-v0) — keep glyphs undistorted
      const mPerU = (2 * WING.halfSpan) / (wu.u1 - wu.u0);
      const mPerV = (WING.z1 - WING.z0) / (wu.v1 - wu.v0);
      const hM = 0.06;
      ctx.scale(hM / mPerU / 100, hM / mPerV / 100);
      ctx.font = `italic 900 138px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = style;
      ctx.fillText(LIVERY.number, 0, 0);
      ctx.restore();
    }
  }
  // end plates: orange with a navy edge
  const eu = ENDPLATE_UV;
  L.fillPath((c) => c.rect(eu.u0, eu.v0, eu.u1 - eu.u0, eu.v1 - eu.v0), P_NAVY);
  L.fillPath((c) => c.rect(eu.u0, eu.v0 + 0.012, eu.u1 - eu.u0, (eu.v1 - eu.v0) * 0.55), P_ORANGE);

  // subtle paint flake / orange peel variation in roughness
  {
    const p = L.pbr;
    p.setTransform(1, 0, 0, 1, 0, 0);
    p.globalCompositeOperation = 'source-over';
    const W = pbrCanvas.width;
    p.globalAlpha = 0.05;
    for (let i = 0; i < 2500; i++) {
      const x = rnd() * W, y = rnd() * W, r = 1 + rnd() * 6;
      const g = 128 + Math.floor((rnd() - 0.5) * 60);
      p.fillStyle = `rgb(0,${g},0)`;
      p.fillRect(x, y, r, r);
    }
    p.globalAlpha = 1;
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  const pbr = new THREE.CanvasTexture(pbrCanvas);
  pbr.colorSpace = THREE.NoColorSpace;
  pbr.anisotropy = 4;
  return { map, pbr };
}

// ---- parts atlas (labels for electronics) ---------------------------------------------------------

/** atlas rectangles in uv (u0, v0, u1, v1); the bottom-left 64x64 block is plain white */
export const ATLAS = {
  battery: [0.0, 0.5, 1.0, 0.75] as const,
  motor: [0.0, 0.25, 1.0, 0.5] as const,
  esc: [0.5, 0.0, 1.0, 0.25] as const,
  radio: [0.0, 0.75, 0.5, 1.0] as const,
  receiver: [0.5, 0.75, 1.0, 1.0] as const,
  carbon: [0.125, 0.0, 0.5, 0.25] as const,
  gauge: [0.0625, 0.0, 0.125, 0.0625] as const,
};

export function paintAtlas(size = 1024): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const c = cv.getContext('2d')!;
  const S = size;
  const rect = (r: readonly [number, number, number, number]) =>
    [r[0] * S, (1 - r[3]) * S, (r[2] - r[0]) * S, (r[3] - r[1]) * S] as const;
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, S, S);
  // battery label: dark carbon-look sleeve with a bold band
  {
    const [x, y, w, h] = rect(ATLAS.battery);
    c.fillStyle = '#141518';
    c.fillRect(x, y, w, h);
    for (let i = 0; i < w; i += 6) {
      c.fillStyle = i % 12 === 0 ? '#1b1d21' : '#111215';
      c.fillRect(x + i, y, 3, h);
    }
    c.fillStyle = '#ff5418';
    c.fillRect(x, y + h * 0.62, w, h * 0.14);
    c.fillStyle = '#ffffff';
    c.font = `italic 900 ${h * 0.34}px ${FONT}`;
    c.textBaseline = 'middle';
    c.fillText('MOLE·POWER', x + w * 0.05, y + h * 0.32);
    c.font = `700 ${h * 0.13}px ${FONT}`;
    c.fillStyle = '#111';
    c.fillText('LiPo 4S  14.8V  6500mAh  120C', x + w * 0.05, y + h * 0.69);
    c.fillStyle = '#9aa0a8';
    c.font = `600 ${h * 0.09}px ${FONT}`;
    c.fillText('HARD CASE · DO NOT PUNCTURE · CHARGE WITH BALANCE LEAD', x + w * 0.05, y + h * 0.88);
  }
  // motor can label (wraps around the can)
  {
    const [x, y, w, h] = rect(ATLAS.motor);
    const g = c.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, '#6d0f18');
    g.addColorStop(0.5, '#c11d2b');
    g.addColorStop(1, '#5a0c14');
    c.fillStyle = g;
    c.fillRect(x, y, w, h);
    c.fillStyle = '#f4f4f4';
    c.font = `italic 900 ${h * 0.3}px ${FONT}`;
    c.textBaseline = 'middle';
    for (let k = 0; k < 2; k++) {
      c.fillText('FLUX 2200kv', x + w * (0.06 + k * 0.5), y + h * 0.42);
    }
    c.font = `700 ${h * 0.11}px ${FONT}`;
    c.fillStyle = '#ffd2c4';
    for (let k = 0; k < 2; k++) c.fillText('SENSORED BRUSHLESS · 4-POLE', x + w * (0.06 + k * 0.5), y + h * 0.72);
  }
  // ESC label
  {
    const [x, y, w, h] = rect(ATLAS.esc);
    c.fillStyle = '#1a1c20';
    c.fillRect(x, y, w, h);
    c.fillStyle = '#1747d6';
    c.fillRect(x, y, w * 0.08, h);
    c.fillStyle = '#ffffff';
    c.font = `italic 900 ${h * 0.24}px ${FONT}`;
    c.textBaseline = 'middle';
    c.fillText('VOLT/150', x + w * 0.14, y + h * 0.35);
    c.font = `700 ${h * 0.1}px ${FONT}`;
    c.fillStyle = '#9fb3ff';
    c.fillText('2-6S BRUSHLESS ESC', x + w * 0.14, y + h * 0.62);
  }
  // radio box lid
  {
    const [x, y, w, h] = rect(ATLAS.radio);
    c.fillStyle = '#1b1c1f';
    c.fillRect(x, y, w, h);
    c.strokeStyle = '#2c2e33';
    c.lineWidth = 6;
    c.strokeRect(x + 10, y + 10, w - 20, h - 20);
    c.fillStyle = '#ff5418';
    c.font = `italic 900 ${h * 0.2}px ${FONT}`;
    c.textBaseline = 'middle';
    c.fillText('GR-8T', x + w * 0.1, y + h * 0.5);
  }
  // receiver
  {
    const [x, y, w, h] = rect(ATLAS.receiver);
    c.fillStyle = '#2a2d33';
    c.fillRect(x, y, w, h);
    c.fillStyle = '#d8dbe0';
    c.font = `800 ${h * 0.16}px ${FONT}`;
    c.textBaseline = 'middle';
    c.fillText('RX-4 2.4GHz', x + w * 0.1, y + h * 0.4);
    c.fillStyle = '#7b8088';
    c.font = `600 ${h * 0.09}px ${FONT}`;
    c.fillText('CH1 STR  CH2 THR  BIND', x + w * 0.1, y + h * 0.65);
  }
  // carbon weave
  {
    // fine, low-contrast twill (the dash fills the bottom of the cockpit view: a coarse checker reads as floor tiles)
    const [x, y, w, h] = rect(ATLAS.carbon);
    const cell = 4;
    for (let j = 0; j < h; j += cell) {
      for (let i = 0; i < w; i += cell) {
        const k = ((i / cell) + (j / cell)) % 2;
        const gr = c.createLinearGradient(x + i, y + j, x + i + (k ? cell : 0), y + j + (k ? 0 : cell));
        gr.addColorStop(0, '#2a2c31');
        gr.addColorStop(0.5, '#43464d');
        gr.addColorStop(1, '#2a2c31');
        c.fillStyle = gr;
        c.fillRect(x + i, y + j, cell, cell);
      }
    }
  }
  // gauge dial
  {
    const [x, y, w, h] = rect(ATLAS.gauge);
    const cx = x + w / 2, cy = y + h / 2, r = w / 2 - 1;
    c.fillStyle = '#0b0c0e';
    c.fillRect(x, y, w, h);
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.fillStyle = '#16181c';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = '#c9ccd2';
    c.stroke();
    for (let i = 0; i <= 10; i++) {
      const a = Math.PI * 0.75 + (i / 10) * Math.PI * 1.5;
      c.beginPath();
      c.moveTo(cx + Math.cos(a) * r * 0.62, cy + Math.sin(a) * r * 0.62);
      c.lineTo(cx + Math.cos(a) * r * 0.85, cy + Math.sin(a) * r * 0.85);
      c.strokeStyle = i >= 8 ? '#ff5418' : '#e8e8e8';
      c.lineWidth = 2;
      c.stroke();
    }
    c.beginPath();
    c.moveTo(cx, cy);
    c.lineTo(cx + Math.cos(-0.6) * r * 0.75, cy + Math.sin(-0.6) * r * 0.75);
    c.strokeStyle = '#ff5418';
    c.lineWidth = 2.5;
    c.stroke();
  }
  // white block (bottom-left) stays white
  c.fillStyle = '#ffffff';
  c.fillRect(0, S - 64, 64, 64);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

// ---- tyre sidewall ---------------------------------------------------------------------------------

/** Sidewall lettering texture: u around the tyre, v across the sidewall band. Grey-scale (multiplies rubber). */
export function paintTyreSidewall(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 1024;
  cv.height = 64;
  const c = cv.getContext('2d')!;
  c.fillStyle = '#9a9a9a';
  c.fillRect(0, 0, 1024, 64);
  c.fillStyle = '#e6e6e6';
  c.font = `italic 900 34px ${FONT}`;
  c.textBaseline = 'middle';
  for (let k = 0; k < 2; k++) {
    c.fillText('HEDGEHOG', 40 + k * 512, 33);
    c.font = `700 20px ${FONT}`;
    c.fillText('KNOBBY  1/8  MEDIUM', 245 + k * 512, 34);
    c.font = `italic 900 34px ${FONT}`;
  }
  // fine ribbing marks
  c.fillStyle = '#bdbdbd';
  for (let i = 0; i < 1024; i += 8) c.fillRect(i, 2, 2, 6);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

// ---- dirt noise ------------------------------------------------------------------------------------

/** 2-channel tileable noise: R = blotchy fBm (dust/mud coverage), G = splatter speckles. */
export function makeDirtNoise(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const r = rng(1234);
  const lattice = (period: number) => {
    const g = new Float32Array(period * period);
    for (let i = 0; i < g.length; i++) g[i] = r();
    return g;
  };
  const octs = [8, 16, 32, 64].map((p) => ({ p, g: lattice(p) }));
  const val = (g: Float32Array, p: number, x: number, y: number) => {
    const fx = (x / size) * p, fy = (y / size) * p;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const i0 = ix % p, i1 = (ix + 1) % p, j0 = iy % p, j1 = (iy + 1) % p;
    const a = g[j0 * p + i0], b = g[j0 * p + i1], c = g[j1 * p + i0], d = g[j1 * p + i1];
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
  const speck = new Float32Array(size * size);
  // splatter: random droplets with soft edges + tails
  for (let n = 0; n < 900; n++) {
    const cx = r() * size, cy = r() * size;
    const rad = 0.6 + Math.pow(r(), 3) * 4.5;
    const ext = Math.ceil(rad + 2);
    for (let dy = -ext; dy <= ext; dy++) {
      for (let dx = -ext; dx <= ext; dx++) {
        const d = Math.hypot(dx, dy) / rad;
        if (d > 1.4) continue;
        const x = (Math.floor(cx + dx) + size) % size, y = (Math.floor(cy + dy) + size) % size;
        const v = Math.max(0, Math.min(1, 1.4 - d));
        const k = y * size + x;
        speck[k] = Math.max(speck[k], v);
      }
    }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let f = 0, a = 0.5, norm = 0;
      for (const o of octs) {
        f += a * val(o.g, o.p, x, y);
        norm += a;
        a *= 0.55;
      }
      f /= norm;
      const k = (y * size + x) * 4;
      data[k] = Math.round(Math.max(0, Math.min(1, (f - 0.5) * 1.8 + 0.5)) * 255);
      data[k + 1] = Math.round(speck[y * size + x] * 255);
      data[k + 2] = Math.round(r() * 255);
      data[k + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}
