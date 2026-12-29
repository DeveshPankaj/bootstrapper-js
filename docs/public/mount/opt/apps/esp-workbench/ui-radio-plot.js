// ESP Workbench › Radio: the spectrum and the waterfall. A Plot draws into two canvases:
//   feed({ iq, fs, hz }, { fft, avg, peakHold })   a block of samples; short ones are gathered until they
//                                                  fill an FFT, and at most 70 rows a second are drawn
//   set(hz, fs)                                    the axes, before anything was heard
//   listen = { hz, from, to }                      the channel being heard, as a band
//   marks = [{ id, hz, width }], selected = id     what Analyse found, numbered
//   at(clientX) → { x, hz, db }                    what's under the pointer
//   strongest(width) → Hz, nearest(hz, reach) → Hz where a signal is
// The spectrum is a Welch average (dsp.spectrum), smoothed over frames; the waterfall maps the same dB
// scale onto one blue ramp. The scale follows the noise floor and the strongest signal, slowly.

let load = null;
const setDeps = (loader) => { load = loader; };
const MHZ = 1e6, GUTTER = 38;
const rateText = (r) => (r >= MHZ ? `${+(r / MHZ).toFixed(3)} MS/s` : `${+(r / 1e3).toFixed(3)} kS/s`);
const freqText = (hz) => `${(hz / MHZ).toFixed(hz % 1e3 ? 4 : 3)} MHz`;

// One blue ramp, dark to light on a dark window and light to dark on a light one.
const RAMPS = {
  dark: [[0, [6, 9, 20]], [0.35, [12, 52, 128]], [0.65, [10, 132, 255]], [0.85, [120, 205, 255]], [1, [255, 255, 255]]],
  light: [[0, [246, 248, 252]], [0.35, [176, 204, 245]], [0.65, [47, 123, 229]], [0.85, [14, 58, 140]], [1, [3, 18, 48]]],
};
const lutOf = (stops) => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 1;
    while (k < stops.length - 1 && stops[k][0] < t) k++;
    const [t0, c0] = stops[k - 1], [t1, c1] = stops[k], f = (t - t0) / (t1 - t0 || 1);
    for (let j = 0; j < 3; j++) lut[i * 3 + j] = c0[j] + (c1[j] - c0[j]) * f;
  }
  return lut;
};
const TICKS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 25, 50].map((s) => s * MHZ);

class Plot {
  constructor() {
    Object.assign(this, { spec: null, fall: null, colors: null, lut: null, pending: false, listen: null, marks: [], selected: null, empty: '' });
    this.set(2428e6, 8e6);
  }

  // Other axes: what the waterfall holds wouldn't fit them.
  set(hz, fs) {
    if (this.fall && (hz !== this.center || fs !== this.span)) this.fall.getContext('2d').clearRect(0, 0, this.fall.width, this.fall.height);
    Object.assign(this, { center: hz, span: fs, avg: null, peak: null, lo: -100, hi: -20, held: null, heldN: 0, count: 0, last: 0, times: [] });
    this.request();
  }
  get fps() { const now = performance.now(); this.times = this.times.filter((t) => now - t < 2000); return this.times.length / 2; }

  attach(spec, fall) {
    this.spec = spec; this.fall = fall;
    const win = spec.ownerDocument.defaultView, fit = () => {
      const dpr = win.devicePixelRatio || 1;
      for (const c of [spec, fall]) {
        if (!c.clientWidth) continue;
        const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
        if (c.width === w && c.height === h) continue;
        // A waterfall that changes size keeps what it shows.
        const old = c === fall && c.width && c.height ? win.document.createElement('canvas') : null;
        if (old) { old.width = c.width; old.height = c.height; old.getContext('2d').drawImage(c, 0, 0); }
        c.width = w; c.height = h;
        if (old && old.width === w) c.getContext('2d').drawImage(old, 0, 0);
      }
      this.request();
    };
    const ro = new win.ResizeObserver(fit);
    ro.observe(spec); ro.observe(fall);
    this.recolor(); fit();
    return () => { ro.disconnect(); this.spec = null; this.fall = null; };
  }

  recolor() {
    if (!this.spec) return;
    const root = this.spec.ownerDocument.documentElement, cs = root.ownerDocument.defaultView.getComputedStyle(root), v = (n, d) => (cs.getPropertyValue(n) || d).trim();
    const mode = root.getAttribute('data-appearance') === 'light' ? 'light' : 'dark';
    this.colors = { accent: v('--accent', '#0a84ff'), text: v('--vs-text', '#fff'), text2: v('--vs-text-2', '#aaa'), text3: v('--vs-text-3', '#888'), grid: v('--vs-separator', 'rgba(255,255,255,0.1)'), font: v('--vs-font', 'sans-serif') };
    // The rows drawn so far are in the other colours.
    if (this.mode && this.mode !== mode && this.fall) this.fall.getContext('2d').clearRect(0, 0, this.fall.width, this.fall.height);
    this.mode = mode; this.lut = lutOf(RAMPS[mode]);
    this.request();
  }

  request() {
    if (this.pending || !this.spec) return;
    this.pending = true;
    this.spec.ownerDocument.defaultView.requestAnimationFrame(() => { this.pending = false; this.draw(); });
  }

  feed({ iq, fs, hz }, { fft, avg, peakHold }) {
    if (this.center !== hz || this.span !== fs) this.set(hz, fs);
    const D = load('dsp'), now = performance.now();
    let x = iq;
    if (iq.length < 2 * fft) {
      if (!this.held || this.held.length !== 2 * fft) { this.held = new Float32Array(2 * fft); this.heldN = 0; }
      const take = Math.min(iq.length, 2 * fft - this.heldN);
      this.held.set(iq.subarray(0, take), this.heldN); this.heldN += take;
      if (this.heldN < 2 * fft) return;
      x = this.held; this.heldN = 0;
    }
    if (now - this.last < 14) return;
    this.last = now; this.times.push(now); this.count++;
    const segs = Math.min(x.length >> 1, fft * 16), db = D.spectrum(segs === x.length >> 1 ? x : x.subarray(0, segs * 2), fft);
    if (!this.avg || this.avg.length !== fft) { this.avg = Float32Array.from(db); this.peak = null; } else for (let i = 0; i < fft; i++) this.avg[i] = avg * this.avg[i] + (1 - avg) * db[i];
    if (!peakHold) this.peak = null;
    else if (!this.peak) this.peak = Float32Array.from(this.avg);
    else for (let i = 0; i < fft; i++) if (this.avg[i] > this.peak[i]) this.peak[i] = this.avg[i];
    const floor = D.median(this.avg);
    let top = -Infinity;
    for (let i = 0; i < fft; i++) if (this.avg[i] > top) top = this.avg[i];
    const lo = Math.floor(floor - 12), hi = Math.max(lo + 30, Math.ceil(top + 8));
    this.lo = this.count === 1 ? lo : this.lo + (lo - this.lo) * 0.08;
    this.hi = this.count === 1 ? hi : this.hi + (hi - this.hi) * 0.08;
    this.row(this.avg);
    this.request();
  }

  // One row of the waterfall.
  row(db) {
    const c = this.fall;
    if (!c || !c.width || !this.lut) return;
    const g = c.getContext('2d'), W = c.width, H = c.height, dpr = W / Math.max(1, c.clientWidth), left = Math.round(GUTTER * dpr), plotW = W - left;
    if (plotW < 1) return;
    if (H > 1) g.drawImage(c, 0, 0, W, H - 1, 0, 1, W, H - 1);
    const row = g.createImageData(plotW, 1), { lut } = this, n = db.length, range = this.hi - this.lo;
    for (let x = 0; x < plotW; x++) {
      const a = Math.floor((x / plotW) * n), b = Math.max(a + 1, Math.floor(((x + 1) / plotW) * n));
      let m = -Infinity;
      for (let i = a; i < b && i < n; i++) if (db[i] > m) m = db[i];
      const t = Math.max(0, Math.min(255, Math.round(((m - this.lo) / range) * 255)));
      row.data[x * 4] = lut[t * 3]; row.data[x * 4 + 1] = lut[t * 3 + 1]; row.data[x * 4 + 2] = lut[t * 3 + 2]; row.data[x * 4 + 3] = 255;
    }
    g.putImageData(row, left, 0);
  }

  // ── What's where ──────────────────────────────────────────────────────────────────────────
  at(clientX) {
    if (!this.spec) return null;
    const r = this.spec.getBoundingClientRect(), plotW = r.width - GUTTER, x = clientX - r.left - GUTTER;
    if (x < 0 || x > plotW || !this.span) return null;
    const bin = this.avg ? Math.min(this.avg.length - 1, Math.floor((x / plotW) * this.avg.length)) : -1;
    return { x: x + GUTTER, hz: this.center - this.span / 2 + (x / plotW) * this.span, db: bin >= 0 ? this.avg[bin] : null };
  }
  // The middle of the strongest `width` Hz in view.
  strongest(width) {
    if (!this.avg) return null;
    const n = this.avg.length, hz = this.span / n, w = Math.max(1, Math.min(n, Math.round(width / hz))), p = Float64Array.from(this.avg, (v) => 10 ** (v / 10));
    let sum = 0, best = -1, end = 0;
    for (let i = 0; i < n; i++) { sum += p[i]; if (i >= w) sum -= p[i - w]; if (i >= w - 1 && sum > best) { best = sum; end = i; } }
    return this.center - this.span / 2 + (end - (w - 1) / 2 + 0.5) * hz;
  }
  // The strongest point within `reach` Hz of `hz`: where a click near a signal meant to go.
  nearest(hz, reach) {
    if (!this.avg) return hz;
    const n = this.avg.length, bin = this.span / n, from = this.center - this.span / 2, a = Math.max(0, Math.floor((hz - reach - from) / bin)), b = Math.min(n - 1, Math.ceil((hz + reach - from) / bin));
    let k = -1;
    for (let i = a; i <= b; i++) if (k < 0 || this.avg[i] > this.avg[k]) k = i;
    return k < 0 ? hz : from + (k + 0.5) * bin;
  }

  // ── The spectrum ──────────────────────────────────────────────────────────────────────────
  draw() {
    const c = this.spec, col = this.colors;
    if (!c || !c.width || !col) return;
    const g = c.getContext('2d'), W = c.width, H = c.height, dpr = W / Math.max(1, c.clientWidth), { center, span } = this;
    g.clearRect(0, 0, W, H);
    // Bands along the top in rows (BLE advertising and allocations, Wi-Fi, 802.15.4), markers as thin
    // lines. Each label sits on its channel's centre, and only where it doesn't run into another.
    const bands = span ? load('dsp').bands(center, span) : [];
    const rowOf = { band: 0, 'ble-adv': 0, wifi: 1, zigbee: 2 };
    const strip = bands.filter((b) => rowOf[b.kind] != null);
    const rowCount = strip.reduce((n, b) => Math.max(n, rowOf[b.kind] + 1), 1);
    const left = GUTTER * dpr, bottom = 18 * dpr, top = Math.max(22, 6 + rowCount * 12) * dpr, plotW = W - left, plotH = H - bottom - top;
    if (plotW < 1 || plotH < 1) return;
    const rowY = (r) => 2 * dpr + r * 12 * dpr, xc = (hz) => left + ((hz - (center - span / 2)) / span) * plotW;
    g.font = `${10 * dpr}px ${col.font}`;
    for (const b of strip) {
      if (b.kind === 'wifi' && !b.main) continue;
      const x0 = Math.max(left, xc(b.f0)), x1 = Math.min(W, xc(b.f1));
      if (x1 - x0 < 2) continue;
      g.fillStyle = b.kind === 'ble-adv' ? col.accent : col.grid;
      g.globalAlpha = b.kind === 'ble-adv' ? 0.35 : 1;
      g.fillRect(x0 + dpr, rowY(rowOf[b.kind]), x1 - x0 - 2 * dpr, 10 * dpr);
      g.globalAlpha = 1;
    }
    const placed = [[], [], []];
    const rank = (b) => (b.kind === 'ble-adv' ? 0 : b.kind === 'wifi' && b.main ? 1 : b.kind === 'zigbee' ? 2 : b.kind === 'wifi' ? 3 : 4);
    for (const b of strip.slice().sort((p, q) => rank(p) - rank(q))) {
      const r = rowOf[b.kind];
      // An allocation is labelled in the middle of what shows of it; a channel only at its centre.
      const shownA = Math.max(left, xc(b.f0)), shownZ = Math.min(W, xc(b.f1));
      const at = b.kind === 'band' ? (shownA + shownZ) / 2 : xc(b.c);
      if (at < left || at > W) continue;
      for (const text of b.kind === 'wifi' && !b.main ? [b.short] : [b.label, b.short]) {
        const w = g.measureText(text).width, a = Math.max(left, Math.min(W - w, at - w / 2)), z = a + w;
        if (b.kind === 'band' && w + 6 * dpr > shownZ - shownA) continue;
        if (placed[r].some(([p, q]) => z + 4 * dpr > p && a < q + 4 * dpr)) continue;
        placed[r].push([a, z]);
        g.fillStyle = col.text2;
        g.fillText(text, a, rowY(r) + 8.5 * dpr);
        break;
      }
    }
    // A Wi-Fi channel without room for its number still shows where its centre is.
    for (const b of strip) {
      if (b.kind !== 'wifi') continue;
      const x = Math.round(xc(b.c));
      if (x < left || x > W || placed[1].some(([p, q]) => x >= p - 2 * dpr && x <= q + 2 * dpr)) continue;
      g.fillStyle = b.main ? col.text2 : col.text3;
      g.fillRect(x - Math.round(dpr / 2), rowY(1) + (b.main ? 0 : 3 * dpr), Math.max(1, Math.round(dpr)), (b.main ? 10 : 4) * dpr);
    }
    // Row titles in the gutter, so a bare "6" reads as Wi-Fi 6.
    g.textAlign = 'right'; g.fillStyle = col.text3;
    for (const [kind, title, r] of [['ble-adv', 'BLE', 0], ['wifi', 'Wi-Fi', 1], ['zigbee', '15.4', 2]]) if (strip.some((b) => b.kind === kind)) g.fillText(title, left - 5 * dpr, rowY(r) + 8.5 * dpr);
    // Grid, the dB axis and the frequencies.
    g.font = `${10.5 * dpr}px ${col.font}`;
    const { lo, hi } = this, yOf = (db) => Math.max(top, Math.min(top + plotH, top + plotH * (1 - (db - lo) / (hi - lo))));
    g.strokeStyle = col.grid; g.lineWidth = dpr;
    const every = (plotH / (hi - lo)) * 10 < 15 * dpr ? 20 : 10;
    for (let db = Math.ceil(lo / every) * every; db <= hi; db += every) {
      const y = Math.round(yOf(db)) + 0.5;
      g.beginPath(); g.moveTo(left, y); g.lineTo(W, y); g.stroke();
      g.fillText(`${db}`, left - 5 * dpr, y + 3.5 * dpr);
    }
    g.textAlign = 'center';
    const step = TICKS.find((s) => span / s <= Math.max(3, plotW / (90 * dpr))) || 50 * MHZ;
    if (span) for (let f = Math.ceil((center - span / 2) / step) * step; f <= center + span / 2; f += step) {
      const x = Math.round(xc(f)) + 0.5;
      g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + plotH); g.stroke();
      const label = `${+(f / MHZ).toFixed(3)}`;
      g.fillText(label, Math.min(x, W - g.measureText(label).width / 2 - 2 * dpr), H - 5 * dpr); // whole, also at the edge
    }
    for (const b of bands.filter((x) => x.kind === 'marker')) {
      const x = Math.round(xc(b.f0)) + 0.5;
      g.save(); g.setLineDash([3 * dpr, 3 * dpr]); g.strokeStyle = col.text3; g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + plotH); g.stroke(); g.restore();
    }
    const band = (from, to, alpha) => { const a = Math.max(left, xc(from)), z = Math.min(W, xc(to)); if (z <= left || a >= W) return; g.globalAlpha = alpha; g.fillStyle = col.accent; g.fillRect(a, top, Math.max(2 * dpr, z - a), plotH); g.globalAlpha = 1; };
    const chosen = this.marks.find((m) => m.id === this.selected);
    if (chosen) band(chosen.hz - chosen.width / 2, chosen.hz + chosen.width / 2, 0.22);
    // The traces.
    const line = (arr, stroke, width, fill) => {
      const n = arr.length, trace = () => { g.beginPath(); for (let i = 0; i < n; i++) { const x = left + ((i + 0.5) / n) * plotW, y = yOf(arr[i]); if (i) g.lineTo(x, y); else g.moveTo(x, y); } };
      if (fill) { trace(); g.lineTo(W, top + plotH); g.lineTo(left, top + plotH); g.closePath(); g.globalAlpha = 0.14; g.fillStyle = stroke; g.fill(); g.globalAlpha = 1; }
      trace(); g.strokeStyle = stroke; g.lineWidth = width * dpr; g.lineJoin = 'round'; g.stroke();
    };
    if (this.peak) line(this.peak, col.text3, 1, false);
    if (this.avg) line(this.avg, col.accent, 1.5, true);
    else if (this.empty) { g.fillStyle = col.text3; g.font = `${12 * dpr}px ${col.font}`; g.fillText(this.empty, left + plotW / 2, top + plotH / 2); }
    // The channel being heard: a band with a line on its frequency.
    if (this.listen) {
      band(this.listen.from, this.listen.to, 0.2);
      const x = Math.round(xc(this.listen.hz));
      if (x >= left && x <= W) { g.fillStyle = col.text; g.fillRect(x, top, Math.max(1, Math.round(dpr)), plotH); }
    }
    // What Analyse found: its number over the signal, in rows where they'd overlap.
    g.font = `700 ${10 * dpr}px ${col.font}`;
    const rows = [];
    for (const m of this.marks) {
      const x = xc(m.hz), w = Math.max(16 * dpr, g.measureText(String(m.id)).width + 9 * dpr);
      if (x < left || x > W) continue;
      const a = Math.max(left, Math.min(W - w, x - w / 2));
      let r = 0;
      while ((rows[r] || []).some(([p, q]) => a < q + 2 * dpr && a + w > p - 2 * dpr)) r++;
      if (r > 5) continue;
      (rows[r] || (rows[r] = [])).push([a, a + w]);
      const y = top + (3 + r * 18) * dpr;
      g.globalAlpha = m.id === this.selected || !chosen ? 1 : 0.45;
      g.fillStyle = col.accent; g.beginPath(); g.roundRect(a, y, w, 16 * dpr, 8 * dpr); g.fill();
      g.fillStyle = '#fff'; g.fillText(String(m.id), a + w / 2, y + 11.8 * dpr);
      g.globalAlpha = 1;
    }
    g.textAlign = 'left';
  }
}

exports.setDeps = setDeps;
exports.Plot = Plot;
exports.freqText = freqText;
exports.rateText = rateText;
