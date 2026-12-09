// Read-only (for everyone but Lighting) snapshot of the current lighting situation. Lighting writes it every frame;
// RenderPipeline and any module's custom shader may read it (e.g. grass translucency, water specular, particle
// tinting) without needing a reference to Lighting. All colours are linear-sRGB, scene-referred (pre-exposure).
// Owner: lighting-post.
import * as THREE from 'three';

export const renderEnv = {
  /** unit vector TOWARDS the active DirectionalLight (sun by day, moon by night) */
  lightDir: new THREE.Vector3(0, 1, 0),
  /** colour * intensity of the active DirectionalLight (irradiance at normal incidence) */
  lightColor: new THREE.Color(1, 1, 1),
  /** unit vector towards the sun (may be below the horizon) */
  sunDir: new THREE.Vector3(0, 1, 0),
  /** unit vector towards the moon */
  moonDir: new THREE.Vector3(0, -1, 0),
  /** sky irradiance on an upward-facing surface (what an ambient term should use) */
  skyIrradiance: new THREE.Color(0.5, 0.6, 0.8),
  /** irradiance bounced up from the ground (for downward-facing surfaces) */
  groundIrradiance: new THREE.Color(0.1, 0.1, 0.08),
  /** fog / horizon colour */
  fogColor: new THREE.Color(0.6, 0.7, 0.8),
  /** exposure multiplier applied before tone mapping (also renderer.toneMappingExposure) */
  exposure: 1,
  /**
   * scene.environmentIntensity (the environment cube is brightness-normalised). Materials that assign their own
   * `envMap = scene.environment` must set `envMapIntensity = renderEnv.envIntensity` each frame; materials that
   * simply rely on scene.environment get it automatically.
   */
  envIntensity: 1,
  /** 0 = full day, 1 = full night */
  night: 0,
  /** hours 0..24 */
  timeOfDay: 13,
  /**
   * true while a time-of-day transition (N toggle, settings preset) races through the hours: the night factor can
   * change by 1 within a second, so things that react to it with real-time damping or start-up effects (lamp warm-up
   * and flicker) may follow it directly instead
   */
  timeTransition: false,
  /** 0..1 visibility of the sun disk above the horizon (for glare/flares) */
  sunVisible: 1,
  /** bloom threshold in exposed units; lights brighter than this glow */
  bloomThreshold: 1.0,
};

export type RenderEnv = typeof renderEnv;
