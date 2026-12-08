// Static garden scenery: fence, trees, bushes, lamp posts (+ their lights), shed, rocks, puddle water,
// surroundings. STUB (owner: garden agent).
import * as THREE from 'three';
import type { QualitySettings } from '../core/config';
import type { VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { FENCE, OBSTACLES } from './layout';

export class Garden {
  readonly root = new THREE.Group();
  /** lamp lights (always present; intensity animates with night) */
  readonly lampLights: THREE.Light[] = [];

  constructor(scene: THREE.Scene, ground: GroundSim, _quality: QualitySettings, _renderer: THREE.WebGLRenderer) {
    scene.add(this.root);
    const wood = new THREE.MeshStandardMaterial({ color: 0x8a6a48, roughness: 0.85 });
    for (const f of FENCE) {
      const len = Math.hypot(f.bx - f.ax, f.bz - f.az);
      const m = new THREE.Mesh(new THREE.BoxGeometry(len, f.height, f.thickness), wood);
      m.position.set((f.ax + f.bx) / 2, f.height / 2, (f.az + f.bz) / 2);
      m.rotation.y = -Math.atan2(f.bz - f.az, f.bx - f.ax);
      m.castShadow = m.receiveShadow = true;
      this.root.add(m);
    }
    const mats: Record<string, THREE.Material> = {
      tree: new THREE.MeshStandardMaterial({ color: 0x5a4030, roughness: 0.9 }),
      bush: new THREE.MeshStandardMaterial({ color: 0x2f5a22, roughness: 0.9 }),
      lamp: new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.5, metalness: 0.6 }),
      rock: new THREE.MeshStandardMaterial({ color: 0x777770, roughness: 0.8 }),
      shed: new THREE.MeshStandardMaterial({ color: 0x6b4f37, roughness: 0.8 }),
    };
    for (const o of OBSTACLES) {
      const y = ground.heightAt(o.x, o.z);
      let m: THREE.Mesh;
      if (o.shape === 'box') {
        m = new THREE.Mesh(new THREE.BoxGeometry((o.halfX ?? 1) * 2, o.height, (o.halfZ ?? 1) * 2), mats[o.kind]);
        m.rotation.y = o.rotY ?? 0;
      } else if (o.kind === 'bush') {
        m = new THREE.Mesh(new THREE.SphereGeometry(o.radius, 16, 12), mats.bush);
        m.scale.y = o.height / (2 * o.radius);
      } else {
        m = new THREE.Mesh(new THREE.CylinderGeometry(o.radius, o.radius, o.height, 12), mats[o.kind]);
      }
      m.position.set(o.x, y + o.height / 2, o.z);
      m.castShadow = m.receiveShadow = true;
      this.root.add(m);
      if (o.kind === 'tree') {
        const c = new THREE.Mesh(new THREE.SphereGeometry(o.canopyRadius ?? 1.5, 16, 12), mats.bush);
        c.position.set(o.x, y + o.height * 0.75, o.z);
        c.castShadow = true;
        this.root.add(c);
      }
    }
  }

  update(_dt: number, _time: number, _night: number, _camera: THREE.Camera, _car: VehicleState): void {}
}
