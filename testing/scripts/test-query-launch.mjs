// `?app=…&args=…` launch links (src/remote.ts, launchFromQuery):
//   - the profile link (?redirect_from=linkedin.com&app=ui.iframe&args=["/home/user1/index.html",
//     "maximize=true"]) opens the page with its viewer, maximized;
//   - without maximize=true the window keeps its normal size;
//   - a file path never runs, even a system script: it opens in its viewer (Notepad);
//   - an app that isn't the file's viewer (and has no deepLink opt-in) doesn't get the path;
//   - a missing file opens nothing but the empty Browser.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-query-launch.mjs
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
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64');
const link = (app, args, extra = '') => `${BASE}/?${extra}app=${app}${args ? '&args=' + encodeURIComponent(b64(args)) : ''}`;

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
let logs = [];
page.on('console', m => logs.push(m.text()));
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));

const ready = async () => {
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
};
// Opens a link and waits for its first window (the launcher runs ~4s after boot).
const open = async (url) => {
    logs = [];
    await page.goto(url);
    await ready();
    await until(() => page.evaluate(() => document.querySelectorAll('.window').length > 0), 20000);
    await sleep(1500);
    return page.evaluate(() => [...document.querySelectorAll('.window')].map(w => {
        const r = w.getBoundingClientRect();
        return { name: w.getAttribute('data-name'), fullscreen: w.getAttribute('data-fullscreen'), w: Math.round(r.width), h: Math.round(r.height) };
    }));
};

try {
    // A system-folder script for the "never runs" check (written straight to the fs).
    await page.goto(BASE);
    await ready();
    await page.evaluate(async () => {
        window.fs.writeFileSync('/usr/bin/query-launch-probe.js', 'window.top.__queryLaunchRan = 1');
        await window.fs.whenFlushed?.(); // on disk before the next page load
    });

    // 1. The profile link.
    const profile = `${BASE}/?redirect_from=linkedin.com&app=ui.iframe&args=${encodeURIComponent(b64(['/home/user1/index.html', 'maximize=true']))}`;
    let wins = await open(profile);
    const area = await page.evaluate(() => { const c = document.querySelector('.content-area'); return { w: c.clientWidth, h: c.clientHeight }; });
    const pageWin = wins.find(w => w.name === 'ui.sandboxed-app');
    const shown = await until(async () => {
        for (const f of page.frames()) if (await f.locator('#typewriter').count().catch(() => 0)) return true;
        return null;
    }, 15000);
    check('profile link opens index.html', !!pageWin && !!shown, JSON.stringify(wins));
    check('profile link maximizes the window', pageWin?.fullscreen === 'true' && pageWin.w >= area.w * 0.95 && pageWin.h >= area.h * 0.95, JSON.stringify({ pageWin, area }));

    // 2. Without maximize=true.
    wins = await open(link('ui.iframe', ['/home/user1/index.html']));
    const normal = wins.find(w => w.name === 'ui.sandboxed-app');
    check('without maximize=true the window keeps its size', !!normal && normal.fullscreen !== 'true' && normal.w < area.w * 0.9, JSON.stringify(normal));

    // 3. A system script opens in the editor and does not run.
    wins = await open(link('ui.iframe', ['/usr/bin/query-launch-probe.js']));
    const ran = await page.evaluate(() => window.__queryLaunchRan);
    check('a script path opens in Notepad and never runs', wins.some(w => w.name === 'ui.notepad') && ran === undefined, JSON.stringify({ wins, ran }));

    // 4. An app that isn't the file's viewer doesn't get the path.
    wins = await open(link('ui.terminal', ['/home/user1/index.html']));
    const warned = logs.some(l => l.includes('"ui.terminal" does not accept arguments from links'));
    check('a non-viewer app opens without the path', wins.length === 1 && wins[0].name === 'ui.terminal' && warned, JSON.stringify({ wins, warned }));

    // 5. A missing file.
    wins = await open(link('ui.iframe', ['/home/user1/missing-page.html']));
    const missing = logs.some(l => l.includes('does not exist: /home/user1/missing-page.html'));
    check('a missing file opens only the empty Browser', wins.length === 1 && wins[0].name === 'ui.iframe' && missing, JSON.stringify({ wins, missing }));

    await page.evaluate(async () => {
        if (window.fs.existsSync('/usr/bin/query-launch-probe.js')) window.fs.unlinkSync('/usr/bin/query-launch-probe.js');
        await window.fs.whenFlushed?.();
    });
    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', err.message);
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
