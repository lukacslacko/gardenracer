// What particles collide with: the live heightfield (read directly from GroundSim.height), the perimeter fence,
// rigid obstacles (tree trunks, lamp posts, rocks, shed) and soft bushes, plus the puddle water. Also owns the
// deposit bookkeeping so material volume is provably conserved.
import { GRID, WORLD } from '../core/config';
import type { MaterialKind } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { FENCE, OBSTACLES, PUDDLES, type Obstacle } from '../world/layout';

interface Depositor {
  deposit(x: number, z: number, volume: number, kind: MaterialKind, radius: number): void;
}

const BIN = 0.5;
const BNX = Math.ceil(WORLD.width / BIN);
const BNZ = Math.ceil(WORLD.depth / BIN);

export const KINDS: MaterialKind[] = ['dirt', 'gravel', 'grass', 'dust', 'water'];
export const KIND_INDEX: Record<MaterialKind, number> = { dirt: 0, gravel: 1, grass: 2, dust: 3, water: 4 };

interface ObstacleC {
  o: Obstacle;
  x: number;
  z: number;
  /** ground height at the base */
  y0: number;
  top: number;
  r: number;
  box: boolean;
  hx: number;
  hz: number;
  c: number;
  s: number;
  soft: boolean;
  /** restitution of the obstacle surface */
  e: number;
}

export class ParticleWorld {
  private readonly nx = GRID.nx;
  private readonly nz = GRID.nz;
  private readonly inv = 1 / GRID.cell;
  private readonly obs: ObstacleC[] = [];
  /** per bin: start offset into binItems (BNX*BNZ+1 entries) */
  private readonly binStart: Int32Array;
  private readonly binItems: Int32Array;
  private readonly fenceH: number;
  // puddle (axis aligned bounds + level)
  private readonly pudX0: number;
  private readonly pudX1: number;
  private readonly pudZ0: number;
  private readonly pudZ1: number;
  readonly waterLevel: number;

  // contact output (no allocation)
  nx_ = 0;
  ny_ = 1;
  nz_ = 0;
  /** restitution of the last obstacle hit */
  hitE = 0.3;

  // volume accounting (m^3)
  ejected = 0;
  deposited = 0;
  depositCalls = 0;

  constructor(readonly ground: GroundSim) {
    for (const o of OBSTACLES) {
      const y0 = ground.heightAt(o.x, o.z);
      const rot = o.rotY ?? 0;
      this.obs.push({
        o, x: o.x, z: o.z, y0, top: y0 + o.height, r: o.radius, box: o.shape === 'box',
        hx: o.halfX ?? o.radius, hz: o.halfZ ?? o.radius, c: Math.cos(rot), s: Math.sin(rot), soft: !!o.soft,
        e: o.kind === 'lamp' ? 0.55 : o.kind === 'rock' ? 0.45 : o.kind === 'tree' ? 0.3 : 0.32,
      });
    }
    // bin obstacles (by their bounding circle grown by a margin) into a coarse grid
    const lists: number[][] = [];
    for (let b = 0; b < BNX * BNZ; b++) lists.push([]);
    this.obs.forEach((c, idx) => {
      const R = (c.box ? Math.hypot(c.hx, c.hz) : c.r) + 0.05;
      const i0 = Math.max(0, Math.floor((c.x - R - WORLD.minX) / BIN));
      const i1 = Math.min(BNX - 1, Math.floor((c.x + R - WORLD.minX) / BIN));
      const j0 = Math.max(0, Math.floor((c.z - R - WORLD.minZ) / BIN));
      const j1 = Math.min(BNZ - 1, Math.floor((c.z + R - WORLD.minZ) / BIN));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) lists[j * BNX + i].push(idx);
    });
    this.binStart = new Int32Array(BNX * BNZ + 1);
    let total = 0;
    for (let b = 0; b < lists.length; b++) {
      this.binStart[b] = total;
      total += lists[b].length;
    }
    this.binStart[lists.length] = total;
    this.binItems = new Int32Array(Math.max(1, total));
    let k = 0;
    for (const l of lists) for (const v of l) this.binItems[k++] = v;

    this.fenceH = FENCE.length ? FENCE[0].height : 1.6;
    const p = PUDDLES[0];
    if (p) {
      const R = Math.max(p.rx, p.rz) + 0.1;
      this.pudX0 = p.x - R;
      this.pudX1 = p.x + R;
      this.pudZ0 = p.z - R;
      this.pudZ1 = p.z + R;
      this.waterLevel = p.level;
    } else {
      this.pudX0 = this.pudX1 = this.pudZ0 = this.pudZ1 = 0;
      this.waterLevel = -1e9;
    }
  }

  /** Bilinear height straight from the live field (same convention as GroundSim.sampleField). */
  heightAt(x: number, z: number): number {
    let fx = (x - WORLD.minX) * this.inv - 0.5;
    let fz = (z - WORLD.minZ) * this.inv - 0.5;
    if (fx < 0) fx = 0;
    else if (fx > this.nx - 1.001) fx = this.nx - 1.001;
    if (fz < 0) fz = 0;
    else if (fz > this.nz - 1.001) fz = this.nz - 1.001;
    const i = fx | 0;
    const j = fz | 0;
    const tx = fx - i;
    const tz = fz - j;
    const k = j * this.nx + i;
    const h = this.ground.height;
    const a = h[k];
    const b = h[k + 1];
    const c = h[k + this.nx];
    const d = h[k + this.nx + 1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  }

  /** Surface normal by central differences over `span` metres -> (nx_, ny_, nz_). */
  normal(x: number, z: number, span: number): void {
    const hx = this.heightAt(x + span, z) - this.heightAt(x - span, z);
    const hz = this.heightAt(x, z + span) - this.heightAt(x, z - span);
    const ny = 2 * span;
    const l = 1 / Math.sqrt(hx * hx + ny * ny + hz * hz);
    this.nx_ = -hx * l;
    this.ny_ = ny * l;
    this.nz_ = -hz * l;
  }

  /** Cell index (clamped). */
  cell(x: number, z: number): number {
    let i = ((x - WORLD.minX) * this.inv) | 0;
    let j = ((z - WORLD.minZ) * this.inv) | 0;
    if (i < 0) i = 0;
    else if (i >= this.nx) i = this.nx - 1;
    if (j < 0) j = 0;
    else if (j >= this.nz) j = this.nz - 1;
    return j * this.nx + i;
  }

  /** Is (x, y, z) below the puddle's water surface? (cheap bounds test first) */
  inWater(x: number, y: number, z: number): boolean {
    return x > this.pudX0 && x < this.pudX1 && z > this.pudZ0 && z < this.pudZ1 && y < this.waterLevel && this.heightAt(x, z) < this.waterLevel;
  }

  /**
   * Fence + obstacles. Mutates the position/velocity arrays of particle i when it penetrates something.
   * Returns 0 = free, 1 = hit a rigid surface (normal in nx_/ny_/nz_, restitution in hitE), 2 = inside a soft bush.
   */
  collide(i: number, px: Float32Array, py: Float32Array, pz: Float32Array, vx: Float32Array, vy: Float32Array, vz: Float32Array, r: number): number {
    let res = 0;
    const x = px[i];
    const z = pz[i];
    // perimeter fence (inner faces); a closed garden gate counts as fence
    const lim = 0.025 + r;
    // (cheap bounds test first: the height lookup is only needed right at the fence)
    if (
      (x < WORLD.minX + lim || x > WORLD.maxX - lim || z < WORLD.minZ + lim || z > WORLD.maxZ - lim) &&
      py[i] < this.fenceH + 0.02 + this.heightAt(x, z)
    ) {
      if (x < WORLD.minX + lim && vx[i] < 0) {
        px[i] = WORLD.minX + lim;
        this.setHit(1, 0, 0, 0.3);
        res = 1;
      } else if (x > WORLD.maxX - lim && vx[i] > 0) {
        px[i] = WORLD.maxX - lim;
        this.setHit(-1, 0, 0, 0.3);
        res = 1;
      }
      if (z < WORLD.minZ + lim && vz[i] < 0) {
        pz[i] = WORLD.minZ + lim;
        this.setHit(0, 0, 1, 0.3);
        res = 1;
      } else if (z > WORLD.maxZ - lim && vz[i] > 0) {
        pz[i] = WORLD.maxZ - lim;
        this.setHit(0, 0, -1, 0.3);
        res = 1;
      }
      if (res) return res;
    }
    const bi = Math.floor((x - WORLD.minX) / BIN);
    const bj = Math.floor((z - WORLD.minZ) / BIN);
    if (bi < 0 || bj < 0 || bi >= BNX || bj >= BNZ) return 0;
    const b = bj * BNX + bi;
    const s0 = this.binStart[b];
    const s1 = this.binStart[b + 1];
    for (let s = s0; s < s1; s++) {
      const c = this.obs[this.binItems[s]];
      const y = py[i];
      if (y > c.top + r || y < c.y0 - 0.05) continue;
      if (c.soft) {
        // bush: ellipsoid of foliage, slightly smaller than the collision radius
        const dx = (x - c.x) / (c.r * 1.05);
        const dz = (z - c.z) / (c.r * 1.05);
        const dy = (y - c.y0 - c.o.height * 0.5) / (c.o.height * 0.55);
        if (dx * dx + dy * dy + dz * dz < 1) res = 2;
        continue;
      }
      if (!c.box) {
        const dx = x - c.x;
        const dz = z - c.z;
        const d2 = dx * dx + dz * dz;
        const R = c.r + r;
        if (d2 >= R * R) continue;
        const d = Math.sqrt(d2) || 1e-6;
        const penSide = R - d;
        const penTop = c.top + r - y;
        if (penTop < penSide && c.o.kind !== 'lamp') {
          py[i] = c.top + r;
          this.setHit(0, 1, 0, c.e);
        } else {
          px[i] = c.x + (dx / d) * R;
          pz[i] = c.z + (dz / d) * R;
          this.setHit(dx / d, 0, dz / d, c.e);
        }
        return 1;
      }
      // yawed box (shed)
      const dx = x - c.x;
      const dz = z - c.z;
      const lx = dx * c.c - dz * c.s;
      const lz = dx * c.s + dz * c.c;
      const ex = c.hx + r - Math.abs(lx);
      const ez = c.hz + r - Math.abs(lz);
      if (ex <= 0 || ez <= 0) continue;
      const et = c.top + r - y;
      if (et < ex && et < ez) {
        py[i] = c.top + r;
        this.setHit(0, 1, 0, c.e);
      } else if (ex < ez) {
        const sx = lx < 0 ? -1 : 1;
        const nlx = sx * (c.hx + r);
        px[i] = c.x + nlx * c.c + lz * c.s;
        pz[i] = c.z - nlx * c.s + lz * c.c;
        this.setHit(sx * c.c, 0, -sx * c.s, c.e);
      } else {
        const sz = lz < 0 ? -1 : 1;
        const nlz = sz * (c.hz + r);
        px[i] = c.x + lx * c.c + nlz * c.s;
        pz[i] = c.z - lx * c.s + nlz * c.c;
        this.setHit(sz * c.s, 0, sz * c.c, c.e);
      }
      return 1;
    }
    return res;
  }

  private setHit(nx: number, ny: number, nz: number, e: number): void {
    this.nx_ = nx;
    this.ny_ = ny;
    this.nz_ = nz;
    this.hitE = e;
  }

  /** Put material back into the ground (and count it). */
  deposit(x: number, z: number, volume: number, kindIdx: number, radius: number): void {
    if (!(volume > 0)) return;
    // keep it on the grid (the fence is the boundary of the simulated ground)
    const xx = Math.min(WORLD.maxX - 0.03, Math.max(WORLD.minX + 0.03, x));
    const zz = Math.min(WORLD.maxZ - 0.03, Math.max(WORLD.minZ + 0.03, z));
    this.deposited += volume;
    this.depositCalls++;
    // (structural cast: the stub GroundSim types `radius` as a literal; the contract is a number in metres)
    (this.ground as unknown as Depositor).deposit(xx, zz, volume, KINDS[kindIdx], radius);
  }

  /**
   * Predict where a ballistic particle (quadratic drag coefficient kq, 1/m) lands; result in landX/landZ.
   * Used to conserve material that we cannot afford to simulate visually.
   */
  predictLanding(x: number, y: number, z: number, vx: number, vy: number, vz: number, kq: number): void {
    const h = 1 / 60;
    for (let s = 0; s < 360; s++) {
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      const f = 1 / (1 + kq * sp * h);
      vx *= f;
      vz *= f;
      vy = (vy - 9.81 * h) * f;
      x += vx * h;
      y += vy * h;
      z += vz * h;
      if (y <= this.heightAt(x, z)) break;
      if (x < WORLD.minX || x > WORLD.maxX || z < WORLD.minZ || z > WORLD.maxZ) break;
    }
    this.landX = x;
    this.landZ = z;
  }
  landX = 0;
  landZ = 0;
}
