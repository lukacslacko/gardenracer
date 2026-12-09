// RC drivetrain: ESC (forward / brake / reverse logic, drag brake, hold), brushless motor with a linear
// torque-speed curve, centre diff with front/rear bias and viscous (silicone-oil) coupling, front/rear diffs,
// per-wheel brake capacities. Torques are computed per substep from the current wheel speeds.
import { clamp } from '../core/math';
import type { VehicleSpec } from './VehicleSpec';

export type EscMode = 'neutral' | 'forward' | 'brake' | 'reverse';

const RPM_TO_RADS = (2 * Math.PI) / 60;

export class Drivetrain {
  mode: EscMode = 'neutral';
  /** commanded motor voltage fraction after ESC logic (-1..1, reverse already scaled) */
  driveCmd = 0;
  /** filtered drive (motor current response) */
  drive = 0;
  /** brake command 0..1 (ESC brake) */
  brakeCmd = 0;
  handbrake = false;
  /** neutral + stopped: hold the car */
  hold = false;
  private stoppedT = 0;

  /** outputs (per substep) */
  readonly wheelTorque = new Float64Array(4);
  readonly brakeCapacity = new Float64Array(4);
  motorOmega = 0;
  motorTorque = 0;

  constructor(private readonly spec: VehicleSpec) {}

  reset(): void {
    this.mode = 'neutral';
    this.driveCmd = this.drive = this.brakeCmd = 0;
    this.handbrake = false;
    this.hold = false;
    this.stoppedT = 0;
    this.motorOmega = this.motorTorque = 0;
    this.wheelTorque.fill(0);
    this.brakeCapacity.fill(0);
  }

  /**
   * ESC logic, once per tick. throttle -1..1; forwardSpeed (m/s, signed); wheelSpeed: mean wheel surface speed
   * (m/s, signed). RC behaviour: throttle < 0 brakes while rolling forward, reverses once stopped.
   */
  updateEsc(dt: number, throttle: number, handbrake: boolean, forwardSpeed: number, wheelSpeed: number): void {
    const dead = 0.04;
    const dtr = this.spec.drivetrain;
    let drive = 0;
    let brake = 0;
    const moving = Math.max(Math.abs(forwardSpeed), Math.abs(wheelSpeed));
    if (throttle > dead) {
      if (this.mode === 'reverse' && forwardSpeed < -0.8) {
        // forward stick while reversing fast: brake first (symmetric ESC)
        brake = throttle;
      } else {
        this.mode = 'forward';
        drive = throttle;
      }
      this.stoppedT = 0;
    } else if (throttle < -dead) {
      if (this.mode === 'reverse') {
        drive = throttle * dtr.reverseScale;
      } else if (forwardSpeed > 0.3 || wheelSpeed > 0.5) {
        this.mode = 'brake';
        brake = -throttle;
        this.stoppedT = 0;
      } else {
        // stopped (or rolling backwards): keep braking for a moment (a stop with the brake held stays a stop),
        // then reverse engages
        this.stoppedT += dt;
        brake = -throttle;
        this.mode = 'brake';
        if (this.stoppedT > dtr.reverseDelay) {
          this.mode = 'reverse';
          brake = 0;
          drive = throttle * dtr.reverseScale;
        }
      }
    } else {
      this.stoppedT = 0;
      if (this.mode !== 'reverse' || moving < 0.2) this.mode = 'neutral';
      brake = 0;
    }
    this.driveCmd = drive;
    this.brakeCmd = brake;
    this.handbrake = handbrake;
    this.hold = Math.abs(throttle) <= dead && moving < 0.25;
    // motor current response
    const k = 1 - Math.exp(-dt / Math.max(1e-3, dtr.throttleResponse));
    this.drive += (drive - this.drive) * k;
    if (Math.abs(this.drive) < 1e-4 && drive === 0) this.drive = 0;
  }

  /**
   * Per substep: wheel drive torques (N m, + forward) and brake capacities from the wheel speeds (rad/s).
   * airborne: no wheel touches the ground. Then neutral throttle lets the wheels freewheel (no drag brake / hold):
   * their braked angular momentum would otherwise pitch the chassis nose-down hard whenever the driver lifts off
   * at take-off. An explicit brake (and throttle) still tilts the car in the air.
   * Handbrake (rally style): the centre diff is decoupled — the rear axle is locked by the handbrake, the motor
   * drives the front axle only and the front wheels get no drag brake / hold, so they keep rolling (and pulling
   * with throttle) and steer the car round while the rear slides.
   */
  computeTorques(omega: ArrayLike<number>, airborne = false): void {
    const sp = this.spec;
    const d = sp.drivetrain;
    const hb = this.handbrake;
    const f = hb ? 1 : d.frontBias;
    const wF = 0.5 * (omega[0] + omega[1]);
    const wR = 0.5 * (omega[2] + omega[3]);
    const wC = f * wF + (1 - f) * wR;
    const wm = wC * d.gearRatio;
    this.motorOmega = wm;
    const Ts = d.stallTorque;
    const omegaFree = d.maxMotorRpm * RPM_TO_RADS;
    const u = this.drive;
    let Tm = 0;
    // overrun braking only while the ESC is still driving (partial throttle); at neutral the decaying motor
    // current must not brake the wheels (that is the drag brake's job, and in the air it would pitch the car)
    // ESC current limit (driver's car setup "acceleration"): caps the torque at low speed only, so the launch gets
    // gentler while the top speed (where the motor curve is below the cap anyway) stays where it was set
    const cap = Ts * (d.torqueLimit ?? 1);
    if (u > 1e-4) {
      Tm = Ts * (u - wm / omegaFree);
      Tm = clamp(Tm, this.driveCmd > 0 ? -d.coastTorque * Ts : 0, Math.min(Ts * u, cap));
    } else if (u < -1e-4) {
      Tm = Ts * (u - wm / omegaFree);
      Tm = clamp(Tm, Math.max(Ts * u, -cap), this.driveCmd < 0 ? d.coastTorque * Ts : 0);
    }
    this.motorTorque = Tm;
    const Tc = Tm * d.gearRatio * d.efficiency;
    const vc = hb ? 0 : d.diffCenter * (wF - wR);
    const TF = f * Tc - vc;
    const TR = (1 - f) * Tc + vc;
    const vf = d.diffFront * (omega[0] - omega[1]);
    const vr = d.diffRear * (omega[2] - omega[3]);
    const T = this.wheelTorque;
    T[0] = 0.5 * TF - vf;
    T[1] = 0.5 * TF + vf;
    T[2] = 0.5 * TR - vr;
    T[3] = 0.5 * TR + vr;

    const B = this.brakeCapacity;
    const bf = 2 * d.brakeFrontShare;
    const br = 2 * (1 - d.brakeFrontShare);
    const b = this.brakeCmd;
    // ESC drag brake at neutral throttle (not in the air: freewheel)
    const drag = !airborne && (this.mode === 'neutral' || (this.driveCmd === 0 && b === 0)) ? d.dragBrake : 0;
    const bR = Math.max(b, drag) * d.brakeTorque;
    const hold = this.hold && !airborne ? d.holdTorque : 0;
    // handbrake: the front axle (decoupled) only sees the explicit ESC brake
    const bF = hb ? b * d.brakeTorque : bR;
    const holdF = hb ? 0 : hold;
    B[0] = bF * bf + holdF;
    B[1] = bF * bf + holdF;
    B[2] = bR * br + hold + (hb ? d.handbrakeTorque : 0);
    B[3] = bR * br + hold + (hb ? d.handbrakeTorque : 0);
  }

  /** Motor speed in rpm (for audio). */
  get motorRpm(): number {
    return Math.abs(this.motorOmega) / RPM_TO_RADS;
  }

  /** 0..1 motor load (for audio). */
  get motorLoad(): number {
    return clamp(Math.abs(this.motorTorque) / this.spec.drivetrain.stallTorque, 0, 1);
  }
}
