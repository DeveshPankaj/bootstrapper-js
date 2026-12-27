// Browser facts for Object Storage (src/kernel/object-storage.ts), recorded 2026-12-27:
//   1. navigator.storage.estimate() — does Chromium report OPFS usage on its own
//      (usageDetails.fileSystem), so the Memory widget can show it without counting?
//   2. FileSystemFileHandle.createWritable() and Blob.stream().pipeTo(writable) on the page.
//   3. A sandboxed (opaque) frame gets no OPFS and no IndexedDB.
// Usage: node testing/scripts/spike-opfs-usage.mjs
import http from 'node:http';
import { chromium } from 'playwright';

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>opfs spike</title><body></body>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(url);

const result = await page.evaluate(async () => {
  const out = { ua: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] };
  const before = await navigator.storage.estimate();
  out.before = { usage: before.usage, details: before.usageDetails || null };

  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle('spike.bin', { create: true });
  out.createWritable = typeof handle.createWritable === 'function';
  const writable = await handle.createWritable();
  const blob = new Blob([new Uint8Array(5 * 1024 * 1024)]);
  await blob.stream().pipeTo(writable); // pipeTo closes (commits) the writable
  out.writtenSize = (await handle.getFile()).size;
  out.move = typeof handle.move === 'function';

  const after = await navigator.storage.estimate();
  out.after = { usage: after.usage, details: after.usageDetails || null };

  // An opaque frame: storage APIs must throw.
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.srcdoc = `<script>
    const r = {};
    try { indexedDB.open('x'); r.idb = 'opened'; } catch (e) { r.idb = e.name; }
    navigator.storage.getDirectory().then(() => { r.opfs = 'opened'; parent.postMessage(r, '*'); },
      (e) => { r.opfs = e.name; parent.postMessage(r, '*'); });
  <\/script>`;
  const fromFrame = new Promise((resolve) => addEventListener('message', (e) => resolve(e.data), { once: true }));
  document.body.appendChild(frame);
  out.opaqueFrame = await fromFrame;

  await root.removeEntry('spike.bin');
  return out;
});

console.log(JSON.stringify(result, null, 2));
await browser.close();
server.close();
