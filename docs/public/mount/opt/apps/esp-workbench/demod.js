// ESP Workbench: listening. A Receiver takes the blocks of a continuous I/Q stream and gives 48 kHz
// sound for one channel in it: push(iq) → { left, right, stereo, level, open }.
//   - wfm: broadcast FM (±75 kHz), in stereo when the 19 kHz pilot is there, with RDS (rds.js).
//   - nfm: voice FM. am: the envelope. usb / lsb: single sideband.
// Blocks may have any length: every filter keeps its state between them, so nothing clicks at the
// joins. The pieces (Mixer, Fir, Resampler, lowpassTaps) are shared with the other decoders.
// Tests: testing/unit/esp-radio.test.ts.

const TAU = 2 * Math.PI;
const AUDIO_RATE = 48000;
let load = null;
const setDeps = (loader) => { load = loader; };

const bessel0 = (x) => { let s = 1, t = 1; for (let k = 1; k < 40; k++) { t *= (x / (2 * k)) ** 2; s += t; if (t < 1e-9 * s) break; } return s; };

// A linear-phase low-pass FIR (Kaiser window): flat to `pass`, `atten` dB down from `stop` (Hz).
function lowpassTaps(fs, pass, stop, atten = 60) {
  const beta = atten > 50 ? 0.1102 * (atten - 8.7) : 0.5842 * Math.max(0, atten - 21) ** 0.4 + 0.07886 * Math.max(0, atten - 21);
  const n = Math.max(3, Math.ceil(((atten - 8) * fs) / (2.285 * TAU * Math.max(1e-9, stop - pass))) + 1) | 1;
  const fc = (pass + stop) / 2 / fs, m = (n - 1) / 2, h = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const t = i - m;
    h[i] = (t === 0 ? 2 * fc : Math.sin(TAU * fc * t) / (Math.PI * t)) * bessel0(beta * Math.sqrt(Math.max(0, 1 - (t / m) ** 2)));
    sum += h[i];
  }
  for (let i = 0; i < n; i++) h[i] /= sum;
  return h;
}

// A FIR over a stream, keeping one output in `factor`. ch 1: real samples, 2: interleaved I/Q.
class Fir {
  constructor(taps, factor = 1, ch = 1) {
    this.taps = taps; this.factor = factor; this.ch = ch;
    this.hist = new Float32Array((taps.length - 1) * ch);
    this.skip = 0; // samples to pass over before the next output
  }
  push(x) {
    const { taps: h, factor, ch } = this, T = h.length, H = this.hist.length;
    const b = new Float32Array(H + x.length);
    b.set(this.hist); b.set(x, H);
    const n = b.length / ch, last = n - T;
    const out = new Float32Array((last >= this.skip ? Math.floor((last - this.skip) / factor) + 1 : 0) * ch);
    let p = this.skip, k = 0;
    if (ch === 2) {
      for (; p <= last; p += factor) {
        let a = 0, c = 0;
        for (let i = 0, j = 2 * p; i < T; i++, j += 2) { a += h[i] * b[j]; c += h[i] * b[j + 1]; }
        out[k++] = a; out[k++] = c;
      }
    } else {
      for (; p <= last; p += factor) {
        let a = 0;
        for (let i = 0; i < T; i++) a += h[i] * b[p + i];
        out[k++] = a;
      }
    }
    this.skip = p - (n - (T - 1));
    this.hist = b.slice(b.length - H);
    return out;
  }
}

// Moves a signal at +hz to 0 Hz, phase-continuous from block to block (and across set()).
class Mixer {
  constructor(hz, fs) { this.c = 1; this.s = 0; this.set(hz, fs); }
  set(hz, fs) { this.hz = hz; const w = (-TAU * hz) / fs; this.dc = Math.cos(w); this.ds = Math.sin(w); }
  push(iq) {
    if (!this.hz) return iq;
    const n = iq.length, out = new Float32Array(n), { dc, ds } = this;
    let { c, s } = this;
    for (let i = 0; i < n; i += 2) {
      const a = iq[i], b = iq[i + 1];
      out[i] = a * c - b * s; out[i + 1] = a * s + b * c;
      const t = c * dc - s * ds; s = c * ds + s * dc; c = t;
    }
    const r = 1 / Math.hypot(c, s);
    this.c = c * r; this.s = s * r;
    return out;
  }
}

// Real samples from one rate to another, any ratio (windowed sinc, 256 phases). `trim` nudges the
// ratio while it runs: the player uses it to follow the sound card's clock.
class Resampler {
  constructor(from, to, taps = 32) {
    this.step = from / to; this.trim = 1; this.taps = taps; this.half = taps >> 1;
    const P = 256, cut = Math.min(1, to / from) * 0.94, tab = new Float32Array((P + 1) * taps);
    for (let p = 0; p <= P; p++) {
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const t = k - this.half + 1 - p / P, w = bessel0(7 * Math.sqrt(Math.max(0, 1 - (t / this.half) ** 2)));
        const v = (Math.abs(t) < 1e-9 ? cut : Math.sin(Math.PI * cut * t) / (Math.PI * t)) * w;
        tab[p * taps + k] = v; sum += v;
      }
      for (let k = 0; k < taps; k++) tab[p * taps + k] /= sum;
    }
    this.tab = tab; this.phases = P;
    this.buf = new Float32Array(taps);
    this.at = this.half; // the next output's place in buf, in input samples
  }
  push(x) {
    const { taps: T, half, tab, phases } = this, b = new Float32Array(this.buf.length + x.length);
    b.set(this.buf); b.set(x, this.buf.length);
    const step = this.step * this.trim, out = [];
    let u = this.at;
    for (; Math.floor(u) + half < b.length; u += step) {
      const i = Math.floor(u), p = Math.floor((u - i) * phases) * T, o = i - half + 1;
      let a = 0;
      for (let k = 0; k < T; k++) a += tab[p + k] * b[o + k];
      out.push(a);
    }
    const drop = Math.max(0, Math.min(b.length, Math.floor(u) - half + 1));
    this.buf = b.slice(drop); this.at = u - drop;
    return Float32Array.from(out);
  }
}

// What each mode listens to: its channel's width (Hz), and the widths offered.
const MODES = {
  wfm: { label: 'FM', title: 'Broadcast FM (stereo, with the station’s name)', width: 190e3, widths: [120e3, 190e3] },
  nfm: { label: 'NFM', title: 'Narrow FM: two-way radios, marine, amateur', width: 12.5e3, widths: [6.25e3, 12.5e3, 25e3] },
  am: { label: 'AM', title: 'AM: aircraft voice, and bursts as clicks', width: 9e3, widths: [6e3, 9e3, 15e3, 40e3] },
  usb: { label: 'USB', title: 'Upper sideband', width: 2.7e3, widths: [2.1e3, 2.7e3, 3.5e3] },
  lsb: { label: 'LSB', title: 'Lower sideband', width: 2.7e3, widths: [2.1e3, 2.7e3, 3.5e3] },
};
// What people usually transmit at a frequency.
function modeAt(hz) {
  const f = hz / 1e6;
  if (f >= 64 && f < 108.05) return 'wfm';
  if (f >= 108 && f < 137) return 'am';
  if (f >= 2300) return 'am'; // 2.4 GHz: bursts, heard as clicks
  return 'nfm';
}

const onePole = (hz, fs) => 1 - Math.exp((-TAU * hz) / fs);

class Receiver {
  // offset: the channel's distance from the stream's centre (Hz). squelch: open above this level
  // (dBFS in the channel), null for always. deemphasis: 50 µs in most of the world, 75 µs in the
  // Americas and Korea.
  constructor({ fs, mode = 'nfm', offset = 0, width, squelch = null, deemphasis = 50e-6 }) {
    const M = MODES[mode];
    if (!M) throw new Error(`Unknown mode ${mode}`);
    this.fs = fs; this.mode = mode; this.squelch = squelch; this.deemphasis = deemphasis;
    this.width = Math.min(width || M.width, fs * 0.9);
    const half = this.width / 2;
    this.mixer = new Mixer(offset, fs);
    // Down to 240–480 kHz, then the channel's own filter (and to 48–96 kHz for the narrow modes).
    const d1 = Math.max(1, Math.floor(fs / 240e3));
    this.r1 = fs / d1;
    this.first = d1 > 1 ? new Fir(lowpassTaps(fs, half, this.r1 - half), d1, 2) : null;
    const d2 = mode === 'wfm' ? 1 : Math.max(1, Math.floor(this.r1 / AUDIO_RATE));
    this.r2 = this.r1 / d2;
    const stop = Math.min(half * 1.35, this.r1 / 2, Math.max(half * 1.05, this.r2 - half));
    this.channel = new Fir(lowpassTaps(this.r1, Math.min(half * 0.95, stop * 0.9), stop), d2, 2);
    this.level = -120; this.open = squelch == null; this.fade = this.open ? 1 : 0;
    this.pi = 0; this.pq = 0; // the last sample, for the discriminator
    if (mode === 'wfm') this.setupWfm(); else this.setupVoice();
    this.stereo = false;
  }

  tune(offset) { this.mixer.set(offset, this.fs); }
  set trim(v) { this.outL.trim = v; if (this.outR) this.outR.trim = v; }

  setupWfm() {
    const d = Math.max(1, Math.floor(this.r1 / AUDIO_RATE));
    this.ra = this.r1 / d;
    // 15 kHz of sound, with the 19 kHz pilot already gone.
    const taps = lowpassTaps(this.r1, 15e3, 18.6e3, 55);
    this.sum = new Fir(taps, d); this.dif = new Fir(taps, d);
    this.outL = new Resampler(this.ra, AUDIO_RATE); this.outR = new Resampler(this.ra, AUDIO_RATE);
    this.de = 1 - Math.exp(-1 / (this.ra * this.deemphasis));
    this.dl = 0; this.dr = 0;
    // The pilot's phase-locked loop: about 4 Hz wide, so the music beside it doesn't pull it.
    const wn = (TAU * 4) / this.r1;
    this.pll = { th: 0, w: (TAU * 19e3) / this.r1, kp: 1.6 * wn, ki: wn * wn, i: 0.02, q: 0, a: onePole(3, this.r1), half: false };
    this.rds = load ? new (load('rds').Rds)(this.r1) : null;
  }

  setupVoice() {
    const { mode, r2 } = this;
    this.ra = r2;
    const top = Math.min(r2 * 0.42, mode === 'nfm' ? 3.6e3 : this.width / 2);
    this.voice = new Fir(lowpassTaps(r2, top, Math.min(r2 * 0.5, top * 1.35), 50), 1);
    this.outL = new Resampler(r2, AUDIO_RATE);
    this.dc = 0; this.dcRate = onePole(mode === 'nfm' ? 180 : 40, r2);
    // Two-way radios raise their high tones by 6 dB per octave above 300 Hz.
    this.de = onePole(300, r2); this.dl = 0;
    this.peak = 1e-4;
    if (mode === 'usb' || mode === 'lsb') {
      const mid = (mode === 'usb' ? 1 : -1) * (200 + this.width / 2);
      this.down = new Mixer(mid, r2); this.up = new Mixer(-mid, r2);
      this.side = new Fir(lowpassTaps(r2, this.width / 2, this.width / 2 + 250, 55), 1, 2);
    }
  }

  push(iq) {
    let x = this.mixer.push(iq);
    if (this.first) x = this.first.push(x);
    x = this.channel.push(x);
    const n = x.length >> 1;
    if (!n) return { left: new Float32Array(0), right: null, stereo: this.stereo, level: this.level, open: this.open };
    let p = 0;
    for (let i = 0; i < x.length; i++) p += x[i] * x[i];
    this.level = 10 * Math.log10(p / n + 1e-12);
    // Squelch, with 2 dB of hysteresis.
    this.open = this.squelch == null || this.level > this.squelch - (this.open ? 2 : 0);
    if (this.mode === 'wfm') return this.wfm(x);
    let s = this.mode === 'nfm' ? this.fm(x) : this.mode === 'am' ? this.am(x) : this.ssb(x);
    s = this.gate(this.outL.push(s));
    return { left: s, right: null, stereo: false, level: this.level, open: this.open };
  }

  // A closed squelch fades out over 5 ms instead of cutting.
  gate(s) {
    const to = this.open ? 1 : 0, d = 1 / (AUDIO_RATE * 0.005);
    if (this.fade === to && to === 1) return s;
    let f = this.fade;
    for (let i = 0; i < s.length; i++) { f = to > f ? Math.min(1, f + d) : Math.max(0, f - d); s[i] *= f; }
    this.fade = f;
    return s;
  }

  fm(x) {
    const n = x.length >> 1, out = new Float32Array(n), k = this.r2 / (TAU * (this.width > 20e3 ? 5e3 : 2.5e3));
    let { pi, pq, dc, dl } = this;
    for (let i = 0; i < n; i++) {
      const a = x[2 * i], b = x[2 * i + 1], v = Math.atan2(b * pi - a * pq, a * pi + b * pq) * k;
      pi = a; pq = b;
      dc += this.dcRate * (v - dc);
      dl += this.de * (v - dc - dl);
      out[i] = Math.max(-1, Math.min(1, dl * 2));
    }
    Object.assign(this, { pi, pq, dc, dl });
    return this.voice.push(out);
  }

  am(x) {
    const n = x.length >> 1, env = new Float32Array(n);
    let { dc } = this;
    for (let i = 0; i < n; i++) { const v = Math.hypot(x[2 * i], x[2 * i + 1]); dc += this.dcRate * (v - dc); env[i] = v - dc; }
    this.dc = dc;
    return this.agc(this.voice.push(env));
  }

  ssb(x) {
    const y = this.up.push(this.side.push(this.down.push(x))), n = y.length >> 1, out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = y[2 * i];
    return this.agc(out);
  }

  // Keeps the loudness steady: quick to turn down, slow (about a second) to turn up.
  agc(s) {
    const fall = Math.exp(-1 / (this.r2 * 0.9));
    let { peak } = this;
    for (let i = 0; i < s.length; i++) {
      const v = Math.abs(s[i]);
      peak = v > peak ? peak + (v - peak) * 0.2 : Math.max(1e-5, peak * fall);
      s[i] = Math.max(-1, Math.min(1, (s[i] / peak) * 0.5));
    }
    this.peak = peak;
    return s;
  }

  // Broadcast FM. The multiplex holds left + right to 15 kHz, a pilot tone at 19 kHz, left − right
  // around 38 kHz (twice the pilot) and RDS around 57 kHz (three times).
  wfm(x) {
    const n = x.length >> 1, k = this.r1 / (TAU * 75e3), L = this.pll;
    const mpx = new Float32Array(n), dif = new Float32Array(n), sub = this.rds ? new Float32Array(2 * n) : null, marks = [];
    let { pi, pq } = this, { th, w, i: li, q: lq, half } = L;
    for (let i = 0; i < n; i++) {
      const a = x[2 * i], b = x[2 * i + 1], m = Math.atan2(b * pi - a * pq, a * pi + b * pq) * k;
      pi = a; pq = b;
      mpx[i] = m;
      const c = Math.cos(th), s = Math.sin(th);
      li += L.a * (m * s - li); lq += L.a * (m * c - lq);
      dif[i] = 4 * m * s * c; // 2 · m · sin 2θ
      if (sub) { sub[2 * i] = m * c * (4 * c * c - 3); sub[2 * i + 1] = -m * s * (3 - 4 * s * s); } // m · e^(−3jθ)
      const e = Math.max(-20, Math.min(20, (m * c) / Math.max(0.01, Math.abs(li))));
      w += L.ki * e; th += w + L.kp * e;
      // Every second turn of the pilot is one of RDS's eight samples per bit.
      if (th >= TAU) { th -= TAU; half = !half; if (half) marks.push(i); }
    }
    Object.assign(this, { pi, pq }); Object.assign(L, { th, w, i: li, q: lq, half });
    const pilot = 2 * Math.hypot(li, lq);
    this.pilot = li > 0 && Math.abs(lq) < li * 0.5 ? pilot : 0;
    this.stereo = this.pilot > (this.stereo ? 0.025 : 0.04);
    if (sub) this.rds.push(sub, marks);
    const M = this.sum.push(mpx), S = this.dif.push(dif), left = new Float32Array(M.length), right = new Float32Array(M.length);
    for (let i = 0; i < M.length; i++) {
      const s = this.stereo ? S[i] : 0;
      this.dl += this.de * (M[i] + s - this.dl); this.dr += this.de * (M[i] - s - this.dr);
      left[i] = Math.max(-1, Math.min(1, this.dl)); right[i] = Math.max(-1, Math.min(1, this.dr));
    }
    const f = this.fade, l = this.gate(this.outL.push(left));
    this.fade = f;
    return { left: l, right: this.gate(this.outR.push(right)), stereo: this.stereo, level: this.level, open: this.open };
  }
}

exports.setDeps = setDeps;
exports.AUDIO_RATE = AUDIO_RATE;
exports.MODES = MODES;
exports.modeAt = modeAt;
exports.lowpassTaps = lowpassTaps;
exports.Fir = Fir;
exports.Mixer = Mixer;
exports.Resampler = Resampler;
exports.Receiver = Receiver;
