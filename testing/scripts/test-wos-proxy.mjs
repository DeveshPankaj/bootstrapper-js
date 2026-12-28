// wos-proxy.mjs (docs/public/downloads/wos-proxy/), the one helper script for every app, without a
// browser. One server, one pairing code (wos_…), each app's service under its own path. Checks:
// - the generated file is up to date with its sources (scripts/build-wos-proxy.mjs --check);
// - the sources still work on their own, and importing one starts nothing;
// - `serve` prints the one pairing line; the code and port are kept (0600) and stay the same next time;
//   /status needs the code; other paths, the wrong Host and other sites are refused;
//   - /ytdl (YouTube Player): status with the code (only that code), other sites refused, a request
//     passed on to an allowed host (a local stand-in, WOS_YTDL_PROXY_TEST_ORIGIN), other hosts refused;
//   - /claude (Claude): the app's message reaches `wos-proxy claude next`, `claude reply` answers it,
//     and `claude stop` leaves a wos-proxy the user started running;
//   - /relay (ESP Workbench): a WebSocket with ?key=<code> from the allowed site reaches a fake board
//     (echo); without the key, or from another site, refused;
//   - /ssh (Remote Machines): /health says workspace-ssh with a token; a login without the code is refused;
// - a second copy on the same port fails clearly; Ctrl-C stops it;
// - without --origin, any site with the code may use /ytdl and /relay; --only / --skip; bad flags exit 2;
// - nothing runs in the background: `wos-proxy claude next` with nothing running starts nothing, says
//   how to start wos-proxy in a terminal and waits for it; once the user starts it, the message arrives;
//   `claude start` refuses inside wos-proxy.
// Usage: node testing/scripts/test-wos-proxy.mjs
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PROXY = join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs');
const SOURCES = {
  ytdl: join(REPO, 'docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs'),
  claude: join(REPO, 'docs/public/mount/opt/apps/claude/claude-bridge.mjs'),
  relay: join(REPO, 'docs/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs'),
};
const WORK = join(REPO, 'testing/.cache/wos-proxy-test');
const SITE = 'http://localhost:8199';
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const children = [];
process.on('exit', () => { for (const c of children) try { c.kill('SIGKILL'); } catch (_) { /* gone */ } });

// ── The file and its sources ────────────────────────────────────────────────
let r = spawnSync(process.execPath, [join(REPO, 'scripts/build-wos-proxy.mjs'), '--check'], { encoding: 'utf8' });
check('wos-proxy.mjs is up to date with its sources', r.status === 0, r.stdout + r.stderr);
const manifest = JSON.parse(readFileSync(join(REPO, 'docs/public/downloads/wos-proxy/manifest.json'), 'utf8'));
const bytes = readFileSync(PROXY);
check('its manifest has its size, SHA-256 and port', manifest.size === bytes.length && manifest.sha256 === createHash('sha256').update(bytes).digest('hex') && manifest.node === '>=20' && manifest.port === 7820);
r = spawnSync(process.execPath, [PROXY, 'help'], { encoding: 'utf8' });
check('help lists the five services and the one port', r.status === 0 && ['YouTube Player', 'Claude', 'ESP Workbench', 'Remote Machines', 'Web Browser'].every((x) => r.stdout.includes(x)) && /127\.0\.0\.1:7820 with one pairing code/.test(r.stdout), r.stdout.slice(0, 200));
r = spawnSync(process.execPath, [PROXY, 'version'], { encoding: 'utf8' });
check('version names the parts', r.status === 0 && /^\d+\.\d+\.\d+ \(ytdl-proxy [\d.]+, claude-bridge [\d.]+, ssh-bridge [\d.]+\)/.test(r.stdout), r.stdout);
for (const [args, why] of [[['--only', 'nope'], 'an unknown service'], [['--origin', 'ftp://x'], 'a bad --origin'], [['--port', '0'], 'a bad port'], [['frobnicate'], 'an unknown command']]) {
  r = spawnSync(process.execPath, [PROXY, ...args], { encoding: 'utf8' });
  check(`${why} exits 2`, r.status === 2 && /^wos-proxy: /.test(r.stderr), r.stderr);
}
for (const [name, file] of Object.entries(SOURCES)) {
  r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify('file://' + file)}); console.log('imported')`], { encoding: 'utf8', timeout: 5000 });
  check(`importing ${name}'s script starts nothing`, r.status === 0 && r.stdout.trim() === 'imported', r.stdout + r.stderr);
}
r = spawnSync(process.execPath, [SOURCES.ytdl, 'help'], { encoding: 'utf8' });
check('ytdl-proxy.mjs still runs on its own', r.status === 0 && /^ytdl-proxy\.mjs [\d.]+/.test(r.stdout), r.stdout.slice(0, 100));
r = spawnSync(process.execPath, [SOURCES.claude, 'help'], { encoding: 'utf8', cwd: join(REPO, 'docs/public/mount/opt/apps/claude') });
check('claude-bridge.mjs still runs on its own (and names itself, without `claude`)', r.status === 0 && r.stdout.includes('node claude-bridge.mjs next') && !r.stdout.includes(' claude next'), r.stdout.slice(0, 200));
r = spawnSync(process.execPath, [SOURCES.relay, '--help'], { encoding: 'utf8' });
check('webrepl-relay.mjs still runs on its own', r.status === 0 && /Usage: node webrepl-relay\.mjs/.test(r.stdout + r.stderr), r.stdout + r.stderr);
r = spawnSync(process.execPath, [PROXY, 'claude', 'help'], { encoding: 'utf8', cwd: join(REPO, 'docs/public/downloads/wos-proxy') });
check('`wos-proxy claude help` names `node wos-proxy.mjs claude …` and the shared pairing', r.status === 0 && r.stdout.includes('node wos-proxy.mjs claude next') && /pairs every app/.test(r.stdout), r.stdout.slice(0, 200));

// ── Stand-ins: an "allowed host" for the YouTube relay, and a WebREPL board ─────
const upstream = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`upstream saw ${req.method} ${req.url}`); });
await new Promise((ok) => upstream.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${upstream.address().port}`;
const board = net.createServer((sock) => {
  let buf = '';
  const onData = (d) => {
    buf += d.toString('latin1');
    if (!buf.includes('\r\n\r\n')) return;
    sock.off('data', onData);
    const key = /Sec-WebSocket-Key: (\S+)/.exec(buf)?.[1] || '';
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.on('data', (x) => sock.write(x)); // echo
  };
  sock.on('data', onData);
  sock.on('error', () => {});
});
await new Promise((ok) => board.listen(0, '127.0.0.1', ok));
const BOARD = board.address().port;

// ── Serve ───────────────────────────────────────────────────────────────────
const PORT = await freePort();
const STATE = join(WORK, 'proxy.json');
const ENV = { ...process.env, WOS_PROXY_STATE: STATE, WOS_YTDL_PROXY_TEST_ORIGIN: UP };
const start = (args, env = ENV) => {
  const child = spawn(process.execPath, [PROXY, ...args], { env });
  children.push(child);
  const out = { text: '' };
  child.stdout.on('data', (d) => { out.text += d; });
  child.stderr.on('data', (d) => { out.text += d; });
  const exited = new Promise((ok) => child.on('exit', (code) => ok(code)));
  return { child, out, exited };
};
const waitFor = async (out, re, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (re.test(out.text)) return true; return false; };

let main = start(['--origin', SITE, '--relay-allow-loopback', '--port', String(PORT)]);
check('serve prints the one pairing line', await waitFor(main.out, /Paste this line into any of these apps/) && /http:\/\/127\.0\.0\.1:\d+#wos_/.test(main.out.text), main.out.text);
const state = JSON.parse(readFileSync(STATE, 'utf8'));
const TOKEN = state.token;
const BASE = `http://127.0.0.1:${PORT}`;
check('…with the code and port it keeps (readable by the user only)', main.out.text.includes(`${BASE}#${TOKEN}`) && state.port === PORT && (statSync(STATE).mode & 0o077) === 0);
check('…and lists the four apps', ['YouTube Player', 'Claude', 'ESP Workbench', 'Remote Machines'].every((x) => main.out.text.includes(`  ${x}`)), main.out.text);
const get = (path, { origin = SITE, token = TOKEN, host } = {}) => new Promise((ok) => {
  const req = http.request({ host: '127.0.0.1', port: PORT, path, headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(host ? { host } : {}) } }, (res) => {
    let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch (_) { /* text */ } ok({ status: res.statusCode, body, json, headers: res.headers }); });
  });
  req.on('error', (e) => ok({ status: 0, body: e.message }));
  req.end();
});
let x = await get('/status');
check('/status with the code names the services', x.status === 200 && x.json?.name === 'wos-proxy' && x.json.services.join() === 'ytdl,claude,relay,ssh,web', x.body);
check('/status without the code: 401', (await get('/status', { token: null })).status === 401);
check('/status from another site: 403', (await get('/status', { origin: 'https://evil.example' })).status === 403);
check('/status with another Host (DNS rebinding): 421', (await get('/status', { host: `evil.example:${PORT}` })).status === 421);
check('an unknown path: 404', (await get('/nope')).status === 404);

// YouTube Player's relay, under /ytdl
x = await get('/ytdl/v1/status');
check('/ytdl: status with the one code', x.status === 200 && x.json?.name === 'wos-ytdl-proxy', x.body);
check('/ytdl: another code is refused', (await get('/ytdl/v1/status', { token: 'ytp_' + 'x'.repeat(24) })).status === 401);
check('/ytdl: another site is refused (--origin)', (await get('/ytdl/v1/status', { origin: 'https://evil.example' })).status === 403);
const yt = (target) => fetch(`${BASE}/ytdl/v1/fetch`, { method: 'POST', headers: { origin: SITE, authorization: `Bearer ${TOKEN}`, 'x-target': target, 'x-method': 'GET' } });
let res = await yt(`${UP}/videoplayback?id=1`);
let body = await res.text();
check('/ytdl: a request is passed on to an allowed host', res.status === 200 && res.headers.get('x-upstream-status') === '200' && body === 'upstream saw GET /videoplayback?id=1', `${res.status} ${body}`);
res = await yt('https://example.com/');
check('/ytdl: other hosts are refused', res.status === 403 && res.headers.get('x-proxy-error') === 'target', res.status);

// Claude, under /claude
const app = (method, path, data) => fetch(`${BASE}/claude${path}`, { method, headers: { origin: SITE, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) }).then(async (y) => ({ status: y.status, data: await y.json().catch(() => null) }));
let a = await app('GET', '/v1/status');
check('/claude: status with the one code', a.status === 200 && a.data?.name === 'wos-claude-bridge', JSON.stringify(a.data));
const claudeArgs = ['--port', String(PORT), '--state', STATE];
const agent = (args) => new Promise((ok) => {
  const c = spawn(process.execPath, [PROXY, 'claude', ...args, ...claudeArgs], { env: ENV });
  children.push(c);
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { out += d; });
  c.on('exit', (code) => ok({ code, out }));
});
const agentNext = agent(['next', '--timeout', '20']);
await sleep(600);
a = await app('POST', '/v1/requests', { chat: { id: 'c1', title: 'Proxy test' }, tools: [], messages: [{ role: 'user', content: 'hello through wos-proxy' }] });
const got = await agentNext;
check('/claude: the app\'s message reaches `wos-proxy claude next`', a.status === 201 && got.code === 0 && /hello through wos-proxy/.test(got.out), got.out.slice(0, 300));
check('…and it says to answer with `wos-proxy.mjs claude reply`', /wos-proxy\.mjs claude reply r1/.test(got.out), got.out.slice(0, 600));
r = spawnSync(process.execPath, [PROXY, 'claude', 'reply', 'r1', 'Hi from the agent', ...claudeArgs], { env: ENV, encoding: 'utf8' });
a = await app('GET', '/v1/requests/r1');
check('/claude: `claude reply` answers it', r.status === 0 && a.data?.status === 'done' && a.data.reply?.text === 'Hi from the agent', JSON.stringify(a.data) + r.stderr);
r = spawnSync(process.execPath, [PROXY, 'claude', 'stop', ...claudeArgs], { env: ENV, encoding: 'utf8' });
check('`claude stop` leaves a wos-proxy the user started running', r.status === 0 && /keeps running for the other apps/.test(r.stdout) && (await get('/status')).status === 200, r.stdout + r.stderr);

// ESP Workbench's relay, under /relay: a raw WebSocket handshake through it to the fake board
const wsThrough = (origin, path) => new Promise((ok) => {
  const sock = net.connect(PORT, '127.0.0.1');
  let data = Buffer.alloc(0);
  const key = randomBytes(16).toString('base64');
  let pinged = false;
  sock.on('connect', () => sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nOrigin: ${origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
  sock.on('data', (d) => {
    data = Buffer.concat([data, d]);
    const text = data.toString('latin1');
    if (text.startsWith('HTTP/1.1 101') && text.includes('\r\n\r\n') && !pinged) { pinged = true; sock.write('ping-bytes'); }
    if (text.endsWith('ping-bytes') || (!text.startsWith('HTTP/1.1 101') && text.includes('\r\n\r\n'))) { sock.destroy(); ok(text); }
  });
  sock.on('error', () => ok(data.toString('latin1')));
  sock.on('close', () => ok(data.toString('latin1')));
  setTimeout(() => { sock.destroy(); ok(data.toString('latin1')); }, 5000);
});
const target = `127.0.0.1:${BOARD}`;
let ws = await wsThrough(SITE, `/relay/${target}?key=${TOKEN}`);
check('/relay: with ?key=<code>, the allowed site reaches the board (101, then bytes both ways)', ws.startsWith('HTTP/1.1 101') && ws.endsWith('ping-bytes'), ws.slice(0, 120));
ws = await wsThrough(SITE, `/relay/${target}`);
check('/relay: without the code, refused (401)', ws.startsWith('HTTP/1.1 401'), ws.slice(0, 80));
ws = await wsThrough('https://evil.example', `/relay/${target}?key=${TOKEN}`);
check('/relay: another site, refused (403)', ws.startsWith('HTTP/1.1 403'), ws.slice(0, 80));
check('/relay: its log lines say "relay:"', await waitFor(main.out, /\] relay: http:\/\/localhost:8199 → 127\.0\.0\.1:/, 2000), main.out.text.slice(-300));

// Remote Machines' SSH bridge, under /ssh
const health = async (origin, port = PORT) => (await fetch(`http://localhost:${port}/ssh/health`, { headers: origin ? { origin } : {} })).json();
let hl = await health(SITE);
check('/ssh: /health says workspace-ssh, with a token (the one code)', hl.ok === true && hl.bridge === 'workspace-ssh' && /^\d+\.\d+\.\d+$/.test(hl.version) && hl.token === true, JSON.stringify(hl));
check('/ssh: the site given is allowed, others aren\'t', hl.originAllowed === true && (await health('https://evil.example')).originAllowed === false);
const sshLogin = (bridgeToken) => new Promise((ok) => {
  const w = new WebSocket(`ws://localhost:${PORT}/ssh/rpc`, { headers: { origin: SITE } });
  const out = [];
  w.onopen = () => w.send(JSON.stringify({ type: 'ssh', host: '127.0.0.1', port: 1, username: 'x', password: 'y', ...(bridgeToken ? { bridgeToken } : {}) }));
  w.onmessage = (ev) => { out.push(String(ev.data)); };
  w.onclose = () => ok(out.join('\n'));
  w.onerror = () => {};
  setTimeout(() => { try { w.close(); } catch (_) { /* gone */ } ok(out.join('\n')); }, 4000);
});
let login = await sshLogin(null);
check('/ssh: a login without the code is refused (bridge-token)', /bridge-token/.test(login), login.slice(0, 200));
login = await sshLogin(TOKEN);
check('/ssh: with the code it goes on to SSH (then fails to reach port 1)', !/bridge-token/.test(login) && login.length > 0, login.slice(0, 200));

// A second copy on the same port
const second = start(['--origin', SITE, '--port', String(PORT)]);
const code2 = await second.exited;
check('a second copy on the same port fails clearly (exit 1)', code2 === 1 && new RegExp(`Port ${PORT} is in use`).test(second.out.text), second.out.text);

main.child.kill('SIGINT');
check('Ctrl-C stops it (exit 0)', (await main.exited) === 0);
main = start(['--origin', SITE]);
check('next time it keeps the same port and code (the apps stay paired)', await waitFor(main.out, /Paste this line/) && main.out.text.includes(`${BASE}#${TOKEN}`), main.out.text);
main.child.kill('SIGINT');
await main.exited;

// Without --origin, and --only / --skip
const Q = await freePort();
const QSTATE = join(WORK, 'proxy-q.json');
const bare = start(['--port', String(Q), '--state', QSTATE, '--skip', 'claude,ssh', '--relay-allow-loopback']);
check('--skip: only the others are listed', await waitFor(bare.out, /Paste this line/) && /  YouTube Player/.test(bare.out.text) && !/^  (Claude|Remote Machines) /m.test(bare.out.text), bare.out.text);
const qtoken = JSON.parse(readFileSync(QSTATE, 'utf8')).token;
res = await fetch(`http://127.0.0.1:${Q}/ytdl/v1/status`, { headers: { origin: 'https://any.example', authorization: `Bearer ${qtoken}` } });
check('without --origin, any site with the code may use /ytdl', res.status === 200);
res = await fetch(`http://127.0.0.1:${Q}/claude/v1/status`, { headers: { authorization: `Bearer ${qtoken}` } });
check('…and a skipped service isn\'t there (404)', res.status === 404);
bare.child.kill('SIGINT');
await bare.exited;

// Nothing in the background: `claude next` with nothing running starts nothing, says how to start
// wos-proxy and waits for it
const R = await freePort();
const RSTATE = join(WORK, 'proxy-r.json');
rmSync(RSTATE, { force: true });
const rArgs = ['--port', String(R), '--state', RSTATE];
r = spawnSync(process.execPath, [PROXY, 'claude', 'next', '--timeout', '2', ...rArgs], { env: ENV, encoding: 'utf8', timeout: 20000 });
const upR = () => fetch(`http://127.0.0.1:${R}/status`).then(() => 'up', () => 'down');
check('`claude next` with nothing running starts nothing (exit 3, the port stays free)', r.status === 3 && await upR() === 'down', `${r.status} ${r.stdout.slice(0, 300)}${r.stderr}`);
check('…says to start wos-proxy in a terminal, and how', /isn't running/.test(r.stdout) && /Ctrl\+C/.test(r.stdout) && r.stdout.includes(`wos-proxy.mjs --port ${R}`) && !/claude/.test(r.stdout.split('\n').find((l) => l.includes(`--port ${R}`)) || ''), r.stdout.slice(0, 500));
check('…and gives the agent its instructions', /The loop:/.test(r.stdout) && /still isn't running/.test(r.stdout), r.stdout.slice(-300));
r = spawnSync(process.execPath, [PROXY, 'claude', 'start', ...rArgs], { env: ENV, encoding: 'utf8', timeout: 20000 });
check('`claude start` inside wos-proxy starts nothing and names the command', r.status !== 0 && /in a terminal: node \S*wos-proxy\.mjs --port/.test(r.stderr + r.stdout) && await upR() === 'down', r.stdout + r.stderr);
const waiting = new Promise((ok) => {
  const c = spawn(process.execPath, [PROXY, 'claude', 'next', '--timeout', '25', ...rArgs], { env: ENV });
  children.push(c);
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { out += d; });
  c.on('exit', (code) => ok({ code, out }));
});
await sleep(1500);
const late = start(['--origin', SITE, ...rArgs]);
await waitFor(late.out, /Paste this line/);
const rtoken = JSON.parse(readFileSync(RSTATE, 'utf8')).token;
await sleep(1500);
res = await fetch(`http://127.0.0.1:${R}/claude/v1/requests`, { method: 'POST', headers: { origin: SITE, authorization: `Bearer ${rtoken}`, 'content-type': 'application/json' }, body: JSON.stringify({ chat: { id: 'c2', title: 'Late start' }, tools: [], messages: [{ role: 'user', content: 'sent after wos-proxy started' }] }) });
const w = await waiting;
check('…once the user starts wos-proxy, the waiting `claude next` gets the message', res.status === 201 && w.code === 0 && /isn't running/.test(w.out) && /running now/.test(w.out) && /sent after wos-proxy started/.test(w.out), w.out.slice(-400));
late.child.kill('SIGINT');
check('…and Ctrl-C in its terminal stops it', (await late.exited) === 0 && await upR() === 'down');

upstream.close();
board.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
