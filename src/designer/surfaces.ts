// Procedural surface textures for the garden designer map (canvas 2D only): seamless lawn / dirt / gravel tiles used
// as world-space patterns (with a mip chain, since canvas patterns are not mipmapped and shimmer when minified), a
// low-resolution relief + colour-variation overlay (breaks up tiling, shows bumpiness), and small thumbnails.
import { PAINT_CELL, SOFT_MAX, SOFT_NORMAL, type ConeDef, type PuddleDef } from '../world/gardenDef';
import type { SceneryDef } from '../world/scenery';
import { drawScenery } from './sceneryDraw';
import type { Grid } from './paintOps';

/** Flat colours (thumbnails, legend swatches, brush previews). */
export const SURFACE_RGB: ReadonlyArray<readonly [number, number, number]> = [
  [86, 138, 56], // lawn
  [128, 96, 66], // dirt
  [178, 170, 154], // gravel
];
export const WATER_RGB = [66, 96, 112] as const;
export const SURFACE_CSS = SURFACE_RGB.map(([r, g, b]) => `rgb(${r},${g},${b})`);
export const SURFACE_NAMES = ['Lawn', 'Dirt', 'Gravel'] as const;

// ---- noise -----------------------------------------------------------------------------------------

function hash3(x: number, y: number, s: number): number {
  let h = (x * 374761393 + y * 668265263 + s * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Value noise on a lattice that wraps every `cells` cells (tileable). (u, v) in lattice units. */
function wrapNoise(u: number, v: number, cells: number, seed: number): number {
  const iu = Math.floor(u);
  const iv = Math.floor(v);
  const fu = smooth(u - iu);
  const fv = smooth(v - iv);
  const m = (a: number) => ((a % cells) + cells) % cells;
  const a = hash3(m(iu), m(iv), seed);
  const b = hash3(m(iu + 1), m(iv), seed);
  const c = hash3(m(iu), m(iv + 1), seed);
  const d = hash3(m(iu + 1), m(iv + 1), seed);
  return a + (b - a) * fu + (c - a) * fv + (a - b - c + d) * fu * fv;
}

/** Tileable fbm in [-1, 1] for tile pixel (px, py) of a P-pixel tile. */
function tileFbm(px: number, py: number, P: number, baseCells: number, octaves: number, seed: number): number {
  let s = 0;
  let amp = 0.5;
  let norm = 0;
  let cells = baseCells;
  for (let o = 0; o < octaves; o++) {
    s += amp * (wrapNoise((px / P) * cells, (py / P) * cells, cells, seed + o * 17) * 2 - 1);
    norm += amp;
    amp *= 0.5;
    cells *= 2;
  }
  return s / norm;
}

/** Plain (non-tiling) value noise fbm in [-1, 1] at world coordinates. */
function fbm(x: number, z: number, octaves: number, seed: number): number {
  let s = 0;
  let amp = 0.5;
  let norm = 0;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    s += amp * (wrapNoise(x * f + 1000, z * f + 1000, 1 << 20, seed + o * 31) * 2 - 1);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return s / norm;
}

// ---- tiles -----------------------------------------------------------------------------------------

export interface SurfaceTile {
  /** mip chain: levels[0] full resolution, each next level half the size (same metres) */
  levels: HTMLCanvasElement[];
  /** metres covered by the tile (square) */
  metres: number;
}

function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

const clamp255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
const TILE_PX = 512;

/** Mown lawn: 0.9 m light / dark stripes along x (matching the game's mowing pattern), patchy tone, blade grain. */
function lawnTile(): SurfaceTile {
  const P = TILE_PX;
  const T = 3.6;
  const ppm = P / T;
  const c = newCanvas(P, P);
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(P, P);
  const d = img.data;
  for (let y = 0; y < P; y++) {
    for (let x = 0; x < P; x++) {
      const xm = (x / P) * T;
      const n = tileFbm(x, y, P, 4, 4, 11);
      const st = Math.max(-1, Math.min(1, Math.sin((xm * Math.PI) / 0.9 + n * 0.25) * 3));
      const grain = hash3(x, y, 3) * 2 - 1;
      const blade = hash3(x >> 1, y >> 2, 5) * 2 - 1;
      const k = (y * P + x) * 4;
      d[k] = clamp255(80 + 12 * n + 8 * st + 6 * grain + 5 * blade);
      d[k + 1] = clamp255(130 + 18 * n + 12 * st + 8 * grain + 7 * blade);
      d[k + 2] = clamp255(50 + 6 * n + 4 * st + 3 * grain);
      d[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // blades: short strokes leaning roughly one way (visible when zoomed in, average out further away)
  ctx.lineCap = 'round';
  ctx.lineWidth = Math.max(0.8, 0.005 * ppm);
  for (const light of [true, false]) {
    ctx.beginPath();
    for (let s = light ? 0 : 1; s < 16000; s += 2) {
      const x = hash3(s, 21, 13) * P;
      const y = hash3(s, 22, 13) * P;
      const len = (0.012 + hash3(s, 23, 13) * 0.022) * ppm;
      const a = -Math.PI / 2 + (hash3(s, 24, 13) - 0.5) * 1.3;
      const dx = Math.cos(a) * len;
      const dy = Math.sin(a) * len;
      for (const ox of [0, -P, P]) {
        if (Math.min(x, x + dx) + ox > P || Math.max(x, x + dx) + ox < 0) continue;
        for (const oy of [0, -P, P]) {
          if (Math.min(y, y + dy) + oy > P || Math.max(y, y + dy) + oy < 0) continue;
          ctx.moveTo(x + ox, y + oy);
          ctx.lineTo(x + ox + dx, y + oy + dy);
        }
      }
    }
    ctx.strokeStyle = light ? 'rgba(160,205,105,0.2)' : 'rgba(28,66,18,0.24)';
    ctx.stroke();
  }
  // clover patches and the odd daisy
  for (let s = 0; s < 70; s++) {
    const x = hash3(s, 1, 77) * P;
    const y = hash3(s, 2, 77) * P;
    const daisy = hash3(s, 3, 77) > 0.75;
    ctx.fillStyle = daisy ? 'rgba(244,244,230,0.6)' : 'rgba(58,108,40,0.45)';
    wrapDot(ctx, x, y, (daisy ? 0.006 : 0.014) * ppm, P);
  }
  return { levels: mips(c), metres: T };
}

/** Bare soil: warm brown, clumpy tone, fine grain, pebbles and darker clods. */
function dirtTile(): SurfaceTile {
  const P = TILE_PX;
  const T = 4;
  const ppm = P / T;
  const c = newCanvas(P, P);
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(P, P);
  const d = img.data;
  for (let y = 0; y < P; y++) {
    for (let x = 0; x < P; x++) {
      const n = tileFbm(x, y, P, 6, 6, 21);
      const g = hash3(x, y, 8) * 2 - 1;
      const k = (y * P + x) * 4;
      d[k] = clamp255(124 + 16 * n + 8 * g);
      d[k + 1] = clamp255(95 + 12 * n + 6 * g);
      d[k + 2] = clamp255(67 + 8 * n + 4 * g);
      d[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  for (let s = 0; s < 900; s++) {
    const x = hash3(s, 1, 99) * P;
    const y = hash3(s, 2, 99) * P;
    const r = (0.003 + hash3(s, 3, 99) * 0.008) * ppm;
    const dark = hash3(s, 4, 99) < 0.4;
    const l = Math.round(hash3(s, 5, 99) * 26);
    ctx.fillStyle = dark ? 'rgba(72,52,36,0.5)' : `rgba(${148 + l},${126 + l},${102 + l},0.85)`;
    wrapDot(ctx, x, y, r, P);
  }
  return { levels: mips(c), metres: T };
}

/** Gravel: dense rounded stones in grey-beige tones over darker gaps. */
function gravelTile(): SurfaceTile {
  const P = TILE_PX;
  const T = 2;
  const ppm = P / T;
  const c = newCanvas(P, P);
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = 'rgb(122,115,104)';
  ctx.fillRect(0, 0, P, P);
  const N = 9000;
  for (let s = 0; s < N; s++) {
    const x = hash3(s, 11, 7) * P;
    const y = hash3(s, 12, 7) * P;
    const r = (0.005 + hash3(s, 13, 7) * 0.009) * ppm;
    const l = 150 + Math.round(hash3(s, 14, 7) * 46);
    const warm = Math.round((hash3(s, 15, 7) - 0.35) * 16);
    ctx.fillStyle = `rgb(${l + warm},${l - 5},${l - 15 - warm})`;
    wrapDot(ctx, x, y, r, P);
  }
  // soft top-left highlights on a subset (reads as round stones when zoomed in)
  for (let s = N - 3000; s < N; s++) {
    const x = hash3(s, 11, 7) * P;
    const y = hash3(s, 12, 7) * P;
    const r = (0.005 + hash3(s, 13, 7) * 0.009) * ppm;
    ctx.fillStyle = 'rgba(255,252,240,0.16)';
    wrapDot(ctx, x - r * 0.3, y - r * 0.3, r * 0.45, P);
  }
  return { levels: mips(c), metres: T };
}

/** Halve repeatedly with high-quality resampling. */
function mips(c: HTMLCanvasElement): HTMLCanvasElement[] {
  const out = [c];
  let cur = c;
  while (cur.width > 16) {
    const n = newCanvas(cur.width >> 1, cur.height >> 1);
    const x = n.getContext('2d')!;
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.drawImage(cur, 0, 0, n.width, n.height);
    out.push(n);
    cur = n;
  }
  return out;
}

/** The mip level to use when the tile is drawn at `devicePxPerMetre` (never minified by more than 2x). */
export function tileLevel(t: SurfaceTile, devicePxPerMetre: number): number {
  let l = 0;
  while (l + 1 < t.levels.length && t.levels[l + 1].width / t.metres >= devicePxPerMetre) l++;
  return l;
}

function wrapDot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, P: number): void {
  for (const ox of [0, -P, P]) {
    if (x + ox + r < 0 || x + ox - r > P) continue;
    for (const oy of [0, -P, P]) {
      if (y + oy + r < 0 || y + oy - r > P) continue;
      ctx.beginPath();
      ctx.arc(x + ox, y + oy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

let tiles: SurfaceTile[] | null = null;

/** Lawn, dirt, gravel tiles (built once, lazily). */
export function surfaceTiles(): SurfaceTile[] {
  if (!tiles) tiles = [lawnTile(), dirtTile(), gravelTile()];
  return tiles;
}

// ---- relief / variation overlay --------------------------------------------------------------------

/**
 * Grey overlay (128 = neutral) for 'soft-light' compositing over the surfaces: large-scale tone variation (breaks
 * the pattern repetition) plus a hillshade of gentle undulation proportional to `bumpiness` (an impression of the
 * ground relief the game generates, not its exact shape). World-anchored, so it stays put when the garden resizes.
 */
export function makeRelief(width: number, depth: number, bumpiness: number, out?: HTMLCanvasElement): HTMLCanvasElement {
  const ppm = 4;
  const w = Math.max(2, Math.ceil(width * ppm));
  const h = Math.max(2, Math.ceil(depth * ppm));
  const c = out ?? newCanvas(w, h);
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const hgt = new Float32Array((w + 2) * (h + 2));
  const W2 = w + 2;
  for (let j = 0; j < h + 2; j++) {
    const z = -depth / 2 + (j - 0.5) / ppm;
    for (let i = 0; i < W2; i++) {
      const x = -width / 2 + (i - 0.5) / ppm;
      hgt[j * W2 + i] = 0.7 * fbm(x / 6.5, z / 6.5, 3, 5) + 0.3 * fbm(x / 2.2, z / 2.2, 2, 9);
    }
  }
  const amp = 1.6 * bumpiness;
  for (let j = 0; j < h; j++) {
    const z = -depth / 2 + (j + 0.5) / ppm;
    for (let i = 0; i < w; i++) {
      const x = -width / 2 + (i + 0.5) / ppm;
      const k = (j + 1) * W2 + (i + 1);
      // light from the north-west (top-left of the map), like the track planner's hillshade
      const sx = (hgt[k + 1] - hgt[k - 1]) * ppm * 0.5;
      const sz = (hgt[k + W2] - hgt[k - W2]) * ppm * 0.5;
      const shade = (-sx - sz) * amp * 26;
      const tone = fbm(x * 0.35, z * 0.35, 3, 41) * 22 + fbm(x * 1.3, z * 1.3, 2, 43) * 8;
      const g = clamp255(128 + tone + shade);
      const o = (j * w + i) * 4;
      d[o] = d[o + 1] = d[o + 2] = g;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// ---- thumbnails ------------------------------------------------------------------------------------

/**
 * Flat-colour picture of a garden (paint with a hint of softness and painted height, puddles, cones) fitted into
 * tw x th pixels (aspect kept, centred).
 */
export function renderThumb(
  g: Grid, puddles: PuddleDef[], tw: number, th: number, canvas?: HTMLCanvasElement, cones: readonly ConeDef[] = [], scenery: SceneryDef[] = [],
): HTMLCanvasElement {
  const c = canvas ?? newCanvas(tw, th);
  if (c.width !== tw || c.height !== th) {
    c.width = tw;
    c.height = th;
  }
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, tw, th);
  const s = Math.min(tw / g.width, th / g.depth);
  const pw = Math.max(1, Math.round(g.width * s));
  const ph = Math.max(1, Math.round(g.depth * s));
  const ox = Math.floor((tw - pw) / 2);
  const oy = Math.floor((th - ph) / 2);
  const img = ctx.createImageData(pw, ph);
  const d = img.data;
  const cellsPerPx = 1 / (s * PAINT_CELL);
  // mowing stripes only when they are wide enough not to alias
  const stripes = s >= 5;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      // 2 x 2 supersampling
      let r = 0;
      let gg = 0;
      let b = 0;
      for (let sy = 0; sy < 2; sy++) {
        for (let sx = 0; sx < 2; sx++) {
          const i = Math.min(g.w - 1, Math.floor((x + 0.25 + sx * 0.5) * cellsPerPx));
          const j = Math.min(g.h - 1, Math.floor((y + 0.25 + sy * 0.5) * cellsPerPx));
          const c = j * g.w + i;
          const k = g.data[c];
          const col = SURFACE_RGB[k] ?? SURFACE_RGB[0];
          let lift = 0;
          if (stripes && k === 0) lift = Math.sin(((x + 0.25 + sx * 0.5) / s - g.width / 2) * (Math.PI / 0.9)) > 0 ? 7 : -5;
          // soft ground a little darker, raised ground lighter, hollows darker
          const tone = 1 - ((g.soft[c] - SOFT_NORMAL) / SOFT_MAX) * 0.35 + g.height[c] / 1500;
          r += (col[0] + lift * 0.5) * tone;
          gg += (col[1] + lift) * tone;
          b += (col[2] + lift * 0.3) * tone;
        }
      }
      const o = (y * pw + x) * 4;
      d[o] = r / 4;
      d[o + 1] = gg / 4;
      d[o + 2] = b / 4;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, ox, oy);
  ctx.fillStyle = `rgb(${WATER_RGB.join(',')})`;
  for (const p of puddles) {
    ctx.beginPath();
    ctx.ellipse(ox + (p.x + g.width / 2) * s, oy + (p.z + g.depth / 2) * s, Math.max(1, p.rx * s * 0.85), Math.max(1, p.rz * s * 0.85), p.rot, 0, Math.PI * 2);
    ctx.fill();
  }
  if (scenery.length) {
    ctx.save();
    ctx.translate(ox + pw / 2, oy + ph / 2);
    ctx.scale(s, s);
    drawScenery(ctx, scenery);
    ctx.restore();
  }
  ctx.fillStyle = '#f05a14';
  const cr = Math.max(1, Math.min(2.5, 0.12 * s));
  for (const c of cones) {
    ctx.beginPath();
    ctx.arc(ox + (c.x + g.width / 2) * s, oy + (c.z + g.depth / 2) * s, cr, 0, Math.PI * 2);
    ctx.fill();
  }
  // fence line
  ctx.strokeStyle = 'rgba(138,106,71,0.95)';
  ctx.lineWidth = Math.max(1, Math.round(tw / 120));
  ctx.strokeRect(ox + ctx.lineWidth / 2, oy + ctx.lineWidth / 2, pw - ctx.lineWidth, ph - ctx.lineWidth);
  return c;
}
