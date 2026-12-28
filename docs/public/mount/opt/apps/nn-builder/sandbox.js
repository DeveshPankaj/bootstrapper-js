// sandbox.js — runs a Data loader node's code away from the OS.
//
// The code is the user's, or came with a network somebody else saved, so it never runs in the
// window. It gets the bytes of the files its node lists and gives back numbers; nothing else.
//
// Isolation (as YouTube Player's sandbox.js, audit NET-1):
//   - a hidden <iframe sandbox="allow-scripts"> from srcdoc: an opaque origin with no storage,
//     cookies, service worker, window.platform or parent DOM;
//   - its meta CSP is default-src 'none' (connect-src too: no fetch, XHR, WebSocket or images),
//     allowing only its own nonce'd script, eval (the class is code in a string) and blob: workers;
//   - the class runs in a Worker made from the frame's own blob: URL (opaque, inherits the CSP, and
//     can't navigate anything), one per run, ended after its time or when stopped;
//   - what comes back is checked again here: numbers in a known shape, strings, sizes capped.
// The in-frame code is plain strings, not serialised functions, because execString runs this file
// through Babel, which may rewrite a function to use helpers that don't exist in the frame.

const START_MS = 10000;        // the frame must say hello within this long
const RUN_MS = 60000;          // init() and every index(i) together
const GRACE_MS = 3000;         // parent watchdog after the sandbox's own timer
const MAX_ITEMS = 100000, MAX_VALUES = 8000000, MAX_LIST = 4096, MAX_SIDE = 64;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

// The class's world: Dataset, and a run that asks index(i) for every item.
const WORKER_SOURCE = `
var LIMITS = { items: ${MAX_ITEMS}, values: ${MAX_VALUES}, list: ${MAX_LIST}, side: ${MAX_SIDE}, logs: 60 };
var LOGS = [];
function show(v) {
  if (typeof v === 'string') return v;
  try { var s = JSON.stringify(v, function (k, x) { return typeof x === 'number' && !isFinite(x) ? String(x) : ArrayBuffer.isView(x) ? Array.from(x.subarray(0, 20)) : x; }); return s === undefined ? String(v) : s; } catch (_) { return String(v); }
}
function log() {
  if (LOGS.length >= LIMITS.logs) return;
  LOGS.push(Array.prototype.map.call(arguments, show).join(' ').slice(0, 400));
}
var fakeConsole = { log: log, info: log, warn: log, error: log, debug: log, trace: log, table: log };
function makeRandom(seed) {
  var a = (seed >>> 0) || 1;
  return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function parseCSV(text) {
  text = text.replace(/^\\uFEFF/, '');
  var head = text.slice(0, 2000).split('\\n')[0], delim = [',', ';', '\\t', '|'].sort(function (a, b) { return head.split(b).length - head.split(a).length; })[0];
  var rows = [], row = [], cell = '', quoted = false;
  for (var i = 0; i < text.length; i++) {
    var ch = text[i];
    if (quoted) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"' && !cell) quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\\n') { row.push(cell.replace(/\\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\\r$/, '')); rows.push(row); }
  rows = rows.filter(function (r) { return r.length > 1 || r[0] !== ''; });
  var names = (rows.shift() || []).map(function (n, i) { return n.trim() || 'column ' + (i + 1); });
  return rows.map(function (r) { var o = {}; names.forEach(function (n, i) { o[n] = r[i] === undefined ? '' : r[i]; }); return o; });
}
function makeDataset(files, seed) {
  var random = makeRandom(seed), byName = {}, names = files.map(function (f) { byName[f.name] = f.bytes; return f.name; });
  function bytes(name) {
    if (name === undefined) throw new Error(names.length ? 'Which file? This loader has ' + names.join(', ') : 'This loader has no files: add one under Files');
    var key = Object.prototype.hasOwnProperty.call(byName, name) ? name : String(name).split('/').pop();
    if (!Object.prototype.hasOwnProperty.call(byName, key)) throw new Error('There is no file ' + name + (names.length ? '. This loader has ' + names.join(', ') : ': add it under Files'));
    return byName[key];
  }
  return class Dataset {
    init() {}
    index() { throw new Error('Write index(i): it returns item i as { x, y }'); }
    get files() { return names.slice(); }
    bytes(name) { return new Uint8Array(bytes(name)); }
    text(name) { return new TextDecoder().decode(bytes(name)); }
    json(name) { return JSON.parse(this.text(name)); }
    csv(name) { return parseCSV(this.text(name)); }
    random() { return random(); }
    randn() { return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()); }
    randint(n) { return Math.floor(random() * n); }
  };
}
function isList(v) { return Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView)); }
function shapeOf(x, i) {
  var where = 'index(' + i + ')';
  if (typeof x === 'number' || typeof x === 'boolean') return [];
  if (!isList(x)) throw new Error(where + ' gives an x that is ' + (x === undefined ? 'missing' : x === null ? 'null' : typeof x === 'string' ? 'a string' : 'an object') + ': return a number, a list of numbers or rows of pixels');
  if (!x.length) throw new Error(where + ' gives an empty x');
  if (!isList(x[0])) { if (x.length > LIMITS.list) throw new Error('x has ' + x.length + ' numbers: ' + LIMITS.list + ' at most'); return [x.length]; }
  if (isList(x[0][0])) throw new Error('x has three dimensions: an image here is one grayscale channel, a list of rows');
  if (x.length > LIMITS.side || x[0].length > LIMITS.side) throw new Error('x is ' + x.length + '×' + x[0].length + ': images up to ' + LIMITS.side + '×' + LIMITS.side);
  return [x.length, x[0].length];
}
function number(v, i) {
  var n = typeof v === 'boolean' ? (v ? 1 : 0) : v;
  if (typeof n !== 'number' || !isFinite(n)) throw new Error('index(' + i + ') gives an x with ' + (typeof v === 'string' ? 'the text "' + v.slice(0, 20) + '"' : show(v)) + ' in it: every value must be a number');
  return n;
}
async function runLoader(job, progress) {
  LOGS = [];
  var t0 = Date.now(), Dataset = makeDataset(job.files || [], job.seed || 1), code = String(job.code || '');
  var found = [], re = /class\\s+([A-Za-z_$][\\w$]*)\\s+extends\\s+Dataset\\b/g, m;
  while ((m = re.exec(code))) found.push(m[1]);
  if (!found.length) throw new Error('Write a class: class MyData extends Dataset { init() { … } index(i) { … } }');
  new Function('Dataset', 'console', code + '\\n//# sourceURL=loader.js'); // a syntax error says so before the line added below confuses it
  var name = found[found.length - 1];
  var Made = new Function('Dataset', 'console', code + '\\n;return typeof ' + name + ' === "function" ? ' + name + ' : null;\\n//# sourceURL=loader.js')(Dataset, fakeConsole);
  if (!Made) throw new Error('The class ' + name + " isn't at the top level of the code");
  var ds = new Made();
  await ds.init();
  var len = ds.length, open = len === undefined || len === null;
  if (!open && !(typeof len === 'number' && isFinite(len) && len >= 1)) throw new Error('this.length is ' + show(len) + ': set it to the number of items');
  var want = open ? LIMITS.items : Math.min(LIMITS.items, Math.floor(len)), shape = null, size = 1, x = null, y = [], n = 0, hasY = false, told = t0;
  for (var i = 0; i < want; i++) {
    var item = ds.index(i);
    if (item && typeof item.then === 'function') item = await item;
    if (item === undefined || item === null) { if (open) break; throw new Error('index(' + i + ') returns nothing: return { x, y }'); }
    var ix, iy;
    if (Array.isArray(item)) {
      if (item.length !== 2) throw new Error('index(' + i + ') returns a list of ' + item.length + ': return { x, y } or [x, y]');
      ix = item[0]; iy = item[1];
    } else if (typeof item === 'object' && 'x' in item) { ix = item.x; iy = item.y; }
    else throw new Error('index(' + i + ') returns ' + (typeof item === 'object' ? 'an object without x' : 'a ' + typeof item) + ': return { x, y } or [x, y]');
    var s = shapeOf(ix, i);
    if (!shape) {
      shape = s; size = s.reduce(function (a, b) { return a * b; }, 1);
      want = Math.min(want, Math.floor(LIMITS.values / size));
      x = new Float32Array(size * Math.min(want, open ? 1024 : want));
      hasY = iy !== undefined && iy !== null;
    } else if (s.length !== shape.length || s.some(function (v, k) { return v !== shape[k]; })) throw new Error('index(' + i + ') gives an x of ' + (s.join('×') || 'one number') + ' where the first was ' + (shape.join('×') || 'one number') + ': every item needs the same shape');
    if ((n + 1) * size > x.length) { var more = new Float32Array(Math.min(LIMITS.values, x.length * 2)); more.set(x); x = more; }
    var o = n * size;
    if (!s.length) x[o] = number(ix, i);
    else if (s.length === 1) for (var j = 0; j < size; j++) x[o + j] = number(ix[j], i);
    else for (var r = 0; r < s[0]; r++) {
      if (!isList(ix[r]) || ix[r].length !== s[1]) throw new Error('index(' + i + ') gives rows of different lengths');
      for (var c = 0; c < s[1]; c++) x[o + r * s[1] + c] = number(ix[r][c], i);
    }
    if (hasY) {
      if (typeof iy === 'boolean') iy = String(iy);
      if (typeof iy === 'number' ? !isFinite(iy) : typeof iy !== 'string') throw new Error('index(' + i + ') gives a y that is ' + show(iy) + ': a class name or a number');
      y.push(typeof iy === 'string' ? iy.slice(0, 80) : iy);
    } else if (iy !== undefined && iy !== null) throw new Error('index(' + i + ') has a y but the first item had none');
    n++;
    if ((i & 63) === 0 && Date.now() - told > 200) { told = Date.now(); progress(n, open ? 0 : want); }
  }
  if (!n) throw new Error('index(0) returns nothing: return { x, y }');
  var buf = x.buffer.byteLength === n * size * 4 ? x.buffer : x.slice(0, n * size).buffer;
  return { ok: true, n: n, shape: shape, x: buf, y: hasY ? y : null, logs: LOGS, cut: !open && len > n ? Math.floor(len) : 0, ms: Date.now() - t0 };
}
function explain(err) {
  var text = String(err && err.message ? err.message : err).slice(0, 400), at = /loader\\.js:(\\d+)/.exec(String((err && err.stack) || ''));
  // new Function puts two lines of its own before the code.
  var line = at ? Number(at[1]) - 2 : 0;
  return { ok: false, error: (err && err.name && !/^Error$/.test(err.name) ? err.name + ': ' : '') + text, line: line > 0 ? line : 0, logs: LOGS };
}
self.onmessage = function (e) {
  runLoader(e.data, function (done, total) { self.postMessage({ progress: done, total: total }); })
    .then(function (r) { self.postMessage(r, [r.x]); }, function (err) { self.postMessage(explain(err)); });
};`;

const FRAME_MAIN = `(function () {
  var port = null, workerUrl = null, now = null;
  function finish(outcome, move) {
    if (!now) return;
    clearTimeout(now.timer);
    try { now.worker.terminate(); } catch (_) {}
    now = null;
    try { port.postMessage({ type: 'done', outcome: outcome }, move || []); }
    catch (_) { port.postMessage({ type: 'done', outcome: { ok: false, error: 'the items could not be sent back' } }); }
  }
  function onPort(e) {
    var m = e.data || {};
    if (m.type !== 'run' || now) return;
    var worker;
    try { worker = new Worker(workerUrl); }
    catch (err) { port.postMessage({ type: 'done', outcome: { ok: false, error: 'could not start' } }); return; }
    now = { worker: worker, timer: setTimeout(function () { finish({ ok: false, error: 'it took longer than ' + Math.round(m.ms / 1000) + ' seconds' }); }, m.ms) };
    worker.onmessage = function (ev) {
      var d = ev.data;
      if (d && typeof d === 'object' && typeof d.progress === 'number') { port.postMessage({ type: 'progress', done: d.progress, total: Number(d.total) || 0 }); return; }
      finish(d && typeof d === 'object' ? d : { ok: false, error: 'bad reply' }, d && d.x instanceof ArrayBuffer ? [d.x] : []);
    };
    worker.onerror = function (ev) { try { ev.preventDefault(); } catch (_) {} finish({ ok: false, error: (ev && ev.message) || 'it stopped' }); };
    worker.postMessage(m.job);
  }
  addEventListener('message', function hello(e) {
    // The app's code runs in the desktop's realm, so that is the sender: the frame's top, not the window it's in.
    if ((e.source !== parent && e.source !== top) || !e.data || e.data.type !== 'nnb-loader-init' || !e.ports || !e.ports[0]) return;
    removeEventListener('message', hello);
    port = e.ports[0];
    workerUrl = URL.createObjectURL(new Blob([String(e.data.workerSource || '')], { type: 'text/javascript' }));
    port.onmessage = onPort;
    var storage = 'none';
    try { storage = typeof localStorage === 'undefined' ? 'none' : (localStorage.length, 'yes'); } catch (_) { storage = 'none'; }
    port.postMessage({ type: 'ready', origin: String(self.origin), storage: storage });
  });
  parent.postMessage({ type: 'nnb-loader-loaded' }, '*');
})();`;

const token = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
const frameDocument = (nonce) => '<!doctype html><html><head><meta charset="utf-8">'
  + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval' blob:; worker-src blob:; base-uri 'none'; form-action 'none'">`
  + `</head><body><script nonce="${nonce}">${FRAME_MAIN}</script></body></html>`;

const logsOf = (o) => (Array.isArray(o && o.logs) ? o.logs : []).filter((l) => typeof l === 'string').slice(0, 60).map((l) => l.slice(0, 400));
// What the sandbox sent → items core.js can use, or an error with a message.
function readOutcome(o) {
  if (!o || o.ok !== true) {
    const line = o && Number.isInteger(o.line) && o.line > 0 && o.line < 1e6 ? o.line : 0;
    throw Object.assign(new Error(`${line ? `line ${line}: ` : ''}${String((o && o.error) || 'it stopped').slice(0, 500)}`), { line, logs: logsOf(o) });
  }
  const bad = () => { throw new Error('its items came back damaged'); };
  const shape = Array.isArray(o.shape) ? o.shape.slice(0, 3) : bad();
  if (shape.length > 2 || shape.some((v) => !Number.isInteger(v) || v < 1 || v > MAX_LIST)) bad();
  const size = shape.reduce((a, b) => a * b, 1);
  if (!Number.isInteger(o.n) || o.n < 1 || o.n > MAX_ITEMS || o.n * size > MAX_VALUES) bad();
  let x = null;
  try { x = new Float32Array(o.x); } catch (_) { bad(); }
  if (x.length !== o.n * size) bad();
  for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) throw new Error('x holds a number too large to use');
  let y = null;
  if (o.y != null) {
    if (!Array.isArray(o.y) || o.y.length !== o.n) bad();
    y = o.y.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' ? v.slice(0, 80) : bad()));
  }
  return { n: o.n, shape, x, y, logs: logsOf(o), cut: Number.isInteger(o.cut) ? o.cut : 0, ms: Number(o.ms) || 0 };
}

// Runs a loader once. job: { code, files: [{ name, bytes }], seed }. doc: the window's document
// (the frame lives there and goes when the run ends). → { n, shape, x, y, logs, cut, ms }.
function runLoader(doc, job, { signal, onProgress, timeoutMs = RUN_MS, onFrame } = {}) {
  const win = doc.defaultView;
  return new Promise((resolve, reject) => {
    const iframe = doc.createElement('iframe'), channel = new win.MessageChannel(), port = channel.port1;
    let settled = false, watchdog = 0, onMessage = null;
    const end = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      win.removeEventListener('message', onMessage);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { port.close(); } catch (_) { /* gone */ }
      iframe.remove();
      fn(v);
    };
    const onAbort = () => end(reject, Object.assign(new Error('Stopped'), { name: 'AbortError' }));
    if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort); }
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.setAttribute('title', 'Data loader sandbox');
    iframe.dataset.nnbLoader = '';
    iframe.style.cssText = 'position:absolute;left:-10000px;top:0;width:1px;height:1px;border:0;visibility:hidden;pointer-events:none';
    iframe.srcdoc = frameDocument(token(16));
    watchdog = setTimeout(() => end(reject, new Error('its sandbox could not start')), START_MS);
    port.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'ready') {
        if (onFrame) onFrame({ origin: String(m.origin), storage: String(m.storage) });
        clearTimeout(watchdog);
        watchdog = setTimeout(() => end(reject, new Error('it stopped answering')), timeoutMs + GRACE_MS);
        port.postMessage({ type: 'run', ms: timeoutMs, job: { code: String(job.code || ''), seed: job.seed, files: (job.files || []).map((f) => ({ name: String(f.name), bytes: f.bytes })) } });
      } else if (m.type === 'progress') { if (onProgress) onProgress(Number(m.done) || 0, Number(m.total) || 0); }
      else if (m.type === 'done') { let r; try { r = readOutcome(m.outcome); } catch (err) { end(reject, err); return; } end(resolve, r); }
    };
    // The port goes to that exact window once its own document runs (e.source can't be forged).
    onMessage = (e) => {
      if (e.source !== iframe.contentWindow || !e.data || e.data.type !== 'nnb-loader-loaded') return;
      win.removeEventListener('message', onMessage);
      try { iframe.contentWindow.postMessage({ type: 'nnb-loader-init', workerSource: WORKER_SOURCE }, '*', [channel.port2]); }
      catch (_) { end(reject, new Error('its sandbox could not start')); }
    };
    win.addEventListener('message', onMessage);
    (doc.body || doc.documentElement).appendChild(iframe);
  });
}

// `exports`, not `module.exports =`: execString hands a script `module` and `exports` as one object.
Object.assign(exports, { runLoader, readOutcome, WORKER_SOURCE, MAX_FILE_BYTES });
