// Prints the positioning of the content area's children and the dock size,
// for sizing the desktop icon area.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-desktop-container.mjs
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await new Promise(r => setTimeout(r, 3000));
console.log(JSON.stringify(await page.evaluate(() => {
    const d = (el) => { const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        return { tag: el.tagName, cls: el.className, pos: cs.position, display: cs.display, z: cs.zIndex, inset: [cs.top, cs.right, cs.bottom, cs.left].join(' '), rect: [r.x, r.y, r.width, r.height].map(Math.round) } };
    const area = document.querySelector('.content-area');
    const dock = document.getElementById('vfs-dock-iframe');
    return {
        area: d(area),
        children: [...area.children].map(d),
        desktopChain: (() => { const out = []; let el = document.querySelector('.vfs-desktop-icons'); while (el && el !== area) { out.push(d(el)); el = el.parentElement } return out })(),
        dock: dock && { ...d(dock), transform: getComputedStyle(dock).transform },
        dockVar: getComputedStyle(document.documentElement).getPropertyValue('--vfs-dock-height') || getComputedStyle(document.body).getPropertyValue('--vfs-dock-height'),
        bodyCls: document.body.className,
    };
}), null, 1));
await browser.close();
