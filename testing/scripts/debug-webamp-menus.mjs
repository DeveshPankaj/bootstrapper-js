// Debug: dumps Webamp's context menu DOM and Files' "Open with" menu DOM.
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.on('pageerror', e => console.log('pageerror', e.message));
page.on('console', m => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 200)); });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForTimeout(3000);
await ensureApp(page, 'wamp-client', 'webamp');
await page.evaluate(() => { const fs = window.fs; if (!fs.existsSync('/home/user1/Music')) fs.mkdirSync('/home/user1/Music'); fs.writeFileSync('/home/user1/Music/a.wav', Buffer.from('RIFF')); });
await page.evaluate(() => window.platform.host.openWindow('webamp'));
await page.waitForSelector('#main-window', { timeout: 30000 });
await page.click('#main-window', { button: 'right', position: { x: 60, y: 30 }, force: true });
await page.waitForTimeout(500);
console.log('WEBAMP MENU:', await page.evaluate(() => { const m = document.querySelector('#webamp-context-menu') || [...document.querySelectorAll('#webamp *')].find(e => /context/i.test(e.className || '') || /context/i.test(e.id || '')); return m ? m.outerHTML.slice(0, 1500) : 'none'; }));
await page.screenshot({ path: 'testing/screenshots/debug-webamp-menu.png' });
await page.keyboard.press('Escape');
await page.evaluate(() => window.platform.host.openWindow('explorer', '/home/user1/Music'));
let files = null;
for (let i = 0; i < 40 && !files; i++) { for (const f of page.frames()) if (await f.locator('.file-item', { hasText: 'a.wav' }).count().catch(() => 0)) files = f; await page.waitForTimeout(300); }
await files.locator('.file-item', { hasText: 'a.wav' }).first().click({ button: 'right', force: true });
await page.waitForTimeout(500);
console.log('FILES MENU:', await page.evaluate(() => document.querySelector('.contextmenu')?.outerHTML.slice(0, 2500) || 'none'));
await browser.close();
