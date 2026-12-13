// Built-in tracks shipped with the game. Endpoints anchored to obstacles store the obstacle centre (resolved from
// layout.ts at load); free points are plain coordinates (marked in the garden with canes). Directions are inferred
// from the gate order (autoDir) and can be flipped in the planner.
//
// Both tracks are checked by driving them with the autopilot (?autopilot=track&apSpeed=6..10) on fresh and on rutted
// ground: the line through the passage centres keeps clear of trunks, posts and the fence, and the jump is taken on
// the line the car actually drives, close to the crest (a narrow mound: 20 cm off-centre already means ~15 deg of
// cross-slope under the wheels).
import type { GateEndpoint, TrackDef } from '../core/types';
import { circuitById, circuitTracks } from '../world/circuits';
import { DEFAULT_TRACK, GARDEN_ID, IS_CUSTOM_GARDEN, OBSTACLE_BY_ID } from '../world/layout';
import type { TrackGate } from './trackGeom';

const ob = (id: string): GateEndpoint => {
  const o = OBSTACLE_BY_ID.get(id);
  return { x: o?.x ?? 0, z: o?.z ?? 0, anchor: id };
};
const pt = (x: number, z: number): GateEndpoint => ({ x, z });
const gate = (a: GateEndpoint, b: GateEndpoint): TrackGate => ({ a, b, dir: 0, autoDir: true });

/**
 * The garden-wide loop (replaces layout DEFAULT_TRACK under the same id), clockwise on the map:
 *  - gate 1 from rock 2 to a cane on the west lawn: a gentle turn south well away from the west fence (the old
 *    rock 2 / bush 4 gate made a ~110 deg corner that sent the car into the fence once the dirt was rutted) and with
 *    lamp 5 outside the line (anchored to lamp 5, cars running wide out of the gate hit the post);
 *  - the north-east: between a cane off the birch trunk and the shed, then lamp 6 to a cane by the maple, so the line
 *    swings wide of the birch and lines up for the jump from the east-north-east instead of diving at it diagonally
 *    from the flower beds;
 *  - "back over the jump" on stakes across its long axis.
 */
export const GARDEN_LOOP: TrackDef = {
  id: DEFAULT_TRACK.id,
  name: DEFAULT_TRACK.name,
  gates: [
    gate(ob('oak'), ob('lamp-4')), // start/finish, heading west out of the dirt patch
    gate(ob('rock-2'), pt(-11.6, 3.0)), // south past rock 2 (cane on the lawn), clear of the west fence and lamp 5
    gate(ob('apple'), ob('lamp-1')), // east under the apple tree, across the gravel path
    gate(ob('rock-1'), ob('bush-8')), // the tight one between rock 1 and bush 8
    gate(ob('rock-3'), ob('bush-5')), // east lawn, turning north along the hedge
    gate(pt(6.5, -5.95), ob('shed')), // north between the birch and the shed (cane a metre off the trunk)
    gate(ob('lamp-6'), pt(2.0, -3.3)), // west past lamp 6, lining up for the jump
    gate(pt(-1.6, -4.18), pt(-2.0, -2.22)), // over the jump, back onto the dirt
  ],
};

/**
 * A short oval on the bare dirt patch, round the puddle and over the jump: the place to dig a proper racing line.
 * The oak gate keeps its outer stake 1.2 m off the trunk, the puddle gate is wide enough to take at speed, and the jump
 * gate sits on the racing line out of the east turn so the car takes the mound near its crest (not on its flank).
 */
export const DIRT_OVAL: TrackDef = {
  id: 'builtin-dirt-oval',
  name: 'Dirt Patch Oval',
  gates: [
    gate(pt(-5.24, -3.99), pt(-5.8, -2.39)), // start/finish on the south straight
    gate(pt(-6.5, -5.6), pt(-8.0, -5.6)), // round the old oak
    gate(pt(-4.7, -6.7), pt(-5.2, -8.55)), // between the puddle and the flower bed
    gate(pt(-1.73, -6.38), pt(-1.07, -7.94)), // north straight
    gate(pt(-0.6, -5.23), pt(1.1, -5.23)), // east turn
    gate(pt(-2.17, -4.8), pt(-1.46, -2.6)), // over the jump
  ],
};

const circuit = circuitById(GARDEN_ID);
export const BUILTIN_TRACKS: TrackDef[] = circuit ? circuitTracks(circuit) : IS_CUSTOM_GARDEN ? [] : [GARDEN_LOOP, DIRT_OVAL];

/** The previous shipped Garden Loop (rock 2 / bush 4, birch / shed, lamp 6 / bush 3). */
const GARDEN_LOOP_V2: TrackDef = {
  id: DEFAULT_TRACK.id,
  name: DEFAULT_TRACK.name,
  gates: [
    gate(ob('oak'), ob('lamp-4')),
    gate(ob('rock-2'), ob('bush-4')),
    gate(ob('apple'), ob('lamp-1')),
    gate(ob('rock-1'), ob('bush-8')),
    gate(ob('rock-3'), ob('bush-5')),
    gate(ob('birch'), ob('shed')),
    gate(ob('lamp-6'), ob('bush-3')),
    gate(pt(-1.8, -4.45), pt(-1.8, -1.95)),
  ],
};

/** The previous shipped Dirt Patch Oval. */
const DIRT_OVAL_V1: TrackDef = {
  id: 'builtin-dirt-oval',
  name: 'Dirt Patch Oval',
  gates: [
    gate(pt(-5.24, -3.99), pt(-5.8, -2.39)),
    gate(pt(-6.6, -5.23), pt(-8.4, -5.23)),
    gate(pt(-4.8, -6.95), pt(-5.09, -8.27)),
    gate(pt(-1.73, -6.38), pt(-1.07, -7.94)),
    gate(pt(-0.6, -5.23), pt(1.1, -5.23)),
    gate(pt(-2.09, -4.06), pt(-1.54, -2.34)),
  ],
};

/** Earlier shipped versions of built-ins: an unmodified saved copy of one of these is upgraded on load. */
export const LEGACY_BUILTINS: TrackDef[] = [DEFAULT_TRACK, GARDEN_LOOP_V2, DIRT_OVAL_V1];
