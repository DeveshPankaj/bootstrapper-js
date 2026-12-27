// ESP Workbench over Wi-Fi against a real board running the Web file manager example (WebREPL on
// 8266, the key as its password), in Chromium: Wi-Fi… connect, Read board, Sync a project of three
// test files (one over 2 KB with characters of two, three and four bytes, which goes in staged
// pieces; one small, sent as it is) while another client keeps trying to connect (the board prints
// a line about each into the Workbench's stream; that used to break a write), Run them, Run a loop and Stop it, a Console line (ASCII: the
// board's line editor drops other characters), then delete the test files and hang up. The
// board's own files are left as they were, and its web file manager, which shares __main__ with
// everything the Workbench runs, still answers afterwards. Close the board's page first: its
// terminal holds the one WebREPL connection.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-esp-workbench-wifi-board.mjs http://<ip>/#<key>
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { openWebRepl } from './lib/webrepl-client.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const arg = process.argv[2];
if (!arg) { console.log('Usage: node testing/scripts/test-esp-workbench-wifi-board.mjs http://<ip>/#<key>'); process.exit(2); }
const u = new URL(arg);
const HOST = u.hostname, KEY = decodeURIComponent(u.hash.slice(1)), WS_PORT = Number(process.env.WEBREPL_PORT || 8266);
const OUT = 'testing/screenshots/esp-workbench-wifi-board';
const HOME = '/home/user1', PROJECT = `${HOME}/wb-wifi-test`;
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 400) : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) { const v = await fn().catch(() => null); if (v) return v; } return null; };

const PAD = 'Grüße, 21 °C ✓ 😀 — '.repeat(120); // about 3 KB of mixed UTF-8
const TEST = `# ESP Workbench Wi-Fi test (safe to delete)\nPAD = "${PAD}"\nprint("wifi test", len(PAD), "°C ✓")\nraise ValueError("expected")\n`;
const SMALL = '# Wi-Fi test\nprint("small", "21 °C ✓ 😀")\n';
const LOOP = '# ESP Workbench Wi-Fi test (safe to delete)\nimport time\ni = 0\ntry:\n    while True:\n        print("tick", i)\n        i += 1\n        time.sleep(0.2)\nfinally:\n    print("tidied up")\n';

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 920 } })).newPage();
const errors = [], consoleLines = [];
let dialogAnswer = null;
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('console', (m) => { if (/websocket|utf-8|WebREPL/i.test(m.text())) consoleLines.push(m.text().slice(0, 200)); });
page.on('dialog', (d) => { if (dialogAnswer) d.accept().catch(() => {}); else d.dismiss().catch(() => {}); });
let app = null;
try {
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
  check('the app installs from the registry', await ensureApp(page, 'esp-workbench', 'ui.esp-workbench'));
  await page.evaluate(([p, test, loop, home, small]) => {
    const fs = window.platform.host.getFS();
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(`${p}/wb_wifi_test.py`, test);
    fs.writeFileSync(`${p}/wb_wifi_loop.py`, loop);
    fs.writeFileSync(`${p}/wb_wifi_small.py`, small);
    fs.mkdirSync(`${home}/.local/share/esp-workbench`, { recursive: true });
    fs.writeFileSync(`${home}/.local/share/esp-workbench/state.json`, JSON.stringify({ upy: { project: p } }));
  }, [PROJECT, TEST, LOOP, HOME, SMALL]);
  await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
  app = await until(async () => { for (const f of page.frames()) if (await f.locator('.ew-app').count().catch(() => 0)) return f; return null; }, 20000);
  const $ = (sel) => app.locator(sel).first();
  const click = (sel) => $(sel).click({ force: true });
  const text = (sel) => $(sel).textContent().catch(() => '');
  const W = (fn, a) => app.evaluate(fn, a);
  await click('[data-tab=upy]');
  await sleep(300);
  const cur = await W(() => window.__espWorkbench.devices.current.id);
  await click(`[data-pane=upy][data-device=${cur}] [data-action=wifi]`);
  const form = `[data-pane=upy][data-device=${cur}] [data-role=wifi-form]`;
  await $(`${form} [data-field=host]`).fill(HOST);
  await $(`${form} [data-field=port]`).fill(String(WS_PORT));
  await $(`${form} [data-field=password]`).fill(KEY);
  await click(`${form} [data-action=wifi-connect]`);
  const wid = await until(() => W(() => { const c = window.__espWorkbench.devices.current; return c.wifi && c.link ? c.id : null; }), 15000);
  check(`Wi-Fi… logs in to ${HOST}:${WS_PORT}`, !!wid, await text(`${form} [data-status=wifi-error]`));
  if (!wid) throw new Error('not connected');
  const up = `[data-pane=upy][data-device=${wid}]`;
  const out = () => text(`${up} [data-role=upy-output]`);
  const idle = () => until(async () => !(await $(`${up} [data-action=connect]`).isDisabled()), 30000);
  await click(`${up} [data-action=connect]`);
  const info = await until(async () => { const t = await text(`${up} [data-role=upy-info]`); return /MicroPython/.test(t) && /free of/.test(t) ? t : null; }, 30000);
  check('Read board shows MicroPython and the storage', !!info, info || `${(await out()).slice(-300)} | ${consoleLines.join(' / ')}`);
  if (!info) throw new Error('no board info');
  await idle();
  const filesBefore = await text(`${up} [data-role=board-files]`);
  console.log(`  board: ${info}`);
  // Someone else keeps knocking while it syncs, as the board's own page does when it reconnects.
  // A wrong password, so a knock that got in by chance would be refused anyway.
  let knocking = true, knocks = 0;
  const knocker = (async () => {
    while (knocking) {
      knocks++;
      try { const c = await openWebRepl(HOST, WS_PORT, 'knock', { timeout: 1200 }); c.sock.destroy(); } catch (_) { /* turned away, as it should be */ }
      await sleep(400);
    }
  })();
  await click(`${up} [data-action=sync]`);
  const synced = await until(async () => { const t = await out(); return /Synced: 3 files uploaded/.test(t) ? t : /Synced: the board already|rror/.test(t) ? t : null; }, 120000);
  knocking = false;
  await knocker;
  check('Sync uploads the three test files', !!synced && /Synced: 3 files uploaded/.test(synced), (await out()).slice(-300));
  const noteHist = await W((id) => new TextDecoder().decode(window.__espWorkbench.devices.get(id).console.history()), wid);
  check(`…while another client knocked ${knocks} times: the board's notices are taken out and noted once`, knocks >= 3 && !/Concurrent/.test(synced || '')
    && /WebREPL turned away [\d.]+: it takes one client at a time/.test(noteHist) && !/Concurrent WebREPL/.test(noteHist), noteHist.slice(-200));
  await idle();
  await click(`${up} [data-action=compare]`);
  await idle();
  check('…and Compare finds them the same (SHA-256 on the board)', (await app.locator(`${up} [data-role=project-files] .ew-badge.ok`).count()) === 3, await text(`${up} [data-role=project-files]`));
  await app.locator(`${up} [data-rel="wb_wifi_test.py"]`).click({ force: true });
  const m1 = (await out()).length;
  await click(`${up} [data-action=run]`);
  const ran = await until(async () => { const t = (await out()).slice(m1); return /ValueError: expected/.test(t) ? t : null; }, 60000);
  check('Run (3 KB of mixed UTF-8) prints its output, then the error', !!ran && new RegExp(`wifi test ${[...PAD].length} °C ✓`).test(ran), ran || (await out()).slice(-300));
  await idle();
  await app.locator(`${up} [data-rel="wb_wifi_small.py"]`).click({ force: true });
  const m0 = (await out()).length;
  await click(`${up} [data-action=run]`);
  const small = await until(async () => { const t = (await out()).slice(m0); return /Done\./.test(t) ? t : null; }, 20000);
  check('Run of a small file (not staged): characters beyond ASCII arrive intact', !!small && /small 21 °C ✓ 😀/.test(small), small || (await out()).slice(-200));
  await idle();
  await app.locator(`${up} [data-rel="wb_wifi_loop.py"]`).click({ force: true });
  const m2 = (await out()).length;
  await click(`${up} [data-action=run]`);
  check('a loop streams its output', !!await until(async () => /tick 3/.test((await out()).slice(m2)), 15000), (await out()).slice(-200));
  await click(`${up} [data-action=stop]`);
  check('Stop interrupts it, and its finally runs', !!await until(async () => { const t = (await out()).slice(m2); return /tidied up/.test(t) && /Stopped\./.test(t); }, 15000), (await out()).slice(-200));
  await idle();
  await page.screenshot({ path: `${OUT}/micropython.png` });
  await click('[data-tab=console]');
  const cw = `[data-pane=console][data-device=${wid}]`;
  await until(async () => /Over Wi-Fi/.test(await text(`${cw} [data-status=console]`)), 5000);
  const hist = () => W((id) => new TextDecoder().decode(window.__espWorkbench.devices.get(id).console.history()), wid);
  await $(`${cw} [data-role=send-line]`).fill('print(6 * 7, "wifi")');
  await $(`${cw} [data-role=send-line]`).press('Enter');
  check('a Console line gets its answer over Wi-Fi', !!await until(async () => /\r\n42 wifi\r\n>>> /.test(await hist()), 8000), (await hist()).slice(-200));
  await page.screenshot({ path: `${OUT}/console.png` });
  // Clean up: the test files off the board.
  await click('[data-tab=upy]');
  dialogAnswer = true;
  for (const f of ['/wb_wifi_test.py', '/wb_wifi_loop.py', '/wb_wifi_small.py']) {
    await idle();
    await app.locator(`${up} [data-role=board-files] [data-path="${f}"]`).click({ force: true });
    await click(`${up} [data-action=delete-board-file]`);
    await until(async () => !(await text(`${up} [data-role=board-files]`)).includes(f.slice(1)), 20000);
  }
  dialogAnswer = null;
  await idle();
  check('the test files are gone and the board\'s own files are as they were', (await text(`${up} [data-role=board-files]`)) === filesBefore, `${filesBefore} → ${await text(`${up} [data-role=board-files]`)}`);
  await click('[data-action=close-port]');
  check('Hang up closes WebREPL', !!await until(() => W((id) => window.__espWorkbench.devices.get(id).link === null, wid), 5000));
  const api = await fetch(`http://${HOST}${u.port ? `:${u.port}` : ''}/api/files`, { headers: { 'X-WB': '1', 'X-Key': KEY } }).then(async (r) => ({ status: r.status, body: await r.text() }), (e) => ({ status: 0, body: String(e) }));
  check('the board\'s web file manager still lists its files (the Workbench left its names alone)', api.status === 200 && /"files"/.test(api.body), `${api.status} ${api.body.slice(0, 120)}`);
} catch (e) {
  failed++;
  console.log(`FAIL  the test stopped: ${e.message}`);
  if (app) { try { await page.screenshot({ path: `${OUT}/stopped.png` }); } catch (_) { /* gone */ } }
}
check('no WebSocket errors in the console', !consoleLines.some((l) => /utf-8|failed/i.test(l)), consoleLines.join(' / '));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
