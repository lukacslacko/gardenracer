// On-screen HUD: speed, lap timing, camera label, toasts, help. STUB (owner: camera-input-hud agent).
import { bus } from '../core/events';
import type { LapState } from '../core/types';

export interface HudData {
  /** m/s (forward, signed) */
  speed: number;
  cameraLabel: string;
  lap: LapState | null;
  fps: number;
  night: number;
  paused: boolean;
  headlights: boolean;
  muted: boolean;
}

export class Hud {
  readonly el: HTMLDivElement;
  private readonly speedEl: HTMLDivElement;

  constructor(container: HTMLElement) {
    this.el = document.createElement('div');
    this.el.style.cssText = 'position:absolute;inset:0;pointer-events:none;font:14px system-ui;color:#fff;text-shadow:0 1px 2px #000';
    this.speedEl = document.createElement('div');
    this.speedEl.style.cssText = 'position:absolute;right:16px;bottom:12px;font-size:28px';
    this.el.appendChild(this.speedEl);
    container.appendChild(this.el);
    bus.on('notify', (n) => console.log('[notify]', n.text));
  }

  setVisible(v: boolean): void {
    this.el.style.display = v ? '' : 'none';
  }

  toggleHelp(): void {}

  update(_dt: number, d: HudData): void {
    this.speedEl.textContent = `${Math.round(Math.abs(d.speed) * 3.6)} km/h`;
  }
}
