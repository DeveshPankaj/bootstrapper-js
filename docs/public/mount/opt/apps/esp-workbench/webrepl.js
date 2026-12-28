// ESP Workbench: a MicroPython board's WebREPL (its REPL over Wi-Fi) as a port the serial Link can
// open, shaped like a Web Serial port: open() connects and logs in, readable is what the board
// prints, writable sends keys and code, close() hangs up. The Console and the MicroPython tab work
// over it (the raw REPL; see upy.js for why there's no raw-paste over WebREPL).
//   - Text frames only: WebREPL's binary frames are its own file protocol. A text frame is whole
//     UTF-8 characters both ways: a browser can't send one that ends inside a character, and it
//     drops the connection when the board sends one that isn't UTF-8. `textFrames` tells upy.js.
//   - A long write goes out in small pieces with a pause: the board keeps WebREPL input in a
//     260-byte buffer, and anything beyond it is lost. upy.js keeps each piece of code within it.
//   - An HTTPS page may not open ws:// to the local network (mixed content), only to this
//     computer: there it goes through webrepl-relay.mjs, which forwards to the board.
//   - The board turns a second client away by printing a line to its terminal, which is this
//     client's stream: "\r\nConcurrent WebREPL connection from ('192.168.4.2', 50129) rejected\r\n",
//     a few characters per frame, wherever the board was (a raw REPL reply included, where it broke
//     a write). The port takes those lines out and reports them (onNotice). NoticeFilter does it.
// Pure apart from WebSocket (WebSocketImpl in tests).

const enc = new TextEncoder();
const DEFAULTS = { host: '192.168.4.1', port: 8266, relayPort: 8267 };
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'i');
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const ipv4 = (host) => {
  const m = IPV4_RE.exec(host);
  if (!m) return null;
  const n = m.slice(1).map(Number);
  return n.every((x) => x <= 255) ? n : null;
};
const isLoopback = (host) => host === 'localhost' || (ipv4(host) || [])[0] === 127;
// What the relay forwards to: this computer's local networks only (10/8, 172.16/12, 192.168/16,
// 169.254/16), never the internet. The relay checks the same.
const isPrivate = (host) => {
  const n = ipv4(host);
  return !!n && (n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168) || (n[0] === 169 && n[1] === 254));
};

// { host, port } checked: a host name or IPv4 address (no scheme, path or user), a port 1–65535.
function checkTarget(t) {
  const host = String((t && t.host) || '').trim().toLowerCase();
  const port = Number(t && t.port);
  if (!host || host.length > 253 || !(HOST_RE.test(host) || ipv4(host))) throw new Error('The address is an IP address (192.168.4.1) or a host name, without http:// or a port.');
  if (IPV4_RE.test(host) && !ipv4(host)) throw new Error('That IP address has a number above 255.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port is a whole number from 1 to 65535.');
  return { host, port };
}

// An HTTPS page can reach ws:// on this computer only; anything else needs the relay.
const relayNeeded = (pageProtocol, host) => pageProtocol === 'https:' && !isLoopback(host);
// relay: webrepl-relay.mjs's port, or wos-proxy ({ port, key }: its relay is under /relay and wants its
// pairing code as ?key=…, since a browser WebSocket can't send headers).
const WOS_KEY = /^wos_[A-Za-z0-9_-]{20,64}$/;
const urlFor = ({ host, port, relay }) => (relay && typeof relay === 'object'
  ? `ws://127.0.0.1:${relay.port}/relay/${host}:${port}?key=${encodeURIComponent(relay.key)}`
  : relay ? `ws://127.0.0.1:${relay}/${host}:${port}` : `ws://${host}:${port}/`);

// WebREPL keeps at most 9 password characters (webrepl_setup asks for 4 to 9).
function checkPassword(p) {
  const s = String(p == null ? '' : p);
  if (!s) throw new Error('WebREPL needs its password.');
  if (s.length > 9) throw new Error('A WebREPL password has at most 9 characters.');
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error('The password has a control character.');
  return s;
}

// Splits text into pieces of at most `max` UTF-8 bytes without cutting a character.
function pieces(text, max) {
  const out = [];
  let cur = '', size = 0;
  for (const ch of text) {
    const n = enc.encode(ch).length;
    if (size + n > max && cur) { out.push(cur); cur = ''; size = 0; }
    cur += ch; size += n;
  }
  if (cur) out.push(cur);
  return out;
}

const PIECE = 128, PAUSE_MS = 25, LONG = 256;

// The board's line about a client it turned away (webrepl.py prints it from accept_conn).
const NOTICE = '\r\nConcurrent WebREPL connection from ';
const NOTICE_RE = /\r\nConcurrent WebREPL connection from \(([^)\r\n]{0,80})\) rejected\r\n/;
const NOTICE_END = ' rejected\r\n';
// Could `t` still grow into a notice?
function couldBeNotice(t) {
  if (t.length <= NOTICE.length) return NOTICE.startsWith(t);
  if (!t.startsWith(NOTICE)) return false;
  const m = /^\(([^)\r\n]{0,80})(\))?/.exec(t.slice(NOTICE.length));
  if (!m) return false;
  const rest = t.slice(NOTICE.length + m[0].length);
  return m[2] ? NOTICE_END.startsWith(rest) : !rest;
}
// "('192.168.4.2', 50129)" → "192.168.4.2"
const noticeFrom = (addr) => { const m = /'([^']*)'/.exec(addr); return m ? m[1] : addr; };

// Takes the notices out of the board's text as it streams in. push() returns what can go on now
// and keeps back a tail that may be the start of one; flush() gives that back when nothing more
// came (`wait` says how long to give it: a bare line end briefly, a notice under way longer).
class NoticeFilter {
  constructor(onNotice) { this.hold = ''; this.onNotice = onNotice || (() => {}); }
  push(text) {
    let s = this.hold + text;
    this.hold = '';
    for (let m = NOTICE_RE.exec(s); m; m = NOTICE_RE.exec(s)) {
      s = s.slice(0, m.index) + s.slice(m.index + m[0].length);
      this.onNotice(noticeFrom(m[1]));
    }
    const from = Math.max(0, s.length - (NOTICE.length + 100));
    for (let i = s.indexOf('\r', from); i >= 0; i = s.indexOf('\r', i + 1)) {
      if (couldBeNotice(s.slice(i))) { this.hold = s.slice(i); return s.slice(0, i); }
    }
    return s;
  }
  get wait() { return !this.hold ? 0 : this.hold.length > 2 ? 1000 : 150; }
  flush() { const s = this.hold; this.hold = ''; return s; }
}

class WebReplPort {
  constructor({ host, port = DEFAULTS.port, password, relay = 0, timeout = 8000, WebSocketImpl = null, onNotice = null } = {}) {
    const t = checkTarget({ host, port });
    this.host = t.host; this.portNo = t.port;
    this.password = checkPassword(password);
    this.relay = relay && typeof relay === 'object' ? { port: Number(relay.port), key: String(relay.key || '') } : relay ? Number(relay) : 0;
    const relayPort = typeof this.relay === 'object' ? this.relay.port : this.relay;
    if (this.relay && (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535)) throw new Error("The relay's port is a whole number from 1 to 65535.");
    if (typeof this.relay === 'object' && !WOS_KEY.test(this.relay.key)) throw new Error("wos-proxy's pairing code doesn't look right: paste the line it prints again.");
    if (this.relay && !isPrivate(this.host)) throw new Error('Through the relay, the address must be an IP address on your local network (192.168.…, 10.…, 172.16–31.…).');
    this.timeout = timeout;
    this.WS = WebSocketImpl;
    this.webrepl = `${this.host}:${this.portNo}`;
    this.textFrames = true;
    this.onNotice = onNotice; // (address) when the board turned another client away
    this.ws = null; this.readable = null; this.writable = null; this.ctrl = null;
  }

  getInfo() { return { webrepl: this.webrepl }; }
  get url() { return urlFor({ host: this.host, port: this.portNo, relay: this.relay }); }

  async open() {
    if (this.ws) throw new Error('WebREPL is already open.');
    const WS = this.WS || globalThis.WebSocket;
    let ws;
    try { ws = new WS(this.url); } catch (e) { throw new Error(`The browser didn't open ${this.url}: ${(e && e.message) || e}`); }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const dec = new TextDecoder();
    const text = (e) => (typeof e.data === 'string' ? e.data : dec.decode(new Uint8Array(e.data), { stream: true }));
    const greeting = await new Promise((resolve, reject) => {
      let got = '', asked = false, done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (err) { this.ws = null; try { ws.close(); } catch (_) { /* gone */ } reject(err); } else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error(asked ? 'WebREPL took the password but never answered.' : `No answer from WebREPL at ${this.webrepl}.`)), this.timeout);
      ws.onmessage = (e) => {
        got += text(e);
        if (got.length > 4096) got = got.slice(-4096);
        if (!asked && got.includes('Password: ')) { asked = true; ws.send(`${this.password}\r`); }
        const i = got.indexOf('WebREPL connected');
        if (i >= 0) finish(null, got.slice(i));
        else if (got.includes('Access denied')) finish(Object.assign(new Error('WebREPL refused the password.'), { code: 'denied' }));
      };
      ws.onerror = () => {}; // close follows with the reason
      ws.onclose = () => finish(Object.assign(new Error(asked ? 'WebREPL closed the connection.'
        : typeof this.relay === 'object' ? `wos-proxy on port ${this.relay.port} didn't connect to ${this.webrepl}. Is it running (with this pairing code), and is the board on?`
        : this.relay ? `The relay on port ${this.relay} didn't connect to ${this.webrepl}. Is webrepl-relay.mjs running, and is the board on?`
          : `No WebREPL at ${this.webrepl}: the board is off, on another network, busy, or someone else is connected (WebREPL takes one at a time).`), { code: asked ? 'closed' : 'unreachable' }));
    });
    this.readable = new ReadableStream({
      start: (c) => { this.ctrl = c; c.enqueue(enc.encode(`\r\n${greeting}`)); },
      cancel: () => this.hangUp(),
    });
    const put = (t) => { if (t && this.ctrl) { try { this.ctrl.enqueue(enc.encode(t)); } catch (_) { /* closing */ } } };
    const filter = new NoticeFilter((from) => { if (this.onNotice) { try { this.onNotice(from); } catch (_) { /* the listener's */ } } });
    let later = null;
    ws.onmessage = (e) => {
      clearTimeout(later);
      put(filter.push(text(e)));
      if (filter.wait) later = setTimeout(() => put(filter.flush()), filter.wait);
    };
    ws.onclose = () => { clearTimeout(later); put(filter.flush()); this.ended(); };
    const wdec = new TextDecoder();
    this.writable = new WritableStream({
      write: async (chunk) => {
        const s = wdec.decode(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), { stream: true });
        if (!s) return;
        const parts = enc.encode(s).length > LONG ? pieces(s, PIECE) : [s];
        for (let i = 0; i < parts.length; i++) {
          if (!this.ws || this.ws.readyState !== 1) throw new Error('WebREPL is closed.');
          this.ws.send(parts[i]);
          if (i < parts.length - 1) await new Promise((r) => setTimeout(r, PAUSE_MS));
        }
      },
    });
  }

  // The socket ended: the reader sees the end (readable goes first, so the Link stops reading).
  ended() {
    this.readable = null; this.writable = null; this.ws = null;
    const c = this.ctrl; this.ctrl = null;
    if (c) { try { c.close(); } catch (_) { /* cancelled */ } }
  }

  hangUp() { const ws = this.ws; this.ctrl = null; if (ws) { try { ws.close(); } catch (_) { /* gone */ } } }

  async close() { this.hangUp(); this.ended(); }
}

exports.WebReplPort = WebReplPort;
exports.DEFAULTS = DEFAULTS;
exports.checkTarget = checkTarget;
exports.checkPassword = checkPassword;
exports.isLoopback = isLoopback;
exports.isPrivate = isPrivate;
exports.relayNeeded = relayNeeded;
exports.urlFor = urlFor;
exports.pieces = pieces;
exports.NoticeFilter = NoticeFilter;
