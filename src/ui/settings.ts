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
  /**
   * throttle end-point (like a transmitter's EPA): forward throttle is scaled to this (0.6 / 0.8 / 1), keyboard and
   * gamepad alike
   */
  throttleLimit: number;
  /**
   * keyboard traction assist: on/off keys can't feather the throttle, so it is trimmed while steering hard at low
   * speed, on wheelspin in a turn and when the tail slides
   */
  tractionAssist: boolean;
  /** show the best-lap ghost car */
  showGhost: boolean;
  /** driver / bumper cam: filter the car's pitch and roll chatter (the view stays level-ish, steering stays direct) */
  stableCockpit: boolean;
}

const KEY = 'gardenracer.settings.v1';

export const THROTTLE_LIMITS = [0.6, 0.8, 1] as const;

/**
 * New players start at an 80 % throttle end-point: full power from the start line reached ~35 km/h and the west fence
 * within 1.7 s of the first key press. The garden never lets the car reach top speed anyway; what 80 % mainly does
 * is soften the launch. Saved profiles keep their own value (Settings → Throttle limit; the help card mentions it).
 */
const DEFAULTS: UserSettings = {
  steerSpeed: 1, cameraShake: true, showFps: false, units: 'kmh', throttleLimit: 0.8, tractionAssist: true, showGhost: true,
  stableCockpit: true,
};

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
      if (typeof v.throttleLimit === 'number' && Number.isFinite(v.throttleLimit)) s.throttleLimit = Math.min(1, Math.max(0.6, v.throttleLimit));
      if (typeof v.tractionAssist === 'boolean') s.tractionAssist = v.tractionAssist;
      if (typeof v.showGhost === 'boolean') s.showGhost = v.showGhost;
      if (typeof v.stableCockpit === 'boolean') s.stableCockpit = v.stableCockpit;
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
