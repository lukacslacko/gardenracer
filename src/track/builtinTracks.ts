// Built-in tracks for the current garden. Edited garden copies have independent track IDs
// so their track edits, lap records and ghosts never affect the original.
import type { GateEndpoint, TrackDef } from '../core/types';
import { circuitById, circuitTracks } from '../world/circuits';
import { activeGarden, BACK_GARDEN_ID } from '../world/gardenDef';
import { GARDEN_ID } from '../world/layout';
import { sanitizeTrack, type TrackGate } from './trackGeom';

const pt = (x: number, z: number): GateEndpoint => ({ x, z });
const gate = (a: GateEndpoint, b: GateEndpoint): TrackGate => ({ a, b, dir: 0, autoDir: true });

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

function builtins(): TrackDef[] {
  const source = activeGarden()?.basedOn ?? GARDEN_ID;
  const circuit = circuitById(source);
  const tracks = circuit ? circuitTracks(circuit) : source === BACK_GARDEN_ID ? [DIRT_OVAL] : [];
  if (source === GARDEN_ID) return tracks;
  return tracks.map(t => sanitizeTrack({ ...t, id: GARDEN_ID + '-' + t.id })!);
}

export const BUILTIN_TRACKS = builtins();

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
export const LEGACY_BUILTINS: TrackDef[] = [DIRT_OVAL_V1];
