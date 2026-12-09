// Static garden scenery: fence, trees, bushes, lamp posts (+ their lights), shed, rocks, planting, puddle water,
// surroundings. Everything is procedural (generated geometry + GPU/canvas textures) and merged into few draw calls.
// Owner: garden agent.
import * as THREE from 'three';
import { WORLD, type QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { clamp } from '../core/math';
import type { VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import type { GroundUniforms } from '../ground/GroundTextures';
import { buildBush } from './Bushes';
import { buildFence } from './Fence';
import { GardenTextures } from './gardenTextures';
import { makeDepthMaterial, makeGardenUniforms, NSHAKE, patchMaterial, srgb, type GardenUniforms, type HeightSource } from './gardenShared';
import { GeoBuilder } from './geoBuilder';
import { LAMP_CASTER_H, LAMP_CASTER_R, LAMP_SHADOW_LAYER, Lamps } from './Lamps';
import { OBSTACLES, PUDDLES, type Obstacle } from './layout';
import { BED_STEPS, buildRock, buildSteppingStone, ROCK_TRIPLANAR } from './Rocks';
import { buildShed, shedInteriorTexture } from './Shed';
import { TreeGenerator, type Species } from './Trees';
import { PuddleWater } from './Water';
import { Planting } from './Planting';
import { buildProps } from './Props';
import { buildSurroundings, silhouetteRing, windowAtlas } from './Surroundings';

interface ShakeState {
  amp: number;
  dirX: number;
  dirZ: number;
  t0: number;
}

export class Garden {
  readonly root = new THREE.Group();
  /** lamp lights (always present; intensity animates with night) */
  readonly lampLights: THREE.Light[] = [];
  /** shared shader uniforms (wind, car push, shake, night) */
  readonly uniforms: GardenUniforms;
  readonly textures: GardenTextures;
  /** generation stats */
  readonly info: Record<string, number> = {};

  private readonly lamps: Lamps;
  private readonly water: PuddleWater[] = [];
  private readonly shake: ShakeState[] = [];
  private readonly shakeIndex = new Map<string, number>();
  private readonly bushes: Obstacle[] = [];
  private readonly shedGlass: THREE.MeshPhysicalMaterial;
  private readonly planting: Planting;
  private readonly winMat: THREE.MeshStandardMaterial;
  private readonly tvMat: THREE.MeshStandardMaterial;
  private readonly silhouette: THREE.Mesh;
  private time = 0;
  private groundU: GroundUniforms | null = null;
  private readonly hazeU = { uHaze: { value: new THREE.Color(0.3, 0.4, 0.55) }, uHazeAmt: { value: 0.5 } };
  private hemi: THREE.HemisphereLight | null = null;
  private moon: THREE.DirectionalLight | null = null;
  private lightsSearched = false;
  private readonly fwd = new THREE.Vector3();
  private readonly glassDay = srgb(0xd6d2ca);
  private readonly glassNight = srgb(0xffc890);

  constructor(private readonly scene: THREE.Scene, private readonly ground: GroundSim, private readonly quality: QualitySettings, renderer: THREE.WebGLRenderer) {
    const t0 = performance.now();
    this.root.name = 'garden';
    scene.add(this.root);
    const U = (this.uniforms = makeGardenUniforms());
    for (let i = 0; i < NSHAKE; i++) this.shake.push({ amp: 0, dirX: 1, dirZ: 0, t0: -100 });
    const T = (this.textures = new GardenTextures(renderer));
    const tTex = performance.now();
    const hs: HeightSource = {
      heightAt: (x, z) => (x >= WORLD.minX && x <= WORLD.maxX && z >= WORLD.minZ && z <= WORLD.maxZ ? ground.heightAt(x, z) : 0),
    };

    // Lamp shadow maps only see LAMP_SHADOW_LAYER: each merged mesh gets a small proxy holding just its triangles near
    // a lamp and below the lantern (nothing above the light can shadow its pool), drawn in the lamp shadow passes only.
    const lampSpots = OBSTACLES.filter((o) => o.kind === 'lamp').map((o) => [o.x, o.z, hs.heightAt(o.x, o.z)] as const);
    const nearLamp = (x: number, y: number, z: number): boolean => {
      for (const [lx, lz, ly] of lampSpots) {
        const dx = x - lx, dz = z - lz;
        if (dx * dx + dz * dz < LAMP_CASTER_R * LAMP_CASTER_R && y < ly + LAMP_CASTER_H) return true;
      }
      return false;
    };

    // ---- materials ------------------------------------------------------------------------------------------
    const fenceMat = new THREE.MeshStandardMaterial({
      map: T.wood.map, normalMap: T.wood.normalMap, roughnessMap: T.wood.ormMap ?? null, vertexColors: true, roughness: 1,
      normalScale: new THREE.Vector2(0.85, 0.85),
    });
    patchMaterial(fenceMat, U, {
      key: 'fence',
      vertexPars: 'varying float vWY;',
      vertexMain: 'vWY = (modelMatrix * vec4(transformed, 1.0)).y;',
      fragmentPars: 'varying float vWY;',
      fragmentColor: 'diffuseColor.rgb *= mix(vec3(0.42, 0.47, 0.32), vec3(1.0), smoothstep(0.0, 0.5, vWY)); diffuseColor.rgb *= 1.0 + 0.1 * smoothstep(1.1, 1.6, vWY);',
    });
    const barkMat = new THREE.MeshStandardMaterial({ map: T.bark.map, normalMap: T.bark.normalMap, vertexColors: true, roughness: 0.95, normalScale: new THREE.Vector2(1.4, 1.4) });
    patchMaterial(barkMat, U, { sway: true, key: 'bark' });
    const birchMat = new THREE.MeshStandardMaterial({ map: T.birch.map, normalMap: T.birch.normalMap, roughnessMap: T.birch.ormMap ?? null, vertexColors: true, roughness: 1 });
    patchMaterial(birchMat, U, { sway: true, key: 'birch' });
    const swayDepth = makeDepthMaterial(U, { sway: true });
    const atlas = T.leaves;
    const leafMat = new THREE.MeshStandardMaterial({
      map: atlas.texture, alphaTest: 0.42, side: THREE.DoubleSide, vertexColors: true, roughness: 0.62, metalness: 0,
    });
    patchMaterial(leafMat, U, { sway: true, push: true, foliage: true, wrap: 0.6, translucency: 0.45, mipAlpha: [atlas.size, atlas.height] });
    const leafDepth = makeDepthMaterial(U, { sway: true, push: true, mipAlpha: [atlas.size, atlas.height] });
    const coreMat = new THREE.MeshStandardMaterial({
      map: T.hedge.map, normalMap: T.hedge.normalMap, roughnessMap: T.hedge.ormMap ?? null, vertexColors: true, roughness: 1,
    });
    patchMaterial(coreMat, U, { sway: true, push: true, key: 'core' });
    const coreDepth = makeDepthMaterial(U, { sway: true, push: true });
    const ironMat = new THREE.MeshStandardMaterial({ color: srgb(0x161616), roughness: 0.55, metalness: 0.65 });
    const rockMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 });
    patchMaterial(rockMat, U, {
      key: 'rock',
      vertexPars: ROCK_TRIPLANAR.vertexPars,
      vertexMain: ROCK_TRIPLANAR.vertexMain,
      fragmentPars: ROCK_TRIPLANAR.fragmentPars,
      uniforms: { uRockMap: { value: T.rock.map }, uRockNormal: { value: T.rock.normalMap }, uRockOrm: { value: T.rock.ormMap } },
      fragmentColor: 'vec3 rTW = triW(normalize(vRockN)); vec3 rTP = vRockW / 0.55; diffuseColor.rgb *= tri(uRockMap, rTP, rTW).rgb * 1.35;',
      fragReplace: [
        ['#include <roughnessmap_fragment>', 'float roughnessFactor = roughness * tri(uRockOrm, rTP, rTW).g;'],
        ['#include <normal_fragment_maps>', `{
          vec3 wn = normalize(vRockN);
          vec3 tx = texture2D(uRockNormal, rTP.zy).xyz * 2.0 - 1.0;
          vec3 ty = texture2D(uRockNormal, rTP.xz).xyz * 2.0 - 1.0;
          vec3 tz = texture2D(uRockNormal, rTP.xy).xyz * 2.0 - 1.0;
          tx = vec3(tx.xy + wn.zy, wn.x);
          ty = vec3(ty.xy + wn.xz, wn.y);
          tz = vec3(tz.xy + wn.xy, wn.z);
          vec3 pn = normalize(tx.zyx * rTW.x + ty.xzy * rTW.y + tz.xyz * rTW.z);
          normal = normalize(mat3(viewMatrix) * pn);
        }`],
      ],
    });
    const shiplapMat = new THREE.MeshStandardMaterial({ map: T.shiplap.map, normalMap: T.shiplap.normalMap, roughnessMap: T.shiplap.ormMap ?? null, vertexColors: true, roughness: 1 });
    const shingleMat = new THREE.MeshStandardMaterial({ map: T.shingle.map, normalMap: T.shingle.normalMap, roughnessMap: T.shingle.ormMap ?? null, vertexColors: true, roughness: 1, normalScale: new THREE.Vector2(1.5, 1.5) });
    const trimMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, roughnessMap: T.grunge.ormMap ?? null });
    const plasticMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45 });
    this.shedGlass = new THREE.MeshPhysicalMaterial({
      color: srgb(0x101214), roughness: 0.04, metalness: 0, ior: 1.5, emissive: srgb(0xffc890), emissiveMap: shedInteriorTexture(), emissiveIntensity: 0.008, envMapIntensity: 1,
    });

    // ---- builders ---------------------------------------------------------------------------------------------
    const fenceB = new GeoBuilder();
    const ironB = new GeoBuilder();
    const foliageB = new GeoBuilder();
    const roughB = new GeoBuilder();
    const birchB = new GeoBuilder();
    const fruitB = new GeoBuilder();
    const coreB = new GeoBuilder();
    const rockB = new GeoBuilder();
    const wallsB = new GeoBuilder();
    const roofB = new GeoBuilder();
    const trimB = new GeoBuilder();
    const plasticB = new GeoBuilder();
    const glassB = new GeoBuilder();
    const paintB = new GeoBuilder();
    const metalB = new GeoBuilder();
    const brickB = new GeoBuilder();
    const tilesB = new GeoBuilder();
    const winB = new GeoBuilder();
    const tvB = new GeoBuilder();
    const hedgeB = new GeoBuilder();

    buildFence({ wood: fenceB, iron: ironB, ivy: foliageB }, hs, atlas);

    // trees
    const tg = new TreeGenerator({ rough: roughB, birch: birchB, leaves: foliageB, fruit: fruitB }, atlas);
    let shakeN = 0;
    for (const o of OBSTACLES) {
      if (o.kind !== 'tree') continue;
      const idx = shakeN++;
      this.shakeIndex.set(o.id, idx);
      const kind: Species = (['oak', 'birch', 'apple', 'spruce', 'maple'] as Species[])[o.variant - 1] ?? 'oak';
      tg.build({ kind, x: o.x, z: o.z, y: hs.heightAt(o.x, o.z), height: o.height, canopy: o.canopyRadius ?? 2, radius: o.radius, seed: o.variant * 13 + 1, shake: idx });
    }
    this.info.treeCards = tg.cards;
    // bushes
    shakeN = 5;
    for (const o of OBSTACLES) {
      if (o.kind !== 'bush') continue;
      const idx = shakeN++;
      this.shakeIndex.set(o.id, idx);
      this.bushes.push(o);
      buildBush(o, { core: coreB, cards: foliageB }, hs, atlas, idx);
    }
    // rocks
    for (const o of OBSTACLES) if (o.kind === 'rock') buildRock(o, rockB, hs);
    // stepping stones into the flower bed (to the 'Flower beds' spectator spot)
    BED_STEPS.forEach(([x, z, rad], i) => buildSteppingStone(rockB, hs, x, z, rad, 40 + i));
    // shed
    const shedO = OBSTACLES.find((o) => o.kind === 'shed');
    if (shedO) buildShed(shedO, { walls: wallsB, roof: roofB, trim: trimB, iron: ironB, plastic: plasticB, glass: glassB }, hs);
    // props tucked against fence / shed
    buildProps({ wood: fenceB, iron: ironB, paint: paintB, metal: metalB, cards: foliageB }, hs, atlas);
    // surroundings beyond the fence
    buildSurroundings({ brick: brickB, roof: tilesB, trim: trimB, windows: winB, tv: tvB, paint: paintB, hedge: hedgeB, cards: foliageB, shedWood: fenceB, shedRoof: roofB }, atlas, tg);
    // planting (instanced plants + cards into the foliage mesh)
    const plantMat = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.6 });
    patchMaterial(plantMat, U, { sway: true, push: true, instancePhase: true, foliage: true, wrap: 0.5, translucency: 0.4, ambientBoost: 1.4, key: 'plants' });
    const plantDepth = makeDepthMaterial(U, { sway: true, push: true, instancePhase: true });
    this.planting = new Planting(plantMat, plantDepth, hs, foliageB, fruitB, atlas, (x, z) => nearLamp(x, -1e3, z), LAMP_SHADOW_LAYER);
    this.root.add(this.planting.root);
    this.info.plants = this.planting.count;

    // ---- meshes -----------------------------------------------------------------------------------------------
    const add = (b: GeoBuilder, mat: THREE.Material, name: string, cast = true, receive = true, depth?: THREE.Material, sway = false) => {
      if (b.vertexCount === 0) return null;
      const m = new THREE.Mesh(b.build(sway), mat);
      m.name = name;
      m.castShadow = cast;
      m.receiveShadow = receive;
      if (depth) m.customDepthMaterial = depth;
      this.root.add(m);
      this.info[name + 'Tris'] = (m.geometry.index ? m.geometry.index.count : 0) / 3;
      if (cast) {
        const sub = b.subset(nearLamp);
        if (sub.vertexCount > 0) {
          const pm = new THREE.Mesh(sub.build(sway), mat);
          pm.name = name + '-lampCaster';
          pm.castShadow = true;
          pm.receiveShadow = false;
          pm.layers.set(LAMP_SHADOW_LAYER);
          if (depth) pm.customDepthMaterial = depth;
          if (sway && pm.geometry.boundingSphere) pm.geometry.boundingSphere.radius += 0.5;
          this.root.add(pm);
          this.info[name + 'LampCasterTris'] = (pm.geometry.index ? pm.geometry.index.count : 0) / 3;
        }
      }
      return m;
    };
    add(fenceB, fenceMat, 'fence');
    add(ironB, ironMat, 'iron');
    add(roughB, barkMat, 'bark', true, true, swayDepth, true);
    add(birchB, birchMat, 'birchBark', true, true, swayDepth, true);
    add(foliageB, leafMat, 'foliage', true, true, leafDepth, true);
    add(coreB, coreMat, 'bushCore', true, true, coreDepth, true);
    const fruitMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.35 });
    patchMaterial(fruitMat, U, { sway: true, key: 'fruit' });
    add(fruitB, fruitMat, 'fruit', true, true, swayDepth, true);
    add(rockB, rockMat, 'rocks');
    add(wallsB, shiplapMat, 'shedWalls');
    add(roofB, shingleMat, 'shedRoof');
    add(trimB, trimMat, 'shedTrim');
    add(plasticB, plasticMat, 'shedPlastic');
    add(glassB, this.shedGlass, 'shedGlass', false, true);
    const paintMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, side: THREE.DoubleSide });
    add(paintB, paintMat, 'paint');
    const metalMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.38, metalness: 0.85, roughnessMap: T.grunge.ormMap ?? null });
    add(metalB, metalMat, 'metal');
    const brickMat = new THREE.MeshStandardMaterial({ map: T.brick.map, normalMap: T.brick.normalMap, roughnessMap: T.brick.ormMap ?? null, vertexColors: true, roughness: 1 });
    add(brickB, brickMat, 'brick', true, true);
    const tilesMat = new THREE.MeshStandardMaterial({ map: T.tiles.map, normalMap: T.tiles.normalMap, roughnessMap: T.tiles.ormMap ?? null, vertexColors: true, roughness: 1 });
    add(tilesB, tilesMat, 'tiles', true, true);
    this.winMat = new THREE.MeshStandardMaterial({ color: srgb(0x15181b), roughness: 0.08, metalness: 0.1, emissive: srgb(0xffffff), emissiveMap: windowAtlas(), emissiveIntensity: 0.03 });
    add(winB, this.winMat, 'houseWindows', false, true);
    this.tvMat = this.winMat.clone();
    add(tvB, this.tvMat, 'tvWindow', false, true);
    add(hedgeB, coreMat, 'hedges', true, true, coreDepth, true);
    this.silhouette = silhouetteRing();
    {
      // aerial perspective: the distant ring fades towards the sky colour (the lighting module's fog adds to this)
      const sm = this.silhouette.material as THREE.MeshStandardMaterial;
      const hazeU = this.hazeU;
      sm.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, hazeU);
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nuniform vec3 uHaze;\nuniform float uHazeAmt;')
          .replace('#include <fog_fragment>', 'gl_FragColor.rgb = mix(gl_FragColor.rgb, uHaze, uHazeAmt);\n#include <fog_fragment>');
      };
      sm.customProgramCacheKey = () => 'garden-silhouette';
    }
    this.root.add(this.silhouette);

    // lamps
    this.lamps = new Lamps(OBSTACLES, hs, quality, T);
    this.root.add(this.lamps.root);
    this.lampLights.push(...this.lamps.lights);

    // puddle water
    for (const pd of PUDDLES) {
      const w = new PuddleWater(pd, ground, renderer, scene, quality);
      this.water.push(w);
      this.root.add(w.mesh);
    }

    // events
    bus.on('bushContact', (e) => {
      const i = this.shakeIndex.get(e.id);
      if (i !== undefined) this.addShake(i, clamp(e.intensity, 0, 1) * 0.05, e.vx, e.vz);
    });
    bus.on('groundReset', () => {
      for (const w of this.water) w.invalidate();
    });
    bus.on('impact', (e) => {
      if (!e.targetId) return;
      if (e.target === 'lamp') {
        this.lamps.hit(e.targetId, e.nx, e.nz, e.impulse);
        return;
      }
      const i = this.shakeIndex.get(e.targetId);
      if (i === undefined) return;
      const k = e.target === 'tree' ? 0.012 : 0.04;
      this.addShake(i, clamp(e.impulse * k, 0, e.target === 'tree' ? 0.06 : 0.12), -e.nx, -e.nz);
    });

    this.info.initMs = Math.round(performance.now() - t0);
    this.info.texMs = Math.round(tTex - t0);
    void this.quality;
  }

  /** Debug/screenshots only: a plain ground plane outside the fence (the terrain module provides the real one). */
  addTestGround(): void {
    if (this.root.getObjectByName('testGround')) return;
    const shape = new THREE.Shape();
    shape.moveTo(-150, -150);
    shape.lineTo(150, -150);
    shape.lineTo(150, 150);
    shape.lineTo(-150, 150);
    const hole = new THREE.Path();
    hole.moveTo(WORLD.minX, WORLD.minZ);
    hole.lineTo(WORLD.minX, WORLD.maxZ);
    hole.lineTo(WORLD.maxX, WORLD.maxZ);
    hole.lineTo(WORLD.maxX, WORLD.minZ);
    shape.holes.push(hole);
    const g = new THREE.ShapeGeometry(shape);
    g.rotateX(Math.PI / 2);
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: srgb(0x5d7a3a), roughness: 1, side: THREE.DoubleSide }));
    m.name = 'testGround';
    m.position.y = -0.01;
    m.receiveShadow = true;
    this.root.add(m);
  }

  /**
   * Current water surface height of a puddle (m). Starts at layout's `puddle.level`; the visual water conserves its
   * volume, so it drops when ruts drain the basin and rises when dirt is dumped into it.
   */
  puddleLevel(id: string): number {
    for (const w of this.water) if (w.id === id) return w.level;
    return -Infinity;
  }

  /**
   * Depth (m) of the water drawn at (x, z): follows the volume-conserving puddle level and its connectivity (a dug
   * rut fills, separate low spots stay dry). Ground-sim / physics can use this so the car feels the water it sees.
   */
  waterDepthAt(x: number, z: number): number {
    let d = 0;
    for (const w of this.water) d = Math.max(d, w.depthAt(x, z));
    return d;
  }

  /** Optional: live ground textures (puddle shoreline follows dug ruts). Call once after construction. */
  setGroundUniforms(u: GroundUniforms): void {
    this.groundU = u;
    for (const w of this.water) w.setGroundUniforms(u);
    this.lamps.setGroundUniforms(u);
  }

  /** the lighting module's sky light and sun/moon (found once; they are never removed) */
  private findLights(): void {
    if (this.lightsSearched) return;
    this.lightsSearched = true;
    const spots: THREE.SpotLight[] = [];
    this.scene.traverse((o) => {
      if ((o as THREE.HemisphereLight).isHemisphereLight) this.hemi = o as THREE.HemisphereLight;
      if ((o as THREE.DirectionalLight).isDirectionalLight && !this.moon) this.moon = o as THREE.DirectionalLight;
      if ((o as THREE.SpotLight).isSpotLight) spots.push(o as THREE.SpotLight);
    });
    // the player's car throws shadows in the lamp pools: put its casters on the lamp shadow layer too (an extra layer
    // bit changes nothing for the main camera, which keeps rendering layer 0)
    this.scene.getObjectByName('car')?.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && o.castShadow) o.layers.enable(LAMP_SHADOW_LAYER);
    });
    // the car's headlights (the pool decals take the light already on the ground into account)
    this.lamps.setOtherLights(spots);
  }

  /** haze colour for the distant silhouettes: plain-colour sky if there is one, else fog, else the sky light */
  private updateHaze(): void {
    const sc = this.scene;
    const hz = this.hazeU.uHaze.value;
    const bg = sc.background as THREE.Color | null;
    if (bg && (bg as THREE.Color).isColor) {
      hz.copy(bg);
      this.hazeU.uHazeAmt.value = 0.58;
      return;
    }
    if (sc.fog) {
      hz.copy(sc.fog.color);
      this.hazeU.uHazeAmt.value = 0.25;
      return;
    }
    this.findLights();
    if (this.hemi) hz.copy(this.hemi.color).multiplyScalar(this.hemi.intensity * 0.5);
    this.hazeU.uHazeAmt.value = 0.45;
  }

  private addShake(i: number, amount: number, dx: number, dz: number): void {
    const s = this.shake[i];
    if (s.amp < 0.004) s.t0 = this.time;
    s.amp = Math.min(0.14, s.amp + amount);
    const l = Math.hypot(dx, dz);
    if (l > 1e-4) {
      s.dirX = dx / l;
      s.dirZ = dz / l;
    }
  }

  update(dt: number, time: number, night: number, camera: THREE.Camera, car: VehicleState): void {
    this.time = time;
    const U = this.uniforms;
    U.uTime.value = time;
    U.uNight.value = night;
    // slowly varying wind
    const str = 0.55 + 0.22 * Math.sin(time * 0.047 + 1) + 0.12 * Math.sin(time * 0.13);
    const wa = 0.6 + 0.25 * Math.sin(time * 0.021);
    U.uWind.value.set(Math.cos(wa), Math.sin(wa), str, 0.6 + 0.3 * Math.sin(time * 0.09));
    // car push
    const p = car.position;
    const v = car.velocity;
    const sp = Math.hypot(v.x, v.z);
    U.uCar.value.set(p.x, p.y - 0.06, p.z, 0.27);
    U.uCarVel.value.set(v.x, v.z, sp, 0);
    // bushes rustle while the car pushes through them (works even without physics events)
    for (const b of this.bushes) {
      const d = Math.hypot(p.x - b.x, p.z - b.z);
      const R = (b.canopyRadius ?? b.radius) + 0.25;
      if (d < R && sp > 0.2) {
        const i = this.shakeIndex.get(b.id)!;
        this.addShake(i, Math.min(sp, 6) * dt * 0.03 * (1 - d / R + 0.3), v.x, v.z);
      }
    }
    // shake decay -> uniforms
    const decay = Math.exp(-dt * 2.2);
    for (let i = 0; i < NSHAKE; i++) {
      const s = this.shake[i];
      s.amp *= decay;
      if (s.amp < 0.0005) s.amp = 0;
      U.uShake.value[i].set(s.amp, s.dirX, s.dirZ, s.t0);
    }
    this.findLights();
    const fwd = this.fwd.set(0, 0, -1).applyQuaternion(car.quaternion);
    this.lamps.update(dt, night, p.x, p.z, fwd.x, fwd.z, camera, this.hemi, this.moon);
    // the shed interior: a dim, neutral room by day (glass reflections dominate), a warm lit room at night
    const lit = clamp((night - 0.3) / 0.4, 0, 1);
    this.shedGlass.emissiveIntensity = 0.008 + 1.8 * lit;
    this.shedGlass.emissive.copy(this.glassDay).lerp(this.glassNight, Math.min(1, lit * 3));
    for (const w of this.water) w.update(dt, time, camera, car, U.uWind.value, night);
    this.planting.update(car, dt);
    // neighbours' windows light up at dusk, the TV flickers
    const win = clamp((night - 0.25) / 0.45, 0, 1);
    this.winMat.emissiveIntensity = 0.03 + 2.2 * win;
    const fl = 0.55 + 0.25 * Math.sin(time * 7.3) * Math.sin(time * 2.1 + 1) + 0.2 * Math.sin(time * 17.0) * Math.sin(time * 0.7);
    this.tvMat.emissiveIntensity = 0.03 + 2.0 * win * fl;
    this.tvMat.emissive.setRGB(0.6 + 0.3 * Math.sin(time * 1.3), 0.75, 1.0);
    (this.silhouette.material as THREE.MeshStandardMaterial).emissiveIntensity = 1.6 * win;
    this.updateHaze();
    void this.groundU;
  }
}
