// Opens a site in the Web Browser through wos-proxy (started here, state in testing/.cache) and saves a
// screenshot: testing/screenshots/web-browser-debug.png. For trying real sites by hand; not in the suite.
// Usage: node testing/scripts/debug-web-browser.mjs [os-port] [url] [light|dark]
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const [osPort = '8096', url = 'https://en.wikipedia.org/wiki/Web_browser', mode = 'light'] = process.argv.slice(2);
const BASE = `http://localhost:${osPort}`;
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/web-browser-debug');
mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const proxy = spawn(process.execPath, [join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), '--origin', BASE, '--port', String(port), '--state', join(WORK, 'proxy.json')], { stdio: ['ignore', 'pipe', 'inherit'] });
proxy.stdout.on('data', (d) => process.stdout.write(String(d).split('\n').filter((l) => /\] web:/.test(l)).map((l) => l + '\n').join('')));
await sleep(800);
const { token } = JSON.parse(readFileSync(join(WORK, 'proxy.json'), 'utf8'));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('page error:', e.message));
try {
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), mode);
  await ensureApp(page, 'web-browser', 'ui.web-browser');
  await page.evaluate((line) => {
    const fs = window.platform.host.getFS(); let dir = '';
    for (const p of ['home', 'user1', '.config', 'wos-proxy']) { dir += '/' + p; if (!fs.existsSync(dir)) fs.mkdirSync(dir); }
    fs.writeFileSync(dir + '/pairing.json', JSON.stringify({ url: `http://127.0.0.1:${line}`.split('#')[0], token: line.split('#')[1] }));
  }, `${port}#${token}`);
  await page.evaluate((u) => window.platform.host.openWindow('ui.web-browser', u), url);
  await sleep(8000);
  let tabs = null;
  for (const f of page.frames()) { tabs = await f.evaluate(() => window.__webBrowser && window.__webBrowser.tabs).catch(() => null); if (tabs) break; }
  console.log(JSON.stringify(tabs, null, 1));
  await page.screenshot({ path: join(REPO, 'testing/screenshots/web-browser-debug.png') });
} finally {
  await browser.close();
  proxy.kill('SIGINT');
}
