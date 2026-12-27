// Shared setup for ESP Workbench tests on a real board: the pyserial bridge (serial-bridge.py),
// the page's stand-in Web Serial port (serial-bridge-port.js) and the app's window.
// Used by test-esp-workbench-hw.mjs and debug-esp-hw-backup.mjs.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ensureApp } from '../security/lib/harness.mjs';

export const PY = process.env.PYTHON || '.venv/bin/python';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (fn, timeout = 15000, every = 150) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(every)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

// Starts the bridge for `port`. Data and gone/back events go to the page once attach(page) ran.
export function startBridge(port) {
  const proc = spawn(PY, ['testing/scripts/lib/serial-bridge.py', port], { stdio: ['pipe', 'pipe', 'inherit'] });
  const acks = new Map(), log = [];
  let nextId = 1, page = null, chain = Promise.resolve(), lostPushes = 0;
  const relay = (fn, arg) => { chain = chain.then(() => page.evaluate(fn, arg)).catch(() => { lostPushes++; }); };
  createInterface({ input: proc.stdout }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch (_) { return; }
    if (m.ev === 'ack') { const a = acks.get(m.id); if (a) { acks.delete(m.id); if (m.err) a.reject(new Error(m.err)); else a.resolve(m.value === undefined ? true : m.value); } return; }
    if (!page) return;
    if (m.ev === 'data') return relay((x) => window.__bridgeSerial.push(x), m.b64);
    if (m.ev === 'gone' || m.ev === 'back') { log.push(m.ev); return relay((e) => (e === 'gone' ? window.__bridgeSerial.lost() : window.__bridgeSerial.back()), m.ev); }
    if (m.ev === 'log') log.push(m.msg);
  });
  const send = (msg) => new Promise((resolve, reject) => { const id = nextId++; acks.set(id, { resolve, reject }); proc.stdin.write(`${JSON.stringify({ ...msg, id })}\n`); });
  return {
    send,
    log,
    attach(p) { page = p; },
    // Bytes counted at each hop: the port (bridge), the relay, the page's port.
    async stats() {
      const b = await send({ op: 'stats' }).catch((e) => ({ err: e.message }));
      const pg = page ? await page.evaluate(() => ({ rx: window.__bridgeSerial.rx, tx: window.__bridgeSerial.tx, dropped: window.__bridgeSerial.dropped })).catch(() => null) : null;
      return { bridge: b, page: pg, lostPushes };
    },
    async close() { try { proc.stdin.end(); } catch (_) { /* gone */ } await sleep(400); proc.kill(); },
  };
}

// A browser on BASE with the bridge's port, the desktop up and ESP Workbench open (maximized).
export async function openWorkbench(BASE, bridge, { viewport = { width: 1440, height: 920 } } = {}) {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport });
  await context.addInitScript({ path: 'testing/scripts/lib/serial-bridge-port.js' });
  await context.exposeBinding('__serialBridge', (_src, msg) => bridge.send(msg));
  const page = await context.newPage();
  bridge.attach(page);
  const errors = [];
  const dialog = { answer: null }; // null: dismiss; true: accept; a string: a prompt's answer
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
  page.on('dialog', (d) => { if (dialog.answer === null) d.dismiss().catch(() => {}); else d.accept(typeof dialog.answer === 'string' ? dialog.answer : undefined).catch(() => {}); });
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
  const installed = await ensureApp(page, 'esp-workbench', 'ui.esp-workbench');
  await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
  const app = await until(async () => { for (const f of page.frames()) if (await f.locator('.ew-app').count().catch(() => 0)) return f; return null; }, 20000);
  await page.evaluate(() => { const w = [...document.querySelectorAll('.window')].pop(); const h = w && w.querySelector('.window-header'); if (h) h.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  const $ = (sel) => app.locator(sel).first();
  const ui = {
    $,
    click: (sel) => $(sel).click({ force: true }),
    text: (sel) => $(sel).textContent().catch(() => ''),
    tab: async (id) => { await $(`[data-tab=${id}]`).click({ force: true }); await sleep(250); },
    flashLog: () => $('[data-role=flash-log]').textContent().catch(() => ''),
    consoleText: () => app.evaluate(() => new TextDecoder().decode(window.__espWorkbench.ctx.device.console.history())),
    vfs: (fn, arg) => page.evaluate(fn, arg),
  };
  return { browser, context, page, app, errors, dialog, installed, ui };
}
