// Materials of the RC car. All meshes are skinned (one shared skeleton), so every material here supports
// skinning. A shared "dirt" chunk lets the car get dusty / muddy over time (uniform-driven, no texture churn).
// Owner: car-model.
import * as THREE from 'three';

/** Shared, per-car dirt uniforms (values updated by CarModel each frame). */
export interface DirtUniforms {
  /** x: chassis/lower parts, y: body shell, z: tyres, w: wetness of the dirt (0 dry dust .. 1 wet mud) */
  uDirt: { value: THREE.Vector4 };
  /** x: mud splash level on the lower body (puddle), y: front/rear bias (-1 front .. 1 rear) */
  uMud: { value: THREE.Vector2 };
  uDirtNoise: { value: THREE.Texture | null };
}

export function makeDirtUniforms(noise: THREE.Texture | null): DirtUniforms {
  return {
    uDirt: { value: new THREE.Vector4(0, 0, 0, 0) },
    uMud: { value: new THREE.Vector2(0, 0) },
    uDirtNoise: { value: noise },
  };
}

type DirtMode = 'chassis' | 'shell' | 'tyre' | 'none';

const DIRT_PARS_VERT = /* glsl */ `
varying vec3 vCarPos;
varying vec3 vCarNrm;
varying vec3 vLocalPos;
`;

const DIRT_PARS_FRAG = /* glsl */ `
uniform vec4 uDirt;
uniform vec2 uMud;
uniform sampler2D uDirtNoise;
varying vec3 vCarPos;
varying vec3 vCarNrm;
varying vec3 vLocalPos;
vec2 dirtTri(vec3 p, vec3 n, float sc) {
  vec3 w = pow(abs(n), vec3(4.0));
  w /= (w.x + w.y + w.z + 1e-4);
  vec2 a = texture2D(uDirtNoise, p.zy * sc).rg;
  vec2 b = texture2D(uDirtNoise, p.xz * sc).rg;
  vec2 c = texture2D(uDirtNoise, p.xy * sc).rg;
  return a * w.x + b * w.y + c * w.z;
}
`;

/**
 * GLSL that computes `float dirtCov` (0..1 coverage) and `vec3 dirtCol` for the current fragment.
 * Defines: DIRT_TYRE (tyre-local coordinates, x = axle), DIRT_SHELL.
 */
const DIRT_EVAL = /* glsl */ `
  vec3 dN = normalize(vCarNrm);
  #ifdef DIRT_TYRE
    vec3 dP = vLocalPos;
    float rr = length(dP.yz);
    // dirt packs into the tread between the knobs and on the sidewall; knob tops scrub cleaner
    float groove = 1.0 - smoothstep(0.0655, 0.0712, rr);
    float side = smoothstep(0.045, 0.062, rr) * (1.0 - smoothstep(0.0655, 0.068, rr));
    float amt = uDirt.z * (0.55 + 0.75 * groove + 0.35 * side);
    vec2 nz = dirtTri(dP, normalize(vLocalPos * vec3(0.3, 1.0, 1.0)), 15.0);
    vec2 nz2 = dirtTri(dP, normalize(vLocalPos), 47.0);
    float tone = 0.72;
  #else
    vec3 dP = vCarPos;
    #ifdef DIRT_SHELL
      // low on the sides and the nose/tail get most of the roost; the roof stays cleanest
      float low = 1.0 - smoothstep(-0.02, 0.085, dP.y);
      float rearRoost = smoothstep(0.02, 0.15, dP.z) * 0.35 + smoothstep(-0.12, -0.25, dP.z) * 0.25;
      float facing = 0.25 + 0.75 * clamp(abs(dN.x) * 1.2 + max(-dN.z, 0.0) * 0.6, 0.0, 1.0);
      float amt = uDirt.y * (0.12 + 1.05 * low * facing + rearRoost) + uMud.x * low * low * 1.4;
      dP = vLocalPos;
    #else
      float low = 1.0 - smoothstep(-0.05, 0.07, dP.y);
      float up = max(dN.y, 0.0);
      float amt = uDirt.x * (0.3 + 0.95 * low + 0.35 * up) + uMud.x * low * 1.1;
    #endif
    vec2 nz = dirtTri(dP, dN, 14.0);
    vec2 nz2 = dirtTri(dP, dN, 46.0);
    float tone = 1.0;
  #endif
  amt = clamp(amt, 0.0, 1.35);
  float wetness = clamp(uDirt.w, 0.0, 1.0);
  // soft dust film everywhere it reaches, thicker clumps/streaks where the noise allows, fine droplets on top
  float blot = nz.r * 0.6 + nz2.r * 0.4;
  float film = smoothstep(0.0, 1.0, amt) * (0.42 + 0.3 * blot);
  float cover = smoothstep(1.02 - amt * 0.8, 1.3 - amt * 0.8, blot);
  float splat = smoothstep(0.6, 0.9, nz2.g) * smoothstep(0.1, 0.7, amt);
  float dirtCov = clamp(cover * 0.95 + (1.0 - cover) * max(film, splat * 0.9), 0.0, 1.0);
  vec3 dryCol = mix(vec3(0.36, 0.30, 0.22), vec3(0.24, 0.17, 0.11), cover) * (0.82 + 0.36 * nz2.r) * tone;
  vec3 wetCol = vec3(0.10, 0.062, 0.034) * (0.8 + 0.4 * nz.r);
  vec3 dirtCol = mix(dryCol, wetCol, wetness);
  float dirtRough = mix(0.96, 0.38, wetness * (0.6 + 0.4 * cover));
`;

/**
 * Inside of the lexan. Seen from outside (through the tinted windows, the wheel arches) the shell shows a dark
 * backing coat, so the windows read as dark glass. Seen from the driver's seat (uCabView = 1, set per frame from the
 * camera position) it is a light satin silver backing coat: the cab frames the view instead of swallowing it, the
 * way the eye adapts to a car's interior. The wing (z > 0.16, behind the shell) is painted on its underside, so from
 * below the livery shows directly, matte.
 */
const BACKING = `
  if ( !gl_FrontFacing ) {
    if ( vCarPos.z < 0.16 ) {
      vec3 cabCol = mix( vec3( 0.42, 0.43, 0.45 ), paintCol, uCabLook.x ) * uCabLook.y;
      diffuseColor.rgb = mix( vec3( 0.018, 0.019, 0.022 ), cabCol, uCabView );
      roughnessFactor = mix( 0.75, 0.6, uCabView ); metalnessFactor = 0.0;
    }
    else { diffuseColor.rgb *= 0.86; roughnessFactor = max( roughnessFactor, 0.62 ); metalnessFactor *= 0.4; }
  }`;

/**
 * Seen from the driver's seat the thin painted lexan glows a little with the sky light falling on its outside
 * (uCabLook.z = transmission). Hemisphere light only: it carries no shadow, the sun would shine through the roof
 * under a tree as well.
 */
const CAB_TRANSMISSION = `
  if ( !gl_FrontFacing && vCarPos.z < 0.16 && uCabView > 0.0 ) {
    vec3 cabTr = vec3( 0.0 );
    #if NUM_HEMI_LIGHTS > 0
      cabTr += getHemisphereLightIrradiance( hemisphereLights[ 0 ], -normal );
    #endif
    reflectedLight.indirectDiffuse += cabTr * BRDF_Lambert( diffuseColor.rgb ) * uCabLook.z * uCabView;
  }`;

const HUE_ROTATE = /* glsl */ `  {
    vec3 c = diffuseColor.rgb;
    float yy = dot( c, vec3( 0.299, 0.587, 0.114 ) );
    float ii = dot( c, vec3( 0.596, -0.274, -0.322 ) );
    float qq = dot( c, vec3( 0.211, -0.523, 0.312 ) );
    float i2 = ii * uHue.x - qq * uHue.y;
    float q2 = ii * uHue.y + qq * uHue.x;
    c = max( vec3( 0.0 ), vec3( yy + 0.956 * i2 + 0.621 * q2, yy - 0.272 * i2 - 0.647 * q2, yy - 1.106 * i2 + 1.703 * q2 ) );
    // the pearl-white bodywork takes the team colour (light, unsaturated paint only: graphite, black stay)
    float chroma = max( c.r, max( c.g, c.b ) ) - min( c.r, min( c.g, c.b ) );
    float wht = smoothstep( 0.3, 0.6, yy ) * ( 1.0 - smoothstep( 0.06, 0.2, chroma ) );
    diffuseColor.rgb = mix( c, c * uTint, wht );
  }`;

interface MatOpts {
  mode: DirtMode;
  /** shell only: livery hue rotation (cos, sin) and tint of the white paint; (1, 0) and (1, 1, 1) = the originals */
  hue?: { value: THREE.Vector2 };
  tint?: { value: THREE.Vector3 };
  /** shell only: 0 camera outside the cab .. 1 camera in the driver's seat; interior look (see BACKING) */
  cabView?: { value: number };
  cabLook?: { value: THREE.Vector4 };
  /** per-vertex roughness/metalness attribute (aRM) */
  vertexRM?: boolean;
  /** extra code key */
  key: string;
}

/** Inject skinned-safe car-space varyings, per-vertex RM and dirt into a Standard/Physical material. */
function inject(mat: THREE.MeshStandardMaterial, dirt: DirtUniforms | null, o: MatOpts): void {
  const useDirt = !!dirt && o.mode !== 'none';
  mat.onBeforeCompile = (shader) => {
    if (dirt && useDirt) {
      shader.uniforms.uDirt = dirt.uDirt;
      shader.uniforms.uMud = dirt.uMud;
      shader.uniforms.uDirtNoise = dirt.uDirtNoise;
    }
    if (o.cabView) shader.uniforms.uCabView = o.cabView;
    if (o.hue) shader.uniforms.uHue = o.hue;
    if (o.tint) shader.uniforms.uTint = o.tint;
    if (o.cabLook) shader.uniforms.uCabLook = o.cabLook;
    let vs = shader.vertexShader;
    let fs = shader.fragmentShader;
    if (o.mode === 'tyre') shader.defines = { ...(shader.defines ?? {}), DIRT_TYRE: '' };
    if (o.mode === 'shell') shader.defines = { ...(shader.defines ?? {}), DIRT_SHELL: '' };
    vs = vs.replace('#include <common>', `#include <common>\n${DIRT_PARS_VERT}\n${o.vertexRM ? 'attribute vec2 aRM;\nvarying vec2 vRM;' : ''}`);
    vs = vs.replace(
      '#include <skinning_vertex>',
      `#include <skinning_vertex>\n  vCarPos = transformed;\n  vCarNrm = objectNormal;\n  vLocalPos = position;\n${o.vertexRM ? '  vRM = aRM;' : ''}`,
    );
    fs = fs.replace('#include <common>', `#include <common>\n${useDirt ? DIRT_PARS_FRAG : ''}\n${o.vertexRM ? 'varying vec2 vRM;' : ''}\n${o.cabView ? 'uniform float uCabView;\nuniform vec4 uCabLook;' : ''}\n${o.hue ? 'uniform vec2 uHue;\nuniform vec3 uTint;' : ''}`);
    // livery colours of this car: rotate the hue (YIQ) of the painted scheme; white, graphite and black stay. Every
    // car runs this code (the player's car with angle 0), so opponents share the player's shader programs.
    if (o.hue) fs = fs.replace('#include <map_fragment>', `#include <map_fragment>\n${HUE_ROTATE}`);
    if (o.vertexRM) {
      fs = fs.replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vRM.x;');
      fs = fs.replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vRM.y;');
    }
    if (useDirt) {
      fs = fs.replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>\n  vec3 paintCol = diffuseColor.rgb;\n${DIRT_EVAL}\n  diffuseColor.rgb = mix(diffuseColor.rgb, dirtCol, dirtCov);\n  roughnessFactor = mix(roughnessFactor, dirtRough, dirtCov);\n  metalnessFactor = mix(metalnessFactor, 0.0, dirtCov);${o.mode === 'shell' ? BACKING : ''}`,
      );
      if (o.vertexRM) {
        // the replace above did not find the include (already replaced) -> append after our metalness line
        fs = fs.replace(
          'float metalnessFactor = vRM.y;',
          `float metalnessFactor = vRM.y;\n${DIRT_EVAL}\n  diffuseColor.rgb = mix(diffuseColor.rgb, dirtCol, dirtCov);\n  roughnessFactor = mix(roughnessFactor, dirtRough, dirtCov);\n  metalnessFactor = mix(metalnessFactor, 0.0, dirtCov);`,
        );
      }
      if (o.mode === 'shell') {
        fs = fs.replace(
          '#include <lights_physical_fragment>',
          '#include <lights_physical_fragment>\n  material.clearcoat *= 1.0 - dirtCov * (1.0 - 0.6 * uDirt.w);\n  material.clearcoatRoughness = mix(material.clearcoatRoughness, 0.6, dirtCov * (1.0 - uDirt.w));\n  if ( !gl_FrontFacing ) material.clearcoat = 0.0;',
        );
        if (o.cabView) fs = fs.replace('#include <lights_fragment_end>', `#include <lights_fragment_end>\n${CAB_TRANSMISSION}`);
      }
    }
    shader.vertexShader = vs;
    shader.fragmentShader = fs;
  };
  mat.customProgramCacheKey = () => `car-${o.key}-${o.mode}-${o.vertexRM ? 1 : 0}-${useDirt ? 1 : 0}`;
}

export interface CarMaterials {
  /** vertex-coloured uber material (+ per-vertex roughness/metalness, label atlas map) */
  uber: THREE.MeshStandardMaterial;
  tyre: THREE.MeshStandardMaterial;
  spring: THREE.MeshStandardMaterial;
  shell: THREE.MeshPhysicalMaterial;
  glass: THREE.MeshPhysicalMaterial;
  led: THREE.MeshBasicMaterial;
  /** LED channel intensities: x head, y tail/brake, z reverse, w status */
  ledLevels: { value: THREE.Vector4 };
  /** more LED channels: x dash backlight */
  ledLevels2: { value: THREE.Vector4 };
  /** 0 camera outside the cab .. 1 camera in the driver's seat (interior shading of the shell, see BACKING) */
  cabView: { value: number };
  /** livery hue rotation (cos, sin) and white-paint tint of this car's shell */
  hue: { value: THREE.Vector2 };
  tint: { value: THREE.Vector3 };
  /** interior look: x livery vs silver backing, y brightness, z sky transmission */
  cabLook: { value: THREE.Vector4 };
  /** per-wheel tread blur 0..1 (knobs melt into the carcass at speed) + the 4 spinner bone indices */
  tyreBlur: { value: THREE.Vector4 };
  spinBones: { value: THREE.Vector4 };
}

export function makeCarMaterials(
  dirt: DirtUniforms,
  tex: { atlas: THREE.Texture; livery: THREE.Texture; pbr: THREE.Texture; sidewall: THREE.Texture },
): CarMaterials {
  const uber = new THREE.MeshStandardMaterial({ vertexColors: true, map: tex.atlas, roughness: 1, metalness: 1 });
  inject(uber, dirt, { mode: 'chassis', vertexRM: true, key: 'uber' });

  const tyre = new THREE.MeshStandardMaterial({ color: 0x1b1b1c, roughness: 0.86, metalness: 0, map: tex.sidewall });
  inject(tyre, dirt, { mode: 'tyre', key: 'tyre' });
  const tyreBlur = { value: new THREE.Vector4() };
  const spinBones = { value: new THREE.Vector4(-1, -1, -1, -1) };
  {
    const base = tyre.onBeforeCompile;
    tyre.onBeforeCompile = (shader, renderer) => {
      base.call(tyre, shader, renderer);
      shader.uniforms.uTyreBlur = tyreBlur;
      shader.uniforms.uSpinBones = spinBones;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform vec4 uTyreBlur;\nuniform vec4 uSpinBones;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
  #ifdef USE_SKINNING
  {
    // motion "blur": at high wheel speed the knobs sink into the carcass so the tread reads as a smooth band
    float tb = dot( vec4( equal( vec4( skinIndex.x ), uSpinBones ) ), uTyreBlur );
    float rr = length( transformed.yz );
    if ( tb > 0.0 && rr > 0.0664 ) {
      float nr = mix( rr, 0.0664 + ( rr - 0.0664 ) * 0.18, tb );
      transformed.yz *= nr / rr;
    }
  }
  #endif`,
        );
    };
  }

  const spring = new THREE.MeshStandardMaterial({ color: 0xff6a1a, roughness: 0.28, metalness: 0.35 });
  inject(spring, dirt, { mode: 'chassis', key: 'spring' });

  const shell = new THREE.MeshPhysicalMaterial({
    map: tex.livery,
    roughnessMap: tex.pbr,
    metalnessMap: tex.pbr,
    roughness: 1,
    metalness: 1,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
    alphaTest: 0.5,
    side: THREE.DoubleSide,
  });
  const cabView = { value: 0 };
  const cabLook = { value: new THREE.Vector4(0, 0.45, 0.5, 0) };
  const hue = { value: new THREE.Vector2(1, 0) };
  const tint = { value: new THREE.Vector3(1, 1, 1) };
  inject(shell, dirt, { mode: 'shell', key: 'shell', cabView, cabLook, hue, tint });

  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x2a3340,
    roughness: 0.04,
    metalness: 0,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    side: THREE.DoubleSide,
    map: tex.pbr,
    specularIntensity: 1,
    envMapIntensity: 1.4,
  });
  glass.onBeforeCompile = (shader) => {
    shader.uniforms.uCabView = cabView;
    shader.fragmentShader = shader.fragmentShader
      // Transparent + DoubleSide renders in two passes, and the back-face pass (FLIP_SIDED) flips the winding, so
      // there gl_FrontFacing is TRUE for the faces seen from inside: test the define as well.
      .replace(
        '#include <common>',
        '#include <common>\nuniform float uCabView;\n#ifdef FLIP_SIDED\n  #define GLASS_INSIDE ( uCabView > 0.5 )\n#else\n  #define GLASS_INSIDE ( !gl_FrontFacing && uCabView > 0.5 )\n#endif',
      )
      .replace('#include <map_fragment>', `{ vec4 gm = texture2D( map, vMapUv ); if ( gm.r < 0.5 ) discard; }`)
      // seen from the driver's seat (uCabView, see BACKING) the smoked film is much less dense: keep the view clear
      // (~93 % of the brightness gets through) and the reflection of the cab on the inside of the glass faint
      .replace('#include <alphamap_fragment>', '#include <alphamap_fragment>\n  if ( GLASS_INSIDE ) diffuseColor.a *= 0.3;')
      .replace(
        '#include <lights_physical_fragment>',
        '#include <lights_physical_fragment>\n  if ( GLASS_INSIDE ) { material.specularColor *= 0.4; material.specularColorBlended *= 0.4; material.specularF90 *= 0.4; }',
      );
  };
  glass.customProgramCacheKey = () => 'car-glass';

  const ledLevels = { value: new THREE.Vector4(0, 0, 0, 1) };
  const ledLevels2 = { value: new THREE.Vector4(0.5, 0, 0, 0) };
  const led = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: true });
  led.onBeforeCompile = (shader) => {
    shader.uniforms.uLed = ledLevels;
    shader.uniforms.uLed2 = ledLevels2;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aChan;\nvarying float vChan;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vChan = aChan;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec4 uLed;\nuniform vec4 uLed2;\nvarying float vChan;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  float lv = vChan < 0.5 ? uLed.x : (vChan < 1.5 ? uLed.y : (vChan < 2.5 ? uLed.z : (vChan < 3.5 ? uLed.w : uLed2.x)));
  diffuseColor.rgb *= 0.16 + lv;`,
      );
  };
  led.customProgramCacheKey = () => 'car-led';

  return { uber, tyre, spring, shell, glass, led, ledLevels, ledLevels2, cabView, cabLook, hue, tint, tyreBlur, spinBones };
}

/** Translucent bluish holographic replay ghost: fresnel rim, scanlines, additive, no depth write. */
export function makeGhostMaterial(strength = 1, time = { value: 0 }, gain = { value: 1 }): THREE.MeshBasicMaterial {
  const mat = new THREE.MeshBasicMaterial({
    color: 0x58c8ff,
    transparent: true,
    opacity: 1,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    fog: true,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGhostTime = time;
    shader.uniforms.uGhostGain = gain;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGN;\nvarying vec3 vGV;\nvarying float vGY;')
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
  #ifdef USE_SKINNING
    vGN = normalize( normalMatrix * objectNormal );
  #else
    vGN = normalize( normalMatrix * normal );
  #endif
  vGV = -mvPosition.xyz;
  vGY = transformed.y;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uGhostTime;\nuniform float uGhostGain;\nvarying vec3 vGN;\nvarying vec3 vGV;\nvarying float vGY;')
      .replace(
        '#include <opaque_fragment>',
        `vec3 gn = normalize( vGN );
  float fr = 1.0 - abs( dot( gn, normalize( vGV ) ) );
  fr = fr * fr;
  float scan = 0.75 + 0.25 * sin( vGY * 1400.0 - uGhostTime * 7.0 );
  outgoingLight = diffuseColor.rgb * ( 0.012 + 0.42 * fr ) * scan * ${strength.toFixed(3)} * uGhostGain;
  diffuseColor.a = 1.0;
#include <opaque_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => `car-ghost-${strength.toFixed(3)}`;
  (mat.userData as { time: { value: number }; gain: { value: number } }).time = time;
  (mat.userData as { time: { value: number }; gain: { value: number } }).gain = gain;
  return mat;
}
