// How long core.pca takes for spaces of different sizes: from nothing, and again after a small change.
// Usage: node testing/scripts/debug-nn-pca-time.mjs [samples]
import { readFileSync } from 'node:fs';
const mod = { exports: {} };
new Function('module', 'exports', readFileSync('docs/public/mount/opt/apps/nn-builder/core.js', 'utf8'))(mod, mod.exports);
const C = mod.exports, n = Number(process.argv[2]) || 400, rng = C.rngFrom(5);
for (const d of [10, 196, 784, 2048, 4096, 8192, 16384]) {
  // Ten groups in d dimensions, with noise: roughly what a trained layer looks like.
  const mid = Array.from({ length: 10 }, () => Float64Array.from({ length: d }, () => rng.normal()));
  const X = Float64Array.from({ length: n * d }, (_, i) => mid[Math.floor(i / d) % 10][i % d] + 0.7 * rng.normal());
  let t = performance.now();
  const a = C.pca(X, n, d), cold = performance.now() - t;
  for (let i = 0; i < X.length; i++) X[i] += 0.01 * rng.normal();
  t = performance.now();
  C.pca(X, n, d, 3, a.comps);
  console.log(`${String(d).padStart(6)} numbers: ${cold.toFixed(0).padStart(5)} ms at first, ${(performance.now() - t).toFixed(0).padStart(4)} ms after`);
}
