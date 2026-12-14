import { circuitById, circuitGarden } from './world/circuits';
import { configureWorld } from './core/config';
import { parseParams } from './core/params';
import { BACK_GARDEN_ID, DEFAULT_GARDEN_ID, GardenStore, newGardenDef, setActiveGarden, type GardenDef } from './world/gardenDef';

// The garden decides the world size, the ground grid and the layout every module is built from, so it is chosen
// here and the game modules are loaded only afterwards (dynamic import below). ?garden=<id> overrides the saved choice.
// Test hook: ?demoGarden=40x30 plays an unsaved oval-on-lawn garden of that size (with two puddles).
const q = new URLSearchParams(location.search);
const urlGarden = q.get('garden');
const gardenId = urlGarden ?? GardenStore.activeId;
const circuit = circuitById(gardenId);
let garden: GardenDef | null = null;
if (circuit) garden = circuitGarden(circuit);
else if (gardenId && gardenId !== BACK_GARDEN_ID) garden = GardenStore.get(gardenId);
if (!garden && gardenId !== BACK_GARDEN_ID) {
  garden = circuitGarden(circuitById(DEFAULT_GARDEN_ID)!);
  if (!urlGarden) GardenStore.activeId = DEFAULT_GARDEN_ID;
}
const demo = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/.exec(q.get('demoGarden') ?? '');
if (demo) {
  garden = newGardenDef('Demo garden', parseFloat(demo[1]), parseFloat(demo[2]));
  garden.id = 'demo';
  garden.puddles = [
    { x: garden.width * 0.3, z: garden.depth * 0.18, rx: 1.4, rz: 0.9, rot: 0.3 },
    { x: -garden.width * 0.32, z: -garden.depth * 0.2, rx: 1.0, rz: 0.8, rot: -0.5 },
  ];
}
if (garden) {
  configureWorld(garden.width, garden.depth);
  setActiveGarden(garden);
}

const container = document.getElementById('app') as HTMLElement;
const loading = document.getElementById('gr-loading');
const { Game } = await import('./game/Game');
const game = new Game(parseParams(location.search));
(window as unknown as { __game: typeof game }).__game = game;
game
  .init(container)
  .then(() => {
    // the first frames are already drawn underneath: fade the loading screen out (tests: at once)
    if (game.params.test) {
      loading?.remove();
      return;
    }
    loading?.classList.add('gr-done');
    setTimeout(() => loading?.remove(), 500);
  })
  .catch((e) => {
    console.error('[main] init failed', e);
    loading?.remove();
    const el = document.createElement('pre');
    el.style.cssText = 'position:absolute;inset:20px;color:#f88;font:13px monospace;white-space:pre-wrap';
    el.textContent = `Garden Racer failed to start:\n${e?.stack ?? e}`;
    container.appendChild(el);
  });
