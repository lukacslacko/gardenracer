# Garden Racer — architecture & module contract

A browser 3D game: drive a 1:8 electric RC off-road car (a "truggy") around a back garden with dirt, gravel and
lawn. **The ground is a live simulation**: every wheel pass compacts, ruts, scuffs and throws material; repeated laps
dig real tracks that change how the car drives. Day and night (garden lamps, headlights). Camera: chase, cockpit
("sitting in the car"), or standing in the garden. Players define tracks by drawing gates between obstacles on a map
and race timed laps.

Stack: Vite + TypeScript (strict) + three.js r187 (WebGL2, `WebGLRenderer`). No runtime network assets: all
textures/geometry/audio are generated procedurally at startup (small generated files under `public/` are OK).

## Conventions

- Units: metres, seconds, kg, radians, Newtons. **Y is up.** Garden: x ∈ [-14, 14] (east +), z ∈ [-10, 10] (south +).
  On the 2D map, +x is right and +z is down.
- Car (chassis) frame: **+X right, +Y up, −Z forward**, origin = centre of mass. Yaw ψ about +Y: forward =
  (−sin ψ, 0, −cos ψ). Wheel order everywhere: 0 FL, 1 FR, 2 RL, 3 RR.
- Steering: `ControlInput.steer` + = right; `WheelState.steer` (rad) + = wheel turned right → wheel pivot
  `rotation.y = -steer`. Rolling forward = `spin` increasing → spinner `rotation.x = -spin`.
- Ground lateral axis for a heading (fx, fz): right = (−fz, fx).
- Ground grid: `GRID` in `src/core/config.ts` — 2 cm cells, 1400 × 1000. Cell (i, j) centre at
  `x = minX + (i+0.5)*cell`, `z = minZ + (j+0.5)*cell`, index `k = j*nx + i`. GPU textures use the same layout
  (texel (i,j) ↔ cell (i,j), uv = ((x−minX)/width, (z−minZ)/depth), no flipY, linear filtering).
- Fixed simulation tick: `TICK_DT = 1/120 s`. Physics may substep internally.
- No per-frame allocations in hot paths (reuse vectors/arrays). TypeScript must pass `npx tsc --noEmit` with 0 errors.

## Module map and owners

| Path | Owner agent | Responsibility |
|---|---|---|
| `src/core/*` | integrator | config, shared types, event bus, URL params, math/noise |
| `src/world/layout.ts` | integrator (frozen) | authored garden: obstacles, fence, surfaces, base height, puddle, viewpoints, default track |
| `src/game/Game.ts`, `src/main.ts`, `src/game/Autopilot.ts` | integrator | construction, main loop, actions, test hooks |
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
input.poll(dt)
while (acc >= TICK_DT): tick()          // autopilot|input → physics.step(TICK_DT) → ground.tick → lapTimer.tick
renderState = lerp(prev, current pose)   // wheels shared with physics.state
particles.update(dt, camera, night)
groundTex.sync()                         // dirty rects → GPU
car.update(dt, renderState, night); ghost pose
cameraRig.update(dt, renderState, car)
terrain.update(camera); grass.update(dt, camera, time, night); garden.update(dt, time, night, camera, renderState)
lighting.update(dt, carPos, camera); gateMarkers.update(...); editor.update(...) if open
audio.update(dt, physics.state, camera, paused); hud.update(dt, data)
pipeline.render(camera, dt, night)
```

Construction order: RenderPipeline → Lighting → GroundSim (+ Persistence.load) → GroundTextures → TerrainRenderer →
Grass → Garden → VehiclePhysics → CarModel (+ ghost CarModel) → Particles (ground.onEjecta → particles.spawn) →
CameraRig → Input → Hud → AudioEngine → TrackStore/LapTimer/GateMarkers/TrackEditor.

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
`reset(x,z,yaw)`, `step(dt, input: ControlInput)`. Emits `impact` and `bushContact` on the bus. Collides with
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
  intensity 0, so Game hides the lamp lights by day (night ≤ 0.02) and the car lights while they are off. Game
  prewarms all four light combinations with `compileAsync` right after startup, so toggles switch to cached programs.
  Modules must NOT toggle `visible`/`castShadow` themselves and must not add/remove lights after the first frame —
  animate `intensity` instead.
- r187 removed `PCFSoftShadowMap`; Lighting patches the shadow filter (`src/render/ShadowFilter.ts`).

### Events (`src/core/events.ts`)
`bus.on/emit` for: `impact`, `bushContact`, `notify` (toast), `lap`, `carReset`, `groundReset`, `nightChanged`,
`cameraMode`, `trackChanged`. Not for per-particle traffic.

### Tracks
`TrackDef { id, name, gates: Gate[] }`, `Gate { a, b: GateEndpoint{x,z,anchor?}, dir: -1|0|1 }`; gate 0 is
start/finish; gates must be passed in order. Anchors are obstacle ids from `layout.ts` or `'fence'`.

## Quality presets
`QUALITY_PRESETS` in `core/config.ts` (low/medium/high/ultra): pixel ratio, shadow sizes, grass density, particle
budget, AO, bloom, reflections, AA, terrain detail. Modules read `QualitySettings` at construction. Changing quality
reloads the page (`Game.setQuality`).

## Performance budget (M2 Pro, 1280×720, quality=high)
≥ 60 fps steady while driving with particles; init ≤ 3 s. Simulation (physics + ground) ≤ 3 ms/frame.

## Testing & debugging

`node scripts/shot.mjs` starts a private Vite server and headless Chrome (real GPU via ANGLE/Metal), loads the game,
waits for `window.__game.ready`, prints console output, and saves screenshots (open PNGs with the Read tool).

```
node scripts/shot.mjs --params "test=1&cam=chase&time=day" --out shots/me/day.png --wait 3
node scripts/shot.mjs --params "test=1&autopilot=figure8&warp=40&cam=top" --out shots/me/ruts.png
node scripts/shot.mjs --params "test=1&time=night&autopilot=circle&warp=5" --wait 4 \
     --eval "window.__game.stats()" --out shots/me/night.png
node scripts/shot.mjs --params "test=1" --shots "cam=chase;cam=cockpit;cam=standing&view=1;time=night" --out shots/me/multi.png
```
URL params (`src/core/params.ts`): `test=1` (fresh garden, no saving, muted), `cam=chase|cockpit|standing|orbit|top`,
`view=<i>` (standing viewpoint), `time=day|morning|dusk|night|<hour>`, `autopilot=circle|figure8|track|wander`,
`apSpeed=<m/s>`, `warp=<s>` (simulate instantly at start), `spawn=x,z,yaw`, `quality=low|medium|high|ultra`,
`hud=0`, `editor=1`, `pause=1`, `debug=1`.
`window.__game` is the `Game` instance: `stats()`, `applyParams(str)`, `simulate(seconds)`, and every module
(`__game.ground`, `__game.physics`, …) for ad-hoc `--eval` probing. The exit code is 1 when the page logged errors.
Use `shots/<your-agent-name>/` for your screenshots (git-ignored).
