// Notepad, the VS Code–style editor (src/apps/notepad/, ui.notepad):
//   - a folder opens as the workspace: Explorer tree (folders first, file-type icons,
//     chevrons), OPEN EDITORS, glass window in dark and light;
//   - preview tabs (single click, italic, replaced by the next single click; a double
//     click or an edit keeps them), dirty dots, ⌘S, the title shows ● while unsaved;
//   - languages from the file name, CRLF files keep CRLF until changed in the status bar;
//   - images show as images, binary files offer Open Anyway;
//   - Quick Open (⌘P), the command palette (⇧⌘P), Go to Line (⌃G);
//   - Find in Files (⇧⌘F) with results that open the file at the match;
//   - New File, Rename (F2) and Delete in the Explorer, open tabs follow a rename;
//   - the file context menu (drawn by the desktop) has Open With; Open in Browser and
//     Run (asks first, naming the file) in the title bar;
//   - closing a dirty tab asks; Don't Save leaves the file alone;
//   - files changed on disk reload when the tab has no edits;
//   - untitled files: Save asks where;
//   - hot exit: unsaved edits survive the window closing and come back with the workspace;
//   - a file opened on its own shows the recent folder it lives in;
//   - file names are text (a hostile name runs nothing);
//   - one window for files: another file opens as a tab of the open window (the one that
//     has it, or whose folder holds it), a folder that's open is brought to the front,
//     and New Window (host.openNewWindow) always opens another;
//   - Files offers "Open in Notepad" for folders.
// Screenshots: testing/screenshots/glass-ui/notepad-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-notepad.mjs
import { chromium } from 'playwright';
import { waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

const WS = '/home/user1/np-ws';
const HOSTILE = '<img src=x onerror="top.__PWN_NP=1">.txt';
const PNG = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 240, 31, 0, 5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
const dialogs = [];
page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(350); };

const vfs = {
  write: (p, data) => page.evaluate(({ p, data }) => {
    const fs = window.platform.host.getFS();
    let cur = '';
    for (const part of p.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
    fs.writeFileSync(p, Array.isArray(data) ? window.Buffer.from(data) : data);
  }, { p, data }),
  read: (p) => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; }, p),
  exists: (p) => page.evaluate((p) => window.platform.host.getFS().existsSync(p), p),
  list: (p) => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? fs.readdirSync(p) : []; }, p),
};

const npFrame = async () => {
  for (const fr of [...page.frames()].reverse()) { if (await fr.evaluate(() => !!document.querySelector('.np') && !!window.__notepad).catch(() => false)) return fr; }
  return null;
};
const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.notepad').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(500);
};
const open = async (...args) => {
  await page.evaluate((a) => window.platform.host.openWindow('ui.notepad', ...a), args);
  await sleep(300);
  return until(npFrame, 30000);
};
let f;
const snap = () => f.evaluate(() => window.__notepad.snapshot());
const text = () => f.evaluate(() => window.__notepad.view().state.doc.toString());
const row = (name) => f.locator(`.np-tree .np-row[data-path$="/${name}"]`).first();
const tab = (name) => f.locator('.np-tab', { has: f.locator('.np-tab-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) }).first();
const clickEl = async (loc) => { await loc.evaluate((el) => el.click()); await sleep(150); };
const dbl = async (loc) => { await loc.evaluate((el) => el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))); await sleep(150); };
const status = (name) => f.locator(`[data-status="${name}"]`).textContent().catch(() => '');
const title = () => page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.notepad').pop()?.title);
// Types at the start of the document (a click on .cm-content lands below the last line).
const typeInEditor = async (s) => {
  await f.evaluate(() => { const v = window.__notepad.view(); v.dispatch({ selection: { anchor: 0 } }); v.focus(); });
  await page.keyboard.type(s);
  await sleep(150);
};
const key = async (combo) => { await page.keyboard.press(combo); await sleep(250); };
const menu = () => page.evaluate(() => {
  const m = document.querySelector('.contextmenu');
  if (!m || m.style.display !== 'block') return null;
  return [...m.querySelectorAll('.ctx-panel:not(.ctx-flyout) button')].map((b) => b.textContent.trim());
});
const rightClick = async (loc) => {
  await loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 10, clientY: r.top + 6 }));
  });
  return until(menu, 5000);
};
const closeMenu = async () => { await page.keyboard.press('Escape'); await page.evaluate(() => { const m = document.querySelector('.contextmenu'); if (m) m.style.display = 'none'; }); };
const shot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await sleep(350);
  await page.screenshot({ path: `${OUT}/notepad-${name}.png` });
};
const lum = (rgb) => {
  const [r, g, b] = (rgb.match(/[\d.]+/g) || [0, 0, 0]).map(Number);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
};

try {
  await page.goto(BASE);
  await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
  await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
  await setMode('dark');

  await vfs.write(`${WS}/src/app.js`, "import { util } from './util'\n\nconst needle = 1\nconsole.log('hello', needle)\n");
  await vfs.write(`${WS}/src/util.ts`, 'export const util = (n: number): number => n * 2\n');
  await vfs.write(`${WS}/src/deep/x.py`, 'def needle():\n    return 42\n');
  await vfs.write(`${WS}/README.md`, '# Workspace\n\nSome *notes* with a needle.\n');
  await vfs.write(`${WS}/data.json`, '{ "a": 1 }\n');
  await vfs.write(`${WS}/index.html`, '<!doctype html><h1>Hi</h1>\n');
  await vfs.write(`${WS}/crlf.txt`, 'one\r\ntwo\r\nthree\r\n');
  await vfs.write(`${WS}/logo.png`, PNG);
  await vfs.write(`${WS}/blob.dat`, [1, 2, 0, 0, 3, 4]);
  await vfs.write(`${WS}/${HOSTILE}`, 'hostile\n');
  await vfs.write('/home/user1/.local/share/notepad/state.json', '{}');

  // ── A folder opens as the workspace ─────────────────────────────────────────
  f = await open(WS);
  if (!f) throw new Error('the Notepad window did not open');
  const shell = await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.notepad"]')].pop(); return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth, height: w?.offsetHeight }; });
  check('a roomy glass window', shell.glass && shell.width >= 1000 && shell.height >= 650, JSON.stringify(shell));
  let s = await snap();
  check('the folder is the workspace', s.ws === WS, s.ws);
  const rootRows = await f.evaluate(() => [...document.querySelectorAll('.np-tree[role="tree"] > .np-row')].map((r) => r.querySelector('.np-row-name').textContent));
  check('the tree lists folders first, then files in name order', rootRows[0] === 'src' && rootRows.indexOf('README.md') > 0 && rootRows.indexOf('blob.dat') < rootRows.indexOf('crlf.txt'), rootRows.join(', '));
  check('the hostile file name is shown as text', rootRows.includes(HOSTILE) && !(await page.evaluate(() => window.__PWN_NP)));
  const icons = await f.evaluate(() => Object.fromEntries([...document.querySelectorAll('.np-tree[role="tree"] > .np-row')].map((r) => [r.querySelector('.np-row-name').textContent, r.querySelector('.np-ficon')?.textContent.trim()])));
  check('file-type icons (folder, JSON, HTML, read-me, image, text)', icons.src === 'folder' && icons['data.json'] === '{ }' && icons['index.html'] === '<>' && icons['README.md'] === 'info' && icons['logo.png'] === 'image' && icons['crlf.txt'] === 'description', JSON.stringify(icons));
  const sectionNames = await f.evaluate(() => [...document.querySelectorAll('.np-section-name')].map((e) => e.textContent));
  check('OPEN EDITORS and the folder section', sectionNames[0].startsWith('Open Editors') && sectionNames[1] === 'np-ws', sectionNames.join(' | '));
  const theTitle = await title();
  check('the window is titled with the folder', theTitle === 'np-ws', theTitle);
  await shot('workspace-dark');

  // ── Preview tabs ─────────────────────────────────────────────────────────────
  await clickEl(row('src'));
  await until(() => row('app.js').count());
  await clickEl(row('app.js'));
  await until(async () => (await snap()).active === `${WS}/src/app.js`);
  s = await snap();
  check('a single click opens a preview tab', s.tabs.length === 1 && s.tabs[0].preview && (await tab('app.js').evaluate((e) => e.classList.contains('preview'))), JSON.stringify(s.tabs));
  check('the JS badge marks app.js', (await f.evaluate(() => document.querySelector('.np-tab .np-ficon')?.textContent)) === 'JS');
  await clickEl(row('util.ts'));
  s = await snap();
  check('the next single click replaces the preview tab', s.tabs.length === 1 && s.tabs[0].id === `${WS}/src/util.ts`, JSON.stringify(s.tabs.map((t) => t.id)));
  check('the language comes from the file name (TypeScript)', (await status('language')) === 'TypeScript', await status('language'));
  await dbl(row('util.ts'));
  s = await snap();
  check('a double click keeps it open', s.tabs.length === 1 && !s.tabs[0].preview);
  await clickEl(row('README.md'));
  s = await snap();
  check('another file opens beside it', s.tabs.length === 2 && s.tabs[1].preview && (await status('language')) === 'Markdown', JSON.stringify(s.tabs.map((t) => [t.id, t.preview])));
  const crumbs = await f.evaluate(() => [...document.querySelectorAll('.np-crumb')].map((c) => [...c.childNodes].filter((n) => !n.classList?.contains('np-ficon')).map((n) => n.textContent).join('')));
  check('breadcrumbs show the path in the workspace', crumbs.join('/') === 'np-ws/README.md', crumbs.join('/'));

  // ── Editing, dirty state, save ───────────────────────────────────────────────
  await clickEl(tab('util.ts'));
  await typeInEditor('// edited\n');
  s = await snap();
  check('an edit marks the tab dirty', s.dirty.includes(`${WS}/src/util.ts`) && (await tab('util.ts').locator('.np-tab-close.dirty').count()) === 1);
  check('the title shows ● while unsaved', (await title()) === 'util.ts ● — np-ws', await title());
  const badge = await f.locator('.np-act[data-view="explorer"] .np-act-badge').textContent().catch(() => '');
  check('the Explorer icon counts unsaved files', badge === '1', badge);
  await key(`${MOD}+s`);
  check('⌘S saves the file', (await vfs.read(`${WS}/src/util.ts`))?.startsWith('// edited\nexport const util'), JSON.stringify(await vfs.read(`${WS}/src/util.ts`)));
  s = await snap();
  check('saving clears the dirty dot', !s.dirty.length && (await title()) === 'util.ts — np-ws', `${s.dirty} ${await title()}`);
  await shot('editor-dark');

  // ── Line endings ─────────────────────────────────────────────────────────────
  await dbl(row('crlf.txt'));
  check('a CRLF file says CRLF', (await status('eol')) === 'CRLF', await status('eol'));
  await typeInEditor('zero');
  await key(`${MOD}+s`);
  check('saving keeps CRLF', (await vfs.read(`${WS}/crlf.txt`)) === 'zeroone\r\ntwo\r\nthree\r\n', JSON.stringify(await vfs.read(`${WS}/crlf.txt`)));
  await clickEl(f.locator('[data-status="eol"]'));
  await until(() => f.locator('.np-palette').count());
  await clickEl(f.locator('.np-pal-row[data-id="lf"]'));
  s = await snap();
  check('switching to LF marks the file dirty', s.dirty.includes(`${WS}/crlf.txt`) && (await status('eol')) === 'LF');
  await key(`${MOD}+s`);
  check('and saves it with LF', (await vfs.read(`${WS}/crlf.txt`)) === 'zeroone\ntwo\nthree\n', JSON.stringify(await vfs.read(`${WS}/crlf.txt`)));

  // ── Images and binary files ──────────────────────────────────────────────────
  await clickEl(row('logo.png'));
  const img = await until(() => f.evaluate(() => document.querySelector('.np-image img')?.getAttribute('src')));
  check('an image opens as an image', !!img && img.startsWith('blob:'), img);
  await clickEl(row('blob.dat'));
  const binMsg = await until(() => f.evaluate(() => document.querySelector('.np-pane-msg h3')?.textContent));
  check('a binary file offers Open Anyway', !!binMsg && binMsg.includes('binary') && (await f.locator('[data-action="open-anyway"]').count()) === 1, binMsg);
  await clickEl(f.locator('[data-action="open-anyway"]'));
  check('Open Anyway shows it as text', (await snap()).tabs.find((t) => t.id === `${WS}/blob.dat`)?.kind === 'text');

  // ── Quick Open, commands, Go to Line ─────────────────────────────────────────
  await f.locator('.cm-content').click({ force: true });
  await key(`${MOD}+p`);
  check('⌘P opens Quick Open', (await f.locator('.np-palette').count()) === 1);
  await page.keyboard.type('xpy');
  await sleep(250);
  const firstHit = await f.evaluate(() => document.querySelector('.np-pal-row')?.getAttribute('data-id'));
  check('fuzzy file search finds deep/x.py', firstHit === `${WS}/src/deep/x.py`, firstHit);
  await key('Enter');
  s = await snap();
  check('Enter opens it (kept open), Python mode', s.active === `${WS}/src/deep/x.py` && !s.tabs.find((t) => t.id === s.active).preview && (await status('language')) === 'Python', JSON.stringify([s.active, await status('language')]));
  await key(`${MOD}+Shift+p`);
  await page.keyboard.type('word wrap');
  await sleep(200);
  const cmd = await f.evaluate(() => document.querySelector('.np-pal-row .np-pal-label')?.textContent);
  check('⇧⌘P lists commands', cmd === 'View: Toggle Word Wrap', cmd);
  await key('Enter');
  check('the command runs (word wrap on)', await f.evaluate(() => document.querySelector('.cm-content').classList.contains('cm-lineWrapping')));
  await key('Alt+z');
  check('⌥Z turns it off again', !(await f.evaluate(() => document.querySelector('.cm-content').classList.contains('cm-lineWrapping'))));
  await key('Control+g');
  await page.keyboard.type('2');
  await key('Enter');
  check('⌃G goes to a line', (await status('cursor')).startsWith('Ln 2, Col 1'), await status('cursor'));

  // ── Find in Files ────────────────────────────────────────────────────────────
  await key(`${MOD}+Shift+f`);
  check('⇧⌘F shows Search', (await f.locator('[data-testid="np-search-input"]').isVisible()));
  await f.locator('[data-testid="np-search-input"]').fill('needle');
  const meta = await until(() => f.evaluate(() => { const t = document.querySelector('.np-search-meta')?.textContent || ''; return /result/.test(t) ? t : null; }));
  check('results across files', meta === '4 results in 3 files', meta);
  const files = await f.evaluate(() => [...document.querySelectorAll('.np-result-file')].map((e) => e.getAttribute('data-result').split('/').pop()));
  check('grouped by file', ['app.js', 'x.py', 'README.md'].every((n) => files.includes(n)), files.join());
  await clickEl(f.locator('.np-result-file[data-result$="README.md"] + .np-result-line'));
  s = await snap();
  const sel = await f.evaluate(() => { const v = window.__notepad.view(); const r = v.state.selection.main; return v.state.sliceDoc(r.from, r.to); });
  check('a result opens the file at the match', s.active === `${WS}/README.md` && sel === 'needle' && (await status('cursor')).startsWith('Ln 3'), `${s.active} “${sel}” ${await status('cursor')}`);
  await f.locator('.np-toggle[title="Match Case"]').evaluate((e) => e.click());
  await f.locator('[data-testid="np-search-input"]').fill('Needle');
  const none = await until(() => f.evaluate(() => { const t = document.querySelector('.np-search-meta')?.textContent || ''; return /No results/.test(t) ? t : null; }));
  check('Match Case finds nothing for “Needle”', !!none, none);
  await shot('search-dark');
  await clickEl(f.locator('.np-act[data-view="explorer"]'));

  // ── New File, Rename, Delete ─────────────────────────────────────────────────
  await clickEl(row('src'));
  await clickEl(f.locator('[data-action="new-file"]'));
  const input = f.locator('input.np-inline');
  check('New File shows a name field in the tree', (await input.count()) === 1);
  await input.fill('notes.md');
  await input.press('Enter');
  await sleep(300);
  s = await snap();
  check('the file is created in the selected folder and opened', (await vfs.exists(`${WS}/src/notes.md`)) && s.active === `${WS}/src/notes.md`, s.active);
  await typeInEditor('draft');
  await key(`${MOD}+s`);
  await clickEl(row('notes.md'));
  await f.locator('.np-tree[role="tree"]').press('F2');
  await sleep(200);
  await f.locator('input.np-inline').fill('renamed.md');
  await f.locator('input.np-inline').press('Enter');
  await sleep(300);
  s = await snap();
  check('F2 renames, and the open tab follows', (await vfs.exists(`${WS}/src/renamed.md`)) && !(await vfs.exists(`${WS}/src/notes.md`)) && s.tabs.some((t) => t.id === `${WS}/src/renamed.md`) && !s.tabs.some((t) => t.id.endsWith('notes.md')), JSON.stringify(s.tabs.map((t) => t.id)));
  await f.locator('.np-tree[role="tree"]').press('Delete');
  await until(() => f.locator('.np-dialog').count());
  const askDel = await f.locator('.np-dialog h2').textContent();
  await clickEl(f.locator('.np-dialog [data-button="delete"]'));
  await sleep(300);
  s = await snap();
  check('Delete asks, then removes the file and closes its tab', askDel.includes('renamed.md') && !(await vfs.exists(`${WS}/src/renamed.md`)) && !s.tabs.some((t) => t.id.endsWith('renamed.md')), askDel);

  // ── Context menu, Open With, title actions ───────────────────────────────────
  let items = await rightClick(row('index.html'));
  check('the file menu is drawn by the desktop', !!items && items.includes('Open') && items.includes('Open With') && items.includes('Copy Path') && items.includes('Rename…'), JSON.stringify(items));
  const openWith = page.locator('.contextmenu button', { hasText: /^Open With$/ }).first();
  const flyout = () => page.evaluate(() => { const fl = document.querySelector('.contextmenu .ctx-flyout'); return fl ? [...fl.querySelectorAll('button')].map((b) => b.textContent.trim()) : null; });
  await openWith.hover({ force: true });
  // The hover is aimed by coordinates, and the menu can still be moving into place: a click opens it too.
  let withApps = await until(flyout, 1500);
  if (!withApps) { await openWith.evaluate((el) => el.click()); withApps = await until(flyout, 4000); }
  check('Open With lists other apps for the file', !!withApps && withApps.some((t) => t.includes('(default)')) && withApps.includes('Browser') && !withApps.some((t) => /Notepad/.test(t)), JSON.stringify(withApps));
  await shot('menu-dark');
  await closeMenu();
  await dbl(row('index.html'));
  await clickEl(f.locator('[data-action="open-in-browser"]'));
  check('Open in Browser opens the Browser', !!(await until(() => page.evaluate(() => document.querySelectorAll('.window[data-name="ui.iframe"]').length > 0))));
  await page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.iframe').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await clickEl(f.locator(`.np-open-editor[data-id="${WS}/src/app.js"]`).or(row('app.js')).first());
  if ((await snap()).active !== `${WS}/src/app.js`) await dbl(row('app.js'));
  dialogs.length = 0;
  await clickEl(f.locator('[title="Run"]'));
  check('Run asks first, naming the file', dialogs.length === 1 && dialogs[0].includes(`${WS}/src/app.js`), JSON.stringify(dialogs));

  // ── Closing a dirty tab ──────────────────────────────────────────────────────
  await typeInEditor('// unsaved\n');
  await clickEl(tab('app.js').locator('.np-tab-close'));
  await until(() => f.locator('.np-dialog').count());
  const buttons = await f.evaluate(() => [...document.querySelectorAll('.np-dialog button')].map((b) => b.textContent));
  check('closing a dirty tab asks Save / Don’t Save / Cancel', buttons.join('|') === "Save|Don't Save|Cancel", buttons.join('|'));
  await clickEl(f.locator('.np-dialog [data-button="cancel"]'));
  check('Cancel keeps it open', (await snap()).tabs.some((t) => t.id === `${WS}/src/app.js`));
  await clickEl(tab('app.js').locator('.np-tab-close'));
  await until(() => f.locator('.np-dialog').count());
  await clickEl(f.locator('.np-dialog [data-button="discard"]'));
  s = await snap();
  check("Don't Save closes it and leaves the file alone", !s.tabs.some((t) => t.id === `${WS}/src/app.js`) && !(await vfs.read(`${WS}/src/app.js`)).includes('unsaved'));

  // ── Changes on disk ──────────────────────────────────────────────────────────
  await clickEl(tab('util.ts'));
  await vfs.write(`${WS}/src/util.ts`, 'export const changed = true\n');
  const reloaded = await until(async () => (await text()) === 'export const changed = true\n', 6000);
  check('a clean tab reloads when the file changes on disk', !!reloaded, JSON.stringify(await text()));
  await vfs.write(`${WS}/fresh.txt`, 'new\n');
  check('the tree picks up new files', !!(await until(() => row('fresh.txt').count(), 6000)));

  // ── Untitled ─────────────────────────────────────────────────────────────────
  await f.locator('.cm-content').click({ force: true });
  await key('Alt+n');
  s = await snap();
  const untitled = s.tabs.find((t) => t.id === s.active);
  check('⌥N opens an untitled file', !!untitled && !untitled.path && (await f.locator('.np-tab.active .np-tab-name').textContent()) === 'Untitled-1');
  await typeInEditor('scratch');
  await key(`${MOD}+s`);
  // Save asks through the system file dialog (src/core/layout/file-dialog.tsx), on the desktop.
  const dlgMode = await waitForFileDialog(page);
  const startDir = await page.evaluate(() => document.querySelector('.wos-file-dialog .fd-list')?.getAttribute('aria-label') || '');
  const suggested = await page.locator('.wos-file-dialog .fd-name').inputValue().catch(() => '');
  await page.locator('.wos-file-dialog .fd-name').fill('scratch.txt');
  await page.locator('.wos-file-dialog [data-action="confirm"]').click();
  await waitFileDialogClosed(page);
  await sleep(300);
  s = await snap();
  check('Save asks where (the system dialog, starting in the workspace) and writes the file', dlgMode === 'save' && startDir === 'Contents of ~/np-ws' && suggested === 'Untitled-1.txt' && (await vfs.read(`${WS}/scratch.txt`)) === 'scratch' && s.active === `${WS}/scratch.txt`, `${dlgMode} ${startDir} ${suggested} ${s.active}`);
  // Save As onto an existing file: the dialog asks before replacing it.
  await typeInEditor(' more');
  await key(`Shift+${MOD}+s`);
  await waitForFileDialog(page);
  await page.locator('.wos-file-dialog .fd-name').fill('fresh.txt');
  await page.locator('.wos-file-dialog [data-action="confirm"]').click();
  const sheet = await until(() => page.locator('.wos-file-dialog [data-action="replace"]').count(), 3000);
  await page.locator('.wos-file-dialog [data-action="replace"]').click();
  await waitFileDialogClosed(page);
  await sleep(300);
  s = await snap();
  const replaced = await vfs.read(`${WS}/fresh.txt`);
  check('Save As onto an existing file asks once, then replaces it', !!sheet && replaced === ' morescratch' && s.active === `${WS}/fresh.txt` && (await f.locator('.np-dialog').count()) === 0, JSON.stringify({ sheet, replaced, active: s.active, dialogs: await f.locator('.np-dialog').count() }));

  // ── Light mode ───────────────────────────────────────────────────────────────
  await setMode('light');
  const look = await f.evaluate(() => ({ attr: document.documentElement.getAttribute('data-appearance'), ink: getComputedStyle(document.querySelector('.cm-line')).color, side: getComputedStyle(document.querySelector('.np-row-name')).color }));
  check('light mode: dark ink', look.attr === 'light' && lum(look.ink) < 0.35 && lum(look.side) < 0.35, JSON.stringify(look));
  await dbl(row('README.md'));
  await shot('workspace-light');
  await setMode('dark');

  // ── Hot exit ─────────────────────────────────────────────────────────────────
  await dbl(row('data.json'));
  await typeInEditor('// keep me\n');
  await closeAll();
  const backups = await vfs.list('/home/user1/.local/share/notepad/backups');
  check('closing the window backs up unsaved edits', backups.length >= 1, backups.join());
  f = await open();
  s = await until(async () => { const x = await snap(); return x.tabs.length ? x : null; });
  check('Notepad with no file restores the last workspace and its tabs', s && s.ws === WS && s.tabs.some((t) => t.id === `${WS}/data.json`), JSON.stringify(s && { ws: s.ws, tabs: s.tabs.map((t) => t.id) }));
  check('the unsaved edit comes back, still unsaved', s && s.dirty.includes(`${WS}/data.json`) && (await f.evaluate((p) => window.__notepad.snapshot().active === p ? window.__notepad.view().state.doc.toString() : null, `${WS}/data.json`)).startsWith('// keep me'));
  check('the file on disk is untouched', (await vfs.read(`${WS}/data.json`)) === '{ "a": 1 }\n');
  await clickEl(f.locator(`.np-tab[data-id="${WS}/data.json"] .np-tab-close`));
  await until(() => f.locator('.np-dialog').count());
  await clickEl(f.locator('.np-dialog [data-button="discard"]'));
  await closeAll();

  // ── A file on its own ────────────────────────────────────────────────────────
  f = await open(`${WS}/src/deep/x.py`);
  s = await until(async () => { const x = await snap(); return x.tabs.length ? x : null; });
  check('a file opens alone, in the recent folder it lives in', s && s.tabs.length === 1 && s.active === `${WS}/src/deep/x.py` && s.ws === WS, JSON.stringify(s && { ws: s.ws, tabs: s.tabs.map((t) => t.id) }));
  check('its folders are expanded in the tree', !!(await until(() => row('x.py').count())));
  await closeAll();
  f = await open('/tmp/np-new/brand-new.txt');
  s = await snap();
  check('a missing path opens an empty editor (no folder)', s.tabs.length === 1 && s.ws === null && (await text()) === '');
  await typeInEditor('made');
  await key(`${MOD}+s`);
  check('and Save creates it', (await vfs.read('/tmp/np-new/brand-new.txt')) === 'made');
  await closeAll();

  // ── One window for files (meta.reuseWindow) ─────────────────────────────────
  const npWindows = () => page.evaluate(() => [...document.querySelectorAll('.window[data-name="ui.notepad"]')].map((w) => {
    const s = w.querySelector('iframe')?.contentWindow?.__notepad?.snapshot();
    return { pid: Number(w.dataset.pid), top: w.classList.contains('top'), ws: s?.ws ?? null, active: s?.active ?? null, tabs: (s?.tabs || []).map((t) => t.id) };
  }));
  await open(`${WS}/src/deep/x.py`);
  let wins = await until(async () => { const w = await npWindows(); return w.length === 1 && w[0].tabs.length ? w : null; });
  const first = wins?.[0]?.pid;
  await page.evaluate((p) => window.platform.host.openWindow('ui.notepad', p), `${WS}/README.md`);
  wins = await until(async () => { const w = await npWindows(); return w.length === 1 && w[0].active === `${WS}/README.md` ? w : null; });
  check('opening another file uses the open window, as a new tab', !!wins && wins[0].tabs.includes(`${WS}/src/deep/x.py`), JSON.stringify(await npWindows()));
  await page.evaluate(() => window.platform.host.openNewWindow('ui.notepad', '/tmp/np-new/brand-new.txt'));
  wins = await until(async () => { const w = await npWindows(); return w.length === 2 && w.every((x) => x.tabs.length) ? w : null; });
  check('openNewWindow (Notepad\'s New Window) always opens another', !!wins, JSON.stringify(await npWindows()));
  await page.evaluate((p) => window.platform.host.openWindow('ui.notepad', p), `${WS}/README.md`);
  wins = await until(async () => { const w = await npWindows(); return w.length === 2 && w.find((x) => x.pid === first)?.top ? w : null; });
  check('a file that is open already brings its window to the front', !!wins, JSON.stringify(await npWindows()));
  await page.evaluate((p) => window.platform.host.openWindow('ui.notepad', p), WS);
  await sleep(800);
  wins = await npWindows();
  check('a folder that is open already brings its window to the front', wins.length === 2 && !!wins.find((x) => x.pid === first)?.top, JSON.stringify(wins));
  await page.evaluate(() => window.platform.host.openWindow('ui.notepad', '/tmp/np-new'));
  wins = await until(async () => { const w = await npWindows(); return w.length === 3 && w.some((x) => x.ws === '/tmp/np-new') ? w : null; });
  check('another folder opens a new window when no window is empty', !!wins && wins.some((x) => x.ws === '/tmp/np-new'), JSON.stringify(await npWindows()));
  await closeAll();

  // ── Files: Open in Notepad for folders ───────────────────────────────────────
  await page.evaluate(() => window.platform.host.openWindow('explorer', '/home/user1'));
  const fe = await until(async () => { for (const fr of page.frames()) { if (await fr.locator('.file-item:has-text("np-ws")').count().catch(() => 0)) return fr; } return null; });
  if (fe) {
    const feItems = await (async () => {
      await fe.locator('.file-item:has-text("np-ws")').first().evaluate((el) => {
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 10, clientY: r.top + 6 }));
      });
      return until(menu, 5000);
    })();
    check('Files offers Open in Notepad for a folder', !!feItems && feItems.includes('Open in Notepad'), JSON.stringify(feItems));
    await page.locator('.contextmenu button', { hasText: /^Open in Notepad$/ }).first().click({ force: true });
    f = await until(npFrame, 20000);
    check('…which opens the folder as the workspace', !!f && (await snap()).ws === WS);
  } else check('Files opens', false);

  check('no page errors', errors.length === 0, errors.join(' | '));
  check('nothing ran from a file name', !(await page.evaluate(() => window.__PWN_NP)));
} catch (e) {
  failed++;
  console.log('FAIL  (exception) ' + (e?.stack || e));
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
