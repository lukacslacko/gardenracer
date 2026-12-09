// Next-gate guide: a numbered badge with a pointer. While the next gate is on screen the badge hovers over its opening
// and points down at it; when it is off screen or behind the camera the badge slides to an ellipse near the screen edge
// and points towards it. Shows the distance; fades out as the car reaches the gate. Allocation-free per frame (SVG
// transform objects, cached strings). Owner: camera-input-hud.
import * as THREE from 'three';
import type { LapState, TrackDef } from '../core/types';
import { gateName, passageCentre } from '../track/trackGeom';

const NS = 'http://www.w3.org/2000/svg';
const DIST_TXT: string[] = Array.from({ length: 100 }, (_, i) => `${i} m`);
const OPACITY_TXT: string[] = Array.from({ length: 21 }, (_, i) => String(i / 20));
/** badge hover height above the gate opening (px) */
const HOVER = 34;

const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();

export class GatePointer {
  readonly svg: SVGSVGElement;
  private readonly root: SVGGElement;
  private readonly ptr: SVGGElement;
  private readonly move: SVGTransform;
  private readonly rot: SVGTransform;
  private readonly label: Text;
  private readonly labelEl: SVGTextElement;
  private readonly dist: Text;

  private track: TrackDef | null = null;
  private gateCount = -1;
  private cx: Float64Array = new Float64Array(0);
  private cz: Float64Array = new Float64Array(0);
  private dirty = true;

  private w = 1280;
  private h = 720;
  /** screen rectangles (px: x0, y0, x1, y1) the badge keeps out of — lap panel, speedometer */
  private readonly avoid = new Float64Array(8);
  private nAvoid = 0;
  private shownGate = -1;
  private shownDist = -1;
  private shownOpacity = -1;
  private visible = false;
  // smoothed badge position (px) and pointer angle (rad)
  private x = 0;
  private y = 0;
  private a = Math.PI / 2;
  private snap = true;

  constructor(parent: HTMLElement) {
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.setAttribute('class', 'gr-guide');
    this.svg.setAttribute('aria-hidden', 'true');
    this.root = document.createElementNS(NS, 'g');
    this.root.setAttribute('opacity', '0');
    this.svg.appendChild(this.root);
    this.ptr = document.createElementNS(NS, 'g');
    this.ptr.setAttribute('class', 'gr-guide-ptr');
    const tri = document.createElementNS(NS, 'path');
    tri.setAttribute('d', 'M 26 0 L 15.5 -8.5 L 15.5 8.5 Z');
    this.ptr.appendChild(tri);
    this.root.appendChild(this.ptr);
    // (a plain offset circle as the shadow: a CSS filter would re-rasterise a full-screen layer every frame)
    const shadow = document.createElementNS(NS, 'circle');
    shadow.setAttribute('r', '16');
    shadow.setAttribute('cy', '1.5');
    shadow.setAttribute('class', 'gr-guide-shadow');
    this.root.insertBefore(shadow, this.ptr);
    const disc = document.createElementNS(NS, 'circle');
    disc.setAttribute('r', '14.5');
    disc.setAttribute('class', 'gr-guide-disc');
    this.root.appendChild(disc);
    this.labelEl = document.createElementNS(NS, 'text');
    this.labelEl.setAttribute('class', 'gr-guide-num');
    this.labelEl.setAttribute('text-anchor', 'middle');
    this.labelEl.setAttribute('y', '5');
    this.label = document.createTextNode('');
    this.labelEl.appendChild(this.label);
    this.root.appendChild(this.labelEl);
    const distEl = document.createElementNS(NS, 'text');
    distEl.setAttribute('class', 'gr-guide-dist');
    distEl.setAttribute('text-anchor', 'middle');
    distEl.setAttribute('y', '31');
    this.dist = document.createTextNode('');
    distEl.appendChild(this.dist);
    this.root.appendChild(distEl);
    parent.appendChild(this.svg);

    this.move = this.svg.createSVGTransform();
    this.rot = this.svg.createSVGTransform();
    this.root.transform.baseVal.appendItem(this.move);
    this.ptr.transform.baseVal.appendItem(this.rot);
  }

  /** The track's gates changed (edited / another track): recompute the passage centres. */
  invalidate(): void {
    this.dirty = true;
  }

  resize(w: number, h: number): void {
    if (w > 0 && h > 0) {
      this.w = w;
      this.h = h;
    }
  }

  /** Set screen rectangle i (0..1) the badge must not cover (x1 <= x0 removes it). */
  setAvoid(i: number, x0: number, y0: number, x1: number, y1: number): void {
    const o = i * 4;
    this.avoid[o] = x0;
    this.avoid[o + 1] = y0;
    this.avoid[o + 2] = x1;
    this.avoid[o + 3] = y1;
    this.nAvoid = Math.max(this.nAvoid, i + 1);
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.setOpacity(0);
    this.snap = true;
  }

  /**
   * carY: height used for the gate's opening (the car is on the ground nearby); car: horizontal car position for the
   * distance readout.
   */
  update(dt: number, track: TrackDef | null, lap: LapState | null, camera: THREE.PerspectiveCamera, carX: number, carY: number, carZ: number): void {
    if (!track || !lap || track.gates.length < 2) {
      this.hide();
      return;
    }
    if (track !== this.track || track.gates.length !== this.gateCount || this.dirty) this.rebuild(track);
    const gi = lap.running ? lap.nextGate : 0;
    if (gi < 0 || gi >= this.gateCount) {
      this.hide();
      return;
    }
    const gx = this.cx[gi];
    const gz = this.cz[gi];
    const d = Math.hypot(gx - carX, gz - carZ);
    // fade out on the approach (the 3D markers take over), dimmer while waiting for the start
    let op = d < 1.2 ? 0 : d > 2.6 ? 1 : (d - 1.2) / 1.4;
    if (!lap.running) op *= 0.7;
    if (op <= 0.01) {
      this.hide();
      return;
    }

    // camera space (the renderer refreshes matrixWorldInverse only when rendering: compute it here)
    _m.copy(camera.matrixWorld).invert();
    _v.set(gx, carY + 0.2, gz).applyMatrix4(_m);
    const fwd = -_v.z;
    const W = this.w;
    const H = this.h;
    const hx = W / 2;
    const hy = H / 2;
    let tx: number;
    let ty: number;
    let ta: number;
    let onScreen = false;
    let sx = 0;
    let sy = 0;
    if (fwd > camera.near) {
      _v.applyMatrix4(camera.projectionMatrix);
      sx = hx + _v.x * hx;
      sy = hy - _v.y * hy;
      onScreen = sx > 40 && sx < W - 40 && sy - HOVER > 60 && sy < H - 40;
      tx = sx;
      ty = sy - HOVER;
      ta = Math.PI / 2;
      if (!onScreen) ta = Math.atan2(sy - hy, sx - hx);
    } else {
      // behind the camera: point to its side and down ("turn around")
      const side = _v.x >= 0 ? 1 : -1;
      ta = Math.atan2(Math.max(0.35, -fwd / (Math.abs(_v.x) + 1e-3)) * 0.8, side);
      tx = 0;
      ty = 0;
    }
    if (!onScreen) {
      // pin to an ellipse inside the screen edges (clear of the lap panel / speedometer corners)
      const rx = Math.min(W * 0.36, hx - 64);
      const ry = Math.min(H * 0.3, hy - 64);
      tx = hx + Math.cos(ta) * rx;
      ty = hy + Math.sin(ta) * ry;
    }
    // never over the lap panel / speedometer: slide out of the rectangle (to its nearer inner edge); an on-screen badge
    // then points at the gate from beside the panel
    for (let i = 0; i < this.nAvoid; i++) {
      const o = i * 4;
      const x0 = this.avoid[o] - 24;
      const y0 = this.avoid[o + 1] - 24;
      const x1 = this.avoid[o + 2] + 24;
      const y1 = this.avoid[o + 3] + 40;
      if (x1 <= x0 + 48 || tx < x0 || tx > x1 || ty < y0 || ty > y1) continue;
      const dl = tx - x0;
      const dr = x1 - tx;
      const du = ty - y0;
      const dd = y1 - ty;
      const m = Math.min(x0 > 1 ? dl : 1e9, x1 < W - 1 ? dr : 1e9, y0 > 1 ? du : 1e9, y1 < H - 1 ? dd : 1e9);
      if (m === dl) tx = x0;
      else if (m === dr) tx = x1;
      else if (m === du) ty = y0;
      else ty = y1;
      if (onScreen) ta = Math.atan2(sy - ty, sx - tx);
    }

    if (this.snap) {
      this.x = tx;
      this.y = ty;
      this.a = ta;
      this.snap = false;
    } else {
      const k = 1 - Math.exp(-14 * dt);
      this.x += (tx - this.x) * k;
      this.y += (ty - this.y) * k;
      let da = ta - this.a;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      this.a += da * k;
    }
    this.move.setTranslate(this.x, this.y);
    this.rot.setRotate((this.a * 180) / Math.PI, 0, 0);

    if (gi !== this.shownGate) {
      this.shownGate = gi;
      this.label.data = gateName(gi);
      this.labelEl.setAttribute('class', gi === 0 ? 'gr-guide-num gr-sf' : 'gr-guide-num');
    }
    const dm = Math.min(99, Math.round(d));
    if (dm !== this.shownDist) {
      this.shownDist = dm;
      this.dist.data = DIST_TXT[dm];
    }
    this.visible = true;
    this.setOpacity(op);
  }

  private setOpacity(op: number): void {
    const q = Math.round(Math.min(1, Math.max(0, op)) * 20);
    if (q === this.shownOpacity) return;
    this.shownOpacity = q;
    this.root.setAttribute('opacity', OPACITY_TXT[q]);
  }

  private rebuild(t: TrackDef): void {
    this.track = t;
    this.dirty = false;
    const n = t.gates.length;
    this.gateCount = n;
    this.cx = new Float64Array(n);
    this.cz = new Float64Array(n);
    const c = { x: 0, z: 0 };
    for (let i = 0; i < n; i++) {
      passageCentre(t.gates[i], c);
      this.cx[i] = c.x;
      this.cz[i] = c.z;
    }
    this.shownGate = -1;
  }
}
