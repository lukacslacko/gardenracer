// Object identities survive moves and deletions so saved gates keep their anchors.
export const SCENERY = {
  bush: 'Bush', rock: 'Rock', apple: 'Apple tree', birch: 'Birch', maple: 'Maple',
  spruce: 'Spruce', oak: 'Oak', lamp: 'Lamp post', shed: 'Shed',
} as const;
export type SceneryKind = keyof typeof SCENERY;
export interface SceneryDef {
  id: string;
  kind: SceneryKind;
  x: number;
  z: number;
  /** Bush or rock radius in metres. Other objects have fixed models. */
  radius?: number;
}

export const MAX_FOLIAGE = 24;
export const isTree = (k: SceneryKind) => k !== 'lamp' && k !== 'bush' && k !== 'rock' && k !== 'shed';

export function sceneryLimit(items: SceneryDef[], k: SceneryKind): string {
  if (k === 'shed' && items.some(o => o.kind === 'shed')) return 'One shed per garden';
  if (k === 'lamp' && items.filter(o => o.kind === 'lamp').length >= 8) return 'Limit of 8 individual lamps';
  if (isTree(k) && items.filter(o => isTree(o.kind)).length >= 10) return 'Limit of 10 trees';
  if ((isTree(k) || k === 'bush') && items.filter(o => isTree(o.kind) || o.kind === 'bush').length >= MAX_FOLIAGE)
    return `Limit of ${MAX_FOLIAGE} trees and bushes`;
  return items.length >= 48 ? 'Limit of 48 objects' : '';
}

export function clampScenery(o: SceneryDef, width: number, depth: number): SceneryDef {
  const { id, kind } = o;
  const radius = kind === 'bush' ? Math.min(1.25, Math.max(0.25, o.radius || 0.6))
    : kind === 'rock' ? Math.min(0.8, Math.max(0.15, o.radius || 0.35)) : undefined;
  const margin = (radius ?? (kind === 'lamp' ? 0.1 : 0.3)) + 0.05;
  const mx = width / 2 - (kind === 'shed' ? 1.85 : margin);
  const mz = depth / 2 - (kind === 'shed' ? 1.65 : margin);
  return { id, kind, x: Math.max(-mx, Math.min(mx, o.x)), z: Math.max(-mz, Math.min(mz, o.z)), radius };
}

export function cleanScenery(raw: unknown, width: number, depth: number): SceneryDef[] {
  const items: SceneryDef[] = [];
  if (!Array.isArray(raw)) return items;
  const ids = new Set<string>();
  for (const o of raw.slice(0, 48)) {
    if (!o || !Object.hasOwn(SCENERY, o.kind) || typeof o.kind !== 'string' ||
        !Number.isFinite(o.x) || !Number.isFinite(o.z) || typeof o.id !== 'string' ||
        !/^[a-z][a-z0-9-]{0,55}$/.test(o.id) || /^(?:cone-|fence)/.test(o.id) || ids.has(o.id)) continue;
    if (sceneryLimit(items, o.kind)) continue;
    items.push(clampScenery({ ...o, radius: Number.isFinite(o.radius) ? o.radius : undefined }, width, depth));
    ids.add(o.id);
  }
  return items;
}
