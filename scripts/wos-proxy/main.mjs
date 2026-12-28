// wos-proxy: the web OS's one helper on this computer, for every app that needs one. This is its
// source: scripts/build-wos-proxy.mjs joins it with the apps' own helper scripts into one file,
// docs/public/downloads/wos-proxy/wos-proxy.mjs (Node.js 20 or newer, no packages).
//
// One server on 127.0.0.1:7820, one pairing code (wos_…). Each app's service is that app's own script,
// mounted under a path:
//
//   /ytdl/…    YouTube Player   ytdl-proxy.mjs      requests to YouTube's servers only
//   /claude/…  Claude           claude-bridge.mjs   an AI agent here answers the app
//   /relay/…   ESP Workbench    webrepl-relay.mjs   WebSocket to boards on the local network (?key=…)
//   /ssh/…     Remote Machines  the SSH bridge      SSH (ts-playground's bridge, built in)
//   /web/…     Web Browser      the bridge's Previews, without SSH: any site, fetched by this computer
//
// A site opened in the Web Browser (through /web, or through a machine's SSH connection) gets its own
// origin, http://<id>.localhost:7820, served by the same server (see "Sites" below).
//
// The pairing line, http://127.0.0.1:7820#wos_…, pairs every app: the first app it's pasted into saves
// it in the web OS (~/.config/wos-proxy/pairing.json) and the others read it from there.
// --origin limits every service to that site.
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as ytdl from '../../docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs';
import * as claude from '../../docs/public/mount/opt/apps/claude/claude-bridge.mjs';
import * as relay from '../../docs/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs';
import * as ssh from '../../docs/public/downloads/remote-machines/bridge.mjs';

const VERSION = '2.0.0';
const NAME = 'wos-proxy.mjs';
const DEFAULT_PORT = 7820;
const PROTOCOL = 1;

const SERVICES = [
  { id: 'ytdl', app: 'YouTube Player', what: 'downloads: requests to YouTube\'s servers only' },
  { id: 'claude', app: 'Claude', what: 'an AI agent on this computer answers the app' },
  { id: 'relay', app: 'ESP Workbench', what: 'Wi-Fi boards on your local network (WebREPL)' },
  { id: 'ssh', app: 'Remote Machines', what: 'your machines over SSH' },
  { id: 'web', app: 'Web Browser', what: 'any site, opened from this computer' },
];
const IDS = SERVICES.map((s) => s.id);

const HELP = `${NAME} ${VERSION}: the web OS's helper on this computer, for every app that needs one.

  node ${NAME} [options]             run it; paste the line it prints into any of the apps
  node ${NAME} claude next           the Claude bridge's commands for an AI agent (claude help: all)
  node ${NAME} help | version

One server on 127.0.0.1:${DEFAULT_PORT} with one pairing code, for:
${SERVICES.map((s) => `  ${s.id.padEnd(7)} ${s.app.padEnd(16)} ${s.what}`).join('\n')}

Options:
  --origin URL      only accept pages from this site (e.g. https://you.github.io); repeatable.
                    Without it: any site that has the pairing line (Remote Machines: localhost pages only).
  --port N          another port (default ${DEFAULT_PORT}, or the one it ran on last)
  --only LIST       run only these services (comma-separated: ${IDS.join(',')})
  --skip LIST       run all but these
  --new-code        a new pairing code (pair the apps again)
  --state FILE      where the port and code are kept (default ~/.wos-proxy.json, yours only)
  --verbose         print each YouTube request

Ctrl-C stops it.
`;

function fail(message, code = 1) {
  process.stderr.write(`wos-proxy: ${message}\n`);
  process.exit(code);
}

// ── State: the port and the pairing code ────────────────────────────────────
const statePath = (given) => resolve(given || process.env.WOS_PROXY_STATE || join(homedir(), '.wos-proxy.json'));
const readState = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (_) { return null; } };
const TOKEN = /^wos_[\w-]{20,}$/;
function ensureState(opts) {
  const old = readState(opts.state) || {};
  const port = opts.port || (Number.isInteger(old.port) ? old.port : DEFAULT_PORT);
  const token = !opts.newCode && TOKEN.test(old.token || '') ? old.token : `wos_${randomBytes(18).toString('base64url')}`;
  const state = { ...old, port, token };
  if (state.token !== old.token || state.port !== old.port) {
    writeFileSync(opts.state, JSON.stringify(state, null, 2), { mode: 0o600 });
    try { chmodSync(opts.state, 0o600); } catch (_) { /* not on this system */ }
  }
  return state;
}
const pairing = (state) => `http://127.0.0.1:${state.port}#${state.token}`;

// ── Options ─────────────────────────────────────────────────────────────────
function parse(argv) {
  const opts = { origins: [], only: null, skip: new Set(), newCode: false, verbose: false, relayLoopback: false, _: [] };
  const list = (text, flag) => {
    const ids = String(text).split(',').map((x) => x.trim()).filter(Boolean);
    for (const id of ids) if (!IDS.includes(id)) fail(`${flag}: unknown service "${id}" (${IDS.join(', ')}).`, 2);
    return ids;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) fail(`${a} needs a value.`, 2); return argv[++i]; };
    if (a === '--origin') {
      const o = val().replace(/\/+$/, '');
      let ok = false;
      try { const u = new URL(o); ok = /^https?:$/.test(u.protocol) && u.origin === o; } catch (_) { /* below */ }
      if (!ok) fail(`--origin must be a site's origin, like https://you.github.io (got "${o}").`, 2);
      if (!opts.origins.includes(o)) opts.origins.push(o);
    } else if (a === '--port') {
      const n = Number(val());
      if (!Number.isInteger(n) || n < 1 || n > 65535) fail('--port takes a port number.', 2);
      opts.port = n;
    } else if (a === '--state') opts.stateFile = val();
    else if (a === '--only') opts.only = list(val(), a);
    else if (a === '--skip') for (const id of list(val(), a)) opts.skip.add(id);
    else if (a === '--new-code') opts.newCode = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--relay-allow-loopback') opts.relayLoopback = true; // tests only: a fake board on 127.0.0.1
    else if (a === '-h' || a === '--help') opts._.unshift('help');
    else if (a === '--version') opts._.unshift('version');
    else opts._.push(a);
  }
  opts.state = statePath(opts.stateFile);
  return opts;
}

// ── Sites: the Web Browser's pages ──────────────────────────────────────────
// Each site the Web Browser opens is a "preview" (ts-playground's agent/preview.ts, in the bridge): a
// random 128-bit id, its own origin http://<id>.localhost:PORT, the site's framing blockers removed and
// its links, redirects and cookies rewritten to that origin. /web opens them from this computer; the SSH
// bridge opens them through a machine (its preview.open). The id is the capability.
//
// Into each page goes one small script (navPage) that tells the Web Browser where the page is (address,
// title, icon), and turns ways of leaving the site (links, forms, location = … to another origin; new tabs;
// window.open) into requests to the Web Browser, which opens them as sites of their own. The page's CSP
// lets it run by its hash. It only posts to the Web Browser's window (the page's parent).
// Every site also gets a service worker (swMain), so its requests to other hosts go through the proxy too
// (/__wos/f/…, "Every request of a site through the proxy" below).
// The script put into each page. It's sent as the source of this function, so keep it plain browser
// JavaScript with no outside names. It runs only as the Web Browser's frame (whose parent is the window
// inside the OS page), never in frames of its own.
function navPage() {
  try { if (window.parent === window || window.parent.parent !== window.top || window.__wosNav) return; } catch (e) { return; }
  window.__wosNav = 1;
  var P = window.parent, T = (location.ancestorOrigins && location.ancestorOrigins[0]) || '*', last = '';
  var post = function (m) { m.wosWeb = 1; try { P.postMessage(m, T); } catch (e) { /* the window is gone */ } };
  // Another site of this proxy (http://<id>.localhost:PORT): the Web Browser's own, left alone.
  var ours = function (u) { return u.port === location.port && /^[a-f0-9]{32}\.localhost$/.test(u.hostname); };
  // An address on another site → the same request through the proxy, on this site's own origin.
  var through = function (raw, ws) {
    var u;
    try { u = new URL(String(raw), location.href); } catch (e) { return raw; }
    if (!(ws ? /^wss?:$/ : /^https?:$/).test(u.protocol) || u.host === location.host || ours(u)) return raw;
    return (ws ? 'ws://' + location.host : location.origin) + '/__wos/f/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search;
  };
  var icon = function () { var l = document.querySelector('link[rel~="icon"]'); return l ? l.href : ''; };
  var nav = function () {
    var k = location.href + '\n' + document.title;
    if (k === last) return;
    last = k;
    post({ type: 'nav', href: location.href, title: document.title, icon: icon() });
  };
  ['pushState', 'replaceState'].forEach(function (f) {
    var o = history[f];
    history[f] = function () { var r = o.apply(this, arguments); setTimeout(nav); return r; };
  });
  addEventListener('popstate', nav);
  addEventListener('hashchange', nav);
  addEventListener('load', nav);
  document.addEventListener('DOMContentLoaded', function () {
    nav();
    try { new MutationObserver(nav).observe(document.head || document.documentElement, { subtree: true, childList: true, characterData: true }); } catch (e) { /* no head yet */ }
  });
  nav();
  // Leaving the site in this tab (a link, a form, location = …): the Web Browser opens the other site as a
  // site of its own, through the same route. The Navigation API sees every way a page can do it.
  var N = window.navigation;
  if (N && N.addEventListener) {
    N.addEventListener('navigate', function (e) {
      if (!e.cancelable || e.hashChange || e.downloadRequest) return;
      var u;
      try { u = new URL(e.destination.url); } catch (x) { return; }
      if (!/^https?:$/.test(u.protocol) || u.origin === location.origin || ours(u)) return;
      e.preventDefault();
      var m = { type: 'go', href: u.href, replace: e.navigationType === 'replace' };
      if (e.formData) {
        var el = e.sourceElement, form = el && (el.form || (el.closest && el.closest('form')));
        var fields = [];
        e.formData.forEach(function (v, k) { fields.push([k, v]); });
        m.post = { enctype: (el && el.getAttribute && el.getAttribute('formenctype')) || (form && form.enctype) || 'application/x-www-form-urlencoded', fields: fields };
      }
      post(m);
    });
  }
  // New tabs: links with target=_blank (or ⌘/Ctrl/Shift-click) and window.open; without the Navigation
  // API, links to other sites too.
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0) return;
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var u;
    try { u = new URL(a.href, location.href); } catch (x) { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    var blank = (a.getAttribute('target') || '').toLowerCase() === '_blank' || e.metaKey || e.ctrlKey || e.shiftKey;
    if (!blank && (N || u.origin === location.origin)) return;
    e.preventDefault();
    post({ type: blank ? 'open' : 'go', href: u.href });
  });
  window.open = function (u) {
    try { post({ type: 'open', href: new URL(String(u || ''), location.href).href }); } catch (e) { /* not an address */ }
    return null;
  };
  // What the service worker can't see: WebSockets, and beacons. Without a service worker (a browser that
  // doesn't allow one here), fetch, XMLHttpRequest and EventSource too.
  var WS = window.WebSocket;
  if (WS) {
    var W = function (u, p) { return p === undefined ? new WS(through(u, 1)) : new WS(through(u, 1), p); };
    W.prototype = WS.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) { W[k] = WS[k]; });
    window.WebSocket = W;
  }
  if (navigator.sendBeacon) {
    var beacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (u, d) { return beacon(through(u), d); };
  }
  var sw = navigator.serviceWorker;
  if (sw && !sw.controller && document.cookie.indexOf('__wos_nosw=') < 0) sw.register('/__wos/sw.js', { scope: '/' }).catch(function () { /* fetch and XHR below */ });
  if (!sw || !sw.controller) {
    var F = window.fetch;
    if (F) {
      window.fetch = function (input, init) {
        if (typeof input === 'string' || input instanceof URL) return F.call(this, through(input), init);
        if (input && input.url && through(input.url) !== input.url) return F.call(this, new Request(through(input.url), input), init);
        return F.call(this, input, init);
      };
    }
    var open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) { var a = [].slice.call(arguments); a[1] = through(u); return open.apply(this, a); };
    var ES = window.EventSource;
    if (ES) {
      var E = function (u, o) { return new ES(through(u), o); };
      E.prototype = ES.prototype;
      window.EventSource = E;
    }
  }
}
const NAV_SCRIPT = `(${navPage.toString()})();`;

// The service worker of every site (served at /__wos/sw.js). It sends the page's requests to other sites
// through the proxy, as /__wos/f/<scheme>/<host>/<path> on the site's own origin: the page never makes a
// cross-origin request (so CORS never stops one) and nothing leaves this computer (or the machine) but
// through the proxy. The site's own requests and page loads don't go through it: in a frame of another
// site, the worker's requests keep their cookies apart from the page's (document.cookie), so the site's own
// cookies must come and go with the page. Other hosts' cookies only ever travel in the worker's requests.
function swMain() {
  var ME = location.origin;
  var ours = function (u) { return u.port === location.port && /^[a-f0-9]{32}\.localhost$/.test(u.hostname); };
  self.addEventListener('install', function () { self.skipWaiting(); });
  self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
  var pass = function (r, url, marks, redirect) {
    var h = new Headers(r.headers);
    Object.keys(marks).forEach(function (k) { h.set(k, marks[k]); });
    var body = r.method === 'GET' || r.method === 'HEAD' ? Promise.resolve(undefined) : r.clone().arrayBuffer();
    return body.then(function (b) {
      return fetch(new Request(url, {
        method: r.method, headers: h, body: b, mode: 'same-origin', credentials: 'include', redirect: redirect,
        cache: r.cache === 'only-if-cached' ? 'default' : r.cache, integrity: r.integrity, keepalive: r.keepalive,
        referrer: r.referrer && r.referrer.indexOf(ME + '/') === 0 ? r.referrer : 'about:client', referrerPolicy: r.referrerPolicy,
      }));
    });
  };
  self.addEventListener('fetch', function (e) {
    var r = e.request, u;
    try { u = new URL(r.url); } catch (x) { return; }
    // The site's own requests, a frame inside the page opening another site, and the proxy's other
    // sites: as they are.
    if (u.origin === ME || r.mode === 'navigate' || !/^https?:$/.test(u.protocol) || ours(u)) return;
    var to = ME + '/__wos/f/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search;
    e.respondWith(pass(r, to, { 'x-wos-sw': r.destination || 'empty', 'x-wos-mode': r.mode }, r.redirect === 'manual' ? 'manual' : 'follow'));
  });
}
const SW_SCRIPT = Buffer.from(`(${swMain.toString()})();\n`);
const NAV_TAG = Buffer.from(`<script>${NAV_SCRIPT}</script>`);
// A page load redirected to another site would leave the preview (the frame would load that site
// directly). Instead the frame gets this page, which asks the Web Browser to open that site as a site of
// its own, in the same tab and through the same route.
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const leavePage = (href) => `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${escapeHtml(href)}</title>`
  + `<body style="font:14px system-ui,sans-serif;padding:24px">Opening <a href="${escapeHtml(href)}">${escapeHtml(href)}</a>…`
  + `<script>try{if(window.parent!==window&&window.parent.parent===window.top)window.parent.postMessage({wosWeb:1,type:"go",replace:true,href:${JSON.stringify(href).replace(/</g, '\\u003c')}},(location.ancestorOrigins&&location.ancestorOrigins[0])||"*")}catch(e){}</script>`;
const NAV_HASH = `'sha256-${createHash('sha256').update(NAV_SCRIPT).digest('base64')}'`;
const MAX_NAV = 20 * 1024 * 1024;

const headerOf = (headers, name) => { for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k]; return undefined; };
const dropHeader = (headers, name) => { for (const k of Object.keys(headers)) if (k.toLowerCase() === name) delete headers[k]; };
/** Lets the script run under the page's CSP: its hash in script-src-elem / script-src / default-src. */
function allowNav(csp) {
  const dirs = String(csp).split(';').map((d) => d.trim()).filter(Boolean);
  const find = (n) => dirs.findIndex((d) => d.split(/\s+/)[0].toLowerCase() === n);
  let i = find('script-src-elem');
  if (i < 0) i = find('script-src');
  if (i < 0) i = find('default-src');
  if (i < 0) return csp;
  const parts = dirs[i].split(/\s+/);
  const srcs = parts.slice(1).map((s) => s.toLowerCase());
  // 'unsafe-inline' without hashes or nonces already allows it (and a hash would turn it off).
  if (srcs.includes("'unsafe-inline'") && !srcs.some((s) => /^'(nonce|sha256|sha384|sha512)-/.test(s))) return csp;
  dirs[i] = [parts[0], ...parts.slice(1).filter((s) => s.toLowerCase() !== "'none'"), NAV_HASH].join(' ');
  return dirs.join('; ');
}
/** Where the script goes: after <head>, else <html>, else the doctype, else first. */
function withNavTag(buf) {
  const text = buf.subarray(0, 256 * 1024).toString('latin1');
  const m = /<head\b[^>]*>/i.exec(text) || /<html\b[^>]*>/i.exec(text) || /<!doctype[^>]*>/i.exec(text);
  const at = m ? m.index + m[0].length : 0;
  return Buffer.concat([buf.subarray(0, at), NAV_TAG, buf.subarray(at)]);
}
/** A response wrapper that puts the script into successful, unencoded HTML pages. */
function navResponse(req, res) {
  const writeHead = res.writeHead.bind(res), write = res.write.bind(res), end = res.end.bind(res);
  let held = null;   // { status, message, headers, original, chunks, size } while an HTML page is held
  let swallow = false;   // the upstream body of a redirect replaced by leavePage
  const own = `http://${req.headers.host}`;
  const pageLoad = ['iframe', 'document'].includes(String(req.headers['sec-fetch-dest'] || ''));
  const release = (withScript) => {
    const h = held;
    held = null;
    const body = Buffer.concat(h.chunks);
    if (!withScript) { writeHead(h.status, h.message, h.original); return body; }
    const out = withNavTag(body);
    h.headers['content-length'] = String(out.length);
    writeHead(h.status, h.message, h.headers);
    return out;
  };
  res.writeHead = function (status, a, b) {
    const headers = b && typeof b === 'object' ? b : a && typeof a === 'object' ? a : {};
    const message = typeof a === 'string' ? a : undefined;
    const type = String(headerOf(headers, 'content-type') || '');
    const encoding = String(headerOf(headers, 'content-encoding') || 'identity').toLowerCase();
    const location = headerOf(headers, 'location');
    if (pageLoad && status >= 300 && status < 400 && typeof location === 'string') {
      let to = null;
      try { to = new URL(location, own); } catch (_) { /* below */ }
      if (to && /^https?:$/.test(to.protocol) && to.origin !== own) {
        const body = Buffer.from(leavePage(to.href));
        writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        end(body);
        swallow = true;
        return res;
      }
    }
    if (pageLoad && status >= 200 && status < 300 && /^text\/html/i.test(type) && encoding === 'identity') {
      const changed = { ...headers };
      dropHeader(changed, 'content-length');
      for (const k of Object.keys(changed)) {
        if (k.toLowerCase() === 'content-security-policy') changed[k] = Array.isArray(changed[k]) ? changed[k].map(allowNav) : allowNav(changed[k]);
      }
      held = { status, message, headers: changed, original: headers, chunks: [], size: 0 };
      return res;
    }
    return writeHead(status, message, headers);
  };
  const hold = (chunk, encoding) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    held.chunks.push(buf);
    held.size += buf.length;
    if (held.size > MAX_NAV) write(release(false));   // too big: sent as it is
  };
  res.write = function (chunk, encoding, cb) {
    if (swallow) { const done = typeof encoding === 'function' ? encoding : cb; if (done) process.nextTick(done); return true; }
    if (!held) return write(chunk, encoding, cb);
    hold(chunk, encoding);
    const done = typeof encoding === 'function' ? encoding : cb;
    if (done) process.nextTick(done);
    return true;
  };
  res.end = function (chunk, encoding, cb) {
    if (swallow) { const done = [chunk, encoding, cb].find((x) => typeof x === 'function'); if (done) process.nextTick(done); return res; }
    if (!held) return end(chunk, encoding, cb);
    const done = [chunk, encoding, cb].find((x) => typeof x === 'function');
    if (chunk && typeof chunk !== 'function') hold(chunk, encoding);
    if (!held) return end(done);
    return end(release(true), done);
  };
  return res;
}

// ── Every request of a site through the proxy ───────────────────────────────
// A site's first page load gets this page instead: it installs the service worker and loads the page again,
// now with the worker in charge (the __wos_sw cookie says it's there). If the browser won't run one here,
// the page loads without it (__wos_nosw; the page script then routes fetch / XMLHttpRequest itself). The
// short-lived __wos_boot cookie stops a loop. The page script installs the worker again if it's gone.
const BOOT_PAGE = Buffer.from('<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Loading…</title>'
  + '<script>(function(){var c=function(n,a){document.cookie=n+"=1; Path=/; Secure; SameSite=None; Partitioned"+(a?"; Max-Age="+a:"")};'
  + 'var go=function(){c("__wos_boot",20);location.replace(location.href)};var sw=navigator.serviceWorker;'
  + 'if(!sw){c("__wos_nosw");return go()}sw.register("/__wos/sw.js",{scope:"/"}).then(function(){if(sw.controller)return;'
  + 'return new Promise(function(ok){sw.addEventListener("controllerchange",ok,{once:true});setTimeout(ok,5000)})}).then(function(){c(sw.controller?"__wos_sw":"__wos_nosw",sw.controller?43200:3600)},function(){c("__wos_nosw",3600)}).then(go)})()</script>');

const cookiesOf = (header) => String(header || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return i < 0 ? [c, ''] : [c.slice(0, i), c.slice(i + 1)]; });
const tagFor = (origin) => createHash('sha256').update(origin).digest('hex').slice(0, 10);

/** Names a host that only reaches this computer or its network (localhost, private and link-local IPs, .local, single labels). */
function isPrivateHost(host) {
  const h = String(host).replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') && !h.includes(':')) return true;
  if (h === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h)) return true;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(':')) return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return false;
}

// Every ticket either proxy opens (/web's, and the SSH bridge's through a machine), with what it was opened
// with: a site's requests to other hosts get tickets of their own, through the same route (the same
// machine). Recorded by wrapping Previews.prototype.open, which both use.
const tickets = new Map();   // id → { previews, dial, options, origin, subs: Map(origin → id) }
{
  const P = ssh.Previews.prototype;
  const open = P.open, configure = P.configure, close = P.close;
  P.open = function (target) {
    const r = open.call(this, target);
    tickets.set(r.id, { previews: this, dial: target.dial, options: target.options, origin: r.target, subs: new Map() });
    return r;
  };
  P.configure = function (id, options) {
    const o = configure.call(this, id, options);
    const t = tickets.get(id);
    if (t && !t.sub) t.options = o;
    return o;
  };
  P.close = function (id) {
    const t = tickets.get(id);
    if (t) { for (const sub of t.subs.values()) { close.call(this, sub); tickets.delete(sub); } tickets.delete(id); }
    return close.call(this, id);
  };
}
const liveTicket = (id) => { const t = tickets.get(id); return t && t.previews.serves({ headers: { host: `${id}.localhost` } }) ? t : null; };

/** /__wos/f/<scheme>/<host>/<path>: which site that is, or null. */
function foreignOf(url) {
  const m = /^\/__wos\/f\/(https?|wss?)\/([^/?#]+)(.*)$/.exec(String(url || ''));
  if (!m) return null;
  let u;
  try { u = new URL(`${m[1].replace(/^ws/, 'http')}://${m[2]}/`); } catch (_) { return null; }
  if (u.username || u.password || u.host.toLowerCase() !== m[2].toLowerCase()) return null;
  const rest = m[3] ? (m[3].startsWith('/') ? m[3] : `/${m[3]}`) : '/';
  return { origin: u.origin, scheme: u.protocol.slice(0, -1), host: u.host, hostname: u.hostname, rest, prefix: `/__wos/f/${u.protocol.slice(0, -1)}/${u.host}` };
}

/** The ticket for a site's requests to another origin, through the parent's route. Refuses private hosts for public sites. */
function subTicket(parentId, parent, f, port) {
  const known = parent.subs.get(f.origin);
  if (known && liveTicket(known)) return Promise.resolve(known);
  // Requests that arrive together share one ticket.
  parent.opening = parent.opening || new Map();
  if (!parent.opening.has(f.origin)) {
    const p = openSub(parent, f, port);
    parent.opening.set(f.origin, p);
    p.then(() => parent.opening.delete(f.origin), () => parent.opening.delete(f.origin));
  }
  return parent.opening.get(f.origin);
}
async function openSub(parent, f, port) {
  if (!isPrivateHost(new URL(parent.origin).hostname)) {
    let blocked = isPrivateHost(f.hostname);
    // From this computer the name is looked up here; through a machine, the machine looks it up.
    if (!blocked && !parent.dial && !/^[\d.]+$|:/.test(f.hostname)) {
      try { blocked = (await dnsLookup(f.hostname, { all: true })).some((a) => isPrivateHost(a.address)); } catch (_) { /* Previews reports it */ }
    }
    if (blocked) throw Object.assign(new Error(`${f.host} is on this computer's network; ${new URL(parent.origin).host} can't reach it.`), { status: 403 });
  }
  const r = parent.previews.open({ url: `${f.origin}/`, options: { ...(parent.options || {}), rewrite: false }, via: `localhost:${port}`, dial: parent.dial });
  tickets.get(r.id).sub = true;
  parent.subs.set(f.origin, r.id);
  return r.id;
}

/** Response wrapper for /__wos/f/: redirects and cookies stay inside that host's prefix. */
function foreignResponse(res, f, port) {
  const writeHead = res.writeHead.bind(res);
  const tag = tagFor(f.origin);
  const siteHost = new RegExp(`^http://[a-f0-9]{32}\\.localhost:${port}(?=/|$)`, 'i');
  const mapLocation = (loc) => {
    let to;
    try { to = new URL(loc, `${f.origin}${f.rest}`); } catch (_) { return loc; }
    if (siteHost.test(loc)) return `${f.prefix}${loc.replace(siteHost, '') || '/'}`;
    if (!/^https?:$/.test(to.protocol)) return loc;
    return `/__wos/f/${to.protocol.slice(0, -1)}/${to.host}${to.pathname}${to.search}${to.hash}`;
  };
  const mapCookie = (c) => {
    const parts = String(c).split(';');
    const eq = parts[0].indexOf('=');
    if (eq < 1) return null;
    let path = '/';
    const attrs = parts.slice(1).filter((a) => { const m = /^\s*path\s*=\s*(.*)$/i.exec(a); if (m) { path = m[1].trim() || '/'; return false; } return true; });
    return [`__wos_${tag}_${parts[0].slice(0, eq).trim()}=${parts[0].slice(eq + 1)}`, ` Path=${f.prefix}${path.startsWith('/') ? path : `/${path}`}`, ...attrs].join(';');
  };
  res.writeHead = function (status, a, b) {
    const headers = { ...(b && typeof b === 'object' ? b : a && typeof a === 'object' ? a : {}) };
    for (const k of Object.keys(headers)) {
      const key = k.toLowerCase();
      if (key === 'location' && typeof headers[k] === 'string') headers[k] = mapLocation(headers[k]);
      else if (key === 'set-cookie') headers[k] = (Array.isArray(headers[k]) ? headers[k] : [headers[k]]).map(mapCookie).filter(Boolean);
    }
    return writeHead(status, typeof a === 'string' ? a : undefined, headers);
  };
  return res;
}

/** The marks the service worker leaves: they become the Sec-Fetch headers the site would have seen. */
function takeMarks(req, foreign) {
  const mark = req.headers['x-wos-sw'], mode = req.headers['x-wos-mode'];
  delete req.headers['x-wos-sw'];
  delete req.headers['x-wos-mode'];
  if (typeof mark !== 'string' || !/^[a-z-]{1,24}$/.test(mark)) return false;
  req.headers['sec-fetch-dest'] = mark;
  if (typeof mode === 'string' && /^[a-z-]{1,16}$/.test(mode)) req.headers['sec-fetch-mode'] = mode;
  req.headers['sec-fetch-site'] = foreign ? 'cross-site' : 'same-origin';
  return mark;
}
/** The request's cookies for the site it goes to: a foreign host's own (renamed back), else the site's. */
function cookiesFor(req, f) {
  const tag = f ? `__wos_${tagFor(f.origin)}_` : null;
  const kept = cookiesOf(req.headers.cookie).flatMap(([k, v]) => {
    if (tag) return k.startsWith(tag) ? [`${k.slice(tag.length)}=${v}`] : [];
    return k.startsWith('__wos_') ? [] : [`${k}=${v}`];
  });
  if (kept.length) req.headers.cookie = kept.join('; ');
  else delete req.headers.cookie;
}

/**
 * A request on a site's own origin (http://<id>.localhost:PORT). Returns true when it was answered here
 * (the service worker, the first-load page, another host's request); false: the site's own, for Previews.
 */
function siteRequest(req, res, port, site) {
  const id = String(req.headers.host).split('.')[0].toLowerCase();
  const parent = liveTicket(id);
  if (!parent || parent.sub) return false;
  const url = String(req.url || '/');
  if (url === '/__wos/sw.js' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'service-worker-allowed': '/', 'cache-control': 'no-cache', 'content-length': String(SW_SCRIPT.length) });
    res.end(SW_SCRIPT);
    return true;
  }
  const f = foreignOf(url);
  const mark = takeMarks(req, !!f);
  const cookies = cookiesOf(req.headers.cookie).map(([k]) => k);
  if (f) {
    // The site's own origin under its real name: its own requests.
    if (f.origin === parent.origin) { req.url = f.rest; cookiesFor(req, null); return false; }
    cookiesFor(req, f);
    subTicket(id, parent, f, port).then((subId) => {
      const sub = tickets.get(subId);
      // As if the page had asked that host itself: the page's real origin and no path in the referrer.
      const extra = { origin: req.headers.origin ? parent.origin : '', referer: `${parent.origin}/` };
      sub.previews.configure(subId, { requestHeaders: { ...((parent.options && parent.options.requestHeaders) || {}), ...extra } });
      req.headers.host = `${subId}.localhost:${port}`;
      req.url = f.rest;
      sub.previews.handleRequest(req, foreignResponse(res, f, port));
    }, (e) => {
      res.writeHead(e.status || 502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(String(e.message || e));
    });
    return true;
  }
  const pageLoad = ['iframe', 'document'].includes(String(req.headers['sec-fetch-dest'] || ''));
  if (pageLoad && !mark && req.method === 'GET' && !['__wos_boot', '__wos_sw', '__wos_nosw'].some((c) => cookies.includes(c))) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(BOOT_PAGE.length), 'referrer-policy': 'no-referrer' });
    res.end(BOOT_PAGE);
    return true;
  }
  cookiesFor(req, null);
  return false;
}
/** A WebSocket to another host (the page script sends them to /__wos/f/ws|wss/…). True when handled. */
function siteUpgrade(req, sock, head, port) {
  const id = String(req.headers.host).split('.')[0].toLowerCase();
  const parent = liveTicket(id);
  const f = parent && !parent.sub && foreignOf(req.url);
  if (!f) return false;
  if (f.origin === parent.origin) { req.url = f.rest; cookiesFor(req, null); return false; }
  cookiesFor(req, f);
  subTicket(id, parent, f, port).then((subId) => {
    const sub = tickets.get(subId);
    sub.previews.configure(subId, { requestHeaders: { ...((parent.options && parent.options.requestHeaders) || {}), origin: parent.origin } });
    req.headers.host = `${subId}.localhost:${port}`;
    req.url = f.rest;
    sub.previews.handleUpgrade(req, sock, head);
  }, () => sock.destroy());
  return true;
}

/** /web: opens sites from this computer. POST /open {url, options}, /configure {id, options}, /close {id}. */
function webService(state, origins, log) {
  const previews = new ssh.Previews({ port: 0, host: '127.0.0.1', domain: null, allowProxy: true, reserved: [state.port], log: (line) => log(line.replace(/ through the agent$/, '')) });
  const expected = Buffer.from(`Bearer ${state.token}`);
  // Looping back into this server (any spelling of it) would hand out its own endpoints.
  const isSelf = (url) => {
    try {
      const u = new URL(String(url));
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      return port === state.port && (host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1' || host === '0.0.0.0');
    } catch (_) { return false; }
  };
  const request = (req, res) => {
    const origin = req.headers.origin;
    const allowed = !origin || !origins || origins.includes(origin);
    const cors = origin && allowed ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors, ...headers });
      res.end(status === 204 ? undefined : JSON.stringify(body));
    };
    if (![`127.0.0.1:${state.port}`, `localhost:${state.port}`].includes(String(req.headers.host || ''))) return send(421, { error: 'Wrong host.' });
    if (!allowed) return send(403, { error: 'This site isn\'t allowed (--origin).' });
    if (req.method === 'OPTIONS') {
      return send(204, null, {
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '600',
        ...(req.headers['access-control-request-private-network'] ? { 'access-control-allow-private-network': 'true' } : {}),
      });
    }
    const auth = Buffer.from(String(req.headers.authorization || ''));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, { error: 'The pairing code doesn\'t match.' });
    if (req.method !== 'POST') return send(405, { error: 'POST only.' });
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 65536) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { return send(400, { error: 'Send JSON.' }); }
      const path = String(req.url || '/').split('?')[0];
      try {
        if (path === '/open') {
          if (isSelf(body.url)) throw new Error('That address is wos-proxy itself');
          return send(200, previews.open({ url: body.url, options: body.options, via: req.headers.host }));
        }
        if (path === '/configure') return send(200, { options: previews.configure(body.id, body.options) });
        if (path === '/close') { previews.close(body.id); return send(200, { ok: true }); }
        return send(404, { error: 'Not found.' });
      } catch (e) {
        return send(400, { error: String(e && e.message || e) });
      }
    });
  };
  return { previews, request };
}

// ── The server ──────────────────────────────────────────────────────────────
const stamp = () => new Date().toTimeString().slice(0, 8);
const logFor = (id) => (line) => console.log(`[${stamp()}] ${id}: ${line}`);

function serveAll(opts) {
  const wanted = SERVICES.filter((s) => (!opts.only || opts.only.includes(s.id)) && !opts.skip.has(s.id));
  if (!wanted.length) fail('No service to run (see --only / --skip).', 2);
  const state = ensureState(opts);
  const has = (id) => wanted.some((s) => s.id === id);
  const origins = opts.origins.length ? opts.origins : null;

  // Each service is the app's own code: a request handler (and an upgrade handler for WebSockets).
  const services = {};
  if (has('ytdl')) {
    const o = ytdl.parseArgs([...opts.origins.flatMap((x) => ['--origin', x]), ...(opts.verbose ? ['--verbose'] : [])]);
    services.ytdl = { request: ytdl.createHandler(o, state) };
  }
  if (has('claude')) {
    const log = logFor('claude');
    services.claude = {
      request: claude.createBridge({ origins }, state, {
        log,
        // wos-proxy runs in the user's terminal, for every app: `claude stop` leaves it running.
        onShutdown: () => 'The bridge is part of wos-proxy, which keeps running for the other apps. (Ctrl-C in its terminal stops it.)',
      }),
    };
  }
  if (has('relay')) {
    const log = logFor('relay');
    services.relay = { upgrade: relay.createRelay({ origins: opts.origins, allowLoopback: opts.relayLoopback, key: state.token, log: (line) => log(line.replace(/^\S+ {2}/, '')) }) };
  }
  if (has('ssh')) {
    const bridge = ssh.createSshBridge({ origins: opts.origins, token: state.token, loopback: true, previewDomain: null, version: ssh.VERSION, log: logFor('ssh') });
    services.ssh = { request: (req, res) => bridge.handleRequest(req, res), upgrade: (req, sock, head) => bridge.handleUpgrade(req, sock, head) };
  }
  if (has('web')) services.web = webService(state, origins, logFor('web'));

  // http://<id>.localhost:PORT: a site opened from here (/web) or through a machine (the SSH bridge).
  const siteHost = new RegExp(`^[a-f0-9]{32}\\.localhost:${state.port}$`, 'i');
  const siteFor = (req) => {
    if (!siteHost.test(String(req.headers.host || ''))) return null;
    const web = services.web && services.web.previews;
    if (web && web.serves(req)) return { request: (q, s) => web.handleRequest(q, s), upgrade: (q, s, h) => web.handleUpgrade(q, s, h) };
    if (services.ssh) return services.ssh;   // its own previews, or a refusal
    if (web) return { request: (q, s) => web.handleRequest(q, s), upgrade: (q, s) => s.destroy() };   // "not available"
    return { request: (q, s) => { s.writeHead(404); s.end(); }, upgrade: (q, s) => s.destroy() };
  };

  // /<service>/rest → that service, with req.url = /rest. Anything else is the proxy's own.
  const route = (req) => {
    const m = /^\/(ytdl|claude|relay|ssh|web)(?=\/|\?|$)(.*)$/.exec(req.url || '/');
    if (!m || !services[m[1]]) return null;
    req.url = m[2].startsWith('/') ? m[2] : `/${m[2]}`;
    return services[m[1]];
  };
  const expected = Buffer.from(`Bearer ${state.token}`);
  const own = (req, res) => {
    const origin = req.headers.origin;
    const allowed = !origin || !origins || origins.includes(origin);
    const cors = origin && allowed ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...cors, ...headers });
      res.end(status === 204 ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (![`127.0.0.1:${state.port}`, `localhost:${state.port}`].includes(String(req.headers.host || ''))) return send(421, { error: 'Wrong host.' });
    if (!allowed) return send(403, { error: 'This site isn\'t allowed (--origin).' });
    if (req.method === 'OPTIONS') {
      return send(204, '', {
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'authorization',
        'access-control-max-age': '600',
        ...(req.headers['access-control-request-private-network'] ? { 'access-control-allow-private-network': 'true' } : {}),
      });
    }
    const path = String(req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/') return send(200, `wos-proxy ${VERSION}. Paste the line it printed into one of the web OS's apps.\n`);
    if (req.method === 'GET' && path === '/status') {
      const auth = Buffer.from(String(req.headers.authorization || ''));
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, { error: 'The pairing code doesn\'t match.' });
      return send(200, { name: 'wos-proxy', version: VERSION, protocol: PROTOCOL, services: Object.keys(services) });
    }
    return send(404, { error: 'Not found.' });
  };

  const server = http.createServer((req, res) => {
    const site = siteFor(req);
    if (site) {
      if (siteRequest(req, res, state.port, site)) return undefined;
      return site.request(req, navResponse(req, res));
    }
    const service = route(req);
    if (!service || !service.request) return own(req, res);
    return service.request(req, res);
  });
  server.on('upgrade', (req, sock, head) => {
    const site = siteFor(req);
    if (site) {
      if (siteUpgrade(req, sock, head, state.port)) return undefined;
      return site.upgrade(req, sock, head);
    }
    const service = route(req);
    if (service && service.upgrade) return service.upgrade(req, sock, head);
    return sock.destroy();
  });
  server.on('error', (e) => fail(e.code === 'EADDRINUSE'
    ? `Port ${state.port} is in use. Is wos-proxy already running? Stop it, or pick another port with --port.`
    : String(e.message || e)));
  server.listen(state.port, '127.0.0.1', () => {
    const out = [`${NAME} ${VERSION} on http://127.0.0.1:${state.port}. Ctrl-C stops it.`];
    out.push(origins ? `Pages from: ${origins.join(', ')}` : 'Pages from any site that has the pairing line. Give --origin to allow only one site.');
    out.push('', 'Paste this line into any of these apps (one pairing for all of them):', '', `  ${pairing(state)}`, '');
    for (const s of wanted) {
      const note = s.id === 'ssh' && !origins ? ' (localhost pages only without --origin)' : '';
      out.push(`  ${s.app.padEnd(16)} ${s.what}${note}`);
    }
    out.push('');
    process.stdout.write(`${out.join('\n')}\n`);
  });
  const stop = () => process.exit(0);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'claude') {
  // The Claude bridge's own command line (next, reply, start, status, …), talking to /claude here.
  const given = rest.indexOf('--state');
  await claude.main(rest, {
    base: '/claude',
    state: statePath(given >= 0 ? rest[given + 1] : null),
    port: DEFAULT_PORT,
  });
} else {
  const opts = parse(process.argv.slice(2));
  const what = opts._[0] || 'serve';
  if (what === 'help') process.stdout.write(HELP);
  else if (what === 'version') process.stdout.write(`${VERSION} (ytdl-proxy ${ytdl.VERSION}, claude-bridge ${claude.VERSION}, ssh-bridge ${ssh.VERSION})\n`);
  else if (what === 'serve') serveAll(opts);
  else fail(`Unknown: ${what}. Run: node ${NAME} help`, 2);
}
