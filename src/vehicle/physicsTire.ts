// Combined-slip tyre model with transient (relaxation-length) behaviour and stiction at standstill.
//
// The tread deflection z = (zx, zy) (m) is integrated from the contact patch slip velocity:
//     dz/dt = v_slip - |v_roll| / L * z
// At speed this lags the classic slip quantities (zx/Lx -> slip ratio, zy/Ly -> tan(slip angle)) by the
// relaxation length, which keeps the stiff tyre/wheel-spin system stable at low speed. At standstill the
// deflection is a spring: a parked or braked car holds on a slope without creeping (plus a low-speed damper).
// Normalised slip s = (kappa / kappa_peak, tan(alpha) / tan(alpha_peak)) drives one force curve
// (friction ellipse): f(|s|) rises with slope 2 to the peak at |s| = 1. Past the peak the tread slides: the
// elastic deflection is held at the peak and the force falls gently with the sliding slip (knobby tyre: broad
// peak; slideRatio of peak at full slide).

export interface TireParams {
  radius: number;
  peakSlipRatio: number;
  tanPeakAngle: number;
  relaxLong: number;
  relaxLat: number;
  longGrip: number;
  latGrip: number;
  lowSpeedDamping: number;
}

export class TireState {
  /** tread deflection (m), longitudinal / lateral */
  zx = 0;
  zy = 0;
  // ---- inputs of update() (fields, not arguments: no boxed doubles in the 1200 Hz loop) ----
  /** contact patch ground velocity along the wheel's forward / right tangent axes (m/s) */
  vLong = 0.5;
  vLat = 0.5;
  /** wheel spin (rad/s, + forward) */
  omega = 0.5;
  /** normal force (N) */
  load = 0.5;
  /** peak friction coefficient incl. load sensitivity */
  mu = 0.5;
  /** force ratio at full slide */
  slide = 0.5;
  /** time step (s) */
  h = 0.5;
  /** outputs of the last evaluation */
  fx = 0;
  /** lateral force along the wheel's right axis (N) */
  fy = 0;
  slipRatio = 0;
  slipAngle = 0;
  /** normalised combined slip (1 = peak) */
  slip = 0;
  sliding = false;

  reset(): void {
    this.zx = this.zy = 0;
    this.fx = this.fy = 0;
    this.slipRatio = this.slipAngle = this.slip = 0;
    this.sliding = false;
  }

  /** Let the tread relax when the wheel is off the ground. */
  relax(h: number): void {
    const e = Math.exp(-h / 0.015);
    this.zx *= e;
    this.zy *= e;
    this.fx = this.fy = 0;
    this.sliding = false;
    this.slip = 0;
  }

  /**
   * Advance the deflection and compute forces from the input fields (vLong, vLat, omega, load, mu, slide, h).
   * Writes fx (forward) / fy (right) in N.
   */
  update(p: TireParams): void {
    const vLong = this.vLong, vLat = this.vLat, omega = this.omega, load = this.load, mu = this.mu;
    const slide = this.slide, h = this.h;
    const vsx = omega * p.radius - vLong; // + = wheelspin
    const vsy = vLat;
    const vRoll = Math.abs(vLong);
    // exact integration of dz/dt = v - (vRoll/L) z for constant inputs over h
    const ax = vRoll / p.relaxLong;
    const ay = vRoll / p.relaxLat;
    if (ax * h > 1e-7) {
      const e = Math.exp(-ax * h);
      this.zx = this.zx * e + (vsx * (1 - e)) / ax;
    } else this.zx += vsx * h;
    if (ay * h > 1e-7) {
      const e = Math.exp(-ay * h);
      this.zy = this.zy * e + (vsy * (1 - e)) / ay;
    } else this.zy += vsy * h;

    const zxPeak = p.relaxLong * p.peakSlipRatio;
    const zyPeak = p.relaxLat * p.tanPeakAngle;
    let sx = this.zx / zxPeak;
    let sy = this.zy / zyPeak;
    let s = Math.sqrt(sx * sx + sy * sy);
    let g: number; // force / (mu * load * s)
    this.sliding = s > 1;
    if (this.sliding) {
      // tread slides: elastic deflection stays at the peak, force direction along the deflection
      const inv = 1 / s;
      this.zx *= inv;
      this.zy *= inv;
      sx *= inv;
      sy *= inv;
      // fall-off with the steady-state sliding slip
      const vRef = vRoll > 0.4 ? vRoll : 0.4;
      const ssx = vsx / (vRef * p.peakSlipRatio);
      const ssy = vsy / (vRef * p.tanPeakAngle);
      const ss = Math.sqrt(ssx * ssx + ssy * ssy);
      const over = ss > 1 ? ss - 1 : 0;
      g = 1 - (1 - slide) * (1 - Math.exp(-over * 0.55));
      this.slip = ss > 1 ? ss : 1;
      s = 1;
    } else {
      g = 2 - s;
      this.slip = s;
    }
    const F = mu * load;
    let fx = F * p.longGrip * g * sx;
    let fy = -F * p.latGrip * g * sy;
    if (this.sliding) {
      // In a full slide friction opposes the actual sliding velocity of the tread (isotropic Coulomb), not the
      // slip-normalised deflection direction (which over-weights the longitudinal slip and would let a car with
      // spinning wheels pirouette without lateral resistance). Blend towards it as the slide develops.
      const vs = Math.sqrt(vsx * vsx + vsy * vsy);
      const ss = this.slip;
      if (vs > 1e-3 && ss > 1) {
        const w = ss >= 2.5 ? 1 : (ss - 1) / 1.5;
        const ux = vsx / vs, uy = vsy / vs;
        // friction ellipse radius in the sliding direction
        const ex = ux / p.longGrip, ey = uy / p.latGrip;
        const er = 1 / Math.sqrt(ex * ex + ey * ey);
        const k = F * g * er;
        fx += (k * ux - fx) * w;
        fy += (-k * uy - fy) * w;
      }
    }
    // low-speed damping of the tread spring (stiction without oscillation); fades out with speed
    if (!this.sliding && vRoll < 1.5) {
      const w = vRoll < 0.3 ? 1 : 1 - (vRoll - 0.3) / 1.2;
      const c = p.lowSpeedDamping * w * (load > 25 ? 1 : load / 25);
      fx += c * vsx;
      fy -= c * vsy;
      // never exceed the friction ellipse
      const ex = fx / (F * p.longGrip + 1e-9);
      const ey = fy / (F * p.latGrip + 1e-9);
      const e2 = ex * ex + ey * ey;
      if (e2 > 1) {
        const k = 1 / Math.sqrt(e2);
        fx *= k;
        fy *= k;
      }
    }
    this.fx = fx;
    this.fy = fy;
    if (this.sliding) {
      // report the kinematic slip while the tread slides (wheelspin, lock-up, power slides)
      const vRef = vRoll > 0.5 ? vRoll : 0.5;
      this.slipRatio = vsx / vRef;
      this.slipAngle = Math.atan2(vsy, vRef);
    } else {
      this.slipRatio = this.zx / p.relaxLong;
      this.slipAngle = Math.atan(this.zy / p.relaxLat);
    }
  }
}
