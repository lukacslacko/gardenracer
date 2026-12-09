// Real-time synth graph of the RC car, built only from native WebAudio nodes (no script processing):
//   brushless motor (rich PeriodicWave at rpm, load-dependent timbre and brightness, brake growl, launch buzz,
//   pitch jitter), diff + spur gear whine, ESC PWM whine, cooling fan, and tyre/surface layers (rolling rumble,
//   dirt hiss, granular gravel crunch, grass swish, mud squelch, water gurgle, roost patter, skid, bush rustle).
// Everything is driven by apply(params, time) with smoothed AudioParam automation (no zipper noise).
import type { SampleBank } from './samples';

export interface CarParams {
  /** motor rpm (absolute) */
  rpm: number;
  /** 0..1 */
  load: number;
  /** |effective throttle| 0..1 */
  throttle: number;
  /** 0..1 brake amount */
  brake: number;
  /** ground speed (m/s) */
  speed: number;
  /** mean longitudinal slip speed of driven wheels (m/s) */
  slip: number;
  /** lateral sliding speed (m/s) */
  slide: number;
  /** surface weights of the contact patches (0..1, scaled by contact) */
  dirt: number;
  gravel: number;
  grass: number;
  mud: number;
  water: number;
  /** compaction of the surface (hard ground skids, soft ground rumbles) */
  hard: number;
  /** suspension activity 0..1 (bumpy ground) */
  rough: number;
  /** fraction of wheels touching the ground */
  contact: number;
  /** bush rustling 0..1 */
  bush: number;
  /** pitch factor from relative motion (Doppler) */
  doppler: number;
}

export function makeCarParams(): CarParams {
  return {
    rpm: 0, load: 0, throttle: 0, brake: 0, speed: 0, slip: 0, slide: 0, dirt: 0, gravel: 0, grass: 0, mud: 0,
    water: 0, hard: 0, rough: 0, contact: 1, bush: 0, doppler: 1,
  };
}

const sat = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const sstep = (a: number, b: number, x: number) => {
  const t = sat((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Motor harmonic recipes: index = harmonic number, value = amplitude. */
function wave(ctx: BaseAudioContext, amps: Record<number, number>, n = 32, seed = 3): PeriodicWave {
  const real = new Float32Array(n);
  const imag = new Float32Array(n);
  let s = seed;
  for (let h = 1; h < n; h++) {
    s = (s * 16807) % 2147483647;
    imag[h] = (amps[h] ?? 0.02 / h) * (h % 2 === 0 ? 1 : 0.9);
    real[h] = (amps[h] ?? 0) * 0.15 * ((s / 2147483647) * 2 - 1);
  }
  return ctx.createPeriodicWave(real, imag);
}

export class CarSound {
  /** everything the car emits (pre-spatialisation) */
  readonly bus: GainNode;
  /** one-shot car noises (clunks, splashes) go in here */
  readonly fx: GainNode;

  private readonly ctx: BaseAudioContext;
  private readonly oscs: OscillatorNode[] = [];
  private readonly srcs: AudioBufferSourceNode[] = [];
  // motor
  private readonly oscLoad: OscillatorNode;
  private readonly oscLight: OscillatorNode;
  private readonly gLoad: GainNode;
  private readonly gLight: GainNode;
  private readonly motorLP: BiquadFilterNode;
  private readonly motorAM: GainNode;
  private readonly lfoBrake: OscillatorNode;
  private readonly gBrakeDepth: GainNode;
  private readonly gJit: GainNode;
  private readonly oscGear: OscillatorNode;
  private readonly gearBP: BiquadFilterNode;
  private readonly gGear: GainNode;
  private readonly oscSpur: OscillatorNode;
  private readonly gSpur: GainNode;
  private readonly oscEsc: OscillatorNode;
  private readonly gEsc: GainNode;
  private readonly oscLaunch: OscillatorNode;
  private readonly gLaunch: GainNode;
  private readonly gFan: GainNode;
  // tyres
  private readonly lpRumble: BiquadFilterNode;
  private readonly gRumble: GainNode;
  private readonly bpDirt: BiquadFilterNode;
  private readonly gDirt: GainNode;
  private readonly grainSrc: AudioBufferSourceNode;
  private readonly gGravel: GainNode;
  private readonly gGravelLow: GainNode;
  private readonly gGrass: GainNode;
  private readonly gMud: GainNode;
  private readonly bpWater: BiquadFilterNode;
  private readonly gWater: GainNode;
  private readonly patterSrc: AudioBufferSourceNode;
  private readonly gPatter: GainNode;
  private readonly gSkid: GainNode;
  private readonly gBush: GainNode;

  /** last values written per AudioParam (skip redundant automation) */
  private readonly params: AudioParam[] = [];
  private readonly last: Float32Array;

  constructor(ctx: BaseAudioContext, bank: SampleBank, out: AudioNode) {
    this.ctx = ctx;
    this.bus = ctx.createGain();
    this.bus.connect(out);
    this.fx = ctx.createGain();
    this.fx.gain.value = 1;
    this.fx.connect(this.bus);

    const osc = (type: OscillatorType | PeriodicWave, f: number): OscillatorNode => {
      const o = ctx.createOscillator();
      if (type instanceof PeriodicWave) o.setPeriodicWave(type);
      else o.type = type;
      o.frequency.value = f;
      this.oscs.push(o);
      return o;
    };
    const gain = (v = 0): GainNode => {
      const g = ctx.createGain();
      g.gain.value = v;
      return g;
    };
    const filt = (type: BiquadFilterType, f: number, q: number): BiquadFilterNode => {
      const b = ctx.createBiquadFilter();
      b.type = type;
      b.frequency.value = f;
      b.Q.value = q;
      return b;
    };
    const loop = (b: AudioBuffer, rate = 1, offset = 0): AudioBufferSourceNode => {
      const s = ctx.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.playbackRate.value = rate;
      this.srcs.push(s);
      (s as unknown as { __offset: number }).__offset = offset;
      return s;
    };

    // ---- motor --------------------------------------------------------------------------------------------
    const loadWave = wave(ctx, { 1: 0.25, 2: 0.9, 3: 0.15, 4: 0.45, 5: 0.06, 6: 0.38, 8: 0.22, 10: 0.12, 12: 0.42, 14: 0.1, 16: 0.08, 18: 0.06, 24: 0.14 });
    const lightWave = wave(ctx, { 1: 0.22, 2: 0.75, 3: 0.05, 4: 0.16, 6: 0.09, 8: 0.04, 12: 0.1, 24: 0.03 }, 32, 9);
    this.oscLoad = osc(loadWave, 50);
    this.oscLight = osc(lightWave, 50);
    this.gLoad = gain();
    this.gLight = gain();
    this.motorLP = filt('lowpass', 3000, 0.9);
    this.motorAM = gain(1);
    this.oscLoad.connect(this.gLoad).connect(this.motorLP);
    this.oscLight.connect(this.gLight).connect(this.motorLP);
    this.motorLP.connect(this.motorAM).connect(this.bus);
    // brake growl: amplitude modulation at a sub-harmonic of the motor
    this.lfoBrake = osc('sine', 20);
    this.gBrakeDepth = gain(0);
    this.lfoBrake.connect(this.gBrakeDepth).connect(this.motorAM.gain);
    // pitch jitter (cogging, bearing noise): a few cents of vibrato
    const lfoJit = osc('triangle', 5.3);
    this.gJit = gain(4);
    lfoJit.connect(this.gJit);
    this.gJit.connect(this.oscLoad.detune);
    this.gJit.connect(this.oscLight.detune);
    // diff ring/pinion whine (non-integer ratio to the motor -> the typical two-tone RC whine)
    this.oscGear = osc('triangle', 150);
    this.gearBP = filt('bandpass', 150, 2.2);
    this.gGear = gain();
    this.oscGear.connect(this.gearBP).connect(this.gGear).connect(this.bus);
    this.gJit.connect(this.oscGear.detune);
    // spur gear mesh (high)
    this.oscSpur = osc('sine', 600);
    this.gSpur = gain();
    this.oscSpur.connect(this.gSpur).connect(this.bus);
    // ESC switching whine
    this.oscEsc = osc('sine', 7800);
    this.gEsc = gain();
    this.oscEsc.connect(this.gEsc).connect(this.bus);
    // low-speed commutation buzz under throttle
    this.oscLaunch = osc('sawtooth', 80);
    const launchLP = filt('lowpass', 1100, 1.2);
    this.gLaunch = gain();
    this.oscLaunch.connect(launchLP).connect(this.gLaunch).connect(this.bus);

    // ---- noise layers ---------------------------------------------------------------------------------------
    const noiseA = loop(bank.noise, 1, 0);
    const noiseB = loop(bank.noise, 1.0371, 1.7);
    // cooling fan on the ESC: soft whirr + blade-pass tone
    const fanBP = filt('bandpass', 2600, 1.4);
    this.gFan = gain(0.0);
    noiseB.connect(fanBP).connect(this.gFan).connect(this.bus);
    const fanTone = osc('triangle', 265);
    const gFanTone = gain(0.25);
    fanTone.connect(gFanTone).connect(this.gFan);
    // rolling rumble
    this.lpRumble = filt('lowpass', 160, 0.8);
    this.gRumble = gain();
    noiseA.connect(this.lpRumble).connect(this.gRumble).connect(this.bus);
    // dirt hiss
    this.bpDirt = filt('bandpass', 1200, 0.7);
    this.gDirt = gain();
    noiseA.connect(this.bpDirt).connect(this.gDirt).connect(this.bus);
    // gravel: granular crunch + low crunch band
    this.grainSrc = loop(bank.grains, 1, 0.3);
    const hpGravel = filt('highpass', 650, 0.7);
    this.gGravel = gain();
    this.grainSrc.connect(hpGravel).connect(this.gGravel).connect(this.bus);
    const bpGravelLow = filt('bandpass', 420, 1.0);
    this.gGravelLow = gain();
    noiseA.connect(bpGravelLow).connect(this.gGravelLow).connect(this.bus);
    // grass swish: high band, amplitude-modulated by blades whipping the tyres
    const hpGrass = filt('highpass', 2800, 0.7);
    const lpGrass = filt('lowpass', 9000, 0.7);
    const grassAM = gain(0.65);
    const lfoGrass = osc('sine', 8.5);
    const gLfoGrass = gain(0.35);
    lfoGrass.connect(gLfoGrass).connect(grassAM.gain);
    this.gGrass = gain();
    noiseB.connect(hpGrass).connect(lpGrass).connect(grassAM).connect(this.gGrass).connect(this.bus);
    // mud: resonant low band with a wobbling centre
    const bpMud = filt('bandpass', 270, 3.5);
    const lfoMud = osc('sine', 3.1);
    const gLfoMud = gain(90);
    lfoMud.connect(gLfoMud).connect(bpMud.frequency);
    this.gMud = gain();
    noiseA.connect(bpMud).connect(this.gMud).connect(this.bus);
    // water: gurgling band
    this.bpWater = filt('bandpass', 1000, 1.1);
    const lfoWater = osc('sine', 6.3);
    const gLfoWater = gain(320);
    lfoWater.connect(gLfoWater).connect(this.bpWater.frequency);
    this.gWater = gain();
    noiseB.connect(this.bpWater).connect(this.gWater).connect(this.bus);
    // roost patter (crumbs hitting the chassis / ground)
    this.patterSrc = loop(bank.patter, 1, 0.5);
    const bpPatter = filt('bandpass', 2100, 0.6);
    this.gPatter = gain();
    this.patterSrc.connect(bpPatter).connect(this.gPatter).connect(this.bus);
    // skid on hard ground
    const bpSkid = filt('bandpass', 1750, 2.4);
    this.gSkid = gain();
    noiseA.connect(bpSkid).connect(this.gSkid).connect(this.bus);
    // pushing through a bush
    const bpBush = filt('bandpass', 3600, 0.5);
    const bushAM = gain(0.6);
    const lfoBush = osc('sawtooth', 11);
    const gLfoBush = gain(0.4);
    lfoBush.connect(gLfoBush).connect(bushAM.gain);
    this.gBush = gain();
    noiseB.connect(bpBush).connect(bushAM).connect(this.gBush).connect(this.bus);

    this.params.push(
      this.oscLoad.frequency, this.oscLight.frequency, this.gLoad.gain, this.gLight.gain, this.motorLP.frequency, // 0-4
      this.lfoBrake.frequency, this.gBrakeDepth.gain, this.gJit.gain, this.oscGear.frequency, this.gearBP.frequency, // 5-9
      this.gGear.gain, this.oscSpur.frequency, this.gSpur.gain, this.gEsc.gain, this.oscLaunch.frequency, // 10-14
      this.gLaunch.gain, this.gFan.gain, this.lpRumble.frequency, this.gRumble.gain, this.bpDirt.frequency, // 15-19
      this.gDirt.gain, this.grainSrc.playbackRate, this.gGravel.gain, this.gGravelLow.gain, this.gGrass.gain, // 20-24
      this.gMud.gain, this.gWater.gain, this.patterSrc.playbackRate, this.gPatter.gain, this.gSkid.gain, // 25-29
      this.gBush.gain, this.bus.gain, this.oscEsc.frequency, // 30-32
    );
    this.last = new Float32Array(this.params.length).fill(-1);
  }

  start(when = 0): void {
    for (const o of this.oscs) o.start(when);
    for (const s of this.srcs) s.start(when, (s as unknown as { __offset: number }).__offset ?? 0);
  }

  stop(): void {
    for (const o of this.oscs) o.stop();
    for (const s of this.srcs) s.stop();
  }

  private set(i: number, v: number, t: number, tc: number): void {
    if (!Number.isFinite(v)) return; // (AudioParam setters throw on NaN / Infinity)
    const l = this.last[i];
    if (Math.abs(v - l) <= Math.abs(l) * 0.002 + 1e-5) return;
    this.last[i] = v;
    this.params[i].setTargetAtTime(v, t, tc);
  }

  /** Set the bus level (e.g. fade out while paused). */
  setLevel(v: number, t: number, tc = 0.08): void {
    this.set(31, v, t, tc);
  }

  apply(p: CarParams, t: number): void {
    const tc = 0.035;
    const dop = p.doppler;
    const f0 = (p.rpm / 60) * dop;
    const sf = sstep(120, 2600, p.rpm);
    const load = sat(p.load);
    const thr = sat(p.throttle);
    const brake = sat(p.brake);
    // motor: load blends the bright, commutation-rich wave in; coasting leaves a softer whine
    const lvl = sf * (0.045 + 0.2 * load + 0.04 * thr) + brake * sf * 0.09;
    const mix = sat(0.15 + 0.85 * Math.max(load, brake * 0.7));
    const fm = Math.max(f0, 1);
    this.set(0, fm, t, 0.02);
    this.set(1, fm, t, 0.02);
    this.set(2, lvl * mix, t, tc);
    this.set(3, lvl * (1 - mix), t, tc);
    this.set(4, Math.min(16000, 900 + fm * (3 + 6 * load) + 2500 * thr), t, tc);
    this.set(5, Math.max(4, fm / 6.5), t, 0.03);
    this.set(6, 0.55 * brake * sf, t, tc);
    this.set(7, 3 + 9 * load, t, 0.1);
    const fg = Math.max(fm * 3.07, 5);
    this.set(8, fg, t, 0.02);
    this.set(9, fg, t, 0.02);
    this.set(10, sf * (0.025 + 0.07 * load + 0.03 * brake), t, tc);
    this.set(11, Math.min(15000, Math.max(fm * 13, 20)), t, 0.02);
    this.set(12, sf * 0.011 * (0.4 + load) * (fm * 13 < 15000 ? 1 : 0.3), t, tc);
    this.set(13, thr * 0.006 * (1 - 0.7 * sf), t, tc);
    this.set(14, Math.min(900, 70 + 12 * (p.rpm / 60)), t, 0.02);
    this.set(15, thr * 0.085 * (1 - sstep(800, 6000, p.rpm)), t, 0.03);
    this.set(16, 0.009, t, 0.5);
    this.set(32, 7800 * dop, t, 0.05);

    // tyres & ground
    const c = sat(p.contact);
    const v = p.speed;
    const vn = sat(v / 7);
    this.set(17, 110 + 30 * Math.min(v, 12), t, tc);
    this.set(18, c * Math.min(1, v / 5) * (0.06 + 0.2 * sat(p.rough) + 0.05 * (1 - p.hard)), t, tc);
    this.set(19, 800 + 210 * Math.min(v, 14), t, tc);
    this.set(20, p.dirt * c * (0.07 * Math.pow(vn, 1.2) + 0.03 * sat(p.slip / 3)), t, tc);
    this.set(21, 0.4 + 0.1 * Math.min(v, 12), t, 0.05);
    this.set(22, p.gravel * c * 0.2 * Math.min(1.3, v / 4.5), t, tc);
    this.set(23, p.gravel * c * 0.06 * vn, t, tc);
    this.set(24, p.grass * c * 0.06 * Math.pow(vn, 0.8), t, tc);
    this.set(25, p.mud * c * 0.16 * Math.min(1, (v + p.slip) / 4), t, tc);
    this.set(26, p.water * 0.22 * Math.min(1, (v + p.slip * 0.5) / 3), t, tc);
    this.set(27, 0.7 + 0.06 * Math.min(v + p.slip, 14), t, 0.05);
    this.set(28, (p.dirt + p.mud * 0.5) * c * 0.2 * sat((p.slip - 0.4) / 3) * (0.4 + 0.6 * vn), t, tc);
    this.set(29, c * 0.05 * sat(p.slide / 2) * (0.3 + 0.7 * p.hard) * (1 - p.grass * 0.6), t, tc);
    this.set(30, sat(p.bush) * 0.22, t, 0.06);
  }
}
