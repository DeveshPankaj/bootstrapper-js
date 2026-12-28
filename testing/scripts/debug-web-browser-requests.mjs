// Which requests of a proxied site really go through wos-proxy? Opens a site in the Web Browser through
// wos-proxy (started here, state in testing/.cache), optionally types a search into its first text field,
// and lists every request the site's frames make: through the proxy (<id>.localhost) or straight to the
// real server (those fail on CORS or framing), plus console errors and failed requests.
// Screenshots: testing/screenshots/web-browser-requests-{open,search}.png. For debugging; not in the suite.
// Usage: node testing/scripts/debug-web-browser-requests.mjs [os-port] [url] [search text]
//        e.g. node testing/scripts/debug-web-browser-requests.mjs 8097 https://images.google.com cats
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const [osPort = '8096', url = 'https://images.google.com', search = ''] = process.argv.slice(2);
const BASE = `http://localhost:${osPort}`;
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/web-browser-requests');
mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const proxy = spawn(process.execPath, [join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), '--origin', BASE, '--port', String(port), '--state', join(WORK, 'proxy.json')], { stdio: ['ignore', 'pipe', 'inherit'] });
const proxyLog = [];
proxy.stdout.on('data', (d) => { for (const l of String(d).split('\n')) if (/\] web:/.test(l)) proxyLog.push(l); });
await sleep(800);
const { token } = JSON.parse(readFileSync(join(WORK, 'proxy.json'), 'utf8'));
const siteOrigin = new RegExp(`^https?://[a-f0-9]{32}\\.localhost:${port}/`);
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();

// Requests from the site's frames (any frame that isn't the OS page itself)
const fromSite = (req) => { const f = req.frame(); return f && f !== page.mainFrame() && !f.url().startsWith(BASE) && !f.url().startsWith('about:'); };
const requests = [];
const failures = [];
const consoleErrors = [];
let phase = 'open';
// Through the proxy: a request to the site's own origin, or one the site's service worker answered
// (it sends requests for other hosts through /__wos/f/…).
const seen = new Map();
page.on('request', (req) => { if (fromSite(req)) { const r = { phase, via: siteOrigin.test(req.url()) ? 'proxy' : 'DIRECT', type: req.resourceType(), method: req.method(), url: req.url().slice(0, 200), frame: req.frame().url().slice(0, 80) }; seen.set(req, r); requests.push(r); } });
page.on('requestfinished', async (req) => { const r = seen.get(req); const res = r && await req.response().catch(() => null); if (res && res.fromServiceWorker()) r.via = 'proxy'; });
page.on('requestfailed', (req) => { if (fromSite(req)) failures.push({ phase, url: req.url().slice(0, 200), error: req.failure()?.errorText }); });
page.on('response', (res) => { const req = res.request(); if (fromSite(req) && res.status() >= 400) failures.push({ phase, url: req.url().slice(0, 200), status: res.status() }); });
page.on('console', (m) => { if (m.type() === 'error' && !m.location()?.url?.startsWith(BASE)) consoleErrors.push({ phase, text: m.text().slice(0, 300) }); });
page.on('pageerror', (e) => consoleErrors.push({ phase, text: `page error: ${e.message.slice(0, 300)}` }));

const report = () => {
  for (const p of ['open', 'search']) {
    const rs = requests.filter((r) => r.phase === p);
    if (!rs.length) continue;
    const direct = rs.filter((r) => r.via === 'DIRECT');
    console.log(`\n== ${p}: ${rs.length} requests from the site, ${rs.filter((r) => r.via === 'proxy' && !siteOrigin.test(r.url)).length} of them to other hosts through the service worker, ${direct.length} straight to the real server`);
    for (const r of direct.slice(0, 40)) console.log(`  DIRECT ${r.type.padEnd(10)} ${r.method} ${r.url}`);
    const hosts = {};
    for (const r of direct) { try { const h = new URL(r.url).host; hosts[h] = (hosts[h] || 0) + 1; } catch (_) { /* data: etc. */ } }
    if (direct.length) console.log('  by host:', JSON.stringify(hosts));
  }
  console.log(`\n== failed (${failures.length})`);
  for (const f of failures.slice(0, 40)) console.log(`  [${f.phase}] ${f.status || f.error} ${f.url}`);
  console.log(`\n== console errors (${consoleErrors.length})`);
  for (const c of consoleErrors.slice(0, 30)) console.log(`  [${c.phase}] ${c.text}`);
  console.log(`\n== wos-proxy /web log (last 15)\n${proxyLog.slice(-15).join('\n')}`);
  writeFileSync(join(WORK, 'requests.json'), JSON.stringify({ requests, failures, consoleErrors, proxyLog }, null, 1));
  console.log(`\nAll of it: ${join(WORK, 'requests.json')}`);
};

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
  await page.evaluate((u) => window.platform.host.openWindow('ui.web-browser', u), url);
  await sleep(8000);
  await page.screenshot({ path: join(REPO, 'testing/screenshots/web-browser-requests-open.png') });
  const site = page.frames().find((f) => siteOrigin.test(f.url()));
  console.log('site frame:', site ? site.url() : '(none: the site never loaded through the proxy)');
  if (search && site) {
    phase = 'search';
    const field = site.locator('textarea[name=q], input[name=q], input[type=search], input[type=text]').first();
    await field.click({ force: true });
    await field.fill(search);
    await field.press('Enter');
    await sleep(8000);
    const now = page.frames().filter((f) => f !== page.mainFrame() && !f.url().startsWith(BASE) && f.url() !== 'about:blank').map((f) => f.url().slice(0, 160));
    console.log('frames after the search:', JSON.stringify(now, null, 1));
    let tabs = null;
    for (const f of page.frames()) { tabs = await f.evaluate(() => window.__webBrowser && window.__webBrowser.tabs).catch(() => null); if (tabs) break; }
    console.log('tabs:', JSON.stringify(tabs));
    await page.screenshot({ path: join(REPO, 'testing/screenshots/web-browser-requests-search.png') });
  }
  report();
} finally {
  await browser.close();
  proxy.kill('SIGINT');
}
