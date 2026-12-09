// Geometry helpers for the RC car model: a skinned "batch" builder that merges many rigid parts into one
// BufferGeometry per material (one draw call each), each part bound rigidly (weight 1) to one bone, plus a few
// procedural primitive builders (lathe, rod, helix, extruded plates). Owner: car-model.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/** Per-part surface attributes for the "uber" material (vertex colour + roughness/metalness). */
export interface PartLook {
  color: THREE.ColorRepresentation;
  rough: number;
  metal: number;
  /** atlas rectangle [u0, v0, u1, v1] the part's own uv (0..1) maps into; omitted = the white texel */
  uvRect?: readonly [number, number, number, number];
}

const _m3 = new THREE.Matrix3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _c = new THREE.Color();
const _bb = new THREE.Box3();

const indexedCache = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry>();
/** Weld identical vertices of a non-indexed geometry (cuts skinning work ~3x for extrusions). */
function indexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  let r = indexedCache.get(g);
  if (!r) {
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const c = new THREE.BufferGeometry();
    for (const k of ['position', 'normal', 'uv', 'color']) {
      const a = g.getAttribute(k);
      if (a) c.setAttribute(k, a);
    }
    r = mergeVertices(c, 1e-6);
    indexedCache.set(g, r);
  }
  return r;
}

/** Atlas coordinate of a plain white texel block (see modelTextures.ts). */
export const WHITE_UV: readonly [number, number] = [0.03, 0.03];

/**
 * Accumulates rigid parts for one material. Every vertex carries skinIndex = bone index, skinWeight = (1,0,0,0).
 * Parts are given in their bone's local frame (the skeleton uses identity inverse bind matrices).
 */
export class SkinBatch {
  private pos: number[] = [];
  private nor: number[] = [];
  private uv: number[] = [];
  private col: number[] = [];
  private rm: number[] = [];
  private skin: number[] = [];
  private idx: number[] = [];
  /** triangles of small detail parts: drawn after the major ones so shadow passes can stop early (drawRange) */
  private idxMinor: number[] = [];
  private extra: number[] = [];
  private count = 0;
  /** value written to the optional per-vertex `aChan` attribute for subsequently added parts */
  extraValue = 0;
  /** force subsequently added parts into the "minor detail" set (not drawn into shadow maps) */
  minor = false;
  /** parts whose largest extent is below this (m) are minor details automatically (0 = off) */
  autoMinor = 0;
  /** index ranges of named parts (vertex start, count) — used e.g. for the dynamic springs */
  readonly ranges = new Map<string, [number, number]>();

  get vertexCount(): number {
    return this.count;
  }

  /**
   * Append a geometry. `matrix` (optional) places it within the bone frame. Mirrored matrices (det < 0) flip the
   * triangle winding automatically.
   */
  add(g: THREE.BufferGeometry, bone: number, look: PartLook | null, matrix?: THREE.Matrix4, name?: string): this {
    if (!g.index) g = indexed(g);
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const nAttr = g.getAttribute('normal') as THREE.BufferAttribute;
    const uvAttr = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
    /** optional per-vertex tint (e.g. baked cavity darkening), multiplied into the part colour */
    const tint = g.getAttribute('color') as THREE.BufferAttribute | undefined;
    const base = this.count;
    const flip = matrix ? matrix.determinant() < 0 : false;
    if (matrix) _m3.getNormalMatrix(matrix);
    if (look) _c.set(look.color);
    const rect = look?.uvRect;
    _bb.makeEmpty();
    for (let i = 0; i < p.count; i++) {
      _v.fromBufferAttribute(p, i);
      _n.fromBufferAttribute(nAttr, i);
      if (matrix) {
        _v.applyMatrix4(matrix);
        _n.applyMatrix3(_m3).normalize();
      }
      // extrusions with collinear outline points carry zero normals (their slivers would shade NaN -> bloom dots)
      if (!(_n.lengthSq() > 0.25)) _n.set(0, 1, 0);
      _bb.expandByPoint(_v);
      this.pos.push(_v.x, _v.y, _v.z);
      this.nor.push(_n.x, _n.y, _n.z);
      if (rect && uvAttr) {
        this.uv.push(rect[0] + uvAttr.getX(i) * (rect[2] - rect[0]), rect[1] + uvAttr.getY(i) * (rect[3] - rect[1]));
      } else if (uvAttr && !look) {
        this.uv.push(uvAttr.getX(i), uvAttr.getY(i));
      } else {
        this.uv.push(WHITE_UV[0], WHITE_UV[1]);
      }
      if (look) {
        if (tint) this.col.push(_c.r * tint.getX(i), _c.g * tint.getY(i), _c.b * tint.getZ(i));
        else this.col.push(_c.r, _c.g, _c.b);
        this.rm.push(look.rough, look.metal);
      } else {
        this.col.push(1, 1, 1);
        this.rm.push(0.5, 0);
      }
      this.skin.push(bone);
      this.extra.push(this.extraValue);
    }
    _bb.getSize(_n);
    const small = this.minor || (this.autoMinor > 0 && Math.max(_n.x, _n.y, _n.z) < this.autoMinor);
    const out = small ? this.idxMinor : this.idx;
    const index = g.getIndex();
    const P = this.pos;
    /** push a triangle unless it is degenerate (zero-area slivers from collinear outline points) */
    const tri = (a: number, b: number, c: number) => {
      const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
      const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
      const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      if (cx * cx + cy * cy + cz * cz < 1e-24) return;
      if (flip) out.push(a, c, b);
      else out.push(a, b, c);
    };
    if (index) {
      for (let i = 0; i < index.count; i += 3) tri(base + index.getX(i), base + index.getX(i + 1), base + index.getX(i + 2));
    } else {
      for (let i = 0; i < p.count; i += 3) tri(base + i, base + i + 1, base + i + 2);
    }
    if (name) this.ranges.set(name, [base, p.count]);
    this.count += p.count;
    return this;
  }

  build(withLook = true, withExtra = false): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    if (withExtra) g.setAttribute('aChan', new THREE.Float32BufferAttribute(this.extra, 1));
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (withLook) {
      g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
      g.setAttribute('aRM', new THREE.Float32BufferAttribute(this.rm, 2));
    }
    const n = this.count;
    const si = new Uint16Array(n * 4);
    const sw = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      si[i * 4] = this.skin[i];
      sw[i * 4] = 1;
    }
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    const all = this.idx.concat(this.idxMinor);
    g.setIndex(n > 65535 ? new THREE.Uint32BufferAttribute(all, 1) : new THREE.Uint16BufferAttribute(all, 1));
    /** index count of the major parts (draw range used for shadow maps) */
    g.userData.shadowCount = this.idx.length;
    return g;
  }
}

// ---- matrices -----------------------------------------------------------------------------------

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();

/** Compose a matrix from translation, Euler rotation (XYZ) and optional scale. */
export function mat(x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): THREE.Matrix4 {
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _s.set(sx, sy, sz);
  _p.set(x, y, z);
  return new THREE.Matrix4().compose(_p, _q, _s);
}

/** Matrix that maps the +Y axis onto the segment a→b (for cylinders/rods built along +Y from y=0 to y=len). */
export function alongY(a: THREE.Vector3, b: THREE.Vector3): THREE.Matrix4 {
  const d = new THREE.Vector3().subVectors(b, a);
  const len = d.length();
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.multiplyScalar(1 / len));
  return new THREE.Matrix4().compose(a, q, new THREE.Vector3(1, 1, 1));
}

export const MIRROR_X = new THREE.Matrix4().makeScale(-1, 1, 1);

/** m2 * m1 (apply m1 first). */
export function chain(m1: THREE.Matrix4, m2: THREE.Matrix4): THREE.Matrix4 {
  return new THREE.Matrix4().multiplyMatrices(m2, m1);
}

// ---- primitives ---------------------------------------------------------------------------------

export function box(w: number, h: number, d: number, radius = 0, seg = 1): THREE.BufferGeometry {
  if (radius > 0) return new RoundedBoxGeometry(w, h, d, seg, Math.min(radius, Math.min(w, h, d) * 0.49));
  return new THREE.BoxGeometry(w, h, d);
}

/** Cylinder along +Y from y=0 to y=h. */
export function cyl(r0: number, r1: number, h: number, seg = 16, open = false, hseg = 1): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r1, r0, h, seg, hseg, open);
  g.translate(0, h / 2, 0);
  return g;
}

/** Cylinder along +X centred at the origin. */
export function cylX(r: number, len: number, seg = 16): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r, r, len, seg);
  g.rotateZ(-Math.PI / 2);
  return g;
}

/** Cylinder along +Z centred at the origin. */
export function cylZ(r: number, len: number, seg = 16): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r, r, len, seg);
  g.rotateX(Math.PI / 2);
  return g;
}

/**
 * Lathe around the +X axis. `profile` is a list of [x, r] points (axial position, radius), traced so that the
 * outward surface is on the left when walking the list... (normals are recomputed smooth; use `crease` to duplicate
 * vertices at sharp corners by repeating a point).
 */
export function latheX(profile: Array<[number, number]>, seg = 32): THREE.BufferGeometry {
  // LatheGeometry revolves (x=radius, y=height) around +Y; we build around Y then rotate Y -> X.
  const pts = profile.map(([ax, r]) => new THREE.Vector2(Math.max(r, 1e-5), ax));
  const g = new THREE.LatheGeometry(pts, seg);
  g.rotateZ(-Math.PI / 2);
  return g;
}

/** Lathe around +Y (profile = [y, r]). */
export function latheY(profile: Array<[number, number]>, seg = 32): THREE.BufferGeometry {
  const pts = profile.map(([y, r]) => new THREE.Vector2(Math.max(r, 1e-5), y));
  return new THREE.LatheGeometry(pts, seg);
}

/** Rod (cylinder with optional rounded caps) from a to b, in the bone frame. */
export function rod(a: THREE.Vector3, b: THREE.Vector3, r: number, seg = 10): THREE.BufferGeometry {
  const len = a.distanceTo(b);
  const g = cyl(r, r, len, seg, false);
  g.applyMatrix4(alongY(a, b));
  return g;
}

/** Tube along a smooth curve through points. */
export function tube(points: THREE.Vector3[], r: number, tubular = 24, radial = 8): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points, false, 'centripetal');
  return new THREE.TubeGeometry(curve, tubular, r, radial, false);
}

/**
 * Extrude a 2D shape (shape x, shape y) along +Z by `depth`, with a small bevel. The result spans z ∈ [0, depth].
 */
export function plate(shape: THREE.Shape, depth: number, bevel = 0.0006, curveSegments = 10): THREE.BufferGeometry {
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(depth - 2 * bevel, 1e-4),
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 1,
    curveSegments,
  });
  g.translate(0, 0, bevel);
  return g;
}

/** Plate lying in the XZ plane (shape coords (x, -z)), from y0 to y0+thickness. */
export function plateXZ(shape: THREE.Shape, y0: number, thickness: number, bevel = 0.0006, seg = 10): THREE.BufferGeometry {
  const g = plate(shape, thickness, bevel, seg);
  g.rotateX(-Math.PI / 2);
  g.translate(0, y0, 0);
  return g;
}

/** Rounded rectangle path helper. */
export function roundRect(s: THREE.Path, x0: number, y0: number, x1: number, y1: number, r: number): void {
  r = Math.min(r, (x1 - x0) / 2, (y1 - y0) / 2);
  s.moveTo(x0 + r, y0);
  s.lineTo(x1 - r, y0);
  s.quadraticCurveTo(x1, y0, x1, y0 + r);
  s.lineTo(x1, y1 - r);
  s.quadraticCurveTo(x1, y1, x1 - r, y1);
  s.lineTo(x0 + r, y1);
  s.quadraticCurveTo(x0, y1, x0, y1 - r);
  s.lineTo(x0, y0 + r);
  s.quadraticCurveTo(x0, y0, x0 + r, y0);
}

/** Closed polygon path with rounded corners (radius r at every vertex). Points counter-clockwise. */
export function roundPoly(s: THREE.Path, pts: Array<[number, number]>, r: number): void {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i + n - 1) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
    const d0x = p0[0] - p1[0], d0y = p0[1] - p1[1];
    const d2x = p2[0] - p1[0], d2y = p2[1] - p1[1];
    const l0 = Math.hypot(d0x, d0y), l2 = Math.hypot(d2x, d2y);
    const rr = Math.min(r, l0 * 0.45, l2 * 0.45);
    const ax = p1[0] + (d0x / l0) * rr, ay = p1[1] + (d0y / l0) * rr;
    const bx = p1[0] + (d2x / l2) * rr, by = p1[1] + (d2y / l2) * rr;
    if (i === 0) s.moveTo(ax, ay);
    else s.lineTo(ax, ay);
    s.quadraticCurveTo(p1[0], p1[1], bx, by);
  }
  s.closePath();
}

export function circlePath(cx: number, cy: number, r: number, cw = true): THREE.Path {
  const p = new THREE.Path();
  p.absarc(cx, cy, r, 0, Math.PI * 2, cw);
  return p;
}

/** Hex prism along +Y (across-flats `af`), from y=0 to y=h. */
export function hexPrism(af: number, h: number): THREE.BufferGeometry {
  const r = af / Math.sqrt(3);
  const g = new THREE.CylinderGeometry(r, r, h, 6, 1, false, Math.PI / 6);
  g.translate(0, h / 2, 0);
  const ng = g.toNonIndexed();
  ng.computeVertexNormals();
  return ng;
}

/** Ball (sphere). */
export function ball(r: number, seg = 10): THREE.BufferGeometry {
  return new THREE.SphereGeometry(r, seg, Math.max(6, (seg * 3) >> 2));
}

/** Flat-shade a geometry (duplicate vertices per face). */
export function flat(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  ng.computeVertexNormals();
  return ng;
}

/**
 * Lathe around +X with crease handling. `profile` = [[x, r], ...] walked so that the outside of the surface is on
 * the right of the walking direction in the (r, x) plane (e.g. increasing x along an outer cylinder). Corners
 * sharper than `crease` (rad) get split normals. `v` optionally gives a texture v per profile point.
 */
export function latheCrease(profile: Array<[number, number]>, seg = 32, crease = 0.6, v?: number[], closed = false): THREE.BufferGeometry {
  const n = profile.length;
  // walking dir (dx, dr) -> outward normal (nx, nr) = (-dr, dx): an outer cylinder walked +x gives +r
  const segN: Array<[number, number]> = [];
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const a = profile[i], b = profile[(i + 1) % n];
    const dx = b[0] - a[0], dr = b[1] - a[1];
    const l = Math.hypot(dx, dr) || 1;
    segN.push([-dr / l, dx / l]);
  }
  const ringP: Array<[number, number]> = [];
  const ringN: Array<[number, number]> = [];
  const ringV: number[] = [];
  const quads: Array<[number, number]> = [];
  let prevOut = -1;
  let firstIn = -1;
  for (let i = 0; i < n; i++) {
    const hasIn = closed || i > 0;
    const hasOut = closed || i < n - 1;
    const nIn = hasIn ? segN[(i - 1 + segCount) % segCount] : null;
    const nOut = hasOut ? segN[i % segCount] : null;
    const vv = v ? v[i] : i / (n - 1);
    let inIdx: number, outIdx: number;
    if (nIn && nOut) {
      const dot = nIn[0] * nOut[0] + nIn[1] * nOut[1];
      if (Math.acos(Math.max(-1, Math.min(1, dot))) > crease) {
        ringP.push(profile[i]); ringN.push(nIn); ringV.push(vv);
        inIdx = ringP.length - 1;
        ringP.push(profile[i]); ringN.push(nOut); ringV.push(vv);
        outIdx = ringP.length - 1;
      } else {
        const mx = nIn[0] + nOut[0], mr = nIn[1] + nOut[1];
        const l = Math.hypot(mx, mr) || 1;
        ringP.push(profile[i]); ringN.push([mx / l, mr / l]); ringV.push(vv);
        inIdx = outIdx = ringP.length - 1;
      }
    } else {
      ringP.push(profile[i]); ringN.push((nIn ?? nOut)!); ringV.push(vv);
      inIdx = outIdx = ringP.length - 1;
    }
    if (i === 0) firstIn = inIdx;
    if (prevOut >= 0) quads.push([prevOut, inIdx]);
    prevOut = outIdx;
  }
  if (closed) quads.push([prevOut, firstIn]);
  const R = ringP.length;
  const pos = new Float32Array(R * (seg + 1) * 3);
  const nor = new Float32Array(R * (seg + 1) * 3);
  const uv = new Float32Array(R * (seg + 1) * 2);
  for (let j = 0; j <= seg; j++) {
    const t = (j / seg) * Math.PI * 2;
    const c = Math.cos(t), s = Math.sin(t);
    for (let k = 0; k < R; k++) {
      const o = j * R + k;
      const [x, r] = ringP[k];
      const [nx, nr] = ringN[k];
      pos[o * 3] = x;
      pos[o * 3 + 1] = r * c;
      pos[o * 3 + 2] = r * s;
      nor[o * 3] = nx;
      nor[o * 3 + 1] = nr * c;
      nor[o * 3 + 2] = nr * s;
      uv[o * 2] = j / seg;
      uv[o * 2 + 1] = ringV[k];
    }
  }
  const idx: number[] = [];
  for (let j = 0; j < seg; j++) {
    for (const [a, b] of quads) {
      const a0 = j * R + a, b0 = j * R + b, a1 = (j + 1) * R + a, b1 = (j + 1) * R + b;
      idx.push(a0, a1, b0, b0, a1, b1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/** Lathe around +Y: profile [[y, r]] with the same walking rule (outer cylinder walked +y). */
export function latheCreaseY(profile: Array<[number, number]>, seg = 24, crease = 0.6): THREE.BufferGeometry {
  const g = latheCrease(profile, seg, crease);
  // axis X -> Y: rotate +90° about Z (x -> y), a proper rotation so the winding stays valid
  g.rotateZ(Math.PI / 2);
  return g;
}

/** Lathe around +Z: profile [[z, r]]. */
export function latheCreaseZ(profile: Array<[number, number]>, seg = 24, crease = 0.6, v?: number[]): THREE.BufferGeometry {
  const g = latheCrease(profile, seg, crease, v);
  g.rotateY(-Math.PI / 2); // x -> z
  return g;
}

/**
 * Tyre knob: tapered block with chamfered top. Local frame: x = axial (width), y = radial (up), z = circumferential.
 * Base at y≈0 (sunk slightly into the carcass), top at y=h. Flat shaded, outward-facing.
 */
export function knob(w: number, l: number, h: number, taper = 0.82, chamfer = 0.0012, uvV = 0.05): THREE.BufferGeometry {
  const w0 = w / 2, l0 = l / 2;
  const w1 = (w / 2) * taper, l1 = (l / 2) * taper;
  const w2 = w1 - chamfer, l2 = l1 - chamfer;
  const hb = -0.0015, hm = h - chamfer * 0.8;
  const B = [[-w0, hb, -l0], [w0, hb, -l0], [w0, hb, l0], [-w0, hb, l0]];
  const M = [[-w1, hm, -l1], [w1, hm, -l1], [w1, hm, l1], [-w1, hm, l1]];
  const T = [[-w2, h, -l2], [w2, h, -l2], [w2, h, l2], [-w2, h, l2]];
  const P: number[] = [];
  const tri = (a: number[], b: number[], c: number[]) => {
    // orient outward: compare face normal with (centroid - knob axis)
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3 - h * 0.3, cz = (a[2] + b[2] + c[2]) / 3;
    if (nx * cx + ny * cy + nz * cz < 0) P.push(...a, ...c, ...b);
    else P.push(...a, ...b, ...c);
  };
  const quad = (a: number[], b: number[], c: number[], d: number[]) => {
    tri(a, b, c);
    tri(a, c, d);
  };
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    quad(B[i], B[j], M[j], M[i]);
    quad(M[i], M[j], T[j], T[i]);
  }
  quad(T[0], T[1], T[2], T[3]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  const count = P.length / 3;
  const uvs = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    uvs[i * 2] = 0.5;
    uvs[i * 2 + 1] = uvV;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return g;
}
