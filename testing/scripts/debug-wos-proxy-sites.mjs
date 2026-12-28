// wos-proxy's site handling without a browser: opens a site through /web and sends raw requests to it,
// for debugging (/__wos/f/ requests, WebSockets to other hosts, cookies). Not in the suite.
// Usage: node testing/scripts/debug-wos-proxy-sites.mjs
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/wos-proxy-sites');
mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const PB = await freePort(), PORT = await freePort();
const site = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'ak=1; Path=/' }); res.end(`<html><head><title>x</title></head><body>${req.url} cookie=${req.headers.cookie || ''}</body></html>`); }).listen(PB, '127.0.0.1');
site.on('upgrade', (req, sock) => {
  console.log('site got upgrade', req.url, JSON.stringify(req.headers));
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from('hello')]));
});
const proxy = spawn(process.execPath, [join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), '--port', String(PORT), '--state', join(WORK, 'proxy.json')], { stdio: ['ignore', 'pipe', 'inherit'] });
proxy.stdout.on('data', (d) => process.stdout.write(`[proxy] ${d}`));
await sleep(800);
const { token } = JSON.parse(readFileSync(join(WORK, 'proxy.json'), 'utf8'));
try {
  const open = await (await fetch(`http://127.0.0.1:${PORT}/web/open`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1/' }) })).json();
  const host = new URL(open.url).host;
  console.log('site A (unreachable, the parent):', host);
  // A page load through the worker: its Set-Cookie
  const page = await new Promise((ok) => http.get({ host: '127.0.0.1', port: PORT, path: `/__wos/f/http/127.0.0.1:${PB}/`, headers: { host, 'x-wos-sw': 'empty' } }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => ok({ status: r.statusCode, headers: r.headers, b })); }));
  console.log('foreign GET:', page.status, JSON.stringify(page.headers['set-cookie']), page.b.slice(0, 100));
  // The site itself, as a page load through the worker: its Set-Cookie
  const own = await (await fetch(`http://127.0.0.1:${PORT}/web/open`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${PB}/` }) })).json();
  const ownHost = new URL(own.url).host;
  const nav = await new Promise((ok) => http.get({ host: '127.0.0.1', port: PORT, path: '/apis', headers: { host: ownHost, 'x-wos-sw': 'navigate', cookie: 'zz=1' } }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => ok({ status: r.statusCode, headers: r.headers, b })); }));
  console.log('own page load:', nav.status, JSON.stringify(nav.headers), nav.b.slice(-80));
  // A WebSocket to the other host
  const key = Buffer.from('0123456789abcdef').toString('base64');
  const sock = net.connect(PORT, '127.0.0.1');
  sock.write(`GET /__wos/f/ws/127.0.0.1:${PB}/socket HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: http://${host}\r\nSec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\nCookie: a=1; __wos_x_b=2\r\nUser-Agent: Mozilla/5.0\r\nPragma: no-cache\r\nCache-Control: no-cache\r\nAccept-Encoding: gzip, deflate, br\r\nAccept-Language: en\r\n\r\n`);
  let got = '';
  sock.on('data', (d) => { got += d.toString('latin1'); });
  await sleep(1500);
  console.log('WebSocket reply:', JSON.stringify(got.slice(0, 300)));
  sock.destroy();
  // The same with a real client (Node's WebSocket checks the handshake like a browser)
  // Through a tap that prints what the proxy sends back
  const TAP = await freePort();
  net.createServer((c) => { const up = net.connect(PORT, '127.0.0.1'); c.on('data', (d) => { const k = /sec-websocket-key: *(\S+)/i.exec(d.toString('latin1')); if (k) console.log('client key:', k[1], 'expects', createHash('sha1').update(`${k[1]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')); }); c.on('data', (d) => up.write(Buffer.from(d.toString('latin1').replace(`:${TAP}`, `:${PORT}`), 'latin1'))); up.on('data', (d) => { console.log('proxy → client:', JSON.stringify(d.toString('latin1').slice(0, 400))); c.write(d); }); up.on('error', () => c.destroy()); c.on('error', () => up.destroy()); }).listen(TAP, '127.0.0.1');
  const ws = new WebSocket(`ws://${host.replace(/:\d+$/, `:${TAP}`)}/__wos/f/ws/127.0.0.1:${PB}/socket`);
  console.log('Node WebSocket:', await new Promise((ok) => { ws.onmessage = (e) => ok(`message ${e.data}`); ws.onerror = (e) => ok(`error ${e.message} ${e.error && (e.error.stack || e.error)} ${e.error && e.error.cause}`); setTimeout(() => ok('timeout'), 4000); }));
} finally {
  proxy.kill('SIGINT');
  site.close();
}
