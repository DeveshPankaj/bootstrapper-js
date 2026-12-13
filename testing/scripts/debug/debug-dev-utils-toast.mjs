// Debug: does the Dev Utils toast hide again after a copy? Prints its class, text and opacity over time.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug/debug-dev-utils-toast.mjs
import { chromium } from 'playwright';
import { ensureApp } from '../security/lib/harness.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
const page = await context.newPage();
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }, null, { timeout: 60000 });
await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), process.env.MODE || 'dark');
await ensureApp(page, 'dev-utils', 'ui.dev-utils');
await page.evaluate(() => window.platform.host.openWindow('ui.dev-utils'));
let f = null;
for (let i = 0; i < 60 && !f; i++) { for (const fr of page.frames()) if (await fr.locator('.du-root').count().catch(() => 0)) f = fr; await sleep(250); }
await f.locator('.du-nav', { hasText: 'UUID' }).click({ force: true });
await sleep(500);
await f.evaluate(() => {
    const el = document.querySelector('.du-toast');
    window.__toastLog = [];
    const t0 = performance.now();
    new MutationObserver(() => window.__toastLog.push([Math.round(performance.now() - t0), el.className, el.textContent])).observe(el, { attributes: true, childList: true, characterData: true, subtree: true });
});
await f.locator('.du-body:not([hidden]) button[title="Copy"]').first().click({ force: true });
await sleep(5000);
console.log('class/text changes (ms after the click):', JSON.stringify(await f.evaluate(() => window.__toastLog)));
await page.screenshot({ path: 'testing/screenshots/glass-ui/debug-dev-utils-toast-after.png' });
await f.locator('.du-nav', { hasText: 'Color' }).click({ force: true });
await sleep(800);
await page.screenshot({ path: 'testing/screenshots/glass-ui/debug-dev-utils-toast-after-switch.png' });
await browser.close();
