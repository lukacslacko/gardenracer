// Hooks between Input (keyboard / gamepad) and the HUD's modal UI, so Escape closes dialogs before it pauses,
// destructive actions ask for confirmation, and gamepad buttons can drive menus — without extra Game wiring.
// Owner: camera-input-hud.

export interface ConfirmRequest {
  title: string;
  text: string;
  ok: string;
  cancel?: string;
  danger?: boolean;
  onOk: () => void;
}

export interface UiBridge {
  /**
   * Offered every non-typing keydown first. Return true if the UI consumed it (Input then ignores it).
   * Driving keys may be observed (e.g. to dismiss the start-up help) and should return false.
   */
  onKey: ((e: KeyboardEvent) => boolean) | null;
  /** Ask the player to confirm (e.g. restoring the garden). Falls back to running onOk when no HUD exists. */
  confirm: ((req: ConfirmRequest) => void) | null;
  /** Gamepad menu navigation: 'ok' (A), 'back' (B). Return true if a menu consumed it. */
  onPadMenu: ((b: 'ok' | 'back') => boolean) | null;
  /** true while a HUD modal (help, settings, confirm) is open */
  modalOpen: () => boolean;
  /** a gamepad was connected / disconnected (HUD shows its bindings) */
  gamepadName: string | null;
}

export const uiBridge: UiBridge = {
  onKey: null,
  confirm: null,
  onPadMenu: null,
  modalOpen: () => false,
  gamepadName: null,
};

export function requestConfirm(req: ConfirmRequest): void {
  if (uiBridge.confirm) uiBridge.confirm(req);
  else req.onOk();
}
