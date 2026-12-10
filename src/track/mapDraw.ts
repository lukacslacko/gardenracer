// Canvas-2D drawing for the track editor map: garden board, obstacle icons, gates, route preview, car marker.
// All functions take a MapView (CSS-pixel transform); the caller sets the device-pixel-ratio transform.
import { WORLD } from '../core/config';
import { hash2 } from '../core/math';
import type { Gate } from '../core/types';
import { GARDEN_GATE, MAP_OBSTACLES, OBSTACLES, type Obstacle } from '../world/layout';
import type { GateOpening } from './trackGeom';

export interface MapView {
  /** CSS px per metre */
  scale: number;
  /** world point at the view centre */
  cx: number;
  cz: number;
  /** viewport size (CSS px) */
  w: number;
  h: number;
}

export const toSX = (v: MapView, x: number): number => (x - v.cx) * v.scale + v.w * 0.5;
export const toSY = (v: MapView, z: number): number => (z - v.cz) * v.scale + v.h * 0.5;
export const toWX = (v: MapView, px: number): number => (px - v.w * 0.5) / v.scale + v.cx;
export const toWZ = (v: MapView, py: number): number => (py - v.h * 0.5) / v.scale + v.cz;

type Ctx = CanvasRenderingContext2D;

export const COLORS = {
  gate: '#4fb0ec',
  gateDim: 'rgba(79,176,236,0.55)',
  next: '#ffd21a',
  error: '#ff5d4f',
  warn: '#ffb02e',
  select: '#ffffff',
  route: 'rgba(255,255,255,0.55)',
  ink: '#121614',
};

/** Sun direction for map shadows (towards the south-east, matching the hillshade light from the north-west). */
const SHX = 0.34;
const SHZ = 0.42;

// ---- board ---------------------------------------------------------------------------------------

export function drawBoard(ctx: Ctx, v: MapView, ground: CanvasImageSource): void {
  const x0 = toSX(v, WORLD.minX);
  const y0 = toSY(v, WORLD.minZ);
  const x1 = toSX(v, WORLD.maxX);
  const y1 = toSY(v, WORLD.maxZ);
  const pad = Math.max(4, 0.22 * v.scale);
  // drop shadow under the garden "board"
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#2b2219';
  ctx.fillRect(x0 - pad, y0 - pad, x1 - x0 + pad * 2, y1 - y0 + pad * 2);
  ctx.restore();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(ground, x0, y0, x1 - x0, y1 - y0);
  drawFence(ctx, v, pad);
}

function drawFence(ctx: Ctx, v: MapView, pad: number): void {
  const x0 = toSX(v, WORLD.minX);
  const y0 = toSY(v, WORLD.minZ);
  const x1 = toSX(v, WORLD.maxX);
  const y1 = toSY(v, WORLD.maxZ);
  const band = pad;
  // boards
  ctx.save();
  ctx.fillStyle = '#8a6a47';
  ctx.beginPath();
  ctx.rect(x0 - band, y0 - band, x1 - x0 + 2 * band, y1 - y0 + 2 * band);
  ctx.rect(x0, y0, x1 - x0, y1 - y0);
  ctx.fill('evenodd');
  // plank seams along the band
  ctx.strokeStyle = 'rgba(60,40,22,0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.rect(x0 - band * 0.5, y0 - band * 0.5, x1 - x0 + band, y1 - y0 + band);
  ctx.stroke();
  // inner shadow line where the fence meets the lawn
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = Math.max(1, band * 0.3);
  ctx.strokeRect(x0 + ctx.lineWidth * 0.5, y0 + ctx.lineWidth * 0.5, x1 - x0 - ctx.lineWidth, y1 - y0 - ctx.lineWidth);
  // posts every 2 m
  ctx.fillStyle = '#5b4229';
  const ps = band * 1.35;
  const post = (px: number, py: number) => ctx.fillRect(px - ps / 2, py - ps / 2, ps, ps);
  for (let x = WORLD.minX; x <= WORLD.maxX + 1e-6; x += 2) {
    post(toSX(v, x), y0 - band / 2);
    if (x < GARDEN_GATE.x0 - 0.01 || x > GARDEN_GATE.x1 + 0.01) post(toSX(v, x), y1 + band / 2);
  }
  for (let z = WORLD.minZ + 2; z < WORLD.maxZ - 1e-6; z += 2) {
    post(x0 - band / 2, toSY(v, z));
    post(x1 + band / 2, toSY(v, z));
  }
  // garden gate (south): lighter boards with a brace and two gate posts
  const gx0 = toSX(v, GARDEN_GATE.x0);
  const gx1 = toSX(v, GARDEN_GATE.x1);
  ctx.fillStyle = '#b08a5e';
  ctx.fillRect(gx0, y1, gx1 - gx0, band);
  ctx.strokeStyle = 'rgba(60,40,22,0.7)';
  ctx.lineWidth = Math.max(1, band * 0.18);
  ctx.beginPath();
  ctx.moveTo(gx0, y1 + band);
  ctx.lineTo(gx1, y1);
  ctx.stroke();
  ctx.fillStyle = '#4a3420';
  post(gx0, y1 + band / 2);
  post(gx1, y1 + band / 2);
  ctx.restore();
}

// ---- obstacles -----------------------------------------------------------------------------------

/** Lobed outline (foliage / bush seen from above). */
function blobPath(ctx: Ctx, cx: number, cy: number, r: number, lobes: number, depth: number, seed: number): void {
  ctx.beginPath();
  const n = lobes * 6;
  for (let k = 0; k <= n; k++) {
    const a = (k / n) * Math.PI * 2;
    const lobe = Math.abs(Math.sin((a * lobes) / 2 + seed));
    const jitter = (hash2(k % n, seed | 0, 9) - 0.5) * depth * 0.35;
    const rr = r * (1 - depth + depth * lobe + jitter);
    const px = cx + Math.cos(a) * rr;
    const py = cy + Math.sin(a) * rr;
    if (k === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function starPath(ctx: Ctx, cx: number, cy: number, r: number, points: number, inner: number, rot: number): void {
  ctx.beginPath();
  for (let k = 0; k < points * 2; k++) {
    const a = rot + (k / (points * 2)) * Math.PI * 2;
    const rr = k % 2 === 0 ? r : r * inner;
    const px = cx + Math.cos(a) * rr;
    const py = cy + Math.sin(a) * rr;
    if (k === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function rockPath(ctx: Ctx, cx: number, cy: number, r: number, seed: number): void {
  ctx.beginPath();
  const n = 9;
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2 + seed;
    const rr = r * (0.82 + 0.3 * hash2(k, seed * 31, 3));
    const px = cx + Math.cos(a) * rr;
    const py = cy + Math.sin(a) * rr;
    if (k === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function boxCorners(o: Obstacle, v: MapView, grow = 0): Array<[number, number]> {
  const r = o.rotY ?? 0;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const hx = (o.halfX ?? o.radius) + grow;
  const hz = (o.halfZ ?? o.radius) + grow;
  const pts: Array<[number, number]> = [];
  for (const [lx, lz] of [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]]) {
    // three.js rotation.y: world = (lx c + lz s, -lx s + lz c)
    pts.push([toSX(v, o.x + lx * c + lz * s), toSY(v, o.z - lx * s + lz * c)]);
  }
  return pts;
}

function polyPath(ctx: Ctx, pts: Array<[number, number]>): void {
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
}

/** Static obstacle layer: shadows, bushes, rocks, shed, lamps, canopies and trunks. */
export function drawObstacles(ctx: Ctx, v: MapView): void {
  const S = v.scale;
  // shadows first
  ctx.save();
  ctx.fillStyle = 'rgba(10,20,8,0.16)';
  for (const o of MAP_OBSTACLES) {
    const cx = toSX(v, o.x);
    const cy = toSY(v, o.z);
    if (o.kind === 'tree') {
      const r = (o.canopyRadius ?? 1.5) * S;
      const off = Math.min(o.height * 0.22, 1.4) * S;
      ctx.beginPath();
      ctx.ellipse(cx + SHX * off * 1.6, cy + SHZ * off * 1.6, r * 0.95, r * 0.85, 0.6, 0, Math.PI * 2);
      ctx.fill();
    } else if (o.kind === 'bush' || o.kind === 'rock') {
      const r = o.radius * S;
      ctx.beginPath();
      ctx.ellipse(cx + SHX * r * 0.6, cy + SHZ * r * 0.6, r, r * 0.9, 0.6, 0, Math.PI * 2);
      ctx.fill();
    } else if (o.kind === 'shed') {
      const off = 0.9 * S;
      ctx.save();
      ctx.translate(SHX * off, SHZ * off);
      polyPath(ctx, boxCorners(o, v, 0.05));
      ctx.fill();
      ctx.restore();
    } else if (o.kind === 'lamp') {
      ctx.beginPath();
      ctx.ellipse(cx + SHX * 0.8 * S, cy + SHZ * 0.8 * S, Math.max(1.5, 0.05 * S), 0.8 * S * 0.5, Math.atan2(SHZ, SHX) + Math.PI / 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();

  for (const o of MAP_OBSTACLES) {
    const cx = toSX(v, o.x);
    const cy = toSY(v, o.z);
    const r = o.radius * S;
    if (o.kind === 'cone') {
      drawConeTop(ctx, cx, cy, S, o.rotY ?? 0);
    } else if (o.kind === 'bush') {
      const g = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.1, cx, cy, r * 1.05);
      g.addColorStop(0, '#6f9a49');
      g.addColorStop(0.6, '#3f6b2c');
      g.addColorStop(1, '#2a4a1f');
      blobPath(ctx, cx, cy, r, 7 + (o.variant % 3), 0.22, o.variant);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.strokeStyle = 'rgba(18,36,12,0.75)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      // a few flowers / leaf highlights
      ctx.fillStyle = 'rgba(190,220,140,0.45)';
      for (let k = 0; k < 6; k++) {
        const a = hash2(k, o.variant, 21) * Math.PI * 2;
        const d = hash2(k, o.variant, 22) * r * 0.7;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, Math.max(0.8, r * 0.07), 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (o.kind === 'rock') {
      const g = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      g.addColorStop(0, '#c4c2b8');
      g.addColorStop(1, '#6d6b63');
      rockPath(ctx, cx, cy, r, o.variant * 1.7);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.strokeStyle = 'rgba(40,38,34,0.8)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    } else if (o.kind === 'shed') {
      const pts = boxCorners(o, v);
      // roof halves split along the long axis
      const long = (o.halfX ?? 1) >= (o.halfZ ?? 1);
      const [p0, p1, p2, p3] = pts;
      const mid = (a: [number, number], b: [number, number]): [number, number] => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const m01 = mid(p0, p1);
      const m23 = mid(p2, p3);
      const m12 = mid(p1, p2);
      const m30 = mid(p3, p0);
      ctx.fillStyle = '#7d5537';
      polyPath(ctx, long ? [p0, p1, m12, m30] : [p0, m01, m23, p3]);
      ctx.fill();
      ctx.fillStyle = '#5f3f28';
      polyPath(ctx, long ? [m30, m12, p2, p3] : [m01, p1, p2, m23]);
      ctx.fill();
      // shingles
      ctx.strokeStyle = 'rgba(30,18,8,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      const rows = 7;
      for (let k = 1; k < rows * 2; k++) {
        if (k === rows) continue;
        const t = k / (rows * 2);
        const a = long ? lerp2(p0, p3, t) : lerp2(p0, p1, t);
        const b = long ? lerp2(p1, p2, t) : lerp2(p3, p2, t);
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
      ctx.strokeStyle = '#2e1e10';
      ctx.lineWidth = 2;
      polyPath(ctx, pts);
      ctx.stroke();
      ctx.beginPath();
      const ra = long ? m30 : m01;
      const rb = long ? m12 : m23;
      ctx.moveTo(ra[0], ra[1]);
      ctx.lineTo(rb[0], rb[1]);
      ctx.strokeStyle = 'rgba(255,230,200,0.35)';
      ctx.stroke();
    } else if (o.kind === 'lamp') {
      const gr = 1.1 * S;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, gr);
      g.addColorStop(0, 'rgba(255,214,130,0.42)');
      g.addColorStop(0.4, 'rgba(255,200,110,0.14)');
      g.addColorStop(1, 'rgba(255,190,100,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, gr, 0, Math.PI * 2);
      ctx.fill();
      const hr = Math.max(4.5, 0.13 * S);
      ctx.fillStyle = '#26282a';
      ctx.beginPath();
      ctx.arc(cx, cy, hr, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#ffd98a';
      ctx.beginPath();
      ctx.arc(cx, cy, hr * 0.45, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // canopies (translucent: the ground underneath stays readable)
  for (const o of OBSTACLES) {
    if (o.kind !== 'tree') continue;
    const cx = toSX(v, o.x);
    const cy = toSY(v, o.z);
    const R = (o.canopyRadius ?? 1.5) * S;
    ctx.save();
    if (o.id === 'spruce') {
      starPath(ctx, cx, cy, R, 16, 0.72, o.variant);
      const g = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.3, R * 0.05, cx, cy, R);
      g.addColorStop(0, 'rgba(70,110,72,0.62)');
      g.addColorStop(1, 'rgba(24,52,34,0.62)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.strokeStyle = 'rgba(12,30,18,0.6)';
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      const light = o.id === 'birch' ? 'rgba(150,180,90,0.5)' : o.id === 'apple' ? 'rgba(110,150,70,0.5)' : 'rgba(96,130,62,0.5)';
      const dark = o.id === 'birch' ? 'rgba(70,100,40,0.5)' : 'rgba(34,62,26,0.52)';
      const g = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.35, R * 0.1, cx, cy, R);
      g.addColorStop(0, light);
      g.addColorStop(1, dark);
      blobPath(ctx, cx, cy, R, 9 + (o.variant % 4), 0.14, o.variant * 2.3);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.strokeStyle = 'rgba(16,34,12,0.55)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      // inner clumps
      ctx.strokeStyle = 'rgba(16,34,12,0.18)';
      for (let k = 0; k < 5; k++) {
        const a = hash2(k, o.variant, 41) * Math.PI * 2;
        const d = (0.25 + 0.35 * hash2(k, o.variant, 42)) * R;
        blobPath(ctx, cx + Math.cos(a) * d, cy + Math.sin(a) * d, R * 0.32, 6, 0.2, k + o.variant);
        ctx.stroke();
      }
      if (o.id === 'apple') {
        ctx.fillStyle = 'rgba(214,52,40,0.85)';
        for (let k = 0; k < 9; k++) {
          const a = hash2(k, 3, 51) * Math.PI * 2;
          const d = Math.sqrt(hash2(k, 3, 52)) * R * 0.85;
          ctx.beginPath();
          ctx.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, Math.max(1.2, 0.05 * S), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();
  }
  // trunks on top so anchors stay visible
  for (const o of OBSTACLES) {
    if (o.kind !== 'tree') continue;
    const cx = toSX(v, o.x);
    const cy = toSY(v, o.z);
    const r = Math.max(3.5, o.radius * S);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = o.id === 'birch' ? '#e9e4d8' : '#6a4a2c';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = o.id === 'birch' ? '#2b2b2b' : '#2c1c0e';
    ctx.stroke();
    if (r > 6) {
      // growth rings
      ctx.strokeStyle = 'rgba(40,24,10,0.4)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.55, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function lerp2(a: [number, number], b: [number, number], t: number): [number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** A traffic cone seen from above (at its home spot): square dark base, orange body, white collar. */
export function drawConeTop(ctx: Ctx, cx: number, cy: number, S: number, rot: number): void {
  const b = Math.max(4.5, 0.085 * S);
  const r = Math.max(3.6, 0.066 * S);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  ctx.fillStyle = '#1f1f1e';
  ctx.fillRect(-b, -b, b * 2, b * 2);
  ctx.restore();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#f05a14';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.58, 0, Math.PI * 2);
  ctx.strokeStyle = '#f4f1e8';
  ctx.lineWidth = Math.max(1, r * 0.22);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, Math.max(0.8, r * 0.16), 0, Math.PI * 2);
  ctx.fillStyle = '#ff8a4a';
  ctx.fill();
}

/** Ring around an obstacle body (hover / snap / anchor highlight). */
export function drawObstacleRing(ctx: Ctx, v: MapView, o: Obstacle, color: string, width = 2, grow = 0.1): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  if (o.shape === 'box') {
    polyPath(ctx, boxCorners(o, v, grow));
  } else {
    ctx.beginPath();
    const r = Math.max(o.radius * v.scale + grow * v.scale, o.kind === 'lamp' ? 8 : 6);
    ctx.arc(toSX(v, o.x), toSY(v, o.z), r, 0, Math.PI * 2);
  }
  ctx.stroke();
  ctx.restore();
}

// ---- gates ---------------------------------------------------------------------------------------

export interface GateStyle {
  index: number;
  selected: boolean;
  hovered: boolean;
  level: 'ok' | 'warn' | 'error';
  /** live: next gate to pass in the running lap */
  next: boolean;
  time: number;
}

/** Draw one gate: thin anchor-to-anchor line, thick passage, checkered start/finish, arrow and number badge. */
export function drawGate(ctx: Ctx, v: MapView, g: Gate, op: GateOpening, st: GateStyle): void {
  const ax = toSX(v, g.a.x);
  const ay = toSY(v, g.a.z);
  const bx = toSX(v, g.b.x);
  const by = toSY(v, g.b.z);
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const p0x = ax + dx * op.t0;
  const p0y = ay + dy * op.t0;
  const p1x = ax + dx * op.t1;
  const p1y = ay + dy * op.t1;
  const sf = st.index === 0;
  const col = st.level === 'error' ? COLORS.error : st.next ? COLORS.next : COLORS.gate;
  const w = Math.max(4, Math.min(8, 0.09 * v.scale));
  ctx.save();
  ctx.lineCap = 'round';
  // anchor-to-anchor guide
  ctx.setLineDash([3, 4]);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = st.selected ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.45)';
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.setLineDash([]);
  // glow for selected / hovered / next
  if (st.selected || st.hovered || st.next) {
    const pulse = st.next && !st.selected ? 0.5 + 0.5 * Math.sin(st.time * 5) : 1;
    ctx.strokeStyle = st.selected ? 'rgba(255,255,255,0.42)' : st.next ? `rgba(255,214,60,${0.25 + 0.35 * pulse})` : 'rgba(255,255,255,0.3)';
    ctx.lineWidth = w + 10;
    ctx.beginPath();
    ctx.moveTo(p0x, p0y);
    ctx.lineTo(p1x, p1y);
    ctx.stroke();
  }
  // passage: dark casing + colour
  ctx.strokeStyle = 'rgba(10,12,10,0.85)';
  ctx.lineWidth = w + 3;
  ctx.beginPath();
  ctx.moveTo(p0x, p0y);
  ctx.lineTo(p1x, p1y);
  ctx.stroke();
  if (sf) {
    ctx.lineCap = 'butt';
    ctx.strokeStyle = '#f4f4f0';
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(p0x, p0y);
    ctx.lineTo(p1x, p1y);
    ctx.stroke();
    // two rows of checks
    const sq = Math.max(3, w / 2);
    const nx = -uy;
    const ny = ux;
    ctx.fillStyle = '#111';
    const plen = Math.hypot(p1x - p0x, p1y - p0y);
    const n = Math.floor(plen / sq);
    for (let k = 0; k < n; k++) {
      for (let row = 0; row < 2; row++) {
        if ((k + row) % 2) continue;
        const cxk = p0x + ux * (k * sq);
        const cyk = p0y + uy * (k * sq);
        const off = row === 0 ? -sq : 0;
        ctx.beginPath();
        ctx.moveTo(cxk + nx * off, cyk + ny * off);
        ctx.lineTo(cxk + ux * sq + nx * off, cyk + uy * sq + ny * off);
        ctx.lineTo(cxk + ux * sq + nx * (off + sq), cyk + uy * sq + ny * (off + sq));
        ctx.lineTo(cxk + nx * (off + sq), cyk + ny * (off + sq));
        ctx.closePath();
        ctx.fill();
      }
    }
  } else {
    ctx.strokeStyle = st.selected ? '#ffffff' : col;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(p0x, p0y);
    ctx.lineTo(p1x, p1y);
    ctx.stroke();
  }
  // direction arrow at the passage centre
  const mx = (p0x + p1x) / 2;
  const my = (p0y + p1y) / 2;
  // cross2 > 0 side in screen space: n = (-uy, ux) (same handedness since both axes keep orientation)
  const nX = -uy;
  const nY = ux;
  const al = Math.max(14, Math.min(30, 0.5 * v.scale));
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (g.dir !== 0) {
    const s = g.dir;
    const tipX = mx + nX * s * al;
    const tipY = my + nY * s * al;
    arrow(ctx, mx - nX * s * al * 0.35, my - nY * s * al * 0.35, tipX, tipY, st.selected ? '#ffffff' : sf ? '#f4f4f0' : col);
  } else {
    const c = 'rgba(255,255,255,0.75)';
    arrow(ctx, mx, my, mx + nX * al * 0.75, my + nY * al * 0.75, c);
    arrow(ctx, mx, my, mx - nX * al * 0.75, my - nY * al * 0.75, c);
  }
  // number badge, offset to the entry side so it never covers the arrow
  const bs = g.dir === 0 ? 1 : -g.dir;
  const bxp = mx + nX * bs * (al * 0.55 + 6);
  const byp = my + nY * bs * (al * 0.55 + 6);
  badge(ctx, bxp, byp, sf ? 'S/F' : String(st.index), st.selected ? COLORS.select : st.level === 'error' ? COLORS.error : st.level === 'warn' ? COLORS.warn : sf ? '#f4f4f0' : col);
  // endpoints
  for (const [px, py, anchored] of [[ax, ay, !!g.a.anchor], [bx, by, !!g.b.anchor]] as Array<[number, number, boolean]>) {
    ctx.beginPath();
    ctx.arc(px, py, st.selected ? 6 : 4, 0, Math.PI * 2);
    ctx.fillStyle = anchored ? (st.selected ? COLORS.select : 'rgba(255,255,255,0.9)') : '#ffffff';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(10,12,10,0.9)';
    ctx.stroke();
    if (!anchored) {
      ctx.beginPath();
      ctx.arc(px, py, 1.8, 0, Math.PI * 2);
      ctx.fillStyle = '#111';
      ctx.fill();
    }
  }
  ctx.restore();
}

function arrow(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, color: string): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const l = Math.hypot(dx, dy) || 1;
  const ux = dx / l;
  const uy = dy / l;
  const hw = Math.max(4, l * 0.32);
  ctx.strokeStyle = 'rgba(10,12,10,0.85)';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1 - ux * hw * 0.6, y1 - uy * hw * 0.6);
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x1 - ux * hw - uy * hw * 0.6, y1 - uy * hw + ux * hw * 0.6);
  ctx.lineTo(x1 - ux * hw + uy * hw * 0.6, y1 - uy * hw - ux * hw * 0.6);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(10,12,10,0.85)';
  ctx.stroke();
}

export function badge(ctx: Ctx, x: number, y: number, text: string, color: string): void {
  ctx.save();
  ctx.font = '700 11px ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Roboto, sans-serif';
  const tw = ctx.measureText(text).width;
  const r = 9;
  const w = Math.max(r * 2, tw + 10);
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - r, w, r * 2, r);
  ctx.fillStyle = 'rgba(14,17,15,0.92)';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}

// ---- route preview -----------------------------------------------------------------------------------

/** Closed Catmull-Rom through points; writes interleaved x,z into out and returns the sample count. */
export function routeSpline(px: number[], pz: number[], per: number, out: number[]): number {
  out.length = 0;
  const n = px.length;
  if (n < 2) return 0;
  for (let i = 0; i < n; i++) {
    const i0 = (i - 1 + n) % n;
    const i2 = (i + 1) % n;
    const i3 = (i + 2) % n;
    for (let s = 0; s < per; s++) {
      const t = s / per;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push(f(px[i0], px[i], px[i2], px[i3]), f(pz[i0], pz[i], pz[i2], pz[i3]));
    }
  }
  return out.length / 2;
}

export function drawRoute(ctx: Ctx, v: MapView, pts: number[], time: number): void {
  const n = pts.length / 2;
  if (n < 2) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  for (let i = 0; i <= n; i++) {
    const k = (i % n) * 2;
    const x = toSX(v, pts[k]);
    const y = toSY(v, pts[k + 1]);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = 'rgba(0,0,0,0.25)';
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.setLineDash([2, 9]);
  ctx.lineDashOffset = -time * 14;
  ctx.strokeStyle = COLORS.route;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.setLineDash([]);
  // direction chevrons every ~2.5 m
  let acc = 0;
  const step = 2.5;
  ctx.strokeStyle = 'rgba(255,255,255,0.7)';
  ctx.lineWidth = 2;
  for (let i = 0; i < n; i++) {
    const a = i * 2;
    const b = ((i + 1) % n) * 2;
    const seg = Math.hypot(pts[b] - pts[a], pts[b + 1] - pts[a + 1]);
    acc += seg;
    if (acc < step) continue;
    acc = 0;
    const x = toSX(v, pts[b]);
    const y = toSY(v, pts[b + 1]);
    const ux = (pts[b] - pts[a]) / (seg || 1);
    const uz = (pts[b + 1] - pts[a + 1]) / (seg || 1);
    const s = 5;
    ctx.beginPath();
    ctx.moveTo(x - ux * s - uz * s, y - uz * s + ux * s);
    ctx.lineTo(x, y);
    ctx.lineTo(x - ux * s + uz * s, y - uz * s - ux * s);
    ctx.stroke();
  }
  ctx.restore();
}

// ---- car -----------------------------------------------------------------------------------------

export function drawCar(ctx: Ctx, v: MapView, x: number, z: number, yaw: number, time: number): void {
  const cx = toSX(v, x);
  const cy = toSY(v, z);
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const ang = Math.atan2(fz, fx);
  const L = Math.max(18, 0.58 * v.scale);
  const W = Math.max(12, 0.42 * v.scale);
  ctx.save();
  // locator pulse
  const p = (time * 0.8) % 1;
  ctx.beginPath();
  ctx.arc(cx, cy, L * (0.7 + 1.3 * p), 0, Math.PI * 2);
  ctx.strokeStyle = `rgba(255,255,255,${0.55 * (1 - p)})`;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.translate(cx, cy);
  ctx.rotate(ang);
  // shadow
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.beginPath();
  ctx.roundRect(-L / 2 + 2, -W / 2 + 3, L, W, W * 0.3);
  ctx.fill();
  // tyres
  ctx.fillStyle = '#111';
  const tw = L * 0.22;
  const th = W * 0.24;
  for (const sxn of [-1, 1]) for (const syn of [-1, 1]) ctx.fillRect(sxn * L * 0.31 - tw / 2, syn * (W / 2 - th / 2) - th / 2, tw, th);
  // body (nose towards +x after rotation)
  ctx.beginPath();
  ctx.moveTo(L / 2, 0);
  ctx.lineTo(L * 0.28, -W * 0.36);
  ctx.lineTo(-L * 0.46, -W * 0.34);
  ctx.lineTo(-L * 0.46, W * 0.34);
  ctx.lineTo(L * 0.28, W * 0.36);
  ctx.closePath();
  ctx.fillStyle = '#e23b2e';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  // canopy / wing
  ctx.fillStyle = 'rgba(20,20,24,0.85)';
  ctx.beginPath();
  ctx.ellipse(-L * 0.02, 0, L * 0.16, W * 0.18, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillRect(-L * 0.5, -W * 0.42, L * 0.08, W * 0.84);
  ctx.restore();
}
