// On-screen HUD (DOM overlay): brand, lap panel (clock, per-gate delta vs best, gate progress, next gate, void lap,
// last / best), next-gate pointer, arc speedometer, toasts for bus 'notify' + 'lap' events, compact lap / best /
// wrong-way banner, camera label on change, status chips + camera button, help overlay (first start), pause menu,
// settings (quality, sound, day/night, shake, units, throttle limit, traction assist, ghost, cockpit stabilisation,
// reset garden with confirmation). Per-frame update only touches the DOM when something changed.
//
// Game wiring: hud.onAction(a) -> Game.action(a); hud.onQuality(level) -> Game.setQuality(level);
// hud.qualityLevel = current preset; hud.link({ camera, lapTimer, vehicle, ghost }) once (next-gate pointer, void
// laps, true ground speed / reverse gear, ghost on/off). Owner: camera-input-hud.
import type * as THREE from 'three';
import type { QualityLevel } from '../core/config';
import { bus } from '../core/events';
import { parseParams } from '../core/params';
import type { LapEvent, LapState, TrackDef, VehicleState } from '../core/types';
import type { GameAction } from '../game/inputBindings';
import { gateLabel } from '../track/trackGeom';
import { uiBridge } from './bridge';
import { button, h, setClass } from './dom';
import { GatePointer } from './GatePointer';
import { HUD_CSS } from './hudStyles';
import { ICONS } from './icons';
import { LapPanel } from './LapPanel';
import { Banner, Toasts } from './Notifications';
import { Overlays } from './Overlays';
import { getFlag, settings } from './settings';
import { Speedometer } from './Speedometer';

/** Live game objects the HUD reads every frame (Game wires them once with hud.link). */
export interface HudLinks {
  /** the rendering camera (next-gate pointer projection) */
  camera: THREE.PerspectiveCamera;
  /** lap timer: active track + state; lapValid / missedGate mark a void lap */
  lapTimer: { readonly track: TrackDef | null; readonly state: LapState; readonly lapValid?: boolean; readonly missedGate?: number };
  /** physics state: ground speed and the ESC's reverse gear for the speedometer, car position for the pointer */
  vehicle: VehicleState;
  /** best-lap ghost car root: hidden when the player turned the ghost off (Game shows it while a ghost runs) */
  ghost?: THREE.Object3D;
}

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
  /** settings "Time of day" presets (hours); wired by Game to lighting.setTimeOfDay */
  onTimeOfDay: ((hours: number) => void) | null = null;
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
  private readonly pointer: GatePointer;
  private links: HudLinks | null = null;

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
  /** gate missed in the current lap (-1 = none) — the lap will not count */
  private voidGate = -1;
  /** seconds since the lap became void (a miss and the line crossing in one tick get one toast) */
  private voidAge = 0;
  /** lap state as of the previous frame (lap events arrive between two HUD updates) */
  private prevRunning = false;
  private prevNextGate = 0;
  private prevLapTime = 0;
  private nextKey = -2;
  private nextTrack: TrackDef | null = null;
  /** re-measure the panels the gate pointer keeps clear of (s) */
  private avoidTimer = 0;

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

    this.pointer = new GatePointer(this.el);
    this.toasts = new Toasts(this.el);
    this.banner = new Banner(this.el);
    const resize = (): void => {
      this.pointer.resize(container.clientWidth || window.innerWidth, container.clientHeight || window.innerHeight);
      this.avoidTimer = 0;
    };
    window.addEventListener('resize', resize);
    resize();

    // bottom-centre camera pill
    this.camPill = h('div', 'gr-campill gr-panel', ICONS.camera, this.el);
    this.camText = h('span', '', '', this.camPill);
    h('kbd', '', 'C', this.camPill);

    // bottom-left status chips
    const bl = h('div', 'gr-bl', undefined, this.el);
    button('gr-chip gr-iconly gr-panel gr-chipbtn', ICONS.camera, () => this.act('camera'), bl, 'Next camera (C)');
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
      setTime: (hours: number) => {
        if (this.onTimeOfDay) this.onTimeOfDay(hours);
        else this.act('dayNight');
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
    bus.on('trackChanged', () => {
      this.pointer.invalidate();
      this.nextKey = -2;
      this.setVoid(-1);
    });

    if (!params.test) {
      if (!getFlag('helpSeen')) this.overlays.openHelp(true);
      else this.toasts.show('Press H for controls · M to lay out a track', 'info', 4.5);
    }
  }

  // ---- public API --------------------------------------------------------------------------------

  /** Wire the live game objects (see HudLinks). */
  link(links: HudLinks): void {
    this.links = links;
    this.pointer.invalidate();
  }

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
    const L = this.links;
    // ghost: off by preference, and never right in front of the lens (in the driver cam it would fill the windscreen)
    if (L?.ghost && L.ghost.visible && (!settings.showGhost || L.ghost.position.distanceToSquared(L.camera.position) < 2.25)) {
      L.ghost.visible = false;
    }
    this.voidAge += dt;
    this.trackVoid(d.lap);
    if (!this.visible) {
      this.knownBest = d.lap ? d.lap.bestLap : null;
      this.storePrev(d.lap);
      return;
    }

    if (L) {
      // ground speed (a car sliding sideways or bouncing back off a fence is still moving), REV = ESC reverse gear
      const v = L.vehicle.velocity;
      this.speedo.set(Math.hypot(v.x, v.z), settings.units, L.vehicle.reversing);
    } else this.speedo.set(Math.abs(d.speed), settings.units, d.speed < -0.35);
    this.lapPanel.update(dt, d.lap);
    this.updateGuide(dt, d.lap);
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
    this.storePrev(d.lap);
  }

  // ---- internals ---------------------------------------------------------------------------------

  private storePrev(lap: LapState | null): void {
    this.prevRunning = !!lap && lap.running;
    this.prevNextGate = lap ? lap.nextGate : 0;
    this.prevLapTime = lap ? lap.lapTime : 0;
  }

  /** Void-lap state from the lap timer itself when linked (events are the fallback). */
  private trackVoid(lap: LapState | null): void {
    const t = this.links?.lapTimer;
    if (!lap || !lap.running) {
      if (this.voidGate >= 0) this.setVoid(-1);
      return;
    }
    if (t && t.lapValid !== undefined) this.setVoid(t.lapValid ? -1 : (t.missedGate ?? 0));
  }

  private setVoid(gate: number): void {
    if (gate === this.voidGate) return;
    this.voidGate = gate;
    this.voidAge = 0;
    this.lapPanel.setVoid(gate);
  }

  /** Next-gate pointer + the "Next: ..." line in the lap panel. */
  private updateGuide(dt: number, lap: LapState | null): void {
    const L = this.links;
    if (!L) return;
    const track = lap && lap.gateCount > 0 ? L.lapTimer.track : null;
    this.avoidTimer -= dt;
    if (this.avoidTimer <= 0 && track) {
      // (layout read twice a second at most; the panel grows / shrinks with its content)
      this.avoidTimer = 0.5;
      const hr = this.el.getBoundingClientRect();
      const a = this.lapPanel.el.getBoundingClientRect();
      const b = this.speedo.el.getBoundingClientRect();
      this.pointer.setAvoid(0, a.left - hr.left, a.top - hr.top, a.right - hr.left, a.bottom - hr.top);
      this.pointer.setAvoid(1, b.left - hr.left, b.top - hr.top, b.right - hr.left, b.bottom - hr.top);
    }
    const p = L.vehicle.position;
    this.pointer.update(dt, track, lap, L.camera, p.x, p.y, p.z);
    const key = track && lap && lap.running ? lap.nextGate : -1;
    if (key !== this.nextKey || track !== this.nextTrack) {
      this.nextKey = key;
      this.nextTrack = track;
      const g = track && key >= 0 && key < track.gates.length ? track.gates[key] : null;
      this.lapPanel.setNext(g ? `${key === 0 ? 'Finish' : key} · ${gateLabel(g)}` : null);
    }
  }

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
    const lap = this.links?.lapTimer.state ?? this.lapRef;
    switch (e.type) {
      case 'start':
        if (this.voidGate >= 0) {
          // the line was crossed with a gate missed: the timer restarts without recording the lap
          if (this.voidAge > 0.05) this.toasts.show(`Lap not counted — missed gate ${this.voidGate === 0 ? 'S/F' : this.voidGate}`, 'warn', 3);
          this.setVoid(-1);
        } else if (this.prevRunning && this.prevNextGate === 1 && this.prevLapTime > 4) {
          // came back through the start / finish without passing gate 1: the timer silently restarts the lap
          this.toasts.show('Missed gate 1 — lap restarted', 'warn', 3);
        } else if (this.prevRunning) this.toasts.show('Timing restarted', 'info', 1.6);
        else this.toasts.show('Timing started — go!', 'good', 2.2);
        break;
      case 'gate': {
        // no delta from the timer = no comparison (no best yet, or a void lap): show the plain split
        if (this.voidGate >= 0) break;
        this.lapPanel.showDelta(e.delta ?? null, e.time);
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
        this.setVoid(-1);
        break;
      }
      case 'missed':
        this.setVoid(e.gate);
        this.toasts.show(`Missed gate ${e.gate === 0 ? 'S/F' : e.gate} — this lap won't count`, 'warn', 3.2);
        break;
      case 'wrongWay':
        this.banner.wrongWay();
        break;
      case 'reset':
        this.setVoid(-1);
        this.toasts.show('Lap restarted', 'info', 1.8);
        break;
    }
  }
}
