// On-screen HUD (DOM overlay): brand, lap panel (clock, per-gate delta vs best, gate progress, last / best),
// arc speedometer, toasts for bus 'notify' + 'lap' events, lap / best / wrong-way banner, camera label on change,
// status chips, help overlay (first start), pause menu, settings (quality, sound, day/night, shake, units, reset
// garden with confirmation). Per-frame update only touches the DOM when something changed.
//
// Game wiring: hud.onAction(a) -> Game.action(a); hud.onQuality(level) -> Game.setQuality(level);
// hud.qualityLevel = current preset. Owner: camera-input-hud.
import type { QualityLevel } from '../core/config';
import { bus } from '../core/events';
import { parseParams } from '../core/params';
import type { LapEvent, LapState } from '../core/types';
import type { GameAction } from '../game/inputBindings';
import { uiBridge } from './bridge';
import { button, h, setClass } from './dom';
import { HUD_CSS } from './hudStyles';
import { ICONS } from './icons';
import { LapPanel } from './LapPanel';
import { Banner, Toasts } from './Notifications';
import { Overlays } from './Overlays';
import { getFlag, settings } from './settings';
import { Speedometer } from './Speedometer';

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

const STYLE_ID = 'gr-hud-style';

export class Hud {
  readonly el: HTMLDivElement;
  /** Game action requested from the HUD (menus, buttons, confirmed dialogs). */
  onAction: ((a: GameAction) => void) | null = null;
  /** Quality preset chosen in settings (Game.setQuality reloads the page). */
  onQuality: ((level: QualityLevel) => void) | null = null;
  private quality: QualityLevel | null = null;

  /** Current quality preset (shown in settings; 'low' also drops the HUD's backdrop blur). */
  get qualityLevel(): QualityLevel | null {
    return this.quality;
  }

  set qualityLevel(q: QualityLevel | null) {
    this.quality = q;
    setClass(this.el, 'gr-lowfx', q === 'low');
  }

  private readonly speedo: Speedometer;
  private readonly lapPanel: LapPanel;
  private readonly toasts: Toasts;
  private readonly banner: Banner;
  private readonly overlays: Overlays;
  private readonly camPill: HTMLDivElement;
  private readonly camText: HTMLSpanElement;
  private readonly fpsEl: HTMLSpanElement;
  private readonly lightsChip: HTMLDivElement;
  private readonly soundChip: HTMLDivElement;
  private readonly timeChip: HTMLDivElement;
  private readonly padChip: HTMLDivElement;
  private readonly pauseBtn: HTMLButtonElement;

  private visible = true;
  private camLabel = '';
  private camTimer = 0;
  private fpsTimer = 0;
  private fpsShown = -1;
  private lights: boolean | null = null;
  private muted: boolean | null = null;
  private night = -1;
  private pausedShown: boolean | null = null;
  private padShown: string | null | undefined = undefined;
  private lapRef: LapState | null = null;
  private knownBest: number | null = null;
  private readonly debug: boolean;

  constructor(container: HTMLElement) {
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = HUD_CSS;
      document.head.appendChild(style);
    }
    const params = parseParams(location.search);
    this.debug = params.debug;
    this.el = h('div', 'gr-hud', undefined, container);

    // top-left: brand + lap panel
    const tl = h('div', 'gr-tl', undefined, this.el);
    h('div', 'gr-brand', `<span class="gr-logo">${ICONS.logo}</span><span class="gr-wordmark">Garden <b>Racer</b></span>`, tl);
    this.lapPanel = new LapPanel(tl);

    // top-right: fps + buttons
    const tr = h('div', 'gr-tr', undefined, this.el);
    this.fpsEl = h('span', 'gr-fps gr-num', '', tr);
    button('gr-iconbtn gr-panel', ICONS.help, () => this.overlays.toggleHelp(), tr, 'Controls (H)');
    button('gr-iconbtn gr-panel', ICONS.settings, () => this.overlays.toggleSettings(), tr, 'Settings');
    this.pauseBtn = button('gr-iconbtn gr-panel', ICONS.pause, () => this.act('pause'), tr, 'Pause (Esc)');

    this.toasts = new Toasts(this.el);
    this.banner = new Banner(this.el);

    // bottom-centre camera pill
    this.camPill = h('div', 'gr-campill gr-panel', ICONS.camera, this.el);
    this.camText = h('span', '', '', this.camPill);
    h('kbd', '', 'C', this.camPill);

    // bottom-left status chips
    const bl = h('div', 'gr-bl', undefined, this.el);
    this.timeChip = h('div', 'gr-chip gr-iconly gr-panel', ICONS.sun, bl);
    this.lightsChip = h('div', 'gr-chip gr-iconly gr-panel', ICONS.headlights, bl);
    this.soundChip = h('div', 'gr-chip gr-iconly gr-panel', ICONS.soundOn, bl);
    this.padChip = h('div', 'gr-chip gr-iconly gr-panel gr-hidesmall', ICONS.gamepad, bl);
    this.padChip.style.display = 'none';
    h('div', 'gr-chip gr-panel gr-hidesmall', '<kbd>H</kbd>Controls', bl);
    this.timeChip.title = 'Day / night (N)';
    this.lightsChip.title = 'Headlights (L)';
    this.soundChip.title = 'Sound (K)';

    this.speedo = new Speedometer(this.el);

    const self = this;
    this.overlays = new Overlays(this.el, {
      action: (a) => this.act(a),
      setQuality: (q) => {
        if (this.onQuality) this.onQuality(q);
        else this.toasts.show('Quality can only be changed from the game', 'warn');
      },
      get qualityLevel() {
        return self.qualityLevel;
      },
    });

    // bridge for Input (keyboard / gamepad -> menus, confirmations)
    uiBridge.onKey = (e) => this.overlays.onKey(e);
    uiBridge.onPadMenu = (b) => this.overlays.onPad(b);
    uiBridge.confirm = (req) => this.overlays.openConfirm(req);
    uiBridge.modalOpen = () => this.overlays.isOpen;

    bus.on('notify', (n) => this.toasts.show(n.text, n.kind === 'good' ? 'good' : n.kind === 'warn' ? 'warn' : 'info', n.duration ?? 2.8));
    bus.on('lap', (e) => this.onLap(e));
    bus.on('cameraMode', (c) => this.showCamera(c.label));

    if (!params.test) {
      if (!getFlag('helpSeen')) this.overlays.openHelp(true);
      else this.toasts.show('Press H for controls · M to lay out a track', 'info', 4.5);
    }
  }

  // ---- public API --------------------------------------------------------------------------------

  setVisible(v: boolean): void {
    this.visible = v;
    this.el.style.display = v ? '' : 'none';
    if (!v && this.overlays.modal && this.overlays.modal !== 'confirm') this.overlays.closeModal();
  }

  toggleHelp(): void {
    this.overlays.toggleHelp();
  }

  showHelp(show: boolean): void {
    if (show !== (this.overlays.modal === 'help')) this.overlays.toggleHelp();
  }

  toggleSettings(): void {
    this.overlays.toggleSettings();
  }

  /** true while a menu / dialog (or the pause menu) is shown */
  get menuOpen(): boolean {
    return this.overlays.isOpen;
  }

  /** Show a toast directly (same as bus 'notify'). */
  toast(text: string, kind: 'info' | 'good' | 'warn' = 'info', duration = 2.8): void {
    this.toasts.show(text, kind, duration);
  }

  update(dt: number, d: HudData): void {
    this.lapRef = d.lap;
    this.overlays.setPaused(d.paused);
    if (d.paused !== this.pausedShown) {
      this.pausedShown = d.paused;
      this.pauseBtn.innerHTML = d.paused ? ICONS.play : ICONS.pause;
    }
    this.overlays.sync(d.night, d.headlights, d.muted);
    if (!this.visible) {
      this.knownBest = d.lap ? d.lap.bestLap : null;
      return;
    }

    this.speedo.set(d.speed, settings.units);
    this.lapPanel.update(dt, d.lap);
    this.toasts.update(dt);
    this.banner.update(dt);

    // camera label pill (on change)
    if (d.cameraLabel !== this.camLabel) {
      const first = this.camLabel === '';
      this.camLabel = d.cameraLabel;
      this.camText.textContent = d.cameraLabel;
      if (!first) this.showCamera(d.cameraLabel);
    }
    if (this.camTimer > 0) {
      this.camTimer -= dt;
      if (this.camTimer <= 0) setClass(this.camPill, 'gr-show', false);
    }

    // status chips
    if (d.headlights !== this.lights) {
      this.lights = d.headlights;
      setClass(this.lightsChip, 'gr-lit', d.headlights);
    }
    if (d.muted !== this.muted) {
      this.muted = d.muted;
      this.soundChip.innerHTML = d.muted ? ICONS.soundOff : ICONS.soundOn;
      setClass(this.soundChip, 'gr-muted', d.muted);
    }
    const n = d.night > 0.5 ? 1 : 0;
    if (n !== this.night) {
      this.night = n;
      this.timeChip.innerHTML = n ? ICONS.moon : ICONS.sun;
      // softer whites at night so the HUD doesn't glare over a dark garden
      setClass(this.el, 'gr-night', n === 1);
    }
    if (uiBridge.gamepadName !== this.padShown) {
      this.padShown = uiBridge.gamepadName;
      this.padChip.style.display = this.padShown ? '' : 'none';
      this.padChip.title = this.padShown ?? '';
    }

    // fps (refreshed twice a second)
    this.fpsTimer += dt;
    if (this.fpsTimer >= 0.5) {
      const show = settings.showFps || this.debug;
      const f = show ? Math.round(d.fps) : -1;
      if (f !== this.fpsShown) {
        this.fpsShown = f;
        this.fpsEl.textContent = show ? `${f} fps` : '';
      }
      this.fpsTimer = 0;
    }
    this.knownBest = d.lap ? d.lap.bestLap : null;
  }

  // ---- internals ---------------------------------------------------------------------------------

  private act(a: GameAction): void {
    if (this.onAction) this.onAction(a);
    else this.toasts.show('Not connected to the game', 'warn');
  }

  private showCamera(label: string): void {
    this.camText.textContent = label;
    this.camTimer = 1.9;
    setClass(this.camPill, 'gr-show', true);
  }

  private onLap(e: LapEvent): void {
    const lap = this.lapRef;
    switch (e.type) {
      case 'start':
        this.toasts.show('Timing started — go!', 'good', 2.2);
        break;
      case 'gate': {
        let delta: number | null = e.delta ?? null;
        if (delta === null && lap && e.gate >= 1 && lap.bestSplits.length >= e.gate) delta = e.time - lap.bestSplits[e.gate - 1];
        this.lapPanel.showDelta(delta, e.time);
        break;
      }
      case 'lap': {
        const t = e.lapTime ?? e.time;
        let delta: number | null = e.delta ?? null;
        if (delta === null && this.knownBest !== null) delta = t - this.knownBest;
        const best = e.best ?? (this.knownBest === null || t < this.knownBest);
        const lapNo = lap ? lap.lap : 0;
        this.banner.lap(lapNo, t, delta, best);
        this.lapPanel.showDelta(delta, t);
        if (best) this.knownBest = t;
        break;
      }
      case 'missed':
        this.toasts.show(e.gate === 0 ? 'Missed the start / finish gate' : `Missed gate ${e.gate} — go back through it`, 'warn', 3);
        break;
      case 'wrongWay':
        this.banner.wrongWay();
        break;
      case 'reset':
        this.toasts.show('Lap restarted', 'info', 1.8);
        break;
    }
  }
}
