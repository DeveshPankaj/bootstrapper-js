// Maximizing a window by double-clicking its header fills the desktop area edge to
// edge, the same rect as dragging the header to the top edge (snap "maximize"), and a
// second double-click restores the old size.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-window-maximize.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));

const rectOf = (sel) => page.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
}, sel);
const same = (a, b) => ['x', 'y', 'w', 'h'].every(k => Math.abs(a[k] - b[k]) <= 1);
const openNotepad = async () => {
    await page.evaluate(() => document.querySelectorAll('.window').forEach(w => w.remove()));
    await page.evaluate(() => window.platform.host.openWindow('ui.notepad'));
    await until(() => page.evaluate(() => !!document.querySelector('.window:not(.hidden) .window-header')), 20000);
    await sleep(800);
};

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    const area = await rectOf('.content-area');

    // Snap: drag the header to the top edge.
    await openNotepad();
    const before = await rectOf('.window');
    const head = await rectOf('.window .window-header');
    await page.mouse.move(head.x + head.w / 2, head.y + head.h / 2);
    await page.mouse.down();
    await page.mouse.move(area.x + area.w / 2, area.y + 60, { steps: 8 });
    await page.mouse.move(area.x + area.w / 2, area.y + 5, { steps: 8 });
    await page.mouse.up();
    await sleep(300);
    const snapped = await rectOf('.window');
    check('snapping to the top fills the desktop area', same(snapped, area), JSON.stringify({ snapped, area }));

    // Double-click the header.
    await openNotepad();
    const normal = await rectOf('.window');
    const head2 = await rectOf('.window .window-header');
    await page.mouse.dblclick(head2.x + head2.w / 2, head2.y + head2.h / 2);
    await sleep(300);
    const maximized = await rectOf('.window');
    check('double-clicking the header maximizes to the same rect as the snap', same(maximized, snapped), JSON.stringify({ maximized, snapped }));

    const head3 = await rectOf('.window .window-header');
    await page.mouse.dblclick(head3.x + head3.w / 2, head3.y + head3.h / 2);
    await sleep(300);
    const restored = await rectOf('.window');
    check('a second double-click restores the size', same(restored, normal), JSON.stringify({ restored, normal, before }));

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', err.message);
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
