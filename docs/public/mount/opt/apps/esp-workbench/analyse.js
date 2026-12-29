// ESP Workbench: what is in a recording? analyse([recordings]) finds the signals in it (where, how
// wide, steady or in bursts), tries the known protocols that could fit each, and says how it knows:
//   { signals: [{ verdict: 'decoded' | 'recognised' | 'unknown', what, hz, width, kind, count, …,
//     evidence: [text], details: [text], tried: [[protocol, why not]], listen }], records, networks }
//   - records are packets for the Packets tab, networks are Wi-Fi beacons for Devices.
//   - It reads piece by piece and lets go of the thread in between (`pause`), so the window lives on.
// Two ways in: snapshots of the 2.4 / 5 GHz bands (10 MS/s and up), where packets last
// microseconds, and everything else.
// Tests: testing/unit/esp-radio.test.ts. By hand: testing/scripts/debug-radio-file.mjs analyse.

let load = null;
const setDeps = (loader) => { load = loader; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = Float64Array.from(a).sort(); return s.length ? s[s.length >> 1] : 0; };
const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
const mhz = (hz) => `${(hz / 1e6).toFixed(hz % 1e6 ? 3 : 0).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')} MHz`;
const bandwidth = (hz) => (hz >= 1e6 ? `${(hz / 1e6).toFixed(hz < 1e7 ? 1 : 0)} MHz` : hz >= 1000 ? `${(hz / 1e3).toFixed(hz < 1e4 ? 1 : 0)} kHz` : `${Math.round(hz)} Hz`);
const duration = (s) => (s >= 1 ? `${s.toFixed(1)} s` : s >= 1e-3 ? `${(s * 1e3).toFixed(s < 1e-2 ? 1 : 0)} ms` : `${Math.round(s * 1e6)} µs`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const join = (parts) => { let n = 0; for (const p of parts) n += p.length; const out = new Float32Array(n); n = 0; for (const p of parts) { out.set(p, n); n += p.length; } return out; };

// ── Where the energy is ─────────────────────────────────────────────────────────────────────
// Splits `iq` into frames of N bins: steady ranges of frequency, and bursts. Times are samples from
// the start, frequencies Hz from the centre. Bursts are found in one of two ways:
//   - packets (`survey`): patches of loud cells, in time and frequency at once. For snapshots.
//   - channels (`byChannel`): the frequencies where anything ever was loud, then when each was.
//     For narrow recordings, where one hard-keyed signal spills over everything as it switches.
// An ESP sets its own gain while a snapshot runs (and starts over every 13 µs while something strong
// that isn't Wi-Fi sends), so the whole width jumps up and down, noise and all. That's why `survey`
// measures each moment against its own level: its quieter bins.
const survey = (iq, fs, N, { gap = 3 } = {}) => look(iq, fs, N, (c) => patches(c, gap), true);
const byChannel = (iq, fs, N, { gap = 3 } = {}) => look(iq, fs, N, (c) => channels(c, gap));

function look(iq, fs, N, find, level = false) {
  const D = load('dsp'), n = iq.length >> 1, hop = N >> 1, T = Math.floor((n - N) / hop) + 1, out = { steady: [], bursts: [], noise: 0 };
  if (T < 6) return out;
  const { w, sum } = D.makeWindow('hann', N), re = new Float64Array(N), im = new Float64Array(N), P = new Float32Array(T * N), half = N >> 1, k0 = 1 / (sum * sum);
  for (let t = 0; t < T; t++) {
    for (let i = 0, j = 2 * t * hop; i < N; i++, j += 2) { re[i] = iq[j] * w[i]; im[i] = iq[j + 1] * w[i]; }
    D.fft(re, im);
    for (let i = 0; i < N; i++) P[t * N + ((i + half) % N)] = (re[i] * re[i] + im[i] * im[i]) * k0;
  }
  const edge = Math.max(1, Math.round(N * 0.05));
  if (level) for (let t = 0; t < T; t++) { const a = P.slice(t * N + edge, (t + 1) * N - edge).sort(), v = a[a.length >> 2] / 0.288 + 1e-20; for (let i = t * N; i < (t + 1) * N; i++) P[i] /= v; }
  // The noise: what each bin falls to a fifth of the time, and of those the quietest bins.
  const step = Math.max(1, Math.floor(T / 240)), low = new Float32Array(N), col = new Float32Array(Math.ceil(T / step));
  for (let f = 0; f < N; f++) { let c = 0; for (let t = 0; t < T; t += step) col[c++] = P[t * N + f]; const s = col.subarray(0, c).sort(); low[f] = s[Math.floor(c * 0.2)]; }
  const inner = Float32Array.from(low.subarray(edge, N - edge)).sort(), quiet = inner[Math.floor(inner.length * 0.15)] + 1e-20, noise = new Float32Array(N), reach = Math.max(4, N >> 3);
  // A tuner's own filter bends the noise by a few dB. Follow that, but no further: a wide signal would pass as noise.
  for (let f = 0; f < N; f++) { const s = low.slice(Math.max(edge, f - reach), Math.min(N - edge, f + reach + 1)).sort(); noise[f] = Math.min(quiet * 3.2, Math.max(quiet, s[Math.floor(s.length * 0.4)])) / 0.223; }
  out.noise = 10 * Math.log10(noise.reduce((a, v) => a + v, 0) + 1e-20);
  const hz = (f) => ((f - half) * fs) / N, isSteady = new Uint8Array(N);
  // Steady is what the quietest fifth of the time still holds. Snapshots are so short that a packet can fill
  // most of one: there it has to show in every eighth.
  const least = low.map((v) => v / 0.67);
  if (level) {
    least.fill(Infinity);
    const sum = new Float32Array(N);
    for (let k = 0; k < 8; k++) { const a = Math.floor((k * T) / 8), b = Math.floor(((k + 1) * T) / 8); sum.fill(0); for (let t = a; t < b; t++) for (let f = edge, i = t * N + edge; f < N - edge; f++, i++) sum[f] += P[i]; for (let f = 0; f < N; f++) least[f] = Math.min(least[f], sum[f] / (b - a) / 3); }
  }
  for (let f = edge; f < N - edge; f++) if (least[f] > noise[f]) isSteady[f] = 1;
  for (let f = edge; f < N - edge;) {
    if (!isSteady[f]) { f++; continue; }
    let e = f, miss = 0;
    for (let g = f; g < N - edge && miss <= 2; g++) { if (isSteady[g]) { e = g; miss = 0; } else miss++; }
    let p = 0, c = 0, top = 0, at = f;
    const h = new Float32Array(N);
    for (let g = f; g <= e; g++) { let m = 0; for (let t = 0; t < T; t += step) m += P[t * N + g]; m /= col.length; h[g] = m; p += m; c += m * g; if (m > top) { top = m; at = g; } }
    // A thin line in the very middle is the receiver's own (its DC offset), not a signal.
    if (e - f < 3 && Math.abs((f + e) / 2 - half) <= 2) { isSteady.fill(0, f, e + 1); f = e + 1; continue; }
    // `on` and `off`: a packet can fill most of a snapshot and pass for steady, but it starts or ends in it.
    // `core`: without its skirts, as bursts are measured.
    const core = around(h, at);
    let on = -1, off = 0, four = 0, calm = 0;
    const s = new Float32Array(T);
    for (let g = f; g <= e; g++) calm += noise[g];
    for (let t = 0; t < T; t++) { for (let g = f; g <= e; g++) s[t] += P[t * N + g]; four += s[t] - (t > 3 ? s[t - 4] : 0); if (four > 4 * Math.max(p * 0.1, calm * 2.5)) { if (on < 0) on = Math.max(0, t - 3); off = t; } }
    out.steady.push({ hz: hz(c / p), f0: hz(f - 0.5), f1: hz(e + 0.5), width: ((e - f + 1) * fs) / N, snr: 10 * Math.log10(top / noise[at]), db: 10 * Math.log10(p + 1e-20), on: Math.max(0, on) * hop, off: Math.min(n, off * hop + N), core: { hz: hz(core.at), width: ((core.b - core.a + 1) * fs) / N } });
    // Their skirts aren't bursts.
    for (let g = Math.max(0, f - 2); g <= Math.min(N - 1, e + 2); g++) isSteady[g] = 2;
    f = e + 3;
  }
  // Bursts in the middle have to rise above that line.
  for (let f = half - 1; f <= half + 1; f++) if (!isSteady[f]) noise[f] = Math.max(noise[f], low[f] / 0.223);
  out.bursts = find({ P, T, N, half, edge, noise, isSteady }).map((b) => ({ from: b.t0 * hop, to: Math.min(n, (b.t1 + 1) * hop + N), hz: hz(b.at), f0: hz(b.a - 0.5), f1: hz(b.b + 0.5), width: ((b.b - b.a + 1) * fs) / N, snr: 10 * Math.log10(b.top / noise[Math.round(b.at)]), db: 10 * Math.log10(b.p + 1e-20) })).sort((x, y) => x.from - y.from);
  return out;
}

// Runs of loud cells, joined with what was there up to `gap` frames before.
function patches({ P, T, N, half, edge, noise, isSteady }, gap) {
  let live = [];
  const done = [], close = (b) => { if (b.cells >= 4 && b.t1 - b.t0 >= 1) done.push(b); };
  for (let t = 0; t + 1 < T; t++) {
    const runs = [];
    let cur = null, spill = 0;
    // What a strong signal spills around itself (20 dB and more below it) ties nothing together.
    for (let f = edge; f < N - edge; f++) if (!isSteady[f]) spill = Math.max(spill, 0.005 * (P[t * N + f] + P[(t + 1) * N + f]));
    for (let f = edge; f < N - edge; f++) {
      if (isSteady[f]) continue;
      const v = (P[t * N + f] + P[(t + 1) * N + f]) / 2;
      if (v < noise[f] * 7 || v < spill) continue;
      if (cur && f - cur.b <= 3) { cur.b = f; cur.cells++; } else { cur = { a: f, b: f, cells: 1 }; runs.push(cur); }
    }
    for (const r of runs) {
      const hit = live.filter((b) => r.a <= b.b + 2 && r.b >= b.a - 2);
      let b = hit[0];
      if (!b) { b = { t0: t, t1: t, a: r.a, b: r.b, cells: 0, e: new Map(), frames: 0, last: -1 }; live.push(b); }
      for (const o of hit.slice(1)) { b.t0 = Math.min(b.t0, o.t0); b.a = Math.min(b.a, o.a); b.b = Math.max(b.b, o.b); b.cells += o.cells; b.frames = Math.max(b.frames, o.frames); for (const [f, v] of o.e) b.e.set(f, (b.e.get(f) || 0) + v); o.dead = true; }
      if (hit.length > 1) live = live.filter((o) => !o.dead);
      b.t1 = t; b.a = Math.min(b.a, r.a); b.b = Math.max(b.b, r.b); b.cells += r.cells;
      if (b.last !== t) { b.last = t; b.frames++; }
      for (let f = r.a; f <= r.b; f++) b.e.set(f, (b.e.get(f) || 0) + P[t * N + f]);
    }
    live = live.filter((b) => { if (t - b.t1 <= gap) return true; close(b); return false; });
  }
  live.forEach(close);
  return done.map((b) => {
    const h = new Float32Array(N);
    for (const [f, v] of b.e) h[f] = v / b.frames;
    let top = 0;
    for (let f = 0; f < N; f++) if (h[f] > h[top]) top = f;
    return { t0: b.t0, t1: b.t1, ...around(h, top) };
  });
}

// The bins around a peak, down to 12 dB below it: where it is and how wide.
function around(h, top, least = null) {
  const N = h.length, loud = (f) => f >= 0 && f < N && h[f] > Math.max(least ? least[f] * 12 : 0, h[top] * 0.063);
  let a = top, b = top, p = 0, m = 0;
  while (loud(a - 1) || loud(a - 2)) a--;
  while (loud(b + 1) || loud(b + 2)) b++;
  for (let f = a; f <= b; f++) { p += h[f]; m += h[f] * f; }
  return { a, b, at: m / p, top: h[top], p };
}

function channels({ P, T, N, half, edge, noise, isSteady }, gap) {
  // The loudest each bin ever gets, over two frames.
  const h = new Float32Array(N), used = new Uint8Array(N), taken = new Uint8Array(N), out = [];
  for (let t = 0; t + 1 < T; t++) for (let f = edge; f < N - edge; f++) { const v = (P[t * N + f] + P[(t + 1) * N + f]) / 2; if (v > h[f]) h[f] = v; }
  for (let f = 0; f < N; f++) if (f < edge || f >= N - edge || isSteady[f]) { used[f] = 1; h[f] = 0; }
  for (let k = 0; k < 32; k++) {
    let top = -1;
    for (let f = 0; f < N; f++) if (!used[f] && h[f] > noise[f] * 12 && (top < 0 || h[f] > h[top])) top = f;
    if (top < 0) break;
    const c = around(h, top, noise);
    // On the slope of a stronger one: part of that.
    let slope = false, level = 0;
    for (let f = c.a; f <= c.b; f++) { slope = slope || !!taken[f]; level += noise[f]; }
    if (slope) { used[top] = 1; k--; continue; }
    taken.fill(1, c.a, c.b + 1);
    // Its skirts belong to it: down to where another peak rises.
    for (const d of [-1, 1]) { let low = h[top]; for (let f = top; f >= 0 && f < N; f += d) { if ((f < c.a || f > c.b) && h[f] > low * 3) break; used[f] = 1; low = Math.min(low, h[f] || low); } }
    const w = c.b - c.a + 1, p = new Float32Array(T - 1);
    let max = 0;
    for (let t = 0; t + 1 < T; t++) { let s = 0; for (let f = c.a; f <= c.b; f++) s += P[t * N + f] + P[(t + 1) * N + f]; p[t] = s / 2; if (p[t] > max) max = p[t]; }
    const on = Math.max(level * (w >= 4 ? 4 : 7), max * 0.02);
    let from = -1, last = -1, sum = 0, n = 0;
    const end = () => { if (from >= 0 && last - from >= 1) out.push({ ...c, t0: from, t1: last, p: sum / n }); from = -1; sum = 0; n = 0; };
    for (let t = 0; t + 1 < T; t++) { if (p[t] <= on) { if (from >= 0 && t - last > gap) end(); continue; } if (from < 0) from = t; last = t; sum += p[t]; n++; }
    end();
  }
  return out;
}

// One channel out of a recording: moved to 0 Hz, filtered to `width`, at `rate` samples a second or a bit more.
async function extract(rec, from, count, offset, width, rate = width * 2.2) {
  const { Mixer, Fir, lowpassTaps } = load('demod'), k = Math.max(1, Math.floor(rec.fs / rate)), fs = rec.fs / k, w = Math.min(width, rec.fs * 0.9);
  const mix = new Mixer(offset, rec.fs), fir = w < rec.fs * 0.85 ? new Fir(lowpassTaps(rec.fs, w / 2, Math.min(rec.fs / 2, Math.max(w * 0.62, fs - w / 2)), 50), k, 2) : null, parts = [];
  let at = Math.max(0, Math.floor(from));
  const end = Math.min(rec.n, at + Math.ceil(count)), first = at;
  while (at < end) {
    const r = await rec.read(at, Math.min(1 << 17, end - at));
    if (!r.n) break;
    at += r.n;
    const x = mix.push(r.iq);
    parts.push(fir ? fir.push(x) : x);
  }
  return { iq: join(parts), fs, from: first, k };
}

// ── What kind of modulation ─────────────────────────────────────────────────────────────────
// Frequency-shift keying: two levels of frequency, a steady strength, and a beat. `jumps`: the receiver
// changed its gain meanwhile, so the strength is evened out first.
function measureFsk(iq, fs, jumps = false) {
  const D = load('dsp'), m = D.magnitude(iq), top = Float32Array.from(m).sort()[Math.floor(m.length * 0.8)];
  let a = 0, b = m.length;
  while (a < b && m[a] < top * 0.5) a++;
  while (b > a && m[b - 1] < top * 0.5) b--;
  if (b - a < 60) return null;
  const whole = jumps ? evened(iq.subarray(2 * a, 2 * b), Math.round(0.25e-6 * fs)) : iq.subarray(2 * a, 2 * b), body = jumps ? D.magnitude(whole) : m.subarray(a, b), avg = mean(body), spread = Math.sqrt(mean(body.map((v) => (v - avg) ** 2))) / avg;
  if (spread > 0.33) return { why: 'its strength isn’t steady' };
  // Noise adds short crossings of its own: when no beat comes out, a smoother look may show one.
  const d = D.discriminator(whole);
  let first = null;
  for (const len of [1, 3, 7, 15, 31]) {
    const r = d.length > 40 * len ? beat(len > 1 ? smooth(d, len) : d, fs) : null;
    if (r && r.baud) return r;
    first = first || r;
  }
  return first;
}
// Each sample over the strength of the `half` before and after it.
function evened(iq, half) {
  const n = iq.length >> 1, sum = new Float64Array(n + 1), out = new Float32Array(iq.length);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + iq[2 * i] * iq[2 * i] + iq[2 * i + 1] * iq[2 * i + 1];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - half), b = Math.min(n, i + half + 1), g = 0.3 / Math.sqrt((sum[b] - sum[a]) / (b - a) + 1e-12); out[2 * i] = iq[2 * i] * g; out[2 * i + 1] = iq[2 * i + 1] * g; }
  return out;
}
function smooth(d, len) {
  const out = new Float32Array(d.length - len + 1);
  let sum = 0;
  for (let i = 0; i < d.length; i++) { sum += d[i]; if (i >= len) sum -= d[i - len]; if (i >= len - 1) out[i - len + 1] = sum / len; }
  return out;
}
function beat(d, fs) {
  const s = Float32Array.from(d).sort(), lo = s[Math.floor(s.length * 0.12)], hi = s[Math.floor(s.length * 0.88)], mid = (lo + hi) / 2, dev = (hi - lo) / 2;
  if (dev <= 0) return null;
  let near = 0;
  for (const v of d) if (Math.abs(Math.abs(v - mid) - dev) < dev * 0.45) near++;
  // Lengths of the runs between crossings; they are whole numbers of bits.
  const runs = [];
  let state = d[0] > mid, from = 0;
  for (let i = 1; i < d.length; i++) if (d[i] > mid !== state) { runs.push(i - from); from = i; state = !state; }
  const good = runs.filter((r) => r >= 2);
  if (good.length < 12 || near / d.length < 0.5) return { why: 'no two steady frequencies' };
  const sorted = good.slice().sort((x, y) => x - y), base = sorted[Math.floor(sorted.length * 0.2)];
  let best = null;
  for (let q = base * 0.75; q <= base * 1.35; q += base * 0.01) { let e = 0; for (const r of good) { const x = r / q; e += Math.abs(x - Math.max(1, Math.round(x))); } if (!best || e < best.e) best = { q, e }; }
  if (best.e / good.length > 0.22) return { why: 'no steady beat' };
  const T = best.q, bits = [];
  // Data changes every few bits; a beat that most of the time doesn't show was found in the noise.
  const count = (r) => Math.max(1, Math.round(r / T)), short = good.filter((r) => count(r) <= 10).reduce((k, r) => k + r, 0);
  if (short < d.length * 0.45) return { why: 'no steady beat' };
  if (good.filter((r) => count(r) === 1).length > good.length * 0.97) return { why: 'only a tone' };
  state = d[0] > mid; from = 0;
  for (let i = 1; i <= d.length; i++) if (i === d.length || d[i] > mid !== state) { const c = Math.max(i - from >= T * 0.5 ? 1 : 0, Math.round((i - from) / T)); for (let k = 0; k < c && bits.length < 4096; k++) bits.push(state ? 1 : 0); from = i; state = !state; }
  return { baud: fs / T, deviation: (dev * fs) / (2 * Math.PI), centre: (mid * fs) / (2 * Math.PI), bits: bits.join('') };
}

// OFDM repeats the end of each symbol at its start, one symbol length later: the signal looks like
// itself after that time, and which time it is tells the standard. [µs, name, usual width]
const OFDM = [[3.2, 'Wi-Fi', 16.6e6], [66.667, 'LTE (4G) or 5G mobile network', 9e6], [1000, 'DAB+ digital radio', 1.54e6], [224, 'DVB-T digital TV (2K)', 7.6e6], [896, 'DVB-T or T2 digital TV (8K)', 7.6e6], [1792, 'DVB-T2 digital TV (16K)', 7.6e6], [3584, 'DVB-T2 digital TV (32K)', 7.6e6], [256, 'DVB-T digital TV (2K, 7 MHz)', 6.7e6], [1024, 'DVB-T or T2 digital TV (8K, 7 MHz)', 6.7e6], [1008, 'ISDB-T digital TV', 5.6e6]];
function measureOfdm(iq, fs) {
  const n = iq.length >> 1, blocks = new Float64Array(32);
  let e = 1e-20;
  for (let i = 0; i < 2 * n; i++) { const v = iq[i] * iq[i]; e += v; blocks[Math.floor((i * 16) / n)] += v; }
  e /= n;
  // Broadcast is always there; what comes and goes may repeat itself for other reasons (LoRa does).
  const steady = blocks.sort()[3] > blocks[28] * 0.4;
  const at = (lag) => { const m = n - lag; let a = 0, b = 0; for (let i = 0, j = 2 * lag; i < 2 * m; i += 2, j += 2) { a += iq[i] * iq[j] + iq[i + 1] * iq[j + 1]; b += iq[i] * iq[j + 1] - iq[i + 1] * iq[j]; } return Math.hypot(a, b) / (m * e); };
  let best = null;
  for (const [us, name, width] of OFDM) {
    const lag = (us * fs) / 1e6;
    if (lag < 24 || lag * 6 > n || (us > 10 && !steady)) continue;
    const here = Math.max(at(Math.floor(lag)), at(Math.ceil(lag))), away = [0.93, 0.955, 0.975, 1.02, 1.045, 1.07].map((q) => at(Math.round(lag * q))), floor = Math.max(...away), v = here - floor;
    if (v > 0.012 + 5 / Math.sqrt(n) && here > floor * 2.5 && here < 0.35 && (!best || v > best.v)) best = { v, us, name, width };
  }
  return best;
}

// 802.11b sends the same eleven chips every microsecond, turned for the data. So each microsecond looks
// like the next, but not like what is 0.6 or 1.4 µs away: true for a slice of its channel too, and for a
// frame without its start. 0.2 and more is clear; nothing else in these bands comes near.
function measureDsss(iq, fs) {
  const S = Math.round(fs / 1e6), n = iq.length >> 1, alike = (lag) => {
    let same = 0, all = 0;
    for (let i = 0; i + S + lag <= n; i += S, all++) {
      let a = 0, b = 0, p = 0;
      for (let k = 2 * i, j = k + 2 * lag; k < 2 * (i + S); k += 2, j += 2) { a += iq[k] * iq[j] + iq[k + 1] * iq[j + 1]; b += iq[k] * iq[j + 1] - iq[k + 1] * iq[j]; p += iq[k] * iq[k] + iq[k + 1] * iq[k + 1] + iq[j] * iq[j] + iq[j + 1] * iq[j + 1]; }
      same += (4 * (a * a + b * b)) / (p * p + 1e-20); // each for itself: where the gain jumps, one is far louder
    }
    return same / Math.max(1, all);
  };
  return alike(S) - Math.max(alike(Math.round(0.6 * S)), alike(Math.round(1.4 * S)));
}

// Steps of phase, one every T samples: to the 4th power quarter turns all point one way, to the 8th
// eighths do. A signal keyed like that shows it at the right moments, and not between them.
// Returns 4 or 8, or 0 when it isn't. (A frequency-keyed one makes quarter steps too.)
function phaseSteps(iq, T) {
  const n = iq.length >> 1, best = [0, 0], worst = [1, 1];
  for (let o = 0; o < T; o++) {
    const s = [0, 0, 0, 0];
    let w = 0;
    for (let i = o; i + T < n; i += T, w++) {
      const j = i + T, p = 4 * Math.atan2(iq[2 * i] * iq[2 * j + 1] - iq[2 * i + 1] * iq[2 * j], iq[2 * i] * iq[2 * j] + iq[2 * i + 1] * iq[2 * j + 1]);
      s[0] += Math.cos(p); s[1] += Math.sin(p); s[2] += Math.cos(2 * p); s[3] += Math.sin(2 * p);
    }
    if (w < 40) return 0;
    for (const k of [0, 1]) { const v = Math.hypot(s[2 * k], s[2 * k + 1]) / w; best[k] = Math.max(best[k], v); worst[k] = Math.min(worst[k], v); }
  }
  const clear = Math.max(0.3, 4.5 / Math.sqrt(n / T));
  return [4, 8].find((_, k) => best[k] > clear && worst[k] < best[k] * 0.5) || 0;
}

// LoRa sweeps through its whole width, over and over: undoing the sweep leaves one tone per symbol,
// and the preamble's symbols all the same one.
function measureLora(iq, fs, widths = [125e3, 250e3, 500e3]) {
  const D = load('dsp');
  for (const bw of widths) {
    if (fs < bw * 0.98 || fs > bw * 4.5) continue;
    const k = Math.round(fs / bw), r = Math.abs(fs / bw - k) < 0.02 ? k : 0;
    if (!r) continue;
    const x = r > 1 ? D.decimate(iq, r) : iq, n = x.length >> 1;
    for (let sf = 7; sf <= 12; sf++) {
      const N = 1 << sf, re = new Float64Array(N), im = new Float64Array(N);
      if (n < 7 * N) break;
      // Where a symbol begins isn't known: four tries, a quarter of one apart.
      for (let q = 0; q < 4; q++) { let same = 0, last = -9; for (let s = (q * N) >> 2; s + N <= n && s < 40 * N; s += N) {
        let p = 0;
        for (let i = 0; i < N; i++) { const ph = -Math.PI * ((i * i) / N - i), c = Math.cos(ph), q = Math.sin(ph), a = x[2 * (s + i)], b = x[2 * (s + i) + 1]; re[i] = a * c - b * q; im[i] = a * q + b * c; p += a * a + b * b; }
        D.fft(re, im);
        let top = 0, at = 0;
        for (let i = 0; i < N; i++) { const v = re[i] * re[i] + im[i] * im[i]; if (v > top) { top = v; at = i; } }
        const clear = top > p * N * 0.35, d = Math.abs(at - last);
        if (clear && (d <= 1 || d >= N - 1)) { if (++same >= 4) return { sf, bw }; } else same = 0;
        last = clear ? at : -9;
      } }
    }
  }
  return null;
}

// ── Below 2.4 GHz, and narrow recordings ────────────────────────────────────────────────────
// Bursts of one block, tidied: two tones that come and go together are one signal, and what shows
// up only while something much stronger sends is that signal's echo inside the receiver.
function tidy(list, fs) {
  const out = [], twins = (a, b) => { const len = Math.max(a.to - a.from, b.to - b.from); return Math.abs(a.from - b.from) < len * 0.15 && Math.abs(a.to - b.to) < len * 0.15 && Math.abs(a.snr - b.snr) < 9 && Math.abs(a.hz - b.hz) < Math.min(250e3, 8 * Math.max(a.width, b.width)); };
  for (const b of list.slice().sort((x, y) => y.snr - x.snr)) {
    const o = out.find((x) => twins(x, b));
    if (o) { o.f0 = Math.min(o.f0, b.f0); o.f1 = Math.max(o.f1, b.f1); o.hz = (o.f0 + o.f1) / 2; o.width = o.f1 - o.f0; o.from = Math.min(o.from, b.from); o.to = Math.max(o.to, b.to); o.snr = Math.max(o.snr, b.snr); } else out.push({ ...b });
  }
  // An overdriven receiver mirrors a signal (−f) and multiplies it (3f, 5f, …, folded into its band).
  const fold = (f) => f - fs * Math.round(f / fs), related = (f, o) => [-1, 2, -2, 3, -3, 5, -5, 7, -7].some((m) => Math.abs(fold(f - m * o)) < 1.5e3 * Math.abs(m));
  const together = (b, o) => Math.abs(o.from - b.from) + Math.abs(o.to - b.to) < (b.to - b.from) * 0.03 + fs * 5e-4;
  const echo = (b, o) => o !== b && Math.min(o.to, b.to) - Math.max(o.from, b.from) > (b.to - b.from) * 0.6 && (o.snr > b.snr + 14 || (o.snr > b.snr + 6 && together(b, o)) || (o.snr > b.snr + 3 && related(b.hz, o.hz)));
  const real = out.filter((b) => !out.some((o) => echo(b, o)));
  return { bursts: real, echoes: out.length - real.length };
}

// Signals that are the same one: near each other, about as wide, bursts about as long.
function group(items, reach) {
  const out = [];
  for (const b of items.slice().sort((x, y) => y.snr - x.snr)) {
    const long = b.to == null ? 1 : b.to - b.from;
    const g = out.find((o) => Math.abs(o.hz - b.hz) < Math.max(reach, Math.min(o.width, b.width) * 0.6) && b.width < o.width * 3 + reach && o.width < b.width * 6 + reach && ((long < o.long * 5 && o.long < long * 5) || Math.abs(o.hz - b.hz) < reach / 3));
    if (g) g.items.push(b); else out.push({ hz: b.hz, width: b.width, snr: b.snr, long, items: [b] });
  }
  for (const g of out) { g.width = median(g.items.map((i) => i.width)); g.hz = median(g.items.map((i) => i.hz)); }
  return out;
}

async function narrow(rec, ctx) {
  const { fs, hz } = rec, N = Math.max(64, 2 ** Math.round(Math.log2(fs * 220e-6))), total = Math.min(rec.n, Math.ceil(ctx.seconds * fs)), D = load('dsp');
  const steady = [], bursts = [];
  let done = 0, blocks = 0, wide = null, tv = null, echoes = 0;
  while (done < total) {
    const r = await rec.read(done, Math.min(1 << 20, total - done));
    if (!r.n) break;
    if (r.n > 8 * N) {
      const s = byChannel(r.iq, fs, N, { gap: Math.ceil((0.03 * fs) / (N / 2)) }), off = r.hz - hz, t = tidy(s.bursts, fs);
      echoes += t.echoes;
      for (const x of s.steady) steady.push({ ...x, hz: x.hz + off, block: blocks });
      for (const b of t.bursts) bursts.push({ ...b, hz: b.hz + off, from: done + b.from, to: done + b.to, time: r.time == null ? null : r.time + (b.from / fs) * 1000 });
      // Signals wider than the recording show nowhere as a peak: they are looked for by their beat.
      if (!wide && blocks < 3) wide = measureOfdm(r.iq, fs);
      if (!tv && blocks < 3 && fs >= 1e6) tv = tvIn(r.iq, fs);
      blocks++;
    }
    done += r.n;
    ctx.step((done / total) * 0.4, 'Looking for signals');
    await ctx.pause();
  }
  const signals = [];
  if (tv) signals.push(analogTv(rec, tv));
  if (wide && fs < wide.width * 0.95) signals.push({ verdict: 'recognised', what: wide.name, hz, width: wide.width, kind: 'steady', evidence: [`Its symbols last ${wide.us} µs, which only this standard uses`, 'It fills the whole recording'], details: [`A channel is ${bandwidth(wide.width)} wide: this recording holds ${bandwidth(fs)} of it, too little to decode`], tried: [] });
  const covered = signals.length > 0;
  const lasting = covered ? [] : group(steady, Math.max(3 * (fs / N), 2e3)).filter((g) => g.items.length >= Math.max(1, blocks * 0.5));
  const left = covered ? [] : group(bursts.filter((b) => !lasting.some((g) => Math.abs(g.hz - b.hz) < g.width)), Math.max(6 * (fs / N), 15e3));
  let k = 0;
  const count = Math.min(24, lasting.length) + Math.min(24, left.length);
  for (const g of lasting.slice(0, 24)) { signals.push(await steadySignal(rec, g, done, ctx)); ctx.step(0.4 + (0.6 * ++k) / count, 'Trying the known protocols'); await ctx.pause(); }
  for (const g of left.slice(0, 24)) { signals.push(await burstSignal(rec, g, ctx)); ctx.step(0.4 + (0.6 * ++k) / count, 'Trying the known protocols'); await ctx.pause(); }
  // The same station or the same bits again beside a stronger signal are its own spill (or its other tone).
  const alike = (a, b) => { const [s, l] = a.length < b.length ? [a, b] : [b, a], cut = s.length > 96 ? s.slice(28, 92) : s.length > 24 ? s.slice(4, -4) : s; return cut.length >= 8 && /01.*01|10.*10/.test(cut) && l.includes(cut); };
  const twice = (s, o) => (s.bits && o.bits ? Math.abs(o.hz - s.hz) < 400e3 && alike(o.bits, s.bits) : s.verdict === 'decoded' && o.verdict === 'decoded' && o.what === s.what && o.details[0] === s.details[0] && Math.abs(o.hz - s.hz) < 200e3);
  for (const s of signals.slice().sort((a, b) => a.snr - b.snr)) {
    const of = signals.filter((o) => o !== s && o.snr >= s.snr && twice(s, o)).sort((a, b) => b.snr - a.snr)[0];
    if (!of) continue;
    signals.splice(signals.indexOf(s), 1);
    if (s.bits) (of.beside || (of.beside = [])).push(s.seen || s.hz, ...(s.beside || []));
  }
  for (const s of signals) {
    const others = [...new Set((s.beside || []).filter((f) => Math.abs(f - s.hz) > 5e3).sort((a, b) => a - b).map(mhz))];
    if (others.length) s.details.push(`The same bits also showed at ${others.slice(0, 6).join(', ')}: its own spill`);
  }
  // Aircraft fill the 2 MHz with bursts of 120 µs: they get a look of their own.
  if (Math.abs(hz - 1090e6) < 0.6e6 && fs >= 2e6) { const a = await aircraft(rec, done, ctx); if (a) { signals.length = 0; signals.push(a); } }
  return { signals, looked: done / fs, more: Math.max(0, lasting.length - 24) + Math.max(0, left.length - 24), echoes };
}

// Where a signal's strongest line is within `reach`, Hz from the middle. What was measured over the
// whole recording is pulled aside by whatever else used the same frequencies at another time.
function strongestLine(iq, fs, reach) {
  const D = load('dsp'), N = 1024;
  if (iq.length < 2 * N) return 0;
  const db = D.spectrum(iq.length > 64 * N ? iq.subarray(0, 64 * N) : iq, N), k = Math.min(N / 2 - 1, Math.ceil((reach * N) / fs));
  let top = N / 2;
  for (let i = N / 2 - k; i <= N / 2 + k; i++) if (db[i] > db[top]) top = i;
  return ((top - N / 2) * fs) / N;
}

// Keyed on and off: remotes, doorbells, weather sensors. Reads the bits of each burst, and trusts
// them when they come again, as they do from every remote.
async function keyed(rec, g, items, ctx, tried) {
  const { fs } = rec, O = load('ook'), D = load('dsp'), M = load('records'), width = Math.min(fs * 0.9, Math.max(g.width * 1.6, 50e3)), seen = new Map();
  let best = null, pulsed = 0;
  for (const b of items) {
    const x = await extract(rec, Math.max(0, b.from - 0.004 * fs), b.to - b.from + 0.008 * fs, b.hz, width, Math.max(width * 2, 200e3)), p = O.pulses(D.magnitude(x.iq), x.fs);
    for (const u of O.bursts(p.pulses)) {
      const d = O.decodeBurst(u), repeats = d.rows.length ? d.rows[0].count : 0;
      if (d.short < 60) continue; // clicks and noise: no remote is that quick
      if (u.length >= 8) pulsed++;
      if (d.bits.length < 8) continue;
      const key = `${d.scheme} ${d.bits}`, s = seen.get(key) || { n: 0 };
      s.n++; seen.set(key, s);
      const rank = (d.ev1527 ? 100 : 0) + Math.min(20, repeats) * 3 + Math.min(64, d.bits.length) / 8;
      if (!best || rank > best.rank) best = { d, rank, repeats, b, key, x };
    }
    await ctx.pause();
  }
  const sure = best && (best.d.ev1527 || best.repeats >= 2 || seen.get(best.key).n >= 2);
  if (!best || !(sure || pulsed >= items.length * 0.5)) { tried.push(['On-off keyed remotes and sensors', pulsed ? 'pulses, but no pattern of long and short ones' : 'its strength doesn’t switch on and off']); return null; }
  const { d, b } = best, at = Math.round(rec.hz + b.hz + strongestLine(best.x.iq, best.x.fs, Math.max(8e3, g.width * 0.75))), how = d.scheme === 'PWM' ? 'long and short pulses' : 'long and short gaps';
  if (sure) ctx.record(M.fromOok(d, at, b.time == null ? ctx.time + (b.from / fs) * 1000 : b.time));
  const out = { hz: at, evidence: [`Its strength switches on and off: ${how} of ${Math.round(d.short)} and ${Math.round(d.long)} µs`], details: [`${d.bits.length} bits: ${O.bitsToHex(d.bits)}${best.repeats > 1 ? `, sent ${best.repeats} times` : ''}`], listen: { mode: 'am', hz: at }, bits: d.bits };
  if (d.sensor) return { ...out, verdict: 'decoded', what: `Weather sensor (Nexus type), channel ${d.sensor.channel}`, details: [O.sensorText(d.sensor), ...out.details] };
  if (d.ev1527) return { ...out, verdict: 'decoded', what: `Remote or sensor (EV1527 / PT2262), address ${d.ev1527.address.toString(16)}, key ${d.ev1527.key.toString(16)}` };
  return { ...out, verdict: sure ? 'decoded' : 'recognised', what: `Remote or sensor, on-off keyed (${d.scheme})`, details: [...out.details, sure ? 'The same bits come again, so they are read right; which device means what by them isn’t known here' : 'The bits came only once'] };
}

// A signal that is always there.
async function steadySignal(rec, g, n, ctx) {
  const { fs } = rec, rf = rec.hz + g.hz, tried = [], base = { hz: rf, seen: rf, width: g.width, kind: 'steady', snr: g.snr, evidence: [], details: [], tried }, broadcast = rf > 64e6 && rf < 108.1e6;
  const bin = fs / Math.max(64, 2 ** Math.round(Math.log2(fs * 220e-6)));
  if (g.width >= 60e3 || broadcast) {
    const f = await fmStation(rec, g, n, ctx);
    if (f.verdict) return { ...base, ...f };
    tried.push(['FM radio station', f.why]);
  }
  if (g.width > 200e3 && fs > g.width * 1.05) {
    const x = await extract(rec, 0, Math.min(n, fs * 1), g.hz, g.width * 1.1), o = measureOfdm(x.iq, x.fs);
    if (o) return { ...base, verdict: 'recognised', what: o.name, evidence: [`Its symbols last ${o.us} µs, which only this standard uses`] };
    tried.push(['Digital radio, TV and mobile networks', 'no symbol length of theirs']);
  }
  const x = await extract(rec, 0, Math.min(n, fs * 1.5), g.hz, Math.max(g.width * 1.3, 4 * bin)), m = load('dsp').magnitude(x.iq), avg = mean(m), swing = Math.sqrt(mean(m.map((v) => (v - avg) ** 2))) / avg;
  if (swing > 0.3 && g.width < 150e3) {
    // A remote whose button is held down looks as if it were always there.
    const keys = await keyed(rec, g, [{ from: 0, to: Math.min(n, fs * 2), hz: g.hz }], ctx, tried);
    if (keys) return { ...base, ...keys };
  }
  const am = g.width < 30e3 ? await carrier(rec, g, n) : { tried: [['AM', 'too wide']] };
  if (am.verdict) return { ...base, ...am, listen: { mode: 'am', hz: rf } };
  if (swing < 0.3) {
    const f = measureFsk(x.iq, x.fs);
    if (f && f.baud) return { ...base, verdict: 'recognised', what: `Data, always on (FSK, ${Math.round(f.baud)} symbols a second)`, evidence: [`Two frequencies, ${bandwidth(2 * f.deviation)} apart`], details: [], listen: { mode: 'nfm', hz: rf } };
    return { ...base, verdict: 'recognised', what: 'Narrow FM: speech or data', evidence: ['A steady strength, a moving frequency'], details: ['Listen to it with NFM'], listen: { mode: 'nfm', hz: rf, width: g.width > 14e3 ? 25e3 : 12.5e3 } };
  }
  tried.push(['Narrow FM', 'its strength isn’t steady']);
  tried.push(...am.tried);
  return { ...base, verdict: 'unknown', what: 'Something always on', listen: { mode: g.width > 60e3 ? 'wfm' : 'nfm', hz: rf } };
}

// AM is a carrier with the sound on both sides of it; a carrier alone says nothing.
async function carrier(rec, g, n) {
  const x = await extract(rec, 0, Math.min(n, rec.fs * 2), g.hz, Math.min(22e3, rec.fs * 0.9), 25e3), N = 1024, s = load('dsp').spectrum(x.iq, N), bin = x.fs / N;
  let top = 0;
  for (let i = 0; i < N; i++) if (Math.abs(i - N / 2) * bin < g.width / 2 + 2e3 && (!top || s[i] > s[top])) top = i;
  const lin = Array.from(s, (v) => 10 ** (v / 10)), sum = (from, to) => { let p = 0, c = 0; for (let i = Math.round(from / bin); i <= to / bin; i++) { if (lin[top + i] != null) { p += lin[top + i]; c++; } } return [p, c]; };
  const main = sum(-60, 60)[0], [lp, ln] = sum(-4000, -150), [rp, rn] = sum(150, 4000), [o1, c1] = sum(-8500, -5500), [o2, c2] = sum(5500, 8500), air = (o1 + o2) / Math.max(1, c1 + c2);
  const left = lp - air * ln, right = rp - air * rn, sound = left + right;
  if (main < (lp + rp) * 0.8) return { tried: [['AM', 'no carrier in the middle']] };
  if (sound > air * (ln + rn) && sound > main * 0.003 && Math.min(left, right) > Math.max(left, right) * 0.25) return { verdict: 'recognised', what: 'AM: speech or music', evidence: ['A carrier with the same on both sides of it'] };
  return { verdict: 'recognised', what: 'A plain carrier', evidence: ['One frequency, with nothing on either side'], details: ['Often from a computer, a power supply or the receiver itself'] };
}

async function fmStation(rec, g, n, ctx) {
  const { Receiver } = load('demod'), rx = new Receiver({ fs: rec.fs, mode: 'wfm', offset: g.hz, width: Math.min(190e3, rec.fs * 0.9) }), rf = rec.hz + g.hz, end = Math.min(n, rec.fs * 8);
  for (let at = 0; at < end;) { const r = await rec.read(at, Math.min(1 << 18, end - at)); if (!r.n) break; at += r.n; rx.push(r.iq); await ctx.pause(); }
  const R = rx.rds, listen = { mode: 'wfm', hz: Math.round(rf / 5e4) * 5e4 };
  if (rx.stereo || R.groups > 2) {
    const details = [];
    if (R.name) details.push(`Name: ${R.name}`);
    if (R.text) details.push(`Text: ${R.text}`);
    if (R.type) details.push(`Kind: ${R.type}`);
    if (R.pi != null) details.push(`Programme code ${R.piText}`);
    if (R.time) details.push(`Its clock: ${new Date(R.time.utc + R.time.offset * 60e3).toISOString().slice(0, 16).replace('T', ' ')}`);
    const evidence = [];
    if (rx.stereo) evidence.push('The 19 kHz tone that marks stereo');
    if (R.groups > 2) evidence.push(`Station data (RDS): ${plural(R.groups, 'group')} read, check sums right`);
    return { verdict: R.groups > 2 ? 'decoded' : 'recognised', what: `FM radio station${R.name ? ` “${R.name}”` : ''}`, hz: listen.hz, evidence, details, listen };
  }
  if (rf > 87.4e6 && rf < 108.1e6 && g.width > 40e3) return { verdict: 'recognised', what: 'FM radio station (mono, or too weak for more)', evidence: ['In the FM band, as wide as a station'], details: [], listen };
  return { why: 'no stereo tone and no station data' };
}

function tvIn(iq, fs) {
  const T = load('tv'), x = load('dsp').magnitude(iq), found = T.findLines(x, fs);
  if (!found || found.score < 0.25) return null;
  const tv = new T.TvReceiver({ fs });
  for (let i = 0; i < iq.length; i += 131072) tv.push(iq.subarray(i, i + 131072));
  return tv.locked || (iq.length / 2 / fs < 0.06 && tv.quality > 0.6) ? { hz: found.hz, standard: tv.standard, fields: tv.fields } : null;
}
const analogTv = (rec, tv) => ({ verdict: 'decoded', what: `Analogue TV, ${load('tv').STANDARDS[tv.standard].label}`, hz: rec.hz, width: rec.fs, kind: 'steady', evidence: [`${Math.round(tv.hz)} picture lines a second`, `${plural(tv.fields, 'field')} found in their place`], details: ['Show it with TV'], tried: [], tv: true });

async function aircraft(rec, n, ctx) {
  const A = load('adsb'), M = load('records'), D = load('dsp'), tracker = new A.Tracker(), planes = new Map();
  let good = 0;
  const end = Math.min(n, rec.fs * 10);
  for (let at = 0; at < end;) {
    const r = await rec.read(at, Math.min(1 << 18, end - at));
    if (!r.n) break;
    let m = D.magnitude(r.iq);
    if (rec.fs !== 2e6) m = new (load('demod').Resampler)(rec.fs, 2e6, 16).push(m);
    const time = r.time == null ? ctx.time + (at / rec.fs) * 1000 : r.time;
    for (const f of A.demodulate(m, { known: (icao) => planes.has(icao) })) {
      const msg = A.decode(f.bytes), plane = tracker.update(msg, time / 1000);
      good++; if (plane) planes.set(plane.icao, plane);
      ctx.record(M.fromAdsb(f.bytes, msg, time));
    }
    at += r.n; await ctx.pause();
  }
  if (!good) return null;
  return { verdict: 'decoded', what: `Aircraft (ADS-B): ${plural(planes.size, 'plane')}`, hz: 1090e6, width: 2e6, kind: 'bursts', count: good, evidence: [`${plural(good, 'message')} with a right check sum`], details: [...planes.values()].slice(0, 12).map((p) => [p.icao.toUpperCase(), p.callsign, p.alt != null && `${p.alt} ft`, p.speed != null && `${p.speed} kt`].filter(Boolean).join(', ')), tried: [] };
}

// A signal that comes and goes.
async function burstSignal(rec, g, ctx) {
  const { fs } = rec, rf = rec.hz + g.hz, items = g.items.slice().sort((a, b) => a.from - b.from), strong = g.items.slice().sort((a, b) => b.snr - a.snr).slice(0, 10), long = median(items.map((b) => b.to - b.from)) / fs;
  const base = { hz: rf, seen: rf, width: g.width, kind: 'bursts', count: items.length, each: long, snr: g.snr, evidence: [], details: [], tried: [] }, { tried } = base, M = load('records');
  const when = (b) => (b.time == null ? ctx.time + (b.from / fs) * 1000 : b.time);
  // Ships.
  const sea = Object.entries(load('ais').CHANNELS).find(([, f]) => Math.abs(f - rf) < 8e3);
  if (sea) {
    const A = load('ais'), ships = new Map();
    let good = 0;
    for (const b of items.slice(0, 60)) { const x = await extract(rec, b.from - 0.004 * fs, b.to - b.from + 0.008 * fs, sea[1] - rec.hz, 16e3, 48e3); for (const f of A.demodulate(x.iq, x.fs)) { const m = A.decode(f.bytes); good++; ships.set(m.mmsi, { ...(ships.get(m.mmsi) || {}), ...m }); ctx.record(M.fromAis(f.bytes, m, when(b), rf)); } }
    if (good) return { ...base, verdict: 'decoded', what: `Ships (AIS channel ${sea[0]}): ${plural(ships.size, 'ship')}`, evidence: [`${plural(good, 'message')} with a right check sum`], details: [...ships.values()].slice(0, 12).map((m) => `${m.mmsi}${m.name ? ` ${m.name}` : ''}${m.speed != null ? `, ${m.speed} kt` : ''}`) };
    tried.push(['Ships (AIS)', 'no message with a right check sum']);
  }
  const keys = await keyed(rec, g, strong, ctx, tried);
  if (keys) return { ...base, ...keys };
  // LoRa.
  if (g.width > 60e3) {
    // The same sweep fits twice the width at two factors more: the measured width decides.
    const widths = [125e3, 250e3, 500e3].filter((bw) => fs >= bw && g.width < bw * 1.7).sort((a, b) => Math.abs(Math.log(g.width / a)) - Math.abs(Math.log(g.width / b)));
    for (const b of strong.slice(0, 4)) for (const bw of widths) {
      const k = Math.floor(fs / bw), x = Math.abs(fs / bw - k) < 0.02 ? await extract(rec, b.from, b.to - b.from, b.hz, bw, bw * 0.999) : null, y = x || await resampled(rec, b, bw), l = y && measureLora(y.iq, y.fs, [bw]);
      if (l) return { ...base, verdict: 'recognised', what: `LoRa, SF${l.sf}, ${bandwidth(l.bw)} wide`, evidence: ['Sweeps through its whole width, again and again: a LoRa preamble'], details: ['Used by LoRaWAN sensors and Meshtastic'] };
    }
    tried.push(['LoRa', 'no sweeps']);
  }
  // Keyed between two frequencies.
  let f = null, mid = rf;
  for (const b of strong.slice(0, 5)) { const x = await extract(rec, b.from, b.to - b.from, b.hz, Math.min(fs * 0.9, g.width * 1.8), g.width * 8); f = measureFsk(x.iq, x.fs) || f; if (f && f.baud) { mid = Math.round(rec.hz + b.hz + f.centre); break; } }
  if (f && f.baud) {
    const same = /(01){8,}/.test(f.bits.slice(0, 80));
    return { ...base, hz: mid, verdict: 'recognised', what: `Data in bursts (FSK, ${Math.round(f.baud / 100) / 10} kbit/s)`, evidence: [`Two frequencies, ${bandwidth(2 * f.deviation)} apart`, ...(same ? ['Begins with alternating bits, as packets do'] : [])], details: [`First bits: ${f.bits.slice(0, 96)}`, 'Sensors, tyre gauges and meters send like this'], listen: { mode: 'nfm', hz: mid }, bits: f.bits };
  }
  tried.push(['Frequency-keyed sensors (FSK)', (f && f.why) || 'too short to tell']);
  return { ...base, verdict: 'unknown', what: long > 0.4 ? 'Comes and goes, like someone talking' : 'Short bursts', listen: { mode: g.width > 60e3 ? 'wfm' : load('demod').modeAt(rf), hz: rf } };
}
// A burst at a rate the recording's own isn't a multiple of (LoRa needs its own).
async function resampled(rec, b, bw) {
  const x = await extract(rec, b.from, b.to - b.from, b.hz, bw, bw * 2), n = x.iq.length >> 1, a = new Float32Array(n), c = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = x.iq[2 * i]; c[i] = x.iq[2 * i + 1]; }
  const { Resampler } = load('demod'), p = new Resampler(x.fs, bw).push(a), q = new Resampler(x.fs, bw).push(c), iq = new Float32Array(2 * p.length);
  for (let i = 0; i < p.length; i++) { iq[2 * i] = p[i]; iq[2 * i + 1] = q[i]; }
  return { iq, fs: bw };
}

// ── The 2.4 and 5 GHz bands ─────────────────────────────────────────────────────────────────
// Every packet of one snapshot that a decoder can read, and the bursts none of them explains. Wi-Fi is
// looked for whatever the bursts say: a frame can fill a snapshot from end to end and pass for its noise.
const SHORTEST = 24e-6; // no packet is shorter: what is, is a splinter of something else
// What a burst is that no decoder could read: the middle of a packet, or too weak, or half beside the recording.
//   'fsk', 'fsk2': Bluetooth at 1 and 2 Mbit/s · 'psk': Bluetooth Classic's faster modes · 'dsss', 'ofdm': Wi-Fi
function kindOf(b, at, fs, slice) {
  if (b.to - b.from < 40e-6 * fs) return null;
  // Wi-Fi first: a thin slice of it would pass for Bluetooth.
  if (b.width > 1.6e6 || slice) {
    const y = at(b.hz, Math.max(1.2e6, b.width / 2), Infinity);
    if (measureDsss(y.iq, y.fs) > 0.18) return 'dsss';
    const o = b.width > 3e6 && measureOfdm(y.iq, y.fs);
    if (o && o.name === 'Wi-Fi') return 'ofdm';
  }
  // Bluetooth sends on whole MHz, and at 2 Mbit/s between two frequencies on even ones. The two crystals
  // together can put it 0.2 MHz beside that.
  const off = (raster) => Math.abs(b.hz - raster * Math.round(b.hz / raster));
  if (b.hz < 2.4e9 || b.hz > 2.4835e9 || b.width > 2.6e6 || off(1e6) > 0.3e6) return null;
  const y = at(b.hz, 0.9e6, 8e6), steps = phaseSteps(y.iq, Math.round(y.fs / 1e6)), is = (r, baud, lo, hi) => r && r.baud && Math.abs(r.baud / baud - 1) < 0.09 && r.deviation > lo && r.deviation < hi;
  if (steps !== 8 && is(measureFsk(y.iq, y.fs, true), 1e6, 1.1e5, 3.2e5)) return 'fsk';
  if (b.width > 1.3e6 && off(2e6) < 0.3e6) { const z = at(b.hz, 1.4e6, 16e6); if ((steps && b.width > 1.7e6) || is(measureFsk(z.iq, z.fs, true), 2e6, 3.5e5, 6.5e5)) return 'fsk2'; }
  if (steps && b.width > 0.9e6 && b.width < 1.9e6 && off(1e6) < 0.2e6) return 'psk';
  return null;
}
function readSnapshot(iq, fs, centerHz) {
  const D = load('dsp'), x = D.removeDc(iq), n = x.length >> 1, N = Math.max(64, 2 ** Math.round(Math.log2(fs * 3.6e-6))), s = survey(x, fs, N, { gap: Math.ceil(6e-6 * fs / (N / 2)) }), two = centerHz < 3e9;
  const bin = fs / N, long = s.steady.map((r) => ({ ...r, ...r.core, f0: r.core.hz - r.core.width / 2, f1: r.core.hz + r.core.width / 2, from: r.on, to: r.off, always: r.on < 2 * N && r.off > n - 2 * N }));
  const shared = (a, b) => Math.min(a.to, b.to) - Math.max(a.from, b.from), beside = (a, b) => Math.max(a.f0, b.f0) - Math.min(a.f1, b.f1) < 3 * bin;
  // A packet that fills most of a snapshot can show as steady in its middle and as bursts at its sides.
  for (const r of long) for (const b of s.bursts) {
    if (b.gone || !beside(r, b) || shared(r, b) < 0.8 * (Math.max(r.to, b.to) - Math.min(r.from, b.from))) continue;
    b.gone = true;
    if (b.snr > r.snr - 12) { r.f0 = Math.min(r.f0, b.f0); r.f1 = Math.max(r.f1, b.f1); r.hz = (r.f0 + r.f1) / 2; r.width = r.f1 - r.f0; r.snr = Math.max(r.snr, b.snr); }
  }
  // `own`, the receiver's: a thin line in the very middle (its DC offset, which moves with its gain) or that
  // line's two sides, and the mirror image of something stronger.
  const seen = [...s.bursts.filter((b) => !b.gone), ...long], mirrored = (b, o) => o !== b && Math.abs(o.hz + b.hz) < 1.5 * bin && shared(o, b) > 0.7 * (b.to - b.from);
  const own = (b) => (Math.abs(b.hz) < 1.5 * bin && b.width < 6 * bin) || (Math.abs(b.hz) < 0.3 * bin && b.width < 8 * bin) || (Math.abs(b.hz) > bin && seen.some((o) => mirrored(b, o) && (o.snr > b.snr + 6 || (Math.abs(b.hz) < 4 * bin && b.width < 6 * bin && shared(o, b) > 0.9 * (o.to - o.from)))));
  // `edge`: it reaches the edge of the recording, and goes on beyond it unseen.
  const out = { bursts: seen.filter((b) => b.to - b.from >= SHORTEST * fs).map((b) => ({ ...b, own: own(b), hz: centerHz + b.hz, cut: b.from < 2 * N || b.to > n - 2 * N, edge: Math.max(Math.abs(b.hz - b.width / 2), Math.abs(b.hz + b.width / 2)) > (0.45 - 1.5 / N) * fs })), wifi: [], ble: [], zigbee: [], classic: [] };
  const B = out.bursts, any = (test) => B.some(test), rel = (f) => f - centerHz, claim = (from, to, hz, width, who) => { for (const b of B) if (b.from < to && b.to > from && Math.abs(b.hz - hz) < width / 2 + b.width / 2 && b.width < width * 2.2) b.who = b.who || who; };
  // One channel of a stretch: moved to the middle, `half` Hz to each side, at about `rate` samples a second.
  const cutter = (a, e) => (hz, half, rate) => { const k = Math.max(1, Math.floor(fs / rate)); return { iq: D.lowpass(D.shift(x.subarray(2 * a, 2 * e), rel(hz), fs), fs, half, fs > 24e6 ? 63 : 41, k), fs: fs / k, k }; };
  out.wifi = load('wifi').demodulateSpan(x, fs, centerHz);
  for (const f of out.wifi) claim(f.at, f.end, load('wifi').channelMhz(f.channel) * 1e6, 20e6, 'wifi');
  if (two) {
    const L = load('ble'), Z = load('zigbee'), C = load('btclassic');
    if (any((b) => b.width < 4e6 && L.channelAt(b.hz) >= 37 || [2402e6, 2426e6, 2480e6].some((f) => Math.abs(b.hz - f) < 1.2e6))) {
      out.ble = L.demodulateSpan(x, fs, centerHz);
      for (const p of out.ble) claim(p.time * fs, (p.time + (p.frame.length + 1) * 8e-6) * fs, L.channelFreq(p.channel), 2e6, 'ble');
    }
    for (const b of B) {
      if (b.who || b.width > 4.5e6 || b.width < 0.4e6) continue;
      const pad = Math.round(12e-6 * fs), a = Math.max(0, b.from - pad), e = Math.min(n, b.to + pad), at = cutter(a, e);
      const ch = Z.channelAt(b.hz) || Z.channelAt(b.hz + 0.6e6) || Z.channelAt(b.hz - 0.6e6);
      if (ch && b.width > 1.1e6 && fs >= 4e6) {
        const y = at(Z.channelHz(ch), 1.5e6, 8e6), f = Z.demodulate(y.iq, y.fs);
        for (const p of f) out.zigbee.push({ ...p, at: a + p.at * y.k, end: a + p.end * y.k, channel: ch });
        if (f.length) { b.who = 'zigbee'; continue; }
      }
      if (b.width < 2.6e6) {
        for (const m of new Set([Math.round(b.hz / 1e6), Math.floor(b.hz / 1e6), Math.ceil(b.hz / 1e6)])) {
          const y = at(m * 1e6, 0.75e6, 8e6), f = C.demodulate(y.iq, y.fs);
          if (!f.length) continue;
          for (const p of f) out.classic.push({ ...p, at: a + p.at * y.k, hz: m * 1e6 });
          b.who = 'classic'; break;
        }
      }
    }
  }
  // A frame that fills the whole width leaves no quiet to rise from, and falls to pieces: Wi-Fi that is
  // stronger than all the rest shows in the snapshot as it is, 0.1 ms at a time.
  const step = Math.round(1e-4 * fs);
  for (let at = 0, last = null; at + step <= n; at += step) {
    const y = x.subarray(2 * at, 2 * (at + step)), ofdm = fs >= 16e6 && measureOfdm(y, fs), kind = measureDsss(y, fs) > 0.25 ? 'dsss' : ofdm && ofdm.name === 'Wi-Fi' ? 'ofdm' : null, end = Math.min(n, at + 2 * step) === n ? n : at + step;
    if (!kind || out.wifi.some((f) => f.at < end && f.end > at)) { last = null; continue; }
    if (last && last.kind === kind) last.to = end; else { last = { from: at, to: end, hz: centerHz, width: Math.min(20e6, fs * 0.9), snr: 60, kind, filled: true, cut: true }; out.bursts.push(last); }
  }
  for (const b of B) {
    if (b.who || b.own || b.kind || b.width < 0.4e6 || b.snr < 9) continue;
    const within = B.find((o) => o.filled && shared(o, b) > 0.5 * (b.to - b.from));
    b.kind = kindOf(b, cutter(b.from, Math.min(b.to, b.from + Math.round(4e-4 * fs))), fs, b.edge || !!within);
    // A piece of that frame, or its last bit.
    b.part = (within && !b.kind) || B.some((o) => o.filled && o.kind === b.kind && shared(o, b) > -step);
  }
  // `part`: a Wi-Fi frame can show as several patches, with gaps in its spectrum between them; and what
  // sits right beside something much stronger, while that lasts, is its skirt.
  const wide = (o) => o.who === 'wifi' || /dsss|ofdm/.test(o.kind);
  for (const b of B.slice().sort((p, q) => p.snr - q.snr)) if (!b.who && !b.own && !b.filled) b.part = b.part || B.some((o) => o !== b && !o.part && !o.own && o.snr >= b.snr && shared(o, b) > 0.7 * (b.to - b.from) && ((wide(o) && Math.abs(o.hz - b.hz) < 16e6 && (o.kind === b.kind || wide(b) || (!b.kind && o.snr > b.snr + 6))) || (o.snr > b.snr + 10 && beside(o, b))));
  return out;
}

// An advert nobody could read: its start or end is missing, or it is too weak.
// Or the radio's own gain control kept starting over while it lasted, and clipped a bit or two each time
// (a strong packet at a fixed gain is clipped all the way through, which does no harm).
const jumpy = (iq, b) => { let n = 0; for (let i = b.from; i < b.to; i++) if (Math.max(Math.abs(iq[2 * i]), Math.abs(iq[2 * i + 1])) > 0.98) n++; const share = n / (b.to - b.from); return share > 0.03 && share < 0.3; };
const onAdvertChannel = (b) => b.hz < 3e9 && b.width < 1.7e6 && Math.abs(b.hz / 1e6 - Math.round(b.hz / 1e6)) < 0.3 && load('ble').channelAt(b.hz) >= 37 && (b.kind === 'fsk' || (!b.kind && !b.always));

// What was heard in packets, over all the recordings of one analysis: an ESP listens twice, at two rates,
// and what both looks found belongs on one card.
const tally = () => ({ looks: [], wifi: new Map(), ble: { packets: 0, devices: new Map(), channels: new Set() }, zigbee: new Map(), classic: new Map(), adverts: [], blue: [], unread: [], rest: [[], [], []] });
const WIDTHS = [[5e6, Infinity], [1.6e6, 5e6], [0, 1.6e6]]; // what nobody could name, by width

async function wideband(rec, ctx, { looks, wifi, ble, zigbee, classic, adverts, blue, unread, rest: unnamed }) {
  const { fs } = rec, size = Math.round(fs * 1.05e-3), M = load('records');
  const total = Math.min(rec.n, Math.ceil(ctx.seconds * fs)), mine = [], other = [];
  let done = 0, pieces = 0, edges = 0;
  while (done < total) {
    const r = await rec.read(done, Math.min(size, total - done));
    if (!r.n) break;
    const time = r.time == null ? ctx.time + (done / fs) * 1000 : r.time, s = r.n >= 512 ? readSnapshot(r.iq, fs, r.hz) : null;
    done += r.n; pieces++;
    if (s) {
      for (const f of s.wifi) {
        const w = wifi.get(f.channel) || { frames: 0, whole: 0, formats: new Map(), networks: new Map(), stations: new Set(), espnow: new Map(), best: 0 };
        wifi.set(f.channel, w); w.frames++; if (f.fcsOk) w.whole++; w.best = Math.max(w.best, f.snr || 0);
        w.formats.set(f.format, (w.formats.get(f.format) || 0) + 1);
        // A frame with a wrong sum is noise; one cut short can't be checked, only read with care.
        if (f.bytes.length < 10 || (f.whole && !f.fcsOk)) continue;
        const rc = M.fromWifi(f, time + (f.at / fs) * 1000);
        ctx.record(rc);
        if (rc.network) { w.networks.set(rc.network.bssid, rc.network); ctx.network(rc.network, time); }
        if (f.fcsOk && rc.src) { w.stations.add(rc.src); if (rc.fields['wlan.espnow']) w.espnow.set(rc.src, (w.espnow.get(rc.src) || 0) + 1); }
      }
      for (const p of s.ble) { if (!p.crcOk) continue; const rc = M.fromBle(p, time + p.time * 1000); ctx.record(rc); ble.packets++; ble.channels.add(p.channel); if (rc.src) ble.devices.set(rc.src, rc.info); }
      for (const f of s.zigbee) { if (f.whole && !f.fcsOk) continue; const rc = M.fromZigbee(f, time + (f.at / fs) * 1000); ctx.record(rc); const z = zigbee.get(f.channel) || { frames: 0, good: 0, pans: new Set(), kinds: new Set(), senders: new Set() }; zigbee.set(f.channel, z); z.frames++; if (f.fcsOk) z.good++; if (rc.fields['wpan.pan']) z.pans.add(rc.fields['wpan.pan']); if (rc.fields['wpan.network']) z.kinds.add(rc.fields['wpan.network']); if (rc.src) z.senders.add(rc.src); }
      for (const c of s.classic) { const k = classic.get(c.lap) || { n: 0, channels: new Set() }; classic.set(c.lap, k); k.n++; k.channels.add(c.hz); ctx.record(M.fromClassic(c, time + (c.at / fs) * 1000)); }
      for (const b of s.bursts) {
        if (b.who || b.own || b.part) continue;
        const seen = { ...b, each: (b.to - b.from) / fs, piece: pieces };
        if (onAdvertChannel(b)) mine.push({ ...seen, jumpy: jumpy(r.iq, b) });
        else if (/fsk|psk/.test(b.kind)) blue.push(seen);
        else if (b.kind) unread.push(seen);
        else if (!b.always && ((b.edge && b.width < 5e6) || (b.cut && seen.each < 40e-6))) edges++;
        else other.push(seen);
      }
    }
    ctx.step(done / total, 'Reading snapshots');
    await ctx.pause();
  }
  const signals = [], looked = `${plural(pieces, rec.pieces ? 'snapshot' : 'piece')}, ${duration(done / fs)} of listening`;
  looks.push({ fs, each: done / Math.max(1, pieces) / fs, pieces: !!rec.pieces });
  // Unread adverts count when one of them shows how it was sent, or others were read.
  (ble.packets || mine.some((b) => b.kind) ? adverts : other).push(...mine);
  // No packets: what is on from end to end in most snapshots, and thin lines at the same place in many of
  // them (they flicker). Such a line is mostly the receiver's own, a clock's harmonic for one.
  const lines = [], thin = (b) => b.width < 1e6;
  let rest = other;
  for (const g of group(other.filter((b) => b.always || thin(b)), 0.5e6)) {
    if (new Set(g.items.map((b) => b.piece)).size < Math.max(4, pieces * (thin(g) ? 0.4 : 0.6))) continue;
    // With what flickers around it: that's its own edge.
    rest = rest.filter((b) => !g.items.includes(b) && !((b.snr < g.snr || b.each < 30e-6) && Math.abs(b.hz - g.hz) < 2 * g.width));
    if (thin(g)) lines.push(g.hz);
    else signals.push({ verdict: 'unknown', what: 'A wide signal that never stops', hz: g.hz, width: g.width, kind: 'steady', snr: g.snr, evidence: [], details: ['Perhaps: a wireless camera or another video sender'], tried: [['Wi-Fi, Bluetooth and Zigbee', 'they send in packets']] });
  }
  for (const [n, [lo, hi]] of WIDTHS.entries()) { const b = rest.filter((x) => x.width >= lo && x.width < hi && x.snr > 11); if (b.length > 1) unnamed[n].push(...b); }
  return { signals, looked: done / fs, note: looked, more: 0, lines, edges };
}

// One card for each thing in the tally.
function inPackets({ looks, wifi, ble, zigbee, classic, adverts, blue, unread, rest }) {
  if (!looks.length) return [];
  const W = load('wifi'), L = load('ble'), signals = [], longest = Math.max(...looks.map((l) => l.each)), fastest = Math.max(...looks.map((l) => l.fs));
  const least = (a) => a.reduce((p, v) => Math.min(p, v), Infinity), most = (a) => a.reduce((p, v) => Math.max(p, v), -Infinity);
  // What hops: on how many channels, a MHz apart, from the lowest to the highest.
  const hops = (hz) => { const m = [...new Set(hz.map((f) => Math.round(f / 1e6)))], lo = least(m), hi = most(m); return { hz: ((lo + hi) / 2) * 1e6, width: (hi - lo + 1) * 1e6, channels: m.length }; };
  const extent = (list) => { const lo = least(list.map((b) => b.hz - b.width / 2)), hi = most(list.map((b) => b.hz + b.width / 2)); return { hz: Math.round((lo + hi) / 2e6) * 1e6, width: hi - lo, range: hi - lo > 25e6 }; };
  for (const [ch, w] of [...wifi].sort((a, b) => a[0] - b[0])) {
    const nets = [...w.networks.values()], f = [...w.formats].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} × ${k}`).join(', ');
    signals.push({ verdict: 'decoded', what: `Wi-Fi, channel ${ch}${nets.length ? `: ${nets.slice(0, 3).map((n) => (n.hidden ? 'a hidden network' : `“${n.ssid}”`)).join(', ')}${nets.length > 3 ? '…' : ''}` : ''}`, hz: W.channelMhz(ch) * 1e6, width: 20e6, kind: 'bursts', count: w.frames, evidence: [`${plural(w.frames, 'frame header')} read (${f})`, ...(w.whole ? [`${plural(w.whole, 'frame')} complete, check sum right`] : [])], details: [...nets.slice(0, 12).map((n) => `${n.hidden ? '(hidden)' : n.ssid}: ${n.bssid}, ${n.security}`), ...[...w.espnow].slice(0, 12).map(([id, n]) => `ESP-NOW (Espressif boards talking directly) from ${id}: ${plural(n, 'frame')}`), ...(w.stations.size ? [`${plural(w.stations.size, 'sender')} heard`] : [])], tried: [] });
  }
  if (ble.packets || adverts.length) {
    const cut = adverts.filter((b) => b.cut).length, jumps = adverts.filter((b) => !b.cut && b.jumpy).length, weak = adverts.length - cut - jumps;
    for (const b of adverts) ble.channels.add(L.channelAt(b.hz));
    const missed = [...(cut ? [`${cut} cut off by the start or end of a snapshot`] : []), ...(jumps ? [`${jumps} spoiled by the radio’s automatic gain, which kept starting over`] : []), ...(weak ? [`${weak} too weak to read`] : [])], on = `On ${plural(ble.channels.size, 'channel')}: ${[...ble.channels].sort().join(', ')}`;
    const base = { hz: L.channelFreq([...ble.channels][0]), width: 2e6, kind: 'bursts', count: ble.packets + adverts.length, tried: [] };
    if (ble.packets) signals.push({ ...base, verdict: 'decoded', what: `Bluetooth Low Energy adverts from ${plural(ble.devices.size, 'device')}`, evidence: [`${plural(ble.packets, 'packet')} with a right check sum`, on, ...missed], details: [...ble.devices].slice(0, 12).map(([a, i]) => `${a}: ${i}`) });
    else signals.push({ ...base, verdict: 'recognised', what: `Bluetooth Low Energy adverts (${cut >= Math.max(jumps, weak) ? 'cut off' : jumps > weak ? 'spoiled by the automatic gain' : 'too weak to read'})`, evidence: ['1 Mbit/s, two frequencies, on an advertising channel', on, ...missed], details: cut && longest < 4e-4 && fastest > 20e6 ? [`A snapshot at ${fastest / 1e6} MS/s lasts ${duration(longest)}, less than many adverts. At 16 MS/s they fit.`] : [] });
  }
  for (const [ch, z] of [...zigbee].sort((a, b) => a[0] - b[0])) signals.push({ verdict: z.good ? 'decoded' : 'recognised', what: `${z.kinds.size ? [...z.kinds].join(' and ') : 'Zigbee or Thread'} (802.15.4), channel ${ch}`, hz: load('zigbee').channelHz(ch), width: 2e6, kind: 'bursts', count: z.frames, evidence: [`${plural(z.frames, 'frame')} read, ${z.good} with a right check sum`], details: [...(z.pans.size ? [`Networks: ${[...z.pans].join(', ')}`] : []), ...(z.senders.size ? [`${plural(z.senders.size, 'sender')}: ${[...z.senders].slice(0, 8).join(', ')}`] : [])], tried: [] });
  if (classic.size) signals.push({ verdict: 'recognised', what: `Bluetooth Classic: ${plural(classic.size, 'connection')} (headphones, speakers, keyboards…)`, ...hops([...classic.values()].flatMap((v) => [...v.channels])), kind: 'bursts', count: [...classic.values()].reduce((k, v) => k + v.n, 0), evidence: ['Packets that begin with a Bluetooth sync word'], details: [...classic].slice(0, 12).map(([lap, k]) => (lap === load('btclassic').INQUIRY ? `A device looking for others (${k.n})` : `Address part ${load('btclassic').lapText(lap)}: ${plural(k.n, 'packet')} on ${plural(k.channels.size, 'channel')}`)), tried: [] });
  const many = (list, kind, text) => { const k = list.filter((b) => b.kind === kind).length; return k ? [`${k} ${text}`] : []; }, common = (list) => ({ kind: 'bursts', count: list.length, each: median(list.map((b) => b.each)) });
  if (blue.length) signals.push({ ...common(blue), ...hops(blue.map((b) => b.hz)), verdict: 'recognised', what: 'Bluetooth: packets inside connections', evidence: [...many(blue, 'fsk', 'at 1 Mbit/s: two frequencies, 1 MHz wide'), ...many(blue, 'fsk2', 'at 2 Mbit/s: two frequencies, 2 MHz wide (Bluetooth LE’s faster mode)'), ...many(blue, 'psk', 'in steps of phase, a million a second (Bluetooth Classic’s faster modes: music and files)')], details: ['Connected devices hop over 37 to 79 channels and scramble what they send; only the start of a connection tells how'], tried: [['Bluetooth LE adverts', 'not on an advertising channel'], ['Bluetooth Classic', 'no sync word that checks: the start is missing or too weak']] });
  if (unread.length) signals.push({ ...common(unread), ...extent(unread), verdict: 'recognised', what: 'Wi-Fi: frames without their start', evidence: [...many(unread, 'dsss', 'with the same eleven chips every microsecond: 802.11b, as most networks use to announce themselves'), ...many(unread, 'ofdm', 'with a part that comes again after 3.2 µs: 802.11a, g or n')], details: [`Only the start tells how to read a frame, and ${looks.some((l) => l.pieces) ? `a snapshot of ${duration(longest)} mostly begins in the middle of one. More snapshots catch more starts` : 'it isn’t in the recording'}`, ...(fastest < 20e6 ? ['A Wi-Fi channel is 20 MHz wide: 40 MS/s shows it whole'] : [])], tried: [] });
  // The rest, by width.
  const names = [['Wide bursts', 'Wi-Fi most likely: too short, too weak or too cut to read'], ['Bursts 2 to 5 MHz wide', 'Bluetooth LE at 2 Mbit/s, Zigbee, a wireless mouse or a drone'], ['Narrow bursts', 'Bluetooth, or a wireless mouse or keyboard']];
  for (const [n, b] of rest.entries()) {
    if (b.length) signals.push({ ...common(b), verdict: 'unknown', what: names[n][0], hz: Math.round(median(b.map((x) => x.hz)) / 1e5) * 1e5, width: median(b.map((x) => x.width)), snr: most(b.map((x) => x.snr)), evidence: [], details: [`Perhaps: ${names[n][1]}`], tried: n ? [['Bluetooth LE and Classic', 'no address or sync word, no steady beat'], ['Zigbee and Thread', 'no preamble']] : [['Wi-Fi at 1 to 11 Mbit/s (802.11b)', 'no start mark, no chips that repeat'], ['Wi-Fi OFDM (a, g, n, ac, ax)', looks.some((l) => [20e6, 40e6, 80e6].includes(l.fs)) ? 'no training symbols' : 'needs 20, 40 or 80 MS/s']] });
  }
  return signals;
}

// ── The report ──────────────────────────────────────────────────────────────────────────────
const ORDER = { decoded: 0, recognised: 1, unknown: 2 };
async function analyse(recs, { seconds = 30, onProgress = () => {}, cancelled = () => false, time = Date.now(), pause = null } = {}) {
  const report = { signals: [], records: [], networks: [], recordings: [], notes: [] }, parts = [], heard = tally();
  let share = 0, last = 0;
  const ctx = {
    seconds, time,
    step: (v, text) => onProgress((share + Math.min(1, v)) / recs.length, text),
    pause: pause || (async () => { if (cancelled()) { const e = new Error('Stopped'); e.cancelled = true; throw e; } if (Date.now() - last > 24) { await sleep(0); last = Date.now(); } }),
    record: (r) => { if (report.records.length < 5000) report.records.push(r); },
    network: (n, t) => { if (!report.networks.some((o) => o.bssid === n.bssid)) report.networks.push({ ...n, time: t }); },
  };
  for (const rec of recs) {
    const wide = rec.hz > 2.3e9 && rec.fs >= 10e6, r = wide ? await wideband(rec, ctx, heard) : await narrow(rec, ctx);
    parts.push(r); share++;
    report.recordings.push({ name: rec.name, hz: rec.hz, fs: rec.fs, seconds: rec.seconds, looked: r.looked, wide });
    if (!wide && rec.pieces && rec.segments.every((s) => s.count < rec.fs * 1.9e-3)) report.notes.push('Snapshots this short can only be read in the 2.4 and 5 GHz bands, from 10 MS/s up.');
    if (r.looked < rec.seconds - 0.05) report.notes.push(`The first ${duration(r.looked)} of ${duration(rec.seconds)} were analysed.`);
    if (r.echoes) report.notes.push(`${plural(r.echoes, 'weaker burst')} at the same moments as much stronger ones ${r.echoes === 1 ? 'was' : 'were'} left out: usually echoes inside the receiver.`);
    if (r.more) report.notes.push(`${r.more} more weak signals weren’t looked at.`);
  }
  const lines = [], edges = parts.reduce((n, p) => n + (p.edges || 0), 0);
  for (const hz of parts.flatMap((p) => p.lines || [])) if (!lines.some((o) => Math.abs(o - hz) < 3e5)) lines.push(hz);
  if (lines.length) report.notes.push(`${lines.length === 1 ? 'A thin line' : 'Thin lines'} at ${lines.sort((a, b) => a - b).slice(0, 6).map((hz) => mhz(Math.round(hz / 1e5) * 1e5)).join(', ')} that never ${lines.length === 1 ? 'stops was' : 'stop were'} left out: usually the receiver’s own.`);
  if (edges) report.notes.push(`${plural(edges, 'burst')} ${edges === 1 ? 'was' : 'were'} left out because only a small part of ${edges === 1 ? 'it is' : 'each is'} in the recording.`);
  // The same thing found in two recordings is one signal.
  for (const s of [...inPackets(heard), ...parts.flatMap((p) => p.signals)]) {
    const key = (x) => x.what.replace(/:.*| from .*|\(.*/g, '').trim(), old = report.signals.find((o) => key(o) === key(s) && Math.abs(o.hz - s.hz) < 1.1e6 && recs.length > 1);
    if (!old) { report.signals.push(s); continue; }
    // The surer of the two says what it is.
    const surer = ORDER[old.verdict] - ORDER[s.verdict], both = (k) => [...new Set([...old[k], ...s[k]])].slice(0, 16), details = surer > 0 ? s.details : surer < 0 ? old.details : both('details');
    if (surer > 0 || (!surer && s.details.length > old.details.length)) { old.what = s.what; old.verdict = s.verdict; }
    Object.assign(old, { count: (old.count || 0) + (s.count || 0), evidence: both('evidence'), details });
  }
  report.signals.sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict] || (b.snr || 0) - (a.snr || 0));
  report.signals.forEach((s, i) => { s.id = i + 1; s.band = s.channels > 1 || s.range ? '' : load('dsp').describe(s.hz); });
  onProgress(1, 'Done');
  return report;
}

const where = (s) => {
  const end = (side, half = 0) => Math.round((s.hz + side * (s.width / 2 - half)) / 1e6);
  return s.channels > 1 ? `${s.channels} channels from ${end(-1, 5e5)} to ${end(1, 5e5)} MHz` : s.range ? `${end(-1)} to ${end(1)} MHz` : `${mhz(s.hz)}, ${bandwidth(s.width)} wide`;
};
const when = (s) => (s.kind === 'steady' ? 'always on' : `${plural(s.count, 'burst')}${s.each ? ` of about ${duration(s.each)}` : ''}`);
const VERDICTS = { decoded: 'Decoded', recognised: 'Recognised', unknown: 'Unknown' };
function toText(report) {
  const out = report.recordings.map((r) => `${r.name}: ${mhz(r.hz)}, ${r.fs / 1e6} MS/s, ${duration(r.looked)} analysed`);
  for (const s of report.signals) {
    out.push('', `${VERDICTS[s.verdict]}: ${s.what}`, `  ${where(s)}, ${when(s)}${s.band ? ` (${s.band})` : ''}`);
    for (const e of s.evidence) out.push(`  How it’s known: ${e}`);
    for (const d of s.details) out.push(`  ${d}`);
    for (const [name, why] of s.tried) out.push(`  Tried ${name}: ${why}`);
  }
  if (!report.signals.length) out.push('', 'Nothing but noise.');
  return [...out, ...(report.notes.length ? ['', ...report.notes] : [])].join('\n');
}

exports.setDeps = setDeps;
exports.survey = survey;
exports.byChannel = byChannel;
exports.tidy = tidy;
exports.extract = extract;
exports.measureFsk = measureFsk;
exports.measureOfdm = measureOfdm;
exports.measureLora = measureLora;
exports.readSnapshot = readSnapshot;
exports.analyse = analyse;
exports.where = where;
exports.when = when;
exports.VERDICTS = VERDICTS;
exports.toText = toText;
