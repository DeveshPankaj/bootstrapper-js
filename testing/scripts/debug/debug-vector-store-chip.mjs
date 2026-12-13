// Why doesn't clicking a category chip filter the rows? Reports what sits under the chip.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug/debug-vector-store-chip.mjs
import { chromium } from 'playwright';
import { ensureApp } from '../security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 20000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) { const v = await fn().catch(() => null); if (v) return v; }
    return null;
};
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto(BASE);
await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
await ensureApp(page, 'vector-store', 'ui.vector-store');
await page.evaluate(() => window.platform.host.openWindow('ui.vector-store'));
const f = await until(async () => { const x = page.frames().filter(fr => fr.url().includes('vector-store/main.html')).pop(); return x && await x.evaluate(() => typeof createSample === 'function' && document.getElementById('stTxt').textContent !== 'Loading projects…') ? x : null; });
await f.evaluate(() => createSample());
await until(() => f.evaluate(() => document.querySelectorAll('#rowsBody .cat-chip').length === 24));
const info = await f.evaluate(() => {
    const chip = [...document.querySelectorAll('#rowsBody .cat-chip')].find(c => c.textContent === 'Cooking');
    const r = chip.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { rect: [r.x, r.y, r.width, r.height], top: top && (top.className || top.tagName), inChip: chip.contains(top), pe: getComputedStyle(chip).pointerEvents };
});
console.log('under the chip:', JSON.stringify(info));
await f.evaluate(() => [...document.querySelectorAll('#rowsBody .cat-chip')].find(c => c.textContent === 'Cooking').click());
console.log('after DOM click:', await f.evaluate(() => ({ sel: JSON.stringify(document.getElementById('catFilter').value), n: document.querySelectorAll('#rowsBody .row').length })));
await browser.close();
