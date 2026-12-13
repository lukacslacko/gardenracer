// Short-term decisions in traffic. Positions and velocities are relative to the same
// fixed gate line, so a change of terrain route doesn't move anybody in the prediction.
import { clamp } from '../core/math';
import { CAR_WIDTH } from '../track/trackGeom';
import type { TerrainLine } from './TerrainLine';

export interface CarOnLine {
  idx: number;
  /** Distance along the line (m), offset and sideways speed (+ right), forward progress (m/s). */
  s: number;
  off: number;
  lateral: number;
  v: number;
  x: number;
  z: number;
  hx: number;
  hz: number;
  /** Backing out or going round a stopped car. */
  busy: boolean;
}

const SIDE = CAR_WIDTH + 0.16;
const HALF_L = 0.29;
const HALF_W = 0.215;
const SLOW = 1.2;

function gap(me: CarOnLine, c: CarOnLine, length: number): number {
  const d = c.s - me.s;
  return d - length * Math.round(d / length);
}

// A brief prediction is useful for a car pulling out. Extrapolating a drift indefinitely isn't.
function predicted(c: CarOnLine, t: number): number {
  if (c.v >= SLOW) return c.off + clamp(c.lateral * Math.min(t, 0.35), -0.25, 0.25);
  // A sideways car still has momentum. Estimate its stopping distance under tyre drag.
  const decel = 5.5;
  const dt = Math.min(t, 0.6, Math.abs(c.lateral) / decel);
  return c.off + clamp((c.lateral - Math.sign(c.lateral) * 0.5 * decel * dt) * dt, -1.2, 1.2);
}

export class Racecraft {
  mode: 'race' | 'follow' | 'pass' | 'defend' = 'race';
  /** null lets the driver follow the terrain route. */
  target: number | null = null;
  speed = Infinity;
  /** Urgent change of line to clear a slow car. */
  evade = false;
  stopIdx = -1;
  wantPast = -1;
  private blocked = 0;
  private rival: CarOnLine | null = null;
  private side = 0;

  reset(): void {
    this.evade = false;
    this.target = null;
    this.rival = null;
    this.mode = 'race';
    this.speed = Infinity;
    this.stopIdx = this.wantPast = -1;
    this.side = this.blocked = 0;
  }

  /** Score a move out, through the predicted overlap and a car length beyond.
   * Do not pick a gap that disappears at the next gate or is claimed by a third car. */
  private passCost(route: TerrainLine, me: CarOnLine, leader: CarOnLine, others: CarOnLine[],
                   at: number, target: number, side: number, skill: number): number {
    const L = route.line;
    const ds = L.length / L.n;
    const steps = Math.ceil((at + 0.9) / ds);
    let loss = 0, turn = 0;
    for (let k = 1; k <= steps; k++) {
      const d = k * ds;
      const j = (me.idx + k) % L.n;
      const o = me.off + (target - me.off) * Math.min(1, d / Math.max(0.5, at - 0.6));
      if (o > L.right[j] || -o > L.left[j] || o * L.k[j] > 0.55) return Infinity;
      const extra = route.cost(j, o) - route.cost(j, route.off[j]);
      // Wait for a better opening rather than dive through deep water to pass.
      if (extra > 0.8 && leader.v >= SLOW) return Infinity;
      loss += Math.max(0, extra);
      turn += L.k[j] * ds;
      const t = d / Math.max(me.v, 1.5);
      for (const c of others) {
        if (c === leader) continue;
        const now = gap(me, c, L.length);
        if (now < -0.65 && c.v <= me.v) continue;
        const separation = now + c.v * t - d;
        if (Math.abs(separation) < 0.85 && Math.abs(predicted(c, t) - o) < SIDE) return Infinity;
      }
    }
    // Prefer an inside run into a bend, but commit to an open side once chosen.
    const change = leader === this.rival && side !== this.side ? 1 : 0;
    return change + Math.abs(target - me.off) + 3 * loss / steps - skill * side * clamp(turn, -0.5, 0.5);
  }

  /** Decide 30 times a second. Resolve the nearest opportunity first, but brake for every obstruction. */
  update(route: TerrainLine, me: CarOnLine, others: CarOnLine[], skill: number, brake: number): void {
    const L = route.line;
    const ds = L.length / L.n;
    const v = Math.max(0, me.v);
    const look = Math.max(1.2 + v * (0.35 + 0.45 * skill), v * v / (2 * 0.6 * brake) + 2);
    let leader: CarOnLine | null = null;
    let ahead = Infinity, stop = Infinity;
    let left = -Infinity, right = Infinity;
    let pressure = false, waiting = false;
    this.stopIdx = -1;
    this.speed = Infinity;
    this.evade = false;
    this.target = null;
    this.mode = 'race';
    for (const c of others) {
      const d = gap(me, c, L.length);
      const lateral = c.off - me.off;
      const future = predicted(c, Math.max(0, d - 0.5) / Math.max(1, v - c.v));
      const near = Math.abs(future - route.off[c.idx]);
      if (d > 0.3 && d < look + 6 && d < stop && c.v < SLOW && near < 1.2) {
        stop = d;
        this.stopIdx = c.idx;
      }
      if (d < -1 && d > -3.2 && c.v > v - 0.2 && Math.abs(lateral) < 0.45) pressure = true;
      // Keep the door open until the rear bumper clears. Use actual separation, not the steering target.
      if (Math.abs(d) < 0.85 && Math.abs(lateral) > 0.25 && Math.abs(lateral) < SIDE + 0.5) {
        if (lateral > 0) right = Math.min(right, c.off - SIDE);
        else left = Math.max(left, c.off + SIDE);
        // Two cars can keep pushing each other wider through a turn. If a gate
        // or obstacle pinches our side, drop in behind before running out of road.
        if (v > 2 && d > -0.45 && c.v >= v - 1) {
          const room = lateral > 0 ? L.left : L.right;
          const needed = (lateral > 0 ? -c.off : c.off) + SIDE + 0.2;
          for (let k = 1; k * ds < 0.6 * v; k++) {
            if (room[(me.idx + k) % L.n] >= needed) continue;
            this.speed = Math.min(this.speed, Math.max(1.5, c.v - 1.5));
            break;
          }
        }
      }
      if (d <= 0.3 || d > look || (near > 1.25 && Math.abs(lateral) > 0.9)) continue;
      if (c.busy) {
        if (Math.abs(lateral) >= 1.1 && near >= 1.1) continue;
        this.speed = Math.min(this.speed, Math.max(0, Math.min(c.v, 0) + (d - 1.7) * 1.5));
        waiting = true;
        continue;
      }
      if (near > 0.8 && Math.abs(lateral) > 0.8 && c !== this.rival) continue;
      const closing = v - c.v;
      const reach = 1.25 + skill * 0.6 + 0.28 * v + Math.max(0, closing) * 1.1;
      if (d < ahead && (c.v < SLOW || (d < reach && (closing > -0.25 || c === this.rival)))) {
        leader = c;
        ahead = d;
      }
    }

    let side = 0;
    if (leader && !waiting) {
      // Estimate where we will be alongside, not just where its bumper is now.
      const t = clamp((ahead - 0.5) / Math.max(0.5, v - leader.v), 0, 0.4 + 0.2 * skill);
      const at = Math.min(ahead + Math.max(0, leader.v) * t, L.length * 0.45);
      const centre = predicted(leader, t);
      const lineOff = route.off[(me.idx + Math.round(at / ds)) % L.n];
      const ct = Math.min(1, Math.abs(leader.hx * L.tx[leader.idx] + leader.hz * L.tz[leader.idx]));
      const slow = leader.v < SLOW;
      const width = HALF_W * (1 + ct) + HALF_L * Math.sqrt(1 - ct * ct) + 0.17;
      // Leave extra room to complete a fast move. Still try the tighter gap at a gate.
      const margin = slow ? Math.min(0.25, v * 0.04) : 0;
      let best = Infinity;
      for (let dir = -1; dir <= 1; dir += 2) {
        if (ahead < 1.1 && dir * (me.off - leader.off) < -0.12) continue;
        for (let attempt = 0; attempt < (margin ? 2 : 1); attempt++) {
          const pad = attempt ? 0 : margin;
          const o = centre + dir * Math.max(width + pad, dir * (lineOff - centre));
          if (o < left || o > right) continue;
          const cost = this.passCost(route, me, leader, others, at, o, dir, skill);
          if (cost === Infinity) continue;
          if (cost < best) {
            best = cost;
            side = dir;
            this.target = o;
            this.mode = 'pass';
            this.evade = slow;
          }
          break;
        }
      }
    }
    this.rival = side ? leader : null;
    this.side = side;

    // Cover the inside before turn-in if pressed from behind. Once a rival draws
    // alongside it owns its space. Don't cross bad ground or close off a narrow gate.
    const j = (me.idx + Math.round((1 + v * 0.35) / ds)) % L.n;
    if (skill > 0.2 && pressure && !leader && !waiting && left === -Infinity && right === Infinity && v > 2 && Math.abs(L.k[j]) > 0.12) {
      const inside = route.off[j] + Math.sign(L.k[j]) * 0.36 * skill;
      if (inside + SIDE < L.right[j] && SIDE - inside < L.left[j] && route.cost(j, inside) <= route.cost(j, route.off[j]) + 0.15) {
        this.target = inside;
        this.mode = 'defend';
      }
    }
    if (left > -Infinity || right < Infinity) {
      this.target = left > right ? me.off : clamp(this.target ?? route.off[j], left, right);
    }

    let blocker: CarOnLine | null = null;
    for (const c of others) {
      const d = gap(me, c, L.length);
      if (d < 0.3 || d > look || c.busy || c.v > v + 0.4) continue;
      const ct = Math.min(1, Math.abs(c.hx * L.tx[c.idx] + c.hz * L.tz[c.idx]));
      const cs = Math.sqrt(1 - ct * ct);
      const width = HALF_W * (1 + ct) + HALF_L * cs + 0.1;
      const length = HALF_L * (1 + ct) + HALF_W * cs;
      const t = clamp((d - length) / Math.max(v - c.v, 0.1), 0, 0.6);
      const centre = predicted(c, t);
      const planned = this.target ?? route.off[c.idx];
      // Only count movement already established towards a clear gap. A blocked
      // lane or a late cut across our nose still requires braking.
      const dir = Math.sign(planned - centre);
      const shift = c === this.rival ? clamp(dir * me.lateral * t, 0, 0.6) : 0;
      const clearance = dir * (me.off - centre) + shift;
      const padding = Math.min(0.07, shift * 0.3);
      if (clearance >= width - padding && Math.abs(centre - planned) >= width) continue;
      // Keep closing while moving out, but don't rely on completing a late dive.
      if (c === this.rival && d > length + 0.28 && t > 0.32) continue;
      const room = d - length - (c.v < SLOW ? 0.45 : 0.15) - 0.22 * (1 - skill);
      const cv = Math.max(0, c.v);
      const cap = room <= 0 ? Math.max(0, cv + room * 2) : Math.min(cv + room * 2.2, Math.sqrt(cv * cv + 1.2 * brake * room));
      if (cap < this.speed) {
        this.speed = cap;
        blocker = c;
      }
    }
    if (this.speed < Infinity && !side) this.mode = 'follow';
    if (waiting) this.blocked = 0;
    else if (blocker && blocker.v < SLOW) this.blocked += 1 / 30;
    else this.blocked = Math.max(0, this.blocked - 2 / 30);
    this.wantPast = blocker && v < 2.5 && Math.hypot(blocker.v, blocker.lateral) < SLOW && this.blocked > 0.3 + 0.9 * (1 - skill) ? blocker.idx : -1;
  }
}
