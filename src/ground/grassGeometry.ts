// Blade "patch" geometry for the instanced lawn (owner: grass).
//
// One instance = one world-aligned grass tile (GRASS_TILE metres square). The patch contains `count` blades;
// blade b's position inside the tile, its shape and colour are all derived in the vertex shader from
// (tile coordinate, blade index) hashes, so blades are stable in world space and never swim when the camera
// moves. Blade indices follow an R2 low-discrepancy sequence, so drawing only the first n blades of a patch
// (coarser LODs) still gives an evenly spread subset.
//
// Vertex layout:
//   position = (t, side, bladeIndex + (segments + 16 * row) / 256)
//     t     0 at the root .. 1 at the tip
//     side  -1 / +1 for the two edges of a segment row, 0 for the tip vertex
//     z     integer part: blade index; fractional part: the patch's segment count and this vertex's row
//           (row = segments for the tip). Exact in float32 for indices < 32768. Lets the shader shape
//           clover leaflets and daisy heads per row whatever the LOD.
//   normal   = (r2x, r2y, rank)   (NOT a normal: three would switch MeshStandardMaterial to flat shading
//              without a `normal` attribute, so the slot carries the blade's R2 sequence position in the
//              tile, computed in double precision, and its LOD rank (index / maxBladesPerTile))
import * as THREE from 'three';

/** R2 low-discrepancy sequence constants (plastic number). */
const R2X = 0.7548776662466927;
const R2Y = 0.5698402909980532;

/** World size of one grass tile (m). Tiles are aligned to integer multiples of this. */
export const GRASS_TILE = 0.5;

/** Vertices / indices per blade for a given segment count. */
export const bladeVerts = (segments: number): number => segments * 2 + 1;
export const bladeIndices = (segments: number): number => (segments - 1) * 6 + 3;

/**
 * Build an InstancedBufferGeometry holding `count` blades with `segments` quads (the last one a triangle).
 * Rows are spaced slightly denser toward the tip where blades curve most.
 */
export function buildBladePatch(count: number, segments: number, maxBlades: number): THREE.InstancedBufferGeometry {
  if (segments < 1 || segments > 15 || count > 32767) throw new Error('grass: unsupported blade patch layout');
  const vpb = bladeVerts(segments);
  const ipb = bladeIndices(segments);
  const pos = new Float32Array(count * vpb * 3);
  const nrm = new Float32Array(count * vpb * 3);
  const idx = new Uint32Array(count * ipb);
  for (let b = 0; b < count; b++) {
    const rx = (0.5 + R2X * b) % 1;
    const ry = (0.5 + R2Y * b) % 1;
    const rank = (b + 0.5) / maxBlades;
    for (let v = 0; v < vpb; v++) {
      const o = (b * vpb + v) * 3;
      nrm[o] = rx;
      nrm[o + 1] = ry;
      nrm[o + 2] = rank;
    }
  }
  const rowT: number[] = [];
  for (let k = 0; k < segments; k++) {
    const u = k / segments;
    // ease-in spacing: a little more resolution toward the tip
    rowT.push(1 - Math.pow(1 - u, 1.25));
  }
  let pv = 0;
  let pi = 0;
  for (let b = 0; b < count; b++) {
    const base = b * vpb;
    for (let k = 0; k < segments; k++) {
      const z = b + (segments + 16 * k) / 256;
      pos[pv++] = rowT[k];
      pos[pv++] = -1;
      pos[pv++] = z;
      pos[pv++] = rowT[k];
      pos[pv++] = 1;
      pos[pv++] = z;
    }
    pos[pv++] = 1;
    pos[pv++] = 0;
    pos[pv++] = b + (segments + 16 * segments) / 256;
    for (let k = 0; k < segments - 1; k++) {
      const a = base + k * 2;
      idx[pi++] = a;
      idx[pi++] = a + 1;
      idx[pi++] = a + 2;
      idx[pi++] = a + 1;
      idx[pi++] = a + 3;
      idx[pi++] = a + 2;
    }
    const a = base + (segments - 1) * 2;
    idx[pi++] = a;
    idx[pi++] = a + 1;
    idx[pi++] = a + 2;
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  // bounds are meaningless (positions are generated in the shader); culling is done per tile on the CPU
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  geo.boundingBox = new THREE.Box3(new THREE.Vector3(-1e6, -1e6, -1e6), new THREE.Vector3(1e6, 1e6, 1e6));
  return geo;
}
