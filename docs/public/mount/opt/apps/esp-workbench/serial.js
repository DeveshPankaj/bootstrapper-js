// ESP Workbench: one open serial port, shared by the Console, MicroPython and ESP-SDR.
//   - Link(port): open(baud), write(text | bytes), close(), setSignals, reset().
//   - By default every byte read goes to onData (the Console). claim(name) switches to a buffer
//     that readLine / readBytes / readUntil consume, until the returned release() is called: the
//     MicroPython tab and the ESP-SDR client talk through it while the Console waits.
//   - The Flash tab closes the link: esptool-js opens the port itself.
// Works with anything shaped like a Web Serial SerialPort (the tests hand it a fake one).

const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Link {
  constructor(port, { onData, onClose, onError } = {}) {
    this.port = port;
    this.onData = onData || (() => {});
    this.onClose = onClose || (() => {});
    this.onError = onError || (() => {});
    this.baud = 0;
    this.open_ = false;
    this.buf = new Uint8Array(0);
    this.owner = null;
    this.waiters = [];
    this.reader = null;
    this.loop = null;
  }

  get isOpen() { return this.open_; }

  async open(baud = 115200) {
    if (this.open_) { if (baud === this.baud) return; await this.close(); }
    await this.port.open({ baudRate: baud, bufferSize: 1 << 16 });
    this.baud = baud;
    this.open_ = true;
    this.loop = this.readLoop();
  }

  async readLoop() {
    while (this.open_ && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value && value.length) this.push(value);
        }
      } catch (e) {
        // A framing or buffer-overrun error leaves the port usable: carry on with a new reader.
        if (this.open_ && e && e.name !== 'NetworkError') { this.onError(e); continue; }
        if (this.open_) this.onError(e);
        break;
      } finally {
        try { this.reader.releaseLock(); } catch (_) { /* already released */ }
        this.reader = null;
      }
      if (!this.open_) break;
    }
    if (this.open_) { this.open_ = false; this.wake(); this.onClose(); }
  }

  push(bytes) {
    if (!this.owner) { this.onData(bytes); return; }
    const b = new Uint8Array(this.buf.length + bytes.length);
    b.set(this.buf, 0); b.set(bytes, this.buf.length);
    this.buf = b.length > (1 << 22) ? b.slice(b.length - (1 << 22)) : b;
    this.wake();
  }

  wake() { const w = this.waiters; this.waiters = []; for (const f of w) f(); }

  // Writes go out one after another (keys typed in the Console while a command is sent, say):
  // a second getWriter() while the first holds the lock would throw.
  write(data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    const run = async () => {
      if (!this.open_ || !this.port.writable) throw new Error('The serial port is closed.');
      const w = this.port.writable.getWriter();
      try { await w.write(bytes); } finally { w.releaseLock(); }
    };
    const p = (this.writing || Promise.resolve()).then(run, run);
    this.writing = p.catch(() => {});
    return p;
  }

  // Exclusive reading: bytes go to the buffer until release() is called.
  claim(name) {
    if (this.owner) throw new Error(`The port is busy (${this.owner}).`);
    this.owner = name;
    this.buf = new Uint8Array(0);
    return () => {
      if (this.owner !== name) return;
      this.owner = null;
      const rest = this.buf;
      this.buf = new Uint8Array(0);
      if (rest.length) this.onData(rest);
      this.wake();
    };
  }

  flush() { this.buf = new Uint8Array(0); }

  // Waits until test(buf) returns a length to take (> 0), or the timeout. With `idle` it also gives up
  // when part of it is there and nothing more has come for that many ms: bytes lost on the way never
  // come. That is counted in four waits, so a page held up for a moment isn't taken for silence.
  async take(test, timeout, what, idle = 0) {
    const until = Date.now() + timeout;
    for (let quiet = 0; ;) {
      const n = test(this.buf);
      if (n > 0) { const out = this.buf.slice(0, n); this.buf = this.buf.slice(n); return out; }
      if (!this.open_) throw new Error('The serial port closed.');
      const left = until - Date.now(), short = idle > 0 && this.buf.length > 0 && quiet >= 4;
      if (left <= 0 || short) { const e = new Error(short ? `Only ${this.buf.length} bytes came of ${what}` : `Timed out waiting for ${what}`); e.timeout = true; throw e; }
      quiet++;
      await new Promise((r) => { const t = setTimeout(r, Math.min(left, idle ? idle / 4 : 250)); this.waiters.push(() => { clearTimeout(t); quiet = 0; r(); }); });
    }
  }

  async readLine(timeout = 1000, idle = 0) {
    const line = await this.take((b) => { const i = b.indexOf(10); return i >= 0 ? i + 1 : 0; }, timeout, 'a line', idle);
    return new TextDecoder().decode(line).replace(/\r?\n$/, '');
  }

  readBytes(n, timeout = 1000, idle = 0) { return this.take((b) => (b.length >= n ? n : 0), timeout, `${n} bytes`, idle); }

  // Bytes up to and including `pattern` (a string or byte array).
  readUntil(pattern, timeout = 1000) {
    const p = typeof pattern === 'string' ? enc.encode(pattern) : pattern;
    return this.take((b) => {
      outer: for (let i = 0; i + p.length <= b.length; i++) {
        for (let j = 0; j < p.length; j++) if (b[i + j] !== p[j]) continue outer;
        return i + p.length;
      }
      return 0;
    }, timeout, JSON.stringify(new TextDecoder().decode(p)));
  }

  async setSignals(signals) { if (this.open_ && this.port.setSignals) await this.port.setSignals(signals); }

  // Restarts the board into its firmware: EN pulled low through RTS, GPIO0 left high.
  async reset() {
    await this.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(120);
    await this.setSignals({ dataTerminalReady: false, requestToSend: false });
  }

  async close() {
    if (!this.open_) return;
    this.open_ = false;
    this.wake();
    try { if (this.reader) await this.reader.cancel(); } catch (_) { /* gone */ }
    try { await this.loop; } catch (_) { /* ended */ }
    try { await this.port.close(); } catch (_) { /* already closed or unplugged */ }
    this.owner = null;
    this.buf = new Uint8Array(0);
  }
}

exports.Link = Link;
exports.sleep = sleep;
