// ESP Workbench: signal processing for the Spectrum tab and the decoders. I/Q is always an
// interleaved Float32Array [I0, Q0, I1, Q1, …] scaled to [-1, 1).
//   - fft (radix 2, in place), spectrum (Welch: windowed, overlapped, averaged, DC in the middle,
//     dBFS: a full-scale complex tone reads 0 dB).
//   - discriminator (FM: the phase step between samples), magnitude, shift, decimate.
//   - bands(center, span): the channels and allocations drawn over the spectrum.
// Tests: testing/unit/esp-workbench.test.ts.

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

const WINDOWS = {
  rect: () => 1,
  hann: (i, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)),
  // 4-term Blackman–Harris: low leakage, so weak signals beside strong ones stay visible.
  blackman: (i, n) => { const x = (2 * Math.PI * i) / (n - 1); return 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x); },
};
const windowCache = new Map();
function makeWindow(kind, n) {
  const key = `${kind}:${n}`;
  if (!windowCache.has(key)) {
    const f = WINDOWS[kind] || WINDOWS.blackman, w = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) { w[i] = f(i, n); sum += w[i]; }
    windowCache.set(key, { w, sum });
  }
  return windowCache.get(key);
}

const isPow2 = (n) => n >= 2 && (n & (n - 1)) === 0;

// Power spectrum of `iq` in dBFS, `size` bins, negative frequencies first.
function spectrum(iq, size, { window = 'blackman', overlap = 0.5 } = {}) {
  if (!isPow2(size)) throw new Error('FFT size must be a power of two');
  const n = iq.length >> 1, out = new Float32Array(size);
  const { w, sum } = makeWindow(window, size);
  const re = new Float64Array(size), im = new Float64Array(size), acc = new Float64Array(size);
  const step = Math.max(1, Math.round(size * (1 - overlap)));
  let segments = 0;
  for (let s = 0; s + size <= n || (segments === 0 && s === 0); s += step) {
    for (let i = 0; i < size; i++) {
      const k = s + i;
      re[i] = k < n ? iq[2 * k] * w[i] : 0;
      im[i] = k < n ? iq[2 * k + 1] * w[i] : 0;
    }
    fft(re, im);
    for (let i = 0; i < size; i++) acc[i] += re[i] * re[i] + im[i] * im[i];
    segments++;
    if (s + size > n) break;
  }
  const norm = 1 / (segments * sum * sum), half = size >> 1;
  for (let i = 0; i < size; i++) out[(i + half) % size] = 10 * Math.log10(acc[i] * norm + 1e-20);
  return out;
}

// The phase step between consecutive samples (radians, -π..π), n - 1 values.
function discriminator(iq) {
  const n = iq.length >> 1, d = new Float32Array(Math.max(0, n - 1));
  for (let i = 1; i < n; i++) {
    const a = iq[2 * i], b = iq[2 * i + 1], c = iq[2 * i - 2], e = iq[2 * i - 1];
    d[i - 1] = Math.atan2(b * c - a * e, a * c + b * e);
  }
  return d;
}

function magnitude(iq) {
  const n = iq.length >> 1, m = new Float32Array(n);
  for (let i = 0; i < n; i++) m[i] = Math.hypot(iq[2 * i], iq[2 * i + 1]);
  return m;
}

// Mean power in dBFS of samples [from, to).
function powerDb(iq, from = 0, to = iq.length >> 1) {
  let p = 0;
  for (let i = from; i < to; i++) p += iq[2 * i] * iq[2 * i] + iq[2 * i + 1] * iq[2 * i + 1];
  return 10 * Math.log10(p / Math.max(1, to - from) + 1e-20);
}

// Moves a signal at +hz down to 0 Hz.
function shift(iq, hz, fs) {
  const n = iq.length >> 1, out = new Float32Array(iq.length), w = (-2 * Math.PI * hz) / fs;
  for (let i = 0; i < n; i++) {
    const c = Math.cos(w * i), s = Math.sin(w * i), a = iq[2 * i], b = iq[2 * i + 1];
    out[2 * i] = a * c - b * s; out[2 * i + 1] = a * s + b * c;
  }
  return out;
}

// Subtracts the mean: a direct-conversion receiver's DC offset (LO leakage) is a spike at the
// centre of every ESP-SDR snapshot, as tall as the strongest signal.
function removeDc(iq) {
  const n = iq.length >> 1;
  if (!n) return iq;
  let a = 0, b = 0;
  for (let i = 0; i < n; i++) { a += iq[2 * i]; b += iq[2 * i + 1]; }
  a /= n; b /= n;
  const out = new Float32Array(iq.length);
  for (let i = 0; i < n; i++) { out[2 * i] = iq[2 * i] - a; out[2 * i + 1] = iq[2 * i + 1] - b; }
  return out;
}

// Low-pass FIR (windowed sinc, Hamming) on I and Q: keeps |f| < cutoff. `taps` is odd. With `step`, only
// every step-th sample is worked out: filtered and thinned out in one.
const firCache = new Map();
function lowpass(iq, fs, cutoff, taps = 41, step = 1) {
  const key = `${fs}|${cutoff}|${taps}`;
  let h = firCache.get(key);
  if (!h) {
    h = new Float32Array(taps);
    const fc = cutoff / fs, m = (taps - 1) / 2;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const t = k - m, sinc = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
      h[k] = sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * k) / (taps - 1)));
      sum += h[k];
    }
    for (let k = 0; k < taps; k++) h[k] /= sum;
    if (firCache.size > 16) firCache.clear();
    firCache.set(key, h);
  }
  const n = iq.length >> 1, kept = Math.floor(n / step), out = new Float32Array(2 * kept), m = (taps - 1) >> 1;
  for (let o = 0, i = 0; o < kept; o++, i += step) {
    let a = 0, b = 0;
    const k0 = Math.max(0, m - i), k1 = Math.min(taps, n - i + m);
    for (let k = k0; k < k1; k++) { const j = 2 * (i + k - m); a += h[k] * iq[j]; b += h[k] * iq[j + 1]; }
    out[2 * o] = a; out[2 * o + 1] = b;
  }
  return out;
}

// Averages each `factor` samples into one (a boxcar low-pass and downsample).
function decimate(iq, factor) {
  if (factor <= 1) return iq;
  const n = Math.floor((iq.length >> 1) / factor), out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    let a = 0, b = 0;
    for (let k = 0; k < factor; k++) { a += iq[2 * (i * factor + k)]; b += iq[2 * (i * factor + k) + 1]; }
    out[2 * i] = a / factor; out[2 * i + 1] = b / factor;
  }
  return out;
}

// RTL-SDR samples (unsigned bytes, I then Q) → I/Q floats.
function u8ToIQ(buffer) {
  const b = new Uint8Array(buffer), out = new Float32Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = (b[i] - 127.4) / 128;
  return out;
}

const median = (arr) => {
  const a = Float32Array.from(arr).sort();
  return a.length ? a[a.length >> 1] : 0;
};

// The strongest local maxima at least `minDb` above the median: [{ bin, db }].
function peaks(db, { count = 5, minDb = 10, spread = 4 } = {}) {
  const floor = median(db), out = [];
  for (let i = 1; i < db.length - 1; i++) {
    if (db[i] < floor + minDb || db[i] < db[i - 1] || db[i] < db[i + 1]) continue;
    out.push({ bin: i, db: db[i] });
  }
  out.sort((a, b) => b.db - a.db);
  const kept = [];
  for (const p of out) {
    if (kept.every((k) => Math.abs(k.bin - p.bin) > spread)) kept.push(p);
    if (kept.length >= count) break;
  }
  return kept;
}

// ── Bands ───────────────────────────────────────────────────────────────────────────────────
const MHZ = 1e6;
const BLE_RF = (index) => (index === 37 ? 0 : index === 38 ? 12 : index === 39 ? 39 : index <= 10 ? index + 1 : index + 2);
const ALLOCATIONS = [
  [87.5, 108, 'FM broadcast'], [108, 118, 'Air navigation'], [118, 137, 'Airband (AM)'], [144, 148, '2 m amateur'],
  [156, 162.05, 'Marine VHF'], [174, 230, 'DAB / TV'], [315 - 0.1, 315 + 0.1, '315 MHz remotes'], [430, 440, '70 cm amateur'],
  [433.05, 434.79, 'ISM 433'], [446.0, 446.2, 'PMR446'], [863, 870, 'SRD 868'], [902, 928, 'ISM 915'],
  [977, 979, 'UAT 978'], [1089, 1091, 'ADS-B 1090'], [1575.42 - 1, 1575.42 + 1, 'GPS L1'], [2400, 2483.5, 'ISM 2.4 GHz'],
];
const MARKERS = [[433.92, '433.92'], [868.3, '868.3'], [1090, '1090'], [161.975, 'AIS 1'], [162.025, 'AIS 2'], [137.1, 'NOAA 19'], [137.62, 'NOAA 15'], [137.9125, 'NOAA 18']];

// The channels to draw over [center - span/2, center + span/2] (Hz):
// [{ f0, f1, c, label, short, kind, main? }]. `c` is the channel's centre, where its label belongs;
// `main` marks the Wi-Fi channels that don't overlap (1, 6, 11, 14 and every 5 GHz one listed).
const WIFI_MAIN = new Set([1, 6, 11, 14]);
function bands(centerHz, spanHz) {
  const lo = centerHz - spanHz / 2, hi = centerHz + spanHz / 2, out = [];
  const add = (f0, f1, label, kind, extra) => { if (f1 >= lo && f0 <= hi) out.push({ f0, f1, c: (f0 + f1) / 2, label, short: label, kind, ...extra }); };
  if (hi > 2390 * MHZ && lo < 2500 * MHZ) {
    for (let ch = 1; ch <= 14; ch++) { const c = wifiCenter(ch); add((c - 10) * MHZ, (c + 10) * MHZ, `Wi-Fi ${ch}`, 'wifi', { short: `${ch}`, main: WIFI_MAIN.has(ch) }); }
    for (let ch = 11; ch <= 26; ch++) { const c = 2405 + 5 * (ch - 11); add((c - 1) * MHZ, (c + 1) * MHZ, `802.15.4 ${ch}`, 'zigbee', { short: `${ch}` }); }
    for (let i = 0; i <= 39; i++) { const c = 2402 + 2 * BLE_RF(i); add((c - 1) * MHZ, (c + 1) * MHZ, i >= 37 ? `BLE ${i}` : `${i}`, i >= 37 ? 'ble-adv' : 'ble', { short: `${i}` }); }
  }
  if (hi > 5150 * MHZ && lo < 5900 * MHZ) {
    for (const ch of WIFI_5G) { const c = 5000 + 5 * ch; add((c - 10) * MHZ, (c + 10) * MHZ, `Wi-Fi ${ch}`, 'wifi', { short: `${ch}`, main: true }); }
  }
  for (const [a, b, label] of ALLOCATIONS) if (!(a >= 2400 && b <= 2484)) add(a * MHZ, b * MHZ, label, 'band');
  for (const [f, label] of MARKERS) add(f * MHZ, f * MHZ, label, 'marker');
  return out;
}
const WIFI_5G = [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165];
const wifiCenter = (ch) => (ch === 14 ? 2484 : 2407 + 5 * ch);

// What is at one frequency, for the hover readout: the nearest Wi-Fi channel (by its centre), the
// BLE and 802.15.4 channel it falls in, else the allocation. "Wi-Fi 6 · 802.15.4 17 · BLE 17".
function describe(hz) {
  const near = bands(hz, 0).filter((b) => b.kind !== 'marker' && b.f0 <= hz && hz < b.f1);
  const parts = [];
  const wifi = near.filter((b) => b.kind === 'wifi').sort((a, b) => Math.abs(a.c - hz) - Math.abs(b.c - hz))[0];
  if (wifi) parts.push(wifi.label);
  const zig = near.find((b) => b.kind === 'zigbee');
  if (zig) parts.push(zig.label);
  const ble = near.find((b) => b.kind === 'ble-adv') || near.find((b) => b.kind === 'ble');
  if (ble) parts.push(ble.kind === 'ble' ? `BLE ${ble.label}` : ble.label);
  if (!parts.length) { const band = near.find((b) => b.kind === 'band'); if (band) parts.push(band.label); }
  return parts.join(' · ');
}

exports.describe = describe;
exports.fft = fft;
exports.makeWindow = makeWindow;
exports.spectrum = spectrum;
exports.discriminator = discriminator;
exports.magnitude = magnitude;
exports.powerDb = powerDb;
exports.shift = shift;
exports.decimate = decimate;
exports.removeDc = removeDc;
exports.lowpass = lowpass;
exports.u8ToIQ = u8ToIQ;
exports.median = median;
exports.peaks = peaks;
exports.bands = bands;
exports.BLE_RF = BLE_RF;
