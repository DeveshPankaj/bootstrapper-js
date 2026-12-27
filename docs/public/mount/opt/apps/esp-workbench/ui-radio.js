// ESP Workbench › Radio: a spectrum and waterfall, and decoders that feed the Packets tab.
//   - ESP-SDR (an ESP32 running the esp-sdr firmware, on the serial port): snapshots of I/Q near
//     2.4 GHz (espsdr.js), with the DC offset subtracted. Decoder: Bluetooth LE advertising on
//     channels 37/38/39 inside the span (ble.js): shifted to 0 Hz, low-passed to ±1 MHz and
//     decimated to about 8 MS/s first. The BLE presets tune 2 MHz above the channel.
//   - RTL-SDR (a dongle over WebUSB, the RTL2832U driver from webrtlsdr): a continuous stream.
//     Decoders: ADS-B / Mode S at 1090 MHz and 2 MS/s (adsb.js, with a Tracker), and on-off keyed
//     remotes elsewhere (ook.js; half-second windows that overlap, repeats merged).
// The spectrum is a Welch average (dsp.spectrum), smoothed over frames; the waterfall maps the same
// dB scale onto one blue ramp. Click the spectrum to tune there.
const React = platform.getService('React');
const { useState, useEffect, useRef } = React;

const MHZ = 1e6;
const SDR_FLASHER = 'https://espargos.net/espsdr/app/flash.html';
const ESP_PRESETS = [
  // Tuned 2 MHz above the channel, so the receiver's DC offset and its DC notch stay out of it.
  { label: 'BLE advertising 37', mhz: 2404, rate: 8e6 },
  { label: 'BLE advertising 38', mhz: 2428, rate: 8e6 },
  { label: 'BLE advertising 39', mhz: 2482, rate: 8e6 },
  { label: 'Wi-Fi channel 1', mhz: 2412, rate: 20e6 },
  { label: 'Wi-Fi channel 6', mhz: 2437, rate: 20e6 },
  { label: 'Wi-Fi channel 11', mhz: 2462, rate: 20e6 },
  { label: 'The whole 2.4 GHz band', mhz: 2441, rate: 80e6 },
];
// Version 1.0 tuned straight onto the advertising channels, where the DC spike sits on the packets.
// A saved frequency from then moves to its preset.
const OLD_BLE_CENTERS = { 2402: 2404, 2426: 2428, 2480: 2482 };
const espStartMhz = (st) => OLD_BLE_CENTERS[st.espMhz] || st.espMhz || 2428;
const RTL_PRESETS = [
  { label: 'ADS-B aircraft, 1090 MHz', mhz: 1090, rate: 2e6, gain: 49.6 },
  { label: 'Remotes, 433.92 MHz', mhz: 433.92, rate: 2.048e6 },
  { label: 'Remotes, 868.3 MHz', mhz: 868.3, rate: 2.048e6 },
  { label: 'Remotes, 315 MHz', mhz: 315, rate: 2.048e6 },
  { label: 'FM broadcast', mhz: 98, rate: 2.4e6 },
  { label: 'Airband', mhz: 125, rate: 2.4e6 },
  { label: 'Marine AIS', mhz: 162, rate: 2.048e6 },
];
const RTL_RATES = [1.024e6, 2e6, 2.048e6, 2.4e6, 2.56e6, 3.2e6];
const RTL_GAINS = [0, 9, 14.4, 20.7, 29.7, 37.2, 42.1, 44.5, 49.6];
const FFT_SIZES = [256, 512, 1024, 2048, 4096];
const AVERAGING = [[0, 'Off'], [0.5, 'Light'], [0.8, 'Medium'], [0.93, 'Heavy']];
const RTL_BLOCK = 1 << 16;
const rateText = (r) => (r >= MHZ ? `${+(r / MHZ).toFixed(3)} MS/s` : `${r / 1e3} kS/s`);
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

function RadioTab({ ctx, active }) {
  const device = ctx.device, D = ctx.load('dsp');
  const saved = ctx.readState().radio || {};
  const [source, setSource] = useState(saved.source === 'rtl' ? 'rtl' : 'espsdr');
  const [mhz, setMhz] = useState(() => (source === 'rtl' ? saved.rtlMhz || 1090 : espStartMhz(saved)));
  const [mhzText, setMhzText] = useState(String(mhz));
  const [noSdr, setNoSdr] = useState(false); // Start found no esp-sdr firmware on the board
  const [rate, setRate] = useState(() => (source === 'rtl' ? saved.rtlRate || 2e6 : saved.espRate || 8e6));
  const [gain, setGain] = useState(null); // null: automatic
  const [fft, setFft] = useState(FFT_SIZES.includes(saved.fft) ? saved.fft : 1024);
  const [avg, setAvg] = useState(AVERAGING.some((a) => a[0] === saved.avg) ? saved.avg : 0.8);
  const [peakHold, setPeakHold] = useState(false);
  const [decode, setDecode] = useState(saved.decode !== false);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [radioInfo, setRadioInfo] = useState(null);
  const [stats, setStats] = useState({ fps: 0, errors: 0, retries: 0, packets: 0 });
  const [heard, setHeard] = useState([]);
  const [hover, setHover] = useState(null);
  const [log, setLog] = useState([]);
  const [, bump] = useState(0);
  useEffect(() => device.subscribe(() => bump((v) => v + 1)), []);

  const specRef = useRef(null), fallRef = useRef(null), wrapRef = useRef(null);
  const stopRef = useRef(false);
  const want = useRef({});
  want.current = { mhz, rate, gain, fft, avg, peakHold, decode, source };
  const view = useRef({ avg: null, peak: null, center: mhz * MHZ, span: rate, lo: -100, hi: -20, frames: [], pending: false, colors: null, lut: null });
  const heardMap = useRef(new Map());
  const tracker = useRef(null);
  const ookState = useRef({ chunks: [], len: 0, seen: new Map() });

  useEffect(() => { ctx.saveState({ radio: { ...ctx.readState().radio, source, fft, avg, decode, [source === 'rtl' ? 'rtlMhz' : 'espMhz']: mhz, [source === 'rtl' ? 'rtlRate' : 'espRate']: rate } }); }, [source, mhz, rate, fft, avg, decode]);
  useEffect(() => { setMhzText(String(mhz)); }, [mhz]);
  useEffect(() => { view.current.avg = null; view.current.peak = null; }, [fft]);
  useEffect(() => { if (!peakHold) view.current.peak = null; }, [peakHold]);
  const say = (t) => setLog((l) => l.concat(String(t).slice(0, 200)).slice(-60));

  // ── Colors and sizes ────────────────────────────────────────────────────────────────────
  const readColors = () => {
    const el = wrapRef.current;
    if (!el) return;
    const doc = el.ownerDocument, cs = doc.defaultView.getComputedStyle(doc.documentElement);
    const v = (n, d) => (cs.getPropertyValue(n) || d).trim();
    const mode = doc.documentElement.getAttribute('data-appearance') === 'light' ? 'light' : 'dark';
    view.current.colors = { accent: v('--accent', '#0a84ff'), text2: v('--vs-text-2', '#aaa'), text3: v('--vs-text-3', '#888'), grid: v('--vs-separator', 'rgba(255,255,255,0.1)'), font: v('--vs-font', 'sans-serif'), mode };
    view.current.lut = lutOf(RAMPS[mode]);
  };
  useEffect(() => {
    readColors();
    const sub = ctx.platform.host.appearance$ && ctx.platform.host.appearance$.subscribe(() => setTimeout(() => { readColors(); requestDraw(); }, 0));
    const el = wrapRef.current, win = el.ownerDocument.defaultView;
    const fitCanvas = () => {
      const dpr = win.devicePixelRatio || 1;
      for (const c of [specRef.current, fallRef.current]) {
        if (!c || !c.clientWidth) continue;
        const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      }
      requestDraw();
    };
    const ro = new win.ResizeObserver(fitCanvas);
    ro.observe(specRef.current); ro.observe(fallRef.current);
    fitCanvas();
    return () => { ro.disconnect(); if (sub) sub.unsubscribe(); stopRef.current = true; };
  }, []);

  // ── Drawing ─────────────────────────────────────────────────────────────────────────────
  const requestDraw = () => {
    const v = view.current, el = wrapRef.current;
    if (v.pending || !el) return;
    v.pending = true;
    el.ownerDocument.defaultView.requestAnimationFrame(() => { v.pending = false; drawSpectrum(); });
  };
  const xOf = (hz, W) => ((hz - (view.current.center - view.current.span / 2)) / view.current.span) * W;
  const drawSpectrum = () => {
    const c = specRef.current, v = view.current, col = v.colors;
    if (!c || !c.width || !col) return;
    const g = c.getContext('2d'), W = c.width, H = c.height, dpr = W / Math.max(1, c.clientWidth);
    g.clearRect(0, 0, W, H);
    // Bands along the top in rows (BLE advertising and allocations, Wi-Fi, 802.15.4), markers as
    // thin lines. Each label sits on its channel's centre, and only where it doesn't run into another.
    const bands = D.bands(v.center, v.span);
    const rowOf = { band: 0, 'ble-adv': 0, wifi: 1, zigbee: 2 };
    const strip = bands.filter((b) => rowOf[b.kind] != null);
    const rowCount = strip.reduce((n, b) => Math.max(n, rowOf[b.kind] + 1), 1);
    const left = 38 * dpr, bottom = 18 * dpr, top = Math.max(22, 6 + rowCount * 12) * dpr, plotW = W - left, plotH = H - bottom - top;
    g.font = `${10 * dpr}px ${col.font}`;
    const rowY = (r) => 2 * dpr + r * 12 * dpr;
    const xc = (hz) => left + xOf(hz, plotW);
    for (const b of strip) {
      const y = rowY(rowOf[b.kind]);
      if (b.kind === 'wifi' && !b.main) continue;
      const x0 = Math.max(left, xc(b.f0)), x1 = Math.min(W, xc(b.f1));
      if (x1 - x0 < 2) continue;
      g.fillStyle = b.kind === 'ble-adv' ? col.accent : col.grid;
      g.globalAlpha = b.kind === 'ble-adv' ? 0.35 : 1;
      g.fillRect(x0 + dpr, y, x1 - x0 - 2 * dpr, 10 * dpr);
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
    if (strip.some((b) => b.kind === 'ble-adv')) g.fillText('BLE', left - 5 * dpr, rowY(0) + 8.5 * dpr);
    if (strip.some((b) => b.kind === 'wifi')) g.fillText('Wi-Fi', left - 5 * dpr, rowY(1) + 8.5 * dpr);
    if (strip.some((b) => b.kind === 'zigbee')) g.fillText('15.4', left - 5 * dpr, rowY(2) + 8.5 * dpr);
    g.font = `${10.5 * dpr}px ${col.font}`;
    g.textAlign = 'left';
    // Grid and the dB axis.
    const lo = v.lo, hi = v.hi, yOf = (db) => top + plotH * (1 - (db - lo) / (hi - lo));
    g.strokeStyle = col.grid; g.lineWidth = dpr; g.fillStyle = col.text3; g.textAlign = 'right';
    for (let db = Math.ceil(lo / 10) * 10; db <= hi; db += 10) {
      const y = Math.round(yOf(db)) + 0.5;
      g.beginPath(); g.moveTo(left, y); g.lineTo(W, y); g.stroke();
      g.fillText(`${db}`, left - 5 * dpr, y + 3.5 * dpr);
    }
    // Frequency ticks.
    const stepChoices = [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 25, 50].map((s) => s * MHZ);
    const step = stepChoices.find((s) => v.span / s <= Math.max(3, plotW / (90 * dpr))) || 50 * MHZ;
    g.textAlign = 'center';
    for (let f = Math.ceil((v.center - v.span / 2) / step) * step; f <= v.center + v.span / 2; f += step) {
      const x = Math.round(left + xOf(f, plotW)) + 0.5;
      g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + plotH); g.stroke();
      g.fillText(`${+(f / MHZ).toFixed(3)}`, x, H - 5 * dpr);
    }
    for (const b of bands.filter((x) => x.kind === 'marker')) {
      const x = Math.round(left + xOf(b.f0, plotW)) + 0.5;
      g.save(); g.setLineDash([3 * dpr, 3 * dpr]); g.strokeStyle = col.text3; g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + plotH); g.stroke(); g.restore();
    }
    g.textAlign = 'left';
    const line = (arr, stroke, width, fill) => {
      if (!arr) return;
      const n = arr.length;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const x = left + ((i + 0.5) / n) * plotW, y = Math.max(top, Math.min(top + plotH, yOf(arr[i])));
        if (i) g.lineTo(x, y); else g.moveTo(x, y);
      }
      if (fill) {
        g.save(); g.lineTo(W, top + plotH); g.lineTo(left, top + plotH); g.closePath();
        g.globalAlpha = 0.14; g.fillStyle = stroke; g.fill(); g.restore();
        g.beginPath();
        for (let i = 0; i < n; i++) { const x = left + ((i + 0.5) / n) * plotW, y = Math.max(top, Math.min(top + plotH, yOf(arr[i]))); if (i) g.lineTo(x, y); else g.moveTo(x, y); }
      }
      g.strokeStyle = stroke; g.lineWidth = width * dpr; g.lineJoin = 'round'; g.stroke();
    };
    if (v.peak) line(v.peak, col.text3, 1, false);
    line(v.avg, col.accent, 1.5, true);
    if (!v.avg) { g.fillStyle = col.text3; g.textAlign = 'center'; g.font = `${12 * dpr}px ${col.font}`; g.fillText('Start a radio to see its spectrum.', left + plotW / 2, top + plotH / 2); }
  };
  const pushWaterfall = (db) => {
    const c = fallRef.current, v = view.current;
    if (!c || !c.width || !v.lut) return;
    const g = c.getContext('2d'), W = c.width, H = c.height, dpr = W / Math.max(1, c.clientWidth), left = Math.round(38 * dpr), plotW = W - left;
    if (H > 1) g.drawImage(c, 0, 0, W, H - 1, 0, 1, W, H - 1);
    const row = g.createImageData(plotW, 1), lut = v.lut, n = db.length, range = v.hi - v.lo;
    for (let x = 0; x < plotW; x++) {
      const a = Math.floor((x / plotW) * n), b = Math.max(a + 1, Math.floor(((x + 1) / plotW) * n));
      let m = -Infinity;
      for (let i = a; i < b && i < n; i++) if (db[i] > m) m = db[i];
      const t = Math.max(0, Math.min(255, Math.round(((m - v.lo) / range) * 255)));
      row.data[x * 4] = lut[t * 3]; row.data[x * 4 + 1] = lut[t * 3 + 1]; row.data[x * 4 + 2] = lut[t * 3 + 2]; row.data[x * 4 + 3] = 255;
    }
    g.putImageData(row, left, 0);
  };

  // One block of samples: the spectrum, the waterfall, the decoders.
  const process = (iq, fs, centerHz, time) => {
    const v = view.current, w = want.current;
    if (v.center !== centerHz || v.span !== fs) { v.center = centerHz; v.span = fs; v.avg = null; v.peak = null; }
    const size = w.fft, segs = Math.min(iq.length >> 1, size * 16);
    const db = D.spectrum(segs === iq.length >> 1 ? iq : iq.subarray(0, segs * 2), size);
    if (!v.avg || v.avg.length !== size) v.avg = Float32Array.from(db);
    else for (let i = 0; i < size; i++) v.avg[i] = w.avg * v.avg[i] + (1 - w.avg) * db[i];
    if (w.peakHold) { if (!v.peak || v.peak.length !== size) v.peak = Float32Array.from(v.avg); else for (let i = 0; i < size; i++) if (v.avg[i] > v.peak[i]) v.peak[i] = v.avg[i]; }
    // The scale follows the noise floor and the strongest signal, slowly.
    const floor = D.median(v.avg);
    let top = -Infinity;
    for (let i = 0; i < size; i++) if (v.avg[i] > top) top = v.avg[i];
    const lo = Math.floor(floor - 12), hi = Math.max(lo + 30, Math.ceil(top + 8));
    v.lo = v.lo === -100 && v.hi === -20 ? lo : v.lo + (lo - v.lo) * 0.08;
    v.hi = v.hi === -20 ? hi : v.hi + (hi - v.hi) * 0.08;
    pushWaterfall(v.avg);
    v.frames.push(performance.now());
    requestDraw();
    if (w.decode) runDecoders(iq, fs, centerHz, time);
  };

  // ── Decoders ────────────────────────────────────────────────────────────────────────────
  const R = () => ctx.load('records');
  const remember = (key, item) => {
    const m = heardMap.current, prev = m.get(key);
    m.set(key, { ...(prev || { count: 0 }), ...item, count: (prev ? prev.count : 0) + 1, last: Date.now() });
    if (m.size > 400) { const oldest = [...m.entries()].sort((a, b) => a[1].last - b[1].last)[0]; m.delete(oldest[0]); }
  };
  // The source names the radio in Devices: "ESP-SDR · ESP32-C3", "RTL-SDR".
  const addRecord = (rec) => { rec.source = want.current.source === 'rtl' ? 'RTL-SDR' : `ESP-SDR${ctx.liveName ? ` · ${ctx.liveName.replace(/^Radio · /, '')}` : ''}`; ctx.capture.add(rec); setStats((s) => ({ ...s, packets: s.packets + 1 })); };
  const runDecoders = (iq, fs, centerHz, time) => {
    if (want.current.source === 'espsdr') {
      const B = ctx.load('ble');
      for (const p of B.demodulateSpan(iq, fs, centerHz)) {
        const rec = R().fromBle(p, time + p.time * 1000); // p.time: seconds into the snapshot
        addRecord(rec);
        if (p.crcOk && rec.src) remember(`ble:${rec.src}`, { kind: 'ble', id: rec.src, name: rec.fields['ble.name'] || rec.fields['ble.company'] || '', rssi: Math.round(p.rssi), detail: rec.fields['ble.pdu_type'] || '' });
      }
      return;
    }
    const centerMhz = centerHz / MHZ;
    if (Math.abs(centerMhz - 1090) < 1 && Math.abs(fs - 2e6) < 2e3) {
      const A = ctx.load('adsb');
      if (!tracker.current) tracker.current = new A.Tracker();
      const t = tracker.current;
      for (const f of A.demodulate(D.magnitude(iq), { known: (icao) => t.aircraft.has(icao) })) {
        const msg = A.decode(f.bytes);
        const a = t.update(msg, time / 1000);
        addRecord(R().fromAdsb(f.bytes, msg, time + f.sample / 2000));
        if (a) remember(`adsb:${a.icao}`, { kind: 'adsb', id: a.icao, name: a.callsign || '', detail: [a.alt != null ? `${a.alt} ft` : '', a.speed != null ? `${Math.round(a.speed)} kt` : '', a.lat != null ? `${a.lat.toFixed(3)}, ${a.lon.toFixed(3)}` : ''].filter(Boolean).join(' · ') });
      }
      return;
    }
    if (centerMhz < 1000) {
      // On-off keying: half a second at a time, the last 0.2 s carried into the next window.
      const O = ctx.load('ook'), st = ookState.current;
      st.chunks.push(D.magnitude(iq)); st.len += iq.length >> 1;
      if (st.len < fs * 0.5) return;
      const all = new Float32Array(st.len);
      let k = 0;
      for (const c of st.chunks) { all.set(c, k); k += c.length; }
      const keep = Math.round(fs * 0.2);
      st.chunks = [all.slice(all.length - keep)]; st.len = keep;
      const { pulses } = O.pulses(all, fs);
      const now = Date.now();
      for (const [key, t] of st.seen) if (now - t > 1500) st.seen.delete(key);
      for (const b of O.bursts(pulses)) {
        const d = O.decodeBurst(b);
        if (!d.bits || d.bits.length < 8) continue;
        if (st.seen.has(d.bits)) continue;
        st.seen.set(d.bits, now);
        const rec = R().fromOok(d, centerHz, time);
        addRecord(rec);
        remember(`ook:${d.bits}`, { kind: 'ook', id: O.bitsToHex(d.bits), name: d.ev1527 ? `EV1527 key ${d.ev1527.key}` : `${d.scheme}, ${d.bits.length} bits`, detail: `${freqText(centerHz)}` });
      }
    }
  };
  // The "Heard" list, a few times a second.
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(() => {
      setHeard([...heardMap.current.values()].sort((a, b) => b.last - a.last).slice(0, 40));
      const v = view.current, now = performance.now();
      v.frames = v.frames.filter((x) => now - x < 2000);
      setStats((s) => ({ ...s, fps: v.frames.length / 2 }));
    }, 500);
    return () => clearInterval(t);
  }, [running]);

  // ── Sources ─────────────────────────────────────────────────────────────────────────────
  const runEspSdr = () => (device.wifi ? Promise.reject(new Error('ESP-SDR needs the board on USB.')) : device.exclusive('ESP-SDR', 2000000, async (link) => {
    const { EspSdr } = ctx.load('espsdr');
    const sdr = new EspSdr(link, { log: say });
    const info = await sdr.open();
    setNoSdr(false);
    setRadioInfo({ kind: 'ESP-SDR', chip: info.chip, version: info.version, range: info.range, rates: info.limits.rates, gain: info.limits.gain, transport: info.transport, burst: info.burst });
    say(`ESP-SDR on an ${info.chip}${info.version ? ` (${info.version})` : ''}, ${info.range.min}–${info.range.max} MHz`);
    setStarting(false); setRunning(true);
    const applied = {};
    try {
      while (!stopRef.current) {
        const w = want.current;
        const mhzWanted = Math.max(info.range.min, Math.min(info.range.max, w.mhz));
        if (mhzWanted !== applied.mhz) applied.mhz = await sdr.tune(mhzWanted);
        if (w.gain !== applied.gain) { await sdr.gain(w.gain); applied.gain = w.gain; }
        const r = ctx.load('espsdr').pickRate(info.limits.rates, w.rate);
        const cap = await sdr.capture({ rate: r, bits: 8, fft: w.fft });
        process(D.removeDc(cap.iq), r, applied.mhz * MHZ, Date.now());
        setStats((s) => (s.errors !== sdr.stats.errors || s.retries !== sdr.stats.retries ? { ...s, errors: sdr.stats.errors, retries: sdr.stats.retries } : s));
        await ctx.sleep(0);
      }
    } finally { await sdr.close(); }
  }));
  const runRtl = async () => {
    if (!navigator.usb) throw new Error('This browser has no WebUSB, so an RTL-SDR can’t be reached. Use Chrome or Edge on a computer.');
    const lib = await ctx.loadRtl();
    let radio;
    try { radio = await new lib.RTL2832U_Provider().get(); } catch (e) { if (e && /NoDeviceSelected|No device selected/i.test(`${e.name} ${e.message}`)) return; throw e; }
    setRadioInfo({ kind: 'RTL-SDR', rates: RTL_RATES });
    say('RTL-SDR opened');
    setStarting(false); setRunning(true);
    const applied = {};
    try {
      while (!stopRef.current) {
        const w = want.current;
        if (w.rate !== applied.rate) { applied.actualRate = await radio.setSampleRate(w.rate); applied.rate = w.rate; await radio.resetBuffer(); }
        if (w.mhz !== applied.mhz) { await radio.setCenterFrequency(w.mhz * MHZ); applied.mhz = w.mhz; }
        if (w.gain !== applied.gain) { await radio.setGain(w.gain); applied.gain = w.gain; }
        const block = await radio.readSamples(RTL_BLOCK);
        process(D.u8ToIQ(block.data), applied.actualRate || applied.rate, block.frequency || applied.mhz * MHZ, Date.now());
      }
    } finally { try { await radio.close(); } catch (_) { /* unplugged */ } }
  };
  const start = async () => {
    if (running || starting) return;
    stopRef.current = false;
    setStarting(true);
    heardMap.current = new Map(); setHeard([]); tracker.current = null; ookState.current = { chunks: [], len: 0, seen: new Map() };
    setStats({ fps: 0, errors: 0, retries: 0, packets: 0 });
    const liveName = ctx.liveName || 'Radio'; // one per device's Radio tab
    ctx.capture.setLive(liveName, true);
    try {
      await (source === 'rtl' ? runRtl() : runEspSdr());
    } catch (e) {
      const m = ctx.errMsg(e);
      say(m);
      if (source === 'espsdr' && /did not answer SYNC/.test(m)) setNoSdr(true);
      else ctx.toast(m, 'error');
    } finally {
      setStarting(false);
      setRunning(false);
      ctx.capture.setLive(liveName, false);
    }
  };
  const stop = () => { stopRef.current = true; };
  // ESPARGOS' flasher (Web Serial, USB-Serial/JTAG or a 2 MBaud UART) in a new tab, with the port free for it.
  const openFlasher = async () => {
    try { await device.closeLink(); } catch (_) { /* already closed */ }
    window.top.open(SDR_FLASHER, '_blank', 'noopener,noreferrer');
  };
  useEffect(() => () => { stopRef.current = true; }, []);

  const presets = source === 'rtl' ? RTL_PRESETS : ESP_PRESETS;
  const rates = source === 'rtl' ? RTL_RATES : (radioInfo && radioInfo.kind === 'ESP-SDR' ? radioInfo.rates : [4e6, 8e6, 10666667, 20e6, 40e6, 80e6]);
  const switchSource = (s) => {
    if (running) return;
    setSource(s); setRadioInfo(null); setGain(null);
    const st = ctx.readState().radio || {};
    const m = s === 'rtl' ? st.rtlMhz || 1090 : espStartMhz(st), r = s === 'rtl' ? st.rtlRate || 2e6 : st.espRate || 8e6;
    setMhz(m); setRate(r);
    // The axes follow at once (the first frame would set them anyway).
    Object.assign(view.current, { center: m * MHZ, span: r, avg: null, peak: null });
    requestDraw();
  };
  const applyPreset = (i) => {
    const p = presets[i];
    if (!p) return;
    setMhz(p.mhz); setRate(p.rate);
    if (p.gain !== undefined) setGain(p.gain);
  };
  const commitMhz = () => {
    const f = Number(String(mhzText).replace(',', '.'));
    const range = source === 'rtl' ? { min: 24, max: 1766 } : radioInfo && radioInfo.range ? radioInfo.range : { min: 2300, max: 2600 };
    if (!Number.isFinite(f) || f < range.min || f > range.max) { ctx.toast(`Give a frequency from ${range.min} to ${range.max} MHz.`, 'error'); setMhzText(String(mhz)); return; }
    setMhz(Math.round(f * 1000) / 1000);
  };
  // Hover and click-to-tune on the canvases.
  const pointer = (e) => {
    const c = specRef.current, r = c.getBoundingClientRect(), left = 38, plotW = r.width - left;
    const x = e.clientX - r.left - left;
    if (x < 0 || x > plotW) { setHover(null); return null; }
    const v = view.current, hz = v.center - v.span / 2 + (x / plotW) * v.span;
    const bin = v.avg ? Math.min(v.avg.length - 1, Math.floor((x / plotW) * v.avg.length)) : -1;
    const h = { x: x + left, hz, db: bin >= 0 ? v.avg[bin] : null, band: D.describe(hz) };
    setHover(h);
    return h;
  };
  const click = (e) => {
    const h = pointer(e);
    if (!h) return;
    const stepMhz = source === 'rtl' ? 0.01 : (radioInfo && radioInfo.range && radioInfo.range.step) || 1;
    setMhz(Math.round(h.hz / MHZ / stepMhz) * stepMhz);
  };

  const presetIndex = presets.findIndex((p) => p.mhz === mhz && p.rate === rate);
  const decoderName = source === 'espsdr' ? 'Bluetooth LE advertising' : Math.abs(mhz - 1090) < 1 ? (Math.abs(rate - 2e6) < 2e3 ? 'ADS-B (Mode S)' : 'ADS-B needs 2 MS/s') : mhz < 1000 ? 'On-off keyed remotes' : 'None at this frequency';
  const espGain = radioInfo && radioInfo.kind === 'ESP-SDR' ? radioInfo.gain : null;
  return (
    <div className="ew-split">
      <div className="ew-side">
        <div className="ew-section">
          <header>Radio</header>
          <div className="ew-seg small">
            <button className={source === 'espsdr' ? 'on' : ''} data-source="espsdr" onClick={() => switchSource('espsdr')} disabled={running}>ESP-SDR</button>
            <button className={source === 'rtl' ? 'on' : ''} data-source="rtl" onClick={() => switchSource('rtl')} disabled={running}>RTL-SDR</button>
          </div>
          <p className="ew-muted">{source === 'espsdr'
            ? 'An ESP32 running the esp-sdr firmware, on the serial port chosen above: its Wi-Fi radio captures I/Q snapshots near 2.4 GHz (5 GHz on a C5).'
            : 'An RTL2832U dongle over WebUSB, 24 to 1766 MHz. Start asks the browser for it.'}</p>
          {source === 'espsdr' ? (
            <p className="ew-muted ew-flasher-link">Firmware: <a href={SDR_FLASHER} data-action="sdr-flasher-link" title={SDR_FLASHER}
              onClick={(e) => { e.preventDefault(); if (running) window.top.open(SDR_FLASHER, '_blank', 'noopener,noreferrer'); else openFlasher(); }}>
              ESPARGOS’ official ESP-SDR flasher<span className="ms">open_in_new</span></a></p>
          ) : null}
          {source === 'espsdr' && noSdr && !running ? (
            <div className="ew-hint" data-role="no-sdr">
              <span className="ms">info</span>
              <div>The board didn’t answer as ESP-SDR. The radio needs ESPARGOS’ esp-sdr firmware on it (not MicroPython): install it with their web flasher, which replaces the board’s firmware and its files. This app lets go of the port first, since only one page can have it open.
                <div className="ew-row">
                  <button className="ew-btn small primary" data-action="open-sdr-flasher" onClick={openFlasher}><span className="ms">open_in_new</span>Open the ESP-SDR flasher</button>
                  <button className="ew-btn small" onClick={() => setNoSdr(false)}>Dismiss</button>
                </div>
                <p className="ew-muted">When it’s done, come back and press Start. A merged ESP-SDR .bin can also be written in the Flash tab, at 0x0.</p>
              </div>
            </div>
          ) : null}
          {radioInfo ? (
            <div className="ew-grid ew-radio-info" data-role="radio-info">
              <span>Device</span><b>{radioInfo.kind === 'ESP-SDR' ? `ESP-SDR on an ${radioInfo.chip}` : 'RTL-SDR'}</b>
              {radioInfo.version ? <><span>Firmware</span><b>{radioInfo.version}</b></> : null}
              {radioInfo.transport ? <><span>Link</span><b>{radioInfo.transport.kind === 'USB' ? 'USB' : `UART ${radioInfo.transport.baud.toLocaleString()} baud`}</b></> : null}
              {radioInfo.burst ? <><span>Snapshot</span><b>{`${radioInfo.burst.toLocaleString()} samples`}</b></> : null}
            </div>
          ) : null}
          <div className="ew-row">
            {running ? <button className="ew-btn live" data-action="stop-radio" onClick={stop}><span className="ms">stop</span>Stop</button>
              : <button className="ew-btn primary" data-action="start-radio" onClick={start} disabled={starting || (source === 'espsdr' && !device.port)}><span className="ms">play_arrow</span>{starting ? 'Starting…' : 'Start'}</button>}
            {source === 'espsdr' && !device.port ? <span className="ew-muted">Choose the ESP32’s port first.</span> : null}
          </div>
        </div>
        <div className="ew-section">
          <header>Tuning</header>
          <label className="ew-field">Preset
            <select className="ew-select" value={presetIndex} onChange={(e) => applyPreset(Number(e.target.value))} data-role="preset">
              <option value={-1}>Custom</option>
              {presets.map((p, i) => <option key={p.label} value={i}>{p.label}</option>)}
            </select>
          </label>
          <div className="ew-two">
            <label className="ew-field">Center (MHz)
              <input className="ew-input mono" value={mhzText} onChange={(e) => setMhzText(e.target.value)} onBlur={commitMhz} onKeyDown={(e) => { if (e.key === 'Enter') commitMhz(); }} data-role="center" />
            </label>
            <label className="ew-field">Sample rate
              <select className="ew-select" value={rate} onChange={(e) => setRate(Number(e.target.value))} data-role="rate">
                {(rates.includes(rate) ? rates : rates.concat(rate)).map((r) => <option key={r} value={r}>{rateText(r)}</option>)}
              </select>
            </label>
          </div>
          {source === 'espsdr' && radioInfo && radioInfo.kind === 'ESP-SDR' && ctx.load('espsdr').pickRate(radioInfo.rates, rate) !== rate
            ? <p className="ew-muted" data-role="rate-note">{`This firmware doesn’t offer ${rateText(rate)}, so it captures at ${rateText(ctx.load('espsdr').pickRate(radioInfo.rates, rate))}.`}</p>
            : null}
          <label className="ew-field">Gain
            {source === 'rtl' ? (
              <select className="ew-select" value={gain == null ? 'auto' : gain} onChange={(e) => setGain(e.target.value === 'auto' ? null : Number(e.target.value))} data-role="gain">
                <option value="auto">Automatic</option>
                {RTL_GAINS.map((g) => <option key={g} value={g}>{`${g} dB`}</option>)}
              </select>
            ) : (
              <div className="ew-gain">
                <label className="ew-check"><input type="checkbox" checked={gain == null} onChange={(e) => setGain(e.target.checked ? null : espGain ? espGain[0] + Math.round((espGain[1] - espGain[0]) / 2) : 40)} />Automatic</label>
                {gain != null ? <input type="range" min={espGain ? espGain[0] : 0} max={espGain ? espGain[1] : 127} step={espGain ? espGain[2] : 1} value={gain} onChange={(e) => setGain(Number(e.target.value))} /> : null}
                {gain != null ? <span className="mono">{gain}</span> : null}
              </div>
            )}
          </label>
        </div>
        <div className="ew-section">
          <header>Display</header>
          <div className="ew-two">
            <label className="ew-field">FFT size
              <select className="ew-select" value={fft} onChange={(e) => setFft(Number(e.target.value))}>{FFT_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}</select>
            </label>
            <label className="ew-field">Averaging
              <select className="ew-select" value={avg} onChange={(e) => setAvg(Number(e.target.value))}>{AVERAGING.map(([a, l]) => <option key={a} value={a}>{l}</option>)}</select>
            </label>
          </div>
          <label className="ew-check"><input type="checkbox" checked={peakHold} onChange={(e) => setPeakHold(e.target.checked)} />Peak hold (the thin line)</label>
        </div>
        <div className="ew-section">
          <header>Decoder</header>
          <label className="ew-check"><input type="checkbox" checked={decode} onChange={(e) => setDecode(e.target.checked)} data-role="decode" />{decoderName}</label>
          <div className="ew-row">
            <span className="ew-muted" data-status="radio-packets">{`${stats.packets.toLocaleString()} packet${stats.packets === 1 ? '' : 's'} this run`}</span>
            <span className="ew-spacer" />
            <button className="ew-btn small" onClick={() => ctx.setTab('packets')}><span className="ms">table_rows</span>Packets</button>
          </div>
        </div>
        <div className="ew-section ew-heard-section">
          <header>Heard{heard.length ? <span className="ew-count">{heard.length}</span> : null}</header>
          <div className="ew-heard" data-role="heard">
            {heard.map((h) => (
              <div key={`${h.kind}:${h.id}`} className="ew-heard-row">
                <span className={`ew-badge ${h.kind}`}>{h.kind === 'ble' ? 'BLE' : h.kind === 'adsb' ? 'ADS-B' : 'OOK'}</span>
                <div className="ew-heard-text">
                  <b className="mono">{h.name || h.id}</b>
                  <i>{[h.name ? h.id : '', h.detail, h.rssi != null ? `${h.rssi} dBFS` : ''].filter(Boolean).join(' · ')}</i>
                </div>
                <span className="ew-heard-count">{h.count}</span>
              </div>
            ))}
            {!heard.length ? <p className="ew-muted">{running ? 'Nothing decoded yet.' : 'Devices, aircraft and remotes the decoder hears show here.'}</p> : null}
          </div>
        </div>
      </div>
      <div className="ew-main ew-radio-main" ref={wrapRef}>
        <div className="ew-status-bar">
          <span className="ew-status-text" data-status="radio">{running ? `${freqText(view.current.center)} · ${rateText(view.current.span)} wide · ${stats.fps.toFixed(1)} frames/s${stats.errors ? ` · ${stats.errors} capture error${stats.errors === 1 ? '' : 's'}` : ''}` : 'Stopped'}</span>
          {hover ? <span className="mono ew-readout" data-role="readout">{`${freqText(hover.hz)}${hover.db != null ? ` · ${hover.db.toFixed(1)} dBFS` : ''}${hover.band ? ` · ${hover.band}` : ''}`}</span> : <span className="ew-muted ew-tip">Click the spectrum to tune there.</span>}
          {peakHold ? <button className="ew-btn small" onClick={() => { view.current.peak = null; requestDraw(); }}>Reset peak</button> : null}
        </div>
        <div className="ew-plot" onMouseMove={pointer} onMouseLeave={() => setHover(null)} onClick={click}>
          <canvas ref={specRef} className="ew-spectrum" data-role="spectrum" />
          <canvas ref={fallRef} className="ew-waterfall" data-role="waterfall" />
          {hover ? <div className="ew-crosshair" style={{ left: hover.x }} /> : null}
        </div>
        {log.length ? <div className="ew-radio-log" data-role="radio-log">{log.slice(-3).map((l, i) => <div key={i}>{l}</div>)}</div> : null}
      </div>
    </div>
  );
}

exports.default = RadioTab;
exports.css = `
.ew-two { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.ew-gain { display: flex; align-items: center; gap: 8px; height: 28px; }
.ew-gain .ew-check { margin-top: 0; }
.ew-gain input[type=range] { flex: 1; min-width: 0; accent-color: var(--accent); }
.ew-radio-info { margin-top: 10px; }
.ew-heard-section { border-bottom: 0; }
.ew-heard { display: flex; flex-direction: column; gap: 4px; }
.ew-heard-row { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 9px; background: var(--vs-fill); }
.ew-heard-text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; }
.ew-heard-text b { font-weight: 600; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-heard-text i { font-style: normal; font-size: 10.5px; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-heard-count { font-size: 10.5px; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.ew-badge.ble { background: var(--row-ble); color: var(--vs-text); }
.ew-badge.adsb { background: var(--row-adsb); color: var(--vs-text); }
.ew-badge.ook { background: var(--row-ook); color: var(--vs-text); }
.ew-radio-main { position: relative; }
.ew-flasher-link a { color: var(--accent); text-decoration: none; cursor: pointer; }
.ew-flasher-link a:hover { text-decoration: underline; }
.ew-flasher-link .ms { font-size: 13px; vertical-align: -2px; margin-left: 2px; }
.ew-readout { font-size: 11.5px; color: var(--vs-text); white-space: nowrap; }
.ew-tip { margin: 0; }
.ew-plot { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; cursor: crosshair; }
.ew-spectrum { flex: 0 0 42%; width: 100%; min-height: 0; display: block; }
.ew-waterfall { flex: 1; width: 100%; min-height: 0; display: block; border-top: 1px solid var(--vs-separator); }
.ew-crosshair { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--vs-text-3); pointer-events: none; }
.ew-radio-log { padding: 6px 14px; border-top: 1px solid var(--vs-separator); font-family: var(--mono); font-size: 10.5px; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;
