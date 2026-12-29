// ESP Workbench: IEEE 802.15.4 frames at 2.4 GHz (Zigbee, Thread, Matter over Thread) from I/Q.
//   - demodulate(iq, fs): `iq` centred on the channel, 4 MS/s or more. O-QPSK with half-sine chips is
//     a frequency that steps ±500 kHz: each 16 µs symbol is one of 16 patterns of such steps.
//     → [{ at, end, bytes, length, whole, fcsOk, quality, cfo }].
//   - dissect(bytes): addresses, network, and what kind of network it looks like.
// Written from IEEE 802.15.4-2020 (clause 12, 7). Tests: testing/unit/esp-radio.test.ts.
// SECURITY: frames come from strangers: every read is bounds-checked.

let load = null;
const setDeps = (loader) => { load = loader; };

const CHIPS0 = [1, 1, 0, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 0, 1, 1, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 1, 0];
// Symbols 1–7 turn the first one round by four chips each; 8–15 flip every second chip.
const CHIPS = Array.from({ length: 16 }, (_, s) => CHIPS0.map((_, k) => CHIPS0[(k - 4 * (s & 7) + 32) % 32] ^ (s > 7 ? k & 1 : 0)));
// The way the phase turns between a chip and the one before it, for chips 1–31.
const STEPS = CHIPS.map((c) => c.map((v, k) => (k ? (k & 1 ? 1 : -1) * (v === c[k - 1] ? 1 : -1) : 0)));

function crc(b, n = b.length) { let r = 0; for (let i = 0; i < n; i++) { r ^= b[i]; for (let k = 0; k < 8; k++) r = r & 1 ? (r >> 1) ^ 0x8408 : r >> 1; } return r; }

function demodulate(iq, fs) {
  const d = load('dsp').discriminator(iq), n = d.length, spc = fs / 2e6, out = [];
  if (spc < 1.9) return out;
  const sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + d[i];
  const sym = 32 * spc, full = 31 * (Math.PI / 2), val = new Float64Array(32);
  // How well the symbol at `o` fits pattern s: 1 is perfect, noise is about 0.
  const chipsAt = (o) => { if (o < 0 || o + sym >= n) return false; for (let k = 1; k < 32; k++) val[k] = sum[Math.round(o + (k + 1) * spc)] - sum[Math.round(o + k * spc)]; return true; };
  const fit = (s, bias = 0) => { const e = STEPS[s]; let v = 0; for (let k = 1; k < 32; k++) v += e[k] * (val[k] - bias); return v / full; };
  // The same, but for any strength of turning: in noise the frequency jumps about far more than a signal's.
  const sure = (s, bias = 0) => { let p = 1e-9; for (let k = 1; k < 32; k++) p += (val[k] - bias) ** 2; return (fit(s, bias) * full) / Math.sqrt(31 * p); };
  for (let o = 0; o + 6 * sym < n;) {
    if (!chipsAt(o) || fit(0) < 0.55 || sure(0) < 0.55) { o++; continue; }
    // The preamble is eight zeros: the best place within one chip, with the next symbols agreeing.
    let best = 0, at = o;
    for (let q = o; q < o + spc * 1.5; q++) { let v = 0; for (let k = 0; k < 3; k++) if (chipsAt(q + k * sym)) v += fit(0); if (v > best) { best = v; at = q; } }
    if (best / 3 < 0.55) { o++; continue; }
    // The carrier's offset: what's left of the turning once the pattern is taken away.
    let bias = 0;
    for (let k = 0; k < 2; k++) { chipsAt(at + k * sym); for (let c = 1; c < 32; c++) bias += (val[c] - STEPS[0][c] * (Math.PI / 2)) / 62; }
    const read = (q) => { if (!chipsAt(q)) return null; let s = 0, v = -9; for (let k = 0; k < 16; k++) { const f = fit(k, bias); if (f > v) { v = f; s = k; } } return { s, v, sure: sure(s, bias) }; };
    // Its clock drifts a little over a long frame: follow the better of early and late.
    let pos = at, quality = 0, count = 0;
    const next = () => {
      const r = read(pos);
      if (!r) return null;
      const step = Math.max(0.5, spc / 8), v = [-step, step].map((e) => (chipsAt(pos + e) ? fit(r.s, bias) : 0));
      if (Math.max(v[0], v[1]) > r.v + 0.01) pos += (v[1] > v[0] ? 1 : -1) * step * 0.5;
      quality += r.sure; count++; pos += sym;
      return r;
    };
    let r = null, zeros = 0;
    for (let k = 0; k < 10; k++) { r = next(); if (!r || r.v < 0.4) break; if (r.s === 0) zeros++; else break; }
    if (!r || r.s !== 7 || zeros < 2) { o = Math.max(o + 1, Math.floor(at + sym)); continue; }
    r = next();
    if (!r || r.s !== 10) { o = Math.floor(at + sym); continue; }
    const byte = () => { const a = next(); if (!a) return -1; const b = next(); return b ? a.s | (b.s << 4) : -1; };
    const len = byte() & 0x7f, bytes = [];
    if (len < 3) { o = Math.floor(pos); continue; }
    for (let k = 0; k < len; k++) { const b = byte(); if (b < 0) break; bytes.push(b); }
    const b = Uint8Array.from(bytes), whole = b.length === len, ok = whole && crc(b, len - 2) === (b[len - 2] | (b[len - 1] << 8));
    if (ok || quality / count > 0.62) out.push({ at, end: at + (12 + 2 * len) * sym, bytes: b, length: len, whole, fcsOk: ok, quality: quality / count, cfo: ((bias / spc) * fs) / (2 * Math.PI) });
    o = Math.floor(pos);
  }
  return out;
}

const channelAt = (hz) => { const k = Math.round((hz / 1e6 - 2405) / 5); return k >= 0 && k <= 15 && Math.abs(hz / 1e6 - 2405 - 5 * k) < 1 ? 11 + k : null; };
const channelHz = (ch) => (2405 + 5 * (ch - 11)) * 1e6;

// Every channel a snapshot covers: `iq` centred on centerHz.
function demodulateSpan(iq, fs, centerHz) {
  const D = load('dsp'), out = [];
  for (let ch = 11; ch <= 26; ch++) {
    const off = channelHz(ch) - centerHz;
    if (Math.abs(off) > fs / 2 - 1.4e6) continue;
    let x = D.lowpass(off ? D.shift(iq, off, fs) : iq, fs, 1.5e6, fs > 24e6 ? 63 : 41), r = fs;
    const k = Math.max(1, Math.floor(fs / 8e6));
    if (k > 1) { x = D.decimate(x, k); r = fs / k; }
    for (const f of demodulate(x, r)) out.push({ ...f, at: f.at * k, end: f.end * k, channel: ch });
  }
  return out;
}

const TYPES = ['Beacon', 'Data', 'Ack', 'Command', null, 'Multipurpose', 'Fragment', 'Extended'];
const COMMANDS = { 1: 'Association request', 2: 'Association response', 3: 'Disassociation', 4: 'Data request', 5: 'PAN ID conflict', 6: 'Orphan notification', 7: 'Beacon request', 8: 'Coordinator realignment' };
const node = (label, start, end, children) => (children && children.length ? { label, start, end, children } : { label, start, end });
const hex = (v, d) => `0x${v.toString(16).padStart(d, '0')}`;

function dissect(b, { whole = true, channel = null, fcs = null } = {}) {
  const fields = {}, head = [], tree = [];
  if (channel != null) { fields['wpan.channel'] = channel; tree.push(node(`Channel ${channel} (${2405 + 5 * (channel - 11)} MHz)`, 0, 0)); }
  if (fcs != null) fields['wpan.fcs_ok'] = fcs;
  const end = whole ? Math.max(3, b.length - 2) : b.length;
  if (b.length < 3) return { src: '', dst: '', info: 'Too short to read', tree, fields };
  const fc = b[0] | (b[1] << 8), type = fc & 7, secured = !!(fc & 8), compress = !!(fc & 0x40), dm = (fc >> 10) & 3, ver = (fc >> 12) & 3, sm = (fc >> 14) & 3;
  let o = 3, dst = '', src = '', pan = '';
  head.push(node(`Type: ${TYPES[type] || 'unknown'}${secured ? ', secured' : ''}`, 0, 2), node(`Sequence number: ${b[2]}`, 2, 3));
  const take = (n) => { if (o + n > end) { o = end + 1; return ''; } const s = o; o += n; return Array.from(b.subarray(s, o)).reverse().map((v) => v.toString(16).padStart(2, '0')).join(n === 8 ? ':' : ''); };
  if (ver < 2) {
    if (dm) { pan = take(2); const s = o; dst = take(dm === 3 ? 8 : 2); if (dst) head.push(node(`To: ${dst === 'ffff' ? 'everyone' : dst}`, s, o)); }
    if (sm) { if (!compress) { const p = take(2); pan = pan && pan !== 'ffff' ? pan : p; } const s = o; src = take(sm === 3 ? 8 : 2); if (src) head.push(node(`From: ${src}`, s, o)); }
  }
  if (pan) { fields['wpan.pan'] = `0x${pan}`; head.push(node(`Network (PAN): 0x${pan}`, 3, 5)); }
  fields['wpan.frame_type'] = type; fields['wpan.seq'] = b[2]; if (src) fields['wpan.src'] = src; if (dst) fields['wpan.dst'] = dst;
  tree.push(node(`802.15.4 ${TYPES[type] || 'frame'}`, 0, Math.min(o, b.length), head));
  let info = `${TYPES[type] || 'Frame'}${pan ? `, network ${hex(parseInt(pan, 16), 4)}` : ''}`, net = '';
  if (type === 3 && o < end && !secured) info = `${COMMANDS[b[o]] || `Command ${b[o]}`}${pan && pan !== 'ffff' ? `, network 0x${pan}` : ''}`;
  if (type === 1 && o + 2 <= end) {
    // What follows: Zigbee's own header (protocol version 2), or compressed IPv6 (Thread).
    if (!secured && ((b[o] >> 2) & 15) === 2) net = 'Zigbee'; else if (secured || (b[o] & 0xe0) === 0x60 || b[o] === 0x7f || (b[o] & 0xc0) === 0x80) net = 'Thread';
  } else if (type === 0 && o + 5 <= end) net = b[o + 4] === 3 ? 'Thread' : b[o + 4] === 0 ? 'Zigbee' : '';
  if (net) { fields['wpan.network'] = net; info += ` (${net})`; tree.push(node(`Looks like ${net}`, Math.min(o, b.length), end)); }
  if (o < end) tree.push(node(`Payload: ${end - o} bytes`, o, end));
  if (!whole) { info += ' (cut short)'; fields['wpan.cut'] = true; }
  return { src, dst: dst === 'ffff' ? 'broadcast' : dst, info, tree, fields, network: net, pan };
}

// The transmitter (examples, tests): frame bytes without their check sum → I/Q at fs.
function modulate(bytes, fs, { amp = 0.5 } = {}) {
  const c = crc(bytes), all = [0, 0, 0, 0, 0xa7, bytes.length + 2, ...bytes, c & 255, c >> 8], chips = all.flatMap((v) => [...CHIPS[v & 15], ...CHIPS[v >> 4]]);
  const spc = fs / 2e6, n = Math.round((chips.length + 1) * spc), iq = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) {
    const t = i / spc, k = Math.floor(t), u = t - k, pulse = (j, w) => (j >= 0 && j < chips.length ? (chips[j] ? 1 : -1) * Math.sin((Math.PI / 2) * w) : 0);
    const now = pulse(k, u), last = pulse(k - 1, u + 1);
    iq[2 * i] = amp * (k & 1 ? last : now); iq[2 * i + 1] = amp * (k & 1 ? now : last);
  }
  return iq;
}

exports.setDeps = setDeps;
exports.crc = crc;
exports.demodulate = demodulate;
exports.demodulateSpan = demodulateSpan;
exports.channelAt = channelAt;
exports.channelHz = channelHz;
exports.dissect = dissect;
exports.modulate = modulate;
