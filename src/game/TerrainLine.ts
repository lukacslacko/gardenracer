// A route through the available width of the track. Keep the gate line as a fixed reference for
// locating cars, including at crossings. All drivers share the survey, even in a five-car race.
import { clamp } from '../core/math';
import { makeSurfaceSample } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import type { RacingLine } from './RacingLine';

const STEP = 0.15; // metres across the track, at ~0.25 m intervals along it
const MID = 16;
const WIDTH = 2 * MID + 1;
const TYRE = DEFAULT_SPEC.track / 2;
const SHIFT_COST = 0.32;

export class TerrainLine {
  /** Signed offset from the reference line and the resulting path curvature and grip. */
  readonly off: Float32Array;
  readonly k: Float32Array;
  readonly mu: Float32Array;
  private readonly height: Float32Array;
  /** Vertical curvature (+ crest), sin(2 x take-off angle) and run-out to the next corner (m). */
  readonly crest: Float32Array;
  readonly jumpSin: Float32Array;
  readonly runout: Float32Array;
  version = 0;
  private readonly surface = makeSurfaceSample();
  private readonly costs: Float32Array;
  private readonly parent: Uint8Array;
  private readonly path: Float32Array;
  private readonly a = new Float32Array(WIDTH);
  private readonly b = new Float32Array(WIDTH);
  private cursor = 0;

  constructor(readonly line: RacingLine, private readonly ground: GroundSim) {
    const n = line.n;
    this.costs = new Float32Array(n * WIDTH);
    this.parent = new Uint8Array(n * WIDTH);
    this.path = new Float32Array(n);
    this.off = new Float32Array(n);
    this.k = new Float32Array(n);
    this.mu = new Float32Array(n);
    this.height = new Float32Array(n);
    this.crest = new Float32Array(n);
    this.jumpSin = new Float32Array(n);
    this.runout = new Float32Array(n);
    for (let i = 0; i < n; i++) this.survey(i);
    this.solve();
  }

  /** Spread live sampling over ticks. Only switch routes when a whole sweep is ready. */
  update(): void {
    for (let r = 0; r < 2; r++) {
      this.survey(this.cursor++);
      if (this.cursor === this.line.n) {
        this.cursor = 0;
        this.solve();
      }
    }
  }

  /** Surface penalty for traffic decisions, on the same scale as for route selection. */
  cost(i: number, off: number): number {
    const lane = clamp(Math.round(off / STEP) + MID, 0, WIDTH - 1);
    const cost = this.costs[i * WIDTH + lane];
    // At a gate the nearest sample may be just outside its opening.
    if (!Number.isFinite(cost)) return this.costs[i * WIDTH + lane - Math.sign(off)];
    return cost;
  }

  private tyreCost(x: number, z: number): number {
    const g = this.ground;
    const s = g.sampleComposition(x, z, this.surface);
    // A shallow, packed track can be faster. Deep grooves and the loose berms beside them
    // cost steering authority even if the soil exposed at the bottom has excellent grip.
    const wear = Math.abs(g.sampleField(g.base, x, z) - s.height);
    const drag = s.rollingResistance + 0.12 * s.softness * s.softness * s.wetness;
    return 0.7 * (1 - s.mu) + 2.5 * drag + 45 * s.water
      + 0.6 * s.softness * s.wetness + 25 * Math.max(0, wear - 0.006);
  }

  private survey(i: number): void {
    const L = this.line;
    for (let c = 0; c < WIDTH; c++) {
      const o = (c - MID) * STEP;
      const j = i * WIDTH + c;
      // The inside normals converge at the centre of a tight bend. Don't fold the route back on itself.
      if (o > L.right[i] || -o > L.left[i] || o * L.k[i] > 0.45) {
        this.costs[j] = Infinity;
        continue;
      }
      const x = L.x[i] - L.tz[i] * o, z = L.z[i] + L.tx[i] * o;
      const dx = -L.tz[i] * TYRE, dz = L.tx[i] * TYRE;
      this.costs[j] = 0.5 * (this.tyreCost(x + dx, z + dz) + this.tyreCost(x - dx, z - dz));
    }
    // Extend high costs (mud, water, deep ruts) a little beyond the edge.
    // The pursuit controller will cut inside the planned curve.
    const row = i * WIDTH;
    for (let c = 0; c < WIDTH; c++) {
      const cost = this.costs[row + c];
      if (cost < 1.2 || !Number.isFinite(cost)) continue;
      for (let d = -2; d <= 2; d++) {
        if (c + d >= 0 && c + d < WIDTH) {
          const j = row + c + d;
          this.costs[j] = Math.max(this.costs[j], Math.min(1.1, cost * (1 - 0.3 * Math.abs(d))));
        }
      }
    }
  }

  private solve(): void {
    const L = this.line;
    const n = L.n;
    // Close the loop at a point on good ground, preferably in a narrow gate.
    // Pinning the centre here guarantees a connected route even on very short tracks.
    let anchor = 0, bestCost = Infinity;
    for (let i = 0; i < n; i++) {
      const cost = this.cost(i, 0) + 0.02 * (L.left[i] + L.right[i]);
      if (cost < bestCost) { bestCost = cost; anchor = i; }
    }
    // Dynamic programming. Stay in lane or shift one step per station. The change
    // cost makes a short patch of gravel worth crossing but a long one worth avoiding.
    let prev = this.a, next = this.b;
    prev.fill(Infinity);
    prev[MID] = 0;
    for (let t = 1; t <= n; t++) {
      const i = (anchor + t) % n;
      for (let c = 0; c < WIDTH; c++) {
        const j = i * WIDTH + c;
        let from = c, best = prev[c];
        if (c > 0 && prev[c - 1] + SHIFT_COST < best) { best = prev[c - 1] + SHIFT_COST; from = c - 1; }
        if (c + 1 < WIDTH && prev[c + 1] + SHIFT_COST < best) { best = prev[c + 1] + SHIFT_COST; from = c + 1; }
        const o = (c - MID) * STEP;
        // Prefer the reference on equal ground. Discourage switching banks of
        // a puddle for marginal changes in wear between two sweeps.
        next[c] = best + this.costs[j] + 0.08 * o * o + 0.07 * Math.abs(o - this.off[i]);
        this.parent[j] = from;
      }
      const tmp = prev; prev = next; next = tmp;
    }
    let lane = MID;
    for (let t = n; t > 0; t--) {
      const i = (anchor + t) % n;
      this.path[i] = (lane - MID) * STEP;
      lane = this.parent[i * WIDTH + lane];
    }
    // Smooth the lane steps over a car's approach and re-apply gate and obstacle limits.
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let d = -5; d <= 5; d++) sum += (6 - Math.abs(d)) * this.path[(i + d + n) % n];
      const o = clamp(sum / 36, -L.left[i], L.right[i]);
      this.off[i] = o;
      const x = L.x[i] - L.tz[i] * o, z = L.z[i] + L.tx[i] * o;
      const dx = -L.tz[i] * TYRE, dz = L.tx[i] * TYRE;
      this.mu[i] = 0.5 * (this.ground.sampleComposition(x + dx, z + dz, this.surface).mu
        + this.ground.sampleComposition(x - dx, z - dz, this.surface).mu);
      this.height[i] = this.ground.heightAt(x, z);
    }
    // Offset curve: inside turns tighten the radius. Include the bend into/out of
    // a sidestep so the braking pass sees it before the pursuit controller does.
    const span = 5 * L.length / n;
    for (let i = 0; i < n; i++) {
      const o = this.off[i];
      const bend = (this.off[(i + n - 5) % n] + this.off[(i + 5) % n] - 2 * o) / (span * span);
      this.k[i] = L.k[i] / Math.max(0.55, 1 - o * L.k[i]) + bend;
    }
    this.measureCrests();
    this.version++;
  }

  /** Vertical curvature of the ground along the line (smoothed over ~0.5 m): where the car would take off. */
  private measureCrests(): void {
    const L = this.line;
    const n = L.n;
    const ds = L.length / n;
    const h = this.height;
    this.jumpSin.fill(0);
    const w = (i: number) => ((i % n) + n) % n;
    for (let i = 0; i < n; i++) {
      // second derivative over +-2 points, negated: + on a crest
      this.crest[i] = -(h[w(i - 2)] - 2 * h[i] + h[w(i + 2)]) / (4 * ds * ds);
    }
    // jumps: the steepest climb over the 1.5 m before a crest (take-off angle) and the straight-ish run after it
    const back = Math.max(2, Math.round(1.5 / ds));
    for (let i = 0; i < n; i++) {
      if (this.crest[i] < 0.25) continue;
      let slope = 0;
      for (let k = 1; k <= back; k++) slope = Math.max(slope, (h[w(i - k + 1)] - h[w(i - k)]) / ds);
      if (slope < 0.08) continue;
      const th = Math.atan(slope);
      let run = 0;
      for (let k = 1; k < n && run < 12; k++) {
        if (Math.abs(this.k[w(i + k)]) > 0.15) break;
        run += ds;
      }
      this.jumpSin[i] = Math.sin(2 * th);
      this.runout[i] = run;
    }
  }
}
