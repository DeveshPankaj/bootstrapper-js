// Times one training step of neuron-by-neuron MLPs in Neural Network Builder's engine, for sizes
// an app or a game agent might ask for. Usage: node testing/scripts/perf/bench-nn-mlp.mjs
import fs from 'node:fs';
const src = fs.readFileSync('docs/public/mount/opt/apps/nn-builder/core.js', 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', src)(mod, mod.exports);
const C = mod.exports;

function table(nIn, nClasses, rows = 2000) {
  const cols = [];
  for (let j = 0; j < nIn; j++) cols.push({ name: `x${j}`, values: Array.from({ length: rows }, () => String(Math.random() * 2 - 1)) });
  cols.push({ name: 'y', values: Array.from({ length: rows }, (_, i) => `c${i % nClasses}`) });
  return C.makeData({ problem: 'table', dataset: 'file', trainPct: 80 }, { name: 't', columns: cols, target: 'y' });
}
for (const [nIn, hidden, k, batch] of [[5, [16], 3, 32], [11, [24], 3, 32], [7, [16, 16], 3, 32], [5, [24, 24], 3, 32], [8, [32, 32], 4, 64]]) {
  const data = table(nIn, k);
  const b = C.builder ? null : null;
  // Build an MLP graph by hand with the same helpers examples use.
  const nodes = [], edges = [];
  let id = 0;
  const node = (type, cfg) => { const n = { id: `n${++id}`, type, x: 0, y: 0, cfg: C.defaultCfg(type, cfg || {}), params: {} }; nodes.push(n); return n.id; };
  const edge = (from, to) => edges.push({ id: `e${edges.length + 1}`, from, to, fn: 'linear', cfg: {}, params: {} });
  let layer = data.features.slice(0, nIn).map((f) => node('input', { feature: f }));
  for (const h of hidden) { const next = Array.from({ length: h }, () => node('neuron', { act: 'relu' })); for (const a of layer) for (const c of next) edge(a, c); layer = next; }
  const outs = Array.from({ length: k }, () => node('neuron', { act: 'linear' }));
  for (const a of layer) for (const c of outs) edge(a, c);
  const o = node('output');
  for (const c of outs) edge(c, o);
  const net = C.compile({ nodes, edges }, data, C.rngFrom(1));
  const errs = [...net.info].filter(([, v]) => v.error);
  if (errs.length) { console.log('errors', errs.slice(0, 3)); continue; }
  const tr = new C.Trainer(1), cfg = { ...C.DEFAULT_TRAIN, batch, lr: 0.01 };
  for (let i = 0; i < 30; i++) tr.step(net, data, cfg);
  const t0 = performance.now(), n = 300;
  for (let i = 0; i < n; i++) tr.step(net, data, cfg);
  const ms = (performance.now() - t0) / n;
  const f0 = performance.now();
  const one = C.vizBatch(data, 1);
  for (let i = 0; i < 300; i++) net.run(C.makeBatch ? one : one, {});
  console.log(`${nIn} → ${hidden.join('×')} → ${k}  (${edges.length} edges, batch ${batch}): ${ms.toFixed(2)} ms/step, forward of 1 row ${((performance.now() - f0) / 300).toFixed(3)} ms`);
}
