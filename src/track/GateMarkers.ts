// 3D markers for the active track's gates, designed to read clearly from the chase / cockpit cameras without
// cluttering the garden:
//   * gate ends anchored to a tree or lamp get a fabric ribbon tied around the trunk/post at ~0.4 m with a numbered
//     pennant flying into the gap; other ends (bushes, rocks, shed, fence, free points) get a thin marker cane with
//     the same pennant, planted just outside the obstacle's body on the gate line;
//   * a light line hugging the terrain (sampled from GroundSim, raised over unflattened grass) spans the passage:
//     dashed for normal gates, chequered for start/finish, with animated chevrons on the NEXT gate;
//   * states: next gate bright + pulsing, upcoming normal, passed (this lap) dark, smaller and lowered on the cane.
//     The self-glow follows the scene exposure (which rises from ~1.3 at noon to ~4 in the blue hour and ~3.3 at
//     night): by day and at dusk it is divided down so the lines keep (a little under) their noon brightness on
//     screen instead of shining 3x brighter in the dim twilight; at night only a faint glow on top, so the markers
//     read like reflective tape in the lamp light, never like neon (nothing reaches the night bloom threshold).
//   * ribbons are fitted to the real trunk / post: the bark mesh is cut at the tape height once per anchor, and the
//     tape follows that outline a few millimetres out (taper, lean and lumps included) instead of a loose hoop.
//   * the NEXT gate also gets a soft vertical light beacon at both ends so it can be found from across the garden
//     (tinted with the gate colour, RC scale, fading out near the camera).
//   * pennants and canes dither away right in front of the camera (chase cam through a gate end), and canes bend
//     away from the car body and spring back when the car brushes them.
// Everything is 5 draw calls (strip, canes, pennants, ribbons, beacons) regardless of gate count. Owner: track agent.
import * as THREE from 'three';
import type { Gate, LapState, TrackDef } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { renderEnv } from '../render/RenderEnv';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import { OBSTACLE_BY_ID, type Obstacle } from '../world/layout';
import { FENCE_ANCHOR, obstacleHit } from './trackGeom';

const MAX_GATES = 64;
const MAX_ENDS = MAX_GATES * 2;
const RIBBON_H = 0.4;
/** ribbon: segments round the trunk, band height, clearance over the bark / paint (m) */
const RING_SEG = 48;
const RING_BAND = 0.05;
const TAPE_GAP_BARK = 0.006;
const TAPE_GAP_POST = 0.004;
/** noon exposure: the self-glow is tuned for it and divided down as the exposure rises (dusk, dawn) */
const NOON_EXPOSURE = 1.29;
/** > 1: at dusk the glow drops a little below its noon screen brightness (the rest of the scene is dimmer too) */
const GLOW_EXPOSURE_POW = 1.3;
const CANE_H = 0.6;
const CANE_H_SF = 0.72;
const FLAG_L = 0.21;
const FLAG_H = 0.135;
const BEACON_W = 0.12;
/** RC scale: well below the lamp lanterns (1.45 m) */
const BEACON_H = 0.95;
const STRIP_HALF = 0.36;
const STRIP_STEP = 0.04;
/** vertices across the strip (sampled heights): enough to follow a jump crest or a rut berm under the line */
const STRIP_ACROSS = [-1, -0.5, 0, 0.5, 1];
/** passed pennants: smaller and lowered down the cane ("half mast") */
const PASSED_FLAG_SCALE = 0.72;
const PASSED_FLAG_DROP = 0.1;
/** car body half extents (m) for bending canes, plus a little margin for tyres / bumpers */
const CAR_HALF_W = DEFAULT_SPEC.body.width / 2 + 0.03;
const CAR_HALF_L = DEFAULT_SPEC.body.length / 2 + 0.03;
/** cane spring: stiffness (1/s^2) and damping (1/s) of the top deflection */
const CANE_K = 130;
const CANE_C = 5;
const CANE_MAX_BEND = 0.36;

/** Per-gate visual state. */
const enum GS {
  Upcoming = 0,
  Next = 1,
  Passed = 2,
}

// colours are linear (THREE.Color converts from sRGB hex); blue / yellow: the safest pair for colour-blind players, and both pop against lawn and soil
const COL_UPCOMING = new THREE.Color('#2f9be0');
const COL_NEXT = new THREE.Color('#ffd21a');
// dark and desaturated: passed flags must not out-shine the upcoming / next ones under the sun
const COL_PASSED = new THREE.Color('#4c5154');
const COL_SF = new THREE.Color('#ecebe4');
/** beacon tints: the gate colour; warm white-gold for the start / finish (pure white read as smoke by day) */
const BEACON_NEXT = new THREE.Color('#ffc21a');
const BEACON_SF = new THREE.Color('#ffe2a0');

/** Tape outline round a trunk / post at the tape height (world x/z centre, radius per angle incl. clearance). */
interface RingFit {
  cx: number;
  cz: number;
  /** tape centre height (pristine ground + RIBBON_H: a tied tape does not move when the soil around is dug) */
  y: number;
  /** RING_SEG radii at angles k * 2pi / RING_SEG (from +x towards +z) */
  r: Float32Array;
  /** fitted to the mesh (false: analytic fallback circle) */
  measured: boolean;
}

interface EndInfo {
  gate: number;
  ring: boolean;
  /** cane base or ring centre */
  x: number;
  z: number;
  /** ring: tape radius towards the gap, and the fitted outline */
  ringR: number;
  fit: RingFit | null;
  /** flag hoist point (on the cane top / ring surface) and direction it flies (into the gap) */
  hx: number;
  hz: number;
  dx: number;
  dz: number;
  /** where the ground line starts at this end */
  lx: number;
  lz: number;
  /** cane top deflection (m, world x/z) and its rate: springs back after the car brushed the cane */
  bx: number;
  bz: number;
  vx: number;
  vz: number;
  /** cane height (m) and instance indices of its cane / pennant (-1 = none); fs = pennant scale */
  h: number;
  cane: number;
  flag: number;
  fs: number;
  /** share of the cane-top deflection at the pennant's hoist (lower on the cane = less) */
  hf: number;
}

/** Minimal pose of the car the canes react to (VehicleState / render state fit). */
export interface MarkerCar {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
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
    /** day self-glow factor: 1 at the noon exposure, less as the exposure rises (dusk / dawn), see dayGlow() */
    uDayGlow: { value: 1 },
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
  /** per cane: top deflection x/z (m, ~world) and top drop (local units) */
  private readonly caneBend: THREE.InstancedBufferAttribute;
  /** true while any cane is deflected (bend attributes need uploads) */
  private bending = false;
  // pennants
  private readonly flags: THREE.InstancedMesh;
  /** per pennant: offset of its hoist in the pennant's local frame (follows the bent cane top) */
  private readonly flagBend: THREE.InstancedBufferAttribute;
  private readonly flagInfo: THREE.InstancedBufferAttribute;
  private readonly flagGlow: THREE.InstancedBufferAttribute;
  private readonly flagColor: THREE.InstancedBufferAttribute;
  // ribbons: one merged mesh (each tape has its own fitted outline), RING_SEG * 2 vertices per tape
  private readonly rings: THREE.Mesh;
  private readonly ringGeo = new THREE.BufferGeometry();
  private ringGlow = new Float32Array(0);
  private ringColor = new Float32Array(0);
  /** fitted tape outlines per anchor id (trunks and posts do not move) */
  private readonly ringFits = new Map<string, RingFit>();
  private matricesFresh = false;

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

  constructor(private readonly scene: THREE.Scene, private readonly ground: GroundSim) {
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
    stripMat.uniforms.uDayGlow = this.uniforms.uDayGlow;
    this.strip = new THREE.Mesh(this.stripGeo, stripMat);
    this.strip.frustumCulled = false;
    this.strip.renderOrder = 2;
    this.strip.name = 'gate-lines';
    this.root.add(this.strip);

    // ---- canes (thin fibreglass rods with a dark tip)
    const caneGeo = new THREE.CylinderGeometry(0.0055, 0.007, 1, 6, 8, false);
    caneGeo.translate(0, 0.5, 0);
    this.caneBend = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS * 3), 3);
    this.caneBend.setUsage(THREE.DynamicDrawUsage);
    caneGeo.setAttribute('aBend', this.caneBend);
    const caneMat = new THREE.MeshStandardMaterial({ color: 0xeeeae0, roughness: 0.45, metalness: 0 });
    caneMat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\nattribute vec3 aBend;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${CANE_VS_BEND}`);
      sh.fragmentShader = sh.fragmentShader.replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${NEAR_CAM_FADE_FS}`);
    };
    caneMat.customProgramCacheKey = () => 'gate-cane-v2';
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
    this.flagBend = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ENDS * 3), 3);
    this.flagBend.setUsage(THREE.DynamicDrawUsage);
    flagGeo.setAttribute('aFlagInfo', this.flagInfo);
    flagGeo.setAttribute('aGlow', this.flagGlow);
    flagGeo.setAttribute('aTint', this.flagColor);
    flagGeo.setAttribute('aBend', this.flagBend);
    const flagMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.75, metalness: 0, side: THREE.DoubleSide });
    flagMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this.uniforms.uTime;
      sh.uniforms.uNight = this.uniforms.uNight;
      sh.uniforms.uDayGlow = this.uniforms.uDayGlow;
      sh.uniforms.uAtlas = this.uniforms.uAtlas;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${FLAG_VS_DECL}`)
        .replace('#include <beginnormal_vertex>', FLAG_VS_NORMAL)
        .replace('#include <begin_vertex>', FLAG_VS_POS);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${FLAG_FS_DECL}`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${NEAR_CAM_FADE_FS}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${FLAG_FS_COLOR}`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${GLOW_FS}`);
    };
    flagMat.customProgramCacheKey = () => 'gate-flag-v3';
    this.flags = new THREE.InstancedMesh(flagGeo, flagMat, MAX_ENDS);
    this.flags.count = 0;
    this.flags.castShadow = true;
    this.flags.frustumCulled = false;
    this.flags.name = 'gate-flags';
    this.root.add(this.flags);

    // ---- ribbons around trunks / posts (geometry built per track: each tape follows its own trunk outline)
    this.allocRings(0);
    const ringMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7, metalness: 0, side: THREE.DoubleSide });
    ringMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this.uniforms.uTime;
      sh.uniforms.uNight = this.uniforms.uNight;
      sh.uniforms.uDayGlow = this.uniforms.uDayGlow;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${RING_VS_DECL}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\nvTint = aTint; vGlow = aGlow;`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${RING_FS_DECL}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\ndiffuseColor.rgb *= vTint;`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${GLOW_FS}`);
    };
    ringMat.customProgramCacheKey = () => 'gate-ring-v3';
    this.rings = new THREE.Mesh(this.ringGeo, ringMat);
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
      uniforms: { uTime: this.uniforms.uTime, uNight: this.uniforms.uNight, uDayGlow: this.uniforms.uDayGlow },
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

  /**
   * Per frame. `car` (optional: the render-interpolated car pose) lets the marker canes bend away from the car body
   * when it brushes them.
   */
  update(dt: number, lap: LapState, night: number, time: number, car?: MarkerCar | null): void {
    this.uniforms.uTime.value = time;
    this.uniforms.uNight.value = night;
    // Lighting.update runs before this each frame: the exposure is the one this frame is rendered with
    this.uniforms.uDayGlow.value = dayGlow(renderEnv.exposure);
    const t = this.track;
    if (!t) return;
    // gate states from the lap
    const key = (lap.running ? 1000 : 0) + lap.nextGate;
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.applyStates(lap);
    }
    this.updateCanes(dt, car ?? null);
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

  /**
   * Canes the car body overlaps are pushed out of its footprint (the top swings further than the contact point, the
   * base stays planted); released canes spring back upright with a few damped wobbles. No allocation; skipped
   * entirely while nothing is bent and the car is not near a cane.
   */
  private updateCanes(dt: number, car: MarkerCar | null): void {
    const ends = this.ends;
    if (!ends.length || dt <= 0) return;
    let cx = 0;
    let cz = 0;
    let fx = 0;
    let fz = 0;
    let haveCar = false;
    if (car) {
      this.v1.set(0, 0, -1).applyQuaternion(car.quaternion);
      const l = Math.hypot(this.v1.x, this.v1.z);
      if (l > 1e-3) {
        cx = car.position.x;
        cz = car.position.z;
        fx = this.v1.x / l;
        fz = this.v1.z / l;
        haveCar = true;
      }
    }
    const reach = CAR_HALF_L * CAR_HALF_L + CAR_HALF_W * CAR_HALF_W;
    let active = false;
    let changed = false;
    const steps = Math.min(8, Math.ceil(dt * 240));
    const h = Math.min(dt, 0.1) / steps;
    for (let i = 0; i < ends.length; i++) {
      const e = ends[i];
      if (e.cane < 0) continue;
      let tx = 0;
      let tz = 0;
      let contact = false;
      if (haveCar) {
        const dx = e.x - cx;
        const dz = e.z - cz;
        if (dx * dx + dz * dz < reach) {
          const lon = dx * fx + dz * fz;
          const lat = -dx * fz + dz * fx; // + = right of the car
          const pl = CAR_HALF_L - Math.abs(lon);
          const pw = CAR_HALF_W - Math.abs(lat);
          if (pl > 0 && pw > 0) {
            // out through the nearest side of the footprint; the top swings ~2.5x the contact depth
            const maxB = Math.min(CANE_MAX_BEND, e.h * 0.85);
            if (pw < pl) {
              const s = (lat >= 0 ? 1 : -1) * Math.min(maxB, pw * 2.5 + 0.04);
              tx = -fz * s;
              tz = fx * s;
            } else {
              const s = (lon >= 0 ? 1 : -1) * Math.min(maxB, pl * 2.5 + 0.04);
              tx = fx * s;
              tz = fz * s;
            }
            contact = true;
          }
        }
      }
      if (!contact && e.bx === 0 && e.bz === 0 && e.vx === 0 && e.vz === 0) continue;
      for (let k = 0; k < steps; k++) {
        if (contact) {
          // held by the body: follow the push quickly (the cane cannot be inside the car)
          const a = Math.min(1, h * 45);
          const nx = e.bx + (tx - e.bx) * a;
          const nz = e.bz + (tz - e.bz) * a;
          e.vx = (nx - e.bx) / h;
          e.vz = (nz - e.bz) / h;
          e.bx = nx;
          e.bz = nz;
        } else {
          e.vx += (-CANE_K * e.bx - CANE_C * e.vx) * h;
          e.vz += (-CANE_K * e.bz - CANE_C * e.vz) * h;
          e.bx += e.vx * h;
          e.bz += e.vz * h;
        }
      }
      if (!contact && Math.abs(e.bx) + Math.abs(e.bz) < 2e-4 && Math.abs(e.vx) + Math.abs(e.vz) < 2e-3) {
        e.bx = 0;
        e.bz = 0;
        e.vx = 0;
        e.vz = 0;
      } else active = true;
      this.writeBend(e);
      changed = true;
    }
    this.bending = active;
    if (changed) {
      this.caneBend.needsUpdate = true;
      this.flagBend.needsUpdate = true;
    }
  }

  /** Upload one cane's deflection to its cane and pennant instances. */
  private writeBend(e: EndInfo): void {
    const b2 = e.bx * e.bx + e.bz * e.bz;
    // the top comes down as the rod bends over (arc length kept roughly constant)
    const hh = e.h * e.h;
    const drop = b2 > 0 ? e.h - Math.sqrt(Math.max(hh - 0.75 * b2, 0.2 * hh)) : 0;
    if (e.cane >= 0) this.caneBend.setXYZ(e.cane, e.bx, e.bz, drop / (e.h + 0.04));
    if (e.flag >= 0) {
      // world offset (bx, -drop, bz) into the pennant's frame: x along (dx, dz) * fs, y up * fs, z = (-dz, dx)
      const fs = e.fs;
      const bx = e.bx * e.hf;
      const bz = e.bz * e.hf;
      this.flagBend.setXYZ(e.flag, (bx * e.dx + bz * e.dz) / fs, (-drop * e.hf) / fs, -bx * e.dz + bz * e.dx);
    }
  }

  // ---- build ---------------------------------------------------------------------------------------

  private build(): void {
    this.ends = [];
    this.matricesFresh = false;
    this.beaconGate = -1;
    this.beaconGeo.setDrawRange(0, 0);
    const t = this.track;
    if (!t) {
      this.stripGeo.setDrawRange(0, 0);
      this.canes.count = 0;
      this.flags.count = 0;
      this.ringGeo.setDrawRange(0, 0);
      return;
    }
    const gates = t.gates.slice(0, MAX_GATES);
    for (let i = 0; i < gates.length; i++) this.computeEnds(gates[i], i);
    this.buildStrip(gates);
    this.buildRings();
    this.buildInstances();
  }

  /** (Re)allocate the ribbon geometry for n tapes. */
  private allocRings(n: number): void {
    const nv = Math.max(1, n) * RING_SEG * 2;
    const geo = this.ringGeo;
    geo.dispose();
    for (const k of Object.keys(geo.attributes)) geo.deleteAttribute(k);
    this.ringGlow = new Float32Array(nv);
    this.ringColor = new Float32Array(nv * 3);
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(nv * 3), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nv * 3), 3));
    geo.setAttribute('aGlow', new THREE.BufferAttribute(this.ringGlow, 1));
    geo.setAttribute('aTint', new THREE.BufferAttribute(this.ringColor, 3));
    const idx: number[] = [];
    for (let r = 0; r < Math.max(1, n); r++) {
      const b = r * RING_SEG * 2;
      for (let k = 0; k < RING_SEG; k++) {
        const k1 = (k + 1) % RING_SEG;
        // bottom row k, top row RING_SEG + k (double sided material: the winding only matters for the normals)
        idx.push(b + k, b + RING_SEG + k, b + k1, b + k1, b + RING_SEG + k, b + RING_SEG + k1);
      }
    }
    geo.setIndex(idx);
    geo.setDrawRange(0, n * RING_SEG * 6);
  }

  /**
   * Tape outline of a tree / lamp anchor at the tape height, cached per anchor. The bark (or post) mesh is cut with
   * two horizontal planes across the band; the tape runs round the outermost cut a few millimetres out, centred on
   * the trunk there (trunks lean and wander a few centimetres off their collision centre).
   */
  private ringFit(o: Obstacle): RingFit {
    const cached = this.ringFits.get(o.id);
    if (cached) return cached;
    const g = this.ground;
    const y = g.sampleField(g.base, o.x, o.z) + RIBBON_H;
    const gap = o.kind === 'lamp' ? TAPE_GAP_POST : TAPE_GAP_BARK;
    const r = new Float32Array(RING_SEG);
    const meshes = this.anchorMeshes(o);
    const seg: number[] = [];
    const reach = o.radius * 1.6 + 0.08;
    const band = RING_BAND * 0.5 + 0.012; // the band edges wobble ~1 cm
    sectionSegments(meshes, o.x, o.z, reach, [y - band, y + band], seg);
    let fit: RingFit | null = null;
    const c = outlineCentre(seg);
    if (c && radialProfile(seg, c.x, c.z, r)) {
      let mean = 0;
      for (let k = 0; k < RING_SEG; k++) mean += r[k] / RING_SEG;
      // sanity: a section of the trunk / post itself (not of a root, a branch or nothing)
      if (mean > o.radius * 0.3 && mean < o.radius * 1.4 && Math.hypot(c.x - o.x, c.z - o.z) < o.radius * 0.6) {
        // a tape pulled tight bridges the grooves of the bark: lift each point to the chord of its neighbours
        for (let it = 0; it < 2; it++) {
          for (let k = 0; k < RING_SEG; k++) {
            const a = r[(k + RING_SEG - 1) % RING_SEG];
            const b = r[(k + 1) % RING_SEG];
            const ch = 0.5 * (a + b) * Math.cos(Math.PI / RING_SEG);
            if (ch > r[k]) r[k] = ch;
          }
        }
        for (let k = 0; k < RING_SEG; k++) r[k] += gap;
        fit = { cx: c.x, cz: c.z, y, r, measured: true };
      }
    }
    if (!fit) {
      // fallback (mesh not found): the lamp post profile / a typical trunk taper at the tape height
      const rr = o.kind === 'lamp' ? lampPostRadius(RIBBON_H + 0.01) + gap : o.radius * 0.8 + gap;
      r.fill(rr);
      fit = { cx: o.x, cz: o.z, y, r, measured: false };
    }
    this.ringFits.set(o.id, fit);
    return fit;
  }

  /** Meshes that may hold an anchor's trunk / post: the garden's bark meshes and small meshes standing on it. */
  private anchorMeshes(o: Obstacle): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    // world matrices may not be computed yet (first track set before the first render); once per build
    if (!this.matricesFresh) {
      this.scene.updateMatrixWorld();
      this.matricesFresh = true;
    }
    this.scene.traverse((m) => {
      const mesh = m as THREE.Mesh;
      if (!mesh.isMesh || (m as THREE.InstancedMesh).isInstancedMesh || (m as THREE.SkinnedMesh).isSkinnedMesh) return;
      if (m === this.strip || m === this.rings || m.parent === this.root) return;
      if (o.kind === 'tree') {
        if (m.name === 'bark' || m.name === 'birchBark') out.push(mesh);
        return;
      }
      // a lamp post: a small mesh placed on the lamp (the lantern head / glass do not reach down to the tape)
      const e = m.matrixWorld.elements;
      const geo = mesh.geometry;
      if (Math.hypot(e[12] - o.x, e[14] - o.z) > 0.05) return;
      if (!geo.boundingSphere) geo.computeBoundingSphere();
      if (geo.boundingSphere && geo.boundingSphere.radius < 2) out.push(mesh);
    });
    return out;
  }

  /** Build the merged ribbon geometry for the current ring ends. */
  private buildRings(): void {
    let n = 0;
    for (const e of this.ends) if (e.ring) n++;
    this.allocRings(n);
    if (!n) return;
    const pos = (this.ringGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const nor = (this.ringGeo.getAttribute('normal') as THREE.BufferAttribute).array as Float32Array;
    let ri = 0;
    for (const e of this.ends) {
      const f = e.fit;
      if (!e.ring || !f) continue;
      const b = ri * RING_SEG * 2;
      // a different twist of the fabric per tape; round a thin post the band lies flatter (less slack to crumple)
      const ph = (e.gate * 1.7 + (e.dx > 0 ? 0.6 : 0)) % (Math.PI * 2);
      const slack = Math.min(1, Math.max(0.35, f.r[0] / 0.15));
      for (let k = 0; k < RING_SEG; k++) {
        const a = (k / RING_SEG) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const rk = f.r[k];
        const x = f.cx + ca * rk;
        const z = f.cz + sa * rk;
        // normal of the outline (perpendicular to the chord of the neighbours)
        const kp = (k + RING_SEG - 1) % RING_SEG;
        const kn = (k + 1) % RING_SEG;
        const ap = (kp / RING_SEG) * Math.PI * 2;
        const an = (kn / RING_SEG) * Math.PI * 2;
        const tx = Math.cos(an) * f.r[kn] - Math.cos(ap) * f.r[kp];
        const tz = Math.sin(an) * f.r[kn] - Math.sin(ap) * f.r[kp];
        const tl = Math.hypot(tx, tz) || 1;
        const nx = tz / tl;
        const nz = -tx / tl;
        // slightly irregular fabric: the band height wobbles round the trunk
        const wob = slack * (0.006 * Math.sin(a * 3 + 0.7 + ph) + 0.003 * Math.sin(a * 7 + ph * 2));
        for (let row = 0; row < 2; row++) {
          const v = b + row * RING_SEG + k;
          pos[v * 3] = x;
          pos[v * 3 + 1] = f.y + wob + (row ? 0.5 : -0.5) * RING_BAND;
          pos[v * 3 + 2] = z;
          nor[v * 3] = nx;
          nor[v * 3 + 1] = 0;
          nor[v * 3 + 2] = nz;
        }
      }
      ri++;
    }
    this.ringGeo.getAttribute('position').needsUpdate = true;
    this.ringGeo.getAttribute('normal').needsUpdate = true;
    this.ringGeo.computeBoundingSphere();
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
        // the tape hugs the trunk / post (fitted outline); the pennant hangs where the tape faces the gap
        const fit = this.ringFit(o);
        const r = profileAt(fit.r, Math.atan2(dz, dx));
        // the ground line starts just outside the collision body (the tape can sit inside it at a flared trunk base)
        const rl = Math.max(r, o.radius) + 0.05;
        return {
          gate: gi, ring: true, x: fit.cx, z: fit.cz, ringR: r, fit,
          hx: fit.cx + dx * r, hz: fit.cz + dz * r, dx, dz,
          lx: o.x + dx * rl, lz: o.z + dz * rl,
          bx: 0, bz: 0, vx: 0, vz: 0, h: 0, cane: -1, flag: -1, fs: 1, hf: 0,
        };
      }
      const off = anchorKind === 'bush' ? 0.16 : anchorKind === 'rock' ? 0.07 : anchorKind === 'shed' ? 0.1 : isFence ? 0.12 : 0;
      const px = sx + dx * off;
      const pz = sz + dz * off;
      return {
        gate: gi, ring: false, x: px, z: pz, ringR: 0, fit: null, hx: px, hz: pz, dx, dz, lx: px, lz: pz,
        bx: 0, bz: 0, vx: 0, vz: 0, h: 0, cane: -1, flag: -1, fs: 1, hf: 0,
      };
    };
    this.ends.push(mk(oa?.kind, true, g.a.anchor === FENCE_ANCHOR));
    this.ends.push(mk(ob?.kind, false, g.b.anchor === FENCE_ANCHOR));
  }

  private buildStrip(gates: Gate[]): void {
    // count vertices: rows every STRIP_STEP along the gate (ruts crossing the line), STRIP_ACROSS columns across it
    // (a convex crest under the line, e.g. the jump, must not swallow the centre of the strip)
    const NA = STRIP_ACROSS.length;
    let nv = 0;
    const segs: number[] = [];
    for (let i = 0; i < gates.length; i++) {
      const e0 = this.ends[i * 2];
      const e1 = this.ends[i * 2 + 1];
      const len = Math.hypot(e1.lx - e0.lx, e1.lz - e0.lz);
      const n = Math.max(2, Math.ceil(len / STRIP_STEP));
      segs.push(n);
      nv += (n + 1) * NA;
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
        for (let j = 0; j < NA; j++) {
          const side = STRIP_ACROSS[j];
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
          for (let j = 0; j + 1 < NA; j++) {
            const a = base + k * NA + j; // row k, column j
            const b = a + NA; // row k + 1
            if (s > 0) idx.push(a, a + 1, b, a + 1, b + 1, b);
            else idx.push(a, b, a + 1, a + 1, b, b + 1);
          }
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
    for (let e = 0; e < this.ends.length; e++) {
      const end = this.ends[e];
      const sf = end.gate === 0;
      const passed = this.states[end.gate] === GS.Passed;
      const gy = this.ground.heightAt(end.x, end.z);
      let hoistY: number;
      if (end.ring) {
        // the tape is tied at a fixed height on the trunk (buildRings); the pennant hangs from its top edge
        hoistY = (end.fit ? end.fit.y : gy + RIBBON_H) + RING_BAND * 0.5;
        end.cane = -1;
      } else {
        const h = sf ? CANE_H_SF : CANE_H;
        // tiny lean for a hand-planted look
        const lean = 0.035;
        const la = (e * 2.399 + end.gate) % (Math.PI * 2);
        this.v1.set(Math.cos(la) * lean, 1, Math.sin(la) * lean).normalize();
        this.q.setFromUnitVectors(this.v2.set(0, 1, 0), this.v1);
        m.compose(this.v3.set(end.x, gy - 0.04, end.z), this.q, this.v2.set(1, h + 0.04, 1));
        end.cane = nc;
        end.h = h;
        this.canes.setMatrixAt(nc++, m);
        // passed gates: the pennant slides down the cane ("half mast")
        hoistY = gy + h - 0.01 - (passed ? PASSED_FLAG_DROP : 0);
        const yf = (hoistY - (gy - 0.04)) / (h + 0.04); // same quadratic bend profile as the cane shader
        end.hf = yf * yf;
        end.hx = end.x + this.v1.x * h;
        end.hz = end.z + this.v1.z * h;
      }
      // pennant: local +X flies into the gap, +Y up, +Z = X x Y
      const dx = end.dx;
      const dz = end.dz;
      m.set(dx, 0, -dz, end.hx, 0, 1, 0, hoistY, dz, 0, dx, end.hz, 0, 0, 0, 1);
      // chequered flags are a bit larger, passed ones smaller
      const fs = (sf ? 1.25 : 1) * (passed ? PASSED_FLAG_SCALE : 1);
      if (fs !== 1) m.scale(this.v1.set(fs, fs, 1));
      end.flag = nf;
      end.fs = fs;
      this.flags.setMatrixAt(nf, m);
      this.flagInfo.setXYZW(nf, end.gate, sf ? 1 : 0, end.ring ? 1 : 0, (e * 0.618) % 1);
      nf++;
      this.writeBend(end);
    }
    this.canes.count = nc;
    this.flags.count = nf;
    this.canes.instanceMatrix.needsUpdate = true;
    this.flags.instanceMatrix.needsUpdate = true;
    this.flagInfo.needsUpdate = true;
    this.caneBend.needsUpdate = true;
    this.flagBend.needsUpdate = true;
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
        const v0 = nr * RING_SEG * 2;
        const rcol = this.ringColor;
        for (let v = v0; v < v0 + RING_SEG * 2; v++) {
          rcol[v * 3] = rc.r;
          rcol[v * 3 + 1] = rc.g;
          rcol[v * 3 + 2] = rc.b;
          this.ringGlow[v] = glow;
        }
        nr++;
      }
    }
    this.flagColor.needsUpdate = true;
    this.flagGlow.needsUpdate = true;
    this.ringGeo.getAttribute('aTint').needsUpdate = true;
    this.ringGeo.getAttribute('aGlow').needsUpdate = true;
    // pennant size / height depend on the state (passed = smaller, lower)
    this.buildInstances();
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
    const col = gate === 0 ? BEACON_SF : BEACON_NEXT;
    for (let k = 0; k < 2; k++) {
      const e = k === 0 ? e0 : e1;
      // inside the gap, clear of the trunk / post (a column of light wrapped round a lamp post read as smoke); on a
      // cane a few centimetres into the gap so the cane stays visible in front of it
      const off = e.ring ? BEACON_W * 0.55 + 0.03 : 0.04;
      const bx = (e.ring ? e.hx : e.x) + e.dx * off;
      const bz = (e.ring ? e.hz : e.z) + e.dz * off;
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

// ---- helpers ------------------------------------------------------------------------------------------

/**
 * Day self-glow factor for the current exposure: 1 at noon; as the eye adapts to dusk / dawn (exposure up to ~4.2,
 * night factor still ~0) the glow is divided down (a bit more than 1 / exposure), so the lines and tapes stay at or a
 * little under their noon screen brightness instead of shining 3x brighter in a dim scene. The shaders blend from
 * this towards their fixed night glow with the night factor.
 */
function dayGlow(exposure: number): number {
  const r = NOON_EXPOSURE / Math.max(exposure, 0.05);
  return Math.min(1.15, Math.pow(r, GLOW_EXPOSURE_POW));
}

/** Radius of the garden lamp post (Lamps.ts: 0.038 m at 0.11 m tapering to 0.0325 m at 1.10 m) at a height. */
function lampPostRadius(h: number): number {
  const t = Math.min(1, Math.max(0, (h - 0.11) / 0.99));
  return 0.038 + (0.0325 - 0.038) * t;
}

/** Outline radius at angle a (rad, from +x towards +z), linear between the RING_SEG samples. */
function profileAt(r: Float32Array, a: number): number {
  const n = r.length;
  let f = (a / (Math.PI * 2)) * n;
  f -= Math.floor(f / n) * n;
  const i = Math.floor(f) % n;
  const t = f - Math.floor(f);
  return r[i] + (r[(i + 1) % n] - r[i]) * t;
}

const _sphere = new THREE.Sphere();

/**
 * Cut the meshes with the horizontal planes y = planes[i] near (cx, cz) (within `reach`): appends the outline segments
 * (x0, z0, x1, z1) of every triangle crossing a plane. World space (matrixWorld applied). One-off per anchor.
 */
function sectionSegments(meshes: THREE.Mesh[], cx: number, cz: number, reach: number, planes: number[], out: number[]): void {
  const r2 = reach * reach;
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const y of planes) {
    yMin = Math.min(yMin, y);
    yMax = Math.max(yMax, y);
  }
  const ys = [0, 0, 0];
  const xs = [0, 0, 0];
  const zs = [0, 0, 0];
  for (const m of meshes) {
    const geo = m.geometry;
    const pa = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pa || !(pa as THREE.BufferAttribute).isBufferAttribute || pa.itemSize !== 3) continue;
    if (!geo.boundingSphere) geo.computeBoundingSphere();
    if (geo.boundingSphere) {
      _sphere.copy(geo.boundingSphere).applyMatrix4(m.matrixWorld);
      const dx = _sphere.center.x - cx;
      const dz = _sphere.center.z - cz;
      const cy = _sphere.center.y;
      if (dx * dx + dz * dz > (_sphere.radius + reach) ** 2 || cy - _sphere.radius > yMax || cy + _sphere.radius < yMin) continue;
    }
    const p = pa.array as ArrayLike<number>;
    const e = m.matrixWorld.elements;
    const index = geo.index ? (geo.index.array as ArrayLike<number>) : null;
    const nTri = index ? Math.floor(index.length / 3) : Math.floor(pa.count / 3);
    for (let t = 0; t < nTri; t++) {
      let near = false;
      let lo = Infinity;
      let hi = -Infinity;
      for (let c = 0; c < 3; c++) {
        const vi = index ? index[t * 3 + c] : t * 3 + c;
        const lx = p[vi * 3];
        const ly = p[vi * 3 + 1];
        const lz = p[vi * 3 + 2];
        const wx = e[0] * lx + e[4] * ly + e[8] * lz + e[12];
        const wy = e[1] * lx + e[5] * ly + e[9] * lz + e[13];
        const wz = e[2] * lx + e[6] * ly + e[10] * lz + e[14];
        xs[c] = wx;
        ys[c] = wy;
        zs[c] = wz;
        if (wy < lo) lo = wy;
        if (wy > hi) hi = wy;
        const ddx = wx - cx;
        const ddz = wz - cz;
        if (ddx * ddx + ddz * ddz < r2) near = true;
      }
      if (!near || hi < yMin || lo > yMax) continue;
      for (const yc of planes) {
        if (!(lo <= yc && hi > yc)) continue;
        // the two edges that cross the plane
        let n = 0;
        let x0 = 0;
        let z0 = 0;
        for (let c = 0; c < 3; c++) {
          const d = (c + 1) % 3;
          if (ys[c] > yc === ys[d] > yc) continue;
          const f = (yc - ys[c]) / (ys[d] - ys[c]);
          const ix = xs[c] + (xs[d] - xs[c]) * f;
          const iz = zs[c] + (zs[d] - zs[c]) * f;
          if (n === 0) {
            x0 = ix;
            z0 = iz;
          } else out.push(x0, z0, ix, iz);
          n++;
        }
      }
    }
  }
}

/** Length-weighted centre of an outline made of segments (x0, z0, x1, z1)*. */
function outlineCentre(seg: number[]): { x: number; z: number } | null {
  let sx = 0;
  let sz = 0;
  let sw = 0;
  for (let i = 0; i < seg.length; i += 4) {
    const w = Math.hypot(seg[i + 2] - seg[i], seg[i + 3] - seg[i + 1]);
    sx += (seg[i] + seg[i + 2]) * 0.5 * w;
    sz += (seg[i + 1] + seg[i + 3]) * 0.5 * w;
    sw += w;
  }
  return sw > 1e-4 ? { x: sx / sw, z: sz / sw } : null;
}

/**
 * Outermost outline radius seen from (cx, cz) at RING_SEG angles (rays against the segments). Angles without a hit
 * are filled from their neighbours; false when the outline covers too little of the circle to be a trunk.
 */
function radialProfile(seg: number[], cx: number, cz: number, out: Float32Array): boolean {
  const n = out.length;
  let hits = 0;
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    let best = 0;
    for (let i = 0; i < seg.length; i += 4) {
      const px = seg[i];
      const pz = seg[i + 1];
      const ex = seg[i + 2] - px;
      const ez = seg[i + 3] - pz;
      const den = dx * ez - dz * ex;
      if (Math.abs(den) < 1e-12) continue;
      const wx = px - cx;
      const wz = pz - cz;
      const t = (wx * ez - wz * ex) / den;
      const s = (dz * wx - dx * wz) / den;
      if (s >= -1e-6 && s <= 1 + 1e-6 && t > best) best = t;
    }
    out[k] = best;
    if (best > 0) hits++;
  }
  if (hits < n * 0.8) return false;
  // fill gaps (a missed sliver between two segments) from the nearest hits on both sides
  for (let k = 0; k < n; k++) {
    if (out[k] > 0) continue;
    let a = 1;
    while (out[(k - a + n) % n] <= 0 && a < n) a++;
    let b = 1;
    while (out[(k + b) % n] <= 0 && b < n) b++;
    const ra = out[(k - a + n) % n];
    const rb = out[(k + b) % n];
    out[k] = ra + (rb - ra) * (a / (a + b));
  }
  return true;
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

// Box-filtered checkerboard (p in squares, w = pixel footprint in squares): the exact average of the pattern over the
// footprint, so the squares fade to an even grey as they shrink below a pixel instead of breaking into a barcode.
const CHECKER_GLSL = /* glsl */ `
float checkerBox(vec2 p, vec2 w) {
  vec2 i = 2.0 * (abs(fract((p - 0.5 * w) * 0.5) - 0.5) - abs(fract((p + 0.5 * w) * 0.5) - 0.5)) / w;
  return 0.5 - 0.5 * i.x * i.y;
}
`;

// Self-glow of pennants and ribbons. By day a touch keeps the colours saturated in shade; it is divided down as the
// exposure rises at dusk / dawn (uDayGlow), so a white tape does not light up in the blue hour. At night the scene
// exposure is ~3.3x the noon one, so the glow only goes up a little: the next gate's pennant ends up ~1 in exposed
// units (bright, but under the night bloom threshold of 1.5), upcoming ones dim, passed ones unlit fabric.
const GLOW_FS = /* glsl */ `
{
  float isNext = step(0.9, vGlow);
  float pulse = 0.5 + 0.5 * sin(uTime * 5.0);
  float k = mix(0.16 * uDayGlow, 0.24, uNight) * vGlow * (1.0 + isNext * mix(0.55, 0.4, uNight) * pulse);
  totalEmissiveRadiance += diffuseColor.rgb * k;
}
`;

// Pennants and canes right in front of the camera (the chase cam swinging through a gate end) dither away instead of
// filling the screen. Uses the view-space position every lit material has; shadows (depth materials) are unaffected.
const NEAR_CAM_FADE_FS = /* glsl */ `
{
  float keepNear = smoothstep(0.32, 0.7, length(vViewPosition));
  if (keepNear < 1.0) {
    float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (ign >= keepNear) discard;
  }
}
`;

// Cane bending: aBend.xy = top deflection (m, the cane's frame is world-aligned up to its slight lean), aBend.z = top
// drop (local units); quadratic profile from the planted base.
const CANE_VS_BEND = /* glsl */ `
{
  float yb = position.y * position.y;
  transformed.x += aBend.x * yb;
  transformed.z += aBend.y * yb;
  transformed.y -= aBend.z * yb;
}
`;

const FLAG_VS_DECL = /* glsl */ `
uniform float uTime;
attribute vec4 aFlagInfo; // number, chequered, hanging-from-ribbon, seed
attribute float aGlow;
attribute vec3 aTint;
attribute vec3 aBend; // hoist offset in the pennant frame (follows the bent cane top)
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
transformed += aBend;
vFlagUv = uv;
vFlagInfo = aFlagInfo;
vGlow = aGlow;
vTint = aTint;
`;

const FLAG_FS_DECL = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uDayGlow;
uniform sampler2D uAtlas;
varying vec2 vFlagUv;
varying vec4 vFlagInfo;
varying float vGlow;
varying vec3 vTint;
${CHECKER_GLSL}
`;

const FLAG_FS_COLOR = /* glsl */ `
{
  vec2 fuv = vFlagUv;
  // swallowtail notch at the fly end
  float notch = 0.86 + 0.14 * abs(fuv.y - 0.5) * 2.0;
  if (fuv.x > notch) discard;
  vec3 col = vTint;
  if (vFlagInfo.y > 0.5) {
    vec2 q = vec2(fuv.x * 6.0, fuv.y * 4.0);
    float chk = checkerBox(q, fwidth(q) * 1.3 + 1e-4);
    // white squares at ~0.78: cotton, not a light source (0.95 clipped under the sun and bloomed at night)
    col = mix(vec3(0.02), vec3(0.78), chk);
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
uniform float uDayGlow;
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
uniform float uDayGlow;
varying vec2 vUv2;
varying vec4 vInfo;
varying float vState;
${CHECKER_GLSL}
void main() {
  float s = vUv2.x;          // metres along the gate
  float n = vUv2.y;          // metres across (+ = crossing direction)
  float len = vInfo.z;
  float isNext = step(0.5, vState) * step(vState, 1.5);
  float passed = step(1.5, vState);
  float sf = vInfo.x;
  vec2 fwp = fwidth(vUv2) + 1e-4; // metres per pixel along / across the gate
  float fw = fwp.y;
  // fade in/out at the ends of the line
  float endFade = smoothstep(0.0, 0.12, s) * smoothstep(0.0, 0.12, len - s);
  vec3 col = vec3(0.0);
  float a = 0.0;
  float pulse = 0.5 + 0.5 * sin(uTime * 5.0);
  if (sf > 0.5) {
    // chequered band, 2 rows of 7 cm squares. Far away (seen almost edge-on the band is only a pixel or two tall) it
    // keeps at least ~2 px and fades in proportion instead of dropping out between pixel rows.
    float hb = 0.07;
    float hbE = max(hb, fw);
    float inBand = 1.0 - smoothstep(hbE - fw, hbE + fw, abs(n));
    float chk = checkerBox(vec2(s, n + hb) / 0.07, fwp * (1.3 / 0.07));
    col = mix(vec3(0.015), vec3(0.85), chk);
    a = inBand * 0.92 * sqrt(hb / hbE);
  } else {
    // dashed centre line, flowing along the gate; the same minimum width far away
    float w = mix(0.018, 0.026, isNext);
    float wE = max(w, fw * 0.75);
    float line = (1.0 - smoothstep(wE - fw, wE + fw, abs(n))) * sqrt(w / wE);
    float f = fract(s / 0.22 - uTime * 0.35);
    float aw = min(fwp.x / 0.22, 1.0); // dash periods per pixel
    float dash = smoothstep(0.42 - aw, 0.5 + aw, f) * (1.0 - smoothstep(0.92 - aw, 1.0 + aw, f));
    dash = mix(dash, 0.5, smoothstep(0.15, 0.4, aw)); // dashes under ~3 px: their average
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
    float cu = c / 0.26;
    float band = fract(cu);
    float cw = min(fwidth(cu), 1.0);                        // chevron periods per pixel
    float chev = smoothstep(-0.5 * cw, 0.05 + 0.5 * cw, band) * (1.0 - smoothstep(0.13 - 0.5 * cw, 0.19 + 0.5 * cw, band)) * armLen;
    // too fine to resolve (far away, edge-on): no chevrons rather than moire; the line and the beacons remain
    chev *= 1.0 - smoothstep(0.25, 0.5, cw);
    float acrossFade = 1.0 - smoothstep(0.14, 0.34, abs(n));
    float keepOut = smoothstep(0.05 + sf * 0.05, 0.08 + sf * 0.05, abs(n));
    float ca = chev * acrossFade * keepOut * 0.8;
    col = mix(col, vec3(1.0, 0.9, 0.5), ca / max(a + ca, 1e-3));
    a = max(a, ca);
  }
  a *= endFade;
  a *= mix(1.0, 0.18, passed);
  if (a < 0.003) discard;
  // emissive (unlit) line, pulsing when next. The day glow is divided down as the exposure rises (uDayGlow: dusk and
  // dawn run at 2-3x the noon exposure while the night factor is still 0); at night the scene exposure is ~3.3x the
  // noon one: the line reads as bright tape (~1 exposed) instead of a neon tube blooming like the lamp bulbs
  float glow = mix(0.9 * uDayGlow, 0.3, uNight) * (1.0 + isNext * mix(0.6, 0.35, uNight) * pulse);
  if (sf > 0.5) glow = mix(0.85 * uDayGlow, 0.26, uNight);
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
  // a little wider far away so a gate across the garden still gets a few pixels of glow
  float d = length(toCam.xz);
  float w = ${BEACON_W.toFixed(3)} * (1.0 + 0.05 * clamp(d - 4.0, 0.0, 14.0));
  vec3 p = aBase + right * (aCorner.x * w) + vec3(0.0, aCorner.y * ${BEACON_H.toFixed(3)} - 0.02, 0.0);
  vec4 mvPosition = viewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  vC = aCorner;
  vTint = aTint;
  vDist = d;
}
`;

const BEACON_FS = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uDayGlow;
varying vec2 vC;
varying vec3 vTint;
varying float vDist;
void main() {
  float across = exp(-vC.x * vC.x * 5.0);
  float core = exp(-vC.x * vC.x * 40.0);
  // clamped: the interpolated corner can overshoot 1 by an ulp and sqrt(<0) = NaN would poison the bloom chain
  float up = clamp(1.0 - vC.y, 0.0, 1.0);
  float fade = up * sqrt(up) * smoothstep(0.0, 0.06, vC.y);
  // slow rising shimmer, a little uneven across so it reads as a glow, not a flat card
  float shimmer = 0.72 + 0.28 * sin(vC.y * 13.0 - uTime * 3.2 + vC.x * 1.7);
  float pulse = 0.85 + 0.15 * sin(uTime * 5.0);
  // fade out as the camera gets close: up close the pennants mark the gate, the beacon is for finding it from afar
  float near = smoothstep(1.8, 4.5, vDist) * (1.0 + 0.5 * smoothstep(6.0, 14.0, vDist));
  // additive: what reaches the screen is col * a. Day: a faint tinted shimmer, divided down as the exposure rises at
  // dusk / dawn (uDayGlow). Night: about the day value divided by the night exposure rise (~3.3x), so the column
  // glows softly instead of blooming like a lamp
  float a = (across * 0.5 + core * 0.5) * fade * shimmer * pulse * near * 0.3;
  vec3 col = vTint * mix(uDayGlow, 0.45, uNight);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;
