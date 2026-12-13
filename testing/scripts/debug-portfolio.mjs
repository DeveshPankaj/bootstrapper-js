// Screenshots of the portfolio (/home/user1/index.html) section by section, in dark and
// light mode: testing/screenshots/glass-ui/portfolio-<mode>-<section>.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-portfolio.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const args = Buffer.from(JSON.stringify(['/home/user1/index.html', 'maximize=true'])).toString('base64');
await page.goto(`${BASE}/?app=ui.iframe&args=${encodeURIComponent(args)}`);
let frame = null;
for (let i = 0; i < 240 && !frame; i++) {
    for (const f of page.frames()) if (await f.locator('#typewriter').count().catch(() => 0)) { frame = f; break; }
    if (!frame) await sleep(250);
}
await sleep(1200);
for (const mode of ['dark', 'light']) {
    await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), mode);
    for (const id of ['skills', 'experience', 'projects', 'education', 'contact']) {
        await frame.evaluate((x) => document.getElementById(x).scrollIntoView({ behavior: 'instant', block: 'start' }), id);
        await sleep(400);
        await page.screenshot({ path: `${OUT}/portfolio-${mode}-${id}.png` });
    }
    await frame.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
}
await browser.close();
