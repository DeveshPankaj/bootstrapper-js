// Debug: three right-click › Delete in a row (file, empty folder, folder with files) in the
// compiled fallback desktop (an unknown variant id). After each: the menu it showed, whether
// the entry is gone, toasts and console errors.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-desktop-delete-fallback.mjs
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log('  console:', m.type(), m.text().slice(0, 200)); });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.evaluate(() => window.platform.host.callCommand('open-vfs-desktop', 'nope'));
await page.evaluate(async () => {
    const fs = window.fs;
    fs.writeFileSync('/home/user1/f.txt', 'x'); fs.mkdirSync('/home/user1/empty');
    fs.mkdirSync('/home/user1/full'); fs.writeFileSync('/home/user1/full/a.txt', 'a');
    fs.mkdirSync('/home/user1/full/sub'); fs.writeFileSync('/home/user1/full/sub/b.txt', 'b');
});
await sleep(2500);
for (const name of ['f.txt', 'empty', 'full']) {
    const r = await page.evaluate((name) => {
        const leaf = [...document.querySelectorAll('.desktop-item span')].find(el => el.textContent === name);
        if (!leaf) return null;
        const target = leaf.closest('.desktop-item').querySelector('.file');
        const b = target.getBoundingClientRect();
        target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: b.left + 4, clientY: b.top + 4 }));
        const m = document.querySelector('.contextmenu');
        return { icon: [b.left, b.top].map(Math.round) };
    }, name);
    await sleep(50);
    const menu = await page.evaluate(() => { const m = document.querySelector('.contextmenu'); const b = m.getBoundingClientRect(); return { display: m.style.display, at: [b.left, b.top, b.width, b.height].map(Math.round), items: [...m.querySelectorAll('button')].map(x => x.textContent) }; });
    const del = page.locator('.contextmenu button', { hasText: /^Delete$/ });
    const box = await del.boundingBox();
    const hit = await page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return el && (el.tagName + '.' + el.className + ' "' + (el.textContent || '').slice(0, 20) + '"'); }, [box.x + box.width / 2, box.y + box.height / 2]);
    await del.click({ force: true });
    await sleep(600);
    const after = await page.evaluate((n) => ({ exists: window.fs.existsSync('/home/user1/' + n), toasts: [...document.body.children].map(e => e.innerText || '').filter(t => /delete/i.test(t)) }), name);
    console.log(name, JSON.stringify({ r, menu, deleteBtn: [box.x, box.y].map(Math.round), hit, after }));
}
await browser.close();
