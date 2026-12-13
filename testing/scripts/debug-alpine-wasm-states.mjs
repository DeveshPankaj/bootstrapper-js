// Alpine WASM: screenshots the states a fast local boot hides (UI review), and checks the
// error path: a failed kernel download shows an error with "Try again", which then boots.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-alpine-wasm-states.mjs
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SHOTS = 'testing/screenshots';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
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
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
console.log('installed', await ensureApp(page, 'alpine-wasm', 'ui.alpine-wasm'));
const findFrame = () => until(async () => {
  for (const f of page.frames()) if (f.url().includes('alpine-wasm/main.html') && await f.locator('#app').count()) return f;
  return null;
}, 20000);
const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').forEach(p => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(500);
};

// 1. Error: the kernel download fails
await page.route('**/buildroot-bzimage.bin', r => r.fulfill({ status: 404, body: 'not found' }));
await page.evaluate(() => window.platform.host.openWindow('ui.alpine-wasm'));
let frame = await findFrame();
const err = await until(() => frame.evaluate(() => window.__alpine.state === 'error' && document.getElementById('boot-sub').textContent), 20000);
console.log('error shown:', err);
await sleep(400);
await page.screenshot({ path: `${SHOTS}/alpine-states-1-error.png` });
await page.unroute('**/buildroot-bzimage.bin');
await frame.locator('#boot-retry').click({ force: true });
console.log('try again boots:', !!await until(() => frame.evaluate(() => window.__alpine.state === 'running'), 60000));
await frame.locator('#tab-ipc').click({ force: true });
await sleep(400);
await page.screenshot({ path: `${SHOTS}/alpine-states-2-bridge-empty.png` });
await closeAll();

// 2. Download progress on a slow connection (a new window downloads again)
const cdp = await page.context().newCDPSession(page);
await cdp.send('Network.enable');
await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 1.5 * 1024 * 1024, uploadThroughput: 1024 * 1024 });
await page.evaluate(() => window.platform.host.openWindow('ui.alpine-wasm'));
frame = await findFrame();
const mid = await until(() => frame.evaluate(() => {
  const w = parseFloat(document.querySelector('#boot-bar > div').style.width) || 0;
  return w > 25 && w < 80 && document.getElementById('boot-sub').textContent;
}), 30000);
console.log('mid-download:', mid, '| pill:', await frame.evaluate(() => document.getElementById('status-text').textContent));
await page.screenshot({ path: `${SHOTS}/alpine-states-3-downloading.png` });
await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
console.log('boots after slow download:', !!await until(() => frame.evaluate(() => window.__alpine.state === 'running'), 90000));
console.log('errors', errors);
await browser.close();
