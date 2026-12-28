// A stand-in for the workspace-ssh bridge (ts-playground's bridge/), for testing the Remote Machines
// app without SSH: the same /health answer and the same protocol on the /rpc WebSocket (login
// message, host-key questions, JSON-RPC, pushed events), over fake machines held in memory.
//
//   import { startFakeBridge } from './lib/fake-ssh-bridge.mjs';
//   const bridge = await startFakeBridge({ port: 7199 });   // bridge.url, bridge.machines, bridge.close()
//   node testing/scripts/lib/fake-ssh-bridge.mjs 7199       // standalone, to try the app by hand
//
// Machines (any user; the password is "secret", any private key works):
//   web.test   Linux with a home folder, /etc, /srv/site (text and an image), /var/log/archive (60 files),
//              LXD with containers
//   mac.test   macOS (no metrics, no LXD)
//   down.test  refuses the connection
// Every host asks to confirm its key the first time (fingerprint SHA256:fake-<host>).
// The WebSocket is written out here (RFC 6455, text frames only) so the test needs no package.
// preview.open (sites through a machine, for the Web Browser): served at http://<id>.localhost:<port>,
// passed on from here (no SSH) with the header x-fake-machine: <host>, and the framing headers removed.
import { createServer, request as httpRequest } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';

const VERSION = '1.3.0';
const fingerprintOf = (host) => `SHA256:fake-${host}`;

function makeDisk() {
  const now = Date.now();
  const disk = new Map();
  const dir = (p, ago = 0) => disk.set(p, { kind: 'dir', mtime: now - ago });
  const file = (p, data, ago = 0) => disk.set(p, { kind: 'file', data: Buffer.isBuffer(data) ? data : Buffer.from(data), mtime: now - ago });
  for (const d of ['/', '/home', '/home/demo', '/home/demo/projects', '/etc', '/srv', '/srv/site', '/srv/site/assets', '/var', '/var/log', '/tmp']) dir(d, 86400e3 * 3);
  file('/home/demo/notes.txt', 'Shopping list\n- milk\n- bread\n', 3600e3);
  file('/home/demo/.bashrc', 'export PS1="\\u@\\h:\\w\\$ "\n', 86400e3 * 40);
  file('/home/demo/report.csv', 'month,visits\nJan,120\nFeb,180\n', 86400e3 * 2);
  file('/home/demo/projects/app.py', 'print("hello from the server")\n', 7200e3);
  file('/home/demo/projects/README.md', '# App\n\nRun it with python3 app.py\n', 86400e3);
  file('/etc/hostname', 'web\n', 86400e3 * 300);
  file('/etc/os-release', 'NAME="Ubuntu"\nVERSION="24.04 LTS"\n', 86400e3 * 300);
  file('/srv/site/index.html', '<!doctype html><title>Site</title><h1>It works</h1>\n', 86400e3 * 5);
  file('/srv/site/assets/logo.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), 86400e3 * 5);
  file('/srv/site/backup.tar.gz', Buffer.alloc(2048, 7), 86400e3 * 9);
  // A long folder for scrolling, sorting and type-ahead: /var/log/archive/log-001.txt … log-060.txt.
  dir('/var/log/archive', 86400e3);
  for (let i = 1; i <= 60; i++) file(`/var/log/archive/log-${String(i).padStart(3, '0')}.txt`, 'x'.repeat(i * 37), 3600e3 * i);
  file('/var/log/syslog', Array.from({ length: 40 }, (_, i) => `Dec  9 10:${String(i).padStart(2, '0')}:00 web systemd[1]: tick ${i}`).join('\n') + '\n', 60e3);
  return disk;
}

function makeMachine(host) {
  return {
    host,
    disk: makeDisk(),
    os: host === 'mac.test' ? 'Darwin 24.1.0' : 'Linux 6.8.0-49-generic',
    containers: host === 'web.test' ? [
      { name: 'db', type: 'container', status: 'Running', project: 'default', ip: '10.10.0.12' },
      { name: 'cache', type: 'container', status: 'Running', project: 'default', ip: '10.10.0.13' },
      { name: 'build-vm', type: 'virtual-machine', status: 'Stopped', project: 'default', ip: '' },
    ] : null,
    procs: [
      { pid: 812, ppid: 1, user: 'postgres', cpu: 23.4, mem: 6.1, time: '02:11:40', command: 'postgres: checkpointer' },
      { pid: 1290, ppid: 1, user: 'www-data', cpu: 11.2, mem: 2.4, time: '01:02:03', command: 'nginx: worker process' },
      { pid: 2001, ppid: 1, user: 'demo', cpu: 7.9, mem: 3.3, time: '12:44', command: 'python3 app.py --port 8000' },
      { pid: 77, ppid: 1, user: 'root', cpu: 1.1, mem: 0.4, time: '5-02:10:00', command: '/lib/systemd/systemd-journald' },
    ],
    log: [],   // what the app asked for, for assertions
  };
}

// ── WebSocket (server side, text frames) ──
function wsAccept(req, socket, onMessage, onClose) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0), parts = [], closed = false;
  const frame = (opcode, payload) => {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    if (!closed) socket.write(Buffer.concat([head, payload]));
  };
  const conn = {
    send: (obj) => frame(1, Buffer.from(JSON.stringify(obj))),
    close: (code = 1000) => { if (closed) return; const b = Buffer.alloc(2); b.writeUInt16BE(code); frame(8, b); closed = true; socket.end(); },
  };
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, opcode = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      const need = at + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      const payload = Buffer.from(buf.subarray(at + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(need);
      if (opcode === 8) { conn.close(); return; }
      if (opcode === 9) { frame(10, payload); continue; }
      if (opcode === 1 || opcode === 0) {
        parts.push(payload);
        if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; try { onMessage(JSON.parse(text)); } catch (e) { console.error('[fake-bridge]', e); } }
      }
    }
  });
  socket.on('close', () => { closed = true; onClose(); });
  socket.on('error', () => {});
  return conn;
}

// ── One SSH session ──
const fakePreviews = { tickets: new Map(), port: 0 };
function session(conn, machine, login) {
  const root = posix.normalize(login.root || '/').replace(/(.)\/$/, '$1');
  const abs = (p) => posix.normalize(posix.join(root, String(p || '/'))).replace(/(.)\/+$/, '$1');
  const rel = (a) => (root === '/' ? a : a === root ? '/' : a.slice(root.length));
  const inside = (a) => root === '/' || a === root || a.startsWith(root + '/');
  const check = (p) => { const a = abs(p); if (!inside(a)) throw new Error('Outside the attached folder'); return a; };
  const disk = machine.disk;
  const node = (a) => { const n = disk.get(a); return n && { path: rel(a), name: a === root ? '/' : posix.basename(a), kind: n.kind, size: n.kind === 'file' ? n.data.length : 0, mtime: n.mtime, ctime: n.mtime }; };
  const children = (a) => [...disk.keys()].filter((k) => k !== a && posix.dirname(k) === a);
  const push = (event, data) => conn.send({ event, data });
  const terms = new Map(), execs = new Map();
  let seq = 0;
  const start = Date.now() - 60 * 5000;
  const samples = [];
  const sampleAt = (t, i) => ({ t, cpu: 18 + 14 * Math.sin(i / 5) + (i % 7), memUsed: 3.1e9 + 2e8 * Math.sin(i / 9), memTotal: 8e9, swapUsed: 1.2e8, swapTotal: 2e9, diskUsed: 41e9, diskTotal: 100e9, rx: 120e3 + 80e3 * Math.abs(Math.sin(i / 4)), tx: 40e3 + 30e3 * Math.abs(Math.cos(i / 6)), load: 0.8 + 0.3 * Math.sin(i / 8), cores: [30, 12, 55, 8].map((v, k) => Math.max(1, v + 10 * Math.sin((i + k) / 3))) });
  const growSamples = () => { while (!samples.length || samples[samples.length - 1].t + 5000 <= Date.now()) { const i = samples.length; samples.push(sampleAt(start + i * 5000, i)); } };

  const shellPrompt = () => `\x1b[32m${login.username}@${machine.host.split('.')[0]}\x1b[0m:\x1b[34m~\x1b[0m$ `;
  const runLine = (t, line) => {
    const [cmd, ...args] = line.trim().split(/\s+/);
    if (!cmd) return '';
    if (cmd === 'hostname') return machine.host.split('.')[0] + '\r\n';
    if (cmd === 'echo') return args.join(' ') + '\r\n';
    if (cmd === 'whoami') return login.username + '\r\n';
    if (cmd === 'pwd') return '/home/demo\r\n';
    if (cmd === 'ls') return children('/home/demo').map((k) => posix.basename(k)).join('  ') + '\r\n';
    if (cmd === 'exit') { setTimeout(() => { terms.delete(t.id); push('term.exit', { id: t.id, code: 0 }); }, 10); return 'logout\r\n'; }
    return `${cmd}: command not found\r\n`;
  };

  const lxcJson = () => JSON.stringify((machine.containers || []).map((c) => ({
    name: c.name, type: c.type, status: c.status, project: c.project, location: 'none',
    state: c.status === 'Running' && c.ip ? { network: { eth0: { addresses: [{ family: 'inet', scope: 'global', address: c.ip }] }, lo: { addresses: [{ family: 'inet', scope: 'local', address: '127.0.0.1' }] } } } : { network: {} },
  })));
  const execScript = (script) => {
    if (script.includes('@@CLI')) return machine.containers ? { stdout: '@@CLI lxc\n' } : { stdout: '' };
    if (/list --format json/.test(script)) return { stdout: lxcJson() };
    const act = /'lxc' (start|stop|restart) '([^']+)'/.exec(script);
    if (act) {
      const c = (machine.containers || []).find((x) => x.name === act[2]);
      if (!c) return { code: 1, stderr: `Error: Instance not found\n` };
      c.status = act[1] === 'stop' ? 'Stopped' : 'Running';
      return { stdout: '', delay: 400 };
    }
    return { stdout: '' };
  };

  const methods = {
    info: () => info,
    'fs.stat': (p) => node(check(p.path)) || null,
    'fs.list': (p) => {
      const a = check(p.path);
      const n = disk.get(a);
      if (!n) throw new Error(`No such file or directory: ${p.path}`);
      if (n.kind !== 'dir') throw new Error(`Not a directory: ${p.path}`);
      return children(a).map(node);
    },
    'fs.read': (p) => {
      const n = disk.get(check(p.path));
      if (!n || n.kind !== 'file') throw new Error(`No such file: ${p.path}`);
      try { return { encoding: 'utf8', data: new TextDecoder('utf-8', { fatal: true }).decode(n.data) }; }
      catch (_) { return { encoding: 'base64', data: n.data.toString('base64') }; }
    },
    'fs.readChunk': (p) => {
      const n = disk.get(check(p.path));
      return { data: n.data.subarray(p.offset, p.offset + p.length).toString('base64'), size: n.data.length };
    },
    'fs.write': (p) => {
      const a = check(p.path);
      if (!disk.has(posix.dirname(a))) throw new Error(`No such folder: ${posix.dirname(p.path)}`);
      const bytes = p.encoding === 'base64' ? Buffer.from(p.data, 'base64') : Buffer.from(p.data);
      const old = disk.get(a);
      disk.set(a, { kind: 'file', data: p.append && old ? Buffer.concat([old.data, bytes]) : bytes, mtime: Date.now() });
      return null;
    },
    'fs.mkdir': (p) => {
      let cur = '';
      for (const part of check(p.path).split('/').filter(Boolean)) { cur += '/' + part; if (!disk.has(cur)) disk.set(cur, { kind: 'dir', mtime: Date.now() }); }
      return null;
    },
    'fs.remove': (p) => {
      const a = check(p.path);
      if (a === root) throw new Error('Refusing to remove the attached folder');
      for (const k of [...disk.keys()]) if (k === a || k.startsWith(a + '/')) disk.delete(k);
      return null;
    },
    'fs.rmdir': (p) => { const a = check(p.path); if (children(a).length) throw new Error('Directory not empty'); disk.delete(a); return null; },
    'fs.rename': (p) => {
      const from = check(p.from), to = check(p.to);
      if (disk.has(to)) throw new Error(`${posix.basename(to)} already exists`);
      for (const k of [...disk.keys()]) if (k === from || k.startsWith(from + '/')) { disk.set(to + k.slice(from.length), disk.get(k)); disk.delete(k); }
      return null;
    },
    'fs.watch': () => ({ watching: true }),
    'term.open': (p) => {
      const id = 'term-' + ++seq;
      const t = { id, line: '', cols: p.cols, rows: p.rows, command: p.command || null };
      terms.set(id, t);
      setTimeout(() => push('term.data', { id, data: (t.command ? `\x1b[2m(${t.command.slice(0, 60)})\x1b[0m\r\n` : 'Welcome to Ubuntu 24.04 LTS\r\n\r\n') + shellPrompt() }), 30);
      return { id };
    },
    'term.write': (p) => {
      const t = terms.get(p.id);
      if (!t) throw new Error('No such terminal');
      for (const ch of String(p.data)) {
        if (ch === '\r') { const out = runLine(t, t.line); t.line = ''; push('term.data', { id: t.id, data: '\r\n' + out + (terms.has(t.id) ? shellPrompt() : '') }); }
        else if (ch === '\x7f') { if (t.line) { t.line = t.line.slice(0, -1); push('term.data', { id: t.id, data: '\b \b' }); } }
        else { t.line += ch; push('term.data', { id: t.id, data: ch }); }
      }
      return null;
    },
    'term.resize': (p) => { const t = terms.get(p.id); if (t) { t.cols = p.cols; t.rows = p.rows; } return null; },
    'term.close': (p) => { terms.delete(p.id); return null; },
    'exec.run': (p) => {
      const id = 'exec-' + ++seq;
      const r = execScript(String(p.script || ''));
      execs.set(id, r);
      setTimeout(() => {
        if (r.stdout) push('exec.output', { id, stream: 'stdout', data: r.stdout });
        if (r.stderr) push('exec.output', { id, stream: 'stderr', data: r.stderr });
        push('exec.exit', { id, code: r.code || 0, signal: null, sudoFailed: false });
      }, r.delay || 20);
      return { id };
    },
    'metrics.history': (p) => { if (!machine.os.startsWith('Linux')) return []; growSamples(); return samples.filter((s) => s.t > (typeof p.since === 'number' ? p.since : 0)); },
    'metrics.top': (p) => machine.procs.slice(0, p.limit || 10),
    'proc.kill': (p) => { machine.procs = machine.procs.filter((x) => x.pid !== p.pid); return null; },
    'preview.open': (p) => {
      const u = new URL(String(p.url));
      if (!/^https?:$/.test(u.protocol)) throw new Error('Only http:// and https:// addresses can be browsed');
      const id = randomBytes(16).toString('hex');
      fakePreviews.tickets.set(id, { target: u.origin, machine: machine.host });
      return { id, url: `http://${id}.localhost:${fakePreviews.port}/`, target: u.origin, path: `${u.pathname}${u.search}${u.hash}` };
    },
    'preview.configure': (p) => { if (!fakePreviews.tickets.has(p.id)) throw new Error('This preview has expired'); return p.options || {}; },
    'preview.close': (p) => { fakePreviews.tickets.delete(p.id); return null; },
  };
  const info = { hostname: machine.host.split('.')[0], os: machine.os, arch: 'x86_64', uptime: 86400 * 12, root, user: login.username, agent: 'ssh', pty: 'ssh', exec: null, via: 'ssh', address: `${login.username}@${machine.host}` };
  return {
    info,
    async dispatch(method, params) {
      machine.log.push({ method, params });
      const fn = methods[method];
      if (!fn) throw new Error(`Unknown method ${method}`);
      return fn(params || {});
    },
  };
}

export async function startFakeBridge({ port = 7199, version = VERSION } = {}) {
  const machines = { 'web.test': makeMachine('web.test'), 'mac.test': makeMachine('mac.test') };
  const logins = [];
  const sockets = new Set();
  fakePreviews.port = port;
  const server = createServer((req, res) => {
    const site = /^([a-f0-9]{32})\.localhost:\d+$/.exec(req.headers.host || '');
    if (site) {
      const t = fakePreviews.tickets.get(site[1]);
      if (!t) { res.statusCode = 404; res.end('This preview has expired'); return; }
      const up = httpRequest(t.target + req.url, { method: req.method, headers: { ...req.headers, host: new URL(t.target).host, 'x-fake-machine': t.machine } }, (r) => {
        const headers = { ...r.headers };
        delete headers['x-frame-options'];
        delete headers['content-security-policy'];
        res.writeHead(r.statusCode || 502, headers);
        r.pipe(res);
      });
      up.on('error', () => { res.statusCode = 502; res.end('bad gateway'); });
      req.pipe(up);
      return;
    }
    const origin = req.headers.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.url.startsWith('/health')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, bridge: 'workspace-ssh', version, token: false, sshAgent: false, originAllowed: true }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  server.on('upgrade', (req, socket) => {
    if (!req.url.startsWith('/rpc')) return socket.destroy();
    sockets.add(socket);
    let ses = null;
    const conn = wsAccept(req, socket, async (msg) => {
      if (msg.type === 'answers') return;
      if (!ses) {
        if (msg.type !== 'ssh') return conn.close(4401);
        const host = String(msg.host);
        logins.push({ host, username: msg.username, password: msg.password, hasKey: !!msg.privateKey, hostKey: msg.hostKey, root: msg.root });
        const fail = (error, message, extra = {}) => { conn.send({ type: 'error', error, message, ...extra }); conn.close(4403); };
        if (host === 'down.test') return fail('connect-failed', `connect ECONNREFUSED ${host}:${msg.port || 22}`);
        const machine = machines[host];
        if (!machine) return fail('connect-failed', `getaddrinfo ENOTFOUND ${host}`);
        if (msg.hostKey !== fingerprintOf(host)) {
          return msg.hostKey
            ? fail('host-key-changed', `The host key of ${host} changed`, { fingerprint: fingerprintOf(host), keyType: 'ssh-ed25519', trusted: msg.hostKey })
            : fail('host-key-unknown', `Unknown host key for ${host}`, { fingerprint: fingerprintOf(host), keyType: 'ssh-ed25519' });
        }
        if (!(msg.privateKey || msg.password === 'secret')) return fail('auth-failed', `Permission denied for ${msg.username}@${host}`);
        ses = session(conn, machine, msg);
        conn.send({ type: 'ready', info: ses.info });
        return;
      }
      const { id, method, params } = msg;
      try { conn.send({ id, result: (await ses.dispatch(String(method), params)) ?? null }); }
      catch (e) { conn.send({ id, error: e.message }); }
    }, () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return {
    url: `http://localhost:${port}`,
    machines,
    logins,
    /** Drops every open connection (the app reconnects). */
    dropAll() { for (const s of sockets) s.destroy(); },
    close() { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] || 7199);
  const b = await startFakeBridge({ port });
  console.log(`fake SSH bridge on ${b.url} (machines: web.test, mac.test, down.test; password "secret")`);
}
