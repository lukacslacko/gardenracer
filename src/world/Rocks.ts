// Boulders: noise-displaced, half-buried, triplanar stone texture with lichen; moss on upward faces and AO in
// crevices baked to vertex colours. The footprint at ground level matches the obstacle's collision radius.
// Owner: garden agent.
import * as THREE from 'three';
import { rng } from '../core/math';
import type { Obstacle } from './layout';
import type { GeoBuilder } from './geoBuilder';
import type { HeightSource } from './gardenShared';

/** cheap 3D value-noise fbm (init only) */
function n3(x: number, y: number, z: number, seed: number): number {
  const h = (i: number, j: number, k: number) => {
    let t = (i * 374761393 + j * 668265263 + k * 1440662683 + seed * 1013904223) | 0;
    t = Math.imul(t ^ (t >>> 13), 1274126177);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
  const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
  const ux = x - fx, uy = y - fy, uz = z - fz;
  const sx = ux * ux * (3 - 2 * ux), sy = uy * uy * (3 - 2 * uy), sz = uz * uz * (3 - 2 * uz);
  let r = 0;
  for (let k = 0; k < 2; k++) for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
    const w = (i ? sx : 1 - sx) * (j ? sy : 1 - sy) * (k ? sz : 1 - sz);
    r += w * h(fx + i, fy + j, fz + k);
  }
  return r * 2 - 1;
}

function fbm3(x: number, y: number, z: number, seed: number, oct: number): number {
  let s = 0, a = 0.5, f = 1, nn = 0;
  for (let o = 0; o < oct; o++) {
    s += a * n3(x * f, y * f, z * f, seed + o * 31);
    nn += a;
    a *= 0.5;
    f *= 2.1;
  }
  return s / nn;
}

export function buildRock(o: Obstacle, g: GeoBuilder, ground: HeightSource): void {
  const r = rng(o.variant * 991 + 3);
  const seed = o.variant * 17 + 5;
  const geo = new THREE.IcosahedronGeometry(1, 12);
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const P: THREE.Vector3[] = [];
  const disp: number[] = [];
  const v = new THREE.Vector3();
  // stretch + displacement in unit space
  const sx = 1 + r() * 0.25, sz = 0.8 + r() * 0.2;
  const rotY = r() * Math.PI * 2;
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const big = fbm3(v.x * 1.2, v.y * 1.2, v.z * 1.2, seed, 3);
    const det = fbm3(v.x * 4.5, v.y * 4.5, v.z * 4.5, seed + 9, 4);
    // a couple of flat facets (fractured faces)
    let k = 1 + big * 0.28 + det * 0.07;
    const facet = Math.max(0, v.dot(new THREE.Vector3(0.4, 0.6, 0.3).normalize()) - 0.55);
    k -= facet * 0.6;
    disp.push(k);
    const p = v.clone().multiplyScalar(k);
    p.x *= sx;
    p.z *= sz;
    P.push(p);
  }
  // measure the unit rock: horizontal radius around the "ground" cut and height
  const cut = -0.25; // bury the lower part
  let maxR = 0, maxY = -1;
  for (const p of P) {
    if (p.y > cut - 0.05) maxR = Math.max(maxR, Math.hypot(p.x, p.z));
    maxY = Math.max(maxY, p.y);
  }
  const sH = o.radius / maxR;
  const sV = o.height / (maxY - cut);
  const gy = ground.heightAt(o.x, o.z);
  const cosY = Math.cos(rotY), sinY = Math.sin(rotY);
  // transform to world
  const W: THREE.Vector3[] = P.map((p) => {
    const x = p.x * sH, z = p.z * sH;
    return new THREE.Vector3(o.x + x * cosY - z * sinY, gy + (p.y - cut) * sV - 0.02, o.z + x * sinY + z * cosY);
  });
  // normals from the displaced mesh
  const idx = geo.getIndex();
  const tris: number[] = [];
  if (idx) for (let i = 0; i < idx.count; i++) tris.push(idx.getX(i));
  else for (let i = 0; i < n; i++) tris.push(i);
  // IcosahedronGeometry is non-indexed: weld identical positions for smooth normals
  const key = (p: THREE.Vector3) => `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)},${Math.round(p.z * 1e4)}`;
  const weld = new Map<string, number>();
  const remap: number[] = [];
  const uniq: number[] = [];
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, i);
    const kk = key(v);
    let id = weld.get(kk);
    if (id === undefined) {
      id = uniq.length;
      weld.set(kk, id);
      uniq.push(i);
    }
    remap.push(id);
  }
  const N = uniq.map(() => new THREE.Vector3());
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), fnrm = new THREE.Vector3();
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    e1.subVectors(W[b], W[a]);
    e2.subVectors(W[c], W[a]);
    fnrm.crossVectors(e1, e2);
    N[remap[a]].add(fnrm);
    N[remap[b]].add(fnrm);
    N[remap[c]].add(fnrm);
  }
  for (const nn of N) nn.normalize();
  // average displacement per welded vertex for cavity AO
  const base = g.vertexCount;
  const moss = new THREE.Color().setRGB(0.18, 0.25, 0.07);
  const stone = new THREE.Color(1, 1, 1);
  const c = new THREE.Color();
  for (let i = 0; i < uniq.length; i++) {
    const src = uniq[i];
    const p = W[src];
    const nn = N[i];
    const k = disp[src];
    const cavity = THREE.MathUtils.clamp(0.75 + (k - 1) * 1.8, 0.35, 1.1);
    const h01 = (p.y - gy) / o.height;
    const ground01 = THREE.MathUtils.smoothstep(h01, 0.0, 0.25);
    const mossAmt = THREE.MathUtils.clamp((nn.y - 0.45) * 2.2, 0, 1) * (0.5 + 0.5 * fbm3(p.x * 3, p.y * 3, p.z * 3, seed + 3, 3)) +
      (1 - ground01) * 0.35 * Math.max(0, -nn.z + 0.3);
    c.copy(stone).lerp(moss, THREE.MathUtils.clamp(mossAmt, 0, 0.85));
    c.multiplyScalar(cavity * (0.55 + 0.45 * ground01));
    g.setColor(c);
    g.setSway(0, 0, -1, 0);
    g.v(p.x, p.y, p.z, nn.x, nn.y, nn.z, 0, 0);
  }
  for (let t = 0; t < tris.length; t += 3) {
    g.tri(base + remap[tris[t]], base + remap[tris[t + 1]], base + remap[tris[t + 2]]);
  }
  geo.dispose();
}

/** Triplanar mapping patch for the rock material (world-space, tile size in metres). */
export const ROCK_TRIPLANAR = {
  vertexPars: 'varying vec3 vRockW; varying vec3 vRockN;',
  vertexMain: 'vRockW = (modelMatrix * vec4(transformed, 1.0)).xyz; vRockN = normalize(mat3(modelMatrix) * objectNormal);',
  fragmentPars: /* glsl */ `
varying vec3 vRockW; varying vec3 vRockN;
uniform sampler2D uRockMap; uniform sampler2D uRockNormal; uniform sampler2D uRockOrm;
vec3 triW(vec3 n) { vec3 w = pow(abs(n), vec3(4.0)); return w / (w.x + w.y + w.z); }
vec4 tri(sampler2D t, vec3 p, vec3 w) {
  return texture2D(t, p.zy) * w.x + texture2D(t, p.xz) * w.y + texture2D(t, p.xy) * w.z;
}`,
};
