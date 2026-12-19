// The system file dialog (src/core/layout/file-dialog.tsx, `platform.host.showFileDialog`):
//   - open: the extension filter (case-insensitive; other files dimmed and unselectable),
//     folders first, hidden files off until toggled (and remembered), double-click picks;
//   - the filter field filters the folder, and a typed path + Enter goes there or picks the file;
//   - keys: arrows, Enter into a folder, ⌘↑, ⌘[, Esc; Back / Forward buttons;
//   - folder mode: files dimmed, the selected folder or else the current one;
//   - save: the extension is added, bad names are refused, an existing file asks
//     (Cancel keeps the dialog, Replace returns it), a folder name is an error, New Folder;
//   - multiple: ⌘-click and Shift-click; a second dialog cancels the first; the backdrop cancels;
//   - placed over the asking window; the last folder is where the next dialog starts;
//   - a file appearing in the folder shows up; names are text, never markup;
//   - glass in both light and dark.
// Screenshots: testing/screenshots/glass-ui/file-dialog-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-file-dialog.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { fileDialogRows, waitForFileDialog, waitFileDialogClosed, chooseInFileDialog, fileDialogOpen } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 10000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };
const DIR = '/home/user1/fd-test';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1300, height: 850 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);

await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await page.evaluate((dir) => {
    const fs = window.fs;
    const mk = (p) => { if (!fs.existsSync(p)) fs.mkdirSync(p); };
    mk(dir); mk(`${dir}/sub`); mk(`${dir}/Zeta folder`);
    const files = { 'a.md': '# A', 'b.MD': '# B', 'c.txt': 'c', 'notes.markdown': 'n', 'file10.md': '10', 'file9.md': '9', '.hidden.md': 'h', 'sub/deep.md': 'd', '<img src=x onerror="top.__fd_pwned=1">.md': 'x' };
    for (const [n, v] of Object.entries(files)) fs.writeFileSync(`${dir}/${n}`, v);
    try { fs.unlinkSync('/home/user1/.local/share/file-dialog/state.json'); } catch (_) { /* first run */ }
}, DIR);

// Opens a dialog from the page; the answer lands in window.__fd.
const ask = (opts, anchorSel = null) => page.evaluate(({ opts, anchorSel }) => {
    window.__fd = { pending: true };
    if (anchorSel) { const f = document.querySelector(anchorSel); opts.anchor = f && f.contentWindow; }
    window.platform.host.showFileDialog(opts).then((value) => { window.__fd = { pending: false, value }; }, (e) => { window.__fd = { pending: false, error: String(e) }; });
}, { opts, anchorSel });
const answer = () => until(() => page.evaluate(() => (window.__fd && !window.__fd.pending ? window.__fd : null)), 5000);
const row = (name) => page.locator(`.wos-file-dialog .fd-row[data-path="${DIR}/${name}"]`);
const btn = (action) => page.locator(`.wos-file-dialog [data-action="${action}"]`);
const currentDir = () => page.evaluate(() => document.querySelector('.wos-file-dialog .fd-list')?.getAttribute('aria-label') || '');

// ── open ─────────────────────────────────────────────────────────────────────
await ask({ title: 'Open a Markdown File', extensions: ['.md', 'markdown'], typeLabel: 'Markdown files', start: DIR });
check('the dialog opens in open mode', (await waitForFileDialog(page)) === 'open');
let rows = await fileDialogRows(page);
const names = rows.map((r) => r.name);
check('folders come first, then files in natural order', names.join('|') === 'sub|Zeta folder|<img src=x onerror="top.__fd_pwned=1">.md|a.md|b.MD|c.txt|file9.md|file10.md|notes.markdown', names.join('|'));
check('hidden files are left out', !names.includes('.hidden.md'));
check('files of other types are dimmed', rows.find((r) => r.name === 'c.txt')?.dim === true && rows.find((r) => r.name === 'b.MD')?.dim === false && rows.find((r) => r.name === 'notes.markdown')?.dim === false);
check('the title and the file types show', (await page.locator('.wos-file-dialog h2').textContent()) === 'Open a Markdown File' && (await page.locator('.wos-file-dialog .fd-types').textContent()) === 'Markdown files (.md, .markdown)');
check('a file name is text, never markup', (await page.locator('.wos-file-dialog img').count()) === 0 && !(await page.evaluate(() => window.__fd_pwned)));
check('Open is disabled until something is selected', await btn('confirm').isDisabled());
await row('c.txt').click({ force: true });
check('a dimmed file can\'t be selected', !(await fileDialogRows(page)).some((r) => r.selected) && await btn('confirm').isDisabled());
await row('a.md').click();
check('a click selects a file', (await fileDialogRows(page)).find((r) => r.selected)?.name === 'a.md' && !(await btn('confirm').isDisabled()));
await page.waitForTimeout(250);
await page.screenshot({ path: `${OUT}/file-dialog-open-dark.png` });
await row('b.MD').dblclick();
let res = await answer();
check('a double-click picks the file', res?.value === `${DIR}/b.MD`, JSON.stringify(res));
check('the dialog closes', await waitFileDialogClosed(page));

// ── filter, typed paths, keys, history ──────────────────────────────────────
await ask({ extensions: ['.md'], start: DIR });
await waitForFileDialog(page);
await page.locator('.wos-file-dialog .fd-filter').fill('FILE');
rows = await fileDialogRows(page);
check('the filter narrows the folder (any case)', rows.map((r) => r.name).join('|') === 'file9.md|file10.md', rows.map((r) => r.name).join('|'));
await page.locator('.wos-file-dialog .fd-filter').fill('~/fd-test/sub');
await page.locator('.wos-file-dialog .fd-filter').press('Enter');
await until(async () => (await fileDialogRows(page)).some((r) => r.name === 'deep.md'), 3000);
check('a typed folder path + Enter goes there', (await currentDir()).endsWith('~/fd-test/sub'), await currentDir());
check('Back is enabled after moving', !(await btn('back').isDisabled()));
await page.keyboard.press('ControlOrMeta+ArrowUp');
await until(async () => (await currentDir()).endsWith('~/fd-test'), 2000);
check('⌘↑ goes to the enclosing folder', (await currentDir()).endsWith('~/fd-test'), await currentDir());
await btn('back').click();
await until(async () => (await currentDir()).endsWith('/sub'), 2000);
check('Back returns to the previous folder', (await currentDir()).endsWith('~/fd-test/sub'));
await btn('forward').click();
await until(async () => (await currentDir()).endsWith('~/fd-test'), 2000);
check('Forward goes ahead again', (await currentDir()).endsWith('~/fd-test'));
await page.keyboard.press('ArrowDown');
check('↓ selects the first item', (await fileDialogRows(page)).find((r) => r.selected)?.name === 'sub');
await page.keyboard.press('Enter');
await until(async () => (await currentDir()).endsWith('/sub'), 2000);
check('Enter on a folder opens it', (await currentDir()).endsWith('~/fd-test/sub'));
await page.locator('.wos-file-dialog .fd-filter').fill(`${DIR}/notes.markdown`);
await page.locator('.wos-file-dialog .fd-filter').press('Enter');
await sleep(200);
check('a typed path of the wrong type isn\'t picked', await fileDialogOpen(page) && (await page.locator('.wos-file-dialog .fd-error').textContent().catch(() => '')).includes('“notes.markdown” isn\'t a type'));
await page.locator('.wos-file-dialog .fd-filter').fill(`${DIR}/sub/deep.md`);
await page.locator('.wos-file-dialog .fd-filter').press('Enter');
res = await answer();
check('a typed file path + Enter picks it', res?.value === `${DIR}/sub/deep.md`, JSON.stringify(res));

await ask({ extensions: ['.md'] });
await waitForFileDialog(page);
check('the next dialog starts in the last folder', (await currentDir()).endsWith('~/fd-test/sub'), await currentDir());
check('the last folder is listed under Recent', (await page.locator('.wos-file-dialog .fd-side-item[title="~/fd-test/sub"]').count()) === 1);
await page.keyboard.press('Escape');
res = await answer();
check('Esc cancels with null', res && res.value === null, JSON.stringify(res));

// ── hidden files ─────────────────────────────────────────────────────────────
await ask({ start: DIR });
await waitForFileDialog(page);
await btn('hidden').click();
check('the eye button shows hidden files', (await fileDialogRows(page)).some((r) => r.name === '.hidden.md'));
check('without extensions every file can be picked', !(await fileDialogRows(page)).some((r) => r.dim));
await btn('cancel').click();
res = await answer();
check('Cancel resolves null', res && res.value === null);
await ask({ start: DIR });
await waitForFileDialog(page);
check('showing hidden files is remembered', (await fileDialogRows(page)).some((r) => r.name === '.hidden.md'));
await page.keyboard.press('ControlOrMeta+Shift+Period');
check('⇧⌘. hides them again', !(await fileDialogRows(page)).some((r) => r.name === '.hidden.md'));
// ── a file appearing ─────────────────────────────────────────────────────────
await page.evaluate((dir) => {
    window.fs.writeFileSync(`${dir}/new-arrival.md`, 'hi');
    window.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path: `${dir}/new-arrival.md` } }));
}, DIR);
check('a file written into the folder appears', !!(await until(async () => (await fileDialogRows(page)).some((r) => r.name === 'new-arrival.md'), 1500)));
await page.mouse.click(5, 5);
res = await answer();
check('a click outside the dialog cancels', res && res.value === null, JSON.stringify(res));

// ── a second dialog ──────────────────────────────────────────────────────────
await page.evaluate(() => {
    window.__fd1 = 'pending';
    window.platform.host.showFileDialog({ title: 'first' }).then((v) => { window.__fd1 = v; });
});
await waitForFileDialog(page);
await ask({ title: 'second' });
await sleep(200);
check('a second dialog cancels the first', (await page.evaluate(() => window.__fd1)) === null && (await page.locator('.wos-file-dialog').count()) === 1 && (await page.locator('.wos-file-dialog h2').textContent()) === 'second');
await page.keyboard.press('Escape');
await answer();

// ── multiple ─────────────────────────────────────────────────────────────────
await ask({ extensions: ['.md'], multiple: true, start: DIR });
await waitForFileDialog(page);
await row('a.md').click();
await row('file9.md').click({ modifiers: ['ControlOrMeta'] });
await row('file10.md').click({ modifiers: ['ControlOrMeta'] });
await row('file9.md').click({ modifiers: ['ControlOrMeta'] });
check('⌘-click adds and removes files', (await fileDialogRows(page)).filter((r) => r.selected).map((r) => r.name).join('|') === 'a.md|file10.md');
check('the status counts the selection', (await page.locator('.wos-file-dialog .fd-status').textContent()) === '2 files selected');
await row('a.md').click();
await row('file10.md').click({ modifiers: ['Shift'] });
check('Shift-click selects a range of matching files', (await fileDialogRows(page)).filter((r) => r.selected).map((r) => r.name).join('|') === 'a.md|b.MD|file9.md|file10.md');
await btn('confirm').click();
res = await answer();
check('several files come back as an array', JSON.stringify(res?.value) === JSON.stringify([`${DIR}/a.md`, `${DIR}/b.MD`, `${DIR}/file9.md`, `${DIR}/file10.md`]), JSON.stringify(res));

// multiple + folders: ⌘/⇧-click mix files and folders; a non-matching file still can't be added.
await ask({ extensions: ['.md'], multiple: true, folders: true, start: DIR });
await waitForFileDialog(page);
await row('sub').click();
await row('a.md').click({ modifiers: ['ControlOrMeta'] });
await row('c.txt').click({ modifiers: ['ControlOrMeta'], force: true });
check('⌘-click mixes folders and files (folders mode)', (await fileDialogRows(page)).filter((r) => r.selected).map((r) => r.name).join('|') === 'sub|a.md');
check('the status counts items', (await page.locator('.wos-file-dialog .fd-status').textContent()) === '2 items selected');
await row('Zeta folder').click({ modifiers: ['Shift'] });   // from a.md, the last one ⌘-clicked
check('Shift-click ranges over folders too', (await fileDialogRows(page)).filter((r) => r.selected).map((r) => r.name).join('|') === 'Zeta folder|<img src=x onerror="top.__fd_pwned=1">.md|a.md');
await row('a.md').click({ modifiers: ['ControlOrMeta'] });
await btn('confirm').click();
res = await answer();
check('the folder and file come back together', JSON.stringify(res?.value) === JSON.stringify([`${DIR}/Zeta folder`, `${DIR}/<img src=x onerror="top.__fd_pwned=1">.md`]), JSON.stringify(res));

// ── folder ───────────────────────────────────────────────────────────────────
await ask({ mode: 'folder', start: DIR });
check('the dialog opens in folder mode', (await waitForFileDialog(page)) === 'folder');
rows = await fileDialogRows(page);
check('files are dimmed when choosing a folder', rows.filter((r) => r.kind === 'file').every((r) => r.dim) && rows.filter((r) => r.kind === 'folder').every((r) => !r.dim));
check('the default title is "Choose a Folder"', (await page.locator('.wos-file-dialog h2').textContent()) === 'Choose a Folder');
await row('sub').click();
await btn('confirm').click();
res = await answer();
check('the selected folder is chosen', res?.value === `${DIR}/sub`, JSON.stringify(res));
await ask({ mode: 'folder', start: DIR });
await waitForFileDialog(page);
await btn('confirm').click();
res = await answer();
check('with nothing selected, the current folder is chosen', res?.value === DIR, JSON.stringify(res));

// ── save ─────────────────────────────────────────────────────────────────────
await ask({ mode: 'save', start: DIR });
await waitForFileDialog(page);
await page.locator('.wos-file-dialog .fd-name').fill('sub');
await page.locator('.wos-file-dialog .fd-name').press('Enter');
await sleep(150);
check('a folder\'s name is refused', (await page.locator('.wos-file-dialog .fd-error').textContent().catch(() => '')) === '“sub” is a folder.' && await fileDialogOpen(page));
await page.keyboard.press('Escape');
await answer();
await ask({ mode: 'save', start: DIR, name: 'untitled', extensions: ['.md'] });
check('the dialog opens in save mode', (await waitForFileDialog(page)) === 'save');
check('the name field has focus with the name in it', await page.evaluate(() => document.activeElement?.classList.contains('fd-name') && document.activeElement.value === 'untitled'));
await page.waitForTimeout(250);
await page.screenshot({ path: `${OUT}/file-dialog-save-dark.png` });
await page.locator('.wos-file-dialog .fd-name').fill('bad/name');
await btn('confirm').click();
check('a name with a slash is refused', /can't be used/.test(await page.locator('.wos-file-dialog .fd-error').textContent().catch(() => '')) && await fileDialogOpen(page));
await page.locator('.wos-file-dialog .fd-name').fill('a');
await page.locator('.wos-file-dialog .fd-name').press('Enter');
await until(() => page.locator('.wos-file-dialog [data-action="replace"]').count(), 2000);
check('an existing file asks before replacing', (await page.locator('.wos-file-dialog .fd-sheet h3').textContent().catch(() => '')).includes('“a.md” already exists'));
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/file-dialog-replace-dark.png` });
await btn('keep').click();
check('Cancel on the sheet keeps the dialog open', (await page.locator('.wos-file-dialog .fd-sheet').count()) === 0 && await fileDialogOpen(page));
await btn('new-folder').click();
await page.locator('.wos-file-dialog .fd-new-name').fill('made here');
await page.locator('.wos-file-dialog .fd-new-name').press('Enter');
await sleep(200);
check('New Folder makes the folder and selects it', await page.evaluate((d) => window.fs.statSync(`${d}/made here`).isDirectory(), DIR) && (await fileDialogRows(page)).find((r) => r.selected)?.name === 'made here');
await row('a.md').click();
check('clicking a file fills in its name', (await page.locator('.wos-file-dialog .fd-name').inputValue()) === 'a.md');
await page.locator('.wos-file-dialog .fd-name').fill('report');
await btn('confirm').click();
res = await answer();
check('Save adds the extension', res?.value === `${DIR}/report.md`, JSON.stringify(res));
check('the dialog itself writes nothing', !(await page.evaluate((d) => window.fs.existsSync(`${d}/report.md`), DIR)));
await ask({ mode: 'save', start: `${DIR}/a.md`, extensions: ['.md'] });
await waitForFileDialog(page);
check('a start path that is a file fills in its name', (await page.locator('.wos-file-dialog .fd-name').inputValue()) === 'a.md');
await page.locator('.wos-file-dialog .fd-name').press('Enter');
await until(() => page.locator('.wos-file-dialog [data-action="replace"]').count(), 2000);
await btn('replace').click();
res = await answer();
check('Replace returns the existing file', res?.value === `${DIR}/a.md`, JSON.stringify(res));
await ask({ mode: 'save', start: DIR, extensions: ['.md'] });
await chooseInFileDialog(page, `${DIR}/sub/helper.md`);
res = await answer();
check('the test helper answers a save dialog with a path', res?.value === `${DIR}/sub/helper.md`, JSON.stringify(res));

// ── placement and appearance ─────────────────────────────────────────────────
await page.evaluate(() => window.platform.host.openWindow('explorer', '/home/user1'));
const frameSel = '.window[data-name="explorer"] iframe';
await page.waitForSelector(frameSel, { timeout: 15000 });
await sleep(800);
await ask({ start: DIR }, frameSel);
await waitForFileDialog(page);
await sleep(300);
const place = await page.evaluate((sel) => {
    const w = document.querySelector(sel).closest('.window').getBoundingClientRect();
    const d = document.querySelector('.wos-file-dialog').getBoundingClientRect();
    return { dx: Math.abs((d.left + d.width / 2) - (w.left + w.width / 2)), dy: d.top - w.top, vw: innerWidth };
}, frameSel);
check('the dialog sits over the asking window', place.dy >= 20 && place.dy <= 60 && place.dx < 40, JSON.stringify(place));
const bgDark = await page.evaluate(() => getComputedStyle(document.querySelector('.wos-file-dialog')).backgroundColor);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await sleep(400);
const bgLight = await page.evaluate(() => getComputedStyle(document.querySelector('.wos-file-dialog')).backgroundColor);
check('the dialog follows light and dark', lum(bgLight) > 0.6 && lum(bgDark) < 0.4, `${bgDark} → ${bgLight}`);
await page.screenshot({ path: `${OUT}/file-dialog-open-light.png` });
await page.keyboard.press('Escape');
await answer();
check('Esc gives focus back to the asking window', await page.evaluate((sel) => document.activeElement === document.querySelector(sel), frameSel));
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'system'));

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
