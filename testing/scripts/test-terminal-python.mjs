// Python in the Terminal (/bin/python.run + /usr/lib/py/terminal-worker.js): `python` opens a
// REPL in the same terminal (not the Python app), and scripts, -c, input(), Ctrl+C, file sync
// and redirects work. Needs network access to cdn.jsdelivr.net (Pyodide).
// Usage: node testing/scripts/test-terminal-python.mjs [baseUrl]   (default http://localhost:8090)
import { chromium } from 'playwright';

const BASE = process.argv[2] || process.env.BASE_URL || 'http://localhost:8090';
const LOAD_TIMEOUT = 120000;

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
const errors = [];
page.on('pageerror', (err) => errors.push(err.message));

await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });

// Test files.
await page.evaluate(() => {
  const fs = window.platform.host.getFS();
  const dir = '/home/user1/pytest';
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  for (const name of fs.readdirSync(dir)) fs.unlinkSync(`${dir}/${name}`);
  fs.writeFileSync(`${dir}/data.txt`, 'hello\n');
  fs.writeFileSync(`${dir}/script.py`, [
    'import sys',
    'print("args", sys.argv[1:], __name__)',
    'with open("out.txt", "w") as f:',
    '    f.write("written by script")',
  ].join('\n'));
  fs.writeFileSync(`${dir}/ask.py`, 'n = input("Number? ")\nprint("double", int(n) * 2)\n');
  fs.writeFileSync(`${dir}/bad.py`, 'print(undefined_name)\n');
  try { fs.unlinkSync('/etc/py-test.txt'); } catch (_) { /* not there */ }
});

const windowsBefore = await page.evaluate(() => document.querySelectorAll('.window').length);
await page.evaluate(() => window.platform.host.callCommand('ui.terminal'));
let term = null;
for (let i = 0; i < 50 && !term; i++) {
  for (const frame of page.frames()) {
    if (await frame.locator('#tab-bar').count().catch(() => 0)) { term = frame; break; }
  }
  if (!term) await page.waitForTimeout(200);
}
check('terminal opens', !!term);
// Wait for the first shell prompt: the startup banner moves the cursor while it draws.
await term.waitForFunction(() => {
  const s = window.__terminalApp && window.__terminalApp.sessions[0];
  if (!s || s.busy) return false;
  const buf = s.terminal.buffer.active;
  return buf.getLine(buf.baseY + buf.cursorY).translateToString(true).trim().endsWith('$');
}, null, { timeout: 20000 });
await page.waitForTimeout(300);
await term.locator('.terminal-pane').first().click({ force: true });

const lines = () => term.evaluate(() => {
  const s = window.__terminalApp.sessions.find((x) => x.tabEl.classList.contains('active'));
  const buf = s.terminal.buffer.active;
  const out = [];
  for (let i = 0; i < buf.length; i++) out.push(buf.getLine(i).translateToString(true).replace(/\s+$/, ''));
  return { out, row: buf.baseY + buf.cursorY, col: buf.cursorX };
});
const cursorLine = async () => { const { out, row } = await lines(); return out[row]; };

const type = async (text) => { for (const ch of text) await page.keyboard.type(ch, { delay: 5 }); };

// Puts an xterm marker on the cursor line: unlike a row number, it follows its line when
// the 1000-line scrollback is full and old lines are dropped.
const mark = () => term.evaluate(() => {
  const s = window.__terminalApp.sessions.find((x) => x.tabEl.classList.contains('active'));
  if (window.__testMark) window.__testMark.dispose();
  window.__testMark = s.terminal.registerMarker(0);
});
const markedLines = async () => {
  const { out } = await lines();
  const line = await term.evaluate(() => (window.__testMark && !window.__testMark.isDisposed ? window.__testMark.line : 0));
  return out.slice(Math.max(0, line));
};

// Types a line (Enter unless `enter: false`, or presses `press`) and waits for `expect` on the
// lines from the cursor line before typing (or from an earlier `mark()` with `marked: true`).
async function run(cmd, expect, { timeout = 15000, enter = true, press = '', marked = false } = {}) {
  if (!marked) await mark();
  await type(cmd);
  if (press) await page.keyboard.press(press);
  else if (enter) await page.keyboard.press('Enter');
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const after = await markedLines();
    const found = typeof expect === 'function' ? expect(after) : after.some((l) => l.includes(expect));
    if (found) return { ok: true, after };
    await page.waitForTimeout(100);
  }
  return { ok: false, after: await markedLines() };
}
const tail = (r) => r.after.filter((l) => l.trim()).slice(-6).join(' | ');
// Lines are compared without trailing spaces, so the prompt ">>> " reads ">>>".
const promptReady = (after) => (after.filter((l) => l.length).pop() || '') === '>>>';
const shellReady = (after) => /\$ ?$/.test(after.filter((l) => l.length).pop() || '');
const vfsRead = (p) => page.evaluate((path) => {
  try { return window.platform.host.getFS().readFileSync(path, 'utf8'); } catch (_) { return null; }
}, p);

let r = await run('cd /home/user1/pytest', shellReady);
check('cd into the test folder', r.ok, tail(r));

// ---- REPL ------------------------------------------------------------------------------
r = await run('python', promptReady, { timeout: LOAD_TIMEOUT });
check('python opens a REPL in the terminal', r.ok, tail(r));
check('banner names Python 3.12 and Pyodide', r.after.some((l) => /^Python 3\.12\.\d+ \(Pyodide 0\.26\.4\)/.test(l)), JSON.stringify(r.after.slice(0, 4)));
check('no "Loading Python" line left behind', !r.after.some((l) => l.includes('Loading Python')), tail(r));
const windowsNow = await page.evaluate(() => document.querySelectorAll('.window').length);
check('no Python app window opened', windowsNow === windowsBefore + 1, `${windowsBefore} → ${windowsNow}`);

r = await run('1+1', (a) => a.includes('2'));
check('expression value is shown', r.ok, tail(r));

r = await run('def sq(x):', (a) => (a.filter((l) => l.length).pop() || '') === '...');
check('a block continues with "... " and indents', r.ok && (await lines()).col === 8, `${tail(r)} col ${(await lines()).col}`);
await run('return x*x', (a) => a.filter((l) => l.startsWith('... ')).length >= 1);
r = await run('', promptReady);
r = await run('sq(7)', (a) => a.includes('49'));
check('function defined over several lines works', r.ok, tail(r));

r = await run('print("hi there")', (a) => a.includes('hi there'));
check('print writes to the terminal', r.ok, tail(r));

r = await run('name = input("Name: ")', (a) => a.some((l) => l.startsWith('Name:')));
check('input() asks in the terminal', r.ok, tail(r));
await run('Ada', promptReady);
r = await run('name.upper()', (a) => a.includes("'ADA'"));
check('input() returns the typed line', r.ok, tail(r));

r = await run('1/0', (a) => a.some((l) => l.includes('ZeroDivisionError: division by zero')));
check('exceptions print a traceback', r.ok, tail(r));
check('traceback hides the REPL internals', !r.after.some((l) => l.includes('<wos>') || l.includes('_pyodide')), tail(r));

r = await run('abc', (a) => a.some((l) => l.includes('KeyboardInterrupt')), { press: 'Control+C', timeout: 3000 });
check('Ctrl+C at the prompt clears the line', r.ok && (await cursorLine()) === '>>>', tail(r));

// ---- files -----------------------------------------------------------------------------
r = await run('open("data.txt").read()', (a) => a.includes("'hello\\n'"));
check('Python reads files from the terminal folder', r.ok, tail(r));
r = await run('import os; os.getcwd()', (a) => a.includes("'/home/user1/pytest'"));
check('Python works in the terminal folder', r.ok, tail(r));
r = await run('open("made.txt", "w").write("from python")', (a) => a.includes('11'));
check('writing a file in Python', r.ok, tail(r));
check('the file reaches the vfs', (await vfsRead('/home/user1/pytest/made.txt')) === 'from python');
await page.evaluate(() => window.platform.host.getFS().writeFileSync('/home/user1/pytest/later.txt', 'new'));
r = await run('open("later.txt").read()', (a) => a.includes("'new'"));
check('files changed outside Python reach it', r.ok, tail(r));
r = await run('os.remove("later.txt")', promptReady);
await page.waitForTimeout(200);
check('a file removed in Python is removed from the vfs', (await vfsRead('/home/user1/pytest/later.txt')) === null);

// ---- editing ---------------------------------------------------------------------------
await run('import math', promptReady);
await type('math.sq');
await page.keyboard.press('Tab');
let completed = '';
for (let i = 0; i < 30; i++) {
  completed = await cursorLine();
  if (completed.includes('math.sqrt(')) break;
  await page.waitForTimeout(100);
}
check('Tab completes names', completed.includes('math.sqrt('), completed);
r = await run('16)', (a) => a.includes('4.0'));
check('the completed call runs', r.ok, tail(r));
await page.keyboard.press('ArrowUp');
await page.waitForTimeout(200);
const recalled = await cursorLine();
check('Up recalls the last line', recalled.includes('math.sqrt(16)'), recalled);
await page.keyboard.press('Control+U');

await mark();
await term.evaluate(() => {
  const s = window.__terminalApp.sessions.find((x) => x.tabEl.classList.contains('active'));
  s.terminal.paste('def f():\n    return 20\n\nprint("pasted", f() + 1)\n');
});
r = await run('', (a) => a.some((l) => l.includes('pasted 21')), { enter: false, marked: true });
check('a pasted block with a blank line runs as one', r.ok, tail(r));

// A line longer than the terminal is wide: edit in the middle of it and run it.
const long = 'a'.repeat(150);
await mark();
await type(`len("${long}")`);
for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
await type('b');
await page.keyboard.press('Home');
await page.keyboard.press('End');
r = await run('', (a) => a.includes('151'), { marked: true });
check('editing inside a wrapped line', r.ok, tail(r));
const joined = r.after.join('');
check('the wrapped line is drawn once, without leftovers', joined.split('len("').length === 2 && joined.includes(`${'a'.repeat(149)}ba")`), joined.slice(0, 220));

await run('for i in range(30000): print(i)', (a) => (a.filter((l) => l.length).pop() || '') === '...');
r = await run('', (a) => a.includes('29999') && promptReady(a), { timeout: 60000 });
check('a print loop of 30000 lines finishes', r.ok, tail(r));

r = await run('import numpy as np; int(np.arange(5).sum())', (a) => a.includes('10'), { timeout: LOAD_TIMEOUT });
check('import numpy loads the package', r.ok, tail(r));
check('the package load is reported', r.after.some((l) => /Loading .*numpy/.test(l) || /Loaded .*numpy/.test(l)), tail(r));
await page.screenshot({ path: 'testing/screenshots/terminal-python-repl.png' });

// ---- Ctrl+C while running --------------------------------------------------------------
await run('while True: pass', (a) => (a.filter((l) => l.length).pop() || '') === '...');
await page.keyboard.press('Enter');
await page.waitForTimeout(1500);
r = await run('', (a) => a.some((l) => l.includes('Python restarted')) && promptReady(a), { press: 'Control+C', timeout: LOAD_TIMEOUT });
check('Ctrl+C stops a running loop and restarts Python', r.ok, tail(r));
r = await run('1+2', (a) => a.includes('3'));
check('the restarted REPL works', r.ok, tail(r));

r = await run('exit()', shellReady);
check('exit() returns to the shell', r.ok, tail(r));
r = await run('echo back', (a) => a.includes('back'));
check('the shell takes input again', r.ok, tail(r));

// ---- scripts ---------------------------------------------------------------------------
r = await run('python script.py one two', (a) => a.some((l) => l.includes("args ['one', 'two'] __main__")) && shellReady(a), { timeout: LOAD_TIMEOUT });
check('python script.py runs in the terminal with sys.argv', r.ok, tail(r));
check('the script\'s file reaches the vfs', (await vfsRead('/home/user1/pytest/out.txt')) === 'written by script');

r = await run('python -c "print(6*7)"', (a) => a.includes('42') && shellReady(a), { timeout: LOAD_TIMEOUT });
check('python -c', r.ok, tail(r));

r = await run('python ask.py', (a) => a.some((l) => l.startsWith('Number?')), { timeout: LOAD_TIMEOUT });
check('a script\'s input() asks in the terminal', r.ok, tail(r));
r = await run('21', (a) => a.some((l) => l.includes('double 42')) && shellReady(a));
check('the script gets the answer', r.ok, tail(r));

r = await run('python bad.py', (a) => a.some((l) => l.includes('NameError')) && shellReady(a), { timeout: LOAD_TIMEOUT });
check('a script error prints a traceback', r.ok, tail(r));
check('the traceback names the script', r.after.some((l) => l.includes('File "/home/user1/pytest/bad.py", line 1')), tail(r));

r = await run('python -c "print(\'x\' * 3)" > red.txt', shellReady, { timeout: LOAD_TIMEOUT });
await page.waitForTimeout(300);
check('output redirects to a file without the loading line', (await vfsRead('/home/user1/pytest/red.txt')) === 'xxx\n', JSON.stringify(await vfsRead('/home/user1/pytest/red.txt')));

await page.evaluate(() => window.platform.host.getFS().writeFileSync('/home/user1/pytest/data.json', '{"a":1}'));
r = await run('python -m json.tool data.json', (a) => a.some((l) => l.includes('"a": 1')) && shellReady(a), { timeout: LOAD_TIMEOUT });
check('python -m runs a standard-library module', r.ok, tail(r));

r = await run('python -V', (a) => a.includes('Python 3.12.1') && shellReady(a));
check('python -V', r.ok, tail(r));

r = await run('python nope.py', (a) => a.some((l) => l.includes("can't open file '/home/user1/pytest/nope.py'")) && shellReady(a));
check('a missing script is reported', r.ok, tail(r));

// System folders are never written back.
await run('cd /etc', shellReady);
r = await run('python -c "open(\'/etc/py-test.txt\', \'w\').write(\'1\')"', (a) => a.some((l) => l.includes('not saved (system folder)')) && shellReady(a), { timeout: LOAD_TIMEOUT });
check('a write into a system folder is refused', r.ok, tail(r));
check('nothing was written to /etc', (await vfsRead('/etc/py-test.txt')) === null);

await page.screenshot({ path: 'testing/screenshots/terminal-python.png' });

// A new tab: what's typed while its banner draws runs once the prompt shows, and the banner
// isn't drawn over (it used to move the cursor for 2.5 s after the prompt appeared).
await term.locator('#new-tab').click({ force: true });
await page.waitForTimeout(150);
await term.locator('.terminal-pane:not([hidden]), .terminal-pane.active').last().click({ force: true }).catch(() => {});
await type('echo typed-early');
await page.keyboard.press('Enter');
let early = [];
for (let i = 0; i < 60; i++) {
  early = (await lines()).out;
  if (early.includes('typed-early')) break;
  await page.waitForTimeout(100);
}
check('keys typed while the banner draws run after the prompt', early.includes('typed-early'), early.filter((l) => l).slice(-4).join(' | '));
check('the banner is intact', early.some((l) => l.includes('Tech Focus: Microservices, CLI')) && early.some((l) => l.startsWith('Type help to get available commands.')) && early.some((l) => /\$ echo typed-early$/.test(l)), early.filter((l) => l).slice(0, 12).join(' | '));
check('no page errors', errors.length === 0, errors.join(' | '));

await browser.close();
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
