// Visual RC car driven by VehicleState (suspension, steering, wheel spin, lights). STUB (owner: car-model agent).
import * as THREE from 'three';
import type { VehicleState } from '../core/types';
import type { VehicleSpec } from './VehicleSpec';

export interface CarModelOptions {
  /** translucent replay ghost: no lights, no shadows */
  ghost?: boolean;
}

export class CarModel {
  readonly root = new THREE.Group();
  /** cockpit ("sitting in the car") eye position in chassis-local coordinates */
  readonly cockpitEye = new THREE.Vector3(0, 0.1, -0.02);
  /** bumper/hood camera position in chassis-local coordinates */
  readonly hoodEye = new THREE.Vector3(0, 0.07, -0.25);
  private readonly wheels: THREE.Object3D[] = [];
  private readonly spinners: THREE.Object3D[] = [];
  headlightsOn = false;

  constructor(private readonly spec: VehicleSpec, opts: CarModelOptions = {}) {
    const ghost = !!opts.ghost;
    const bodyMat = ghost
      ? new THREE.MeshBasicMaterial({ color: 0x66ccff, transparent: true, opacity: 0.3, depthWrite: false })
      : new THREE.MeshStandardMaterial({ color: 0xd03020, roughness: 0.35, metalness: 0.1 });
    const b = spec.body;
    const body = new THREE.Mesh(new THREE.BoxGeometry(b.width * 0.7, b.height * 0.5, b.length * 0.8), bodyMat);
    body.position.y = 0.03;
    body.castShadow = !ghost;
    this.root.add(body);
    const tyreMat = ghost ? bodyMat : new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.9 });
    for (const w of spec.wheels) {
      const pivot = new THREE.Group();
      pivot.position.set(w.mount[0], w.mount[1] - spec.suspension.restLength, w.mount[2]);
      const spin = new THREE.Group();
      const tyre = new THREE.Mesh(new THREE.CylinderGeometry(spec.wheelRadius, spec.wheelRadius, spec.wheelWidth, 20), tyreMat);
      tyre.rotation.z = Math.PI / 2;
      tyre.castShadow = !ghost;
      spin.add(tyre);
      pivot.add(spin);
      this.root.add(pivot);
      this.wheels.push(pivot);
      this.spinners.push(spin);
    }
  }

  setHeadlights(on: boolean): void {
    this.headlightsOn = on;
  }

  /** Update from a render-interpolated state. */
  update(_dt: number, state: VehicleState, _night: number): void {
    this.root.position.copy(state.position);
    this.root.quaternion.copy(state.quaternion);
    const sp = this.spec;
    for (let i = 0; i < 4; i++) {
      const ws = state.wheels[i];
      const m = sp.wheels[i].mount;
      this.wheels[i].position.set(m[0], m[1] - (sp.suspension.restLength - ws.compression), m[2]);
      this.wheels[i].rotation.y = -ws.steer;
      // rolling forward (-Z) = negative rotation about +X
      this.spinners[i].rotation.x = -ws.spin;
    }
  }
}
