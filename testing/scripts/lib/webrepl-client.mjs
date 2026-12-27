// A small WebREPL client for tests: login, send keys, wait for output.
//   const r = await openWebRepl('192.168.1.20', 8266, 'secret');
//   r.send('print(1+1)\r'); await r.waitFor(/\r\n2\r\n>>> $/);
//   r.text is everything printed since login; waitFor(re, ms, from) looks only at r.text.slice(from).
//   r.close().
// It speaks WebSocket over a plain TCP socket: MicroPython's WebREPL matches header names
// case-sensitively ("Sec-WebSocket-Key"), and Node's built-in WebSocket sends them in lower case,
// which the board answers with its HTML page instead of a WebSocket.
import net from 'node:net';
import crypto from 'node:crypto';

export function frame(text, opcode = 1) {
  const data = Buffer.from(text, 'utf8'), mask = crypto.randomBytes(4);
  const head = data.length < 126 ? Buffer.from([0x80 | opcode, 0x80 | data.length])
    : Buffer.from([0x80 | opcode, 0x80 | 126, data.length >> 8, data.length & 255]);
  const body = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) body[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([head, mask, body]);
}

// Options: path (a relay's /<ip>:<port>), origin (an Origin header, as a browser sends).
export async function openWebRepl(host, port, password, { timeout = 8000, path = '/', origin = null } = {}) {
  const sock = net.connect({ host, port });
  const dec = new TextDecoder();
  // payloads: every frame after the login, { op, bytes } (op 1 text, 2 binary), for byte-level checks.
  const r = { sock, text: '', closed: false, waiters: new Set(), payloads: [] };
  const wake = () => { for (const w of [...r.waiters]) w(); };
  let buf = Buffer.alloc(0), shaken = false, login = '';
  const key = crypto.randomBytes(16).toString('base64');
  sock.on('connect', () => sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\n${origin ? `Origin: ${origin}\r\n` : ''}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
  const onText = (t) => {
    if (login !== null) {
      login += t;
      if (login.includes('Password: ') && !r.asked) { r.asked = true; sock.write(frame(`${password}\r`)); }
      const i = login.indexOf('WebREPL connected');
      if (i >= 0) { r.text = login.slice(i); login = null; }
      else if (login.includes('Access denied')) r.denied = true;
    } else r.text += t;
  };
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!shaken) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('latin1');
      if (!/^HTTP\/1\.1 101/.test(head)) { r.refused = head.split('\r\n')[0]; sock.destroy(); return; }
      const want = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (!head.includes(want)) { r.refused = 'bad Sec-WebSocket-Accept'; sock.destroy(); return; }
      shaken = true;
      buf = buf.subarray(end + 4);
    }
    for (;;) {
      if (buf.length < 2) break;
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) break;
      const op = buf[0] & 15, payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      if (op === 8) { sock.end(); break; }
      if (op === 1 || op === 2 || op === 0) { if (login === null) r.payloads.push({ op, bytes: Buffer.from(payload) }); onText(dec.decode(payload, { stream: true })); }
    }
    wake();
  });
  sock.on('close', () => { r.closed = true; wake(); });
  sock.on('error', (e) => { r.error = e; });
  r.waitFor = (re, ms = timeout, from = 0) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    let timer;
    const check = () => {
      const m = r.text.slice(from).match(re);
      if (m) { r.waiters.delete(check); clearTimeout(timer); resolve(m); return; }
      if (r.closed || Date.now() - t0 >= ms) { r.waiters.delete(check); clearTimeout(timer); reject(new Error(`WebREPL: no ${re} (${r.closed ? 'closed' : 'timed out'}); got ${JSON.stringify(r.text.slice(-300))}`)); }
    };
    timer = setTimeout(check, ms + 10);
    r.waiters.add(check);
    check();
  });
  r.send = (s) => sock.write(frame(s));
  r.close = () => new Promise((resolve) => { if (r.closed) return resolve(); sock.once('close', resolve); try { sock.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0])); } catch (_) { /* gone */ } sock.end(); setTimeout(() => { sock.destroy(); resolve(); }, 1000); });
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    let timer;
    const check = () => {
      if (login === null) { r.waiters.delete(check); clearTimeout(timer); resolve(); }
      else if (r.denied || r.closed || Date.now() - t0 >= timeout) {
        r.waiters.delete(check); clearTimeout(timer);
        reject(new Error(r.denied ? 'WebREPL refused the password' : r.refused ? `No WebSocket (${r.refused})` : r.asked ? 'WebREPL closed during login' : r.error ? `Can't reach WebREPL: ${r.error.message}` : 'No WebREPL login prompt (busy, or another client is connected)'));
      }
    };
    timer = setTimeout(check, timeout + 10);
    r.waiters.add(check);
  });
  return r;
}
