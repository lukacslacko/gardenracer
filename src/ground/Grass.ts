// 3D lawn: GPU-instanced grass blades that grow from the live ground and react to wear, flattening,
// thrown soil and the car (owner: grass).
//
// Structure
//   * The garden is split into world-aligned 0.5 m tiles. Every frame the CPU walks the tiles around the camera
//     (nearest first), drops tiles outside the view frustum / range / without grass and sorts the rest into
//     eight LOD buckets by distance. Each bucket is one instanced draw (instance = tile) of a blade patch with
//     fewer segments and fewer blades further away -> <= 8 draw calls, front-to-back, no per-blade CPU work
//     (~0.1 ms CPU per frame). For zoomed-in cameras (the standing views' telephoto framing) the LOD distance is
//     scaled by the zoom (settings.zoomDensity caps it), so density follows the on-screen blade size.
//   * All per-blade work happens in the vertex shader (grassShader.ts): position from a hashed R2 pattern
//     (stable in world space), ground height / cover / flattening from GroundTextures, static lawn character
//     from grassMask.ts, wind, car push, LOD fade.
//   * Shading is three's MeshStandardMaterial (sun/moon + shadow, hemisphere, IBL, fog) + translucency & root AO;
//     lamp / headlight spots come through a cheaper culled loop with one-tap shadows (grassLights.ts).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { WORLD } from '../core/config';
import { bus } from '../core/events';
import type { VehicleState } from '../core/types';
import { DEFAULT_SPEC, type VehicleSpec } from '../vehicle/VehicleSpec';
import type { GroundSim } from './GroundSim';
import type { GroundTextures } from './GroundTextures';
import { buildBladePatch, GRASS_TILE } from './grassGeometry';
import { GrassLights } from './grassLights';
import { buildGrassMask } from './grassMask';
import { createGrassMaterial, createGrassUniforms, type GrassUniforms } from './grassShader';
import { createGrassTerrainUniforms, type GrassTerrainUniforms } from './grassTerrain';

/** tan of half the field of view below which the blade LOD follows the zoom (fov 50 deg) */
const ZOOM_LOD_TAN = Math.tan((25 * Math.PI) / 180);

interface Bucket {
  /** tiles whose nearest point is closer than this (m) */
  maxDist: number;
  segments: number;
  blades: number;
  geo: THREE.InstancedBufferGeometry;
  tiles: THREE.InstancedBufferAttribute;
  mesh: THREE.Mesh;
  n: number;
}

/** Tuning knobs exposed for the integrator / debugging (all live; change and they apply next frame). */
export interface GrassSettings {
  /** radius (m) inside which every blade is drawn */
  fullDensityRadius: number;
  /** density falloff exponent beyond fullDensityRadius */
  falloff: number;
  /** max range (m); blades fade out over the last ~35 % */
  range: number;
  /** blade height range (m) */
  minHeight: number;
  maxHeight: number;
  /** base blade width (m) */
  width: number;
  /** translucency, flattened-stripe sheen and root AO strengths (1 = default) */
  translucency: number;
  stripes: number;
  ao: number;
  /** max density gain for zoomed-in (telephoto) cameras: blade density follows the on-screen size, i.e. the
   *  distance scaled by tan(fov/2) / tan(25 deg), down to 1 / zoomDensity (1 = off; fov >= 50 deg is never affected) */
  zoomDensity: number;
  /** 0..1: how much distant pristine lawn drops its per-blade highlights (bleached tips, grazing sheen, single dry
   *  blades) so it reads as a smooth lawn rather than pale whiskers (1 = default, 0 = every blade as up close) */
  farCalm: number;
}

export class Grass {
  readonly object = new THREE.Group();
  readonly settings: GrassSettings;
  /** shared shader uniforms (live) */
  readonly uniforms: GrassUniforms | null = null;
  /** blades per tile at full density (GRASS_TILE^2 m^2) */
  readonly bladesPerTile: number;
  /** shared uniforms for GRASS_TERRAIN_GLSL (terrain lawn colour hand-over), updated every frame */
  readonly terrainUniforms: GrassTerrainUniforms = createGrassTerrainUniforms();
  /** wind: unit direction (x, z) and strength 0..1; animate with setWind() */
  readonly wind = { x: 0.8, z: 0.6, strength: 0.5, auto: true };
  /** the blades' own local-light path (lamp / headlight spots, see grassLights.ts) */
  readonly lights = new GrassLights();

  private readonly buckets: Bucket[] = [];
  private readonly material: THREE.MeshStandardMaterial | null = null;
  private readonly enabled: boolean;
  private spec: VehicleSpec = DEFAULT_SPEC;
  private car: VehicleState | null = null;
  private readonly pixelRatioCap: number;
  private readonly offBus: Array<() => void> = [];
  /** integrated gust-field advection (m), so direction changes never make the pattern jump */
  private windOfsX = 0;
  private windOfsZ = 0;

  // tile grid covering the garden
  private readonly tx0 = Math.floor(WORLD.minX / GRASS_TILE);
  private readonly tz0 = Math.floor(WORLD.minZ / GRASS_TILE);
  private readonly ntx = Math.ceil(WORLD.maxX / GRASS_TILE) - Math.floor(WORLD.minX / GRASS_TILE);
  private readonly ntz = Math.ceil(WORLD.maxZ / GRASS_TILE) - Math.floor(WORLD.minZ / GRASS_TILE);
  private readonly tileMinY: Float32Array;
  private readonly tileMaxY: Float32Array;
  private readonly tileCover: Float32Array;
  private refreshCursor = 0;
  /** tile offsets (dx, dz) around the camera tile, nearest first (radius spiralRange tiles) */
  private spiral: Int16Array = new Int16Array(0);
  private spiralRange = -1;

  private readonly frustum = new THREE.Frustum();
  private readonly projView = new THREE.Matrix4();
  private readonly box = new THREE.Box3();
  private readonly tmpV = new THREE.Vector3();
  private readonly one = new THREE.Vector3(1, 1, 1);
  private readonly hullPos = new THREE.Vector3();
  /** debug counters of the last update */
  readonly info = { tiles: 0, bucketTiles: [0, 0, 0, 0, 0, 0, 0, 0], blades: 0, verts: 0, cpuMs: 0 };

  constructor(scene: THREE.Scene, private readonly ground: GroundSim, textures: GroundTextures, quality: QualitySettings) {
    this.object.name = 'grass';
    scene.add(this.object);
    const q = Math.max(0, quality.grassDensity);
    this.enabled = q > 0;
    this.pixelRatioCap = quality.pixelRatio;
    this.settings = {
      fullDensityRadius: 2.4 * Math.min(1.25, Math.max(0.7, Math.sqrt(q))),
      falloff: 1.55,
      range: Math.min(26, 13 + 7 * q),
      minHeight: 0.03,
      maxHeight: 0.068,
      // fewer blades at low quality -> wider blades keep the lawn's coverage
      width: 0.0056 / Math.pow(Math.min(1, Math.max(0.3, q)), 0.35),
      translucency: 1,
      stripes: 1,
      ao: 1,
      farCalm: 1,
      zoomDensity: 2,
    };
    this.bladesPerTile = Math.round(4200 * Math.min(1.6, q) * GRASS_TILE * GRASS_TILE);

    const nt = this.ntx * this.ntz;
    this.tileMinY = new Float32Array(nt);
    this.tileMaxY = new Float32Array(nt);
    this.tileCover = new Float32Array(nt);
    if (!this.enabled) return;

    this.refreshAllTiles();
    this.offBus.push(bus.on('groundReset', () => this.refreshAllTiles()));

    const mask = buildGrassMask();
    const uniforms = createGrassUniforms(mask.texture, mask.xform);
    this.uniforms = uniforms;
    this.material = createGrassMaterial(uniforms, textures.uniforms, this.lights.uniforms);
    // local lights (lamps, headlights) are copied at render time: after this frame's world matrices and shadow maps
    this.material.onBeforeRender = (renderer, sc, camera) => this.lights.update(renderer, sc, camera);

    // LOD buckets by distance of the tile's nearest point; fewer segments and blades further out
    const D0 = this.settings.fullDensityRadius;
    // (sqrt(2) spacing beyond D0 keeps the over-provisioned share of each bucket's blade count below ~40 %)
    const segs = quality.level === 'low' ? [3, 3, 2, 2, 1, 1, 1, 1] : [5, 4, 3, 2, 2, 1, 1, 1];
    const r2 = Math.SQRT2;
    const dists = [D0 * 0.5, D0, D0 * r2, D0 * 2, D0 * 2 * r2, D0 * 4, D0 * 4 * r2, Infinity];
    const maxTiles = nt;
    for (let b = 0; b < dists.length; b++) {
      const near = b === 0 ? 0 : dists[b - 1];
      const dens = Math.min(1, Math.pow(D0 / Math.max(near, 1e-3), this.settings.falloff));
      const blades = Math.max(1, Math.ceil(this.bladesPerTile * dens));
      const geo = buildBladePatch(blades, segs[b], this.bladesPerTile);
      const tiles = new THREE.InstancedBufferAttribute(new Float32Array(maxTiles * 2), 2);
      tiles.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aTile', tiles);
      geo.instanceCount = 0;
      const mesh = new THREE.Mesh(geo, this.material);
      mesh.name = `grass-lod${b}`;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      this.object.add(mesh);
      this.buckets.push({ maxDist: dists[b], segments: segs[b], blades, geo, tiles, mesh, n: 0 });
    }
  }

  /** Vehicle geometry used for the tyre / chassis push (defaults to DEFAULT_SPEC). */
  setVehicleSpec(spec: VehicleSpec): void {
    this.spec = spec;
  }

  /** The car whose tyres and chassis push the grass (pass null to disable). Also accepted by update(). */
  setCar(state: VehicleState | null): void {
    this.car = state;
  }

  /** Override the wind (unit-ish direction on the ground plane, strength 0..1). auto=false stops the drift. */
  setWind(x: number, z: number, strength: number, auto = false): void {
    const l = Math.hypot(x, z) || 1;
    this.wind.x = x / l;
    this.wind.z = z / l;
    this.wind.strength = strength;
    this.wind.auto = auto;
  }

  /** time: seconds since start (wind animation); night 0..1; car: render-interpolated vehicle state */
  update(dt: number, camera: THREE.Camera, time: number, _night: number, car?: VehicleState | null): void {
    if (!this.enabled || !this.uniforms) return;
    const t0 = performance.now();
    if (car !== undefined) this.car = car;
    const u = this.uniforms;
    const s = this.settings;

    // ---- uniforms ----
    camera.updateMatrixWorld();
    const cam = this.tmpV.setFromMatrixPosition(camera.matrixWorld);
    const cx = cam.x;
    const cy = cam.y;
    const cz = cam.z;
    u.uCamPos.value.set(cx, cy, cz);
    u.uTime.value = time;
    let pixAngle = 0.0012;
    // LOD distance scale: the standing cameras zoom in to frame the car (fov down to ~10 deg); there a blade 12 m
    // away is drawn as large as one 3 m away in the chase view, and the distance-based density left a sparse
    // stubble of single blades over the terrain. Density (and the LOD bucket) follow the on-screen size instead,
    // capped by settings.zoomDensity (a narrow frustum holds few tiles, so the blade count stays below the chase
    // view's).
    let lodScale = 1;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const pc = camera as THREE.PerspectiveCamera;
      const hPx = Math.max(240, window.innerHeight * Math.min(window.devicePixelRatio || 1, this.pixelRatioCap));
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(pc.fov) * 0.5) / pc.zoom;
      pixAngle = (2 * tanHalf) / hPx;
      lodScale = Math.min(1, Math.max(1 / Math.max(1, s.zoomDensity), tanHalf / ZOOM_LOD_TAN));
    }
    u.uPixelAngle.value = pixAngle;
    u.uLod.value.set(s.fullDensityRadius, s.falloff, s.range, lodScale);
    this.terrainUniforms.uGrassLod.value.set(s.fullDensityRadius, s.falloff, s.range, this.object.visible ? 1 : 0);
    const spacing = 1 / Math.sqrt(this.bladesPerTile / (GRASS_TILE * GRASS_TILE));
    u.uBlade.value.set(s.minHeight, s.maxHeight, s.width, spacing * 0.55);
    u.uLook.value.set(s.translucency, s.stripes, s.ao, Math.min(1, Math.max(0, s.farCalm)));
    const w = this.wind;
    if (w.auto) {
      const a = 0.65 + 0.35 * Math.sin(time * 0.031) + 0.15 * Math.sin(time * 0.083 + 1.7);
      w.x = Math.cos(a);
      w.z = Math.sin(a);
      w.strength = 0.45 + 0.15 * Math.sin(time * 0.11 + 0.4);
    }
    // gust bands travel downwind at roughly the wind speed. (Wrapping the offset makes the gust pattern jump,
    // so it only wraps after ~10 h of play; float32 keeps ~1 cm precision at that magnitude.)
    const gustSpeed = 2.5 + 2.5 * w.strength;
    this.windOfsX = (this.windOfsX + w.x * gustSpeed * dt) % 131072;
    this.windOfsZ = (this.windOfsZ + w.z * gustSpeed * dt) % 131072;
    u.uWind.value.set(w.x, w.z, 0.24 * w.strength, 0);
    u.uWindOfs.value.set(this.windOfsX, this.windOfsZ);
    this.updateCarUniforms();

    // ---- tile culling / LOD bucketing ----
    this.refreshTiles(32); // full sweep of the 2240 tiles in ~1.2 s (~30 us per frame)
    const range = s.range;
    const spiralR = Math.ceil(range / GRASS_TILE) + 1;
    if (spiralR !== this.spiralRange) this.buildSpiral(spiralR);
    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projView);
    const B = this.buckets;
    for (let b = 0; b < B.length; b++) B[b].n = 0;
    const ctx = Math.floor(cx / GRASS_TILE);
    const ctz = Math.floor(cz / GRASS_TILE);
    const sp = this.spiral;
    const T = GRASS_TILE;
    let tiles = 0;
    for (let k = 0; k < sp.length; k += 2) {
      const tx = ctx + sp[k];
      const tz = ctz + sp[k + 1];
      const ix = tx - this.tx0;
      const iz = tz - this.tz0;
      if (ix < 0 || iz < 0 || ix >= this.ntx || iz >= this.ntz) continue;
      const ti = iz * this.ntx + ix;
      if (this.tileCover[ti] < 0.02) continue;
      const x0 = tx * T;
      const z0 = tz * T;
      const y0 = this.tileMinY[ti];
      const y1 = this.tileMaxY[ti];
      // nearest point of the tile box to the camera
      const dx = cx < x0 ? x0 - cx : cx > x0 + T ? cx - x0 - T : 0;
      const dy = cy < y0 ? y0 - cy : cy > y1 ? cy - y1 : 0;
      const dz = cz < z0 ? z0 - cz : cz > z0 + T ? cz - z0 - T : 0;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > range) continue;
      // (blades lean out of their tile; a small margin hides most of it at the screen edges, a full blade
      // height (0.12 m) would cost ~7 % more vertices in the chase view)
      this.box.min.set(x0 - 0.05, y0, z0 - 0.05);
      this.box.max.set(x0 + T + 0.05, y1, z0 + T + 0.05);
      if (!this.frustum.intersectsBox(this.box)) continue;
      let b = 0;
      const dl = d * lodScale;
      while (dl >= B[b].maxDist) b++;
      const bk = B[b];
      const arr = bk.tiles.array as Float32Array;
      arr[bk.n * 2] = tx;
      arr[bk.n * 2 + 1] = tz;
      bk.n++;
      tiles++;
    }
    let blades = 0;
    let verts = 0;
    for (let b = 0; b < B.length; b++) {
      const bk = B[b];
      bk.geo.instanceCount = bk.n;
      bk.mesh.visible = bk.n > 0;
      if (bk.n > 0) {
        bk.tiles.clearUpdateRanges();
        bk.tiles.addUpdateRange(0, bk.n * 2);
        bk.tiles.needsUpdate = true;
      }
      this.info.bucketTiles[b] = bk.n;
      blades += bk.n * bk.blades;
      verts += bk.n * bk.blades * (bk.segments * 2 + 1);
    }
    this.info.verts = verts;
    this.info.tiles = tiles;
    this.info.blades = blades;
    this.info.cpuMs = performance.now() - t0;
  }

  dispose(): void {
    for (const off of this.offBus) off();
    this.offBus.length = 0;
    for (const b of this.buckets) b.geo.dispose();
    this.material?.dispose();
    this.uniforms?.uGrassMask.value.dispose();
    this.object.removeFromParent();
  }

  // ---- internals ---------------------------------------------------------------------------------

  private updateCarUniforms(): void {
    const u = this.uniforms!;
    const c = this.car;
    if (!c) {
      u.uCarHull.value.w = 0;
      return;
    }
    const sp = this.spec;
    // frame centred on the collision hull's footprint (its centre may be offset from the COM)
    const hp = this.hullPos.set(sp.hull.center[0], 0, sp.hull.center[2]).applyQuaternion(c.quaternion).add(c.position);
    u.uCarMat.value.compose(hp, c.quaternion, this.one);
    const hullHalfX = Math.max(sp.hull.half[0], 0.05) + 0.012;
    const hullHalfZ = Math.max(sp.hull.half[2], 0.1) + 0.012;
    const bottom = Math.min(sp.body.bottomY, sp.hull.center[1] - sp.hull.half[1]);
    u.uCarHull.value.set(hullHalfX, hullHalfZ, bottom, 1);
    const vx = c.velocity.x;
    const vz = c.velocity.z;
    u.uCarVel.value.set(vx, vz, Math.hypot(vx, vz), 0);
    for (let i = 0; i < 4; i++) {
      const ws = c.wheels[i];
      u.uWheelPos.value[i].set(ws.center.x, ws.center.y, ws.center.z, sp.wheelRadius);
      // wheel heading: chassis forward (-Z) turned by the steer angle (+ = right), projected on the ground
      const st = ws.steer;
      const f = this.tmpV.set(Math.sin(st), 0, -Math.cos(st)).applyQuaternion(c.quaternion);
      const l = Math.hypot(f.x, f.z) || 1;
      u.uWheelDir.value[i].set(f.x / l, f.z / l, sp.wheelWidth * 0.5, 0);
    }
  }

  private buildSpiral(r: number): void {
    const list: Array<[number, number, number]> = [];
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        // gap between the camera's tile and this tile (in tiles); skip what can never be within range
        const gx = Math.max(0, Math.abs(dx) - 1);
        const gz = Math.max(0, Math.abs(dz) - 1);
        if (Math.hypot(gx, gz) > r) continue;
        list.push([dx, dz, Math.hypot(dx, dz)]);
      }
    }
    list.sort((a, b) => a[2] - b[2]);
    const sp = new Int16Array(list.length * 2);
    for (let i = 0; i < list.length; i++) {
      sp[i * 2] = list[i][0];
      sp[i * 2 + 1] = list[i][1];
    }
    this.spiral = sp;
    this.spiralRange = r;
  }

  private refreshAllTiles(): void {
    const nt = this.ntx * this.ntz;
    for (let t = 0; t < nt; t++) this.refreshTile(t);
  }

  /** Round-robin refresh of tile height bounds / max grass cover (cheap, keeps up with deformation). */
  private refreshTiles(count: number): void {
    const nt = this.ntx * this.ntz;
    for (let k = 0; k < count; k++) {
      this.refreshTile(this.refreshCursor);
      this.refreshCursor = (this.refreshCursor + 1) % nt;
    }
  }

  private refreshTile(t: number): void {
    const g = this.ground;
    const ix = t % this.ntx;
    const iz = (t - ix) / this.ntx;
    const x0 = (this.tx0 + ix) * GRASS_TILE;
    const z0 = (this.tz0 + iz) * GRASS_TILE;
    const i0 = Math.max(0, Math.floor((x0 - g.minX) / g.cell));
    const i1 = Math.min(g.nx, Math.ceil((x0 + GRASS_TILE - g.minX) / g.cell));
    const j0 = Math.max(0, Math.floor((z0 - g.minZ) / g.cell));
    const j1 = Math.min(g.nz, Math.ceil((z0 + GRASS_TILE - g.minZ) / g.cell));
    let minY = Infinity;
    let maxY = -Infinity;
    let cover = 0;
    const h = g.height;
    const gr = g.grass;
    for (let j = j0; j < j1; j += 2) {
      const row = j * g.nx;
      for (let i = i0; i < i1; i += 2) {
        const k = row + i;
        const y = h[k];
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (gr[k] > cover) cover = gr[k];
      }
    }
    if (minY > maxY) {
      minY = 0;
      maxY = 0;
    }
    this.tileMinY[t] = minY - 0.03;
    this.tileMaxY[t] = maxY + 0.16;
    this.tileCover[t] = cover;
  }
}
