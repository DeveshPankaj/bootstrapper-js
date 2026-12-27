// ESP Workbench: the ESP-SDR protocol (an ESP32 flashed with ESPARGOS' esp-sdr firmware turns its
// Wi-Fi radio into an I/Q receiver near 2.4 GHz, and 5 GHz on a C5). Written from the published
// protocol description (github.com/ESPARGOS/esp-sdr, docs/protocol.md), not from its viewer.
//   - Commands are ASCII lines; each gets one reply line, and errors start with ERR.
//   - A capture (CAP16 / CAP20) answers "DATA <n> <crc32 hex> <µs>" and then n I/Q pairs packed as
//     8-bit or 10-bit two's complement; the CRC32 (zlib) covers the payload. Q is negated on the
//     wire. A failed capture is retried after a SYNC with half the samples.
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

class EspSdr {
  constructor(link, { log } = {}) {
    this.link = link;
    this.log = log || (() => {});
    this.info = null;
    this.caps = new Set();
    this.limits = null;
    this.range = { min: 2300, max: 2600, step: 1 };
    this.transport = null;
    this.stats = { captures: 0, errors: 0, retries: 0 };
    this.captureSamples = null; // the n that last worked
  }

  // One command, one reply line matching `expect`. Other lines (boot or log output) are skipped.
  async command(cmd, expect, timeout = 1500) {
    await this.link.write(`${cmd}\n`);
    for (let i = 0; i < 24; i++) {
      const line = (await this.link.readLine(timeout)).trim();
      if (!line) continue;
      if (line.startsWith('ERR')) throw new Error(`${cmd.split(' ')[0]}: ${line}`);
      const m = expect.exec(line);
      if (m) return m;
      this.log(line);
    }
    throw new Error(`${cmd.split(' ')[0]}: unexpected replies`);
  }

  // Back to a known state: an empty line ends a half-sent command, and SYNC's echo marks where
  // the replies to it end. The nonce is decimal: the firmware reads it with "%llu" and refuses
  // anything after the digits.
  async sync() {
    const nonce = String(1e8 + Math.floor(Math.random() * 9e8));
    this.link.flush();
    await this.link.write(`\nSYNC ${nonce}\n`);
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      let line;
      try { line = (await this.link.readLine(Math.max(50, until - Date.now()))).trim(); } catch (e) { if (e && e.timeout) break; throw e; }
      if (line.includes(nonce)) return true;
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
    return { chip: this.info.chip, burst: this.info.burst, version: this.version, range: this.range, limits: this.limits, transport: this.transport, caps: [...this.caps] };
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

  // null: the radio's own gain control; a number: a gain table index from LIMITS.
  async gain(index) {
    if (index == null) { await this.command('GAIN HARDWARE', /^OK\b/); return null; }
    const g = this.limits && this.limits.gain;
    if (g) {
      const [min, max, step] = g;
      index = Math.max(min, Math.min(max, Math.round((index - min) / step) * step + min));
    }
    await this.command(`GAIN MANUAL ${index}`, /^OK\b/);
    return index;
  }

  async bandwidth(mhz) { await this.command(`BANDWIDTH ${Math.max(0, Math.round(Number(mhz) || 0))}`, /^OK\b/); }

  // One snapshot: { iq, n, rate, us }. `fft` is the smallest useful n after retries.
  async capture({ n, rate = 8e6, bits = 8, fft = 1024 } = {}) {
    const code = RATES.indexOf(rate);
    if (code < 0) throw new Error(`Unsupported sample rate ${rate}`);
    const burst = (this.info && this.info.burst) || 8190;
    let want = Math.max(MIN_SAMPLES, Math.min(burst, n || this.captureSamples || burst));
    const floor = Math.min(want, Math.max(MIN_SAMPLES, fft));
    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const bytesPerSecond = this.transport && this.transport.kind === 'UART' ? this.transport.baud / 10 : 1e6;
        const timeout = 1500 + Math.ceil((payloadBytes(want, bits) / bytesPerSecond) * 2000);
        const d = parseData((await this.command(`CAP${bits * 2} ${want} ${code}`, DATA_RE, timeout))[0]);
        if (!d.n || d.n > MAX_SAMPLES) throw new Error(`bad sample count ${d.n}`);
        const bytes = await this.link.readBytes(payloadBytes(d.n, bits), timeout);
        if (crc32(bytes) !== d.crc) throw new Error('CRC mismatch');
        this.stats.captures++;
        this.captureSamples = d.n;
        return { iq: decodeIQ(bytes, d.n, bits), n: d.n, rate, us: d.us };
      } catch (e) {
        lastError = e;
        this.stats.errors++;
        if (attempt) this.stats.retries++;
        this.log(`capture: ${e.message || e}`);
        try { await this.sync(); } catch (_) { /* the next attempt reports it */ }
        want = Math.max(floor, floorPow2(want / 2));
      }
    }
    throw new Error(`Capture failed: ${(lastError && lastError.message) || lastError}`);
  }

  // Hands the radio back: automatic filters, and RELEASE for firmwares that know it.
  async close() {
    for (const cmd of ['LPF AUTO', 'ALPF AUTO', 'RELEASE']) {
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
