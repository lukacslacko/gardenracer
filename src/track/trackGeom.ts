// Pure 2D track geometry shared by the store, lap timer, editor and 3D markers (no three.js, no DOM).
// Map/world convention: x east (right), z south (down on the map). Gate sides: cross2(a, b, p).
import { WORLD } from '../core/config';
import { cross2, distToSegment } from '../core/math';
import type { Gate, GateEndpoint, TrackDef } from '../core/types';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import {
  DIRT_PATCH, FENCE, FLOWER_BED, GRAVEL_AREA, GRAVEL_PATH, GRAVEL_PATH_HALF_WIDTH, JUMP, MAP_OBSTACLES, OBSTACLE_BY_ID, OBSTACLES, PUDDLES, VEG_PATCH,
  type Obstacle,
} from '../world/layout';

/** Body width of the car (m) — the narrowest passage a gate may have. */
export const CAR_WIDTH = DEFAULT_SPEC.body.width;
/** Comfortable passage width (m): below this a gate is flagged as tight. */
export const TIGHT_WIDTH = CAR_WIDTH * 1.7;
/**
 * Passage widths (m) above which a gate stops meaning "go through this gap": a warning above WIDE_WIDTH (~12 car
 * widths; the garden's natural passages — fence to tree, lamp to lamp, rock to bush — are 1.5 to 4.7 m), a problem
 * above MAX_GATE_WIDTH (a line across half the lawn).
 */
export const WIDE_WIDTH = 5;
export const MAX_GATE_WIDTH = 8;

/** How a passage width reads: too narrow for the car, tight, fine, wide (warning) or far too wide (problem). */
export function gapClass(width: number): 'blocked' | 'tight' | 'ok' | 'wide' | 'toowide' {
  if (width < CAR_WIDTH + 0.04) return 'blocked';
  if (width < TIGHT_WIDTH) return 'tight';
  if (width > MAX_GATE_WIDTH) return 'toowide';
  if (width > WIDE_WIDTH) return 'wide';
  return 'ok';
}
/** Inner face of the fence (fence boards are FENCE thickness wide, centred on the garden rectangle). */
export const FENCE_INSET = (FENCE[0]?.thickness ?? 0.05) / 2;
export const FENCE_ANCHOR = 'fence';

/** Gate with editor metadata (extra JSON fields are harmless for other modules). */
export interface TrackGate extends Gate {
  /** direction was inferred automatically and follows layout changes until the user flips it */
  autoDir?: boolean;
}

export interface Interval {
  t0: number;
  t1: number;
}

export interface GateOpening {
  /** main passage along a->b in [0, 1] (largest interval free of hard bodies) */
  t0: number;
  t1: number;
  /** width of the main passage (m) */
  width: number;
  /** width of the largest passage that also avoids soft bodies (bushes) */
  clearWidth: number;
  /** gate length a-b (m) */
  length: number;
  /** obstacles (not anchors) whose body lies on the gate line */
  blockers: Obstacle[];
  /** the gate lies along the fence (never far enough from it for the car to drive through) */
  alongFence?: boolean;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function obstacleLabel(id: string | undefined): string {
  if (!id) return 'Free point';
  if (id === FENCE_ANCHOR) return 'Fence';
  return OBSTACLE_BY_ID.get(id)?.name ?? id;
}

/** Short description of a spot in the garden ("over the jump", "by the puddle", "near Old oak"). */
export function placeName(x: number, z: number): string {
  const inEllipse = (cx: number, cz: number, rx: number, rz: number, k = 1) => ((x - cx) / (rx * k)) ** 2 + ((z - cz) / (rz * k)) ** 2 < 1;
  if (inEllipse(JUMP.x, JUMP.z, JUMP.rx, JUMP.rz, 1.25)) return 'over the jump';
  for (const p of PUDDLES) if (inEllipse(p.x, p.z, p.rx, p.rz, 1.5)) return 'by the puddle';
  const inRect = (r: { x0: number; x1: number; z0: number; z1: number }) => x > r.x0 && x < r.x1 && z > r.z0 && z < r.z1;
  if (inRect(VEG_PATCH)) return 'in the vegetable patch';
  if (inRect(FLOWER_BED)) return 'on the flower bed';
  if (inRect(GRAVEL_AREA)) return 'on the patio gravel';
  for (let i = 0; i + 1 < GRAVEL_PATH.length; i++) {
    const a = GRAVEL_PATH[i];
    const b = GRAVEL_PATH[i + 1];
    if (distToSegment(x, z, a[0], a[1], b[0], b[1]) < GRAVEL_PATH_HALF_WIDTH + 0.2) return 'across the gravel path';
  }
  let best: Obstacle | null = null;
  let bd = 2.5;
  for (const o of MAP_OBSTACLES) {
    const d = obstacleSurfaceDist(o, x, z);
    if (d < bd) {
      bd = d;
      best = o;
    }
  }
  if (best) return `by ${best.kind === 'tree' || best.kind === 'shed' ? 'the ' : ''}${best.kind === 'tree' ? best.name.toLowerCase().replace(/^old /, 'old ') : best.name}`;
  if (inEllipse(DIRT_PATCH.x, DIRT_PATCH.z, DIRT_PATCH.rx, DIRT_PATCH.rz)) return 'on the dirt patch';
  return 'on the lawn';
}

export function gateLabel(g: Gate): string {
  const fa = !g.a.anchor;
  const fb = !g.b.anchor;
  if (fa && fb) {
    const p = placeName((g.a.x + g.b.x) / 2, (g.a.z + g.b.z) / 2);
    return `Stakes ${p}`;
  }
  return `${fa ? 'Stake' : obstacleLabel(g.a.anchor)} ↔ ${fb ? 'stake' : obstacleLabel(g.b.anchor)}`;
}

/** Nearest point on the inner fence line. */
export function projectToFence(x: number, z: number): { x: number; z: number; dist: number } {
  const x0 = WORLD.minX + FENCE_INSET;
  const x1 = WORLD.maxX - FENCE_INSET;
  const z0 = WORLD.minZ + FENCE_INSET;
  const z1 = WORLD.maxZ - FENCE_INSET;
  const cx = Math.min(Math.max(x, x0), x1);
  const cz = Math.min(Math.max(z, z0), z1);
  const dW = cx - x0;
  const dE = x1 - cx;
  const dN = cz - z0;
  const dS = z1 - cz;
  const m = Math.min(dW, dE, dN, dS);
  let px = cx;
  let pz = cz;
  if (m === dW) px = x0;
  else if (m === dE) px = x1;
  else if (m === dN) pz = z0;
  else pz = z1;
  return { x: px, z: pz, dist: Math.hypot(x - px, z - pz) };
}

/** Keep a point inside the garden (on or inside the fence). */
export function clampToGarden(x: number, z: number, out: { x: number; z: number }): void {
  out.x = Math.min(Math.max(x, WORLD.minX + FENCE_INSET), WORLD.maxX - FENCE_INSET);
  out.z = Math.min(Math.max(z, WORLD.minZ + FENCE_INSET), WORLD.maxZ - FENCE_INSET);
}

/** Update an endpoint's coordinates from its anchor (obstacle centre / fence line). Unknown anchors become free. */
export function resolveEndpoint(ep: GateEndpoint): GateEndpoint {
  if (!ep.anchor) return ep;
  if (ep.anchor === FENCE_ANCHOR) {
    const p = projectToFence(ep.x, ep.z);
    ep.x = p.x;
    ep.z = p.z;
    return ep;
  }
  const o = OBSTACLE_BY_ID.get(ep.anchor);
  if (o) {
    ep.x = o.x;
    ep.z = o.z;
  } else delete ep.anchor;
  return ep;
}

/** Distance from (x, z) to the surface of an obstacle's collision body (negative inside). */
export function obstacleSurfaceDist(o: Obstacle, x: number, z: number): number {
  if (o.shape === 'box') {
    const r = o.rotY ?? 0;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const dx = x - o.x;
    const dz = z - o.z;
    // inverse of three.js rotation.y: local = R(-r) * world
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    const qx = Math.abs(lx) - (o.halfX ?? o.radius);
    const qz = Math.abs(lz) - (o.halfZ ?? o.radius);
    const ox = Math.max(qx, 0);
    const oz = Math.max(qz, 0);
    return Math.hypot(ox, oz) + Math.min(Math.max(qx, qz), 0);
  }
  return Math.hypot(x - o.x, z - o.z) - o.radius;
}

/** Interval of the segment a->b (t in [0,1]) covered by the obstacle body inflated by `pad`, or null. */
export function obstacleHit(o: Obstacle, ax: number, az: number, bx: number, bz: number, pad = 0): Interval | null {
  const dx = bx - ax;
  const dz = bz - az;
  if (o.shape === 'box') {
    const r = o.rotY ?? 0;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const px = ax - o.x;
    const pz = az - o.z;
    const lx = px * c - pz * s;
    const lz = px * s + pz * c;
    const ldx = dx * c - dz * s;
    const ldz = dx * s + dz * c;
    const hx = (o.halfX ?? o.radius) + pad;
    const hz = (o.halfZ ?? o.radius) + pad;
    let t0 = -Infinity;
    let t1 = Infinity;
    const slab = (p: number, d: number, h: number): boolean => {
      if (Math.abs(d) < 1e-9) return Math.abs(p) <= h;
      let u0 = (-h - p) / d;
      let u1 = (h - p) / d;
      if (u0 > u1) [u0, u1] = [u1, u0];
      t0 = Math.max(t0, u0);
      t1 = Math.min(t1, u1);
      return t0 <= t1;
    };
    if (!slab(lx, ldx, hx) || !slab(lz, ldz, hz)) return null;
    if (t1 < 0 || t0 > 1) return null;
    return { t0: clamp01(t0), t1: clamp01(t1) };
  }
  const R = o.radius + pad;
  const fx = ax - o.x;
  const fz = az - o.z;
  const A = dx * dx + dz * dz;
  if (A < 1e-12) return null;
  const B = 2 * (fx * dx + fz * dz);
  const C = fx * fx + fz * fz - R * R;
  const disc = B * B - 4 * A * C;
  if (disc <= 0) return null;
  const sq = Math.sqrt(disc);
  const t0 = (-B - sq) / (2 * A);
  const t1 = (-B + sq) / (2 * A);
  if (t1 < 0 || t0 > 1) return null;
  return { t0: clamp01(t0), t1: clamp01(t1) };
}

function freeIntervals(covered: Interval[]): Interval[] {
  covered.sort((p, q) => p.t0 - q.t0);
  const out: Interval[] = [];
  let cur = 0;
  for (const c of covered) {
    if (c.t0 > cur) out.push({ t0: cur, t1: c.t0 });
    cur = Math.max(cur, c.t1);
  }
  if (cur < 1) out.push({ t0: cur, t1: 1 });
  return out;
}

/**
 * Parameter interval [t0, t1] of the segment a->b inside the garden rectangle shrunk by `inset` (Liang-Barsky), or
 * null when it stays outside. `out` receives the interval.
 */
function clipToGarden(ax: number, az: number, bx: number, bz: number, inset: number, out: Interval): Interval | null {
  const dx = bx - ax;
  const dz = bz - az;
  let t0 = 0;
  let t1 = 1;
  const edge = (p: number, q: number): boolean => {
    // p * t <= q must hold
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    !edge(-dx, ax - (WORLD.minX + inset)) ||
    !edge(dx, WORLD.maxX - inset - ax) ||
    !edge(-dz, az - (WORLD.minZ + inset)) ||
    !edge(dz, WORLD.maxZ - inset - az)
  ) {
    return null;
  }
  if (t1 <= t0) return null;
  out.t0 = t0;
  out.t1 = t1;
  return out;
}

/** Analyse the passage a gate leaves for the car (obstacle bodies, anchors, fence). */
export function gateOpening(g: Gate): GateOpening {
  const ax = g.a.x;
  const az = g.a.z;
  const bx = g.b.x;
  const bz = g.b.z;
  const length = Math.hypot(bx - ax, bz - az);
  const hard: Interval[] = [];
  const all: Interval[] = [];
  const blockers: Obstacle[] = [];
  for (const o of OBSTACLES) {
    const hit = obstacleHit(o, ax, az, bx, bz);
    if (!hit) continue;
    all.push(hit);
    if (!o.soft) hard.push({ t0: hit.t0, t1: hit.t1 });
    if (o.id !== g.a.anchor && o.id !== g.b.anchor) blockers.push(o);
  }
  // The fence is a body like any other: the parts of the gate beyond its inner face are covered. And the car's centre
  // never gets closer to the boards than half its width, so a gate that never gets that far into the garden (both
  // ends on the same fence side, a line hugging the fence) cannot be driven through at all.
  let alongFence = false;
  const iv: Interval = { t0: 0, t1: 1 };
  if (length > 1e-6) {
    const reach = clipToGarden(ax, az, bx, bz, FENCE_INSET + CAR_WIDTH * 0.5, iv);
    if (!reach || (reach.t1 - reach.t0) * length < 0.01) {
      alongFence = true;
      hard.push({ t0: 0, t1: 1 });
      all.push({ t0: 0, t1: 1 });
    } else {
      // tolerance: endpoints anchored to the fence sit exactly on its inner face
      const inside = clipToGarden(ax, az, bx, bz, FENCE_INSET - 1e-4, iv);
      if (!inside) {
        hard.push({ t0: 0, t1: 1 });
        all.push({ t0: 0, t1: 1 });
      } else {
        const i0 = inside.t0;
        const i1 = inside.t1;
        if (i0 > 0) {
          hard.push({ t0: 0, t1: i0 });
          all.push({ t0: 0, t1: i0 });
        }
        if (i1 < 1) {
          hard.push({ t0: i1, t1: 1 });
          all.push({ t0: i1, t1: 1 });
        }
      }
    }
  }
  const best = (iv: Interval[]): Interval => {
    let b: Interval = { t0: 0.5, t1: 0.5 };
    for (const f of iv) if (f.t1 - f.t0 > b.t1 - b.t0) b = f;
    return b;
  };
  const main = best(freeIntervals(hard));
  const clear = best(freeIntervals(all));
  const out: GateOpening = {
    t0: main.t0,
    t1: main.t1,
    width: (main.t1 - main.t0) * length,
    clearWidth: (clear.t1 - clear.t0) * length,
    length,
    blockers,
  };
  if (alongFence) out.alongFence = true;
  return out;
}

export const gateMidX = (g: Gate) => (g.a.x + g.b.x) * 0.5;
export const gateMidZ = (g: Gate) => (g.a.z + g.b.z) * 0.5;

/** Centre of the drivable passage of a gate (better than the a-b midpoint for asymmetric anchors). */
export function passageCentre(g: Gate, out: { x: number; z: number }): { x: number; z: number } {
  const o = gateOpening(g);
  const t = (o.t0 + o.t1) * 0.5;
  out.x = g.a.x + (g.b.x - g.a.x) * t;
  out.z = g.a.z + (g.b.z - g.a.z) * t;
  return out;
}

/**
 * Direction for gate i inferred from its neighbours (travel heading = in + out unit vectors through the passage
 * centres). Returns 0 when ambiguous (fewer than 3 gates or crossing nearly parallel to the gate).
 */
export function inferDir(gates: Gate[], i: number): -1 | 0 | 1 {
  const n = gates.length;
  if (n < 3) return 0;
  const p = passageCentre(gates[(i - 1 + n) % n], { x: 0, z: 0 });
  const c = passageCentre(gates[i], { x: 0, z: 0 });
  const q = passageCentre(gates[(i + 1) % n], { x: 0, z: 0 });
  let ix = c.x - p.x;
  let iz = c.z - p.z;
  let ox = q.x - c.x;
  let oz = q.z - c.z;
  const li = Math.hypot(ix, iz) || 1;
  const lo = Math.hypot(ox, oz) || 1;
  ix /= li;
  iz /= li;
  ox /= lo;
  oz /= lo;
  const dx = ix + ox;
  const dz = iz + oz;
  const g = gates[i];
  const ex = g.b.x - g.a.x;
  const ez = g.b.z - g.a.z;
  const le = Math.hypot(ex, ez) || 1;
  const ld = Math.hypot(dx, dz);
  if (ld < 0.2) return 0;
  // moving along d changes cross2 by (b-a) x d
  const cr = (ex * dz - ez * dx) / (le * ld);
  if (Math.abs(cr) < 0.25) return 0;
  return cr > 0 ? 1 : -1;
}

/** Re-infer the direction of every gate flagged autoDir. Returns true if anything changed. */
export function refreshAutoDirs(gates: TrackGate[]): boolean {
  let changed = false;
  for (let i = 0; i < gates.length; i++) {
    const g = gates[i];
    if (!g.autoDir) continue;
    const d = inferDir(gates, i);
    if (d !== g.dir) {
      g.dir = d;
      changed = true;
    }
  }
  return changed;
}

/** Side of the gate line a point is on (sign of cross2(a, b, p)). */
export const gateSide = (g: Gate, x: number, z: number): number => cross2(g.a.x, g.a.z, g.b.x, g.b.z, x, z);

/** Unit normal of the gate pointing in its required crossing direction (towards cross2 > 0 for dir >= 0). */
export function gateNormal(g: Gate, out: { x: number; z: number }): { x: number; z: number } {
  const ex = g.b.x - g.a.x;
  const ez = g.b.z - g.a.z;
  const l = Math.hypot(ex, ez) || 1;
  // cross2(a,b,a+n) = ex*nz - ez*nx > 0 for n = (-ez, ex)
  const s = g.dir < 0 ? -1 : 1;
  out.x = (-ez / l) * s;
  out.z = (ex / l) * s;
  return out;
}

/**
 * A good place to put the car for a fresh lap: `back` metres before the start/finish passage, facing through it
 * (yaw convention: forward = (-sin yaw, 0, -cos yaw)). Null for tracks without gates.
 */
export function startPose(t: TrackDef, back = 1.6): { x: number; z: number; yaw: number } | null {
  const g = t.gates[0];
  if (!g) return null;
  const op = gateOpening(g);
  const tc = (op.t0 + op.t1) * 0.5;
  const c = { x: g.a.x + (g.b.x - g.a.x) * tc, z: g.a.z + (g.b.z - g.a.z) * tc };
  let n = gateNormal(g, { x: 0, z: 0 });
  if (g.dir === 0 && t.gates.length > 1) {
    // either-way start: face towards gate 1
    const g1 = passageCentre(t.gates[1], { x: 0, z: 0 });
    if ((g1.x - c.x) * n.x + (g1.z - c.z) * n.z < 0) n = { x: -n.x, z: -n.z };
  }
  const yaw = Math.atan2(-n.x, -n.z);
  // the car must not start outside the fence or inside a trunk / bush: come closer to the line (down to 0.5 m),
  // then try sliding along the passage
  const len = op.length || 1;
  const ux = (g.b.x - g.a.x) / len;
  const uz = (g.b.z - g.a.z) / len;
  const half = ((op.t1 - op.t0) * len) / 2;
  const slides = [0, 0.15, -0.15, 0.3, -0.3, 0.45, -0.45, 0.6, -0.6];
  for (const s of slides) {
    if (s !== 0 && Math.abs(s) > half - CAR_WIDTH * 0.5) continue;
    for (let b = back; b >= 0.5 - 1e-9; b -= 0.1) {
      const x = c.x + ux * s - n.x * b;
      const z = c.z + uz * s - n.z * b;
      if (startClear(x, z)) return { x, z, yaw };
    }
  }
  return { x: c.x - n.x * back, z: c.z - n.z * back, yaw };
}

/** Room for the car body at (x, z): a car width from the fence boards and from every obstacle body. */
function startClear(x: number, z: number): boolean {
  const m = FENCE_INSET + CAR_WIDTH;
  if (x < WORLD.minX + m || x > WORLD.maxX - m || z < WORLD.minZ + m || z > WORLD.maxZ - m) return false;
  for (const o of OBSTACLES) if (obstacleSurfaceDist(o, x, z) < CAR_WIDTH) return false;
  return true;
}

/** Stable short hash of a track's gate geometry: records (best lap, ghost) are only valid for the same gates. */
export function trackSignature(t: TrackDef): string {
  let h = 2166136261 >>> 0;
  const mix = (v: number) => {
    h ^= v & 0xffff;
    h = Math.imul(h, 16777619) >>> 0;
    h ^= v >>> 16;
    h = Math.imul(h, 16777619) >>> 0;
  };
  mix(t.gates.length);
  for (const g of t.gates) {
    mix(Math.round(g.a.x * 50) | 0);
    mix(Math.round(g.a.z * 50) | 0);
    mix(Math.round(g.b.x * 50) | 0);
    mix(Math.round(g.b.z * 50) | 0);
    mix(g.dir + 2);
  }
  return h.toString(36);
}

export type IssueLevel = 'error' | 'warn' | 'info';
export interface TrackIssue {
  level: IssueLevel;
  /** gate index or -1 for track-level issues */
  gate: number;
  msg: string;
}

const cm = (m: number) => `${Math.round(m * 100)} cm`;
const m1 = (m: number) => `${m.toFixed(1)} m`;

/** Check a track for problems the player should know about. */
export function validateTrack(t: TrackDef): TrackIssue[] {
  const out: TrackIssue[] = [];
  const n = t.gates.length;
  if (n === 0) out.push({ level: 'error', gate: -1, msg: 'No gates yet — draw the start/finish line first.' });
  else if (n < 2) out.push({ level: 'error', gate: -1, msg: 'A lap needs at least 2 gates (start/finish + 1).' });
  for (let i = 0; i < n; i++) {
    const g = t.gates[i];
    const o = gateOpening(g);
    if (o.length < 0.3) {
      out.push({ level: 'error', gate: i, msg: 'Gate is too short.' });
      continue;
    }
    if (o.width < CAR_WIDTH + 0.04) {
      const by = o.blockers.filter((b) => !b.soft).map((b) => b.name);
      out.push({
        level: 'error',
        gate: i,
        msg: o.alongFence
          ? 'Runs along the fence — the car cannot drive through it. Put one end across the gap.'
          : by.length
            ? `Blocked by ${by.join(', ')} — no ${cm(CAR_WIDTH)} gap left.`
            : `Gap ${cm(Math.max(0, o.width))} is narrower than the car (${cm(CAR_WIDTH)}).`,
      });
    } else {
      const hardBlock = o.blockers.filter((b) => !b.soft);
      if (hardBlock.length) out.push({ level: 'warn', gate: i, msg: `${hardBlock.map((b) => b.name).join(', ')} sits on the gate line.` });
      if (o.width < TIGHT_WIDTH) out.push({ level: 'warn', gate: i, msg: `Tight: ${cm(o.width)} gap for a ${cm(CAR_WIDTH)} car.` });
      // a "gate" across half the garden can be passed anywhere: it no longer marks a passage between two things
      if (o.width > MAX_GATE_WIDTH) {
        out.push({ level: 'error', gate: i, msg: `${m1(o.width)} wide — far too wide to mean anything. Pick two objects closer together (a 1–4 m gap).` });
      } else if (o.width > WIDE_WIDTH) {
        out.push({ level: 'warn', gate: i, msg: `Wide: ${m1(o.width)} gap — easy to pass anywhere. Pick two objects closer together.` });
      }
      if (o.clearWidth < CAR_WIDTH + 0.04) {
        const soft = o.blockers.filter((b) => b.soft).map((b) => b.name);
        out.push({ level: 'warn', gate: i, msg: `Only through ${soft.join(', ') || 'a bush'} (slow).` });
      }
    }
    for (let k = i + 1; k < n; k++) {
      const h = t.gates[k];
      if (segmentsCross(g, h)) out.push({ level: 'warn', gate: i, msg: `Crosses gate ${gateName(k)}.` });
    }
    if (n >= 2) {
      const nx = t.gates[(i + 1) % n];
      if (nx !== g && Math.hypot(gateMidX(g) - gateMidX(nx), gateMidZ(g) - gateMidZ(nx)) < 0.6) {
        out.push({ level: 'warn', gate: i, msg: `Very close to gate ${gateName((i + 1) % n)}.` });
      }
    }
    // an automatic direction that came out "either way": the line from the previous gate to the next runs almost
    // along this one (or doubles back through it) — a gate placed like that is nearly always a mistake, and it turns
    // off the wrong-way check for it
    const tg = g as TrackGate;
    if (n >= 3 && tg.autoDir && g.dir === 0 && o.width >= CAR_WIDTH + 0.04) {
      out.push({ level: 'warn', gate: i, msg: 'The line runs almost along this gate — turn it across the line, or it counts either way.' });
    }
  }
  routeChecks(t, out);
  return out;
}

/** Clearance (m) the line between gates should keep from hard bodies and the fence: half the car plus a margin. */
const LINE_CLEARANCE = CAR_WIDTH * 0.5 + 0.1;

/**
 * The natural line from gate i to gate i+1 (the same Catmull-Rom through the passage centres the planner draws and the
 * autopilot drives):
 *  - must not run through a gate that is still to come (or the finish): the lap timer would count that gate early
 *    and the lap would be thrown out as "missed" (warned on the gate that gets in the way);
 *  - should keep the car clear of trunks, lamp posts, rocks, the shed and the fence (warned on gate i+1, the one to
 *    move or to add a gate before).
 */
function routeChecks(t: TrackDef, out: TrackIssue[]): void {
  const n = t.gates.length;
  if (n < 3) return;
  const px: number[] = [];
  const pz: number[] = [];
  const c = { x: 0, z: 0 };
  for (const g of t.gates) {
    passageCentre(g, c);
    px.push(c.x);
    pz.push(c.z);
  }
  const PER = 24;
  const flagged = new Set<number>();
  const clipped = new Set<string>();
  const fx0 = WORLD.minX + FENCE_INSET + LINE_CLEARANCE;
  const fx1 = WORLD.maxX - FENCE_INSET - LINE_CLEARANCE;
  const fz0 = WORLD.minZ + FENCE_INSET + LINE_CLEARANCE;
  const fz1 = WORLD.maxZ - FENCE_INSET - LINE_CLEARANCE;
  for (let i = 0; i < n; i++) {
    const i0 = (i - 1 + n) % n;
    const i2 = (i + 1) % n;
    const i3 = (i + 2) % n;
    // last leg (towards the finish): every other gate is already passed, the timer ignores them
    const checkGates = i2 !== 0;
    const leg = `${gateName(i)} to ${gateName(i2)}`;
    let lx = px[i];
    let lz = pz[i];
    let fenceHit = false;
    for (let s = 1; s <= PER; s++) {
      const u = s / PER;
      const u2 = u * u;
      const u3 = u2 * u;
      const cr = (a: number, b: number, cc: number, d: number) =>
        0.5 * (2 * b + (-a + cc) * u + (2 * a - 5 * b + 4 * cc - d) * u2 + (-a + 3 * b - 3 * cc + d) * u3);
      const x = cr(px[i0], px[i], px[i2], px[i3]);
      const z = cr(pz[i0], pz[i], pz[i2], pz[i3]);
      // hard bodies near the line (distance from the body to this piece of the line)
      for (const o of OBSTACLES) {
        if (o.soft) continue;
        const key = `${i}|${o.id}`;
        if (clipped.has(key)) continue;
        const d = o.shape === 'box' ? obstacleSurfaceDist(o, x, z) : distToSegment(o.x, o.z, lx, lz, x, z) - o.radius;
        if (d < LINE_CLEARANCE) {
          clipped.add(key);
          out.push({ level: 'warn', gate: i2, msg: `The line from ${leg} clips ${o.name} — move a gate or add one to steer round it.` });
        }
      }
      if (!fenceHit && (x < fx0 || x > fx1 || z < fz0 || z > fz1)) {
        fenceHit = true;
        out.push({ level: 'warn', gate: i2, msg: `The line from ${leg} runs into the fence — move a gate or add one to steer round it.` });
      }
      if (!checkGates) {
        lx = x;
        lz = z;
        continue;
      }
      for (let j = 0; j < n; j++) {
        // only gates still to come on this leg (later ones and the finish) matter; passed gates are ignored by the timer
        if (j === i || j === i2 || flagged.has(j) || (j !== 0 && j < i2)) continue;
        const h = t.gates[j];
        const s0 = gateSide(h, lx, lz);
        const s1 = gateSide(h, x, z);
        if ((s0 < 0) === (s1 < 0) || s0 === 0) continue;
        const tau = s0 / (s0 - s1);
        const qx = lx + (x - lx) * tau;
        const qz = lz + (z - lz) * tau;
        const ex = h.b.x - h.a.x;
        const ez = h.b.z - h.a.z;
        const along = ((qx - h.a.x) * ex + (qz - h.a.z) * ez) / (ex * ex + ez * ez || 1);
        if (along < 0 || along > 1) continue;
        const sign = s0 < 0 ? 1 : -1;
        if (h.dir !== 0 && h.dir !== sign) continue; // crossed against its direction: the timer ignores it
        flagged.add(j);
        out.push({
          level: 'warn',
          gate: j,
          msg: `On the way from ${gateName(i)} to ${gateName(i2)}: crossed too early, the lap would not count.`,
        });
      }
      lx = x;
      lz = z;
    }
  }
}

function segmentsCross(g: Gate, h: Gate): boolean {
  const d1 = cross2(g.a.x, g.a.z, g.b.x, g.b.z, h.a.x, h.a.z);
  const d2 = cross2(g.a.x, g.a.z, g.b.x, g.b.z, h.b.x, h.b.z);
  const d3 = cross2(h.a.x, h.a.z, h.b.x, h.b.z, g.a.x, g.a.z);
  const d4 = cross2(h.a.x, h.a.z, h.b.x, h.b.z, g.b.x, g.b.z);
  // shared anchors (same obstacle) are fine
  const eps = 1e-6;
  return d1 * d2 < -eps && d3 * d4 < -eps;
}

/** Display name of gate i: "S/F" for the start/finish, 1-based otherwise (gate 0 = S/F, gate 1 = "1"). */
export const gateName = (i: number): string => (i === 0 ? 'S/F' : String(i));

/** Nearest snapping target for a pointer at (x, z): obstacle (by body surface) or the fence, else null. */
export interface SnapResult {
  x: number;
  z: number;
  anchor?: string;
  obstacle?: Obstacle;
}

export function snapPoint(x: number, z: number, radius: number, out: SnapResult): SnapResult {
  let best: Obstacle | null = null;
  let bestD = radius;
  for (const o of OBSTACLES) {
    // small objects get a generous target so lamps/maples are easy to hit
    const d = obstacleSurfaceDist(o, x, z) - Math.max(0, 0.12 - o.radius);
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  delete out.anchor;
  delete out.obstacle;
  if (best) {
    out.x = best.x;
    out.z = best.z;
    out.anchor = best.id;
    out.obstacle = best;
    return out;
  }
  const f = projectToFence(x, z);
  if (f.dist < radius * 0.8 || x < WORLD.minX || x > WORLD.maxX || z < WORLD.minZ || z > WORLD.maxZ) {
    out.x = f.x;
    out.z = f.z;
    out.anchor = FENCE_ANCHOR;
    return out;
  }
  clampToGarden(x, z, out);
  return out;
}

export function cloneTrack<T extends TrackDef>(t: T): T {
  return JSON.parse(JSON.stringify(t)) as T;
}

/** Parse and sanitise a track from untrusted JSON. Returns null if it is not a usable track. */
export function sanitizeTrack(raw: unknown): TrackDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const gatesRaw = Array.isArray(r.gates) ? r.gates : null;
  if (!gatesRaw) return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
  const ep = (v: unknown): GateEndpoint | null => {
    if (!v || typeof v !== 'object') return null;
    const e = v as Record<string, unknown>;
    const x = num(e.x);
    const z = num(e.z);
    const anchor = typeof e.anchor === 'string' ? e.anchor : undefined;
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      if (!anchor) return null;
    }
    const out: GateEndpoint = { x: Number.isFinite(x) ? x : 0, z: Number.isFinite(z) ? z : 0 };
    if (anchor && (anchor === FENCE_ANCHOR || OBSTACLE_BY_ID.has(anchor))) out.anchor = anchor;
    if (!out.anchor && (!Number.isFinite(x) || !Number.isFinite(z))) return null;
    if (!out.anchor) clampToGarden(out.x, out.z, out);
    return resolveEndpoint(out);
  };
  const gates: TrackGate[] = [];
  for (const gr of gatesRaw.slice(0, 64)) {
    if (!gr || typeof gr !== 'object') continue;
    const g = gr as Record<string, unknown>;
    const a = ep(g.a);
    const b = ep(g.b);
    if (!a || !b) continue;
    const d = num(g.dir);
    const gate: TrackGate = { a, b, dir: d > 0 ? 1 : d < 0 ? -1 : 0 };
    if (g.autoDir === true) gate.autoDir = true;
    gates.push(gate);
  }
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 48) : 'Imported track';
  const id = typeof r.id === 'string' && r.id ? r.id.slice(0, 64) : '';
  return { id, name, gates };
}
