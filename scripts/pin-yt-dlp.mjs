// Pins the yt-dlp (and the yt-dlp-ejs it requires) that YouTube Player downloads with (engine-worker.js).
// YouTube changes often and old yt-dlp versions stop working, so this is how the app gets a new one:
//   node scripts/pin-yt-dlp.mjs            latest yt-dlp: prints the WHEELS block
//   node scripts/pin-yt-dlp.mjs 2026.12.12 that version
//   node scripts/pin-yt-dlp.mjs --write    also vendors the wheels and replaces the block in engine-worker.js
// Each wheel is downloaded and its SHA-256 checked against PyPI's before it's pinned (the worker checks
// it again, as SRI, every time it loads one). --write puts it in docs/public/vendor/<name>/<version>/ with
// its license files as LICENSE.txt, and removes the older versions there: the site serves the wheels,
// because PyPI's file server can be very slow (30 KB/s), and the worker uses PyPI's copy only if the
// site's fails. Then run testing/scripts/test-youtube-player-downloads.mjs and
// testing/scripts/check-youtube-downloads-live.mjs --app, and deploy: the worker always loads from the site,
// so installed copies of the app get the new yt-dlp without an update in App Manager.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const WORKER = 'docs/public/mount/opt/apps/youtube-player/engine-worker.js';
const VENDOR = 'docs/public/vendor';
// A wheel's license files: PEP 639's <name>.dist-info/licenses/…, or LICENSE / COPYING / NOTICE files.
const LICENSE_FILE = /^[^/]+\.dist-info\/(licenses\/.+|(LICEN[CS]E|COPYING|NOTICE|AUTHORS)[^/]*)$/i;
const PYTHON = [3, 12];   // Pyodide 0.26.4's Python
const args = process.argv.slice(2);
const write = args.includes('--write');
const wanted = args.find((a) => !a.startsWith('--'));

async function json(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// PyPI's file server can stall for minutes, so a download that gets nothing for 30 s starts again (3 tries).
async function download(url) {
  const name = url.split('/').pop();
  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController();
    let timer;
    const idle = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), 30000); };
    const t0 = Date.now();
    try {
      idle();
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parts = [];
      for await (const chunk of res.body) { parts.push(chunk); idle(); }
      const bytes = Buffer.concat(parts);
      const amount = bytes.length >= 1e6 ? `${(bytes.length / 1e6).toFixed(1)} MB` : `${Math.round(bytes.length / 1e3)} KB`;
      console.log(`Downloaded ${name}: ${amount} in ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
      return bytes;
    } catch (e) {
      const why = controller.signal.aborted ? 'nothing arrived for 30 s' : e.message;
      if (attempt === 3) throw new Error(`${name}: ${why}, 3 times.`);
      console.log(`${name}: ${why}, trying again (${attempt + 1} of 3).`);
    } finally {
      clearTimeout(timer);
    }
  }
}

// The pure-Python wheel of name@version, downloaded and checked.
async function wheel(name, version) {
  const meta = await json(`https://pypi.org/pypi/${name}/${version ? `${version}/` : ''}json`);
  const file = meta.urls.find((u) => u.packagetype === 'bdist_wheel' && /-py3-none-any\.whl$/.test(u.filename));
  if (!file) throw new Error(`${name} ${meta.info.version} has no pure-Python wheel.`);
  const bytes = await download(file.url);
  const hex = createHash('sha256').update(bytes).digest('hex');
  if (hex !== file.digests.sha256 || bytes.length !== file.size) throw new Error(`${file.filename}: the download doesn't match PyPI's SHA-256/size.`);
  return { name, version: meta.info.version, size: file.size, filename: file.filename, url: file.url, bytes, integrity: `sha256-${Buffer.from(hex, 'hex').toString('base64')}`, info: meta.info };
}

// The files of a zip (a wheel is one) whose names pass `want`, as { name: Buffer }.
function unzip(buf, want) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  const files = {};
  for (let i = 0, p = buf.readUInt32LE(end + 16); i < buf.readUInt16LE(end + 10); i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('a broken zip directory');
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLength = buf.readUInt16LE(p + 28);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength);
    if (want(name)) {
      const local = buf.readUInt32LE(p + 42);
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method}`);
      files[name] = method === 8 ? inflateRawSync(data) : data;
    }
    p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}

const vendorUrl = (w) => `/public/vendor/${w.name}/${w.version}/${w.filename}`;   // VENDOR, as the site serves it

// docs/public/vendor/<name>/<version>/: the wheel as published, and its license files.
function vendor(w) {
  const licenses = unzip(w.bytes, (n) => LICENSE_FILE.test(n));
  const names = Object.keys(licenses).sort();
  if (!names.length) throw new Error(`${w.filename} carries no license file.`);
  const dir = join(VENDOR, w.name, w.version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, w.filename), w.bytes);
  writeFileSync(join(dir, 'LICENSE.txt'), names.length === 1 ? licenses[names[0]]
    : names.map((n) => `==> ${n} <==\n\n${licenses[n].toString('utf8').trimEnd()}\n`).join('\n'));
  // The worker loads only the version it pins (and an older worker still in a browser's cache falls back to
  // PyPI's copy of its own version), so older versions here would only grow the site.
  for (const old of readdirSync(join(VENDOR, w.name))) {
    if (old !== w.version) { rmSync(join(VENDOR, w.name, old), { recursive: true, force: true }); console.log(`Removed ${join(VENDOR, w.name, old)}.`); }
  }
  console.log(`Vendored ${join(dir, w.filename)} (${names.join(', ')} → LICENSE.txt).`);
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
    url: '${vendorUrl(w)}',
    pypi: '${w.url}',
    integrity: '${w.integrity}',
  },`;
const block = `const WHEELS = [\n${entry(yt)}\n${entry(ejs)}\n];`;
console.log(block);
if (write) {
  for (const w of [yt, ejs]) vendor(w);
  const src = readFileSync(WORKER, 'utf8');
  const next = src.replace(/const WHEELS = \[[\s\S]*?\n\];/, block);
  if (next === src) console.log(`\n${WORKER} already has these.`);
  else { writeFileSync(WORKER, next); console.log(`\nWrote ${WORKER}.`); }
}
