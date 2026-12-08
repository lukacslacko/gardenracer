// DEBUG ONLY — never imported by the game. Loaded from the shot harness to judge lighting against stand-ins for the
// real modules' content (clearcoat car paint, chrome, 18 % grey / white reference spheres, lamp bulbs + spot lights,
// headlights):
//   node scripts/shot.mjs --eval "import('/src/render/LightingTestRig.ts').then(m => m.install(window.__game))" ...
// Owner: lighting-post.
import * as THREE from 'three';
import { OBSTACLES } from '../world/layout';

interface GameLike {
  pipeline: { scene: THREE.Scene };
  ground: { heightAt(x: number, z: number): number };
  car: { root: THREE.Object3D };
  lighting: { night: number };
  garden: { update: (...a: never[]) => void };
}

export function install(game: GameLike, opts: { spheres?: boolean; lamps?: boolean; headlights?: boolean } = {}): string {
  const scene = game.pipeline.scene;
  const ground = game.ground;
  const lamps: { spot: THREE.SpotLight; bulb: THREE.MeshStandardMaterial }[] = [];
  if (opts.lamps !== false) {
    const postMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.35, metalness: 0.8 });
    for (const o of OBSTACLES) {
      if (o.kind !== 'lamp') continue;
      const y0 = ground.heightAt(o.x, o.z);
      const top = y0 + o.height;
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, o.height, 12), postMat);
      post.position.set(o.x, y0 + o.height / 2, o.z);
      post.castShadow = post.receiveShadow = true;
      scene.add(post);
      const bulbMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffd7a0, emissiveIntensity: 0, roughness: 0.3 });
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.06, 20, 12), bulbMat);
      bulb.position.set(o.x, top + 0.02, o.z);
      scene.add(bulb);
      const cap = new THREE.Mesh(new THREE.ConeGeometry(0.14, 0.08, 20, 1, true), postMat);
      cap.position.set(o.x, top + 0.1, o.z);
      cap.castShadow = true;
      scene.add(cap);
      const spot = new THREE.SpotLight(0xffc68a, 0, 0, 1.15, 0.75, 2);
      spot.position.set(o.x, top - 0.02, o.z);
      spot.target.position.set(o.x, y0, o.z);
      scene.add(spot, spot.target);
      lamps.push({ spot, bulb: bulbMat });
    }
  }
  let heads: THREE.SpotLight[] = [];
  if (opts.headlights !== false) {
    const car = game.car.root;
    const lensMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xeef4ff, emissiveIntensity: 0 });
    for (const sx of [-0.07, 0.07]) {
      const s = new THREE.SpotLight(0xf0f4ff, 0, 0, 0.42, 0.5, 2);
      s.position.set(sx, 0.04, -0.26);
      s.target.position.set(sx * 1.5, -0.1, -3);
      car.add(s, s.target);
      const lens = new THREE.Mesh(new THREE.SphereGeometry(0.014, 12, 8), lensMat);
      lens.position.set(sx, 0.04, -0.262);
      car.add(lens);
      heads.push(s);
    }
    heads[0].castShadow = true;
    heads[0].shadow.mapSize.set(1024, 1024);
    heads[0].shadow.camera.near = 0.05;
    heads[0].shadow.bias = -0.0005;
    const upd = () => {
      const n = game.lighting.night;
      for (const h of heads) h.intensity = 6 * n;
      lensMat.emissiveIntensity = 5 * n;
    };
    heads.forEach((h) => (h.userData.upd = upd));
  }
  if (opts.spheres !== false) {
    const p = { x: -4.4, z: -3.6 };
    const mk = (m: THREE.Material, dx: number, dz: number, r = 0.12) => {
      const s = new THREE.Mesh(new THREE.SphereGeometry(r, 48, 32), m);
      s.position.set(p.x + dx, ground.heightAt(p.x + dx, p.z + dz) + r, p.z + dz);
      s.castShadow = s.receiveShadow = true;
      scene.add(s);
    };
    mk(new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(0.18, 0.18, 0.18), roughness: 0.9 }), 0, 0);
    mk(new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(0.8, 0.8, 0.8), roughness: 0.9 }), 0.35, 0);
    mk(new THREE.MeshPhysicalMaterial({ color: 0xc81c10, roughness: 0.4, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.04 }), 0.7, 0);
    mk(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.04, metalness: 1 }), 1.05, 0);
    // clearcoat car-body stand-in
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.3, 8, 24), new THREE.MeshPhysicalMaterial({ color: 0x1f5fd0, roughness: 0.45, metalness: 0.2, clearcoat: 1, clearcoatRoughness: 0.03 }));
    body.rotation.z = Math.PI / 2;
    body.position.set(p.x + 0.5, ground.heightAt(p.x + 0.5, p.z + 0.5) + 0.12, p.z + 0.5);
    body.castShadow = body.receiveShadow = true;
    scene.add(body);
  }
  // animate with night through garden.update (called every frame)
  const orig = game.garden.update.bind(game.garden) as (...a: unknown[]) => void;
  (game.garden as { update: (...a: unknown[]) => void }).update = (...a: unknown[]) => {
    orig(...a);
    const n = game.lighting.night;
    for (const l of lamps) {
      l.spot.intensity = 10 * n;
      l.bulb.emissiveIntensity = 4 * n;
    }
    heads[0]?.userData.upd?.();
  };
  return `rig: ${lamps.length} lamps, ${heads.length} headlights`;
}
