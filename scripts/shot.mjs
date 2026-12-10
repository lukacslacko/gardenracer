#!/usr/bin/env node
// Headless-Chrome harness: starts a private Vite dev server, loads the game with URL params,
// waits for window.__game.ready, optionally evaluates JS, prints console output, takes screenshots.
//
// Usage:
//   node scripts/shot.mjs [--params "cam=chase&time=night&warp=30&autopilot=figure8"]
//                         [--out shots/foo.png] [--wait 3] [--width 1280] [--height 720]
//                         [--eval "JS expression evaluated in page after wait; result printed as JSON"]
//                         [--eval-file probe.js]  (same, expression read from a file; may return a Promise)
//                         [--shots "cam=chase;cam=cockpit;cam=standing"]  (several screenshots, each applies
//                                       window.__game.applyParams(<params>) then waits --wait seconds)
//                         [--timeout 90]
// Exit code 1 if page errors occurred or ready never became true.
import { createServer } from 'vite';
import puppeteer from 'puppeteer-core';
import { angleBackend, chromePath } from './chrome.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : def;
};
const params = opt('params', '');
const out = opt('out', 'shots/shot.png');
const waitS = parseFloat(opt('wait', '3'));
const width = parseInt(opt('width', '1280'), 10);
const height = parseInt(opt('height', '720'), 10);
const evalFile = opt('eval-file', null);
const evalExpr = evalFile ? fs.readFileSync(path.resolve(process.cwd(), evalFile), 'utf8') : opt('eval', null);
const shots = opt('shots', null);
const timeoutS = parseFloat(opt('timeout', '120'));

const server = await createServer({
  root,
  configFile: path.join(root, 'vite.config.ts'),
  logLevel: 'error',
  server: { port: 0, host: '127.0.0.1', strictPort: false, hmr: false },
});
await server.listen();
const addr = server.httpServer.address();
const base = `http://127.0.0.1:${addr.port}/`;

const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
  args: [
    `--use-angle=${angleBackend()}`,
    '--enable-gpu',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${width},${height}`,
  ],
  defaultViewport: { width, height, deviceScaleFactor: 1 },
});

let failed = false;
const logs = [];
const cleanup = async () => {
  try { await browser.close(); } catch {}
  try { await server.close(); } catch {}
};
const killTimer = setTimeout(async () => {
  console.error(`[shot] TIMEOUT after ${timeoutS}s`);
  for (const l of logs) console.log(l);
  await cleanup();
  process.exit(2);
}, timeoutS * 1000);

try {
  const page = await browser.newPage();
  page.on('console', (m) => {
    const t = m.type();
    const line = `[console.${t}] ${m.text()}`;
    logs.push(line);
    if (t === 'error') failed = true;
  });
  page.on('pageerror', (e) => {
    logs.push(`[pageerror] ${e && e.stack ? e.stack : e}`);
    failed = true;
  });
  page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));

  const url = base + (params ? '?' + params.replace(/^\?/, '') : '');
  console.log(`[shot] loading ${url}`);
  await page.goto(url, { waitUntil: 'load', timeout: timeoutS * 1000 });
  try {
    await page.waitForFunction('window.__game && window.__game.ready === true', {
      timeout: timeoutS * 1000,
      polling: 200,
    });
  } catch (e) {
    console.error('[shot] window.__game.ready never became true');
    failed = true;
  }
  const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
  fs.mkdirSync(path.dirname(path.resolve(root, out)), { recursive: true });

  if (shots) {
    const list = shots.split(';').map((s) => s.trim()).filter(Boolean);
    const ext = path.extname(out) || '.png';
    const stem = out.slice(0, out.length - ext.length);
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      await page.evaluate((pp) => window.__game?.applyParams?.(pp), p);
      await sleep(waitS);
      const file = `${stem}_${i}_${p.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}${ext}`;
      await page.screenshot({ path: path.resolve(root, file) });
      console.log(`[shot] wrote ${file}`);
    }
  } else {
    await sleep(waitS);
  }
  if (evalExpr) {
    try {
      const res = await page.evaluate((src) => {
        // eslint-disable-next-line no-eval
        const v = (0, eval)(src);
        return Promise.resolve(v).then((x) => JSON.stringify(x, null, 1));
      }, evalExpr);
      console.log(`[eval] ${res}`);
    } catch (e) {
      console.log(`[eval-error] ${e}`);
      failed = true;
    }
  }
  if (!shots) {
    await page.screenshot({ path: path.resolve(root, out) });
    console.log(`[shot] wrote ${out}`);
  }
} catch (e) {
  console.error('[shot] error', e);
  failed = true;
}
for (const l of logs) console.log(l);
clearTimeout(killTimer);
await cleanup();
process.exit(failed ? 1 : 0);
