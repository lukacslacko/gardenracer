// Replaces three's r187 PCF shadow filter (5 Vogel-disk taps rotated by interleaved gradient noise — grainy without
// TAA) with a smooth, noise-free tent filter built from 9 hardware-PCF taps ("optimized PCF", The Witness /
// Unity 5x5 tent). shadow.radius widens the kernel (1 = crisp 5x5-texel tent, 2 = ~twice as soft).
// Must run before any material is compiled; RenderPipeline's constructor calls it. Owner: lighting-post.
import * as THREE from 'three';

const TENT_PCF = /* glsl */ `
		float getShadow( sampler2DShadow shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {

			float shadow = 1.0;

			shadowCoord.xyz /= shadowCoord.w;

			#ifdef USE_REVERSED_DEPTH_BUFFER

				shadowCoord.z -= shadowBias;

			#else

				shadowCoord.z += shadowBias;

			#endif

			bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
			bool frustumTest = inFrustum && shadowCoord.z <= 1.0;

			if ( frustumTest ) {

				// 5x5 tent filter from 9 bilinear PCF taps, optionally stretched by shadowRadius
				float k = max( shadowRadius * 0.5, 1.0 );
				vec2 size = shadowMapSize / k;
				vec2 inv = 1.0 / size;
				vec2 uv = shadowCoord.xy * size;
				vec2 base = floor( uv + 0.5 );
				float s = uv.x + 0.5 - base.x;
				float t = uv.y + 0.5 - base.y;
				base = ( base - 0.5 ) * inv;
				float uw0 = 4.0 - 3.0 * s;
				float uw2 = 1.0 + 3.0 * s;
				float u0 = ( 3.0 - 2.0 * s ) / uw0 - 2.0;
				float u1 = ( 3.0 + s ) / 7.0;
				float u2 = s / uw2 + 2.0;
				float vw0 = 4.0 - 3.0 * t;
				float vw2 = 1.0 + 3.0 * t;
				float v0 = ( 3.0 - 2.0 * t ) / vw0 - 2.0;
				float v1 = ( 3.0 + t ) / 7.0;
				float v2 = t / vw2 + 2.0;
				float z = shadowCoord.z;
				shadow = uw0 * vw0 * texture( shadowMap, vec3( base + vec2( u0, v0 ) * inv, z ) )
					+ 7.0 * vw0 * texture( shadowMap, vec3( base + vec2( u1, v0 ) * inv, z ) )
					+ uw2 * vw0 * texture( shadowMap, vec3( base + vec2( u2, v0 ) * inv, z ) )
					+ uw0 * 7.0 * texture( shadowMap, vec3( base + vec2( u0, v1 ) * inv, z ) )
					+ 49.0 * texture( shadowMap, vec3( base + vec2( u1, v1 ) * inv, z ) )
					+ uw2 * 7.0 * texture( shadowMap, vec3( base + vec2( u2, v1 ) * inv, z ) )
					+ uw0 * vw2 * texture( shadowMap, vec3( base + vec2( u0, v2 ) * inv, z ) )
					+ 7.0 * vw2 * texture( shadowMap, vec3( base + vec2( u1, v2 ) * inv, z ) )
					+ uw2 * vw2 * texture( shadowMap, vec3( base + vec2( u2, v2 ) * inv, z ) );
				shadow *= 1.0 / 144.0;

			}

			return mix( 1.0, shadow, shadowIntensity );

		}
`;

let installed = false;

/** Patch THREE.ShaderChunk.shadowmap_pars_fragment. Returns false if three's chunk layout was not recognised. */
export function installShadowFilter(): boolean {
  if (installed) return true;
  const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
  const src = chunks.shadowmap_pars_fragment;
  const head = 'float getShadow( sampler2DShadow shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {';
  const start = src.indexOf(head);
  if (start < 0) return false;
  const endMarker = 'return mix( 1.0, shadow, shadowIntensity );';
  const end = src.indexOf(endMarker, start);
  if (end < 0) return false;
  const close = src.indexOf('}', end + endMarker.length);
  if (close < 0) return false;
  // find the beginning of the line holding `head` so indentation stays tidy
  const lineStart = src.lastIndexOf('\n', start) + 1;
  chunks.shadowmap_pars_fragment = src.slice(0, lineStart) + TENT_PCF + src.slice(close + 1);
  installed = true;
  return true;
}
