// 3D markers for the active track's gates, designed to read clearly from the chase / cockpit cameras without
// cluttering the garden:
//   * gate ends anchored to a tree or lamp get a fabric ribbon tied around the trunk/post at ~0.4 m with a numbered
//     pennant flying into the gap; other ends (bushes, rocks, shed, fence, free points) get a thin marker cane with
//     the same pennant, planted just outside the obstacle's body on the gate line;
//   * a light line hugging the terrain (sampled from GroundSim, raised over unflattened grass) spans the passage:
//     dashed for normal gates, chequered for start/finish, with animated chevrons on the NEXT gate;
//   * states: next gate bright + pulsing, upcoming normal, passed (this lap) dimmed; emissive at night for bloom.
//   * the NEXT gate also gets a soft vertical light beacon at both ends so it can be found from across the garden.
// Everything is 5 draw calls (strip, canes, pennants, ribbons, beacons) regardless of gate count. Owner: track agent.
import * as THREE from 'three';
import type { Gate, LapState, TrackDef } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { OBSTACLE_BY_ID } from '../world/layout';
import { FENCE_ANCHOR, obstacleHit } from './trackGeom';

const MAX_GATES = 64;
const MAX_ENDS = MAX_GATES * 2;
const RIBBON_H = 0.4;
const CANE_H = 0.6;
const CANE_H_SF = 0.72;
const FLAG_L = 0.21;
const FLAG_H = 0.135;
const BEACON_W = 0.17;
const BEACON_H = 1.6;
const STRIP_HALF = 0.36;
const STRIP_STEP = 0.08;

/** Per-gate visual state. */
const enum GS {
  Upcoming = 0,
  Next = 1,
  Passed = 2,
}

// colours are linear (THREE.Color converts from sRGB hex); blue / yellow: the safest pair for colour-blind players, and both pop against lawn and soil
const COL_UPCOMING = new THREE.Color('#2f9be0');
const COL_NEXT = new THREE.Color('#ffd21a');
const COL_PASSED = new THREE.Color('#a3a8ab');
const COL_SF = new THREE.Color('#f4f4f0');

interface EndInfo {
  gate: number;
  ring: boolean;
  /** cane base or ring centre */
  x: number;
  z: number;
  ringR: number;
  /** flag hoist point (on the cane top / ring surface) and direction it flies (into the gap) */
  hx: number;
  hz: number;
  dx: number;
  dz: number;
  /** where the ground line starts at this end */
  lx: number;
  lz: number;
}

export class GateMarkers {
  readonly root = new THREE.Group();

  private track: TrackDef | null = null;
  private ends: EndInfo[] = [];
  private states = new Int8Array(MAX_GATES).fill(-1);
  /** lap state the markers currently show: running * 1000 + nextGate (-1 = needs refresh) */
  private lastKey = -1;
  private heightT = 0;
  private lastVersion = -1;

  private readonly uniforms = {
    uTime: { value: 0 },
    uNight: { value: 0 },
    uAtlas: { value: null as THREE.Texture | null },
  };

  // strip (terrain-hugging line)
  private readonly strip: THREE.Mesh;
  private readonly stripGeo = new THREE.BufferGeometry();
  private stripPos = new Float32Array(0);
  private stripState = new Float32Array(0);
  private stripGate = new Int16Array(0);
  /** per strip vertex: world x/z and grass lift sampling point */
  private stripXZ = new Float32Array(0);

  // canes
  private readonly canes: THREE.InstancedMesh;
  // pennants
  private readonly flags: THREE.InstancedMesh;
  private readonly flagInfo: THREE.InstancedBufferAttribute;
  private readonly flagGlow: THREE.InstancedBufferAttribute;
  private readonly flagColor: THREE.InstancedBufferAttribute;
  // ribbons
  private readonly rings: THREE.InstancedMesh;
  private readonly ringGlow: THREE.InstancedBufferAttribute;
  private readonly ringColor: THREE.InstancedBufferAttribute;

  // beacons on the next gate (2 camera-facing additive quads)
  private readonly beaconGeo = new THREE.BufferGeometry();
  private readonly beaconBase = new Float32Array(8 * 3);
  private readonly beaconTint = new Float32Array(8 * 3);
  private beaconGate = -1;

  private readonly m4 = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();

  constructor(scene: THREE.Scene, private readonly ground: GroundSim) {
    this.root.name = 'gate-markers';
    scene.add(this.root);
    this.uniforms.uAtlas.value = makeNumberAtlas();

    // ---- strip
    const stripMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {}]) as Record<string, THREE.IUniform>,
      vertexShader: STRIP_VS,
      fragmentShader: STRIP_FS,
      transparent: true,
      depthWrite: false,
      fog: true,
      toneMapped: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    stripMat.uniforms.uTime = this.uniforms.uTime;
    stripMat.uniforms.uNight = this.uniforms.uNight;
    this.strip = new THREE.Mesh(this.stripGeo, stripMat);
    this.strip.frustumCulled = false;
    this.strip.renderOrder = 2;
    this.strip.name = 'gate-lines';
    this.root.add(this.strip);

    // ---- canes (thin fibreglass rods with a dark tip)
    const caneGeo = new THREE.CylinderGeometry(0.0055, 0.007, 1, 6, 1, false);
    caneGeo.translate(0, 0.5, 0);
    const caneMat = new THREE.MeshStandardMaterial({ color: 0xeeeae0, roughness: 0.45, metalness: 0 });
    this.canes = new THREE.InstancedMesh(caneGeo, caneMat, MAX_ENDS);
    this.canes.count = 0;
    this.canes.castShadow = true;
    this.canes.frustumCulled = false;
    this.canes.name = 'gate-canes';
    this.root.add(this.canes);

    // ---- pennants
    const flagGeo = new THREE.PlaneGeometry(FLAG_L, FLAG_H, 10, 3);
    flagGeo.translate(FLAG_L / 2, -FLAG_H / 2, 0);
    this.flagInfo = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS * 4), 4);
    this.flagGlow = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS), 1);
    this.flagColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS * 3), 3);
    flagGeo.setAttribute('aFlagInfo', this.flagInfo);
    flagGeo.setAttribute('aGlow', this.flagGlow);
    flagGeo.setAttribute('aTint', this.flagColor);
    const flagMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.75, metalness: 0, side: THREE.DoubleSide });
    flagMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this.uniforms.uTime;
      sh.uniforms.uNight = this.uniforms.uNight;
      sh.uniforms.uAtlas = this.uniforms.uAtlas;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${FLAG_VS_DECL}`)
        .replace('#include <beginnormal_vertex>', FLAG_VS_NORMAL)
        .replace('#include <begin_vertex>', FLAG_VS_POS);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${FLAG_FS_DECL}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${FLAG_FS_COLOR}`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${GLOW_FS}`);
    };
    flagMat.customProgramCacheKey = () => 'gate-flag-v1';
    this.flags = new THREE.InstancedMesh(flagGeo, flagMat, MAX_ENDS);
    this.flags.count = 0;
    this.flags.castShadow = true;
    this.flags.frustumCulled = false;
    this.flags.name = 'gate-flags';
    this.root.add(this.flags);

    // ---- ribbons around trunks / posts
    const ringGeo = new THREE.CylinderGeometry(1, 1, 0.05, 28, 1, true);
    // slightly irregular fabric: wobble the band height around the circumference
    const rp = ringGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < rp.count; i++) {
      const a = Math.atan2(rp.getZ(i), rp.getX(i));
      rp.setY(i, rp.getY(i) + 0.006 * Math.sin(a * 3 + 0.7) + 0.003 * Math.sin(a * 7));
    }
    this.ringGlow = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS), 1);
    this.ringColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS * 3), 3);
    ringGeo.setAttribute('aGlow', this.ringGlow);
    ringGeo.setAttribute('aTint', this.ringColor);
    const ringMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7, metalness: 0, side: THREE.DoubleSide });
    ringMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this.uniforms.uTime;
      sh.uniforms.uNight = this.uniforms.uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${RING_VS_DECL}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\nvTint = aTint; vGlow = aGlow;`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${RING_FS_DECL}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\ndiffuseColor.rgb *= vTint;`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${GLOW_FS}`);
    };
    ringMat.customProgramCacheKey = () => 'gate-ring-v1';
    this.rings = new THREE.InstancedMesh(ringGeo, ringMat, MAX_ENDS);
    this.rings.count = 0;
    this.rings.frustumCulled = false;
    this.rings.name = 'gate-ribbons';
    this.root.add(this.rings);

    // ---- beacons
    const corner = new Float32Array([-1, 0, 1, 0, -1, 1, 1, 1, -1, 0, 1, 0, -1, 1, 1, 1]);
    this.beaconGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(8 * 3), 3));
    this.beaconGeo.setAttribute('aCorner', new THREE.BufferAttribute(corner, 2));
    this.beaconGeo.setAttribute('aBase', new THREE.BufferAttribute(this.beaconBase, 3));
    this.beaconGeo.setAttribute('aTint', new THREE.BufferAttribute(this.beaconTint, 3));
    this.beaconGeo.setIndex([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
    this.beaconGeo.setDrawRange(0, 0);
    const beaconMat = new THREE.ShaderMaterial({
      uniforms: { uTime: this.uniforms.uTime, uNight: this.uniforms.uNight },
      vertexShader: BEACON_VS,
      fragmentShader: BEACON_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: true,
    });
    const beacon = new THREE.Mesh(this.beaconGeo, beaconMat);
    beacon.frustumCulled = false;
    beacon.renderOrder = 3;
    beacon.name = 'gate-beacons';
    this.root.add(beacon);

    this.root.visible = true;
  }

  setTrack(t: TrackDef | null): void {
    this.track = t && t.gates.length ? t : null;
    this.build();
    this.lastKey = -1;
    this.states.fill(-1);
  }

  update(dt: number, lap: LapState, night: number, time: number): void {
    this.uniforms.uTime.value = time;
    this.uniforms.uNight.value = night;
    const t = this.track;
    if (!t) return;
    // gate states from the lap
    const key = (lap.running ? 1000 : 0) + lap.nextGate;
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.applyStates(lap);
    }
    // keep the line on the (deforming) ground
    this.heightT -= dt;
    if (this.heightT <= 0) {
      this.heightT = 0.25;
      if (this.ground.version !== this.lastVersion) {
        this.lastVersion = this.ground.version;
        this.refreshHeights();
      }
    }
  }

  // ---- build ---------------------------------------------------------------------------------------

  private build(): void {
    this.ends = [];
    this.beaconGate = -1;
    this.beaconGeo.setDrawRange(0, 0);
    const t = this.track;
    if (!t) {
      this.stripGeo.setDrawRange(0, 0);
      this.canes.count = 0;
      this.flags.count = 0;
      this.rings.count = 0;
      return;
    }
    const gates = t.gates.slice(0, MAX_GATES);
    for (let i = 0; i < gates.length; i++) this.computeEnds(gates[i], i);
    this.buildStrip(gates);
    this.buildInstances();
  }

  private computeEnds(g: Gate, gi: number): void {
    const ax = g.a.x;
    const az = g.a.z;
    const bx = g.b.x;
    const bz = g.b.z;
    const L = Math.hypot(bx - ax, bz - az) || 1;
    const ux = (bx - ax) / L;
    const uz = (bz - az) / L;
    const oa = g.a.anchor && g.a.anchor !== FENCE_ANCHOR ? OBSTACLE_BY_ID.get(g.a.anchor) : undefined;
    const ob = g.b.anchor && g.b.anchor !== FENCE_ANCHOR ? OBSTACLE_BY_ID.get(g.b.anchor) : undefined;
    let tA = 0;
    let tB = 1;
    if (oa) tA = obstacleHit(oa, ax, az, bx, bz)?.t1 ?? 0;
    if (ob) tB = obstacleHit(ob, ax, az, bx, bz)?.t0 ?? 1;
    if (tB - tA < 0.1 / L) {
      tA = 0;
      tB = 1;
    }
    const mk = (anchorKind: string | undefined, isA: boolean, isFence: boolean): EndInfo => {
      const s = isA ? 1 : -1; // direction into the gap
      const dx = ux * s;
      const dz = uz * s;
      const tt = isA ? tA : tB;
      const sx = ax + (bx - ax) * tt; // surface / end point on the line
      const sz = az + (bz - az) * tt;
      const o = isA ? oa : ob;
      if (o && (o.kind === 'tree' || o.kind === 'lamp')) {
        // a little looser than the collision radius: bark / paint is never exactly the collision cylinder
        const r = o.radius + (o.kind === 'lamp' ? 0.012 : 0.022);
        return {
          gate: gi, ring: true, x: o.x, z: o.z, ringR: r,
          hx: o.x + dx * r, hz: o.z + dz * r, dx, dz,
          lx: o.x + dx * (r + 0.05), lz: o.z + dz * (r + 0.05),
        };
      }
      const off = anchorKind === 'bush' ? 0.16 : anchorKind === 'rock' ? 0.07 : anchorKind === 'shed' ? 0.1 : isFence ? 0.12 : 0;
      const px = sx + dx * off;
      const pz = sz + dz * off;
      return { gate: gi, ring: false, x: px, z: pz, ringR: 0, hx: px, hz: pz, dx, dz, lx: px, lz: pz };
    };
    this.ends.push(mk(oa?.kind, true, g.a.anchor === FENCE_ANCHOR));
    this.ends.push(mk(ob?.kind, false, g.b.anchor === FENCE_ANCHOR));
  }

  private buildStrip(gates: Gate[]): void {
    // count vertices
    let nv = 0;
    const segs: number[] = [];
    for (let i = 0; i < gates.length; i++) {
      const e0 = this.ends[i * 2];
      const e1 = this.ends[i * 2 + 1];
      const len = Math.hypot(e1.lx - e0.lx, e1.lz - e0.lz);
      const n = Math.max(2, Math.ceil(len / STRIP_STEP));
      segs.push(n);
      nv += (n + 1) * 2;
    }
    this.stripPos = new Float32Array(nv * 3);
    this.stripXZ = new Float32Array(nv * 2);
    this.stripState = new Float32Array(nv);
    this.stripGate = new Int16Array(nv);
    const uv = new Float32Array(nv * 2);
    const info = new Float32Array(nv * 4);
    const idx: number[] = [];
    let v = 0;
    for (let i = 0; i < gates.length; i++) {
      const g = gates[i];
      const e0 = this.ends[i * 2];
      const e1 = this.ends[i * 2 + 1];
      const lx = e1.lx - e0.lx;
      const lz = e1.lz - e0.lz;
      const len = Math.hypot(lx, lz) || 1;
      // across axis = crossing direction (towards cross2 > 0 for dir >= 0)
      const ex = g.b.x - g.a.x;
      const ez = g.b.z - g.a.z;
      const el = Math.hypot(ex, ez) || 1;
      const s = g.dir < 0 ? -1 : 1;
      const nx = (-ez / el) * s;
      const nz = (ex / el) * s;
      const n = segs[i];
      const base = v;
      for (let k = 0; k <= n; k++) {
        const f = k / n;
        const cx = e0.lx + lx * f;
        const cz = e0.lz + lz * f;
        for (let side = -1; side <= 1; side += 2) {
          const px = cx + nx * STRIP_HALF * side;
          const pz = cz + nz * STRIP_HALF * side;
          this.stripXZ[v * 2] = px;
          this.stripXZ[v * 2 + 1] = pz;
          this.stripPos[v * 3] = px;
          this.stripPos[v * 3 + 2] = pz;
          uv[v * 2] = f * len;
          uv[v * 2 + 1] = side * STRIP_HALF;
          info[v * 4] = i === 0 ? 1 : 0;
          info[v * 4 + 1] = g.dir === 0 ? 0 : 1;
          info[v * 4 + 2] = len;
          info[v * 4 + 3] = i;
          this.stripGate[v] = i;
          v++;
        }
        if (k < n) {
          // keep every triangle counter-clockwise seen from above: the across axis flips with the gate direction,
          // and a reversed winding would be back-face culled (dir = -1 gates used to be invisible)
          const a = base + k * 2;
          if (s > 0) idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
          else idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        }
      }
    }
    const geo = this.stripGeo;
    geo.setAttribute('position', new THREE.BufferAttribute(this.stripPos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('aInfo', new THREE.BufferAttribute(info, 4));
    geo.setAttribute('aState', new THREE.BufferAttribute(this.stripState, 1));
    geo.setIndex(idx);
    geo.setDrawRange(0, idx.length);
    this.refreshStripHeights();
    geo.computeBoundingSphere();
  }

  private buildInstances(): void {
    const m = this.m4;
    let nc = 0;
    let nf = 0;
    let nr = 0;
    for (let e = 0; e < this.ends.length; e++) {
      const end = this.ends[e];
      const sf = end.gate === 0;
      const gy = this.ground.heightAt(end.x, end.z);
      let hoistY: number;
      if (end.ring) {
        const y = gy + RIBBON_H;
        m.makeScale(end.ringR, 1, end.ringR);
        m.setPosition(end.x, y, end.z);
        this.rings.setMatrixAt(nr++, m);
        hoistY = y + 0.025;
      } else {
        const h = sf ? CANE_H_SF : CANE_H;
        // tiny lean for a hand-planted look
        const lean = 0.035;
        const la = (e * 2.399 + end.gate) % (Math.PI * 2);
        this.v1.set(Math.cos(la) * lean, 1, Math.sin(la) * lean).normalize();
        this.q.setFromUnitVectors(this.v2.set(0, 1, 0), this.v1);
        m.compose(this.v3.set(end.x, gy - 0.04, end.z), this.q, this.v2.set(1, h + 0.04, 1));
        this.canes.setMatrixAt(nc++, m);
        hoistY = gy + h - 0.01;
        end.hx = end.x + this.v1.x * h;
        end.hz = end.z + this.v1.z * h;
      }
      // pennant: local +X flies into the gap, +Y up, +Z = X x Y
      const dx = end.dx;
      const dz = end.dz;
      m.set(dx, 0, -dz, end.hx, 0, 1, 0, hoistY, dz, 0, dx, end.hz, 0, 0, 0, 1);
      if (sf) {
        // chequered flags are a bit larger
        this.v1.set(1.25, 1.25, 1);
        m.scale(this.v1);
      }
      this.flags.setMatrixAt(nf, m);
      this.flagInfo.setXYZW(nf, end.gate, sf ? 1 : 0, end.ring ? 1 : 0, (e * 0.618) % 1);
      nf++;
    }
    this.canes.count = nc;
    this.flags.count = nf;
    this.rings.count = nr;
    this.canes.instanceMatrix.needsUpdate = true;
    this.flags.instanceMatrix.needsUpdate = true;
    this.rings.instanceMatrix.needsUpdate = true;
    this.flagInfo.needsUpdate = true;
  }

  // ---- state -----------------------------------------------------------------------------------------

  private applyStates(lap: LapState): void {
    const t = this.track;
    if (!t) return;
    const n = Math.min(t.gates.length, MAX_GATES);
    for (let i = 0; i < n; i++) {
      let st: GS;
      if (!lap.running) st = i === 0 ? GS.Next : GS.Upcoming;
      else if (i === lap.nextGate) st = GS.Next;
      else if (i !== 0 && (lap.nextGate === 0 || i < lap.nextGate)) st = GS.Passed;
      else st = GS.Upcoming;
      this.states[i] = st;
    }
    // strip
    for (let v = 0; v < this.stripState.length; v++) this.stripState[v] = this.states[this.stripGate[v]];
    const sa = this.stripGeo.getAttribute('aState') as THREE.BufferAttribute | undefined;
    if (sa) sa.needsUpdate = true;
    // flags + ribbons (instances are in end order; rings only for ring ends)
    let nf = 0;
    let nr = 0;
    for (const end of this.ends) {
      const st = this.states[end.gate];
      const sf = end.gate === 0;
      const col = sf ? COL_SF : st === GS.Next ? COL_NEXT : st === GS.Passed ? COL_PASSED : COL_UPCOMING;
      const glow = st === GS.Next ? 1 : st === GS.Passed ? 0.04 : 0.3;
      this.flagColor.setXYZ(nf, col.r, col.g, col.b);
      this.flagGlow.setX(nf, glow);
      nf++;
      if (end.ring) {
        const rc = sf ? COL_SF : col;
        this.ringColor.setXYZ(nr, rc.r, rc.g, rc.b);
        this.ringGlow.setX(nr, glow);
        nr++;
      }
    }
    this.flagColor.needsUpdate = true;
    this.flagGlow.needsUpdate = true;
    this.ringColor.needsUpdate = true;
    this.ringGlow.needsUpdate = true;
    let next = -1;
    for (let i = 0; i < n; i++) if (this.states[i] === GS.Next) next = i;
    this.placeBeacons(next);
  }

  /** Light columns at both ends of the next gate. */
  private placeBeacons(gate: number): void {
    this.beaconGate = gate;
    const e0 = this.ends[gate * 2];
    const e1 = this.ends[gate * 2 + 1];
    if (gate < 0 || !e0 || !e1) {
      this.beaconGeo.setDrawRange(0, 0);
      return;
    }
    const col = gate === 0 ? COL_SF : COL_NEXT;
    for (let k = 0; k < 2; k++) {
      const e = k === 0 ? e0 : e1;
      // just inside the gap so it is not swallowed by the trunk / post
      const bx = e.ring ? e.hx + e.dx * 0.03 : e.x;
      const bz = e.ring ? e.hz + e.dz * 0.03 : e.z;
      const by = this.ground.heightAt(bx, bz);
      for (let v = 0; v < 4; v++) {
        const o = (k * 4 + v) * 3;
        this.beaconBase[o] = bx;
        this.beaconBase[o + 1] = by;
        this.beaconBase[o + 2] = bz;
        this.beaconTint[o] = col.r;
        this.beaconTint[o + 1] = col.g;
        this.beaconTint[o + 2] = col.b;
      }
    }
    (this.beaconGeo.getAttribute('aBase') as THREE.BufferAttribute).needsUpdate = true;
    (this.beaconGeo.getAttribute('aTint') as THREE.BufferAttribute).needsUpdate = true;
    this.beaconGeo.setDrawRange(0, 12);
  }

  private refreshHeights(): void {
    this.refreshStripHeights();
    if (this.track) {
      this.buildInstances();
      if (this.beaconGate >= 0) this.placeBeacons(this.beaconGate);
    }
  }

  private refreshStripHeights(): void {
    const g = this.ground;
    const pos = this.stripPos;
    const xz = this.stripXZ;
    const n = xz.length / 2;
    for (let v = 0; v < n; v++) {
      const x = xz[v * 2];
      const z = xz[v * 2 + 1];
      // lay the line on top of standing grass (as a tape would), on the soil elsewhere
      const lift = 0.012 + 0.03 * g.sampleField(g.grass, x, z) * (1 - g.sampleField(g.grassFlat, x, z));
      pos[v * 3 + 1] = g.heightAt(x, z) + lift;
    }
    const pa = this.stripGeo.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (pa) pa.needsUpdate = true;
  }
}

// ---- number atlas -------------------------------------------------------------------------------------

/** 8x8 cells of 64x44 px with the numbers 0..63 (white on black), sampled as a mask. */
function makeNumberAtlas(): THREE.Texture {
  const cw = 64;
  const ch = 44;
  const c = document.createElement('canvas');
  c.width = cw * 8;
  c.height = ch * 8;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < 64; i++) {
    const cx = (i % 8) * cw + cw / 2;
    const cy = Math.floor(i / 8) * ch + ch / 2 + 2;
    const s = String(i);
    ctx.font = `900 ${s.length > 1 ? 34 : 38}px ui-sans-serif, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
    ctx.fillText(s, cx, cy);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.flipY = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  return tex;
}

// ---- shaders -----------------------------------------------------------------------------------------

const GLOW_FS = /* glsl */ `
{
  float isNext = step(0.9, vGlow);
  float pulse = 0.5 + 0.5 * sin(uTime * 5.0);
  float k = mix(0.16, 1.5, uNight) * vGlow * (1.0 + isNext * (0.55 * pulse));
  totalEmissiveRadiance += diffuseColor.rgb * k;
}
`;

const FLAG_VS_DECL = /* glsl */ `
uniform float uTime;
attribute vec4 aFlagInfo; // number, chequered, hanging-from-ribbon, seed
attribute float aGlow;
attribute vec3 aTint;
varying vec2 vFlagUv;
varying vec4 vFlagInfo;
varying float vGlow;
varying vec3 vTint;
float flagWave(vec3 p) {
  float x = p.x / ${FLAG_L.toFixed(3)};
  float amp = mix(0.022, 0.012, aFlagInfo.z);
  float ph = aFlagInfo.w * 6.2831;
  return amp * x * (sin(x * 5.5 - uTime * (7.0 + aFlagInfo.w * 2.0) + ph) + 0.35 * sin(x * 11.0 - uTime * 12.3 + ph * 1.7));
}
`;

const FLAG_VS_NORMAL = /* glsl */ `
float fwE = 0.004;
float fw0 = flagWave(position);
float fw1 = flagWave(position + vec3(fwE, 0.0, 0.0));
vec3 objectNormal = normalize(vec3(-(fw1 - fw0) / fwE, 0.0, 1.0));
#ifdef USE_TANGENT
vec3 objectTangent = vec3(tangent.xyz);
#endif
`;

const FLAG_VS_POS = /* glsl */ `
vec3 transformed = vec3(position);
transformed.z += fw0;
// a little droop towards the fly end
transformed.y -= 0.012 * pow(position.x / ${FLAG_L.toFixed(3)}, 2.0);
vFlagUv = uv;
vFlagInfo = aFlagInfo;
vGlow = aGlow;
vTint = aTint;
`;

const FLAG_FS_DECL = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform sampler2D uAtlas;
varying vec2 vFlagUv;
varying vec4 vFlagInfo;
varying float vGlow;
varying vec3 vTint;
`;

const FLAG_FS_COLOR = /* glsl */ `
{
  vec2 fuv = vFlagUv;
  // swallowtail notch at the fly end
  float notch = 0.86 + 0.14 * abs(fuv.y - 0.5) * 2.0;
  if (fuv.x > notch) discard;
  vec3 col = vTint;
  if (vFlagInfo.y > 0.5) {
    vec2 q = floor(vec2(fuv.x * 6.0, fuv.y * 4.0));
    float chk = mod(q.x + q.y, 2.0);
    col = mix(vec3(0.02), vec3(0.95), chk);
  } else {
    // number, readable from both sides
    float u = gl_FrontFacing ? fuv.x : 1.0 - fuv.x;
    vec2 tuv = vec2((u - 0.12) / 0.66, (fuv.y - 0.06) / 0.88);
    if (tuv.x > 0.0 && tuv.x < 1.0 && tuv.y > 0.0 && tuv.y < 1.0) {
      float n = vFlagInfo.x;
      vec2 cell = vec2(mod(n, 8.0), floor(n / 8.0));
      // canvas rows top-down, texture not flipped: v = (row + (1 - y)) / 8
      vec2 auv = (cell + vec2(tuv.x, 1.0 - tuv.y)) / 8.0;
      float m = texture2D(uAtlas, auv).r;
      float lum = dot(vTint, vec3(0.2126, 0.7152, 0.0722));
      vec3 ink = lum > 0.35 ? vec3(0.03, 0.03, 0.035) : vec3(0.96, 0.97, 1.0);
      col = mix(col, ink, m);
    }
    // hem along the hoist
    col *= 0.82 + 0.18 * smoothstep(0.0, 0.06, fuv.x);
  }
  diffuseColor.rgb *= col;
}
`;

const RING_VS_DECL = /* glsl */ `
attribute float aGlow;
attribute vec3 aTint;
varying float vGlow;
varying vec3 vTint;
`;

const RING_FS_DECL = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying float vGlow;
varying vec3 vTint;
`;

const STRIP_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec4 aInfo;   // sf, directional, length, gate
attribute float aState; // 0 upcoming, 1 next, 2 passed
varying vec2 vUv2;
varying vec4 vInfo;
varying float vState;
void main() {
  vUv2 = uv;
  vInfo = aInfo;
  vState = aState;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  // scale-invariant depth bias towards the camera: survives coarse terrain LOD far away
  mvPosition.xyz *= 0.994;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const STRIP_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform float uTime;
uniform float uNight;
varying vec2 vUv2;
varying vec4 vInfo;
varying float vState;
void main() {
  float s = vUv2.x;          // metres along the gate
  float n = vUv2.y;          // metres across (+ = crossing direction)
  float len = vInfo.z;
  float isNext = step(0.5, vState) * step(vState, 1.5);
  float passed = step(1.5, vState);
  float sf = vInfo.x;
  float fw = fwidth(n) + 1e-4;
  // fade in/out at the ends of the line
  float endFade = smoothstep(0.0, 0.12, s) * smoothstep(0.0, 0.12, len - s);
  vec3 col = vec3(0.0);
  float a = 0.0;
  float pulse = 0.5 + 0.5 * sin(uTime * 5.0);
  if (sf > 0.5) {
    // chequered band, 2 rows of 7 cm squares
    float hb = 0.07;
    float inBand = 1.0 - smoothstep(hb - fw, hb + fw, abs(n));
    vec2 q = floor(vec2(s / 0.07, (n + hb) / 0.07));
    float chk = mod(q.x + q.y, 2.0);
    col = mix(vec3(0.015), vec3(1.0), chk);
    a = inBand * 0.92;
  } else {
    // dashed centre line, flowing along the gate
    float w = mix(0.018, 0.026, isNext);
    float line = 1.0 - smoothstep(w - fw, w + fw, abs(n));
    float dash = smoothstep(0.42, 0.5, fract(s / 0.22 - uTime * 0.35)) * (1.0 - smoothstep(0.92, 1.0, fract(s / 0.22 - uTime * 0.35)));
    dash = mix(dash, 1.0, 0.35);
    col = mix(vec3(1.0, 0.72, 0.25), vec3(1.0, 0.93, 0.55), isNext);
    a = line * dash * mix(0.75, 1.0, isNext);
  }
  // direction chevrons on the next gate, drifting through it
  if (vInfo.y > 0.5 && isNext > 0.5) {
    // separate ">" marks pointing along +n (the crossing direction), drifting through the gate
    float period = 0.42;
    float q = (fract(s / period) - 0.5) * period;          // -period/2..period/2 along the gate
    float armLen = 1.0 - smoothstep(0.1, 0.13, abs(q));    // gap between neighbouring chevrons
    float c = n + abs(q) * 0.85 - uTime * 0.4;              // apex at the most +n point
    float band = fract(c / 0.26);
    float chev = smoothstep(0.0, 0.05, band) * (1.0 - smoothstep(0.13, 0.19, band)) * armLen;
    float acrossFade = 1.0 - smoothstep(0.14, 0.34, abs(n));
    float keepOut = smoothstep(0.05 + sf * 0.05, 0.08 + sf * 0.05, abs(n));
    float ca = chev * acrossFade * keepOut * 0.8;
    col = mix(col, vec3(1.0, 0.9, 0.5), ca / max(a + ca, 1e-3));
    a = max(a, ca);
  }
  a *= endFade;
  a *= mix(1.0, 0.18, passed);
  if (a < 0.003) discard;
  // emissive-ish: brighter at night (bloom), pulsing when next
  float glow = mix(0.9, 2.4, uNight) * (1.0 + isNext * 0.6 * pulse);
  if (sf > 0.5) glow = mix(0.85, 1.4, uNight);
  col *= glow * mix(1.0, 0.5, passed);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

const BEACON_VS = /* glsl */ `
attribute vec2 aCorner;
attribute vec3 aBase;
attribute vec3 aTint;
varying vec2 vC;
varying vec3 vTint;
varying float vDist;
void main() {
  vec3 toCam = cameraPosition - aBase;
  vec3 right = normalize(vec3(toCam.z, 0.0, -toCam.x) + vec3(1e-5, 0.0, 0.0));
  vec3 p = aBase + right * (aCorner.x * ${BEACON_W.toFixed(3)}) + vec3(0.0, aCorner.y * ${BEACON_H.toFixed(3)} - 0.02, 0.0);
  vec4 mvPosition = viewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  vC = aCorner;
  vTint = aTint;
  vDist = length(toCam.xz);
}
`;

const BEACON_FS = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec2 vC;
varying vec3 vTint;
varying float vDist;
void main() {
  float across = exp(-vC.x * vC.x * 5.0);
  float core = exp(-vC.x * vC.x * 60.0);
  float up = 1.0 - vC.y;
  float fade = up * up * smoothstep(0.0, 0.03, vC.y);
  float shimmer = 0.8 + 0.2 * sin(vC.y * 22.0 - uTime * 3.2);
  float pulse = 0.85 + 0.15 * sin(uTime * 5.0);
  // fade out when the camera is right next to it (no wall of light in the face)
  float near = smoothstep(0.6, 2.2, vDist);
  float a = (across * 0.55 + core * 0.45) * fade * shimmer * pulse * near * mix(0.32, 0.7, uNight);
  vec3 col = vTint * mix(1.1, 2.6, uNight);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;
