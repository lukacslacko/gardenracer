// Procedural WebAudio for Garden Racer: motor/drivetrain/tyre synth for the car (spatialised with an HRTF panner
// at the car relative to the camera, air absorption and Doppler), suspension clunks, impacts per obstacle kind,
// bush rustle, splash/squelch, lap-timing beeps and a garden ambience bed (wind, birds by day, crickets + owl at
// night). All sounds are synthesised at runtime (native nodes + a sample bank rendered once in JS).
//
// Lifecycle: nothing is created until unlock() is called from a user gesture (keydown / pointerdown), so headless
// tests and muted sessions cost nothing and never trigger autoplay warnings. update() is allocation-free.
import type * as THREE from 'three';
import { bus } from '../core/events';
import type { ImpactEvent, LapEvent, VehicleState } from '../core/types';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import { Ambience } from './Ambience';
import { CarSound, makeCarParams, type CarParams } from './CarSound';
import { buildSampleBank, type SampleBank } from './samples';

const sat = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const sstep = (a: number, b: number, x: number) => {
  const t = sat((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const SPEED_OF_SOUND = 343;

export interface AudioLevels {
  /** mixer levels (linear) — tweakable at runtime */
  master: number;
  car: number;
  impacts: number;
  ambience: number;
  ui: number;
}

export class AudioEngine {
  muted = false;
  readonly levels: AudioLevels = { master: 0.85, car: 1.9, impacts: 1, ambience: 1, ui: 0.35 };

  private ctx: AudioContext | null = null;
  private bank: SampleBank | null = null;
  private car: CarSound | null = null;
  private amb: Ambience | null = null;
  private master: GainNode | null = null;
  private muteGain: GainNode | null = null;
  private carPanner: PannerNode | null = null;
  private carAir: BiquadFilterNode | null = null;
  private carOut: GainNode | null = null;
  private impactBus: GainNode | null = null;
  private ambBus: GainNode | null = null;
  private uiBus: GainNode | null = null;
  /** impact sounds currently ringing (caps the node count when something rattles along the fence) */
  private liveImpacts = 0;
  private failed = false;
  private hidden = false;

  private readonly p: CarParams = makeCarParams();
  private night = 0;
  private bush = 0;
  private now = 0;
  private lastGroundImpact = -10;
  private readonly prevComp = new Float32Array(4);
  private readonly wheelCool = new Float32Array(4);
  private prevAir = false;
  private prevVy = 0;
  private prevWater = 0;
  private prevThrSign = 0;
  private clackCool = 0;
  private squelchAcc = 0;
  private splashAcc = 0;
  private rough = 0;
  private dop = 1;
  private camPX = 0;
  private camPY = 0;
  private camPZ = 0;
  private camVX = 0;
  private camVY = 0;
  private camVZ = 0;
  private hasCam = false;
  private seed = 0x51f15e;
  private readonly targetCool = new Map<string, number>();
  /** re-read suspension state without triggering clunks (first frame, respawn) */
  private resync = true;
  /** AI opponents' cars: a synth each (equal-power panner: cheaper than the player's HRTF) */
  private readonly opp: Array<{ snd: CarSound; air: BiquadFilterNode; pan: PannerNode; out: GainNode; p: CarParams; prevComp: Float32Array; rough: number; dop: number; resync: boolean }> = [];

  constructor() {
    bus.on('impact', (e) => this.onImpact(e));
    bus.on('bushContact', (e) => {
      this.bush = Math.max(this.bush, sat(e.intensity));
    });
    bus.on('nightChanged', (e) => {
      this.night = e.night;
    });
    bus.on('lap', (e) => this.onLap(e));
    bus.on('carReset', () => {
      this.resync = true;
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        this.hidden = document.visibilityState === 'hidden';
        this.syncRunning();
      });
    }
  }

  /** Must be called from a user gesture (keydown / pointerdown) to start the AudioContext. */
  unlock(): void {
    if (this.failed || this.muted) return;
    if (!this.ctx) {
      try {
        const AC: typeof AudioContext | undefined =
          window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AC) {
          this.failed = true;
          return;
        }
        this.ctx = new AC({ latencyHint: 'interactive' });
        this.buildGraph(this.ctx);
      } catch {
        this.failed = true;
        this.ctx = null;
        return;
      }
    }
    this.syncRunning();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    const ctx = this.ctx;
    if (ctx && this.muteGain) {
      this.muteGain.gain.cancelScheduledValues(ctx.currentTime);
      this.muteGain.gain.setTargetAtTime(m ? 0 : 1, ctx.currentTime, 0.04);
    }
    this.syncRunning();
  }

  /** true once the context runs and the synth is built */
  get running(): boolean {
    return !!this.ctx && this.ctx.state === 'running' && !!this.car;
  }

  /** The AudioContext (null until unlock()). */
  get context(): AudioContext | null {
    return this.ctx;
  }

  update(dt: number, state: VehicleState, listener: THREE.Camera, paused: boolean): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.car || !(dt > 0)) {
      this.resync = true;
      return;
    }
    // a broken physics state must never reach AudioParam setters (they throw on non-finite values)
    const p = state.position;
    const v = state.velocity;
    if (!Number.isFinite(p.x + p.y + p.z + v.x + v.y + v.z + state.motorRpm + state.motorLoad + state.forwardSpeed)) {
      this.car.setLevel(0, ctx.currentTime, 0.05);
      this.resync = true;
      return;
    }
    const t = ctx.currentTime;
    this.now = t;
    listener.updateMatrixWorld();
    this.applyLevels(t);
    this.updateListener(t, dt, listener);
    this.updateCar(t, dt, state, paused);
    this.amb?.update(this.night, 1);
  }

  // ---- graph ----------------------------------------------------------------------------------------------------

  private buildGraph(ctx: AudioContext): void {
    // master: sum -> soft limiter -> mute -> out
    this.master = ctx.createGain();
    this.master.gain.value = this.levels.master;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -9;
    limiter.knee.value = 4;
    limiter.ratio.value = 16;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.18;
    this.muteGain = ctx.createGain();
    this.muteGain.gain.value = this.muted ? 0 : 1;
    this.master.connect(limiter).connect(this.muteGain).connect(ctx.destination);

    // the car: synth -> air absorption -> HRTF panner at the car -> level
    this.carAir = ctx.createBiquadFilter();
    this.carAir.type = 'lowpass';
    this.carAir.frequency.value = 18000;
    this.carAir.Q.value = 0.5;
    this.carPanner = this.makePanner(ctx, 'HRTF');
    this.carOut = ctx.createGain();
    this.carOut.gain.value = this.levels.car;
    this.carAir.connect(this.carPanner).connect(this.carOut).connect(this.master);

    this.impactBus = ctx.createGain();
    this.impactBus.gain.value = this.levels.impacts;
    this.impactBus.connect(this.master);
    this.ambBus = ctx.createGain();
    this.ambBus.gain.value = 1;
    this.ambBus.connect(this.master);
    this.uiBus = ctx.createGain();
    this.uiBus.gain.value = this.levels.ui;
    this.uiBus.connect(this.master);

    // samples are synthesised asynchronously (a few chunks), then the synth starts
    void buildSampleBank(ctx)
      .then((bank) => {
        if (this.ctx !== ctx) return;
        this.bank = bank;
        this.car = new CarSound(ctx, bank, this.carAir!);
        this.car.setLevel(0, ctx.currentTime, 0.01);
        this.car.start(ctx.currentTime + 0.02);
        this.amb = new Ambience(ctx, bank, this.ambBus!);
        this.amb.start();
        // power-up: the ESC plays its arming tune through the motor
        const src = ctx.createBufferSource();
        src.buffer = bank.escArm;
        const g = ctx.createGain();
        g.gain.value = 0.22;
        src.connect(g).connect(this.car.fx);
        src.start(ctx.currentTime + 0.15);
        src.onended = () => g.disconnect();
      })
      .catch(() => {
        this.failed = true;
      });
  }

  private makePanner(ctx: BaseAudioContext, model: PanningModelType): PannerNode {
    const p = ctx.createPanner();
    p.panningModel = model;
    p.distanceModel = 'inverse';
    p.refDistance = 1.2;
    p.maxDistance = 80;
    p.rolloffFactor = 1.15;
    p.coneInnerAngle = 360;
    p.coneOuterAngle = 360;
    return p;
  }

  /** Run the context only when it is wanted (unmuted, visible). Never throws. */
  private syncRunning(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const want = !this.muted && !this.hidden;
    try {
      if (want && ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      else if (!want && ctx.state === 'running') {
        // let the mute ramp finish, then stop processing entirely
        setTimeout(() => {
          if ((this.muted || this.hidden) && ctx.state === 'running') void ctx.suspend().catch(() => undefined);
        }, 250);
      }
    } catch {
      /* ignore */
    }
  }

  private rnd(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s >>> 0;
    return this.seed / 4294967296;
  }

  // ---- per frame ------------------------------------------------------------------------------------------------

  private readonly lastLevels = new Float32Array(5).fill(-1);

  /** `levels` can be tweaked at runtime (e.g. from a settings menu); push changes to the mixer smoothly. */
  private applyLevels(t: number): void {
    const L = this.levels;
    this.level(0, this.master, L.master, t);
    this.level(1, this.carOut, L.car, t);
    this.level(2, this.impactBus, L.impacts, t);
    this.level(3, this.ambBus, L.ambience, t);
    this.level(4, this.uiBus, L.ui, t);
  }

  private level(i: number, node: GainNode | null, v: number, t: number): void {
    if (!node || v === this.lastLevels[i]) return;
    this.lastLevels[i] = v;
    node.gain.setTargetAtTime(v, t, 0.05);
  }

  private updateListener(t: number, dt: number, cam: THREE.Camera): void {
    const L = this.ctx!.listener;
    const e = cam.matrixWorld.elements;
    const x = e[12], y = e[13], z = e[14];
    if (!Number.isFinite(x + y + z + e[4] + e[5] + e[6] + e[8] + e[9] + e[10])) return;
    if (this.hasCam) {
      const k = 1 - Math.exp(-dt * 8);
      this.camVX += ((x - this.camPX) / dt - this.camVX) * k;
      this.camVY += ((y - this.camPY) / dt - this.camVY) * k;
      this.camVZ += ((z - this.camPZ) / dt - this.camVZ) * k;
      // camera cuts are not motion
      const jump = (x - this.camPX) ** 2 + (y - this.camPY) ** 2 + (z - this.camPZ) ** 2;
      if (jump > 4) this.camVX = this.camVY = this.camVZ = 0;
    }
    this.camPX = x;
    this.camPY = y;
    this.camPZ = z;
    this.hasCam = true;
    const fx = -e[8], fy = -e[9], fz = -e[10];
    const ux = e[4], uy = e[5], uz = e[6];
    const tc = 0.015;
    if (L.positionX) {
      L.positionX.setTargetAtTime(x, t, tc);
      L.positionY.setTargetAtTime(y, t, tc);
      L.positionZ.setTargetAtTime(z, t, tc);
      L.forwardX.setTargetAtTime(fx, t, tc);
      L.forwardY.setTargetAtTime(fy, t, tc);
      L.forwardZ.setTargetAtTime(fz, t, tc);
      L.upX.setTargetAtTime(ux, t, tc);
      L.upY.setTargetAtTime(uy, t, tc);
      L.upZ.setTargetAtTime(uz, t, tc);
    } else {
      (L as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(x, y, z);
      (L as unknown as { setOrientation(a: number, b: number, c: number, d: number, e: number, f: number): void }).setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  private updateCar(t: number, dt: number, s: VehicleState, paused: boolean): void {
    const car = this.car!;
    const p = this.p;
    const spec = DEFAULT_SPEC;
    const R = spec.wheelRadius;
    const travel = spec.suspension.travel;

    // ---- source position: the car, relative to the listener ----
    let sx = s.position.x, sy = s.position.y, sz = s.position.z;
    let dx = sx - this.camPX, dy = sy - this.camPY, dz = sz - this.camPZ;
    let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d < 0.35) {
      // cockpit: keep the source just below the ears so the HRTF has a direction
      sx = this.camPX;
      sy = this.camPY - 0.3;
      sz = this.camPZ;
      dx = 0; dy = -0.3; dz = 0;
      d = 0.3;
    }
    const pn = this.carPanner!;
    if (pn.positionX) {
      pn.positionX.setTargetAtTime(sx, t, 0.015);
      pn.positionY.setTargetAtTime(sy, t, 0.015);
      pn.positionZ.setTargetAtTime(sz, t, 0.015);
    } else {
      (pn as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(sx, sy, sz);
    }
    // air absorption: highs fade with distance
    this.carAir!.frequency.setTargetAtTime(Math.max(3200, Math.min(18000, 21000 / (1 + d / 7))), t, 0.05);
    // Doppler from the relative radial velocity (WebAudio has none built in)
    const inv = 1 / Math.max(d, 1e-3);
    const vr = ((s.velocity.x - this.camVX) * dx + (s.velocity.y - this.camVY) * dy + (s.velocity.z - this.camVZ) * dz) * inv;
    const target = Math.max(0.88, Math.min(1.12, SPEED_OF_SOUND / (SPEED_OF_SOUND + vr)));
    this.dop += (target - this.dop) * (1 - Math.exp(-dt * 10));

    // ---- wheels: surfaces, slip, suspension ----
    let contact = 0, dirt = 0, gravel = 0, grass = 0, mud = 0, water = 0, hard = 0, slip = 0, slide = 0, act = 0;
    const fwdSpeed = s.forwardSpeed;
    if (this.resync) {
      for (let w = 0; w < 4; w++) this.prevComp[w] = s.wheels[w].compression;
      this.prevAir = s.airborne;
      this.resync = false;
    }
    for (let w = 0; w < 4; w++) {
      const ws = s.wheels[w];
      const cv = (ws.compression - this.prevComp[w]) / dt;
      this.prevComp[w] = ws.compression;
      act += Math.abs(cv);
      this.wheelCool[w] -= dt;
      if (!paused && this.wheelCool[w] <= 0) {
        if (ws.compression > travel * 0.93 && cv > 0.35) {
          this.playCar(this.bank!.clunk[2 + (w & 1)], sat(0.35 + cv * 0.4), 0.95 + this.rnd() * 0.1);
          this.wheelCool[w] = 0.12;
        } else if (cv > 0.7) {
          this.playCar(this.bank!.clunk[w & 1], sat((cv - 0.7) * 0.5) * 0.6, 0.9 + this.rnd() * 0.2);
          this.wheelCool[w] = 0.1;
        } else if (cv < -1.4 && ws.compression < travel * 0.04) {
          this.playCar(this.bank!.clack[w % 3], 0.25, 1.1 + this.rnd() * 0.2);
          this.wheelCool[w] = 0.15;
        }
      }
      if (!ws.contact) continue;
      contact++;
      const sf = ws.surface;
      const gW = sat(sf.gravel / 0.012);
      const grW = sat(sf.grass) * (1 - gW);
      const soil = (1 - sat(sf.grass)) * (1 - gW);
      const m = soil * sstep(0.45, 0.85, sf.wetness);
      const wa = sat(sf.water / 0.015);
      gravel += gW * (1 - wa);
      grass += grW * (1 - wa);
      mud += m * (1 - wa);
      dirt += (soil - m) * (1 - wa);
      water += wa;
      hard += sat(sf.compaction);
      const longSlip = Math.abs(ws.omega * R - fwdSpeed);
      slip += Math.min(longSlip, 12);
      const ss = ws.slipSpeed;
      slide += Math.sqrt(Math.max(0, ss * ss - longSlip * longSlip));
    }
    const nc = Math.max(1, contact);
    p.contact = contact / 4;
    p.dirt = dirt / nc;
    p.gravel = gravel / nc;
    p.grass = grass / nc;
    p.mud = mud / nc;
    p.water = water / nc;
    p.hard = hard / nc;
    p.slip = slip / nc;
    p.slide = slide / nc;
    this.rough += (sat(act / 4 / 0.6) - this.rough) * (1 - Math.exp(-dt * 6));
    p.rough = this.rough;
    const vx = s.velocity.x, vz = s.velocity.z;
    p.speed = Math.sqrt(vx * vx + vz * vz);
    p.rpm = Math.abs(s.motorRpm);
    p.load = sat(s.motorLoad);
    p.throttle = Math.abs(s.throttle);
    p.brake = s.braking ? 0.85 : 0;
    p.doppler = this.dop;
    this.bush *= Math.exp(-dt * 5);
    p.bush = this.bush;

    if (!paused) {
      // landing without a reported ground impact
      if (this.prevAir && !s.airborne && t - this.lastGroundImpact > 0.2 && this.prevVy < -1.2) {
        this.playCar(this.bank!.thump[Math.floor(this.rnd() * 3)], sat(-this.prevVy / 5), 0.95 + this.rnd() * 0.1);
      }
      // drivetrain backlash when the load reverses
      const sgn = s.throttle > 0.25 ? 1 : s.throttle < -0.25 || s.braking ? -1 : 0;
      this.clackCool -= dt;
      if (sgn !== 0 && this.prevThrSign !== 0 && sgn !== this.prevThrSign && this.clackCool <= 0) {
        this.playCar(this.bank!.clack[Math.floor(this.rnd() * 3)], 0.22, 0.9 + this.rnd() * 0.2);
        this.clackCool = 0.25;
      }
      if (sgn !== 0) this.prevThrSign = sgn;
      // splashing into the puddle, squelching through mud
      if (p.water > 0.3 && this.prevWater <= 0.3 && p.speed > 0.8) this.playCar(this.bank!.splash[Math.floor(this.rnd() * 3)], sat(p.speed / 5), 0.9 + this.rnd() * 0.2);
      this.splashAcc += p.water * Math.max(0, p.speed - 1) * 0.6 * dt;
      if (this.splashAcc > 1) {
        this.splashAcc = 0;
        this.playCar(this.bank!.splash[Math.floor(this.rnd() * 3)], 0.25 + 0.3 * sat(p.speed / 6), 1.05 + this.rnd() * 0.3);
      }
      this.squelchAcc += p.mud * p.contact * (p.speed + p.slip) * 0.5 * dt;
      if (this.squelchAcc > 1) {
        this.squelchAcc = 0;
        this.playCar(this.bank!.squelch[Math.floor(this.rnd() * 3)], 0.3 + 0.4 * this.rnd(), 0.85 + this.rnd() * 0.3);
      }
    }
    this.prevAir = s.airborne;
    this.prevVy = s.velocity.y;
    this.prevWater = p.water;

    car.setLevel(paused ? 0 : 1, t, paused ? 0.05 : 0.15);
    car.apply(p, t);
  }

  /**
   * The opponents' cars (Game, every frame, after update()): motor, drivetrain and tyre synth per car, placed at the
   * car with distance fade, air absorption and Doppler. Cars beyond `states.length` fall silent.
   */
  updateOpponents(states: readonly VehicleState[], dt: number, paused: boolean): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.bank || !this.master || !(dt > 0)) return;
    const t = ctx.currentTime;
    while (this.opp.length < states.length) {
      const air = ctx.createBiquadFilter();
      air.type = 'lowpass';
      air.frequency.value = 12000;
      air.Q.value = 0.5;
      const pan = this.makePanner(ctx, 'equalpower');
      const out = ctx.createGain();
      out.gain.value = this.levels.car * 0.55;
      air.connect(pan).connect(out).connect(this.master);
      const snd = new CarSound(ctx, this.bank, air);
      snd.setLevel(0, t, 0.01);
      snd.start(t + 0.02);
      this.opp.push({ snd, air, pan, out, p: makeCarParams(), prevComp: new Float32Array(4), rough: 0, dop: 1, resync: true });
    }
    for (let k = 0; k < this.opp.length; k++) {
      const o = this.opp[k];
      const s = states[k];
      if (!s || paused) {
        o.snd.setLevel(0, t, 0.08);
        o.resync = true;
        continue;
      }
      const p = s.position, v = s.velocity;
      if (!Number.isFinite(p.x + p.y + p.z + v.x + v.y + v.z + s.motorRpm + s.motorLoad)) {
        o.snd.setLevel(0, t, 0.05);
        continue;
      }
      o.out.gain.setTargetAtTime(this.levels.car * 0.55, t, 0.1);
      const pn = o.pan;
      if (pn.positionX) {
        pn.positionX.setTargetAtTime(p.x, t, 0.015);
        pn.positionY.setTargetAtTime(p.y, t, 0.015);
        pn.positionZ.setTargetAtTime(p.z, t, 0.015);
      } else {
        (pn as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(p.x, p.y, p.z);
      }
      const dx = p.x - this.camPX, dy = p.y - this.camPY, dz = p.z - this.camPZ;
      const d = Math.max(0.3, Math.sqrt(dx * dx + dy * dy + dz * dz));
      o.air.frequency.setTargetAtTime(Math.max(2500, Math.min(16000, 19000 / (1 + d / 6))), t, 0.05);
      const vr = ((v.x - this.camVX) * dx + (v.y - this.camVY) * dy + (v.z - this.camVZ) * dz) / d;
      o.dop += (Math.max(0.88, Math.min(1.12, SPEED_OF_SOUND / (SPEED_OF_SOUND + vr))) - o.dop) * (1 - Math.exp(-dt * 10));
      this.paramsFrom(s, dt, o, o.p);
      o.snd.setLevel(1, t, 0.15);
      o.snd.apply(o.p, t);
    }
  }

  /** Synth parameters of a car from its state (the continuous part of updateCar, for the opponents). */
  private paramsFrom(s: VehicleState, dt: number, o: { prevComp: Float32Array; rough: number; dop: number; resync: boolean }, p: CarParams): void {
    const R = DEFAULT_SPEC.wheelRadius;
    let contact = 0, dirt = 0, gravel = 0, grass = 0, mud = 0, water = 0, hard = 0, slip = 0, slide = 0, act = 0;
    if (o.resync) {
      for (let w = 0; w < 4; w++) o.prevComp[w] = s.wheels[w].compression;
      o.resync = false;
    }
    for (let w = 0; w < 4; w++) {
      const ws = s.wheels[w];
      act += Math.abs((ws.compression - o.prevComp[w]) / dt);
      o.prevComp[w] = ws.compression;
      if (!ws.contact) continue;
      contact++;
      const sf = ws.surface;
      const gW = sat(sf.gravel / 0.012);
      const grW = sat(sf.grass) * (1 - gW);
      const soil = (1 - sat(sf.grass)) * (1 - gW);
      const m = soil * sstep(0.45, 0.85, sf.wetness);
      const wa = sat(sf.water / 0.015);
      gravel += gW * (1 - wa);
      grass += grW * (1 - wa);
      mud += m * (1 - wa);
      dirt += (soil - m) * (1 - wa);
      water += wa;
      hard += sat(sf.compaction);
      const longSlip = Math.abs(ws.omega * R - s.forwardSpeed);
      slip += Math.min(longSlip, 12);
      slide += Math.sqrt(Math.max(0, ws.slipSpeed * ws.slipSpeed - longSlip * longSlip));
    }
    const nc = Math.max(1, contact);
    p.contact = contact / 4;
    p.dirt = dirt / nc;
    p.gravel = gravel / nc;
    p.grass = grass / nc;
    p.mud = mud / nc;
    p.water = water / nc;
    p.hard = hard / nc;
    p.slip = slip / nc;
    p.slide = slide / nc;
    o.rough += (sat(act / 4 / 0.6) - o.rough) * (1 - Math.exp(-dt * 6));
    p.rough = o.rough;
    p.speed = Math.hypot(s.velocity.x, s.velocity.z);
    p.rpm = Math.abs(s.motorRpm);
    p.load = sat(s.motorLoad);
    p.throttle = Math.abs(s.throttle);
    p.brake = s.braking ? 0.85 : 0;
    p.doppler = o.dop;
    p.bush = 0;
  }

  private playCar(b: AudioBuffer, gain: number, rate: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.car || gain <= 0.005) return;
    const src = ctx.createBufferSource();
    src.buffer = b;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(g).connect(this.car.fx);
    src.start();
    src.onended = () => g.disconnect();
  }

  // ---- events ---------------------------------------------------------------------------------------------------

  private onImpact(e: ImpactEvent): void {
    if (e.target === 'ground') this.lastGroundImpact = this.now;
    const ctx = this.ctx;
    const bank = this.bank;
    if (!ctx || !bank || ctx.state !== 'running') return;
    if (!Number.isFinite(e.speed + e.x + e.y + e.z)) return;
    const strength = sat((e.speed - 0.25) / 5);
    if (!(strength > 0.01)) return;
    const key = e.target;
    const last = this.targetCool.get(key) ?? -1;
    if (ctx.currentTime - last < 0.09) return;
    this.targetCool.set(key, ctx.currentTime);
    const pick = (a: AudioBuffer[]) => a[Math.floor(this.rnd() * a.length)];
    let b: AudioBuffer;
    let body = 0.35;
    switch (e.target) {
      case 'fence': b = pick(bank.wood); break;
      case 'shed': b = pick(bank.shed); break;
      case 'tree': b = pick(bank.tree); break;
      case 'lamp': b = pick(bank.metal); break;
      case 'rock': b = pick(bank.rock); break;
      case 'bush': b = pick(bank.rustle); body = 0; break;
      // a hollow plastic traffic cone: the plastic knock alone, a touch higher
      case 'cone': b = pick(bank.plastic); body = 0; break;
      case 'ground': b = pick(bank.thump); body = 0.2; break;
      default: b = pick(bank.scrape); body = 0.25; break;
    }
    const g = Math.pow(strength, 0.8);
    // harder hits sound a touch lower and fuller
    this.playAt(b, e.x, e.y, e.z, g, (0.97 + this.rnd() * 0.08) * (1.04 - 0.08 * strength));
    if (body > 0) this.playAt(pick(bank.plastic), e.x, e.y, e.z, g * body, 0.9 + this.rnd() * 0.2);
  }

  /**
   * One positioned one-shot. Each hit gets its own gain + (cheap equal-power) panner, so a new knock never changes
   * the level or position of a clang that is still ringing out (no voice-stealing clicks).
   */
  private playAt(b: AudioBuffer, x: number, y: number, z: number, gain: number, rate: number): void {
    const ctx = this.ctx!;
    if (this.liveImpacts >= 24 || !this.impactBus) return;
    const src = ctx.createBufferSource();
    src.buffer = b;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = gain;
    const pn = this.makePanner(ctx, 'equalpower');
    if (pn.positionX) {
      pn.positionX.value = x;
      pn.positionY.value = y;
      pn.positionZ.value = z;
    } else {
      (pn as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(x, y, z);
    }
    src.connect(g).connect(pn).connect(this.impactBus);
    this.liveImpacts++;
    src.start();
    src.onended = () => {
      this.liveImpacts--;
      src.disconnect();
      pn.disconnect();
    };
  }

  private onLap(e: LapEvent): void {
    const ctx = this.ctx;
    const bank = this.bank;
    if (!ctx || !bank || ctx.state !== 'running' || !this.uiBus) return;
    let b: AudioBuffer | null = null;
    if (e.type === 'gate' || e.type === 'start') b = bank.beepGate;
    else if (e.type === 'lap') b = e.best ? bank.beepBest : bank.beepLap;
    else if (e.type === 'missed' || e.type === 'wrongWay') b = bank.beepBad;
    if (!b) return;
    const src = ctx.createBufferSource();
    src.buffer = b;
    src.connect(this.uiBus);
    src.start();
    src.onended = () => src.disconnect();
  }

  // ---- testing --------------------------------------------------------------------------------------------------

  /**
   * Render the car synth offline through a scripted drive (idle -> full throttle on dirt -> coast -> gravel with
   * braking -> grass -> puddle) and the ambience (day / night) and report RMS levels per phase (dBFS).
   * e.g. await __game.audio.renderTest()
   */
  async renderTest(withWav = false): Promise<Record<string, number | string>> {
    const sr = 44100;
    const secs = 9;
    const oc = new OfflineAudioContext(2, sr * secs, sr);
    const bank = await buildSampleBank(oc);
    const car = new CarSound(oc, bank, oc.destination);
    car.start(0);
    const p = makeCarParams();
    const phases: Array<[string, number, number]> = [
      ['idle', 0, 1.5], ['launch', 1.5, 2.0], ['full', 2.0, 3.5], ['coast', 3.5, 4.5], ['gravelBrake', 4.5, 5.5],
      ['grass', 5.5, 6.5], ['puddle', 6.5, 7.5], ['mud', 7.5, 9],
    ];
    for (let i = 0; i < secs * 100; i++) {
      const t = i / 100;
      const ph = phases.find(([, a, b]) => t >= a && t < b)![0];
      Object.assign(p, makeCarParams());
      const spd = ph === 'idle' ? 0 : ph === 'launch' ? (t - 1.5) * 8 : ph === 'full' ? Math.min(14, 4 + (t - 2) * 6) : 9;
      p.speed = spd;
      p.rpm = (spd / DEFAULT_SPEC.wheelRadius) * DEFAULT_SPEC.drivetrain.gearRatio * (60 / (2 * Math.PI)) * (ph === 'launch' ? 1.6 : 1);
      p.throttle = ph === 'idle' || ph === 'coast' || ph === 'gravelBrake' ? 0 : 1;
      p.load = p.throttle * (ph === 'launch' ? 1 : 0.7);
      p.brake = ph === 'gravelBrake' ? 0.85 : 0;
      p.slip = ph === 'launch' ? 4 : 0.3;
      p.dirt = ph === 'idle' || ph === 'launch' || ph === 'full' || ph === 'coast' ? 1 : 0;
      p.gravel = ph === 'gravelBrake' ? 1 : 0;
      p.grass = ph === 'grass' ? 1 : 0;
      p.water = ph === 'puddle' ? 1 : 0;
      p.mud = ph === 'mud' ? 1 : 0;
      p.rough = 0.3;
      car.apply(p, t);
    }
    const out = await oc.startRendering();
    const L = out.getChannelData(0);
    const res: Record<string, number | string> = {};
    if (withWav) res.wav = wavBase64(L, sr);
    const db = (v: number) => Math.round(20 * Math.log10(Math.max(v, 1e-9)) * 10) / 10;
    let peak = 0;
    for (const [name, a, b] of phases) {
      let sum = 0;
      const i0 = Math.floor((a + 0.15) * sr);
      const i1 = Math.floor(b * sr);
      for (let i = i0; i < i1; i++) {
        sum += L[i] * L[i];
        peak = Math.max(peak, Math.abs(L[i]));
      }
      res[`${name}_rmsDb`] = db(Math.sqrt(sum / Math.max(1, i1 - i0)));
    }
    res.peakDb = db(peak);

    // ambience: 6 s of day, 6 s of night
    for (const night of [0, 1]) {
      const ac = new OfflineAudioContext(2, sr * 6, sr);
      const ab = await buildSampleBank(ac, 11);
      const amb = new Ambience(ac, ab, ac.destination);
      amb.start();
      for (let k = 1; k < 24; k++) {
        void ac.suspend(k * 0.25).then(() => {
          amb.update(night, 1);
          void ac.resume();
        });
      }
      amb.update(night, 1);
      const o = await ac.startRendering();
      const ch = o.getChannelData(0);
      let sum = 0;
      for (let i = sr; i < ch.length; i++) sum += ch[i] * ch[i];
      res[night ? 'ambNight_rmsDb' : 'ambDay_rmsDb'] = db(Math.sqrt(sum / (ch.length - sr)));
    }
    return res;
  }
}

/** 16-bit mono WAV as base64 (test helper). */
function wavBase64(x: Float32Array, sr: number): string {
  const n = x.length;
  const b = new DataView(new ArrayBuffer(44 + n * 2));
  const w = (o: number, str: string) => { for (let i = 0; i < str.length; i++) b.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, sr, true);
  b.setUint32(28, sr * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true); w(36, 'data'); b.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) b.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
  const bytes = new Uint8Array(b.buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
