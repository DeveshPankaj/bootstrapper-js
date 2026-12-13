// Debug: computed tab styles in Vector Store right after switching tabs, and 1 s later.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug/debug-vector-store-tabs.mjs
import { chromium } from 'playwright';
import { ensureApp } from '../security/lib/harness.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }, null, { timeout: 60000 });
await ensureApp(page, 'vector-store', 'ui.vector-store');
await page.evaluate(() => window.platform.host.openWindow('ui.vector-store'));
let f;
for (let i = 0; i < 100 && !f; i++) { f = page.frames().find(x => x.url().includes('vector-store/main.html')); await sleep(100); }
await sleep(1000);
await f.evaluate(() => createSample());
await sleep(500);
const styles = () => f.evaluate(() => [...document.querySelectorAll('.tab')].map(t => `${t.dataset.tab}:${t.classList.contains('active')}:${getComputedStyle(t).backgroundColor}:${t.matches(':hover')}:${t.matches(':focus')}`));
for (const tab of ['view3d', 'query', 'data']) {
  await f.locator(`.tab[data-tab="${tab}"]`).click({ force: true });
  console.log(tab, 'now', await styles());
  await sleep(1000);
  console.log(tab, '1s', await styles());
}
await page.screenshot({ path: 'testing/screenshots/glass-ui/debug-vector-store-tabs.png' });
await browser.close();
