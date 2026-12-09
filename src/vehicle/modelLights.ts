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
   * evaluate spot lights by hand without the cookie (the particles) see a plain cone of this modest intensity
   * instead of the hot spot right in front of the lamp.
   */
  cdBase: 4,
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
};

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
