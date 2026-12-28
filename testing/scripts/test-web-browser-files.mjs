// Web Browser (ui.web-browser) showing files of this OS: Open with › Web Browser, or a /path in the address bar.
//   - it's offered for .html / .svg / images / .txt (getCommandsForExtension), and takes no defaults;
//   - an HTML file opens as a tab at file:///…, in an opaque frame (no allow-same-origin, origin "null",
//     no way to the OS), with its stylesheet (and the image the CSS names), script and image from its
//     folder put in; nothing from a hidden folder in it or from outside it;
//   - links: another file opens in the tab (Back works), #id scrolls, target=_blank opens a tab, a web
//     link opens through the tab's route (Direct, against a local test site);
//   - a text file and an image from the address bar; a folder shows "Open in Files";
//   - a second open goes to the same window as a tab.
// Usage: BASE_URL=http://localhost:8096 node testing/scripts/test-web-browser-files.mjs
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8096').replace(/\/$/, '');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SHOTS = join(REPO, 'testing/screenshots');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { try { const v = await fn(); if (v) return v; } catch (_) { /* again */ } } return null; };
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

// A web site that may be framed (for a web link from a file, through Direct).
const PW = await freePort();
const WEB = `http://127.0.0.1:${PW}`;
const web = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>Web page</title><h1 id="w">web</h1>'); }).listen(PW, '127.0.0.1');

// 2×2 red PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';
const SITE = '/home/user1/wb-files';
const files = {
  [`${SITE}/index.html`]: `<!doctype html><html><head><meta charset="utf-8"><title>Files test</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<link rel="icon" href="logo.png">
<link rel="stylesheet" href="style.css">
<link rel="stylesheet" href=".hidden/evil.css">
<link rel="stylesheet" href="../outside.css">
<script src="script.js"></script>
</head><body>
<h1 id="top">Files test</h1>
<img id="logo" src="logo.png">
<a id="to-page2" href="page2.html">page 2</a>
<a id="to-sec" href="#sec">section</a>
<a id="to-img" href="sub/pic.png" target="_blank">picture</a>
<a id="to-web" href="${WEB}/">web</a>
<div style="height:3000px"></div><h2 id="sec">Section</h2>
</body></html>`,
  [`${SITE}/style.css`]: 'h1 { color: rgb(1, 2, 3); } body { background-image: url(logo.png); }',
  [`${SITE}/.hidden/evil.css`]: 'h1 { font-size: 99px; }',
  ['/home/user1/outside.css']: 'h1 { letter-spacing: 9px; }',
  [`${SITE}/script.js`]: 'document.documentElement.dataset.js = "ran";',
  [`${SITE}/page2.html`]: '<!doctype html><title>Page two</title><p id="p2">two</p>',
  [`${SITE}/notes.txt`]: 'plain <b>text</b>\nsecond line',
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));
const frameWith = async (test, ms = 20000) => until(async () => { for (const f of page.frames()) if (await f.evaluate(test).catch(() => false)) return f; return null; }, ms);
let app;
const activeTab = async () => app.evaluate(() => { const w = window.__webBrowser; return w.tabs.find((t) => t.id === w.active); });
const pageFrame = (title) => frameWith(new Function(`return document.title === ${JSON.stringify(title)} && location.href === 'about:srcdoc'`));

try {
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  check('installs from the registry', await ensureApp(page, 'web-browser', 'ui.web-browser'));
  await page.evaluate(({ files, png, site }) => {
    const fs = window.platform.host.getFS();
    for (const d of ['/home/user1/wb-files', '/home/user1/wb-files/.hidden', '/home/user1/wb-files/sub']) if (!fs.existsSync(d)) fs.mkdirSync(d);
    for (const [p, text] of Object.entries(files)) fs.writeFileSync(p, text);
    const bin = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    fs.writeFileSync(`${site}/logo.png`, Buffer.from(bin));
    fs.writeFileSync(`${site}/sub/pic.png`, Buffer.from(bin));
  }, { files, png: PNG, site: SITE });

  // ── Open with ──
  const offered = await page.evaluate(() => Object.fromEntries(['html', 'svg', 'png', 'txt', 'htm', 'xhtml', 'json', 'md'].map((x) => [x, window.platform.host.getCommandsForExtension(x).some((c) => c.name === 'ui.web-browser')])));
  check('offered in Open with for .html, .svg, .png, .txt', offered.html && offered.svg && offered.png && offered.txt, JSON.stringify(offered));
  check('…not for types without a system default (.htm, .xhtml, .json, .md)', !offered.htm && !offered.xhtml && !offered.json && !offered.md, JSON.stringify(offered));
  const viewers = await page.evaluate(() => ['/home/user1/a.html', '/home/user1/a.png', '/home/user1/a.txt', '/home/user1/a.svg'].map((p) => window.platform.host.getViewerCommand(p)));
  check('…and takes no file type\'s default', viewers.join() === 'ui.sandboxed-app,ui.imageviewer,ui.notepad,ui.imageviewer', viewers.join());

  // ── An HTML file ──
  await page.evaluate((p) => window.platform.host.openWindow('ui.web-browser', p), `${SITE}/index.html`);
  app = await frameWith(() => !!window.__webBrowser);
  let f = await pageFrame('Files test');
  let t = await until(async () => { const x = await activeTab(); return x.title === 'Files test' && x; });
  check('opens as a tab at file:///…', t && t.url === `file://${SITE}/index.html` && t.mode === 'file' && (await app.locator('[data-field="address"]').inputValue()) === t.url, JSON.stringify(t));
  const sandbox = await app.evaluate(() => window.__webBrowser.frame().getAttribute('sandbox'));
  check('…in an opaque frame', !/allow-same-origin/.test(sandbox) && (await f.evaluate(() => origin)) === 'null', sandbox);
  check('…that can\'t reach the OS', (await f.evaluate(() => { try { return String(!!window.parent.parent.platform); } catch (e) { return 'blocked'; } })) === 'blocked');
  const look = await f.evaluate(() => { const h = getComputedStyle(document.querySelector('h1')); return { color: h.color, size: h.fontSize, spacing: h.letterSpacing, bg: getComputedStyle(document.body).backgroundImage.slice(0, 30), js: document.documentElement.dataset.js || '', img: document.getElementById('logo').naturalWidth }; });
  check('its stylesheet, the image the CSS names, its script and its image are put in', look.color === 'rgb(1, 2, 3)' && /^url\("data:image\/png/.test(look.bg) && look.js === 'ran' && look.img === 2, JSON.stringify(look));
  check('…nothing from a hidden folder or from outside its folder', look.size !== '99px' && look.spacing !== '9px', JSON.stringify(look));
  check('…its icon on the tab', /^data:image\/png/.test(await app.locator('.wb-tab.on img.fav').getAttribute('src').catch(() => '')));
  await page.screenshot({ path: join(SHOTS, 'web-browser-file.png') });

  // ── Links ──
  await f.evaluate(() => document.getElementById('to-sec').click());
  const scrolled = await until(() => f.evaluate(() => scrollY > 1000));
  t = await activeTab();
  check('#id scrolls the page, no new entry', !!scrolled && t.entries.length === 1, JSON.stringify(t));
  await f.evaluate(() => document.getElementById('to-page2').click());
  t = await until(async () => { const x = await activeTab(); return x.title === 'Page two' && x; });
  check('a link to another file opens it in the tab', t && t.url === `file://${SITE}/page2.html` && t.entries.length === 2 && !!(await pageFrame('Page two')), JSON.stringify(t));
  await app.locator('[data-action="back"]').click({ force: true });
  t = await until(async () => { const x = await activeTab(); return x.title === 'Files test' && x; });
  check('Back', t && t.index === 0, JSON.stringify(t));
  f = await pageFrame('Files test');
  await f.evaluate(() => document.getElementById('to-img').click());
  t = await until(async () => { const tabs = await app.evaluate(() => window.__webBrowser.tabs); return tabs.length === 2 && tabs[1].title === 'pic.png' && tabs[1]; });
  check('target=_blank opens a tab (an image)', !!t && t.url === `file://${SITE}/sub/pic.png`, JSON.stringify(t));
  const img = await frameWith(() => document.title === 'pic.png' && document.querySelector('img')?.naturalWidth === 2);
  check('…and shows the image', !!img);

  // ── The address bar ──
  await app.locator('[data-field="address"]').fill(`${SITE}/notes.txt`);
  await app.locator('[data-field="address"]').press('Enter');
  const txt = await frameWith(() => document.title === 'notes.txt' && document.querySelector('pre')?.textContent === 'plain <b>text</b>\nsecond line');
  check('a /path in the address bar: a text file as text', !!txt);
  await app.locator('[data-field="address"]').fill(SITE);
  await app.locator('[data-field="address"]').press('Enter');
  const msg = await until(async () => { const x = await activeTab(); return /is a folder/.test(x.message) && x; });
  check('a folder: "Open in Files"', !!msg && (await app.locator('[data-role="message"] [data-action="show-in-files"]').count()) === 1, JSON.stringify(msg));

  // ── Another open goes to the same window ──
  await page.evaluate((p) => window.platform.host.openWindow('ui.web-browser', p), `${SITE}/page2.html`);
  t = await until(async () => { const tabs = await app.evaluate(() => window.__webBrowser.tabs); return tabs.length === 3 && tabs[2]; });
  const windows = await page.locator('.window[data-name="ui.web-browser"]').count();
  check('a second open: a tab of the same window', !!t && t.url === `file://${SITE}/page2.html` && windows === 1, `${windows} windows, ${JSON.stringify(t)}`);

  // ── A web link from a file, through the tab's route (Direct) ──
  await app.evaluate(() => { const w = window.__webBrowser; w.route('direct'); });
  await app.evaluate((u) => window.__webBrowser.open(u), `${SITE}/index.html`);
  f = await until(async () => { const fr = await (await app.evaluateHandle(() => window.__webBrowser.frame())).asElement().contentFrame(); return fr && (await fr.title()) === 'Files test' && fr; });   // this tab's (another tab has the page too)
  await f.evaluate(() => document.getElementById('to-web').click());
  t = await until(async () => { const x = await activeTab(); return x.url === `${WEB}/` && x; });
  const wf = await until(async () => { for (const fr of page.frames()) if (fr.url() === `${WEB}/` && (await fr.locator('#w').count().catch(() => 0))) return fr; return null; });
  check('a web link opens through the tab\'s route', !!t && t.mode === 'direct' && !!wf, JSON.stringify(t));

  await page.evaluate(() => { try { window.platform.host.getFS().unlinkSync('/home/user1/outside.css'); } catch (_) { /* gone */ } });
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL  ${String(e.message || e).split('\n')[0]}`);
  await page.screenshot({ path: join(SHOTS, 'web-browser-files-failed.png') }).catch(() => {});
} finally {
  await browser.close();
  web.close();
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
