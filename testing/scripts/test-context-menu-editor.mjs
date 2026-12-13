// Desktop context menu (submenus, icons, file items) and its editor in
// Settings › Context Menu (/etc/settings/12-context-menu.js), which builds
// /etc/contextmenu.json: apps, files, commands, dividers, nested submenus and
// icons, with a live preview, undo, JSON view, revert and the default menu.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-context-menu-editor.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';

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

const readMenu = () => page.evaluate(() => JSON.parse(window.fs.readFileSync('/etc/contextmenu.json', 'utf8')));
const windows = () => page.evaluate(() => window.platform.host.callCommand('process.list').map(p => p.name));
const closeAll = async () => {
    await page.evaluate(() => window.platform.host.callCommand('process.list').forEach(p => window.platform.host.callCommand('process.kill', p.pid)));
    await sleep(400);
};
const setMode = (mode) => page.evaluate(m => window.platform.host.callCommand('set-appearance-mode', m), mode);

// ── Desktop menu helpers
const rightClickDesktop = async (x = 700, y = 300) => {
    await page.mouse.click(x, y, { button: 'right' });
    await sleep(450);
};
const hideMenu = async () => { await page.mouse.click(5, 450); await sleep(200); };
const mainButtons = () => page.evaluate(() => {
    const m = document.querySelector('.contextmenu');
    if (!m || getComputedStyle(m).display === 'none') return null;
    const panel = m.querySelector('.ctx-panel:not(.ctx-flyout)');
    return [...panel.querySelectorAll(':scope > button')].map(b => b.textContent);
});
const flyouts = () => page.evaluate(() => [...document.querySelectorAll('.contextmenu .ctx-flyout')].map(f => {
    const r = f.getBoundingClientRect();
    return { items: [...f.querySelectorAll(':scope > button')].map(b => b.textContent), left: r.left, right: r.right, top: r.top, bottom: r.bottom, visible: getComputedStyle(f).visibility !== 'hidden' };
}));
const mainRect = () => page.evaluate(() => {
    const r = document.querySelector('.contextmenu .ctx-panel:not(.ctx-flyout)').getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
});
const hoverDesktopItem = async (text, flyoutIndex = -1) => {
    const scope = flyoutIndex < 0 ? '.contextmenu .ctx-panel:not(.ctx-flyout)' : `.contextmenu .ctx-flyout >> nth=${flyoutIndex}`;
    await page.locator(scope).locator('button', { hasText: text }).first().hover();
    await sleep(350);
};

// ── Settings helpers
const editorFrame = () => until(async () => {
    for (const f of page.frames()) if (await f.locator('.cm-page').count().catch(() => 0)) return f;
    return null;
}, 20000);
const settingsFrame = () => until(async () => {
    for (const f of page.frames()) if (await f.locator('.settings-nav-item').count().catch(() => 0)) return f;
    return null;
}, 20000);
const openEditor = async () => {
    await page.evaluate(() => window.platform.host.openWindow('ui.settings', '12-context-menu'));
    const f = await editorFrame();
    await sleep(500);
    return f;
};
const rowTitles = (f) => f.evaluate(() => [...document.querySelectorAll('.cm-tree .cm-row')].map(r => {
    const t = r.querySelector('.cm-row-title');
    return t ? t.textContent : '—';
}));
const row = (f, title) => f.locator('.cm-row').filter({ has: f.locator('.cm-row-title', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) }).first();
const previewMain = (f) => f.evaluate(() => [...document.querySelectorAll('[data-testid=cm-preview-menu] > .cm-p-item, [data-testid=cm-preview-menu] > .cm-p-divider')]
    .map(el => el.classList.contains('cm-p-divider') ? '---' : el.querySelector('.cm-p-label').textContent));
const previewFlyouts = (f) => f.evaluate(() => [...document.querySelectorAll('[data-testid=cm-preview-flyout]')].map(p =>
    [...p.querySelectorAll(':scope > .cm-p-item, :scope > .cm-p-divider, :scope > .cm-p-empty')].map(el =>
        el.classList.contains('cm-p-divider') ? '---' : el.classList.contains('cm-p-empty') ? '(empty)' : el.querySelector('.cm-p-label').textContent)));
const status = (f) => f.locator('[data-testid=cm-status]').innerText();
const click = (loc) => loc.click({ force: true });
const inspector = (f) => f.locator('[data-testid=cm-inspector]');
const addButton = (f, label) => f.locator('[data-testid=cm-add] button', { hasText: label });
// Playwright's dragTo starts no HTML5 drag inside this nested frame, so fire the
// drag events the browser would (same handlers, same DataTransfer).
const dragRow = (f, from, to, where = 0.5) => f.evaluate(([a, b, where]) => {
    const find = t => [...document.querySelectorAll('.cm-row')].find(r => r.querySelector('.cm-row-title')?.textContent === t);
    const src = find(a), dst = find(b), dt = new DataTransfer();
    const fire = (el, type, x, y) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
    const s = src.getBoundingClientRect(), d = dst.getBoundingClientRect();
    fire(src, 'dragstart', s.left + 10, s.top + 5);
    const x = d.left + 20, y = d.top + d.height * where;
    fire(dst, 'dragenter', x, y); fire(dst, 'dragover', x, y);
    // A drop target says yes by cancelling dragover; only then does the browser drop.
    const accepted = !fire(dst, 'dragover', x, y);
    if (accepted) fire(dst, 'drop', x, y);
    fire(src, 'dragend', x, y);
    return accepted;
}, [from, to, where]);
// Same JSON, whatever the key order.
const canonical = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x);

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');
    await sleep(300);

    // ── The shipped menu on the desktop
    await rightClickDesktop();
    const top = await mainButtons();
    check('desktop menu shows the default items (titles only, no icon names in the text)',
        JSON.stringify(top) === JSON.stringify(['Explorer', 'Terminal', 'App Manager', 'Change Wallpaper', 'Settings', 'Portfolio', 'Toggle Fullscreen']), JSON.stringify(top));
    const icon = await page.evaluate(() => {
        const el = document.querySelector('.contextmenu .ctx-icon[data-icon="folder"]');
        if (!el) return null;
        const before = getComputedStyle(el, '::before');
        return { content: before.content, font: getComputedStyle(el).fontFamily, width: el.getBoundingClientRect().width };
    });
    check('items show their Material Symbols icon', !!icon && icon.content === '"folder"' && /Material Symbols/.test(icon.font) && icon.width > 10, JSON.stringify(icon));
    const glass = await page.evaluate(() => {
        const s = getComputedStyle(document.querySelector('.contextmenu .ctx-panel'));
        return { bg: s.backgroundColor, blur: s.backdropFilter };
    });
    check('the menu panel is glass', /blur/.test(glass.blur) && glass.bg !== 'rgba(0, 0, 0, 0)', JSON.stringify(glass));
    await page.screenshot({ path: `${SHOTS}/ctxmenu-desktop-default.png` });

    await hoverDesktopItem('Settings');
    let fl = await flyouts();
    const main = await mainRect();
    check('pointing at a submenu opens its flyout', fl.length === 1 && fl[0].visible
        && JSON.stringify(fl[0].items) === JSON.stringify(['All Settings', 'Window Manager', 'Keyboard Shortcuts', 'Edit This Menu']), JSON.stringify(fl));
    check('the flyout opens to the right of the menu', fl.length === 1 && fl[0].left >= main.right && fl[0].left - main.right < 12, JSON.stringify({ main, fl: fl[0] }));
    check('the submenu row shows as open', await page.locator('.contextmenu .ctx-submenu-btn.open', { hasText: 'Settings' }).count() === 1);
    await page.screenshot({ path: `${SHOTS}/ctxmenu-desktop-flyout.png` });
    await hoverDesktopItem('Terminal');
    await sleep(200);
    check('pointing at another item closes the flyout', (await flyouts()).length === 0);
    await hideMenu();

    // Near the right edge, the flyout opens on the left.
    await rightClickDesktop(1330, 420);
    await hoverDesktopItem('Settings');
    fl = await flyouts();
    const mainR = await mainRect();
    check('near the right edge, the flyout opens on the left', fl.length === 1 && fl[0].right <= mainR.left + 1 && fl[0].left >= 0, JSON.stringify({ mainR, fl: fl[0] }));
    // Near the bottom edge, it moves up to stay in the window.
    await hideMenu();
    await rightClickDesktop(300, 815);
    await hoverDesktopItem('Settings');
    fl = await flyouts();
    check('near the bottom edge, the flyout stays inside the window', fl.length === 1 && fl[0].bottom <= 900 - 7, JSON.stringify(fl[0]));

    // A flyout item runs like any other entry.
    await hoverDesktopItem('Edit This Menu', 0);
    await page.locator('.contextmenu .ctx-flyout button', { hasText: 'Edit This Menu' }).click();
    await sleep(300);
    check('choosing a flyout item closes the menu', await page.evaluate(() => getComputedStyle(document.querySelector('.contextmenu')).display === 'none'));
    let f = await editorFrame();
    check('"Edit This Menu" opens Settings at Context Menu', !!f);
    await closeAll();

    // `open` items open files like a double-click (the portfolio opens sandboxed).
    await rightClickDesktop();
    await page.locator('.contextmenu button', { hasText: 'Portfolio' }).first().click();
    const opened = await until(async () => (await windows()).includes('ui.sandboxed-app'), 8000);
    check('a file item opens the file (Portfolio → sandboxed page)', !!opened, JSON.stringify(await windows()));
    await closeAll();

    // ── The editor
    f = await openEditor();
    const sf = await settingsFrame();
    const labels = (await sf.locator('.settings-nav-item span:last-child').allTextContents()).map(t => t.trim());
    check('Settings lists "Context Menu"', labels.includes('Context Menu'), labels.join(', '));
    let rows = await rowTitles(f);
    check('the tree shows the menu, submenu items included',
        JSON.stringify(rows) === JSON.stringify(['Explorer', 'Terminal', 'App Manager', '—', 'Change Wallpaper', 'Settings', 'All Settings', 'Window Manager', 'Keyboard Shortcuts', '—', 'Edit This Menu', '—', 'Portfolio', 'Toggle Fullscreen']), JSON.stringify(rows));
    check('the preview shows the same menu',
        JSON.stringify(await previewMain(f)) === JSON.stringify(['Explorer', 'Terminal', 'App Manager', '---', 'Change Wallpaper', 'Settings', '---', 'Portfolio', 'Toggle Fullscreen']), JSON.stringify(await previewMain(f)));
    check('nothing changed yet: Save is off', await f.locator('[data-testid=cm-save]').isDisabled() && /Saved/.test(await status(f)), await status(f));

    // Preview: pointing at a submenu opens it; clicking an item selects it in the tree.
    await f.locator('[data-testid=cm-preview-item]', { hasText: 'Settings' }).hover({ force: true });
    await sleep(300);
    check('preview: pointing at a submenu opens it',
        JSON.stringify(await previewFlyouts(f)) === JSON.stringify([['All Settings', 'Window Manager', 'Keyboard Shortcuts', '---', 'Edit This Menu']]), JSON.stringify(await previewFlyouts(f)));
    await click(f.locator('[data-testid=cm-preview-flyout] .cm-p-item', { hasText: 'Window Manager' }));
    await sleep(300);
    check('preview: clicking an item selects it for editing', await f.locator('.cm-node.selected > .cm-row .cm-row-title').innerText() === 'Window Manager'
        && await inspector(f).locator('[data-testid=cm-title]').inputValue() === 'Window Manager');
    await f.locator('.cm-page h1').hover({ force: true });
    await sleep(400);
    check('preview: the selected item\'s submenu stays open', (await previewFlyouts(f)).length === 1);
    await page.screenshot({ path: `${SHOTS}/ctxmenu-editor-selected.png` });

    // Add an app after "Toggle Fullscreen".
    await click(row(f, 'Toggle Fullscreen'));
    await click(addButton(f, 'App'));
    await sleep(200);
    check('Add App adds an item after the selected one, selected', (await rowTitles(f)).at(-1) === 'Untitled' && await inspector(f).count() === 1);
    check('a new app item asks for an app', /Choose an app/.test(await inspector(f).innerText()));
    await inspector(f).locator('[data-testid=cm-app-select]').selectOption('ui.terminal');
    await sleep(200);
    check('choosing the app fills in its name and icon', await inspector(f).locator('[data-testid=cm-title]').inputValue() === 'Terminal'
        && await inspector(f).locator('[data-testid=cm-icon-trigger]').innerText().then(t => /terminal/.test(t)));
    await inspector(f).locator('[data-testid=cm-title]').fill('Another Terminal');
    await sleep(150);
    check('the preview follows the title as you type', (await previewMain(f)).at(-1) === 'Another Terminal', JSON.stringify(await previewMain(f)));
    // Icon picker: search, pick.
    await click(inspector(f).locator('[data-testid=cm-icon-trigger]'));
    await f.locator('.cm-icon-pop input').fill('rocket');
    await sleep(100);
    await click(f.locator('.cm-icon-grid button[data-icon-name="rocket_launch"]'));
    await sleep(150);
    check('the icon picker sets the icon (tree and preview)', await f.locator('.cm-node.selected > .cm-row .cm-row-icon').innerText() === 'rocket_launch'
        && await f.locator('[data-testid=cm-preview-menu] > .cm-p-item.selected .cm-p-icon').innerText() === 'rocket_launch');
    check('unsaved changes are shown', /Unsaved/.test(await status(f)) && !(await f.locator('[data-testid=cm-save]').isDisabled()), await status(f));

    // A submenu with a file and a divider inside it.
    await click(addButton(f, 'Submenu'));
    await sleep(150);
    await inspector(f).locator('[data-testid=cm-title]').fill('My Stuff');
    await click(addButton(f, 'File'));
    await sleep(150);
    check('with a submenu selected, Add puts the item inside it',
        (await f.locator('.cm-node').filter({ has: row(f, 'My Stuff') }).locator('.cm-children .cm-node.selected').count()) === 1);
    await page.evaluate(() => window.fs.writeFileSync('/home/user1/cm-test-notes.txt', 'hello'));
    await inspector(f).locator('[data-testid=cm-path]').fill('/home/user1/cm-test-notes.txt');
    await inspector(f).locator('[data-testid=cm-title]').fill('Notes');
    await sleep(150);
    check('a file item says what will open it', /Opens in/.test(await inspector(f).innerText()), (await inspector(f).innerText()).slice(0, 200));
    await inspector(f).locator('[data-testid=cm-path]').fill('/home/user1/nope.txt');
    await sleep(150);
    check('a missing file is flagged', /doesn't exist/.test(await inspector(f).innerText()));
    await inspector(f).locator('[data-testid=cm-path]').fill('/home/user1/cm-test-notes.txt');
    await click(addButton(f, 'Divider'));
    await sleep(150);
    // A script, run rather than opened.
    await page.evaluate(() => window.fs.writeFileSync('/home/user1/cm-test-script.js', 'window.top.__cmRan = (window.top.__cmRan || 0) + 1'));
    await click(addButton(f, 'File'));
    await sleep(150);
    await inspector(f).locator('[data-testid=cm-path]').fill('/home/user1/cm-test-script.js');
    await inspector(f).locator('[data-testid=cm-title]').fill('Run My Script');
    await sleep(100);
    await click(inspector(f).locator('[data-testid=cm-run-script]'));
    await sleep(150);
    check('a script can be set to run instead of open', /Runs the script/.test(await inspector(f).innerText()));
    let previewNow = await previewFlyouts(f);
    check('preview shows the new submenu with its items', JSON.stringify(previewNow) === JSON.stringify([['Notes', '---', 'Run My Script']]), JSON.stringify(previewNow));

    // A command with a syntax error is flagged.
    await click(row(f, 'Another Terminal'));
    await click(addButton(f, 'Command'));
    await sleep(150);
    await inspector(f).locator('[data-testid=cm-cmd]').fill("service('001-core.layout', 'open-window') (command('ui.terminal')");
    await sleep(150);
    check('a command with a syntax error is flagged', /syntax error/.test(await inspector(f).innerText()));
    await inspector(f).locator('[data-testid=cm-cmd]').fill("platform.host.getFS().writeFileSync('/tmp/cm-flag.txt', $args[0])");
    await inspector(f).locator('textarea').nth(1).fill('from-args');
    await inspector(f).locator('[data-testid=cm-title]').fill('Set Flag');
    await sleep(150);
    check('a valid command has no warning', !/syntax error/.test(await inspector(f).innerText()));

    // Move: up/down, into the submenu above, out again.
    await click(inspector(f).locator('button[title="Move up"]'));
    await sleep(100);
    rows = await rowTitles(f);
    check('Move up', rows.indexOf('Set Flag') < rows.indexOf('Another Terminal'), JSON.stringify(rows.slice(-8)));
    await click(inspector(f).locator('button[title="Move down"]'));
    await sleep(100);
    await click(inspector(f).locator('button[title="Move down"]'));
    await sleep(100);
    await click(inspector(f).locator('[data-testid=cm-indent]'));
    await sleep(150);
    let saved = null;
    check('Move into puts it at the end of the submenu above', JSON.stringify((await previewFlyouts(f))[0]) === JSON.stringify(['Notes', '---', 'Run My Script', 'Set Flag']), JSON.stringify(await previewFlyouts(f)));
    await click(inspector(f).locator('[data-testid=cm-outdent]'));
    await sleep(150);
    rows = await rowTitles(f);
    check('Move out puts it after the submenu', rows.at(-1) === 'Set Flag', JSON.stringify(rows.slice(-6)));

    // Drag "Set Flag" into "My Stuff"; a submenu can't be dragged into itself.
    check('a submenu can\'t be dropped into its own item', !(await dragRow(f, 'My Stuff', 'Notes')));
    check('dropping onto a submenu is accepted', await dragRow(f, 'Set Flag', 'My Stuff'));
    await sleep(250);
    check('dragging an item onto a submenu moves it in', JSON.stringify((await previewFlyouts(f))[0] || []).includes('Set Flag')
        && (await rowTitles(f)).at(-1) === 'Set Flag' && (await f.locator('.cm-node').filter({ has: row(f, 'My Stuff') }).locator('.cm-children .cm-row-title', { hasText: 'Set Flag' }).count()) === 1,
        JSON.stringify(await previewFlyouts(f)));

    // Undo / redo.
    await click(f.locator('[data-testid=cm-undo]'));
    await sleep(150);
    check('Undo takes the drag back', (await f.locator('.cm-node').filter({ has: row(f, 'My Stuff') }).locator('.cm-children .cm-row-title', { hasText: 'Set Flag' }).count()) === 0);
    await click(f.locator('[data-testid=cm-redo]'));
    await sleep(150);
    check('Redo does it again', (await f.locator('.cm-node').filter({ has: row(f, 'My Stuff') }).locator('.cm-children .cm-row-title', { hasText: 'Set Flag' }).count()) === 1);
    await page.screenshot({ path: `${SHOTS}/ctxmenu-editor-dark.png` });

    // Unsaved work survives a trip to another page.
    await click(sf.locator('.settings-nav-item', { hasText: 'Keyboard Shortcuts' }));
    await sleep(500);
    await click(sf.locator('.settings-nav-item', { hasText: 'Context Menu' }));
    f = await editorFrame();
    await sleep(400);
    check('unsaved changes survive switching Settings pages', (await rowTitles(f)).includes('Another Terminal') && /Unsaved/.test(await status(f)));

    // Save.
    await click(f.locator('[data-testid=cm-save]'));
    await sleep(300);
    saved = await readMenu();
    const stuff = saved.find(e => e.title === 'My Stuff');
    const another = saved.find(e => e.title === 'Another Terminal');
    check('Save writes /etc/contextmenu.json', !!stuff && !!another && /Saved/.test(await status(f)), await status(f));
    check('an app item is { command, window: true, icon }', another && another.command === 'ui.terminal' && another.window === true && another.icon === 'rocket_launch' && another.type === 'action', JSON.stringify(another));
    check('a submenu is { type: "submenu", children }', stuff && stuff.type === 'submenu' && Array.isArray(stuff.children) && stuff.children.length === 4, JSON.stringify(stuff));
    const notes = stuff && stuff.children[0];
    const script = stuff && stuff.children[2];
    check('a file item is { open: path }', notes && notes.open === '/home/user1/cm-test-notes.txt' && !notes.cmd && !notes.command, JSON.stringify(notes));
    check('a run-script item passes the path as $args, never in the code', script && script.cmd === "service('root', 'exec') ($args[0])" && JSON.stringify(script.args) === '["/home/user1/cm-test-script.js"]', JSON.stringify(script));
    check('a divider is { type: "divider" }', stuff && stuff.children[1].type === 'divider');
    check('the file has no editor-only fields', !JSON.stringify(saved).includes('"_k"'));
    check('the file is formatted one item per line', (await page.evaluate(() => window.fs.readFileSync('/etc/contextmenu.json', 'utf8'))).split('\n').some(l => /^\s+\{ "id": ".+", "type": "action", "title": "Explorer"/.test(l)));
    await closeAll();

    // The saved menu on the desktop.
    await rightClickDesktop();
    const after = await mainButtons();
    check('the desktop shows the saved items', after && after.includes('Another Terminal') && after.includes('My Stuff'), JSON.stringify(after));
    await hoverDesktopItem('My Stuff');
    fl = await flyouts();
    check('the new submenu opens on the desktop', fl.length === 1 && JSON.stringify(fl[0].items) === JSON.stringify(['Notes', 'Run My Script', 'Set Flag']), JSON.stringify(fl));
    await page.screenshot({ path: `${SHOTS}/ctxmenu-desktop-saved.png` });
    await page.locator('.contextmenu .ctx-flyout button', { hasText: 'Run My Script' }).click();
    await sleep(600);
    check('a run-script item runs it', await page.evaluate(() => window.__cmRan) === 1);
    await rightClickDesktop();
    await hoverDesktopItem('My Stuff');
    await page.locator('.contextmenu .ctx-flyout button', { hasText: 'Set Flag' }).click();
    await sleep(400);
    check('a command item gets its arguments as $args', await page.evaluate(() => { try { return window.fs.readFileSync('/tmp/cm-flag.txt', 'utf8') } catch (_) { return null } }) === 'from-args');
    await rightClickDesktop();
    await hoverDesktopItem('My Stuff');
    await page.locator('.contextmenu .ctx-flyout button', { hasText: 'Notes' }).click();
    check('a file item opens the file', !!await until(async () => (await windows()).some(n => n !== 'ui.settings'), 6000), JSON.stringify(await windows()));
    await closeAll();

    // JSON view: bad JSON is refused, good JSON replaces the tree; deep nesting is flagged.
    f = await openEditor();
    await click(f.locator('[data-testid=cm-edit-json]'));
    await f.locator('[data-testid=cm-json]').fill('[ { "title": "oops" ');
    await click(f.locator('.cm-json button', { hasText: 'Apply' }));
    await sleep(150);
    check('JSON view: invalid JSON is refused', await f.locator('.cm-json-error').count() === 1);
    const deep = [{ id: 'a', type: 'submenu', title: 'L1', children: [{ id: 'b', type: 'submenu', title: 'L2', children: [{ id: 'c', type: 'submenu', title: 'L3', children: [{ id: 'd', type: 'submenu', title: 'L4', children: [{ id: 'e', type: 'submenu', title: 'L5', children: [{ id: 'f', type: 'action', title: 'Too deep', command: 'ui.terminal', window: true }] }] }] }] }] }, { id: 'g', type: 'action', title: 'Keep me', command: 'ui.terminal', window: true, custom: 42 }];
    await f.locator('[data-testid=cm-json]').fill(JSON.stringify(deep));
    await click(f.locator('.cm-json button', { hasText: 'Apply' }));
    await sleep(200);
    rows = await rowTitles(f);
    check('JSON view: valid JSON replaces the tree', JSON.stringify(rows) === JSON.stringify(['L1', 'L2', 'L3', 'L4', 'L5', 'Too deep', 'Keep me']), JSON.stringify(rows));
    await click(row(f, 'L5'));
    await sleep(150);
    check('a submenu nested too deep is flagged', /Too deep/.test(await inspector(f).innerText()));
    check('preview: the too-deep submenu shows empty, like the desktop', JSON.stringify((await previewFlyouts(f)).at(-1)) === '["(empty)"]', JSON.stringify(await previewFlyouts(f)));
    await click(row(f, 'L4'));
    await click(addButton(f, 'Submenu'));
    await sleep(150);
    rows = await rowTitles(f);
    check('Add won\'t nest a submenu deeper than the desktop shows', rows.indexOf('New Submenu') > rows.indexOf('Too deep'), JSON.stringify(rows));
    await click(f.locator('[data-testid=cm-save]'));
    await sleep(200);
    saved = await readMenu();
    check('fields the editor doesn\'t know are kept', saved.find(e => e.title === 'Keep me')?.custom === 42, JSON.stringify(saved.at(-1)));

    // Desktop: the deep menu cascades; the level past the limit is empty.
    await closeAll();
    await rightClickDesktop(150, 120);
    for (const [i, t] of ['L1', 'L2', 'L3', 'L4', 'L5'].entries()) await hoverDesktopItem(t, i - 1);
    fl = await flyouts();
    check('desktop: submenus cascade, and stop at the depth limit', fl.length === 5 && fl.at(-1).items.length === 0
        && fl.every((x, i) => i === 0 || x.left >= fl[i - 1].left || x.right <= fl[i - 1].left + 1), JSON.stringify(fl.map(x => [x.left, x.items.length])));
    await page.screenshot({ path: `${SHOTS}/ctxmenu-desktop-deep.png` });
    await hideMenu();

    // Restore the default menu, then Revert, then Save the default.
    f = await openEditor();
    await click(f.locator('[data-testid=cm-defaults]'));
    await sleep(500);
    check('Restore the Default Menu loads it as unsaved changes', (await previewMain(f))[0] === 'Explorer' && !(await f.locator('[data-testid=cm-save]').isDisabled()), JSON.stringify(await previewMain(f)));
    await click(f.locator('[data-testid=cm-revert]'));
    await sleep(200);
    check('Revert goes back to the saved file', (await rowTitles(f))[0] === 'L1' && !/Unsaved/.test(await status(f)), await status(f));
    await click(f.locator('[data-testid=cm-defaults]'));
    await sleep(500);
    await click(f.locator('[data-testid=cm-save]'));
    await sleep(200);
    saved = await readMenu();
    const shipped = await page.evaluate(async () => (await fetch('/public/mount/etc/contextmenu.json', { cache: 'no-cache' })).json());
    check('saving the default menu writes the shipped items', canonical(saved) === canonical(shipped));

    // Light mode looks.
    await setMode('light');
    await sleep(500);
    await click(row(f, 'Settings'));
    await sleep(300);
    await page.screenshot({ path: `${SHOTS}/ctxmenu-editor-light.png` });
    await closeAll();
    await rightClickDesktop();
    await hoverDesktopItem('Settings');
    await page.screenshot({ path: `${SHOTS}/ctxmenu-desktop-light.png` });
    const lightText = await page.evaluate(() => getComputedStyle(document.querySelector('.contextmenu .ctx-flyout button')).color);
    check('light mode: the flyout uses dark text', /rgba?\(0, 0, 0/.test(lightText), lightText);
    await hideMenu();
    await setMode('dark');

    // A broken file: the editor says so and offers the default menu.
    await page.evaluate(() => window.fs.writeFileSync('/etc/contextmenu.json', '{ not json'));
    f = await openEditor();
    check('an invalid file is reported', /isn't valid/.test(await f.locator('.cm-banner').innerText().catch(() => '')));
    await click(f.locator('.cm-banner button', { hasText: 'Default' }));
    await sleep(500);
    await click(f.locator('[data-testid=cm-save]'));
    await sleep(200);
    check('starting from the default menu fixes it', canonical(await readMenu()) === canonical(shipped));
    await closeAll();

    // The editor in a small Settings window (the default size) stacks the preview above the tree.
    f = await openEditor();
    const narrow = await f.evaluate(() => {
        const p = document.querySelector('.cm-preview-col').getBoundingClientRect();
        const t = document.querySelector('.cm-tree-col').getBoundingClientRect();
        return { previewAbove: p.bottom <= t.top + 1, fits: document.querySelector('.cm-page').scrollWidth <= document.querySelector('.settings-content').clientWidth + 1 };
    });
    check('in the default window size, the preview sits above the tree and nothing overflows', narrow.previewAbove && narrow.fits, JSON.stringify(narrow));
    await page.screenshot({ path: `${SHOTS}/ctxmenu-editor-narrow.png` });
    await page.evaluate(() => { const w = [...document.querySelectorAll('.window')].pop(); w.style.width = '1300px'; w.style.height = '820px'; w.style.left = '40px'; w.style.top = '20px'; });
    await sleep(500);
    const wide = await f.evaluate(() => {
        const p = document.querySelector('.cm-preview-col').getBoundingClientRect();
        const t = document.querySelector('.cm-tree-col').getBoundingClientRect();
        return { side: p.left >= t.right - 1 };
    });
    check('in a wide window, the preview sits beside the tree', wide.side, JSON.stringify(wide));
    await click(row(f, 'Settings'));
    await sleep(300);
    await page.screenshot({ path: `${SHOTS}/ctxmenu-editor-wide.png` });

    check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  test crashed —', err && err.stack ? err.stack.split('\n').slice(0, 4).join(' ') : err);
    await page.screenshot({ path: `${SHOTS}/ctxmenu-crash.png` }).catch(() => {});
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
