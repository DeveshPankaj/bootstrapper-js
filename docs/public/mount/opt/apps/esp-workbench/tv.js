// ESP Workbench: analogue TV pictures from I/Q samples, in black and white.
//   - TvReceiver({ fs }).push(iq) draws into .gray (.width × .height, 8 bits a pixel) line by line, as
//     a set does: the carrier's strength (AM) or frequency (FM senders) is the picture, a pulse
//     starts every line, and a train of broad ones starts every field. Without a signal it's snow.
//   - 625 lines / 50 fields (PAL, SECAM) or 525 / 60 (NTSC), told apart by the line rate.
//   - A dongle's 2.4 MHz holds the lower 1.2 MHz of a 5 MHz picture: about 120 points a line.
//   - Digital TV (DVB-T/T2, ATSC, ISDB-T) isn't decoded here: a channel is 6 to 8 MHz wide.
// Written from ITU-R BT.1700 / BT.1701 (line and field timing). Tests: testing/unit/esp-radio.test.ts.

// Times in µs from the front edge of the line's sync pulse. `first`: how many line starts after the
// field sync a field's first picture line comes; `row`: where that line goes in the picture.
const STANDARDS = {
  625: { label: '625 lines (PAL)', lines: 625, rate: 15625, height: 576, start: 10.5, active: 52, broad: 27.3, eq: 2.35, fields: [{ first: 22, row: 0 }, { first: 22, row: 1 }] },
  525: { label: '525 lines (NTSC)', lines: 525, rate: 15734.266, height: 480, start: 9.4, active: 52.6, broad: 27.1, eq: 2.3, fields: [{ first: 18, row: 1 }, { first: 17, row: 0 }] },
};
const SYNC = 4.7; // µs

class TvReceiver {
  constructor({ fs, modulation = 'am', invert = false, smooth = 0 }) {
    Object.assign(this, { fs, modulation, smooth });
    this.sign = invert ? -1 : 1; // +1: the sync pulse is the strongest part (AM as broadcast)
    this.buf = new Float32Array(0);
    this.at = 0; // where the next line starts, in buf
    this.width = fs < 5e6 ? 360 : 720;
    this.pi = 0; this.pq = 0;
    this.fields = 0; this.frames = 0; this.quality = 0; this.blind = 0;
    this.use(625);
    this.period = fs / this.std.rate;
    this.tip = 1; this.blank = 0.75;
    this.half = []; this.k = 0; this.field = 0; this.sinceV = 0; this.vGood = 0;
    this.hunting = true;
  }
  use(standard) {
    this.standard = standard; this.std = STANDARDS[standard]; this.height = this.std.height;
    this.gray = new Uint8ClampedArray(this.width * this.height).fill(16);
  }
  // A picture is there when lines and fields both keep coming where they should.
  get locked() { return this.quality > 0.5 && this.vGood >= 2; }
  get lineHz() { return this.fs / this.period; }

  push(iq) {
    const n = iq.length >> 1, H = this.buf.length, b = new Float32Array(H + n), g = this.sign;
    b.set(this.buf);
    if (this.modulation === 'fm') {
      let { pi, pq } = this;
      for (let i = 0; i < n; i++) { const a = iq[2 * i], c = iq[2 * i + 1]; b[H + i] = -g * Math.atan2(c * pi - a * pq, a * pi + c * pq); pi = a; pq = c; }
      this.pi = pi; this.pq = pq;
    } else for (let i = 0; i < n; i++) b[H + i] = g * Math.hypot(iq[2 * i], iq[2 * i + 1]);
    this.buf = b;
    const need = Math.ceil(this.period * 48);
    if (this.hunting && b.length - this.at > need) this.acquire();
    while (this.at + this.period * 1.2 < b.length) this.line();
    const drop = Math.max(0, Math.floor(this.at) - 16);
    this.buf = b.slice(drop); this.at -= drop;
  }

  // Finds the line rate and the sync pulse in about 45 lines.
  acquire() {
    const found = findLines(this.buf.subarray(Math.floor(this.at)), this.fs);
    if (!found) { this.blind++; return; }
    if (found.standard !== this.standard) this.use(found.standard);
    this.period = found.period; this.at = Math.floor(this.at) + found.phase;
    this.tip = found.tip; this.blank = found.blank;
    this.hunting = false; this.quality = 0.3; this.vGood = 0; this.sinceV = 0; this.half = []; this.k = 1000;
  }

  mean(from, to) { const b = this.buf; let s = 0, a = Math.max(0, Math.round(from)), e = Math.min(b.length, Math.max(a + 1, Math.round(to))); for (let i = a; i < e; i++) s += b[i]; return s / (e - a); }

  line() {
    const { period: P, buf: b, fs } = this, us = fs / 1e6, w = SYNC * us;
    // The sync pulse near where it's due: the window with the most in it, against what follows.
    const reach = Math.max(2, Math.round((this.quality > 0.6 ? 1.2 : 4) * us)), at = Math.round(this.at);
    let best = -1e9, where = 0;
    if (at - reach >= 0) {
      const m = Math.max(1, Math.round(w));
      let s = 0;
      for (let i = at - reach; i < at - reach + m; i++) s += b[i];
      let prev = 0, bestPrev = 0, bestNext = 0, d0 = 0, wait = false;
      for (let d = -reach; d <= reach; d++) {
        if (wait) { bestNext = s; wait = false; }
        if (s > best) { best = s; bestPrev = prev; where = d; wait = true; d0 = d; }
        prev = s;
        s += b[at + d + m] - b[at + d];
      }
      if (d0 > -reach && d0 < reach) { const c = bestPrev - 2 * best + bestNext; if (c < 0) where += (0.5 * (bestPrev - bestNext)) / c; }
      best /= m;
    }
    const porch = this.mean(this.at + 5.6 * us, this.at + 9 * us), step = this.tip - this.blank;
    const ok = best - porch > step * 0.45 && best - porch < step * 2.5 && Math.abs(where + at - this.at) < reach * 0.8;
    this.quality += 0.02 * ((ok ? 1 : 0) - this.quality);
    let start = this.at;
    if (ok) {
      const e = at + where - this.at;
      start += e * 0.25;
      this.period += e * 0.004;
      this.tip += 0.05 * (best - this.tip); this.blank += 0.05 * (porch - this.blank);
    }
    this.fieldSync(start, P);
    this.draw(start, us);
    this.at = start + this.period;
    this.k++; this.sinceV++;
    if (this.quality < 0.12 || Math.abs(this.period / (fs / this.std.rate) - 1) > 0.02 || this.sinceV > 2000) {
      // Lost, or never found a field: look again, and the other way up after a while.
      if (this.sinceV > 2000 && this.quality > 0.5) this.sign = -this.sign;
      this.hunting = true; this.sinceV = 0; this.quality = 0; this.vGood = 0; this.period = fs / this.std.rate;
    }
  }

  // Broad pulses fill five or six half lines; the first one says which field starts.
  fieldSync(start, P) {
    const slice = (this.tip + this.blank) / 2, b = this.buf;
    for (let h = 0; h < 2; h++) {
      let c = 0, n = 0;
      for (let i = Math.round(start + (h * P) / 2), e = i + Math.floor(P / 2); i < e && i < b.length; i++) { n++; if (b[i] > slice) c++; }
      this.half.push({ h, broad: c / Math.max(1, n) > 0.55, line: this.sinceV });
    }
    if (this.half.length > 8) this.half = this.half.slice(-8);
    const H = this.half, i = H.length - 5;
    if (i < 1 || this.sinceV < 200 && this.vGood) return;
    for (const j of [i, i + 1]) {
      if (H[j - 1].broad || !H[j].broad || !(H[j + 1] || {}).broad || !(H[j + 2] || {}).broad) continue;
      const back = this.sinceV - H[j].line, total = this.std.lines, gone = this.sinceV - back;
      this.field = H[j].h; // the first half: field 1, the second: field 2
      this.k = back - this.field;
      const due = Math.abs(gone - total / 2) < 3 || Math.abs(gone - total) < 4;
      const other = total === 625 ? 525 : 625;
      if (!due && Math.abs(gone - other / 2) < 3) { this.use(other); this.k = back - this.field; }
      this.vGood = due ? this.vGood + 1 : 1;
      this.sinceV = back; this.half = [];
      this.fields++;
      if (this.field === 0) this.frames++;
      return;
    }
  }

  draw(start, us) {
    const { std, buf: b, width: W, gray, smooth } = this, f = std.fields[this.field];
    let row = 2 * (this.k - f.first) + f.row;
    // Without a field sync the lines just fill the picture from the top.
    if (!this.vGood) { if (this.k >= std.height + 40 || this.k < 0) { this.k = 0; this.fields++; } row = this.k; }
    if (row < 0 || row >= this.height) return;
    const gain = 255 / Math.max(1e-6, 2.4 * (this.tip - this.blank)), from = start + std.start * us, step = (std.active * us) / W, o = row * W;
    for (let x = 0; x < W; x++) {
      const p = from + x * step, i = Math.floor(p), v = (this.blank - (b[i] + (b[i + 1] - b[i]) * (p - i))) * gain;
      gray[o + x] = smooth ? gray[o + x] * smooth + v * (1 - smooth) : v;
    }
  }
}

// Looks for TV lines in `x` (where the sync pulses are the highest part): their period and phase in
// samples, or null. Lines repeat every 64 µs, so the signal looks like itself eight lines later.
function findLines(x, fs) {
  const us = fs / 1e6, lines = 40, lo = Math.floor((8 * fs) / 15880), hi = Math.ceil((8 * fs) / 15480), n = Math.min(x.length - hi - 2, Math.round((lines * fs) / 15625));
  if (n < (12 * fs) / 15625) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i];
  mean /= n;
  let own = 0;
  for (let i = 0; i < n; i++) own += (x[i] - mean) ** 2;
  // Wide recordings needn't be compared sample by sample.
  const hop = Math.max(1, Math.floor(us / 3)), c = [];
  let best = -1, bestAt = 0;
  for (let lag = lo - 1; lag <= hi + 1; lag++) {
    let s = 0;
    for (let i = 0; i < n; i += hop) s += (x[i] - mean) * (x[i + lag] - mean);
    s *= hop / (own + 1e-20); c.push(s);
    if (lag >= lo && lag <= hi && s > best) { best = s; bestAt = lag; }
  }
  if (best < 0.12) return null;
  const j = bestAt - lo + 1, curve = c[j - 1] - 2 * c[j] + c[j + 1], period = (bestAt + (curve < 0 ? (0.5 * (c[j - 1] - c[j + 1])) / curve : 0)) / 8;
  // One average line; the sync pulse is its highest 4.7 µs.
  const P = Math.floor(period), sum = new Float32Array(P);
  let count = 0;
  for (let l = 0; l * period + P + 1 < x.length && l < lines; l++, count++) { const o = Math.round(l * period); for (let i = 0; i < P; i++) sum[i] += x[o + i]; }
  for (let i = 0; i < P; i++) sum[i] /= count;
  const w = Math.max(1, Math.round(SYNC * us)), mid = (a, m) => { let s = 0; for (let i = 0; i < m; i++) s += sum[(a + i) % P]; return s / m; };
  let tip = -1e9, phase = 0;
  for (let i = 0; i < P; i++) { const v = mid(i, w); if (v > tip) { tip = v; phase = i; } }
  // What makes it a sync pulse: flat ground on both sides of it, lower than the pulse.
  const blank = mid(phase + Math.round(5.6 * us), Math.max(1, Math.round(3.4 * us))), before = mid(phase + P - Math.round(1.4 * us), Math.max(1, Math.round(us)));
  let sd = 0;
  for (let i = 0; i < P; i++) sd += (sum[i] - mean) ** 2;
  sd = Math.sqrt(sd / P);
  if (!(tip - blank > 0.25 * sd) || !(tip - before > 0.12 * sd)) return null;
  const hz = fs / period;
  return { period, phase, tip, blank, score: best, hz, standard: Math.abs(hz - 15625) < Math.abs(hz - 15734.27) ? 625 : 525 };
}

// The level (0 = white … blanking … 1 = sync tip) of a picture signal `t` µs into line `l` (0-based)
// of a frame, as broadcast: 0.75 is black, 0.125 white. picture(x, y) → 0…1, both 0…1.
function level(standard, l, t, picture) {
  const s = STANDARDS[standard], line = 1e6 / s.rate, half = line / 2, h = 2 * l + (t >= half ? 1 : 0), u = t % half;
  const inside = (from, n) => h >= from && h < from + n;
  const pal = standard === 625;
  // In half lines from the start of the frame. The frame starts with field 1's broad pulses (625),
  // or with the narrow ones before them (525).
  const broad = pal ? inside(0, 5) || inside(625, 5) : inside(6, 6) || inside(531, 6);
  const narrow = pal ? inside(5, 5) || inside(630, 5) || inside(620, 5) || inside(1245, 5) : inside(0, 6) || inside(12, 6) || inside(525, 6) || inside(537, 6);
  if (broad) return u < s.broad ? 1 : 0.75;
  if (narrow) return u < s.eq ? 1 : 0.75;
  if (t < SYNC) return 1;
  const x = (t - s.start) / s.active;
  if (x < 0 || x >= 1) return 0.75;
  // Lines since the field sync's start, as the receiver counts them.
  const k1 = pal ? l : l - 3, k2 = pal ? l - 313 : l - 266, f = k2 < 0 ? 0 : 1, row = 2 * ((f ? k2 : k1) - s.fields[f].first) + s.fields[f].row;
  return row < 0 || row >= s.height ? 0.75 : 0.75 - 0.625 * Math.max(0, Math.min(1, picture(x, row / s.height)));
}

// Channels: [name, picture carrier in MHz]. Analogue sound is a carrier of its own, `sound` MHz up.
const range = (from, to, first, step, name) => Array.from({ length: to - from + 1 }, (_, i) => [name(from + i), Math.round((first + i * step) * 100) / 100]);
const CHANNELS = {
  'PAL B/G': { standard: 625, sound: 5.5, where: 'India, most of Europe, Africa, Australia', list: [...range(2, 4, 48.25, 7, (n) => `E${n}`), ...range(5, 12, 175.25, 7, (n) => `E${n}`), ...range(21, 69, 471.25, 8, (n) => `${n}`)] },
  'NTSC M': { standard: 525, sound: 4.5, where: 'the Americas, Japan’s neighbours; consoles and VCRs on 3 or 4', list: [['2', 55.25], ['3', 61.25], ['4', 67.25], ['5', 77.25], ['6', 83.25], ...range(7, 13, 175.25, 6, (n) => `${n}`), ...range(14, 51, 471.25, 6, (n) => `${n}`)] },
};

exports.STANDARDS = STANDARDS;
exports.CHANNELS = CHANNELS;
exports.TvReceiver = TvReceiver;
exports.findLines = findLines;
exports.level = level;
