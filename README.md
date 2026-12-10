# Garden Racer

A 3D browser game: drive a 1:8-scale electric 4WD RC truggy around a back garden with dirt, gravel and lawn, a
fence, trees, bushes, lamp posts and a puddle — by day or at night. The ground is a live simulation: every pass
compacts, ruts, scuffs and throws material, so laps on the same line dig a real track that changes how the car
drives. Build your own tracks by drawing gates between obstacles on a map, then race timed laps against your ghost.

## Run it

Requires Node 20+ and a WebGL2 browser (Chrome recommended).

```sh
npm install          # first time only
npm run dev          # then open http://127.0.0.1:5173
```

Production build: `npm run build` (output in `dist/`), serve it with `npx vite preview`.

**Car setup** (Settings → Car setup): presets Easy / Relaxed / Sport / Full plus sliders for top speed
(10–75 km/h), acceleration, turning speed and steering lock — "Easy" gives a slow, forgiving car.

The badge that points the way to the next gate can be switched off in Settings (**Next-gate pointer**) once you
know a track. Quality presets (Low / Medium / High / Ultra) are in Settings (gear icon). If the frame rate is low, try Medium.
The garden's wear is saved in the browser (IndexedDB) and restored on reload; Settings → "Restore garden" (or
Backspace) smooths everything back to pristine.

## Controls

| Key | Action |
|---|---|
| W / ↑ | throttle |
| S / ↓ | brake, then reverse (RC-transmitter style) |
| A D / ← → | steer |
| Space | handbrake (rear lock — handbrake turns) |
| Shift | gentle 50 % throttle (slippery surfaces) |
| C | cycle camera: chase (high, the default) · driver (sitting in the car) · bumper · standing in the garden · orbit · chase (near) |
| V | next standing spot in the garden |
| M | track planner (map) |
| G | garden designer (paint your own garden) |
| T | restart lap from the start line (knocked-over cones are set up again, opponents line up behind you) |
| R | flip the car back onto its wheels (the lap keeps running) |
| N | day / night (Settings also has Morning / Day / Dusk / Night) |
| L | headlights |
| P / Esc | pause |
| H / F1 | help |
| K | mute |

Gamepad (standard mapping): RT throttle, LT brake/reverse, left stick steer, A handbrake, B reset, X lights,
Y camera, LB standing spot, RB restart lap, View = map, Menu = pause, D-pad up = day/night.
The controller rumbles on impacts and hard landings; Settings → **Controller vibration** sets how strongly (or off).

## Racing opponents

Settings → **Opponents**: up to five AI cars race round the active track with you (pick or make one with **M**). Two
knobs: **their driving** (Beginner … Ace: how much grip they dare to use, braking, line, mistakes, racecraft) and
**their car** (70–130 % of yours: your current car setup scaled in top speed, power and grip). There is no score and
no start or finish — it is a few friends racing for fun: they go round and round on a racing line through the gates,
take jumps and slow down for mud, pass on the side with room, try not to bump into you (they do sometimes), and get
themselves going again after a spin. Stop in their way — on the line, crossways, in a gate — and they work out a way
round you (backing up and turning if they must, skipping the gate if you block it); one car waits while another one
is going round, and nobody jumps onto a car parked behind a jump. If they get away, cut a corner; **T** lines
everybody up behind you again.
Each opponent has its own colour and its own sound, and their tyres dig the ground like yours.

## Designing your own garden

Press **G** (or Pause → Garden designer). Pick the built-in back garden, or create your own: choose a size from
8 × 6 m up to 50 × 40 m, paint lawn, dirt and gravel with a brush or straight-line tool, drop up to six puddles,
choose lamp posts along the fence (for night riding) or none, and set the ground bumpiness. Templates (oval, figure
eight, dirt yard, gravel pit, rally, motocross…) give a quick start. "Play this garden" reloads the game in it; every
garden keeps its own tracks and its own wear. Very large gardens take a few seconds longer to load and use more memory.

- **Softness** (1 / 2 / 3, then the Softness slider): how easily the painted ground ruts. Dirt goes from hard-packed
  through loose to mud that ruts like the wet ground by a puddle; lawn from dry and firm to soggy turf that tears up
  within a few laps; gravel from a thin scatter on hard soil to deep loose stones. Softer ground also looks it (darker,
  damper) on the map and in the game.
- **Height** (4): raise or lower the ground with the brush (radius and height change in cm), or lay ridges and trenches
  with the line tool; Alt inverts, Flatten smooths back to level. Presets: **Jump** (one click makes a mound like the
  back garden's jump), **Bump**, **Hollow**.
- **Cones** (C): click to place a traffic cone, drag to set out a row, drag a cone to move it, Del removes it. Cones are
  light plastic: the car knocks them over and shoves them about; restarting a lap sets them up again. In the track
  planner, gates snap to cones.

Custom gardens have no fixed obstacles: just you, the fence, the ground and the cones.

## Making a track

Press **M**. The map shows the garden as it is now (including the ruts you have dug). Click **Add gate** (or press
G), then click two points: they snap to trees, lamps, bushes, rocks, the shed or the fence, so a gate is e.g.
"between the fence and the oak" or "between two lamps". Gates are driven in order; gate 0 is start/finish. Arrows
show the crossing direction (double-click a gate to flip it). Reorder, delete, undo, rename, import/export JSON, then
"Race this track" — the car is put on the start line, and lap times, splits, deltas and a best-lap ghost follow.
Two built-in tracks are included (Garden Loop, Dirt Patch Oval).

## Project layout

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map, conventions and the test harness
(`node scripts/shot.mjs` drives the game in headless Chrome for screenshots and probes). Open issues for the next
round are in [REMAINING.md](REMAINING.md).

## License

MIT — see [LICENSE](LICENSE).
