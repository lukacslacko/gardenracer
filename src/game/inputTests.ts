// Keyboard-driver checks that run through the real Input (key events -> throttle / steering ramps -> traction
// assist) into VehiclePhysics with ground coupling on. Not imported by the game; load it in the dev server, e.g.
//   node scripts/shot.mjs --params "test=1&hud=0" --eval \
//     "import('/src/game/inputTests.ts').then(m => m.runInputTests(window.__game))"
// lawnLock: W held up to 5 / 7 / 9 m/s on an even lawn, then W + full left lock (A) for 1.2 s, assist on and off.
// The lawn is most of the garden: with the assist on, the car must turn without slewing sideways (max sideslip under
// 35 deg; QA round 2 measured 57-82 deg with the old, late assist). Dirt and gravel runs are the control.
// Owner: camera-input-hud.
import { TICK_DT } from '../core/config';
import { bus } from '../core/events';
import type { GroundSim } from '../ground/GroundSim';
import { settings } from '../ui/settings';
import { GARDEN_DIRT, GRAVEL, LAWN, paintGround } from '../vehicle/physicsTests';
import type { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { SPAWN } from '../world/layout';
import type { Input } from './Input';

interface GameLike {
  paused: boolean;
  physics: VehiclePhysics;
  ground: GroundSim;
  input: Input;
  autopilot: { setMode(m: string): void };
}

interface Movable {
  x: number;
}

/** physics obstacle lists (test-only access) — moved out of the garden while a run needs open ground */
function obstacleLists(p: VehiclePhysics): Movable[][] {
  const c = (p as unknown as { collisions?: { cyls?: Movable[]; boxes?: Movable[]; bushes?: Movable[] } }).collisions;
  return c ? [c.cyls ?? [], c.boxes ?? [], c.bushes ?? []] : [];
}

function key(type: 'keydown' | 'keyup', code: string): void {
  window.dispatchEvent(new KeyboardEvent(type, { code }));
}

const SURFACES = { lawn: LAWN, dirt: GARDEN_DIRT, gravel: GRAVEL };
type SurfaceName = keyof typeof SURFACES;

export interface LockResult {
  surface: SurfaceName;
  entrySpeed: number;
  assist: boolean;
  /** heading change over the 1.2 s (deg) */
  yawDeg: number;
  /** largest angle between velocity and heading (deg) */
  maxSlipDeg: number;
  /** forward speed 1 s into the turn (m/s) */
  forwardSpeed1s: number;
  minAssistCap: number;
  /** hits on anything but the ground (should be 0: the run needs open ground) */
  impacts: number;
  pass?: boolean;
}

function yawOf(q: { x: number; y: number; z: number; w: number }): number {
  const fx = -(2 * (q.x * q.z + q.w * q.y));
  const fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
  return Math.atan2(-fx, -fz);
}

/** One W + full lock run (see the file comment). Input is polled at 60 Hz, physics ticks at 120 Hz. */
export function lawnLock(game: GameLike, surface: SurfaceName, entrySpeed: number, assist: boolean): LockResult {
  const p = game.physics;
  const g = game.ground;
  const input = game.input;
  let impacts = 0;
  const off = bus.on('impact', (e) => {
    if (e.target !== 'ground') impacts++;
  });
  let tick = 0;
  const step = (n: number): void => {
    for (let i = 0; i < n; i++) {
      if ((tick++ & 1) === 0) input.poll(2 * TICK_DT);
      p.step(TICK_DT, input.control);
      g.tick(TICK_DT);
    }
  };
  const prevAssist = settings.tractionAssist;
  settings.tractionAssist = assist;
  g.reset();
  paintGround(g, -13.8, 13.8, -9.8, 9.8, () => 0.02, SURFACES[surface]);
  p.groundCoupling = true;
  p.reset(-11, 0, -Math.PI / 2);
  step(60);
  impacts = 0;
  key('keydown', 'KeyW');
  for (let t = 0; p.state.forwardSpeed < entrySpeed && t < 720; t += 2) step(2);
  key('keydown', 'KeyA');
  let yaw = 0;
  let last = yawOf(p.state.quaternion);
  let maxSlip = 0;
  let fs1 = 0;
  let minCap = 1;
  for (let k = 0; k < 72; k++) {
    step(2);
    const s = p.state;
    const y = yawOf(s.quaternion);
    let d = y - last;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    yaw += d;
    last = y;
    const gs = Math.hypot(s.velocity.x, s.velocity.z);
    if (gs > 1) maxSlip = Math.max(maxSlip, Math.acos(Math.max(-1, Math.min(1, s.forwardSpeed / gs))));
    if (k === 59) fs1 = s.forwardSpeed;
    minCap = Math.min(minCap, input.assistCap);
  }
  key('keyup', 'KeyA');
  key('keyup', 'KeyW');
  step(240);
  off();
  settings.tractionAssist = prevAssist;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    surface, entrySpeed, assist, yawDeg: Math.round((Math.abs(yaw) * 180) / Math.PI), maxSlipDeg: Math.round((maxSlip * 180) / Math.PI),
    forwardSpeed1s: r1(fs1), minAssistCap: Math.round(minCap * 100) / 100, impacts,
  };
}

/** All lawnLock runs; `pass` on the assisted lawn runs = max sideslip under 35 deg. Restores the garden afterwards. */
export function runInputTests(game: GameLike): { pass: boolean; runs: LockResult[] } {
  game.paused = true;
  game.autopilot.setMode('off');
  const lists = obstacleLists(game.physics);
  for (const l of lists) for (const o of l) o.x += 200;
  const runs: LockResult[] = [];
  let pass = true;
  try {
    for (const surface of ['lawn', 'dirt', 'gravel'] as SurfaceName[]) {
      for (const assist of surface === 'lawn' ? [true, false] : [true]) {
        for (const v of [5, 7, 9]) {
          const r = lawnLock(game, surface, v, assist);
          if (surface === 'lawn' && assist) {
            r.pass = r.maxSlipDeg < 35;
            pass = pass && r.pass;
          }
          runs.push(r);
        }
      }
    }
  } finally {
    for (const l of lists) for (const o of l) o.x -= 200;
    game.ground.reset();
    game.physics.reset(SPAWN.x, SPAWN.z, SPAWN.yaw);
  }
  return { pass, runs };
}
