// Screenshots of App Manager as it opens (its first size), in a few desktop sizes.
// Usage: node testing/scripts/debug-app-manager.mjs [os-port] [light|dark]
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const PORT = process.argv[2] || '8097';
const MODE = process.argv[3] || 'dark';
const SHOTS = join(fileURLToPath(new URL('../..', import.meta.url)), 'testing/screenshots');
const browser = await chromium.launch();
for (const [w, h] of [[1400, 900], [1024, 700], [1920, 1080]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto(`http://localhost:${PORT}`);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), MODE);
  await page.evaluate(() => window.platform.host.openWindow('ui.pkg-manager'));
  await page.waitForSelector('.window[data-name="ui.pkg-manager"]');
  await page.waitForTimeout(2500);
  const rect = await page.evaluate(() => { const r = document.querySelector('.window[data-name="ui.pkg-manager"]').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
  console.log(`${w}x${h}: window ${rect.join('x')}`);
  await page.screenshot({ path: join(SHOTS, `app-manager-${w}x${h}-${MODE}.png`) });
  await page.close();
}
await browser.close();
