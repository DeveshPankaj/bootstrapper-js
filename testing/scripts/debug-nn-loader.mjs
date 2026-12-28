// Debugging Neural Network Builder's Data loader sandbox: opens the "two linked rings" example and prints
// every console message and the state it ends in.
// Usage: BASE_URL=http://localhost:<port> node testing/scripts/debug-nn-loader.mjs
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const browser = await chromium.launch(), page = await browser.newPage();
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
await ensureApp(page, 'nn-builder', 'ui.nn-builder');
page.on('console', (m) => console.log(`[${m.type()}] ${m.text().slice(0, 500)}`));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.evaluate(() => { window.platform.host.openWindow('ui.nn-builder'); });
let frame = null;
for (let i = 0; i < 100 && !frame; i++) { for (const f of page.frames()) if (await f.locator('.nb-app').count().catch(() => 0)) frame = f; await new Promise((r) => setTimeout(r, 100)); }
await frame.evaluate(() => window.__nnb.loadTemplate('loader-rings'));
for (let i = 0; i < 24; i++) { if (await frame.evaluate(() => !window.__nnb.data().pending || !window.__nnb.loading())) break; await new Promise((r) => setTimeout(r, 500)); }
console.log(JSON.stringify(await frame.evaluate(() => ({ pending: !!window.__nnb.data().pending, note: window.__nnb.data().note, N: window.__nnb.data().N, sandbox: window.__nnb.sandbox() }))));
await browser.close();
