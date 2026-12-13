// Debug: Webamp's Play submenu via hover, and a real mouse drag from a Files window onto Webamp.
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
import { fileItem } from './security/verify-files-lib.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.on('pageerror', e => console.log('pageerror', e.message));
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForTimeout(3000);
await ensureApp(page, 'wamp-client', 'webamp');
await page.evaluate(() => { const fs = window.fs; if (!fs.existsSync('/home/user1/Music')) fs.mkdirSync('/home/user1/Music'); fs.writeFileSync('/home/user1/Music/a.wav', Buffer.from('RIFF')); });
await page.evaluate(() => window.platform.host.openWindow('webamp'));
await page.waitForSelector('#main-window', { timeout: 30000 });
await page.waitForTimeout(1000);

await page.click('#main-window', { button: 'right', position: { x: 60, y: 30 } });
await page.waitForTimeout(300);
const parents = page.locator('#webamp-context-menu li.parent');
console.log('parents', await parents.count());
const play = parents.filter({ has: page.locator('li', { hasText: 'From Files…' }) }).first();
console.log('play count', await play.count(), 'visible', await play.isVisible().catch(e => e.message));
const box = await play.boundingBox();
console.log('play box', JSON.stringify(box));
await play.hover().catch(e => console.log('hover err', e.message.slice(0, 200)));
await page.waitForTimeout(300);
const pick = page.locator('#webamp-context-menu li:not(.parent)', { hasText: 'From Files…' }).first();
console.log('pick visible', await pick.isVisible());
await page.screenshot({ path: 'testing/screenshots/debug-webamp-submenu.png' });
await page.keyboard.press('Escape');
await page.mouse.click(5, 5);

await page.evaluate(() => window.platform.host.openWindow('explorer', '/home/user1/Music'));
let files = null;
for (let i = 0; i < 40 && !files; i++) { for (const f of page.frames()) if (await f.locator('.file-item', { hasText: 'a.wav' }).count().catch(() => 0)) files = f; await page.waitForTimeout(300); }
const item = fileItem(files, 'a.wav');
const ib = await item.boundingBox();
const wb = await page.locator('#playlist-window').boundingBox();
console.log('item', JSON.stringify(ib), 'playlist', JSON.stringify(wb));
await page.evaluate(() => {
  window.__dragLog = [];
  for (const t of ['dragenter', 'dragover', 'drop']) window.addEventListener(t, (e) => { if (e.target.closest?.('#webamp')) window.__dragLog.push(t + ':' + e.dataTransfer.dropEffect + ':' + [...e.dataTransfer.types].join(',')); }, true);
});
const before = await page.evaluate(() => window.webamp.getPlaylistTracks().length);
await page.mouse.move(ib.x + ib.width / 2, ib.y + ib.height / 2);
await page.mouse.down();
await page.mouse.move(ib.x + ib.width / 2 + 20, ib.y + ib.height / 2 + 20, { steps: 5 });
await page.mouse.move(wb.x + wb.width / 2, wb.y + wb.height / 2, { steps: 15 });
await page.mouse.up();
await page.waitForTimeout(800);
const after = await page.evaluate(() => ({ n: window.webamp.getPlaylistTracks().length, log: [...new Set(window.__dragLog)].slice(0, 8) }));
console.log('tracks before', before, 'after', JSON.stringify(after));
await browser.close();
