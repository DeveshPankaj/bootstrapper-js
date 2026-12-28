// YouTube Player's downloads: the engine, the relay pairing, look-ups and the list of downloads. No UI:
// main.html draws it. main.js loads this once (the first time a window asks, through the
// 'youtube-player.downloads' command), so the engine and the downloads outlive every window.
//
// The downloading happens in this browser: yt-dlp runs in Python (Pyodide) inside a worker
// (engine-worker.js + engine.py), and ffmpeg.wasm joins video and audio or makes MP3s.
// A page can't reach YouTube's servers by itself (no CORS), so a tiny relay the user runs on this
// computer (ytdl-proxy.mjs, Node 18+) passes the requests on. It reaches only YouTube's hosts.
// YouTube's player code (needed to solve its challenges) runs only in sandbox.js's opaque, network-less
// frame.

const HOME = '/home/user1';
const STATIC = '/public/mount/opt/apps/youtube-player';   // trusted copies (D1): the engine always comes from here
const ENGINE_URL = `${STATIC}/engine-worker.js`;
const PROXY_SCRIPT_URL = `${STATIC}/ytdl-proxy.mjs`;
// The one helper for every app (Node 20+): the same relay on the same port, plus the other apps' helpers.
const HELPER_SCRIPT_URL = '/public/downloads/wos-proxy/wos-proxy.mjs';
const ENGINE_PROTOCOL = 1;
const PROXY_PROTOCOL = 1;
const DATA_DIR = `${HOME}/.local/share/youtube-player`;
const RELAY_PATH = `${DATA_DIR}/relay.json`;
const SETTINGS_PATH = `${DATA_DIR}/download-settings.json`;
const LIST_PATH = `${DATA_DIR}/downloads.json`;
// Where downloads go by default: Object Storage, whose files are read from disk (any size up to MAX costs
// no memory), or, in a browser without it, the home folder.
const OBJECTS = '/mnt/objects';
const OBJECTS_FOLDER = `${OBJECTS}/youtube/videos`;
const HOME_FOLDER = `${HOME}/YouTube/Videos`;
const OLD_FOLDER = `${HOME}/Videos/YouTube`;   // 3.1's default, saved with every change: read as "the default"
const MB = 1024 * 1024;
const BIG = 300 * MB;          // into a vfs folder: asks first (the OS keeps those files in memory as well as on disk)
const FILES_MAX = 1024 * MB;   // into a vfs folder: refused, offered for this computer instead
const MAX = 2048 * MB;         // anything: the engine's WebAssembly memory can't hold more
const IDLE_MS = 5 * 60 * 1000; // the engine (Python, ~100 MB) stops this long after its last job
const INFO_TTL = 20 * 60 * 1000;
const LIST_MAX = 500;          // finished downloads kept (a playlist's worth or two: localCopy finds copies here)
const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

// ── Pure helpers ─────────────────────────────────────────────────────────────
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
const TOKEN = /^ytp_[A-Za-z0-9_-]{20,}$/;
// The line the relay prints, as { url, token }. Only this computer. wos-proxy's line
// (`http://127.0.0.1:7820#wos_…`, saved with the /ytdl path) reaches the relay under /ytdl;
// ytdl-proxy.mjs's (`http://127.0.0.1:7824#ytp_…`) is the relay itself.
function parsePairing(text) {
  const w = parseWosLine(String(text || '').replace(/\/ytdl(?=#)/, ''));
  if (w) return { url: `${w.url}/ytdl`, token: w.token, wos: true };
  const m = /^\s*(http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5}))\/?#(\S+)\s*$/.exec(String(text || ''));
  if (!m) throw new Error('Paste the whole line wos-proxy printed, like http://127.0.0.1:7820#wos_….');
  if (!TOKEN.test(m[3])) throw new Error('The pairing code in that line isn\'t complete.');
  const port = Number(m[2]);
  if (!port || port > 65535) throw new Error('That port isn\'t right.');
  return { url: m[1], token: m[3] };
}
const HOSTS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'];
let testOrigins = [];          // tests only (allowTestOrigin): a local fake video site
// A YouTube video link, cleaned; or an Error saying why not (the engine checks again).
function checkLink(text) {
  const s = String(text || '').trim();
  if (!s) return new Error('Nothing to download.');
  if (s.length > 2048) return new Error('That link is too long.');
  let u;
  try { u = new URL(/^[\w-]+:\/\//.test(s) ? s : `https://${s}`); } catch (_) { return new Error('That isn\'t a link.'); }
  if (testOrigins.includes(u.origin)) return u.toString();
  if (!/^https?:$/.test(u.protocol)) return new Error('That isn\'t a web link.');
  const host = u.hostname.toLowerCase();
  if (!HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return new Error('Only YouTube videos can be downloaded.');
  if (/^\/playlist\/?$/.test(u.pathname)) return new Error('That\'s a playlist: play one of its videos to download it.');
  u.protocol = 'https:';
  return u.toString();
}
function fmtBytes(n) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
function fmtTime(s) {
  if (s == null || !Number.isFinite(s)) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
// A file name from a video title (the engine sanitises too): no slashes, control characters or
// leading dots, at most 150 characters.
function safeName(text) {
  const s = String(text || '').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+/, '').trim().slice(0, 150).trim();
  return s || 'video';
}
// folder/name.ext, or folder/name (2).ext … if that's taken.
function uniquePath(folder, name, ext, exists) {
  const base = `${folder.replace(/\/+$/, '')}/${name}`;
  let path = `${base}.${ext}`;
  for (let i = 2; exists(path) && i < 1000; i++) path = `${base} (${i}).${ext}`;
  return path;
}
const tilde = (p) => String(p || '').replace(new RegExp(`^${HOME}(?=/|$)`), '~');
const inObjects = (p) => p === OBJECTS || String(p || '').startsWith(`${OBJECTS}/`);
const ACTIVE = new Set(['queued', 'downloading', 'processing']);
const isActive = (d) => ACTIVE.has(d.status);
// The status line of a download row.
function describe(d) {
  if (d.status === 'queued') return d.step === 'lookup' ? 'Looking up the qualities…' : 'Waiting…';
  if (d.status === 'processing') {
    const pct = d.fraction ? ` ${Math.floor(d.fraction * 100)}%` : '';
    if (d.step === 'save') return `Saving…${pct}`;
    return d.step === 'mp3' ? `Making the MP3…${pct}` : `Joining video and audio…${pct}`;
  }
  if (d.status === 'downloading') {
    const pct = d.total ? Math.min(100, Math.floor((d.bytes || 0) * 100 / d.total)) : null;
    const what = d.parts > 1 ? `Downloading ${d.partKind === 'audio' ? 'audio' : 'video'} (${d.part} of ${d.parts})` : 'Downloading';
    return [what, pct != null ? `${pct}%` : fmtBytes(d.bytes), d.speed ? `${fmtBytes(d.speed)}/s` : '', d.eta ? `${fmtTime(d.eta)} left` : ''].filter(Boolean).join(' · ');
  }
  if (d.status === 'done') {
    if (d.path) return d.missing ? `Moved or deleted · was ${tilde(d.path)}` : `Saved in ${tilde(d.path.slice(0, d.path.lastIndexOf('/')))} · ${fmtBytes(d.size)}`;
    if (d.dest === 'memory') return `${d.size > FILES_MAX ? 'Too big for Files' : 'Not saved in Files'}: save it to this computer · ${fmtBytes(d.size)}`;
    if (d.dest === 'gone') return `Wasn't saved (the page was reloaded) · ${fmtBytes(d.size)}`;
    return `Saved to this computer · ${fmtBytes(d.size)}`;
  }
  if (d.status === 'failed') return `Failed: ${d.error || 'yt-dlp stopped.'}`;
  if (d.status === 'cancelled') return 'Cancelled';
  return String(d.status || '');
}
// How far along a download is, 0–100, for its progress bar.
function percent(d) {
  if (d.status === 'done') return 100;
  if (d.status === 'processing') return Math.max(2, (d.fraction || 0) * 100);
  if (d.status !== 'downloading') return 0;
  const parts = d.parts || 1, part = Math.min(parts, d.part || 1);
  const within = d.total ? Math.min(1, (d.bytes || 0) / d.total) : 0;
  return ((part - 1) + within) * 100 / parts;
}
// The engine's state as one line.
function engineText(e) {
  if (e.phase === 'failed') return e.error;
  if (e.phase === 'off') return 'Downloader idle';
  if (e.phase === 'starting') return e.detail || 'Starting…';
  if (e.stage === 'solving') return 'Solving YouTube\'s challenge…';
  if (e.stage === 'ffmpeg') return e.detail || 'Getting ffmpeg…';
  return `yt-dlp ${e.ytdlp} · Python ${e.python}`;
}
// What "Download all" asks for: one choice for every video, each video getting the nearest it offers.
const BATCH_CHOICES = [
  { id: 'v1080', label: 'Up to 1080p', kind: 'video' },
  { id: 'v720', label: 'Up to 720p', kind: 'video' },
  { id: 'v480', label: 'Up to 480p', kind: 'video' },
  { id: 'audio', label: 'Audio', kind: 'audio' },
  { id: 'mp3', label: 'MP3', kind: 'audio' },
];
// A video's choice for a batch choice: the tallest video at or under the height (else its smallest),
// or the audio / MP3 choice itself. null when it offers nothing of that kind.
function pickChoice(choices, wanted) {
  const list = Array.isArray(choices) ? choices : [];
  const height = (/^v(\d+)$/.exec(String(wanted || '')) || [])[1];
  if (!height) return list.find((c) => c.id === wanted) || null;
  const videos = list.filter((c) => c.kind === 'video' && Number.isFinite(c.height)).sort((a, b) => b.height - a.height);
  return videos.find((c) => c.height <= Number(height)) || videos[videos.length - 1] || null;
}
const MIME = { mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', m4a: 'audio/mp4', mp3: 'audio/mpeg', opus: 'audio/ogg', ogg: 'audio/ogg' };
const choiceHeight = (choice) => Number((/^v(\d+)$/.exec(String(choice || '')) || [])[1]) || 0;
const hasJspi = () => typeof WebAssembly !== 'undefined' && (typeof WebAssembly.Suspending === 'function' || typeof WebAssembly.Function === 'function');

function create({ platform, appDir }) {
  const APP_DIR = appDir || '/opt/apps/youtube-player';
  const fs = () => platform.host.getFS();

  // ── Small vfs files ────────────────────────────────────────────────────────
  // mkdir -p (BrowserFS's mkdirSync makes one missing level at most, recursive or not).
  function mkdirp(path) {
    const f = fs();
    let at = '';
    for (const part of path.split('/').filter(Boolean)) {
      at += `/${part}`;
      if (!f.existsSync(at)) f.mkdirSync(at);
    }
  }
  function readJson(path, fallback) {
    try { return JSON.parse(fs().readFileSync(path, 'utf8')); } catch (_) { return fallback; }
  }
  function writeJson(path, value) {
    try {
      mkdirp(DATA_DIR);
      fs().writeFileSync(path, JSON.stringify(value));
    } catch (_) { /* best effort */ }
  }
  // relay.json, else (only when there's no relay.json at all) wos-proxy's shared pairing. Disconnect
  // leaves { off: true }, so a shared pairing doesn't bring the relay back.
  // relay.json, else (only when there's none) wos-proxy's shared pairing. A saved wos-proxy pairing follows
  // the shared one (every app writes it when a line is pasted, so a new code pasted anywhere reaches here).
  function getProxy() {
    const p = readJson(RELAY_PATH, null);
    const w = p && p.off ? null : readWosPairing(fs());
    const shared = w ? { url: `${w.url}/ytdl`, token: w.token, wos: true } : null;
    if (!p) return shared;
    try {
      const own = typeof p.url === 'string' && typeof p.token === 'string' ? parsePairing(`${p.url}#${p.token}`) : null;
      return own && own.wos && shared ? shared : own;
    } catch (_) { return null; }
  }
  function setProxy(p) {
    if (!p) writeJson(RELAY_PATH, { off: true });
    else writeJson(RELAY_PATH, { url: p.url, token: p.token });
    if (p && p.wos) saveWosPairing(fs(), { url: p.url.replace(/\/ytdl$/, ''), token: p.token });
    if (engine.worker) engine.worker.postMessage({ t: 'proxy', proxy: p || null });
  }
  // Object Storage (platform.host.getObjectStorage()), when this browser has it: every bucket is a folder
  // under /mnt/objects.
  function objectStore() {
    try {
      const s = platform.host.getObjectStorage && platform.host.getObjectStorage();
      return s && s.locate(OBJECTS) ? s : null;
    } catch (_) { return null; }
  }
  const defaultFolder = () => (objectStore() ? OBJECTS_FOLDER : HOME_FOLDER);
  const normalize = (p) => { try { return platform.host.pathPolicy.normalizePath(p); } catch (_) { return p; } };
  const savedFolder = (f) => (typeof f === 'string' && f.startsWith('/') ? normalize(f) : '');
  function readSettings() {
    const s = readJson(SETTINGS_PATH, {}) || {};
    let folder = savedFolder(s.folder) || defaultFolder();
    if (folder === OLD_FOLDER || (inObjects(folder) && !objectStore())) folder = defaultFolder();
    return { dest: s.dest === 'computer' ? 'computer' : 'files', folder };
  }
  // The folder is kept only when it isn't the default, so the default follows this browser.
  function writeSettings(s) {
    const folder = savedFolder(s.folder);
    writeJson(SETTINGS_PATH, { dest: s.dest === 'computer' ? 'computer' : 'files', ...(folder && folder !== defaultFolder() ? { folder } : {}) });
  }
  // Why downloads can't be saved in a folder, or ''.
  function folderProblem(folder) {
    try {
      if (platform.host.pathPolicy.isKernelOwned(folder)) return `${folder} belongs to the system. Pick a folder in your home or in Object Storage.`;
    } catch (_) { /* no policy: allowed */ }
    if (!inObjects(folder)) return '';
    const store = objectStore();
    if (!store) return 'This browser has no Object Storage. Pick a folder in your home.';
    const where = store.locate(folder);
    return where && where.bucket ? '' : 'Files can\'t go at the top of Object Storage: pick a bucket there, or a folder in one.';
  }

  // The relay's own status (GET /v1/status): { ok, status } or { ok:false, kind:'down'|'pair'|'other', error }.
  async function checkRelay(p) {
    p = p || getProxy();
    if (!p) return { ok: false, kind: 'pair', error: 'Not connected to the relay.' };
    let res;
    try { res = await fetch(`${p.url}/v1/status`, { headers: { authorization: `Bearer ${p.token}` }, cache: 'no-store' }); }
    catch (_) { return { ok: false, kind: 'down', error: `Nothing answers at ${p.url}. Is the relay running? (node wos-proxy.mjs)` }; }
    let data = null;
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    if (res.status === 401) return { ok: false, kind: 'pair', error: 'The pairing code doesn\'t match the relay. Paste the line it prints again.' };
    if (!res.ok) return { ok: false, kind: 'other', error: (data && data.error) || `The relay answered ${res.status}.` };
    if (!data || data.name !== 'wos-ytdl-proxy') return { ok: false, kind: 'other', error: 'That isn\'t YouTube Player\'s download relay.' };
    if (data.protocol !== PROXY_PROTOCOL) return { ok: false, kind: 'other', error: 'That relay is a different version: download it again from YouTube Player.' };
    return { ok: true, status: data };
  }

  // ── The engine (one worker for every window) ───────────────────────────────
  const engine = { worker: null, phase: 'off', stage: '', detail: '', ytdlp: '', python: '', error: '', solver: null, pending: new Map(), log: [], idleTimer: null, seq: 0 };
  const listeners = new Set();
  const emit = (event) => { for (const f of [...listeners]) { try { f(event); } catch (_) { listeners.delete(f); } } };
  let solverModule = null;

  function getSolver() {
    if (!engine.solver) {
      if (!solverModule) solverModule = platform.host.execString(fs().readFileSync(`${APP_DIR}/sandbox.js`, 'utf8'), `/(sw)${APP_DIR}/sandbox.js`, platform);
      engine.solver = solverModule.createSolver(platform.window.document);
    }
    return engine.solver;
  }

  function settleAll(error) {
    for (const [, job] of engine.pending) job.resolve({ ok: false, error });
    engine.pending.clear();
  }

  function stopEngine(reason) {
    clearTimeout(engine.idleTimer);
    if (engine.worker) { try { engine.worker.terminate(); } catch (_) { /* gone */ } }
    engine.worker = null;
    if (engine.solver) { engine.solver.dispose(); engine.solver = null; }
    settleAll(reason || 'The downloader stopped.');
    if (engine.phase !== 'failed') { engine.phase = 'off'; engine.stage = ''; engine.detail = ''; }
    emit({ type: 'engine' });
  }

  function onEngineMessage(e) {
    const m = e.data || {};
    switch (m.t) {
      case 'hello':
        if (m.protocol !== ENGINE_PROTOCOL) {
          engine.phase = 'failed';
          engine.error = 'The app and its engine are different versions. Update YouTube Player in App Manager, or reload the page.';
          stopEngine(engine.error);
        }
        break;
      case 'stage':
        engine.stage = String(m.stage || '');
        engine.detail = String(m.detail || '');
        emit({ type: 'engine' });
        break;
      case 'ready':
        engine.phase = 'ready';
        engine.ytdlp = String(m.ytdlp || '');
        engine.python = String(m.python || '');
        emit({ type: 'engine' });
        break;
      case 'failed':
        engine.phase = 'failed';
        engine.error = String(m.error || 'The downloader couldn\'t start.');
        stopEngine(engine.error);
        break;
      case 'progress': {
        const job = engine.pending.get(m.id);
        if (job && job.onProgress) job.onProgress(m);
        break;
      }
      case 'result': {
        const job = engine.pending.get(m.id);
        if (!job) break;
        engine.pending.delete(m.id);
        job.resolve(m);
        scheduleIdle();
        break;
      }
      case 'jsc': {
        const w = engine.worker;
        getSolver().solve(m.code).then(
          (stdout) => { if (engine.worker === w) w.postMessage({ t: 'jsc-result', id: m.id, ok: true, stdout }); },
          (err) => { if (engine.worker === w) w.postMessage({ t: 'jsc-result', id: m.id, ok: false, error: err.message }); },
        );
        break;
      }
      case 'unpaired':
        setProxy(null);
        emit({ type: 'unpaired', error: 'The relay refused the pairing code (restarted with --new-code?). Paste the line it prints again.' });
        break;
      case 'log':
        engine.log.push(`${m.level}: ${m.text}`);
        if (engine.log.length > 300) engine.log.splice(0, engine.log.length - 300);
        break;
      default:
        break;
    }
  }

  function ensureEngine() {
    clearTimeout(engine.idleTimer);
    if (engine.worker) return;
    const proxy = getProxy();
    if (!proxy || !hasJspi()) return;
    engine.phase = 'starting';
    engine.error = '';
    engine.stage = 'starting';
    engine.detail = 'Starting…';
    const w = new Worker(ENGINE_URL);
    engine.worker = w;
    w.onmessage = (e) => { if (engine.worker === w) onEngineMessage(e); };
    w.onerror = (e) => {
      if (engine.worker !== w) return;
      try { e.preventDefault(); } catch (_) { /* not cancelable */ }
      engine.phase = 'failed';
      engine.error = `The downloader stopped: ${e.message || 'worker error'}`;
      stopEngine(engine.error);
    };
    w.postMessage({ t: 'init', proxy, testOrigins });
    emit({ type: 'engine' });
    scheduleIdle();
  }

  // Sends a look-up or a download to the engine; resolves to its result message.
  function request(kind, payload, onProgress, id) {
    if (engine.phase === 'failed') { engine.phase = 'off'; engine.error = ''; }
    ensureEngine();
    if (!engine.worker) return Promise.resolve({ ok: false, error: hasJspi() ? 'Connect the relay first.' : 'This browser can\'t run the downloader (it needs Chrome or Edge 137 or newer).' });
    clearTimeout(engine.idleTimer);
    id = id || `${kind[0]}${++engine.seq}-${Date.now().toString(36)}`;
    return new Promise((resolve) => {
      engine.pending.set(id, { resolve, onProgress });
      engine.worker.postMessage({ t: kind, id, ...payload });
    });
  }

  // Python holds ~100 MB, so the engine stops a while after its last job (the player may stay open
  // for hours). The next look-up starts it again, mostly from the HTTP cache.
  function scheduleIdle() {
    clearTimeout(engine.idleTimer);
    if (!engine.worker || engine.pending.size) return;
    engine.idleTimer = setTimeout(() => {
      if (!engine.pending.size) stopEngine('Stopped while idle.');
    }, IDLE_MS);
  }

  // ── Look-ups (kept a while: reopening the panel for the same video is instant) ─
  const infos = new Map();   // url → { at, promise }
  function lookUp(url, { fresh = false } = {}) {
    const clean = checkLink(url);
    if (clean instanceof Error) return Promise.resolve({ ok: false, error: clean.message });
    const hit = infos.get(clean);
    if (hit && !fresh && Date.now() - hit.at < INFO_TTL) return hit.promise;
    const promise = request('info', { url: clean }).then(async (r) => {
      if (r.ok) return r;
      infos.delete(clean);
      if (r.cancelled) return r;
      const relay = getProxy() ? await checkRelay() : null;
      if (relay && relay.kind === 'pair') { setProxy(null); emit({ type: 'unpaired', error: relay.error }); }
      return { ok: false, error: relay && !relay.ok ? relay.error : String(r.error || 'yt-dlp couldn\'t read that video.') };
    });
    infos.set(clean, { at: Date.now(), promise });
    while (infos.size > 20) infos.delete(infos.keys().next().value);
    return promise;
  }
  // A finished look-up, if there is one (no waiting).
  const settled = new WeakMap();
  function cachedInfo(url) {
    const clean = checkLink(url);
    if (clean instanceof Error) return null;
    const hit = infos.get(clean);
    if (!hit || Date.now() - hit.at >= INFO_TTL) return null;
    return settled.get(hit.promise) || null;
  }
  const remember = (promise) => promise.then((r) => { if (r && r.ok) settled.set(promise, r); return r; });

  // ── Downloads (shared by every window; finished ones kept in downloads.json) ─
  let downloads = null;
  const cleanRow = (d) => {
    if (!d || typeof d.id !== 'string' || !/^[\w-]{1,40}$/.test(d.id) || isActive(d)) return null;
    const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    return {
      id: d.id, url: text(d.url, 2048), videoId: VIDEO_ID_RE.test(String(d.videoId)) ? d.videoId : null,
      title: text(d.title, 200), label: text(d.label, 40), choice: text(d.choice, 16), kind: d.kind === 'audio' ? 'audio' : 'video',
      status: ['done', 'failed', 'cancelled'].includes(d.status) ? d.status : 'failed', when: Number(d.when) || 0,
      dest: ['files', 'computer', 'memory', 'gone'].includes(d.dest) ? (d.dest === 'memory' ? 'gone' : d.dest) : 'files',
      path: typeof d.path === 'string' && d.path.startsWith('/') ? d.path : undefined,
      size: Number.isFinite(d.size) ? d.size : undefined, ext: text(d.ext, 8), name: text(d.name, 150), error: text(d.error, 300),
      blobUrl: null,
    };
  };
  function getDownloads() {
    if (!downloads) {
      const saved = readJson(LIST_PATH, []);
      downloads = (Array.isArray(saved) ? saved : []).map(cleanRow).filter(Boolean).slice(0, LIST_MAX);
    }
    return downloads;
  }
  function saveList() {
    writeJson(LIST_PATH, getDownloads().filter((d) => !isActive(d)).slice(0, LIST_MAX)
      .map(({ blobUrl, bytes, speed, eta, total, part, parts, partKind, fraction, step, ...rest }) => rest));
  }
  function updateDownload(id, patch) {
    downloads = getDownloads().map((d) => (d.id === id ? { ...d, ...patch } : d));
    emit({ type: 'downloads', id });
  }
  function removeDownload(id) {
    const d = getDownloads().find((x) => x.id === id);
    if (!d || isActive(d)) return;
    if (d.blobUrl) URL.revokeObjectURL(d.blobUrl);
    downloads = getDownloads().filter((x) => x.id !== id);
    saveList();
    emit({ type: 'downloads' });
  }
  function clearFinished() {
    for (const d of getDownloads()) if (!isActive(d) && d.blobUrl) URL.revokeObjectURL(d.blobUrl);
    downloads = getDownloads().filter(isActive);
    saveList();
    emit({ type: 'downloads' });
  }
  // Files that were moved or deleted since.
  function refreshMissing() {
    let changed = false;
    downloads = getDownloads().map((d) => {
      if (d.status !== 'done' || !d.path) return d;
      let missing = true;
      try { missing = !fs().existsSync(d.path); } catch (_) { /* keep */ }
      if (missing === !!d.missing) return d;
      changed = true;
      return { ...d, missing };
    });
    if (changed) emit({ type: 'downloads' });
  }

  function announce(dir) {
    try { platform.window.dispatchEvent(new platform.window.CustomEvent('vfs:changed', { detail: { path: dir } })); } catch (_) { /* no listeners */ }
  }
  // A Blob handed to the browser's own download (lands in the computer's Downloads folder).
  function saveBlob(url, filename) {
    const doc = platform.window.document;
    const a = doc.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    doc.body.appendChild(a);
    a.click();
    a.remove();
  }
  // A saved file as a Blob: read from disk as it's used in Object Storage, a copy elsewhere.
  async function openFile(path) {
    const f = fs();
    const type = MIME[path.split('.').pop()] || 'application/octet-stream';
    return typeof f.openAsBlob === 'function' ? f.openAsBlob(path, { type }) : new Blob([f.readFileSync(path)], { type });
  }
  async function saveFileToComputer(d) {
    const url = URL.createObjectURL(await openFile(d.path));
    saveBlob(url, d.path.slice(d.path.lastIndexOf('/') + 1));
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Before a download: { error } to show, { confirm } to ask, or { ok }.
  function check(choice, settings) {
    if (!choice) return { error: 'Pick a quality first.' };
    if (choice.size && choice.size > MAX) return { error: `That's about ${fmtBytes(choice.size)}: more than the browser can hold for one download (2 GB). Pick a lower quality.` };
    if (settings.dest === 'files') {
      const problem = folderProblem(settings.folder);
      if (problem) return { error: problem };
      if (inObjects(settings.folder)) return { ok: true };   // read from disk: no memory to spare
      const elsewhere = objectStore() ? 'This computer, a folder in Object Storage' : 'This computer';
      if (choice.size && choice.size > FILES_MAX) return { error: `That's about ${fmtBytes(choice.size)}: too big for ${tilde(settings.folder)}, which the OS keeps in memory. Pick ${elsewhere}, or a lower quality.` };
      if (choice.size && choice.size > BIG) return { confirm: `That's about ${fmtBytes(choice.size)}. Files in ${tilde(settings.folder)} are kept in memory as well as on disk. Save it there anyway?` };
    }
    return { ok: true };
  }

  function start(info, choiceId, settings, videoId) {
    const choice = info.choices.find((c) => c.id === choiceId);
    const verdict = check(choice, settings);
    if (verdict.error) throw new Error(verdict.error);
    const id = `d${++engine.seq}-${Date.now().toString(36)}`;
    const row = {
      id, url: info.url, videoId: VIDEO_ID_RE.test(String(videoId || info.video_id)) ? String(videoId || info.video_id) : null,
      title: info.title, label: choice.label, choice: choice.id, kind: choice.kind === 'audio' ? 'audio' : 'video',
      status: 'queued', when: Date.now(), dest: settings.dest, folder: settings.folder,
    };
    downloads = [row, ...getDownloads()];
    emit({ type: 'downloads', id });
    run(row, info, choice, { dest: settings.dest, folder: settings.folder });
    return id;
  }

  // ── Several at once ("Download all" on a playlist) ─
  // Every video gets a row at once; then one at a time: look it up, pick the nearest quality, download.
  // A row that hasn't reached the engine yet is cancelled here (waiting).
  const batchQueue = [];
  const waiting = new Set();
  let batchRunning = false;
  // A finished copy of this kind that's still there.
  function hasCopy(videoId, kind) {
    const f = fs();
    return getDownloads().some((d) => d.status === 'done' && d.path && d.videoId === videoId && d.kind === kind && !d.missing
      && (() => { try { return f.statSync(d.path).isFile(); } catch (_) { return false; } })());
  }
  // items: [{ videoId, title, url? }] in playlist order. Returns { ids, skipped }.
  function startMany(items, wanted, settings, { skipDone = true } = {}) {
    const pref = BATCH_CHOICES.find((c) => c.id === wanted);
    if (!pref) throw new Error('Pick a quality first.');
    if (settings.dest === 'files') {
      const problem = folderProblem(settings.folder);
      if (problem) throw new Error(problem);
    }
    const seen = new Set();
    const rows = [];
    let skipped = 0;
    for (const it of Array.isArray(items) ? items : []) {
      const videoId = it && VIDEO_ID_RE.test(String(it.videoId)) ? String(it.videoId) : null;
      if (!videoId || seen.has(videoId)) continue;
      seen.add(videoId);
      if (skipDone && hasCopy(videoId, pref.kind)) { skipped++; continue; }
      const url = checkLink(it.url || `https://www.youtube.com/watch?v=${videoId}`);
      if (url instanceof Error) continue;
      rows.push({
        id: `d${++engine.seq}-${Date.now().toString(36)}`, url, videoId, title: String(it.title || '').slice(0, 200) || `Video ${videoId}`,
        label: pref.label, choice: pref.id, kind: pref.kind, status: 'queued', when: Date.now(), dest: settings.dest, folder: settings.folder,
      });
    }
    if (!rows.length) return { ids: [], skipped };
    downloads = [...rows, ...getDownloads()];
    for (const row of rows) { waiting.add(row.id); batchQueue.push({ id: row.id, wanted: pref.id, settings: { dest: settings.dest, folder: settings.folder } }); }
    emit({ type: 'downloads' });
    pumpBatch();
    return { ids: rows.map((r) => r.id), skipped };
  }
  async function pumpBatch() {
    if (batchRunning) return;
    batchRunning = true;
    try {
      for (let job; (job = batchQueue.shift());) {
        const still = () => { const d = byId(job.id); return d && d.status === 'queued' ? d : null; };
        if (!still()) { waiting.delete(job.id); continue; }
        updateDownload(job.id, { step: 'lookup' });
        const info = await lookUp(still() ? still().url : '').catch((e) => ({ ok: false, error: e.message }));
        const row = still();
        if (!row) { waiting.delete(job.id); continue; }
        const fail = (error) => { waiting.delete(job.id); updateDownload(job.id, { status: 'failed', step: undefined, error }); saveList(); };
        if (!info || !info.ok) { fail((info && info.error) || 'yt-dlp couldn\'t read that video.'); continue; }
        const choice = pickChoice(info.choices, job.wanted);
        if (!choice) { fail(job.wanted === 'audio' || job.wanted === 'mp3' ? 'No audio was offered for this video.' : 'No video was offered for this video.'); continue; }
        const verdict = check(choice, job.settings);
        if (verdict.error) { fail(verdict.error); continue; }   // a confirm was answered for the whole batch
        const ready = { ...row, title: row.title.startsWith('Video ') && info.title ? info.title : row.title, url: info.url, label: choice.label, choice: choice.id, step: undefined };
        updateDownload(job.id, ready);
        waiting.delete(job.id);
        await run(ready, info, choice, job.settings);
      }
    } finally {
      batchRunning = false;
    }
  }
  function cancelAll() {
    for (const d of getDownloads()) if (isActive(d)) cancel(d.id);
  }

  async function run(row, info, choice, settings) {
    const { id } = row;
    const r = await request('download', { url: info.url, video_id: info.video_id, choice: choice.id }, (p) => {
      if (p.status === 'queued') return;
      updateDownload(id, p.status === 'processing'
        ? { status: 'processing', step: p.step, fraction: p.fraction }
        : { status: 'downloading', part: p.part, parts: p.parts, partKind: p.kind === 'audio' ? 'audio' : 'video', bytes: p.bytes, total: p.total, speed: p.speed, eta: p.eta });
    }, id);
    if (r.cancelled) { updateDownload(id, { status: 'cancelled' }); saveList(); return; }
    if (!r.ok) {
      const relay = getProxy() ? await checkRelay() : null;
      updateDownload(id, { status: 'failed', error: relay && !relay.ok ? relay.error : String(r.error || 'yt-dlp stopped.') });
      saveList();
      return;
    }
    const bytes = new Uint8Array(r.buffer);
    const ext = String(r.ext || 'mp4').replace(/[^\w]/g, '') || 'mp4';
    const name = safeName(r.name || r.title || info.title);
    const done = { status: 'done', size: bytes.byteLength, ext, name, speed: undefined, eta: undefined, step: undefined, fraction: undefined };
    const objects = inObjects(settings.folder);
    if (settings.dest === 'files' && (objects || bytes.byteLength <= FILES_MAX)) {
      try {
        let path;
        if (objects) {
          path = await saveIntoObjects(id, settings.folder, name, ext, bytes);
        } else {
          const f = fs();
          mkdirp(settings.folder);
          path = uniquePath(settings.folder, name, ext, (p) => f.existsSync(p));
          f.writeFileSync(path, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        }
        announce(settings.folder);
        updateDownload(id, { ...done, path, dest: 'files' });
        saveList();
        return;
      } catch (err) {
        if (err && err.code === 'Aborted') { updateDownload(id, { status: 'cancelled', step: undefined, fraction: undefined }); saveList(); return; }
        done.error = `Couldn't save into ${tilde(settings.folder)} (${err.message}).`;
      }
    }
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: MIME[ext] || 'application/octet-stream' }));
    if (settings.dest === 'computer') saveBlob(blobUrl, `${name}.${ext}`);
    updateDownload(id, { ...done, blobUrl, dest: settings.dest === 'computer' ? 'computer' : 'memory' });
    saveList();
  }

  // Into Object Storage: straight to disk (the bucket is made if it isn't there; folders are part of the
  // keys). Cancel stops the write.
  const saving = new Map();   // download id → AbortController
  async function saveIntoObjects(id, folder, name, ext, bytes) {
    const store = objectStore();
    const where = store && store.locate(folder);
    if (!where || !where.bucket) throw new Error(folderProblem(folder) || 'Object Storage isn\'t there');
    try { await store.headBucket(where.bucket); } catch (e) {
      if (!e || e.code !== 'NoSuchBucket') throw e;
      await store.createBucket(where.bucket).catch((e2) => { if (!e2 || e2.code !== 'BucketAlreadyExists') throw e2; });
    }
    const control = new AbortController();
    saving.set(id, control);
    updateDownload(id, { status: 'processing', step: 'save', fraction: 0 });
    try {
      for (let tries = 0; ; tries++) {
        const path = uniquePath(folder, name, ext, (p) => fs().existsSync(p));
        const at = store.locate(path);
        try {
          await store.putObject(at.bucket, at.key, bytes, {
            contentType: MIME[ext] || 'application/octet-stream', ifNoneMatch: '*', signal: control.signal,
            onProgress: (written, total) => { if (total) updateDownload(id, { fraction: written / total }); },
          });
          return path;
        } catch (e) {
          if (!e || e.code !== 'PreconditionFailed' || tries >= 3) throw e;   // taken meanwhile: the next name
        }
      }
    } finally {
      saving.delete(id);
    }
  }

  const byId = (id) => getDownloads().find((d) => d.id === id) || null;
  function cancel(id) {
    id = String(id);
    if (waiting.has(id)) {   // not with the engine yet (a batch row)
      waiting.delete(id);
      const d = byId(id);
      if (d && isActive(d)) { updateDownload(id, { status: 'cancelled', step: undefined }); saveList(); }
      return;
    }
    const writing = saving.get(id);
    if (writing) writing.abort();
    else if (engine.worker) engine.worker.postMessage({ t: 'cancel', id: String(id) });
  }
  function open(id) {
    const d = byId(id);
    if (!d || !d.path) return;
    platform.host.exec(platform, d.path);   // opens it in its viewer (D10); a video is never run
  }
  function reveal(id) {
    const d = byId(id);
    if (d && d.path) platform.host.openWindow('explorer', d.path.slice(0, d.path.lastIndexOf('/')) || '/');
  }
  async function saveToComputer(id) {
    const d = byId(id);
    if (!d) return;
    if (d.blobUrl) saveBlob(d.blobUrl, `${d.name}.${d.ext}`);
    else if (d.path) await saveFileToComputer(d);
  }

  // The downloaded copy to play in place of YouTube's player: a file that's still there, video before
  // audio, the higher quality first, then the newest. `skip`: paths that wouldn't play; `canPlay(type)`:
  // whether the browser plays that type at all.
  function localCopy(videoId, { skip = [], canPlay = () => true } = {}) {
    if (!VIDEO_ID_RE.test(String(videoId))) return null;
    const f = fs();
    const rank = (a, b) => (b.kind === 'video') - (a.kind === 'video') || choiceHeight(b.choice) - choiceHeight(a.choice) || b.when - a.when;
    const playable = (d) => { try { return !!canPlay(MIME[d.ext]); } catch (_) { return false; } };
    const found = getDownloads().filter((d) => d.status === 'done' && d.path && d.videoId === videoId && MIME[d.ext] && !skip.includes(d.path) && playable(d));
    for (const d of found.sort(rank)) {
      try {
        if (f.statSync(d.path).isFile()) return { id: d.id, path: d.path, kind: d.kind, ext: d.ext, type: MIME[d.ext], label: d.label, title: d.title };
      } catch (_) { /* moved or deleted */ }
    }
    return null;
  }

  async function pair(line) {
    let p;
    try { p = parsePairing(line); } catch (err) { return { ok: false, error: err.message }; }
    const r = await checkRelay(p);
    if (!r.ok) return r;
    setProxy(p);
    emit({ type: 'relay' });
    return r;
  }
  function unpair() {
    setProxy(null);
    infos.clear();
    stopEngine('Disconnected.');
    emit({ type: 'relay' });
  }

  // which: 'wos-proxy' (the helper for every app) or 'ytdl-proxy' (this app's relay alone).
  async function downloadRelayScript(which = 'wos-proxy') {
    const single = which === 'ytdl-proxy';
    const res = await fetch(single ? PROXY_SCRIPT_URL : HELPER_SCRIPT_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const url = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
    saveBlob(url, single ? 'ytdl-proxy.mjs' : 'wos-proxy.mjs');
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // What a window gets. Plain values and functions; the window draws everything.
  const view = (d) => { const { blobUrl, ...rest } = d; return { ...rest, hasBlob: !!blobUrl, active: isActive(d), percent: percent(d), text: describe(d) }; };
  return {
    hasJspi,
    relay: () => { const p = getProxy(); return p ? { url: p.url } : null; },
    relayCommand: (origin) => `node wos-proxy.mjs --origin ${origin}`,
    // The same without saving it first (macOS, Linux): the site's run.sh fetches and runs it.
    relayOneLiner: (origin) => `curl -fsSL ${origin}/public/run.sh | bash -s -- ${origin} wos-proxy`,
    checkRelay: () => checkRelay(),
    pair,
    unpair,
    downloadRelayScript,
    engine: () => ({ phase: engine.phase, stage: engine.stage, detail: engine.detail, ytdlp: engine.ytdlp, python: engine.python, error: engine.error, running: !!engine.worker, busy: engine.pending.size > 0, text: engineText(engine) }),
    retryEngine: () => { engine.phase = 'off'; engine.error = ''; ensureEngine(); },
    lookUp: (url, opts) => remember(lookUp(url, opts)),
    cachedInfo,
    settings: readSettings,
    setSettings: (s) => { writeSettings(s); emit({ type: 'settings' }); },
    defaultFolder,
    folderProblem,
    check,
    start,
    batchChoices: () => BATCH_CHOICES.map((c) => ({ ...c })),
    startMany,
    hasCopy,
    cancel,
    cancelAll,
    remove: removeDownload,
    clearFinished,
    open,
    reveal,
    saveToComputer,
    localCopy,
    refreshMissing,
    list: () => getDownloads().map(view),
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    fmtBytes,
    fmtTime,
    tilde,
    // Tests (window.__youtubePlayerApp.downloads in a window).
    test: {
      parsePairing, checkLink, describe, fmtBytes, fmtTime, safeName, uniquePath, pickChoice,
      allowTestOrigin(origin) {
        testOrigins = [String(new URL(origin).origin)];
        if (engine.worker) engine.worker.postMessage({ t: 'init', proxy: getProxy(), testOrigins });
      },
      log: () => engine.log.slice(),
      solve: (code, timeoutMs) => getSolver().solve(code, { timeoutMs }),
      sandbox: () => { const i = getSolver().info(); return i && { origin: i.origin, storage: i.storage }; },
      stopEngine: () => stopEngine('Stopped by a test.'),
      forgetLookUps: () => infos.clear(),
      // A finished download, as if made here (checked like a saved row).
      addDownload(row) {
        const d = cleanRow({ status: 'done', when: Date.now(), dest: 'files', ...row });
        if (!d) throw new Error('That isn\'t a download.');
        downloads = [d, ...getDownloads().filter((x) => x.id !== d.id)];
        saveList();
        emit({ type: 'downloads', id: d.id });
        return d.id;
      },
    },
  };
}

Object.assign(exports, { create, parsePairing, checkLink, describe, percent, fmtBytes, fmtTime, safeName, uniquePath, engineText, pickChoice, BATCH_CHOICES });
