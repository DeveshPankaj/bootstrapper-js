// The README's screenshots: boots the OS in a fresh browser profile and saves each image the
// README shows into docs/screenshots/ (tracked, and served with the site); testing/screenshots/ is
// git-ignored, which is why the README's images never showed on GitHub.
//
// Usage: node testing/scripts/make-readme-screenshots.mjs [base]
//   base defaults to http://localhost:8090, a production build served by
//   node testing/scripts/perf/static-server.mjs 8090
import { chromium } from 'playwright';
import fs from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'docs/screenshots';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });

// A new page on the same profile: the desktop with no windows open.
async function desktop() {
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(BASE + '/', { waitUntil: 'load', timeout: 90000 });
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 120000 });
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 180000 });
  return page;
}

// The frame for which fn() is truthy (windows are iframes; re-found after each change).
async function frameWhere(page, fn, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    for (const f of page.frames()) if (await f.evaluate(fn).catch(() => false)) return f;
    await sleep(300);
  }
  throw new Error('no frame for ' + fn);
}

// Icon fonts (Material Symbols is 2.8 MB) must be in every frame, or icons show as words.
async function settle(page) {
  for (let round = 0; round < 2; round++) {
    for (const f of page.frames()) {
      await f.evaluate(async () => {
        const families = new Set([...document.fonts].map((x) => x.family.replace(/["']/g, '')).filter((n) => /Material Symbols/.test(n)));
        await Promise.all([...families].map((n) => document.fonts.load(`24px "${n}"`, 'home').catch(() => {})));
        await document.fonts.ready;
      }).catch(() => {});
    }
    await sleep(1200);
  }
}

async function shot(page, name) {
  await settle(page);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log('saved', `${OUT}/${name}.png`);
  await page.close();
}

const open = (page, ...args) => page.evaluate((a) => window.platform.host.openWindow(...a), args);

try {
  // Desktop
  let page = await desktop();
  await shot(page, 'desktop');

  // Files
  page = await desktop();
  await open(page, 'explorer', '/home/user1');
  await frameWhere(page, () => document.querySelectorAll('.file-item').length > 2);
  await shot(page, 'files');

  // Settings › Window Manager
  page = await desktop();
  await open(page, 'ui.settings', '06-window-manager');
  await frameWhere(page, () => /Save as Theme/i.test(document.body && document.body.innerText));
  await shot(page, 'window-manager');

  // Task Manager (a registry app), with a few windows to list
  page = await desktop();
  await ensureApp(page, 'task-manager', 'ui.task-manager');
  await open(page, 'ui.terminal');
  await open(page, 'explorer', '/home/user1');
  await sleep(800);
  await open(page, 'ui.task-manager');
  await frameWhere(page, () => document.querySelectorAll('table tr').length > 3);
  await sleep(1500);
  await shot(page, 'task-manager');

  // Settings › Storage
  page = await desktop();
  await open(page, 'ui.settings', '08-storage');
  await frameWhere(page, () => /Force Reload/i.test(document.body && document.body.innerText));
  await shot(page, 'storage-settings');

  // Terminal (last: typing writes ~/.bash_history, which would show on the desktop): a second tab,
  // and the banner cleared before a command (it carries the portfolio owner's details)
  page = await desktop();
  await open(page, 'ui.terminal');
  const term = await frameWhere(page, () => {
    const s = window.__terminalApp && window.__terminalApp.sessions[0];
    if (!s) return false;
    const b = s.terminal.buffer.active;
    for (let i = 0; i < b.length; i++) if (/\$\s*$/.test(b.getLine(i).translateToString(true))) return true;
    return false;
  });
  await term.evaluate(() => window.__terminalApp.addTab());
  await sleep(1500);
  await term.evaluate(() => { const a = window.__terminalApp; a.activate(a.sessions[0]); a.sessions[0].terminal.focus(); });
  await page.keyboard.type('clear', { delay: 20 });
  await page.keyboard.press('Enter');
  await sleep(500);
  await page.keyboard.type('ls /home/user1', { delay: 20 });
  await page.keyboard.press('Enter');
  await sleep(1000);
  await shot(page, 'terminal');
} finally {
  await browser.close();
}
