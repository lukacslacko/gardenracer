// Procedurally synthesised sample bank: impacts per obstacle kind (modal synthesis), suspension clunks, gravel
// grains, roost patter, squelch, splash, birds, crickets, an owl and timing beeps. Generated once, in small
// chunks so the first user gesture does not stall a frame for long.
import { bell, biquad, burst, fadeEnds, loopify, makeRnd, mode, normalize, onePole, sweepBandpass, tone, white, type Rnd } from './dsp';

export interface SampleBank {
  noise: AudioBuffer;
  brown: AudioBuffer;
  grains: AudioBuffer;
  patter: AudioBuffer;
  crickets: AudioBuffer;
  wood: AudioBuffer[];
  shed: AudioBuffer[];
  tree: AudioBuffer[];
  metal: AudioBuffer[];
  rock: AudioBuffer[];
  rustle: AudioBuffer[];
  thump: AudioBuffer[];
  scrape: AudioBuffer[];
  clunk: AudioBuffer[];
  clack: AudioBuffer[];
  plastic: AudioBuffer[];
  squelch: AudioBuffer[];
  splash: AudioBuffer[];
  birds: AudioBuffer[];
  owl: AudioBuffer[];
  beepGate: AudioBuffer;
  beepLap: AudioBuffer;
  beepBest: AudioBuffer;
  beepBad: AudioBuffer;
  /** the ESC's power-up tune, played through the motor windings */
  escArm: AudioBuffer;
}

type Ctx = BaseAudioContext;

function buf(ctx: Ctx, data: Float32Array | Float32Array[]): AudioBuffer {
  const chans = Array.isArray(data) ? data : [data];
  const b = ctx.createBuffer(chans.length, chans[0].length, ctx.sampleRate);
  chans.forEach((c, i) => b.getChannelData(i).set(c));
  return b;
}

const len = (sr: number, s: number) => Math.max(1, Math.round(sr * s));

// ---- loops ------------------------------------------------------------------------------------------------------

function noiseLoop(ctx: Ctx, rnd: Rnd): AudioBuffer {
  const sr = ctx.sampleRate;
  return buf(ctx, loopify(white(len(sr, 4.2), rnd), sr, 80));
}

function brownLoop(ctx: Ctx, rnd: Rnd): AudioBuffer {
  const sr = ctx.sampleRate;
  const l = white(len(sr, 6.2), rnd);
  const r = white(len(sr, 6.2), rnd);
  for (const x of [l, r]) {
    onePole(x, sr, 180);
    normalize(x, 0.8);
  }
  return buf(ctx, [loopify(l, sr, 200), loopify(r, sr, 200)]);
}

/** Dense random stone-on-stone clicks (gravel crunch); playbackRate scales density + brightness with speed. */
function grainLoop(ctx: Ctx, rnd: Rnd): AudioBuffer {
  const sr = ctx.sampleRate;
  const x = new Float32Array(len(sr, 2.6));
  const rate = 1100;
  let t = 0;
  while (true) {
    t += -Math.log(1 - rnd()) / rate;
    const at = Math.floor(t * sr);
    if (at >= x.length - sr * 0.02) break;
    const a = Math.pow(rnd(), 2.2) * (rnd() < 0.08 ? 2.2 : 1);
    const f = 1800 + rnd() * 5200;
    mode(x, sr, at, f, a * 0.5, 0.0015 + rnd() * 0.003, rnd() * 6);
    if (rnd() < 0.3) mode(x, sr, at, f * (1.4 + rnd()), a * 0.25, 0.001 + rnd() * 0.002);
  }
  // low crunch bed
  const bed = white(x.length, rnd);
  biquad(bed, sr, 'bp', 500, 0.9);
  for (let i = 0; i < x.length; i++) x[i] += bed[i] * 0.08;
  return buf(ctx, loopify(normalize(x, 0.8), sr, 40));
}

/** Soil crumbs pattering on the chassis / ground (sparser, duller than gravel). */
function patterLoop(ctx: Ctx, rnd: Rnd): AudioBuffer {
  const sr = ctx.sampleRate;
  const x = new Float32Array(len(sr, 2.2));
  let t = 0;
  while (true) {
    t += -Math.log(1 - rnd()) / 260;
    const at = Math.floor(t * sr);
    if (at >= x.length - sr * 0.02) break;
    const a = Math.pow(rnd(), 1.6);
    burst(x, sr, at, 0.006, a * 0.7, 0.0012 + rnd() * 0.002, rnd, 'bp', 900 + rnd() * 2600, 1.2);
    if (rnd() < 0.15) mode(x, sr, at, 2200 + rnd() * 1800, a * 0.25, 0.002); // hitting plastic
  }
  return buf(ctx, loopify(normalize(x, 0.8), sr, 40));
}

/** Several crickets at different pitches / rhythms, stereo, seamless 8 s loop + a faint distant chorus. */
function cricketLoop(ctx: Ctx, rnd: Rnd): AudioBuffer {
  const sr = ctx.sampleRate;
  const L = 8;
  const n = len(sr, L);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const crickets = 4;
  for (let c = 0; c < crickets; c++) {
    const f = 4200 + rnd() * 700;
    const chirps = Math.round(L / (0.42 + rnd() * 0.5)); // integer chirps per loop -> seamless
    const period = L / chirps;
    const pulses = 2 + Math.floor(rnd() * 3);
    const pulseRate = 28 + rnd() * 14;
    const pan = rnd() * 2 - 1;
    const gain = 0.35 + rnd() * 0.5;
    const gl = gain * Math.sqrt(0.5 * (1 - pan));
    const gr = gain * Math.sqrt(0.5 * (1 + pan));
    const off = rnd() * period;
    const tmp = new Float32Array(n);
    for (let k = 0; k < chirps; k++) {
      for (let p = 0; p < pulses; p++) {
        const t0 = (off + k * period + p / pulseRate + (rnd() - 0.5) * 0.004) % L;
        const at = Math.floor(t0 * sr);
        const d = 0.6 / pulseRate;
        const m = Math.min(len(sr, d), n - at);
        for (let i = 0; i < m; i++) {
          const u = i / m;
          const env = Math.sin(Math.PI * u) * (0.85 + 0.15 * Math.sin(u * 40));
          const ph = (2 * Math.PI * f * i) / sr;
          tmp[at + i] += env * (Math.sin(ph) + 0.18 * Math.sin(2 * ph));
        }
      }
    }
    for (let i = 0; i < n; i++) {
      left[i] += tmp[i] * gl;
      right[i] += tmp[i] * gr;
    }
  }
  // distant chorus: band-limited noise around 4.5 kHz with slow swells
  for (const ch of [left, right]) {
    const b = white(n, rnd);
    biquad(b, sr, 'bp', 4600, 6);
    for (let i = 0; i < n; i++) {
      const u = i / n;
      ch[i] += b[i] * 0.5 * (0.6 + 0.4 * Math.sin(2 * Math.PI * (u * 3 + 0.2)));
    }
    normalize(ch, 0.5);
  }
  return buf(ctx, [left, right]);
}

// ---- impacts ----------------------------------------------------------------------------------------------------

function impact(ctx: Ctx, dur: number, fn: (x: Float32Array, sr: number) => void, peak = 0.9): AudioBuffer {
  const sr = ctx.sampleRate;
  const x = new Float32Array(len(sr, dur));
  fn(x, sr);
  return buf(ctx, fadeEnds(normalize(x, peak), sr, 15));
}

function woodKnock(ctx: Ctx, rnd: Rnd, big: boolean): AudioBuffer {
  return impact(ctx, big ? 0.6 : 0.4, (x, sr) => {
    const k = big ? 0.65 : 1;
    const v = () => 0.92 + rnd() * 0.16;
    mode(x, sr, 0, 210 * k * v(), 1.0, 0.06 * (big ? 1.6 : 1));
    mode(x, sr, 0, 470 * k * v(), 0.7, 0.04);
    mode(x, sr, 0, 820 * k * v(), 0.45, 0.025);
    mode(x, sr, 0, 1340 * k * v(), 0.25, 0.015);
    mode(x, sr, 0, 95 * v(), 0.6, 0.035);
    if (big) mode(x, sr, 0, 120 * v(), 0.5, 0.14); // hollow shed wall
    burst(x, sr, 0, 0.012, 0.9, 0.003, rnd, 'bp', 1600, 0.8);
    // boards rattle against the rail a moment later
    const at = Math.floor((0.02 + rnd() * 0.03) * sr);
    mode(x, sr, at, 260 * v(), 0.25, 0.03);
    burst(x, sr, at, 0.01, 0.3, 0.002, rnd, 'bp', 2200, 1);
  });
}

function treeThud(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.9, (x, sr) => {
    const v = () => 0.9 + rnd() * 0.2;
    mode(x, sr, 0, 88 * v(), 1, 0.09);
    mode(x, sr, 0, 175 * v(), 0.55, 0.05);
    mode(x, sr, 0, 330 * v(), 0.3, 0.03);
    burst(x, sr, 0, 0.04, 0.8, 0.008, rnd, 'lp', 700, 0.7);
    // leaves shaking above
    const n = x.length;
    const r = white(n, rnd);
    biquad(r, sr, 'bp', 4200, 0.6);
    let g = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      if (i % 64 === 0) g = rnd() < 0.35 ? rnd() : g * 0.6;
      const env = Math.min(1, t / 0.08) * Math.exp(-t / 0.3);
      x[i] += r[i] * env * g * 0.35;
    }
  });
}

function metalClang(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 2.2, (x, sr) => {
    const parts = [430, 1185, 2290, 3720, 5130, 6900];
    const amps = [0.55, 1, 0.65, 0.45, 0.25, 0.12];
    const taus = [1.3, 0.85, 0.55, 0.35, 0.2, 0.12];
    const k = 0.93 + rnd() * 0.14;
    for (let i = 0; i < parts.length; i++) {
      const f = parts[i] * k * (0.98 + rnd() * 0.04);
      mode(x, sr, 0, f, amps[i], taus[i], rnd() * 6);
      mode(x, sr, 0, f * 1.0035, amps[i] * 0.6, taus[i] * 0.9, rnd() * 6); // beating pair (pole is not round)
    }
    burst(x, sr, 0, 0.006, 1.2, 0.0012, rnd, 'hp', 3000, 0.7);
    mode(x, sr, 0, 160, 0.3, 0.03); // the car's own thunk
  }, 0.85);
}

function rockClack(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.3, (x, sr) => {
    const v = () => 0.9 + rnd() * 0.2;
    mode(x, sr, 0, 1650 * v(), 0.8, 0.03);
    mode(x, sr, 0, 2900 * v(), 0.6, 0.02);
    mode(x, sr, 0, 4300 * v(), 0.4, 0.012);
    mode(x, sr, 0, 140 * v(), 0.6, 0.03);
    burst(x, sr, 0, 0.008, 1, 0.0015, rnd, 'hp', 2000, 0.7);
  });
}

function rustle(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.8, (x, sr) => {
    const n = x.length;
    const r = white(n, rnd);
    biquad(r, sr, 'bp', 3200, 0.5);
    const hi = white(n, rnd);
    biquad(hi, sr, 'hp', 6000, 0.7);
    let g = 0;
    for (let i = 0; i < n; i++) {
      const u = i / n;
      if (i % 48 === 0) g = rnd() < 0.5 ? 0.3 + rnd() * 0.7 : g * 0.5;
      const env = bell(u, 0.12);
      x[i] += (r[i] * 0.8 + hi[i] * 0.3) * env * g;
    }
    // a twig snapping
    if (rnd() < 0.7) mode(x, sr, Math.floor(rnd() * 0.3 * sr), 2400 + rnd() * 1500, 0.5, 0.004);
  }, 0.7);
}

function landingThump(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.45, (x, sr) => {
    mode(x, sr, 0, 62 + rnd() * 20, 1, 0.06, 0, 0.6);
    mode(x, sr, 0, 140 + rnd() * 30, 0.4, 0.03);
    burst(x, sr, 0, 0.06, 0.6, 0.015, rnd, 'lp', 900, 0.7);
    // chassis & battery rattle
    for (let k = 0; k < 4; k++) {
      const at = Math.floor((0.01 + rnd() * 0.08) * sr);
      burst(x, sr, at, 0.006, 0.25 * rnd(), 0.0015, rnd, 'bp', 2500 + rnd() * 1500, 1.5);
    }
  });
}

function scrape(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.35, (x, sr) => {
    const n = x.length;
    const r = white(n, rnd);
    biquad(r, sr, 'bp', 1700 + rnd() * 800, 1.2);
    let g = 0;
    for (let i = 0; i < n; i++) {
      if (i % 96 === 0) g = 0.4 + rnd() * 0.6;
      x[i] += r[i] * g * bell(i / n, 0.1);
    }
  }, 0.6);
}

function clunk(ctx: Ctx, rnd: Rnd, hard: boolean): AudioBuffer {
  return impact(ctx, hard ? 0.3 : 0.2, (x, sr) => {
    mode(x, sr, 0, (hard ? 95 : 120) + rnd() * 25, 1, hard ? 0.05 : 0.035, 0, 0.3);
    mode(x, sr, 0, 380 + rnd() * 80, 0.25, 0.02);
    burst(x, sr, 0, 0.004, hard ? 0.7 : 0.35, 0.001, rnd, 'bp', 3000, 1); // plastic / ball-joint click
    if (hard) {
      const at = Math.floor((0.008 + rnd() * 0.02) * sr);
      burst(x, sr, at, 0.006, 0.3, 0.0015, rnd, 'bp', 2200, 1.4);
    }
  }, hard ? 0.9 : 0.75);
}

/** Drivetrain backlash clack (throttle reversal). */
function clack(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.12, (x, sr) => {
    mode(x, sr, 0, 1900 + rnd() * 600, 0.7, 0.006);
    mode(x, sr, 0, 3400 + rnd() * 900, 0.4, 0.004);
    mode(x, sr, 0, 240, 0.3, 0.01);
  }, 0.6);
}

/** Plastic body tock that accompanies any obstacle hit. */
function plastic(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.15, (x, sr) => {
    mode(x, sr, 0, 880 + rnd() * 200, 0.9, 0.02);
    mode(x, sr, 0, 1750 + rnd() * 300, 0.5, 0.014);
    mode(x, sr, 0, 2650 + rnd() * 400, 0.3, 0.009);
    burst(x, sr, 0, 0.004, 0.5, 0.001, rnd, 'hp', 2500, 0.7);
  }, 0.8);
}

function squelch(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.3, (x, sr) => {
    const n = x.length;
    const r = white(n, rnd);
    // resonant band sweeping up: the mud lets go of the tyre
    sweepBandpass(r, sr, (u) => 180 + 700 * u * u, 5);
    for (let i = 0; i < n; i++) x[i] = r[i] * bell(i / n, 0.2);
    mode(x, sr, Math.floor(0.07 * sr), 260 + rnd() * 120, 0.5, 0.02, 0, -0.4); // pop
  }, 0.7);
}

function splash(ctx: Ctx, rnd: Rnd): AudioBuffer {
  return impact(ctx, 0.7, (x, sr) => {
    burst(x, sr, 0, 0.5, 0.9, 0.12, rnd, 'bp', 1400 + rnd() * 800, 0.6, 0.01);
    burst(x, sr, 0, 0.3, 0.5, 0.08, rnd, 'lp', 450, 0.8, 0.01); // slosh
    // droplets: little upward "plinks" (bubble resonances)
    const drops = 10 + Math.floor(rnd() * 10);
    for (let k = 0; k < drops; k++) {
      const at = Math.floor((0.05 + rnd() * 0.5) * sr);
      const f = 1200 + rnd() * 2800;
      const d = 0.012 + rnd() * 0.02;
      tone(x, sr, at, d, (u) => f * (1 + 0.8 * u), (u) => 0.18 * rnd() * (1 - u) * Math.min(1, u * 20));
    }
  }, 0.75);
}

// ---- birds ------------------------------------------------------------------------------------------------------

function bird(ctx: Ctx, rnd: Rnd, kind: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const dur = kind === 4 ? 2.6 : 1.8;
  const x = new Float32Array(len(sr, dur));
  let t = 0.02;
  const addNote = (start: number, d: number, f0: number, f1: number, amp: number, vib = 0, harm = [1, 0.12, 0.04]) => {
    tone(x, sr, Math.floor(start * sr), d, (u) => (f0 + (f1 - f0) * u) * (1 + vib * Math.sin(u * d * 2 * Math.PI * 7)), (u) => amp * bell(u, 0.2), harm);
  };
  switch (kind) {
    case 0: { // sparrow chirps
      const n = 3 + Math.floor(rnd() * 4);
      for (let i = 0; i < n; i++) {
        const f = 3000 + rnd() * 900;
        addNote(t, 0.05 + rnd() * 0.04, f, f * (1.25 + rnd() * 0.2), 0.8);
        t += 0.09 + rnd() * 0.08;
      }
      break;
    }
    case 1: { // trill
      const n = 14 + Math.floor(rnd() * 12);
      const f = 4600 + rnd() * 1200;
      for (let i = 0; i < n; i++) {
        addNote(t, 0.018, f * (1 - i * 0.006), f * (1.08 - i * 0.006), 0.7 * (0.6 + 0.4 * Math.sin((i / n) * Math.PI)));
        t += 0.026 + rnd() * 0.004;
      }
      break;
    }
    case 2: { // blackbird-like melodic phrase
      const n = 4 + Math.floor(rnd() * 4);
      let f = 1900 + rnd() * 600;
      for (let i = 0; i < n; i++) {
        const nf = 1700 + rnd() * 1500;
        const d = 0.1 + rnd() * 0.2;
        addNote(t, d, f, nf, 0.75, 0.012, [1, 0.25, 0.06]);
        if (rnd() < 0.3) addNote(t + d, 0.04, nf, nf * 1.6, 0.5);
        f = nf;
        t += d + 0.03 + rnd() * 0.08;
      }
      break;
    }
    case 3: { // great tit "tea-cher tea-cher"
      const reps = 3 + Math.floor(rnd() * 2);
      const hi = 4300 + rnd() * 600;
      const lo = hi * (0.68 + rnd() * 0.06);
      for (let i = 0; i < reps; i++) {
        addNote(t, 0.1, hi, hi * 0.97, 0.8);
        addNote(t + 0.13, 0.11, lo, lo * 0.95, 0.75);
        t += 0.32;
      }
      break;
    }
    case 4: { // wood pigeon coo (low, soft)
      const pattern = [0.35, 0.55, 0.3, 0.3, 0.45];
      const f = 420 + rnd() * 60;
      for (let i = 0; i < pattern.length; i++) {
        const d = pattern[i] * 0.7;
        addNote(t, d, f * (i === 1 ? 1.12 : 1), f * 0.9, 0.9, 0.004, [1, 0.35, 0.1]);
        t += d + 0.08;
      }
      break;
    }
    default: { // robin-ish warble
      const n = 18 + Math.floor(rnd() * 14);
      for (let i = 0; i < n && t < dur - 0.1; i++) {
        const f = 3500 + rnd() * 3200;
        const d = 0.025 + rnd() * 0.05;
        addNote(t, d, f, f * (0.85 + rnd() * 0.35), 0.5 + rnd() * 0.4);
        t += d + rnd() * 0.02;
      }
    }
  }
  biquad(x, sr, 'hp', kind === 4 ? 250 : 900, 0.7);
  return buf(ctx, fadeEnds(normalize(x, 0.8), sr, 20));
}

function owl(ctx: Ctx, rnd: Rnd): AudioBuffer {
  const sr = ctx.sampleRate;
  const x = new Float32Array(len(sr, 2.6));
  const f = 360 + rnd() * 50;
  tone(x, sr, Math.floor(0.02 * sr), 0.45, (u) => f * (1 + 0.05 * u), (u) => 0.9 * bell(u, 0.25), [1, 0.15, 0.05]);
  tone(x, sr, Math.floor(1.0 * sr), 0.12, () => f * 0.95, (u) => 0.5 * bell(u, 0.3), [1, 0.1]);
  tone(x, sr, Math.floor(1.2 * sr), 0.12, () => f * 0.97, (u) => 0.5 * bell(u, 0.3), [1, 0.1]);
  tone(x, sr, Math.floor(1.4 * sr), 0.9, (u) => f * (1.02 - 0.06 * u) * (1 + 0.01 * Math.sin(u * 40)), (u) => 0.85 * bell(u, 0.15), [1, 0.15, 0.05]);
  // a little breath
  const b = white(x.length, rnd);
  biquad(b, sr, 'bp', f * 2, 2);
  for (let i = 0; i < x.length; i++) x[i] += b[i] * Math.abs(x[i]) * 0.3;
  return buf(ctx, fadeEnds(normalize(x, 0.7), sr, 30));
}

function beep(ctx: Ctx, notes: Array<[number, number, number]>): AudioBuffer {
  const sr = ctx.sampleRate;
  const end = Math.max(...notes.map(([, s, d]) => s + d)) + 0.05;
  const x = new Float32Array(len(sr, end));
  for (const [f, s, d] of notes) {
    tone(x, sr, Math.floor(s * sr), d, () => f, (u) => (u < 0.05 ? u / 0.05 : u > 0.8 ? (1 - u) / 0.2 : 1) * 0.6, [1, 0, 0.15, 0, 0.05]);
  }
  return buf(ctx, fadeEnds(x, sr, 5));
}

function escTune(ctx: Ctx): AudioBuffer {
  const sr = ctx.sampleRate;
  const notes: Array<[number, number, number]> = [[1047, 0, 0.14], [1319, 0.19, 0.14], [1568, 0.38, 0.14], [1047, 0.85, 0.22], [1568, 1.15, 0.3]];
  const x = new Float32Array(len(sr, 1.55));
  for (const [f, s0, d] of notes) {
    // square-ish and slightly buzzy: the motor coils are the loudspeaker
    tone(x, sr, Math.floor(s0 * sr), d, () => f, (u) => (u < 0.04 ? u / 0.04 : u > 0.85 ? (1 - u) / 0.15 : 1) * 0.5, [1, 0.05, 0.33, 0.04, 0.2, 0.03, 0.14]);
  }
  biquad(x, sr, 'peak', 3200, 1.5, 6);
  return buf(ctx, fadeEnds(normalize(x, 0.7), sr, 5));
}

/** Build the bank in small async chunks (yields to the event loop between groups). */
export async function buildSampleBank(ctx: Ctx, seed = 7): Promise<SampleBank> {
  const rnd = makeRnd(seed);
  // yield to the event loop between every piece so the first user gesture never causes a long stall
  const step = async <T>(f: () => T): Promise<T> => {
    const r = f();
    await new Promise<void>((res) => setTimeout(res, 0));
    return r;
  };
  const many = async (k: number, f: (i: number) => AudioBuffer): Promise<AudioBuffer[]> => {
    const out: AudioBuffer[] = [];
    for (let i = 0; i < k; i++) out.push(await step(() => f(i)));
    return out;
  };
  const noise = await step(() => noiseLoop(ctx, rnd));
  const brown = await step(() => brownLoop(ctx, rnd));
  const grains = await step(() => grainLoop(ctx, rnd));
  const patter = await step(() => patterLoop(ctx, rnd));
  const clunks = await many(4, (i) => clunk(ctx, rnd, i >= 2));
  const clacks = await many(3, () => clack(ctx, rnd));
  const plastics = await many(3, () => plastic(ctx, rnd));
  const thump = await many(3, () => landingThump(ctx, rnd));
  const wood = await many(3, () => woodKnock(ctx, rnd, false));
  const shed = await many(2, () => woodKnock(ctx, rnd, true));
  const tree = await many(3, () => treeThud(ctx, rnd));
  const metal = await many(3, () => metalClang(ctx, rnd));
  const rock = await many(3, () => rockClack(ctx, rnd));
  const rustles = await many(3, () => rustle(ctx, rnd));
  const scrapes = await many(2, () => scrape(ctx, rnd));
  const squelches = await many(3, () => squelch(ctx, rnd));
  const splashes = await many(3, () => splash(ctx, rnd));
  const birds = await many(12, (i) => bird(ctx, rnd, i % 6));
  const crickets = await step(() => cricketLoop(ctx, rnd));
  const owls = await many(2, () => owl(ctx, rnd));
  return {
    noise, brown, grains, patter, crickets,
    wood, shed, tree, metal, rock, rustle: rustles, thump, scrape: scrapes, clunk: clunks, clack: clacks,
    plastic: plastics, squelch: squelches, splash: splashes, birds, owl: owls,
    beepGate: beep(ctx, [[1760, 0, 0.07]]),
    beepLap: beep(ctx, [[2093, 0, 0.09], [2093, 0.14, 0.09]]),
    beepBest: beep(ctx, [[1568, 0, 0.08], [2093, 0.11, 0.08], [2637, 0.22, 0.16]]),
    beepBad: beep(ctx, [[330, 0, 0.12], [262, 0.16, 0.2]]),
    escArm: escTune(ctx),
  };
}
