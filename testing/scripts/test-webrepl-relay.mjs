// ESP Workbench's webrepl-relay.mjs (for HTTPS pages), against a fake WebREPL on 127.0.0.1 and,
// when given, a real board:
//   node testing/scripts/test-webrepl-relay.mjs [http://<ip>/#<key>]
// The fake matches header names case-sensitively, like MicroPython's webrepl.py, so it fails
// if the relay forwards them in Node's lower case. Checks: a page from another origin, a target
// on the internet or loopback, a bad path and a plain GET are refused; the allowed origin logs in.
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { openWebRepl } from './lib/webrepl-client.mjs';

const RELAY = 'docs/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs';
const ORIGIN = 'http://wb.test:8090';
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  — ${String(detail).slice(0, 300)}`}`); if (!ok) failures++; };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// A fake WebREPL: the handshake as webrepl.py does it, then "Password: ", then an echo REPL.
const fake = net.createServer((sock) => {
  let buf = Buffer.alloc(0), shaken = false, authed = false, pw = '';
  const send = (t) => { const d = Buffer.from(t); sock.write(Buffer.concat([Buffer.from([0x81, d.length]), d])); };
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!shaken) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const lines = buf.subarray(0, end).toString().split('\r\n').slice(1);
      const h = Object.fromEntries(lines.map((l) => { const i = l.indexOf(':'); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
      buf = buf.subarray(end + 4);
      if (!(h.Connection || '').includes('Upgrade') || h.Upgrade !== 'websocket' || !h['Sec-WebSocket-Key']) { sock.end('HTTP/1.0 200 OK\r\n\r\n<html>not a websocket</html>'); return; }
      const acc = crypto.createHash('sha1').update(`${h['Sec-WebSocket-Key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
      shaken = true;
      send('Password: ');
    }
    while (buf.length >= 6) {
      const len = buf[1] & 127, mask = buf.subarray(2, 6);
      if (buf.length < 6 + len) break;
      const text = Buffer.from(buf.subarray(6, 6 + len).map((b, i) => b ^ mask[i % 4])).toString();
      const op = buf[0] & 15;
      buf = buf.subarray(6 + len);
      if (op === 8) { sock.end(); return; }
      if (!authed) {
        pw += text;
        if (pw.endsWith('\r')) { if (pw === 'fake1\r') { authed = true; send('\r\nWebREPL connected\r\n>>> '); } else { send('\r\nAccess denied\r\n'); sock.end(); } }
      } else send(text.replace(/\r/g, '\r\n'));
    }
  });
  sock.on('error', () => {});
});
const fakePort = await new Promise((r) => fake.listen(0, '127.0.0.1', () => r(fake.address().port)));
const relayPort = await freePort();
const relay = spawn(process.execPath, [RELAY, ORIGIN, '--port', String(relayPort), '--allow-loopback'], { stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
relay.stdout.on('data', (d) => { log += d; });
relay.stderr.on('data', (d) => { log += d; });
await new Promise((r) => { const t = setInterval(() => { if (/webrepl-relay on/.test(log)) { clearInterval(t); r(); } }, 50); setTimeout(() => { clearInterval(t); r(); }, 4000); });
check('the relay starts on 127.0.0.1', /webrepl-relay on ws:\/\/127\.0\.0\.1:/.test(log), log);

const attempt = async (path, origin, password = 'fake1') => {
  try { const r = await openWebRepl('127.0.0.1', relayPort, password, { path, origin, timeout: 4000 }); return r; } catch (e) { return e; }
};
let r = await attempt(`/127.0.0.1:${fakePort}`, ORIGIN);
check('the allowed origin logs in through the relay (header names reach the board as browsers send them)', !(r instanceof Error), r && r.message);
if (!(r instanceof Error)) {
  r.send('hello\r');
  check('keys and output pass through', await r.waitFor(/hello\r\n/).then(() => true, () => false));
  await r.close();
}
r = await attempt(`/127.0.0.1:${fakePort}`, 'https://evil.example');
check('a page from another origin is refused', r instanceof Error && /403/.test(r.message), r && r.message);
r = await attempt(`/127.0.0.1:${fakePort}`, null);
check('no Origin is refused', r instanceof Error && /403/.test(r.message), r && r.message);
r = await attempt('/8.8.8.8:8266', ORIGIN);
check('a target on the internet is refused', r instanceof Error && /403/.test(r.message), r && r.message);
r = await attempt('/example.com:8266', ORIGIN);
check('a host name is refused (IPv4 on a local network only)', r instanceof Error && /400/.test(r.message), r && r.message);
r = await attempt(`/127.0.0.1:${fakePort}/../x`, ORIGIN);
check('a path with more in it is refused', r instanceof Error && /400/.test(r.message), r && r.message);
const plain = await fetch(`http://127.0.0.1:${relayPort}/192.168.1.1:80`).then((x) => x.text(), (e) => e.message);
check('a plain GET only gets the "running" note', /webrepl-relay is running/.test(plain), plain);
check('refusals are logged', (log.match(/refused/g) || []).length >= 5, log);

// Without --allow-loopback, loopback is refused too.
const relayPort2 = await freePort();
const relay2 = spawn(process.execPath, [RELAY, ORIGIN, '--port', String(relayPort2)], { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((res) => setTimeout(res, 600));
try { await openWebRepl('127.0.0.1', relayPort2, 'fake1', { path: `/127.0.0.1:${fakePort}`, origin: ORIGIN, timeout: 3000 }); check('loopback is refused without --allow-loopback', false); }
catch (e) { check('loopback is refused without --allow-loopback', /403/.test(e.message), e.message); }
relay2.kill();

if (process.argv[2]) {
  const u = new URL(process.argv[2]);
  try {
    const b = await openWebRepl('127.0.0.1', relayPort, decodeURIComponent(u.hash.slice(1)), { path: `/${u.hostname}:8266`, origin: ORIGIN });
    b.send('\x03');
    await b.waitFor(/>>> $/);
    b.send('print(6 * 7)\r');
    check(`a real board (${u.hostname}) answers through the relay`, await b.waitFor(/\r\n42\r\n>>> $/).then(() => true, () => false), b.text.slice(-200));
    await b.close();
  } catch (e) { check(`a real board (${u.hostname}) answers through the relay`, false, e.message); }
}

relay.kill();
fake.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
