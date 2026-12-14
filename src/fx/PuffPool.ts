// Soft billboard puffs (dust clouds, water mist): expand, drift with the wind, fade. One draw call, sorted back to
// front every frame (insertion sort on an almost-sorted order -> ~O(n)).
import * as THREE from 'three';
import { makePuffMaterial, makeQuad } from './shaders';
import type { ParticleWorld } from './ParticleWorld';

export class PuffPool {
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
  private readonly r0: Float32Array;
  private readonly r1: Float32Array;
  private readonly tau: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly a0: Float32Array;
  private readonly rot: Float32Array;
  private readonly rotV: Float32Array;
  private readonly tile: Float32Array;
  private readonly fwd: Float32Array;
  private readonly drag: Float32Array;
  private readonly cr: Float32Array;
  private readonly cg: Float32Array;
  private readonly cb: Float32Array;
  private readonly gy: Float32Array;
  private readonly trailX: Float32Array;
  private readonly trailZ: Float32Array;
  private readonly depth: Float32Array;
  private readonly f32: Float32Array[];
  /** draw order (indices into the SoA), kept between frames so sorting is cheap */
  private readonly order: Uint16Array;
  private readonly remap: Uint16Array;

  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aCol: THREE.InstancedBufferAttribute;
  private readonly aMisc: THREE.InstancedBufferAttribute;
  private readonly aTrail: THREE.InstancedBufferAttribute;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly attrs: THREE.InstancedBufferAttribute[];
  private readonly ranges: { start: number; count: number }[];
  private seed = 0x1234567;

  constructor(cap: number, tex: THREE.Texture) {
    this.cap = cap;
    const F = () => new Float32Array(cap);
    this.px = F(); this.py = F(); this.pz = F();
    this.vx = F(); this.vy = F(); this.vz = F();
    this.r0 = F(); this.r1 = F(); this.tau = F(); this.age = F(); this.life = F(); this.a0 = F();
    this.rot = F(); this.rotV = F(); this.tile = F(); this.fwd = F(); this.drag = F();
    this.cr = F(); this.cg = F(); this.cb = F(); this.gy = F(); this.depth = F();
    this.trailX = F(); this.trailZ = F();
    this.f32 = [
      this.px, this.py, this.pz, this.vx, this.vy, this.vz, this.r0, this.r1, this.tau, this.age, this.life, this.a0,
      this.rot, this.rotV, this.tile, this.fwd, this.drag, this.cr, this.cg, this.cb, this.gy, this.trailX, this.trailZ,
    ];
    this.order = new Uint16Array(cap);
    this.remap = new Uint16Array(cap);

    this.geo = makeQuad();
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aCol = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aMisc = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aTrail = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('iTrail', this.aTrail);
    this.geo.setAttribute('iPosSize', this.aPos);
    this.geo.setAttribute('iColor', this.aCol);
    this.geo.setAttribute('iMisc', this.aMisc);
    this.geo.instanceCount = 0;
    this.attrs = [this.aPos, this.aCol, this.aMisc, this.aTrail];
    this.ranges = this.attrs.map(() => ({ start: 0, count: 0 }));
    this.material = makePuffMaterial(tex);
    this.mesh = new THREE.Mesh(this.geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 2;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  private rnd(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s >>> 0;
    return this.seed / 4294967296;
  }

  get fill(): number {
    return this.n / this.cap;
  }

  /**
   * Add a puff. r0 -> r1 radius growth with time constant tau; alpha = peak opacity; drag = how fast it couples to
   * the wind (1/s); fwd = forward-scattering amount (0 dusty, ~0.6 misty).
   * trailX/Z extend a tyre wisp along its original path (metres). Returns false when full.
   */
  add(
    x: number, y: number, z: number, vx: number, vy: number, vz: number,
    r0: number, r1: number, tau: number, life: number, alpha: number,
    r: number, g: number, b: number, drag: number, fwd: number,
    trailX = 0, trailZ = 0,
  ): boolean {
    let i: number;
    if (this.n >= this.cap) {
      // full: recycle the slot of the most faded old puff instead of dropping the new one
      let best = -1;
      let bestT = 0.55;
      for (let k = 0; k < 24; k++) {
        const j = Math.floor(this.rnd() * this.n);
        const t = this.age[j] / this.life[j];
        if (t > bestT) {
          bestT = t;
          best = j;
        }
      }
      if (best < 0) return false;
      i = best;
    } else {
      i = this.n++;
      this.order[i] = i;
    }
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.r0[i] = r0; this.r1[i] = r1; this.tau[i] = tau;
    this.age[i] = 0; this.life[i] = life; this.a0[i] = alpha;
    this.rot[i] = this.rnd() * 6.283;
    this.rotV[i] = (this.rnd() - 0.5) * 0.8;
    this.tile[i] = Math.floor(this.rnd() * 4);
    this.fwd[i] = fwd;
    this.drag[i] = drag;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.gy[i] = y - r0;
    this.trailX[i] = trailX; this.trailZ[i] = trailZ;
    return true;
  }

  /** Remove dead puffs (life < 0) keeping the draw order of the survivors. O(n). */
  private compact(): void {
    const n = this.n;
    const remap = this.remap;
    const f = this.f32;
    let w = 0;
    for (let i = 0; i < n; i++) {
      if (this.life[i] < 0) {
        remap[i] = 0xffff;
        continue;
      }
      if (w !== i) for (let k = 0; k < f.length; k++) f[k][w] = f[k][i];
      remap[i] = w++;
    }
    if (w === n) return;
    const o = this.order;
    let m = 0;
    for (let k = 0; k < n; k++) {
      const v = remap[o[k]];
      if (v !== 0xffff) o[m++] = v;
    }
    this.n = w;
  }

  clear(): void {
    this.n = 0;
  }

  update(dt: number, world: ParticleWorld, windX: number, windZ: number, camera: THREE.Camera): void {
    if (dt > 0) {
      for (let i = 0; i < this.n; i++) {
        const age = (this.age[i] += dt);
        if (age >= this.life[i]) {
          this.life[i] = -1;
          continue;
        }
        const k = 1 - Math.exp(-this.drag[i] * dt);
        this.vx[i] += (windX - this.vx[i]) * k;
        this.vz[i] += (windZ - this.vz[i]) * k;
        // slight turbulent lift that dies out, gravity settling of the coarse fraction
        this.vy[i] += (0.015 - this.vy[i]) * k;
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        this.pz[i] += this.vz[i] * dt;
        this.rot[i] += this.rotV[i] * dt;
        const gy = world.heightAt(this.px[i], this.pz[i]);
        this.gy[i] = gy;
        const r = this.radius(i);
        const minY = gy + r * 0.3;
        if (this.py[i] < minY) {
          this.py[i] = minY;
          if (this.vy[i] < 0) this.vy[i] = 0;
        }
      }
      this.compact();
    }
    this.sortAndWrite(camera);
  }

  private radius(i: number): number {
    return this.r1[i] + (this.r0[i] - this.r1[i]) * Math.exp(-this.age[i] / this.tau[i]);
  }

  private sortAndWrite(camera: THREE.Camera): void {
    const n = this.n;
    this.geo.instanceCount = n;
    // (stays visible while empty: zero-instance draws are skipped by three, and the programs compile at startup
    // instead of stalling the frame in which the first dirt flies)
    if (n === 0) return;
    const e = camera.matrixWorld.elements;
    // camera forward = -Z column
    const fx = -e[8], fy = -e[9], fz = -e[10];
    const cx = e[12], cy = e[13], cz = e[14];
    const dep = this.depth;
    for (let i = 0; i < n; i++) dep[i] = (this.px[i] - cx) * fx + (this.py[i] - cy) * fy + (this.pz[i] - cz) * fz;
    // insertion sort, far -> near
    const o = this.order;
    for (let k = 1; k < n; k++) {
      const v = o[k];
      const dv = dep[v];
      let j = k - 1;
      while (j >= 0 && dep[o[j]] < dv) {
        o[j + 1] = o[j];
        j--;
      }
      o[j + 1] = v;
    }
    const P = this.aPos.array as Float32Array;
    const C = this.aCol.array as Float32Array;
    const M = this.aMisc.array as Float32Array;
    const T = this.aTrail.array as Float32Array;
    for (let k = 0; k < n; k++) {
      const i = o[k];
      const t = this.age[i] / this.life[i];
      const trail = this.trailX[i] !== 0 || this.trailZ[i] !== 0;
      const fadeIn = Math.min(1, this.age[i] / (trail ? 0.045 : 0.12));
      const fadeOut = (1 - t) * (1 - t) * (1 + 2 * t); // smooth
      const r = this.radius(i);
      const q = k * 4;
      P[q] = this.px[i];
      P[q + 1] = this.py[i];
      P[q + 2] = this.pz[i];
      P[q + 3] = r;
      C[q] = this.cr[i];
      C[q + 1] = this.cg[i];
      C[q + 2] = this.cb[i];
      // Dilute the wake as it spreads. Its extra length is fixed, so it gradually loses its initial shape.
      const dilution = trail ? Math.sqrt(this.r0[i] / r) : 1;
      C[q + 3] = this.a0[i] * fadeIn * fadeOut * dilution;
      T[k * 2] = this.trailX[i];
      T[k * 2 + 1] = this.trailZ[i];
      M[q] = this.rot[i];
      M[q + 1] = this.gy[i];
      M[q + 2] = this.tile[i];
      M[q + 3] = this.fwd[i];
    }
    for (let a = 0; a < this.attrs.length; a++) {
      const at = this.attrs[a];
      const rg = this.ranges[a];
      rg.start = 0;
      rg.count = n * at.itemSize;
      at.updateRanges.length = 0;
      at.updateRanges.push(rg);
      at.needsUpdate = true;
    }
  }
}
