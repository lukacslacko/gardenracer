// CDLOD (continuous distance-dependent level of detail) node selection for the terrain.
// Owner: terrain-render.
//
// One (N+1)^2 vertex grid is instanced per selected quadtree node; per instance: (x0, z0, size, level).
// Level 0 spacing = GRID.cell (2 cm) and the level-0 lattice sits on the height texel centres, so the finest
// vertices sample the height field exactly. Vertices morph towards the next coarser grid over the last
// `morphFrac` of their level's distance range (vertex shader), which makes LOD transitions continuous and
// crack-free as long as   R0 >= 2*sqrt(2)*leafSize / (1 - morphFrac)   (checked in the constructor).
// Distances are 3D from the camera to the node footprint on the y = 0 reference plane (same metric in the
// vertex shader), so the standing camera's eye height is respected.
import * as THREE from 'three';
import { GRID, WORLD } from '../core/config';

export interface LodOptions {
  /** quads per node side (power of two) */
  gridN: number;
  /** finest-level distance range (m) */
  r0: number;
  /** number of levels (finest = 0) */
  levels: number;
  /** fraction of each range interval used for morphing */
  morphFrac: number;
  /** how far beyond the garden rectangle the ground extends (m) */
  extent: number;
  /** extra margin (m) by which the frustum is grown for culling (shadow casters just outside the view) */
  cullMargin: number;
  /** finest level still cast into the sun shadow map / spot shadow maps */
  shadowMaxLevel: number;
  spotShadowMaxLevel: number;
}

function copyInto(dst: Float32Array, at: number, src: Float32Array, n: number): number {
  for (let i = 0; i < n; i++) dst[at + i] = src[i];
  return at + n;
}

const Y_MIN = -0.6;
const Y_MAX = 0.8;

export class TerrainLod {
  readonly N: number;
  readonly leaf: number;
  readonly levels: number;
  readonly ranges: Float64Array;
  /** per level: (morphStart, 1 / (morphEnd - morphStart)) */
  readonly morph: THREE.Vector2[] = [];
  readonly capacity = 3000;
  /** instance data: x0, z0, size, level */
  readonly data = new Float32Array(this.capacity * 4);
  count = 0;
  /** instances [0, shadowCount) are sun-shadow casters, [0, spotShadowCount) spot-shadow casters */
  shadowCount = 0;
  spotShadowCount = 0;
  /** per-level instance counts of the last selection (diagnostics) */
  readonly perLevel: Int32Array;
  lastMs = 0;

  private readonly opt: LodOptions;
  private readonly rootSize: number;
  private readonly rootX0: number;
  private readonly rootZ0: number;
  private readonly rootsX: number;
  private readonly rootsZ: number;
  private readonly domain: { x0: number; x1: number; z0: number; z1: number };
  private readonly rangeSq: Float64Array;
  private readonly frustum = new THREE.Frustum();
  private readonly projView = new THREE.Matrix4();
  private readonly planeN = new Float64Array(24);
  // staging lists: casters (garden, fine) and the rest
  private readonly bufA: Float32Array;
  private readonly bufB: Float32Array;
  private readonly bufC: Float32Array;
  private nA = 0;
  private nB = 0;
  private nC = 0;
  private cx = 0;
  private cy = 0;
  private cz = 0;

  constructor(opt: LodOptions) {
    this.opt = opt;
    this.N = opt.gridN;
    this.leaf = opt.gridN * GRID.cell;
    this.levels = opt.levels;
    const minR0 = (2 * Math.SQRT2 * this.leaf) / (1 - opt.morphFrac);
    if (opt.r0 < minR0) opt.r0 = minR0 * 1.001;
    this.ranges = new Float64Array(opt.levels);
    this.rangeSq = new Float64Array(opt.levels);
    this.perLevel = new Int32Array(opt.levels);
    for (let l = 0; l < opt.levels; l++) {
      const top = l === opt.levels - 1;
      this.ranges[l] = top ? 1e9 : opt.r0 * 2 ** l;
      this.rangeSq[l] = this.ranges[l] * this.ranges[l];
      if (top) {
        this.morph.push(new THREE.Vector2(1e9, 0));
      } else {
        const end = this.ranges[l];
        const prev = l === 0 ? 0 : this.ranges[l - 1];
        const start = end - opt.morphFrac * (end - prev);
        this.morph.push(new THREE.Vector2(start, 1 / (end - start)));
      }
    }
    this.rootSize = this.leaf * 2 ** (opt.levels - 1);
    // level-0 lattice origin = first height texel centre
    const ox = WORLD.minX + GRID.cell * 0.5;
    const oz = WORLD.minZ + GRID.cell * 0.5;
    this.domain = {
      x0: WORLD.minX - opt.extent, x1: WORLD.maxX + opt.extent,
      z0: WORLD.minZ - opt.extent, z1: WORLD.maxZ + opt.extent,
    };
    const kx = Math.ceil((ox - this.domain.x0) / this.rootSize);
    const kz = Math.ceil((oz - this.domain.z0) / this.rootSize);
    this.rootX0 = ox - kx * this.rootSize;
    this.rootZ0 = oz - kz * this.rootSize;
    this.rootsX = Math.ceil((this.domain.x1 - this.rootX0) / this.rootSize);
    this.rootsZ = Math.ceil((this.domain.z1 - this.rootZ0) / this.rootSize);
    this.bufA = new Float32Array(this.capacity * 4);
    this.bufB = new Float32Array(this.capacity * 4);
    this.bufC = new Float32Array(this.capacity * 4);
  }

  get morphFrac(): number {
    return this.opt.morphFrac;
  }

  get r0(): number {
    return this.opt.r0;
  }

  /** Select nodes for this camera. Returns the instance count. */
  select(camera: THREE.Camera): number {
    const t0 = performance.now();
    camera.updateMatrixWorld();
    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    // same plane extraction as three's own culling (a reversed depth buffer swaps the near/far rows)
    this.frustum.setFromProjectionMatrix(this.projView, camera.coordinateSystem, camera.reversedDepth);
    const m = this.opt.cullMargin;
    for (let i = 0; i < 6; i++) {
      const p = this.frustum.planes[i];
      this.planeN[i * 4] = p.normal.x;
      this.planeN[i * 4 + 1] = p.normal.y;
      this.planeN[i * 4 + 2] = p.normal.z;
      // far plane: never cull by it (the far ground must always be drawn up to the extent)
      this.planeN[i * 4 + 3] = i === 4 ? 1e9 : p.constant + m;
    }
    const e = camera.matrixWorld.elements;
    this.cx = e[12];
    this.cy = e[13];
    this.cz = e[14];
    this.nA = this.nB = this.nC = 0;
    this.perLevel.fill(0);
    const top = this.levels - 1;
    for (let rz = 0; rz < this.rootsZ; rz++) {
      for (let rx = 0; rx < this.rootsX; rx++) {
        this.visit(this.rootX0 + rx * this.rootSize, this.rootZ0 + rz * this.rootSize, top);
      }
    }
    // order: spot casters (A), other sun casters (B), the rest (C); each roughly front-to-back
    const d = this.data;
    let o = 0;
    o = copyInto(d, o, this.bufA, this.nA * 4);
    o = copyInto(d, o, this.bufB, this.nB * 4);
    copyInto(d, o, this.bufC, this.nC * 4);
    this.spotShadowCount = this.nA;
    this.shadowCount = this.nA + this.nB;
    this.count = this.nA + this.nB + this.nC;
    this.lastMs = performance.now() - t0;
    return this.count;
  }

  private boxVisible(x0: number, z0: number, x1: number, z1: number): boolean {
    const p = this.planeN;
    for (let i = 0; i < 6; i++) {
      const nx = p[i * 4], ny = p[i * 4 + 1], nz = p[i * 4 + 2], c = p[i * 4 + 3];
      const vx = nx > 0 ? x1 : x0;
      const vy = ny > 0 ? Y_MAX : Y_MIN;
      const vz = nz > 0 ? z1 : z0;
      if (nx * vx + ny * vy + nz * vz + c < 0) return false;
    }
    return true;
  }

  private visit(x0: number, z0: number, level: number): void {
    const size = this.leaf * 2 ** level;
    const x1 = x0 + size;
    const z1 = z0 + size;
    const dm = this.domain;
    if (x1 <= dm.x0 || x0 >= dm.x1 || z1 <= dm.z0 || z0 >= dm.z1) return;
    if (!this.boxVisible(x0, z0, x1, z1)) return;
    if (level > 0) {
      const dx = Math.max(x0 - this.cx, 0, this.cx - x1);
      const dz = Math.max(z0 - this.cz, 0, this.cz - z1);
      const d2 = dx * dx + dz * dz + this.cy * this.cy;
      if (d2 < this.rangeSq[level - 1]) {
        const h = size * 0.5;
        // visit the child nearest to the camera first (front-to-back)
        const fx = this.cx > x0 + h ? 1 : 0;
        const fz = this.cz > z0 + h ? 1 : 0;
        for (let q = 0; q < 4; q++) {
          const ix = (q & 1) ^ fx;
          const iz = (q >> 1) ^ fz;
          this.visit(x0 + ix * h, z0 + iz * h, level - 1);
        }
        return;
      }
    }
    this.emit(x0, z0, size, level);
  }

  private emit(x0: number, z0: number, size: number, level: number): void {
    const inGarden =
      x0 < WORLD.maxX + 1 && x0 + size > WORLD.minX - 1 && z0 < WORLD.maxZ + 1 && z0 + size > WORLD.minZ - 1;
    let buf: Float32Array;
    let n: number;
    if (inGarden && level <= this.opt.spotShadowMaxLevel) {
      buf = this.bufA;
      n = this.nA++;
    } else if (inGarden && level <= this.opt.shadowMaxLevel) {
      buf = this.bufB;
      n = this.nB++;
    } else {
      buf = this.bufC;
      n = this.nC++;
    }
    if (this.nA + this.nB + this.nC > this.capacity) {
      // should not happen with sane options; drop the node rather than overflow
      if (buf === this.bufA) this.nA--;
      else if (buf === this.bufB) this.nB--;
      else this.nC--;
      return;
    }
    const o = n * 4;
    buf[o] = x0;
    buf[o + 1] = z0;
    buf[o + 2] = size;
    buf[o + 3] = level;
    this.perLevel[level]++;
  }

  /** Grid geometry: (N+1)^2 vertices with integer grid coords in position.xz, one diagonal direction. */
  static createGridGeometry(N: number): { positions: Float32Array; normals: Float32Array; index: Uint16Array | Uint32Array } {
    const v = N + 1;
    const positions = new Float32Array(v * v * 3);
    const normals = new Float32Array(v * v * 3);
    let o = 0;
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        positions[o] = i;
        positions[o + 1] = 0;
        positions[o + 2] = j;
        normals[o + 1] = 1;
        o += 3;
      }
    }
    const index = v * v > 65535 ? new Uint32Array(N * N * 6) : new Uint16Array(N * N * 6);
    o = 0;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * v + i;
        const b = a + 1;
        const c = a + v;
        const d = c + 1;
        // diagonal a-d everywhere: compatible with the morph (odd vertices collapse onto lower even ones)
        index[o++] = a; index[o++] = c; index[o++] = d;
        index[o++] = a; index[o++] = d; index[o++] = b;
      }
    }
    return { positions, normals, index };
  }
}
