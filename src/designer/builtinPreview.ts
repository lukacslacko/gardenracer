// Static illustration of the built-in back garden for the designer's preview card. The coordinates are a copy of
// the authored layout (src/world/layout.ts) — deliberately not imported: the designer must not depend on the game's
// layout module (it is built from the garden chosen at page load).

import type { TrackDef } from '../core/types';
import type { CircuitDesign } from '../world/circuits';
import type { Grid } from './paintOps';
import { renderThumb } from './surfaces';

const TREES: Array<[number, number, number, string]> = [
  // x, z, canopy radius, colour
  [-9, -4.5, 3.4, '#3f6b2c'],
  [5.5, -5.5, 1.8, '#6c9440'],
  [-5, 5, 2.2, '#4f7d33'],
  [12, 6.5, 1.7, '#2f5228'],
  [1.5, -2, 1.5, '#5e8a3a'],
];
const BUSHES: Array<[number, number, number]> = [
  [-12.6, -8.6, 0.9], [-6.0, -9.1, 0.8], [0.5, -9.2, 0.7], [-13.0, 1.0, 1.0], [13.0, 2.5, 0.9], [8.5, 9.1, 1.0], [-3.5, 1.5, 0.6], [4.8, 6.3, 0.7],
];
const LAMPS: Array<[number, number]> = [[-2.8, 7.2], [-2.3, -1.4], [8.2, 0.2], [-7.0, -0.5], [-11.5, 4.0], [3.5, -7.5]];
const ROCKS: Array<[number, number, number]> = [[2.8, 4.6, 0.35], [-8.0, 2.5, 0.45], [9.5, 3.5, 0.3]];
const PATH: Array<[number, number]> = [[-2.0, 10.2], [-2.1, 7.5], [-0.8, 5.2], [1.8, 3.6], [5.5, 1.6], [8.6, -1.2], [10.4, -4.2], [11.0, -6.3]];

const f = (n: number) => n.toFixed(2);

/** SVG markup of the back garden (28 x 20 m, world coordinates, +z down). `prefix` keeps element ids unique per copy. */
export function backGardenSvg(prefix = 'gdbg'): string {
  const parts: string[] = [];
  parts.push(`<svg viewBox="-14.9 -10.9 29.8 21.8" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Map of the back garden">
  <defs>
    <pattern id="${prefix}-lawn" width="1.8" height="20" patternUnits="userSpaceOnUse" x="-14" y="-10">
      <rect width="0.9" height="20" fill="#5c8f3d"/><rect x="0.9" width="0.9" height="20" fill="#548635"/>
    </pattern>
    <radialGradient id="${prefix}-dirt"><stop offset="0.75" stop-color="#7c5d40"/><stop offset="1" stop-color="#7c5d40" stop-opacity="0"/></radialGradient>
    <radialGradient id="${prefix}-glow"><stop offset="0" stop-color="#ffde96" stop-opacity="0.45"/><stop offset="1" stop-color="#ffde96" stop-opacity="0"/></radialGradient>
    <radialGradient id="${prefix}-jump"><stop offset="0" stop-color="#a1805c"/><stop offset="1" stop-color="#7c5d40"/></radialGradient>
    <filter id="${prefix}-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.35" dy="0.45" stdDeviation="0.25" flood-color="#000" flood-opacity="0.45"/></filter>
  </defs>
  <rect x="-14.45" y="-10.45" width="28.9" height="20.9" fill="#8a6a47" rx="0.15"/>
  <rect x="-14" y="-10" width="28" height="20" fill="url(#${prefix}-lawn)"/>`);
  // flower bed, veg patch, gravel area + path, dirt patch, jump, puddle
  parts.push(`<rect x="-13.8" y="-9.95" width="20.8" height="1.45" fill="#6e5038"/>`);
  for (let x = -13.4; x < 6.8; x += 0.7) {
    const c = ['#e86b8c', '#f2c94c', '#c58cf0', '#ffffff'][Math.round((x + 14) * 3) % 4];
    parts.push(`<circle cx="${f(x)}" cy="${f(-9.2 + ((Math.round(x * 10) % 3) - 1) * 0.3)}" r="0.16" fill="${c}"/>`);
  }
  parts.push(`<rect x="6.5" y="5" width="4" height="3.5" fill="#6f533a"/>`);
  for (let z = 5.25; z < 8.5; z += 0.5) parts.push(`<rect x="6.6" y="${f(z - 0.1)}" width="3.8" height="0.2" fill="#8c6c4b"/>`);
  parts.push(`<rect x="-13.7" y="6.3" width="5.1" height="3.4" fill="#b8b09f"/>`);
  parts.push(`<polyline points="${PATH.map(([x, z]) => `${x},${z}`).join(' ')}" fill="none" stroke="#b5ad9b" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>`);
  parts.push(`<ellipse cx="-4" cy="-4" rx="5.2" ry="3.6" fill="url(#${prefix}-dirt)"/>`);
  parts.push(`<ellipse cx="-1.8" cy="-3.2" rx="1.2" ry="0.9" fill="url(#${prefix}-jump)"/>`);
  parts.push(`<g transform="translate(-5.6 -5.9) rotate(${f((0.4 * 180) / Math.PI)})"><ellipse rx="1.4" ry="0.9" fill="#4a3a2a" opacity="0.6"/><ellipse rx="1.1" ry="0.7" fill="#4d6b7c"/><ellipse cx="-0.3" cy="-0.2" rx="0.5" ry="0.25" fill="#c9dbe4" opacity="0.35"/></g>`);
  // garden gate
  parts.push(`<rect x="-3" y="10" width="2" height="0.45" fill="#b08a5e"/>`);
  // lamp glows
  for (const [x, z] of LAMPS) parts.push(`<circle cx="${x}" cy="${z}" r="2.6" fill="url(#${prefix}-glow)"/>`);
  // shed
  parts.push(`<g filter="url(#${prefix}-sh)"><rect x="10" y="-9.2" width="3.2" height="2.8" fill="#7a4f2e"/><path d="M10 -7.8 H13.2" stroke="#5a3820" stroke-width="0.12"/>`);
  for (let x = 10.2; x < 13.2; x += 0.4) parts.push(`<path d="M${f(x)} -9.2 V-6.4" stroke="#6a4427" stroke-width="0.05"/>`);
  parts.push(`</g>`);
  // rocks, bushes, trees, lamps
  for (const [x, z, r] of ROCKS) parts.push(`<circle cx="${x}" cy="${z}" r="${r}" fill="#9a968c" filter="url(#${prefix}-sh)"/>`);
  for (const [x, z, r] of BUSHES) parts.push(`<circle cx="${x}" cy="${z}" r="${r}" fill="#4c7a34" filter="url(#${prefix}-sh)"/><circle cx="${f(x - r * 0.25)}" cy="${f(z - r * 0.25)}" r="${f(r * 0.5)}" fill="#6a9a48" opacity="0.6"/>`);
  for (const [x, z, r, c] of TREES) {
    parts.push(`<g filter="url(#${prefix}-sh)"><circle cx="${x}" cy="${z}" r="${r}" fill="${c}" opacity="0.94"/></g>`);
    parts.push(`<circle cx="${f(x - r * 0.28)}" cy="${f(z - r * 0.28)}" r="${f(r * 0.55)}" fill="#ffffff" opacity="0.08"/>`);
  }
  for (const [x, z] of LAMPS) parts.push(`<circle cx="${x}" cy="${z}" r="0.22" fill="#2a2a27" stroke="#fff" stroke-width="0.06"/><circle cx="${x}" cy="${z}" r="0.11" fill="#ffd77a"/>`);
  parts.push(`</svg>`);
  return parts.join('');
}

export const BACK_GARDEN_INFO = {
  name: 'Back garden',
  width: 28,
  depth: 20,
  blurb: 'The original garden: a mown lawn with a dirt patch, a jump and a puddle, a gravel path to the shed, flower beds, a vegetable patch, five trees and six lamp posts.',
  features: [
    ['Trees', 'oak, birch, apple, spruce, maple'],
    ['Lamp posts', '6 — lit for night riding'],
    ['Shed', 'in the north-east corner'],
    ['Jump', 'a mound in the dirt patch'],
    ['Puddle', 'next to the jump'],
    ['Bushes & rocks', '8 bushes, 3 rocks'],
  ] as Array<[string, string]>,
};

/** Render the actual painted surface and forward gates, even while a different garden is loaded. */
export function circuitPreview(c: CircuitDesign, grid: Grid, track: TrackDef): HTMLCanvasElement {
  const scale = 30;
  const cv = renderThumb(grid, [c.pool], c.width * scale, c.depth * scale);
  const ctx = cv.getContext('2d')!;
  ctx.translate(cv.width / 2, cv.height / 2);
  ctx.scale(scale, scale);
  function dot(x: number, z: number, radius: number, fill: string) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(x, z, radius, 0, 2 * Math.PI);
    ctx.fill();
  }
  for (const [x, z, r] of c.rocks) {
    dot(x + 0.06, z + 0.08, r, '#443d34');
    dot(x, z, r, '#bcb5a4');
  }
  for (const [x, z, r] of c.bushes) {
    dot(x, z, r, '#344b24');
    dot(x - 0.05, z - 0.07, 0.85 * r, '#71933d');
  }
  c.trees.forEach(([x, z], i) => {
    dot(x + 0.14, z + 0.2, 1.08, '#16231480');
    dot(x, z, 1.02, '#254322');
    for (let j = 0; j < 7; j++) {
      const a = j * Math.PI * 2 / 7;
      dot(x - 0.05 + 0.56 * Math.cos(a), z - 0.1 + 0.56 * Math.sin(a), 0.46, ['#528831', '#85ac50', '#649735', '#32673e'][i]);
    }
    dot(x - 0.14, z - 0.18, 0.58, '#efffa529');
  });
  track.gates.forEach(({ a, b }, i) => {
    ctx.save();
    ctx.translate((a.x + b.x) / 2, (a.z + b.z) / 2);
    ctx.rotate(Math.atan2(b.z - a.z, b.x - a.x) + Math.PI / 2);
    const r = Math.hypot(b.z - a.z, b.x - a.x) / 2;
    if (i === 0) {
      const size = r / 8;
      for (let j = -8; j < 8; j++) for (let k = 0; k < 2; k++) {
        ctx.fillStyle = (j + k) % 2 ? '#232720' : '#fff';
        ctx.fillRect((k - 1) * size, j * size, size, size);
      }
    } else {
      ctx.fillStyle = '#fff7dbd0';
      ctx.fillRect(-0.04, -r, 0.08, 2 * r);
    }
    for (const y of [r, -r]) dot(0, y, 0.105, i === 0 ? '#ffcc43' : '#fff');
    ctx.beginPath();
    ctx.moveTo(0.3, -0.21);
    ctx.lineTo(0.68, 0);
    ctx.lineTo(0.3, 0.21);
    ctx.strokeStyle = '#432a1d';
    ctx.lineWidth = 0.11;
    ctx.stroke();
    ctx.restore();
  });
  cv.setAttribute('aria-label', c.name + ' forward route');
  return cv;
}
