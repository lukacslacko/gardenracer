// Shared data contracts between modules. Changing anything here affects several owners — see ARCHITECTURE.md.
import type * as THREE from 'three';

/** Material kinds the ground can eject / receive. 'dust' and 'water' carry no volume. */
export type MaterialKind = 'dirt' | 'gravel' | 'grass' | 'dust' | 'water';

/** Ground properties at a point (bilinear-sampled from GroundSim fields + derived tyre parameters). */
export interface SurfaceSample {
  /** absolute surface height (m) */
  height: number;
  /** unit surface normal */
  nx: number;
  ny: number;
  nz: number;
  /** grass cover 0..1 (1 = healthy lawn, 0 = bare) */
  grass: number;
  /** how flattened the grass is 0..1 (recovers over time) */
  grassFlat: number;
  /** gravel layer thickness (m) */
  gravel: number;
  /** loose (uncompacted) soil on top (m) */
  loose: number;
  /** soil compaction 0..1 (packed driving line = high) */
  compaction: number;
  /** moisture 0..1 (mud) */
  wetness: number;
  /** water depth above the surface (m), 0 when dry */
  water: number;
  /** derived: peak tyre friction coefficient for this surface */
  mu: number;
  /** derived: rolling resistance coefficient (force = rr * load) */
  rollingResistance: number;
  /** derived: 0..1 how much the surface yields under load (affects sinkage / bumpiness feel) */
  softness: number;
}

export function makeSurfaceSample(): SurfaceSample {
  return {
    height: 0, nx: 0, ny: 1, nz: 0, grass: 0, grassFlat: 0, gravel: 0, loose: 0, compaction: 0,
    wetness: 0, water: 0, mu: 0.9, rollingResistance: 0.03, softness: 0,
  };
}

/**
 * One wheel's interaction with the ground during one physics (sub)step, sent by VehiclePhysics to
 * GroundSim.applyWheel(). The contact patch moved from (x0,z0) to (x1,z1) during dt.
 * Lateral axis: right = (-fwdZ, fwdX).
 */
export interface WheelGroundContact {
  wheel: number;
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** unit heading of the wheel projected on the ground plane */
  fwdX: number;
  fwdZ: number;
  /** tyre width / radius (m) */
  width: number;
  radius: number;
  /** normal load (N, >= 0) */
  load: number;
  /** longitudinal slip velocity: wheel surface speed minus ground speed along fwd (m/s, + = wheelspin) */
  slipLong: number;
  /** lateral slip velocity of the contact patch along right (m/s) */
  slipLat: number;
  /** ground speed of the contact patch (m/s, magnitude) */
  speed: number;
  /** wheel angular velocity (rad/s, + = rolling forward) */
  omega: number;
  dt: number;
}

/** Material thrown out by the ground model; Particles turns it into visuals and deposits volume back. */
export interface Ejecta {
  kind: MaterialKind;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** m^3 of material carried (0 for purely visual kinds). Particles must GroundSim.deposit() it on landing. */
  volume: number;
  /** representative particle radius (m) */
  size: number;
  /** suggested number of visual particles */
  count: number;
}

/** Half-open cell rectangle [i0, i1) x [j0, j1). */
export interface DirtyRect {
  i0: number;
  j0: number;
  i1: number;
  j1: number;
}

/**
 * Driver controls, RC-transmitter style.
 * throttle: -1..1; + = drive forward; - = brake while rolling forward, reverse when (nearly) stopped (ESC logic in physics).
 * steer: -1..1; + = steer RIGHT.
 */
export interface ControlInput {
  throttle: number;
  steer: number;
  handbrake: boolean;
}

export function makeControlInput(): ControlInput {
  return { throttle: 0, steer: 0, handbrake: false };
}

export interface WheelState {
  /** suspension compression (m): 0 = full droop, spec.suspension.travel = full bump */
  compression: number;
  /** wheel steer angle (rad), + = turned to the RIGHT (wheel pivot rotation.y = -steer) */
  steer: number;
  /** accumulated spin angle (rad), increases when rolling forward */
  spin: number;
  /** angular velocity (rad/s) */
  omega: number;
  contact: boolean;
  contactPoint: THREE.Vector3;
  contactNormal: THREE.Vector3;
  /** wheel centre in world space */
  center: THREE.Vector3;
  /** normal load (N) */
  load: number;
  slipRatio: number;
  slipAngle: number;
  /** magnitude of contact patch sliding velocity (m/s) */
  slipSpeed: number;
  surface: SurfaceSample;
}

/**
 * Vehicle state published by VehiclePhysics. Chassis frame: +X right, +Y up, -Z forward; origin = centre of mass.
 * Wheel order everywhere: 0 FL, 1 FR, 2 RL, 3 RR.
 */
export interface VehicleState {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  velocity: THREE.Vector3;
  angularVelocity: THREE.Vector3;
  /** signed speed along chassis forward (m/s) */
  forwardSpeed: number;
  wheels: WheelState[];
  /** motor speed (rpm) and load 0..1 (for audio) */
  motorRpm: number;
  motorLoad: number;
  /** effective throttle after ESC logic (-1..1) */
  throttle: number;
  braking: boolean;
  reversing: boolean;
  /** steering input actually applied (-1..1) */
  steer: number;
  airborne: boolean;
  /** simulation time (s) */
  time: number;
}

/** 'cone': a traffic cone of a custom garden (a light dynamic prop, never a fixed obstacle; see world/Cones.ts) */
export type ObstacleKind = 'tree' | 'bush' | 'lamp' | 'rock' | 'shed' | 'cone';

/** Collision / impact report (published on the event bus as 'impact'). */
export interface ImpactEvent {
  x: number;
  y: number;
  z: number;
  /** contact normal pointing towards the car */
  nx: number;
  ny: number;
  nz: number;
  /** impulse magnitude (N*s) */
  impulse: number;
  /** approach speed along the normal (m/s) */
  speed: number;
  target: ObstacleKind | 'fence' | 'ground' | 'chassis' | 'car';
  targetId?: string;
  /** which car hit (0 or absent = the player's car, 1.. = opponents; see game/Opponents.ts) */
  car?: number;
}

// ---- Tracks / timing -------------------------------------------------------------------------

/** A gate endpoint, optionally snapped to an obstacle ('anchor' = obstacle id, or 'fence'). */
export interface GateEndpoint {
  x: number;
  z: number;
  anchor?: string;
}

/**
 * A gate is the line segment a-b that must be crossed.
 * dir: required crossing direction. +1 = car must cross from the side where cross2(a,b,p) < 0 to > 0,
 * -1 = the opposite, 0 = either way.
 */
export interface Gate {
  a: GateEndpoint;
  b: GateEndpoint;
  dir: -1 | 0 | 1;
}

/** Ordered gates; gate 0 is start/finish. */
export interface TrackDef {
  id: string;
  name: string;
  gates: Gate[];
}

export interface LapState {
  trackName: string;
  /** timing has begun (car crossed the start gate) */
  running: boolean;
  /** completed laps */
  lap: number;
  /** current lap time (s) */
  lapTime: number;
  lastLap: number | null;
  bestLap: number | null;
  /** index of the next gate to pass */
  nextGate: number;
  gateCount: number;
  /** split times of the current lap (s since lap start, one per passed gate) */
  splits: number[];
  /** best-lap splits for delta display */
  bestSplits: number[];
}

export type LapEventType = 'start' | 'gate' | 'lap' | 'missed' | 'wrongWay' | 'reset';

export interface LapEvent {
  type: LapEventType;
  gate: number;
  /** time within current lap */
  time: number;
  lapTime?: number;
  /** delta vs best (s), negative = faster */
  delta?: number;
  best?: boolean;
}
