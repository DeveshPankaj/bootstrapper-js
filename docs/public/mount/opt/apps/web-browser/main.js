// Web Browser (command ui.web-browser): any web site in a window, with tabs, through a proxy.
//
// A page can't frame most sites (X-Frame-Options, CSP frame-ancestors) or reach a machine's network, so
// each site is opened through a route:
// - This computer: wos-proxy's /web service (docs/public/downloads/wos-proxy; its pairing line is shared
//   by the apps in ~/.config/wos-proxy/pairing.json).
// - A machine in Remote Machines: the SSH bridge fetches the site over that machine's SSH connection
//   (Remote Machines' `remote-machines.web` command, while its window is open; sign-ins stay there).
// - Direct: the site framed as it is (only sites that allow it), nothing in between.
// Both proxies give each site its own origin, http://<id>.localhost:<port> (ts-playground's previews),
// with framing blockers removed and links, redirects and cookies rewritten. That origin is never the
// OS's, so a page can't reach the OS. wos-proxy puts a small script into each page that reports its
// address and title here and sends ways of leaving the site (links, forms, location = …) and new tabs back
// to this window, and gives each site a service worker that sends its requests to other hosts through the
// proxy too (on the site's own origin, so CORS never stops them).
//
// Kept in ~/.local/share/web-browser/: settings.json (route, site options), sites.json (the site ids,
// reused while the proxy still knows them, so a site keeps its cookies), history.json (recent pages).
const platform = window.platform;
const fs = platform.host.getFS();
const DATA = '/home/user1/.local/share/web-browser';
const SEARCH = 'https://html.duckduckgo.com/html/?q=';
const HISTORY_MAX = 200;
const PROXIED_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads';
const DIRECT_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals';
const OPAQUE_SANDBOX = 'allow-scripts allow-forms';
const FILE_SANDBOX = 'allow-scripts allow-forms allow-modals';

// wos-proxy's pairing, shared by the apps that use it (YouTube Player, Claude, ESP Workbench, Remote
// Machines, Web Browser; each has a copy of these lines): the line http://127.0.0.1:7820#wos_… pasted into
// one is saved here, and the others use it from there. Only this computer, only a wos_ code.
const WOS_PAIRING_PATH = '/home/user1/.config/wos-proxy/pairing.json';
function parseWosLine(text) {
  const m = /^\s*http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?#(wos_[A-Za-z0-9_-]{20,64})\s*$/.exec(String(text || ''));
  const port = m ? Number(m[1]) : 0;
  return port >= 1 && port <= 65535 ? { url: `http://127.0.0.1:${port}`, token: m[2] } : null;
}
function readWosPairing(fsys) {
  try { const j = JSON.parse(fsys.readFileSync(WOS_PAIRING_PATH, 'utf8')); return j && parseWosLine(`${j.url}#${j.token}`); } catch (_) { return null; }
}
function saveWosPairing(fsys, p) {
  try {
    let dir = '';
    for (const part of ['home', 'user1', '.config', 'wos-proxy']) { dir += `/${part}`; if (!fsys.existsSync(dir)) fsys.mkdirSync(dir); }
    fsys.writeFileSync(WOS_PAIRING_PATH, JSON.stringify({ url: p.url, token: p.token }, null, 2));
  } catch (_) { /* best effort: this app is paired either way */ }
}

// ── Files ──────────────────────────────────────────────────────────────────
const readJson = (name, fallback) => { try { return JSON.parse(fs.readFileSync(`${DATA}/${name}`, 'utf8')); } catch (_) { return fallback; } };
function writeJson(name, value) {
  try {
    let dir = '';
    for (const part of DATA.split('/').filter(Boolean)) { dir += `/${part}`; if (!fs.existsSync(dir)) fs.mkdirSync(dir); }
    fs.writeFileSync(`${DATA}/${name}`, JSON.stringify(value, null, 1));
  } catch (_) { /* not saved */ }
}
// Other apps can write these files: everything read back is checked.
const settings = (() => {
  const s = readJson('settings.json', {}) || {};
  return {
    route: typeof s.route === 'string' && /^(wos|direct|m:[\w-]{1,80})$/.test(s.route) ? s.route : '',
    siteOptions: s.siteOptions && typeof s.siteOptions === 'object' ? s.siteOptions : {},
  };
})();
const saveSettings = () => writeJson('settings.json', settings);
let history = (readJson('history.json', []) || []).filter((h) => h && typeof h.url === 'string' && /^(https?:\/\/|file:\/\/\/)/.test(h.url)).slice(0, HISTORY_MAX);
let historyTimer = 0;
function remember(url, title) {
  history = [{ url, title: String(title || '').slice(0, 300), at: Date.now() }, ...history.filter((h) => h.url !== url)].slice(0, HISTORY_MAX);
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => writeJson('history.json', history), 800);
}
// Sites: `${route}|${origin}` → { id, base, target }. Module level, so every window and tab shares them
// (a site keeps one origin, and so its cookies).
const sites = new Map(Object.entries(readJson('sites.json', {}) || {}).filter(([k, v]) =>
  v && typeof v.id === 'string' && /^[a-f0-9]{32}$/.test(v.id) && typeof v.base === 'string' && /^http:\/\/[a-f0-9]{32}\.localhost:\d{1,5}\/$/.test(v.base) && typeof v.target === 'string' && /^https?:\/\/[^/]+$/.test(v.target) && /^(wos|m:[\w-]+)\|https?:\/\//.test(k)));
const saveSites = () => writeJson('sites.json', Object.fromEntries(sites));

// ── Addresses ──────────────────────────────────────────────────────────────
/** What was typed → an http(s) URL: an address, a host name, or a search. */
function toUrl(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (t.startsWith('/')) { try { return fileUrl(platform.host.pathPolicy.normalizePath(t)); } catch (_) { return null; } }
  if (/^file:\/\//i.test(t)) return pathFromFileUrl(t) ? new URL(t).href : null;
  if (/^https?:\/\//i.test(t)) { try { return new URL(t).href; } catch (_) { return null; } }
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[\w.-]+:\d+(\/|$)/.test(t)) return null;   // another scheme
  if (!/\s/.test(t) && (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(t) || /^localhost(:\d+)?(\/.*)?$/i.test(t) || /^\[[0-9a-f:]+\](:\d+)?/i.test(t))) {
    const local = /^(localhost|127\.|10\.|192\.168\.|\[)/i.test(t);
    try { return new URL(`${local ? 'http' : 'https'}://${t}`).href; } catch (_) { return null; }
  }
  return SEARCH + encodeURIComponent(t);
}
const isWeb = (u) => { try { return /^https?:$/.test(new URL(u).protocol); } catch (_) { return false; } };
/** A vfs path as this browser's address for it, file:///… */
const fileUrl = (path) => `file://${path.split('/').map(encodeURIComponent).join('/')}`;
/** file:///… → its vfs path (normalized), or null. */
function pathFromFileUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'file:' || x.host) return null;
    const p = platform.host.pathPolicy.normalizePath(decodeURIComponent(x.pathname));
    return p && p !== '/' ? p : null;
  } catch (_) { return null; }
}
const isFile = (u) => pathFromFileUrl(u) !== null;
const opens = (u) => isWeb(u) || isFile(u);
const originOf = (u) => new URL(u).origin;
const pathOf = (u) => { const x = new URL(u); return `${x.pathname}${x.search}${x.hash}`; };

// ── Files of this OS (Open with › Web Browser, or a /path in the address bar) ──
// A file is shown in an opaque frame (no allow-same-origin, so no storage and no platform, like any
// .html outside /opt/apps, decisions.md D10), from a srcdoc this window builds. Its relative resources
// (stylesheets, scripts, images, media, icons) are read here and put into the page, but only from the
// folder the default viewer (ui.sandboxed-app) would let the page read: the file's own folder, never a
// hidden folder in it, and nothing at all for a file in /, /tmp, /mnt, a bucket's root or the home
// folder. A small script in the page sends link clicks back here: other files open as tabs of their
// own, web links through the tab's route.
const FILE_KINDS = {
  html: 'html', htm: 'html', xhtml: 'html', svg: 'image',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', bmp: 'image', ico: 'image',
  txt: 'text', log: 'text',
};
// Open with offers only types that have a system default (never .htm, .xhtml, .log: the first app to declare one of
// those becomes its default, and .xhtml is XML Viewer's).
const FILE_EXTENSIONS = Object.keys(FILE_KINDS).filter((x) => !['htm', 'xhtml', 'log'].includes(x)).map((x) => `.${x}`);
const MIME = {
  css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav',
  m4a: 'audio/mp4', flac: 'audio/flac', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain', vtt: 'text/vtt',
};
const FILE_MAX = 50e6;        // the file itself
const RESOURCE_MAX = 20e6;    // one resource put into the page
const RESOURCES_MAX = 60e6;   // all of them
const extOf = (path) => { const n = path.slice(path.lastIndexOf('/') + 1); const d = n.lastIndexOf('.'); return d > 0 ? n.slice(d + 1).toLowerCase() : ''; };
const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The folder a file's page may take resources from, or null (only the file itself). As ui.sandboxed-app's read scope. */
function resourceScope(path) {
  const { isInside } = platform.host.pathPolicy;
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  const broad = dir === '/' || dir === '/tmp' || dir === '/mnt' || /^\/mnt\/objects(\/[^/]+)?$/.test(dir) || isInside(dir, '/home/user1/.local/share');
  return broad ? null : dir;
}

/** Thrown for a file this browser doesn't show; `code` says why. */
const fileProblem = (code, message) => Object.assign(new Error(message), { code });

/** The page for a vfs file: { html, title, icon }. */
function filePage(path, hash) {
  let st;
  try { st = fs.statSync(path); } catch (_) { throw fileProblem('missing', `There's no file at ${path}.`); }
  if (st.isDirectory()) throw fileProblem('folder', `${path} is a folder.`);
  const kind = FILE_KINDS[extOf(path)];
  if (!kind) throw fileProblem('type', 'This browser shows web pages (.html), images and text files.');
  if (st.size > FILE_MAX) throw fileProblem('big', `${nameOf(path)} is ${Math.round(st.size / 1e6)} MB: too big to show here.`);
  const base = fileUrl(path);
  if (kind === 'image') {
    const src = `data:${MIME[extOf(path)] || 'application/octet-stream'};base64,${Buffer.from(fs.readFileSync(path)).toString('base64')}`;
    return { title: nameOf(path), icon: '', html: shell(base, hash, nameOf(path), 'html,body{margin:0;height:100%;background:#0e0e0e}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;object-fit:contain;background:repeating-conic-gradient(#2a2a2a 0 25%,#222 0 50%) 0 0/16px 16px}', `<img src="${src}" alt="${escapeHtml(nameOf(path))}">`) };
  }
  const text = fs.readFileSync(path, 'utf8');
  if (kind === 'text') {
    return { title: nameOf(path), icon: '', html: shell(base, hash, nameOf(path), 'body{margin:0;padding:12px 16px;color:#1d1d1f;background:#fff}pre{margin:0;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}', `<pre>${escapeHtml(text)}</pre>`) };
  }
  return htmlPage(path, text, base, hash);
}

function shell(base, hash, title, css, body) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${pageHead(base, hash)}<title>${escapeHtml(title)}</title><style>${css}</style></head><body>${body}</body></html>`;
}

/** What goes first into every file page: the script that sends clicks back. (No <base>: the OS's CSP has
 *  base-uri 'self', which a srcdoc inherits. The script resolves addresses against the file's own.) */
function pageHead(base, hash) {
  return `<script>(${filePageScript.toString()})(${JSON.stringify(base)}, ${JSON.stringify(hash || '')});</script>`;
}

// Runs in the file's page (opaque origin). Links: #id scrolls; other files and web pages go to the window
// ({wosFile: 1, type: go|open, href}), which opens them as the tab or a new tab.
function filePageScript(BASE, HASH) {
  var post = function (type, href) { try { window.parent.postMessage({ wosFile: 1, type: type, href: String(href) }, '*'); } catch (_) {} };
  var resolve = function (raw) { try { return new URL(raw, BASE); } catch (_) { return null; } };
  var scrollTo = function (hash) {
    var id = hash.replace(/^#/, '');
    try { id = decodeURIComponent(id); } catch (_) {}
    var el = id ? document.getElementById(id) || document.getElementsByName(id)[0] : null;
    if (el) el.scrollIntoView({ block: 'start' }); else if (!id) window.scrollTo(0, 0);
  };
  var onLink = function (e) {
    if (e.defaultPrevented || e.button > 1) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href], area[href]') : null;
    if (!a) return;
    var raw = a.getAttribute('href') || '';
    if (/^\s*javascript:/i.test(raw)) return;
    var u = resolve(raw);
    if (!u) return;
    if (raw.charAt(0) === '#' || (u.protocol === 'file:' && u.hash && u.href.split('#')[0] === BASE.split('#')[0])) {
      e.preventDefault();
      scrollTo(u.hash);
      return;
    }
    if (!/^(https?|file):$/.test(u.protocol)) return;
    e.preventDefault();
    post(a.target === '_blank' || e.button === 1 || e.metaKey || e.ctrlKey || e.shiftKey ? 'open' : 'go', u.href);
  };
  document.addEventListener('click', onLink);
  document.addEventListener('auxclick', onLink);
  // Forms: one sent to a file goes nowhere; a GET form to a web page opens it here with its fields.
  document.addEventListener('submit', function (e) {
    if (e.defaultPrevented) return;
    var form = e.target;
    var u = resolve(form.getAttribute('action') || '');
    e.preventDefault();
    if (!u || !/^https?:$/.test(u.protocol) || (form.method || 'get').toLowerCase() !== 'get') return;
    u.search = new URLSearchParams(new FormData(form, e.submitter || undefined)).toString();
    post(form.target === '_blank' ? 'open' : 'go', u.href);
  });
  window.open = function (url) { var u = resolve(url == null ? '' : url); if (u && /^(https?|file):$/.test(u.protocol)) post('open', u.href); return null; };
  if (HASH) window.addEventListener('DOMContentLoaded', function () { scrollTo(HASH); });
}

/** An HTML file as a page: its relative resources put in, its own <base> and refreshes taken out. */
function htmlPage(path, text, base, hash) {
  const scope = resourceScope(path);
  const { isInside, normalizePath } = platform.host.pathPolicy;
  let total = 0;
  const local = (ref, from) => {
    const r = String(ref || '').trim();
    if (!r || r.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(r) || r.startsWith('//')) return null;
    let p;
    try { p = normalizePath(decodeURIComponent(new URL(r, fileUrl(from)).pathname)); } catch (_) { return null; }
    if (!scope || !isInside(scope, p) || p === path) return null;
    if (p.slice(scope.length + 1).split('/').some((seg) => seg.startsWith('.'))) return null;   // hidden folders and files
    return p;
  };
  const read = (p, asText) => {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > RESOURCE_MAX || total + st.size > RESOURCES_MAX) return null;
      total += st.size;
      return asText ? fs.readFileSync(p, 'utf8') : Buffer.from(fs.readFileSync(p));
    } catch (_) { return null; }
  };
  const dataUrl = (p) => { const b = read(p, false); return b ? `data:${MIME[extOf(p)] || 'application/octet-stream'};base64,${b.toString('base64')}` : null; };
  const cssUrls = (css, from) => css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, ref) => { const p = local(ref, from); const d = p && dataUrl(p); return d ? `url("${d}")` : m; });
  const doc = new DOMParser().parseFromString(text, 'text/html');
  for (const el of doc.querySelectorAll('base, meta[http-equiv]')) {
    if (el.tagName === 'BASE' || /^(refresh|content-security-policy)$/i.test(el.getAttribute('http-equiv') || '')) el.remove();
  }
  for (const link of doc.querySelectorAll('link[rel~="stylesheet" i][href]')) {
    const p = local(link.getAttribute('href'), path);
    const css = p && read(p, true);
    if (css == null) continue;
    const style = doc.createElement('style');
    if (link.media) style.media = link.media;
    style.textContent = cssUrls(css, p);
    link.replaceWith(style);
  }
  for (const s of doc.querySelectorAll('script[src]')) {
    const p = local(s.getAttribute('src'), path);
    const code = p && read(p, true);
    if (code == null) continue;
    s.removeAttribute('src'); s.removeAttribute('integrity'); s.removeAttribute('crossorigin');
    s.textContent = code;
  }
  for (const [sel, attr] of [['img[src]', 'src'], ['source[src]', 'src'], ['video[src]', 'src'], ['audio[src]', 'src'], ['track[src]', 'src'], ['video[poster]', 'poster'], ['input[src]', 'src'], ['embed[src]', 'src'], ['link[rel~="icon" i][href]', 'href'], ['image[href]', 'href'], ['use[href]', 'href']]) {
    for (const el of doc.querySelectorAll(sel)) {
      const raw = el.getAttribute(attr) || '';
      const at = raw.indexOf('#');
      const p = local(at >= 0 ? raw.slice(0, at) : raw, path);
      const d = p && dataUrl(p);
      if (d) el.setAttribute(attr, d + (at >= 0 ? raw.slice(at) : ''));
    }
  }
  for (const el of doc.querySelectorAll('style')) el.textContent = cssUrls(el.textContent, path);
  for (const el of doc.querySelectorAll('[style]')) el.setAttribute('style', cssUrls(el.getAttribute('style'), path));
  const icon = doc.querySelector('link[rel~="icon" i][href^="data:image/"]')?.getAttribute('href') || '';
  const title = (doc.title || '').trim().slice(0, 300) || nameOf(path);
  const head = doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.body);
  head.insertAdjacentHTML('afterbegin', pageHead(base, hash));
  if (!doc.querySelector('meta[charset]')) head.insertAdjacentHTML('afterbegin', '<meta charset="utf-8">');
  return { title, icon, html: `<!DOCTYPE html>\n${doc.documentElement.outerHTML}` };
}

// ── Routes ─────────────────────────────────────────────────────────────────
const remote = () => {
  try { const api = platform.host.getCommand('remote-machines.web') && platform.host.callCommand('remote-machines.web'); return api && api.alive() ? api : null; } catch (_) { return null; }
};
const machineOf = (route) => (route.startsWith('m:') ? route.slice(2) : null);
async function wosCall(path, body) {
  const w = readWosPairing(fs);
  if (!w) throw Object.assign(new Error('Pair wos-proxy first.'), { code: 'unpaired' });
  let r;
  try {
    r = await fetch(`${w.url}/web${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
  } catch (_) { throw Object.assign(new Error(`wos-proxy isn't answering at ${w.url}. Is it running?`), { code: 'down' }); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw Object.assign(new Error('wos-proxy has another pairing code now: paste its new line.'), { code: 'unpaired' });
  if (r.status === 404 && path === '/open') throw Object.assign(new Error('This wos-proxy has no Web Browser service: get the new one.'), { code: 'old' });
  if (!r.ok) throw new Error(j.error || `wos-proxy answered ${r.status}`);
  return j;
}
/** wos-proxy's state for the start page: unpaired | down | old | ok. */
async function wosStatus() {
  const w = readWosPairing(fs);
  if (!w) return { state: 'unpaired' };
  try {
    const r = await fetch(`${w.url}/status`, { headers: { authorization: `Bearer ${w.token}` }, cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (r.status === 401) return { state: 'unpaired', stale: true };
    const j = await r.json();
    return { state: Array.isArray(j.services) && j.services.includes('web') ? 'ok' : 'old', url: w.url, version: j.version };
  } catch (_) { return { state: 'down', url: w.url }; }
}
const optionsFor = (route, origin) => {
  const o = settings.siteOptions[`${route}|${origin}`];
  return o && typeof o === 'object' ? { dropCsp: !!o.dropCsp, insecureTls: !!o.insecureTls, rewrite: o.rewrite !== false } : { dropCsp: false, insecureTls: false, rewrite: true };
};
async function proxyCall(route, what, params) {
  if (route === 'wos') return wosCall(`/${what}`, params);
  const api = remote();
  if (!api) throw Object.assign(new Error('Open Remote Machines: it keeps the connections to your machines.'), { code: 'no-remote' });
  const id = machineOf(route);
  if (what === 'open') return api.open(id, params.url, params.options);
  if (what === 'configure') return api.configure(id, params.id, params.options);
  return api.close(id, params.id);
}
/** The site for an origin through a route: the saved one while the proxy still knows it, else a new one. */
async function siteFor(route, origin) {
  const key = `${route}|${origin}`;
  const options = optionsFor(route, origin);
  const known = sites.get(key);
  if (known) {
    try { await proxyCall(route, 'configure', { id: known.id, options }); return known; }
    catch (e) { if (e && e.code) throw e; sites.delete(key); }   // expired: open it again
  }
  const res = await proxyCall(route, 'open', { url: `${origin}/`, options });
  if (!res || typeof res.id !== 'string' || !/^http:\/\/[a-f0-9]{32}\.localhost:\d{1,5}\/$/.test(String(res.url))) throw new Error('The proxy gave an address this browser doesn\'t use.');
  const site = { id: res.id, base: res.url, target: origin };
  sites.set(key, site);
  saveSites();
  return site;
}
/** A site's own address (http://<id>.localhost:…/path) → the real one, or null. Another host's page
 *  through the site (/__wos/f/<scheme>/<host>/path, wos-proxy's) → that host's address. */
function realFrom(href) {
  let u;
  try { u = new URL(href); } catch (_) { return null; }
  for (const s of sites.values()) {
    if (new URL(s.base).origin !== u.origin) continue;
    const f = /^\/__wos\/f\/(https?)\/([^/?#]+)(.*)$/.exec(pathOf(href));
    return f ? `${f[1]}://${f[2]}${f[3].startsWith('/') ? f[3] : `/${f[3]}`}` : s.target + pathOf(href);
  }
  return null;
}
// Files from the page come from another realm (the message's), so no instanceof.
const isBlob = (v) => /^\[object (Blob|File)\]$/.test(Object.prototype.toString.call(v));
/** A form the page sent to another site, as wos-proxy's page script reports it: { enctype, fields }. */
function cleanPost(p) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.fields) || p.fields.length > 500) return null;
  const enctype = ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'].includes(p.enctype) ? p.enctype : 'application/x-www-form-urlencoded';
  const fields = p.fields.filter((f) => Array.isArray(f) && typeof f[0] === 'string' && f[0].length <= 1000
    && ((typeof f[1] === 'string' && f[1].length <= 1e6) || (isBlob(f[1]) && f[1].size <= 50e6)));
  return { enctype, fields };
}

// ── Look ───────────────────────────────────────────────────────────────────
const CSS = `
:root {
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
  --vs-text: rgba(255, 255, 255, 0.96); --vs-text-2: rgba(255, 255, 255, 0.66); --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075); --vs-fill-2: rgba(255, 255, 255, 0.13); --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20); --vs-stroke: rgba(255, 255, 255, 0.13); --vs-separator: rgba(255, 255, 255, 0.09);
  --vs-strong: rgba(255, 255, 255, 0.94); --vs-on-strong: #1c1c1e; --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-danger: #ff7a70; --vs-ok: #5fd08a; --vs-warn: #ffc65c; --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --menu-bg: rgba(40, 40, 44, 0.96);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86); --vs-text-2: rgba(0, 0, 0, 0.56); --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50); --vs-fill-2: rgba(0, 0, 0, 0.06); --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.06); --vs-stroke: rgba(0, 0, 0, 0.07); --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-strong: #1c1c1e; --vs-on-strong: #ffffff; --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-danger: #d70015; --vs-ok: #1f8f4a; --vs-warn: #a86400; --menu-bg: rgba(250, 250, 252, 0.97);
}
:root { color-scheme: normal; }
* { box-sizing: border-box; scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: transparent; color: var(--vs-text); font: 13px/1.4 var(--vs-font); -webkit-font-smoothing: antialiased; }
@font-face { font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2'); }
.ic { font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none; white-space: nowrap; direction: ltr; font-feature-settings: 'liga'; user-select: none; display: inline-block; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0; }
.wb { display: flex; flex-direction: column; height: 100%; }
.wb-tabs { display: flex; align-items: center; gap: 4px; padding: 6px 8px 0; min-width: 0; overflow-x: auto; scrollbar-width: none; flex-shrink: 0; }
.wb-tab { display: flex; align-items: center; gap: 6px; min-width: 90px; max-width: 220px; flex: 0 1 200px; height: 30px; padding: 0 6px 0 10px; border-radius: 10px 10px 0 0; background: transparent; color: var(--vs-text-2); cursor: default; border: 0; font: inherit; }
.wb-tab:hover { background: var(--vs-fill); }
.wb-tab.on { background: var(--vs-fill-2); color: var(--vs-text); }
.wb-tab .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.wb-tab img, .wb-tab .fav { width: 16px; height: 16px; flex-shrink: 0; border-radius: 3px; }
.wb-tab .x { width: 20px; height: 20px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; opacity: .6; }
.wb-tab .x:hover { background: var(--vs-fill-3); opacity: 1; }
.wb-tab .x .ic { font-size: 15px; }
.wb-tab.loading .fav { animation: wb-spin 1s linear infinite; }
@keyframes wb-spin { to { transform: rotate(360deg); } }
.wb-bar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: var(--vs-fill-2); border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; }
.wb-btn { height: 30px; min-width: 30px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text); cursor: pointer; padding: 0 7px; font: inherit; flex-shrink: 0; }
.wb-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.wb-btn:disabled { opacity: .35; cursor: default; }
.wb-btn.on { background: var(--vs-strong); color: var(--vs-on-strong); }
.wb-route { max-width: 190px; padding: 0 10px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.wb-route .l { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.wb-addr { flex: 1; min-width: 60px; height: 30px; border: 0; border-radius: 999px; padding: 0 14px; background: var(--vs-recessed); color: var(--vs-text); font: 13px var(--vs-font); outline: none; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.wb-addr:focus { box-shadow: inset 0 0 0 2px var(--vs-selected-rim, rgba(120,170,255,.8)); }
.wb-stage { position: relative; flex: 1; min-height: 0; }
.wb-stage iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #fff; }
.wb-stage iframe[hidden] { display: none; }
.wb-msg { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; text-align: center; color: var(--vs-text-2); background: transparent; }
.wb-msg .box { max-width: 520px; display: flex; flex-direction: column; gap: 12px; align-items: center; }
.wb-msg h2 { margin: 0; font-size: 17px; color: var(--vs-text); font-weight: 600; }
.wb-msg p { margin: 0; }
.wb-start { position: absolute; inset: 0; overflow-y: auto; padding: 48px 24px 24px; }
.wb-start .inner { max-width: 620px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
.wb-start h1 { margin: 0; font-size: 24px; font-weight: 600; text-align: center; }
.wb-search { height: 44px; border: 0; border-radius: 999px; padding: 0 20px; background: var(--vs-recessed); color: var(--vs-text); font: 15px var(--vs-font); outline: none; box-shadow: inset 0 0 0 1px var(--vs-stroke); width: 100%; }
.wb-card { border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.wb-card h3 { margin: 0; font-size: 12px; font-weight: 600; letter-spacing: .3px; text-transform: uppercase; color: var(--vs-text-2); }
.wb-routes { display: flex; flex-direction: column; gap: 6px; }
.wb-r { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 12px; cursor: pointer; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; width: 100%; }
.wb-r:hover { background: var(--vs-fill-2); }
.wb-r.on { background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.wb-r .n { flex: 1; min-width: 0; }
.wb-r .n small { display: block; color: var(--vs-text-2); font-size: 12px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vs-text-3); flex-shrink: 0; }
.dot.ok { background: var(--vs-ok); } .dot.warn { background: var(--vs-warn); } .dot.bad { background: var(--vs-danger); }
.wb-pair { display: flex; flex-direction: column; gap: 8px; }
.wb-pair code, .wb-cmd { display: block; padding: 8px 10px; border-radius: 10px; background: var(--vs-recessed); font: 12px ui-monospace, Menlo, monospace; word-break: break-all; user-select: text; }
.wb-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.wb-input { flex: 1; min-width: 180px; height: 32px; border: 0; border-radius: 10px; padding: 0 10px; background: var(--vs-recessed); color: var(--vs-text); font: 12px ui-monospace, Menlo, monospace; outline: none; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.wb-pill { height: 30px; padding: 0 14px; border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font: inherit; cursor: pointer; }
.wb-pill.primary { background: var(--vs-strong); color: var(--vs-on-strong); box-shadow: none; }
.wb-pill:hover { filter: brightness(1.08); }
.wb-recent { display: flex; flex-direction: column; }
.wb-recent a { display: flex; gap: 10px; align-items: baseline; padding: 6px 8px; border-radius: 8px; color: inherit; text-decoration: none; min-width: 0; }
.wb-recent a:hover { background: var(--vs-fill-2); }
.wb-recent .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-recent .u { color: var(--vs-text-3); font-size: 12px; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-note { color: var(--vs-text-2); font-size: 12px; }
.wb-err { color: var(--vs-danger); font-size: 12px; }
.wb-menu { position: absolute; z-index: 20; min-width: 260px; max-width: 360px; padding: 6px; border-radius: 14px; background: var(--menu-bg); box-shadow: 0 12px 40px rgba(0,0,0,.35), inset 0 0 0 1px var(--vs-stroke); backdrop-filter: blur(30px); }
.wb-menu .sep { height: 1px; margin: 4px 6px; background: var(--vs-separator); }
.wb-menu .hd { padding: 6px 10px 2px; font-size: 11px; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: .3px; }
.wb-panel { position: absolute; z-index: 15; top: 8px; right: 8px; width: min(420px, calc(100% - 16px)); padding: 14px; border-radius: 16px; background: var(--menu-bg); box-shadow: 0 12px 40px rgba(0,0,0,.35), inset 0 0 0 1px var(--vs-stroke); display: flex; flex-direction: column; gap: 10px; }
.wb-panel label { display: flex; gap: 8px; align-items: center; }
.wb-panel textarea { min-height: 70px; border: 0; border-radius: 10px; padding: 8px 10px; background: var(--vs-recessed); color: var(--vs-text); font: 12px/1.45 ui-monospace, Menlo, monospace; resize: vertical; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
`;

// ── DOM helpers (this window's document) ──────────────────────────────────
function maker(doc) {
  const h = (tag, attrs, ...children) => {
    const el = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : doc.createTextNode(String(c)));
    return el;
  };
  const ic = (name) => h('span', { class: 'ic', 'aria-hidden': 'true' }, name);
  return { h, ic };
}

// ── Windows ────────────────────────────────────────────────────────────────
const liveWindows = new Set();   // { pid, used, attached(), openTab(url) }

function run(body, props, target) {
  if (!body) { platform.host.openWindow('ui.web-browser', typeof target === 'string' ? target : ''); return; }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  const { h, ic } = maker(doc);
  const osOrigin = platform.window.location.origin;
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';

  // ── State ──
  const tabs = [];
  let active = null;
  let seq = 0;
  let wos = { state: 'checking' };
  let menu = null;
  let panel = null;
  const defaultRoute = () => {
    if (settings.route === 'direct' || settings.route === 'wos') return settings.route;
    if (machineOf(settings.route) && remote()) return settings.route;
    return readWosPairing(fs) ? 'wos' : 'direct';
  };
  const routeLabel = (route) => {
    if (route === 'wos') return 'This computer';
    if (route === 'direct') return 'Direct';
    const m = (remote()?.machines() || []).find((x) => x.id === machineOf(route));
    return m ? m.name : 'A machine';
  };
  const routeIcon = (route) => (route === 'wos' ? 'computer' : route === 'direct' ? 'public' : 'lan');

  // ── Layout ──
  const tabStrip = h('div', { class: 'wb-tabs', role: 'tablist' });
  const newTabBtn = h('button', { class: 'wb-btn', title: 'New tab (⌥T)', 'aria-label': 'New tab', dataset: { action: 'new-tab' }, onclick: () => select(addTab('')) }, ic('add'));
  const backBtn = h('button', { class: 'wb-btn', title: 'Back', 'aria-label': 'Back', dataset: { action: 'back' }, onclick: () => go(-1) }, ic('arrow_back'));
  const fwdBtn = h('button', { class: 'wb-btn', title: 'Forward', 'aria-label': 'Forward', dataset: { action: 'forward' }, onclick: () => go(1) }, ic('arrow_forward'));
  const reloadBtn = h('button', { class: 'wb-btn', title: 'Reload', 'aria-label': 'Reload', dataset: { action: 'reload' }, onclick: () => reload() }, ic('refresh'));
  const routeBtn = h('button', { class: 'wb-btn wb-route', title: 'Where sites are fetched from', dataset: { action: 'route' }, onclick: (e) => { e.stopPropagation(); toggleRouteMenu(); } }, ic('computer'), h('span', { class: 'l' }, ''));
  const addr = h('input', { class: 'wb-addr', 'aria-label': 'Address', placeholder: 'Search or enter an address', spellcheck: 'false', autocomplete: 'off', dataset: { field: 'address' } });
  const siteBtn = h('button', { class: 'wb-btn', title: 'Site settings', 'aria-label': 'Site settings', dataset: { action: 'site-settings' }, onclick: (e) => { e.stopPropagation(); toggleSitePanel(); } }, ic('tune'));
  const outBtn = h('button', { class: 'wb-btn', title: 'Open in a browser tab', 'aria-label': 'Open in a browser tab', dataset: { action: 'open-outside' }, onclick: () => openOutside() }, ic('open_in_new'));
  const stage = h('div', { class: 'wb-stage' });
  const root = h('div', { class: 'wb' }, h('div', { class: 'wb-tabs-row', style: 'display:flex;align-items:center;min-width:0' }, tabStrip, newTabBtn),
    h('div', { class: 'wb-bar' }, backBtn, fwdBtn, reloadBtn, routeBtn, addr, siteBtn, outBtn), stage);
  body.append(root);

  addr.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const u = toUrl(addr.value); if (u) navigate(active, u); else showMessage(active, 'That isn\'t an address this browser opens.', 'Web sites (http://, https://) and files of this OS (/path or file:///path).'); }
    if (e.key === 'Escape') { addr.value = active?.entries[active.index]?.url || ''; addr.blur(); }
  });
  addr.addEventListener('focus', () => addr.select());

  // ── Tabs ──
  function addTab(url, route = active ? active.route : defaultRoute()) {
    const tab = { id: ++seq, route, entries: [], index: -1, title: 'New Tab', icon: '', loading: false, expect: false, frame: null, msg: null, start: null, mode: '' };
    tab.el = h('div', { class: 'wb-tab', role: 'tab', dataset: { tab: String(tab.id) }, onmousedown: (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab); } }, onclick: () => select(tab) },
      h('span', { class: 'fav ic' }, 'public'), h('span', { class: 't' }, 'New Tab'),
      h('span', { class: 'x', title: 'Close tab', role: 'button', 'aria-label': 'Close tab', onclick: (e) => { e.stopPropagation(); closeTab(tab); } }, ic('close')));
    tabStrip.append(tab.el);
    tabs.push(tab);
    if (url) navigate(tab, url);
    return tab;
  }
  function select(tab) {
    active = tab;
    for (const t of tabs) {
      t.el.classList.toggle('on', t === tab);
      t.el.setAttribute('aria-selected', String(t === tab));
      if (t.frame) t.frame.hidden = t !== tab || !t.entries.length || !!t.msg;
      if (t.msg) t.msg.hidden = t !== tab;
      if (t.start) t.start.hidden = t !== tab;
    }
    if (!tab.entries.length) showStart(tab);
    closeMenus();
    update();
    if (!tab.entries.length) setTimeout(() => tab.start?.querySelector('.wb-search')?.focus(), 0);
  }
  function closeTab(tab) {
    const at = tabs.indexOf(tab);
    if (at < 0) return;
    tabs.splice(at, 1);
    tab.el.remove(); tab.frame?.remove(); tab.msg?.remove(); tab.start?.remove();
    if (!tabs.length) { props.close?.(); return; }
    if (active === tab) select(tabs[Math.min(at, tabs.length - 1)]);
  }
  function setTabLook(tab) {
    const entry = tab.entries[tab.index];
    const title = tab.title || (entry ? (isFile(entry.url) ? nameOf(pathFromFileUrl(entry.url)) : new URL(entry.url).host) : 'New Tab');
    tab.el.querySelector('.t').textContent = title;
    tab.el.title = entry ? `${title}\n${entry.url}${isFile(entry.url) ? '' : `\nvia ${routeLabel(tab.route)}`}` : title;
    tab.el.classList.toggle('loading', tab.loading);
    const old = tab.el.querySelector('.fav');
    let fav;
    if (tab.loading) fav = h('span', { class: 'fav ic' }, 'progress_activity');
    else if (tab.icon) { fav = h('img', { class: 'fav', src: tab.icon, alt: '', referrerpolicy: 'no-referrer' }); fav.onerror = () => fav.replaceWith(h('span', { class: 'fav ic' }, 'public')); }
    else fav = h('span', { class: 'fav ic' }, entry ? (isFile(entry.url) ? 'description' : 'public') : 'tab');
    old.replaceWith(fav);
  }
  function update() {
    const tab = active;
    if (!tab) return;
    setTabLook(tab);
    const entry = tab.entries[tab.index];
    if (doc.activeElement !== addr) addr.value = entry ? entry.url : '';
    backBtn.disabled = tab.index <= 0;
    fwdBtn.disabled = tab.index >= tab.entries.length - 1;
    reloadBtn.disabled = !entry;
    const file = !!entry && isFile(entry.url);
    outBtn.disabled = !entry || file;
    siteBtn.disabled = !entry || file || tab.route === 'direct';
    routeBtn.querySelector('.ic').textContent = routeIcon(tab.route);
    routeBtn.querySelector('.l').textContent = routeLabel(tab.route);
    routeBtn.title = tab.route === 'wos' ? 'Fetched by wos-proxy on this computer' : tab.route === 'direct' ? 'Framed directly, nothing in between (only sites that allow it)' : `Fetched by ${routeLabel(tab.route)} over SSH (Remote Machines)`;
    props.setTitle?.(tab.title && entry ? `${tab.title} — Web Browser` : 'Web Browser');
  }

  // ── Frames ──
  function frameFor(tab, mode) {
    if (tab.frame && tab.mode === mode) return tab.frame;
    tab.frame?.remove();
    // Proxied pages are their own origin (<id>.localhost), never this OS's: same-origin there is theirs.
    // The OS's own pages never get allow-same-origin here (they'd reach the OS).
    // Files of this OS (mode 'file') are opaque too, as any .html outside /opt/apps (D10).
    const sandbox = { proxied: PROXIED_SANDBOX, direct: DIRECT_SANDBOX, file: FILE_SANDBOX }[mode] || OPAQUE_SANDBOX;
    tab.frame = h('iframe', { name: `wb-tab-${tab.id}-${Date.now().toString(36)}`, sandbox, referrerpolicy: 'no-referrer', allow: 'fullscreen; clipboard-write', title: 'Web page', dataset: { tabFrame: String(tab.id) } });
    tab.mode = mode;
    tab.frame.addEventListener('load', () => { tab.loading = false; if (active === tab) update(); else setTabLook(tab); });
    tab.frame.hidden = active !== tab;
    stage.append(tab.frame);
    return tab.frame;
  }
  function point(frame, href, post) {
    if (post) return postInto(frame, href, post);
    // location.replace adds no entry to the page's joint session history; the first load sets src.
    if (!frame.getAttribute('src')) { frame.src = href; return; }
    try { frame.contentWindow.location.replace(href); } catch (_) { frame.src = href; }
  }
  /** Sends a form the page posted to another site, to that site's address in the frame (a POST navigation). */
  function postInto(frame, href, post) {
    const form = h('form', { method: 'post', action: href, target: frame.name, enctype: post.enctype, hidden: true });
    const view = doc.defaultView;
    for (const [name, value] of post.fields) {
      if (typeof value === 'string') { form.append(h('input', { type: 'hidden', name, value })); continue; }
      const input = h('input', { type: 'file', name });
      try { const dt = new view.DataTransfer(); dt.items.add(new view.File([value], value.name || 'file', { type: value.type })); input.files = dt.files; } catch (_) { continue; }
      form.append(input);
    }
    doc.body.append(form);
    form.submit();
    form.remove();
  }
  function showStart(tab) {
    tab.msg?.remove(); tab.msg = null;
    if (tab.frame) tab.frame.hidden = true;
    tab.start?.remove();
    tab.start = startPage(tab);
    tab.start.hidden = active !== tab;
    stage.append(tab.start);
  }
  function showMessage(tab, title, text, ...actions) {
    if (!tab) return;
    tab.loading = false;
    tab.msg?.remove();
    tab.start?.remove(); tab.start = null;
    if (tab.frame) tab.frame.hidden = true;
    tab.msg = h('div', { class: 'wb-msg', role: 'status', dataset: { role: 'message' } }, h('div', { class: 'box' }, h('h2', {}, title), text ? h('p', {}, text) : null, actions.length ? h('div', { class: 'wb-row', style: 'justify-content:center' }, ...actions) : null));
    tab.msg.hidden = active !== tab;
    stage.append(tab.msg);
    if (active === tab) update(); else setTabLook(tab);
  }
  const clearMessage = (tab) => { tab.msg?.remove(); tab.msg = null; tab.start?.remove(); tab.start = null; };

  // ── Navigation ──
  /** Opens url in tab: a new entry (push), or the current one replaced (replace / history moves). */
  async function navigate(tab, url, { push = true, post = null } = {}) {
    if (!tab || !opens(url)) return;
    closeMenus();
    if (push) { tab.entries = tab.entries.slice(0, tab.index + 1).concat({ url, title: '' }); tab.index = tab.entries.length - 1; }
    else tab.entries[tab.index] = { ...(tab.entries[tab.index] || {}), url };
    tab.title = ''; tab.icon = ''; tab.loading = true;
    const nav = (tab.navSeq = (tab.navSeq || 0) + 1);
    if (active === tab) update(); else setTabLook(tab);
    if (isFile(url)) { showFile(tab, url); if (active === tab) update(); return; }
    const origin = originOf(url);
    try {
      if (tab.route === 'direct') {
        clearMessage(tab);
        const frame = frameFor(tab, origin === osOrigin ? 'opaque' : 'direct');
        frame.hidden = active !== tab;
        tab.expect = false;
        point(frame, url);
        remember(url, '');
      } else {
        const site = await siteFor(tab.route, origin);
        if (nav !== tab.navSeq) return;   // another navigation started meanwhile
        clearMessage(tab);
        const frame = frameFor(tab, 'proxied');
        frame.hidden = active !== tab;
        tab.expect = true;   // the next report from the page is this navigation (redirects included)
        point(frame, site.base.replace(/\/$/, '') + pathOf(url), post);
      }
    } catch (e) {
      if (nav !== tab.navSeq) return;
      routeProblem(tab, e, url);
    }
    if (active === tab) update();
  }
  /** A file of this OS in the tab: a new opaque frame with the page built from it (no history entries). */
  function showFile(tab, url) {
    const path = pathFromFileUrl(url);
    let page;
    try { page = filePage(path, new URL(url).hash); } catch (e) { fileProblemMessage(tab, e, path); return; }
    clearMessage(tab);
    tab.frame?.remove(); tab.frame = null; tab.mode = '';
    const frame = frameFor(tab, 'file');
    frame.title = page.title;
    frame.srcdoc = page.html;
    tab.expect = false;
    tab.title = page.title;
    tab.icon = page.icon;
    tab.entries[tab.index].title = page.title;
    remember(url, page.title);
  }
  function fileProblemMessage(tab, e, path) {
    const dir = path.slice(0, path.lastIndexOf('/')) || '/';
    const files = h('button', { class: 'wb-pill', dataset: { action: 'show-in-files' }, onclick: () => platform.host.openWindow('explorer', e.code === 'folder' ? path : dir) }, e.code === 'folder' ? 'Open in Files' : 'Show in Files');
    showMessage(tab, `Can't show ${nameOf(path)}`, String(e && e.message || e), files);
  }
  function routeProblem(tab, e, url) {
    const retry = h('button', { class: 'wb-pill primary', dataset: { action: 'retry' }, onclick: () => navigate(tab, url, { push: false }) }, 'Try again');
    const direct = h('button', { class: 'wb-pill', dataset: { action: 'use-direct' }, onclick: () => { tab.route = 'direct'; navigate(tab, url, { push: false }); } }, 'Open directly');
    if (e && (e.code === 'unpaired' || e.code === 'down' || e.code === 'old')) {
      showMessage(tab, e.code === 'unpaired' ? 'Pair wos-proxy' : e.code === 'old' ? 'Update wos-proxy' : 'wos-proxy isn\'t running', String(e.message || e));
      tab.msg.querySelector('.box').append(pairCard(() => navigate(tab, url, { push: false })), h('div', { class: 'wb-row', style: 'justify-content:center' }, direct));
      return;
    }
    if (e && e.code === 'no-remote') {
      showMessage(tab, 'Open Remote Machines', String(e.message), h('button', { class: 'wb-pill primary', dataset: { action: 'open-remote' }, onclick: () => openRemote(() => navigate(tab, url, { push: false })) }, 'Open Remote Machines'), direct);
      return;
    }
    const machine = machineOf(tab.route);
    const show = machine ? h('button', { class: 'wb-pill', onclick: () => remote()?.show(machine) }, 'Show in Remote Machines') : null;
    showMessage(tab, `Couldn't open ${new URL(url).host}`, String(e && e.message || e), retry, show, direct);
  }
  function go(delta) {
    const tab = active;
    if (!tab) return;
    const i = tab.index + delta;
    if (i < 0 || i >= tab.entries.length) return;
    tab.index = i;
    navigate(tab, tab.entries[i].url, { push: false });
  }
  function reload() { const tab = active; const e = tab?.entries[tab.index]; if (e) navigate(tab, e.url, { push: false }); }
  function openOutside() {
    const tab = active;
    const e = tab?.entries[tab.index];
    if (!e || isFile(e.url)) return;
    // The real address, in a tab of this browser (not through the proxy), without an opener.
    platform.window.open(e.url, '_blank', 'noopener,noreferrer');
  }

  // ── Reports from pages (wos-proxy's script in each page) ──
  const tabOfSource = (source) => tabs.find((t) => t.frame && t.frame.contentWindow === source);
  const onMessage = (e) => {
    const d = e.data;
    if (d && d.wosFile === 1) { onFileMessage(e); return; }
    if (!d || d.wosWeb !== 1 || typeof d.type !== 'string') return;
    const tab = tabOfSource(e.source);
    if (!tab || tab.mode !== 'proxied') return;
    const href = typeof d.href === 'string' ? d.href.slice(0, 8192) : '';
    if (!isWeb(href)) return;
    const real = realFrom(href) || href;
    if (!isWeb(real)) return;
    if (d.type === 'nav') {
      if (realFrom(href) === null) return;   // not one of this browser's sites
      const title = typeof d.title === 'string' ? d.title.slice(0, 300) : '';
      const cur = tab.entries[tab.index];
      if (tab.expect || !cur) { tab.expect = false; if (cur) cur.url = real; else { tab.entries = [{ url: real, title }]; tab.index = 0; } }
      else if (cur.url !== real) { tab.entries = tab.entries.slice(0, tab.index + 1).concat({ url: real, title }); tab.index++; }
      const entry = tab.entries[tab.index];
      entry.title = title;
      tab.title = title;
      // The page's icon, only from its own site address (never another origin it names).
      tab.icon = typeof d.icon === 'string' && d.icon.startsWith(new URL(href).origin + '/') ? d.icon : '';
      tab.loading = false;
      remember(real, title);
      if (active === tab) update(); else setTabLook(tab);
    } else if (d.type === 'go') {
      const post = cleanPost(d.post);
      if (d.replace && (tab.expect || !d.post)) navigate(tab, real, { push: false, post });
      else navigate(tab, real, { post });
    } else if (d.type === 'open') {
      const t = addTab(real, tab.route);
      select(t);
    }
  };
  // From a file's page (filePageScript): a link to another file or a web page.
  function onFileMessage(e) {
    const tab = tabOfSource(e.source);
    if (!tab || tab.mode !== 'file') return;
    const href = typeof e.data.href === 'string' ? e.data.href.slice(0, 8192) : '';
    if (!opens(href)) return;
    if (e.data.type === 'go') navigate(tab, href);
    else if (e.data.type === 'open') select(addTab(href, tab.route));
  }
  win.addEventListener('message', onMessage);

  // ── Route menu ──
  function closeMenus() { menu?.remove(); menu = null; panel?.remove(); panel = null; }
  doc.addEventListener('mousedown', (e) => { if (menu && !menu.contains(e.target) && !routeBtn.contains(e.target)) { menu.remove(); menu = null; } });
  function routeItems(current, pick) {
    const items = [];
    const wosDot = wos.state === 'ok' ? 'ok' : wos.state === 'checking' ? '' : wos.state === 'unpaired' ? '' : 'bad';
    const wosText = { ok: `wos-proxy ${wos.version || ''} at ${wos.url || ''}`, checking: 'Checking wos-proxy…', unpaired: 'wos-proxy: not paired yet', down: 'wos-proxy isn\'t answering', old: 'wos-proxy needs an update' }[wos.state] || '';
    items.push(h('button', { class: `wb-r${current === 'wos' ? ' on' : ''}`, dataset: { route: 'wos' }, onclick: () => pick('wos') }, ic('computer'), h('span', { class: 'n' }, 'This computer', h('small', {}, wosText)), h('span', { class: `dot ${wosDot}` })));
    const api = remote();
    if (api) {
      for (const m of api.machines()) {
        const dot = m.status === 'online' ? 'ok' : m.status === 'connecting' ? 'warn' : m.status === 'offline' ? '' : 'bad';
        items.push(h('button', { class: `wb-r${current === `m:${m.id}` ? ' on' : ''}`, dataset: { route: `m:${m.id}` }, onclick: () => pick(`m:${m.id}`) }, ic('lan'), h('span', { class: 'n' }, m.name, h('small', {}, `${m.address} · ${m.status === 'online' ? 'connected' : m.status === 'offline' ? 'connects when used' : m.status}`)), h('span', { class: `dot ${dot}` })));
      }
      if (!api.machines().length) items.push(h('div', { class: 'wb-note', style: 'padding:6px 10px' }, 'No machines in Remote Machines yet.'));
    } else if (platform.host.getCommand('ui.remote-machines')) {
      items.push(h('button', { class: 'wb-r', dataset: { action: 'open-remote' }, onclick: () => openRemote(() => { closeMenus(); toggleRouteMenu(); }) }, ic('lan'), h('span', { class: 'n' }, 'Your machines', h('small', {}, 'Open Remote Machines to browse through them'))));
    }
    items.push(h('button', { class: `wb-r${current === 'direct' ? ' on' : ''}`, dataset: { route: 'direct' }, onclick: () => pick('direct') }, ic('public'), h('span', { class: 'n' }, 'Direct', h('small', {}, 'Framed as it is: only sites that allow it'))));
    return items;
  }
  function setRoute(tab, route) {
    tab.route = route;
    settings.route = route;
    saveSettings();
    const entry = tab.entries[tab.index];
    if (entry) navigate(tab, entry.url, { push: false });
    else showStart(tab);
    update();
  }
  function toggleRouteMenu() {
    if (menu) { closeMenus(); return; }
    closeMenus();
    const tab = active;
    menu = h('div', { class: 'wb-menu', role: 'menu', dataset: { role: 'route-menu' } }, h('div', { class: 'hd' }, 'Fetch sites from'), ...routeItems(tab.route, (r) => { closeMenus(); setRoute(tab, r); }));
    const r = routeBtn.getBoundingClientRect(), s = root.getBoundingClientRect();
    menu.style.left = `${Math.max(8, r.left - s.left)}px`;
    menu.style.top = `${r.bottom - s.top + 6}px`;
    root.style.position = 'relative';
    root.append(menu);
    refreshWos().then((changed) => { if (changed && menu && active === tab) { closeMenus(); toggleRouteMenu(); } });
  }
  async function refreshWos() {
    const before = JSON.stringify(wos);
    wos = await wosStatus();
    return before !== JSON.stringify(wos);
  }
  function openRemote(then) {
    platform.host.openWindow('ui.remote-machines');
    let n = 0;
    const timer = setInterval(() => { if (remote() || ++n > 75) { clearInterval(timer); if (remote()) then?.(); } }, 200);
  }

  // ── Site settings ──
  function toggleSitePanel() {
    if (panel) { closeMenus(); return; }
    closeMenus();
    const tab = active;
    const entry = tab?.entries[tab.index];
    if (!entry || tab.route === 'direct') return;
    const origin = originOf(entry.url);
    const key = `${tab.route}|${origin}`;
    const o = optionsFor(tab.route, origin);
    const saved = settings.siteOptions[key] || {};
    const box = (name, text, on) => h('label', {}, h('input', { type: 'checkbox', dataset: { opt: name }, checked: on }), text);
    const headers = h('textarea', { spellcheck: 'false', 'aria-label': 'Request headers', placeholder: 'Authorization: Bearer …\nUser-Agent: Mozilla/5.0 …' });
    headers.value = Object.entries(saved.requestHeaders && typeof saved.requestHeaders === 'object' ? saved.requestHeaders : {}).map(([k, v]) => `${k}: ${v}`).join('\n');
    const apply = async () => {
      const next = { rewrite: true, dropCsp: false, insecureTls: false };
      for (const b of panel.querySelectorAll('input[data-opt]')) next[b.dataset.opt] = b.checked;
      const requestHeaders = {};
      for (const line of headers.value.split('\n')) {
        const at = line.indexOf(':');
        const name = at > 0 ? line.slice(0, at).trim() : '';
        if (/^[!#$%&'*+.^_`|~0-9a-zA-Z-]{1,100}$/.test(name)) requestHeaders[name.toLowerCase()] = line.slice(at + 1).trim().slice(0, 4000);
      }
      settings.siteOptions[key] = { ...next, requestHeaders };
      saveSettings();
      const site = sites.get(key);
      try { if (site) await proxyCall(tab.route, 'configure', { id: site.id, options: { ...next, requestHeaders } }); } catch (_) { /* opened again on reload */ }
      closeMenus();
      reload();
    };
    panel = h('div', { class: 'wb-panel', dataset: { role: 'site-panel' } },
      h('strong', {}, new URL(entry.url).host),
      h('div', { class: 'wb-note' }, `Through ${routeLabel(tab.route)}. Framing blockers are always removed.`),
      box('rewrite', 'Rewrite the site\'s own links to stay here', o.rewrite),
      box('dropCsp', 'Remove the site\'s Content-Security-Policy', o.dropCsp),
      box('insecureTls', 'Accept invalid TLS certificates', o.insecureTls),
      h('div', { class: 'wb-note' }, 'Request headers sent to the site (Name: value; "Name:" removes one)'), headers,
      h('div', { class: 'wb-row', style: 'justify-content:flex-end' }, h('button', { class: 'wb-pill', onclick: () => closeMenus() }, 'Cancel'), h('button', { class: 'wb-pill primary', dataset: { action: 'apply-site' }, onclick: apply }, 'Apply and reload')));
    root.style.position = 'relative';
    panel.style.top = `${stage.offsetTop + 8}px`;
    root.append(panel);
  }

  // ── Pairing (wos-proxy) ──
  function pairCard(onPaired) {
    const site = osOrigin;
    const one = `curl -fsSL ${site}/public/run.sh | bash -s -- ${site} wos-proxy`;
    const input = h('input', { class: 'wb-input', placeholder: 'http://127.0.0.1:7820#wos_…', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'The line wos-proxy prints', dataset: { field: 'wos-line' } });
    const err = h('div', { class: 'wb-err', role: 'alert' });
    const pair = async () => {
      const w = parseWosLine(input.value);
      if (!w) { err.textContent = 'That isn\'t wos-proxy\'s line: paste it whole, like http://127.0.0.1:7820#wos_…'; return; }
      saveWosPairing(fs, w);
      await refreshWos();
      if (wos.state === 'ok') { err.textContent = ''; onPaired?.(); }
      else err.textContent = wos.state === 'down' ? `Nothing answers at ${w.url}. Is wos-proxy running?` : wos.state === 'old' ? 'This wos-proxy has no Web Browser service: download the new one.' : 'wos-proxy doesn\'t take that code: paste the line it prints now.';
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') pair(); });
    return h('div', { class: 'wb-pair', dataset: { role: 'pair' }, style: 'text-align:left;width:100%' },
      h('div', { class: 'wb-note' }, 'wos-proxy fetches sites for this browser from your computer. Run it (Node.js 20) in a terminal on macOS or Linux:'),
      h('code', { class: 'wb-cmd' }, one),
      h('div', { class: 'wb-note' }, 'Or download ', h('a', { href: '/public/downloads/wos-proxy/wos-proxy.mjs', download: 'wos-proxy.mjs', style: 'color:inherit' }, 'wos-proxy.mjs'), ` and run node wos-proxy.mjs --origin ${site}. Then paste the line it prints (one pairing for every app that uses it):`),
      h('div', { class: 'wb-row' }, input, h('button', { class: 'wb-pill primary', dataset: { action: 'pair' }, onclick: pair }, 'Connect')), err);
  }

  // ── Start page ──
  function startPage(tab) {
    const search = h('input', { class: 'wb-search', placeholder: 'Search or enter an address', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Search or address', dataset: { field: 'start-address' } });
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const u = toUrl(search.value); if (u) navigate(tab, u); } });
    const routes = h('div', { class: 'wb-routes' });
    const pairBox = h('div');
    const drawRoutes = () => {
      routes.replaceChildren(...routeItems(tab.route, (r) => { tab.route = r; settings.route = r; saveSettings(); drawRoutes(); update(); }));
      pairBox.replaceChildren(...(tab.route === 'wos' && wos.state !== 'ok' && wos.state !== 'checking' ? [pairCard(() => drawRoutes())] : []));
    };
    drawRoutes();
    refreshWos().then(() => drawRoutes());
    const recent = history.slice(0, 12).map((x) => h('a', { href: x.url, dataset: { recent: x.url }, onclick: (e) => { e.preventDefault(); navigate(tab, x.url); } }, h('span', { class: 't' }, x.title || new URL(x.url).host || x.url), h('span', { class: 'u' }, x.url)));
    const clear = h('button', { class: 'wb-pill', style: 'align-self:flex-start', dataset: { action: 'clear-history' }, onclick: () => { history = []; writeJson('history.json', []); showStart(tab); } }, 'Clear history');
    return h('div', { class: 'wb-start', dataset: { role: 'start' } }, h('div', { class: 'inner' },
      h('h1', {}, 'Web Browser'), search,
      h('div', { class: 'wb-card' }, h('h3', {}, 'Fetch sites from'), routes, pairBox,
        h('div', { class: 'wb-note' }, 'Through a proxy, each site gets an address of its own on this computer (http://…localhost), so it can\'t reach this OS or other sites\' data. Resources from other sites (images, fonts) load directly.')),
      recent.length ? h('div', { class: 'wb-card' }, h('h3', {}, 'Recent'), h('div', { class: 'wb-recent' }, ...recent), clear) : null));
  }

  // ── Keys ──
  doc.addEventListener('keydown', (e) => {
    if (e.altKey && !e.metaKey && !e.ctrlKey && (e.code === 'KeyT')) { e.preventDefault(); select(addTab('')); }
    else if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyW') { e.preventDefault(); if (active) closeTab(active); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') { e.preventDefault(); addr.focus(); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') { e.preventDefault(); reload(); }
    else if (e.key === 'Escape') closeMenus();
  }, true);

  // ── This window ──
  const entry = {
    pid: props.pid, used: Date.now(),
    attached: () => !!win.frameElement?.isConnected,
    openTab: (url) => { entry.used = Date.now(); select(addTab(url)); },
  };
  liveWindows.add(entry);
  doc.addEventListener('mousedown', () => { entry.used = Date.now(); }, true);
  const first = typeof target === 'string' ? toUrl(target) : null;
  select(addTab(first || ''));
  refreshWos().then(() => update());
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1180, vw - 16), height = Math.min(800, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    liveWindows.delete(entry);
    appearanceSub?.unsubscribe();
    win.removeEventListener('message', onMessage);
  });
  // For tests and the console.
  win.__webBrowser = {
    get tabs() { return tabs.map((t) => ({ id: t.id, route: t.route, url: t.entries[t.index]?.url || '', title: t.title, index: t.index, entries: t.entries.map((x) => x.url), mode: t.mode, message: t.msg ? t.msg.textContent : '' })); },
    get active() { return active ? active.id : null; },
    frame: (id) => (tabs.find((t) => t.id === (id ?? active?.id)) || {}).frame || null,
    open: (url) => navigate(active, toUrl(url)),
    route: (r) => setRoute(active, r),
    sites: () => Object.fromEntries(sites),
    wos: () => wos,
  };
}

// A link from elsewhere opens as a tab in the last used window.
function reuseWindow(target) {
  const url = typeof target === 'string' ? toUrl(target) : null;
  if (!url) return null;
  const open = [...liveWindows].filter((w) => w.attached()).sort((a, b) => b.used - a.used)[0];
  if (!open) return null;
  open.openTab(url);
  return open.pid;
}

platform.host.registerCommand('ui.web-browser', run, {
  title: 'Web Browser',
  icon: 'travel_explore',
  description: 'Any web site in a window, with tabs: fetched by wos-proxy on this computer, by one of your machines (Remote Machines), or framed directly.',
  category: 'Network',
  fileExtensions: FILE_EXTENSIONS,
  reuseWindow,
});
