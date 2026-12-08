// CPU-authoritative deformable ground model.
// STUB (owner: ground-sim agent will replace the internals; the public API below is the contract).
import * as THREE from 'three';
import { GRID, WORLD } from '../core/config';
import { clamp, saturate } from '../core/math';
import type { DirtyRect, Ejecta, MaterialKind, SurfaceSample, WheelGroundContact } from '../core/types';
import { baseHeightAt, PUDDLES, surfaceAt, type SurfaceInit } from '../world/layout';

export class GroundSim {
  readonly nx = GRID.nx;
  readonly nz = GRID.nz;
  readonly cell = GRID.cell;
  readonly minX = WORLD.minX;
  readonly minZ = WORLD.minZ;

  /** absolute surface height (m) — what physics collides with and the terrain renders */
  readonly height: Float32Array;
  /** pristine height (m) */
  readonly base: Float32Array;
  /** grass cover 0..1 */
  readonly grass: Float32Array;
  /** grass flattening 0..1 and the direction it was pushed (unit-ish x,z) */
  readonly grassFlat: Float32Array;
  readonly flatDirX: Float32Array;
  readonly flatDirZ: Float32Array;
  /** gravel layer thickness (m) */
  readonly gravel: Float32Array;
  /** loose soil thickness (m) */
  readonly loose: Float32Array;
  /** compaction 0..1 */
  readonly compaction: Float32Array;
  /** moisture 0..1 */
  readonly wetness: Float32Array;

  /** Set by Game: receives thrown material (Particles.spawn). */
  onEjecta: ((e: Ejecta) => void) | null = null;
  /** Increments whenever any cell changes. */
  version = 0;

  private dirty: DirtyRect | null = null;
  private tmpEj: Ejecta = { kind: 'dirt', x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, volume: 0, size: 0.01, count: 1 };

  constructor() {
    const n = this.nx * this.nz;
    this.height = new Float32Array(n);
    this.base = new Float32Array(n);
    this.grass = new Float32Array(n);
    this.grassFlat = new Float32Array(n);
    this.flatDirX = new Float32Array(n);
    this.flatDirZ = new Float32Array(n);
    this.gravel = new Float32Array(n);
    this.loose = new Float32Array(n);
    this.compaction = new Float32Array(n);
    this.wetness = new Float32Array(n);
    this.initFromLayout();
  }

  /** Rebuild everything from the authored layout (pristine garden). */
  reset(): void {
    this.initFromLayout();
  }

  private initFromLayout(): void {
    const s: SurfaceInit = { grass: 0, gravel: 0, loose: 0, compaction: 0, wetness: 0 };
    for (let j = 0; j < this.nz; j++) {
      const z = this.minZ + (j + 0.5) * this.cell;
      for (let i = 0; i < this.nx; i++) {
        const x = this.minX + (i + 0.5) * this.cell;
        const k = j * this.nx + i;
        const h = baseHeightAt(x, z);
        surfaceAt(x, z, s);
        this.base[k] = h;
        this.height[k] = h;
        this.grass[k] = s.grass;
        this.gravel[k] = s.gravel;
        this.loose[k] = s.loose;
        this.compaction[k] = s.compaction;
        this.wetness[k] = s.wetness;
        this.grassFlat[k] = 0;
        this.flatDirX[k] = 0;
        this.flatDirZ[k] = 0;
      }
    }
    this.markDirty(0, 0, this.nx, this.nz);
  }

  // ---- queries -------------------------------------------------------------------------------

  /** Cell index containing (x, z), clamped to the grid. */
  cellIndex(x: number, z: number): number {
    const i = clamp(Math.floor((x - this.minX) / this.cell), 0, this.nx - 1);
    const j = clamp(Math.floor((z - this.minZ) / this.cell), 0, this.nz - 1);
    return j * this.nx + i;
  }

  /** Bilinear sample of any per-cell field at (x, z). */
  sampleField(f: Float32Array, x: number, z: number): number {
    let fx = (x - this.minX) / this.cell - 0.5;
    let fz = (z - this.minZ) / this.cell - 0.5;
    fx = clamp(fx, 0, this.nx - 1.001);
    fz = clamp(fz, 0, this.nz - 1.001);
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    const tx = fx - i;
    const tz = fz - j;
    const k = j * this.nx + i;
    const a = f[k];
    const b = f[k + 1];
    const c = f[k + this.nx];
    const d = f[k + this.nx + 1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  }

  /** Bilinear surface height (m). */
  heightAt(x: number, z: number): number {
    return this.sampleField(this.height, x, z);
  }

  /** Surface normal via central differences over `span` metres (default 2 cells). */
  normalAt(x: number, z: number, out: THREE.Vector3, span = this.cell * 2): THREE.Vector3 {
    const hx = this.heightAt(x + span, z) - this.heightAt(x - span, z);
    const hz = this.heightAt(x, z + span) - this.heightAt(x, z - span);
    return out.set(-hx, 2 * span, -hz).normalize();
  }

  /** Water depth above the ground at (x, z) (m). */
  waterDepthAt(x: number, z: number): number {
    let d = 0;
    for (const p of PUDDLES) {
      const dx = x - p.x;
      const dz = z - p.z;
      if (dx * dx + dz * dz > (p.rx + 1) * (p.rx + 1)) continue;
      d = Math.max(d, p.level - this.heightAt(x, z));
    }
    return Math.max(0, d);
  }

  /** Full surface sample incl. derived tyre parameters. */
  sample(x: number, z: number, out: SurfaceSample): SurfaceSample {
    out.height = this.heightAt(x, z);
    const n = this.normalAt(x, z, _n);
    out.nx = n.x;
    out.ny = n.y;
    out.nz = n.z;
    out.grass = this.sampleField(this.grass, x, z);
    out.grassFlat = this.sampleField(this.grassFlat, x, z);
    out.gravel = this.sampleField(this.gravel, x, z);
    out.loose = this.sampleField(this.loose, x, z);
    out.compaction = this.sampleField(this.compaction, x, z);
    out.wetness = this.sampleField(this.wetness, x, z);
    out.water = this.waterDepthAt(x, z);
    const dirtMu = 0.75 + 0.25 * out.compaction - 6 * out.loose;
    const gravelW = saturate(out.gravel / 0.02);
    let mu = dirtMu * (1 - gravelW) + 0.62 * gravelW;
    mu = mu * (1 - out.grass) + (0.72 - 0.08 * out.grassFlat) * out.grass;
    mu *= 1 - 0.35 * out.wetness;
    out.mu = clamp(mu, 0.3, 1.1);
    out.rollingResistance = 0.025 + 1.5 * out.loose + 0.02 * gravelW + 0.015 * out.grass + (out.water > 0 ? 0.1 : 0);
    out.softness = saturate(0.3 + out.loose * 20 - out.compaction * 0.3);
    return out;
  }

  // ---- interaction -----------------------------------------------------------------------------

  /** STUB: crude rut carving + berms + grass wear along the swept contact. */
  applyWheel(c: WheelGroundContact): void {
    if (c.load <= 0) return;
    const segLen = Math.hypot(c.x1 - c.x0, c.z1 - c.z0);
    const steps = Math.max(1, Math.ceil(segLen / this.cell));
    const half = c.width * 0.5;
    const rx = -c.fwdZ;
    const rz = c.fwdX;
    const slip = Math.abs(c.slipLong) + Math.abs(c.slipLat);
    const press = 0.00002 * c.load * (c.dt * 60) / steps;
    let i0 = 1e9, j0 = 1e9, i1 = -1, j1 = -1;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = c.x0 + (c.x1 - c.x0) * t;
      const cz = c.z0 + (c.z1 - c.z0) * t;
      for (let o = -half * 1.8; o <= half * 1.8; o += this.cell) {
        const px = cx + rx * o;
        const pz = cz + rz * o;
        const k = this.cellIndex(px, pz);
        const inside = Math.abs(o) <= half;
        const soft = 1 - this.compaction[k] * 0.7;
        if (inside) {
          const depth = this.base[k] - this.height[k];
          if (depth < 0.03) this.height[k] -= press * soft * (1 + slip);
          this.compaction[k] = Math.min(1, this.compaction[k] + 0.002);
          this.grass[k] = Math.max(0, this.grass[k] - 0.0015 * (0.2 + slip));
          this.grassFlat[k] = Math.min(1, this.grassFlat[k] + 0.05);
          this.flatDirX[k] = c.fwdX;
          this.flatDirZ[k] = c.fwdZ;
        } else {
          this.height[k] += press * soft * 0.45 * (1 + slip);
          this.loose[k] = Math.min(0.03, this.loose[k] + press * 0.5);
        }
        const i = k % this.nx;
        const j = (k - i) / this.nx;
        if (i < i0) i0 = i;
        if (j < j0) j0 = j;
        if (i > i1) i1 = i;
        if (j > j1) j1 = j;
      }
    }
    if (i1 >= 0) this.markDirty(i0, j0, i1 + 1, j1 + 1);
    this.version++;

    // crude ejecta when spinning / sliding
    if (this.onEjecta && slip > 1.5 && Math.random() < 0.5) {
      const k = this.cellIndex(c.x1, c.z1);
      const e = this.tmpEj;
      e.kind = this.gravel[k] > 0.01 ? 'gravel' : this.grass[k] > 0.5 ? 'grass' : 'dirt';
      e.x = c.x1;
      e.z = c.z1;
      e.y = this.height[k] + 0.01;
      e.vx = -c.fwdX * Math.sign(c.slipLong) * (1 + Math.random() * 2) + (Math.random() - 0.5);
      e.vz = -c.fwdZ * Math.sign(c.slipLong) * (1 + Math.random() * 2) + (Math.random() - 0.5);
      e.vy = 1 + Math.random() * 2;
      e.volume = 0;
      e.size = 0.006;
      e.count = 2;
      this.onEjecta(e);
    }
  }

  /** Material landing (from particles). Adds `volume` m^3 spread over `radius`. */
  deposit(x: number, z: number, volume: number, kind: MaterialKind, radius = this.cell): void {
    if (volume <= 0) return;
    const k = this.cellIndex(x, z);
    const area = Math.max(this.cell * this.cell, Math.PI * radius * radius);
    const dh = volume / area;
    this.height[k] += dh;
    if (kind === 'gravel') this.gravel[k] += dh;
    else this.loose[k] += dh;
    const i = k % this.nx;
    const j = (k - i) / this.nx;
    this.markDirty(i, j, i + 1, j + 1);
    this.version++;
  }

  /** Per-tick slow processes (relaxation, grass recovery). STUB: nothing. */
  tick(_dt: number): void {}

  // ---- dirty tracking ---------------------------------------------------------------------------

  markDirty(i0: number, j0: number, i1: number, j1: number): void {
    i0 = clamp(i0, 0, this.nx);
    j0 = clamp(j0, 0, this.nz);
    i1 = clamp(i1, 0, this.nx);
    j1 = clamp(j1, 0, this.nz);
    if (i1 <= i0 || j1 <= j0) return;
    if (!this.dirty) this.dirty = { i0, j0, i1, j1 };
    else {
      const d = this.dirty;
      d.i0 = Math.min(d.i0, i0);
      d.j0 = Math.min(d.j0, j0);
      d.i1 = Math.max(d.i1, i1);
      d.j1 = Math.max(d.j1, j1);
    }
  }

  /** Returns and clears the changed regions since the last call (consumer: GroundTextures). */
  takeDirtyRects(): DirtyRect[] {
    if (!this.dirty) return [];
    const d = this.dirty;
    this.dirty = null;
    return [d];
  }

  // ---- persistence -----------------------------------------------------------------------------

  /** Named fields that make up the persistent state. */
  persistentFields(): Record<string, Float32Array> {
    return {
      height: this.height, grass: this.grass, grassFlat: this.grassFlat, flatDirX: this.flatDirX,
      flatDirZ: this.flatDirZ, gravel: this.gravel, loose: this.loose, compaction: this.compaction,
    };
  }
}

const _n = new THREE.Vector3();
