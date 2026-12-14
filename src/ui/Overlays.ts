// Modal layer: help / controls, pause menu, settings, confirmation dialog. Keyboard (via uiBridge.onKey) and
// gamepad (uiBridge.onPadMenu) aware. Owner: camera-input-hud.
import type { QualityLevel } from '../core/config';
import { GAMEPAD_HELP, KEYBOARD_HELP, type GameAction } from '../game/inputBindings';
import type { ConfirmRequest } from './bridge';
import { button, esc, h, kbds } from './dom';
import { ICONS } from './icons';
import { GARDEN_NAME } from '../world/layout';
import { CAR_LIMITS, CAR_PRESETS, OPPONENT_LIMITS, saveSettings, settings, setFlag, type CarSetup } from './settings';

export type ModalKind = 'help' | 'settings' | 'confirm';

export interface OverlayHost {
  action(a: GameAction): void;
  setQuality(level: QualityLevel): void;
  readonly qualityLevel: QualityLevel | null;
  /** jump to a time of day (hours); optional — falls back to the day/night toggle */
  setTime?(hours: number): void;
}

const TIME_PRESETS: Array<[string, number]> = [['Morning', 8.5], ['Day', 13], ['Dusk', 19.6], ['Night', 23]];
/**
 * A preset's time-of-day transition runs ~3 s (Lighting.transitionSeconds) and may pass through the night: the
 * clicked preset stays highlighted meanwhile instead of following the day / night state.
 */
const PRESET_HOLD_MS = 3600;

const DRIVE_CODES = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const QUALITY_LEVELS: QualityLevel[] = ['low', 'medium', 'high', 'ultra'];
const QUALITY_NAMES: Record<QualityLevel, string> = { low: 'Low', medium: 'Medium', high: 'High', ultra: 'Ultra' };

/** A short test buzz on every connected gamepad that can vibrate (Settings → Controller vibration). */
function testRumble(level: number): void {
  if (!(level > 0) || typeof navigator.getGamepads !== 'function') return;
  for (const gp of navigator.getGamepads()) {
    const act = (gp as unknown as { vibrationActuator?: { playEffect?: (t: string, p: Record<string, number>) => Promise<unknown> } } | null)?.vibrationActuator;
    if (!gp?.connected || !act?.playEffect) continue;
    try {
      void act.playEffect('dual-rumble', { duration: 140, strongMagnitude: level, weakMagnitude: level * 0.5 }).catch(() => {});
    } catch {
      /* no haptics */
    }
  }
}

interface Switch {
  el: HTMLButtonElement;
  on: boolean;
}

export class Overlays {
  readonly layer: HTMLDivElement;
  modal: ModalKind | null = null;
  paused = false;

  private readonly helpCard: HTMLDivElement;
  private readonly pauseCard: HTMLDivElement;
  private readonly settingsCard: HTMLDivElement;
  private readonly confirmCard: HTMLDivElement;
  private confirmReq: ConfirmRequest | null = null;
  private confirmReturn: ModalKind | null = null;
  private helpFirstRun = false;

  private readonly qualityBtns = new Map<QualityLevel, HTMLButtonElement>();
  private readonly timeBtns = new Map<string, HTMLButtonElement>();
  private timePreset = 'Day';
  /** performance.now() until which the clicked time preset keeps its highlight (see PRESET_HOLD_MS) */
  private presetHold = 0;
  private readonly kmhBtn: HTMLButtonElement;
  private readonly mphBtn: HTMLButtonElement;
  private readonly lightsSw: Switch;
  private readonly soundSw: Switch;
  private readonly shakeSw: Switch;
  private readonly fpsSw: Switch;
  private readonly assistSw: Switch;
  private readonly ghostSw: Switch;
  private readonly mapSw: Switch;
  private readonly pointerSw: Switch;
  private syncRumble: () => void = () => {};
  private readonly stableSw: Switch;
  private readonly presetBtns = new Map<string, HTMLButtonElement>();
  private readonly carSliders: Array<{ key: keyof CarSetup; input: HTMLInputElement; val: HTMLSpanElement; fmt: (v: number) => string }> = [];
  private readonly oppBtns: HTMLButtonElement[] = [];
  private readonly oppSliders: Array<{ key: 'aiSkill' | 'aiCar'; input: HTMLInputElement; val: HTMLSpanElement; fmt: (v: number) => string }> = [];
  private night = -1;
  private qualityShown: QualityLevel | null | undefined = undefined;
  /** fired when a modal opens / closes */
  onChange: (() => void) | null = null;

  constructor(parent: HTMLElement, private readonly host: OverlayHost) {
    this.layer = h('div', 'gr-layer', undefined, parent);
    this.layer.hidden = true;
    this.layer.addEventListener('click', (e) => {
      if (e.target === this.layer) this.backdrop();
    });
    // keep pointer / wheel interaction inside the overlay away from the game canvas
    this.layer.addEventListener('pointerdown', (e) => e.stopPropagation());

    // ---- help ------------------------------------------------------------------------------------
    this.helpCard = h('div', 'gr-card', undefined, this.layer);
    this.helpCard.setAttribute('role', 'dialog');
    this.helpCard.setAttribute('aria-label', 'Garden Racer controls');
    button('gr-card-close', ICONS.close, () => this.closeModal(), this.helpCard, 'Close');
    h('div', 'gr-card-head', `<span class="gr-logo">${ICONS.logo}</span><div class="gr-card-title">Garden Racer</div>`, this.helpCard);
    h(
      'p',
      'gr-lead',
      'Drive through the gates in order. Repeated passes compact the ground and dig ruts that affect steering and grip.',
      this.helpCard,
    );
    const cols = h('div', 'gr-cols', undefined, this.helpCard);
    for (const sec of KEYBOARD_HELP) {
      const c = h('div', '', `<div class="gr-sec-title">${esc(sec.title)}</div>`, cols);
      for (const r of sec.rows) h('div', 'gr-row', `<span class="gr-keys">${kbds(r.keys)}</span><span class="gr-desc">${esc(r.label)}</span>`, c);
    }
    h(
      'div',
      'gr-tips',
      `<div class="gr-tip">${ICONS.flag}<div><b>Lay out a track</b>On the map (M) mark gates between obstacles — a tree and a lamp, two lamps, a bush and the fence.</div></div>
       <div class="gr-tip">${ICONS.camera}<div><b>Pick your view</b>Chase, driver, bumper, spectator and orbit cams. V walks between spectator spots.</div></div>
       <div class="gr-tip">${ICONS.moon}<div><b>Ride at night</b>Garden lamps and your headlights light the dirt after dark.</div></div>`,
      this.helpCard,
    );
    const pad = h('div', 'gr-pad', `<div class="gr-sec-title">Gamepad</div>`, this.helpCard);
    const padGrid = h('div', 'gr-pad-grid', undefined, pad);
    for (const r of GAMEPAD_HELP) h('span', '', `${r.keys.map((k) => `<span class="gr-kbd">${esc(k)}</span>`).join('')}${esc(r.label)}`, padGrid);
    // (sticky at the bottom of the card: "Let's drive" stays visible on short screens while the rest scrolls)
    const foot = h(
      'div',
      'gr-card-foot gr-sticky-foot',
      '<span class="gr-foot-hint gr-foot-2"><span>Hit <kbd>W</kbd> to start driving · hold <kbd>Shift</kbd> for gentle throttle · <kbd>H</kbd> brings this back</span>' +
        '<span class="gr-foot-sub">On the minimap, the blue arrow is your car. Coloured dots are opponents. The next gate is green.</span></span>',
      this.helpCard,
    );
    button('gr-btn gr-primary', `Let's drive ${ICONS.play}`, () => this.closeModal(), foot);

    // ---- pause -----------------------------------------------------------------------------------
    this.pauseCard = h('div', 'gr-card gr-small', undefined, this.layer);
    this.pauseCard.setAttribute('role', 'dialog');
    h('div', 'gr-pause-title', `<div class="gr-pi">${ICONS.pause}</div><div class="gr-card-title"><small>Garden Racer</small>Paused</div>`, this.pauseCard);
    const menu = h('div', 'gr-menu', undefined, this.pauseCard);
    button('gr-btn gr-primary', `${ICONS.play}Resume<kbd>Esc</kbd>`, () => this.host.action('pause'), menu);
    button('gr-btn', `${ICONS.restart}Restart lap<kbd>T</kbd>`, () => {
      this.host.action('restartLap');
      this.host.action('pause');
    }, menu);
    button('gr-btn', `${ICONS.car}Reset car<kbd>R</kbd>`, () => {
      this.host.action('reset');
      this.host.action('pause');
    }, menu);
    button('gr-btn', `${ICONS.map}Track editor<kbd>M</kbd>`, () => {
      this.host.action('pause');
      this.host.action('map');
    }, menu);
    button('gr-btn', `${ICONS.sun}Garden designer<kbd>G</kbd>`, () => {
      this.host.action('pause');
      this.host.action('garden');
    }, menu);
    const files = h('div', 'gr-race-files', undefined, menu);
    button('gr-btn', `${ICONS.download}Export race <kbd>Last 3 min</kbd>`, () => this.host.action('exportRace'), files,
      'Download the garden, track and driving data as JSON');
    const viewer = h('a', 'gr-btn', 'Viewer ↗', files);
    viewer.href = './replay.html';
    viewer.target = '_blank';
    viewer.rel = 'noopener';
    viewer.title = 'Open a saved race in a new tab';
    button('gr-btn', `${ICONS.settings}Settings`, () => this.openSettings(), menu);
    button('gr-btn', `${ICONS.keyboard}Controls<kbd>H</kbd>`, () => this.openHelp(false), menu);

    // ---- settings --------------------------------------------------------------------------------
    this.settingsCard = h('div', 'gr-card gr-medium gr-settings', undefined, this.layer);
    this.settingsCard.setAttribute('role', 'dialog');
    button('gr-card-close', ICONS.close, () => this.closeModal(), this.settingsCard, 'Close');
    h('div', 'gr-card-head', `<div class="gr-card-title"><small>Garden Racer</small>Settings</div>`, this.settingsCard);
    const set = h('div', 'gr-set', undefined, this.settingsCard);
    // car setup gets its own full-width block below the general settings
    const carBox = h('div', 'gr-set gr-carset', undefined, this.settingsCard);
    const carRow = (label: string, sub = ''): HTMLDivElement =>
      h('div', 'gr-set-row', `<div class="gr-set-l">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</div>`, carBox);
    const row = (label: string, sub = ''): HTMLDivElement => {
      const r = h('div', 'gr-set-row', `<div class="gr-set-l">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</div>`, set);
      return r;
    };
    const qSeg = h('div', 'gr-seg', undefined, row('Graphics quality', 'Applying reloads the game'));
    for (const q of QUALITY_LEVELS) {
      this.qualityBtns.set(q, button('', QUALITY_NAMES[q], () => this.pickQuality(q), qSeg));
    }
    const tSeg = h('div', 'gr-seg', undefined, row('Time of day'));
    for (const [name, hours] of TIME_PRESETS) {
      this.timeBtns.set(name, button('', name, () => {
        if (this.host.setTime) this.host.setTime(hours);
        else if ((hours > 20 || hours < 6) !== this.night > 0.5) this.host.action('dayNight');
        this.markTime(name);
        this.presetHold = performance.now() + PRESET_HOLD_MS;
      }, tSeg));
    }
    this.markTime('Day');
    this.lightsSw = this.makeSwitch(row('Headlights'), () => this.host.action('headlights'));
    this.soundSw = this.makeSwitch(row('Sound'), () => this.host.action('mute'));
    this.shakeSw = this.makeSwitch(row('Camera shake', 'On impacts and hard landings'), () => {
      settings.cameraShake = !settings.cameraShake;
      saveSettings();
      this.setSwitch(this.shakeSw, settings.cameraShake);
    });
    {
      // gamepad vibration strength (Input scales its rumble by it); moving the slider gives a short test buzz
      const r = row('Controller vibration', 'Gamepad rumble on impacts and hard landings');
      const wrap = h('div', 'gr-slide', undefined, r);
      const val = h('span', 'gr-slide-v', '', wrap);
      const input = h('input', 'gr-range', undefined, wrap);
      input.type = 'range';
      input.min = '0';
      input.max = '1';
      input.step = '0.05';
      input.setAttribute('aria-label', 'Controller vibration strength');
      const show = () => {
        val.textContent = settings.rumble <= 0 ? 'Off' : `${Math.round(settings.rumble * 100)} %`;
      };
      let lastBuzz = 0;
      input.addEventListener('input', () => {
        settings.rumble = parseFloat(input.value);
        saveSettings();
        show();
        const now = performance.now();
        if (now - lastBuzz > 180) {
          lastBuzz = now;
          testRumble(settings.rumble);
        }
      });
      input.addEventListener('change', () => input.blur());
      this.syncRumble = () => {
        if (document.activeElement !== input) input.value = String(settings.rumble);
        show();
      };
    }
    this.assistSw = this.makeSwitch(row('Traction assist', 'Keyboard: eases the throttle in slow turns and slides'), () => {
      settings.tractionAssist = !settings.tractionAssist;
      saveSettings();
      this.setSwitch(this.assistSw, settings.tractionAssist);
    });
    // ---- car setup: presets + fine-grained sliders (applied live by Game) ----------------------------------
    const pSeg = h('div', 'gr-seg', undefined, carRow('Car setup', 'One-click presets — fine-tune with the sliders'));
    for (const p of CAR_PRESETS) {
      this.presetBtns.set(p.name, button('', p.name, () => {
        Object.assign(settings, p.setup);
        saveSettings();
        this.syncCar();
      }, pSeg));
    }
    const pct = (v: number) => `${Math.round(v * 100)} %`;
    const speed = (v: number) => (settings.units === 'mph' ? `${Math.round(v * 0.621371)} mph` : `${Math.round(v)} km/h`);
    const slider = (label: string, sub: string, key: keyof CarSetup, step: number, fmt: (v: number) => string) => {
      const r = carRow(label, sub);
      const wrap = h('div', 'gr-slide', undefined, r);
      const val = h('span', 'gr-slide-v', '', wrap);
      const input = h('input', 'gr-range', undefined, wrap);
      input.type = 'range';
      input.min = String(CAR_LIMITS[key][0]);
      input.max = String(CAR_LIMITS[key][1]);
      input.step = String(step);
      input.setAttribute('aria-label', label);
      input.addEventListener('input', () => {
        settings[key] = parseFloat(input.value);
        saveSettings();
        this.syncCar();
      });
      input.addEventListener('change', () => input.blur());
      this.carSliders.push({ key, input, val, fmt });
    };
    slider('Top speed', 'The speed controller caps the motor', 'carTopSpeed', 1, speed);
    slider('Acceleration', 'Motor punch and throttle softness', 'carAccel', 0.01, pct);
    slider('Turning speed', 'How fast the steering reacts', 'carTurning', 0.01, pct);
    slider('Steering lock', 'Less = wider, calmer turns', 'carLock', 0.01, pct);
    // ---- opponents: AI cars racing round the active track (applied live by Game) ----------------------------------
    const oppBox = h('div', 'gr-set gr-carset', undefined, this.settingsCard);
    const oppRow = (label: string, sub = ''): HTMLDivElement =>
      h('div', 'gr-set-row', `<div class="gr-set-l">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</div>`, oppBox);
    const oSeg = h('div', 'gr-seg', undefined, oppRow('Opponents', 'AI cars racing round the active track — T lines everyone up'));
    for (let n = OPPONENT_LIMITS.opponents[0]; n <= OPPONENT_LIMITS.opponents[1]; n++) {
      this.oppBtns.push(button('', n === 0 ? 'None' : String(n), () => {
        settings.opponents = n;
        saveSettings();
        this.syncOpponents();
      }, oSeg));
    }
    const skillWord = (v: number) => (v < 0.2 ? 'Beginner' : v < 0.45 ? 'Club racer' : v < 0.7 ? 'Good' : v < 0.9 ? 'Expert' : 'Ace');
    const carWord = (v: number) => (Math.abs(v - 1) < 0.025 ? 'Same as yours' : `${Math.round(v * 100)} % of yours`);
    const oSlider = (label: string, sub: string, key: 'aiSkill' | 'aiCar', step: number, fmt: (v: number) => string) => {
      const r = oppRow(label, sub);
      const wrap = h('div', 'gr-slide', undefined, r);
      const val = h('span', 'gr-slide-v gr-wide', '', wrap);
      const input = h('input', 'gr-range', undefined, wrap);
      input.type = 'range';
      input.min = String(OPPONENT_LIMITS[key][0]);
      input.max = String(OPPONENT_LIMITS[key][1]);
      input.step = String(step);
      input.setAttribute('aria-label', label);
      input.addEventListener('input', () => {
        settings[key] = parseFloat(input.value);
        saveSettings();
        this.syncOpponents();
      });
      input.addEventListener('change', () => input.blur());
      this.oppSliders.push({ key, input, val, fmt });
    };
    oSlider('Their driving', 'How fast and clean they drive, how well they race in traffic', 'aiSkill', 0.05, skillWord);
    oSlider('Their car', 'Your car setup, scaled: top speed, power and grip', 'aiCar', 0.05, carWord);
    const uSeg = h('div', 'gr-seg', undefined, row('Speed units'));
    this.kmhBtn = button('', 'km/h', () => this.setUnits('kmh'), uSeg);
    this.mphBtn = button('', 'mph', () => this.setUnits('mph'), uSeg);
    this.stableSw = this.makeSwitch(row('Steady driver cam', 'Filters bumps and body roll in the driver / bumper view'), () => {
      settings.stableCockpit = !settings.stableCockpit;
      saveSettings();
      this.setSwitch(this.stableSw, settings.stableCockpit);
    });
    this.ghostSw = this.makeSwitch(row('Best-lap ghost'), () => {
      settings.showGhost = !settings.showGhost;
      saveSettings();
      this.setSwitch(this.ghostSw, settings.showGhost);
    });
    this.pointerSw = this.makeSwitch(row('Next-gate pointer', 'Shows the way to the next gate — handy on a new track'), () => {
      settings.showGatePointer = !settings.showGatePointer;
      saveSettings();
      this.setSwitch(this.pointerSw, settings.showGatePointer);
    });
    this.mapSw = this.makeSwitch(row('Minimap', 'Blue arrow for you, coloured dots for opponents'), () => {
      settings.showMinimap = !settings.showMinimap;
      saveSettings();
      this.setSwitch(this.mapSw, settings.showMinimap);
    });
    this.fpsSw = this.makeSwitch(row('Show frame rate'), () => {
      settings.showFps = !settings.showFps;
      saveSettings();
      this.setSwitch(this.fpsSw, settings.showFps);
    });
    const dRow = row(`Garden: ${GARDEN_NAME}`, 'Choose a garden or paint your own (G)');
    button('gr-btn', 'Garden designer…', () => {
      this.closeModal();
      this.host.action('garden');
    }, dRow);
    const gRow = row('Ruts & wear', 'Smooth away every rut, berm and racing line');
    button('gr-btn gr-danger', 'Restore garden…', () => this.askResetGarden(), gRow);
    const sFoot = h('div', 'gr-card-foot', '<span class="gr-foot-hint"><kbd>Esc</kbd> closes</span>', this.settingsCard);
    button('gr-btn gr-primary', 'Done', () => this.closeModal(), sFoot);
    this.setSwitch(this.shakeSw, settings.cameraShake);
    this.setSwitch(this.fpsSw, settings.showFps);
    this.setSwitch(this.assistSw, settings.tractionAssist);
    this.setSwitch(this.mapSw, settings.showMinimap);
    this.setSwitch(this.ghostSw, settings.showGhost);
    this.setSwitch(this.pointerSw, settings.showGatePointer);
    this.setSwitch(this.stableSw, settings.stableCockpit);
    this.syncRumble();
    this.syncUnits();
    this.syncCar();
    this.syncOpponents();

    // ---- confirm ---------------------------------------------------------------------------------
    this.confirmCard = h('div', 'gr-card gr-small', undefined, this.layer);
    this.confirmCard.setAttribute('role', 'alertdialog');

    this.refresh();
  }

  // ---- public ----------------------------------------------------------------------------------

  get isOpen(): boolean {
    return this.modal !== null || this.paused;
  }

  /** the help card is up as the first-run welcome (W closes it and drives off) */
  get firstRun(): boolean {
    return this.modal === 'help' && this.helpFirstRun;
  }

  openHelp(firstRun: boolean): void {
    this.helpFirstRun = firstRun;
    this.modal = 'help';
    this.refresh();
  }

  toggleHelp(): void {
    if (this.modal === 'help') this.closeModal();
    else this.openHelp(false);
  }

  openSettings(): void {
    this.modal = 'settings';
    this.syncQuality();
    this.refresh();
  }

  toggleSettings(): void {
    if (this.modal === 'settings') this.closeModal();
    else this.openSettings();
  }

  openConfirm(req: ConfirmRequest): void {
    if (this.modal !== 'confirm') this.confirmReturn = this.modal;
    this.confirmReq = req;
    this.confirmCard.textContent = '';
    h('div', 'gr-confirm-icon', req.danger ? ICONS.warn : ICONS.info, this.confirmCard);
    h('div', 'gr-card-title', esc(req.title), this.confirmCard).style.fontSize = '21px';
    h('p', 'gr-confirm-text', esc(req.text), this.confirmCard);
    const row = h('div', 'gr-btnrow', undefined, this.confirmCard);
    button('gr-btn', esc(req.cancel ?? 'Cancel'), () => this.resolveConfirm(false), row);
    // (deliberately not focused: Space is the handbrake and must never confirm a destructive dialog)
    button(`gr-btn ${req.danger ? 'gr-danger gr-solid' : 'gr-primary'}`, esc(req.ok), () => this.resolveConfirm(true), row);
    const hint = h('div', 'gr-foot-hint', '<kbd>Enter</kbd> confirm · <kbd>Esc</kbd> cancel', this.confirmCard);
    hint.style.marginTop = '12px';
    hint.style.justifyContent = 'flex-end';
    this.modal = 'confirm';
    this.refresh();
  }

  closeModal(): void {
    if (this.modal === 'confirm') {
      this.resolveConfirm(false);
      return;
    }
    if (this.modal === 'help') {
      setFlag('helpSeen');
      this.helpFirstRun = false;
    }
    this.modal = null;
    this.refresh();
  }

  setPaused(p: boolean): void {
    if (p === this.paused) return;
    this.paused = p;
    this.refresh();
  }

  private markTime(name: string): void {
    this.timePreset = name;
    for (const [k, b] of this.timeBtns) b.classList.toggle('gr-on', k === name);
  }

  /** reflect game state in the settings controls (cheap; only touches the DOM on change) */
  sync(night: number, headlights: boolean, muted: boolean): void {
    const n = night > 0.5 ? 1 : 0;
    this.night = n;
    // the N key / chip toggles between day and night: keep the highlight consistent with it — but not while a
    // clicked preset is still on its way (Morning from Dusk passes through the night), and only once the state
    // really contradicts the preset (Morning / Day / Dusk are all "day"; a dusk that has turned to night is Night)
    if (performance.now() >= this.presetHold && (n === 1) !== (this.timePreset === 'Night')) {
      this.markTime(n === 1 ? 'Night' : 'Day');
    }
    if (headlights !== this.lightsSw.on) this.setSwitch(this.lightsSw, headlights);
    if (!muted !== this.soundSw.on) this.setSwitch(this.soundSw, !muted);
  }

  /** Keyboard hook (uiBridge.onKey). */
  onKey(e: KeyboardEvent): boolean {
    const code = e.code;
    if (this.modal === 'confirm') {
      if (code === 'Escape') this.resolveConfirm(false);
      else if (code === 'Enter' || code === 'NumpadEnter') {
        if (this.focusedButton()) return false;
        this.resolveConfirm(true);
      }
      return code !== 'Tab';
    }
    if (this.modal === 'help' || this.modal === 'settings') {
      if (code === 'Escape') {
        this.closeModal();
        return true;
      }
      if (this.modal === 'help') {
        if (this.helpFirstRun && DRIVE_CODES.has(code)) {
          this.closeModal();
          return false;
        }
        if ((code === 'Enter' || code === 'Space') && !this.focusedButton()) {
          this.closeModal();
          return true;
        }
      }
      return false;
    }
    return false;
  }

  /** Gamepad A / B while a menu is up. */
  onPad(b: 'ok' | 'back'): boolean {
    if (this.modal === 'confirm') {
      this.resolveConfirm(b === 'ok');
      return true;
    }
    if (this.modal) {
      this.closeModal();
      return true;
    }
    if (this.paused) {
      this.host.action('pause');
      return true;
    }
    return false;
  }

  // ---- internals -------------------------------------------------------------------------------

  private focusedButton(): boolean {
    const a = document.activeElement;
    return a instanceof HTMLButtonElement && this.layer.contains(a);
  }

  private backdrop(): void {
    if (this.modal) this.closeModal();
  }

  private refresh(): void {
    const showPause = this.paused && this.modal === null;
    this.layer.hidden = !(this.modal !== null || showPause);
    this.helpCard.hidden = this.modal !== 'help';
    this.settingsCard.hidden = this.modal !== 'settings';
    this.confirmCard.hidden = this.modal !== 'confirm';
    this.pauseCard.hidden = !showPause;
    this.onChange?.();
  }

  private resolveConfirm(ok: boolean): void {
    const req = this.confirmReq;
    this.confirmReq = null;
    this.modal = this.confirmReturn;
    this.confirmReturn = null;
    this.refresh();
    if (ok && req) req.onOk();
  }

  private makeSwitch(parent: HTMLElement, onToggle: () => void): Switch {
    const el = button('gr-switch', '', onToggle, parent);
    el.setAttribute('role', 'switch');
    el.setAttribute('aria-checked', 'false');
    return { el, on: false };
  }

  private setSwitch(s: Switch, on: boolean): void {
    s.on = on;
    s.el.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  private setUnits(u: 'kmh' | 'mph'): void {
    settings.units = u;
    saveSettings();
    this.syncUnits();
    this.syncCar();
  }

  private syncUnits(): void {
    this.kmhBtn.classList.toggle('gr-on', settings.units === 'kmh');
    this.mphBtn.classList.toggle('gr-on', settings.units === 'mph');
  }

  private syncCar(): void {
    for (const sl of this.carSliders) {
      const v = settings[sl.key];
      if (document.activeElement !== sl.input) sl.input.value = String(v);
      sl.val.textContent = sl.fmt(v);
    }
    for (const p of CAR_PRESETS) {
      const on = (Object.keys(p.setup) as Array<keyof CarSetup>).every((k) => Math.abs(settings[k] - p.setup[k]) < 0.005 * Math.max(1, p.setup[k]));
      this.presetBtns.get(p.name)?.classList.toggle('gr-on', on);
    }
  }

  private syncOpponents(): void {
    this.oppBtns.forEach((b, i) => b.classList.toggle('gr-on', settings.opponents === i));
    for (const sl of this.oppSliders) {
      const v = settings[sl.key];
      if (document.activeElement !== sl.input) sl.input.value = String(v);
      sl.val.textContent = sl.fmt(v);
      sl.input.disabled = settings.opponents === 0;
    }
  }

  private syncQuality(): void {
    const q = this.host.qualityLevel;
    if (q === this.qualityShown) return;
    this.qualityShown = q;
    for (const [lvl, b] of this.qualityBtns) b.classList.toggle('gr-on', lvl === q);
  }

  private pickQuality(q: QualityLevel): void {
    if (q === this.host.qualityLevel) return;
    this.openConfirm({
      title: `Switch to ${QUALITY_NAMES[q]} quality?`,
      text: 'The game reloads to apply the new graphics preset.',
      ok: 'Reload now',
      onOk: () => this.host.setQuality(q),
    });
  }

  private askResetGarden(): void {
    this.openConfirm({
      title: 'Restore the garden?',
      text: 'Every rut, berm and packed racing line you have dug will be smoothed away and the lawn grows back.',
      ok: 'Restore garden',
      danger: true,
      onOk: () => this.host.action('resetGarden'),
    });
  }
}
