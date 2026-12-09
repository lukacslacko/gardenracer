// Car lighting helpers: the beam-pattern "cookie" of the single headlight SpotLight and the additive ground glow
// of the tail / brake / reverse LEDs. Owner: car-model.
//
// Why one cookie-shaped spot: a lamp ~9 cm above the ground lights the ground and the grass in front of it with
// E = I / r^2 (vertical blades) and E = I h / r^3 (flat ground). A plain cone either burns the first metre of lawn
// out or never reaches the fence. A real headlamp solves this with its reflector: little light goes steeply down,
// most goes out near the horizon. The cookie (SpotLight.map, projected through the spot's shadow camera) does the
// same with two zones: a broad hot spot at the horizon whose intensity below it falls off with the ground distance
// the ray would reach (fence, trunks, bushes far ahead), and a wide dim flood for the pool right in front of the
// nose. The flood is capped so that grass blades (vertical, E = I / r^2) close to the lamp never get more than
// `floodEv` lux, which still leaves the flat ground a pool of E = I h / r^3 ~ floodEv h / r. One light instead of two
// spots + a point light.
import * as THREE from 'three';

export const HEADLIGHT = {
  /** peak intensity of the hot spot (candela) */
  cd: 22,
  /**
   * The SpotLight's own intensity (candela). The cookie carries the pattern scaled by cd / cdBase (half-float, so
   * values above 1 are fine): materials built from three's light chunks see the full pattern, while shaders that
   * evaluate spot lights by hand without the cookie (the grass blades, the particles) see a plain cone of this
   * modest intensity instead of the hot spot. 1.5 cd puts the same ~8 lux as the cookie's flood (floodEv) on blades
   * ~0.45 m ahead; more burnt the lawn right in front of the nose to a lime-yellow wedge.
   */
  cdBase: 1.5,
  /** light distance cutoff (m) */
  distance: 16,
  /** cone half angle (rad); the cookie shapes the pattern inside it (cookie square = +-angle) */
  angle: 0.7,
  penumbra: 0.25,
  /** physical inverse-square falloff */
  decay: 2,
  /** height of the lamps above flat ground with the car at rest (m) */
  mountH: 0.085,
  /** rays that reach the ground beyond this distance get the full hot spot (m) */
  rFull: 3.4,
  /** below the horizon the hot spot goes as (ground distance / rFull)^nearExp */
  nearExp: 2.3,
  /** flood (near pool): max level relative to `cd`, lateral Gaussian width (rad), and the cap on the irradiance it
   *  puts on a vertical surface at the ground distance its ray reaches (lux) */
  flood: 0.13,
  floodSpread: 0.62,
  floodEv: 8,
  /** horizontal spread: Gaussian width (rad) of the hot spot, and the level of the wide skirt */
  spread: 0.34,
  skirt: 0.22,
  skirtSpread: 0.62,
  /** vertical spread above the horizon (rad, Gaussian width) */
  spreadUp: 0.3,
  /** LED lens emissive level (bloom) */
  lens: 14,
  /**
   * Near-field limit (lux): the most the beam may put on a solid surface in front of the lamps. 22 cd at 0.2 m would
   * be ~550 lux on a rock / the shed / the fence (the lamp-lit lawn gets ~3-10 lux and nothing meters the frame: the
   * face burnt out to white), so CarModel scales the light down while a solid is closer than ~3.3 m
   * (HeadlightNearField), the way a camera's auto exposure would. 2 lux keeps the pale shed paint from blowing out.
   */
  nearEv: 2,
};

/** Relative hot-spot level of the beam at azimuth `a` (rad) off the axis, at the horizon (cookie x spot cone). */
export function beamGain(a: number): number {
  const H = HEADLIGHT;
  const g = (1 - H.skirt) * Math.exp(-((a / H.spread) ** 2)) + H.skirt * Math.exp(-((a / H.skirtSpread) ** 2));
  const c0 = Math.cos(H.angle), c1 = Math.cos(H.angle * (1 - H.penumbra));
  const t = Math.min(Math.max((Math.cos(a) - c0) / (c1 - c0), 0), 1);
  return g * t * t * (3 - 2 * t);
}

/** a solid the beam can hit: vertical cylinder (r > 0) or wall segment, with its vertical extent */
interface NearCyl { x: number; z: number; r: number; y0: number; y1: number }
interface NearSeg { ax: number; az: number; bx: number; bz: number; nx: number; nz: number; len: number; y0: number; y1: number }

/** solids further from the lamps than this (m) are left alone (22 cd at 3.5 m is ~1.8 lux < nearEv) */
const NEAR_RANGE = 3.5;
/** closest distance the estimate uses (m): touching or inside a bush counts as this */
const NEAR_MIN = 0.05;
/** azimuths of the ray fan used against walls (rad) */
const NEAR_FAN = [-0.6, -0.45, -0.3, -0.15, 0, 0.15, 0.3, 0.45, 0.6];
const NEAR_FAN_GAIN = NEAR_FAN.map(beamGain);
const NEAR_FAN_COS = NEAR_FAN.map(Math.cos);
const NEAR_FAN_SIN = NEAR_FAN.map(Math.sin);

/**
 * Point-blank limiter for the headlight: estimates the brightest irradiance the beam puts on the garden's solids
 * (trunks, lamp posts, rocks, bushes, the shed and the fence, all analytic shapes from the layout) and returns the
 * factor that keeps it at or below HEADLIGHT.nearEv. Cylinders are evaluated exactly (the point of the obstacle
 * nearest the beam axis and its nearest point), walls with a fan of rays (with the incidence cosine). Allocation
 * free; ~30 shapes, so it costs microseconds.
 */
export class HeadlightNearField {
  private readonly cyls: NearCyl[] = [];
  private readonly segs: NearSeg[] = [];
  /** last estimate: peak irradiance at full beam (lux) and distance of the nearest solid in the beam (m) */
  peakLux = 0;
  nearest = Infinity;

  constructor(
    obstacles: ReadonlyArray<{ x: number; z: number; shape: 'cylinder' | 'box'; radius: number; halfX?: number; halfZ?: number; rotY?: number; height: number }>,
    fence: ReadonlyArray<{ ax: number; az: number; bx: number; bz: number; height: number; thickness: number }>,
    groundAt: (x: number, z: number) => number,
  ) {
    const seg = (ax: number, az: number, bx: number, bz: number, y0: number, y1: number) => {
      const len = Math.hypot(bx - ax, bz - az);
      if (!(len > 1e-6)) return;
      this.segs.push({ ax, az, bx, bz, nx: -(bz - az) / len, nz: (bx - ax) / len, len, y0, y1 });
    };
    for (const o of obstacles) {
      const y0 = groundAt(o.x, o.z) - 0.3;
      const y1 = y0 + 0.3 + o.height;
      if (o.shape === 'box') {
        const hx = o.halfX ?? o.radius, hz = o.halfZ ?? o.radius;
        const c = Math.cos(o.rotY ?? 0), s = Math.sin(o.rotY ?? 0);
        const px: number[] = [], pz: number[] = [];
        for (const [u, v] of [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]]) {
          // three's rotation.y convention: x' = x cos + z sin, z' = -x sin + z cos
          px.push(o.x + u * c + v * s);
          pz.push(o.z - u * s + v * c);
        }
        for (let k = 0; k < 4; k++) seg(px[k], pz[k], px[(k + 1) % 4], pz[(k + 1) % 4], y0, y1);
      } else {
        this.cyls.push({ x: o.x, z: o.z, r: o.radius, y0, y1 });
      }
    }
    for (const f of fence) {
      // the inner face of the boards (towards the garden centre)
      const len = Math.hypot(f.bx - f.ax, f.bz - f.az);
      let nx = -(f.bz - f.az) / len, nz = (f.bx - f.ax) / len;
      if (nx * -f.ax + nz * -f.az < 0) {
        nx = -nx;
        nz = -nz;
      }
      const o = f.thickness * 0.5;
      const y0 = Math.min(groundAt(f.ax, f.az), groundAt(f.bx, f.bz)) - 0.3;
      seg(f.ax + nx * o, f.az + nz * o, f.bx + nx * o, f.bz + nz * o, y0, y0 + 0.3 + f.height + 0.3);
    }
  }

  /**
   * Intensity factor (0..1] for a lamp at (lx, ly, lz) whose beam axis is the unit vector (ax, ay, az): 1 when
   * nothing solid is near, HEADLIGHT.nearEv / peak irradiance otherwise.
   */
  evaluate(lx: number, ly: number, lz: number, ax: number, ay: number, az: number): number {
    this.peakLux = 0;
    this.nearest = Infinity;
    const hl = Math.hypot(ax, az);
    // a beam pointing steeply up or down (car on its nose / tail, mid-flip) does not light the obstacles' faces
    if (!(hl > 0.35) || !Number.isFinite(lx + ly + lz)) return 1;
    const fx = ax / hl, fz = az / hl;
    // right = (-fz, fx)
    const rx = -fz, rz = fx;
    const slope = ay / hl;
    let peak = 0;
    let nearest = Infinity;
    for (const c of this.cyls) {
      const dx = c.x - lx, dz = c.z - lz;
      const along = dx * fx + dz * fz;
      if (along < -c.r) continue;
      const D = Math.hypot(dx, dz);
      const gap = D - c.r;
      if (gap > NEAR_RANGE) continue;
      const y = ly + slope * Math.max(gap, 0);
      if (y < c.y0 || y > c.y1) continue;
      if (gap <= NEAR_MIN) {
        // touching it, or inside a bush: leaves / bark all around the lenses
        peak = Math.max(peak, 1 / (NEAR_MIN * NEAR_MIN));
        nearest = Math.min(nearest, Math.max(gap, 0));
        continue;
      }
      const ac = Math.abs(Math.atan2(dx * rx + dz * rz, along));
      const w = Math.asin(Math.min(1, c.r / D));
      // the ray nearest the beam axis that still hits the cylinder, and the cylinder's nearest point
      const a = Math.max(0, ac - w);
      const dl = ac - a;
      const sd = D * Math.sin(dl);
      const t = Math.max(D * Math.cos(dl) - Math.sqrt(Math.max(0, c.r * c.r - sd * sd)), NEAR_MIN);
      const e = Math.max(beamGain(a) / (t * t), beamGain(ac) / (gap * gap));
      if (e > peak) peak = e;
      if (ac < 0.7 && gap < nearest) nearest = gap;
    }
    for (const s of this.segs) {
      // reject walls out of range: distance from the lamp to the segment
      const ex = (s.bx - s.ax) / s.len, ez = (s.bz - s.az) / s.len;
      const u = Math.min(Math.max((lx - s.ax) * ex + (lz - s.az) * ez, 0), s.len);
      const qx = s.ax + ex * u - lx, qz = s.az + ez * u - lz;
      const dist = Math.hypot(qx, qz);
      if (dist > NEAR_RANGE) continue;
      if (ly < s.y0 || ly > s.y1 + 0.5) continue;
      if (dist <= NEAR_MIN && qx * fx + qz * fz > -NEAR_MIN) {
        peak = Math.max(peak, 1 / (NEAR_MIN * NEAR_MIN));
        nearest = Math.min(nearest, dist);
        continue;
      }
      for (let k = 0; k < NEAR_FAN.length; k++) {
        const ca = NEAR_FAN_COS[k], sa = NEAR_FAN_SIN[k];
        const ux = fx * ca + rx * sa, uz = fz * ca + rz * sa;
        // lamp + t u = a + v e  ->  solve with 2D cross products
        const den = ux * ez - uz * ex;
        if (Math.abs(den) < 1e-6) continue;
        const wx = s.ax - lx, wz = s.az - lz;
        const t = (wx * ez - wz * ex) / den;
        const v = (wx * uz - wz * ux) / den;
        if (!(t > 0) || t > NEAR_RANGE * 1.5 || v < 0 || v > s.len) continue;
        const y = ly + slope * t;
        if (y < s.y0 || y > s.y1) continue;
        const tt = Math.max(t, NEAR_MIN);
        const e = (NEAR_FAN_GAIN[k] * Math.abs(ux * s.nx + uz * s.nz)) / (tt * tt);
        if (e > peak) peak = e;
        if (k === 4 && t < nearest) nearest = t;
      }
    }
    this.peakLux = peak * HEADLIGHT.cd;
    this.nearest = nearest;
    return this.peakLux > HEADLIGHT.nearEv ? HEADLIGHT.nearEv / this.peakLux : 1;
  }
}

/** Headlight beam pattern for a SpotLight whose axis is horizontal in the car frame (see HEADLIGHT). */
export function makeHeadlightCookie(size = 128): THREE.DataTexture {
  const H = HEADLIGHT;
  const data = new Uint16Array(size * size * 4);
  const t = Math.tan(H.angle);
  for (let j = 0; j < size; j++) {
    // the spot's shadow camera looks down -z with the car's up as +y: v = 0 is the bottom of the beam
    const Y = ((2 * (j + 0.5)) / size - 1) * t;
    for (let i = 0; i < size; i++) {
      const X = ((2 * (i + 0.5)) / size - 1) * t;
      const az = Math.atan(X);
      const el = Math.atan2(Y, Math.sqrt(1 + X * X));
      const g = (1 - H.skirt) * Math.exp(-((az / H.spread) ** 2)) + H.skirt * Math.exp(-((az / H.skirtSpread) ** 2));
      let val: number;
      if (el >= 0) {
        val = g * Math.exp(-((el / H.spreadUp) ** 2));
      } else {
        // hot spot: by the ground distance this ray reaches from the mount height
        const b = -el;
        const r = H.mountH / Math.tan(b);
        const hot = g * Math.min(1, r / H.rFull) ** H.nearExp;
        const flood = Math.min(H.flood, (H.floodEv * r * r) / H.cd) * Math.exp(-((az / H.floodSpread) ** 2));
        val = Math.max(hot, flood);
      }
      const v = THREE.DataUtils.toHalfFloat((val * H.cd) / H.cdBase);
      const o = (j * size + i) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = THREE.DataUtils.toHalfFloat(1);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.name = 'car-headlight-cookie';
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Tail-light ground glow: the virtual LED source position in the chassis frame (behind the rear bumper). */
export const TAIL_GLOW = {
  /** source (chassis frame): between the tail LEDs, a little behind and below them */
  src: new THREE.Vector3(0, -0.03, 0.262),
  /** radius of the decal (m) */
  range: 0.42,
  /** candela at level 1 (tail ~0.1, brake ~0.4) */
  cd: 0.05,
  /** albedo the glow assumes for the ground (soil / grass under the blades) */
  albedo: 0.2,
};

/**
 * Additive decal on the ground behind the car that stands in for a (scene-wide, expensive) red PointLight: the
 * irradiance of a small source `h` above the ground, E = I h / d^3, windowed to `range` like three's point lights,
 * with less light ahead of the bumper (the LEDs face backwards). Placed by CarModel on the plane through the rear
 * tyre contacts; never casts / receives shadows, no depth write.
 */
export class TailGlowDecal {
  readonly mesh: THREE.Mesh;
  /** linear radiance scale (cd * albedo / pi * colour) */
  readonly color = { value: new THREE.Color(0, 0, 0) };
  /** x: source height above the decal plane (m), y: source offset along the decal's local z (m), z: range */
  readonly params = { value: new THREE.Vector3(0.05, 0, TAIL_GLOW.range) };

  constructor() {
    const R = TAIL_GLOW.range;
    const geo = new THREE.PlaneGeometry(2 * R, 2 * R, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
      // additive: three's fog would add the fog colour over the whole quad
      fog: false,
    });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uGlowColor = this.color;
      shader.uniforms.uGlowParams = this.params;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vGlowP;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vGlowP = position.xz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uGlowColor;\nuniform vec3 uGlowParams;\nvarying vec2 vGlowP;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
  {
    float h = uGlowParams.x;
    vec2 p = vGlowP - vec2( 0.0, uGlowParams.y );
    float d2 = dot( p, p ) + h * h;
    float d = sqrt( d2 );
    float win = clamp( 1.0 - pow( d / uGlowParams.z, 4.0 ), 0.0, 1.0 );
    // LEDs face backwards (+z): the bumper shades the ground ahead of them
    float fwd = mix( 0.2, 1.0, smoothstep( -0.06, 0.03, p.y ) );
    diffuseColor.rgb = uGlowColor * ( h / ( d2 * d ) ) * win * win * fwd;
  }`,
        );
    };
    mat.customProgramCacheKey = () => 'car-tailglow-decal';
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = 'car-tailglow-decal';
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 1;
    this.mesh.visible = false;
  }
}
