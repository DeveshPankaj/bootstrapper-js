// ESP Workbench › Radio's engine, without UI: where samples come from and where they go.
//   - Sources: rtlStream (an RTL-SDR dongle, with several reads under way at once so nothing is lost
//     between them), espStream (an ESP32-S3 that sends without gaps), snapshots (an ESP looking
//     around for Analyse) and Player (a recording at its own pace). Each hands over blocks
//     { iq, fs, hz, time, gap, missing }; `gap` says that it doesn't go on where the one before ended,
//     `missing` how many samples were lost (short losses are bridged over: `lost` says where). A
//     recording's also say where they are in it (`at`, in samples).
//   - Desk: what happens to the blocks: sound (demod.js), a TV picture (tv.js), a file (Tape) and the
//     last seconds (Ring), which Analyse looks at.
//   - Files go to Object Storage, bucket "radio" (/mnt/objects/radio), written while the recording
//     runs, so its length is up to the disk. Without Object Storage: ~/Radio, 100 MB at most.
//   - Speaker: 48 kHz sound through Web Audio, kept a quarter of a second ahead. A radio's clock and the
//     sound card's differ a little: `trim` makes the sound a hair faster or slower to stay there.
// Tests: testing/unit/esp-radio.test.ts, testing/scripts/test-esp-radio.mjs.

let load = null;
const setDeps = (loader) => { load = loader; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ── Sources ─────────────────────────────────────────────────────────────────────────────────
// want() → { mhz, rate, gain }: read before every block, so tuning takes effect at once.
async function rtlStream(radio, { want, stopped, onBlock, block = 1 << 16, ahead = 4 }) {
  const { FORMATS } = load('recording'), queue = [], on = {};
  let turn = 0, shown = -1, rate = 0;
  const ask = () => { const t = turn, p = radio.readSamples(block).then((b) => ({ b, t })); p.catch(() => {}); queue.push(p); };
  const drain = async () => { await Promise.allSettled(queue.splice(0)); };
  try {
    while (!stopped()) {
      const w = want();
      if (w.rate !== on.rate) { await drain(); rate = (await radio.setSampleRate(w.rate)) || w.rate; on.rate = w.rate; await radio.resetBuffer(); turn++; }
      if (w.mhz !== on.mhz) { await radio.setCenterFrequency(Math.round(w.mhz * 1e6)); on.mhz = w.mhz; turn++; }
      if (w.gain !== on.gain) { await radio.setGain(w.gain); on.gain = w.gain; }
      while (queue.length < ahead) ask();
      const { b, t } = await queue.shift();
      if (t !== turn) continue; // from before the radio was tuned
      onBlock({ iq: FORMATS.cu8.decode(new Uint8Array(b.data)), fs: rate, hz: on.mhz * 1e6, time: Date.now(), gap: shown !== turn });
      shown = turn;
    }
  } finally { await drain(); }
}

// What was lost on the way (espsdr.js says why) is bridged over, so that time runs on: the sound keeps its
// pace, and a recording stays in one piece. Only more than a quarter of a second starts a new piece.
const BRIDGED = 0.25;
async function espStream(sdr, { want, stopped, onBlock, onStart = () => {}, onGain = () => {} }) {
  let on = null, first = true, began = 0, ends = 0;
  const hand = (runs) => {
    let b = null;
    const send = () => {
      if (!b) return;
      const iq = new Float32Array(2 * b.n), { gap, missing, lost } = b;
      for (const p of b.parts) iq.set(p.iq, 2 * p.at);
      b = null;
      if (lost.length) load('recording').bridge(iq, lost, on.fs);
      onBlock({ iq, fs: on.fs, hz: on.hz, time: Date.now(), gap, missing, lost });
    };
    for (const run of runs) {
      const miss = first ? 0 : run.gap, far = miss > BRIDGED * on.fs;
      if (far) send();
      if (!b) b = { parts: [], lost: [], n: 0, gap: first || far, missing: 0 };
      b.missing += miss;
      if (miss && !far) { b.lost.push({ start: b.n, count: miss }); b.n += miss; }
      b.parts.push({ at: b.n, iq: run.iq }); b.n += run.n;
      first = false;
    }
    send();
  };
  try {
    while (!stopped()) {
      const w = want();
      if (!on || on.mhz !== w.mhz || on.rate !== w.rate || on.gain !== w.gain) {
        if (on) await sdr.stopStream();
        if (!on || on.gain !== w.gain) onGain(await sdr.gain(w.gain, w.rate));
        const s = await sdr.startStream({ mhz: w.mhz, rate: w.rate });
        on = { mhz: w.mhz, rate: w.rate, gain: w.gain, fs: s.rate, hz: s.mhz * 1e6 };
        first = true; began = Date.now(); onStart(s);
      }
      const r = await sdr.readStream();
      hand(r.runs);
      if (r.ended && !stopped()) {
        // The board ends it by itself when nobody has read for two seconds (a page held up), or when it
        // can't keep up: start again, unless that happens over and over.
        ends = Date.now() - began < 3000 ? ends + 1 : 1;
        if (ends > 3) throw new Error(`The board keeps ending the stream (status ${r.ended.status}).`);
        await sdr.stopStream(); on = null;
        continue;
      }
      await sleep(20); // so that a few frames come together
    }
  } finally { if (on) await sdr.stopStream().catch(() => {}); }
}

// Two looks for Analyse: a fine one for Bluetooth and Zigbee, a wide one for Wi-Fi.
async function snapshots(sdr, { rates, hz, gain = null, each = 50, onStep = () => {}, stopped = () => false }) {
  const { pickRate } = load('espsdr'), { fromPieces } = load('recording'), out = [];
  const two = [...new Set([pickRate(rates, 16e6), pickRate(rates, 40e6)])];
  for (const [i, fs] of two.entries()) {
    const pieces = [];
    await sdr.gain(gain, fs);
    for (let k = 0; k < each && !stopped(); k++) {
      const c = await sdr.capture({ rate: fs, bits: 8, fft: 1024 });
      pieces.push({ iq: c.iq, hz, time: Date.now() });
      onStep((i + (k + 1) / each) / two.length, c.iq, fs);
    }
    if (pieces.length) out.push(fromPieces(pieces, { name: 'Snapshots', fs }));
  }
  return out;
}

// A recording, at the pace it was made. Snapshots come one by one, at their own times.
class Player {
  constructor(rec) { this.rec = rec; this.pos = 0; this.loop = true; this.paused = false; this.jumped = true; this.ended = false; }
  get seconds() { return this.pos / this.rec.fs; }
  seek(seconds) { this.pos = clamp(Math.round(seconds * this.rec.fs), 0, Math.max(0, this.rec.n - 1)); this.jumped = true; this.ended = false; }
  async run({ stopped, onBlock }) {
    const { rec } = this, size = Math.max(1024, Math.min(65536, Math.round((rec.fs * 0.03) / 1024) * 1024));
    let clock = performance.now(), last = null;
    this.ended = false;
    while (!stopped()) {
      if (this.paused) { await sleep(40); clock = performance.now(); continue; }
      if (this.pos >= rec.n) {
        if (!this.loop) { this.ended = true; return; }
        this.pos = 0; this.jumped = true;
      }
      const at = this.pos, r = await rec.read(at, size);
      if (!r.n) { this.pos = rec.n; continue; }
      const fresh = !last || last.segment !== r.segment || this.jumped;
      if (last && last.segment !== r.segment && !this.jumped) {
        // The pause between two pieces, as it was, but never a long one.
        const pause = r.time != null && last.time != null ? r.time - last.time : 40;
        clock += clamp(pause, rec.pieces && r.segment.count / rec.fs < 0.02 ? 25 : 0, 250);
      }
      const wait = clock - performance.now();
      if (wait > 1) await sleep(wait); else if (wait < -250) clock = performance.now(); else await sleep(0);
      if (stopped()) return;
      if (this.pos !== at) { last = null; continue; } // moved meanwhile
      this.jumped = false;
      onBlock({ iq: r.iq, fs: rec.fs, hz: r.hz, time: r.time == null ? Date.now() : r.time, gap: fresh, missing: r.missing || 0, at });
      this.pos = at + r.n;
      last = { segment: r.segment, time: r.time == null ? null : r.time + (r.n / rec.fs) * 1000 };
      clock += (r.n / rec.fs) * 1000;
    }
  }
}

// ── The last seconds ────────────────────────────────────────────────────────────────────────
class Ring {
  constructor({ format = 'ci8', seconds = 5 } = {}) { this.format = format; this.max = seconds; this.clear(); }
  clear() { this.parts = []; this.n = 0; this.fs = 0; }
  get seconds() { return this.fs ? this.n / this.fs : 0; }
  push({ iq, fs, hz, time, gap }) {
    // Another rate or frequency starts afresh: what it holds is always from one place.
    if (fs !== this.fs || (this.parts.length && hz !== this.parts[0].hz)) { this.clear(); this.fs = fs; }
    const n = iq.length >> 1;
    this.parts.push({ bytes: load('recording').FORMATS[this.format].encode(iq), n, hz, time, gap });
    this.n += n;
    while (this.parts.length > 1 && this.n - this.parts[0].n > this.max * fs) this.n -= this.parts.shift().n;
  }
  // What it holds, as a recording of its own (a copy: the ring goes on).
  recording(name = 'The last seconds') {
    if (!this.n) return null;
    const { Recording, FORMATS } = load('recording'), { size } = FORMATS[this.format], bytes = new Uint8Array(this.n * size), segments = [];
    let at = 0;
    for (const p of this.parts) {
      const s = segments[segments.length - 1];
      if (!s || p.gap || p.hz !== s.hz) segments.push({ start: at, count: p.n, hz: p.hz, time: p.time }); else s.count += p.n;
      bytes.set(p.bytes, at * size); at += p.n;
    }
    return new Recording({ name, format: this.format, fs: this.fs, segments, n: this.n, source: async (a, len) => bytes.subarray(a, a + len) });
  }
}

// ── Files ───────────────────────────────────────────────────────────────────────────────────
const BUCKET = 'radio', OBJECTS = `/mnt/objects/${BUCKET}`, HOME_MAX = 100e6, BATCH = 1 << 20;
const objectStore = (platform) => { try { const s = platform.host.getObjectStorage && platform.host.getObjectStorage(); return s && s.isSupported() && s.locate(OBJECTS) ? s : null; } catch (_) { return null; } };
const folders = (ctx) => ({ objects: OBJECTS, home: `${ctx.HOME}/Radio` });
const taken = (fs, path) => { try { return fs.existsSync(path); } catch (_) { return false; } };
// A free name for a recording: every one of its files must be free.
function freeName(ctx, folder, base, exts) {
  for (let k = 1; k < 1000; k++) { const name = k > 1 ? `${base} (${k})` : base; if (!exts.some((e) => taken(ctx.fs, `${folder}/${name}.${e}`))) return name; }
  throw new Error('No free name for the recording.');
}
const announce = (ctx, path) => { try { ctx.announce(path); } catch (_) { /* nobody listens */ } };

// One file that grows: write(bytes), then close(). Into Object Storage it's on disk as it comes.
async function openSink(ctx, base, exts, ext, type) {
  const store = objectStore(ctx.platform);
  if (!store) {
    const folder = folders(ctx).home, name = freeName(ctx, folder, base, exts), parts = [];
    let size = 0;
    return {
      folder, name, get size() { return size; }, left: () => HOME_MAX - size, failed: null,
      write: (b) => { if (size + b.length > HOME_MAX) return false; parts.push(b); size += b.length; return true; },
      close: async () => { ctx.mkdirp(folder); const all = new Uint8Array(size); let k = 0; for (const p of parts) { all.set(p, k); k += p.length; } const path = `${folder}/${name}.${ext}`; ctx.fs.writeFileSync(path, Buffer.from(all.buffer)); announce(ctx, path); return path; },
      abort: () => { parts.length = 0; },
    };
  }
  await store.createBucket(BUCKET).catch((e) => { if (!e || e.code !== 'BucketAlreadyExists') throw e; });
  // The page's own limit on how much it may keep: stop in time rather than lose the recording.
  let room = Infinity;
  const measure = async () => { try { const e = await navigator.storage.estimate(); if (e.quota) room = e.quota - (e.usage || 0); } catch (_) { /* unknown */ } };
  await measure();
  const name = freeName(ctx, OBJECTS, base, exts), key = `${name}.${ext}`, stop = new AbortController();
  let control = null, size = 0, held = [], heldSize = 0;
  const stream = new ReadableStream({ start: (c) => { control = c; } });
  const sink = { folder: OBJECTS, name, get size() { return size; }, left: () => room - size - Math.min(3e8, room * 0.1), failed: null };
  const done = store.putObject(BUCKET, key, stream, { contentType: type, ifNoneMatch: '*', signal: stop.signal });
  done.catch((e) => { sink.failed = e; });
  const flush = () => { if (!heldSize || sink.failed) return; const all = new Uint8Array(heldSize); let k = 0; for (const p of held) { all.set(p, k); k += p.length; } held = []; heldSize = 0; try { control.enqueue(all); } catch (_) { /* the stream has failed: `failed` says why */ } };
  sink.write = (b) => { if (sink.failed) return false; held.push(b); heldSize += b.length; size += b.length; if (heldSize >= BATCH) flush(); return true; };
  sink.close = async () => { flush(); try { control.close(); } catch (_) { /* failed already */ } await done; return `${OBJECTS}/${key}`; };
  sink.abort = () => stop.abort();
  return sink;
}
async function putFile(ctx, path, data, type) {
  const store = objectStore(ctx.platform), at = store && store.locate(path);
  if (at && at.bucket) await store.putObject(at.bucket, at.key, data, { contentType: type });
  else { ctx.fs.writeFileSync(path, Buffer.from(typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(await new Blob([data]).arrayBuffer()))); announce(ctx, path); }
}

// Records samples as SigMF. begin() → a Tape; push(block); finish() → { path, seconds, bytes }.
class Tape {
  static async begin(ctx, { format, fs, hz, hw }) {
    const R = load('recording'), t = new Tape();
    t.ctx = ctx; t.rec = new R.Recorder({ format, fs, hw }); t.fs = fs; t.full = false;
    t.sink = await openSink(ctx, R.fileName(hz), ['sigmf-data', 'sigmf-meta'], 'sigmf-data', 'application/octet-stream');
    t.began = Date.now();
    return t;
  }
  get seconds() { return this.rec.seconds; }
  get bytes() { return this.sink.size; }
  get pieces() { return this.rec.captures.length; }
  // False once nothing more fits (or the disk refuses): the caller ends the recording.
  push({ iq, fs, hz, time, gap, lost }) {
    if (this.full || fs !== this.fs) return false;
    const { left } = this.sink;
    if (left() < iq.length * 4) { this.full = true; return false; }
    if (!this.sink.write(this.rec.push(iq, { hz, time, gap, lost }))) { this.full = true; return false; }
    return true;
  }
  async finish() {
    if (!this.rec.n) { this.sink.abort(); throw new Error('Nothing was recorded.'); }
    const data = await this.sink.close(), path = data.replace(/data$/, 'meta');
    await putFile(this.ctx, path, this.rec.meta(), 'application/json');
    return { path, name: this.sink.name, folder: this.sink.folder, seconds: this.rec.seconds, bytes: this.sink.size, lost: this.rec.lostShare, elapsed: (Date.now() - this.began) / 1000 };
  }
}

// Records sound as a 48 kHz WAV. Its header needs the length, so the file is put together at the end.
class SoundTape {
  constructor(ctx, hz) { this.ctx = ctx; this.hz = hz; this.began = new Date(); this.blobs = []; this.parts = []; this.frames = 0; this.held = 0; }
  get seconds() { return this.frames / 48000; }
  push(left, right) {
    const b = load('recording').pcm16([left, right || left]);
    this.parts.push(b); this.held += b.length; this.frames += left.length;
    if (this.held > 4e6) { this.blobs.push(new Blob(this.parts)); this.parts = []; this.held = 0; }
  }
  async finish() {
    if (!this.frames) throw new Error('No sound was recorded.');
    const R = load('recording'), blob = new Blob([R.wavHeader(this.frames, 2, 48000), ...this.blobs, ...this.parts], { type: 'audio/wav' });
    const store = objectStore(this.ctx.platform), folder = store ? OBJECTS : folders(this.ctx).home;
    if (store) await store.createBucket(BUCKET).catch((e) => { if (!e || e.code !== 'BucketAlreadyExists') throw e; }); else { if (blob.size > HOME_MAX) throw new Error('The sound is over 100 MB, too big for the home folder.'); this.ctx.mkdirp(folder); }
    const name = freeName(this.ctx, folder, R.fileName(this.hz, this.began), ['wav']), path = `${folder}/${name}.wav`;
    await putFile(this.ctx, path, blob, 'audio/wav');
    return { path, name, folder, seconds: this.seconds, bytes: blob.size };
  }
}

// The recordings the app made (and whatever else of its kinds is in those folders), newest first.
function listRecordings(ctx) {
  const { fs } = ctx, R = load('recording'), out = [];
  for (const folder of Object.values(folders(ctx))) {
    let names = [];
    try { names = fs.existsSync(folder) ? fs.readdirSync(folder) : []; } catch (_) { continue; }
    const have = new Set(names);
    for (const f of names) {
      const ext = R.extOf(f);
      if (!R.FILE_TYPES.includes(ext) || ext === 'wav' || (ext === 'sigmf-data' && have.has(`${R.baseOf(f)}.sigmf-meta`))) continue;
      let at = 0, size = 0;
      try { const s = fs.statSync(`${folder}/${ext === 'sigmf-meta' && have.has(`${R.baseOf(f)}.sigmf-data`) ? `${R.baseOf(f)}.sigmf-data` : f}`); at = +new Date(s.mtime) || 0; size = s.size; } catch (_) { /* gone meanwhile */ }
      out.push({ path: `${folder}/${f}`, name: R.baseOf(f), time: at, size });
    }
  }
  return out.sort((a, b) => b.time - a.time).slice(0, 200);
}

// Any file the app reads. `more` answers what the file doesn't say: { fs, hz, format }.
async function openFile(ctx, path, more = {}) {
  const R = load('recording'), { fs } = ctx, name = path.slice(path.lastIndexOf('/') + 1), ext = R.extOf(name), base = path.slice(0, path.length - ext.length - 1);
  let data = path, metaText = null;
  if (ext === 'sigmf-meta' || ext === 'sigmf-data') {
    data = `${base}.sigmf-data`;
    if (!fs.existsSync(data)) throw new Error(`Its samples (${data.slice(data.lastIndexOf('/') + 1)}) aren’t beside it.`);
    const meta = await fs.openAsBlob(`${base}.sigmf-meta`).catch(() => null);
    if (!meta) throw new Error('Its .sigmf-meta isn’t beside it, so nothing says what the samples are.');
    if (meta.size > 64e6) throw new Error('Its .sigmf-meta is too big.');
    metaText = await meta.text();
  }
  const rec = await R.openRecording({ name, blob: await fs.openAsBlob(data), metaText, ...more });
  rec.path = path;
  return rec;
}
async function removeRecording(ctx, path) {
  const base = path.replace(/\.sigmf-(meta|data)$/, ''), files = base === path ? [path] : [`${base}.sigmf-meta`, `${base}.sigmf-data`];
  const store = objectStore(ctx.platform);
  for (const f of files) {
    const at = store && store.locate(f);
    if (at && at.bucket) await store.deleteObject(at.bucket, at.key); else if (ctx.fs.existsSync(f)) { ctx.fs.unlinkSync(f); announce(ctx, f); }
  }
}

// ── Sound ───────────────────────────────────────────────────────────────────────────────────
const LEAD = 0.25;
class Speaker {
  constructor(win, volume = 0.8) {
    const AC = win.AudioContext;
    if (!AC) throw new Error('This browser has no Web Audio.');
    this.ac = new AC({ sampleRate: 48000, latencyHint: 'playback' });
    this.gain = this.ac.createGain(); this.gain.connect(this.ac.destination);
    this.volume = volume;
    this.next = 0; this.breaks = 0; this.dropped = 0; this.frames = 0; this.late = false;
    this.ac.resume().catch(() => {});
  }
  // Twice the slider is about twice as loud to the ear when the gain goes with its square.
  set volume(v) { this.v = clamp(v, 0, 1); this.gain.gain.value = this.v * this.v; }
  get volume() { return this.v; }
  get playing() { return this.ac.state === 'running'; }
  get ahead() { return Math.max(0, this.next / 48000 - this.ac.currentTime); }
  get trim() { return this.next && this.playing ? 1 + clamp((this.ahead - LEAD) * 0.01, -0.003, 0.003) : 1; }
  push(left, right) {
    const n = left.length, now = Math.ceil(this.ac.currentTime * 48000);
    if (!n) return;
    if (this.next < now + 960) { if (this.next) this.breaks++; this.next = now + LEAD * 48000; } // the start, or it ran dry
    // The computer's sound stood still for a while (another output was picked, say): what came meanwhile is
    // skipped, down to the usual lead. Otherwise everything would stay a second late.
    if (this.next - now > 48000) this.late = true;
    if (this.late && this.next - now > LEAD * 48000) { this.dropped++; return; }
    this.late = false;
    const b = this.ac.createBuffer(2, n, 48000), s = this.ac.createBufferSource();
    b.copyToChannel(left, 0); b.copyToChannel(right || left, 1);
    s.buffer = b; s.connect(this.gain); s.start(this.next / 48000);
    this.next += n; this.frames += n;
  }
  close() { this.ac.close().catch(() => {}); }
}

// ── The desk ────────────────────────────────────────────────────────────────────────────────
// Every block goes through feed(). Set `listen` ({ hz, mode, width, squelch, deemphasis }) and
// `speaker` for sound, `tv` ({ modulation, invert }) for a picture, `tape` and `soundTape` for files.
class Desk {
  constructor({ format = 'ci8' } = {}) { this.ring = new Ring({ format }); this.listen = null; this.speaker = null; this.soundTape = null; this.tape = null; this.tv = null; this.rx = null; this.screen = null; this.outside = false; this.onEnd = () => {}; }
  feed(b) {
    const continuous = b.iq.length >> 1 > b.fs * 0.01 || !b.gap; // snapshots last 4 ms at most
    this.ring.push(b);
    if (this.tape && !this.tape.push(b)) { const t = this.tape; this.tape = null; this.onEnd(t); }
    if (this.listen && continuous) this.hear(b);
    if (this.tv && continuous) this.watch(b);
  }
  hear(b) {
    const { Receiver, MODES } = load('demod'), l = this.listen, offset = l.hz - b.hz, key = [l.mode, l.width, l.deemphasis, b.fs].join();
    const half = Math.min(b.fs * 0.45, (l.width || MODES[l.mode].width) / 2);
    this.outside = Math.abs(offset) + half * 0.5 > b.fs / 2;
    if (this.outside) return;
    if (!this.rx || this.rxKey !== key) { this.rx = new Receiver({ fs: b.fs, mode: l.mode, offset, width: l.width || undefined, squelch: l.squelch, deemphasis: l.deemphasis }); this.rxKey = key; this.rxAt = offset; }
    if (this.rxAt !== offset) { this.rx.tune(offset); this.rxAt = offset; if (this.rx.rds) this.rx = null; }
    if (!this.rx) return this.hear(b);
    this.rx.squelch = l.squelch == null ? null : l.squelch;
    if (this.speaker) this.rx.trim = this.speaker.trim;
    const s = this.rx.push(b.iq);
    if (this.speaker) this.speaker.push(s.left, s.right);
    if (this.soundTape) this.soundTape.push(s.left, s.right);
    return undefined;
  }
  watch(b) {
    const key = [this.tv.modulation, this.tv.invert, b.fs, b.hz].join();
    if (!this.screen || this.screenKey !== key || b.gap) { this.screen = new (load('tv').TvReceiver)({ fs: b.fs, modulation: this.tv.modulation || 'am', invert: !!this.tv.invert, smooth: 0.35 }); this.screenKey = key; }
    this.screen.push(b.iq);
  }
  reset() { this.rx = null; this.screen = null; this.outside = false; this.ring.clear(); }
}

exports.setDeps = setDeps;
exports.rtlStream = rtlStream;
exports.espStream = espStream;
exports.snapshots = snapshots;
exports.Player = Player;
exports.Ring = Ring;
exports.Tape = Tape;
exports.SoundTape = SoundTape;
exports.Speaker = Speaker;
exports.Desk = Desk;
exports.listRecordings = listRecordings;
exports.openFile = openFile;
exports.removeRecording = removeRecording;
exports.objectStore = objectStore;
exports.folders = folders;
