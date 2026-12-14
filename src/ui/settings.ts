// Player preferences owned by the HUD/input/camera module (persisted in localStorage, safe when storage is
// unavailable). Owner: camera-input-hud.

export interface UserSettings {
  /** keyboard steering speed multiplier (0.6 .. 1.6) */
  steerSpeed: number;
  /** camera shake on impacts / landings */
  cameraShake: boolean;
  /** gamepad vibration strength on impacts and hard landings, 0 (off) .. 1 */
  rumble: number;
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
  /** show the next-gate pointer (badge over / arrow towards the next gate): handy on new tracks */
  showGatePointer: boolean;
  showMinimap: boolean;
  sound: boolean;
  /** driver / bumper cam: filter the car's pitch and roll chatter (the view stays level-ish, steering stays direct) */
  stableCockpit: boolean;
  /** car setup: top speed (km/h, 10..75) — the ESC limits the motor's free speed */
  carTopSpeed: number;
  /** car setup: acceleration 0.15..1 (motor torque / current limit and a softer throttle ramp) */
  carAccel: number;
  /** car setup: turning speed 0.2..1 (steering servo speed and keyboard steering build-up) */
  carTurning: number;
  /** car setup: steering lock 0.5..1 (maximum wheel angle; less = wider, calmer turns) */
  carLock: number;
  /** AI opponents racing round the active track (0 = none) */
  opponents: number;
  /** their driving skill 0 (beginner) .. 1 (ace) */
  aiSkill: number;
  /** their car compared to the player's (same setup scaled in top speed, torque and grip): 0.7 .. 1.3 */
  aiCar: number;
}

export const OPPONENT_LIMITS = { opponents: [0, 5], aiSkill: [0, 1], aiCar: [0.7, 1.3] } as const;

export interface CarSetup {
  carTopSpeed: number;
  carAccel: number;
  carTurning: number;
  carLock: number;
}

export const CAR_LIMITS = {
  carTopSpeed: [10, 75], carAccel: [0.15, 1], carTurning: [0.2, 1], carLock: [0.5, 1],
} as const satisfies Record<keyof CarSetup, readonly [number, number]>;

const DEFAULT_CAR: CarSetup = { carTopSpeed: 20, carAccel: 0.5, carTurning: 1, carLock: 1 };

/** One-click car setups (the sliders fine-tune from there). */
export const CAR_PRESETS: ReadonlyArray<{ name: string; setup: CarSetup }> = [
  { name: 'Easy', setup: { carTopSpeed: 22, carAccel: 0.35, carTurning: 0.45, carLock: 0.75 } },
  { name: 'Relaxed', setup: { carTopSpeed: 35, carAccel: 0.55, carTurning: 0.65, carLock: 0.85 } },
  { name: 'Sport', setup: { carTopSpeed: 55, carAccel: 0.85, carTurning: 0.9, carLock: 1 } },
  { name: 'Full', setup: { carTopSpeed: 75, carAccel: 1, carTurning: 1, carLock: 1 } },
  { name: '20 km/h', setup: DEFAULT_CAR },
];

const KEY = 'gardenracer.settings.v1';

export const THROTTLE_LIMITS = [0.6, 0.8, 1] as const;

/** Start with the 20 km/h keyboard setup. Saved tuning takes precedence. */
const DEFAULTS: UserSettings = {
  steerSpeed: 1, cameraShake: true, rumble: 1, showFps: false, units: 'kmh', throttleLimit: 1, tractionAssist: true, showGhost: true, showGatePointer: false, showMinimap: true, sound: false,
  stableCockpit: true, ...DEFAULT_CAR, opponents: 3, aiSkill: 1, aiCar: 1,
};

function load(): UserSettings {
  const s: UserSettings = { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<UserSettings>;
      if (typeof v.steerSpeed === 'number' && Number.isFinite(v.steerSpeed)) s.steerSpeed = Math.min(1.6, Math.max(0.6, v.steerSpeed));
      if (typeof v.cameraShake === 'boolean') s.cameraShake = v.cameraShake;
      if (typeof v.rumble === 'number' && Number.isFinite(v.rumble)) s.rumble = Math.min(1, Math.max(0, v.rumble));
      if (typeof v.showFps === 'boolean') s.showFps = v.showFps;
      if (v.units === 'kmh' || v.units === 'mph') s.units = v.units;
      // the old throttle end-point (0.6 / 0.8 / 1) became the car setup's top speed + acceleration
      if (typeof v.throttleLimit === 'number' && Number.isFinite(v.throttleLimit) && v.carTopSpeed === undefined) {
        s.carTopSpeed = Math.round(73 * Math.min(1, Math.max(0.6, v.throttleLimit)));
      }
      for (const k of Object.keys(CAR_LIMITS) as Array<keyof CarSetup>) {
        const val = v[k];
        if (typeof val === 'number' && Number.isFinite(val)) s[k] = Math.min(CAR_LIMITS[k][1], Math.max(CAR_LIMITS[k][0], val));
      }
      if (typeof v.tractionAssist === 'boolean') s.tractionAssist = v.tractionAssist;
      if (typeof v.showGhost === 'boolean') s.showGhost = v.showGhost;
      if (typeof v.sound === 'boolean') s.sound = v.sound;
      if (typeof v.showMinimap === 'boolean') s.showMinimap = v.showMinimap;
      if (typeof v.showGatePointer === 'boolean') s.showGatePointer = v.showGatePointer;
      if (typeof v.stableCockpit === 'boolean') s.stableCockpit = v.stableCockpit;
      for (const k of Object.keys(OPPONENT_LIMITS) as Array<keyof typeof OPPONENT_LIMITS>) {
        const val = v[k];
        if (typeof val === 'number' && Number.isFinite(val)) s[k] = Math.min(OPPONENT_LIMITS[k][1], Math.max(OPPONENT_LIMITS[k][0], val));
      }
      s.opponents = Math.round(s.opponents);
    }
  } catch {
    /* ignore */
  }
  return s;
}

/** Live settings object (mutate, then call saveSettings()). */
export const settings: UserSettings = load();

/** bumped on every saveSettings() (Game re-applies the car setup when it changes) */
export const settingsMeta = { version: 0 };

export function saveSettings(): void {
  settingsMeta.version++;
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
