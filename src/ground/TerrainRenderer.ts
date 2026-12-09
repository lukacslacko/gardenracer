// Renders the live deformable ground (and the static neighbours' ground beyond the fence).
// Owner: terrain-render.
//
// Geometry: CDLOD — one instanced (N+1)^2 grid drawn once per selected quadtree node (1 draw call), 2 cm vertices
// near the camera, continuous vertex morphing between levels (no cracks, no popping), frustum culled on the CPU,
// height displaced in the vertex shader from GroundTextures.heightTex. Outside the garden the same mesh continues
// over the static surroundings (terrainSurround.ts) out to ~80 m.
// Material: MeshPhysicalMaterial (three's lights, shadows, fog, env map) + onBeforeCompile: per-pixel normals from
// the mip-mapped detail map (gradient of the live height field) combined with procedural micro-normals;
// height-blended texture-array layers (packed dirt, loose soil, gravel, lawn, worn lawn) driven by the simulated
// surface fields; wetness / glossy mud / water films in rut floors; cavity AO; per-pixel specular intensity;
// the knob print of the last tyre over each soil cell (GroundTextures tyre-print layer, band-limited by distance).
// Shadows: receives all; casts into the sun shadow (rut self-shadowing at low sun) and, near the camera, into spot
// shadows (headlights), with a matching displaced depth material.
// Texture units used by the colour program: heightTex, surfaceTex, wearTex, detailTex, matA, matB (6; the terrain
// reads grassFlat / wetness from wearTex, so it does not sample surfaceTex2, which grass and water still use; the
// tyre prints are a second layer of the wearTex array, so they need no unit of their own).
// Gravel close to the camera gets parallax occlusion (look.parallax, off on low quality).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import type { GroundSim } from './GroundSim';
import type { GroundTextures } from './GroundTextures';
import { generateGroundMaterials, LAYER_TILE, type GroundMaterialTextures } from './terrainMaterials';
import { TerrainLod } from './terrainLod';
import {
  TERRAIN_AO_FRAGMENT, TERRAIN_FRAGMENT_MAIN, TERRAIN_FRAGMENT_PARS, TERRAIN_VERTEX_MAIN, terrainVertexPars,
} from './terrainShader';
import { TerrainDebug } from './terrainDebug';
import { SURROUND_EXTENT } from './terrainSurround';

export interface TerrainStats {
  instances: number;
  perLevel: number[];
  shadowInstances: number;
  triangles: number;
  selectMs: number;
  syncMs: number;
  detailMs: number;
  materialGenMs: number;
}

/** Tunables exposed for the integrator / lighting (uniform-backed, can change at runtime without recompiles). */
export interface TerrainLook {
  /** global albedo multiplier */
  albedoGain: number;
  /** how much wet soil darkens (0..1) */
  wetDarkening: number;
  /** cavity AO strength (1/m) */
  cavityAO: number;
  /** mowing stripe contrast */
  stripes: number;
  /** micro normal strength */
  microNormal: number;
  /** gravel parallax-occlusion strength near the camera (0 = off; off on low quality) */
  parallax: number;
}

export class TerrainRenderer {
  readonly object: THREE.Mesh;
  readonly material: THREE.MeshPhysicalMaterial;
  readonly depthMaterial: THREE.MeshDepthMaterial;
  readonly distanceMaterial: THREE.MeshDistanceMaterial;
  readonly lod: TerrainLod;
  readonly materials: GroundMaterialTextures;
  readonly groundTextures: GroundTextures;
  readonly look: TerrainLook = {
    albedoGain: 1, wetDarkening: 0.55, cavityAO: 55, stripes: 0.1, microNormal: 1, parallax: 1,
  };
  /** debug view (URL ?terrainDebug=n): 0 off, 1 LOD levels, 2 normals, 3 layer weights (soil/lawn/gravel),
   *  4 roughness, 5 specular intensity, 6 AO, 7 dig/berm/cavity, 8 wear (press/wear/piled),
   *  9 skip material layers (perf probe), 10 tyre print (knob dent / amplitude / crispness).
   *  A/B perf probe: material.defines.TERRAIN_NO_PRINTS = 1 (+ material.needsUpdate) compiles the prints out. */
  debugView = 0;

  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly nodeAttr: THREE.InstancedBufferAttribute;
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly trisPerNode: number;
  private readonly debug: TerrainDebug;
  private selectMs = 0;

  constructor(scene: THREE.Scene, ground: GroundSim, textures: GroundTextures, quality: QualitySettings) {
    this.groundTextures = textures;
    const detail = Math.max(0.3, quality.terrainDetail);
    const renderer = textures.renderer;
    if (quality.level === 'low') this.look.parallax = 0;

    // ---- LOD configuration
    // Finest (2 cm) range. Distance-only LOD at a 0.6 m eye height makes triangles at the end of each range
    // very thin vertically, so the ranges are kept tight; per-pixel normals carry the fine relief beyond.
    const r0 = 1.6 * detail;
    // crack-free CDLOD needs r0 >= 2*sqrt(2)*leaf/(1 - morphFrac); pick the node size accordingly
    const gridN = r0 >= 1.3 ? 16 : 8;
    const levels = gridN === 16 ? 9 : 10;
    this.lod = new TerrainLod({
      gridN,
      r0,
      levels,
      morphFrac: 0.3,
      extent: SURROUND_EXTENT,
      cullMargin: 1.5,
      shadowMaxLevel: quality.level === 'low' ? 3 : 5,
      spotShadowMaxLevel: quality.level === 'low' ? -1 : 2,
    });

    // ---- procedural material textures
    const texSize = quality.level === 'low' ? 512 : 1024;
    this.materials = generateGroundMaterials(renderer, texSize);

    // ---- instanced grid geometry
    const grid = TerrainLod.createGridGeometry(gridN);
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(grid.positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(grid.normals, 3));
    geo.setIndex(new THREE.BufferAttribute(grid.index, 1));
    this.nodeAttr = new THREE.InstancedBufferAttribute(this.lod.data, 4);
    this.nodeAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aNode', this.nodeAttr);
    geo.instanceCount = 0;
    // bounds are irrelevant (frustumCulled = false) but keep them sane for any tooling
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 200);
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(-120, -1, -120), new THREE.Vector3(120, 1, 120));
    this.geometry = geo;
    this.trisPerNode = gridN * gridN * 2;

    // ---- shared uniforms
    const tileInv = LAYER_TILE.slice(0, 5).map((t) => 1 / t);
    this.uniforms = {
      ...textures.uniforms,
      ...textures.detailUniforms,
      ...textures.wearUniforms,
      uTerrainCam: { value: new THREE.Vector3() },
      uTerrainMorph: { value: this.lod.morph },
      uTerrainGridN: { value: gridN },
      uMatA: { value: this.materials.albedoHeight },
      uMatB: { value: this.materials.normalRough },
      uTileInv: { value: tileInv },
      // x debug view, y micro-normal strength, z height-blend contrast, w height-blend depth
      uTerrainMisc: { value: new THREE.Vector4(0, 1, 0.9, 0.28) },
      uTerrainLook: { value: new THREE.Vector4(1, 0.55, 55, 0.1) },
      uTerrainPom: { value: this.look.parallax },
      // shadow casters are pushed 12 mm into the ground along the normal and 10 mm away from the light
      uCasterOffset: { value: new THREE.Vector2(0.012, 0.01) },
    };
    const U = this.uniforms;
    const levelsN = this.lod.levels;

    // ---- colour material
    // Physical (not Standard) only for a per-pixel specularIntensity: dusty dry soil must not get a full
    // F0/F90 sky sheen at grazing angles, wet mud and stones do. No clearcoat/sheen/transmission (cheap).
    const mat = new THREE.MeshPhysicalMaterial({ roughness: 1, metalness: 0, color: 0xffffff, ior: 1.5, specularIntensity: 1 });
    mat.name = 'terrain';
    mat.shadowSide = THREE.FrontSide;
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, U);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${terrainVertexPars(levelsN)}
varying vec2 vTerrainXZ;\nvarying vec3 vTerrainN;\nvarying float vTerrainLevel;\nvarying float vTerrainMorphK;
varying float vTerrainY;`)
        .replace(
          '#include <beginnormal_vertex>',
          `${TERRAIN_VERTEX_MAIN}
  vec3 objectNormal = tN;
  vTerrainXZ = tXZ;
  vTerrainN = tN;
  vTerrainLevel = aNode.w;
  vTerrainMorphK = tMorphK;
  vTerrainY = tH;
#ifdef USE_TANGENT
  vec3 objectTangent = vec3(1.0, 0.0, 0.0);
#endif`,
        )
        .replace('#include <begin_vertex>', 'vec3 transformed = vec3(tXZ.x, tH, tXZ.y);');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${TERRAIN_FRAGMENT_PARS}`)
        .replace('#include <map_fragment>', TERRAIN_FRAGMENT_MAIN)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = tRough;')
        .replace(
          '#include <normal_fragment_maps>',
          'normal = normalize((viewMatrix * vec4(tNormalW, 0.0)).xyz);',
        )
        .replace('#include <aomap_fragment>', TERRAIN_AO_FRAGMENT)
        .replace(
          '#include <lights_physical_fragment>',
          THREE.ShaderChunk.lights_physical_fragment.replace(
            'float specularIntensityFactor = specularIntensity;',
            'float specularIntensityFactor = tSpec;',
          ),
        );
    };
    mat.customProgramCacheKey = () => `terrain-color-${levelsN}`;
    this.material = mat;

    // ---- shadow caster materials (same displacement; pushed slightly away from the light to avoid acne)
    const casterVertex = (shader: THREE.WebGLProgramParametersWithUniforms): void => {
      Object.assign(shader.uniforms, U);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${terrainVertexPars(levelsN)}\nuniform vec2 uCasterOffset;`)
        .replace(
          '#include <begin_vertex>',
          `${TERRAIN_VERTEX_MAIN}
  vec3 transformed = vec3(tXZ.x, tH, tXZ.y) - tN * uCasterOffset.x;`,
        )
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
  mvPosition.z -= uCasterOffset.y;
  gl_Position = projectionMatrix * mvPosition;`,
        );
    };
    this.depthMaterial = new THREE.MeshDepthMaterial();
    this.depthMaterial.onBeforeCompile = casterVertex;
    this.depthMaterial.customProgramCacheKey = () => `terrain-depth-${levelsN}`;
    this.distanceMaterial = new THREE.MeshDistanceMaterial();
    this.distanceMaterial.onBeforeCompile = casterVertex;
    this.distanceMaterial.customProgramCacheKey = () => `terrain-distance-${levelsN}`;

    // ---- mesh
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'terrain';
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    mesh.customDepthMaterial = this.depthMaterial;
    mesh.customDistanceMaterial = this.distanceMaterial;
    mesh.matrixAutoUpdate = false;
    // drawn after the other opaques: occluders (fence, trees, car, grass) reject terrain fragments by early-z on
    // GPUs without hidden-surface removal; irrelevant on tile-based GPUs
    mesh.renderOrder = 1;
    const lod = this.lod;
    mesh.onBeforeShadow = (_r, _o, _c, shadowCamera) => {
      const isSpot = (shadowCamera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
      geo.instanceCount = isSpot ? lod.spotShadowCount : lod.shadowCount;
    };
    mesh.onAfterShadow = () => {
      geo.instanceCount = lod.count;
    };
    // A pass rendering with scene.overrideMaterial (e.g. a normal/depth pre-pass for SSAO) cannot displace the
    // terrain: it would draw undisplaced grids stacked at the origin. Skip the terrain there instead.
    mesh.onBeforeRender = (_r, _s, _c, _g, material) => {
      if (material !== mat) geo.instanceCount = 0;
    };
    mesh.onAfterRender = () => {
      geo.instanceCount = lod.count;
    };
    this.object = mesh;
    scene.add(mesh);

    this.applyDebugParams();
    this.debug = new TerrainDebug(scene, renderer, this, ground);
  }

  /** URL debug hooks (?terrainDebug=1..4) — harmless when absent. */
  private applyDebugParams(): void {
    try {
      const q = new URLSearchParams(location.search);
      const d = q.get('terrainDebug');
      if (d) this.debugView = parseInt(d, 10) || 0;
    } catch {
      /* no location (tests) */
    }
  }

  update(camera: THREE.Camera): void {
    if (this.debug.active) this.debug.update(camera);
    const t0 = performance.now();
    const n = this.lod.select(camera);
    this.nodeAttr.clearUpdateRanges();
    this.nodeAttr.addUpdateRange(0, n * 4);
    this.nodeAttr.needsUpdate = true;
    this.geometry.instanceCount = n;
    const cam = this.uniforms.uTerrainCam.value as THREE.Vector3;
    cam.set(camera.matrixWorld.elements[12], camera.matrixWorld.elements[13], camera.matrixWorld.elements[14]);
    const misc = this.uniforms.uTerrainMisc.value as THREE.Vector4;
    misc.x = this.debugView;
    misc.y = this.look.microNormal;
    const lk = this.uniforms.uTerrainLook.value as THREE.Vector4;
    lk.set(this.look.albedoGain, this.look.wetDarkening, this.look.cavityAO, this.look.stripes);
    this.uniforms.uTerrainPom.value = this.look.parallax;
    this.selectMs = performance.now() - t0;
  }

  stats(): TerrainStats {
    return {
      instances: this.lod.count,
      perLevel: Array.from(this.lod.perLevel),
      shadowInstances: this.lod.shadowCount,
      triangles: this.lod.count * this.trisPerNode,
      selectMs: Math.round(this.selectMs * 1000) / 1000,
      syncMs: Math.round(this.groundTextures.lastSyncMs * 1000) / 1000,
      detailMs: Math.round(this.groundTextures.detail.lastMs * 1000) / 1000,
      materialGenMs: Math.round(this.materials.ms),
    };
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.depthMaterial.dispose();
    this.distanceMaterial.dispose();
    this.materials.target.dispose();
  }
}
