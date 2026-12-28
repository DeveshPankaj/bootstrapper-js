// Windows and desktop widgets stay on screen when the screen changes size
// (src/shared/fit-rect.ts, fitWindow in src/core/window-manager.ts, WidgetItem in
// src/core/layout/index.tsx):
//   - widgets: dragged positions are kept from the nearest edges; on a smaller screen every widget
//     is inside the desktop, a widget by the bottom-right corner stays by it, and an old saved
//     position far off screen comes back in;
//   - windows: a window moved to the far right comes back in on a smaller screen (shrunk if it
//     must) and returns to its own size and place when the screen grows again; a maximized window
//     fills the new area; a window snapped to the left half stays the left half; a window
//     minimized meanwhile is inside when restored; moving it after a shrink makes that its place;
//     a window still on the default geometry isn't touched;
//   - the tiling style re-tiles: two windows still split the smaller desktop.
// Screenshots: testing/screenshots/glass-ui/fit-on-resize-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-fit-on-resize.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 10000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const BIG = { width: 1400, height: 900 };
const SMALL = { width: 820, height: 600 };

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: BIG });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await until(() => page.locator('.widgets-panel .widget').count(), 15000);

const resize = async (size) => { await page.setViewportSize(size); await sleep(400); };
const rect = (sel) => page.evaluate((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }, sel);
const inside = (r, a, slack = 1) => r && a && r.left >= a.left - slack && r.top >= a.top - slack && r.right <= a.right + slack && r.bottom <= a.bottom + slack;
const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 12, from.y + ((to.y - from.y) * i) / 12);
    await page.mouse.up();
    await sleep(200);
};

// ── widgets ──────────────────────────────────────────────────────────────────
const widgetNames = await page.evaluate(() => [...document.querySelectorAll('.widgets-panel .widget')].map((w) => w.dataset.widget));
check('the default widgets are on the desktop', widgetNames.length >= 2, widgetNames.join(', '));
const [wA, wB] = widgetNames;
const wsel = (n) => `.widgets-panel .widget[data-widget="${n}"]`;
// Drag A to the bottom-right corner, B to the left middle.
let ra = await rect(wsel(wA));
let panel = await rect('.widgets-panel');
await drag({ x: ra.left + 20, y: ra.top + ra.height / 2 }, { x: panel.right - ra.width + 20 - 30, y: panel.bottom - ra.height / 2 - 40 });
let rb = await rect(wsel(wB));
await drag({ x: rb.left + 20, y: rb.top + rb.height / 2 }, { x: panel.left + 260, y: panel.top + 300 });
const saved = await page.evaluate(() => JSON.parse(window.fs.readFileSync('/etc/widgets/positions.json', 'utf8')));
check('a widget dropped by the bottom-right corner is saved from the right and bottom edges',
    typeof saved[wA]?.right === 'number' && typeof saved[wA]?.bottom === 'number' && saved[wA].left === undefined, JSON.stringify(saved[wA]));
check('a widget dropped on the left is saved from the left and top edges',
    typeof saved[wB]?.left === 'number' && typeof saved[wB]?.top === 'number', JSON.stringify(saved[wB]));
const distBig = { right: panel.right - (await rect(wsel(wA))).right, bottom: panel.bottom - (await rect(wsel(wA))).bottom };
await page.screenshot({ path: `${OUT}/fit-on-resize-big.png` });

await resize(SMALL);
panel = await rect('.widgets-panel');
const allIn = await page.evaluate(() => {
    const p = document.querySelector('.widgets-panel').getBoundingClientRect();
    return [...document.querySelectorAll('.widgets-panel .widget')].map((w) => {
        const r = w.getBoundingClientRect();
        return { name: w.dataset.widget, ok: r.left >= p.left - 1 && r.top >= p.top - 1 && r.right <= p.right + 1 && r.bottom <= p.bottom + 1, r: [r.left, r.top, r.right, r.bottom].map(Math.round) };
    });
});
check('on a smaller screen every widget is inside the desktop', allIn.every((w) => w.ok), JSON.stringify(allIn));
ra = await rect(wsel(wA));
check('the bottom-right widget stays the same distance from the right and bottom edges',
    Math.abs((panel.right - ra.right) - distBig.right) <= 2 && Math.abs((panel.bottom - ra.bottom) - distBig.bottom) <= 2,
    `${JSON.stringify(distBig)} → right ${Math.round(panel.right - ra.right)}, bottom ${Math.round(panel.bottom - ra.bottom)}`);
await page.screenshot({ path: `${OUT}/fit-on-resize-small.png` });
await resize(BIG);
check('back on the big screen the left widget is where it was dropped', await until(async () => {
    const r = await rect(wsel(wB)); const p = await rect('.widgets-panel');
    return Math.abs(r.left - p.left - saved[wB].left) <= 2 && Math.abs(r.top - p.top - saved[wB].top) <= 2;
}, 3000));

// An old-format position far off screen.
await page.evaluate((n) => {
    const p = JSON.parse(window.fs.readFileSync('/etc/widgets/positions.json', 'utf8'));
    p[n] = { top: 2400, left: 3600 };
    window.fs.writeFileSync('/etc/widgets/positions.json', JSON.stringify(p));
}, wB);
await page.evaluate(() => window.fs.whenFlushed?.());
await page.reload();
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.locator(wsel(wB)).count(), 15000);
await sleep(500);
check('an old saved position far off screen comes back inside', inside(await rect(wsel(wB)), await rect('.widgets-panel')), JSON.stringify(await rect(wsel(wB))));

// ── windows ──────────────────────────────────────────────────────────────────
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
const area = () => rect('.content-area');
const open = async (cmd, ...args) => {
    const n0 = await page.locator('.window').count();
    await page.evaluate(({ cmd, args }) => window.platform.host.openNewWindow(cmd, ...args), { cmd, args });
    await until(async () => (await page.locator('.window').count()) > n0);
    await sleep(500);
    return page.evaluate(() => { const ws = [...document.querySelectorAll('.window')]; return ws[ws.length - 1].dataset.pid; });
};
const winSel = (pid) => `.window[data-pid="${pid}"]`;
const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach((w) => w.remove()));

// A window moved to the bottom-right corner (all of it on screen).
let pid = await open('explorer', '/home/user1');
let w = await rect(winSel(pid));
let a = await area();
await drag({ x: w.left + w.width / 2, y: w.top + 14 }, { x: a.right - w.width / 2 - 20, y: a.bottom - w.height + 14 - 20 });
const moved = await rect(winSel(pid));
check('a window moved to the bottom-right corner', inside(moved, a) && moved.right > SMALL.width && moved.bottom > SMALL.height, JSON.stringify(moved));
const ownRect = await page.evaluate((s) => { const el = document.querySelector(s); return { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight }; }, winSel(pid));
await resize(SMALL);
a = await area();
w = await rect(winSel(pid));
check('on a smaller screen the window is back inside the desktop', inside(w, a), `${JSON.stringify(w)} in ${JSON.stringify(a)}`);
check('…shrunk only as much as it had to', w.width <= a.width + 1 && w.height <= a.height + 1, JSON.stringify(w));
await page.screenshot({ path: `${OUT}/fit-on-resize-window-small.png` });
await resize(BIG);
const back = await page.evaluate((s) => { const el = document.querySelector(s); return { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight, fit: el.dataset.fitFrom || null }; }, winSel(pid));
check('back on the big screen it has its own size and place again',
    Math.abs(back.left - ownRect.left) <= 1 && Math.abs(back.top - ownRect.top) <= 1 && Math.abs(back.width - ownRect.width) <= 1 && Math.abs(back.height - ownRect.height) <= 1 && !back.fit,
    `${JSON.stringify(ownRect)} → ${JSON.stringify(back)}`);

// One dragged partly past the edge comes all the way in, and stays in.
w = await rect(winSel(pid));
await drag({ x: w.left + w.width / 2, y: w.top + 14 }, { x: w.left + w.width / 2 + 150, y: w.top + 14 });
check('a window can be dragged partly past the right edge', (await rect(winSel(pid))).right > (await area()).right);
await resize(SMALL);
await resize(BIG);
check('after the screen changes size it is all the way inside', inside(await rect(winSel(pid)), await area()), JSON.stringify(await rect(winSel(pid))));

// Moving it while shrunk makes that its place.
await resize(SMALL);
w = await rect(winSel(pid));
a = await area();
// Sideways only where there's room (Files opens wider than the small screen, so it fills it): a window
// dragged partly off the edge is brought back in, as checked above.
const dx = w.left - a.left >= 40 ? -40 : a.right - w.right >= 40 ? 40 : 0;
await drag({ x: w.left + w.width / 2, y: w.top + 14 }, { x: w.left + w.width / 2 + dx, y: w.top + 14 + 30 });
const placed = await rect(winSel(pid));
await resize(BIG);
const after = await rect(winSel(pid));
check('a window moved after shrinking stays where it was put when the screen grows', Math.abs(after.left - placed.left) <= 1 && Math.abs(after.top - placed.top) <= 1 && Math.abs(after.width - placed.width) <= 1, `${JSON.stringify(placed)} → ${JSON.stringify(after)}`);

// Minimized meanwhile.
await drag({ x: after.left + after.width / 2, y: after.top + 14 }, { x: (await area()).right - 60, y: after.top + 14 });
await page.evaluate((p) => { const s = window.platform.host.callCommand; return s('process.focus', Number(p)); }, pid).catch(() => {});
await page.evaluate((s) => document.querySelector(s).classList.add('minimized'), winSel(pid));
await resize(SMALL);
await page.evaluate((p) => window.platform.host.callCommand('process.focus', Number(p)), pid);
await sleep(300);
check('a window minimized while the screen shrank is inside when restored', inside(await rect(winSel(pid)), await area()), JSON.stringify(await rect(winSel(pid))));
await resize(BIG);
await closeAll();

// Maximized.
pid = await open('explorer', '/home/user1');
await page.locator(`${winSel(pid)} .window-header`).first().dblclick({ position: { x: 200, y: 10 } });
await until(() => page.evaluate((s) => document.querySelector(s)?.getAttribute('data-fullscreen') === 'true', winSel(pid)), 3000);
await resize(SMALL);
w = await rect(winSel(pid)); a = await area();
check('a maximized window fills the smaller desktop', Math.abs(w.width - a.width) <= 1 && Math.abs(w.height - a.height) <= 1 && inside(w, a), `${JSON.stringify(w)} vs ${JSON.stringify(a)}`);
await resize(BIG);
w = await rect(winSel(pid)); a = await area();
check('…and the bigger one again', Math.abs(w.width - a.width) <= 1 && Math.abs(w.height - a.height) <= 1, `${JSON.stringify(w)} vs ${JSON.stringify(a)}`);
await closeAll();

// Snapped to the left half.
pid = await open('explorer', '/home/user1');
w = await rect(winSel(pid)); a = await area();
await drag({ x: w.left + w.width / 2, y: w.top + 14 }, { x: a.left + 8, y: a.top + a.height / 2 });
const snap = await page.evaluate((s) => document.querySelector(s).dataset.snap, winSel(pid));
check('dragging to the left edge snaps the window to the left half', snap === 'left', snap);
await resize(SMALL);
w = await rect(winSel(pid)); a = await area();
check('on a smaller screen it is still the left half', Math.abs(w.left - a.left) <= 1 && Math.abs(w.width - Math.floor(a.width / 2)) <= 1 && Math.abs(w.height - a.height) <= 1, `${JSON.stringify(w)} vs ${JSON.stringify(a)}`);
await resize(BIG);
await closeAll();

// A window on the default geometry (the sandboxed page viewer sets no size; the portfolio page is a default file).
pid = await open('ui.sandboxed-app', '/home/user1/index.html');
const styleBefore = await page.evaluate((s) => document.querySelector(s).getAttribute('style') || '', winSel(pid));
await resize(SMALL);
const styleAfter = await page.evaluate((s) => document.querySelector(s).getAttribute('style') || '', winSel(pid));
check('a window still on the default geometry is left to CSS (no inline size added)', !/width|left/.test(styleAfter) || styleAfter === styleBefore, `${styleBefore} → ${styleAfter}`);
check('…and it fits', inside(await rect(winSel(pid)), await area()));
await resize(BIG);
await closeAll();

// The tiling style: two windows split the desktop, and still do after it shrinks.
const setStyle = (id) => page.evaluate((id) => {
    const p = '/etc/managers.json';
    const cfg = window.fs.existsSync(p) ? JSON.parse(window.fs.readFileSync(p, 'utf8')) : {};
    cfg.windowManager = id;
    window.fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
}, id);
await setStyle('tiling');
const p1 = await open('explorer', '/home/user1');
const p2 = await open('explorer', '/tmp');
const halves = async () => {
    const a = await area(); const l = await rect(winSel(p1)); const r = await rect(winSel(p2));
    return l && r && Math.abs(l.left - a.left) <= 1 && Math.abs(r.right - a.right) <= 1
        && Math.abs(l.right - r.left) <= 1 && Math.abs(l.height - a.height) <= 1 && Math.abs(r.height - a.height) <= 1
        && { a, l, r };
};
check('tiling: two windows split the desktop', await until(halves, 3000), JSON.stringify([await rect(winSel(p1)), await rect(winSel(p2)), await area()]));
await resize(SMALL);
check('tiling: they still split it on a smaller screen', await until(halves, 3000), JSON.stringify([await rect(winSel(p1)), await rect(winSel(p2)), await area()]));
await page.screenshot({ path: `${OUT}/fit-on-resize-tiling-small.png` });
await resize(BIG);
check('tiling: and on the bigger one again', await until(halves, 3000));
await setStyle('default');

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
