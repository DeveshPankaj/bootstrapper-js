// Browser facts: can the main thread read an OPFS file synchronously, straight from disk?
//
// The vfs API (fs.readFileSync, …) is synchronous, and OPFS only has synchronous handles inside a
// dedicated worker. Two ways around that are tried here:
//   1. A synchronous XMLHttpRequest answered by the service worker, which can read OPFS itself.
//      Chromium sends it to the network instead: a document's synchronous requests skip the worker.
//   2. A synchronous XMLHttpRequest to a blob: URL. getFile() gives a File that stays on disk, so
//      a blob: URL of it (or of a slice of it) reads from disk, on the main thread, with no worker.
//      The File has to be fetched beforehand (getFile() is asynchronous), but it holds no data.
// Self-contained: serves its own page and worker, and never touches the OS.
// Usage: node testing/scripts/spike-opfs-sync-read.mjs
// The last part makes a 5 GB sparse file, in a real profile (a private one has a small quota): --huge only runs that.
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const SW = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(clients.claim()));
self.addEventListener('fetch', (e) => { if (new URL(e.request.url).pathname === '/who') e.respondWith(new Response('the worker')); });`;
const server = createServer((req, res) => {
  if (req.url === '/sw.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(SW); return; }
  if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>spike</title>'); return; }
  res.writeHead(200); res.end('the network');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
const onlyHuge = process.argv.includes('--huge');
const report = (name, value) => console.log(`${name.padEnd(52)} ${typeof value === 'string' ? value : JSON.stringify(value)}`);
const withTimeout = (p, ms = 60000) => Promise.race([p, new Promise((r) => setTimeout(() => r('HANGS'), ms))]);

if (!onlyHuge) try {
  console.log(`Chromium ${browser.version()}`);
  await page.goto(`http://localhost:${server.address().port}/`);

  console.log('\n1. Through the service worker');
  report('asynchronous fetch is answered by', await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    return (await fetch('/who')).text();
  }));
  report('synchronous XHR is answered by', await page.evaluate(() => { const x = new XMLHttpRequest(); x.open('GET', '/who', false); x.send(); return x.responseText; }));

  console.log('\n2. Through a blob: URL of the file on disk');
  await page.evaluate(() => {
    // responseType can't be set for a synchronous request from a document, so bytes come through
    // the x-user-defined charset: each byte is one code unit.
    window.readSync = (blob) => {
      const url = URL.createObjectURL(blob);
      try {
        const x = new XMLHttpRequest();
        x.open('GET', url, false);
        x.overrideMimeType('text/plain; charset=x-user-defined');
        x.send();
        const t = x.responseText;
        const out = new Uint8Array(t.length);
        for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i);
        return out;
      } finally { URL.revokeObjectURL(url); }
    };
    window.at = (i) => (i * 31 + (i >>> 8)) & 0xff;
    window.make = async (name, size) => {
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i++) data[i] = at(i);
      const h = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
      const w = await h.createWritable();
      await w.write(data);
      await w.close();
      return h.getFile();
    };
    window.right = (bytes, from = 0) => { for (let i = 0; i < bytes.length; i++) if (bytes[i] !== at(from + i)) return false; return true; };
    window.files = {};
  });
  for (const mb of [0, 1, 16, 64, 256]) {
    report(`read ${mb} MB whole`, await withTimeout(page.evaluate(async (mb) => {
      const file = files[mb] = await make(`f${mb}`, mb * 1048576);
      const t0 = performance.now();
      const got = readSync(file);
      const ms = +(performance.now() - t0).toFixed(1);
      return { ms, correct: got.length === file.size && right(got) };
    }, mb)));
  }
  report('read 4 KB anywhere in 256 MB (each of 300)', await withTimeout(page.evaluate(() => {
    const f = files[256];
    let ok = true;
    const t0 = performance.now();
    for (let n = 0; n < 300; n++) {
      const from = (n * 1299709) % (f.size - 4096);
      const piece = readSync(f.slice(from, from + 4096));
      if (piece.length !== 4096 || !right(piece, from)) ok = false;
    }
    return { msEach: +((performance.now() - t0) / 300).toFixed(2), correct: ok };
  })));
  // A string can't be longer than about 512 MB, so a big file has to come in pieces anyway.
  for (const mb of [0.25, 4, 16]) {
    report(`read 256 MB in pieces of ${mb} MB`, await withTimeout(page.evaluate(({ step, heap }) => {
      const f = files[256];
      const out = new Uint8Array(f.size);
      const t0 = performance.now();
      for (let from = 0; from < f.size; from += step) {
        const url = URL.createObjectURL(f.slice(from, from + step));
        const x = new XMLHttpRequest();
        x.open('GET', url, false);
        x.overrideMimeType('text/plain; charset=x-user-defined');
        x.send();
        const t = x.responseText;
        for (let i = 0, n = t.length; i < n; i++) out[from + i] = t.charCodeAt(i);
        URL.revokeObjectURL(url);
      }
      return { ms: Math.round(performance.now() - t0), correct: right(out) };
    }, { step: mb * 1048576 })));
  }
  report('getFile() for 2000 files, holding no data', await withTimeout(page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('many', { create: true });
    for (let i = 0; i < 2000; i += 100) {
      await Promise.all(Array.from({ length: 100 }, async (_, k) => {
        const w = await (await dir.getFileHandle(`n${i + k}`, { create: true })).createWritable();
        await w.write(`file ${i + k}`);
        await w.close();
      }));
    }
    const t0 = performance.now();
    const got = await Promise.all(Array.from({ length: 2000 }, async (_, i) => (await dir.getFileHandle(`n${i}`)).getFile()));
    const ms = Math.round(performance.now() - t0);
    return { ms, lastReads: new TextDecoder().decode(readSync(got[1999])) };
  })));
  report('a File whose data was deleted', await withTimeout(page.evaluate(async () => {
    const f = await make('gone', 1000);
    await (await navigator.storage.getDirectory()).removeEntry('gone');
    try { return `reads ${readSync(f).length} bytes`; } catch (e) { return `throws ${e.name}`; }
  })));
  report('from code running in a frame (about:blank)', await withTimeout(page.evaluate(() => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const run = new frame.contentWindow.Function('readSync', 'file', 'return readSync(file).length');
    return `reads ${run(readSync, files[1])} bytes`;
  })));
} finally {
  await withTimeout(browser.close(), 5000);
}

console.log('\n3. Past 4 GB');
const profile = await mkdtemp(join(tmpdir(), 'spike-opfs-'));
const real = await chromium.launchPersistentContext(profile);
try {
  const p = await real.newPage();
  await p.goto(`http://localhost:${server.address().port}/`);
  report('a sparse 5 GB file: 20 bytes around 4.5 GB', await withTimeout(p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const h = await root.getFileHandle('huge', { create: true });
    const w = await h.createWritable();
    const from = 4.5 * 1024 ** 3;
    await w.truncate(5 * 1024 ** 3);
    await w.write({ type: 'write', position: from, data: new Uint8Array(16).map((_, i) => i + 1) });
    await w.close();
    const f = await h.getFile();
    const t0 = performance.now();
    const url = URL.createObjectURL(f.slice(from - 2, from + 18));
    const x = new XMLHttpRequest();
    x.open('GET', url, false);
    x.overrideMimeType('text/plain; charset=x-user-defined');
    x.send();
    URL.revokeObjectURL(url);
    const ms = +(performance.now() - t0).toFixed(1);
    await root.removeEntry('huge');
    return { size: f.size, ms, got: [...x.responseText].map((c) => c.charCodeAt(0) & 0xff).join(' ') };
  })));
} finally {
  await withTimeout(real.close(), 5000);
  await rm(profile, { recursive: true, force: true });
  server.close();
}
process.exit(0);
