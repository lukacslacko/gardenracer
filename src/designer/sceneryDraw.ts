import type { SceneryDef } from '../world/scenery';

const leaf = { apple: '#57913f', birch: '#93b454', maple: '#699936', spruce: '#326648', oak: '#52732c' };

function radius(o: SceneryDef): number {
  return o.radius ?? (o.kind === 'lamp' ? 0.21 : o.kind === 'shed' ? 2.12 : 1.02);
}

export function pickObject(items: SceneryDef[], x: number, z: number, scale: number): number {
  let best = -1, nearest = Infinity;
  items.forEach((o, i) => {
    const dx = x - o.x, dz = z - o.z, d = Math.hypot(dx, dz);
    const hit = o.kind === 'shed' ? Math.abs(dx) <= 1.6 && Math.abs(dz) <= 1.4 : d <= Math.max(radius(o), 7 / scale);
    if (hit && d <= nearest) { best = i; nearest = d; }
  });
  return best;
}

/** Draw with the canvas origin at the garden centre, scaled to world metres. */
export function drawScenery(ctx: CanvasRenderingContext2D, items: SceneryDef[], selected = -1): void {
  function dot(x: number, z: number, r: number, fill: string) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(x, z, r, 0, Math.PI * 2);
    ctx.fill();
  }
  for (const o of items) {
    const { x, z, kind } = o, r = radius(o);
    if (kind === 'shed') {
      ctx.fillStyle = '#473328';
      ctx.fillRect(x - 1.6, z - 1.4, 3.2, 2.8);
      ctx.fillStyle = '#84644b';
      ctx.fillRect(x - 1.53, z - 1.33, 3.06, 1.3);
      ctx.fillStyle = '#694833';
      ctx.fillRect(x - 1.53, z + 0.04, 3.06, 1.29);
    } else if (kind === 'lamp') {
      dot(x, z, r, '#222926');
      dot(x, z, 0.14, '#ffdc93');
    } else if (kind === 'rock') {
      dot(x + 0.05, z + 0.06, r, '#443d34');
      dot(x, z, r, '#bcb5a4');
      dot(x - r * 0.2, z - r * 0.25, r * 0.6, '#cec9ba');
    } else if (kind === 'bush') {
      dot(x, z, r, '#344b24');
      dot(x - r * 0.07, z - r * 0.1, r * 0.85, '#79a144');
    } else {
      dot(x + 0.14, z + 0.2, 1.08, '#16231480');
      dot(x, z, r, '#254322');
      for (let j = 0; j < 7; j++) {
        const a = j * Math.PI * 2 / 7;
        dot(x - 0.05 + 0.56 * Math.cos(a), z - 0.1 + 0.56 * Math.sin(a), 0.46, leaf[kind]);
      }
      dot(x - 0.14, z - 0.18, 0.58, '#efffa529');
      dot(x, z, 0.14, '#1c341b80');
    }
  }
  const o = items[selected];
  if (!o) return;
  const r = radius(o);
  ctx.beginPath();
  if (o.kind === 'shed') ctx.rect(o.x - 1.7, o.z - 1.5, 3.4, 3);
  else ctx.arc(o.x, o.z, r + 0.12, 0, Math.PI * 2);
  ctx.strokeStyle = '#252513';
  ctx.lineWidth = 0.21;
  ctx.stroke();
  ctx.strokeStyle = '#ffd64a';
  ctx.lineWidth = 0.12;
  ctx.stroke();
}
