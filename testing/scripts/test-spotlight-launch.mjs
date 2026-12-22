// Spotlight (Option+Space) and App Drawer start every kind of app:
//   - window apps that don't open their own window when called bare (YouTube Player, Dashboard,
//     Notepad, XML Viewer, the Browser): they used to do nothing;
//   - apps that open their own window (`callable`, Task Manager): exactly one window;
//   - overlays (App Drawer, Spotlight itself): no empty window around them;
//   - Files (registered callable:false, listed as an installed app), Settings, Terminal.
// Spotlight lists apps, not plumbing commands that need arguments (set-layout, systemd.stop).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-spotlight-launch.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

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

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('console', (m) => { if (m.type() === 'error' && /spotlight|App Drawer|launch/i.test(m.text())) errors.push(m.text().slice(0, 200)); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
for (const [id, cmd] of [['youtube-player', 'ui.youtube-player'], ['dashboard', 'ui.dashboard'], ['task-manager', 'ui.task-manager']]) {
    check(`installed ${id}`, await ensureApp(page, id, cmd));
}

const windows = () => page.evaluate(() => [...document.querySelectorAll('.window')].map((w) => w.getAttribute('data-name') || w.dataset.pid));
const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach((w) => w.remove()));
const input = page.locator('.wos-spotlight-input');
const openSpotlight = async () => {
    await page.mouse.click(700, 450); // focus the desktop
    await page.keyboard.press('Alt+Space');
    return !!(await until(() => input.isVisible(), 3000));
};
// Opens Spotlight, searches, and picks the row titled `label` (Enter on it).
const pick = async (query, label) => {
    if (!(await openSpotlight())) return 'spotlight did not open';
    await input.fill(query);
    const rows = input.locator('xpath=following-sibling::div/div');
    if (!(await until(async () => (await rows.count()) > 0, 3000))) return 'no results';
    const labels = await rows.evaluateAll((els) => els.map((e) => e.querySelector('span:not(.material-symbols-outlined)')?.textContent || ''));
    const i = labels.indexOf(label);
    if (i < 0) { await page.keyboard.press('Escape'); return `no "${label}" row in ${JSON.stringify(labels)}`; }
    for (let k = 0; k < i; k++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    return '';
};
const opensWindow = async (query, label, name) => {
    await closeAll();
    const err = await pick(query, label);
    if (err) return check(`Spotlight opens ${label}`, false, err);
    const got = await until(async () => { const w = await windows(); return w.includes(name) && w; }, 10000);
    await sleep(600);
    const all = await windows();
    check(`Spotlight opens ${label} in one window`, got && all.filter((n) => n === name).length === 1 && all.length === 1, JSON.stringify(all));
};

const firstOpen = await openSpotlight();
check('Option+Space opens Spotlight', firstOpen, firstOpen ? '' : JSON.stringify(await page.evaluate(() => ({
    active: document.activeElement?.tagName + '.' + document.activeElement?.className,
    spotlight: !!window.platform.host.getCommand('spotlight'),
    at: document.elementFromPoint(700, 450)?.className,
}))));
await page.keyboard.press('Escape');
await opensWindow('youtube', 'YouTube Player', 'ui.youtube-player');
const ytFrame = await until(async () => page.frames().find((f) => f.url().includes('/opt/apps/youtube-player/main.html')), 10000);
check('…and the player page loads in it', !!ytFrame);
await page.screenshot({ path: `${OUT}/spotlight-youtube.png` });
await opensWindow('dashboard', 'Dashboard', 'ui.dashboard');
await opensWindow('notepad', 'Notepad', 'ui.notepad');
await opensWindow('xml', 'XML Viewer', 'ui.xml-parser');
await opensWindow('browser', 'Browser', 'ui.iframe');
await opensWindow('task manager', 'Task Manager', 'ui.task-manager');
await opensWindow('settings', 'Settings', 'ui.settings');
await opensWindow('terminal', 'Terminal', 'ui.terminal');
await opensWindow('files', 'Files', 'explorer');
await closeAll();

// An overlay starts as itself.
check('Spotlight finds App Drawer', !(await pick('app drawer', 'App Drawer')));
check('…which opens as an overlay, with no window around it',
    await until(() => page.evaluate(() => !!document.getElementById('__app-drawer-root__')), 3000) && (await windows()).length === 0,
    JSON.stringify(await windows()));

// App Drawer starts a window app too.
const drawerInput = page.locator('#__app-drawer-root__ input').first();
await drawerInput.fill('YouTube');
await drawerInput.press('Enter');
check('App Drawer opens YouTube Player', await until(async () => (await windows()).includes('ui.youtube-player'), 10000), JSON.stringify(await windows()));
await closeAll();
await page.evaluate(() => window.platform.host.callCommand('ui.app-drawer'));
await until(() => page.evaluate(() => !!document.getElementById('__app-drawer-root__')), 3000);
await drawerInput.fill('Spotlight');
await drawerInput.press('Enter');
check('App Drawer opens Spotlight as an overlay, with no window around it',
    await until(() => input.isVisible(), 3000) && (await windows()).length === 0, JSON.stringify(await windows()));
await page.keyboard.press('Escape');

// No plumbing.
await openSpotlight();
await input.fill('set-layout');
await sleep(300);
const plumbing = await input.locator('xpath=following-sibling::div/div').count();
check('Spotlight does not list commands that need arguments (set-layout)', plumbing === 0, `${plumbing} rows`);
await page.keyboard.press('Escape');

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
