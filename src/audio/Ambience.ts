// Garden ambience bed: gusty wind with rustling leaves, birds by day (scheduled phrases from several directions,
// sometimes answering each other), crickets and the odd owl at night.
import type { SampleBank } from './samples';

interface BirdVoice {
  gain: GainNode;
  pan: StereoPannerNode;
  lp: BiquadFilterNode;
}

export class Ambience {
  private readonly windGain: GainNode;
  private readonly rustleGain: GainNode;
  private readonly cricketGain: GainNode;
  private readonly birdBus: GainNode;
  private readonly voices: BirdVoice[] = [];
  private readonly srcs: AudioBufferSourceNode[] = [];
  private nextBird = 0;
  private nextGust = 0;
  private nextOwl = 0;
  private voice = 0;
  private gust = 0.5;
  private seed = 0x2545f491;
  private lastNight = -1;
  private reply: { t: number; pan: number } | null = { t: -1, pan: 0 };

  constructor(private readonly ctx: BaseAudioContext, private readonly bank: SampleBank, out: AudioNode) {
    // wind: two decorrelated brown-noise channels, panned wide
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0.0;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 520;
    lp.Q.value = 0.5;
    const wsrc = ctx.createBufferSource();
    wsrc.buffer = bank.brown;
    wsrc.loop = true;
    this.srcs.push(wsrc);
    wsrc.connect(lp).connect(this.windGain).connect(out);
    // leaves in the trees and bushes
    const rs = ctx.createBufferSource();
    rs.buffer = bank.noise;
    rs.loop = true;
    rs.playbackRate.value = 0.91;
    this.srcs.push(rs);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 5200;
    bp.Q.value = 0.6;
    const am = ctx.createGain();
    am.gain.value = 0.6;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 3.7;
    const lfoG = ctx.createGain();
    lfoG.gain.value = 0.4;
    lfo.connect(lfoG).connect(am.gain);
    lfo.start();
    this.rustleGain = ctx.createGain();
    this.rustleGain.gain.value = 0;
    rs.connect(bp).connect(am).connect(this.rustleGain).connect(out);
    // crickets
    const cs = ctx.createBufferSource();
    cs.buffer = bank.crickets;
    cs.loop = true;
    this.srcs.push(cs);
    this.cricketGain = ctx.createGain();
    this.cricketGain.gain.value = 0;
    cs.connect(this.cricketGain).connect(out);
    // birds
    this.birdBus = ctx.createGain();
    this.birdBus.gain.value = 0;
    this.birdBus.connect(out);
    for (let i = 0; i < 4; i++) {
      const gain = ctx.createGain();
      const pan = ctx.createStereoPanner();
      const lpf = ctx.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.frequency.value = 12000;
      gain.connect(lpf).connect(pan).connect(this.birdBus);
      this.voices.push({ gain, pan, lp: lpf });
    }
  }

  start(): void {
    for (const s of this.srcs) s.start(0, this.rnd() * 2);
    const t = this.ctx.currentTime;
    this.nextBird = t + 0.8;
    this.nextGust = t;
    this.nextOwl = t + 20;
  }

  private rnd(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s >>> 0;
    return this.seed / 4294967296;
  }

  /** night 0..1; level = master ambience level */
  update(night: number, level: number): void {
    const t = this.ctx.currentTime;
    const day = 1 - night;
    if (Math.abs(night - this.lastNight) > 0.01) {
      this.lastNight = night;
      this.cricketGain.gain.setTargetAtTime(0.11 * night * night * level, t, 1.5);
      this.birdBus.gain.setTargetAtTime(0.5 * day * day * level, t, 1.5);
    }
    // gusts
    if (t >= this.nextGust) {
      const g = 0.25 + 0.75 * this.rnd() * this.rnd();
      this.gust = g;
      const tc = 0.6 + this.rnd() * 1.6;
      const wl = (0.05 + 0.1 * g) * level * (1 - 0.35 * night);
      this.windGain.gain.setTargetAtTime(wl, t, tc);
      this.rustleGain.gain.setTargetAtTime(0.018 * g * g * level * (1 - 0.4 * night), t, tc * 0.7);
      this.nextGust = t + 1.2 + this.rnd() * 3.5;
    }
    // birds: random phrases from around the garden, sometimes answered from elsewhere
    if (day > 0.15 && t >= this.nextBird) {
      const pan = this.rnd() * 1.8 - 0.9;
      this.playBird(t + 0.02, pan, -1);
      this.nextBird = t + 0.8 + -Math.log(1 - this.rnd()) * 3.2;
      if (this.rnd() < 0.35 && this.reply) {
        this.reply.t = t + 0.6 + this.rnd() * 1.2;
        this.reply.pan = -pan * (0.5 + this.rnd() * 0.5);
      }
    }
    if (this.reply && this.reply.t > 0 && t >= this.reply.t) {
      this.playBird(t + 0.02, this.reply.pan, -1);
      this.reply.t = -1;
    }
    if (night > 0.7 && t >= this.nextOwl) {
      if (this.rnd() < 0.5) {
        const b = this.bank.owl[Math.floor(this.rnd() * this.bank.owl.length)];
        this.play(b, t + 0.05, this.rnd() * 1.6 - 0.8, 0.12 * level * night, 1500, 0.96 + this.rnd() * 0.08);
      }
      this.nextOwl = t + 25 + this.rnd() * 40;
    }
  }

  private playBird(when: number, pan: number, idx: number): void {
    const birds = this.bank.birds;
    const b = birds[idx >= 0 ? idx : Math.floor(this.rnd() * birds.length)];
    const dist = this.rnd();
    this.play(b, when, pan, 0.25 + 0.75 * (1 - dist), 12000 - dist * 7000, 0.93 + this.rnd() * 0.14);
  }

  private play(b: AudioBuffer, when: number, pan: number, gain: number, lp: number, rate: number): void {
    const v = this.voices[this.voice];
    this.voice = (this.voice + 1) % this.voices.length;
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    s.playbackRate.value = rate;
    v.gain.gain.setValueAtTime(gain, when);
    v.pan.pan.setValueAtTime(pan, when);
    v.lp.frequency.setValueAtTime(lp, when);
    s.connect(v.gain);
    s.start(when);
    s.onended = () => s.disconnect();
  }
}
