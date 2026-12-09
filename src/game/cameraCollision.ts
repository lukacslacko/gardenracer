// Camera collision world: the authored garden (layout OBSTACLES + FENCE + live ground height) reduced to simple
// primitives the camera can sweep against. Used to keep the chase/orbit camera out of the fence, trunks, the shed,
// rocks, bushes, the spruce's low branches and the flower bed's tall plants, and for line-of-sight checks of the
// "standing" spectator. Allocation-free queries.
// Owner: camera-input-hud.
import * as THREE from 'three';
import { WORLD } from '../core/config';
import { clamp, smoothstep } from '../core/math';
import type { GroundSim } from '../ground/GroundSim';
import { BUSH_KINDS } from '../world/Bushes';
import { FENCE, FLOWER_BED, OBSTACLES } from '../world/layout';

/** horizontal clearance kept from dome obstacles (m) */
const CAM_MARGIN = 0.32;
/** bushes: clearance kept from the visual foliage envelope (m) */
const BUSH_MARGIN = 0.22;
/**
 * flower bed (world/Planting.ts): plant tops by depth — foxgloves / cosmos up to ~1.3 m along the fence, daisies and
 * lavender in the middle, low hostas / tulips at the front. The follow cams ride over them (soft lift) instead of
 * pushing their lens into the flower cards.
 */
const BED_BACK_TOP = 1.2;
const BED_FRONT_TOP = 0.45;

interface ColPrim {
  id: string;
  box: boolean;
  x: number;
  z: number;
  /** cylinder radius (box: unused) */
  r: number;
  /** box half extents + yaw basis */
  hx: number;
  hz: number;
  c: number;
  s: number;
  y0: number;
  y1: number;
  /** blocks line of sight / pulls the camera in (thin poles only push the camera out, they never pull it in) */
  occluder: boolean;
  soft: boolean;
  /**
   * low / soft obstacles (bushes, rocks): the camera rises over them like terrain (smooth dome height field)
   * instead of being pushed sideways — the car can drive into a bush, so a hard shape would make the camera pop.
   */
  dome: boolean;
  /** dome: full-height radius and outer radius (incl. camera margin) */
  r0: number;
  r1: number;
  /**
   * bushes: the dome is the foliage ellipsoid (centre height cy, top y1, horizontal radius r1 incl. margin) instead of
   * the smoothstep mound used for rocks — leaf cards stand out to the bush's equator, so a smooth mound that tapers
   * from the middle let the camera sit inside the leaves.
   */
  ell: boolean;
  cy: number;
  /**
   * foliage the camera keeps out of sideways (swing / pull-in, line of sight) but never rises over: the spruce's skirt
   * of low branches (a 7 m tree — lifting over it would only put the lens into higher branches)
   */
  noLift: boolean;
}

/** Result scratch of a sweep: t (0..1 along the segment) of the first hit, 1 = free. */
export interface SweepHit {
  t: number;
  id: string;
  /** the first hit is a soft dome (bush / rock) */
  dome?: boolean;
}

export class CameraCollision {
  readonly prims: ColPrim[] = [];
  /** fence top (absolute y, conservative) */
  readonly fenceTop: number;

  constructor(private readonly ground: GroundSim) {
    for (const o of OBSTACLES) {
      const base = ground.heightAt(o.x, o.z);
      if (o.shape === 'box') {
        const rot = o.rotY ?? 0;
        this.prims.push({
          id: o.id, box: true, x: o.x, z: o.z, r: 0,
          // roof overhang + gutter
          hx: (o.halfX ?? 1) + 0.18, hz: (o.halfZ ?? 1) + 0.18,
          c: Math.cos(rot), s: Math.sin(rot),
          y0: base - 0.5, y1: base + o.height + 0.25, occluder: true, soft: false, dome: false, r0: 0, r1: 0,
          ell: false, cy: 0, noLift: false,
        });
        continue;
      }
      let r = o.radius;
      let y1 = base + o.height;
      let occluder = true;
      let dome = false;
      let ell = false;
      let r0 = 0;
      let r1 = 0;
      let cy = 0;
      switch (o.kind) {
        case 'tree':
          // trunk (+ bark / root flare); canopy foliage is see-through enough — except a conifer's skirt of low
          // branches (world/Trees.ts whorls: from 0.75 m up, drooping, ~canopyRadius long at the bottom)
          r = o.radius + 0.06;
          y1 = base + o.height * 0.6;
          if (o.id === 'spruce' || o.variant === 4) {
            const sr = (o.canopyRadius ?? 1.7) * 0.9 + 0.1;
            this.prims.push({
              id: `${o.id}-skirt`, box: false, x: o.x, z: o.z, r: sr, hx: 0, hz: 0, c: 1, s: 0,
              y0: base - 0.5, y1: base + 2.2, occluder: true, soft: true, dome: true, r0: sr, r1: sr + 0.15,
              ell: true, cy: base + 0.3, noLift: true,
            });
          }
          break;
        case 'lamp':
          r = Math.max(o.radius, 0.07);
          occluder = false;
          break;
        case 'bush': {
          // the *visual* foliage (world/Bushes.ts): leaf cards centred on a lumpy ellipsoid out to ~1.3 R (lump 1.2 x
          // jitter 1.08) and up to ~1.15 H, each 0.3-0.55 m across. The physics radius R is far inside the leaves.
          // Hydrangeas carry big flower-head cards that stand out further (~1.5 R).
          const R = o.canopyRadius ?? o.radius;
          const hyd = (BUSH_KINDS[o.variant] ?? '').startsWith('hyd');
          r = R * (hyd ? 1.5 : 1.28) + 0.1;
          y1 = base + o.height * 1.12 + 0.08;
          cy = base + o.height * 0.48;
          dome = true;
          ell = true;
          r0 = r;
          r1 = r + BUSH_MARGIN;
          break;
        }
        case 'rock':
          r = o.radius * 1.05;
          y1 = base + o.height + 0.04;
          dome = true;
          break;
      }
      if (dome && !ell) {
        r0 = r * 0.5;
        r1 = r + CAM_MARGIN;
      }
      this.prims.push({
        id: o.id, box: false, x: o.x, z: o.z, r, hx: 0, hz: 0, c: 1, s: 0,
        y0: base - 0.5, y1, occluder, soft: !!o.soft, dome, r0, r1, ell, cy, noLift: false,
      });
    }
    let top = 0;
    for (const f of FENCE) top = Math.max(top, f.height);
    this.fenceTop = top + 0.12;
  }

  /**
   * Sweep a sphere of radius `m` from A to B (A is assumed free, e.g. the car). Returns the first-hit fraction in
   * `out.t` (1 = free). Primitives that already contain A are ignored (the car is inside a bush, ...).
   * `occludersOnly`: ignore thin poles (used for pull-in and line of sight).
   */
  sweep(
    ax: number, ay: number, az: number, bx: number, by: number, bz: number,
    m: number, out: SweepHit, occludersOnly = true, withFence = true, includeDomes = false,
  ): SweepHit {
    out.t = 1;
    out.id = '';
    out.dome = false;
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    for (let i = 0; i < this.prims.length; i++) {
      const p = this.prims[i];
      if (occludersOnly && !p.occluder) continue;
      if (p.dome && !includeDomes) continue;
      // vertical slab interval
      const ylo = p.y0 - m;
      const yhi = p.y1 + m;
      let s0: number;
      let s1: number;
      if (Math.abs(dy) < 1e-9) {
        if (ay < ylo || ay > yhi) continue;
        s0 = -Infinity;
        s1 = Infinity;
      } else {
        const ta = (ylo - ay) / dy;
        const tb = (yhi - ay) / dy;
        s0 = Math.min(ta, tb);
        s1 = Math.max(ta, tb);
      }
      let t0: number;
      let t1: number;
      if (p.box) {
        // box local frame (rotation about Y by rotY: local x = c*dx - s*dz ... matches three.js rotation.y)
        const lx = (ax - p.x) * p.c - (az - p.z) * p.s;
        const lz = (ax - p.x) * p.s + (az - p.z) * p.c;
        const ldx = dx * p.c - dz * p.s;
        const ldz = dx * p.s + dz * p.c;
        const ex = p.hx + m;
        const ez = p.hz + m;
        t0 = -Infinity;
        t1 = Infinity;
        if (Math.abs(ldx) < 1e-9) {
          if (lx < -ex || lx > ex) continue;
        } else {
          const ta = (-ex - lx) / ldx;
          const tb = (ex - lx) / ldx;
          t0 = Math.max(t0, Math.min(ta, tb));
          t1 = Math.min(t1, Math.max(ta, tb));
        }
        if (Math.abs(ldz) < 1e-9) {
          if (lz < -ez || lz > ez) continue;
        } else {
          const ta = (-ez - lz) / ldz;
          const tb = (ez - lz) / ldz;
          t0 = Math.max(t0, Math.min(ta, tb));
          t1 = Math.min(t1, Math.max(ta, tb));
        }
        if (t0 > t1) continue;
      } else {
        const R = p.r + m;
        const fx = ax - p.x;
        const fz = az - p.z;
        const a = dx * dx + dz * dz;
        const c = fx * fx + fz * fz - R * R;
        if (a < 1e-12) {
          if (c > 0) continue;
          t0 = -Infinity;
          t1 = Infinity;
        } else {
          const b = 2 * (fx * dx + fz * dz);
          const disc = b * b - 4 * a * c;
          if (disc <= 0) continue;
          const sq = Math.sqrt(disc);
          t0 = (-b - sq) / (2 * a);
          t1 = (-b + sq) / (2 * a);
        }
      }
      const lo = Math.max(t0, s0);
      const hi = Math.min(t1, s1);
      if (lo > hi) continue;
      if (lo <= 0) continue; // start inside: cannot help, ignore
      if (lo < out.t) {
        out.t = lo;
        out.id = p.id;
        out.dome = p.dome;
      }
    }
    if (withFence) {
      // stay inside the fence rectangle unless above the fence top
      const x0 = WORLD.minX + m;
      const x1 = WORLD.maxX - m;
      const z0 = WORLD.minZ + m;
      const z1 = WORLD.maxZ - m;
      let te = 1;
      if (dx > 1e-9) te = Math.min(te, (x1 - ax) / dx);
      else if (dx < -1e-9) te = Math.min(te, (x0 - ax) / dx);
      if (dz > 1e-9) te = Math.min(te, (z1 - az) / dz);
      else if (dz < -1e-9) te = Math.min(te, (z0 - az) / dz);
      if (te < out.t) {
        const ye = ay + dy * Math.max(te, 0);
        const groundTop = this.fenceTop + this.ground.heightAt(clamp(ax + dx * te, WORLD.minX, WORLD.maxX), clamp(az + dz * te, WORLD.minZ, WORLD.maxZ));
        if (ye < groundTop + m) {
          out.t = Math.max(0, te);
          out.id = 'fence';
          out.dome = false;
        }
      }
    }
    return out;
  }

  /**
   * true if the straight line A-B is blocked by an occluder (trunks, shed, bushes, rocks). `m` (m) also counts near
   * misses (a trunk right next to the line of sight still fills the middle of a zoomed view).
   */
  blocked(ax: number, ay: number, az: number, bx: number, by: number, bz: number, m = 0): boolean {
    this.sweep(ax, ay, az, bx, by, bz, m, _hit, true, false, true);
    return _hit.t < 0.97;
  }

  /**
   * Push a point out of every primitive (incl. thin poles) and keep it inside the fence (unless above it), `fenceM`
   * (default m) from the boards. Returns true if it moved. Horizontal push only (the ground is handled by the caller).
   */
  pushOut(p: THREE.Vector3, m: number, fenceM = m): boolean {
    let moved = false;
    for (let i = 0; i < this.prims.length; i++) {
      const q = this.prims[i];
      if (q.dome) continue;
      if (p.y < q.y0 - m || p.y > q.y1 + m) continue;
      if (q.box) {
        const dx = p.x - q.x;
        const dz = p.z - q.z;
        const lx = dx * q.c - dz * q.s;
        const lz = dx * q.s + dz * q.c;
        const ex = q.hx + m;
        const ez = q.hz + m;
        if (Math.abs(lx) >= ex || Math.abs(lz) >= ez) continue;
        let nlx = lx;
        let nlz = lz;
        if (ex - Math.abs(lx) < ez - Math.abs(lz)) nlx = Math.sign(lx || 1) * ex;
        else nlz = Math.sign(lz || 1) * ez;
        // back to world (inverse rotation)
        p.x = q.x + nlx * q.c + nlz * q.s;
        p.z = q.z - nlx * q.s + nlz * q.c;
        moved = true;
      } else {
        const R = q.r + m;
        const dx = p.x - q.x;
        const dz = p.z - q.z;
        const d2 = dx * dx + dz * dz;
        if (d2 >= R * R) continue;
        const d = Math.sqrt(d2);
        if (d < 1e-6) {
          p.x = q.x + R;
        } else {
          p.x = q.x + (dx / d) * R;
          p.z = q.z + (dz / d) * R;
        }
        moved = true;
      }
    }
    const gy = this.fenceTop + this.ground.heightAt(clamp(p.x, WORLD.minX, WORLD.maxX), clamp(p.z, WORLD.minZ, WORLD.maxZ));
    if (p.y < gy + m) {
      const nx = clamp(p.x, WORLD.minX + fenceM, WORLD.maxX - fenceM);
      const nz = clamp(p.z, WORLD.minZ + fenceM, WORLD.maxZ - fenceM);
      if (nx !== p.x || nz !== p.z) {
        p.x = nx;
        p.z = nz;
        moved = true;
      }
    }
    return moved;
  }

  /** Ground height, clamped to the simulated area. */
  groundAt(x: number, z: number): number {
    return this.ground.heightAt(clamp(x, WORLD.minX, WORLD.maxX), clamp(z, WORLD.minZ, WORLD.maxZ));
  }

  /** Top of the "soft terrain" at (x, z): ground, raised smoothly over bushes, rocks and the flower bed's plants. */
  terrainTop(x: number, z: number): number {
    const g = this.groundAt(x, z);
    let top = g;
    // flower bed along the north fence: tall at the back, low at the front, fading out just past its edges
    const fb = FLOWER_BED;
    if (x > fb.x0 - 0.3 && x < fb.x1 + 0.3 && z < fb.z1 + 0.3) {
      const depth = clamp((z - fb.z0) / (fb.z1 - fb.z0), 0, 1);
      const edge = (1 - smoothstep(fb.z1 - 0.05, fb.z1 + 0.3, z)) * smoothstep(fb.x0 - 0.3, fb.x0 + 0.05, x) * (1 - smoothstep(fb.x1 - 0.05, fb.x1 + 0.3, x));
      const h = BED_BACK_TOP + (BED_FRONT_TOP - BED_BACK_TOP) * smoothstep(0.15, 0.85, depth);
      top = g + h * edge;
    }
    for (let i = 0; i < this.prims.length; i++) {
      const q = this.prims[i];
      if (!q.dome || q.noLift) continue;
      const dx = x - q.x;
      const dz = z - q.z;
      const d2 = dx * dx + dz * dz;
      if (d2 >= q.r1 * q.r1) continue;
      let y: number;
      if (q.ell) {
        // foliage ellipsoid (radius r1 incl. margin) over a skirt down to the ground
        y = q.cy + (q.y1 - q.cy) * Math.sqrt(1 - d2 / (q.r1 * q.r1));
      } else {
        const d = Math.sqrt(d2);
        const t = d <= q.r0 ? 1 : 1 - (d - q.r0) / (q.r1 - q.r0);
        const k = t * t * (3 - 2 * t);
        y = q.y0 + 0.5 + (q.y1 - q.y0 - 0.5) * k;
      }
      if (y > top) top = y;
    }
    return top;
  }

  /**
   * Highest foliage top (bushes; absolute y) whose lift envelope contains (x, z) grown by `m`, or -Infinity. Used to
   * put a camera boxed in between foliage and the fence over the bush instead of under its canopy.
   */
  foliageCapAt(x: number, z: number, m = 0): number {
    let top = -Infinity;
    for (let i = 0; i < this.prims.length; i++) {
      const q = this.prims[i];
      if (!q.ell || q.noLift) continue;
      const rr = q.r1 + m;
      const dx = x - q.x;
      const dz = z - q.z;
      if (dx * dx + dz * dz < rr * rr && q.y1 > top) top = q.y1;
    }
    return top;
  }

  /**
   * true if a trunk nearer than the target stands within `halfAngle` (rad, horizontal) of the line of sight from the
   * eye to (px, py, pz) — at a telephoto spectator FOV such a trunk is a pillar through the middle of the frame even
   * when it does not hide the car itself. Foliage (bushes, the spruce's low branches) counts too when it is in the
   * foreground (nearer than 60 % of the way): a bush close to the lens covers a big part of the picture.
   */
  trunkInView(ex: number, ey: number, ez: number, px: number, py: number, pz: number, halfAngle: number): boolean {
    const dx = px - ex;
    const dz = pz - ez;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.5) return false;
    const a0 = Math.atan2(dx, dz);
    for (let i = 0; i < this.prims.length; i++) {
      const q = this.prims[i];
      if (!q.occluder || q.box || (q.dome && !q.ell)) continue;
      const tx = q.x - ex;
      const tz = q.z - ez;
      const td = Math.hypot(tx, tz);
      if (td <= q.r + 0.05 || td > (q.ell ? 0.6 * dist : dist - 0.3)) continue;
      // height of the line of sight where it passes the trunk: below the trunk top?
      const ly = ey + ((py - ey) * td) / dist;
      if (ly > q.y1 || ly < q.y0) continue;
      let da = Math.abs(Math.atan2(tx, tz) - a0);
      if (da > Math.PI) da = 2 * Math.PI - da;
      if (da - Math.asin(Math.min(1, q.r / td)) < halfAngle) return true;
    }
    return false;
  }

  /**
   * true if (x, y, z) lies inside a bush's foliage envelope grown by `m` (m). With a pivot (px, pz): the spruce's skirt
   * is ignored while the pivot (the car) is under it — the camera cannot get out of those branches then anyway.
   */
  inFoliage(x: number, y: number, z: number, m = 0, px = NaN, pz = NaN): boolean {
    for (let i = 0; i < this.prims.length; i++) {
      const q = this.prims[i];
      if (!q.ell) continue;
      const rr = q.r + m;
      if (q.noLift && (px - q.x) * (px - q.x) + (pz - q.z) * (pz - q.z) < q.r * q.r) continue;
      const dx = x - q.x;
      const dz = z - q.z;
      const d2 = dx * dx + dz * dz;
      if (d2 >= rr * rr) continue;
      const ry = q.y1 - q.cy + m;
      const ey = (y - q.cy) / ry;
      if (y < q.cy || d2 / (rr * rr) + ey * ey < 1) return true;
    }
    return false;
  }
}

const _hit: SweepHit = { t: 1, id: '', dome: false };
