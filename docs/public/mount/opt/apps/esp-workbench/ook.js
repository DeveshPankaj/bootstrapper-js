// ESP Workbench: on-off keyed bursts (garage and gate remotes, doorbells, weather sensors on
// 315 / 433.92 / 868 MHz), in the spirit of rtl_433's pulse analyzer.
//   - pulses(mag, fs): the envelope against a threshold halfway between the noise and the peak
//     (with hysteresis) → [{ high, low }] in µs.
//   - bursts(pulses): split where the gap is much longer than the pulses.
//   - decodeBurst(burst): pulse-width (PWM) or pulse-distance (PPM) bits, repeats folded together,
//     and the EV1527 / PT2262 24-bit remote format recognised.
//   - dissect / encodeRecord / decodeRecord: the packet list entry, and the bytes kept in a capture
//     file (LINKTYPE_USER1).
// Tests: testing/unit/esp-workbench.test.ts.

// Envelope → pulses. Most of a capture is noise: its level and spread come from the quieter
// samples, and a capture counts only if its peak stands well clear of them (`minSnr` dB, and eight
// times the spread). Pulses shorter than two envelope windows are noise spikes and are merged away.
function pulses(mag, fs, { minSnr = 9 } = {}) {
  const n = mag.length;
  if (n < 64) return { pulses: [], snr: 0 };
  const win = Math.max(1, Math.round(fs * 10e-6)), env = new Float32Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += mag[i]; if (i >= win) acc -= mag[i - win]; env[i] = acc / Math.min(i + 1, win); }
  const sorted = Float32Array.from(env).sort(), q = (f) => sorted[Math.min(n - 1, Math.floor(n * f))];
  const noise = q(0.2), sigma = Math.max(1e-6, (q(0.4) - q(0.1)) / 1.03), peak = q(0.995);
  const snr = 20 * Math.log10((peak + 1e-9) / (noise + 1e-9));
  if (snr < minSnr || peak < noise + 8 * sigma) return { pulses: [], snr };
  const hi = noise + Math.max(5 * sigma, (peak - noise) * 0.5), lo = noise + Math.max(3 * sigma, (peak - noise) * 0.35), us = 1e6 / fs;
  // Runs of high and low, in samples.
  const runs = [];
  let state = env[0] > hi ? 1 : 0, start = 0;
  for (let i = 1; i < n; i++) {
    const next = state ? env[i] > lo : env[i] > hi;
    if (next === !!state) continue;
    runs.push([state, i - start]);
    state = next ? 1 : 0;
    start = i;
  }
  runs.push([state, n - start]);
  // Merge spikes (short runs of either level) into their neighbours.
  const minRun = 2 * win, merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && (r[1] < minRun || last[0] === r[0])) { last[1] += r[1]; continue; }
    merged.push(r.slice());
  }
  const out = [];
  let i = merged.length && merged[0][0] === 0 ? 1 : 0;
  for (; i < merged.length; i += 2) {
    const high = merged[i][1] * us, low = i + 1 < merged.length ? merged[i + 1][1] * us : Infinity;
    out.push({ high, low });
  }
  return { pulses: out, snr };
}

// Bursts: runs of pulses separated by a gap of more than `gapUs` or 60 times the median pulse
// (longer than the sync gap between a remote's repeats, 31 pulse widths, so repeats stay together).
function bursts(list, { gapUs = 20000 } = {}) {
  if (!list.length) return [];
  const highs = list.map((p) => p.high).sort((a, b) => a - b), med = highs[highs.length >> 1];
  const limit = Math.min(60000, Math.max(gapUs, med * 60));
  const out = [];
  let cur = [];
  for (const p of list) {
    cur.push(p);
    if (p.low > limit) { if (cur.length >= 4) out.push(cur); cur = []; }
  }
  if (cur.length >= 4) out.push(cur);
  return out;
}

// Two clusters of durations: the threshold between them, or null if they're one cluster.
function split(values) {
  const v = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (v.length < 4) return null;
  let best = null;
  for (let i = 1; i < v.length; i++) {
    const r = v[i] / Math.max(1, v[i - 1]);
    if (r > 1.5 && (!best || r > best.r)) best = { r, t: (v[i] + v[i - 1]) / 2, short: v[i - 1], long: v[i] };
  }
  if (!best) return null;
  const shorts = v.filter((x) => x < best.t), longs = v.filter((x) => x >= best.t);
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  return { t: best.t, short: avg(shorts), long: avg(longs) };
}

// Rows of bits, split where a gap is far longer than the rest (a sync gap between repeats).
function rowsOf(burst, bitOf) {
  const lows = burst.map((p) => p.low).filter(Number.isFinite).sort((a, b) => a - b);
  const typical = lows[Math.floor(lows.length * 0.5)] || 0;
  const rows = [];
  let row = '';
  burst.forEach((p, i) => {
    // A pulse followed by a sync gap is the sync symbol (EV1527, PT2262), not a bit.
    const sync = !Number.isFinite(p.low) || (p.low > typical * 6 && p.low > 1500);
    if (!sync) row += bitOf(p);
    if (sync || i === burst.length - 1) { if (row.length >= 4) rows.push(row); row = ''; }
  });
  return rows;
}

const bitsToHex = (s) => {
  let h = '';
  for (let i = 0; i < s.length; i += 4) h += parseInt(s.slice(i, i + 4).padEnd(4, '0'), 2).toString(16);
  return h;
};

// One burst → { scheme, short, long, rows: [{ bits, count }], bits (the most repeated row), ev1527? }.
function decodeBurst(burst) {
  const highs = burst.map((p) => p.high), lows = burst.map((p) => p.low);
  const hs = split(highs);
  const res = { scheme: 'unknown', pulses: burst.length, short: 0, long: 0, rows: [], bits: '' };
  let rows = [];
  if (hs && hs.long / hs.short > 1.6 && hs.long / hs.short < 6) {
    res.scheme = 'PWM'; res.short = hs.short; res.long = hs.long;
    rows = rowsOf(burst, (p) => (p.high > hs.t ? '1' : '0'));
  } else {
    const ls = split(lows.filter((l) => l < 20000));
    if (ls && ls.long / ls.short > 1.5) {
      res.scheme = 'PPM'; res.short = ls.short; res.long = ls.long;
      rows = rowsOf(burst, (p) => (p.low > ls.t ? '1' : '0'));
    } else {
      res.short = highs.reduce((s, x) => s + x, 0) / highs.length;
      return res;
    }
  }
  const counts = new Map();
  for (const r of rows) counts.set(r, (counts.get(r) || 0) + 1);
  res.rows = [...counts.entries()].map(([bits, count]) => ({ bits, count })).sort((a, b) => b.count - a.count || b.bits.length - a.bits.length);
  res.bits = res.rows.length ? res.rows[0].bits : '';
  // EV1527 / PT2262-style learning remotes: 24 bits, long pulses three times the short ones.
  if (res.scheme === 'PWM' && res.bits.length === 24 && res.long / res.short > 2.2 && res.long / res.short < 4.2) {
    res.ev1527 = { address: parseInt(res.bits.slice(0, 20), 2), key: parseInt(res.bits.slice(20), 2) };
  }
  return res;
}

// ── Records ─────────────────────────────────────────────────────────────────────────────────
// The capture file form: 'O' 'K', version 1, scheme (0 unknown, 1 PWM, 2 PPM), bit count (u16),
// short and long (µs, u16), frequency (kHz, u32), repeats (u8), then the bits packed MSB first.
const SCHEMES = ['unknown', 'PWM', 'PPM'];
function encodeRecord(d, freqHz) {
  const nb = d.bits.length, out = new Uint8Array(15 + Math.ceil(nb / 8));
  const dv = new DataView(out.buffer);
  out[0] = 0x4f; out[1] = 0x4b; out[2] = 1; out[3] = Math.max(0, SCHEMES.indexOf(d.scheme));
  dv.setUint16(4, nb, true); dv.setUint16(6, Math.min(65535, Math.round(d.short)), true); dv.setUint16(8, Math.min(65535, Math.round(d.long)), true);
  dv.setUint32(10, Math.round((freqHz || 0) / 1000), true); out[14] = Math.min(255, (d.rows[0] && d.rows[0].count) || 1);
  for (let i = 0; i < nb; i++) if (d.bits[i] === '1') out[15 + (i >> 3)] |= 0x80 >> (i & 7);
  return out;
}
function decodeRecord(b) {
  if (b.length < 15 || b[0] !== 0x4f || b[1] !== 0x4b || b[2] !== 1) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const nb = Math.min(dv.getUint16(4, true), (b.length - 15) * 8);
  let bits = '';
  for (let i = 0; i < nb; i++) bits += (b[15 + (i >> 3)] >> (7 - (i & 7))) & 1;
  const d = { scheme: SCHEMES[b[3]] || 'unknown', short: dv.getUint16(6, true), long: dv.getUint16(8, true), bits, rows: [{ bits, count: b[14] }] };
  if (d.scheme === 'PWM' && nb === 24 && d.long / d.short > 2.2 && d.long / d.short < 4.2) d.ev1527 = { address: parseInt(bits.slice(0, 20), 2), key: parseInt(bits.slice(20), 2) };
  return { d, freq: dv.getUint32(10, true) * 1000 };
}

const node = (label, start, end, children) => (children && children.length ? { label, start, end, children } : { label, start, end });
function dissect(d, freqHz, bytes) {
  const nb = d.bits.length, hexBits = bitsToHex(d.bits), repeats = (d.rows[0] && d.rows[0].count) || 1;
  const fields = { ook: true, 'ook.scheme': d.scheme, 'ook.bits': nb, 'ook.data': hexBits, 'ook.repeats': repeats, 'ook.short_us': Math.round(d.short), 'ook.long_us': Math.round(d.long) };
  if (freqHz) fields['ook.freq_mhz'] = Math.round(freqHz / 1e3) / 1e3;
  const kids = [
    node(`Modulation: ${d.scheme === 'PWM' ? 'pulse width' : d.scheme === 'PPM' ? 'pulse distance' : 'unknown'} (${d.scheme})`, 3, 4),
    node(`Short: ${Math.round(d.short)} µs${d.long ? `, long: ${Math.round(d.long)} µs` : ''}`, 6, 10),
    node(`Bits (${nb}): ${d.bits || '—'}`, 15, bytes ? bytes.length : 15),
    node(`Data: ${hexBits || '—'}`, 15, bytes ? bytes.length : 15),
    node(`Repeats: ${repeats}`, 14, 15),
  ];
  if (freqHz) kids.unshift(node(`Frequency: ${(freqHz / 1e6).toFixed(3)} MHz`, 10, 14));
  let info = `${d.scheme} ${nb} bits${hexBits ? ` ${hexBits}` : ''}${repeats > 1 ? ` ×${repeats}` : ''}`;
  if (d.ev1527) {
    const a = d.ev1527.address.toString(16).padStart(5, '0'), k = d.ev1527.key.toString(16);
    fields['ook.ev1527.address'] = a; fields['ook.ev1527.key'] = k;
    kids.push(node(`EV1527 remote: address 0x${a}, key 0x${k}`, 15, bytes ? bytes.length : 15));
    info += ` (EV1527 remote 0x${a}, key ${k})`;
  }
  return { src: freqHz ? `${(freqHz / 1e6).toFixed(3)} MHz` : 'OOK', dst: 'broadcast', info, tree: [node('On-off keyed burst', 0, bytes ? bytes.length : 0, kids)], fields };
}

// ── Transmitter (tests) ─────────────────────────────────────────────────────────────────────
// Magnitudes at fs for an EV1527 frame (sync, then 24 PWM bits), `repeats` times.
function modulateEv1527(bits, fs, { t = 350, repeats = 4, amp = 1, noise = 0.05, rng = Math.random } = {}) {
  const segs = [];
  for (let r = 0; r < repeats; r++) {
    segs.push([1, t], [0, 31 * t]);
    for (const b of bits) segs.push(b === '1' ? [1, 3 * t] : [1, t], b === '1' ? [0, t] : [0, 3 * t]);
  }
  segs.push([1, t], [0, 31 * t]);
  const total = segs.reduce((s, x) => s + x[1], 0), n = Math.ceil((total * fs) / 1e6) + 200, m = new Float32Array(n);
  let pos = 100;
  for (const [on, us] of segs) { const len = Math.round((us * fs) / 1e6); if (on) for (let i = pos; i < pos + len && i < n; i++) m[i] = amp; pos += len; }
  for (let i = 0; i < n; i++) m[i] = Math.abs(m[i] + noise * (rng() * 2 - 1));
  return m;
}

exports.pulses = pulses;
exports.bursts = bursts;
exports.decodeBurst = decodeBurst;
exports.bitsToHex = bitsToHex;
exports.encodeRecord = encodeRecord;
exports.decodeRecord = decodeRecord;
exports.dissect = dissect;
exports.modulateEv1527 = modulateEv1527;
