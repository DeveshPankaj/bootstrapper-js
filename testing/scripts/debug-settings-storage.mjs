// Screenshots of Settings › Storage (the Object Storage group) and Settings › Architecture
// (the Object Storage node, opened). Not a test.
// Usage: node testing/scripts/debug-settings-storage.mjs [port] [dark|light]
import { chromium } from 'playwright';
const port = process.argv[2] || '8080';
const mode = process.argv[3] || 'dark';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: mode })).newPage();
await page.goto(`http://localhost:${port}/`);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
await page.evaluate(async () => {
  const o = window.platform.host.getObjectStorage();
  if (!(await o.headBucket('photos').catch(() => null))) await o.createBucket('photos');
  await o.putObject('photos', 'trip/a.jpg', new Uint8Array(3 * 1024 * 1024));
  window.platform.host.openWindow('ui.settings', undefined, { maximize: true });
});
let f = null;
for (let i = 0; i < 80 && !f; i++) { for (const fr of page.frames()) if (await fr.locator('.settings-nav-item').count().catch(() => 0)) f = fr; await sleep(250); }
await sleep(1500);
await page.evaluate(() => { const w = document.querySelector('.window[data-name="ui.settings"]'); if (w) Object.assign(w.style, { left: '20px', top: '20px', width: '1100px', height: '820px' }); });
const go = async (label) => { await f.locator('.settings-nav-item').filter({ has: f.locator('span:last-child', { hasText: new RegExp(`^${label}$`) }) }).first().click({ force: true }); await sleep(1200); };
await go('Storage');
await f.evaluate(() => document.querySelector('[data-action=open-objects]')?.scrollIntoView({ block: 'center' }));
await sleep(600);
await page.screenshot({ path: `testing/screenshots/settings-storage-opfs-${mode}.png` });
await go('Architecture');
await f.locator('text=Object Storage').first().click({ force: true }).catch(() => {});
await sleep(800);
await page.screenshot({ path: `testing/screenshots/settings-architecture-objects-${mode}.png` });
await browser.close();
