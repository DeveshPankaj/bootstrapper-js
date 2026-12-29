// ESP Workbench: the ESP-SDR protocol (an ESP32 flashed with ESPARGOS' esp-sdr firmware turns its
// Wi-Fi radio into an I/Q receiver near 2.4 GHz, and 5 GHz on a C5). Written from the published
// protocol description (github.com/ESPARGOS/esp-sdr, docs/protocol.md), not from its viewer.
//   - Commands are ASCII lines; each gets one reply line, and errors start with ERR.
//   - A capture (CAP16 / CAP20) answers "DATA <n> <crc32 hex> <µs>" and then n I/Q pairs packed as
//     8-bit or 10-bit two's complement; the CRC32 (zlib) covers the payload. Q is negated on the
//     wire. A capture that came damaged is taken again after a SYNC (see EspSdr.capture).
//   - An ESP32-S3 on its own USB port can also send without gaps (IQS), a narrow slice: 250 kS/s
//     at most. startStream / readStream / stopStream, and IqsParser for the frames.
//   - Bytes get lost although the board sends them all: Chrome on a Mac opens a port in a way that lets
//     only 1024 bytes wait (macOS drops the rest), so whenever it reads about a millisecond late, some
//     are gone. No page can change that. Hence short waits, whole snapshots or none, and radio.js bridging
//     what is missing from the stream.
//   - Pure parts (parsers, CRC, I/Q decoding) are exported for the unit tests, and EspSdr talks
//     through a link (serial.js): write(text), readLine(ms), readBytes(n, ms), flush().
// Tests: testing/unit/esp-workbench.test.ts; the browser test uses a fake ESP-SDR
// (testing/scripts/lib/fake-esp-devices.js).

// Sample rates in Hz, indexed by rate code (the CAP argument).
const RATES = [80e6, 40e6, 20e6, 10e6, 8e6, 4e6, 16e6, 32e6, 10666667, 6.4e6];
const INFO_RE = /^(ESP32|C2|C3|C5|C6|C61|H2|S2|S3|S31)SDR 6 burst (\d+)$/;
const DATA_RE = /^DATA (\d+) ([0-9a-fA-F]{1,8}) (\d+)$/;
const CHIPS = { ESP32: 'ESP32', C2: 'ESP32-C2', C3: 'ESP32-C3', C5: 'ESP32-C5', C6: 'ESP32-C6', C61: 'ESP32-C61', H2: 'ESP32-H2', S2: 'ESP32-S2', S3: 'ESP32-S3', S31: 'ESP32-S31' };
const MAX_SAMPLES = 1 << 16;
const MIN_SAMPLES = 512;
const IDLE = 80; // ms without a byte in the middle of a reply: the rest was lost
const SHRINK = 6; // damaged ones in a row before they get half as long: too short, and no packet fits
const GROW = 16; // good snapshots before a size that had to shrink is tried twice as big

function parseInfo(line) {
  const m = INFO_RE.exec(String(line).trim());
  if (!m) return null;
  return { family: m[1], chip: CHIPS[m[1]], burst: Math.min(MAX_SAMPLES, Number(m[2])) };
}

// "LIMITS {json}" → { gain: [min, max, step], bandwidth: [min, max, step, default] | null, rates: [Hz], bits: [8|10] }.
function parseLimits(line) {
  const t = String(line).trim();
  if (!t.startsWith('LIMITS ')) return null;
  let j;
  try { j = JSON.parse(t.slice(7)); } catch (_) { return null; }
  if (!j || typeof j !== 'object') return null;
  const nums = (a, n) => Array.isArray(a) && a.length >= n && a.slice(0, n).every((v) => Number.isFinite(v));
  const gain = nums(j.gain, 3) && j.gain[0] <= j.gain[1] && j.gain[1] <= 127 && j.gain[2] > 0 ? j.gain.slice(0, 3) : null;
  const bandwidth = nums(j.bandwidth, 3) ? j.bandwidth.slice(0, 4) : null;
  const rates = Array.isArray(j.rates) ? j.rates.filter((r) => RATES.includes(r)) : [];
  const bits = Array.isArray(j.bits) ? j.bits.filter((b) => b === 8 || b === 10) : [];
  return { gain, bandwidth, rates: rates.length ? rates : [8e6], bits: bits.length ? bits : [8] };
}

// "RANGE 100 6000 1" → { min, max, step } in MHz.
function parseRange(line) {
  const m = /^RANGE (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)$/.exec(String(line).trim());
  return m ? { min: Number(m[1]), max: Number(m[2]), step: Number(m[3]) } : null;
}

// VERSION's text for people: ESPARGOS' builds answer JSON ({"revision": "<git sha>", "build_date",
// "profile", …}), shown as "3ab3b65 · 2026-11-16 · esp32c3"; anything else as it came, cut short.
function versionText(v) {
  const t = String(v || '').trim();
  if (t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      const parts = [j.version, typeof j.revision === 'string' ? j.revision.slice(0, 7) : null, j.build_date, j.profile]
        .filter((x) => typeof x === 'string' && x).map((x) => x.slice(0, 24));
      if (parts.length) return parts.join(' · ');
    } catch (_) { /* not JSON after all */ }
  }
  return t.slice(0, 60);
}

function parseData(line) {
  const m = DATA_RE.exec(String(line).trim());
  return m ? { n: Number(m[1]), crc: parseInt(m[2], 16) >>> 0, us: Number(m[3]) } : null;
}

const payloadBytes = (n, bits) => Math.ceil((n * bits * 2) / 8);

// CRC-32 as zlib computes it (reflected 0xEDB88320, init and final XOR 0xFFFFFFFF).
let CRC_TABLE = null;
function crc32(bytes, start = 0, end = bytes.length) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[i] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const s8 = (v) => (v & 0x80 ? v - 256 : v);
const s10 = (v) => (v & 0x200 ? v - 1024 : v);
// The payload → interleaved I, Q floats in [-1, 1).
function decodeIQ(bytes, n, bits) {
  const out = new Float32Array(n * 2);
  if (bits === 8) {
    for (let j = 0; j < n; j++) { out[2 * j] = s8(bytes[2 * j]) / 128; out[2 * j + 1] = -s8(bytes[2 * j + 1]) / 128; }
    return out;
  }
  // 10 bits: one 20-bit word per pair, packed least significant bit first.
  for (let j = 0; j < n; j++) {
    const bit = j * 20, k = bit >> 3, sh = bit & 7;
    const w = ((bytes[k] | (bytes[k + 1] << 8) | ((bytes[k + 2] || 0) << 16) | ((bytes[k + 3] || 0) << 24)) >>> sh) & 0xfffff;
    out[2 * j] = s10(w & 1023) / 512;
    out[2 * j + 1] = -s10(w >>> 10) / 512;
  }
  return out;
}

// The inverse, for the fake device and the tests.
function encodeIQ(iq, bits) {
  const n = iq.length >> 1, out = new Uint8Array(payloadBytes(n, bits));
  const q = (v, scale, lim) => Math.max(-lim, Math.min(lim - 1, Math.round(v * scale)));
  if (bits === 8) {
    for (let j = 0; j < n; j++) { out[2 * j] = q(iq[2 * j], 128, 128) & 0xff; out[2 * j + 1] = q(-iq[2 * j + 1], 128, 128) & 0xff; }
    return out;
  }
  for (let j = 0; j < n; j++) {
    const w = (q(iq[2 * j], 512, 512) & 1023) | ((q(-iq[2 * j + 1], 512, 512) & 1023) << 10);
    const bit = j * 20;
    for (let b = 0; b < 20; b++) if ((w >> b) & 1) out[(bit + b) >> 3] |= 1 << ((bit + b) & 7);
  }
  return out;
}

const floorPow2 = (v) => 2 ** Math.floor(Math.log2(Math.max(1, v)));

// ── The S3's continuous stream ──────────────────────────────────────────────────────────────
// The radio samples at 16 MS/s and the chip filters and thins that out by 64 … 1024. Frames, little
// endian: "IQS1", u32 number, u64 index of the first sample, u16 samples, u8 bits, u8 flags (1: a
// gap before it, 2: frames were dropped), u16 decimation, u8 gain, u8 shift, the samples, CRC-32.
// A line "IQSEND …" ends the stream.
const RING = 16e6, RING_CODE = 6;
const STREAM_RATES = [250e3, 125e3, 62.5e3, 31.25e3, 15.625e3];
// In this mode the wanted frequency sits a quarter of 16 MHz above the tuned one, away from the DC spike.
const STREAM_OFFSET_MHZ = 4;
// What goes through USB without gaps: 16 bits up to 125 kS/s, 8 bits above. The radio's full range at 8 bits
// (a shift of 7) would leave quiet signals below the smallest step; 5 keeps the noise just above it.
const streamBits = (rate) => (rate <= 125e3 ? 16 : 8), STREAM_SHIFT = { 16: 0, 8: 5 };
const IQS_HEAD = 24, IQS_MAX = 1024;

function decodeStream(b, at, n, bits) {
  const out = new Float32Array(2 * n);
  if (bits === 16) for (let i = 0, o = at; i < 2 * n; i += 2, o += 4) { out[i] = ((b[o] | (b[o + 1] << 8)) << 16 >> 16) / 32768; out[i + 1] = -((b[o + 2] | (b[o + 3] << 8)) << 16 >> 16) / 32768; }
  else if (bits === 8) for (let i = 0, o = at; i < 2 * n; i += 2, o += 2) { out[i] = s8(b[o]) / 128; out[i + 1] = -s8(b[o + 1]) / 128; }
  else for (let i = 0, o = at; i < 2 * n; i += 2, o++) { out[i] = ((b[o] << 28) >> 28) / 8; out[i + 1] = -((b[o] << 24) >> 28) / 8; }
  return out;
}

// Bytes in → runs of samples out: push(bytes) → { runs: [{ iq, n, index, gap }], lines, ended }.
// `gap` counts the samples missing before the run (at the board, or in a frame that came damaged).
class IqsParser {
  constructor() { this.buf = new Uint8Array(0); this.next = null; this.frames = 0; this.bad = 0; this.lost = 0; this.ended = null; }
  push(bytes) {
    const b = new Uint8Array(this.buf.length + bytes.length), out = { runs: [], lines: [], ended: null };
    b.set(this.buf); b.set(bytes, this.buf.length);
    const v = new DataView(b.buffer), parts = [];
    let at = 0;
    while (at < b.length) {
      // A mark cut in two by the end of what has arrived: wait for the rest.
      if (b.length - at < 4 && [73, 81, 83].slice(0, b.length - at).every((c, i) => b[at + i] === c)) break;
      if (b[at] === 73 && b[at + 1] === 81 && b[at + 2] === 83 && (b[at + 3] === 49 || b[at + 3] === 69)) { // "IQS1" or "IQSE"
        if (b[at + 3] === 69) {
          const end = b.indexOf(10, at);
          if (end < 0) { if (b.length - at < 400) break; at++; continue; }
          out.lines.push(new TextDecoder().decode(b.subarray(at, end)).trim()); at = end + 1;
          const m = /^IQSEND\s+(\S+)\s*(.*)$/.exec(out.lines[out.lines.length - 1]);
          if (m) { out.ended = this.ended = { status: m[1], detail: m[2].slice(0, 200) }; break; }
          continue;
        }
        if (b.length - at < IQS_HEAD) break;
        const n = v.getUint16(at + 16, true), bits = b[at + 18], size = (n * bits * 2) / 8;
        if ((bits === 4 || bits === 8 || bits === 16) && n && size <= IQS_MAX) {
          const end = at + IQS_HEAD + size;
          if (b.length < end + 4) break;
          if (crc32(b, at, end) === v.getUint32(end, true)) {
            const index = v.getUint32(at + 8, true) + v.getUint32(at + 12, true) * 4294967296, gap = this.next == null ? 0 : index - this.next;
            // An index that goes back: the board started again, so there is nothing to count from.
            parts.push({ iq: decodeStream(b, at + IQS_HEAD, n, bits), n, index, gap: gap < 0 ? 1 : gap });
            if (gap > 0) this.lost += gap;
            this.next = index + n; this.frames++;
            at = end + 4;
            continue;
          }
        }
        this.bad++;
      }
      at++;
    }
    this.buf = b.slice(at);
    // Frames that follow each other become one run.
    for (let i = 0; i < parts.length;) {
      let j = i + 1, n = parts[i].n;
      while (j < parts.length && !parts[j].gap) n += parts[j++].n;
      const iq = new Float32Array(2 * n);
      for (let k = i, o = 0; k < j; k++) { iq.set(parts[k].iq, o); o += 2 * parts[k].n; }
      out.runs.push({ iq, n, index: parts[i].index, gap: parts[i].gap });
      i = j;
    }
    return out;
  }
}
// One frame, for the tests and the fake device.
function encodeStreamFrame(iq, { number = 0, index = 0, bits = 8, decimation = 64, flags = 0 } = {}) {
  const n = iq.length >> 1, size = (n * bits * 2) / 8, out = new Uint8Array(IQS_HEAD + size + 4), v = new DataView(out.buffer);
  out.set([73, 81, 83, 49]);
  v.setUint32(4, number, true); v.setUint32(8, index % 4294967296, true); v.setUint32(12, Math.floor(index / 4294967296), true);
  v.setUint16(16, n, true); out[18] = bits; out[19] = flags; v.setUint16(20, decimation, true); out[23] = 15 - Math.min(15, bits);
  const lim = 2 ** (bits - 1), q = (x) => Math.max(-lim, Math.min(lim - 1, Math.round(x * lim)));
  for (let i = 0; i < n; i++) {
    const a = q(iq[2 * i]), b = q(-iq[2 * i + 1]), o = IQS_HEAD;
    if (bits === 16) { v.setInt16(o + 4 * i, a, true); v.setInt16(o + 4 * i + 2, b, true); } else if (bits === 8) { out[o + 2 * i] = a & 255; out[o + 2 * i + 1] = b & 255; } else out[o + i] = (a & 15) | ((b & 15) << 4);
  }
  v.setUint32(IQS_HEAD + size, crc32(out, 0, IQS_HEAD + size), true);
  return out;
}

// "Automatic" gain. The radio's own control is made for Wi-Fi: it moves dozens of times a second, and while
// something strong that isn't Wi-Fi sends, it starts over from full every 13 µs, which costs a bit or two
// each time. On a real S3 (2026-12-29) a board sending adverts beside it was never read that way (0 of about
// 30), and always at this fixed gain (57 of 57), which hears weak ones as well: 35 adverts in 1000
// snapshots of a flat instead of 24. So it stands in up to 16 MS/s, streams included. Wi-Fi keeps the
// radio's control, at its own rates and on its channels: so close, a fixed gain overloads the receiver, and
// frames at 2 Mbit/s break (10 of 23 right, 17 of 17 with the radio's). Other chips haven't been measured.
const STEADY_GAIN = { 'ESP32-S3': 65 }, STEADY_UP_TO = 16e6;
const onWifi = (hz) => { const m = Math.round(hz / 1e6); return m === 2484 || (m >= 2412 && m <= 2472 && (m - 2407) % 5 === 0); };

class EspSdr {
  constructor(link, { log } = {}) {
    this.link = link;
    this.log = log || (() => {});
    this.info = null;
    this.caps = new Set();
    this.limits = null;
    this.range = { min: 2300, max: 2600, step: 1 };
    this.transport = null;
    this.stats = { captures: 0, errors: 0 };
    // How many samples a snapshot asks for (null: as many as there are), how it went, and when to grow.
    this.size = { n: null, good: 0, bad: 0, after: GROW };
    this.width = null; // of the receive filter, MHz
  }

  // One command, one reply line matching `expect`. Other lines (boot or log output) are skipped, but
  // not samples: their line was damaged on the way.
  async command(cmd, expect, timeout = 1500, idle = 0) {
    await this.link.write(`${cmd}\n`);
    for (let i = 0; i < 24; i++) {
      const line = (await this.link.readLine(timeout, idle)).trim();
      if (!line) continue;
      if (line.startsWith('ERR')) throw new Error(`${cmd.split(' ')[0]}: ${line}`);
      const m = expect.exec(line);
      if (m) return m;
      if (/[^\t\x1b\x20-\x7e]/.test(line)) throw new Error(`${cmd.split(' ')[0]}: a damaged reply`);
      this.log(line);
    }
    throw new Error(`${cmd.split(' ')[0]}: unexpected replies`);
  }

  // Back to a known state: an empty line ends a half-sent command, and SYNC's echo marks where
  // the replies to it end. The nonce is decimal: the firmware reads it with "%llu" and refuses
  // anything after the digits. Asked again when no echo comes: a board that was still streaming takes
  // the first one for "stop".
  async sync() {
    const until = Date.now() + 2500;
    this.link.flush();
    while (Date.now() < until) {
      const nonce = String(1e8 + Math.floor(Math.random() * 9e8)), next = Math.min(until, Date.now() + 700);
      await this.link.write(`\nSYNC ${nonce}\n`);
      while (Date.now() < next) {
        let line;
        try { line = (await this.link.readLine(Math.max(50, next - Date.now()))).trim(); } catch (e) { if (e && e.timeout) break; throw e; }
        if (line.includes(nonce)) return true;
      }
    }
    throw new Error('The device did not answer SYNC: is the ESP-SDR firmware on it?');
  }

  async open() {
    await this.sync();
    const m = await this.command('INFO', INFO_RE);
    this.info = parseInfo(m[0]);
    try { this.caps = new Set((await this.command('CAPS', /^CAPS\b(.*)$/))[1].trim().split(/[\s,]+/).filter(Boolean)); } catch (_) { this.caps = new Set(); }
    try { this.version = versionText((await this.command('VERSION?', /^VERSION\s+(.+)$/))[1]); } catch (_) { this.version = ''; }
    try { this.range = parseRange((await this.command('RANGE?', /^RANGE .+$/))[0]) || this.range; } catch (_) { /* keep the default */ }
    try { this.limits = parseLimits((await this.command('LIMITS?', /^LIMITS .+$/))[0]); } catch (_) { this.limits = null; }
    if (!this.limits) this.limits = { gain: null, bandwidth: null, rates: [8e6], bits: [8] };
    try {
      const t = (await this.command('TRANSPORT?', /^TRANSPORT (USB|UART) (\d+)$/));
      this.transport = { kind: t[1], baud: Number(t[2]) };
    } catch (_) { this.transport = null; }
    // Sending without gaps: an S3 over its own USB port, with a firmware new enough to know FOFS.
    this.continuous = false;
    if (this.info.family === 'S3' && this.transport && this.transport.kind === 'USB') {
      try { await this.command('FOFS 0', /^OK\b/); this.continuous = true; } catch (_) { /* older firmware */ }
    }
    return { continuous: this.continuous, chip: this.info.chip, burst: this.info.burst, version: this.version, range: this.range, limits: this.limits, transport: this.transport, caps: [...this.caps] };
  }

  // Tunes to the nearest step of RANGE (1 MHz on the firmwares seen so far, which read FREQ with
  // "%u": "FREQ 2426.5" is refused). Returns the frequency it tuned to.
  async tune(mhz) {
    const step = this.range.step > 0 ? this.range.step : 1;
    const f = Math.round(Number(mhz) / step) * step;
    if (!(f >= this.range.min && f <= this.range.max)) throw new Error(`${f} MHz is outside the radio's range (${this.range.min}–${this.range.max} MHz).`);
    const decimals = step >= 1 ? 0 : Math.min(6, Math.ceil(-Math.log10(step)));
    await this.command(`FREQ ${f.toFixed(decimals)}`, /^OK\b/);
    return Number(f.toFixed(decimals));
  }

  // null: automatic; a number: a gain table index from LIMITS. Returns the index that is set now, or null
  // for the radio's own control. `hz`: tuned there to look around, not for Bluetooth alone.
  async gain(index, rate = Infinity, hz = 0) {
    if (index == null && rate <= STEADY_UP_TO && !onWifi(hz)) index = STEADY_GAIN[this.info && this.info.chip];
    if (index == null) { await this.command('GAIN HARDWARE', /^OK\b/); return null; }
    const g = this.limits && this.limits.gain;
    if (g) {
      const [min, max, step] = g;
      index = Math.max(min, Math.min(max, Math.round((index - min) / step) * step + min));
    }
    await this.command(`GAIN MANUAL ${index}`, /^OK\b/);
    return index;
  }

  // The analog filter in front of the samples, as wide as what is recorded. Left to itself the chip takes
  // the one for Wi-Fi: a quarter of 80 MS/s, and more than fits into 16, where the rest folds in.
  async filter(mhz) {
    const b = this.limits && this.limits.bandwidth;
    if (!b) return;
    const want = mhz > b[1] ? 0 : Math.max(b[0], Math.round(mhz)); // 0: the widest there is
    if (this.width === want) return;
    try { await this.command(`BANDWIDTH ${want}`, /^OK\b/); } catch (e) { if (!/ERR/.test(e.message)) throw e; } // older firmware: the chip's own
    this.width = want;
  }

  // One snapshot, whole: { iq, n, rate, us }. One that came damaged is taken again: about one in five in
  // Chrome on a Mac, however long they are. Only when that keeps happening they get half as long, down to
  // `fft` samples, and longer again once they arrive.
  async capture({ n, rate = 8e6, bits = 8, fft = 1024 } = {}) {
    const code = RATES.indexOf(rate), { size } = this;
    if (code < 0) throw new Error(`Unsupported sample rate ${rate}`);
    const most = Math.max(MIN_SAMPLES, Math.min((this.info && this.info.burst) || 8190, n || Infinity)), floor = Math.min(most, Math.max(MIN_SAMPLES, fft));
    let lastError = null;
    for (let attempt = 0, silent = 0; attempt < 5 * SHRINK && silent < 3; attempt++) {
      const want = Math.max(floor, Math.min(most, size.n || most));
      try {
        await this.filter(rate / 1e6);
        const bytesPerSecond = this.transport && this.transport.kind === 'UART' ? this.transport.baud / 10 : 1e6;
        const timeout = 1500 + Math.ceil((payloadBytes(want, bits) / bytesPerSecond) * 2000);
        const d = parseData((await this.command(`CAP${bits * 2} ${want} ${code}`, DATA_RE, timeout, IDLE))[0]);
        if (!d.n || d.n > MAX_SAMPLES) throw new Error(`bad sample count ${d.n}`);
        const bytes = await this.link.readBytes(payloadBytes(d.n, bits), timeout, IDLE);
        if (crc32(bytes) !== d.crc) throw new Error('CRC mismatch');
        this.stats.captures++;
        size.bad = 0;
        if (want >= most) { size.good = 0; size.after = GROW; } else if (++size.good >= size.after) { size.good = 0; size.n = want * 2; }
        return { iq: decodeIQ(bytes, d.n, bits), n: d.n, rate, us: d.us };
      } catch (e) {
        lastError = e;
        this.stats.errors++;
        try { await this.sync(); silent = 0; } catch (_) { silent++; /* the board doesn't answer at all */ }
        if (++size.bad < SHRINK || want <= floor) continue;
        // A size that keeps failing is tried again less and less often.
        size.bad = size.good = 0; size.n = Math.max(floor, floorPow2(want - 1)); size.after = Math.min(256, size.after * 2);
        this.log(`capture: ${e.message || e}. ${size.n} samples at a time now`);
      }
    }
    throw new Error(`Capture failed: ${(lastError && lastError.message) || lastError}`);
  }

  // The stream around `mhz`, `rate` samples a second. Returns { rate, bits, mhz }: what it gives.
  async startStream({ mhz, rate }) {
    const base = Math.round(mhz), khz = Math.round((mhz - base) * 1000), dec = Math.round(RING / rate), bits = streamBits(rate);
    if (dec < 64 || dec > 1024) throw new Error(`Unsupported rate ${rate}`);
    await this.filter(1); // the narrowest: only a sliver of the 16 MS/s is wanted
    await this.command(`FOFS ${khz}`, /^OK\b/);
    await this.tune(base - STREAM_OFFSET_MHZ);
    let m;
    try { m = await this.command(`IQS 0 ${dec} ${bits} ${RING_CODE} ${STREAM_SHIFT[bits]} 2`, /^IQS (\d+) (\d+) (\d+)\b.*$/, 3000); } catch (e) {
      if (/ERR transport/.test(e.message)) throw new Error('The stream needs the S3’s own USB port (marked USB), not the UART one.');
      if (/ERR command/.test(e.message)) throw new Error('This ESP-SDR firmware can’t stream: flash a newer one.');
      throw e;
    }
    // The reply names the radio's own rate; a version that names the resulting one is understood too.
    const first = Number(m[1]), got = Number(m[2]) || dec;
    this.parser = new IqsParser();
    return { rate: first > 2e6 ? first / got : first, bits: Number(m[3]) || bits, mhz: base + khz / 1000 };
  }

  // What arrived since the last call: { runs, ended, lost, bad }. Waits for at least something.
  async readStream(timeout = 2500) {
    const bytes = await this.link.take((b) => b.length, timeout, 'samples'), out = this.parser.push(bytes);
    for (const l of out.lines) this.log(l);
    return { runs: out.runs, ended: out.ended, lost: this.parser.lost, bad: this.parser.bad };
  }

  // Any byte stops it; what is still on its way is read until the IQSEND line.
  async stopStream() {
    if (!this.parser) return;
    const until = Date.now() + 2500;
    if (!this.parser.ended) await this.link.write('\n');
    while (!this.parser.ended && Date.now() < until) {
      try { this.parser.push(await this.link.take((b) => b.length, 400, 'the end of the stream')); } catch (e) { if (e && e.timeout) break; throw e; }
    }
    this.parser = null;
    await this.sync();
    // Snapshots tune in whole MHz: the stream's kHz must not stay behind (it counts from the next FREQ).
    try { await this.command('FOFS 0', /^OK\b/); } catch (_) { /* the next tuning says what's wrong */ }
  }

  // Hands the radio back: its own gain control and filters, and RELEASE for firmwares that know it.
  async close() {
    this.width = null;
    for (const cmd of ['GAIN HARDWARE', 'LPF AUTO', 'ALPF AUTO', 'RELEASE']) {
      try { await this.command(cmd, /^OK\b/, 400); } catch (_) { /* optional */ }
    }
  }
}

// The supported rate to capture at for `want`: the smallest one at least as fast (a decoder can
// decimate), else the fastest.
function pickRate(rates, want) {
  const ok = (rates || []).filter((r) => RATES.includes(r)).sort((x, y) => x - y);
  if (!ok.length) return 8e6;
  return ok.find((r) => r >= want) || ok[ok.length - 1];
}

exports.RATES = RATES;
exports.STREAM_RATES = STREAM_RATES;
exports.IqsParser = IqsParser;
exports.encodeStreamFrame = encodeStreamFrame;
exports.pickRate = pickRate;
exports.parseInfo = parseInfo;
exports.parseLimits = parseLimits;
exports.parseRange = parseRange;
exports.parseData = parseData;
exports.versionText = versionText;
exports.payloadBytes = payloadBytes;
exports.crc32 = crc32;
exports.decodeIQ = decodeIQ;
exports.encodeIQ = encodeIQ;
exports.EspSdr = EspSdr;
