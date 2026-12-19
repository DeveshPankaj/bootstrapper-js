// Remote Machines (docs/public/mount/opt/apps/remote-machines/, ui.remote-machines) against the fake
// SSH bridge (testing/scripts/lib/fake-ssh-bridge.mjs), so no real machine is touched:
//   - a glass window in dark and light, the welcome steps, bridge settings (Test, Save);
//   - adding a machine: validation, the host-key question, a wrong password then the sign-in card;
//   - Files: hidden files, sorting, the filter, keyboard selection (arrows, Shift, Home / End, ⌘A,
//     type-ahead, ⌫ up), shift / ⌘ clicks, the context menu, New Folder / Rename / Delete in in-app
//     dialogs, the editor (Save, ⌘S, discard asks), uploads (with Replace), a download, and copies to
//     and from the OS's Files;
//   - Terminal: focus goes to a new shell, it echoes, light / dark palettes, numbered second shell;
//   - Containers: Stop asks first, busy states, Start; Monitor: tiles, charts drawn from the CSS
//     series colours (fill="none" lines), legend values, Stop Process asks first;
//   - the machine menu: Duplicate keeps the sign-in, Remove asks; an unreachable machine; a
//     macOS machine (no monitor, no LXD); a dropped connection comes back;
//   - a narrow window: the machine list becomes a drawer behind a button;
//   - no native prompt / confirm / alert (only NET-7's bridge approval may use one) and no page errors.
// Screenshots: testing/screenshots/glass-ui/remote-machines-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-remote-machines.mjs
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { startFakeBridge } from './lib/fake-ssh-bridge.mjs';
import { waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
let lastCheck = '(start)';
const check = (name, ok, detail = '') => {
  lastCheck = name;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(120)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// Static: the page uses in-app dialogs; the one native confirm left is the bridge approval (NET-7).
const SRC = readFileSync('docs/public/mount/opt/apps/remote-machines/main.html', 'utf8');
const natives = [...SRC.matchAll(/(^|[^A-Za-z_.])(window\.)?(confirm|prompt|alert)\(/g)].length;
check('only the NET-7 bridge approval uses a native dialog', natives === 1 && /const ok = window\.confirm\(`Remote Machines is about to sign in/.test(SRC), `${natives} native call(s)`);

const B = await startFakeBridge({ port: 7198 });
const web = B.machines['web.test'];
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
const dialogs = [];
page.on('pageerror', (e) => errors.push(`after “${lastCheck}”: ${String(e.message).slice(0, 200)}`));
page.on('dialog', (d) => { dialogs.push(d.message().slice(0, 80)); d.accept(); });
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(350); };
const vfs = {
  read: (p) => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; }, p),
  write: (p, text) => page.evaluate(([p, text]) => {
    const fs = window.platform.host.getFS();
    let cur = '';
    for (const part of p.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
    fs.writeFileSync(p, text);
  }, [p, text]),
};
const disk = (p) => web.disk.get(p);
const diskText = (p) => disk(p)?.data?.toString('utf8') ?? null;

let f = null;
const rmFrame = async () => { for (const fr of page.frames()) if (await fr.locator('#bridge').count().catch(() => 0)) return fr; return null; };
const click = (sel, opts = {}) => f.locator(sel).first().click({ force: true, ...opts });
const text = (sel) => f.locator(sel).first().textContent({ timeout: 3000 }).catch(() => '');
const count = (sel) => f.locator(sel).count();
const modalTitle = () => text('#modals .overlay:last-child .modal-head .grow');
const modals = () => count('#modals .overlay');
const menuLabels = () => f.$$eval('.menu .menu-item .label', (els) => els.map((e) => e.textContent));
const menuPick = (label) => f.locator('.menu .menu-item', { hasText: label }).first().click({ force: true });
const modalButton = (label) => f.locator('#modals .overlay:last-child .modal button', { hasText: label }).last().click({ force: true });
const toasts = () => f.$$eval('#toasts .toast', (els) => els.map((e) => e.textContent));
const st = (i = 0) => f.evaluate((i) => {
  const R = window.__remoteMachines; const c = R.conns[i]; if (!c) return null;
  const s = R.stateOf(c);
  return { name: c.name, status: s.session.status, error: s.session.error || '', path: s.files.path, sel: [...s.files.sel].sort(), cursor: s.files.cursor, tab: s.tab, terms: s.terms.list.map((t) => t.title) };
}, i);
const rowPaths = () => f.$$eval('#main table.grid tr.item', (trs) => trs.map((tr) => tr.dataset.path));
const rowNames = () => f.$$eval('#main table.grid tr.item td.nm .cell > span[title]', (els) => els.map((e) => e.textContent));
const status = () => text('#main .status');
const goTab = async (label) => { await f.locator('.tabs button', { hasText: label }).first().click({ force: true }); await sleep(250); };
const loadDir = (p, i = 0) => f.evaluate(([p, i]) => window.__remoteMachines.loadDir(window.__remoteMachines.conns[i], p), [p, i]);
const focusList = () => f.locator('.files-list').focus();
const press = async (key, n = 1) => { for (let k = 0; k < n; k++) { await page.keyboard.press(key); await sleep(40); } };
const termText = (i = 0) => f.evaluate((i) => {
  const R = window.__remoteMachines; const t = R.stateOf(R.conns[0]).terms.list[i]; if (!t) return '';
  const b = t.term.buffer.active; const out = [];
  for (let k = 0; k < b.length; k++) out.push(b.getLine(k).translateToString(true));
  return out.join('\n');
}, i);
const addMachine = async (address, password) => {
  await click('#add-btn');
  await until(() => f.locator('.modal input[placeholder^="user@host"]').count());
  await f.locator('.modal input[placeholder^="user@host"]').fill(address);
  if (password != null) await f.locator('.modal input[type=password]').first().fill(password);
  await modalButton('Add and connect');
};

try {
  await page.goto(BASE);
  await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
  await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
  await setMode('dark');
  check('installs from the registry', await ensureApp(page, 'remote-machines', 'ui.remote-machines'));
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  f = await until(rmFrame);
  await until(() => f.evaluate(() => !!window.__remoteMachines));
  await sleep(400);

  // ── Window, appearance, welcome ───────────────────────────────────────────
  const shell = await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.remote-machines"]')].pop(); return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth }; });
  const look = await f.evaluate(() => ({ appearance: document.documentElement.getAttribute('data-appearance'), bg: getComputedStyle(document.body).backgroundColor, color: getComputedStyle(document.body).color, scheme: getComputedStyle(document.documentElement).colorScheme }));
  check('a glass window, dark, transparent page', shell.glass && shell.width >= 1000 && look.appearance === 'dark' && look.bg === 'rgba(0, 0, 0, 0)' && /255, 255, 255/.test(look.color), JSON.stringify({ ...shell, ...look }));
  check('no color-scheme on the page (it would paint the frame opaque)', !/dark/.test(look.scheme || ''), look.scheme);
  check('the welcome screen has two steps', (await count('.welcome .step')) === 2 && /Add a machine/.test(await text('.welcome')), await text('.welcome h1'));
  await page.screenshot({ path: `${OUT}/remote-machines-welcome-dark.png` });

  // ── Bridge settings ───────────────────────────────────────────────────────
  await click('#bridge');
  await until(() => f.locator('.modal input[type=url]').count());
  check('bridge settings is a dialog', (await modalTitle()) === 'SSH Bridge' && (await f.evaluate(() => document.querySelector('.modal')?.getAttribute('role'))) === 'dialog');
  await f.locator('.modal input[type=url]').fill(B.url);
  await f.locator('.modal button', { hasText: /^Test$/ }).click({ force: true });
  const tested = await until(async () => { const t = await text('.modal .ok-text'); return /Bridge 1\.3\.0 is running/.test(t) ? t : null; });
  check('Test finds the bridge', !!tested, tested || await text('.modal [role=status]'));
  await f.locator('.modal button', { hasText: /^Save$/ }).click({ force: true });
  const bridgeOk = await until(async () => /Bridge 1\.3\.0/.test(await text('#bridge')));
  check('Save points the app at it', bridgeOk && (await modals()) === 0, await text('#bridge'));
  check('the first step shows done', !!(await until(() => count('.welcome .step-n.done'))));

  // ── Add a machine: validation, host key, wrong password, sign in ──────────
  await click('#add-btn');
  await until(() => f.locator('.modal input[placeholder^="user@host"]').count());
  check('Add a Machine dialog', (await modalTitle()) === 'Add a Machine');
  await modalButton('Add and connect');
  check('an empty address is refused in the dialog', /Enter user@host/.test(await text('.modal .err')), await text('.modal .err'));
  await f.locator('.modal input[placeholder^="user@host"]').fill('demo@web.test');
  await f.locator('.modal input[type=password]').first().fill('wrong');
  await modalButton('Add and connect');
  const trust = await until(() => f.locator('.modal button', { hasText: 'Trust and connect' }).count());
  check('the first connection asks about the host key', !!trust && (await text('.modal .fp')) === 'SHA256:fake-web.test', await text('.modal .fp'));
  await sleep(300);   // let the open animation finish
  await page.screenshot({ path: `${OUT}/remote-machines-hostkey-dark.png` });
  await modalButton('Trust and connect');
  const signin = await until(() => f.locator('.card.signin').count());
  check('a wrong password shows the sign-in card', !!signin && /Permission denied/.test(await text('.card.signin')), (await st())?.status);
  await page.screenshot({ path: `${OUT}/remote-machines-signin-dark.png` });
  await f.locator('.card.signin input[type=password]').fill('secret');
  await f.locator('.card.signin input[type=password]').press('Enter');
  check('signs in', !!(await until(async () => (await st()).status === 'online')), JSON.stringify(await st()));
  const login = B.logins[B.logins.length - 1];
  check('the bridge got the trusted key and the new password', login.password === 'secret' && login.hostKey === 'SHA256:fake-web.test');

  // ── Header and sidebar ────────────────────────────────────────────────────
  await until(() => count('#main table.grid'));
  check('the sidebar row shows the machine and a green dot', (await count('#conns .conn')) === 1 && (await count('#conns .conn .avatar .dot.ok')) === 1, await text('#conns'));
  const who = await text('#main .head .who');
  check('the header names the machine, its address and OS', /web\.test/.test(who) && /demo@web\.test/.test(who) && /Linux/.test(who), who);
  check('the document title names the machine', (await f.evaluate(() => document.title)) === 'web.test — Remote Machines');
  check('four tabs, Files selected', (await count('.tabs button')) === 4 && (await f.locator('.tabs button[aria-selected="true"]').textContent()).includes('Files'));

  // ── Files ─────────────────────────────────────────────────────────────────
  await loadDir('/home/demo');
  await until(async () => (await rowPaths()).includes('/home/demo/notes.txt'));
  check('folders first, hidden files hidden', JSON.stringify(await rowNames()) === JSON.stringify(['projects', 'notes.txt', 'report.csv']), JSON.stringify(await rowNames()));
  check('the status counts items and hidden ones', /3 items · 1 hidden/.test(await status()), await status());
  await click('button[aria-label="Hidden files"]');
  await until(async () => (await rowNames()).includes('.bashrc'));
  check('the eye button shows hidden files', (await rowNames()).includes('.bashrc'));
  await click('button[aria-label="Hidden files"]');
  await sleep(150);
  await page.screenshot({ path: `${OUT}/remote-machines-files-dark.png` });

  // Sorting and filtering on a long folder.
  await loadDir('/var/log/archive');
  await until(async () => (await rowPaths()).length === 60);
  check('60 files listed', (await rowPaths()).length === 60);
  await f.locator('th button', { hasText: 'Size' }).click({ force: true });
  await sleep(150);
  let names = await rowNames();
  check('Size sorts largest first', names[0] === 'log-060.txt' && names[59] === 'log-001.txt', names.slice(0, 2).join());
  await f.locator('th button', { hasText: 'Size' }).click({ force: true });
  await sleep(150);
  names = await rowNames();
  check('again: smallest first', names[0] === 'log-001.txt', names[0]);
  await f.locator('th button', { hasText: 'Modified' }).click({ force: true });
  await sleep(150);
  check('Modified sorts newest first', (await rowNames())[0] === 'log-001.txt' && (await f.locator('th[aria-sort="descending"]').count()) === 1);
  await f.locator('th button', { hasText: 'Name' }).click({ force: true });
  await sleep(150);
  check('Name sorts A to Z', (await rowNames())[0] === 'log-001.txt' && (await f.locator('th[aria-sort="ascending"]').textContent()).includes('Name'));
  await f.locator('.bar .search input').fill('05');
  await sleep(150);
  check('the filter narrows the rows', (await rowNames()).length === 11 && /11 items of 60 match/.test(await status()), await status());
  await f.locator('.bar .search input').press('Escape');
  await sleep(150);
  check('Escape clears the filter', (await rowNames()).length === 60);

  // Keyboard and mouse selection.
  await f.locator('tr.item[data-path="/var/log/archive/log-001.txt"]').click({ force: true });
  await press('ArrowDown', 2);
  let s = await st();
  check('arrows move the selection', s.cursor === '/var/log/archive/log-003.txt' && s.sel.length === 1, s.cursor);
  await press('Shift+ArrowDown', 2);
  s = await st();
  check('Shift+arrows extend it', s.sel.length === 3 && s.sel[2] === '/var/log/archive/log-005.txt' && /3 selected/.test(await status()), await status());
  await press('End');
  const visible = await f.evaluate(() => {
    const list = document.querySelector('.files-list').getBoundingClientRect();
    const row = document.querySelector('tr.item[data-path="/var/log/archive/log-060.txt"]').getBoundingClientRect();
    const th = document.querySelector('.grid-head th').getBoundingClientRect();
    const cell = (sel) => document.querySelector(sel).getBoundingClientRect();
    // The header sits above the scrolling rows, and its columns line up with theirs.
    const aligned = Math.abs(cell('.grid-head th.num').right - cell('.files-list tr.item td.num').right) < 1.5;
    return { row: row.bottom <= list.bottom + 1 && row.top >= list.top, header: th.bottom <= list.top + 1 && th.top > 0, aligned };
  });
  check('End scrolls to the last row; the header stays above, columns aligned', visible.row && visible.header && visible.aligned && (await st()).cursor.endsWith('log-060.txt'), JSON.stringify(visible));
  await page.screenshot({ path: `${OUT}/remote-machines-files-scrolled-dark.png` });
  await press('Home');
  await press(`${MOD}+a`);
  check('⌘A selects everything', (await st()).sel.length === 60);
  await press('Escape');
  check('Escape clears the selection', (await st()).sel.length === 0);
  await page.keyboard.type('log-04');
  check('typing jumps to a name', (await st()).cursor === '/var/log/archive/log-040.txt', (await st()).cursor);
  await f.locator('tr.item[data-path="/var/log/archive/log-002.txt"]').click({ force: true });
  await f.locator('tr.item[data-path="/var/log/archive/log-006.txt"]').click({ force: true, modifiers: ['Shift'] });
  await f.locator('tr.item[data-path="/var/log/archive/log-010.txt"]').click({ force: true, modifiers: [MOD] });
  s = await st();
  check('Shift-click selects a range, ⌘-click adds one', s.sel.length === 6 && s.sel.includes('/var/log/archive/log-010.txt'), s.sel.length);
  check('several selected: the status offers Save to Files and Delete', (await count('#main .status button')) === 2, await status());
  await focusList();
  await press('Backspace');
  await until(async () => (await st()).path === '/var/log');
  s = await st();
  check('⌫ goes up and selects the folder it came from', s.path === '/var/log' && s.sel[0] === '/var/log/archive' && s.cursor === '/var/log/archive', JSON.stringify(s));
  await focusList();
  await press('Enter');
  check('Enter opens the folder', !!(await until(async () => (await st()).path === '/var/log/archive')));

  // Context menu, rename, new folder, delete.
  await loadDir('/home/demo');
  await until(async () => (await rowPaths()).includes('/home/demo/notes.txt'));
  await f.locator('tr.item[data-path="/home/demo/notes.txt"]').click({ button: 'right', force: true });
  await until(() => count('.menu'));
  const labels = await menuLabels();
  check('the context menu', ['Open in Editor', 'Save to Files…', 'Download', 'Copy Path', 'Rename…', 'Delete…'].every((l) => labels.includes(l)), labels.join(' | '));
  await sleep(300);   // let the open animation finish
  await page.screenshot({ path: `${OUT}/remote-machines-menu-dark.png` });
  await press('Escape');
  check('Escape closes it', (await count('.menu')) === 0);
  await click('button[aria-label="More for notes.txt"]');
  await until(() => count('.menu'));
  await menuPick('Rename…');
  await until(() => modals());
  const sel = await f.evaluate(() => { const i = document.querySelector('.modal input'); return [i.value, i.selectionStart, i.selectionEnd]; });
  check('Rename selects the name without its extension', sel[0] === 'notes.txt' && sel[1] === 0 && sel[2] === 5, JSON.stringify(sel));
  await page.keyboard.type('todo');
  await press('Enter');
  await until(async () => (await rowPaths()).includes('/home/demo/todo.txt'));
  check('renamed on the machine and selected', !!disk('/home/demo/todo.txt') && !disk('/home/demo/notes.txt') && (await st()).sel[0] === '/home/demo/todo.txt');

  await click('button[aria-label="New folder"]');
  await until(() => modals());
  check('New Folder suggests a name', (await f.locator('.modal input').inputValue()) === 'New folder');
  await f.locator('.modal input').fill('a/b');
  await modalButton('Create');
  check('a name with / is refused in the dialog', /can’t contain/.test(await text('.modal .err')) && (await modals()) === 1, await text('.modal .err'));
  await f.locator('.modal input').fill('projects');
  await press('Enter');
  check('a taken name is refused', /already exists/.test(await text('.modal .err')), await text('.modal .err'));
  await f.locator('.modal input').fill('reports');
  await press('Enter');
  await until(async () => (await rowPaths()).includes('/home/demo/reports'));
  check('the folder is made and selected', disk('/home/demo/reports')?.kind === 'dir' && (await st()).sel[0] === '/home/demo/reports');
  await focusList();
  await press('Delete');
  await until(() => modals());
  check('Delete asks in the app', (await modalTitle()) === 'Delete “reports”?' && dialogs.length === 0, await modalTitle());
  await sleep(300);   // let the open animation finish
  await page.screenshot({ path: `${OUT}/remote-machines-delete-dark.png` });
  await modalButton('Delete');
  await until(async () => !(await rowPaths()).includes('/home/demo/reports'));
  check('deleted, with a toast', !disk('/home/demo/reports') && (await toasts()).some((t) => /Deleted “reports”/.test(t)), (await toasts()).join(' | '));

  // The editor.
  await f.locator('tr.item[data-path="/home/demo/todo.txt"]').dblclick({ force: true });
  await until(() => count('.modal textarea.editor'));
  const area = f.locator('.modal textarea.editor');
  check('a text file opens in the editor, Save off', (await area.inputValue()).startsWith('Shopping list') && await f.locator('.modal button', { hasText: 'Save' }).isDisabled());
  await area.press('End');
  await f.evaluate(() => { const a = document.querySelector('.modal textarea.editor'); a.selectionStart = a.selectionEnd = a.value.length; });
  await page.keyboard.type('- eggs\n');
  check('typing enables Save', await f.locator('.modal button', { hasText: 'Save' }).isEnabled());
  await press(`${MOD}+s`);
  check('⌘S saves to the machine', !!(await until(async () => /Saved/.test(await text('.modal .ok-text')))) && /- eggs/.test(diskText('/home/demo/todo.txt')), diskText('/home/demo/todo.txt'));
  await page.keyboard.type('unsaved');
  await press('Escape');
  await until(async () => (await modals()) === 2);
  check('closing with changes asks first', /Discard your changes/.test(await modalTitle()), await modalTitle());
  await modalButton('Cancel');
  await sleep(150);
  check('Cancel keeps the editor', (await modals()) === 1 && (await area.inputValue()).endsWith('unsaved'));
  await f.locator('.modal button', { hasText: /^Close$/ }).click({ force: true });
  await until(async () => (await modals()) === 2);
  await modalButton('Discard');
  check('Discard closes it', !!(await until(async () => (await modals()) === 0)) && !/unsaved/.test(diskText('/home/demo/todo.txt')));

  // Uploads (with Replace), a download, copies to and from Files.
  await f.locator('#main .pane input[type=file]').setInputFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('hello one\n') });
  await until(async () => (await rowPaths()).includes('/home/demo/hello.txt'));
  check('an upload from this computer lands on the machine', diskText('/home/demo/hello.txt') === 'hello one\n');
  await f.locator('#main .pane input[type=file]').setInputFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('hello two\n') });
  await until(() => modals());
  check('uploading over a file asks to Replace', /Replace “hello\.txt”/.test(await modalTitle()), await modalTitle());
  await modalButton('Replace');
  check('Replace overwrites it', !!(await until(async () => diskText('/home/demo/hello.txt') === 'hello two\n')));
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }).catch(() => null),
    click('button[aria-label="Download hello.txt"]'),
  ]);
  check('Download hands the file to the browser', download?.suggestedFilename() === 'hello.txt', download?.suggestedFilename());
  await click('button[aria-label="Save hello.txt to Files"]');
  const saveMode = await waitForFileDialog(page);
  const saveTitle = await page.evaluate(() => document.querySelector('.wos-file-dialog h2')?.textContent);
  check('Save to Files picks a folder in the system file dialog', saveMode === 'folder' && /Save “hello\.txt” to…/.test(saveTitle), `${saveMode} ${saveTitle}`);
  await page.locator('.wos-file-dialog [data-action="new-folder"]').click();
  await page.locator('.wos-file-dialog .fd-new-name').fill('rm-test');
  await page.locator('.wos-file-dialog .fd-new-name').press('Enter');
  await until(() => page.locator('.wos-file-dialog .fd-row.selected[data-path="/home/user1/rm-test"]').count());
  check('its button says Save here', (await page.locator('.wos-file-dialog [data-action="confirm"]').textContent()) === 'Save here');
  await page.locator('.wos-file-dialog [data-action="confirm"]').click();
  await waitFileDialogClosed(page);
  check('saved into the OS’s Files', (await until(async () => (await vfs.read('/home/user1/rm-test/hello.txt')) === 'hello two\n')) === true);
  check('with a Show action in the toast', !!(await until(() => f.locator('#toasts .toast button', { hasText: 'Show' }).count())));
  await vfs.write('/home/user1/rm-test/from-vfs.txt', 'from the vfs\n');
  await f.locator('#main .bar button', { hasText: 'Upload' }).click({ force: true });
  await until(() => count('.menu'));
  await menuPick('From Files…');
  await waitForFileDialog(page);
  await page.locator('.wos-file-dialog .fd-row[data-path="/home/user1/rm-test"]').dblclick();
  await page.locator('.wos-file-dialog .fd-row[data-path="/home/user1/rm-test/from-vfs.txt"]').click();
  await page.locator('.wos-file-dialog [data-action="confirm"]').click();
  await waitFileDialogClosed(page);
  check('Upload → From Files copies to the machine', !!(await until(async () => diskText('/home/demo/from-vfs.txt') === 'from the vfs\n')));

  // ── Terminal ──────────────────────────────────────────────────────────────
  await goTab('Terminal');
  check('no shell yet: an empty state with Open a Shell', /No terminal yet/.test(await text('.term-host .empty')) && (await count('.term-host .empty button')) === 1);
  await click('.term-host .empty button');
  await until(async () => /demo@web/.test(await termText()));
  check('a new shell has the keyboard', await f.evaluate(() => !!document.activeElement?.closest('.term')));
  await page.keyboard.type('hostname\n');
  check('it echoes and runs commands', !!(await until(async () => /\nweb\n/.test(await termText()))), (await termText()).slice(-80));
  const theme = () => f.evaluate(() => { const R = window.__remoteMachines; return R.stateOf(R.conns[0]).terms.list[0].term.options.theme; });
  check('dark palette, transparent background', (await theme()).foreground === 'rgba(255, 255, 255, 0.92)' && (await theme()).background === 'rgba(0, 0, 0, 0)');
  check('the tab shows a count', (await text('.tabs button[aria-selected="true"] .count')) === '1');
  await page.screenshot({ path: `${OUT}/remote-machines-terminal-dark.png` });
  await click('.term-tabs button[aria-label="New shell"]');
  await until(async () => (await st()).terms.length === 2);
  check('a second shell is numbered', (await st()).terms[1] === 'web.test (2)', (await st()).terms.join());
  await click('.term-tab.on .x');
  check('closing a tab', !!(await until(async () => (await st()).terms.length === 1)));

  // ── Containers ────────────────────────────────────────────────────────────
  await goTab('Containers');
  await until(async () => (await rowNames()).length === 3);
  check('instances listed with state and actions', JSON.stringify(await rowNames()) === JSON.stringify(['build-vm', 'cache', 'db']) && (await f.locator('#main td.act button', { hasText: 'Terminal' }).count()) === 2, JSON.stringify(await rowNames()));
  check('the status counts them', /3 instances · 2 running/.test(await status()), await status());
  await page.screenshot({ path: `${OUT}/remote-machines-containers-dark.png` });
  await click('button[aria-label="Stop db"]');
  await until(() => modals());
  await modalButton('Cancel');
  await sleep(200);
  check('Cancel leaves it running', !web.log.some((l) => l.method === 'exec.run' && /stop 'db'/.test(JSON.stringify(l.params))));
  await click('button[aria-label="Stop cache"]');
  await until(() => modals());
  check('Stop asks first', (await modalTitle()) === 'Stop cache?', await modalTitle());
  await modalButton('Stop');
  const busy = await until(async () => /Stopping…/.test(await text('#main .state.busy')), 3000);
  check('the row shows Stopping… while it works', !!busy);
  await until(async () => /2 running|1 running/.test(await status()) && !(await count('#main .state.busy')));
  check('then Stopped, with a toast', /1 running/.test(await status()) && (await toasts()).some((t) => /cache stopped/.test(t)), await status());
  await f.locator('#main tr.item', { hasText: 'build-vm' }).locator('button', { hasText: 'Start' }).click({ force: true });
  await until(async () => /2 running/.test(await status()) && !(await count('#main .state.busy')));
  check('Start brings it up', /2 running/.test(await status()), await status());

  // ── Monitor ───────────────────────────────────────────────────────────────
  await goTab('Monitor');
  await until(() => count('.mon .tile'));
  check('tiles: CPU, memory, swap, load, disk, network', (await count('.mon .tile')) === 6, String(await count('.mon .tile')));
  const lines = await f.$$eval('.mon .chart svg path[fill="none"]', (ps) => ps.map((p) => getComputedStyle(p).stroke));
  check('charts draw lines from the series colours (dark)', lines.length === 4 && lines[0] === 'rgb(51, 140, 237)' && lines[3] === 'rgb(231, 102, 36)', lines.join(' | '));
  const legend = await text('.mon .legend');
  check('the network legend carries its values', /Received\s*[\d.]+ (B|KB|MB)\/s/.test(legend) && /Sent\s*[\d.]+ (B|KB|MB)\/s/.test(legend), legend);
  check('each core sits in the chart grid', (await count('.mon .charts .cores span')) === 4);
  await f.locator('.seg button', { hasText: '1 hour' }).click({ force: true });
  check('the range control', (await f.locator('.seg button[aria-pressed="true"]').textContent()) === '1 hour');
  await page.screenshot({ path: `${OUT}/remote-machines-monitor-dark.png` });
  await click('button[aria-label="Stop process 2001"]');
  await until(() => modals());
  check('Stop Process asks first', (await modalTitle()) === 'Stop process 2001?', await modalTitle());
  await modalButton('Stop Process');
  check('then sends SIGTERM', !!(await until(async () => web.log.some((l) => l.method === 'proc.kill' && l.params.pid === 2001))));

  // ── Light mode ────────────────────────────────────────────────────────────
  await setMode('light');
  const light = await f.evaluate(() => ({ a: document.documentElement.getAttribute('data-appearance'), color: getComputedStyle(document.body).color, stroke: getComputedStyle(document.querySelector('.mon .chart svg path[fill="none"]')).stroke }));
  check('light mode follows the OS', light.a === 'light' && /0, 0, 0/.test(light.color) && light.stroke === 'rgb(37, 125, 224)', JSON.stringify(light));
  check('the terminal switches palette', (await theme()).foreground === '#1c1c1e');
  await page.screenshot({ path: `${OUT}/remote-machines-monitor-light.png` });
  for (const tab of ['Files', 'Terminal', 'Containers']) {
    await goTab(tab);
    await sleep(300);
    await page.screenshot({ path: `${OUT}/remote-machines-${tab.toLowerCase()}-light.png` });
  }
  await setMode('dark');

  // ── Machine menu: duplicate, remove ───────────────────────────────────────
  await goTab('Files');
  await f.locator('#conns .conn').first().click({ button: 'right', force: true });
  await until(() => count('.menu'));
  check('the machine menu', JSON.stringify(await menuLabels()) === JSON.stringify(['Disconnect', 'Edit…', 'Duplicate…', 'Copy SSH Command', 'Remove…']), (await menuLabels()).join(' | '));
  await menuPick('Duplicate…');
  await until(() => modals());
  check('Duplicate names the copy', (await modalTitle()) === 'Duplicate web.test' && (await f.locator('.modal input[placeholder="Empty: the host name"]').inputValue()) === 'web.test copy');
  await f.locator('.modal label.field', { hasText: 'Folder the file browser shows' }).locator('input').fill('/srv');
  const before = B.logins.length;
  await modalButton('Add and connect');
  check('the copy connects with the same sign-in, no key question', !!(await until(async () => (await st(1))?.status === 'online')) && (await modals()) === 0 && B.logins.slice(before).every((l) => l.password === 'secret' && l.root === '/srv'), JSON.stringify(B.logins.slice(before)));
  await until(async () => (await rowPaths()).includes('/site'));
  check('its files start at its folder', (await rowNames()).includes('site'), JSON.stringify({ rows: await rowNames(), st: await st(1), main: (await text('#main')).slice(0, 160) }));
  await f.locator('#conns .conn', { hasText: 'web.test copy' }).click({ button: 'right', force: true });
  await until(() => count('.menu'));
  await menuPick('Remove…');
  await until(() => modals());
  check('Remove asks in the app', (await modalTitle()) === 'Remove web.test copy?');
  await modalButton('Remove');
  check('removed', !!(await until(async () => (await count('#conns .conn')) === 1)));

  // ── Unreachable and macOS machines ────────────────────────────────────────
  await addMachine('demo@down.test', 'secret');
  await until(async () => /Couldn't connect to down\.test/.test(await text('#main h3')));
  check('an unreachable machine shows what to do', /ECONNREFUSED/.test(await text('#main .empty')) && (await f.locator('#main .empty button', { hasText: 'Try Again' }).count()) === 1 && (await f.locator('#main .empty button', { hasText: 'Edit Machine…' }).count()) === 1, await text('#main .empty'));
  check('its sidebar dot is red', (await f.locator('#conns .conn', { hasText: 'down.test' }).locator('.dot.bad').count()) === 1);
  await page.screenshot({ path: `${OUT}/remote-machines-error-dark.png` });
  await addMachine('demo@mac.test', 'secret');
  await until(() => f.locator('.modal button', { hasText: 'Trust and connect' }).count());
  await modalButton('Trust and connect');
  await until(async () => (await st(2))?.status === 'online');
  await goTab('Monitor');
  check('macOS: monitoring needs Linux', !!(await until(async () => /Monitoring needs Linux/.test(await text('#main .empty h3')))));
  await goTab('Containers');
  check('macOS: no containers', !!(await until(async () => /No containers here/.test(await text('#main .empty h3')))));

  // ── Disconnect, reconnect, a dropped connection ───────────────────────────
  await f.locator('#conns .conn', { hasText: 'web.test' }).first().click({ force: true });
  await until(async () => (await f.evaluate(() => document.title)) === 'web.test — Remote Machines');
  await f.locator('#main .head button', { hasText: 'Disconnect' }).click({ force: true });
  await until(async () => /isn't connected/.test(await text('#main h3')));
  check('Disconnect shows a Connect screen', /isn't connected/.test(await text('#main h3')));
  await f.locator('#main .empty button', { hasText: 'Connect' }).click({ force: true });
  check('Connect brings it back', !!(await until(async () => (await st(0)).status === 'online')));
  B.dropAll();
  check('a dropped connection comes back by itself', !!(await until(async () => (await st(0)).status !== 'online', 5000)) && !!(await until(async () => (await st(0)).status === 'online', 20000)), (await st(0)).status);

  // ── A narrow window: the machine list becomes a drawer ─────────────────────
  await goTab('Files');
  const resize = (w) => page.evaluate((w) => { const el = [...document.querySelectorAll('.window[data-name="ui.remote-machines"]')].pop(); el.style.width = w; }, w);
  await resize('600px');
  check('a narrow window switches layout', !!(await until(() => f.evaluate(() => document.body.classList.contains('narrow')))));
  const sideX = () => f.evaluate(() => document.querySelector('#side').getBoundingClientRect().right);
  await until(async () => (await sideX()) <= 0, 3000);
  check('the machine list hides behind a button; Modified drops out', (await sideX()) <= 0 && await f.locator('#menu-btn').isVisible() && (await count('.grid-head th')) === 3, `side right ${await sideX()}, ${await count('.grid-head th')} columns`);
  await click('#menu-btn');
  check('the button opens the drawer', !!(await until(async () => (await sideX()) > 200, 3000)));
  await sleep(300);   // let the open animation finish
  await page.screenshot({ path: `${OUT}/remote-machines-narrow-dark.png` });
  // A real click on the list, right of the drawer and above the toasts (which sit bottom centre).
  await f.locator('.files-list').click({ force: true, position: { x: 420, y: 60 } });
  check('a click beside it closes it', !!(await until(async () => (await sideX()) <= 0, 3000)));
  await resize('1040px');
  check('wide again', !!(await until(() => f.evaluate(() => !document.body.classList.contains('narrow')))) && (await count('.grid-head th')) === 4);

  check('no native dialogs were needed', dialogs.length === 0, dialogs.join(' | '));
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL  ' + (e.stack || e));
} finally {
  await browser.close();
  await B.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
