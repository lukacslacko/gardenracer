// Procedural trees: recursive tapered branch tubes (bark textures + normal maps) and alpha-tested leaf cards from
// the foliage atlas, swaying in the wind in the vertex shader. Species: oak, birch, apple, spruce, maple.
// Everything for all trees is merged into a handful of draw calls. Owner: garden agent.
import * as THREE from 'three';
import { rng } from '../core/math';
import { GeoBuilder } from './geoBuilder';
import { LEAF, type LeafAtlas } from './leafAtlas';
import { srgb } from './gardenShared';

export type Species = 'oak' | 'birch' | 'apple' | 'spruce' | 'maple' | 'sycamore' | 'conifer' | 'poplar';

interface LevelP {
  /** children per parent [min, max] */
  n: [number, number];
  /** spawn range along the parent */
  t0: number;
  t1: number;
  /** angle from parent direction (rad) [min, max] */
  angle: [number, number];
  /** child length = parent length * ratio [min, max] */
  len: [number, number];
  /** child radius = parent radius at spawn * radRatio */
  radRatio: number;
  segs: number;
  radial: number;
  /** droop per unit length */
  gravity: number;
  /** upward tendency per segment */
  up: number;
  /** random bending per segment */
  wobble: number;
  /** end radius / start radius */
  tip: number;
  /** child length multiplier as a function of spawn position (conical crowns etc.) */
  profile?: (t: number) => number;
}

interface SpeciesP {
  levels: LevelP[];
  trunkLen: number;
  trunkLean: number;
  /** bark: 'rough' | 'birch', tint (linear) and texture world size (m around, m along) */
  bark: 'rough' | 'birch';
  barkTint: THREE.Color;
  barkTex: [number, number];
  leafCell: number;
  /** card width, length (m) */
  leafSize: [number, number];
  leavesPerTwig: [number, number];
  /** branch levels that carry leaves */
  leafLevels: number[];
  /** along-branch start of leaves */
  leafT0: number;
  leafColor: THREE.Color;
  leafColorVar: number;
  /** crown ellipsoid: base height fraction of tree height */
  crownBase: number;
  /** how strongly branches are kept inside the crown envelope */
  envelope: number;
  /** cards hang (birch) or face up (spruce) */
  cardMode: 'outward' | 'hang' | 'flat';
  /** root flare amount */
  flare: number;
  /** extra leaves directly on the parent of the last level (fills the crown) */
  fillLeaves?: number;
}

const D = Math.PI / 180;

function species(kind: Species, height: number, canopy: number): SpeciesP {
  switch (kind) {
    case 'oak':
      return {
        trunkLen: height * 0.3, trunkLean: 0.06, bark: 'rough', barkTint: srgb(0xe4dcd0), barkTex: [0.4, 0.8],
        levels: [
          { n: [1, 1], t0: 0, t1: 0, angle: [0, 0], len: [1, 1], radRatio: 1, segs: 7, radial: 16, gravity: 0, up: 0.02, wobble: 0.06, tip: 0.72 },
          { n: [5, 6], t0: 0.55, t1: 1.0, angle: [40 * D, 68 * D], len: [1.25, 1.6], radRatio: 0.62, segs: 8, radial: 10, gravity: 0.0, up: 0.03, wobble: 0.2, tip: 0.35 },
          { n: [7, 9], t0: 0.15, t1: 1.0, angle: [35 * D, 65 * D], len: [0.45, 0.65], radRatio: 0.55, segs: 5, radial: 6, gravity: 0.02, up: 0.06, wobble: 0.2, tip: 0.3 },
          { n: [7, 9], t0: 0.2, t1: 1.0, angle: [35 * D, 70 * D], len: [0.35, 0.55], radRatio: 0.6, segs: 3, radial: 3, gravity: 0.03, up: 0.05, wobble: 0.2, tip: 0.3 },
        ],
        leafCell: LEAF.oak, leafSize: [0.5, 0.55], leavesPerTwig: [5, 6], leafLevels: [3], leafT0: 0.2,
        leafColor: srgb(0xf0f4e4), leafColorVar: 0.18, crownBase: 0.3, envelope: 0.6, cardMode: 'outward', flare: 0.45, fillLeaves: 1,
      };
    case 'sycamore':
      return {
        ...species('oak', height, canopy),
        trunkLen: height * 0.38, barkTint: srgb(0xe8e4d8),
        leafCell: LEAF.sycamore, leafColor: srgb(0xffffff), leafColorVar: 0.15,
      };
    case 'birch':
      return {
        trunkLen: height * 0.95, trunkLean: 0.05, bark: 'birch', barkTint: srgb(0xffffff), barkTex: [0.5, 1.0],
        levels: [
          { n: [1, 1], t0: 0, t1: 0, angle: [0, 0], len: [1, 1], radRatio: 1, segs: 12, radial: 12, gravity: 0, up: 0.02, wobble: 0.04, tip: 0.1 },
          { n: [16, 20], t0: 0.3, t1: 0.95, angle: [35 * D, 55 * D], len: [0.26, 0.34], radRatio: 0.35, segs: 7, radial: 5, gravity: 0.16, up: 0.02, wobble: 0.1, tip: 0.25,
            profile: (t) => 1.25 - 0.75 * t },
          { n: [5, 7], t0: 0.25, t1: 1.0, angle: [25 * D, 45 * D], len: [0.45, 0.65], radRatio: 0.5, segs: 4, radial: 3, gravity: 0.5, up: 0, wobble: 0.08, tip: 0.3 },
        ],
        leafCell: LEAF.birch, leafSize: [0.3, 0.4], leavesPerTwig: [5, 6], leafLevels: [2], leafT0: 0.1,
        leafColor: srgb(0xffffff), leafColorVar: 0.15, crownBase: 0.3, envelope: 0.4, cardMode: 'hang', flare: 0.25,
      };
    case 'apple':
      return {
        trunkLen: height * 0.32, trunkLean: 0.1, bark: 'rough', barkTint: srgb(0xc8b8a4), barkTex: [0.25, 0.5],
        levels: [
          { n: [1, 1], t0: 0, t1: 0, angle: [0, 0], len: [1, 1], radRatio: 1, segs: 4, radial: 12, gravity: 0, up: 0.0, wobble: 0.1, tip: 0.8 },
          { n: [4, 5], t0: 0.75, t1: 1.0, angle: [32 * D, 55 * D], len: [1.6, 2.0], radRatio: 0.62, segs: 7, radial: 8, gravity: 0.0, up: 0.035, wobble: 0.28, tip: 0.3 },
          { n: [6, 8], t0: 0.15, t1: 1.0, angle: [35 * D, 65 * D], len: [0.4, 0.6], radRatio: 0.5, segs: 4, radial: 5, gravity: 0.03, up: 0.05, wobble: 0.3, tip: 0.3 },
          { n: [4, 6], t0: 0.3, t1: 1.0, angle: [35 * D, 70 * D], len: [0.35, 0.55], radRatio: 0.6, segs: 2, radial: 3, gravity: 0.04, up: 0.05, wobble: 0.2, tip: 0.4 },
        ],
        leafCell: LEAF.apple, leafSize: [0.42, 0.48], leavesPerTwig: [3, 5], leafLevels: [3], leafT0: 0.1,
        leafColor: srgb(0xf4f8ec), leafColorVar: 0.15, crownBase: 0.38, envelope: 0.7, cardMode: 'outward', flare: 0.3, fillLeaves: 1,
      };
    case 'spruce':
    case 'conifer':
      return {
        trunkLen: height * 0.98, trunkLean: 0.01, bark: 'rough', barkTint: srgb(0xd0a088), barkTex: [0.3, 0.6],
        levels: [
          { n: [1, 1], t0: 0, t1: 0, angle: [0, 0], len: [1, 1], radRatio: 1, segs: 14, radial: 10, gravity: 0, up: 0.02, wobble: 0.015, tip: 0.04 },
          { n: [0, 0], t0: 0, t1: 0, angle: [96 * D, 112 * D], len: [1, 1], radRatio: 0.22, segs: 5, radial: 4, gravity: 0.065, up: 0.012, wobble: 0.05, tip: 0.2 },
          { n: [7, 9], t0: 0.15, t1: 0.95, angle: [55 * D, 75 * D], len: [0.25, 0.4], radRatio: 0.5, segs: 2, radial: 3, gravity: 0.15, up: 0, wobble: 0.08, tip: 0.4,
            profile: (t) => 1.15 - 0.7 * t },
        ],
        leafCell: LEAF.spruce, leafSize: [0.5, 0.5], leavesPerTwig: [2, 2], leafLevels: [1, 2], leafT0: 0.0,
        leafColor: kind === 'spruce' ? srgb(0xe0f0f0) : srgb(0xf0f8e0), leafColorVar: 0.12, crownBase: 0.1, envelope: 0, cardMode: 'flat', flare: 0.25,
      };
    case 'poplar':
      return {
        trunkLen: height * 0.95, trunkLean: 0.02, bark: 'rough', barkTint: srgb(0xe0dcd0), barkTex: [0.3, 0.6],
        levels: [
          { n: [1, 1], t0: 0, t1: 0, angle: [0, 0], len: [1, 1], radRatio: 1, segs: 10, radial: 8, gravity: 0, up: 0.02, wobble: 0.03, tip: 0.1 },
          { n: [22, 26], t0: 0.12, t1: 0.95, angle: [12 * D, 24 * D], len: [0.28, 0.36], radRatio: 0.35, segs: 4, radial: 4, gravity: 0, up: 0.04, wobble: 0.08, tip: 0.3,
            profile: (t) => 1.0 - 0.6 * t },
          { n: [4, 5], t0: 0.2, t1: 1.0, angle: [20 * D, 35 * D], len: [0.4, 0.55], radRatio: 0.5, segs: 2, radial: 3, gravity: 0, up: 0.05, wobble: 0.1, tip: 0.4 },
        ],
        leafCell: LEAF.beech, leafSize: [0.6, 0.65], leavesPerTwig: [5, 6], leafLevels: [2], leafT0: 0.05,
        leafColor: srgb(0xf4fae8), leafColorVar: 0.15, crownBase: 0.12, envelope: 0.9, cardMode: 'outward', flare: 0.1,
      };
    case 'maple':
    default:
      return {
        trunkLen: height * 0.9, trunkLean: 0.04, bark: 'rough', barkTint: srgb(0xd8d6cc), barkTex: [0.2, 0.4],
        levels: [
          { n: [1, 1], t0: 0, t1: 0, angle: [0, 0], len: [1, 1], radRatio: 1, segs: 9, radial: 10, gravity: 0, up: 0.03, wobble: 0.04, tip: 0.12 },
          { n: [10, 12], t0: 0.38, t1: 0.95, angle: [28 * D, 45 * D], len: [0.3, 0.4], radRatio: 0.45, segs: 5, radial: 5, gravity: 0.0, up: 0.04, wobble: 0.12, tip: 0.3,
            profile: (t) => 1.2 - 0.7 * t },
          { n: [4, 6], t0: 0.2, t1: 1.0, angle: [30 * D, 50 * D], len: [0.4, 0.6], radRatio: 0.5, segs: 3, radial: 3, gravity: 0.02, up: 0.04, wobble: 0.12, tip: 0.35 },
        ],
        leafCell: LEAF.maple, leafSize: [0.48, 0.52], leavesPerTwig: [3, 4], leafLevels: [2], leafT0: 0.15,
        leafColor: srgb(0xffffff), leafColorVar: 0.15, crownBase: 0.35, envelope: 0.6, cardMode: 'outward', flare: 0.2, fillLeaves: 1,
      };
  }
}

export interface TreeDef {
  kind: Species;
  x: number;
  z: number;
  /** ground height at the base */
  y: number;
  height: number;
  canopy: number;
  /** trunk radius at the base (collision radius) */
  radius: number;
  seed: number;
  shake: number;
  /** leaf density multiplier (background trees use fewer, larger cards) */
  density?: number;
  /** override ground height sampler for roots */
}

export interface TreeBuilders {
  rough: GeoBuilder;
  birch: GeoBuilder;
  leaves: GeoBuilder;
  /** fruit (apples) */
  fruit: GeoBuilder;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();

function randRange(r: () => number, a: [number, number]): number {
  return a[0] + (a[1] - a[0]) * r();
}

/** perpendicular unit vector to d */
function perp(d: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  if (Math.abs(d.y) < 0.9) out.set(0, 1, 0);
  else out.set(1, 0, 0);
  return out.cross(d).normalize();
}

interface Branch {
  pts: THREE.Vector3[];
  radii: number[];
  bends: number[];
  len: number;
  level: number;
  phase: number;
}

export class TreeGenerator {
  private readonly leafRect: [number, number, number, number][];
  /** total generated leaf cards (stats) */
  cards = 0;

  constructor(private readonly b: TreeBuilders, atlas: LeafAtlas) {
    this.leafRect = [];
    for (let i = 0; i < atlas.cols * atlas.rows; i++) this.leafRect.push(atlas.rect(i));
  }

  build(def: TreeDef): void {
    const sp = species(def.kind, def.height, def.canopy);
    const lowDetail = (def.density ?? 1) < 1;
    if (lowDetail && sp.levels.length > 2 && sp.cardMode !== 'flat') {
      // background trees: drop the twig level, leaves sit on the last remaining level
      sp.levels = sp.levels.slice(0, -1).map((l) => ({ ...l, radial: Math.max(3, Math.round(l.radial * 0.6)), segs: Math.max(2, l.segs - 2) }));
      sp.leafLevels = [sp.levels.length - 1];
      sp.leavesPerTwig = [sp.leavesPerTwig[0] * 3, sp.leavesPerTwig[1] * 3];
      sp.leafT0 = Math.min(sp.leafT0, 0.12);
      sp.fillLeaves = undefined;
    }
    const r = rng(def.seed * 7919 + 13);
    const base = new THREE.Vector3(def.x, def.y, def.z);
    const crownC = new THREE.Vector3(def.x, def.y + def.height * (sp.crownBase + (1 - sp.crownBase) * 0.5), def.z);
    const crownR = new THREE.Vector3(def.canopy, def.height * (1 - sp.crownBase) * 0.5, def.canopy);
    const ctx: GrowCtx = { def, sp, r, crownC, crownR, base, phase0: r() };

    // trunk
    const lean = new THREE.Vector3((r() - 0.5) * 2, 0, (r() - 0.5) * 2).normalize().multiplyScalar(sp.trunkLean);
    const dir = new THREE.Vector3(lean.x, 1, lean.z).normalize();
    const start = base.clone();
    start.y -= 0.15; // sink into the ground
    // the flared, buttressed base (a few cm above the ground) must match the collision radius
    const flareK = (1 + sp.flare * 0.6 * Math.exp(-0.03 / 0.09)) * (sp.flare > 0.2 ? 1.06 : 1);
    this.grow(ctx, 0, start, dir, sp.trunkLen + 0.15, def.radius / flareK, 0, ctx.phase0);
    if (def.kind === 'spruce' || def.kind === 'conifer') this.whorls(ctx);
  }

  private grow(ctx: GrowCtx, level: number, start: THREE.Vector3, dir: THREE.Vector3, len: number, rad: number, bend0: number, phase: number): void {
    const { sp, r, def } = ctx;
    const L = sp.levels[level];
    const segs = L.segs;
    const pts: THREE.Vector3[] = [start.clone()];
    const radii: number[] = [];
    const bends: number[] = [];
    const d = dir.clone();
    const p = start.clone();
    const segLen = len / segs;
    const tmp = new THREE.Vector3();
    for (let s = 1; s <= segs; s++) {
      // random bend
      tmp.set(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(L.wobble * 2);
      d.add(tmp);
      d.y += L.up - L.gravity * segLen * (s / segs) * 4;
      // keep inside the crown envelope
      if (sp.envelope > 0 && level > 0) {
        const ex = (p.x - ctx.crownC.x) / ctx.crownR.x;
        const ey = (p.y - ctx.crownC.y) / ctx.crownR.y;
        const ez = (p.z - ctx.crownC.z) / ctx.crownR.z;
        const e = Math.sqrt(ex * ex + ey * ey + ez * ez);
        if (e > 0.85) {
          tmp.subVectors(ctx.crownC, p).normalize().multiplyScalar(sp.envelope * (e - 0.85) * 1.5);
          d.add(tmp);
        }
      }
      d.normalize();
      p.addScaledVector(d, segLen);
      pts.push(p.clone());
    }
    const totalH = def.height;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      let rr = rad * (1 - (1 - L.tip) * t);
      if (level === 0) {
        // root flare + buttresses near the ground
        const hy = pts[i].y - def.y;
        rr *= 1 + sp.flare * Math.exp(-Math.max(hy, 0) / 0.09) * 0.6;
      }
      radii.push(Math.max(rr, 0.004));
      const along = (t * len) / totalH;
      bends.push(Math.min(1, level === 0 ? t * 0.25 : bend0 + along * 1.6));
    }
    const br: Branch = { pts, radii, bends, len, level, phase };
    if (!(sp.cardMode === 'flat' && level >= 2) && !((def.density ?? 1) < 1 && rad < 0.01)) this.emitTube(ctx, br);

    // children
    if (level + 1 < sp.levels.length) {
      const C = sp.levels[level + 1];
      const n = Math.round(randRange(r, C.n));
      const az0 = r() * Math.PI * 2;
      for (let k = 0; k < n; k++) {
        const t = C.t0 + (C.t1 - C.t0) * ((k + 0.25 + r() * 0.5) / Math.max(1, n));
        const [pp, pd, pr, pb] = this.sampleBranch(br, t);
        const az = az0 + k * 2.39996 + (r() - 0.5) * 0.5;
        const ang = randRange(r, C.angle);
        const axis = perp(pd, _a).applyAxisAngle(pd, az);
        const cd = pd.clone().applyAxisAngle(axis, ang);
        let cl = len * randRange(r, C.len) * (C.profile ? C.profile(t) : 1);
        if (level === 0 && sp.levels[1].n[0] >= 4 && sp.levels.length === 4) {
          // big limbs: length relative to the crown radius rather than the short trunk
          cl = def.canopy * randRange(r, [0.95, 1.2]);
        }
        const crad = Math.min(pr * C.radRatio, pr * 0.9);
        // start slightly inside the parent so joints are closed
        const st = pp.clone().addScaledVector(cd, -crad * 0.5);
        this.grow(ctx, level + 1, st, cd, cl, crad, pb, level === 0 ? r() : phase + (r() - 0.5) * 0.3);
      }
    }
    // leaves
    if (sp.leafLevels.includes(level) || (sp.fillLeaves && level === sp.levels.length - 2)) {
      const fill = !sp.leafLevels.includes(level);
      const dens = def.density ?? 1;
      const nL = Math.max(1, Math.round(randRange(r, sp.leavesPerTwig) * dens * (fill ? 0.5 : 1)));
      for (let i = 0; i < nL; i++) {
        const t = fill ? 0.55 + 0.45 * r() : sp.leafT0 + (1 - sp.leafT0) * ((i + r()) / nL);
        this.leafCard(ctx, br, t, fill);
      }
    }
  }

  /** spruce: whorls of near-horizontal branches along the trunk, length shrinking towards the top */
  private whorls(ctx: GrowCtx): void {
    const { def, r } = ctx;
    const y0 = 0.75;
    const y1 = def.height - 0.25;
    let y = y0;
    let w = 0;
    while (y < y1) {
      const t = (y - y0) / (y1 - y0);
      const n = 5 + Math.floor(r() * 2);
      const az0 = r() * Math.PI * 2;
      for (let k = 0; k < n; k++) {
        const az = az0 + (k / n) * Math.PI * 2 + (r() - 0.5) * 0.4;
        const L = Math.max(0.25, def.canopy * Math.pow(1 - t, 0.85) * (0.95 + 0.3 * r()) + 0.15);
        const dip = (96 + r() * 12 - t * 26) * D;
        const cd = new THREE.Vector3(Math.cos(az) * Math.sin(dip), Math.cos(dip), Math.sin(az) * Math.sin(dip)).normalize();
        const trunkR = def.radius * (1 - t * 0.9);
        const st = new THREE.Vector3(def.x, def.y + y, def.z);
        this.grow(ctx, 1, st, cd, L, Math.max(0.012, trunkR * 0.32), 0.1 + t * 0.2, r());
      }
      // annual whorls: distinct tiers with see-through gaps between them
      y += 0.33 + r() * 0.12;
      w++;
    }
  }

  private sampleBranch(b: Branch, t: number): [THREE.Vector3, THREE.Vector3, number, number] {
    const n = b.pts.length - 1;
    const f = Math.min(t, 0.9999) * n;
    const i = Math.floor(f);
    const u = f - i;
    const p = new THREE.Vector3().lerpVectors(b.pts[i], b.pts[i + 1], u);
    const d = new THREE.Vector3().subVectors(b.pts[i + 1], b.pts[i]).normalize();
    const rr = b.radii[i] + (b.radii[i + 1] - b.radii[i]) * u;
    const bb = b.bends[i] + (b.bends[i + 1] - b.bends[i]) * u;
    return [p, d, rr, bb];
  }

  private emitTube(ctx: GrowCtx, br: Branch): void {
    const { sp, def, r } = ctx;
    const g = sp.bark === 'birch' && br.level <= 1 ? this.b.birch : this.b.rough;
    const L = sp.levels[br.level];
    const circ = Math.PI * 2 * br.radii[0];
    const uRep = Math.max(1, Math.round(circ / sp.barkTex[0]));
    const vPer = 1 / sp.barkTex[1] * (br.level === 0 ? 1 : 1.6);
    g.setSway(0, br.phase, def.shake, 0);
    // colour: darker/greener at the base (moss on the north side), slightly lighter on thin twigs
    const tint = sp.barkTint;
    const baseY = def.y;
    const twigLight = br.level >= 2 ? 0.85 : 1;
    const tw = sp.bark === 'birch' && br.level >= 2 ? srgb(0x4a3a30) : null;
    const startIdx = g.vertexCount;
    g.setColor(tw ?? tint, twigLight);
    const flare = sp.flare;
    const noise = br.level === 0 && flare > 0.2
      ? (_ring: number, a: number) => 1 + 0.12 * Math.sin(a * 5 + ctx.phase0 * 6) * Math.exp(-Math.max(br.pts[_ring].y - def.y, 0) / 0.25)
      : undefined;
    g.tube(br.pts, br.radii, L.radial, uRep, vPer, br.bends, true, r() * 3, noise);
    // per-vertex colour pass (moss + soil at the base, AO under the crown)
    for (let i = startIdx; i < g.vertexCount; i++) {
      const y = g.p[i * 3 + 1] - baseY;
      const nz = g.n[i * 3 + 2];
      const ny = g.n[i * 3 + 1];
      let k = 1;
      let gr = 0;
      if (br.level === 0) {
        k *= 0.55 + 0.45 * Math.min(1, Math.max(0, y / 0.6));
        gr = Math.max(0, -nz) * Math.exp(-Math.max(y, 0) / 1.4) * (sp.bark === 'birch' ? 0.3 : 0.6);
      }
      gr += Math.max(0, ny) * 0.25 * (br.level <= 1 ? 1 : 0);
      const c = g.c;
      c[i * 3] = c[i * 3] * k * (1 - gr * 0.55);
      c[i * 3 + 1] = c[i * 3 + 1] * k * (1 - gr * 0.1);
      c[i * 3 + 2] = c[i * 3 + 2] * k * (1 - gr * 0.7);
    }
  }

  private leafCard(ctx: GrowCtx, br: Branch, t: number, fill: boolean): void {
    const { sp, r, def } = ctx;
    const g = this.b.leaves;
    const [p, d, , bend] = this.sampleBranch(br, t);
    const dens = def.density ?? 1;
    const scale = (0.8 + 0.4 * r()) * (dens < 1 ? 1 / Math.sqrt(dens) : 1);
    const W = sp.leafSize[0] * scale;
    const Lh = sp.leafSize[1] * scale;
    // outward direction from the crown axis
    const out = _b.set(p.x - def.x, 0, p.z - def.z);
    if (out.lengthSq() < 1e-6) out.set(r() - 0.5, 0, r() - 0.5);
    out.normalize();
    let up: THREE.Vector3;
    let nrm: THREE.Vector3;
    if (sp.cardMode === 'hang') {
      // hanging curtain: card up-axis points mostly down, facing outwards
      up = new THREE.Vector3((r() - 0.5) * 0.9, -1, (r() - 0.5) * 0.9).add(d.clone().multiplyScalar(0.5)).normalize();
      const fa = r() * Math.PI * 2;
      nrm = out.clone().multiplyScalar(0.5).add(new THREE.Vector3(Math.cos(fa), 0.2, Math.sin(fa))).normalize();
    } else if (sp.cardMode === 'flat') {
      // conifer fronds: along the branch, lying roughly flat, tips drooping
      up = d.clone().add(new THREE.Vector3((r() - 0.5) * 0.9, -0.15 - r() * 0.2, (r() - 0.5) * 0.9)).normalize();
      nrm = new THREE.Vector3((r() - 0.5) * 0.6, 1, (r() - 0.5) * 0.6).normalize();
    } else {
      up = d.clone().add(new THREE.Vector3((r() - 0.5) * 1.2, (r() - 0.3) * 0.8, (r() - 0.5) * 1.2)).normalize();
      nrm = out.clone().multiplyScalar(0.6).add(new THREE.Vector3((r() - 0.5) * 1.2, 0.5 + r() * 0.6, (r() - 0.5) * 1.2)).normalize();
    }
    const side = new THREE.Vector3().crossVectors(up, nrm);
    if (side.lengthSq() < 1e-6) perp(up, side);
    side.normalize();
    const fn = new THREE.Vector3().crossVectors(side, up).normalize();
    // spherical normal from the crown centre, blended with the card normal
    const sph = new THREE.Vector3().subVectors(p, ctx.crownC);
    sph.x /= ctx.crownR.x;
    sph.y /= ctx.crownR.y;
    sph.z /= ctx.crownR.z;
    const depth = Math.min(1, sph.length());
    sph.normalize();
    if (sp.cardMode === 'flat') sph.lerp(new THREE.Vector3(0, 1, 0), 0.35).normalize();
    const nn = sph.clone().multiplyScalar(0.82).addScaledVector(fn, fn.dot(sph) >= 0 ? 0.18 : -0.18).normalize();
    // colour: species tint with variation, ambient occlusion deeper in the crown and lower down
    const relH = (p.y - def.y) / def.height;
    const ao = (0.5 + 0.5 * Math.pow(depth, 1.2)) * (0.85 + 0.15 * Math.min(1, relH * 1.3)) * (fill ? 0.9 : 1);
    const v = 1 + (r() - 0.5) * 2 * sp.leafColorVar;
    const hueShift = (r() - 0.5) * sp.leafColorVar;
    const col = sp.leafColor;
    // conifers: fresh, lighter growth towards the branch tips
    const bright = def.kind === 'spruce' || def.kind === 'conifer' ? 1.3 + 0.45 * t * (br.level === 1 ? 1 : 0.6) : 1.2;
    g.setColor([col.r * v * (1 + hueShift) * ao * bright, col.g * v * ao * bright, col.b * v * (1 - hueShift) * ao * bright]);
    g.setSway(Math.min(1, bend + 0.12), br.phase + r() * 0.15, def.shake, 0.6 + 0.4 * r());
    const rect = this.leafRect[sp.leafCell];
    const flip = r() < 0.5;
    const u0 = flip ? rect[2] : rect[0], u1 = flip ? rect[0] : rect[2];
    // base slightly behind the attach point so the drawn twig meets the branch; slight fold along the middle
    const bx = p.x - up.x * Lh * 0.08, by = p.y - up.y * Lh * 0.08, bz = p.z - up.z * Lh * 0.08;
    const fold = W * 0.12;
    const mid = (s: number, l: number): [number, number, number] => [
      bx + side.x * W * s + up.x * Lh * l + fn.x * fold * (1 - Math.abs(s) * 2),
      by + side.y * W * s + up.y * Lh * l + fn.y * fold * (1 - Math.abs(s) * 2),
      bz + side.z * W * s + up.z * Lh * l + fn.z * fold * (1 - Math.abs(s) * 2),
    ];
    const droop = sp.cardMode === 'outward' ? 0.12 : 0.05;
    const verts: Array<[number, number, number, number, number]> = [];
    const simple = (def.density ?? 1) < 1;
    const Ls = simple ? [0, 1] : [0, 0.5, 1];
    const Ss = simple ? [-0.5, 0.5] : [-0.5, 0, 0.5];
    for (const l of Ls) {
      for (const s of Ss) {
        const q = mid(s, l);
        q[1] -= droop * Lh * l * l;
        verts.push([q[0], q[1], q[2], u0 + (u1 - u0) * (s + 0.5), rect[1] + (rect[3] - rect[1]) * l]);
      }
    }
    const i0 = g.vertexCount;
    for (const vv of verts) g.v(vv[0], vv[1], vv[2], nn.x, nn.y, nn.z, vv[3], vv[4]);
    const nc = Ss.length;
    for (let row = 0; row < Ls.length - 1; row++) {
      for (let colI = 0; colI < nc - 1; colI++) {
        const a = i0 + row * nc + colI;
        g.quad(a, a + 1, a + 1 + nc, a + nc);
      }
    }
    this.cards++;
    // apples hanging under the leaves
    if (def.kind === 'apple' && !fill && r() < 0.07) {
      const ar = 0.032 + r() * 0.01;
      const red = r();
      const fc = red < 0.7 ? srgb(0xb0281c).lerp(srgb(0xd0a030), r() * 0.35) : srgb(0x9cb83c);
      this.b.fruit.setColor(fc);
      this.b.fruit.setSway(Math.min(1, bend + 0.15), br.phase, def.shake, 0.3);
      const geo = new THREE.SphereGeometry(ar, 10, 8);
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(p.x + side.x * 0.05, p.y - ar - 0.03, p.z + side.z * 0.05),
        _q.setFromEuler(new THREE.Euler(r() * 0.5, r() * 6, 0)),
        new THREE.Vector3(1, 0.9, 1),
      );
      this.b.fruit.addGeometry(geo, m);
      geo.dispose();
    }
  }
}

interface GrowCtx {
  def: TreeDef;
  sp: SpeciesP;
  r: () => number;
  crownC: THREE.Vector3;
  crownR: THREE.Vector3;
  base: THREE.Vector3;
  phase0: number;
}
