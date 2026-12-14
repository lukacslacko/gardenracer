import { WORLD } from '../core/config';
import type { TrackDef, VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { GroundMap } from '../track/GroundMap';
import { OBSTACLES, PUDDLES } from '../world/layout';
import { h } from './dom';
import { settings } from './settings';

// Same order as the race liveries. Brighter colours keep them distinct over dirt and grass.
const COLOURS = ['#ff5049', '#5bff72', '#ffe336', '#ca82ff', '#3df5f2'];
const BORDER = '#111c20';
const SIZE = 240, PAD = 8, PIXELS = 2;

/** North up, matching the track planner. Sample the terrain once, then only draw gates and live cars. */
export class Minimap {
  private readonly map: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scale = (SIZE - PAD * 2) / Math.max(WORLD.width, WORLD.depth);
  private readonly width = WORLD.width * this.scale;
  private readonly height = WORLD.depth * this.scale;
  private readonly markers = COLOURS.map(() => ({ x: 0, z: 0 }));
  private readonly background = document.createElement('canvas');

  constructor(parent: HTMLElement, ground: GroundSim) {
    const cv = this.map = h('canvas', 'gr-map gr-panel', undefined, parent);
    cv.setAttribute('role', 'img');
    cv.setAttribute('aria-label', 'Minimap. Blue arrow marks your car, coloured dots show opponents.');
    cv.width = Math.round((this.width + 2 * PAD) * PIXELS);
    cv.height = Math.round((this.height + 2 * PAD) * PIXELS);
    cv.style.setProperty('--map-ratio', String(cv.width / cv.height));
    this.ctx = cv.getContext('2d')!;
    this.ctx.translate(cv.width / 2, cv.height / 2);
    this.ctx.scale(PIXELS, PIXELS);

    const terrain = new GroundMap(ground, Math.max(1, Math.ceil(Math.max(ground.nx, ground.nz) / 420)));
    terrain.buildNow();
    const bg = this.background;
    bg.width = cv.width;
    bg.height = cv.height;
    const ctx = bg.getContext('2d')!;
    ctx.translate(bg.width / 2, bg.height / 2);
    const unit = this.scale * PIXELS;
    ctx.scale(unit, unit);
    ctx.drawImage(terrain.canvas, WORLD.minX, WORLD.minZ, WORLD.width, WORLD.depth);
    ctx.fillStyle = '#071d1c40';
    ctx.fillRect(WORLD.minX, WORLD.minZ, WORLD.width, WORLD.depth);
    for (const p of PUDDLES) {
      ctx.beginPath();
      ctx.ellipse(p.x, p.z, p.rx * 0.74, p.rz * 0.74, p.rot, 0, 2 * Math.PI);
      ctx.fillStyle = '#4994ac';
      ctx.fill();
    }
    for (const o of OBSTACLES) {
      if (o.kind === 'lamp') continue;
      ctx.fillStyle = o.kind === 'rock' ? '#b0ae9e' : o.kind === 'shed' ? '#6c4534' : '#244322';
      ctx.beginPath();
      if (o.shape === 'box') ctx.rect(o.x - o.halfX!, o.z - o.halfZ!, 2 * o.halfX!, 2 * o.halfZ!);
      else ctx.arc(o.x, o.z, Math.min(o.canopyRadius ?? o.radius, 0.88), 0, 2 * Math.PI);
      ctx.fill();
      ctx.strokeStyle = '#16271e8c';
      ctx.lineWidth = 1.5 / unit;
      ctx.stroke();
    }
  }

  // Only separate overlapping symbols. The player stays at the exact position, and the
  // other markers return to their true positions as soon as the pack spreads out.
  private placeMarkers(player: VehicleState, opponents: readonly VehicleState[]): void {
    const s = this.scale;
    for (let i = 0; i < opponents.length; i++) {
      const q = this.markers[i], p = opponents[i].position;
      q.x = p.x * s;
      q.z = p.z * s;
    }
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i < opponents.length; i++) {
        const a = this.markers[i];
        for (let j = i + 1; j < opponents.length; j++) {
          const b = this.markers[j];
          const dx = a.x - b.x, dz = a.z - b.z, d = Math.hypot(dx, dz);
          if (d >= 8 || d === 0) continue;
          const k = (8 - d) / (2 * d);
          a.x += k * dx; a.z += k * dz;
          b.x -= k * dx; b.z -= k * dz;
        }
        const dx = a.x - player.position.x * s, dz = a.z - player.position.z * s;
        const d = Math.hypot(dx, dz);
        if (d < 11 && d > 0) {
          a.x += (11 / d - 1) * dx;
          a.z += (11 / d - 1) * dz;
        }
        a.x = Math.max(-this.width / 2, Math.min(this.width / 2, a.x));
        a.z = Math.max(-this.height / 2, Math.min(this.height / 2, a.z));
      }
    }
  }

  update(track: TrackDef | null, next: number, player: VehicleState, opponents: readonly VehicleState[]): void {
    const cv = this.map, ctx = this.ctx, s = this.scale;
    if (cv.hidden === settings.showMinimap) cv.hidden = !settings.showMinimap;
    if (cv.hidden) return;
    const w = cv.width / PIXELS, h = cv.height / PIXELS;
    ctx.clearRect(-w / 2, -h / 2, w, h);
    ctx.drawImage(this.background, -w / 2, -h / 2, w, h);
    if (track) {
      for (const [i, { a, b }] of track.gates.entries()) {
        ctx.beginPath();
        ctx.moveTo(a.x * s, a.z * s);
        ctx.lineTo(b.x * s, b.z * s);
        ctx.strokeStyle = i === next ? '#d5ff65' : i === 0 ? '#fff' : '#fff9';
        ctx.lineWidth = i === next ? 3 : i === 0 ? 2 : 1.2;
        ctx.stroke();
        if (i === 0) {
          ctx.setLineDash([2.5, 2.5]);
          ctx.strokeStyle = BORDER;
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
    }
    this.placeMarkers(player, opponents);
    for (let i = opponents.length - 1; i >= 0; i--) {
      const p = this.markers[i];
      ctx.beginPath();
      ctx.arc(p.x, p.z, 3.5, 0, 2 * Math.PI);
      ctx.fillStyle = COLOURS[i];
      ctx.fill();
      ctx.strokeStyle = BORDER;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
    const { position: p, quaternion: q } = player;
    // Project the local forward axis (-Z) onto the map, including when the car is sliding.
    ctx.save();
    ctx.translate(p.x * s, p.z * s);
    ctx.rotate(Math.atan2(-2 * (q.x * q.z + q.y * q.w), 1 - 2 * (q.x * q.x + q.y * q.y)));
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(5.2, 4);
    ctx.lineTo(0, 2);
    ctx.lineTo(-5.2, 4);
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = BORDER;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.fillStyle = '#0084fa';
    ctx.fill();
    ctx.lineWidth = 1.7;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.restore();
  }
}
