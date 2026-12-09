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

Quality presets (Low / Medium / High / Ultra) are in Settings (gear icon). If the frame rate is low, try Medium.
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
| C | cycle camera: chase · driver (sitting in the car) · standing in the garden · orbit |
| V | next standing spot in the garden |
| M | track planner (map) |
| T | restart lap from the start line |
| R | flip the car back onto its wheels (the lap keeps running) |
| N | day / night (Settings also has Morning / Day / Dusk / Night) |
| L | headlights |
| P / Esc | pause |
| H / F1 | help |
| K | mute |

Gamepad (standard mapping): RT throttle, LT brake/reverse, left stick steer, A handbrake, B reset, X lights,
Y camera, LB standing spot, RB restart lap, View = map, Menu = pause, D-pad up = day/night.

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
