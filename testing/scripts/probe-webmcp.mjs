// Says whether the bundled Chromium has WebMCP (document.modelContext), and with which switches.
// Usage: node testing/scripts/probe-webmcp.mjs
import { chromium } from 'playwright';
import { createServer } from 'node:http';
const server = createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><title>x</title>'); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://localhost:${server.address().port}/`;
const sets = [[], ['--enable-features=WebMCP'], ['--enable-features=WebMCPTesting'], ['--enable-blink-features=WebMCP'], ['--enable-blink-features=WebMCPTesting'], ['--enable-experimental-web-platform-features']];
const found = await Promise.all(sets.map(async (args) => {
  const b = await chromium.launch({ args }), p = await b.newPage();
  await p.goto(url);
  const has = await p.evaluate(() => ({ document: 'modelContext' in document, navigator: 'modelContext' in navigator, testing: 'modelContextTesting' in navigator, methods: document.modelContext ? Object.getOwnPropertyNames(Object.getPrototypeOf(document.modelContext)) : [] }));
  const v = b.version();
  await b.close();
  return `${v}  ${args.join(' ') || '(no switches)'}  ${JSON.stringify(has)}`;
}));
console.log(found.join('\n'));
server.close();
