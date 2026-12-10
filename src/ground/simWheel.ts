// Tyre → ground interaction (GroundSim.applyWheel). Owner: ground-sim. The model is documented in GroundSim.ts.
//
// Implementation notes
// * The contact patch (W x Lp rectangle aligned with the wheel heading) is swept along the segment exactly: for
//   each cell the time interval spent under the moving patch is solved analytically per axis. This yields the
//   pass fraction (rolling processes) and time under the patch (slip work) without gaps or double counting.
// * All material moved by one segment (berms, bow wave, roost pile, gravel scatter) is accumulated in a small
//   scratch window and applied after the cell loop (Jacobi style), so the result does not depend on the order in
//   which cells are visited.
// * Ejecta are accumulated per wheel and kind and emitted at ~60 Hz with volume-weighted positions and velocities
//   from the tread kinematics; tiny remainders are re-deposited locally so volume is always conserved.
import { GRAVITY } from '../core/config';
import type { Ejecta, MaterialKind, WheelGroundContact } from '../core/types';
import type { GroundSim } from './GroundSim';

const SCR = 64;
const MARGIN = 8;
/** wheel slots (WheelGroundContact.wheel = car * 4 + wheel: the player's car and up to 7 opponents); a power of 2 */
const MAXW = 32;
/** lateral samples of the tread's pressure profile (across the tyre width, edge to edge) */
const NLAT = 9;
/** sample positions across the tread as a fraction of the width (-0.5 .. 0.5) */
const LAT_U = new Float32Array(NLAT);
/** flat-ground pressure profile at the samples: crowned tread 1 - (2v/W)^4, 5 % at the shoulders */
const LAT_P0 = new Float32Array(NLAT);
let LAT_SUU = 0;
let LAT_SP0 = 0;
for (let i = 0; i < NLAT; i++) {
  const u = i / (NLAT - 1) - 0.5;
  LAT_U[i] = u;
  const q = (2 * u) ** 4;
  LAT_P0[i] = Math.max(0.05, 1 - q);
  LAT_SUU += u * u;
  LAT_SP0 += LAT_P0[i];
}

const sstep = (e0: number, e1: number, x: number): number => {
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
};

/** clamp with a fallback for NaN / ±Infinity */
const num = (v: number, lo: number, hi: number, fallback: number): number =>
  v >= lo ? (v <= hi ? v : hi) : v < lo ? lo : fallback;

/** Per-wheel pending ejecta + latest kinematics. */
class WheelAcc {
  dVol = 0;
  dX = 0;
  dZ = 0;
  dAge = 0;
  gVol = 0;
  gX = 0;
  gZ = 0;
  gAge = 0;
  clip = 0;
  cX = 0;
  cZ = 0;
  cAge = 0;
  dust = 0;
  water = 0;
  wAge = 0;
  idle = 0;
  fx = 0;
  fz = -1;
  vpx = 0;
  vpz = 0;
  /** wheel surface speed relative to the hub (m/s, + = rolling forward) */
  tread = 0;
  /** wheelspin (true) vs braking / locked wheel (false) */
  spinning = false;
  sl = 0;
  st = 0;
  aL = 1;
  speed = 0;
  y = 0;
  wet = 0;
  px = 0;
  pz = 0;
  hw = 0.034;

  clear(): void {
    this.dVol = this.dX = this.dZ = this.dAge = 0;
    this.gVol = this.gX = this.gZ = this.gAge = 0;
    this.clip = this.cX = this.cZ = this.cAge = 0;
    this.dust = this.water = this.wAge = this.idle = 0;
    this.vpx = this.vpz = this.tread = this.sl = this.st = this.speed = 0;
    this.spinning = false;
  }
}

export class WheelDeformer {
  private readonly addL = new Float32Array(SCR * SCR);
  private readonly addG = new Float32Array(SCR * SCR);
  private wi0 = 0;
  private wj0 = 0;
  private ww = 0;
  private wh = 0;
  // bounds of splat targets in the current segment (cells)
  private mi0 = 0;
  private mi1 = 0;
  private mj0 = 0;
  private mj1 = 0;
  private readonly acc: WheelAcc[] = [];
  private readonly ej: Ejecta = { kind: 'dirt', x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, volume: 0, size: 0.004, count: 1 };
  /** lateral pressure profile of this call (relative to the patch mean pressure * 1.25, see buildLateral) */
  private readonly latProf = new Float32Array(NLAT);
  private readonly latH = new Float32Array(NLAT);

  // ---- per-call constants ----
  private cFx = 0;
  private cFz = -1;
  private cW = 0.068;
  private cHW = 0.034;
  private cHL = 0.018;
  private cP = 5000;
  private cAL = 1;
  private cSlipPow = 0;
  private cSlipF = 0;
  private cFEj = 0;
  private cSideR = 0.5;
  private cSlide = 0;
  /** bulldozing factor of this patch: grows with sinkage ~ sqrt(pressure), 1 at the typical static patch */
  private cPushLoad = 1;
  private cMl = -1;
  private cLat = 1;
  private cTyreWet = 0;
  private cWheel = 0;
  /** mud pickup allowed (wet ground) / shedding allowed (drier ground) */
  private cMudPick = false;
  private cMudDrop = false;
  /** room left on the tyre for mud (m^3) and picked-up height this call */
  private mudRoom = 0;
  private picked = 0;
  // ---- per-call accumulators (height units * position) ----
  private eS = 0;
  private eSX = 0;
  private eSZ = 0;
  private eG = 0;
  private eGX = 0;
  private eGZ = 0;
  private eC = 0;
  private eCX = 0;
  private eCZ = 0;
  private anySlow = false;

  constructor(private readonly g: GroundSim) {
    for (let i = 0; i < MAXW; i++) this.acc.push(new WheelAcc());
  }

  reset(): void {
    for (const a of this.acc) a.clear();
  }

  apply(c: WheelGroundContact): void {
    const g = this.g;
    const P = g.params;
    let load = c.load;
    if (!(load > 0)) return;
    if (load > 1000) load = 1000;
    const x1 = c.x1;
    const z1 = c.z1;
    if (!(Number.isFinite(x1) && Number.isFinite(z1))) return;
    if (x1 < g.minX - 0.3 || x1 > g.maxX + 0.3 || z1 < g.minZ - 0.3 || z1 > g.maxZ + 0.3) return;
    let x0 = c.x0;
    let z0 = c.z0;
    if (!(Number.isFinite(x0) && Number.isFinite(z0))) {
      x0 = x1;
      z0 = z1;
    }
    const dt = num(c.dt, 1e-4, 0.05, 1 / 120);
    let dx = x1 - x0;
    let dz = z1 - z0;
    let dist = Math.sqrt(dx * dx + dz * dz);
    // a segment much longer than the reported speeds allow (respawn, landing after a jump) is not rolled over
    const vMax = (Number.isFinite(c.speed) ? Math.abs(c.speed) : 0) + Math.abs(Number.isFinite(c.slipLat) ? c.slipLat : 0);
    if (dist > P.teleportDist || dist > Math.max(0.15, vMax * dt * 3)) {
      x0 = x1;
      z0 = z1;
      dx = dz = dist = 0;
    }
    let fx = c.fwdX;
    let fz = c.fwdZ;
    const fl = Math.sqrt(fx * fx + fz * fz);
    if (!(fl > 1e-6 && fl < 1e6)) {
      if (dist > 1e-6) {
        fx = dx / dist;
        fz = dz / dist;
      } else {
        fx = 0;
        fz = -1;
      }
    } else {
      fx /= fl;
      fz /= fl;
    }
    const W = num(c.width, 0.02, 0.2, 0.068);
    const R = num(c.radius, 0.02, 0.3, 0.072);
    const sl = num(c.slipLong, -60, 60, 0);
    const st = num(c.slipLat, -60, 60, 0);
    const speed = num(c.speed, 0, 80, dist / dt);
    const wi = (c.wheel | 0) & (MAXW - 1);
    const A = this.acc[wi];

    // ---- surface at the patch → patch geometry ----
    const s = g.probe(x1, z1);
    const water = s.water;
    const wetAt = s.wetness;
    const muAt = s.mu;
    const looseAt = s.loose;
    const grassAt = s.grass;
    const gravelAt = s.gravel;
    const hAt = s.height;
    let defl = load / P.tyreStiffness;
    if (defl > 0.4 * R) defl = 0.4 * R;
    // a tyre sitting in a hole / rut touches a longer arc: Lp = 2 sqrt(2 R (deflection + sinkage))
    // (a hollow along the rolling direction: a wheelspin hole or the end of a rut. A long rut of even depth does
    // not lengthen the patch — the tyre rolls on its flat floor like on the surface, so the pressure stays up)
    const ra = 0.6 * R;
    let sunk = 0.5 * (g.heightAt(x1 + fx * ra, z1 + fz * ra) + g.heightAt(x1 - fx * ra, z1 - fz * ra)) - hAt;
    if (!(sunk > 0)) sunk = 0;
    else if (sunk > 0.5 * R) sunk = 0.5 * R;
    let Lp = 2 * Math.sqrt(2 * R * (defl + s.softness * P.softSink + 0.5 * sunk));
    if (Lp < 0.012) Lp = 0.012;
    else if (Lp > 1.3 * R) Lp = 1.3 * R;
    this.cFx = fx;
    this.cFz = fz;
    this.cW = W;
    this.cHW = W * 0.5;
    this.cHL = Lp * 0.5;
    this.cP = load / (W * Lp);
    // the tread rests on the high spots across its width (rut walls, ridges between grooves, berm crests)
    this.buildLateral(x1, z1, -fz, fx, W, defl + s.softness * P.softSink);

    // ---- slip ----
    const asl = Math.abs(sl);
    const ast = Math.abs(st);
    const vs = Math.sqrt(sl * sl + st * st);
    const aL = asl + ast > 1e-6 ? asl / (asl + ast) : 1;
    this.cAL = aL;
    this.cSlipPow = vs > 0.02 ? muAt * Math.tanh(vs / P.slipSat) * vs : 0;
    this.cSlipF = Math.tanh(vs / 1.5);
    // wheelspin (forwards or in reverse): the tread runs faster than the ground in the same direction
    // (slipLong and tread speed share the sign); otherwise the wheel is braking / locked and ploughs
    const vLong0 = dist > 1e-7 ? (dx * fx + dz * fz) / dt : 0;
    const spinning = sl * (vLong0 + sl) > 0;
    let ejL = P.ejectSpin * sstep(0.3, 3, asl);
    if (!spinning) ejL *= 0.25; // braking mostly ploughs material ahead
    const ejT = P.ejectSlide * sstep(0.8, 4, ast);
    let fEj = (aL * ejL + (1 - aL) * ejT) * (1 + 0.25 * sstep(0.5, 0.9, wetAt));
    if (fEj > 0.85) fEj = 0.85;
    this.cFEj = fEj;
    this.cSideR = 0.5 + 0.5 * Math.tanh(st / 0.6);
    let slide = (P.slidePush * ast) / (speed + 0.5);
    if (slide > 4) slide = 4;
    this.cSlide = slide;
    let pl = this.cP / (0.6 * P.pRef);
    if (!(pl > 0)) pl = 0;
    else if (pl > 3) pl = 3;
    this.cPushLoad = Math.sqrt(pl);
    this.cMl = sl >= 0 ? -1 : 1;
    this.cLat = st >= 0 ? 1 : -1;
    this.cTyreWet = g.tyreWet[wi];
    this.cWheel = wi;
    this.cMudPick = wetAt > 0.45 && looseAt > 1e-4;
    this.cMudDrop = wetAt < 0.4 && water <= 0;
    this.mudRoom = Math.max(0, P.mudCapacity - g.tyreMud[wi]);
    this.picked = 0;

    this.eS = this.eSX = this.eSZ = 0;
    this.eG = this.eGX = this.eGZ = 0;
    this.eC = this.eCX = this.eCZ = 0;
    this.anySlow = false;

    let nSeg = 1;
    if (dist > P.maxSegment) nSeg = Math.ceil(dist / P.maxSegment);
    const sdt = dt / nSeg;
    let changed = false;
    for (let q = 0; q < nSeg; q++) {
      const a = q / nSeg;
      const b = (q + 1) / nSeg;
      if (this.segment(x0 + dx * a, z0 + dz * a, x0 + dx * b, z0 + dz * b, sdt, 0)) changed = true;
    }
    // a parked car converges to a steady state: stop bumping the version (autosave) once nothing changes
    if (changed) g.version++;
    if (this.picked > 0) g.tyreMud[wi] += this.picked * g.cell * g.cell;

    // ---- tyre water: wet tyres print wet tracks and dry over a few metres ----
    let tw = g.tyreWet[wi];
    if (water > 0.003 || wetAt > 0.8) tw += (1 - tw) * Math.min(1, dt * 10);
    else tw *= Math.exp(-dist / P.tyreDryDist);
    g.tyreWet[wi] = tw;

    // ---- kinematics for ejecta velocities ----
    const rx = -fz;
    const rz = fx;
    A.fx = fx;
    A.fz = fz;
    if (dist > 1e-7) {
      A.vpx = dx / dt;
      A.vpz = dz / dt;
    } else {
      A.vpx = A.vpz = 0;
    }
    const vLong = A.vpx * fx + A.vpz * fz;
    A.tread = vLong + sl; // slipLong := wheel surface speed - ground speed along fwd
    A.spinning = spinning;
    A.sl = sl;
    A.st = st;
    A.aL = aL;
    A.speed = speed;
    A.y = hAt;
    A.wet = wetAt;
    A.px = x1;
    A.pz = z1;
    A.hw = this.cHW;
    A.idle = 0;

    // ---- accumulate this call's ejecta (positions shifted to the release edge of the patch) ----
    const ca = g.cell * g.cell;
    const offX = (this.cMl * fx * this.cHL) * aL + this.cLat * rx * this.cHW * (1 - aL);
    const offZ = (this.cMl * fz * this.cHL) * aL + this.cLat * rz * this.cHW * (1 - aL);
    if (this.eS > 0) {
      const v = this.eS * ca;
      A.dVol += v;
      A.dX += (this.eSX / this.eS + offX) * v;
      A.dZ += (this.eSZ / this.eS + offZ) * v;
    }
    if (this.eG > 0) {
      const v = this.eG * ca;
      A.gVol += v;
      A.gX += (this.eGX / this.eG + offX) * v;
      A.gZ += (this.eGZ / this.eG + offZ) * v;
    }
    if (this.eC > 0) {
      const v = this.eC * ca;
      A.clip += v;
      A.cX += (this.eCX / this.eC + offX) * v;
      A.cZ += (this.eCZ / this.eC + offZ) * v;
    }
    if (A.dVol > 0) A.dAge += dt;
    if (A.gVol > 0) A.gAge += dt;
    if (A.clip > 0) A.cAge += dt;

    // dust: dry, bare, fast dirt (and wheelspin on it)
    if (wetAt < 0.35 && grassAt < 0.35 && gravelAt < 0.006 && water <= 0) {
      const sp = Math.max(0, speed - 1.5) + 0.6 * Math.max(0, vs - 1);
      if (sp > 0) {
        A.dust += P.dustRate * sp * (0.35 + sstep(0, 0.008, looseAt)) * (1 - wetAt / 0.35) * (1 - grassAt / 0.35) * dt;
      }
    }
    // spray when the tyre runs through water
    if (water > 0.001) {
      A.water += P.splashRate * Math.min(water, 0.05) * (speed + 0.5 * vs) * dt;
      A.wAge += dt;
    }

    this.emit(A, false);
  }

  /** Called every tick: flush ejecta of wheels that stopped touching the ground. */
  idle(dt: number): void {
    for (let i = 0; i < MAXW; i++) {
      const A = this.acc[i];
      if (A.dVol === 0 && A.gVol === 0 && A.clip === 0) continue;
      A.idle += dt;
      if (A.idle > 0.05) this.emit(A, true);
    }
  }

  // ------------------------------------------------------------------------------------------------

  /**
   * Lateral pressure distribution of the tread at (x, z) (axle direction (rx, rz), width W). On flat ground it is
   * the crowned profile LAT_P0. The tyre + soil act like a Winkler foundation with an effective penetration `d0`
   * (tyre deflection + sinkage): pressure ~ max(0, ground - tread surface). Relief narrower than the tyre (rut
   * walls, ridges between parallel grooves, berm crests) therefore carries more of the load and the hollows less,
   * while the mean cross slope (camber, the tyre tilts with the car) is removed first. The total load is unchanged.
   * Consequence: a tyre running a little off an existing rut erodes the wall it rides on instead of carving a
   * second groove beside it, ridges between grooves are flattened, and repeated passes with some line wander
   * dig one flat-bottomed trough with walls at the edges of the used band — a groove that holds the car.
   */
  private buildLateral(x: number, z: number, rx: number, rz: number, W: number, d0: number): void {
    const g = this.g;
    const h = this.latH;
    const out = this.latProf;
    let sh = 0;
    let suh = 0;
    for (let i = 0; i < NLAT; i++) {
      const v = LAT_U[i] * W;
      const hi = g.heightAt(x + rx * v, z + rz * v);
      h[i] = hi;
      sh += hi;
      suh += LAT_U[i] * hi;
    }
    const mean = sh / NLAT;
    const slope = suh / LAT_SUU;
    let dev = 0;
    for (let i = 0; i < NLAT; i++) {
      const r = h[i] - mean - slope * LAT_U[i];
      h[i] = r;
      const a = r < 0 ? -r : r;
      if (a > dev) dev = a;
    }
    if (!(d0 > 5e-4)) d0 = 5e-4;
    if (!(dev > 0.03 * d0) || !(dev < 1)) {
      out.set(LAT_P0);
      return;
    }
    // tread surface at height c - d0 * P0: find c with sum(max(0, h + d0 P0 - c)) = d0 * sum(P0)
    const target = d0 * LAT_SP0;
    let lo = -dev - d0;
    let hi = dev + d0;
    for (let it = 0; it < 16; it++) {
      const c = 0.5 * (lo + hi);
      let f = 0;
      for (let i = 0; i < NLAT; i++) {
        const p = h[i] + d0 * LAT_P0[i] - c;
        if (p > 0) f += p;
      }
      if (f > target) lo = c;
      else hi = c;
    }
    const c = 0.5 * (lo + hi);
    const inv = 1 / d0;
    for (let i = 0; i < NLAT; i++) {
      let p = (h[i] + d0 * LAT_P0[i] - c) * inv;
      if (!(p > 0.02)) p = 0.02;
      else if (p > 3) p = 3;
      out[i] = p;
    }
  }

  /** Deform the cells swept by the patch from a to b. Returns true if any cell value changed. */
  private segment(ax: number, az: number, bx: number, bz: number, dts: number, depth: number): boolean {
    const g = this.g;
    const P = g.params;
    const nx = g.nx;
    const nz = g.nz;
    const cell = g.cell;
    const inv = 1 / cell;
    const minX = g.minX;
    const minZ = g.minZ;
    const fx = this.cFx;
    const fz = this.cFz;
    const rx = -fz;
    const rz = fx;
    const hl = this.cHL;
    const hw = this.cHW;
    const W = this.cW;
    const Dx = bx - ax;
    const Dz = bz - az;
    const dist = Math.sqrt(Dx * Dx + Dz * Dz);
    const Du = Dx * fx + Dz * fz;
    const Dv = Dx * rx + Dz * rz;
    const ex = Math.abs(fx) * hl + Math.abs(rx) * hw;
    const ez = Math.abs(fz) * hl + Math.abs(rz) * hw;
    let ci0 = Math.ceil((Math.min(ax, bx) - ex - minX) * inv - 0.5);
    let ci1 = Math.floor((Math.max(ax, bx) + ex - minX) * inv - 0.5);
    let cj0 = Math.ceil((Math.min(az, bz) - ez - minZ) * inv - 0.5);
    let cj1 = Math.floor((Math.max(az, bz) + ez - minZ) * inv - 0.5);
    if (ci0 < 0) ci0 = 0;
    if (cj0 < 0) cj0 = 0;
    if (ci1 > nx - 1) ci1 = nx - 1;
    if (cj1 > nz - 1) cj1 = nz - 1;
    if (ci1 < ci0 || cj1 < cj0) return false;
    const wi0 = Math.max(0, ci0 - MARGIN);
    const wi1 = Math.min(nx, ci1 + 1 + MARGIN);
    const wj0 = Math.max(0, cj0 - MARGIN);
    const wj1 = Math.min(nz, cj1 + 1 + MARGIN);
    const ww = wi1 - wi0;
    const wh = wj1 - wj0;
    if (ww > SCR || wh > SCR) {
      if (depth < 8) {
        const mx = (ax + bx) * 0.5;
        const mz = (az + bz) * 0.5;
        const c1 = this.segment(ax, az, mx, mz, dts * 0.5, depth + 1);
        const c2 = this.segment(mx, mz, bx, bz, dts * 0.5, depth + 1);
        return c1 || c2;
      }
      return false;
    }
    this.wi0 = wi0;
    this.wj0 = wj0;
    this.ww = ww;
    this.wh = wh;
    this.mi0 = ci0;
    this.mi1 = ci1;
    this.mj0 = cj0;
    this.mj1 = cj1;
    const addL = this.addL;
    const addG = this.addG;
    for (let r = 0; r < wh; r++) {
      addL.fill(0, r * SCR, r * SCR + ww);
      addG.fill(0, r * SCR, r * SCR + ww);
    }

    // motion direction and mean chord of the patch along it (pass fraction = travelled / chord)
    let mdx = fx;
    let mdz = fz;
    let invChord = 0;
    if (dist > 1e-7) {
      mdx = Dx / dist;
      mdz = Dz / dist;
      const mf = Math.abs(mdx * fx + mdz * fz);
      const mr = Math.abs(mdx * rx + mdz * rz);
      const chord = (2 * hl * W) / (2 * hl * mr + W * mf);
      invChord = dist / chord;
    }
    const creep = dts / P.creepTime;
    const front = Du >= 0 ? 1 : -1;

    const H = g.height;
    const B = g.base;
    const GV = g.gravel;
    const LV = g.loose;
    const CV = g.compaction;
    const GR = g.grass;
    const GR0 = g.grass0;
    const GF = g.grassFlat;
    const FX = g.flatDirX;
    const FZ = g.flatDirZ;
    const WV = g.wetness;
    const W0 = g.wetness0;

    const pRef = P.pRef;
    const invPRef = 1 / pRef;
    const pPatch = this.cP * 1.25; // crowned profile mean is 0.8
    const slipPow = this.cSlipPow;
    const slipF = this.cSlipF;
    const fEj = this.cFEj;
    const keep = 1 - fEj;
    const aL = this.cAL;
    const sideR0 = this.cSideR;
    const sideK = 0.5 - Math.abs(sideR0 - 0.5);
    const latProf = this.latProf;
    const slideK = 1 + this.cSlide;
    const pushLoad = this.cPushLoad;
    const bow = P.bowShare;
    const tyreWet = this.cTyreWet;
    const mudPick = this.cMudPick;
    const ca = cell * cell;
    const mlx = this.cMl * fx;
    const mlz = this.cMl * fz;
    // bulldozed soil spills just beyond the tyre edge
    const o1 = hw + 0.8 * cell;
    const o2 = hw + 2.4 * cell;
    // soil shoved by a sliding sidewall / flicked off the tread edges lands further out
    const oL1 = hw + 1.2 * cell;
    const oL2 = hw + 3.6 * cell;
    const oBack1 = hl + 0.8 * cell;
    const oBack2 = hl + 2.0 * cell;
    const oFront = hl + 0.7 * cell;
    const backKeep = P.roostBackShare;
    const gWin0 = P.gravelWindrow0;
    const gWin1 = P.gravelWindrow1 - P.gravelWindrow0;
    const kDigG = P.kDigGravel;
    const kDigL = P.kDigLoose;
    const kDigF = P.kDigFirm;
    const hdDry = P.hardDepthDry;
    const hdWet = P.hardDepthWet;
    const hdc0 = P.creepDepthDry;
    const floorDry = P.digFloorDry;
    const floorWet = P.digFloorWet;
    const rand = g.rand;
    let compacted = 0;
    let changed = false;

    for (let j = cj0; j <= cj1; j++) {
      const zc = minZ + (j + 0.5) * cell;
      const az_ = zc - az;
      for (let i = ci0; i <= ci1; i++) {
        const xc = minX + (i + 0.5) * cell;
        const ax_ = xc - ax;
        const u = ax_ * fx + az_ * fz;
        const v = ax_ * rx + az_ * rz;
        // time interval [lo, hi] (fraction of the segment) during which the cell is under the patch
        let lo = 0;
        let hi = 1;
        if (Du > 1e-9 || Du < -1e-9) {
          const t1 = (u - hl) / Du;
          const t2 = (u + hl) / Du;
          if (t1 < t2) {
            if (t1 > lo) lo = t1;
            if (t2 < hi) hi = t2;
          } else {
            if (t2 > lo) lo = t2;
            if (t1 < hi) hi = t1;
          }
        } else if (u > hl || u < -hl) continue;
        if (Dv > 1e-9 || Dv < -1e-9) {
          const t1 = (v - hw) / Dv;
          const t2 = (v + hw) / Dv;
          if (t1 < t2) {
            if (t1 > lo) lo = t1;
            if (t2 < hi) hi = t2;
          } else {
            if (t2 > lo) lo = t2;
            if (t1 < hi) hi = t1;
          }
        } else if (v > hw || v < -hw) continue;
        if (hi <= lo) continue;
        const dtau = hi - lo;
        const tm = 0.5 * (lo + hi);
        const um = u - Du * tm;
        const vm = v - Dv * tm;
        // lateral pressure profile (relief-aware, see buildLateral)
        let lt = (vm / W + 0.5) * (NLAT - 1);
        if (!(lt > 0)) lt = 0;
        else if (lt > NLAT - 1.0001) lt = NLAT - 1.0001;
        const li = lt | 0;
        const prof = latProf[li] + (latProf[li + 1] - latProf[li]) * (lt - li);
        // soil squeezed / swept from under the right half of the tread leaves over its right edge (Prandtl
        // failure is symmetric about the load), shifted to the slide side when the tyre slips sideways
        let sv = (4 * vm) / W;
        sv = sv > 1 ? 1 : sv < -1 ? -1 : sv;
        const sideR = sideR0 + sideK * sv;
        const pc = pPatch * prof;
        let pr = pc * invPRef;
        if (pr > 2.5) pr = 2.5;
        // rolling passes (load cycles) vs. sustained static load: a parked tyre consolidates the soil under it
        // (compaction, bearing failure, grass flattening — all bounded) but does not bulldoze, scuff turf, push
        // gravel aside or accumulate cyclic creep, which only load/unload cycles do.
        const pfRoll = dtau * invChord;
        const pf = pfRoll + dtau * creep;
        const tu = dts * dtau;
        const k = j * nx + i;

        let G = GV[k];
        let L = LV[k];
        let h = H[k];
        let c = CV[k];
        let gr = GR[k];
        let wv = WV[k];
        const dep = B[k] - h;
        const dpos = dep > 0 ? dep : 0;
        const wetF = sstep(0.3, 0.95, wv);
        const gSh = G >= 0.03 ? 1 : G / 0.03;
        let side = 0;
        let fwdPile = 0;
        let backS = 0;
        let latS = 0;
        let sideG = 0;
        let backG = 0;
        let latG = 0;
        let ejS = 0;
        let ejG = 0;
        let clip = 0;

        // 1. grass: flatten in the travel direction, trample
        if (gr > 0.003) {
          const fl0 = GF[k];
          let a = P.kFlatten * pf * pr;
          if (a > 1) a = 1;
          const nf = Math.fround(fl0 + (1 - fl0) * a);
          if (nf !== fl0) changed = true;
          GF[k] = nf;
          const wb = fl0 < 0.02 ? 1 : a;
          let ddx = FX[k] * (1 - wb) + mdx * wb;
          let ddz = FZ[k] * (1 - wb) + mdz * wb;
          const dl = Math.sqrt(ddx * ddx + ddz * ddz);
          if (dl > 1e-6) {
            ddx /= dl;
            ddz /= dl;
          } else {
            ddx = mdx;
            ddz = mdz;
          }
          if (Math.fround(ddx) !== FX[k] || Math.fround(ddz) !== FZ[k]) changed = true;
          FX[k] = ddx;
          FZ[k] = ddz;
          // rolling wear: every load cycle bruises the leaves and crushes crowns. Turf that is already thinned has
          // lost its protective mat and wears faster (healthy -> stressed/yellow -> thin -> bare line).
          const g0 = GR0[k];
          let dmg = g0 > 0.05 ? 1 - gr / g0 : 0;
          dmg = dmg < 0 ? 0 : dmg > 1 ? 1 : dmg;
          let tr = P.kTrample * pfRoll * pr * (0.6 + 0.8 * wetF) * (1 + P.trampleDamageBoost * dmg);
          if (tr > gr) tr = gr;
          gr -= tr;
          this.anySlow = true;
        }

        // 2. loose layer: compaction into firm soil + lateral bulldozing
        if (L > 1e-7) {
          const sat = sstep(0.75, 1.0, wv);
          // a thin dusting is pressed into the packed surface (the line stays clean), a thick layer is mostly
          // bulldozed aside
          let lc = L * P.kLooseCompact * pf * pr * (1 - 0.7 * sat) * (1 + P.thinLooseCompact * (1 - sstep(0, 0.004, L)));
          let lp = L * P.kLoosePush * pfRoll * (0.35 + 0.65 * sstep(0, 0.01, L)) * slideK * pushLoad * (1 + wetF);
          const tot = lc + lp;
          // below 0.01 um per call the layer is consolidated (a parked tyre would otherwise creep on for minutes)
          if (tot > 1e-8) {
            if (tot > 0.9 * L) {
              const f = (0.9 * L) / tot;
              lc *= f;
              lp *= f;
            }
            L -= lc + lp;
            const lost = lc * P.looseVoid;
            h -= lost + lp;
            compacted += lost;
            // fresh soil incorporated into the firm top is less compacted
            if (c > 0.3) {
              let f = (lc - lost) / 0.02;
              if (f > 1) f = 1;
              c -= (c - 0.3) * f;
            }
            side += lp * (1 - bow);
            fwdPile += lp * bow;
          }
        }

        // 3. firm soil compaction towards c_eq(p)
        let ceq = P.cEqRef * Math.pow(pc * invPRef, P.cEqExp);
        if (ceq > 0.98) ceq = 0.98;
        if (c < ceq - 1e-3) {
          const moist = wv < 0.6 ? 0.6 + wv : Math.max(0.3, 1.2 - 1.6 * (wv - 0.6));
          let rate = P.kCompact * pf * moist * (1 - P.rootCompactShield * gr) * (1 - 0.7 * gSh) * (1 - 0.5 * sstep(0, 0.015, L));
          if (rate > 1) rate = 1;
          const dc = (ceq - c) * rate;
          c += dc;
          const sink = P.sinkFull * dc * (1 - P.rootSinkShield * gr);
          h -= sink;
          compacted += sink;
        }

        // 4. bearing failure: plastic sinkage, soil squeezed aside (berms) and ahead (bow wave)
        const cEff = c + (1 - c) * P.rootStrength * gr;
        const hd = hdDry + (hdWet - hdDry) * wetF;
        const dd = 1 + dpos / hd;
        const q0 = P.qBear * (1 - 0.8 * wetF) * (1 + 2 * gSh);
        const qb = q0 * (0.2 + 0.8 * cEff * Math.sqrt(cEff)) * dd * dd;
        const ratio = pc / qb;
        let dzp = 0;
        if (ratio > 1) {
          let over = ratio - 1;
          if (over > 2) over = 2;
          dzp = P.zPlastic * pf * over;
        }
        // cyclic creep (permanent deformation per load cycle below failure). Packing and depth slow it far less
        // than they raise the failure load, so a used line keeps deepening lap after lap; it fades out towards the
        // dry subsoil floor (digFloorDry, also in the wet: mud ruts are bounded by bearing failure as before).
        if (pfRoll > 0) {
          // creep capacity: gentle in dry soil; wet soil as stiff as its failure capacity (mud ruts stay bounded
          // by the soft mud flowing back in, as before)
          const cq = (0.45 + 0.55 * cEff) * (1 + dpos / hdc0);
          let rc = pc / (q0 * (cq + ((0.2 + 0.8 * cEff * Math.sqrt(cEff)) * dd * dd - cq) * wetF));
          if (rc > P.creepRatioMax) rc = P.creepRatioMax;
          const fade = dpos > 0.6 * floorDry ? 1 - sstep(0.6 * floorDry, floorDry, dpos) : 1;
          dzp += P.zCyclic * pfRoll * rc * rc * (1 - 0.85 * gr) * fade;
        }
        if (dzp > 1e-9) {
          if (dzp > P.zPlasticMax) dzp = P.zPlasticMax;
          if (L >= dzp) L -= dzp;
          else L = 0;
          h -= dzp;
          side += dzp * (1 - bow);
          fwdPile += dzp * bow;
          if (gr > 0 && ratio > 1) {
            // the turf is cut where the soil under it fails
            let tear = dzp * 60;
            if (tear > gr) tear = gr;
            gr -= tear;
            clip += tear;
          }
        }

        // 5. gravel: the tyre sinks into the loose stones and shoves them aside into windrows (much more when the
        //    tread slips or the sidewall slides); the wheel line thins until the soil shows
        if (G > 1e-6) {
          let gp = G * P.kGravelPush * pfRoll * pr * (1 + 2.5 * slipF) * slideK;
          if (gp > 0.5 * G) gp = 0.5 * G;
          G -= gp;
          h -= gp;
          sideG += gp;
        }

        // 6. slip digging (slip work → tear turf, excavate gravel → loose → firm)
        if (slipPow > 0) {
          // shear acts over the whole tread width (flatter than the pressure crown)
          let E = slipPow * pPatch * (0.45 + 0.55 * prof) * tu;
          if (gr > 0.003) {
            let tear = E * P.kTear * (1 + wetF);
            if (tear > gr) tear = gr;
            gr -= tear;
            clip += tear;
          }
          let dg = 0;
          let dl = 0;
          let df = 0;
          if (G > 0) {
            dg = E * kDigG;
            if (dg > G) dg = G;
            E -= dg / kDigG;
            G -= dg;
          }
          if (E > 0 && L > 0) {
            const kl = kDigL * (1 + 0.5 * P.wetDigBoost * wetF);
            dl = E * kl;
            if (dl > L) dl = L;
            E -= dl / kl;
            L -= dl;
          }
          if (E > 0) {
            const floor = floorDry + (floorWet - floorDry) * wetF;
            const hard = dpos > 0.6 * floor ? sstep(0.6 * floor, floor, dpos) : 0;
            if (hard < 1) {
              const kf = (kDigF * (1.25 - cEff) * (1 + P.wetDigBoost * wetF) * (1 - 0.92 * gr) * (1 - hard)) / (dd * dd);
              df = E * kf;
              if (df > P.maxDigPerCall) df = P.maxDigPerCall;
            }
          }
          h -= dg + dl + df;
          const soil = dl + df;
          ejS = soil * fEj;
          ejG = dg * fEj;
          // what the tread does not throw piles up behind the patch (roost mound) or spills off the tread edges /
          // is shoved by the sliding sidewall to the side — beside the line, where it is not simply packed again
          backS = soil * keep * aL * backKeep;
          latS = soil * keep * (1 - aL * backKeep);
          backG = dg * keep * aL * backKeep;
          latG = dg * keep * (1 - aL * backKeep);
        }

        // sticky mud clings to the tyre (shed again on drier ground, see below)
        if (mudPick && wetF > 0.45 && L > 1e-5 && this.mudRoom > 0) {
          let pk = L * P.mudPick * pfRoll * wetF;
          if (pk * ca > this.mudRoom) pk = this.mudRoom / ca;
          L -= pk;
          h -= pk;
          this.mudRoom -= pk * ca;
          this.picked += pk;
        }

        // wet tyres print wet tracks
        if (tyreWet > 0.03) {
          const w0 = W0[k];
          const tgt = w0 + (0.72 - w0) * tyreWet;
          if (wv < tgt) {
            let f = pf * 1.5;
            if (f > 1) f = 1;
            wv += (tgt - wv) * f;
            this.anySlow = true;
          }
        }

        // (NaN-safe: a corrupted layer value is scrubbed to 0)
        G = G > 0 ? G : 0;
        L = L > 0 ? L : 0;
        c = c > 0 ? (c < 1 ? c : 1) : 0;
        gr = gr > 0 ? gr : 0;
        if (
          !changed &&
          (Math.fround(h) !== H[k] || Math.fround(L) !== LV[k] || Math.fround(G) !== GV[k] ||
            Math.fround(c) !== CV[k] || Math.fround(gr) !== GR[k] || Math.fround(wv) !== WV[k])
        ) {
          changed = true;
        }
        GV[k] = G;
        LV[k] = L;
        H[k] = h;
        CV[k] = c;
        GR[k] = gr;
        WV[k] = wv;

        // ---- deferred placement of moved material ----
        // point on the patch axis at this cell's longitudinal position (at mid coverage time)
        const pcx = ax + Dx * tm;
        const pcz = az + Dz * tm;
        const axx = pcx + fx * um;
        const axz = pcz + fz * um;
        // right / left split (sideR): half each way while rolling straight, towards the slide side when the tyre
        // slips sideways (the lateral force shoves the soil outwards in a corner: berms build on the outside)
        if (side > 0) {
          const r = side * sideR;
          const l = side - r;
          if (r > 0) {
            this.splat(addL, axx + rx * o1, axz + rz * o1, r * 0.6);
            this.splat(addL, axx + rx * o2, axz + rz * o2, r * 0.4);
          }
          if (l > 0) {
            this.splat(addL, axx - rx * o1, axz - rz * o1, l * 0.6);
            this.splat(addL, axx - rx * o2, axz - rz * o2, l * 0.4);
          }
        }
        if (fwdPile > 0) {
          const ox = pcx + fx * front * oFront + rx * vm;
          const oz = pcz + fz * front * oFront + rz * vm;
          this.splat(addL, ox, oz, fwdPile);
        }
        if (backS > 0 || backG > 0) {
          const bx1 = pcx + mlx * oBack1 + rx * vm;
          const bz1 = pcz + mlz * oBack1 + rz * vm;
          const bx2 = pcx + mlx * oBack2 + rx * vm;
          const bz2 = pcz + mlz * oBack2 + rz * vm;
          if (backS > 0) {
            this.splat(addL, bx1, bz1, backS * 0.55);
            this.splat(addL, bx2, bz2, backS * 0.45);
          }
          if (backG > 0) {
            this.splat(addG, bx1, bz1, backG * 0.5);
            this.splat(addG, bx2, bz2, backG * 0.5);
          }
        }
        if (latS > 0 || latG > 0) {
          // right / left share of the side spill
          const a = latS + latG;
          const r = a * sideR;
          const l = a - r;
          const fS = latS / a;
          if (r > 0) {
            const x1 = axx + rx * oL1;
            const z1 = axz + rz * oL1;
            const x2 = axx + rx * oL2;
            const z2 = axz + rz * oL2;
            if (latS > 0) {
              this.splat(addL, x1, z1, r * fS * 0.6);
              this.splat(addL, x2, z2, r * fS * 0.4);
            }
            if (latG > 0) {
              this.splat(addG, x1, z1, r * (1 - fS) * 0.5);
              this.splat(addG, x2, z2, r * (1 - fS) * 0.5);
            }
          }
          if (l > 0) {
            const x1 = axx - rx * oL1;
            const z1 = axz - rz * oL1;
            const x2 = axx - rx * oL2;
            const z2 = axz - rz * oL2;
            if (latS > 0) {
              this.splat(addL, x1, z1, l * fS * 0.6);
              this.splat(addL, x2, z2, l * fS * 0.4);
            }
            if (latG > 0) {
              this.splat(addG, x1, z1, l * (1 - fS) * 0.5);
              this.splat(addG, x2, z2, l * (1 - fS) * 0.5);
            }
          }
        }
        if (sideG > 0) {
          // stones are shoved into windrows just beyond the tyre edges (a little random scatter in distance and
          // along the line so the ridges look like heaped stones, not extrusions)
          const r = sideG * sideR;
          const l = sideG - r;
          const jit = (rand() - 0.5) * 2 * cell;
          const jx = axx + fx * jit;
          const jz = axz + fz * jit;
          if (r > 0) {
            const o = hw + (gWin0 + gWin1 * rand()) * cell;
            this.splat(addG, jx + rx * o, jz + rz * o, r);
          }
          if (l > 0) {
            const o = hw + (gWin0 + gWin1 * rand()) * cell;
            this.splat(addG, jx - rx * o, jz - rz * o, l);
          }
        }
        if (ejS > 0) {
          this.eS += ejS;
          this.eSX += ejS * xc;
          this.eSZ += ejS * zc;
        }
        if (ejG > 0) {
          this.eG += ejG;
          this.eGX += ejG * xc;
          this.eGZ += ejG * zc;
        }
        if (clip > 0) {
          this.eC += clip;
          this.eCX += clip * xc;
          this.eCZ += clip * zc;
        }
      }
    }
    g.stats.compactedVolume += compacted * cell * cell;

    // shed carried mud along the segment (exponential over mudDropDist of travel)
    const wi = this.cWheel;
    const carried = g.tyreMud[wi];
    if (this.cMudDrop && carried > 1e-10 && dist > 0) {
      const vol = carried * (1 - Math.exp(-dist / P.mudDropDist));
      g.tyreMud[wi] = carried - vol;
      const a = vol / ca / 4;
      const ox = rx * hw * 0.45;
      const oz = rz * hw * 0.45;
      const x1 = ax + Dx * 0.25;
      const z1 = az + Dz * 0.25;
      const x2 = ax + Dx * 0.75;
      const z2 = az + Dz * 0.75;
      this.splat(addL, x1 + ox, z1 + oz, a);
      this.splat(addL, x1 - ox, z1 - oz, a);
      this.splat(addL, x2 + ox, z2 + oz, a);
      this.splat(addL, x2 - ox, z2 - oz, a);
    }

    // apply the deferred additions
    for (let r = 0; r < wh; r++) {
      const row = (wj0 + r) * nx + wi0;
      const br = r * SCR;
      for (let q = 0; q < ww; q++) {
        const a = addL[br + q];
        const b = addG[br + q];
        if (a !== 0 || b !== 0) {
          changed = true;
          const k = row + q;
          LV[k] += a;
          GV[k] += b;
          H[k] += a + b;
        }
      }
    }
    if (!changed) return false;
    const T = g.tiles;
    const i0 = Math.min(ci0, this.mi0);
    const i1 = Math.max(ci1, this.mi1) + 1;
    const j0 = Math.min(cj0, this.mj0);
    const j1 = Math.max(cj1, this.mj1) + 1;
    T.mark(i0, j0, i1, j1, true);
    T.activateRelax(i0, j0, i1, j1, g.time + P.relaxHold);
    if (this.anySlow) T.activateSlow(ci0, cj0, ci1 + 1, cj1 + 1, g.time);
    return true;
  }

  /** Bilinear splat of `a` (height units) at world (x, z) into an add buffer of the current window. */
  private splat(buf: Float32Array, x: number, z: number, a: number): void {
    const g = this.g;
    let fx = (x - g.minX) / g.cell - 0.5 - this.wi0;
    let fz = (z - g.minZ) / g.cell - 0.5 - this.wj0;
    const mx = this.ww - 1.001;
    const mz = this.wh - 1.001;
    if (!(fx > 0)) fx = 0;
    else if (fx > mx) fx = mx;
    if (!(fz > 0)) fz = 0;
    else if (fz > mz) fz = mz;
    const i = fx | 0;
    const j = fz | 0;
    const tx = fx - i;
    const tz = fz - j;
    const idx = j * SCR + i;
    buf[idx] += a * (1 - tx) * (1 - tz);
    buf[idx + 1] += a * tx * (1 - tz);
    buf[idx + SCR] += a * (1 - tx) * tz;
    buf[idx + SCR + 1] += a * tx * tz;
    const ci = this.wi0 + i;
    const cj = this.wj0 + j;
    if (ci < this.mi0) this.mi0 = ci;
    if (ci + 1 > this.mi1) this.mi1 = ci + 1;
    if (cj < this.mj0) this.mj0 = cj;
    if (cj + 1 > this.mj1) this.mj1 = cj + 1;
  }

  // ---- ejecta --------------------------------------------------------------------------------------

  private emit(A: WheelAcc, flush: boolean): void {
    const P = this.g.params;
    const interval = P.emitInterval;
    if (A.dVol > 0 && (flush || A.dAge >= interval || A.dVol >= P.emitMaxVolume)) {
      if (A.dVol >= P.emitMinVolume) {
        this.emitMaterial(A, 'dirt', A.dVol, A.dX / A.dVol, A.dZ / A.dVol);
        A.dVol = A.dX = A.dZ = A.dAge = 0;
      } else if (flush || A.dAge >= P.emitHold) {
        this.g.deposit(A.dX / A.dVol, A.dZ / A.dVol, A.dVol, 'dirt', this.g.cell);
        this.g.stats.depositedVolume -= A.dVol; // local re-deposit, not a landing
        A.dVol = A.dX = A.dZ = A.dAge = 0;
      }
    }
    if (A.gVol > 0 && (flush || A.gAge >= interval || A.gVol >= P.emitMaxVolume)) {
      if (A.gVol >= P.emitMinVolume) {
        this.emitMaterial(A, 'gravel', A.gVol, A.gX / A.gVol, A.gZ / A.gVol);
        A.gVol = A.gX = A.gZ = A.gAge = 0;
      } else if (flush || A.gAge >= P.emitHold) {
        this.g.deposit(A.gX / A.gVol, A.gZ / A.gVol, A.gVol, 'gravel', this.g.cell);
        this.g.stats.depositedVolume -= A.gVol;
        A.gVol = A.gX = A.gZ = A.gAge = 0;
      }
    }
    if (A.clip > 0 && (flush || A.cAge >= interval * 2)) {
      // clip = m^2 of turf cover torn; a lawn has a few thousand blades per m^2
      const blades = A.clip * 2500;
      if (blades >= 1 || flush || A.cAge > 0.3) {
        if (blades >= 0.25) this.emitClippings(A, A.cX / A.clip, A.cZ / A.clip, blades);
        A.clip = A.cX = A.cZ = A.cAge = 0;
      }
    }
    if (A.dust >= 1) {
      this.emitDust(A);
      A.dust -= 1;
      if (A.dust > 2) A.dust = 2;
    }
    if (A.water >= 1 && A.wAge >= P.emitInterval) {
      this.emitWater(A, A.water);
      A.water = 0;
      A.wAge = 0;
    }
  }

  private send(e: Ejecta): void {
    const g = this.g;
    g.stats.ejectaEvents++;
    if (e.volume > 0) g.stats.ejectedVolume += e.volume;
    if (g.onEjecta) {
      g.onEjecta(e);
    } else if (e.volume > 0) {
      // nobody renders particles: land it ballistically right away so volume is conserved
      const t = (2 * Math.max(0, e.vy)) / GRAVITY + 0.05;
      g.deposit(e.x + e.vx * t, e.z + e.vz * t, e.volume, e.kind, g.cell * 2);
    }
  }

  private emitMaterial(A: WheelAcc, kind: MaterialKind, vol: number, x: number, z: number): void {
    const rand = this.g.rand;
    const e = this.ej;
    const fx = A.fx;
    const fz = A.fz;
    const rx = -fz;
    const rz = fx;
    let vx = A.vpx;
    let vz = A.vpz;
    let vy = 0.25 + 0.35 * rand();
    const aL = A.aL;
    const aT = 1 - aL;
    const asl = A.sl < 0 ? -A.sl : A.sl;
    if (A.spinning && asl > 0.05) {
      // wheelspin: lugs fling material off the tread (relative speed |tread|), backwards and up
      // (towards the front of the car when spinning in reverse)
      const f = (0.45 + 0.35 * rand()) * aL;
      const el = 0.3 + 0.5 * rand(); // 17..46 deg
      const sp = Math.abs(A.tread) * f;
      const sgn = A.tread >= 0 ? 1 : -1;
      const ce = Math.cos(el) * sp * sgn;
      vx -= fx * ce;
      vz -= fz * ce;
      vy += Math.sin(el) * sp;
    } else if (asl > 0.05) {
      // braking: material ploughed ahead of the tyre (in the direction of travel), slower than the car
      const f = 0.3 + 0.4 * rand();
      vx = A.vpx * (0.5 + 0.4 * rand()) - fx * A.sl * f * aL;
      vz = A.vpz * (0.5 + 0.4 * rand()) - fz * A.sl * f * aL;
      vy += asl * 0.15 * rand();
    }
    if (aT > 0.05) {
      // lateral slide: the sidewall shoves material outwards
      const sp = Math.abs(A.st) * (0.6 + 0.6 * rand()) * aT;
      const sg = A.st >= 0 ? 1 : -1;
      vx += rx * sg * sp;
      vz += rz * sg * sp;
      vy += sp * (0.2 + 0.35 * rand());
    }
    // a little random scatter
    const jit = 0.15 + 0.08 * Math.sqrt(vx * vx + vz * vz);
    vx += (rand() - 0.5) * jit;
    vz += (rand() - 0.5) * jit;
    e.kind = kind;
    e.x = x;
    e.z = z;
    e.y = A.y + 0.012;
    e.vx = vx;
    e.vy = vy;
    e.vz = vz;
    e.volume = vol;
    let size: number;
    if (kind === 'gravel') size = 0.006 + 0.004 * rand();
    else size = (0.003 + 0.003 * rand()) * (1 + 0.6 * A.wet);
    e.size = size;
    const n = Math.round(vol / (4.19 * size * size * size));
    e.count = n < 1 ? 1 : n > 16 ? 16 : n;
    this.send(e);
  }

  private emitClippings(A: WheelAcc, x: number, z: number, blades: number): void {
    const rand = this.g.rand;
    const e = this.ej;
    const fx = A.fx;
    const fz = A.fz;
    let vx = A.vpx * 0.6;
    let vz = A.vpz * 0.6;
    const sp = Math.min(6, Math.abs(A.tread - (A.vpx * fx + A.vpz * fz)) + Math.abs(A.st)) * (0.3 + 0.3 * rand());
    const sgn = A.sl >= 0 ? -1 : 1;
    vx += fx * sgn * sp + (rand() - 0.5) * 0.6;
    vz += fz * sgn * sp + (rand() - 0.5) * 0.6;
    e.kind = 'grass';
    e.x = x;
    e.z = z;
    e.y = A.y + 0.02;
    e.vx = vx;
    e.vy = 0.6 + 0.4 * sp + 0.4 * rand();
    e.vz = vz;
    e.volume = 0;
    e.size = 0.008 + 0.006 * rand();
    e.count = Math.max(1, Math.min(10, Math.round(blades)));
    this.send(e);
  }

  private emitDust(A: WheelAcc): void {
    const rand = this.g.rand;
    const e = this.ej;
    e.kind = 'dust';
    e.x = A.px - A.fx * 0.03 + (rand() - 0.5) * 0.04;
    e.z = A.pz - A.fz * 0.03 + (rand() - 0.5) * 0.04;
    e.y = A.y + 0.02;
    e.vx = A.vpx * 0.25 + (rand() - 0.5) * 0.5;
    e.vz = A.vpz * 0.25 + (rand() - 0.5) * 0.5;
    e.vy = 0.2 + 0.4 * rand();
    e.volume = 0;
    e.size = 0.04 + 0.05 * rand();
    e.count = 1 + (rand() < 0.4 ? 1 : 0);
    this.send(e);
  }

  private emitWater(A: WheelAcc, amount: number): void {
    const rand = this.g.rand;
    const e = this.ej;
    const rx = -A.fz;
    const rz = A.fx;
    const side = rand() < 0.5 ? -1 : 1;
    const sp = A.speed + 0.5 * Math.abs(A.sl);
    const lat = (0.25 + 0.35 * rand()) * sp * side;
    e.kind = 'water';
    e.x = A.px + rx * side * A.hw;
    e.z = A.pz + rz * side * A.hw;
    e.y = A.y + 0.01;
    e.vx = A.vpx * (0.4 + 0.3 * rand()) + rx * lat;
    e.vz = A.vpz * (0.4 + 0.3 * rand()) + rz * lat;
    e.vy = 0.5 + (0.15 + 0.2 * rand()) * sp;
    e.volume = 0;
    e.size = 0.004 + 0.006 * rand();
    e.count = Math.max(2, Math.min(12, Math.round(amount * 2)));
    this.send(e);
  }
}
