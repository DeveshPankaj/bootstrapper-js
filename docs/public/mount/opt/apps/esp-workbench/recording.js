// ESP Workbench: recordings of radio signals (I/Q samples) as files.
//   - Written as SigMF (sigmf.org), which other radio tools open too: NAME.sigmf-data holds the
//     samples, NAME.sigmf-meta says in JSON what they are. A recording may be in pieces (ESP-SDR's
//     snapshots, a retune): each piece has its own start, frequency and time.
//   - Samples that were lost on the way are zeros in the file, marked by annotations labelled "lost".
//     Read back, they are bridged over (`bridge`), as they are while the radio runs.
//   - Read: SigMF, rtl_433's .cu8 / .cs8 / .cs16 / .cf32, gqrx's and other raw files, and I/Q WAVs
//     (SDR#, HDSDR). Rate and frequency come from the file, else from its name, else from the user.
//   - Sound is written as WAV.
// Samples are read piece by piece from a Blob, so a recording may be bigger than memory.
// Tests: testing/unit/esp-radio.test.ts.
// SECURITY: files are untrusted: every length is checked, and names and texts are only shown as text.

const bytesOf = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
const aligned = (b, Type) => new Type(b.byteOffset % Type.BYTES_PER_ELEMENT ? b.slice().buffer : b.buffer, b.byteOffset % Type.BYTES_PER_ELEMENT ? 0 : b.byteOffset, Math.floor(b.byteLength / Type.BYTES_PER_ELEMENT));
const scale = (x, k) => { const out = new Float32Array(x.length); for (let i = 0; i < x.length; i++) out[i] = x[i] * k; return out; };
const quantise = (iq, Type, k, lo, hi, add = 0) => { const out = new Type(iq.length); for (let i = 0; i < iq.length; i++) out[i] = Math.max(lo, Math.min(hi, Math.round(iq[i] * k + add))); return bytesOf(out); };

// Sample formats, by SigMF's names: bytes per I/Q pair, bytes → floats in [-1, 1) and back.
const FORMATS = {
  cu8: { size: 2, label: '8-bit unsigned', decode: (b) => { const o = new Float32Array(b.length); for (let i = 0; i < b.length; i++) o[i] = (b[i] - 127.4) / 128; return o; }, encode: (iq) => quantise(iq, Uint8Array, 128, 0, 255, 127.4) },
  ci8: { size: 2, label: '8-bit signed', decode: (b) => scale(aligned(b, Int8Array), 1 / 128), encode: (iq) => quantise(iq, Int8Array, 128, -128, 127) },
  ci16_le: { size: 4, label: '16-bit signed', decode: (b) => scale(aligned(b, Int16Array), 1 / 32768), encode: (iq) => quantise(iq, Int16Array, 32768, -32768, 32767) },
  cf32_le: { size: 8, label: '32-bit float', decode: (b) => { const f = aligned(b, Float32Array), o = new Float32Array(f.length); for (let i = 0; i < f.length; i++) o[i] = Number.isFinite(f[i]) ? f[i] : 0; return o; }, encode: (iq) => bytesOf(iq.slice()) },
};
const EXTENSIONS = {
  cu8: 'cu8', data: 'cu8', cs8: 'ci8', ci8: 'ci8', cs16: 'ci16_le', ci16: 'ci16_le', sc16: 'ci16_le', cf32: 'cf32_le', cfile: 'cf32_le', fc32: 'cf32_le', complex: 'cf32_le', raw: 'cf32_le', iq: 'cf32_le',
};
// The kinds of file Open… offers.
const FILE_TYPES = ['sigmf-meta', 'sigmf-data', 'cu8', 'cs8', 'cs16', 'cf32', 'cfile', 'iq', 'raw', 'complex', 'wav'];
const extOf = (name) => { const m = /\.([^./]+)$/.exec(String(name).toLowerCase()); return m ? m[1] : ''; };
const baseOf = (name) => String(name).replace(/\.(sigmf-meta|sigmf-data|[^./]+)$/i, '');
const finite = (v, lo, hi) => (Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const okRate = (v) => finite(Number(v), 1000, 4e9);
const okHz = (v) => finite(Number(v), 0, 3e11);

const UNIT = { g: 1e9, m: 1e6, k: 1e3, '': 1 };
const amount = (num, unit) => Number(num.replace(/_/g, '.')) * UNIT[(unit || '').toLowerCase()];
// What a file name says: { hz, fs, format }, null where it says nothing.
//   g001_433.92M_250k.cu8 (rtl_433) · gqrx_20240102_030405_100000000_1800000_fc.raw ·
//   SDRSharp_20240102_030405Z_433920000Hz_IQ.wav · HDSDR_…_7100kHz_RF.wav · lab-2426MHz-16MSps.cs8
function guess(name) {
  const base = String(name).replace(/^.*\//, ''), out = { hz: null, fs: null, format: EXTENSIONS[extOf(base)] || null };
  let m = /^gqrx_\d{8}_\d{6}_(\d+)_(\d+)_(fc|sc16|cs8|cu8)?/i.exec(base);
  if (m) { out.hz = okHz(m[1]); out.fs = okRate(m[2]); out.format = 'cf32_le'; return out; }
  m = /_(\d+(?:\.\d+)?)([MG])_(\d+(?:\.\d+)?)([kM])(?=[_.])/.exec(base);
  if (m) { out.hz = okHz(amount(m[1], m[2])); out.fs = okRate(amount(m[3], m[4])); return out; }
  m = /(\d+(?:[._]\d+)?)\s?([kMG]?)Hz/i.exec(base);
  if (m) out.hz = okHz(amount(m[1], m[2]));
  m = /(\d+(?:[._]\d+)?)\s?([kM]?)(?:S?sps|S)(?![a-z])/i.exec(base);
  if (m) out.fs = okRate(amount(m[1], m[2]));
  // rtl_433's own defaults, which its unnamed test files use.
  if (out.format === 'cu8') { out.assumed = !out.fs; out.fs = out.fs || 250e3; out.hz = out.hz || 433.92e6; }
  return out;
}

// ── WAV ─────────────────────────────────────────────────────────────────────────────────────
// The start of a WAV file → { fs, channels, format, offset, length, hz }.
function parseWav(head, size) {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength), tag = (o) => String.fromCharCode(...head.subarray(o, o + 4));
  if (head.length < 44 || !/^RIFF|^RF64/.test(tag(0)) || tag(8) !== 'WAVE') throw new Error('This isn’t a WAV file.');
  const out = { hz: null };
  for (let o = 12; o + 8 <= head.length;) {
    const id = tag(o), len = v.getUint32(o + 4, true), at = o + 8;
    if (id === 'fmt ' && at + 16 <= head.length) {
      let kind = v.getUint16(at, true);
      const bits = v.getUint16(at + 14, true);
      if (kind === 0xfffe && at + 26 <= head.length) kind = v.getUint16(at + 24, true);
      out.channels = v.getUint16(at + 2, true); out.fs = v.getUint32(at + 4, true);
      out.format = kind === 3 && bits === 32 ? 'cf32_le' : kind === 1 && bits === 16 ? 'ci16_le' : kind === 1 && bits === 8 ? 'cu8' : null;
      out.bits = bits;
    } else if (id === 'auxi' && at + 36 <= head.length) {
      out.hz = okHz(v.getUint32(at + 32, true)); // after two 16-byte times
    } else if (id === 'data') {
      out.offset = at; out.length = Math.min(len || Infinity, size - at);
      break;
    }
    o = at + len + (len & 1);
  }
  if (!out.fs || out.offset == null) throw new Error('This WAV file is damaged.');
  return out;
}

function wavHeader(frames, channels, rate) {
  const h = new Uint8Array(44), v = new DataView(h.buffer), put = (o, s) => { for (let i = 0; i < s.length; i++) h[o + i] = s.charCodeAt(i); };
  const bytes = frames * channels * 2;
  put(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); put(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, channels, true); v.setUint32(24, rate, true); v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
  put(36, 'data'); v.setUint32(40, bytes, true);
  return h;
}
// Channels of floats → interleaved 16-bit samples, as bytes.
function pcm16(channels) {
  const n = channels[0].length, c = channels.length, out = new Int16Array(n * c);
  for (let k = 0; k < c; k++) for (let i = 0; i < n; i++) out[i * c + k] = Math.max(-32768, Math.min(32767, Math.round(channels[k][i] * 32767)));
  return bytesOf(out);
}
function wavFile(channels, rate) {
  const body = pcm16(channels), out = new Uint8Array(44 + body.length);
  out.set(wavHeader(channels[0].length, channels.length, rate)); out.set(body, 44);
  return out;
}

// ── Lost samples ────────────────────────────────────────────────────────────────────────────
// Fills short losses in `iq`, [{ start, count }]: what came before goes on and blends into what comes
// after, each turned so that its phase fits. A steady signal runs through as if nothing had happened: no
// click in the sound, no burst in the spectrum. Losses over 20 ms stay silent.
function bridge(iq, lost, fs) {
  const n = iq.length >> 1;
  // The turn from the samples at `j` to those at `i`, over eight of them, going away from the loss.
  const turn = (i, j, d) => {
    let re = 0, im = 0;
    for (let k = 0, a = 2 * i, b = 2 * j; k < 8 && a >= 0 && b >= 0 && a < 2 * n && b < 2 * n; k++, a += 2 * d, b += 2 * d) { re += iq[a] * iq[b] + iq[a + 1] * iq[b + 1]; im += iq[a + 1] * iq[b] - iq[a] * iq[b + 1]; }
    const m = Math.hypot(re, im);
    return m ? [re / m, im / m] : [1, 0];
  };
  for (const { start, count } of lost) {
    const end = start + count, before = start > count, after = end + count < n;
    if (count > fs * 0.02 || !(before || after)) continue;
    const [pr, pi] = before ? turn(start - 1, start - 1 - count, -1) : [0, 0], [qr, qi] = after ? turn(end, end + count, 1) : [0, 0];
    for (let k = 0; k < count; k++) {
      const w = !before ? 1 : !after ? 0 : (k + 1) / (count + 1), o = 2 * (start + k), l = o - 2 * count, r = o + 2 * count;
      const a = before ? iq[l] : 0, b = before ? iq[l + 1] : 0, c = after ? iq[r] : 0, d = after ? iq[r + 1] : 0;
      iq[o] = (1 - w) * (a * pr - b * pi) + w * (c * qr - d * qi);
      iq[o + 1] = (1 - w) * (a * pi + b * pr) + w * (c * qi + d * qr);
    }
  }
  return iq;
}
const LOST = 'lost', sum = (spans) => spans.reduce((a, s) => a + s.count, 0);
// 0.0043 → "0.4 %".
const shareText = (v) => (v < 0.001 ? 'less than 0.1 %' : `${(v * 100).toFixed(v < 0.1 ? 1 : 0)} %`);

// ── Reading ─────────────────────────────────────────────────────────────────────────────────
// A recording: { name, format, fs, hz, n (samples), seconds, segments, lost, read(start, count) }.
// Segments: [{ start, count, hz, time }], in order; samples run on without a gap inside one, but for
// what was lost: [{ start, count }], in order too.
class Recording {
  constructor({ name, format, fs, segments, n, source, note = '', lost = [] }) {
    Object.assign(this, { name, format, fs, segments, n, source, note, lost });
    this.hz = segments[0].hz; this.seconds = n / fs;
    this.pieces = segments.length > 1;
  }
  segmentAt(sample) {
    let a = 0, b = this.segments.length - 1;
    while (a < b) { const m = (a + b + 1) >> 1; if (this.segments[m].start <= sample) a = m; else b = m - 1; }
    return this.segments[a];
  }
  // What was lost among `n` samples from `start`, counted from there.
  lostIn(start, n) {
    const { lost } = this, out = [];
    let a = 0, b = lost.length;
    while (a < b) { const m = (a + b) >> 1; if (lost[m].start + lost[m].count <= start) a = m + 1; else b = m; }
    for (; a < lost.length && lost[a].start < start + n; a++) { const from = Math.max(0, lost[a].start - start); out.push({ start: from, count: Math.min(n, lost[a].start + lost[a].count - start) - from }); }
    return out;
  }
  // Up to `count` samples from `start`, never past the end of its segment. `missing` of them were lost.
  async read(start, count) {
    const seg = this.segmentAt(start), size = FORMATS[this.format].size;
    const want = Math.max(0, Math.min(count, seg.start + seg.count - start));
    const iq = want ? FORMATS[this.format].decode(await this.source(start * size, want * size)) : new Float32Array(0), n = iq.length >> 1, lost = this.lostIn(start, n);
    if (lost.length) bridge(iq, lost, this.fs);
    return { iq, start, n, hz: seg.hz, time: seg.time == null ? null : seg.time + ((start - seg.start) / this.fs) * 1000, segment: seg, missing: sum(lost) };
  }
}

// A recording made in memory: pieces of floats, [{ iq, hz, time }].
function fromPieces(pieces, { name = 'signal', fs, note } = {}) {
  let n = 0;
  const segments = pieces.map((p) => { const s = { start: n, count: p.iq.length >> 1, hz: p.hz, time: p.time == null ? null : p.time }; n += s.count; return s; });
  const rec = new Recording({ name, format: 'cf32_le', fs, segments, n, note });
  rec.read = async (start, count) => {
    const seg = rec.segmentAt(start), p = pieces[segments.indexOf(seg)], k = Math.max(0, Math.min(count, seg.start + seg.count - start)), at = 2 * (start - seg.start);
    return { iq: p.iq.subarray(at, at + 2 * k), start, n: k, hz: seg.hz, time: seg.time == null ? null : seg.time + ((start - seg.start) / fs) * 1000, segment: seg };
  };
  return rec;
}

const MAX_SEGMENTS = 300000;
function parseMeta(text, bytes) {
  let j;
  try { j = JSON.parse(text); } catch (_) { throw new Error('The .sigmf-meta file isn’t valid JSON.'); }
  const g = (j && j.global) || {}, type = String(g['core:datatype'] || '');
  const format = type === 'cu8' || type === 'ci8' ? type : type === 'ci16_le' || type === 'cf32_le' ? type : type === 'ci16' ? 'ci16_le' : type === 'cf32' ? 'cf32_le' : null;
  if (!format) throw new Error(`Samples of type “${type.slice(0, 20) || 'unknown'}” aren’t supported.`);
  if ((g['core:num_channels'] || 1) !== 1) throw new Error('Recordings with several channels aren’t supported.');
  const fs = okRate(g['core:sample_rate']);
  if (!fs) throw new Error('The .sigmf-meta file gives no sample rate.');
  const n = Math.floor(bytes / FORMATS[format].size);
  const caps = (Array.isArray(j.captures) ? j.captures : []).slice(0, MAX_SEGMENTS).map((c) => ({
    start: finite(Number(c && c['core:sample_start']), 0, n), hz: okHz(c && c['core:frequency']) || 0, time: c && Number.isFinite(Date.parse(c['core:datetime'])) ? Date.parse(c['core:datetime']) : null,
  })).filter((c) => c.start != null && Number.isInteger(c.start)).sort((a, b) => a.start - b.start);
  if (!caps.length || caps[0].start > 0) caps.unshift({ start: 0, hz: caps.length ? caps[0].hz : 0, time: null });
  const segments = caps.map((c, i) => ({ ...c, count: (i + 1 < caps.length ? caps[i + 1].start : n) - c.start })).filter((c) => c.count > 0);
  // Losses, in order and never over each other, however the file has them.
  const lost = [];
  let end = 0;
  for (const s of (Array.isArray(j.annotations) ? j.annotations : []).slice(0, MAX_SEGMENTS).filter((a) => a && a['core:label'] === LOST).map((a) => ({ from: finite(a['core:sample_start'], 0, n), n: finite(a['core:sample_count'], 1, n) })).filter((a) => Number.isInteger(a.from) && Number.isInteger(a.n)).sort((a, b) => a.from - b.from)) {
    const from = Math.max(end, s.from);
    end = Math.max(end, Math.min(n, s.from + s.n));
    if (end > from) lost.push({ start: from, count: end - from });
  }
  return { format, fs, n, segments, lost, note: String(g['core:description'] || g['core:hw'] || '').slice(0, 200) };
}

// Opens a file: `bytes` (a Uint8Array) or `blob`, with its SigMF text if it has one. fs, hz and
// format given here win over the file's. Without a rate anywhere it throws { needs: 'fs' }.
async function openRecording({ name, bytes, blob, metaText, fs, hz, format }) {
  const size = bytes ? bytes.length : blob.size;
  const source = async (at, len) => (bytes ? bytes.subarray(at, at + len) : new Uint8Array(await blob.slice(at, at + len).arrayBuffer()));
  if (!size) throw new Error('This file is empty.');
  if (metaText) {
    const m = parseMeta(metaText, size);
    if (!m.segments.length) throw new Error('This recording has no samples.');
    return new Recording({ name: baseOf(name), source, ...m, fs: okRate(fs) || m.fs });
  }
  const g = guess(name);
  let at = 0, len = size, note = '';
  if (extOf(name) === 'wav') {
    const w = parseWav(await source(0, Math.min(size, 1 << 16)), size);
    if (w.channels !== 2) throw new Error('This WAV holds sound, not I/Q samples (those need two channels).');
    if (!w.format) throw new Error(`${w.bits}-bit WAV files aren’t supported: use 8 or 16 bits, or 32-bit float.`);
    at = w.offset; len = w.length; g.fs = w.fs; g.hz = w.hz || g.hz; g.format = w.format; note = 'I/Q WAV';
  }
  const kind = FORMATS[format] ? format : g.format;
  if (!kind) { const e = new Error('What kind of samples does this file hold?'); e.needs = 'format'; throw e; }
  const rate = okRate(fs) || g.fs;
  if (!rate) { const e = new Error('How many samples a second does this file hold?'); e.needs = 'fs'; e.guess = { ...g, format: kind }; throw e; }
  const n = Math.floor(len / FORMATS[kind].size);
  if (!n) throw new Error('This recording has no samples.');
  if (!fs && g.assumed) note = 'It doesn’t say its rate, so the usual one of such files is assumed';
  const rec = new Recording({ name: baseOf(name), format: kind, fs: rate, n, source: (a, l) => source(at + a, Math.min(l, len - a)), note, segments: [{ start: 0, count: n, hz: hz == null ? g.hz || 0 : okHz(hz) || 0, time: null }] });
  rec.bare = extOf(name) !== 'wav'; // it holds nothing but samples: the user may know better
  return rec;
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────
// Collects pieces for one file: push(iq, { hz, time, gap, lost }) gives the bytes to append, meta() the
// .sigmf-meta text. A new segment starts at a gap or a new frequency. What was lost is written as zeros:
// the file holds nothing that wasn't received.
class Recorder {
  constructor({ format, fs, hw = '', note = '' }) {
    Object.assign(this, { format, fs, hw, note });
    this.captures = []; this.lost = []; this.n = 0; this.lastHz = null;
  }
  push(iq, { hz, time = Date.now(), gap = false, lost = [] }) {
    if (!this.captures.length || gap || hz !== this.lastHz) this.captures.push({ start: this.n, hz, time });
    if (lost.length) iq = iq.slice();
    for (const s of lost) {
      const at = this.n + s.start, last = this.lost[this.lost.length - 1];
      iq.fill(0, 2 * s.start, 2 * (s.start + s.count));
      if (last && last.start + last.count === at) last.count += s.count; else this.lost.push({ start: at, count: s.count });
    }
    this.lastHz = hz; this.n += iq.length >> 1;
    return FORMATS[this.format].encode(iq);
  }
  get seconds() { return this.n / this.fs; }
  get bytes() { return this.n * FORMATS[this.format].size; }
  get lostShare() { return this.n ? sum(this.lost) / this.n : 0; }
  meta() {
    const g = { 'core:datatype': this.format, 'core:sample_rate': this.fs, 'core:version': '1.0.0', 'core:num_channels': 1, 'core:recorder': 'ESP Workbench', 'core:hw': this.hw };
    const note = [this.note, this.lost.length ? `${this.hw ? `${this.hw}. ` : ''}${shareText(this.lostShare).replace(/^l/, 'L')} of the samples were lost on the way to the computer: zeros here, marked as annotations.` : ''].filter(Boolean).join(' ');
    if (note) g['core:description'] = note;
    const caps = this.captures.map((c) => `{"core:sample_start":${c.start},"core:frequency":${Math.round(c.hz)},"core:datetime":"${new Date(c.time).toISOString()}"}`);
    const lost = this.lost.map((s) => `{"core:sample_start":${s.start},"core:sample_count":${s.count},"core:label":"${LOST}"}`);
    return `{\n"global": ${JSON.stringify(g, null, 1)},\n"captures": [\n${caps.join(',\n')}\n],\n"annotations": [${lost.length ? `\n${lost.join(',\n')}\n` : ''}]\n}\n`;
  }
}

// "2426 MHz 2026-12-29 14.05.09": sorts by frequency and time, and has nothing a file system minds.
function fileName(hz, time = new Date()) {
  const p = (v) => String(v).padStart(2, '0');
  return `${(hz / 1e6).toFixed(3).replace(/\.?0+$/, '')} MHz ${time.getFullYear()}-${p(time.getMonth() + 1)}-${p(time.getDate())} ${p(time.getHours())}.${p(time.getMinutes())}.${p(time.getSeconds())}`;
}

exports.FORMATS = FORMATS;
exports.FILE_TYPES = FILE_TYPES;
exports.guess = guess;
exports.baseOf = baseOf;
exports.extOf = extOf;
exports.parseWav = parseWav;
exports.wavHeader = wavHeader;
exports.pcm16 = pcm16;
exports.wavFile = wavFile;
exports.Recording = Recording;
exports.fromPieces = fromPieces;
exports.openRecording = openRecording;
exports.Recorder = Recorder;
exports.bridge = bridge;
exports.shareText = shareText;
exports.fileName = fileName;
