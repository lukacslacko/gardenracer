#!/usr/bin/env node
// Ground-sim probe harness (owner: ground-sim). Like shot.mjs, but evaluates a JS FILE in the page after injecting
// helper functions (scripts/ground-probe-lib.js → window.__gp), prints the JSON result and saves any images the
// script returns as { images: { name: dataURL } } into --img-dir.
//
//   node scripts/ground-probe.mjs --params "test=1&pause=1" --script probe.js --img-dir shots/ground-sim [--shot out.png]
//   node scripts/ground-probe.mjs --params "test=1&pause=1" --script scripts/ground-selftest.js   (exit 1 on failure)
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
const params = opt('params', 'test=1&pause=1');
const scriptFile = opt('script', null);
const imgDir = opt('img-dir', path.join(root, 'shots/ground-sim'));
const shot = opt('shot', null);
const waitS = parseFloat(opt('wait', '1'));
const timeoutS = parseFloat(opt('timeout', '240'));
const width = parseInt(opt('width', '1280'), 10);
const height = parseInt(opt('height', '720'), 10);

const lib = fs.readFileSync(path.join(root, 'scripts/ground-probe-lib.js'), 'utf8');
const body = scriptFile ? fs.readFileSync(path.resolve(scriptFile), 'utf8') : 'null';

const server = await createServer({
  root,
  configFile: path.join(root, 'vite.config.ts'),
  logLevel: 'error',
  server: { port: 0, host: '127.0.0.1', strictPort: false, hmr: false },
});
await server.listen();
const base = `http://127.0.0.1:${server.httpServer.address().port}/`;
const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
  args: [`--use-angle=${angleBackend()}`, '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl', '--no-first-run',
    '--no-default-browser-check', `--window-size=${width},${height}`],
  defaultViewport: { width, height, deviceScaleFactor: 1 },
});
let failed = false;
const logs = [];
const killTimer = setTimeout(async () => {
  console.error('[probe] TIMEOUT');
  for (const l of logs) console.log(l);
  try { await browser.close(); } catch {}
  process.exit(2);
}, timeoutS * 1000);
try {
  const page = await browser.newPage();
  page.on('console', (m) => {
    const t = m.type();
    logs.push(`[console.${t}] ${m.text()}`);
    if (t === 'error') failed = true;
  });
  page.on('pageerror', (e) => {
    logs.push(`[pageerror] ${e?.stack ?? e}`);
    failed = true;
  });
  await page.goto(base + '?' + params, { waitUntil: 'load', timeout: timeoutS * 1000 });
  await page.waitForFunction('window.__game && window.__game.ready === true', { timeout: timeoutS * 1000, polling: 200 });
  await new Promise((r) => setTimeout(r, waitS * 1000));
  await page.evaluate(lib);
  const res = await page.evaluate(async (src) => {
    const v = await (0, eval)(src);
    return JSON.stringify(v ?? null);
  }, body);
  const obj = JSON.parse(res);
  if (obj && obj.images) {
    fs.mkdirSync(imgDir, { recursive: true });
    for (const [name, url] of Object.entries(obj.images)) {
      const b64 = String(url).replace(/^data:image\/png;base64,/, '');
      const file = path.join(imgDir, name.endsWith('.png') ? name : name + '.png');
      fs.writeFileSync(file, Buffer.from(b64, 'base64'));
      console.log(`[probe] wrote ${file}`);
    }
    delete obj.images;
  }
  console.log('[result] ' + JSON.stringify(obj, null, 1));
  if (obj && obj.ok === false) failed = true;
  if (shot) {
    await new Promise((r) => setTimeout(r, 700));
    await page.screenshot({ path: path.resolve(shot) });
    console.log(`[probe] wrote ${shot}`);
  }
} catch (e) {
  console.error('[probe] error', e);
  failed = true;
}
for (const l of logs) if (!l.includes('[vite]')) console.log(l);
clearTimeout(killTimer);
try {
  await browser.close();
} catch {}
try {
  await server.close();
} catch {}
process.exit(failed ? 1 : 0);
