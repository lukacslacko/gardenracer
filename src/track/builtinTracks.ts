// Built-in tracks shipped with the game. Endpoints anchored to obstacles store the obstacle centre (resolved from
// layout.ts at load); free points are plain coordinates (marked in the garden with canes). Directions are inferred
// from the gate order (autoDir) and can be flipped in the planner.
import type { GateEndpoint, TrackDef } from '../core/types';
import { DEFAULT_TRACK, OBSTACLE_BY_ID } from '../world/layout';
import type { TrackGate } from './trackGeom';

const ob = (id: string): GateEndpoint => {
  const o = OBSTACLE_BY_ID.get(id);
  return { x: o?.x ?? 0, z: o?.z ?? 0, anchor: id };
};
const pt = (x: number, z: number): GateEndpoint => ({ x, z });
const gate = (a: GateEndpoint, b: GateEndpoint): TrackGate => ({ a, b, dir: 0, autoDir: true });

/**
 * The garden-wide loop (replaces layout DEFAULT_TRACK under the same id). Same character as the layout version,
 * but the east gate moved from lamp 3 / bush 5 to rock 3 / bush 5 (the old line made every route through the
 * gate midpoints clip rock 3), the birch / lamp 6 gate (approached past the birch trunk) became birch / shed +
 * lamp 6 / bush 3, and a gate over the jump was added so the lap really ends "back over the jump".
 */
export const GARDEN_LOOP: TrackDef = {
  id: DEFAULT_TRACK.id,
  name: DEFAULT_TRACK.name,
  gates: [
    gate(ob('oak'), ob('lamp-4')), // start/finish, heading west out of the dirt patch
    gate(ob('rock-2'), ob('bush-4')), // south along the west lawn
    gate(ob('apple'), ob('lamp-1')), // east under the apple tree, across the gravel path
    gate(ob('rock-1'), ob('bush-8')), // the tight one between rock 1 and bush 8
    gate(ob('rock-3'), ob('bush-5')), // east lawn, turning north along the hedge
    gate(ob('birch'), ob('shed')), // north between the birch and the shed
    gate(ob('lamp-6'), ob('bush-3')), // west along the flower beds
    gate(pt(-1.8, -4.45), pt(-1.8, -1.95)), // over the jump, back onto the dirt
  ],
};

/**
 * A short oval on the bare dirt patch, round the puddle and over the jump: the place to dig a proper racing line.
 * Gates sit on an ellipse (centre -3.6/-5.23, radii 3.8 x 2.3) so the line through them is smooth.
 */
export const DIRT_OVAL: TrackDef = {
  id: 'builtin-dirt-oval',
  name: 'Dirt Patch Oval',
  gates: [
    gate(pt(-5.24, -3.99), pt(-5.8, -2.39)), // start/finish on the south straight
    gate(pt(-6.6, -5.23), pt(-8.4, -5.23)), // round the old oak
    gate(pt(-4.8, -6.95), pt(-5.09, -8.27)), // between the puddle and the flower bed
    gate(pt(-1.73, -6.38), pt(-1.07, -7.94)), // north straight
    gate(pt(-0.6, -5.23), pt(1.1, -5.23)), // east turn
    gate(pt(-2.09, -4.06), pt(-1.54, -2.34)), // over the jump
  ],
};

export const BUILTIN_TRACKS: TrackDef[] = [GARDEN_LOOP, DIRT_OVAL];

/** Earlier shipped versions of built-ins: an unmodified saved copy of one of these is upgraded on load. */
export const LEGACY_BUILTINS: TrackDef[] = [DEFAULT_TRACK];
