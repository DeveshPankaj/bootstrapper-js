// ESP Workbench's radio modules on an I/Q file, in Node (no browser, no radio).
//   node testing/scripts/debug-radio-file.mjs listen <file> --fs 250e3 --format cf32_le [--mode wfm] [--offset 0] [--wav out.wav]
//   node testing/scripts/debug-radio-file.mjs analyse <file> [--fs …] [--hz …] [--format …]
//   node testing/scripts/debug-radio-file.mjs tv <file> --fs 2.4e6 [--png out.png]
//   node testing/scripts/debug-radio-file.mjs waterfall <file> --png out.png   (time goes down)
//   node testing/scripts/debug-radio-file.mjs snapshots <file> --png out.png [--most small|wide|any] [--from K]
//     what Analyse finds in each snapshot (counts only), and a picture of the 12 with the most unknown
//     bursts, or 12 from the K-th on: time goes down, each burst is framed (black: known, white: not)
// The rate, frequency and format come from a .sigmf-meta beside the file or from its name when they
// can (rtl_433's "g001_433.92M_250k.cu8", SDR#'s and gqrx's names).
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '../../docs/public/mount/opt/apps/esp-workbench');
const mods = {};
export const load = (name) => {
  if (!mods[name]) {
    const mod = { exports: {} };
    new Function('module', 'exports', readFileSync(join(APP, `${name}.js`), 'utf8'))(mod, mod.exports);
    mods[name] = mod.exports;
    if (typeof mod.exports.setDeps === 'function') mod.exports.setDeps(load);
  }
  return mods[name];
};

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [cmd, named = '', ...rest] = process.argv.slice(2), file = named.replace(/\.sigmf-meta$/, '.sigmf-data');
  const opt = {};
  for (let i = 0; i < rest.length; i += 2) opt[rest[i].replace(/^--/, '')] = rest[i + 1];
  if (!file) { console.log('usage: debug-radio-file.mjs listen|analyse|tv|waterfall|snapshots <file> [--fs N] [--hz N] [--format cu8|ci8|ci16_le|cf32_le]'); process.exit(2); }
  const bytes = new Uint8Array(readFileSync(file)), R = load('recording');
  let meta = null;
  try { meta = readFileSync(file.replace(/\.sigmf-data$/, '.sigmf-meta'), 'utf8'); if (!/"global"/.test(meta)) meta = null; } catch { /* none */ }
  const rec = await R.openRecording({ name: basename(file), bytes, metaText: meta, fs: opt.fs && Number(opt.fs), hz: opt.hz && Number(opt.hz), format: opt.format });
  console.log(`${rec.name}: ${rec.format}, ${rec.fs / 1e6} MS/s, ${rec.hz / 1e6} MHz, ${rec.seconds.toFixed(3)} s, ${rec.segments.length} segment(s)`);
  const t0 = performance.now();
  if (cmd === 'listen') {
    const { Receiver } = load('demod');
    const rx = new Receiver({ fs: rec.fs, mode: opt.mode || 'wfm', offset: Number(opt.offset || 0), width: opt.width && Number(opt.width) });
    const parts = [];
    for (let s = 0; s < rec.n;) { const { iq, n } = await rec.read(s, 65536); if (!n) break; s += n; parts.push(rx.push(iq).left); }
    const n = parts.reduce((k, p) => k + p.length, 0), all = new Float32Array(n);
    let k = 0; for (const p of parts) { all.set(p, k); k += p.length; }
    const rms = Math.sqrt(all.reduce((s, v) => s + v * v, 0) / Math.max(1, n));
    console.log(`${(n / 48000).toFixed(2)} s of sound, level ${rx.level.toFixed(1)} dBFS, rms ${rms.toFixed(3)}, stereo ${rx.stereo} (pilot ${(rx.pilot || 0).toFixed(3)}), ${(performance.now() - t0).toFixed(0)} ms`);
    if (rx.rds) console.log('RDS:', { pi: rx.rds.piText, name: rx.rds.name, text: rx.rds.text, type: rx.rds.type, groups: rx.rds.groups, synced: rx.rds.synced, time: rx.rds.time && new Date(rx.rds.time.utc).toISOString() });
    if (opt.wav) { writeFileSync(opt.wav, R.wavFile([all], 48000)); console.log(`wrote ${opt.wav}`); }
  } else if (cmd === 'analyse') {
    const report = await load('analyse').analyse([rec], { onProgress: () => {} });
    console.log(load('analyse').toText(report));
    console.log(`${(performance.now() - t0).toFixed(0)} ms`);
  } else if (cmd === 'waterfall') {
    const D = load('dsp'), { encodeGrayPng } = await import('./lib/png.mjs'), N = Number(opt.fft || 256), rows = Math.min(900, Math.floor(rec.n / N)), hop = Math.floor(rec.n / rows), img = new Uint8Array(N * rows);
    for (let y = 0; y < rows; y++) { const { iq } = await rec.read(y * hop, Math.max(N, Math.min(hop, 4 * N))), db = D.spectrum(iq, N); for (let x = 0; x < N; x++) img[y * N + x] = Math.max(0, Math.min(255, (db[x] + 95) * 3)); }
    writeFileSync(opt.png || 'waterfall.png', encodeGrayPng(N, rows, img)); console.log(`${N} bins of ${(rec.fs / N / 1e3).toFixed(1)} kHz, ${rows} rows of ${((hop / rec.fs) * 1e3).toFixed(2)} ms`);
  } else if (cmd === 'snapshots') {
    const A = load('analyse'), D = load('dsp'), all = [], { encodeGrayPng } = await import('./lib/png.mjs');
    for (const [k, seg] of rec.segments.entries()) {
      const { iq } = await rec.read(seg.start, Math.min(seg.count, Math.round(rec.fs * 1.05e-3))), s = A.readSnapshot(iq, rec.fs, seg.hz), odd = s.bursts.filter((b) => !b.who && !b.kind && !b.own && !b.edge && !b.part && b.snr > 11 && !(b.cut && b.to - b.from < 40e-6 * rec.fs)), small = odd.filter((b) => b.width < 5e6 && !b.always), wide = odd.filter((b) => b.width >= 5e6 && !b.always);
      all.push({ k, iq, s, small: small.length, wide: wide.length, any: odd.length });
    }
    const sum = (f) => all.reduce((a, x) => a + f(x), 0), by = (f) => { const v = all.map(f).sort((a, b) => a - b); return [0.1, 0.5, 0.9, 1].map((q) => v[Math.min(v.length - 1, Math.floor(q * v.length))]).join(' / '); };
    console.log(`${all.length} snapshots: ${sum((x) => x.s.wifi.length)} Wi-Fi, ${sum((x) => x.s.ble.filter((p) => p.crcOk).length)} BLE (${sum((x) => x.s.ble.filter((p) => !p.crcOk).length)} bad), ${sum((x) => x.s.classic.length)} classic, ${sum((x) => x.s.zigbee.length)} zigbee, recognised ${JSON.stringify(all.flatMap((x) => x.s.bursts).filter((b) => b.kind && !b.who && !b.part).reduce((o, b) => ({ ...o, [b.kind]: (o[b.kind] || 0) + 1 }), {}))}`);
    console.log(`unknown per snapshot (10 % / half / 90 % / most): small ${by((x) => x.small)}, wide ${by((x) => x.wide)}; in ${all.filter((x) => x.any).length} snapshots`);
    if (opt.png) {
      const pick = opt.from ? all.slice(Number(opt.from), Number(opt.from) + 12) : all.slice().sort((a, b) => b[opt.most || 'any'] - a[opt.most || 'any']).slice(0, 12), N = 128, H = 256, W = N * 2 + 6, img = new Uint8Array(W * 6 * (H + 8) * 2);
      pick.forEach((x, i) => {
        const ox = (i % 6) * W, oy = Math.floor(i / 6) * (H + 8), n = x.iq.length >> 1, win = Math.max(N, Math.floor(n / H)), y = D.removeDc(x.iq);
        const set = (px, py, v) => { if (px >= 0 && px < N * 2 && py >= 0 && py < H) img[(oy + py) * W * 6 + ox + px] = v; };
        for (let r = 0; r < H; r++) { const at = Math.floor((r * (n - win)) / (H - 1)), db = D.spectrum(y.subarray(2 * at, 2 * (at + win)), N); for (let f = 0; f < N; f++) { const v = Math.max(0, Math.min(235, (db[f] + 85) * 3.2)); set(2 * f, r, v); set(2 * f + 1, r, v); } }
        for (const b of x.s.bursts) { const f0 = Math.round(((b.f0 / rec.fs) + 0.5) * N * 2), f1 = Math.round(((b.f1 / rec.fs) + 0.5) * N * 2), t0 = Math.round((b.from / n) * H), t1 = Math.min(H - 1, Math.round((b.to / n) * H)), c = b.who || b.kind ? 0 : 255; for (let t = t0; t <= t1; t++) { set(f0, t, c); set(f1, t, c); } for (let f = f0; f <= f1; f++) { set(f, t0, c); set(f, t1, c); } }
      });
      writeFileSync(opt.png, encodeGrayPng(W * 6, (H + 8) * 2, img));
      console.log(`drawn: ${pick.map((x) => `#${x.k} (${x.small} small, ${x.wide} wide)`).join(', ')}`);
    }
  } else if (cmd === 'tv') {
    const { TvReceiver } = load('tv');
    const tv = new TvReceiver({ fs: rec.fs, modulation: opt.modulation || 'am' });
    for (let s = 0; s < rec.n;) { const { iq, n } = await rec.read(s, 65536); if (!n) break; s += n; tv.push(iq); }
    console.log({ locked: tv.locked, standard: tv.standard, lineHz: tv.lineHz, fields: tv.fields, ms: Math.round(performance.now() - t0) });
    if (opt.png) { const { encodeGrayPng } = await import('./lib/png.mjs'); writeFileSync(opt.png, encodeGrayPng(tv.width, tv.height, tv.gray)); console.log(`wrote ${opt.png}`); }
  }
}
