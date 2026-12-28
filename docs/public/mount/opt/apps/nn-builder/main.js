// Neural Network Builder (ui.nn-builder): build a network one neuron at a time on a canvas and
// watch it learn.
//   - Nodes: dataset inputs, neurons (any activation, trainable and gated ones included, and
//     a function per incoming edge), conv neurons (a k×k kernel per input map, so k×k×C), pooling,
//     formula nodes whose unknown names are learned, the output, graphs and notes.
//   - Edges are drawn by dragging from a node's right port. Edge width shows its weight; edges
//     that learn a function show it, and kernel and weight-map edges show their pixels.
//   - Graph nodes plot whatever is connected to them, each connection in its own color: lines
//     for regression, decision maps for classification, feature maps for images.
//   - Loops: an edge back to an earlier node is a loop edge (dashed), which carries the value of
//     the pass before; a gate in a loop decides, per sample, whether it runs again.
//   - Sequences: embedding, self-attention, dense, layer norm and add nodes make a transformer
//     that learns text one character at a time, and writes some (Generate).
//   - Data: 1-D regression, 2-D classification, images (built-in, Keras MNIST and Fashion-MNIST
//     downloads, or a folder of the user's images), tables (built-in, California housing, or a
//     CSV / TSV / JSON / Excel / NumPy / SQLite file), text (built-in, or any text file), and code:
//     a Data loader node, a class with init() and index(i) written in the window.
//   - Try it: the network's answer for typed values or for any picture, resized to what it reads
//     (a Resize node does it inside the network).
//   - Latent spaces: the values of the connected nodes for many samples, drawn as they are up to
//     three numbers and by PCA in 3-D past that, live.
//   - Training: SGD, momentum or Adam, L1/L2, gradient clipping. Examples, undo, Save / Open
//     (.nn.json), hot exit.
// The math lives in core.js (autodiff, activations, formulas, datasets, file parsers, compiler,
// trainer), loaded once with execString. sandbox.js runs a Data loader's code.
// SECURITY: a Data loader's code may come with somebody else's network, so it only ever runs in
// sandbox.js's frame (opaque origin, no network, no storage, a Worker with a time limit), which gets
// the bytes of the files its node lists and gives back numbers and names, checked here. Formulas are parsed by core.js into whitelisted tensor ops, never evaluated as
// code. Opened files go through core.readGraph (checked fields, capped sizes). Datasets are data:
// downloads come only from core.REMOTE's pinned URLs and must match their sha256, and the user's
// files are parsed by core.js (no code, no HTML). All text from a network or a dataset (labels,
// notes, formulas, column names, generated text) is rendered as React text.
// Tests: testing/unit/nn-builder.test.ts, testing/scripts/test-nn-builder.mjs, test-nn-own-data.mjs
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo, useLayoutEffect, useCallback } = React;
const fs = platform.host.getFS();
const APP_DIR = platform._appDir || '/opt/apps/nn-builder';

const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/nn-builder`;
const STATE_PATH = `${DATA_DIR}/state.json`;
const FILE_EXTS = ['.json'];
const MAX_FILE = 8 * 1024 * 1024;
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const LRS = [0.0001, 0.0003, 0.001, 0.003, 0.01, 0.02, 0.03, 0.05, 0.1, 0.3, 1, 3];
const BATCHES = [1, 4, 8, 10, 16, 32, 64, 128];
const REG_RATES = [0.0001, 0.0003, 0.001, 0.003, 0.01, 0.03, 0.1];
const CLIPS = [0, 1, 5, 20];
const SPEEDS = [{ steps: 1, label: 'Slow' }, { steps: 3, label: 'Normal' }, { steps: 10, label: 'Fast' }, { steps: 40, label: 'Fastest' }];
const PLOT_HEAD = 30;
const IMAGE_SAMPLES = [500, 1000, 3000, 6000, 10000, 20000];
const GEN_LENGTHS = [5, 20, 60, 120, 240];
const TEMPERATURES = [{ value: 0, label: 'Most likely' }, { value: 0.5, label: '0.5 · careful' }, { value: 0.8, label: '0.8' }, { value: 1, label: '1 · as learned' }, { value: 1.5, label: '1.5 · wild' }];
const SQLITE_EXTS = ['.db', '.sqlite', '.sqlite3', '.db3'];
const TABLE_EXTS = ['.csv', '.tsv', '.txt', '.json', '.xlsx', '.npz', ...SQLITE_EXTS];
const PICTURE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif'];
const MAX_PICTURE = 32 * 1024 * 1024, PICTURE_SIDE = 192;
// sql.js 1.10.3 (SQLite as WebAssembly), both files checked: the script by SRI, the .wasm by size and sha256.
const SQLJS = {
  js: 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.js',
  sri: 'sha384-8D3Rsfo535FqoC1pHCCQMrNf75UgzyoG/HQm9zOzITRrz3QKzecc2E7JXKGCXoWu',
  wasm: { url: 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.wasm', size: 655300, sha256: 'd7e61b828523001f26ce0b3f88dabcf6c12e5e6edf80eb4f08b26ac7b946ff88' },
};
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const MAX_DATA_FILE = 256 * 1024 * 1024, MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_FOLDER_IMAGES = 5000, MAX_FOLDER_CLASSES = 20, FOLDER_SIDE = 28;

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const errMsg = (e) => (e && e.message) || String(e);
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
const norm = (p) => { try { return platform.host.pathPolicy.normalizePath(p); } catch (_) { return p; } };
const announce = (path) => { try { platform.window.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path } })); } catch (_) { /* no listeners */ } };
const mkdirp = (dir) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
const fmtNum = (v) => {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e4 || a < 1e-3)) return v.toExponential(2);
  return String(+v.toFixed(a >= 100 ? 1 : 4));
};
const fmtLoss = (v) => (Number.isFinite(v) ? (v >= 100 ? v.toFixed(0) : v.toPrecision(3)) : '—');
const fmtPct = (v) => (Number.isFinite(v) ? `${Math.round(v * 1000) / 10}%` : '—');
const signed = (v, first) => { const s = fmtNum(Math.abs(v)); return first ? (v < 0 ? `−${s}` : s) : (v < 0 ? ` − ${s}` : ` + ${s}`); };

let coreMod = null;
const core = () => {
  if (!coreMod) coreMod = platform.host.execString(fs.readFileSync(`${APP_DIR}/core.js`, 'utf8'), `/(sw)${APP_DIR}/core.js`, platform);
  return coreMod;
};

let sandboxMod = null;
const sandbox = () => {
  if (!sandboxMod) sandboxMod = platform.host.execString(fs.readFileSync(`${APP_DIR}/sandbox.js`, 'utf8'), `/(sw)${APP_DIR}/sandbox.js`, platform);
  return sandboxMod;
};

// ── The interface for other apps (nn.api; api.js) ────────────────────────────────────────────
// One instance for the desktop, loaded the first time an app asks. Every app's models live in
// it, so a builder window can show one that an app is using (the nn-model:<id> argument).
// fit() hands the page back between slices with a task, not a timer: no 4 ms clamp, and no
// throttling in a background tab.
let yieldPort = null;
const yieldQueue = [];
const yieldTask = () => new Promise((resolve) => {
  if (!yieldPort) {
    const ch = new platform.window.MessageChannel();
    ch.port1.onmessage = () => { const next = yieldQueue.shift(); if (next) next(); };
    yieldPort = ch.port2;
  }
  yieldQueue.push(resolve);
  yieldPort.postMessage(0);
});
let apiMod = null;
const nnApi = () => {
  if (!apiMod) {
    const mod = platform.host.execString(fs.readFileSync(`${APP_DIR}/api.js`, 'utf8'), `/(sw)${APP_DIR}/api.js`, platform);
    apiMod = mod.createApi(core(), {
      fs, pathPolicy: platform.host.pathPolicy, announce, now: () => performance.now(), yieldTask,
      show: (model) => platform.host.openWindow('ui.nn-builder', `nn-model:${model.id}`),
      readTable: async (path, table) => {
        if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('readTable: give an absolute path, such as /home/user1/data.csv');
        const src = await loadFile(platform.window, core(), 'table', norm(path), null, () => {}, table);
        if (src.problem) throw new Error(src.problem);
        return src;
      },
    });
  }
  return apiMod;
};
// A file saved from an app's model (api.js toJSON): its data is the app's, not a dataset.
const isAppModel = (j) => !!(j && typeof j === 'object' && j.model && typeof j.model === 'object' && j.model.schema && j.data && j.data.dataset === 'app');
const fileSlug = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'network';
const openNewWindow = (...args) => (platform.host.openNewWindow ? platform.host.openNewWindow('ui.nn-builder', ...args) : platform.host.openWindow('ui.nn-builder', ...args));

// ── Colors ───────────────────────────────────────────────────────────────────────────────────
// Diverging (orange < 0 < blue, gray in the middle) for values; class 0 orange, class 1 blue to
// match; connections to a graph take SERIES colors in order.
const NEG = [240, 140, 46], POS = [61, 139, 253];
const SERIES = ['#3d8bfd', '#f08c2e', '#2fbf71', '#d65db1', '#d9b52c', '#8b7cf6', '#ef5b5b', '#36bcd0'];
const CLASS_RGB = [[240, 140, 46], [61, 139, 253], [47, 191, 113], [214, 93, 177], [217, 181, 44], [139, 124, 246], [239, 91, 91], [54, 188, 208]];
const rgb = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const theme = (doc) => (doc.documentElement.getAttribute('data-appearance') === 'light'
  ? { light: true, text: 'rgba(0,0,0,0.85)', text2: 'rgba(0,0,0,0.55)', text3: 'rgba(0,0,0,0.32)', grid: 'rgba(0,0,0,0.08)', axis: 'rgba(0,0,0,0.22)', bg: 'rgba(255,255,255,0.72)', mid: [236, 237, 241], ink: [28, 28, 32], ring: 'rgba(255,255,255,0.95)', edge: 'rgba(0,0,0,0.3)' }
  : { light: false, text: 'rgba(255,255,255,0.92)', text2: 'rgba(255,255,255,0.6)', text3: 'rgba(255,255,255,0.36)', grid: 'rgba(255,255,255,0.07)', axis: 'rgba(255,255,255,0.22)', bg: 'rgba(0,0,0,0.3)', mid: [54, 57, 64], ink: [244, 244, 246], ring: 'rgba(18,18,22,0.92)', edge: 'rgba(255,255,255,0.32)' });
const divColor = (v, th) => mix(th.mid, v < 0 ? NEG : POS, Math.min(1, Math.abs(v)));

// ── Canvas helpers ───────────────────────────────────────────────────────────────────────────
function prep(canvas, w, h) {
  const dpr = Math.min(2, canvas.ownerDocument.defaultView.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}
const offscreens = new WeakMap();
function blit(g, w, h, pixel, dx, dy, dw, dh, smooth) {
  const doc = g.canvas.ownerDocument;
  let m = offscreens.get(doc);
  if (!m) offscreens.set(doc, (m = new Map()));
  let c = m.get(`${w}x${h}`);
  if (!c) { c = doc.createElement('canvas'); c.width = w; c.height = h; m.set(`${w}x${h}`, c); }
  const cx = c.getContext('2d'), img = cx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) { const p = pixel(i); img.data[i * 4] = p[0]; img.data[i * 4 + 1] = p[1]; img.data[i * 4 + 2] = p[2]; img.data[i * 4 + 3] = 255; }
  cx.putImageData(img, 0, 0);
  g.imageSmoothingEnabled = !!smooth;
  g.drawImage(c, dx, dy, dw, dh);
}
const roundRect = (g, x, y, w, h, r) => { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); };
const at = (t, i) => (t.size === 1 ? t.data[0] : t.data[i]);
function rangeOf(t) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < t.size; i++) { const v = t.data[i]; if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  if (lo === Infinity) { lo = -1; hi = 1; }
  return { lo, hi, abs: Math.max(Math.abs(lo), Math.abs(hi), 1e-9) };
}
const niceTicks = (lo, hi, n = 4) => {
  const span = hi - lo || 1, step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.abs(v) < 1e-12 ? 0 : v);
  return out;
};
const tickLabel = (v) => String(+v.toFixed(3));

// The color of a node's value at sample i of the viz batch, for heatmaps.
function valueColor(env, id, i) {
  const { viz, th } = env, t = viz.outs.get(id);
  if (id === env.outputId) {
    if (env.outputLoss === 'bce') return divColor((at(t, i) - 0.5) * 2, th);
    if (env.outputLoss === 'softmax') {
      const p = viz.probs[i], k = p.indexOf(Math.max(...p)), conf = (p[k] - 1 / p.length) / (1 - 1 / p.length);
      return mix(th.mid, CLASS_RGB[k % CLASS_RGB.length], clamp(conf, 0, 1));
    }
  }
  return divColor(at(t, i) / viz.ranges.get(id).abs, th);
}

// ── Drawing: node thumbnails ─────────────────────────────────────────────────────────────────
function drawThumb(canvas, node, env, size = 64) {
  const w = size, h = size, g = prep(canvas, w, h), th = env.th;
  g.fillStyle = th.bg; roundRect(g, 0, 0, w, h, 8); g.fill();
  const viz = env.viz;
  if (!viz || !viz.outs.has(node.id)) {
    g.strokeStyle = th.text3; g.setLineDash([3, 3]); roundRect(g, 3.5, 3.5, w - 7, h - 7, 6); g.stroke(); g.setLineDash([]);
    return;
  }
  const t = viz.outs.get(node.id), inf = env.info && env.info.get(node.id), kind = inf ? inf.kind : null;
  const passes = viz.passes && viz.passes.get(node.id);
  g.save(); roundRect(g, 0, 0, w, h, 8); g.clip();
  if (passes && (viz.kind === '1d' || viz.kind === '2d')) drawPasses(g, w, h, node.id, passes, env);
  else if (kind === 'tokens') drawChars(g, w, h, env, false);
  else if (node.id === env.outputId && env.outputLoss === 'seq') drawChars(g, w, h, env, true);
  else if (kind === 'seq') drawSeqMap(g, t, env.sample, 0, 0, w, h, env);
  else if (viz.kind === '1d') drawCurveThumb(g, w, h, node, env);
  else if (viz.kind === '2d') {
    const res = viz.batch.res;
    blit(g, res, res, (i) => valueColor(env, node.id, i), 0, 0, w, h, true);
  } else if (t.shape.length === 3) {
    const picture = viz.kind === 'image' && (node.type === 'input' || node.type === 'loader' || (node.type === 'resize' && (({ lo, hi }) => lo >= 0 && hi <= 1.0001)(rangeOf(t))));
    drawMap(g, t, env.sample, 0, 0, w, h, env, picture, viz.batch.single ? viz.ranges.get(node.id) : null);
  } else drawNumber(g, node.id, env, 0, 0, w, h);
  g.restore();
}

// A node that gives one number per sample of a table or an image dataset.
function drawNumber(g, id, env, x, y, w, h) {
  const { viz, data } = env, b = viz.batch;
  if (b.single && !(id === env.outputId && env.outputLoss !== 'mse')) drawOne(g, id, env, x, y, w, h);
  else if (!b.single && !b.y && !b.labels) drawSeries(g, id, env, x, y, w, h);
  else if (!b.single && data.task === 'regression') tableScatter(g, id, env, x, y, w, h, {});
  else drawClassBars(g, id, env, x, y, w, h);
}

// The value a node has for the picture being tried, as a bar on the scale its values had before.
function drawOne(g, id, env, x, y, w, h) {
  const { viz, data, th } = env, v = at(viz.outs.get(id), 0), abs = Math.max(viz.ranges.get(id).abs, Math.abs(v)), sc = id === env.outputId && data.yScale;
  g.strokeStyle = th.axis; g.lineWidth = 1; g.beginPath(); g.moveTo(x + w / 2, y + h / 2 - 12); g.lineTo(x + w / 2, y + h / 2 + 2); g.stroke();
  const len = (w / 2 - 5) * Math.min(1, Math.abs(v) / abs);
  g.fillStyle = rgb(v < 0 ? NEG : POS); g.fillRect(v < 0 ? x + w / 2 - len : x + w / 2, y + h / 2 - 10, Math.max(1, len), 10);
  g.fillStyle = th.text; g.font = `10px ${MONO}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(fmtNum(sc ? v * sc.sd + sc.mean : v), x + w / 2, y + h / 2 + 13);
  g.textAlign = 'left';
}

// How many passes a loop ran for each point (a gate in the loop): gray for one, blue for the most.
function drawPasses(g, w, h, id, passes, env) {
  const { viz, th } = env, lp = (viz.loops || []).find((l) => l.nodes.includes(id));
  const max = Math.max(2, lp ? lp.max : rangeOf(passes).hi), col = (p) => mix(th.mid, POS, clamp((p - 1) / (max - 1), 0, 1));
  if (viz.kind === '2d') { const res = viz.batch.res; blit(g, res, res, (i) => col(at(passes, i)), 0, 0, w, h, true); return; }
  const xs = viz.batch.xs, Y = (p) => h - 6 - ((p - 1) / (max - 1)) * (h - 12);
  g.strokeStyle = th.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(0, Y(1)); g.lineTo(w, Y(1)); g.stroke();
  g.strokeStyle = rgb(POS); g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
  for (let i = 0; i < xs.length; i++) { const x = (i / (xs.length - 1)) * w; if (i) g.lineTo(x, Y(at(passes, i))); else g.moveTo(x, Y(at(passes, i))); }
  g.stroke();
}

// A text sample's characters, wrapped into a square. With `predicted`, the network's guess for
// each next character, on blue where it gave the true one a high chance and orange where low.
function drawChars(g, w, h, env, predicted) {
  const { viz, data, th } = env, s = clamp(env.sample, 0, viz.batch.B - 1), L = viz.batch.L || data.T, V = data.vocab.length;
  const tok = viz.batch.feature('tokens'), pred = predicted ? viz.outs.get(env.outputId) : null, tg = viz.batch.targets;
  const cols = Math.ceil(Math.sqrt(L)), rows = Math.ceil(L / cols), cw = (w - 6) / cols, ch = (h - 6) / rows;
  g.font = `${Math.max(6, Math.min(cw, ch) * 0.85)}px ${MONO}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let t = 0; t < L; t++) {
    const x = 3 + (t % cols) * cw, y = 3 + Math.floor(t / cols) * ch, r = s * L + t;
    let id = tok.data[r];
    if (pred) {
      id = pred.data[r];
      const target = tg ? tg[r] : -1;
      if (target >= 0 && viz.probs) {
        const p = viz.probs[r * V + target];
        g.fillStyle = rgb(mix(th.mid, p >= 0.5 ? POS : NEG, Math.abs(p - 0.5) * 2));
        g.fillRect(x + 0.5, y + 0.5, cw - 1, ch - 1);
      }
      g.fillStyle = target >= 0 ? th.text : th.text3;
    } else g.fillStyle = th.text;
    g.fillText(data.classNames[id] || '', x + cw / 2, y + ch / 2 + 0.5);
  }
  g.textAlign = 'left';
}

// One sample of a sequence, [positions × features]: a row per position.
function drawSeqMap(g, t, s, x, y, w, h, env) {
  const [B, L, D] = t.shape, o = clamp(s, 0, B - 1) * L * D, th = env.th;
  let abs = 1e-9;
  for (let i = 0; i < L * D; i++) abs = Math.max(abs, Math.abs(t.data[o + i]));
  blit(g, D, L, (i) => divColor(t.data[o + i] / abs, th), x, y, w, h, false);
}

// A table's rows: the true target along x, the node's value up y (in the target's units for the
// output, with the diagonal where a perfect prediction would sit).
function tableScatter(g, id, env, x, y, w, h, opts) {
  const { viz, data, th } = env, t = viz.outs.get(id), n = viz.batch.B, sc = data.yScale || { mean: 0, sd: 1 };
  const isOut = id === env.outputId, un = (v) => v * sc.sd + sc.mean;
  const px = Array.from(viz.batch.y || [], un), py = Array.from({ length: n }, (_, i) => (isOut ? un(at(t, i)) : at(t, i)));
  const span = (a) => { let lo = Infinity, hi = -Infinity; for (const v of a) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } if (lo === Infinity) { lo = -1; hi = 1; } if (hi - lo < 1e-9) { lo -= 1; hi += 1; } const p = (hi - lo) * 0.06; return [lo - p, hi + p]; };
  let [x0, x1] = span(px), [y0, y1] = span(py);
  if (isOut) { x0 = y0 = Math.min(x0, y0); x1 = y1 = Math.max(x1, y1); }
  // Test rows are dots. A table with few test rows shows its training rows too (plotRows), as
  // rings under them, since the network has seen those; a graph then gets a legend strip on top.
  const nTest = Math.min(n, viz.batch.nTest == null ? n : viz.batch.nTest), legend = opts.axes && nTest < n;
  const L = opts.axes ? 44 : 4, R = opts.axes ? 10 : 4, T = legend ? 24 : opts.axes ? 8 : 4, B = opts.axes ? 30 : 4;
  const X = (v) => x + L + ((v - x0) / (x1 - x0)) * (w - L - R), Y = (v) => y + T + (1 - (v - y0) / (y1 - y0)) * (h - T - B);
  if (opts.axes) {
    axes(g, X, Y, x0, x1, y0, y1, niceTicks(x0, x1, 4), niceTicks(y0, y1, 4), th);
    g.fillStyle = th.text3; g.font = `10px ${FONT}`; g.textBaseline = 'alphabetic'; g.textAlign = 'center';
    g.fillText(`true ${data.target}`, x + L + (w - L - R) / 2, y + h - 2); g.textAlign = 'left';
  }
  if (isOut) { g.strokeStyle = th.axis; g.lineWidth = 1; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(X(x0), Y(x0)); g.lineTo(X(x1), Y(x1)); g.stroke(); g.setLineDash([]); }
  const r = opts.axes ? 2.4 : 1.4, ok = (i) => Number.isFinite(px[i]) && Number.isFinite(py[i]);
  g.strokeStyle = rgb(POS, 0.7); g.lineWidth = 1;
  for (let i = nTest; i < n; i++) if (ok(i)) { g.beginPath(); g.arc(X(px[i]), Y(py[i]), r + 0.6, 0, 7); g.stroke(); }
  g.fillStyle = rgb(POS, 0.75);
  for (let i = 0; i < nTest; i++) if (ok(i)) { g.beginPath(); g.arc(X(px[i]), Y(py[i]), r, 0, 7); g.fill(); }
  if (legend) {
    const lx = x + L + 4, ly = y + 9, a = `test rows (${nTest})`;
    g.font = `10px ${FONT}`; g.textBaseline = 'middle'; g.textAlign = 'left';
    g.beginPath(); g.arc(lx, ly, r, 0, 7); g.fill();
    g.fillStyle = th.text3; g.fillText(a, lx + 7, ly);
    const bx = lx + 7 + g.measureText(a).width + 14;
    g.beginPath(); g.arc(bx, ly, r + 0.6, 0, 7); g.stroke();
    g.fillText(`training rows (${n - nTest})`, bx + 7, ly);
  }
}

// True class (rows) against predicted class (columns) over the plotted rows.
function confusion(g, env, x, y, w, h) {
  const { viz, data, th } = env, k = data.classes, labels = viz.batch.labels, pred = viz.outs.get(env.outputId);
  if (!labels || !pred) return;
  const m = Array.from({ length: k }, () => new Float64Array(k));
  for (let i = 0; i < viz.batch.B; i++) {
    const p = env.outputLoss === 'bce' ? (at(pred, i) > 0.5 ? 1 : 0) : at(pred, i) | 0;
    if (labels[i] < k && p < k) m[labels[i]][p]++;
  }
  g.font = `10px ${FONT}`;
  const lab = Math.min(70, Math.max(...data.classNames.map((c) => g.measureText(c).width)) + 8), top = 16;
  const cell = Math.max(4, Math.min((w - lab) / k, (h - top - 14) / k)), ox = x + lab, oy = y + top;
  g.textBaseline = 'middle';
  for (let a = 0; a < k; a++) {
    const row = m[a].reduce((s2, v) => s2 + v, 0) || 1;
    g.fillStyle = th.text2; g.textAlign = 'right'; g.fillText(data.classNames[a].slice(0, 12), ox - 5, oy + (a + 0.5) * cell);
    for (let b = 0; b < k; b++) {
      const f = m[a][b] / row;
      g.fillStyle = rgb(mix(th.mid, a === b ? POS : NEG, Math.sqrt(f)));
      g.fillRect(ox + b * cell + 1, oy + a * cell + 1, cell - 2, cell - 2);
      if (cell >= 20 && m[a][b]) { g.fillStyle = f > 0.5 ? '#fff' : th.text; g.textAlign = 'center'; g.fillText(String(m[a][b]), ox + (b + 0.5) * cell, oy + (a + 0.5) * cell); }
    }
  }
  g.fillStyle = th.text3; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  for (let b = 0; b < k && cell >= 14; b++) g.fillText(data.classNames[b].slice(0, Math.max(2, Math.floor(cell / 6))), ox + (b + 0.5) * cell, oy - 4);
  g.textAlign = 'left'; g.fillText('predicted →', ox, oy + k * cell + 12);
}

function drawCurveThumb(g, w, h, node, env) {
  const { viz, th } = env, t = viz.outs.get(node.id), xs = viz.batch.xs, data = env.data;
  const isOut = node.id === env.outputId;
  let { lo, hi } = viz.ranges.get(node.id);
  if (isOut) for (const i of data.train) { lo = Math.min(lo, data.y[i]); hi = Math.max(hi, data.y[i]); }
  if (hi - lo < 1e-6) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  const X = (x) => ((x - xs[0]) / (xs[xs.length - 1] - xs[0])) * w, Y = (v) => h - ((v - lo) / (hi - lo)) * h;
  if (lo < 0 && hi > 0) { g.strokeStyle = th.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(0, Y(0)); g.lineTo(w, Y(0)); g.stroke(); }
  if (isOut) { g.fillStyle = th.text3; for (const i of data.train) { g.beginPath(); g.arc(X(data.raw.x[i]), Y(data.y[i]), 1.3, 0, 7); g.fill(); } }
  g.strokeStyle = rgb(POS); g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
  for (let i = 0; i < xs.length; i++) { const y = Y(at(t, i)); if (i) g.lineTo(X(xs[i]), y); else g.moveTo(X(xs[i]), y); }
  g.stroke();
}

// One sample's feature map (or the input image, in ink on the background).
function drawMap(g, t, s, x, y, w, h, env, isImage, range) {
  const [, H, W] = t.shape, o = clamp(s, 0, t.shape[0] - 1) * H * W, th = env.th;
  // Each map is scaled by its own peak, so its pattern shows even when another sample's activations are
  // far larger; the floor (a quarter of the batch's peak) keeps a nearly dead map looking nearly dead.
  const batchAbs = range ? range.abs : rangeOf(t).abs;
  let own = 0;
  for (let i = 0; i < H * W; i++) { const v = Math.abs(t.data[o + i]); if (v > own) own = v; }
  const abs = Math.max(own, batchAbs * 0.25, 1e-9);
  if (H === 1 && W <= 64) {
    // A list of numbers (a Data loader's x): a bar each, up or down from the middle.
    const bw = (w - 6) / W, gap = bw > 4 ? 1 : 0;
    g.strokeStyle = th.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(x + 2, y + h / 2); g.lineTo(x + w - 2, y + h / 2); g.stroke();
    for (let i = 0; i < W; i++) {
      const v = t.data[o + i] / abs, bh = Math.max(1, Math.abs(v) * (h / 2 - 4));
      g.fillStyle = rgb(v < 0 ? NEG : POS); g.fillRect(x + 3 + i * bw, v < 0 ? y + h / 2 : y + h / 2 - bh, Math.max(1, bw - gap), bh);
    }
    return;
  }
  // Pictures that aren't square keep their proportions.
  if (H !== W && H > 1 && W > 1) { const k = Math.min(w / W, h / H); x += (w - W * k) / 2; y += (h - H * k) / 2; w = W * k; h = H * k; }
  blit(g, W, H, (i) => (isImage ? mix(th.mid, th.ink, clamp(t.data[o + i], 0, 1)) : divColor(t.data[o + i] / abs, th)), x, y, w, h, isImage && H > 64);
}

// A number per sample, shown as its mean for each class (images).
function drawClassBars(g, id, env, x, y, w, h) {
  const { viz, th } = env, t = viz.outs.get(id), labels = viz.batch.labels, k = env.data.classes;
  const isOut = id === env.outputId;
  let vals;
  if (isOut) {
    const s = clamp(env.sample, 0, viz.batch.B - 1);
    vals = env.outputLoss === 'softmax' ? viz.probs[s] : [1 - at(t, s), at(t, s)];
  } else {
    const sum = new Float64Array(k), cnt = new Float64Array(k);
    for (let i = 0; i < viz.batch.B; i++) { sum[labels[i]] += at(t, i); cnt[labels[i]]++; }
    vals = Array.from(sum, (v, c) => (cnt[c] ? v / cnt[c] : 0));
  }
  const abs = isOut ? 1 : Math.max(1e-9, ...vals.map(Math.abs)), hasNeg = !isOut && vals.some((v) => v < 0);
  const base = hasNeg ? y + h / 2 : y + h - 4, span = hasNeg ? h / 2 - 4 : h - 8, bw = (w - 8) / k;
  vals.forEach((v, c) => {
    const bh = (Math.abs(v) / abs) * span;
    g.fillStyle = rgb(CLASS_RGB[c % CLASS_RGB.length], 0.9);
    g.fillRect(x + 4 + c * bw + 1.5, v >= 0 ? base - bh : base, Math.max(1, bw - 3), Math.max(1, bh));
  });
  if (isOut && labels) {
    const truth = labels[clamp(env.sample, 0, viz.batch.B - 1)];
    g.fillStyle = th.text; g.fillRect(x + 4 + truth * bw + 1.5, y + h - 3, Math.max(1, bw - 3), 2);
  }
}

// ── Drawing: graphs ──────────────────────────────────────────────────────────────────────────
function drawPlot(canvas, node, env, series, hover) {
  const W = Math.max(40, (node.w || 300) - 2), H = Math.max(40, (node.h || 230) - PLOT_HEAD - 2);
  const g = prep(canvas, W, H), th = env.th;
  g.font = `10px ${FONT}`;
  if ((node.cfg || {}).mode === 'loss') return plotLoss(g, W, H, env.history, th, true);
  if ((node.cfg || {}).mode === 'pca') return plotPca(g, W, H, env, node, hover);
  if (!env.viz) { g.fillStyle = th.text3; g.fillText('Nothing to draw yet', 10, 20); return; }
  if (env.viz.kind === '1d') plot1d(g, W, H, env, series, hover);
  else if (env.viz.kind === '2d') plot2d(g, W, H, env, series, hover);
  else if (env.viz.kind === 'table') plotTable(g, W, H, env, series);
  else if (env.viz.kind === 'text') plotText(g, W, H, env, series);
  else plotImage(g, W, H, env, series);
}

// Values over the rows of a batch without targets (an agent's latest states, oldest on the left):
// a line per output on the output node, one line on any other node.
function drawSeries(g, id, env, x, y, w, h) {
  const { viz, th } = env, n = viz.batch.B, multi = id === env.outputId && viz.preds && viz.preds.length > 1;
  const lines = multi ? viz.preds : [viz.outs.get(id)];
  if (!n || !lines[0]) return;
  let lo = Infinity, hi = -Infinity;
  for (const t of lines) for (let i = 0; i < n; i++) { const v = at(t, i); if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
  if (lo === Infinity) return;
  if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
  const X = (i) => x + 3 + ((n - 1 - i) / Math.max(1, n - 1)) * (w - 6), Y = (v) => y + 3 + (1 - (v - lo) / (hi - lo)) * (h - 6);
  if (lo < 0 && hi > 0) { g.strokeStyle = th.axis; g.lineWidth = 1; g.beginPath(); g.moveTo(x + 2, Y(0)); g.lineTo(x + w - 2, Y(0)); g.stroke(); }
  lines.forEach((t, k) => {
    g.strokeStyle = multi ? SERIES[k % SERIES.length] : rgb(POS, 0.95); g.lineWidth = 1.4; g.beginPath();
    for (let i = 0; i < n; i++) { const v = at(t, i); if (!Number.isFinite(v)) continue; if (i) g.lineTo(X(i), Y(v)); else g.moveTo(X(i), Y(v)); }
    g.stroke();
  });
}

function plotTable(g, W, H, env, series) {
  const { data, th } = env, reg = data.task === 'regression';
  if (!series.length) { g.fillStyle = th.text3; g.fillText('Connect a node to plot it', 10, 20); return; }
  const one = series.length === 1, tiles = one ? [{ x: 8, y: 22, s: 0, w: W - 16, h: H - 28 }] : tileGrid(series.length, W, H, 16).map((tl) => ({ ...tl, w: tl.s, h: tl.s }));
  series.forEach((sr, k) => {
    const tl = tiles[k];
    if (!env.viz.outs.get(sr.from)) { g.fillStyle = th.bg; g.fillRect(tl.x, tl.y, tl.w, tl.h); }
    else if (env.viz.outs.get(sr.from).shape.length === 3) drawMap(g, env.viz.outs.get(sr.from), env.sample, tl.x, tl.y, tl.w, tl.h, env, false, env.viz.ranges.get(sr.from));
    else if (!env.viz.batch.y && !env.viz.batch.labels) drawSeries(g, sr.from, env, tl.x, tl.y, tl.w, tl.h);
    else if (reg) tableScatter(g, sr.from, env, tl.x, tl.y, tl.w, tl.h, { axes: one });
    else if (sr.from === env.outputId) confusion(g, env, tl.x, tl.y, tl.w, tl.h);
    else drawClassBars(g, sr.from, env, tl.x, tl.y, tl.w, tl.h);
    const B = env.viz.batch.B, nTest = env.viz.batch.nTest == null ? B : Math.min(B, env.viz.batch.nTest);
    const text = one && reg && sr.from === env.outputId ? `${sr.label}: predicted against true ${data.target}`
      : !reg && sr.from === env.outputId && nTest < B ? `${sr.label}: ${nTest} test and ${B - nTest} training rows` : sr.label;
    caption(g, text, series.length > 1 ? sr.color : null, tl.x, tl.y - 9, tl.w, th);
  });
}

// Text: the sample, and under it the predicted next character at each position (tinted by the
// chance given to the true one); then a tile per connected attention or sequence node.
function plotText(g, W, H, env, series) {
  const { viz, data, th } = env, s = clamp(env.sample, 0, viz.batch.B - 1), L = viz.batch.L || data.T, V = data.vocab.length;
  const tok = viz.batch.feature('tokens'), tg = viz.batch.targets, chars = Array.from({ length: L }, (_, t) => data.classNames[tok.data[s * L + t]] || '');
  const pred = env.outputId && env.outputLoss === 'seq' ? viz.outs.get(env.outputId) : null;
  const cell = Math.min(14, (W - 16) / L), x0 = (W - cell * L) / 2;
  g.font = `${Math.max(6, Math.min(11, cell - 1))}px ${MONO}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let t = 0; t < L; t++) {
    const cx = x0 + (t + 0.5) * cell, r = s * L + t;
    g.fillStyle = th.text; g.fillText(chars[t], cx, 12);
    if (!pred) continue;
    const target = tg ? tg[r] : -1;
    if (target >= 0 && viz.probs) {
      const p = viz.probs[r * V + target];
      g.fillStyle = rgb(mix(th.mid, p >= 0.5 ? POS : NEG, Math.abs(p - 0.5) * 2));
      g.fillRect(cx - cell / 2 + 0.5, 22, cell - 1, 16);
    }
    g.fillStyle = target >= 0 ? th.text : th.text3; g.fillText(data.classNames[pred.data[r]] || '', cx, 30.5);
  }
  g.textAlign = 'left';
  let top = 22;
  if (pred) { caption(g, 'above: the text · below: the guess for each next character (blue likely, orange not)', null, 8, 48, W - 16, th); top = 64; }
  const tiles = series.filter((sr) => sr.from !== env.outputId && viz.outs.get(sr.from) && viz.outs.get(sr.from).shape.length === 3);
  if (!tiles.length) {
    if (!pred) { g.fillStyle = th.text3; g.font = `11px ${FONT}`; g.fillText('Connect the output, attention or other sequence nodes', 10, top + 12); }
    return;
  }
  tileGrid(tiles.length, W, H - top, 16).forEach((tl, k) => {
    const sr = tiles[k], y = tl.y + top, attn = viz.attn && viz.attn.get(sr.from);
    if (attn) {
      const lab = tl.s / attn.T >= 8 ? 10 : 0;
      drawAttention(g, attn, s, -1, tl.x + lab, y + lab, tl.s - lab, lab ? chars : null, th);
    } else drawSeqMap(g, viz.outs.get(sr.from), s, tl.x, y, tl.s, tl.s, env);
    caption(g, attn ? `${sr.label} · where each row looks` : `${sr.label} · positions × features`, tiles.length > 1 ? sr.color : null, tl.x, y - 9, tl.s, th);
  });
}

function axes(g, X, Y, x0, x1, y0, y1, xt, yt, th) {
  g.lineWidth = 1; g.strokeStyle = th.grid; g.fillStyle = th.text3; g.textBaseline = 'middle';
  for (const v of yt) { g.beginPath(); g.moveTo(X(x0), Y(v)); g.lineTo(X(x1), Y(v)); g.stroke(); g.textAlign = 'right'; g.fillText(tickLabel(v), X(x0) - 4, Y(v)); }
  g.textBaseline = 'top';
  for (const v of xt) { g.beginPath(); g.moveTo(X(v), Y(y0)); g.lineTo(X(v), Y(y1)); g.stroke(); g.textAlign = 'center'; g.fillText(tickLabel(v), X(v), Y(y0) + 4); }
  g.textAlign = 'left';
}

function plot1d(g, W, H, env, series, hover) {
  const { viz, data, th } = env, xs = viz.batch.xs;
  const L = 34, R = 10, T = 10, B = 20;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < data.N; i++) { lo = Math.min(lo, data.y[i]); hi = Math.max(hi, data.y[i]); }
  for (const s of series) { const r = viz.ranges.get(s.from); if (r) { lo = Math.min(lo, r.lo); hi = Math.max(hi, r.hi); } }
  lo = Math.max(lo, -8); hi = Math.min(hi, 8);
  if (hi - lo < 1e-6) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const x0 = xs[0], x1 = xs[xs.length - 1];
  const X = (x) => L + ((x - x0) / (x1 - x0)) * (W - L - R), Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  axes(g, X, Y, x0, x1, lo, hi, niceTicks(x0, x1, 6), niceTicks(lo, hi, 4), th);
  g.save(); g.beginPath(); g.rect(L, T, W - L - R, H - T - B); g.clip();
  g.fillStyle = th.text3;
  for (const i of data.train) { g.beginPath(); g.arc(X(data.raw.x[i]), Y(data.y[i]), 1.8, 0, 7); g.fill(); }
  g.strokeStyle = th.text2; g.lineWidth = 1.2;
  for (const i of data.test) { g.beginPath(); g.arc(X(data.raw.x[i]), Y(data.y[i]), 2.8, 0, 7); g.stroke(); }
  g.lineWidth = 2; g.lineJoin = 'round';
  for (const s of series) {
    const t = viz.outs.get(s.from);
    if (!t) continue;
    g.strokeStyle = s.color; g.beginPath();
    for (let i = 0; i < xs.length; i++) { const y = Y(at(t, i)); if (i) g.lineTo(X(xs[i]), y); else g.moveTo(X(xs[i]), y); }
    g.stroke();
  }
  g.restore();
  if (hover && hover.x >= L && hover.x <= W - R && series.length) {
    const i = clamp(Math.round(((hover.x - L) / (W - L - R)) * (xs.length - 1)), 0, xs.length - 1);
    g.strokeStyle = th.axis; g.lineWidth = 1; g.beginPath(); g.moveTo(X(xs[i]), T); g.lineTo(X(xs[i]), H - B); g.stroke();
    const rows = [`x = ${xs[i].toFixed(2)}`, ...series.filter((s) => viz.outs.get(s.from)).map((s) => ({ s, v: at(viz.outs.get(s.from), i) }))];
    for (const r of rows) if (typeof r !== 'string') { g.fillStyle = r.s.color; g.beginPath(); g.arc(X(xs[i]), Y(r.v), 3.5, 0, 7); g.fill(); g.strokeStyle = th.ring; g.lineWidth = 1.5; g.stroke(); }
    tooltip(g, W, H, hover.x, T + 4, rows, th);
  }
}

function tooltip(g, W, H, x, y, rows, th) {
  g.font = `11px ${FONT}`;
  const lines = rows.map((r) => (typeof r === 'string' ? { text: r } : { text: `${r.s.label}  ${fmtNum(r.v)}`, color: r.s.color }));
  const tw = Math.max(...lines.map((l) => g.measureText(l.text).width)) + (lines.some((l) => l.color) ? 16 : 0) + 14;
  const thh = lines.length * 16 + 8;
  const bx = x + 12 + tw > W ? x - 12 - tw : x + 12;
  g.fillStyle = th.light ? 'rgba(255,255,255,0.95)' : 'rgba(30,31,36,0.94)';
  roundRect(g, bx, y, tw, thh, 7); g.fill();
  g.strokeStyle = th.grid; g.lineWidth = 1; g.stroke();
  g.textBaseline = 'middle';
  lines.forEach((l, i) => {
    const ly = y + 12 + i * 16;
    let tx = bx + 7;
    if (l.color) { g.fillStyle = l.color; g.fillRect(tx, ly - 4, 8, 8); tx += 14; }
    g.fillStyle = l.color ? th.text : th.text2;
    g.fillText(l.text, tx, ly);
  });
}

function scatterPoints(g, env, x, y, s, which) {
  const { data, th } = env;
  const P = (v) => (v + 3) / 6;
  for (const i of which) {
    const px = x + P(data.raw.x1[i]) * s, py = y + (1 - P(data.raw.x2[i])) * s;
    g.beginPath(); g.arc(px, py, 2.6, 0, 7);
    g.fillStyle = rgb(CLASS_RGB[data.labels[i] % CLASS_RGB.length]); g.fill();
    g.strokeStyle = th.ring; g.lineWidth = 1; g.stroke();
  }
}

function tileGrid(n, W, H, capH) {
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3, rows = Math.ceil(n / cols), gap = 8;
  const s = Math.max(20, Math.min((W - gap * (cols + 1)) / cols, (H - gap * (rows + 1) - capH * rows) / rows));
  const ox = (W - (cols * s + (cols - 1) * gap)) / 2;
  return Array.from({ length: n }, (_, i) => ({ x: ox + (i % cols) * (s + gap), y: gap + capH + Math.floor(i / cols) * (s + gap + capH), s }));
}

function caption(g, text, color, x, y, w, th) {
  g.font = `11px ${FONT}`; g.textBaseline = 'middle';
  let tx = x;
  if (color) { g.fillStyle = color; g.fillRect(tx, y - 4, 8, 8); tx += 12; }
  g.fillStyle = th.text2;
  let s = text;
  while (s.length > 3 && g.measureText(s).width > w - (tx - x)) s = s.slice(0, -2);
  g.fillText(s === text ? s : `${s}…`, tx, y);
}

function plot2d(g, W, H, env, series, hover) {
  const { viz, data, th } = env, res = viz.batch.res;
  const tiles = tileGrid(Math.max(1, series.length), W, H, 16);
  tiles.forEach((tl, k) => {
    const s = series[k];
    if (s && viz.outs.get(s.from)) blit(g, res, res, (i) => valueColor(env, s.from, i), tl.x, tl.y, tl.s, tl.s, true);
    else { g.fillStyle = th.bg; g.fillRect(tl.x, tl.y, tl.s, tl.s); }
    scatterPoints(g, env, tl.x, tl.y, tl.s, data.test);
    if (series.length > 1 && s) { g.strokeStyle = s.color; g.lineWidth = 2; g.strokeRect(tl.x - 1, tl.y - 1, tl.s + 2, tl.s + 2); }
    caption(g, s ? s.label : 'Connect a node to plot it', s && series.length > 1 ? s.color : null, tl.x, tl.y - 9, tl.s, th);
  });
  if (hover) {
    const k = tiles.findIndex((tl) => hover.x >= tl.x && hover.x < tl.x + tl.s && hover.y >= tl.y && hover.y < tl.y + tl.s);
    const s = series[k];
    if (s && viz.outs.get(s.from)) {
      const tl = tiles[k], c = clamp(Math.floor(((hover.x - tl.x) / tl.s) * res), 0, res - 1), r = clamp(Math.floor(((hover.y - tl.y) / tl.s) * res), 0, res - 1);
      const i = r * res + c, x1 = viz.batch.feature('x1').data[i], x2 = viz.batch.feature('x2').data[i];
      let val = at(viz.outs.get(s.from), i), name = s.label;
      if (s.from === env.outputId && env.outputLoss === 'softmax') { const p = viz.probs[i]; const best = p.indexOf(Math.max(...p)); val = p[best]; name = `p(${data.classNames[best]})`; }
      else if (s.from === env.outputId && env.outputLoss === 'bce') name = `p(${data.classNames[1]})`;
      tooltip(g, W, H, hover.x, Math.min(hover.y, H - 60), [`x₁ ${x1.toFixed(2)}, x₂ ${x2.toFixed(2)}`, { s: { ...s, label: name }, v: val }], th);
    }
  }
  void data;
}

function plotImage(g, W, H, env, series) {
  const { viz, data, th } = env, s = clamp(env.sample, 0, viz.batch.B - 1), img = viz.batch.feature('image');
  const tiles = tileGrid(1 + series.length, W, H, 16);
  const t0 = tiles[0];
  drawMap(g, img, s, t0.x, t0.y, t0.s, t0.s, env, true);
  caption(g, `input · ${sampleName(env, viz.batch, s)}`, null, t0.x, t0.y - 9, t0.s, th);
  series.forEach((sr, k) => {
    const tl = tiles[k + 1], t = viz.outs.get(sr.from);
    g.strokeStyle = sr.color; g.lineWidth = 2; g.strokeRect(tl.x - 1, tl.y - 1, tl.s + 2, tl.s + 2);
    if (!t) { g.fillStyle = th.bg; g.fillRect(tl.x, tl.y, tl.s, tl.s); }
    else if (t.shape.length === 3) drawMap(g, t, s, tl.x, tl.y, tl.s, tl.s, env, false, viz.ranges.get(sr.from));
    else if (sr.from === env.outputId) {
      g.fillStyle = th.bg; g.fillRect(tl.x, tl.y, tl.s, tl.s);
      if (data.task !== 'classify') { drawNumber(g, sr.from, env, tl.x, tl.y, tl.s, tl.s); caption(g, sr.label, sr.color, tl.x, tl.y - 9, tl.s, th); return; }
      drawClassBars(g, sr.from, env, tl.x, tl.y + 4, tl.s, tl.s - 16);
      g.font = `9px ${FONT}`; g.fillStyle = th.text3; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
      const k2 = data.classes, bw = (tl.s - 8) / k2;
      for (let c = 0; c < k2; c++) g.fillText(data.classNames[c].slice(0, 6), tl.x + 4 + c * bw + bw / 2, tl.y + tl.s - 2);
      g.textAlign = 'left';
    } else {
      g.fillStyle = th.bg; g.fillRect(tl.x, tl.y, tl.s, tl.s);
      const v = at(t, s), r = viz.ranges.get(sr.from);
      g.fillStyle = rgb(divColor(v / r.abs, th)); g.fillRect(tl.x + 6, tl.y + tl.s / 2 - 8, (tl.s - 12) * Math.min(1, Math.abs(v) / r.abs), 16);
      g.fillStyle = th.text; g.font = `12px ${FONT}`; g.textBaseline = 'middle'; g.fillText(fmtNum(v), tl.x + 8, tl.y + tl.s / 2 + 18);
    }
    caption(g, sr.label, sr.color, tl.x, tl.y - 9, tl.s, th);
  });
}

// What sample i of a batch is, in words: its class, its number, or (a picture being tried) whose it is.
function sampleName(env, batch, i) {
  const { data } = env, sc = data.yScale;
  if (batch.single) return 'your picture';
  if (batch.labels) return data.classNames[batch.labels[i]] || '';
  if (batch.y && sc) return `${data.target} ${fmtNum(batch.y[i] * sc.sd + sc.mean)}`;
  return `sample ${i + 1}`;
}

// ── A latent space in 3-D ──
// The connected nodes' values, flattened, are one vector per sample (core's latentOf). One number is
// drawn as a line, two as a flat picture and three as they are; for more, the first three principal
// components are the axes (core's latentSpace). Drag to turn it.
const PCA_YAW = 0.6, PCA_PITCH = 0.35;
const isFlat = (p) => !!(p && p.raw && p.d < 3); // nothing to turn
const CHAR_GROUPS = ['vowels', 'consonants', 'spaces', 'others'];
const charGroup = (ch) => (/[aeiou]/i.test(ch) ? 0 : /\p{L}/u.test(ch) ? 1 : /\s/.test(ch) ? 2 : 3);
// The groups the points are colored by: { names, of(i) }, or null for a number or nothing.
function pcaGroups(env, p) {
  const { data } = env, b = p.batch;
  if (b.kind === 'text') { const tok = b.feature('tokens').data; return { names: CHAR_GROUPS, of: (i) => charGroup(data.vocab[tok[i]] || '') }; }
  if (b.labels) return { names: data.classNames, of: (i) => b.labels[i] };
  return null;
}
function pcaPoint(env, p, i) {
  const { data } = env, b = p.batch;
  if (b.kind === 'text') {
    const T = b.L || data.T, tok = b.feature('tokens').data, at0 = i - (i % T);
    const before = Array.from(tok.slice(Math.max(at0, i - 8), i), (k) => data.classNames[k]).join('');
    return [`“${data.classNames[tok[i]]}”${before ? ` after ${before}` : ''}`, `position ${(i % T) + 1}`];
  }
  return [sampleName(env, b, i), b.nTest == null ? `sample ${i + 1}` : i < b.nTest ? 'a test sample' : 'a training sample'];
}
function plotPca(g, W, H, env, node, hover) {
  const p = env.pca && env.pca.get(node.id), { th, data } = env;
  if (!p || !p.scores) {
    g.fillStyle = th.text3; g.textBaseline = 'middle';
    const why = (p && p.why) || 'Connect nodes: their values are the space';
    const words = why.split(' ');
    let line = '', y = 20;
    for (const w of words) { if (line && g.measureText(`${line} ${w}`).width > W - 24) { g.fillText(line, 12, y); y += 15; line = w; } else line = line ? `${line} ${w}` : w; }
    g.fillText(line, 12, y);
    return;
  }
  const groups = pcaGroups(env, p), { scores, share, n, k } = p;
  // The legend takes up to two rows at the bottom.
  const items = [];
  g.font = `10.5px ${FONT}`;
  if (groups && groups.names.length <= 20) {
    let lx = 10, row = 0;
    for (let c = 0; c < groups.names.length; c++) {
      const text = groups.names[c].slice(0, 16), w = g.measureText(text).width + 22;
      if (lx + w > W - 6 && lx > 10) { lx = 10; row++; }
      if (row > 1) break;
      items.push({ c, text, x: lx, row }); lx += w;
    }
  }
  const legendH = groups ? (items.length ? (items[items.length - 1].row + 1) * 15 + 5 : 0) : p.batch.y ? 20 : 4;
  const cfg = node.cfg || {}, flat = isFlat(p), line = flat && p.d === 1;
  const yaw = flat ? 0 : Number.isFinite(cfg.yaw) ? cfg.yaw : PCA_YAW, pitch = flat ? 0 : Number.isFinite(cfg.pitch) ? cfg.pitch : PCA_PITCH;
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  let R = 1e-9;
  const reach = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let c = 0; c < 3; c++) { const v = scores[i * k + c]; r += v * v; if (Math.abs(v) > reach[c]) reach[c] = Math.abs(v); }
    if (r > R * R) R = Math.sqrt(r);
  }
  const top = 18, plotH = H - legendH - top, ox = W / 2, oy = top + plotH / 2;
  const scale = flat ? Math.min(Math.max(4, W / 2 - 18) / Math.max(reach[0], 1e-9), line ? Infinity : Math.max(4, plotH / 2 - 14) / Math.max(reach[1], 1e-9)) : Math.max(4, Math.min(W, plotH) / 2 - 8) / R;
  // PC1 to the right, PC2 up, PC3 towards you; then turned. Nearer things are a little larger.
  const project = (a, b, c) => {
    const x = cy * a + sy * c, z = -sy * a + cy * c, y = cp * b - sp * z, depth = (sp * b + cp * z) / R, f = 1 + 0.16 * depth;
    return [ox + x * scale * f, oy - y * scale * f, depth];
  };
  g.textBaseline = 'middle';
  // An end of a raw axis, in the user's units.
  const endOf = (c, v) => fmtNum(Number(((p.mid[c] + v) * p.axes[c].sd + p.axes[c].mean).toPrecision(3)));
  for (let c = 0; c < 3; c++) {
    if (p.raw ? c >= p.d : !(share[c] >= 0.005)) continue;
    const len = Math.max(reach[c], R * 0.25), v = [0, 0, 0];
    v[c] = len; const a = project(...v); v[c] = -len; const b = project(...v);
    g.strokeStyle = th.axis; g.lineWidth = 1; g.beginPath(); g.moveTo(b[0], b[1]); g.lineTo(a[0], a[1]); g.stroke();
    g.fillStyle = th.text2; g.font = `10px ${FONT}`;
    if (line) {
      const name = p.axes[0].label.slice(0, 40), lo = endOf(0, -len), hi = endOf(0, len);
      g.fillText(name, ox - g.measureText(name).width / 2, oy + 18);
      g.fillStyle = th.text3; g.fillText(lo, Math.max(4, b[0]), oy + 18); g.fillText(hi, Math.min(W - 4, a[0]) - g.measureText(hi).width, oy + 18);
      continue;
    }
    if (flat) { const lo = endOf(c, -len), lw = g.measureText(lo).width; g.fillStyle = th.text3; g.fillText(lo, clamp(b[0] + (b[0] >= ox ? 4 : -lw - 4), 2, W - lw - 2), clamp(b[1] + 7, top - 6, top + plotH - 4)); g.fillStyle = th.text2; }
    const text = p.raw ? `${p.axes[c].label.slice(0, 24)}${flat ? ` · ${endOf(c, len)}` : ''}` : `PC${c + 1} ${Math.round(share[c] * 100)}%`, tw = g.measureText(text).width;
    g.fillText(text, clamp(a[0] + (a[0] >= ox ? 4 : -tw - 4), 2, W - tw - 2), clamp(a[1] - 7, top - 6, top + plotH - 4));
  }
  let lo = Infinity, hi = -Infinity;
  if (!groups && p.batch.y) for (const v of p.batch.y) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const pts = Array.from({ length: n }, (_, i) => [...project(scores[i * k], scores[i * k + 1], scores[i * k + 2]), i]).sort((a, b) => a[2] - b[2]);
  const color = (i) => (groups ? CLASS_RGB[groups.of(i) % CLASS_RGB.length] : p.batch.y ? divColor(((p.batch.y[i] - lo) / (hi - lo || 1)) * 2 - 1, th) : POS);
  // Past eight classes the colors come round again, as rings instead of dots.
  const ring = (c) => Math.floor(c / CLASS_RGB.length) % 2 === 1;
  const dot = (x, y, r, col, hollow, a) => {
    g.beginPath(); g.arc(x, y, r, 0, 7);
    if (hollow) { g.strokeStyle = rgb(col, a); g.lineWidth = 1.5; g.stroke(); } else { g.fillStyle = rgb(col, a); g.fill(); }
  };
  let near = null, best = 12 * 12;
  for (const [x, y, d, i] of pts) {
    dot(x, y, 2.6 + 0.7 * d, color(i), groups && ring(groups.of(i)), line ? 0.55 : clamp(0.72 + 0.25 * d, 0.4, 0.95));
    if (hover) { const q = (x - hover.x) ** 2 + (y - hover.y) ** 2; if (q <= best) { best = q; near = [x, y, i]; } }
  }
  // Class names at the middle of their points, so colors aren't all there is to go by.
  if (groups && groups.names.length > 1 && groups.names.length <= 12 && Math.min(W, plotH) > 150) {
    const sum = groups.names.map(() => [0, 0, 0]);
    for (const [x, y, , i] of pts) { const q = sum[groups.of(i)]; if (q) { q[0] += x; q[1] += y; q[2]++; } }
    g.font = `600 11px ${FONT}`; g.textAlign = 'center'; g.lineJoin = 'round';
    const names = sum.map(([x, y, m], c) => ({ text: groups.names[c].slice(0, 14), x: x / m, y: y / m - (line ? 15 : 0), m })).filter((t) => t.m).sort((a, b) => a.y - b.y || a.x - b.x), put = [];
    for (const t of names) {
      t.w = g.measureText(t.text).width;
      for (const o of put) if (Math.abs(t.x - o.x) < (t.w + o.w) / 2 + 3 && Math.abs(t.y - o.y) < 12) t.y = o.y + (line ? -12 : 12); // up from a line, down otherwise
      put.push(t);
      g.strokeStyle = th.light ? 'rgba(255,255,255,0.9)' : 'rgba(24,25,30,0.9)'; g.lineWidth = 3.5; g.strokeText(t.text, t.x, t.y);
      g.fillStyle = th.text; g.fillText(t.text, t.x, t.y);
    }
    g.textAlign = 'left';
  }
  g.font = `10px ${FONT}`; g.fillStyle = th.text3;
  const held = share.reduce((a, b) => a + b, 0);
  const per = p.batch.kind === 'text' ? 'position' : 'sample', thin = Math.ceil(p.full / p.d);
  g.fillText(p.raw ? `${['One number', 'Two numbers', 'Three numbers'][p.d - 1]} per ${per}, as ${p.d > 1 ? 'they are' : 'it is'}` : `${p.full.toLocaleString()} numbers per ${per}${thin > 1 ? ` (1 in ${thin} used)` : ''} · PCA shows ${Math.round(held * 100)}% of the spread`, 10, 9);
  const ly = H - legendH + 6;
  g.font = `10.5px ${FONT}`;
  if (groups) for (const it of items) { dot(it.x + 4, ly + it.row * 15, 4, CLASS_RGB[it.c % CLASS_RGB.length], ring(it.c), 1); g.fillStyle = th.text2; g.fillText(it.text, it.x + 12, ly + it.row * 15); }
  else if (p.batch.y) {
    const sc = data.yScale || { mean: 0, sd: 1 }, a = fmtNum(lo * sc.sd + sc.mean), b = `${fmtNum(hi * sc.sd + sc.mean)}  ${data.target}`, x0 = 10 + g.measureText(a).width + 6;
    g.fillStyle = th.text2; g.fillText(a, 10, ly + 1);
    for (let i = 0; i < 60; i++) { g.fillStyle = rgb(divColor((i / 59) * 2 - 1, th)); g.fillRect(x0 + i, ly - 3, 1.5, 8); }
    g.fillStyle = th.text2; g.fillText(b, x0 + 67, ly + 1);
  }
  if (near) {
    const [x, y, i] = near;
    g.strokeStyle = th.text; g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, 5.5, 0, 7); g.stroke();
    const rows = pcaPoint(env, p, i);
    if (p.raw) p.axes.forEach((ax, c) => rows.push(`${ax.label.slice(0, 30)}  ${endOf(c, scores[i * k + c])}`));
    tooltip(g, W, H, x, clamp(y - 20, 2, Math.max(2, H - 12 - rows.length * 16)), rows, th);
    if (p.batch.kind === 'image') { const px = x + 12 + 60 > W ? 4 : W - 56; drawMap(g, p.batch.feature('image'), i, px, H - legendH - 56, 52, 52, env, true); }
  }
}

function plotLoss(g, W, H, history, th, labels) {
  const L = labels ? 38 : 2, R = labels ? 10 : 2, T = labels ? 18 : 2, B = labels ? 18 : 2;
  if (labels) { g.font = `10px ${FONT}`; }
  const pts = history.filter((p) => Number.isFinite(p.train) || Number.isFinite(p.test));
  if (pts.length < 2) {
    if (labels) { g.fillStyle = th.text3; g.textBaseline = 'middle'; g.fillText('Press play to train', L, H / 2); }
    return;
  }
  const x0 = pts[0].step, x1 = Math.max(x0 + 1, pts[pts.length - 1].step);
  let hi = 0;
  for (const p of pts) hi = Math.max(hi, Number.isFinite(p.train) ? p.train : 0, Number.isFinite(p.test) ? p.test : 0);
  hi = hi * 1.08 || 1;
  const X = (s) => L + ((s - x0) / (x1 - x0)) * (W - L - R), Y = (v) => T + (1 - v / hi) * (H - T - B);
  if (labels) axes(g, X, Y, x0, x1, 0, hi, niceTicks(x0, x1, 4), niceTicks(0, hi, 3), th);
  const line = (key, color, dash) => {
    g.strokeStyle = color; g.lineWidth = labels ? 2 : 1.5; g.setLineDash(dash || []); g.beginPath();
    let started = false;
    for (const p of pts) { if (!Number.isFinite(p[key])) continue; const y = Y(Math.min(p[key], hi)); if (started) g.lineTo(X(p.step), y); else { g.moveTo(X(p.step), y); started = true; } }
    g.stroke(); g.setLineDash([]);
  };
  line('train', SERIES[0]);
  line('test', SERIES[1]);
  if (labels) {
    g.font = `11px ${FONT}`; g.textBaseline = 'middle';
    const last = pts[pts.length - 1];
    let x = L;
    for (const [name, color, v] of [['train', SERIES[0], last.train], ['test', SERIES[1], last.test]]) {
      g.fillStyle = color; g.fillRect(x, 5, 8, 8); x += 12;
      g.fillStyle = th.text2; const t = `${name} ${fmtLoss(v)}`; g.fillText(t, x, 9); x += g.measureText(t).width + 14;
    }
  }
}

// ── Drawing: functions and kernels ───────────────────────────────────────────────────────────
function drawFunction(g, w, h, xsArr, ys, th, opts = {}) {
  const pad = opts.pad == null ? 6 : opts.pad;
  let lo = Infinity, hi = -Infinity;
  for (const v of ys) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (opts.withZero !== false) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (!(hi - lo > 1e-9)) { lo -= 1; hi += 1; }
  const m = (hi - lo) * 0.08; lo -= m; hi += m;
  const x0 = xsArr[0], x1 = xsArr[xsArr.length - 1];
  const X = (x) => pad + ((x - x0) / (x1 - x0)) * (w - 2 * pad), Y = (v) => pad + (1 - (v - lo) / (hi - lo)) * (h - 2 * pad);
  if (opts.band) {
    const [a, b] = opts.band;
    g.fillStyle = th.light ? 'rgba(0,122,255,0.08)' : 'rgba(61,139,253,0.14)';
    g.fillRect(X(clamp(a, x0, x1)), pad, Math.max(1, X(clamp(b, x0, x1)) - X(clamp(a, x0, x1))), h - 2 * pad);
  }
  if (opts.axes) {
    g.strokeStyle = th.axis; g.lineWidth = 1; g.beginPath();
    if (lo < 0 && hi > 0) { g.moveTo(pad, Y(0)); g.lineTo(w - pad, Y(0)); }
    if (x0 < 0 && x1 > 0) { g.moveTo(X(0), pad); g.lineTo(X(0), h - pad); }
    g.stroke();
    if (opts.labels) {
      g.fillStyle = th.text3; g.font = `10px ${FONT}`; g.textBaseline = 'top'; g.textAlign = 'left';
      g.fillText(fmtNum(hi - m), pad + 2, pad); g.textBaseline = 'bottom'; g.fillText(fmtNum(lo + m), pad + 2, h - pad);
      g.textAlign = 'right'; g.fillText(`${fmtNum(x1)}`, w - pad, h - pad); g.textAlign = 'left';
    }
  }
  g.strokeStyle = opts.color || rgb(POS); g.lineWidth = opts.lineWidth || 2; g.lineJoin = 'round'; g.beginPath();
  let started = false;
  xsArr.forEach((x, i) => { const v = ys[i]; if (!Number.isFinite(v)) { started = false; return; } if (started) g.lineTo(X(x), Y(v)); else { g.moveTo(X(x), Y(v)); started = true; } });
  g.stroke();
  if (opts.knots) { g.fillStyle = opts.color || rgb(POS); for (const [kx, ky] of opts.knots) { if (kx < x0 || kx > x1) continue; g.beginPath(); g.arc(X(kx), Y(ky), 2.6, 0, 7); g.fill(); } }
}

function drawKernel(g, data, K, abs, x, y, cell, th, selected) {
  for (let i = 0; i < K * K; i++) {
    const cx = x + (i % K) * cell, cy = y + Math.floor(i / K) * cell;
    g.fillStyle = rgb(divColor(data[i] / abs, th));
    g.fillRect(cx, cy, cell - (cell > 6 ? 1 : 0), cell - (cell > 6 ? 1 : 0));
    if (cell >= 30) {
      g.fillStyle = Math.abs(data[i] / abs) > 0.6 ? 'rgba(255,255,255,0.95)' : th.text2;
      g.font = `9px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(fmtNum(data[i]).slice(0, 5), cx + cell / 2, cy + cell / 2);
      g.textAlign = 'left';
    }
  }
  if (selected != null && selected >= 0) {
    g.strokeStyle = th.text; g.lineWidth = 2;
    g.strokeRect(x + (selected % K) * cell + 1, y + Math.floor(selected / K) * cell + 1, cell - 3, cell - 3);
  }
}

// Evaluates an edge's function on a range of inputs (for its glyph and the inspector).
function edgeCurve(C, edge, net, lo, hi, n = 48) {
  const xs = Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1));
  const P = Object.create(null);
  for (const [k, rec] of Object.entries(edge.params || {})) if (rec.data) P[k.replace(/^f\./, '')] = new C.Tensor(rec.data, rec.shape);
  try {
    const out = C.edgeApply(edge.fn || 'linear', C.tensor(xs), P, net && net.formulas.get(edge.id), false);
    return { xs, ys: Array.from(xs, (_, i) => at(out, i)) };
  } catch (_) { return { xs, ys: xs.map(() => NaN) }; }
}

function activationCurve(C, node, net, lo = -3, hi = 3, n = 121) {
  const xs = Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1)), z = C.tensor(xs);
  const P = Object.create(null);
  for (const [k, rec] of Object.entries(node.params || {})) if (k.startsWith('a.') && rec.data) P[k.slice(2)] = new C.Tensor(rec.data, rec.shape);
  const act = C.ACT[node.cfg.act] || C.ACT.linear;
  try {
    const out = act.gate ? act.gate(z, P) : C.activate(node.cfg.act, z, P, net && net.formulas.get(node.id));
    return { xs, ys: Array.from(xs, (_, i) => at(out, i)) };
  } catch (_) { return { xs, ys: xs.map(() => NaN) }; }
}

const KERNEL_PRESETS = [
  ['random', 'Random'], ['identity', 'Identity'], ['blur', 'Blur'], ['sharpen', 'Sharpen'], ['edge', 'Edges (Laplacian)'],
  ['sobelx', 'Vertical edges (Sobel x)'], ['sobely', 'Horizontal edges (Sobel y)'], ['hline', 'Horizontal line'], ['vline', 'Vertical line'], ['zero', 'Zeros'],
];
function kernelPreset(id, K, rng) {
  const c = (K - 1) / 2, out = new Float64Array(K * K);
  for (let i = 0; i < K * K; i++) {
    const y = Math.floor(i / K) - c, x = (i % K) - c, center = x === 0 && y === 0;
    const sob = 2 * c * (c + 1) || 1;
    out[i] = {
      random: () => rng.normal() * Math.sqrt(2 / (K * K)),
      identity: () => (center ? 1 : 0),
      blur: () => 1 / (K * K),
      sharpen: () => (K === 1 ? 1 : center ? 2 : -1 / (K * K - 1)),
      edge: () => (K === 1 ? 1 : center ? 1 : -1 / (K * K - 1)),
      sobelx: () => (Math.sign(x) * (c - Math.abs(y) + 1)) / sob,
      sobely: () => (-Math.sign(y) * (c - Math.abs(x) + 1)) / sob,
      hline: () => (K === 1 ? 1 : y === 0 ? 1 / K : -0.5 / K),
      vline: () => (K === 1 ? 1 : x === 0 ? 1 / K : -0.5 / K),
      zero: () => 0,
    }[id]();
  }
  return out;
}

// ── Node palette ─────────────────────────────────────────────────────────────────────────────
const PRESETS = [
  { id: 'input', type: 'input', icon: 'input', label: 'Input', hint: 'A feature of the dataset', group: 'Data' },
  { id: 'output', type: 'output', icon: 'output', label: 'Output', hint: 'The prediction; the loss is measured here', group: 'Data' },
  { id: 'latent', type: 'latent', icon: 'compare_arrows', label: 'Latent loss', short: 'Latent loss', hint: 'How far predictions are from other nodes of the network instead of from labels (JEPA)', group: 'Data' },
  { id: 'loader', type: 'loader', icon: 'data_object', label: 'Data loader', short: 'Data loader', hint: 'Your own dataset in code: a class with init() and index(i), like a PyTorch Dataset', group: 'Data' },
  { id: 'neuron', type: 'neuron', icon: 'radio_button_checked', label: 'Neuron', hint: 'tanh(Σ wᵢxᵢ + b)', cfg: { act: 'tanh' }, group: 'Neurons' },
  { id: 'linear', type: 'neuron', icon: 'show_chart', label: 'Linear neuron', short: 'Linear', hint: 'y = Σ wᵢxᵢ + b', cfg: { act: 'linear' }, group: 'Neurons' },
  { id: 'relu', type: 'neuron', icon: 'trending_up', label: 'ReLU neuron', short: 'ReLU', hint: 'max(0, Σ wᵢxᵢ + b)', cfg: { act: 'relu' }, group: 'Neurons' },
  { id: 'kan', type: 'neuron', icon: 'gesture', label: 'KAN node', hint: 'A learnable spline on every edge, then Σ', cfg: { act: 'linear', bias: false, edgeFn: 'spline', label: 'Σ φ' }, group: 'Neurons' },
  { id: 'swiglu', type: 'neuron', icon: 'call_merge', label: 'SwiGLU neuron', short: 'SwiGLU', hint: 'Swish(Σ vᵢxᵢ + c) · (Σ wᵢxᵢ + b)', cfg: { act: 'swiglu' }, group: 'Neurons' },
  { id: 'pau', type: 'neuron', icon: 'auto_graph', label: 'Learnable activation', short: 'Trainable', hint: 'A rational activation that learns its shape', cfg: { act: 'pau' }, group: 'Neurons' },
  { id: 'formula', type: 'formula', icon: 'function', label: 'Formula', hint: 'Any function; unknown names are learned', group: 'Neurons' },
  { id: 'gate', type: 'gate', icon: 'alt_route', label: 'Gate', hint: 'Lets its value through as much as σ(Σ wᵢ·condᵢ + c) says. In a loop, decides whether to go round again', group: 'Neurons' },
  { id: 'conv', type: 'conv', icon: 'grid_on', label: 'Conv neuron', short: 'Conv', hint: 'A k×k kernel per input map', group: 'Images' },
  { id: 'pool', type: 'pool', icon: 'compress', label: 'Pool 2×2', hint: 'Halves a feature map', group: 'Images' },
  { id: 'resize', type: 'resize', icon: 'aspect_ratio', label: 'Resize', hint: 'Any image or map → the size the network reads', group: 'Images' },
  { id: 'gpool', type: 'gpool', icon: 'filter_center_focus', label: 'Global pool', hint: 'A whole map → one number', group: 'Images' },
  { id: 'embed', type: 'embed', icon: 'text_fields', label: 'Embedding', short: 'Embed', hint: 'Text → a learned vector per character, plus one per position', group: 'Sequences' },
  { id: 'attention', type: 'attention', icon: 'hub', label: 'Self-attention', short: 'Attention', hint: 'Each position takes a weighted mix of the positions it looks at', group: 'Sequences' },
  { id: 'dense', type: 'dense', icon: 'view_week', label: 'Dense layer', short: 'Dense', hint: 'The same layer of neurons at every position', group: 'Sequences' },
  { id: 'norm', type: 'norm', icon: 'tune', label: 'Layer norm', short: 'Norm', hint: 'Rescales each position to mean 0 and spread 1', group: 'Sequences' },
  { id: 'add', type: 'add', icon: 'add_circle', label: 'Add', hint: 'Adds its inputs: a residual connection', group: 'Sequences' },
  { id: 'plot', type: 'plot', icon: 'monitoring', label: 'Graph', hint: 'Plots what you connect to it', group: 'Canvas' },
  { id: 'loss', type: 'plot', icon: 'stacked_line_chart', label: 'Loss graph', hint: 'Training and test loss', cfg: { mode: 'loss' }, group: 'Canvas' },
  { id: 'pca', type: 'plot', icon: '3d_rotation', label: '3-D PCA', hint: 'The latent space of the connected nodes, all their values together: every sample as a point, by PCA past three numbers', cfg: { mode: 'pca' }, group: 'Canvas' },
  { id: 'note', type: 'note', icon: 'sticky_note_2', label: 'Note', hint: 'Text on the canvas', group: 'Canvas' },
];
const PRESET = Object.fromEntries(PRESETS.map((p) => [p.id, p]));
const PLOT_SIZE = { pca: [340, 310] };
const loaderName = (code) => { const all = [...String(code || '').matchAll(/class\s+([A-Za-z_$][\w$]*)\s+extends\s+Dataset\b/g)]; return all.length ? all[all.length - 1][1] : 'Data loader'; };
const exampleGroup = (t) => (t.id.startsWith('loop') ? 'Loops' : { text: 'Transformers', table: 'Tables', image: 'Images', code: 'Your own data' }[t.data.problem] || 'Basics');
const PRESET_GROUPS = [...new Set(PRESETS.map((p) => p.group))];
const LAYER_PRESETS = ['neuron', 'linear', 'relu', 'kan', 'swiglu', 'pau', 'conv'];

const nodeTitle = (C, n) => {
  const c = n.cfg || {};
  if (c.label && n.type !== 'note') return c.label;
  switch (n.type) {
    // A table's features are its column names (the feature id), so an unknown id is shown as is.
    case 'input': return (C.FEATURE[c.feature] || {}).label || c.feature || 'Input';
    case 'loader': return loaderName(c.code);
    case 'resize': return 'Resize';
    case 'gate': return 'Gate';
    case 'latent': return 'Latent loss';
    case 'embed': return 'Embedding';
    case 'attention': return 'Attention';
    case 'dense': return c.out === 'vocab' ? 'Dense → chars' : `Dense ${c.units}`;
    case 'norm': return 'Layer norm';
    case 'add': return c.mode && c.mode !== 'sum' ? `Combine (${c.mode})` : 'Add';
    case 'neuron': return c.label || (C.ACT[c.act] || {}).label || 'Neuron';
    case 'conv': return c.label || `Conv ${c.k}×${c.k}`;
    case 'pool': return c.mode === 'avg' ? 'Mean pool' : 'Max pool';
    case 'gpool': return c.mode === 'max' ? 'Global max' : 'Global mean';
    case 'formula': return c.label || c.expr || 'Formula';
    case 'output': return 'Output';
    case 'plot': return c.mode === 'loss' ? 'Loss' : c.label || (c.mode === 'pca' ? '3-D PCA' : 'Graph');
    default: return 'Note';
  }
};
const nodeSub = (C, n, net) => {
  const c = n.cfg || {};
  if (c.follow && (n.type === 'neuron' || n.type === 'conv')) return 'EMA copy';
  if (n.type === 'neuron') {
    const agg = { sum: 'Σ', mean: 'mean', product: 'Π', max: 'max', min: 'min' }[c.agg] || 'Σ';
    return c.label ? (C.ACT[c.act] || {}).label : `${agg}${c.bias ? ' + b' : ''}`;
  }
  if (n.type === 'conv') return (C.ACT[c.act] || {}).label;
  if (n.type === 'loader' || n.type === 'resize') {
    const inf = net && net.info.get(n.id), sh = inf && !inf.error ? inf.shape : null;
    if (n.type === 'resize') return sh ? sh.join('×') : 'any size';
    return !inf || inf.error ? 'data loader' : !sh ? '1 number' : sh[0] === 1 ? `${sh[1]} numbers` : sh.join('×');
  }
  if (n.type === 'latent') return c.norm === false ? 'distance' : 'direction';
  if (n.type === 'output') return { mse: 'MSE', bce: 'logistic', softmax: 'softmax', seq: 'next char' }[net && net.info.get(n.id) ? net.info.get(n.id).loss : ''] || '';
  if (n.type === 'gate') return `${c.hard ? 'step' : 'σ'}${net && net.info.get(n.id) && net.info.get(n.id).inLoop ? ' · loop' : ''}`;
  if (n.type === 'embed') return `${c.dim}-d${c.pos === 'learned' ? ' + position' : c.pos === 'sine' ? ' + sine pos.' : ''}`;
  if (n.type === 'attention') return `${c.heads} head${c.heads === 1 ? '' : 's'}${c.causal ? ' · causal' : ''}`;
  if (n.type === 'dense') return (C.ACT[c.act] || {}).label;
  if (n.type === 'norm') return 'per position';
  if (n.type === 'add') return 'residual';
  if (n.type === 'formula') return c.label ? c.expr : 'formula';
  if (n.type === 'input') return 'input';
  return '';
};

// ── Shared state for the components ──────────────────────────────────────────────────────────
const Ctx = React.createContext(null);

// Registers a draw function, called whenever the network is redrawn. The context object keeps
// one identity for the window's life (App refreshes its fields each render), so memoized nodes
// don't re-render with every training tick.
function useDrawerIn(api, fn) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const d = () => { try { ref.current(); } catch (err) { console.warn('nn-builder draw', err); } };
    api.drawers.add(d);
    return () => api.drawers.delete(d);
  }, []);
  useEffect(() => { api.requestDraw(); });
}
const useDrawer = (fn) => useDrawerIn(React.useContext(Ctx), fn);

const Icon = ({ name, className }) => <span className={`ms${className ? ` ${className}` : ''}`} aria-hidden="true">{name}</span>;

const NumField = ({ value, onChange, step = 0.05, title, disabled, ...rest }) => {
  const [text, setText] = useState(null);
  const shown = text !== null ? text : fmtNum(value);
  return (
    <input className="nb-num" type="text" inputMode="decimal" value={shown} title={title} disabled={disabled} spellCheck={false}
      onFocus={() => setText(fmtNum(value))}
      onChange={(e) => { setText(e.target.value); const v = Number(e.target.value.replace('−', '-')); if (e.target.value.trim() !== '' && Number.isFinite(v)) onChange(v); }}
      onBlur={() => setText(null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const v = (Number.isFinite(value) ? value : 0) + (e.key === 'ArrowUp' ? step : -step) * (e.shiftKey ? 10 : 1);
          onChange(v); setText(fmtNum(v));
        }
      }} {...rest} />
  );
};

const Select = ({ value, onChange, options, title, ...rest }) => (
  <select className="nb-select" value={value} title={title} onChange={(e) => onChange(e.target.value)} {...rest}>
    {options.map((o) => (o.group
      ? <optgroup key={o.group} label={o.group}>{o.options.map((x) => <option key={x.value} value={x.value} disabled={x.disabled}>{x.label}</option>)}</optgroup>
      : <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>))}
  </select>
);

const Toggle = ({ checked, onChange, label, title, ...rest }) => (
  <label className="nb-toggle" title={title}>
    <input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} {...rest} />
    <span className="nb-switch" aria-hidden="true" />
    {label && <span>{label}</span>}
  </label>
);

const Row = ({ label, children, hint }) => (
  <div className="nb-row">
    <span className="nb-row-label" title={hint}>{label}</span>
    <div className="nb-row-value">{children}</div>
  </div>
);

const Section = ({ title, children, right }) => (
  <section className="nb-section">
    <header>{title}{right}</header>
    {children}
  </section>
);

// A parameter: its value (live while training) and a lock that freezes it.
const ParamRow = ({ label, rec, onFreeze, onSet, hint }) => (
  <div className="nb-param">
    <span className="nb-param-name" title={hint}>{label}</span>
    <NumField value={rec.data ? rec.data[0] : NaN} onChange={onSet} />
    <button className={`nb-lock${rec.learnable === false ? ' on' : ''}`} data-action="freeze" title={rec.learnable === false ? 'Frozen: training leaves it alone. Click to let it learn.' : 'Learnable. Click to freeze it.'}
      onClick={() => onFreeze(rec.learnable !== false)}>
      <Icon name={rec.learnable === false ? 'lock' : 'lock_open'} />
    </button>
  </div>
);

// ── Inspector: parameters, curves, kernels ───────────────────────────────────────────────────
const ActivationPlot = ({ node }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const C = ctx.C, net = ctx.netRef.current, viz = ctx.vizRef.current, th = theme(cv.ownerDocument);
    const g = prep(cv, 252, 120);
    g.fillStyle = th.bg; roundRect(g, 0, 0, 252, 120, 10); g.fill();
    const { xs, ys } = activationCurve(C, node, net);
    let band = null;
    const pre = viz && viz.pre.get(node.id);
    if (pre) { const r = rangeOf(pre); band = [r.lo, r.hi]; }
    const knots = node.cfg.act === 'spline' && node.params['a.c'] ? C.splineKnots(node.params['a.c'].data.length).map((k, i) => [k, node.params['a.c'].data[i]]) : null;
    drawFunction(g, 252, 120, xs, ys, th, { axes: true, labels: true, band, pad: 10, knots });
  });
  return <canvas ref={ref} className="nb-curve" style={{ width: 252, height: 120 }} data-role="activation-curve" />;
};

const EdgePlot = ({ edge }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const C = ctx.C, net = ctx.netRef.current, viz = ctx.vizRef.current, th = theme(cv.ownerDocument);
    const g = prep(cv, 252, 120);
    g.fillStyle = th.bg; roundRect(g, 0, 0, 252, 120, 10); g.fill();
    const r = viz && viz.ranges.get(edge.from);
    const lo = r ? Math.min(r.lo, -1) : -3, hi = r ? Math.max(r.hi, 1) : 3;
    const { xs, ys } = edgeCurve(C, edge, net, lo, hi, 121);
    const knots = edge.fn === 'spline' && edge.params.c ? C.splineKnots(edge.params.c.data.length).map((k, i) => [k, edge.params.c.data[i]]) : null;
    drawFunction(g, 252, 120, xs, ys, th, { axes: true, labels: true, band: r ? [r.lo, r.hi] : null, pad: 10, knots });
  });
  return <canvas ref={ref} className="nb-curve" style={{ width: 252, height: 120 }} data-role="edge-curve" />;
};

// A weight map (an image's edge into a neuron), as pixels.
const WeightMap = ({ rec }) => {
  const ref = useRef(null), [H, W] = rec.shape, cell = Math.floor(200 / Math.max(H, W));
  const size = cell ? [W * cell, Math.max(H * cell, 20)] : [200, Math.max(20, Math.round((200 * H) / W))];
  useDrawer(() => {
    const cv = ref.current;
    if (!cv || !rec.data) return;
    const th = theme(cv.ownerDocument), g = prep(cv, ...size);
    let abs = 1e-9;
    for (const v of rec.data) abs = Math.max(abs, Math.abs(v));
    blit(g, W, H, (i) => divColor(rec.data[i] / abs, th), 0, 0, ...size, false);
  });
  return <canvas ref={ref} className="nb-kernel" style={{ width: size[0], height: size[1] }} data-role="weight-map" />;
};

// The kernel slices of a conv neuron: one per incoming map, k×k each, so k×k×C in all. One
// color scale for all slices. Click a cell to edit it.
const KernelEditor = ({ node, edges, onlyEdge }) => {
  const ctx = React.useContext(Ctx), C = ctx.C;
  const [selCell, setSelCell] = useState({ edge: null, i: -1 });
  const slices = edges.filter((e) => e.params && e.params.k && e.params.k.data && (!onlyEdge || e.id === onlyEdge.id));
  const K = slices[0] ? slices[0].params.k.shape[0] : (node.cfg.k || 3);
  const cell = clamp(Math.floor((onlyEdge ? 200 : 228 / Math.min(Math.max(slices.length, 1), 3)) / K), 6, 40);
  const refs = useRef(new Map());
  const absOf = () => {
    let abs = 1e-9;
    for (const e of edges) if (e.params && e.params.k && e.params.k.data) for (const v of e.params.k.data) abs = Math.max(abs, Math.abs(v));
    return abs;
  };
  useDrawer(() => {
    const abs = absOf();
    for (const e of slices) {
      const cv = refs.current.get(e.id);
      if (!cv) continue;
      const th = theme(cv.ownerDocument), g = prep(cv, K * cell, K * cell);
      drawKernel(g, e.params.k.data, K, abs, 0, 0, cell, th, selCell.edge === e.id ? selCell.i : -1);
    }
  });
  if (!slices.length) return <p className="nb-muted">Connect an image or a feature map to give this neuron a kernel.</p>;
  const selEdge = slices.find((e) => e.id === selCell.edge);
  const src = (e) => ctx.gRef.current.nodes.find((n) => n.id === e.from);
  return (
    <div className="nb-kernels" data-role="kernel-editor">
      <div className="nb-kernel-grid">
        {slices.map((e, si) => (
          <figure key={e.id} className="nb-kernel-slice">
            <canvas ref={(el) => { if (el) refs.current.set(e.id, el); else refs.current.delete(e.id); }} className="nb-kernel" data-role="kernel" data-edge={e.id}
              style={{ width: K * cell, height: K * cell }}
              onClick={(ev) => {
                const r = ev.currentTarget.getBoundingClientRect();
                const cx = clamp(Math.floor(((ev.clientX - r.left) / r.width) * K), 0, K - 1), cy = clamp(Math.floor(((ev.clientY - r.top) / r.height) * K), 0, K - 1);
                setSelCell({ edge: e.id, i: cy * K + cx });
              }} />
            <figcaption>{slices.length > 1 ? `slice ${si + 1} · ` : ''}{nodeTitle(C, src(e) || {})}</figcaption>
            <div className="nb-kernel-tools">
              <Select value="" title="Fill this slice with a classic kernel"
                options={[{ value: '', label: 'Preset…' }, ...KERNEL_PRESETS.map(([value, label]) => ({ value, label }))]}
                onChange={(v) => { if (!v) return; ctx.commit(() => { e.params.k.data.set(kernelPreset(v, K, ctx.rngRef.current)); }, { compile: false }); }} />
              <button className={`nb-lock${e.params.k.learnable === false ? ' on' : ''}`} data-action="freeze-kernel"
                title={e.params.k.learnable === false ? 'Frozen. Click to let it learn.' : 'Learnable. Click to freeze this slice.'}
                onClick={() => ctx.commit(() => { e.params.k.learnable = e.params.k.learnable === false; })}>
                <Icon name={e.params.k.learnable === false ? 'lock' : 'lock_open'} />
              </button>
            </div>
          </figure>
        ))}
      </div>
      {selEdge && selCell.i >= 0 ? (
        <div className="nb-param">
          <span className="nb-param-name">row {Math.floor(selCell.i / K) + 1}, col {(selCell.i % K) + 1}</span>
          <NumField value={selEdge.params.k.data[selCell.i]} onChange={(v) => { selEdge.params.k.data[selCell.i] = v; ctx.touch(); }} />
        </div>
      ) : <p className="nb-muted">{K}×{K}{slices.length > 1 ? `×${slices.length}` : ''} kernel. Click a cell to change it.</p>}
    </div>
  );
};

// The live formula of a neuron whose edges are all plain weights: y = tanh(0.52·x₁ − 1.3·x₂ + 0.1).
function liveFormula(C, node, inEdges, nodes) {
  const c = node.cfg, act = C.ACT[c.act] || C.ACT.linear;
  if (act.gate || c.act === 'formula' || !['sum', 'mean'].includes(c.agg) || inEdges.length > 6) return null;
  if (inEdges.some((e) => (e.fn || 'linear') !== 'linear' || !e.params.w || e.params.w.data.length !== 1)) return null;
  const names = inEdges.map((e) => nodeTitle(C, nodes.find((n) => n.id === e.from) || {}));
  let s = inEdges.map((e, i) => `${signed(e.params.w.data[0] / (c.agg === 'mean' ? inEdges.length : 1), i === 0)}·${names[i]}`).join('');
  if (node.params.b && node.params.b.data) s += inEdges.length ? signed(node.params.b.data[0], false) : fmtNum(node.params.b.data[0]);
  if (!s) s = '0';
  return c.act === 'linear' ? `y = ${s}` : `y = ${act.label}(${s})`;
}

const ParamsList = ({ owner, prefix, labels }) => {
  const ctx = React.useContext(Ctx);
  const entries = Object.entries(owner.params || {}).filter(([k, r]) => k.startsWith(prefix) && (prefix || !k.includes('.')) && r.data && r.data.length === 1);
  if (!entries.length) return null;
  return (
    <div className="nb-params">
      {entries.map(([k, rec]) => (
        <ParamRow key={k} label={(labels && labels[k.slice(prefix.length)]) || k.slice(prefix.length)} rec={rec}
          onSet={(v) => { rec.data[0] = v; ctx.touch(); }}
          onFreeze={(freeze) => ctx.commit(() => { rec.learnable = !freeze; })} />
      ))}
    </div>
  );
};

const ArrayParam = ({ label, rec }) => {
  const ctx = React.useContext(Ctx);
  return (
    <div className="nb-param">
      <span className="nb-param-name">{label}</span>
      <span className="nb-muted nb-grow">{rec.data ? rec.data.length : 0} values</span>
      <button className={`nb-lock${rec.learnable === false ? ' on' : ''}`} data-action="freeze" title={rec.learnable === false ? 'Frozen. Click to let it learn.' : 'Learnable. Click to freeze.'}
        onClick={() => ctx.commit(() => { rec.learnable = rec.learnable === false; })}>
        <Icon name={rec.learnable === false ? 'lock' : 'lock_open'} />
      </button>
    </div>
  );
};

const actOptions = (C, allowGated) => ['basic', 'trainable', 'gated', 'custom'].filter((g) => g !== 'gated' || allowGated).map((g) => ({
  group: { basic: 'Fixed', trainable: 'Trainable', gated: 'Gated (two weighted sums)', custom: 'Custom' }[g],
  options: C.ACTIVATIONS.filter((a) => a.group === g).map((a) => ({ value: a.id, label: `${a.label}   ${a.math}` })),
}));

const FormulaField = ({ value, onChange, error, placeholder, vars }) => {
  const [text, setText] = useState(value || '');
  useEffect(() => { setText(value || ''); }, [value]);
  return (
    <div className="nb-formula">
      <input className={`nb-text mono${error ? ' bad' : ''}`} value={text} spellCheck={false} placeholder={placeholder} data-role="formula"
        onChange={(e) => setText(e.target.value)}
        onBlur={() => { if (text !== value) onChange(text); }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onChange(text); } }} />
      <p className="nb-muted">{vars}. Functions: sin, cos, exp, log, sqrt, abs, tanh, sigmoid, relu, softplus, gelu, silu, gaussian, min, max, pow. Any other name is a learnable parameter.</p>
    </div>
  );
};

const LayerAdder = ({ ids }) => {
  const ctx = React.useContext(Ctx);
  const [count, setCount] = useState(3);
  const [kind, setKind] = useState('neuron');
  return (
    <div className="nb-layer">
      <span>Add</span>
      <NumField value={count} step={1} onChange={(v) => setCount(clamp(Math.round(v), 1, 16))} title="How many" />
      <Select value={kind} onChange={setKind} options={LAYER_PRESETS.map((id) => ({ value: id, label: PRESET[id].label }))} />
      <button className="nb-btn" data-action="add-layer" onClick={() => ctx.addLayer(ids, count, kind)}>after</button>
    </div>
  );
};

// The nodes whose values make a space to look at.
const hasLatent = (node, info) => !['latent', 'plot', 'note'].includes(node.type) && !(info && info.kind === 'tokens');

const NodeInspector = ({ node, stats }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, net = ctx.netRef.current, g = ctx.gRef.current, data = ctx.dataRef.current;
  const c = node.cfg, info = net && net.info.get(node.id);
  const inEdges = g.edges.filter((e) => e.to === node.id);
  const set = (patch, opts) => ctx.commit(() => { Object.assign(node.cfg, patch); }, opts);
  const err = info && info.error;
  const act = C.ACT[c.act];
  const formulaErr = (expr, inputs) => { try { C.parseFormula(expr, inputs); return ''; } catch (e) { return errMsg(e); } };
  const live = node.type === 'neuron' ? liveFormula(C, node, inEdges, g.nodes) : null;
  const srcName = (e) => nodeTitle(C, g.nodes.find((n) => n.id === e.from) || {});
  return (
    <div className="nb-inspector-body" data-inspect={node.id}>
      <div className="nb-insp-head">
        <Icon name={(PRESETS.find((p) => p.type === node.type) || {}).icon || 'circle'} />
        <input className="nb-title-input" value={c.label != null ? c.label : nodeTitle(C, node)} spellCheck={false} aria-label="Name"
          onChange={(e) => { node.cfg.label = e.target.value.slice(0, 60); ctx.touch(true); }} />
        <span className="nb-id">{node.id}</span>
      </div>
      {err && <p className="nb-error" role="alert"><Icon name="error" /> {err}</p>}

      {node.type === 'input' && (
        <Section title="Feature">
          <Select value={c.feature} data-role="feature" onChange={(v) => set({ feature: v })}
            options={[...(data.features.includes(c.feature) ? [] : [{ value: c.feature, label: `${nodeTitle(C, node)} (not in this data)`, disabled: true }]),
              ...data.features.map((f) => ({ value: f, label: (data.feats.get(f) || {}).label || f }))]} />
          <p className="nb-muted">{data.kind === 'table' ? 'Each column of the table is a feature, scaled to mean 0 and spread 1. A text column gives one per value (1 where the row has it).'
            : data.kind === 'text' ? 'The text, as a character number at each position. An Embedding turns them into vectors.'
              : c.feature === 'masked' || c.feature === 'hidden' ? 'One quarter of the image is blanked out: another one each time a sample is used for training, always the same one for measuring and drawing. “Which quarter is hidden” is a 2×2 map with a 1 there.'
              : 'Features belong to the data: x… for curves, x₁ and x₂ for points, Image for images.'}</p>
        </Section>
      )}

      {(node.type === 'neuron' || node.type === 'conv') && (
        <Section title="Activation">
          <Select value={c.act} data-role="activation" onChange={(v) => set({ act: v })} options={actOptions(C, node.type === 'neuron')} />
          <ActivationPlot node={node} />
          <p className="nb-muted">{act && act.gate ? `out = φ(g)·z: z = Σ wᵢxᵢ + b and g = Σ vᵢxᵢ + c, each edge carrying both w and v. The curve is φ(g).` : 'The shaded band is where its inputs fall on the plotted area.'}</p>
          {c.act === 'formula' && <FormulaField value={c.expr || 'z'} placeholder="a*z + b*z^2" vars="z is the weighted sum" error={formulaErr(c.expr || 'z', ['z', 'x'])} onChange={(v) => set({ expr: v.slice(0, 300) })} />}
          <ParamsList owner={node} prefix="a." labels={Object.fromEntries(((act && act.params) || []).map((p) => [p.name, p.label || p.name]))} />
          {node.params['a.c'] && <ArrayParam label="spline points" rec={node.params['a.c']} />}
        </Section>
      )}

      {node.type === 'neuron' && (
        <Section title="Computes">
          {live && <p className="nb-live mono" data-role="live-formula">{live}</p>}
          <Row label="Combine" hint="How the edge values are put together"><Select value={c.agg} onChange={(v) => set({ agg: v })} options={C.AGGREGATES.map((a) => ({ value: a.id, label: a.label }))} /></Row>
          <Row label="Bias"><Toggle checked={c.bias} onChange={(v) => set({ bias: v })} data-role="bias" /></Row>
          <ParamsList owner={node} prefix="" labels={{ b: 'bias b', c: 'gate bias c' }} />
          <Row label="New edges" hint="The function an edge gets when you connect into this neuron">
            <Select value={c.edgeFn || 'linear'} onChange={(v) => set({ edgeFn: v }, { compile: false })} options={C.EDGE_FNS.map((f) => ({ value: f.id, label: f.label }))} />
          </Row>
          {inEdges.length > 0 && (
            <button className="nb-btn wide" data-action="apply-edge-fn" onClick={() => ctx.commit(() => { for (const e of inEdges) if (!ctx.isMapEdge(e)) e.fn = c.edgeFn || 'linear'; })}>
              Use {(C.EDGE_FN[c.edgeFn || 'linear'] || C.EDGE_FN.linear).label} on all {inEdges.length} incoming edge{inEdges.length === 1 ? '' : 's'}
            </button>
          )}
        </Section>
      )}

      {node.type === 'neuron' && inEdges.length > 0 && (
        <Section title={`Incoming edges (${inEdges.length})`}>
          <div className="nb-edge-list">
            {inEdges.map((e) => (
              <div key={e.id} className="nb-edge-item">
                <button className="nb-linkish" onClick={() => ctx.select([e.id])} title="Select this edge">{srcName(e)}</button>
                <Select value={e.fn || 'linear'} onChange={(v) => ctx.commit(() => { e.fn = v; })}
                  options={C.EDGE_FNS.map((f) => ({ value: f.id, label: f.label, disabled: ctx.isMapEdge(e) && !f.map }))} />
                <span className="nb-edge-val mono">{e.params.w && e.params.w.data && e.params.w.data.length === 1 ? fmtNum(e.params.w.data[0]) : ''}</span>
              </div>
            ))}
          </div>
        </Section>
      )}

      {node.type === 'conv' && (
        <>
          <Section title="Kernel">
            <KernelEditor node={node} edges={inEdges} />
          </Section>
          <Section title="Settings">
            <Row label="Kernel size"><Select value={String(c.k)} data-role="kernel-size" onChange={(v) => set({ k: Number(v) })} options={[1, 3, 5, 7].map((k) => ({ value: String(k), label: `${k}×${k}` }))} /></Row>
            <Row label="Padding" hint="Same keeps the map's size; valid only uses whole windows"><Select value={c.pad} onChange={(v) => set({ pad: v })} options={[{ value: 'same', label: 'Same' }, { value: 'valid', label: 'Valid' }]} /></Row>
            <Row label="Stride"><Select value={String(c.stride)} onChange={(v) => set({ stride: Number(v) })} options={[{ value: '1', label: '1' }, { value: '2', label: '2' }]} /></Row>
            <Row label="Bias"><Toggle checked={c.bias} onChange={(v) => set({ bias: v })} /></Row>
            <ParamsList owner={node} prefix="" labels={{ b: 'bias b' }} />
            {info && info.shape && <p className="nb-muted">Output: a {info.shape[0]}×{info.shape[1]} feature map.</p>}
          </Section>
        </>
      )}

      {(node.type === 'pool' || node.type === 'gpool') && (
        <Section title="Pooling">
          <Select value={c.mode} onChange={(v) => set({ mode: v })} options={node.type === 'pool' ? [{ value: 'max', label: 'Max of each 2×2' }, { value: 'avg', label: 'Mean of each 2×2' }] : [{ value: 'avg', label: 'Mean of the map' }, { value: 'max', label: 'Max of the map' }]} />
          {info && info.shape && <p className="nb-muted">Output: a {info.shape[0]}×{info.shape[1]} map.</p>}
        </Section>
      )}

      {node.type === 'formula' && (
        <Section title="Formula">
          <FormulaField value={c.expr} placeholder="m*x + b" error={formulaErr(c.expr, C.FORMULA_INPUTS)} onChange={(v) => set({ expr: v.slice(0, 300) })}
            vars={inEdges.length ? `Inputs: ${inEdges.map((e, i) => `x${i + 1} = ${srcName(e)}`).join(', ')}${inEdges.length ? ' (x is x1)' : ''}` : 'Connect inputs: they are x1, x2… (x is x1)'} />
          <ParamsList owner={node} prefix="f." />
        </Section>
      )}

      {node.type === 'output' && (
        <Section title="Prediction">
          <p className="nb-muted">{info && info.loss === 'seq' ? 'At every position, one logit per character of the text: softmax turns them into the chance of each character coming next. The loss is cross-entropy against the character that does.'
            : info && info.loss === 'mse' ? `Regression: the loss is the mean squared error between the prediction and ${data.kind === 'table' ? `${data.target} (scaled to mean 0, spread 1)` : 'y'}.`
            : info && info.loss === 'bce' ? `One logit z: σ(z) is the probability of ${data.classNames[1] || 'class 1'}; the loss is binary cross-entropy.`
              : info && info.loss === 'softmax' ? 'One logit per class, turned into probabilities by softmax; the loss is cross-entropy.'
                : data.task === 'regression' ? 'Connect the node whose value is the prediction.' : `Connect one logit, or one node per class (${data.classes}).`}</p>
          {info && info.loss === 'softmax' && (
            <ol className="nb-classes" start={0}>
              {inEdges.map((e, i) => <li key={e.id}><span className="nb-chip" style={{ background: rgb(CLASS_RGB[i % CLASS_RGB.length]) }} />{data.classNames[i]} ← {srcName(e)}</li>)}
            </ol>
          )}
          {stats && (
            <div className="nb-statgrid">
              <span>Train loss</span><b className="mono">{fmtLoss(stats.train)}</b>
              <span>Test loss</span><b className="mono">{fmtLoss(stats.test)}</b>
              {Number.isFinite(stats.testAcc) && <><span>Test accuracy</span><b className="mono">{fmtPct(stats.testAcc)}</b></>}
            </div>
          )}
        </Section>
      )}

      {node.type === 'loader' && <Section title="Your dataset"><LoaderPanel node={node} /></Section>}

      {node.type === 'resize' && (
        <Section title="Resize">
          <p className="nb-muted top">Makes any picture the size the network reads: enlarged or shrunk smoothly, and trained through like any other node.</p>
          <Row label="Size" hint="The size of what comes out"><Select value={c.size} data-role="resize-size" onChange={(v) => set({ size: v })}
            options={[{ value: 'input', label: data.kind === 'image' && !data.pending ? `The dataset's (${data.raw.H}×${data.raw.W})` : "The dataset's" }, ...[...new Set(['8', '12', '14', '16', '20', '24', '28', '32', '48', '64', ...(c.size === 'input' ? [] : [String(c.size)])])].sort((a, b) => a - b).map((v) => ({ value: v, label: `${v}×${v}` }))]} /></Row>
          <Row label="Fit" hint="What happens to a picture of another shape"><Select value={c.fit} data-role="resize-fit" onChange={(v) => set({ fit: v })} options={C.FITS.map((f) => ({ value: f.id, label: f.label }))} /></Row>
          {data.kind === 'image' && !data.pending && <p className="nb-muted">Try a picture of your own under “Try it” in the sidebar: it reaches this node in its own size.</p>}
        </Section>
      )}

      {(node.type === 'neuron' || node.type === 'conv') && <FollowSection node={node} set={set} />}

      {node.type === 'latent' && <LatentInspector node={node} inEdges={inEdges} set={set} srcName={srcName} stats={stats} />}

      {node.type === 'gate' && <GateInspector node={node} inEdges={inEdges} set={set} srcName={srcName} />}

      {node.type === 'embed' && (
        <Section title="Embedding">
          <p className="nb-muted top">Each character gets {c.dim} learned numbers{c.pos === 'none' ? '' : ', plus some for its position'}. The rest of the network reads these vectors, never the characters.</p>
          <Row label="Size"><Select value={String(c.dim)} data-role="embed-dim" onChange={(v) => set({ dim: Number(v) })} options={[8, 16, 24, 32, 48, 64, 96, 128].map((v) => ({ value: String(v), label: `${v} numbers` }))} /></Row>
          <Row label="Positions" hint="Without them, attention can't tell where a character is"><Select value={c.pos} onChange={(v) => set({ pos: v })} options={[{ value: 'learned', label: 'Learned, one per position' }, { value: 'sine', label: 'Fixed sines (the original)' }, { value: 'none', label: 'None' }]} /></Row>
          {node.params.E && <ArrayParam label={`characters ${node.params.E.shape.join('×')}`} rec={node.params.E} />}
          {node.params.P && c.pos === 'learned' && <ArrayParam label={`positions ${node.params.P.shape.join('×')}`} rec={node.params.P} />}
        </Section>
      )}

      {node.type === 'attention' && (
        <Section title="Self-attention">
          <p className="nb-muted top">Each position asks a question (q) and every position it can see offers a key (k) and a value (v): it takes the values, weighted by how well each key answers. {c.causal ? 'Causal: a position sees only itself and those before it, so it can’t peek at what it predicts.' : ''}</p>
          <Row label="Heads" hint="Several smaller attentions side by side, each free to look for something else"><Select value={String(c.heads)} data-role="heads" onChange={(v) => set({ heads: Number(v) })} options={[1, 2, 4, 8].map((v) => ({ value: String(v), label: String(v) }))} /></Row>
          <Row label="Causal"><Toggle checked={c.causal} onChange={(v) => set({ causal: v })} data-role="causal" /></Row>
          <AttentionMap node={node} />
          {['q', 'k', 'v', 'o'].filter((k) => node.params[k]).map((k) => <ArrayParam key={k} label={`${{ q: 'queries', k: 'keys', v: 'values', o: 'output' }[k]} ${node.params[k].shape.join('×')}`} rec={node.params[k]} />)}
        </Section>
      )}

      {node.type === 'dense' && (
        <Section title="Dense layer">
          <p className="nb-muted top">The same {c.out === 'vocab' ? (data.vocab ? data.vocab.length : '') : c.units} neurons at every position, each reading all of that position's numbers.{c.out === 'vocab' ? ' One per character: as the last layer, these are the logits of the next character.' : ''}</p>
          <Row label="Size"><Select value={c.out === 'vocab' ? 'vocab' : String(c.units)} data-role="dense-size" onChange={(v) => set(v === 'vocab' ? { out: 'vocab' } : { out: 'units', units: Number(v) })}
            options={[...[8, 16, 32, 64, 128, 256].map((v) => ({ value: String(v), label: String(v) })), { value: 'vocab', label: `Vocabulary${data.vocab ? ` (${data.vocab.length})` : ''}` }]} /></Row>
          <Row label="Activation"><Select value={c.act} onChange={(v) => set({ act: v })} options={actOptions(C, false)} /></Row>
          <Row label="Bias"><Toggle checked={c.bias} onChange={(v) => set({ bias: v })} /></Row>
          <ParamsList owner={node} prefix="a." labels={Object.fromEntries(((act && act.params) || []).map((p) => [p.name, p.label || p.name]))} />
          {node.params.W && <ArrayParam label={`weights ${node.params.W.shape.join('×')}`} rec={node.params.W} />}
          {node.params.b && c.bias && <ArrayParam label="biases" rec={node.params.b} />}
        </Section>
      )}

      {node.type === 'norm' && (
        <Section title="Layer norm">
          <p className="nb-muted top">Shifts and scales each position's numbers to mean 0 and spread 1, then applies a learned gain and shift per feature. It keeps deep stacks from blowing up or dying out.</p>
          {node.params.g && <ArrayParam label="gain" rec={node.params.g} />}
          {node.params.b && <ArrayParam label="shift" rec={node.params.b} />}
        </Section>
      )}

      {node.type === 'add' && (
        <Section title="Add">
          <p className="nb-muted top">Adds what comes in. As a residual connection (x + f(x)), a layer only has to learn a change to x, which makes deep networks much easier to train.</p>
          <Row label="Combine"><Select value={c.mode || 'sum'} onChange={(v) => set({ mode: v })} options={C.AGGREGATES.map((a) => ({ value: a.id, label: a.label }))} /></Row>
        </Section>
      )}

      {node.type === 'plot' && <PlotInspector node={node} />}

      {node.type === 'note' && (
        <Section title="Text">
          <textarea className="nb-textarea" value={c.text || ''} rows={5} data-role="note-text" onChange={(e) => { node.cfg.text = e.target.value.slice(0, 2000); ctx.touch(true); }} />
        </Section>
      )}

      {C.COMPUTE.has(node.type) && node.type !== 'output' && !(info && (info.kind === 'seq' || info.kind === 'tokens')) && (
        <Section title="Grow">
          <LayerAdder ids={[node.id]} />
          <button className="nb-btn wide" data-action="plot-node" onClick={() => ctx.plotNodes([node.id])}><Icon name="monitoring" /> Plot in a new graph</button>
        </Section>
      )}
      {hasLatent(node, info) && (
        <Section title="Latent space">
          <button className="nb-btn wide flat" data-action="pca-node" title="Every sample as a point, by this node's own values (PCA past three numbers)" onClick={() => ctx.plotNodes([node.id], 'pca')}><Icon name="3d_rotation" /> See it in 3-D (PCA)</button>
          {(!info || !info.shape) && !(info && info.kind === 'seq') && <p className="nb-muted">{node.type === 'output' ? "What the network predicts: every class's chance, or the number." : 'One number per sample, so it is a line. Connect or select more nodes for more dimensions.'}</p>}
        </Section>
      )}
    </div>
  );
};

// A neuron can follow another: its weights are a moving average of the other's instead of learning.
const FollowSection = ({ node, set }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, c = node.cfg;
  const others = ctx.gRef.current.nodes.filter((n) => n.type === node.type && n.id !== node.id && !(n.cfg || {}).follow);
  if (!c.follow && !others.length) return null;
  const gone = c.follow && !others.some((n) => n.id === c.follow);
  return (
    <Section title="Weights">
      <Row label="Follow" hint="Instead of learning, copy another node's weights as a moving average">
        <Select value={c.follow || ''} data-role="follow" onChange={(v) => set({ follow: v || undefined, ema: Number.isFinite(c.ema) ? c.ema : 0.99 })}
          options={[{ value: '', label: 'Nothing: it learns' }, ...(gone ? [{ value: c.follow, label: `${c.follow} (can’t be followed)`, disabled: true }] : []), ...others.map((n) => ({ value: n.id, label: `${nodeTitle(C, n)} (${n.id})` }))]} />
      </Row>
      {c.follow && <Row label="Keep per step" hint="After each step: weight = keep × itself + (1 − keep) × the followed one. 0 copies it"><NumField value={c.ema} step={0.01} data-role="ema" onChange={(v) => set({ ema: clamp(v, 0, 0.9999) })} /></Row>}
      {c.follow && <p className="nb-muted">No gradient reaches it. Its inputs pair up with the followed node's, in order.</p>}
    </Section>
  );
};

const LatentInspector = ({ node, inEdges, set, srcName, stats }) => {
  const ctx = React.useContext(Ctx), c = node.cfg;
  const isTarget = (e) => (e.cfg || {}).port === 'if';
  const setPort = (e, port) => ctx.commit(() => { const cfg = { ...(e.cfg || {}) }; if (port === 'if') cfg.port = 'if'; else delete cfg.port; e.cfg = cfg; });
  const preds = inEdges.filter((e) => !isTarget(e)), targets = inEdges.filter(isTarget);
  return (
    <>
      <Section title="Latent loss">
        <p className="nb-muted top">The squared distance between the predictions (upper port) and their targets (lower port), added to what training minimizes. It needs no labels. Targets get no gradient: the network learns to predict them, not to move them.</p>
        <Row label="Weight" hint="How much it counts next to the output's loss. 0 turns it off"><NumField value={c.weight} step={0.1} data-role="latent-weight" onChange={(v) => set({ weight: clamp(v, 0, 1000) })} /></Row>
        <Row label="Direction only" hint="Scale both sides to length 1 first, so only their direction counts"><Toggle checked={c.norm !== false} data-role="latent-norm" onChange={(v) => set({ norm: v })} /></Row>
        <Row label="Spread" hint="Also ask the predictions to vary from sample to sample, each in its own way. Without it, everything can collapse to the same numbers"><NumField value={c.spread || 0} step={0.1} data-role="latent-spread" onChange={(v) => set({ spread: clamp(v, 0, 1000) })} /></Row>
        {stats && Number.isFinite(stats.testLatent) && <div className="nb-statgrid"><span>Distance, test</span><b className="mono" data-status="latent">{fmtLoss(stats.testLatent)}</b></div>}
      </Section>
      {inEdges.length > 0 && (
        <Section title={`Pairs (${preds.length} and ${targets.length})`}>
          <div className="nb-edge-list">
            {[...preds, ...targets].map((e) => (
              <div key={e.id} className="nb-edge-item">
                <button className="nb-linkish" onClick={() => ctx.select([e.id])} title="Select this edge">{srcName(e)}</button>
                <Select value={isTarget(e) ? 'if' : 'in'} data-role="latent-port" onChange={(v) => setPort(e, v)} options={[{ value: 'in', label: 'Prediction' }, { value: 'if', label: 'Target' }]} />
                <span className="nb-edge-val mono">{(isTarget(e) ? targets : preds).indexOf(e) + 1}</span>
              </div>
            ))}
          </div>
        </Section>
      )}
    </>
  );
};

const GateInspector = ({ node, inEdges, set, srcName }) => {
  const ctx = React.useContext(Ctx), net = ctx.netRef.current, viz = ctx.vizRef.current, c = node.cfg;
  const info = net && net.info.get(node.id), inLoop = !!(info && info.inLoop);
  const passes = viz && viz.passes && viz.passes.get(node.id);
  let stat = null;
  if (passes && passes.size) {
    let lo = Infinity, hi = -Infinity, sum = 0;
    for (const v of passes.data) { lo = Math.min(lo, v); hi = Math.max(hi, v); sum += v; }
    stat = { lo, hi, mean: sum / passes.size };
  }
  const setPort = (e, port) => ctx.commit(() => { const cfg = { ...(e.cfg || {}) }; if (port === 'if') cfg.port = 'if'; else delete cfg.port; e.cfg = cfg; });
  return (
    <>
      <Section title="Gate">
        <p className="nb-muted top">{inLoop
          ? 'g = σ(Σ wᵢ·condᵢ + c), for each sample. Where g is near 0 the loop stops: its nodes keep the values they have. Where it’s near 1, the loop runs again with the gate’s value fed back. The value passes on unchanged.'
          : 'out = value × g, where g = σ(Σ wᵢ·condᵢ + c). Values go into the upper port, conditions into the lower one; with no value the gate gives g itself.'}</p>
        <Row label="Hard" hint="g is exactly 0 or 1 going forward; it still learns, through the sigmoid's slope (a straight-through estimate)"><Toggle checked={c.hard} onChange={(v) => set({ hard: v })} data-role="gate-hard" /></Row>
        {inLoop && <Row label="Cost per pass" hint="Added to the loss for every pass, so the network learns to stop early where it can"><NumField value={c.cost || 0} step={0.001} data-role="gate-cost" onChange={(v) => set({ cost: clamp(v, 0, 1) })} /></Row>}
        <ParamsList owner={node} prefix="" labels={{ c: 'bias c' }} />
        {stat && <p className="nb-muted" data-role="gate-passes">Passes per plotted sample: {fmtNum(stat.lo)} to {fmtNum(stat.hi)}, {fmtNum(stat.mean)} on average.</p>}
      </Section>
      {inEdges.length > 0 && (
        <Section title={`Inputs (${inEdges.length})`}>
          <div className="nb-edge-list">
            {inEdges.map((e) => (
              <div key={e.id} className="nb-edge-item">
                <button className="nb-linkish" onClick={() => ctx.select([e.id])} title="Select this edge">{srcName(e)}</button>
                <Select value={(e.cfg || {}).port === 'if' ? 'if' : 'in'} data-role="gate-port" onChange={(v) => setPort(e, v)} options={[{ value: 'in', label: 'Value' }, { value: 'if', label: 'Condition' }]} />
                <span className="nb-edge-val mono">{(e.cfg || {}).port === 'if' && e.params.w && e.params.w.data && e.params.w.data.length === 1 ? fmtNum(e.params.w.data[0]) : ''}</span>
              </div>
            ))}
          </div>
        </Section>
      )}
    </>
  );
};

// Attention weights of one sample, T×T: row i is where position i looks. With the characters
// along the edges when there's room.
function drawAttention(g, attn, s, head, x, y, size, chars, th) {
  const { P, H, T } = attn, cell = size / T, b = Math.max(0, Math.min(s, P.length / (H * T * T) - 1));
  let max = 1e-9;
  const val = (i, j) => {
    if (head >= 0) return P[((b * H + head) * T + i) * T + j];
    let v = 0;
    for (let h = 0; h < H; h++) v += P[((b * H + h) * T + i) * T + j];
    return v / H;
  };
  for (let i = 0; i < T; i++) for (let j = 0; j < T; j++) max = Math.max(max, val(i, j));
  for (let i = 0; i < T; i++) for (let j = 0; j < T; j++) {
    g.fillStyle = rgb(mix(th.mid, POS, Math.sqrt(val(i, j) / max)));
    g.fillRect(x + j * cell, y + i * cell, Math.ceil(cell), Math.ceil(cell));
  }
  if (chars && cell >= 7) {
    g.font = `${Math.min(10, cell - 1)}px ${MONO}`; g.fillStyle = th.text3; g.textAlign = 'center'; g.textBaseline = 'middle';
    for (let i = 0; i < T; i++) { g.fillText(chars[i] || '', x - 6, y + (i + 0.5) * cell); g.fillText(chars[i] || '', x + (i + 0.5) * cell, y - 6); }
    g.textAlign = 'left';
  }
}

const AttentionMap = ({ node }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  const [head, setHead] = useState(-1);
  const heads = node.cfg.heads || 1;
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const th = theme(cv.ownerDocument), g = prep(cv, 252, 252), viz = ctx.vizRef.current;
    g.fillStyle = th.bg; roundRect(g, 0, 0, 252, 252, 10); g.fill();
    const attn = viz && viz.attn && viz.attn.get(node.id);
    if (!attn) { g.fillStyle = th.text3; g.font = `11px ${FONT}`; g.fillText('Shown once the network runs', 12, 20); return; }
    const data = ctx.dataRef.current, s = clamp(ctx.env().sample, 0, viz.batch.B - 1), tok = viz.batch.feature('tokens');
    const chars = tok ? Array.from({ length: attn.T }, (_, t) => data.classNames[tok.data[s * attn.T + t]] || '') : null;
    drawAttention(g, attn, s, Math.min(head, attn.H - 1), 18, 18, 226, chars, th);
  });
  return (
    <div className="nb-attn" data-role="attention-map">
      <canvas ref={ref} className="nb-curve" style={{ width: 252, height: 252 }} />
      <Row label="Showing"><Select value={String(head)} onChange={(v) => setHead(Number(v))} options={[{ value: '-1', label: heads > 1 ? 'All heads (mean)' : 'The head' }, ...(heads > 1 ? Array.from({ length: heads }, (_, h) => ({ value: String(h), label: `Head ${h + 1}` })) : [])]} /></Row>
      <p className="nb-muted">Row: a position of the sample; blue: where it looks. Step through samples in the sidebar.</p>
    </div>
  );
};

const PlotInspector = ({ node }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, g = ctx.gRef.current;
  const series = g.edges.filter((e) => e.to === node.id);
  return (
    <Section title="Graph">
      <Row label="Shows"><Select value={node.cfg.mode} onChange={(v) => ctx.commit(() => { node.cfg.mode = v; }, { compile: false })} data-role="plot-mode" options={[{ value: 'auto', label: 'Connected nodes' }, { value: 'pca', label: 'Their latent space (3-D PCA)' }, { value: 'loss', label: 'Loss while training' }]} /></Row>
      {node.cfg.mode === 'pca' && <p className="nb-muted">Each sample is a point, placed by all the values of the connected nodes, flattened into one list. Up to three numbers are drawn as they are: a line, a flat picture, a space. For more, the axes are the three directions in which the lists differ most (principal components), each with its share. Drag the graph to turn it.</p>}
      {node.cfg.mode !== 'loss' && (series.length ? (
        <ul className="nb-series">
          {series.map((e, i) => (
            <li key={e.id}>{node.cfg.mode !== 'pca' && <span className="nb-chip" style={{ background: SERIES[i % SERIES.length] }} />}{nodeTitle(C, g.nodes.find((n) => n.id === e.from) || {})}
              <button className="nb-icon-btn small" title="Remove from the graph" onClick={() => ctx.commit((gr) => { gr.edges = gr.edges.filter((x) => x.id !== e.id); }, { compile: false })}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      ) : <p className="nb-muted">Drag from a node's right port onto this graph to plot it. Each connection gets its own color.</p>)}
    </Section>
  );
};

const EdgeInspector = ({ edge }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, g = ctx.gRef.current, net = ctx.netRef.current;
  const from = g.nodes.find((n) => n.id === edge.from), to = g.nodes.find((n) => n.id === edge.to);
  if (!from || !to) return null;
  const role = C.edgeRole(to.type, edge), isMap = ctx.isMapEdge(edge);
  const activeLoop = !!(edge.loop && net && net.delayed && net.delayed.has(edge.id));
  const setCfg = (patch) => ctx.commit(() => { const cfg = { ...(edge.cfg || {}), ...patch }; for (const k of Object.keys(cfg)) if (cfg[k] === undefined) delete cfg[k]; edge.cfg = cfg; });
  const fnDef = C.EDGE_FN[edge.fn || 'linear'] || C.EDGE_FN.linear;
  const formulaErr = (expr) => { try { C.parseFormula(expr, ['x']); return ''; } catch (e) { return errMsg(e); } };
  const labels = { w: 'w', b: 'b', c1: 'c₁', c2: 'c₂', c3: 'c₃', a: 'a', p: 'φ', mu: 'μ', s: 's', v: 'gate weight v' };
  if (fnDef.id === 'sine') labels.w = 'ω';
  return (
    <div className="nb-inspector-body" data-inspect={edge.id}>
      <div className="nb-insp-head">
        <Icon name="arrow_right_alt" />
        <span className="nb-title-text">{nodeTitle(C, from)} → {nodeTitle(C, to)}</span>
        <span className="nb-id">{edge.id}</span>
      </div>
      {role === 'fn' && (
        <Section title="Edge function">
          <Select value={edge.fn || 'linear'} data-role="edge-fn" onChange={(v) => ctx.commit(() => { edge.fn = v; })}
            options={C.EDGE_FNS.map((f) => ({ value: f.id, label: `${f.label}   ${f.math}`, disabled: isMap && !f.map }))} />
          {isMap ? <WeightMap rec={edge.params.w || { shape: [1, 1], data: null }} /> : <EdgePlot edge={edge} />}
          <p className="nb-muted">{isMap ? 'An image reaches a neuron through one weight per pixel. Blue pixels add, orange ones subtract.' : `φ(x) = ${fnDef.math}. The shaded band is where its input falls.`}</p>
          {edge.fn === 'formula' && <FormulaField value={(edge.cfg || {}).expr || 'w*x'} placeholder="a*x^2 + b*x" vars="x is the edge's input" error={formulaErr((edge.cfg || {}).expr || 'w*x')} onChange={(v) => ctx.commit(() => { edge.cfg = { ...(edge.cfg || {}), expr: v.slice(0, 300) }; })} />}
          {edge.fn === 'spline' && (
            <Row label="Points"><Select value={String((edge.cfg || {}).knots || 8)} onChange={(v) => ctx.commit(() => { resampleSpline(C, edge, Number(v)); })} options={[4, 6, 8, 12, 16, 24].map((k) => ({ value: String(k), label: String(k) }))} /></Row>
          )}
          {!isMap && <ParamsList owner={edge} prefix="" labels={labels} />}
          {edge.fn === 'formula' && <ParamsList owner={edge} prefix="f." />}
          {edge.params.c && edge.params.c.data && edge.params.c.data.length > 1 && <ArrayParam label="spline points" rec={edge.params.c} />}
          {isMap && edge.params.w && <ArrayParam label="weights" rec={edge.params.w} />}
        </Section>
      )}
      {role === 'kernel' && (
        <Section title="Kernel slice">
          <KernelEditor node={to} edges={g.edges.filter((e) => e.to === to.id)} onlyEdge={edge} />
          <p className="nb-muted">This edge is one slice of {nodeTitle(C, to)}'s kernel. Select the conv neuron to see all of them.</p>
        </Section>
      )}
      {role === 'cond' && (
        <Section title="Condition">
          {isMap ? <WeightMap rec={edge.params.w || { shape: [1, 1], data: null }} /> : null}
          <p className="nb-muted">{nodeTitle(C, from)} counts towards the gate's g = σ(Σ wᵢ·condᵢ + c) with {isMap ? 'one weight per pixel' : 'weight w'}.</p>
          {!isMap && <ParamsList owner={edge} prefix="" labels={{ w: 'w' }} />}
          {isMap && edge.params.w && <ArrayParam label="weights" rec={edge.params.w} />}
        </Section>
      )}
      {to.type === 'gate' && (
        <Section title="Gate port">
          <Select value={(edge.cfg || {}).port === 'if' ? 'if' : 'in'} data-role="edge-port" onChange={(v) => setCfg({ port: v === 'if' ? 'if' : undefined })}
            options={[{ value: 'in', label: 'Value: passes through the gate' }, { value: 'if', label: 'Condition: decides how open it is' }]} />
        </Section>
      )}
      {to.type === 'latent' && (
        <Section title="Port">
          <Select value={(edge.cfg || {}).port === 'if' ? 'if' : 'in'} data-role="edge-port" onChange={(v) => setCfg({ port: v === 'if' ? 'if' : undefined })}
            options={[{ value: 'in', label: 'Prediction: learns to match its target' }, { value: 'if', label: 'Target: what to match, without a gradient' }]} />
        </Section>
      )}
      {edge.loop && (
        <Section title="Loop">
          <Row label="Passes" hint="How many times the loop may run. A gate in the loop can stop it sooner, sample by sample">
            <Select value={String((edge.cfg || {}).passes || C.DEFAULT_PASSES)} data-role="loop-passes" onChange={(v) => setCfg({ passes: Number(v) })}
              options={Array.from({ length: C.MAX_PASSES }, (_, i) => ({ value: String(i + 1), label: i ? `${i + 1} passes` : '1 pass (no loop)' }))} />
          </Row>
          <p className="nb-muted">{activeLoop
            ? `Each pass, ${nodeTitle(C, to)} reads ${nodeTitle(C, from)}'s value from the pass before (zeros on the first). A loop with several loop edges runs as many passes as the largest of them.`
            : 'This edge closes no loop now (the path back was deleted), so it passes its value on directly.'}</p>
        </Section>
      )}
      {role === 'probe' && <p className="nb-muted nb-pad">This connection only draws {nodeTitle(C, from)} on the graph. It doesn't change the network.</p>}
      {role === 'wire' && !edge.loop && to.type !== 'gate' && <p className="nb-muted nb-pad">This edge passes the value on as it is.</p>}
      <div className="nb-pad"><button className="nb-btn danger" data-action="delete-edge" onClick={() => ctx.removeIds([edge.id])}><Icon name="delete" /> Delete edge</button></div>
      {void net}
    </div>
  );
};

// Keeps a spline's shape when its number of points changes.
function resampleSpline(C, edge, n) {
  const rec = edge.params.c;
  edge.cfg = { ...(edge.cfg || {}), knots: n };
  if (!rec || !rec.data) return;
  const { xs, ys } = edgeCurve(C, edge, null, C.SPLINE_LO, C.SPLINE_HI, n);
  edge.params.c = { shape: [n], data: Float64Array.from(ys), learnable: rec.learnable };
  void xs;
}

const Summary = ({ stats }) => {
  const ctx = React.useContext(Ctx), g = ctx.gRef.current, net = ctx.netRef.current;
  const ref = useRef(null);
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const gg = prep(cv, 252, 150), th = theme(cv.ownerDocument);
    gg.fillStyle = th.bg; roundRect(gg, 0, 0, 252, 150, 10); gg.fill();
    plotLoss(gg, 252, 150, ctx.trainerRef.current.history, th, true);
  });
  const learnable = net ? net.params.filter((p) => p.t.rg).reduce((s, p) => s + p.rec.data.length, 0) : 0;
  const problems = net ? [...net.info].filter(([id, v]) => v.error && g.nodes.some((n) => n.id === id)) : [];
  return (
    <div className="nb-inspector-body" data-inspect="">
      <Section title="Loss">
        <canvas ref={ref} className="nb-curve" style={{ width: 252, height: 150 }} data-role="loss-chart" />
        {stats && Number.isFinite(stats.testAcc) && <p className="nb-muted">Accuracy: {fmtPct(stats.trainAcc)} on training data, {fmtPct(stats.testAcc)} on test data.</p>}
      </Section>
      <Section title="Network">
        <div className="nb-statgrid">
          <span>Nodes</span><b className="mono">{g.nodes.length}</b>
          <span>Edges</span><b className="mono">{g.edges.length}</b>
          <span>Learnable numbers</span><b className="mono">{learnable}</b>
        </div>
        {problems.length > 0 && (
          <ul className="nb-problems">
            {problems.slice(0, 6).map(([id, v]) => <li key={id}><button className="nb-linkish" onClick={() => ctx.select([id])}>{nodeTitle(ctx.C, g.nodes.find((n) => n.id === id))}</button>: {v.error}</li>)}
          </ul>
        )}
      </Section>
      <Section title="How to">
        <ul className="nb-tips">
          <li>Add nodes from the left, or double-click the canvas.</li>
          <li>Drag from a node's right port to another node to connect them. Let go on empty canvas to add a node there.</li>
          <li>Connect back to an earlier node, or to the same one, to make a loop: that edge carries the value from the pass before. Put a Gate in the loop to let each sample decide when to stop.</li>
          <li>Try it in the sidebar runs the network on your own values or picture. Right-click a node to see its latent space in 3-D.</li>
          {ctx.dataRef.current.kind === 'text' && <li>Once it has trained a while, type a beginning under Generate in the sidebar and let it write the rest.</li>}
          <li>Connect nodes to a Graph to plot them, each in its own color.</li>
          <li>Click a node or an edge to change it. Shift-click or shift-drag to select several.</li>
          <li>Scroll to move around, {MOD}scroll or pinch to zoom, F to fit.</li>
          <li>Space plays and pauses; Delete removes; {MOD}Z undoes.</li>
        </ul>
      </Section>
    </div>
  );
};

const MultiInspector = ({ ids }) => {
  const ctx = React.useContext(Ctx), g = ctx.gRef.current;
  const nodes = g.nodes.filter((n) => ids.includes(n.id));
  return (
    <div className="nb-inspector-body" data-inspect="many">
      <div className="nb-insp-head"><Icon name="select_all" /><span className="nb-title-text">{ids.length} selected</span></div>
      {nodes.some((n) => ctx.C.COMPUTE.has(n.type) && n.type !== 'output') && (
        <Section title="Grow">
          <p className="nb-muted">Adds a layer to the right, fully connected from the selected nodes.</p>
          <LayerAdder ids={nodes.filter((n) => ctx.C.COMPUTE.has(n.type) && n.type !== 'output').map((n) => n.id)} />
          <button className="nb-btn wide" data-action="plot-node" onClick={() => ctx.plotNodes(nodes.filter((n) => ctx.C.COMPUTE.has(n.type)).map((n) => n.id))}><Icon name="monitoring" /> Plot them in a new graph</button>
          <button className="nb-btn wide" data-action="pca-node" title="Their values together as one space: every sample as a point" onClick={() => ctx.plotNodes(nodes.filter((n) => hasLatent(n, ctx.netRef.current.info.get(n.id))).map((n) => n.id), 'pca')}><Icon name="3d_rotation" /> See them in 3-D (PCA)</button>
        </Section>
      )}
      <Section title="Arrange">
        <button className="nb-btn wide" onClick={() => ctx.alignColumn(nodes.map((n) => n.id))}><Icon name="view_column" /> Line up in a column</button>
        <button className="nb-btn wide" onClick={() => ctx.duplicate(ids)}><Icon name="content_copy" /> Duplicate</button>
        <button className="nb-btn wide danger" onClick={() => ctx.removeIds(ids)}><Icon name="delete" /> Delete</button>
      </Section>
    </div>
  );
};

// ── Canvas: nodes and edges ──────────────────────────────────────────────────────────────────
const NodeThumb = ({ node }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  useDrawer(() => { if (ref.current) drawThumb(ref.current, node, ctx.env()); });
  return <canvas ref={ref} className="nb-thumb" style={{ width: 64, height: 64 }} />;
};

const KernelStrip = ({ node }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const edges = ctx.gRef.current.edges.filter((e) => e.to === node.id && e.params && e.params.k && e.params.k.data);
    const th = theme(cv.ownerDocument), g = prep(cv, 72, 16);
    if (!edges.length) return;
    const K = edges[0].params.k.shape[0], cell = Math.max(1, Math.min(Math.floor(14 / K), Math.floor((72 - (edges.length - 1) * 3) / edges.length / K)));
    let abs = 1e-9;
    for (const e of edges) for (const v of e.params.k.data) abs = Math.max(abs, Math.abs(v));
    let x = Math.max(0, (72 - edges.length * (K * cell + 3) + 3) / 2);
    for (const e of edges.slice(0, 8)) { drawKernel(g, e.params.k.data, K, abs, x, (16 - K * cell) / 2, cell, th, -1); x += K * cell + 3; }
  });
  return <canvas ref={ref} className="nb-kstrip" style={{ width: 72, height: 16 }} data-role="kernel-strip" title="Its kernel: one slice per input map" />;
};

const PlotBody = ({ node }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null), C = ctx.C, g = ctx.gRef.current;
  const series = g.edges.filter((e) => e.to === node.id).map((e, i) => ({ from: e.from, color: SERIES[i % SERIES.length], label: nodeTitle(C, g.nodes.find((n) => n.id === e.from) || {}) }));
  useDrawer(() => {
    const el = ref.current;
    if (!el) return;
    drawPlot(el, node, ctx.env(), series, ctx.hoverRef.current.get(node.id));
    if (node.cfg.mode === 'pca') { const flat = isFlat(ctx.pcaRef.current.get(node.id)); el.classList.toggle('spin', !flat); el.title = flat ? '' : 'Drag to turn it, double-click to turn it back'; }
  });
  const data = ctx.dataRef.current, pca = node.cfg.mode === 'pca', isImage = (data.kind === 'image' || data.kind === 'text' || !!data.loader) && node.cfg.mode !== 'loss' && !pca;
  const W = Math.max(40, (node.w || 300) - 2), H = Math.max(40, (node.h || 230) - PLOT_HEAD - 2);
  return (
    <>
      <div className="nb-plot-head">
        <span className="nb-plot-title">{nodeTitle(C, node)}</span>
        <div className="nb-legend">
          {node.cfg.mode !== 'loss' && series.map((s, i) => <span key={i} className="nb-legend-item" title={s.label}>{!pca && <span className="nb-chip" style={{ background: s.color }} />}{s.label}</span>)}
        </div>
        {isImage && (
          <div className="nb-sample" onMouseDown={(e) => e.stopPropagation()}>
            <button className="nb-icon-btn small" data-action="prev-sample" title="Previous sample" onClick={() => ctx.stepSample(-1)}><Icon name="chevron_left" /></button>
            <button className="nb-icon-btn small" data-action="next-sample" title="Next sample" onClick={() => ctx.stepSample(1)}><Icon name="chevron_right" /></button>
          </div>
        )}
      </div>
      <canvas ref={ref} className={`nb-plot-canvas${pca ? ' spin' : ''}`} style={{ width: W, height: H }} data-role="plot"
        onMouseDown={pca ? (e) => ctx.onSpin(e, node) : undefined} onDoubleClick={pca ? () => ctx.resetSpin(node) : undefined}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(), z = r.width / W; ctx.hoverRef.current.set(node.id, { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z }); ctx.requestDraw(); }}
        onMouseLeave={() => { ctx.hoverRef.current.delete(node.id); ctx.requestDraw(); }} />
    </>
  );
};

const NodeView = React.memo(({ node, selected, error, sub, title, hasIn, hasOut }) => {
  const ctx = React.useContext(Ctx);
  const [w, h] = ctx.C.nodeSize(node);
  const compute = ctx.C.COMPUTE.has(node.type);
  return (
    <div className={`nb-node t-${node.type}${(node.cfg || {}).follow ? ' follows' : ''}${selected ? ' sel' : ''}${error ? ' err' : ''}`} data-node-id={node.id} data-node-type={node.type}
      style={{ left: node.x, top: node.y, width: w, height: h }}
      onMouseDown={(e) => ctx.onNodeDown(e, node.id)} onContextMenu={(e) => ctx.onNodeMenu(e, node.id)} onDoubleClick={node.type === 'loader' ? () => ctx.editLoader(node.id) : undefined}>
      {hasIn && !PORT_LABELS[node.type] && <div className="nb-port in" data-port="in" />}
      {hasIn && PORT_LABELS[node.type] && (
        <>
          <div className="nb-port in" data-port="in" style={{ top: `${GATE_PORTS.in * 100}%` }} /><span className="nb-port-label" style={{ top: `${GATE_PORTS.in * 100}%` }}>{PORT_LABELS[node.type][0]}</span>
          <div className="nb-port in cond" data-port="if" style={{ top: `${GATE_PORTS.if * 100}%` }} /><span className="nb-port-label" style={{ top: `${GATE_PORTS.if * 100}%` }}>{PORT_LABELS[node.type][1]}</span>
        </>
      )}
      {hasOut && <div className="nb-port out" data-port="out" title="Drag to connect" onMouseDown={(e) => ctx.onPortDown(e, node.id)} />}
      {compute && (
        <>
          <div className="nb-node-title" title={title}>{title}</div>
          <NodeThumb node={node} />
          {node.type === 'conv' && <KernelStrip node={node} />}
          <div className="nb-node-sub">{sub}</div>
          {error && <span className="nb-badge" title={error}>!</span>}
        </>
      )}
      {node.type === 'plot' && (
        <>
          <PlotBody node={node} />
          <div className="nb-resize" title="Resize" onMouseDown={(e) => ctx.onResizeDown(e, node.id)} />
        </>
      )}
      {node.type === 'note' && (
        <>
          <div className="nb-note-text">{node.cfg.text}</div>
          <div className="nb-resize" title="Resize" onMouseDown={(e) => ctx.onResizeDown(e, node.id)} />
        </>
      )}
    </div>
  );
}, (a, b) => a.node === b.node && a.selected === b.selected && a.error === b.error && a.sub === b.sub && a.title === b.title && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.ver === b.ver);

// Nodes with two in-ports (core's TWO_PORTS). A gate: its value (upper) and its conditions (lower).
// A latent loss: predictions and their targets.
const PORT_LABELS = { gate: ['value', 'if'], latent: ['guess', 'target'] };
const GATE_PORTS = { in: 0.33, if: 0.72 };
const port = (C, n, side, edge) => {
  const [w, h] = C.nodeSize(n);
  if (side === 'out') return [n.x + w, n.y + (n.type === 'plot' ? 15 : h / 2)];
  if (C.TWO_PORTS.has(n.type)) return [n.x, n.y + h * (edge && (edge.cfg || {}).port === 'if' ? GATE_PORTS.if : GATE_PORTS.in)];
  return [n.x, n.y + (n.type === 'plot' ? 15 : h / 2)];
};
// A loop edge arcs over the top of the nodes it spans.
const arc = (sx, sy, tx, ty, top) => {
  const midx = (sx + tx) / 2;
  return { d: `M${sx},${sy} C${sx + 60},${sy} ${sx + 60},${top} ${midx},${top} C${tx - 60},${top} ${tx - 60},${ty} ${tx},${ty}`, mid: [midx, top] };
};
const bezier = (sx, sy, tx, ty) => {
  const dx = Math.max(40, Math.abs(tx - sx) / 2);
  return { d: `M${sx},${sy} C${sx + dx},${sy} ${tx - dx},${ty} ${tx},${ty}`, mid: [(sx + 3 * (sx + dx) + 3 * (tx - dx) + tx) / 8, (sy + 3 * sy + 3 * ty + ty) / 8] };
};

// A small picture on an edge: the function it learned, or its kernel / weight-map pixels.
const EdgeGlyph = ({ edge, kind, x, y, selected }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  const size = kind === 'curve' ? [44, 26] : [24, 24];
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const th = theme(cv.ownerDocument), g = prep(cv, size[0], size[1]);
    g.fillStyle = th.light ? 'rgba(255,255,255,0.92)' : 'rgba(28,29,34,0.92)';
    roundRect(g, 0, 0, size[0], size[1], 6); g.fill();
    if (kind === 'curve') {
      const viz = ctx.vizRef.current, r = viz && viz.ranges.get(edge.from);
      const { xs, ys } = edgeCurve(ctx.C, edge, ctx.netRef.current, r ? Math.min(r.lo, -1) : -3, r ? Math.max(r.hi, 1) : 3, 32);
      drawFunction(g, size[0], size[1], xs, ys, th, { pad: 4, lineWidth: 1.5, axes: true });
    } else {
      const rec = kind === 'kernel' ? edge.params.k : edge.params.w;
      if (!rec || !rec.data) return;
      const [H, W] = rec.shape;
      let abs = 1e-9;
      for (const v of rec.data) abs = Math.max(abs, Math.abs(v));
      blit(g, W, H, (i) => divColor(rec.data[i] / abs, th), 3, 3, size[0] - 6, size[1] - 6, false);
    }
  });
  return (
    <canvas ref={ref} className={`nb-glyph${selected ? ' sel' : ''}`} data-edge-glyph={edge.id} style={{ left: x - size[0] / 2, top: y - size[1] / 2, width: size[0], height: size[1] }}
      onMouseDown={(e) => { e.stopPropagation(); ctx.select(e.shiftKey ? [...ctx.selRef.current, edge.id] : [edge.id]); }} />
  );
};

// Edge widths and colors follow the weights while training, without a re-render.
function styleEdges(ctx) {
  const C = ctx.C, th = theme(ctx.docRef.current), byId = new Map(ctx.gRef.current.nodes.map((n) => [n.id, n]));
  for (const e of ctx.gRef.current.edges) {
    const el = ctx.edgeEls.get(e.id), t = byId.get(e.to);
    if (!el || !t || t.type === 'plot') continue;
    const fn = e.fn || 'linear', role = C.edgeRole(t.type, e);
    const w = (role === 'cond' || (role === 'fn' && ['linear', 'affine'].includes(fn))) && e.params.w && e.params.w.data && e.params.w.data.length === 1 ? e.params.w.data[0] : null;
    if (w == null) { el.style.stroke = th.edge; el.style.strokeWidth = '1.5'; continue; }
    el.style.stroke = rgb(w >= 0 ? POS : NEG, 0.85);
    el.style.strokeWidth = String(clamp(0.6 + Math.abs(w) * 1.8, 0.6, 7));
  }
}

function buildEdges(ctx, sel) {
  const C = ctx.C, g = ctx.gRef.current, net = ctx.netRef.current;
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const plotIndex = new Map();
  const outputOrder = new Map();
  for (const e of g.edges) {
    const t = byId.get(e.to);
    if (!t) continue;
    if (t.type === 'plot') { const k = plotIndex.get(e.to) || 0; plotIndex.set(e.to, k + 1); plotIndex.set(e.id, k); }
    if (t.type === 'output') { const k = outputOrder.get(e.to) || 0; outputOrder.set(e.to, k + 1); outputOrder.set(e.id, k); }
  }
  const glyphs = [];
  const paths = g.edges.map((e) => {
    const s = byId.get(e.from), t = byId.get(e.to);
    if (!s || !t) return null;
    const [sx, sy] = port(C, s, 'out'), [tx, ty] = port(C, t, 'in', e);
    // Loop edges arc over the top; anything else, even right to left, stays an S-curve.
    const { d, mid } = !e.loop ? bezier(sx, sy, tx, ty)
      : arc(sx, sy, tx, ty, s === t ? s.y - 40 : Math.min(s.y, t.y) - 50 - Math.abs(tx - sx) * 0.08);
    const role = C.edgeRole(t.type, e), isSel = sel.includes(e.id);
    const fromMap = !!(net && net.info.get(e.from) && net.info.get(e.from).kind === 'map');
    const activeLoop = !!(e.loop && net && net.delayed && net.delayed.has(e.id));
    if (e.loop) {
      glyphs.push(
        <button key={`${e.id}-loop`} className={`nb-loop-badge${isSel ? ' sel' : ''}${activeLoop ? '' : ' idle'}`} data-loop-badge={e.id} style={{ left: mid[0], top: mid[1] }}
          title={activeLoop ? `Loop edge: up to ${(e.cfg || {}).passes || C.DEFAULT_PASSES} passes` : 'Loop edge, but it closes no loop now: it passes its value on directly'}
          onMouseDown={(ev) => { ev.stopPropagation(); ctx.select(ev.shiftKey ? [...ctx.selRef.current, e.id] : [e.id]); }}>
          ↺ {(e.cfg || {}).passes || C.DEFAULT_PASSES}
        </button>,
      );
    } else if (role === 'kernel' && e.params.k) glyphs.push(<EdgeGlyph key={e.id} edge={e} kind="kernel" x={mid[0]} y={mid[1]} selected={isSel} />);
    else if ((role === 'fn' || role === 'cond') && fromMap && e.params.w && e.params.w.shape.length === 2) glyphs.push(<EdgeGlyph key={e.id} edge={e} kind="map" x={mid[0]} y={mid[1]} selected={isSel} />);
    else if (role === 'fn' && !['linear', 'affine', 'identity'].includes(e.fn || 'linear')) glyphs.push(<EdgeGlyph key={e.id} edge={e} kind="curve" x={mid[0]} y={mid[1]} selected={isSel} />);
    const color = role === 'probe' && (t.cfg || {}).mode !== 'pca' ? SERIES[(plotIndex.get(e.id) || 0) % SERIES.length] : null;
    return (
      <g key={e.id} className={`nb-edge role-${role}${e.loop ? ' loop' : ''}${isSel ? ' sel' : ''}`} data-edge-id={e.id}>
        <path className="nb-edge-hit" d={d} onMouseDown={(ev) => { ev.stopPropagation(); ctx.select(ev.shiftKey ? [...ctx.selRef.current, e.id] : [e.id]); }}
          onContextMenu={(ev) => ctx.onEdgeMenu(ev, e.id)} />
        <path className="nb-edge-line" d={d} ref={(el) => { if (el) ctx.edgeEls.set(e.id, el); else ctx.edgeEls.delete(e.id); }} style={color ? { stroke: color } : undefined} />
        {t.type === 'output' && net && net.info.get(t.id) && net.info.get(t.id).loss === 'softmax' && (
          <text className="nb-edge-label" x={sx + 10} y={sy - 6}>class {outputOrder.get(e.id)}</text>
        )}
      </g>
    );
  });
  return { paths, glyphs };
}

// ── Datasets that load: downloads and the user's files ──────────────────────────────────────
// What core.makeData needs for a downloaded or opened dataset (a "source"), kept for the session
// and shared by every window. Downloads aren't written to the vfs: it keeps an in-memory copy of
// every file for good (AsyncMirror), so tens of MB of images would stay in RAM. The browser's HTTP
// cache keeps them instead (the URLs are pinned to a commit, so a cached copy is always right).
const sources = new Map();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const readAll = async (win, stream) => new Uint8Array(await new win.Response(stream).arrayBuffer());
const decompress = (win, bytes, format) => readAll(win, new win.Blob([bytes]).stream().pipeThrough(new win.DecompressionStream(format)));
const utf8 = (bytes) => new TextDecoder().decode(bytes);
const fmtBytes = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const extOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i).toLowerCase() : ''; };
const toBytes = (buf) => (buf instanceof Uint8Array ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : Uint8Array.from(buf));
const remoteSize = (C, id) => Object.values(C.REMOTE[id].files).reduce((s, f) => s + f.size, 0);
const aborted = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });

// One pinned file: its exact size and sha256, or an error.
async function download(win, file, signal, onBytes) {
  const res = await win.fetch(file.url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'force-cache' });
  if (!res.ok || !res.body) throw new Error(`the server answered ${res.status}`);
  const reader = res.body.getReader(), out = new Uint8Array(file.size);
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > file.size) throw new Error('the file is larger than it should be');
    out.set(value, got);
    got += value.length;
    onBytes(value.length);
  }
  if (got !== file.size) throw new Error('the download was cut short');
  if (hex(await win.crypto.subtle.digest('SHA-256', out)) !== file.sha256) throw new Error("the file isn't the expected one (its checksum differs)");
  return out;
}

async function loadRemote(win, C, id, signal, progress) {
  const R = C.REMOTE[id], files = Object.entries(R.files), total = remoteSize(C, id);
  let got = 0;
  progress({ label: `Downloading ${R.label}`, got, total, unit: 'bytes' });
  const bytes = {};
  for (const [key, f] of files) bytes[key] = await download(win, f, signal, (n) => { got += n; progress({ label: `Downloading ${R.label}`, got, total, unit: 'bytes' }); });
  progress({ label: `Unpacking ${R.label}`, got: total, total, unit: 'bytes' });
  if (R.kind === 'idx') {
    const un = {};
    for (const [key] of files) un[key] = await decompress(win, bytes[key], 'gzip');
    return { ...C.idxImages(un.trainX, un.trainY, un.testX, un.testY, R.classNames), name: R.label };
  }
  return { ...C.parseCSV(utf8(bytes.csv), R.label), target: R.target };
}

// The arrays of an .npz (a zip of .npy files), by name.
async function zipArrays(win, C, bytes) {
  const out = {};
  for (const e of C.zipEntries(bytes)) {
    if (!/\.npy$/i.test(e.name) || Object.keys(out).length >= 16) continue;
    out[baseName(e.name).replace(/\.npy$/i, '')] = C.parseNPY(await C.zipRead(bytes, e, (b) => decompress(win, b, 'deflate-raw')));
  }
  if (!Object.keys(out).length) throw new Error('This .npz holds no arrays');
  return out;
}

// The first sheet of an Excel workbook.
async function readXlsx(win, C, bytes, name) {
  const entries = C.zipEntries(bytes), byName = new Map(entries.map((e) => [e.name, e]));
  const text = async (e) => utf8(await C.zipRead(bytes, e, (b) => decompress(win, b, 'deflate-raw')));
  const num = (e) => Number(/(\d+)\.xml$/.exec(e.name)[1]);
  const sheets = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name)).sort((a, b) => num(a) - num(b));
  if (!sheets.length) throw new Error("This isn't an Excel workbook (.xlsx)");
  const shared = byName.has('xl/sharedStrings.xml') ? C.xlsxSharedStrings(await text(byName.get('xl/sharedStrings.xml'))) : [];
  return C.tableFromRows(C.parseXlsxSheet(await text(sheets[0]), shared), name);
}

// SQLite files, read by sql.js in a hidden frame of the desktop's document (one for every window,
// kept once it's there).
let sqlReady = null;
const loadSql = () => {
  if (sqlReady) return sqlReady;
  sqlReady = (async () => {
    const top = platform.window, frame = top.document.createElement('iframe');
    frame.style.display = 'none';
    frame.title = 'SQLite';
    frame.dataset.nnbSqlite = '';
    top.document.body.appendChild(frame);
    try {
      const fw = frame.contentWindow, script = fw.document.createElement('script');
      const loaded = new Promise((resolve, reject) => { script.onload = resolve; script.onerror = () => reject(new Error("couldn't download the SQLite reader. Check the connection and try again")); });
      script.src = SQLJS.js; script.integrity = SQLJS.sri; script.crossOrigin = 'anonymous';
      fw.document.head.appendChild(script);
      await loaded;
      const wasm = await download(top, SQLJS.wasm, null, () => {}).catch((e) => { throw new Error(`couldn't download the SQLite reader: ${errMsg(e)}`); });
      return await fw.initSqlJs({ wasmBinary: wasm });
    } catch (e) { frame.remove(); throw e; }
  })();
  sqlReady.catch(() => { sqlReady = null; });
  return sqlReady;
};
const isSqlite = (bytes) => bytes.length >= 16 && utf8(bytes.subarray(0, 15)) === 'SQLite format 3' && bytes[15] === 0;
// One table (or view) of a database: `table`, else the table with the most rows. Its names come
// from the file, so they're only ever quoted identifiers. The result also lists the tables.
async function readSqlite(C, bytes, name, table) {
  if (!isSqlite(bytes)) throw new Error("it isn't an SQLite database (or it's encrypted)");
  const SQL = await loadSql(), db = new SQL.Database(bytes), id = (s) => `"${s.replace(/"/g, '""')}"`;
  const rows = (sql) => { const r = db.exec(sql); return r.length ? r[0] : { columns: [], values: [] }; };
  try {
    const tables = rows("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name LIMIT 200").values.map(([n, type]) => {
      // A view's rows aren't counted: that would run it.
      let count = null;
      if (type === 'table') { try { count = Number(rows(`SELECT count(*) FROM ${id(String(n))}`).values[0][0]); } catch (_) { count = 0; } }
      return { name: String(n), rows: count };
    });
    if (!tables.length) throw new Error('it has no tables');
    const pick = tables.find((t) => t.name === table) || tables.slice().sort((a, b) => (b.rows || 0) - (a.rows || 0))[0];
    const out = { name, columns: [], tables, table: pick.name };
    try {
      const r = rows(`SELECT * FROM ${id(pick.name)} LIMIT 100000`);
      const src = C.tableFromRows([r.columns, ...r.values.map((row) => row.map((v) => (v && typeof v === 'object' ? null : v)))], name);
      // Columns of binary data (or of nothing at all) have no values to use.
      Object.assign(out, { columns: src.columns.filter((c) => c.values.some((v) => v !== '' && v != null)) });
    } catch (e) { out.problem = `the table ${pick.name}: ${errMsg(e)}`; }
    return out;
  } finally { db.close(); }
}

// A folder with a subfolder of images per class → 28×28 grayscale images (the centre square of
// each picture). Pictures that don't decode are left out and counted.
async function imageFolder(win, C, dir, signal, progress) {
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
  const classes = fs.readdirSync(dir).filter((n) => !n.startsWith('.') && isDir(`${dir}/${n}`)).sort((a, b) => a.localeCompare(b));
  if (classes.length < 2) throw new Error('Pick a folder with a subfolder per class (two at least), each holding its images');
  if (classes.length > MAX_FOLDER_CLASSES) throw new Error(`It has ${classes.length} subfolders: ${MAX_FOLDER_CLASSES} classes at most`);
  const per = Math.floor(MAX_FOLDER_IMAGES / classes.length), files = [];
  classes.forEach((cls, c) => { for (const f of fs.readdirSync(`${dir}/${cls}`).filter((x) => IMAGE_FILE.test(x)).sort().slice(0, per)) files.push([c, `${dir}/${cls}/${f}`]); });
  if (files.length < 4) throw new Error('Its subfolders hold fewer than 4 images (PNG, JPEG, GIF, WebP or BMP)');
  const S = FOLDER_SIDE, cv = win.document.createElement('canvas');
  cv.width = S; cv.height = S;
  const g = cv.getContext('2d', { willReadFrequently: true });
  const x = new Uint8Array(files.length * S * S), y = new Int32Array(files.length);
  let n = 0, bad = 0;
  for (const [c, p] of files) {
    if (signal.aborted) throw aborted();
    try {
      const bmp = await win.createImageBitmap(new win.Blob([toBytes(fs.readFileSync(p))]));
      const side = Math.min(bmp.width, bmp.height);
      g.fillStyle = '#000'; g.fillRect(0, 0, S, S);
      g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, S, S);
      bmp.close();
      const px = g.getImageData(0, 0, S, S).data, o = n * S * S;
      for (let i = 0; i < S * S; i++) x[o + i] = Math.round(0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]);
      y[n++] = c;
    } catch (_) { bad++; }
    if ((n + bad) % 20 === 0) progress({ label: 'Reading images', got: n + bad, total: files.length, unit: 'images' });
  }
  if (n < 4) throw new Error("Its images couldn't be read");
  return { name: baseName(dir), H: S, W: S, classNames: classes, x: x.subarray(0, n * S * S), y: y.subarray(0, n), n, skipped: bad };
}

async function loadFile(win, C, problem, path, signal, progress, table) {
  const st = fs.statSync(path), name = baseName(path), ext = extOf(name);
  if (st.isDirectory()) {
    if (problem !== 'image') throw new Error(`${name} is a folder: pick a file`);
    return imageFolder(win, C, path, signal, progress);
  }
  if (st.size > MAX_DATA_FILE) throw new Error(`it's too large (${fmtBytes(st.size)}; ${fmtBytes(MAX_DATA_FILE)} at most)`);
  progress({ label: `Reading ${name}`, got: 0, total: 0 });
  const bytes = toBytes(fs.readFileSync(path));
  if (problem === 'text') return { text: utf8(bytes.subarray(0, MAX_TEXT_BYTES)), name };
  if (problem === 'image') {
    if (ext !== '.npz') throw new Error('pick a folder with a subfolder of images per class, or a .npz file with x_train and y_train');
    return C.imagesFromNpz(await zipArrays(win, C, bytes), name);
  }
  if (SQLITE_EXTS.includes(ext) || isSqlite(bytes)) return readSqlite(C, bytes, name, table);
  if (ext === '.xls') throw new Error('old Excel files (.xls) can’t be read: save it as .xlsx or CSV');
  if (ext === '.xlsx') return readXlsx(win, C, bytes, name);
  if (ext === '.npz') return C.tableFromNpz(await zipArrays(win, C, bytes), name);
  if (ext === '.json') return C.parseJSONTable(JSON.parse(utf8(bytes)), name);
  return C.parseCSV(utf8(bytes), name);
}

// Runs a Data loader node's class in its sandbox (sandbox.js) and gives back its items. The files
// it lists are read here: the class gets their bytes, by name.
async function runLoaderNode(win, node, seed, signal, progress) {
  const label = `Running ${loaderName(node.cfg.code)}`, files = [];
  progress({ label, got: 0, total: 0 });
  let total = 0;
  for (const p of node.cfg.files || []) {
    let st = null;
    try { st = fs.statSync(p); } catch (_) { throw new Error(`the file ${p} isn't there`); }
    if (st.isDirectory()) throw new Error(`${p} is a folder: a loader reads files`);
    total += st.size;
    if (total > sandbox().MAX_FILE_BYTES) throw new Error(`its files are too large together (${fmtBytes(sandbox().MAX_FILE_BYTES)} at most)`);
    files.push({ name: baseName(p), bytes: toBytes(fs.readFileSync(p)).slice() });
  }
  return sandbox().runLoader(win.document, { code: node.cfg.code, files, seed }, { signal, onProgress: (got, all) => progress({ label, got, total: all, unit: 'items' }), onFrame: (f) => { win.__nnbSandbox = f; } });
}
// The newest few loader runs are kept: editing code makes a new one each time.
const keepLoaderRuns = () => { const old = [...sources.keys()].filter((k) => k.startsWith('code:')); for (const k of old.slice(0, -3)) sources.delete(k); };

// Where a dataset's source comes from: null for a built-in one, '' for "your file" with no file
// chosen (or no Data loader node), else a key for `sources` (it changes when the file or the
// loader's code does).
const fileStamp = (p) => { try { const st = fs.statSync(p); return `${p}:${st.size}:${+st.mtime}`; } catch (_) { return `${p}:missing`; } };
const sourceKey = (C, dc, graph) => {
  const ds = C.DATASETS[dc.problem].find((d) => d.id === dc.dataset) || {};
  if (ds.remote) return `remote:${dc.dataset}`;
  if (!ds.custom) return null;
  if (dc.problem === 'code') {
    const node = graph && C.loaderNode(graph);
    return node ? `code:${dc.seed}:${(node.cfg.files || []).map(fileStamp).join('|')}:${node.cfg.code}` : '';
  }
  return dc.file ? `file:${dc.problem}:${fileStamp(dc.file)}${dc.table ? `:${dc.table}` : ''}` : '';
};
const noSourceNote = (dc) => (dc.problem === 'code' ? 'Add a Data loader node: it makes the data' : 'Choose a file in the sidebar');

// ── App ──────────────────────────────────────────────────────────────────────────────────────
const normData = (C, c = {}) => {
  const problem = C.PROBLEM[c.problem] ? c.problem : 'classify';
  const list = C.DATASETS[problem];
  const ds = list.find((d) => d.id === c.dataset) || list[0];
  const big = problem === 'image' && !!(ds.remote || ds.custom);
  const out = {
    problem,
    dataset: ds.id,
    noise: clamp(Number(c.noise) || 0, 0, 1),
    trainPct: clamp(Math.round(Number(c.trainPct) || 70), 10, 90),
    n: big ? (IMAGE_SAMPLES.includes(Number(c.n)) ? Number(c.n) : 3000)
      : clamp(Math.round(Number(c.n) || C.PROBLEM[problem].n), 20, problem === 'text' ? 20000 : problem === 'table' ? 5000 : 1000),
    seed: clamp(Math.round(Number(c.seed) || 7), 1, 1e9),
  };
  if (ds.custom && problem !== 'code' && typeof c.file === 'string' && c.file.startsWith('/')) out.file = norm(c.file).slice(0, 1000);
  if (problem === 'table') {
    out.target = typeof c.target === 'string' ? c.target.slice(0, 80) : '';
    if (out.file && typeof c.table === 'string' && c.table) out.table = c.table.slice(0, 200);
  }
  if (problem === 'table' || problem === 'code') {
    out.task = c.task === 'regression' || c.task === 'classify' ? c.task : 'auto';
  }
  if (big) out.size = c.size === 'half' ? 'half' : 'full';
  if (problem === 'text') out.context = C.CONTEXTS.includes(Number(c.context)) ? Number(c.context) : 24;
  return out;
};
const normTrain = (C, c = {}) => ({
  lr: LRS.includes(Number(c.lr)) ? Number(c.lr) : C.DEFAULT_TRAIN.lr,
  optimizer: C.OPTIMIZERS.some((o) => o.id === c.optimizer) ? c.optimizer : C.DEFAULT_TRAIN.optimizer,
  batch: BATCHES.includes(Number(c.batch)) ? Number(c.batch) : C.DEFAULT_TRAIN.batch,
  reg: ['none', 'l1', 'l2'].includes(c.reg) ? c.reg : 'none',
  regRate: REG_RATES.includes(Number(c.regRate)) ? Number(c.regRate) : 0.001,
  clip: CLIPS.includes(Number(c.clip)) ? Number(c.clip) : 5,
  speed: clamp(Math.round(Number(c.speed)), 0, SPEEDS.length - 1) || (c.speed === 0 ? 0 : 1),
});

const readJson = (path) => {
  const st = fs.statSync(path);
  if (st.size > MAX_FILE) throw new Error('This file is too large to be a network');
  return JSON.parse(fs.readFileSync(path, 'utf8'));
};

// What a window showing an app's model draws: an agent's latest states (newest first, from its
// replay memory), or a table's newest test rows (with its training rows while it has few: plotRows).
const VIZ_ROWS = 120;
function agentBatch(C, ag) {
  const n = Math.min(VIZ_ROWS, ag.filled), F = ag.F, cap = ag.cfg.memory, X = [];
  for (let j = 0; j < n; j++) { const i = (ag.pos - 1 - j + cap) % cap; X.push(ag.S.subarray(i * F, i * F + F)); }
  return C.rowsBatch(ag.model.data, X);
}
function liveBatch(C, data) {
  const { idx, nTest } = C.plotRows(data.test, data.train, 200, true);
  return Object.assign(C.batchOf(data, idx), { nTest });
}
const withCurrent = (list, v) => (list.includes(v) || !Number.isFinite(v) ? list : [...list, v].sort((a, b) => a - b));

// attach: a model of the interface for other apps (api.js) that this window shows and edits.
// The app keeps using it: the window shares its graph, data, network and trainer, and doesn't
// save the session. owned: the window opened it from a file (saved by `origin`) and disposes it
// when it closes.
const App = ({ props, win, initialPath, register, attach, owned, origin, note: bootNote }) => {
  const C = core();
  const doc = win.document;
  const rootRef = useRef(null), viewportRef = useRef(null), docRef = useRef(doc);
  const gRef = useRef(null), dataRef = useRef(null), netRef = useRef(null), vizRef = useRef(null);
  const trainerRef = useRef(null), rngRef = useRef(null), hoverRef = useRef(new Map());
  const api = useRef({ drawers: new Set(), edgeEls: new Map() }).current;
  const drawers = api.drawers, edgeEls = api.edgeEls;
  const undoRef = useRef([]), redoRef = useRef([]), seedRef = useRef(1);
  const keyRef = useRef(null), triedRef = useRef(null), rangesRef = useRef(new Map());
  const pcaRef = useRef(new Map()), latentRef = useRef(null), pcaTime = useRef({ at: 0, cost: 0 });
  const drawPending = useRef(false), needViz = useRef(true), saveTimer = useRef(0), dirtyRef = useRef(false);

  // First render: an app's model, last session, a file, or an example.
  const [boot] = useState(() => {
    if (attach) {
      gRef.current = attach.graph; dataRef.current = attach.data; netRef.current = attach.net;
      trainerRef.current = attach.trainer; rngRef.current = attach.rng;
      return { dataCfg: normData(C, { problem: 'table' }), trainCfg: { ...attach.trainCfg, speed: 1 }, view: null, file: owned ? initialPath : '', note: bootNote || '' };
    }
    trainerRef.current = new C.Trainer(1);
    rngRef.current = C.rngFrom(Date.now() % 100000 + 1);
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (_) { /* first run */ }
    let graph = null, dataCfg = null, trainCfg = null, view = null, file = '', note = bootNote || '';
    if (initialPath) {
      try {
        const j = readJson(initialPath);
        graph = C.readGraph(j.graph || j); dataCfg = j.data; trainCfg = j.train; file = initialPath;
      } catch (e) { note = `Couldn't open ${baseName(initialPath)}: ${errMsg(e)}`; }
    }
    if (!graph && saved && saved.graph) {
      try { graph = C.readGraph(saved.graph); dataCfg = saved.data; trainCfg = saved.train; view = saved.view; file = typeof saved.file === 'string' ? saved.file : ''; } catch (_) { graph = null; }
    }
    if (!graph) {
      const t = C.buildTemplate('mlp-circle');
      graph = t.graph; dataCfg = t.data; trainCfg = t.train;
    }
    gRef.current = graph;
    const dc = normData(C, dataCfg), tc = normTrain(C, trainCfg), key = sourceKey(C, dc, graph);
    try { dataRef.current = C.makeData(dc, (key && sources.get(key)) || null); } catch (_) { dataRef.current = dc.problem === 'code' ? C.makeData(dc, null) : C.makeData({ ...dc, dataset: undefined }); }
    if (dc.problem === 'code' && C.loaderNode(graph)) dataRef.current.loaderNode = C.loaderNode(graph).id;
    keyRef.current = key;
    if (key === '') dataRef.current.note = noSourceNote(dc);
    netRef.current = C.compile(graph, dataRef.current, rngRef.current);
    return { dataCfg: dc, trainCfg: tc, view: view && Number.isFinite(view.x) ? { x: view.x, y: view.y, z: clamp(Number(view.z) || 1, 0.2, 2.5) } : null, file, note };
  });

  const [ver, setVer] = useState(0);
  const [sel, setSel] = useState([]);
  const selRef = useRef(sel); selRef.current = sel;
  const [view, setView] = useState(boot.view || { x: 30, y: 10, z: 1 });
  const viewRef = useRef(view); viewRef.current = view;
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false); runningRef.current = running;
  const [stats, setStats] = useState(null);
  const [dataCfg, setDataCfg] = useState(boot.dataCfg);
  const [trainCfg, setTrainCfg] = useState(boot.trainCfg);
  const trainCfgRef = useRef(trainCfg); trainCfgRef.current = trainCfg;
  const dataCfgRef = useRef(dataCfg); dataCfgRef.current = dataCfg;
  const [toast, setToast] = useState(boot.note ? { text: boot.note, kind: 'error', at: Date.now() } : null);
  const [menu, setMenu] = useState(null);
  const [file, setFile] = useState(boot.file);
  const fileRef = useRef(file); fileRef.current = file;
  const [conn, setConn] = useState(null);
  const [box, setBox] = useState(null);
  const [sample, setSample] = useState(0);
  const sampleRef = useRef(0); sampleRef.current = sample;
  const [panels, setPanels] = useState({ side: true, insp: true });
  const [loading, setLoading] = useState(null);
  const [dataError, setDataError] = useState('');
  const loadRef = useRef({ token: 0, key: null, abort: null });
  const [loaderRun, setLoaderRun] = useState(null); // how the last run of the Data loader's code ended: { error, line, logs }
  const [editing, setEditing] = useState(null); // the Data loader node open in the editor
  const [tried, setTried] = useState(null); // the picture being tried: { name, data, H, W, invert, fit }

  const flash = (text, kind = 'info') => setToast({ text, kind, at: Date.now() });
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), toast.kind === 'error' ? 6000 : 3200); return () => clearTimeout(t); }, [toast]);

  // ── Viz and drawing ──
  const computeViz = () => {
    const net = netRef.current, data = dataRef.current, ag = attach && attach.agent, pic = triedRef.current, old = vizRef.current;
    let vb = !ag && old && !old.stale && old.data === data && !old.batch.single ? old.batch : null;
    if (pic && data.kind === 'image' && !data.pending) vb = C.imageBatch(data, net, pic, pic.fit);
    if (!vb) vb = ag ? agentBatch(C, ag) : data.live ? liveBatch(C, data) : C.vizBatch(data, { '2d': 48, '1d': 120, image: 60 }[data.kind]);
    let res = null;
    if (vb.B) try { res = net.run(vb, {}); } catch (e) { console.warn('nn-builder viz', e); }
    const ranges = new Map();
    // One picture's values are drawn on the scale the samples had.
    if (res) for (const [id, t] of res.outs) {
      const r = rangeOf(t), was = vb.single ? rangesRef.current.get(id) : null;
      ranges.set(id, was ? { lo: Math.min(r.lo, was.lo), hi: Math.max(r.hi, was.hi), abs: Math.max(r.abs, was.abs) } : r);
    }
    if (!vb.single) rangesRef.current = ranges;
    vizRef.current = {
      res, data, batch: vb, kind: data.kind, outs: res ? res.outs : new Map(), pre: res ? res.pre : new Map(), probs: res ? res.probs : null, preds: res ? res.preds : null, ranges,
      attn: res ? res.attn : new Map(), passes: res ? res.passes : new Map(), loops: res ? res.loops : [], gates: res ? res.gates : new Map(),
    };
    needViz.current = false;
    computePca();
  };
  // The 3-D PCA graphs: one run over up to 400 samples, shared by all of them. While training it
  // takes at most a sixth of the time.
  // What axis j of a space of up to three numbers is: a name, and the user's units.
  const latentAxes = (parts) => {
    const g = gRef.current, data = dataRef.current, net = netRef.current, nodes = parts.map((p) => g.nodes.find((n) => n.id === p.id));
    const titles = nodes.map((n) => nodeTitle(C, n)), out = [];
    parts.forEach((p, k) => {
      const n = nodes[k], name = titles.filter((t) => t === titles[k]).length > 1 ? `${titles[k]} ${n.id}` : titles[k];
      for (let j = 0; j < p.d; j++) {
        let axis = { label: p.d > 1 ? `${name} ${j + 1}` : name };
        if (n.type === 'output') {
          const o = (data.outputs || [])[j], sc = o || data.yScale;
          if (net.outputLoss === 'mse') axis = { label: (o && o.name) || data.target || name, ...(sc ? { mean: sc.mean, sd: sc.sd } : {}) };
          else if (net.outputLoss === 'bce') axis = { label: `chance of ${data.classNames[1]}` };
          else if (net.outputLoss === 'softmax') axis = { label: `chance of ${data.classNames[j]}` };
        } else {
          const col = data.columns && (n.type === 'loader' ? data.columns[j] : n.type === 'input' ? data.columns.find((c) => c.id === n.cfg.feature) : null);
          if (col) axis = { label: n.type === 'loader' ? col.name || col.id : name, ...(col.cat == null && Number.isFinite(col.sd) ? { mean: col.mean, sd: col.sd } : {}) };
        }
        out.push({ mean: 0, sd: 1, ...axis });
      }
    });
    return out;
  };
  const computePca = () => {
    const g = gRef.current, data = dataRef.current, net = netRef.current, ag = attach && attach.agent;
    const plots = g.nodes.filter((n) => n.type === 'plot' && n.cfg.mode === 'pca');
    if (!plots.length) return;
    const t0 = performance.now(), time = pcaTime.current;
    if (runningRef.current && plots.every((n) => pcaRef.current.has(n.id)) && t0 - time.at < Math.max(200, 6 * time.cost)) return;
    let batch = null, res = null;
    if (!data.pending) {
      if (ag || data.live) batch = ag ? agentBatch(C, ag) : C.latentBatch(data);
      else { if (!latentRef.current || latentRef.current.data !== data) latentRef.current = { data, batch: C.latentBatch(data) }; batch = latentRef.current.batch; }
      if (batch.B) try { res = net.run(batch, {}); } catch (e) { console.warn('nn-builder pca', e); }
    }
    const next = new Map();
    for (const p of plots) {
      const from = g.edges.filter((e) => e.to === p.id).map((e) => e.from), old = pcaRef.current.get(p.id);
      let r = null, why = '';
      if (!from.length) why = 'Connect a node, or several: their values are the space';
      else if (!res) why = data.pending ? 'Waiting for the data' : 'No samples yet';
      else {
        const lat = C.latentOf(net, res, from, batch.B);
        if (!lat) why = from.some((id) => net.info.get(id) && net.info.get(id).error) ? 'A connected node has a problem: select it to see what' : "These nodes have no values to draw together";
        else if (lat.n < 3) why = 'Too few samples';
        else {
          const key = `${from.join(' ')}:${lat.d}`;
          r = { ...C.latentSpace(lat, old && old.key === key ? old.comps : null), n: lat.n, d: lat.d, full: lat.full, batch, key, ids: lat.parts.map((q) => q.id) };
          if (r.raw) r.axes = latentAxes(lat.parts);
        }
      }
      next.set(p.id, r || { why });
    }
    pcaRef.current = next;
    time.at = performance.now(); time.cost = time.at - t0;
  };
  const drawAll = () => { for (const d of drawers) d(); };
  const requestDraw = () => {
    if (drawPending.current) return;
    drawPending.current = true;
    win.requestAnimationFrame(() => {
      drawPending.current = false;
      if (needViz.current) computeViz();
      drawAll();
    });
  };
  const requestViz = () => { needViz.current = true; requestDraw(); };
  const env = () => {
    const net = netRef.current;
    return { viz: vizRef.current, data: dataRef.current, info: net.info, th: theme(doc), outputId: net.output, outputLoss: net.outputLoss, sample: vizRef.current && vizRef.current.batch.single ? 0 : sampleRef.current, history: trainerRef.current.history, pca: pcaRef.current };
  };

  // ── Changing the network ──
  const snapshot = () => JSON.stringify(C.writeGraph(gRef.current));
  // An app's model compiles itself, so the app uses the edited network from its next call.
  const recompile = () => {
    if (attach) { attach._setGraph(gRef.current); netRef.current = attach.net; } else netRef.current = C.compile(gRef.current, dataRef.current, rngRef.current);
    needViz.current = true;
  };
  const scheduleSave = () => { if (attach) return; dirtyRef.current = true; clearTimeout(saveTimer.current); saveTimer.current = setTimeout(saveState, 800); };
  const commit = (fn, opts = {}) => {
    if (opts.undo !== false) { undoRef.current.push(opts.before || snapshot()); if (undoRef.current.length > 80) undoRef.current.shift(); redoRef.current = []; }
    fn(gRef.current);
    if (opts.compile !== false) recompile();
    setVer((v) => v + 1);
    scheduleSave();
    requestViz();
  };
  // A value changed in place (a parameter typed in, a kernel cell): redraw, save later.
  const touch = (rerender) => { if (rerender) setVer((v) => v + 1); scheduleSave(); requestViz(); };
  const restore = (s) => {
    gRef.current = C.readGraph(JSON.parse(s));
    recompile();
    setSel((cur) => cur.filter((id) => gRef.current.nodes.some((n) => n.id === id) || gRef.current.edges.some((e) => e.id === id)));
    setVer((v) => v + 1); scheduleSave(); requestViz();
  };
  const undo = () => { const s = undoRef.current.pop(); if (!s) return; redoRef.current.push(snapshot()); restore(s); };
  const redo = () => { const s = redoRef.current.pop(); if (!s) return; undoRef.current.push(snapshot()); restore(s); };

  const saveState = () => {
    clearTimeout(saveTimer.current);
    if (attach) return; // the session stays the user's own network
    try {
      mkdirp(DATA_DIR);
      fs.writeFileSync(STATE_PATH, JSON.stringify({ v: 1, graph: C.writeGraph(gRef.current), data: dataCfgRef.current, train: trainCfgRef.current, view: viewRef.current, file: fileRef.current }));
    } catch (e) { console.warn('nn-builder: could not save the session', e); }
  };

  const resetTraining = (reinit = true) => {
    if (attach && !attach.disposed) { (attach.agent || attach).reset(); netRef.current = attach.net; } else {
      trainerRef.current.reset();
      if (reinit) { seedRef.current++; netRef.current = C.reinitialize(gRef.current, dataRef.current, seedRef.current * 7919 + Date.now() % 1000); }
    }
    needViz.current = true;
    setStats(null); setVer((v) => v + 1); requestViz(); scheduleSave();
  };

  // Makes the data for cfg. A download or a file that isn't loaded yet starts loading, and the
  // data is "pending" (no samples) until it arrives; then this runs again with it.
  const applyData = (cfg) => {
    const dc = normData(C, cfg), graph = gRef.current, key = sourceKey(C, dc, graph), lr = loadRef.current;
    setDataCfg(dc); dataCfgRef.current = dc; keyRef.current = key;
    if (lr.abort && lr.key !== key) { lr.abort.abort(); lr.abort = null; lr.key = null; lr.token++; setLoading(null); }
    const src = key ? sources.get(key) : null;
    let data, error = '';
    try { if (src && src.problem) throw new Error(src.problem); data = C.makeData(dc, src || null); } catch (e) { error = errMsg(e); data = src ? C.makeData(dc, null) : C.makeData({ ...dc, dataset: undefined }); }
    if (data.pending) data.note = error ? `This data can't be used: ${error}` : key === '' ? noSourceNote(dc) : '';
    if (dc.problem === 'code') { const node = C.loaderNode(graph); if (node) data.loaderNode = node.id; if (src || !node) setLoaderRun(null); }
    dataRef.current = data;
    if (triedRef.current) { triedRef.current = null; setTried(null); }
    rangesRef.current = new Map(); pcaRef.current = new Map();
    setDataError(error);
    vizRef.current = null;
    trainerRef.current.reset();
    recompile();
    setStats(null); setSample(0); setVer((v) => v + 1); requestViz(); scheduleSave();
    if (key && !src && lr.key !== key) startLoad(dc, key);
  };
  const startLoad = (dc, key) => {
    const lr = loadRef.current, token = ++lr.token, ctrl = new win.AbortController();
    const ds = C.DATASETS[dc.problem].find((d) => d.id === dc.dataset);
    const node = dc.problem === 'code' ? C.loaderNode(gRef.current) : null;
    lr.key = key; lr.abort = ctrl;
    if (node) { setLoaderRun(null); setLoading({ label: `Running ${loaderName(node.cfg.code)}`, got: 0, total: 0, unit: 'items' }); } else setLoading({ label: ds.remote ? `Downloading ${C.REMOTE[dc.dataset].label}` : `Reading ${baseName(dc.file)}`, got: 0, total: ds.remote ? remoteSize(C, dc.dataset) : 0, unit: 'bytes' });
    let last = 0;
    const progress = (p) => { const now = performance.now(); if (lr.token === token && (now - last > 100 || p.got === p.total)) { last = now; setLoading(p); } };
    const done = () => { if (lr.token === token) { lr.key = null; lr.abort = null; setLoading(null); } };
    (ds.remote ? loadRemote(win, C, dc.dataset, ctrl.signal, progress) : node ? runLoaderNode(win, node, dc.seed, ctrl.signal, progress) : loadFile(win, C, dc.problem, dc.file, ctrl.signal, progress, dc.table)).then((src) => {
      if (lr.token !== token) return;
      done();
      sources.set(key, src);
      keepLoaderRuns();
      if (sourceKey(C, dataCfgRef.current, gRef.current) !== key) return;
      applyData(dataCfgRef.current);
      remapInputs(node ? { undo: false } : undefined); // part of the edit that changed the code, not a step of its own
      if (src.skipped) flash(`${src.skipped} picture${src.skipped === 1 ? '' : 's'} couldn't be read and ${src.skipped === 1 ? 'was' : 'were'} left out`);
    }, (e) => {
      if (lr.token !== token) return;
      done();
      if (e && e.name === 'AbortError') return;
      if (node) setLoaderRun({ error: errMsg(e), line: e && e.line, logs: (e && e.logs) || [] });
      const msg = node ? `${loaderName(node.cfg.code)}: ${errMsg(e)}` : ds.remote ? `Couldn't download ${C.REMOTE[dc.dataset].label}: ${errMsg(e)}` : `Couldn't read ${baseName(dc.file)}: ${errMsg(e)}`;
      setDataError(msg);
      dataRef.current.note = msg;
      recompile(); setVer((v) => v + 1); requestViz();
    });
  };
  const stopLoad = () => {
    const lr = loadRef.current;
    if (lr.abort) lr.abort.abort();
    lr.token++; lr.key = null; lr.abort = null;
    setLoading(null);
    dataRef.current.note = dataCfgRef.current.problem === 'code' ? 'Stopped. Press Run again to make the data' : 'Stopped. Pick the dataset again to load it';
    recompile(); setVer((v) => v + 1);
  };
  // The Data loader's code or files changed (an edit, undo, a node deleted or added): its data follows.
  useEffect(() => {
    if (attach || dataCfgRef.current.problem !== 'code') return;
    const node = C.loaderNode(gRef.current);
    if (sourceKey(C, dataCfgRef.current, gRef.current) !== keyRef.current || (node ? node.id : undefined) !== dataRef.current.loaderNode) { applyData(dataCfgRef.current); remapInputs({ undo: false }); }
  }, [ver]);
  // Run the loader again, with other random numbers or (fresh === false) the same ones.
  const runLoader = (fresh = true) => {
    const lr = loadRef.current;
    if (lr.abort) { lr.abort.abort(); lr.abort = null; lr.key = null; lr.token++; }
    if (dataCfgRef.current.problem !== 'code') { changeData({ problem: 'code' }); return; }
    if (fresh) { changeData({ seed: dataCfgRef.current.seed + 1 }); return; }
    sources.delete(sourceKey(C, dataCfgRef.current, gRef.current));
    applyData(dataCfgRef.current);
  };
  // When none of the inputs is a feature of the data, they become its first features (or are
  // added), so the network has something to read.
  const remapInputs = (opts) => {
    const data = dataRef.current;
    if (data.pending) return;
    const inputs = gRef.current.nodes.filter((n) => n.type === 'input');
    if (inputs.some((n) => data.features.includes(n.cfg.feature))) return;
    const feats = C.defaultInputs(data);
    if (!feats.length || (!inputs.length && C.loaderNode(gRef.current))) return;
    commit((g) => {
      const ins = g.nodes.filter((n) => n.type === 'input');
      ins.forEach((n, i) => { n.cfg.feature = feats[Math.min(i, feats.length - 1)]; });
      if (!ins.length) feats.forEach((f, i) => g.nodes.push({ id: C.nextId(g, 'n'), type: 'input', x: 40, y: 160 + i * (feats.length > 5 ? 108 : 130), cfg: C.defaultCfg('input', { feature: f }), params: {} }));
    }, opts);
  };
  // An input per feature of a table that has none yet, in a column under the others.
  const addFeatureInputs = () => {
    const data = dataRef.current, have = new Set(gRef.current.nodes.filter((n) => n.type === 'input').map((n) => n.cfg.feature));
    const missing = data.features.filter((f) => !have.has(f));
    if (!missing.length) { flash('Every column already has an input'); return; }
    const ins = gRef.current.nodes.filter((n) => n.type === 'input');
    const x = ins.length ? Math.min(...ins.map((n) => n.x)) : 40, y0 = ins.length ? Math.max(...ins.map((n) => n.y)) + 120 : 120;
    commit((g) => { missing.forEach((f, i) => g.nodes.push({ id: C.nextId(g, 'n'), type: 'input', x, y: y0 + i * 120, cfg: C.defaultCfg('input', { feature: f }), params: {} })); });
    flash(`Added ${missing.length} input${missing.length === 1 ? '' : 's'}: connect them to the network`);
  };
  const changeData = (patch) => {
    const cur = dataCfgRef.current, next = { ...cur, ...patch };
    if (patch.problem && patch.problem !== cur.problem) next.dataset = C.DATASETS[patch.problem][0].id;
    if (next.problem !== cur.problem || next.dataset !== cur.dataset) {
      if (!('n' in patch)) next.n = undefined;
      if (!('file' in patch)) next.file = '';
      next.target = ''; next.task = 'auto'; next.table = '';
    }
    // Another table, or another file: its columns are others.
    if (('file' in patch && patch.file !== cur.file) || ('table' in patch && patch.table !== cur.table)) { next.target = ''; next.task = 'auto'; if (!('table' in patch)) next.table = ''; }
    if (next.problem === 'code' && !C.loaderNode(gRef.current)) {
      const ins = gRef.current.nodes.filter((n) => n.type === 'input');
      const x = ins.length ? Math.min(...ins.map((n) => n.x)) : 40, y = ins.length ? Math.max(...ins.map((n) => n.y)) + 130 : 160;
      commit((g) => g.nodes.push({ id: C.nextId(g, 'n'), type: 'loader', x, y, cfg: C.defaultCfg('loader'), params: {} }), { compile: false });
      flash('Added a Data loader: double-click it to write your dataset, and connect it to the network');
    }
    applyData(next);
    remapInputs();
  };
  const chooseFile = async () => {
    const problem = dataCfgRef.current.problem, cur = dataCfgRef.current.file;
    const p = await platform.host.showFileDialog({
      title: problem === 'image' ? 'Choose Images' : problem === 'table' ? 'Choose a Table' : 'Choose a Text File',
      message: problem === 'image' ? 'A folder with a subfolder of pictures per class, or a NumPy .npz file (x_train, y_train)' : problem === 'table' ? 'CSV, TSV, JSON, Excel (.xlsx), NumPy (.npz) or SQLite (.db, .sqlite)' : 'Any text: the network learns to continue it',
      start: cur ? dirName(cur) : HOME,
      extensions: problem === 'image' ? ['.npz'] : problem === 'table' ? TABLE_EXTS : undefined,
      folders: problem === 'image',
      anchor: rootRef.current,
    });
    if (p) { setRunning(false); changeData({ dataset: 'file', file: p }); }
  };
  const reloadFile = () => { for (const k of [...sources.keys()]) if (k.startsWith(`file:${dataCfgRef.current.problem}:${dataCfgRef.current.file}:`)) sources.delete(k); applyData(dataCfgRef.current); };
  const changeTrain = (patch) => {
    if (attach) {
      // The app's model keeps its settings (they decide how the app trains it too); speed is the window's.
      const t = { ...trainCfgRef.current, ...patch }, { speed, ...rest } = patch;
      setTrainCfg(t); trainCfgRef.current = t;
      if (Object.keys(rest).length && !attach.disposed) { try { attach.configure(rest); } catch (e) { flash(errMsg(e), 'error'); } }
      return;
    }
    const t = normTrain(C, { ...trainCfgRef.current, ...patch }); setTrainCfg(t); trainCfgRef.current = t; scheduleSave();
  };

  const fitView = (graph = gRef.current) => {
    const vp = viewportRef.current;
    if (!vp || !graph.nodes.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of graph.nodes) { const [w, h] = C.nodeSize(n); x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + w); y1 = Math.max(y1, n.y + h); }
    const W = vp.clientWidth, H = vp.clientHeight, pad = 40;
    const z = clamp(Math.min((W - pad * 2) / (x1 - x0), (H - pad * 2) / (y1 - y0)), 0.25, 1.25);
    setView({ x: (W - (x1 - x0) * z) / 2 - x0 * z, y: (H - (y1 - y0) * z) / 2 - y0 * z, z });
  };

  const loadGraph = (graph, dc, tc, name) => {
    undoRef.current.push(snapshot()); redoRef.current = [];
    gRef.current = graph;
    if (tc) { const t = normTrain(C, tc); setTrainCfg(t); trainCfgRef.current = t; }
    setSel([]);
    applyData(dc || dataCfgRef.current);
    setTimeout(() => fitView(graph), 0);
    if (name) flash(name);
  };
  const loadTemplate = (id) => {
    const t = C.buildTemplate(id);
    if (!t) return;
    setRunning(false);
    setFile('');
    const cur = dataCfgRef.current;
    loadGraph(t.graph, { trainPct: cur.trainPct, seed: cur.seed, ...t.data }, t.train, C.TEMPLATES.find((x) => x.id === id).summary);
  };
  const newNetwork = () => {
    setRunning(false); setFile('');
    const data = dataRef.current;
    loadGraph(C.blankGraph(data.pending ? data.problem : data), dataCfgRef.current, null, 'An empty network: add neurons from the left.');
  };

  const openFile = async () => {
    const p = await platform.host.showFileDialog({ title: 'Open a Network', start: fileRef.current ? dirName(fileRef.current) : HOME, extensions: FILE_EXTS, typeLabel: 'Networks (.nn.json)', anchor: rootRef.current });
    if (!p) return;
    try {
      const j = readJson(p);
      // An app's model has the app's data, not a dataset: it opens in a window of its own, and so
      // does any file while this window shows an app's model.
      if (attach || isAppModel(j)) { openNewWindow(p); return; }
      const graph = C.readGraph(j.graph || j);
      setRunning(false);
      setFile(p); fileRef.current = p;
      loadGraph(graph, j.data, j.train, `Opened ${baseName(p)}`);
    } catch (e) { flash(`Couldn't open ${baseName(p)}: ${errMsg(e)}`, 'error'); }
  };
  const saveFile = async (as) => {
    let p = fileRef.current;
    if (as || !p) {
      p = await platform.host.showFileDialog({ mode: 'save', title: 'Save the Network', start: p ? dirName(p) : HOME, name: p ? baseName(p) : `${attach ? fileSlug(attach.name) : 'network'}.nn.json`, extensions: FILE_EXTS, typeLabel: 'Networks (.nn.json)', anchor: rootRef.current });
      if (!p) return;
    }
    try {
      p = norm(p);
      if (platform.host.pathPolicy.isKernelOwned && platform.host.pathPolicy.isKernelOwned(p)) throw new Error('that folder belongs to the system');
      let json;
      if (attach) json = attach.toJSON();
      else {
        json = { format: 'nn-builder', version: 1, graph: C.writeGraph(gRef.current), data: dataCfgRef.current, train: trainCfgRef.current };
        // A table network also says what its inputs are and how they're scaled, so an app can
        // load it and predict (nn.load).
        const d = dataRef.current;
        if (d.kind === 'table' && !d.pending && d.columns && !C.loaderNode(gRef.current)) { try { json.model = { name: baseName(p).replace(/(\.nn)?\.json$/i, ''), schema: C.writeSchema(d) }; } catch (_) { /* saved without it */ } }
      }
      fs.writeFileSync(p, JSON.stringify(json));
      announce(dirName(p));
      setFile(p); fileRef.current = p;
      flash(`Saved ${baseName(p)}`);
      scheduleSave();
    } catch (e) { flash(`Couldn't save: ${errMsg(e)}`, 'error'); }
  };

  // ── Editing ──
  const select = (ids) => { setSel([...new Set(ids)]); setMenu(null); };
  const isMapEdge = (e) => { const net = netRef.current, inf = net && net.info.get(e.from); return !!(inf && inf.kind === 'map'); };
  const centerWorld = () => {
    const vp = viewportRef.current, v = viewRef.current;
    return vp ? [(vp.clientWidth / 2 - v.x) / v.z, (vp.clientHeight / 2 - v.y) / v.z] : [300, 200];
  };
  const nudge = useRef(0);
  const addNode = (presetId, at, connectFrom) => {
    const p = PRESET[presetId];
    if (!p) return null;
    if (p.type === 'loader' && attach) { flash(`${attach.app} gives this network its data`); return null; }
    let id = null;
    commit((g) => {
      id = C.nextId(g, 'n');
      let [x, y] = at || centerWorld();
      if (!at) { x += (nudge.current % 5) * 18 - 40; y += (nudge.current % 5) * 18 - 50; nudge.current++; }
      const cfg = C.defaultCfg(p.type, p.cfg || {});
      if (p.type === 'input') {
        const used = new Set(g.nodes.filter((n) => n.type === 'input').map((n) => n.cfg.feature));
        cfg.feature = dataRef.current.features.find((f) => !used.has(f)) || dataRef.current.features[0];
      }
      const node = { id, type: p.type, x: Math.round(x), y: Math.round(y), cfg, params: {} };
      if (p.type === 'plot' || p.type === 'note') { [node.w, node.h] = PLOT_SIZE[p.id] || C.NODE_SIZE[p.type]; }
      g.nodes.push(node);
      if (connectFrom && !C.canConnect(g, connectFrom, id)) g.edges.push(newEdge(g, connectFrom, node));
    });
    select([id]);
    if (p.type === 'loader' && dataCfgRef.current.problem !== 'code') { setRunning(false); changeData({ problem: 'code' }); flash('The data now comes from this Data loader: double-click it to write your dataset'); }
    return id;
  };
  // An edge that closes a cycle becomes a loop edge: it carries its source's value from the pass
  // before. Into a node with two ports, `port` is the upper ('in') or the lower one ('if').
  const newEdge = (g, from, target, port) => {
    const e = { id: C.nextId(g, 'e'), from, to: target.id, fn: target.type === 'neuron' && C.EDGE_FN[target.cfg.edgeFn] && !isMapEdge({ from }) ? target.cfg.edgeFn : 'linear', cfg: {}, params: {} };
    if (C.TWO_PORTS.has(target.type) && port === 'if') e.cfg.port = 'if';
    if (target.type !== 'plot' && C.closesLoop(g, from, target.id)) { e.loop = true; e.cfg.passes = C.DEFAULT_PASSES; }
    return e;
  };
  const connect = (from, to, port) => {
    const why = C.canConnect(gRef.current, from, to);
    if (why) { flash(why); return false; }
    let loop = false;
    commit((g) => { const e = newEdge(g, from, g.nodes.find((n) => n.id === to), port); loop = !!e.loop; g.edges.push(e); });
    if (loop) flash(`That closes a loop: the edge carries the value from the pass before, for up to ${C.DEFAULT_PASSES} passes`);
    return true;
  };
  const removeIds = (ids) => {
    const set = new Set(ids);
    commit((g) => {
      g.nodes = g.nodes.filter((n) => !set.has(n.id));
      g.edges = g.edges.filter((e) => !set.has(e.id) && !set.has(e.from) && !set.has(e.to));
    });
    setSel([]);
  };
  const duplicate = (ids) => {
    const g0 = gRef.current, map = new Map();
    const copyParams = (p) => Object.fromEntries(Object.entries(p || {}).filter(([, r]) => r.data).map(([k, r]) => [k, { shape: r.shape.slice(), data: Float64Array.from(r.data), learnable: r.learnable, ...(r.init ? { init: r.init.slice() } : {}) }]));
    commit((g) => {
      for (const n of g0.nodes.filter((x) => ids.includes(x.id))) {
        const id = C.nextId(g, 'n');
        map.set(n.id, id);
        g.nodes.push({ ...n, id, x: n.x + 30, y: n.y + 30, cfg: { ...n.cfg }, params: copyParams(n.params) });
      }
      // A copied pair keeps its tie: the copy follows the copy.
      for (const n of g.nodes) if ([...map.values()].includes(n.id) && map.has(n.cfg.follow)) n.cfg.follow = map.get(n.cfg.follow);
      for (const e of g0.edges.filter((x) => map.has(x.from) && map.has(x.to))) g.edges.push({ ...e, id: C.nextId(g, 'e'), from: map.get(e.from), to: map.get(e.to), cfg: { ...(e.cfg || {}) }, params: copyParams(e.params) });
    });
    setSel([...map.values()]);
  };
  const addLayer = (ids, count, kind) => {
    const g0 = gRef.current, srcs = g0.nodes.filter((n) => ids.includes(n.id));
    if (!srcs.length) return;
    const p = PRESET[kind] || PRESET.neuron;
    const right = Math.max(...srcs.map((n) => n.x + C.nodeSize(n)[0])) + 106;
    const cy = srcs.reduce((s, n) => s + n.y, 0) / srcs.length;
    const created = [];
    commit((g) => {
      for (let j = 0; j < count; j++) {
        const id = C.nextId(g, 'n');
        const node = { id, type: p.type, x: Math.round(right), y: Math.round(cy + (j - (count - 1) / 2) * (C.NODE_SIZE[p.type][1] + 26)), cfg: C.defaultCfg(p.type, p.cfg || {}), params: {} };
        g.nodes.push(node);
        created.push(id);
        for (const s of srcs) if (!C.canConnect(g, s.id, id)) g.edges.push(newEdge(g, s.id, node));
      }
    });
    setSel(created);
  };
  const plotNodes = (ids, mode) => {
    const g0 = gRef.current, srcs = g0.nodes.filter((n) => ids.includes(n.id));
    if (!srcs.length) return;
    let pid = null, place = null;
    commit((g) => {
      pid = C.nextId(g, 'n');
      const [w, h] = PLOT_SIZE[mode] || [300, 230], x = Math.max(...srcs.map((n) => n.x + C.nodeSize(n)[0])) + 60;
      let y = Math.max(...srcs.map((n) => n.y + C.nodeSize(n)[1])) + 30;
      // Under whatever is in the way.
      for (const n of g.nodes.slice().sort((a, b) => a.y - b.y)) { const [nw, nh] = C.nodeSize(n); if (n.x < x + w + 10 && n.x + nw > x - 10 && n.y < y + h + 10 && n.y + nh > y - 10) y = n.y + nh + 24; }
      place = [x, y, w, h];
      g.nodes.push({ id: pid, type: 'plot', x, y, w, h, cfg: C.defaultCfg('plot', mode ? { mode } : {}), params: {} });
      for (const s of srcs) g.edges.push({ id: C.nextId(g, 'e'), from: s.id, to: pid, fn: 'linear', cfg: {}, params: {} });
    }, { compile: false });
    setSel([pid]);
    // Off the edge of the canvas: move just enough to see it.
    const vp = viewportRef.current, v = viewRef.current;
    if (vp && place) {
      const [x, y, w, h] = place, into = (from, size, room, off) => (from * v.z + off < 12 ? 12 - from * v.z : (from + size) * v.z + off > room - 12 ? room - 12 - (from + size) * v.z : off);
      setView({ ...v, x: into(x, w, vp.clientWidth, v.x), y: into(y, h, vp.clientHeight, v.y) });
    }
  };
  const alignColumn = (ids) => {
    const nodes = gRef.current.nodes.filter((n) => ids.includes(n.id)).sort((a, b) => a.y - b.y);
    if (!nodes.length) return;
    const x = Math.round(nodes.reduce((s, n) => s + n.x, 0) / nodes.length);
    const cy = nodes.reduce((s, n) => s + n.y, 0) / nodes.length;
    commit(() => { nodes.forEach((n, j) => { n.x = x; n.y = Math.round(cy + (j - (nodes.length - 1) / 2) * (C.nodeSize(n)[1] + 26)); }); }, { compile: false });
  };
  const stepSample = (d) => {
    if (triedRef.current) { showPicture(null); return; }
    const viz = vizRef.current, n = viz && viz.batch ? viz.batch.B : 1;
    setSample((s) => { const v = (s + d + n) % n; sampleRef.current = v; return v; });
    requestDraw();
  };

  // A picture of the user's, tried in place of a sample: { name, data (0–1), H, W, invert, fit }.
  const showPicture = (pic) => { triedRef.current = pic; setTried(pic); requestViz(); };
  const choosePicture = async () => {
    const p = await platform.host.showFileDialog({ title: 'Choose a Picture', message: 'It becomes grayscale and is resized to what the network reads', start: HOME, extensions: PICTURE_EXTS, typeLabel: 'Pictures', anchor: rootRef.current });
    if (!p) return;
    const data = dataRef.current;
    try {
      const pic = await readPicture(win, p);
      if (dataRef.current !== data) return;
      showPicture({ ...pic, fit: 'fit' });
    } catch (e) { flash(`Couldn't read ${baseName(p)}: ${errMsg(e)}`, 'error'); }
  };
  // Resize nodes right behind the images the network reads. The edges keep their weights: they
  // only start from the Resize node now.
  const addResize = () => {
    const g0 = gRef.current, net = netRef.current, made = [];
    const isImage = (n) => (n.type === 'loader' || (n.type === 'input' && n.cfg.feature === 'image')) && !net.anySize.has(n.id) && g0.edges.some((e) => e.from === n.id && (g0.nodes.find((x) => x.id === e.to) || {}).type !== 'plot');
    const from = g0.nodes.filter(isImage).map((n) => n.id);
    if (!from.length) return;
    commit((g) => {
      const right = Math.max(...from.map((id) => g.nodes.find((n) => n.id === id).x)) + 84;
      for (const n of g.nodes) if (n.x >= right) n.x += 130;
      for (const id of from) {
        const n = g.nodes.find((x) => x.id === id), rid = C.nextId(g, 'n');
        const outs = g.edges.filter((e) => e.from === id && (g.nodes.find((x) => x.id === e.to) || {}).type !== 'plot');
        g.nodes.push({ id: rid, type: 'resize', x: right + 40, y: n.y, cfg: C.defaultCfg('resize'), params: {} });
        for (const e of outs) e.from = rid;
        g.edges.push({ id: C.nextId(g, 'e'), from: id, to: rid, fn: 'linear', cfg: {}, params: {} });
        made.push(rid);
      }
    });
    setSel(made);
    flash('The network now reads its images through a Resize node, so any picture fits');
  };

  // The latest loss and accuracy. A network without rows of its own (an agent's, or an app model
  // with no rows yet) isn't measured: its history has what the app's training recorded.
  const evalNow = () => {
    if (attach && (attach.agent || !dataRef.current.N)) { const h = trainerRef.current.history; return h.length ? h[h.length - 1] : null; }
    return trainerRef.current.evaluate(netRef.current, dataRef.current);
  };
  // ── Training loop ──
  // With a time budget (while playing), a frame stops stepping once it's used up, so a slow
  // network (a transformer) still leaves the window responsive. Always at least one step.
  const agentNote = () => (owned ? `This agent learns while it plays in ${origin || 'the app that saved it'}: load the file there` : `${attach.app} trains this network while it plays`);
  const stepOnce = (budget) => {
    const net = netRef.current;
    if (attach && attach.agent) { flash(agentNote()); return false; }
    if (attach) {
      if (!attach.disposed) attach.prepare();
      if (!dataRef.current.train.length) { flash(owned ? 'No rows to learn from here: the app that saved it trains it' : `No rows to learn from yet: ${attach.app} adds them`); return false; }
    }
    if (!net.trainable) { flash('Connect an output node to train'); return false; }
    try {
      const steps = SPEEDS[trainCfgRef.current.speed].steps, t0 = performance.now();
      for (let i = 0; i < steps && (!budget || !i || performance.now() - t0 < budget); i++) {
        const l = trainerRef.current.step(net, dataRef.current, trainCfgRef.current);
        if (l === null) { flash('Connect an output node to train'); return false; }
        if (!Number.isFinite(l)) { flash('Training diverged: the loss is no longer a number. Lower the learning rate, then press Reset.', 'error'); return false; }
      }
    } catch (e) { flash(`Training stopped: ${errMsg(e)}`, 'error'); return false; }
    return true;
  };
  useEffect(() => {
    if (!running) return undefined;
    // Drawing and measuring take their share too: each waits at least a few times as long as it
    // took last time, so they never crowd out training.
    let raf = 0, last = 0, lastViz = 0, evalMs = 0, vizMs = 0, saveAt = performance.now();
    const tick = () => {
      if (!stepOnce(30)) { setRunning(false); computeViz(); drawAll(); return; }
      let now = performance.now();
      if (now - lastViz > Math.max(30, 3 * vizMs)) { computeViz(); drawAll(); lastViz = performance.now(); vizMs = lastViz - now; }
      now = performance.now();
      if (now - last > Math.max(160, 5 * evalMs)) { setStats(evalNow()); last = performance.now(); evalMs = last - now; }
      if (now - saveAt > 8000) { saveAt = now; saveState(); }
      raf = win.requestAnimationFrame(tick);
    };
    raf = win.requestAnimationFrame(tick);
    return () => { win.cancelAnimationFrame(raf); runningRef.current = false; requestViz(); };
  }, [running]);
  const step = () => { setRunning(false); if (stepOnce()) { setStats(evalNow()); requestViz(); } };
  const togglePlay = () => {
    if (running) { setRunning(false); return; }
    if (attach && attach.agent) { flash(agentNote()); return; }
    if (!netRef.current.trainable) { flash(netRef.current.info.size && gRef.current.nodes.some((n) => n.type === 'output') ? 'The output node has a problem: select it to see what' : 'Add an output node and connect the prediction to it'); return; }
    setRunning(true);
  };
  useEffect(() => { if (!stats && netRef.current.trainable) setStats(evalNow()); }, [ver]);

  // ── Pointer: pan, zoom, select, drag, connect ──
  const toWorld = (cx, cy) => {
    const r = viewportRef.current.getBoundingClientRect(), v = viewRef.current;
    return [(cx - r.left - v.x) / v.z, (cy - r.top - v.y) / v.z];
  };
  const drag = (onMove, onUp) => {
    const move = (e) => onMove(e);
    const up = (e) => { doc.removeEventListener('mousemove', move); doc.removeEventListener('mouseup', up); onUp && onUp(e); };
    doc.addEventListener('mousemove', move);
    doc.addEventListener('mouseup', up);
  };
  const onBackgroundDown = (e) => {
    if (e.button !== 0) return;
    setMenu(null);
    const sx = e.clientX, sy = e.clientY, v0 = viewRef.current;
    if (e.shiftKey) {
      const [wx, wy] = toWorld(sx, sy);
      setBox({ x0: wx, y0: wy, x1: wx, y1: wy });
      drag((ev) => { const [x, y] = toWorld(ev.clientX, ev.clientY); setBox({ x0: wx, y0: wy, x1: x, y1: y }); }, (ev) => {
        const [x, y] = toWorld(ev.clientX, ev.clientY);
        const bx0 = Math.min(wx, x), bx1 = Math.max(wx, x), by0 = Math.min(wy, y), by1 = Math.max(wy, y);
        const hit = gRef.current.nodes.filter((n) => { const [w, h] = C.nodeSize(n); return n.x < bx1 && n.x + w > bx0 && n.y < by1 && n.y + h > by0; }).map((n) => n.id);
        setBox(null);
        select([...selRef.current, ...hit]);
      });
      return;
    }
    let moved = false;
    drag((ev) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      setView({ ...v0, x: v0.x + dx, y: v0.y + dy });
    }, () => { if (!moved) setSel([]); else scheduleSave(); });
  };
  const onNodeDown = (e, id) => {
    if (e.button !== 0) return;
    const tag = e.target.tagName;
    if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.target.closest('.nb-icon-btn')) return;
    e.stopPropagation();
    setMenu(null);
    let ids = selRef.current;
    if (e.shiftKey) { ids = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]; select(ids); return; }
    if (!ids.includes(id)) { ids = [id]; select(ids); }
    const nodes = gRef.current.nodes.filter((n) => ids.includes(n.id));
    const start = nodes.map((n) => [n.x, n.y]), sx = e.clientX, sy = e.clientY, before = snapshot();
    let moved = false;
    drag((ev) => {
      const z = viewRef.current.z, dx = (ev.clientX - sx) / z, dy = (ev.clientY - sy) / z;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;
      nodes.forEach((n, i) => { n.x = Math.round(start[i][0] + dx); n.y = Math.round(start[i][1] + dy); });
      setVer((v) => v + 1);
    }, () => { if (moved) { undoRef.current.push(before); redoRef.current = []; scheduleSave(); } });
  };
  const onPortDown = (e, id) => {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const [wx, wy] = toWorld(e.clientX, e.clientY), sx = e.clientX, sy = e.clientY;
    setConn({ from: id, x: wx, y: wy });
    drag((ev) => { const [x, y] = toWorld(ev.clientX, ev.clientY); setConn({ from: id, x, y }); }, (ev) => {
      setConn(null);
      const el = doc.elementFromPoint(ev.clientX, ev.clientY);
      const target = el && el.closest && el.closest('[data-node-id]');
      if (target) {
        // The lower half of a gate or a latent loss is its second port.
        const r = target.getBoundingClientRect();
        const port = C.TWO_PORTS.has(target.dataset.nodeType) && ev.clientY > r.top + r.height * 0.55 ? 'if' : 'in';
        // Back onto its own node: a self-loop, but only after a real drag, not a click on the port.
        if (target.dataset.nodeId !== id || Math.hypot(ev.clientX - sx, ev.clientY - sy) > 24) connect(id, target.dataset.nodeId, port);
      } else if (el && viewportRef.current.contains(el)) {
        const [x, y] = toWorld(ev.clientX, ev.clientY);
        const r = rootRef.current.getBoundingClientRect();
        setMenu({ kind: 'add', x: ev.clientX - r.left, y: ev.clientY - r.top, at: [x, y - 40], from: id });
      }
    });
  };
  const onResizeDown = (e, id) => {
    e.stopPropagation(); e.preventDefault();
    const n = gRef.current.nodes.find((x) => x.id === id), sx = e.clientX, sy = e.clientY, w0 = n.w, h0 = n.h, before = snapshot();
    drag((ev) => {
      const z = viewRef.current.z;
      n.w = Math.round(clamp(w0 + (ev.clientX - sx) / z, n.type === 'note' ? 120 : 180, 1200));
      n.h = Math.round(clamp(h0 + (ev.clientY - sy) / z, n.type === 'note' ? 40 : 140, 900));
      setVer((v) => v + 1);
    }, () => { undoRef.current.push(before); scheduleSave(); });
  };
  // Turning a 3-D graph: a drag on it. The angles are part of the graph node, without undo.
  const onSpin = (e, node) => {
    if (e.button !== 0 || isFlat(pcaRef.current.get(node.id))) return; // a line or a flat picture: the drag moves the node
    e.stopPropagation(); e.preventDefault();
    setMenu(null);
    const c = node.cfg, sx = e.clientX, sy = e.clientY, yaw = Number.isFinite(c.yaw) ? c.yaw : PCA_YAW, pitch = Number.isFinite(c.pitch) ? c.pitch : PCA_PITCH;
    let moved = false;
    drag((ev) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      hoverRef.current.delete(node.id);
      c.yaw = +((yaw + dx * 0.01) % (2 * Math.PI)).toFixed(3);
      c.pitch = +clamp(pitch + dy * 0.01, -1.5, 1.5).toFixed(3);
      requestDraw();
    }, (ev) => { if (moved) scheduleSave(); else if (ev.shiftKey) select([...selRef.current, node.id]); else select([node.id]); });
  };
  const resetSpin = (node) => { delete node.cfg.yaw; delete node.cfg.pitch; requestDraw(); scheduleSave(); };
  const editLoader = (id) => { setMenu(null); setEditing(id); };
  const onNodeMenu = (e, id) => {
    e.preventDefault(); e.stopPropagation();
    if (!selRef.current.includes(id)) select([id]);
    const r = rootRef.current.getBoundingClientRect();
    setMenu({ kind: 'node', x: e.clientX - r.left, y: e.clientY - r.top, id });
  };
  const onEdgeMenu = (e, id) => {
    e.preventDefault(); e.stopPropagation();
    select([id]);
    const r = rootRef.current.getBoundingClientRect();
    setMenu({ kind: 'edge', x: e.clientX - r.left, y: e.clientY - r.top, id });
  };
  const onCanvasDouble = (e) => {
    if (e.target.closest('[data-node-id]') || e.target.closest('.nb-glyph')) return;
    const [x, y] = toWorld(e.clientX, e.clientY);
    const r = rootRef.current.getBoundingClientRect();
    setMenu({ kind: 'add', x: e.clientX - r.left, y: e.clientY - r.top, at: [x - 42, y - 52] });
  };
  // Wheel: scroll pans, ⌘/ctrl (and pinch) zooms around the pointer. Not passive, so it can stop the page.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      const v = viewRef.current;
      if (e.ctrlKey || e.metaKey) {
        const r = vp.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
        const z = clamp(v.z * Math.exp(-e.deltaY * (e.ctrlKey && !e.metaKey ? 0.01 : 0.002)), 0.2, 2.5);
        setView({ z, x: sx - ((sx - v.x) * z) / v.z, y: sy - ((sy - v.y) * z) / v.z });
      } else setView({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY });
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, []);
  const zoomBy = (f) => {
    const vp = viewportRef.current, v = viewRef.current, sx = vp.clientWidth / 2, sy = vp.clientHeight / 2, z = clamp(v.z * f, 0.2, 2.5);
    setView({ z, x: sx - ((sx - v.x) * z) / v.z, y: sy - ((sy - v.y) * z) / v.z });
  };

  // Palette drag and drop
  const onDrop = (e) => {
    const id = e.dataTransfer.getData('application/x-nnb-preset');
    if (!id) return;
    e.preventDefault();
    const [x, y] = toWorld(e.clientX, e.clientY);
    addNode(id, [x - 42, y - 52]);
  };

  // ── Keys ──
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target, tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
      if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (mod && k === 'y') { e.preventDefault(); redo(); }
      else if (mod && k === 's') { e.preventDefault(); saveFile(e.shiftKey); }
      else if (mod && k === 'o') { e.preventDefault(); openFile(); }
      else if (mod && k === 'a') { e.preventDefault(); select(gRef.current.nodes.map((n) => n.id)); }
      else if (mod && k === 'd') { e.preventDefault(); if (selRef.current.length) duplicate(selRef.current.filter((id) => id.startsWith('n'))); }
      else if (mod) return;
      else if (k === 'delete' || k === 'backspace') { if (selRef.current.length) { e.preventDefault(); removeIds(selRef.current); } }
      else if (k === ' ') { e.preventDefault(); togglePlay(); }
      else if (k === 'escape') { setMenu(null); setSel([]); }
      else if (k === 'f') { e.preventDefault(); fitView(); }
      else if (k === '.') { e.preventDefault(); step(); }
    };
    doc.addEventListener('keydown', onKey);
    return () => doc.removeEventListener('keydown', onKey);
  });

  // Redraw on a light / dark switch.
  useEffect(() => {
    const sub = platform.host.appearance$ && platform.host.appearance$.subscribe(() => requestDraw());
    return () => sub && sub.unsubscribe && sub.unsubscribe();
  }, []);

  // An app's model: follow what the app does with it (training, rows, episodes, edits through
  // the API) at most four times a second.
  useEffect(() => {
    if (!attach) return undefined;
    let timer = 0, last = 0;
    const refresh = () => {
      timer = 0; last = performance.now();
      const h = trainerRef.current.history;
      setStats(h.length ? h[h.length - 1] : null);
      requestViz();
    };
    const soon = () => { if (!timer) timer = setTimeout(refresh, Math.max(0, 250 - (performance.now() - last))); };
    const offs = [
      attach.on('change', (e) => {
        gRef.current = attach.graph; netRef.current = attach.net; trainerRef.current = attach.trainer;
        if (e && e.settings) { const t = { ...attach.trainCfg, speed: trainCfgRef.current.speed }; setTrainCfg(t); trainCfgRef.current = t; }
        if (e && e.reset) setStats(null);
        setVer((v) => v + 1); requestViz();
      }),
      attach.on('train', soon),
      attach.on('data', () => { if (vizRef.current) vizRef.current.stale = true; soon(); }),
      attach.on('episode', soon),
      attach.on('dispose', () => { setRunning(false); flash(`${attach.app} has closed this network: you can still look at it, change it and save it`); setVer((v) => v + 1); }),
    ];
    return () => { clearTimeout(timer); for (const off of offs) off(); };
  }, []);

  // Window title, hot exit, test hooks.
  useEffect(() => { props.setTitle && props.setTitle(attach && !owned ? `${attach.name} — Neural Network Builder` : file ? `${baseName(file)} — Neural Network Builder` : 'Neural Network Builder'); }, [file]);
  useEffect(() => {
    if (!boot.view) setTimeout(() => fitView(), 0);
    if (dataRef.current.pending && sourceKey(C, dataCfgRef.current, gRef.current)) applyData(dataCfgRef.current);
    const unregister = register({ save: saveState });
    win.__nnb = {
      core: C, graph: () => gRef.current, net: () => netRef.current, data: () => dataRef.current, viz: () => vizRef.current,
      trainer: () => trainerRef.current, train: (n) => { for (let i = 0; i < n; i++) trainerRef.current.step(netRef.current, dataRef.current, trainCfgRef.current); setStats(evalNow()); requestViz(); },
      loadTemplate, view: () => viewRef.current, running: () => runningRef.current, file: () => fileRef.current, selection: () => selRef.current, flush: saveState, model: () => attach || null,
      tried: () => triedRef.current, showPicture: (pic) => showPicture(pic), pca: (id) => pcaRef.current.get(id), sandbox: () => win.__nnbSandbox || null, sql: () => !!sqlReady,
      dataCfg: () => dataCfgRef.current, changeData: (patch) => changeData(patch), loading: () => loadRef.current.key, select: (ids) => select(ids),
      generate: (prompt, length, temperature) => {
        const data = dataRef.current, ids = C.encodeText(data, prompt);
        return C.decodeText(data, C.generate(netRef.current, data, ids, length, temperature || 0).slice(ids.length));
      },
    };
    return () => { unregister(); saveState(); if (loadRef.current.abort) loadRef.current.abort.abort(); };
  }, []);

  const ctx = Object.assign(api, {
    C, gRef, dataRef, netRef, vizRef, pcaRef, trainerRef, rngRef, hoverRef, docRef, selRef,
    requestDraw, requestViz, env, commit, touch, select, isMapEdge, removeIds, duplicate, addLayer, plotNodes, alignColumn, stepSample, onSpin, resetSpin, editLoader, flash, runLoader, attach,
    showPicture, choosePicture, addResize, loaderRun, loading, stopLoad, dataCfgRef, sourceOf: () => sources.get(sourceKey(C, dataCfgRef.current, gRef.current)) || null, anchor: () => rootRef.current,
    onNodeDown, onPortDown, onResizeDown, onNodeMenu, onEdgeMenu,
  });
  useDrawerIn(api, () => styleEdges(api));

  const g = gRef.current, net = netRef.current, data = dataRef.current;
  const selNode = sel.length === 1 ? g.nodes.find((n) => n.id === sel[0]) : null;
  const selEdge = sel.length === 1 && !selNode ? g.edges.find((e) => e.id === sel[0]) : null;
  const { paths, glyphs } = buildEdges(ctx, sel);
  let connPath = null;
  if (conn) {
    const s = g.nodes.find((n) => n.id === conn.from);
    if (s) { const [sx, sy] = port(C, s, 'out'); connPath = bezier(sx, sy, conn.x, conn.y).d; }
  }
  const hasIn = (n) => !['input', 'loader', 'note'].includes(n.type), hasOut = (n) => !['plot', 'note'].includes(n.type);
  const datasetList = C.DATASETS[dataCfg.problem];
  const dsDef = datasetList.find((d) => d.id === dataCfg.dataset) || datasetList[0];
  const generated = !dsDef.remote && !dsDef.custom && dataCfg.problem !== 'text';
  const bigImage = dataCfg.problem === 'image' && !!(dsDef.remote || dsDef.custom);
  const lastHist = stats;
  const isCode = dataCfg.problem === 'code', loaderOf = isCode ? C.loaderNode(g) : null;
  const src = dsDef.custom && !isCode ? sources.get(sourceKey(C, dataCfg, g)) : null;
  const canTry = !data.pending && (data.kind === 'image' || !!C.tryFields(data));

  return (
    <Ctx.Provider value={ctx}>
      <div className="nb-app" ref={rootRef} onMouseDown={(e) => { if (menu && !e.target.closest('.nb-menu')) setMenu(null); }}>
        {/* Toolbar */}
        <div className="nb-toolbar">
          <button className={`nb-icon-btn${panels.side ? ' on' : ''}`} data-action="toggle-sidebar" title="Data, training and nodes" onClick={() => setPanels((p) => ({ ...p, side: !p.side }))}><Icon name="side_navigation" /></button>
          <div className="nb-transport">
            <button className="nb-icon-btn" data-action="reset" title="Reset: new random starting values, training from step 0" onClick={() => { setRunning(false); resetTraining(true); }}><Icon name="restart_alt" /></button>
            <button className="nb-play" data-action={running ? 'pause' : 'play'} title={running ? 'Pause (Space)' : 'Train (Space)'} onClick={togglePlay}><Icon name={running ? 'pause' : 'play_arrow'} /></button>
            <button className="nb-icon-btn" data-action="step" title="One step (.)" onClick={step}><Icon name="skip_next" /></button>
          </div>
          <div className="nb-counter" data-status="step">
            <span className="nb-counter-label">Step</span>
            <span className="mono">{trainerRef.current.steps.toLocaleString()}</span>
            <span className="nb-counter-label">{attach && attach.agent ? 'Episodes' : 'Epoch'}</span>
            <span className="mono">{attach && attach.agent ? attach.agent.episodes.toLocaleString() : (lastHist ? lastHist.epoch : 0).toFixed(1)}</span>
          </div>
          <div className="nb-counter" data-status="loss">
            <span className="nb-counter-label">Train loss</span><span className="mono">{fmtLoss(lastHist && lastHist.train)}</span>
            <span className="nb-counter-label">Test loss</span><span className="mono" data-status="test-loss">{fmtLoss(lastHist && lastHist.test)}</span>
            {lastHist && Number.isFinite(lastHist.testAcc) && <><span className="nb-counter-label">Accuracy</span><span className="mono" data-status="accuracy">{fmtPct(lastHist.testAcc)}</span></>}
          </div>
          <Sparkline />
          {attach && (
            <span className={`nb-live${attach.disposed || owned ? ' off' : ''}`} data-role="live-chip"
              title={owned ? `Opened from a file${origin ? ` saved by ${origin}` : ''}: the app isn't using this copy` : attach.disposed ? `${attach.app} has closed it` : `${attach.app} is using this network: your changes reach it at once`}>
              <span className="nb-live-dot" />{owned ? (origin ? `From ${origin}` : 'App model') : attach.disposed ? 'Closed' : `Live · ${attach.app}`}
            </span>
          )}
          <div className="nb-spacer" />
          <button className="nb-icon-btn" data-action="undo" title={`Undo (${MOD}Z)`} disabled={!undoRef.current.length} onClick={undo}><Icon name="undo" /></button>
          <button className="nb-icon-btn" data-action="redo" title={`Redo (⇧${MOD}Z)`} disabled={!redoRef.current.length} onClick={redo}><Icon name="redo" /></button>
          {!attach && <button className="nb-btn" data-action="examples" onClick={(e) => { const r = rootRef.current.getBoundingClientRect(), b = e.currentTarget.getBoundingClientRect(); setMenu(menu && menu.kind === 'examples' ? null : { kind: 'examples', x: b.right - r.left, y: b.bottom - r.top + 6, right: true }); }}><Icon name="school" /> Examples</button>}
          {!attach && <button className="nb-icon-btn" data-action="new" title="New network" onClick={newNetwork}><Icon name="note_add" /></button>}
          {!attach && <button className="nb-icon-btn" data-action="open" title={`Open… (${MOD}O)`} onClick={openFile}><Icon name="folder_open" /></button>}
          <button className="nb-icon-btn" data-action="save" title={`Save (${MOD}S), Save As (⇧${MOD}S)`} onClick={() => saveFile(false)}><Icon name="save" /></button>
          <button className={`nb-icon-btn${panels.insp ? ' on' : ''}`} data-action="toggle-inspector" title="Inspector" onClick={() => setPanels((p) => ({ ...p, insp: !p.insp }))}><Icon name="right_panel_open" /></button>
        </div>

        <div className="nb-body">
          {/* Sidebar */}
          {panels.side && (
            <aside className="nb-side">
              {attach ? <Section title="Data"><AppDataPanel model={attach} owned={owned} origin={origin} /></Section> : <Section title="Data">
                <div className="nb-seg grid" role="tablist">
                  {C.PROBLEMS.map((p) => <button key={p.id} role="tab" aria-selected={dataCfg.problem === p.id} className={dataCfg.problem === p.id ? 'on' : ''} data-problem={p.id} title={p.title} onClick={() => { setRunning(false); changeData({ problem: p.id }); }}>{p.label}</button>)}
                </div>
                {isCode && loaderOf && <LoaderPanel node={loaderOf} />}
                {isCode && !loaderOf && <button className="nb-btn wide" data-action="add-loader" onClick={() => changeData({ problem: 'code' })}><Icon name="data_object" /> Add a Data loader</button>}
                {!isCode && <div className="nb-datasets">
                  {datasetList.map((d) => <DatasetTile key={d.id} problem={dataCfg.problem} ds={d} on={dataCfg.dataset === d.id}
                    onClick={() => { setRunning(false); if (d.custom) chooseFile(); else changeData({ dataset: d.id }); }} />)}
                </div>}
                {loading && (
                  <div className="nb-loading" data-role="loading" role="status">
                    <div className="nb-loading-text"><span>{loading.label}…</span>
                      <span className="mono">{loading.total ? (loading.unit !== 'bytes' ? `${loading.got.toLocaleString()} / ${loading.total.toLocaleString()}` : `${fmtBytes(loading.got)} / ${fmtBytes(loading.total)}`) : ''}</span></div>
                    <div className="nb-bar"><div style={{ width: loading.total ? `${Math.round((loading.got / loading.total) * 100)}%` : '35%' }} className={loading.total ? '' : 'busy'} /></div>
                    <button className="nb-linkish" data-action="stop-loading" onClick={stopLoad}>Stop</button>
                  </div>
                )}
                {dataError && !loading && <p className="nb-error flush" role="alert" data-role="data-error"><Icon name="error" /> {dataError}</p>}
                {dsDef.custom && !isCode && (dataCfg.file ? (
                  <div className="nb-file-row" data-role="data-file">
                    <Icon name={dataCfg.problem === 'image' && !/\.npz$/i.test(dataCfg.file) ? 'folder' : 'description'} />
                    <span title={dataCfg.file}>{baseName(dataCfg.file)}</span>
                    <button className="nb-icon-btn small" data-action="choose-file" title="Choose another" onClick={chooseFile}><Icon name="folder_open" /></button>
                    <button className="nb-icon-btn small" data-action="reload-file" title="Read it again (after changing it)" onClick={reloadFile}><Icon name="refresh" /></button>
                  </div>
                ) : <button className="nb-btn wide" data-action="choose-file" onClick={chooseFile}><Icon name="folder_open" /> {dataCfg.problem === 'image' ? 'Choose a folder or .npz…' : dataCfg.problem === 'table' ? 'Choose a table…' : 'Choose a text file…'}</button>)}
                {src && src.tables && src.tables.length > 1 && (
                  <Row label="Table" hint="The database's tables and views"><Select value={src.table} data-role="table" onChange={(v) => { setRunning(false); changeData({ table: v }); }}
                    options={src.tables.map((t) => ({ value: t.name, label: t.rows == null ? `${t.name} (view)` : `${t.name} · ${t.rows.toLocaleString()} rows` }))} /></Row>
                )}
                {!data.pending && <p className="nb-muted nb-data-line" data-role="data-summary">{dataSummary(C, data)}</p>}
                {data.problem === 'table' && !data.pending && (
                  <>
                    <Row label="Predict" hint="The column the network learns to predict; the others are its inputs">
                      <Select value={data.target} data-role="target" onChange={(v) => changeData({ target: v })} options={(data.tableColumns || [data.target]).map((c) => ({ value: c, label: c }))} />
                    </Row>
                    <Row label="As" hint="A number (regression) or one of a few values (classification)">
                      <Select value={dataCfg.task} data-role="task" onChange={(v) => changeData({ task: v })}
                        options={[{ value: 'auto', label: `Automatic: ${data.task === 'regression' ? 'a number' : 'classes'}` }, { value: 'regression', label: 'A number (regression)' }, { value: 'classify', label: 'Classes (classification)' }]} />
                    </Row>
                    <button className="nb-btn wide" data-action="add-inputs" onClick={addFeatureInputs}><Icon name="input" /> Add an input per column</button>
                  </>
                )}
                {isCode && !data.pending && data.task !== 'none' && (
                  <Row label="As" hint="What y is: a number (regression) or one of a few values (classification)">
                    <Select value={dataCfg.task} data-role="task" onChange={(v) => changeData({ task: v })}
                      options={[{ value: 'auto', label: `Automatic: ${data.task === 'regression' ? 'a number' : 'classes'}` }, { value: 'regression', label: 'A number (regression)' }, { value: 'classify', label: 'Classes (classification)' }]} />
                  </Row>
                )}
                {bigImage && (
                  <>
                    <Row label="Samples" hint="How many images to use (picked at random)"><Select value={String(dataCfg.n)} data-role="samples" onChange={(v) => changeData({ n: Number(v) })} options={IMAGE_SAMPLES.map((v) => ({ value: String(v), label: v.toLocaleString() }))} /></Row>
                    <Row label="Size" hint="Half averages each 2×2 block: four times less to compute">
                      <div className="nb-seg small">{['full', 'half'].map((v) => <button key={v} className={dataCfg.size === v ? 'on' : ''} data-size={v} onClick={() => changeData({ size: v })}>{v === 'full' ? 'Full' : 'Half'}</button>)}</div>
                    </Row>
                  </>
                )}
                {dataCfg.problem === 'text' && dataCfg.dataset !== 'reverse' && (
                  <Row label="Context" hint="How many characters the network reads before predicting the next one"><Select value={String(dataCfg.context)} data-role="context" onChange={(v) => changeData({ context: Number(v) })} options={C.CONTEXTS.map((v) => ({ value: String(v), label: `${v} characters` }))} /></Row>
                )}
                {generated && <Row label="Noise"><input type="range" className="nb-range" min={0} max={100} step={5} value={Math.round(dataCfg.noise * 100)} onChange={(e) => changeData({ noise: Number(e.target.value) / 100 })} /><span className="nb-range-val mono">{Math.round(dataCfg.noise * 100)}%</span></Row>}
                {<Row label="Training" hint="The share of the samples used for training; the rest test it"><input type="range" className="nb-range" min={10} max={90} step={5} value={dataCfg.trainPct} onChange={(e) => changeData({ trainPct: Number(e.target.value) })} /><span className="nb-range-val mono">{dataCfg.trainPct}%</span></Row>}
                {generated && <Row label="Samples"><input type="range" className="nb-range" min={dataCfg.problem === 'table' ? 40 : 20} max={dataCfg.problem === 'table' ? 2000 : 600} step={10} value={dataCfg.n} onChange={(e) => changeData({ n: Number(e.target.value) })} /><span className="nb-range-val mono">{dataCfg.n}</span></Row>}
                {dataCfg.dataset === 'reverse' && <Row label="Samples"><input type="range" className="nb-range" min={200} max={6000} step={100} value={dataCfg.n} onChange={(e) => changeData({ n: Number(e.target.value) })} /><span className="nb-range-val mono">{dataCfg.n}</span></Row>}
                {(generated || bigImage || dataCfg.dataset === 'reverse' || dataCfg.dataset === 'tales' || (data.problem === 'table' && !data.pending)) && (
                  <button className="nb-btn wide" data-action="regenerate" title={generated || dataCfg.dataset === 'reverse' || dataCfg.dataset === 'tales' ? 'Make new samples' : 'Pick and split the samples again'} onClick={() => changeData({ seed: dataCfg.seed + 1 })}><Icon name="casino" /> {generated || dataCfg.dataset === 'reverse' || dataCfg.dataset === 'tales' ? 'New samples' : 'Shuffle the samples'}</button>
                )}
                {(data.kind === 'image' || data.kind === 'text' || data.loader) && !data.pending && (
                  <div className="nb-sample-row" data-role="sample">
                    <button className="nb-icon-btn small" title="Previous sample" onClick={() => stepSample(-1)}><Icon name="chevron_left" /></button>
                    <SampleName sample={sample} tried={tried} />
                    <button className="nb-icon-btn small" title="Next sample" onClick={() => stepSample(1)}><Icon name="chevron_right" /></button>
                  </div>
                )}
              </Section>}
              {canTry && (
                <Section title="Try it">
                  {data.kind === 'image' ? <TryPicture tried={tried} /> : <TryValues key={`${dataCfg.problem}:${dataCfg.dataset}:${dataCfg.file || ''}:${data.features.join(' ')}`} />}
                </Section>
              )}
              {data.kind === 'text' && !data.pending && (
                <Section title="Generate">
                  <GeneratePanel key={`${dataCfg.dataset}:${dataCfg.file || ''}`} />
                </Section>
              )}
              <Section title="Training">
                <Row label="Learning rate"><Select value={String(trainCfg.lr)} data-role="lr" onChange={(v) => changeTrain({ lr: Number(v) })} options={withCurrent(LRS, trainCfg.lr).map((v) => ({ value: String(v), label: String(v) }))} /></Row>
                <Row label="Optimizer"><Select value={trainCfg.optimizer} onChange={(v) => changeTrain({ optimizer: v })} options={C.OPTIMIZERS.map((o) => ({ value: o.id, label: o.label }))} /></Row>
                <Row label="Batch size"><Select value={String(trainCfg.batch)} onChange={(v) => changeTrain({ batch: Number(v) })} options={withCurrent(BATCHES, trainCfg.batch).map((v) => ({ value: String(v), label: String(v) }))} /></Row>
                <Row label="Regularization"><Select value={trainCfg.reg} onChange={(v) => changeTrain({ reg: v })} options={[{ value: 'none', label: 'None' }, { value: 'l1', label: 'L1' }, { value: 'l2', label: 'L2' }]} /></Row>
                {trainCfg.reg !== 'none' && <Row label="Rate"><Select value={String(trainCfg.regRate)} onChange={(v) => changeTrain({ regRate: Number(v) })} options={withCurrent(REG_RATES, trainCfg.regRate).map((v) => ({ value: String(v), label: String(v) }))} /></Row>}
                <Row label="Clip gradients" hint="Caps the size of each step, so a bad step can't blow the network up"><Select value={String(trainCfg.clip)} onChange={(v) => changeTrain({ clip: Number(v) })} options={withCurrent(CLIPS, trainCfg.clip).map((v) => ({ value: String(v), label: v ? `at ${v}` : 'Off' }))} /></Row>
                {!(attach && attach.agent) && <Row label="Speed"><Select value={String(trainCfg.speed)} onChange={(v) => changeTrain({ speed: Number(v) })} options={SPEEDS.map((s, i) => ({ value: String(i), label: `${s.label} · ${s.steps}/frame` }))} /></Row>}
              </Section>
              <Section title="Add">
                {PRESET_GROUPS.filter((grp) => PRESETS.some((p) => p.group === grp && !(attach && p.type === 'loader'))).map((grp) => (
                  <div key={grp} className="nb-pal-group">
                    <div className="nb-pal-head">{grp}</div>
                    <div className="nb-palette">
                      {PRESETS.filter((p) => p.group === grp && !(attach && p.type === 'loader')).map((p) => (
                        <button key={p.id} className="nb-pal" data-preset={p.id} title={`${p.label}: ${p.hint}`} draggable
                          onDragStart={(e) => { e.dataTransfer.setData('application/x-nnb-preset', p.id); e.dataTransfer.effectAllowed = 'copy'; }}
                          onClick={() => addNode(p.id)}>
                          <Icon name={p.icon} /><span>{p.short || p.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </Section>
            </aside>
          )}

          {/* Canvas */}
          <div className="nb-viewport" ref={viewportRef} data-role="canvas"
            style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${22 * view.z}px ${22 * view.z}px` }}
            onMouseDown={onBackgroundDown} onDoubleClick={onCanvasDouble}
            onDragOver={(e) => { if ([...e.dataTransfer.types].includes('application/x-nnb-preset')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
            onDrop={onDrop}>
            <div className="nb-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})` }}>
              <svg className="nb-edges" width="1" height="1">
                {paths}
                {connPath && <path className="nb-edge-temp" d={connPath} />}
              </svg>
              {g.nodes.map((n) => (
                <NodeView key={n.id} node={n} x={n.x} y={n.y} w={n.w} h={n.h} ver={ver}
                  selected={sel.includes(n.id)} error={net.info.get(n.id) ? net.info.get(n.id).error : ''}
                  title={nodeTitle(C, n)} sub={nodeSub(C, n, net)} hasIn={hasIn(n)} hasOut={hasOut(n)} />
              ))}
              {glyphs}
              {box && <div className="nb-box" style={{ left: Math.min(box.x0, box.x1), top: Math.min(box.y0, box.y1), width: Math.abs(box.x1 - box.x0), height: Math.abs(box.y1 - box.y0) }} />}
            </div>
            {!g.nodes.length && <div className="nb-empty"><Icon name="device_hub" /><p>Add nodes from the left, or pick one of the Examples.</p></div>}
            <div className="nb-zoom" onMouseDown={(e) => e.stopPropagation()}>
              <button className="nb-icon-btn small" data-action="zoom-out" title="Zoom out" onClick={() => zoomBy(1 / 1.2)}><Icon name="remove" /></button>
              <button className="nb-zoom-val mono" data-action="fit" title="Fit the network (F)" onClick={() => fitView()}>{Math.round(view.z * 100)}%</button>
              <button className="nb-icon-btn small" data-action="zoom-in" title="Zoom in" onClick={() => zoomBy(1.2)}><Icon name="add" /></button>
            </div>
          </div>

          {/* Inspector */}
          {panels.insp && (
            <aside className="nb-inspector">
              {selNode ? <NodeInspector key={selNode.id} node={selNode} stats={stats} />
                : selEdge ? <EdgeInspector key={selEdge.id} edge={selEdge} />
                  : sel.length > 1 ? <MultiInspector ids={sel} />
                    : <Summary stats={stats} />}
            </aside>
          )}
        </div>

        {editing && g.nodes.some((n) => n.id === editing && n.type === 'loader') && <LoaderEditor key={editing} node={g.nodes.find((n) => n.id === editing)} close={() => setEditing(null)} />}
        {menu && <Menu menu={menu} close={() => setMenu(null)} actions={{ addNode, loadTemplate, removeIds, duplicate, plotNodes, select, commit }} />}
        {toast && <div key={toast.at} className={`nb-toast ${toast.kind}`} role="status">{toast.text}</div>}
      </div>
    </Ctx.Provider>
  );
};

// The Data section of an app's model: who feeds it, what it reads and predicts, its rows, and an
// agent's progress. It reads the model again twice a second.
const AppDataPanel = ({ model, owned, origin }) => {
  const [, setTick] = useState(0);
  useEffect(() => { const t = setInterval(() => setTick((v) => v + 1), 500); return () => clearInterval(t); }, []);
  const d = model.data, ag = model.agent, st = ag ? ag.stats : null, n = (v) => Number(v).toLocaleString();
  const tags = (names, role) => (
    <div className="nb-tags" data-role={role}>
      {names.slice(0, 24).map((name, i) => <span key={i} className="nb-tag" title={name}>{name}</span>)}
      {names.length > 24 && <span className="nb-tag more">+{names.length - 24}</span>}
    </div>
  );
  const source = owned ? `opened from a file${origin ? ` saved by ${origin}` : ''}` : model.disposed ? `${model.app} has closed it` : `fed by ${model.app}`;
  const note = ag
    ? (owned ? `It learns while it plays: open this file in ${origin || 'the app that saved it'}. What you change here is in the file once you save it.`
      : `${model.app} trains it while it plays. Change the network here (a neuron, an activation) and the agent goes on learning with your change; Reset starts it over.`)
    : (owned ? 'The rows stayed with the app: the file has the network and how it scales its inputs.'
      : `${model.app} adds the rows. Train here or let the app do it: it's the same network.`);
  return (
    <div className="nb-appdata" data-role="app-data">
      <p className="nb-app-source" data-role="app-source"><Icon name={owned ? 'description' : model.disposed ? 'link_off' : 'sensors'} /><span><b>{model.name}</b>, {source}</span></p>
      <div className="nb-app-label">Reads</div>
      {tags(model.inputs, 'app-inputs')}
      <div className="nb-app-label">{ag ? 'Actions' : d.task === 'classify' ? `Classes of ${d.target}` : 'Predicts'}</div>
      {tags(model.outputs, 'app-outputs')}
      <div className="nb-statgrid">
        {ag ? (
          <>
            <span>Steps played</span><b className="mono" data-role="agent-steps">{n(st.steps)}</b>
            <span>Episodes</span><b className="mono" data-role="agent-episodes">{n(st.episodes)}</b>
            <span>Exploring</span><b className="mono" data-role="agent-epsilon">{fmtPct(st.epsilon)}</b>
            <span>Remembered steps</span><b className="mono">{n(st.memory)}</b>
            <span>Return, last 20</span><b className="mono" data-role="agent-return">{fmtNum(st.meanReturn)}</b>
            <span>Best return</span><b className="mono">{fmtNum(st.bestReturn)}</b>
          </>
        ) : (
          <>
            <span>Rows</span><b className="mono" data-role="app-rows">{n(d.N)}</b>
            <span>Training · test</span><b className="mono">{n(d.train.length)} · {n(d.test.length)}</b>
            {d.added > d.N && <><span>Added in all</span><b className="mono">{n(d.added)}</b></>}
          </>
        )}
      </div>
      {st && st.diverged && <p className="nb-error flush" role="alert"><Icon name="error" /> Training diverged: lower the learning rate, then press Reset.</p>}
      <p className="nb-muted">{note}</p>
    </div>
  );
};

const Sparkline = () => {
  const ctx = React.useContext(Ctx), ref = useRef(null);
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const g = prep(cv, 90, 26), th = theme(cv.ownerDocument);
    plotLoss(g, 90, 26, ctx.trainerRef.current.history, th, false);
  });
  return <canvas ref={ref} className="nb-spark" style={{ width: 90, height: 26 }} title="Loss while training: train in blue, test in orange" />;
};

// One line about the data: how much there is and what is predicted.
function dataSummary(C, d) {
  const n = (v) => Number(v).toLocaleString();
  if (d.loader) {
    const what = d.kind === 'image' ? `${d.raw.H}×${d.raw.W} images` : d.xShape.length ? `x: ${n(d.raw.K)} numbers` : 'x: a number';
    return `${n(d.N)} items · ${what} · ${d.task === 'none' ? 'no y' : d.task === 'classify' ? `y: ${d.classes} classes` : 'y: a number'}`;
  }
  if (d.kind === 'table') return `${n(d.N)} rows · ${d.features.length} input${d.features.length === 1 ? '' : 's'} · predicts ${d.target}${d.task === 'classify' ? ` (${d.classes} classes)` : ''}`;
  if (d.kind === 'text') return d.dataset === 'reverse' ? `${n(d.N)} puzzles of ${(d.T / 2) | 0} letters` : `${n(d.raw.ids.length)} characters · ${d.vocab.length} different · ${n(d.train.length)} training windows of ${d.T}`;
  if (d.kind === 'image') return `${n(d.N)} images, ${d.raw.H}×${d.raw.W} · ${d.classes} classes`;
  return `${n(d.N)} samples`;
}

// Which sample the canvas shows. It reads the drawn batch, which comes a frame after new data does.
const SampleName = ({ sample, tried }) => {
  const ctx = React.useContext(Ctx), [name, setName] = useState('');
  useDrawer(() => {
    const data = ctx.dataRef.current, viz = ctx.vizRef.current;
    const next = data.kind !== 'text' && data.task !== 'none' && viz && viz.data === data && !viz.batch.single ? sampleName({ data }, viz.batch, sample) : '';
    if (next !== name) setName(next);
  });
  return <span className="nb-sample-name">{tried ? 'Your picture' : `Sample ${sample + 1}${name ? `: ${name}` : ''}`}</span>;
};

const datasetCache = new Map();
const DatasetTile = ({ problem, ds, on, onClick }) => {
  const ctx = React.useContext(Ctx), ref = useRef(null), C = ctx.C;
  const loads = !!(ds.remote || ds.custom);
  useDrawer(() => {
    const cv = ref.current;
    if (!cv || loads) return;
    const key = `${problem}/${ds.id}`;
    let d = datasetCache.get(key);
    if (!d) { d = C.makeData({ problem, dataset: ds.id, n: problem === 'image' ? 40 : 120, seed: 3, noise: 0.05 }); datasetCache.set(key, d); }
    const th = theme(cv.ownerDocument), g = prep(cv, 48, 48);
    g.fillStyle = th.bg; roundRect(g, 0, 0, 48, 48, 7); g.fill();
    const P = (v) => 4 + ((clamp(v, -3, 3) + 3) / 6) * 40;
    if (d.kind === '1d') {
      g.fillStyle = rgb(POS, 0.8);
      for (let i = 0; i < d.N; i++) { g.beginPath(); g.arc(P(d.raw.x[i]), 48 - P(d.y[i] * 1.4), 1.2, 0, 7); g.fill(); }
    } else if (d.kind === '2d') {
      for (let i = 0; i < d.N; i++) { g.fillStyle = rgb(CLASS_RGB[d.labels[i]]); g.beginPath(); g.arc(P(d.raw.x1[i]), 48 - P(d.raw.x2[i]), 1.3, 0, 7); g.fill(); }
    } else if (d.kind === 'table') {
      // the first two inputs against each other, colored by the target
      const [a, b] = d.raw.cols;
      let lo = Infinity, hi = -Infinity;
      for (const v of d.y) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      for (let i = 0; i < Math.min(d.N, 120); i++) {
        g.fillStyle = d.labels ? rgb(CLASS_RGB[d.labels[i] % CLASS_RGB.length]) : rgb(divColor(((d.y[i] - lo) / (hi - lo || 1)) * 2 - 1, th));
        g.beginPath(); g.arc(P(a[i] * 1.2), 48 - P(b[i] * 1.2), 1.3, 0, 7); g.fill();
      }
    } else if (d.kind === 'text') {
      const text = d.dataset === 'reverse' ? 'abcde>\nedcba\nhgabc>\ncbagh' : C.decodeText(d, d.raw.ids.slice(0, 200));
      const lines = text.split(/\n| (?=\S{5,})/).filter(Boolean).slice(0, 4);
      g.fillStyle = th.text2; g.font = `8.5px ${'ui-monospace, Menlo, monospace'}`; g.textBaseline = 'top';
      lines.forEach((l, i) => g.fillText(l.slice(0, 7), 5, 5 + i * 10));
    } else {
      const t = new C.Tensor(d.raw.img, [d.N, 8, 8]);
      for (let k = 0; k < 4; k++) drawMap(g, t, k, 4 + (k % 2) * 21, 4 + Math.floor(k / 2) * 21, 19, 19, { th }, true);
    }
  });
  const cached = ds.remote && sources.has(`remote:${ds.id}`);
  return (
    <button className={`nb-ds${on ? ' on' : ''}`} data-dataset={ds.id} title={ds.remote ? `${ds.math}. ${cached ? 'Downloaded' : `Downloads ${fmtBytes(remoteSize(C, ds.id))}`}` : ds.math || ds.label} onClick={onClick}>
      {loads ? (
        <div className="nb-ds-icon">
          <Icon name={ds.remote ? (cached ? 'download_done' : 'download') : problem === 'image' ? 'folder_open' : 'upload_file'} />
          <small>{ds.remote ? fmtBytes(remoteSize(C, ds.id)) : 'Open…'}</small>
        </div>
      ) : <canvas ref={ref} style={{ width: 48, height: 48 }} />}
      <span>{ds.label}</span>
    </button>
  );
};

// Text from the trained network: a prompt, how much to write and how adventurous to be.
const GeneratePanel = () => {
  const ctx = React.useContext(Ctx), C = ctx.C, data = ctx.dataRef.current;
  const reverse = data.dataset === 'reverse';
  const [prompt, setPrompt] = useState(() => (reverse ? 'hgabc>' : data.dataset === 'tales' ? 'once there was a ' : data.dataset === 'verse' ? 'the ' : C.decodeText(data, data.raw.ids.slice(0, Math.min(16, data.T)))));
  const [length, setLength] = useState(reverse ? 5 : 120);
  const [temp, setTemp] = useState(reverse ? 0 : 0.8);
  const [out, setOut] = useState(null);
  const go = () => {
    const net = ctx.netRef.current, d = ctx.dataRef.current;
    if (!net.output || net.outputLoss !== 'seq') { setOut({ error: 'Connect a Dense layer with one value per character to the output first' }); return; }
    const ids = C.encodeText(d, prompt);
    try {
      const all = C.generate(net, d, ids, length, temp, C.rngFrom((Date.now() % 1e9) + 1));
      setOut({ prompt: C.decodeText(d, ids), text: C.decodeText(d, all.slice(ids.length)), dropped: [...prompt.replace(/\r/g, '')].length - ids.length });
    } catch (e) { setOut({ error: errMsg(e) }); }
  };
  return (
    <div className="nb-gen" data-role="generate">
      <input className="nb-text" value={prompt} spellCheck={false} placeholder="A prompt" data-role="prompt" maxLength={200}
        onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } }} />
      <Row label="Length"><Select value={String(length)} onChange={(v) => setLength(Number(v))} options={GEN_LENGTHS.map((v) => ({ value: String(v), label: `${v} characters` }))} /></Row>
      <Row label="Temperature" hint="0 always takes the likeliest character; higher picks less likely ones more often"><Select value={String(temp)} data-role="temperature" onChange={(v) => setTemp(Number(v))} options={TEMPERATURES.map((t) => ({ value: String(t.value), label: t.label }))} /></Row>
      <button className="nb-btn wide" data-action="generate" onClick={go}><Icon name="edit_note" /> Generate</button>
      {out && (out.error ? <p className="nb-error flush">{out.error}</p> : (
        <>
          <p className="nb-gen-out mono" data-role="generated"><span className="nb-gen-prompt">{out.prompt}</span>{out.text}</p>
          {out.dropped > 0 && <p className="nb-muted">{out.dropped} character{out.dropped === 1 ? '' : 's'} of the prompt {out.dropped === 1 ? "isn't" : "aren't"} in this text, so {out.dropped === 1 ? 'it was' : 'they were'} left out.</p>}
        </>
      ))}
    </div>
  );
};

// ── Trying the network on the user's own values or picture ───────────────────────────────────
// A picture as grayscale numbers 0–1, its longer side PICTURE_SIDE at most. Transparent parts are
// white paper. Drawings on a light background are inverted: the datasets here are light on dark.
async function readPicture(win, path) {
  const size = fs.statSync(path).size;
  if (size > MAX_PICTURE) throw new Error(`it's too large (${fmtBytes(size)}; ${fmtBytes(MAX_PICTURE)} at most)`);
  const bmp = await win.createImageBitmap(new win.Blob([toBytes(fs.readFileSync(path)).slice()])).catch(() => { throw new Error("it isn't a picture this browser can read"); });
  const k = Math.min(1, PICTURE_SIDE / Math.max(bmp.width, bmp.height)), W = Math.max(1, Math.round(bmp.width * k)), H = Math.max(1, Math.round(bmp.height * k));
  const cv = win.document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, W, H);
  bmp.close();
  const px = g.getImageData(0, 0, W, H).data, data = new Float32Array(W * H);
  let edge = 0, m = 0;
  for (let i = 0; i < W * H; i++) {
    data[i] = (0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]) / 255;
    const x = i % W, y = (i / W) | 0;
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1) { edge += data[i]; m++; }
  }
  const pic = { name: baseName(path), data, H, W, invert: false };
  return edge / m > 0.5 ? invertPicture(pic) : pic;
}
const invertPicture = (pic) => ({ ...pic, data: pic.data.map((v) => 1 - v), invert: !pic.invert });

// What the network says about the tried sample, kept up to date while it trains. read() → what
// core.readPrediction gives, or null.
const Prediction = ({ read }) => {
  const ctx = React.useContext(Ctx), [text, setText] = useState('null');
  useDrawer(() => {
    let p = null;
    try { p = read(); } catch (e) { p = { error: errMsg(e) }; }
    if (p && p.probs) p = { best: p.best, probs: p.probs.map((v) => +v.toFixed(3)) };
    else if (p && p.values) p = { values: p.values.map((v) => ({ name: v.name, value: fmtNum(v.value) })) };
    const next = JSON.stringify(p);
    if (next !== text) setText(next);
  });
  const p = JSON.parse(text), names = ctx.dataRef.current.classNames;
  if (!p || p.error) {
    const why = p ? p.error : ctx.netRef.current.output ? 'No prediction yet' : ctx.gRef.current.nodes.some((n) => n.type === 'output') ? 'No prediction: the network has a problem (marked in red)' : 'Connect an output node to get a prediction';
    return <p className="nb-muted" data-role="prediction">{why}</p>;
  }
  if (p.values) return <div className="nb-statgrid nb-predict" data-role="prediction">{p.values.map((v, i) => <React.Fragment key={i}><span title={v.name}>{v.name}</span><b className="mono">{v.value}</b></React.Fragment>)}</div>;
  // A few classes keep their order; of many, the likeliest five.
  let rows = p.probs.map((v, c) => [c, v]);
  if (rows.length > 5) rows = rows.sort((a, b) => b[1] - a[1]).slice(0, 5);
  return (
    <div className="nb-probs" data-role="prediction" data-best={names[p.best]}>
      {rows.map(([c, v]) => (
        <div key={c} className={`nb-prob${c === p.best ? ' best' : ''}`}>
          <span className="nb-prob-name" title={names[c]}>{names[c]}</span>
          <div className="nb-prob-bar"><div style={{ width: `${v * 100}%`, background: rgb(CLASS_RGB[c % CLASS_RGB.length]) }} /></div>
          <span className="mono">{Math.round(v * 100)}%</span>
        </div>
      ))}
    </div>
  );
};

const shortNum = (v) => (Number.isFinite(v) ? String(+v.toPrecision(4)) : '');
const TryValues = () => {
  const ctx = React.useContext(Ctx), C = ctx.C, data = ctx.dataRef.current, fields = C.tryFields(data) || [];
  const fromRow = (i) => { const v = C.sampleValues(data, i); return Object.fromEntries(fields.map((f) => [f.key, f.cats ? v[f.key] || '' : shortNum(v[f.key])])); };
  const [state, setState] = useState(() => {
    // An agent, or a model whose app keeps the rows, has none to start from: the middle of each column.
    if (!data.test || !data.test.length || !data.raw) return { row: -1, values: Object.fromEntries(fields.map((f) => { const c = (data.columns || []).find((x) => x.col === f.key); return [f.key, f.cats ? f.cats[0] : shortNum(c ? c.mean : 0)]; })) };
    return { row: data.test[0], data, values: fromRow(data.test[0]) };
  });
  const another = () => { const row = data.test[Math.floor(Math.random() * data.test.length)]; setState({ row, data, values: fromRow(row) }); };
  const set = (key, v) => setState((s) => ({ ...s, row: -1, values: { ...s.values, [key]: v } }));
  const read = () => {
    const net = ctx.netRef.current, d = ctx.dataRef.current;
    if (d.pending || !net.output) return null;
    return C.readPrediction(net, d, net.run(C.tryBatch(d, state.values), {}), 0);
  };
  const bad = (f) => !f.cats && String(state.values[f.key] ?? '').trim() !== '' && !Number.isFinite(Number(String(state.values[f.key]).replace('−', '-')));
  // Its true answer, while the values are still a row's.
  let truth = '';
  if (state.row >= 0 && state.data === data && data.task !== 'none') {
    const i = state.row;
    truth = data.labels ? data.classNames[data.labels[i]] : data.y && data.y.length > i ? `${data.target || 'y'} ${fmtNum(data.y[i] * (data.yScale ? data.yScale.sd : 1) + (data.yScale ? data.yScale.mean : 0))}` : '';
  }
  return (
    <div className="nb-try" data-role="try-values">
      <div className="nb-try-fields">
        {fields.map((f) => (
          <Row key={f.key} label={f.label} hint={f.label}>
            {f.cats ? <Select value={state.values[f.key] || ''} data-field={f.key} aria-label={f.label} onChange={(v) => set(f.key, v)} options={[...f.cats.map((v) => ({ value: v, label: v })), { value: '', label: 'Something else' }]} />
              : <input className={`nb-text mono${bad(f) ? ' bad' : ''}`} inputMode="decimal" spellCheck={false} data-field={f.key} aria-label={f.label} placeholder="average" value={state.values[f.key] ?? ''} maxLength={40} onChange={(e) => set(f.key, e.target.value)} />}
          </Row>
        ))}
      </div>
      <Prediction read={read} />
      {data.test && data.test.length > 0 && data.raw && (
        <div className="nb-try-row">
          <button className="nb-linkish" data-action="try-row" onClick={another}>Fill in a test sample</button>
          {truth && <span className="nb-muted" data-role="try-truth">truly {truth}</span>}
        </div>
      )}
    </div>
  );
};

const TryPicture = ({ tried }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, ref = useRef(null), net = ctx.netRef.current, g = ctx.gRef.current, H = ctx.dataRef.current.raw.H, W = ctx.dataRef.current.raw.W;
  useDrawer(() => {
    const cv = ref.current;
    if (!cv) return;
    const pic = ctx.vizRef.current && ctx.vizRef.current.batch.single ? tried : null, th = theme(cv.ownerDocument), gg = prep(cv, 64, 64);
    gg.fillStyle = th.bg; roundRect(gg, 0, 0, 64, 64, 8); gg.fill();
    if (pic) drawMap(gg, new C.Tensor(pic.data, [1, pic.H, pic.W]), 0, 2, 2, 60, 60, { th }, true);
  });
  // The image sources the network reads, and whether each goes through a Resize node.
  const srcs = g.nodes.filter((n) => (n.type === 'loader' || (n.type === 'input' && n.cfg.feature === 'image')) && net.info.get(n.id) && !net.info.get(n.id).error && g.edges.some((e) => e.from === n.id && (g.nodes.find((x) => x.id === e.to) || {}).type !== 'plot'));
  const direct = srcs.some((n) => !net.anySize.has(n.id));
  const read = () => { const v = ctx.vizRef.current; return v && v.batch.single && v.res ? C.readPrediction(ctx.netRef.current, ctx.dataRef.current, v.res, 0) : null; };
  if (!tried) {
    return (
      <div className="nb-try" data-role="try-picture">
        <button className="nb-btn wide flat" data-action="try-picture" onClick={ctx.choosePicture}><Icon name="add_photo_alternate" /> Choose a picture…</button>
        <p className="nb-muted">Any picture, resized to the {H}×{W} pixels the network reads.</p>
      </div>
    );
  }
  return (
    <div className="nb-try" data-role="try-picture">
      <div className="nb-try-pic">
        <canvas ref={ref} style={{ width: 64, height: 64 }} data-role="try-preview" />
        <div>
          <span className="nb-try-name" title={tried.name}>{tried.name}</span>
          <Toggle checked={tried.invert} label="Inverted" title="The datasets are light on a dark background: a dark drawing on white paper has to be inverted" data-role="try-invert" onChange={() => ctx.showPicture(invertPicture(tried))} />
        </div>
      </div>
      {direct && <Row label="Fit" hint="What happens to a picture of another shape"><Select value={tried.fit} data-role="try-fit" onChange={(v) => ctx.showPicture({ ...tried, fit: v })} options={C.FITS.map((f) => ({ value: f.id, label: f.label }))} /></Row>}
      <Prediction read={read} />
      {direct && <button className="nb-btn wide" data-action="add-resize" title="The network then reads a picture of any size: it's resized on the canvas" onClick={ctx.addResize}><Icon name="aspect_ratio" /> Add a Resize node</button>}
      <div className="nb-try-row">
        <button className="nb-linkish" data-action="try-picture" onClick={ctx.choosePicture}>Another…</button>
        <button className="nb-linkish" data-action="try-samples" onClick={() => ctx.showPicture(null)}>Back to samples</button>
      </div>
    </div>
  );
};

// ── The Data loader's code ───────────────────────────────────────────────────────────────────
// JavaScript as lines of [class, text] for the editor. One pass, each token by a sticky pattern
// without nesting, so the time is in step with the length.
const JS_WORDS = new Set('async await break case catch class const continue default delete do else extends false finally for function get if in instanceof let new null of return set static super switch this throw true try typeof undefined var void while yield'.split(' '));
const JS_TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\[\s\S])*`?)|((?:0[xb][\da-f]+|\d+\.?\d*(?:e[+-]?\d+)?|\.\d+))|([A-Za-z_$][\w$]*)|(\s+)|([\s\S])/giy;
function highlightJs(text) {
  const lines = [[]];
  const push = (cls, t) => t.split('\n').forEach((part, i) => { if (i) lines.push([]); if (part) lines[lines.length - 1].push([cls, part]); });
  JS_TOKEN.lastIndex = 0;
  let m;
  while (JS_TOKEN.lastIndex < text.length && (m = JS_TOKEN.exec(text))) {
    const word = m[4];
    push(m[1] ? 'c' : m[2] ? 's' : m[3] ? 'n' : word ? (JS_WORDS.has(word) ? 'k' : word === 'Dataset' || /^\s*\(/.test(text.slice(JS_TOKEN.lastIndex, JS_TOKEN.lastIndex + 8)) ? 'f' : '') : '', m[0]);
  }
  return lines;
}

// A code editor without a library (as in ESP Workbench): a textarea whose text is transparent over
// the same text highlighted, and line numbers. Edits go through insertText, so ⌘Z undoes them all.
const CodeEdit = ({ value, onChange, onRun, badLine, label, handle }) => {
  const ta = useRef(null), hl = useRef(null), gut = useRef(null);
  const lines = useMemo(() => highlightJs(value), [value]);
  const follow = () => {
    const t = ta.current;
    if (!t) return;
    if (hl.current) hl.current.style.transform = `translate(${-t.scrollLeft}px, ${-t.scrollTop}px)`;
    if (gut.current) gut.current.style.transform = `translateY(${-t.scrollTop}px)`;
  };
  useEffect(follow, [value]);
  const insert = (text) => ta.current.ownerDocument.execCommand('insertText', false, text);
  handle.current = {
    focus: () => ta.current && ta.current.focus(),
    replaceAll: (text) => { ta.current.focus(); ta.current.select(); insert(text); ta.current.setSelectionRange(0, 0); ta.current.scrollTop = 0; },
    goTo: (line) => {
      const t = ta.current, before = t.value.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0), end = t.value.indexOf('\n', before);
      t.focus(); t.setSelectionRange(before, end < 0 ? t.value.length : end);
      t.scrollTop = Math.max(0, (line - 6) * 18);
    },
  };
  const keys = (e) => {
    const t = e.currentTarget, mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && (e.key === 'Enter' || e.key.toLowerCase() === 's')) { e.preventDefault(); onRun(); return; }
    if (mod || e.altKey) return;
    const v = t.value, a = t.selectionStart, b = t.selectionEnd;
    if (e.key === 'Tab') {
      e.preventDefault();
      if (!e.shiftKey && a === b) { insert('  '); return; }
      const from = v.lastIndexOf('\n', a - 1) + 1, to = b > a && v[b - 1] === '\n' ? b - 1 : b;
      const next = v.slice(from, to).split('\n').map((l) => (e.shiftKey ? l.replace(/^( {1,2}|\t)/, '') : `  ${l}`)).join('\n');
      t.setSelectionRange(from, to);
      insert(next);
      t.setSelectionRange(from, from + next.length);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const line = v.slice(v.lastIndexOf('\n', a - 1) + 1, a);
      insert(`\n${line.match(/^[ \t]*/)[0]}${/[{([]\s*(\/\/.*)?$/.test(line) ? '  ' : ''}`);
    }
  };
  return (
    <div className="nb-edit">
      <div className="nb-edit-gutter" aria-hidden="true"><div ref={gut}>{lines.map((_, i) => <div key={i} className={badLine === i + 1 ? 'bad' : undefined}>{i + 1}</div>)}</div></div>
      <div className="nb-edit-code">
        <pre className="nb-edit-hl" ref={hl} aria-hidden="true">{lines.map((l, i) => (
          <React.Fragment key={i}>{l.map(([c, t], j) => (c ? <span key={j} className={`hl-${c}`}>{t}</span> : <React.Fragment key={j}>{t}</React.Fragment>))}{'\n'}</React.Fragment>
        ))}</pre>
        <textarea ref={ta} className="nb-edit-ta" value={value} wrap="off" spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off" maxLength={core().LIMITS.code}
          aria-label={label} data-role="loader-code" onChange={(e) => onChange(e.target.value)} onScroll={follow} onKeyDown={keys} />
      </div>
    </div>
  );
};

// The files a loader reads: listed by path, handed to its class by name.
const LoaderFiles = ({ node, before }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, files = node.cfg.files || [];
  const change = (next) => { if (before) before(); ctx.commit((g) => { const n = g.nodes.find((x) => x.id === node.id); if (n) n.cfg.files = next; }); };
  const add = async () => {
    const picked = await platform.host.showFileDialog({ title: 'Files for the Data loader', message: 'The class reads them by name: this.csv(name), this.json(name), this.text(name), this.bytes(name)', start: files.length ? dirName(files[files.length - 1]) : HOME, multiple: true, anchor: ctx.anchor() });
    if (!picked || !picked.length) return;
    const next = files.slice();
    let left = 0;
    for (const p of picked.map(norm)) {
      if (next.includes(p)) continue;
      // Two files of the same name couldn't be told apart.
      if (next.length >= C.LIMITS.files || next.some((q) => baseName(q) === baseName(p))) { left++; continue; }
      next.push(p);
    }
    if (left) ctx.flash(`${left} file${left === 1 ? ' was' : 's were'} left out: ${C.LIMITS.files} at most, each with a name of its own`);
    if (next.length !== files.length) change(next);
  };
  return (
    <div data-role="loader-files">
      {files.map((p) => (
        <div key={p} className="nb-file-row"><Icon name="description" /><span title={p}>{baseName(p)}</span>
          <button className="nb-icon-btn small" title="Remove" data-action="remove-loader-file" onClick={() => change(files.filter((q) => q !== p))}><Icon name="close" /></button></div>
      ))}
      {files.length < C.LIMITS.files && <button className="nb-linkish" data-action="add-loader-file" onClick={add}>Add a file…</button>}
    </div>
  );
};

const LoaderPanel = ({ node }) => {
  const ctx = React.useContext(Ctx), used = ctx.dataCfgRef.current.problem === 'code';
  return (
    <div className="nb-loader" data-role="loader-panel">
      <div className="nb-try-row top">
        <button className="nb-btn nb-grow" data-action="edit-loader" title="The Dataset class: init() and index(i)" onClick={() => ctx.editLoader(node.id)}><Icon name="code" /> Edit {loaderName(node.cfg.code) === 'Data loader' ? 'the code' : loaderName(node.cfg.code)}…</button>
        <button className="nb-icon-btn" data-action="run-loader" title={used ? 'Run it again, with other random numbers' : 'Use this data'} onClick={() => ctx.runLoader()}><Icon name={used ? 'casino' : 'play_arrow'} /></button>
      </div>
      <LoaderFiles node={node} />
    </div>
  );
};

// The first items of a loader's data, as they came out of its class.
const LoaderItems = ({ src }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, ref = useRef(null), image = src.shape.length === 2;
  const count = Math.min(src.n, image ? 12 : 6), size = src.shape.reduce((a, b) => a * b, 1);
  useDrawer(() => {
    if (!ref.current) return;
    let hi = 0;
    for (let i = 0; i < count * size; i++) hi = Math.max(hi, Math.abs(src.x[i]));
    const t = new C.Tensor(Array.from(src.x.subarray(0, count * size), (v) => (hi > 1 ? v / hi : v)), [count, src.shape[0], src.shape[1]]);
    [...ref.current.querySelectorAll('canvas')].forEach((cv, i) => { const g = prep(cv, 44, 44); drawMap(g, t, i, 0, 0, 44, 44, { th: theme(cv.ownerDocument) }, true); });
  });
  const y = (i) => (src.y ? (typeof src.y[i] === 'number' ? fmtNum(src.y[i]) : src.y[i]) : '');
  if (image) return <div className="nb-items" ref={ref}>{Array.from({ length: count }, (_, i) => <figure key={i}><canvas style={{ width: 44, height: 44 }} /><figcaption title={String(y(i))}>{y(i)}</figcaption></figure>)}</div>;
  return (
    <table className="nb-item-table"><tbody>
      {Array.from({ length: count }, (_, i) => (
        <tr key={i}><td className="mono">{Array.from(src.x.subarray(i * size, i * size + Math.min(size, 4)), (v) => fmtNum(+v.toPrecision(3))).join(', ')}{size > 4 ? ', …' : ''}</td>{src.y && <td>{y(i)}</td>}</tr>
      ))}
    </tbody></table>
  );
};

const LoaderEditor = ({ node, close }) => {
  const ctx = React.useContext(Ctx), C = ctx.C, edit = useRef(null);
  const [code, setCode] = useState(node.cfg.code);
  const codeRef = useRef(code); codeRef.current = code;
  const seen = useRef(node.cfg.code);
  // The node's code changed elsewhere (undo): the editor follows.
  useEffect(() => { if (node.cfg.code !== seen.current) { seen.current = node.cfg.code; setCode(node.cfg.code); } }, [node.cfg.code]);
  useEffect(() => { if (edit.current) edit.current.focus(); }, []);
  const save = () => {
    if (codeRef.current === seen.current) return false;
    seen.current = codeRef.current;
    ctx.commit((g) => { const n = g.nodes.find((x) => x.id === node.id); if (n) n.cfg.code = codeRef.current; });
    return true;
  };
  // Changed code runs because the node changed; the same code runs again.
  const run = () => { const changed = save(); if (!changed || ctx.dataCfgRef.current.problem !== 'code') ctx.runLoader(false); };
  const done = () => { save(); close(); };
  const first = C.loaderNode(ctx.gRef.current), used = first && first.id === node.id && ctx.dataCfgRef.current.problem === 'code';
  const data = ctx.dataRef.current, src = used ? ctx.sourceOf() : null, failed = used && ctx.loaderRun, load = used ? ctx.loading : null;
  const logs = failed ? failed.logs : src ? src.logs : [];
  return (
    <div className="nb-modal" onMouseDown={(e) => { if (e.target === e.currentTarget) done(); else e.stopPropagation(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); done(); } e.stopPropagation(); }}>
      <div className="nb-dialog" role="dialog" aria-modal="true" aria-label="Data loader" data-role="loader-editor">
        <div className="nb-dialog-head">
          <Icon name="data_object" /><b className="nb-title-text">{loaderName(code)}</b>
          <div className="nb-dialog-pick"><Select value="" data-role="loader-example" title="Replace the code with an example" onChange={(v) => { const ex = C.LOADER_EXAMPLES.find((x) => x.id === v); if (ex) edit.current.replaceAll(ex.code); }} options={[{ value: '', label: 'Start from an example…', disabled: true }, ...C.LOADER_EXAMPLES.map((x) => ({ value: x.id, label: x.label }))]} /></div>
          <button className="nb-btn primary" data-action="loader-run" title={`Run (${MOD}↵)`} onClick={run}><Icon name="play_arrow" /> Run</button>
          <button className="nb-icon-btn" data-action="loader-close" title="Close (Esc)" onClick={done}><Icon name="close" /></button>
        </div>
        <div className="nb-dialog-body">
          <CodeEdit value={code} onChange={setCode} onRun={run} handle={edit} badLine={failed && code === node.cfg.code ? failed.line : 0} label="The Dataset class" />
          <div className="nb-dialog-side">
            <Section title="Result">
              {load ? (
                <div className="nb-loading" role="status">
                  <div className="nb-loading-text"><span>{load.label}…</span><span className="mono">{load.total ? `${load.got.toLocaleString()} / ${load.total.toLocaleString()}` : ''}</span></div>
                  <div className="nb-bar"><div style={{ width: load.total ? `${Math.round((load.got / load.total) * 100)}%` : '35%' }} className={load.total ? '' : 'busy'} /></div>
                  <button className="nb-linkish" onClick={ctx.stopLoad}>Stop</button>
                </div>
              ) : failed ? (
                <div className="nb-error flush" role="alert" data-role="loader-error"><Icon name="error" /><span>{failed.error}{failed.line > 0 && <> <button className="nb-linkish" onClick={() => edit.current.goTo(failed.line)}>Show the line</button></>}</span></div>
              ) : src && data.pending && data.note ? <p className="nb-error flush" role="alert" data-role="loader-error"><Icon name="error" /> {data.note}</p>
                : src ? <><p className="nb-muted top" data-role="loader-result">{dataSummary(C, data)}{src.cut > 0 ? ` (the first ${src.n.toLocaleString()} of ${src.cut.toLocaleString()})` : ''} · {src.ms < 1000 ? `${Math.max(1, Math.round(src.ms))} ms` : `${(src.ms / 1000).toFixed(1)} s`}</p><LoaderItems src={src} /></>
                  : <p className="nb-muted top">{first && first.id !== node.id ? 'Another Data loader gives this network its data.' : 'Press Run to make the data.'}</p>}
            </Section>
            {logs.length > 0 && <Section title="Printed"><pre className="nb-logs mono" data-role="loader-logs">{logs.join('\n')}</pre></Section>}
            <Section title="Files"><LoaderFiles node={node} before={save} /></Section>
            <Section title="How it works">
              <ul className="nb-tips">
                <li><b className="mono">init()</b> runs once: read files, prepare, and set <b className="mono">this.length</b>, the number of items.</li>
                <li><b className="mono">index(i)</b> returns item i as <b className="mono">{'{ x, y }'}</b>. x is a number, a list of numbers or an image (rows of pixels). y is a class name or a number; leave it out when there's nothing to predict.</li>
                <li>Files: <b className="mono">this.csv(name)</b>, <b className="mono">json</b>, <b className="mono">text</b>, <b className="mono">bytes</b>; <b className="mono">this.files</b> lists them.</li>
                <li>Random numbers that repeat with the seed: <b className="mono">this.random()</b>, <b className="mono">randn()</b>, <b className="mono">randint(n)</b>.</li>
                <li>The code runs in a sandbox: no network, no access to your files except those listed here, 60 seconds at most.</li>
              </ul>
            </Section>
          </div>
        </div>
      </div>
    </div>
  );
};

const Menu = ({ menu, close, actions }) => {
  const ctx = React.useContext(Ctx), C = ctx.C;
  const style = menu.right ? { right: `calc(100% - ${menu.x}px)`, top: menu.y } : { left: menu.x, top: menu.y };
  const item = (icon, label, fn, extra = {}) => (
    <button className={`nb-menu-item${extra.danger ? ' danger' : ''}`} data-menu={extra.id} onClick={() => { close(); fn(); }} title={extra.hint}>
      <Icon name={icon} /><span>{label}</span>{extra.sub && <small>{extra.sub}</small>}
    </button>
  );
  let body = null;
  if (menu.kind === 'examples') {
    const groups = [...new Set(C.TEMPLATES.map(exampleGroup))];
    body = groups.map((grp) => (
      <React.Fragment key={grp}>
        <div className="nb-menu-head">{grp}</div>
        {C.TEMPLATES.filter((t) => exampleGroup(t) === grp).map((t) => (
          <button key={t.id} className="nb-menu-item tall" data-template={t.id} onClick={() => { close(); actions.loadTemplate(t.id); }}>
            <Icon name={t.id.startsWith('loop') ? 'replay' : { regression: 'show_chart', classify: 'scatter_plot', image: 'image', table: 'table_chart', text: 'text_fields', code: 'data_object' }[t.data.problem]} />
            <span><b>{t.name}</b><small>{t.summary}{C.REMOTE[t.data.dataset] ? ` Downloads ${fmtBytes(remoteSize(C, t.data.dataset))} the first time.` : ''}</small></span>
          </button>
        ))}
      </React.Fragment>
    ));
  } else if (menu.kind === 'add') {
    body = PRESETS.filter((p) => !(ctx.attach && p.type === 'loader') && (!menu.from || !['input', 'loader', 'note'].includes(p.type))).map((p) => item(p.icon, p.label, () => actions.addNode(p.id, menu.at, menu.from), { id: p.id, hint: p.hint }));
  } else if (menu.kind === 'node') {
    const n = ctx.gRef.current.nodes.find((x) => x.id === menu.id);
    if (!n) return null;
    const ids = ctx.selRef.current.includes(menu.id) ? ctx.selRef.current : [menu.id];
    body = (
      <>
        {n.type === 'loader' && item('code', 'Edit the code…', () => ctx.editLoader(n.id))}
        {hasLatent(n, ctx.netRef.current.info.get(n.id)) && item('3d_rotation', 'See it in 3-D (PCA)', () => actions.plotNodes(ids.filter((id) => { const m = ctx.gRef.current.nodes.find((x) => x.id === id); return m && hasLatent(m, ctx.netRef.current.info.get(id)); }), 'pca'))}
        {C.COMPUTE.has(n.type) && item('monitoring', 'Plot in a new graph', () => actions.plotNodes(ids.filter((id) => id.startsWith('n'))))}
        {item('content_copy', 'Duplicate', () => actions.duplicate(ids.filter((id) => id.startsWith('n'))))}
        {item('link_off', 'Disconnect', () => actions.commit((g) => { g.edges = g.edges.filter((e) => !ids.includes(e.from) && !ids.includes(e.to)); }))}
        {item('delete', 'Delete', () => actions.removeIds(ids), { danger: true })}
      </>
    );
  } else if (menu.kind === 'edge') {
    body = item('delete', 'Delete edge', () => actions.removeIds([menu.id]), { danger: true });
  }
  return (
    <div className={`nb-menu kind-${menu.kind}`} style={style} role="menu" onMouseDown={(e) => e.stopPropagation()}>
      {menu.kind === 'add' && <div className="nb-menu-head">{menu.from ? 'Add and connect' : 'Add a node'}</div>}
      {body}
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the --vs-* tokens of Settings, Files and Markdown). The window paints
   the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: ${FONT};
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.68);
  --vs-text-3: rgba(255, 255, 255, 0.45);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.22);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.1);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-dialog-bg: rgba(44, 45, 52, 0.96);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --node-bg: rgba(36, 38, 45, 0.82);
  --node-rim: rgba(255, 255, 255, 0.14);
  --dot: rgba(255, 255, 255, 0.07);
  --danger: #ff6961;
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.58);
  --vs-text-3: rgba(0, 0, 0, 0.4);
  --vs-fill: rgba(255, 255, 255, 0.55);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.9);
  --vs-recessed: rgba(0, 0, 0, 0.055);
  --vs-stroke: rgba(0, 0, 0, 0.08);
  --vs-separator: rgba(0, 0, 0, 0.09);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-dialog-bg: rgba(248, 248, 250, 0.97);
  --accent: #007aff;
  --node-bg: rgba(255, 255, 255, 0.86);
  --node-rim: rgba(0, 0, 0, 0.1);
  --dot: rgba(0, 0, 0, 0.09);
  --danger: #d70015;
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button, input, select, textarea { font-family: inherit; font-size: 12px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.nb-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 12px; color: var(--vs-text); -webkit-font-smoothing: antialiased; user-select: none; }
.nb-spacer { flex: 1; min-width: 4px; }
.nb-muted { color: var(--vs-text-3); font-size: 11px; line-height: 1.45; margin: 6px 0 0; }
.nb-pad { padding: 4px 14px 12px; }
.nb-grow { flex: 1; }

/* Toolbar */
.nb-toolbar { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; overflow: hidden; }
.nb-icon-btn { display: grid; place-items: center; width: 30px; height: 30px; flex-shrink: 0; padding: 0; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; transition: background 0.15s, opacity 0.15s; }
.nb-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.nb-icon-btn:disabled { opacity: 0.32; cursor: default; }
.nb-icon-btn.on { background: var(--vs-fill-3); }
.nb-icon-btn.small { width: 24px; height: 24px; }
.nb-icon-btn.small .ms { font-size: 16px; }
.nb-transport { display: flex; align-items: center; gap: 6px; padding: 2px; }
.nb-play { display: grid; place-items: center; width: 38px; height: 38px; border: 0; border-radius: 999px; background: var(--accent); color: #fff; cursor: pointer; box-shadow: 0 2px 10px rgba(10, 132, 255, 0.35); }
.nb-play .ms { font-size: 24px; font-variation-settings: 'FILL' 1, 'wght' 500; }
.nb-play:hover { filter: brightness(1.08); }
.nb-counter { display: grid; grid-auto-flow: column; grid-template-rows: auto auto; column-gap: 12px; align-items: baseline; padding: 2px 4px; white-space: nowrap; }
.nb-counter .mono { font-size: 14px; font-weight: 550; }
.nb-counter-label { font-size: 10px; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.04em; }
.nb-spark { flex-shrink: 0; }
.nb-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 13px 0 10px; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-weight: 550; cursor: pointer; white-space: nowrap; transition: background 0.15s; }
.nb-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.nb-btn.wide { width: 100%; margin-top: 8px; }
.nb-btn.danger { color: var(--danger); }
.nb-icon-btn:focus-visible, .nb-btn:focus-visible, .nb-play:focus-visible, .nb-pal:focus-visible, .nb-ds:focus-visible, .nb-menu-item:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Layout */
.nb-body { flex: 1; display: flex; min-height: 0; }
.nb-side, .nb-inspector { flex-shrink: 0; overflow-y: auto; overflow-x: hidden; }
.nb-side { width: 244px; border-right: 1px solid var(--vs-separator); }
.nb-inspector { width: 284px; border-left: 1px solid var(--vs-separator); }
.nb-section { padding: 10px 14px 12px; border-bottom: 1px solid var(--vs-separator); }
.nb-section > header { display: flex; align-items: center; justify-content: space-between; font-size: 11px; font-weight: 650; color: var(--vs-text-2); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; }
.nb-row { display: flex; align-items: center; gap: 8px; min-height: 30px; }
.nb-row-label { width: 92px; flex-shrink: 0; color: var(--vs-text-2); }
.nb-row-value { flex: 1; display: flex; align-items: center; gap: 6px; min-width: 0; }
.nb-select, .nb-text, .nb-num, .nb-textarea { height: 26px; min-width: 0; padding: 0 8px; border: 0; border-radius: 7px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); outline: none; }
.nb-select { flex: 1; width: 100%; cursor: pointer; -webkit-appearance: none; appearance: none; padding-right: 22px; background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%); background-position: calc(100% - 12px) 11px, calc(100% - 8px) 11px; background-size: 4px 4px; background-repeat: no-repeat; }
.nb-select option, .nb-select optgroup { background: var(--vs-dialog-bg); color: var(--vs-text); }
.nb-text { width: 100%; }
.nb-text.bad { box-shadow: inset 0 0 0 1px var(--danger); }
.nb-num { width: 78px; text-align: right; font-family: var(--mono); font-size: 11.5px; user-select: text; }
.nb-textarea { width: 100%; height: auto; padding: 8px; resize: vertical; user-select: text; line-height: 1.4; }
.nb-text:focus, .nb-num:focus, .nb-textarea:focus, .nb-select:focus { box-shadow: inset 0 0 0 1px var(--accent), 0 0 0 3px rgba(10, 132, 255, 0.2); }
.nb-range { flex: 1; min-width: 0; accent-color: var(--accent); }
.nb-range-val { width: 36px; text-align: right; color: var(--vs-text-2); font-size: 11px; }
.nb-toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
.nb-toggle input { position: absolute; opacity: 0; width: 0; height: 0; }
.nb-switch { position: relative; width: 32px; height: 19px; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.15s; }
.nb-switch::after { content: ''; position: absolute; left: 2px; top: 2px; width: 15px; height: 15px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.3); transition: transform 0.15s; }
.nb-toggle input:checked + .nb-switch { background: #30d158; }
.nb-toggle input:checked + .nb-switch::after { transform: translateX(13px); }
.nb-toggle input:focus-visible + .nb-switch { box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Sidebar */
.nb-seg { display: flex; gap: 2px; padding: 2px; border-radius: 999px; background: var(--vs-recessed); margin-bottom: 10px; }
.nb-seg button { flex: 1 1 auto; min-width: 0; height: 26px; padding: 0 2px; border: 0; border-radius: 999px; background: transparent; cursor: pointer; font-weight: 550; font-size: 10.5px; color: var(--vs-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nb-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0,0,0,0.15); }
.nb-seg.grid { display: grid; grid-template-columns: repeat(3, 1fr); border-radius: 15px; }
.nb-seg.grid button { font-size: 11px; }
.nb-datasets { display: grid; grid-template-columns: repeat(auto-fill, minmax(58px, 1fr)); gap: 6px; margin-bottom: 8px; }
.nb-ds { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 4px 2px; border: 0; border-radius: 10px; background: transparent; cursor: pointer; color: var(--vs-text-2); font-size: 10px; }
.nb-ds canvas { border-radius: 7px; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.nb-ds:hover { background: var(--vs-fill); }
.nb-ds.on { background: var(--vs-fill-2); color: var(--vs-text); }
.nb-ds.on canvas { box-shadow: 0 0 0 2px var(--accent); }
.nb-sample-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 8px; color: var(--vs-text-2); }
.nb-palette { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.nb-pal { display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px; border: 0; border-radius: 8px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: grab; text-align: left; font-size: 11px; white-space: nowrap; overflow: hidden; }
.nb-pal span:last-child { overflow: hidden; text-overflow: ellipsis; }
.nb-pal .ms { font-size: 16px; color: var(--vs-text-2); }
.nb-pal:hover { background: var(--vs-fill-2); }

/* Canvas */
.nb-viewport { position: relative; flex: 1; min-width: 0; overflow: hidden; cursor: default; background-image: radial-gradient(var(--dot) 1.2px, transparent 1.3px); }
.nb-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.nb-edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.nb-edge-hit { fill: none; stroke: transparent; stroke-width: 12; pointer-events: stroke; cursor: pointer; }
.nb-edge-line { fill: none; stroke: var(--vs-text-3); stroke-width: 1.5; stroke-linecap: round; pointer-events: none; transition: stroke 0.2s; }
.nb-edge.role-probe .nb-edge-line { stroke-dasharray: 5 4; stroke-width: 1.5; }
.nb-edge.sel .nb-edge-line { filter: drop-shadow(0 0 3px var(--accent)); }
.nb-edge:hover .nb-edge-line { filter: drop-shadow(0 0 2px var(--vs-text-2)); }
.nb-edge-label { font-size: 10px; fill: var(--vs-text-2); font-family: var(--mono); }
.nb-edge-temp { fill: none; stroke: var(--accent); stroke-width: 2; stroke-dasharray: 6 4; }
.nb-glyph { position: absolute; border-radius: 6px; box-shadow: 0 0 0 1px var(--node-rim), 0 2px 6px rgba(0,0,0,0.25); cursor: pointer; }
.nb-glyph.sel { box-shadow: 0 0 0 2px var(--accent); }
.nb-node { position: absolute; display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 6px 4px 5px; border-radius: 14px; background: var(--node-bg); box-shadow: inset 0 0 0 1px var(--node-rim), 0 4px 14px rgba(0,0,0,0.22); -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); cursor: grab; }
.nb-node:active { cursor: grabbing; }
.nb-node.sel { box-shadow: 0 0 0 2px var(--accent), 0 6px 20px rgba(0,0,0,0.3); }
.nb-node.err { box-shadow: inset 0 0 0 1.5px var(--danger), 0 4px 14px rgba(0,0,0,0.22); }
.nb-node.sel.err { box-shadow: 0 0 0 2px var(--danger), 0 6px 20px rgba(0,0,0,0.3); }
.nb-node.t-output { background: color-mix(in srgb, var(--node-bg) 80%, var(--accent)); }
.nb-node-title { max-width: 100%; padding: 0 4px; font-size: 11px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nb-node-sub { max-width: 100%; padding: 0 4px; font-size: 10px; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.2; }
.nb-thumb { border-radius: 8px; flex-shrink: 0; }
.nb-kstrip { flex-shrink: 0; }
.nb-badge { position: absolute; top: -6px; right: -6px; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: var(--danger); color: #fff; font-weight: 700; font-size: 11px; box-shadow: 0 1px 4px rgba(0,0,0,0.3); }
.nb-port { position: absolute; top: 50%; width: 14px; height: 14px; margin-top: -7px; border-radius: 50%; background: var(--node-bg); box-shadow: inset 0 0 0 2px var(--vs-text-3); }
.nb-port.in { left: -7px; pointer-events: none; }
.nb-port.out { right: -7px; cursor: crosshair; }
.nb-port.out:hover { box-shadow: inset 0 0 0 2px var(--accent), 0 0 0 4px rgba(10,132,255,0.25); background: var(--accent); }
.nb-node.t-plot .nb-port { top: 15px; }
.nb-node.t-plot, .nb-node.t-note { align-items: stretch; padding: 0; gap: 0; }
.nb-plot-head { display: flex; align-items: center; gap: 8px; height: ${PLOT_HEAD}px; padding: 0 8px 0 12px; flex-shrink: 0; min-width: 0; }
.nb-plot-title { font-weight: 600; font-size: 11px; flex-shrink: 0; }
.nb-legend { display: flex; gap: 8px; min-width: 0; overflow: hidden; flex: 1; }
.nb-legend-item { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: var(--vs-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 110px; }
.nb-sample { display: flex; gap: 2px; }
.nb-plot-canvas { display: block; margin: 0 1px; border-radius: 0 0 13px 13px; }
.nb-chip { display: inline-block; width: 8px; height: 8px; border-radius: 2px; flex-shrink: 0; }
.nb-resize { position: absolute; right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize; background: linear-gradient(135deg, transparent 55%, var(--vs-text-3) 55%, var(--vs-text-3) 62%, transparent 62%, transparent 72%, var(--vs-text-3) 72%, var(--vs-text-3) 79%, transparent 79%); border-bottom-right-radius: 13px; }
.nb-note-text { padding: 10px 12px; font-size: 11.5px; line-height: 1.45; color: var(--vs-text-2); white-space: pre-wrap; overflow: hidden; }
.nb-node.t-note { background: color-mix(in srgb, var(--node-bg) 85%, #ffd60a); }
.nb-box { position: absolute; border: 1px solid var(--accent); background: rgba(10, 132, 255, 0.1); pointer-events: none; }
.nb-empty { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 6px; color: var(--vs-text-3); pointer-events: none; }
.nb-empty .ms { font-size: 40px; }
.nb-zoom { position: absolute; right: 12px; bottom: 12px; display: flex; align-items: center; gap: 4px; padding: 3px; border-radius: 999px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 4px 14px rgba(0,0,0,0.25); }
.nb-zoom-val { min-width: 44px; height: 24px; border: 0; background: transparent; cursor: pointer; font-size: 11px; color: var(--vs-text-2); }

/* Inspector */
.nb-insp-head { display: flex; align-items: center; gap: 8px; padding: 12px 14px 10px; border-bottom: 1px solid var(--vs-separator); }
.nb-insp-head .ms { color: var(--vs-text-2); }
.nb-title-input { flex: 1; min-width: 0; height: 26px; padding: 0 6px; margin-left: -6px; border: 0; border-radius: 6px; background: transparent; font-size: 14px; font-weight: 650; outline: none; user-select: text; }
.nb-title-input:hover, .nb-title-input:focus { background: var(--vs-recessed); }
.nb-title-text { flex: 1; min-width: 0; font-size: 13px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-id { font-family: var(--mono); font-size: 10px; color: var(--vs-text-3); }
.nb-error { display: flex; gap: 6px; align-items: flex-start; margin: 10px 14px 0; padding: 8px 10px; border-radius: 9px; background: color-mix(in srgb, var(--danger) 16%, transparent); color: var(--vs-text); font-size: 11.5px; line-height: 1.4; }
.nb-error .ms { color: var(--danger); font-size: 16px; }
.nb-curve { display: block; margin-top: 8px; border-radius: 10px; }
.nb-params { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; }
.nb-param { display: flex; align-items: center; gap: 6px; margin-top: 4px; }
.nb-param-name { flex: 1; min-width: 0; color: var(--vs-text-2); font-family: var(--mono); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-lock { display: grid; place-items: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 7px; background: transparent; cursor: pointer; color: var(--vs-text-3); }
.nb-lock:hover { background: var(--vs-fill); color: var(--vs-text); }
.nb-lock.on { color: #ff9f0a; }
.nb-lock .ms { font-size: 16px; }
.nb-live { margin: 0 0 8px; padding: 8px 10px; border-radius: 9px; background: var(--vs-recessed); font-size: 11.5px; line-height: 1.4; word-break: break-word; user-select: text; }
.nb-formula { margin-top: 8px; }
.nb-edge-list { display: flex; flex-direction: column; gap: 4px; }
.nb-edge-item { display: grid; grid-template-columns: 1fr 104px 52px; gap: 6px; align-items: center; }
.nb-edge-val { font-size: 11px; color: var(--vs-text-2); text-align: right; }
.nb-linkish { padding: 0; border: 0; background: none; color: var(--accent); cursor: pointer; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.nb-linkish:hover { text-decoration: underline; }
.nb-kernels { display: flex; flex-direction: column; gap: 6px; }
.nb-kernel-grid { display: flex; flex-wrap: wrap; gap: 10px; }
.nb-kernel-slice { margin: 0; display: flex; flex-direction: column; gap: 4px; }
.nb-kernel-slice figcaption { font-size: 10px; color: var(--vs-text-3); max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-kernel { display: block; border-radius: 4px; cursor: pointer; image-rendering: pixelated; }
.nb-kernel-tools { display: flex; gap: 4px; align-items: center; }
.nb-kernel-tools .nb-select { height: 24px; font-size: 11px; max-width: 86px; }
.nb-layer { display: flex; align-items: center; gap: 6px; }
.nb-layer .nb-num { width: 42px; text-align: center; }
.nb-layer .nb-select { flex: 1; }
.nb-layer .nb-btn { height: 26px; padding: 0 10px; }
.nb-statgrid { display: grid; grid-template-columns: 1fr auto; gap: 4px 10px; margin-top: 8px; font-size: 12px; color: var(--vs-text-2); }
.nb-statgrid b { color: var(--vs-text); font-weight: 600; text-align: right; }
.nb-classes, .nb-series, .nb-problems, .nb-tips { margin: 8px 0 0; padding-left: 0; list-style: none; display: flex; flex-direction: column; gap: 5px; font-size: 11.5px; color: var(--vs-text-2); }
.nb-classes li, .nb-series li { display: flex; align-items: center; gap: 7px; }
.nb-series li .nb-icon-btn { margin-left: auto; }
.nb-tips li { padding-left: 12px; position: relative; line-height: 1.4; }
.nb-tips li::before { content: '•'; position: absolute; left: 0; color: var(--vs-text-3); }
.nb-problems li { line-height: 1.4; color: var(--danger); }

/* Menus and toasts */
.nb-menu { position: absolute; z-index: 50; min-width: 200px; max-width: 340px; max-height: calc(100% - 70px); overflow-y: auto; padding: 5px; border-radius: 12px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 12px 36px rgba(0,0,0,0.35); -webkit-backdrop-filter: blur(30px); backdrop-filter: blur(30px); animation: nb-pop 0.12s var(--vs-ease, ease-out); }
@keyframes nb-pop { from { opacity: 0; transform: translateY(-4px); } }
.nb-menu.kind-examples { width: 340px; }
.nb-menu-head { padding: 6px 10px 4px; font-size: 10.5px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.05em; }
.nb-menu-item { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 30px; padding: 4px 10px; border: 0; border-radius: 7px; background: transparent; text-align: left; cursor: pointer; }
.nb-menu-item:hover { background: var(--accent); color: #fff; }
.nb-menu-item:hover small, .nb-menu-item:hover .ms { color: rgba(255,255,255,0.85); }
.nb-menu-item .ms { color: var(--vs-text-2); font-size: 17px; }
.nb-menu-item.tall { align-items: flex-start; padding: 8px 10px; }
.nb-menu-item.tall .ms { margin-top: 1px; }
.nb-menu-item span { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.nb-menu-item b { font-weight: 600; font-size: 12.5px; }
.nb-menu-item small { color: var(--vs-text-3); font-size: 11px; line-height: 1.35; }
.nb-menu-item.danger { color: var(--danger); }
.nb-menu-item.danger:hover { background: var(--danger); color: #fff; }
.nb-toast { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 60; max-width: min(520px, calc(100% - 280px)); padding: 9px 16px; border-radius: 18px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 8px 26px rgba(0,0,0,0.3); font-size: 12px; text-align: center; animation: nb-pop 0.15s ease-out; }
.nb-toast.error { box-shadow: 0 0 0 1px var(--danger), 0 8px 26px rgba(0,0,0,0.3); }
@media (max-width: 980px) { .nb-spark, .nb-counter[data-status="step"] { display: none; } }
.nb-muted.top { margin: 0 0 6px; }
/* Palette groups */
.nb-pal-group + .nb-pal-group { margin-top: 8px; }
.nb-pal-head { margin: 0 2px 4px; font-size: 10px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.05em; }
/* Gate ports, loop edges */
.nb-port.cond { box-shadow: inset 0 0 0 2px #d9b52c; }
.nb-port-label { position: absolute; left: 9px; margin-top: -6px; font-size: 8.5px; line-height: 12px; color: var(--vs-text-3); pointer-events: none; }
.nb-node.t-gate .nb-node-title { padding-left: 18px; }
.nb-edge.role-target .nb-edge-line { stroke-dasharray: 2 3; }
.nb-node.follows { outline: 1.5px dashed var(--vs-text-3); outline-offset: -1px; }
.nb-edge.loop .nb-edge-line { stroke-dasharray: 6 4; }
.nb-edge.role-cond .nb-edge-line { stroke-dasharray: 2 3; }
.nb-loop-badge { position: absolute; transform: translate(-50%, -50%); height: 20px; padding: 0 7px; border: 0; border-radius: 999px; background: var(--node-bg); box-shadow: 0 0 0 1px var(--node-rim), 0 2px 6px rgba(0,0,0,0.25); color: var(--vs-text); font: 600 10.5px var(--mono); white-space: nowrap; cursor: pointer; }
.nb-loop-badge.idle { color: var(--vs-text-3); }
.nb-loop-badge.sel { box-shadow: 0 0 0 2px var(--accent); }
/* Data sidebar */
.nb-loading { margin: 0 0 8px; }
.nb-loading-text { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--vs-text-2); margin-bottom: 5px; }
.nb-bar { height: 5px; border-radius: 999px; background: var(--vs-recessed); overflow: hidden; }
.nb-bar > div { height: 100%; border-radius: 999px; background: var(--accent); transition: width 0.2s; }
.nb-bar > div.busy { animation: nb-busy 1.1s ease-in-out infinite alternate; }
@keyframes nb-busy { from { transform: translateX(-60%); } to { transform: translateX(220%); } }
.nb-error.flush { margin: 0 0 8px; }
.nb-file-row { display: flex; align-items: center; gap: 6px; min-height: 30px; padding: 0 4px 0 8px; margin-bottom: 6px; border-radius: 9px; background: var(--vs-recessed); }
.nb-file-row > .ms { font-size: 16px; color: var(--vs-text-2); }
.nb-file-row > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-data-line { margin: 0 0 8px; }
.nb-seg.small { margin: 0; flex: 1; }
.nb-ds-icon { display: grid; place-items: center; align-content: center; gap: 1px; width: 48px; height: 48px; border-radius: 7px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.nb-ds-icon .ms { font-size: 20px; color: var(--vs-text-2); }
.nb-ds-icon small { font-size: 9px; color: var(--vs-text-3); }
.nb-ds.on .nb-ds-icon { box-shadow: 0 0 0 2px var(--accent); }
.nb-sample-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Generate */
.nb-gen { display: flex; flex-direction: column; gap: 4px; }
.nb-gen-out { margin: 8px 0 0; padding: 8px 10px; border-radius: 9px; background: var(--vs-recessed); font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow-y: auto; user-select: text; }
.nb-gen-prompt { color: var(--vs-text-3); }
/* Attention */
.nb-attn { margin-top: 4px; }
/* An app's model */
.nb-live { display: inline-flex; align-items: center; gap: 6px; height: 24px; min-width: 0; max-width: 220px; padding: 0 10px; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 11.5px; font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 1; }
.nb-live-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: #30d158; box-shadow: 0 0 0 3px rgba(48,209,88,0.22); animation: nb-live 1.6s ease-in-out infinite; }
.nb-live.off .nb-live-dot { background: var(--vs-text-3); box-shadow: none; animation: none; }
@keyframes nb-live { 50% { box-shadow: 0 0 0 5px rgba(48,209,88,0.06); } }
@media (prefers-reduced-motion: reduce) { .nb-live-dot { animation: none; } }
.nb-app-source { display: flex; align-items: flex-start; gap: 6px; margin: 0 0 4px; font-size: 12px; line-height: 1.4; color: var(--vs-text-2); }
.nb-app-source > .ms { font-size: 16px; color: var(--accent); }
.nb-app-source b { color: var(--vs-text); font-weight: 600; }
.nb-app-label { margin: 10px 0 5px; font-size: 10px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.05em; }
.nb-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.nb-tag { max-width: 100%; padding: 2px 8px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-tag.more { color: var(--vs-text-3); }
.nb-appdata .nb-statgrid { margin-top: 10px; }
.nb-plot-canvas.spin { cursor: grab; }
.nb-plot-canvas.spin:active { cursor: grabbing; }
.nb-btn.wide.flat { margin-top: 0; }
.nb-btn.primary { background: var(--accent); box-shadow: none; color: #fff; }
.nb-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
/* Try it */
.nb-try-fields { max-height: 252px; overflow-y: auto; margin: 0 -4px 8px; padding: 0 4px; }
.nb-try .nb-text.mono { font-size: 11.5px; text-align: right; user-select: text; }
.nb-try .nb-row-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-try-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.nb-try-row.top { margin: 0 0 6px; }
.nb-try-row .nb-muted { margin: 0; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-try-pic { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.nb-try-pic > div { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.nb-try-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-predict { padding: 8px 10px; border-radius: 9px; background: var(--vs-recessed); }
.nb-predict span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-probs { display: flex; flex-direction: column; gap: 5px; padding: 8px 10px; border-radius: 9px; background: var(--vs-recessed); font-size: 11.5px; color: var(--vs-text-2); }
.nb-prob { display: grid; grid-template-columns: 74px 1fr 34px; gap: 8px; align-items: center; }
.nb-prob.best { color: var(--vs-text); font-weight: 600; }
.nb-prob-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-prob > .mono { text-align: right; font-size: 11px; }
.nb-prob-bar { height: 6px; border-radius: 3px; background: var(--vs-fill-2); overflow: hidden; }
.nb-prob-bar > div { height: 100%; border-radius: 3px; }
/* The Data loader's code */
.nb-loader { margin-bottom: 8px; }
.nb-modal { position: absolute; inset: 0; z-index: 55; display: grid; place-items: center; padding: 20px; background: rgba(0, 0, 0, 0.32); animation: nb-fade 0.12s ease-out; }
@keyframes nb-fade { from { opacity: 0; } }
.nb-dialog { display: flex; flex-direction: column; width: min(1000px, 100%); height: min(640px, 100%); min-width: 0; min-height: 0; border-radius: 16px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0,0,0,0.45); overflow: hidden; }
.nb-dialog-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 10px 14px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; }
.nb-dialog-head > .ms { color: var(--vs-text-2); }
.nb-dialog-pick { width: 190px; }
.nb-dialog-body { flex: 1; min-height: 0; display: flex; }
.nb-dialog-side { width: 300px; flex-shrink: 0; overflow-y: auto; border-left: 1px solid var(--vs-separator); }
.nb-dialog-side .nb-section:last-child { border-bottom: 0; }
.nb-edit { --hl-k: #ff7ab2; --hl-s: #ff8170; --hl-n: #d9c97c; --hl-c: #7f8c98; --hl-f: #78c2b3; flex: 1; min-width: 0; min-height: 0; display: flex; overflow: hidden; font: 12px/18px var(--mono); background: var(--vs-recessed); }
:root[data-appearance="light"] .nb-edit { --hl-k: #ad3da4; --hl-s: #d12f1b; --hl-n: #272ad8; --hl-c: #707f8c; --hl-f: #23575c; }
.nb-edit-gutter { flex: none; min-width: 3.2em; padding: 10px 0.9em 10px 0.6em; overflow: hidden; text-align: right; color: var(--vs-text-3); user-select: none; font-variant-numeric: tabular-nums; }
.nb-edit-gutter .bad { color: var(--danger); font-weight: 700; }
.nb-edit-code { position: relative; flex: 1; min-width: 0; overflow: hidden; }
.nb-edit-hl, .nb-edit-ta { margin: 0; padding: 10px 12px 30px; border: 0; font: inherit; letter-spacing: normal; tab-size: 2; white-space: pre; }
.nb-edit-hl { position: absolute; top: 0; left: 0; min-width: 100%; pointer-events: none; color: var(--vs-text); }
.nb-edit-ta { position: absolute; inset: 0; width: 100%; height: 100%; resize: none; overflow: auto; outline: none; background: transparent; color: transparent; caret-color: var(--vs-text); -webkit-text-fill-color: transparent; user-select: text; }
.nb-edit-ta::selection { background: rgba(10, 132, 255, 0.32); }
.hl-k { color: var(--hl-k); } .hl-s { color: var(--hl-s); } .hl-n { color: var(--hl-n); } .hl-c { color: var(--hl-c); } .hl-f { color: var(--hl-f); }
.nb-logs { margin: 0; padding: 8px 10px; max-height: 160px; overflow: auto; border-radius: 9px; background: var(--vs-recessed); font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; user-select: text; }
.nb-items { display: grid; grid-template-columns: repeat(auto-fill, minmax(44px, 1fr)); gap: 6px; }
.nb-items figure { margin: 0; display: grid; justify-items: center; gap: 2px; min-width: 0; }
.nb-items canvas { border-radius: 5px; }
.nb-items figcaption { max-width: 100%; font-size: 9.5px; color: var(--vs-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-item-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.nb-item-table td { padding: 3px 0; border-top: 1px solid var(--vs-separator); color: var(--vs-text-2); }
.nb-item-table td:last-child:not(:first-child) { text-align: right; color: var(--vs-text); padding-left: 8px; }
.nb-dialog-side .nb-error > span { min-width: 0; word-break: break-word; }
.nb-tips b.mono { font-weight: 600; font-size: 11px; color: var(--vs-text); }
@media (max-width: 720px) { .nb-dialog-body { flex-direction: column; } .nb-dialog-side { width: auto; height: 45%; border-left: 0; border-top: 1px solid var(--vs-separator); } }
`;

// ── Window ───────────────────────────────────────────────────────────────────────────────────
// Each open window: { save, pid, model (the id of an app's model it shows, or ''), attached }.
const liveWindows = new Set();

// args: a .nn.json path, or nn-model:<id> for a model of the interface for other apps (its
// show(); one window per model).
const run = (body, props, filepath) => {
  if (!body) {
    platform.host.openWindow('ui.nn-builder', ...(typeof filepath === 'string' ? [filepath] : []));
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.('Neural Network Builder');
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

  let initialPath = typeof filepath === 'string' && filepath.startsWith('/') ? norm(filepath) : '';
  let attach = null, owned = false, origin = '', note = '';
  if (typeof filepath === 'string' && filepath.startsWith('nn-model:')) {
    try { attach = nnApi().get(filepath.slice('nn-model:'.length)); } catch (e) { console.error('nn-builder: the interface for apps failed to load', e); }
    if (!attach) note = "That network isn't open any more: the app that made it has closed it.";
  } else if (initialPath) {
    let j = null;
    try { j = readJson(initialPath); } catch (_) { /* App reports it */ }
    if (isAppModel(j)) {
      try {
        attach = nnApi().load('Neural Network Builder', j);
        owned = true;
        origin = typeof j.model.app === 'string' ? j.model.app.trim().slice(0, 60) : '';
      } catch (e) { note = `Couldn't open ${baseName(initialPath)}: ${errMsg(e)}`; initialPath = ''; }
    }
  }

  let handle = null;
  const register = (h) => {
    handle = { ...h, pid: props.pid, model: attach && !owned ? attach.id : '', attached: () => !!(win.frameElement && win.frameElement.isConnected) };
    liveWindows.add(handle);
    return () => liveWindows.delete(handle);
  };
  const root = createRoot(container);
  root.render(<App props={props} win={win} initialPath={initialPath} register={register} attach={attach} owned={owned} origin={origin} note={note} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1280, vw - 16), height = Math.min(800, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    try { handle && handle.save(); } catch (_) { /* best effort */ }
    setTimeout(() => { root.unmount(); if (owned && attach) attach.dispose(); }, 0);
  });
};

// show() on a model that a window already shows brings that window to the front.
const reuseWindow = (target) => {
  if (typeof target !== 'string' || !target.startsWith('nn-model:')) return undefined;
  const id = target.slice('nn-model:'.length);
  for (const w of [...liveWindows]) {
    if (!w.attached()) { liveWindows.delete(w); continue; }
    if (w.model === id) return w.pid;
  }
  return undefined;
};

platform.host.registerCommand('ui.nn-builder', run, {
  callable: true,
  icon: 'device_hub',
  title: 'Neural Network Builder',
  description: 'Build neural networks neuron by neuron on a canvas and watch them learn.',
  category: 'AI',
  reuseWindow,
});

// The interface for other apps: platform.host.callCommand('nn.api', { app: 'Your App' }).
// No title or icon: it isn't something to launch (documentation/api/nn.md).
platform.host.registerCommand('nn.api', (opts) => nnApi().forApp(opts !== null && typeof opts === 'object' ? opts.app : opts), {
  callable: false,
  description: 'Neural networks for other apps: create, train and use them, tables and agents (documentation/api/nn.md).',
});
