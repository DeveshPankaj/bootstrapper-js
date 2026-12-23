// Checks Neural Network Builder's downloadable datasets (core.REMOTE): each pinned file still
// downloads, has the recorded size and sha256, and is served with CORS for any origin (the app
// fetches them from the browser). With --parse, also builds each dataset as the app would and
// prints its shape. Run it after changing a URL or a hash in core.js.
// Usage: node testing/scripts/check-nn-builder-datasets.mjs [--parse] [id…]
import { loadCore, fetchFile, loadRemoteSource } from './lib/nn-builder-remote.mjs';

const C = loadCore();
const args = process.argv.slice(2);
const parse = args.includes('--parse');
const ids = args.filter((a) => !a.startsWith('--'));
let failed = 0;
for (const id of ids.length ? ids : Object.keys(C.REMOTE)) {
  const R = C.REMOTE[id];
  if (!R) { console.log(`FAIL  ${id}: not in core.REMOTE`); failed++; continue; }
  for (const [key, f] of Object.entries(R.files)) {
    try {
      const { headers, ms } = await fetchFile(f);
      const cors = headers.get('access-control-allow-origin');
      const ok = cors === '*';
      if (!ok) failed++;
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}.${key}: ${(f.size / 1e6).toFixed(2)} MB, sha256 ok, CORS ${cors || 'missing'} (${ms} ms)`);
    } catch (e) { failed++; console.log(`FAIL  ${id}.${key}: ${e.message}`); }
  }
  if (!parse) continue;
  try {
    const src = await loadRemoteSource(C, id);
    const problem = R.kind === 'idx' ? 'image' : 'table';
    const data = C.makeData({ problem, dataset: id, trainPct: 70, seed: 1, n: 6000 }, src);
    console.log(`      ${id}: ${data.N} samples, ${data.kind}, task ${data.task}${data.classes ? `, ${data.classes} classes` : ''}, features ${data.features.slice(0, 16).join(', ')}${data.features.length > 16 ? '…' : ''}`);
  } catch (e) { failed++; console.log(`FAIL  ${id}: building the dataset: ${e.message}`); }
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
