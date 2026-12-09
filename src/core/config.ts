// Global constants shared by every module. Units: metres, seconds, kilograms, radians. Y is up.

/**
 * Garden extents (the fence runs exactly along this rectangle). x = east, z = south.
 * Mutable only through configureWorld(), which main.ts calls BEFORE the game modules are loaded (the chosen garden
 * decides the size). Everything else treats WORLD and GRID as constants.
 */
export const WORLD = {
  minX: -14,
  maxX: 14,
  minZ: -10,
  maxZ: 10,
  width: 28,
  depth: 20,
};

/**
 * Deformable ground grid. Cell (i, j) has its centre at
 *   x = WORLD.minX + (i + 0.5) * GRID.cell,  z = WORLD.minZ + (j + 0.5) * GRID.cell
 * and lives at array index k = j * GRID.nx + i. Textures use the same layout (row j = texture row j,
 * uv = ((x - minX) / width, (z - minZ) / depth), no flipY).
 */
export const GRID = {
  cell: 0.02,
  nx: 1400,
  nz: 1000,
};

/** Set the garden size (m); the ground grid keeps its 2 cm cells. Call before any game module is imported. */
export function configureWorld(width: number, depth: number): void {
  const nx = Math.round(width / GRID.cell);
  const nz = Math.round(depth / GRID.cell);
  const w = nx * GRID.cell;
  const d = nz * GRID.cell;
  WORLD.width = w;
  WORLD.depth = d;
  WORLD.minX = -w / 2;
  WORLD.maxX = w / 2;
  WORLD.minZ = -d / 2;
  WORLD.maxZ = d / 2;
  GRID.nx = nx;
  GRID.nz = nz;
}

/** Fixed simulation tick. Game calls physics.step / ground.tick / lapTimer.tick at this rate. */
export const TICK_HZ = 120;
export const TICK_DT = 1 / TICK_HZ;
export const GRAVITY = 9.81;

/** Normalisation references for the 8-bit surface texture channels. */
export const SURFACE_REF = {
  /** gravel layer thickness that maps to 255 in surfaceTex.G */
  gravel: 0.04,
  /** loose soil thickness that maps to 255 in surfaceTex.B */
  loose: 0.03,
} as const;

export type QualityLevel = 'low' | 'medium' | 'high' | 'ultra';

export interface QualitySettings {
  level: QualityLevel;
  /** cap for renderer pixel ratio */
  pixelRatio: number;
  /** sun/moon shadow map size */
  shadowMapSize: number;
  /** spot-light (lamps, headlights) shadow map size; 0 = spot lights cast no shadows */
  spotShadowMapSize: number;
  /** multiplier on grass blade count (0 disables 3D grass) */
  grassDensity: number;
  /** max live particles (all kinds together) */
  particleBudget: number;
  /** ambient occlusion pass */
  ao: boolean;
  bloom: boolean;
  /** planar reflections on water */
  reflections: boolean;
  antialias: 'none' | 'fxaa' | 'smaa' | 'msaa';
  /** terrain level-of-detail distance multiplier (higher = more detail further away) */
  terrainDetail: number;
}

export const QUALITY_PRESETS: Record<QualityLevel, QualitySettings> = {
  low: {
    level: 'low', pixelRatio: 1, shadowMapSize: 1024, spotShadowMapSize: 0, grassDensity: 0.3,
    particleBudget: 1500, ao: false, bloom: false, reflections: false, antialias: 'fxaa', terrainDetail: 0.6,
  },
  medium: {
    level: 'medium', pixelRatio: 1.25, shadowMapSize: 2048, spotShadowMapSize: 512, grassDensity: 0.6,
    particleBudget: 3000, ao: false, bloom: true, reflections: true, antialias: 'smaa', terrainDetail: 0.8,
  },
  high: {
    level: 'high', pixelRatio: 1.5, shadowMapSize: 4096, spotShadowMapSize: 1024, grassDensity: 1,
    particleBudget: 6000, ao: true, bloom: true, reflections: true, antialias: 'msaa', terrainDetail: 1,
  },
  ultra: {
    level: 'ultra', pixelRatio: 2, shadowMapSize: 4096, spotShadowMapSize: 2048, grassDensity: 1.5,
    particleBudget: 10000, ao: true, bloom: true, reflections: true, antialias: 'msaa', terrainDetail: 1.4,
  },
};
