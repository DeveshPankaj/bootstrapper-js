// Trains one of Neural Network Builder's JEPA examples as it ships and compares its probe with the same probe on
// an encoder that stays random (the JEPA loss's weight set to 0). The difference is what the encoder
// learned without labels. sweep-nn-jepa.mjs tries other shapes.
//   node testing/scripts/debug-nn-jepa.mjs [jepa|jepa-fashion] [steps] [seeds] [dataset]
// dataset: another one for the same network, such as mnist for jepa-fashion. Downloads are kept in
// testing/.cache/nn-datasets.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { loadCore, loadRemoteSource } from './lib/nn-builder-remote.mjs';
const file = fileURLToPath(import.meta.url), CACHE = path.resolve(path.dirname(file), '../.cache/nn-datasets');

async function work({ id, dataset, seed, weight, steps }) {
  const C = loadCore(), t = C.buildTemplate(id);
  if (dataset) t.data.dataset = dataset;
  t.graph.nodes.find((n) => n.type === 'latent').cfg.weight = weight;
  const source = C.REMOTE[t.data.dataset] ? await loadRemoteSource(C, t.data.dataset, CACHE) : null;
  const data = C.makeData({ trainPct: 70, seed, ...t.data }, source), net = C.compile(t.graph, data, C.rngFrom(seed)), tr = new C.Trainer(seed);
  const errs = [...net.info].filter(([, v]) => v.error);
  if (errs.length) throw new Error(errs.map(([k, v]) => `${k}: ${v.error}`).join('; '));
  const at = [], t0 = performance.now();
  for (let s = 1; s <= steps; s++) { tr.step(net, data, t.train); if (s % Math.ceil(steps / 5) === 0) at.push(C.measure(net, C.batchOf(data, data.test)).acc); }
  return { at, ms: (performance.now() - t0) / steps };
}

if (!isMainThread) parentPort.postMessage(await work(workerData));
else {
  const [id = 'jepa', st, se, dataset] = process.argv.slice(2), steps = Number(st) || 1500, seeds = Number(se) || 8, C = loadCore(), jobs = [], out = { 1: [], 0: [] };
  for (const weight of [1, 0]) for (let seed = 1; seed <= seeds; seed++) jobs.push({ id, dataset, seed, weight, steps });
  const ds = dataset || C.TEMPLATES.find((t) => t.id === id).data.dataset;
  if (C.REMOTE[ds]) await loadRemoteSource(C, ds, CACHE); // once, before the workers want it
  let ms = 0;
  await Promise.all(Array.from({ length: 7 }, async () => {
    for (let j; (j = jobs.shift());) {
      const r = await new Promise((ok, no) => { const w = new Worker(file, { workerData: j }); w.once('message', ok); w.once('error', no); });
      out[j.weight].push(r.at); ms = Math.max(ms, r.ms);
    }
  }));
  const pct = (v) => String(Math.round(v * 100)).padStart(3);
  for (const [w, name] of [[1, 'JEPA'], [0, 'random encoder']]) {
    const cols = out[w][0].map((_, k) => out[w].reduce((a, r) => a + r[k], 0) / seeds);
    const last = out[w].map((r) => r[r.length - 1]).sort((a, b) => a - b);
    console.log(`${name.padEnd(15)} probe at each fifth of ${steps} steps: ${cols.map(pct).join(' ')}   last, by seed: ${last.map(pct).join(' ')}`);
  }
  console.log(`up to ${ms.toFixed(1)} ms a step, with 7 runs at once`);
}
