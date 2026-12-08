// Tiny offline DSP toolkit used to synthesise the sample bank once (impacts, birds, crickets, grains, ...).
// Everything works on Float32Arrays at the AudioContext's sample rate.
import { rng } from '../core/math';

export type Rnd = () => number;
export const makeRnd = (seed: number): Rnd => rng(seed);

export type FilterType = 'lp' | 'hp' | 'bp' | 'peak';

/** RBJ biquad, applied in place (Direct Form I). `gainDb` only for 'peak'. */
export function biquad(x: Float32Array, sr: number, type: FilterType, f: number, q: number, gainDb = 0): Float32Array {
  const w0 = (2 * Math.PI * Math.min(f, sr * 0.45)) / sr;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const alpha = sw / (2 * q);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (type === 'lp') {
    b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
  } else if (type === 'hp') {
    b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
  } else if (type === 'bp') {
    b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
  } else {
    const A = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
  }
  b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = y;
    x[i] = y;
  }
  return x;
}

/** Band-pass whose centre frequency follows fAt(u) (u = 0..1 over the buffer); state is kept across updates. */
export function sweepBandpass(x: Float32Array, sr: number, fAt: (u: number) => number, q: number): Float32Array {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  let b0 = 0, b2 = 0, a1 = 0, a2 = 0;
  for (let i = 0; i < x.length; i++) {
    if ((i & 31) === 0) {
      const w0 = (2 * Math.PI * Math.min(fAt(i / x.length), sr * 0.45)) / sr;
      const alpha = Math.sin(w0) / (2 * q);
      const a0 = 1 + alpha;
      b0 = alpha / a0;
      b2 = -alpha / a0;
      a1 = (-2 * Math.cos(w0)) / a0;
      a2 = (1 - alpha) / a0;
    }
    const xi = x[i];
    const y = b0 * xi + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = y;
    x[i] = y;
  }
  return x;
}

/** One-pole low-pass (cheap smoothing / brown-ish noise). */
export function onePole(x: Float32Array, sr: number, f: number): Float32Array {
  const a = Math.exp((-2 * Math.PI * f) / sr);
  let y = 0;
  for (let i = 0; i < x.length; i++) {
    y = x[i] * (1 - a) + y * a;
    x[i] = y;
  }
  return x;
}

export function white(n: number, rnd: Rnd): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rnd() * 2 - 1;
  return x;
}

/** Add a decaying sinusoid (one vibration mode) starting at sample `at`. */
export function mode(out: Float32Array, sr: number, at: number, f: number, amp: number, tau: number, phase = 0, glide = 0): void {
  const n = Math.min(out.length - at, Math.ceil(tau * 7 * sr));
  if (n <= 0) return;
  const attN = sr * 0.001; // 1 ms attack avoids clicks
  if (glide === 0) {
    // rotation recurrence + multiplicative decay (no transcendental per sample)
    const w = (2 * Math.PI * f) / sr;
    const c = Math.cos(w), sn = Math.sin(w);
    const dec = Math.exp(-1 / (tau * sr));
    let x = Math.cos(phase), y = Math.sin(phase), a = amp;
    for (let i = 0; i < n; i++) {
      const nx = x * c - y * sn;
      y = x * sn + y * c;
      x = nx;
      out[at + i] += a * (i < attN ? i / attN : 1) * y;
      a *= dec;
    }
    return;
  }
  let ph = phase;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const ff = f * (1 + glide * Math.exp(-t / Math.max(tau * 0.3, 1e-3)));
    ph += (2 * Math.PI * ff) / sr;
    out[at + i] += amp * (i < attN ? i / attN : 1) * Math.exp(-t / tau) * Math.sin(ph);
  }
}

/** Add a filtered noise burst with exponential decay. */
export function burst(out: Float32Array, sr: number, at: number, dur: number, amp: number, tau: number, rnd: Rnd, type: FilterType, f: number, q: number, attack = 0.0005): void {
  const n = Math.min(out.length - at, Math.ceil(dur * sr));
  if (n <= 0) return;
  const b = white(n, rnd);
  biquad(b, sr, type, f, q);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const att = Math.min(1, t / attack);
    out[at + i] += amp * att * Math.exp(-t / tau) * b[i];
  }
}

/** Add a tone with a frequency/amplitude curve: fAt(t01) Hz, aAt(t01) amplitude, harmonics weights. */
export function tone(out: Float32Array, sr: number, at: number, dur: number, fAt: (u: number) => number, aAt: (u: number) => number, harm: number[] = [1]): void {
  const n = Math.min(out.length - at, Math.ceil(dur * sr));
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    ph += (2 * Math.PI * fAt(u)) / sr;
    let s = 0;
    for (let h = 0; h < harm.length; h++) if (harm[h] !== 0) s += harm[h] * Math.sin(ph * (h + 1));
    out[at + i] += aAt(u) * s;
  }
}

/** Smooth bell envelope 0..1..0 over u in [0,1] with given attack fraction. */
export function bell(u: number, attack = 0.15): number {
  if (u < attack) {
    const a = u / attack;
    return a * a * (3 - 2 * a);
  }
  const r = (u - attack) / (1 - attack);
  return Math.pow(1 - r, 1.6);
}

export function normalize(x: Float32Array, peak = 0.9): Float32Array {
  let m = 0;
  for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]));
  if (m > 0) {
    const k = peak / m;
    for (let i = 0; i < x.length; i++) x[i] *= k;
  }
  return x;
}

/** Fade the last `ms` milliseconds (and first 2 ms) to avoid clicks. */
export function fadeEnds(x: Float32Array, sr: number, ms = 10): Float32Array {
  const n = Math.min(x.length, Math.round((ms / 1000) * sr));
  for (let i = 0; i < n; i++) x[x.length - 1 - i] *= i / n;
  const m = Math.min(x.length, Math.round(0.002 * sr));
  for (let i = 0; i < m; i++) x[i] *= i / m;
  return x;
}

/** Make a loop seamless by cross-fading its tail into its head. */
export function loopify(x: Float32Array, sr: number, ms = 60): Float32Array {
  const n = Math.min(Math.floor(x.length / 3), Math.round((ms / 1000) * sr));
  const out = x.slice(0, x.length - n);
  for (let i = 0; i < n; i++) {
    const a = i / n;
    out[i] = out[i] * a + x[x.length - n + i] * (1 - a);
  }
  return out;
}
