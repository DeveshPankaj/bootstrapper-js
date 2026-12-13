// Desktop icons never end up off screen. With more files on the desktop than fit, every
// desktop variant (and the compiled fallback) keeps its icon area inside the visible desktop,
// above a dock drawn over it, and every icon is on screen or can be scrolled to by the user
// (an overflow: hidden axis doesn't count, even though scripts can scroll it).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-desktop-overflow.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const FILES = 150;
const VARIANTS = [
    // id, icon area, icon, wheel scrolls sideways
    ['default', '.vfs-desktop-icons', '.vfs-desktop-icon', true],
    ['windows-tiles', '.wt-grid', '.wt-tile', false],
    ['scifi', '.sf-grid', '.sf-icon', true],
    ['interactive', '.ix-grid', '.ix-icon', true],
    ['no-such-variant', '.desktop-icons', '.desktop-item', false], // the compiled fallback
];

let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

// Measures one variant: where its icon area sits, and whether each icon can be reached.
const measure = (page, boxSel, iconSel) => page.evaluate(([boxSel, iconSel]) => {
    const area = document.querySelector('.content-area').getBoundingClientRect();
    const overlay = document.body.classList.contains('vfs-dock-active') && !document.body.classList.contains('vfs-dock-occupy');
    const dockH = overlay ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--vfs-dock-height')) || 0 : 0;
    const visible = { left: area.left, top: area.top, right: area.right, bottom: area.bottom - dockH };
    const box = document.querySelector(boxSel);
    const b = box.getBoundingClientRect();
    const cs = getComputedStyle(box);
    const userScrolls = { x: /auto|scroll/.test(cs.overflowX), y: /auto|scroll/.test(cs.overflowY) };
    const icons = [...box.querySelectorAll(iconSel)];
    const unreachable = [];
    const offscreen = [];
    for (const el of icons) {
        // Position within the scrolled content.
        let r = el.getBoundingClientRect();
        const x = r.left - b.left + box.scrollLeft, y = r.top - b.top + box.scrollTop;
        const needX = x + r.width > box.clientWidth + 1, needY = y + r.height > box.clientHeight + 1;
        if ((needX && !userScrolls.x) || (needY && !userScrolls.y)) { unreachable.push(el.textContent); continue; }
        box.scrollLeft = needX ? x - 8 : 0;
        box.scrollTop = needY ? y - 8 : 0;
        r = el.getBoundingClientRect();
        const inBox = r.left >= b.left - 1 && r.right <= b.left + box.clientWidth + 1 && r.top >= b.top - 1 && r.bottom <= b.top + box.clientHeight + 1;
        const onScreen = r.left >= visible.left - 1 && r.right <= visible.right + 1 && r.top >= visible.top - 1 && r.bottom <= visible.bottom + 1;
        if (!inBox || !onScreen) offscreen.push(el.textContent);
    }
    box.scrollLeft = 0; box.scrollTop = 0;
    // The lowest icon of the first column that shows without scrolling takes clicks (a
    // pinned dock doesn't cover it).
    const firstCol = icons.filter(el => {
        const r = el.getBoundingClientRect();
        return Math.abs(r.left - icons[0].getBoundingClientRect().left) < 2 && r.bottom <= b.top + box.clientHeight + 1;
    });
    const low = firstCol[firstCol.length - 1];
    const lr = low.getBoundingClientRect();
    const hit = document.elementFromPoint(lr.left + lr.width / 2, lr.top + lr.height / 2);
    return {
        icons: icons.length,
        boxInside: b.bottom <= visible.bottom + 1 && b.right <= visible.right + 1 && b.top >= visible.top - 1,
        box: [b.left, b.top, b.right, b.bottom].map(Math.round), visible: Object.values(visible).map(Math.round), dockH,
        scrolls: box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1,
        unreachable: unreachable.length, offscreen: offscreen.length, sample: [...unreachable, ...offscreen].slice(0, 3),
        lowHit: !!hit && low.contains(hit), lowName: low.textContent,
    };
}, [boxSel, iconSel]);

const browser = await chromium.launch();
const errors = [];

for (const [w, h] of [[1280, 720], [900, 600]]) {
    const context = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));
    await page.goto(BASE);
    await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
    await page.evaluate(async (n) => {
        for (let i = 0; i < n; i++) window.fs.writeFileSync(`/home/user1/doc-${String(i).padStart(3, '0')}.txt`, 'x');
        await window.fs.whenFlushed?.();
    }, FILES);
    await page.reload();
    await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
    const expected = await page.evaluate(() => window.fs.readdirSync('/home/user1').length);

    for (const [id, boxSel, iconSel, wheel] of VARIANTS) {
        const tag = `${w}x${h} ${id}`;
        if (id !== 'default') await page.evaluate((id) => window.platform.host.callCommand('open-vfs-desktop', id), id);
        const ready = await until(() => page.evaluate(([b, i, n]) => document.querySelector(b)?.querySelectorAll(i).length === n, [boxSel, iconSel, expected]), 20000);
        check(`${tag}: all ${expected} icons render`, !!ready);
        if (!ready) continue;
        await sleep(300);
        const m = await measure(page, boxSel, iconSel);
        check(`${tag}: icon area stays inside the visible desktop`, m.boxInside, `box ${m.box} visible ${m.visible}`);
        check(`${tag}: there are more icons than fit, so it scrolls`, m.scrolls);
        check(`${tag}: no icon is cut off`, m.unreachable === 0, m.unreachable ? `${m.unreachable} can't be scrolled to, e.g. ${m.sample}` : '');
        check(`${tag}: every icon can be brought on screen`, m.offscreen === 0, m.offscreen ? `${m.offscreen}, e.g. ${m.sample}` : '');
        check(`${tag}: the lowest icon takes clicks (the dock doesn't cover it)`, m.lowHit, m.lowName);
        if (wheel) {
            const before = await page.evaluate((b) => document.querySelector(b).scrollLeft, boxSel);
            const r = await page.evaluate((i) => { const x = document.querySelector(i).getBoundingClientRect(); return { x: x.left + x.width / 2, y: x.top + x.height / 2 }; }, iconSel);
            await page.mouse.move(r.x, r.y);
            await page.mouse.wheel(0, 300);
            const after = await until(() => page.evaluate(([b, v]) => { const s = document.querySelector(b).scrollLeft; return s > v ? s : 0; }, [boxSel, before]), 3000);
            check(`${tag}: the mouse wheel scrolls the columns sideways`, !!after, `scrollLeft ${before} → ${after}`);
            await page.evaluate((b) => { document.querySelector(b).scrollLeft = 0; }, boxSel);
        }
        if (w === 1280) await page.screenshot({ path: `testing/screenshots/desktop-overflow-${id}.png` });
    }

    // Back to the default desktop: with only a few files it's still a narrow column at the left.
    await page.evaluate(async () => {
        for (const n of window.fs.readdirSync('/home/user1')) if (/^doc-\d+\.txt$/.test(n)) window.fs.unlinkSync(`/home/user1/${n}`);
        await window.fs.whenFlushed?.();
    });
    await page.evaluate(() => window.platform.host.callCommand('open-vfs-desktop', 'default'));
    const few = await until(() => page.evaluate(() => {
        const box = document.querySelector('.vfs-desktop-icons');
        if (!box || box.querySelectorAll('.vfs-desktop-icon').length > 10) return null;
        return { width: Math.round(box.getBoundingClientRect().width), scrolls: box.scrollWidth > box.clientWidth + 1 };
    }), 20000);
    check(`${w}x${h} default with few files: one narrow column, no scrolling`, few && few.width < 120 && !few.scrolls, JSON.stringify(few));
    await context.close();
}

check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
