// Claude: chat with Claude inside the OS. A React app (through execString) in the glass look.
//
//   - The API is called straight from the browser with the user's own key (from the Claude
//     Console) through the vendored, integrity-checked Anthropic SDK. The key is kept encrypted
//     with a passphrase in ~/.local/share/claude/key.json (or only in memory, if the user
//     prefers), and is sent only to api.anthropic.com.
//   - Claude gets tools for the OS (agent.js): reading files and folders, searching, seeing the
//     desktop, and, after the user approves each one, writing files and opening windows.
//     System folders are never written. Anthropic's web search and web fetch run on
//     Anthropic's servers.
//   - With Screen on in a chat (screen.js), Claude can also see this tab (when the user shares it),
//     list what can be clicked, click after the user approves each click, and show overlays that
//     guide the user. Only the OS's own tab, never inside the Claude window or sandboxed frames.
//   - Replies stream in and render as Markdown through the Markdown app's parser, as React
//     elements: nothing Claude writes is run, and external images aren't loaded.
//   - Chats are saved in ~/.local/share/claude/chats/.
// The loop: send → stream → if Claude called tools, run them (asking first where needed) →
// send the results → … until Claude answers without a tool call.

const platform = window.platform;
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React;
const fs = platform.host.getFS();
const policy = platform.host.pathPolicy;
const topWin = platform.window;
const APP_DIR = platform._appDir || '/opt/apps/claude';

const agent = platform.host.execString(fs.readFileSync(`${APP_DIR}/agent.js`, 'utf8'), `/(sw)${APP_DIR}/agent.js`, platform);
const { HOME, MODELS, EFFORTS, TOOLS } = agent;
// The screen tools (seeing this tab, clicking, overlays), shared by every Claude window.
const screen = platform.host.execString(fs.readFileSync(`${APP_DIR}/screen.js`, 'utf8'), `/(sw)${APP_DIR}/screen.js`, platform).createScreen({ win: topWin });

const DATA_DIR = `${HOME}/.local/share/claude`;
const KEY_PATH = `${DATA_DIR}/key.json`;
const CHATS_DIR = `${DATA_DIR}/chats`;
const INDEX_PATH = `${CHATS_DIR}/index.json`;
const SETTINGS_PATH = `${DATA_DIR}/settings.json`;
const BRIDGE_PATH = `${DATA_DIR}/bridge.json`;
// wos-proxy's pairing, shared by the apps that use it (YouTube Player, Claude, ESP Workbench, Remote
// Machines; each has a copy of these lines): the line http://127.0.0.1:7820#wos_… pasted into one is
// saved here, and the others use it from there. Only this computer, only a wos_ code.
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
const CONSOLE_KEYS_URL = 'https://console.anthropic.com/settings/keys';
// The scripts people download, from the deployed static copies (D1), never the vfs copy: wos-proxy is
// the helper for every app (Node 20+; its `claude` commands are this bridge's), claude-bridge.mjs this
// app's bridge alone (Node 18+). Both serve the same bridge on the same port.
const HELPER_SCRIPT_URL = '/public/downloads/wos-proxy/wos-proxy.mjs';
const BRIDGE_SCRIPT_URL = '/public/mount/opt/apps/claude/claude-bridge.mjs';
// The user runs the bridge in a terminal of their own (it stays there until Ctrl+C; the scripts
// never start anything in the background), and their agent talks to it with `claude next`.
const AGENT_PROMPT = 'Run `node wos-proxy.mjs claude next` and follow what it prints.';
const SINGLE_PROMPT = 'Run `node claude-bridge.mjs next` and follow what it prints.';
// The same without saving the script first (macOS, Linux): the site's run.sh fetches it to
// ~/.cache/wos-tools and runs it, and what it prints names that copy.
const serverOneLiner = (origin) => `curl -fsSL ${origin}/public/run.sh | bash -s -- ${origin} wos-proxy`;
const agentOneLiner = (origin) => `Run \`curl -fsSL ${origin}/public/run.sh | bash -s -- ${origin} wos-proxy claude next\` and follow what it prints.`;

// The Anthropic TypeScript SDK 1.23.0, vendored: docs/public/vendor/anthropic-sdk/1.23.0/ is
// built from the npm package by scripts/vendor-anthropic-sdk.mjs (MIT, LICENSE alongside). It's
// fetched with Subresource Integrity, so only those exact bytes ever run.
const SDK_URL = '/public/vendor/anthropic-sdk/1.23.0/anthropic-sdk.min.js';
const SDK_SRI = 'sha384-X59Z0bHIvJ4MEv4vf4T3pyyn0DdFocGmJvLd3NpmDbbdchqr3XypMfeSLef90p4o';
// The Markdown app's parser, from the deployed static copy (trusted, D1), whether or not the
// Markdown app is installed.
const MARKDOWN_URL = '/public/mount/opt/apps/markdown-reader/markdown.js';

// ── Small helpers ────────────────────────────────────────────────────────────
const cls = (...xs) => xs.filter(Boolean).join(' ');
const errMsg = (e) => (e && e.message) || String(e);
const clone = (v) => JSON.parse(JSON.stringify(v));
const statOf = (p) => { try { return fs.statSync(p); } catch (_) { return null; } };
const mkdirp = (dir) => {
  let cur = '';
  for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
};
const readJSON = (path, fallback) => { try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch (_) { return fallback; } };
const writeJSON = (path, value) => { mkdirp(agent.parentOf(path)); fs.writeFileSync(path, JSON.stringify(value)); };
const announce = (path) => { try { topWin.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path } })); } catch (_) { /* no listeners */ } };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
const fmtCost = (d) => (d < 0.01 ? '< $0.01' : `$${d.toFixed(d < 10 ? 2 : 0)}`);
function fmtWhen(t) {
  const d = new Date(t), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = Math.floor((now - d) / 86400000);
  if (days < 7) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
const openExternal = (url) => {
  try { if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) topWin.open(url, '_blank', 'noopener,noreferrer'); } catch (_) { /* blocked */ }
};
// A vfs path the user clicked: shown in its viewer, never run (decisions.md D10).
const openPath = (path) => {
  try { platform.host.openWindow(platform.host.getViewerCommand(path), path); } catch (e) { console.warn('[claude] open', path, e); }
};
async function copyText(win, text) {
  try { await win.navigator.clipboard.writeText(text); return true; } catch (_) { /* fall back */ }
  try {
    const ta = win.document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
    win.document.body.appendChild(ta); ta.select();
    const ok = win.document.execCommand('copy'); ta.remove(); return ok;
  } catch (_) { return false; }
}

// ── Loading the SDK and the Markdown parser (once, on the first window) ──────
let sdkLoad = null;
const loadSdk = () => {
  if (!sdkLoad) {
    sdkLoad = fetch(SDK_URL, { integrity: SDK_SRI })
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.text(); })
      .then((code) => {
        const mod = { exports: {} };
        new Function('module', 'exports', 'define', code)(mod, mod.exports, undefined);
        if (typeof mod.exports.default !== 'function') throw new Error('unexpected SDK bundle');
        return mod.exports;
      })
      .catch((e) => { sdkLoad = null; throw e; });
  }
  return sdkLoad;
};
let markdown = null;
let markdownLoad = null;
const loadMarkdown = () => {
  if (!markdownLoad) {
    markdownLoad = fetch(MARKDOWN_URL)
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.text(); })
      .then((code) => { markdown = platform.host.execString(code, `/(sw)${MARKDOWN_URL}`, platform); return markdown; })
      .catch((e) => { markdownLoad = null; console.warn('[claude] Markdown parser unavailable; showing plain text', e); return null; });
  }
  return markdownLoad;
};

// ── The connection (shared by every Claude window until the page reloads) ────
// mode 'api': the Claude API with the user's key (kept until Lock). mode 'bridge': an agent on
// this computer answers through claude-bridge.mjs (see agent.js, "The bridge").
const session = { mode: 'api', apiKey: null, client: null, bridge: null };
const keyFile = () => { try { return agent.checkKeyFile(JSON.parse(fs.readFileSync(KEY_PATH, 'utf8'))); } catch (_) { return null; } };
const hasSavedKey = () => fs.existsSync(KEY_PATH);
async function connect(apiKey) {
  const sdk = await loadSdk();
  session.apiKey = apiKey;
  session.client = new sdk.default({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
  session.mode = 'api';
  return session.client;
}
const lock = () => { session.apiKey = null; session.client = null; };
// bridge.json, else (only when there's none) wos-proxy's shared pairing, whose bridge is under /claude.
// A saved wos-proxy pairing follows the shared one: every app writes it when a line is pasted, so after
// --new-code the line pasted into any app reaches this one too.
const readBridge = () => {
  const w = readWosPairing(fs);
  const shared = w ? { url: `${w.url}/claude`, token: w.token, wos: true } : null;
  if (!fs.existsSync(BRIDGE_PATH)) return shared;
  try {
    const b = agent.checkBridge(JSON.parse(fs.readFileSync(BRIDGE_PATH, 'utf8'))) || null;
    return b && shared && /^wos_/.test(b.token) ? shared : b;
  } catch (_) { return null; }
};
const connected = () => (session.mode === 'bridge' ? !!session.bridge : !!session.client);
// The screen a window opens on, from the saved connection.
function startPhase() {
  if (readSettings().connection === 'bridge') {
    session.mode = 'bridge';
    session.bridge = session.bridge || readBridge();
    return session.bridge ? 'ready' : 'setup';
  }
  session.mode = 'api';
  return session.client ? 'ready' : hasSavedKey() ? 'locked' : 'setup';
}
const disconnectedPhase = () => (session.mode === 'api' && hasSavedKey() ? 'locked' : 'setup');

// A call to the bridge. Its errors carry `bridge: true` (and `fix: 'pair'` for a wrong code).
const bridgeError = (message, fix) => Object.assign(new Error(message), { bridge: true, fix });
async function bridgeFetch(b, path, init = {}) {
  let res;
  try {
    res = await fetch(b.url + path, { ...init, headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/json' } });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw bridgeError(`Nothing answers at ${b.url}. Is wos-proxy running? Start it in a terminal: node wos-proxy.mjs`);
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  if (res.status === 401) throw bridgeError('The pairing code doesn\'t match the bridge. Pair again.', 'pair');
  if (!res.ok) throw bridgeError((data && data.error) || `The bridge answered ${res.status}.`);
  return data;
}
// which: 'wos-proxy' (the helper for every app) or 'claude-bridge' (this app's bridge alone).
async function downloadBridgeScript(win, which = 'wos-proxy') {
  const single = which === 'claude-bridge';
  const res = await fetch(single ? BRIDGE_SCRIPT_URL : HELPER_SCRIPT_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const url = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
  const a = win.document.createElement('a');
  a.href = url;
  a.download = single ? 'claude-bridge.mjs' : 'wos-proxy.mjs';
  win.document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// ── Settings and chats on disk ───────────────────────────────────────────────
const DEFAULT_SETTINGS = { connection: 'api', model: agent.DEFAULT_MODEL, effort: agent.DEFAULT_EFFORT, web: true, sidebar: true };
const readSettings = () => {
  const s = { ...DEFAULT_SETTINGS, ...readJSON(SETTINGS_PATH, {}) };
  if (s.connection !== 'bridge') s.connection = 'api';
  if (!MODELS.some((m) => m.id === s.model)) s.model = agent.DEFAULT_MODEL;
  if (!EFFORTS.some((e) => e.id === s.effort)) s.effort = agent.DEFAULT_EFFORT;
  return s;
};
const saveSettings = (s) => { try { writeJSON(SETTINGS_PATH, s); } catch (e) { console.warn('[claude] settings', e); } };

const chatPath = (id) => `${CHATS_DIR}/${id}.json`;
const validId = (id) => typeof id === 'string' && /^[a-z0-9-]{3,40}$/.test(id);
function readIndex() {
  const idx = readJSON(INDEX_PATH, null);
  if (Array.isArray(idx)) return idx.filter((c) => c && validId(c.id) && fs.existsSync(chatPath(c.id)));
  // Rebuilt from the chat files when the index is missing or damaged.
  let names = [];
  try { names = fs.readdirSync(CHATS_DIR).filter((n) => n.endsWith('.json') && n !== 'index.json'); } catch (_) { /* no chats yet */ }
  const list = names.map((n) => readJSON(`${CHATS_DIR}/${n}`, null)).filter((c) => c && validId(c.id)).map(summaryOf);
  return list.sort((a, b) => b.updated - a.updated);
}
const summaryOf = (c) => ({ id: c.id, title: c.title, updated: c.updated, model: c.model });
function loadChat(id) {
  const c = validId(id) ? readJSON(chatPath(id), null) : null;
  if (!c || !Array.isArray(c.messages)) return null;
  return { view: {}, tools: {}, notices: [], allow: {}, usage: null, container: null, ...c };
}
function saveChat(chat) {
  chat.updated = Date.now();
  writeJSON(chatPath(chat.id), chat);
  const idx = readIndex().filter((c) => c.id !== chat.id);
  idx.unshift(summaryOf(chat));
  writeJSON(INDEX_PATH, idx);
}
function deleteChat(id) {
  try { fs.unlinkSync(chatPath(id)); } catch (_) { /* gone */ }
  writeJSON(INDEX_PATH, readIndex().filter((c) => c.id !== id));
}
const newChat = (settings) => ({
  version: 1, id: newId(), title: 'New chat', created: Date.now(), updated: Date.now(),
  model: settings.model, effort: settings.effort, web: settings.web, date: today(),
  messages: [], view: {}, tools: {}, notices: [], allow: {}, usage: null, container: null, screen: false,
});

// ── Attachments ──────────────────────────────────────────────────────────────
// A file the user attaches goes into their message as text (or an image); a folder as its listing.
const ATTACH_TEXT_LIMIT = 200 * 1024;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
function attachmentFor(path) {
  const st = statOf(path);
  if (!st) return null;
  const name = agent.baseName(path) || path;
  if (st.isDirectory()) return { path, name, kind: 'folder', size: 0 };
  return { path, name, kind: IMAGE_TYPES[agent.extOf(path)] ? 'image' : 'file', size: st.size };
}
function attachmentBlocks(a) {
  const st = statOf(a.path);
  if (!st) return [{ type: 'text', text: `<file path="${a.path}">\n(the file no longer exists)\n</file>` }];
  if (a.kind === 'folder') {
    let names = [];
    try { names = fs.readdirSync(a.path).filter((n) => !n.startsWith('.')).sort(); } catch (_) { /* unreadable */ }
    const rows = names.slice(0, 300).map((n) => { const s = statOf(`${a.path === '/' ? '' : a.path}/${n}`); return s && s.isDirectory() ? `${n}/` : n; });
    return [{ type: 'text', text: `<folder path="${a.path}">\n${rows.join('\n') || '(empty)'}${names.length > 300 ? `\n… and ${names.length - 300} more` : ''}\n</folder>` }];
  }
  const data = Buffer.from(fs.readFileSync(a.path));
  const type = IMAGE_TYPES[agent.extOf(a.path)];
  if (type) {
    if (data.length > 3.75 * 1024 * 1024) return [{ type: 'text', text: `<file path="${a.path}">\n(an image of ${agent.formatSize(data.length)}, too large to attach)\n</file>` }];
    return [{ type: 'text', text: `<file path="${a.path}"> (image)` }, { type: 'image', source: { type: 'base64', media_type: type, data: data.toString('base64') } }];
  }
  const n = Math.min(data.length, 8192);
  for (let i = 0; i < n; i++) if (data[i] === 0) return [{ type: 'text', text: `<file path="${a.path}">\n(a binary file of ${agent.formatSize(data.length)})\n</file>` }];
  let text = data.toString('utf8');
  const cut = text.length > ATTACH_TEXT_LIMIT;
  if (cut) text = text.slice(0, ATTACH_TEXT_LIMIT);
  return [{ type: 'text', text: `<file path="${a.path}">\n${text}${cut ? '\n[… cut; use read_file for the rest]' : ''}\n</file>` }];
}

// ── The OS side of the tools (agent.planTool's env) ──────────────────────────
const toolEnv = {
  fs, policy, Buffer, announce,
  listWindows: () => { try { return platform.host.callCommand('process.list') || []; } catch (_) { return []; } },
  listApps: () => { try { return platform.host.callCommand('pkg.installed-apps') || []; } catch (_) { return []; } },
  appearance: () => (platform.host.getAppearance ? platform.host.getAppearance() : 'dark'),
  viewerFor: (path) => platform.host.getViewerCommand(path),
  openWindow: (command, ...args) => platform.host.openWindow(command, ...args),
  commandExists: (command) => {
    if (['explorer', 'ui.notepad', 'ui.iframe'].includes(command)) return !!platform.host.getCommand(command);
    let apps = [];
    try { apps = platform.host.callCommand('pkg.installed-apps') || []; } catch (_) { /* none */ }
    return apps.some((a) => a.commandName === command) && !!platform.host.getCommand(command);
  },
};

// ── API errors, for people ───────────────────────────────────────────────────
function describeError(sdk, e) {
  if (sdk && e instanceof sdk.AuthenticationError) return { text: 'The API key was rejected. It may have been revoked: replace it in Settings.', fix: 'key' };
  if (sdk && e instanceof sdk.PermissionDeniedError) return { text: `This API key isn't allowed to do that: ${apiText(e)}` };
  if (sdk && e instanceof sdk.NotFoundError) return { text: `Not found: ${apiText(e)}` };
  if (sdk && e instanceof sdk.RateLimitError) return { text: 'Too many requests for now (rate limit). Wait a moment, then retry.' };
  if (sdk && e instanceof sdk.APIConnectionError) return { text: 'Couldn\'t reach api.anthropic.com. Check the connection, then retry.' };
  if (sdk && e instanceof sdk.BadRequestError) return { text: apiText(e) };
  if (sdk && e instanceof sdk.APIError && e.status === 529) return { text: 'Anthropic\'s servers are busy right now. Retry in a moment.' };
  if (sdk && e instanceof sdk.APIError && e.status >= 500) return { text: `The API had a problem (${e.status}). Retry in a moment.` };
  return { text: errMsg(e) };
}
const apiText = (e) => (e && e.error && e.error.error && e.error.error.message) || errMsg(e);

// ── Markdown, as React elements ──────────────────────────────────────────────
const Icon = ({ name, className }) => <span className={cls('ms', className)} aria-hidden="true">{name}</span>;
const ALERTS = { note: ['info', 'Note'], tip: ['lightbulb', 'Tip'], important: ['priority_high', 'Important'], warning: ['warning', 'Warning'], caution: ['error', 'Caution'] };
const SAFE_HTML = new Set(['b', 'i', 'em', 'strong', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup', 'kbd', 'code', 'br', 'p', 'div', 'span', 'details', 'summary', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'blockquote', 'pre', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
// `~/x` or `/x` in inline code that names an existing file: a link that opens it.
function pathIn(text) {
  const s = String(text || '').trim();
  if (s.length > 300 || !/^(~|\/)[^\s`<>]*$/.test(s)) return null;
  try { const p = agent.resolvePath(policy, s); return statOf(p) ? p : null; } catch (_) { return null; }
}
const CodeBlock = ({ lang, text, win }) => {
  const [copied, setCopied] = useState(false);
  const runs = useMemo(() => (markdown ? markdown.highlight(text, lang) : [{ v: text }]), [text, lang]);
  return (
    <div className="cl-code">
      <div className="cl-code-head">
        <span>{lang || 'text'}</span>
        <button type="button" data-action="copy-code" onClick={async () => { setCopied(await copyText(win, text)); setTimeout(() => setCopied(false), 1500); }}>
          <Icon name={copied ? 'check' : 'content_copy'} />{copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre><code>{runs.map((r, i) => (r.c ? <span key={i} className={`hl-${r.c}`}>{r.v}</span> : r.v))}</code></pre>
    </div>
  );
};
function MdLink({ href, title, children }) {
  const h = String(href || '').trim();
  if (/^(https?:|mailto:)/i.test(h)) return <a href={h} target="_blank" rel="noopener noreferrer" title={title || h}>{children}</a>;
  const path = pathIn(h);
  if (path) return <a href="#" title={path} data-path={path} onClick={(e) => { e.preventDefault(); openPath(path); }}>{children}</a>;
  return <span className="cl-deadlink" title={h}>{children}</span>;
}
function renderMd(nodes, win) {
  const all = (list) => (list || []).map((n, i) => one(n, i));
  const one = (node, key) => {
    switch (node.type) {
      case 'text': return node.value;
      case 'em': return <em key={key}>{all(node.children)}</em>;
      case 'strong': return <strong key={key}>{all(node.children)}</strong>;
      case 'del': return <del key={key}>{all(node.children)}</del>;
      case 'code': {
        if (node.text !== undefined) return <CodeBlock key={key} lang={node.lang} text={node.text} win={win} />;
        const path = pathIn(node.value);
        if (path) return <a key={key} href="#" className="cl-path" title={`Open ${path}`} data-path={path} onClick={(e) => { e.preventDefault(); openPath(path); }}><code>{node.value}</code></a>;
        return <code key={key}>{node.value}</code>;
      }
      case 'br': return <br key={key} />;
      case 'link': return <MdLink key={key} href={node.href} title={node.title}>{all(node.children)}</MdLink>;
      // External images aren't loaded: a URL could carry data out of the chat.
      case 'image': return /^https?:/i.test(node.src || '')
        ? <a key={key} className="cl-img-link" href={node.src} target="_blank" rel="noopener noreferrer" title={node.src}><Icon name="image" />{node.alt || 'image'}</a>
        : <MdLink key={key} href={node.src}><Icon name="image" />{node.alt || node.src}</MdLink>;
      case 'span': return <span key={key}>{all(node.children)}</span>;
      case 'footref': return <sup key={key}>{node.n}</sup>;
      case 'html': {
        if (node.tag === 'a') return <MdLink key={key} href={node.attrs && node.attrs.href}>{all(node.children)}</MdLink>;
        if (!SAFE_HTML.has(node.tag)) return <span key={key}>{all(node.children)}</span>;
        return React.createElement(node.tag, { key }, node.tag === 'br' || node.tag === 'hr' ? undefined : all(node.children));
      }
      case 'heading': return React.createElement(`h${Math.min(6, node.level)}`, { key }, all(node.children));
      case 'paragraph': return <p key={key}>{all(node.children)}</p>;
      case 'hr': return <hr key={key} />;
      case 'blockquote': {
        const alert = node.alert && ALERTS[node.alert];
        if (!alert) return <blockquote key={key}>{all(node.children)}</blockquote>;
        return <div key={key} className={`cl-alert cl-alert-${node.alert}`}><div className="cl-alert-title"><Icon name={alert[0]} />{alert[1]}</div>{all(node.children)}</div>;
      }
      case 'list': {
        const items = node.items.map((it, i) => (
          <li key={i}>
            {it.task !== null && <input type="checkbox" checked={it.task} disabled readOnly />}
            {it.children.map((n, k) => (!node.loose && n.type === 'paragraph' ? <React.Fragment key={k}>{all(n.children)}</React.Fragment> : one(n, k)))}
          </li>
        ));
        return node.ordered ? <ol key={key} start={node.start !== 1 ? node.start : undefined}>{items}</ol> : <ul key={key}>{items}</ul>;
      }
      case 'table': {
        const style = (c) => (node.align[c] ? { textAlign: node.align[c] } : undefined);
        return (
          <div key={key} className="cl-table"><table>
            <thead><tr>{node.head.map((cell, c) => <th key={c} style={style(c)}>{all(cell)}</th>)}</tr></thead>
            <tbody>{node.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} style={style(c)}>{all(cell)}</td>)}</tr>)}</tbody>
          </table></div>
        );
      }
      case 'footnotes': return <ol key={key} className="cl-footnotes">{node.items.map((it) => <li key={it.id}>{all(it.children)}</li>)}</ol>;
      default: return null;
    }
  };
  return all(nodes);
}
// A Markdown text. The leading newline keeps a reply that starts with `---` from being read as front matter.
const Markdown = React.memo(({ text, win }) => {
  const blocks = useMemo(() => {
    if (!markdown) return null;
    try { return markdown.parseDocument(`\n${text}`).blocks; } catch (_) { return null; }
  }, [text]);
  if (!blocks) return <div className="cl-md cl-plain">{text}</div>;
  return <div className="cl-md">{renderMd(blocks, win)}</div>;
});

// ── Pieces of a reply ────────────────────────────────────────────────────────
const Thinking = ({ text, live }) => {
  const [open, setOpen] = useState(false);
  if (!text && !live) return null;
  return (
    <div className={cls('cl-thinking', open && 'open')}>
      <button type="button" className="cl-thinking-head" data-action="toggle-thinking" onClick={() => setOpen(!open)} disabled={!text}>
        <Icon name="neurology" /><span className={cls(live && 'cl-shimmer')}>{live ? 'Thinking…' : 'Thought process'}</span>
        {text && <Icon name="expand_more" className="cl-chev" />}
      </button>
      {open && text && <div className="cl-thinking-body">{text}</div>}
    </div>
  );
};

const STATUS = {
  running: ['progress_activity', 'Running', 'spin'],
  waiting: ['front_hand', 'Waiting for you', ''],
  done: ['check_circle', 'Done', 'ok'],
  denied: ['block', 'Declined', 'muted'],
  error: ['error', 'Failed', 'err'],
  skipped: ['remove_circle', 'Not run', 'muted'],
  streaming: ['more_horiz', 'Writing…', 'spin-slow'],
};

// A tool call's input. While it streams, the SDK parses the partial JSON on access, which can throw.
const inputOf = (block) => { try { const v = block.input; return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; } };
const resultText = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '');
const resultImage = (content) => (Array.isArray(content) ? content.find((b) => b.type === 'image' && b.source && b.source.type === 'base64') : null);

const Diff = ({ lines }) => {
  if (!lines) return <div className="cl-diff-note">The change is too large to show line by line.</div>;
  const shown = lines.slice(0, 400);
  return (
    <div className="cl-diff" role="table" aria-label="Changes">
      {shown.map(([op, text], i) => (
        <div key={i} className={cls('cl-diff-line', op === '+' && 'add', op === '-' && 'del', op === '…' && 'gap')}>
          <span className="cl-diff-op">{op === '…' ? '' : op}</span><span className="cl-diff-text">{op === '…' ? text : text || ' '}</span>
        </div>
      ))}
      {lines.length > shown.length && <div className="cl-diff-line gap"><span className="cl-diff-op" /><span className="cl-diff-text">{lines.length - shown.length} more lines</span></div>}
    </div>
  );
};

const Approval = ({ item, onDecide }) => {
  const { plan } = item;
  const allowRef = useRef(null);
  useEffect(() => { try { allowRef.current?.focus({ preventScroll: true }); } catch (_) { /* gone */ } }, []);
  return (
    <div className={cls('cl-approval', plan.kind)} data-approval={item.id}>
      <div className="cl-approval-head">
        <Icon name={plan.kind === 'change' ? 'edit_document' : plan.kind === 'act' ? 'left_click' : 'open_in_new'} />
        <div className="cl-approval-title"><b>{plan.title}</b>{plan.detail && <small>{plan.detail}</small>}</div>
      </div>
      {plan.diff !== undefined && <Diff lines={plan.diff} />}
      <div className="cl-approval-actions">
        <button type="button" className="cl-btn primary" ref={allowRef} data-action="allow" onClick={() => onDecide(item.id, 'allow')}>Allow</button>
        <button type="button" className="cl-btn" data-action="allow-chat" onClick={() => onDecide(item.id, 'always')} title={`Don't ask again for ${item.name} in this chat`}>Allow for this chat</button>
        <button type="button" className="cl-btn" data-action="deny" onClick={() => onDecide(item.id, 'deny')}>Decline</button>
      </div>
    </div>
  );
};

const ToolCard = ({ block, result, status, approval, onDecide }) => {
  const [open, setOpen] = useState(false);
  const spec = TOOLS[block.name];
  const input = inputOf(block);
  const st = STATUS[status] || STATUS.running;
  const text = result ? resultText(result.content) : '';
  const image = result ? resultImage(result.content) : null;
  const writing = status === 'streaming' && block.name === 'write_file' && typeof input.content === 'string';
  return (
    <div className={cls('cl-tool', `st-${status}`)} data-tool={block.name} data-status={status} data-tool-id={block.id}>
      <button type="button" className="cl-tool-head" data-action="toggle-tool" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={spec ? spec.icon : 'build'} className="cl-tool-icon" />
        <span className="cl-tool-title">{agent.describeCall(block.name, input)}{writing ? ` · ${input.content.split('\n').length} lines` : ''}</span>
        <span className={cls('cl-tool-status', st[2])} title={st[1]}><Icon name={st[0]} /><span>{st[1]}</span></span>
        <Icon name="expand_more" className={cls('cl-chev', open && 'open')} />
      </button>
      {approval && <Approval item={approval} onDecide={onDecide} />}
      {open && (
        <div className="cl-tool-body">
          <div className="cl-tool-label">Input</div>
          <pre className="cl-pre">{JSON.stringify(input, null, 2).slice(0, 20000)}</pre>
          {result && <>
            <div className="cl-tool-label">{result.is_error ? 'Error' : 'Result'}</div>
            {image && <img className="cl-tool-img" alt="" src={`data:${image.source.media_type};base64,${image.source.data}`} />}
            {text && <pre className={cls('cl-pre', result.is_error && 'err')}>{text.length > 20000 ? `${text.slice(0, 20000)}\n…` : text}</pre>}
          </>}
        </div>
      )}
    </div>
  );
};

// Anthropic's server tools (web search, web fetch, and the code that filters their results).
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return url; } };
const WebCard = ({ block, result, live }) => {
  const [open, setOpen] = useState(false);
  const input = inputOf(block);
  const name = block.name;
  const isSearch = name === 'web_search', isFetch = name === 'web_fetch';
  const c = result && result.content;
  const error = c && !Array.isArray(c) && c.error_code ? c.error_code : (c && c.type && /error/.test(c.type) ? c.error_code || 'error' : null);
  const links = isSearch && Array.isArray(c) ? c.filter((r) => r && r.url) : isFetch && c && c.url ? [{ url: c.url, title: (c.content && c.content.title) || c.url }] : [];
  const title = isSearch ? agent.describeCall('web_search', input) : isFetch ? agent.describeCall('web_fetch', input) : 'Working through the results';
  const icon = isSearch ? 'travel_explore' : isFetch ? 'language' : 'data_object';
  return (
    <div className={cls('cl-tool', 'cl-web', !result && live && 'st-running')} data-server-tool={name}>
      <button type="button" className="cl-tool-head" onClick={() => setOpen(!open)} disabled={!links.length} aria-expanded={open}>
        <Icon name={icon} className="cl-tool-icon" />
        <span className="cl-tool-title">{title}</span>
        <span className={cls('cl-tool-status', error ? 'err' : result ? 'ok' : 'spin')}>
          <Icon name={error ? 'error' : result ? 'check_circle' : 'progress_activity'} />
          <span>{error ? error.replace(/_/g, ' ') : result ? (isSearch ? `${links.length} results` : 'Done') : 'Running'}</span>
        </span>
        {links.length > 0 && <Icon name="expand_more" className={cls('cl-chev', open && 'open')} />}
      </button>
      {open && links.length > 0 && (
        <ul className="cl-web-links">
          {links.slice(0, 20).map((l, i) => (
            <li key={i}><a href={l.url} target="_blank" rel="noopener noreferrer" title={l.url}><span className="cl-web-title">{l.title || l.url}</span><span className="cl-web-host">{hostOf(l.url)}</span></a></li>
          ))}
        </ul>
      )}
    </div>
  );
};

const Citations = ({ citations, numberOf }) => {
  const seen = [];
  for (const c of citations || []) if (c && c.url && !seen.some((s) => s.url === c.url)) seen.push(c);
  if (!seen.length) return null;
  return (
    <span className="cl-cites">
      {seen.map((c) => <a key={c.url} href={c.url} target="_blank" rel="noopener noreferrer" title={`${c.title || ''}\n${c.url}`.trim()}>{numberOf(c.url)}</a>)}
    </span>
  );
};

// One assistant message (or the one streaming in).
const AssistantContent = ({ content, live, results, statusOf, approvals, onDecide, win }) => {
  const blocks = Array.isArray(content) ? content : [];
  const lastFallback = blocks.map((b) => b && b.type).lastIndexOf('fallback');
  const serverResults = {};
  for (const b of blocks) if (b && /_tool_result$/.test(b.type) && b.type !== 'tool_result' && b.tool_use_id) serverResults[b.tool_use_id] = b;
  const citeNumbers = useRef(new Map()).current;
  const numberOf = (url) => { if (!citeNumbers.has(url)) citeNumbers.set(url, citeNumbers.size + 1); return citeNumbers.get(url); };
  const lastIndex = blocks.length - 1;
  return blocks.map((b, i) => {
    if (!b) return null;
    const superseded = i < lastFallback;
    const wrap = (el) => (superseded ? <div key={i} className="cl-superseded">{el}</div> : <React.Fragment key={i}>{el}</React.Fragment>);
    switch (b.type) {
      case 'thinking': return wrap(<Thinking text={b.thinking} live={live && i === lastIndex} />);
      case 'text': return wrap(<div className="cl-text"><Markdown text={b.text} win={win} />{b.citations && b.citations.length > 0 && <Citations citations={b.citations} numberOf={numberOf} />}</div>);
      case 'tool_use': {
        if (superseded) return wrap(<div className="cl-note-inline">An unfinished tool call was dropped.</div>);
        const status = live ? 'streaming' : statusOf(b.id);
        return wrap(<ToolCard block={b} result={results[b.id]} status={status} approval={approvals[b.id]} onDecide={onDecide} />);
      }
      case 'server_tool_use': return wrap(<WebCard block={b} result={serverResults[b.id]} live={live} />);
      case 'fallback': return (
        <div key={i} className="cl-notice info" data-notice="fallback"><Icon name="swap_horiz" />{agent.modelName(b.from && b.from.model)} declined this request, so {agent.modelName(b.to && b.to.model)} answered instead.</div>
      );
      default: return null;
    }
  });
};

const UserMessage = ({ message, view, win }) => {
  const text = view ? view.text : typeof message.content === 'string' ? message.content : resultText(message.content);
  const atts = (view && view.attachments) || [];
  return (
    <div className="cl-user" data-role="user">
      {atts.length > 0 && (
        <div className="cl-atts">
          {atts.map((a) => (
            <button type="button" key={a.path} className="cl-att" title={a.path} onClick={() => openPath(a.path)}>
              <Icon name={a.kind === 'folder' ? 'folder' : a.kind === 'image' ? 'image' : 'description'} /><span>{a.name}</span>
            </button>
          ))}
        </div>
      )}
      {text && <div className="cl-user-bubble">{text}</div>}
    </div>
  );
};

const NOTICE_ICONS = { error: 'error', refusal: 'gpp_maybe', stopped: 'stop_circle', info: 'info', limit: 'hourglass_bottom' };
const Notice = ({ notice, onRetry, onFixKey, canRetry }) => (
  <div className={cls('cl-notice', notice.kind)} data-notice={notice.kind}>
    <Icon name={NOTICE_ICONS[notice.kind] || 'info'} />
    <span className="cl-notice-text">{notice.text}</span>
    {notice.fix === 'key' && <button type="button" className="cl-link-btn" data-action="fix-key" onClick={() => onFixKey('key')}>Replace key</button>}
    {notice.fix === 'pair' && <button type="button" className="cl-link-btn" data-action="pair-bridge" onClick={() => onFixKey('pair')}>Pair again</button>}
    {canRetry && <button type="button" className="cl-link-btn" data-action="retry" onClick={onRetry}>Retry</button>}
  </div>
);

// ── Connection screens ───────────────────────────────────────────────────────
const ModeSwitch = ({ mode, onChange }) => (
  <div className="cl-segments" role="tablist" aria-label="How to connect">
    <button type="button" role="tab" aria-selected={mode === 'api'} className={cls(mode === 'api' && 'on')} data-mode="api" onClick={() => onChange('api')}><Icon name="key" />API key</button>
    <button type="button" role="tab" aria-selected={mode === 'bridge'} className={cls(mode === 'bridge' && 'on')} data-mode="bridge" onClick={() => onChange('bridge')}><Icon name="cable" />Bridge</button>
  </div>
);

function BridgeSetup({ switcher, replacing, onDone, onCancel, win }) {
  const [line, setLine] = useState(() => { const b = readBridge(); return b ? `${b.url.replace(/\/claude$/, '')}#${b.token}` : ''; });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const oneLiner = agentOneLiner(platform.window.location.origin);
  const serverLine = serverOneLiner(platform.window.location.origin);
  const copyButton = (text, key, action) => (
    <button type="button" className="cl-icon-btn small" aria-label="Copy" title="Copy" data-action={action}
      onClick={async () => { setCopied(await copyText(win, text) ? key : false); setTimeout(() => setCopied(false), 1500); }}><Icon name={copied === key ? 'check' : 'content_copy'} /></button>
  );
  const submit = async (e) => {
    e.preventDefault();
    setError('');
    let b;
    try { b = agent.parseBridgeLine(line); } catch (err) { setError(errMsg(err)); return; }
    try {
      setBusy('Connecting…');
      const st = await bridgeFetch(b, '/v1/status');
      if (!st || st.name !== 'wos-claude-bridge') throw new Error('Something answered there, but it isn\'t the bridge.');
      if (st.protocol !== agent.BRIDGE_PROTOCOL) throw new Error(`That bridge is a different version (protocol ${st.protocol}). Download the script again.`);
      writeJSON(BRIDGE_PATH, { url: b.url, token: b.token });
      if (b.wos) saveWosPairing(fs, { url: b.url.replace(/\/claude$/, ''), token: b.token });
      session.bridge = b;
      session.mode = 'bridge';
      onDone();
    } catch (err) { setError(errMsg(err)); } finally { setBusy(''); }
  };
  const download = async (which) => {
    setError('');
    try { await downloadBridgeScript(win, which); } catch (err) { setError(`The script couldn't be downloaded: ${errMsg(err)}`); }
  };
  return (
    <div className="cl-gate">
      <form className="cl-gate-card" onSubmit={submit} data-screen="bridge-setup">
        <div className="cl-gate-icon"><Icon name="cable" /></div>
        <h2>{replacing ? 'Pair with a bridge' : 'Connect Claude'}</h2>
        {switcher}
        <p>No API credit needed: an AI agent on this computer (Claude Code, or any LLM that can run commands) answers your messages, through a small script.</p>
        <ol className="cl-steps">
          <li>
            <span>Start wos-proxy in a terminal (macOS, Linux; it needs Node.js 20 or newer). It runs there until you press Ctrl+C:</span>
            <div className="cl-copy" data-command="server-one-liner">
              <code>{serverLine}</code>
              {copyButton(serverLine, 'srv', 'copy-server-one-liner')}
            </div>
            <span>Or download the script</span>
            <button type="button" className="cl-btn" data-action="download-bridge" onClick={() => download('wos-proxy')}><Icon name="download" />wos-proxy.mjs</button>
            <span>and run <code>node wos-proxy.mjs</code> in the folder you saved it to.</span>
            <span className="cl-note-inline cl-helper-note" data-role="single-script">wos-proxy is the helper for every app that needs one (YouTube Player, ESP Workbench, Remote Machines too). Only this app's bridge, on Node.js 18:{' '}
              <button type="button" className="cl-link" data-action="download-bridge-single" onClick={() => download('claude-bridge')}>claude-bridge.mjs</button>, run with <code>node claude-bridge.mjs serve</code>; then ask your agent: <code>{SINGLE_PROMPT}</code></span>
          </li>
          <li>
            <span>Paste the pairing line it prints:</span>
            <input type="text" name="bridge-line" autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:7820#wos_…" value={line} onChange={(e) => setLine(e.target.value)} />
          </li>
          <li>
            <span>Ask your agent:</span>
            <div className="cl-copy" data-command="one-liner">
              <code>{oneLiner}</code>
              {copyButton(oneLiner, 'one', 'copy-agent-one-liner')}
            </div>
            <span>or, if you downloaded the script, in its folder:</span>
            <div className="cl-copy">
              <code>{AGENT_PROMPT}</code>
              {copyButton(AGENT_PROMPT, 'node', 'copy-agent-prompt')}
            </div>
          </li>
        </ol>
        {error && <div className="cl-error" role="alert">{error}</div>}
        <div className="cl-gate-actions">
          {replacing && <button type="button" className="cl-btn" onClick={onCancel} disabled={!!busy}>Cancel</button>}
          <button type="submit" className="cl-btn primary" data-action="connect-bridge" disabled={!!busy || !line.trim()}>{busy || 'Connect'}</button>
        </div>
      </form>
    </div>
  );
}

function KeySetup({ switcher, replacing, onDone, onCancel }) {
  const [key, setKey] = useState('');
  const [remember, setRemember] = useState(true);
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setError('');
    const apiKey = key.trim();
    if (!agent.looksLikeKey(apiKey)) { setError('That doesn\'t look like an Anthropic API key (it starts with sk-ant-).'); return; }
    if (remember && pass.length < 8) { setError('Use a passphrase of at least 8 characters.'); return; }
    if (remember && pass !== pass2) { setError('The passphrases don\'t match.'); return; }
    let sdk = null;
    try {
      setBusy('Checking the key…');
      sdk = await loadSdk();
      const client = new sdk.default({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1 });
      await client.models.list(); // free; fails on a rejected key
      if (remember) {
        setBusy('Encrypting…');
        writeJSON(KEY_PATH, await agent.sealKey(apiKey, pass, Buffer));
      } else if (replacing) {
        try { fs.unlinkSync(KEY_PATH); } catch (_) { /* none saved */ }
      }
      await connect(apiKey);
      onDone();
    } catch (err) {
      setError(sdk ? describeError(sdk, err).text.replace(' It may have been revoked: replace it in Settings.', '') : `The SDK couldn't be loaded: ${errMsg(err)}`);
    } finally { setBusy(''); }
  };
  return (
    <div className="cl-gate">
      <form className="cl-gate-card" onSubmit={submit} data-screen="setup">
        <div className="cl-gate-icon"><Icon name="key" /></div>
        <h2>{replacing ? 'Replace your API key' : 'Connect Claude'}</h2>
        {switcher}
        <p>Claude needs an API key from the Claude Console. The app sends it only to api.anthropic.com, and what you use is billed to your Console account.</p>
        <a href={CONSOLE_KEYS_URL} target="_blank" rel="noopener noreferrer" className="cl-gate-link">Get a key in the Claude Console <Icon name="open_in_new" /></a>
        <label className="cl-field"><span>API key</span>
          <input type="password" name="api-key" autoComplete="off" spellCheck={false} placeholder="sk-ant-…" value={key} onChange={(e) => setKey(e.target.value)} autoFocus />
        </label>
        <label className="cl-check"><input type="checkbox" name="remember" checked={remember} onChange={(e) => setRemember(e.target.checked)} /><span className="cl-switch" />
          <span><b>Remember on this computer</b><small>Saved encrypted with a passphrase (AES-256-GCM). Off: kept only until the page reloads.</small></span>
        </label>
        {remember && <>
          <label className="cl-field"><span>Passphrase</span><input type="password" name="passphrase" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} /></label>
          <label className="cl-field"><span>Passphrase again</span><input type="password" name="passphrase2" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} /></label>
        </>}
        {error && <div className="cl-error" role="alert">{error}</div>}
        <div className="cl-gate-actions">
          {replacing && <button type="button" className="cl-btn" onClick={onCancel} disabled={!!busy}>Cancel</button>}
          <button type="submit" className="cl-btn primary" data-action="connect" disabled={!!busy || !key.trim()}>{busy || 'Connect'}</button>
        </div>
      </form>
    </div>
  );
}

function KeyUnlock({ onDone, onForget, onBridge }) {
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const v = keyFile();
      if (!v) throw new Error('The saved key file is damaged. Forget it and connect again.');
      await connect(await agent.openKey(v, pass, Buffer));
      onDone();
    } catch (err) { setError(errMsg(err)); setPass(''); }
    finally { setBusy(false); }
  };
  return (
    <div className="cl-gate">
      <form className="cl-gate-card" onSubmit={submit} data-screen="unlock">
        <div className="cl-gate-icon"><Icon name="lock" /></div>
        <h2>Unlock Claude</h2>
        <p>Your API key is saved encrypted. Enter your passphrase to use it, or <button type="button" className="cl-link-btn" data-action="use-bridge" onClick={onBridge}>use a bridge</button> instead.</p>
        <label className="cl-field"><span>Passphrase</span><input type="password" name="passphrase" autoComplete="current-password" value={pass} onChange={(e) => setPass(e.target.value)} autoFocus /></label>
        {error && <div className="cl-error" role="alert">{error}</div>}
        <div className="cl-gate-actions">
          <button type="button" className="cl-btn" data-action="forget-key" onClick={onForget} disabled={busy}>Forget saved key</button>
          <button type="submit" className="cl-btn primary" data-action="unlock" disabled={busy || !pass}>{busy ? 'Unlocking…' : 'Unlock'}</button>
        </div>
      </form>
    </div>
  );
}

// ── Dialogs ──────────────────────────────────────────────────────────────────
const Dialog = ({ children, onClose, wide, label }) => (
  <div className="cl-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
    <div className={cls('cl-dialog', wide && 'wide')} role="dialog" aria-label={label}>{children}</div>
  </div>
);

function SettingsDialog({ settings, bridge, onChange, onClose, onLock, onReplace, onForget, onPair, onUseApi, win }) {
  const last4 = session.apiKey ? session.apiKey.slice(-4) : '';
  const saved = hasSavedKey();
  const viaBridge = session.mode === 'bridge';
  const [error, setError] = useState('');
  return (
    <Dialog onClose={onClose} wide label="Claude settings">
      <div className="cl-dialog-head"><h3>Settings</h3><button type="button" className="cl-icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" /></button></div>
      <div className="cl-section-title">Connection</div>
      {viaBridge ? <>
        <div className="cl-card-row" data-connection="bridge">
          <Icon name="cable" />
          <div className="cl-grow"><b>Bridge</b><small>{session.bridge && session.bridge.url} · {bridgeLabel(bridge)}</small></div>
        </div>
        <div className="cl-row-actions">
          <button type="button" className="cl-btn" data-action="pair-bridge" onClick={onPair}>Pair again</button>
          <button type="button" className="cl-btn" data-action="download-bridge" onClick={() => downloadBridgeScript(win).catch((e) => setError(`The script couldn't be downloaded: ${errMsg(e)}`))}><Icon name="download" />Script</button>
          <button type="button" className="cl-btn" data-action="use-api" onClick={onUseApi}>Use an API key instead</button>
        </div>
        {error && <div className="cl-error" role="alert">{error}</div>}
      </> : <>
        <div className="cl-card-row" data-connection="api">
          <Icon name="key" />
          <div className="cl-grow"><b>API key</b><small>Key ending …{last4} · {saved ? 'saved encrypted on this computer' : 'kept in memory until the page reloads'}</small></div>
          {saved && <button type="button" className="cl-btn" data-action="lock" onClick={onLock}>Lock</button>}
        </div>
        <div className="cl-row-actions">
          <button type="button" className="cl-btn" data-action="replace-key" onClick={onReplace}>Replace key</button>
          {saved && <button type="button" className="cl-btn danger" data-action="forget-key" onClick={onForget}>Forget saved key</button>}
          <button type="button" className="cl-btn" data-action="use-bridge" onClick={onPair}>Use a bridge instead</button>
        </div>
      </>}
      {!viaBridge && <>
      <div className="cl-section-title">New chats</div>
      <div className="cl-form-grid">
        <label className="cl-field"><span>Model</span>
          <select value={settings.model} onChange={(e) => onChange({ model: e.target.value })}>{MODELS.map((m) => <option key={m.id} value={m.id}>{m.name} — {m.blurb}</option>)}</select>
        </label>
        <label className="cl-field"><span>Effort</span>
          <select value={settings.effort} onChange={(e) => onChange({ effort: e.target.value })}>{EFFORTS.map((x) => <option key={x.id} value={x.id}>{x.label} — {x.blurb}</option>)}</select>
        </label>
      </div>
      <label className="cl-check"><input type="checkbox" checked={settings.web} onChange={(e) => onChange({ web: e.target.checked })} /><span className="cl-switch" />
        <span><b>Web search</b><small>Claude can search the web and read pages (on Anthropic's servers; searches cost $10 per 1,000).</small></span>
      </label>
      </>}
      <div className="cl-section-title">About</div>
      {viaBridge
        ? <p className="cl-about">Messages go to the bridge running in a terminal on this computer (<code>wos-proxy.mjs</code> or <code>claude-bridge.mjs</code>), where your agent picks them up with <code>node wos-proxy.mjs claude next</code> and answers; nothing goes to the Claude API. The agent sees the chat and what its tools read. It changes files and opens windows only after you approve, and never writes system folders. Chats are saved in <code>~/.local/share/claude</code>.</p>
        : <p className="cl-about">Requests go straight from this browser to api.anthropic.com, billed to your key's Console account; costs shown are estimates at list prices. If a model declines a request for safety reasons, Anthropic retries it on another model. Claude can read your files; it changes files and opens windows only after you approve, and never writes system folders. Chats are saved in <code>~/.local/share/claude</code>.</p>}
    </Dialog>
  );
}

const ConfirmDialog = ({ title, text, confirmLabel, danger, onConfirm, onClose }) => (
  <Dialog onClose={onClose} label={title}>
    <h3>{title}</h3>
    <p className="cl-about">{text}</p>
    <div className="cl-gate-actions">
      <button type="button" className="cl-btn" onClick={onClose}>Cancel</button>
      <button type="button" className={cls('cl-btn', danger ? 'danger solid' : 'primary')} data-action="confirm" onClick={() => { onConfirm(); onClose(); }} autoFocus>{confirmLabel}</button>
    </div>
  </Dialog>
);

// ── The chat ─────────────────────────────────────────────────────────────────
const SUGGESTIONS = [
  { icon: 'folder_open', text: 'What\'s in my home folder?' },
  { icon: 'desktop_windows', text: 'Which windows are open right now?' },
  { icon: 'description', text: 'Summarize ~/Notes.md' },
  { icon: 'travel_explore', text: 'Search the web for today\'s top tech news' },
];

function ChatView({ chat, live, running, approvals, onDecide, onRetry, onFixKey, onSuggest, win }) {
  const results = {};
  for (const m of chat.messages) if (m.role === 'user' && Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_result') results[b.tool_use_id] = b;
  const statusOf = (id) => (approvals[id] ? 'waiting' : (chat.tools[id] && chat.tools[id].status) || (results[id] ? (results[id].is_error ? 'error' : 'done') : running ? 'running' : 'skipped'));
  const noticesAt = {};
  chat.notices.forEach((n, k) => (noticesAt[n.at] = noticesAt[n.at] || []).push({ ...n, key: `n${k}` }));
  const lastIndex = chat.notices.length - 1;
  // Retry is offered on the last error while nothing has been added after it.
  const canRetry = (n) => !running && n.key === `n${lastIndex}` && n.kind === 'error' && n.at === chat.messages.length;
  if (!chat.messages.length && !live) {
    return (
      <div className="cl-empty">
        <div className="cl-empty-mark"><Icon name="auto_awesome" /></div>
        <h1>What can I help with?</h1>
        <p>Claude can look at your files, folders and open windows, search the web, and, with your approval, change files and open apps. Turn on Screen to let it see and click on this tab, and point things out to you.</p>
        <div className="cl-suggestions">
          {SUGGESTIONS.map((s) => <button type="button" key={s.text} className="cl-suggestion" data-action="suggest" onClick={() => onSuggest(s.text)}><Icon name={s.icon} />{s.text}</button>)}
        </div>
      </div>
    );
  }
  const items = [];
  let prevRole = null;
  chat.messages.forEach((m, i) => {
    const isResults = m.role === 'user' && Array.isArray(m.content) && m.content.length > 0 && m.content.every((b) => b.type === 'tool_result');
    if (m.role === 'user' && !isResults) {
      items.push(<UserMessage key={`m${i}`} message={m} view={chat.view[i]} win={win} />);
      prevRole = 'user';
    } else if (m.role === 'assistant') {
      items.push(
        <div key={`m${i}`} className={cls('cl-assistant', prevRole === 'assistant' && 'cont')} data-role="assistant">
          {prevRole !== 'assistant' && <div className="cl-avatar"><Icon name="auto_awesome" /></div>}
          <div className="cl-assistant-body">
            <AssistantContent content={m.content} results={results} statusOf={statusOf} approvals={approvals} onDecide={onDecide} win={win} />
          </div>
        </div>,
      );
      prevRole = 'assistant';
    }
    for (const n of noticesAt[i + 1] || []) items.push(<Notice key={n.key} notice={n} canRetry={canRetry(n)} onRetry={onRetry} onFixKey={onFixKey} />);
  });
  if (live) {
    items.push(
      <div key="live" className={cls('cl-assistant', 'live', prevRole === 'assistant' && 'cont')} data-role="assistant" data-live="true">
        {prevRole !== 'assistant' && <div className="cl-avatar"><Icon name="auto_awesome" /></div>}
        <div className="cl-assistant-body">
          {live.content.length ? <AssistantContent content={live.content} live results={results} statusOf={statusOf} approvals={approvals} onDecide={onDecide} win={win} />
            : <div className="cl-waiting" data-status="waiting"><span className="cl-dot" /><span className="cl-dot" /><span className="cl-dot" />{live.status && <span className="cl-waiting-text">{live.status}</span>}</div>}
        </div>
      </div>,
    );
  } else if (running && !Object.keys(approvals).length) {
    items.push(<div key="working" className="cl-working"><span className="cl-dot" /><span className="cl-dot" /><span className="cl-dot" /></div>);
  }
  return <div className="cl-messages">{items}</div>;
}

const bridgeLabel = (b) => (!b ? 'checking…' : !b.ok ? 'not answering' : b.agent ? 'an agent is listening' : 'no agent listening');

function Composer({ value, onChange, attachments, onRemove, onAttach, onSend, onStop, running, chat, onChatSetting, disabled, inputRef, viaBridge, bridge, sharing, onScreen, onShare, flash }) {
  const total = chat.usage;
  const tokens = total ? total.input + total.output + total.cacheRead + total.cacheWrite : 0;
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, el.scrollHeight)}px`;
  }, [value]);
  const canSend = !running && !disabled && (value.trim() || attachments.length);
  return (
    <div className="cl-composer-wrap">
      <div className="cl-composer">
        {attachments.length > 0 && (
          <div className="cl-atts">
            {attachments.map((a) => (
              <span key={a.path} className="cl-att" title={a.path} data-attachment={a.path}>
                <Icon name={a.kind === 'folder' ? 'folder' : a.kind === 'image' ? 'image' : 'description'} /><span>{a.name}</span>
                <button type="button" aria-label={`Remove ${a.name}`} onClick={() => onRemove(a.path)}><Icon name="close" /></button>
              </span>
            ))}
          </div>
        )}
        {flash && <div className="cl-flash" role="status" data-status="flash"><Icon name="info" />{flash}</div>}
        <textarea ref={inputRef} rows={1} value={value} placeholder="Ask Claude…" aria-label="Message" data-input="message"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (canSend) onSend(); }
            if (e.key === 'Escape' && running) { e.preventDefault(); onStop(); }
          }} />
        <div className="cl-composer-bar">
          <button type="button" className="cl-icon-btn" aria-label="Attach files" title="Attach files or folders" data-action="attach" onClick={onAttach}><Icon name="attach_file" /></button>
          {viaBridge ? (
            <span className={cls('cl-pill', 'cl-bridge-pill', bridge && (bridge.ok ? (bridge.agent ? 'ok' : 'idle') : 'down'))} data-control="bridge"
              title={!bridge ? '' : !bridge.ok ? bridge.text : bridge.agent ? 'Your agent is waiting for messages.' : `No agent is waiting. Ask yours: ${AGENT_PROMPT}`}>
              <span className="cl-status-dot" />{!bridge ? 'Bridge' : !bridge.ok ? 'Bridge offline' : bridge.agent ? 'Agent listening' : 'No agent listening'}
            </span>
          ) : <>
          <label className="cl-pill" title="Model">
            <select value={chat.model} onChange={(e) => onChatSetting({ model: e.target.value })} aria-label="Model" data-control="model">
              {MODELS.map((m) => <option key={m.id} value={m.id}>{m.short}</option>)}
            </select><Icon name="expand_more" />
          </label>
          <label className="cl-pill" title="Effort: how much Claude thinks">
            <select value={chat.effort} onChange={(e) => onChatSetting({ effort: e.target.value })} aria-label="Effort" data-control="effort">
              {EFFORTS.map((x) => <option key={x.id} value={x.id}>{x.label} effort</option>)}
            </select><Icon name="expand_more" />
          </label>
          <button type="button" className={cls('cl-pill', 'toggle', chat.web && 'on')} aria-pressed={!!chat.web} data-control="web" title="Web search and fetch" onClick={() => onChatSetting({ web: !chat.web })}>
            <Icon name="language" />Web
          </button>
          </>}
          <button type="button" className={cls('cl-pill', 'toggle', chat.screen && 'on')} aria-pressed={!!chat.screen} data-control="screen"
            title={chat.screen ? 'Claude can find and click things on this tab, and show you overlays. Click to turn off.' : 'Let Claude see this tab, click (after you approve) and show you overlays'} onClick={onScreen}>
            <Icon name="screenshot_monitor" />Screen
          </button>
          {chat.screen && (
            <button type="button" className={cls('cl-pill', 'toggle', 'cl-share-pill', sharing && 'on')} aria-pressed={!!sharing} data-control="share"
              title={sharing ? 'Claude can see this tab. Click to stop sharing.' : 'Claude can\'t see the tab, only find and click elements. Click to share this tab.'} onClick={onShare}>
              <Icon name={sharing ? 'visibility' : 'visibility_off'} />
            </button>
          )}
          <span className="cl-usage" data-status="usage" title={viaBridge ? '' : total ? `${total.input.toLocaleString()} input, ${total.cacheRead.toLocaleString()} cached, ${total.cacheWrite.toLocaleString()} cache writes, ${total.output.toLocaleString()} output tokens${total.searches ? `, ${total.searches} searches` : ''}. Estimate at list prices.` : ''}>
            {viaBridge ? 'Through the bridge · no API cost' : total ? `${fmtTokens(tokens)} tokens · ≈ ${fmtCost(agent.estimateCost(total, chat.model))}` : ''}
          </span>
          {running
            ? <button type="button" className="cl-send stop" aria-label="Stop" title="Stop (Esc)" data-action="stop" onClick={onStop}><Icon name="stop" /></button>
            : <button type="button" className="cl-send" aria-label="Send" title="Send (Enter)" data-action="send" disabled={!canSend} onClick={onSend}><Icon name="arrow_upward" /></button>}
        </div>
      </div>
    </div>
  );
}

// ── The app ──────────────────────────────────────────────────────────────────
const liveWindows = new Set();

function App({ doc, win, props, initialPaths, register }) {
  const [phase, setPhase] = useState(startPhase);
  const [setupMode, setSetupMode] = useState(() => session.mode);
  const [replacing, setReplacing] = useState(false);
  const [bridgeState, setBridgeState] = useState(null);
  const [flash, setFlash] = useState('');
  const [sharing, setSharing] = useState(screen.sharing);
  const [settings, setSettings] = useState(readSettings);
  const [chats, setChats] = useState(readIndex);
  const [chat, setChat] = useState(() => newChat(readSettings()));
  const [, setTick] = useState(0);
  const [live, setLive] = useState(null);
  const [running, setRunning] = useState(false);
  const [approvals, setApprovals] = useState({});
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState(() => (initialPaths || []).map(attachmentFor).filter(Boolean));
  const [dialog, setDialog] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [, setMdReady] = useState(!!markdown);
  const chatRef = useRef(chat);
  const runRef = useRef(null);
  const scrollRef = useRef(null);
  const stickRef = useRef(true);
  const inputRef = useRef(null);
  chatRef.current = chat;
  const rerender = () => setTick((t) => t + 1);

  useEffect(() => { if (!markdown) loadMarkdown().then(() => setMdReady(true)); if (session.mode === 'api') loadSdk().catch(() => {}); }, []);

  // Through the bridge: whether it answers and an agent is waiting, for the composer's pill.
  useEffect(() => {
    if (phase !== 'ready' || session.mode !== 'bridge' || !session.bridge) { setBridgeState(null); return undefined; }
    let alive = true;
    const check = async () => {
      try {
        const st = await bridgeFetch(session.bridge, '/v1/status');
        if (alive) setBridgeState({ ok: true, agent: !!(st && st.agentListening) });
      } catch (e) { if (alive) setBridgeState({ ok: false, text: errMsg(e) }); }
    };
    check();
    const timer = win.setInterval(check, 8000);
    return () => { alive = false; win.clearInterval(timer); };
  }, [phase, settings.connection]);

  // Screen sharing can stop from outside (Chrome's "Stop sharing", another Claude window).
  useEffect(() => screen.onChange(() => setSharing(screen.sharing())), []);
  useEffect(() => { if (!flash) return undefined; const t = win.setTimeout(() => setFlash(''), 7000); return () => win.clearTimeout(t); }, [flash]);

  // Another open request while this window is open (reuseWindow): its paths become attachments.
  useEffect(() => register({ attach: (paths) => addAttachments(paths) }), []);
  // Test introspection (no secrets): window.__claude in this window's frame.
  useEffect(() => {
    win.__claude = { state: () => ({ phase, mode: session.mode, chatId: chatRef.current.id, messages: chatRef.current.messages.length, running: !!runRef.current, approvals: Object.keys(approvals).length, screen: !!chatRef.current.screen, sharing: screen.sharing() }) };
  });

  const updateSettings = (patch) => setSettings((s) => { const next = { ...s, ...patch }; saveSettings(next); return next; });

  const addAttachments = (paths) => {
    const add = (paths || []).map((p) => { try { return attachmentFor(policy.normalizePath(p)); } catch (_) { return null; } }).filter(Boolean);
    if (!add.length) return;
    setAttachments((list) => [...list, ...add.filter((a) => !list.some((x) => x.path === a.path))].slice(0, 20));
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const persist = (c = chatRef.current) => {
    try { saveChat(c); setChats(readIndex()); } catch (e) { console.warn('[claude] save', e); }
  };

  // Keep the newest message in view while the user hasn't scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  });
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  // ── The loop ──
  const ask = (items) => new Promise((resolve) => {
    const decisions = {};
    const pending = {};
    for (const it of items) pending[it.id] = it;
    const ctx = runRef.current;
    if (ctx) ctx.cancelAsk = () => { for (const id of Object.keys(pending)) decisions[id] = 'deny'; setApprovals({}); resolve(decisions); };
    const decide = (id, choice) => {
      decisions[id] = choice;
      delete pending[id];
      setApprovals((a) => { const n = { ...a }; delete n[id]; return n; });
      if (!Object.keys(pending).length) { if (ctx) ctx.cancelAsk = null; resolve(decisions); }
    };
    setApprovals(Object.fromEntries(items.map((it) => [it.id, { ...it, decide }])));
  });
  const onDecide = (id, choice) => { const a = approvals[id]; if (a) a.decide(id, choice); };

  // One turn through the bridge: hand the chat to the agent, wait for its reply, and make that an
  // API-shaped message. Stop cancels it on the bridge too.
  async function bridgeTurn(c, ctx) {
    const b = session.bridge;
    const controller = new AbortController();
    ctx.abort = () => controller.abort();
    setLive({ content: [], status: 'Sending to the bridge…' });
    const { id } = await bridgeFetch(b, '/v1/requests', { method: 'POST', body: JSON.stringify(agent.bridgeRequest({ chat: c, messages: c.messages })), signal: controller.signal });
    ctx.cancelBridge = () => bridgeFetch(b, `/v1/requests/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    let status = 'pending';
    for (;;) {
      if (ctx.stopped) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
      setLive({ content: [], status: status === 'pending' ? 'Waiting for your agent to pick this up…' : 'Your agent is working on it…' });
      const st = await bridgeFetch(b, `/v1/requests/${encodeURIComponent(id)}?status=${status}&wait=25`, { signal: controller.signal });
      if (st.status === 'done') {
        ctx.cancelBridge = null;
        try { return agent.messageFromBridge(st.reply, () => `toolu_bridge_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`); }
        catch (e) { throw bridgeError(`The agent's reply couldn't be used: ${errMsg(e)}`); }
      }
      if (st.status === 'cancelled') throw bridgeError('The request was stopped on the bridge.');
      status = st.status;
    }
  }

  async function runLoop() {
    const c = chatRef.current;
    const client = session.client;
    const viaBridge = session.mode === 'bridge';
    // Set before the first await, so a second Enter can't start a second loop.
    const ctx = { stopped: false, stream: null, cancelAsk: null, abort: null, cancelBridge: null };
    runRef.current = ctx;
    setRunning(true);
    stickRef.current = true;
    let rounds = 0, pauses = 0, retries = 0;
    let sdk = null;
    const notice = (kind, text, extra) => { c.notices.push({ at: c.messages.length, kind, text, ...extra }); };
    try {
      if (!viaBridge) sdk = await loadSdk();
      for (;;) {
        if (ctx.stopped) break;
        let message;
        try {
          if (viaBridge) {
            message = await bridgeTurn(c, ctx);
          } else {
            const params = agent.buildRequest({ model: c.model, effort: c.effort, web: c.web, screen: !!c.screen, messages: c.messages, date: c.date, container: c.container });
            const stream = client.beta.messages.stream(params);
            ctx.stream = stream;
            let timer = 0;
            stream.on('streamEvent', (event, snapshot) => {
              if (timer) return;
              timer = win.setTimeout(() => { timer = 0; if (!ctx.stopped) setLive({ content: [...snapshot.content] }); }, 60);
            });
            setLive({ content: [] });
            message = await stream.finalMessage();
            if (timer) { win.clearTimeout(timer); timer = 0; }
          }
          retries = 0;
        } catch (err) {
          setLive(null);
          if (ctx.stopped || (err && err.name === 'AbortError') || (sdk && err instanceof sdk.APIUserAbortError)) break;
          if (err && err.bridge) { notice('error', err.message, err.fix ? { fix: err.fix } : undefined); break; }
          // An API error is shown; a tool input that couldn't be parsed or a dropped
          // connection is retried twice.
          if (!(sdk && err instanceof sdk.APIError) && retries++ < 2) continue;
          const d = describeError(sdk, err);
          notice('error', d.text, d.fix ? { fix: d.fix } : undefined);
          break;
        }
        setLive(null);
        if (message.usage) c.usage = agent.addUsage(c.usage, message.usage, message.model || c.model);
        if (message.container && message.container.id) c.container = { id: message.container.id, expires_at: message.container.expires_at || null };
        if (message.stop_reason === 'refusal') {
          const cat = message.stop_details && message.stop_details.category;
          notice('refusal', `Claude declined to continue with this request${cat ? ` (${String(cat).replace(/_/g, ' ')})` : ''}. Rephrase it, or start a new chat.`);
          break;
        }
        const content = clone(agent.echoContent(message.content));
        c.messages.push({ role: 'assistant', content });
        if (message.stop_reason === 'pause_turn') {
          if (pauses++ < agent.MAX_PAUSE_RESUMES) { persist(c); rerender(); continue; }
          notice('limit', 'Claude paused a long web task several times in a row, so the app stopped. Send a message to continue.');
          break;
        }
        pauses = 0;
        const calls = agent.toolCalls(content);
        if (!calls.length) {
          if (message.stop_reason === 'max_tokens') notice('limit', 'The reply reached the length limit and was cut off. Ask Claude to continue.');
          break;
        }
        const results = [];
        const skip = (call, text, status) => { c.tools[call.id] = { status }; results.push({ type: 'tool_result', tool_use_id: call.id, content: text, is_error: true }); };
        if (message.stop_reason === 'max_tokens') {
          for (const call of calls) skip(call, 'Not run: the reply hit the output limit before this call was complete.', 'skipped');
          c.messages.push({ role: 'user', content: results });
          notice('limit', 'The reply reached the length limit in the middle of a tool call, so it wasn\'t run. Ask Claude to try again in smaller steps.');
          break;
        }
        if (rounds++ >= agent.MAX_TOOL_ROUNDS) {
          for (const call of calls) skip(call, `Not run: the app pauses after ${agent.MAX_TOOL_ROUNDS} tool rounds for the user to check in.`, 'skipped');
          c.messages.push({ role: 'user', content: results });
          notice('limit', `Claude used tools ${agent.MAX_TOOL_ROUNDS} times in a row, so the app paused. Send a message to let it continue.`);
          break;
        }
        const env = { ...toolEnv, screen: c.screen ? screen : null };
        const plans = calls.map((call) => ({ call, plan: agent.planTool(call.name, call.input, env) }));
        const needs = plans.filter((p) => p.plan.run && !agent.RUNS_AT_ONCE.has(p.plan.kind) && !c.allow[p.call.name]);
        for (const p of plans) if (!needs.includes(p)) c.tools[p.call.id] = { status: p.plan.error ? 'error' : 'running' };
        rerender();
        // A click waiting for approval shows on screen what it would click.
        const previews = needs.map((p) => (p.plan.preview ? p.plan.preview() : null));
        let decisions = {};
        try { decisions = needs.length ? await ask(needs.map((p) => ({ id: p.call.id, name: p.call.name, plan: p.plan }))) : {}; }
        finally { for (const off of previews) if (off) off(); }
        for (const p of needs) if (decisions[p.call.id] === 'always') c.allow[p.call.name] = true;
        for (const { call, plan } of plans) {
          if (plan.error) { c.tools[call.id] = { status: 'error' }; results.push({ type: 'tool_result', tool_use_id: call.id, content: plan.error, is_error: true }); continue; }
          if (ctx.stopped) { skip(call, 'Not run: the user stopped Claude.', 'skipped'); continue; }
          if (needs.some((p) => p.call.id === call.id) && decisions[call.id] !== 'allow' && decisions[call.id] !== 'always') {
            skip(call, 'The user declined this action.', 'denied');
            continue;
          }
          try {
            const out = await plan.run();
            c.tools[call.id] = { status: 'done' };
            results.push({ type: 'tool_result', tool_use_id: call.id, content: out });
          } catch (e) {
            c.tools[call.id] = { status: 'error' };
            results.push({ type: 'tool_result', tool_use_id: call.id, content: errMsg(e), is_error: true });
          }
        }
        c.messages.push({ role: 'user', content: results });
        persist(c);
        rerender();
        if (ctx.stopped) break;
      }
    } catch (e) {
      notice('error', viaBridge || sdk ? errMsg(e) : `The Anthropic SDK couldn't be loaded (${errMsg(e)}). Check the connection, then retry.`);
    } finally {
      if (ctx.stopped) notice('stopped', 'Stopped.');
      runRef.current = null;
      setLive(null);
      setApprovals({});
      setRunning(false);
      persist(c);
      rerender();
    }
  }

  const stop = () => {
    const ctx = runRef.current;
    if (!ctx) return;
    ctx.stopped = true;
    try { ctx.stream && ctx.stream.abort(); } catch (_) { /* done */ }
    try { ctx.abort && ctx.abort(); } catch (_) { /* done */ }
    if (ctx.cancelBridge) ctx.cancelBridge();
    if (ctx.cancelAsk) ctx.cancelAsk();
  };

  const send = (textArg) => {
    if (runRef.current) return;
    // Locked from another Claude window (or Forget) since this one connected.
    if (!connected()) { setPhase(disconnectedPhase()); return; }
    const text = (typeof textArg === 'string' ? textArg : input).trim();
    if (!text && !attachments.length) return;
    const c = chatRef.current;
    const content = [];
    for (const a of attachments) content.push(...attachmentBlocks(a));
    if (text) content.push({ type: 'text', text });
    else content.push({ type: 'text', text: 'Please look at the attached item.' });
    c.view[c.messages.length] = { text, attachments: attachments.map(({ path, name, kind }) => ({ path, name, kind })) };
    c.messages.push({ role: 'user', content });
    if (c.title === 'New chat') c.title = agent.titleFrom(text || attachments.map((a) => a.name).join(', '));
    setInput('');
    setAttachments([]);
    persist(c);
    rerender();
    runLoop();
  };

  const retry = () => {
    if (runRef.current) return;
    if (!connected()) { setPhase(disconnectedPhase()); return; }
    rerender();
    runLoop();
  };

  const openChat = (id) => {
    if (runRef.current) return;
    const c = loadChat(id);
    if (!c) { setChats(readIndex()); return; }
    setChat(c);
    setLive(null);
    stickRef.current = true;
  };
  const startNewChat = () => {
    if (runRef.current) return;
    setChat(newChat(settings));
    setTimeout(() => inputRef.current?.focus(), 0);
  };
  const removeChat = (id) => setDialog({
    type: 'confirm', title: 'Delete this chat?', text: 'It is removed from this computer. This can\'t be undone.', confirmLabel: 'Delete', danger: true,
    onConfirm: () => { deleteChat(id); setChats(readIndex()); if (chatRef.current.id === id) setChat(newChat(settings)); },
  });

  const setChatSetting = (patch) => {
    const c = chatRef.current;
    Object.assign(c, patch);
    updateSettings(patch);
    if (c.messages.length) persist(c);
    rerender();
  };
  // Screen is per chat and never a default for new chats. Sharing the tab needs the user's click.
  const share = async () => {
    try { await screen.startSharing(); }
    catch (e) {
      const cancelled = e && (e.name === 'NotAllowedError' || e.name === 'AbortError');
      setFlash(cancelled ? 'The tab isn\'t shared, so Claude can\'t see it. It can still find and click things, and show overlays.' : errMsg(e));
    }
  };
  const toggleScreen = async () => {
    const c = chatRef.current;
    c.screen = !c.screen;
    if (c.messages.length) persist(c);
    rerender();
    if (c.screen) { if (!screen.sharing()) await share(); }
    else screen.stopSharing();
  };
  const toggleShare = () => (screen.sharing() ? screen.stopSharing() : share());

  const attach = async () => {
    try {
      const picked = await platform.host.showFileDialog({ mode: 'open', title: 'Attach to the message', multiple: true, folders: true, confirmLabel: 'Attach', anchor: win });
      if (picked) addAttachments(Array.isArray(picked) ? picked : [picked]);
    } catch (e) { console.warn('[claude] file dialog', e); }
  };

  const forgetKey = () => setDialog({
    type: 'confirm', title: 'Forget the saved key?', text: 'The encrypted key file is deleted. Your chats stay. You can connect again with a key.', confirmLabel: 'Forget', danger: true,
    onConfirm: () => { stop(); try { fs.unlinkSync(KEY_PATH); } catch (_) { /* gone */ } lock(); setReplacing(false); setSetupMode('api'); setPhase('setup'); },
  });

  // Switching how Claude is reached. The saved choice is settings.connection.
  const pairBridge = () => { stop(); setDialog(null); setSetupMode('bridge'); setReplacing(true); setPhase('setup'); };
  const replaceKey = () => { stop(); setDialog(null); setSetupMode('api'); setReplacing(true); setPhase('setup'); };
  const useApi = () => {
    stop();
    setDialog(null);
    session.mode = 'api';
    updateSettings({ connection: 'api' });
    setSetupMode('api');
    if (session.client) setPhase('ready');
    else if (hasSavedKey()) setPhase('locked');
    else { setReplacing(false); setPhase('setup'); }
  };

  // vfs files dragged from Files become attachments.
  const isVfsDrag = (e) => [...(e.dataTransfer?.types || [])].includes('application/x-vfs-path');
  const dropProps = {
    onDragOver: (e) => { if (isVfsDrag(e)) { e.preventDefault(); setDragOver(true); } },
    onDragLeave: (e) => { if (e.currentTarget === e.target) setDragOver(false); },
    onDrop: (e) => {
      setDragOver(false);
      if (!isVfsDrag(e)) return;
      e.preventDefault();
      const p = e.dataTransfer.getData('application/x-vfs-path');
      if (p) addAttachments(p.split('\n').filter(Boolean));
    },
  };

  if (phase === 'setup') {
    const switcher = <ModeSwitch mode={setupMode} onChange={setSetupMode} />;
    const done = (mode) => { updateSettings({ connection: mode }); setReplacing(false); setPhase('ready'); };
    const cancel = () => { setReplacing(false); setSetupMode(session.mode); setPhase(connected() ? 'ready' : disconnectedPhase()); };
    return <div className="claude">{setupMode === 'bridge'
      ? <BridgeSetup switcher={switcher} replacing={replacing} onDone={() => done('bridge')} onCancel={cancel} win={win} />
      : <KeySetup switcher={switcher} replacing={replacing} onDone={() => done('api')} onCancel={cancel} />}</div>;
  }
  if (phase === 'locked') {
    return <div className="claude">
      <KeyUnlock onDone={() => setPhase('ready')} onForget={forgetKey} onBridge={pairBridge} />
      {dialog && dialog.type === 'confirm' && <ConfirmDialog {...dialog} onClose={() => setDialog(null)} />}
    </div>;
  }

  return (
    <div className={cls('claude', settings.sidebar && 'with-sidebar', dragOver && 'drag-over')} {...dropProps}>
      {settings.sidebar && (
        <aside className="cl-sidebar" aria-label="Chats">
          <button type="button" className="cl-new" data-action="new-chat" onClick={startNewChat} disabled={running}><Icon name="edit_square" />New chat</button>
          <div className="cl-chats">
            {chats.length === 0 && <div className="cl-chats-empty">Your chats will appear here.</div>}
            {chats.map((c) => (
              <div key={c.id} className={cls('cl-chat-item', c.id === chat.id && 'active')} data-chat={c.id}>
                <button type="button" className="cl-chat-open" onClick={() => openChat(c.id)} disabled={running && c.id !== chat.id} title={c.title}>
                  <span className="cl-chat-title">{c.title}</span><span className="cl-chat-when">{fmtWhen(c.updated)}</span>
                </button>
                <button type="button" className="cl-icon-btn small" aria-label={`Delete ${c.title}`} data-action="delete-chat" onClick={() => removeChat(c.id)} disabled={running && c.id === chat.id}><Icon name="delete" /></button>
              </div>
            ))}
          </div>
        </aside>
      )}
      <main className="cl-main">
        <header className="cl-header">
          <button type="button" className="cl-icon-btn" aria-label={settings.sidebar ? 'Hide chats' : 'Show chats'} data-action="toggle-sidebar" onClick={() => updateSettings({ sidebar: !settings.sidebar })}><Icon name="side_navigation" /></button>
          <div className="cl-title" data-status="title">{chat.title}</div>
          {!settings.sidebar && <button type="button" className="cl-icon-btn" aria-label="New chat" onClick={startNewChat} disabled={running}><Icon name="edit_square" /></button>}
          <button type="button" className="cl-icon-btn" aria-label="Settings" data-action="settings" onClick={() => setDialog({ type: 'settings' })}><Icon name="tune" /></button>
        </header>
        <div className="cl-scroll" ref={scrollRef} onScroll={onScroll}>
          <ChatView chat={chat} live={live} running={running} approvals={approvals} onDecide={onDecide} onRetry={retry}
            onFixKey={(fix) => (fix === 'pair' ? pairBridge() : replaceKey())} onSuggest={(t) => send(t)} win={win} />
        </div>
        <Composer value={input} onChange={setInput} attachments={attachments} onRemove={(p) => setAttachments((l) => l.filter((a) => a.path !== p))}
          onAttach={attach} onSend={() => send()} onStop={stop} running={running} chat={chat} onChatSetting={setChatSetting} inputRef={inputRef}
          viaBridge={session.mode === 'bridge'} bridge={bridgeState} sharing={sharing} onScreen={toggleScreen} onShare={toggleShare} flash={flash} />
        {dragOver && <div className="cl-drop-hint"><Icon name="attach_file" />Drop to attach</div>}
      </main>
      {dialog && dialog.type === 'settings' && (
        <SettingsDialog settings={settings} bridge={bridgeState} onChange={updateSettings} onClose={() => setDialog(null)} win={win}
          onLock={() => { stop(); lock(); setDialog(null); setPhase('locked'); }}
          onReplace={replaceKey} onPair={pairBridge} onUseApi={useApi}
          onForget={() => { setDialog(null); forgetKey(); }} />
      )}
      {dialog && dialog.type === 'confirm' && <ConfirmDialog {...dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the same --vs-* tokens as Settings, Files and Task Manager). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.09);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.82);
  --vs-dialog-bg: rgba(54, 54, 60, 0.94);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --accent-soft: rgba(10, 132, 255, 0.24);
  --green: #30d158;
  --amber: #ffd60a;
  --red: #ff6961;
  --err-text: #ffb4ae;
  --add-bg: rgba(48, 209, 88, 0.16);
  --del-bg: rgba(255, 105, 97, 0.16);
  --bubble: rgba(255, 255, 255, 0.14);
  --hl-kw: #ff7ab2; --hl-str: #ff8170; --hl-num: #d9c97c; --hl-com: #7f8c98; --hl-fn: #67b7a4; --hl-tag: #5dd8ff; --hl-key: #a167e6; --hl-lit: #ff7ab2;
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.56);
  --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.055);
  --vs-stroke: rgba(0, 0, 0, 0.07);
  --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.88);
  --vs-dialog-bg: rgba(246, 246, 249, 0.96);
  --accent: #007aff;
  --accent-soft: rgba(0, 122, 255, 0.13);
  --green: #248a3d;
  --amber: #b25000;
  --red: #d70015;
  --err-text: #d70015;
  --add-bg: rgba(36, 138, 61, 0.12);
  --del-bg: rgba(215, 0, 21, 0.10);
  --bubble: rgba(255, 255, 255, 0.72);
  --hl-kw: #ad3da4; --hl-str: #d12f1b; --hl-num: #272ad8; --hl-com: #707f8c; --hl-fn: #3e8087; --hl-tag: #0b4f79; --hl-key: #6c36a9; --hl-lit: #ad3da4;
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button, input, select, textarea { font-family: inherit; font-size: 13px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined';
  font-style: normal;
  font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none;
  width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}

.claude { position: relative; display: flex; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 14px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.cl-icon-btn { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--vs-text-2); cursor: pointer; flex-shrink: 0; }
.cl-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); color: var(--vs-text); }
.cl-icon-btn:disabled { opacity: 0.4; cursor: default; }
.cl-icon-btn.small { width: 24px; height: 24px; }
.cl-icon-btn.small .ms { font-size: 15px; }
.cl-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 14px; border: 0; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text); font-weight: 500; cursor: pointer; box-shadow: inset 0 0 0 1px var(--vs-stroke); white-space: nowrap; }
.cl-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.cl-btn:disabled { opacity: 0.5; cursor: default; }
.cl-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.cl-btn.primary:hover:not(:disabled) { filter: brightness(1.08); background: var(--accent); }
.cl-btn.danger { color: var(--err-text); }
.cl-btn.danger.solid { background: #d70015; color: #fff; box-shadow: none; }
.cl-btn:focus-visible, .cl-icon-btn:focus-visible, .cl-pill:focus-within, .cl-send:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.cl-link-btn { padding: 0; border: 0; background: none; color: var(--accent); font-weight: 500; cursor: pointer; }
.cl-link-btn:hover { text-decoration: underline; }

/* Sidebar */
.cl-sidebar { width: 236px; flex-shrink: 0; display: flex; flex-direction: column; gap: 8px; padding: 12px 8px 10px 12px; border-right: 1px solid var(--vs-separator); }
.cl-new { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 12px; border: 0; border-radius: 10px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font-weight: 500; cursor: pointer; }
.cl-new:hover:not(:disabled) { background: var(--vs-fill-2); }
.cl-new:disabled { opacity: 0.5; }
.cl-chats { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 1px; margin-right: -4px; padding-right: 4px; }
.cl-chats-empty { padding: 16px 8px; color: var(--vs-text-3); font-size: 12.5px; }
.cl-chat-item { display: flex; align-items: center; border-radius: 9px; }
.cl-chat-item:hover { background: var(--vs-fill); }
.cl-chat-item.active { background: var(--vs-fill-2); }
.cl-chat-item .cl-icon-btn { opacity: 0; margin-right: 4px; }
.cl-chat-item:hover .cl-icon-btn, .cl-chat-item .cl-icon-btn:focus-visible { opacity: 1; }
.cl-chat-open { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 1px; padding: 7px 10px; border: 0; background: none; text-align: left; cursor: pointer; }
.cl-chat-open:disabled { cursor: default; opacity: 0.55; }
.cl-chat-title { width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.cl-chat-when { color: var(--vs-text-3); font-size: 11px; }

/* Main */
.cl-main { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; }
.cl-header { display: flex; align-items: center; gap: 6px; height: 46px; padding: 0 10px; flex-shrink: 0; }
.cl-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: 13.5px; text-align: center; }
.cl-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 20px 20px; }
.cl-messages { max-width: 760px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }

/* Empty chat */
.cl-empty { max-width: 620px; margin: 0 auto; padding: 8vh 12px 20px; text-align: center; }
.cl-empty-mark { display: inline-grid; place-items: center; width: 52px; height: 52px; border-radius: 16px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-empty-mark .ms { font-size: 28px; color: var(--accent); font-variation-settings: 'FILL' 1; }
.cl-empty h1 { margin: 16px 0 8px; font-size: 24px; font-weight: 600; letter-spacing: -0.01em; }
.cl-empty p { margin: 0 auto 22px; max-width: 460px; color: var(--vs-text-2); line-height: 1.5; }
.cl-suggestions { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px; text-align: left; }
.cl-suggestion { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border: 0; border-radius: 14px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); cursor: pointer; text-align: left; line-height: 1.35; }
.cl-suggestion:hover { background: var(--vs-fill-2); }
.cl-suggestion .ms { color: var(--vs-text-2); }

/* Messages */
.cl-user { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.cl-user-bubble { max-width: 82%; padding: 9px 14px; border-radius: 18px 18px 6px 18px; background: var(--bubble); box-shadow: inset 0 0 0 1px var(--vs-stroke); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.cl-assistant { display: flex; gap: 12px; align-items: flex-start; }
.cl-assistant.cont { margin-top: -8px; padding-left: 40px; }
.cl-avatar { display: grid; place-items: center; width: 28px; height: 28px; margin-top: 1px; border-radius: 50%; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); flex-shrink: 0; }
.cl-avatar .ms { font-size: 16px; color: var(--accent); font-variation-settings: 'FILL' 1; }
.cl-assistant-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.cl-superseded { opacity: 0.45; }
.cl-note-inline { color: var(--vs-text-3); font-size: 12px; }
.cl-helper-note { display: block; margin-top: 4px; line-height: 1.5; }
.cl-helper-note code { font-size: 11px; overflow-wrap: anywhere; }
.cl-link { border: 0; padding: 0; background: none; color: var(--vs-accent, #4aa3ff); font: inherit; text-decoration: underline; cursor: pointer; }
.cl-waiting, .cl-working { display: flex; align-items: center; gap: 5px; padding: 10px 0; }
.cl-waiting-text { margin-left: 6px; color: var(--vs-text-3); font-size: 12.5px; }
.cl-working { padding-left: 40px; }
.cl-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--vs-text-3); animation: cl-bounce 1.2s infinite ease-in-out; }
.cl-dot:nth-child(2) { animation-delay: 0.15s; } .cl-dot:nth-child(3) { animation-delay: 0.3s; }
@keyframes cl-bounce { 0%, 80%, 100% { transform: scale(0.6); opacity: 0.4; } 40% { transform: scale(1); opacity: 1; } }

/* Markdown */
.cl-md { line-height: 1.6; overflow-wrap: anywhere; }
.cl-md.cl-plain { white-space: pre-wrap; }
.cl-md > :first-child { margin-top: 0; } .cl-md > :last-child { margin-bottom: 0; }
.cl-md p { margin: 0 0 10px; }
.cl-md h1, .cl-md h2, .cl-md h3, .cl-md h4 { margin: 16px 0 8px; line-height: 1.3; font-weight: 600; }
.cl-md h1 { font-size: 20px; } .cl-md h2 { font-size: 17px; } .cl-md h3 { font-size: 15px; } .cl-md h4 { font-size: 14px; }
.cl-md ul, .cl-md ol { margin: 0 0 10px; padding-left: 22px; }
.cl-md li { margin: 3px 0; }
.cl-md li > input { margin: 0 6px 0 -18px; }
.cl-md a { color: var(--accent); text-decoration: none; }
.cl-md a:hover { text-decoration: underline; }
.cl-md code { padding: 1px 5px; border-radius: 5px; background: var(--vs-fill-2); font-family: var(--mono); font-size: 0.88em; }
.cl-md a.cl-path code { color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-soft); }
.cl-md blockquote { margin: 0 0 10px; padding: 2px 0 2px 12px; border-left: 3px solid var(--vs-fill-3); color: var(--vs-text-2); }
.cl-md hr { border: 0; border-top: 1px solid var(--vs-separator); margin: 14px 0; }
.cl-md .cl-deadlink { text-decoration: underline dotted; }
.cl-img-link { display: inline-flex; align-items: center; gap: 4px; }
.cl-table { overflow-x: auto; margin: 0 0 10px; border-radius: 10px; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-table table { border-collapse: collapse; width: 100%; font-size: 13px; }
.cl-table th, .cl-table td { padding: 6px 10px; border-bottom: 1px solid var(--vs-separator); text-align: left; vertical-align: top; }
.cl-table th { font-weight: 600; background: var(--vs-fill); }
.cl-table tr:last-child td { border-bottom: 0; }
.cl-alert { margin: 0 0 10px; padding: 8px 12px; border-radius: 10px; background: var(--vs-fill); box-shadow: inset 3px 0 0 var(--accent); }
.cl-alert-title { display: flex; align-items: center; gap: 6px; font-weight: 600; margin-bottom: 4px; }
.cl-code { margin: 0 0 10px; border-radius: 12px; overflow: hidden; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-code-head { display: flex; align-items: center; justify-content: space-between; padding: 4px 6px 4px 12px; color: var(--vs-text-3); font-size: 11.5px; border-bottom: 1px solid var(--vs-separator); }
.cl-code-head button { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border: 0; border-radius: 6px; background: none; color: var(--vs-text-2); font-size: 11.5px; cursor: pointer; }
.cl-code-head button:hover { background: var(--vs-fill-2); }
.cl-code-head .ms { font-size: 14px; }
.cl-code pre { margin: 0; padding: 10px 12px; overflow-x: auto; font: 12.5px/1.55 var(--mono); }
.cl-code code { padding: 0; background: none; font-size: inherit; }
.hl-kw { color: var(--hl-kw); } .hl-str { color: var(--hl-str); } .hl-num { color: var(--hl-num); } .hl-com { color: var(--hl-com); font-style: italic; }
.hl-fn { color: var(--hl-fn); } .hl-tag { color: var(--hl-tag); } .hl-key, .hl-attr { color: var(--hl-key); } .hl-lit { color: var(--hl-lit); }
.cl-cites { margin-left: 4px; white-space: nowrap; }
.cl-cites a { display: inline-grid; place-items: center; min-width: 17px; height: 17px; margin-right: 3px; padding: 0 4px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 10.5px; font-weight: 600; text-decoration: none; vertical-align: 2px; }
.cl-cites a:hover { background: var(--accent); color: #fff; }

/* Thinking */
.cl-thinking-head { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px 3px 4px; border: 0; border-radius: 8px; background: none; color: var(--vs-text-3); font-size: 12.5px; cursor: pointer; }
.cl-thinking-head:hover:not(:disabled) { color: var(--vs-text-2); background: var(--vs-fill); }
.cl-thinking-head:disabled { cursor: default; }
.cl-thinking-head .ms { font-size: 16px; }
.cl-thinking.open .cl-chev { transform: rotate(180deg); }
.cl-thinking-body { margin: 4px 0 2px 6px; padding: 2px 0 2px 12px; border-left: 2px solid var(--vs-fill-3); color: var(--vs-text-2); font-size: 13px; line-height: 1.55; white-space: pre-wrap; }
.cl-shimmer { background: linear-gradient(90deg, var(--vs-text-3) 30%, var(--vs-text) 50%, var(--vs-text-3) 70%); background-size: 200% 100%; -webkit-background-clip: text; background-clip: text; color: transparent; animation: cl-shimmer 1.6s linear infinite; }
@keyframes cl-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }

/* Tool calls */
.cl-tool { border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); overflow: hidden; }
.cl-tool-head { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px; padding: 6px 10px; border: 0; background: none; text-align: left; cursor: pointer; }
.cl-tool-head:disabled { cursor: default; }
.cl-tool-head:hover:not(:disabled) { background: var(--vs-fill); }
.cl-tool-icon { color: var(--vs-text-2); }
.cl-tool-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.cl-tool-status { display: inline-flex; align-items: center; gap: 4px; color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; }
.cl-tool-status .ms { font-size: 15px; }
.cl-tool-status.ok .ms { color: var(--green); font-variation-settings: 'FILL' 1; }
.cl-tool-status.err { color: var(--err-text); }
.cl-tool-status.spin .ms { animation: cl-spin 0.9s linear infinite; }
.cl-tool-status.spin-slow .ms { animation: cl-pulse 1.2s ease-in-out infinite; }
@keyframes cl-spin { to { transform: rotate(360deg); } }
@keyframes cl-pulse { 50% { opacity: 0.3; } }
.cl-chev { color: var(--vs-text-3); transition: transform 0.15s var(--vs-ease); }
.cl-chev.open { transform: rotate(180deg); }
.cl-tool.st-waiting { box-shadow: inset 0 0 0 1px var(--accent); }
.cl-tool.st-waiting .cl-tool-status { color: var(--accent); }
.cl-tool-body { padding: 4px 12px 12px; border-top: 1px solid var(--vs-separator); }
.cl-tool-label { margin: 8px 0 4px; color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; }
.cl-pre { margin: 0; max-height: 260px; overflow: auto; padding: 8px 10px; border-radius: 8px; background: var(--vs-recessed); font: 11.5px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.cl-pre.err { color: var(--err-text); }
.cl-tool-img { display: block; max-width: 100%; max-height: 240px; margin-bottom: 6px; border-radius: 8px; }
.cl-web-links { list-style: none; margin: 0; padding: 2px 8px 8px; border-top: 1px solid var(--vs-separator); }
.cl-web-links a { display: flex; align-items: baseline; gap: 8px; padding: 5px 4px; border-radius: 6px; color: var(--vs-text); text-decoration: none; }
.cl-web-links a:hover { background: var(--vs-fill); }
.cl-web-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.cl-web-host { color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; }

/* Approval */
.cl-approval { padding: 10px 12px 12px; border-top: 1px solid var(--vs-separator); background: var(--accent-soft); }
.cl-approval-head { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
.cl-approval-head .ms { color: var(--accent); margin-top: 1px; }
.cl-approval-title { display: flex; flex-direction: column; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
.cl-approval-title small { color: var(--vs-text-2); font-size: 12px; }
.cl-approval-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.cl-diff { max-height: 300px; overflow: auto; border-radius: 8px; background: var(--vs-recessed); font: 11.5px/1.5 var(--mono); }
.cl-diff-line { display: flex; white-space: pre-wrap; overflow-wrap: anywhere; }
.cl-diff-op { flex-shrink: 0; width: 20px; text-align: center; color: var(--vs-text-3); user-select: none; }
.cl-diff-text { flex: 1; min-width: 0; padding-right: 8px; }
.cl-diff-line.add { background: var(--add-bg); } .cl-diff-line.add .cl-diff-op { color: var(--green); }
.cl-diff-line.del { background: var(--del-bg); } .cl-diff-line.del .cl-diff-op { color: var(--red); }
.cl-diff-line.gap { color: var(--vs-text-3); font-family: var(--vs-font); font-size: 11px; font-style: italic; }
.cl-diff-note { color: var(--vs-text-2); font-size: 12px; }

/* Notices */
.cl-notice { display: flex; align-items: center; gap: 8px; align-self: center; max-width: 100%; padding: 7px 14px; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); font-size: 12.5px; line-height: 1.4; }
.cl-notice .ms { font-size: 16px; }
.cl-notice.error, .cl-notice.refusal { color: var(--err-text); }
.cl-notice.error .cl-notice-text, .cl-notice.refusal .cl-notice-text { color: var(--vs-text); }
.cl-notice.info { align-self: flex-start; }

/* Composer */
.cl-composer-wrap { flex-shrink: 0; padding: 0 20px 16px; }
.cl-composer { max-width: 760px; margin: 0 auto; padding: 10px 10px 8px 14px; border-radius: 20px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 8px 30px rgba(0, 0, 0, 0.12); }
.cl-composer:focus-within { box-shadow: inset 0 0 0 1px var(--vs-selected-rim), 0 8px 30px rgba(0, 0, 0, 0.12); }
.cl-composer textarea { display: block; width: 100%; max-height: 220px; padding: 2px 0 6px; border: 0; outline: 0; resize: none; background: transparent; font-size: 14px; line-height: 1.5; }
.cl-composer textarea::placeholder { color: var(--vs-text-3); }
.cl-composer-bar { display: flex; align-items: center; gap: 6px; margin-left: -6px; }
.cl-pill { position: relative; display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px 0 10px; border: 0; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 12px; cursor: pointer; }
.cl-pill:hover { color: var(--vs-text); background: var(--vs-fill-3); }
.cl-pill select { appearance: none; -webkit-appearance: none; border: 0; outline: 0; background: transparent; color: inherit; font-size: 12px; cursor: pointer; padding-right: 2px; }
.cl-pill select option { color: #000; }
.cl-pill .ms { font-size: 16px; pointer-events: none; }
.cl-pill.toggle { padding: 0 10px 0 8px; }
.cl-pill.toggle.on { background: var(--accent-soft); color: var(--accent); }
.cl-bridge-pill { cursor: default; padding: 0 10px; gap: 6px; }
.cl-share-pill { padding: 0 8px; }
.cl-flash { display: flex; align-items: center; gap: 6px; margin: 0 0 8px; color: var(--vs-text-2); font-size: 12px; line-height: 1.4; }
.cl-flash .ms { font-size: 15px; color: var(--accent); }
.cl-status-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--vs-text-3); }
.cl-bridge-pill.ok .cl-status-dot { background: var(--green); }
.cl-bridge-pill.idle .cl-status-dot { background: var(--amber); }
.cl-bridge-pill.down .cl-status-dot { background: var(--red); }
.cl-usage { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; color: var(--vs-text-3); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.cl-send { display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; background: var(--accent); color: #fff; cursor: pointer; flex-shrink: 0; }
.cl-send:disabled { background: var(--vs-fill-3); color: var(--vs-text-3); cursor: default; }
.cl-send.stop { background: var(--vs-text); color: var(--vs-recessed); }
:root[data-appearance="light"] .cl-send.stop { color: #fff; }
.cl-send .ms { font-size: 19px; font-variation-settings: 'FILL' 1, 'wght' 600; }
.cl-atts { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.cl-user .cl-atts { justify-content: flex-end; margin: 0; }
.cl-att { display: inline-flex; align-items: center; gap: 5px; max-width: 240px; height: 28px; padding: 0 8px; border: 0; border-radius: 8px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font-size: 12px; cursor: default; }
button.cl-att { cursor: pointer; }
.cl-att > span:not(.ms) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cl-att .ms { font-size: 15px; color: var(--vs-text-2); }
.cl-att button { display: grid; place-items: center; width: 18px; height: 18px; margin-right: -3px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--vs-text-3); cursor: pointer; }
.cl-att button:hover { background: var(--vs-fill-3); color: var(--vs-text); }
.claude.drag-over .cl-composer { box-shadow: inset 0 0 0 2px var(--accent); }
.cl-drop-hint { position: absolute; left: 50%; bottom: 120px; transform: translateX(-50%); display: flex; align-items: center; gap: 6px; padding: 8px 14px; border-radius: 999px; background: var(--accent); color: #fff; font-weight: 500; pointer-events: none; }

/* Key screens */
.cl-gate { flex: 1; display: grid; place-items: center; padding: 20px; overflow-y: auto; }
.cl-gate-card { width: min(420px, 100%); display: flex; flex-direction: column; gap: 12px; padding: 26px 24px 22px; border-radius: 22px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-gate-icon { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 14px; background: var(--accent-soft); }
.cl-gate-icon .ms { font-size: 24px; color: var(--accent); }
.cl-gate-card h2 { margin: 2px 0 0; font-size: 19px; font-weight: 600; }
.cl-gate-card p { margin: 0; color: var(--vs-text-2); line-height: 1.5; font-size: 13px; }
.cl-gate-link { display: inline-flex; align-items: center; gap: 4px; color: var(--accent); text-decoration: none; font-size: 13px; font-weight: 500; }
.cl-gate-link .ms { font-size: 15px; }
.cl-gate-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.cl-field { display: flex; flex-direction: column; gap: 5px; }
.cl-field > span { color: var(--vs-text-2); font-size: 12px; font-weight: 500; }
.cl-field input, .cl-field select { height: 34px; padding: 0 12px; border: 0; border-radius: 10px; outline: 0; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 13px; }
.cl-field input:focus, .cl-field select:focus { box-shadow: inset 0 0 0 2px var(--accent); }
.cl-field select option { color: #000; }
.cl-check { position: relative; display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 12px; background: var(--vs-recessed); cursor: pointer; }
.cl-check input { position: absolute; opacity: 0; pointer-events: none; }
.cl-check b { display: block; font-weight: 500; font-size: 13px; }
.cl-check small { display: block; margin-top: 2px; color: var(--vs-text-3); font-size: 11.5px; line-height: 1.4; }
.cl-switch { position: relative; flex-shrink: 0; width: 36px; height: 22px; border-radius: 999px; background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.2s var(--vs-ease); }
.cl-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 18px; height: 18px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3); transition: transform 0.2s var(--vs-ease); }
.cl-check input:checked + .cl-switch { background: var(--green); }
.cl-check input:checked + .cl-switch::after { transform: translateX(14px); }
.cl-check input:focus-visible + .cl-switch { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.cl-segments { display: flex; gap: 2px; padding: 3px; border-radius: 12px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-segments button { flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; border: 0; border-radius: 9px; background: transparent; color: var(--vs-text-2); font-size: 12.5px; font-weight: 500; cursor: pointer; }
.cl-segments button .ms { font-size: 16px; }
.cl-segments button:hover { color: var(--vs-text); }
.cl-segments button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-segments button:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.cl-steps { display: flex; flex-direction: column; gap: 12px; margin: 2px 0 0; padding-left: 20px; color: var(--vs-text-2); font-size: 13px; }
.cl-steps li { padding-left: 2px; }
.cl-steps li::marker { color: var(--vs-text-3); font-weight: 600; }
.cl-steps li > span { display: block; margin-bottom: 6px; line-height: 1.45; }
.cl-steps .cl-btn { align-self: flex-start; }
.cl-steps li > .cl-copy + span { margin-top: 10px; }
.cl-steps li > .cl-btn + span { margin-top: 6px; }
.cl-steps input { width: 100%; height: 34px; padding: 0 12px; border: 0; border-radius: 10px; outline: 0; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
.cl-steps input:focus { box-shadow: inset 0 0 0 2px var(--accent); }
.cl-copy { display: flex; align-items: center; gap: 6px; padding: 6px 6px 6px 12px; border-radius: 10px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.cl-copy code { flex: 1; min-width: 0; color: var(--vs-text); font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
.cl-error { padding: 8px 12px; border-radius: 10px; background: color-mix(in srgb, var(--red) 16%, transparent); color: var(--err-text); font-size: 12.5px; line-height: 1.4; }

/* Dialogs */
.cl-overlay { position: absolute; inset: 0; z-index: 50; display: grid; place-items: center; padding: 20px; background: rgba(0, 0, 0, 0.28); animation: cl-fade 0.15s ease; }
@keyframes cl-fade { from { opacity: 0; } }
.cl-dialog { width: min(380px, 100%); max-height: 100%; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 20px; border-radius: 22px; background: var(--vs-dialog-bg); -webkit-backdrop-filter: blur(40px) saturate(170%); backdrop-filter: blur(40px) saturate(170%); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0, 0, 0, 0.35); animation: cl-pop 0.18s var(--vs-ease); }
.cl-dialog.wide { width: min(520px, 100%); }
@keyframes cl-pop { from { opacity: 0; transform: scale(0.96); } }
.cl-dialog h3 { margin: 0; font-size: 16px; font-weight: 600; }
.cl-dialog-head { display: flex; align-items: center; justify-content: space-between; }
.cl-section-title { margin-top: 6px; color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; }
.cl-card-row { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 12px; background: var(--vs-recessed); }
.cl-card-row > .ms { color: var(--vs-text-2); }
.cl-grow { flex: 1; min-width: 0; }
.cl-grow b { display: block; font-weight: 500; font-size: 13px; }
.cl-grow small { display: block; color: var(--vs-text-3); font-size: 11.5px; }
.cl-row-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.cl-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.cl-about { margin: 0; color: var(--vs-text-2); font-size: 12.5px; line-height: 1.5; }
.cl-about code { font-family: var(--mono); font-size: 11.5px; }
`;

// ── Window ───────────────────────────────────────────────────────────────────
const run = (body, props, ...args) => {
  const paths = args.filter((a) => typeof a === 'string' && a);
  if (!body) { platform.host.openWindow('ui.claude', ...paths); return; }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.('Claude');
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  // This window, for reuseWindow (one Claude window; another open request goes to it).
  const entry = {
    pid: () => { try { return Number(win.frameElement?.closest('.window')?.getAttribute('data-pid')) || null; } catch (_) { return null; } },
    attach: () => {},
    attached: () => { try { return !!win.frameElement && win.frameElement.isConnected; } catch (_) { return false; } },
  };
  liveWindows.add(entry);
  const register = (api) => { entry.attach = api.attach; };
  const root = createRoot(container);
  root.render(<App doc={doc} win={win} props={props} initialPaths={paths} register={register} />);
  props.setWindowView?.(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = topWin.innerWidth, vh = topWin.innerHeight;
    const width = Math.min(1040, vw - 16), height = Math.min(720, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    liveWindows.delete(entry);
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.claude', run, {
  callable: true,
  icon: 'auto_awesome',
  title: 'Claude',
  description: 'Chat with Claude. It can read your files, see the desktop and search the web, and changes files or opens apps after you approve.',
  category: 'AI',
  fullScreen: false,
  // One Claude window: opening it again (with files to attach) uses the open one.
  reuseWindow: (...paths) => {
    for (const w of liveWindows) if (!w.attached()) liveWindows.delete(w);
    const w = [...liveWindows].pop();
    const pid = w && w.pid();
    if (!pid) return undefined;
    const files = paths.filter((p) => typeof p === 'string' && p);
    if (files.length) w.attach(files);
    return pid;
  },
});
