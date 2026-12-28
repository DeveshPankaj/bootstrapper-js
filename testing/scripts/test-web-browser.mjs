// Web Browser (docs/public/mount/opt/apps/web-browser/, ui.web-browser) in the OS, against two local test
// sites, wos-proxy and the fake SSH bridge (no real machine, nothing on the internet):
//   - wos-proxy's /web on its own: opens a site at http://<id>.localhost:PORT, removes framing blockers,
//     lets its script run under the site's CSP, refuses itself and requests without the code;
//   - the start page pairs wos-proxy (and shares the line);
//   - through This computer: a site that refuses framing (X-Frame-Options, frame-ancestors, a strict CSP)
//     shows, at an origin that can't reach the OS; the address and title follow the page; Back / Forward;
//     a link to another site opens it as a site of its own in the same tab; target=_blank opens a tab; a
//     redirect to another site stays in the browser; Reload;
//   - Direct: a site that allows framing shows as it is;
//   - every request through the proxy: the first page load installs the site's service worker; a fetch to
//     another site without CORS headers, its scripts and images, a WebSocket and a redirect all go through
//     wos-proxy (/__wos/f/…); cookies of the two sites stay apart; a GET form, a POST form and
//     location = … to another site open it as a site of its own; a public site can't reach private hosts;
//   - through a machine: Remote Machines (fake bridge) connects web.test, and the site is fetched by it.
// Usage: BASE_URL=http://localhost:8096 node testing/scripts/test-web-browser.mjs
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
import { startFakeBridge } from './lib/fake-ssh-bridge.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8096').replace(/\/$/, '');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/web-browser');
const SHOTS = join(REPO, 'testing/screenshots');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { try { const v = await fn(); if (v) return v; } catch (_) { /* again */ } } return null; };
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

// ── Two test sites ───────────────────────────────────────────────────────────
const PA = await freePort(), PB = await freePort();
const A = `http://127.0.0.1:${PA}`, Bsite = `http://127.0.0.1:${PB}`;
const html = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const siteA = http.createServer((req, res) => {
  const via = req.headers['x-fake-machine'] || 'none';
  if (req.url === '/redirect') { res.writeHead(302, { location: `${Bsite}/landing` }); return res.end(); }
  const strict = { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" };
  if (req.url === '/page2') { res.writeHead(200, strict); return res.end(html('Site A page 2', `<p id="via">via ${via}</p>`)); }
  if (req.url === '/page3') { res.writeHead(200, strict); return res.end(html('Site A page 3', '')); }
  if (req.url === '/whoami') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ cookie: req.headers.cookie || '' })); }
  if (req.url === '/apis') {
    // No CSP here: the page reaches site B in every way a page can.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'set-cookie': 'ak=1; Path=/' });
    return res.end(html('Site A apis', `<img id="img" src="${Bsite}/pixel.svg"><script src="${Bsite}/lib.js"></script>
<form id="f-get" action="${Bsite}/landing" method="get"><input name="q" value="from-a"></form>
<form id="f-post" action="${Bsite}/echo" method="post"><input name="msg" value="posted from A"></form>`));
  }
  res.writeHead(200, strict);
  res.end(html('Site A home', `<p id="via">via ${via}</p><a id="to-page2" href="/page2">page 2</a> <a id="to-b" href="${Bsite}/">site B</a> <a id="blank" href="/page3" target="_blank">page 3</a>`));
}).listen(PA, '127.0.0.1');
const seenByB = [];   // { url, method, origin, cookie } of each request site B got
const siteB = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seenByB.push({ url: req.url, method: req.method, origin: req.headers.origin || '', cookie: req.headers.cookie || '' });
    const path = req.url.split('?')[0];
    // No CORS headers anywhere: only a proxy on the page's own origin gets these to the page.
    if (path === '/api') { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'bk=1; Path=/' }); return res.end(JSON.stringify({ from: 'B', method: req.method, origin: req.headers.origin || '', cookie: req.headers.cookie || '', body })); }
    if (path === '/hop') { res.writeHead(302, { location: `${Bsite}/api?hopped=1` }); return res.end(); }
    if (path === '/lib.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('window.libFromB = true;'); }
    if (path === '/pixel.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'); }
    if (path === '/echo') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html('Site B echo', `<p id="got">${req.method} ${body.replace(/[<&]/g, '')}</p>`)); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html(path === '/landing' ? 'Site B landing' : 'Site B', `<p id="where">${req.url}</p>`));
  });
}).listen(PB, '127.0.0.1');
// A WebSocket on B that greets and closes (a server frame needs no mask).
siteB.on('upgrade', (req, sock) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  seenByB.push({ url: req.url, method: 'WS', origin: req.headers.origin || '', cookie: req.headers.cookie || ''});
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const msg = Buffer.from('hello from B');
  sock.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
  sock.on('error', () => {});
});

// ── wos-proxy and the fake bridge ────────────────────────────────────────────
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const PORT = await freePort();
const STATE = join(WORK, 'proxy.json');
const proxy = spawn(process.execPath, [join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), '--origin', BASE, '--port', String(PORT), '--state', STATE]);
let proxyOut = '';
proxy.stdout.on('data', (d) => { proxyOut += d; });
proxy.stderr.on('data', (d) => { proxyOut += d; });
process.on('exit', () => { try { proxy.kill('SIGKILL'); } catch (_) { /* gone */ } });
await until(() => /Paste this line/.test(proxyOut), 8000);
const { token } = JSON.parse(readFileSync(STATE, 'utf8'));
const LINE = `http://127.0.0.1:${PORT}#${token}`;
check('wos-proxy lists the Web Browser', /Web Browser\s+any site, opened from this computer/.test(proxyOut), proxyOut);
const FB = await startFakeBridge({ port: await freePort() });

// ── /web on its own ──────────────────────────────────────────────────────────
const post = (path, body, auth = true) => fetch(`http://127.0.0.1:${PORT}/web${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, ...(auth ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
{
  const r = await post('/open', { url: `${A}/` });
  const j = await r.json();
  check('/web/open gives the site its own origin', r.status === 200 && new RegExp(`^http://[a-f0-9]{32}\\.localhost:${PORT}/$`).test(j.url) && j.target === A, JSON.stringify(j));
  const host = new URL(j.url).host;
  const raw = (path, headers = {}, h = host) => new Promise((ok, no) => http.get({ host: '127.0.0.1', port: PORT, path, headers: { host: h, ...headers } }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: b })); }).on('error', no));
  const boot = await raw('/', { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' });
  check('a site\'s first page load gets the page that installs its service worker', boot.status === 200 && /serviceWorker/.test(boot.body) && /\/__wos\/sw\.js/.test(boot.body), boot.body.slice(0, 200));
  const sw = await raw('/__wos/sw.js');
  check('…the worker is served with scope / allowed', sw.status === 200 && /javascript/.test(sw.headers['content-type']) && sw.headers['service-worker-allowed'] === '/' && /\/__wos\/f\//.test(sw.body), JSON.stringify(sw.headers));
  const page = await raw('/', { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', cookie: '__wos_nosw=1' });
  check('…without its framing blockers', !page.headers['x-frame-options'] && !/frame-ancestors/.test(page.headers['content-security-policy'] || ''), JSON.stringify(page.headers));
  check('…and with the browser\'s script, allowed by its hash', /<head><script>\(function navPage\(/.test(page.body) && /default-src 'self' 'sha256-[A-Za-z0-9+/=]+'/.test(page.headers['content-security-policy'] || ''), page.headers['content-security-policy']);
  check('…and its length right', Number(page.headers['content-length']) === Buffer.byteLength(page.body));
  check('…and the proxy\'s own cookies never reach the site', !/__wos/.test(JSON.parse((await raw('/whoami', { cookie: '__wos_nosw=1; x=1' })).body).cookie));
  const frag = await raw('/', { 'sec-fetch-dest': 'empty', cookie: '__wos_nosw=1' });
  check('HTML a page fetches isn\'t changed (only page loads get the script)', frag.status === 200 && !/navPage/.test(frag.body));
  const viaB = await raw(`/__wos/f/http/127.0.0.1:${PB}/api`, { 'x-wos-sw': 'empty', 'x-wos-mode': 'cors', cookie: 'own=1' });
  const tagB = createHash('sha256').update(Bsite).digest('hex').slice(0, 10);
  check('another host\'s request (/__wos/f/…) goes to that host, with none of the site\'s cookies', viaB.status === 200 && JSON.parse(viaB.body).from === 'B' && JSON.parse(viaB.body).cookie === '', viaB.body);
  check('…its cookies get a name and path of their own', [].concat(viaB.headers['set-cookie'] || []).some((c) => c.startsWith(`__wos_${tagB}_bk=1;`) && c.includes(`Path=/__wos/f/http/127.0.0.1:${PB}/`)), JSON.stringify(viaB.headers['set-cookie']));
  const back = await raw(`/__wos/f/http/127.0.0.1:${PB}/api`, { cookie: `own=1; __wos_${tagB}_bk=1` });
  check('…and go back to it under their own name', JSON.parse(back.body).cookie === 'bk=1', back.body);
  const hop = await raw(`/__wos/f/http/127.0.0.1:${PB}/hop`);
  check('…a redirect stays inside the proxy', hop.status === 302 && hop.headers.location === `/__wos/f/http/127.0.0.1:${PB}/api?hopped=1`, hop.headers.location);
  const pub = await (await post('/open', { url: 'https://public.example/' })).json();
  const pubHost = new URL(pub.url).host;
  const priv = await raw(`/__wos/f/http/127.0.0.1:${PB}/api`, {}, pubHost);
  const privName = await raw('/__wos/f/http/localhost:9/x', {}, pubHost);
  check('a public site can\'t reach this computer or its network through the proxy', priv.status === 403 && privName.status === 403 && !seenByB.some((r) => r.url === '/api' && r.cookie === 'never'), `${priv.status} ${privName.status} ${priv.body}`);
  check('wos-proxy itself is refused', (await post('/open', { url: `http://x.localhost:${PORT}/` })).status === 400);
  check('no code, no site', (await post('/open', { url: `${A}/` }, false)).status === 401);
  check('another site is refused (--origin)', (await fetch(`http://127.0.0.1:${PORT}/web/open`, { method: 'POST', headers: { origin: 'https://evil.example', authorization: `Bearer ${token}` }, body: '{}' })).status === 403);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));
page.on('dialog', (d) => d.accept());   // NET-7's approval of the fake bridge
const sockets = [];   // WebSockets the pages opened (for the check's details)
page.on('websocket', (w) => { const r = { url: w.url() }; sockets.push(r); w.on('socketerror', (e) => { r.error = String(e); }); w.on('close', () => { r.closed = true; }); });
const frameWith = async (test, ms = 20000) => until(async () => { for (const f of page.frames()) if (await f.evaluate(test).catch(() => false)) return f; return null; }, ms);
let app;   // the Web Browser window's frame
const wb = () => app.evaluate(() => window.__webBrowser.tabs);
const activeTab = async () => { const id = await app.evaluate(() => window.__webBrowser.active); return (await wb()).find((t) => t.id === id); };
const siteFrame = (title) => until(async () => { for (const f of page.frames()) if (/\.localhost:\d+\//.test(f.url()) && (await f.title().catch(() => '')) === title) return f; return null; });

try {
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  check('installs from the registry', await ensureApp(page, 'web-browser', 'ui.web-browser'));
  await ensureApp(page, 'remote-machines', 'ui.remote-machines');

  // ── Start page: pair wos-proxy ───────────────────────────────────────────
  await page.evaluate(() => window.platform.host.openWindow('ui.web-browser'));
  app = await frameWith(() => !!window.__webBrowser);
  check('opens on the start page', !!app && (await app.locator('[data-role="start"]').count()) === 1);
  await app.locator('[data-route="wos"]').click({ force: true });
  const pairField = await until(() => app.locator('[data-role="start"] [data-field="wos-line"]').count());
  check('not paired: the start page shows how to run wos-proxy', !!pairField && /run\.sh \| bash -s -- .* wos-proxy/.test(await app.locator('[data-role="pair"]').textContent()));
  await page.screenshot({ path: join(SHOTS, 'web-browser-start.png') });
  await app.locator('[data-role="start"] [data-field="wos-line"]').fill(LINE);
  await app.locator('[data-role="start"] [data-action="pair"]').click({ force: true });
  const paired = await until(async () => (await app.evaluate(() => window.__webBrowser.wos().state)) === 'ok' && !(await app.locator('[data-role="start"] [data-role="pair"]').count()));
  check('…pasting the line pairs it', !!paired);
  const shared = await page.evaluate(() => JSON.parse(window.platform.host.getFS().readFileSync('/home/user1/.config/wos-proxy/pairing.json', 'utf8')));
  check('…and shares it with the other apps', shared.token === token);

  // ── Through this computer ───────────────────────────────────────────────
  await app.locator('[data-field="start-address"]').fill(`127.0.0.1:${PA}`);
  await app.locator('[data-field="start-address"]').press('Enter');
  let fA = await siteFrame('Site A home');
  check('a site that refuses framing shows (through wos-proxy)', !!fA && (await fA.locator('#via').textContent()) === 'via none');
  check('…at an origin of its own', fA && new RegExp(`^http://[a-f0-9]{32}\\.localhost:${PORT}/$`).test(fA.url()), fA && fA.url());
  check('…that can\'t reach the OS', fA && (await fA.evaluate(() => { try { return String(!!window.parent.parent.platform); } catch (e) { return 'blocked'; } })) === 'blocked');
  let t = await until(async () => { const x = await activeTab(); return x.title === 'Site A home' && x; });
  check('the address and title follow the page (its script ran under the site\'s CSP)', t && t.url === `${A}/` && (await app.locator('[data-field="address"]').inputValue()) === `${A}/`, JSON.stringify(t));
  await page.screenshot({ path: join(SHOTS, 'web-browser-site.png') });

  await fA.evaluate(() => document.getElementById('to-page2').click());
  t = await until(async () => { const x = await activeTab(); return x.url === `${A}/page2` && x.title === 'Site A page 2' && x; });
  check('a link on the site: a new entry', t && t.entries.length === 2, JSON.stringify(t));
  await app.locator('[data-action="back"]').click({ force: true });
  t = await until(async () => { const x = await activeTab(); return x.url === `${A}/` && x.title === 'Site A home' && x; });
  check('Back', t && t.index === 0, JSON.stringify(t));
  await app.locator('[data-action="forward"]').click({ force: true });
  t = await until(async () => { const x = await activeTab(); return x.url === `${A}/page2` && x.title === 'Site A page 2' && x; });
  check('Forward', t && t.index === 1, JSON.stringify(t));
  await app.locator('[data-action="back"]').click({ force: true });
  fA = await siteFrame('Site A home');

  await fA.evaluate(() => document.getElementById('to-b').click());
  t = await until(async () => { const x = await activeTab(); return x.url === `${Bsite}/` && x.title === 'Site B' && x; });
  const sitesNow = await app.evaluate(() => Object.keys(window.__webBrowser.sites()));
  check('a link to another site opens it as a site of its own, in the same tab', t && t.entries.length === 2 && sitesNow.includes(`wos|${Bsite}`), JSON.stringify({ t, sitesNow }));
  await app.locator('[data-action="back"]').click({ force: true });
  fA = await siteFrame('Site A home');
  const tabsBefore = (await wb()).length;
  await fA.evaluate(() => document.getElementById('blank').click());
  t = await until(async () => { const all = await wb(); const x = await activeTab(); return all.length === tabsBefore + 1 && x.url === `${A}/page3` && x.title === 'Site A page 3' && x; });
  check('target=_blank opens a new tab', !!t, JSON.stringify(await wb()));

  await app.evaluate((u) => window.__webBrowser.open(u), `${A}/redirect`);
  t = await until(async () => { const x = await activeTab(); return x.url === `${Bsite}/landing` && x.title === 'Site B landing' && x; });
  check('a redirect to another site stays in the browser (replacing the entry)', t && t.entries.length === 2 && t.mode === 'proxied', JSON.stringify(t));
  await app.locator('[data-action="reload"]').click({ force: true });
  t = await until(async () => { const x = await activeTab(); return x.title === 'Site B landing' && x; });
  check('Reload', !!t);

  // ── Every request through the proxy ─────────────────────────────────────
  await app.evaluate((u) => window.__webBrowser.open(u), `${A}/apis`);
  let fApis = await siteFrame('Site A apis');
  check('the site runs under its service worker', !!fApis && await until(() => fApis.evaluate(() => !!navigator.serviceWorker.controller), 8000), fApis && fApis.url());
  const got = fApis && await fApis.evaluate(async (B) => {
    const out = {};
    out.libFromB = !!window.libFromB;
    const img = document.getElementById('img');
    out.img = img.complete ? img.naturalWidth : await new Promise((ok) => { img.onload = () => ok(img.naturalWidth); img.onerror = () => ok(-1); });
    out.get = await fetch(`${B}/api`).then((r) => r.json(), (e) => String(e));
    out.post = await fetch(`${B}/api`, { method: 'POST', body: 'hi' }).then((r) => r.json(), (e) => String(e));
    out.hop = await fetch(`${B}/hop`).then((r) => r.json(), (e) => String(e));
    out.xhr = await new Promise((ok) => { const x = new XMLHttpRequest(); x.open('GET', `${B}/api?xhr=1`); x.onload = () => ok(JSON.parse(x.responseText)); x.onerror = () => ok('error'); x.send(); });
    out.ws = await new Promise((ok) => { const w = new WebSocket(`${B.replace('http', 'ws')}/socket`); w.onmessage = (e) => ok(e.data); w.onerror = () => ok('error'); setTimeout(() => ok('timeout'), 5000); });
    out.own = await fetch('/whoami').then((r) => r.json());
    out.docCookie = document.cookie;
    return out;
  }, Bsite);
  check('a fetch to another site without CORS headers works (through the proxy)', got && got.get.from === 'B', JSON.stringify(got));
  check('…and XMLHttpRequest', got && got.xhr.from === 'B');
  check('…its scripts and images load', got && got.libFromB === true && got.img === 4);
  check('…a POST tells the site the page\'s real origin', got && got.post.method === 'POST' && got.post.body === 'hi' && got.post.origin === A, JSON.stringify(got && got.post));
  check('…a redirect is followed through the proxy', got && got.hop.from === 'B' && seenByB.some((r) => r.url === '/api?hopped=1'));
  check('…a WebSocket to it goes through the proxy', got && got.ws === 'hello from B' && seenByB.some((r) => r.method === 'WS'), JSON.stringify({ ws: got && got.ws, sockets: sockets.map((x) => x.error || 'ok') }));
  check('…cookies stay apart: B\'s go to B only, A\'s to A only', got && !/bk=/.test(got.own.cookie) && /ak=1/.test(got.own.cookie) && got.post.cookie === 'bk=1' && !seenByB.some((r) => /ak=/.test(r.cookie)), JSON.stringify({ own: got && got.own, doc: got && got.docCookie, b: got && got.post.cookie }));

  let before = (await activeTab()).entries.length;
  await fApis.evaluate(() => document.getElementById('f-get').submit());
  t = await until(async () => { const x = await activeTab(); return x.url === `${Bsite}/landing?q=from-a` && x.title === 'Site B landing' && x; });
  check('a GET form to another site opens it as a site of its own (Navigation API)', t && t.entries.length === before + 1 && t.mode === 'proxied', JSON.stringify(await activeTab()));
  await app.locator('[data-action="back"]').click({ force: true });
  fApis = await siteFrame('Site A apis');
  await fApis.evaluate(() => document.getElementById('f-post').submit());
  const fEcho = await siteFrame('Site B echo');
  t = await activeTab();
  check('a POST form to another site arrives there as a POST, with its fields', !!fEcho && (await fEcho.locator('#got').textContent()) === 'POST msg=posted+from+A' && t.url === `${Bsite}/echo`, JSON.stringify(t));
  await app.locator('[data-action="back"]').click({ force: true });
  fApis = await siteFrame('Site A apis');
  await fApis.evaluate((B) => { location.href = `${B}/landing?by=script`; }, Bsite);
  t = await until(async () => { const x = await activeTab(); return x.url === `${Bsite}/landing?by=script` && x.title === 'Site B landing' && x; });
  check('location = … to another site opens it the same way', !!t, JSON.stringify(await activeTab()));

  // ── Direct ──────────────────────────────────────────────────────────────
  await app.locator('[data-action="new-tab"]').click({ force: true });
  await app.locator('[data-action="route"]').click({ force: true });
  await app.locator('[data-role="route-menu"] [data-route="direct"]').click({ force: true });
  await app.evaluate((u) => window.__webBrowser.open(u), `${Bsite}/`);
  const fB = await until(async () => { for (const f of page.frames()) if (f.url() === `${Bsite}/` && (await f.title().catch(() => '')) === 'Site B') return f; return null; });
  t = await activeTab();
  check('Direct: a site that allows framing shows as it is', !!fB && t.route === 'direct' && t.mode === 'direct', JSON.stringify(t));
  const sandbox = await page.evaluate(() => [...document.querySelectorAll('iframe')].map((f) => { try { return [...f.contentDocument.querySelectorAll('iframe[data-tab-frame]')].map((x) => x.getAttribute('sandbox')); } catch (_) { return []; } }).flat());
  check('…sandboxed, no popups or top navigation', sandbox.length > 0 && sandbox.every((s) => !/allow-popups|allow-top-navigation/.test(s)), JSON.stringify(sandbox));

  // ── Through a machine (Remote Machines, fake bridge) ─────────────────────
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  const rm = await frameWith(() => !!window.__remoteMachines);
  await rm.locator('#bridge').click({ force: true });
  await until(() => rm.locator('.modal input[type=url]').count());
  await rm.locator('.modal input[type=url]').fill(FB.url);
  await rm.locator('.modal button', { hasText: /^Save$/ }).click({ force: true });
  await until(async () => /Bridge 1\.3\.0/.test(await rm.locator('#bridge').textContent()) && !(await rm.locator('.modal').count()));
  await sleep(500);   // the dialog fades out
  await rm.locator('#add-btn').first().click({ force: true });
  await until(() => rm.locator('.modal input[placeholder^="user@host"]').count());
  await rm.locator('.modal input[placeholder^="user@host"]').fill('demo@web.test');
  await rm.locator('.modal input[type=password]').first().fill('secret');
  await rm.locator('.modal button', { hasText: 'Add and connect' }).click({ force: true });
  await until(() => rm.locator('.modal button', { hasText: 'Trust and connect' }).count());
  await rm.locator('.modal button', { hasText: 'Trust and connect' }).click({ force: true });
  const online = await until(() => rm.evaluate(() => [...window.__remoteMachines.live.values()].some((s) => s.session.status === 'online')));
  check('Remote Machines connects web.test (fake bridge)', !!online);
  const machines = await page.evaluate(() => { const api = window.platform.host.callCommand('remote-machines.web'); return api.machines(); });
  check('the Web Browser sees it (remote-machines.web)', machines.length === 1 && machines[0].name && machines[0].status === 'online', JSON.stringify(machines));
  await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.web-browser"]')].pop(); window.platform.host.callCommand('process.focus', Number(w.dataset.pid)); });
  await app.locator('[data-action="route"]').click({ force: true });
  await app.locator(`[data-role="route-menu"] [data-route="m:${machines[0].id}"]`).click({ force: true });
  await app.evaluate((u) => window.__webBrowser.open(u), `${A}/page2`);
  const fM = await until(async () => { for (const f of page.frames()) if (new RegExp(`\\.localhost:${FB.url.split(':').pop()}/page2$`).test(f.url()) && (await f.locator('#via').textContent().catch(() => '')) === 'via web.test') return f; return null; });
  t = await activeTab();
  check('through a machine: the site is fetched by it', !!fM && t.route === `m:${machines[0].id}`, JSON.stringify(t));
  await page.screenshot({ path: join(SHOTS, 'web-browser-machine.png') });

  // A route menu screenshot, then the problem screen when Remote Machines is gone.
  await app.locator('[data-action="route"]').click({ force: true });
  await sleep(300);
  await page.screenshot({ path: join(SHOTS, 'web-browser-routes.png') });
  await page.keyboard.press('Escape');
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL  ${String(e.message || e).split('\n')[0]}`);
  await page.screenshot({ path: join(SHOTS, 'web-browser-failed.png') }).catch(() => {});
} finally {
  await browser.close();
  proxy.kill('SIGINT');
  siteA.close(); siteB.close();
  await FB.close();
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
