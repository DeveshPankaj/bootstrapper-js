// Which element sits at points near the bottom of the desktop (for placing
// right-clicks in test-context-menu-editor.mjs).
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForTimeout(4000);
for (const [x, y] of [[500, 860], [300, 860], [300, 820], [1000, 860], [1000, 800], [300, 780]]) {
  const el = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? `${e.tagName}.${e.className}` : null; }, [x, y]);
  console.log(x, y, el);
}
await browser.close();
