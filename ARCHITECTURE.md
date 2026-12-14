# Garden Racer — architecture & module contract

A browser 3D game: drive a 1:8 electric RC off-road car (a "truggy") around a back garden with dirt, gravel and
lawn. **The ground is a live simulation**: every wheel pass compacts, ruts, scuffs and throws material; repeated laps
dig real tracks that change how the car drives. Day and night (garden lamps, headlights). Camera: chase, cockpit
("sitting in the car"), or standing in the garden. Players define tracks by drawing gates between obstacles on a map
and race timed laps.

Stack: Vite + TypeScript (strict) + three.js r187 (WebGL2, `WebGLRenderer`). No runtime network assets: all
textures/geometry/audio are generated procedurally at startup (small generated files under `public/` are OK).

## Gardens (built-in and custom)

`src/world/gardenDef.ts` defines custom gardens and their localStorage store: size; on one 10 cm grid the painted
lawn/dirt/gravel, a softness level per cell (0..20, `SOFT_NORMAL` = 8 is the ground as it was before softness) and a
ground height offset per cell (mm); puddles; traffic cones; fence lamps; bumpiness. The new fields are optional in
storage (`sanitizeGarden` fills them), so older gardens load unchanged. `src/world/softness.ts` says what a softness
level means per surface (compaction, loose soil, moisture, gravel depth, turf density — calibrated rut depths in its
header); the normal level reproduces the old composition exactly. `main.ts` picks the garden (saved choice,
`?garden=<id>`, or the test hook `?demoGarden=WxD`), calls `configureWorld(width, depth)` and only then dynamically
imports the game, so every module evaluates `WORLD`, `GRID` and `layout.ts` for that garden. `layout.ts` builds
either the authored back garden or the custom one (`IS_CUSTOM_GARDEN`, `GARDEN_ID`, `GARDEN_NAME`, `PLAY_AREA`);
feature areas that only exist in the authored garden (flower bed, veg patch, patio, jump, gravel path) are "nowhere"
in custom gardens. Painted heights enter `baseHeightAt` through bicubic (Catmull-Rom) interpolation of the mm grid,
skipping 8 × 8-cell blocks without height. `CONES` are the custom garden's traffic cones; `CONE_OBSTACLES` /
`MAP_OBSTACLES` give them to the track planner (map, gate anchors, `OBSTACLE_BY_ID`) — they are not in `OBSTACLES`,
which physics, particles and cameras treat as fixed. `LAYOUT_SIGNATURE` (a hash of the custom garden's ground-shaping
content, 0 for the authored garden) is mixed into the save fingerprint, so wear is never restored onto an edited
garden. Tracks (`TrackStore`) and ground saves (`Persistence`) are stored per garden. The Garden Designer UI lives in
`src/designer/` and must not import three.js or `layout.ts` (pure modules like `gardenDef.ts` / `softness.ts` are
fine); playing a garden reloads the page.

`src/world/circuits.ts` defines the two Orchard gardens. They use the painted grid path (`IS_CUSTOM_GARDEN`)
and have their own storage keys. They are generated on demand and never written to the list of player gardens.
Tangent arcs and connecting straights define the dirt, gravel, ridges and gate positions. Both directions share
the start line. The reverse track reverses the remaining gate order and flips every crossing direction.
`DEFAULT_GARDEN_ID` is Orchard Circuit. `BACK_GARDEN_ID` retains the legacy value `default` and unsuffixed
storage keys. `backGarden.ts` samples its original procedural surfaces and relief for the designer. The designer
copies the garden and records its source as `basedOn`. Each copy gets its own prefixed route IDs and independent records.
`scenery.ts` checks object limits and fence clearances. `layout.ts` turns saved objects into fixed obstacles
with stable IDs for gate anchors. `Minimap.ts` caches a reduced GroundMap, then draws current gates and cars
each frame using the same world coordinates as the planner.
Run `npm run test:circuits` to validate routes, saved copies and three simulated keyboard laps each way on Orchard Short.

### Opponents (`src/game/`)
Up to 5 AI cars (Settings → Opponents: count, `aiSkill` 0..1, `aiCar` 0.7..1.3) race round the active track. Each is
a full `VehiclePhysics` with its own `carId` (1..): its wheels use their own slots in the ground model
(`WheelGroundContact.wheel = carId * 4 + i`, `simWheel` MAXW = 32), its `impact` / `bushContact` events carry `car`,
and it never emits `carReset` (that event is the player's: lap timer, cones, camera). `CameraRig` / `Input` only shake
/ rumble for `car` 0. Its `CarModel` uses `{ opponent: { hue, tint } }`: team colours by a livery hue rotation + tint of
the white paint in the shell shader (every car runs that code, the player's with identity values, so no new
programs), and no real light (lens LEDs and tail glow only — the lights budget). Its car = the player's car setup
(`setTuning`) scaled by `aiCar` in motor speed, stall torque and tyre grip.
`RacingLine.buildRacingLine(track)`: a closed line through every gate's passage (in the gate's direction), relaxed
for low bending energy plus a little path length (`LINE_TUNE.shorten`), clear of obstacles and the fence, resampled
every 0.25 m with curvature and free lateral room per point. This reference stays fixed so the cars can compare
positions even as the fast route changes.

`TerrainLine` surveys 33 possible offsets at 15 cm spacing, out to 2.4 m either side where gates, bends and
obstacles allow. Each sample scores both tyre tracks using the live grip, rolling resistance, wet softness, water
depth and wear relative to the pristine surface. Dynamic programming picks a closed route, charging for lateral
moves. The route can cross water when no better way exists. All drivers share one initial survey and refresh two
cross-sections per tick. Each sweep updates the smoothed offsets, curvature, grip and jump measurements.

`OpponentDriver` builds a speed profile for that route using its own grip budget, corner errors, jump limits and
backwards braking pass. The profile keeps a positive minimum speed across crests with no run-out. Traffic and
collision checks can still demand a full stop. Pure pursuit steers towards a point on the route with a slowly
changing, seeded aim error. Drivers differ in reaction time, braking margin, slide correction and throttle control.
The physics handles ruts and slides for every car.

`Racecraft` updates at 30 Hz. It estimates where cars will overlap, compares both passing sides for surface cost,
clearance and other traffic, and favours sticking to an open side. Drivers can brake later to pass or cover the
inside when pressed. They leave space alongside, wait behind a manoeuvring car and slow for a stopped car beyond
a crest. A car with little forward progress may still be sliding across the line. Estimate its lateral stopping
distance, allow for steering already taking effect and use a shorter pursuit distance for an evasive move on
a straight. The slow detour planner waits until the following car has slowed down and the obstruction has settled.
`OpponentDriver` keeps control of reversing and recovery.

`RaceRecorder` samples the post-contact state and applied controls every sixth physics tick. It reuses a 3,600-frame
ring and keeps up to 2,048 recent events. A change in track ID or gate signature starts a fresh recording.
The exported `gardenracer-race` JSON includes the column order, car names, driver modes and setup history.
Frame and event times are simulation seconds. Subtract the first frame time for the viewer timeline. Wheel rut
depths are positive for depressions and null for wheels off the ground. The ground image is generated on demand
by `GroundMap` at 10 cm resolution. `public/replay.html` renders the recorded poses directly with no physics or storage access.

**Going round a stopped car** (`Detour.ts`): when there is no room beside it on the line (or the car is stuck, or
boxed in), `planDetour` runs a small hybrid A* over the car's own moves — arcs of its turning circle (tightest at 0.8
of the servo's full range), forwards and backwards, 0.2 m steps, 0.1 m x 32-heading lattice — from where the car is
to the racing line 1.4 m (else 2.8 m) past the stopped car, arriving along it. Footprint = 3 circles; obstacles from
a `ClearanceField` of the garden (distance to obstacles / fence, 8 cm cells, built per track), the slow cars as boxes;
gates are ignored (a blocked gate is skipped). A car that starts out touching something may move 1.2 m without
getting closer (getting out). Heuristic: a grid Dijkstra from the goal round the obstacles. Limits: 6000 states /
5 ms, and one search per 40 ms of game time for all the cars (`planClock`); typical 1–3 ms, worst ~7 ms. The
driver follows the plan by pure pursuit at a crawl (slower in the tight bends: the servo range shrinks with speed),
re-plans when a car moves into it or it gets off it, and drops it when the stopped car drives off. Below 5 m/s a
guard projects the steering arc against the field and the stopped cars: tighter turn at a crawl, or stop and plan.
After repeated failed detours or five seconds pushing hard without moving, a marshal puts the car back on the line.
A car on its roof is righted in place.

`Opponents.contacts()`: car against car (sphere sets of hull, cab, wing, bumpers, wheels), two-body impulses with a
separation bias, once per tick. `regroup()` (Game: after placing the player on T, track activation, init) lines them
up on the line behind the start. Opponents' sounds: `AudioEngine.updateOpponents()` (a `CarSound` per car, equal-power
panner, distance / air absorption / Doppler).

### Traffic cones (`src/world/Cones.ts`)
Light rigid bodies (0.35 kg, low centre of mass) stepped by `Game.tick` after the car (`cones.step(TICK_DT)`, 4
substeps for awake cones): base corners + tip against the live ground (sequential impulses, Coulomb friction that
rises while the base slides fast, so a hit cone trips over its leading edge instead of being bulldozed upright),
the fence, other cones, and the car as a moving collider (hull box against points on the cone's surface; bumper /
cab / wheel spheres against the tapered body analytically; pose interpolated through the tick) with two-body
impulses (`VehiclePhysics.propInvMass` / `applyPropImpulse`). Resting cones sleep. One `InstancedMesh`, in the scene
before the GPU warm-up; `cones.update(alpha)` interpolates the poses. `carReset` (not in place) and `groundReset` set
every cone up at home again. Impacts go out as `impact` events with `target: 'cone'` (plastic knock). `cones.tune`
holds the friction / restitution calibration (see its comment).

## Conventions

- Units: metres, seconds, kg, radians, Newtons. **Y is up.** Garden centred on the origin: x ∈ [WORLD.minX, WORLD.maxX]
  (east +), z ∈ [WORLD.minZ, WORLD.maxZ] (south +); the authored back garden is 28 × 20 m.
  On the 2D map, +x is right and +z is down.
- Car (chassis) frame: **+X right, +Y up, −Z forward**, origin = centre of mass. Yaw ψ about +Y: forward =
  (−sin ψ, 0, −cos ψ). Wheel order everywhere: 0 FL, 1 FR, 2 RL, 3 RR.
- Steering: `ControlInput.steer` + = right; `WheelState.steer` (rad) + = wheel turned right → wheel pivot
  `rotation.y = -steer`. Rolling forward = `spin` increasing → spinner `rotation.x = -spin`.
- Ground lateral axis for a heading (fx, fz): right = (−fz, fx).
- Ground grid: `GRID` in `src/core/config.ts` — 2 cm cells (1400 × 1000 for the back garden, up to 2500 × 2000). Cell (i, j) centre at
  `x = minX + (i+0.5)*cell`, `z = minZ + (j+0.5)*cell`, index `k = j*nx + i`. GPU textures use the same layout
  (texel (i,j) ↔ cell (i,j), uv = ((x−minX)/width, (z−minZ)/depth), no flipY, linear filtering).
- Fixed simulation tick: `TICK_DT = 1/120 s`. Physics may substep internally.
- No per-frame allocations in hot paths (reuse vectors/arrays). TypeScript must pass `npx tsc --noEmit` with 0 errors.

## Module map and owners

| Path | Owner agent | Responsibility |
|---|---|---|
| `src/core/*` | integrator | config, shared types, event bus, URL params, math/noise |
| `src/world/layout.ts` | integrator (frozen) | authored garden: obstacles, fence, surfaces, base height, puddle, viewpoints, default track |
| `src/game/Game.ts`, `src/game/gpuWarmup.ts`, `src/main.ts`, `src/game/Autopilot.ts`, `index.html` | integrator | construction, GPU warm-up, loading screen, main loop, actions, test hooks |
| `src/ground/GroundSim.ts`, `src/persist/Persistence.ts` | **ground-sim** | CPU deformation model, surface properties, ejecta, persistence |
| `src/ground/GroundTextures.ts`, `src/ground/TerrainRenderer.ts` (+ new `src/ground/terrain*`) | **terrain-render** | GPU mirrors of ground fields, LOD terrain mesh, PBR ground materials |
| `src/ground/Grass.ts` (+ new `src/ground/grass*`) | **grass** | instanced 3D grass reacting to wear/flattening |
| `src/vehicle/VehiclePhysics.ts`, `src/vehicle/VehicleSpec.ts` (+ new `src/vehicle/physics*`) | **vehicle-physics** | rigid body, suspension, tyres, drivetrain, collisions, ground coupling |
| `src/vehicle/CarModel.ts` (+ new `src/vehicle/model*`) | **car-model** | detailed RC car visuals, animated suspension/steering, lights, ghost |
| `src/world/Garden.ts` (+ new `src/world/*` except layout.ts) | **garden** | fence, trees, bushes, lamps + lights, shed, rocks, flowers, puddle water, surroundings |
| `src/render/*` | **lighting-post** | renderer, sky, sun/moon, day/night, env map, fog, post-processing, quality |
| `src/fx/*`, `src/audio/*` | **fx-audio** | particles (dirt/gravel/grass/dust/water), procedural audio |
| `src/game/CameraRig.ts`, `src/game/Input.ts`, `src/ui/*` | **camera-input-hud** | cameras, keyboard/gamepad, HUD, help, menus |
| `src/track/*` | **track** | track store, gate editor map UI, lap timing, ghost replay, 3D gate markers |

Rules for module owners: edit only your files (create new ones inside your area freely). Keep the public API used by
`Game.ts` working (you may extend it). If you truly need a change in `Game.ts`/`core`, keep it minimal and report it.
`layout.ts` is frozen — report layout problems instead of editing.

## Per-frame order (Game.frame)

```
(track planner open > 2 frames: input.poll, editor.update, audio (silenced), hud — nothing else, no 3D render)
input.poll(dt)
while (acc >= TICK_DT): tick()          // autopilot|input → physics.step(TICK_DT) → opponents.step (drivers + their
                                         // physics) → opponents.contacts (car vs car) → cones.step → ground.tick → lapTimer.tick
                                         // (no ticks while paused or while the planner is open; no physics step
                                         // while the marshal holds a righted car, see Tracks)
renderState = lerp(prev, current pose)   // wheels shared with physics.state
driver hints (on its side / roof → "Press R"; pushing into an obstacle → "back out with S"; blocked both ways → R)
particles.update(dt, camera, night)
groundTex.sync()                         // dirty rects → GPU
car.update(dt, renderState, night); opponents.update(alpha) (their car models); cones.update(alpha); ghost pose
cameraRig.update(dt, renderState, car)
terrain.update(camera); grass.update(dt, camera, time, night); garden.update(dt, time, night, camera, renderState)
lighting.update(dt, carPos, camera); gateMarkers.update(...); editor.update(...) if open
audio.update(dt, physics.state, camera, paused); hud.update(dt, data)
pipeline.render(camera, dt, night)
```

Construction order: RenderPipeline → Lighting → GroundSim (+ Persistence.load) → GroundTextures → TerrainRenderer →
Grass → Garden → VehiclePhysics → CarModel (+ ghost CarModel) → Opponents → Cones → Particles (ground.onEjecta → particles.spawn) →
CameraRig → Input → Hud → AudioEngine → TrackStore/LapTimer/GateMarkers/TrackEditor → GPU warm-up
(`Game.prewarmGpu`, see the lights section) → `ready`. `index.html` shows a loading screen until then (main.ts fades
it out once init() resolves; removed at once with `?test=1`).

## Key contracts (see the TypeScript for exact signatures)

### GroundSim (`src/ground/GroundSim.ts`) — the heart of the game
Fields (Float32Array, one value per cell): `height` (absolute surface, what everything collides with and renders),
`base` (pristine), `grass` 0..1, `grassFlat` 0..1 + `flatDirX/Z`, `gravel` (layer thickness m), `loose` (loose soil
thickness m), `compaction` 0..1, `wetness` 0..1.
- Queries: `heightAt(x,z)` (bilinear), `normalAt(x,z,out,span?)`, `sample(x,z,out: SurfaceSample)` (fields + derived
  `mu`, `rollingResistance`, `softness`), `waterDepthAt(x,z)`, `sampleField(field,x,z)`, `cellIndex(x,z)`.
- `applyWheel(c: WheelGroundContact)`: called by physics for each wheel in contact, once per tick (or substep) with
  the swept contact segment, load and slip velocities. Must deform the ground physically plausibly (compaction &
  sinkage, ruts, berms pushed to the sides, material dug by wheelspin/sliding, grass flattening then tearing to bare
  soil, gravel scattering/thinning to expose soil) **conserving material volume** except for compaction.
- `onWheelSweep(c, surface)` passes each valid contact and its pre-deformation surface to Particles for visual dust.
- Material leaving the ground goes out through `onEjecta(e: Ejecta)` (the Ejecta object may be reused by the caller —
  receivers copy). Ejecta with `volume > 0` must be put back with `deposit(x,z,volume,kind,radius)` where it lands
  (Particles does that).
- `tick(dt)`: slow processes (slope relaxation / angle of repose for disturbed areas, grass flattening recovery, …).
- Dirty tracking: every change calls `markDirty(i0,j0,i1,j1)`; `takeDirtyRects()` is consumed by GroundTextures once
  per frame. `reset()` restores the pristine garden. `persistentFields()` lists what Persistence stores.
- Budget: `applyWheel` ×4 + `tick` ≤ ~1.5 ms per 120 Hz tick on an M2.

### GroundTextures (`src/ground/GroundTextures.ts`)
`heightTex` (R32F, shares memory with `GroundSim.height`), `surfaceTex` (RGBA8: R grass, G gravel/0.04 m,
B loose/0.03 m, A compaction), `surfaceTex2` (RGBA8: R grassFlat, G flatDirX·½+½, B flatDirZ·½+½, A wetness).
`uniforms` (shared objects: `uHeightTex, uSurfaceTex, uSurfaceTex2, uGroundMin, uGroundSize, uGroundTexel`) and
`GROUND_GLSL` (declares those uniforms + `groundUV, groundHeight, groundSurface, groundSurface2, groundNormal`) let any
shader sample the live ground. `sync()` uploads only dirty sub-rectangles (manual `texSubImage2D`).

### VehiclePhysics (`src/vehicle/VehiclePhysics.ts`)
`state: VehicleState`, `prevPosition/prevQuaternion` (pose before the last step, for interpolation), `spec`,
`reset(x,z,yaw,inPlace=false)` (emits `carReset {inPlace}`; in-place flips keep the running lap), `step(dt, input: ControlInput)`. Emits `impact` and `bushContact` on the bus. Collides with
`OBSTACLES` (cylinders/boxes; bushes are soft) and `FENCE`. Must sample the ground across each tyre's width so ruts and
berms steer the car; uses `SurfaceSample.mu/rollingResistance/softness`; calls `ground.applyWheel` for wheels in
contact. ESC: throttle < 0 brakes while moving forward, reverses when stopped.

### CarModel (`src/vehicle/CarModel.ts`)
`root`, `update(dt, state, night)`, `setHeadlights(on)`, `headlightsOn`, `cockpitEye`/`hoodEye` (chassis-local),
option `{ghost: true}` (translucent, no lights, no shadows).

### Lights & shadows budget (important: avoids shader recompiles and the 16 texture-unit limit)
- Lighting: 1 `DirectionalLight` (sun by day, moon by night — same object), 1 `HemisphereLight`, `scene.environment`.
- Garden: 6 lamp `SpotLight`s, listed in `garden.lampLights` (shadows on a roaming subset; `shadow.autoUpdate = false`,
  request `needsUpdate` only when useful).
- CarModel: 2 headlight `SpotLight`s (≤ 1 casts shadow) + ≤ 1 `PointLight`, listed in `car.lights`; `car.lightsActive`.
- **Visibility policy (Game.applyLightVisibility):** every light costs shading time in every lit material even at
  intensity 0, so Game hides the lamp lights by day (night ≤ 0.02 *and* every lamp light faded below 0.01 cd) and the
  car lights while they are off (`car.lightsActive`).
- **GPU warm-up (Game.prewarmGpu, before `ready`, behind the loading screen):** (1) `compileAsync` of the scene for
  all four lamp/car light combinations in parallel, with a render target bound (programs for render targets differ
  from screen programs); (2) real off-screen draws at ¼ internal resolution with `SceneExposure` (gpuWarmup.ts:
  frustum culling off, hidden objects shown, empty instanced pools given one instance), by day (sun) through the
  light combinations in an order that contains every ordered pair of states (a frame's shadow passes still use the
  previous frame's light counts, so each toggle needs its own shadow-depth programs) and by night (moon) through each
  combination once, every shadow map redrawn each time; per state the puddle reflection is rendered from a camera over the puddle, and by
  day one frame looks into the sun (shaft passes). This builds programs, shadow-depth programs, the driver's
  pipeline state per target format (MSAA scene target, reflection target, shadow maps) and texture uploads, so
  day/night and headlight toggles, the first sunrise and the first dirt at night do not stall (worst frame ≈ the
  steady-state frame). Anything visible to a camera must therefore be in the scene by the end of init. With
  `?debug=1`, `ProgramWatch` logs every program compiled after the warm-up and any program within 2 samplers of
  `MAX_TEXTURE_IMAGE_UNITS`. Modules must NOT toggle `visible`/`castShadow` of lights themselves and must not
  add/remove lights after init — animate `intensity` instead.
- Headlights switch on by themselves when night rises above 0.06 (~20:10, before the lamps) and off when it falls below
  0.02 (edge-triggered, so a manual L toggle sticks until the next dusk / dawn).
- r187 removed `PCFSoftShadowMap`; Lighting patches the shadow filter (`src/render/ShadowFilter.ts`).

### Events (`src/core/events.ts`)
`bus.on/emit` for: `impact`, `bushContact`, `notify` (toast), `lap`, `carReset`, `groundReset`, `nightChanged`,
`cameraMode`, `trackChanged`. Not for per-particle traffic.

### Tracks
`TrackDef { id, name, gates: Gate[] }`, `Gate { a, b: GateEndpoint{x,z,anchor?}, dir: -1|0|1 }`; gate 0 is
start/finish; gates must be passed in order. Anchors are obstacle ids from `layout.ts` or `'fence'`.
The car starts at `Game.startPoseFor(activeTrack)`: the authored `SPAWN` when driving straight on from it crosses
gate 0 the right way within 8 m (the built-in tracks), else `startPose(track)` just behind gate 0. Choosing a track
or "Race this track" in the planner, and T (restart lap), put the car there and restart the lap. R (gamepad B,
`Game.respawn`) is a marshal's rescue: it rights the car in place (`physics.reset(…, inPlace = true)`, `carReset
{inPlace: true}`, which LapTimer ignores, so the running lap continues) but only when the car needs it
(`Game.canRight`: tilted beyond 60° or on its roof, slower than 0.5 m/s, or stalled within 0.4 m for 1 s). A car that
is fine on its wheels is left alone (toast), so R is never a free brake or spin-catcher. While a lap runs the righted
car is held for 0.7 s with the clock running ("Marshal!" toast). Every other reset (T, track choice, autopilot
respawn, `?spawn=`) is a move and restarts the lap.

### Autopilot (`src/game/Autopilot.ts`)
Pure pursuit along a closed path (circle / figure8 / the active track's gate centres / wander). Plans speed from path
curvature and the ground's grip under both wheel lines (`surfaceMu`, refreshed round-robin), so a dug-in packed line
gets faster. Blocked → reverse 1.5 s nose towards the line, then aim 1.8 m further along; still stuck after two tries
within 10 s, or on its side / roof for 1.5 s → `respawn` (Game: `physics.reset`) onto the path.

## Quality presets
`QUALITY_PRESETS` in `core/config.ts` (low/medium/high/ultra): pixel ratio, shadow sizes, grass density, particle
budget, AO, bloom, reflections, AA, terrain detail. Modules read `QualitySettings` at construction. Changing quality
reloads the page (`Game.setQuality`, async: the garden is saved first). A WebGL context loss pauses the game, saves
the garden and reloads once the context is restored (baked render targets are not rebuilt in place). A
devicePixelRatio change (moving the window to another display) resizes the pipeline.

## Performance budget (M2 Pro, 1280×720, quality=high)
≥ 60 fps steady while driving with particles; init ≤ 3 s. Simulation (physics + ground) ≤ 3 ms/frame.

## Testing & debugging

`npm run test:opponents` runs the drivers, vehicle physics, contacts, ground, puddle model and lap timer in
Node. Vite loads the TypeScript with a fresh layout per garden. Only the car visuals are stubbed. Scenarios cover
dry and flooded routes, mixed surfaces, repeated gravel laps, passing and defending, a parked player and a full grid.

`node scripts/shot.mjs` starts a private Vite server and headless Chrome (real GPU via the platform's ANGLE backend:
Metal on macOS, Direct3D 11 on Windows — `scripts/chrome.mjs`; override with `CHROME_PATH` / `ANGLE`), loads the game,
waits for `window.__game.ready`, prints console output, and saves screenshots (open PNGs with the Read tool).

```
node scripts/shot.mjs --params "test=1&cam=chase&time=day" --out shots/me/day.png --wait 3
node scripts/shot.mjs --params "test=1&autopilot=figure8&warp=40&cam=top" --out shots/me/ruts.png
node scripts/shot.mjs --params "test=1&time=night&autopilot=circle&warp=5" --wait 4 \
     --eval "window.__game.stats()" --out shots/me/night.png
node scripts/shot.mjs --params "test=1" --shots "cam=chase;cam=cockpit;cam=standing&view=1;time=night" --out shots/me/multi.png
node scripts/shot.mjs --params "test=1" --eval-file /path/to/probe.js   # probe expression from a file (may be async)
```
URL params (`src/core/params.ts`): `test=1` (fresh garden, no saving, muted), `cam=chase|cockpit|standing|orbit|top`,
`view=<i>` (standing viewpoint), `time=day|morning|dusk|night|<hour>`, `autopilot=circle|figure8|track|wander`,
`apSpeed=<m/s>`, `warp=<s>` (simulate instantly at start), `spawn=x,z,yaw`, `quality=low|medium|high|ultra`,
`hud=0`, `editor=1`, `pause=1`, `debug=1`.
`window.__game` is the `Game` instance: `stats()`, `applyParams(str)`, `simulate(seconds)`, and every module
(`__game.ground`, `__game.physics`, …) for ad-hoc `--eval` probing. The exit code is 1 when the page logged errors.
Use `shots/<your-agent-name>/` for your screenshots (git-ignored).
