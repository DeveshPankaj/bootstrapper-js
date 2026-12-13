// Alpine WASM (opt/apps/alpine-wasm): boots Linux in v86, types in its terminal, uses the
// serial bridge (/dev/ttyS1) both ways with the command responder, switches to KolibriOS
// (with the confirm), follows light/dark, and boots again from the cached images.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-alpine-wasm.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SHOTS = 'testing/screenshots';
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', d => d.dismiss().catch(() => {}));

await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
check('app installs', await ensureApp(page, 'alpine-wasm', 'ui.alpine-wasm'));

await page.evaluate(() => window.platform.host.openWindow('ui.alpine-wasm'));
const frame = await until(async () => {
    for (const f of page.frames()) if (f.url().includes('alpine-wasm/main.html') && await f.locator('#app').count()) return f;
    return null;
}, 20000);
check('page loads in the window', !!frame);
if (!frame) { await browser.close(); process.exit(1); }

// The window's body is a frame that holds the app's own frame (main.html).
const findWindow = () => [...document.querySelectorAll('.window')]
    .find(el => [...el.querySelectorAll('iframe')].some(f => { try { return !!f.contentDocument?.querySelector('iframe[src*="alpine-wasm"]'); } catch (_) { return false; } }));
await page.evaluate(`window.__findAlpineWindow = ${findWindow.toString()}`);
const win = await page.evaluate(() => {
    const w = window.__findAlpineWindow();
    const r = w.getBoundingClientRect();
    return { glass: w.classList.contains('material-glass'), width: Math.round(r.width), height: Math.round(r.height) };
});
check('window uses the glass material', win.glass);
check('window opens large enough for the terminal', win.width >= 900 && win.height >= 600, `${win.width}×${win.height}`);
check('first paint follows the appearance (hash)', await frame.evaluate(() => document.documentElement.dataset.appearance) === 'dark');

const st = () => frame.evaluate(() => ({ state: window.__alpine.state, text: document.getElementById('status-text').textContent, overlay: !document.getElementById('boot-overlay').hidden }));
const s0 = await st();
check('boot shows the progress overlay', s0.overlay && ['loading', 'booting', 'running'].includes(s0.state), JSON.stringify(s0));

// ── Linux boots to a shell
const t0 = Date.now();
const running = await until(async () => (await st()).state === 'running', 90000);
check('Linux reaches Running', !!running, `${((Date.now() - t0) / 1000).toFixed(1)}s`);
const s1 = await st();
check('status pill says Running, overlay gone', s1.text === 'Running' && !s1.overlay, JSON.stringify(s1));
const termText = () => frame.evaluate(() => {
    const b = window.__alpine.term.buffer.active;
    const out = [];
    for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true));
    return out.join('\n');
});
const firstScreen = await termText();
check('terminal opens on the banner and the prompt', /Buildroot Linux 5\.6/.test(firstScreen) && /~%/.test(firstScreen), JSON.stringify(firstScreen.trim().slice(0, 200)));
check("the image's copy.sh-only boot lines are held back", !/host9p|udhcpc|kernel: \d/.test(firstScreen));
await page.screenshot({ path: `${SHOTS}/alpine-after-1-linux.png` });

// ── Typing in the terminal
await frame.locator('.xterm-helper-textarea').focus();
await page.keyboard.type('echo $((6*7))answer\n', { delay: 10 });
check('terminal runs a typed command', !!await until(async () => /\n42answer/.test(await termText()), 10000));

// ── Bridge: VM → panel, badge while away
const msgs = () => frame.evaluate(() => [...document.querySelectorAll('#ipc-log .msg')].map(m => ({
    dir: m.classList.contains('out') ? 'out' : 'in',
    body: m.querySelector('.msg-body').textContent,
    exit: m.querySelector('.exit')?.textContent || null,
})));
await page.keyboard.type('echo badge-test > /dev/ttyS1\n', { delay: 5 });
check('a guest line while on Terminal raises the Bridge badge', !!await until(() => frame.evaluate(() => {
    const b = document.getElementById('ipc-badge'); return !b.hidden && b.textContent === '1';
}), 8000));
await frame.locator('#tab-ipc').click({ force: true });
check('opening Bridge clears the badge', await frame.evaluate(() => document.getElementById('ipc-badge').hidden));
check('the guest line is in the log', (await msgs()).some(m => m.dir === 'in' && m.body === 'badge-test'), JSON.stringify(await msgs()));

// ── Responder: panel → VM → panel
check('Start responder is enabled once Linux runs', await frame.evaluate(() => !document.getElementById('btn-setup-bridge').disabled));
await frame.locator('#btn-setup-bridge').click({ force: true });
check('responder starts', !!await until(() => frame.evaluate(() => window.__alpine.responder === 'on'), 12000));
check('quick commands appear with the responder', await frame.evaluate(() => !document.getElementById('ipc-chips').hidden));
check('the Start button gives way to the running tag', await frame.evaluate(() => document.getElementById('bridge-actions').hidden && document.getElementById('bridge-state').textContent === 'Responder running'));
await frame.locator('#ipc-input').fill('uname -r');
await frame.locator('#ipc-input').press('Enter');
const reply = await until(async () => (await msgs()).find(m => m.dir === 'in' && m.exit), 10000);
check('a sent command comes back with its output', reply && /5\.6\.\d+/.test(reply.body), JSON.stringify(reply));
check('the reply carries exit 0', reply && reply.exit === 'exit 0');
await frame.locator('#ipc-chips .chip[data-cmd="free -m"]').click({ force: true });
check('a quick command chip runs', !!await until(async () => (await msgs()).some(m => m.dir === 'in' && /Mem:/.test(m.body) && m.exit === 'exit 0'), 10000));
await frame.locator('#ipc-input').fill('false');
await frame.locator('#ipc-input').press('Enter');
check('a failing command shows its exit code', !!await until(async () => {
    const all = await msgs(); const last = all[all.length - 1];
    return last && last.dir === 'in' && last.exit === 'exit 1' && last.body === 'no output';
}, 10000));
await frame.locator('#ipc-input').press('ArrowUp');
check('Up recalls the last sent line', await frame.locator('#ipc-input').inputValue() === 'false');
await frame.locator('#ipc-input').fill('');
await sleep(400);
await page.screenshot({ path: `${SHOTS}/alpine-after-2-bridge.png` });

// ── About
await frame.locator('.tab[data-tab="about"]').click({ force: true });
await sleep(300);
const about = await frame.evaluate(() => document.getElementById('panel-about').innerText);
check('About describes the real system (Buildroot, no Node.js/apk)', /Buildroot/.test(about) && !/apk add|Node\.js/i.test(about));
check('About marks the running OS', await frame.evaluate(() => !document.querySelector('.card[data-os="linux"] .current').hidden));
await page.screenshot({ path: `${SHOTS}/alpine-after-3-about.png` });

// ── Switching OS asks first once the VM was used
await frame.locator('#mode-btns .mode-btn[data-mode="kolibri"]').click({ force: true });
const dlg = await until(() => frame.evaluate(() => !document.getElementById('dialog').hidden && document.getElementById('dlg-title').textContent), 3000);
check('switching a used VM asks first', dlg === 'Switch to KolibriOS?', String(dlg));
await sleep(350);
await page.screenshot({ path: `${SHOTS}/alpine-after-4-confirm.png` });
await frame.locator('#dlg-cancel').click({ force: true });
await sleep(300);
check('Cancel keeps Linux running', await frame.evaluate(() => window.__alpine.mode === 'linux' && window.__alpine.state === 'running' && document.getElementById('dialog').hidden));
await frame.locator('#mode-btns .mode-btn[data-mode="kolibri"]').click({ force: true });
await until(() => frame.evaluate(() => !document.getElementById('dialog').hidden), 3000);
await frame.locator('#dlg-ok').click({ force: true });

// ── KolibriOS
const k0 = Date.now();
const kRunning = await until(() => frame.evaluate(() => window.__alpine.mode === 'kolibri' && window.__alpine.state === 'running'), 60000);
check('KolibriOS reaches Running', !!kRunning, `${((Date.now() - k0) / 1000).toFixed(1)}s`);
// Graphics mode comes first with KolibriOS's boot log; the desktop follows a little later.
const screenColours = () => frame.evaluate(() => {
    // Not one flat colour plus text: it's drawing the desktop.
    const c = document.querySelector('#screen_container canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const seen = new Set();
    for (let i = 0; i < d.length && seen.size < 50; i += 4 * 97) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    return seen.size;
});
const desktop = await until(async () => (await screenColours()) > 8, 45000);
check('the KolibriOS desktop comes up', !!desktop, `${await screenColours()} colours, ${((Date.now() - k0) / 1000).toFixed(1)}s`);
await sleep(500);
const scr = await frame.evaluate(() => {
    const c = document.querySelector('#screen_container canvas');
    const r = c.getBoundingClientRect();
    const wrap = document.getElementById('vga-wrap').getBoundingClientRect();
    return {
        w: c.width, h: c.height, cssW: Math.round(r.width), cssH: Math.round(r.height),
        inside: r.left >= wrap.left - 1 && r.right <= wrap.right + 1 && r.top >= wrap.top - 1 && r.bottom <= wrap.bottom + 1,
        visible: getComputedStyle(document.getElementById('screen_container')).visibility === 'visible',
    };
});
check('KolibriOS draws a graphics screen', scr.w >= 640 && scr.h >= 480 && scr.visible, JSON.stringify(scr));
check('the screen is scaled to fit the window, same shape', scr.inside && Math.abs(scr.cssW / scr.cssH - scr.w / scr.h) < 0.02, JSON.stringify(scr));
check('Bridge tab is hidden for KolibriOS', await frame.evaluate(() => document.getElementById('tab-ipc').hidden));
check('view tab reads Screen', await frame.evaluate(() => document.getElementById('screen-tab-label').textContent) === 'Screen');
check('status bar names KolibriOS', /KolibriOS/.test(await frame.evaluate(() => document.getElementById('sb-os').textContent)));
await page.screenshot({ path: `${SHOTS}/alpine-after-5-kolibri.png` });

// ── Light appearance
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
check('page follows light mode', !!await until(() => frame.evaluate(() => document.documentElement.dataset.appearance === 'light'), 4000));
await page.screenshot({ path: `${SHOTS}/alpine-after-6-kolibri-light.png` });

// ── Back to Linux (not touched: no confirm), booting from cached images
await frame.locator('#mode-btns .mode-btn[data-mode="linux"]').click({ force: true });
await sleep(300);
check('an untouched VM switches without asking', await frame.evaluate(() => document.getElementById('dialog').hidden && window.__alpine.mode === 'linux'));
const l0 = Date.now();
check('Linux boots again from the cached images', !!await until(() => frame.evaluate(() => window.__alpine.state === 'running'), 30000), `${((Date.now() - l0) / 1000).toFixed(1)}s`);
check('xterm uses the light palette', await frame.evaluate(() => window.__alpine.term.options.theme.foreground) === '#1c1c1e');
check('a fresh boot clears the bridge log', await frame.evaluate(() => document.querySelectorAll('#ipc-log .msg').length === 0 && !document.getElementById('ipc-empty').hidden));
await sleep(500);
await page.screenshot({ path: `${SHOTS}/alpine-after-7-linux-light.png` });

// ── Restart of an untouched VM
await frame.locator('#btn-restart').click({ force: true });
await sleep(200);
check('restart boots again', !!await until(() => frame.evaluate(() => window.__alpine.state === 'running'), 30000));

// ── Narrow window: icon-only view switch
await page.evaluate(() => { window.__findAlpineWindow().style.width = '560px'; });
await sleep(500);
const narrow = await frame.evaluate(() => ({
    labels: getComputedStyle(document.querySelector('#tabs .tab-label')).display,
    overflow: document.getElementById('toolbar').scrollWidth > document.getElementById('toolbar').clientWidth + 1,
}));
check('narrow window shows icon-only tabs without overflow', narrow.labels === 'none' && !narrow.overflow, JSON.stringify(narrow));
await page.screenshot({ path: `${SHOTS}/alpine-after-8-narrow.png` });

check('no page errors', errors.length === 0, JSON.stringify(errors));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
