// Geometry + tuning of the RC car: a 1:8-scale 4WD electric off-road "truggy" (original design).
// Chassis frame: +X right, +Y up, -Z forward, origin = centre of mass (COM).
// Owner of the physical tuning values: vehicle-physics. CarModel only READS this (geometry fields:
// wheels[].mount, wheelRadius, wheelWidth, wheelbase, track, suspension.restLength/travel, body, hull).

export type WheelName = 'FL' | 'FR' | 'RL' | 'RR';

export interface WheelSpec {
  name: WheelName;
  /** suspension ray origin (top mount) in chassis frame; wheel centre = mount - up * (restLength - compression) */
  mount: [number, number, number];
  front: boolean;
  left: boolean;
}

/** Extra collision sphere on the chassis (chassis frame). */
export interface CollisionSphere {
  name: string;
  center: [number, number, number];
  radius: number;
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
  /**
   * Scale of the spinning wheels' gyroscopic reaction on the chassis (1 = fully physical). Slightly below 1 because
   * the hard tyre model lacks the soil digging that, on real dirt, stops a full-lock full-throttle donut from
   * turning into a gyro-amplified pirouette. Airborne attitude still feels the (scaled) gyro stabilisation.
   */
  wheelGyroScale: number;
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
    /** damping (N s/m) in bump (compression) / rebound (extension), low-speed slope */
    damperBump: number;
    damperRebound: number;
    /** anti-roll bar stiffness (N/m of compression difference) */
    antiRollFront: number;
    antiRollRear: number;
    /** quadratic (orifice) damping term (N s^2/m^2): progressive at high shaft speed, e.g. landings */
    damperQuadBump: number;
    damperQuadRebound: number;
    /** progressive bump stop: engages this far (m) before full travel */
    bumpStopLength: number;
    /** bump stop initial rate (N/m); grows progressively with depth */
    bumpStopRate: number;
    /** unsprung mass per corner (kg): wheel, hub, half the arms/shaft. Gives the wheel its own vertical dynamics. */
    unsprungMass: number;
    /** height (m) above the contact patch where tyre in-plane forces act on the chassis (roll / pitch centre) */
    rollCenterFront: number;
    rollCenterRear: number;
  };
  steering: {
    /** max wheel angle (rad) */
    maxAngle: number;
    /** servo speed (rad/s) */
    servoRate: number;
    /** reduce max angle with speed: angle *= 1 / (1 + speedSensitivity * speed) */
    speedSensitivity: number;
    /** 0 = parallel steer, 1 = full Ackermann (inner wheel turns more) */
    ackermann: number;
  };
  drivetrain: {
    /** brushless motor free speed at full throttle (rpm) */
    maxMotorRpm: number;
    /** motor stall torque (N m at the motor, ESC current-limited) */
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
    /** motor rotor inertia (kg m^2), reflected through the gearing to the wheels */
    motorInertia: number;
    /** ESC / motor current response time constant (s) */
    throttleResponse: number;
    /** ESC drag brake at neutral throttle (fraction of brakeTorque) */
    dragBrake: number;
    /** holding torque per wheel at standstill with neutral throttle (N m) — keeps a parked car put on slopes */
    holdTorque: number;
    /** overrun (lift-off) motor braking as a fraction of stall torque */
    coastTorque: number;
    /** handbrake torque on each rear wheel (N m) */
    handbrakeTorque: number;
    /** share of brake torque on the front axle 0..1 */
    brakeFrontShare: number;
    /** viscous (silicone-oil) diff coupling (N m s/rad of speed difference) */
    diffFront: number;
    diffCenter: number;
    diffRear: number;
  };
  tire: {
    /** friction multiplier on top of the surface mu */
    grip: number;
    /** slip ratio at peak longitudinal force */
    peakSlipRatio: number;
    /** slip angle at peak lateral force (rad) */
    peakSlipAngle: number;
    /** lateral relaxation length (m) */
    relaxation: number;
    /** longitudinal relaxation length (m) */
    relaxationLong: number;
    /** force at full slide / peak force (knobby off-road tyre: broad peak, gentle fall-off) */
    slideRatio: number;
    /** directional friction multipliers (friction ellipse) */
    longGrip: number;
    latGrip: number;
    /** friction drop per unit of (load / static load - 1) */
    loadSensitivity: number;
    /** radial (vertical) tyre stiffness (N/m) of the centre footprint row; grows as more of the tread touches */
    radialStiffness: number;
    /** deflection (m) at which a footprint sample's stiffness has doubled (progressive foam insert) */
    radialProgressive: number;
    /** tread crown (m): the shoulder sits this much higher than the centre line (rounded tyre profile) */
    crown: number;
    /** radial damping (N s/m) */
    radialDamping: number;
    /** contact damping at (near) standstill (N s/m per wheel) — stiction without oscillation */
    lowSpeedDamping: number;
    /** effective contact patch radius for the bore (spin-slip) torque (m) */
    boreRadius: number;
    /**
     * Slip-sinkage lateral grip (fraction of load): a spinning tyre digs itself in on deformable ground and its
     * knobs / the trench walls keep resisting sideways sliding even when wheelspin uses up the friction ellipse.
     * Scaled by how diggable the surface is (lawn, loose soil, mud high; packed dirt low; gravel rolls away).
     */
    trenchGrip: number;
  };
  /** aero drag coefficient (F = drag * v^2) */
  drag: number;
  /** angular air drag (N m s/rad) */
  angularDrag: number;
  /** puddle wading drag per wheel (N per metre of water depth per (m/s)^2) */
  waterDrag: number;
  /** visual/collision body envelope (chassis frame) */
  body: {
    length: number;
    width: number;
    height: number;
    /** lowest point of the chassis plate relative to COM (negative) */
    bottomY: number;
  };
  /**
   * collision hull: box half extents + centre offset in chassis frame. Covers the flat chassis plate and the
   * body sides; the kicked-up nose and the rear are covered by the bumper spheres (approach / departure angles).
   */
  hull: { half: [number, number, number]; center: [number, number, number] };
  /** extra collision spheres (cab/roof, wing tips, bumpers) */
  spheres: CollisionSphere[];
  collision: {
    /** coefficient of restitution vs rigid obstacles / fence / ground */
    restitution: number;
    restitutionGround: number;
    /** sliding friction of the chassis/body vs obstacles and vs the ground */
    friction: number;
    frictionGround: number;
  };
}

const WB = 0.36;
const TR = 0.36;
const MOUNT_Y = 0.045;

export const DEFAULT_SPEC: VehicleSpec = {
  mass: 4.2,
  inertia: [0.075, 0.11, 0.048],
  wheelRadius: 0.072,
  wheelWidth: 0.068,
  wheelInertia: 0.00035,
  wheelGyroScale: 0.7,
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
    spring: 470,
    preload: 1.0,
    damperBump: 14,
    damperRebound: 24,
    antiRollFront: 40,
    antiRollRear: 22,
    damperQuadBump: 6,
    damperQuadRebound: 7,
    bumpStopLength: 0.012,
    bumpStopRate: 3500,
    unsprungMass: 0.16,
    rollCenterFront: 0.012,
    rollCenterRear: 0.022,
  },
  steering: { maxAngle: 0.52, servoRate: 6.5, speedSensitivity: 0.09, ackermann: 0.7 },
  drivetrain: {
    maxMotorRpm: 36000,
    stallTorque: 0.32,
    gearRatio: 14,
    frontBias: 0.47,
    brakeTorque: 0.7,
    reverseScale: 0.5,
    efficiency: 0.9,
    motorInertia: 4e-6,
    throttleResponse: 0.035,
    dragBrake: 0.1,
    holdTorque: 0.5,
    coastTorque: 0.03,
    handbrakeTorque: 2.5,
    brakeFrontShare: 0.55,
    diffFront: 0.012,
    diffCenter: 0.03,
    diffRear: 0.02,
  },
  tire: {
    grip: 1.18,
    peakSlipRatio: 0.12,
    peakSlipAngle: 0.16,
    relaxation: 0.05,
    relaxationLong: 0.04,
    slideRatio: 0.8,
    longGrip: 1.05,
    latGrip: 1.0,
    loadSensitivity: 0.15,
    radialStiffness: 5500,
    radialProgressive: 0.01,
    crown: 0.004,
    radialDamping: 18,
    lowSpeedDamping: 45,
    boreRadius: 0.03,
    trenchGrip: 0.5,
  },
  drag: 0.012,
  angularDrag: 0.002,
  waterDrag: 4,
  body: { length: 0.58, width: 0.42, height: 0.17, bottomY: -0.04 },
  hull: { half: [0.12, 0.05, 0.215], center: [0, 0.01, 0.01] },
  spheres: [
    { name: 'cab', center: [0, 0.075, 0.0], radius: 0.06 },
    { name: 'wingL', center: [-0.1, 0.12, 0.25], radius: 0.03 },
    { name: 'wingR', center: [0.1, 0.12, 0.25], radius: 0.03 },
    { name: 'bumperF', center: [0, 0.004, -0.255], radius: 0.034 },
    { name: 'bumperR', center: [0, 0.012, 0.268], radius: 0.03 },
  ],
  collision: { restitution: 0.3, restitutionGround: 0.12, friction: 0.35, frictionGround: 0.55 },
};
