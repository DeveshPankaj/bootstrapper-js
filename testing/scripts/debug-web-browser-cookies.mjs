// A site's own cookies in the Web Browser (through wos-proxy and its service worker): logs each request
// the site gets (path, Sec-Fetch-Dest, Cookie) and what the page sees. For debugging; not in the suite.
// Usage: node testing/scripts/debug-web-browser-cookies.mjs [os-port]
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const [osPort = '8096'] = process.argv.slice(2);
const BASE = `http://localhost:${osPort}`;
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/web-browser-cookies');
mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const PS = await freePort(), port = await freePort();
const site = http.createServer((req, res) => {
  console.log(`site: ${req.method} ${req.url} dest=${req.headers['sec-fetch-dest']} mode=${req.headers['sec-fetch-mode']} cookie=${req.headers.cookie || ''}`);
  if (req.url === '/whoami') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ cookie: req.headers.cookie || '' })); }
  res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': [`p${req.url.replace(/\W/g, '') || 'home'}=1; Path=/`] });
  res.end(`<!doctype html><html><head><title>page ${req.url}</title></head><body>${req.url}</body></html>`);
}).listen(PS, '127.0.0.1');
const proxy = spawn(process.execPath, [join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), '--origin', BASE, '--port', String(port), '--state', join(WORK, 'proxy.json')], { stdio: ['ignore', 'ignore', 'inherit'] });
await sleep(800);
const { token } = JSON.parse(readFileSync(join(WORK, 'proxy.json'), 'utf8'));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
page.on('console', (m) => { if (!m.location()?.url?.startsWith(BASE)) console.log('console:', m.type(), m.text().slice(0, 200)); });
try {
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  await ensureApp(page, 'web-browser', 'ui.web-browser');
  await page.evaluate((line) => {
    const fs = window.platform.host.getFS(); let dir = '';
    for (const p of ['home', 'user1', '.config', 'wos-proxy']) { dir += '/' + p; if (!fs.existsSync(dir)) fs.mkdirSync(dir); }
    fs.writeFileSync(dir + '/pairing.json', JSON.stringify({ url: `http://127.0.0.1:${line}`.split('#')[0], token: line.split('#')[1] }));
  }, `${port}#${token}`);
  await page.evaluate((u) => window.platform.host.openWindow('ui.web-browser', u), `http://127.0.0.1:${PS}/`);
  await sleep(4000);
  const frame = () => page.frames().find((f) => /[a-f0-9]{32}\.localhost/.test(f.url()));
  const look = async (label) => { const f = frame(); console.log(`${label}: frame ${f && f.url()} controller=${await f.evaluate(() => !!navigator.serviceWorker.controller)} document.cookie=${await f.evaluate(() => document.cookie)} whoami=${JSON.stringify(await f.evaluate(() => fetch('/whoami').then((r) => r.json())))}`); };
  await look('home');
  for (const f of page.frames()) { const wb = await f.evaluate(() => !!window.__webBrowser).catch(() => false); if (wb) { await f.evaluate((u) => window.__webBrowser.open(u), `http://127.0.0.1:${PS}/second`); break; } }
  await sleep(3000);
  await look('second');
  const f = frame();
  await f.evaluate(() => { location.href = '/third'; });
  await sleep(3000);
  await look('third (location in the page)');
} finally {
  await browser.close();
  proxy.kill('SIGINT');
  site.close();
}
