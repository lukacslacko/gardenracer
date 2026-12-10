// Keyboard + gamepad -> ControlInput (RC-transmitter style) and discrete GameActions.
//
// Keyboard: digital keys are turned into smooth analog-like controls — throttle ramps up (and drops quickly),
// steering builds at a speed-dependent rate (quick at walking pace, calmer at speed) and returns to centre on
// release; counter-steering snaps through centre. Shift = gentle 50 % throttle for slippery dirt. A traction assist
// (setting, on by default) feathers the keyboard throttle like an RC driver's trigger finger: less while steering
// hard at low speed, and early on rear wheelspin in a turn and as the tail starts to step out (see tractionCap; the
// lawn full-lock check is in inputTests.ts). The throttle limit setting (transmitter EPA) scales forward throttle for
// keyboard and gamepad.
// Gamepad (standard mapping): RT throttle, LT brake/reverse, left stick steer (deadzone + response curve),
// buttons -> actions on the rising edge, right stick -> camera look (inputShared.lookInput), rumble on impacts.
// Keys typed into text fields are ignored; arrows/space/backspace/F1 never reach the browser while playing.
// Owner: camera-input-hud.
import { bus } from '../core/events';
import { clamp, lerp, smoothstep } from '../core/math';
import { makeControlInput, type ControlInput, type VehicleState } from '../core/types';
import { requestConfirm, uiBridge } from '../ui/bridge';
import { settings } from '../ui/settings';
import {
  KEY_ACTIONS, KEYS_DOWN, KEYS_GENTLE, KEYS_HANDBRAKE, KEYS_LEFT, KEYS_RIGHT, KEYS_UP, PAD, PAD_ACTIONS,
  PREVENT_DEFAULT, type GameAction,
} from './inputBindings';
import { lookInput } from './inputShared';

export type { GameAction } from './inputBindings';

const DRIVE_CODES = new Set<string>([...KEYS_UP, ...KEYS_DOWN, ...KEYS_LEFT, ...KEYS_RIGHT, ...KEYS_HANDBRAKE, ...KEYS_GENTLE]);
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file', 'image']);

/** true when the event target is a text field (the player is typing, e.g. a track name). */
export function isTypingTarget(t: EventTarget | null): boolean {
  if (!t || !(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((t as HTMLInputElement).type);
  return false;
}

/** Stick axis -> deadzone, rescale, blend of linear and quadratic response (fine control near centre). */
export function shapeAxis(v: number, deadzone: number, linear: number): number {
  const a = Math.abs(v);
  if (a <= deadzone) return 0;
  const t = Math.min(1, (a - deadzone) / (1 - deadzone));
  const y = linear * t + (1 - linear) * t * t;
  return v < 0 ? -y : y;
}

function btnValue(b: readonly GamepadButton[], i: number): number {
  if (i >= b.length) return 0;
  const x = b[i];
  return x.value || (x.pressed ? 1 : 0);
}

const approach = (v: number, target: number, step: number): number =>
  v < target ? Math.min(target, v + step) : Math.max(target, v - step);

interface HapticActuator {
  playEffect?: (type: string, params: Record<string, number>) => Promise<unknown>;
}

export class Input {
  readonly control: ControlInput = makeControlInput();
  onAction: ((a: GameAction) => void) | null = null;
  /** when false (e.g. editor has focus) driving keys are ignored; only M (map) still works */
  enabled = true;
  /**
   * Optional reference to the car's state for speed-dependent keyboard steering and the traction assist (Game sets
   * it to physics.state). Without it a moderate speed is assumed and the assist only uses steering and speed.
   */
  vehicle: (Partial<VehicleState> & { forwardSpeed: number }) | null = null;
  /** current traction-assist throttle cap (1 = not intervening); HUD / tests may read it */
  assistCap = 1;
  /** device that produced the latest driving input (HUD may show matching glyphs) */
  device: 'keyboard' | 'gamepad' = 'keyboard';

  private readonly keys = new Set<string>();
  private kbThrottle = 0;
  private kbSteer = 0;
  private padConnected = false;
  private padIndex = -1;
  private readonly padPrev = new Uint8Array(20);
  private padThrottle = 0;
  private padSteer = 0;
  private padHandbrake = false;
  private padActive = false;
  private padAMenu = false;

  constructor(target: Window) {
    target.addEventListener('keydown', (e) => this.onKeyDown(e));
    target.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });
    target.addEventListener('blur', () => this.keys.clear());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.keys.clear();
    });
    target.addEventListener('gamepadconnected', (e) => {
      const gp = (e as GamepadEvent).gamepad;
      this.padConnected = true;
      this.padIndex = gp.index;
      uiBridge.gamepadName = gp.id;
      bus.emit('notify', { text: 'Controller connected — RT throttle, LT brake, stick steers', kind: 'info', duration: 3.5 });
    });
    target.addEventListener('gamepaddisconnected', (e) => {
      const gp = (e as GamepadEvent).gamepad;
      if (gp.index === this.padIndex) this.padIndex = -1;
      this.padConnected = this.anyPad();
      if (!this.padConnected) uiBridge.gamepadName = null;
      bus.emit('notify', { text: 'Controller disconnected', kind: 'warn' });
    });
    this.padConnected = this.anyPad();
    bus.on('impact', (e) => {
      if (this.device !== 'gamepad' || e.speed < 0.8 || (e.car ?? 0) !== 0) return;
      const k = clamp((e.speed - 0.8) / 5, 0.1, 1);
      this.rumble(0.25 + 0.75 * k, 0.15 + 0.35 * k, 60 + 160 * k);
    });
  }

  private anyPad(): boolean {
    const pads = typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : null;
    if (!pads) return false;
    for (let i = 0; i < pads.length; i++) if (pads[i]?.connected) return true;
    return false;
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (isTypingTarget(e.target)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // browser / OS shortcuts (Cmd+R reloads, not "reset car")
    if (uiBridge.onKey?.(e)) {
      e.preventDefault();
      return;
    }
    const code = e.code;
    if (!this.enabled) {
      // the track editor has the keyboard: only let M close it again
      if (code === 'KeyM' && !e.repeat) this.fire('map');
      return;
    }
    if (code === 'Tab' && uiBridge.modalOpen()) return; // keyboard navigation inside menus
    if (PREVENT_DEFAULT.has(code)) e.preventDefault();
    if (DRIVE_CODES.has(code)) {
      this.keys.add(code);
      this.device = 'keyboard';
      return;
    }
    if (e.repeat) return;
    const a = KEY_ACTIONS[code];
    if (a) this.fire(a);
  }

  private fire(a: GameAction): void {
    if (a === 'resetGarden') {
      requestConfirm({
        title: 'Restore the garden?',
        text: 'Every rut, berm and packed racing line you have dug will be smoothed away and the lawn grows back.',
        ok: 'Restore garden',
        danger: true,
        onOk: () => this.onAction?.('resetGarden'),
      });
      return;
    }
    this.onAction?.(a);
  }

  private has(codes: readonly string[]): boolean {
    for (let i = 0; i < codes.length; i++) if (this.keys.has(codes[i])) return true;
    return false;
  }

  poll(dt: number): void {
    this.pollGamepad();
    const c = this.control;
    if (!this.enabled) {
      if (this.keys.size) this.keys.clear();
      this.kbThrottle = 0;
      this.kbSteer = 0;
      c.throttle = 0;
      c.steer = 0;
      c.handbrake = false;
      return;
    }
    const up = this.has(KEYS_UP);
    const down = this.has(KEYS_DOWN);
    const left = this.has(KEYS_LEFT);
    const right = this.has(KEYS_RIGHT);
    const hb = this.has(KEYS_HANDBRAKE);
    const gentle = this.has(KEYS_GENTLE);
    const speed = Math.abs(this.vehicle ? this.vehicle.forwardSpeed : 3);

    // throttle: ramp in (~0.18 s to full), drop / reverse quickly
    let tTarget = ((up ? 1 : 0) - (down ? 1 : 0)) * (gentle ? 0.5 : 1);
    const cap = this.tractionCap(speed);
    // the cap drops at once and recovers over ~0.3 s (no pumping)
    this.assistCap = cap < this.assistCap ? cap : approach(this.assistCap, cap, 3 * dt);
    if (tTarget > 0) tTarget *= Math.min(this.assistCap, settings.throttleLimit);
    const tCur = this.kbThrottle;
    const building = tTarget !== 0 && tCur * tTarget >= 0 && Math.abs(tTarget) > Math.abs(tCur);
    this.kbThrottle = approach(tCur, tTarget, (building ? 5.5 : 10) * dt);

    // steering: speed-dependent build-up, return-to-centre, counter-steer through centre
    const sTarget = (right ? 1 : 0) - (left ? 1 : 0);
    const hi = smoothstep(1.5, 14, speed);
    const steerMul = 0.35 + 0.65 * settings.carTurning;
    const inRate = lerp(5.0, 2.3, hi) * steerMul;
    const outRate = lerp(7.5, 5.0, hi) * Math.max(0.6, steerMul);
    let s = this.kbSteer;
    if (sTarget === 0) s = approach(s, 0, outRate * dt);
    else if (s * sTarget < 0) s = approach(s, sTarget, (outRate + inRate) * dt);
    else {
      // slightly slower right off centre: fine corrections with taps, full lock when held
      const near = Math.abs(s) < 0.25 ? 0.75 : 1;
      s = approach(s, sTarget, inRate * near * dt);
    }
    this.kbSteer = clamp(s, -1, 1);

    const kbDrive = up || down || Math.abs(this.kbThrottle) > 0.002;
    const kbSteerActive = left || right || Math.abs(this.kbSteer) > 0.002;
    if (this.padActive && !(up || down || left || right || hb)) this.device = 'gamepad';
    c.throttle = kbDrive ? this.kbThrottle : this.padThrottle > 0 ? this.padThrottle * settings.throttleLimit : this.padThrottle;
    c.steer = kbSteerActive ? this.kbSteer : this.padSteer;
    c.handbrake = hb || this.padHandbrake;
  }

  /**
   * Keyboard traction assist: throttle cap (0.4..1) from the steering, speed and the rear tyres' state. Mirrors what
   * an RC driver's trigger finger does: feather out of slow corners, and ease off as soon as the rear wheels start to
   * spin up or the tail starts to step out in a turn — *before* the slide, not once the car is already sideways.
   * Full lock asks for several times the grip a lawn has; on this rear-biased car full power then spins the rear
   * wheels (slip ratio 0.3-0.5), the friction circle leaves the rear no side grip and the car slews round. Cutting the
   * power only once the rear slip angle passed ~0.3 rad was too late, and cutting it hard then added lift-off
   * oversteer. So the cap tracks the rear wheelspin (from a slip ratio of 0.12, only while steering) and the rear
   * slip angle (from 0.05 rad) and keeps at least half throttle for those: part throttle that neither spins nor drags
   * the rear wheels gives them the most side grip. Dirt and gravel hardly trip it (their rear slip stays ~0.03 rad).
   * 1 when the assist is off or nothing calls for it.
   */
  private tractionCap(speed: number): number {
    if (!settings.tractionAssist) return 1;
    const steer = smoothstep(0.25, 0.8, Math.abs(this.kbSteer));
    // steering hard at low speed (the spin trap on lawn / gravel): down to 55 %
    let cap = 1 - 0.45 * steer * (1 - smoothstep(2, 7, speed));
    const w = this.vehicle?.wheels;
    if (w && w.length >= 4) {
      const rl = w[2];
      const rr = w[3];
      const n = (rl.contact ? 1 : 0) + (rr.contact ? 1 : 0);
      if (n > 0) {
        // rear wheelspin while turning (straight-line launches keep their roost)
        const sr = ((rl.contact ? rl.slipRatio : 0) + (rr.contact ? rr.slipRatio : 0)) / n;
        cap = Math.min(cap, 1 - 0.5 * smoothstep(0.12, 0.45, sr) * steer);
        // the tail starting to step out at speed: ease off early, like a driver feeling the rear go light
        const sa = ((rl.contact ? Math.abs(rl.slipAngle) : 0) + (rr.contact ? Math.abs(rr.slipAngle) : 0)) / n;
        cap = Math.min(cap, 1 - 0.5 * smoothstep(0.05, 0.22, sa) * smoothstep(1.5, 3.5, speed));
      }
    }
    return clamp(cap, 0.4, 1);
  }

  private pollGamepad(): void {
    this.padThrottle = 0;
    this.padSteer = 0;
    this.padHandbrake = false;
    this.padActive = false;
    lookInput.x = 0;
    lookInput.y = 0;
    if (!this.padConnected || typeof navigator.getGamepads !== 'function') return;
    const pads = navigator.getGamepads();
    let gp: Gamepad | null = null;
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      if (!p || !p.connected) continue;
      if (!gp || (p.mapping === 'standard' && gp.mapping !== 'standard') || p.index === this.padIndex) gp = p;
    }
    if (!gp) return;
    this.padIndex = gp.index;
    const b = gp.buttons;
    const ax = gp.axes;
    const steer = shapeAxis(ax.length > 0 ? ax[0] : 0, 0.1, 0.45);
    const rt = Math.max(0, (btnValue(b, PAD.RT) - 0.04) / 0.96);
    const lt = Math.max(0, (btnValue(b, PAD.LT) - 0.04) / 0.96);
    this.padSteer = steer;
    this.padThrottle = clamp(rt - lt, -1, 1);
    // A that just confirmed / closed a menu is not a handbrake until it is released
    const aDown = btnValue(b, PAD.A) > 0.5;
    if (!aDown) this.padAMenu = false;
    this.padHandbrake = aDown && !this.padAMenu && !uiBridge.modalOpen();
    this.padActive = steer !== 0 || rt > 0 || lt > 0 || this.padHandbrake;
    if (this.padActive) this.device = 'gamepad';
    lookInput.x = shapeAxis(ax.length > 2 ? ax[2] : 0, 0.16, 0.5);
    lookInput.y = -shapeAxis(ax.length > 3 ? ax[3] : 0, 0.16, 0.5);
    if (!this.enabled) {
      this.padThrottle = 0;
      this.padSteer = 0;
      this.padHandbrake = false;
    }

    const n = Math.min(b.length, this.padPrev.length);
    for (let i = 0; i < n; i++) {
      const pressed = b[i].pressed ? 1 : 0;
      if (pressed && !this.padPrev[i]) this.onPadButton(i);
      this.padPrev[i] = pressed;
    }
  }

  private onPadButton(i: number): void {
    this.device = 'gamepad';
    if (uiBridge.modalOpen()) {
      if (i === PAD.A && uiBridge.onPadMenu?.('ok')) {
        this.padAMenu = true;
        return;
      }
      if (i === PAD.B && uiBridge.onPadMenu?.('back')) return;
    }
    for (let k = 0; k < PAD_ACTIONS.length; k++) {
      const [btn, a] = PAD_ACTIONS[k];
      if (btn !== i) continue;
      if (!this.enabled && a !== 'map') return;
      this.fire(a);
      return;
    }
  }

  /**
   * Short rumble on the active gamepad (no-op without one / without haptics support), scaled by Settings →
   * Controller vibration (0 = off).
   */
  rumble(strong: number, weak: number, ms: number): void {
    const k = settings.rumble;
    if (!(k > 0) || this.padIndex < 0 || typeof navigator.getGamepads !== 'function') return;
    strong *= k;
    weak *= k;
    const gp = navigator.getGamepads()[this.padIndex];
    const act = (gp as unknown as { vibrationActuator?: HapticActuator } | null)?.vibrationActuator;
    if (!act || typeof act.playEffect !== 'function') return;
    try {
      act.playEffect('dual-rumble', { duration: ms, strongMagnitude: clamp(strong, 0, 1), weakMagnitude: clamp(weak, 0, 1) }).catch(() => {});
    } catch {
      /* ignore */
    }
  }
}
