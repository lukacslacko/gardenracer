// CPU-authoritative deformable ground model — the heart of the game. Owner: ground-sim.
//
// ------------------------------------------------------------------------------------------------------------
// MODEL
// ------------------------------------------------------------------------------------------------------------
// The garden is a 2 cm grid (1400 x 1000). Every cell holds a small soil column:
//
//      height  ─┬─  absolute surface (what physics collides with and the terrain renders)
//               │   gravel   (m)  loose stones on top (path, sitting area, or scattered)
//               │   loose    (m)  uncompacted soil: dug, thrown, bulldozed material; berms; flower beds
//      firm top ┴─  firm soil with `compaction` 0..1 (packed driving line = high) and `wetness` 0..1
//                   + lawn: `grass` cover 0..1 (root mat), `grassFlat` 0..1 lying in `flatDirX/Z`
//
// `height - base` is the net deformation. Volume (m^3 = height change * cell area) is conserved by every process
// except compaction (loose -> firm, firm compaction), which is counted in `stats.compactedVolume`. Material that
// leaves the ground is handed out through `onEjecta` (volume > 0) and comes back through `deposit()` (a single
// crumb / clod lands as a speck in its cell, so thrown dirt peppers the ground beside the lines).
//
// applyWheel(c) — one tyre for one physics (sub)step:
//   Contact patch: tyre width W x length Lp, Lp = 2 sqrt(2 R (load/k_tyre + softness * softSink)). Lateral
//   pressure profile: crowned (1 - (2v/W)^4) on flat ground; on uneven ground the tread rests on the high spots
//   (Winkler foundation with the tyre + soil penetration, mean cross slope removed), so a tyre riding a rut wall or
//   the ridge between two grooves loads it and wears it down instead of carving another groove beside it:
//   wandering laps dig one flat-bottomed trough with walls at the edges of the used band, which holds the car
//   (scripts/ground-rut-guidance.js). The patch rectangle is swept exactly from
//   (x0,z0) to (x1,z1): for every cell we solve for the time interval [t0,t1] the cell spends under the moving
//   patch, which yields (a) the fraction of a rolling pass the cell received (compaction, flattening, bulldozing
//   — sums to exactly 1 per pass, independent of the step size, no gaps, no double counting) and (b) the time
//   under the patch (slip work). Long steps are split; teleports are ignored.
//   Per cell, in this order:
//    1. Grass: flattened in the travel direction (kFlatten per pass) and worn by every rolling pass (kTrample,
//       faster once the turf is thinned): a lap line goes healthy -> stressed/yellow -> thin -> bare in ~15-45 laps.
//    2. Loose layer: most of it is bulldozed off the line (kLoosePush, more for a heavily loaded tyre, much more
//       when sliding sideways — then to the outside of the corner — and when wet) into loose berms / "marbles"
//       beside it; a smaller part compacts into firm soil (losing `looseVoid` of its volume; a thin dusting is
//       pressed in quickly). The used line ends up packed and clean (high grip), the edges loose (low grip).
//    3. Firm compaction towards c_eq(p) = cEqRef (p/pRef)^cEqExp; surface sinks sinkFull * dc. Roots, gravel
//       and a loose cushion reduce the rate; moisture near the optimum (w ~ 0.6) speeds it up.
//    4. Bearing failure: capacity q_b = qBear (0.2 + 0.8 c_eff^1.5)(1 - 0.8 wet)(1 + depth/hardDepth)^2. Where the
//       local pressure exceeds it, the tyre sinks plastically and pushes the soil aside (berms) and ahead (bow
//       wave). Below failure every load cycle still leaves a little permanent shear deformation (cyclic creep,
//       zCyclic (p/q_c)^2 with a creep capacity q_c that packing and depth raise only gently, suppressed by turf):
//       a used line keeps deepening lap after lap and its loose berms grow (dry dirt-patch wheel lines ~1.5 cm
//       after 100 passes, ~2 cm after 200; lawn lanes ~1 cm once the turf is gone). Creep fades out towards the
//       subsoil floor (digFloor); failure saturates with depth hardening (3-4 cm in the mud). Soil squeezed from
//       under the right half of the tread leaves over its right edge (and vice versa; to the slide side when the
//       tyre slips sideways).
//    5. Gravel is shoved aside into windrows just beyond the tyre edges (kGravelPush per pass, much more with slip
//       or lateral slide): grooves after a few passes, soil showing in the wheel lines after ~20.
//    6. Slip digging: slip work E = mu p tanh(v_slip / slipSat) v_slip * t_under (J/m^2) tears the turf (kTear)
//       and excavates gravel, then loose, then firm soil (kDig*; firm soil resists more when compacted, deep, or
//       protected by roots; wet soil churns easily; below digFloor (~5 cm dry, 8 cm wet) the subsoil can't be dug,
//       so holes saturate). A share (up to ejectSpin / ejectSlide) is thrown as ejecta with the tread velocity
//       (wheelspin: backwards — towards the front when spinning in reverse —, 17-46 deg up; sliding: outwards;
//       braking: pushed ahead in the direction of travel), the rest piles just behind the patch (roost mound,
//       roostBackShare) or spills off the tread edges beside the line (to the slide side when sliding: corner
//       berms).
//   Steps 1 (flattening), 2 (loose compaction), 3 and 4 (bearing failure) also act under sustained static load
//   (creepTime); trampling, bulldozing, cyclic creep, gravel push and mud pickup need rolling passes, so a parked
//   car leaves a shallow, bounded imprint (~5 mm on the dirt patch) without berms, and the ground then settles
//   (no further changes, no version bumps).
//   Patch length grows with the local hollow along the rolling direction (a tyre spinning in its own hole touches a
//   longer arc), so holes dug by wheelspin lengthen as they deepen; a long rut of even depth does not (the tyre
//   rolls on its floor as on the surface, so the pressure in a used line stays up). Segments much longer than the reported speed allows (respawn,
//   landing after a jump) are not rolled over — only the end point is loaded.
//   Water & mud: tyres that went through the puddle are wet and print darker wet tracks that dry within ~1-2 min;
//   sticky mud clings to the tyres (`tyreMud`, counted in the volume balance) and is shed over the next metre or
//   two. Water stands at the puddle level within 1.35x the puddle ellipse wherever the ground is lower AND connected
//   to the basin (flood fill, refreshed when the ground there changes), so ruts dug from the puddle fill with water
//   while low ground beyond its rim stays dry.
//   Visual-only ejecta: water spray and grass clippings. Airborne dust follows onWheelSweep directly.
//
// tick(dt) — slow processes on ACTIVE 16x16-cell tiles only (budgeted, round robin):
//   * angle of repose: loose soil (~34 deg), gravel (~38 deg) and mud (~20 deg) slide downhill; firm soil only
//     crumbles beyond ~55 deg (dry) — ruts keep crisp walls in packed soil, berms slump into rounded heaps.
//   * flattened grass stands back up (flatTau ~15 min, slower while the blades still form a dense mat; much slower
//     on worn turf and packed soil, so a regularly used line stays matted); wet tracks dry out.
//
// Surface → tyre parameters: see simSurface.ts.
// ------------------------------------------------------------------------------------------------------------
import * as THREE from 'three';
import { GRID, WORLD } from '../core/config';
import { rng } from '../core/math';
import { makeSurfaceSample, type DirtyRect, type Ejecta, type MaterialKind, type SurfaceSample, type WheelGroundContact } from '../core/types';
import { baseHeightAt, PUDDLES, surfaceAt, type SurfaceInit } from '../world/layout';
import { makeSimParams, type SimParams } from './simParams';
import { SlowProcesses } from './simSlow';
import { deriveSurface } from './simSurface';
import { TILE, TileTracker } from './simTiles';
import { MAXW, WheelDeformer } from './simWheel';

/** Debug / test counters. Volumes in m^3, times in ms. */
export interface GroundStats {
  /** volume handed out through onEjecta (or re-deposited locally when nobody listens) */
  ejectedVolume: number;
  /** volume received through deposit() */
  depositedVolume: number;
  /** volume destroyed by compaction */
  compactedVolume: number;
  /** volume that could not be placed (non-finite deposit coordinates) */
  lostVolume: number;
  ejectaEvents: number;
  applyWheelCalls: number;
  /** smoothed cost of one applyWheel call / one tick() */
  applyWheelMs: number;
  tickMs: number;
  /** peak cost of a tick() since the last resetStats() */
  tickMsMax: number;
  /** cumulative cost */
  applyWheelMsTotal: number;
  tickMsTotal: number;
  relaxTiles: number;
  slowTiles: number;
}

const SEED = 0x6a7d3c1;

/**
 * Where a puddle's water can stand: cells below the water level that are connected (4-neighbourhood, through
 * cells below the level) to the puddle basin, within PUDDLE_REACH x the puddle ellipse. Recomputed (flood fill,
 * ~0.1 ms) at most every 0.1 s after the ground inside the box changed. Renderers may use `mask` to clip a water
 * surface at `level` (cell (i0 + a, j0 + b) ↔ mask[b * w + a]; `version` increments on every recompute).
 */
export interface PuddleWater {
  x: number;
  z: number;
  /** rotated ellipse axes scaled by 1/radius (u = (dx*c + dz*s) * iu, v = (-dx*s + dz*c) * iv) */
  c: number;
  s: number;
  iu: number;
  iv: number;
  level: number;
  /** cell box of the reach ellipse */
  i0: number;
  j0: number;
  w: number;
  h: number;
  /** 1 = water stands here (below the level and connected to the basin) */
  mask: Uint8Array;
  /** 1 = inside the reach ellipse (static) */
  reach: Uint8Array;
  version: number;
}

/** Water stands at the puddle level inside the puddle ellipse scaled by this (ruts dug at its rim fill up)... */
const PUDDLE_REACH = 1.35;
/** ...fading out over the outer part so a rut leaving the puddle does not end in a water cliff. */
const PUDDLE_FADE0 = 1.15;
/** cells inside this fraction of the puddle ellipse seed the flood fill (the basin) */
const PUDDLE_SEED = 0.6;
/** minimum time between two flood fills (s) */
const PUDDLE_REFRESH = 0.1;

export class GroundSim {
  readonly nx: number = GRID.nx;
  readonly nz: number = GRID.nz;
  readonly cell: number = GRID.cell;
  readonly minX: number = WORLD.minX;
  readonly minZ: number = WORLD.minZ;
  readonly maxX: number = WORLD.minX + GRID.nx * GRID.cell;
  readonly maxZ: number = WORLD.minZ + GRID.nz * GRID.cell;

  /** absolute surface height (m) — what physics collides with and the terrain renders */
  readonly height: Float32Array;
  /** pristine height (m) */
  readonly base: Float32Array;
  /** grass cover 0..1 */
  readonly grass: Float32Array;
  /** grass flattening 0..1 and the direction it was pushed (unit x,z) */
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

  /** pristine copies (reset, persistence deltas, drying target) */
  readonly grass0: Float32Array;
  readonly gravel0: Float32Array;
  readonly loose0: Float32Array;
  readonly compaction0: Float32Array;
  readonly wetness0: Float32Array;

  /** Set by Game: receives thrown material (Particles.spawn). The Ejecta object is reused — copy it. */
  onEjecta: ((e: Ejecta) => void) | null = null;
  /** Visual tyre trails sample each valid contact before deformation. Both objects are reused each tick. */
  onWheelSweep: ((c: WheelGroundContact, s: SurfaceSample) => void) | null = null;
  /** Increments whenever any cell changes. */
  version = 0;
  /** accumulated tick() time (s) */
  time = 0;

  /** live tuning coefficients (see simParams.ts) */
  readonly params: SimParams = makeSimParams();
  readonly stats: GroundStats = {
    ejectedVolume: 0, depositedVolume: 0, compactedVolume: 0, lostVolume: 0, ejectaEvents: 0, applyWheelCalls: 0,
    applyWheelMs: 0, tickMs: 0, tickMsMax: 0, applyWheelMsTotal: 0, tickMsTotal: 0, relaxTiles: 0, slowTiles: 0,
  };
  /** per-wheel tyre wetness 0..1 (wet tyres) — handy for CarModel visuals; index = wheel */
  readonly tyreWet = new Float32Array(MAXW);
  /** per-wheel mud carried on the tyre (m^3; ~0..6e-6) — CarModel can render muddy tyres from it */
  readonly tyreMud = new Float32Array(MAXW);

  /** tile bookkeeping (dirty / touched / active work queues) */
  readonly tiles: TileTracker;
  /** seeded RNG used for every random decision (deterministic simulation) */
  rand: () => number = rng(SEED);

  /** puddle water regions (see PuddleWater) */
  readonly puddles: PuddleWater[];

  private readonly deformer: WheelDeformer;
  private readonly slow: SlowProcesses;
  private readonly tmpSample: SurfaceSample = makeSurfaceSample();
  private floodStack: Int32Array = new Int32Array(0);
  private lastFlood = -1e9;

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
    this.grass0 = new Float32Array(n);
    this.gravel0 = new Float32Array(n);
    this.loose0 = new Float32Array(n);
    this.compaction0 = new Float32Array(n);
    this.wetness0 = new Float32Array(n);
    this.tiles = new TileTracker(this.nx, this.nz);
    this.puddles = PUDDLES.map((p) => this.makePuddle(p.x, p.z, p.rx, p.rz, p.rot, p.level));
    this.buildPristine();
    this.deformer = new WheelDeformer(this);
    this.slow = new SlowProcesses(this);
    this.reset();
  }

  /** Evaluate the authored layout once into the pristine arrays. */
  private buildPristine(): void {
    const s: SurfaceInit = { grass: 0, gravel: 0, loose: 0, compaction: 0, wetness: 0 };
    for (let j = 0; j < this.nz; j++) {
      const z = this.minZ + (j + 0.5) * this.cell;
      for (let i = 0; i < this.nx; i++) {
        const x = this.minX + (i + 0.5) * this.cell;
        const k = j * this.nx + i;
        surfaceAt(x, z, s);
        this.base[k] = baseHeightAt(x, z);
        this.grass0[k] = s.grass;
        this.gravel0[k] = s.gravel;
        this.loose0[k] = s.loose;
        this.compaction0[k] = s.compaction;
        this.wetness0[k] = s.wetness;
      }
    }
  }

  private makePuddle(x: number, z: number, rx: number, rz: number, rot: number, level: number): PuddleWater {
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    // axis-aligned half extents of the rotated reach ellipse
    const ex = Math.sqrt(rx * c * rx * c + rz * s * rz * s) * PUDDLE_REACH;
    const ez = Math.sqrt(rx * s * rx * s + rz * c * rz * c) * PUDDLE_REACH;
    const i0 = Math.max(0, Math.floor((x - ex - this.minX) / this.cell) - 1);
    const j0 = Math.max(0, Math.floor((z - ez - this.minZ) / this.cell) - 1);
    const i1 = Math.min(this.nx, Math.ceil((x + ex - this.minX) / this.cell) + 2);
    const j1 = Math.min(this.nz, Math.ceil((z + ez - this.minZ) / this.cell) + 2);
    const w = Math.max(0, i1 - i0);
    const h = Math.max(0, j1 - j0);
    const p: PuddleWater = {
      x, z, c, s, iu: 1 / rx, iv: 1 / rz, level, i0, j0, w, h,
      mask: new Uint8Array(w * h), reach: new Uint8Array(w * h), version: 0,
    };
    for (let b = 0; b < h; b++) {
      const dz = this.minZ + (j0 + b + 0.5) * this.cell - z;
      for (let a = 0; a < w; a++) {
        const dx = this.minX + (i0 + a + 0.5) * this.cell - x;
        const u = (dx * c + dz * s) * p.iu;
        const v = (-dx * s + dz * c) * p.iv;
        const r2 = u * u + v * v;
        // 2 = basin seed, 1 = reachable
        p.reach[b * w + a] = r2 < PUDDLE_SEED * PUDDLE_SEED ? 2 : r2 < PUDDLE_REACH * PUDDLE_REACH ? 1 : 0;
      }
    }
    if (this.floodStack.length < w * h) this.floodStack = new Int32Array(w * h);
    this.tiles.addWatch(i0, j0, i1, j1);
    return p;
  }

  /** Recompute where the puddles' water stands (flood fill from the basin through cells below the level). */
  private floodPuddles(): void {
    this.lastFlood = this.time;
    this.tiles.watchHit = false;
    const H = this.height;
    const nx = this.nx;
    const st = this.floodStack;
    for (let q = 0; q < this.puddles.length; q++) {
      const p = this.puddles[q];
      const { w, h, mask, reach, level } = p;
      mask.fill(0);
      let n = 0;
      for (let b = 0; b < h; b++) {
        const row = (p.j0 + b) * nx + p.i0;
        for (let a = 0; a < w; a++) {
          const m = b * w + a;
          if (reach[m] === 2 && H[row + a] < level) {
            mask[m] = 1;
            st[n++] = m;
          }
        }
      }
      while (n > 0) {
        const m = st[--n];
        const b = (m / w) | 0;
        const a = m - b * w;
        const k = (p.j0 + b) * nx + p.i0 + a;
        if (a > 0 && !mask[m - 1] && reach[m - 1] && H[k - 1] < level) {
          mask[m - 1] = 1;
          st[n++] = m - 1;
        }
        if (a + 1 < w && !mask[m + 1] && reach[m + 1] && H[k + 1] < level) {
          mask[m + 1] = 1;
          st[n++] = m + 1;
        }
        if (b > 0 && !mask[m - w] && reach[m - w] && H[k - nx] < level) {
          mask[m - w] = 1;
          st[n++] = m - w;
        }
        if (b + 1 < h && !mask[m + w] && reach[m + w] && H[k + nx] < level) {
          mask[m + w] = 1;
          st[n++] = m + w;
        }
      }
      p.version++;
    }
  }

  /** Restore the pristine garden. */
  reset(): void {
    this.height.set(this.base);
    this.grass.set(this.grass0);
    this.gravel.set(this.gravel0);
    this.loose.set(this.loose0);
    this.compaction.set(this.compaction0);
    this.wetness.set(this.wetness0);
    this.grassFlat.fill(0);
    this.flatDirX.fill(0);
    this.flatDirZ.fill(0);
    this.tyreWet.fill(0);
    this.tyreMud.fill(0);
    this.tiles.reset();
    this.deformer.reset();
    this.rand = rng(SEED);
    const st = this.stats;
    st.ejectedVolume = 0;
    st.depositedVolume = 0;
    st.compactedVolume = 0;
    st.lostVolume = 0;
    this.tiles.mark(0, 0, this.nx, this.nz, false);
    this.floodPuddles();
    this.version++;
  }

  /**
   * Call after the persistent fields were overwritten externally (Persistence.load). `touchedTiles` lists the
   * tiles that differ from pristine (null = unknown → all tiles are treated as touched).
   */
  afterExternalLoad(touchedTiles: ArrayLike<number> | null): void {
    const T = this.tiles;
    T.reset();
    if (touchedTiles) for (let q = 0; q < touchedTiles.length; q++) T.touched[touchedTiles[q]] = 1;
    else T.touched.fill(1);
    for (let t = 0; t < T.count; t++) {
      if (!T.touched[t]) continue;
      T.slowLast[t] = this.time;
      T.slow.push(t);
    }
    T.mark(0, 0, this.nx, this.nz, false);
    this.floodPuddles();
    this.version++;
  }

  // ---- queries -------------------------------------------------------------------------------

  /** Cell index containing (x, z), clamped to the grid (NaN-safe). */
  cellIndex(x: number, z: number): number {
    let i = Math.floor((x - this.minX) / this.cell);
    let j = Math.floor((z - this.minZ) / this.cell);
    if (!(i >= 0)) i = 0;
    else if (i > this.nx - 1) i = this.nx - 1;
    if (!(j >= 0)) j = 0;
    else if (j > this.nz - 1) j = this.nz - 1;
    return j * this.nx + i;
  }

  /** Bilinear sample of any per-cell field at (x, z) (clamped to the grid, NaN-safe). */
  sampleField(f: Float32Array, x: number, z: number): number {
    let fx = (x - this.minX) / this.cell - 0.5;
    let fz = (z - this.minZ) / this.cell - 0.5;
    if (!(fx > 0)) fx = 0;
    else if (fx > this.nx - 1.001) fx = this.nx - 1.001;
    if (!(fz > 0)) fz = 0;
    else if (fz > this.nz - 1.001) fz = this.nz - 1.001;
    const i = fx | 0;
    const j = fz | 0;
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
  normalAt(x: number, z: number, out: THREE.Vector3, span: number = this.cell * 2): THREE.Vector3 {
    if (!(span > 1e-4)) span = this.cell * 2;
    const hx = this.heightAt(x + span, z) - this.heightAt(x - span, z);
    const hz = this.heightAt(x, z + span) - this.heightAt(x, z - span);
    return out.set(-hx, 2 * span, -hz).normalize();
  }

  /**
   * Water depth above the ground at (x, z) (m). Water stands at the puddle level wherever the ground is lower and
   * connected to the puddle basin, within 1.35x the puddle ellipse (so ruts dug into its rim fill with water;
   * fades out over the outer rim). Low ground near the puddle that is not connected to it stays dry.
   */
  waterDepthAt(x: number, z: number): number {
    if (this.waterDepthProvider) return this.waterDepthProvider(x, z);
    return this.waterAbove(x, z, this.heightAt(x, z));
  }

  /**
   * Optional override set by Game: the water depth as drawn by the Garden's volume-conserving puddle, so the car
   * feels exactly the water the player sees. When null, the built-in fixed-level puddle model is used.
   */
  waterDepthProvider: ((x: number, z: number) => number) | null = null;

  private waterAbove(x: number, z: number, h: number): number {
    let d = 0;
    for (let q = 0; q < this.puddles.length; q++) {
      const p = this.puddles[q];
      if (p.w < 2 || p.h < 2) continue;
      const dx = x - p.x;
      const dz = z - p.z;
      const u = (dx * p.c + dz * p.s) * p.iu;
      const v = (-dx * p.s + dz * p.c) * p.iv;
      const r2 = u * u + v * v;
      if (!(r2 < PUDDLE_REACH * PUDDLE_REACH)) continue;
      let w = p.level - h;
      if (w <= 0) continue;
      // connectivity: bilinear weight of the water mask (smooth shore line)
      let fx = (x - this.minX) / this.cell - 0.5 - p.i0;
      let fz = (z - this.minZ) / this.cell - 0.5 - p.j0;
      if (!(fx > 0)) fx = 0;
      else if (fx > p.w - 1.001) fx = p.w - 1.001;
      if (!(fz > 0)) fz = 0;
      else if (fz > p.h - 1.001) fz = p.h - 1.001;
      const a = fx | 0;
      const b = fz | 0;
      const tx = fx - a;
      const tz = fz - b;
      const m = b * p.w + a;
      const M = p.mask;
      const wm = (M[m] + (M[m + 1] - M[m]) * tx) * (1 - tz) + (M[m + p.w] + (M[m + p.w + 1] - M[m + p.w]) * tx) * tz;
      if (wm <= 0) continue;
      w *= wm;
      const r = Math.sqrt(r2);
      if (r > PUDDLE_FADE0) {
        const t = (r - PUDDLE_FADE0) / (PUDDLE_REACH - PUDDLE_FADE0);
        w *= 1 - t * t * (3 - 2 * t);
      }
      if (w > d) d = w;
    }
    return d;
  }

  /** Rut depth (m) relative to the pristine surface (positive = dug / sunk, negative = piled up). */
  deformationAt(x: number, z: number): number {
    return this.sampleField(this.base, x, z) - this.heightAt(x, z);
  }

  /**
   * Where the worn groove is: lateral offset (m, + = towards the unit vector (rx, rz)) of the deepest pair of wheel
   * lines `halfTrack` either side of the centre line through (x, z), searched within ±`range`; 0 when the ground
   * there has no groove at least `minDepth` deeper than the mean of the scanned band (fresh or evenly worn ground).
   * Uses the deformation (height - pristine), so slopes, the jump and other authored relief do not count. ~2 µs.
   * Meant for drivers that settle into an existing line the way people do (Autopilot): holding the line at
   * `offset` instead of fighting the ruts lets repeated laps deepen one groove instead of smearing several.
   */
  grooveOffset(x: number, z: number, rx: number, rz: number, halfTrack: number, range = 0.08, minDepth = 0.0015): number {
    if (!Number.isFinite(x + z + rx + rz + halfTrack) || !(range > 0)) return 0;
    const step = this.cell * 0.5;
    const n = Math.min(64, Math.max(1, Math.round(range / step)));
    let best = 0;
    let bestV = Infinity;
    let sum = 0;
    let vPrev = 0;
    let vNext = 0;
    let prev = 0;
    for (let q = -n; q <= n; q++) {
      const o = q * step;
      const ax = x + rx * (o - halfTrack);
      const az = z + rz * (o - halfTrack);
      const bx = x + rx * (o + halfTrack);
      const bz = z + rz * (o + halfTrack);
      const v = this.heightAt(ax, az) - this.sampleField(this.base, ax, az) + this.heightAt(bx, bz) - this.sampleField(this.base, bx, bz);
      sum += v;
      if (v < bestV) {
        bestV = v;
        best = q;
        vPrev = q > -n ? prev : v;
        vNext = NaN;
      } else if (q === best + 1) vNext = v;
      prev = v;
    }
    const mean = sum / (2 * n + 1);
    if (!(mean - bestV >= 2 * minDepth)) return 0;
    // parabolic refinement between the neighbouring samples
    let frac = 0;
    if (best > -n && best < n && Number.isFinite(vNext)) {
      const den = vPrev - 2 * bestV + vNext;
      if (den > 1e-9) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (vPrev - vNext)) / den));
    }
    return (best + frac) * step;
  }

  /** Full surface sample incl. derived tyre parameters (see simSurface.ts). */
  sample(x: number, z: number, out: SurfaceSample): SurfaceSample {
    this.sampleComposition(x, z, out);
    const n = this.normalAt(x, z, _n);
    out.nx = n.x;
    out.ny = n.y;
    out.nz = n.z;
    return out;
  }

  /** Like sample() without the normal (cheaper). */
  sampleComposition(x: number, z: number, out: SurfaceSample): SurfaceSample {
    let fx = (x - this.minX) / this.cell - 0.5;
    let fz = (z - this.minZ) / this.cell - 0.5;
    if (!(fx > 0)) fx = 0;
    else if (fx > this.nx - 1.001) fx = this.nx - 1.001;
    if (!(fz > 0)) fz = 0;
    else if (fz > this.nz - 1.001) fz = this.nz - 1.001;
    const i = fx | 0;
    const j = fz | 0;
    const tx = fx - i;
    const tz = fz - j;
    const k = j * this.nx + i;
    out.height = lerp4(this.height, k, this.nx, tx, tz);
    out.grass = lerp4(this.grass, k, this.nx, tx, tz);
    out.grassFlat = lerp4(this.grassFlat, k, this.nx, tx, tz);
    out.gravel = lerp4(this.gravel, k, this.nx, tx, tz);
    out.loose = lerp4(this.loose, k, this.nx, tx, tz);
    out.compaction = lerp4(this.compaction, k, this.nx, tx, tz);
    out.wetness = lerp4(this.wetness, k, this.nx, tx, tz);
    out.water = this.waterDepthProvider ? this.waterDepthProvider(x, z) : this.waterAbove(x, z, out.height);
    return deriveSurface(out);
  }

  // ---- interaction -----------------------------------------------------------------------------

  /** Deform the ground under one tyre for one physics (sub)step. See the model description above. */
  applyWheel(c: WheelGroundContact): void {
    const t0 = performance.now();
    this.deformer.apply(c);
    const ms = performance.now() - t0;
    const st = this.stats;
    st.applyWheelCalls++;
    st.applyWheelMsTotal += ms;
    st.applyWheelMs += (ms - st.applyWheelMs) * 0.02;
  }

  /**
   * Material landing (from particles). Adds `volume` m^3: a single piece (`radius` <= one cell) lands as a speck in
   * the 4 nearest cells, larger radii spread with a gaussian kernel of ~`radius`.
   * 'dirt' → loose soil, 'gravel' → gravel layer; 'grass', 'dust' and 'water' add nothing.
   */
  deposit(x: number, z: number, volume: number, kind: MaterialKind, radius: number = this.cell): void {
    if (!(volume > 0) || volume === Infinity) return;
    if (kind !== 'dirt' && kind !== 'gravel') return;
    const st = this.stats;
    st.depositedVolume += volume;
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      st.lostVolume += volume;
      return;
    }
    const cell = this.cell;
    // clamp into the garden: whatever hits the fence piles up along it
    if (x < this.minX + cell * 0.5) x = this.minX + cell * 0.5;
    else if (x > this.maxX - cell * 0.5) x = this.maxX - cell * 0.5;
    if (z < this.minZ + cell * 0.5) z = this.minZ + cell * 0.5;
    else if (z > this.maxZ - cell * 0.5) z = this.maxZ - cell * 0.5;
    const layer = kind === 'gravel' ? this.gravel : this.loose;
    const H = this.height;
    if (!(radius > cell)) {
      // a crumb / clod / stone (Particles land single pieces): it stays where it fell, as a visible speck
      // (bilinear into the 4 nearest cells) instead of being smeared into a sub-millimetre film
      let fx = (x - this.minX) / cell - 0.5;
      let fz = (z - this.minZ) / cell - 0.5;
      if (!(fx > 0)) fx = 0;
      else if (fx > this.nx - 1.001) fx = this.nx - 1.001;
      if (!(fz > 0)) fz = 0;
      else if (fz > this.nz - 1.001) fz = this.nz - 1.001;
      const i = fx | 0;
      const j = fz | 0;
      const tx = fx - i;
      const tz = fz - j;
      const h = volume / (cell * cell);
      const k = j * this.nx + i;
      const a = h * (1 - tx) * (1 - tz);
      const b = h * tx * (1 - tz);
      const c = h * (1 - tx) * tz;
      const d = h * tx * tz;
      layer[k] += a;
      H[k] += a;
      layer[k + 1] += b;
      H[k + 1] += b;
      layer[k + this.nx] += c;
      H[k + this.nx] += c;
      layer[k + this.nx + 1] += d;
      H[k + this.nx + 1] += d;
      this.tiles.mark(i, j, i + 2, j + 2, true);
      this.tiles.activateRelax(i, j, i + 2, j + 2, this.time + 1);
      this.version++;
      return;
    }
    let r = radius;
    if (r > 0.3) r = 0.3;
    const sigma = Math.max(cell * 0.6, r * 0.5);
    const ext = Math.min(12, Math.ceil((2 * sigma) / cell));
    const fx = (x - this.minX) / cell - 0.5;
    const fz = (z - this.minZ) / cell - 0.5;
    const ci = Math.round(fx);
    const cj = Math.round(fz);
    const i0 = Math.max(0, ci - ext);
    const i1 = Math.min(this.nx - 1, ci + ext);
    const j0 = Math.max(0, cj - ext);
    const j1 = Math.min(this.nz - 1, cj + ext);
    const inv2s2 = 1 / (2 * (sigma / cell) * (sigma / cell));
    let sum = 0;
    for (let j = j0; j <= j1; j++) {
      const dz = j - fz;
      for (let i = i0; i <= i1; i++) {
        const dx = i - fx;
        sum += Math.exp(-(dx * dx + dz * dz) * inv2s2);
      }
    }
    if (!(sum > 0)) sum = 1;
    const h0 = volume / (cell * cell * sum);
    for (let j = j0; j <= j1; j++) {
      const dz = j - fz;
      const row = j * this.nx;
      for (let i = i0; i <= i1; i++) {
        const dx = i - fx;
        const a = h0 * Math.exp(-(dx * dx + dz * dz) * inv2s2);
        layer[row + i] += a;
        H[row + i] += a;
      }
    }
    this.tiles.mark(i0, j0, i1 + 1, j1 + 1, true);
    this.tiles.activateRelax(i0, j0, i1 + 1, j1 + 1, this.time + 1);
    this.version++;
  }

  /** Per-tick slow processes (slope relaxation, grass recovery, drying) on active tiles, budgeted. */
  tick(dt: number): void {
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;
    const t0 = performance.now();
    this.time += dt;
    const P = this.params;
    this.slow.relaxStep(P.relaxTilesPerTick);
    this.slow.slowStep(P.slowTilesPerTick);
    this.deformer.idle(dt);
    if (this.tiles.watchHit && this.time - this.lastFlood >= PUDDLE_REFRESH) this.floodPuddles();
    const ms = performance.now() - t0;
    const st = this.stats;
    st.tickMsTotal += ms;
    st.tickMs += (ms - st.tickMs) * 0.02;
    if (ms > st.tickMsMax) st.tickMsMax = ms;
    st.relaxTiles = this.tiles.relax.length;
    st.slowTiles = this.tiles.slow.length;
  }

  resetStats(): void {
    const st = this.stats;
    st.ejectaEvents = 0;
    st.applyWheelCalls = 0;
    st.applyWheelMs = 0;
    st.tickMs = 0;
    st.tickMsMax = 0;
    st.applyWheelMsTotal = 0;
    st.tickMsTotal = 0;
  }

  /**
   * Debug: volume bookkeeping over the whole grid (~5 ms). `residual` should be ~0: net height change equals
   * deposited - ejected - compacted - carried on tyres (- lost).
   */
  volumeBalance(): {
    net: number; deposited: number; ejected: number; compacted: number; carried: number; inFlight: number; residual: number;
  } {
    let s = 0;
    const H = this.height;
    const B = this.base;
    for (let k = 0; k < H.length; k++) s += H[k] - B[k];
    const a = this.cell * this.cell;
    const st = this.stats;
    const net = s * a;
    let carried = 0;
    for (let i = 0; i < this.tyreMud.length; i++) carried += this.tyreMud[i];
    return {
      net,
      deposited: st.depositedVolume,
      ejected: st.ejectedVolume,
      compacted: st.compactedVolume,
      carried,
      inFlight: st.ejectedVolume - st.depositedVolume,
      residual: net - (st.depositedVolume - st.lostVolume - st.ejectedVolume - st.compactedVolume - carried),
    };
  }

  // ---- dirty tracking ---------------------------------------------------------------------------

  /** Mark a cell rect [i0,i1) x [j0,j1) as changed (GPU re-upload) and as differing from pristine. */
  markDirty(i0: number, j0: number, i1: number, j1: number): void {
    this.tiles.mark(i0 | 0, j0 | 0, Math.ceil(i1), Math.ceil(j1), true);
  }

  /**
   * Returns and clears the changed regions since the last call (consumer: GroundTextures). Several rectangles
   * (16-cell tile granularity, merged into runs) instead of one huge union; fresh objects, safe to keep.
   */
  takeDirtyRects(): DirtyRect[] {
    return this.tiles.takeRects();
  }

  // ---- persistence -----------------------------------------------------------------------------

  /** Named fields that make up the persistent state. */
  persistentFields(): Record<string, Float32Array> {
    return {
      height: this.height, grass: this.grass, grassFlat: this.grassFlat, flatDirX: this.flatDirX,
      flatDirZ: this.flatDirZ, gravel: this.gravel, loose: this.loose, compaction: this.compaction,
    };
  }

  /** Pristine reference for each persistent field (null = all zeros). Same keys as persistentFields(). */
  pristineFields(): Record<string, Float32Array | null> {
    return {
      height: this.base, grass: this.grass0, grassFlat: null, flatDirX: null, flatDirZ: null,
      gravel: this.gravel0, loose: this.loose0, compaction: this.compaction0,
    };
  }

  /** Tile size (cells) of `tiles.touched` (persistence stores touched tiles only). */
  get tileSize(): number {
    return TILE;
  }

  /** @internal used by the wheel deformer to probe the surface at the patch. */
  probe(x: number, z: number): SurfaceSample {
    return this.sampleComposition(x, z, this.tmpSample);
  }
}

function lerp4(f: Float32Array, k: number, nx: number, tx: number, tz: number): number {
  const a = f[k];
  const b = f[k + 1];
  const c = f[k + nx];
  const d = f[k + nx + 1];
  return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
}

const _n = new THREE.Vector3();
