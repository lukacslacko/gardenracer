// Rigid little bodies rendered as one InstancedMesh: soil clods, gravel stones, grass clippings / leaves.
// Structure-of-arrays storage, swap-remove, zero allocations per frame.
import * as THREE from 'three';
import type { ParticleWorld } from './ParticleWorld';

export const enum MState {
  Flying = 0,
  Resting = 1,
  Sinking = 2,
}

export interface MeshPoolOptions {
  /** cards (clippings, leaves): flutter in the air and lie flat on the ground */
  cards: boolean;
  /** collision radius as a fraction of the mean scale */
  radiusScale: number;
  /** time to sink into the ground at the end of the linger time (s) */
  sinkTime: number;
}


export class MeshPool {
  readonly mesh: THREE.InstancedMesh;
  readonly cap: number;
  n = 0;
  /**
   * Particles lying on the ground (resting / sinking). Their material is already deposited, so when the pool is
   * full they are recycled for new airborne debris instead of dropping it (a heavy roost stays visible).
   */
  nSettled = 0;
  private updating = false;

  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  readonly qx: Float32Array;
  readonly qy: Float32Array;
  readonly qz: Float32Array;
  readonly qw: Float32Array;
  readonly wx: Float32Array;
  readonly wy: Float32Array;
  readonly wz: Float32Array;
  readonly sx: Float32Array;
  readonly sy: Float32Array;
  readonly sz: Float32Array;
  /** collision radius (m) */
  readonly rad: Float32Array;
  /** quadratic drag coefficient (1/m): a = -kq |v| v */
  readonly kq: Float32Array;
  /** restitution and Coulomb friction against the ground */
  readonly rest: Float32Array;
  readonly mu: Float32Array;
  /** 0 = slides/tumbles (clod), 1 = rolls freely (round pebble) */
  readonly roll: Float32Array;
  readonly age: Float32Array;
  /** max flight time before it is forced to settle */
  readonly life: Float32Array;
  /** linger / sink timer */
  readonly timer: Float32Array;
  /** time spent slow while touching the ground */
  readonly still: Float32Array;
  /** flutter phase (cards) */
  readonly phase: Float32Array;
  readonly vol: Float64Array;
  readonly kind: Uint8Array;
  readonly state: Uint8Array;
  readonly bounces: Uint8Array;
  /** 1 = a dry clod that bursts into crumbs on its first hard landing */
  readonly brittle: Uint8Array;
  /** called when a brittle clod shatters (x, y, z, impact speed, colour index) — e.g. for crumbs and dust */
  onShatter: ((x: number, y: number, z: number, speed: number, kind: number) => void) | null = null;

  private readonly f32: Float32Array[];
  private readonly matrices: Float32Array;
  private readonly colors: Float32Array;
  private readonly mRange = { start: 0, count: 0 };
  private readonly cRange = { start: 0, count: 0 };
  private colorsDirty = true;
  private seed = 0x9e3779b9;

  constructor(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    cap: number,
    private readonly opt: MeshPoolOptions,
  ) {
    this.cap = cap;
    const F = () => new Float32Array(cap);
    this.px = F(); this.py = F(); this.pz = F();
    this.vx = F(); this.vy = F(); this.vz = F();
    this.qx = F(); this.qy = F(); this.qz = F(); this.qw = F();
    this.wx = F(); this.wy = F(); this.wz = F();
    this.sx = F(); this.sy = F(); this.sz = F();
    this.rad = F(); this.kq = F(); this.rest = F(); this.mu = F(); this.roll = F();
    this.age = F(); this.life = F(); this.timer = F(); this.still = F(); this.phase = F();
    this.vol = new Float64Array(cap);
    this.kind = new Uint8Array(cap);
    this.state = new Uint8Array(cap);
    this.bounces = new Uint8Array(cap);
    this.brittle = new Uint8Array(cap);
    this.f32 = [
      this.px, this.py, this.pz, this.vx, this.vy, this.vz, this.qx, this.qy, this.qz, this.qw, this.wx, this.wy,
      this.wz, this.sx, this.sy, this.sz, this.rad, this.kq, this.rest, this.mu, this.roll, this.age, this.life,
      this.timer, this.still, this.phase,
    ];

    this.mesh = new THREE.InstancedMesh(geometry, material, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.matrices = this.mesh.instanceMatrix.array as Float32Array;
    this.colors = this.mesh.instanceColor.array as Float32Array;
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
  }

  get full(): boolean {
    return this.n >= this.cap;
  }

  /** Pool load that matters for spawning visuals: airborne particles only (settled ones get recycled). */
  get pressure(): number {
    return Math.max(0, this.n - this.nSettled) / this.cap;
  }

  private rnd(): number {
    // xorshift32 (cheap, allocation free)
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s >>> 0;
    return this.seed / 4294967296;
  }

  /**
   * Add a particle. Returns its index or -1 when full. Caller fills colour via colorAt(i) and may tweak params.
   * size = mean radius (m); aspect = (sx, sy, sz) multipliers.
   */
  add(
    x: number, y: number, z: number, vx: number, vy: number, vz: number,
    size: number, ax: number, ay: number, az: number,
    kq: number, e: number, mu: number, roll: number, life: number, vol: number, kind: number,
  ): number {
    // full: make room by recycling a settled particle (never while update() iterates the arrays)
    if (this.n >= this.cap && (this.updating || !this.evictSettled())) return -1;
    const i = this.n++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    // random orientation
    let qx = this.rnd() - 0.5, qy = this.rnd() - 0.5, qz = this.rnd() - 0.5, qw = this.rnd() - 0.5;
    const ql = 1 / (Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1);
    qx *= ql; qy *= ql; qz *= ql; qw *= ql;
    this.qx[i] = qx; this.qy[i] = qy; this.qz[i] = qz; this.qw[i] = qw;
    const spin = (this.opt.cards ? 14 : 30) * (0.3 + this.rnd());
    this.wx[i] = (this.rnd() - 0.5) * spin;
    this.wy[i] = (this.rnd() - 0.5) * spin;
    this.wz[i] = (this.rnd() - 0.5) * spin;
    this.sx[i] = size * ax; this.sy[i] = size * ay; this.sz[i] = size * az;
    this.rad[i] = this.opt.cards ? Math.max(0.0015, size * 0.08) : size * this.opt.radiusScale * Math.cbrt(ax * ay * az);
    this.kq[i] = kq;
    this.rest[i] = e;
    this.mu[i] = mu;
    this.roll[i] = roll;
    this.age[i] = 0;
    this.life[i] = life;
    this.timer[i] = 0;
    this.still[i] = 0;
    this.phase[i] = this.rnd() * 6.283;
    this.vol[i] = vol;
    this.kind[i] = kind;
    this.state[i] = MState.Flying;
    this.bounces[i] = 0;
    this.brittle[i] = 0;
    this.colorsDirty = true;
    return i;
  }

  /** Colour array + offset for particle i (linear RGB). */
  colorArray(): Float32Array {
    this.colorsDirty = true;
    return this.colors;
  }

  private remove(i: number): void {
    const last = --this.n;
    if (i !== last) {
      const f = this.f32;
      for (let k = 0; k < f.length; k++) f[k][i] = f[k][last];
      this.vol[i] = this.vol[last];
      this.kind[i] = this.kind[last];
      this.state[i] = this.state[last];
      this.bounces[i] = this.bounces[last];
      this.brittle[i] = this.brittle[last];
      const c = this.colors;
      c[i * 3] = c[last * 3];
      c[i * 3 + 1] = c[last * 3 + 1];
      c[i * 3 + 2] = c[last * 3 + 2];
      this.colorsDirty = true;
    }
  }

  /** Drop everything without depositing (ground reset). Returns the volume that was in flight. */
  clear(): number {
    let v = 0;
    for (let i = 0; i < this.n; i++) v += this.vol[i];
    this.n = 0;
    this.nSettled = 0;
    return v;
  }

  /**
   * Free the slot of a settled particle (its material is already in the ground): one that is already sinking
   * away if possible, otherwise the one closest to sinking. Random sampling keeps it O(1).
   */
  private evictSettled(): boolean {
    if (this.nSettled <= 0 || this.n === 0) return false;
    let best = -1;
    let bestScore = Infinity;
    for (let k = 0; k < 24; k++) {
      const i = Math.floor(this.rnd() * this.n);
      const st = this.state[i];
      if (st === MState.Flying) continue;
      const score = st === MState.Sinking ? this.timer[i] - 1000 : this.timer[i];
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    if (best < 0) return false;
    this.remove(best);
    this.nSettled--;
    return true;
  }

  /** Sum of material still in the air. */
  inFlightVolume(): number {
    let v = 0;
    for (let i = 0; i < this.n; i++) v += this.vol[i];
    return v;
  }

  /**
   * Advance all particles by dt (substepped). `linger` = [min, max] seconds resting on the ground before sinking;
   * `lingerScale` shortens it when the pool is busy. wind = (wx, wz) m/s.
   */
  update(dt: number, world: ParticleWorld, windX: number, windZ: number, lingerMin: number, lingerMax: number): void {
    if (this.n === 0) this.nSettled = 0;
    if (this.n === 0 || dt <= 0) return;
    this.updating = true;
    try {
      this.nSettled = this.step(dt, world, windX, windZ, lingerMin, lingerMax);
    } finally {
      this.updating = false;
    }
  }

  /** The simulation step proper; returns how many particles are settled (resting / sinking) afterwards. */
  private step(dt: number, world: ParticleWorld, windX: number, windZ: number, lingerMin: number, lingerMax: number): number {
    let settledCount = 0;
    const steps = Math.max(1, Math.ceil(dt / (1 / 60)));
    const h = dt / steps;
    const cards = this.opt.cards;
    const sinkTime = this.opt.sinkTime;
    const busy = this.n / this.cap;
    const lingerScale = busy > 0.6 ? Math.max(0.15, 1 - (busy - 0.6) * 2.2) : 1;
    const g = 9.81;
    const { px, py, pz, vx, vy, vz, qx, qy, qz, qw, wx, wy, wz } = this;

    for (let i = this.n - 1; i >= 0; i--) {
      const st = this.state[i];
      if (st !== MState.Flying) {
        // resting: follow the (possibly changing) ground, then sink and vanish
        let gy = world.heightAt(px[i], pz[i]) + this.rad[i] * (cards ? 0.5 : 0.75);
        if (cards && world.inWater(px[i], gy, pz[i])) gy = world.waterLevel;
        py[i] += (gy - py[i]) * 0.5;
        this.timer[i] -= dt;
        if (this.timer[i] <= 0) {
          if (st === MState.Resting) {
            this.state[i] = MState.Sinking;
            this.timer[i] = sinkTime;
          } else {
            this.remove(i);
            continue;
          }
        }
        settledCount++;
        if (cards && st === MState.Resting) this.flatten(i, world, Math.min(1, dt * 10));
        continue;
      }

      const r = this.rad[i];
      const kq = this.kq[i];
      let settled = false;
      let shattered = false;
      for (let s = 0; s < steps; s++) {
        // air: quadratic drag relative to the wind (implicit, unconditionally stable)
        const rvx = vx[i] - windX;
        const rvy = vy[i];
        const rvz = vz[i] - windZ;
        const sp = Math.sqrt(rvx * rvx + rvy * rvy + rvz * rvz);
        const f = 1 / (1 + kq * sp * h);
        vx[i] = windX + rvx * f;
        vy[i] = rvy * f - g * h;
        vz[i] = windZ + rvz * f;
        if (cards) {
          // fluttering: side-slipping oscillation that grows with the fall speed
          const ph = (this.phase[i] += h * (7 + 5 * (i & 3) * 0.33));
          const fl = Math.min(1.5, Math.abs(vy[i])) * 2.2;
          vx[i] += Math.sin(ph) * fl * h * 3;
          vz[i] += Math.cos(ph * 0.83) * fl * h * 3;
        }
        px[i] += vx[i] * h;
        py[i] += vy[i] * h;
        pz[i] += vz[i] * h;

        // rotation (q += 0.5 * w * q * h)
        const ax = wx[i], ay = wy[i], az = wz[i];
        let x = qx[i], y = qy[i], z = qz[i], w = qw[i];
        const hh = 0.5 * h;
        const nx = x + hh * (ax * w + ay * z - az * y);
        const ny = y + hh * (ay * w + az * x - ax * z);
        const nz = z + hh * (az * w + ax * y - ay * x);
        const nw = w + hh * (-ax * x - ay * y - az * z);
        const ql = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
        x = nx * ql; y = ny * ql; z = nz * ql; w = nw * ql;
        qx[i] = x; qy[i] = y; qz[i] = z; qw[i] = w;
        if (cards) {
          const d = 1 - h * 1.5;
          wx[i] *= d; wy[i] *= d; wz[i] *= d;
        }

        // obstacles + fence
        const oc = world.collide(i, px, py, pz, vx, vy, vz, r);
        if (oc === 1) {
          this.bounce(i, world.nx_, world.ny_, world.nz_, world.hitE, this.mu[i] * 0.7);
        } else if (oc === 2) {
          // caught in a bush: heavy foliage drag
          const d = Math.exp(-9 * h);
          vx[i] *= d; vy[i] = vy[i] * d - g * h * 0.2; vz[i] *= d;
        }

        // water: sink slowly to the bottom
        if (world.inWater(px[i], py[i], pz[i])) {
          const d = Math.exp(-7 * h);
          vx[i] *= d; vz[i] *= d;
          vy[i] = vy[i] * d + g * h * (cards ? 0.98 : 0.6);
          if (cards) {
            // leaves / clippings float on the surface for a while
            if (py[i] < world.waterLevel) { py[i] = world.waterLevel; vy[i] = 0; }
          }
        }

        // ground
        const gh = world.heightAt(px[i], pz[i]);
        if (py[i] - r < gh) {
          py[i] = gh + r;
          world.normal(px[i], pz[i], 0.03);
          const k = world.cell(px[i], pz[i]);
          const gnd = world.ground;
          // surface: loose / wet soil swallows energy, grass catches, compacted dirt & gravel are bouncy
          const loose = gnd.loose[k];
          const grass = gnd.grass[k];
          const hard = Math.min(1, gnd.compaction[k] + gnd.gravel[k] * 30);
          const wet = gnd.wetness[k];
          let e = this.rest[i] * (0.55 + 0.6 * hard) * (1 - Math.min(0.6, loose * 40)) * (1 - 0.5 * grass) * (1 - 0.6 * wet);
          let mu = this.mu[i] * (1 + 0.6 * grass + 0.4 * wet);
          if (cards) {
            e = 0;
            mu = 2;
          }
          if (this.brittle[i] && this.bounces[i] === 0) {
            const vn = vx[i] * world.nx_ + vy[i] * world.ny_ + vz[i] * world.nz_;
            if (-vn > 1.7 * (1 + loose * 30) && this.n + 4 <= this.cap) {
              this.shatter(i, world.nx_, world.ny_, world.nz_, vn);
              shattered = true;
              break;
            }
          }
          this.bounce(i, world.nx_, world.ny_, world.nz_, e, mu);
          // settle check
          const v2 = vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i];
          const vs = cards ? 0.25 : 0.09;
          if (v2 < vs * vs) {
            this.still[i] += h;
            if (this.still[i] > (cards ? 0.02 : 0.07)) settled = true;
          } else this.still[i] = 0;
          if (this.bounces[i] > 40) settled = true;
        }
        if (settled) break;
      }
      if (shattered) {
        // its material lives on in the fragments
        this.remove(i);
        continue;
      }
      this.age[i] += dt;
      if (settled || this.age[i] > this.life[i]) {
        this.settle(i, world, lingerMin, lingerMax, lingerScale);
        settledCount++;
      }
    }
    return settledCount;
  }

  /** Break particle i into 2-4 smaller lumps that share its volume and carry on with the bounce. */
  private shatter(i: number, nx: number, ny: number, nz: number, vn: number): void {
    const k = Math.min(this.cap - this.n, 2 + (this.rnd() < 0.5 ? 1 : 0) + (this.rad[i] > 0.0045 ? 1 : 0));
    const vol = this.vol[i] / k;
    const shrink = Math.pow(1 / k, 1 / 3);
    const c = this.colors;
    const cr = c[i * 3], cg = c[i * 3 + 1], cb = c[i * 3 + 2];
    // tangential velocity survives, the normal one is mostly absorbed and turned into a spray
    const tvx = this.vx[i] - vn * nx, tvy = this.vy[i] - vn * ny, tvz = this.vz[i] - vn * nz;
    const sp = -vn;
    for (let f = 0; f < k; f++) {
      const sc = shrink * (0.8 + 0.35 * this.rnd());
      const rr = (this.rnd() - 0.5) * sp * 0.5;
      const j = this.add(
        this.px[i] + (this.rnd() - 0.5) * this.rad[i], this.py[i] + this.rad[i] * 0.3, this.pz[i] + (this.rnd() - 0.5) * this.rad[i],
        tvx * 0.7 + rr + nx * sp * 0.25, tvy * 0.7 + ny * sp * (0.2 + 0.25 * this.rnd()), tvz * 0.7 + (this.rnd() - 0.5) * sp * 0.5 + nz * sp * 0.25,
        1, this.sx[i] * sc, this.sy[i] * sc, this.sz[i] * sc,
        this.kq[i] / sc, this.rest[i], this.mu[i], this.roll[i], Math.max(0.5, this.life[i] - this.age[i]), vol, this.kind[i],
      );
      this.rad[j] = this.rad[i] * sc;
      const m = 0.92 + 0.16 * this.rnd();
      c[j * 3] = cr * m;
      c[j * 3 + 1] = cg * m;
      c[j * 3 + 2] = cb * m;
    }
    this.onShatter?.(this.px[i], this.py[i], this.pz[i], sp, this.kind[i]);
  }

  /** Ground / obstacle contact impulse with restitution e and Coulomb friction mu. */
  private bounce(i: number, nx: number, ny: number, nz: number, e: number, mu: number): void {
    const vx = this.vx, vy = this.vy, vz = this.vz;
    const vn = vx[i] * nx + vy[i] * ny + vz[i] * nz;
    if (vn >= 0) return;
    let tx = vx[i] - vn * nx;
    let ty = vy[i] - vn * ny;
    let tz = vz[i] - vn * nz;
    const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    const ee = -vn < 0.4 ? 0 : e; // no micro-bounces
    const jn = -(1 + ee) * vn;
    // rolling bodies lose much less tangential speed than sliding / tumbling ones
    const roll = this.roll[i];
    const muEff = mu * (1 - roll) + 0.08 * roll;
    const nt = Math.max(0, tl - muEff * jn);
    const sc = tl > 1e-6 ? nt / tl : 0;
    tx *= sc; ty *= sc; tz *= sc;
    vx[i] = tx - ee * vn * nx;
    vy[i] = ty - ee * vn * ny;
    vz[i] = tz - ee * vn * nz;
    // spin: towards rolling (w = n x v / r) plus a random tumble kick proportional to the impact
    const r = Math.max(this.rad[i], 0.001);
    const rx = (ny * tz - nz * ty) / r;
    const ry = (nz * tx - nx * tz) / r;
    const rz = (nx * ty - ny * tx) / r;
    const kick = jn > 0.5 ? (jn / r) * 0.25 : 0;
    const a = 0.5 + 0.5 * roll;
    this.wx[i] += (rx - this.wx[i]) * a + (this.rnd() - 0.5) * kick;
    this.wy[i] += (ry - this.wy[i]) * a + (this.rnd() - 0.5) * kick * 0.5;
    this.wz[i] += (rz - this.wz[i]) * a + (this.rnd() - 0.5) * kick;
    if (this.bounces[i] < 255) this.bounces[i]++;
  }

  private settle(i: number, world: ParticleWorld, lmin: number, lmax: number, lscale: number): void {
    const gh = world.heightAt(this.px[i], this.pz[i]);
    if (this.py[i] < gh + this.rad[i]) this.py[i] = gh + this.rad[i];
    if (this.vol[i] > 0) {
      const r = Math.max(this.sx[i], this.sy[i], this.sz[i]);
      world.deposit(this.px[i], this.pz[i], this.vol[i], this.kind[i], Math.max(0.008, r * 1.6));
      this.vol[i] = 0;
    }
    this.state[i] = MState.Resting;
    this.timer[i] = (lmin + (lmax - lmin) * this.rnd()) * lscale;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    this.wx[i] = this.wy[i] = this.wz[i] = 0;
  }

  /** Rotate a card towards lying flat on the ground (its +Z normal along the ground normal). */
  private flatten(i: number, world: ParticleWorld, t: number): void {
    world.normal(this.px[i], this.pz[i], 0.03);
    let x = this.qx[i], y = this.qy[i], z = this.qz[i], w = this.qw[i];
    // current card normal = q * (0,0,1)
    const cnx = 2 * (x * z + w * y);
    const cny = 2 * (y * z - w * x);
    const cnz = 1 - 2 * (x * x + y * y);
    let gx = world.nx_, gy = world.ny_, gz = world.nz_;
    if (cnx * gx + cny * gy + cnz * gz < 0) { gx = -gx; gy = -gy; gz = -gz; }
    // shortest arc from cn to g, scaled by t (small-angle slerp via axis * angle)
    const axx = cny * gz - cnz * gy;
    const axy = cnz * gx - cnx * gz;
    const axz = cnx * gy - cny * gx;
    const s = Math.sqrt(axx * axx + axy * axy + axz * axz);
    if (s < 1e-4) return;
    const dot = Math.max(-1, Math.min(1, cnx * gx + cny * gy + cnz * gz));
    const ang = Math.atan2(s, dot) * t * 0.5;
    const sn = Math.sin(ang) / s;
    const rx = axx * sn, ry = axy * sn, rz = axz * sn, rw = Math.cos(ang);
    // q = r * q
    const nx = rw * x + rx * w + ry * z - rz * y;
    const ny = rw * y - rx * z + ry * w + rz * x;
    const nz = rw * z + rx * y - ry * x + rz * w;
    const nw = rw * w - rx * x - ry * y - rz * z;
    x = nx; y = ny; z = nz; w = nw;
    const l = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
    this.qx[i] = x * l; this.qy[i] = y * l; this.qz[i] = z * l; this.qw[i] = w * l;
  }

  /**
   * Write instance matrices (and colours if changed) for the live range. Bits flying right at the camera are
   * shrunk away within ~0.3 m so a clod never fills the screen.
   */
  writeInstances(camX: number, camY: number, camZ: number): void {
    const n = this.n;
    const m = this.matrices;
    const sinkTime = this.opt.sinkTime;
    for (let i = 0; i < n; i++) {
      const x = this.qx[i], y = this.qy[i], z = this.qz[i], w = this.qw[i];
      let sx = this.sx[i], sy = this.sy[i], sz = this.sz[i];
      let oy = 0;
      if (this.state[i] === MState.Sinking) {
        const f = Math.max(0, this.timer[i] / sinkTime);
        const k = 0.35 + 0.65 * f;
        sx *= k; sy *= k; sz *= k;
        oy = -this.rad[i] * 1.2 * (1 - f);
      }
      const dx = this.px[i] - camX, dy = this.py[i] - camY, dz = this.pz[i] - camZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      // shrink debris that flies right past the lens (a 1 cm lump 15 cm from the chase camera fills a tenth of
      // the screen and reads as a rock)
      if (d2 < 0.2025) {
        const t = Math.max(0, (Math.sqrt(d2) - 0.08) / 0.37);
        const k = t * t * (3 - 2 * t);
        sx *= k; sy *= k; sz *= k;
      }
      const x2 = x + x, y2 = y + y, z2 = z + z;
      const xx = x * x2, xy = x * y2, xz = x * z2;
      const yy = y * y2, yz = y * z2, zz = z * z2;
      const wx = w * x2, wy = w * y2, wz = w * z2;
      const o = i * 16;
      m[o] = (1 - (yy + zz)) * sx;
      m[o + 1] = (xy + wz) * sx;
      m[o + 2] = (xz - wy) * sx;
      m[o + 3] = 0;
      m[o + 4] = (xy - wz) * sy;
      m[o + 5] = (1 - (xx + zz)) * sy;
      m[o + 6] = (yz + wx) * sy;
      m[o + 7] = 0;
      m[o + 8] = (xz + wy) * sz;
      m[o + 9] = (yz - wx) * sz;
      m[o + 10] = (1 - (xx + yy)) * sz;
      m[o + 11] = 0;
      m[o + 12] = this.px[i];
      m[o + 13] = this.py[i] + oy;
      m[o + 14] = this.pz[i];
      m[o + 15] = 1;
    }
    this.mesh.count = n;
    // (stays visible while empty: zero-instance draws are skipped by three, and the programs compile at startup
    // instead of stalling the frame in which the first dirt flies)
    if (n > 0) {
      const im = this.mesh.instanceMatrix;
      this.mRange.start = 0;
      this.mRange.count = n * 16;
      im.updateRanges.length = 0;
      im.updateRanges.push(this.mRange);
      im.needsUpdate = true;
      if (this.colorsDirty) {
        const ic = this.mesh.instanceColor!;
        this.cRange.start = 0;
        this.cRange.count = n * 3;
        ic.updateRanges.length = 0;
        ic.updateRanges.push(this.cRange);
        ic.needsUpdate = true;
        this.colorsDirty = false;
      }
    }
  }
}

