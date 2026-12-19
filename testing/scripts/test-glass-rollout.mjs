// Glass rollout: the default apps and desktop surfaces follow the light/dark mode.
//   - Notepad, Markdown, Image Viewer and Audio Player windows use the glass material
//     and their document follows the mode (dark text in light mode, light text in dark);
//   - the desktop context menu, toasts and widget cards switch with the mode;
//   - the dock frame is told the mode ('ui.appearance');
//   - App Drawer and Spotlight overlays switch with the mode.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-glass-rollout.mjs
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
// Relative luminance of a CSS colour string's RGB (alpha ignored): 0 black … 1 white.
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));

const frameWith = (sel, timeout = 20000) => until(async () => {
    for (const f of page.frames()) if (await f.locator(sel).count().catch(() => 0)) return f;
    return null;
}, timeout);
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(300); };
const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach(w => w.remove()));

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await page.evaluate(async () => {
        window.fs.writeFileSync('/home/user1/g.js', 'const a = 1; // hi');
        window.fs.writeFileSync('/home/user1/g.xml', '<root><item id="1">text</item></root>');
        window.fs.writeFileSync('/home/user1/g.webp', window.Buffer.from(await (await fetch('/public/wp-12.webp')).arrayBuffer()));
    });

    // ── App windows ──
    const apps = [
        { name: 'Notepad', open: ['ui.notepad', '/home/user1/g.js'], sel: '.cm-content', text: '.cm-line' },
        { name: 'XML Viewer', open: ['ui.xml-parser', '/home/user1/g.xml'], sel: '.xv-tree .xv-row', text: '.xv-name' },
        { name: 'Image Viewer', open: ['ui.imageviewer', '/home/user1/g.webp'], sel: '.iv-toolbar', text: '.iv-name' },
        { name: 'Audio Player', open: ['ui.audioplayer'], sel: '.player-layout', text: '.playlist-header' },
    ];
    for (const app of apps) {
        await closeAll();
        await setMode('dark');
        await page.evaluate((a) => window.platform.host.openWindow(...a), app.open);
        const f = await frameWith(app.sel, 30000);
        if (!f) { check(`${app.name}: window opens`, false); continue; }
        const glass = await page.evaluate(() => [...document.querySelectorAll('.window')].some(w => w.classList.contains('material-glass')));
        const darkText = lum(await f.evaluate((s) => getComputedStyle(document.querySelector(s)).color, app.text));
        await setMode('light');
        const attr = await f.evaluate(() => document.documentElement.getAttribute('data-appearance'));
        const lightText = lum(await f.evaluate((s) => getComputedStyle(document.querySelector(s)).color, app.text));
        check(`${app.name}: glass window that follows the mode`, glass && attr === 'light' && darkText > 0.6 && lightText < 0.35, JSON.stringify({ glass, attr, darkText: +darkText.toFixed(2), lightText: +lightText.toFixed(2) }));
        if (app.name === 'Notepad') {
            // The activity bar icons sit in the middle of their buttons: the icon-font rule
            // (display: inline-block) must not override the button's flex centring.
            const btns = await f.evaluate(() => [...document.querySelectorAll('.np-activity .np-act')].map(b => {
                const s = getComputedStyle(b);
                return { icon: b.textContent, display: s.display, justify: s.justifyContent, align: s.alignItems };
            }));
            const ok = btns.length >= 2 && btns.every(b => b.display.endsWith('flex') && b.justify === 'center' && b.align === 'center');
            check('Notepad: activity bar icons are centred in their buttons', ok, JSON.stringify(btns));
        }
    }
    await closeAll();

    // ── Desktop surfaces ──
    const surfaces = async () => page.evaluate(() => {
        window.platform.host.callCommand('notify', { title: 'Glass', body: 'test', duration: 4000 });
        const menu = document.querySelector('.contextmenu .ctx-panel'); // the glass is on the panel
        const widget = document.querySelector('.widgets-panel .widget');
        const toast = document.getElementById('__toast_container__')?.lastElementChild || [...document.body.querySelectorAll('div')].filter(d => d.textContent === 'Glasstest').pop();
        const pick = (el) => el ? { bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color } : null;
        return { menu: pick(menu), widget: pick(widget), toast: pick(toast) };
    });
    await setMode('dark');
    const dark = await surfaces();
    await setMode('light');
    const light = await surfaces();
    for (const k of ['menu', 'widget', 'toast']) {
        const ok = dark[k] && light[k] && lum(dark[k].color) > 0.6 && lum(light[k].color) < 0.35 && lum(light[k].bg) > lum(dark[k].bg);
        check(`desktop ${k} switches with the mode`, !!ok, JSON.stringify({ dark: dark[k], light: light[k] }));
    }

    // ── Dock ──
    const dock = await until(async () => page.frames().find(f => f.url().startsWith('about:srcdoc') || f.name() === 'vfs-dock') && await frameWith('#dock', 5000), 20000);
    if (dock) {
        await setMode('light');
        const lightAttr = await until(() => dock.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'light'), 5000);
        await setMode('dark');
        const darkAttr = await until(() => dock.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'dark'), 5000);
        check('the dock is told the mode', !!lightAttr && !!darkAttr);
    } else check('the dock is told the mode', false, 'dock frame not found');

    // ── App Drawer and Spotlight ──
    for (const [cmd, sel] of [['ui.app-drawer', '#__app-drawer-root__ .ad-label'], ['spotlight', '.wos-spotlight-input']]) {
        const read = async () => {
            await page.evaluate((c) => window.platform.host.callCommand(c), cmd);
            const c = await until(() => page.evaluate((s) => { const el = document.querySelector(s); return el && getComputedStyle(el).color; }, sel), 5000);
            await page.keyboard.press('Escape');
            await sleep(300);
            return c;
        };
        await setMode('dark');
        const d = await read();
        await setMode('light');
        const l = await read();
        check(`${cmd}: text follows the mode`, !!d && !!l && lum(d) > 0.6 && lum(l) < 0.35, JSON.stringify({ d, l }));
    }

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', err.message);
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
