// Screenshots of Bookmarks and YouTube Player in narrow windows (their small-width layouts)
// and of Bookmarks' empty state, for a visual check.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-bookmarks-youtube-narrow.mjs
// Output: testing/screenshots/glass-ui/{bookmarks,youtube-player}-narrow.png, bookmarks-empty.png
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
page.on('pageerror', e => console.log('pageerror:', e.message));
await page.goto(BASE);
await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
const shot = async (name, rect) => {
    await page.evaluate((r) => { const w = [...document.querySelectorAll('.window')].pop(); Object.assign(w.style, r); }, rect);
    await sleep(1500);
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log('wrote', `${OUT}/${name}.png`);
};

await page.evaluate(() => { try { window.fs.unlinkSync('/home/user1/bookmarks.json'); } catch (_) {} });
await ensureApp(page, 'bookmarks', 'ui.bookmarks');
await page.evaluate(() => window.platform.host.openWindow('ui.bookmarks'));
await sleep(2500);
await shot('bookmarks-empty', { left: '120px', top: '80px', width: '760px', height: '520px' });
await page.evaluate(() => window.fs.writeFileSync('/home/user1/bookmarks.json', JSON.stringify({ version: 2, groups: [{ id: 'g1', name: 'Reading' }], bookmarks: [
    { id: 'a', title: 'MDN Web Docs', url: 'https://developer.mozilla.org/', group: 'g1' },
    { id: 'b', title: 'Hacker News', url: 'https://news.ycombinator.com/', group: null, openIn: 'tab' },
] })));
await page.evaluate(() => document.querySelectorAll('.window').forEach(w => w.remove()));
await page.evaluate(() => window.platform.host.openWindow('ui.bookmarks'));
await sleep(2500);
await shot('bookmarks-narrow', { left: '120px', top: '80px', width: '520px', height: '480px' });

await page.evaluate(() => document.querySelectorAll('.window').forEach(w => w.remove()));
await ensureApp(page, 'youtube-player', 'ui.youtube-player');
await page.evaluate(() => window.platform.host.openWindow('ui.youtube-player'));
await sleep(3000);
await shot('youtube-player-narrow', { left: '120px', top: '60px', width: '560px', height: '680px' });
await browser.close();
