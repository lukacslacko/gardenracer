// Tiny fast particles drawn as motion-blurred streaks: fine soil spray (carries a little material) and water
// droplets. One draw call, no sorting needed (small, mostly opaque soil / additive-looking water).
import * as THREE from 'three';
import { makeQuad, makeSpriteMaterial } from './shaders';
import type { ParticleWorld } from './ParticleWorld';

export const enum SpriteType {
  Soil = 0,
  Water = 1,
}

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
  private readonly kq: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly alpha: Float32Array;
  private readonly cr: Float32Array;
  private readonly cg: Float32Array;
  private readonly cb: Float32Array;
  private readonly type: Uint8Array;
  private readonly kind: Uint8Array;
  private readonly vol: Float64Array;
  private readonly f32: Float32Array[];

  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aVel: THREE.InstancedBufferAttribute;
  private readonly aCol: THREE.InstancedBufferAttribute;
  private readonly attrs: THREE.InstancedBufferAttribute[];
  private readonly ranges = [{ start: 0, count: 0 }, { start: 0, count: 0 }, { start: 0, count: 0 }];
  private readonly geo: THREE.InstancedBufferGeometry;

  constructor(cap: number) {
    this.cap = cap;
    const F = () => new Float32Array(cap);
    this.px = F(); this.py = F(); this.pz = F();
    this.vx = F(); this.vy = F(); this.vz = F();
    this.size = F(); this.kq = F(); this.age = F(); this.life = F(); this.alpha = F();
    this.cr = F(); this.cg = F(); this.cb = F();
    this.type = new Uint8Array(cap);
    this.kind = new Uint8Array(cap);
    this.vol = new Float64Array(cap);
    this.f32 = [this.px, this.py, this.pz, this.vx, this.vy, this.vz, this.size, this.kq, this.age, this.life, this.alpha, this.cr, this.cg, this.cb];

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

  add(
    x: number, y: number, z: number, vx: number, vy: number, vz: number,
    size: number, kq: number, life: number, alpha: number, r: number, g: number, b: number,
    type: SpriteType, vol: number, kind: number,
  ): boolean {
    if (this.n >= this.cap) return false;
    const i = this.n++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.size[i] = size; this.kq[i] = kq; this.age[i] = 0; this.life[i] = life; this.alpha[i] = alpha;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.type[i] = type;
    this.kind[i] = kind;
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
        this.age[i] += dt;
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
      P[q] = this.px[i];
      P[q + 1] = this.py[i];
      P[q + 2] = this.pz[i];
      P[q + 3] = this.size[i];
      V[q] = this.vx[i];
      V[q + 1] = this.vy[i];
      V[q + 2] = this.vz[i];
      V[q + 3] = this.type[i];
      C[q] = this.cr[i];
      C[q + 1] = this.cg[i];
      C[q + 2] = this.cb[i];
      const t = this.age[i] / this.life[i];
      C[q + 3] = this.alpha[i] * (t > 0.8 ? (1 - t) * 5 : 1);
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
