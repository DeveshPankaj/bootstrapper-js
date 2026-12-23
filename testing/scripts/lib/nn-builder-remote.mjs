// Neural Network Builder's downloadable datasets (core.REMOTE) in Node: fetches the pinned files,
// checks their size and sha256 the way the app does, and builds the same source the app's
// loadRemote() makes. Bytes stay in memory; nothing is written to disk.
//   import { loadCore, fetchFile, loadRemoteSource } from './lib/nn-builder-remote.mjs';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** core.js, loaded the way the unit tests load it. */
export function loadCore() {
  const src = fs.readFileSync(path.join(root, 'docs/public/mount/opt/apps/nn-builder/core.js'), 'utf8');
  const mod = { exports: {} };
  new Function('module', 'exports', src)(mod, mod.exports);
  return mod.exports;
}

/** One pinned file: { bytes, headers, ms }, or throws if its size or sha256 is wrong. */
export async function fetchFile(file) {
  const t0 = Date.now();
  const res = await fetch(file.url, { headers: { Origin: 'http://localhost:8090' } });
  if (!res.ok) throw new Error(`${file.url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length !== file.size) throw new Error(`${file.url}: ${bytes.length} bytes, expected ${file.size}`);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sha !== file.sha256) throw new Error(`${file.url}: sha256 ${sha}, expected ${file.sha256}`);
  return { bytes, headers: res.headers, ms: Date.now() - t0 };
}

/** The source core.makeData takes for the remote dataset `id` (as main.js's loadRemote builds it). */
export async function loadRemoteSource(C, id) {
  const R = C.REMOTE[id];
  if (!R) throw new Error(`no remote dataset ${id}`);
  const bytes = {};
  for (const [key, f] of Object.entries(R.files)) bytes[key] = (await fetchFile(f)).bytes;
  if (R.kind === 'idx') {
    const un = Object.fromEntries(Object.entries(bytes).map(([k, b]) => [k, new Uint8Array(zlib.gunzipSync(b))]));
    return { ...C.idxImages(un.trainX, un.trainY, un.testX, un.testY, R.classNames), name: R.label };
  }
  return { ...C.parseCSV(new TextDecoder().decode(bytes.csv), R.label), target: R.target };
}
