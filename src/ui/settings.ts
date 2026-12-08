// Player preferences owned by the HUD/input/camera module (persisted in localStorage, safe when storage is
// unavailable). Owner: camera-input-hud.

export interface UserSettings {
  /** keyboard steering speed multiplier (0.6 .. 1.6) */
  steerSpeed: number;
  /** camera shake on impacts / landings */
  cameraShake: boolean;
  /** show the frame-rate readout */
  showFps: boolean;
  units: 'kmh' | 'mph';
}

const KEY = 'gardenracer.settings.v1';

const DEFAULTS: UserSettings = { steerSpeed: 1, cameraShake: true, showFps: false, units: 'kmh' };

function load(): UserSettings {
  const s: UserSettings = { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<UserSettings>;
      if (typeof v.steerSpeed === 'number' && Number.isFinite(v.steerSpeed)) s.steerSpeed = Math.min(1.6, Math.max(0.6, v.steerSpeed));
      if (typeof v.cameraShake === 'boolean') s.cameraShake = v.cameraShake;
      if (typeof v.showFps === 'boolean') s.showFps = v.showFps;
      if (v.units === 'kmh' || v.units === 'mph') s.units = v.units;
    }
  } catch {
    /* ignore */
  }
  return s;
}

/** Live settings object (mutate, then call saveSettings()). */
export const settings: UserSettings = load();

export function saveSettings(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
}

/** One-shot flags (e.g. "help already shown once"). */
export function getFlag(name: string): boolean {
  try {
    return localStorage.getItem(`gardenracer.flag.${name}`) === '1';
  } catch {
    return false;
  }
}

export function setFlag(name: string): void {
  try {
    localStorage.setItem(`gardenracer.flag.${name}`, '1');
  } catch {
    /* ignore */
  }
}
