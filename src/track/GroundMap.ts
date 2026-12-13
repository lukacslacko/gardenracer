// Top-down "drone photo" of the live ground for the track editor, rendered on the CPU from GroundSim fields:
// lawn / gravel / soil colours driven by grass cover, flattening, gravel depth, loose soil, compaction and wetness,
// plus two-scale hillshading of the height field so ruts, berms and the jump read clearly.
// Renders progressively with a per-frame time budget (the planner opens instantly and the map "scans in"), and
// refreshes locally around the car while the planner is open.
import { GRID, WORLD } from '../core/config';
import { fbm2, hash2 } from '../core/math';
import type { GroundSim } from '../ground/GroundSim';
import { PUDDLES } from '../world/layout';

const ROWS_PER_CHUNK = 24;
const VARY_DIV = 4;

// light from the north-west, 40 degrees up (classic cartographic hillshade)
const LX = -0.55;
const LY = 0.64;
const LZ = -0.55;
const FLAT = LY;

export class GroundMap {
  readonly canvas: HTMLCanvasElement;
  readonly w: number;
  readonly h: number;
  /** metres per map pixel */
  readonly res: number;
  /** ground.version the image reflects */
  builtVersion = -1;

  private readonly ctx: CanvasRenderingContext2D;
  private readonly img: ImageData;
  private readonly hmap: Float32Array;
  /** low-frequency colour variation on a coarse grid (VARY_DIV map pixels per sample), bilinear-sampled */
  private readonly vary: Float32Array;
  private readonly vw: number;
  private progressRow = -1;
  private progressVersion = -1;
  private built = false;

  /** One ground cell per pixel for editing, coarser for a compact race snapshot. */
  constructor(private readonly ground: GroundSim, private readonly stride = 1) {
    this.w = Math.floor(GRID.nx / stride);
    this.h = Math.floor(GRID.nz / stride);
    this.res = GRID.cell * stride;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.w;
    this.canvas.height = this.h;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: false })!;
    this.img = this.ctx.createImageData(this.w, this.h);
    this.hmap = new Float32Array(this.w * this.h);
    // static colour variation (lawn patchiness, soil tone) on a coarse grid
    this.vw = Math.ceil(this.w / VARY_DIV) + 2;
    const vh = Math.ceil(this.h / VARY_DIV) + 2;
    this.vary = new Float32Array(this.vw * vh);
    for (let j = 0; j < vh; j++) {
      const z = WORLD.minZ + j * VARY_DIV * this.res;
      for (let i = 0; i < this.vw; i++) {
        const x = WORLD.minX + i * VARY_DIV * this.res;
        this.vary[j * this.vw + i] = 0.6 * fbm2(x * 0.45, z * 0.45, 3, 71) + 0.4 * fbm2(x * 2.1, z * 2.1, 2, 73);
      }
    }
  }

  get isBuilt(): boolean {
    return this.built;
  }

  /** Full synchronous rebuild. */
  buildNow(): void {
    this.renderRows(0, this.h, 0, this.w);
    this.built = true;
    this.builtVersion = this.ground.version;
    this.progressRow = -1;
  }

  /** Start a progressive (re)build if the image is missing or the ground changed since it was built. */
  requestRefresh(): void {
    if (this.built && this.ground.version === this.builtVersion) return;
    if (!this.built && this.progressRow < 0) {
      // first time: start from a neutral lawn tone so the scan-in looks intentional
      this.ctx.fillStyle = '#3d5a2c';
      this.ctx.fillRect(0, 0, this.w, this.h);
    }
    this.progressRow = 0;
    this.progressVersion = this.ground.version;
  }

  /** Row currently being rendered by a progressive build (-1 = idle), as a 0..1 fraction of the map height. */
  get progress(): number {
    return this.progressRow < 0 ? -1 : this.progressRow / this.h;
  }

  /** Advance a progressive build within `budgetMs`. Returns true if the image changed. */
  step(budgetMs = 6): boolean {
    if (this.progressRow < 0) return false;
    const t0 = performance.now();
    do {
      const r0 = this.progressRow;
      const r1 = Math.min(this.h, r0 + ROWS_PER_CHUNK);
      this.renderRows(r0, r1, 0, this.w);
      this.progressRow = r1 >= this.h ? -1 : r1;
    } while (this.progressRow >= 0 && performance.now() - t0 < budgetMs);
    if (this.progressRow < 0) {
      this.builtVersion = this.progressVersion;
      this.built = true;
    }
    return true;
  }

  /** Re-render a world-space window (e.g. around the car). */
  refreshArea(x0: number, z0: number, x1: number, z1: number): void {
    const i0 = Math.max(0, Math.floor((x0 - WORLD.minX) / this.res));
    const i1 = Math.min(this.w, Math.ceil((x1 - WORLD.minX) / this.res));
    const j0 = Math.max(0, Math.floor((z0 - WORLD.minZ) / this.res));
    const j1 = Math.min(this.h, Math.ceil((z1 - WORLD.minZ) / this.res));
    if (i1 <= i0 || j1 <= j0) return;
    this.renderRows(j0, j1, i0, i1);
  }

  private renderRows(j0: number, j1: number, i0: number, i1: number): void {
    const stride = this.stride;
    const g = this.ground;
    const W = this.w;
    const H = this.h;
    const nx = g.nx;
    const hm = this.hmap;
    // heights for the rect plus a border (box-filtered to the map resolution)
    const hj0 = Math.max(0, j0 - 6);
    const hj1 = Math.min(H, j1 + 6);
    const hi0 = Math.max(0, i0 - 6);
    const hi1 = Math.min(W, i1 + 6);
    for (let j = hj0; j < hj1; j++) {
      for (let i = hi0; i < hi1; i++) {
        let s = 0;
        for (let dj = 0; dj < stride; dj++) {
          const row = (j * stride + dj) * nx + i * stride;
          for (let di = 0; di < stride; di++) s += g.height[row + di];
        }
        hm[j * W + i] = s / (stride * stride);
      }
    }
    const data = this.img.data;
    const inv = 1 / (stride * stride);
    const cellW = this.res;
    const puddle = PUDDLES;
    const vary = this.vary;
    const vw = this.vw;
    for (let j = j0; j < j1; j++) {
      const z = WORLD.minZ + (j + 0.5) * cellW;
      const ju = Math.max(0, j - 1);
      const jd = Math.min(H - 1, j + 1);
      const ju4 = Math.max(0, j - 5);
      const jd4 = Math.min(H - 1, j + 5);
      for (let i = i0; i < i1; i++) {
        const x = WORLD.minX + (i + 0.5) * cellW;
        const k = j * W + i;
        // box-filtered surface fields
        let grass = 0;
        let flat = 0;
        let gravel = 0;
        let loose = 0;
        let comp = 0;
        let wet = 0;
        let base = 0;
        for (let dj = 0; dj < stride; dj++) {
          const row = (j * stride + dj) * nx + i * stride;
          for (let di = 0; di < stride; di++) {
            const c = row + di;
            grass += g.grass[c];
            flat += g.grassFlat[c];
            gravel += g.gravel[c];
            loose += g.loose[c];
            comp += g.compaction[c];
            wet += g.wetness[c];
            base += g.base[c];
          }
        }
        grass *= inv;
        flat *= inv;
        gravel *= inv;
        loose *= inv;
        comp *= inv;
        wet *= inv;
        base *= inv;
        const hgt = hm[k];
        const vx = i / VARY_DIV;
        const vz = j / VARY_DIV;
        const vi = vx | 0;
        const vj = vz | 0;
        const fx = vx - vi;
        const fz = vz - vj;
        const vk = vj * vw + vi;
        const va = vary[vk] + (vary[vk + 1] - vary[vk]) * fx;
        const vb = vary[vk + vw] + (vary[vk + vw + 1] - vary[vk + vw]) * fx;
        const v = va + (vb - va) * fz;
        const sp = hash2(i, j, 5) * 2 - 1;

        // --- soil: compacted = darker, smoother, slightly grey; loose = warmer, lighter
        const lo = Math.min(1, loose / 0.012);
        let r = 112 + 22 * lo - 18 * comp + 6 * v;
        let gg = 86 + 14 * lo - 12 * comp + 5 * v;
        let b = 62 + 6 * lo - 6 * comp + 4 * v;
        // fine soil grain
        r += sp * (6 + 6 * lo);
        gg += sp * (5 + 5 * lo);
        b += sp * (4 + 3 * lo);
        // --- gravel layer over the soil
        const gc = Math.min(1, gravel / 0.014);
        if (gc > 0) {
          const gs = 168 + 26 * sp + 8 * v;
          r += (gs - r) * gc;
          gg += (gs - 6 - gg) * gc;
          b += (gs - 18 - b) * gc;
        }
        // --- lawn over the ground
        if (grass > 0.002) {
          const stripe = Math.sin((x + 0.15 * v) * (Math.PI / 0.9)) > 0 ? 1 : -1;
          let lr = 78 + 14 * v + 3 * stripe + 7 * sp;
          let lg = 124 + 18 * v + 6 * stripe + 9 * sp;
          let lb = 48 + 6 * v + 2 * stripe + 4 * sp;
          // flattened blades show their lighter, yellower undersides
          const f = Math.min(1, flat) * 0.55;
          lr += (150 - lr) * f;
          lg += (158 - lg) * f;
          lb += (86 - lb) * f;
          const cov = grass < 1 ? Math.pow(grass, 0.75) : 1;
          // thinning lawn: patchy (threshold against grain), not a uniform blend
          const patch = Math.min(1, Math.max(0, (cov - 0.5 + 0.35 * sp) * 2.2 + 0.5));
          const m = cov * 0.45 + patch * 0.55;
          r += (lr - r) * m;
          gg += (lg - gg) * m;
          b += (lb - b) * m;
        }
        // --- moisture darkens
        const wd = 1 - 0.42 * Math.max(0, wet - 0.15);
        r *= wd;
        gg *= wd;
        b *= wd * 1.02;

        // --- hillshade: fine (ruts, berms) and coarse (mounds, undulation)
        const il = i > 0 ? k - 1 : k;
        const ir = i < W - 1 ? k + 1 : k;
        const dhx = (hm[ir] - hm[il]) / ((ir - il || 1) * cellW);
        const dhz = (hm[jd * W + i] - hm[ju * W + i]) / ((jd - ju || 1) * cellW);
        const il4 = Math.max(0, i - 5);
        const ir4 = Math.min(W - 1, i + 5);
        const chx = (hm[j * W + ir4] - hm[j * W + il4]) / ((ir4 - il4 || 1) * cellW);
        const chz = (hm[jd4 * W + i] - hm[ju4 * W + i]) / ((jd4 - ju4 || 1) * cellW);
        const sx = dhx * 1.5 + chx * 2.2;
        const sz = dhz * 1.5 + chz * 2.2;
        const nl = 1 / Math.sqrt(sx * sx + sz * sz + 1);
        const shade = ((-sx * LX + LY - sz * LZ) * nl) / FLAT;
        let lum = 0.5 + 0.5 * Math.min(1.45, Math.max(0, shade));
        // dug below the pristine surface: a touch darker (shadowed rut floors), heaped: lighter
        const dz = hgt - base;
        lum *= 1 + Math.max(-0.22, Math.min(0.12, dz * 6));
        r *= lum;
        gg *= lum;
        b *= lum;

        // --- standing water
        for (let p = 0; p < puddle.length; p++) {
          const pu = puddle[p];
          const ddx = x - pu.x;
          const ddz = z - pu.z;
          // only inside the puddle's dip (rotated ellipse), not every low spot of the lawn
          const pc = Math.cos(pu.rot);
          const ps = Math.sin(pu.rot);
          const eu = (ddx * pc + ddz * ps) / (pu.rx * 1.08);
          const ev = (-ddx * ps + ddz * pc) / (pu.rz * 1.08);
          if (eu * eu + ev * ev > 1) continue;
          const pd = pu.level - hgt;
          if (pd > 0) {
            const a = Math.min(0.88, 0.45 + pd * 14);
            r += (52 - r) * a;
            gg += (70 - gg) * a;
            b += (78 - b) * a;
            // sky glint towards the shallow rim
            const glint = Math.max(0, 1 - pd * 60) * 0.25;
            r += (190 - r) * glint;
            gg += (205 - gg) * glint;
            b += (215 - b) * glint;
          }
        }

        const o = k * 4;
        data[o] = r < 0 ? 0 : r > 255 ? 255 : r;
        data[o + 1] = gg < 0 ? 0 : gg > 255 ? 255 : gg;
        data[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
        data[o + 3] = 255;
      }
    }
    this.ctx.putImageData(this.img, 0, 0, i0, j0, i1 - i0, j1 - j0);
  }
}
