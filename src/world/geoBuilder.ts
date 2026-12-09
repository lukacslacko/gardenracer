// Minimal geometry accumulator used to merge many small procedural parts into few draw calls.
// All parts carry position, normal, uv, colour and the aSway attribute (see gardenShared.ts).
// Owner: garden agent.
import * as THREE from 'three';

const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _nm = new THREE.Matrix3();

export class GeoBuilder {
  readonly p: number[] = [];
  readonly n: number[] = [];
  readonly uv: number[] = [];
  readonly c: number[] = [];
  readonly s: number[] = [];
  readonly idx: number[] = [];
  /** current vertex colour (linear) */
  color: [number, number, number] = [1, 1, 1];
  /** current sway attribute */
  sway: [number, number, number, number] = [0, 0, -1, 0];

  get vertexCount(): number {
    return this.p.length / 3;
  }

  setColor(c: THREE.Color | [number, number, number], mul = 1): this {
    if (Array.isArray(c)) this.color = [c[0] * mul, c[1] * mul, c[2] * mul];
    else this.color = [c.r * mul, c.g * mul, c.b * mul];
    return this;
  }

  setSway(bend: number, phase: number, shake: number, flutter: number): this {
    this.sway = [bend, phase, shake, flutter];
    return this;
  }

  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, w: number): number {
    const i = this.p.length / 3;
    this.p.push(x, y, z);
    this.n.push(nx, ny, nz);
    this.uv.push(u, w);
    this.c.push(this.color[0], this.color[1], this.color[2]);
    this.s.push(this.sway[0], this.sway[1], this.sway[2], this.sway[3]);
    return i;
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  /**
   * Axis-aligned box (centre origin) transformed by `m`. UVs are in metres / uvScale with the grain (v) running
   * along local Y on the four side faces; top/bottom faces map local X/Z. uvOff shifts per part for variety.
   */
  box(m: THREE.Matrix4, sx: number, sy: number, sz: number, uvScaleU = 1, uvScaleV = uvScaleU, uvOffU = 0, uvOffV = 0, skipBottom = false): void {
    const hx = sx / 2, hy = sy / 2, hz = sz / 2;
    _nm.getNormalMatrix(m);
    // face: normal, u axis, v axis (all local), u extent, v extent
    const faces: Array<[number[], number[], number[]]> = [
      [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
      [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
      [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
      [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
      [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
      [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    ];
    for (let f = 0; f < 6; f++) {
      if (skipBottom && f === 5) continue;
      const [N, U, V] = faces[f];
      const ext = [hx, hy, hz];
      const cx = N[0] * hx, cy = N[1] * hy, cz = N[2] * hz;
      const ue = Math.abs(U[0]) * ext[0] + Math.abs(U[1]) * ext[1] + Math.abs(U[2]) * ext[2];
      const ve = Math.abs(V[0]) * ext[0] + Math.abs(V[1]) * ext[1] + Math.abs(V[2]) * ext[2];
      _n.set(N[0], N[1], N[2]).applyMatrix3(_nm).normalize();
      const base = this.p.length / 3;
      for (let k = 0; k < 4; k++) {
        const su = k === 0 || k === 3 ? -1 : 1;
        const sv = k < 2 ? -1 : 1;
        _v.set(cx + U[0] * ue * su + V[0] * ve * sv, cy + U[1] * ue * su + V[1] * ve * sv, cz + U[2] * ue * su + V[2] * ve * sv);
        // uv in metres along the face axes, using the true local coordinate so adjacent faces line up
        const lu = _v.x * U[0] + _v.y * U[1] + _v.z * U[2];
        const lv = _v.x * V[0] + _v.y * V[1] + _v.z * V[2];
        _v.applyMatrix4(m);
        this.v(_v.x, _v.y, _v.z, _n.x, _n.y, _n.z, lu / uvScaleU + uvOffU, lv / uvScaleV + uvOffV);
      }
      this.quad(base, base + 1, base + 2, base + 3);
    }
  }

  /** Append an indexed/non-indexed BufferGeometry (needs position + normal; uv optional) transformed by m. */
  addGeometry(g: THREE.BufferGeometry, m: THREE.Matrix4, uvScale = 1, uvOffU = 0, uvOffV = 0): void {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const nor = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const uva = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
    _nm.getNormalMatrix(m);
    const base = this.p.length / 3;
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(m);
      if (nor) _n.fromBufferAttribute(nor, i).applyMatrix3(_nm).normalize();
      else _n.set(0, 1, 0);
      const u = uva ? uva.getX(i) * uvScale + uvOffU : 0;
      const w = uva ? uva.getY(i) * uvScale + uvOffV : 0;
      this.v(_v.x, _v.y, _v.z, _n.x, _n.y, _n.z, u, w);
    }
    const index = g.getIndex();
    if (index) for (let i = 0; i < index.count; i++) this.idx.push(base + index.getX(i));
    else for (let i = 0; i < pos.count; i++) this.idx.push(base + i);
  }

  /**
   * Tube along a polyline with per-point radius. Uses parallel-transport frames. uScale = texture repeats around,
   * vPerMetre = texture repeats per metre of length. `sways`: per-point bend weight.
   */
  tube(
    pts: THREE.Vector3[], radii: number[], radial: number, uRepeats: number, vPerMetre: number,
    bends: number[] | null, capEnd = true, vStart = 0, radialNoise?: (ring: number, a: number) => number,
  ): void {
    const n = pts.length;
    if (n < 2) return;
    const T = new THREE.Vector3();
    const N = new THREE.Vector3();
    const B = new THREE.Vector3();
    const tmp = new THREE.Vector3();
    // initial frame
    T.subVectors(pts[1], pts[0]).normalize();
    tmp.set(0, 1, 0);
    if (Math.abs(T.y) > 0.9) tmp.set(1, 0, 0);
    N.crossVectors(T, tmp).normalize();
    B.crossVectors(T, N).normalize();
    let vAcc = vStart;
    const prevT = T.clone();
    const ringStart: number[] = [];
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        vAcc += pts[i].distanceTo(pts[i - 1]) * vPerMetre;
        // tangent at i
        if (i < n - 1) T.subVectors(pts[i + 1], pts[i - 1]).normalize();
        else T.subVectors(pts[i], pts[i - 1]).normalize();
        // parallel transport N
        const axis = tmp.crossVectors(prevT, T);
        const sl = axis.length();
        if (sl > 1e-6) {
          axis.divideScalar(sl);
          const ang = Math.acos(THREE.MathUtils.clamp(prevT.dot(T), -1, 1));
          N.applyAxisAngle(axis, ang);
        }
        N.sub(tmp.copy(T).multiplyScalar(N.dot(T))).normalize();
        B.crossVectors(T, N).normalize();
        prevT.copy(T);
      } else if (n > 1) {
        T.subVectors(pts[1], pts[0]).normalize();
      }
      if (bends) this.sway[0] = bends[i];
      ringStart.push(this.p.length / 3);
      const r = radii[i];
      for (let k = 0; k <= radial; k++) {
        const a = (k / radial) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const rr = radialNoise ? r * radialNoise(i, a) : r;
        const nx = N.x * ca + B.x * sa, ny = N.y * ca + B.y * sa, nz = N.z * ca + B.z * sa;
        this.v(pts[i].x + nx * rr, pts[i].y + ny * rr, pts[i].z + nz * rr, nx, ny, nz, (k / radial) * uRepeats, vAcc);
      }
    }
    for (let i = 0; i < n - 1; i++) {
      const a0 = ringStart[i], a1 = ringStart[i + 1];
      for (let k = 0; k < radial; k++) {
        this.quad(a0 + k, a0 + k + 1, a1 + k + 1, a1 + k);
      }
    }
    if (capEnd && radii[n - 1] > 0.012) {
      // simple cone cap to close thick branch ends
      const last = pts[n - 1];
      tmp.subVectors(pts[n - 1], pts[n - 2]).normalize();
      if (bends) this.sway[0] = bends[n - 1];
      const tip = this.v(last.x + tmp.x * radii[n - 1] * 0.6, last.y + tmp.y * radii[n - 1] * 0.6, last.z + tmp.z * radii[n - 1] * 0.6, tmp.x, tmp.y, tmp.z, 0.5, vAcc + 0.05);
      const a0 = ringStart[n - 1];
      for (let k = 0; k < radial; k++) this.tri(a0 + k, a0 + k + 1, tip);
    }
  }

  /**
   * A new builder holding only the triangles whose centroid passes `keep` (e.g. a cheap shadow-caster proxy for the
   * part of a merged mesh near a light). Vertices are re-indexed; attributes are copied unchanged.
   */
  subset(keep: (x: number, y: number, z: number) => boolean): GeoBuilder {
    const out = new GeoBuilder();
    const map = new Int32Array(this.p.length / 3).fill(-1);
    const P = this.p, idx = this.idx;
    const take = (v: number): number => {
      let m = map[v];
      if (m >= 0) return m;
      m = out.p.length / 3;
      map[v] = m;
      out.p.push(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]);
      out.n.push(this.n[v * 3], this.n[v * 3 + 1], this.n[v * 3 + 2]);
      out.uv.push(this.uv[v * 2], this.uv[v * 2 + 1]);
      out.c.push(this.c[v * 3], this.c[v * 3 + 1], this.c[v * 3 + 2]);
      out.s.push(this.s[v * 4], this.s[v * 4 + 1], this.s[v * 4 + 2], this.s[v * 4 + 3]);
      return m;
    };
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const x = (P[a * 3] + P[b * 3] + P[c * 3]) / 3;
      const y = (P[a * 3 + 1] + P[b * 3 + 1] + P[c * 3 + 1]) / 3;
      const z = (P[a * 3 + 2] + P[b * 3 + 2] + P[c * 3 + 2]) / 3;
      if (!keep(x, y, z)) continue;
      out.idx.push(take(a), take(b), take(c));
    }
    return out;
  }

  build(withSway = true): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (withSway) g.setAttribute('aSway', new THREE.Float32BufferAttribute(this.s, 4));
    const nv = this.p.length / 3;
    g.setIndex(nv > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Add an aSway attribute with constant values (for meshes built with stock three.js geometries). */
export function addConstSway(g: THREE.BufferGeometry, bend = 0, phase = 0, shake = -1, flutter = 0): THREE.BufferGeometry {
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    a[i * 4] = bend;
    a[i * 4 + 1] = phase;
    a[i * 4 + 2] = shake;
    a[i * 4 + 3] = flutter;
  }
  g.setAttribute('aSway', new THREE.BufferAttribute(a, 4));
  return g;
}

/** Merge vertices that share a position (keeps only the position attribute; returns a new indexed geometry). */
export function weldPositions(g: THREE.BufferGeometry, eps = 1e-4): THREE.BufferGeometry {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const index = g.getIndex();
  const map = new Map<string, number>();
  const out: number[] = [];
  const remap = new Uint32Array(pos.count);
  const inv = 1 / eps;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const key = `${Math.round(x * inv)},${Math.round(y * inv)},${Math.round(z * inv)}`;
    let id = map.get(key);
    if (id === undefined) {
      id = out.length / 3;
      map.set(key, id);
      out.push(x, y, z);
    }
    remap[i] = id;
  }
  const idx: number[] = [];
  if (index) for (let i = 0; i < index.count; i++) idx.push(remap[index.getX(i)]);
  else for (let i = 0; i < pos.count; i++) idx.push(remap[i]);
  const r = new THREE.BufferGeometry();
  r.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  r.setIndex(idx);
  return r;
}
