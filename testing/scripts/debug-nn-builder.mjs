// Opens Neural Network Builder, loads an example (argument 2, default mlp-circle), trains a little
// and saves screenshots, printing page errors and console warnings. For looking at the UI.
// Usage: node testing/scripts/debug-nn-builder.mjs [port] [template] [light|dark]
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const PORT = process.argv[2] || '8090';
const TEMPLATE = process.argv[3] || 'mlp-circle';
const MODE = process.argv[4] || 'dark';
const BASE = `http://localhost:${PORT}`;
const OUT = 'testing/screenshots/nn-builder';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(m.type().toUpperCase(), m.text().slice(0, 300)); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), MODE);
console.log('installed:', await ensureApp(page, 'nn-builder', 'ui.nn-builder'));
await page.evaluate(() => window.platform.host.openWindow('ui.nn-builder'));
let frame = null;
for (let i = 0; i < 100 && !frame; i++) {
  for (const f of page.frames()) if (await f.locator('.nb-app').count().catch(() => 0)) frame = f;
  if (!frame) await sleep(100);
}
if (!frame) { console.log('no window'); await page.screenshot({ path: `${OUT}/debug-nowindow.png` }); process.exit(1); }
await sleep(800);
await frame.evaluate((t) => window.__nnb.loadTemplate(t), TEMPLATE);
await sleep(600);
await page.screenshot({ path: `${OUT}/debug-${TEMPLATE}-${MODE}-0.png` });
await frame.click('[data-action="play"]');
await sleep(3000);
await frame.click('[data-action="pause"]');
await sleep(300);
const stats = await frame.evaluate(() => { const t = window.__nnb.trainer(); return { steps: t.steps, last: t.history[t.history.length - 1] }; });
console.log('after training:', JSON.stringify(stats));
await page.screenshot({ path: `${OUT}/debug-${TEMPLATE}-${MODE}-1.png` });
await browser.close();
