// Tries other shapes of the JEPA example (encoder, view, spread term) and prints, for each, the probe's
// test accuracy with the JEPA loss on and with an encoder that stays random. One worker per run.
//   node testing/scripts/sweep-nn-jepa.mjs '<json list of setups>' [steps] [seeds]
// A setup's dataset can be a downloaded one ({"dataset":"fashion","n":6000}): its files are kept in
// testing/.cache/nn-datasets. k conv maps (0: none), pool 'gpool' | 'pool' (2×2), mid and d dense layers;
// "only":"jepa" skips the random encoder, "supervised":true trains the encoder on labels.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { loadCore, loadRemoteSource } from './lib/nn-builder-remote.mjs';
const file = fileURLToPath(import.meta.url), root = path.resolve(path.dirname(file), '../..'), CACHE = path.join(root, 'testing/.cache/nn-datasets');

const BASE = { k: 6, d: 4, h: 8, act: 'tanh', conv: 'relu', pool: 'gpool', ema: 0.99, lr: 0.01, n: 1000, batch: 32, norm: true, spread: 0, noise: 0.1, target: 'image', dataset: 'digits', context: 'masked' };

async function work({ s, seed, weight, steps }) {
  const C = loadCore(), nodes = [], edges = [];
  const node = (type, cfg = {}) => { const id = `n${nodes.length + 1}`; nodes.push({ id, type, x: 0, y: 0, cfg: C.defaultCfg(type, cfg), params: {} }); return id; };
  const edge = (from, to, cfg = {}) => { edges.push({ id: `e${edges.length + 1}`, from, to, fn: 'linear', cfg, params: {} }); };
  const dense = (a, b) => b.forEach((t) => a.forEach((f) => edge(f, t)));
  const N = (n, f) => Array.from({ length: n }, (_, j) => f(j));
  const encoder = (input, twin) => {
    if (s.supervised) twin = null; // the probe's labels train the target encoder: the ceiling (read the "random" column)
    const own = [];
    const mk = (type, cfg) => { const id = node(type, twin ? { ...cfg, follow: twin[own.length], ema: s.ema } : cfg); own.push(id); return id; };
    let xs;
    if (s.k) {
      const cs = N(s.k, () => mk('conv', { act: s.conv, k: s.kernel || 3 }));
      cs.forEach((c) => edge(input, c));
      xs = cs;
      if (s.pool === 'pool') xs = cs.map((c) => { const g = node('pool', { mode: 'max' }); edge(c, g); return g; });
      if (s.pool === 'gpool') xs = cs.map((c) => { const g = node('gpool', { mode: 'max' }); edge(c, g); return g; });
    } else xs = [input];
    if (s.mid) { const m = N(s.mid, () => mk('neuron', { act: 'tanh' })); dense(xs, m); xs = m; }
    if (s.d) { const e = N(s.d, () => mk('neuron', { act: s.act })); dense(xs, e); xs = e; }
    return { own, out: xs };
  };
  const ctx = encoder(node('input', { feature: s.context }));
  const tgt = encoder(node('input', { feature: s.target }), ctx.own);
  const where = node('input', { feature: 'hidden' });
  const hid = N(s.h, () => node('neuron', { act: 'tanh' }));
  dense([...ctx.out, where], hid);
  const pred = tgt.out.map(() => node('neuron', { act: 'linear' }));
  dense(hid, pred);
  const loss = node('latent', { weight, norm: s.norm, spread: s.spread });
  pred.forEach((p) => edge(p, loss)); tgt.out.forEach((t) => edge(t, loss, { port: 'if' }));
  const o = node('output');
  const data = C.makeData({ problem: 'image', dataset: s.dataset, noise: s.noise, trainPct: 70, seed: 7, n: s.n, size: 'half' }, C.REMOTE[s.dataset] ? await loadRemoteSource(C, s.dataset, CACHE) : null);
  const probe = N(data.classes, () => node('neuron', { act: 'linear' }));
  // The probe reads the target encoder.
  dense(tgt.out, probe); dense(probe, [o]);
  const net = C.compile({ nodes, edges }, data, C.rngFrom(seed));
  const errs = [...net.info].filter(([, v]) => v.error);
  if (errs.length) throw new Error(errs.map(([k, v]) => `${k}: ${v.error}`).join('; '));
  const tr = new C.Trainer(seed), train = { ...C.DEFAULT_TRAIN, optimizer: 'adam', lr: s.lr, batch: s.batch };
  const t0 = performance.now();
  for (let i = 0; i < steps; i++) tr.step(net, data, train);
  const ms = (performance.now() - t0) / steps, p = C.measure(net, C.batchOf(data, data.test));
  // The same embedding read by a probe trained on its own until it settles: what the encoder knows,
  // whatever the example's own probe has got round to.
  const embed = (idx) => { const outs = net.run(C.batchOf(data, idx), {}).outs; return tgt.out.map((id) => outs.get(id).data); };
  const frozen = settledProbe(embed(data.train.slice(0, 2500)), [...data.train.slice(0, 2500)].map((i) => data.labels[i]), embed(data.test), [...data.test].map((i) => data.labels[i]), data.classes);
  return { acc: p.acc, latent: p.latent, ms, frozen };
}

// Softmax regression on standardized features, full-batch Adam; → test accuracy.
function settledProbe(X, y, Xt, yt, K, steps = 400) {
  const D = X.length, n = y.length, W = new Float64Array(K * (D + 1)), m = new Float64Array(W.length), v = new Float64Array(W.length);
  X.forEach((col, d) => { const mu = col.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(col.reduce((a, b) => a + (b - mu) ** 2, 0) / n) || 1; X[d] = col.map((x) => (x - mu) / sd); Xt[d] = Xt[d].map((x) => (x - mu) / sd); });
  const z = new Float64Array(K), score = (A, i) => { for (let k = 0; k < K; k++) { let t = W[k * (D + 1) + D]; for (let d = 0; d < D; d++) t += W[k * (D + 1) + d] * A[d][i]; z[k] = t; } };
  for (let s = 1; s <= steps; s++) {
    const g = new Float64Array(W.length);
    for (let i = 0; i < n; i++) {
      score(X, i);
      const top = Math.max(...z); let sum = 0;
      for (let k = 0; k < K; k++) sum += (z[k] = Math.exp(z[k] - top));
      for (let k = 0; k < K; k++) { const e = (z[k] / sum - (y[i] === k ? 1 : 0)) / n; for (let d = 0; d < D; d++) g[k * (D + 1) + d] += e * X[d][i]; g[k * (D + 1) + D] += e; }
    }
    for (let j = 0; j < W.length; j++) { m[j] = 0.9 * m[j] + 0.1 * g[j]; v[j] = 0.999 * v[j] + 0.001 * g[j] * g[j]; W[j] -= 0.1 * (m[j] / (1 - 0.9 ** s)) / (Math.sqrt(v[j] / (1 - 0.999 ** s)) + 1e-8); }
  }
  let ok = 0;
  for (let i = 0; i < yt.length; i++) { score(Xt, i); let b = 0; for (let k = 1; k < K; k++) if (z[k] > z[b]) b = k; if (b === yt[i]) ok++; }
  return ok / yt.length;
}

if (!isMainThread) parentPort.postMessage(await work(workerData));
else {
  const list = JSON.parse(process.argv[2] || '[{}]'), steps = Number(process.argv[3]) || 2000, seeds = Number(process.argv[4]) || 4;
  const jobs = [], C = loadCore();
  for (const id of new Set(list.map((o) => o.dataset))) if (C.REMOTE[id]) await loadRemoteSource(C, id, CACHE);
  list.forEach((o, i) => { for (const weight of o.only === 'jepa' ? [1] : [1, 0]) for (let seed = 1; seed <= seeds; seed++) jobs.push({ i, weight, seed, s: { ...BASE, ...o }, steps }); });
  const out = list.map(() => ({ 0: [], 1: [], l: [], f: { 0: [], 1: [] }, ms: 0 }));
  const next = async () => {
    for (let j; (j = jobs.shift());) {
      const r = await new Promise((ok) => { const w = new Worker(file, { workerData: j }); w.once('message', ok); w.once('error', (e) => ok({ acc: NaN, latent: NaN, err: e.message })); });
      if (r.err) console.error(r.err);
      out[j.i][j.weight].push(r.acc); out[j.i].f[j.weight].push(r.frozen); out[j.i].ms = Math.max(out[j.i].ms, r.ms || 0); if (j.weight) out[j.i].l.push(r.latent);
    }
  };
  await Promise.all(Array.from({ length: 7 }, next));
  const m = (a) => (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(1), all = (a) => a.map((v) => Math.round(v * 100)).sort((x, y) => x - y).join(' ');
  out.forEach((r, i) => console.log(`${JSON.stringify(list[i])}\n   JEPA ${m(r[1])} [${all(r[1])}]   random ${m(r[0])} [${all(r[0])}]   latent ${(r.l.reduce((x, y) => x + y, 0) / r.l.length).toFixed(4)}   ${r.ms.toFixed(1)} ms/step\n   settled probe: JEPA ${m(r.f[1])} [${all(r.f[1])}]   random ${m(r.f[0])} [${all(r.f[0])}]`));
}
