// Why might the first Option+Space after boot not open Spotlight? Logs the key events the desktop
// document sees, and whether the keybindings are wired yet.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-spotlight-first-key.mjs
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const t0 = Date.now();
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
console.log('desktop after', Date.now() - t0, 'ms');
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
console.log('spinner off after', Date.now() - t0, 'ms');
await page.evaluate(() => {
    window.__keys = [];
    document.addEventListener('keydown', (e) => window.__keys.push({ code: e.code, key: e.key, alt: e.altKey, prevented: e.defaultPrevented, t: Math.round(performance.now()) }));
});
for (let i = 0; i < 6; i++) {
    await page.mouse.click(700, 450);
    await page.keyboard.press('Alt+Space');
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => ({ open: !!document.querySelector('.wos-spotlight-input'), keys: window.__keys.splice(0), now: Math.round(performance.now()) }));
    console.log(`try ${i + 1} at ${Date.now() - t0} ms:`, JSON.stringify(r));
    if (r.open) break;
    await page.waitForTimeout(700);
}
await browser.close();
