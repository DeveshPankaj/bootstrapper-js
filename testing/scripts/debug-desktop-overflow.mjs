// Reproduces desktop icons overflowing off screen: fills /home/user1 with files,
// reloads, and reports which icons sit outside the visible desktop.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-desktop-overflow.mjs [count] [width] [height]
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const COUNT = Number(process.argv[2] || 60);
const W = Number(process.argv[3] || 1280), H = Number(process.argv[4] || 720);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) window.fs.writeFileSync(`/home/user1/file-${String(i).padStart(3, '0')}.txt`, 'x');
    await window.fs.whenFlushed?.();
}, COUNT);
await page.reload();
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await sleep(1500);

const report = await page.evaluate(() => {
    const area = document.querySelector('.content-area').getBoundingClientRect();
    const box = document.querySelector('.vfs-desktop-icons');
    const b = box.getBoundingClientRect();
    const icons = [...document.querySelectorAll('.vfs-desktop-icon')];
    const hidden = icons.filter(el => {
        const r = el.getBoundingClientRect();
        return r.right > Math.min(area.right, b.right) + 1 || r.bottom > Math.min(area.bottom, b.bottom) + 1;
    }).map(el => el.textContent);
    const cs = getComputedStyle(box);
    return {
        area: [area.width, area.height].map(Math.round),
        box: [b.width, b.height].map(Math.round),
        scroll: [box.scrollWidth, box.scrollHeight],
        overflow: cs.overflow,
        icons: icons.length,
        hidden: hidden.length,
        firstHidden: hidden.slice(0, 5),
    };
});
console.log(JSON.stringify(report, null, 1));
await page.screenshot({ path: `testing/screenshots/desktop-overflow-${COUNT}-${W}x${H}.png` });
await browser.close();
