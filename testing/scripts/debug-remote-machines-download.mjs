// Prints what Remote Machines shows in its bridge box (.dl) and its page text. Not a test.
// Usage: node testing/scripts/debug-remote-machines-download.mjs [port]
import { chromium } from 'playwright';
const b = await chromium.launch(); const page = await (await b.newContext()).newPage();
await page.goto(`http://localhost:${process.argv[2] || 8080}`); await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
const { ensureApp } = await import('./security/lib/harness.mjs');
await ensureApp(page, 'remote-machines', 'ui.remote-machines');
await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
await page.waitForTimeout(8000);
for (const f of page.frames()) { const n = await f.locator('.dl').count().catch(() => 0); if (n) console.log(f.url(), (await f.locator('.dl').first().innerText()).slice(0, 600)); }
for (const f of page.frames()) if (f.url().includes('remote-machines')) console.log('TEXT', (await f.evaluate(() => document.body.innerText)).slice(0, 500));
await b.close();
