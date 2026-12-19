// Notebook UI (docs/public/mount/opt/apps/notebook/notebook.html):
//   - a glass window that follows light/dark; the example notebook opens with its text
//     cells rendered and an outline of their headings;
//   - running a cell: printed output, the last expression's value (Out[n]), [n] and the run
//     time in the gutter, output that streams while the cell runs, a short traceback;
//   - rich results (_repr_html_) are sanitised: no <style>, no handlers;
//   - keyboard: Esc, B, M, D D, Z, Shift+Enter;
//   - Run all stops at a cell that raises;
//   - Save As / Open through the folder dialogs, execution counts and outputs saved in the
//     .ipynb; New asks before dropping unsaved changes.
// Python runs from the Pyodide CDN, so this needs network access.
// Screenshots: testing/screenshots/glass-ui/notebook-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-notebook-ui.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { fileDialogRows, waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';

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

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(300); };
const nbFrames = () => page.frames().filter(f => f.url().includes('notebook/notebook.html'));
const lastFrame = () => nbFrames().pop();
const closeNotebooks = () => page.evaluate(() => document.querySelectorAll('.window[data-name="ui.notebook"]').forEach(w => w.remove()));
const titleOf = () => page.evaluate(() => [...document.querySelectorAll('.window[data-name="ui.notebook"]')].pop()?.querySelector('.window-header')?.textContent || '');

// Sets a code cell's source and runs it with its gutter button; resolves when it's done.
const runSource = async (f, index, code) => {
    await f.evaluate(({ index, code }) => { cells[index].cm.setValue(code); }, { index, code });
    await f.locator('.cell').nth(index).locator('.act-btn.run').click({ force: true });
    await until(() => f.evaluate((i) => !cells[i].running && !cells[i].el.classList.contains('queued') && !!cells[i].execCount, index), 60000);
    return f.evaluate((i) => ({
        text: cells[i].outputEl.innerText,
        count: cells[i].execEl.textContent,
        time: cells[i].timeEl.className,
    }), index);
};

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');
    check('the Notebook app installs', await ensureApp(page, 'notebook', 'ui.notebook'));

    await page.evaluate(() => window.platform.host.openWindow('ui.notebook'));
    const f = await until(async () => { const x = lastFrame(); return x && (await x.locator('.cell').count()) > 0 ? x : null; });
    if (!f) throw new Error('the Notebook window did not open');

    const glass = await page.evaluate(() => document.querySelector('.window[data-name="ui.notebook"]')?.classList.contains('material-glass'));
    check('a glass window', glass === true);

    const first = await f.evaluate(() => ({
        md: cells.filter(c => c.type === 'markdown').length,
        rendered: document.querySelectorAll('.cell.md-rendered').length,
        code: document.querySelectorAll('.cell .cell-badge.code').length,
        selected: cells.indexOf(cells.find(c => c.el.classList.contains('selected'))),
        outline: [...document.querySelectorAll('#outline:not([hidden]) .ol-item')].map(i => i.textContent),
        appearance: document.documentElement.getAttribute('data-appearance'),
        codeLines: cells[1].el.querySelectorAll('.CodeMirror-line').length,
    }));
    check('code cells show their code on open', first.codeLines === 6, String(first.codeLines));
    check('the example notebook shows its text cells rendered, the first cell selected', first.md === 7 && first.rendered === 7 && first.code === 11 && first.selected === 0, JSON.stringify(first));
    check('the outline lists the headings', first.outline[0] === 'New Notebook' && first.outline.includes('Autograd & Model Building (mini_torch)') && first.outline.length === 7, JSON.stringify(first.outline));
    check('dark appearance is passed to the page', first.appearance === 'dark');

    const ready = await until(() => f.evaluate(() => document.querySelector('#k-dot.ready') && document.getElementById('k-label').textContent), 180000);
    check('Python starts (status shows its version)', /^Python 3\.\d+/.test(ready || ''), String(ready));
    await page.screenshot({ path: `${OUT}/notebook-dark.png` });

    // ── Running ──
    const r1 = await runSource(f, 1, 'x = 6\nprint("hi")\nx * 7');
    check('a cell prints, shows its last value as Out[1], and its count and time', r1.text.includes('hi') && /Out\[1\]\s*42/.test(r1.text) && r1.count === '[1]' && r1.time.includes('ok'), JSON.stringify(r1));

    const r2 = await runSource(f, 1, 'def f():\n    return 1/0\nf()');
    const err = await f.evaluate(() => ({ last: cells[1].outputEl.querySelector('.err-last')?.textContent, all: cells[1].outputEl.innerText }));
    check('an error shows a short traceback, ending in the exception', err.last === 'ZeroDivisionError: division by zero' && err.all.includes('Cell, line 3') && !err.all.includes('_pyodide') && !err.all.includes('__nb_exec') && r2.time.includes('err'), JSON.stringify(err));

    await runSource(f, 1, [
        'class T:',
        '    def __repr__(self): return "T()"',
        '    def _repr_html_(self):',
        '        return \'<table><tr><td>A</td></tr></table><style>body{display:none}</style><img src=x onerror="top.__nb_pwn=1">\'',
        'T()',
    ].join('\n'));
    await sleep(500);
    const rich = await f.evaluate(() => ({
        cell: cells[1].outputEl.querySelector('.out-html td')?.textContent,
        style: !!cells[1].outputEl.querySelector('style'),
        handler: /onerror/.test(cells[1].outputEl.innerHTML),
        pwned: window.top.__nb_pwn === 1,
        body: getComputedStyle(document.body).display,
    }));
    check('a rich (HTML) result is shown sanitised: no style, no handler', rich.cell === 'A' && !rich.style && !rich.handler && !rich.pwned && rich.body !== 'none', JSON.stringify(rich));

    // Streaming: what a cell prints shows while it runs.
    await f.evaluate(() => { cells[1].cm.setValue('import asyncio\nfor i in range(4):\n    print("tick", i)\n    await asyncio.sleep(0.5)'); });
    await f.locator('.cell').nth(1).locator('.act-btn.run').click({ force: true });
    const live = await until(() => f.evaluate(() => cells[1].running && /tick 0/.test(cells[1].outputEl.innerText) ? cells[1].outputEl.innerText : null), 10000);
    await until(() => f.evaluate(() => !cells[1].running), 20000);
    check('output streams while the cell runs', !!live && !/tick 3/.test(live), JSON.stringify(live));
    await page.screenshot({ path: `${OUT}/notebook-run.png` });

    // ── Keyboard ──
    await f.locator('.cell').nth(1).locator('.CodeMirror').click({ force: true });
    await page.keyboard.press('Escape');
    const n0 = await f.evaluate(() => cells.length);
    await page.keyboard.press('b');
    const afterB = await f.evaluate(() => ({ n: cells.length, sel: cells.indexOf(cells.find(c => c.el.classList.contains('selected'))), type: cells[2].type }));
    await page.keyboard.press('m');
    const afterM = await f.evaluate(() => cells[2].type);
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    const afterD = await f.evaluate(() => cells.length);
    await page.keyboard.press('z');
    const afterZ = await f.evaluate(() => ({ n: cells.length, type: cells[2].type }));
    check('Esc, then B adds a cell below, M makes it text, D D deletes it, Z brings it back',
        afterB.n === n0 + 1 && afterB.sel === 2 && afterB.type === 'code' && afterM === 'markdown' && afterD === n0 && afterZ.n === n0 + 1 && afterZ.type === 'markdown',
        JSON.stringify({ n0, afterB, afterM, afterD, afterZ }));
    await page.keyboard.press('d');
    await page.keyboard.press('d');

    await f.evaluate(() => cells[1].cm.setValue('print("shift-enter")'));
    await f.locator('.cell').nth(1).locator('.CodeMirror').click({ force: true });
    await page.keyboard.press('Shift+Enter');
    const se = await until(() => f.evaluate(() => /shift-enter/.test(cells[1].outputEl.innerText) && {
        selected: cells.indexOf(cells.find(c => c.el.classList.contains('selected'))),
        editing: !!document.querySelector('.cell.editing'),
    }), 20000);
    check('Shift+Enter runs the cell and moves to the next one', se?.selected === 2, JSON.stringify(se));
    await f.evaluate(() => { document.activeElement?.blur(); });

    // ── Run all stops at an error; Save As / Open ──
    const NB = '/home/user1/nb-ui-test/runall.ipynb';
    await page.evaluate((p) => {
        const fs = window.fs;
        if (!fs.existsSync('/home/user1/nb-ui-test')) fs.mkdirSync('/home/user1/nb-ui-test');
        for (const n of ['saved.ipynb']) { try { fs.unlinkSync(`/home/user1/nb-ui-test/${n}`); } catch (_) {} }
        const cell = (src) => ({ cell_type: 'code', metadata: {}, source: [src], outputs: [], execution_count: null });
        fs.writeFileSync(p, JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [
            { cell_type: 'markdown', metadata: {}, source: ['# Run all test'] },
            cell('a = 1\nprint("first", a)'), cell('raise ValueError("boom")'), cell('print("after")'),
        ] }));
    }, NB);
    await closeNotebooks();
    await page.evaluate((p) => window.platform.host.openWindow('ui.notebook', p), NB);
    const g = await until(async () => { const x = lastFrame(); return x && (await x.locator('.cell').count()) === 4 ? x : null; });
    if (!g) throw new Error('the test notebook did not open');
    await until(() => g.evaluate(() => !!document.querySelector('#k-dot.ready')), 180000);
    await g.click('#btn-run-all', { force: true });
    await until(() => g.evaluate(() => !document.querySelector('#btn-run-all.stop') && cells[2].execCount), 60000);
    await sleep(300);
    const ra = await g.evaluate(() => ({
        first: cells[1].outputEl.innerText, second: cells[2].outputEl.querySelector('.err-last')?.textContent,
        third: cells[3].outputEl.innerText, thirdCount: cells[3].execCount, toast: document.getElementById('toast').textContent,
    }));
    check('Run all stops at the cell that raises', ra.first.includes('first 1') && ra.second === 'ValueError: boom' && !ra.third && !ra.thirdCount && ra.toast.includes('Stopped at cell 3'), JSON.stringify(ra));
    check('the window title marks unsaved changes', /●\s*runall\.ipynb/.test(await titleOf()), await titleOf());

    await g.click('#btn-save-as', { force: true });
    const saveMode = await waitForFileDialog(page);
    const listed = (await fileDialogRows(page)).filter(r => !r.dim).map(r => r.name);
    const suggested = await page.locator('.wos-file-dialog .fd-name').inputValue();
    check('Save As asks the system file dialog, with the notebook\'s name', saveMode === 'save' && suggested === 'runall.ipynb', `${saveMode} ${suggested}`);
    await page.screenshot({ path: `${OUT}/notebook-save-dialog.png` });
    await page.locator('.wos-file-dialog .fd-name').fill('saved');
    await page.locator('.wos-file-dialog .fd-name').press('Enter');
    await waitFileDialogClosed(page);
    await sleep(400);
    const saved = await page.evaluate(() => { try { return JSON.parse(window.fs.readFileSync('/home/user1/nb-ui-test/saved.ipynb', 'utf8')); } catch (e) { return null; } });
    const code = saved?.cells?.filter(c => c.cell_type === 'code') || [];
    check('the save dialog lists the folder\'s notebooks', JSON.stringify(listed) === '["runall.ipynb"]', JSON.stringify(listed));
    check('Save As writes the .ipynb with counts and outputs (stream + error)',
        saved?.nbformat === 4 && code[0]?.execution_count === 1 && code[0]?.outputs?.[0]?.output_type === 'stream' && code[1]?.outputs?.[0]?.ename === 'ValueError' && code[2]?.execution_count === null,
        JSON.stringify(code.map(c => ({ n: c.execution_count, out: c.outputs.map(o => o.output_type) }))));
    const savedTitle = await titleOf();
    check('the title follows the saved name, no longer marked unsaved', savedTitle.includes('saved.ipynb') && !savedTitle.includes('●'), savedTitle);

    // New asks before dropping unsaved changes.
    await g.evaluate(() => cells[1].cm.setValue('changed = True'));
    await g.click('#btn-new', { force: true });
    const ask = await until(() => g.evaluate(() => document.querySelector('.dlg h3')?.textContent), 5000);
    check('New asks before discarding unsaved changes', /Discard changes to “saved\.ipynb”/.test(ask || ''), String(ask));
    await g.click('.dlg .btn:has-text("Cancel")', { force: true });

    // Open: pick runall.ipynb in the dialog (after discarding).
    await g.click('#btn-open', { force: true });
    await g.click('.dlg .btn.danger', { force: true });
    await waitForFileDialog(page);
    await page.locator('.wos-file-dialog .fd-row[data-path$="/runall.ipynb"]').click();
    await page.locator('.wos-file-dialog [data-action="confirm"]').click();
    await waitFileDialogClosed(page);
    await sleep(400);
    const opened = await g.evaluate(() => ({ n: cells.length, first: cells[1].cm.getValue(), outs: cells[1].parts.length }));
    check('Open loads the picked notebook', opened.n === 4 && opened.first.startsWith('a = 1') && opened.outs === 0, JSON.stringify(opened));

    // ── Light mode ──
    await setMode('light');
    const look = await g.evaluate(() => ({ attr: document.documentElement.getAttribute('data-appearance'), text: getComputedStyle(document.querySelector('.md-view h1')).color }));
    check('follows light mode (dark text)', look.attr === 'light' && lum(look.text) < 0.35, JSON.stringify(look));
    await page.screenshot({ path: `${OUT}/notebook-light.png` });
    await setMode('dark');

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', String(err.message).slice(0, 900));
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
