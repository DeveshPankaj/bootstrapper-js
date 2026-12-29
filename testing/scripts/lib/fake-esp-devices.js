// Fake ESP32 hardware for the ESP Workbench browser test (testing/scripts/test-esp-workbench.mjs).
// Injected with page.addInitScript({ path }); replaces navigator.serial in every frame.
//   - FakeDevice: an ESP32-C3 behind a CP2102 bridge, with 2 MB of flash.
//       ROM bootloader (after a classic DTR/RTS reset): SYNC, READ_REG / WRITE_REG (with an SPI
//       peripheral that answers RDID), GET_SECURITY_INFO, MEM_* (any stub upload; then "OHAI").
//       Flasher stub: CHANGE_BAUDRATE, ERASE_FLASH, FLASH_DEFL_* (zlib, DecompressionStream),
//       SPI_FLASH_MD5, READ_FLASH. Unknown commands get an OK.
//       Firmware (after a reset with GPIO0 high): MicroPython when the flash holds a MicroPython
//       image (or `firmware: 'micropython'`), ESP-SDR with `firmware: 'espsdr'`, else a blank chip.
//       MicroPython: friendly and raw REPL, raw-paste with flow control, the "# wb <op>" snippets
//       of upy.js on an in-memory file system, print("…") lines, `while True` until Ctrl-C;
//       lines sent while code runs are its stdin (answered "got …").
//       ESP-SDR: the line protocol of espsdr.js; payloads come from __fakeEsp.espsdrPayload. With
//       `sdrChip: 'S3'` it also sends without gaps (FOFS, IQS) in real time until a byte arrives, samples
//       from __fakeEsp.iqsSamples(n, rate, hz, index). As Chrome on a Mac loses bytes: __fakeEsp.iqsDrop = k
//       loses the next k frames whole, iqsLose = k a few bytes of each, sdrLose = k a few of a snapshot;
//       iqsEnd = true makes the board end the stream by itself, once.
//       `sdrUart: true`: the S3's other port, which refuses IQS.
//   - FakeRtl: an RTL-SDR whose samples come from __fakeEsp.rtlSamples(n, rate, hz), in real time and one
//     read after the other, however many are asked for at once (the test swaps it in through the
//     app's ctx.loadRtl).
//   - Wi-Fi boards (WebREPL): __fakeEsp.addWifiBoard({ host, port, password }) gives a MicroPython
//     FakeDevice that answers WebSocket connections to ws://host:port/ (or through the relay,
//     ws://127.0.0.1:<__fakeEsp.relay>/host:port). Like the real one: "Password: ", "WebREPL
//     connected" or "Access denied", one client at a time (a second is closed without a prompt, and
//     the connected one gets the board's "Concurrent WebREPL connection from (…) rejected" line, a
//     few characters per frame, wherever the board was; b.knock() sends it as if someone knocked),
//     text frames, a 260-byte input buffer (a bigger frame loses the rest: "webrepl overflow" in
//     the log), and a soft reset hangs up. Like a browser, a text frame from the board that isn't
//     UTF-8 fails the connection ("webrepl not utf-8"; an ESP32's raw-paste answer is one). Any other
//     WebREPL-shaped URL is refused, so the test never reaches the network.
//   - MicroPython's raw-paste answer is an ESP32's ("R\x01", window 128, then a first "\x01"), and it
//     knows upy.js's staging snippets (long code over WebREPL, in small execs).
// window.__fakeEsp: next (options for the next requestPort), devices, log, unplug(device), wifi,
// addWifiBoard, relay.
(() => {
  if (window.__fakeEsp) return;
  const enc = new TextEncoder(), dec = new TextDecoder(), strict = new TextDecoder('utf-8', { fatal: true });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
  const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (t) => { const s = atob(t); const o = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i); return o; };

  // ── MD5 (RFC 1321), for SPI_FLASH_MD5 and READ_FLASH ────────────────────────────────────────
  const K = new Int32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  function md5(data) {
    const n = data.length, padded = new Uint8Array(((n + 8) >> 6) * 64 + 64);
    padded.set(data); padded[n] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, (n * 8) >>> 0, true); dv.setUint32(padded.length - 4, Math.floor(n / 0x20000000), true);
    let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
    const M = new Int32Array(16);
    for (let off = 0; off < padded.length; off += 64) {
      for (let i = 0; i < 16; i++) M[i] = dv.getInt32(off + i * 4, true);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; } else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; } else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; } else { F = C ^ (B | ~D); g = (7 * i) & 15; }
        F = (F + A + K[i] + M[g]) | 0; A = D; D = C; C = B;
        const s = S[(i >> 4) * 4 + (i & 3)];
        B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    const out = new Uint8Array(16), ov = new DataView(out.buffer);
    ov.setInt32(0, a0, true); ov.setInt32(4, b0, true); ov.setInt32(8, c0, true); ov.setInt32(12, d0, true);
    return out;
  }
  let CRC = null;
  // Bytes with `k` of them missing from the middle.
  const without = (b, k) => { const out = new Uint8Array(b.length - k), at = Math.floor(b.length * 0.4); out.set(b.subarray(0, at)); out.set(b.subarray(at + k), at); return out; };
  const crc32 = (b) => {
    if (!CRC) { CRC = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[i] = c >>> 0; } }
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const slip = (payload) => {
    const out = [0xc0];
    for (const b of payload) { if (b === 0xc0) out.push(0xdb, 0xdc); else if (b === 0xdb) out.push(0xdb, 0xdd); else out.push(b); }
    out.push(0xc0);
    return new Uint8Array(out);
  };

  // ── The port ────────────────────────────────────────────────────────────────────────────────
  class FakePort extends EventTarget {
    constructor(device) { super(); this.device = device; this.isOpen = false; this._readable = null; this._writable = null; this.ctrl = null; this.pending = []; }
    getInfo() { return { usbVendorId: 0x10c4, usbProductId: 0xea60 }; }
    async open({ baudRate }) {
      if (this.device.unplugged) throw new DOMException('The device has been lost.', 'NetworkError');
      if (this.isOpen) throw new DOMException('The port is already open.', 'InvalidStateError');
      this.isOpen = true; this.baud = baudRate;
      window.__fakeEsp.log.push(`open ${baudRate}`);
    }
    get readable() {
      if (!this.isOpen) return null;
      if (!this._readable) {
        this._readable = new ReadableStream({
          start: (c) => { this.ctrl = c; for (const b of this.pending.splice(0)) c.enqueue(b); },
          cancel: () => { this.ctrl = null; this._readable = null; },
        });
      }
      return this._readable;
    }
    get writable() {
      if (!this.isOpen) return null;
      if (!this._writable) this._writable = new WritableStream({ write: (chunk) => { this.device.receive(new Uint8Array(chunk)); } });
      return this._writable;
    }
    async setSignals(s) { this.device.signals(s); }
    async close() {
      if (!this.isOpen) return;
      try { if (this.ctrl) this.ctrl.close(); } catch (_) { /* cancelled */ }
      this.ctrl = null; this._readable = null; this._writable = null; this.isOpen = false; this.pending = [];
      window.__fakeEsp.log.push('close');
    }
    emit(bytes) {
      if (!this.isOpen) return; // a closed port loses what the chip prints
      if (this.ctrl) { try { this.ctrl.enqueue(bytes); return; } catch (_) { /* closing */ } }
      this.pending.push(bytes);
    }
  }

  // ── The chip ────────────────────────────────────────────────────────────────────────────────
  const FLASH_SIZE = 2 << 20;
  const EFUSE_MAC = 0x60008800 + 0x044, SPI = 0x60002000;
  class FakeDevice {
    constructor(opts = {}) {
      this.opts = opts;
      this.port = new FakePort(this);
      this.flash = new Uint8Array(FLASH_SIZE).fill(0xff);
      this.firmware = opts.firmware || 'blank';
      this.mode = this.firmware; // 'rom' | 'stub' | 'micropython' | 'espsdr' | 'blank'
      this.regs = new Map([[EFUSE_MAC, 0x0b2b5512], [EFUSE_MAC + 4, 0x0000a0b7], [0x6000007c, 0x2008270]]);
      this.slipBuf = []; this.inFrame = false;
      this.dtr = false; this.rts = false;
      this.files = new Map([['/boot.py', enc.encode('# This file is executed on every boot\n')]]);
      this.dirs = new Set(['/']);
      this.line = ''; this.raw = false; this.paste = null; this.running = null;
      this.text = '';
      this.pasteWin = opts.pasteWin || 128;
      this.tap = null; // a WebREPL client also gets what the board prints (dupterm)
    }
    say(text) {
      const bytes = typeof text === 'string' ? enc.encode(text) : text;
      this.port.emit(bytes);
      if (this.tap) this.tap(bytes);
    }
    // ── Signals: EN follows RTS, GPIO0 follows DTR (the usual auto-reset circuit, simplified).
    signals(s) {
      const before = this.rts;
      if (s.dataTerminalReady !== undefined) this.dtr = s.dataTerminalReady;
      if (s.requestToSend !== undefined) this.rts = s.requestToSend;
      if (before && !this.rts) this.boot(this.dtr);
    }
    boot(download) {
      this.running = null; this.raw = false; this.paste = null; this.line = ''; this.text = ''; this.slipBuf = []; this.inFrame = false;
      window.__fakeEsp.log.push(download ? 'boot download' : 'boot firmware');
      if (download) {
        this.mode = 'rom';
        setTimeout(() => this.say('ESP-ROM:esp32c3-api1-20210207\r\nrst:0x1 (POWERON),boot:0x4 (DOWNLOAD(USB/UART0/1))\r\nwaiting for download\r\n'), 5);
        return;
      }
      const fw = this.detectFirmware();
      this.mode = fw;
      setTimeout(() => {
        this.say('ESP-ROM:esp32c3-api1-20210207\r\nrst:0x1 (POWERON),boot:0xc (SPI_FAST_FLASH_BOOT)\r\n');
        if (fw === 'micropython') this.say('MicroPython v1.29.0 on 2026-01-01; ESP32C3 module with ESP32-C3\r\nType "help()" for more information.\r\n>>> ');
        else if (fw === 'espsdr') this.say('esp-sdr ready\r\n');
        else this.say('invalid header: 0xffffffff\r\n');
      }, 400);
    }
    detectFirmware() {
      if (this.firmware === 'espsdr') return 'espsdr';
      if (this.flash[0] === 0xe9) {
        const needle = enc.encode('MicroPython');
        const f = this.flash, n = needle.length;
        outer: for (let i = 0; i < f.length - n; i++) {
          if (f[i] !== 0x4d) continue;
          for (let j = 1; j < n; j++) if (f[i + j] !== needle[j]) continue outer;
          return 'micropython';
        }
        return 'app';
      }
      return this.firmware === 'micropython' ? 'micropython' : 'blank';
    }
    receive(bytes) {
      if (this.mode === 'rom' || this.mode === 'stub') { this.slipIn(bytes); return; }
      if (this.mode === 'micropython') { this.replIn(bytes); return; }
      if (this.mode === 'espsdr') { this.sdrIn(bytes); return; }
      // A blank chip or an unknown app ignores input, but a SYNC starts the ROM (esptool's own reset may be skipped).
      if (bytes.includes(0xc0)) { this.mode = 'rom'; this.slipIn(bytes); }
    }

    // ── ROM bootloader and flasher stub ─────────────────────────────────────────────────────
    slipIn(bytes) {
      for (const b of bytes) {
        if (b === 0xc0) {
          if (this.inFrame && this.slipBuf.length) { const f = this.slipBuf; this.slipBuf = []; this.inFrame = false; this.unslip(f); continue; }
          this.inFrame = true; this.slipBuf = []; continue;
        }
        if (this.inFrame) this.slipBuf.push(b);
      }
    }
    unslip(raw) {
      const out = [];
      for (let i = 0; i < raw.length; i++) { if (raw[i] === 0xdb) { out.push(raw[i + 1] === 0xdc ? 0xc0 : 0xdb); i++; } else out.push(raw[i]); }
      const p = new Uint8Array(out);
      if (p.length < 8 || p[0] !== 0) return; // ACKs of READ_FLASH, noise
      this.command(p[1], p.subarray(8, 8 + (p[2] | (p[3] << 8)))).catch((e) => console.error('fake esp', e));
    }
    reply(op, val = 0, data = []) {
      const status = this.mode === 'stub' ? [0, 0] : [0, 0, 0, 0];
      const body = [...data, ...status];
      this.say(slip(new Uint8Array([1, op, body.length & 0xff, body.length >> 8, ...le32(val), ...body])));
    }
    async command(op, d) {
      const log = window.__fakeEsp.log;
      log.push(`cmd 0x${op.toString(16)}`);
      switch (op) {
        case 0x08: for (let i = 0; i < 8; i++) this.reply(op, this.mode === 'stub' ? 0 : 0x20120707); return; // SYNC
        case 0x0a: this.reply(op, this.regs.get(u32(d, 0)) || 0); return; // READ_REG
        case 0x09: { // WRITE_REG (one or more quads)
          for (let o = 0; o + 16 <= d.length; o += 16) {
            const addr = u32(d, o), value = u32(d, o + 4), mask = u32(d, o + 8);
            this.regs.set(addr, (((this.regs.get(addr) || 0) & ~mask) | (value & mask)) >>> 0);
            if (addr === SPI && (value & (1 << 18))) { // SPI_CMD_USR: run the command
              const cmd = (this.regs.get(SPI + 0x20) || 0) & 0xff;
              if (cmd === 0x9f) this.regs.set(SPI + 0x58, 0x1540ef); // RDID: Winbond, 2 MB
              this.regs.set(SPI, 0);
            }
          }
          this.reply(op); return;
        }
        case 0x14: this.reply(op, 0, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...le32(5), ...le32(0)]); return; // GET_SECURITY_INFO: chip id 5 (C3)
        case 0x05: case 0x07: this.reply(op); return; // MEM_BEGIN, MEM_DATA
        case 0x06: this.reply(op); await sleep(10); this.mode = 'stub'; this.say(slip(enc.encode('OHAI'))); return; // MEM_END
        case 0x0f: this.reply(op); return; // CHANGE_BAUDRATE (the host reopens the port)
        case 0xd0: await sleep(30); this.flash.fill(0xff); this.reply(op); return; // ERASE_FLASH
        case 0xd1: this.flash.fill(0xff, u32(d, 0), u32(d, 0) + u32(d, 4)); this.reply(op); return; // ERASE_REGION
        case 0x10: // FLASH_DEFL_BEGIN
          this.defl = { size: u32(d, 0), blocks: u32(d, 4), offset: u32(d, 12), parts: [], got: 0 };
          this.inflating = null;
          this.reply(op); return;
        case 0x11: { // FLASH_DEFL_DATA
          const len = u32(d, 0), seq = u32(d, 4), data = d.slice(16, 16 + len), z = this.defl;
          z.parts.push(data); z.got++;
          if (seq === z.blocks - 1 || z.got === z.blocks) {
            const blob = new Blob(z.parts), offset = z.offset;
            this.inflating = new Response(blob.stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer().then((buf) => {
              const out = new Uint8Array(buf);
              this.flash.set(out.subarray(0, Math.max(0, Math.min(out.length, FLASH_SIZE - offset))), offset);
              log.push(`wrote ${out.length} at 0x${offset.toString(16)}`);
            });
          }
          this.reply(op); return;
        }
        case 0x12: if (this.inflating) await this.inflating; this.reply(op); return; // FLASH_DEFL_END
        case 0x13: { // SPI_FLASH_MD5
          if (this.inflating) await this.inflating;
          const a = u32(d, 0), n = u32(d, 4), digest = md5(this.flash.subarray(a, a + n));
          this.reply(op, 0, this.mode === 'stub' ? [...digest] : [...enc.encode(Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join(''))]);
          return;
        }
        case 0xd2: { // READ_FLASH: OK, then the blocks, then the digest
          const a = u32(d, 0), n = u32(d, 4), bs = u32(d, 8) || 0x1000;
          this.reply(op);
          const data = this.flash.subarray(a, a + n);
          for (let o = 0; o < n; o += bs) {
            let frame = slip(data.subarray(o, Math.min(n, o + bs)));
            // window.__fakeEsp.dropReadAt = <flash address>: the block holding it loses its closing
            // 0xC0 once, as a byte lost on a real USB link did ("Invalid head of packet").
            const fe = window.__fakeEsp;
            if (fe.dropReadAt != null && fe.dropReadAt >= a + o && fe.dropReadAt < a + o + bs) { fe.dropReadAt = null; frame = frame.subarray(0, frame.length - 1); fe.log.push('dropped a byte'); }
            this.say(frame);
            if ((o / bs) % 32 === 31) await sleep(0);
          }
          this.say(slip(md5(data)));
          return;
        }
        default: this.reply(op);
      }
    }

    // ── MicroPython ─────────────────────────────────────────────────────────────────────────
    replIn(bytes) {
      for (const b of bytes) {
        const c = String.fromCharCode(b);
        if (this.paste) { this.pasteIn(b); continue; }
        if (this.running) { if (b === 3) this.running.stop = true; else this.stdinIn(c); continue; }
        if (b === 3) { this.line = ''; this.text = ''; this.say(this.raw ? '' : '\r\n>>> '); continue; }
        if (this.raw) {
          if (this.pasteReq === 2 && b === 1) { this.pasteReq = 0; this.paste = { win: this.pasteWin, got: 0, code: [] }; this.say(new Uint8Array([0x52, 0x01, this.pasteWin & 0xff, this.pasteWin >> 8, 0x01])); continue; }
          if (b === 1) continue;
          if (b === 2) { this.raw = false; this.say('\r\nMicroPython v1.29.0 on 2026-01-01; ESP32C3 module with ESP32-C3\r\nType "help()" for more information.\r\n>>> '); continue; }
          if (b === 5) { this.pasteReq = 1; continue; }
          if (this.pasteReq === 1 && c === 'A') { this.pasteReq = 2; continue; }
          this.pasteReq = 0;
          if (b === 4) {
            if (!this.text) { this.softReboot(); continue; }
            const code = dec.decode(Uint8Array.from(this.text, (ch) => ch.charCodeAt(0))); this.text = ''; // bytes, one per character
            this.say('OK');
            this.execute(code);
            continue;
          }
          this.text += c;
          continue;
        }
        if (b === 1) { this.raw = true; this.text = ''; this.say('\r\nraw REPL; CTRL-B to exit\r\n>'); continue; }
        if (b === 4) { this.softReboot(); continue; }
        if (b === 13) {
          const line = this.line; this.line = '';
          const m = /^print\((["'])(.*)\1\)$/.exec(line.trim());
          this.say(`\r\n${m ? `${m[2]}\r\n` : ''}>>> `);
          continue;
        }
        if (b === 127 || b === 8) { if (this.line) { this.line = this.line.slice(0, -1); this.say('\b \b'); } continue; }
        if (b >= 32) { this.line += c; this.say(c); }
      }
    }
    // What a running program reads from stdin: a line is logged ("stdin …") and answered
    // ("got …") when its carriage return comes, as a program calling input() would.
    stdinIn(c) {
      const r = this.running;
      if (c === '\r') { window.__fakeEsp.log.push(`stdin ${r.stdin || ''}`); this.say(`got ${r.stdin || ''}\r\n`); r.stdin = ''; } else r.stdin = (r.stdin || '') + c;
    }
    softReboot() {
      this.raw = false;
      this.say('\r\nMPY: soft reboot\r\nMicroPython v1.29.0 on 2026-01-01; ESP32C3 module with ESP32-C3\r\nType "help()" for more information.\r\n>>> ');
      if (this.onSoftReboot) this.onSoftReboot();
    }
    pasteIn(b) {
      const p = this.paste;
      if (b === 4) { this.paste = null; this.say(new Uint8Array([4])); this.execute(dec.decode(new Uint8Array(p.code))); return; }
      p.code.push(b); p.got++;
      if (p.got % p.win === 0) this.say(new Uint8Array([1]));
    }
    // upy.js's staging snippets (exact strings; upy.js STAGE): true when a piece was taken, the joined
    // code for the last one, else null.
    stage(code) {
      if (code === '_wb_s=[];_wb_p=lambda s:_wb_s.append(__import__("binascii").a2b_base64(s))') { this.staged = []; return true; }
      const m = /^_wb_p\("([A-Za-z0-9+/=]*)"\)$/.exec(code);
      if (m && this.staged) { this.staged.push(unb64(m[1])); return true; }
      if (code === 'exec(b"".join(globals().pop("_wb_s")),globals())' && this.staged) {
        const all = this.staged.reduce((a, b) => concat(a, b), new Uint8Array(0));
        this.staged = null;
        window.__fakeEsp.log.push(`staged ${all.length}`);
        return dec.decode(all);
      }
      return null;
    }
    async execute(code) {
      const st = this.stage(code);
      if (st === true) { this.say(new Uint8Array([4, 4])); this.say('>'); return; }
      if (typeof st === 'string') code = st;
      window.__fakeEsp.log.push(`exec ${code.split('\n')[0].slice(0, 60)}`);
      this.running = { stop: false };
      let out = '', err = '';
      try {
        const r = await this.run(code, (t) => this.say(t));
        out = r.out || ''; err = r.err || '';
      } catch (e) { err = `Traceback (most recent call last):\r\n  File "<stdin>", line 1\r\n${e.message}\r\n`; }
      this.running = null;
      this.say(out); this.say(new Uint8Array([4])); this.say(err); this.say(new Uint8Array([4])); this.say('>');
    }
    async run(code, stream) {
      const m = /^# wb ([a-z0-9-]+)(.*)$/m.exec(code.split('\n')[0]);
      const args = m ? JSON.parse(`[${m[2].trim().split(/(?<=")\s+(?=")/).join(',') || ''}]`) : [];
      const fsUsed = () => [...this.files.values()].reduce((s, f) => s + f.length, 0);
      const oserr = (n) => { throw new Error(`OSError: [Errno ${n}] ${n === 2 ? 'ENOENT' : 'EEXIST'}`); };
      if (m) {
        switch (m[1]) {
          case 'info': return { out: `${JSON.stringify({ machine: 'ESP32C3 module with ESP32-C3', release: '1.29.0', version: 'v1.29.0 on 2026-01-01', platform: 'esp32', fs: [1441792, 1441792 - fsUsed()] })}\r\n` };
          case 'list': {
            const root = args[0] || '/', r = [];
            const entries = [...[...this.dirs].filter((d) => d !== '/').map((d) => [d, 1, 0]), ...[...this.files].map(([p, f]) => [p, 0, f.length])];
            for (const e of entries.sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (root === '/' || e[0].startsWith(`${root.replace(/\/$/, '')}/`)) r.push(e);
            return { out: `${JSON.stringify(r)}\r\n` };
          }
          case 'read': {
            const f = this.files.get(args[0]);
            if (!f) oserr(2);
            let out = '';
            for (let i = 0; i < f.length; i += 768) out += `${b64(f.subarray(i, i + 768))}\r\n`;
            return { out };
          }
          case 'write-begin': {
            const dir = args[0].slice(0, args[0].lastIndexOf('/')) || '/';
            if (!this.dirs.has(dir)) oserr(2);
            // The pieces collect in path.wbpart (upy.js PART) until write-end puts it in place.
            this.writing = { path: args[0], tmp: `${args[0]}.wbpart`, data: new Uint8Array(0) };
            this.files.set(this.writing.tmp, this.writing.data);
            return { out: '' };
          }
          case 'write-chunk': {
            const b = /_wb_a\("([^"]*)"\)/.exec(code);
            this.writing.data = concat(this.writing.data, unb64(b[1]));
            this.files.set(this.writing.tmp, this.writing.data);
            return { out: '' };
          }
          case 'write-end': if (this.writing) { this.files.delete(this.writing.tmp); this.files.set(this.writing.path, this.writing.data); this.writing = null; } return { out: '' };
          case 'write-abort': this.files.delete(`${args[0]}.wbpart`); this.writing = null; return { out: '' };
          case 'sha256': {
            const f = this.files.get(args[0]);
            if (!f) return { out: 'null\r\n' };
            const h = new Uint8Array(await crypto.subtle.digest('SHA-256', f));
            return { out: `${JSON.stringify(Array.from(h, (x) => x.toString(16).padStart(2, '0')).join(''))}\r\n` };
          }
          case 'mkdir': { let p = ''; for (const part of args[0].split('/').filter(Boolean)) { p += `/${part}`; this.dirs.add(p); } return { out: '' }; }
          case 'remove': {
            const p = args[0];
            if (this.files.delete(p)) return { out: '' };
            if (!this.dirs.has(p)) oserr(2);
            for (const k of [...this.files.keys()]) if (k.startsWith(`${p}/`)) this.files.delete(k);
            for (const k of [...this.dirs]) if (k === p || k.startsWith(`${p}/`)) this.dirs.delete(k);
            return { out: '' };
          }
          case 'rename': {
            const [a, b] = args;
            if (this.files.has(a)) { this.files.set(b, this.files.get(a)); this.files.delete(a); return { out: '' }; }
            oserr(2);
            return { out: '' };
          }
          default: return { out: '' };
        }
      }
      if (code.startsWith('# ESP Workbench scanner')) return this.scan(code, stream);
      // User code: print("…") lines, `raise X("…")`, and `while True` (prints until Ctrl-C).
      if (/^\s*while True:/m.test(code)) {
        for (let i = 0; !this.running.stop && i < 2000; i++) { stream(`tick ${i}\r\n`); await sleep(50); }
        return { out: '', err: 'Traceback (most recent call last):\r\n  File "<stdin>", line 3, in <module>\r\nKeyboardInterrupt: \r\n' };
      }
      let out = '';
      for (const line of code.split('\n')) {
        const p = /^\s*print\((["'])(.*?)\1\)\s*$/.exec(line);
        if (p) out += `${p[2]}\r\n`;
        const r = /^\s*raise (\w+)\((["'])(.*?)\2\)/.exec(line);
        if (r) return { out, err: `Traceback (most recent call last):\r\n  File "<stdin>", line 2, in <module>\r\n${r[1]}: ${r[3]}\r\n` };
      }
      return { out };
    }

    // The Devices tab's scanner (scanner.js): what's in window.__fakeEsp.air, as the script prints
    // it, until Ctrl-C. Adverts every 60 ms in turn, Wi-Fi networks every 1.5 s (if the script
    // scans Wi-Fi), signals jittered by a few dB.
    async scan(code, stream) {
      const fe = window.__fakeEsp, wifi = !/if False:\n {4}try:\n {8}import network/.test(code);
      fe.log.push(`scan wifi=${wifi}`);
      stream('S 1\r\n');
      let i = 0, nextWifi = 0;
      for (let n = 0; !this.running.stop && n < 20000; n++) {
        const air = fe.air || [];
        const ble = air.filter((a) => a.kind === 'ble');
        if (ble.length) {
          const a = ble[i++ % ble.length], j = Math.round(Math.random() * 6 - 3);
          stream(`B ${a.random ? 1 : 0} ${a.addr.replace(/:/g, '')} ${a.adv || 0} ${a.rssi + j} ${a.data || '-'}\r\n`);
        }
        if (wifi && Date.now() >= nextWifi) {
          for (const w of air.filter((x) => x.kind === 'wifi')) stream(`W ${w.ssid ? Array.from(enc.encode(w.ssid), (x) => x.toString(16).padStart(2, '0')).join('') : '-'} ${w.bssid.replace(/:/g, '')} ${w.channel} ${w.rssi} ${w.security} ${w.hidden ? 1 : 0}\r\n`);
          nextWifi = Date.now() + 1500;
        }
        await sleep(60);
      }
      stream('E\r\n');
      return { out: '', err: 'Traceback (most recent call last):\r\n  File "<stdin>", line 40, in <module>\r\nKeyboardInterrupt: \r\n' };
    }

    // ── ESP-SDR ─────────────────────────────────────────────────────────────────────────────
    sdrIn(bytes) {
      if (this.sdr && this.sdr.stream) { this.sdr.stream.stop = true; return; } // any byte ends the stream
      this.text += dec.decode(bytes);
      let i;
      while ((i = this.text.indexOf('\n')) >= 0) {
        const line = this.text.slice(0, i).trim(); this.text = this.text.slice(i + 1);
        if (line) this.sdrCommand(line);
      }
    }
    sdrCommand(line) {
      const fe = window.__fakeEsp, say = (t) => this.say(`${t}\n`);
      fe.log.push(`sdr ${line}`);
      const [cmd, ...a] = line.split(/\s+/);
      this.sdr = this.sdr || { freq: 2426, gain: null, fofs: 0, nextFofs: 0 };
      const s3 = this.opts.sdrChip === 'S3', usb = !this.opts.sdrUart, range = s3 ? [100, 6000] : [2300, 2600], burst = s3 ? 16380 : 8190;
      // Replies as the ESP32-C3 esp-sdr firmware does (strings read from a real image): numbers are
      // read with "%u" / "%llu" and anything after them is refused with "ERR command".
      const uint = (t) => (/^\d+$/.test(t || '') && a.length === 1 ? Number(t) : null);
      switch (cmd) {
        case 'SYNC': return uint(a[0]) == null ? say('ERR command') : say(`SYNC ${a[0]}`);
        case 'INFO': return say(`${s3 ? 'S3' : 'C3'}SDR 6 burst ${burst}`);
        case 'CAPS': return say('CAPS VERSION GPIO SPEC SPECN SPECCAPS SPECSTAT DCT UARTBAUD RXLIMITS SERIALLEASE DUALSERIAL TUNEEXT RX40 RX16 LPFANA GAIN HWAGC IQ8');
        case 'VERSION?': return say(`VERSION {"revision":"3ab3b65bb62f2d9427ee33c2c3b627427e729294","build_date":"2026-11-16","build_timestamp":"2026-11-16T22:18:08Z","profile":"${s3 ? 'esp32s3' : 'esp32c3'}"}`);
        case 'RANGE?': return say(`RANGE ${range.join(' ')} 1`);
        case 'LIMITS?': return say('LIMITS {"gain":[0,100,1],"bandwidth":[14,62,1,0],"rates":[80000000,40000000,16000000],"bits":[8,10]}');
        case 'TRANSPORT?': return say(usb ? 'TRANSPORT USB 0' : 'TRANSPORT UART 2000000');
        case 'FREQ': { const f = uint(a[0]); if (f == null || f < range[0] || f > range[1]) return say('ERR command'); this.sdr.freq = f; this.sdr.fofs = this.sdr.nextFofs; return say('OK'); }
        // kHz on top of the next FREQ.
        case 'FOFS': if (!s3 || a.length !== 1 || !/^-?\d+$/.test(a[0])) return say('ERR command'); if (Math.abs(Number(a[0])) > 1000) return say('ERR args'); this.sdr.nextFofs = Number(a[0]); return say('OK');
        case 'IQS': {
          const [ms, by, bits, code, shift, mode] = a.map(Number);
          if (!s3) return say('ERR command');
          if (!usb) return say('ERR transport');
          if (a.length < 4 || a.some((x) => !/^\d+$/.test(x)) || by < 64 || by > 1024 || ![4, 8, 16].includes(bits)) return say('ERR args');
          if (![0, 1, 6].includes(code)) return say('ERR rate');
          say(`IQS 16000000 ${by} ${bits} ${shift || 0} ${mode || 0} ${this.sdr.freq}`);
          this.stream({ ms, by, bits, hz: (this.sdr.freq + (mode === 2 ? 4 : 0)) * 1e6 + this.sdr.fofs * 1e3 });
          return undefined;
        }
        case 'GAIN': return a[0] === 'HARDWARE' && a.length === 1 ? say('OK') : a[0] === 'MANUAL' && a.length === 2 && /^\d+$/.test(a[1]) ? say('OK') : say('ERR gain');
        case 'BANDWIDTH': return uint(a[0]) == null ? say('ERR command') : say('OK');
        case 'LPF': return a[0] === 'AUTO' || uint(a[0]) != null ? say('OK') : say('ERR command');
        case 'RELEASE': return say('OK');
        case 'CAP16': {
          const RATES = [80e6, 40e6, 20e6, 10e6, 8e6, 4e6, 16e6, 32e6, 10666667, 6.4e6];
          const rate = RATES[Number(a[1])];
          if (![80e6, 40e6, 16e6].includes(rate)) return say('ERR rate');
          const n = Math.min(burst, Number(a[0]) || burst);
          let payload = fe.espsdrPayload ? fe.espsdrPayload(n, rate, this.sdr.freq) : null;
          if (!payload) { payload = new Uint8Array(n * 2); for (let k = 0; k < payload.length; k++) payload[k] = (Math.random() * 6 - 3) & 0xff; }
          this.say(`DATA ${n} ${crc32(payload).toString(16)} ${Math.round((n / rate) * 1e6)}\n`);
          if (fe.sdrLose > 0) { fe.sdrLose--; payload = without(payload, 40); }
          this.say(payload);
          return undefined;
        }
        default: return say('ERR command');
      }
    }
    // The S3's stream: frames of up to 1024 bytes of samples, little endian, each with its CRC-32.
    async stream({ ms, by, bits, hz }) {
      const fe = window.__fakeEsp, me = { stop: false }, rate = 16e6 / by, n = bits === 16 ? 256 : bits === 8 ? 512 : 1024, t0 = performance.now(), lim = 2 ** (bits - 1);
      let number = 0, index = 0;
      this.sdr.stream = me;
      fe.log.push(`stream ${rate} ${hz}`);
      const q = (x) => Math.max(-lim, Math.min(lim - 1, Math.round(x * lim)));
      while (!me.stop && !fe.iqsEnd && (!ms || performance.now() - t0 < ms)) {
        for (const due = ((performance.now() - t0) / 1000) * rate; index + n <= due && !me.stop; index += n) {
          const iq = (fe.iqsSamples && fe.iqsSamples(n, rate, hz, index)) || Float32Array.from({ length: 2 * n }, () => (Math.random() - 0.5) * 0.04), size = (n * bits) / 4, f = new Uint8Array(28 + size), v = new DataView(f.buffer);
          f.set([73, 81, 83, 49]); v.setUint32(4, number++, true); v.setUint32(8, index, true); v.setUint16(16, n, true); f[18] = bits; v.setUint16(20, by, true);
          // Q is negated on the wire, as in the snapshots.
          for (let i = 0; i < n; i++) { const x = q(iq[2 * i]), y = q(-iq[2 * i + 1]); if (bits === 16) { v.setInt16(24 + 4 * i, x, true); v.setInt16(26 + 4 * i, y, true); } else if (bits === 8) { f[24 + 2 * i] = x & 255; f[25 + 2 * i] = y & 255; } else f[24 + i] = (x & 15) | ((y & 15) << 4); }
          v.setUint32(24 + size, crc32(f.subarray(0, 24 + size)), true);
          if (fe.iqsDrop > 0) { fe.iqsDrop--; continue; }
          if (fe.iqsLose > 0) { fe.iqsLose--; this.say(without(f, 3)); } else this.say(f);
        }
        await sleep(10);
      }
      this.sdr.stream = null;
      fe.iqsEnd = false;
      // As a real S3 ends it: status detail units pairs elapsed_us late_max work_max_cycles frames drops abandoned ffts stopped_by_host.
      this.say(`IQSEND 0 0 ${number} ${index * by} ${Math.round((performance.now() - t0) * 1000)} 0 0 ${number} 0 0 0 ${me.stop ? 1 : 0}\n`);
    }
  }

  // ── RTL-SDR ─────────────────────────────────────────────────────────────────────────────────
  class FakeRtl {
    constructor() { this.rate = 2048000; this.freq = 100e6; this.gain = null; this.closed = false; this.due = 0; this.busy = Promise.resolve(); }
    async setSampleRate(r) { this.rate = r; return r; }
    async setFrequencyCorrection() {}
    getFrequencyCorrection() { return 0; }
    async setGain(g) { this.gain = g; }
    getGain() { return this.gain; }
    async setCenterFrequency(f) { this.freq = f; window.__fakeEsp.log.push(`rtl freq ${f}`); return f; }
    async setDirectSamplingMethod() {}
    getDirectSamplingMethod() { return 0; }
    async enableBiasTee() {}
    isBiasTeeEnabled() { return false; }
    async resetBuffer() {}
    // Reads are answered in order, each when its samples would have come in.
    readSamples(n) { const p = this.busy.then(() => this.read(n)); this.busy = p.catch(() => {}); return p; }
    async read(n) {
      this.due = Math.max(performance.now() - 200, this.due) + (n / this.rate) * 1000;
      await sleep(Math.max(0, this.due - performance.now()));
      let data = window.__fakeEsp.rtlSamples ? window.__fakeEsp.rtlSamples(n, this.rate, this.freq) : null;
      if (!data) { data = new Uint8Array(n * 2); for (let i = 0; i < data.length; i++) data[i] = 127 + Math.round((Math.random() - 0.5) * 6); }
      return { frequency: this.freq, directSampling: false, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
    }
    async close() { this.closed = true; window.__fakeEsp.log.push('rtl close'); }
  }

  // ── WebREPL ─────────────────────────────────────────────────────────────────────────────────
  class FakeWebReplSocket extends EventTarget {
    constructor(url, board) {
      super();
      this.url = url; this.board = board; this.readyState = 0; this.binaryType = 'blob'; this.authed = false;
      this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
      window.__fakeEsp.log.push(`webrepl connect ${url}`);
      setTimeout(() => {
        if (!board || board.off || board.client) { // nothing there, or WebREPL is taken: closed without a prompt
          if (board && !board.off && board.client) board.knock();
          this.readyState = 3; this.fire(new Event('error')); this.fire(new CloseEvent('close', { code: 1006 })); return;
        }
        board.client = this; this.readyState = 1;
        this.fire(new Event('open'));
        this.emit('Password: ');
      }, 5);
    }
    fire(e) { const h = this[`on${e.type}`]; if (h) h.call(this, e); this.dispatchEvent(e); }
    emit(text) { if (this.readyState === 1) this.fire(new MessageEvent('message', { data: text })); }
    send(data) {
      if (this.readyState !== 1) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
      if (typeof data !== 'string') { window.__fakeEsp.log.push('webrepl binary frame'); return; }
      const b = this.board;
      if (!this.authed) {
        if (data === `${b.password}\r`) { this.authed = true; b.logins++; this.emit('\r\nWebREPL connected\r\n>>> '); } else { b.denied++; this.emit('\r\nAccess denied\r\n'); this.close(); }
        return;
      }
      b.frames.push(data);
      let bytes = enc.encode(data);
      if (bytes.length > 260) { window.__fakeEsp.log.push(`webrepl overflow ${bytes.length}`); bytes = bytes.subarray(0, 260); }
      b.device.receive(bytes);
    }
    // What a browser does with a text frame that isn't UTF-8: fail the connection (1007).
    fail() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      if (this.board && this.board.client === this) this.board.client = null;
      setTimeout(() => { this.fire(new Event('error')); this.fire(new CloseEvent('close', { code: 1007 })); }, 0);
    }
    close() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      if (this.board && this.board.client === this) this.board.client = null;
      window.__fakeEsp.log.push(`webrepl close ${this.url}`);
      setTimeout(() => this.fire(new CloseEvent('close', { code: 1000 })), 0);
    }
  }
  FakeWebReplSocket.CONNECTING = 0; FakeWebReplSocket.OPEN = 1; FakeWebReplSocket.CLOSING = 2; FakeWebReplSocket.CLOSED = 3;
  const RealWebSocket = window.WebSocket;
  // A WebREPL-shaped URL (ws://host:port/ or the relay's ws://127.0.0.1:N/host:port) goes to a fake
  // board, or is refused; anything else is a real WebSocket.
  const boardFor = (url) => {
    let m = /^ws:\/\/127\.0\.0\.1:(\d+)\/([0-9.]+):(\d+)$/.exec(url);
    if (m) return (window.__fakeEsp.relay === Number(m[1]) && window.__fakeEsp.wifi.find((b) => b.host === m[2] && b.port === Number(m[3]))) || 'refused';
    m = /^ws:\/\/([^/:]+):(\d+)\/$/.exec(url);
    if (!m) return null;
    return window.__fakeEsp.wifi.find((b) => b.host === m[1] && b.port === Number(m[2])) || 'refused';
  };
  function FakeWebSocket(url, protocols) {
    const b = boardFor(String(url));
    if (!b) return new RealWebSocket(url, protocols);
    return new FakeWebReplSocket(String(url), b === 'refused' ? null : b);
  }
  Object.assign(FakeWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  FakeWebSocket.prototype = RealWebSocket.prototype;
  window.WebSocket = FakeWebSocket;

  const listeners = { connect: new Set(), disconnect: new Set() };
  const fe = {
    next: { firmware: 'micropython' },
    // What a scanning board hears (Devices): AD structures as hex, built from [type, bytes] pairs.
    air: (() => {
      const hx = (a) => a.map((v) => v.toString(16).padStart(2, '0')).join('');
      const ad = (...parts) => hx([].concat(...parts.map(([t, b]) => [b.length + 1, t, ...b])));
      const str = (t) => Array.from(enc.encode(t));
      return [
        { kind: 'ble', addr: 'd4:3a:2c:11:22:33', random: true, adv: 3, rssi: -62, data: ad([0xff, [0x4c, 0x00, 0x12, 0x19, 0x90, ...Array.from({ length: 22 }, (_, k) => k + 1), 0x01, 0x00]]) }, // an AirTag away from its owner
        { kind: 'ble', addr: 'c1:22:33:44:55:66', random: true, adv: 3, rssi: -71, data: ad([0x01, [0x06]], [0xff, [0x4c, 0x00, 0x02, 0x15, 0xe2, 0xc5, 0x6d, 0xb5, 0xdf, 0xfb, 0x48, 0xd2, 0xb0, 0x60, 0xd0, 0xf5, 0xa7, 0x10, 0x96, 0xe0, 0x00, 0x01, 0x00, 0x2a, 0xc5]]) }, // an iBeacon
        { kind: 'ble', addr: 'e8:11:22:33:44:01', random: true, adv: 0, rssi: -58, data: ad([0x01, [0x06]], [0x16, [0xd2, 0xfc, 0x40, 0x01, 0x5d, 0x02, 0xca, 0x09, 0x03, 0xbf, 0x13]], [0x09, str('Kitchen')]) }, // a BTHome thermometer
        { kind: 'ble', addr: 'f2:00:00:00:00:07', random: true, adv: 0, rssi: -66, data: ad([0x01, [0x06]], [0x0a, [0x04]]) }, // a speaker's advert…
        { kind: 'ble', addr: 'f2:00:00:00:00:07', random: true, adv: 4, rssi: -66, data: ad([0x09, str('JBL Flip 6')]) }, // …and its scan response
        { kind: 'ble', addr: '5b:10:20:30:40:50', random: true, adv: 0, rssi: -49, data: ad([0x01, [0x1a]], [0xff, [0x4c, 0x00, 0x10, 0x05, 0x01, 0x18, 0x00, 0x00, 0x00]]) }, // an iPhone nearby
        { kind: 'ble', addr: 'e0:ab:cd:ef:01:23', random: true, adv: 0, rssi: -80, data: ad([0x01, [0x06]], [0x03, [0xed, 0xfe]], [0x16, [0xed, 0xfe, 0x02, 0x00]]) }, // a Tile
        { kind: 'wifi', ssid: 'HomeNet', bssid: '3c:22:fb:01:02:03', channel: 6, rssi: -45, security: 3 },
        { kind: 'wifi', ssid: 'iPhone', bssid: '3e:22:fb:0a:0b:0c', channel: 11, rssi: -70, security: 7 },
      ];
    })(),
    devices: [],
    log: [],
    espsdrPayload: null,
    iqsSamples: null, iqsDrop: 0, iqsLose: 0, sdrLose: 0, iqsEnd: false,
    rtlSamples: null,
    create(opts) { const d = new FakeDevice(opts || {}); if ((opts || {}).firmware === 'micropython') d.mode = 'micropython'; fe.devices.push(d); return d; },
    wifi: [],
    relay: 0, // the port a fake webrepl-relay.mjs listens on (0: none running)
    addWifiBoard({ host = '192.168.4.1', port = 8266, password = 'wbtest1' } = {}) {
      const device = new FakeDevice({ firmware: 'micropython' });
      device.mode = 'micropython';
      const b = { host, port, password, device, client: null, off: false, logins: 0, denied: 0, frames: [] };
      device.tap = (bytes) => {
        const c = b.client;
        if (!c || !c.authed) return;
        let text;
        try { text = strict.decode(bytes); } catch (_) { window.__fakeEsp.log.push('webrepl not utf-8'); c.fail(); return; }
        c.emit(text);
      };
      device.onSoftReboot = () => { const c = b.client; if (c) setTimeout(() => c.close(), 20); }; // a soft reset ends WebREPL
      b.hangUp = () => { if (b.client) b.client.close(); };
      // Someone else tried to connect: what webrepl.py prints to the connected client, frame by frame
      // as a real ESP32 sends it.
      b.knocks = 0;
      b.knock = (from = '192.168.4.2') => {
        const c = b.client;
        if (!c || !c.authed) return;
        b.knocks++;
        for (const t of ['\r\n', 'Concurrent WebREPL connection from', ' ', '(', "'", ...from.split(''), "'", ', ', '50129', ')', ' ', 'rejected', '\r\n']) c.emit(t);
      };
      fe.wifi.push(b);
      return b;
    },
    unplug(d) { d.unplugged = true; d.port.close(); for (const f of listeners.disconnect) f({ type: 'disconnect', target: d.port, port: d.port }); },
    RtlProvider: class { async get() { const r = new FakeRtl(); fe.rtl = r; return r; } },
    md5,
  };
  window.__fakeEsp = fe;
  const serial = {
    async requestPort() { const d = fe.create({ ...fe.next }); return d.port; },
    async getPorts() { return fe.devices.filter((d) => !d.unplugged).map((d) => d.port); },
    addEventListener(type, f) { if (listeners[type]) listeners[type].add(f); },
    removeEventListener(type, f) { if (listeners[type]) listeners[type].delete(f); },
  };
  try { Object.defineProperty(Navigator.prototype, 'serial', { configurable: true, get: () => serial }); } catch (_) { Object.defineProperty(navigator, 'serial', { configurable: true, value: serial }); }
  // The fake RTL-SDR needs no USB, but the app checks that WebUSB exists.
  if (!navigator.usb) { try { Object.defineProperty(Navigator.prototype, 'usb', { configurable: true, get: () => ({ getDevices: async () => [], requestDevice: async () => { throw new DOMException('No device selected.', 'NotFoundError'); } }) }); } catch (_) { /* read-only */ } }
})();
