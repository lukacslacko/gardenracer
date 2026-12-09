// Planting: instanced 3D perennials in the north flower bed (foxgloves, lavender, daisies, rudbeckia, cosmos,
// tulips, hostas), vegetable rows on the veg patch ridges (lettuces, cabbages + carrot/leek cards), weeds and long
// grass tufts along the fence and around obstacles, ferns in the shade, fallen apples.
// Instanced plants sway, bend away from the car and get flattened when a wheel runs them over.
// Owner: garden agent.
import * as THREE from 'three';
import { bus } from '../core/events';
import { fbm2, rng } from '../core/math';
import type { VehicleState } from '../core/types';
import { GeoBuilder } from './geoBuilder';
import { srgb, type HeightSource } from './gardenShared';
import { FENCE, FLOWER_BED, OBSTACLES, VEG_PATCH, VIEWPOINTS } from './layout';
import { LEAF, type LeafAtlas } from './leafAtlas';
import { BED_STEPS } from './Rocks';

type V3 = THREE.Vector3;
/**
 * Spectator spots (layout VIEWPOINTS) stay clear of planting within this radius (m): the 'Flower beds' spot stands in
 * the bed, and foxgloves / cosmos right at the eye filled the zoomed spectator view (a bare patch where the gardener
 * stands reads naturally).
 */
const VIEW_CLEAR = 1.7;
const nearViewpoint = (x: number, z: number, r: number): boolean => VIEWPOINTS.some((v) => Math.hypot(x - v.x, z - v.z) < r);
/** on (or within m of) one of the stepping stones into the flower bed */
const nearStep = (x: number, z: number, m: number): boolean => BED_STEPS.some(([sx, sz, sr]) => Math.hypot(x - sx, z - sz) < sr + m);
/** radius of a fallen apple (m) */
const APPLE_R = 0.032;
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

// ---- small procedural plant parts (all in plant-local space, base at origin) --------------------------------

function bendW(y: number, h: number): number {
  return Math.min(1, Math.max(0, y / h)) ** 1.3;
}

/** thin stem along a quadratic curve */
function stem(g: GeoBuilder, p0: V3, p1: V3, p2: V3, r0: number, r1: number, h: number, phase: number, col: THREE.Color): V3[] {
  const pts: V3[] = [];
  const radii: number[] = [];
  const bends: number[] = [];
  const n = 2;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, c = t * t;
    const p = V(p0.x * a + p1.x * b + p2.x * c, p0.y * a + p1.y * b + p2.y * c, p0.z * a + p1.z * b + p2.z * c);
    pts.push(p);
    radii.push(r0 + (r1 - r0) * t);
    bends.push(bendW(p.y, h));
  }
  g.setColor(col);
  g.setSway(0, phase, -1, 0.1);
  g.tube(pts, radii, 3, 1, 1, bends, false);
  return pts;
}

const _bT = new THREE.Vector3(), _bL = new THREE.Vector3(), _bR = new THREE.Vector3();

/** a pointed leaf blade: base at p, direction d (unit), side s (unit), length, width, droop */
function blade(g: GeoBuilder, p: V3, d: V3, s: V3, len: number, wid: number, droop: number, h: number, phase: number, col: THREE.Color, colTip?: THREE.Color, round = 0.5, segs = 2): void {
  const nrm = new THREE.Vector3().crossVectors(s, d).normalize();
  const flip = nrm.y < 0 ? -1 : 1;
  const tan = _bT, nl = _bL, nr = _bR;
  const base = g.vertexCount;
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const w = wid * Math.sin(Math.PI * Math.pow(t, round)) * (i === segs ? 0 : 1) + (i === 0 ? wid * 0.15 : 0);
    const cx = p.x + d.x * len * t, cy = p.y + d.y * len * t - droop * len * t * t, cz = p.z + d.z * len * t;
    const c = colTip ? col.clone().lerp(colTip, t) : col;
    g.setColor(c);
    g.setSway(bendW(cy, h), phase, -1, 0.5 * t);
    const fold = w * 0.25;
    // normals follow the droop along the blade and the V-fold across it (rounded shading instead of flat paper)
    tan.set(d.x, d.y - 2 * droop * t, d.z);
    nrm.crossVectors(s, tan).normalize().multiplyScalar(flip);
    nl.copy(nrm).addScaledVector(s, 0.4).normalize();
    nr.copy(nrm).addScaledVector(s, -0.4).normalize();
    g.v(cx - s.x * w * 0.5, cy - s.y * w * 0.5 + fold, cz - s.z * w * 0.5, nl.x, nl.y, nl.z, 0, t);
    g.v(cx, cy, cz, nrm.x, nrm.y, nrm.z, 0.5, t);
    g.v(cx + s.x * w * 0.5, cy + s.y * w * 0.5 + fold, cz + s.z * w * 0.5, nr.x, nr.y, nr.z, 1, t);
  }
  for (let i = 0; i < segs; i++) {
    const a = base + i * 3;
    g.quad(a, a + 3, a + 4, a + 1);
    g.quad(a + 1, a + 4, a + 5, a + 2);
  }
}

/** radial flower head: n petals around normal `up` at centre c */
function flowerHead(g: GeoBuilder, c: V3, up: V3, n: number, plen: number, pwid: number, cup: number, h: number, phase: number, petal: THREE.Color, centre: THREE.Color, centreR: number): void {
  const t1 = new THREE.Vector3(1, 0, 0);
  if (Math.abs(up.x) > 0.9) t1.set(0, 0, 1);
  const a1 = new THREE.Vector3().crossVectors(up, t1).normalize();
  const a2 = new THREE.Vector3().crossVectors(up, a1).normalize();
  for (let i = 0; i < n; i++) {
    const ang = (i / n) * Math.PI * 2 + phase * 3;
    const dir = a1.clone().multiplyScalar(Math.cos(ang)).addScaledVector(a2, Math.sin(ang));
    const side = new THREE.Vector3().crossVectors(up, dir).normalize();
    const d = dir.clone().addScaledVector(up, cup).normalize();
    blade(g, c.clone().addScaledVector(dir, centreR * 0.6), d, side, plen, pwid, -cup * 0.2, h, phase, petal, undefined, 0.6, 1);
  }
  if (centreR > 0) {
    // domed centre
    g.setColor(centre);
    g.setSway(bendW(c.y, h), phase, -1, 0.1);
    const ce = new THREE.SphereGeometry(centreR, 6, 2, 0, Math.PI * 2, 0, Math.PI / 2);
    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), up, new THREE.Vector3(0, 0, 1));
    m.multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
    m.setPosition(c.x, c.y, c.z);
    g.addGeometry(ce, m);
    ce.dispose();
  }
}

type PlantKind = 'foxglove' | 'lavender' | 'daisy' | 'rudbeckia' | 'cosmos' | 'tulip' | 'hosta' | 'lettuce' | 'cabbage';

function buildPlant(kind: PlantKind, seed: number): { geo: THREE.BufferGeometry; height: number; radius: number } {
  const g = new GeoBuilder();
  const r = rng(seed);
  const green = srgb(0x4f7a2e), dark = srgb(0x35571f), grey = srgb(0x8a9a7a);
  let H = 0.5, R = 0.2;
  switch (kind) {
    case 'foxglove': {
      H = 1.15; R = 0.25;
      for (let k = 0; k < 9; k++) {
        const a = (k / 9) * Math.PI * 2 + r();
        blade(g, V(0, 0.02, 0), V(Math.cos(a), 0.35, Math.sin(a)).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.3 + r() * 0.08, 0.1, 0.3, H, r(), dark, green);
      }
      for (let sIdx = 0; sIdx < 3; sIdx++) {
        const ox = (r() - 0.5) * 0.12, oz = (r() - 0.5) * 0.12;
        const top = V(ox * 2 + (r() - 0.5) * 0.1, H * (0.8 + 0.2 * r()), oz * 2 + (r() - 0.5) * 0.1);
        const ph = r();
        const pts = stem(g, V(ox, 0, oz), V(ox, top.y * 0.5, oz), top, 0.006, 0.003, H, ph, green);
        // bells along the upper half
        const pink = srgb(sIdx === 1 ? 0xc070c8 : 0xd880b8);
        for (let b = 0; b < 14; b++) {
          const t = 0.45 + 0.53 * (b / 14);
          const i = Math.min(pts.length - 2, Math.floor(t * (pts.length - 1)));
          const p = pts[i].clone().lerp(pts[i + 1], t * (pts.length - 1) - i);
          const ang = b * 2.4;
          const out = V(Math.cos(ang), -0.6, Math.sin(ang)).normalize();
          const L = 0.045 * (1.15 - t * 0.5);
          g.setColor(pink);
          g.setSway(bendW(p.y, H), ph, -1, 0.3);
          const cone = new THREE.CylinderGeometry(L * 0.45, L * 0.18, L, 5, 1, true);
          const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), out, new THREE.Vector3(0, 1, 0)).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
          m.setPosition(p.x + out.x * L * 0.5, p.y + out.y * L * 0.5, p.z + out.z * L * 0.5);
          g.addGeometry(cone, m);
          cone.dispose();
        }
      }
      break;
    }
    case 'lavender': {
      H = 0.5; R = 0.28;
      for (let k = 0; k < 18; k++) {
        const a = r() * Math.PI * 2;
        const lean = 0.15 + r() * 0.45;
        blade(g, V(0, 0.01, 0), V(Math.cos(a) * lean, 1, Math.sin(a) * lean).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.16 + r() * 0.06, 0.012, 0.05, H, r(), grey);
      }
      const purple = srgb(0x7a5ab8);
      for (let k = 0; k < 22; k++) {
        const a = r() * Math.PI * 2;
        const lean = 0.2 + r() * 0.5;
        const top = V(Math.cos(a) * lean * 0.35, H * (0.75 + r() * 0.25), Math.sin(a) * lean * 0.35);
        const ph = r();
        stem(g, V(0, 0.05, 0), V(top.x * 0.3, top.y * 0.5, top.z * 0.3), top, 0.0025, 0.002, H, ph, grey);
        g.setColor(purple.clone().multiplyScalar(0.85 + r() * 0.3));
        g.setSway(bendW(top.y, H), ph, -1, 0.2);
        const sp = new THREE.CylinderGeometry(0.0075, 0.0045, 0.075, 4, 1, true);
        const dir = top.clone().normalize();
        const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), dir, new THREE.Vector3(0, 0, 1)).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
        m.setPosition(top.x + dir.x * 0.03, top.y + dir.y * 0.03, top.z + dir.z * 0.03);
        g.addGeometry(sp, m);
        sp.dispose();
      }
      break;
    }
    case 'daisy':
    case 'rudbeckia':
    case 'cosmos': {
      H = kind === 'cosmos' ? 0.7 : 0.55; R = 0.22;
      const petal = kind === 'daisy' ? srgb(0xf4f2ea) : kind === 'rudbeckia' ? srgb(0xf0a818) : srgb(0xe878b0);
      const centre = kind === 'rudbeckia' ? srgb(0x2a1a10) : srgb(0xe8b820);
      for (let k = 0; k < 7; k++) {
        const a = r() * Math.PI * 2;
        blade(g, V(0, 0.01, 0), V(Math.cos(a), 0.5, Math.sin(a)).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.15 + r() * 0.05, 0.04, 0.3, H, r(), dark, green);
      }
      const n = kind === 'cosmos' ? 5 : 6;
      for (let k = 0; k < n; k++) {
        const a = r() * Math.PI * 2;
        const lean = 0.1 + r() * 0.35;
        const top = V(Math.cos(a) * lean * H * 0.5, H * (0.7 + r() * 0.3), Math.sin(a) * lean * H * 0.5);
        const ph = r();
        stem(g, V(0, 0, 0), V(top.x * 0.2, top.y * 0.6, top.z * 0.2), top, 0.003, 0.0025, H, ph, green);
        const up = V(top.x * 1.5 + (r() - 0.5) * 0.4, 1, top.z * 1.5 + (r() - 0.5) * 0.4).normalize();
        flowerHead(g, top, up, kind === 'cosmos' ? 8 : 10, kind === 'cosmos' ? 0.032 : 0.03, kind === 'cosmos' ? 0.02 : 0.011, kind === 'rudbeckia' ? -0.25 : 0.05, H, ph, petal, centre, kind === 'cosmos' ? 0.006 : 0.009);
      }
      break;
    }
    case 'tulip': {
      H = 0.42; R = 0.12;
      const red = srgb(r() < 0.5 ? 0xd02818 : 0xe04a20);
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI * 2 + r();
        blade(g, V(0, 0.01, 0), V(Math.cos(a) * 0.5, 1, Math.sin(a) * 0.5).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.2, 0.05, 0.15, H, r(), srgb(0x5a8a50), srgb(0x6a9a5a), 0.4);
      }
      for (let k = 0; k < 3; k++) {
        const a = r() * Math.PI * 2;
        const top = V(Math.cos(a) * 0.04, H * (0.85 + 0.15 * r()), Math.sin(a) * 0.04);
        const ph = r();
        stem(g, V(0, 0, 0), V(0, top.y * 0.5, 0), top, 0.0035, 0.003, H, ph, green);
        for (let p = 0; p < 6; p++) {
          const pa = (p / 6) * Math.PI * 2;
          const d = V(Math.cos(pa) * 0.32, 1, Math.sin(pa) * 0.32).normalize();
          blade(g, top.clone().addScaledVector(V(Math.cos(pa), 0, Math.sin(pa)), 0.006), d, V(-Math.sin(pa), 0, Math.cos(pa)), 0.055, 0.035, -0.08, H, ph, red, red.clone().multiplyScalar(1.15), 0.7);
        }
      }
      break;
    }
    case 'hosta': {
      H = 0.35; R = 0.3;
      const varieg = r() < 0.5;
      for (let k = 0; k < 13; k++) {
        const a = (k / 13) * Math.PI * 2 + r() * 0.4;
        const up = 0.6 + r() * 0.5;
        const c1 = varieg ? srgb(0x5a8a3a) : srgb(0x5a7a6a);
        const c2 = varieg ? srgb(0xd8e0a0) : srgb(0x6a8a7a);
        const p = V(Math.cos(a) * 0.04, 0.02, Math.sin(a) * 0.04);
        const stemTop = V(Math.cos(a) * 0.1, 0.12 + r() * 0.1, Math.sin(a) * 0.1);
        stem(g, p, V(p.x, stemTop.y * 0.6, p.z), stemTop, 0.004, 0.003, H, r(), c1);
        blade(g, stemTop, V(Math.cos(a), up * 0.5, Math.sin(a)).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.2 + r() * 0.05, 0.13, 0.45, H, r(), c1, c2, 0.62, 5);
      }
      break;
    }
    case 'lettuce': {
      H = 0.16; R = 0.15;
      for (let k = 0; k < 18; k++) {
        const a = k * 2.4;
        const ring = k / 18;
        const up = 1.4 - ring * 1.1;
        const len = 0.08 + ring * 0.07;
        blade(g, V(Math.cos(a) * 0.01, 0.01 + (1 - ring) * 0.03, Math.sin(a) * 0.01), V(Math.cos(a), up, Math.sin(a)).normalize(), V(-Math.sin(a), 0, Math.cos(a)), len, 0.1, 0.35, H, r(), srgb(0x7aa838), srgb(0xb4d468), 0.6, 4);
      }
      break;
    }
    case 'cabbage': {
      H = 0.26; R = 0.22;
      // waxy blue-green outer leaves fading to pale veined tips
      const c1 = srgb(0x4c7058), c2 = srgb(0x9ab894);
      // a lumpy pale heart, cupped by a few broad wrapper leaves (a smooth sphere read as a plastic ball)
      {
        const ball = new THREE.SphereGeometry(0.072, 14, 10);
        const pa = ball.getAttribute('position') as THREE.BufferAttribute;
        const na = ball.getAttribute('normal') as THREE.BufferAttribute;
        const v = new THREE.Vector3();
        for (let i = 0; i < pa.count; i++) {
          v.fromBufferAttribute(pa, i);
          const n = Math.sin(v.x * 90 + 1.3) * Math.sin(v.z * 80 + 0.7) * Math.sin(v.y * 70 + 0.4);
          const k = 1 + 0.06 * n;
          pa.setXYZ(i, v.x * k, v.y * k, v.z * k);
          // keep smooth (sphere) normals, slightly perturbed by the lumps
          v.normalize();
          na.setXYZ(i, v.x + 0.25 * n * v.z, v.y, v.z - 0.25 * n * v.x);
        }
        ball.normalizeNormals();
        g.setColor(srgb(0xb4c89c));
        g.setSway(0.3, r(), -1, 0);
        g.addGeometry(ball, new THREE.Matrix4().makeScale(1, 0.85, 1).setPosition(0, 0.085, 0));
        ball.dispose();
      }
      // wrapper leaves hugging the heart, then a rosette of broad outer leaves curling back at the rim
      for (let k = 0; k < 7; k++) {
        const a = (k / 7) * Math.PI * 2 + r() * 0.5;
        blade(g, V(Math.cos(a) * 0.05, 0.015, Math.sin(a) * 0.05), V(Math.cos(a) * 0.38, 1, Math.sin(a) * 0.38).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.14 + r() * 0.03, 0.16, 0.25, H, r(), c1, c2, 0.55, 5);
      }
      for (let k = 0; k < 14; k++) {
        const a = k * 2.4 + r() * 0.2;
        const ring = k / 14;
        blade(g, V(Math.cos(a) * 0.03, 0.03, Math.sin(a) * 0.03), V(Math.cos(a), 1.1 - ring * 0.85, Math.sin(a)).normalize(), V(-Math.sin(a), 0, Math.cos(a)), 0.13 + ring * 0.07, 0.15 + 0.03 * ring, 0.55 + 0.2 * ring, H, r(), c1, c2, 0.55, 5);
      }
      break;
    }
  }
  return { geo: g.build(true), height: H, radius: R };
}

interface Inst {
  mesh: THREE.InstancedMesh;
  x: number; z: number; y: number; rot: number; s: number;
  idx: number;
  flat: number;
  dirX: number; dirZ: number;
  /** fallen fruit: squashed flat by a wheel instead of bent over; y is the ground height */
  squash?: boolean;
  /** random tumble of a fruit (x/z rotation) */
  tx?: number; tz?: number;
  /** copy in the lamp-shadow caster proxy (plants near a lamp) */
  pmesh?: THREE.InstancedMesh;
  pidx?: number;
}

export class Planting {
  readonly root = new THREE.Group();
  private readonly inst: Inst[] = [];
  /** spatial hash for the flatten test (1 m cells) */
  private readonly grid = new Map<number, Inst[]>();
  private readonly meshes: THREE.InstancedMesh[] = [];
  private readonly dirty = new Set<THREE.InstancedMesh>();
  private readonly proxies = new Map<THREE.InstancedMesh, THREE.InstancedMesh>();
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly e = new THREE.Euler();
  private readonly sv = new THREE.Vector3();
  private readonly pv = new THREE.Vector3();
  private readonly ax = new THREE.Vector3();
  private readonly q2 = new THREE.Quaternion();
  private readonly fruitInst: Inst[] = [];
  private reseatT = 0;
  count = 0;

  /**
   * @param nearLamp / lampLayer plants near a lamp also go into small instanced proxies on the lamp shadow layer (the
   *   lamp shadow maps render only that layer, so they never draw the whole bed)
   */
  constructor(
    mat: THREE.Material, depth: THREE.Material, private readonly ground: HeightSource, cards: GeoBuilder, fruit: GeoBuilder, atlas: LeafAtlas,
    nearLamp?: (x: number, z: number) => boolean, lampLayer = 3,
  ) {
    const r = rng(9001);
    // ---- placements ---------------------------------------------------------------------------------------
    const place: Record<PlantKind, Array<[number, number, number, number]>> = {
      foxglove: [], lavender: [], daisy: [], rudbeckia: [], cosmos: [], tulip: [], hosta: [], lettuce: [], cabbage: [],
    };
    const bushes = OBSTACLES.filter((o) => o.kind === 'bush' || o.kind === 'tree' || o.kind === 'lamp');
    const clear = (x: number, z: number, m: number) => bushes.every((b) => Math.hypot(x - b.x, z - b.z) > (b.kind === 'bush' ? (b.canopyRadius ?? b.radius) * 0.85 : b.radius + 0.15) + m);
    // flower bed: drifts chosen by a noise field, tall plants at the back
    const fb = FLOWER_BED;
    for (let x = fb.x0 + 0.2; x < fb.x1 - 0.15; x += 0.3) {
      for (let z = fb.z0 + 0.2; z < fb.z1 - 0.1; z += 0.3) {
        const px = x + (r() - 0.5) * 0.22, pz = z + (r() - 0.5) * 0.22;
        if (!clear(px, pz, 0.05)) continue;
        const back = (pz - fb.z0) / (fb.z1 - fb.z0); // 0 at the fence
        const n = fbm2(px * 0.45, pz * 0.45 + 3, 2, 77) * 0.5 + 0.5;
        if (nearViewpoint(px, pz, VIEW_CLEAR)) {
          // the spectator's spot: low plants only (nothing tall at the eye), the stepping stones kept clear
          if (nearStep(px, pz, 0.1) || nearViewpoint(px, pz, 0.32) || r() < 0.2) continue;
          const low: PlantKind = n < 0.4 ? 'hosta' : n < 0.75 ? 'daisy' : 'tulip';
          place[low].push([px, pz, r() * Math.PI * 2, low === 'hosta' ? 0.62 + r() * 0.15 : 0.5 + r() * 0.12]);
          continue;
        }
        let kind: PlantKind;
        if (back < 0.3) kind = n < 0.45 ? 'foxglove' : n < 0.7 ? 'cosmos' : 'rudbeckia';
        else if (back < 0.65) kind = n < 0.3 ? 'daisy' : n < 0.55 ? 'lavender' : n < 0.8 ? 'rudbeckia' : 'cosmos';
        else kind = n < 0.35 ? 'lavender' : n < 0.6 ? 'hosta' : n < 0.85 ? 'tulip' : 'daisy';
        if (r() < 0.12) continue; // gaps
        place[kind].push([px, pz, r() * Math.PI * 2, 0.8 + r() * 0.4]);
      }
    }
    // veg patch rows on the ridge tops
    const vp = VEG_PATCH;
    const rowKinds: Array<PlantKind | 'carrot' | 'leek'> = ['lettuce', 'cabbage', 'carrot', 'leek', 'lettuce', 'cabbage'];
    for (let k = 1; k <= 6; k++) {
      const z = vp.z0 + k * vp.rowSpacing;
      if (z > vp.z1 - 0.2) break;
      const rk = rowKinds[(k - 1) % rowKinds.length];
      const step = rk === 'cabbage' ? 0.42 : rk === 'lettuce' ? 0.3 : 0.18;
      for (let x = vp.x0 + 0.3; x < vp.x1 - 0.25; x += step) {
        if (r() < 0.06) continue;
        const px = x + (r() - 0.5) * 0.04, pz = z + (r() - 0.5) * 0.04;
        if (rk === 'carrot' || rk === 'leek') {
          this.cardTuft(cards, atlas, px, pz, rk === 'carrot' ? LEAF.fern : LEAF.tuft, rk === 'carrot' ? 0.2 : 0.3, rk === 'carrot' ? srgb(0xb8e070) : srgb(0x9ab8b0), r, 3);
        } else {
          place[rk].push([px, pz, r() * Math.PI * 2, 0.85 + r() * 0.3]);
        }
      }
    }
    // ---- instanced meshes -----------------------------------------------------------------------------------
    for (const kind of Object.keys(place) as PlantKind[]) {
      const list = place[kind];
      if (list.length === 0) continue;
      const { geo } = buildPlant(kind, kind.length * 101 + 7);
      const mesh = new THREE.InstancedMesh(geo, mat, list.length);
      mesh.name = 'plants-' + kind;
      mesh.castShadow = kind !== 'tulip' && kind !== 'lettuce';
      mesh.receiveShadow = true;
      mesh.customDepthMaterial = depth;
      const col = new THREE.Color();
      list.forEach(([x, z, rot, s], i) => {
        const y = ground.heightAt(x, z) - 0.01;
        const it: Inst = { mesh, x, z, y, rot, s, idx: i, flat: 0, dirX: 0, dirZ: 1 };
        this.setMatrix(it);
        if (kind === 'lettuce') col.set(i % 3 === 0 ? srgb(0xb06050) : srgb(0xffffff));
        else col.setScalar(0.85 + r() * 0.3);
        mesh.setColorAt(i, col);
        this.inst.push(it);
        const key = Math.floor(x) * 1000 + Math.floor(z);
        let cell = this.grid.get(key);
        if (!cell) this.grid.set(key, (cell = []));
        cell.push(it);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      cullBounds(mesh);
      this.meshes.push(mesh);
      this.root.add(mesh);
      this.count += list.length;
    }
    this.weeds(cards, atlas, r);
    this.fallenApples(r);
    if (nearLamp) this.lampProxies(nearLamp, lampLayer);
    void fruit;
    bus.on('groundReset', () => this.restore());
  }

  /** instanced copies of the plants near lamps, on the lamp shadow layer only */
  private lampProxies(nearLamp: (x: number, z: number) => boolean, layer: number): void {
    for (const mesh of this.meshes) {
      if (!mesh.castShadow) continue;
      const near = this.inst.filter((it) => it.mesh === mesh && nearLamp(it.x, it.z));
      if (near.length === 0) continue;
      const pm = new THREE.InstancedMesh(mesh.geometry, mesh.material, near.length);
      pm.name = mesh.name + '-lampCaster';
      pm.castShadow = true;
      pm.receiveShadow = false;
      pm.customDepthMaterial = mesh.customDepthMaterial;
      pm.layers.set(layer);
      near.forEach((it, i) => {
        it.pmesh = pm;
        it.pidx = i;
        this.setMatrix(it);
      });
      pm.instanceMatrix.needsUpdate = true;
      cullBounds(pm);
      this.proxies.set(mesh, pm);
      this.root.add(pm);
    }
  }

  private setMatrix(it: Inst): void {
    const f = it.flat;
    if (it.squash) {
      // a wheel ran over it: squashed into the dirt
      this.q.setFromEuler(this.e.set(it.tx ?? 0, it.rot, it.tz ?? 0));
      const k = 1 - 0.72 * f;
      this.sv.set(it.s * (1 + 0.45 * f), it.s * k, it.s * (1 + 0.45 * f));
      this.pv.set(it.x, it.y + APPLE_R * it.s * k - 0.004 * f, it.z);
      this.m.compose(this.pv, this.q, this.sv);
      it.mesh.setMatrixAt(it.idx, this.m);
      if (it.pmesh) it.pmesh.setMatrixAt(it.pidx!, this.m);
      return;
    }
    this.q.setFromEuler(this.e.set(0, it.rot, 0));
    if (f > 0) {
      // lie over in the direction the wheel pushed
      this.ax.set(it.dirZ, 0, -it.dirX).normalize();
      this.q2.setFromAxisAngle(this.ax, f * 1.25);
      this.q.premultiply(this.q2);
    }
    this.sv.set(it.s, it.s * (1 - 0.35 * f), it.s);
    this.pv.set(it.x, it.y, it.z);
    this.m.compose(this.pv, this.q, this.sv);
    it.mesh.setMatrixAt(it.idx, this.m);
    if (it.pmesh) it.pmesh.setMatrixAt(it.pidx!, this.m);
  }

  private restore(): void {
    for (const it of this.inst) {
      if (it.flat > 0) {
        it.flat = 0;
        it.y = this.ground.heightAt(it.x, it.z) - (it.squash ? 0 : 0.01);
        this.setMatrix(it);
        this.dirty.add(it.mesh);
      }
    }
    this.flush();
  }

  private flush(): void {
    for (const m of this.dirty) {
      m.instanceMatrix.needsUpdate = true;
      const p = this.proxies.get(m);
      if (p) p.instanceMatrix.needsUpdate = true;
    }
    this.dirty.clear();
  }

  /** wheels flatten the plants they roll over (permanently, until the garden is reset) */
  update(car: VehicleState, dt = 1 / 60): void {
    // fallen fruit rests on the live ground (ruts dug or dirt thrown under it)
    this.reseatT += dt;
    if (this.reseatT > 0.5) {
      this.reseatT = 0;
      for (const it of this.fruitInst) {
        const gy = this.ground.heightAt(it.x, it.z);
        if (Math.abs(gy - it.y) > 0.002) {
          it.y = gy;
          this.setMatrix(it);
          this.dirty.add(it.mesh);
        }
      }
      this.flush();
    }
    const p = car.position;
    const vx = car.velocity.x, vz = car.velocity.z;
    const sp = Math.hypot(vx, vz);
    if (sp < 0.15) return;
    const ci = Math.floor(p.x), cj = Math.floor(p.z);
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        const cell = this.grid.get((ci + di) * 1000 + (cj + dj));
        if (!cell) continue;
        for (const it of cell) {
          if (it.flat >= 0.99) continue;
          for (let w = 0; w < 4; w++) {
            const ws = car.wheels[w];
            if (!ws || !ws.contact) continue;
            const c = ws.contactPoint;
            const dx = c.x - it.x, dz = c.z - it.z;
            if (dx * dx + dz * dz < 0.11 * 0.11 * it.s * it.s + 0.004) {
              it.flat = Math.min(1, it.flat + 0.6);
              it.dirX = vx / sp;
              it.dirZ = vz / sp;
              it.y = this.ground.heightAt(it.x, it.z) - (it.squash ? 0 : 0.01);
              this.setMatrix(it);
              this.dirty.add(it.mesh);
              break;
            }
          }
        }
      }
    }
    this.flush();
  }

  /** crossed alpha cards (merged into the foliage mesh) */
  private cardTuft(g: GeoBuilder, atlas: LeafAtlas, x: number, z: number, cell: number, size: number, col: THREE.Color, r: () => number, n = 2, lean = 0.15): void {
    const rect = atlas.rect(cell);
    const y = this.ground.heightAt(x, z) - 0.01;
    const a0 = r() * Math.PI;
    for (let k = 0; k < n; k++) {
      const a = a0 + (k / n) * Math.PI;
      const ca = Math.cos(a), sa = Math.sin(a);
      const lx = (r() - 0.5) * lean, lz = (r() - 0.5) * lean;
      const w = size * (0.8 + r() * 0.4), h = size * (0.8 + r() * 0.5);
      g.setColor(col, 0.85 + r() * 0.3);
      const ph = r();
      const base = g.vertexCount;
      for (let i = 0; i < 4; i++) {
        const u = i === 0 || i === 3 ? -0.5 : 0.5;
        const v = i < 2 ? 0 : 1;
        g.setSway(v * 0.9, ph, -1, v * 0.5);
        g.v(x + ca * u * w + lx * v * h, y + v * h, z + sa * u * w + lz * v * h, 0, 1, 0, rect[0] + (rect[2] - rect[0]) * (u + 0.5), rect[1] + (rect[3] - rect[1]) * v);
      }
      g.quad(base, base + 1, base + 2, base + 3);
    }
  }

  private weeds(g: GeoBuilder, atlas: LeafAtlas, r: () => number): void {
    // low ground cover (clover, creeping weeds) around the stepping stones at the 'Flower beds' spectator spot
    const fb = FLOWER_BED;
    for (const v of VIEWPOINTS) {
      if (v.x < fb.x0 || v.x > fb.x1 || v.z < fb.z0 || v.z > fb.z1) continue;
      for (let i = 0; i < 110; i++) {
        const a = r() * Math.PI * 2, d = 0.22 + Math.sqrt(r()) * (VIEW_CLEAR - 0.22);
        const x = v.x + Math.cos(a) * d, z = v.z + Math.sin(a) * d;
        if (x < fb.x0 + 0.1 || x > fb.x1 - 0.1 || z < fb.z0 + 0.1 || z > fb.z1 - 0.05 || nearStep(x, z, 0.03)) continue;
        const k = r();
        this.cardTuft(g, atlas, x, z, k < 0.6 ? LEAF.weeds : k < 0.85 ? LEAF.meadow : LEAF.fern, 0.14 + r() * 0.1, srgb(0xd4dec4), r, 2, 0.6);
      }
    }
    // along the fence base
    for (const f of FENCE) {
      const L = Math.hypot(f.bx - f.ax, f.bz - f.az);
      const tx = (f.bx - f.ax) / L, tz = (f.bz - f.az) / L;
      let nx = -tz, nz = tx;
      const mx = (f.ax + f.bx) / 2, mz = (f.az + f.bz) / 2;
      if (nx * -mx + nz * -mz < 0) { nx = -nx; nz = -nz; }
      for (let s = 0.3; s < L - 0.3; s += 0.35 + r() * 0.5) {
        const off = 0.05 + r() * 0.12;
        const x = f.ax + tx * s + nx * off, z = f.az + tz * s + nz * off;
        const k = r();
        if (nearViewpoint(x, z, 1.0)) continue;
        const cell = k < 0.6 ? LEAF.tuft : k < 0.85 ? LEAF.meadow : LEAF.fern;
        this.cardTuft(g, atlas, x, z, cell, cell === LEAF.tuft ? 0.2 + r() * 0.12 : 0.28 + r() * 0.12, cell === LEAF.meadow ? new THREE.Color(1, 1, 1) : srgb(0xc8d8b0), r);
      }
    }
    // long grass around rocks, lamp posts and trunks (where the mower can't reach)
    for (const o of OBSTACLES) {
      if (o.kind !== 'rock' && o.kind !== 'lamp' && o.kind !== 'tree') continue;
      const n = o.kind === 'rock' ? 7 : o.kind === 'tree' ? 8 : 4;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + r() * 0.5;
        const d = o.radius + 0.04 + r() * 0.1;
        const cell = o.kind === 'tree' && (o.id === 'oak' || o.id === 'spruce') && r() < 0.5 ? LEAF.fern : LEAF.tuft;
        this.cardTuft(g, atlas, o.x + Math.cos(a) * d, o.z + Math.sin(a) * d, cell, cell === LEAF.fern ? 0.3 : 0.13 + r() * 0.07, srgb(0xc0d4a8), r);
      }
    }
  }

  /** windfall apples under the apple tree: tiny (no collision), squashed by wheels, resting on the live ground */
  private fallenApples(r: () => number): void {
    const apple = OBSTACLES.find((o) => o.id === 'apple');
    if (!apple) return;
    const N = 9;
    const geo = new THREE.SphereGeometry(APPLE_R, 12, 9);
    geo.scale(1, 0.92, 1);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.38, metalness: 0 });
    const mesh = new THREE.InstancedMesh(geo, mat, N);
    mesh.name = 'fallenApples';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const col = new THREE.Color();
    for (let i = 0; i < N; i++) {
      const a = r() * Math.PI * 2, d = 0.4 + r() * (apple.canopyRadius ?? 2) * 0.9;
      const x = apple.x + Math.cos(a) * d, z = apple.z + Math.sin(a) * d;
      col.copy(r() < 0.6 ? srgb(0xa02818) : srgb(0x8a9a30)).multiplyScalar(0.8);
      const it: Inst = {
        mesh, x, z, y: this.ground.heightAt(x, z), rot: r() * Math.PI * 2, s: 0.9 + r() * 0.2, idx: i, flat: 0, dirX: 0, dirZ: 1,
        squash: true, tx: (r() - 0.5) * 0.8, tz: (r() - 0.5) * 0.8,
      };
      this.setMatrix(it);
      mesh.setColorAt(i, col);
      this.inst.push(it);
      this.fruitInst.push(it);
      const key = Math.floor(x) * 1000 + Math.floor(z);
      let cell = this.grid.get(key);
      if (!cell) this.grid.set(key, (cell = []));
      cell.push(it);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    cullBounds(mesh);
    this.meshes.push(mesh);
    this.root.add(mesh);
  }
}

/**
 * Frustum-cull instanced plants by the bounds of all their instances (padded for sway / push / being run over), so
 * the lamp shadow maps and the puddle reflection skip beds that are nowhere near them.
 */
function cullBounds(mesh: THREE.InstancedMesh): void {
  mesh.computeBoundingSphere();
  mesh.computeBoundingBox();
  if (mesh.boundingSphere) mesh.boundingSphere.radius += 0.4;
  if (mesh.boundingBox) mesh.boundingBox.expandByScalar(0.4);
  mesh.frustumCulled = true;
}
