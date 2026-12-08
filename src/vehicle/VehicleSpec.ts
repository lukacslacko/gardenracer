// Geometry + tuning of the RC car: a 1:8-scale 4WD electric off-road "truggy" (original design).
// Chassis frame: +X right, +Y up, -Z forward, origin = centre of mass (COM).
// Owner of the physical tuning values: vehicle-physics. CarModel only READS this (geometry fields).

export type WheelName = 'FL' | 'FR' | 'RL' | 'RR';

export interface WheelSpec {
  name: WheelName;
  /** suspension ray origin (top mount) in chassis frame; wheel centre = mount - up * (restLength - compression) */
  mount: [number, number, number];
  front: boolean;
  left: boolean;
}

export interface VehicleSpec {
  /** sprung + unsprung total mass (kg) */
  mass: number;
  /** principal moments of inertia about chassis x, y, z (kg m^2) */
  inertia: [number, number, number];
  wheelRadius: number;
  wheelWidth: number;
  /** per-wheel rotational inertia (kg m^2) */
  wheelInertia: number;
  wheelbase: number;
  /** wheel centre-to-centre track width */
  track: number;
  wheels: WheelSpec[];
  suspension: {
    /** mount -> wheel centre distance at full droop (m) */
    restLength: number;
    /** maximum compression (m) */
    travel: number;
    /** spring rate at the wheel (N/m) */
    spring: number;
    /** spring preload force at full droop (N) */
    preload: number;
    damperBump: number;
    damperRebound: number;
    /** anti-roll bar stiffness (N/m of compression difference) */
    antiRollFront: number;
    antiRollRear: number;
  };
  steering: {
    /** max wheel angle (rad) */
    maxAngle: number;
    /** servo speed (rad/s) */
    servoRate: number;
    /** reduce max angle with speed: angle *= 1 / (1 + speedSensitivity * speed) */
    speedSensitivity: number;
  };
  drivetrain: {
    /** brushless motor free speed at full throttle (rpm) */
    maxMotorRpm: number;
    /** motor stall torque (N m at the motor) */
    stallTorque: number;
    /** motor rpm / wheel rpm */
    gearRatio: number;
    /** share of drive torque to the front axle 0..1 */
    frontBias: number;
    /** max brake torque per wheel (N m) */
    brakeTorque: number;
    /** reverse power fraction */
    reverseScale: number;
    /** drivetrain efficiency */
    efficiency: number;
  };
  tire: {
    /** friction multiplier on top of the surface mu */
    grip: number;
    /** slip ratio at peak longitudinal force */
    peakSlipRatio: number;
    /** slip angle at peak lateral force (rad) */
    peakSlipAngle: number;
    /** relaxation length (m) */
    relaxation: number;
  };
  /** aero drag coefficient (F = drag * v^2) */
  drag: number;
  /** visual/collision body envelope (chassis frame) */
  body: {
    length: number;
    width: number;
    height: number;
    /** lowest point of the chassis plate relative to COM (negative) */
    bottomY: number;
  };
  /** collision hull: box half extents + centre offset in chassis frame */
  hull: { half: [number, number, number]; center: [number, number, number] };
}

const WB = 0.36;
const TR = 0.36;
const MOUNT_Y = 0.045;

export const DEFAULT_SPEC: VehicleSpec = {
  mass: 4.2,
  inertia: [0.06, 0.09, 0.04],
  wheelRadius: 0.072,
  wheelWidth: 0.068,
  wheelInertia: 0.00035,
  wheelbase: WB,
  track: TR,
  wheels: [
    { name: 'FL', mount: [-TR / 2, MOUNT_Y, -WB / 2], front: true, left: true },
    { name: 'FR', mount: [TR / 2, MOUNT_Y, -WB / 2], front: true, left: false },
    { name: 'RL', mount: [-TR / 2, MOUNT_Y, WB / 2], front: false, left: true },
    { name: 'RR', mount: [TR / 2, MOUNT_Y, WB / 2], front: false, left: false },
  ],
  suspension: {
    restLength: 0.085,
    travel: 0.065,
    spring: 420,
    preload: 2.0,
    damperBump: 16,
    damperRebound: 21,
    antiRollFront: 120,
    antiRollRear: 80,
  },
  steering: { maxAngle: 0.52, servoRate: 6.5, speedSensitivity: 0.06 },
  drivetrain: {
    maxMotorRpm: 36000,
    stallTorque: 0.35,
    gearRatio: 14,
    frontBias: 0.45,
    brakeTorque: 1.2,
    reverseScale: 0.5,
    efficiency: 0.9,
  },
  tire: { grip: 1.0, peakSlipRatio: 0.12, peakSlipAngle: 0.16, relaxation: 0.05 },
  drag: 0.012,
  body: { length: 0.58, width: 0.42, height: 0.17, bottomY: -0.04 },
  hull: { half: [0.13, 0.05, 0.27], center: [0, 0.005, 0] },
};
