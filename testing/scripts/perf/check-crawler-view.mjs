// What a search engine sees: the page with everything robots.txt blocks left out.
//   node testing/scripts/perf/check-crawler-view.mjs [base]
// Serve docs/ first (testing/scripts/perf/static-server.mjs). Exits 1 if the desktop doesn't come up.
import { chromium } from 'playwright';

const base = process.argv[2] || 'http://localhost:8094';
const robots = await (await fetch(`${base}/robots.txt`)).text();
const blocked = [...robots.matchAll(/^Disallow:\s*(\S+)/gmi)].map((m) => m[1]);
console.log(`blocked: ${blocked.join(' ') || 'nothing'}`);
const browser = await chromium.launch();
const page = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
let refused = 0;
await page.route('**/*', (route) => {
  const path = decodeURIComponent(new URL(route.request().url()).pathname);
  if (route.request().url().startsWith(base) && blocked.some((b) => path.startsWith(b))) { refused++; return route.abort(); }
  return route.continue();
});
const t0 = Date.now();
await page.goto(base);
let ok = true;
try { await page.waitForSelector('.vfs-desktop-icon', { timeout: 30000 }); } catch { ok = false; }
console.log(`${ok ? 'PASS' : 'FAIL'}  the desktop comes up without the blocked files (${((Date.now() - t0) / 1000).toFixed(1)} s, ${refused} requests refused)`);
console.log(`title: ${await page.title()}`);
console.log(`text: ${(await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 200)}`);
await browser.close();
process.exit(ok ? 0 : 1);
