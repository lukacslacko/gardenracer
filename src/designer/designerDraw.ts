// Canvas-2D drawing for the garden designer map (CSS-pixel coordinates; the caller sets the dpr transform):
// board shadow, fence, metre grid + rulers, scale legend with a to-scale car, puddles, lamps, cursors and handles.
import type { PuddleDef } from '../world/gardenDef';
import type { BoardView } from './PaintLayer';

type Ctx = CanvasRenderingContext2D;

export const toSX = (v: BoardView, x: number): number => (x - v.cx) * v.scale + v.w * 0.5;
export const toSY = (v: BoardView, z: number): number => (z - v.cz) * v.scale + v.h * 0.5;
export const toWX = (v: BoardView, px: number): number => (px - v.w * 0.5) / v.scale + v.cx;
export const toWZ = (v: BoardView, py: number): number => (py - v.h * 0.5) / v.scale + v.cz;

const FONT = 'ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Roboto, sans-serif';

/** Fence band width on screen (CSS px). */
export const fenceBand = (v: BoardView): number => Math.max(4, 0.22 * v.scale);

/** Drop shadow under the garden board (drawn before the surfaces). */
export function drawBoardShadow(ctx: Ctx, v: BoardView, width: number, depth: number): void {
  const x0 = toSX(v, -width / 2);
  const y0 = toSY(v, -depth / 2);
  const pad = fenceBand(v);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#2b2219';
  ctx.fillRect(x0 - pad, y0 - pad, width * v.scale + pad * 2, depth * v.scale + pad * 2);
  ctx.restore();
}

/** Wooden fence around the garden with posts every 2 m (same look as the track planner's map). */
export function drawFence(ctx: Ctx, v: BoardView, width: number, depth: number): void {
  const x0 = toSX(v, -width / 2);
  const y0 = toSY(v, -depth / 2);
  const x1 = toSX(v, width / 2);
  const y1 = toSY(v, depth / 2);
  const band = fenceBand(v);
  ctx.save();
  // soft inner shade along the boards
  const sh = Math.min(18, Math.max(4, 0.5 * v.scale));
  const edge = (gx0: number, gy0: number, gx1: number, gy1: number, rx: number, ry: number, rw: number, rh: number) => {
    const g = ctx.createLinearGradient(gx0, gy0, gx1, gy1);
    g.addColorStop(0, 'rgba(0,0,0,0.28)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(rx, ry, rw, rh);
  };
  edge(0, y0, 0, y0 + sh, x0, y0, x1 - x0, sh);
  edge(x0, 0, x0 + sh, 0, x0, y0, sh, y1 - y0);
  edge(x1, 0, x1 - sh, 0, x1 - sh, y0, sh, y1 - y0);
  edge(0, y1, 0, y1 - sh, x0, y1 - sh, x1 - x0, sh);
  // boards
  ctx.fillStyle = '#8a6a47';
  ctx.beginPath();
  ctx.rect(x0 - band, y0 - band, x1 - x0 + 2 * band, y1 - y0 + 2 * band);
  ctx.rect(x0, y0, x1 - x0, y1 - y0);
  ctx.fill('evenodd');
  ctx.strokeStyle = 'rgba(60,40,22,0.35)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x0 - band * 0.5, y0 - band * 0.5, x1 - x0 + band, y1 - y0 + band);
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = Math.max(1, band * 0.3);
  ctx.strokeRect(x0 + ctx.lineWidth * 0.5, y0 + ctx.lineWidth * 0.5, x1 - x0 - ctx.lineWidth, y1 - y0 - ctx.lineWidth);
  // posts every 2 m from the corners
  ctx.fillStyle = '#5b4229';
  const ps = band * 1.35;
  const post = (px: number, py: number) => ctx.fillRect(px - ps / 2, py - ps / 2, ps, ps);
  const nx = Math.max(1, Math.round(width / 2));
  const nz = Math.max(1, Math.round(depth / 2));
  for (let k = 0; k <= nx; k++) {
    const x = x0 + ((x1 - x0) * k) / nx;
    post(x, y0 - band / 2);
    post(x, y1 + band / 2);
  }
  for (let k = 1; k < nz; k++) {
    const y = y0 + ((y1 - y0) * k) / nz;
    post(x0 - band / 2, y);
    post(x1 + band / 2, y);
  }
  ctx.restore();
}

/** Metre grid inside the garden (measured from the north-west corner) and rulers along the top and left. */
export function drawGrid(ctx: Ctx, v: BoardView, width: number, depth: number, lines: boolean): void {
  const x0 = toSX(v, -width / 2);
  const y0 = toSY(v, -depth / 2);
  const x1 = toSX(v, width / 2);
  const y1 = toSY(v, depth / 2);
  const s = v.scale;
  const minor = s >= 9 ? 1 : s >= 4 ? 5 : 10;
  const label = s >= 34 ? 1 : s >= 16 ? 2 : s >= 7 ? 5 : 10;
  ctx.save();
  if (lines) {
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.clip();
    // faint 1 m lines (when there is room), stronger every 5 m (every 10 m far out)
    const major = minor === 10 ? 10 : 5;
    const passes: Array<[number, string]> = minor === 1 ? [[1, 'rgba(255,255,255,0.09)'], [major, 'rgba(255,255,255,0.2)']] : [[major, 'rgba(255,255,255,0.2)']];
    for (const [step, color] of passes) {
      ctx.beginPath();
      for (let m = step; m < width - 1e-6; m += step) {
        if (step === 1 && m % major === 0) continue;
        const x = Math.round(x0 + m * s) + 0.5;
        ctx.moveTo(x, y0);
        ctx.lineTo(x, y1);
      }
      for (let m = step; m < depth - 1e-6; m += step) {
        if (step === 1 && m % major === 0) continue;
        const y = Math.round(y0 + m * s) + 0.5;
        ctx.moveTo(x0, y);
        ctx.lineTo(x1, y);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();
    ctx.save();
  }
  // rulers outside the fence
  const band = fenceBand(v);
  ctx.font = `600 10px ${FONT}`;
  ctx.fillStyle = 'rgba(214,224,217,0.62)';
  ctx.strokeStyle = 'rgba(214,224,217,0.3)';
  ctx.lineWidth = 1;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  const ty = y0 - band - 5;
  for (let m = 0; m <= width + 1e-6; m += label) {
    const x = x0 + m * s;
    if (x < -20 || x > v.w + 20) continue;
    ctx.fillText(m === 0 ? '0' : `${m}`, x, ty);
  }
  if (Math.abs(width / label - Math.round(width / label)) > 1e-6) ctx.fillText(`${fmtNum(width)} m`, x1, ty);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const tx = x0 - band - 6;
  for (let m = label; m <= depth + 1e-6; m += label) {
    const y = y0 + m * s;
    if (y < -20 || y > v.h + 20) continue;
    ctx.fillText(`${m}`, tx, y);
  }
  ctx.restore();
}

const fmtNum = (n: number) => (Number.isInteger(n) ? `${n}` : n.toFixed(1));

/**
 * Scale bar plus a to-scale RC car (0.58 m) in the bottom-left corner of the map (the car is left out when zoomed in
 * so far that it would not fit the legend). Returns the legend's width (CSS px).
 */
export function drawLegend(ctx: Ctx, v: BoardView): number {
  const s = v.scale;
  const nice = [0.5, 1, 2, 5, 10, 20];
  let len = nice[nice.length - 1];
  for (const n of nice) {
    if (n * s >= 56) {
      len = n;
      break;
    }
  }
  const barW = len * s;
  const showCar = 0.58 * s <= 72;
  const carL = showCar ? Math.max(4, 0.58 * s) : 0;
  const carW = showCar ? Math.max(3, 0.42 * s) : 0;
  ctx.save();
  ctx.font = `600 11px ${FONT}`;
  const carLabel = 'RC car 0.58 m';
  const lw = showCar ? ctx.measureText(carLabel).width : 0;
  const boxW = showCar ? 14 + barW + 16 + carL + 8 + lw + 12 : 24 + barW;
  const boxH = Math.max(34, carW + 18);
  const bx = 12;
  const by = v.h - 12 - boxH;
  ctx.fillStyle = 'rgba(12,15,13,0.82)';
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(bx + 0.5, by + 0.5, boxW, boxH, 9);
  ctx.fill();
  ctx.stroke();
  // scale bar: alternating segments
  const yBar = by + boxH / 2 + 3;
  const xb = bx + 12;
  const segs = len >= 2 && len <= 10 ? (len === 5 ? 5 : len === 10 ? 5 : 2) : 2;
  for (let k = 0; k < segs; k++) {
    ctx.fillStyle = k % 2 === 0 ? '#e8eee9' : 'rgba(232,238,233,0.25)';
    ctx.fillRect(xb + (barW * k) / segs, yBar - 2, barW / segs, 4);
  }
  ctx.strokeStyle = 'rgba(232,238,233,0.7)';
  ctx.strokeRect(xb + 0.5, yBar - 2.5, barW, 5);
  ctx.fillStyle = '#e8eee9';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`${len} m`, xb, yBar - 5);
  if (showCar) {
    // car (nose to the right), true scale
    const cx = xb + barW + 16 + carL / 2;
    const cy = by + boxH / 2;
    drawCarShape(ctx, cx, cy, carL, carW, 0);
    ctx.fillStyle = 'rgba(214,224,217,0.75)';
    ctx.textBaseline = 'middle';
    ctx.fillText(carLabel, cx + carL / 2 + 8, cy);
  }
  ctx.restore();
  return boxW;
}

/** Top-down truggy silhouette centred at (cx, cy), length L along `ang`. */
export function drawCarShape(ctx: Ctx, cx: number, cy: number, L: number, W: number, ang: number): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(ang);
  ctx.fillStyle = '#111';
  const tw = L * 0.22;
  const th = W * 0.26;
  for (const sxn of [-1, 1]) for (const syn of [-1, 1]) ctx.fillRect(sxn * L * 0.31 - tw / 2, syn * (W / 2 - th / 2) - th / 2, tw, th);
  ctx.beginPath();
  ctx.moveTo(L / 2, 0);
  ctx.lineTo(L * 0.28, -W * 0.36);
  ctx.lineTo(-L * 0.46, -W * 0.34);
  ctx.lineTo(-L * 0.46, W * 0.34);
  ctx.lineTo(L * 0.28, W * 0.36);
  ctx.closePath();
  ctx.fillStyle = '#e23b2e';
  ctx.fill();
  ctx.lineWidth = Math.max(0.75, Math.min(1.5, L * 0.06));
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  ctx.fillStyle = 'rgba(20,20,24,0.85)';
  ctx.beginPath();
  ctx.ellipse(-L * 0.02, 0, L * 0.16, W * 0.18, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillRect(-L * 0.5, -W * 0.42, L * 0.08, W * 0.84);
  ctx.restore();
}

// ---- puddles ---------------------------------------------------------------------------------------

/** A puddle: wet muddy dip with water in its inner part. */
export function drawPuddle(ctx: Ctx, v: BoardView, p: PuddleDef): void {
  const cx = toSX(v, p.x);
  const cy = toSY(v, p.z);
  const rx = p.rx * v.scale;
  const rz = p.rz * v.scale;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(p.rot);
  // work in a unit circle scaled to the ellipse
  ctx.save();
  ctx.scale(rx, rz);
  const rim = ctx.createRadialGradient(0, 0, 0.62, 0, 0, 1);
  rim.addColorStop(0, 'rgba(58,44,30,0.75)');
  rim.addColorStop(0.55, 'rgba(70,54,38,0.45)');
  rim.addColorStop(1, 'rgba(70,54,38,0)');
  ctx.fillStyle = rim;
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, Math.PI * 2);
  ctx.fill();
  const water = ctx.createRadialGradient(-0.25, -0.3, 0.05, 0, 0, 0.8);
  water.addColorStop(0, 'rgb(62,88,104)');
  water.addColorStop(0.7, 'rgb(74,102,118)');
  water.addColorStop(1, 'rgb(104,132,146)');
  ctx.fillStyle = water;
  ctx.beginPath();
  ctx.arc(0, 0, 0.78, 0, Math.PI * 2);
  ctx.fill();
  // sky reflection
  const sky = ctx.createLinearGradient(-0.7, -0.7, 0.3, 0.4);
  sky.addColorStop(0, 'rgba(210,226,236,0.35)');
  sky.addColorStop(0.5, 'rgba(210,226,236,0.08)');
  sky.addColorStop(1, 'rgba(210,226,236,0)');
  ctx.fillStyle = sky;
  ctx.fill();
  ctx.restore();
  // crisp shoreline
  ctx.beginPath();
  ctx.ellipse(0, 0, rx * 0.78, rz * 0.78, 0, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(200,220,228,0.45)';
  ctx.lineWidth = 1;
  ctx.stroke();
  // ripple
  if (rx > 14 && rz > 10) {
    ctx.beginPath();
    ctx.ellipse(rx * 0.12, rz * 0.08, rx * 0.32, rz * 0.26, 0, Math.PI * 1.1, Math.PI * 1.75);
    ctx.strokeStyle = 'rgba(220,235,240,0.3)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  ctx.restore();
}

export type PuddleHandle = 'x+' | 'x-' | 'z+' | 'z-' | 'rot';

/** Screen positions of a puddle's handles. */
export function puddleHandles(v: BoardView, p: PuddleDef): Array<{ h: PuddleHandle; x: number; y: number }> {
  const cs = Math.cos(p.rot);
  const sn = Math.sin(p.rot);
  const at = (lx: number, lz: number) => ({ x: toSX(v, p.x + lx * cs - lz * sn), y: toSY(v, p.z + lx * sn + lz * cs) });
  const rotDist = p.rz + 26 / v.scale;
  return [
    { h: 'x+', ...at(p.rx, 0) },
    { h: 'x-', ...at(-p.rx, 0) },
    { h: 'z+', ...at(0, p.rz) },
    { h: 'z-', ...at(0, -p.rz) },
    { h: 'rot', ...at(0, -rotDist) },
  ];
}

/** Selection outline + handles (or a hover outline). */
export function drawPuddleSelection(ctx: Ctx, v: BoardView, p: PuddleDef, selected: boolean, hot: PuddleHandle | null): void {
  const cx = toSX(v, p.x);
  const cy = toSY(v, p.z);
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx, cy, p.rx * v.scale, p.rz * v.scale, p.rot, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(8,10,9,0.55)';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.setLineDash(selected ? [6, 4] : []);
  ctx.strokeStyle = selected ? '#ffffff' : 'rgba(255,255,255,0.75)';
  ctx.lineWidth = selected ? 1.6 : 1.4;
  ctx.stroke();
  ctx.setLineDash([]);
  if (selected) {
    const hs = puddleHandles(v, p);
    const top = hs.find((q) => q.h === 'z-')!;
    const rot = hs.find((q) => q.h === 'rot')!;
    ctx.beginPath();
    ctx.moveTo(top.x, top.y);
    ctx.lineTo(rot.x, rot.y);
    ctx.strokeStyle = 'rgba(255,255,255,0.8)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    for (const q of hs) {
      ctx.beginPath();
      if (q.h === 'rot') ctx.arc(q.x, q.y, hot === q.h ? 6.5 : 5.5, 0, Math.PI * 2);
      else {
        const r = hot === q.h ? 5.5 : 4.5;
        ctx.rect(q.x - r, q.y - r, r * 2, r * 2);
      }
      ctx.fillStyle = q.h === 'rot' ? '#ffc53d' : '#ffffff';
      ctx.fill();
      ctx.strokeStyle = 'rgba(8,10,9,0.85)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    // centre cross
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(cx - 5, cy);
    ctx.lineTo(cx + 5, cy);
    ctx.moveTo(cx, cy - 5);
    ctx.lineTo(cx, cy + 5);
    ctx.stroke();
  }
  ctx.restore();
}

// ---- lamps -----------------------------------------------------------------------------------------

/** Lamp posts with their pool of light (an impression of the night lighting). */
export function drawLamps(ctx: Ctx, v: BoardView, spots: Array<{ x: number; z: number }>): void {
  ctx.save();
  const R = 3.2 * v.scale;
  for (const s of spots) {
    const x = toSX(v, s.x);
    const y = toSY(v, s.z);
    const g = ctx.createRadialGradient(x, y, 0, x, y, R);
    g.addColorStop(0, 'rgba(255,222,150,0.26)');
    g.addColorStop(0.45, 'rgba(255,214,130,0.1)');
    g.addColorStop(1, 'rgba(255,214,130,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - R, y - R, R * 2, R * 2);
  }
  const r = Math.max(3, Math.min(6, 0.12 * v.scale));
  for (const s of spots) {
    const x = toSX(v, s.x);
    const y = toSY(v, s.z);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#2a2a27';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, r * 0.5, 0, Math.PI * 2);
    ctx.fillStyle = '#ffd77a';
    ctx.fill();
  }
  ctx.restore();
}

// ---- cursors / previews ----------------------------------------------------------------------------

/** Soft round brush preview. */
export function drawBrushCursor(ctx: Ctx, v: BoardView, x: number, z: number, r: number, color: string): void {
  const sx = toSX(v, x);
  const sy = toSY(v, z);
  const R = Math.max(2, r * v.scale);
  ctx.save();
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.3;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = 'rgba(8,10,9,0.55)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.lineWidth = 1.4;
  ctx.stroke();
  // centre dot
  ctx.beginPath();
  ctx.arc(sx, sy, 1.8, 0, Math.PI * 2);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.restore();
}

/** Straight strip preview (capsule of radius r from a to b) with its length. */
export function drawStripPreview(ctx: Ctx, v: BoardView, ax: number, az: number, bx: number, bz: number, r: number, color: string): void {
  const x0 = toSX(v, ax);
  const y0 = toSY(v, az);
  const x1 = toSX(v, bx);
  const y1 = toSY(v, bz);
  const R = Math.max(2, r * v.scale);
  const ang = Math.atan2(y1 - y0, x1 - x0);
  ctx.save();
  ctx.beginPath();
  ctx.arc(x0, y0, R, ang + Math.PI / 2, ang - Math.PI / 2);
  ctx.arc(x1, y1, R, ang - Math.PI / 2, ang + Math.PI / 2);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.55;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = 'rgba(8,10,9,0.5)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.setLineDash([]);
  // centre line + length
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.strokeStyle = 'rgba(255,255,255,0.6)';
  ctx.lineWidth = 1;
  ctx.stroke();
  const len = Math.hypot(bx - ax, bz - az);
  badge(ctx, (x0 + x1) / 2, (y0 + y1) / 2 - R - 14, `${len.toFixed(1)} m`);
  ctx.restore();
}

/** Ellipse preview while dragging out a new puddle. */
export function drawPuddleDraft(ctx: Ctx, v: BoardView, p: PuddleDef, ok: boolean): void {
  drawPuddle(ctx, v, p);
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(toSX(v, p.x), toSY(v, p.z), p.rx * v.scale, p.rz * v.scale, p.rot, 0, Math.PI * 2);
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = ok ? '#fff' : '#ff6b5e';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
  badge(ctx, toSX(v, p.x), toSY(v, p.z) - p.rz * v.scale - 14, `${(p.rx * 2).toFixed(1)} × ${(p.rz * 2).toFixed(1)} m`);
}

/** Small light label. */
export function badge(ctx: Ctx, x: number, y: number, text: string): void {
  ctx.save();
  ctx.font = `650 11.5px ${FONT}`;
  const w = ctx.measureText(text).width + 12;
  ctx.fillStyle = 'rgba(250,250,245,0.95)';
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - 10, w, 20, 6);
  ctx.fill();
  ctx.fillStyle = '#121614';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}

// ---- cones -----------------------------------------------------------------------------------------

/** One traffic cone seen from above: square dark base, orange body, white collar (min. a few px across). */
function coneTop(ctx: Ctx, v: BoardView, x: number, z: number, alpha = 1): void {
  const cx = toSX(v, x);
  const cy = toSY(v, z);
  const b = Math.max(4, 0.085 * v.scale);
  const r = Math.max(3.2, 0.066 * v.scale);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1;
  ctx.fillStyle = '#1f1f1e';
  ctx.fillRect(cx - b, cy - b, b * 2, b * 2);
  ctx.shadowColor = 'transparent';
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
  ctx.restore();
}

/** Screen radius used to pick a cone (CSS px). */
export const conePickRadius = (v: BoardView): number => Math.max(9, 0.16 * v.scale);

/** All cones; the selected one with a ring and the hovered one with a faint ring. */
export function drawCones(ctx: Ctx, v: BoardView, cones: ReadonlyArray<{ x: number; z: number }>, sel: number, hover: number): void {
  for (let i = 0; i < cones.length; i++) coneTop(ctx, v, cones[i].x, cones[i].z);
  const ring = (i: number, strong: boolean) => {
    const c = cones[i];
    if (!c) return;
    ctx.save();
    ctx.beginPath();
    ctx.arc(toSX(v, c.x), toSY(v, c.z), conePickRadius(v) + 2, 0, Math.PI * 2);
    ctx.strokeStyle = strong ? '#fff' : 'rgba(255,255,255,0.55)';
    ctx.lineWidth = strong ? 2 : 1.2;
    if (strong) {
      ctx.shadowColor = 'rgba(0,0,0,0.6)';
      ctx.shadowBlur = 4;
    }
    ctx.stroke();
    ctx.restore();
  };
  if (hover >= 0 && hover !== sel) ring(hover, false);
  if (sel >= 0) ring(sel, true);
}

/** Preview of cones about to be placed (one, or a row) with their count. */
export function drawConeDraft(ctx: Ctx, v: BoardView, spots: ReadonlyArray<{ x: number; z: number }>, ax: number, az: number, bx: number, bz: number, room: number): void {
  if (spots.length > 1) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(toSX(v, ax), toSY(v, az));
    ctx.lineTo(toSX(v, bx), toSY(v, bz));
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 1.3;
    ctx.stroke();
    ctx.restore();
  }
  for (const s of spots) coneTop(ctx, v, s.x, s.z, 0.75);
  if (spots.length > 1) {
    const len = Math.hypot(bx - ax, bz - az);
    const gap = len / (spots.length - 1);
    badge(ctx, (toSX(v, ax) + toSX(v, bx)) / 2, (toSY(v, az) + toSY(v, bz)) / 2 - 18,
      `${spots.length} cones · ${gap.toFixed(1)} m apart${room <= spots.length ? ' · max reached' : ''}`);
  }
}

// ---- height brush ------------------------------------------------------------------------------------

/**
 * Height brush cursor: the full radius, a dashed ring where the brush has half its effect, the change it makes and
 * the painted height under the centre.
 */
export function drawHeightCursor(ctx: Ctx, v: BoardView, x: number, z: number, r: number, amountMm: number, flatten: boolean, hereMm: number): void {
  const sx = toSX(v, x);
  const sy = toSY(v, z);
  const R = Math.max(3, r * v.scale);
  const col = flatten ? '200,200,190' : amountMm >= 0 ? '255,196,92' : '110,170,255';
  ctx.save();
  const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, R);
  g.addColorStop(0, `rgba(${col},0.42)`);
  g.addColorStop(0.5, `rgba(${col},0.2)`);
  g.addColorStop(1, `rgba(${col},0.02)`);
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, Math.PI * 2);
  ctx.fillStyle = g;
  ctx.fill();
  ctx.strokeStyle = 'rgba(8,10,9,0.55)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(sx, sy, R * 0.5, 0, Math.PI * 2);
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(255,255,255,0.7)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(sx, sy, 1.8, 0, Math.PI * 2);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.restore();
  const mag = (mm: number) => `${Math.abs(mm / 10).toFixed(Math.abs(mm) % 10 ? 1 : 0)} cm`;
  const cm = (mm: number) => `${mm > 0 ? '+' : mm < 0 ? '−' : ''}${mag(mm)}`;
  const what = flatten ? 'flatten' : amountMm === 0 ? 'set a height' : `${amountMm > 0 ? 'raise' : 'lower'} ${mag(amountMm)}`;
  badge(ctx, sx, sy - R - 14, `${what} · here ${cm(hereMm)}`);
}
