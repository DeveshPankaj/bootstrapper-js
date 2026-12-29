// ESP Workbench › Radio: a radio, or a recording of one, and what can be done with the signal.
//   - ESP-SDR (an ESP32 running the esp-sdr firmware, on the serial port; espsdr.js): snapshots of I/Q
//     near 2.4 GHz with gaps between them. An ESP32-S3 on its own USB port can also send a narrow
//     slice without gaps ("Continuous"). The BLE presets tune 2 MHz above the channel.
//   - RTL-SDR (a dongle over WebUSB, the RTL2832U driver from webrtlsdr): a stream, 24 to 1766 MHz.
//   - Recording: a file, one of the app's own, or an example (signals.js), played at its own pace.
// The samples come from radio.js as blocks. Every block goes to radio.Desk (sound, TV picture, the file
// being recorded, the last seconds), to the spectrum (ui-radio-plot.js) and to the decoders (live.js),
// whose packets go to Packets and Devices. The tools' panels are in ui-radio-tools.js.
const React = platform.getService('React');
const { useState, useEffect, useRef, useMemo } = React;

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
const isStream = (rate) => rate < MHZ; // the S3's rates without gaps are all below any snapshot's
const KINDS = { ble: 'BLE', wifi: 'Wi-Fi', wpan: '802.15.4', bt: 'Bluetooth', adsb: 'ADS-B', ais: 'AIS', ook: 'OOK' };
const WATCH = 5; // seconds of a stream that Analyse looks at
const TV_ABOVE = 0.4; // MHz above the picture's carrier: more of the picture, still all of the carrier
const LOSS = 'Some bytes didn’t reach the page: Chrome on a Mac drops a little of a fast USB stream, more of it when the computer is busy. Short losses are bridged over, and damaged snapshots are taken again.';

function RadioTab({ ctx, active }) {
  const device = ctx.device, RD = ctx.load('radio'), M = ctx.load('demod'), SDR = ctx.load('espsdr'), UI = ctx.load('ui-radio-tools'), { Plot, freqText, rateText } = ctx.load('ui-radio-plot'), { shareText } = ctx.load('recording');
  const saved = ctx.readState().radio || {};
  const [source, setSource] = useState(['rtl', 'file'].includes(saved.source) ? saved.source : 'espsdr');
  const [mhz, setMhz] = useState(() => (source === 'rtl' ? saved.rtlMhz || 1090 : espStartMhz(saved)));
  const [mhzText, setMhzText] = useState(String(mhz));
  const [noSdr, setNoSdr] = useState(false); // Start found no esp-sdr firmware on the board
  const [rate, setRate] = useState(() => (source === 'rtl' ? saved.rtlRate || 2e6 : saved.espRate || 8e6));
  const [gain, setGain] = useState(null), [steady, setSteady] = useState(null); // null: automatic; the fixed gain that stands for it now
  const [fft, setFft] = useState(FFT_SIZES.includes(saved.fft) ? saved.fft : 1024);
  const [avg, setAvg] = useState(AVERAGING.some((a) => a[0] === saved.avg) ? saved.avg : 0.8);
  const [peakHold, setPeakHold] = useState(false);
  const [decode, setDecode] = useState(saved.decode !== false);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [radioInfo, setRadioInfo] = useState(null);
  const [stats, setStats] = useState({ fps: 0, errors: 0, packets: 0, lost: 0 });
  const [heard, setHeard] = useState([]);
  const [hover, setHover] = useState(null);
  const [log, setLog] = useState([]);
  // Recordings: the open one, whether it plays, the user's own, and what a file doesn't say.
  const [rec, setRec] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [list, setList] = useState([]);
  const [busy, setBusy] = useState('');
  const [ask, setAsk] = useState(null);
  // The tools.
  const [listen, setListen] = useState(null); // { hz, mode, width, squelch }
  const [volume, setVolume] = useState(Number.isFinite(saved.volume) ? saved.volume : 0.7);
  const [deemphasis, setDeemphasis] = useState(saved.deemphasis === 75e-6 ? 75e-6 : 50e-6);
  const [panel, setPanel] = useState(null); // 'analyse' | 'tv'
  const [tv, setTv] = useState({ modulation: 'am', invert: false });
  const [tvPick, setTvPick] = useState(''); // the channel chosen: Europe's 21 and America's 14 share a frequency
  const [report, setReport] = useState(null);
  const [analysing, setAnalysing] = useState(null); // { v, text }
  const [selected, setSelected] = useState(null);
  const [tick, setTick] = useState({ at: 0, sound: null, tape: null, soundTape: null });
  const [, bump] = useState(0);
  useEffect(() => device.subscribe(() => bump((v) => v + 1)), []);

  const specRef = useRef(null), fallRef = useRef(null), plotRef = useRef(null), deskRef = useRef(null), liveRef = useRef(null), player = useRef(null);
  if (!plotRef.current) { plotRef.current = new Plot(); plotRef.current.set(source === 'file' ? 0 : mhz * MHZ, source === 'file' ? 0 : rate); }
  if (!deskRef.current) { deskRef.current = new RD.Desk(); liveRef.current = new (ctx.load('live').Live)(); }
  const plot = plotRef.current, desk = deskRef.current, live = liveRef.current;
  const run = useRef(null); // the run under way: { stop, kind, hw, mode ('stream' | 'snapshots'), rec, decoded, done }
  const tapeWish = useRef(null), looks = useRef(null), analysis = useRef(null);
  const heardMap = useRef(new Map()), count = useRef({ packets: 0, lost: 0, all: 0 });
  const want = useRef({});
  want.current = { mhz, rate, gain, fft, avg, peakHold, decode };

  useEffect(() => {
    const tuned = source === 'file' ? {} : { [source === 'rtl' ? 'rtlMhz' : 'espMhz']: mhz, [source === 'rtl' ? 'rtlRate' : 'espRate']: rate };
    ctx.saveState({ radio: { ...ctx.readState().radio, source, fft, avg, decode, volume, deemphasis, ...tuned } });
  }, [source, mhz, rate, fft, avg, decode, volume, deemphasis]);
  useEffect(() => { setMhzText(String(mhz)); }, [mhz]);
  const say = (t) => setLog((l) => l.concat(String(t).slice(0, 200)).slice(-60));

  useEffect(() => {
    const detach = plot.attach(specRef.current, fallRef.current);
    const sub = ctx.platform.host.appearance$ && ctx.platform.host.appearance$.subscribe(() => setTimeout(() => plot.recolor(), 0));
    return () => {
      detach(); if (sub) sub.unsubscribe();
      if (run.current) run.current.stop = true; // its end saves what is being recorded
      if (analysis.current) analysis.current.cancelled = true;
      desk.listen = null; desk.tv = null;
      if (desk.speaker) { desk.speaker.close(); desk.speaker = null; }
    };
  }, []);

  // ── What happens to a block ─────────────────────────────────────────────────────────────
  const remember = ({ key, ...item }) => {
    const m = heardMap.current, prev = m.get(key);
    m.set(key, { ...item, key, count: (prev ? prev.count : 0) + 1, last: Date.now() });
    if (m.size > 400) { const oldest = [...m.entries()].sort((a, b) => a[1].last - b[1].last)[0]; m.delete(oldest[0]); }
  };
  // The source names the radio in Devices: "ESP-SDR · ESP32-C3", "RTL-SDR". An example's made-up
  // devices stay out of there.
  const addRecord = (r, me) => {
    r.source = me.kind === 'rtl' ? 'RTL-SDR' : me.kind === 'file' ? (me.rec.example ? 'Example' : `Recording ${me.rec.name}`) : `ESP-SDR${ctx.liveName ? ` · ${ctx.liveName.replace(/^Radio · /, '')}` : ''}`;
    if (me.rec && me.rec.example) r.noInventory = true;
    ctx.capture.add(r); count.current.packets++;
  };
  const onBlock = (me) => (b) => {
    if (run.current !== me) return;
    const snapshot = b.gap && b.iq.length >> 1 < b.fs * 0.01;
    if (tapeWish.current && !desk.tape) openTape(b, me);
    desk.feed(b);
    // Snapshots carry the receiver's own spike in the middle.
    plot.feed(snapshot && b.fs >= 4e6 ? { ...b, iq: ctx.load('dsp').removeDc(b.iq) } : b, want.current);
    const c = count.current, lost = b.missing || 0;
    c.lost += lost; c.all += (b.iq.length >> 1) + (b.gap ? lost : 0);
    // A recording is decoded once, however often it plays.
    if (b.at != null) { if (b.at < me.decoded) return; me.decoded = b.at + (b.iq.length >> 1); }
    if (want.current.decode) for (const { rec: r, heard: h } of live.feed(b)) { addRecord(r, me); if (h) remember(h); }
  };
  // What the running radio says, four times a second.
  useEffect(() => {
    if (!running) { setTick((t) => ({ ...t, sound: null, tape: null, soundTape: null })); return undefined; }
    const look = () => {
      const { rx, tape, soundTape } = desk, p = player.current;
      setTick({
        at: p ? p.seconds : 0,
        sound: desk.listen ? { outside: desk.outside, level: rx ? rx.level : -120, open: !rx || rx.open, stereo: !!rx && rx.stereo, name: rx && rx.rds ? rx.rds.name : '', text: rx && rx.rds ? rx.rds.text : '' } : null,
        tape: tape ? { seconds: tape.seconds, bytes: tape.bytes } : null, soundTape: soundTape ? soundTape.seconds : null,
      });
      setHeard([...heardMap.current.values()].sort((a, b) => b.last - a.last).slice(0, 40));
      const { packets, lost, all } = count.current;
      setStats((s) => ({ ...s, packets, lost: all ? lost / all : 0, fps: plot.fps }));
    };
    const t = setInterval(look, 250);
    look();
    return () => clearInterval(t);
  }, [running]);

  // ── Sources ─────────────────────────────────────────────────────────────────────────────
  // The last seconds are kept in the samples' own format. Snapshots and files needn't be kept.
  const keep = (format, seconds) => { const r = desk.ring; if (r.format !== format) r.clear(); r.format = format; r.max = seconds; };
  const runEspSdr = (me) => (device.wifi ? Promise.reject(new Error('ESP-SDR needs the board on USB.')) : device.exclusive('ESP-SDR', 2000000, async (link) => {
    const sdr = new SDR.EspSdr(link, { log: say }), info = await sdr.open(), { range } = info, block = onBlock(me);
    setNoSdr(false);
    setRadioInfo({ kind: 'ESP-SDR', chip: info.chip, version: info.version, range, rates: info.limits.rates, gain: info.limits.gain, transport: info.transport, burst: info.burst, continuous: info.continuous });
    say(`ESP-SDR on an ${info.chip}${info.version ? ` (${info.version})` : ''}, ${range.min}–${range.max} MHz`);
    setStarting(false); setRunning(true);
    me.hw = `ESP-SDR on an ${info.chip}`;
    const near = (v, lo = range.min) => Math.max(lo, Math.min(range.max, v)), streams = () => info.continuous && isStream(want.current.rate);
    let on = {}, told = false;
    try {
      while (!me.stop) {
        if (streams() && !looks.current) {
          me.mode = 'stream';
          await RD.espStream(sdr, { want: () => ({ ...want.current, mhz: near(want.current.mhz, range.min + 4) }), stopped: () => me.stop || !streams() || !!looks.current, onBlock: block, onGain: setSteady, onStart: (s) => keep(s.bits === 16 ? 'ci16_le' : 'ci8', WATCH) });
          on = {}; continue;
        }
        const w = want.current;
        me.mode = 'snapshots';
        if (isStream(w.rate) && !info.continuous && !told) { told = true; setRate(8e6); ctx.toast(info.chip === 'ESP32-S3' ? 'Without gaps the S3 has to be on its own USB port, with a newer ESP-SDR. Taking snapshots instead.' : `An ${info.chip} can’t send without gaps, only an ESP32-S3 can. Taking snapshots instead.`); }
        keep('ci8', 0.05);
        if (near(w.mhz) !== on.mhz) { on.mhz = near(w.mhz); on.hz = (await sdr.tune(on.mhz)) * MHZ; on.fs = 0; }
        const fs = SDR.pickRate(info.limits.rates, isStream(w.rate) ? 8e6 : w.rate);
        if (w.gain !== on.gain || fs !== on.fs) { setSteady(await sdr.gain(w.gain, fs, on.hz)); on.gain = w.gain; on.fs = fs; }
        if (looks.current) {
          const l = looks.current;
          looks.current = null;
          try { l.done(await RD.snapshots(sdr, { rates: info.limits.rates, hz: on.hz, gain: w.gain, onStep: l.step, stopped: () => me.stop || l.job.cancelled })); } catch (e) { l.fail(e); throw e; }
          on.fs = 0; // it leaves its own gain behind
          continue;
        }
        const cap = await sdr.capture({ rate: fs, bits: 8, fft: w.fft });
        block({ iq: cap.iq, fs, hz: on.hz, time: Date.now(), gap: true });
        setStats((s) => (s.errors !== sdr.stats.errors ? { ...s, errors: sdr.stats.errors } : s));
        await ctx.sleep(0);
      }
    } finally { await sdr.close(); }
  }));
  const runRtl = async (me) => {
    if (!navigator.usb) throw new Error('This browser has no WebUSB, so an RTL-SDR can’t be reached. Use Chrome or Edge on a computer.');
    const lib = await ctx.loadRtl();
    let radio;
    try { radio = await new lib.RTL2832U_Provider().get(); } catch (e) { if (e && /NoDeviceSelected|No device selected/i.test(`${e.name} ${e.message}`)) return; throw e; }
    setRadioInfo({ kind: 'RTL-SDR', rates: RTL_RATES });
    say('RTL-SDR opened');
    setStarting(false); setRunning(true);
    me.hw = 'RTL-SDR'; me.mode = 'stream'; keep('cu8', WATCH);
    try { await RD.rtlStream(radio, { want: () => want.current, stopped: () => me.stop, onBlock: onBlock(me) }); } finally { try { await radio.close(); } catch (_) { /* unplugged */ } }
  };
  const runFile = async (me) => {
    const p = player.current;
    me.rec = p.rec; me.decoded = 0; keep('ci8', 0);
    p.paused = false; if (p.ended) p.seek(0);
    setStarting(false); setRunning(true); setPlaying(true);
    try { await p.run({ stopped: () => me.stop, onBlock: onBlock(me) }); } finally { if (run.current === me) setPlaying(false); }
  };
  // One run at a time: a new one waits until the one before has let go of its radio.
  const start = async (kind = source) => {
    const before = run.current;
    if (before && !before.stop) return;
    const me = { stop: false, kind, hw: '', mode: '', rec: null, decoded: 0 }, liveName = ctx.liveName || 'Radio'; // one per device's Radio tab
    let ended;
    me.done = new Promise((r) => { ended = r; });
    run.current = me;
    setStarting(true);
    if (before) await before.done;
    heardMap.current = new Map(); setHeard([]); live.reset(); desk.reset(); count.current = { packets: 0, lost: 0, all: 0 };
    setStats({ fps: 0, errors: 0, packets: 0, lost: 0 });
    if (kind !== 'file') ctx.capture.setLive(liveName, true);
    try {
      if (!me.stop) await (kind === 'rtl' ? runRtl(me) : kind === 'file' ? runFile(me) : runEspSdr(me));
    } catch (e) {
      const m = ctx.errMsg(e);
      say(m);
      if (kind === 'espsdr' && /did not answer SYNC/.test(m)) setNoSdr(true);
      else ctx.toast(m, 'error');
    } finally {
      if (kind !== 'file') ctx.capture.setLive(liveName, false);
      tapeWish.current = null;
      if (looks.current) { looks.current.fail(new Error('The radio stopped.')); looks.current = null; }
      await Promise.all([endTape(desk.tape), endSoundTape()]);
      if (run.current === me) { run.current = null; setStarting(false); setRunning(false); }
      ended();
    }
  };
  const stop = () => { if (run.current) run.current.stop = true; };
  // ESPARGOS' flasher (Web Serial, USB-Serial/JTAG or a 2 MBaud UART) in a new tab, with the port free for it.
  const openFlasher = async () => {
    try { await device.closeLink(); } catch (_) { /* already closed */ }
    window.top.open(SDR_FLASHER, '_blank', 'noopener,noreferrer');
  };

  // ── Recordings ──────────────────────────────────────────────────────────────────────────
  const refresh = () => { try { setList(RD.listRecordings(ctx)); } catch (_) { setList([]); } };
  useEffect(() => { if (source === 'file') refresh(); }, [source, active]);
  const forget = () => { if (analysis.current) analysis.current.cancelled = true; setReport(null); setSelected(null); plot.marks = []; };
  const play = (r) => {
    stop(); forget();
    player.current = new RD.Player(r);
    setSource('file'); setRec(r); setRadioInfo(null); setPanel(null);
    if (listen && !(Math.abs(listen.hz - r.hz) < r.fs / 2)) stopListening();
    plot.set(r.hz, r.fs);
    start('file');
  };
  const openPath = async (path, more) => {
    setBusy('Opening…'); setAsk(null);
    try { play(await RD.openFile(ctx, path, more)); } catch (e) {
      if (e && e.needs) { if (source !== 'file') { stop(); setSource('file'); plot.set(0, 0); } setAsk({ path, name: path.slice(path.lastIndexOf('/') + 1), ...(e.guess || {}) }); } else ctx.toast(`Couldn’t open it: ${ctx.errMsg(e)}`, 'error');
    } finally { setBusy(''); }
  };
  const openDialog = async () => {
    const p = await ctx.platform.host.showFileDialog({ title: 'Open a Recording', message: 'I/Q samples from a radio', start: ctx.HOME, extensions: ctx.load('recording').FILE_TYPES, typeLabel: 'Radio recordings', anchor: ctx.anchor() });
    if (p) openPath(p);
  };
  const openExample = async (id) => {
    const e = ctx.load('signals').EXAMPLES.find((x) => x.id === id);
    if (e.tries === 'listen') { try { openSpeaker(); } catch (_) { /* Listen says why */ } } // while the click counts as one
    setBusy('Making it…'); setAsk(null);
    try {
      const r = await ctx.load('signals').make(id);
      r.example = id;
      play(r);
      if (e.tries === 'listen') listenTo({ hz: r.hz, mode: 'wfm' });
      else if (e.tries === 'tv') openTv(true);
      else analyse(r);
    } catch (err) { ctx.toast(ctx.errMsg(err), 'error'); } finally { setBusy(''); }
  };
  const removeOne = async (r) => {
    if (!ctx.win.confirm(`Delete the recording “${r.name}”?`)) return;
    try {
      if (rec && rec.path === r.path) { stop(); setRec(null); player.current = null; forget(); }
      await RD.removeRecording(ctx, r.path);
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
    refresh();
  };
  const togglePlay = () => {
    const p = player.current;
    if (!run.current) { start('file'); return; }
    p.paused = !p.paused; setPlaying(!p.paused);
  };
  // Files opened from outside (Files' Open with, or the app opened on one) come here.
  const opener = useRef(null);
  opener.current = openPath;
  useEffect(() => {
    const box = ctx.radioInbox, take = (p) => opener.current(p);
    box.takers.set(device.id, take);
    if (box.path) { const p = box.path; box.path = null; take(p); }
    return () => { if (box.takers.get(device.id) === take) box.takers.delete(device.id); };
  }, []);

  // ── Record ──────────────────────────────────────────────────────────────────────────────
  // The file begins with the first block after the click: only that knows its rate and frequency.
  const openTape = (b, me) => {
    const wish = tapeWish.current;
    if (wish.opening) return;
    wish.opening = true;
    RD.Tape.begin(ctx, { format: desk.ring.format, fs: b.fs, hz: b.hz, hw: me.hw }).then((t) => {
      if (tapeWish.current !== wish || run.current !== me) { t.sink.abort(); return; }
      desk.tape = t; bump((v) => v + 1);
    }, (e) => { if (tapeWish.current === wish) tapeWish.current = null; ctx.toast(`Couldn’t record: ${ctx.errMsg(e)}`, 'error'); bump((v) => v + 1); });
  };
  const place = (r) => (r.folder.startsWith('/mnt/objects/') ? `Object Storage › ${r.folder.slice(13)}` : r.folder);
  const endTape = async (t, why = '') => {
    tapeWish.current = null; if (desk.tape === t) desk.tape = null;
    if (!t) return;
    try { const r = await t.finish(); say(`Saved ${r.path}`); ctx.toast(`${why}Saved ${t.pieces > 1 && r.seconds / t.pieces < 0.01 ? `${t.pieces} snapshots, ${UI.timeText(r.seconds)} in all` : UI.timeText(r.seconds)} (${UI.sizeText(r.bytes)}) in ${place(r)}. It’s under Recording.${r.lost ? ` ${shareText(r.lost).replace(/^l/, 'L')} of it was lost on the way and is silent.` : ''}`); } catch (e) { ctx.toast(`Couldn’t save the recording: ${ctx.errMsg(e)}`, 'error'); }
    refresh(); bump((v) => v + 1);
  };
  desk.onEnd = (t) => endTape(t, t.sink.failed ? '' : t.full ? 'There’s no more room. ' : 'The sample rate changed. ');
  const record = () => {
    if (desk.tape || tapeWish.current) { endTape(desk.tape); bump((v) => v + 1); return; }
    tapeWish.current = {};
    if (!run.current) start(); else bump((v) => v + 1);
  };

  // ── Listen ──────────────────────────────────────────────────────────────────────────────
  const openSpeaker = () => { if (!desk.speaker) desk.speaker = new RD.Speaker(ctx.win, volume); else desk.speaker.ac.resume().catch(() => {}); };
  const listenTo = async (at = {}) => {
    try { openSpeaker(); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); return; }
    if (!run.current) start(at.kind);
    // Without a frequency: the strongest signal, once a few frames have shown it.
    if (!at.hz) for (let i = 0; i < 80 && run.current && plot.count < 8; i++) await ctx.sleep(50);
    const mode = at.mode || M.modeAt(at.hz || plot.center), hz = at.hz || plot.strongest(M.MODES[mode].width) || plot.center;
    if (!desk.speaker) return; // closed meanwhile
    setListen({ hz: mode === 'wfm' ? Math.round(hz / 5e4) * 5e4 : Math.round(hz), mode, width: at.width || null, squelch: null });
  };
  const endSoundTape = async () => {
    const t = desk.soundTape;
    desk.soundTape = null;
    if (!t) return;
    try { const r = await t.finish(); say(`Saved ${r.path}`); ctx.toast(`Saved ${UI.timeText(r.seconds)} of sound in ${place(r)}`); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const stopListening = () => { endSoundTape(); desk.rx = null; if (desk.speaker) desk.speaker.close(); desk.speaker = null; setListen(null); };
  useEffect(() => {
    desk.listen = listen ? { ...listen, deemphasis } : null;
    const w = listen ? listen.width || M.MODES[listen.mode].width : 0;
    plot.listen = listen ? { hz: listen.hz, from: listen.hz - (listen.mode === 'usb' ? 0 : listen.mode === 'lsb' ? w : w / 2), to: listen.hz + (listen.mode === 'lsb' ? 0 : listen.mode === 'usb' ? w : w / 2) } : null;
    plot.request();
  }, [listen, deemphasis]);
  useEffect(() => { if (desk.speaker) desk.speaker.volume = volume; }, [volume]);

  // ── TV ──────────────────────────────────────────────────────────────────────────────────
  const openTv = (keepRun) => {
    if (panel === 'tv' && !keepRun) { setPanel(null); return; }
    setPanel('tv');
    if (source === 'rtl' && !keepRun) { if (rate < 2e6) setRate(2.4e6); if (!run.current) start(); }
  };
  const tvWhy = source === 'espsdr' ? 'An ESP32 can’t receive TV: its radio hears about 1.85 to 2.7 GHz (a C5 also 5 GHz), and TV channels lie between 47 and 862 MHz. It takes an RTL-SDR dongle near an analogue TV signal, or a recording of one.'
    : source === 'file' ? (!rec ? 'Open a recording first.' : rec.fs < 1.5e6 ? `This recording is ${rateText(rec.fs)}: too narrow for a TV picture, which needs 1.5 MS/s or more.` : rec.seconds / rec.segments.length < 0.05 ? 'This recording is in pieces too short for a TV picture.' : '') : '';
  useEffect(() => { desk.tv = panel === 'tv' && !tvWhy ? tv : null; if (!desk.tv) desk.screen = null; }, [panel, tv, tvWhy]);
  const channels = useMemo(() => Object.entries(ctx.load('tv').CHANNELS).flatMap(([k, c]) => c.list.map(([n, f]) => ({ id: `${k}|${n}`, f, sound: c.sound }))), []);
  const tunedTo = source === 'rtl' ? channels.filter((c) => Math.abs(c.f + TV_ABOVE - mhz) < 0.005) : [], channel = tunedTo.find((c) => c.id === tvPick) || tunedTo[0] || null;
  const pickChannel = (id) => {
    const c = channels.find((x) => x.id === id);
    if (!c) return;
    setTvPick(id); setRate(2.4e6); setMhz(+(c.f + TV_ABOVE).toFixed(3));
    if (!run.current) start();
  };

  // ── Analyse ─────────────────────────────────────────────────────────────────────────────
  // A recording as a whole; the last seconds of a stream; or, from an ESP's snapshots, two looks around.
  const samples = async (job, step) => {
    if (source === 'file' || job.rec) return [job.rec || rec];
    if (!run.current) start();
    if (source === 'espsdr') {
      const until = Date.now() + 20000;
      while (!job.cancelled && run.current && !run.current.mode && Date.now() < until) await ctx.sleep(50); // it's opening
      if (!run.current || !run.current.mode) throw new Error('The radio didn’t start.');
      if (run.current.mode === 'snapshots') return new Promise((done, fail) => { looks.current = { job, step: (v) => step(v * 0.5, 'Taking snapshots'), done, fail }; });
    }
    while (!job.cancelled && run.current && desk.ring.seconds < WATCH * 0.98) { step((desk.ring.seconds / WATCH) * 0.5, 'Listening'); await ctx.sleep(100); }
    const r = desk.ring.recording(`The last ${WATCH} seconds`);
    if (!r) throw new Error('The radio didn’t start.');
    return [r];
  };
  const analyse = async (which) => {
    setPanel('analyse');
    if (analysis.current && !analysis.current.cancelled) return;
    const job = { cancelled: false, rec: which || null }, A = ctx.load('analyse');
    let shown = 0;
    const step = (v, text) => { if (analysis.current === job && Date.now() - shown > 90) { shown = Date.now(); setAnalysing({ v, text }); } };
    analysis.current = job;
    setReport(null); setSelected(null); plot.marks = []; plot.request();
    setAnalysing({ v: 0, text: 'Listening' });
    try {
      const recs = await samples(job, step);
      if (job.cancelled) return;
      const from = source === 'file' || job.rec ? 0 : 0.5, r = await A.analyse(recs, { onProgress: (v, text) => step(from + v * (1 - from), text), cancelled: () => job.cancelled });
      if (job.cancelled) return;
      r.example = !!(recs[0] && recs[0].example); r.from = recs[0].name;
      setReport(r);
      plot.marks = r.signals.map((s) => ({ id: s.id, hz: s.hz, width: s.width })); plot.request();
    } catch (e) { if (!(e && e.cancelled)) ctx.toast(ctx.errMsg(e), 'error'); } finally { if (analysis.current === job) { analysis.current = null; setAnalysing(null); } }
  };
  const stopAnalyse = () => { if (analysis.current) analysis.current.cancelled = true; analysis.current = null; setAnalysing(null); };
  const select = (id) => { setSelected(id); plot.selected = id; plot.request(); };
  const closePanel = () => { setPanel(null); stopAnalyse(); select(null); plot.marks = []; plot.request(); };
  const addFound = () => {
    for (const r of report.records) { r.source = report.example ? 'Example' : `Analysed: ${report.from}`; if (report.example) r.noInventory = true; ctx.capture.add(r); }
    setReport({ ...report, added: true });
    ctx.toast(`${report.records.length.toLocaleString()} packets added to Packets`);
  };
  const copyReport = async () => { try { await (ctx.win.navigator.clipboard || navigator.clipboard).writeText(ctx.load('analyse').toText(report)); ctx.toast('The report is copied'); } catch (e) { ctx.toast(`Couldn't copy: ${ctx.errMsg(e)}`, 'error'); } };

  // ── The controls ────────────────────────────────────────────────────────────────────────
  const presets = source === 'rtl' ? RTL_PRESETS : ESP_PRESETS;
  const espInfo = radioInfo && radioInfo.kind === 'ESP-SDR' ? radioInfo : null, espGain = espInfo ? espInfo.gain : null;
  const rates = source === 'rtl' ? RTL_RATES : espInfo ? espInfo.rates : [4e6, 8e6, 10666667, 20e6, 40e6, 80e6];
  const canStream = !espInfo || espInfo.continuous;
  const radioRuns = (running || starting) && source !== 'file';
  const switchSource = (s) => {
    if (radioRuns || s === source) return;
    stop(); forget(); setPanel(null);
    if (listen) stopListening();
    setSource(s); setRadioInfo(null); setGain(null);
    if (s === 'file') { plot.set(rec ? rec.hz : 0, rec ? rec.fs : 0); return; }
    const st = ctx.readState().radio || {};
    const m = s === 'rtl' ? st.rtlMhz || 1090 : espStartMhz(st), r = s === 'rtl' ? st.rtlRate || 2e6 : st.espRate || 8e6;
    setMhz(m); setRate(r);
    plot.set(m * MHZ, r); // the axes follow at once (the first frame would set them anyway)
  };
  const applyPreset = (i) => {
    const p = presets[i];
    if (!p) return;
    setMhz(p.mhz); setRate(p.rate);
    if (p.gain !== undefined) setGain(p.gain);
  };
  const commitMhz = () => {
    const f = Number(String(mhzText).replace(',', '.'));
    const range = source === 'rtl' ? { min: 24, max: 1766 } : espInfo ? espInfo.range : { min: 2300, max: 2600 };
    if (!Number.isFinite(f) || f < range.min || f > range.max) { ctx.toast(`Give a frequency from ${range.min} to ${range.max} MHz.`, 'error'); setMhzText(String(mhz)); return; }
    setMhz(Math.round(f * 1000) / 1000);
  };
  // Hover, and a click: it moves what is being heard, else it tunes there.
  const pointer = (e) => { const h = plot.at(e.clientX); setHover(h && { ...h, band: ctx.load('dsp').describe(h.hz) }); return h; };
  const click = (e) => {
    const h = pointer(e);
    if (!h) return;
    if (listen) { const near = listen.mode === 'wfm' ? Math.round(h.hz / 5e4) * 5e4 : Math.round(plot.nearest(h.hz, plot.span / 100)); setListen({ ...listen, hz: near }); return; }
    if (source === 'file') return;
    const stepMhz = source === 'rtl' ? 0.01 : isStream(rate) ? 0.001 : (espInfo && espInfo.range.step) || 1;
    setMhz(+(Math.round(h.hz / MHZ / stepMhz) * stepMhz).toFixed(3));
  };

  const presetIndex = presets.findIndex((p) => p.mhz === mhz && p.rate === rate);
  const now = source === 'file' ? { fs: rec ? rec.fs : 0, hz: rec ? rec.hz : 0 } : { fs: rate, hz: mhz * MHZ };
  const given = espInfo && !isStream(rate) ? SDR.pickRate(espInfo.rates, rate) : rate;
  const inPieces = source === 'file' ? !!rec && rec.seconds / rec.segments.length < 0.01 : source === 'espsdr' && !isStream(rate);
  const silent = !listen || !inPieces ? null : source === 'file' ? 'This recording is made of snapshots with gaps between them, so there is no sound in it.'
    : <>Snapshots have gaps between them, so there is no sound in them. {espInfo && espInfo.continuous ? <button className="ew-link" data-action="go-continuous" onClick={() => setRate(250e3)}>Receive without gaps</button> : 'An ESP32-S3 on its own USB port can send without gaps.'}</>;
  const canStart = source === 'rtl' || (source === 'espsdr' && !!device.port), usable = source === 'file' ? !!rec : canStart || radioRuns;
  const taping = !!(desk.tape || tapeWish.current);
  plot.empty = source === 'file' ? (rec ? '' : 'Open a recording, or pick an example.') : 'Start a radio to see its spectrum.';
  return (
    <div className="ew-split">
      <div className="ew-side">
        <div className="ew-section">
          <header>Radio</header>
          <div className="ew-seg small">
            <button className={source === 'espsdr' ? 'on' : ''} data-source="espsdr" onClick={() => switchSource('espsdr')} disabled={radioRuns}>ESP-SDR</button>
            <button className={source === 'rtl' ? 'on' : ''} data-source="rtl" onClick={() => switchSource('rtl')} disabled={radioRuns}>RTL-SDR</button>
            <button className={source === 'file' ? 'on' : ''} data-source="file" onClick={() => switchSource('file')} disabled={radioRuns}>Recording</button>
          </div>
          <p className="ew-muted">{source === 'espsdr'
            ? 'An ESP32 running the esp-sdr firmware, on the serial port chosen above: its Wi-Fi radio captures I/Q snapshots near 2.4 GHz (5 GHz on a C5).'
            : source === 'rtl' ? 'An RTL2832U dongle over WebUSB, 24 to 1766 MHz. Start asks the browser for it.'
              : 'What a radio received, from a file: SigMF, .cu8, .cs8, .cs16, .cf32 or an I/Q WAV. It plays at its own pace, and everything works on it as on a radio.'}</p>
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
              <span>Device</span><b>{espInfo ? `ESP-SDR on an ${espInfo.chip}` : 'RTL-SDR'}</b>
              {radioInfo.version ? <><span>Firmware</span><b>{radioInfo.version}</b></> : null}
              {radioInfo.transport ? <><span>Link</span><b>{radioInfo.transport.kind === 'USB' ? 'USB' : `UART ${radioInfo.transport.baud.toLocaleString()} baud`}</b></> : null}
              {radioInfo.burst ? <><span>Snapshot</span><b>{`${radioInfo.burst.toLocaleString()} samples`}</b></> : null}
              {radioInfo.continuous ? <><span>Without gaps</span><b>up to 250 kS/s</b></> : null}
            </div>
          ) : null}
          {source === 'file' ? (
            <UI.Recordings rec={rec} busy={busy} list={list} onOpen={openDialog} onChange={() => setAsk({ path: rec.path, name: rec.name, fs: rec.fs, hz: rec.hz, format: rec.format })} onExample={openExample} onPath={openPath} onDelete={removeOne}
                ask={ask ? <UI.AskForm ask={ask} onCancel={() => setAsk(null)} onDone={(more) => openPath(ask.path, more)} /> : null} />
          ) : (
            <div className="ew-row">
              {running ? <button className="ew-btn live" data-action="stop-radio" onClick={stop}><span className="ms">stop</span>Stop</button>
                : <button className="ew-btn primary" data-action="start-radio" onClick={() => start()} disabled={starting || !canStart}><span className="ms">play_arrow</span>{starting ? 'Starting…' : 'Start'}</button>}
              {source === 'espsdr' && !device.port ? <span className="ew-muted">Choose the ESP32’s port first.</span> : null}
            </div>
          )}
        </div>
        {source !== 'file' ? (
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
                  {source === 'rtl' ? RTL_RATES.map((r) => <option key={r} value={r}>{rateText(r)}</option>) : (
                    <>
                      <optgroup label="Snapshots, with gaps">{(rates.includes(rate) || isStream(rate) ? rates : rates.concat(rate)).map((r) => <option key={r} value={r}>{rateText(r)}</option>)}</optgroup>
                      {canStream || isStream(rate) ? <optgroup label="Continuous (ESP32-S3 on USB)">{SDR.STREAM_RATES.map((r) => <option key={r} value={r}>{rateText(r)}</option>)}</optgroup> : null}
                    </>
                  )}
                </select>
              </label>
            </div>
            {source === 'espsdr' && espInfo && given !== rate
              ? <p className="ew-muted" data-role="rate-note">{`This firmware doesn’t offer ${rateText(rate)}, so it captures at ${rateText(given)}.`}</p>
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
                  {gain != null ? <span className="mono">{gain}</span> : running && steady != null ? <span className="ew-muted" data-role="steady-gain" title="The radio’s own gain control is made for Wi-Fi: it breaks up strong Bluetooth packets. So up to 16 MS/s the gain stays put, except on a Wi-Fi channel.">{`fixed at ${steady} here`}</span> : null}
                </div>
              )}
            </label>
          </div>
        ) : null}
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
          <label className="ew-check"><input type="checkbox" checked={decode} onChange={(e) => setDecode(e.target.checked)} data-role="decode" />{now.fs ? ctx.load('live').decoderFor({ fs: source === 'espsdr' ? given : now.fs, hz: now.hz }) : 'What the recording holds'}</label>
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
              <div key={h.key} className="ew-heard-row">
                <span className={`ew-badge ${h.kind}`}>{KINDS[h.kind]}</span>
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
      <div className="ew-main ew-radio-main">
        <div className="ew-status-bar">
          <span className="ew-status-text" data-status="radio" title={running && (stats.lost || stats.errors) ? LOSS : undefined}>{running ? `${plot.center ? freqText(plot.center) : 'Frequency not known'} · ${rateText(plot.span)} wide · ${stats.fps.toFixed(1)} frames/s${stats.errors ? ` · ${stats.errors} snapshot${stats.errors === 1 ? '' : 's'} taken again` : ''}${stats.lost ? ` · ${shareText(stats.lost)} lost` : ''}` : 'Stopped'}</span>
          {hover ? <span className="mono ew-readout" data-role="readout">{`${freqText(hover.hz)}${hover.db != null ? ` · ${hover.db.toFixed(1)} dBFS` : ''}${hover.band ? ` · ${hover.band}` : ''}`}</span>
            : listen || source !== 'file' ? <span className="ew-muted ew-tip">{listen ? 'Click a signal to hear it.' : 'Click the spectrum to tune there.'}</span> : null}
          {peakHold ? <button className="ew-btn small" onClick={() => { plot.peak = null; plot.request(); }}>Reset peak</button> : null}
          <div className="ew-radio-tools">
            <button className={`ew-btn small${listen ? ' on' : ''}`} data-action="listen" aria-pressed={!!listen} disabled={!usable} title="Hear a signal: FM, AM, sideband" onClick={() => (listen ? stopListening() : listenTo())}><span className="ms">headphones</span><span className="lbl">Listen</span></button>
            <button className={`ew-btn small${panel === 'tv' ? ' on' : ''}`} data-action="tv" aria-pressed={panel === 'tv'} title="Show an analogue TV channel’s picture" onClick={() => openTv()}><span className="ms">tv</span><span className="lbl">TV</span></button>
            <button className={`ew-btn small${panel === 'analyse' ? ' on' : ''}`} data-action="analyse" aria-pressed={panel === 'analyse'} disabled={!usable} title="Find the signals and try the known protocols on them" onClick={() => (panel === 'analyse' ? closePanel() : analyse())}><span className="ms">manage_search</span><span className="lbl">Analyse</span></button>
            <button className={`ew-btn small${taping ? ' live' : ''}`} data-action="record" aria-pressed={taping} disabled={!usable || source === 'file'} title={source === 'file' ? 'This is a recording already' : taping ? 'Stop and save the recording' : 'Record what the radio receives, to play and analyse later'} onClick={record}><span className="ms">{taping ? 'stop' : 'fiber_manual_record'}</span><span className={taping ? 'mono' : 'lbl'} data-status="tape">{taping ? (tick.tape ? `${UI.timeText(tick.tape.seconds)} · ${UI.sizeText(tick.tape.bytes)}` : '…') : 'Record'}</span></button>
          </div>
        </div>
        {source === 'file' && rec && player.current ? <UI.Transport player={player.current} playing={playing} seconds={tick.at} onToggle={togglePlay} onSeek={(at) => { player.current.seek(at); setTick((t) => ({ ...t, at })); }} /> : null}
        {listen ? <UI.ListenBar listen={listen} onChange={(p) => setListen((l) => ({ ...l, ...p }))} sound={tick.sound} volume={volume} onVolume={setVolume} deemphasis={deemphasis} onDeemphasis={setDeemphasis} silent={silent}
          taping={tick.soundTape} onTape={() => { if (desk.soundTape) endSoundTape(); else if (running) desk.soundTape = new RD.SoundTape(ctx, listen.hz); }}
          onTuneThere={source === 'file' ? null : () => setMhz(+((listen.hz / MHZ) - (source === 'rtl' ? 0.3 : 0)).toFixed(3))} onClose={stopListening} /> : null}
        <div className={`ew-plot${source === 'file' && !listen ? ' still' : ''}`} onMouseMove={pointer} onMouseLeave={() => setHover(null)} onClick={click}>
          <canvas ref={specRef} className="ew-spectrum" data-role="spectrum" />
          <canvas ref={fallRef} className="ew-waterfall" data-role="waterfall" />
          {hover ? <div className="ew-crosshair" style={{ left: hover.x }} /> : null}
        </div>
        {panel === 'analyse' ? <UI.AnalysePanel report={report} busy={analysing} selected={selected} onSelect={select} onStop={stopAnalyse} onAgain={() => analyse()} onListen={inPieces ? null : (s) => listenTo({ hz: s.listen.hz || s.hz, mode: s.listen.mode, width: s.listen.width })} onTv={() => openTv(true)} onAdd={addFound} onCopy={copyReport} onClose={closePanel} /> : null}
        {panel === 'tv' ? <UI.TvPanel ctx={ctx} desk={desk} tv={tv} onChange={(p) => setTv((t) => ({ ...t, ...p }))} running={running} why={tvWhy} hz={plot.center}
          channel={channel} onChannel={source === 'rtl' ? pickChannel : null} onExample={source === 'espsdr' && !radioRuns ? () => openExample('tv') : null}
          onSound={channel ? () => { setPanel(null); setMhz(+(channel.f + channel.sound - 0.3).toFixed(3)); listenTo({ hz: (channel.f + channel.sound) * MHZ, mode: 'wfm' }); } : null} onClose={() => setPanel(null)} /> : null}
        {log.length && !panel ? <div className="ew-radio-log" data-role="radio-log">{log.slice(-3).map((l, i) => <div key={i}>{l}</div>)}</div> : null}
      </div>
    </div>
  );
}

exports.default = RadioTab;
exports.setDeps = (load) => { exports.css = CSS + load('ui-radio-tools').css; };
const CSS = `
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
${['ble', 'adsb', 'ook', 'wifi', 'wpan', 'bt', 'ais'].map((k) => `.ew-badge.${k} { background: var(--row-${k}); color: var(--vs-text); }`).join('\n')}
.ew-radio-main { position: relative; }
.ew-flasher-link a { color: var(--accent); text-decoration: none; cursor: pointer; }
.ew-flasher-link a:hover { text-decoration: underline; }
.ew-flasher-link .ms { font-size: 13px; vertical-align: -2px; margin-left: 2px; }
.ew-readout { min-width: 0; font-size: 11.5px; color: var(--vs-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-tip { margin: 0; white-space: nowrap; }
.ew-plot { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; cursor: crosshair; }
.ew-plot.still { cursor: default; }
.ew-spectrum { flex: 0 0 42%; width: 100%; min-height: 0; display: block; }
.ew-waterfall { flex: 1; width: 100%; min-height: 0; display: block; border-top: 1px solid var(--vs-separator); }
.ew-crosshair { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--vs-text-3); pointer-events: none; }
.ew-radio-log { padding: 6px 14px; border-top: 1px solid var(--vs-separator); font-family: var(--mono); font-size: 10.5px; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@container (max-width: 900px) { .ew-tip { display: none; } }
`;
