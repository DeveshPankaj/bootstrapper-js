// Debug: ?app=ui.webrtc&args=… after bootOS (legacy apps installed during boot, or before with INSTALLED=1). Prints launcher console lines.
import { chromium } from 'playwright';
import { bootOS, OS_URL } from './security/spike-lib.mjs';
const b64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const browser = await chromium.launch();
const context = await browser.newContext();
const t0 = Date.now();
context.on('console', m => { const t = m.text(); if (/query-launch|webrtc/i.test(t)) console.log(((Date.now() - t0) / 1000).toFixed(1) + 's console:', t.slice(0, 200)); });
const link = `${OS_URL}/?app=ui.webrtc&args=${encodeURIComponent(b64(['wrtc1.verifyhost']))}`;
// INSTALLED=1: install the legacy apps first, then open the link (a real user's profile).
const page = await bootOS(context, process.env.INSTALLED ? {} : { url: link });
if (process.env.INSTALLED) {
  await page.evaluate(() => window.fs.whenFlushed?.());
  await page.goto(link);
}
console.log(((Date.now() - t0) / 1000).toFixed(1) + 's booted');
for (let i = 0; i < 30; i++) {
  const s = await page.evaluate(() => ({ has: !!window.platform?.host?.getCommand('ui.webrtc'), dir: !!window.fs?.existsSync('/opt/apps/webrtc/main.js'), wins: [...document.querySelectorAll('.window[data-name]')].map(w => w.dataset.name) }));
  if (i % 5 === 0 || s.wins.length) console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', JSON.stringify(s));
  if (s.wins.length) break;
  await page.waitForTimeout(1000);
}
await browser.close();
