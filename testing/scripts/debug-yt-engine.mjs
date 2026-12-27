// Drives YouTube Player's download engine worker directly (no window): Pyodide + yt-dlp + the proxy +
// ffmpeg.wasm, against the fake video site. Prints every message the worker sends.
//   node testing/scripts/debug-yt-engine.mjs [base-url=http://localhost:8090] [choice=v360]
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { startFakeVideoSite } from './lib/fake-video-site.mjs';

const BASE = process.argv[2] || 'http://localhost:8090';
const CHOICE = process.argv[3] || 'v360';
const PROXY = 'docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs';

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

const site = await startFakeVideoSite();
const port = await freePort();
const dir = mkdtempSync(join(tmpdir(), 'wos-ytdl-proxy-'));
const child = spawn(process.execPath, [PROXY, '--port', String(port), '--state', join(dir, 'state.json')], {
  env: { ...process.env, WOS_YTDL_PROXY_TEST_ORIGIN: site.origin }, stdio: ['ignore', 'pipe', 'inherit'],
});
const line = await new Promise((ok, no) => {
  let out = '';
  child.stdout.on('data', (d) => { out += d; const m = out.match(/(http:\/\/127\.0\.0\.1:\d+)#(ytp_[\w-]+)/); if (m) ok({ url: m[1], token: m[2] }); });
  child.on('exit', (c) => no(new Error(`proxy exited ${c}`)));
});
console.log('proxy', line.url, 'site', site.origin);

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('console:', m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
const t0 = Date.now();
await page.exposeFunction('__log', (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s`, m));
const result = await page.evaluate(async ({ proxy, origin, url, choice }) => {
  const w = new Worker('/public/mount/opt/apps/youtube-player/engine-worker.js');
  const waiters = new Map();
  w.onmessage = (e) => {
    const m = e.data;
    const shown = { ...m };
    if (shown.buffer) shown.buffer = `<${shown.buffer.byteLength} bytes>`;
    if (shown.choices) shown.choices = JSON.stringify(shown.choices);
    if (m.t !== 'progress' || m.status !== 'downloading' || Math.random() < 0.2) window.__log(JSON.stringify(shown).slice(0, 400));
    if (m.t === 'result' && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
    if (m.t === 'failed') for (const f of waiters.values()) f({ ok: false, error: m.error });
  };
  w.onerror = (e) => window.__log(`worker error: ${e.message}`);
  const ask = (msg) => new Promise((ok) => { waiters.set(msg.id, ok); w.postMessage(msg); });
  w.postMessage({ t: 'init', proxy, testOrigins: [origin] });
  const info = await ask({ t: 'info', id: 'i1', url });
  if (!info.ok) return { info };
  const dl = await ask({ t: 'download', id: 'd1', url, video_id: info.video_id, choice });
  const bytes = dl.buffer ? Array.from(new Uint8Array(dl.buffer)) : null;
  const gone = await ask({ t: 'info', id: 'i2', url: url.replace('video.mpd', 'gone.mpd') });
  return { info: { ...info }, dl: { ...dl, buffer: undefined }, bytes, gone };
}, { proxy: line, origin: site.origin, url: site.url, choice: CHOICE });

console.log('info:', JSON.stringify(result.info).slice(0, 600));
console.log('download:', JSON.stringify(result.dl));
console.log('gone:', JSON.stringify(result.gone));
if (result.bytes) {
  const out = join(dir, `out.${result.dl.ext}`);
  writeFileSync(out, Buffer.from(result.bytes));
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height', '-of', 'compact', out], { encoding: 'utf8' });
  console.log('ffprobe:', probe.stdout.trim() || probe.stderr.trim());
}
await browser.close();
child.kill();
await site.close();
console.log('site requests:', site.requests.length, site.requests.slice(0, 6).map((r) => `${r.method} ${r.path} ${r.range || ''}`).join(' | '));
