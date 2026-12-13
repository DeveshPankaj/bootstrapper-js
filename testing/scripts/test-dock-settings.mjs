// Settings › Dock and the boot changes that came with it:
//   - the desktop is on screen before systemd starts its units, and the
//     installed apps register in the background (wos:apps loaded);
//   - heartbeat.service is off on a fresh profile, and an old profile with the
//     old default list loses it once (re-enabling it sticks);
//   - the default dock follows the light / dark appearance, or uses custom colors
//     (icons in the contrasting tone);
//   - the Dock page edits /etc/taskbar.json like the context menu editor: add a
//     file and a divider, save, and the dock shows them; a click on the file opens it;
//   - a dock can only launch items that are in the dock (audit WIN-7).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-dock-settings.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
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
mkdirSync('testing/screenshots', { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
// When the desktop's icons and <html data-wos-desktop> first appear.
await context.addInitScript(() => {
    if (window !== window.top) return;
    const seen = {};
    window.__bootSeen = seen;
    new MutationObserver(() => {
        if (!seen.icons && document.querySelector('.vfs-desktop-icon')) seen.icons = performance.now();
        if (!seen.desktop && document.documentElement.hasAttribute('data-wos-desktop')) seen.desktop = performance.now();
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-wos-desktop'] });
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));

const booted = async () => {
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
};
// Writes go to IndexedDB in the background; flush them before reloading.
const reloadFlushed = async () => {
    await page.evaluate(() => window.fs.whenFlushed && window.fs.whenFlushed());
    await page.reload();
    await booted();
};
const dockFrame = async () => {
    const el = await until(() => page.$('#vfs-dock-iframe'), 15000);
    return el ? el.contentFrame() : null;
};
const dockLook = (dock) => dock.evaluate(() => {
    const root = document.documentElement;
    const bar = document.getElementById('dock');
    return {
        appearance: root.getAttribute('data-appearance'),
        inlineBg: root.style.getPropertyValue('--dock-bg'),
        bg: getComputedStyle(bar).backgroundColor,
        items: document.querySelectorAll('#dock .item').length,
        seps: document.querySelectorAll('#dock .sep').length,
        titles: [...document.querySelectorAll('#dock .item')].map(e => e.title),
    };
});
const ipcFrom = (frame, event, data, ms = 2500) => frame.evaluate(({ event, data, ms }) => Promise.race([
    window.ipc.call(event, data).then(r => ({ ok: true, r }), e => ({ ok: false, error: String(e && e.message || e) })),
    new Promise(r => setTimeout(() => r({ ok: false, error: 'timeout' }), ms)),
]), { event, data, ms });
const windows = () => page.evaluate(() => [...document.querySelectorAll('.window')].map(w => w.getAttribute('data-name')));

try {
    // ── Boot: desktop first, services after ───────────────────────────────
    await page.goto(BASE);
    await booted();
    const boot = await page.evaluate(() => {
        const span = (n) => performance.getEntriesByName(n)[0];
        const sd = span('wos:systemd start'), apps = span('wos:apps loaded');
        return { ...window.__bootSeen, systemd: sd && sd.startTime, appsDone: apps && apps.startTime + apps.duration };
    });
    check('the desktop is marked ready (data-wos-desktop)', typeof boot.desktop === 'number', JSON.stringify(boot));
    check('systemd starts after the desktop icons are on screen', boot.systemd >= boot.icons && boot.systemd >= boot.desktop,
        `icons ${Math.round(boot.icons)} ms, systemd ${Math.round(boot.systemd)} ms`);
    check('startup waits for the installed apps (wos:apps loaded)', boot.appsDone > boot.systemd, `${Math.round(boot.appsDone)} ms`);
    const cmds = await page.evaluate(() => ['explorer', 'ui.pkg-manager', 'ui.app-drawer', 'spotlight', 'pkg.apps-ready'].filter(c => !window.platform.host.getCommand(c)));
    check('the default apps registered', cmds.length === 0 || (cmds.length === 1 && cmds[0] === 'spotlight' && await page.evaluate(() => !!window.platform.host.getCommand('ui.spotlight'))), cmds.join(', ') || 'all');

    // ── heartbeat.service off by default ──────────────────────────────────
    const units = await page.evaluate(() => ({
        enabled: JSON.parse(window.fs.readFileSync('/etc/systemd/enabled.json', 'utf8')),
        heartbeat: window.platform.host.callCommand('systemd.list').find(u => u.name === 'heartbeat.service'),
    }));
    check('heartbeat.service is not enabled on a fresh profile', !units.enabled.includes('heartbeat.service'), units.enabled.join(', '));
    check('heartbeat.service is inactive', units.heartbeat && units.heartbeat.status !== 'active' && !units.heartbeat.enabled, units.heartbeat && units.heartbeat.status);

    // An older profile with the old default list: heartbeat goes once.
    await page.evaluate(() => {
        window.fs.writeFileSync('/etc/systemd/enabled.json', JSON.stringify(['cron.service', 'widgets.service', 'shell.service', 'heartbeat.service']));
        try { window.fs.unlinkSync('/etc/systemd/.defaults-applied.json'); } catch (_) {}
    });
    await reloadFlushed();
    const migrated = await page.evaluate(() => JSON.parse(window.fs.readFileSync('/etc/systemd/enabled.json', 'utf8')));
    check('the old default list loses heartbeat.service once', !migrated.includes('heartbeat.service') && migrated.includes('shell.service'), migrated.join(', '));
    await page.evaluate(() => window.fs.writeFileSync('/etc/systemd/enabled.json', JSON.stringify(['cron.service', 'widgets.service', 'shell.service', 'heartbeat.service'])));
    await reloadFlushed();
    const kept = await until(() => page.evaluate(() => {
        const hb = window.platform.host.callCommand('systemd.list').find(u => u.name === 'heartbeat.service');
        return hb && hb.status === 'active' ? hb.status : null;
    }), 10000);
    check('re-enabling heartbeat.service sticks', kept === 'active', kept || 'not active');
    await page.evaluate(() => window.fs.writeFileSync('/etc/systemd/enabled.json', JSON.stringify(['cron.service', 'widgets.service', 'shell.service'])));

    // ── Dock colors: follow the theme, or custom ─────────────────────────
    let dock = await dockFrame();
    check('the default dock is open', !!dock);
    const mode0 = await page.evaluate(() => window.platform.host.callCommand('get-appearance-mode'));
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
    const light = await until(async () => { const l = await dockLook(dock); return l.appearance === 'light' ? l : null; }, 5000);
    check('the dock follows the light appearance', !!light, light && light.bg);
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
    // The background fades (CSS transition), so wait for the color, not the attribute.
    const dark = await until(async () => { const l = await dockLook(dock); return l.appearance === 'dark' && l.bg !== light?.bg ? l : null; }, 5000);
    check('the dock follows the dark appearance', !!dark && dark.bg !== light?.bg, dark && `${light?.bg} → ${dark.bg}`);
    await page.screenshot({ path: 'testing/screenshots/dock-settings-dark.png', clip: { x: 300, y: 780, width: 800, height: 120 } });

    const schema = await page.evaluate(() => window.platform.host.callCommand('get-dock-schema'));
    const colors = schema.schema.find(e => e.key === 'colors');
    check('the dock offers Follow theme / Custom (default: Follow theme)', colors && colors.value === 'theme' && colors.options.length === 2, JSON.stringify(colors && colors.options));
    await page.evaluate(() => window.platform.host.callCommand('set-dock-setting', { key: 'colors', value: 'custom' }));
    const custom = await until(async () => { const l = await dockLook(dock); return l.inlineBg ? l : null; }, 5000);
    check('custom colors use the chosen background', !!custom && /rgba\(40,\s*40,\s*46/.test(custom.inlineBg) && custom.appearance === 'dark', custom && custom.inlineBg);
    await page.evaluate(() => window.platform.host.callCommand('set-dock-setting', { key: 'bg-color', value: '#f2f2f7' }));
    const pale = await until(async () => { const l = await dockLook(dock); return /242/.test(l.inlineBg) ? l : null; }, 5000);
    check('a light custom background gets dark icons', !!pale && pale.appearance === 'light', pale && `${pale.inlineBg} ${pale.appearance}`);
    const saved = await page.evaluate(() => JSON.parse(window.fs.readFileSync('/etc/dock/default.json', 'utf8')));
    check('dock colors are saved to /etc/dock/default.json', saved.colors === 'custom' && saved['bg-color'] === '#f2f2f7', JSON.stringify(saved));
    await page.evaluate(() => window.platform.host.callCommand('set-dock-setting', { key: 'colors', value: 'theme' }));
    const back = await until(async () => { const l = await dockLook(dock); return !l.inlineBg && l.appearance === 'dark' ? l : null; }, 5000);
    check('back to Follow theme', !!back);

    // An old saved rgba background still means custom colors after a reload.
    await page.evaluate(() => window.fs.writeFileSync('/etc/dock/default.json', JSON.stringify({ 'bg-color': 'rgba(10, 20, 30, 0.5)' })));
    await reloadFlushed();
    dock = await dockFrame();
    const upgraded = await until(async () => { const l = await dockLook(dock); return l.inlineBg ? l : null; }, 8000);
    check('an old saved background is read as custom colors', !!upgraded && /rgba\(10,\s*20,\s*30,\s*0\.5\)/.test(upgraded.inlineBg), upgraded && upgraded.inlineBg);
    await page.evaluate(() => window.fs.writeFileSync('/etc/dock/default.json', '{}'));
    await reloadFlushed();
    dock = await dockFrame();

    // ── Settings › Dock ───────────────────────────────────────────────────
    await page.evaluate(() => {
        window.fs.writeFileSync('/home/user1/dock-note.txt', 'opened from the dock\n');
        return window.platform.host.openWindow('ui.settings', '14-dock');
    });
    const sf = await until(async () => {
        for (const f of page.frames()) if (await f.locator('[data-testid=dk-save]').count().catch(() => 0)) return f;
        return null;
    }, 20000);
    check('Settings › Dock opens', !!sf);
    await until(() => sf.locator('[data-testid=dk-colors]').count(), 8000);
    check('the Look section shows the Colors choice', (await sf.locator('[data-testid=dk-colors]').count()) > 0);
    check('the color fields show only for Custom', (await sf.locator('.dk-swatch').count()) === 0);
    await sf.locator('[data-testid=dk-colors] button', { hasText: 'Custom' }).click({ force: true });
    const swatches = await until(() => sf.locator('.dk-swatch').count(), 5000);
    check('choosing Custom shows the color fields', swatches > 0, String(swatches));
    const viaPage = await until(async () => { const l = await dockLook(dock); return l.inlineBg ? l : null; }, 5000);
    check('the page switches the dock to custom colors', !!viaPage, viaPage && viaPage.inlineBg);
    await sf.locator('[data-testid=dk-colors] button', { hasText: 'Follow theme' }).click({ force: true });
    await until(async () => !(await dockLook(dock)).inlineBg, 5000);

    const rows0 = await sf.locator('[data-testid=dk-row]').count();
    check('the editor lists the default dock items', rows0 === 6, String(rows0));
    await sf.locator('[data-testid=dk-add] button', { hasText: 'File' }).click({ force: true });
    await sf.locator('[data-testid=dk-path]').fill('/home/user1/dock-note.txt');
    await sf.locator('[data-testid=dk-add] button', { hasText: 'Divider' }).click({ force: true });
    check('added items show in the list', (await sf.locator('[data-testid=dk-row]').count()) === rows0 + 2);
    check('the preview shows them', (await sf.locator('[data-testid=dk-preview-item]').count()) >= rows0 + 1);
    await sf.locator('[data-testid=dk-save]').click({ force: true });
    const file = await until(() => page.evaluate(() => {
        const t = JSON.parse(window.fs.readFileSync('/etc/taskbar.json', 'utf8'));
        return t.pinned.some(i => i && i.open === '/home/user1/dock-note.txt') ? t : null;
    }), 5000);
    check('Save writes /etc/taskbar.json in the context menu format',
        !!file && file.pinned.some(i => i && i.type === 'divider') && file.pinned.includes('ui.terminal'), file && JSON.stringify(file.pinned).slice(0, 200));
    const shown = await until(async () => { const l = await dockLook(dock); return l.titles.includes('dock-note.txt') ? l : null; }, 5000);
    check('the dock shows the new file and divider', !!shown && shown.seps >= 1, shown && `${shown.titles.join(', ')} · ${shown.seps} divider(s)`);
    await page.screenshot({ path: 'testing/screenshots/dock-settings-page.png' });

    // A click on the file item opens it like a double-click (text → Notepad).
    const before = (await windows()).filter(n => n === 'ui.notepad').length;
    // The dock is tucked away while a window covers it, so click from inside its frame.
    await dock.evaluate(() => document.querySelector('#dock .item[title="dock-note.txt"]').click());
    const opened = await until(async () => (await windows()).filter(n => n === 'ui.notepad').length > before, 8000);
    check('clicking the file item opens it', !!opened, (await windows()).join(', '));

    // ── WIN-7: a dock runs only what is in the dock ───────────────────────
    const stray = await ipcFrom(dock, 'wm.launch', { id: 'not-in-the-dock' });
    check('wm.launch refuses an id that is not in the dock', !stray.ok, JSON.stringify(stray));
    const strayName = await ipcFrom(dock, 'wm.launch', { name: 'ui.task-manager' });
    check('wm.launch refuses an app that is not in the dock', !strayName.ok, JSON.stringify(strayName));
    const items = await ipcFrom(dock, 'wm.getLaunchItems', {});
    check('launch items carry no command source', items.ok && items.r.every(i => !i.cmd && !('args' in i) && !('open' in i)), JSON.stringify(items.r?.find(i => i.kind === 'file')));

    await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), mode0 || 'system');
    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', err.message);
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
