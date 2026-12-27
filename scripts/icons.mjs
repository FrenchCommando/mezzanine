// Renders site/icon.svg to icon-192.png and icon-512.png with headless Chrome
// or Edge (same approach as riemann's cards.mjs). The PNGs are committed;
// rerun after editing the SVG: npm run icons  (CHROME=<path> if not found)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const site = fileURLToPath(new URL('../site/', import.meta.url));
const CHROMES = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
];

const chrome = CHROMES.find((candidate) => candidate && existsSync(candidate));
if (!chrome) throw new Error('Chrome not found: set CHROME to its path');
const svg = readFileSync(`${site}icon.svg`, 'utf8');
const tmp = mkdtempSync(join(tmpdir(), 'mezzanine-icons-'));
try {
  for (const size of [192, 512]) {
    const page = join(tmp, 'icon.html');
    writeFileSync(page, `<!DOCTYPE html><html><head><style>html,body{margin:0;width:${size}px;height:${size}px;overflow:hidden}svg{display:block;width:${size}px;height:${size}px}</style></head><body>${svg}</body></html>`);
    const out = `${site}icon-${size}.png`;
    execFileSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
      `--window-size=${size},${size}`, `--user-data-dir=${join(tmp, 'profile')}`, `--screenshot=${out}`, pathToFileURL(page).href], { stdio: 'ignore' });
    if (!existsSync(out) || !statSync(out).size) throw new Error(`no screenshot for ${out}`);
    console.log(`icon-${size}.png`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
