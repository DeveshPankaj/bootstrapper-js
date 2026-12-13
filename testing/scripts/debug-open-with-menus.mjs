// Prints the desktop's right-click menu for a few file types (and App Drawer's Notepad
// label), to check that Open with lists no app that's already a top-level item.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-open-with-menus.mjs
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }, null, { timeout: 60000 });
const names = ['notes.txt', 'page.html', 'script.py', 'song.mp3', 'readme.md'];
await page.evaluate((names) => { for (const n of names) window.fs.writeFileSync('/home/user1/' + n, 'x'); }, names);
await sleep(2500);
for (const n of names) {
    await page.evaluate((n) => {
        const el = [...document.querySelectorAll('.vfs-desktop-icon')].find(e => e.textContent === n);
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 4, clientY: r.top + 4 }));
    }, n);
    await page.waitForFunction(() => { const m = document.querySelector('.contextmenu'); return m && m.style.display === 'block' && m.style.visibility !== 'hidden'; });
    console.log(n.padEnd(11), JSON.stringify(await page.locator('.contextmenu button').allTextContents()));
    await page.keyboard.press('Escape');
    await page.evaluate(() => { document.querySelector('.contextmenu').style.display = 'none'; });
}
await page.evaluate(() => window.platform.host.callCommand('ui.app-drawer'));
await sleep(600);
console.log('App Drawer has Notepad:', await page.locator('#__app-drawer-root__').getByText('Notepad', { exact: true }).count() > 0,
    '| old name:', await page.locator('#__app-drawer-root__').getByText('Edit (about.html)').count());
await page.screenshot({ path: 'testing/screenshots/app-drawer-notepad.png' });
await browser.close();
