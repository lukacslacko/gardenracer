// Keyboard + gamepad -> ControlInput and discrete actions. STUB (owner: camera-input-hud agent).
import { clamp } from '../core/math';
import { makeControlInput, type ControlInput } from '../core/types';

export type GameAction =
  | 'camera'        // cycle camera mode (C)
  | 'view'          // next standing viewpoint (V)
  | 'reset'         // respawn car upright (R)
  | 'dayNight'      // toggle day/night (N)
  | 'map'           // open/close track editor (M)
  | 'headlights'    // toggle car lights (L)
  | 'pause'         // (P / Esc)
  | 'help'          // (H / F1)
  | 'mute'          // (K)
  | 'resetGarden'   // restore pristine ground (Backspace, confirm in UI)
  | 'restartLap';   // (T)

export class Input {
  readonly control: ControlInput = makeControlInput();
  onAction: ((a: GameAction) => void) | null = null;
  /** when false (e.g. editor has focus) driving keys are ignored */
  enabled = true;
  private readonly keys = new Set<string>();

  constructor(target: Window) {
    target.addEventListener('keydown', (e) => {
      if (!this.enabled) return;
      this.keys.add(e.code);
      if (e.repeat) return;
      const map: Record<string, GameAction> = {
        KeyC: 'camera', KeyV: 'view', KeyR: 'reset', KeyN: 'dayNight', KeyM: 'map', KeyL: 'headlights',
        KeyP: 'pause', KeyH: 'help', KeyK: 'mute', KeyT: 'restartLap',
      };
      const a = map[e.code];
      if (a) this.onAction?.(a);
    });
    target.addEventListener('keyup', (e) => this.keys.delete(e.code));
    target.addEventListener('blur', () => this.keys.clear());
  }

  poll(dt: number): void {
    const k = this.keys;
    const up = this.enabled && (k.has('ArrowUp') || k.has('KeyW'));
    const down = this.enabled && (k.has('ArrowDown') || k.has('KeyS'));
    const left = this.enabled && (k.has('ArrowLeft') || k.has('KeyA'));
    const right = this.enabled && (k.has('ArrowRight') || k.has('KeyD'));
    this.control.throttle = (up ? 1 : 0) - (down ? 1 : 0);
    const target = (right ? 1 : 0) - (left ? 1 : 0);
    const rate = 4;
    this.control.steer = clamp(this.control.steer + clamp(target - this.control.steer, -rate * dt, rate * dt), -1, 1);
    this.control.handbrake = this.enabled && k.has('Space');
  }
}
