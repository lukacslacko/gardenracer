// Flying dirt clods, gravel stones, grass clippings, leaves, dust and water spray.
//
// Five instanced draw calls (clods, stones, cards, spray/droplet streaks, dust/mist puffs), structure-of-arrays
// simulation with zero per-frame allocations. Every material-carrying particle is simulated ballistically with
// air drag + wind, bounces off the live heightfield (restitution / friction depend on the surface it hits), off
// the fence and obstacles, gets caught in bushes, sinks in the puddle, and when it comes to rest it calls
// ground.deposit() so thrown dirt piles up as real material. Volume is conserved even when the visual budget is
// exhausted (the material is then deposited at the predicted landing spot without visuals).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { clamp, noise2, rng, saturate, smoothstep } from '../core/math';
import type { Ejecta, ImpactEvent, MaterialKind, SurfaceSample, VehicleState, WheelGroundContact } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { OBSTACLE_BY_ID } from '../world/layout';
import { makeCardGeometry, makeCardTexture, makeClodGeometry, makePuffTexture, makeStoneGeometry } from './assets';
import { EnvProbe } from './EnvProbe';
import { MeshPool } from './MeshPool';
import * as PAL from './palette';
import { KIND_INDEX, ParticleWorld } from './ParticleWorld';
import { PuffPool } from './PuffPool';
import { SpritePool, SpriteType } from './SpritePool';

const K_DIRT = KIND_INDEX.dirt;
const K_GRAVEL = KIND_INDEX.gravel;
const K_GRASS = KIND_INDEX.grass;
/**
 * Single drops of puddle water are mostly transparent: their diffuse albedo (the silt) is well below that of the
 * spray sheets (many interfaces, a little whitewater), i.e. PAL.WATER_MUD x this. Their sparkle comes from the shader.
 */
const DROP_DARK = 0.55;

/** Airborne fines come from exposed dry soil. A gravel layer traps most of them. */
function dustAvailability(s: SurfaceSample): number {
  if (s.water > 0) return 0;
  return (1 - smoothstep(0.13, 0.46, s.wetness)) * (1 - smoothstep(0.02, 0.66, s.grass)) *
    (1 - 0.82 * smoothstep(0.002, 0.02, s.gravel));
}

/** quadratic drag (1/m) of a sphere of radius r and density rho: a = 3 rho_air Cd / (8 rho r) |v| v */
const sphereKq = (r: number, rho: number, cd = 0.6): number => (3 * 1.2 * cd) / (8 * rho * Math.max(r, 2e-4));

export interface ParticleStats {
  count: number;
  clods: number;
  stones: number;
  cards: number;
  sprites: number;
  puffs: number;
  /** m^3 handed to us by the ground (sum of Ejecta.volume) */
  ejected: number;
  /** m^3 given back through ground.deposit */
  deposited: number;
  /** m^3 still in the air */
  inFlight: number;
  /** ejected - deposited - inFlight (should be ~0) */
  imbalance: number;
  /** CPU time of the last update (ms, EMA) */
  cpuMs: number;
  spawnCalls: number;
}

export class Particles {
  readonly object = new THREE.Group();
  /** current wind at ground level (m/s), also handy for other effects */
  readonly wind = new THREE.Vector2(0.4, 0.15);
  /**
   * The car (Game wires `physics.state`): its tyres' lugs flick loose soil, grit and water off the tread every
   * frame (visual only; the material the ground model digs out still arrives through spawn()). Null = no flick.
   */
  vehicle: VehicleState | null = null;

  private readonly world: ParticleWorld;
  private readonly clods: MeshPool;
  private readonly stones: MeshPool;
  private readonly cards: MeshPool;
  private readonly sprites: SpritePool;
  private readonly puffs: PuffPool;
  private readonly probe = new EnvProbe();
  private readonly envIrr = new THREE.Vector3();
  /** smoothed camera velocity (m/s) */
  private readonly camVel = new THREE.Vector3();
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene;

  private readonly qScale: number;
  private time = 0;
  private lastProbe = -10;
  private lastNight = -1;
  private envInit = false;
  private camX = 0;
  private camY = 2;
  private camZ = 0;
  private readonly dustPhase: Float32Array;
  private readonly dustRandom = rng(0xd057);
  private dustTokens = 16;
  private dropTokens = 120;
  private mistAcc = 0;
  private night = 0;
  private leafAcc = 0;
  /** tread flick emission accumulators, per wheel: [specks, parcels, crumbs] */
  private readonly flickAcc = new Float32Array(12);
  /**
   * the wheel being flicked: heading (hx, hz), lateral (lx, lz), patch velocity along / across it, tread surface
   * speed, loaded radius, contact point, and the weights of the three throw modes (lug flick, plough, side push)
   */
  private readonly wf = new Float32Array(16);
  private impactBudget = 8;
  private readonly impactCool = new Map<string, number>();
  private seed = 0xc0ffee;
  private cpuMs = 0;
  private spawnCalls = 0;
  private clearedVolume = 0;

  // scratch (no allocation in spawn paths)
  /** private, sanitised copy of the ejecta being spawned (the caller reuses its object) */
  private readonly ej: Ejecta = { kind: 'dirt', x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, volume: 0, size: 0, count: 1 };
  private readonly sizes = new Float32Array(128);
  private readonly col = new Float32Array(6);
  private vx = 0;
  private vy = 0;
  private vz = 0;
  /** emission point written by flickVel */
  private ex = 0;
  private ey = 0;
  private ez = 0;

  constructor(scene: THREE.Scene, private readonly ground: GroundSim, quality: QualitySettings) {
    this.scene = scene;
    scene.add(this.object);
    this.object.name = 'particles';
    this.world = new ParticleWorld(ground);
    this.dustPhase = new Float32Array(ground.tyreWet.length);
    this.resetDustPhase();
    const B = Math.max(500, quality.particleBudget);
    this.qScale = clamp(B / 6000, 0.3, 1.6);

    const clodMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.93, metalness: 0, flatShading: true, vertexColors: true });
    clodMat.name = 'fx-clod';
    const stoneMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0, vertexColors: true });
    stoneMat.name = 'fx-stone';
    const cardMat = new THREE.MeshStandardMaterial({
      color: 0xffffff, roughness: 0.75, metalness: 0, map: makeCardTexture(), alphaTest: 0.5, side: THREE.DoubleSide,
    });
    cardMat.name = 'fx-card';

    this.clods = new MeshPool(makeClodGeometry(), clodMat, Math.round(B * 0.32), { cards: false, radiusScale: 0.85, sinkTime: 0.6 });
    this.stones = new MeshPool(makeStoneGeometry(), stoneMat, Math.round(B * 0.16), { cards: false, radiusScale: 0.8, sinkTime: 0.8 });
    this.cards = new MeshPool(makeCardGeometry(), cardMat, Math.round(B * 0.12), { cards: true, radiusScale: 0.1, sinkTime: 1.2 });
    // (specks, droplets and the visual-only grain parcels / spray sheets that give a roost its mass)
    this.sprites = new SpritePool(Math.round(B * 0.28));
    this.puffs = new PuffPool(Math.min(1500, Math.round(B * 0.12)), makePuffTexture());

    for (const p of [this.clods, this.stones]) {
      p.mesh.castShadow = true;
      p.mesh.receiveShadow = true;
    }
    this.cards.mesh.castShadow = false;
    this.cards.mesh.receiveShadow = true;
    this.clods.mesh.name = 'fx-clods';
    this.stones.mesh.name = 'fx-stones';
    this.cards.mesh.name = 'fx-cards';
    this.sprites.mesh.name = 'fx-sprites';
    this.puffs.mesh.name = 'fx-puffs';
    this.object.add(this.clods.mesh, this.stones.mesh, this.cards.mesh, this.sprites.mesh, this.puffs.mesh);

    // the billboard materials share the measured environment irradiance
    this.puffs.material.uniforms.uEnvIrr.value = this.envIrr;
    this.sprites.material.uniforms.uEnvIrr.value = this.envIrr;
    this.sprites.material.uniforms.uCamVel.value = this.camVel;
    const spriteU = this.sprites.material.uniforms;
    this.sprites.mesh.onBeforeRender = (renderer, sc, camera) => {
      this.renderer = renderer;
      this.scene = sc as THREE.Scene;
      const rt = renderer.getRenderTarget();
      const h = rt ? rt.height : renderer.getDrawingBufferSize(_v2).y;
      spriteU.uPixelScale.value = camera.projectionMatrix.elements[5] * h * 0.5;
    };
    this.puffs.mesh.onBeforeRender = (renderer, sc) => {
      this.renderer = renderer;
      this.scene = sc as THREE.Scene;
    };
    // whichever particle mesh renders first tells us the renderer (needed for the env probe)
    this.clods.mesh.onBeforeRender = (renderer) => {
      this.renderer = renderer;
    };

    this.clods.onShatter = (x, y, z, sp) => this.crumble(x, y, z, sp);

    bus.on('impact', (e) => this.onImpact(e));
    bus.on('bushContact', (e) => this.onBush(e.id, e.intensity, e.x, e.z, e.vx, e.vz));
    bus.on('groundReset', () => this.clear());
  }

  // ---- public API --------------------------------------------------------------------------------------------

  /** Called synchronously from GroundSim.onEjecta (the Ejecta object may be reused by the caller — copy it). */
  spawn(src: Ejecta): void {
    this.spawnCalls++;
    const vol = src.volume > 0 && Number.isFinite(src.volume) ? src.volume : 0;
    if (vol > 0) this.world.ejected += vol;
    if (!Number.isFinite(src.x + src.y + src.z + src.vx + src.vy + src.vz)) {
      if (vol > 0) this.world.deposit(Number.isFinite(src.x) ? src.x : 0, Number.isFinite(src.z) ? src.z : 0, vol, KIND_INDEX[src.kind] ?? K_DIRT, 0.02);
      return;
    }
    // copy + sanitise: a NaN / absurd count or size must not poison the token buckets and accumulators
    const e = this.ej;
    e.kind = src.kind;
    e.x = src.x; e.y = src.y; e.z = src.z;
    e.vx = src.vx; e.vy = src.vy; e.vz = src.vz;
    e.volume = vol;
    e.size = src.size > 0 && Number.isFinite(src.size) ? src.size : 0;
    e.count = src.count > 0 && Number.isFinite(src.count) ? Math.min(src.count, 1000) : src.count === 0 ? 0 : 1;
    switch (e.kind) {
      case 'dirt':
        this.spawnDirt(e, vol);
        break;
      case 'gravel':
        this.spawnGravel(e, vol);
        break;
      case 'grass':
        this.spawnGrass(e, vol);
        break;
      case 'dust':
        this.spawnDust(e.x, e.y, e.z, e.vx, e.vy, e.vz, e.count, e.size, 'dust', 0.95);
        if (vol > 0) this.depositPredicted(e.x, e.y, e.z, e.vx, e.vy, e.vz, vol, K_DIRT, 0.2);
        break;
      case 'water':
        this.spawnWater(e.x, e.y, e.z, e.vx, e.vy, e.vz, e.count, e.size);
        if (vol > 0) this.depositPredicted(e.x, e.y, e.z, e.vx, e.vy, e.vz, vol, K_DIRT, 0.2);
        break;
      default:
        if (vol > 0) this.depositPredicted(e.x, e.y, e.z, e.vx, e.vy, e.vz, vol, K_DIRT, 0.05);
    }
  }

  update(dt: number, camera: THREE.Camera, night: number): void {
    const t0 = performance.now();
    this.time += dt;
    this.impactBudget = 8;
    this.night = night;
    this.dustTokens = Math.min(24, this.dustTokens + dt * 150 * this.qScale);
    // spray drops: a puddle run is a few clustered fans behind / beside the tyres, not a field of spray
    this.dropTokens = Math.min(160, this.dropTokens + dt * 900 * this.qScale);
    const t = this.time;
    // light, gusty breeze from the west-south-west
    const gust = 0.65 + 0.35 * Math.sin(t * 0.37) * Math.sin(t * 0.11 + 1.7);
    this.wind.set((0.55 + 0.25 * Math.sin(t * 0.23 + 0.4)) * gust, (0.22 + 0.18 * Math.sin(t * 0.17 + 2.1)) * gust);
    const wx = this.wind.x;
    const wz = this.wind.y;
    camera.updateMatrixWorld();
    const ce = camera.matrixWorld.elements;
    if (dt > 0) {
      // camera velocity for camera-relative motion blur (a chase camera moves with the dirt it follows);
      // a jump (camera cut / mode switch) resets it instead of smearing everything for a frame
      const cv = this.camVel;
      const vx = (ce[12] - this.camX) / dt, vy = (ce[13] - this.camY) / dt, vz = (ce[14] - this.camZ) / dt;
      if (vx * vx + vy * vy + vz * vz > 30 * 30) cv.set(0, 0, 0);
      else {
        const k = 1 - Math.exp(-dt * 25);
        cv.x += (vx - cv.x) * k;
        cv.y += (vy - cv.y) * k;
        cv.z += (vz - cv.z) * k;
      }
    }
    this.camX = ce[12];
    this.camY = ce[13];
    this.camZ = ce[14];

    if (dt > 0) this.treadFlick(dt);
    const w = this.world;
    this.clods.update(dt, w, wx, wz, 0.8, 3.2);
    this.stones.update(dt, w, wx, wz, 2.5, 7);
    this.cards.update(dt, w, wx, wz, 3, 9);
    this.sprites.material.uniforms.uTime.value = t % 3600;
    this.sprites.update(dt, w, wx, wz);
    this.puffs.update(dt, w, wx, wz, camera);
    this.clods.writeInstances(this.camX, this.camY, this.camZ);
    this.stones.writeInstances(this.camX, this.camY, this.camZ);
    this.cards.writeInstances(this.camX, this.camY, this.camZ);

    // image-based ambient for the custom-lit billboards
    if (this.renderer && (t - this.lastProbe > 1.0 || Math.abs(night - this.lastNight) > 0.03 || this.probe.changed(this.scene))) {
      this.lastProbe = t;
      this.lastNight = night;
      this.probe.measure(this.renderer, this.scene);
    }
    if (this.probe.valid) {
      if (!this.envInit) {
        this.envIrr.copy(this.probe.value);
        this.envInit = true;
      } else this.envIrr.lerp(this.probe.value, dt > 0 ? 1 - Math.exp(-dt * 4) : 1);
    }

    const ms = performance.now() - t0;
    this.cpuMs += (ms - this.cpuMs) * 0.1;
  }

  /** live particle count (for stats) */
  get count(): number {
    return this.clods.n + this.stones.n + this.cards.n + this.sprites.n + this.puffs.n;
  }

  /** Numbers for tests / debug overlay. */
  stats(): ParticleStats {
    const inFlight = this.clods.inFlightVolume() + this.stones.inFlightVolume() + this.cards.inFlightVolume() + this.sprites.inFlightVolume();
    const w = this.world;
    return {
      count: this.count,
      clods: this.clods.n,
      stones: this.stones.n,
      cards: this.cards.n,
      sprites: this.sprites.n,
      puffs: this.puffs.n,
      ejected: w.ejected,
      deposited: w.deposited,
      inFlight,
      imbalance: w.ejected - w.deposited - inFlight - this.clearedVolume,
      cpuMs: Math.round(this.cpuMs * 1000) / 1000,
      spawnCalls: this.spawnCalls,
    };
  }

  /** Remove every particle (ground reset): in-flight material is discarded with the old ground. */
  clear(): void {
    this.clearedVolume += this.clods.clear() + this.stones.clear() + this.cards.clear() + this.sprites.clear();
    this.puffs.clear();
    this.resetDustPhase();
  }

  private resetDustPhase(): void {
    // Offset neighbouring tyres so they don't all throw dust at once.
    for (let i = 0; i < this.dustPhase.length; i++) this.dustPhase[i] = (i * 0.375) % 1;
  }

  /**
   * Debug / test helper: throw material as if a wheel dug it out at (x, z).
   * e.g. __game.particles.burst('dirt', -4, -4, 2e-5, 20)
   */
  burst(kind: MaterialKind, x: number, z: number, volume = 0, count = 12, speed = 3): void {
    const r = () => this.rnd() - 0.5;
    const e: Ejecta = {
      kind, x, y: this.world.heightAt(x, z) + 0.01, z, vx: r() * speed, vy: speed * (0.6 + 0.5 * this.rnd()), vz: r() * speed,
      volume, size: kind === 'gravel' ? 0.005 : kind === 'dust' ? 0.05 : 0.004, count,
    };
    this.spawn(e);
  }

  // ---- spawning ----------------------------------------------------------------------------------------------

  private rnd(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s >>> 0;
    return this.seed / 4294967296;
  }

  /** approx. standard normal (sum of uniforms) */
  private gauss(): number {
    return (this.rnd() + this.rnd() + this.rnd() - 1.5) * 2;
  }

  /** visual particle multiplier for a spawn at (x, y, z): quality, distance to camera, pool pressure */
  private visScale(x: number, y: number, z: number, fill: number): number {
    const dx = x - this.camX, dy = y - this.camY, dz = z - this.camZ;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const lod = clamp(1.35 - d / 16, 0.22, 1);
    const press = 1 - 0.85 * smoothstep(0.45, 1, fill);
    return this.qScale * lod * press;
  }

  private sround(x: number): number {
    const f = Math.floor(x);
    return f + (this.rnd() < x - f ? 1 : 0);
  }

  /** Scatter the ejecta velocity: direction jitter `spread` (fraction of speed), speed factor in [s0, s1]. */
  private jitter(vx: number, vy: number, vz: number, spread: number, s0: number, s1: number, minUp: number): void {
    const sp = Math.sqrt(vx * vx + vy * vy + vz * vz) + 0.3;
    const k = s0 + (s1 - s0) * this.rnd();
    this.vx = (vx + this.gauss() * sp * spread) * k;
    this.vy = Math.max(minUp, (vy + this.gauss() * sp * spread * 0.7) * k);
    this.vz = (vz + this.gauss() * sp * spread) * k;
  }

  /**
   * Velocity for visual-only fines (-> vx, vy, vz): the ejecta velocity scattered by `spread` (see jitter), fanned
   * out sideways (perpendicular to its horizontal direction, `fan` x horizontal speed, 1 sigma) and flung higher:
   * fine stuff is not held back by the tread like the clods. (Only the vertical part is boosted: the horizontal
   * velocity also carries the car's own motion.)
   */
  private fling(vx: number, vy: number, vz: number, spread: number, fan: number, s0: number, s1: number, up0: number, up1: number, minUp: number): void {
    this.jitter(vx, vy, vz, spread, s0, s1, minUp);
    const h = Math.sqrt(vx * vx + vz * vz);
    if (h > 0.05) {
      const f = this.gauss() * fan;
      this.vx -= vz * f;
      this.vz += vx * f;
    }
    this.vy *= up0 + (up1 - up0) * this.rnd();
  }

  private depositPredicted(x: number, y: number, z: number, vx: number, vy: number, vz: number, vol: number, kind: number, kq: number): void {
    if (!(vol > 0)) return;
    const w = this.world;
    w.predictLanding(x, y, z, vx, vy, vz, kq);
    w.deposit(w.landX, w.landZ, vol, kind, 0.012);
  }

  private surfaceAt(x: number, z: number): number {
    return this.world.cell(x, z);
  }

  private spawnDirt(e: Ejecta, vol: number): void {
    const g = this.ground;
    const k = this.surfaceAt(e.x, e.z);
    const wet = saturate(g.wetness[k]);
    const grass = saturate(g.grass[k]);
    const loose = g.loose[k];
    const mud = wet > 0.55;
    const dark = 1 - 0.5 * wet;
    const y0 = Math.max(e.y, this.world.heightAt(e.x, e.z) + 0.004);
    const sc = this.visScale(e.x, y0, e.z, this.clods.pressure);
    const scS = this.visScale(e.x, y0, e.z, this.sprites.fill);
    const base = Math.max(1, e.count);
    const cm3 = vol * 1e6;
    const sp = Math.sqrt(e.vx * e.vx + e.vy * e.vy + e.vz * e.vz);
    // how hard the tyre throws: 0 = a dribble off the tread, 1 = full roost / slide / plough
    const thr = smoothstep(0.6, 3.5, sp);
    // clods: the ground's suggestion plus smaller crumbs in proportion to the volume, now and then a big lump
    const nClod = Math.min(48, this.sround((base + cm3 * 2.5) * sc));
    const lump = nClod > 0 && sc > 0.5 && this.rnd() < 0.065 * thr * Math.min(1, cm3 / 0.08) * (mud ? 1.4 : 1) ? 1 : 0;
    const nSpray = Math.min(64, this.sround(base * 1.6 * sc * (mud ? 0.6 : 1)));
    const meanR = clamp(e.size > 0 ? e.size : 0.004, 0.0012, 0.0075);
    // sizes (log-normal) and their volume weights
    const S = this.sizes;
    let wsum = 0;
    for (let i = 0; i < nClod; i++) {
      // (mud comes off the tread in smaller gobs: big sticky lumps read as rocks flying at the chase camera)
      const r = i < lump ? 0.0065 + 0.003 * this.rnd() : clamp(meanR * (i < base ? 1 : 0.75) * Math.exp(0.55 * this.gauss()), 0.0015, mud ? 0.0062 : 0.008);
      S[i] = r;
      wsum += r * r * r;
    }
    for (let i = 0; i < nSpray; i++) {
      const r = 0.0007 + 0.0013 * this.rnd();
      S[nClod + i] = r;
      wsum += r * r * r;
    }
    let left = vol;
    const C = this.col;
    const pal = loose > 0.008 || mud ? PAL.SOIL_DARK : PAL.SOIL;
    for (let i = 0; i < nClod; i++) {
      const r = S[i];
      const v = wsum > 0 ? (vol * r * r * r) / wsum : 0;
      // bigger lumps fly a little slower, fine stuff gets flung harder
      if (i < lump) this.jitter(e.vx, e.vy, e.vz, 0.18, 0.55, 0.95, 0.25);
      else this.jitter(e.vx, e.vy, e.vz, 0.22, 0.65, 1.15, 0.2);
      const sod = grass > 0.35 && this.rnd() < grass * 0.6;
      const ax = 0.75 + 0.5 * this.rnd(), ay = 0.6 + 0.5 * this.rnd(), az = 0.75 + 0.5 * this.rnd();
      const idx = this.clods.add(
        e.x + (this.rnd() - 0.5) * 0.03, y0 + this.rnd() * 0.01, e.z + (this.rnd() - 0.5) * 0.03,
        this.vx, this.vy, this.vz, r, ax, ay, az,
        // (a sod-covered lump still gives back the dirt the ground handed us)
        sphereKq(r, mud ? 1800 : 1400), mud ? 0.03 : 0.3, mud ? 1.3 : 0.75, mud ? 0 : 0.15, 6, v, K_DIRT,
      );
      if (idx < 0) continue;
      left -= v;
      PAL.pick(sod ? PAL.SOD : pal, this.rnd(), 0.14, dark, C, 0);
      this.setColor(this.clods, idx, C);
      // dry lumps burst when they land hard
      if (!mud && !sod && r > 0.003 && wet < 0.45 && this.rnd() < 0.75) this.clods.brittle[idx] = 1;
    }
    for (let i = 0; i < nSpray; i++) {
      const r = S[nClod + i];
      const v = wsum > 0 ? (vol * r * r * r) / wsum : 0;
      this.jitter(e.vx, e.vy, e.vz, 0.3, 0.55, 1.15, 0.2);
      PAL.pick(pal, this.rnd(), 0.15, dark * 0.9, C, 0);
      const ok = this.sprites.add(
        e.x + (this.rnd() - 0.5) * 0.03, y0, e.z + (this.rnd() - 0.5) * 0.03, this.vx, this.vy, this.vz,
        r, sphereKq(r, 1300), 4, 1, C[0], C[1], C[2], SpriteType.Soil, v, K_DIRT,
      );
      if (ok) left -= v;
    }
    if (left > vol * 1e-9 && left > 0) this.depositPredicted(e.x, y0, e.z, e.vx, e.vy, e.vz, left, K_DIRT, sphereKq(meanR, 1400));
    // The bulk of a roost is sand-sized stuff, far too many grains to simulate one by one: visual-only fine spray
    // and grain parcels (their volume is negligible, the clods above carry the material). They follow the ejecta
    // velocity, so a launch throws a rooster tail, a slide a sideways fan and braking a low spray pushed ahead.
    const fineK = (0.3 + thr) * scS * (mud ? 0.5 : 1);
    const nFine = Math.min(32, this.sround((2.5 + cm3 * 9) * fineK));
    for (let i = 0; i < nFine; i++) {
      this.fling(e.vx, e.vy, e.vz, 0.28, 0.3, 0.75, 1.3, 1.1, 1.5, 0.25);
      const r = 0.0013 + 0.0015 * this.rnd();
      PAL.pick(pal, this.rnd(), 0.15, dark * 0.95, C, 0);
      const ok = this.sprites.add(
        e.x + (this.rnd() - 0.5) * 0.04, y0 + this.rnd() * 0.01, e.z + (this.rnd() - 0.5) * 0.04, this.vx, this.vy, this.vz,
        r, sphereKq(r, 1300), 2, 1, C[0], C[1], C[2], SpriteType.Soil, 0, K_DIRT,
      );
      if (!ok) break;
    }
    const nPar = Math.min(14, this.sround((0.8 + cm3 * 3.2) * fineK * (grass > 0.5 ? 0.6 : 1) * (mud ? 0.6 : 1)));
    for (let i = 0; i < nPar; i++) {
      this.fling(e.vx, e.vy, e.vz, 0.2, 0.3, 0.7, 1.2, 1.15, 1.6, 0.3);
      // dry fines look lighter than the clods (more scattering); mud splatters dark and stays together
      PAL.pick(grass > 0.5 && this.rnd() < 0.5 ? PAL.SOD : pal, this.rnd(), 0.12, dark * (mud ? 0.85 : 1), C, 0);
      if (!mud) {
        const f = 0.25 + 0.2 * this.rnd();
        PAL.pick(PAL.DUST_SOIL, this.rnd(), 0.05, dark, C, 3);
        C[0] += (C[3] - C[0]) * f;
        C[1] += (C[4] - C[1]) * f;
        C[2] += (C[5] - C[2]) * f;
      }
      const ok = this.sprites.add(
        e.x + (this.rnd() - 0.5) * 0.04, y0 + 0.004 + this.rnd() * 0.01, e.z + (this.rnd() - 0.5) * 0.04, this.vx, this.vy, this.vz,
        0.008 + 0.01 * this.rnd(), 0.12 + 0.18 * this.rnd(), 0.5 + 0.5 * this.rnd(), (mud ? 0.75 : 0.8) * (0.85 + 0.3 * this.rnd()),
        C[0], C[1], C[2], SpriteType.Grains, 0, K_DIRT, mud ? 0.008 + 0.012 * this.rnd() : 0.03 + 0.04 * this.rnd(),
      );
      if (!ok) break;
    }
    if (wet > 0.8 && this.world.inWater(e.x, this.world.waterLevel - 0.001, e.z)) this.spawnWater(e.x, y0, e.z, e.vx, e.vy, e.vz, base * 0.6, 0.0012);
  }

  private spawnGravel(e: Ejecta, vol: number): void {
    const g = this.ground;
    const k = this.surfaceAt(e.x, e.z);
    const wet = saturate(g.wetness[k]);
    const y0 = Math.max(e.y, this.world.heightAt(e.x, e.z) + 0.005);
    const sc = this.visScale(e.x, y0, e.z, this.stones.pressure);
    const scS = this.visScale(e.x, y0, e.z, this.sprites.fill);
    const base = Math.max(1, e.count);
    const cm3 = vol * 1e6;
    const sp = Math.sqrt(e.vx * e.vx + e.vy * e.vy + e.vz * e.vz);
    const thr = smoothstep(0.6, 3.5, sp);
    // the ground's suggestion plus smaller grit in proportion to the volume (all share the material by r^3)
    const n = Math.min(40, this.sround((base + cm3 * 1.3) * sc));
    const meanR = clamp(e.size > 0 ? e.size : 0.005, 0.002, 0.009);
    const S = this.sizes;
    let wsum = 0;
    for (let i = 0; i < n; i++) {
      const r = clamp(meanR * (i < base ? 1 : 0.6) * Math.exp(0.35 * this.gauss()), 0.0018, 0.01);
      S[i] = r;
      wsum += r * r * r;
    }
    let left = vol;
    const C = this.col;
    for (let i = 0; i < n; i++) {
      const r = S[i];
      const v = wsum > 0 ? (vol * r * r * r) / wsum : 0;
      this.jitter(e.vx, e.vy, e.vz, 0.25, 0.7, 1.2, 0.1);
      const idx = this.stones.add(
        e.x + (this.rnd() - 0.5) * 0.03, y0, e.z + (this.rnd() - 0.5) * 0.03, this.vx, this.vy, this.vz,
        r, 0.8 + 0.4 * this.rnd(), 0.65 + 0.35 * this.rnd(), 0.8 + 0.4 * this.rnd(),
        sphereKq(r, 2600, 0.5), 0.45, 0.45, 0.55, 6, v, K_GRAVEL,
      );
      if (idx < 0) continue;
      left -= v;
      PAL.pick(PAL.GRAVEL, this.rnd(), 0.12, 1 - 0.35 * wet, C, 0);
      this.setColor(this.stones, idx, C);
    }
    if (left > 0 && left > vol * 1e-9) this.depositPredicted(e.x, y0, e.z, e.vx, e.vy, e.vz, left, K_GRAVEL, sphereKq(meanR, 2600, 0.5));
    // grit and soil crumbs from underneath, and a little gritty spray (visual only)
    const fineK = (0.3 + thr) * scS;
    const nGrit = Math.min(12, this.sround((0.5 + cm3 * 0.6) * fineK));
    for (let i = 0; i < nGrit; i++) {
      PAL.pick(this.rnd() < 0.6 ? PAL.GRAVEL : PAL.SOIL, this.rnd(), 0.1, 1 - 0.4 * wet, C, 0);
      this.jitter(e.vx, e.vy, e.vz, 0.3, 0.8, 1.3, 0.3);
      const r = 0.001 + 0.0012 * this.rnd();
      const ok = this.sprites.add(
        e.x + (this.rnd() - 0.5) * 0.03, y0, e.z + (this.rnd() - 0.5) * 0.03, this.vx, this.vy, this.vz,
        r, sphereKq(r, 2000), 2, 1, C[0], C[1], C[2], SpriteType.Soil, 0, K_DIRT,
      );
      if (!ok) break;
    }
    const nPar = Math.min(6, this.sround((0.12 + cm3 * 0.3) * fineK));
    for (let i = 0; i < nPar; i++) {
      PAL.pick(this.rnd() < 0.5 ? PAL.GRAVEL : PAL.DUST_GRAVEL, this.rnd(), 0.08, 0.9 - 0.35 * wet, C, 0);
      this.fling(e.vx, e.vy, e.vz, 0.22, 0.25, 0.6, 1.1, 1.0, 1.35, 0.3);
      const ok = this.sprites.add(
        e.x + (this.rnd() - 0.5) * 0.03, y0 + 0.005, e.z + (this.rnd() - 0.5) * 0.03, this.vx, this.vy, this.vz,
        0.008 + 0.006 * this.rnd(), 0.25 + 0.15 * this.rnd(), 0.4 + 0.4 * this.rnd(), 0.35 + 0.15 * this.rnd(),
        C[0], C[1], C[2], SpriteType.Grains, 0, K_GRAVEL, 0.05 + 0.05 * this.rnd(),
      );
      if (!ok) break;
    }
  }

  private spawnGrass(e: Ejecta, vol: number): void {
    const g = this.ground;
    const k = this.surfaceAt(e.x, e.z);
    const wet = saturate(g.wetness[k]);
    const y0 = Math.max(e.y, this.world.heightAt(e.x, e.z) + 0.008);
    const base = Math.max(1, e.count);
    const sc = this.visScale(e.x, y0, e.z, this.cards.pressure);
    const nClip = Math.min(40, this.sround(base * 1.3 * sc));
    const sodSc = this.visScale(e.x, y0, e.z, this.clods.pressure);
    const nSod = vol > 0 ? Math.min(16, Math.max(1, this.sround(base * 0.35 * sodSc))) : this.sround(base * 0.15 * sodSc);
    const C = this.col;
    const S = this.sizes;
    // sod lumps carry the material (soil + roots)
    let wsum = 0;
    const meanR = clamp(e.size > 0 ? e.size : 0.004, 0.002, 0.0075);
    for (let i = 0; i < nSod; i++) {
      const r = clamp(meanR * Math.exp(0.45 * this.gauss()), 0.0015, 0.0075);
      S[i] = r;
      wsum += r * r * r;
    }
    let left = vol;
    for (let i = 0; i < nSod; i++) {
      const r = S[i];
      const v = wsum > 0 ? (vol * r * r * r) / wsum : 0;
      this.jitter(e.vx, e.vy, e.vz, 0.22, 0.6, 1.05, 0.2);
      const idx = this.clods.add(
        e.x + (this.rnd() - 0.5) * 0.03, y0, e.z + (this.rnd() - 0.5) * 0.03, this.vx, this.vy, this.vz,
        r, 0.9 + 0.4 * this.rnd(), 0.55 + 0.3 * this.rnd(), 0.9 + 0.4 * this.rnd(),
        sphereKq(r, 1200), 0.15, 0.9, 0.1, 6, v, K_GRASS,
      );
      if (idx < 0) continue;
      left -= v;
      PAL.pick(PAL.SOD, this.rnd(), 0.15, 1 - 0.4 * wet, C, 0);
      this.setColor(this.clods, idx, C);
    }
    if (left > 0 && left > vol * 1e-9) this.depositPredicted(e.x, y0, e.z, e.vx, e.vy, e.vz, left, K_GRASS, sphereKq(meanR, 1200));
    // torn clippings: light, they flutter and drift with the breeze
    for (let i = 0; i < nClip; i++) {
      this.jitter(e.vx, e.vy, e.vz, 0.35, 0.45, 0.95, 0.4);
      const L = 0.009 + 0.018 * this.rnd();
      const idx = this.cards.add(
        e.x + (this.rnd() - 0.5) * 0.04, y0 + this.rnd() * 0.02, e.z + (this.rnd() - 0.5) * 0.04, this.vx, this.vy + 0.3, this.vz,
        L, (0.0022 + 0.0018 * this.rnd()) / L, 1, 1, 9 + 8 * this.rnd(), 0, 2, 0, 9, 0, K_GRASS,
      );
      if (idx < 0) break;
      PAL.pick(PAL.GRASS_CLIP, this.rnd(), 0.12, 1, C, 0);
      this.setColor(this.cards, idx, C);
    }
  }

  /**
   * Sample each tyre's swept path at regular distances, including between physics ticks at speed.
   * Fade the dust on damp/packed ground without punching holes in the trail. Slip can still stir
   * dust when the tyre is spinning in place.
   */
  wheelDust(c: WheelGroundContact, s: SurfaceSample): void {
    const i = c.wheel;
    const slip = smoothstep(0.25, 3.5, Math.hypot(c.slipLong, c.slipLat));
    const roll = smoothstep(0.6, 5.5, c.speed);
    const strength = dustAvailability(s) * (1 - this.ground.tyreWet[i]) *
      (0.24 + 0.76 * smoothstep(0, 0.0045, s.loose)) * (roll + 0.95 * slip) * smoothstep(0, 4, c.load);
    if (!(strength > 0.025)) return;

    const dx = c.x1 - c.x0, dz = c.z1 - c.z0;
    const dist = Math.sqrt(dx * dx + dz * dz);
    // Stretch each sample and shorten its lifetime when the pool is busy or a car is far away.
    // Each wheel keeps its own fraction of a step, so a whole pack can't starve the last car.
    const detail = clamp(Math.sqrt(this.visScale(c.x1, s.height, c.z1, this.puffs.fill)), 0.33, 1.2);
    const spacing = 0.185 / detail;
    const travel = Math.max(dist, 2.5 * slip * Math.min(c.dt, 0.05));
    const step = travel / spacing;
    if (!(step > 0 && Number.isFinite(step))) return;
    const end = this.dustPhase[i] + step;
    this.dustPhase[i] = end % 1;
    if (end < 1) return;

    const tx = dist > 1e-5 ? dx / dist : c.fwdX;
    const tz = dist > 1e-5 ? dz / dist : c.fwdZ;
    const side = i & 1 ? 1 : -1;
    const rear = (i & 2) !== 0;
    const random = this.dustRandom;
    const C = this.col;
    const pal = s.gravel > 0.006 ? PAL.DUST_GRAVEL : PAL.DUST_SOIL;
    const length = 1.25 * spacing * dist / travel;
    for (let k = 1; k <= end; k++) {
      const back = (end - k) / step;
      const x = c.x1 - dx * back, z = c.z1 - dz * back;
      // Nearby wisps share the same eddies, with a slightly different breeze on each pass.
      const u = x * 1.4 - this.time * 0.55, v = z * 1.4 - this.time * 0.25;
      const eddy = noise2(u, v, 71);
      const gust = noise2(u, v, 43);
      // Air caught in the wake initially follows the car. The tread and sliding contact
      // throw the fines sideways, then drag lets the breeze take over.
      const along = Math.min(c.speed, 9) * (0.09 + 0.04 * random());
      const out = side * (0.13 + 0.19 * random()) + 0.32 * gust - 0.12 * clamp(c.slipLat, -4, 4);
      const kick = 0.12 * clamp(c.slipLong, -5, 5);
      const vx = along * tx - out * c.fwdZ - kick * c.fwdX;
      const vz = along * tz + out * c.fwdX - kick * c.fwdZ;
      const lift = 0.22 + 0.18 * random() + 0.20 * eddy + 0.18 * slip;
      const alpha = (rear ? 0.16 : 0.09) * strength * (0.86 + 0.28 * random() + 0.28 * eddy);
      PAL.pick(pal, random(), 0.06, 1, C, 0);
      this.puffs.add(
        x, s.height + 0.05, z, vx, lift, vz,
        0.105 + 0.035 * random(), 0.35 + 0.15 * random() + 0.08 * (slip + eddy), 0.46,
        (0.5 + 0.77 * detail) * (0.85 + 0.3 * random()), alpha, C[0], C[1], C[2], 2.25, 0.35,
        tx * length, tz * length,
      );
    }
  }

  /** `count` x `mult` puffs (scaled by quality / distance / pool load and limited by the dust token bucket). */
  private spawnDust(x: number, y: number, z: number, vx: number, vy: number, vz: number, count: number, size: number, surf: string, mult = 0.5): void {
    const dust = dustAvailability(this.ground.probe(x, z));
    if (dust < 0.025) return;
    const sc = this.visScale(x, y, z, this.puffs.fill * 0.7);
    // Limit bursts from repeated impacts independently of the tyre trails.
    const n = Math.min(12, Math.floor(this.dustTokens), this.sround(Math.max(1, count) * mult * sc));
    if (!(n > 0)) return; // (also rejects NaN, which would poison the token bucket for good)
    this.dustTokens -= n;
    const C = this.col;
    const gy = this.world.heightAt(x, z);
    const pal = surf === 'gravel' ? PAL.DUST_GRAVEL : surf === 'grass' ? PAL.DUST_GRASS : PAL.DUST_SOIL;
    const r0 = clamp(size > 0.01 ? size : 0.05, 0.03, 0.12);
    for (let i = 0; i < n; i++) {
      PAL.pick(pal, this.rnd(), 0.08, 1, C, 0);
      const ok = this.puffs.add(
        x + (this.rnd() - 0.5) * 0.08, Math.max(y, gy + r0 * 0.6) + this.rnd() * 0.04, z + (this.rnd() - 0.5) * 0.08,
        vx + this.gauss() * 0.25, vy * 0.3 + 0.04 + this.rnd() * 0.12, vz + this.gauss() * 0.25,
        r0 * (0.8 + 0.4 * this.rnd()), r0 * (3.5 + 3 * this.rnd()), 0.5 + 0.6 * this.rnd(), 1.2 + 0.8 * this.rnd(),
        (0.14 + 0.08 * this.rnd()) * dust, C[0], C[1], C[2], 2.2, 0.35,
      );
      if (!ok) break;
    }
  }

  /**
   * Muddy puddle water thrown up at (x, y, z) with velocity (vx, vy, vz): a fan of drops around that direction, a
   * couple of translucent spray sheets and now and then a faint silty mist (all visual only). `count` = the
   * ground's splash strength (2..12 per wheel event, ~60 events per second per wheel).
   */
  private spawnWater(x: number, y: number, z: number, vx: number, vy: number, vz: number, count: number, size: number): void {
    const sc = this.visScale(x, y, z, this.sprites.fill);
    const cnt = Math.max(1, count);
    let n = Math.min(14, Math.floor(this.dropTokens), this.sround(cnt * 1.1 * sc));
    if (!(n > 0)) n = 0;
    this.dropTokens -= n;
    const C = this.col;
    const gy = this.world.heightAt(x, z);
    const y0 = Math.max(y, Math.max(gy, this.world.waterLevel) + 0.005);
    const rm = clamp(size > 0 ? size * 1.6 : 0.003, 0.002, 0.006);
    for (let i = 0; i < n; i++) {
      // a directional fan around the throw direction (bow wave to the side, tail behind), not a radial burst
      this.jitter(vx, vy, vz, 0.13, 0.6, 1.1, 0.3);
      const u = this.rnd();
      const r = Math.max(0.0012, rm * (0.3 + 0.7 * u * u));
      PAL.pick(PAL.WATER_MUD, this.rnd(), 0.12, DROP_DARK, C, 0);
      const ok = this.sprites.add(
        x + (this.rnd() - 0.5) * 0.04, y0, z + (this.rnd() - 0.5) * 0.04, this.vx, this.vy, this.vz,
        r, sphereKq(r, 1000, 0.47), 2, 0.5, C[0], C[1], C[2], SpriteType.Water, 0, K_DIRT,
      );
      if (!ok) break;
    }
    // spray sheets: the bow wave a tyre throws up, a translucent arc of muddy water (visual only)
    const hs = Math.sqrt(vx * vx + vz * vz);
    const nSheet = n > 0 ? Math.min(3, this.sround((0.25 + 0.12 * cnt) * clamp(hs / 3.5, 0.25, 1.4) * sc)) : 0;
    for (let i = 0; i < nSheet; i++) {
      this.fling(vx, vy, vz, 0.08, 0.1, 0.8, 1.05, 0.8, 1.0, 0.4);
      PAL.pick(PAL.WATER_MUD, this.rnd(), 0.08, 1, C, 0);
      const ok = this.sprites.add(
        x + (this.rnd() - 0.5) * 0.04, y0, z + (this.rnd() - 0.5) * 0.04, this.vx, this.vy, this.vz,
        0.008 + 0.007 * this.rnd(), 0.3 + 0.25 * this.rnd(), 0.5, 0.48 + 0.1 * this.rnd(),
        C[0], C[1], C[2], SpriteType.Sheet, 0, K_DIRT, 0.012 + 0.016 * this.rnd(),
      );
      if (!ok) break;
    }
    // a faint silty mist, now and then (nothing lights it at night: rarer, fainter and shorter-lived then)
    const nf = 1 - 0.7 * this.night;
    this.mistAcc += n > 0 ? cnt * 0.035 * sc * nf : 0;
    if (this.mistAcc >= 1) {
      this.mistAcc -= 1;
      if (this.mistAcc > 1) this.mistAcc = 1;
      PAL.pick(PAL.MIST_MUD, this.rnd(), 0.05, 1, C, 0);
      this.puffs.add(
        x + (this.rnd() - 0.5) * 0.06, y0 + 0.03, z + (this.rnd() - 0.5) * 0.06,
        vx * 0.3 + this.gauss() * 0.15, 0.15 + this.rnd() * 0.2, vz * 0.3 + this.gauss() * 0.15,
        0.03, 0.07 + 0.06 * this.rnd(), 0.3, (0.4 + 0.3 * this.rnd()) * (1 - 0.4 * this.night), 0.06 * nf,
        C[0], C[1], C[2], 3, 0.15,
      );
    }
  }

  // ---- tread flick (visual only) -----------------------------------------------------------------------------

  /**
   * Every tyre rolling on loose ground throws some of it. The lugs lift soil out of the contact patch and fling it
   * off the tread: it leaves 10..35 deg behind the patch with part of the tread's surface speed (tangential), so
   * even a gripping tyre throws a low rooster tail (backwards relative to the car) and wheelspin a big one. A
   * braking / skidding tyre ploughs a low spray ahead of itself, a sliding one shoves it out sideways. Rates scale
   * with tread speed, motor torque on that axle, slip and the loose material under the tyre (packed bare dirt only
   * gives a few crumbs; lawn none). In standing water the tread lifts muddy water instead.
   * Visual only: the material the ground model digs out still arrives (with its volume) through spawn().
   */
  private treadFlick(dt: number): void {
    const V = this.vehicle;
    if (!V || V.airborne || V.wheels.length < 4) return;
    const q = V.quaternion;
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    // on its side / roof: nothing to flick
    if (!(1 - 2 * (qx * qx + qz * qz) > 0.4)) return;
    // chassis right (+X) and forward (-Z) in world space, flattened onto the ground
    let rX = 1 - 2 * (qy * qy + qz * qz);
    let rZ = 2 * (qx * qz - qw * qy);
    let fX = -2 * (qx * qz + qw * qy);
    let fZ = -(1 - 2 * (qx * qx + qy * qy));
    let l = Math.sqrt(rX * rX + rZ * rZ) || 1;
    rX /= l;
    rZ /= l;
    l = Math.sqrt(fX * fX + fZ * fZ) || 1;
    fX /= l;
    fZ /= l;
    const A = this.flickAcc;
    const wf = this.wf;
    const load = saturate(V.motorLoad);
    const P = V.position, Vv = V.velocity, Wv = V.angularVelocity;
    for (let i = 0; i < 4; i++) {
      const w = V.wheels[i];
      const o = i * 3;
      if (!w.contact) {
        A[o] = A[o + 1] = A[o + 2] = 0;
        continue;
      }
      const s = w.surface;
      const cp = w.contactPoint;
      // wheel heading (chassis forward turned by the steer angle, + = right) and its ground lateral axis
      const cs = Math.cos(w.steer), sn = Math.sin(w.steer);
      const hx = fX * cs + rX * sn, hz = fZ * cs + rZ * sn;
      const lx = -hz, lz = hx;
      // contact patch velocity of the rigid body: v + omega x (cp - pos)
      const ox = cp.x - P.x, oy = cp.y - P.y, oz = cp.z - P.z;
      const pvx = Vv.x + Wv.y * oz - Wv.z * oy;
      const pvz = Vv.z + Wv.x * oy - Wv.y * ox;
      const vLong = pvx * hx + pvz * hz;
      const vLat = pvx * lx + pvz * lz;
      const cx = w.center.x - cp.x, cy = w.center.y - cp.y, cz = w.center.z - cp.z;
      const R = clamp(Math.sqrt(cx * cx + cy * cy + cz * cz), 0.04, 0.1);
      const ts = w.omega * R;
      const tsA = Math.abs(ts), vA = Math.abs(vLong);
      const same = ts * vLong >= 0;
      const excess = same ? Math.max(0, tsA - vA) : tsA;
      const deficit = same ? Math.max(0, vA - tsA) : vA;
      // drive torque on this wheel (rear-biased 4WD: the front axle gets about a third of the rear's)
      const torque = load * (i < 2 ? 0.33 : 1) * (V.braking ? 0.2 : 1);
      // weights of the three throw modes: lug flick, plough, side push
      const lug = Math.min(12, tsA * (0.08 + 0.92 * torque) + 2.5 * excess);
      const plough = Math.min(8, deficit * (V.braking ? 1 : 0.4) * (i < 2 ? 1 : 0.6));
      const side = Math.min(6, Math.max(0, Math.abs(vLat) - 0.35) * 1.2);
      const tot = lug + plough + side;
      if (!(tot > 0.1)) continue;
      wf[0] = hx; wf[1] = hz; wf[2] = lx; wf[3] = lz;
      wf[4] = vLong; wf[5] = vLat; wf[6] = ts; wf[7] = R;
      wf[8] = cp.x; wf[9] = cp.y; wf[10] = cp.z;
      wf[11] = lug; wf[12] = plough; wf[13] = side;
      // outward side of this wheel (0 FL, 1 FR, 2 RL, 3 RR) and front flag: a front tyre's roost goes out past the
      // chassis side instead of straight into it
      wf[14] = i & 1 ? 1 : -1;
      wf[15] = i < 2 ? 1 : 0;
      const sc = this.visScale(cp.x, cp.y, cp.z, this.sprites.fill);
      const wet = saturate(s.wetness);
      if (s.water > 0.003) {
        const k = tot * smoothstep(0.003, 0.02, s.water) * sc * dt;
        A[o] += k * 25; // drops
        A[o + 1] += k * 1.5; // spray sheets
        A[o + 2] = 0;
        this.flickWater(o, wet);
        continue;
      }
      const bare = 1 - smoothstep(0.25, 0.7, s.grass);
      const grav = smoothstep(0.004, 0.02, s.gravel);
      const soil = bare * (1 - grav) * (0.12 + 0.88 * smoothstep(0.0003, 0.0035, s.loose));
      if (!(soil + grav > 0.02)) continue;
      const mud = wet > 0.55;
      // (per second and unit throw weight: a full-throttle launch on the dirt patch, weight ~4-5 on each rear tyre,
      // throws a few hundred specks, ~60 grain parcels and ~20 crumbs per second per rear tyre)
      A[o] += tot * (soil * 55 + grav * 20) * sc * dt;
      A[o + 1] += tot * (soil * (mud ? 3 : 13) + grav * 2) * sc * dt;
      A[o + 2] += tot * (soil * (mud ? 9 : 7) + grav * 2.5) * this.visScale(cp.x, cp.y, cp.z, this.clods.pressure) * dt;
      this.flickSoil(o, soil, grav, s.loose, wet);
    }
  }

  /** Whole particles due from accumulator j (at most `cap`; the remainder, kept in [0, 1), carries over). */
  private take(j: number, cap: number): number {
    const A = this.flickAcc;
    const a = A[j];
    if (!(a >= 1)) {
      if (!(a >= 0)) A[j] = 0; // (NaN-proof)
      return 0;
    }
    const n = Math.floor(a);
    A[j] = a - n;
    return Math.min(n, cap);
  }

  /**
   * Launch velocity (-> vx, vy, vz) and emission point (-> ex, ey, ez) of one flicked particle from the wheel in
   * `wf`, picking the throw mode by its weight. `speedF`: fraction of the tread speed it leaves with (+ 0..0.4),
   * `late`: spread of the release angle (lumps cling to the tread longer than fines).
   */
  private flickVel(speedF: number, late: number): void {
    const wf = this.wf;
    const hx = wf[0], hz = wf[1], lx = wf[2], lz = wf[3];
    const vLong = wf[4], vLat = wf[5], ts = wf[6], R = wf[7];
    const u = this.rnd() * (wf[11] + wf[12] + wf[13]);
    let vF: number, vL: number, vU: number, oF: number, oL: number, oU: number;
    if (u < wf[11]) {
      // lug flick: tangential release `th` behind the patch (ahead of it when the tread runs backwards)
      const th = 0.18 + late * this.rnd();
      const vt = ts * (speedF + 0.4 * this.rnd());
      const c = Math.cos(th), s = Math.sin(th);
      const avt = Math.abs(vt);
      vF = vLong - vt * c;
      vU = avt * s * (0.9 + 0.5 * this.rnd()) + 0.15;
      vL = vLat * 0.8 + this.gauss() * (0.1 * avt + 0.08) + wf[14] * wf[15] * avt * (0.15 + 0.25 * this.rnd());
      oF = (ts >= 0 ? -1 : 1) * R * s * 0.9;
      oU = R * (1 - c) + 0.004;
      oL = (this.rnd() - 0.5) * 0.04;
    } else if (u < wf[11] + wf[12]) {
      // plough: pushed ahead of a braking / skidding tyre, slower than the car, low
      const sp = Math.min(Math.abs(vLong), 6);
      vF = vLong * (0.45 + 0.45 * this.rnd());
      vU = 0.15 + (0.1 + 0.12 * this.rnd()) * sp;
      vL = vLat * 0.6 + this.gauss() * (0.18 * sp + 0.1);
      oF = (vLong >= 0 ? 1 : -1) * R * 0.7;
      oU = 0.006;
      oL = (this.rnd() - 0.5) * 0.04;
    } else {
      // side push: the sidewall of a sliding tyre shoves the loose stuff out ahead of the slide
      vF = vLong * (0.55 + 0.35 * this.rnd());
      vL = vLat * (0.45 + 0.5 * this.rnd());
      vU = 0.15 + Math.abs(vLat) * (0.2 + 0.35 * this.rnd());
      oF = (this.rnd() - 0.5) * R;
      oU = 0.005;
      oL = vLat >= 0 ? 0.025 : -0.025;
    }
    this.vx = hx * vF + lx * vL;
    this.vy = vU;
    this.vz = hz * vF + lz * vL;
    this.ex = wf[8] + hx * oF + lx * oL;
    this.ey = wf[9] + oU;
    this.ez = wf[10] + hz * oF + lz * oL;
  }

  /** Soil specks, grain parcels, crumbs (or grit / pebbles on gravel) off one tyre. */
  private flickSoil(o: number, soil: number, grav: number, loose: number, wet: number): void {
    const C = this.col;
    const mud = wet > 0.55;
    const dark = 1 - 0.5 * wet;
    const pal = loose > 0.008 || mud ? PAL.SOIL_DARK : PAL.SOIL;
    const pg = grav / (soil + grav + 1e-6);
    const nS = this.take(o, 10);
    for (let k = 0; k < nS; k++) {
      const grit = this.rnd() < pg;
      this.flickVel(0.55, 0.4);
      const r = grit ? 0.001 + 0.0012 * this.rnd() : 0.0008 + 0.0012 * this.rnd();
      // (the lugs dig into the moister soil under the sun-dried crust: fresh crumbs are darker than the surface)
      if (grit) PAL.pick(PAL.GRAVEL, this.rnd(), 0.1, 1 - 0.35 * wet, C, 0);
      else PAL.pick(PAL.SOIL_DARK, this.rnd(), 0.15, dark * 0.9, C, 0);
      if (!this.sprites.add(this.ex, this.ey, this.ez, this.vx, this.vy, this.vz, r, sphereKq(r, grit ? 2000 : 1300), 2, 1, C[0], C[1], C[2], SpriteType.Soil, 0, K_DIRT)) break;
    }
    const nP = this.take(o + 1, 4);
    for (let k = 0; k < nP; k++) {
      const grit = this.rnd() < pg;
      this.flickVel(0.5, 0.35);
      if (grit) PAL.pick(this.rnd() < 0.5 ? PAL.GRAVEL : PAL.DUST_GRAVEL, this.rnd(), 0.08, 0.9 - 0.35 * wet, C, 0);
      else {
        PAL.pick(pal, this.rnd(), 0.12, dark * (mud ? 0.85 : 0.95), C, 0);
        if (!mud) {
          // dry fines look a little lighter than the crumbs (more scattering)
          const f = 0.1 + 0.15 * this.rnd();
          PAL.pick(PAL.DUST_SOIL, this.rnd(), 0.05, dark, C, 3);
          C[0] += (C[3] - C[0]) * f;
          C[1] += (C[4] - C[1]) * f;
          C[2] += (C[5] - C[2]) * f;
        }
      }
      const ok = this.sprites.add(
        this.ex, this.ey, this.ez, this.vx, this.vy, this.vz,
        0.006 + 0.008 * this.rnd(), 0.15 + 0.2 * this.rnd(), 0.45 + 0.4 * this.rnd(), (grit ? 0.45 : 0.7) * (0.85 + 0.3 * this.rnd()),
        C[0], C[1], C[2], SpriteType.Grains, 0, grit ? K_GRAVEL : K_DIRT, mud ? 0.006 + 0.01 * this.rnd() : 0.025 + 0.035 * this.rnd(),
      );
      if (!ok) break;
    }
    const nC = this.take(o + 2, 2);
    for (let k = 0; k < nC; k++) {
      this.flickVel(0.45, 0.55);
      if (this.rnd() < pg) {
        const r = 0.0018 + 0.0014 * this.rnd();
        const idx = this.stones.add(this.ex, this.ey, this.ez, this.vx, this.vy, this.vz, r, 0.8 + 0.4 * this.rnd(), 0.65 + 0.35 * this.rnd(), 0.8 + 0.4 * this.rnd(),
          sphereKq(r, 2600, 0.5), 0.45, 0.45, 0.55, 6, 0, K_GRAVEL);
        if (idx < 0) break;
        PAL.pick(PAL.GRAVEL, this.rnd(), 0.12, 1 - 0.35 * wet, C, 0);
        this.setColor(this.stones, idx, C);
      } else {
        const r = (0.0014 + 0.0018 * this.rnd()) * (mud ? 1.3 : 1);
        const idx = this.clods.add(this.ex, this.ey, this.ez, this.vx, this.vy, this.vz, r, 0.75 + 0.5 * this.rnd(), 0.6 + 0.5 * this.rnd(), 0.75 + 0.5 * this.rnd(),
          sphereKq(r, mud ? 1800 : 1400), mud ? 0.03 : 0.3, mud ? 1.3 : 0.75, mud ? 0 : 0.15, 6, 0, K_DIRT);
        if (idx < 0) break;
        PAL.pick(pal, this.rnd(), 0.14, dark, C, 0);
        this.setColor(this.clods, idx, C);
      }
    }
  }

  /** Muddy water lifted by the tread in the puddle: a rooster tail of drops and a thin spray sheet now and then. */
  private flickWater(o: number, wet: number): void {
    const C = this.col;
    const nD = Math.min(this.take(o, 8), Math.floor(this.dropTokens));
    if (nD > 0) this.dropTokens -= nD;
    const dark = 1 - 0.15 * wet;
    for (let k = 0; k < nD; k++) {
      this.flickVel(0.6, 0.45);
      const u = this.rnd();
      const r = 0.0012 + 0.0028 * u * u;
      PAL.pick(PAL.WATER_MUD, this.rnd(), 0.12, DROP_DARK * dark, C, 0);
      if (!this.sprites.add(this.ex, this.ey, this.ez, this.vx, this.vy, this.vz, r, sphereKq(r, 1000, 0.47), 2, 0.5, C[0], C[1], C[2], SpriteType.Water, 0, K_DIRT)) break;
    }
    const nS = this.take(o + 1, 1);
    for (let k = 0; k < nS; k++) {
      this.flickVel(0.55, 0.3);
      PAL.pick(PAL.WATER_MUD, this.rnd(), 0.08, dark, C, 0);
      if (!this.sprites.add(this.ex, this.ey, this.ez, this.vx, this.vy, this.vz, 0.007 + 0.006 * this.rnd(), 0.3 + 0.25 * this.rnd(), 0.45, 0.46 + 0.1 * this.rnd(),
        C[0], C[1], C[2], SpriteType.Sheet, 0, K_DIRT, 0.012 + 0.016 * this.rnd())) break;
    }
  }

  /** A dry clod burst on landing: a puff of crumbs and a little dust. */
  private crumble(x: number, y: number, z: number, sp: number): void {
    const C = this.col;
    const k = this.surfaceAt(x, z);
    const wet = saturate(this.ground.wetness[k]);
    const n = this.sround((2 + 2 * Math.min(sp, 4)) * this.qScale);
    for (let i = 0; i < n; i++) {
      const a = this.rnd() * Math.PI * 2;
      const v = (0.25 + 0.35 * this.rnd()) * sp;
      PAL.pick(PAL.SOIL, this.rnd(), 0.15, 1 - 0.5 * wet, C, 0);
      this.sprites.add(x, y, z, Math.cos(a) * v, 0.3 * sp * this.rnd() + 0.2, Math.sin(a) * v,
        0.0006 + 0.0012 * this.rnd(), 0.4, 2, 1, C[0], C[1], C[2], SpriteType.Soil, 0, K_DIRT);
    }
    // the fines of the lump burst out low along the ground
    const np = sp > 1.2 ? this.sround((1 + 0.4 * Math.min(sp, 4)) * this.qScale) : 0;
    for (let i = 0; i < np; i++) {
      const a = this.rnd() * Math.PI * 2;
      const v = (0.15 + 0.25 * this.rnd()) * sp;
      PAL.pick(PAL.SOIL, this.rnd(), 0.12, 1.05 - 0.5 * wet, C, 0);
      this.sprites.add(x, y + 0.004, z, Math.cos(a) * v, 0.15 * sp * this.rnd() + 0.15, Math.sin(a) * v,
        0.005 + 0.004 * this.rnd(), 0.6, 0.3 + 0.15 * this.rnd(), 0.5, C[0], C[1], C[2], SpriteType.Grains, 0, K_DIRT, 0.08 + 0.06 * this.rnd());
    }
    const dust = dustAvailability(this.ground.probe(x, z));
    if (dust > 0.025 && this.rnd() < 0.35 * Math.min(1, sp / 3)) {
      PAL.pick(PAL.DUST_SOIL, this.rnd(), 0.08, 1, C, 0);
      this.puffs.add(x, y + 0.02, z, (this.rnd() - 0.5) * 0.3, 0.08, (this.rnd() - 0.5) * 0.3,
        0.02, 0.07 + 0.06 * this.rnd(), 0.3, 0.8 + 0.6 * this.rnd(), 0.12 * dust, C[0], C[1], C[2], 3, 0.35);
    }
  }

  private setColor(pool: MeshPool, i: number, c: Float32Array): void {
    const a = pool.colorArray();
    a[i * 3] = c[0];
    a[i * 3 + 1] = c[1];
    a[i * 3 + 2] = c[2];
  }

  // ---- collisions with the garden ----------------------------------------------------------------------------

  private cooled(key: string, gap: number): boolean {
    const last = this.impactCool.get(key) ?? -1e9;
    if (this.time - last < gap) return false;
    this.impactCool.set(key, this.time);
    return true;
  }

  private onImpact(ev: ImpactEvent): void {
    if (this.impactBudget <= 0) return;
    if (!Number.isFinite(ev.speed + ev.x + ev.y + ev.z + ev.nx + ev.ny + ev.nz)) return;
    const s = saturate((ev.speed - 0.4) / 4);
    if (!(s > 0.02)) return;
    if (!this.cooled(ev.target + (ev.targetId ?? ''), 0.06)) return;
    this.impactBudget--;
    const C = this.col;
    const w = this.world;
    const gy = w.heightAt(ev.x, ev.z);
    switch (ev.target) {
      case 'tree': {
        const o = ev.targetId ? OBSTACLE_BY_ID.get(ev.targetId) : undefined;
        const pal = o?.id === 'birch' ? PAL.BARK_BIRCH : o?.id === 'spruce' ? PAL.BARK_SPRUCE : PAL.BARK;
        const nChips = this.sround(2 + 8 * s);
        for (let i = 0; i < nChips; i++) {
          this.vx = ev.nx * (0.6 + 2 * s) + this.gauss() * 0.7;
          this.vy = 0.6 + 1.6 * s * this.rnd();
          this.vz = ev.nz * (0.6 + 2 * s) + this.gauss() * 0.7;
          const r = 0.002 + 0.004 * this.rnd();
          const idx = this.clods.add(ev.x, Math.max(ev.y, gy + 0.03), ev.z, this.vx, this.vy, this.vz, r, 1.4, 0.35, 1.0,
            sphereKq(r, 600, 1.1), 0.25, 0.6, 0, 6, 0, K_DIRT);
          if (idx < 0) break;
          PAL.pick(pal, this.rnd(), 0.1, 1, C, 0);
          this.setColor(this.clods, idx, C);
        }
        if (o) {
          // a shaken tree drops a few leaves from its canopy
          const nLeaves = this.sround(3 + 14 * s);
          const crad = o.canopyRadius ?? 1.5;
          const cr = crad * 0.85;
          // from the underside of the crown, where the shaken leaves fall out
          const cy = w.heightAt(o.x, o.z) + Math.max(o.height * 0.4, o.height * 0.75 - crad * 0.55);
          const needles = o.id === 'spruce';
          for (let i = 0; i < nLeaves; i++) {
            const a = this.rnd() * Math.PI * 2;
            const d = Math.sqrt(this.rnd()) * cr;
            this.leaf(o.x + Math.cos(a) * d, cy + this.rnd() * crad * 0.3, o.z + Math.sin(a) * d, 0, -0.3, 0,
              needles ? PAL.BARK_SPRUCE : PAL.LEAF_TREE, needles ? 0.5 : 0.8, needles ? 0.12 : 0);
          }
        }
        this.spawnDust(ev.x, gy + 0.03, ev.z, ev.nx * 0.3, 0.1, ev.nz * 0.3, 2 + 3 * s, 0.04, 'dirt');
        break;
      }
      case 'bush': {
        const n = this.sround(4 + 14 * s);
        for (let i = 0; i < n; i++) this.leaf(ev.x + this.gauss() * 0.08, Math.max(ev.y, gy + 0.05) + this.rnd() * 0.25, ev.z + this.gauss() * 0.08, ev.nx * s * 1.5, 0.6 + this.rnd(), ev.nz * s * 1.5, PAL.LEAF_BUSH, 1);
        break;
      }
      case 'fence':
      case 'shed': {
        if (s > 0.3) {
          const n = this.sround(1 + 5 * s);
          for (let i = 0; i < n; i++) {
            const r = 0.0015 + 0.003 * this.rnd();
            const idx = this.clods.add(ev.x, Math.max(ev.y, gy + 0.04), ev.z,
              ev.nx * (0.5 + 1.5 * s) + this.gauss() * 0.5, 0.5 + 1.2 * s * this.rnd(), ev.nz * (0.5 + 1.5 * s) + this.gauss() * 0.5,
              r, 2.2, 0.3, 0.45, sphereKq(r, 500, 1.1), 0.3, 0.6, 0, 6, 0, K_DIRT);
            if (idx < 0) break;
            PAL.pick(PAL.WOOD, this.rnd(), 0.1, 1, C, 0);
            this.setColor(this.clods, idx, C);
          }
        }
        this.spawnDust(ev.x, gy + 0.03, ev.z, ev.nx * 0.4, 0.1, ev.nz * 0.4, 2 + 4 * s, 0.04, 'dirt');
        break;
      }
      case 'rock': {
        const n = s > 0.25 ? this.sround(1 + 5 * s) : 0;
        for (let i = 0; i < n; i++) {
          const r = 0.0015 + 0.003 * this.rnd();
          const idx = this.stones.add(ev.x, Math.max(ev.y, gy + 0.03), ev.z,
            ev.nx * (0.8 + 2 * s) + this.gauss() * 0.6, 0.6 + 1.5 * s * this.rnd(), ev.nz * (0.8 + 2 * s) + this.gauss() * 0.6,
            r, 1.2, 0.6, 1, sphereKq(r, 2600, 0.6), 0.45, 0.45, 0.4, 6, 0, K_GRAVEL);
          if (idx < 0) break;
          PAL.pick(PAL.ROCK, this.rnd(), 0.1, 1, C, 0);
          this.setColor(this.stones, idx, C);
        }
        this.spawnDust(ev.x, gy + 0.03, ev.z, ev.nx * 0.3, 0.1, ev.nz * 0.3, 1 + 3 * s, 0.04, 'gravel');
        break;
      }
      case 'lamp':
        if (s > 0.3) this.spawnDust(ev.x, gy + 0.03, ev.z, ev.nx * 0.3, 0.05, ev.nz * 0.3, 2, 0.04, 'dirt');
        break;
      case 'ground':
      case 'chassis': {
        // hard landing / belly scrape: a ring of dust, crumbs, and a splash if it is wet
        const k = w.cell(ev.x, ev.z);
        const g = this.ground;
        const wet = saturate(g.wetness[k]);
        const inWater = w.inWater(ev.x, w.waterLevel - 0.001, ev.z) && w.heightAt(ev.x, ev.z) < w.waterLevel - 0.004;
        const big = ev.target === 'ground' ? 1 : 0.4;
        if (inWater) {
          for (let i = 0; i < 6; i++) {
            const a = this.rnd() * Math.PI * 2;
            const sp = (1 + 2.5 * s) * big;
            this.spawnWater(ev.x, w.waterLevel, ev.z, Math.cos(a) * sp, 1 + 2.5 * s, Math.sin(a) * sp, 4 + 6 * s, 0.0015);
          }
          break;
        }
        const surf = g.gravel[k] > 0.01 ? 'gravel' : g.grass[k] > 0.5 ? 'grass' : 'dirt';
        const dust = dustAvailability(g.probe(ev.x, ev.z));
        if (dust > 0.025) {
          // a ring of dust pushed out from under the chassis
          const n = Math.min(14, this.sround((4 + 10 * s) * big));
          const pal = surf === 'gravel' ? PAL.DUST_GRAVEL : surf === 'grass' ? PAL.DUST_GRASS : PAL.DUST_SOIL;
          for (let i = 0; i < n; i++) {
            const a = (i / Math.max(1, n)) * Math.PI * 2 + this.rnd() * 0.5;
            const sp = (0.8 + 2.2 * s) * (0.7 + 0.5 * this.rnd());
            PAL.pick(pal, this.rnd(), 0.08, 1, C, 0);
            this.puffs.add(
              ev.x + Math.cos(a) * 0.15, gy + 0.05, ev.z + Math.sin(a) * 0.15, Math.cos(a) * sp, 0.12 + 0.2 * this.rnd(), Math.sin(a) * sp,
              0.06 + 0.04 * this.rnd(), 0.3 + 0.25 * s + 0.15 * this.rnd(), 0.5 + 0.4 * this.rnd(), 1 + this.rnd(),
              (0.17 + 0.12 * s) * dust, C[0], C[1], C[2], 2.6, 0.35,
            );
          }
        }
        if (surf !== 'grass') {
          const n = this.sround((6 + 22 * s) * big * this.qScale);
          for (let i = 0; i < n; i++) {
            const a = this.rnd() * Math.PI * 2;
            const sp = (0.4 + 1.8 * s) * (0.5 + this.rnd());
            PAL.pick(surf === 'gravel' ? PAL.GRAVEL : PAL.SOIL, this.rnd(), 0.12, 1 - 0.4 * wet, C, 0);
            this.sprites.add(ev.x, gy + 0.01, ev.z, Math.cos(a) * sp, 0.6 + 1.6 * s * this.rnd(), Math.sin(a) * sp,
              0.0007 + 0.001 * this.rnd(), 0.3, 3, 1, C[0], C[1], C[2], SpriteType.Soil, 0, K_DIRT);
          }
        }
        break;
      }
    }
  }

  private onBush(id: string, intensity: number, x: number, z: number, vx: number, vz: number): void {
    if (!Number.isFinite(intensity + x + z + vx + vz)) return;
    // events arrive every physics tick while the car pushes through; accumulate a leaf rate
    this.leafAcc += saturate(intensity) * 28 * (1 / 120) * this.qScale;
    if (this.leafAcc < 1) return;
    const n = Math.min(4, Math.floor(this.leafAcc));
    this.leafAcc -= n;
    const o = OBSTACLE_BY_ID.get(id);
    const h = o ? o.height : 1;
    // leaves break off where the car pushes into the foliage (the near surface of the bush)
    let cx = x, cz = z, ox = 0, oz = 0;
    if (o) {
      ox = x - o.x;
      oz = z - o.z;
      const l = Math.hypot(ox, oz) || 1;
      ox /= l;
      oz /= l;
      const r = Math.min(l, (o.canopyRadius ?? o.radius) * 0.95);
      cx = o.x + ox * r;
      cz = o.z + oz * r;
    }
    const gy = this.world.heightAt(cx, cz);
    for (let i = 0; i < n; i++) {
      const out = 0.3 + 0.6 * this.rnd();
      this.leaf(
        cx + this.gauss() * 0.08, gy + 0.08 + this.rnd() * h * 0.5, cz + this.gauss() * 0.08,
        vx * 0.35 + ox * out + this.gauss() * 0.3, 0.5 + this.rnd() * 1.1, vz * 0.35 + oz * out + this.gauss() * 0.3, PAL.LEAF_BUSH, 1,
      );
    }
    if (this.rnd() < 0.15 * intensity) {
      const r = 0.0015 + 0.002 * this.rnd();
      const idx = this.clods.add(x, gy + 0.1 + this.rnd() * 0.3, z, vx * 0.3, 0.5, vz * 0.3, r, 3, 0.25, 0.25, sphereKq(r, 500, 1.2), 0.2, 0.7, 0, 6, 0, K_DIRT);
      if (idx >= 0) {
        PAL.pick(PAL.BARK, this.rnd(), 0.1, 0.8, this.col, 0);
        this.setColor(this.clods, idx, this.col);
      }
    }
  }

  private leaf(x: number, y: number, z: number, vx: number, vy: number, vz: number, pal: PAL.Palette, scale: number, aspect = 0): void {
    const L = (0.022 + 0.022 * this.rnd()) * scale;
    const idx = this.cards.add(x, y, z, vx, vy, vz, L, aspect > 0 ? aspect : 0.55 + 0.2 * this.rnd(), 1, 1, 5 + 4 * this.rnd(), 0, 2, 0, 16, 0, K_GRASS);
    if (idx < 0) return;
    PAL.pick(pal, this.rnd(), 0.15, 1, this.col, 0);
    this.setColor(this.cards, idx, this.col);
  }
}

const _v2 = new THREE.Vector2();
