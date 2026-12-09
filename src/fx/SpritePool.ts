// Small fast particles drawn as motion-blurred streaks, one draw call, no sorting (mostly opaque specks and
// low-opacity spray that is all about the same colour):
//  - Soil: fine soil specks (may carry a little material);
//  - Water: droplets (glints);
//  - Grains: a parcel of many fine soil grains (the bulk of a roost): a speckled translucent streak that spreads
//    out and thins as it flies;
//  - Sheet: a sheet of water spray (bow wave off a tyre in the puddle): a long translucent streak that spreads.
// Parcels and sheets are visual only: when they touch down they skid a little and fade instead of popping out.
import * as THREE from 'three';
import { makeQuad, makeSpriteMaterial } from './shaders';
import type { ParticleWorld } from './ParticleWorld';

export const enum SpriteType {
  Soil = 0,
  Water = 1,
  Grains = 2,
  Sheet = 3,
}

/** fade-out time of parcels / sheets after touching down (s) */
const LAND_FADE = 0.14;

export class SpritePool {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly cap: number;
  n = 0;

  private readonly px: Float32Array;
  private readonly py: Float32Array;
  private readonly pz: Float32Array;
  private readonly vx: Float32Array;
  private readonly vy: Float32Array;
  private readonly vz: Float32Array;
  private readonly size: Float32Array;
  /** radius growth (m/s): parcels and sheets spread out while they fly */
  private readonly grow: Float32Array;
  private readonly kq: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly alpha: Float32Array;
  private readonly cr: Float32Array;
  private readonly cg: Float32Array;
  private readonly cb: Float32Array;
  /** per-sprite pattern seed in [0, 0.9) (the grain speckle stays put when sprites are swap-removed) */
  private readonly seed: Float32Array;
  private readonly type: Uint8Array;
  private readonly kind: Uint8Array;
  /** 0 = flying, 1 = touched down (skidding + fading) */
  private readonly landed: Uint8Array;
  private readonly vol: Float64Array;
  private readonly f32: Float32Array[];

  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aVel: THREE.InstancedBufferAttribute;
  private readonly aCol: THREE.InstancedBufferAttribute;
  private readonly attrs: THREE.InstancedBufferAttribute[];
  private readonly ranges = [{ start: 0, count: 0 }, { start: 0, count: 0 }, { start: 0, count: 0 }];
  private readonly geo: THREE.InstancedBufferGeometry;
  private rng = 0x2545f491;

  constructor(cap: number) {
    this.cap = cap;
    const F = () => new Float32Array(cap);
    this.px = F(); this.py = F(); this.pz = F();
    this.vx = F(); this.vy = F(); this.vz = F();
    this.size = F(); this.grow = F(); this.kq = F(); this.age = F(); this.life = F(); this.alpha = F();
    this.cr = F(); this.cg = F(); this.cb = F(); this.seed = F();
    this.type = new Uint8Array(cap);
    this.kind = new Uint8Array(cap);
    this.landed = new Uint8Array(cap);
    this.vol = new Float64Array(cap);
    this.f32 = [
      this.px, this.py, this.pz, this.vx, this.vy, this.vz, this.size, this.grow, this.kq, this.age, this.life,
      this.alpha, this.cr, this.cg, this.cb, this.seed,
    ];

    this.geo = makeQuad();
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aVel = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aCol = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('iPosSize', this.aPos);
    this.geo.setAttribute('iVel', this.aVel);
    this.geo.setAttribute('iColor', this.aCol);
    this.geo.instanceCount = 0;
    this.attrs = [this.aPos, this.aVel, this.aCol];
    this.material = makeSpriteMaterial();
    this.mesh = new THREE.Mesh(this.geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 1;
  }

  get fill(): number {
    return this.n / this.cap;
  }

  /**
   * Add a sprite. size = radius (m), kq = quadratic drag (1/m), alpha = peak opacity, vol = material carried
   * (deposited where it lands), grow = radius growth (m/s; parcels / sheets). Returns false when full.
   */
  add(
    x: number, y: number, z: number, vx: number, vy: number, vz: number,
    size: number, kq: number, life: number, alpha: number, r: number, g: number, b: number,
    type: SpriteType, vol: number, kind: number, grow = 0,
  ): boolean {
    if (this.n >= this.cap) return false;
    const i = this.n++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.size[i] = size; this.grow[i] = grow; this.kq[i] = kq; this.age[i] = 0; this.life[i] = life; this.alpha[i] = alpha;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    let s = this.rng;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.rng = s >>> 0;
    this.seed[i] = (this.rng / 4294967296) * 0.9;
    this.type[i] = type;
    this.kind[i] = kind;
    this.landed[i] = 0;
    this.vol[i] = vol;
    return true;
  }

  private remove(i: number): void {
    const last = --this.n;
    if (i === last) return;
    const f = this.f32;
    for (let k = 0; k < f.length; k++) f[k][i] = f[k][last];
    this.type[i] = this.type[last];
    this.kind[i] = this.kind[last];
    this.landed[i] = this.landed[last];
    this.vol[i] = this.vol[last];
  }

  clear(): number {
    let v = 0;
    for (let i = 0; i < this.n; i++) v += this.vol[i];
    this.n = 0;
    return v;
  }

  inFlightVolume(): number {
    let v = 0;
    for (let i = 0; i < this.n; i++) v += this.vol[i];
    return v;
  }

  update(dt: number, world: ParticleWorld, windX: number, windZ: number): void {
    if (dt > 0 && this.n > 0) {
      const steps = Math.max(1, Math.ceil(dt / (1 / 60)));
      const h = dt / steps;
      for (let i = this.n - 1; i >= 0; i--) {
        this.age[i] += dt;
        if (this.landed[i]) {
          // parcel / sheet that touched down: skids along the surface, spreads and fades out
          if (this.age[i] > this.life[i]) {
            this.remove(i);
            continue;
          }
          const d = Math.exp(-14 * dt);
          this.vx[i] *= d;
          this.vz[i] *= d;
          this.px[i] += this.vx[i] * dt;
          this.pz[i] += this.vz[i] * dt;
          const gh = world.heightAt(this.px[i], this.pz[i]);
          const top = this.type[i] === SpriteType.Sheet && world.waterLevel > gh ? world.waterLevel : gh;
          this.py[i] = top + this.size[i] * 0.3;
          continue;
        }
        const kq = this.kq[i];
        let landed = false;
        for (let s = 0; s < steps; s++) {
          const rvx = this.vx[i] - windX;
          const rvy = this.vy[i];
          const rvz = this.vz[i] - windZ;
          const sp = Math.sqrt(rvx * rvx + rvy * rvy + rvz * rvz);
          const f = 1 / (1 + kq * sp * h);
          this.vx[i] = windX + rvx * f;
          this.vy[i] = rvy * f - 9.81 * h;
          this.vz[i] = windZ + rvz * f;
          this.px[i] += this.vx[i] * h;
          this.py[i] += this.vy[i] * h;
          this.pz[i] += this.vz[i] * h;
          const gh = world.heightAt(this.px[i], this.pz[i]);
          if (this.py[i] <= gh + this.size[i] * 0.5 || (this.vy[i] < 0 && world.inWater(this.px[i], this.py[i], this.pz[i]))) {
            landed = true;
            if (this.py[i] < gh) this.py[i] = gh;
            break;
          }
        }
        if (landed && this.type[i] >= SpriteType.Grains && this.vol[i] <= 0) {
          // visual-only spray does not pop out of existence: it splashes along the surface for a moment
          this.landed[i] = 1;
          this.vx[i] *= 0.45;
          this.vz[i] *= 0.45;
          this.vy[i] = 0;
          if (this.life[i] > this.age[i] + LAND_FADE) this.life[i] = this.age[i] + LAND_FADE;
          continue;
        }
        if (landed || this.age[i] > this.life[i]) {
          if (this.vol[i] > 0) {
            world.deposit(this.px[i], this.pz[i], this.vol[i], this.kind[i], 0.01);
            this.vol[i] = 0;
          }
          this.remove(i);
        }
      }
    }
    this.write();
  }

  private write(): void {
    const n = this.n;
    this.geo.instanceCount = n;
    // (stays visible while empty: zero-instance draws are skipped by three, and the programs compile at startup
    // instead of stalling the frame in which the first dirt flies)
    if (n === 0) return;
    const P = this.aPos.array as Float32Array;
    const V = this.aVel.array as Float32Array;
    const C = this.aCol.array as Float32Array;
    for (let i = 0; i < n; i++) {
      const q = i * 4;
      const ty = this.type[i];
      const age = this.age[i];
      const life = this.life[i];
      const s0 = this.size[i];
      const s = s0 + this.grow[i] * age;
      P[q] = this.px[i];
      P[q + 1] = this.py[i];
      P[q + 2] = this.pz[i];
      P[q + 3] = s;
      V[q] = this.vx[i];
      V[q + 1] = this.vy[i];
      V[q + 2] = this.vz[i];
      // type in the integer part, pattern seed in the fraction
      V[q + 3] = ty + this.seed[i];
      C[q] = this.cr[i];
      C[q + 1] = this.cg[i];
      C[q + 2] = this.cb[i];
      let a: number;
      if (ty >= SpriteType.Grains) {
        // fades in as it leaves the tyre, thins out as it spreads (the same grains over a bigger area; a dense
        // parcel is optically thick, so its opacity drops slower than its column density), fades at the end
        const fin = age < 0.05 ? age / 0.05 : 1;
        const fout = Math.min(1, (life - age) / LAND_FADE);
        a = this.alpha[i] * fin * (s0 / s) * (fout > 0 ? fout : 0);
      } else {
        const t = age / life;
        a = this.alpha[i] * (t > 0.8 ? (1 - t) * 5 : 1);
      }
      C[q + 3] = a;
    }
    for (let a = 0; a < 3; a++) {
      const at = this.attrs[a];
      const rg = this.ranges[a];
      rg.start = 0;
      rg.count = n * 4;
      at.updateRanges.length = 0;
      at.updateRanges.push(rg);
      at.needsUpdate = true;
    }
  }
}
