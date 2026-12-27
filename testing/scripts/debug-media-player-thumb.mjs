// Screenshots Media Player's seek bar up close and prints its box, for the thumb position.
//   BASE_URL=http://localhost:8080 node testing/scripts/debug-media-player-thumb.mjs
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 4 })).newPage();
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 120000 });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
for (let i = 0; i < 60 && !(await page.evaluate(() => !!window.platform.host.getCommand('ui.audioplayer'))); i++) await sleep(500);
await page.evaluate(() => window.platform.host.openWindow('ui.audioplayer'));
let f; for (let i = 0; i < 60 && !f; i++) { f = page.frames().find((x) => x.url().includes('player.html')); await sleep(250); }
await sleep(1500);
await f.evaluate(() => { window.__playerInit && 0; });
// The controls are built by __playerInit; with no file, build them by calling it with a stub bridge.
await f.evaluate(() => window.__playerInit({ initialPath: null, getMime: () => 'audio/wav', readFile: () => [], listDir: () => [] }));
await f.evaluate(() => { const s = document.getElementById('seekBar'); s.value = 50; s.dispatchEvent(new Event('input')); });
for (const sel of ['#seekBar', '#volBar']) {
  const box = await f.locator(sel).boundingBox();
  console.log(sel, box, await f.locator(sel).evaluate((e) => { const c = getComputedStyle(e); return { h: c.height, disp: c.display, ws: e.ownerDocument.defaultView.getComputedStyle(e, '::-webkit-slider-thumb').marginTop }; }));
  await page.screenshot({ path: `testing/screenshots/media-player/thumb-${sel.slice(1)}.png`, clip: { x: box.x - 10, y: box.y - 14, width: Math.min(box.width + 20, 120), height: box.height + 28 } });
}
await browser.close();
