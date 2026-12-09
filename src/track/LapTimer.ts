// Gate-crossing detection, lap timing with splits/deltas, best-lap persistence and best-lap ghost recording /
// playback. Owner: track agent.
//
// Crossing model: every fixed tick the car's centre moves along prev -> pos. A gate is crossed when that segment
// changes the sign of cross2(a, b, p) and the crossing point lies on the gate segment (free endpoints are extended
// by half a car width so a body overlapping the line still counts). Crossing times are interpolated within the tick
// (sub-millisecond lap times). Gates must be passed in order; gate 0 starts and finishes the lap.
// Skipping a gate: crossing a later gate while the next one is still open does NOT advance the lap — the timer keeps
// waiting for the skipped gate and warns ('missed', "go back through it"). Going back through it continues the lap
// normally (valid, just slower); crossing the finish with gates still open throws the lap away and starts a new one.
// A track needs at least 2 gates to be timed (a single line would count every crossing as a lap).
import type * as THREE from 'three';
import { bus } from '../core/events';
import type { LapEventType, LapState, TrackDef } from '../core/types';
import { decodeGhost, encodeGhost, getRecord, setRecord } from './records';
import { CAR_WIDTH, trackSignature } from './trackGeom';

export interface GhostPose {
  x: number; y: number; z: number;
  qx: number; qy: number; qz: number; qw: number;
}

/** Ghost sampling rate (Hz). */
const GHOST_HZ = 30;
/** Longest lap that still records a ghost (s). */
const MAX_GHOST_S = 600;
/** Free gate endpoints are extended by this much (m) for detection. */
const FREE_END_EXT = CAR_WIDTH * 0.5;
/** Ticks moving further than this (m) are teleports (resets), not crossings. */
const TELEPORT_DIST = 1.0;
const WRONG_WAY_COOLDOWN = 2.0;
/** a 'missed' warning for the same open gate is repeated at most this often (s) */
const MISSED_COOLDOWN = 6.0;
/** fewer gates than this: the track is shown but not timed */
const MIN_TIMED_GATES = 2;

interface Crossing {
  gate: number;
  /** fraction of the tick at which the line was crossed */
  tau: number;
  /** +1: cross2 went from negative to positive, -1: the opposite */
  sign: 1 | -1;
}

export class LapTimer {
  track: TrackDef | null = null;
  readonly state: LapState = {
    trackName: '', running: false, lap: 0, lapTime: 0, lastLap: null, bestLap: null, nextGate: 0, gateCount: 0,
    splits: [], bestSplits: [],
  };
  /**
   * false once the current lap cannot count any more. Skipping a gate no longer voids the lap by itself (the timer
   * waits for the skipped gate), so this stays true during a lap; kept for API compatibility.
   */
  lapValid = true;
  /** the open gate the driver drove past (crossed a later gate instead) and has to go back through (-1 = none) */
  missedGate = -1;
  /** false when the active track has fewer than 2 gates: markers show, but nothing is timed or recorded */
  raceable = false;
  /** delta (s) vs the best lap at the last passed gate / finish (null = no reference) */
  lastDelta: number | null = null;
  /** total simulated time the timer has seen (s); for UI animation of recent events */
  clock = 0;
  /** clock time of the last gate pass / lap / miss event and its type */
  lastEventAt = -1e9;
  lastEventType: LapEventType | null = null;
  lastEventGate = -1;

  // per-gate precomputed geometry (a, b, extension params)
  private gx: Float64Array = new Float64Array(0);
  private readonly crossings: Crossing[] = [];
  private nCross = 0;
  private wrongWayCooldown = 0;
  private missedCooldown = 0;
  /** dt of the last tick (for render-time ghost sampling) */
  private lastDt = 0;

  // ghost: recording buffer and best-lap playback buffer (swapped on a new best)
  private rec: Float32Array = new Float32Array(GHOST_HZ * 120 * 7);
  private recN = 0;
  private recNextT = 0;
  private recOverflow = false;
  private ghost: Float32Array | null = null as Float32Array | null;
  private ghostN = 0;
  private ghostHz = GHOST_HZ;
  private readonly prevQ = new Float64Array([0, 0, 0, 1]);
  private hasPrevQ = false;
  private readonly pose: GhostPose = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };
  /** car position at the last tick (the ghost hides while it sits right on the car) */
  private carX = 0;
  private carZ = 0;
  private ghostHidden = false;

  constructor() {
    for (let i = 0; i < 4; i++) this.crossings.push({ gate: 0, tau: 0, sign: 1 });
    bus.on('carReset', (e) => {
      // R flips the car back onto its wheels where it lies (like a marshal at a real RC race): the lap keeps
      // running, the lost time is the penalty. Any other reset (respawn elsewhere, new track) restarts the lap.
      this.hasPrevQ = false;
      if (!(e && (e as { inPlace?: boolean }).inPlace)) this.restart();
    });
  }

  setTrack(t: TrackDef | null): void {
    // the same track with unchanged gates (renamed, re-activated, best lap cleared in the planner): keep the running
    // lap and the session's lap count, only pick up the new name and the (possibly cleared) record
    const prev = this.track;
    const same = !!t && !!prev && t.id === prev.id && t.gates.length > 0 && trackSignature(t) === trackSignature(prev);
    this.track = t;
    this.raceable = !!t && t.gates.length >= MIN_TIMED_GATES;
    const n = t?.gates.length ?? 0;
    this.gx = new Float64Array(n * 6);
    if (t) {
      for (let i = 0; i < n; i++) {
        const g = t.gates[i];
        const o = i * 6;
        this.gx[o] = g.a.x;
        this.gx[o + 1] = g.a.z;
        this.gx[o + 2] = g.b.x;
        this.gx[o + 3] = g.b.z;
        const len = Math.hypot(g.b.x - g.a.x, g.b.z - g.a.z) || 1;
        // allowed gate parameter range [-extA, 1 + extB]
        this.gx[o + 4] = g.a.anchor ? 0 : FREE_END_EXT / len;
        this.gx[o + 5] = g.b.anchor ? 0 : FREE_END_EXT / len;
      }
    }
    if (same) {
      this.state.trackName = t!.name;
      this.loadRecord();
      return;
    }
    this.state.lap = 0;
    this.state.lastLap = null;
    this.loadRecord();
    this.restart();
  }

  /** Abort the current lap (e.g. car reset); timing restarts at the start gate. */
  restart(): void {
    const s = this.state;
    s.trackName = this.track?.name ?? '';
    s.running = false;
    s.lapTime = 0;
    s.nextGate = 0;
    // an untimed (single-gate) track reports no gates: the lap panel shows its "no track yet" hint instead of a
    // timer that would never start properly
    s.gateCount = this.raceable ? this.track!.gates.length : 0;
    s.splits = [];
    this.lapValid = true;
    this.missedGate = -1;
    this.missedCooldown = 0;
    this.recN = 0;
  }

  /** Forget the best lap (and its ghost) for the current track. */
  clearBest(): void {
    this.state.bestLap = null;
    this.state.bestSplits = [];
    this.ghost = null;
    this.ghostN = 0;
  }

  /** true when a best-lap ghost exists for the current track */
  get hasGhost(): boolean {
    return !!this.ghost && this.ghostN > 1;
  }

  /** Called every fixed tick with the car's previous and current position. */
  tick(dt: number, prev: THREE.Vector3, pos: THREE.Vector3, quat: THREE.Quaternion): void {
    this.clock += dt;
    this.lastDt = dt;
    if (this.wrongWayCooldown > 0) this.wrongWayCooldown -= dt;
    if (this.missedCooldown > 0) this.missedCooldown -= dt;
    const s = this.state;
    const t = this.track;
    if (!t || !this.raceable) {
      this.storePrevQ(quat);
      return;
    }
    this.carX = pos.x;
    this.carZ = pos.z;
    const lapBefore = s.lapTime;
    if (s.running) s.lapTime += dt;

    const mx = pos.x - prev.x;
    const mz = pos.z - prev.z;
    const teleport = mx * mx + mz * mz > TELEPORT_DIST * TELEPORT_DIST;
    if (!teleport) this.findCrossings(prev.x, prev.z, pos.x, pos.z);
    else this.nCross = 0;

    let lapStartTau = -1;
    for (let c = 0; c < this.nCross; c++) {
      const cr = this.crossings[c];
      const started = this.onCrossing(cr, lapBefore, dt);
      if (started) lapStartTau = cr.tau;
    }

    // ghost recording (pose interpolated onto a uniform lap-time grid)
    if (s.running) {
      if (lapStartTau >= 0) {
        this.recN = 0;
        this.recOverflow = false;
        this.recNextT = 0;
      }
      if (!this.hasPrevQ) this.storePrevQ(quat);
      const t1 = s.lapTime;
      const t0 = t1 - dt;
      while (this.recNextT <= t1 + 1e-9) {
        const f = Math.min(1, Math.max(0, (this.recNextT - t0) / dt));
        this.recordSample(prev, pos, quat, f);
        this.recNextT += 1 / GHOST_HZ;
      }
    }
    this.storePrevQ(quat);
  }

  /**
   * Ghost of the best lap at the current lap time (null if none). `alpha` (optional) is the render interpolation
   * factor between the previous and the current tick (Game's acc / TICK_DT): with it the ghost is sampled at the same
   * moment the interpolated car is drawn, so it moves as smoothly as the car instead of in whole ticks.
   */
  ghostPose(alpha = 1): GhostPose | null {
    const s = this.state;
    const g = this.ghost;
    if (!s.running || !g || this.ghostN < 2) return null;
    const al = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    const tt = (s.lapTime - (1 - al) * this.lastDt) * this.ghostHz;
    const i = Math.floor(tt);
    if (i < 0 || i >= this.ghostN - 1) return null;
    const f = tt - i;
    const a = i * 7;
    const b = a + 7;
    const p = this.pose;
    p.x = g[a] + (g[b] - g[a]) * f;
    p.y = g[a + 1] + (g[b + 1] - g[a + 1]) * f;
    p.z = g[a + 2] + (g[b + 2] - g[a + 2]) * f;
    // nlerp (samples are 33 ms apart: indistinguishable from slerp)
    let bx = g[b + 3];
    let by = g[b + 4];
    let bz = g[b + 5];
    let bw = g[b + 6];
    if (g[a + 3] * bx + g[a + 4] * by + g[a + 5] * bz + g[a + 6] * bw < 0) {
      bx = -bx;
      by = -by;
      bz = -bz;
      bw = -bw;
    }
    const qx = g[a + 3] + (bx - g[a + 3]) * f;
    const qy = g[a + 4] + (by - g[a + 4]) * f;
    const qz = g[a + 5] + (bz - g[a + 5]) * f;
    const qw = g[a + 6] + (bw - g[a + 6]) * f;
    const l = Math.hypot(qx, qy, qz, qw) || 1;
    p.qx = qx / l;
    p.qy = qy / l;
    p.qz = qz / l;
    p.qw = qw / l;
    // a translucent double exactly on top of the car only looks like a glitch: hide it while overlapping
    const d = Math.hypot(p.x - this.carX, p.z - this.carZ);
    if (this.ghostHidden ? d < 0.42 : d < 0.26) {
      this.ghostHidden = true;
      return null;
    }
    this.ghostHidden = false;
    return p;
  }

  // ---- internals -----------------------------------------------------------------------------------

  private findCrossings(px: number, pz: number, qx: number, qz: number): void {
    this.nCross = 0;
    const gx = this.gx;
    const n = gx.length / 6;
    for (let i = 0; i < n; i++) {
      const o = i * 6;
      const ax = gx[o];
      const az = gx[o + 1];
      const ex = gx[o + 2] - ax;
      const ez = gx[o + 3] - az;
      const s0 = ex * (pz - az) - ez * (px - ax);
      const s1 = ex * (qz - az) - ez * (qx - ax);
      if ((s0 < 0 && s1 < 0) || (s0 > 0 && s1 > 0) || s0 === s1) continue;
      if (s0 === 0) continue; // was exactly on the line last tick: counted then
      const tau = s0 / (s0 - s1);
      const cx = px + (qx - px) * tau;
      const cz = pz + (qz - pz) * tau;
      const u = ((cx - ax) * ex + (cz - az) * ez) / (ex * ex + ez * ez || 1);
      if (u < -gx[o + 4] || u > 1 + gx[o + 5]) continue;
      if (this.nCross >= this.crossings.length) break;
      // insertion sort by tau
      let k = this.nCross++;
      while (k > 0 && this.crossings[k - 1].tau > tau) {
        const c = this.crossings[k];
        const p = this.crossings[k - 1];
        c.gate = p.gate;
        c.tau = p.tau;
        c.sign = p.sign;
        k--;
      }
      const c = this.crossings[k];
      c.gate = i;
      c.tau = tau;
      c.sign = s0 < 0 ? 1 : -1;
    }
  }

  /** Handle one crossing. Returns true when a new lap started at this crossing. */
  private onCrossing(cr: Crossing, lapBefore: number, dt: number): boolean {
    const s = this.state;
    const t = this.track!;
    const n = t.gates.length;
    const g = t.gates[cr.gate];
    const dirOK = g.dir === 0 || g.dir === cr.sign;
    if (!dirOK) {
      // only the gate the driver is heading for, or the one just passed, means "going the wrong way": crossing some
      // other gate's line backwards on the way between two gates is normal on twisty or long-gated tracks. Driving
      // back to a skipped gate usually means crossing it backwards first: no warning for that one.
      const last = (s.nextGate - 1 + n) % n;
      const relevant = s.running ? (cr.gate === s.nextGate || cr.gate === last) && cr.gate !== this.missedGate : cr.gate === 0;
      if (relevant) this.wrongWay(cr.gate, s.running ? lapBefore + cr.tau * dt : 0);
      return false;
    }
    const tc = lapBefore + cr.tau * dt;
    if (!s.running) {
      if (cr.gate !== 0) return false;
      this.beginLap(cr.tau, dt);
      this.emit('start', 0, 0);
      return true;
    }
    if (cr.gate === s.nextGate) {
      if (cr.gate === 0) return this.finishLap(tc, cr.tau, dt);
      this.passGate(cr.gate, tc);
      return false;
    }
    const later = cr.gate === 0 || cr.gate > s.nextGate;
    if (!later || s.nextGate === 0) return false; // re-crossing an already passed gate
    if (cr.gate === 0 && s.splits.length === 0) {
      // backed over the start line and crossed it again before gate 1: simply restart the lap
      this.beginLap(cr.tau, dt);
      this.emit('start', 0, 0);
      return true;
    }
    if (cr.gate === 0) {
      // crossed the finish with gates still open: this lap does not count, a new one starts here (warn about the
      // open gate unless that was already done on the way)
      if (this.missedGate !== s.nextGate) this.emit('missed', s.nextGate, tc);
      this.beginLap(cr.tau, dt);
      this.emit('start', 0, 0);
      return true;
    }
    // drove through a later gate while s.nextGate is still open: that crossing does not count. The lap waits for the
    // open gate ("go back through it"); a reminder at most every MISSED_COOLDOWN seconds
    if (this.missedGate !== s.nextGate || this.missedCooldown <= 0) {
      this.missedGate = s.nextGate;
      this.missedCooldown = MISSED_COOLDOWN;
      this.emit('missed', s.nextGate, tc);
    }
    return false;
  }

  private beginLap(tau: number, dt: number): void {
    const s = this.state;
    s.running = true;
    s.lapTime = (1 - tau) * dt;
    s.splits = [];
    s.nextGate = s.gateCount > 1 ? 1 : 0;
    this.lapValid = true;
    this.missedGate = -1;
  }

  private passGate(i: number, tc: number): void {
    const s = this.state;
    s.splits.push(tc);
    const ref = s.bestSplits[i - 1];
    const delta = this.lapValid && ref !== undefined && Number.isFinite(ref) ? tc - ref : undefined;
    this.lastDelta = delta ?? null;
    s.nextGate = (i + 1) % s.gateCount;
    // the skipped gate (if any) has been taken now
    this.missedGate = -1;
    this.emit('gate', i, tc, delta);
  }

  private finishLap(lt: number, tau: number, dt: number): boolean {
    const s = this.state;
    if (this.lapValid) {
      s.lap++;
      s.lastLap = lt;
      const prevBest = s.bestLap;
      // a tie (within float noise of the summed ticks) is not a new record
      const best = prevBest === null || lt < prevBest - 1e-6;
      const delta = prevBest !== null ? lt - prevBest : undefined;
      this.lastDelta = delta ?? null;
      if (best) {
        s.bestLap = lt;
        s.bestSplits = s.splits.slice();
        this.adoptGhost(lt);
        this.saveRecord();
      }
      this.emit('lap', 0, lt, delta, best, lt);
    } else {
      this.emit('start', 0, 0);
    }
    this.beginLap(tau, dt);
    return true;
  }

  private wrongWay(gate: number, time: number): void {
    if (this.wrongWayCooldown > 0) return;
    this.wrongWayCooldown = WRONG_WAY_COOLDOWN;
    this.emit('wrongWay', gate, time);
  }

  private emit(type: LapEventType, gate: number, time: number, delta?: number, best?: boolean, lapTime?: number): void {
    this.lastEventAt = this.clock;
    this.lastEventType = type;
    this.lastEventGate = gate;
    const e: { type: LapEventType; gate: number; time: number; delta?: number; best?: boolean; lapTime?: number } = { type, gate, time };
    if (delta !== undefined) e.delta = delta;
    if (best !== undefined) e.best = best;
    if (lapTime !== undefined) e.lapTime = lapTime;
    bus.emit('lap', e);
  }

  // ---- ghost -----------------------------------------------------------------------------------------

  private storePrevQ(q: THREE.Quaternion): void {
    this.prevQ[0] = q.x;
    this.prevQ[1] = q.y;
    this.prevQ[2] = q.z;
    this.prevQ[3] = q.w;
    this.hasPrevQ = true;
  }

  private recordSample(prev: THREE.Vector3, pos: THREE.Vector3, q: THREE.Quaternion, f: number): void {
    if (this.recOverflow) return;
    if ((this.recN + 1) * 7 > this.rec.length) {
      if (this.rec.length >= MAX_GHOST_S * GHOST_HZ * 7) {
        this.recOverflow = true;
        return;
      }
      const grown = new Float32Array(Math.min(this.rec.length * 2, MAX_GHOST_S * GHOST_HZ * 7));
      grown.set(this.rec);
      this.rec = grown;
    }
    const o = this.recN * 7;
    const r = this.rec;
    r[o] = prev.x + (pos.x - prev.x) * f;
    r[o + 1] = prev.y + (pos.y - prev.y) * f;
    r[o + 2] = prev.z + (pos.z - prev.z) * f;
    const pq = this.prevQ;
    let x = q.x;
    let y = q.y;
    let z = q.z;
    let w = q.w;
    if (pq[0] * x + pq[1] * y + pq[2] * z + pq[3] * w < 0) {
      x = -x;
      y = -y;
      z = -z;
      w = -w;
    }
    x = pq[0] + (x - pq[0]) * f;
    y = pq[1] + (y - pq[1]) * f;
    z = pq[2] + (z - pq[2]) * f;
    w = pq[3] + (w - pq[3]) * f;
    const l = Math.hypot(x, y, z, w) || 1;
    r[o + 3] = x / l;
    r[o + 4] = y / l;
    r[o + 5] = z / l;
    r[o + 6] = w / l;
    this.recN++;
  }

  /** The lap just recorded becomes the ghost (buffers swap: no allocation). */
  private adoptGhost(_lapTime: number): void {
    if (this.recOverflow || this.recN < 2) {
      this.ghost = null;
      this.ghostN = 0;
      return;
    }
    const old = this.ghost;
    this.ghost = this.rec;
    this.ghostN = this.recN;
    this.ghostHz = GHOST_HZ;
    this.rec = old && old.length >= GHOST_HZ * 60 * 7 ? old : new Float32Array(GHOST_HZ * 120 * 7);
    this.recN = 0;
  }

  private saveRecord(): void {
    const t = this.track;
    const s = this.state;
    if (!t || s.bestLap === null) return;
    setRecord(t, {
      sig: '',
      bestLap: s.bestLap,
      bestSplits: s.bestSplits.slice(),
      date: Date.now(),
      ghost: this.ghost && this.ghostN > 1 ? encodeGhost(this.ghost, this.ghostN, this.ghostHz) : undefined,
    });
  }

  private loadRecord(): void {
    const s = this.state;
    this.ghost = null;
    this.ghostN = 0;
    s.bestLap = null;
    s.bestSplits = [];
    const t = this.track;
    if (!t) return;
    const rec = getRecord(t);
    if (!rec) return;
    s.bestLap = rec.bestLap;
    s.bestSplits = Array.isArray(rec.bestSplits) ? rec.bestSplits.slice() : [];
    if (rec.ghost) {
      const g = decodeGhost(rec.ghost);
      if (g) {
        this.ghost = g;
        this.ghostN = rec.ghost.n;
        this.ghostHz = rec.ghost.hz;
      }
    }
  }
}
