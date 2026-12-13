// Right-click › Delete on desktop icons (a file, an empty folder, a folder with files):
// reports whether the entry is gone from the vfs and from the desktop, and any console errors.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-desktop-delete.mjs
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const logs = [];
page.on('console', m => { if (m.type() === 'error') logs.push(m.text().slice(0, 200)); });
page.on('dialog', d => { logs.push(`dialog: ${d.message()}`); d.accept(); });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.evaluate(async () => {
    const fs = window.fs;
    fs.writeFileSync('/home/user1/del-file.txt', 'x');
    fs.mkdirSync('/home/user1/del-empty');
    fs.mkdirSync('/home/user1/del-full');
    fs.mkdirSync('/home/user1/del-full/sub');
    fs.writeFileSync('/home/user1/del-full/a.txt', 'a');
    fs.writeFileSync('/home/user1/del-full/sub/b.txt', 'b');
    await fs.whenFlushed?.();
});
await page.reload();
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await sleep(1000);
for (const name of ['del-file.txt', 'del-empty', 'del-full']) {
    logs.length = 0;
    const icon = page.locator('.vfs-desktop-icon', { hasText: name });
    await icon.click({ button: 'right', force: true });
    await page.locator('.contextmenu button', { hasText: /^Delete$/ }).click({ force: true });
    await sleep(800);
    const r = await page.evaluate((n) => ({
        inVfs: window.fs.existsSync(`/home/user1/${n}`),
        onDesktop: [...document.querySelectorAll('.vfs-desktop-icon')].some(el => el.textContent === n),
    }), name);
    console.log(name.padEnd(14), JSON.stringify(r), logs.length ? logs : '');
}
await browser.close();
