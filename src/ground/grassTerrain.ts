// Optional terrain integration helpers for the 3D lawn (owner: grass).
//
// The blades fade out with distance and the terrain material is responsible for the lawn colour beyond. For a
// seamless hand-over the terrain's lawn albedo should go from a dark "thatch / soil between the blades" colour
// close to the camera (where the 3D blades cover the ground) to the blades' average appearance far away.
//
// Usage in a terrain shader (onBeforeCompile):
//   Object.assign(shader.uniforms, grass.terrainUniforms);
//   fragment: ${GRASS_TERRAIN_GLSL}   (after <common>)
//   vec3 lawn = grassLawnAlbedo(worldPos);          // linear albedo for fully grass-covered ground
//   diffuseColor.rgb = mix(soilColour, lawn, grassCover);
import * as THREE from 'three';

/** Average linear albedo of the lawn as seen from a distance (what the blades look like when they fade out). */
export const GRASS_ALBEDO_FAR = new THREE.Color(0.046, 0.118, 0.022);
/** Linear albedo of the ground between the blades near the camera (thatch, shaded soil, blade bases). */
export const GRASS_ALBEDO_UNDER = new THREE.Color(0.032, 0.06, 0.016);

export interface GrassTerrainUniforms {
  [name: string]: THREE.IUniform;
  /** x full-density radius, y density falloff exponent, z blade range (m), w enabled 0/1 */
  uGrassLod: THREE.IUniform<THREE.Vector4>;
}

export function createGrassTerrainUniforms(): GrassTerrainUniforms {
  return { uGrassLod: { value: new THREE.Vector4(2.4, 1.5, 20, 0) } };
}

const v3 = (c: THREE.Color) => `vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)})`;

/** GLSL: declares uGrassLod and grassBladeCoverage(worldPos) / grassLawnAlbedo(worldPos). Needs cameraPosition. */
export const GRASS_TERRAIN_GLSL = /* glsl */ `
uniform vec4 uGrassLod;
// 0..1: how much of grass-covered ground at worldPos is hidden by 3D blades for the current camera
float grassBladeCoverage(vec3 worldPos) {
  float d = distance(worldPos, cameraPosition);
  return uGrassLod.w * (1.0 - smoothstep(uGrassLod.z * 0.5, uGrassLod.z, d));
}
vec3 grassLawnAlbedo(vec3 worldPos) {
  return mix(${v3(GRASS_ALBEDO_FAR)}, ${v3(GRASS_ALBEDO_UNDER)}, grassBladeCoverage(worldPos));
}
`;
