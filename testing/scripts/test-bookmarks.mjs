// Bookmarks app (docs/public/mount/opt/apps/bookmarks/main.js):
//   - a glass window that follows the light/dark mode;
//   - the old bookmarks.json (a bare array) still loads, and is saved in the v2 shape;
//   - groups: make one, add a bookmark into it, move bookmarks (menu and drag and drop),
//     All Bookmarks shows a section per group, delete a group with Undo;
//   - opening: a click opens a Browser window (ui.iframe), "a new tab" bookmarks and
//     Ctrl/⌘-click open a new tab with no opener, a javascript: link never opens;
//   - search, the grid layout, a pasted link opens the Add dialog, a dropped link is added;
//   - link handlers (decisions.md D18): a YouTube link gets "YouTube Player" as a choice and
//     opens there, other links don't, catch-all patterns are ignored;
//   - files and folders: added by path, from the picker, dropped from Files or pasted; they
//     open with their viewer (a script in the editor, never run), a folder in Files, a
//     missing file is marked, Show in Files, and a dragged file bookmark carries no vfs path.
// Screenshots: testing/screenshots/glass-ui/bookmarks-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-bookmarks.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { waitForFileDialog, waitFileDialogClosed, fileDialogRows } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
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
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };
const FILE = '/home/user1/bookmarks.json';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1300, height: 850 } });
for (const host of ['example.org', 'news.ycombinator.com', 'example.com', 'www.youtube.com']) {
    await context.route(`https://${host}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: `<title>${host}</title>ok` }));
}
// YouTube itself is never contacted.
await context.route('https://www.youtube-nocookie.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>player</title>fake player' }));
await context.route('https://www.youtube.com/oembed**', (route) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ title: 'A video', author_name: 'Channel' }) }));
await context.route('https://noembed.com/**', (route) => route.fulfill({ status: 404, body: '' }));
await context.route('https://i.ytimg.com/**', (route) => route.fulfill({ status: 404, body: '' }));
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(300); };
const readStore = () => page.evaluate((p) => JSON.parse(window.fs.readFileSync(p, 'utf8')), FILE);
const newTab = async (action) => {
    const [tab] = await Promise.all([context.waitForEvent('page', { timeout: 6000 }).catch(() => null), action()]);
    if (!tab) return null;
    await tab.waitForLoadState().catch(() => {});
    const info = { url: tab.url(), noOpener: await tab.evaluate(() => window.opener === null).catch(() => null) };
    await tab.close();
    return info;
};
const windowsOf = (name) => page.evaluate((n) => document.querySelectorAll(`.window[data-name="${n}"]`).length, name);
const closeWindows = (name) => page.evaluate((n) => document.querySelectorAll(`.window[data-name="${n}"]`).forEach(w => w.remove()), name);
const iframeWindows = () => page.evaluate(() => [...document.querySelectorAll('.window[data-name="ui.iframe"]')].length);

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');

    // The first version's file: a bare array, with one link that must never open.
    await page.evaluate((p) => window.fs.writeFileSync(p, JSON.stringify([
        { id: 1, title: 'Example', url: 'https://example.org/' },
        { id: 2, title: 'Sneaky', url: 'javascript:alert(1)' },
    ])), FILE);
    check('the Bookmarks app installs', await ensureApp(page, 'bookmarks', 'ui.bookmarks'));
    await page.evaluate(() => window.platform.host.openWindow('ui.bookmarks'));
    const frame = await until(async () => {
        for (const f of page.frames()) if (await f.locator('.bm-root').count().catch(() => 0)) return f;
        return null;
    });
    if (!frame) throw new Error('the Bookmarks window did not open');
    await sleep(500);

    const glass = await page.evaluate(() => document.querySelector('.window[data-name="ui.bookmarks"]')?.classList.contains('material-glass'));
    check('a glass window', glass === true);

    const rows = await frame.evaluate(() => [...document.querySelectorAll('.bm-row')].map(r => ({ title: r.querySelector('.bm-item-title').textContent, meta: r.querySelector('.bm-item-meta').textContent })));
    check('the old array file loads (bad link marked)', rows.length === 2 && rows[0].title === 'Example' && rows[1].meta.includes("Can't be opened"), JSON.stringify(rows));

    // ── Groups ──
    await frame.click('[aria-label="New group"]', { force: true });
    await frame.fill('.bm-nav-input', 'Work');
    await frame.press('.bm-nav-input', 'Enter');
    await sleep(300);
    let store = await readStore();
    const work = store.groups?.find(g => g.name === 'Work');
    const active = await frame.evaluate(() => document.querySelector('.bm-nav.active')?.title);
    check('a new group is saved (v2 file) and shown', store.version === 2 && !!work && active === 'Work' && store.bookmarks.length === 2, JSON.stringify({ version: store.version, groups: store.groups, active }));

    await frame.click('.bm-toolbar .bm-btn.primary', { force: true });
    await frame.fill('input[name="address"]', 'news.ycombinator.com');
    await frame.fill('input[name="title"]', 'HN');
    await frame.click('.bm-dialog [role="radio"]:has-text("A new tab")', { force: true });
    await page.screenshot({ path: `${OUT}/bookmarks-dialog.png` });
    await frame.click('.bm-dialog button[type="submit"]', { force: true });
    await sleep(300);
    store = await readStore();
    const hn = store.bookmarks.find(b => b.title === 'HN');
    check('Add puts the bookmark in the group on screen, opening in a new tab', hn?.url === 'https://news.ycombinator.com/' && hn.group === work?.id && hn.openIn === 'tab', JSON.stringify(hn));

    const invalid = await (async () => {
        await frame.click('.bm-toolbar .bm-btn.primary', { force: true });
        await frame.fill('input[name="address"]', 'javascript:alert(1)');
        await frame.click('.bm-dialog button[type="submit"]', { force: true });
        await sleep(200);
        const msg = await frame.evaluate(() => document.querySelector('.bm-error')?.textContent || '');
        await frame.press('input[name="address"]', 'Escape');
        return msg;
    })();
    check('a javascript: address is refused in the dialog', invalid.includes('web address'), invalid);

    // ── Opening ──
    const hnTab = await newTab(() => frame.click('.bm-row:has-text("HN")', { force: true }));
    check('a "new tab" bookmark opens a new tab with no opener', hnTab?.url === 'https://news.ycombinator.com/' && hnTab.noOpener === true, JSON.stringify(hnTab));

    await frame.click('.bm-nav[data-view="all"]', { force: true });
    await sleep(200);
    const before = await iframeWindows();
    await frame.click('.bm-row:has-text("Example")', { force: true });
    const opened = await until(async () => (await iframeWindows()) > before, 8000);
    const src = await until(() => page.evaluate(() => [...document.querySelectorAll('.window[data-name="ui.iframe"] iframe')].map(w => w.contentDocument?.querySelector('iframe')?.getAttribute('src')).filter(Boolean).pop()), 8000);
    check('a click opens a Browser window with the link', !!opened && src === 'https://example.org/', String(src));
    await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.iframe"]').forEach(w => w.remove()));

    const modTab = await newTab(() => frame.click('.bm-row:has-text("Example")', { force: true, modifiers: ['ControlOrMeta'] }));
    check('Ctrl/⌘-click opens it in a new tab instead', modTab?.url === 'https://example.org/' && modTab.noOpener === true, JSON.stringify(modTab));

    await frame.hover('.bm-row:has-text("Example")', { force: true });
    const btnTab = await newTab(() => frame.click('.bm-row:has-text("Example") [title="Open in a New Tab"]', { force: true }));
    check('the row\'s "Open in a new tab" button works', btnTab?.url === 'https://example.org/', JSON.stringify(btnTab));

    const pagesBefore = context.pages().length;
    const winBefore = await iframeWindows();
    await frame.click('.bm-row:has-text("Sneaky")', { force: true });
    await sleep(800);
    check('a javascript: bookmark never opens', context.pages().length === pagesBefore && (await iframeWindows()) === winBefore);

    // ── Moving between groups ──
    await frame.click('.bm-row:has-text("Example")', { force: true, button: 'right' });
    await frame.click('.bm-menu button:has-text("Work")', { force: true });
    await sleep(200);
    store = await readStore();
    check('the context menu moves a bookmark into a group', store.bookmarks.find(b => b.title === 'Example')?.group === work?.id);

    // Drag the bad link onto the Work group in the sidebar (HTML5 drag events, as the
    // browser sends them; each step in its own task so React sees the drag state).
    await frame.evaluate(() => { window.__dt = new DataTransfer(); });
    const fire = (sel, type) => frame.evaluate(({ sel, type }) => {
        const el = document.querySelector(sel);
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
    }, { sel, type });
    const sneaky = await frame.evaluate(() => [...document.querySelectorAll('.bm-row')].find(r => r.textContent.includes('Sneaky')).getAttribute('data-id'));
    await fire(`.bm-row[data-id="${sneaky}"]`, 'dragstart');
    await sleep(100);
    await fire('.bm-nav[title="Work"]', 'dragover');
    await sleep(100);
    await fire('.bm-nav[title="Work"]', 'drop');
    await fire(`.bm-row[data-id="${sneaky}"]`, 'dragend').catch(() => {});
    await sleep(200);
    store = await readStore();
    check('dragging a bookmark onto a group moves it there', store.bookmarks.find(b => b.title === 'Sneaky')?.group === work?.id);

    // A link dropped in from elsewhere (another tab) becomes a bookmark of the group on screen.
    await frame.click('.bm-nav[title="Work"]', { force: true });
    await sleep(200);
    await frame.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/uri-list', 'https://example.com/dropped');
        dt.setData('text/html', '<a href="https://example.com/dropped">Dropped page</a>');
        window.__ext = dt;
    });
    await frame.evaluate(() => document.querySelector('.bm-scroll').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: window.__ext })));
    await sleep(100);
    await frame.evaluate(() => document.querySelector('.bm-scroll').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__ext })));
    await sleep(200);
    store = await readStore();
    const dropped = store.bookmarks.find(b => b.url === 'https://example.com/dropped');
    check('a link dropped from elsewhere is added to the group, named from the link', dropped?.title === 'Dropped page' && dropped.group === work?.id, JSON.stringify(dropped));

    // A pasted link opens the Add dialog with it.
    await frame.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'https://example.com/pasted');
        document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    });
    await sleep(200);
    const pasted = await frame.evaluate(() => document.querySelector('.bm-dialog input[name="address"]')?.value);
    check('a pasted link opens the Add dialog', pasted === 'https://example.com/pasted', String(pasted));
    if (pasted) await frame.press('.bm-dialog input[name="address"]', 'Escape');

    // ── All Bookmarks: a section per group ──
    store = await readStore();
    await page.evaluate((p) => {
        const d = JSON.parse(window.fs.readFileSync(p, 'utf8'));
        d.bookmarks.push({ id: 'loose', title: 'Loose one', url: 'https://example.com/loose', group: null, openIn: 'window' });
        window.fs.writeFileSync(p, JSON.stringify(d));
    }, FILE);
    await frame.evaluate(() => window.dispatchEvent(new Event('focus'))); // re-read on focus
    await frame.click('.bm-nav[data-view="all"]', { force: true });
    await sleep(300);
    const sections = await frame.evaluate(() => [...document.querySelectorAll('.bm-section-head')].map(s => `${s.querySelector('.bm-section-name').textContent}:${s.querySelector('.bm-count').textContent}`));
    check('All Bookmarks shows each group and Ungrouped (re-read after another app wrote the file)', JSON.stringify(sections) === JSON.stringify(['Work:4', 'Ungrouped:1']), JSON.stringify(sections));
    await page.screenshot({ path: `${OUT}/bookmarks-dark.png` });

    // ── Search and grid ──
    await frame.fill('.bm-search input', 'hn');
    await sleep(200);
    const found = await frame.evaluate(() => [...document.querySelectorAll('.bm-row .bm-item-title')].map(t => t.textContent));
    check('search filters across groups', JSON.stringify(found) === '["HN"]', JSON.stringify(found));
    await frame.fill('.bm-search input', '');
    await frame.click('.bm-seg button[title="Grid"]', { force: true });
    await sleep(200);
    store = await readStore();
    const tiles = await frame.evaluate(() => document.querySelectorAll('.bm-tile').length);
    check('the grid layout shows tiles and is remembered', tiles === 5 && store.layout === 'grid', `${tiles} tiles, layout ${store.layout}`);
    await page.screenshot({ path: `${OUT}/bookmarks-grid.png` });
    await frame.click('.bm-seg button[title="List"]', { force: true });

    // ── Delete a group, then Undo ──
    await frame.click('.bm-nav[title="Work"]', { force: true, button: 'right' });
    await frame.click('.bm-menu button:has-text("Delete Group")', { force: true });
    await sleep(200);
    store = await readStore();
    const afterDelete = { groups: store.groups.length, ungrouped: store.bookmarks.filter(b => !b.group).length };
    await frame.click('.bm-toast button:has-text("Undo")', { force: true });
    await sleep(200);
    store = await readStore();
    const afterUndo = { groups: store.groups.length, inWork: store.bookmarks.filter(b => b.group === work?.id).length };
    check('deleting a group ungroups its bookmarks, and Undo puts it back', afterDelete.groups === 0 && afterDelete.ungrouped === 5 && afterUndo.groups === 1 && afterUndo.inWork === 4, JSON.stringify({ afterDelete, afterUndo }));

    // ── Link handlers: apps that registered urlPatterns (decisions.md D18) ──
    check('the YouTube Player app installs', await ensureApp(page, 'youtube-player', 'ui.youtube-player'));
    const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    await frame.click('.bm-toolbar .bm-btn.primary', { force: true });
    await frame.fill('input[name="address"]', YT);
    await sleep(200);
    const ytChoices = await frame.evaluate(() => [...document.querySelectorAll('.bm-dialog [role="radio"]')].map(r => `${r.querySelector('.bm-seg-label').textContent}${r.getAttribute('aria-checked') === 'true' ? '*' : ''}`));
    check('a YouTube link offers YouTube Player, chosen by default', JSON.stringify(ytChoices) === JSON.stringify(['A window', 'A new tab', 'YouTube Player*']), JSON.stringify(ytChoices));
    await page.screenshot({ path: `${OUT}/bookmarks-dialog-youtube.png` });
    await frame.fill('input[name="title"]', 'Video');
    await frame.click('.bm-dialog button[type="submit"]', { force: true });
    await sleep(300);
    store = await readStore();
    const video = store.bookmarks.find(b => b.title === 'Video');
    check('it is saved to open in that app', video?.openIn === 'app' && video.app === 'ui.youtube-player', JSON.stringify(video));

    const ytBefore = await windowsOf('ui.youtube-player');
    await frame.click('.bm-row:has-text("Video")', { force: true });
    const ytPlaying = await until(async () => {
        const f = page.frames().find(x => x.url().includes('youtube-player/main.html'));
        return f && f.evaluate(() => (document.getElementById('video-frame')?.src || '').includes('/embed/dQw4w9WgXcQ'));
    }, 15000);
    check('clicking it opens YouTube Player playing the video', (await windowsOf('ui.youtube-player')) > ytBefore && !!ytPlaying);
    await closeWindows('ui.youtube-player');

    await frame.click('.bm-row:has-text("Video")', { force: true, button: 'right' });
    const ytMenu = await frame.evaluate(() => [...document.querySelectorAll('.bm-menu .bm-menu-text')].map(b => b.textContent).filter(t => t.startsWith('Open')));
    await frame.press('.bm-menu button', 'Escape');
    await frame.click('.bm-row:has-text("Example")', { force: true, button: 'right' });
    const plainMenu = await frame.evaluate(() => [...document.querySelectorAll('.bm-menu .bm-menu-text')].map(b => b.textContent).filter(t => t.startsWith('Open')));
    await frame.press('.bm-menu button', 'Escape');
    check('the menu offers the app only for links it handles', ytMenu.includes('Open in YouTube Player') && ytMenu.length === 3 && plainMenu.length === 2 && !plainMenu.some(t => t.includes('YouTube')), JSON.stringify({ ytMenu, plainMenu }));

    const greedy = await page.evaluate(() => {
        const host = window.platform.host;
        host.registerCommand('test.greedy-links', () => {}, { title: 'Greedy', urlPatterns: ['*', '*.com/*', '*.org', 'localhost/*', 'javascript:*'] });
        host.registerCommand('test.example-links', () => {}, { title: 'Example Reader', urlPatterns: ['example.org/docs/*'] });
        const names = (u) => host.getLinkHandlers(u).map(h => h.name);
        return { any: names('https://example.org/docs/a'), other: names('https://example.org/blog'), js: names('javascript:alert(1)') };
    });
    check('catch-all patterns are ignored; a narrow one matches only its links', JSON.stringify(greedy) === JSON.stringify({ any: ['test.example-links'], other: [], js: [] }), JSON.stringify(greedy));

    // ── Files and folders ──
    const DIR = '/home/user1/bm-test';
    await page.evaluate((d) => {
        const fs = window.fs;
        for (const dir of [d, `${d}/sub`]) if (!fs.existsSync(dir)) fs.mkdirSync(dir);
        fs.writeFileSync(`${d}/notes.md`, '# Notes\n\nhello');
        fs.writeFileSync(`${d}/other.txt`, 'other');
        fs.writeFileSync(`${d}/run-me.js`, 'window.top.__bookmarkScriptRan = true');
        delete window.__bookmarkScriptRan;
    }, DIR);
    await frame.click('.bm-nav[data-view="all"]', { force: true });
    await frame.click('.bm-toolbar .bm-btn.primary', { force: true });
    await frame.fill('input[name="address"]', '~/bm-test/notes.md');
    await sleep(200);
    const fileDialog = await frame.evaluate(() => ({
        label: [...document.querySelectorAll('.bm-dialog .bm-field > span')].map(s => s.textContent).find(t => t.startsWith('Open')) || null,
        placeholder: document.querySelector('.bm-dialog input[name="title"]').placeholder,
        thumb: document.querySelector('.bm-dialog .bm-fav.bm-file')?.textContent || null,
    }));
    await frame.click('.bm-dialog button[type="submit"]', { force: true });
    await sleep(300);
    store = await readStore();
    const notes = store.bookmarks.find(b => b.path === `${DIR}/notes.md`);
    check('a file path (~/…) is saved as a file bookmark named after the file', notes?.title === 'notes.md' && !notes.url && fileDialog.placeholder === 'notes.md' && fileDialog.thumb === 'description', JSON.stringify({ notes, fileDialog }));

    const viewer = await page.evaluate((p) => window.platform.host.getViewerCommand(p), `${DIR}/notes.md`);
    const vBefore = await windowsOf(viewer);
    await frame.click('.bm-row:has-text("notes.md")', { force: true });
    check(`a file bookmark opens with its viewer (${viewer})`, !!(await until(async () => (await windowsOf(viewer)) > vBefore, 8000)));
    await closeWindows(viewer);

    // Choose… asks the system file dialog (src/core/layout/file-dialog.tsx) for a file or a folder.
    await frame.click('.bm-toolbar .bm-btn.primary', { force: true });
    await frame.click('.bm-dialog button:has-text("Choose…")', { force: true });
    const dlgMode = await waitForFileDialog(page);
    await page.locator('.wos-file-dialog .fd-filter').fill(DIR);
    await page.locator('.wos-file-dialog .fd-filter').press('Enter');
    await sleep(200);
    const listed = (await fileDialogRows(page)).map(r => r.name);
    await page.locator('.wos-file-dialog .fd-row[data-path$="/sub"]').click();
    await page.locator('.wos-file-dialog [data-action="confirm"]').click();
    await waitFileDialogClosed(page);
    const pickedFolder = await frame.evaluate(() => document.querySelector('.bm-dialog input[name="address"]')?.value);
    check('Choose… lists folders first, and a selected folder can be chosen', dlgMode === 'open' && JSON.stringify(listed) === JSON.stringify(['sub', 'notes.md', 'other.txt', 'run-me.js']) && pickedFolder === '~/bm-test/sub', JSON.stringify({ dlgMode, listed, pickedFolder }));
    await frame.click('.bm-dialog button:has-text("Choose…")', { force: true });
    await waitForFileDialog(page);
    await page.screenshot({ path: `${OUT}/bookmarks-picker.png` });
    const where = () => page.evaluate(() => document.querySelector('.wos-file-dialog .fd-list')?.getAttribute('aria-label'));
    const startedIn = await where();
    await page.locator('.wos-file-dialog [data-action="up"]').click();
    await page.locator('.wos-file-dialog .fd-row[data-path$="/sub"]').dblclick();
    await sleep(150);
    const entered = await where();
    await page.locator('.wos-file-dialog [data-action="up"]').click();
    await page.locator(`.wos-file-dialog .fd-row[data-path="${DIR}/run-me.js"]`).dblclick();
    await waitFileDialogClosed(page);
    const picked = await frame.evaluate(() => document.querySelector('.bm-dialog input[name="address"]')?.value);
    check('it starts in the bookmarked folder, a double-click enters a folder, and a file fills in its path', startedIn === 'Contents of ~/bm-test/sub' && entered === 'Contents of ~/bm-test/sub' && picked === '~/bm-test/run-me.js', JSON.stringify({ startedIn, entered, picked }));
    await frame.click('.bm-dialog button[type="submit"]', { force: true });
    await sleep(300);
    const editor = await page.evaluate((p) => window.platform.host.getViewerCommand(p), `${DIR}/run-me.js`);
    const eBefore = await windowsOf(editor);
    await frame.click('.bm-row:has-text("run-me.js")', { force: true });
    const editorOpened = await until(async () => (await windowsOf(editor)) > eBefore, 8000);
    await sleep(500);
    const ran = await page.evaluate(() => window.__bookmarkScriptRan === true);
    check(`a script bookmark opens in the editor (${editor}) and never runs`, !!editorOpened && !ran, JSON.stringify({ editorOpened, ran }));
    await closeWindows(editor);

    // Show in Files opens the folder that holds it.
    await frame.hover('.bm-row:has-text("run-me.js")', { force: true });
    const xBefore = await windowsOf('explorer');
    await frame.click('.bm-row:has-text("run-me.js") [title="Show in Files"]', { force: true });
    const shown = await until(async () => {
        if ((await windowsOf('explorer')) <= xBefore) return null;
        for (const f of page.frames()) if (await f.locator('.file-item:has-text("run-me.js")').count().catch(() => 0)) return true;
        return null;
    }, 10000);
    check('Show in Files opens the enclosing folder', !!shown);
    await closeWindows('explorer');

    // A dragged file bookmark carries text only, never a vfs path Files would move.
    const runId = await frame.evaluate(() => [...document.querySelectorAll('.bm-row')].find(r => r.textContent.includes('run-me.js')).getAttribute('data-id'));
    await frame.evaluate(() => { window.__dt = new DataTransfer(); });
    await fire(`.bm-row[data-id="${runId}"]`, 'dragstart');
    const outTypes = await frame.evaluate(() => [...window.__dt.types]);
    await fire(`.bm-row[data-id="${runId}"]`, 'dragend');
    check('a dragged file bookmark carries no vfs path', !outTypes.includes('application/x-vfs-path') && outTypes.includes('text/plain'), JSON.stringify(outTypes));

    // Dropped from Files (one item and a multi-selection).
    await frame.evaluate((d) => {
        const dt = new DataTransfer();
        dt.setData('application/x-vfs-paths', JSON.stringify([`${d}/sub`, `${d}/other.txt`, `${d}/sub`]));
        dt.setData('application/x-vfs-path', `${d}/sub`);
        window.__files = dt;
    }, DIR);
    await frame.evaluate(() => document.querySelector('.bm-scroll').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: window.__files })));
    await sleep(100);
    await frame.evaluate(() => document.querySelector('.bm-scroll').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__files })));
    await sleep(300);
    store = await readStore();
    const sub = store.bookmarks.find(b => b.path === `${DIR}/sub`);
    const other = store.bookmarks.find(b => b.path === `${DIR}/other.txt`);
    const toastText = await frame.evaluate(() => document.querySelector('.bm-toast span')?.textContent);
    check('files dropped from Files become bookmarks (duplicates once)', !!sub && !!other && sub.title === 'sub' && toastText === 'Added 2 bookmarks', JSON.stringify({ sub, other, toastText }));

    const fBefore = await windowsOf('explorer');
    await frame.click('.bm-row:has-text("sub")', { force: true });
    check('a folder bookmark opens in Files', !!(await until(async () => (await windowsOf('explorer')) > fBefore, 8000)));
    await closeWindows('explorer');

    // A file that's gone is marked, and doesn't open.
    await page.evaluate((d) => window.fs.renameSync(`${d}/other.txt`, `${d}/other-moved.txt`), DIR);
    await frame.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(300);
    const missing = await frame.evaluate(() => {
        const row = [...document.querySelectorAll('.bm-row')].find(r => r.querySelector('.bm-item-title').textContent === 'other.txt');
        return { meta: row?.querySelector('.bm-item-meta').textContent, greyed: !!row?.querySelector('.bm-fav.missing') };
    });
    const allWindows = () => page.evaluate(() => document.querySelectorAll('.window').length);
    const wBefore = await allWindows();
    await frame.click('.bm-row:has-text("other.txt")', { force: true });
    await sleep(800);
    check('a missing file is marked and doesn\'t open', missing.meta?.startsWith('Missing') && missing.greyed && (await allWindows()) === wBefore, JSON.stringify(missing));
    await page.screenshot({ path: `${OUT}/bookmarks-files.png` });

    // A pasted path of an existing file opens the Add dialog with it.
    await frame.evaluate((d) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', `${d}/other-moved.txt`);
        document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    }, DIR);
    await sleep(200);
    const pastedPath = await frame.evaluate(() => document.querySelector('.bm-dialog input[name="address"]')?.value);
    check('a pasted file path opens the Add dialog', pastedPath === '~/bm-test/other-moved.txt', String(pastedPath));
    if (pastedPath) await frame.press('.bm-dialog input[name="address"]', 'Escape');

    // Search matches paths too.
    await frame.fill('.bm-search input', 'bm-test');
    await sleep(200);
    const pathHits = await frame.evaluate(() => document.querySelectorAll('.bm-row').length);
    await frame.fill('.bm-search input', '');
    check('search matches file paths', pathHits === 4, String(pathHits));

    // ── Light mode ──
    await setMode('light');
    const look = await frame.evaluate(() => ({ attr: document.documentElement.getAttribute('data-appearance'), text: getComputedStyle(document.querySelector('.bm-title h2')).color }));
    check('follows light mode (dark text)', look.attr === 'light' && lum(look.text) < 0.35, JSON.stringify(look));
    await page.screenshot({ path: `${OUT}/bookmarks-light.png` });
    await setMode('dark');

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', String(err.message).slice(0, 900));
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
