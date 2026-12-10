# Remaining work (after round 1)

State at the end of the first round: all 10 modules implemented, integrated, and through two QA/fix rounds (100 +
57 findings; the large majority fixed). `npx tsc --noEmit` clean, `npm run build` OK, no console errors or
warnings on any quality preset (day and night), ground self-test passes (`node scripts/ground-probe.mjs --params
"test=1&pause=1" --script scripts/ground-selftest.js`), physics suite passes
(`import('/src/vehicle/physicsTests.ts')` via `scripts/shot.mjs --eval`), autopilot laps the Garden Loop in ~10.4 s.

Below: what is still open, roughly by priority. Area names refer to the module map in ARCHITECTURE.md.

## Verify first (not measurable during this round)

- **Performance on a quiet GPU.** Most of the round ran while another GPU-heavy app was open, so frame times were
  only compared relatively. The last clean measurement (before the round-1 fixes) was ~9 ms/frame by day and
  ~28 ms at night on an M2 Pro at 1280×720 "high"; night costs were then cut (grass lighting path, cheaper spot
  shadows, lamp-shadow layers, roaming lamp lights, reflection culling). Re-measure day/night per preset with
  `scratchpad`-style ablations (`__game.pipeline.profile(camera)`, hiding grass/garden) and on a Retina display
  (pixel ratio 1.5–2), and retune presets if "high" misses 60 fps.
- **Audio has never been listened to by a human** — only checked by RMS levels/spectra. Motor whine, surface
  noise, impacts and the garden ambience need a pass by ear (fx-audio).
- **Gamepad** mapping is implemented but untested on real hardware (camera-input-hud).

## Gameplay / feel

- **Drift feel on fresh vs. rutted ground** (vehicle-physics): the footprint "wall" coupling that makes ruts steer
  the car also tends to make the rear wheels ride the front wheels' fresh grooves; round 2 softened it
  (`FOOTPRINT.slideFade`, `wallCap*`). Needs human play-testing to balance "ruts guide you" against "car feels
  on rails". Keyboard power-slides on the packed high-grip line at 9 m/s are still hard to start without a
  handbrake tap.
- **Top speed** rose to ~73 km/h with the rear-biased tuning; new profiles default to an 80 % throttle limit.
  Decide whether the garden wants a lower default (Settings → Throttle limit).
- **Full brake in the air** still nose-dives into a tumble (left as player choice).
- **Autopilot ignores existing ruts** (integration): `GroundSim.grooveOffset(...)` now reports the worn wheel-line
  offset; the demo autopilot could steer into it so demo laps visibly follow the dug line.
- **Choosing where to stand** (camera-input-hud + track): only the 4 authored viewpoints (V cycles, with an
  auto-director). Proposed: `CameraRig.setCustomViewpoint()` + a "stand here" pin in the planner.

## Visual polish

- **Cockpit ("sitting in the car") view**: cabin pillars/roof still take ~45 % of the frame and are flat
  (car-model: slimmer A-pillars, textured/AO cabin; lighting-post: mask sun shafts behind the opaque roof).
- **Dirt flying on the dry dirt patch** is better (visual tread-flick roost added) but launches and power turns
  still throw little real material because 4WD slip stays low; braking spray is weak (fx-audio + ground-sim).
- **Lamp pools** "breathe" slightly when a roaming shadowed lamp light hands over to its decal stand-in
  (garden, Lamps.ts `POOL_GAIN_BY_LAMP`).
- **Twilight**: a short dark dip remains around 20.0–20.25 h / 6.3–6.7 h; garden lamps could follow
  `renderEnv.timeTransition` to remove the last lamp-lag dip during the N transition (garden + lighting-post).
- **Close-up plants** (hydrangeas, cabbages) improved but still read as low-cost assets up close (garden).
- **Headlight on grass**: blades use their own plain-cone light loop without the headlight cookie; the nearest
  blades can still look a little hot (grass `grassLights.ts` vs car-model `HEADLIGHT`).
- **Gravel path** ends abruptly ~30 cm outside the garden gate (terrain-render surround shading).

## Docs / code hygiene

- `src/track/TrackEditor.ts` header still says the game keeps running under the planner; it now freezes the
  simulation and stops 3D rendering while the planner is open.
- `src/core/types.ts` `LapEventType` comment: `'missed'` now means "a later gate was crossed while gate N is
  open"; the lap still counts once the open gate is taken.
- `scripts/` contains module-owner probe tools (`ground-probe.mjs`, `ground-selftest.js`,
  `ground-rut-guidance.js`); `src/vehicle/physicsTests.ts` and `src/game/inputTests.ts` ship in the bundle only when
  imported (they are dev tools).

## Custom gardens / car setup (added after round 1)

- Large custom gardens are memory-heavy (50 × 40 m ≈ 480 MB JS heap, ~4 s load) because the ground keeps ~15
  float fields per 2 cm cell; a coarser grid or Uint16 fields for big gardens would halve that.
- Custom gardens have no trees, so night riding relies on fence lamps + headlights; the middle of a very large
  garden stays dark. A "lamp posts on a grid" option or a moon-brightness boost could help.
- The designer paints softness and ground height and places traffic cones; fixed obstacles (trees, rocks, a shed)
  still cannot be placed. Cone behaviour is calibrated by head-on hits (`Cones.tune`): play-test glancing hits, cones
  under the car and cones on steep painted slopes.
- Painted heights are not limited by slope: a tall mound with a small radius makes walls steeper than the soil's
  angle of repose, which crumble once the car disturbs them (physically right, maybe surprising). The designer could
  warn about slopes steeper than ~35°.
- Windows: Chrome's default ANGLE/Direct3D 11 backend compiles shaders with FXC, which inlines and unrolls everything;
  a big procedural shader can take minutes and trip the GPU watchdog ("Error creating WebGL context"). The ground
  material generator was split per layer for this (terrainMaterials.ts); keep new bake shaders small and check them
  with `node scripts/shot.mjs` on Windows.
- The loose-soil material texture shows a faint seam along two tile edges: periodic cell hashing uses
  `mod(n + g, P)`, which can round to P instead of 0 depending on how a program is compiled (terrainMaterials.ts).
- The car setup's acceleration slider is an ESC current limit (gentle launch, same top speed); top speed is
  calibrated on flat ground (TOP_SPEED_CAL in VehiclePhysics.ts) and reads a little lower uphill / on gravel.

## Opponents (added after the designer round)

- **Play-test the feel**: skills and the car factor are calibrated by lap times on the Garden Loop with the player
  parked away; how racing against them feels (bumping, overtaking, how far they get away) needs a human.
- The racing line ignores surface grip: with few gates it happily cuts across the lawn (legal, like for the player).
  A grip term in RacingLine's relaxation would keep it on the dirt where that is faster.
- Opponents never use the handbrake. They go round a stopped car (planned detour, Detour.ts) but not round a car that
  is merely slow (they follow it, or pass when the line has room). The detour planner sees the other cars where they
  are now (no prediction): a car that drives into a detour makes them stop and plan again. If no way round exists at
  all (a car parked in the only gap), a marshal puts them past it after a few tries. Five cars on a 16 m oval are
  crowded (lots of contacts).
- Opponents do not push grass blades aside (only the player's car feeds the grass shader); their tyres still flatten
  and wear the turf through the ground model.
- No positions / gaps on the HUD (deliberately: no scoring). Names over the cars could help to tell them apart at a
  distance.

## Ideas not started

- Session lap history beyond the HUD list, per-track leaderboards, sharing tracks by link.
- Rain / wet weather (the ground model already has wetness and mud).
- Touch controls for tablets.
