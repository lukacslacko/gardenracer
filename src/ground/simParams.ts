// Tunable coefficients of the ground model. Owner: ground-sim.
//
// The model is "physically motivated, game-calibrated": every process follows a real mechanism (pressure-sinkage,
// bearing failure, slip-work erosion, angle of repose, ...) but the coefficients are scaled so that a 4 kg 1:8 car
// visibly changes a garden within a few minutes of driving instead of a few weeks. See GroundSim.ts for the model.
//
// The live object is `ground.params` (a copy of DEFAULT_SIM_PARAMS) and may be changed at runtime for tuning.

export const DEFAULT_SIM_PARAMS = {
  // ---- contact patch ----------------------------------------------------------------------------
  /** radial tyre stiffness (N/m) — tyre deflection = load / stiffness sets the patch length on hard ground */
  tyreStiffness: 4000,
  /** extra sinkage (m) at softness 1, lengthens the patch on soft ground */
  softSink: 0.008,
  /**
   * sustained static load: a stationary loaded tyre counts as one consolidation pass every `creepTime` seconds
   * (compaction, bearing failure, grass flattening — all bounded, so a parked car leaves a shallow imprint and the
   * ground then stops changing). Bulldozing, turf wear, gravel push and cyclic creep need rolling load cycles.
   */
  creepTime: 3,
  /** contact segments longer than this (m) are treated as a teleport (only the end point is applied) */
  teleportDist: 1.2,
  /** long segments are split into pieces of at most this length (m) */
  maxSegment: 0.24,

  // ---- reference pressure ------------------------------------------------------------------------
  /** ~static wheel pressure of the car (Pa); most rates are expressed per pass at this pressure */
  pRef: 5000,

  // ---- compaction of the firm soil ------------------------------------------------------------------
  /** equilibrium compaction at pRef; c_eq = cEqRef * (p / pRef)^cEqExp */
  cEqRef: 0.88,
  cEqExp: 0.35,
  /** fraction of the gap to c_eq closed per pass (dry soil, no grass/gravel) */
  kCompact: 0.22,
  /**
   * surface sinkage (m) when soil goes from compaction 0 to 1 (volume destroyed). Kept moderate: most of a worn
   * line's relief should come from soil that was moved (swept-off loose layer, berms), not from soil that vanished.
   */
  sinkFull: 0.009,
  /** grass roots carry load: compaction rate * (1 - rootCompactShield * grass) */
  rootCompactShield: 0.65,
  /** the turf mat springs back: compaction sinkage * (1 - rootSinkShield * grass) */
  rootSinkShield: 0.7,
  /** grass roots reinforce the soil: effective compaction for strength = c + (1-c) * rootStrength * grass */
  rootStrength: 0.6,

  // ---- loose layer under a rolling tyre -------------------------------------------------------------
  /**
   * fraction of the loose layer compacted into firm soil per pass at pRef. Smaller than the bulldozing rate: a
   * rolling tread sweeps most loose soil off the line (it collects as loose "marbles" beside it) before packing it.
   */
  kLooseCompact: 0.1,
  /** a thin dusting (< ~4 mm) is pressed into the packed line faster: rate * (1 + thinLooseCompact) as L -> 0 */
  thinLooseCompact: 2,
  /** volume fraction lost when loose soil is compacted into firm soil */
  looseVoid: 0.25,
  /** fraction of the loose layer bulldozed sideways per pass */
  kLoosePush: 0.4,
  /** extra lateral bulldozing per m/s of lateral slide relative to speed (corner berms on the outside) */
  slidePush: 6,

  // ---- bearing failure (plastic flow -> rut + berms) ---------------------------------------------------
  /** bearing capacity (Pa) of dry, fully compacted soil at the original surface */
  qBear: 14000,
  /** strength gain with depth below the original surface: (1 + depth/hardDepth)^2 */
  hardDepthDry: 0.015,
  hardDepthWet: 0.03,
  /** rut deepening per pass (m) at twice the bearing capacity */
  zPlastic: 0.0022,
  /** hard cap per pass (m) */
  zPlasticMax: 0.004,
  /**
   * cyclic creep below the bearing capacity (m per pass at p = q_c): every load cycle leaves a little permanent
   * shear deformation (soil flows to the sides, into the berms). Rate ~ (p/q_c)^2 with q_c = qBear (0.45 + 0.55 c)
   * (1 + depth/creepDepthDry) in dry soil (wet soil: q_c = q_b as before, so mud ruts keep their ceiling): packing
   * and depth slow it gently (far less than they raise the failure load), so a used line keeps deepening lap after
   * lap — consistently driven dry dirt-patch wheel lines reach ~1.5 cm after 100 passes and ~2 cm after 200 — and it
   * fades out towards the dry subsoil floor (digFloorDry), so ruts stay bounded. Turf suppresses it.
   */
  zCyclic: 0.0024,
  creepDepthDry: 0.016,
  /** stress ratio p/q_c above which creep stops growing (the soil fails plastically instead, zPlastic) */
  creepRatioMax: 1.5,
  /** share of bulldozed material that ends up in front of the tyre (bow wave), the rest goes to the sides */
  bowShare: 0.12,

  // ---- slip digging (slip work -> excavation) ---------------------------------------------------------
  /** slip velocity (m/s) at which the tyre shear stress saturates at mu * p */
  slipSat: 0.4,
  /** excavation per unit slip work (m per J/m^2 == m^3/J) for each material */
  kDigGravel: 1.6e-6,
  kDigLoose: 1.1e-6,
  kDigFirm: 3.5e-7,
  /** wet soil is much easier to churn */
  wetDigBoost: 1.8,
  /** max firm soil dug per cell per call (m), keeps a single huge-slip call sane */
  maxDigPerCall: 0.004,
  /**
   * depth below the original surface (m) where the subsoil can no longer be dug by wheelspin (stony hardpan); firm
   * digging fades out from 60 % of it. Holes from spinning in place saturate instead of deepening forever.
   */
  digFloorDry: 0.05,
  digFloorWet: 0.08,
  /** share of dug material thrown as ejecta at high wheelspin / high lateral slide */
  ejectSpin: 0.72,
  ejectSlide: 0.35,
  /**
   * of the dug material that is not thrown, the share left in the roost mound right behind the patch under
   * wheelspin; the rest spills off the tread edges beside the line (all of it goes sideways when sliding)
   */
  roostBackShare: 0.6,

  // ---- grass ---------------------------------------------------------------------------------------
  /** flattening per pass (fraction of the remaining upright grass) */
  kFlatten: 0.5,
  /**
   * rolling wear of the turf per pass at pRef (cover fraction, dry turf). Game-calibrated: a lap line on the lawn
   * yellows and thins visibly within ~15 laps and is worn to a bare brown line after ~40-50 laps.
   */
  kTrample: 0.02,
  /** thinned turf has lost its protective mat and wears faster: rate * (1 + boost * (1 - grass / grass0)) */
  trampleDamageBoost: 1.0,
  /** turf tearing per unit slip work (cover fraction per J/m^2) */
  kTear: 1 / 1100,
  /**
   * recovery time constant (s) of flattened, healthy grass (damaged grass recovers slower): blades pressed down by
   * a single lap stay visibly matted for a quarter of an hour and are gone after ~1 h
   */
  flatTau: 900,
  /** a dense mat of flattened blades holds itself down: recovery rate * (1 - flatMatHold * grassFlat) */
  flatMatHold: 0.6,
  /**
   * damage memory: a regularly used line stays matted. Recovery time = flatTau * (1 + flatDamageSlow * damage +
   * flatCompactSlow * smoothstep(0.5, 0.85, compaction)), damage = 1 - grass / grass0.
   */
  flatDamageSlow: 6,
  flatCompactSlow: 3,

  // ---- gravel ---------------------------------------------------------------------------------------
  /**
   * fraction of the gravel under the tyre pushed aside per pass at pRef (x (1 + 2.5 slip) x lateral-slide factor).
   * Loose pea gravel is very mobile: a used line shows grooves after a few passes and soil after ~20 car passes.
   */
  kGravelPush: 0.1,
  /** displaced stones are heaped into windrows this many cells beyond the tyre edge (random in the range) */
  gravelWindrow0: 0.3,
  gravelWindrow1: 1.8,

  // ---- water ---------------------------------------------------------------------------------------
  /** fraction of wet loose soil (mud) that sticks to the tyre per pass */
  mudPick: 0.05,
  /** max mud carried per tyre (m^3) */
  mudCapacity: 6e-6,
  /** carried mud is shed exponentially over this distance (m) on drier ground */
  mudDropDist: 1.2,
  /** distance (m) over which a wet tyre dries out on dry ground */
  tyreDryDist: 3.5,
  /** drying time constant (s) of wet tyre tracks back to the base moisture */
  dryTau: 70,

  // ---- slope relaxation (angle of repose) --------------------------------------------------------------
  tanReposeLoose: 0.67, // ~34 deg
  tanReposeGravel: 0.78, // ~38 deg
  tanReposeMud: 0.36, // ~20 deg, wet loose soil flows
  tanFirm: 1.4, // ~55 deg, cohesive soil walls crumble beyond this
  tanFirmWet: 0.7,
  /** fraction of the excess height difference moved per relaxation sweep */
  relaxRate: 0.22,
  /** a touched tile keeps relaxing at least this long (s) */
  relaxHold: 2.5,

  // ---- budgets --------------------------------------------------------------------------------------
  /** relaxation tiles (16x16 cells) processed per tick */
  relaxTilesPerTick: 16,
  /** slow-process tiles (grass recovery, drying) processed per tick */
  slowTilesPerTick: 6,
  /** each slow tile is updated at most every `slowPeriod` seconds */
  slowPeriod: 1.0,

  // ---- ejecta ---------------------------------------------------------------------------------------
  /** emission interval (s) per wheel and kind */
  emitInterval: 1 / 60,
  /** emit earlier when this much volume (m^3) accumulated */
  emitMaxVolume: 2.5e-6,
  /** tiny amounts are held back; below this volume after `emitHold` s they are re-deposited locally */
  emitMinVolume: 1.5e-8,
  emitHold: 0.3,
  /** dust puffs per second per (m/s above 1.5) on dry loose dirt */
  dustRate: 4,
  /** water spray per second per (m water depth * m/s) */
  splashRate: 500,
};

export type SimParams = { -readonly [K in keyof typeof DEFAULT_SIM_PARAMS]: number };

export function makeSimParams(): SimParams {
  return { ...DEFAULT_SIM_PARAMS };
}
