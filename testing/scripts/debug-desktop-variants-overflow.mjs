// For each desktop variant, fills /home/user1 with files and reports how many
// icons end up outside the visible desktop (and can't be scrolled to).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-desktop-variants-overflow.mjs [count]
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const COUNT = Number(process.argv[2] || 120);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const VARIANTS = ['default', 'windows-tiles', 'scifi', 'interactive'];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) window.fs.writeFileSync(`/home/user1/file-${String(i).padStart(3, '0')}.txt`, 'x');
    await window.fs.whenFlushed?.();
}, COUNT);

for (const id of VARIANTS) {
    await page.evaluate((id) => window.platform.host.callCommand('open-vfs-desktop', id), id);
    await sleep(2500);
    const r = await page.evaluate(() => {
        const area = document.querySelector('.content-area').getBoundingClientRect();
        const mount = document.querySelector('.content-area > .desktop');
        // Icon roots: the outermost elements whose text is exactly one file name.
        const roots = [...mount.querySelectorAll('*')].filter(el => /^file-\d{3}\.txt$/.test(el.textContent.trim()) && !/^file-\d{3}\.txt$/.test(el.parentElement.textContent.trim()));
        const hidden = roots.filter(el => {
            const r = el.getBoundingClientRect();
            return r.right > area.right + 1 || r.bottom > area.bottom + 1;
        });
        return { found: roots.length, hidden: hidden.length };
    });
    console.log(id.padEnd(14), JSON.stringify(r));
    await page.screenshot({ path: `testing/screenshots/desktop-overflow-${id}.png` });
}
await browser.close();
