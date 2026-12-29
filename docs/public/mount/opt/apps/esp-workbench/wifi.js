// ESP Workbench: Wi-Fi frames from I/Q samples: what is in the air, and the parts of it nobody
// encrypts (network names, addresses, frame types).
//   - dsss(iq, fs): 802.11b at 1 and 2 Mbit/s, which 2.4 GHz access points send their beacons in.
//     Works from 11 MS/s up. 5.5 and 11 Mbit/s frames are noticed (rate and length), not read.
//   - ofdm(iq20): 802.11a/g at 6–54 Mbit/s, from 20 MS/s samples; n / ac / ax frames are told apart
//     by their headers and not read further.
//   - Both give [{ at, end, rate, length, bytes, whole, fcsOk, snr, cfo, format }]. A snapshot may
//     end before the frame does: then `whole` is false and `bytes` is its beginning.
//   - dissect(bytes): the Wireshark-style tree of a frame's header, beacons with their network.
// Written from IEEE 802.11-2020 (clauses 15, 17, 9). Tests: testing/unit/esp-radio.test.ts.
// SECURITY: frames come from strangers: every read is bounds-checked, names are only ever text.

let load = null;
const setDeps = (loader) => { load = loader; };
const DSP = () => load('dsp');

// ── Checks ──────────────────────────────────────────────────────────────────────────────────
// The frame check sequence is zlib's CRC-32, last four bytes, least significant first.
const fcsOk = (b) => b.length >= 5 && load('espsdr').crc32(b, 0, b.length - 4) === ((b[b.length - 4] | (b[b.length - 3] << 8) | (b[b.length - 2] << 16) | (b[b.length - 1] << 24)) >>> 0);
function withFcs(bytes) { const c = load('espsdr').crc32(bytes), out = new Uint8Array(bytes.length + 4); out.set(bytes); for (let i = 0; i < 4; i++) out[bytes.length + i] = (c >>> (8 * i)) & 255; return out; }
const bytesFrom = (bits, from, n) => { const out = new Uint8Array(n); for (let i = 0; i < n * 8; i++) out[i >> 3] |= bits[from + i] << (i & 7); return out; };
const bitsOf = (bytes) => { const out = new Uint8Array(bytes.length * 8); for (let i = 0; i < out.length; i++) out[i] = (bytes[i >> 3] >> (i & 7)) & 1; return out; };

// ── 802.11b: 1 and 2 Mbit/s ─────────────────────────────────────────────────────────────────
// Every 1 µs symbol is the same 11 chips; the phase step between symbols holds one or two bits.
const BARKER = [1, -1, 1, 1, -1, 1, 1, 1, -1, -1, -1];
const SFD_LONG = 0xf3a0, SFD_SHORT = 0x05cf;
const DSSS_RATES = { 0x0a: 1, 0x14: 2, 0x37: 5.5, 0x6e: 11 };
// The PLCP header's CRC-16 (x^16 + x^12 + x^5 + 1, ones first, inverted), bits as sent.
function crc16(bits) {
  let r = 0xffff;
  for (const b of bits) { const t = ((r >> 15) & 1) ^ b; r = (r << 1) & 0xffff; if (t) r ^= 0x1021; }
  return ~r & 0xffff;
}
function chips(fs) {
  const S = Math.round(fs / 1e6), t = new Float32Array(S);
  // Each sample holds the chips its time covers.
  for (let i = 0; i < S; i++) for (let k = 0; k < 8; k++) t[i] += BARKER[Math.min(10, Math.floor(((i + (k + 0.5) / 8) * 11) / S))] / 8;
  return t;
}

function dsss(iq, fs) {
  const S = Math.round(fs / 1e6), n = iq.length >> 1, out = [];
  if (S < 11 || Math.abs(fs / 1e6 - S) > 1e-3 || n < S * 160) return out;
  const t = chips(fs), N = n - S + 1, re = new Float32Array(N), im = new Float32Array(N), en = new Float32Array(N);
  let e = 0, tt = 0;
  for (let k = 0; k < S; k++) { tt += t[k] * t[k]; e += iq[2 * k] ** 2 + iq[2 * k + 1] ** 2; }
  for (let i = 0; i < N; i++) {
    let a = 0, b = 0;
    for (let k = 0, j = 2 * i; k < S; k++, j += 2) { a += t[k] * iq[j]; b += t[k] * iq[j + 1]; }
    re[i] = a; im[i] = b; en[i] = e;
    if (i + S < n) e += iq[2 * (i + S)] ** 2 + iq[2 * (i + S) + 1] ** 2 - iq[2 * i] ** 2 - iq[2 * i + 1] ** 2;
  }
  // How much of each symbol's energy the chips explain, over 24 symbols, at every timing.
  const M = Math.floor(N / S), BLOCK = 24;
  let from = 0;
  for (let b = 0; b + BLOCK <= M; b += BLOCK / 2) {
    if (b < from) continue;
    let best = 0, phase = 0;
    for (let p = 0; p < S; p++) {
      let c = 0, w = 1e-20;
      for (let k = b; k < b + BLOCK; k++) { const i = k * S + p; if (i >= N) break; c += re[i] * re[i] + im[i] * im[i]; w += en[i]; }
      const v = c / (w * tt);
      if (v > best) { best = v; phase = p; }
    }
    if (best < 0.35) continue;
    const f = dsssFrame(re, im, en, tt, S, b, phase, M, N);
    if (f) { out.push({ ...f, cfo: f.cfo, format: '802.11b' }); from = Math.ceil(f.end / S); }
  }
  return out;
}

// One frame around symbol `b0` with timing `phase`.
function dsssFrame(re, im, en, tt, S, b0, phase, M, N) {
  const at = (k) => k * S + phase, good = (k) => { const i = at(k); return i >= 0 && i < N && (re[i] ** 2 + im[i] ** 2) / ((en[i] + 1e-20) * tt) > 0.2; };
  // Back to where these symbols begin.
  let first = b0;
  for (let miss = 0; first > 0 && miss < 6;) { if (good(first - 1)) { first--; miss = 0; } else { first--; miss++; if (miss === 6) first += 6; } if (at(first) < 0) { first++; break; } }
  const steps = (from, to) => { const d = []; for (let k = from + 1; k <= to; k++) { const i = at(k), j = at(k - 1); if (i >= N || j < 0) break; d.push([re[i] * re[j] + im[i] * im[j], im[i] * re[j] - re[i] * im[j]]); } return d; };
  // The carrier's offset turns every step by the same angle: doubling the angle removes the bits.
  const head = steps(first, Math.min(M - 1, first + 200));
  if (head.length < 60) return null;
  let sr = 0, si = 0;
  for (const [a, b] of head) { const m = Math.hypot(a, b) + 1e-20; sr += (a * a - b * b) / m; si += (2 * a * b) / m; }
  const w = Math.atan2(si, sr) / 2, cw = Math.cos(w), sw = Math.sin(w);
  let reg = 0;
  const descramble = (bit) => { const o = bit ^ ((reg >> 3) & 1) ^ ((reg >> 6) & 1); reg = ((reg << 1) | bit) & 0x7f; return o; };
  const raw = head.map(([a, b]) => (a * cw + b * sw < 0 ? 1 : 0)), data = raw.map(descramble);
  // The start mark, after a run of ones (or zeros, for the short form).
  let word = 0, mark = -1, short = false;
  for (let i = 0; i < data.length; i++) {
    word = ((word >>> 1) | (data[i] << 15)) & 0xffff;
    if (i < 30) continue;
    if (word === SFD_LONG || word === SFD_SHORT) {
      let same = 0;
      for (let k = i - 16; k > i - 28 && k >= 0; k--) if (data[k] === (word === SFD_LONG ? 1 : 0)) same++;
      if (same >= 11) { mark = i + 1; short = word === SFD_SHORT; break; }
    }
  }
  if (mark < 0) return null;
  // Phase steps from here on, as bits: one per symbol, or two (00 0°, 01 90°, 11 180°, 10 270°).
  let k = first + mark, spin = w;
  reg = 0;
  for (let i = Math.max(0, mark - 7); i < mark; i++) reg = ((reg << 1) | raw[i]) & 0x7f;
  let errSum = 0, errN = 0;
  const take = (count, two) => {
    const bits = [];
    while (bits.length < count) {
      k++;
      const i = at(k), j = at(k - 1);
      if (i >= N) return bits;
      const a = re[i] * re[j] + im[i] * im[j], b = im[i] * re[j] - re[i] * im[j];
      let ph = Math.atan2(b, a) - spin;
      ph = Math.atan2(Math.sin(ph), Math.cos(ph));
      const unit = two ? Math.PI / 2 : Math.PI, q = Math.round(ph / unit), err = ph - q * unit;
      spin += 0.02 * err; errSum += err * err; errN++;
      if (!two) bits.push(descramble(q & 1));
      else { const s = q & 3; bits.push(descramble(s >> 1)); bits.push(descramble(s === 1 || s === 2 ? 1 : 0)); }
    }
    return bits;
  };
  const h = take(48, short);
  if (h.length < 48) return null;
  let sent = 0;
  for (let i = 0; i < 16; i++) sent = (sent << 1) | h[32 + i];
  if (crc16(h.slice(0, 32)) !== sent) return null;
  const v = bytesFrom(h, 0, 4), rate = DSSS_RATES[v[0]], us = v[2] | (v[3] << 8);
  if (!rate || !us) return null;
  const length = rate === 11 ? Math.floor((us * 11) / 8) - ((v[1] >> 7) & 1) : Math.floor((us * rate) / 8), dataAt = at(k + 1), end = dataAt + us * S;
  const frame = { at: at(first), end, rate, length, whole: false, fcsOk: false, cfo: (w / (2 * Math.PI)) * 1e6, short, bytes: new Uint8Array(0) };
  if (rate <= 2) {
    const bits = take(length * 8, rate === 2), got = Math.min(length, bits.length >> 3);
    frame.bytes = bytesFrom(bits, 0, got); frame.whole = got === length; frame.fcsOk = frame.whole && fcsOk(frame.bytes);
  }
  frame.snr = -10 * Math.log10(errSum / Math.max(1, errN) + 1e-6);
  return frame;
}

// The transmitter (examples, tests): a long-preamble frame at 1 Mbit/s, `fs` a whole number of MHz.
function modulateDsss(bytes, fs, { amp = 0.5, cfo = 0, phase = 0 } = {}) {
  const S = Math.round(fs / 1e6), us = bytes.length * 8, head = [...bitsOf(Uint8Array.of(0x0a, 0, us & 255, us >> 8))], crc = crc16(head);
  const plain = [...new Array(128).fill(1), ...Array.from({ length: 16 }, (_, i) => (SFD_LONG >> i) & 1), ...head, ...Array.from({ length: 16 }, (_, i) => (crc >> (15 - i)) & 1), ...bitsOf(bytes)];
  const t = chips(fs), iq = new Float32Array(2 * S * (plain.length + 1)), w = (2 * Math.PI * cfo) / fs;
  let reg = 0x1b, sign = 1;
  for (let k = 0; k <= plain.length; k++) {
    if (k) { const b = plain[k - 1] ^ ((reg >> 3) & 1) ^ ((reg >> 6) & 1); reg = ((reg << 1) | b) & 0x7f; if (b) sign = -sign; }
    for (let i = 0; i < S; i++) { const j = k * S + i, v = amp * sign * t[i], a = w * j + phase; iq[2 * j] = v * Math.cos(a); iq[2 * j + 1] = v * Math.sin(a); }
  }
  return iq;
}

// ── 802.11a/g: OFDM ─────────────────────────────────────────────────────────────────────────
// 64 carriers 312.5 kHz apart at 20 MS/s: 48 with data, 4 pilots; a symbol is 16 + 64 samples.
const LTF = [1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 0, 1, -1, -1, 1, 1, -1, 1, -1, 1, -1, -1, -1, -1, -1, 1, 1, -1, -1, 1, -1, 1, -1, 1, 1, 1, 1];
const PILOTS = [-21, -7, 7, 21], PILOT_SIGNS = [1, 1, 1, -1];
const CARRIERS = Array.from({ length: 53 }, (_, i) => i - 26).filter((c) => c && !PILOTS.includes(c));
// [Mbit/s, bits per carrier, bits per symbol before and after the code, kept bits of the code]
const OFDM_RATES = { 0b1101: [6, 1, 48, 24, '11'], 0b1111: [9, 1, 48, 36, '111001'], 0b0101: [12, 2, 96, 48, '11'], 0b0111: [18, 2, 96, 72, '111001'], 0b1001: [24, 4, 192, 96, '11'], 0b1011: [36, 4, 192, 144, '111001'], 0b0001: [48, 6, 288, 192, '1110'], 0b0011: [54, 6, 288, 216, '111001'] };
const bin = (c) => (c + 64) % 64;
// The scrambler (x^7 + x^4 + 1): 127 bits, all ones first. Its signs also flip the pilots.
const SCRAMBLE = (() => { const s = new Uint8Array(127); let r = 0x7f; for (let i = 0; i < 127; i++) { const b = ((r >> 6) ^ (r >> 3)) & 1; r = ((r << 1) | b) & 0x7f; s[i] = b; } return s; })();

let LTF_TIME = null;
function ltfTime() {
  if (LTF_TIME) return LTF_TIME;
  const re = new Float64Array(64), im = new Float64Array(64);
  for (let i = 0; i < 53; i++) re[bin(i - 26)] = LTF[i];
  // An inverse transform is a forward one with the ends swapped.
  DSP().fft(im, re);
  LTF_TIME = { re: Float32Array.from(re, (v) => v / 64), im: Float32Array.from(im, (v) => v / 64) };
  return LTF_TIME;
}
const interleaver = (cbps, bpsc) => {
  const s = Math.max(1, bpsc / 2), map = new Uint16Array(cbps);
  for (let k = 0; k < cbps; k++) { const i = (cbps / 16) * (k % 16) + Math.floor(k / 16); map[k] = s * Math.floor(i / s) + ((i + cbps - Math.floor((16 * i) / cbps)) % s); }
  return map;
};
const parity = (v) => { v ^= v >> 4; v ^= v >> 2; return (v ^ (v >> 1)) & 1; };

// The best path through the code (rate 1/2, 64 states, 133/171): soft bits (+ = 0) → bits.
function viterbi(soft, n) {
  let m = new Float32Array(64).fill(-1e9), next = new Float32Array(64);
  m[0] = 0;
  const from = new Uint8Array(n * 64), A = new Int8Array(128), B = new Int8Array(128);
  for (let r = 0; r < 128; r++) { A[r] = parity(r & 0o133) ? -1 : 1; B[r] = parity(r & 0o171) ? -1 : 1; }
  // The register holds the new bit on top: state = the last six bits, newest highest.
  for (let i = 0; i < n; i++) {
    const x = soft[2 * i], y = soft[2 * i + 1];
    for (let s = 0; s < 64; s++) {
      const b = s >> 5, p0 = (s & 31) << 1, r0 = (b << 6) | p0;
      const v0 = m[p0] + A[r0] * x + B[r0] * y, v1 = m[p0 | 1] + A[r0 | 1] * x + B[r0 | 1] * y;
      if (v1 > v0) { next[s] = v1; from[i * 64 + s] = 1; } else next[s] = v0;
    }
    const t = m; m = next; next = t;
    if ((i & 255) === 255) { let top = -1e9; for (let s = 0; s < 64; s++) if (m[s] > top) top = m[s]; for (let s = 0; s < 64; s++) m[s] -= top; }
  }
  let s = 0;
  for (let k = 1; k < 64; k++) if (m[k] > m[s]) s = k;
  const out = new Uint8Array(n);
  for (let i = n - 1; i >= 0; i--) { out[i] = s >> 5; s = ((s & 31) << 1) | from[i * 64 + s]; }
  return out;
}

// Soft bits of one carrier's point (levels ±1; ±1 ±3; ±1 … ±7), + for a 0 bit.
function softBits(v, bpsc, w, out, o) {
  if (bpsc === 1) { out[o] = -v * w; return; }
  out[o] = -v * w;
  if (bpsc === 4) out[o + 1] = (Math.abs(v) - 2) * w;
  if (bpsc === 6) { out[o + 1] = (Math.abs(v) - 4) * w; out[o + 2] = (Math.abs(Math.abs(v) - 4) - 2) * w; }
}

function ofdm(iq) {
  const n = iq.length >> 1, out = [];
  if (n < 400) return out;
  // The preamble repeats every 16 samples for 8 µs.
  let cr = 0, ci = 0, p = 0, run = 0, i = 0;
  const L = 48;
  const add = (k, g) => { const a = iq[2 * k], b = iq[2 * k + 1], c = iq[2 * k + 32], d = iq[2 * k + 33]; cr += g * (a * c + b * d); ci += g * (a * d - b * c); p += g * (c * c + d * d); };
  const restart = (k) => { i = k; cr = 0; ci = 0; p = 0; run = 0; for (let j = k; j < k + L && j + 16 < n; j++) add(j, 1); };
  restart(0);
  while (i + L + 17 < n) {
    if (cr * cr + ci * ci > 0.36 * p * p && p > 1e-9) run++; else run = 0;
    if (run >= 40) {
      const f = ofdmFrame(iq, i - run, Math.atan2(ci, cr) / 16, n);
      if (f) { out.push(f); const skip = Math.max(i + 80, Math.min(f.end, n)); if (skip + 400 >= n) break; restart(skip); continue; }
      restart(i + 60); continue;
    }
    add(i, -1); add(i + L, 1); i++;
  }
  return out;
}

function ofdmFrame(iq, start, coarse, n) {
  const T = ltfTime(), lo = Math.max(0, start + 40), hi = Math.min(n - 130, start + 330);
  if (hi - lo < 20) return null;
  // Two copies of the long training symbol: the best pair, 64 samples apart.
  const m = new Float32Array(hi - lo + 64);
  for (let i = 0; i < m.length; i++) {
    let a = 0, b = 0, e = 1e-20;
    for (let k = 0, j = 2 * (lo + i); k < 64; k++, j += 2) {
      const c = Math.cos(coarse * k), s = -Math.sin(coarse * k), x = iq[j] * c - iq[j + 1] * s, y = iq[j] * s + iq[j + 1] * c;
      a += x * T.re[k] + y * T.im[k]; b += y * T.re[k] - x * T.im[k]; e += x * x + y * y;
    }
    m[i] = (a * a + b * b) / e;
  }
  let best = 0, at = -1;
  for (let i = 0; i + 64 < m.length; i++) { const v = m[i] + m[i + 64]; if (v > best) { best = v; at = lo + i; } }
  let ee = 0;
  for (let k = 0; k < 64; k++) ee += T.re[k] ** 2 + T.im[k] ** 2;
  if (at < 0 || best / (2 * ee) < 0.35) return null;
  let a = 0, b = 0;
  for (let k = at; k < at + 64; k++) { const j = 2 * k; a += iq[j] * iq[j + 128] + iq[j + 1] * iq[j + 129]; b += iq[j] * iq[j + 129] - iq[j + 1] * iq[j + 128]; }
  const fine = Math.atan2(b, a) / 64, turns = Math.round(((coarse - fine) * 64) / (2 * Math.PI)), w = fine + (turns * 2 * Math.PI) / 64;
  // A few samples early: inside the guard interval, away from the next symbol.
  const EARLY = 3, fr = new Float64Array(64), fi = new Float64Array(64);
  const symbol = (o) => {
    for (let k = 0; k < 64; k++) { const j = 2 * (o + k), ph = -w * (o + k - at), c = Math.cos(ph), s = Math.sin(ph); fr[k] = iq[j] * c - iq[j + 1] * s; fi[k] = iq[j] * s + iq[j + 1] * c; }
    DSP().fft(fr, fi);
  };
  const hr = new Float32Array(53), hi2 = new Float32Array(53);
  let noise = 0, power = 0;
  symbol(at - EARLY);
  const r1 = fr.slice(), i1 = fi.slice();
  symbol(at + 64 - EARLY);
  for (let c = 0; c < 53; c++) { if (c === 26) continue; const k = bin(c - 26); hr[c] = ((r1[k] + fr[k]) / 2) * LTF[c]; hi2[c] = ((i1[k] + fi[k]) / 2) * LTF[c]; noise += ((r1[k] - fr[k]) ** 2 + (i1[k] - fi[k]) ** 2) / 2; power += hr[c] ** 2 + hi2[c] ** 2; }
  const snr = 10 * Math.log10(power / (noise + 1e-20)), base = at + 128 - EARLY;
  // Symbol s after the training: its 48 points, straightened by the pilots.
  const points = (s) => {
    const o = base + 80 * s + 16;
    if (o + 64 > n) return null;
    symbol(o);
    const eq = (c) => { const i = c + 26, k = bin(c), g = hr[i] ** 2 + hi2[i] ** 2 + 1e-20; return [(fr[k] * hr[i] + fi[k] * hi2[i]) / g, (fi[k] * hr[i] - fr[k] * hi2[i]) / g, g]; };
    const sign = SCRAMBLE[s % 127] ? -1 : 1, ps = PILOTS.map((c, i) => { const [x, y, g] = eq(c), v = sign * PILOT_SIGNS[i]; return [x * v, y * v, g, c]; });
    // Common phase, and its slope over the carriers (the clocks differ a little).
    let x = 0, y = 0;
    for (const q of ps) { x += q[0] * q[2]; y += q[1] * q[2]; }
    const ph = Math.atan2(y, x), mag = Math.hypot(x, y) / ps.reduce((k, q) => k + q[2], 0);
    let num = 0, den = 0;
    for (const q of ps) { const d = Math.atan2(q[1] * Math.cos(ph) - q[0] * Math.sin(ph), q[0] * Math.cos(ph) + q[1] * Math.sin(ph)); num += d * q[3] * q[2]; den += q[3] * q[3] * q[2]; }
    const slope = num / den;
    return { mag, pts: CARRIERS.map((c) => { const [u, v, g] = eq(c), t = -(ph + slope * c), cc = Math.cos(t), ss = Math.sin(t); return [u * cc - v * ss, u * ss + v * cc, g]; }) };
  };
  const decode = (syms, bpsc, cbps, keep) => {
    const map = interleaver(cbps, bpsc), scale = { 1: 1, 2: Math.SQRT2, 4: Math.sqrt(10), 6: Math.sqrt(42) }[bpsc], half = Math.max(1, bpsc / 2), soft = [], buf = new Float32Array(cbps);
    let g0 = 0;
    for (const p of syms[0]) g0 += p[2] / 48;
    for (const pts of syms) {
      pts.forEach(([x, y, g], c) => { const o = c * bpsc, k = g / (g0 + 1e-20); softBits(x * scale, bpsc === 2 ? 1 : bpsc, k, buf, o); if (bpsc > 1) softBits(y * scale, bpsc === 2 ? 1 : bpsc, k, buf, o + half); });
      for (let k = 0; k < cbps; k++) soft.push(buf[map[k]]);
    }
    const full = [];
    for (let i = 0, k = 0; i < soft.length; k++) full.push(keep[k % keep.length] === '1' ? soft[i++] : 0);
    if (full.length & 1) full.push(0);
    return viterbi(full, full.length >> 1);
  };
  const s0 = points(0);
  if (!s0) return null;
  const sig = decode([s0.pts], 1, 48, '11'), code = (sig[0] << 3) | (sig[1] << 2) | (sig[2] << 1) | sig[3], R = OFDM_RATES[code];
  let length = 0, par = 0;
  for (let i = 0; i < 12; i++) length |= sig[5 + i] << i;
  for (let i = 0; i < 18; i++) par ^= sig[i];
  if (!R || par || sig[4] || length < 5 || sig.slice(18, 24).some((v) => v)) return null;
  const [rate, bpsc, cbps, dbps, keep] = R, symbols = Math.ceil((16 + 8 * length + 6) / dbps);
  const f = { at: start, rate, length, snr, cfo: (w / (2 * Math.PI)) * 20e6, format: '802.11a/g', bytes: new Uint8Array(0), whole: false, fcsOk: false, end: base + 80 * (symbols + 1) };
  // Newer formats hide behind a 6 Mbit/s header whose next symbols are turned by 90° (n: the
  // first two; ac: the second), or are the header again (ax and be).
  if (rate === 6) {
    const s1 = points(1), s2 = points(2), quad = (s) => { let x = 0, y = 0; for (const [u, v, g] of s.pts) { x += u * u * g; y += v * v * g; } return y / (x + y + 1e-20); };
    if (s1) {
      const again = decode([s1.pts], 1, 48, '11');
      if (length % 3 !== 0 && again.every((v, i) => v === sig[i])) return { ...f, format: '802.11ax or be', rate: null };
      const q1 = quad(s1), q2 = s2 ? quad(s2) : 0;
      if (q1 > 0.75) return { ...f, ...htSignal(s1, s2, decode), format: '802.11n' };
      if (q2 > 0.75) return { ...f, format: '802.11ac', rate: null };
    }
  }
  const syms = [];
  for (let s = 1; s <= symbols; s++) { const p = points(s); if (!p) break; syms.push(p.pts); }
  if (!syms.length) return f;
  const bits = decode(syms, bpsc, cbps, keep);
  // The first seven bits were zeros before scrambling: they give the scrambler's state.
  let r = 0;
  for (let i = 0; i < 7; i++) r = (r << 1) | bits[i];
  const plain = new Uint8Array(bits.length);
  for (let i = 7; i < bits.length; i++) { const b = ((r >> 6) ^ (r >> 3)) & 1; r = ((r << 1) | b) & 0x7f; plain[i] = bits[i] ^ b; }
  const whole = syms.length === symbols, got = whole ? length : Math.max(0, Math.min(length, ((bits.length - 16) >> 3) - 1));
  f.bytes = bytesFrom(plain, 16, got); f.whole = whole; f.fcsOk = whole && fcsOk(f.bytes);
  return f;
}

// 802.11n's own header: 48 bits over two symbols, on the other axis, with a CRC-8.
function htSignal(s1, s2, decode) {
  if (!s2) return { rate: null };
  const turn = (s) => s.pts.map(([x, y, g]) => [y, -x, g]), b = decode([turn(s1), turn(s2)], 1, 48, '11');
  let c = 0xff;
  for (let i = 0; i < 34; i++) { const t = ((c >> 7) & 1) ^ b[i]; c = (c << 1) & 0xff; if (t) c ^= 0x07; }
  let sent = 0;
  for (let i = 0; i < 8; i++) sent = (sent << 1) | b[34 + i];
  if ((~c & 0xff) !== sent) return { rate: null };
  const num = (o, n) => { let v = 0; for (let i = 0; i < n; i++) v |= b[o + i] << i; return v; };
  const mcs = num(0, 7), wide = b[7], gi = b[31], per = [6.5, 13, 19.5, 26, 39, 52, 58.5, 65][mcs & 7] * ((mcs >> 3) + 1);
  return { mcs, rate: mcs < 32 ? Math.round(per * (wide ? 27 / 13 : 1) * (gi ? 10 / 9 : 1) * 10) / 10 : null, length: num(8, 16), wide: !!wide };
}

// ── All of a snapshot ───────────────────────────────────────────────────────────────────────
const channelMhz = (ch) => (ch === 14 ? 2484 : ch < 14 ? 2407 + 5 * ch : 5000 + 5 * ch);
const CHANNELS_5 = [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165];
// The channels a snapshot covers well enough: [{ channel, offset }], nearest first.
function channelsIn(centerHz, fs) {
  const list = centerHz < 3e9 ? Array.from({ length: 14 }, (_, i) => i + 1) : CHANNELS_5, room = Math.max(3.2e6, fs / 2 - 8.5e6);
  return list.map((channel) => ({ channel, offset: channelMhz(channel) * 1e6 - centerHz })).filter((c) => Math.abs(c.offset) <= room).sort((a, b) => Math.abs(a.offset) - Math.abs(b.offset));
}

// Every frame in `iq`, on every channel it covers: [{ …frame, channel, at (sample) }]. A frame heard
// on two channels (they overlap) is kept once, where it's clearest.
function demodulateSpan(iq, fs, centerHz) {
  const found = [], D = DSP();
  if (fs < 11e6) return found;
  for (const { channel, offset } of channelsIn(centerHz, fs)) {
    // 40 and 80 MS/s are brought down to 20, which holds a channel.
    let x = offset ? D.shift(iq, offset, fs) : iq;
    const r = fs / 20e6, k = r === 2 || r === 4 ? r : 1, keep = (f) => found.push({ ...f, at: f.at * k, end: f.end * k, channel });
    if (fs > 24e6) x = D.lowpass(x, fs, 10e6, 41, k);
    if (centerHz < 3e9) dsss(x, fs / k).forEach(keep);
    if (fs / k === 20e6) ofdm(x).forEach(keep);
  }
  const rank = (f) => (f.fcsOk ? 1000 : 0) + (f.snr || 0) + f.bytes.length / 1e4, kept = [];
  for (const f of found.sort((a, b) => rank(b) - rank(a))) if (!kept.some((k) => f.at < k.end && k.at < f.end && Math.abs(f.at - k.at) < fs * 20e-6)) kept.push(f);
  return kept.sort((a, b) => a.at - b.at);
}

// ── Frames ──────────────────────────────────────────────────────────────────────────────────
const MGMT = ['Association request', 'Association response', 'Reassociation request', 'Reassociation response', 'Probe request', 'Probe response', 'Timing advertisement', null, 'Beacon', 'ATIM', 'Disassociation', 'Authentication', 'Deauthentication', 'Action', 'Action (no ack)', null];
const CTRL = { 4: 'Beamforming report poll', 5: 'VHT NDP announcement', 7: 'Control wrapper', 8: 'Block ack request', 9: 'Block ack', 10: 'PS-Poll', 11: 'RTS', 12: 'CTS', 13: 'ACK', 14: 'CF-End', 15: 'CF-End + CF-Ack' };
const mac = (b, o) => Array.from(b.subarray(o, o + 6), (v) => v.toString(16).padStart(2, '0')).join(':');
const node = (label, start, end, children) => (children && children.length ? { label, start, end, children } : { label, start, end });
const textAt = (b, s, e) => new TextDecoder().decode(b.subarray(s, e)).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');

// The elements of a beacon or probe: network, channel, security.
function elements(b, from, to, out) {
  const tree = [];
  for (let o = from; o + 2 <= to;) {
    const id = b[o], len = b[o + 1], s = o + 2, e = s + len;
    if (e > to) { tree.push(node(`Element ${id}, cut off`, o, to)); break; }
    let label = `Element ${id} (${len} bytes)`;
    if (id === 0) { out.hidden = len === 0 || b.subarray(s, e).every((v) => !v); out.ssid = out.hidden ? '' : textAt(b, s, e); label = out.hidden ? 'Network name: hidden' : `Network name: ${out.ssid}`; } else if (id === 1 || id === 50) label = `Rates: ${Array.from(b.subarray(s, e), (v) => `${(v & 127) / 2}${v & 128 ? '*' : ''}`).join(' ')} Mbit/s`;
    else if (id === 3 && len >= 1) { out.channel = b[s]; label = `Channel: ${b[s]}`; } else if (id === 7 && len >= 3) label = `Country: ${textAt(b, s, s + 2)}`;
    else if (id === 48 && len >= 2) { out.rsn = rsn(b, s, e); label = `Security: ${out.rsn}`; } else if (id === 61 && len >= 1) { out.channel = out.channel || b[s]; out.n = true; label = `802.11n operation, channel ${b[s]}`; } else if (id === 45) { out.n = true; label = '802.11n capabilities'; } else if (id === 191) { out.ac = true; label = '802.11ac capabilities'; } else if (id === 255 && len >= 1 && b[s] === 35) { out.ax = true; label = '802.11ax capabilities'; } else if (id === 221 && len >= 4) {
      const oui = Array.from(b.subarray(s, s + 3), (v) => v.toString(16).padStart(2, '0')).join(':');
      if (oui === '00:50:f2' && b[s + 3] === 1) { out.wpa = true; label = 'Security: WPA'; } else if (oui === '00:50:f2' && b[s + 3] === 4) label = 'WPS'; else label = `Vendor ${oui} (${len} bytes)`;
    }
    tree.push(node(label, o, e)); o = e;
  }
  return tree;
}
// The key management a network asks for.
function rsn(b, s, e) {
  let o = s + 6;
  if (o + 2 > e) return 'WPA2';
  o += 2 + 4 * (b[o] | (b[o + 1] << 8));
  const n = o + 2 <= e ? b[o] | (b[o + 1] << 8) : 0, akm = new Set();
  for (let i = 0; i < n && o + 6 + 4 * i <= e; i++) akm.add(b[o + 5 + 4 * i]);
  const psk = akm.has(2) || akm.has(6) || akm.has(4), sae = akm.has(8) || akm.has(9) || akm.has(24), ent = akm.has(1) || akm.has(5) || akm.has(3), owe = akm.has(18);
  return owe ? 'OWE' : sae && psk ? 'WPA2/WPA3' : sae ? 'WPA3' : ent ? 'WPA2-Enterprise' : 'WPA2';
}

// A frame → { src, dst, info, tree, fields, network }. `whole`: false for a frame cut short.
function dissect(b, { whole = true, channel = null, rate = null, format = '', fcs = null, snr = null } = {}) {
  const f = {}, tree = [], radio = [];
  if (channel != null) { f['wlan_radio.channel'] = channel; radio.push(node(`Channel ${channel} (${channelMhz(channel)} MHz)`, 0, 0)); }
  if (rate != null) { f['wlan_radio.data_rate'] = rate; radio.push(node(`${rate} Mbit/s, ${format}`, 0, 0)); }
  if (snr != null) radio.push(node(`About ${Math.round(snr)} dB above the noise`, 0, 0));
  if (radio.length) tree.push(node('Radio', 0, 0, radio));
  if (b.length < 10) return { src: '', dst: '', info: 'Too short to read', tree, fields: f, network: null };
  const fc = b[0] | (b[1] << 8), type = (fc >> 2) & 3, sub = (fc >> 4) & 15, toDs = !!(b[1] & 1), fromDs = !!(b[1] & 2), locked = !!(b[1] & 0x40);
  const kind = type === 0 ? MGMT[sub] || `Management ${sub}` : type === 1 ? CTRL[sub] || `Control ${sub}` : type === 2 ? (sub & 4 ? (sub & 8 ? 'QoS null' : 'Null') : sub & 8 ? 'QoS data' : 'Data') : 'Extension';
  const end = whole && fcs !== false ? Math.max(10, b.length - 4) : b.length, has = (n) => b.length >= n;
  f['wlan.fc.type'] = type; f['wlan.fc.subtype'] = sub; f['wlan.fc.type_subtype'] = (type << 4) | sub;
  if (fcs != null) f['wlan.fcs_ok'] = fcs;
  const head = [node(`Type: ${kind}`, 0, 2), node(`Duration: ${b[2] | (b[3] << 8)} µs`, 2, 4)];
  const ra = mac(b, 4), ta = has(16) && !(type === 1 && (sub === 12 || sub === 13)) ? mac(b, 10) : '', a3 = has(22) && type !== 1 ? mac(b, 16) : '';
  f['wlan.ra'] = ra; if (ta) f['wlan.ta'] = ta;
  head.push(node(`To: ${ra}${ra === 'ff:ff:ff:ff:ff:ff' ? ' (everyone)' : ''}`, 4, 10));
  if (ta) head.push(node(`From: ${ta}`, 10, 16));
  let src = ta, dst = ra, bssid = '';
  if (type === 0) bssid = a3; else if (type === 2) { bssid = toDs ? (fromDs ? '' : ra) : fromDs ? ta : a3; if (fromDs && !toDs) src = a3 || ta; if (toDs && !fromDs) dst = a3 || ra; }
  if (bssid) { f['wlan.bssid'] = bssid; head.push(node(`Network (BSSID): ${bssid}`, type === 0 ? 16 : toDs ? 4 : fromDs ? 10 : 16, type === 0 ? 22 : toDs ? 10 : fromDs ? 16 : 22)); }
  if (locked) { f['wlan.fc.protected'] = true; head.push(node('Encrypted', 1, 2)); }
  tree.push(node(`802.11 ${kind}`, 0, Math.min(24, b.length), head));
  let info = kind, network = null;
  if (type === 0 && (sub === 8 || sub === 5) && has(36)) {
    const cap = b[34] | (b[35] << 8), n = { bssid, ssid: '', hidden: false, channel: null }, els = elements(b, 36, end, n);
    n.security = n.rsn ? (n.wpa && n.rsn === 'WPA2' ? 'WPA/WPA2' : n.rsn) : n.wpa ? 'WPA' : cap & 0x10 ? (whole ? 'WEP' : 'protected') : 'Open';
    n.channel = n.channel || channel; n.seen = els.length > 0 && !/cut off/.test(els[0].label);
    f['wlan.ssid'] = n.ssid; f['wlan.security'] = n.security; f['wlan.interval'] = b[32] | (b[33] << 8);
    tree.push(node(`Every ${(((b[32] | (b[33] << 8)) * 1.024)).toFixed(0)} ms, ${n.security}`, 24, 36)); tree.push(...els);
    info = `${kind} “${n.hidden ? 'hidden network' : n.ssid}”, channel ${n.channel ?? '?'}, ${n.security}`;
    if (n.seen) network = n;
  } else if (type === 0 && sub === 4 && has(26)) {
    const n = {}, els = elements(b, 24, end, n);
    tree.push(...els); if (n.ssid) f['wlan.ssid'] = n.ssid;
    info = n.ssid ? `Looks for “${n.ssid}”` : 'Looks for any network';
  } else if (type === 0 && (sub === 13 || sub === 14) && has(28) && b[24] === 127 && b[25] === 0x18 && b[26] === 0xfe && b[27] === 0x34) {
    // ESP-NOW: Espressif's vendor action frame (its element: 221, length, 18:fe:34, 4, version).
    const body = has(39) && b[32] === 221 ? Math.max(0, b[33] - 5) : null;
    f['wlan.espnow'] = true; tree.push(node('ESP-NOW', 24, end));
    info = `ESP-NOW${body != null ? `, ${body} bytes` : ''}${locked ? ', encrypted' : ''}`;
  } else if (type === 2) info = `${kind}${locked ? ', encrypted' : ''}`;
  if (whole && fcs != null) tree.push(node(`Check sum ${fcs ? 'right' : 'wrong'}`, Math.max(0, b.length - 4), b.length));
  if (!whole) { info += ' (cut short)'; f['wlan.cut'] = true; tree.push(node('The snapshot ended before the frame did', b.length, b.length)); }
  return { src: src || '', dst: dst || '', info, tree, fields: f, network };
}

// A beacon's bytes with its check sum, for the examples and the tests.
function beacon({ ssid = 'Workbench', bssid = '02:00:5e:10:20:30', channel = 6, seq = 1, secure = true } = {}) {
  const m = bssid.split(':').map((h) => parseInt(h, 16)), name = new TextEncoder().encode(ssid);
  const b = [0x80, 0, 0, 0, 255, 255, 255, 255, 255, 255, ...m, ...m, (seq << 4) & 255, (seq >> 4) & 255, 1, 2, 3, 4, 5, 0, 0, 0, 0x64, 0, secure ? 0x31 : 0x21, 4, 0, name.length, ...name, 1, 4, 0x82, 0x84, 0x8b, 0x96, 3, 1, channel];
  if (secure) b.push(48, 20, 1, 0, 0, 0x0f, 0xac, 4, 1, 0, 0, 0x0f, 0xac, 4, 1, 0, 0, 0x0f, 0xac, 2, 0, 0);
  return withFcs(Uint8Array.from(b));
}

exports.setDeps = setDeps;
exports.dsss = dsss;
exports.ofdm = ofdm;
exports.modulateDsss = modulateDsss;
exports.demodulateSpan = demodulateSpan;
exports.channelsIn = channelsIn;
exports.channelMhz = channelMhz;
exports.dissect = dissect;
exports.beacon = beacon;
exports.withFcs = withFcs;
exports.fcsOk = fcsOk;
exports.CARRIERS = CARRIERS;
exports.PILOTS = PILOTS;
exports.PILOT_SIGNS = PILOT_SIGNS;
exports.LTF = LTF;
exports.OFDM_RATES = OFDM_RATES;
exports.SCRAMBLE = SCRAMBLE;
exports.interleaver = interleaver;
