// Static, non-deformable ground around the garden (the neighbours' lawns), out to ~80 m beyond the fence.
// Owner: terrain-render. The same formula exists on the CPU (scenery placement) and the GPU (terrain vertex shader),
// so anything placed with surroundHeightAt() sits exactly on the rendered ground.
//
// Inside the garden rectangle the live GroundSim height is authoritative. Outside, the height starts at the grid's
// edge height (clamped sample of the live field, so the seam always matches, even after deformation) and blends
// over SURROUND_BLEND metres into a gentle analytic undulation (|h| < ~0.12 m).
import { WORLD } from '../core/config';
import { smoothstep } from '../core/math';
import type { GroundSim } from './GroundSim';

/** Distance (m) over which the outside ground blends from the fence-edge height to the free undulation. */
export const SURROUND_BLEND = 4.0;
/** How far beyond the fence the rendered ground extends (m). */
export const SURROUND_EXTENT = 82;

/** Free undulation of the surroundings (no dependence on the garden). Sum of sines: identical on CPU and GPU. */
export function surroundFreeHeight(x: number, z: number): number {
  return (
    0.06 * Math.sin(0.11 * x + 0.7) * Math.sin(0.13 * z - 0.4) +
    0.04 * Math.sin(0.23 * x + 0.31 * z + 1.9) +
    0.02 * Math.sin(0.41 * x - 0.37 * z + 0.3)
  );
}

/** Distance (m) from (x, z) to the garden rectangle (0 inside). */
export function distanceOutsideGarden(x: number, z: number): number {
  const dx = Math.max(WORLD.minX - x, 0, x - WORLD.maxX);
  const dz = Math.max(WORLD.minZ - z, 0, z - WORLD.maxZ);
  return Math.hypot(dx, dz);
}

/**
 * Rendered ground height anywhere (m): the live garden inside the fence, the static surroundings outside.
 * Use this to place scenery beyond the fence.
 */
export function surroundHeightAt(ground: GroundSim, x: number, z: number): number {
  const cx = Math.min(Math.max(x, WORLD.minX), WORLD.maxX);
  const cz = Math.min(Math.max(z, WORLD.minZ), WORLD.maxZ);
  const edge = ground.heightAt(cx, cz);
  const d = distanceOutsideGarden(x, z);
  if (d <= 0) return edge;
  return edge + (surroundFreeHeight(x, z) - edge) * smoothstep(0, SURROUND_BLEND, d);
}

/** GLSL twin of surroundFreeHeight / the blend (needs GROUND_GLSL for groundHeight). */
export const SURROUND_GLSL = /* glsl */ `
float surroundFreeHeight(vec2 p) {
  return 0.06 * sin(0.11 * p.x + 0.7) * sin(0.13 * p.y - 0.4)
       + 0.04 * sin(0.23 * p.x + 0.31 * p.y + 1.9)
       + 0.02 * sin(0.41 * p.x - 0.37 * p.y + 0.3);
}
vec2 surroundFreeGrad(vec2 p) {
  float gx = 0.06 * 0.11 * cos(0.11 * p.x + 0.7) * sin(0.13 * p.y - 0.4)
           + 0.04 * 0.23 * cos(0.23 * p.x + 0.31 * p.y + 1.9)
           + 0.02 * 0.41 * cos(0.41 * p.x - 0.37 * p.y + 0.3);
  float gz = 0.06 * 0.13 * sin(0.11 * p.x + 0.7) * cos(0.13 * p.y - 0.4)
           + 0.04 * 0.31 * cos(0.23 * p.x + 0.31 * p.y + 1.9)
           - 0.02 * 0.37 * cos(0.41 * p.x - 0.37 * p.y + 0.3);
  return vec2(gx, gz);
}
float gardenOutsideDist(vec2 p) {
  vec2 d = max(max(uGroundMin - p, p - (uGroundMin + uGroundSize)), vec2(0.0));
  return length(d);
}
`;
