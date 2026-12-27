// sandbox.js — runs YouTube's challenge solver away from the OS.
//
// yt-dlp solves YouTube's n/sig challenges by running the video's player JavaScript (YouTube's own
// code) inside its EJS solver scripts. The engine worker hands that script here (worker 'jsc'
// message) and gets back what it printed with console.log.
//
// Isolation (same pattern as Distributed Compute's task sandbox, audit NET-1):
//   - one hidden <iframe sandbox="allow-scripts"> from srcdoc: no allow-same-origin, so an opaque
//     origin with no storage, cookies, service worker, window.platform or parent DOM;
//   - its meta CSP is default-src 'none' (connect-src too: no fetch, XHR, WebSocket, beacon or
//     image loads), allowing only its own nonce'd script, eval (the solver builds functions) and
//     blob: workers;
//   - each solve runs in a fresh Worker made from the frame's own blob: URL (opaque, inherits the
//     CSP), with a timeout that terminates it; a parent-side watchdog replaces a frame that stops
//     answering;
//   - only a string comes back.
// The in-frame code is a plain string, not a serialised function, because execString runs this
// file through Babel, which may rewrite a function to use helpers that don't exist in the frame.

const START_MS = 10000;       // the frame must say hello within this long
const GRACE_MS = 5000;        // parent watchdog after the sandbox's own timer
const MAX_CODE = 8 * 1024 * 1024;
const MAX_OUT = 16 * 1024 * 1024;

const WORKER_SOURCE = `
self.onmessage = function (e) {
  var out = [];
  var log = function () { out.push(Array.prototype.map.call(arguments, String).join(' ')); };
  var quiet = function () {};
  var fakeConsole = { log: log, info: log, warn: quiet, error: quiet, debug: quiet, trace: quiet };
  try {
    new Function('console', String(e.data.code))(fakeConsole);
    self.postMessage({ ok: true, stdout: out.join('\\n') });
  } catch (err) {
    self.postMessage({ ok: false, error: String(err && err.message ? err.message : err).slice(0, 500) });
  }
};`;

const FRAME_MAIN = `(function () {
  var port = null, workerUrl = null, running = {};
  function stop(id) {
    var t = running[id];
    if (!t) return false;
    delete running[id];
    clearTimeout(t.timer);
    try { t.worker.terminate(); } catch (_) {}
    return true;
  }
  function finish(id, outcome) {
    if (!stop(id)) return;
    try { port.postMessage({ type: 'done', id: id, outcome: outcome }); }
    catch (_) { port.postMessage({ type: 'done', id: id, outcome: { ok: false, error: 'the result could not be sent back' } }); }
  }
  function onPort(e) {
    var m = e.data || {};
    if (m.type === 'kill') { stop(m.id); return; }
    if (m.type !== 'run' || typeof m.id !== 'string' || running[m.id]) return;
    var worker;
    try { worker = new Worker(workerUrl); }
    catch (err) { port.postMessage({ type: 'done', id: m.id, outcome: { ok: false, error: 'could not start the solver' } }); return; }
    var ms = Number(m.timeoutMs) || 60000;
    running[m.id] = { worker: worker, timer: setTimeout(function () { finish(m.id, { ok: false, error: 'timed out', timedOut: true }); }, ms) };
    worker.onmessage = function (ev) { finish(m.id, ev.data && typeof ev.data === 'object' ? ev.data : { ok: false, error: 'bad reply' }); };
    worker.onerror = function (ev) { try { ev.preventDefault(); } catch (_) {} finish(m.id, { ok: false, error: (ev && ev.message) || 'solver error' }); };
    worker.postMessage({ code: m.code });
  }
  addEventListener('message', function hello(e) {
    if (e.source !== parent || !e.data || e.data.type !== 'ytdl-sandbox-init' || !e.ports || !e.ports[0]) return;
    removeEventListener('message', hello);
    port = e.ports[0];
    workerUrl = URL.createObjectURL(new Blob([String(e.data.workerSource || '')], { type: 'text/javascript' }));
    port.onmessage = onPort;
    var storage = 'none';
    try { storage = typeof localStorage === 'undefined' ? 'none' : (localStorage.length, 'yes'); } catch (_) { storage = 'none'; }
    port.postMessage({ type: 'ready', origin: String(self.origin), storage: storage });
  });
  parent.postMessage({ type: 'ytdl-sandbox-loaded' }, '*');
})();`;

const token = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

function frameDocument(nonce) {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval' blob:; worker-src blob:; base-uri 'none'; form-action 'none'">`
    + `</head><body><script nonce="${nonce}">${FRAME_MAIN}</script></body></html>`;
}

// createSolver(doc) -> { solve(code, { timeoutMs }) -> Promise<string>, info(), dispose() }.
// The frame is made in `doc` on the first solve and made again if it stops answering.
function createSolver(doc, { timeoutMs = 60000 } = {}) {
  let sb = null;

  function start() {
    const iframe = doc.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.setAttribute('title', 'YouTube Player download solver sandbox');
    iframe.dataset.ytdlSandbox = '';
    iframe.style.cssText = 'position:absolute;left:-10000px;top:0;width:1px;height:1px;border:0;visibility:hidden;pointer-events:none';
    iframe.srcdoc = frameDocument(token(16));
    const channel = new MessageChannel();
    const s = { iframe, port: channel.port1, pending: new Map(), origin: null, storage: null, onMessage: null };
    s.ready = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), START_MS);
      s.port.onmessage = (e) => {
        const m = e.data || {};
        if (m.type === 'ready') { clearTimeout(timer); s.origin = String(m.origin); s.storage = String(m.storage); resolve(true); return; }
        if (m.type === 'done' && typeof m.id === 'string') { const settle = s.pending.get(m.id); if (settle) settle(m.outcome); }
      };
      // The port goes to that exact window once its own document runs (e.source can't be forged).
      s.onMessage = (e) => {
        if (e.source !== iframe.contentWindow || !e.data || e.data.type !== 'ytdl-sandbox-loaded') return;
        doc.defaultView.removeEventListener('message', s.onMessage);
        try { iframe.contentWindow.postMessage({ type: 'ytdl-sandbox-init', workerSource: WORKER_SOURCE }, '*', [channel.port2]); }
        catch (_) { clearTimeout(timer); resolve(false); }
      };
      doc.defaultView.addEventListener('message', s.onMessage);
    });
    (doc.body || doc.documentElement).appendChild(iframe);
    return s;
  }

  function discard(s, why) {
    if (sb === s) sb = null;
    try { doc.defaultView.removeEventListener('message', s.onMessage); } catch (_) { /* gone */ }
    try { s.port.close(); } catch (_) { /* gone */ }
    try { s.iframe.remove(); } catch (_) { /* gone */ }
    for (const settle of [...s.pending.values()]) settle({ ok: false, error: why });
  }

  function solve(code, opts = {}) {
    code = String(code || '');
    if (!code) return Promise.reject(new Error('Nothing to solve.'));
    if (code.length > MAX_CODE) return Promise.reject(new Error('The challenge script is too large.'));
    const ms = Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || timeoutMs));
    if (!sb) sb = start();
    const s = sb;
    const id = token(8);
    return new Promise((resolve, reject) => {
      let watchdog = null;
      s.pending.set(id, (o) => {
        if (!s.pending.has(id)) return;
        s.pending.delete(id);
        clearTimeout(watchdog);
        if (o && o.ok === true && typeof o.stdout === 'string' && o.stdout.length <= MAX_OUT) resolve(o.stdout);
        else reject(new Error(String((o && o.error) || 'The challenge solver failed.').slice(0, 500)));
      });
      s.ready.then((ok) => {
        if (!s.pending.has(id)) return;
        if (!ok) { discard(s, 'The challenge solver could not start.'); return; }
        try { s.port.postMessage({ type: 'run', id, code, timeoutMs: ms }); }
        catch (e) { s.pending.get(id)({ ok: false, error: 'The challenge could not be handed over.' }); return; }
        watchdog = setTimeout(() => { if (s.pending.has(id)) discard(s, 'The challenge solver stopped responding.'); }, ms + GRACE_MS);
      });
    });
  }

  return {
    solve,
    // For tests: what the frame reported about itself ('null' origin = opaque).
    info: () => (sb ? { origin: sb.origin, storage: sb.storage, frame: sb.iframe } : null),
    dispose() { if (sb) discard(sb, 'The solver was closed.'); },
  };
}

// `exports`, not `module.exports =`: execString hands a script `module` and `exports` as one object.
Object.assign(exports, { createSolver });
