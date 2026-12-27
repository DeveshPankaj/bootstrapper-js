// ESP Workbench on a real ESP32 (default: an ESP32-C3 on its own USB-Serial/JTAG port). Playwright
// can't drive Chrome's Web Serial chooser, so the page gets a stand-in port
// (lib/serial-bridge-port.js) that this script relays to lib/serial-bridge.py (pyserial).
//
//   ESP_PORT=<port> BASE_URL=http://localhost:8090 node testing/scripts/test-esp-workbench-hw.mjs [--write]
//
// Without --write it only reads: esptool backs up the whole flash first (testing/esp32-backups/,
// git-ignored: a backup can hold Wi-Fi credentials), then the app identifies the chip, backs the
// flash up itself (compared with esptool's), the Console resets the board and talks to its REPL,
// and the MicroPython tab reads the board, syncs, runs and deletes two test files of its own
// (the board's own files are left alone), then runs five examples from RAM (Board report, Chip
// temperature, Wi-Fi scan, BTHome sensor, Web file manager, which serves in the background until
// web_stop() in the Console). The MicroPython part needs MicroPython on the board.
//
// --write also flashes: ESP_SDR_IMAGE (a merged ESP-SDR image, written at 0x0) for the Radio test
// against the real firmware, then the backup from the start goes back through the app, and
// esptool verifies the flash against it once the browser has let go of the port.
//
// Env: ESP_PORT (required), ESP_MAC (expected MAC, optional), ESP_SDR_IMAGE (for --write),
// ESP_BLE_SECONDS (how long Radio listens on BLE 38, default 45), PYTHON (default .venv/bin/python).
// Screenshots: testing/screenshots/esp-workbench-hw/
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureApp } from './security/lib/harness.mjs';
import { waitForFileDialog, chooseInFileDialog } from './lib/file-dialog.mjs';

const PORT = process.env.ESP_PORT;
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const PY = process.env.PYTHON || '.venv/bin/python';
const WRITE = process.argv.includes('--write');
const SDR_IMAGE = process.env.ESP_SDR_IMAGE || '';
const OUT = 'testing/screenshots/esp-workbench-hw';
const HOME = '/home/user1';
if (!PORT) { console.error('Set ESP_PORT to the board\'s serial port.'); process.exit(2); }
if (WRITE && (!SDR_IMAGE || !existsSync(SDR_IMAGE))) { console.error('--write needs ESP_SDR_IMAGE (a merged ESP-SDR .bin).'); process.exit(2); }
mkdirSync(OUT, { recursive: true });
mkdirSync('testing/esp32-backups', { recursive: true });

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).replace(/\s+/g, ' ').slice(0, 300) : ''}`);
};
const info = (name, detail) => console.log(`INFO  ${name}  — ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

// ── Is the port free? Another program (Chrome with the port open, a monitor) means stop here.
const lsof = spawnSync('lsof', [PORT], { encoding: 'utf8' });
if (lsof.stdout && lsof.stdout.trim()) {
  console.error(`${PORT} is open in another program; close it there first:\n${lsof.stdout.trim()}`);
  process.exit(3);
}

// ── esptool backup first ─────────────────────────────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
const BACKUP = `testing/esp32-backups/hw-test-before-${stamp}.bin`;
console.log(`esptool: backing up the flash to ${BACKUP} …`);
const rd = spawnSync(PY, ['-m', 'esptool', '--port', PORT, '--baud', '921600', 'read-flash', '0', 'ALL', BACKUP], { encoding: 'utf8', timeout: 400000 });
if (rd.status !== 0 || !existsSync(BACKUP)) { console.error(`esptool read-flash failed:\n${(rd.stdout || '').slice(-800)}${rd.stderr || ''}`); process.exit(4); }
const backupBytes = readFileSync(BACKUP);
const mac = (/MAC:\s*([0-9a-f:]{17})/i.exec(rd.stdout) || [])[1] || process.env.ESP_MAC || '';
const chipLine = (/Chip type:\s*(.+)/i.exec(rd.stdout) || /Chip is (.+)/i.exec(rd.stdout) || [])[1] || '';
check('esptool backs up the flash first', backupBytes.length >= 2 << 20, `${backupBytes.length} bytes, sha256 ${sha256(backupBytes).slice(0, 16)}…, ${chipLine.trim()}, MAC ${mac}`);
await sleep(1500); // the board restarts after esptool's hard reset

// ── The bridge ───────────────────────────────────────────────────────────────────────────────
const bridge = spawn(PY, ['testing/scripts/lib/serial-bridge.py', PORT], { stdio: ['pipe', 'pipe', 'inherit'] });
const acks = new Map();
let nextId = 1, page = null, pushChain = Promise.resolve();
const bridgeLog = [];
createInterface({ input: bridge.stdout }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch (_) { return; }
  if (m.ev === 'ack') { const a = acks.get(m.id); if (a) { acks.delete(m.id); if (m.err) a.reject(new Error(m.err)); else a.resolve(true); } return; }
  if (m.ev === 'data' && page) { const b = m.b64; pushChain = pushChain.then(() => page.evaluate((x) => window.__bridgeSerial.push(x), b)).catch(() => {}); return; }
  if ((m.ev === 'gone' || m.ev === 'back') && page) { bridgeLog.push(m.ev); pushChain = pushChain.then(() => page.evaluate((e) => (e === 'gone' ? window.__bridgeSerial.lost() : window.__bridgeSerial.back()), m.ev)).catch(() => {}); return; }
  if (m.ev === 'log') bridgeLog.push(m.msg);
});
const toBridge = (msg) => new Promise((resolve, reject) => { const id = nextId++; acks.set(id, { resolve, reject }); bridge.stdin.write(`${JSON.stringify({ ...msg, id })}\n`); });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
await context.addInitScript({ path: 'testing/scripts/lib/serial-bridge-port.js' });
await context.exposeBinding('__serialBridge', async (_src, msg) => { await toBridge(msg); return true; });
page = await context.newPage();
const errors = [];
let dialogAnswer = null;
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', (d) => { if (dialogAnswer === null) d.dismiss().catch(() => {}); else d.accept(typeof dialogAnswer === 'string' ? dialogAnswer : undefined).catch(() => {}); });

const finish = async () => {
  await browser.close().catch(() => {});
  try { bridge.stdin.end(); } catch (_) { /* gone */ }
  await sleep(500);
  bridge.kill();
};

try {
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
  check('the app installs', await ensureApp(page, 'esp-workbench', 'ui.esp-workbench'));
  await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
  const app = await until(async () => { for (const f of page.frames()) if (await f.locator('.ew-app').count().catch(() => 0)) return f; return null; }, 20000);
  check('the window opens', !!app);
  // Maximize, so the panes have room.
  await page.evaluate(() => { const w = [...document.querySelectorAll('.window')].pop(); const h = w && w.querySelector('.window-header'); if (h) h.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  const $ = (sel) => app.locator(sel).first();
  const click = (sel) => $(sel).click({ force: true });
  const text = (sel) => $(sel).textContent().catch(() => '');
  const tab = async (id) => { await click(`[data-tab=${id}]`); await sleep(250); };
  const shot = async (name) => { await sleep(400); await page.screenshot({ path: `${OUT}/${name}.png` }); };
  const flashLog = () => text('[data-role=flash-log]');
  const consoleText = () => app.evaluate(() => new TextDecoder().decode(window.__espWorkbench.ctx.device.console.history()));
  const vfs = (fn, arg) => page.evaluate(fn, arg);
  const putFile = async (path, bytes) => {
    // In 1 MB pieces: one evaluate per piece keeps the messages small.
    await vfs((p) => { const fs = window.platform.host.getFS(); let cur = ''; for (const part of p.split('/').filter(Boolean).slice(0, -1)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } window.__put = []; }, path);
    for (let i = 0; i < bytes.length; i += 1 << 20) await vfs((b64) => { window.__put.push(b64); }, bytes.subarray(i, i + (1 << 20)).toString('base64'));
    await vfs((p) => { const parts = window.__put.map((b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0))); const n = parts.reduce((s, x) => s + x.length, 0), all = new Uint8Array(n); let o = 0; for (const x of parts) { all.set(x, o); o += x.length; } window.platform.host.getFS().writeFileSync(p, Buffer.from(all)); delete window.__put; }, path);
  };
  // Flashes one file at 0x0 through the Files source and waits for the verified result.
  const flashImage = async (vfsPath, label) => {
    await tab('flash');
    await click('[data-source=files]');
    while (await app.locator('[data-role=files] [data-action=remove-file]').count()) await app.locator('[data-role=files] [data-action=remove-file]').first().click({ force: true });
    await click('[data-action=add-files]');
    await chooseInFileDialog(page, vfsPath);
    await until(async () => (await app.locator('.ew-offset').count()) === 1, 5000);
    const off = await app.locator('.ew-offset').first().inputValue();
    if (off !== '0x0') await app.locator('.ew-offset').first().fill('0x0');
    const erase = app.locator('[data-role=erase]');
    if (await erase.count() && await erase.isChecked()) await erase.uncheck({ force: true });
    await until(async () => !(await $('[data-action=flash]').isDisabled()), 5000);
    const t0 = Date.now(), logFrom = (await flashLog()).length;
    await click('[data-action=flash]');
    // Only what this flash logged, and only once the Flash tab lets go of the port.
    await until(async () => $('[data-action=flash]').isDisabled(), 5000, 50);
    const ok = await until(async () => {
      if (await $('[data-action=flash]').isDisabled()) return null;
      const t = (await flashLog()).slice(logFrom);
      return /Done: 1 file.*verified/s.test(t) ? t : 'ERR';
    }, 400000);
    check(`${label}: written and verified through the app`, ok && ok !== 'ERR', `${Math.round((Date.now() - t0) / 1000)} s · ${(await flashLog()).slice(-240)}`);
    writeFileSync(`${OUT}/flash-log-${label.replace(/\W+/g, '-')}.txt`, await flashLog());
    return ok && ok !== 'ERR';
  };

  // ── Identify ─────────────────────────────────────────────────────────────────────────────
  await tab('flash'); // the window opens on the Console
  await click('[data-action=choose-device]');
  check('the port is named', await until(async () => /USB|JTAG|Espressif/i.test(await text('.ew-device')), 5000), await text('.ew-device'));
  await click('[data-action=identify]');
  const chip = await until(async () => { const t = await text('[data-role=chip-info]'); return /ESP32/.test(t) && /MB/.test(t) ? t : null; }, 40000);
  check('Identify reads the chip, MAC and flash size', chip && (!mac || chip.toLowerCase().includes(mac.toLowerCase())), chip || (await flashLog()).slice(-400));
  writeFileSync(`${OUT}/flash-log-identify.txt`, await flashLog());
  await shot('identify');

  // ── The app's own backup ────────────────────────────────────────────────────────────────
  await until(async () => !(await $('[data-action=backup]').isDisabled()), 15000);
  await click('[data-action=backup]');
  if (await waitForFileDialog(page, 40000)) await chooseInFileDialog(page, `${HOME}/hw-backup.bin`);
  const saved = await until(async () => /Saved .* to/.test(await flashLog()), 400000);
  writeFileSync(`${OUT}/flash-log-backup.txt`, await flashLog());
  const appBackup = await vfs(() => { const fs = window.platform.host.getFS(); return fs.existsSync('/home/user1/hw-backup.bin') ? fs.readFileSync('/home/user1/hw-backup.bin').toString('base64') : null; });
  const appBytes = appBackup ? Buffer.from(appBackup, 'base64') : Buffer.alloc(0);
  let firstDiff = -1;
  for (let i = 0; i < Math.min(appBytes.length, backupBytes.length); i++) if (appBytes[i] !== backupBytes[i]) { firstDiff = i; break; }
  const diffSectors = new Set();
  if (firstDiff >= 0) for (let i = firstDiff; i < appBytes.length; i++) if (appBytes[i] !== backupBytes[i]) diffSectors.add(i >> 12);
  check('the app\'s backup matches esptool\'s', saved && appBytes.length === backupBytes.length && firstDiff < 0,
    firstDiff < 0 ? `${appBytes.length} bytes, identical` : `${appBytes.length} bytes; ${diffSectors.size} sector(s) differ, first at 0x${firstDiff.toString(16)} (the firmware may have written its filesystem in between)`);

  // ── Console ─────────────────────────────────────────────────────────────────────────────
  await tab('console');
  await until(async () => /Open at/.test(await text('[data-status=console]')), 10000);
  const before = (await consoleText()).length;
  await click('[data-pane=console] [data-action=reset]');
  const boot = await until(async () => { const t = (await consoleText()).slice(before); return /rst:|ESP-ROM|MicroPython|C3SDR|boot:/.test(t) ? t : null; }, 8000);
  check('Reset restarts the board and its boot output arrives', boot, (boot || (await consoleText()).slice(-300)).slice(0, 300));
  const isMicroPython = await until(async () => /MicroPython v/.test((await consoleText()).slice(before)), 8000);
  info('firmware after reset', isMicroPython ? 'MicroPython' : 'not MicroPython');
  if (isMicroPython) {
    await sleep(6000); // the board's main.py may still be running
    await $('[data-role=send-line]').fill('\x03');
    await $('[data-role=send-line]').fill('print(6 * 7)');
    await $('[data-role=send-line]').press('Enter');
    check('a line goes to the REPL and its answer comes back', await until(async () => /\r?\n42\r?\n/.test(await consoleText()), 8000), (await consoleText()).slice(-200));
  }
  await shot('console');

  // ── MicroPython ─────────────────────────────────────────────────────────────────────────
  if (isMicroPython) {
    await tab('upy');
    await click('[data-action=connect]');
    const upInfo = await until(async () => { const t = await text('[data-role=upy-info]'); return /free of/.test(t) ? t : null; }, 30000);
    check('Read board shows MicroPython and its storage', upInfo, upInfo || (await text('[data-role=upy-output]')).slice(-300));
    const boardBefore = await text('[data-role=board-files]');
    info('board files', boardBefore);
    // A project of our own (never main.py or boot.py, which are the board's).
    const PROJ = `${HOME}/wb-hw-project`;
    await vfs((p) => {
      const fs = window.platform.host.getFS();
      let cur = ''; for (const part of `${p}/wb_hw_lib`.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
      fs.writeFileSync(`${p}/wb_hw_test.py`, 'import sys\nfrom wb_hw_lib import util\nprint("hello from", sys.platform, util.X * 6)\nraise ValueError("boom")\n');
      fs.writeFileSync(`${p}/wb_hw_lib/util.py`, 'X = 7\n');
      fs.writeFileSync(`${p}/wb_hw_lib/__init__.py`, '');
      fs.writeFileSync(`${p}/wb_hw_loop.py`, 'import time\nn = 0\nwhile True:\n    print("tick", n)\n    n += 1\n    time.sleep(0.1)\n');
    }, PROJ);
    await click('[data-action=choose-project]');
    await chooseInFileDialog(page, PROJ);
    await until(async () => /wb_hw_loop\.py/.test(await text('[data-role=project-files]')), 6000);
    await click('[data-action=sync]');
    const synced = await until(async () => { const t = await text('[data-role=upy-output]'); return /Synced: 4 files uploaded/.test(t) ? t : /Error|rror:/.test(t.slice(-200)) ? t : null; }, 60000);
    check('Sync uploads the project (folders included)', synced && /Synced: 4 files/.test(synced), (synced || await text('[data-role=upy-output]')).slice(-300));
    check('every file is marked the same', await until(async () => (await app.locator('[data-role=project-files] .ew-badge.ok').count()) === 4, 5000));
    await click('[data-action=sync]');
    check('a second Sync uploads nothing (SHA-256 on the board)', await until(async () => /already has every file/.test(await text('[data-role=upy-output]')), 30000), (await text('[data-role=upy-output]')).slice(-200));
    await app.locator('[data-rel="wb_hw_test.py"]').click({ force: true });
    await click('[data-action=run]');
    const ran = await until(async () => { const t = await text('[data-role=upy-output]'); return /ValueError: boom/.test(t) ? t : null; }, 20000);
    check('Run imports from the synced folder, prints, then shows the error once', ran && /hello from esp32 42/.test(ran) && ran.slice(ran.lastIndexOf('▶ wb_hw_test.py')).split('ValueError: boom').length === 2, (ran || await text('[data-role=upy-output]')).slice(-300));
    await app.locator('[data-rel="wb_hw_loop.py"]').click({ force: true });
    await click('[data-action=run]');
    check('a loop streams its output', await until(async () => /tick 5/.test(await text('[data-role=upy-output]')), 10000));
    await click('[data-action=stop]');
    check('Stop interrupts it (Ctrl-C)', await until(async () => /Stopped\.|KeyboardInterrupt/.test(await text('[data-role=upy-output]')), 8000), (await text('[data-role=upy-output]')).slice(-200));
    await shot('micropython');
    await until(async () => !(await $('[data-action=connect]').isDisabled()), 10000);
    await vfs((p) => window.platform.host.getFS().unlinkSync(`${p}/wb_hw_test.py`), PROJ);
    await app.locator('[data-role=board-files] [data-path="/wb_hw_test.py"]').click({ force: true });
    await click('[data-action=download]');
    check('Download copies a board file into the project', await until(() => vfs((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(`${p}/wb_hw_test.py`) && /raise ValueError/.test(fs.readFileSync(`${p}/wb_hw_test.py`, 'utf8')); }, PROJ), 15000));
    // Clean up: our files off the board.
    dialogAnswer = true;
    for (const path of ['/wb_hw_test.py', '/wb_hw_loop.py', '/wb_hw_lib']) {
      await until(async () => !(await $('[data-action=connect]').isDisabled()), 10000);
      const row = app.locator(`[data-role=board-files] [data-path="${path}"]`);
      if (!(await row.count())) continue;
      await row.click({ force: true });
      await click('[data-action=delete-board-file]');
      await until(async () => !(await app.locator(`[data-role=board-files] [data-path="${path}"]`).count()), 15000);
    }
    dialogAnswer = null;
    const boardAfter = await text('[data-role=board-files]');
    check('Delete takes the test files off again; the board\'s own files stay', !/wb_hw/.test(boardAfter) && boardAfter === boardBefore, `${boardBefore} → ${boardAfter}`);

    // Examples, run from RAM: nothing is saved on the board. Wi-Fi and Bluetooth are left as found.
    await click('[data-role=upy-view] [data-view=examples]');
    const out = () => text('[data-role=upy-output]');
    const runExample = async (id, want, { stop = false, timeout = 30000 } = {}) => {
      await click(`[data-role=example-list] [data-example=${id}]`);
      await until(async () => !(await $('[data-action=example-run]').isDisabled()), 15000);
      const mark = (await out()).length;
      await click('[data-action=example-run]');
      const got = await until(async () => { const t = (await out()).slice(mark); return want.test(t) || /Stopped with an error/.test(t) ? t : null; }, timeout);
      if (stop) await click('[data-action=stop]');
      const end = await until(async () => { const t = (await out()).slice(mark); return /Done\.|Stopped\.|Stopped with an error/.test(t) ? t : null; }, 15000);
      return { ok: !!got && want.test(got) && !/Stopped with an error/.test(end || ''), text: end || (await out()).slice(mark) };
    };
    let r = await runExample('hello_board', /Done\./);
    check('Examples › Board report runs on the board', r.ok && /Chip\s*ESP32C3/.test(r.text) && /Files on the board/.test(r.text), r.text.slice(-300));
    r = await runExample('chip_temperature', /°C\s*low[\s\S]*°C\s*low/, { stop: true });
    check('Examples › Chip temperature streams readings until Stop', r.ok && /Stopped\./.test(r.text), r.text.slice(-300));
    await click('[data-role=example-list] [data-example=wifi_scan]');
    await $('[data-setting=EVERY_S] input').fill('0');
    r = await runExample('wifi_scan', /Done\./);
    check('Examples › Wi-Fi scan (once, from its setting) lists networks', r.ok && /\d+ networks/.test(r.text), r.text.slice(-300));
    r = await runExample('ble_bthome_beacon', /Broadcasting as WB-[0-9A-F]{4}[\s\S]*#1: -?\d+(\.\d)? °C/, { stop: true });
    check('Examples › BTHome sensor advertises until Stop', r.ok && /Stopped\./.test(r.text), r.text.slice(-300));
    // The Web file manager returns at once and serves in the background (its page and WebREPL);
    // web_stop() at the REPL ends it and puts Wi-Fi back as it was.
    r = await runExample('web_files', /Done\./);
    check('Examples › Web file manager starts its network, page and WebREPL, then returns', r.ok && /Made a Wi-Fi network: ESP-Workbench-[0-9A-F]{4}/.test(r.text)
      && /Open http:\/\/192\.168\.4\.1\/#[0-9a-f]{8}/.test(r.text) && /WebREPL/.test(r.text) && /runs in the background until a restart or web_stop\(\)/.test(r.text), r.text.slice(-400));
    await shot('micropython-examples');
    await tab('console');
    const cmark = (await consoleText()).length;
    await $('[data-role=send-line]').fill('web_stop()');
    await $('[data-role=send-line]').press('Enter');
    check('…and web_stop() in the Console stops it', await until(async () => /The web file manager stopped\./.test((await consoleText()).slice(cmark)), 15000), (await consoleText()).slice(-300));
    await tab('upy');
    await click('[data-role=upy-view] [data-view=project]');
    await until(async () => !(await $('[data-action=connect]').isDisabled()), 10000);
    await click('[data-action=connect]');
    await until(async () => /Board files read/.test((await out()).slice(-200)), 20000);
    check('the examples left the board\'s files as they were', (await text('[data-role=board-files]')) === boardBefore);
  }

  // ── Radio on the real ESP-SDR firmware (--write) ─────────────────────────────────────────
  if (WRITE) {
    await putFile(`${HOME}/esp-sdr.bin`, readFileSync(SDR_IMAGE));
    await putFile(`${HOME}/restore.bin`, backupBytes);
    if (await flashImage(`${HOME}/esp-sdr.bin`, 'the ESP-SDR image')) {
      await sleep(2500);
      await tab('radio');
      await click('[data-source=espsdr]');
      await app.locator('[data-role=preset]').selectOption({ label: 'BLE advertising 38' });
      await click('[data-action=start-radio]');
      check('ESP-SDR opens and reports itself', await until(async () => /ESP-SDR on an ESP32/.test(await text('[data-role=radio-info]')), 20000), `${await text('[data-role=radio-info]')} | ${(await text('[data-role=radio-log]')).slice(-300)}`);
      info('radio info', await text('[data-role=radio-info]'));
      check('snapshots keep coming', await until(async () => { const t = await text('[data-status=radio]'); return /frames\/s/.test(t) && !/ 0\.0 frames/.test(t) ? t : null; }, 10000), await text('[data-status=radio]'));
      const LISTEN = Number(process.env.ESP_BLE_SECONDS) || 45;
      await sleep(LISTEN * 1000);
      info(`radio status after ${LISTEN} s on BLE 38`, await text('[data-status=radio]'));
      info('heard (BLE nearby, if any)', await text('[data-role=heard]'));
      info('radio log', (await text('[data-role=radio-log]')).slice(-300));
      await shot('radio-ble38');
      await app.locator('[data-role=preset]').selectOption({ label: 'Wi-Fi channel 6' });
      await sleep(6000);
      info('Wi-Fi channel 6', await text('[data-status=radio]'));
      await shot('radio-wifi6');
      await click('[data-action=stop-radio]');
      await until(async () => (await app.locator('[data-action=start-radio]').count()) > 0, 8000);
      await tab('packets');
      info('packets', await text('[data-status=packets]'));
      await shot('packets');
    }
    // Put the board back as it was.
    const restored = await flashImage(`${HOME}/restore.bin`, 'the backup from the start');
    await sleep(2500);
    await tab('console');
    const back = (await consoleText()).slice(-1500);
    info('console after the restore', back.slice(-300));
    if (!restored) console.log(`Restore it with:\n  ${PY} -m esptool --port ${PORT} write-flash 0 ${BACKUP}`);
  }
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL  the test stopped: ${e.message}`);
} finally {
  await finish();
}

// ── esptool's word on the restore ────────────────────────────────────────────────────────────
if (WRITE) {
  const v = spawnSync(PY, ['-m', 'esptool', '--port', PORT, 'verify-flash', '0', BACKUP], { encoding: 'utf8', timeout: 400000 });
  const ok = v.status === 0 && /verified|Verification successful|digest matched/i.test(v.stdout);
  check('esptool: the flash matches the backup from the start', ok, (v.stdout || '').trim().split('\n').slice(-3).join(' | '));
  if (!ok) console.log(`Restore it with:\n  ${PY} -m esptool --port ${PORT} write-flash 0 ${BACKUP}`);
}
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
