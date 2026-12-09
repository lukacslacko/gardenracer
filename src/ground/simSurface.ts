// Derived tyre parameters from the ground composition. Owner: ground-sim.
//
// Inputs (already in `s`): gravel, loose (m), compaction, wetness, grass, grassFlat (0..1), water depth (m).
// Outputs: mu (peak tyre friction), rollingResistance (F = rr * load), softness (0..1).
//
// The surface is a blend of three "materials" weighted by cover:
//   gravel  wG  = smoothstep(3 mm, 20 mm, gravel)        a thin scatter of stones behaves mostly like the soil below
//   lawn    wL  = grass * (1 - wG)                        living grass cover
//   soil    wS  = 1 - wG - wL                             bare dirt (packed / loose / mud)
//
// Soil:   mu = (0.80 + 0.18 c) * (1 - 0.25 looseF) * (1 - wetF (0.28 + 0.12 looseF))
//           packed dry 0.96 | pristine dirt patch ~0.86 | 12 mm loose ~0.66 | wet packed ~0.69 | mud ~0.43
//         rr = 0.018 + 0.03 (1-c) + looseF (0.09 + 0.09 wetF) + 0.05 wetF
//           packed 0.02 | loose 0.1-0.12 | mud ~0.25 (very draggy, the car bogs down)
// Gravel: mu 0.64 -> 0.58 when deep, a bit less when wet; rr grows with depth (0.05 .. 0.1): it ploughs.
// Lawn:   mu 0.74 healthy, -0.12 when flattened (blades lie in a slippery mat), wet flattened grass ~0.42.
//         rr 0.035 + 0.02 for upright grass (blades drag).
// Water:  a film on top cuts mu up to 25 % and adds drag proportional to depth.
// Softness: loose & wet soil and deep gravel yield, packed soil is hard, lawn is springy.
import type { SurfaceSample } from '../core/types';

const sstep = (e0: number, e1: number, x: number): number => {
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
};

export function deriveSurface(s: SurfaceSample): SurfaceSample {
  const c = s.compaction < 0 ? 0 : s.compaction > 1 ? 1 : s.compaction;
  const grass = s.grass < 0 ? 0 : s.grass > 1 ? 1 : s.grass;
  const flat = s.grassFlat < 0 ? 0 : s.grassFlat > 1 ? 1 : s.grassFlat;
  const wG = sstep(0.003, 0.02, s.gravel);
  const wL = grass * (1 - wG);
  const wS = 1 - wG - wL;
  const wetF = sstep(0.3, 0.95, s.wetness);
  const looseF = sstep(0, 0.012, s.loose);

  const muSoil = (0.8 + 0.18 * c) * (1 - 0.25 * looseF) * (1 - wetF * (0.28 + 0.12 * looseF));
  const rrSoil = 0.018 + 0.03 * (1 - c) + looseF * (0.09 + 0.09 * wetF) + 0.05 * wetF;
  const softSoil = 0.12 + 0.5 * looseF + 0.4 * wetF - 0.2 * c;

  const deepG = sstep(0.02, 0.05, s.gravel);
  const muGravel = 0.64 - 0.06 * deepG - 0.05 * wetF;
  const rrGravel = 0.04 + 1.5 * Math.min(s.gravel, 0.06);
  const softGravel = 0.3 + 0.3 * deepG;

  const muGrass = 0.74 - 0.12 * flat - 0.22 * wetF * (0.5 + 0.5 * flat);
  const rrGrass = 0.035 + 0.02 * (1 - flat) + 0.02 * wetF;
  const softGrass = 0.28 + 0.2 * wetF;

  let mu = wS * muSoil + wG * muGravel + wL * muGrass;
  let rr = wS * rrSoil + wG * rrGravel + wL * rrGrass;
  let soft = wS * softSoil + wG * softGravel + wL * softGrass;
  const w = s.water > 0 ? s.water : 0;
  if (w > 0) {
    mu *= 1 - 0.25 * sstep(0, 0.02, w);
    rr += 2.5 * Math.min(w, 0.05);
    soft += 0.2 * sstep(0, 0.03, w);
  }
  s.mu = mu < 0.25 ? 0.25 : mu > 1.1 ? 1.1 : mu;
  s.rollingResistance = rr < 0.01 ? 0.01 : rr > 0.4 ? 0.4 : rr;
  s.softness = soft < 0 ? 0 : soft > 1 ? 1 : soft;
  return s;
}
