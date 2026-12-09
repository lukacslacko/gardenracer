// Cheap local-light path for the grass blades (owner: grass).
//
// three's MeshStandardMaterial evaluates every scene light for every fragment, and every shadowed SpotLight with
// the 9-tap tent filter (render/ShadowFilter.ts) plus a per-vertex shadow coordinate. For the lawn (hundreds of
// thousands of blades, heavily overdrawn) that made the night frame ~2-3x more expensive than the day frame. The
// grass material therefore leaves three's point/spot loops out (grassShader.ts) and lights the blades with:
//   * three's own directional light (sun / moon, with its soft shadow), hemisphere light and environment IBL;
//   * a dynamic list of the visible local lights (lamp spots, headlights, tail glow) copied here every frame into
//     small uniform arrays. The shader loops over `uGLCount` lights only and skips a light as soon as the fragment
//     is outside its cut-off distance or cone, so dark corners of the lawn cost almost nothing;
//   * spot shadows from up to GRASS_MAX_SHADOWS shadowed lights (nearest to the camera first) with ONE hardware PCF
//     tap of three's own shadow map (2x2 bilinear compare) instead of nine: blade edges are far finer than any
//     shadow-map texel, so the soft tent filter is invisible on grass, but the car's / trunks' shadows must stay.
// Everything is in view space (like three's light uniforms), recomputed once per rendered camera from
// material.onBeforeRender, i.e. after the scene's world matrices and the shadow maps were updated this frame.
import * as THREE from 'three';

/** Max local lights evaluated per blade fragment (lamps 6 + headlights 2 + tail glow 1 today). */
export const GRASS_MAX_LIGHTS = 12;
/** Max spot lights whose shadow map the blades sample (one sampler each). */
export const GRASS_MAX_SHADOWS = 4;

export interface GrassLightUniforms {
  [name: string]: THREE.IUniform;
  /** number of valid entries in the arrays below */
  uGLCount: THREE.IUniform<number>;
  /** view-space position, w = cull distance (m) */
  uGLPos: THREE.IUniform<THREE.Vector4[]>;
  /** view-space unit direction toward the light (spot axis reversed), w = decay exponent */
  uGLDir: THREE.IUniform<THREE.Vector4[]>;
  /** colour * intensity, w = three's cut-off distance (0 = none) */
  uGLCol: THREE.IUniform<THREE.Vector4[]>;
  /** x cos(cone), y cos(inner cone), z shadow slot (-1 = none) */
  uGLCone: THREE.IUniform<THREE.Vector4[]>;
  /** view space -> shadow map coordinates */
  uGLShadowMat: THREE.IUniform<THREE.Matrix4[]>;
  /** x depth bias, y normal bias (m), z shadow intensity */
  uGLShadowP: THREE.IUniform<THREE.Vector4[]>;
  uGLShadowMap0: THREE.IUniform<THREE.Texture | null>;
  uGLShadowMap1: THREE.IUniform<THREE.Texture | null>;
  uGLShadowMap2: THREE.IUniform<THREE.Texture | null>;
  uGLShadowMap3: THREE.IUniform<THREE.Texture | null>;
}

export function createGrassLightUniforms(): GrassLightUniforms {
  const v4 = (n: number) => Array.from({ length: n }, () => new THREE.Vector4());
  return {
    uGLCount: { value: 0 },
    uGLPos: { value: v4(GRASS_MAX_LIGHTS) },
    uGLDir: { value: v4(GRASS_MAX_LIGHTS) },
    uGLCol: { value: v4(GRASS_MAX_LIGHTS) },
    uGLCone: { value: v4(GRASS_MAX_LIGHTS) },
    uGLShadowMat: { value: Array.from({ length: GRASS_MAX_SHADOWS }, () => new THREE.Matrix4()) },
    uGLShadowP: { value: v4(GRASS_MAX_SHADOWS) },
    uGLShadowMap0: { value: null },
    uGLShadowMap1: { value: null },
    uGLShadowMap2: { value: null },
    uGLShadowMap3: { value: null },
  };
}

/** GLSL (fragment, after three's light/shadow pars): uniforms + grassLocalShadow(). */
export const GRASS_LIGHTS_PARS = /* glsl */ `
#define GRASS_MAX_LIGHTS ${GRASS_MAX_LIGHTS}
uniform int uGLCount;
uniform vec4 uGLPos[ GRASS_MAX_LIGHTS ];
uniform vec4 uGLDir[ GRASS_MAX_LIGHTS ];
uniform vec4 uGLCol[ GRASS_MAX_LIGHTS ];
uniform vec4 uGLCone[ GRASS_MAX_LIGHTS ];
uniform mat4 uGLShadowMat[ ${GRASS_MAX_SHADOWS} ];
uniform vec4 uGLShadowP[ ${GRASS_MAX_SHADOWS} ];
uniform sampler2DShadow uGLShadowMap0;
uniform sampler2DShadow uGLShadowMap1;
uniform sampler2DShadow uGLShadowMap2;
uniform sampler2DShadow uGLShadowMap3;
// one hardware-PCF tap (2x2 bilinear compare) of a spot light's shadow map; p: view-space position already offset
// toward the light by the normal bias
float grassLocalShadow( const in int slot, const in vec3 p ) {
  vec4 c = uGLShadowMat[ slot ] * vec4( p, 1.0 );
  if ( c.w <= 0.0 ) return 1.0;
  c.xyz /= c.w;
  if ( c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0 ) return 1.0;
  vec4 sp = uGLShadowP[ slot ];
  #ifdef USE_REVERSED_DEPTH_BUFFER
  c.z -= sp.x;
  #else
  c.z += sp.x;
  #endif
  float s;
  if ( slot == 0 ) s = texture( uGLShadowMap0, c.xyz );
  else if ( slot == 1 ) s = texture( uGLShadowMap1, c.xyz );
  else if ( slot == 2 ) s = texture( uGLShadowMap2, c.xyz );
  else s = texture( uGLShadowMap3, c.xyz );
  return mix( 1.0, s, sp.z );
}
`;

/**
 * GLSL (fragment main, replaces three's point/spot loops inside <lights_fragment_begin>): the local lights, each
 * through RE_Direct (the grass BRDF + translucency), skipping lights that cannot reach the fragment.
 */
export const GRASS_LIGHTS_LOOP = /* glsl */ `
#if defined( RE_Direct )
  for ( int i = 0; i < GRASS_MAX_LIGHTS; i ++ ) {
    if ( i >= uGLCount ) break;
    vec4 glPos = uGLPos[ i ];
    vec3 glVec = glPos.xyz - geometryPosition;
    float glD2 = dot( glVec, glVec );
    if ( glD2 >= glPos.w * glPos.w ) continue;
    float glD = sqrt( glD2 );
    directLight.direction = glVec / max( glD, 1e-4 );
    vec4 glCone = uGLCone[ i ];
    vec4 glDir = uGLDir[ i ];
    float glAtt = smoothstep( glCone.x, glCone.y, dot( directLight.direction, glDir.xyz ) );
    if ( glAtt <= 0.0 ) continue;
    vec4 glCol = uGLCol[ i ];
    directLight.color = glCol.rgb * ( glAtt * getDistanceAttenuation( glD, glCol.w, glDir.w ) );
    directLight.visible = true;
    if ( glCone.z >= 0.0 ) {
      int glSlot = int( glCone.z + 0.5 );
      directLight.color *= grassLocalShadow( glSlot, geometryPosition + directLight.direction * uGLShadowP[ glSlot ].y );
    }
    RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  }
#endif
`;

type LocalLight = THREE.SpotLight | THREE.PointLight;

const _p = new THREE.Vector3();
const _t = new THREE.Vector3();

/** Copies the scene's visible spot / point lights into GrassLightUniforms (call from material.onBeforeRender). */
export class GrassLights {
  readonly uniforms: GrassLightUniforms = createGrassLightUniforms();
  /** last update: lights in the list, of which shadowed */
  readonly info = { lights: 0, shadows: 0 };
  private readonly lights: LocalLight[] = [];
  private scanned = -1;
  private lastFrame = -1;
  private lastCamera: THREE.Camera | null = null;
  // shadow-slot candidates (indices into the uniform list) sorted by distance to the camera
  private readonly candIdx = new Int32Array(GRASS_MAX_LIGHTS);
  private readonly candDist = new Float32Array(GRASS_MAX_LIGHTS);
  private readonly candLight: Array<LocalLight | null> = new Array<LocalLight | null>(GRASS_MAX_LIGHTS).fill(null);
  private readonly collect = (o: THREE.Object3D): void => {
    if ((o as THREE.SpotLight).isSpotLight || (o as THREE.PointLight).isPointLight) this.lights.push(o as LocalLight);
  };

  update(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera): void {
    const frame = renderer.info.render.frame;
    if (frame === this.lastFrame && camera === this.lastCamera) return;
    this.lastFrame = frame;
    this.lastCamera = camera;
    // Lights are created before the first frame and never added / removed afterwards (ARCHITECTURE.md); a cheap
    // rescan every few seconds keeps this robust anyway (no allocation once the list has its final size).
    if (this.scanned < 0 || frame - this.scanned > 600) {
      this.lights.length = 0;
      scene.traverse(this.collect);
      this.scanned = frame;
    }
    const u = this.uniforms;
    const view = camera.matrixWorldInverse;
    let n = 0;
    let nc = 0;
    for (let i = 0; i < this.lights.length && n < GRASS_MAX_LIGHTS; i++) {
      const l = this.lights[i];
      if (!(l.intensity > 0) || !visibleInScene(l, scene) || !l.layers.test(camera.layers)) continue;
      const c = l.color;
      const I = l.intensity;
      if (c.r + c.g + c.b <= 0) continue;
      _p.setFromMatrixPosition(l.matrixWorld);
      // cull distance: three's cut-off distance, or where an un-cut decay-2 light has faded to ~nothing
      const cull = l.distance > 0 ? l.distance : Math.sqrt((I * Math.max(c.r, c.g, c.b)) / 1e-4);
      u.uGLCol.value[n].set(c.r * I, c.g * I, c.b * I, l.distance);
      const cone = u.uGLCone.value[n];
      const dir = u.uGLDir.value[n];
      if ((l as THREE.SpotLight).isSpotLight) {
        const s = l as THREE.SpotLight;
        _t.setFromMatrixPosition(s.target.matrixWorld);
        _t.subVectors(_p, _t).transformDirection(view);
        dir.set(_t.x, _t.y, _t.z, s.decay);
        cone.set(Math.cos(s.angle), Math.cos(s.angle * (1 - s.penumbra)), -1, 0);
        const sm = s.castShadow ? s.shadow.map : null;
        const dt = sm ? sm.depthTexture : null;
        if (dt && dt.compareFunction !== null && nc < GRASS_MAX_LIGHTS) {
          this.candIdx[nc] = n;
          this.candDist[nc] = _p.distanceToSquared(_t.setFromMatrixPosition(camera.matrixWorld));
          this.candLight[nc] = s;
          nc++;
        }
      } else {
        dir.set(0, 1, 0, l.decay);
        cone.set(-3, -2, -1, 0); // smoothstep(-3, -2, cos) = 1: no cone
      }
      _p.applyMatrix4(view);
      u.uGLPos.value[n].set(_p.x, _p.y, _p.z, cull);
      n++;
    }
    u.uGLCount.value = n;
    // shadow slots for the shadowed spots nearest the camera (insertion sort, n <= GRASS_MAX_LIGHTS)
    for (let i = 1; i < nc; i++) {
      const d = this.candDist[i];
      const k = this.candIdx[i];
      const lt = this.candLight[i];
      let j = i - 1;
      while (j >= 0 && this.candDist[j] > d) {
        this.candDist[j + 1] = this.candDist[j];
        this.candIdx[j + 1] = this.candIdx[j];
        this.candLight[j + 1] = this.candLight[j];
        j--;
      }
      this.candDist[j + 1] = d;
      this.candIdx[j + 1] = k;
      this.candLight[j + 1] = lt;
    }
    const ns = Math.min(nc, GRASS_MAX_SHADOWS);
    for (let s = 0; s < GRASS_MAX_SHADOWS; s++) {
      const map = s === 0 ? u.uGLShadowMap0 : s === 1 ? u.uGLShadowMap1 : s === 2 ? u.uGLShadowMap2 : u.uGLShadowMap3;
      if (s >= ns) {
        map.value = null;
        continue;
      }
      const l = this.candLight[s] as THREE.SpotLight;
      const sh = l.shadow;
      map.value = sh.map!.depthTexture;
      u.uGLShadowMat.value[s].multiplyMatrices(sh.matrix, camera.matrixWorld);
      u.uGLShadowP.value[s].set(sh.bias, sh.normalBias, sh.intensity, 0);
      u.uGLCone.value[this.candIdx[s]].z = s;
    }
    for (let i = 0; i < nc; i++) this.candLight[i] = null;
    this.info.lights = n;
    this.info.shadows = ns;
  }
}

/** visible itself and through all its ancestors, and still attached to `scene` (what three's render list sees) */
function visibleInScene(o: THREE.Object3D, scene: THREE.Object3D): boolean {
  let p: THREE.Object3D = o;
  for (;;) {
    if (!p.visible) return false;
    if (!p.parent) return p === scene;
    p = p.parent;
  }
}
