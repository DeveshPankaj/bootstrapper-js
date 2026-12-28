// ESP Workbench (docs/public/mount/opt/apps/esp-workbench) end to end, with fake hardware
// (testing/scripts/lib/fake-esp-devices.js: an ESP32-C3 on a CP2102, an ESP-SDR, an RTL-SDR):
//   - Flash: choose the port, Identify (chip, MAC, flash size), install MicroPython (esptool-js
//     against the fake ROM and stub: erase, compressed write, MD5 verify, hard reset), the board
//     boots MicroPython; an ESP-IDF build's flasher_args.json (file rows, badges, an overlap
//     warning), Back up flash (2 MB, MD5 checked), Erase flash;
//   - Console: the boot banner, a line sent to the REPL and its answer, Save log;
//   - MicroPython: read the board, create the project, Sync (SHA-256 on both sides), Run with
//     output and an error, Stop (Ctrl-C) a loop, Download, Delete; project files renamed and deleted
//     (button, Delete key, right-click); the file beside the list (a click shows it, highlighted;
//     edit, Enter indents, ⌘S, Run saves first, Revert, changes on disk, a binary file's note,
//     double click → Notepad); Examples: chip-aware settings
//     rewriting their lines (and refused when out of range), Run on board, Make it main.py, Add to
//     project, search, settings saved without passwords;
//   - Radio: ESP-SDR with Bluetooth LE adverts in the snapshots (decoded, in Heard, spectrum drawn),
//     RTL-SDR with ADS-B (KLM1023, a position) and an EV1527 remote at 433.92 MHz;
//   - Packets: rows, a display filter (valid / invalid), the details tree and hex highlight,
//     Endpoints, Save as pcapng and open it again (the same rows);
//   - Several boards at once in panes; Devices: a MicroPython board scanning (trackers, readings,
//     names, makers), kinds, search, details, a tracker alert, Mine, export, Show packets;
//   - Over Wi-Fi (a fake WebREPL board): the form's defaults and checks, an unreachable board and a
//     wrong password, then Read board, Sync (with another client knocking), Run, Stop, the Console
//     (its note about the knocks), Flash refusing, a soft reset
//     hanging up and Open logging in again; the address saved, never the password;
//   - unplugging; screenshots in dark and light; no page errors.
// Screenshots: testing/screenshots/esp-workbench/
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-esp-workbench.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { waitForFileDialog, chooseInFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/esp-workbench';
const HOME = '/home/user1';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
await context.addInitScript({ path: 'testing/scripts/lib/fake-esp-devices.js' });
const page = await context.newPage();
const errors = [];
let dialogAnswer = null; // null: dismiss; true: accept; a string: accept with it (prompt)
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', (d) => { if (dialogAnswer === null) d.dismiss().catch(() => {}); else d.accept(typeof dialogAnswer === 'string' ? dialogAnswer : undefined).catch(() => {}); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

check('the app installs from the registry', await ensureApp(page, 'esp-workbench', 'ui.esp-workbench'));
await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
const frameWith = (sel, timeout = 20000) => until(async () => {
  for (const f of page.frames()) if (await f.locator(sel).count().catch(() => 0)) return f;
  return null;
}, timeout);
let app = await frameWith('.ew-app');
check('the window opens', !!app);
const $ = (sel) => app.locator(sel).first();
const click = (sel) => $(sel).click({ force: true });
const text = (sel) => $(sel).textContent().catch(() => '');
const tab = async (id) => { await click(`[data-tab=${id}]`); await sleep(200); };
const fake = (fn, arg) => page.evaluate(fn, arg);
const shot = async (name) => { await sleep(350); await page.screenshot({ path: `${OUT}/${name}.png` }); };
const flashLog = () => text('[data-role=flash-log]');
const consoleText = () => app.evaluate(() => new TextDecoder().decode(window.__espWorkbench.ctx.device.console.history()));
const vfs = (fn, arg) => page.evaluate(fn, arg);
const L_parse = (key) => { const [view, dev] = String(key).split('@'); return { view, dev }; };

// ── Flash ────────────────────────────────────────────────────────────────────────────────────
check('it opens on the serial console', await until(async () => (await app.locator('[data-pane=console]:not([hidden])').count()) === 1, 8000));
await tab('flash');
check('without a device the Flash button is off', await $('[data-action=flash]').isDisabled());
await shot('flash-empty-dark');
await fake(() => { window.__fakeEsp.next = { firmware: 'blank' }; });
await click('[data-action=choose-device]');
check('choosing a port names the adapter', await until(async () => /CP210x/.test(await text('.ew-device'))), await text('.ew-device'));
await click('[data-action=identify]');
const info = await until(async () => { const t = await text('[data-role=chip-info]'); return /ESP32-C3/.test(t) && /2MB/.test(t) ? t : null; }, 30000);
check('Identify reads the chip, its MAC and flash size', info && /a0:b7:0b:2b:55:12/.test(info), info || (await flashLog()).slice(-400));
check('the toolbar shows the chip', /ESP32-C3/.test(await text('[data-status=chip]')));
check('the MicroPython build follows the chip', /MicroPython 1\.29\.0 for the ESP32-C3/.test(await text('.ew-side')));
await click('[data-action=flash]');
const done = await until(async () => /Done: 1 file/.test(await flashLog()), 120000);
check('MicroPython installs: erase, write, verify', done, (await flashLog()).slice(-600));
await until(() => fake(() => window.__fakeEsp.log.lastIndexOf('boot firmware') > window.__fakeEsp.log.indexOf('cmd 0xd0')), 8000);
const flashState = await fake(async () => {
  const d = window.__fakeEsp.devices[0];
  const img = new Uint8Array(await (await fetch('/public/vendor/micropython/1.29.0/ESP32_GENERIC_C3.bin')).arrayBuffer());
  let same = true;
  for (let i = 0; i < img.length; i++) if (d.flash[i] !== img[i]) { same = false; break; }
  return { same, erased: window.__fakeEsp.log.includes('cmd 0xd0'), stub: window.__fakeEsp.log.some((l) => l === 'cmd 0x12' || l === 'cmd 0x13'), booted: window.__fakeEsp.log.lastIndexOf('boot firmware') > window.__fakeEsp.log.indexOf('cmd 0xd0'), mode: d.mode };
});
check('the fake flash holds the vendored image byte for byte', flashState.same, JSON.stringify(flashState));
check('it erased first and the board restarted into MicroPython', flashState.erased && flashState.booted && flashState.mode === 'micropython', JSON.stringify(flashState));
check('the boot banner reaches the Console', await until(async () => /MicroPython v1\.29\.0/.test(await consoleText()), 8000));
await shot('flash-done-dark');

// ── Console ──────────────────────────────────────────────────────────────────────────────────
await tab('console');
check('the terminal (or its text fallback) is up', await until(async () => (await app.locator('.ew-term .xterm').count()) || (await app.locator('[data-role=console-text]').count()), 15000));
check('the console says the port is open', /Open at 115,200 baud/.test(await text('[data-status=console]')), await text('[data-status=console]'));
await $('[data-role=send-line]').fill('print("hi from the fake")');
await $('[data-role=send-line]').press('Enter');
check('a line goes to the REPL and its answer comes back', await until(async () => /\r?\nhi from the fake\r?\n>>> /.test(await consoleText()), 5000), (await consoleText()).slice(-200));
await shot('console-dark');
await click('[data-action=save-log]');
if (await waitForFileDialog(page)) await chooseInFileDialog(page, `${HOME}/serial-test.log`);
check('Save log writes the text without escapes', await until(() => vfs((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) && /hi from the fake/.test(fs.readFileSync(p, 'utf8')) && !/\x1b/.test(fs.readFileSync(p, 'utf8')); }, `${HOME}/serial-test.log`), 5000));

// ── MicroPython ──────────────────────────────────────────────────────────────────────────────
await tab('upy');
await click('[data-action=connect]');
const upInfo = await until(async () => { const t = await text('[data-role=upy-info]'); return /1\.29\.0/.test(t) ? t : null; }, 20000);
check('Read board shows MicroPython and the storage', upInfo && /free of/.test(upInfo), upInfo);
check('the board files are listed', /boot\.py/.test(await text('[data-role=board-files]')));
const project = await app.evaluate(() => window.__espWorkbench.ctx.readState().upy?.project || '/home/user1/micropython/project');
await vfs((p) => { const fs = window.platform.host.getFS(); const rm = (x) => { if (!fs.existsSync(x)) return; if (fs.statSync(x).isDirectory()) { for (const n of fs.readdirSync(x)) rm(`${x}/${n}`); fs.rmdirSync(x); } else fs.unlinkSync(x); }; rm(p); }, project);
await sleep(2300);
await click('[data-action=create-project]');
check('Create makes the project with a main.py', await until(async () => /main\.py/.test(await text('[data-role=project-files]')), 5000));
await vfs((p) => {
  const fs = window.platform.host.getFS();
  fs.writeFileSync(`${p}/test.py`, 'print("hello from test")\nraise ValueError("boom")\n');
  fs.mkdirSync(`${p}/lib`);
  fs.writeFileSync(`${p}/lib/util.py`, 'X = 1\n');
  fs.writeFileSync(`${p}/loop.py`, 'import time\nwhile True:\n    print("tick")\n    time.sleep(0.05)\n');
}, project);
await until(async () => /loop\.py/.test(await text('[data-role=project-files]')), 5000);
await click('[data-action=sync]');
const synced = await until(async () => { const t = await text('[data-role=upy-output]'); return /Synced: 4 files uploaded/.test(t) ? t : null; }, 30000);
check('Sync uploads every file', synced, (await text('[data-role=upy-output]')).slice(-300));
const boardFiles = await fake(() => { const d = window.__fakeEsp.devices[0]; return Object.fromEntries([...d.files].map(([k, v]) => [k, new TextDecoder().decode(v)])); });
check('the board has the same bytes, folders included', boardFiles['/lib/util.py'] === 'X = 1\n' && /hello from test/.test(boardFiles['/test.py'] || ''), JSON.stringify(Object.keys(boardFiles)));
check('every file is marked the same', (await app.locator('[data-role=project-files] .ew-badge.ok').count()) === 4);
await click('[data-action=sync]');
check('a second Sync uploads nothing', await until(async () => /already has every file/.test(await text('[data-role=upy-output]')), 20000));
await app.locator('[data-rel="test.py"]').click({ force: true });
await click('[data-action=run]');
const ran = await until(async () => { const t = await text('[data-role=upy-output]'); return /ValueError: boom/.test(t) ? t : null; }, 15000);
check('Run prints the output, then the error once', ran && /hello from test/.test(ran) && ran.slice(ran.lastIndexOf('▶ test.py')).split('ValueError: boom').length === 2, (await text('[data-role=upy-output]')).slice(-300));
await app.locator('[data-rel="loop.py"]').click({ force: true });
await click('[data-action=run]');
check('a loop streams its output', await until(async () => /tick 3/.test(await text('[data-role=upy-output]')), 8000));
await click('[data-action=stop]');
check('Stop interrupts it (Ctrl-C)', await until(async () => /Stopped\.|KeyboardInterrupt/.test(await text('[data-role=upy-output]')), 8000));
// The file beside the list: a click shows it there, to read and edit.
const pane = '[data-role=project-file]';
const editorValue = () => app.locator(`${pane} [data-role=file-editor]`).inputValue().catch(() => null);
const diskFile = (rel) => vfs(([p, r]) => { const fs = window.platform.host.getFS(); return fs.existsSync(`${p}/${r}`) ? fs.readFileSync(`${p}/${r}`, 'utf8') : null; }, [project, rel]);
const typeAtEnd = async (t) => {
  await app.locator(`${pane} [data-role=file-editor]`).evaluate((el) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
  await page.keyboard.type(t);
};
await app.locator('[data-rel="test.py"]').click({ force: true });
check('a click shows the file beside the list', await until(async () => (await $(pane).getAttribute('data-file')) === 'test.py' && (await editorValue()) === 'print("hello from test")\nraise ValueError("boom")\n', 5000), await editorValue());
check('…highlighted as Python', (await app.locator(`${pane} .ew-edit-hl .hl-k`).count()) >= 1 && (await app.locator(`${pane} .ew-edit-hl .hl-s`).count()) >= 2);
// The highlighted copy must line up with the textarea's text: same line height, same glyph widths
// (keywords bold or comments italic would drift). A long file: their scroll sizes match.
await vfs((p) => window.platform.host.getFS().writeFileSync(`${p}/long.py`, Array.from({ length: 300 }, (_, i) => `def f${i}(x):  # ${'comment '.repeat(12)}\n    return "${'s'.repeat(80)}" + str(${i}) if x else None`).join('\n')), project);
await until(async () => /long\.py/.test(await text('[data-role=project-files]')), 5000);
await app.locator('[data-rel="long.py"]').click({ force: true });
await until(async () => (await $(pane).getAttribute('data-file')) === 'long.py' && (await app.locator(`${pane} .ew-edit-hl .hl-k`).count()) > 100, 5000);
const geom = await app.locator(`${pane} [data-role=file-editor]`).evaluate((ta) => {
  const hl = ta.parentElement.querySelector('.ew-edit-hl');
  ta.scrollTop = 99999; ta.scrollLeft = 99999; ta.dispatchEvent(new Event('scroll'));
  // Chrome leaves a textarea's right padding out of its scrollWidth.
  return { ta: [ta.scrollWidth + parseFloat(getComputedStyle(ta).paddingRight), ta.scrollHeight], hl: [hl.offsetWidth, hl.offsetHeight], moved: hl.style.transform, gutter: ta.closest('.ew-edit').querySelector('.ew-edit-gutter > div').style.transform };
});
check('the highlighted text lines up with what is typed (a long file scrolls the same)', Math.abs(geom.ta[0] - geom.hl[0]) <= 1 && Math.abs(geom.ta[1] - geom.hl[1]) <= 1 && /translate\(-\d+/.test(geom.moved) && /translateY\(-\d+/.test(geom.gutter), JSON.stringify(geom));
await shot('micropython-file-dark');
await vfs((p) => window.platform.host.getFS().unlinkSync(`${p}/long.py`), project);
await vfs((p) => window.platform.host.getFS().writeFileSync(`${p}/pane.py`, 'print("one")\n'), project);
await until(async () => /pane\.py/.test(await text('[data-role=project-files]')), 5000);
await app.locator('[data-rel="pane.py"]').click({ force: true });
await until(async () => (await editorValue()) === 'print("one")\n', 5000);
await typeAtEnd('if True:\nprint("two")');
check('typing edits it; Enter after a colon indents', await until(async () => (await editorValue()) === 'print("one")\nif True:\n    print("two")', 3000), JSON.stringify(await editorValue()));
check('…marked Edited, in the list too', (await $('[data-status=file-edited]').count()) === 1 && (await app.locator('[data-rel="pane.py"] [data-status=edited]').count()) === 1);
check('…and nothing is saved yet', (await diskFile('pane.py')) === 'print("one")\n');
await page.keyboard.press('ControlOrMeta+s');
check('⌘S saves it', await until(async () => (await diskFile('pane.py')) === 'print("one")\nif True:\n    print("two")' && !(await $('[data-status=file-edited]').count()), 5000), JSON.stringify(await diskFile('pane.py')));
await typeAtEnd('\nprint("three")');
await click('[data-action=run]');
check('Run saves the edits first, and runs them', await until(async () => /three/.test(await text('[data-role=upy-output]')), 10000) && /print\("three"\)/.test(await diskFile('pane.py') || ''), (await text('[data-role=upy-output]')).slice(-200));
await until(async () => !(await $('[data-action=connect]').isDisabled()), 10000);
await typeAtEnd('\n# not wanted');
await until(async () => (await $('[data-action=revert-file]').count()) === 1, 3000);
await click('[data-action=revert-file]');
check('Revert goes back to the saved file', await until(async () => !/not wanted/.test(await editorValue() || '') && !(await $('[data-status=file-edited]').count()), 3000));
await vfs((p) => window.platform.host.getFS().writeFileSync(`${p}/pane.py`, 'print("changed elsewhere")\n'), project);
check('a change on disk shows (no edits pending)', await until(async () => (await editorValue()) === 'print("changed elsewhere")\n', 6000), await editorValue());
await vfs((p) => window.platform.host.getFS().writeFileSync(`${p}/data.bin`, window.Buffer.from([0, 1, 2, 255, 0])), project);
await until(async () => /data\.bin/.test(await text('[data-role=project-files]')), 5000);
await app.locator('[data-rel="data.bin"]').click({ force: true });
check('a binary file gets a note, not the editor', await until(async () => /isn’t a text file/.test(await text('[data-status=file-note]')), 5000), await text(pane));
const notepads = await page.locator('.window[data-name="ui.notepad"]').count();
await app.locator('[data-rel="pane.py"]').dblclick({ force: true });
check('a double click still opens Notepad', await until(async () => (await page.locator('.window[data-name="ui.notepad"]').count()) > notepads, 10000));
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.notepad"]').forEach((w) => w.remove()));
await vfs((p) => { const fs = window.platform.host.getFS(); fs.unlinkSync(`${p}/pane.py`); fs.unlinkSync(`${p}/data.bin`); }, project);
await app.locator('[data-rel="test.py"]').click({ force: true });
await shot('micropython-dark');
await vfs((p) => window.platform.host.getFS().unlinkSync(`${p}/test.py`), project);
await app.locator('[data-role=board-files] [data-path="/test.py"]').click({ force: true });
await click('[data-action=download]');
check('Download copies a board file into the project', await until(() => vfs((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(`${p}/test.py`) && /hello from test/.test(fs.readFileSync(`${p}/test.py`, 'utf8')); }, project), 15000));
await until(async () => !(await $('[data-action=connect]').isDisabled()), 10000);
await app.locator('[data-role=board-files] [data-path="/loop.py"]').click({ force: true });
dialogAnswer = true;
await click('[data-action=delete-board-file]');
check('Delete removes a board file', await until(() => fake(() => !window.__fakeEsp.devices[0].files.has('/loop.py')), 15000));
await until(async () => !/loop\.py/.test(await text('[data-role=board-files]')), 10000);
dialogAnswer = null;
// Project files: rename and delete (the board's copies are left alone).
const projHas = (rel) => vfs(([p, r]) => window.platform.host.getFS().existsSync(`${p}/${r}`), [project, rel]);
await app.locator('[data-rel="loop.py"]').click({ force: true });
dialogAnswer = 'loop2.py';
await click('[data-action=rename-local]');
check('Rename renames a project file', await until(async () => (await projHas('loop2.py')) && !(await projHas('loop.py')) && (await app.locator('[data-rel="loop2.py"].selected').count()) === 1, 5000));
dialogAnswer = true;
await click('[data-action=delete-local]');
check('Delete removes a project file', await until(async () => !(await projHas('loop2.py')) && !(await app.locator('[data-rel="loop2.py"]').count()), 5000));
await app.locator('[data-rel="lib/util.py"]').click({ force: true });
await $('[data-role=project-files]').focus();
await page.keyboard.press('Delete');
check('…with the Delete key too, and a folder it empties goes with it', await until(async () => !(await projHas('lib/util.py')) && !(await projHas('lib')), 5000));
await app.locator('[data-rel="test.py"]').click({ button: 'right', force: true });
const menuItem = page.locator('.contextmenu button', { hasText: /^Delete$/ });
check('right-click offers Edit, Run, Rename and Delete', await until(async () => (await menuItem.count()) === 1 && /Edit in Notepad[\s\S]*Run on Board[\s\S]*Rename…/.test(await page.locator('.contextmenu').first().textContent()), 5000));
await menuItem.click();
check('…and its Delete works', await until(async () => !(await projHas('test.py')), 5000));
dialogAnswer = null;
check('the board still has its copy', await fake(() => window.__fakeEsp.devices[0].files.has('/test.py')));

// ── MicroPython examples ─────────────────────────────────────────────────────────────────────
await click('[data-role=upy-view] [data-view=examples]');
const EXAMPLES = (await (await fetch(`${BASE}/public/mount/opt/apps/esp-workbench/examples/index.json`)).json()).examples.length;
check('Examples lists all of them', await until(async () => (await app.locator('[data-role=example-list] [data-example]').count()) === EXAMPLES, 5000));
check('an example for other chips is dimmed (touch: not the C3)', (await app.locator('[data-example=touch].off').count()) === 1);
await click('[data-role=example-list] [data-example=blink]');
const pinField = () => $('[data-role=example-settings] [data-setting=LED_PIN] input');
check('settings take the chip’s value (LED on GPIO8 for the C3)', await until(async () => (await pinField().inputValue()) === '8' && /for ESP32-C3/.test(await text('[data-setting=LED_PIN]')), 5000));
check('the code is shown, highlighted', (await app.locator('[data-role=example-code] .hl-k').count()) > 5 && /LED_PIN = \{/.test(await text('[data-role=example-code]')));
await pinField().fill('5');
check('changing a setting rewrites its line', await until(async () => /LED_PIN = 5$/.test(await text('[data-role=example-code] .changed')) && (await app.locator('[data-role=example-code] .changed').count()) === 1, 3000));
await $('[data-setting=PERIOD_MS] input').fill('7');
check('a value out of range is refused', await until(async () => /at least 50/.test(await text('[data-status=setting-error]')) && (await $('[data-action=example-run]').isDisabled()), 3000));
await $('[data-setting=PERIOD_MS] input').fill('400');
await until(async () => !(await $('[data-action=example-run]').isDisabled()), 3000);
await click('[data-action=example-run]');
check('Run on board streams its output', await until(async () => /▶ Blink[\s\S]*tick 3/.test(await text('[data-role=upy-output]')), 8000));
await $('[data-role=run-input] input').fill('hello board');
await $('[data-role=run-input] input').press('Enter');
check('the box under the output types to the running program (a line and a carriage return)', await until(async () => /got hello board/.test(await text('[data-role=upy-output]')), 5000)
  && await fake(() => window.__fakeEsp.log.includes('stdin hello board')));
await click('[data-action=stop]');
check('Stop ends it', await until(async () => /Stopped\./.test(await text('[data-role=upy-output]')), 8000));
const ranBlink = await fake(() => window.__fakeEsp.log.filter((l) => l.startsWith('exec # Blink')).length);
check('the board ran the example', ranBlink >= 1);
await until(async () => !(await $('[data-action=example-main]').isDisabled()), 8000);
dialogAnswer = true;
await click('[data-action=example-main]');
const mainPy = await until(() => fake(() => { const f = window.__fakeEsp.devices[0].files.get('/main.py'); const t = f && new TextDecoder().decode(f); return t && /^# Blink/.test(t) ? t : null; }), 15000);
check('Make it main.py saves it on the board, with its settings', mainPy && /^LED_PIN = 5$/m.test(mainPy) && /^PERIOD_MS = 400$/m.test(mainPy), (mainPy || '').slice(0, 120));
await until(async () => /Saved Blink as \/main\.py/.test(await text('[data-role=upy-output]')), 8000);
dialogAnswer = null;
await click('[data-action=example-add]');
check('Add to project copies it there and shows the project', await until(() => vfs((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(`${p}/blink.py`) && /^LED_PIN = 5$/m.test(fs.readFileSync(`${p}/blink.py`, 'utf8')); }, project), 5000)
  && await until(async () => (await app.locator('[data-rel="blink.py"].selected').count()) === 1, 5000));
// An example with more files (Mini OS: its minios/ package).
await click('[data-role=upy-view] [data-view=examples]');
await click('[data-role=example-list] [data-example=mini_os]');
check('Mini OS says it brings its files', await until(async () => /It brings 12 more files \(minios\/\)/.test(await text('[data-role=example-files]')), 3000));
await $('[data-role=example-files] summary').click({ force: true });
await shot('micropython-example-files');
await until(async () => !(await $('[data-action=example-run]').isDisabled()), 8000);
await click('[data-action=example-run]');
check('Run on board puts its files on the board first, then runs it', await until(async () => /↑ minios\/hid\.py[\s\S]*12 of its 12 files updated on the board\.[\s\S]*▶ Mini OS[\s\S]*Done\./.test(await text('[data-role=upy-output]')), 30000), (await text('[data-role=upy-output]')).slice(-300));
const pkgOnBoard = await fake(() => [...window.__fakeEsp.devices[0].files.keys()].filter((p) => p.startsWith('/minios/')).sort());
check('…all 12 of them, in /minios', pkgOnBoard.length === 12 && pkgOnBoard.includes('/minios/__init__.py') && pkgOnBoard.includes('/minios/app_system.py'), pkgOnBoard.join(' '));
await until(async () => !(await $('[data-action=example-run]').isDisabled()), 8000);
await click('[data-action=example-run]');
check('a second run sends none of them again', await until(async () => /The board has its 12 files already\.[\s\S]*▶ Mini OS[\s\S]*Done\.\s*$/.test(await text('[data-role=upy-output]')), 20000));
await until(async () => !(await $('[data-action=example-add]').isDisabled()), 8000);
await click('[data-action=example-add]');
check('Add to project copies the example and its files', await until(() => vfs((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(`${p}/mini_os.py`) && fs.existsSync(`${p}/minios/hid.py`) && fs.readdirSync(`${p}/minios`).length === 12; }, project), 5000)
  && await until(async () => (await app.locator('[data-rel="minios/ui.py"]').count()) === 1, 5000));
await click('[data-role=upy-view] [data-view=examples]');
await $('[data-role=example-search]').fill('beacon');
check('search narrows the list', await until(async () => (await app.locator('[data-role=example-list] [data-example]').count()) === 2, 3000));
await $('[data-role=example-search]').fill('');
await click('[data-role=example-list] [data-example=web_server]');
await $('[data-setting=WIFI_PASSWORD] input').fill('hunter22-secret');
await $('[data-setting=WIFI_SSID] input').fill('HomeNet');
check('a password goes into the code', await until(async () => /WIFI_PASSWORD = "hunter22-secret"/.test(await text('[data-role=example-code]')), 3000));
await sleep(800);
const savedUpy = await vfs((home) => window.platform.host.getFS().readFileSync(`${home}/.local/share/esp-workbench/state.json`, 'utf8'), HOME);
check('settings are kept, passwords never', /"HomeNet"/.test(savedUpy) && /"LED_PIN": "5"/.test(savedUpy) && !/hunter22/.test(savedUpy), savedUpy.slice(0, 200));
await click('[data-role=example-list] [data-example=ble_bthome_beacon]');
check('a Bluetooth example points to Devices', await until(async () => (await app.locator('[data-action=open-devices]').count()) === 1, 3000));
await click('[data-role=example-list] [data-example=deep_sleep]');
check('deep sleep warns first', await until(async () => /drop off USB/.test(await text('[data-role=example-warn]')), 3000));
await click('[data-role=example-list] [data-example=blink]');
await shot('micropython-examples-dark');
await click('[data-role=upy-view] [data-view=project]');

// ── Radio: ESP-SDR ───────────────────────────────────────────────────────────────────────────
await tab('radio');
await app.evaluate(() => {
  const W = window.__espWorkbench, B = W.load('ble'), S = W.load('espsdr');
  const ad = (structs) => Uint8Array.from(structs.flatMap((s) => [s.length, ...s]));
  const frame = B.build({ addr: 'c0:ff:ee:12:34:56', data: ad([[0x01, 0x06], [0x09, ...new TextEncoder().encode('Fake Tag')]]) });
  window.top.__fakeEsp.espsdrPayload = (n, rate, mhz) => {
    const iq = new Float32Array(2 * n);
    for (let i = 0; i < iq.length; i++) iq[i] = (Math.random() - 0.5) * 0.05;
    // Like the real C3: a DC offset at the centre, as strong as the signal.
    for (let i = 0; i < iq.length; i += 2) { iq[i] += 0.3; iq[i + 1] -= 0.2; }
    const ch = [37, 38, 39].find((c) => Math.abs(B.channelFreq(c) - mhz * 1e6) < rate / 2 - 1.2e6);
    if (ch != null) {
      const sig = B.modulate(B.airBits(frame, ch), Math.round(rate / 1e6), { amp: 0.5, fs: rate, freq: 30e3 + B.channelFreq(ch) - mhz * 1e6 });
      const at = 2 * (300 + Math.floor(Math.random() * 2000));
      for (let j = 0; j < sig.length && at + j < iq.length; j++) iq[at + j] += sig[j];
    }
    return S.encodeIQ(iq, 8);
  };
});
// The board chosen now runs MicroPython: Start says so and points to the ESP-SDR flasher.
await click('[data-action=start-radio]');
check('Start on a board without ESP-SDR points to its flasher', await until(async () => (await app.locator('[data-role=no-sdr] [data-action=open-sdr-flasher]').count()) === 1, 12000), (await text('[data-role=radio-log]')).slice(-200));
await until(async () => (await app.locator('[data-action=start-radio]:not([disabled])').count()) > 0, 5000);
await fake(() => { window.__fakeEsp.next = { firmware: 'espsdr' }; });
await click('[data-action=choose-device]');
await until(async () => (await fake(() => window.__fakeEsp.devices.length)) === 2, 5000);
await app.locator('[data-role=preset]').selectOption({ label: 'BLE advertising 38' });
await click('[data-action=start-radio]');
check('ESP-SDR opens and reports itself', await until(async () => /ESP-SDR on an ESP32-C3/.test(await text('[data-role=radio-info]')), 15000), await text('[data-role=radio-log]'));
check('the firmware version reads as revision, date and profile', /3ab3b65 · 2026-11-16 · esp32c3/.test(await text('[data-role=radio-info]')), await text('[data-role=radio-info]'));
check('the hint goes once ESP-SDR answers', (await app.locator('[data-role=no-sdr]').count()) === 0);
check('SYNC and FREQ are sent as the firmware reads them', await fake(() => { const l = window.__fakeEsp.log; return l.some((x) => /^sdr SYNC \d+$/.test(x)) && l.includes('sdr FREQ 2428') && !l.some((x) => /^sdr (SYNC|FREQ) .*[^\d ]/.test(x)); }), await fake(() => window.__fakeEsp.log.filter((x) => /^sdr (SYNC|FREQ)/.test(x)).slice(0, 4).join(' / ')));
check('8 MS/s isn’t offered, so it captures at 16 MS/s and says so', await fake(() => window.__fakeEsp.log.some((x) => /^sdr CAP16 \d+ 6$/.test(x))) && /16 MS\/s/.test(await text('[data-role=rate-note]')), await text('[data-role=rate-note]'));
check('BLE adverts are decoded into Heard', await until(async () => /Fake Tag/.test(await text('[data-role=heard]')), 20000), await text('[data-role=heard]'));
check('frames keep coming', await until(async () => /frames\/s/.test(await text('[data-status=radio]')) && !/ 0\.0 frames/.test(await text('[data-status=radio]')), 5000), await text('[data-status=radio]'));
const drawn = await app.evaluate(() => {
  const c = document.querySelector('[data-role=spectrum]'), g = c.getContext('2d'), d = g.getImageData(0, 0, c.width, c.height).data;
  let painted = 0;
  for (let i = 3; i < d.length; i += 16) if (d[i] > 0) painted++;
  const w = document.querySelector('[data-role=waterfall]'), wd = w.getContext('2d').getImageData(Math.floor(w.width / 2), 0, 1, 4).data;
  return { painted, fall: wd[3] };
});
check('the spectrum and waterfall are drawn', drawn.painted > 500 && drawn.fall === 255, JSON.stringify(drawn));
const box = await $('[data-role=spectrum]').boundingBox();
await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5);
check('hovering reads the frequency', await until(async () => /MHz/.test(await text('[data-role=readout]')), 3000), await text('[data-role=readout]'));
await shot('radio-espsdr-dark');
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await shot('radio-espsdr-light');
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await click('[data-action=stop-radio]');
check('Stop hands the radio back', await until(() => fake(() => window.__fakeEsp.log.includes('sdr RELEASE')), 8000));
await until(async () => (await app.locator('[data-action=start-radio]').count()) > 0, 5000);

// ── Packets ──────────────────────────────────────────────────────────────────────────────────
await tab('packets');
const total = await app.evaluate(() => window.__espWorkbench.ctx.capture.list.length);
check('the decoded adverts are in Packets', total > 0 && (await app.locator('.ew-prow.ble').count()) > 0, `total ${total}`);
await $('[data-role=filter]').fill('ble.name == "Fake Tag" && ble.crc_ok == true');
await sleep(400);
check('a valid filter turns green', await $('.ew-filter.valid').count() === 1);
check('the status counts what it shows', /Displayed: \d+/.test(await text('[data-status=packets]')), await text('[data-status=packets]'));
await $('[data-role=filter]').fill('ble.name ==');
await sleep(300);
check('an invalid filter turns red and says where', (await $('.ew-filter.invalid').count()) === 1 && /at \d+/.test(await text('[data-status=filter-error]')), await text('[data-status=filter-error]'));
await $('[data-role=filter]').fill('ble');
await sleep(400);
await app.locator('.ew-prow').first().click({ force: true });
check('the details tree shows the frame and the link layer', await until(async () => { const t = await text('[data-role=details]'); return /Frame \d+/.test(t) && /Bluetooth/.test(t) ? t : null; }, 3000), await text('[data-role=details]'));
await app.locator('[data-role=details] .ew-node').last().click({ force: true });
check('a node highlights its bytes', await until(async () => (await app.locator('[data-role=hex] .b.hl').count()) > 0, 3000));
await app.locator('[data-role=hex] .b').nth(5).click({ force: true });
check('a byte selects its node', (await app.locator('[data-role=details] .ew-node.selected').count()) === 1);
await shot('packets-dark');
await click('[data-view=endpoints]');
check('Endpoints lists the device with its name', await until(async () => /Fake Tag/.test(await text('[data-role=endpoints]')) && /c0:ff:ee:12:34:56/i.test(await text('[data-role=endpoints]')), 3000), (await text('[data-role=endpoints]')).slice(0, 300));
await shot('packets-endpoints-dark');
await app.locator('[data-role=endpoints] tbody tr').first().click({ force: true });
check('a click filters on that endpoint', /frame\.src == "c0:ff:ee:12:34:56"/i.test(await $('[data-role=filter]').inputValue()), await $('[data-role=filter]').inputValue());
await $('[data-role=filter]').fill('');
const shownBefore = await app.evaluate(() => window.__espWorkbench.ctx.capture.list.map((r) => `${r.proto}|${r.src}|${r.info}`).join('\n'));
await click('[data-action=save-capture]');
if (await waitForFileDialog(page)) await chooseInFileDialog(page, `${HOME}/esp-capture.pcapng`);
const saved = await until(() => vfs((p) => { const fs = window.platform.host.getFS(); if (!fs.existsSync(p)) return null; const b = fs.readFileSync(p); return [b[0], b[1], b[2], b[3], b.length]; }, `${HOME}/esp-capture.pcapng`), 5000);
check('Save writes a pcapng file', saved && saved[0] === 0x0a && saved[1] === 0x0d && saved[2] === 0x0d && saved[3] === 0x0a, JSON.stringify(saved));
dialogAnswer = true;
await click('[data-action=clear-capture]');
dialogAnswer = null;
check('Clear empties the list', await until(() => app.evaluate(() => window.__espWorkbench.ctx.capture.list.length === 0), 3000));
await app.evaluate((p) => window.__espWorkbench.ctx.openCapture(p), `${HOME}/esp-capture.pcapng`);
const reopened = await app.evaluate(() => window.__espWorkbench.ctx.capture.list.map((r) => `${r.proto}|${r.src}|${r.info}`).join('\n'));
check('opening it again gives the same rows', reopened === shownBefore && reopened.length > 0, `${reopened.split('\n').length} vs ${shownBefore.split('\n').length}`);

// ── Radio: RTL-SDR (ADS-B, then a remote) ────────────────────────────────────────────────────
await tab('radio');
await app.evaluate(() => {
  const W = window.__espWorkbench, A = W.load('adsb'), O = W.load('ook');
  W.ctx.loadRtl = async () => ({ RTL2832U_Provider: window.top.__fakeEsp.RtlProvider });
  const msgs = ['8D4840D6202CC371C32CE0576098', '8D40621D58C382D690C8AC2863A7', '8D40621D58C386435CC412692AD6', '8D485020994409940838175B284F'].map(A.fromHex);
  let k = 0, ook = null, pos = 0, gap = 0;
  window.top.__fakeEsp.rtlSamples = (n, rate, freq) => {
    const mag = new Float32Array(n);
    if (Math.abs(freq - 1090e6) < 1e6) for (let p = 0; p < 5; p++) mag.set(A.modulate(msgs[k++ % msgs.length], { amp: 0.6, pad: 0 }), 500 + p * 12000);
    if (Math.abs(freq - 433.92e6) < 1e6) {
      for (let i = 0; i < n; i++) {
        if (ook && pos < ook.length) { mag[i] = ook[pos++] * 0.5; continue; }
        if (gap > 0) { gap--; continue; }
        ook = O.modulateEv1527('101100111000111100001010', rate, { t: 350, repeats: 4, noise: 0 }); pos = 0; gap = Math.round(rate * 0.5);
      }
    }
    const out = new Uint8Array(2 * n);
    for (let i = 0; i < n; i++) {
      const ph = Math.random() * 2 * Math.PI, nI = (Math.random() - 0.5) * 0.04, nQ = (Math.random() - 0.5) * 0.04;
      out[2 * i] = Math.max(0, Math.min(255, Math.round(127.4 + 128 * (mag[i] * Math.cos(ph) + nI))));
      out[2 * i + 1] = Math.max(0, Math.min(255, Math.round(127.4 + 128 * (mag[i] * Math.sin(ph) + nQ))));
    }
    return out;
  };
});
await click('[data-source=rtl]');
await app.locator('[data-role=preset]').selectOption({ label: 'ADS-B aircraft, 1090 MHz' });
await click('[data-action=start-radio]');
check('RTL-SDR starts', await until(async () => /RTL-SDR/.test(await text('[data-role=radio-info]')), 10000));
const plane = await until(async () => { const t = await text('[data-role=heard]'); return /KLM1023/.test(t) ? t : null; }, 20000);
check('ADS-B: the callsign is heard', plane, await text('[data-role=heard]'));
check('ADS-B: a position from an even/odd pair', await until(async () => /52\.2\d\d/.test(await text('[data-role=heard]')), 10000), await text('[data-role=heard]'));
await shot('radio-adsb-dark');
await click('[data-action=stop-radio]');
await until(async () => (await app.locator('[data-action=start-radio]').count()) > 0, 5000);
check('the dongle is closed on Stop', await fake(() => window.__fakeEsp.log.includes('rtl close')));
await app.locator('[data-role=preset]').selectOption({ label: 'Remotes, 433.92 MHz' });
await click('[data-action=start-radio]');
const remote = await until(async () => { const t = await text('[data-role=heard]'); return /EV1527/.test(t) ? t : null; }, 20000);
check('OOK: the EV1527 remote is decoded', remote, await text('[data-role=heard]'));
await shot('radio-ook-dark');
await click('[data-action=stop-radio]');
await until(async () => (await app.locator('[data-action=start-radio]').count()) > 0, 5000);
await tab('packets');
await $('[data-role=filter]').fill('adsb.callsign == KLM1023 || ook.ev1527.key');
await sleep(400);
// The list is virtual: read the rows at the top, then scrolled to the end.
const rowsNow = () => app.evaluate(() => [...document.querySelectorAll('.ew-prow')].map((r) => r.children[4].textContent));
const mixed = await rowsNow();
await app.evaluate(() => { const l = document.querySelector('[data-role=packet-list]'); l.scrollTop = l.scrollHeight; });
await sleep(300);
mixed.push(...await rowsNow());
check('the filter finds ADS-B and OOK rows', mixed.includes('ADS-B') && mixed.includes('OOK') && mixed.every((p) => p === 'ADS-B' || p === 'OOK'), `${await text('[data-status=packets]')} ${JSON.stringify([...new Set(mixed)])}`);
await $('[data-role=filter]').fill('');

// ── Flash: a build folder, backup, erase ─────────────────────────────────────────────────────
await tab('flash');
await fake(() => { window.__fakeEsp.next = { firmware: 'blank' }; });
await click('[data-action=choose-device]');
await until(async () => (await fake(() => window.__fakeEsp.devices.length)) === 3, 5000);
const BUILD = `${HOME}/esp-build/build`;
await vfs(async (dir) => {
  const fs = window.platform.host.getFS();
  const img = new Uint8Array(await (await fetch('/public/vendor/micropython/1.29.0/ESP32_GENERIC_C3.bin')).arrayBuffer());
  let cur = ''; for (const part of `${dir}/bootloader`.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
  if (!fs.existsSync(`${dir}/partition_table`)) fs.mkdirSync(`${dir}/partition_table`);
  fs.writeFileSync(`${dir}/bootloader/bootloader.bin`, Buffer.from(img.slice(0, 0x5000)));
  fs.writeFileSync(`${dir}/partition_table/partition-table.bin`, Buffer.from(img.slice(0x8000, 0x9000)));
  fs.writeFileSync(`${dir}/micropython.bin`, Buffer.from(img.slice(0x10000)));
  fs.writeFileSync(`${dir}/flasher_args.json`, JSON.stringify({ flash_settings: { flash_mode: 'dio', flash_size: '2MB', flash_freq: '80m' }, flash_files: { '0x0': 'bootloader/bootloader.bin', '0x8000': 'partition_table/partition-table.bin', '0x10000': 'micropython.bin' }, extra_esptool_args: { after: 'hard_reset', before: 'default_reset', stub: true, chip: 'esp32c3' } }, null, 1));
}, BUILD);
await click('[data-source=files]');
await click('[data-action=open-build]');
if (await waitForFileDialog(page)) await chooseInFileDialog(page, `${BUILD}/flasher_args.json`);
const rows = await until(async () => { const t = await text('[data-role=files]'); return /micropython\.bin/.test(t) ? t : null; }, 5000);
check('flasher_args.json gives three files with their kinds', rows && /Bootloader/.test(rows) && /Partition table/.test(rows) && /App/.test(rows), rows);
const offsets = await app.locator('.ew-offset').evaluateAll((els) => els.map((e) => e.value));
check('…at their offsets', JSON.stringify(offsets) === JSON.stringify(['0x0', '0x8000', '0x10000']), JSON.stringify(offsets));
await app.locator('.ew-offset').nth(1).fill('0x1000');
check('an overlap is reported and Flash is off', await until(async () => /overlaps/.test(await text('[data-role=issues]')), 3000) && (await $('[data-action=flash]').isDisabled()), await text('[data-role=issues]'));
await app.locator('.ew-offset').nth(1).fill('0x8000');
await until(async () => !(await $('[data-action=flash]').isDisabled()), 3000);
await shot('flash-build-dark');
await click('[data-action=flash]');
check('the build flashes and verifies', await until(async () => /Done: 3 files/.test(await flashLog()), 120000), (await flashLog()).slice(-500));
const appSame = await fake(async () => {
  const d = window.__fakeEsp.devices[2];
  const img = new Uint8Array(await (await fetch('/public/vendor/micropython/1.29.0/ESP32_GENERIC_C3.bin')).arrayBuffer());
  for (let i = 0x8000; i < img.length; i++) { if (i >= 0x9000 && i < 0x10000) continue; if (d.flash[i] !== img[i]) return `differs at 0x${i.toString(16)}`; }
  return d.flash[0] === 0xe9 ? 'ok' : 'no bootloader';
});
check('the partition table and app are where the build said', appSame === 'ok', appSame);
await until(async () => !(await $('[data-action=backup]').isDisabled()), 10000);
await fake(() => { window.__fakeEsp.dropReadAt = 0x123456; }); // in the third 512 KB piece
await click('[data-action=backup]');
const backupDialog = await waitForFileDialog(page, 40000);
check('Back up asks where to save', backupDialog === 'save', String(backupDialog));
if (backupDialog) await chooseInFileDialog(page, `${HOME}/c3-backup.bin`);
check('the backup is saved', await until(async () => /Saved 2 MB/.test(await flashLog()), 90000), (await flashLog()).slice(-400));
const backup = await vfs(() => {
  const fs = window.platform.host.getFS(), b = new Uint8Array(fs.readFileSync('/home/user1/c3-backup.bin')), md5 = window.__fakeEsp.md5;
  const hex = (x) => Array.from(x, (v) => v.toString(16).padStart(2, '0')).join('');
  return { size: b.length, same: hex(md5(b)) === hex(md5(window.__fakeEsp.devices[2].flash)) };
});
check('…2 MB, the same bytes as the chip', backup.size === 2 * 1024 * 1024 && backup.same, JSON.stringify(backup));
check('a byte lost on the link costs one piece: it reconnects and reads it again', await fake(() => window.__fakeEsp.log.includes('dropped a byte')) && /Reading at 0x100000 failed .*reconnecting/.test(await flashLog()), (await flashLog()).slice(-300));
await until(async () => !(await $('[data-action=erase]').isDisabled()), 10000);
dialogAnswer = true;
await click('[data-action=erase]');
const erased = await until(async () => /The flash is erased/.test(await flashLog()), 60000);
check('Erase flash empties the chip', erased && await fake(() => window.__fakeEsp.devices[2].flash.every((b) => b === 0xff)), `${(await flashLog()).slice(-300)} | ${await fake(() => window.__fakeEsp.log.slice(-8).join(' / '))}`);
dialogAnswer = null;
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await shot('flash-light');
await tab('upy');
await shot('micropython-light');
await click('[data-role=upy-view] [data-view=examples]');
await shot('micropython-examples-light');
await click('[data-role=upy-view] [data-view=project]');
await tab('packets');
await shot('packets-light');
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

// ── Several boards at once: tabs and panes ────────────────────────────────────────────────────
// The blank C3 from the Flash part stays; a MicroPython board and an ESP-SDR board join it.
const W = (fn, arg) => app.evaluate(fn, arg);
const first = await W(() => window.__espWorkbench.devices.current.id);
await fake(() => { window.__fakeEsp.next = { firmware: 'micropython' }; });
await click('[data-action=add-device]');
check('Add device connects a second board', await until(async () => (await app.locator('.ew-device').count()) === 2, 5000), await text('[data-role=devices]'));
const second = await W(() => window.__espWorkbench.devices.current.id);
check('…opens its serial console in the focused pane, named for its board', second !== first
  && await until(async () => (await app.locator(`[data-pane=console][data-device=${second}]:not([hidden])`).count()) === 1, 5000)
  && (await app.locator(`[data-open-tab="console@${second}"] .ew-tab-sub`).count()) === 1, await text('.ew-group-head'));
await click(`[data-pane=console][data-device=${second}] [data-action=open]`);
await $(`[data-pane=console][data-device=${second}] [data-role=send-line]`).fill('print("second board")');
await $(`[data-pane=console][data-device=${second}] [data-role=send-line]`).press('Enter');
const consoleOf = (id) => W((d) => new TextDecoder().decode(window.__espWorkbench.devices.get(d).console.history()), id);
check('each board has its own console', await until(async () => /\r?\nsecond board\r?\n>>> /.test(await consoleOf(second)), 5000) && !/second board/.test(await consoleOf(first)), (await consoleOf(second)).slice(-120));
// Split: an empty pane on the right, where the third board's console and then its Radio open.
await click('.ew-group-head[data-group="0"] [data-action=split]');
check('Split right adds an empty pane with the focus', await until(async () => (await app.locator('[data-empty-group="1"]').count()) === 1, 3000)
  && await W(() => window.__espWorkbench.layout().focus) === 1);
await fake(() => { window.__fakeEsp.next = { firmware: 'espsdr' }; });
await click('[data-empty-group="1"] [data-action=add-device]');
await until(async () => (await app.locator('.ew-device').count()) === 3, 5000);
const third = await W(() => window.__espWorkbench.devices.current.id);
check('a board connected from the empty pane opens there', await until(async () => (await W(() => window.__espWorkbench.layout().groups[1].tabs.join(' '))) === `console@${third}`, 5000), JSON.stringify(await W(() => window.__espWorkbench.layout())));
await tab('radio');
const radioSel = `[data-pane=radio][data-device=${third}]`;
check('Radio opens for the current board in the focused pane', await until(async () => (await app.locator(`${radioSel}:not([hidden])`).count()) === 1, 5000),
  JSON.stringify({ layout: await W(() => window.__espWorkbench.layout()), current: await W(() => window.__espWorkbench.devices.current.id), panes: await W(() => [...document.querySelectorAll('.ew-pane')].map((e) => `${e.dataset.key}${e.hidden ? ' (hidden)' : ''}`)) }));
await click(`${radioSel} [data-source=espsdr]`); // the RTL-SDR part above left Radio on its dongle
check('Radio links to the official ESP-SDR flasher', (await app.locator(`${radioSel} [data-action=sdr-flasher-link]`).getAttribute('href')) === 'https://espargos.net/espsdr/app/flash.html');
await app.locator(`${radioSel} [data-role=preset]`).selectOption({ label: 'The whole 2.4 GHz band' });
await click(`${radioSel} [data-action=start-radio]`);
check('the third board runs the radio in the right pane', await until(async () => /ESP-SDR on an ESP32-C3/.test(await text(`${radioSel} [data-role=radio-info]`)), 15000), await text(`${radioSel} [data-role=radio-log]`));
const boxes = await W(({ c, r }) => [c, r].map((s) => { const b = document.querySelector(s).getBoundingClientRect(); return { x: b.x, w: b.width, shown: b.width > 0 && b.height > 0 }; }), { c: `[data-pane=console][data-device=${second}]`, r: radioSel });
check('…while the second board\'s console stays on screen beside it', boxes[0].shown && boxes[1].shown && boxes[1].x >= boxes[0].x + boxes[0].w - 1, JSON.stringify(boxes));
await $(`[data-pane=console][data-device=${second}] [data-role=send-line]`).fill('print("both at once")');
await $(`[data-pane=console][data-device=${second}] [data-role=send-line]`).press('Enter');
check('the console answers while the radio runs', await until(async () => /\r?\nboth at once\r?\n/.test(await consoleOf(second)), 5000)
  && (await app.locator(`${radioSel} [data-action=stop-radio]`).count()) === 1);
await shot('panes-console-radio-dark');
// Drag the running Radio's tab into the left pane: it moves without restarting.
const marker = await W((s) => { const el = document.querySelector(s); el.__ewMark = 1; return true; }, radioSel);
await W(async (key) => {
  const dt = new DataTransfer();
  document.querySelector(`[data-open-tab="${key}"]`).dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
  await new Promise((r) => setTimeout(r, 150));
  const zone = document.querySelector('[data-drop-group="0"] [data-drop=here]');
  zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
  zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
}, `radio@${third}`);
check('a tab dragged to the other pane moves there', await until(async () => (await W(() => window.__espWorkbench.layout().groups[0].tabs.join(' '))).includes(`radio@${third}`), 3000), JSON.stringify(await W(() => window.__espWorkbench.layout())));
check('…and keeps running: the same element, still capturing', marker && await W((s) => document.querySelector(s).__ewMark === 1, radioSel)
  && (await app.locator(`${radioSel} [data-action=stop-radio]`).count()) === 1);
await W(() => { const l = window.__espWorkbench.layout(); return l; });
await click(`[data-open-tab="radio@${third}"] .ew-tab-main`);
await shot('radio-whole-band-dark');
// The sash between the panes resizes them.
const before = await W(() => window.__espWorkbench.layout().sizes[0]);
await W(() => {
  const sash = document.querySelector('.ew-sash[data-sash="1"]'), b = sash.getBoundingClientRect();
  sash.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: b.x + 2, clientY: b.y + 50 }));
  document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: b.x - 160, clientY: b.y + 50 }));
  document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: b.x - 160, clientY: b.y + 50 }));
});
check('dragging the sash resizes the panes', await until(async () => (await W(() => window.__espWorkbench.layout().sizes[0])) < before - 0.05, 2000), `${before} → ${await W(() => window.__espWorkbench.layout().sizes[0])}`);
await click(`${radioSel} [data-action=stop-radio]`);
await until(async () => (await app.locator(`${radioSel} [data-action=start-radio]:not([disabled])`).count()) === 1, 8000);
// Closing the right pane's last tab closes the pane; removing a board closes its tabs.
await click(`[data-open-tab="console@${third}"] [data-action=close-tab]`);
check('closing a pane\'s last tab closes the pane', await until(async () => (await app.locator('.ew-group-head').count()) === 1, 3000));
await click(`[data-device=${second}] [data-action=remove-device]`);
check('disconnecting a board takes its tabs away', await until(async () => (await app.locator('.ew-device').count()) === 2, 3000)
  && !(await W(() => window.__espWorkbench.layout().groups.flatMap((g) => g.tabs).join(' '))).includes(second));
const savedLayout = await W(() => new Promise((r) => setTimeout(() => r(window.__espWorkbench.ctx.readState()), 500)));
check('the panes and their boards are saved for next time', savedLayout.layout && savedLayout.layout.groups.length === 1 && Array.isArray(savedLayout.devices) && savedLayout.devices.length === 2
  && savedLayout.layout.groups[0].tabs.includes('radio@1'), JSON.stringify(savedLayout.layout) + JSON.stringify(savedLayout.devices));
await click(`[data-device=${first}] [data-action=select-device]`);
check('a device chip shows that board\'s tab', await until(async () => (await W(() => window.__espWorkbench.devices.current.id)) === first, 3000)
  && L_parse(await W(() => { const l = window.__espWorkbench.layout(); return l.groups[l.focus].active; })).dev === first);

// ── Devices: what the air carries, as devices ────────────────────────────────────────────────
// What Radio decoded above is there already; a MicroPython board then scans with its own radio
// (the fake prints what's in window.__fakeEsp.air: an AirTag away from its owner, an iBeacon, a
// BTHome thermometer, a speaker and its scan response, an iPhone, a Tile, two Wi-Fi networks).
const inv = (fn, arg) => W(fn, arg);
check('what Radio decoded is already listed as devices', await inv(() => window.__espWorkbench.sightings.inv.list().some((d) => Object.keys(d.sources).some((s) => s.startsWith('ESP-SDR')))),
  JSON.stringify(await inv(() => window.__espWorkbench.sightings.inv.list().slice(0, 3).map((d) => [d.key, d.sources]))));
await fake(() => { window.__fakeEsp.next = { firmware: 'micropython' }; });
await click('[data-action=add-device]');
await until(async () => (await app.locator('.ew-device').count()) === 3, 5000);
const scanner = await W(() => window.__espWorkbench.devices.current.id);
await tab('devices');
const dv = '[data-pane=devices]';
check('Devices opens, with every board as a source', await until(async () => (await app.locator(`${dv}:not([hidden]) [data-source-device]`).count()) === 3, 5000), await text(`${dv} [data-role=sources]`));
check('…and the makers\' tables load (SRI-checked)', await until(async () => /Bluetooth SIG/.test(await text(`${dv} [data-status=tables]`)), 15000), await text(`${dv} [data-status=tables]`));
await click(`${dv} [data-source-device=${scanner}] [data-action=scan]`);
check('Scan runs the scanner on the MicroPython board', await until(async () => /Scanning · \d+ adverts · [1-9]\d* networks/.test(await text(`${dv} [data-source-device=${scanner}] [data-status=scan]`)), 10000)
  && await W((id) => window.__espWorkbench.devices.get(id).owner === 'Scanner', scanner), await text(`${dv} [data-source-device=${scanner}] [data-status=scan]`));
const rowOf = (key) => `${dv} .ew-dv-row[data-key="${key}"]`;
const rowText = (key) => text(rowOf(key));
const keyWhere = (fn) => inv((src) => { const f = new Function('d', `return (${src})(d)`); const d = window.__espWorkbench.sightings.inv.list().find(f); return d ? d.key : null; }, fn.toString());
// Every advert in the air has been heard at least once (one every 60 ms, in turn).
await until(() => inv(() => { const l = window.__espWorkbench.sightings.inv.list(); return window.__fakeEsp.air.every((a) => l.some((d) => d.address === a.addr || d.address === a.bssid || (d.addresses || []).includes(a.addr))) && l.some((d) => d.name === 'JBL Flip 6'); }), 10000);
const tagKey = await keyWhere((d) => d.type === 'tracker' && d.tracker.network === 'Apple Find My');
const thermoKey = await keyWhere((d) => d.name === 'Kitchen');
const speakerKey = await keyWhere((d) => d.address === 'f2:00:00:00:00:07');
const homeKey = await keyWhere((d) => d.kind === 'wifi' && d.name === 'HomeNet');
check('an AirTag away from its owner is a tracker, flagged', !!tagKey && /AirTag/.test(await rowText(tagKey)) && /away from owner/.test(await rowText(tagKey)), tagKey && await rowText(tagKey));
check('a BTHome thermometer shows its readings', !!thermoKey && /25\.06 °C/.test(await rowText(thermoKey)) && /50\.55 %/.test(await rowText(thermoKey)), thermoKey && await rowText(thermoKey));
check('a speaker gets its name from its scan response', !!speakerKey && /JBL Flip 6/.test(await rowText(speakerKey)) && await inv((k) => window.__espWorkbench.sightings.inv.get(k).type === 'speaker', speakerKey), speakerKey && await rowText(speakerKey));
check('a Wi-Fi network gets its maker from the IEEE registry', !!homeKey && /Apple/.test(await rowText(homeKey)) && /WPA2/.test(await rowText(homeKey)), homeKey && await rowText(homeKey));
check('the iBeacon, iPhone, Tile and hotspot are there too', await inv(() => { const l = window.__espWorkbench.sightings.inv.list(); return ['beacon', 'personal', 'hotspot'].every((t) => l.some((d) => d.type === t)) && l.some((d) => d.tracker && d.tracker.network === 'Tile'); }));
check('scanned adverts are listed in Packets too', await W(() => window.__espWorkbench.ctx.capture.list.some((r) => r.fields['ble.scanner'])));
// Kinds, search, details.
await click(`${dv} [data-role=kinds] [data-type=sensor]`);
check('a kind chip filters the list', await until(async () => (await app.locator(`${dv} .ew-dv-row[data-key]`).count()) >= 1 && (await app.locator(`${dv} .ew-dv-row[data-key]:not([data-type=sensor])`).count()) === 0, 3000));
await click(`${dv} [data-role=kinds] [data-type=sensor]`);
await $(`${dv} [data-role=device-search]`).fill('jbl');
check('search narrows it', await until(async () => (await app.locator(`${dv} .ew-dv-row[data-key]`).count()) === 1, 3000), await text(`${dv} [data-status=devices]`));
await $(`${dv} [data-role=device-search]`).fill('');
await sleep(2500); // a few signal points for the chart
await click(rowOf(thermoKey));
check('a row opens its details: readings, the signal chart, the raw advert', await until(async () => /Kitchen/.test(await text(`${dv} [data-status=detail-title]`))
  && (await app.locator(`${dv} [data-role=readings] .ew-dv-reading`).count()) >= 3 && (await app.locator(`${dv} .ew-dv-chart polyline`).count()) >= 1
  && /02 01 06/.test(await text(`${dv} [data-role=raw]`)), 5000), await text(`${dv} [data-role=device-detail]`));
// A tracker that keeps showing up: sightings over the last 2 h 40 min (Apple's rule wants 2 h 30 min).
await inv(() => {
  const S = window.__espWorkbench.sightings, a = window.__fakeEsp.air[0], hex = a.data.match(/../g).map((h) => parseInt(h, 16));
  for (const m of [160, 110, 60]) S.ble({ address: a.addr, random: true, pdu: 2, rssi: -70, data: Uint8Array.from(hex) }, 'earlier walk', Date.now() - m * 60e3);
});
check('it is flagged: a banner and a toast', await until(async () => (await app.locator(`${dv} [data-alert="${tagKey}"]`).count()) === 1 && /Tracker alert/.test(await text('.ew-toast')), 4000), await text('.ew-toast'));
await shot('devices-dark');
await click(`${dv} [data-alert="${tagKey}"] [data-action=alert-mine]`);
check('It’s mine silences it and marks it', await until(async () => (await app.locator(`${dv} [data-alert]`).count()) === 0 && /mine/.test(await rowText(tagKey)), 3000)
  && (await W(() => new Promise((r) => setTimeout(() => r(window.__espWorkbench.ctx.readState().devicesView), 500)))).ignored.includes(tagKey));
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await shot('devices-light');
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
// Export.
await click(`${dv} [data-action=export-csv]`);
await waitForFileDialog(page);
await chooseInFileDialog(page, `${HOME}/devices-test.csv`);
const csv = await until(() => vfs((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; }, `${HOME}/devices-test.csv`), 5000);
check('Export CSV writes every device', !!csv && csv.startsWith('"name","type"') && /"Kitchen","sensor"/.test(csv) && /"HomeNet","ap"/.test(csv), String(csv).slice(0, 200));
// Show packets: the thermometer's adverts in Packets.
await click(`${dv} [data-action=show-packets]`);
check('Show packets filters Packets on it', await until(async () => (await app.locator('[data-pane=packets]:not([hidden])').count()) === 1
  && /frame\.src == "e8:11:22:33:44:01"/.test(await app.locator('[data-pane=packets] [data-role=filter]').inputValue()), 5000));
await tab('devices');
// A board that doesn't answer as MicroPython (the ESP-SDR one) points to Radio and Flash.
await click(`${dv} [data-source-device=${third}] [data-action=scan]`);
check('a board without MicroPython points to Radio and Flash', await until(async () => (await app.locator(`${dv} [data-source-device=${third}] [data-role=no-repl] [data-action=open-radio]`).count()) === 1, 15000),
  await text(`${dv} [data-source-device=${third}]`));
// Closing Devices while a board scans asks first, then stops it.
dialogAnswer = null;
await click('[data-open-tab=devices] [data-action=close-tab]');
check('closing Devices while scanning asks (and Cancel keeps it)', (await app.locator('[data-open-tab=devices]').count()) === 1);
dialogAnswer = true;
await click('[data-open-tab=devices] [data-action=close-tab]');
dialogAnswer = null;
check('…OK stops the scan and closes it', await until(async () => (await app.locator('[data-open-tab=devices]').count()) === 0 && await W((id) => window.__espWorkbench.devices.get(id).owner === null, scanner), 5000)
  && await fake(() => window.__fakeEsp.log.some((l) => l === 'scan wifi=true')));

// ── Over Wi-Fi (WebREPL) ─────────────────────────────────────────────────────────────────────
// A MicroPython board on the network (the fake WebREPL at 192.168.4.1:8266): the MicroPython tab
// and the Console work through it; Flash and Radio say they need USB.
await fake(() => { const b = window.__fakeEsp.addWifiBoard({ host: '192.168.4.1', port: 8266, password: 'wbtest1' }); b.off = true; b.device.files.set('/main.py', new TextEncoder().encode('print("old")\n')); });
await tab('upy');
const devCount0 = await W(() => window.__espWorkbench.devices.list.length);
const cur0 = await W(() => window.__espWorkbench.devices.current.id);
const wform = `[data-pane=upy][data-device=${cur0}] [data-role=wifi-form]`;
await click(`[data-pane=upy][data-device=${cur0}] [data-action=wifi]`);
check('Wi-Fi… opens a form with the defaults (192.168.4.1, port 8266)', await until(async () => (await app.locator(wform).count()) === 1, 3000)
  && await $(`${wform} [data-field=host]`).inputValue() === '192.168.4.1' && await $(`${wform} [data-field=port]`).inputValue() === '8266');
check('…and no relay on an http page', (await app.locator(`${wform} [data-role=relay]`).count()) === 0);
await shot('wifi-form-dark');
const wifiError = () => text(`${wform} [data-status=wifi-error]`);
await $(`${wform} [data-field=host]`).fill('http://192.168.4.1');
await $(`${wform} [data-field=password]`).fill('wbtest1');
await click(`${wform} [data-action=wifi-connect]`);
check('an address with http:// is refused before connecting', await until(async () => /IP address .*or a host name/.test(await wifiError()), 3000)
  && !(await fake(() => window.__fakeEsp.log.some((l) => l.startsWith('webrepl connect')))), await wifiError());
await $(`${wform} [data-field=host]`).fill('192.168.4.1');
await click(`${wform} [data-action=wifi-connect]`);
check('a board that doesn\'t answer says why (and adds no device)', await until(async () => /one at a time/.test(await wifiError()), 10000)
  && await W(() => window.__espWorkbench.devices.list.length) === devCount0, await wifiError());
await fake(() => { window.__fakeEsp.wifi[0].off = false; });
await $(`${wform} [data-field=password]`).fill('wrong');
await click(`${wform} [data-action=wifi-connect]`);
check('a wrong password is refused', await until(async () => /refused the password/.test(await wifiError()), 10000)
  && await fake(() => window.__fakeEsp.wifi[0].denied) === 1 && await W(() => window.__espWorkbench.devices.list.length) === devCount0, await wifiError());
await $(`${wform} [data-field=password]`).fill('wbtest1');
await click(`${wform} [data-action=wifi-connect]`);
const wid = await until(async () => { const d = await W(() => { const c = window.__espWorkbench.devices.current; return c.wifi ? c.id : null; }); return d; }, 10000);
const up = `[data-pane=upy][data-device=${wid}]`;
check('the right password connects: a Wi-Fi device, its MicroPython tab in front', !!wid && await until(async () => (await app.locator(`${up}:not([hidden])`).count()) === 1, 5000)
  && /WebREPL 192\.168\.4\.1/.test(await text(`.ew-device[data-device=${wid}]`)) && /Wi-Fi/.test(await text(`.ew-device[data-device=${wid}]`))
  && await fake(() => window.__fakeEsp.wifi[0].logins) === 1 && (await app.locator(wform).count()) === 0, await text('[data-role=devices]'));
check('…and the toolbar offers Hang up', /Hang up/.test(await text('[data-action=close-port]')));
await click(`${up} [data-action=connect]`);
const wInfo = await until(async () => { const t = await text(`${up} [data-role=upy-info]`); return /1\.29\.0/.test(t) ? t : null; }, 20000);
check('Read board works over Wi-Fi', wInfo && /main\.py/.test(await text(`${up} [data-role=board-files]`)), wInfo || (await text(`${up} [data-role=upy-output]`)).slice(-300));
// Files of its own in the project open now (an earlier part switched folders), one with characters
// that take several bytes in UTF-8.
const wProject = await W(() => window.__espWorkbench.ctx.readState().upy.project);
await vfs((p) => {
  const fs = window.platform.host.getFS();
  fs.writeFileSync(`${p}/wifi_test.py`, 'print("hello over wifi at 21 °C ✓")\nraise ValueError("boom")\n');
  fs.writeFileSync(`${p}/wifi_loop.py`, 'import time\nwhile True:\n    print("tick")\n    time.sleep(0.05)\n');
  fs.writeFileSync(`${p}/wifi_big.py`, Array.from({ length: 160 }, (_, i) => `# line ${i}: three 2 KB pieces and more, written to wifi_big.py.wbpart first\n`).join(''));
}, wProject);
await until(async () => /wifi_big\.py/.test(await text(`${up} [data-role=project-files]`)), 5000);
// Someone else keeps trying to connect while it syncs: the board prints a line about each into
// this client's stream, wherever it was (that used to break a write and leave half a file).
await fake(() => { window.__knocker = setInterval(() => window.__fakeEsp.wifi[0].knock(), 35); });
await click(`${up} [data-action=sync]`);
const wSynced = await until(async () => { const t = await text(`${up} [data-role=upy-output]`); return /Synced: \d+ files? uploaded/.test(t) || /rror/.test(t) ? t : null; }, 60000);
const knocks = await fake(() => { clearInterval(window.__knocker); return window.__fakeEsp.wifi[0].knocks; });
const sameOnBoard = await page.evaluate((p) => {
  const fs = window.platform.host.getFS(), b = window.__fakeEsp.wifi[0].device.files, out = [];
  const walk = (dir, rel) => { for (const n of fs.readdirSync(dir)) { const full = `${dir}/${n}`, r = rel ? `${rel}/${n}` : n; if (fs.statSync(full).isDirectory()) walk(full, r); else { const x = fs.readFileSync(full), y = b.get(`/${r}`); out.push([r, !!y && x.length === y.length && Array.prototype.every.call(y, (v, i) => x[i] === v)]); } } };
  walk(p, '');
  return out;
}, wProject).catch((e) => [[String(e), false]]);
check('Sync over Wi-Fi uploads the project, the same bytes', wSynced && /Synced/.test(wSynced) && sameOnBoard.length >= 4 && sameOnBoard.every(([, ok]) => ok), `${(wSynced || '').slice(-120)} ${JSON.stringify(sameOnBoard)}`);
check('…while another client knocked again and again: the board\'s notices are taken out, no piece files left', knocks > 10 && !/Concurrent/.test(wSynced || '')
  && !(await fake(() => [...window.__fakeEsp.wifi[0].device.files.keys()].some((k) => k.endsWith('.wbpart')))), `${knocks} knocks`);
const wLog = await fake(() => window.__fakeEsp.log.filter((l) => /^(webrepl|staged)/.test(l)));
check('…in UTF-8 text frames that fit the board\'s buffer, long code staged (no raw-paste: an ESP32\'s answer to it isn\'t UTF-8)', !wLog.some((l) => /binary frame|not utf-8|overflow/.test(l))
  && wLog.some((l) => l.startsWith('staged')) && !(await fake(() => window.__fakeEsp.wifi[0].frames.some((f) => f.includes('\x05A\x01')))), wLog.slice(-12).join(' / '));
await app.locator(`${up} [data-rel="wifi_test.py"]`).click({ force: true });
await click(`${up} [data-action=run]`);
check('Run over Wi-Fi prints the output, then the error', await until(async () => /hello over wifi at 21 °C ✓[\s\S]*ValueError: boom/.test(await text(`${up} [data-role=upy-output]`)), 15000), (await text(`${up} [data-role=upy-output]`)).slice(-300));
await app.locator(`${up} [data-rel="wifi_loop.py"]`).click({ force: true });
await click(`${up} [data-action=run]`);
check('a loop streams over Wi-Fi', await until(async () => /tick 3/.test(await text(`${up} [data-role=upy-output]`)), 8000));
await click(`${up} [data-action=stop]`);
check('…and Stop interrupts it (Ctrl-C in a text frame)', await until(async () => /Stopped\.|KeyboardInterrupt/.test(await text(`${up} [data-role=upy-output]`)), 8000), (await text(`${up} [data-role=upy-output]`)).slice(-200));
await until(async () => !(await $(`${up} [data-action=connect]`).isDisabled()), 10000);
await shot('micropython-wifi-dark');
// The Console of the same board.
await tab('console');
const cw = `[data-pane=console][data-device=${wid}]`;
check('its Console says it is over Wi-Fi, with no baud rate or Reset', await until(async () => /Over Wi-Fi \(WebREPL 192\.168\.4\.1:8266\)/.test(await text(`${cw} [data-status=console]`)), 5000)
  && (await app.locator(`${cw} [data-action=reset]`).count()) === 0, await text(`${cw} [data-status=console]`));
await $(`${cw} [data-role=send-line]`).fill('print("over wifi")');
await $(`${cw} [data-role=send-line]`).press('Enter');
check('a line goes to the REPL over Wi-Fi and its answer comes back', await until(async () => /\r?\nover wifi\r?\n>>> /.test(await consoleOf(wid)), 5000), (await consoleOf(wid)).slice(-200));
check('…and the Console notes the clients the board turned away, once (not as board output)', /WebREPL turned away 192\.168\.4\.2: it takes one client at a time/.test(await consoleOf(wid))
  && (await consoleOf(wid)).split('WebREPL turned away').length === 2 && !/Concurrent WebREPL/.test(await consoleOf(wid)), (await consoleOf(wid)).slice(-300));
await shot('console-wifi-dark');
await tab('flash');
check('Flash says it needs the board on USB', await until(async () => /need it on USB/.test(await text(`[data-pane=flash][data-device=${wid}]`)), 3000));
// The board hangs up (a soft reset ends WebREPL); Open in the Console logs in again.
await tab('upy');
dialogAnswer = true;
await click(`${up} [data-action=soft-reset]`);
check('Soft reset asks first, then notes that WebREPL hung up', await until(async () => /WebREPL hung up/.test(await text(`${up} [data-role=upy-output]`)), 8000)
  && await until(async () => (await W((id) => window.__espWorkbench.devices.get(id).link, wid)) === null, 5000), (await text(`${up} [data-role=upy-output]`)).slice(-200));
dialogAnswer = null;
await tab('console');
check('the Console says it hung up', await until(async () => /WebREPL hung up/.test(await text(`${cw} [data-status=console]`)), 5000), await text(`${cw} [data-status=console]`));
await click(`${cw} [data-action=open]`);
check('Open logs in again with the password from before', await until(async () => (await fake(() => window.__fakeEsp.wifi[0].logins)) === 2
  && /Over Wi-Fi/.test(await text(`${cw} [data-status=console]`)), 8000), await text(`${cw} [data-status=console]`));
// Nothing about it outlives the window but the address: no password, no device, no tabs.
const wState = await W(() => new Promise((r) => setTimeout(() => r(window.__espWorkbench.ctx.readState()), 500)));
check('the address is saved, the password is not, and the Wi-Fi board isn\'t restored as a USB device', wState.webrepl && wState.webrepl.host === '192.168.4.1' && wState.webrepl.port === 8266
  && !JSON.stringify(wState).includes('wbtest1') && Array.isArray(wState.devices) && wState.devices.length === await W(() => window.__espWorkbench.devices.list.filter((d) => d.port && !d.wifi).length)
  && !JSON.stringify(wState.layout).includes(`@${wid}`), JSON.stringify({ webrepl: wState.webrepl, devices: wState.devices, layout: wState.layout }));
await click(`.ew-device[data-device=${wid}] [data-action=remove-device]`);
check('disconnecting it hangs up', await until(async () => (await fake(() => window.__fakeEsp.wifi[0].client)) === null && (await W(() => window.__espWorkbench.devices.list.length)) === devCount0, 5000));

// ── Unplugging, one window ───────────────────────────────────────────────────────────────────
await fake(() => window.__fakeEsp.unplug(window.__fakeEsp.devices[2]));
check('unplugging shows on the device button', await until(async () => (await app.locator('.ew-device.gone').count()) === 1, 3000));
await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
await sleep(800);
let windows = 0;
for (const f of page.frames()) if (await f.locator('.ew-app').count().catch(() => 0)) windows++;
check('opening it again keeps one window', windows === 1, `${windows}`);

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
