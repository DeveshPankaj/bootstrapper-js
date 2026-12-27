// Notebook: Python's input(), sys.stdin and getpass (notebook.html, INPUT_PY + window.__nbAsk).
//   - input() shows a field under the running cell (its prompt beside it), the kernel says it's
//     waiting, the field has focus; Enter sends the line, which the output then shows;
//   - several input() calls in one cell, a prompt with line breaks, getpass (a password
//     field, nothing echoed), sys.stdin.readline() / read(), Ctrl+D (EOFError), the field's
//     Stop (KeyboardInterrupt) and Run all's Stop; Clear output hidden while it runs;
//   - tracebacks leave the input machinery out; a cell's own names can't break it;
//   - without JSPI it falls back to the browser's prompt(); file descriptor 0 reads use it too.
// It used to fail with "OSError: [Errno 29] I/O error" (Pyodide's stdin called prompt() unbound).
// Python runs from the Pyodide CDN, so this needs network access.
// Screenshots: testing/screenshots/glass-ui/notebook-input-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-notebook-input.mjs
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
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1300, height: 860 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(400); };

// Cell 0 of a small notebook; every check reuses it.
const NOTEBOOK = JSON.stringify({ cells: [
    { cell_type: 'code', source: '' },
    { cell_type: 'code', source: 'print("second")' },
] });
const start = async (f, code, i = 0) => {
    await f.evaluate(({ code, i }) => { cells[i].cm.setValue(code); }, { code, i });
    await f.locator('.cell').nth(i).locator('.act-btn.run').click({ force: true });
};
const waitField = (f, i = 0) => until(() => f.evaluate((i) => {
    const row = cells[i].outputEl.querySelector('.out-input');
    if (!row) return null;
    const field = row.querySelector('.in-field');
    return {
        label: row.querySelector('.in-label')?.textContent ?? '',
        type: field.type,
        focused: document.activeElement === field,
        kernel: document.getElementById('k-label').textContent,
        text: cells[i].outputEl.innerText,
    };
}, i), 60000);
const answer = async (f, text, key = 'Enter', i = 0) => {
    const field = f.locator('.cell').nth(i).locator('.in-field');
    if (text) await field.fill(text);
    await field.press(key);
};
const finished = (f, i = 0) => until(() => f.evaluate((i) => {
    const c = cells[i];
    if (c.running || c.el.classList.contains('queued') || !c.execCount) return null;
    return {
        text: c.outputEl.innerText,
        last: c.outputEl.querySelector('.err-last')?.textContent || '',
        ok: c.timeEl.className.includes('ok'),
        field: !!c.outputEl.querySelector('.out-input'),
        stdout: (c.parts || []).filter(p => p.kind === 'text').map(p => p.text).join(''),
        kernel: document.getElementById('k-label').textContent,
    };
}, i), 60000);

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');
    check('the Notebook app installs', await ensureApp(page, 'notebook', 'ui.notebook'));
    await page.evaluate(() => window.platform.host.openWindow('ui.notebook'));
    const f = await until(async () => {
        const x = page.frames().filter(fr => fr.url().includes('notebook/notebook.html')).pop();
        return x && (await x.locator('.cell').count()) > 0 ? x : null;
    });
    if (!f) throw new Error('the Notebook window did not open');
    await f.evaluate((nb) => loadNotebook(nb), NOTEBOOK);
    const ready = await until(() => f.evaluate(() => { ensurePy(); return pyReady; }), 180000);
    check('Python starts', !!ready);

    // ── input() ──
    await start(f, 'name = input("Name? ")\nprint("hi", name)');
    const w1 = await waitField(f);
    check('input() shows a field under the cell, with its prompt, focused; the kernel says it waits',
        w1 && w1.label === 'Name? ' && w1.type === 'text' && w1.focused && /Waiting for input/.test(w1.kernel), JSON.stringify(w1));
    await page.screenshot({ path: `${OUT}/notebook-input-dark.png` });
    await answer(f, 'Ada');
    const r1 = await finished(f);
    check('Enter sends the line: the output shows the prompt with it, then what the cell printed',
        r1 && r1.ok && !r1.field && r1.text === 'Name? Ada\nhi Ada' && r1.stdout === 'Name? Ada\nhi Ada' && /^Python/.test(r1.kernel), JSON.stringify(r1));

    await start(f, 'a = int(input("a: "))\nb = int(input("b: "))\nprint("sum", a + b)');
    await waitField(f); await answer(f, '2');
    const w2 = await until(() => f.evaluate(() => { const l = cells[0].outputEl.querySelector('.in-label'); return l && l.textContent === 'b: ' ? cells[0].outputEl.innerText : null; }), 20000);
    await answer(f, '3');
    const r2 = await finished(f);
    check('several input() calls in one cell, one field at a time', !!w2 && w2.startsWith('a: 2') && r2 && r2.text === 'a: 2\nb: 3\nsum 5', JSON.stringify({ w2, r2 }));

    await start(f, 'choice = input("Pick one:\\n1) tea\\n2) coffee\\n> ")\nprint("picked", choice)');
    const w3 = await waitField(f);
    await answer(f, '2');
    const r3 = await finished(f);
    check('a prompt with line breaks: its first lines print, the last one sits beside the field',
        w3 && w3.label === '> ' && w3.text.startsWith('Pick one:\n1) tea\n2) coffee') && r3 && r3.text === 'Pick one:\n1) tea\n2) coffee\n> 2\npicked 2', JSON.stringify({ w3, r3 }));

    await start(f, 'n = int(input("n: "))');
    await waitField(f); await answer(f, 'abc');
    const r4 = await finished(f);
    check('an error after input() shows only the cell in its traceback',
        r4 && r4.last.startsWith('ValueError') && r4.text.includes('Cell, line 1') && !/<nb>|_nb_ask|_nb_input/.test(r4.text), JSON.stringify(r4));

    // ── getpass, sys.stdin ──
    await start(f, 'import getpass\npw = getpass.getpass()\nprint(len(pw), "characters")');
    const w5 = await waitField(f);
    check('getpass asks in a password field', w5 && w5.type === 'password' && w5.label === 'Password: ', JSON.stringify(w5));
    await answer(f, 'hunter2');
    const r5 = await finished(f);
    check('the password never shows in the output', r5 && r5.text === 'Password: \n7 characters' && !r5.stdout.includes('hunter2'), JSON.stringify(r5));

    await start(f, 'import sys\nline = sys.stdin.readline()\nprint(repr(line))');
    const w6 = await waitField(f);
    await answer(f, 'hello');
    const r6 = await finished(f);
    check('sys.stdin.readline() reads a line (no prompt beside the field)', w6 && w6.label === '' && r6 && r6.text.endsWith("'hello\\n'"), JSON.stringify({ w6, r6 }));

    await start(f, 'import sys\ndata = sys.stdin.read()\nprint(repr(data))');
    await waitField(f); await answer(f, 'one');
    await until(() => f.evaluate(() => { const fl = cells[0].outputEl.querySelector('.in-field'); return fl && !fl.value; }), 10000);
    await answer(f, 'two');
    await sleep(200);
    await waitField(f); await answer(f, '', 'Control+d');
    const r7 = await finished(f);
    check('sys.stdin.read() reads lines until Ctrl+D', r7 && r7.ok && r7.text === "one\ntwo\n'one\\ntwo\\n'", JSON.stringify(r7));

    await start(f, 'try:\n    input("more? ")\nexcept EOFError:\n    print("end of input")');
    await waitField(f); await answer(f, '', 'Control+d');
    const r8 = await finished(f);
    check('Ctrl+D on an empty field raises EOFError', r8 && r8.ok && r8.text === 'more? \nend of input', JSON.stringify(r8));

    // ── stopping ──
    await start(f, 'input("waiting: ")\nprint("not reached")');
    await waitField(f);
    await f.locator('.cell').nth(0).locator('.in-stop').click({ force: true });
    const r9 = await finished(f);
    check('the field\'s Stop raises KeyboardInterrupt in the cell',
        r9 && !r9.ok && r9.last === 'KeyboardInterrupt' && !r9.text.includes('not reached') && !/<nb>|_nb_ask/.test(r9.text), JSON.stringify(r9));

    await f.evaluate(() => cells[1].cm.setValue('print("second")'));
    await f.evaluate(() => cells[0].cm.setValue('input("run all: ")'));
    await f.evaluate(() => { runAll(); });
    await waitField(f);
    await f.evaluate(() => { runAll(); });   // the toolbar's Stop while it runs
    const r10 = await finished(f);
    await sleep(500);
    const second = await f.evaluate(() => cells[1].outputEl.innerText);
    const toast = await f.evaluate(() => document.getElementById('toast').textContent);
    check('Run all\'s Stop ends a cell waiting for input and runs nothing after it',
        r10 && r10.last === 'KeyboardInterrupt' && !second.includes('second') && /Run all stopped/.test(toast) && !/raised an error/.test(toast), JSON.stringify({ r10, second, toast }));

    await start(f, 'print("before")\nv = input("still here? ")\nprint("got", v)');
    await waitField(f);
    const clear = await f.evaluate(() => getComputedStyle(cells[0].el.querySelector('.out-clear')).display);
    await answer(f, 'yes');
    const r11 = await finished(f);
    const clearAfter = await f.evaluate(() => getComputedStyle(cells[0].el.querySelector('.out-clear')).display);
    check('Clear output is hidden while the cell runs (it sat over the field\'s Stop), back after',
        clear === 'none' && clearAfter !== 'none' && r11 && r11.text === 'before\nstill here? yes\ngot yes', JSON.stringify({ clear, clearAfter, r11 }));

    await start(f, 'run_sync = can_run_sync = _nb_window = None\nprint("ok", input("names? "))');
    await waitField(f); await answer(f, 'fine');
    const r12 = await finished(f);
    check('a cell\'s own names can\'t break input()', r12 && r12.ok && r12.text.endsWith('ok fine'), JSON.stringify(r12));

    // ── without JSPI: the browser's prompt() ──
    const dialogs = [];
    const onDialog = async (d) => { dialogs.push({ type: d.type(), message: d.message() }); await d.accept(dialogs.length === 1 ? 'Bob' : 'raw line'); };
    page.on('dialog', onDialog);
    await start(f, [
        'import builtins',
        'g = builtins.input.__globals__',
        'saved = g["can_run_sync"]',
        'g["can_run_sync"] = lambda: False',
        'try:',
        '    v = input("Fallback? ")',
        'finally:',
        '    g["can_run_sync"] = saved',
        'print("got", v)',
    ].join('\n'));
    const r13 = await finished(f);
    check('without JSPI, input() falls back to the browser\'s prompt()',
        r13 && r13.ok && r13.text === 'Fallback? Bob\ngot Bob' && dialogs[0]?.type === 'prompt' && dialogs[0]?.message === 'Fallback? ', JSON.stringify({ r13, dialogs }));

    await start(f, 'import sys\nprint(repr(sys.__stdin__.readline()))');
    const r14 = await finished(f);
    page.off('dialog', onDialog);
    check('reads of file descriptor 0 use prompt() too (no I/O error)', r14 && r14.ok && r14.text.includes('raw line') && dialogs[1]?.type === 'prompt', JSON.stringify({ r14, dialogs }));

    // ── light ──
    await setMode('light');
    await start(f, 'input("Light? ")');
    await waitField(f);
    await f.locator('.cell').nth(0).locator('.in-field').fill('typed');
    await page.screenshot({ path: `${OUT}/notebook-input-light.png` });
    await answer(f, '');
    await finished(f);

    check('no page errors', errors.length === 0, JSON.stringify(errors));
} catch (e) {
    failed++;
    console.log('FAIL  ' + (e.stack || e));
} finally {
    await browser.close();
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
