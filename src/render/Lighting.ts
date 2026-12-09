// Sky, sun/moon, ambient, environment map, fog, exposure and the day/night cycle. Owner: lighting-post.
//
// Design:
//  * One physically based clear-sky model (Atmosphere.ts) drives everything: the DirectionalLight's colour and
//    intensity (sun transmittance), the sky dome and environment cube (GPU, same model), the hemisphere light, fog
//    colour and the auto-exposure (CPU, same model). Day, golden hour, blue hour and night all fall out of the sun
//    elevation; nothing is keyframed except a few artistic gains.
//  * The single DirectionalLight is the sun by day and the moon by night. The switch happens in twilight when both
//    are ~0, so the direction jump is invisible.
//  * The shadow frustum is fitted tightly (in light space) around the whole garden volume and only changes when the
//    light direction changes -> zero shimmering while driving; 4096 maps give ~7 mm texels over the 28 x 20 m garden.
//  * scene.environment is a PMREM of (sky + clouds + ground + garden-edge silhouettes), regenerated only when the
//    sky changes (rate-limited during transitions, every few seconds for drifting clouds). Its brightness is
//    normalised and restored through scene.environmentIntensity so it stays continuous between regenerations.
import * as THREE from 'three';
import { WORLD } from '../core/config';
import type { QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { clamp, damp, smoothstep } from '../core/math';
import { DEFAULT_ATMOSPHERE, skyRadiance, transmittance, type AtmosphereParams } from './Atmosphere';
import { renderEnv } from './RenderEnv';
import {
  CubeBaker, createDome, createDomeMaterial, createEnvMaterial, createNoiseTexture, createSkyCubeMaterial,
  createSkyUniforms, type SkyUniforms,
} from './Sky';

const DEG = Math.PI / 180;

/** Artistic/physical calibration. All values are linear, scene-referred. */
export interface LightingTuning {
  /** top-of-atmosphere sun irradiance; the DirectionalLight gets this times the atmospheric transmittance */
  sunScale: number;
  /** multiplier on sky radiance (compensates the single-scattering model's missing ground bounce etc.) */
  skyGain: number;
  /** DirectionalLight intensity of a high moon */
  moonLight: number;
  /** moonlit sky brightness relative to the sunlit sky */
  moonSky: number;
  moonTint: [number, number, number];
  /** suburban light-pollution glow near the horizon (radiance) */
  lightPollution: [number, number, number];
  /** airglow / starlight floor (radiance) */
  nightFloor: [number, number, number];
  /** scene.environmentIntensity relative to the physically correct value */
  envGain: number;
  /** extra hemisphere fill relative to the sky irradiance (materials without env, bounce light) */
  hemiGain: number;
  /**
   * Sky fill (environment + hemisphere light together, so their ratio — which the lamp pool decals rely on — stays
   * the same) is raised by up to this share while the sun is within a few degrees of the horizon: the single-
   * scattering sky misses most of the twilight sky's multiple scattering, and without it the garden was darker just
   * before the lamps come on / just after they go off than at full night with the lamps.
   */
  twilightFill: number;
  /**
   * Night readability: horizontal irradiance that moonlight + sky fill should reach from sunset to sunrise (fading in
   * as the sun goes from +3 to -1 deg). When the moon is low (dawn: it sets in the west), not yet the light (civil
   * twilight) or shaded, the sky fill is raised to make up the difference, up to `ambientBoostMax` times.
   * `nightShadowFill` is the minimum sky fill after sunset (the moon shadows, the dark north half of the dirt patch).
   */
  nightFill: number;
  nightShadowFill: number;
  ambientBoostMax: number;
  /**
   * auto-exposure. Daylight: exposure = key * Ev^-adapt (partial adaptation, so dusk stays moody), clamped to
   * [exposureMin, exposureMax]. Night: `nightExposure` under a high moon (Ev = nightEvRef), more when the scene is
   * darker (low moon, blue hour): nightExposure * (Ev / nightEvRef)^-nightAdapt, clamped to
   * [nightExposure, exposureMax]. Day blends into night as the night factor goes 0 -> `nightBlendEnd`.
   * exposureMax sits above nightExposure: in the blue hour (sun just set, moon and lamps not yet the light) the scene
   * is lit by the twilight sky alone and the eye adapts further than at full night.
   */
  exposureKey: number;
  exposureAdapt: number;
  exposureMin: number;
  exposureMax: number;
  /**
   * exposure cap once the garden lamps are on (night factor above ~0.15): twilight adaptation (up to exposureMax)
   * blew the 9 cd lamp pools out to floodlit orange dirt and acid-yellow lawn from 20.4 h and before dawn
   */
  lampExposure: number;
  nightExposure: number;
  nightEvRef: number;
  nightAdapt: number;
  nightBlendEnd: number;
  /** extra exposure compensation in EV stops (user / debug) */
  exposureBias: number;
  /** bloom threshold in exposed units by day (bright sky must not bloom) and at night (lamps, headlights) */
  bloomThreshold: number;
  bloomThresholdNight: number;
  /** ground albedo used for the bounce colour */
  groundAlbedo: [number, number, number];
  /** albedo of the fence / hedge / tree silhouettes in the environment map */
  foliageAlbedo: [number, number, number];
  /** fog density (FogExp2) by day / at night, and the extra haze around sunrise / sunset (share of fogNight) */
  fogDay: number;
  fogNight: number;
  fogGolden: number;
  /**
   * elevation range (degrees) over which the air inside the garden goes from fully shaded (fence, hedges, trees,
   * houses) to fully lit by the sun / moon. Shaded air only in-scatters sky light, so the fog colour falls from the
   * horizon radiance (the asymptote of kilometres of lit air) to the sky in-scatter.
   */
  fogLitElevation: [number, number];
  /** clouds */
  cloudCover: number;
  /** cloud drift (UV units per second in noise space) */
  cloudWind: [number, number];
  atmosphere: AtmosphereParams;
}

export const DEFAULT_TUNING: LightingTuning = {
  sunScale: 3.4,
  skyGain: 2.6,
  moonLight: 0.34,
  moonSky: 0.06,
  // cool but not saturated (hue ~215 deg): a deep blue moon on brown soil, mixed with the amber lamps, read mauve
  moonTint: [0.7, 0.82, 1.0],
  lightPollution: [0.0045, 0.0029, 0.0016],
  nightFloor: [0.00022, 0.0003, 0.00055],
  envGain: 1.0,
  hemiGain: 0.3,
  twilightFill: 0.5,
  nightFill: 0.2,
  nightShadowFill: 0.06,
  ambientBoostMax: 3.5,
  // noon ~1.3, morning ~1.75, dusk ~2.5, blue hour ~3.8, night 3.3: at a low sun most of the garden is in the shade
  // of the fence, hedges and trees, so the "camera" adapts more (0.3 left shaded dusk views murky, half the pixels
  // < 20/255). 1.87 left sunny noon dim and flat (median luma ~60/255, no highlights).
  exposureKey: 2.4,
  exposureAdapt: 0.55,
  exposureMin: 0.3,
  exposureMax: 4.2,
  lampExposure: 3.45,
  nightExposure: 3.3,
  nightEvRef: 0.21,
  nightAdapt: 0.5,
  nightBlendEnd: 0.5,
  exposureBias: 0,
  bloomThreshold: 3.2,
  bloomThresholdNight: 1.5,
  groundAlbedo: [0.13, 0.14, 0.085],
  foliageAlbedo: [0.07, 0.085, 0.05],
  fogDay: 0.0045,
  fogNight: 0.011,
  fogGolden: 0.3,
  fogLitElevation: [2, 22],
  cloudCover: 0.45,
  cloudWind: [0.0016, 0.0007],
  atmosphere: { ...DEFAULT_ATMOSPHERE },
};

// ---- celestial mechanics (simplified): a late-spring day at 47 deg N, garden north = -z ----------------
const LAT = 47 * DEG;
const SUN_DEC = 14 * DEG;
const SOLAR_NOON = 13.35;
/**
 * (almost) full moon: transits ~11.2 h after the sun on the celestial equator, so it rises in the east-south-east
 * around dusk (~18.6 h), is ~39 deg up in the south-south-east at 23 h and sets only after sunrise (~6.5 h). The garden
 * therefore never goes black between moonset and dawn (a waxing gibbous moon set at ~3.5 h, leaving 4-5.5 h unlit).
 */
const MOON_LAG_H = 11.2;
const MOON_DEC = 0 * DEG;

/** samples of the pacing table of a time-of-day transition */
const ANIM_STEPS = 96;

/** how setTimeOfDay animates: the shorter way round the clock (may run backwards) or always forward */
export type TimePath = 'shortest' | 'forward';

const wrapHours = (h: number): number => ((h % 24) + 24) % 24;

function celestialDir(hours: number, noon: number, dec: number, out: THREE.Vector3): THREE.Vector3 {
  const H = (hours - noon) * 15 * DEG;
  const sl = Math.sin(LAT), cl = Math.cos(LAT), sd = Math.sin(dec), cd = Math.cos(dec);
  const east = -cd * Math.sin(H);
  const north = cl * sd - sl * cd * Math.cos(H);
  const up = sl * sd + cl * cd * Math.cos(H);
  return out.set(east, up, -north).normalize();
}

const _el = new THREE.Vector3();
/** sun elevation (radians) at a time of day */
function sunElevationAt(hours: number): number {
  return Math.asin(celestialDir(hours, SOLAR_NOON, SUN_DEC, _el).y);
}

// ---- garden volume for shadow fitting ------------------------------------------------------------
const RECV_MIN = new THREE.Vector3(WORLD.minX - 1, -0.4, WORLD.minZ - 1);
const RECV_MAX = new THREE.Vector3(WORLD.maxX + 1, 10, WORLD.maxZ + 1);
/** how far beyond the receivers (towards the light) casters are still captured (m) */
const CASTER_EXTENT = 30;

// ---- sky quadrature (CPU) -------------------------------------------------------------------------
interface SkySample { x: number; y: number; z: number; w: number; ring: number; az: number }
const RING_EDGES = [0, 6, 16, 32, 56, 90].map((d) => d * DEG);
const AZ_N = 8;
const SKY_SAMPLES: SkySample[] = (() => {
  const s: SkySample[] = [];
  for (let r = 0; r + 1 < RING_EDGES.length; r++) {
    const e0 = RING_EDGES[r], e1 = RING_EDGES[r + 1];
    const ec = r === 0 ? 2.5 * DEG : 0.5 * (e0 + e1);
    const dOmega = ((2 * Math.PI) / AZ_N) * (Math.sin(e1) - Math.sin(e0));
    for (let a = 0; a < AZ_N; a++) {
      const az = ((a + 0.5) / AZ_N) * 2 * Math.PI;
      const ce = Math.cos(ec);
      // az measured from north (-z) towards east (+x)
      s.push({ x: Math.sin(az) * ce, y: Math.sin(ec), z: -Math.cos(az) * ce, w: dOmega * Math.sin(0.5 * (e0 + e1)), ring: r, az });
    }
  }
  return s;
})();

const _rgb = [0, 0, 0];
const _rgb2 = [0, 0, 0];
const _e = [0, 0, 0];
const _me = [0, 0, 0];
const _v = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _fwd = new THREE.Vector3();

const _hz = [0, 0, 0];
const _hzSun = [0, 0, 0];
const _sunPart = [0, 0, 0];

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** horizon radiance seen in a view direction: azimuth mean blended with the two nearest sectors (55 % directional) */
function horizonInView(h: Float32Array, i0: number, i1: number, t: number, out: number[]): void {
  const k = 0.55;
  for (let c = 0; c < 3; c++) {
    let m = 0;
    for (let i = 0; i < AZ_N; i++) m += h[i * 3 + c];
    out[c] = ((1 - k) * m) / AZ_N + k * (h[i0 * 3 + c] * (1 - t) + h[i1 * 3 + c] * t);
  }
}

export class Lighting {
  /** the single directional light: sun by day, moon by night (never removed — see ARCHITECTURE.md) */
  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  /** 0 = full day, 1 = full night */
  night = 0;
  /** hours 0..24 */
  timeOfDay = 13;
  /** automatic time progression in game-hours per real second (0 = frozen) */
  timeScale = 0;
  /** transition duration of setTimeOfDay(…, false) in seconds (paths through the twilight take up to 35 % longer) */
  transitionSeconds = 3;
  /** pacing weight of a transition: an hour of twilight takes (1 + this) times the real time of an hour of day */
  transitionDwell = 7;
  readonly tuning: LightingTuning = structuredClone(DEFAULT_TUNING);
  readonly fog: THREE.FogExp2;
  readonly skyUniforms: SkyUniforms;
  readonly dome: THREE.Mesh;
  /** true while the directional light is the moon */
  moonIsLight = false;
  /** current sky fill multiplier on the environment + hemisphere light (1 by day; see LightingTuning.twilightFill) */
  ambientBoost = 1;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly quality: QualitySettings;
  private readonly skyBaker: CubeBaker;
  private readonly envBaker: CubeBaker;
  private readonly skyMat: THREE.ShaderMaterial;
  private readonly envMat: THREE.ShaderMaterial;
  private readonly pmrem: THREE.PMREMGenerator;
  private pmremTarget: THREE.WebGLCubeRenderTarget | null = null;

  /** running transition: start hour, signed length (h), progress 0..1, duration (s) */
  private anim: { from: number; delta: number; t: number; dur: number } | null = null;
  /**
   * cumulative share of the transition's real time spent up to sample i of the path (0..1, ANIM_STEPS + 1 entries):
   * time-lapse pacing that lingers in the twilight (see startAnim)
   */
  private readonly animCost = new Float32Array(ANIM_STEPS + 1);
  /** day-cycle time (hours) accumulated but not yet applied (see update) */
  private pendingHours = 0;
  private skyDirty = true;
  private envDirty = true;
  private envAge = 1e9;
  private cloudEnvAge = 0;
  private exposureTarget = 1;
  private curExposure = 1;
  private lastNightEmitted = -1;
  private elapsed = 0;
  /** horizon (fog) radiance per azimuth sector, linear RGB (all sources), and the part scattered from the sun */
  private readonly horizon = new Float32Array(AZ_N * 3);
  private readonly horizonSun = new Float32Array(AZ_N * 3);
  /** in-scatter of shaded garden air (sky + ground light only), linear RGB */
  private readonly fogShade = new THREE.Color();
  /** fraction of the garden air lit by the sun / by the moon */
  private fogLitSun = 1;
  private fogLitRest = 1;
  private readonly skyIrr = new THREE.Color();
  private readonly groundIrr = new THREE.Color();
  private skyIrrLum = 1;
  private envBakeLum = 1;
  private fogDensityTarget = 0.006;
  private readonly sunDir = new THREE.Vector3();
  private readonly moonDir = new THREE.Vector3();
  private readonly lastLightDir = new THREE.Vector3(0, -1, 0);
  /** sun direction / light state at the last environment bake (re-bake only when the sky really changed) */
  private readonly envSunDir = new THREE.Vector3(0, -2, 0);
  private envMoonIsLight = false;
  private envNight = -1;
  /** debug timings (ms) of the last sky / env bakes */
  readonly timings = { skyBake: 0, envBake: 0, cpuState: 0 };

  constructor(private readonly scene: THREE.Scene, renderer: THREE.WebGLRenderer, quality: QualitySettings) {
    this.renderer = renderer;
    this.quality = quality;

    // ---- lights
    this.sun = new THREE.DirectionalLight(0xffffff, 3);
    this.sun.name = 'sun/moon';
    this.sun.castShadow = true;
    const sh = this.sun.shadow;
    sh.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
    sh.camera.near = 1;
    sh.camera.far = 120;
    sh.radius = quality.level === 'low' ? 1 : 1.6;
    sh.intensity = 1;
    scene.add(this.sun, this.sun.target);
    this.hemi = new THREE.HemisphereLight(0xbfd8ff, 0x4a3a28, 0.5);
    this.hemi.name = 'sky/ground';
    scene.add(this.hemi);

    // ---- sky
    const noise = createNoiseTexture(128);
    this.skyUniforms = createSkyUniforms(noise);
    const skySize = quality.level === 'low' ? 64 : 128;
    const cubeOpts = { type: THREE.HalfFloatType, generateMipmaps: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, depthBuffer: false, colorSpace: THREE.LinearSRGBColorSpace } as const;
    const skyRT = new THREE.WebGLCubeRenderTarget(skySize, cubeOpts);
    skyRT.texture.name = 'sky.cube';
    const envRT = new THREE.WebGLCubeRenderTarget(quality.level === 'low' ? 64 : 128, cubeOpts);
    envRT.texture.name = 'sky.envSource';
    this.skyBaker = new CubeBaker(skyRT);
    this.envBaker = new CubeBaker(envRT);
    this.skyUniforms.uSkyCube.value = skyRT.texture;
    this.skyMat = createSkyCubeMaterial(this.skyUniforms);
    this.envMat = createEnvMaterial(this.skyUniforms);
    this.dome = createDome(createDomeMaterial(this.skyUniforms));
    scene.add(this.dome);
    scene.background = null;
    this.pmrem = new THREE.PMREMGenerator(renderer);

    this.fog = new THREE.FogExp2(0xb8c8d8, 0.006);
    scene.fog = this.fog;

    this.applyAtmosphereUniforms();
    this.applyHours(this.timeOfDay);
    this.bakeSky();
    this.bakeEnv();
    this.curExposure = this.exposureTarget;
    this.applyExposure();
  }

  // ---- public API ---------------------------------------------------------------------------------

  /**
   * hours 0..24. instant=false animates smoothly over about `transitionSeconds` (a little longer, lingering in the
   * twilight, when the path crosses sunset / sunrise). `path` 'shortest' (default: the settings presets) runs the
   * clock backwards when that is shorter, so Day -> Morning never passes through a night; 'forward' always runs it
   * forward (the N day/night toggle: a real sunset / sunrise).
   */
  setTimeOfDay(hours: number, instant = false, path: TimePath = 'shortest'): void {
    const h = ((hours % 24) + 24) % 24;
    this.pendingHours = 0;
    if (instant) {
      this.anim = null;
      renderEnv.timeTransition = false;
      this.applyHours(h);
      this.bakeSky();
      this.bakeEnv();
      this.curExposure = this.exposureTarget;
      this.applyExposure();
      this.fog.density = this.fogDensityTarget;
      this.emitNight(true);
      return;
    }
    let delta = (((h - this.timeOfDay) % 24) + 24) % 24;
    if (path === 'shortest' && delta > 12) delta -= 24;
    if (Math.abs(delta) < 1e-4) return;
    this.startAnim(this.timeOfDay, delta);
  }

  toggleDayNight(): void {
    const target = this.anim ? wrapHours(this.anim.from + this.anim.delta) : this.timeOfDay;
    const isNightish = this.anim ? this.nightAt(target) > 0.5 : this.night > 0.5;
    this.setTimeOfDay(isNightish ? 13 : 23, false, 'forward');
  }

  /** true while a setTimeOfDay(…, false) transition runs */
  get transitioning(): boolean {
    return this.anim !== null;
  }

  /** unit vector towards the active directional light */
  get lightDirection(): THREE.Vector3 {
    return renderEnv.lightDir;
  }

  /** current exposure multiplier (auto exposure * bias) */
  get exposure(): number {
    return renderEnv.exposure;
  }

  /** Exposure compensation in EV stops on top of the automatic exposure (e.g. a settings slider). */
  setExposureBias(ev: number): void {
    this.tuning.exposureBias = clamp(ev, -4, 4);
  }

  /** Automatic time progression in game-hours per real second (0 = frozen, 0.05 = a 24 h cycle in 8 min). */
  setTimeScale(hoursPerSecond: number): void {
    this.timeScale = hoursPerSecond;
  }

  setCloudCover(v: number): void {
    this.tuning.cloudCover = clamp(v, 0, 1);
    this.skyUniforms.uCloudCover.value = this.tuning.cloudCover;
    this.envDirty = true;
  }

  /** Re-apply tuning after changing `tuning` fields at runtime (debug / integrator). */
  refresh(): void {
    this.applyAtmosphereUniforms();
    this.applyHours(this.timeOfDay);
    this.bakeSky();
    this.bakeEnv();
    this.curExposure = this.exposureTarget;
    this.applyExposure();
  }

  /** focus: point the shadow frustum should cover best (usually the car) */
  update(dt: number, _focus: THREE.Vector3, camera: THREE.Camera): void {
    this.elapsed += dt;
    const u = this.skyUniforms;
    u.uTime.value = this.elapsed;

    // time of day
    if (this.anim) {
      const a = this.anim;
      a.t += dt / Math.max(a.dur, 0.01);
      const s = a.t >= 1 ? 1 : this.animPathAt(smoothstep(0, 1, a.t));
      this.applyHours(wrapHours(a.from + a.delta * s));
      if (a.t >= 1) {
        this.anim = null;
        renderEnv.timeTransition = false;
        this.envAge = 1e9; // force a final env refresh
      }
    } else if (this.timeScale !== 0 && dt > 0) {
      // automatic day cycle: recompute (CPU quadrature + sky cube re-bake) only once the sun has moved ~0.02 deg
      // instead of every frame; steps that small are invisible in shadows and sky
      this.pendingHours += this.timeScale * dt;
      if (Math.abs(this.pendingHours) >= 1 / 720) {
        this.applyHours((((this.timeOfDay + this.pendingHours) % 24) + 24) % 24);
        this.pendingHours = 0;
      }
    }

    // clouds drift
    const w = this.tuning.cloudWind;
    u.uCloudOffset.value.x += w[0] * dt;
    u.uCloudOffset.value.y += w[1] * dt;
    this.cloudEnvAge += dt;
    if (this.tuning.cloudCover > 0.01 && this.cloudEnvAge > 8) this.envDirty = true;

    if (this.skyDirty) this.bakeSky();
    this.envAge += dt;
    const transitioning = this.anim !== null || this.timeScale !== 0;
    const minInterval = transitioning ? (this.quality.level === 'low' ? 0.5 : 0.25) : 0;
    if (this.envDirty && this.envAge >= minInterval) this.bakeEnv();

    // exposure (smooth eye adaptation) + fog
    this.curExposure += (this.exposureTarget - this.curExposure) * damp(this.anim ? 8 : 3, dt);
    this.applyExposure();
    this.fog.density += (this.fogDensityTarget - this.fog.density) * damp(2, dt);
    this.scene.environmentIntensity = this.tuning.envGain * this.skyIrrLum * this.ambientBoost;
    renderEnv.envIntensity = this.scene.environmentIntensity;

    // fog colour: the horizon radiance in the view direction (warm towards a low sun) is what kilometres of LIT air
    // converge to. The garden is only ~30 m across and at a low sun / moon its air is in the shade of the fence,
    // hedges, trees and houses, where it only in-scatters sky light. So the lit fraction of the air contributes the
    // horizon radiance and the shaded rest the sky in-scatter (otherwise dusk paints a bright sepia veil, ~100x the
    // radiance of the shaded garden, over everything 10 m away).
    camera.getWorldDirection(_fwd);
    let az = Math.atan2(_fwd.x, -_fwd.z);
    if (az < 0) az += 2 * Math.PI;
    const f = (az / (2 * Math.PI)) * AZ_N - 0.5;
    const i0 = ((Math.floor(f) % AZ_N) + AZ_N) % AZ_N;
    const i1 = (i0 + 1) % AZ_N;
    const t = f - Math.floor(f);
    horizonInView(this.horizon, i0, i1, t, _hz);
    horizonInView(this.horizonSun, i0, i1, t, _hzSun);
    const ls = this.fogLitSun, lr = this.fogLitRest;
    const sumAll = lum(_hz[0], _hz[1], _hz[2]);
    const sumSun = lum(_hzSun[0], _hzSun[1], _hzSun[2]);
    // radiance-weighted lit fraction (continuous through the sun -> moon hand-over)
    const lit = sumAll > 1e-9 ? clamp((ls * sumSun + lr * (sumAll - sumSun)) / sumAll, 0, 1) : lr;
    const sh = this.fogShade;
    this.fog.color.setRGB(
      ls * _hzSun[0] + lr * (_hz[0] - _hzSun[0]) + (1 - lit) * sh.r,
      ls * _hzSun[1] + lr * (_hz[1] - _hzSun[1]) + (1 - lit) * sh.g,
      ls * _hzSun[2] + lr * (_hz[2] - _hzSun[2]) + (1 - lit) * sh.b,
    );
    renderEnv.fogColor.copy(this.fog.color);

    this.emitNight(false);
  }

  // ---- internals ------------------------------------------------------------------------------------

  private nightAt(hours: number): number {
    return smoothstep(4 * DEG, -10 * DEG, sunElevationAt(hours));
  }

  /**
   * Start a transition of `delta` hours (signed). Time-lapse pacing: the clock slows down while the sun is within a
   * few degrees of the horizon. There the sky darkens / brightens fast while the garden lamps warm up (and the eye
   * adapts) in real time; racing through it made the garden go darker than both day and night for a moment before
   * the lamps caught up (N at noon dipped to a third of the night brightness).
   */
  private startAnim(from: number, delta: number): void {
    const c = this.animCost;
    const n = ANIM_STEPS;
    const W = this.transitionDwell;
    c[0] = 0;
    let acc = 0;
    for (let i = 1; i <= n; i++) {
      const el = sunElevationAt(wrapHours(from + (delta * (i - 0.5)) / n));
      acc += (1 + W * smoothstep(8 * DEG, 3 * DEG, el) * smoothstep(-10 * DEG, -3 * DEG, el)) / n;
      c[i] = acc;
    }
    for (let i = 1; i <= n; i++) c[i] /= acc;
    // a path through the twilight takes a little longer (acc = mean pacing weight; 1 without twilight)
    const dur = this.transitionSeconds * Math.min(1 + 0.12 * (acc - 1), 1.35);
    this.anim = { from, delta, t: 0, dur };
    renderEnv.timeTransition = true;
  }

  /** share of the path's hours reached after share `s` of the transition time (inverse of animCost) */
  private animPathAt(s: number): number {
    const c = this.animCost;
    const n = ANIM_STEPS;
    let lo = 0, hi = n;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (c[mid] <= s) lo = mid;
      else hi = mid;
    }
    const span = c[hi] - c[lo];
    return (lo + (span > 1e-9 ? (s - c[lo]) / span : 0)) / n;
  }

  private emitNight(force: boolean): void {
    if (force || Math.abs(this.night - this.lastNightEmitted) > 0.02 || ((this.night === 0 || this.night === 1) && this.night !== this.lastNightEmitted)) {
      this.lastNightEmitted = this.night;
      bus.emit('nightChanged', { night: this.night });
    }
  }

  private applyAtmosphereUniforms(): void {
    const u = this.skyUniforms;
    const a = this.tuning.atmosphere;
    u.uTurbidity.value = a.turbidity;
    u.uMieG.value = a.mieG;
    u.uMultiScatter.value = a.multiScatter;
    u.uObserverAlt.value = a.observerAlt;
    u.uCloudCover.value = this.tuning.cloudCover;
  }

  private applyExposure(): void {
    const e = this.curExposure * Math.pow(2, this.tuning.exposureBias);
    this.renderer.toneMappingExposure = e;
    renderEnv.exposure = e;
  }

  /** CPU sky radiance (sun + moon + glow) for a direction; `sunOut` receives the sun's share alone. */
  private skyAt(x: number, y: number, z: number, sunE: number[], moonE: number[], out: number[], sunOut: number[]): void {
    out[0] = out[1] = out[2] = 0;
    const a = this.tuning.atmosphere;
    const yy = Math.max(y, 0.0015);
    if (sunE[0] + sunE[1] + sunE[2] > 0) skyRadiance(x, yy, z, this.sunDir.x, this.sunDir.y, this.sunDir.z, sunE, a, out);
    sunOut[0] = out[0];
    sunOut[1] = out[1];
    sunOut[2] = out[2];
    if (moonE[0] + moonE[1] + moonE[2] > 0) skyRadiance(x, yy, z, this.moonDir.x, this.moonDir.y, this.moonDir.z, moonE, a, out);
    const tu = this.tuning;
    const az = Math.atan2(x, -z);
    const lp = (0.55 + 0.45 * Math.cos(az - 2.3)) * Math.exp(-yy * 9);
    const fl = 0.6 + 0.4 * (1 - yy);
    for (let c = 0; c < 3; c++) out[c] += tu.lightPollution[c] * lp + tu.nightFloor[c] * fl;
  }

  /** Recompute the whole lighting state for a time of day (no GPU work; marks the sky for re-baking). */
  private applyHours(hours: number): void {
    const t0 = performance.now();
    this.timeOfDay = hours;
    const tu = this.tuning;
    const atm = tu.atmosphere;
    const u = this.skyUniforms;
    celestialDir(hours, SOLAR_NOON, SUN_DEC, this.sunDir);
    celestialDir(hours, SOLAR_NOON + MOON_LAG_H, MOON_DEC, this.moonDir);
    const sunEl = Math.asin(this.sunDir.y);
    const moonEl = Math.asin(this.moonDir.y);

    // --- sun light: transmittance through the atmosphere, faded as the disk sets behind the horizon
    transmittance(atm.observerAlt, this.sunDir.y, atm.turbidity, _rgb);
    const sunFade = smoothstep(-1.2 * DEG, 2.0 * DEG, sunEl);
    const sunR = tu.sunScale * _rgb[0] * sunFade, sunG = tu.sunScale * _rgb[1] * sunFade, sunB = tu.sunScale * _rgb[2] * sunFade;
    const sunI = lum(sunR, sunG, sunB);
    // --- moon light (once the sun has set)
    transmittance(atm.observerAlt, Math.max(this.moonDir.y, 0), atm.turbidity, _rgb2);
    // (the moon takes over just after sunset: gated later, the blue hour had neither sun nor moon and the garden went
    // darker than at midnight)
    const moonFade = smoothstep(0 * DEG, 10 * DEG, moonEl) * smoothstep(-0.5 * DEG, -4 * DEG, sunEl);
    const mt = tu.moonTint;
    const moonTL = lum(_rgb2[0], _rgb2[1], _rgb2[2]);
    const moonI = tu.moonLight * moonFade * Math.pow(moonTL, 0.5);

    this.moonIsLight = moonI > sunI;
    const L = this.moonIsLight ? this.moonDir : this.sunDir;
    if (this.moonIsLight) this.sun.color.setRGB(mt[0], mt[1], mt[2]).multiplyScalar(1 / lum(mt[0], mt[1], mt[2]));
    else if (sunI > 1e-6) this.sun.color.setRGB(sunR / sunI, sunG / sunI, sunB / sunI);
    this.sun.intensity = this.moonIsLight ? moonI : sunI;
    const lightI = this.sun.intensity;
    this.sun.shadow.autoUpdate = lightI > 0.002;
    // shadows soften a little at night / low sun (atmospheric blur), sharpen at noon
    const lowSun = 1 - smoothstep(5 * DEG, 25 * DEG, this.moonIsLight ? moonEl : sunEl);
    this.sun.shadow.radius = (this.quality.level === 'low' ? 1 : 1.5) + (this.moonIsLight ? 1.0 : 0.6 * lowSun);
    renderEnv.lightDir.copy(L);
    renderEnv.lightColor.copy(this.sun.color).multiplyScalar(lightI);
    renderEnv.sunDir.copy(this.sunDir);
    renderEnv.moonDir.copy(this.moonDir);
    renderEnv.sunVisible = sunFade;
    renderEnv.timeOfDay = hours;

    // --- sky uniforms (GPU model)
    u.uSunDir.value.copy(this.sunDir);
    u.uMoonDir.value.copy(this.moonDir);
    u.uLightDir.value.copy(L);
    const se = tu.sunScale * tu.skyGain;
    _e[0] = _e[1] = _e[2] = se;
    u.uSunE.value.set(se, se, se);
    const moonSkyVis = smoothstep(-2 * DEG, 6 * DEG, moonEl);
    const me = se * tu.moonSky * moonSkyVis;
    u.uMoonE.value.set(me * mt[0], me * mt[1], me * mt[2]);
    const moonE = _me;
    moonE[0] = me * mt[0];
    moonE[1] = me * mt[1];
    moonE[2] = me * mt[2];
    u.uLightPollution.value.set(tu.lightPollution[0], tu.lightPollution[1], tu.lightPollution[2]);
    u.uNightFloor.value.set(tu.nightFloor[0], tu.nightFloor[1], tu.nightFloor[2]);

    // sun disk radiance: transmitted irradiance spread over the (slightly enlarged) disk, clamped for fp16/bloom
    const sunRad = 0.32 * DEG;
    u.uSunCos.value = Math.cos(sunRad);
    const omega = Math.PI * sunRad * sunRad;
    const diskK = Math.min(1 / omega, 2500 / Math.max(tu.sunScale, 1e-3)) * smoothstep(-0.6 * DEG, 0.3 * DEG, sunEl);
    u.uSunDisk.value.set(tu.sunScale * _rgb[0] * diskK, tu.sunScale * _rgb[1] * diskK, tu.sunScale * _rgb[2] * diskK);
    // moon disk: bright highlands just below white at night exposure (so the maria read and the bloom only adds a
    // soft glow; 1.15 clipped it to a featureless white dot), faint by day
    const moonRad = 0.62 * DEG;
    u.uMoonCos.value = Math.cos(moonRad);
    const md = (0.3 + 0.32 * smoothstep(4 * DEG, -10 * DEG, sunEl)) * smoothstep(-1 * DEG, 1 * DEG, moonEl);
    u.uMoonDisk.value.set(md * (0.85 + 0.15 * _rgb2[0]), md * (0.85 + 0.15 * _rgb2[1]), md * (0.82 + 0.18 * _rgb2[2]));
    u.uStars.value = smoothstep(-3 * DEG, -13 * DEG, sunEl);

    // --- CPU sky quadrature: irradiance, horizon colours
    let ir = 0, ig = 0, ib = 0;
    this.horizon.fill(0);
    this.horizonSun.fill(0);
    for (let si = 0; si < SKY_SAMPLES.length; si++) {
      const s = SKY_SAMPLES[si];
      this.skyAt(s.x, s.y, s.z, _e, moonE, _rgb, _sunPart);
      ir += _rgb[0] * s.w;
      ig += _rgb[1] * s.w;
      ib += _rgb[2] * s.w;
      if (s.ring === 0) {
        const a = Math.floor((s.az / (2 * Math.PI)) * AZ_N) % AZ_N;
        for (let c = 0; c < 3; c++) {
          this.horizon[a * 3 + c] = _rgb[c];
          this.horizonSun[a * 3 + c] = _sunPart[c];
        }
      }
    }
    this.skyIrr.setRGB(ir, ig, ib);
    this.skyIrrLum = Math.max(lum(ir, ig, ib), 1e-6);
    renderEnv.skyIrradiance.copy(this.skyIrr);

    // ground bounce: albedo * (direct on horizontal (some of it shaded) + sky)
    const ga = tu.groundAlbedo;
    const dirH = Math.max(L.y, 0) * 0.85;
    const lc = this.sun.color;
    const gr = ga[0] * (lightI * lc.r * dirH + ir);
    const gg = ga[1] * (lightI * lc.g * dirH + ig);
    const gb = ga[2] * (lightI * lc.b * dirH + ib);
    this.groundIrr.setRGB(gr, gg, gb);
    renderEnv.groundIrradiance.copy(this.groundIrr);
    u.uGround.value.set(gr / Math.PI, gg / Math.PI, gb / Math.PI);
    const fa = tu.foliageAlbedo;
    u.uSilhouette.value.set((fa[0] * (ir * 0.55 + gr * 0.4)) / Math.PI, (fa[1] * (ig * 0.55 + gg * 0.4)) / Math.PI, (fa[2] * (ib * 0.55 + gb * 0.4)) / Math.PI);
    const cosL = Math.sqrt(Math.max(0, 1 - L.y * L.y));
    u.uSilhouetteLit.value.set((fa[0] * lightI * lc.r * cosL) / Math.PI, (fa[1] * lightI * lc.g * cosL) / Math.PI, (fa[2] * lightI * lc.b * cosL) / Math.PI);
    // haze below the horizon on the dome: average horizon radiance, darkened
    let hr = 0, hg = 0, hb = 0;
    for (let i = 0; i < AZ_N; i++) {
      hr += this.horizon[i * 3];
      hg += this.horizon[i * 3 + 1];
      hb += this.horizon[i * 3 + 2];
    }
    u.uHorizonHaze.value.set(hr / AZ_N, hg / AZ_N, hb / AZ_N).multiplyScalar(0.6).add(_v.set(gr, gg, gb).multiplyScalar(0.4 / Math.PI));

    // clouds: lit by the sun at 1.6 km (still lit a little after sunset -> pink undersides), moon, sky ambient
    transmittance(1.6, this.sunDir.y, atm.turbidity, _rgb);
    const cs = tu.sunScale * smoothstep(-3.5 * DEG, 0.5 * DEG, sunEl);
    u.uCloudSun.value.set(_rgb[0] * cs, _rgb[1] * cs, _rgb[2] * cs);
    const cm = tu.moonLight * smoothstep(0, 8 * DEG, moonEl) * 0.8;
    u.uCloudMoon.value.set(cm * mt[0], cm * mt[1], cm * mt[2]);
    u.uCloudAmbient.value.set(ir, ig, ib).multiplyScalar(0.33).add(_v.set(gr, gg, gb).multiplyScalar(0.12));

    // night factor (drives lamps / headlights in other modules)
    this.night = smoothstep(4 * DEG, -10 * DEG, sunEl);
    renderEnv.night = this.night;

    // sky fill boost (environment and hemisphere light scaled together, see LightingTuning.twilightFill / nightFill)
    const il = this.skyIrrLum;
    const fillK = Math.max(tu.envGain + tu.hemiGain, 1e-3) * il;
    // (from a sun at 12 deg: at dusk / early morning most of the garden is already in the shade of the fence, hedges
    // and houses and lit by the sky alone; the shaded dirt was crushed to featureless dark chocolate)
    let boost = 1 + tu.twilightFill * smoothstep(12 * DEG, 3 * DEG, sunEl) * smoothstep(-10 * DEG, -3 * DEG, sunEl);
    // from sunset on, moon + sky light should not fall below the night level: in civil twilight the real sky is far
    // brighter than a moonlit night (the model's single-scattering sky at -3 deg was a quarter of it)
    const afterSunset = smoothstep(3 * DEG, -1 * DEG, sunEl);
    const moonH = this.moonIsLight ? lightI * Math.max(L.y, 0) : 0;
    boost = Math.max(boost, (tu.nightShadowFill * afterSunset) / fillK, (tu.nightFill * afterSunset - moonH) / fillK);
    this.ambientBoost = Math.min(boost, Math.max(tu.ambientBoostMax, 1));
    renderEnv.skyIrradiance.multiplyScalar(this.ambientBoost);

    // hemisphere light: physically the env map already provides sky light; this is extra bounce/fill
    this.hemi.color.setRGB(ir / il, ig / il, ib / il);
    this.hemi.groundColor.setRGB(gr / il, gg / il, gb / il);
    this.hemi.intensity = tu.hemiGain * il * this.ambientBoost;

    // exposure: partial adaptation to the scene illuminance (vertical + horizontal mix). The sky fill boost is left
    // out on purpose: it lifts the twilight / night instead of being adapted away.
    const Ev = lightI * (0.3 + 0.7 * Math.max(L.y, 0)) + il;
    const Evc = Math.max(Ev, 1e-5);
    const dayExp = clamp(tu.exposureKey * Math.pow(Evc, -tu.exposureAdapt), tu.exposureMin, tu.exposureMax);
    const nightExp = clamp(tu.nightExposure * Math.pow(Evc / tu.nightEvRef, -tu.nightAdapt), tu.nightExposure, Math.max(tu.exposureMax, tu.nightExposure));
    const adapted = dayExp + (nightExp - dayExp) * smoothstep(0, Math.max(tu.nightBlendEnd, 1e-3), this.night);
    // once the lamps are on (they switch on between night 0.05 and 0.13) the eye adapts to them, not to the dark sky
    const lampCap = tu.exposureMax + (tu.lampExposure - tu.exposureMax) * smoothstep(0.03, 0.15, this.night);
    this.exposureTarget = Math.min(adapted, lampCap);
    renderEnv.bloomThreshold = tu.bloomThreshold + (tu.bloomThresholdNight - tu.bloomThreshold) * this.night;

    // fog: thicker haze at night and around sunrise/sunset
    const golden = 1 - smoothstep(4 * DEG, 18 * DEG, Math.abs(sunEl));
    this.fogDensityTarget = tu.fogDay + (tu.fogNight - tu.fogDay) * Math.max(this.night, tu.fogGolden * golden);
    // fog colour inputs (see update): shaded air in-scatters the sky + ground light (isotropic: E / 2pi from the
    // two hemispheres), lit air converges to the horizon radiance
    const k2pi = 1 / (2 * Math.PI);
    this.fogShade.setRGB((ir + gr) * k2pi, (ig + gg) * k2pi, (ib + gb) * k2pi);
    const fle = tu.fogLitElevation;
    this.fogLitSun = smoothstep(fle[0] * DEG, fle[1] * DEG, sunEl);
    // the rest of the horizon radiance is moonlight (+ the town glow, which reaches the garden air only as sky light)
    this.fogLitRest = smoothstep(fle[0] * DEG, fle[1] * DEG, moonEl);

    // shadows: re-fit only when the light direction changed
    // (quantised: a slowly progressing day cycle refits in ~0.02 deg steps instead of swimming every frame)
    if (L.distanceToSquared(this.lastLightDir) > 1.2e-7) {
      this.lastLightDir.copy(L);
      this.fitShadow(L);
    }
    this.skyDirty = true;
    if (this.sunDir.distanceToSquared(this.envSunDir) > 2e-5 || this.moonIsLight !== this.envMoonIsLight || Math.abs(this.night - this.envNight) > 0.01) {
      this.envDirty = true;
    }
    this.timings.cpuState = performance.now() - t0;
  }

  /** Fit the orthographic shadow frustum tightly around the garden volume as seen from the light. */
  private fitShadow(L: THREE.Vector3): void {
    const D = 80;
    this.sun.target.position.set(0, 0, 0);
    this.sun.position.copy(L).multiplyScalar(D);
    this.sun.updateMatrixWorld();
    this.sun.target.updateMatrixWorld();
    // same basis as Object3D.lookAt for a camera at P looking at the origin with up = +Y
    _x.crossVectors(_up, L);
    if (_x.lengthSq() < 1e-8) _x.set(1, 0, 0);
    _x.normalize();
    _y.crossVectors(L, _x).normalize();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minD = Infinity, maxD = -Infinity;
    for (let i = 0; i < 8; i++) {
      _v.set(i & 1 ? RECV_MAX.x : RECV_MIN.x, i & 2 ? RECV_MAX.y : RECV_MIN.y, i & 4 ? RECV_MAX.z : RECV_MIN.z);
      _v.sub(this.sun.position);
      const lx = _v.dot(_x), ly = _v.dot(_y), d = -_v.dot(L);
      if (lx < minX) minX = lx;
      if (lx > maxX) maxX = lx;
      if (ly < minY) minY = ly;
      if (ly > maxY) maxY = ly;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
    const size = this.quality.shadowMapSize;
    const texel = Math.max(maxX - minX, maxY - minY) / size;
    const pad = texel * 4;
    const cam = this.sun.shadow.camera;
    cam.left = minX - pad;
    cam.right = maxX + pad;
    cam.bottom = minY - pad;
    cam.top = maxY + pad;
    cam.near = Math.max(0.5, minD - CASTER_EXTENT);
    cam.far = maxD + 1;
    cam.updateProjectionMatrix();
    // bias: depth bias ~ half a texel; normal offset ~ (filter radius + 1) texels (offset along the normal acts as
    // n / sin(elevation) of depth bias, so it scales with grazing light automatically)
    const range = cam.far - cam.near;
    const texelX = (cam.right - cam.left) / size;
    this.sun.shadow.bias = -(0.6 * texelX) / range;
    this.sun.shadow.normalBias = texelX * (this.sun.shadow.radius + 1.3);
  }

  private bakeSky(): void {
    const t0 = performance.now();
    this.skyBaker.bake(this.renderer, this.skyMat);
    this.skyDirty = false;
    this.timings.skyBake = performance.now() - t0;
  }

  private bakeEnv(): void {
    const t0 = performance.now();
    this.envBakeLum = this.skyIrrLum;
    this.skyUniforms.uEnvScale.value = 1 / this.envBakeLum;
    this.envBaker.bake(this.renderer, this.envMat);
    const src = this.envBaker.target.texture;
    if (this.pmremTarget === null) {
      this.pmremTarget = this.pmrem.fromCubemap(src);
      this.scene.environment = this.pmremTarget.texture;
    } else {
      this.pmrem.fromCubemap(src, this.pmremTarget);
    }
    this.scene.environmentIntensity = this.tuning.envGain * this.skyIrrLum * this.ambientBoost;
    renderEnv.envIntensity = this.scene.environmentIntensity;
    this.envDirty = false;
    this.envSunDir.copy(this.sunDir);
    this.envMoonIsLight = this.moonIsLight;
    this.envNight = this.night;
    this.envAge = 0;
    this.cloudEnvAge = 0;
    this.timings.envBake = performance.now() - t0;
  }
}
