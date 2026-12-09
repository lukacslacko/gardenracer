// Slow ground processes on active tiles: slope relaxation (angle of repose), grass recovery, drying.
// Owner: ground-sim. Driven by GroundSim.tick() with a per-tick tile budget (round robin).
import type { GroundSim } from './GroundSim';
import { TILE } from './simTiles';

const sstep = (e0: number, e1: number, x: number): number => {
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
};

export class SlowProcesses {
  // per-sweep constants (refreshed from params at the start of each relaxStep)
  private tanG = 0.78;
  private tanL = 0.67;
  private tanM = 0.36;
  private tanF = 1.4;
  private tanFW = 0.7;
  private rate = 0.22;
  private minThr = 0;

  constructor(private readonly g: GroundSim) {}

  /** Relax up to `maxTiles` queued tiles. */
  relaxStep(maxTiles: number): void {
    const g = this.g;
    const T = g.tiles;
    const q = T.relax;
    if (q.length === 0) return;
    const P = g.params;
    const cell = g.cell;
    this.tanG = P.tanReposeGravel;
    this.tanL = P.tanReposeLoose;
    this.tanM = P.tanReposeMud;
    this.tanF = P.tanFirm;
    this.tanFW = P.tanFirmWet;
    this.rate = P.relaxRate;
    this.minThr = Math.min(P.tanReposeMud, P.tanReposeLoose, P.tanReposeGravel, P.tanFirmWet, P.tanFirm) * cell;
    let n = Math.min(maxTiles, q.length);
    const now = g.time;
    while (n-- > 0) {
      const t = q.pop();
      const moved = this.relaxTile(t);
      if (moved > 1e-6 && T.relaxUntil[t] < now + 0.4) T.relaxUntil[t] = now + 0.4;
      if (now < T.relaxUntil[t]) q.push(t);
      else if (T.relaxPending[t] > 0) {
        // going idle: flush the batched small changes to the GPU
        T.relaxPending[t] = 0;
        T.markTile(t, true);
      }
    }
  }

  /** Batch relaxation changes: flag a tile dirty only once enough height moved (or when it goes idle). */
  private pend(t: number, moved: number): void {
    const T = this.g.tiles;
    const p = T.relaxPending[t] + moved;
    if (p > 2e-5) {
      T.relaxPending[t] = 0;
      T.markTile(t, true);
    } else T.relaxPending[t] = p;
  }

  /** One Gauss-Seidel sweep over a tile's edges (+ its upper/left boundary edges). Returns the moved height. */
  private relaxTile(t: number): number {
    const g = this.g;
    const T = g.tiles;
    const nx = g.nx;
    const nz = g.nz;
    const tx = T.tx;
    const ti = t % tx;
    const tj = (t - ti) / tx;
    const i0 = ti * TILE;
    const j0 = tj * TILE;
    const i1 = Math.min(nx, i0 + TILE);
    const j1 = Math.min(nz, j0 + TILE);
    let inner = 0;
    let fl = 0;
    let fr = 0;
    let fu = 0;
    let fd = 0;
    for (let j = j0; j < j1; j++) {
      const row = j * nx;
      for (let i = i0; i < i1; i++) {
        const k = row + i;
        if (i + 1 < nx) {
          const m = this.edge(k, k + 1);
          if (i + 1 === i1) fr += m;
          else inner += m;
        }
        if (j + 1 < nz) {
          const m = this.edge(k, k + nx);
          if (j + 1 === j1) fd += m;
          else inner += m;
        }
        if (i === i0 && i > 0) fl += this.edge(k, k - 1);
        if (j === j0 && j > 0) fu += this.edge(k, k - nx);
      }
    }
    const total = inner + fl + fr + fu + fd;
    if (total > 1e-9) {
      this.pend(t, total);
      g.version++;
      const until = g.time + 0.5;
      if (fl > 1e-9) {
        this.pend(t - 1, fl);
        T.activateRelaxTile(t - 1, until);
      }
      if (fr > 1e-9 && ti + 1 < tx) {
        this.pend(t + 1, fr);
        T.activateRelaxTile(t + 1, until);
      }
      if (fu > 1e-9) {
        this.pend(t - tx, fu);
        T.activateRelaxTile(t - tx, until);
      }
      if (fd > 1e-9 && tj + 1 < T.tz) {
        this.pend(t + tx, fd);
        T.activateRelaxTile(t + tx, until);
      }
    }
    return total;
  }

  /** Move material across the edge a-b if the slope exceeds the donor's angle of repose. Returns height moved. */
  private edge(a: number, b: number): number {
    const g = this.g;
    const H = g.height;
    let dh = H[a] - H[b];
    let d = a;
    let r = b;
    if (dh < 0) {
      dh = -dh;
      d = b;
      r = a;
    }
    if (dh <= this.minThr) return 0;
    const cell = g.cell;
    const Gv = g.gravel;
    const Lv = g.loose;
    const G = Gv[d];
    const L = Lv[d];
    const wetF = sstep(0.35, 0.9, g.wetness[d]);
    const mob = G + L;
    let moved = 0;
    if (mob > 1e-7) {
      const gs = G / mob;
      const thr = (gs * this.tanG + (1 - gs) * (this.tanL - (this.tanL - this.tanM) * wetF)) * cell;
      if (dh > thr) {
        let m = this.rate * (dh - thr);
        if (m > mob) m = mob;
        const mg = m * gs;
        const ml = m - mg;
        Gv[d] = G - mg;
        Lv[d] = L - ml;
        Gv[r] += mg;
        Lv[r] += ml;
        H[d] -= m;
        H[r] += m;
        dh -= 2 * m;
        moved = m;
      }
    }
    const thrF = (this.tanF - (this.tanF - this.tanFW) * wetF) * cell;
    if (dh > thrF) {
      // cohesive wall too steep: it crumbles, the crumbs land as loose soil below
      const m = this.rate * 0.5 * (dh - thrF);
      H[d] -= m;
      H[r] += m;
      Lv[r] += m;
      moved += m;
    }
    return moved;
  }

  /** Grass recovery and drying for up to `maxTiles` tiles that are due. */
  slowStep(maxTiles: number): void {
    const g = this.g;
    const T = g.tiles;
    const q = T.slow;
    const now = g.time;
    const period = g.params.slowPeriod;
    let n = 0;
    while (n < maxTiles && q.length > 0) {
      const t = q.peek();
      const dtT = now - T.slowLast[t];
      if (dtT < period) break; // queue is ordered by last update
      q.pop();
      n++;
      T.slowLast[t] = now;
      if (this.slowTile(t, dtT)) q.push(t);
    }
  }

  private slowTile(t: number, dtT: number): boolean {
    const g = this.g;
    const T = g.tiles;
    const nx = g.nx;
    const tx = T.tx;
    const ti = t % tx;
    const tj = (t - ti) / tx;
    const i0 = ti * TILE;
    const j0 = tj * TILE;
    const i1 = Math.min(nx, i0 + TILE);
    const j1 = Math.min(g.nz, j0 + TILE);
    const P = g.params;
    const kf = dtT / P.flatTau;
    let kd = dtT / P.dryTau;
    if (kd > 1) kd = 1;
    const GF = g.grassFlat;
    const GR = g.grass;
    const GR0 = g.grass0;
    const CV = g.compaction;
    const kDmg = P.flatDamageSlow;
    const kCmp = P.flatCompactSlow;
    const kMat = Math.min(0.95, Math.max(0, P.flatMatHold));
    const W = g.wetness;
    const W0 = g.wetness0;
    let pending = false;
    let changed = false;
    for (let j = j0; j < j1; j++) {
      const row = j * nx;
      for (let i = i0; i < i1; i++) {
        const k = row + i;
        let gf = GF[k];
        if (gf > 0) {
          const gr = GR[k];
          if (gr < 0.02) gf = 0;
          else {
            // damaged turf stands up more slowly, and turf on packed soil (a regularly used line) stays matted
            const g0 = GR0[k];
            let dmg = g0 > 0.05 ? 1 - gr / g0 : 1 - gr;
            dmg = dmg < 0 ? 0 : dmg > 1 ? 1 : dmg;
            let f = (kf * (1 - kMat * gf)) / (1 + kDmg * dmg + kCmp * sstep(0.5, 0.85, CV[k]));
            if (f > 1) f = 1;
            gf -= gf * f;
            if (gf < 0.004) gf = 0;
          }
          GF[k] = gf;
          changed = true;
          if (gf > 0) pending = true;
        }
        const w = W[k];
        const w0 = W0[k];
        if (w > w0) {
          let nw = w - (w - w0) * kd;
          if (nw - w0 < 0.002) nw = w0;
          else pending = true;
          W[k] = nw;
          changed = true;
        }
      }
    }
    if (changed) {
      T.markTile(t, false);
      g.version++;
    }
    return pending;
  }
}
