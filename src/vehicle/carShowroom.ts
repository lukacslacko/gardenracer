// DEV/TEST ONLY (not imported by the game): showroom helpers for headless screenshots of the car, loaded with
//   --eval "import('/src/vehicle/carShowroom.ts').then(m => m.shot(window.__game, {...}))"
// Poses the camera around the car, optionally installs a neutral studio environment map when the scene has none
// (the real one comes from the lighting module), and can drive the suspension/steering by hand.
import * as THREE from 'three';
import type { VehicleState } from '../core/types';

/** Minimal outdoor-ish studio: sky dome gradient + bright sun panel + ground bounce (no addon import). */
function studioScene(): THREE.Scene {
  const s = new THREE.Scene();
  const geo = new THREE.SphereGeometry(10, 32, 16);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: {},
    vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `varying vec3 vP; void main(){ vec3 d = normalize(vP);
      vec3 sky = mix(vec3(0.75,0.85,1.0), vec3(0.25,0.45,0.9), clamp(d.y,0.0,1.0));
      vec3 gnd = vec3(0.32,0.3,0.24);
      vec3 c = d.y > 0.0 ? sky : gnd;
      float sun = pow(max(dot(d, normalize(vec3(0.5,0.8,0.3))),0.0), 300.0) * 60.0;
      gl_FragColor = vec4(c * 1.2 + sun, 1.0); }`,
  });
  s.add(new THREE.Mesh(geo, mat));
  return s;
}
import type { CarModel } from './CarModel';

interface GameLike {
  pipeline: { scene: THREE.Scene; renderer: THREE.WebGLRenderer };
  cameraRig: { camera: THREE.PerspectiveCamera; update: (...a: unknown[]) => void };
  car: CarModel;
  physics: { state: VehicleState; spec: { suspension: { travel: number } } };
  renderState: VehicleState;
  paused: boolean;
  stats(): Record<string, unknown>;
}

export interface ShotOpts {
  /** camera position relative to the car (chassis frame: +x right, +y up, -z forward), metres */
  eye?: [number, number, number];
  /** look-at point relative to the car (chassis frame) */
  at?: [number, number, number];
  fov?: number;
  /** camera near plane */
  near?: number;
  /** use the car's cockpit (0) or hood (1) eye, looking straight ahead (like the real cockpit camera) */
  cockpit?: 0 | 1;
  /** install a studio env map if the scene has none */
  env?: boolean;
  /** freeze the simulation */
  pause?: boolean;
  /** force all wheels to this compression fraction 0..1 (requires pause) */
  comp?: number | number[];
  /** force front steer (rad) */
  steer?: number;
  dirt?: [number, number, number, number, number];
  headlights?: boolean;
  wait?: number;
}

const _v = new THREE.Vector3();
const _t = new THREE.Vector3();

export function shot(game: GameLike, o: ShotOpts = {}): Promise<Record<string, unknown>> {
  const scene = game.pipeline.scene;
  if (o.env && !scene.environment) {
    const pm = new THREE.PMREMGenerator(game.pipeline.renderer);
    scene.environment = pm.fromScene(studioScene(), 0.02).texture;
    scene.environmentIntensity = 0.8;
  }
  if (o.pause) game.paused = true;
  if (o.dirt) game.car.setDirt(...o.dirt);
  if (o.headlights !== undefined) game.car.setHeadlights(o.headlights);
  const st = game.renderState;
  if (o.comp !== undefined || o.steer !== undefined) {
    const travel = game.physics.spec.suspension.travel;
    for (let i = 0; i < 4; i++) {
      const w = st.wheels[i];
      if (o.comp !== undefined) w.compression = travel * (Array.isArray(o.comp) ? o.comp[i] : o.comp);
      if (o.steer !== undefined && i < 2) w.steer = o.steer * (i === 0 ? (o.steer > 0 ? 0.85 : 1) : (o.steer > 0 ? 1 : 0.85));
    }
    for (let i = 0; i < 12; i++) game.car.update(1 / 60, st, 0);
  }
  const cam = game.cameraRig.camera;
  if (o.cockpit !== undefined) {
    const e = o.cockpit === 0 ? game.car.cockpitEye : game.car.hoodEye;
    o.eye = [e.x, e.y, e.z];
    o.at = [e.x, e.y - 0.004, e.z - 1];
    o.fov = o.fov ?? (o.cockpit === 0 ? 77 : 70);
    o.near = o.near ?? 0.01;
  }
  if (o.eye) {
    game.cameraRig.update = () => {
      const p = st.position, q = st.quaternion;
      _v.set(o.eye![0], o.eye![1], o.eye![2]).applyQuaternion(q).add(p);
      const a = o.at ?? [0, 0.02, 0];
      _t.set(a[0], a[1], a[2]).applyQuaternion(q).add(p);
      cam.position.copy(_v);
      cam.up.set(0, 1, 0).applyQuaternion(q);
      cam.lookAt(_t);
      if ((o.fov && cam.fov !== o.fov) || (o.near && cam.near !== o.near)) {
        if (o.fov) cam.fov = o.fov;
        if (o.near) cam.near = o.near;
        cam.updateProjectionMatrix();
      }
    };
  }
  return new Promise((r) => setTimeout(() => r(game.stats()), (o.wait ?? 0.8) * 1000));
}

/** Time the car's per-frame update (ms). */
export function timeUpdate(game: GameLike, n = 500): number {
  const st = game.renderState;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) game.car.update(1 / 60, st, 0);
  return (performance.now() - t0) / n;
}
