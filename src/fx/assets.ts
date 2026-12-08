// Procedural particle geometry and textures (generated once at startup, no network assets).
import * as THREE from 'three';
import { hash2, noise2, rng } from '../core/math';

/** Lumpy, faceted soil clod (unit radius). Flat shaded by the material. ~80 triangles. */
export function makeClodGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, 1);
  displace(g, 0.32, 0.9, 7);
  g.deleteAttribute('uv');
  g.computeVertexNormals();
  // per-face brightness variation (crumbly, uneven soil; multiplied with the instance colour)
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  for (let f = 0; f < n / 3; f++) {
    const v = 0.78 + 0.3 * hash2(f, 17, 5) + (hash2(f, 3, 9) < 0.12 ? -0.18 : 0);
    const warm = 0.03 * (hash2(f, 7, 1) - 0.5);
    for (let k = 0; k < 3; k++) {
      const o = (f * 3 + k) * 3;
      col[o] = v + warm;
      col[o + 1] = v;
      col[o + 2] = v - warm;
    }
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

/** Rounded, slightly flattened pebble (unit radius), smooth shaded. */
export function makeStoneGeometry(): THREE.BufferGeometry {
  let g: THREE.BufferGeometry = new THREE.IcosahedronGeometry(1, 1);
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = weld(g);
  displace(g, 0.16, 1.3, 3);
  g.scale(1.05, 0.7, 0.95);
  g.computeVertexNormals();
  // mottled stone: smooth brightness variation across the pebble
  const p = g.getAttribute('position') as THREE.BufferAttribute;
  const col = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const v = 0.82 + 0.22 * (0.5 + 0.5 * noise2(p.getX(i) * 2.3 + p.getZ(i), p.getY(i) * 2.3 - p.getZ(i) * 1.7, 21));
    col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = v;
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

/** Merge identical positions into an indexed geometry (so normals can be smoothed). */
function weld(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const p = src.getAttribute('position') as THREE.BufferAttribute;
  const map = new Map<string, number>();
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const key = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
    let k = map.get(key);
    if (k === undefined) {
      k = pos.length / 3;
      pos.push(x, y, z);
      map.set(key, k);
    }
    idx.push(k);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

/** Displace vertices radially with noise keyed by the (rounded) original direction so shared corners stay welded. */
function displace(g: THREE.BufferGeometry, amp: number, freq: number, seed: number): void {
  const p = g.getAttribute('position') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize();
    const kx = Math.round(v.x * 1000);
    const ky = Math.round(v.y * 1000);
    const kz = Math.round(v.z * 1000);
    const n1 = noise2(v.x * 2.1 * freq + v.z * 1.3, v.y * 2.1 * freq - v.z * 0.7, seed);
    const n2 = hash2(kx * 7 + kz, ky * 13 - kz, seed) - 0.5;
    const s = 1 + amp * (0.75 * n1 + 0.5 * n2);
    p.setXYZ(i, v.x * s, v.y * s, v.z * s);
  }
  p.needsUpdate = true;
}

/**
 * Thin card for grass clippings and leaves: unit length along +Y (centred), unit width along X, slightly curled
 * so it catches light from different angles while tumbling. Normal ~ +Z.
 */
export function makeCardGeometry(): THREE.BufferGeometry {
  const segs = 3;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let s = 0; s <= segs; s++) {
    const t = s / segs;
    const y = t - 0.5;
    const z = 0.18 * (t - 0.5) * (t - 0.5) - 0.045;
    for (let k = 0; k < 2; k++) {
      const x = k === 0 ? -0.5 : 0.5;
      pos.push(x, y, z + (k === 0 ? 0.04 : -0.04) * Math.sin(t * Math.PI));
      uv.push(k, t);
    }
  }
  for (let s = 0; s < segs; s++) {
    const a = s * 2;
    idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Leaf / blade shape: RGB = subtle shading (mid-rib, edges), A = pointed-ellipse coverage. */
export function makeCardTexture(): THREE.DataTexture {
  const w = 32;
  const h = 64;
  const data = new Uint8Array(w * h * 4);
  for (let j = 0; j < h; j++) {
    const t = (j + 0.5) / h; // along the blade
    // pointed at both ends, widest a bit below the middle
    const half = 0.5 * Math.pow(Math.sin(Math.PI * Math.pow(t, 0.9)), 0.75);
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w - 0.5;
      const d = Math.abs(u) / Math.max(half, 1e-3);
      const a = d < 1 ? 1 : 0;
      const rib = Math.exp(-Math.pow(u / 0.045, 2)) * 0.18;
      const edge = 0.85 + 0.15 * (1 - d * d);
      const vein = 0.04 * Math.sin((t * 14 + Math.abs(u) * 10) * Math.PI);
      const shade = Math.max(0, Math.min(1, edge + rib + vein));
      const o = (j * w + i) * 4;
      data[o] = data[o + 1] = data[o + 2] = Math.round(shade * 255);
      data[o + 3] = a * 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Dust puff density atlas: 2x2 tiles of 128 px, single channel. Billowy (a few soft lumps) with fbm detail and a
 * soft round falloff to zero at the tile border.
 */
export function makePuffTexture(): THREE.DataTexture {
  const T = 128;
  const W = T * 2;
  const data = new Uint8Array(W * W);
  for (let tile = 0; tile < 4; tile++) {
    const r = rng(1234 + tile * 77);
    const lumps: Array<[number, number, number, number]> = [];
    const nl = 5 + Math.floor(r() * 4);
    for (let k = 0; k < nl; k++) {
      const a = r() * Math.PI * 2;
      const d = 0.12 + r() * 0.3;
      lumps.push([Math.cos(a) * d, Math.sin(a) * d, 0.18 + r() * 0.16, 0.5 + r() * 0.5]);
    }
    const ox = (tile % 2) * T;
    const oy = Math.floor(tile / 2) * T;
    for (let j = 0; j < T; j++) {
      for (let i = 0; i < T; i++) {
        const x = (i + 0.5) / T * 2 - 1;
        const y = (j + 0.5) / T * 2 - 1;
        const rr = Math.sqrt(x * x + y * y);
        let dens = 0.55 * Math.exp(-rr * rr * 2.2);
        for (const [lx, ly, ls, lw] of lumps) {
          const dx = x - lx;
          const dy = y - ly;
          dens += lw * 0.5 * Math.exp(-(dx * dx + dy * dy) / (ls * ls));
        }
        const n =
          0.5 * noise2(x * 3 + tile * 9, y * 3, 41) +
          0.3 * noise2(x * 7, y * 7 + tile * 5, 42) +
          0.2 * noise2(x * 15 + tile, y * 15, 43);
        dens *= 0.72 + 0.5 * n;
        const edge = 1 - smooth(0.62, 0.98, rr);
        const v = Math.max(0, Math.min(1, dens * edge * 1.15));
        data[(oy + j) * W + ox + i] = Math.round(Math.pow(v, 1.1) * 255);
      }
    }
  }
  const tex = new THREE.DataTexture(data, W, W, THREE.RedFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}
