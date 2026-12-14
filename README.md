# Garden Racer

[Play Garden Racer](https://lukacslacko.github.io/gardenracer/)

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

The game opens on **Orchard Circuit** with the **20 km/h** preset, 50% acceleration, 100% turning speed
and 100% steering lock. Use **Settings → Car setup** for other presets and fine adjustments.
Your saved garden, track and tuning take precedence on return visits.

The **minimap** uses the same orientation as the track planner. The blue arrow shows your heading, coloured
dots match the other cars, and the next gate is green. Toggle it in **Settings → Minimap**.

Sound and the next-gate pointer start off. Turn either on in **Settings**, or press **K** to toggle sound.
Your browser remembers these choices. Settings also has graphics presets (Low / Medium / High / Ultra).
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

New players start with three Ace opponents at maximum driving skill, each using the player's car setup.
In **Settings → Opponents**, choose zero to five rivals. **Their driving** adjusts skill from Beginner to Ace.
**Their car** scales top speed, power and grip from 70% to 130% of yours. Your browser remembers these settings.
Press **M** to choose a track and **T** to line everyone up again.

Drivers compare the grip, drag, water and ruts under both tyre tracks. They can take a longer way round a puddle
or keep moving through it when a gate leaves no dry route. Each driver varies their aim and takes time to correct a
slide, even at Ace. All cars use the same ground and tyre physics.

In traffic, opponents look for room to pass, cover the inside of a bend and leave space for a car alongside.
If you slide across their path, they aim for the gap they expect to find when they reach you. They can still bump into you. If you stop across a gate, they can back up and take a detour, skipping the blocked
gate if necessary. Each opponent has its own colour and sound.

## Built-in gardens

Press **G** to choose a garden and **M** to switch tracks. Both Orchard gardens offer **Race forward** and
**Race reverse**. The directions share 15 gates and the start line, with separate lap records.

- **Orchard Circuit** (32 × 24 m) has a tight hairpin, three ridges and three ponds. Two reach the dirt
  beside the north and east straights. Stay near the centre for a dry line or run wide to reach water and mud.
- **Orchard Short** (26 × 20 m) has a 2.2 m dirt lane, a gentler chicane, lower ridges and a minimum bend radius of 3 m.
- **Back garden** (28 × 20 m) includes Dirt Patch Oval. Previously edited versions of Garden Loop are kept.

## Designing your own garden

Press **G**, select a built-in garden and choose **Edit a copy**. The copy includes the original routes
and has its own edits, wear and records. The Back garden converts to painted terrain. Decorative planting
and patio furniture stay in the original.

Press **G** (or Pause → Garden designer) and choose **New garden**. Pick a size from
8 × 6 m up to 50 × 40 m, paint lawn, dirt and gravel with a brush or straight-line tool, drop up to six puddles,
choose lamp posts along the fence (for night riding) or none, and set the ground bumpiness. Templates (oval, figure
eight, dirt yard, gravel pit, rally, motocross…) give a quick start. **Design track** saves the garden and opens the
track editor, ready to draw the first gate on a new garden. **Play this garden** opens it for driving. Each garden
keeps its own tracks and wear. Very large gardens take a few seconds longer to load and use more memory.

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
- **Objects** (**O**) places bushes, rocks, five kinds of tree, lamp posts and a shed. Choose an object and
  click to place it. Drag to move it, use arrow keys for fine adjustments, or press **Delete** to remove it.
  Select a bush or rock to change its radius. The track planner can anchor gates to these objects.

## Exporting and reviewing a race

- **G → Export garden** downloads the selected design as `.garden.json`. Custom gardens include all painted layers,
  puddles, cones and scenery. The built-in back garden is identified by its ID.
- **M → Export → Download JSON** saves the selected track as `.track.json`. You can also copy the JSON and paste it
  into **Import** in the same garden.
- **Esc → Export race** downloads one `.race.json` file with the garden, active track, car settings, driver inputs,
  car motion, surface readings, incidents and AI decisions. For an example of an AI problem, this one file is enough.
- **Esc → Viewer** opens the [race viewer](https://lukacslacko.github.io/gardenracer/replay.html) in a new tab. Choose the race file, then play,
  slow down or scrub through the recording. The map shows the ground at export time and cones at their starting positions.

The game keeps up to three minutes of simulation time in memory at 20 samples per second. Pausing stops the clock.
Changing tracks, editing gates or reloading clears the recording. Restarting a lap keeps the previous action.
The viewer reads the recording locally. Files are only shared if you send them.

## Making a track

Press **M**. The map shows the garden as it is now (including the ruts you have dug). Click **Add gate** (or press
G), then click two points: they snap to trees, lamps, bushes, rocks, the shed or the fence, so a gate is e.g.
"between the fence and the oak" or "between two lamps". Gates are driven in order; gate 0 is start/finish. Arrows
show the crossing direction (double-click a gate to flip it). Reorder, delete, undo, rename, import/export JSON, then
"Race this track" — the car is put on the start line, and lap times, splits, deltas and a best-lap ghost follow.

## Project layout

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map, conventions and the test harness
(`node scripts/shot.mjs` drives the game in headless Chrome for screenshots and probes). Open issues for the next
round are in [REMAINING.md](REMAINING.md).

## License

MIT — see [LICENSE](LICENSE).
