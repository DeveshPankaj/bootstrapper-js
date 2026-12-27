// Pins the yt-dlp (and the yt-dlp-ejs it requires) that YouTube Player downloads with (engine-worker.js).
// YouTube changes often and old yt-dlp versions stop working, so this is how the app gets a new one:
//   node scripts/pin-yt-dlp.mjs            latest yt-dlp: prints the WHEELS block
//   node scripts/pin-yt-dlp.mjs 2026.12.12 that version
//   node scripts/pin-yt-dlp.mjs --write    also replaces the block in engine-worker.js
// Each wheel is downloaded and its SHA-256 checked against PyPI's before it's pinned (the worker checks
// it again, as SRI, every time it loads one). Then run testing/scripts/test-youtube-player-downloads.mjs and
// testing/scripts/check-youtube-downloads-live.mjs --app, and deploy: the worker always loads from the site,
// so installed copies of the app get the new yt-dlp without an update in App Manager.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const WORKER = 'docs/public/mount/opt/apps/youtube-player/engine-worker.js';
const PYTHON = [3, 12];   // Pyodide 0.26.4's Python
const args = process.argv.slice(2);
const write = args.includes('--write');
const wanted = args.find((a) => !a.startsWith('--'));

async function json(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// The pure-Python wheel of name@version, downloaded and checked.
async function wheel(name, version) {
  const meta = await json(`https://pypi.org/pypi/${name}/${version ? `${version}/` : ''}json`);
  const file = meta.urls.find((u) => u.packagetype === 'bdist_wheel' && /-py3-none-any\.whl$/.test(u.filename));
  if (!file) throw new Error(`${name} ${meta.info.version} has no pure-Python wheel.`);
  const bytes = Buffer.from(await (await fetch(file.url)).arrayBuffer());
  const hex = createHash('sha256').update(bytes).digest('hex');
  if (hex !== file.digests.sha256 || bytes.length !== file.size) throw new Error(`${file.filename}: the download doesn't match PyPI's SHA-256/size.`);
  return { name, version: meta.info.version, size: file.size, url: file.url, integrity: `sha256-${Buffer.from(hex, 'hex').toString('base64')}`, info: meta.info };
}

const yt = await wheel('yt-dlp', wanted);
const needs = /^>=\s*(\d+)\.(\d+)/.exec(yt.info.requires_python || '');
if (needs && (Number(needs[1]) > PYTHON[0] || (Number(needs[1]) === PYTHON[0] && Number(needs[2]) > PYTHON[1]))) {
  throw new Error(`yt-dlp ${yt.version} needs Python ${yt.info.requires_python}; Pyodide 0.26.4 has ${PYTHON.join('.')}. Update Pyodide first.`);
}
const ejsReq = (yt.info.requires_dist || []).map((d) => /^yt-dlp-ejs\s*==\s*([\w.]+)/.exec(d)).find(Boolean);
if (!ejsReq) throw new Error(`yt-dlp ${yt.version} doesn't name a yt-dlp-ejs version.`);
const ejs = await wheel('yt-dlp-ejs', ejsReq[1]);

const entry = (w) => `  {
    name: '${w.name}', version: '${w.version}', size: ${w.size},
    url: '${w.url}',
    integrity: '${w.integrity}',
  },`;
const block = `const WHEELS = [\n${entry(yt)}\n${entry(ejs)}\n];`;
console.log(block);
if (write) {
  const src = readFileSync(WORKER, 'utf8');
  const next = src.replace(/const WHEELS = \[[\s\S]*?\n\];/, block);
  if (next === src) console.log(`\n${WORKER} already has these.`);
  else { writeFileSync(WORKER, next); console.log(`\nWrote ${WORKER}.`); }
}
