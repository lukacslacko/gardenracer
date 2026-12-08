// State shared between Input (writer) and CameraRig (reader) without wiring through Game.
// Owner: camera-input-hud.

/** Analog "look" input from the gamepad right stick, -1..1 each (x + = right, y + = up). */
export const lookInput = { x: 0, y: 0 };
