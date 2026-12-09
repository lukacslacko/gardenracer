// Numeric test scenarios for VehiclePhysics. Not imported by the game; load it in the dev server, e.g.
//   node scripts/shot.mjs --params "test=1&hud=0" --eval \
//     "import('/src/vehicle/physicsTests.ts').then(m => JSON.stringify(m.runTests(window.__game, ['accel','brake'])))"
// Every scenario starts from ground.reset(), pauses the game loop, prepares its own ground patch (flattened, with a
// defined surface; `base` stays pristine), drives the car through VehiclePhysics.step() with scripted inputs and
// returns measured numbers. With the GroundSim stub, call useRealisticSurface(game.ground) first so mu /
// rollingResistance / softness follow the ground-sim module's surface model. Scenario names: see TESTS below
// (accel, brake, corner, powerOver, keyboard*, donut, slope, springs, jump, impacts, impactsTop, rollover, crashes,
// rut, rutShallow, rutSteer, wornLine (ruts dug by the ground model itself), bush, surfaces, stress, perf, ...).
// Driving feel (QA round 1): driftHold* / driftKeys* (counter-steer holds a power slide, analogue / keyboard driver),
// launch* (keyboard full lock while pulling away: slide, not spin), handbrake* (handbrake turn), jumpLift (lift-off /
// throttle / brake at take-off), coast (ESC drag brake on lift-off). *Dirt = the garden's authored dirt patch.
// QA round 2: the feel suites run with the ground coupled like the game (TEST_OPTIONS.coupled, fresh patch per
// sub-run; TEST_OPTIONS.fresh = false drives every sub-run over the previous ones' ruts), keyboard drivers get the
// game's throttle ramp + traction assist (KbThrottle, TEST_OPTIONS.assist), open-ground scenarios move the obstacles
// away; dirtRoost = wheelspin launch / hard stop on the authored dirt patch must throw dirt (GroundSim ejecta).
import * as THREE from 'three';
import { TICK_DT } from '../core/config';
import { bus } from '../core/events';
import { makeControlInput, type ControlInput, type ImpactEvent } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { FENCE, JUMP, OBSTACLE_BY_ID, PUDDLES } from '../world/layout';
import type { VehiclePhysics } from './VehiclePhysics';

interface GameLike {
  paused: boolean;
  physics: VehiclePhysics;
  ground: GroundSim;
  autopilot: { setMode(m: string): void };
}

interface Surface {
  grass: number;
  gravel: number;
  loose: number;
  compaction: number;
  wetness: number;
}

export const PACKED_DIRT: Surface = { grass: 0, gravel: 0, loose: 0.002, compaction: 0.85, wetness: 0.1 };
/** the garden's dirt patch as authored (looser and less compacted than a driven-in line) */
export const GARDEN_DIRT: Surface = { grass: 0, gravel: 0, loose: 0.0045, compaction: 0.55, wetness: 0.11 };
export const LAWN: Surface = { grass: 0.95, gravel: 0, loose: 0, compaction: 0.2, wetness: 0.12 };
export const GRAVEL: Surface = { grass: 0, gravel: 0.035, loose: 0.002, compaction: 0.5, wetness: 0.1 };
export const WET_GRASS: Surface = { grass: 0.95, gravel: 0, loose: 0, compaction: 0.2, wetness: 0.85 };
export const MUD: Surface = { grass: 0, gravel: 0, loose: 0.02, compaction: 0.05, wetness: 0.95 };

/**
 * Test-only: make GroundSim.sample() derive mu / rollingResistance / softness like the ground-sim module's
 * surface model (port of its documented formulas: soil / gravel / lawn blend, wetness, water film), so the
 * handling numbers are measured against the values the real ground will report, not the stub's.
 */
export function useRealisticSurface(g: GroundSim): void {
  const tagged = g as unknown as { __realSurface?: boolean };
  if (tagged.__realSurface) return;
  tagged.__realSurface = true;
  const orig = g.sample.bind(g);
  const ss = (e0: number, e1: number, x: number) => {
    let t = (x - e0) / (e1 - e0);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return t * t * (3 - 2 * t);
  };
  g.sample = (x, z, s) => {
    orig(x, z, s);
    const c = Math.min(1, Math.max(0, s.compaction));
    const grass = Math.min(1, Math.max(0, s.grass));
    const flat = Math.min(1, Math.max(0, s.grassFlat));
    const wG = ss(0.003, 0.02, s.gravel);
    const wL = grass * (1 - wG);
    const wS = 1 - wG - wL;
    const wetF = ss(0.3, 0.95, s.wetness);
    const looseF = ss(0, 0.012, s.loose);
    const muSoil = (0.8 + 0.18 * c) * (1 - 0.25 * looseF) * (1 - wetF * (0.28 + 0.12 * looseF));
    const rrSoil = 0.018 + 0.03 * (1 - c) + looseF * (0.09 + 0.09 * wetF) + 0.05 * wetF;
    const softSoil = 0.12 + 0.5 * looseF + 0.4 * wetF - 0.2 * c;
    const deepG = ss(0.02, 0.05, s.gravel);
    const muGravel = 0.64 - 0.06 * deepG - 0.05 * wetF;
    const rrGravel = 0.04 + 1.5 * Math.min(s.gravel, 0.06);
    const softGravel = 0.3 + 0.3 * deepG;
    const muGrass = 0.74 - 0.12 * flat - 0.22 * wetF * (0.5 + 0.5 * flat);
    const rrGrass = 0.035 + 0.02 * (1 - flat) + 0.02 * wetF;
    const softGrass = 0.28 + 0.2 * wetF;
    let mu = wS * muSoil + wG * muGravel + wL * muGrass;
    let rr = wS * rrSoil + wG * rrGravel + wL * rrGrass;
    let soft = wS * softSoil + wG * softGravel + wL * softGrass;
    const w = s.water > 0 ? s.water : 0;
    if (w > 0) {
      mu *= 1 - 0.25 * ss(0, 0.02, w);
      rr += 2.5 * Math.min(w, 0.05);
      soft += 0.2 * ss(0, 0.03, w);
    }
    s.mu = Math.min(1.1, Math.max(0.25, mu));
    s.rollingResistance = Math.min(0.4, Math.max(0.01, rr));
    s.softness = Math.min(1, Math.max(0, soft));
    return s;
  };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Set height (function of x,z) and surface fields over a rectangle (base stays pristine: ground.reset() undoes it). */
export function paintGround(
  g: GroundSim, x0: number, x1: number, z0: number, z1: number,
  hf: (x: number, z: number) => number, s: Surface | null,
): void {
  const i0 = Math.max(0, Math.floor((x0 - g.minX) / g.cell));
  const i1 = Math.min(g.nx, Math.ceil((x1 - g.minX) / g.cell));
  const j0 = Math.max(0, Math.floor((z0 - g.minZ) / g.cell));
  const j1 = Math.min(g.nz, Math.ceil((z1 - g.minZ) / g.cell));
  for (let j = j0; j < j1; j++) {
    const z = g.minZ + (j + 0.5) * g.cell;
    for (let i = i0; i < i1; i++) {
      const x = g.minX + (i + 0.5) * g.cell;
      const k = j * g.nx + i;
      const h = hf(x, z);
      g.height[k] = h;
      if (s) {
        g.grass[k] = s.grass;
        g.gravel[k] = s.gravel;
        g.loose[k] = s.loose;
        g.compaction[k] = s.compaction;
        g.wetness[k] = s.wetness;
        g.grassFlat[k] = 0;
      }
    }
  }
  g.markDirty(i0, j0, i1, j1);
  g.version++;
}

/**
 * Test options. coupled: the driving-feel suites (accel, brake, corner, powerOver, keyboard*, launch*, donut, drift*,
 * handbrake*, coast) run with the ground deforming under the tyres exactly like the game (GroundSim.applyWheel +
 * tick); false = rigid ground (the pre-round-2 numbers). fresh: every sub-run starts on a freshly painted patch;
 * false = the patch is painted once per scenario and the sub-runs drive over the previous runs' ruts, berms and holes
 * (rutted-ground check). assist: keyboard drivers (keyboard*, launch*, driftKeys*) get the game's default keyboard
 * traction assist (see KbThrottle).
 */
export const TEST_OPTIONS = { coupled: true, fresh: true, assist: true };
/** patches painted in the current scenario (fresh = false paints only the first) */
let painted = 0;

/** ground ticked by drive() while the coupling is on */
let tickGround: GroundSim | null = null;

function prep(game: GameLike, coupling = false): VehiclePhysics {
  game.paused = true;
  game.autopilot.setMode('off');
  game.physics.groundCoupling = coupling;
  tickGround = game.ground;
  return game.physics;
}

/** prep() for the driving-feel suites (coupling per TEST_OPTIONS). */
function prepFeel(game: GameLike): VehiclePhysics {
  return prep(game, TEST_OPTIONS.coupled);
}

const ctl = makeControlInput();
function drive(p: VehiclePhysics, seconds: number, f: (t: number, c: ControlInput) => void, each?: (t: number) => boolean | void): number {
  const n = Math.round(seconds / TICK_DT);
  let t = 0;
  const g = p.groundCoupling ? tickGround : null;
  for (let i = 0; i < n; i++) {
    f(t, ctl);
    p.step(TICK_DT, ctl);
    if (g) g.tick(TICK_DT);
    t += TICK_DT;
    if (each && each(t) === true) break;
  }
  return t;
}

function body(p: VehiclePhysics): { pos: THREE.Vector3; vel: THREE.Vector3; quat: THREE.Quaternion; angVel: THREE.Vector3 } {
  return (p as unknown as { body: { pos: THREE.Vector3; vel: THREE.Vector3; quat: THREE.Quaternion; angVel: THREE.Vector3 } }).body;
}

/** shift the car (treadmill on a uniform strip) */
function shift(p: VehiclePhysics, dx: number, dz: number): void {
  const b = body(p);
  b.pos.x += dx;
  b.pos.z += dz;
  p.prevPosition.x += dx;
  p.prevPosition.z += dz;
  const ws = (p as unknown as { ws: Array<{ chainValid: boolean }> }).ws;
  for (const w of ws) w.chainValid = false;
}

// ---- scenarios -------------------------------------------------------------------------------

const STRIP = { x0: -13.2, x1: 13.2, z0: -2.6, z1: -0.4, z: -1.5, h: 0.0 };

function stripGround(g: GroundSim, s: Surface): void {
  paintGround(g, STRIP.x0, STRIP.x1, STRIP.z0, STRIP.z1, () => STRIP.h, s);
}

/** A fresh strip for a sub-run: with the coupling on, the previous run's ruts / ejecta are reset first. */
function freshStrip(game: GameLike, s: Surface): void {
  clearObstacles(game.physics);
  if (!TEST_OPTIONS.fresh && painted++ > 0) return;
  if (game.physics.groundCoupling) game.ground.reset();
  stripGround(game.ground, s);
}

/**
 * Open-ground scenarios (strip, pad) move the garden's rigid obstacles and bushes out of the way for the duration of
 * the scenario (runTests restores them): lamp-2 stands on the strip and next to the pad since round 1, and the strip
 * tests (accel / brake / coast) were measuring a lamp-post crash.
 */
interface Movable { x: number }
let parked: Movable[] = [];
function clearObstacles(p: VehiclePhysics): void {
  if (parked.length) return;
  const cs = (p as unknown as { collisions: { cyls: Movable[]; boxes: Movable[]; bushes: Movable[] } }).collisions;
  for (const list of [cs.cyls, cs.boxes, cs.bushes]) {
    for (const o of list) {
      o.x += 1000;
      parked.push(o);
    }
  }
}
function restoreObstacles(): void {
  for (const o of parked) o.x -= 1000;
  parked = [];
}

/** 0 -> top speed on a uniform strip (treadmill). */
function accel(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt'): Record<string, unknown> {
  const p = prepFeel(game);
  freshStrip(game, surface);
  p.reset(-11.5, STRIP.z, -Math.PI / 2);
  drive(p, 0.6, (_t, c) => { c.throttle = 0; c.steer = 0; });
  const marks: Record<string, number> = {};
  let t40 = -1, t20 = -1, t60 = -1;
  let maxSlip = 0, dist = 0, lastX = p.state.position.x;
  let top = 0, stable = 0, lastV = 0;
  let maxPitch = 0;
  drive(p, 14, (_t, c) => { c.throttle = 1; c.steer = 0; }, (t) => {
    const v = p.state.forwardSpeed;
    dist += p.state.position.x - lastX;
    lastX = p.state.position.x;
    if (t20 < 0 && v >= 20 / 3.6) t20 = t;
    if (t40 < 0 && v >= 40 / 3.6) t40 = t;
    if (t60 < 0 && v >= 60 / 3.6) t60 = t;
    for (const w of p.state.wheels) maxSlip = Math.max(maxSlip, w.slipRatio);
    maxPitch = Math.max(maxPitch, p.debug.pitchDeg);
    for (const k of [0.5, 1, 1.5, 2, 3, 4, 6]) if (Math.abs(t - k) < TICK_DT / 2) marks[`v@${k}s`] = r2(v);
    if (p.state.position.x > 11) {
      shift(p, -21, 0);
      lastX -= 21;
    }
    if (Math.abs(p.state.position.z - STRIP.z) > 0.6) shift(p, 0, STRIP.z - p.state.position.z);
    top = Math.max(top, v);
    if (Math.abs(v - lastV) < 0.002) stable++;
    else stable = 0;
    lastV = v;
    return stable > 240;
  });
  return {
    surface: label, t0_20kmh: r2(t20), t0_40kmh: r2(t40), t0_60kmh: r2(t60), topSpeed: r2(top), topKmh: r2(top * 3.6),
    ...marks, maxSlipRatio: r2(maxSlip), squatPitchDeg: r2(maxPitch), motorRpm: Math.round(p.state.motorRpm), distance: r2(dist),
  };
}

/** Braking distance from 15 m/s, then ESC reverse. */
function brake(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt', v0 = 15): Record<string, unknown> {
  const p = prepFeel(game);
  freshStrip(game, surface);
  p.reset(-11.5, STRIP.z, -Math.PI / 2);
  drive(p, 0.5, (_t, c) => { c.throttle = 0; });
  p.setForwardSpeed(v0);
  drive(p, 0.05, (_t, c) => { c.throttle = 0.95; });
  const x0 = p.state.position.x;
  let tStop = -1, xStop = 0, reverseAt = -1, minPitch = 0, locked = 0, n = 0;
  drive(p, 6, (_t, c) => { c.throttle = -1; c.steer = 0; }, (t) => {
    const v = p.state.forwardSpeed;
    minPitch = Math.min(minPitch, p.debug.pitchDeg);
    n++;
    for (const w of p.state.wheels) if (Math.abs(w.omega) < 0.5 && v > 1) locked++;
    if (tStop < 0 && v <= 0.05) {
      tStop = t;
      xStop = p.state.position.x;
    }
    if (reverseAt < 0 && p.state.reversing) reverseAt = t;
    return t > 4;
  });
  const vRev = p.state.forwardSpeed;
  // coast-down with neutral throttle from 10 m/s
  freshStrip(game, surface);
  p.reset(-11.5, STRIP.z, -Math.PI / 2);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; });
  p.setForwardSpeed(10);
  let lx = p.state.position.x, coastDist = 0;
  let tCoast = -1;
  drive(p, 8, (_t, c) => { c.throttle = 0; }, (t) => {
    coastDist += p.state.position.x - lx;
    lx = p.state.position.x;
    if (p.state.position.x > 11) {
      shift(p, -21, 0);
      lx -= 21;
    }
    if (p.state.forwardSpeed < 0.05) { tCoast = t; return true; }
  });
  return {
    surface: label, v0, stopTime: r2(tStop), stopDistance: r2(xStop - x0), avgDecelG: r2(v0 / tStop / 9.81), diveDeg: r2(minPitch),
    lockedWheelFrac: r2(locked / (4 * n)), reverseEngagedAt: r2(reverseAt), reverseSpeedAfter4s: r2(vRev),
    coastFrom10_time: r2(tCoast), coastDistance: r2(coastDist), coastSpeedAfter8s: r2(p.state.forwardSpeed),
  };
}

const PAD = { x0: -8.4, x1: -0.6, z0: -7.6, z1: -1.2, cx: -4.5, cz: -4.4 };
function padHeight(): number {
  return Math.max(0.02, PUDDLES[0].level + 0.04);
}

/** Paint the test pad; with the coupling on the previous sub-run's tracks are reset first (every run on fresh ground). */
function freshPad(game: GameLike, s: Surface): void {
  clearObstacles(game.physics);
  if (!TEST_OPTIONS.fresh && painted++ > 0) return;
  if (game.physics.groundCoupling) game.ground.reset();
  const hp = padHeight();
  paintGround(game.ground, PAD.x0, PAD.x1, PAD.z0, PAD.z1, () => hp, s);
}

/**
 * Cornering: fixed steer, target speed ramped slowly (quasi steady state). Rows every 0.5 m/s; stops at the limit
 * (spin: sideslip > 25 deg, or speed no longer rising). Reports radius, lateral g, sideslip, axle slip angles, roll.
 */
function corner(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt'): Record<string, unknown> {
  const p = prepFeel(game);
  const out: Record<string, unknown> = { surface: label };
  for (const steer of [1, 0.6, 0.35]) {
    const rows: Array<Record<string, number>> = [];
    freshPad(game, surface);
    p.reset(PAD.cx, PAD.cz, 0);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
    let vT = 1.5, nextRow = 2, spun = 0;
    let acc = { v: 0, yaw: 0, lat: 0, beta: 0, af: 0, ar: 0, roll: 0, n: 0 };
    drive(p, 40, (_t, c) => {
      c.steer = steer;
      const v = p.state.forwardSpeed;
      c.throttle = Math.max(-1, Math.min(1, 0.8 * (vT - v) + 0.1 + 0.02 * vT));
    }, () => {
      const s = p.state;
      const x = s.position.x, z = s.position.z;
      if (x < PAD.x0 + 0.6 || x > PAD.x1 - 0.6 || z < PAD.z0 + 0.6 || z > PAD.z1 - 0.6) shift(p, PAD.cx - x, PAD.cz - z);
      vT += 0.35 * TICK_DT;
      const v = s.forwardSpeed;
      _f.set(0, 0, -1).applyQuaternion(s.quaternion);
      _r.set(1, 0, 0).applyQuaternion(s.quaternion);
      const vl = s.velocity.dot(_r);
      const beta = Math.atan2(vl, Math.max(0.1, Math.abs(v)));
      if (Math.abs(beta) > 0.44) spun++;
      else spun = 0;
      acc.v += v;
      acc.yaw += p.debug.yawRate;
      acc.lat += (v * -p.debug.yawRate) / 9.81;
      acc.beta += beta;
      acc.af += 0.5 * (s.wheels[0].slipAngle + s.wheels[1].slipAngle);
      acc.ar += 0.5 * (s.wheels[2].slipAngle + s.wheels[3].slipAngle);
      acc.roll += p.debug.rollDeg;
      acc.n++;
      if (vT >= nextRow) {
        const n = acc.n;
        rows.push({
          vT: r2(vT), v: r2(acc.v / n), radius: r2(Math.abs(acc.v / acc.yaw)), latG: r2(acc.lat / n), betaDeg: r2((acc.beta / n) * 57.3),
          frontSlipDeg: r2((acc.af / n) * 57.3), rearSlipDeg: r2((acc.ar / n) * 57.3), rollDeg: r2(acc.roll / n),
        });
        acc = { v: 0, yaw: 0, lat: 0, beta: 0, af: 0, ar: 0, roll: 0, n: 0 };
        nextRow += 0.5;
      }
      if (spun > 30) {
        rows.push({ spinAtV: r2(v), vT: r2(vT) });
        return true;
      }
      return vT > 10 || p.upsideDown;
    });
    out[`steer${steer}`] = rows;
  }
  return out;
}

/** Power oversteer: steady corner at ~0.6 g, then full throttle; lift-off: then throttle released. */
function powerOver(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt'): Record<string, unknown> {
  const p = prepFeel(game);
  const res: Record<string, unknown> = { surface: label };
  for (const [name, thr, vC, stC] of [['fullThrottle', 1, 5, 0.4], ['fullThrottleLimit', 1, 6, 0.6], ['halfThrottleLimit', 0.6, 6, 0.6], ['liftOff', 0, 5, 0.4], ['liftOffLimit', 0, 6, 0.6], ['brake', -0.6, 5, 0.4]] as Array<[string, number, number, number]>) {
    freshPad(game, surface);
    p.reset(PAD.cx, PAD.cz, 0);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
    p.setForwardSpeed(vC);
    let base = 0, bn = 0, peak = 0, beta = 0;
    drive(p, 6, (t, c) => {
      // settle into the corner: steer ramps in over 1 s at constant speed, steady from 2.5 s, event at 4.5 s
      c.steer = stC * Math.min(1, t);
      const v = p.state.forwardSpeed;
      c.throttle = t < 4.5 ? Math.max(-1, Math.min(1, 0.8 * (vC - v) + 0.1 + 0.02 * vC)) : thr;
    }, (t) => {
      const s = p.state;
      const x = s.position.x, z = s.position.z;
      if (x < PAD.x0 + 0.6 || x > PAD.x1 - 0.6 || z < PAD.z0 + 0.6 || z > PAD.z1 - 0.6) shift(p, PAD.cx - x, PAD.cz - z);
      const y = -p.debug.yawRate;
      if (t > 3.5 && t < 4.5) { base += y; bn++; }
      if (t > 4.5 && t < 5.5) peak = Math.max(peak, y);
      if (t > 4.5 && t < 5.5) {
        _r.set(1, 0, 0).applyQuaternion(s.quaternion);
        beta = Math.max(beta, Math.abs(Math.atan2(s.velocity.dot(_r), Math.max(0.1, Math.abs(s.forwardSpeed)))) * 57.3);
      }
    });
    res[name] = { yawBefore: r2(base / bn), yawPeakAfter: r2(peak), maxSideslipDeg: r2(beta) };
  }
  return res;
}

/**
 * Keyboard steering as the game's Input turns a held key into a ramp (speed-dependent build-up ~5 /s at walking
 * pace .. 2.3 /s at 14 m/s, slower near centre, return 7.5 .. 5 /s).
 */
function kbRamp(cur: number, held: number, speed: number, dt: number): number {
  const sm = Math.min(1, Math.max(0, (speed - 1.5) / 12.5));
  const hi = sm * sm * (3 - 2 * sm);
  const inRate = 5.0 + (2.3 - 5.0) * hi;
  const outRate = 7.5 + (5.0 - 7.5) * hi;
  const step = (to: number, rate: number) => (cur < to ? Math.min(to, cur + rate * dt) : Math.max(to, cur - rate * dt));
  if (held === 0) return step(0, outRate);
  if (cur * held < 0) return step(held, outRate + inRate);
  return step(held, inRate * (Math.abs(cur) < 0.25 ? 0.75 : 1));
}

const sstep = (e0: number, e1: number, x: number): number => {
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
};

/**
 * Keyboard throttle as the game's Input produces it (mirrors Input.poll / Input.tractionCap): the key ramps the
 * throttle in at 5.5 /s and out at 10 /s; with TEST_OPTIONS.assist (the game's default setting) the keyboard traction
 * assist caps it while steering hard at low speed, on wheelspin in a turn and when the tail slides out at speed.
 */
export class KbThrottle {
  thr = 0;
  cap = 1;
  minCap = 1;
  reset(thr = 0): void {
    this.thr = thr;
    this.cap = 1;
    this.minCap = 1;
  }
  /** held: +1 W, -1 S, 0 none; steer: the keyboard steering value (-1..1) */
  update(p: VehiclePhysics, held: number, steer: number, dt: number): number {
    const speed = Math.abs(p.state.forwardSpeed);
    let cap = 1;
    if (TEST_OPTIONS.assist) {
      const s = sstep(0.25, 0.8, Math.abs(steer));
      cap = 1 - 0.45 * s * (1 - sstep(2, 7, speed));
      const w = p.state.wheels;
      let sr = 0, n = 0;
      for (let i = 0; i < 4; i++) {
        if (!w[i].contact) continue;
        sr += w[i].slipRatio;
        n++;
      }
      if (n > 0) cap = Math.min(cap, 1 - 0.5 * sstep(0.6, 2.2, sr / n) * s);
      const sa = 0.5 * (Math.abs(w[2].slipAngle) + Math.abs(w[3].slipAngle));
      cap = Math.min(cap, 1 - 0.6 * sstep(0.3, 0.75, sa) * sstep(1.5, 3.5, speed));
      cap = Math.min(1, Math.max(0.35, cap));
    }
    this.cap = cap < this.cap ? cap : Math.min(cap, this.cap + 3 * dt);
    this.minCap = Math.min(this.minCap, this.cap);
    const target = held > 0 ? held * this.cap : held;
    const building = target !== 0 && this.thr * target >= 0 && Math.abs(target) > Math.abs(this.thr);
    const rate = (building ? 5.5 : 10) * dt;
    this.thr = this.thr < target ? Math.min(target, this.thr + rate) : Math.max(target, this.thr - rate);
    return this.thr;
  }
}
const kbt = new KbThrottle();

/**
 * Keyboard driver: full throttle held, the steer key held for tSteer at speed v0, then released (no counter-steer).
 * raw = step steering input (servo-limited only) instead of the keyboard ramp. Spin or drift?
 */
function keyboard(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt', raw = false): Record<string, unknown> {
  const p = prepFeel(game);
  const out: Record<string, unknown> = { surface: label, input: raw ? 'step' : 'keyboard ramp' };
  for (const v0 of [6, 9, 12]) {
    for (const tSteer of [0.4, 0.8]) {
      freshPad(game, surface);
      p.reset(PAD.cx, PAD.cz, 0);
      drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
      p.setForwardSpeed(v0);
      let maxBeta = 0, heading = 0, maxYaw = 0, st = 0;
      _f.set(0, 0, -1).applyQuaternion(p.state.quaternion);
      const h0 = Math.atan2(-_f.x, -_f.z);
      kbt.reset(1);
      drive(p, 2.0, (t, c) => {
        const held = t < tSteer ? 1 : 0;
        st = raw ? held : kbRamp(st, held, Math.abs(p.state.forwardSpeed), TICK_DT);
        c.throttle = raw ? 1 : kbt.update(p, 1, st, TICK_DT);
        c.steer = st;
      }, () => {
        const s = p.state;
        const x = s.position.x, z = s.position.z;
        if (x < PAD.x0 + 0.6 || x > PAD.x1 - 0.6 || z < PAD.z0 + 0.6 || z > PAD.z1 - 0.6) shift(p, PAD.cx - x, PAD.cz - z);
        _r.set(1, 0, 0).applyQuaternion(s.quaternion);
        const sp = s.velocity.length();
        if (sp > 1) maxBeta = Math.max(maxBeta, Math.abs(Math.atan2(s.velocity.dot(_r), s.forwardSpeed)) * 57.3);
        maxYaw = Math.max(maxYaw, Math.abs(p.debug.yawRate));
      });
      _f.set(0, 0, -1).applyQuaternion(p.state.quaternion);
      heading = ((Math.atan2(-_f.x, -_f.z) - h0) * 180) / Math.PI;
      while (heading > 180) heading -= 360;
      while (heading < -180) heading += 360;
      out[`v${v0}_steer${tSteer}s`] = {
        maxSideslipDeg: r2(maxBeta), maxYawRate: r2(maxYaw), headingChangeDeg: r2(heading), endSpeed: r2(p.state.forwardSpeed), spun: maxBeta > 90,
        ...(raw ? {} : { minAssistCap: r2(kbt.minCap) }),
      };
    }
  }
  return out;
}

/**
 * A keyboard player pulling away: W from a standstill (the Input throttle ramp, ~0.18 s to full), the steer key held
 * from tKey for `hold` seconds, then released with W still held. The low-speed wheelspin case: must slide, not spin.
 */
function keyboardLaunch(game: GameLike, surface: Surface = GARDEN_DIRT, label = 'garden dirt'): Record<string, unknown> {
  const p = prepFeel(game);
  const out: Record<string, unknown> = { surface: label };
  for (const [tKey, hold] of [[0.6, 0.5], [0.6, 0.8], [1.0, 0.8]] as Array<[number, number]>) {
    freshPad(game, surface);
    p.reset(PAD.cx, PAD.cz, 0);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
    let st = 0, maxB = 0, vKey = 0;
    const h0 = slipAndHeading(p).heading;
    let hPrev = h0, yaw = 0;
    kbt.reset(0);
    drive(p, tKey + hold + 1.2, (t, c) => {
      const held = t >= tKey && t < tKey + hold ? 1 : 0;
      if (t < tKey) vKey = Math.abs(p.state.forwardSpeed);
      st = kbRamp(st, held, Math.abs(p.state.forwardSpeed), TICK_DT);
      c.throttle = kbt.update(p, 1, st, TICK_DT);
      c.steer = st;
    }, () => {
      onPad(p);
      const { beta, heading, speed } = slipAndHeading(p);
      yaw += wrapDeg(((heading - hPrev) * 180) / Math.PI);
      hPrev = heading;
      if (speed > 1) maxB = Math.max(maxB, Math.abs(beta) * 57.3);
    });
    out[`key${tKey}s_hold${hold}s`] = {
      speedAtKey: r2(vKey), maxSideslipDeg: r2(maxB), headingChangeDeg: r2(-yaw), endSpeed: r2(p.state.velocity.length()), spun: maxB > 90,
      minAssistCap: r2(kbt.minCap),
    };
  }
  return out;
}

/** Full lock + full throttle donut and handbrake turn: yaw rate must stay plausible. */
function donut(game: GameLike): Record<string, unknown> {
  const p = prepFeel(game);
  freshPad(game, PACKED_DIRT);
  p.reset(PAD.cx, PAD.cz, 0);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
  let maxYaw = 0, sumYaw = 0, n = 0, maxRoll = 0, lifted = 0;
  drive(p, 6, (_t, c) => { c.throttle = 1; c.steer = 1; }, (t) => {
    const s = p.state;
    if (s.position.x < PAD.x0 + 0.6 || s.position.x > PAD.x1 - 0.6 || s.position.z < PAD.z0 + 0.6 || s.position.z > PAD.z1 - 0.6) shift(p, PAD.cx - s.position.x, PAD.cz - s.position.z);
    const y = Math.abs(p.debug.yawRate);
    maxYaw = Math.max(maxYaw, y);
    maxRoll = Math.max(maxRoll, Math.abs(p.debug.rollDeg));
    if (t > 2) { sumYaw += y; n++; }
    if (s.wheels.filter((w) => !w.contact).length >= 2) lifted++;
  });
  const donutRes = { maxYawRate: r2(maxYaw), avgYawRate: r2(sumYaw / n), maxRollDeg: r2(maxRoll), liftedTicks: lifted, speed: r2(p.state.velocity.length()) };
  // handbrake turn from 8 m/s
  freshPad(game, PACKED_DIRT);
  p.reset(PAD.cx + 2.5, PAD.cz + 1.5, Math.PI / 2);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
  p.setForwardSpeed(8);
  _f.set(0, 0, -1).applyQuaternion(p.state.quaternion);
  const h0 = Math.atan2(-_f.x, -_f.z);
  drive(p, 1.2, (t, c) => { c.throttle = 0; c.steer = t < 0.9 ? -1 : 0; c.handbrake = t < 0.6; });
  _f.set(0, 0, -1).applyQuaternion(p.state.quaternion);
  const h1 = Math.atan2(-_f.x, -_f.z);
  let dh = ((h1 - h0) * 180) / Math.PI;
  while (dh > 180) dh -= 360;
  while (dh < -180) dh += 360;
  return { donut: donutRes, handbrakeTurnDeg: r2(dh), handbrakeEndSpeed: r2(p.state.velocity.length()) };
}

/** Signed sideslip (rad) and heading (rad) of the car; beta > 0 = velocity points to the car's right. */
function slipAndHeading(p: VehiclePhysics): { beta: number; heading: number; speed: number } {
  const s = p.state;
  _f.set(0, 0, -1).applyQuaternion(s.quaternion);
  _r.set(1, 0, 0).applyQuaternion(s.quaternion);
  const vf = s.velocity.dot(_f), vl = s.velocity.dot(_r);
  const speed = Math.hypot(vf, vl);
  return { beta: speed > 0.5 ? Math.atan2(vl, vf) : 0, heading: Math.atan2(-_f.x, -_f.z), speed };
}

/** keep the car on the test pad (treadmill) */
function onPad(p: VehiclePhysics): void {
  const x = p.state.position.x, z = p.state.position.z;
  if (x < PAD.x0 + 0.6 || x > PAD.x1 - 0.6 || z < PAD.z0 + 0.6 || z > PAD.z1 - 0.6) shift(p, PAD.cx - x, PAD.cz - z);
}

const wrapDeg = (d: number) => {
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
};

/**
 * Holding a power slide like a player: from v0, full lock + full throttle kicks the rear out; once the drift angle
 * passes 12 deg a counter-steering driver tries to hold it at ~25 deg for 3 s. `keys` = keyboard driver (steer key
 * left / right / none through the Input ramp, throttle on / off; if power alone has not kicked the tail out 0.75 s in,
 * as on a grippy packed line at speed, it taps the handbrake like a player would), else an analogue (gamepad) driver.
 * Reports how
 * long the slide was held (drift angle 8..75 deg, speed > 1.5 m/s), the drift angle range, whether it spun (> 100
 * deg) and the speed kept. Right-hand turn: steer + = into the turn, - = counter-steer.
 */
function driftHold(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt', keys = false): Record<string, unknown> {
  const p = prepFeel(game);
  const out: Record<string, unknown> = { surface: label, driver: keys ? 'keyboard' : 'analogue' };
  const target = (25 * Math.PI) / 180;
  for (const v0 of [6, 9]) {
    freshPad(game, surface);
    p.reset(PAD.cx, PAD.cz, 0);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
    p.setForwardSpeed(v0);
    let phase = 0, tKick = -1, held = 0, bestHeld = 0, maxB = 0, minB = 1e9, spun = false, sumV = 0, nV = 0, st = 0;
    let lastB = 0, yawSum = 0, hbT = 0, init = 'power';
    const h0 = slipAndHeading(p).heading;
    let hPrev = h0;
    kbt.reset(1);
    drive(p, 4.5, (t, c) => {
      const { beta, speed } = slipAndHeading(p);
      const bd = -beta; // drift angle of a right-hand turn (> 0 = tail out)
      const dbd = (bd - lastB) / TICK_DT;
      lastB = bd;
      let hb = false;
      if (phase === 0) {
        st = keys ? kbRamp(st, 1, speed, TICK_DT) : 1;
        c.throttle = keys ? kbt.update(p, 1, st, TICK_DT) : 1;
        if (keys && t > 0.75 && hbT < 0.2) {
          hb = true;
          hbT += TICK_DT;
          init = 'handbrake tap';
        }
        if (bd > 0.21) { phase = 1; tKick = t; }
        if (t > 1.5) phase = 2; // never kicked out
      } else if (phase === 1) {
        const e = bd - target;
        if (keys) {
          const k = e + 0.12 * dbd;
          const key = k > 0.07 ? -1 : k < -0.07 ? 1 : 0;
          st = kbRamp(st, key, speed, TICK_DT);
          c.throttle = kbt.update(p, e > 0.3 ? 0 : 1, st, TICK_DT);
        } else {
          st = Math.max(-1, Math.min(1, 0.25 - 3.5 * e - 0.35 * dbd));
          c.throttle = Math.max(0.15, Math.min(1, 0.75 - 2.5 * e));
        }
      } else {
        c.throttle = 0.3;
        st = keys ? kbRamp(st, 0, speed, TICK_DT) : 0;
      }
      c.steer = st;
      c.handbrake = hb;
    }, (t) => {
      onPad(p);
      const { beta, speed, heading } = slipAndHeading(p);
      yawSum += wrapDeg(((heading - hPrev) * 180) / Math.PI);
      hPrev = heading;
      const bd = -beta;
      if (phase === 1) {
        maxB = Math.max(maxB, bd);
        if (t - tKick > 0.3) minB = Math.min(minB, bd);
        sumV += speed;
        nV++;
        if (bd > 0.14 && bd < 1.31 && speed > 1.5) held += TICK_DT;
        else held = 0;
        bestHeld = Math.max(bestHeld, held);
        if (bd > 1.75) spun = true;
        if (t - tKick > 3) phase = 2;
      }
      return spun;
    });
    out[`v${v0}`] = {
      kickAfter: r2(tKick), ...(keys ? { initiation: init } : {}), heldS: r2(bestHeld), maxDriftDeg: r2(maxB * 57.3), minDriftDeg: r2((minB > 1e8 ? 0 : minB) * 57.3),
      meanSpeed: r2(nV ? sumV / nV : 0), headingChangeDeg: r2(-yawSum), spun, endSpeed: r2(p.state.velocity.length()),
      pass: bestHeld >= 1.5 && !spun,
    };
  }
  return out;
}

/**
 * Handbrake turn from 8 m/s (neutral throttle): full lock + handbrake for 0.5 s, then the handbrake is released, the
 * steering straightened and the throttle applied (drive away). Rear wheels must lock, the front ones keep rolling;
 * the car must rotate quickly without stopping dead.
 */
function handbrakeTurn(game: GameLike, surface: Surface = PACKED_DIRT, label = 'packed dirt'): Record<string, unknown> {
  const p = prepFeel(game);
  const out: Record<string, unknown> = { surface: label };
  for (const [name, hbT] of [['hb0.5s', 0.5], ['hb0.8s', 0.8]] as Array<[string, number]>) {
    freshPad(game, surface);
    p.reset(PAD.cx + 2.5, PAD.cz + 1.5, Math.PI / 2);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
    p.setForwardSpeed(8);
    const h0 = slipAndHeading(p).heading;
    let hPrev = h0, yaw = 0, yawAt1 = 0, minV = 1e9, rearLock = 0, frontRoll = 0, n = 0, maxYawRate = 0, vAt60 = -1;
    drive(p, 2.0, (t, c) => {
      c.handbrake = t < hbT;
      c.steer = t < hbT ? -1 : 0;
      c.throttle = t < hbT ? 0 : 1;
    }, (t) => {
      onPad(p);
      const s = p.state;
      const { heading, speed } = slipAndHeading(p);
      yaw += wrapDeg(((heading - hPrev) * 180) / Math.PI);
      hPrev = heading;
      if (t <= 1.0 + 1e-6) yawAt1 = yaw;
      if (vAt60 < 0 && Math.abs(yaw) >= 60) vAt60 = speed;
      maxYawRate = Math.max(maxYawRate, Math.abs(p.debug.yawRate));
      if (t < 1.2) minV = Math.min(minV, speed);
      if (t > 0.1 && t < hbT) {
        n++;
        const r = p.spec.wheelRadius;
        if (Math.abs(s.wheels[2].omega) < 0.5 && Math.abs(s.wheels[3].omega) < 0.5) rearLock++;
        const vf = Math.abs(p.debug.wheels[0].vLong) + Math.abs(p.debug.wheels[1].vLong);
        const wf = Math.abs(s.wheels[0].omega * r) + Math.abs(s.wheels[1].omega * r);
        if (vf > 0.5 && wf > 0.6 * vf) frontRoll++;
      }
    });
    out[name] = {
      yawAt1sDeg: r2(Math.abs(yawAt1)), yawTotalDeg: r2(Math.abs(yaw)), maxYawRate: r2(maxYawRate), speedAt60deg: r2(vAt60), minSpeed: r2(minV),
      endSpeed: r2(p.state.velocity.length()), rearLockedFrac: r2(rearLock / Math.max(1, n)), frontRollingFrac: r2(frontRoll / Math.max(1, n)),
      upright: !p.upsideDown,
      // rotates quickly on locked rear wheels, still moving when 60 deg round (not stopped dead), drives away after
      pass: Math.abs(yawAt1) > 60 && rearLock / Math.max(1, n) > 0.9 && frontRoll / Math.max(1, n) > 0.5 && vAt60 > 2 &&
        p.state.velocity.length() > 2 && !p.upsideDown,
    };
  }
  return out;
}

/**
 * The 'dirt flying' moments on the garden's authored dirt patch (pristine ground, coupling on, keyboard throttle):
 * a straight full-throttle launch (QA repro spawn -0.5,-4.6 heading west) must spin the rear wheels up and throw
 * dirt in the first 0.6 s; a hard stop with S from ~8 m/s (W 1.2 s from 1.4,-4.8 first) must lock the wheels and
 * plough. Ejecta = GroundSim.stats.ejectedVolume (cm^3).
 */
function dirtRoost(game: GameLike): Record<string, unknown> {
  const p = prep(game, true);
  const g = game.ground;
  const out: Record<string, unknown> = {};
  // launch
  p.reset(-0.5, -4.6, Math.PI / 2);
  drive(p, 0.5, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
  let ej0 = g.stats.ejectedVolume;
  let maxSr = 0;
  kbt.reset(0);
  drive(p, 0.6, (_t, c) => { c.throttle = kbt.update(p, 1, 0, TICK_DT); c.steer = 0; }, () => {
    const w = p.state.wheels;
    maxSr = Math.max(maxSr, 0.5 * (w[2].slipRatio + w[3].slipRatio));
  });
  const ejL = (g.stats.ejectedVolume - ej0) * 1e6;
  out.launch = { maxRearSlipRatio: r2(maxSr), ejectaCm3: r2(ejL), speedAt06s: r2(p.state.forwardSpeed), pass: maxSr > 0.8 && ejL > 5 };
  // hard stop
  g.reset();
  p.reset(1.4, -4.8, Math.PI / 2);
  drive(p, 0.5, (_t, c) => { c.throttle = 0; c.steer = 0; });
  kbt.reset(0);
  drive(p, 1.2, (_t, c) => { c.throttle = kbt.update(p, 1, 0, TICK_DT); });
  const v0 = p.state.forwardSpeed;
  const x0 = p.state.position.x;
  ej0 = g.stats.ejectedVolume;
  let minF = 0, sum = 0, n = 0;
  drive(p, 1.5, (_t, c) => { c.throttle = kbt.update(p, -1, 0, TICK_DT); }, () => {
    const w = p.state.wheels;
    if (p.state.forwardSpeed < 0.5) return true;
    minF = Math.min(minF, 0.5 * (w[0].slipRatio + w[1].slipRatio));
    sum += 0.25 * (w[0].slipRatio + w[1].slipRatio + w[2].slipRatio + w[3].slipRatio);
    n++;
  });
  const ejB = (g.stats.ejectedVolume - ej0) * 1e6;
  out.brake = {
    v0: r2(v0), stopDistance: r2(x0 - p.state.position.x), minFrontSlipRatio: r2(minF), meanSlipRatio: r2(sum / Math.max(1, n)),
    ejectaCm3: r2(ejB), pass: minF < -0.8 && ejB > 5,
  };
  return out;
}

/**
 * The jump at the take-off speeds a player reaches: full throttle up the ramp, then at take-off either keep the
 * throttle (hold), lift off (lift: neutral) or brake. Pitch at the first touchdown / extremes in the air.
 */
function jumpLift(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  const out: Record<string, unknown> = {};
  for (const v0 of [7, 8.5, 10]) {
    for (const mode of ['hold', 'lift', 'brake']) {
      p.reset(JUMP.x - 3.2, JUMP.z, -Math.PI / 2);
      drive(p, 0.4, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
      p.setForwardSpeed(v0 - 0.6);
      let off = -1, land = -1, landPitch = 0, minPitch = 0, maxPitch = 0, vTake = 0, bounces = 0, wasAir = false, tumble = false;
      drive(p, 2.2, (t, c) => {
        c.steer = 0;
        if (off < 0) c.throttle = 0.5 + 0.5 * Math.max(0, Math.min(1, (v0 - p.state.forwardSpeed) * 2));
        else c.throttle = mode === 'hold' ? 1 : mode === 'lift' ? 0 : -1;
        if (land >= 0 && t - land > 0.3) c.throttle = 0;
      }, (t) => {
        const s = p.state;
        if (s.airborne && off < 0 && s.position.x > JUMP.x - 1.2) {
          off = t;
          vTake = s.velocity.length();
        }
        if (off >= 0 && land < 0) {
          minPitch = Math.min(minPitch, p.debug.pitchDeg);
          maxPitch = Math.max(maxPitch, p.debug.pitchDeg);
          if (!s.airborne && t - off > 0.05) {
            land = t;
            landPitch = p.debug.pitchDeg;
          }
        }
        if (land >= 0 && s.airborne && !wasAir) bounces++;
        wasAir = s.airborne;
        if (p.upsideDown) tumble = true;
        return land >= 0 && t - land > 1.0;
      });
      out[`v${v0}_${mode}`] = {
        vTakeoff: r2(vTake), airtime: r2(land - off), landPitchDeg: r2(landPitch), airPitchMinDeg: r2(minPitch), airPitchMaxDeg: r2(maxPitch),
        bounces, tumbled: tumble,
        // holding or lifting off the throttle must land sanely; a full brake in the air is meant to dip the nose
        ...(mode !== 'brake' ? { pass: land >= 0 && Math.abs(landPitch) < 35 && !tumble } : {}),
      };
    }
  }
  return out;
}

/** Lift-off coast-down (neutral throttle, ESC drag brake) from 10 m/s (36 km/h) on dirt, lawn and gravel. */
function coast(game: GameLike): Record<string, unknown> {
  const p = prepFeel(game);
  const out: Record<string, unknown> = {};
  for (const [name, s] of [['dirt', PACKED_DIRT], ['lawn', LAWN], ['gravel', GRAVEL]] as Array<[string, Surface]>) {
    freshStrip(game, s);
    p.reset(-11.5, STRIP.z, -Math.PI / 2);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
    p.setForwardSpeed(10);
    let lx = p.state.position.x, dist = 0, tStop = -1, d5 = -1, maxLong = 0;
    drive(p, 8, (_t, c) => { c.throttle = 0; }, (t) => {
      dist += p.state.position.x - lx;
      lx = p.state.position.x;
      if (p.state.position.x > 11) { shift(p, -21, 0); lx -= 21; }
      if (d5 < 0 && p.state.forwardSpeed < 5) d5 = dist;
      maxLong = Math.max(maxLong, -p.debug.longG);
      if (p.state.forwardSpeed < 0.05) { tStop = t; return true; }
    });
    out[name] = {
      coastDistance: r2(dist), coastTime: r2(tStop), distTo5ms: r2(d5), avgDecelG: r2(10 / Math.max(0.1, tStop) / 9.81), peakDecelG: r2(maxLong),
      pass: tStop > 0 && dist >= 8 && dist <= 15,
    };
  }
  return out;
}

/** Parked on a slope: drift over 10 s after settling. */
function slope(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  const out: Record<string, unknown> = {};
  for (const deg of [10, 20]) {
    const tn = Math.tan((deg * Math.PI) / 180);
    const xc = 6.0, zc = -2.8;
    paintGround(game.ground, 3.6, 8.4, -4.6, -1.0, (x) => 0.1 + tn * (x - xc), LAWN);
    for (const [name, yaw] of [['downhill', Math.PI / 2], ['across', 0]] as Array<[string, number]>) {
      p.reset(xc, zc, yaw);
      drive(p, 2, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
      const a = p.state.position.clone();
      let maxV = 0;
      drive(p, 10, (_t, c) => { c.throttle = 0; }, () => { maxV = Math.max(maxV, p.state.velocity.length()); });
      const b = p.state.position;
      out[`${deg}deg_${name}`] = { pitchDeg: r2(p.debug.pitchDeg), rollDeg: r2(p.debug.rollDeg), driftMm: r3(a.distanceTo(b) * 1000), maxSpeedMmS: r3(maxV * 1000), settleDropMm: r3((a.y - b.y) * 1000) };
    }
  }
  return out;
}

/** Jump over the mound at a given approach speed. */
function jump(game: GameLike, speeds = [5, 7, 9, 11]): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  const rows: Array<Record<string, number | string>> = [];
  for (const v0 of speeds) {
    // approach from the west along the mound's long axis
    p.reset(JUMP.x - 3.2, JUMP.z, -Math.PI / 2);
    drive(p, 0.4, (_t, c) => { c.throttle = 0; c.steer = 0; });
    p.setForwardSpeed(v0);
    let air = 0, airMax = 0, airStart = -1, landed = false, bounces = 0, maxComp = 0, maxPen = 0, hull = 0, maxY = -1;
    let wasAir = false, landT = -1, maxRoll = 0, maxPitch = 0, minPitch = 0;
    const g0 = p.state.position.y;
    drive(p, 3.0, (_t, c) => { c.throttle = 0.55; c.steer = 0; }, (t) => {
      const s = p.state;
      if (s.airborne) {
        if (!wasAir) {
          if (landed) bounces++;
          airStart = t;
        }
        air += TICK_DT;
      } else if (wasAir) {
        airMax = Math.max(airMax, t - airStart);
        landed = true;
        if (landT < 0) landT = t;
      }
      wasAir = s.airborne;
      maxY = Math.max(maxY, s.position.y - g0);
      if (landT >= 0 && t - landT < 0.6) for (const w of s.wheels) maxComp = Math.max(maxComp, w.compression);
      maxPen = Math.max(maxPen, p.debug.maxPenetration);
      hull += p.debug.hullContacts > 0 ? 1 : 0;
      maxRoll = Math.max(maxRoll, Math.abs(p.debug.rollDeg));
      maxPitch = Math.max(maxPitch, p.debug.pitchDeg);
      minPitch = Math.min(minPitch, p.debug.pitchDeg);
    });
    rows.push({
      v0, airtime: r2(airMax), totalAir: r2(air), apexM: r2(maxY), maxCompression: r3(maxComp),
      travel: p.spec.suspension.travel, bouncesAfterLanding: bounces, hullContactTicks: hull, maxPenetrationMm: r2(maxPen * 1000),
      maxRollDeg: r2(maxRoll), pitchUpDeg: r2(maxPitch), pitchDownDeg: r2(minPitch), upright: p.upsideDown ? 'NO' : 'yes',
      endSpeed: r2(p.state.forwardSpeed),
    });
  }
  return { rows };
}

/** Head-on impacts at 15 m/s: fence, oak, lamp post, shed. */
function impacts(game: GameLike, v0 = 15): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  const events: ImpactEvent[] = [];
  const off = bus.on('impact', (e) => events.push({ ...e }));
  const out: Record<string, unknown> = {};
  const oak = OBSTACLE_BY_ID.get('oak')!;
  const lamp = OBSTACLE_BY_ID.get('lamp-2')!;
  const shed = OBSTACLE_BY_ID.get('shed')!;
  const eastFence = FENCE[1].ax - FENCE[1].thickness / 2;
  const cases: Array<{ name: string; x: number; z: number; yaw: number; check: () => number }> = [
    { name: 'fenceEast', x: 11.0, z: -2.6, yaw: -Math.PI / 2, check: () => maxBeyondX(p, eastFence) },
    { name: 'fenceEast45', x: 11.6, z: -1.0, yaw: -Math.PI / 4, check: () => maxBeyondX(p, eastFence) },
    { name: 'oak', x: oak.x, z: oak.z + 3.0, yaw: 0, check: () => insideCyl(p, oak.x, oak.z, oak.radius) },
    { name: 'oakOffset', x: oak.x + 0.17, z: oak.z + 3.0, yaw: 0, check: () => insideCyl(p, oak.x, oak.z, oak.radius) },
    { name: 'lamp', x: lamp.x, z: lamp.z + 2.6, yaw: 0, check: () => insideCyl(p, lamp.x, lamp.z, lamp.radius) },
    { name: 'lampOffset', x: lamp.x - 0.11, z: lamp.z + 2.6, yaw: 0, check: () => insideCyl(p, lamp.x, lamp.z, lamp.radius) },
    { name: 'shed', x: shed.x - (shed.halfX ?? 1) - 3.0, z: shed.z + 0.3, yaw: -Math.PI / 2, check: () => maxBeyondX(p, shed.x - (shed.halfX ?? 1)) },
  ];
  for (const cs of cases) {
    events.length = 0;
    p.reset(cs.x, cs.z, cs.yaw);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
    p.setForwardSpeed(v0);
    let worst = -1, maxPen = 0, minFwd = 1e9;
    const startPos = p.state.position.clone();
    drive(p, 2.0, (_t, c) => { c.throttle = 0; c.steer = 0; }, () => {
      worst = Math.max(worst, cs.check());
      maxPen = Math.max(maxPen, p.debug.maxPenetration);
      minFwd = Math.min(minFwd, p.state.forwardSpeed);
    });
    const big = events.slice().sort((a, b) => b.impulse - a.impulse)[0];
    out[cs.name] = {
      worstPenetrationMm: r2(worst * 1000), maxContactDepthMm: r2(maxPen * 1000), reboundSpeed: r2(-minFwd), events: events.length,
      biggest: big ? { target: big.target, id: big.targetId ?? '', impulse: r2(big.impulse), speed: r2(big.speed) } : null,
      endSpeed: r2(p.state.velocity.length()), upright: !p.upsideDown, travelled: r2(p.state.position.distanceTo(startPos)),
      finite: Number.isFinite(p.state.position.x + p.state.position.y + p.state.position.z),
    };
  }
  off();
  return out;
}

const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
/** how far any wheel centre / chassis point got beyond the plane x = X (m, <0 = not reached) */
function maxBeyondX(p: VehiclePhysics, X: number): number {
  let m = -1;
  for (const w of p.state.wheels) m = Math.max(m, w.center.x + p.spec.wheelRadius - X);
  const half = p.spec.hull.half;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    _w.set(sx * half[0], 0, sz * half[2]).applyQuaternion(p.state.quaternion).add(p.state.position);
    m = Math.max(m, _w.x - X);
  }
  return m;
}
function insideCyl(p: VehiclePhysics, x: number, z: number, r: number): number {
  // penetration of the hull centre-line points / wheels into the cylinder
  let m = -1;
  for (const w of p.state.wheels) m = Math.max(m, r + p.spec.wheelRadius - Math.hypot(w.center.x - x, w.center.z - z));
  for (let k = -4; k <= 4; k++) {
    _w.set(0, 0, (k / 4) * p.spec.hull.half[2]).applyQuaternion(p.state.quaternion).add(p.state.position);
    m = Math.max(m, r - Math.hypot(_w.x - x, _w.z - z));
  }
  return m;
}

/** Flipped car settles on its roof; reset puts it back upright at rest. Also a hard crash into a rock. */
function rollover(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  const b = body(p);
  p.reset(4.0, -3.0, 0.3);
  b.pos.y += 0.35;
  b.quat.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI * 0.97);
  b.angVel.set(0, 0.5, 0);
  let maxV = 0;
  drive(p, 3, (_t, c) => { c.throttle = 0; c.steer = 0; });
  const a = p.state.position.clone();
  drive(p, 2, (_t, c) => { c.throttle = 0; }, () => { maxV = Math.max(maxV, p.state.velocity.length()); });
  const roof = {
    upsideDown: p.upsideDown, restSpeedMmS: r3(maxV * 1000), driftMm: r3(a.distanceTo(p.state.position) * 1000),
    heightAboveGround: r3(p.state.position.y - game.ground.heightAt(p.state.position.x, p.state.position.z)),
  };
  // wheels spinning while on the roof must not move it much
  const b0 = p.state.position.clone();
  drive(p, 1, (_t, c) => { c.throttle = 1; });
  const roofThrottleMove = r3(b0.distanceTo(p.state.position));
  _f.set(0, 0, -1).applyQuaternion(p.state.quaternion);
  p.reset(p.state.position.x, p.state.position.z, Math.atan2(-_f.x, -_f.z));
  let maxV2 = 0;
  drive(p, 0.5, (_t, c) => { c.throttle = 0; });
  const c0 = p.state.position.clone();
  drive(p, 1.5, (_t, c) => { c.throttle = 0; }, () => { maxV2 = Math.max(maxV2, p.state.velocity.length()); });
  const reset = { upsideDown: p.upsideDown, restSpeedMmS: r3(maxV2 * 1000), driftMm: r3(c0.distanceTo(p.state.position) * 1000) };
  // hard crash: hit rock-2 with one front wheel at 12 m/s
  const rock = OBSTACLE_BY_ID.get('rock-2')!;
  p.reset(rock.x + 0.42, rock.z + 3.2, 0);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; });
  p.setForwardSpeed(12);
  let maxRoll = 0, maxPitch = 0, flips = false;
  drive(p, 3, (_t, c) => { c.throttle = 0; }, () => {
    maxRoll = Math.max(maxRoll, Math.abs(p.debug.rollDeg));
    maxPitch = Math.max(maxPitch, Math.abs(p.debug.pitchDeg));
    if (p.upsideDown) flips = true;
  });
  // high-speed tumble: big lateral slide into a rut / berm trip
  return { roof, roofThrottleMove, reset, rockCrash: { maxRollDeg: r2(maxRoll), maxPitchDeg: r2(maxPitch), wentOver: flips, endUpright: !p.upsideDown } };
}

/** Rut following: lateral force on a wheel straddling the rut wall vs centred; trajectory with a steer bias. */
function rut(game: GameLike, depth = 0.025, halfW = 0.045, berm = 0.012, bermW = 0.05): Record<string, unknown> {
  const p = prep(game);
  stripGround(game.ground, PACKED_DIRT);
  const zr = STRIP.z - 0.18; // left wheel line when the car centre is at STRIP.z heading east
  const prof = (z: number) => {
    const d = Math.abs(z - zr);
    if (d < halfW) return -depth * 0.5 * (1 + Math.cos((Math.PI * d) / halfW));
    if (d < halfW + bermW) return berm * Math.sin((Math.PI * (d - halfW)) / bermW);
    return 0;
  };
  // rut along x from -11 to 11
  paintGround(game.ground, -11, 11, zr - 0.12, zr + 0.12, (_x, z) => STRIP.h + prof(z), null);
  // static lateral force on the left wheels vs offset from the rut centre (car held still: measured after the first tick)
  const latRows: Array<Record<string, number>> = [];
  for (const off of [-0.05, -0.035, -0.02, -0.01, 0, 0.01, 0.02, 0.035, 0.05, 0.3]) {
    p.reset(0, STRIP.z + off, -Math.PI / 2);
    // let it settle vertically with lateral motion frozen
    const bd = body(p);
    for (let i = 0; i < 120; i++) {
      p.step(TICK_DT, makeControlInput());
      bd.pos.z = STRIP.z + off;
      bd.vel.x = bd.vel.z = 0;
      bd.angVel.y = 0;
    }
    const fl = p.debug.wheels[0], rl = p.debug.wheels[2];
    latRows.push({ offsetMm: off * 1000, leftWheelsRutLatN: r2(fl.rutLat + rl.rutLat), rightWheelsRutLatN: r2(p.debug.wheels[1].rutLat + p.debug.wheels[3].rutLat) });
  }
  // dynamic: 5 m/s with a constant slight right steer, lateral drift after 4 m:
  //  inRuts   = both wheel lines in ruts (a worn track), oneRut = left wheels in a rut,
  //  straddle = one rut between the wheels (under the chassis), flat = no ruts.
  const traj = (mode: string) => {
    stripGround(game.ground, PACKED_DIRT);
    const zc = STRIP.z;
    const lines = mode === 'inRuts' ? [zc - 0.18, zc + 0.18] : mode === 'oneRut' ? [zc - 0.18] : mode === 'straddle' ? [zc] : [];
    for (const zl of lines) {
      paintGround(game.ground, -11, 11, zl - 0.12, zl + 0.12, (_x, z) => {
        const d = Math.abs(z - zl);
        if (d < halfW) return STRIP.h - depth * 0.5 * (1 + Math.cos((Math.PI * d) / halfW));
        if (d < halfW + bermW) return STRIP.h + berm * Math.sin((Math.PI * (d - halfW)) / bermW);
        return STRIP.h;
      }, null);
    }
    p.reset(-10, zc, -Math.PI / 2);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
    p.setForwardSpeed(5);
    const z0 = p.state.position.z, x0 = p.state.position.x;
    let zAt4 = NaN, maxLat = 0;
    drive(p, 2.0, (_t, c) => {
      c.steer = 0.08;
      c.throttle = 0.6 * (5 - p.state.forwardSpeed) + 0.2;
    }, () => {
      const dx = p.state.position.x - x0;
      let lat = 0;
      for (const w of p.debug.wheels) lat += w.rutLat;
      if (dx < 4) maxLat = Math.min(maxLat, lat);
      if (Number.isNaN(zAt4) && dx > 4) zAt4 = p.state.position.z - z0;
    });
    return { driftAt4m_mm: r2(zAt4 * 1000), maxRutRestoringN: r2(-maxLat) };
  };
  const res = { staticLateral: latRows, inRuts: traj('inRuts'), oneRut: traj('oneRut'), straddle: traj('straddle'), flat: traj('flat') };
  return res;
}

/**
 * Steering out of a worn track: both wheel lines in painted ruts (cosine profile + berms of 40 % depth) of 8 / 15 /
 * 30 mm, 4 m/s, constant steer input. Reports the lateral offset (mm) after 2 m: ~0 = the ruts hold the car, large =
 * it climbed out. Shallow ruts should hold small corrections only; even 30 mm mud ruts must be escapable at full lock.
 */
function rutSteer(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  const out: Record<string, unknown> = {};
  const halfW = 0.045, bermW = 0.05, zc = STRIP.z;
  for (const depth of [0.008, 0.015, 0.03]) {
    stripGround(game.ground, PACKED_DIRT);
    for (const zl of [zc - 0.18, zc + 0.18]) {
      paintGround(game.ground, -11, 11, zl - 0.12, zl + 0.12, (_x, z) => {
        const d = Math.abs(z - zl);
        if (d < halfW) return STRIP.h - depth * 0.5 * (1 + Math.cos((Math.PI * d) / halfW));
        if (d < halfW + bermW) return STRIP.h + 0.4 * depth * Math.sin((Math.PI * (d - halfW)) / bermW);
        return STRIP.h;
      }, null);
    }
    const row: Record<string, number> = {};
    for (const steer of [0.1, 0.2, 0.4, 1]) {
      p.reset(-10, zc, -Math.PI / 2);
      drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
      p.setForwardSpeed(4);
      const x0 = p.state.position.x;
      let off = NaN;
      drive(p, 2.5, (_t, c) => { c.steer = steer; c.throttle = 0.6 * (4 - p.state.forwardSpeed) + 0.2; }, () => {
        if (p.state.position.x - x0 > 2) {
          off = p.state.position.z - zc;
          return true;
        }
      });
      row[`steer${steer}`] = Math.round(off * 1000);
    }
    out[`depth${depth * 1000}mm`] = row;
  }
  return out;
}

/**
 * Ruts made by the ground model itself (ground coupling on): repeated straight passes across the dirt patch, then a
 * pass with a small steering bias on the worn vs the fresh ground. Reports the rut depth under the wheel lines and
 * how far the car drifts off the line. Meaningful with the real GroundSim (the stub carves crude ruts).
 */
function wornLine(game: GameLike, passes = 30, v = 5): Record<string, unknown> {
  const p = prep(game, true);
  const g = game.ground;
  const x0 = -8.0, x1 = -1.2, z = -4.7, yaw = -Math.PI / 2; // heading east, south of the jump
  const pass = (bias: number, coupling: boolean) => {
    p.groundCoupling = coupling;
    p.reset(x0, z, yaw);
    drive(p, 0.25, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
    p.setForwardSpeed(v);
    let zAt = NaN, lat = 0, n = 0;
    drive(p, (x1 - x0) / v + 0.3, (_t, c) => {
      c.steer = bias;
      c.throttle = 0.6 * (v - p.state.forwardSpeed) + 0.15;
    }, () => {
      const s = p.state;
      for (const w of p.debug.wheels) lat += Math.abs(w.rutLat);
      n++;
      if (Number.isNaN(zAt) && s.position.x > x0 + 5) zAt = s.position.z - z;
      return s.position.x > x1;
    });
    return { driftAt5m_mm: r2(zAt * 1000), meanAbsRutLatN: r2(lat / Math.max(1, n)) };
  };
  const bias = 0.05;
  const fresh = pass(bias, false);
  for (let i = 0; i < passes; i++) pass(0, true);
  // rut profile across the wheel lines at the middle of the run (height - base, mm)
  const prof: number[] = [];
  const xm = (x0 + x1) / 2 + 0.5;
  let deepest = 0;
  for (let d = -0.3; d <= 0.3001; d += 0.02) {
    const dh = g.heightAt(xm, z + d) - g.sampleField(g.base, xm, z + d);
    prof.push(Math.round(dh * 1000));
    deepest = Math.min(deepest, dh);
  }
  const straightWorn = pass(0, false);
  const worn = pass(bias, false);
  p.groundCoupling = true;
  return { passes, speed: v, steerBias: bias, rutProfileMm: prof.join(' '), deepestMm: r2(deepest * 1000), fresh, worn, straightWorn };
}

/** Driving into a soft bush: strong velocity-dependent drag, throttled bushContact events. */
function bush(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  const b = OBSTACLE_BY_ID.get('bush-7')!; // (-3.5, 1.5) r 0.6
  const evs: Array<{ id: string; intensity: number }> = [];
  const off = bus.on('bushContact', (e) => evs.push({ id: e.id, intensity: e.intensity }));
  const out: Record<string, unknown> = {};
  for (const v0 of [4, 8]) {
    evs.length = 0;
    p.reset(b.x - 2.5, b.z, -Math.PI / 2);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
    p.setForwardSpeed(v0);
    let tIn = -1, xIn = 0, tStop = -1, maxDecel = 0, lastV = v0, minD = 1e9;
    drive(p, 2.5, (_t, c) => { c.throttle = 0; c.steer = 0; }, (t) => {
      const s = p.state;
      const d = Math.hypot(s.position.x - b.x, s.position.z - b.z);
      minD = Math.min(minD, d);
      if (tIn < 0 && d < b.radius + 0.16) { tIn = t; xIn = s.position.x; }
      maxDecel = Math.max(maxDecel, (lastV - s.forwardSpeed) / TICK_DT / 9.81);
      lastV = s.forwardSpeed;
      if (tIn >= 0 && tStop < 0 && s.velocity.length() < 0.3) tStop = t;
    });
    out[`v${v0}`] = {
      penetration: r2(xIn ? p.state.position.x - xIn : 0), closestToCentre: r2(minD), stopTime: r2(tStop - tIn), maxDecelG: r2(maxDecel),
      events: evs.length, maxIntensity: r2(Math.max(0, ...evs.map((e) => e.intensity))), id: evs[0]?.id ?? '',
    };
  }
  off();
  return out;
}

/** Hard crashes that may roll the car: crooked jump, sideways slide into the raised flower bed, rock clip. */
function crashes(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  const out: Record<string, unknown> = {};
  const watch = (name: string, sec: number, f: (t: number, c: ControlInput) => void) => {
    let maxRoll = 0, maxPitch = 0, over = false, maxPen = 0;
    drive(p, sec, f, () => {
      maxRoll = Math.max(maxRoll, Math.abs(p.debug.rollDeg));
      maxPitch = Math.max(maxPitch, Math.abs(p.debug.pitchDeg));
      maxPen = Math.max(maxPen, p.debug.maxPenetration);
      if (p.upsideDown) over = true;
    });
    out[name] = { maxRollDeg: r2(maxRoll), maxPitchDeg: r2(maxPitch), rolledOver: over, endUpsideDown: p.upsideDown, maxPenMm: r2(maxPen * 1000) };
  };
  // 1. diagonal jump at 11 m/s with steering in the air
  p.reset(JUMP.x - 3.0, JUMP.z + 1.4, -Math.PI / 2 + 0.45);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
  p.setForwardSpeed(11);
  watch('crookedJump11', 2.0, (t, c) => { c.throttle = 0.5; c.steer = t > 0.25 ? 1 : 0; });
  // 2. pure sideways slide into the raised flower bed edge (6 cm step) at 4 / 7 m/s: lateral trip
  for (const vs of [4, 7]) {
    p.reset(-6.0, -7.7, -Math.PI / 2);
    drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
    body(p).vel.set(0, 0, -vs);
    watch(`sideTripBed${vs}`, 2.0, (_t, c) => { c.throttle = 0; c.steer = 0; });
  }
  // 3. clip rock-1 with the left wheels at 13 m/s
  const rock = OBSTACLE_BY_ID.get('rock-1')!;
  p.reset(rock.x - 4, rock.z - rock.radius + 0.02, -Math.PI / 2);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; c.handbrake = false; });
  p.setForwardSpeed(13);
  watch('rockClip13', 2.0, (_t, c) => { c.throttle = 0; c.steer = 0; });
  // 4. full-speed snap: full lock at 15 m/s on the lawn
  p.reset(-10.5, 0.2, -Math.PI / 2);
  drive(p, 0.3, (_t, c) => { c.throttle = 0; c.steer = 0; });
  p.setForwardSpeed(15);
  watch('snapLock15', 1.5, (_t, c) => { c.throttle = 1; c.steer = 1; });
  // 5. landing on the side: drop from 0.8 m rolled 70 degrees
  p.reset(4, -3, 0);
  const bd = body(p);
  bd.pos.y += 0.8;
  bd.quat.setFromAxisAngle(new THREE.Vector3(0, 0, 1), 1.2);
  watch('sideDrop', 2.5, (_t, c) => { c.throttle = 0; c.steer = 0; });
  return out;
}

/** Random driving all over the garden (ground coupling on): robustness. */
function stress(game: GameLike, seconds = 180, coupling = true): Record<string, unknown> {
  const p = prep(game, coupling);
  game.ground.reset();
  p.reset(-3.6, -2.9, Math.PI / 2);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  let next = 0, thr = 0, st = 0, hb = false;
  let maxV = 0, maxW = 0, maxPen = 0, outside = 0, flips = 0, wasFlip = false, resets = 0, air = 0, stuckT = 0, maxStepMs = 0;
  let impacts = 0;
  let penInfo: Record<string, unknown> = {};
  const off = bus.on('impact', () => impacts++);
  drive(p, seconds, (t, c) => {
    if (t >= next) {
      next = t + 0.4 + rnd() * 1.6;
      thr = rnd() < 0.15 ? -1 : rnd() < 0.3 ? 1 : rnd() * 1.4 - 0.2;
      st = rnd() < 0.3 ? (rnd() < 0.5 ? -1 : 1) : rnd() * 2 - 1;
      hb = rnd() < 0.08;
    }
    c.throttle = thr;
    c.steer = st;
    c.handbrake = hb;
  }, (t) => {
    const s = p.state;
    maxV = Math.max(maxV, s.velocity.length());
    maxW = Math.max(maxW, s.angularVelocity.length());
    if (p.debug.maxPenetration > maxPen) {
      maxPen = p.debug.maxPenetration;
      const cs = (p as unknown as { collisions: { contacts: Array<{ depth: number; target: number }>; count: number; targets: Array<{ kind: string }> } }).collisions;
      let bi = 0;
      for (let i = 0; i < cs.count; i++) if (cs.contacts[i].depth > cs.contacts[bi].depth) bi = i;
      penInfo = { t: r2(t), kind: cs.count ? cs.targets[cs.contacts[bi].target].kind : '?', pos: [r2(s.position.x), r2(s.position.y), r2(s.position.z)],
        ground: r3(game.ground.heightAt(s.position.x, s.position.z)), base: r3(game.ground.sampleField(game.ground.base, s.position.x, s.position.z)), upY: r2(1 - (p.upsideDown ? 1 : 0)), speed: r2(s.velocity.length()) };
    }
    maxStepMs = Math.max(maxStepMs, p.debug.stepMs);
    if (Math.abs(s.position.x) > 14 || Math.abs(s.position.z) > 10) outside++;
    if (s.airborne) air++;
    if (p.upsideDown && !wasFlip) flips++;
    wasFlip = p.upsideDown;
    if (p.upsideDown || (Math.abs(s.forwardSpeed) < 0.1 && Math.abs(thr) > 0.5)) stuckT += TICK_DT;
    else stuckT = 0;
    if (stuckT > 2.5) {
      // like a player pressing R
      _f.set(0, 0, -1).applyQuaternion(s.quaternion);
      p.reset(s.position.x, s.position.z, Math.atan2(-_f.x, -_f.z));
      resets++;
      stuckT = 0;
    }
    if (!Number.isFinite(s.position.x + s.position.y + s.position.z)) throw new Error('NaN');
  });
  off();
  return {
    seconds, maxSpeed: r2(maxV), maxAngVel: r2(maxW), maxPenetrationMm: r2(maxPen * 1000), penInfo, ticksOutsideFence: outside, flips, resets,
    airTicks: air, impacts, maxStepMs: r2(maxStepMs), finalPos: [r2(p.state.position.x), r2(p.state.position.z)],
  };
}

/** Suspension heave / pitch / roll response: drop the car 4 cm, push the nose down, roll it; measure frequency & damping. */
function springs(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  stripGround(game.ground, PACKED_DIRT);
  const bd = body(p);
  const measure = (name: string, kick: () => void, sig: () => number) => {
    p.reset(0, STRIP.z, -Math.PI / 2);
    drive(p, 1.0, (_t, c) => { c.throttle = 0; c.steer = 0; });
    const rest = sig();
    kick();
    const ys: number[] = [];
    drive(p, 1.5, (_t, c) => { c.throttle = 0; }, () => { ys.push(sig() - rest); });
    // extrema
    const ext: Array<[number, number]> = [];
    for (let i = 1; i < ys.length - 1; i++) {
      if ((ys[i] > ys[i - 1] && ys[i] >= ys[i + 1]) || (ys[i] < ys[i - 1] && ys[i] <= ys[i + 1])) {
        if (ext.length === 0 || Math.abs(ys[i] - ext[ext.length - 1][1]) > 1e-5) ext.push([i * TICK_DT, ys[i]]);
      }
    }
    const per = ext.length >= 3 ? 2 * (ext[2][0] - ext[1][0]) : ext.length >= 2 ? 2 * (ext[1][0] - ext[0][0]) : NaN;
    const ratio = ext.length >= 3 ? Math.abs(ext[2][1] / ext[1][1]) : NaN; // successive opposite peaks
    // damping ratio from the half-cycle decrement: ratio = exp(-pi*z/sqrt(1-z^2))
    const ln = Math.log(1 / ratio);
    const zeta = ln / Math.sqrt(Math.PI * Math.PI + ln * ln);
    return { [name]: { firstPeaks: ext.slice(0, 4).map(([t, v]) => [r3(t), r3(v)]), freqHz: r2(1 / per), halfCycleRatio: r2(ratio), dampingRatio: r2(zeta) } };
  };
  return {
    ...measure('heave', () => { bd.pos.y += 0.04; }, () => p.state.position.y * 1000),
    ...measure('pitch', () => { bd.angVel.set(0, 0, 0); _r.set(1, 0, 0).applyQuaternion(bd.quat); bd.angVel.copy(_r).multiplyScalar(-1.2); }, () => p.debug.pitchDeg),
    ...measure('roll', () => { _f.set(0, 0, -1).applyQuaternion(bd.quat); bd.angVel.copy(_f).multiplyScalar(1.5); }, () => p.debug.rollDeg),
  };
}

/** Surfaces: accel / max lateral on gravel, wet grass, mud; puddle drag. */
function surfaces(game: GameLike): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, s] of [['lawn', LAWN], ['gravel', GRAVEL], ['wetGrass', WET_GRASS], ['mud', MUD]] as Array<[string, Surface]>) {
    const a = accel(game, s, name);
    out[name] = { t0_40kmh: a.t0_40kmh, top: a.topSpeed, maxSlip: a.maxSlipRatio, mu: r2(game.physics.debug.wheels[0].mu) };
  }
  return out;
}

/** Performance: CPU time per step while driving. */
function perf(game: GameLike): Record<string, unknown> {
  const p = prep(game);
  game.ground.reset();
  p.reset(-3.6, -2.9, Math.PI / 2);
  let sum = 0, n = 0, max = 0;
  drive(p, 6, (t, c) => {
    c.throttle = 0.7;
    c.steer = Math.sin(t * 1.3);
  }, () => {
    sum += p.debug.stepMs;
    max = Math.max(max, p.debug.stepMs);
    n++;
  });
  return { avgStepMs: r3(sum / n), maxStepMs: r3(max) };
}

const TESTS: Record<string, (g: GameLike) => Record<string, unknown>> = {
  accel: (g) => accel(g), brake: (g) => brake(g), corner: (g) => corner(g), slope, jump: (g) => jump(g), impacts: (g) => impacts(g), impactsTop: (g) => impacts(g, 18),
  rollover, rut: (g) => rut(g), rutShallow: (g) => rut(g, 0.008, 0.032, 0.003, 0.03), surfaces, perf, donut, bush, crashes, springs, keyboard: (g) => keyboard(g), keyboardLawn: (g) => keyboard(g, LAWN, 'lawn'), keyboardGravel: (g) => keyboard(g, GRAVEL, 'gravel'),
  keyboardWetGrass: (g) => keyboard(g, WET_GRASS, 'wet grass'), keyboardDirt: (g) => keyboard(g, GARDEN_DIRT, 'garden dirt'), keyboardRaw: (g) => keyboard(g, PACKED_DIRT, 'packed dirt', true),
  keyboardLawnRaw: (g) => keyboard(g, LAWN, 'lawn', true), rutSteer, wornLine: (g) => wornLine(g), wornLineFast: (g) => wornLine(g, 30, 9), stress: (g) => stress(g), stressNoCoupling: (g) => stress(g, 180, false), powerOver: (g) => powerOver(g), powerOverGravel: (g) => powerOver(g, GRAVEL, 'gravel'), powerOverDirt: (g) => powerOver(g, GARDEN_DIRT, 'garden dirt'),
  cornerGravel: (g) => corner(g, GRAVEL, 'gravel'), brakeLawn: (g) => brake(g, LAWN, 'lawn'),
  driftHold: (g) => driftHold(g), driftHoldDirt: (g) => driftHold(g, GARDEN_DIRT, 'garden dirt'), driftHoldLawn: (g) => driftHold(g, LAWN, 'lawn'), driftHoldGravel: (g) => driftHold(g, GRAVEL, 'gravel'),
  driftKeys: (g) => driftHold(g, PACKED_DIRT, 'packed dirt', true), driftKeysDirt: (g) => driftHold(g, GARDEN_DIRT, 'garden dirt', true), driftKeysLawn: (g) => driftHold(g, LAWN, 'lawn', true),
  driftKeysGravel: (g) => driftHold(g, GRAVEL, 'gravel', true),
  handbrake: (g) => handbrakeTurn(g), handbrakeDirt: (g) => handbrakeTurn(g, GARDEN_DIRT, 'garden dirt'), handbrakeLawn: (g) => handbrakeTurn(g, LAWN, 'lawn'), handbrakeGravel: (g) => handbrakeTurn(g, GRAVEL, 'gravel'),
  jumpLift, coast, dirtRoost,
  launch: (g) => keyboardLaunch(g), launchPacked: (g) => keyboardLaunch(g, PACKED_DIRT, 'packed dirt'), launchLawn: (g) => keyboardLaunch(g, LAWN, 'lawn'),
  launchGravel: (g) => keyboardLaunch(g, GRAVEL, 'gravel'), launchWetGrass: (g) => keyboardLaunch(g, WET_GRASS, 'wet grass'),
};

export function runTests(game: GameLike, names: string[] = Object.keys(TESTS)): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const n of names) {
    const f = TESTS[n];
    if (!f) {
      out[n] = 'unknown test';
      continue;
    }
    const t0 = performance.now();
    try {
      // every scenario starts from the pristine garden (scenarios paint their own test patches into `height`)
      game.ground.reset();
      painted = 0;
      out[n] = f(game);
    } catch (e) {
      out[n] = { error: String(e), stack: (e as Error).stack };
    } finally {
      restoreObstacles();
    }
    (out[n] as Record<string, unknown>).ms = Math.round(performance.now() - t0);
  }
  game.physics.groundCoupling = true;
  return out;
}
