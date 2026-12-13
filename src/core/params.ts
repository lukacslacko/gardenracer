// URL parameters (also used by the headless test harness, scripts/shot.mjs).
import type { QualityLevel } from './config';

export type CameraMode = 'chase' | 'cockpit' | 'standing' | 'orbit' | 'top';

export interface GameParams {
  /** initial camera mode */
  cam: CameraMode | null;
  /** 'day' | 'dusk' | 'night' | hour number as string */
  time: string | null;
  /** 'off' | 'circle' | 'figure8' | 'track' | 'wander' */
  autopilot: string | null;
  /** autopilot target speed (m/s) */
  apSpeed: number;
  /** simulate this many seconds instantly at startup (with autopilot if set) */
  warp: number;
  quality: QualityLevel | null;
  /** start from a pristine garden (ignore persisted ground state) */
  fresh: boolean;
  /** never persist ground state */
  nosave: boolean;
  /** test mode: implies fresh, nosave, muted audio, help hidden */
  test: boolean;
  hud: boolean;
  /** open the track editor at start */
  editor: boolean;
  /** spawn override [x, z, yaw] */
  spawn: [number, number, number] | null;
  pause: boolean;
  debug: boolean;
  /** standing viewpoint index for cam=standing */
  view: number | null;
}

export function parseParams(search: string): GameParams {
  const q = new URLSearchParams(search);
  const num = (k: string, d: number) => {
    const v = q.get(k);
    const n = v === null ? NaN : parseFloat(v);
    return Number.isFinite(n) ? n : d;
  };
  const bool = (k: string, d = false) => {
    const v = q.get(k);
    if (v === null) return d;
    return v === '' || v === '1' || v === 'true' || v === 'yes';
  };
  const test = bool('test');
  const spawnS = q.get('spawn');
  let spawn: [number, number, number] | null = null;
  if (spawnS) {
    const p = spawnS.split(',').map(parseFloat);
    if (p.length >= 2 && p.every(Number.isFinite)) spawn = [p[0], p[1], p[2] ?? 0];
  }
  const cam = q.get('cam') as CameraMode | null;
  const quality = q.get('quality') as QualityLevel | null;
  return {
    cam: cam && ['chase', 'cockpit', 'standing', 'orbit', 'top'].includes(cam) ? cam : null,
    time: q.get('time'),
    autopilot: q.get('autopilot'),
    apSpeed: num('apSpeed', 6),
    warp: num('warp', 0),
    quality: quality && ['low', 'medium', 'high', 'ultra'].includes(quality) ? quality : null,
    fresh: bool('fresh', test),
    nosave: bool('nosave', test),
    test,
    hud: bool('hud', true),
    editor: bool('editor') || q.get('editor') === 'design',
    spawn,
    pause: bool('pause'),
    debug: bool('debug'),
    view: q.has('view') ? num('view', 0) : null,
  };
}
