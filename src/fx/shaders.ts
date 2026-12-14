// GLSL for the billboard particle systems (dust / mist puffs, soil spray / water droplets).
// Lighting is evaluated per vertex from three.js' own light uniforms (ShaderMaterial.lights = true), so puffs are
// lit by the sun/moon, hemisphere, ambient, garden lamps and headlights exactly where those lights are, with a
// wrapped-diffuse + Henyey-Greenstein forward-scattering model (dust glows when back-lit).
import * as THREE from 'three';

const LIGHTS_GLSL = /* glsl */ `
#if NUM_DIR_LIGHTS > 0
struct DirectionalLight { vec3 direction; vec3 color; };
uniform DirectionalLight directionalLights[ NUM_DIR_LIGHTS ];
#endif
#if NUM_SUN_LIGHTS > 0
struct SunLight { vec3 direction; vec3 color; };
uniform SunLight sunLights[ NUM_SUN_LIGHTS ];
#endif
#if NUM_POINT_LIGHTS > 0
struct PointLight { vec3 position; vec3 color; float distance; float decay; };
uniform PointLight pointLights[ NUM_POINT_LIGHTS ];
#endif
#if NUM_SPOT_LIGHTS > 0
struct SpotLight { vec3 position; vec3 direction; vec3 color; float distance; float decay; float coneCos; float penumbraCos; };
uniform SpotLight spotLights[ NUM_SPOT_LIGHTS ];
#endif
#if NUM_HEMI_LIGHTS > 0
struct HemisphereLight { vec3 direction; vec3 skyColor; vec3 groundColor; };
uniform HemisphereLight hemisphereLights[ NUM_HEMI_LIGHTS ];
#endif
uniform vec3 ambientLightColor;
uniform vec3 uEnvIrr;

// sun/moon shadow, looked up per vertex (puffs are soft anyway): dust drifting into the shade of a tree darkens
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0 && ( defined( SHADOWMAP_TYPE_PCF ) || defined( SHADOWMAP_TYPE_VSM ) )
#define FX_DIR_SHADOWS
#if defined( SHADOWMAP_TYPE_PCF )
uniform sampler2DShadow directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];
#else
uniform sampler2D directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];
#endif
uniform mat4 directionalShadowMatrix[ NUM_DIR_LIGHT_SHADOWS ];
struct DirectionalLightShadow { float shadowIntensity; float shadowBias; float shadowNormalBias; float shadowRadius; vec2 shadowMapSize; };
uniform DirectionalLightShadow directionalLightShadows[ NUM_DIR_LIGHT_SHADOWS ];
#if defined( SHADOWMAP_TYPE_PCF )
float fxShadow( sampler2DShadow map, vec4 sc, float bias, float intensity ) {
  sc.xyz /= sc.w;
  #ifdef USE_REVERSED_DEPTH_BUFFER
  sc.z -= bias;
  #else
  sc.z += bias;
  #endif
  if ( sc.x < 0.0 || sc.x > 1.0 || sc.y < 0.0 || sc.y > 1.0 || sc.z > 1.0 ) return 1.0;
  return mix( 1.0, texture( map, sc.xyz ), intensity );
}
#else
float fxShadow( sampler2D map, vec4 sc, float bias, float intensity ) {
  sc.xyz /= sc.w;
  #ifdef USE_REVERSED_DEPTH_BUFFER
  sc.z -= bias;
  #else
  sc.z += bias;
  #endif
  if ( sc.x < 0.0 || sc.x > 1.0 || sc.y < 0.0 || sc.y > 1.0 || sc.z > 1.0 ) return 1.0;
  vec2 m = textureLod( map, sc.xy, 0.0 ).rg;
  #ifdef USE_REVERSED_DEPTH_BUFFER
  float lit = step( m.x, sc.z );
  #else
  float lit = step( sc.z, m.x );
  #endif
  float v = max( m.y * m.y, 1e-7 );
  float d = sc.z - m.x;
  float p = clamp( ( v / ( v + d * d ) - 0.3 ) / 0.65, 0.0, 1.0 );
  return mix( 1.0, max( lit, p ), intensity );
}
#endif
#endif

float fxDistAtt( float d, float cutoff, float decay ) {
  float f = 1.0 / max( pow( d, decay ), 0.01 );
  if ( cutoff > 0.0 ) { float x = d / cutoff; x = x * x; x = x * x; float s = clamp( 1.0 - x, 0.0, 1.0 ); f *= s * s; }
  return f;
}

// wrapped diffuse (a dense puff multiple-scatters like a soft surface) plus a forward-scattering glow when the
// light is behind it (Henyey-Greenstein lobe relative to isotropic, only its excess over 1 is added)
float fxDirect( vec3 N, vec3 V, vec3 L, float wrap, float fwd ) {
  float ndl = max( ( dot( N, L ) + wrap ) / ( 1.0 + wrap ), 0.0 );
  float c = dot( -L, V );
  const float g = 0.65;
  float hg = ( 1.0 - g * g ) / pow( max( 1.0 + g * g - 2.0 * g * c, 1e-3 ), 1.5 );
  return ndl + fwd * 0.6 * max( min( hg, 14.0 ) - 1.0, 0.0 );
}

// the sun / moon (directional light 0) as seen by the last fxIrradiance call: its shadowed colour and its direction
// (view space), for glints
vec3 fxSunLit = vec3( 0.0 );
vec3 fxSunL = vec3( 0.0, 1.0, 0.0 );

// irradiance at view-space point P (world W) with normal N, view vector V (both view space)
vec3 fxIrradiance( vec3 P, vec3 W, vec3 N, vec3 V, float wrap, float fwd ) {
  vec3 E = ambientLightColor + uEnvIrr;
  #if NUM_HEMI_LIGHTS > 0
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_HEMI_LIGHTS; i ++ ) {
    E += mix( hemisphereLights[ i ].groundColor, hemisphereLights[ i ].skyColor, 0.5 * dot( N, hemisphereLights[ i ].direction ) + 0.5 );
  }
  #pragma unroll_loop_end
  #endif
  #if NUM_DIR_LIGHTS > 0
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {
    {
      float sh = 1.0;
      #if defined( FX_DIR_SHADOWS ) && ( UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS )
      sh = fxShadow( directionalShadowMap[ i ], directionalShadowMatrix[ i ] * vec4( W, 1.0 ), directionalLightShadows[ i ].shadowBias, directionalLightShadows[ i ].shadowIntensity );
      #endif
      vec3 Ci = directionalLights[ i ].color * sh;
      #if UNROLLED_LOOP_INDEX == 0
      fxSunLit = Ci;
      fxSunL = directionalLights[ i ].direction;
      #endif
      E += Ci * fxDirect( N, V, directionalLights[ i ].direction, wrap, fwd );
    }
  }
  #pragma unroll_loop_end
  #endif
  #if NUM_SUN_LIGHTS > 0
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_SUN_LIGHTS; i ++ ) {
    E += sunLights[ i ].color * fxDirect( N, V, sunLights[ i ].direction, wrap, fwd );
  }
  #pragma unroll_loop_end
  #endif
  #if NUM_POINT_LIGHTS > 0
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) {
    {
      vec3 lv = pointLights[ i ].position - P;
      float d = length( lv );
      vec3 L = lv / max( d, 1e-4 );
      E += pointLights[ i ].color * fxDistAtt( d, pointLights[ i ].distance, pointLights[ i ].decay ) * fxDirect( N, V, L, wrap, fwd );
    }
  }
  #pragma unroll_loop_end
  #endif
  #if NUM_SPOT_LIGHTS > 0
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_SPOT_LIGHTS; i ++ ) {
    {
      vec3 lv = spotLights[ i ].position - P;
      float d = length( lv );
      vec3 L = lv / max( d, 1e-4 );
      float sa = smoothstep( spotLights[ i ].coneCos, spotLights[ i ].penumbraCos, dot( L, spotLights[ i ].direction ) );
      E += spotLights[ i ].color * ( sa * fxDistAtt( d, spotLights[ i ].distance, spotLights[ i ].decay ) ) * fxDirect( N, V, L, wrap, fwd );
    }
  }
  #pragma unroll_loop_end
  #endif
  return E;
}

// radiance of the sky dome, what a wet / glossy surface mirrors: image-based ambient plus the hemisphere's sky half
// (both are irradiances; / PI turns them into an average radiance). Dark at night, like the sky itself.
vec3 fxSkyRadiance() {
  vec3 S = ambientLightColor + uEnvIrr;
  #if NUM_HEMI_LIGHTS > 0
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_HEMI_LIGHTS; i ++ ) {
    S += hemisphereLights[ i ].skyColor;
  }
  #pragma unroll_loop_end
  #endif
  return S * RECIPROCAL_PI;
}
`;

const PUFF_VERT = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
${LIGHTS_GLSL}
attribute vec4 iPosSize;   // world xyz, radius
attribute vec4 iColor;     // linear albedo rgb, opacity
attribute vec4 iMisc;      // rotation, ground y under the centre, atlas tile, forward scattering
attribute vec2 iTrail;     // extra extent along the tyre path in world XZ (metres)
uniform vec2 uNearFade;
varying vec2 vUv;
varying vec4 vColor;
varying float vGround;
varying float vSoft;
void main() {
  vec3 C = iPosSize.xyz;
  float r = iPosSize.w;
  float cr = cos( iMisc.x ), sr = sin( iMisc.x );
  vec2 q = vec2( cr * position.x - sr * position.y, sr * position.x + cr * position.y );
  // Project the path onto the screen so a wisp bridges its neighbours even on a bend.
  // The texture can roll inside the wake while the long axis stays aligned with the road.
  vec3 upV = viewMatrix[ 1 ].xyz;
  vec2 axis = ( mat3( viewMatrix ) * vec3( iTrail.x, 0.0, iTrail.y ) ).xy;
  float trail = step( 0.0001, dot( iTrail, iTrail ) );
  q -= 0.27 * trail * upV.xy * dot( q, upV.xy );
  q += axis * dot( q, axis ) / max( r * length( axis ), 0.0001 );
  vec4 mvC = viewMatrix * vec4( C, 1.0 );
  vec4 mvPosition = mvC + vec4( q * r, 0.0, 0.0 );
  gl_Position = projectionMatrix * mvPosition;
  // (billboard: one depth for the whole quad) fade near the lens, and fade puffs that swallow the camera: their
  // screen radius (in half screen heights) beyond ~1 only adds a flat veil and full-screen overdraw
  float depth = -mvC.z;
  float rN = r * projectionMatrix[ 1 ][ 1 ] / max( depth, 1e-3 );
  float vis = smoothstep( uNearFade.x, uNearFade.y, depth ) * ( 1.0 - smoothstep( 1.0, 2.4, rN ) );
  // an invisible quad is moved outside the clip volume: no fragments at all
  if ( iColor.a * vis < 0.002 ) gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
  // world-space corner (camera right/up are the rows of the view matrix)
  vec3 camR = vec3( viewMatrix[ 0 ][ 0 ], viewMatrix[ 1 ][ 0 ], viewMatrix[ 2 ][ 0 ] );
  vec3 camU = vec3( viewMatrix[ 0 ][ 1 ], viewMatrix[ 1 ][ 1 ], viewMatrix[ 2 ][ 1 ] );
  vec3 W = C + ( camR * q.x + camU * q.y ) * r;
  vGround = W.y - iMisc.y;
  vSoft = max( r * 0.55, 0.02 );
  // Diffuse skylight dominates thin suspended dust. Keep only a slight shading gradient.
  vec3 V = normalize( -mvC.xyz );
  vec3 N = normalize( vec3( q * 0.08, 0.0 ) + V * 0.35 + upV * 0.8 );
  vec3 E = fxIrradiance( mvC.xyz + vec3( q * r * 0.5, 0.0 ), C + ( W - C ) * 0.5 + vec3( 0.0, 0.03, 0.0 ), N, V, 0.7, iMisc.w );
  vColor = vec4( iColor.rgb * E * RECIPROCAL_PI, iColor.a * vis );
  float tile = iMisc.z;
  vUv = ( position.xy * 0.5 + 0.5 ) * 0.5 + vec2( mod( tile, 2.0 ), floor( tile * 0.5 ) ) * 0.5;
}
`;

const PUFF_FRAG = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
uniform sampler2D uTex;
varying vec2 vUv;
varying vec4 vColor;
varying float vGround;
varying float vSoft;
void main() {
  #include <logdepthbuf_fragment>
  float d = texture2D( uTex, vUv ).r;
  float a = vColor.a * d;
  a *= smoothstep( 0.0, vSoft, vGround );
  if ( a < 0.002 ) discard;
  // denser parts self-shadow a little
  vec3 col = vColor.rgb * ( 1.03 - 0.10 * d );
  gl_FragColor = vec4( col, a );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

const SPRITE_VERT = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
${LIGHTS_GLSL}
attribute vec4 iPosSize;   // world xyz, radius
attribute vec4 iVel;       // world velocity, type + pattern seed (0 soil speck, 1 droplet, 2 grain parcel, 3 water sheet)
attribute vec4 iColor;     // albedo, opacity
uniform float uShutter;
uniform float uTime;
uniform float uPixelScale; // projection[1][1] * viewport height / 2
uniform vec3 uCamVel;      // camera velocity (world, m/s): motion blur is relative to the (chasing) camera
varying vec2 vQ;
varying vec4 vColor;
varying vec3 vMisc;        // x: 0 speck / drop, 1 grain parcel, 2 sheet; y: pattern seed; z: grain pattern contrast
void main() {
  vec3 P = iPosSize.xyz;
  float s = iPosSize.w;
  float typ = floor( iVel.w + 1e-3 );
  float seed = iVel.w - typ;
  float drop = typ == 1.0 ? 1.0 : 0.0;
  float water = ( typ == 1.0 || typ == 3.0 ) ? 1.0 : 0.0;
  // streak length (motion blur) per kind: spray sheets smear into short arcs (~1/85 s of flight, not long rods)
  vec3 D = ( iVel.xyz - uCamVel ) * ( uShutter * ( typ == 3.0 ? 2.6 : typ == 2.0 ? 1.4 : 1.0 ) );
  vec4 mv0 = viewMatrix * vec4( P - D, 1.0 );
  vec4 mv1 = viewMatrix * vec4( P, 1.0 );
  float z = max( -mv1.z, 0.05 );
  // keep at least ~1.2 px wide; fade instead of shrinking further (avoids sub-pixel shimmer)
  float px = s * uPixelScale / z;
  float k = max( 1.0, ( 1.2 + 0.4 * drop ) / max( px, 1e-4 ) );
  float sw = s * k;
  // specks, parcels and sheets fade with their covered area; water drops are glints (fade slower)
  float alpha = iColor.a / mix( k * k, k, drop );
  vec2 axis = mv1.xy - mv0.xy;
  float len = length( axis );
  vec2 dir = len > 1e-6 ? axis / len : vec2( 0.0, 1.0 );
  vec2 perp = vec2( -dir.y, dir.x );
  float t = position.x * 0.5 + 0.5;
  vec4 mv = mix( mv0, mv1, t );
  mv.xy += dir * position.x * sw + perp * position.y * sw;
  // energy conserving streaks
  alpha *= sw / ( sw + len * 0.5 );
  // big soft spray must not smear over the lens when it flies at the camera
  if ( typ >= 2.0 ) alpha *= smoothstep( 0.12, 0.5, z );
  gl_Position = projectionMatrix * mv;
  vec4 mvPosition = mv;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
  vec3 V = normalize( -mv1.xyz );
  vec3 N = normalize( vec3( position.xy * 0.7, 0.0 ) + V );
  // Soil scatters like a dusty surface (a little forward glow when back-lit). Muddy water is mostly transparent:
  // its diffuse part is only the suspended silt (mud-tan instance albedo, low for single drops; hardly any forward
  // scattering), and what makes it read as water is a thin Fresnel sheen of the sky it mirrors (sphere average
  // ~6 %) and the odd glint of the sun. The night sky is dark and the moon dim, so night spray stays dark unless a
  // lamp or headlight catches it.
  vec3 E = fxIrradiance( mv1.xyz, P, N, V, 0.4, mix( 0.25, 0.1, water ) );
  vec3 col = iColor.rgb * E * RECIPROCAL_PI;
  if ( water > 0.5 ) {
    col += fxSkyRadiance() * ( drop > 0.5 ? 0.06 : 0.08 );
    if ( drop > 0.5 ) {
      // a drop wobbles as it flies: now and then (re-rolled ~15 times a second) a facet mirrors the sun / moon at the
      // camera. Fresnel makes the glint far stronger when looking towards the light.
      vec3 Hs = normalize( fxSunL + V );
      float Fs = 0.02 + 0.98 * pow( 1.0 - clamp( dot( fxSunL, Hs ), 0.0, 1.0 ), 5.0 );
      float hs = fract( sin( dot( vec2( seed * 91.7, mod( floor( uTime * 15.0 + seed * 13.0 ), 251.0 ) ), vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
      col += fxSunLit * ( step( 0.95, hs ) * ( 0.3 + 3.0 * Fs ) );
    }
  }
  vColor = vec4( col, alpha );
  vQ = position.xy;
  // grains are ~2 px per pattern cell at full contrast: blend them into an even haze before they alias
  vMisc = vec3( max( typ - 1.0, 0.0 ), seed, smoothstep( 1.5, 4.0, px * k / 2.3 ) );
}
`;

const SPRITE_FRAG = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
varying vec2 vQ;
varying vec4 vColor;
varying vec3 vMisc;
vec2 fxHash22( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * vec3( 0.1031, 0.1030, 0.0973 ) );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.xx + p3.yz ) * p3.zy );
}
// one round grain per cell of a jittered grid, random radius in [rmin, rmax] (cell units)
float fxGrains( vec2 p, float rmin, float rmax ) {
  vec2 c = floor( p );
  vec2 h = fxHash22( c );
  float r = mix( rmin, rmax, fract( h.x * 7.13 + h.y * 3.71 ) );
  vec2 o = r + ( 1.0 - 2.0 * r ) * h;
  return 1.0 - smoothstep( r * 0.5, r, length( p - c - o ) );
}
void main() {
  #include <logdepthbuf_fragment>
  float d = length( vQ );
  float a;
  vec3 col = vColor.rgb;
  if ( vMisc.x < 0.5 ) {
    a = vColor.a * ( 1.0 - smoothstep( 0.55, 1.0, d ) );
  } else if ( vMisc.x < 1.5 ) {
    // a parcel of fine soil: loose grains (smeared along the motion like the streak) in a thin haze of finer stuff
    vec2 o = vec2( 61.0, 113.0 ) * vMisc.y;
    float gr = max( fxGrains( vQ * 2.3 + o, 0.16, 0.34 ), 0.8 * fxGrains( vQ * 3.7 + o.yx + 7.0, 0.12, 0.3 ) );
    gr = mix( 0.45, gr, vMisc.z );
    a = vColor.a * ( 1.0 - smoothstep( 0.3, 1.0, d ) ) * ( 0.16 + 0.84 * gr );
    // the haze of fines scatters light (looks paler), the grains are solid soil and shade each other
    col *= mix( 1.25, 0.8, gr );
  } else {
    // a translucent sheet of muddy spray, smeared a little along its motion: soft edges and tapered ends (no hard
    // rods), a faint streakiness where it breaks up into ligaments
    float fil = 0.5 + 0.5 * sin( ( vQ.y * 2.2 + vMisc.y * 2.0 ) * 3.14159 );
    fil = mix( 0.5, fil * fil, vMisc.z );
    float env = ( 1.0 - smoothstep( 0.1, 1.0, abs( vQ.y ) ) ) * ( 1.0 - smoothstep( 0.15, 1.0, abs( vQ.x ) ) );
    a = vColor.a * env * ( 0.55 + 0.45 * fil );
    col *= 0.92 + 0.16 * fil;
  }
  if ( a < 0.004 ) discard;
  gl_FragColor = vec4( col, a );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

function baseUniforms(extra: Record<string, THREE.IUniform>): Record<string, THREE.IUniform> {
  return THREE.UniformsUtils.merge([THREE.UniformsLib.lights, THREE.UniformsLib.fog, { uEnvIrr: { value: new THREE.Vector3() } }, extra]);
}

export function makePuffMaterial(tex: THREE.Texture): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    uniforms: baseUniforms({ uTex: { value: null }, uNearFade: { value: new THREE.Vector2(0.06, 0.45) } }),
    vertexShader: PUFF_VERT,
    fragmentShader: PUFF_FRAG,
    lights: true,
    fog: true,
    transparent: true,
    depthWrite: false,
  });
  m.uniforms.uTex.value = tex;
  m.name = 'fx-puff';
  return m;
}

export function makeSpriteMaterial(): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    uniforms: baseUniforms({ uShutter: { value: 1 / 220 }, uTime: { value: 0 }, uPixelScale: { value: 600 }, uCamVel: { value: new THREE.Vector3() } }),
    vertexShader: SPRITE_VERT,
    fragmentShader: SPRITE_FRAG,
    lights: true,
    fog: true,
    transparent: true,
    depthWrite: false,
  });
  m.name = 'fx-sprite';
  return m;
}

/** Unit quad in [-1, 1]^2 for instanced billboards. */
export function makeQuad(): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}
