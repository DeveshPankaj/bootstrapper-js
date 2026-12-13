// Task Manager (docs/public/mount/opt/apps/task-manager/main.js):
//   - a glass window in light and dark; systemd (PID 1), the open windows and the systemd
//     services in one table, sorted by PID by default, with its own row marked "This window";
//   - sorting by column, search (and its empty state), the Tree layout with collapsible groups;
//   - the details pane: a window can be shown (process.focus restores a minimized one), ended or
//     force quit (after a confirmation); a service can be stopped, started and switched off and on
//     at boot, and its log is shown;
//   - the keyboard: arrows move the selection, Escape closes the details;
//   - Performance: memory, responsiveness, frame rate (each a live chart) and storage.
// Screenshots: testing/screenshots/glass-ui/task-manager-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-task-manager.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };

const browser = await chromium.launch();
try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
    // heartbeat.service is off by default; the service checks below use it running and enabled.
    await page.evaluate(() => { window.platform.host.callCommand('systemd.enable', 'heartbeat'); window.platform.host.callCommand('systemd.start', 'heartbeat'); });
    await until(() => page.evaluate(() => window.platform.host.callCommand('systemd.status', 'heartbeat').status === 'active'), 5000);
    check('the Task Manager app installs', await ensureApp(page, 'task-manager', 'ui.task-manager'));

    await page.evaluate(() => window.platform.host.openWindow('ui.terminal'));
    await until(() => page.evaluate(() => !!document.querySelector('.window[data-name="ui.terminal"]')));
    await page.evaluate(() => window.platform.host.openWindow('ui.task-manager'));
    const f = await until(async () => {
        for (const fr of page.frames()) if (await fr.locator('.task-manager .tm-row').count().catch(() => 0)) return fr;
        return null;
    });
    if (!f) throw new Error('the Task Manager window did not open');
    const pids = await page.evaluate(() => Object.fromEntries((window.platform.host.callCommand('process.list') || []).map(p => [p.name, p.pid])));
    const sel = (s, o) => f.locator(s, o);
    const rows = () => f.evaluate(() => [...document.querySelectorAll('.tm-row')].map(r => ({ id: r.dataset.id, title: r.querySelector('.tm-row-title').textContent, kind: r.children[1].textContent, pid: r.children[2].textContent, status: r.children[3].textContent, own: !!r.querySelector('.tm-own') })));

    // ── Look ─────────────────────────────────────────────────────────────────
    const shell = await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.task-manager"]')].pop(); return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth || 0 }; });
    const look = await f.evaluate(() => ({ appearance: document.documentElement.getAttribute('data-appearance'), bg: getComputedStyle(document.body).backgroundColor }));
    check('a glass window, dark and transparent, wide enough for the details pane', shell.glass && shell.width >= 960 && look.appearance === 'dark' && look.bg === 'rgba(0, 0, 0, 0)', JSON.stringify({ ...shell, ...look }));

    // ── Rows ─────────────────────────────────────────────────────────────────
    const r0 = await rows();
    check('systemd is first, as PID 1 (sorted by PID)', r0[0]?.title === 'systemd' && r0[0].pid === '1' && r0[0].kind === 'System', JSON.stringify(r0[0]));
    const nums = r0.map(r => Number(r.pid)).filter(Number.isFinite);
    check('rows are in PID order', nums.every((n, i) => !i || n >= nums[i - 1]), nums.join());
    const term = r0.find(r => r.id === `app-${pids['ui.terminal']}`);
    const self = r0.find(r => r.id === `app-${pids['ui.task-manager']}`);
    check('open windows are listed, this one marked', !!term && term.kind === 'App' && !!self && self.own && !term.own, JSON.stringify([term, self]));
    const services = r0.filter(r => r.kind === 'Service').map(r => r.title);
    check('the systemd services are listed by unit name', ['cron', 'heartbeat', 'shell', 'widgets'].every(n => services.includes(n)), services.join());
    const summary = await f.evaluate(() => [...document.querySelectorAll('.tm-summary .tm-stat')].map(e => [...e.childNodes].filter(n => !n.classList?.contains('ms')).map(n => n.textContent).join('')));
    const units = await page.evaluate(() => window.platform.host.callCommand('systemd.list'));
    const running = units.filter(u => u.status === 'active').length;
    check('the summary counts windows and running services, and shows the heap', summary[0] === `${Object.keys(pids).length}windows` && summary[1] === `${running}of ${units.length} services running` && /MB JS heap$/.test(summary[summary.length - 1]), JSON.stringify(summary));

    // ── Sort, search ─────────────────────────────────────────────────────────
    await sel('th.tm-sortable', { hasText: 'Name' }).click({ force: true });
    const byName = (await rows()).map(r => r.title);
    check('sorted by name', byName.join('|') === [...byName].sort((a, b) => a.localeCompare(b)).join('|'), byName.join());
    await sel('th.tm-sortable', { hasText: 'Name' }).click({ force: true });
    const byNameDesc = (await rows()).map(r => r.title);
    const sortedHead = await f.evaluate(() => document.querySelector('th.sorted')?.getAttribute('aria-sort'));
    check('…and reversed on a second click', byNameDesc.join('|') === [...byName].reverse().join('|') && sortedHead === 'descending', sortedHead);
    await sel('th.tm-sortable', { hasText: 'PID' }).click({ force: true });
    await sel('.tm-search input').fill('heart');
    const found = await until(async () => { const r = await rows(); return r.length === 1 ? r : null; }, 3000);
    check('search narrows the list', found?.[0]?.title === 'heartbeat', JSON.stringify(found));
    await sel('.tm-search input').fill('nothing-like-this');
    const empty = await until(() => f.evaluate(() => document.querySelector('.tm-empty')?.textContent), 3000);
    check('a search with no match says so', /No process matches “nothing-like-this”/.test(empty || ''), empty);
    await sel('.tm-search input').fill('');

    // ── Tree ─────────────────────────────────────────────────────────────────
    await sel('.tm-segmented button', { hasText: 'Tree' }).click({ force: true });
    const tree = await f.evaluate(() => [...document.querySelectorAll('.tm-row, .tm-group-row')].map(e => e.classList.contains('tm-group-row') ? `# ${e.querySelector('.tm-group-label').textContent}` : e.querySelector('.tm-row-title').textContent));
    check('Tree: systemd, then the Apps and Services groups', tree[0] === 'systemd' && tree[1] === '# Apps' && tree.includes('# Background Services (systemd)'), JSON.stringify(tree));
    const before = (await rows()).length;
    await sel('.tm-group-row', { hasText: 'Apps' }).click({ force: true });
    const after = (await rows()).length;
    check('a group collapses', after === before - Object.keys(pids).length, `${before} → ${after}`);
    await sel('.tm-group-row', { hasText: 'Apps' }).click({ force: true });
    await page.screenshot({ path: `${OUT}/task-manager-tree-dark.png` });
    await sel('.tm-segmented button', { hasText: 'Flat' }).click({ force: true });

    // ── Details: a window ────────────────────────────────────────────────────
    await sel(`tr[data-id="app-${pids['ui.terminal']}"]`).click({ force: true });
    const appInsp = await until(() => f.evaluate(() => {
        const a = document.querySelector('.tm-inspector');
        return a && { title: a.querySelector('h2').textContent, buttons: [...a.querySelectorAll('.tm-insp-actions button')].map(b => b.textContent.replace(/^[a-z_]+/, '')), command: [...a.querySelectorAll('.tm-kv-row')].find(r => r.firstChild.textContent === 'Command')?.lastChild.textContent, chips: a.querySelectorAll('.tm-chip').length };
    }), 3000);
    check('a window\'s details: Show, End Task, Force Quit, its command', appInsp?.buttons.join() === 'Show,End Task,Force Quit' && appInsp.command === 'ui.terminal', JSON.stringify(appInsp));
    const minimized = await page.evaluate(() => { const b = document.querySelector('.window[data-name="ui.terminal"] .wm-minimize'); if (b) b.click(); return !!b; });
    if (minimized) {
        const st = await until(async () => { const r = (await rows()).find(x => x.id === `app-${pids['ui.terminal']}`); return r?.status === 'Minimized' ? r : null; }, 4000);
        check('a minimized window shows as Minimized', !!st);
        await sel('.tm-inspector .tm-btn', { hasText: 'Show' }).click({ force: true });
        const shown = await until(() => page.evaluate(() => { const w = document.querySelector('.window[data-name="ui.terminal"]'); return w && !w.classList.contains('minimized') && w.classList.contains('top'); }), 3000);
        check('Show restores it and brings it to the front (process.focus)', !!shown);
    } else {
        check('the window header has a minimize control', false, 'no .wm-minimize');
    }

    // ── Details: a service ───────────────────────────────────────────────────
    await page.evaluate(() => window.platform.host.callCommand('process.focus', Number(document.querySelector('.window[data-name="ui.task-manager"]').dataset.pid)));
    await sel('tr[data-id="svc-heartbeat.service"]').click({ force: true });
    const svc = await until(() => f.evaluate(() => {
        const a = document.querySelector('.tm-inspector');
        const log = a?.querySelectorAll('.tm-log-line').length || 0;
        return a && a.querySelector('h2').textContent === 'heartbeat' && log ? { log, boot: a.querySelector('.tm-toggle input').checked, runs: [...a.querySelectorAll('.tm-kv-row')].find(r => r.firstChild.textContent === 'Runs')?.lastChild.textContent } : null;
    }), 12000);
    check('a service\'s details: its log, start at boot, what it runs', !!svc && svc.boot && svc.runs === '/opt/systemd/heartbeat.js', JSON.stringify(svc));
    await sleep(1200);
    await page.screenshot({ path: `${OUT}/task-manager-service-dark.png` });
    await sel('.tm-inspector .tm-btn', { hasText: 'Stop' }).click({ force: true });
    const stopped = await until(async () => { const r = (await rows()).find(x => x.title === 'heartbeat'); const u = await page.evaluate(() => window.platform.host.callCommand('systemd.status', 'heartbeat')); return r?.status === 'Stopped' && u.status === 'inactive' ? r : null; }, 4000);
    const toast = await f.evaluate(() => document.querySelector('.tm-toast.show')?.textContent);
    check('Stop stops it, with a toast', !!stopped && toast === 'Stopped heartbeat', toast);
    await sel('tr[data-id="svc-heartbeat.service"] .tm-action').click({ force: true });
    const started = await until(async () => (await page.evaluate(() => window.platform.host.callCommand('systemd.status', 'heartbeat'))).status === 'active', 4000);
    check('Start in its row starts it again', !!started);
    await sel('.tm-inspector .tm-toggle').click({ force: true });
    const off = await until(async () => (await page.evaluate(() => window.platform.host.callCommand('systemd.status', 'heartbeat'))).enabled === false, 3000);
    await sel('.tm-inspector .tm-toggle').click({ force: true });
    const on = await until(async () => (await page.evaluate(() => window.platform.host.callCommand('systemd.status', 'heartbeat'))).enabled === true, 3000);
    check('Start at boot switches off and on', !!off && !!on, JSON.stringify({ off, on, checked: await f.evaluate(() => document.querySelector('.tm-inspector .tm-toggle input')?.checked), insp: await f.evaluate(() => document.querySelector('.tm-inspector h2')?.textContent) }));

    // ── Keyboard ─────────────────────────────────────────────────────────────
    await sel('.tm-inspector .tm-icon-btn[title="Close details"]').click({ force: true });
    await sel('.tm-table-wrap').focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const kb = await f.evaluate(() => ({ sel: document.querySelector('.tm-row.selected')?.querySelector('.tm-row-title').textContent, second: document.querySelectorAll('.tm-row')[1].querySelector('.tm-row-title').textContent, insp: !!document.querySelector('.tm-inspector') }));
    check('arrow keys move the selection', kb.sel === kb.second && kb.insp, JSON.stringify(kb));
    await page.keyboard.press('Escape');
    check('Escape closes the details', !(await f.evaluate(() => !!document.querySelector('.tm-inspector'))));

    // ── End, Force Quit ─────────────────────────────────────────────────────
    await sel(`tr[data-id="app-${pids['ui.terminal']}"] .tm-action`).click({ force: true });
    const ended = await until(() => page.evaluate(() => !document.querySelector('.window[data-name="ui.terminal"]')), 4000);
    const gone = await until(async () => !(await rows()).some(r => r.id === `app-${pids['ui.terminal']}`), 4000);
    check('End closes the window and its row goes', !!ended && !!gone);
    await page.evaluate(() => window.platform.host.openWindow('ui.notepad'));
    const notepadPid = await until(() => page.evaluate(() => (window.platform.host.callCommand('process.list') || []).find(p => p.name === 'ui.notepad')?.pid));
    await page.evaluate((pid) => window.platform.host.callCommand('process.focus', pid), pids['ui.task-manager']);
    await until(async () => (await rows()).some(r => r.id === `app-${notepadPid}`), 4000);
    await sel(`tr[data-id="app-${notepadPid}"]`).click({ force: true });
    await sel('.tm-inspector .tm-btn', { hasText: 'Force Quit' }).click({ force: true });
    const dialog = await until(() => f.evaluate(() => document.querySelector('.tm-dialog h3')?.textContent), 3000);
    check('Force Quit asks first', /^Force quit “.+”\?$/.test(dialog || ''), dialog);
    await sleep(400);
    await page.screenshot({ path: `${OUT}/task-manager-force-quit-dark.png` });
    await sel('.tm-dialog .tm-btn', { hasText: 'Cancel' }).click({ force: true });
    const kept = await page.evaluate(() => !!document.querySelector('.window[data-name="ui.notepad"]'));
    check('Cancel keeps the window', kept && !(await f.evaluate(() => !!document.querySelector('.tm-dialog'))));
    await sel('.tm-inspector .tm-btn', { hasText: 'Force Quit' }).click({ force: true });
    await sel('.tm-dialog .tm-btn', { hasText: 'Force Quit' }).click({ force: true });
    const killed = await until(() => page.evaluate(() => !document.querySelector('.window[data-name="ui.notepad"]')), 4000);
    check('Force Quit closes it', !!killed);

    // ── Performance ──────────────────────────────────────────────────────────
    await sel('.tm-tabs button', { hasText: 'Performance' }).click({ force: true });
    const perf = await until(() => f.evaluate(() => {
        const cards = [...document.querySelectorAll('.tm-card')].map(c => ({ title: c.querySelector('.tm-card-head').textContent.replace(/^[a-z_]+/, ''), value: c.querySelector('.tm-card-value').textContent, lines: c.querySelectorAll('.tm-spark .line').length }));
        return cards.length === 4 && cards.slice(0, 3).every(c => c.lines) ? cards : null;
    }), 8000);
    check('Performance: memory, responsiveness, frame rate (live charts) and storage', !!perf && perf.map(c => c.title).join() === 'Memory,Responsiveness,Frame Rate,Storage', JSON.stringify(perf));
    check('…with readings', !!perf && /MB$/.test(perf[0].value) && /^(Smooth|Busy|Struggling)$/.test(perf[1].value) && /^\d+ fps$/.test(perf[2].value) && /B$/.test(perf[3].value), JSON.stringify(perf?.map(c => c.value)));
    await sleep(2500);
    await page.screenshot({ path: `${OUT}/task-manager-performance-dark.png` });

    // ── Light ────────────────────────────────────────────────────────────────
    await sel('.tm-tabs button', { hasText: 'Processes' }).click({ force: true });
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
    const light = await until(() => f.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'light' && getComputedStyle(document.querySelector('.task-manager')).color), 3000);
    check('light mode with dark text', !!light && lum(light) < 0.3, light);
    await sel('tr[data-id="systemd-1"]').click({ force: true });
    await sleep(400);
    await page.screenshot({ path: `${OUT}/task-manager-processes-light.png` });
    await sel('.tm-tabs button', { hasText: 'Performance' }).click({ force: true });
    await sleep(600);
    await page.screenshot({ path: `${OUT}/task-manager-performance-light.png` });

    check('no page errors', errors.length === 0, errors.join(' | '));
    await context.close();
} catch (e) {
    failed++;
    console.log('FAIL  test aborted —', e.message);
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
