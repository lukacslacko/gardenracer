// Where Chrome lives and which ANGLE backend the headless harnesses use, per platform.
// Override with CHROME_PATH=/path/to/chrome and ANGLE=metal|d3d11|gl|vulkan|swiftshader.
import fs from 'node:fs';

const CANDIDATES = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  win32: [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    `${process.env.LOCALAPPDATA ?? ''}/Google/Chrome/Application/chrome.exe`,
  ],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
};

export function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const list = CANDIDATES[process.platform] ?? [];
  return list.find((p) => fs.existsSync(p)) ?? list[0];
}

/** The platform's native ANGLE backend: Metal on macOS, Direct3D 11 on Windows (what Chrome uses by default). */
export function angleBackend() {
  return process.env.ANGLE || (process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'd3d11' : 'gl');
}
