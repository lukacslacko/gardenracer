// The four coil-over springs as one skinned mesh whose helix is re-laid every frame from the live shock length:
// closed end coils keep their wire-to-wire pitch, the active coils share the remaining length, so the spring
// visibly compresses / extends with the suspension. Each spring lives in its shock-body bone frame (axis -y from
// the top eye). Only the y coordinate changes per frame; normals are pitch-independent. Owner: car-model.
import * as THREE from 'three';
import type { CarRig } from './modelRig';
import { SHOCK } from './modelRig';

const SEG_PER_TURN = 20;
const RADIAL = 6;
/** pitch transition width between closed and active coils (turns) */
const RAMP = 0.45;

export class SpringSet {
  readonly geometry: THREE.BufferGeometry;
  private readonly pos: Float32Array;
  /** per vertex: integral of the "closed" weight A(t) and the "active" weight B(t), plus the axial tube offset */
  private readonly A: Float32Array;
  private readonly B: Float32Array;
  private readonly off: Float32Array;
  private readonly vertsPerSpring: number;
  private A_K = 0;
  private B_K = 0;

  constructor(private readonly rig: CarRig) {
    const K = SHOCK.turns;
    const rings = Math.round(K * SEG_PER_TURN) + 1;
    this.vertsPerSpring = rings * RADIAL;
    const n = this.vertsPerSpring * 4;
    const pos = new Float32Array(n * 3);
    const nor = new Float32Array(n * 3);
    const A = new Float32Array(n);
    const B = new Float32Array(n);
    const off = new Float32Array(n);
    const skinIndex = new Uint16Array(n * 4);
    const skinWeight = new Float32Array(n * 4);
    const idx: number[] = [];
    // numeric integration of the active weight along t
    const ringA = new Float32Array(rings);
    const ringB = new Float32Array(rings);
    const c = SHOCK.closed;
    const wAct = (t: number): number => {
      const a = smooth((t - c + RAMP / 2) / RAMP);
      const b = smooth((K - c + RAMP / 2 - t) / RAMP);
      return Math.min(a, b);
    };
    let accA = 0, accB = 0;
    const dt = K / (rings - 1);
    for (let r = 0; r < rings; r++) {
      const t = r * dt;
      if (r > 0) {
        const w = (wAct(t) + wAct(t - dt)) / 2;
        accA += (1 - w) * dt;
        accB += w * dt;
      }
      ringA[r] = accA;
      ringB[r] = accB;
    }
    this.A_K = accA;
    this.B_K = accB;
    const wireR = SHOCK.wire / 2;
    for (let s = 0; s < 4; s++) {
      const bone = rig.corners[s].bShockBody;
      // left-side springs wind the other way (mirror-image, like real matched pairs)
      const hand = rig.corners[s].sx > 0 ? 1 : -1;
      for (let r = 0; r < rings; r++) {
        const th = hand * r * dt * Math.PI * 2;
        const ct = Math.cos(th), st = Math.sin(th);
        for (let k = 0; k < RADIAL; k++) {
          const ph = (k / RADIAL) * Math.PI * 2;
          const cp = Math.cos(ph), sp = Math.sin(ph);
          const v = s * this.vertsPerSpring + r * RADIAL + k;
          const rad = SHOCK.coilR + wireR * cp;
          pos[v * 3] = rad * ct;
          pos[v * 3 + 2] = rad * st;
          nor[v * 3] = cp * ct;
          nor[v * 3 + 1] = sp;
          nor[v * 3 + 2] = cp * st;
          A[v] = ringA[r];
          B[v] = ringB[r];
          off[v] = wireR * sp;
          skinIndex[v * 4] = bone;
          skinWeight[v * 4] = 1;
        }
      }
      const base = s * this.vertsPerSpring;
      for (let r = 0; r < rings - 1; r++) {
        for (let k = 0; k < RADIAL; k++) {
          const k1 = (k + 1) % RADIAL;
          const a = base + r * RADIAL + k, b = base + r * RADIAL + k1;
          const cc = base + (r + 1) * RADIAL + k, d = base + (r + 1) * RADIAL + k1;
          if (hand > 0) idx.push(a, b, cc, b, d, cc);
          else idx.push(a, cc, b, b, cc, d);
        }
      }
    }
    this.pos = pos;
    this.A = A;
    this.B = B;
    this.off = off;
    const g = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(pos, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', pa);
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndex, 4));
    g.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
    g.setIndex(idx);
    this.geometry = g;
    this.update();
  }

  /** Re-lay all four helices from the rig's current shock lengths. */
  update(): void {
    const d = SHOCK.wire;
    const pos = this.pos;
    const A = this.A, B = this.B, off = this.off;
    const per = this.vertsPerSpring;
    for (let s = 0; s < 4; s++) {
      const L = this.rig.corners[s].shockLen;
      const free = Math.max(L - SHOCK.collarBottom - SHOCK.cupTop - d, this.A_K * d + this.B_K * d * 1.05);
      const pitch = (free - this.A_K * d) / this.B_K;
      const top = -SHOCK.collarBottom - d / 2;
      const end = (s + 1) * per;
      for (let v = s * per; v < end; v++) {
        pos[v * 3 + 1] = top - (A[v] * d + B[v] * pitch) + off[v];
      }
    }
    (this.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }
}

function smooth(x: number): number {
  const t = x < 0 ? 0 : x > 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}
