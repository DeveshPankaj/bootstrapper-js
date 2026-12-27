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

const args = process.argv.slice(2);
if (!args.length || args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node webrepl-relay.mjs <origin of the ESP Workbench page> [more origins] [--port 8267]\n  e.g. node webrepl-relay.mjs https://example.github.io');
  process.exit(args.length ? 0 : 2);
}
let port = 8267, allowLoopback = false;
const origins = new Set();
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') { port = Number(args[++i]); continue; }
  if (args[i] === '--allow-loopback') { allowLoopback = true; continue; } // tests only: a fake board on 127.0.0.1
  let u;
  try { u = new URL(args[i]); } catch (_) { console.error(`Not an origin: ${args[i]} (it looks like https://example.github.io)`); process.exit(2); }
  if (!/^https?:$/.test(u.protocol)) { console.error(`Not a web origin: ${args[i]}`); process.exit(2); }
  origins.add(u.origin);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error('--port takes a number from 1 to 65535'); process.exit(2); }
if (!origins.size) { console.error('Give the origin of the page that may use the relay, e.g. https://example.github.io'); process.exit(2); }

const ipv4 = (h) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h); if (!m) return null; const n = m.slice(1).map(Number); return n.every((x) => x <= 255) ? n : null; };
const isPrivate = (n) => n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168) || (n[0] === 169 && n[1] === 254);
const stamp = () => new Date().toTimeString().slice(0, 8);
const refuse = (sock, status, why) => {
  console.log(`${stamp()}  refused: ${why}`);
  try { sock.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(why)}\r\nConnection: close\r\n\r\n${why}`); } catch (_) { /* gone */ }
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
  res.end('webrepl-relay is running. ESP Workbench connects through it over WebSocket.\n');
});

server.on('upgrade', (req, sock, head) => {
  const origin = req.headers.origin || '';
  if (!origins.has(origin)) return refuse(sock, '403 Forbidden', `origin ${origin || '(none)'} isn't on the list`);
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return refuse(sock, '400 Bad Request', 'not a WebSocket upgrade');
  const m = /^\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\/?$/.exec(req.url || '');
  const ip = m && ipv4(m[1]), boardPort = m ? Number(m[2]) : 0;
  if (!ip || boardPort < 1 || boardPort > 65535) return refuse(sock, '400 Bad Request', `bad target ${String(req.url).slice(0, 80)} (it's /<ip>:<port>)`);
  if (!isPrivate(ip) && !(allowLoopback && ip[0] === 127)) return refuse(sock, '403 Forbidden', `${m[1]} isn't on a local network`);
  const key = req.headers['sec-websocket-key'], version = req.headers['sec-websocket-version'] || '13';
  if (!key || !/^[A-Za-z0-9+/=]{16,64}$/.test(key) || !/^\d{1,2}$/.test(version)) return refuse(sock, '400 Bad Request', 'bad WebSocket headers');
  const target = `${m[1]}:${boardPort}`;
  const board = net.connect({ host: m[1], port: boardPort });
  board.setTimeout(6000, () => { console.log(`${stamp()}  ${target}: no answer`); board.destroy(); sock.destroy(); });
  board.on('connect', () => {
    board.setTimeout(0);
    console.log(`${stamp()}  ${origin} → ${target}`);
    // MicroPython's WebREPL matches header names case-sensitively: send them as browsers do.
    board.write(`GET / HTTP/1.1\r\nHost: ${target}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: ${version}\r\n\r\n`);
    if (head && head.length) board.write(head);
    board.pipe(sock); sock.pipe(board);
  });
  const end = () => { board.destroy(); sock.destroy(); };
  board.on('error', (e) => { console.log(`${stamp()}  ${target}: ${e.code || e.message}`); end(); });
  sock.on('error', end);
  board.on('close', () => sock.destroy());
  sock.on('close', () => { board.destroy(); });
});

server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is taken (another relay running?). Use --port.` : e.message); process.exit(1); });
server.listen(port, '127.0.0.1', () => {
  console.log(`webrepl-relay on ws://127.0.0.1:${port}/<board-ip>:<port>, for ${[...origins].join(', ')}`);
  console.log('Boards on your local network only. Ctrl-C stops it.');
});
