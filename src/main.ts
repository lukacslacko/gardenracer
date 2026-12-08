import { parseParams } from './core/params';
import { Game } from './game/Game';

const container = document.getElementById('app') as HTMLElement;
const game = new Game(parseParams(location.search));
(window as unknown as { __game: Game }).__game = game;
game.init(container).catch((e) => {
  console.error('[main] init failed', e);
  const el = document.createElement('pre');
  el.style.cssText = 'position:absolute;inset:20px;color:#f88;font:13px monospace;white-space:pre-wrap';
  el.textContent = `Garden Racer failed to start:\n${e?.stack ?? e}`;
  container.appendChild(el);
});
