// ESP Workbench: example recordings, computed here, so Radio can be tried without a radio. None of
// them came off the air: their names and addresses are made up.
//   EXAMPLES: [{ id, name, detail, tries }], await make(id) → a Recording (recording.js). The long
//   ones let go of the thread as they go.
// They are also the test signals of testing/unit/esp-radio.test.ts and test-esp-radio.mjs.

let load = null;
const setDeps = (loader) => { load = loader; };
const TAU = 2 * Math.PI;
const breathe = () => new Promise((r) => setTimeout(r, 0));
const PIECE = 1 << 17;

const EXAMPLES = [
  { id: 'fm', name: 'FM radio station', detail: 'Stereo music and the station’s name', tries: 'listen' },
  { id: 'tv', name: 'TV test picture', detail: 'Analogue TV, 625 lines', tries: 'tv' },
  { id: 'remotes', name: 'Remotes and sensors', detail: '433.92 MHz: a doorbell, a thermometer, a tyre gauge', tries: 'analyse' },
  { id: 'band', name: 'The 2.4 GHz band', detail: 'Snapshots with Bluetooth, Wi-Fi and Zigbee', tries: 'analyse' },
];

// The same numbers every time.
function random(seed) {
  let a = seed >>> 0;
  const r = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let spare = null;
  r.normal = () => { if (spare != null) { const v = spare; spare = null; return v; } const m = Math.sqrt(-2 * Math.log(1 - r())), p = TAU * r(); spare = m * Math.sin(p); return m * Math.cos(p); };
  return r;
}
const addNoise = (iq, sigma, r) => { for (let i = 0; i < iq.length; i++) iq[i] += sigma * r.normal(); return iq; };
// `x` added to `iq` from sample `at`, moved by hz.
function mix(iq, x, at, hz, fs) {
  const w = (TAU * hz) / fs, n = Math.min(x.length >> 1, (iq.length >> 1) - at);
  for (let i = 0; i < n; i++) { const c = Math.cos(w * i), s = Math.sin(w * i), a = x[2 * i], b = x[2 * i + 1]; iq[2 * (at + i)] += a * c - b * s; iq[2 * (at + i) + 1] += a * s + b * c; }
}
// Kept as 8-bit samples, like a real recording.
function recording(name, fs, pieces, note) {
  const { Recording, FORMATS } = load('recording'), parts = pieces.map((p) => FORMATS.ci8.encode(p.iq)), segments = [];
  let n = 0;
  for (const p of pieces) { segments.push({ start: n, count: p.iq.length >> 1, hz: p.hz, time: p.time == null ? null : p.time }); n += p.iq.length >> 1; }
  const all = new Uint8Array(2 * n);
  let k = 0;
  for (const b of parts) { all.set(b, k); k += b.length; }
  return new Recording({ name, format: 'ci8', fs, n, segments, note, source: async (at, len) => all.subarray(at, at + len) });
}

// ── FM ──────────────────────────────────────────────────────────────────────────────────────
// left(t), right(t): sound in [-1, 1]. The multiplex: sum, pilot, difference at 38 kHz, RDS at 57 kHz.
async function fmStation({ fs = 250e3, seconds = 10, left, right, rds = {}, offset = 0, amp = 0.6 }) {
  const D = load('rds'), n = Math.round(fs * seconds), iq = new Float32Array(2 * n), bits = rds ? D.lineBits(D.stationBits(rds)) : null, k = (TAU * 75e3) / fs, w = (TAU * 19e3) / fs;
  let ph = 0, l = 0, r = 0;
  const pre = Math.exp(-1 / (fs * 50e-6));
  for (let i = 0; i < n; i++) {
    if (i && i % PIECE === 0) await breathe();
    const t = i / fs, th = w * i, a = left(t), b = right(t);
    // High tones are sent louder (50 µs) and turned down again by the receiver.
    const pl = (a - pre * l) / (1 - pre), pr = (b - pre * r) / (1 - pre);
    l = a; r = b;
    let m = 0.42 * (pl + pr) * 0.5 + 0.42 * (pl - pr) * 0.5 * Math.sin(2 * th) + 0.09 * Math.sin(th);
    if (bits) { const u = (t * 19e3) / 16, bit = bits[Math.floor(u) % bits.length] ? 1 : -1; m += 0.05 * bit * Math.sin(TAU * (u - Math.floor(u))) * Math.cos(3 * th); }
    ph += k * Math.max(-1, Math.min(1, m)) + (TAU * offset) / fs;
    if (ph > Math.PI) ph -= TAU; else if (ph < -Math.PI) ph += TAU;
    iq[2 * i] = amp * Math.cos(ph); iq[2 * i + 1] = amp * Math.sin(ph);
  }
  return iq;
}
// A small round of plucked notes, moving between the ears.
function tune() {
  const notes = [57, 64, 69, 72, 76, 72, 69, 64, 53, 60, 65, 69, 72, 69, 65, 60, 55, 62, 67, 71, 74, 71, 67, 62, 52, 59, 64, 68, 71, 68, 64, 59], beat = 0.25, hz = notes.map((m) => 440 * 2 ** ((m - 69) / 12));
  const voice = (t, shift) => { let v = 0; for (let back = 0; back < 4; back++) { const k = Math.floor(t / beat) - back; if (k < 0) break; if ((k & 1) !== shift && back === 0 && shift < 2) continue; const u = t - k * beat, f = hz[k % hz.length]; v += Math.exp(-3.5 * u) * Math.min(1, u * 200) * (Math.sin(TAU * f * u) + 0.35 * Math.sin(TAU * 2 * f * u) * Math.exp(-4 * u)) * ((k & 1) === shift ? 0.42 : 0.14); } return Math.max(-0.95, Math.min(0.95, v)); };
  return { left: (t) => voice(t, 0), right: (t) => voice(t, 1) };
}

// ── TV ──────────────────────────────────────────────────────────────────────────────────────
const FONT = { E: [31, 16, 16, 30, 16, 16, 31], S: [15, 16, 16, 14, 1, 1, 30], P: [30, 17, 17, 30, 16, 16, 16], W: [17, 17, 17, 21, 21, 21, 10], O: [14, 17, 17, 17, 17, 17, 14], R: [30, 17, 17, 30, 20, 18, 17], K: [17, 18, 20, 24, 20, 18, 17], B: [30, 17, 17, 30, 17, 17, 30], N: [17, 25, 21, 19, 17, 17, 17], C: [14, 17, 16, 16, 16, 17, 14], H: [17, 17, 17, 31, 17, 17, 17], T: [31, 4, 4, 4, 4, 4, 4], I: [14, 4, 4, 4, 4, 4, 14], U: [17, 17, 17, 17, 17, 17, 14] };
const written = (s, x, y) => { const k = Math.floor(x * s.length), g = FONT[s[k]]; if (x < 0 || x >= 1 || y < 0 || y >= 1 || !g) return false; const cx = Math.floor((x * s.length - k) * 6), cy = Math.floor(y * 7); return cx < 5 && !!((g[cy] >> (4 - cx)) & 1); };
// A test card: a grid, a circle, grey steps, and a hand that goes round once a second.
function card(x, y, turn) {
  const u = (x - 0.5) * (4 / 3), v = y - 0.5, r = Math.hypot(u, v);
  if (y > 0.42 && y < 0.6 && x > 0.12 && x < 0.88) return written('ESP', (x - 0.385) / 0.25, (y - 0.435) / 0.065) || written('WORKBENCH', (x - 0.145) / 0.73, (y - 0.52) / 0.065) ? 1 : 0.02;
  if (r < 0.43) {
    if (r > 0.415) return 0.95;
    if (y >= 0.6 && y < 0.7) return Math.floor((x - 0.18) / 0.08) / 7;
    if (y >= 0.7 && y < 0.8) return Math.sin(TAU * (x - 0.5) * (20 + 130 * Math.max(0, x - 0.2))) > 0 ? 0.9 : 0.1;
    const a = Math.atan2(u, -v) / TAU, d = Math.abs(((a - turn + 1.5) % 1) - 0.5);
    if (y < 0.42 && r > 0.1 && r < 0.38) return d < 0.015 ? 1 : 0.18;
    return y < 0.42 ? 0.35 : 0.5;
  }
  const gx = (x * 16) % 1, gy = (y * 12) % 1;
  return gx < 0.22 || gy < 0.05 ? 0.8 : 0.42;
}
async function tvPicture({ fs = 2.4e6, seconds = 1, standard = 625, offset = 0, amp = 0.7, picture = card } = {}) {
  const T = load('tv'), S = T.STANDARDS[standard], n = Math.round(fs * seconds), iq = new Float32Array(2 * n), line = 1 / S.rate, w = (TAU * offset) / fs, frame = S.lines * line;
  for (let i = 0; i < n; i++) {
    if (i && i % PIECE === 0) await breathe();
    const t = i / fs, f = Math.floor(t / frame), u = t - f * frame, l = Math.min(S.lines - 1, Math.floor(u / line)), v = amp * T.level(standard, l, (u - l * line) * 1e6, (x, y) => picture(x, y, t % 1));
    iq[2 * i] = v * Math.cos(w * i); iq[2 * i + 1] = v * Math.sin(w * i);
  }
  return iq;
}

// ── Remotes ─────────────────────────────────────────────────────────────────────────────────
// Pulses [on µs, off µs] → I/Q.
function keying(pulses, fs, amp = 0.5) {
  const total = pulses.reduce((s, p) => s + p[0] + p[1], 0), iq = new Float32Array(2 * Math.ceil((total * fs) / 1e6));
  let t = 0;
  for (const [on, off] of pulses) { for (let i = Math.round((t * fs) / 1e6); i < Math.round(((t + on) * fs) / 1e6); i++) iq[2 * i] = amp; t += on + off; }
  return iq;
}
const ev1527 = (bits, unit = 350, repeats = 5) => Array.from({ length: repeats }, () => [[unit, 31 * unit], ...[...bits].map((b) => (b === '1' ? [3 * unit, unit] : [unit, 3 * unit]))]).flat();
const nexus = (bits, repeats = 8) => Array.from({ length: repeats }, () => [...[...bits].map((b) => [500, b === '1' ? 2000 : 1000]), [500, 4000]]).flat();
const binary = (v, n) => (v < 0 ? v + 2 ** n : v).toString(2).padStart(n, '0');
const nexusBits = ({ id, celsius, humidity, channel = 1 }) => `${binary(id, 8)}10${binary(channel - 1, 2)}${binary(Math.round(celsius * 10), 12)}1111${binary(humidity, 8)}`;
// Two frequencies, ±dev around the middle.
function fsk(bits, fs, baud, dev, amp = 0.5) {
  const n = Math.round((bits.length * fs) / baud), iq = new Float32Array(2 * n);
  let ph = 0;
  for (let i = 0; i < n; i++) { ph += ((bits[Math.floor((i * baud) / fs)] === '1' ? 1 : -1) * TAU * dev) / fs; iq[2 * i] = amp * Math.cos(ph); iq[2 * i + 1] = amp * Math.sin(ph); }
  return iq;
}

// ── 2.4 GHz ─────────────────────────────────────────────────────────────────────────────────
function advert({ name, addr, channel = 38, fs, amp }) {
  const B = load('ble'), text = Array.from(name, (c) => c.charCodeAt(0)), data = Uint8Array.from([2, 1, 6, text.length + 1, 9, ...text]);
  return B.modulate(B.airBits(B.build({ type: 0, addr, data }), channel), fs / 1e6, { amp });
}
function classicPacket(lap, fs, amp, r) {
  const w = load('btclassic').syncWord(lap), bits = [], first = w[0] >>> 31;
  for (let i = 0; i < 4; i++) bits.push((i & 1) ^ first ? 0 : 1);
  if (bits[3] === first) bits.forEach((b, i) => { bits[i] = b ^ 1; });
  for (let i = 0; i < 64; i++) bits.push((w[i >> 5] >>> (31 - (i & 31))) & 1);
  for (let i = 0; i < 300; i++) bits.push(r() < 0.5 ? 0 : 1);
  return load('ble').modulate(bits, fs / 1e6, { amp });
}
function snapshots({ fs = 16e6, hz = 2428e6, count = 24, n = 16380, seed = 7, noise = 0.02, time = Date.UTC(2026, 0, 1, 12) } = {}) {
  const W = load('wifi'), Z = load('zigbee'), r = random(seed), out = [];
  const people = [['Kitchen scale', 'c4:7c:8d:01:02:03'], ['Example watch', 'd0:12:34:56:78:9a'], ['Desk lamp', 'e2:00:00:00:00:01']];
  for (let k = 0; k < count; k++) {
    const iq = new Float32Array(2 * n), at = (max) => Math.floor(r() * max);
    if (k % 3 === 0) { const [name, addr] = people[(k / 3) % 3]; mix(iq, advert({ name, addr, fs, amp: 0.25 + 0.2 * r() }), at(n * 0.6), 2426e6 - hz, fs); }
    if (k % 3 === 1) mix(iq, W.modulateDsss(W.beacon({ ssid: 'Workbench example', bssid: '02:00:5e:10:20:30', channel: 4, seq: k }), fs, { amp: 0.4 }), at(200), 2427e6 - hz, fs);
    if (k % 4 === 2) mix(iq, Z.modulate(Uint8Array.of(0x41, 0x88, k, 0x34, 0x12, 0, 0, 0xc0 + (k & 1), 0x10, 0x08, 0, 0, 0, 0xc0, 0x10), fs, { amp: 0.35 }), at(n * 0.15), 2430e6 - hz, fs);
    if (k % 4 === 3) mix(iq, classicPacket(0x5a1c2e, fs, 0.3, r), at(n * 0.5), 2422e6 - hz, fs);
    out.push({ iq: addNoise(iq, noise, r), hz, time: time + 50 * k });
  }
  return out;
}

// ── The examples ────────────────────────────────────────────────────────────────────────────
async function make(id) {
  const r = random(42), note = 'Made by the app, not received', e = EXAMPLES.find((x) => x.id === id);
  if (!e) throw new Error(`No example “${id}”`);
  const name = `Example: ${e.name}`;
  if (id === 'fm') {
    const fs = 250e3, iq = await fmStation({ fs, seconds: 8, ...tune(), rds: { pi: 0xc0de, name: 'EXAMPLE', text: 'Made by ESP Workbench, not a real station', type: 10 } });
    return recording(name, fs, [{ iq: addNoise(iq, 0.01, r), hz: 100e6 }], note);
  }
  if (id === 'tv') return recording(name, 2.4e6, [{ iq: addNoise(await tvPicture(), 0.015, r), hz: 471.25e6 }], note);
  if (id === 'remotes') {
    const fs = 250e3, iq = new Float32Array(2 * 5 * fs), bell = keying(ev1527('110010011000111010100100'), fs, 0.4), weather = keying(nexus(nexusBits({ id: 118, celsius: 21.4, humidity: 48, channel: 2 })), fs, 0.3), tyre = fsk(`${'01'.repeat(24)}0110${Array.from({ length: 110 }, () => (r() < 0.5 ? '01' : '10')).join('')}`, fs, 19200, 40e3, 0.4);
    mix(iq, bell, 0.4 * fs, 31e3, fs); mix(iq, weather, 1.3 * fs, -47e3, fs); mix(iq, bell, 3.9 * fs, 31e3, fs);
    for (const t of [2.75, 2.95, 3.15]) mix(iq, tyre, Math.round(t * fs), 12e3, fs);
    return recording(name, fs, [{ iq: addNoise(iq, 0.012, r), hz: 433.92e6 }], note);
  }
  return recording(name, 16e6, snapshots({ time: Date.now() }), note);
}

exports.setDeps = setDeps;
exports.EXAMPLES = EXAMPLES;
exports.make = make;
exports.random = random;
exports.addNoise = addNoise;
exports.mix = mix;
exports.fmStation = fmStation;
exports.tune = tune;
exports.tvPicture = tvPicture;
exports.keying = keying;
exports.ev1527 = ev1527;
exports.nexus = nexus;
exports.nexusBits = nexusBits;
exports.fsk = fsk;
exports.advert = advert;
exports.classicPacket = classicPacket;
exports.snapshots = snapshots;
