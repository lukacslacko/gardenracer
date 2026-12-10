// What a painted softness level means for each surface of a custom garden: the pristine composition the ground model
// starts from (compaction, loose soil, moisture, gravel depth, turf density). Pure data — used by layout.ts (the game)
// and by the garden designer (labels). Owner: garden agent.
//
// s = level / SOFT_MAX in [0, 1]; SOFT_NORMAL / SOFT_MAX = 0.4 reproduces the ground as it was before softness could
// be painted, exactly. Calibrated with the ground-sim probe's virtual car (identical straight passes at 4 m/s,
// rut depth after 10 / 40 passes):
//   dirt    firm 3.5 / 8 mm   normal 7 / 10   soft (0.7) 12 / 14   very soft 19 / 21   (wet dirt by a puddle 15 / 17)
//   lawn    firm 1.4 / 5      normal 2.7 / 6  soft (0.7) 4 / 9     very soft 15 / 22, turf gone after ~10 passes
//   gravel  firm 10 / 14      normal 19 / 25  soft (0.7) 23 / 30   very soft 28 / 31
// Softer ground also looks it in the game: damp soil is darker, loose soil crumbly, deep gravel ploughs.
import { SOFT_MAX, SOFT_NORMAL } from './gardenDef';

/** piecewise-linear table: knots at s = 0, 0.4 (normal), 0.7, 0.85, 1 */
type Table = readonly [number, number, number, number, number];
const KNOTS = [0, SOFT_NORMAL / SOFT_MAX, 0.7, 0.85, 1] as const;

function lookup(t: Table, s: number): number {
  if (s <= 0) return t[0];
  for (let i = 1; i < KNOTS.length; i++) {
    if (s <= KNOTS[i]) {
      const a = KNOTS[i - 1];
      const f = (s - a) / (KNOTS[i] - a);
      // (this form returns the knot values exactly at the knots)
      return t[i - 1] * (1 - f) + t[i] * f;
    }
  }
  return t[t.length - 1];
}

/** Bare soil: compaction, loose-layer factor (x the garden's ~4 mm), moisture. */
const DIRT_C: Table = [0.85, 0.5, 0.25, 0.15, 0.06];
const DIRT_L: Table = [0.25, 1, 2.25, 3, 3.75];
const DIRT_W: Table = [0.06, 0.12, 0.38, 0.6, 0.8];
/** Lawn: compaction of the soil under the turf, moisture, turf density factor. */
const LAWN_C: Table = [0.5, 0, 0, 0, 0];
const LAWN_W: Table = [0.05, 0.12, 0.6, 0.72, 0.83];
const LAWN_G: Table = [1, 1, 1, 0.97, 0.93];
/** Gravel: layer depth (m), compaction of the soil below, moisture, loose-soil factor. */
const GRAVEL_D: Table = [0.012, 0.035, 0.05, 0.057, 0.065];
const GRAVEL_C: Table = [0.85, 0.6, 0.4, 0.32, 0.25];
const GRAVEL_W: Table = [0.08, 0.12, 0.2, 0.25, 0.3];
const GRAVEL_L: Table = [0.5, 1, 1.5, 1.75, 2];

export const dirtCompaction = (s: number): number => lookup(DIRT_C, s);
export const dirtLooseFactor = (s: number): number => lookup(DIRT_L, s);
export const dirtWetness = (s: number): number => lookup(DIRT_W, s);
export const lawnCompaction = (s: number): number => lookup(LAWN_C, s);
export const lawnWetness = (s: number): number => lookup(LAWN_W, s);
export const lawnDensity = (s: number): number => lookup(LAWN_G, s);
export const gravelDepth = (s: number): number => lookup(GRAVEL_D, s);
export const gravelCompaction = (s: number): number => lookup(GRAVEL_C, s);
export const gravelWetness = (s: number): number => lookup(GRAVEL_W, s);
export const gravelLooseFactor = (s: number): number => lookup(GRAVEL_L, s);

/** Short names for a softness level, per surface (lawn, dirt, gravel). */
const WORDS: ReadonlyArray<readonly string[]> = [
  ['Dry & firm', 'Firm', 'Normal', 'Damp', 'Wet', 'Soggy'],
  ['Hard-packed', 'Firm', 'Normal', 'Loose', 'Soft & damp', 'Muddy'],
  ['Thin & packed', 'Thin', 'Normal', 'Deep', 'Deeper', 'Deep & loose'],
];

/** What the ground of surface `kind` (0 lawn, 1 dirt, 2 gravel) is like at softness `level` (0..SOFT_MAX). */
export function softnessWord(kind: number, level: number): string {
  const s = level / SOFT_MAX;
  const w = WORDS[kind] ?? WORDS[1];
  const i = s < 0.12 ? 0 : s < 0.3 ? 1 : s < 0.5 ? 2 : s < 0.68 ? 3 : s < 0.88 ? 4 : 5;
  return w[i];
}

/** One-line description of how the surface drives at that softness. */
export function softnessBlurb(kind: number, level: number): string {
  const s = level / SOFT_MAX;
  if (kind === 0) {
    if (s < 0.3) return 'Dry turf on firm soil: barely marks, wears slowly';
    if (s < 0.5) return 'Ordinary lawn: a used line wears to a brown track';
    if (s < 0.88) return 'Damp lawn: the turf wears through sooner';
    return 'Soggy lawn: tears up within a few laps and ruts like mud';
  }
  if (kind === 2) {
    if (s < 0.3) return 'A thin scatter of stones on hard soil: shallow grooves';
    if (s < 0.5) return 'Pea gravel: the stones plough aside into grooves';
    return 'Deep loose gravel: deep grooves, high berms, draggy';
  }
  if (s < 0.3) return 'Packed, dry soil: hard to mark, lots of grip';
  if (s < 0.5) return 'Garden soil: a used line packs and ruts slowly';
  if (s < 0.88) return 'Loose, damp soil: ruts quickly, throws dirt';
  return 'Wet mud like the edge of a puddle: deep ruts, slippery';
}
