// Live check of YouTube Player's download engine against real YouTube (not part of the suite: it
// needs the network and depends on YouTube). Uses "Me at the zoo" (19 s) by default.
//   node testing/scripts/check-youtube-downloads-live.mjs [base-url=http://localhost:8090] [video-id=jNQXAC9IVRw] [choice=lowest|v360|mp3|…] [--app]
// Runs the engine worker in a booted OS page with the app's solver sandbox (sandbox.js), through
// ytdl-proxy.mjs, and checks the result with ffprobe. With --app it goes through YouTube Player
// instead (plays the video, then the Download panel: pairing, look-up, download into Files), as a
// user would.
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const APP_MODE = process.argv.includes('--app');
const argv = process.argv.filter((a) => a !== '--app');
const BASE = argv[2] || 'http://localhost:8090';
const VIDEO = argv[3] || 'jNQXAC9IVRw';
const CHOICE = argv[4] || 'lowest';
const APP = 'docs/public/mount/opt/apps/youtube-player';

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const port = await freePort();
const dir = mkdtempSync(join(tmpdir(), 'wos-ytdl-live-'));
const child = spawn(process.execPath, [`${APP}/ytdl-proxy.mjs`, '--port', String(port), '--state', join(dir, 'state.json'), '--verbose'], { stdio: ['ignore', 'pipe', 'pipe'] });
let proxyLog = '';
child.stderr.on('data', (d) => { proxyLog += d; });
const proxy = await new Promise((ok, no) => {
  let out = '';
  child.stdout.on('data', (d) => { out += d; proxyLog += d; const m = out.match(/(http:\/\/127\.0\.0\.1:\d+)#(ytp_[\w-]+)/); if (m) ok({ url: m[1], token: m[2] }); });
  child.on('exit', (c) => no(new Error(`proxy exited ${c}`)));
});

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
const t0 = Date.now();
await page.exposeFunction('__log', (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s`, m));
const sandboxSource = readFileSync(`${APP}/sandbox.js`, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) { const v = await fn().catch(() => null); if (v) return v; } return null; };

// Through YouTube Player: play the video, open Download, pair, download the lowest video (or CHOICE) into Files.
async function viaApp() {
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 }).catch(() => {});
  if (!await ensureApp(page, 'youtube-player', 'ui.youtube-player')) throw new Error('could not install the app');
  await page.evaluate((v) => window.platform.host.openWindow('ui.youtube-player', `https://www.youtube.com/watch?v=${v}`), VIDEO);
  const f = await until(async () => page.frames().find((fr) => fr.url().includes('youtube-player/main.html')), 20000);
  await until(() => f.evaluate(() => !!window.__youtubePlayerApp && window.__youtubePlayerApp.downloads.target()), 20000);
  await f.locator('#dl-btn').click({ force: true });
  await f.locator('#dl-sheet input[name="pairing"]').fill(`${proxy.url}#${proxy.token}`);
  await f.locator('#dl-sheet [data-action="connect"]').click({ force: true });
  const api = '(window.__youtubePlayerApp.downloads.api())';
  const ok = await until(async () => (await f.locator('#dl-sheet [data-choice]').count()) > 0 || (await f.locator('#dl-sheet [data-status="dl-error"]').count()) > 0, 180000);
  const title = await f.locator('#dl-sheet .sheet-head small').textContent().catch(() => '');
  if (!ok || !await f.locator('#dl-sheet [data-choice]').count()) return { error: (await f.locator('#dl-sheet [data-status="dl-error"]').textContent().catch(() => '')) || 'no result', log: await f.evaluate(`${api}.test.log().slice(-6)`) };
  const choices = await f.locator('#dl-sheet [data-choice]').evaluateAll((els) => els.map((e) => e.dataset.choice));
  const videos = choices.filter((c) => c.startsWith('v'));
  const pick = CHOICE === 'lowest' ? videos[videos.length - 1] : CHOICE;
  await f.locator(`#dl-sheet [data-choice="${pick}"]`).click({ force: true });
  await f.locator('#dl-sheet [data-action="download"]').click({ force: true });
  const row = f.locator('#dl-sheet [data-download]').first();
  const state = await until(async () => { const s = await row.getAttribute('data-state'); return ['done', 'failed', 'cancelled'].includes(s) && s; }, 300000);
  const status = await row.locator('[data-status="download"]').textContent();
  const saved = await f.evaluate(`${api}.list()[0]`);
  const bytes = saved && saved.path ? await page.evaluate((p) => window.platform.host.getFS().readFileSync(p).toString('base64'), saved.path) : null;
  const sandbox = await f.evaluate(`${api}.test.sandbox()`);
  return { title, choices, pick, state, status, path: saved && saved.path, ext: saved && saved.ext, bytes: bytes && Array.from(Buffer.from(bytes, 'base64')), sandbox, log: await f.evaluate(`${api}.test.log().filter((l) => /jsc|Solving|ERROR|WARNING/i.test(l)).slice(-6)`) };
}

let result;
try {
  if (APP_MODE) {
    const r = await viaApp();
    console.log('app:', JSON.stringify({ ...r, bytes: r.bytes ? `<${r.bytes.length} bytes>` : null }));
    if (r.bytes) {
      const out = join(dir, `app.${r.ext}`);
      writeFileSync(out, Buffer.from(r.bytes));
      const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'compact', out], { encoding: 'utf8' });
      console.log('ffprobe:', probe.stdout.trim() || probe.stderr.trim());
    }
    await browser.close();
    child.kill();
    process.exit(r.state === 'done' ? 0 : 1);
  }
  result = await page.evaluate(async ({ proxy, url, choice, sandboxSource }) => {
    const module = { exports: {} };
    new Function('module', 'exports', sandboxSource)(module, module.exports);
    const solver = module.exports.createSolver(document);
    const w = new Worker('/public/mount/opt/apps/youtube-player/engine-worker.js');
    const waiters = new Map();
    let solves = 0;
    w.onmessage = async (e) => {
      const m = e.data;
      if (m.t === 'jsc') {
        solves++;
        const started = performance.now();
        try { const stdout = await solver.solve(m.code); w.postMessage({ t: 'jsc-result', id: m.id, ok: true, stdout }); window.__log(`solved in ${Math.round(performance.now() - started)} ms (${m.code.length} chars in, ${stdout.length} out)`); }
        catch (err) { w.postMessage({ t: 'jsc-result', id: m.id, ok: false, error: err.message }); window.__log(`solve failed: ${err.message}`); }
        return;
      }
      const shown = { ...m };
      if (shown.buffer) shown.buffer = `<${shown.buffer.byteLength} bytes>`;
      if (m.t !== 'progress' || Math.random() < 0.1) window.__log(JSON.stringify(shown).slice(0, 500));
      if (m.t === 'result' && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
      if (m.t === 'failed') for (const f of waiters.values()) f({ ok: false, error: m.error });
    };
    const ask = (msg) => new Promise((ok) => { waiters.set(msg.id, ok); w.postMessage(msg); });
    w.postMessage({ t: 'init', proxy });
    const info = await ask({ t: 'info', id: 'i1', url });
    if (!info.ok) return { info, solves, sandbox: solver.info() && { origin: solver.info().origin, storage: solver.info().storage } };
    const videos = info.choices.filter((c) => c.kind === 'video');
    const pick = choice === 'lowest' ? videos[videos.length - 1].id : choice;
    const dl = await ask({ t: 'download', id: 'd1', url, video_id: info.video_id, choice: pick });
    const bytes = dl.buffer ? Array.from(new Uint8Array(dl.buffer)) : null;
    const s = solver.info();
    return { info, pick, dl: { ...dl, buffer: undefined }, bytes, solves, sandbox: s && { origin: s.origin, storage: s.storage } };
  }, { proxy, url: `https://www.youtube.com/watch?v=${VIDEO}`, choice: CHOICE, sandboxSource });
} finally {
  await browser.close();
  child.kill();
}

console.log('info:', JSON.stringify(result.info).slice(0, 1200));
console.log('picked:', result.pick, 'download:', JSON.stringify(result.dl));
console.log('solves:', result.solves, 'sandbox:', JSON.stringify(result.sandbox));
if (result.bytes) {
  const out = join(dir, `out.${result.dl.ext}`);
  writeFileSync(out, Buffer.from(result.bytes));
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'compact', out], { encoding: 'utf8' });
  console.log('ffprobe:', probe.stdout.trim() || probe.stderr.trim());
}
const hosts = [...new Set([...proxyLog.matchAll(/^(?:\d{3}|ERR) [A-Z]+ ([^/\s:]+)/gm)].map((m) => m[1]))];
console.log('proxy hosts:', hosts.join(', '));
