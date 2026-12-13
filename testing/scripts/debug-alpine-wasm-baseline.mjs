// Alpine WASM: boots Linux and screenshots the window while booting and once running (UI review,
// before / after a change). Works with the 1.x page ("Ready") and 2.x ("Running").
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-alpine-wasm-baseline.mjs [label]
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const LABEL = process.argv[2] || 'before';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(300)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
if (process.env.MODE) await page.evaluate(m => window.platform.host.callCommand('set-appearance-mode', m), process.env.MODE);
console.log('installed', await ensureApp(page, 'alpine-wasm', 'ui.alpine-wasm'));
await page.evaluate(() => window.platform.host.openWindow('ui.alpine-wasm'));
const frame = await until(async () => {
  for (const f of page.frames()) if (f.url().includes('alpine-wasm/main.html') && await f.locator('body').count()) return f;
  return null;
}, 20000);
await sleep(1500);
await page.screenshot({ path: `testing/screenshots/alpine-${LABEL}-1-boot.png` });
const t0 = Date.now();
const ready = await until(() => frame.evaluate(() => /Ready|Running/.test(document.getElementById('status-text')?.textContent || '')), 120000);
console.log('linux ready', !!ready, `${((Date.now() - t0) / 1000).toFixed(1)}s`);
await sleep(1000);
await page.screenshot({ path: `testing/screenshots/alpine-${LABEL}-2-linux.png` });
console.log('frame text:', (await frame.evaluate(() => document.body.innerText)).slice(0, 400).replace(/\n+/g, ' | '));
console.log('errors', errors);
await browser.close();
