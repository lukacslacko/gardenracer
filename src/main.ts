import { parseParams } from './core/params';
import { Game } from './game/Game';

const container = document.getElementById('app') as HTMLElement;
const loading = document.getElementById('gr-loading');
const game = new Game(parseParams(location.search));
(window as unknown as { __game: Game }).__game = game;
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
