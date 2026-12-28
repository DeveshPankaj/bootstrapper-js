#!/usr/bin/env node
// webrepl-relay.mjs: lets ESP Workbench on an HTTPS page reach a MicroPython board's WebREPL.
//
//   node webrepl-relay.mjs https://your.site [more origins…] [--port 8267]
//
// Browsers don't let an HTTPS page open a plain ws:// connection to the local network (mixed
// content), but they do allow one to this computer. This relay listens on 127.0.0.1 only and
// forwards ws://127.0.0.1:8267/<board-ip>:<port> to the board, byte for byte (the board's own
// WebSocket handshake and password prompt pass through unchanged).
//
// What it refuses:
//   - pages from any origin not given on the command line (browsers always send Origin, and a page
//     can't change it), so other sites you visit can't use it;
//   - any target but an IPv4 address on a local network: 10.x, 172.16–31.x, 192.168.x, 169.254.x;
//   - anything that isn't a WebSocket upgrade.
// Node 18 or later, no packages. Stop it with Ctrl-C.
import http from 'node:http';
import net from 'node:net';
import { realpathSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 8267;

// The command line: { port, origins: Set, allowLoopback }, or { error, code } (code 0: just help).
export function parseRelayArgs(args) {
  if (!args.length || args.includes('--help') || args.includes('-h')) return { help: true, code: args.length ? 0 : 2 };
  let port = DEFAULT_PORT, allowLoopback = false;
  const origins = new Set();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') { port = Number(args[++i]); continue; }
    if (args[i] === '--allow-loopback') { allowLoopback = true; continue; } // tests only: a fake board on 127.0.0.1
    let u;
    try { u = new URL(args[i]); } catch (_) { return { error: `Not an origin: ${args[i]} (it looks like https://example.github.io)`, code: 2 }; }
    if (!/^https?:$/.test(u.protocol)) return { error: `Not a web origin: ${args[i]}`, code: 2 };
    origins.add(u.origin);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: '--port takes a number from 1 to 65535', code: 2 };
  if (!origins.size) return { error: 'Give the origin of the page that may use the relay, e.g. https://example.github.io', code: 2 };
  return { port, origins, allowLoopback };
}
export const USAGE = 'Usage: node webrepl-relay.mjs <origin of the ESP Workbench page> [more origins] [--port 8267]\n  e.g. node webrepl-relay.mjs https://example.github.io';

const ipv4 = (h) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h); if (!m) return null; const n = m.slice(1).map(Number); return n.every((x) => x <= 255) ? n : null; };
const isPrivate = (n) => n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168) || (n[0] === 169 && n[1] === 254);
const stamp = () => new Date().toTimeString().slice(0, 8);
const refuse = (sock, status, why, log = console.log) => {
  log(`${stamp()}  refused: ${why}`);
  try { sock.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(why)}\r\nConnection: close\r\n\r\n${why}`); } catch (_) { /* gone */ }
};

// The relay's WebSocket upgrades, for serveRelay() and for wos-proxy.mjs (which mounts it under /relay
// on its own port). origins: the pages that may use it; with a key (wos-proxy's pairing code), pages
// must also send it as ?key=… (a browser WebSocket can't send headers), and then any origin may when
// none are given.
export function createRelay({ origins, allowLoopback = false, key = null, log = console.log }) {
  origins = new Set(origins || []);
  const expected = key ? Buffer.from(key) : null;
  return (req, sock, head) => {
    const origin = req.headers.origin || '';
    const url = new URL(req.url || '/', 'http://relay');
    if (expected) {
      const got = Buffer.from(url.searchParams.get('key') || '');
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return refuse(sock, '401 Unauthorized', 'wrong or missing pairing code', log);
    }
    if ((origins.size || !expected) && !origins.has(origin)) return refuse(sock, '403 Forbidden', `origin ${origin || '(none)'} isn't on the list`, log);
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return refuse(sock, '400 Bad Request', 'not a WebSocket upgrade', log);
    const m = /^\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\/?$/.exec(url.pathname);
    const ip = m && ipv4(m[1]), boardPort = m ? Number(m[2]) : 0;
    if (!ip || boardPort < 1 || boardPort > 65535) return refuse(sock, '400 Bad Request', `bad target ${url.pathname.slice(0, 80)} (it's /<ip>:<port>)`, log);
    if (!isPrivate(ip) && !(allowLoopback && ip[0] === 127)) return refuse(sock, '403 Forbidden', `${m[1]} isn't on a local network`, log);
    const key = req.headers['sec-websocket-key'], version = req.headers['sec-websocket-version'] || '13';
    if (!key || !/^[A-Za-z0-9+/=]{16,64}$/.test(key) || !/^\d{1,2}$/.test(version)) return refuse(sock, '400 Bad Request', 'bad WebSocket headers', log);
    const target = `${m[1]}:${boardPort}`;
    const board = net.connect({ host: m[1], port: boardPort });
    board.setTimeout(6000, () => { log(`${stamp()}  ${target}: no answer`); board.destroy(); sock.destroy(); });
    board.on('connect', () => {
      board.setTimeout(0);
      log(`${stamp()}  ${origin} → ${target}`);
      // MicroPython's WebREPL matches header names case-sensitively: send them as browsers do.
      board.write(`GET / HTTP/1.1\r\nHost: ${target}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: ${version}\r\n\r\n`);
      if (head && head.length) board.write(head);
      board.pipe(sock); sock.pipe(board);
    });
    const end = () => { board.destroy(); sock.destroy(); };
    board.on('error', (e) => { log(`${stamp()}  ${target}: ${e.code || e.message}`); end(); });
    sock.on('error', end);
    board.on('close', () => sock.destroy());
    sock.on('close', () => { board.destroy(); });
  };
}

// The relay on its own. onError(error): it couldn't start (without it, the process ends). quiet: no
// start-up lines, and the connection lines say "relay:".
export function serveRelay({ port = DEFAULT_PORT, origins, allowLoopback = false }, { onListening, onError, quiet = false } = {}) {
  const log = quiet ? (line) => console.log(line.replace(/^(\S+)  /, '[$1] relay: ')) : console.log;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('webrepl-relay is running. ESP Workbench connects through it over WebSocket.\n');
  });
  server.on('upgrade', createRelay({ origins, allowLoopback, log }));

  server.on('error', (e) => {
    if (onError) return onError(e);
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is taken (another relay running?). Use --port.` : e.message);
    return process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    if (!quiet) {
      console.log(`webrepl-relay on ws://127.0.0.1:${port}/<board-ip>:<port>, for ${[...new Set(origins)].join(', ')}`);
      console.log('Boards on your local network only. Ctrl-C stops it.');
    }
    if (onListening) onListening(server);
  });
  return server;
}

// Run as a script, not as part of wos-proxy.mjs (the one helper for every app, built from this file).
const isMain = !globalThis.__WOS_PROXY__ && !!process.argv[1] && (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch (_) { return false; }
})();
if (isMain) {
  const opts = parseRelayArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); process.exit(opts.code); }
  if (opts.error) { console.error(opts.error); process.exit(opts.code); }
  serveRelay(opts);
}
