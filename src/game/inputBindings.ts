// Key / gamepad bindings: the single source for Input and the help overlay. Owner: camera-input-hud.

export type GameAction =
  | 'camera'        // cycle camera mode (C)
  | 'view'          // next standing viewpoint (V)
  | 'reset'         // respawn car upright (R)
  | 'dayNight'      // toggle day/night (N)
  | 'map'           // open/close track editor (M)
  | 'garden'        // open/close the garden designer (G)
  | 'headlights'    // toggle car lights (L)
  | 'pause'         // (P / Esc)
  | 'help'          // (H / F1)
  | 'mute'          // (K)
  | 'exportRace'    // pause menu
  | 'resetGarden'   // restore pristine ground (Backspace, confirm in UI)
  | 'restartLap';   // (T)

/** KeyboardEvent.code -> action (fired on key down, no auto-repeat). */
export const KEY_ACTIONS: Readonly<Record<string, GameAction>> = {
  KeyC: 'camera',
  KeyV: 'view',
  KeyR: 'reset',
  KeyN: 'dayNight',
  KeyM: 'map',
  KeyG: 'garden',
  KeyL: 'headlights',
  KeyP: 'pause',
  Escape: 'pause',
  KeyH: 'help',
  F1: 'help',
  KeyK: 'mute',
  Backspace: 'resetGarden',
  KeyT: 'restartLap',
};

/** Driving keys (held). */
export const KEYS_UP = ['KeyW', 'ArrowUp'] as const;
export const KEYS_DOWN = ['KeyS', 'ArrowDown'] as const;
export const KEYS_LEFT = ['KeyA', 'ArrowLeft'] as const;
export const KEYS_RIGHT = ['KeyD', 'ArrowRight'] as const;
export const KEYS_HANDBRAKE = ['Space'] as const;
export const KEYS_GENTLE = ['ShiftLeft', 'ShiftRight'] as const;

/** Keys whose browser default (scrolling, history back, help) must be suppressed while playing. */
export const PREVENT_DEFAULT = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Backspace', 'F1', 'Tab',
]);

/** Standard-mapping gamepad buttons. */
export const PAD = {
  A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, VIEW: 8, MENU: 9, L3: 10, R3: 11,
  UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15,
} as const;

/** gamepad button -> action (rising edge). A = handbrake (held), triggers / sticks are analog. */
export const PAD_ACTIONS: ReadonlyArray<readonly [number, GameAction]> = [
  [PAD.B, 'reset'],
  [PAD.X, 'headlights'],
  [PAD.Y, 'camera'],
  [PAD.LB, 'view'],
  [PAD.RB, 'restartLap'],
  [PAD.VIEW, 'map'],
  [PAD.MENU, 'pause'],
  [PAD.UP, 'dayNight'],
  [PAD.DOWN, 'help'],
];

export interface HelpRow {
  keys: string[];
  label: string;
}

export interface HelpSection {
  title: string;
  rows: HelpRow[];
}

/** Shown in the help overlay. Keep in sync with the tables above. */
export const KEYBOARD_HELP: HelpSection[] = [
  {
    title: 'Drive',
    rows: [
      { keys: ['W', '↑'], label: 'Throttle' },
      { keys: ['S', '↓'], label: 'Brake · reverse' },
      { keys: ['A', 'D', '←', '→'], label: 'Steer' },
      { keys: ['Space'], label: 'Handbrake' },
      { keys: ['Shift'], label: 'Gentle throttle' },
      { keys: ['R'], label: 'Reset car upright' },
    ],
  },
  {
    title: 'Camera',
    rows: [
      { keys: ['C'], label: 'Next camera' },
      { keys: ['V'], label: 'Spectator spot' },
      { keys: ['Drag'], label: 'Look around · orbit' },
      { keys: ['Wheel'], label: 'Zoom' },
      { keys: ['L'], label: 'Headlights' },
      { keys: ['N'], label: 'Day / night' },
    ],
  },
  {
    title: 'Race & garden',
    rows: [
      { keys: ['M'], label: 'Track editor — draw gates' },
      { keys: ['G'], label: 'Garden designer — paint your own' },
      { keys: ['T'], label: 'Restart lap' },
      { keys: ['P', 'Esc'], label: 'Pause' },
      { keys: ['K'], label: 'Mute' },
      { keys: ['H', 'F1'], label: 'This help' },
      { keys: ['⌫'], label: 'Restore the garden' },
    ],
  },
];

export const GAMEPAD_HELP: HelpRow[] = [
  { keys: ['RT'], label: 'Throttle' },
  { keys: ['LT'], label: 'Brake · reverse' },
  { keys: ['L-stick'], label: 'Steer' },
  { keys: ['A'], label: 'Handbrake' },
  { keys: ['B'], label: 'Reset car' },
  { keys: ['Y'], label: 'Camera' },
  { keys: ['LB'], label: 'Viewpoint' },
  { keys: ['RB'], label: 'Restart lap' },
  { keys: ['X'], label: 'Headlights' },
  { keys: ['R-stick'], label: 'Look around' },
  { keys: ['View'], label: 'Track editor' },
  { keys: ['Menu'], label: 'Pause' },
  { keys: ['D-pad ↑'], label: 'Day / night' },
  { keys: ['D-pad ↓'], label: 'Help' },
];
