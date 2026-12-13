// Debug: does clicking "Start at boot" in Task Manager's service details reach systemd?
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug/debug-task-manager-toggle.mjs
import { chromium } from 'playwright';
import { ensureApp } from '../security/lib/harness.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', e => console.log('pageerror', e.message));
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }, null, { timeout: 60000 });
await ensureApp(page, 'task-manager', 'ui.task-manager');
await page.evaluate(() => window.platform.host.openWindow('ui.task-manager'));
let f = null;
for (let i = 0; i < 60 && !f; i++) { for (const fr of page.frames()) if (await fr.locator('.tm-row').count().catch(() => 0)) f = fr; await sleep(250); }
await f.locator('tr[data-id="svc-heartbeat.service"]').click({ force: true });
await sleep(500);
const state = () => Promise.all([
  f.evaluate(() => { const i = document.querySelector('.tm-inspector .tm-toggle input'); const r = document.querySelector('.tm-inspector .tm-toggle').getBoundingClientRect(); const a = document.querySelector('.tm-inspector').getBoundingClientRect(); return { checked: i.checked, toggle: [r.top, r.bottom], pane: [a.top, a.bottom] }; }),
  page.evaluate(() => window.platform.host.callCommand('systemd.status', 'heartbeat').enabled),
]);
console.log('before', JSON.stringify(await state()));
await f.locator('.tm-inspector .tm-toggle').click({ force: true });
await sleep(1500);
console.log('after click', JSON.stringify(await state()));
await f.locator('.tm-inspector .tm-toggle input').evaluate((el) => el.click());
await sleep(1500);
console.log('after input.click()', JSON.stringify(await state()));
await browser.close();
