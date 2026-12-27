// ESP Workbench: a MicroPython board over its REPL, the way mpremote drives it.
//   - The raw REPL (Ctrl-A) runs a block of code and returns its stdout and stderr; raw-paste mode
//     (Ctrl-E A Ctrl-A) streams long code with flow control, with a fallback to plain raw mode.
//   - File operations are small Python snippets. Each starts with a "# wb <op>" comment line, which
//     the board ignores and the tests' fake board reads to know what to emulate. The raw REPL runs
//     code in __main__, where main.py's program keeps its names (a server running in the background,
//     say), so a snippet's body runs inside a function (`snippet`) and leaves nothing behind; the
//     few names a write keeps between execs start with _wb_.
//   - Paths are board paths ("/main.py"); file contents travel as base64.
//   - Over WebREPL (a port with `textFrames`) there's no raw-paste: the board answers it with its
//     window size as raw bytes ("R\x01\x80\x00\x01" on an ESP32), and a browser drops a WebSocket
//     whose text frame isn't UTF-8. Plain raw mode has no flow control and the board keeps WebREPL
//     input in a 260-byte buffer, so code goes in one piece of at most STAGE.small bytes. Longer code
//     is staged: pieces of it, each its own small exec, collect in a list on the board, and a last
//     exec runs them joined (in __main__'s globals, as the raw REPL would).
// Uses a Link (serial.js) the caller has claimed.

const CTRL = { A: '\x01', B: '\x02', C: '\x03', D: '\x04', E: '\x05' };
const dec = new TextDecoder();
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// "# wb <op>" head, then the body inside def _wb(), called and deleted.
const snippet = (head, body) => `${head}\ndef _wb():\n${body.replace(/^(?=.)/gm, '    ')}_wb()\ndel _wb\n`;
const pyStr = (s) => JSON.stringify(String(s)); // a JSON string is a valid Python string literal
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
// The staging snippets (the tests' fake boards know them by these exact strings).
const STAGE = {
  small: 240, // bytes sent in one piece over WebREPL
  pieceBytes: 168, // source bytes per staged piece: 224 base64 characters
  init: '_wb_s=[];_wb_p=lambda s:_wb_s.append(__import__("binascii").a2b_base64(s))',
  piece: (b) => `_wb_p("${b}")`,
  run: 'exec(b"".join(globals().pop("_wb_s")),globals())',
};
// A write's pieces collect in path + PART until it's whole (see write).
const PART = '.wbpart';
const unb64 = (text) => { const s = atob(text.replace(/\s+/g, '')); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };

class MicroPython {
  constructor(link, { onOutput } = {}) {
    this.link = link;
    this.onOutput = onOutput || (() => {});
    this.raw = false;
    this.pasteOk = null; // unknown until tried
  }

  get textFrames() { return !!(this.link.port && this.link.port.textFrames); }

  // Stops whatever runs and waits for a prompt.
  async interrupt() {
    this.link.flush();
    await this.link.write(`\r${CTRL.C}${CTRL.C}`);
    await sleep(80);
  }

  async enterRaw() {
    await this.interrupt();
    for (let attempt = 0; attempt < 3; attempt++) {
      this.link.flush();
      await this.link.write(`\r${CTRL.A}`);
      try { await this.link.readUntil('raw REPL; CTRL-B to exit\r\n>', 1500); this.raw = true; return; } catch (e) { await this.interrupt(); }
    }
    throw new Error('No MicroPython REPL answered. Is MicroPython installed, and is nothing else using the port?');
  }

  async exitRaw() {
    if (!this.raw) return;
    this.raw = false;
    try { await this.link.write(`\r${CTRL.B}`); await this.link.readUntil('>>> ', 1000); } catch (_) { /* a friendly prompt may come later */ }
  }

  // Sends `code` in raw-paste mode, or plain raw mode on firmware without it (and over WebREPL).
  async send(code) {
    const data = enc.encode(code);
    // Over WebREPL a piece can't end inside a UTF-8 character (a text frame is whole characters).
    const textFrames = this.textFrames;
    const cut = (i, n) => { if (textFrames) while (i + n < data.length && (data[i + n] & 0xc0) === 0x80) n++; return n; };
    if (textFrames) this.pasteOk = false;
    if (this.pasteOk !== false) {
      await this.link.write(`${CTRL.E}A${CTRL.A}`);
      const r = await this.link.readBytes(2, 1000);
      if (r[0] === 0x52 && r[1] === 0x01) {
        const w = await this.link.readBytes(2, 1000);
        const win = w[0] | (w[1] << 8);
        let credit = win;
        for (let i = 0; i < data.length;) {
          while (credit <= 0) {
            const c = await this.link.readBytes(1, 3000);
            if (c[0] === 0x01) credit += win;
            else if (c[0] === 0x04) throw new Error('The board stopped the upload.');
          }
          const n = Math.min(credit, data.length - i);
          await this.link.write(data.subarray(i, i + n));
          i += n; credit -= n;
        }
        await this.link.write(CTRL.D);
        // The board acknowledges the end of the code with Ctrl-D (window credits may come first).
        for (;;) { const c = await this.link.readBytes(1, 5000); if (c[0] === 0x04) break; }
        this.pasteOk = true;
        return;
      }
      // "R\x00": raw-paste isn't supported; the board waits for plain raw input.
      this.pasteOk = false;
      if (!(r[0] === 0x52 && r[1] === 0x00)) {
        // Older firmware echoes the bytes as raw input: start again.
        await this.enterRaw();
      }
    }
    for (let i = 0; i < data.length;) { const n = cut(i, Math.min(256, data.length - i)); await this.link.write(data.subarray(i, i + n)); i += n; await sleep(5); }
    await this.link.write(CTRL.D);
    const ok = await this.link.readBytes(2, 3000);
    if (dec.decode(ok) !== 'OK') throw new Error(`The board didn't accept the code (${JSON.stringify(dec.decode(ok))}).`);
  }

  // Runs `code`: { out, err }. `stream` gets stdout as it arrives (for the Run console); the
  // traceback, if any, comes back whole in `err`.
  async exec(code, { timeout = 10000, stream = null } = {}) {
    if (!this.raw) await this.enterRaw();
    if (this.textFrames && enc.encode(code).length > STAGE.small) {
      const staged = await this.stage(code);
      if (staged.err) return staged;
      code = STAGE.run;
    }
    await this.send(code);
    const readPart = async (live) => {
      const parts = [];
      const until = Date.now() + timeout;
      for (;;) {
        let chunk;
        try { chunk = await this.link.take((b) => { const i = b.indexOf(4); return i >= 0 ? i + 1 : b.length; }, Math.max(1, until - Date.now()), 'output'); } catch (e) { throw e.timeout ? new Error('The board is still running the code (timed out).') : e; }
        const end = chunk[chunk.length - 1] === 4;
        const text = dec.decode(end ? chunk.subarray(0, chunk.length - 1) : chunk, { stream: !end });
        if (text) { parts.push(text); if (live) live(text); }
        if (end) return parts.join('');
      }
    };
    const out = await readPart(stream);
    const err = await readPart(null);
    await this.link.readUntil('>', 2000);
    return { out, err };
  }

  // Over WebREPL: puts long code on the board in small pieces (see the top). { err } if it failed.
  async stage(code) {
    const data = enc.encode(code);
    const parts = [STAGE.init];
    for (let i = 0; i < data.length; i += STAGE.pieceBytes) parts.push(STAGE.piece(b64(data.subarray(i, i + STAGE.pieceBytes))));
    for (const part of parts) {
      const r = await this.exec(part);
      if (r.err.trim()) return { out: r.out, err: r.err };
    }
    return { err: '' };
  }

  // exec, and an exception on the board becomes one here.
  async run(code, opts) {
    const r = await this.exec(code, opts);
    if (r.err.trim()) {
      const last = r.err.trim().split('\n').pop();
      const e = new Error(last || 'Error on the board');
      e.traceback = r.err;
      throw e;
    }
    return r.out;
  }

  async json(code, opts) {
    const out = await this.run(code, opts);
    const line = out.trim().split('\n').pop();
    try { return JSON.parse(line); } catch (_) { throw new Error(`Unexpected reply from the board: ${line.slice(0, 120)}`); }
  }

  // ── Operations ──────────────────────────────────────────────────────────────────────────
  info() {
    return this.json(snippet('# wb info', `import os, sys, json
u = os.uname()
try:
    s = os.statvfs('/')
    fs = [s[0] * s[2], s[0] * s[3]]
except Exception:
    fs = [0, 0]
print(json.dumps({'machine': u.machine, 'release': u.release, 'version': u.version, 'platform': sys.platform, 'fs': fs}))
`));
  }

  // Every file and folder under `path`: [[path, isDir, size]] (at most 2000).
  list(path = '/') {
    return this.json(snippet(`# wb list ${pyStr(path)}`, `import os, json
r = []
def walk(d):
    for e in os.ilistdir(d):
        if len(r) >= 2000:
            return
        p = (d.rstrip('/') + '/' + e[0]) if d != '/' else '/' + e[0]
        isdir = e[1] & 0x4000 != 0
        r.append([p, 1 if isdir else 0, e[3] if len(e) > 3 and not isdir else 0])
        if isdir:
            walk(p)
walk(${pyStr(path)})
print(json.dumps(r))
`), { timeout: 20000 });
  }

  async read(path) {
    const out = await this.run(snippet(`# wb read ${pyStr(path)}`, `import binascii
with open(${pyStr(path)}, 'rb') as f:
    while True:
        b = f.read(768)
        if not b:
            break
        print(binascii.b2a_base64(b).decode().strip())
`), { timeout: 60000 });
    return unb64(out);
  }

  // Writes `bytes` to `path` in 2 KB pieces (each a separate exec, so the board's heap stays small).
  // They go to path + PART, which takes the file's place once it's whole: a write cut short (a cable
  // pulled, the Wi-Fi link lost, a reply the Link couldn't read) leaves the old file as it was,
  // never the first pieces of the new one. A board that boots a cut-off main.py may not come back.
  async write(path, bytes, onProgress) {
    const tmp = path + PART;
    await this.run(`# wb write-begin ${pyStr(path)}
_wb_f = open(${pyStr(tmp)}, 'wb')
_wb_w = _wb_f.write
_wb_a = __import__('binascii').a2b_base64
`);
    try {
      for (let i = 0; i < bytes.length; i += 2048) {
        await this.run(`# wb write-chunk\n_wb_w(_wb_a(${pyStr(b64(bytes.subarray(i, i + 2048)))}))\n`);
        if (onProgress) onProgress(Math.min(bytes.length, i + 2048), bytes.length);
      }
    } catch (e) {
      // Best effort: the link may be what failed.
      try {
        await this.run(`# wb write-abort ${pyStr(path)}
try:
    _wb_f.close()
    del _wb_f, _wb_w, _wb_a
except Exception:
    pass
try:
    __import__('os').remove(${pyStr(tmp)})
except OSError:
    pass
`);
      } catch (_) { /* reported below */ }
      throw e;
    }
    // littlefs renames over a file; FAT wants it gone first.
    await this.run(`# wb write-end ${pyStr(path)}
_wb_f.close()
del _wb_f, _wb_w, _wb_a
try:
    __import__('os').rename(${pyStr(tmp)}, ${pyStr(path)})
except OSError:
    __import__('os').remove(${pyStr(path)})
    __import__('os').rename(${pyStr(tmp)}, ${pyStr(path)})
`);
  }

  // SHA-256 of a board file (hex), or null when it doesn't exist.
  async sha256(path) {
    const r = await this.json(snippet(`# wb sha256 ${pyStr(path)}`, `import json
try:
    import hashlib, binascii
    h = hashlib.sha256()
    with open(${pyStr(path)}, 'rb') as f:
        while True:
            b = f.read(1024)
            if not b:
                break
            h.update(b)
    print(json.dumps(binascii.hexlify(h.digest()).decode()))
except OSError:
    print(json.dumps(None))
`), { timeout: 30000 });
    return r;
  }

  mkdir(path) {
    return this.run(snippet(`# wb mkdir ${pyStr(path)}`, `import os
p = ''
for part in ${pyStr(path)}.strip('/').split('/'):
    p += '/' + part
    try:
        os.mkdir(p)
    except OSError:
        pass
`));
  }

  remove(path) {
    return this.run(snippet(`# wb remove ${pyStr(path)}`, `import os
def rm(p):
    if os.stat(p)[0] & 0x4000:
        for e in os.ilistdir(p):
            rm(p.rstrip('/') + '/' + e[0])
        os.rmdir(p)
    else:
        os.remove(p)
rm(${pyStr(path)})
`), { timeout: 20000 });
  }

  rename(from, to) { return this.run(`# wb rename ${pyStr(from)} ${pyStr(to)}\n__import__('os').rename(${pyStr(from)}, ${pyStr(to)})\n`); }

  // Soft reset: boot.py and main.py run again. Leaves the raw REPL.
  async softReset() {
    if (this.raw) { await this.exitRaw(); }
    await this.link.write(`\r${CTRL.C}${CTRL.C}${CTRL.D}`);
    this.raw = false;
  }
}

exports.MicroPython = MicroPython;
exports.STAGE = STAGE;
exports.PART = PART;
exports.snippet = snippet;
exports.b64 = b64;
exports.unb64 = unb64;
