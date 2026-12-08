// Renders the deformable ground. STUB (owner: terrain-render agent): one displaced grid with vertex-shader
// height + simple surface colouring. The real version adds LOD, procedural PBR materials, normal detail, etc.
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import { WORLD } from '../core/config';
import type { GroundSim } from './GroundSim';
import { GROUND_GLSL, type GroundTextures } from './GroundTextures';

export class TerrainRenderer {
  readonly object: THREE.Object3D;

  constructor(scene: THREE.Scene, _ground: GroundSim, textures: GroundTextures, _quality: QualitySettings) {
    const geo = new THREE.PlaneGeometry(WORLD.width, WORLD.depth, 560, 400);
    geo.rotateX(-Math.PI / 2);
    geo.translate((WORLD.minX + WORLD.maxX) / 2, 0, (WORLD.minZ + WORLD.maxZ) / 2);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0 });
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, textures.uniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${GROUND_GLSL}\nvarying vec2 vGroundXZ;`)
        .replace(
          '#include <beginnormal_vertex>',
          `vec3 objectNormal = groundNormal(position.xz, 0.04);\n#ifdef USE_TANGENT\nvec3 objectTangent = vec3(tangent.xyz);\n#endif`,
        )
        .replace('#include <begin_vertex>', `vec3 transformed = vec3(position.x, groundHeight(position.xz), position.z);\nvGroundXZ = position.xz;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${GROUND_GLSL}\nvarying vec2 vGroundXZ;`)
        .replace(
          '#include <color_fragment>',
          `vec4 gs = groundSurface(vGroundXZ);
           vec3 dirt = mix(vec3(0.36, 0.26, 0.18), vec3(0.25, 0.18, 0.12), gs.a);
           vec3 col = mix(dirt, vec3(0.55, 0.53, 0.5), clamp(gs.g * 2.0, 0.0, 1.0));
           col = mix(col, vec3(0.22, 0.42, 0.12), gs.r);
           diffuseColor.rgb = col;`,
        );
    };
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    this.object = mesh;
    scene.add(mesh);
  }

  update(_camera: THREE.Camera): void {}
}
