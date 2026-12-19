// Spreadsheet (docs/public/mount/opt/apps/csv-viewer/main.js, ui.csv-viewer):
//   - a glass window in dark and light; a header row is found and frozen; numbers align right;
//     quoted commas, quotes and line breaks are read;
//   - click / keyboard selection, the name box and formula bar; typing edits, Enter commits;
//   - formulas (arithmetic, SUM, errors, cycles) and recalculation; undo / redo;
//   - Save writes every row even while filters hide some (the old app saved the filtered view);
//   - sort (header row stays put, undoable); filters (>5, =exact); search with highlights;
//   - copy / paste as TSV; pasted formulas move their references; insert / delete rows and
//     columns move references too;
//   - TSV with CRLF keeps tabs and CRLF; unsaved edits survive the window closing (draft +
//     Restore); the welcome screen, New and Save As (with Replace asking first); unsaved
//     changes ask before another file opens;
//   - a 20,000-row file renders only the rows in view; markup in cells stays text.
// Screenshots: testing/screenshots/glass-ui/spreadsheet-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-spreadsheet.mjs
import { chromium } from 'playwright';
import { chooseInFileDialog, waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';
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
const DIR = '/home/user1/sheets';
const SALES = `Region,Product,Units,Price\nNorth,Apples,10,1.5\nSouth,"Pears, green",4,2.25\nEast,Plums,7,3\nWest,"Say ""hi""\nthere",2,4\n`;
const RECOVERY = '/home/user1/.local/share/spreadsheet/recovery';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(300); };
const vfs = {
    write: (files) => page.evaluate((files) => {
        const fs = window.platform.host.getFS();
        for (const [path, text] of Object.entries(files)) {
            let cur = '';
            for (const part of path.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
            fs.writeFileSync(path, text);
        }
    }, files),
    read: (path) => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; }, path),
    ls: (dir) => page.evaluate((d) => { const fs = window.platform.host.getFS(); return fs.existsSync(d) ? fs.readdirSync(d) : []; }, dir),
};
const frames = () => page.frames();
const ssFrame = async () => {
    for (const f of [...frames()].reverse()) { if (await f.evaluate(() => !!document.querySelector('.ss-app')).catch(() => false)) return f; }
    return null;
};
const windows = () => page.evaluate(() => window.platform.host.callCommand('process.list').filter(p => p.name === 'ui.csv-viewer').map(p => ({ pid: p.pid, title: p.title })));
const closeAll = async () => { await page.evaluate(() => window.platform.host.callCommand('process.list').filter(p => p.name === 'ui.csv-viewer').forEach(p => window.platform.host.callCommand('process.kill', p.pid))); await sleep(400); };
const open = async (path) => {
    await page.evaluate((p) => (p ? window.platform.host.openWindow('ui.csv-viewer', p) : window.platform.host.openWindow('ui.csv-viewer')), path);
    return until(async () => { const f = await ssFrame(); return f && await f.evaluate(() => !!document.querySelector('.ss-scroll, .ss-welcome')) ? f : null; });
};
let f;
const cell = (vr, c) => f.locator(`.ss-cell[data-r="${vr}"][data-c="${c}"]`);
const text = (vr, c) => cell(vr, c).textContent();
const clickCell = async (vr, c, opts = {}) => { await cell(vr, c).click({ force: true, ...opts }); await sleep(60); };
const typeIn = async (vr, c, value) => { await clickCell(vr, c); await page.keyboard.type(value); await page.keyboard.press('Enter'); await sleep(80); };
const ui = () => f.evaluate(() => ({
    name: document.querySelector('.ss-namebox')?.textContent,
    bar: document.querySelector('.ss-fbar-input')?.value,
    status: document.querySelector('.ss-status')?.textContent.replace(/\s+/g, ' ').trim(),
    edited: !!document.querySelector('.ss-edited'),
    frozen: [...document.querySelectorAll('.ss-frozen .ss-cell')].map(e => e.textContent),
}));
const clip = (type, data) => f.evaluate(({ type, data }) => {
    const grid = document.querySelector('.ss-scroll');
    grid.focus();
    const dt = new DataTransfer();
    if (data != null) dt.setData('text/plain', data);
    grid.dispatchEvent(new ClipboardEvent(type, { clipboardData: dt, bubbles: true, cancelable: true }));
    return dt.getData('text/plain');
}, { type, data });
const menuClick = async (label) => { await f.locator('.ss-menu-item', { hasText: label }).first().click({ force: true }); await sleep(150); };

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');
    check('the Spreadsheet app installs', await ensureApp(page, 'csv-viewer', 'ui.csv-viewer'));
    await vfs.write({
        [`${DIR}/sales.csv`]: SALES,
        [`${DIR}/scores.tsv`]: 'name\tscore\r\nann\t3\r\nbob\t5\r\n',
        '/home/user1/other.csv': 'keep,me\n',
        [`${DIR}/big.csv`]: 'id,value\n' + Array.from({ length: 20000 }, (_, i) => `${i + 1},${(i * 7) % 1000}`).join('\n') + '\n',
    });

    // ── Open a CSV ─────────────────────────────────────────────────────────────
    f = await open(`${DIR}/sales.csv`);
    if (!f) throw new Error('the Spreadsheet window did not open');
    const shell = await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.csv-viewer"]')].pop(); return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth }; });
    const look = await f.evaluate(() => ({ appearance: document.documentElement.getAttribute('data-appearance'), bg: getComputedStyle(document.body).backgroundColor }));
    check('a glass window, dark from the start, transparent page', shell.glass && shell.width >= 900 && look.appearance === 'dark' && look.bg === 'rgba(0, 0, 0, 0)', JSON.stringify({ ...shell, ...look }));
    let s = await ui();
    check('the header row is found and frozen', s.frozen.slice(0, 4).join() === 'Region,Product,Units,Price', JSON.stringify(s.frozen));
    check('the status bar counts rows and columns, and names the format', /4 rows · 4 columns/.test(s.status) && /CSV · Comma/.test(s.status), s.status);
    const cells = await f.evaluate(() => ({ units: document.querySelector('.ss-cell[data-r="1"][data-c="2"]').className, quoted: document.querySelector('.ss-cell[data-r="2"][data-c="1"]').textContent, multi: document.querySelector('.ss-cell[data-r="4"][data-c="1"]').textContent }));
    check('numbers align right', /\bnum\b/.test(cells.units), cells.units);
    check('quoted commas, doubled quotes and line breaks are read', cells.quoted === 'Pears, green' && cells.multi === 'Say "hi"\nthere', JSON.stringify(cells));
    const title = (await windows())[0]?.title;
    check('the window is titled with the file name', title === 'sales.csv', title);
    const viewers = await page.evaluate(() => ['a.csv', 'b.tsv'].map(n => window.platform.host.getViewerCommand('/home/user1/sheets/' + n)));
    check('double-clicking a .csv or .tsv file opens the Spreadsheet', viewers.join() === 'ui.csv-viewer,ui.csv-viewer', viewers.join());
    await page.evaluate(() => document.fonts.ready);
    await sleep(300);
    await page.screenshot({ path: `${OUT}/spreadsheet-dark.png` });

    // ── Selection and editing ─────────────────────────────────────────────────
    await clickCell(1, 2);
    s = await ui();
    check('clicking a cell shows its name and contents', s.name === 'C2' && s.bar === '10', JSON.stringify(s));
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    s = await ui();
    check('arrow keys move the selection', s.name === 'D3' && s.bar === '2.25', JSON.stringify(s));
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowLeft');
    s = await ui();
    check('shift+arrows select a range, with its sum in the status bar', s.name === 'C3:D4' && /Sum 16\.25 · Average 4\.0625 · Count 4/.test(s.status), JSON.stringify(s));
    await typeIn(1, 2, '12');
    s = await ui();
    check('typing replaces the cell and Enter moves down', (await text(1, 2)) === '12' && s.name === 'C3', JSON.stringify(s));
    check('the title says Edited', (await windows())[0]?.title === 'sales.csv — Edited' && s.edited);

    // ── Formulas ──────────────────────────────────────────────────────────────
    await typeIn(1, 4, '=C2*D2');
    await typeIn(2, 4, '=SUM(C2:C5)');
    await typeIn(3, 4, '=1/0');
    await typeIn(4, 4, '=NOPE(1)');
    await typeIn(5, 4, '=E6+1');
    const fx = await f.evaluate(() => [1, 2, 3, 4, 5].map(r => { const e = document.querySelector(`.ss-cell[data-r="${r}"][data-c="4"]`); return [e.textContent, e.classList.contains('err')]; }));
    check('formulas compute: =C2*D2 and =SUM(C2:C5)', fx[0][0] === '18' && fx[1][0] === '25', JSON.stringify(fx));
    check('errors show as #DIV/0!, #NAME? and #CYCLE!', fx[2][0] === '#DIV/0!' && fx[3][0] === '#NAME?' && fx[4][0] === '#CYCLE!' && fx[2][1] && fx[4][1], JSON.stringify(fx));
    await clickCell(1, 4);
    s = await ui();
    check('the formula bar shows the formula, the cell its value', s.bar === '=C2*D2' && (await text(1, 4)) === '18', JSON.stringify(s));
    await typeIn(1, 2, '20');
    check('changing a referenced cell recalculates', (await text(1, 4)) === '30' && (await text(2, 4)) === '33');
    await clickCell(1, 4);
    await f.locator('.ss-fbar-input').fill('=ROUND(C2/3,2)&" kg"');
    await f.locator('.ss-fbar-input').press('Enter');
    check('the formula bar edits a cell (ROUND and &)', (await text(1, 4)) === '6.67 kg', await text(1, 4));
    await f.locator('.ss-scroll').focus();
    await page.keyboard.press(`${MOD}+z`);
    await sleep(80);
    check('undo puts the previous formula back', (await text(1, 4)) === '30', await text(1, 4));
    await page.keyboard.press(`${MOD}+Shift+z`);
    await sleep(80);
    check('redo applies it again', (await text(1, 4)) === '6.67 kg', await text(1, 4));
    // Markup stays text.
    await typeIn(6, 0, '<img src=x onerror=top.__pwned_ss=1>');
    const markup = await f.evaluate(() => ({ img: document.querySelectorAll('.ss-app img').length, text: document.querySelector('.ss-cell[data-r="6"][data-c="0"]').textContent }));
    check('markup in a cell stays text', markup.img === 0 && markup.text === '<img src=x onerror=top.__pwned_ss=1>', JSON.stringify(markup));
    await clickCell(6, 0);
    await page.keyboard.press('Delete');
    await sleep(80);
    check('Delete clears the cell', (await text(6, 0)) === '');

    // ── Save, even with filters on ───────────────────────────────────────────
    await f.locator('.ss-pill', { hasText: 'Filters' }).click({ force: true });
    await f.locator('.ss-filter[data-c="2"] input').fill('>5');
    await sleep(150);
    s = await ui();
    const shownRows = await f.evaluate(() => [...document.querySelectorAll('.ss-body .ss-rn')].map(e => e.textContent));
    // Five data rows by now: =E6+1 went into a new row.
    check('a ">5" filter shows only the matching rows', /2 rows of 5 shown/.test(s.status) && shownRows.join() === '2,4', `${s.status} | ${shownRows}`);
    await page.screenshot({ path: `${OUT}/spreadsheet-filters-dark.png` });
    await f.locator('.ss-scroll').focus();
    await page.keyboard.press(`${MOD}+s`);
    const savedText = await until(() => vfs.read(`${DIR}/sales.csv`).then(t => (t !== SALES ? t : null)), 5000);
    const expected = 'Region,Product,Units,Price,\nNorth,Apples,20,1.5,"=ROUND(C2/3,2)&"" kg"""\nSouth,"Pears, green",4,2.25,=SUM(C2:C5)\nEast,Plums,7,3,=1/0\nWest,"Say ""hi""\nthere",2,4,=NOPE(1)\n,,,,=E6+1\n';
    check('Save writes every row while filters hide some (and keeps quoting)', savedText === expected, JSON.stringify(savedText));
    s = await ui();
    check('after saving, Edited is gone', !s.edited && (await windows())[0]?.title === 'sales.csv', JSON.stringify(s));
    await f.locator('.ss-filter[data-c="1"] input').fill('=plums');
    await sleep(120);
    check('an =exact filter combines with the others', /1 row of 5 shown/.test((await ui()).status), (await ui()).status);
    await f.locator('.ss-link', { hasText: 'Show All' }).click({ force: true });
    await sleep(120);
    check('Show All clears the filters', /5 rows · 5 columns/.test((await ui()).status), (await ui()).status);

    // ── Search ─────────────────────────────────────────────────────────────────
    await f.locator('.ss-search input').fill('plum');
    await sleep(150);
    const hits = await f.evaluate(() => ({ rows: document.querySelectorAll('.ss-body .ss-row').length, hit: [...document.querySelectorAll('.ss-cell.hit')].map(e => e.textContent) }));
    check('search narrows the rows and highlights matches', hits.rows === 1 && hits.hit.join() === 'Plums', JSON.stringify(hits));
    await f.locator('.ss-search input').press('Escape');
    await sleep(100);

    // ── Sort ───────────────────────────────────────────────────────────────────
    await f.locator('.ss-colhead[data-c="2"]').hover({ force: true });
    await f.locator('.ss-colhead[data-c="2"] .ss-col-btn').click({ force: true });
    await menuClick('Sort Z to A');
    const sorted = await f.evaluate(() => ({ head: document.querySelector('.ss-frozen .ss-cell[data-c="2"]').textContent, col: [1, 2, 3, 4].map(r => document.querySelector(`.ss-cell[data-r="${r}"][data-c="2"]`).textContent) }));
    check('Sort Z to A orders the rows; the header row stays first', sorted.head === 'Units' && sorted.col.join() === '20,7,4,2', JSON.stringify(sorted));
    await f.locator('.ss-scroll').focus();
    await page.keyboard.press(`${MOD}+z`);
    await sleep(80);
    check('undo restores the order', (await f.evaluate(() => [1, 2, 3, 4].map(r => document.querySelector(`.ss-cell[data-r="${r}"][data-c="2"]`).textContent))).join() === '20,4,7,2');

    // ── Copy / paste ──────────────────────────────────────────────────────────
    await clickCell(1, 0);
    await clickCell(2, 1, { modifiers: ['Shift'] });
    const copied = await clip('copy');
    check('copy puts the range on the clipboard as TSV', copied === 'North\tApples\nSouth\tPears, green', JSON.stringify(copied));
    await clickCell(8, 0);
    await clip('paste', copied);
    check('paste fills the cells from the active one', (await text(8, 0)) === 'North' && (await text(9, 1)) === 'Pears, green' && (await ui()).name === 'A9:B10');
    await clickCell(2, 4);
    const fcopy = await clip('copy');
    await clickCell(3, 5);
    await clip('paste', fcopy);
    await clickCell(3, 5);
    check('a pasted formula moves its references', (await ui()).bar === '=SUM(D3:D6)', (await ui()).bar);
    await clip('paste', 'x\ty\nz');
    check('text from elsewhere pastes as tab-separated cells', (await text(3, 5)) === 'x' && (await text(3, 6)) === 'y' && (await text(4, 5)) === 'z');

    // ── Insert / delete rows and columns ─────────────────────────────────────
    await typeIn(1, 7, '=C4');
    check('=C4 reads the Plums row', (await text(1, 7)) === '7');
    await cell(2, 0).click({ button: 'right', force: true });
    await sleep(100);
    const rowMenu = await f.evaluate(() => [...document.querySelectorAll('.ss-menu-item')].map(e => e.textContent));
    check('right-clicking a cell offers row and column actions', ['Insert Row Above', 'Delete Row', 'Insert Column Left', 'Sort A to Z', 'Clear Contents'].every(t => rowMenu.some(m => m.includes(t))), JSON.stringify(rowMenu));
    await menuClick('Insert Row Above');
    await clickCell(1, 7);
    check('inserting a row moves references below it (=C4 → =C5)', (await ui()).bar === '=C5' && (await text(1, 7)) === '7' && (await text(2, 0)) === '', `${(await ui()).bar} ${await text(1, 7)}`);
    await cell(2, 0).click({ button: 'right', force: true });
    await menuClick('Delete Row');
    await clickCell(1, 7);
    check('deleting it moves them back', (await ui()).bar === '=C4' && (await text(2, 0)) === 'South', (await ui()).bar);
    await f.locator('.ss-colhead[data-c="1"]').click({ force: true });
    await f.locator('.ss-colhead[data-c="1"]').click({ button: 'right', force: true });
    await menuClick('Delete Column');
    await clickCell(1, 6);
    check('deleting a column moves references left (=C4 → =B4)', (await ui()).bar === '=B4' && (await text(1, 6)) === '7' && (await f.locator('.ss-frozen .ss-cell[data-c="1"]').textContent()) === 'Units', (await ui()).bar);
    await f.locator('.ss-scroll').focus();
    await page.keyboard.press(`${MOD}+z`);
    await sleep(80);
    check('undo brings the column back', (await f.locator('.ss-frozen .ss-cell[data-c="1"]').textContent()) === 'Product');

    // ── Unsaved edits survive the window closing ─────────────────────────────
    await typeIn(1, 0, 'Northwest');
    await closeAll();
    const drafts = await vfs.ls(RECOVERY);
    check('closing with unsaved edits keeps a draft', drafts.length === 1, JSON.stringify(drafts));
    f = await open(`${DIR}/sales.csv`);
    const banner = await until(() => f.evaluate(() => document.querySelector('.ss-banner')?.textContent || ''));
    check('reopening the file offers the unsaved changes', /Unsaved changes to this file/.test(banner || ''), banner);
    check('…and shows the saved file until then', (await text(1, 0)) === 'North');
    await page.screenshot({ path: `${OUT}/spreadsheet-recovered-dark.png` });
    await f.locator('.ss-banner .ss-btn', { hasText: 'Restore' }).click({ force: true });
    await sleep(150);
    check('Restore brings them back, unsaved', (await text(1, 0)) === 'Northwest' && (await ui()).edited && (await text(9, 1)) === 'Pears, green');

    // ── Unsaved changes ask before another file opens ────────────────────────
    await f.locator('.ss-scroll').focus();
    await page.keyboard.press(`${MOD}+o`);
    const openDlg = await page.evaluate(async () => { for (let i = 0; i < 40 && !document.querySelector('.wos-file-dialog'); i++) await new Promise(r => setTimeout(r, 100)); const d = document.querySelector('.wos-file-dialog'); return d && { title: d.querySelector('h2').textContent, types: d.querySelector('.fd-types')?.textContent }; });
    check('⌘O asks the system file dialog for a CSV / TSV file', openDlg && openDlg.title === 'Open a Spreadsheet' && openDlg.types === 'CSV and TSV files (.csv, .tsv, .tab, .txt)', JSON.stringify(openDlg));
    await chooseInFileDialog(page, `${DIR}/scores.tsv`);
    const ask = await until(() => f.evaluate(() => document.querySelector('.ss-dialog h2')?.textContent || ''), 3000);
    check('opening another file asks to save the changes', ask === 'Save changes to “sales.csv”?', ask);
    await f.locator('.ss-dialog .ss-btn', { hasText: 'Cancel' }).click({ force: true });
    check('Cancel keeps the sheet', (await text(1, 0)) === 'Northwest');
    await page.keyboard.press(`${MOD}+o`);
    await chooseInFileDialog(page, `${DIR}/scores.tsv`);
    await until(() => f.locator('.ss-dialog .ss-btn', { hasText: "Don't Save" }).count(), 3000);
    await f.locator('.ss-dialog .ss-btn', { hasText: "Don't Save" }).click({ force: true });
    await until(() => f.evaluate(() => document.querySelector('.ss-doc-name')?.textContent.startsWith('scores.tsv')));
    check("Don't Save opens the other file and drops the draft", (await vfs.ls(RECOVERY)).length === 0 && (await vfs.read(`${DIR}/sales.csv`)) === expected);

    // ── TSV with CRLF ─────────────────────────────────────────────────────────
    s = await ui();
    check('a TSV file is read with tabs (CRLF noted)', /TSV · Tab · CRLF/.test(s.status) && s.frozen.slice(0, 2).join() === 'name,score' && (await text(2, 1)) === '5', s.status);
    await typeIn(2, 1, '6');
    await page.keyboard.press(`${MOD}+s`);
    const tsv = await until(() => vfs.read(`${DIR}/scores.tsv`).then(t => (t.includes('6') ? t : null)), 5000);
    check('saving keeps tabs and CRLF', tsv === 'name\tscore\r\nann\t3\r\nbob\t6\r\n', JSON.stringify(tsv));

    // ── Big file ──────────────────────────────────────────────────────────────
    await page.keyboard.press(`${MOD}+o`);
    await waitForFileDialog(page);
    const t0 = Date.now();
    await chooseInFileDialog(page, `${DIR}/big.csv`);
    await until(() => f.evaluate(() => /20,000 rows/.test(document.querySelector('.ss-status')?.textContent || '')));
    const big = await f.evaluate(() => ({ rows: document.querySelectorAll('.ss-row').length, status: document.querySelector('.ss-status').textContent }));
    check('a 20,000-row file opens quickly and renders only the rows in view', big.rows < 80 && Date.now() - t0 < 5000, `${big.rows} rows in the DOM, ${Date.now() - t0} ms`);
    await clickCell(1, 0);
    await page.keyboard.press(`${MOD}+ArrowDown`);
    await sleep(200);
    const end = await f.evaluate(() => ({ name: document.querySelector('.ss-namebox').textContent, visible: !!document.querySelector('.ss-cell.active') && [...document.querySelectorAll('.ss-rn')].some(e => e.textContent === '20001') }));
    check('⌘↓ jumps to the last row and scrolls it into view', end.name === 'A20001' && end.visible, JSON.stringify(end));
    await f.locator('.ss-colhead[data-c="1"]').click({ force: true });
    s = await ui();
    check('selecting a column sums its values (not the header label), digits grouped', /Sum 9,990,000 · Average 499\.5 · Count 20,000(?!\d)/.test(s.status), s.status);
    await closeAll();

    // ── Welcome, New, Save As ─────────────────────────────────────────────────
    f = await open('');
    const welcome = await f.evaluate(() => ({ hero: !!document.querySelector('.ss-hero'), recent: [...document.querySelectorAll('.ss-recent .ss-list-name')].map(e => e.textContent) }));
    check('without a file it shows the welcome screen with recent files', welcome.hero && ['big.csv', 'scores.tsv', 'sales.csv'].every(n => welcome.recent.includes(n)), JSON.stringify(welcome));
    await sleep(200);
    await page.screenshot({ path: `${OUT}/spreadsheet-welcome-dark.png` });
    await f.locator('.ss-btn', { hasText: 'New Spreadsheet' }).click({ force: true });
    await until(() => f.locator('.ss-scroll').count());
    s = await ui();
    check('New Spreadsheet opens an empty, unsaved sheet', /Untitled\.csv/.test(await f.locator('.ss-doc-name').textContent()) && /Not saved yet/.test(await f.locator('.ss-doc-path').textContent()), s.status);
    await typeIn(0, 0, 'Item');
    await typeIn(0, 1, 'Cost');
    await typeIn(1, 0, 'Tea');
    await typeIn(1, 1, '3.5');
    await typeIn(2, 0, 'Total');
    await typeIn(2, 1, '=SUM(B2:B2)');
    await page.keyboard.press(`${MOD}+s`);
    const saveMode = await waitForFileDialog(page);
    const saveName = await page.locator('.wos-file-dialog .fd-name').inputValue();
    check('Save on a new sheet asks where (Save As, the system dialog)', saveMode === 'save' && saveName === 'Untitled.csv', `${saveMode} ${saveName}`);
    await page.screenshot({ path: `${OUT}/spreadsheet-save-as-dark.png` });
    await page.locator('.wos-file-dialog .fd-name').fill('budget');
    await page.locator('.wos-file-dialog .fd-name').press('Enter');
    const budget = await until(() => vfs.read('/home/user1/budget.csv'), 4000);
    check('Save As writes the file (.csv added)', budget === 'Item,Cost\nTea,3.5\nTotal,=SUM(B2:B2)\n', JSON.stringify(budget));
    check('the window now shows that file', (await windows())[0]?.title === 'budget.csv' && /~/.test(await f.locator('.ss-doc-path').textContent()));
    // Save As goes through the system dialog, which asks before replacing a file.
    const saveAs = async (name) => {
        await f.locator('.ss-icon-btn[aria-label="More"]').click({ force: true });
        await menuClick('Save As');
        await waitForFileDialog(page);
        await page.locator('.wos-file-dialog .fd-name').fill(name);
        await page.locator('.wos-file-dialog [data-action="confirm"]').click();
        await sleep(200);
        return page.evaluate(() => document.querySelector('.wos-file-dialog .fd-sheet h3')?.textContent || null);
    };
    await typeIn(1, 1, '4');
    const own = await saveAs('budget.csv');
    await page.locator('.wos-file-dialog [data-action="replace"]').click().catch(() => {});
    await waitFileDialogClosed(page);
    check('Save As under its own name saves after Replace', /already exists/.test(own || '') && !!(await until(async () => /Tea,4\n/.test(await vfs.read('/home/user1/budget.csv')), 3000)), own);
    await typeIn(1, 1, '5');
    const replace = await saveAs('other.csv');
    check('Save As over another file asks to Replace', replace === '“other.csv” already exists. Replace it?', replace);
    await page.locator('.wos-file-dialog [data-action="keep"]').click();
    await page.keyboard.press('Escape');
    await waitFileDialogClosed(page);
    check('…and Cancel leaves that file alone', (await vfs.read('/home/user1/other.csv')) === 'keep,me\n' && (await windows())[0]?.title === 'budget.csv — Edited');
    await page.screenshot({ path: `${OUT}/spreadsheet-new-dark.png` });

    // ── Light mode ───────────────────────────────────────────────────────────
    await closeAll();
    f = await open(`${DIR}/sales.csv`);
    await setMode('light');
    const light = await until(() => f.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'light' && getComputedStyle(document.querySelector('.ss-app')).color), 3000);
    check('light mode reaches the window', !!light && /rgba\(0, 0, 0/.test(light), light);
    await clickCell(1, 2);
    await clickCell(4, 3, { modifiers: ['Shift'] });
    await sleep(200);
    await page.screenshot({ path: `${OUT}/spreadsheet-light.png` });
    await setMode('dark');

    const pwned = await page.evaluate(() => Object.keys(window).filter(k => k.startsWith('__pwned')));
    check('no markup ran', pwned.length === 0, pwned.join());
    check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
    failed++;
    console.log('FAIL  ' + (e.stack || e));
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
