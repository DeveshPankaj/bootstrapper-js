// Trains Neural Network Builder examples in Node (no browser) and prints loss and accuracy as they
// go, with the time per step. For tuning an example's settings, or checking one still learns.
//   node testing/scripts/debug-nn-builder-train.mjs [template-id|all] [steps] [seed] [--data k=v,…] [--train k=v,…]
//     [--passes n] [--gate k=v,…]
// --data / --train patch the example's data and training settings, --passes sets every loop edge's
// passes, --gate patches every gate's settings (cost=0.002, hard=true). Examples on downloaded data
// (mnist, table-housing) run only when named; their files are fetched and checked each run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRemoteSource } from './lib/nn-builder-remote.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = fs.readFileSync(path.join(root, 'docs/public/mount/opt/apps/nn-builder/core.js'), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', src)(mod, mod.exports);
const C = mod.exports;

const args = process.argv.slice(2), flags = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) { flags[args[i].slice(2)] = args[i + 1]; args.splice(i, 2); i--; }
const kv = (s) => Object.fromEntries((s || '').split(',').filter(Boolean).map((p) => { const [k, v] = p.split('='); return [k, v === 'true' ? true : v === 'false' ? false : Number.isFinite(Number(v)) ? Number(v) : v]; }));
const which = args[0] || 'all';
const steps = Number(args[1]) || 1500;
const seed = Number(args[2]) || 3;
const ids = which === 'all' ? C.TEMPLATES.filter((t) => !C.DATASETS[t.data.problem].find((d) => d.id === t.data.dataset)?.remote).map((t) => t.id) : which.split(',');

const sources = new Map();
for (const id of ids) {
  const t = C.buildTemplate(id);
  if (!t) { console.log(`${id}: no such example`); continue; }
  Object.assign(t.data, kv(flags.data));
  Object.assign(t.train, kv(flags.train));
  if (flags.passes) for (const e of t.graph.edges) if (e.loop) e.cfg.passes = Number(flags.passes);
  if (flags.gate) for (const n of t.graph.nodes) if (n.type === 'gate') Object.assign(n.cfg, kv(flags.gate));
  // A downloaded dataset (named explicitly; `all` skips them) is fetched once and checked by sha256.
  if (C.REMOTE[t.data.dataset] && !sources.has(t.data.dataset)) sources.set(t.data.dataset, await loadRemoteSource(C, t.data.dataset));
  const data = C.makeData({ trainPct: 70, seed: 7, ...t.data }, sources.get(t.data.dataset) || null);
  const net = C.compile(t.graph, data, C.rngFrom(seed));
  const errs = [...net.info].filter(([, v]) => v.error);
  if (errs.length) { console.log(id, 'errors:', errs.map(([k, v]) => `${k}: ${v.error}`).join('; ')); continue; }
  const tr = new C.Trainer(seed);
  const t0 = Date.now();
  let line = '';
  for (let s = 1; s <= steps; s++) {
    const l = tr.step(net, data, t.train);
    if (!Number.isFinite(l)) { line += ` diverged at ${s}`; break; }
    if (s % Math.max(1, Math.round(steps / 5)) === 0 || s === steps) {
      const p = tr.evaluate(net, data);
      line += ` | ${s}: ${p.train.toFixed(3)}/${p.test.toFixed(3)}${Number.isFinite(p.testAcc) ? ` acc ${(p.testAcc * 100).toFixed(1)}%` : ''}`;
    }
  }
  const ms = (Date.now() - t0) / steps;
  console.log(`${id.padEnd(15)} ${ms.toFixed(2)} ms/step${line}`);
  if (net.outputLoss === 'seq' && data.dataset !== 'reverse') {
    const prompt = C.encodeText(data, 'the ');
    console.log('   sample:', JSON.stringify(C.decodeText(data, C.generate(net, data, prompt, 60, 0.6, C.rngFrom(1)))));
    if (data.dataset === 'tales') {
      // Does it remember the hero? Each prompt names one; a model that looks back reuses it.
      for (const hero of ['leo', 'ruth', 'olek']) {
        const p = C.encodeText(data, `once there was a shy owl called ${hero}. one night, `);
        console.log(`   ${hero}:`, JSON.stringify(C.decodeText(data, C.generate(net, data, p, 30, 0)).slice(-30)));
      }
    }
  }
  if (data.dataset === 'reverse') {
    const prompt = C.encodeText(data, 'hgabc>');
    console.log('   hgabc> →', JSON.stringify(C.decodeText(data, C.generate(net, data, prompt, 5, 0))));
  }
  const viz = net.run(C.vizBatch(data), {});
  for (const lp of viz.loops) {
    const u = Float64Array.from(lp.used.data).sort(), q = (f) => u[Math.min(u.length - 1, Math.floor(f * u.length))].toFixed(2);
    console.log(`   loop: ${lp.nodes.length} nodes, ran ${lp.ran}/${lp.max} passes; passes per sample over ${u.length}: min ${q(0)} · 10% ${q(0.1)} · median ${q(0.5)} · 90% ${q(0.9)} · max ${q(1)}`);
  }
}
