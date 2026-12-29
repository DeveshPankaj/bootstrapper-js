// ESP Workbench: Bluetooth Classic (headphones, car kits, keyboards) from I/Q. Its packets are
// scrambled and hop over 79 channels, but each begins with a sync word made from the lower half of
// the address (the LAP) of the device that leads the connection. That tells such a connection from
// another; nothing of what's sent is read.
//   - demodulate(iq, fs): `iq` centred on a channel → [{ at, lap, errors }].
//   - syncWord(lap): the 64 bits, in two 32-bit halves, first bit on air highest.
// Written from the Bluetooth Core Specification, Vol 2 Part B 6.3.3. Tests:
// testing/unit/esp-radio.test.ts (the specification's sample sync words).

let load = null;
const setDeps = (loader) => { load = loader; };

const PN = [0x3f2a33dd, 0x69b121c1]; // XORed over the word
const bitOf = (w, i) => (w[i >> 5] >>> (31 - (i & 31))) & 1;
const G = (() => { const bits = [...'260534236651'].flatMap((c) => [4, 2, 1].map((m) => (Number(c) & m ? 1 : 0))); return bits.slice(bits.indexOf(1)).reverse(); })(); // coefficients, lowest first
function syncWord(lap) {
  const a = Array.from({ length: 24 }, (_, i) => (lap >> i) & 1), info = [...a, ...(a[23] ? [1, 1, 0, 0, 1, 0] : [0, 0, 1, 1, 0, 1])];
  const r = new Uint8Array(64), w = [0, 0];
  for (let i = 0; i < 30; i++) r[34 + i] = info[i] ^ bitOf(PN, 34 + i);
  const x = r.slice(34);
  for (let d = 63; d >= 34; d--) if (r[d]) for (let k = 0; k < 35; k++) r[d - 34 + k] ^= G[k];
  for (let i = 0; i < 64; i++) if ((i < 34 ? r[i] : x[i - 34]) ^ bitOf(PN, i)) w[i >> 5] |= 1 << (31 - (i & 31));
  return [w[0] >>> 0, w[1] >>> 0];
}
const ones = (v) => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };

// Sender and receiver sit up to about 130 kHz apart, nearly as much as a bit moves the frequency
// (160 kHz). Which way isn't known before a sync word is read, so it's looked for at five offsets.
const OFFSETS = [0, -0.35, 0.35, -0.7, 0.7]; // rad a bit: 0, 56 and 111 kHz
function demodulate(iq, fs) {
  const d = load('dsp').discriminator(iq), n = d.length, sps = fs / 1e6, found = [];
  if (sps < 1.9 || n < 70 * sps) return found;
  const sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + d[i];
  const phases = Math.max(1, Math.round(sps));
  for (const offset of OFFSETS) for (let p = 0; p < phases; p++) {
    let hi = 0, lo = 0, pre = 0;
    for (let k = 0; ; k++) {
      const a = Math.round(p + k * sps), b = Math.round(p + (k + 1) * sps);
      if (b > n) break;
      pre = ((pre << 1) | (hi >>> 31)) & 15;
      hi = ((hi << 1) | (lo >>> 31)) >>> 0; lo = ((lo << 1) | (sum[b] - sum[a] > offset ? 1 : 0)) >>> 0;
      if (k < 63) continue;
      const tail = lo & 0x7f;
      if (tail !== 0x0d && tail !== 0x72) continue; // the last LAP bit and the six fixed ones
      let lap = 0;
      for (let i = 0; i < 24; i++) lap |= ((lo >>> (29 - i)) & 1) << i;
      const w = syncWord(lap), errors = ones((w[0] ^ hi) >>> 0) + ones((w[1] ^ lo) >>> 0);
      // Four alternating bits come first: with them, one wrong bit in 64 is still surely no chance hit.
      if (errors <= 1 && (k < 67 || pre === (w[0] >>> 31 ? 5 : 10) || errors === 0)) found.push({ at: Math.max(0, Math.round(p + (k - 67) * sps)), end: Math.round(p + k * sps), lap, errors });
    }
  }
  // The same word comes out at several phases and offsets: its best copy counts.
  const out = [];
  for (const f of found.sort((x, y) => x.errors - y.errors)) if (!out.some((o) => o.lap === f.lap && Math.abs(o.at - f.at) < 10 * sps)) out.push(f);
  return out.sort((x, y) => x.at - y.at);
}

const lapText = (lap) => lap.toString(16).toUpperCase().padStart(6, '0');
// The LAP every device uses to look for others.
const INQUIRY = 0x9e8b33;

exports.setDeps = setDeps;
exports.syncWord = syncWord;
exports.demodulate = demodulate;
exports.lapText = lapText;
exports.INQUIRY = INQUIRY;
