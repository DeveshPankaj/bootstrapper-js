// Opens a ?app=…&args=… launch link (like the LinkedIn profile link) and reports
// what opened: the windows, their titles and the [query-launch] console lines.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-query-launch.mjs [query]
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const QUERY = process.argv[2]
    || '?redirect_from=linkedin.com&app=ui.iframe&args=' + Buffer.from(JSON.stringify(['/home/user1/index.html', 'maximize=true'])).toString('base64');
mkdirSync('testing/screenshots', { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const logs = [];
page.on('console', m => { const t = m.text(); if (/query-launch|ui\.iframe|sandboxed|deeplink/i.test(t)) logs.push(`${m.type()}: ${t.slice(0, 200)}`); });
page.on('pageerror', e => logs.push(`pageerror: ${String(e.message).slice(0, 200)}`));

const t0 = Date.now();
await page.goto(BASE + '/' + QUERY);
for (let i = 0; i < 60; i++) {
    const n = await page.evaluate(() => document.querySelectorAll('.window').length).catch(() => 0);
    if (n) break;
    await sleep(250);
}
await sleep(1500);
const state = await page.evaluate(() => ({
    url: location.href,
    windows: [...document.querySelectorAll('.window')].map(w => ({
        title: w.querySelector('.window-header')?.innerText?.trim(),
        cls: w.className,
        rect: (r => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }))(w.getBoundingClientRect()),
    })),
}));
console.log('after', Date.now() - t0, 'ms');
console.log(JSON.stringify(state, null, 2));
console.log(logs.join('\n') || '(no query-launch console lines)');
await page.screenshot({ path: 'testing/screenshots/query-launch.png' });
await browser.close();
