// Material colour palettes for particles (authored in sRGB, stored as linear floats for instance colours).
import * as THREE from 'three';

export type Palette = Float32Array; // packed linear RGB triples

function pal(hexes: string[]): Palette {
  const out = new Float32Array(hexes.length * 3);
  const c = new THREE.Color();
  hexes.forEach((h, i) => {
    c.set(h); // THREE.Color.set(hex string) converts sRGB -> linear working space
    out[i * 3] = c.r;
    out[i * 3 + 1] = c.g;
    out[i * 3 + 2] = c.b;
  });
  return out;
}

/** dry garden topsoil clods */
export const SOIL = pal(['#7a5f45', '#6b523b', '#86694c', '#5f4834', '#806248', '#54402f', '#8f7356', '#735a42']);
/** dug / flower-bed soil (darker, humus rich) */
export const SOIL_DARK = pal(['#5a4430', '#4f3b2a', '#634b36', '#463527', '#6b523c']);
/** clods with roots and grass on them */
export const SOD = pal(['#5e5a34', '#4e5e2c', '#6a6438', '#587034', '#5f5034']);
/** pea gravel / crushed stone */
export const GRAVEL = pal(['#8e8a84', '#a39a8a', '#7a756f', '#b5ab98', '#8c6f58', '#6b6a68', '#c2b8a6', '#9a8070', '#9c958c', '#7f6a5c']);
export const ROCK = pal(['#7d7b76', '#8a8780', '#6f6d69', '#94918a']);
export const GRASS_CLIP = pal(['#5f9433', '#6fa23a', '#4f842b', '#80a540', '#98a64a', '#46762a', '#679a30', '#a8a858']);
export const LEAF_BUSH = pal(['#2f5a22', '#3b6b2a', '#4a7a30', '#28501c', '#36602a', '#55803a']);
export const LEAF_TREE = pal(['#4a6a2a', '#5a7a32', '#3e5e24', '#6b7f35', '#8a7a2a', '#7a8a3a']);
export const BARK = pal(['#5b4a3a', '#6b5a48', '#4a3c30', '#7a6a58', '#3e342b']);
export const BARK_BIRCH = pal(['#d9d4c8', '#c8c2b5', '#e4e0d6', '#2a2724', '#bdb6a8']);
export const BARK_SPRUCE = pal(['#6a4a35', '#5a3d2b', '#7b5840', '#4b3324']);
export const WOOD = pal(['#9a7a56', '#b08c62', '#a3825c', '#8a6a48']);
/** fine airborne dust (lighter than the soil it comes from: small grains scatter more) */
export const DUST_SOIL = pal(['#b8a588', '#c2ae90', '#ab9a7e', '#c9b89c']);
export const DUST_GRAVEL = pal(['#c2bcae', '#cdc6b6', '#b8b2a5']);
export const DUST_GRASS = pal(['#bab08a', '#b2b08c']);
/**
 * Diffuse albedo of the garden puddle's water thrown up as drops / spray sheets: the suspended silt (and the many
 * air-water interfaces of thin spray) scatter a light muddy tan; the drops are drawn half transparent, and the sky
 * sheen is added in the shader.
 */
export const WATER_MUD = pal(['#9c8a72', '#a8957c', '#8f7e68', '#a3927e']);
/** fine spray mist over the puddle: silty, brownish grey */
export const MIST_MUD = pal(['#8a7c6a', '#7f7262']);

/** Write a random palette entry, value-jittered and multiplied by `dark`, into out[o..o+2]. */
export function pick(p: Palette, rnd: number, jitter: number, dark: number, out: Float32Array, o: number): void {
  const n = p.length / 3;
  const k = Math.min(n - 1, Math.floor(rnd * n)) * 3;
  // reuse the fractional part of the random number for the brightness jitter
  const f = rnd * n - Math.floor(rnd * n);
  const m = dark * (1 + jitter * (f * 2 - 1));
  out[o] = p[k] * m;
  out[o + 1] = p[k + 1] * m;
  out[o + 2] = p[k + 2] * m;
}
