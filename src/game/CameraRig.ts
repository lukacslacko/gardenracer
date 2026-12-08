// Camera modes: chase (behind the car), cockpit (sitting in the car), standing (a person in the garden
// watching the car), orbit (free mouse orbit around the car), top (debug, high above).
// STUB (owner: camera-input-hud agent).
import * as THREE from 'three';
import type { CameraMode } from '../core/params';
import type { VehicleState } from '../core/types';
import { damp } from '../core/math';
import type { GroundSim } from '../ground/GroundSim';
import type { CarModel } from '../vehicle/CarModel';
import { VIEWPOINTS } from '../world/layout';

export const CAMERA_MODES: CameraMode[] = ['chase', 'cockpit', 'standing', 'orbit'];

export class CameraRig {
  readonly camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.03, 300);
  mode: CameraMode = 'chase';
  /** viewpoint index used by 'standing' */
  view = 0;
  private readonly tmp = new THREE.Vector3();

  constructor(_dom: HTMLElement, private readonly ground: GroundSim) {}

  get label(): string {
    return this.mode === 'standing' ? `Standing: ${VIEWPOINTS[this.view].name}` : this.mode;
  }

  setMode(m: CameraMode): void {
    this.mode = m;
  }

  next(): void {
    const i = CAMERA_MODES.indexOf(this.mode);
    this.setMode(CAMERA_MODES[(i + 1) % CAMERA_MODES.length]);
  }

  resize(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  update(dt: number, s: VehicleState, car: CarModel): void {
    const cam = this.camera;
    const p = s.position;
    if (this.mode === 'cockpit') {
      cam.position.copy(car.cockpitEye).applyQuaternion(s.quaternion).add(p);
      cam.quaternion.copy(s.quaternion);
      return;
    }
    if (this.mode === 'standing') {
      const v = VIEWPOINTS[this.view % VIEWPOINTS.length];
      cam.position.set(v.x, this.ground.heightAt(v.x, v.z) + v.eye, v.z);
      cam.lookAt(p);
      return;
    }
    if (this.mode === 'top') {
      cam.position.set(p.x, p.y + 6, p.z + 0.01);
      cam.lookAt(p);
      return;
    }
    // chase
    const back = this.tmp.set(0, 0, 1).applyQuaternion(s.quaternion);
    back.y = 0;
    back.normalize();
    const target = new THREE.Vector3(p.x + back.x * 1.4, p.y + 0.55, p.z + back.z * 1.4);
    target.y = Math.max(target.y, this.ground.heightAt(target.x, target.z) + 0.25);
    cam.position.lerp(target, damp(6, dt));
    cam.lookAt(p.x, p.y + 0.1, p.z);
  }
}
