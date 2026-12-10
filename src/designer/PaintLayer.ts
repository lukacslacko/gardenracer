// The paint grid being edited plus its on-screen representation: one alpha mask canvas per non-lawn surface at paint
// resolution (1 px = one 0.1 m cell), a softness tone and a height hillshade at the same resolution, all updated
// incrementally from dirty rectangles. Drawing composites lawn as the base pattern and dirt / gravel patterns through
// their (bilinearly upscaled, so softly edged) masks, then the softness tone (soft ground darker and wetter, firm
// ground paler), the painted relief and the bumpiness relief / tone overlay. Patterns are world-anchored, so texture
// detail stays crisp at any zoom.
import { PAINT, SOFT_MAX, SOFT_NORMAL, type PaintKind } from '../world/gardenDef';
import { beginHeightStroke, countKinds, makeGrid, stampCapsule, stampHeight, type Grid, type HeightStroke, type Rect } from './paintOps';
import { makeRelief, surfaceTiles, tileLevel } from './surfaces';

export interface BoardView {
  /** CSS px per metre */
  scale: number;
  /** world point at the view centre */
  cx: number;
  cz: number;
  /** viewport (CSS px) */
  w: number;
  h: number;
}

export class PaintLayer {
  grid: Grid;
  /** cells per kind (lawn, dirt, gravel) */
  readonly counts = [0, 0, 0];
  /** bumped on every change of the picture (cache key for the composed board) */
  version = 0;

  /** cells with painted height */
  raised = 0;
  /** highest / lowest painted height (mm) */
  maxHeight = 0;
  minHeight = 0;
  /** cells whose softness is not SOFT_NORMAL */
  softened = 0;
  /** strokes changed softness / height since the counts were taken */
  private softDirty = false;
  private heightDirty = false;

  /** masks for dirt (index 0) and gravel (index 1), then the softness tone (2) and the height shade (3) */
  private readonly masks: HTMLCanvasElement[] = [];
  private readonly maskCtx: CanvasRenderingContext2D[] = [];
  private imgs: ImageData[] = [];
  private dirty: Rect | null = null;
  private relief: HTMLCanvasElement | null = null;
  private reliefKey = '';
  private tmp: HTMLCanvasElement | null = null;
  /** patterns per drawing context, keyed "kind:mipLevel" */
  private readonly patterns = new WeakMap<CanvasRenderingContext2D, Map<string, CanvasPattern | null>>();

  constructor() {
    this.grid = makeGrid(8, 6);
    for (let m = 0; m < 4; m++) {
      const c = document.createElement('canvas');
      this.masks.push(c);
      this.maskCtx.push(c.getContext('2d')!);
    }
    this.setGrid(this.grid);
  }

  private stats(): void {
    const g = this.grid;
    let raised = 0, hi = 0, lo = 0, soft = 0;
    for (let k = 0; k < g.data.length; k++) {
      const v = g.height[k];
      if (v !== 0) {
        raised++;
        if (v > hi) hi = v;
        if (v < lo) lo = v;
      }
      if (g.soft[k] !== SOFT_NORMAL) soft++;
    }
    this.raised = raised;
    this.maxHeight = hi;
    this.minHeight = lo;
    this.softened = soft;
  }

  /** Replace the whole grid (new garden, undo/redo, resize). */
  setGrid(g: Grid): void {
    this.grid = g;
    countKinds(g.data, this.counts);
    this.stats();
    for (let m = 0; m < 4; m++) {
      const c = this.masks[m];
      if (c.width !== g.w || c.height !== g.h) {
        c.width = g.w;
        c.height = g.h;
      }
    }
    if (!this.imgs.length || this.imgs[0].width !== g.w || this.imgs[0].height !== g.h) {
      this.imgs = this.maskCtx.map((c) => c.createImageData(g.w, g.h));
    }
    this.dirty = { i0: 0, j0: 0, i1: g.w, j1: g.h };
    this.flush();
  }

  private pattern(ctx: CanvasRenderingContext2D, kind: number, level: number): CanvasPattern | null {
    let m = this.patterns.get(ctx);
    if (!m) {
      m = new Map();
      this.patterns.set(ctx, m);
    }
    const key = `${kind}:${level}`;
    let p = m.get(key);
    if (p === undefined) {
      p = ctx.createPattern(surfaceTiles()[kind].levels[level], 'repeat');
      m.set(key, p);
    }
    return p;
  }

  /** Drop the screen-sized scratch canvas (designer closed). */
  releaseScratch(): void {
    this.tmp = null;
  }

  /** Paint a capsule stroke segment with a surface and its softness. Returns true if any cell changed. */
  stroke(x0: number, z0: number, x1: number, z1: number, r: number, kind: PaintKind, soft: number): boolean {
    const rc = stampCapsule(this.grid, x0, z0, x1, z1, r, kind, this.counts, soft);
    if (!rc) return false;
    this.markDirty(rc);
    this.softDirty = true;
    return true;
  }

  /** Fill the whole garden with a surface and softness. Returns true if anything changed. */
  fill(kind: PaintKind, soft: number): boolean {
    const g = this.grid;
    if (this.counts[kind] === g.data.length && g.soft.every((v) => v === soft)) return false;
    g.data.fill(kind);
    g.soft.fill(soft);
    countKinds(g.data, this.counts);
    this.stats();
    this.markDirty({ i0: 0, j0: 0, i1: g.w, j1: g.h });
    return true;
  }

  /** Start a height stroke (see paintOps.stampHeight). */
  beginHeight(): HeightStroke {
    return beginHeightStroke(this.grid);
  }

  /** One height brush segment of a stroke. Returns true if any cell changed. */
  heightStroke(st: HeightStroke, x0: number, z0: number, x1: number, z1: number, r: number, amountMm: number, flatten: boolean): boolean {
    const rc = stampHeight(this.grid, st, x0, z0, x1, z1, r, amountMm, flatten);
    if (!rc) return false;
    // the hillshade of a cell depends on its neighbours
    this.markDirty({ i0: Math.max(0, rc.i0 - 1), j0: Math.max(0, rc.j0 - 1), i1: Math.min(this.grid.w, rc.i1 + 1), j1: Math.min(this.grid.h, rc.j1 + 1) });
    this.heightDirty = true;
    return true;
  }

  /** Level the whole garden. Returns true if anything changed. */
  flattenAll(): boolean {
    const g = this.grid;
    if (!g.height.some((v) => v !== 0)) return false;
    g.height.fill(0);
    this.stats();
    this.markDirty({ i0: 0, j0: 0, i1: g.w, j1: g.h });
    return true;
  }

  /** Refresh the raised / softened counts after strokes (once per flush, only when a stroke changed them). */
  refreshStats(): void {
    if (!this.softDirty && !this.heightDirty) return;
    this.softDirty = this.heightDirty = false;
    this.stats();
  }

  private markDirty(r: Rect): void {
    const d = this.dirty;
    if (!d) this.dirty = { ...r };
    else {
      d.i0 = Math.min(d.i0, r.i0);
      d.j0 = Math.min(d.j0, r.j0);
      d.i1 = Math.max(d.i1, r.i1);
      d.j1 = Math.max(d.j1, r.j1);
    }
  }

  /** Push the dirty rectangle into the mask canvases (call once per frame / pointer batch). */
  flush(): void {
    const r = this.dirty;
    if (!r) return;
    this.dirty = null;
    this.refreshStats();
    const g = this.grid;
    const a = this.imgs[0].data;
    const b = this.imgs[1].data;
    const t = this.imgs[2].data;
    const sh = this.imgs[3].data;
    const H = g.height;
    const W = g.w;
    for (let j = r.j0; j < r.j1; j++) {
      let k = j * W + r.i0;
      for (let i = r.i0; i < r.i1; i++, k++) {
        const v = g.data[k];
        const o = k * 4;
        a[o + 3] = v === PAINT.dirt ? 255 : 0;
        b[o + 3] = v === PAINT.gravel ? 255 : 0;
        // softness tone (soft-light: 128 neutral): soft ground darker and wetter, firm ground paler
        const tone = 128 + ((SOFT_NORMAL - g.soft[k]) / SOFT_MAX) * (g.soft[k] > SOFT_NORMAL ? 150 : 110);
        t[o] = t[o + 1] = t[o + 2] = tone;
        t[o + 3] = 255;
        // painted relief: hillshade lit from the north-west (top-left) plus a little elevation tint. Ground rising
        // towards +x / +z faces the light (its normal leans to -x / -z): bright; slopes facing south-east: dark.
        const hl = H[k - (i > 0 ? 1 : 0)], hr = H[k + (i < W - 1 ? 1 : 0)];
        const hu = H[k - (j > 0 ? W : 0)], hd = H[k + (j < g.h - 1 ? W : 0)];
        // slope = mm difference over two cells (0.2 m) / 200
        const sx = (hr - hl) / 200;
        const sz = (hd - hu) / 200;
        const shade = 128 + (sx + sz) * 170 + H[k] * 0.07;
        sh[o] = sh[o + 1] = sh[o + 2] = shade < 0 ? 0 : shade > 255 ? 255 : shade;
        sh[o + 3] = 255;
      }
    }
    const w = r.i1 - r.i0;
    const h = r.j1 - r.j0;
    for (let m = 0; m < 4; m++) this.maskCtx[m].putImageData(this.imgs[m], 0, 0, r.i0, r.j0, w, h);
    this.version++;
  }

  /**
   * Draw the painted garden into `ctx` (whose transform maps CSS px; `dpr` = device px per CSS px).
   * `bump` = bumpiness for the relief overlay.
   */
  draw(ctx: CanvasRenderingContext2D, v: BoardView, dpr: number, bump: number): void {
    const g = this.grid;
    const x0 = (-g.width / 2 - v.cx) * v.scale + v.w / 2;
    const y0 = (-g.depth / 2 - v.cz) * v.scale + v.h / 2;
    const bw = g.width * v.scale;
    const bh = g.depth * v.scale;
    // visible part of the board (CSS px)
    const vx0 = Math.max(0, x0);
    const vy0 = Math.max(0, y0);
    const vx1 = Math.min(v.w, x0 + bw);
    const vy1 = Math.min(v.h, y0 + bh);
    if (vx1 <= vx0 || vy1 <= vy0) return;
    const tiles = surfaceTiles();
    const ox = (0 - v.cx) * v.scale + v.w / 2;
    const oy = (0 - v.cz) * v.scale + v.h / 2;
    /** world-anchored pattern of a surface at the mip level that suits the zoom */
    const placePattern = (c: CanvasRenderingContext2D, kind: number): CanvasPattern | null => {
      const t = tiles[kind];
      const level = tileLevel(t, v.scale * dpr);
      const p = this.pattern(c, kind, level);
      if (!p) return null;
      const s = (v.scale * t.metres) / t.levels[level].width;
      p.setTransform(new DOMMatrix([s, 0, 0, s, ox, oy]));
      return p;
    };

    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, bw, bh);
    ctx.clip();
    // lawn base
    ctx.fillStyle = placePattern(ctx, 0) ?? '#5a8a3c';
    ctx.fillRect(vx0, vy0, vx1 - vx0, vy1 - vy0);

    // dirt and gravel through their masks
    if (this.counts[1] + this.counts[2] > 0) {
      const cw = ctx.canvas.width;
      const ch = ctx.canvas.height;
      if (!this.tmp) this.tmp = document.createElement('canvas');
      const tmp = this.tmp;
      if (tmp.width !== cw || tmp.height !== ch) {
        tmp.width = cw;
        tmp.height = ch;
      }
      const tc = tmp.getContext('2d')!;
      // device-pixel clip box of the visible board
      const dx0 = Math.floor(vx0 * dpr);
      const dy0 = Math.floor(vy0 * dpr);
      const dx1 = Math.ceil(vx1 * dpr);
      const dy1 = Math.ceil(vy1 * dpr);
      for (let m = 0; m < 2; m++) {
        if (this.counts[m + 1] === 0) continue;
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalCompositeOperation = 'source-over';
        tc.clearRect(dx0, dy0, dx1 - dx0, dy1 - dy0);
        tc.setTransform(dpr, 0, 0, dpr, 0, 0);
        tc.imageSmoothingEnabled = true;
        tc.imageSmoothingQuality = 'low';
        tc.drawImage(this.masks[m], x0, y0, bw, bh);
        tc.globalCompositeOperation = 'source-in';
        tc.fillStyle = placePattern(tc, m + 1) ?? '#888';
        tc.fillRect(vx0, vy0, vx1 - vx0, vy1 - vy0);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(tmp, dx0, dy0, dx1 - dx0, dy1 - dy0, dx0, dy0, dx1 - dx0, dy1 - dy0);
        ctx.restore();
      }
      tc.globalCompositeOperation = 'source-over';
    }

    // softness tone and painted relief (smoothly upscaled from the cell grid)
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (this.softened > 0) {
      ctx.globalCompositeOperation = 'soft-light';
      ctx.globalAlpha = 1;
      ctx.drawImage(this.masks[2], x0, y0, bw, bh);
    }
    if (this.raised > 0) {
      ctx.globalCompositeOperation = 'hard-light';
      ctx.globalAlpha = 0.55;
      ctx.drawImage(this.masks[3], x0, y0, bw, bh);
    }
    ctx.globalAlpha = 1;
    // relief + tone variation
    const key = `${g.width}x${g.depth}@${bump.toFixed(2)}`;
    if (key !== this.reliefKey || !this.relief) {
      this.reliefKey = key;
      this.relief = makeRelief(g.width, g.depth, bump, this.relief ?? undefined);
    }
    ctx.globalCompositeOperation = 'soft-light';
    ctx.globalAlpha = 0.9;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.relief, x0, y0, bw, bh);
    ctx.restore();
  }
}
