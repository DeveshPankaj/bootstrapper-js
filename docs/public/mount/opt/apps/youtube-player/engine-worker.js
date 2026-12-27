/*
 * engine-worker.js: YouTube Player's download engine, in a worker. The app always starts it from the
 * static copy (/public/mount/opt/apps/youtube-player/engine-worker.js), never from the vfs.
 *
 * - Python: Pyodide 0.26.4 (SRI-checked), the yt-dlp and yt-dlp-ejs wheels (pinned, SRI-checked; the site
 *   serves them from docs/public/vendor, and PyPI, which can be very slow, is only the fallback), engine.py
 *   (the static copy next to this file).
 * - Network: yt-dlp's requests come here (wosFetch / wosRead) and go to ytdl-proxy.mjs on the user's
 *   computer, which alone can reach YouTube's servers. Python waits on them through JSPI (run_sync).
 * - YouTube's challenges: yt-dlp's solver script runs YouTube's player code, so it never runs here. It
 *   goes to the app (wosSolve → 'jsc'), which runs it in a sandboxed frame without network or storage.
 * - ffmpeg.wasm 0.13.0 (single thread, SRI-checked) joins video and audio and makes MP3s, loaded the
 *   first time it's needed.
 *
 * Messages in:  init {proxy:{url, token}, testOrigins}, proxy {proxy}, info {id, url},
 *               download {id, url, video_id, choice}, cancel {id}, jsc-result {id, ok, stdout, error}
 * Messages out: hello {protocol}, stage {stage, detail}, ready {ytdlp, python}, failed {error},
 *               result {id, ok, …}, progress {id, …}, jsc {id, code}, log {level, text, id}
 */
'use strict';

const ENGINE_PROTOCOL = 1;
const PYODIDE_JS = 'https://cdn.jsdelivr.net/npm/pyodide@0.26.4/pyodide.js';
const PYODIDE_SRI = 'sha384-i3R37b3tF+HWudsUf1VSEOY2YxwSNMqY8DQa9Z0O3xh+NkJ9o+yjcGyIi5huj+nB';
const PYODIDE_INDEX = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';
const SITE_PACKAGES = '/lib/python3.12/site-packages';
// Updating: node scripts/pin-yt-dlp.mjs --write puts the wheels in docs/public/vendor/<name>/<version>/ and
// writes this block. `url` is the site's copy, `pypi` the fallback.
const WHEELS = [
  {
    name: 'yt-dlp', version: '2026.12.12', size: 3201786,
    url: '/public/vendor/yt-dlp/2026.12.12/yt_dlp-2026.12.12-py3-none-any.whl',
    pypi: 'https://files.pythonhosted.org/packages/c8/b0/648ddb4e9c0a03af66f85e363f8034def1ca281c48e73118238e00676299/yt_dlp-2026.12.12-py3-none-any.whl',
    integrity: 'sha256-drE+VIXzSEG/EIB74RA7udjgVRwK75rtv9Do62nZ2XQ=',
  },
  {
    name: 'yt-dlp-ejs', version: '0.9.0', size: 48415,
    url: '/public/vendor/yt-dlp-ejs/0.9.0/yt_dlp_ejs-0.9.0-py3-none-any.whl',
    pypi: 'https://files.pythonhosted.org/packages/96/5b/283da7401a1450e3da44781dc95c6877ffb66769094e4cccf2a3f5443a66/yt_dlp_ejs-0.9.0-py3-none-any.whl',
    integrity: 'sha256-JmRePG74z5/h7Nmfu8VsTiVx7gDQ5AW/BCuM7u1VZZs=',
  },
];
const FFMPEG = {
  version: '0.13.0', size: 34716119,
  js: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/umd/ffmpeg-core.js',
  jsIntegrity: 'sha384-iX2gGhf9QJ+RE01yS8Zw8XHUAJZfT+D7xqjLQ/6ySEzusTgEFqq0b3TfJ1Nc+xhl',
  wasm: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/umd/ffmpeg-core.wasm',
  wasmIntegrity: 'sha384-cj5YYytQGVP1I5dy9rEeZDgb/A8/DtqCwdxNsWXVtWLXUdGvd+VjJs/AiPHTcpTd',
};
const ENGINE_PY = new URL('engine.py', self.location.href).href;
const READ_TIMEOUT_MIN = 10;

let py = null;
let readyPromise = null;
let proxy = null;
let testOrigins = [];
let ffmpeg = null;
let ffmpegPromise = null;
const queue = [];
let current = null;           // the job running: { id, kind, cancelled, controllers: Set }
const bodies = new Map();     // handle -> { reader, controller, timeout }
let nextHandle = 1;
const solves = new Map();     // id -> { resolve, reject }
let nextSolve = 1;

const post = (m, transfer) => self.postMessage(m, transfer || []);
const stage = (name, detail) => post({ t: 'stage', stage: name, detail: detail || '' });
const mb = (n) => `${Math.round(n / 1e6)} MB`;

async function fetchChecked(url, integrity, what, cache = 'default') {
  let response;
  try { response = await fetch(url, { integrity, cache }); }
  catch (e) { throw new Error(`Couldn't get ${what} (${e.message || e}). Is this computer online?`); }
  if (!response.ok) throw new Error(`Couldn't get ${what}: HTTP ${response.status}.`);
  return response;
}

// A wheel comes from the site, which serves it next to the app (fast, and the browser keeps it). PyPI's
// copy, the same bytes (one SHA-256 for both), is used only if the site's fails.
async function fetchWheel(w) {
  const what = `${w.name} ${w.version}`;
  let why;
  try {
    const response = await fetch(w.url, { integrity: w.integrity });
    if (response.ok) return response;
    why = `HTTP ${response.status}`;
  } catch (e) {
    why = e.message || String(e);   // the network, or bytes that aren't the pinned ones (an error page among them)
  }
  post({ t: 'log', level: 'warning', text: `The site's copy of ${what} failed (${why}), so it comes from PyPI.`, id: null });
  stage('ytdlp', `Getting ${what} from PyPI (${mb(w.size)})`);
  return fetchChecked(w.pypi, w.integrity, what);
}

// ── Python ───────────────────────────────────────────────────────────────────
function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      if (typeof WebAssembly.Suspending !== 'function' && typeof WebAssembly.Function !== 'function') {
        throw new Error('This browser can\'t pause WebAssembly (JSPI). Use Chrome or Edge 137 or newer.');
      }
      stage('python', 'Getting Python (about 12 MB, first time only)');
      const loader = await fetchChecked(PYODIDE_JS, PYODIDE_SRI, 'Python');
      const url = URL.createObjectURL(new Blob([await loader.text()], { type: 'text/javascript' }));
      try { importScripts(url); } finally { URL.revokeObjectURL(url); }
      py = await self.loadPyodide({ indexURL: PYODIDE_INDEX, stdout: () => {}, stderr: () => {} });
      await py.loadPackage(['ssl'], { messageCallback: () => {}, errorCallback: () => {} });
      for (const w of WHEELS) {
        stage('ytdlp', `Getting ${w.name} ${w.version} (${mb(w.size)})`);
        const r = await fetchWheel(w);
        py.unpackArchive(await r.arrayBuffer(), 'zip', { extractDir: SITE_PACKAGES });
      }
      stage('ytdlp', 'Starting yt-dlp');
      const source = await (await fetchChecked(ENGINE_PY, undefined, 'the engine', 'no-cache')).text();
      py.FS.mkdirTree('/tmp/ytdl/files');
      py.globals.set('_eng_src', source);
      py.runPython([
        'import sys as _s, types as _t',
        "_m = _t.ModuleType('wos_engine')",
        "exec(compile(_eng_src, 'engine.py', 'exec'), _m.__dict__)",
        "_s.modules['wos_engine'] = _m",
        '_eng = _m',
        'del _s, _t, _m, _eng_src',
      ].join('\n'));
      py.globals.set('_eng_tests', py.toPy(testOrigins));
      py.runPython('_eng.configure(_eng_tests)');
      const version = py.runPython('import yt_dlp.version as _v; _v.__version__');
      post({ t: 'ready', ytdlp: version, python: py.runPython('import sys; sys.version.split()[0]') });
      stage('ready', '');
    })();
    readyPromise.catch((e) => post({ t: 'failed', error: e.message || String(e) }));
  }
  return readyPromise;
}

// ── The network: called from Python (WosProxyRH) ─────────────────────────────
const cancelledError = () => new Error('WOS_CANCELLED');
function checkCancel() { if (current && current.cancelled) throw cancelledError(); }

self.wosFetch = async (method, url, headersJson, body, timeout) => {
  checkCancel();
  if (!proxy) throw new Error('The relay isn\'t connected.');
  const controller = new AbortController();
  if (current) current.controllers.add(controller);
  const timer = setTimeout(() => controller.abort(new Error('No answer in time.')), Math.max(READ_TIMEOUT_MIN, Number(timeout) || 30) * 1000);
  const headers = {
    authorization: `Bearer ${proxy.token}`,
    'x-target': url,
    'x-method': method,
    'x-headers': b64url(String(headersJson)),
    'content-type': 'application/octet-stream',
  };
  let response;
  try {
    response = await fetch(`${proxy.url}/v1/fetch`, { method: 'POST', headers, body: body ? body : undefined, signal: controller.signal, cache: 'no-store' });
  } catch (e) {
    clearTimeout(timer);
    if (current) current.controllers.delete(controller);
    if (current && current.cancelled) throw cancelledError();
    throw new Error(`The relay didn't answer (${e.message || e}). Is node ytdl-proxy.mjs still running?`);
  }
  clearTimeout(timer);
  if (response.headers.get('x-proxy-error') || !response.headers.get('x-upstream-status')) {
    let error = `The relay refused: HTTP ${response.status}`;
    try { error = (await response.json()).error || error; } catch (_) { /* not JSON */ }
    if (current) current.controllers.delete(controller);
    if (response.status === 401) post({ t: 'unpaired' });
    return JSON.stringify({ error });
  }
  const handle = nextHandle++;
  bodies.set(handle, { reader: response.body.getReader(), controller, timeout: Math.max(READ_TIMEOUT_MIN, Number(timeout) || 30) * 1000 });
  return JSON.stringify({
    status: Number(response.headers.get('x-upstream-status')),
    headers: JSON.parse(fromB64url(response.headers.get('x-upstream-headers') || 'W10')),
    handle,
  });
};

self.wosRead = async (handle) => {
  const b = bodies.get(handle);
  if (!b) return null;
  checkCancel();
  let timer;
  try {
    const { done, value } = await Promise.race([
      b.reader.read(),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error('The download stalled.')), b.timeout); }),
    ]);
    if (done) { self.wosClose(handle); return null; }
    return value;
  } catch (e) {
    self.wosClose(handle);
    if (current && current.cancelled) throw cancelledError();
    throw e;
  } finally {
    clearTimeout(timer);
  }
};

self.wosClose = (handle) => {
  const b = bodies.get(handle);
  if (!b) return;
  bodies.delete(handle);
  // cancel() rejects when the body was aborted (a cancelled download): nothing to do then.
  try { b.reader.cancel().catch(() => {}); } catch (_) { /* done */ }
  if (current) current.controllers.delete(b.controller);
};

// ── YouTube's challenges: handed to the app's sandbox ────────────────────────
self.wosSolve = (code) => new Promise((resolve, reject) => {
  const id = nextSolve++;
  solves.set(id, { resolve, reject });
  stage('solving', 'Solving YouTube\'s challenge');
  post({ t: 'jsc', id, code: String(code) });
});

self.wosProgress = (json) => { if (current) post({ t: 'progress', id: current.id, ...JSON.parse(json) }); };
self.wosLog = (level, text) => post({ t: 'log', level: String(level), text: String(text).slice(0, 2000), id: current ? current.id : null });

function b64url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(text) {
  const bin = atob(String(text).replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────
function ensureFfmpeg() {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      stage('ffmpeg', `Getting ffmpeg (${mb(FFMPEG.size)}, first time only)`);
      const [js, wasm] = await Promise.all([
        fetchChecked(FFMPEG.js, FFMPEG.jsIntegrity, 'ffmpeg').then((r) => r.text()),
        fetchChecked(FFMPEG.wasm, FFMPEG.wasmIntegrity, 'ffmpeg').then((r) => r.arrayBuffer()),
      ]);
      const jsUrl = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
      const wasmUrl = URL.createObjectURL(new Blob([wasm], { type: 'application/wasm' }));
      try { importScripts(jsUrl); } finally { URL.revokeObjectURL(jsUrl); }
      // The core finds its wasm through this hash (that's how @ffmpeg/ffmpeg passes it).
      ffmpeg = await self.createFFmpegCore({ mainScriptUrlOrBlob: `${jsUrl}#${btoa(JSON.stringify({ wasmURL: wasmUrl }))}` });
      URL.revokeObjectURL(wasmUrl);
      ffmpeg.setLogger(() => {});
    })();
    ffmpegPromise.catch(() => { ffmpegPromise = null; });
  }
  return ffmpegPromise;
}

async function runFfmpeg(args, onProgress) {
  ffmpeg.setProgress(({ progress }) => { if (onProgress && progress >= 0 && progress <= 1) onProgress(progress); });
  const lines = [];
  ffmpeg.setLogger(({ message }) => { lines.push(message); if (lines.length > 30) lines.shift(); });
  const code = await ffmpeg.exec(...args);
  ffmpeg.reset();
  ffmpeg.setLogger(() => {});
  return { code, log: lines.join('\n') };
}

function ffWrite(name, bytes) { ffmpeg.FS.writeFile(name, bytes); }
function ffTake(name) { const out = ffmpeg.FS.readFile(name); try { ffmpeg.FS.unlink(name); } catch (_) {} return out; }
function ffDrop(...names) { for (const n of names) { try { ffmpeg.FS.unlink(n); } catch (_) { /* not there */ } } }
function pyTake(path) { const out = py.FS.readFile(path); try { py.FS.unlink(path); } catch (_) {} return out; }

// Video + audio → one file: mp4 when the streams allow it (mp4 / m4a usually), else mkv.
async function join(video, audio, id) {
  await ensureFfmpeg();
  const v = `v.${video.ext}`, a = `a.${audio.ext}`;
  ffWrite(v, pyTake(video.path));
  ffWrite(a, pyTake(audio.path));
  try {
    for (const ext of ['mp4', 'mkv']) {
      stage('joining', 'Joining video and audio');
      post({ t: 'progress', id, status: 'processing', step: 'join', fraction: 0 });
      const extra = ext === 'mp4' ? ['-movflags', '+faststart'] : [];
      const { code, log } = await runFfmpeg(['-i', v, '-i', a, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', ...extra, `out.${ext}`],
        (f) => post({ t: 'progress', id, status: 'processing', step: 'join', fraction: f }));
      if (code === 0) return { ext, bytes: ffTake(`out.${ext}`) };
      ffDrop(`out.${ext}`);
      if (ext === 'mkv') throw new Error(`ffmpeg couldn't join them: ${log.split('\n').slice(-2).join(' ').slice(0, 300)}`);
    }
  } finally {
    ffDrop(v, a);
  }
  throw new Error('ffmpeg couldn\'t join them.');
}

async function toMp3(file, id) {
  await ensureFfmpeg();
  const input = `in.${file.ext}`;
  ffWrite(input, pyTake(file.path));
  try {
    stage('converting', 'Making the MP3');
    post({ t: 'progress', id, status: 'processing', step: 'mp3', fraction: 0 });
    const { code, log } = await runFfmpeg(['-i', input, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3'],
      (f) => post({ t: 'progress', id, status: 'processing', step: 'mp3', fraction: f }));
    if (code !== 0) { ffDrop('out.mp3'); throw new Error(`ffmpeg couldn't make the MP3: ${log.split('\n').slice(-2).join(' ').slice(0, 300)}`); }
    return { ext: 'mp3', bytes: ffTake('out.mp3') };
  } finally {
    ffDrop(input);
  }
}

// ── Jobs: one at a time; look-ups go before waiting downloads ────────────────
function enqueue(job) {
  if (job.kind === 'info') {
    const at = queue.findIndex((j) => j.kind !== 'info');
    if (at < 0) queue.push(job); else queue.splice(at, 0, job);
  } else {
    queue.push(job);
  }
  if (job.kind === 'download') post({ t: 'progress', id: job.id, status: current ? 'queued' : 'starting' });
  pump();
}

async function pump() {
  if (current || !queue.length) return;
  current = { ...queue.shift(), cancelled: false, controllers: new Set() };
  const job = current;
  try {
    await ensureReady();
    if (job.cancelled) throw cancelledError();
    if (job.kind === 'info') {
      py.globals.set('_eng_arg', job.url);
      const r = JSON.parse(await py.runPythonAsync('_eng.info(_eng_arg)'));
      post({ t: 'result', ...r, video_id: r.id, id: job.id });
    } else {
      py.globals.set('_eng_arg', JSON.stringify({ url: job.url, video_id: job.video_id, choice: job.choice }));
      const r = JSON.parse(await py.runPythonAsync('_eng.download(_eng_arg)'));
      if (!r.ok) { post({ t: 'result', ...r, id: job.id }); return; }
      let out;
      if (job.choice === 'mp3') out = await toMp3(r.files[0], job.id);
      else if (r.files.length === 2) {
        const video = r.files.find((f) => f.kind !== 'audio') || r.files[0];
        const audio = r.files.find((f) => f !== video);
        out = await join(video, audio, job.id);
      } else {
        out = { ext: r.files[0].ext, bytes: pyTake(r.files[0].path) };
      }
      if (job.cancelled) throw cancelledError();
      const buffer = out.bytes.buffer.byteLength === out.bytes.byteLength ? out.bytes.buffer : out.bytes.slice().buffer;
      post({ t: 'result', id: job.id, ok: true, title: r.title, name: r.name, ext: out.ext, size: buffer.byteLength, buffer }, [buffer]);
    }
  } catch (e) {
    const cancelled = job.cancelled || /WOS_CANCELLED/.test(String(e && e.message));
    post({ t: 'result', id: job.id, ok: false, cancelled, error: cancelled ? null : (e && e.message) || String(e) });
  } finally {
    current = null;
    try { if (py) py.runPython('_eng._wipe()'); } catch (_) { /* engine not loaded */ }
    stage(queue.length ? 'busy' : 'ready', '');
    pump();
  }
}

self.onmessage = (e) => {
  const m = e.data || {};
  switch (m.t) {
    case 'init':
      proxy = m.proxy || null;
      testOrigins = Array.isArray(m.testOrigins) ? m.testOrigins.map(String) : [];
      post({ t: 'hello', protocol: ENGINE_PROTOCOL, ytdlp: WHEELS[0].version });
      // Sent again (tests allowing a local site): apply it if the engine is already up.
      try { if (py && py.globals.get('_eng')) { py.globals.set('_eng_tests', py.toPy(testOrigins)); py.runPython('_eng.configure(_eng_tests)'); } } catch (_) { /* not loaded yet */ }
      ensureReady().catch(() => {});
      break;
    case 'proxy':
      proxy = m.proxy || null;
      break;
    case 'info':
    case 'download':
      enqueue({ id: String(m.id), kind: m.t, url: String(m.url || ''), video_id: m.video_id ? String(m.video_id) : null, choice: m.choice ? String(m.choice) : null });
      break;
    case 'cancel': {
      const id = String(m.id);
      if (current && current.id === id) {
        current.cancelled = true;
        for (const c of current.controllers) { try { c.abort(); } catch (_) { /* done */ } }
        for (const [, s] of solves) s.reject(cancelledError());
        solves.clear();
      } else {
        const at = queue.findIndex((j) => j.id === id);
        if (at >= 0) { queue.splice(at, 1); post({ t: 'result', id, ok: false, cancelled: true }); }
      }
      break;
    }
    case 'jsc-result': {
      const s = solves.get(m.id);
      if (!s) break;
      solves.delete(m.id);
      if (m.ok) s.resolve(String(m.stdout || '')); else s.reject(new Error(String(m.error || 'The challenge solver failed.')));
      stage(current ? 'busy' : 'ready', '');
      break;
    }
    default:
      break;
  }
};
