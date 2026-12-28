// One pairing for every app: wos-proxy's line pasted into one app pairs the others, in the OS itself.
// Starts wos-proxy (its own port and state in testing/.cache), boots the OS from a static server of docs/,
// installs the four apps and checks, in a fresh profile:
// - YouTube Player: its Download panel takes the line; relay.json then names /ytdl, and the line is
//   shared (~/.config/wos-proxy/pairing.json);
// - Claude: the Bridge tab is already filled with that line, and connecting reaches the bridge under /claude;
// - Remote Machines: finds the SSH bridge under /ssh by itself and says it's running;
// - ESP Workbench: the Wi-Fi form's relay hint is already filled with the line;
// and in a second fresh profile, the other way round: the line pasted on Remote Machines' first screen
// pairs it (address saved, the bridge running) and YouTube Player then uses it too.
// Usage: BASE_URL=http://localhost:8096 node testing/scripts/test-wos-proxy-apps.mjs
//        (node testing/scripts/perf/static-server.mjs 8096)
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8096').replace(/\/$/, '');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/wos-proxy-apps');
const SHOTS = join(REPO, 'testing/screenshots');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { try { const v = await fn(); if (v) return v; } catch (_) { /* again */ } } return null; };
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const PORT = await freePort();
const STATE = join(WORK, 'proxy.json');
let proxy = null;
let proxyOut = '';
async function startProxy(...extra) {
  if (proxy) { const gone = new Promise((r) => proxy.once('exit', r)); proxy.kill('SIGINT'); await gone; }
  proxyOut = '';
  proxy = spawn(process.execPath, [join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), '--origin', BASE, '--port', String(PORT), '--state', STATE, ...extra]);
  proxy.stdout.on('data', (d) => { proxyOut += d; });
  proxy.stderr.on('data', (d) => { proxyOut += d; });
  await until(() => /Paste this line/.test(proxyOut), 8000);
  return JSON.parse(readFileSync(STATE, 'utf8')).token;
}
process.on('exit', () => { try { proxy.kill('SIGKILL'); } catch (_) { /* gone */ } });
const token = await startProxy();
const LINE = `http://127.0.0.1:${PORT}#${token}`;
check('wos-proxy runs and prints its line', proxyOut.includes(LINE), proxyOut);

const SHARED = '/home/user1/.config/wos-proxy/pairing.json';
const browser = await chromium.launch();
const { ensureApp } = await import('./security/lib/harness.mjs');

async function boot() {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  for (const [id, cmd] of [['youtube-player', 'ui.youtube-player'], ['claude', 'ui.claude'], ['esp-workbench', 'ui.esp-workbench'], ['remote-machines', 'ui.remote-machines']]) {
    await ensureApp(page, id, cmd);
  }
  const frameWith = async (selector, ms = 20000) => until(async () => { for (const f of page.frames()) if (await f.locator(selector).count().catch(() => 0)) return f; return null; }, ms);
  const read = (p) => page.evaluate((x) => { try { return window.platform.host.getFS().readFileSync(x, 'utf8'); } catch (_) { return null; } }, p);
  const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach((w) => w.remove()));
  return { context, page, errors, frameWith, read, closeAll };
}

try {
  // ── Profile 1: paste into YouTube Player, the rest follow ───────────────────
  let { context, page, errors, frameWith, read, closeAll } = await boot();
  await page.evaluate(() => window.platform.host.openWindow('ui.youtube-player'));
  let f = await frameWith('#dl-btn, [data-action="download"]');
  await f.evaluate(() => window.__youtubePlayerApp.downloads.open());
  await frameWith('input[name="pairing"]');
  await f.locator('input[name="pairing"]').fill(LINE);
  await f.locator('[data-action="connect"]').click({ force: true });
  const relay = await until(async () => { const j = JSON.parse(await read('/home/user1/.local/share/youtube-player/relay.json') || 'null'); return j && j.token ? j : null; });
  check('YouTube Player: the line connects; relay.json names /ytdl', relay && relay.url === `http://127.0.0.1:${PORT}/ytdl` && relay.token === token, JSON.stringify(relay));
  const shared = JSON.parse(await read(SHARED) || 'null');
  check('…and the line is shared with the other apps', shared && shared.url === `http://127.0.0.1:${PORT}` && shared.token === token, JSON.stringify(shared));
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, 'wos-proxy-apps-youtube.png') });
  await closeAll();

  await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
  f = await frameWith('.claude [data-screen]');
  if (f && !(await f.locator('[data-screen="bridge-setup"]').count())) await f.click('[data-mode="bridge"]', { force: true });
  f = await frameWith('.claude [data-screen="bridge-setup"]');
  const prefilled = f ? await f.locator('input[name="bridge-line"]').inputValue() : '';
  check('Claude: the Bridge tab is already filled with the shared line', prefilled === LINE, prefilled);
  await f.click('[data-action="connect-bridge"]', { force: true });
  f = await frameWith('.claude .cl-empty');
  const bridgeJson = JSON.parse(await read('/home/user1/.local/share/claude/bridge.json') || '{}');
  check('…and connecting reaches the bridge under /claude', !!f && bridgeJson.url === `http://127.0.0.1:${PORT}/claude` && bridgeJson.token === token, JSON.stringify(bridgeJson));
  const pill = await until(async () => { const t = await f.locator('[data-control="bridge"]').textContent(); return /No agent listening/.test(t) && t; });
  check('…which answers (no agent listening yet)', !!pill, String(pill));
  await closeAll();

  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  f = await frameWith('.step');
  const running = await until(async () => { const t = await f.locator('.step').first().textContent(); return /The SSH bridge is running/.test(t) && t; }, 20000);
  check('Remote Machines: finds the SSH bridge under /ssh by itself', !!running && running.includes(`http://127.0.0.1:${PORT}/ssh`), String(running).slice(0, 200));
  const sideAddr = await f.locator('.addr').first().textContent();
  check('…and its sidebar shows that address', sideAddr === `http://127.0.0.1:${PORT}/ssh`, sideAddr);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, 'wos-proxy-apps-remote-machines.png') });
  await closeAll();

  await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
  f = await frameWith('[data-tab]');
  await f.locator('[data-tab^="micropython"], [data-tab="micropython"]').first().click({ force: true }).catch(() => {});
  // The relay hint shows only on HTTPS pages; tell the form a relay is needed, as on the deployed site.
  await f.evaluate(() => { try { window.__espWorkbench.ctx.load('webrepl').relayNeeded = () => true; } catch (_) {} });
  await f.locator('[data-action="wifi"]').first().click({ force: true }).catch(() => {});
  const wosField = await until(async () => (await f.locator('[data-field="wos-line"]').count()) && f.locator('[data-field="wos-line"]'), 8000);
  const espLine = wosField ? await wosField.inputValue() : '';
  check('ESP Workbench: the Wi-Fi relay hint is already filled with the shared line', espLine === LINE, espLine);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, 'wos-proxy-apps-esp.png') });
  check('no page errors (profile 1)', errors.length === 0, errors.join(' | '));
  await context.close();

  // ── Profile 2: paste on Remote Machines' first screen, YouTube Player follows ─
  ({ context, page, errors, frameWith, read, closeAll } = await boot());
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  f = await frameWith('[data-field="wos-line"]', 25000);
  check('Remote Machines without a bridge: a field for wos-proxy\'s line', !!f);
  await f.locator('[data-field="wos-line"]').fill(LINE);
  await f.locator('[data-action="use-wos-line"]').click({ force: true });
  const running2 = await until(async () => { const t = await f.locator('.step').first().textContent(); return /The SSH bridge is running/.test(t) && t; }, 20000);
  const rmSettings = JSON.parse(await read('/home/user1/.local/share/remote-machines/settings.json') || '{}');
  check('…pasting it pairs it: the address saved, the bridge running', !!running2 && rmSettings.bridgeUrl === `http://127.0.0.1:${PORT}/ssh`, JSON.stringify(rmSettings));
  check('…and shares the line', JSON.parse(await read(SHARED) || '{}').token === token);
  await closeAll();
  await page.evaluate(() => window.platform.host.openWindow('ui.youtube-player'));
  f = await frameWith('#dl-btn, [data-action="download"]');
  await f.evaluate(() => window.__youtubePlayerApp.downloads.open());
  const yRelay = await until(() => f.evaluate(() => window.__youtubePlayerApp.downloads.api().relay()), 10000);
  check('YouTube Player then uses it without pasting', yRelay && yRelay.url === `http://127.0.0.1:${PORT}/ytdl`, JSON.stringify(yRelay));
  const yCheck = await f.evaluate(() => window.__youtubePlayerApp.downloads.api().checkRelay());
  check('…and the relay answers through it', yCheck && yCheck.ok === true, JSON.stringify(yCheck));
  await closeAll();

  // A new code (--new-code), pasted into Claude only: YouTube Player, paired with the old one, follows it.
  // Its own relay.json first, as pasting the old line into it writes.
  await page.evaluate(([u, t]) => {
    const fs = window.platform.host.getFS();
    let dir = '';
    for (const part of '/home/user1/.local/share/youtube-player'.split('/').filter(Boolean)) { dir += '/' + part; if (!fs.existsSync(dir)) fs.mkdirSync(dir); }
    fs.writeFileSync(dir + '/relay.json', JSON.stringify({ url: u, token: t }));
  }, [`http://127.0.0.1:${PORT}/ytdl`, token]);
  const token2 = await startProxy('--new-code');
  const LINE2 = `http://127.0.0.1:${PORT}#${token2}`;
  check('--new-code: same port, another code', token2 !== token && proxyOut.includes(LINE2));
  await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
  f = await frameWith('.claude [data-screen]');
  if (f && !(await f.locator('[data-screen="bridge-setup"]').count())) await f.click('[data-mode="bridge"]', { force: true });
  f = await frameWith('.claude [data-screen="bridge-setup"]');
  await f.locator('input[name="bridge-line"]').fill(LINE2);
  await f.click('[data-action="connect-bridge"]', { force: true });
  await frameWith('.claude .cl-empty');
  check('…pasted into Claude, it is shared', JSON.parse(await read(SHARED) || '{}').token === token2);
  await closeAll();
  await page.evaluate(() => window.platform.host.openWindow('ui.youtube-player'));
  f = await frameWith('#dl-btn, [data-action="download"]');
  await f.evaluate(() => window.__youtubePlayerApp.downloads.open());
  const y2 = await f.evaluate(() => window.__youtubePlayerApp.downloads.api().checkRelay());
  check('YouTube Player, paired with the old code, follows the new one', y2 && y2.ok === true, JSON.stringify(y2));
  check('no page errors (profile 2)', errors.length === 0, errors.join(' | '));
  await context.close();
} finally {
  await browser.close();
  proxy.kill('SIGINT');
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
