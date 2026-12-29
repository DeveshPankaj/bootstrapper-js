// ESP Workbench › Radio on a real ESP32 that already runs ESP-SDR, through Chromium's own Web Serial
// (lib/web-serial-profile.mjs). Radio commands only: nothing is written to the board.
//   ESP_PORT=<port> BASE_URL=http://localhost:8090 node testing/scripts/test-esp-radio-hw.mjs [part …]
//     stream     an ESP32-S3 on its own USB port, without gaps: every rate at its true pace, tuning
//                while it runs, sound, a recording, that recording played
//     snapshots  the three Bluetooth advertising channels and Wi-Fi decoded live, a recording
//     analyse    Analyse on what is in the air: two looks, what it found, how long it took
//     sender     only with SENDER_PORT=<port>: a second board, running MicroPython, sends numbered packets
//                (send-test-signals.py). How many of those that were whole in a snapshot were read, on
//                each advertising channel and at five Wi-Fi speeds; Analyse names it; Listen hears its
//                rhythm. Or only some of it: sender-ble, sender-wifi, sender-tools
// Chrome on a Mac loses a few bytes on the way (espsdr.js says why): how many is shown, and up to 5 % is
// let pass, as long as time runs on. HEADED=1 opens a window, as in real use, where it loses less. To
// tell a lossy browser from a lossy board: probe-espsdr-stream.py reads the same stream without one.
// One board, so the parts run one after the other; without a part, all of them (about two minutes, four with
// a sender).
// What was heard belongs to other people: only kinds and counts are printed. The recordings and the
// full reports go to testing/.cache/radio-hw/ (git-ignored), for debug-radio-file.mjs.
// Screenshots (git-ignored): testing/screenshots/esp-workbench-hw/radio-*.png
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { usbSerialPorts, inUse, openWithPorts } from './lib/web-serial-profile.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, ''), PORT = process.env.ESP_PORT;
const OUT = 'testing/screenshots/esp-workbench-hw', KEEP = 'testing/.cache/radio-hw', RADIO = '/mnt/objects/radio';
if (!PORT) { console.error("Set ESP_PORT to the board's serial port."); process.exit(2); }
const port = usbSerialPorts().find((p) => p.path === PORT);
if (!port) { console.error(`${PORT} isn't a USB serial port that's plugged in.`); process.exit(2); }
// It may be open in the user's own browser: leave it alone then.
if (inUse(PORT)) { console.error(`${PORT} is in use:\n${inUse(PORT)}`); process.exit(3); }
mkdirSync(OUT, { recursive: true }); mkdirSync(KEEP, { recursive: true });
const wanted = process.argv.slice(2), does = (part) => !wanted.length || wanted.includes(part);

// The second board, as a sender. In use elsewhere: leave it alone too.
const SENDER = process.env.SENDER_PORT;
if (SENDER && inUse(SENDER)) { console.error(`${SENDER} is in use:\n${inUse(SENDER)}`); process.exit(3); }
// → { said, sending: a promise of true once the first packet is out, done, stop() }
const sender = (args) => {
  const p = spawn('.venv/bin/python', ['testing/scripts/send-test-signals.py', SENDER, ...args.map(String)]), tx = { said: '', stop: () => p.kill('SIGTERM') };
  tx.done = new Promise((r) => p.on('close', r));
  tx.sending = Promise.race([tx.done.then(() => false), new Promise((r) => { const got = (d) => { tx.said += d; if (/sending/.test(tx.said)) r(true); }; p.stdout.on('data', got); p.stderr.on('data', got); })]);
  return tx;
};

let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) { const v = await fn().catch(() => null); if (v) return v; }
  return null;
};
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`); return ok; };
const percent = (v) => `${(v * 100).toFixed(2)} %`;
const info = (name, detail) => console.log(`INFO  ${name}  — ${String(detail).replace(/\s+/g, ' ').slice(0, 400)}`);

const t = await openWithPorts(BASE, [port], { headless: !process.env.HEADED }), { page, errors } = t;
page.on('dialog', (d) => d.accept().catch(() => {}));
let app = null;
const $ = (sel) => app.locator(sel).first(), click = (sel) => $(sel).click({ force: true, timeout: 8000 }), count = (sel) => app.locator(sel).count();
const text = (sel) => $(sel).textContent({ timeout: 1500 }).catch(() => '');
const shot = async (name) => { await sleep(350); await page.screenshot({ path: `${OUT}/radio-${name}.png` }); };
const rate = (hz) => $('[data-role=rate]').selectOption(String(hz)), preset = (label) => $('[data-role=preset]').selectOption({ label });
const center = async (mhz) => { await $('[data-role=center]').fill(String(mhz)); await $('[data-role=center]').press('Enter'); };
const seen = () => app.evaluate(() => ({ ...window.__seen, now: performance.now() }));
const packets = () => app.evaluate(() => window.__espWorkbench.ctx.capture.list.length);
const running = () => count('[data-action=stop-radio]');
const stop = async () => { if (await running()) { await click('[data-action=stop-radio]'); await until(async () => (await count('[data-action=start-radio]:not([disabled])')) > 0, 8000); } };
const start = async () => { await click('[data-action=start-radio]'); return until(async () => (await running()) && /ESP-SDR on an ESP32/.test(await text('[data-role=radio-info]')), 15000); };
const list = () => page.evaluate((d) => { const fs = window.platform.host.getFS(); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.sigmf-meta')) : []; }, RADIO);
// Records for `seconds`; → { path, meta, bytes, ms } (ms: between the clicks, by the page's clock).
const record = async (seconds) => {
  const before = await list();
  await click('[data-action=record]');
  if (!(await until(async () => app.evaluate(() => !!(window.__desk && window.__desk.tape)), 6000))) return null;
  const t0 = (await seen()).now;
  await sleep(seconds * 1000);
  const ms = (await seen()).now - t0;
  await click('[data-action=record]');
  const name = await until(async () => (await list()).find((f) => !before.includes(f)), 10000);
  if (!name) return null;
  const r = await page.evaluate(async (p) => { const fs = window.platform.host.getFS(), meta = JSON.parse(await (await fs.openAsBlob(p)).text()); return { meta, bytes: (await fs.openAsBlob(p.replace(/meta$/, 'data'))).size }; }, `${RADIO}/${name}`);
  return { path: `${RADIO}/${name}`, name: name.replace(/\.sigmf-meta$/, ''), ms, ...r };
};
// A copy outside the browser, whose profile is thrown away.
const keepFile = async (r, as) => {
  const b64 = await page.evaluate(async (p) => { const b = new Uint8Array(await (await window.platform.host.getFS().openAsBlob(p)).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }, r.path.replace(/meta$/, 'data'));
  writeFileSync(`${KEEP}/${as}.sigmf-data`, Buffer.from(b64, 'base64')); writeFileSync(`${KEEP}/${as}.sigmf-meta`, JSON.stringify(r.meta));
};

try {
  await page.goto(`${BASE}/`);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
  if (!(await ensureApp(page, 'esp-workbench', 'ui.esp-workbench'))) throw new Error('the app did not install');
  await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
  app = await until(async () => { for (const f of page.frames()) if (await f.locator('.ew-app').count().catch(() => 0)) return f; return null; }, 20000);
  if (!app) throw new Error('the window did not open');
  await page.evaluate(() => { const h = [...document.querySelectorAll('.window')].pop().querySelector('.window-header'); if (h) h.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  check('the window finds the allowed port by itself', await until(async () => /Espressif|USB/.test(await text('.ew-device')), 8000), await text('.ew-device'));
  // Counts what reaches the app, by the page's own clock, and keeps hold of the desk.
  await app.evaluate(() => {
    const D = window.__espWorkbench.load('radio').Desk, feed = D.prototype.feed, zero = () => ({ blocks: 0, n: 0, gaps: 0, missing: 0, first: 0, last: 0, firstN: 0, fs: 0, hz: 0, sum: 0, late: 0, captures: 0, capture: 0 });
    const E = window.__espWorkbench.load('espsdr').EspSdr.prototype, capture = E.capture;
    E.capture = async function (...a) { const t0 = performance.now(); try { return await capture.apply(this, a); } finally { window.__seen.captures++; window.__seen.capture += performance.now() - t0; } };
    window.__seen = zero(); window.__reset = () => { window.__seen = zero(); };
    D.prototype.feed = function (b) {
      const s = window.__seen, now = performance.now(), n = b.iq.length >> 1;
      window.__desk = this;
      if (!s.blocks) { s.first = now; s.firstN = n; } else s.late = Math.max(s.late, now - s.last);
      s.blocks++; s.n += n; s.last = now; s.fs = b.fs; s.hz = b.hz; if (b.gap) s.gaps++; if (b.missing > 0) s.missing += b.missing;
      return feed.call(this, b);
    };
  });
  await click('[data-tab=radio]');
  await click('[data-source=espsdr]');

  if (does('stream')) {
    console.log('\n── stream ──');
    await center(2437.25); await rate(250000);
    check('ESP-SDR starts on the real board', await start(), `${await text('[data-role=radio-info]')} ${await text('[data-role=radio-log]')}`);
    if (!check('the S3 offers the stream without gaps', /Without gaps\s*up to 250/.test(await text('[data-role=radio-info]')), await text('[data-role=radio-info]'))) throw new Error('no stream on this board');
    for (const fs of [250000, 125000, 62500, 31250, 15625]) {
      await rate(fs);
      await until(async () => (await seen()).fs === fs, 6000);
      await sleep(400); await app.evaluate(() => window.__reset());
      await sleep(4000);
      const s = await seen(), got = (s.n - s.firstN) / ((s.last - s.first) / 1000);
      check(`${fs / 1000} kS/s: the true pace, in one piece`, s.fs === fs && s.gaps === 0 && s.missing < s.n * 0.05 && Math.abs(got / fs - 1) < 0.03, `${(got / 1000).toFixed(2)} kS/s, ${percent(s.missing / s.n)} lost, ${s.blocks} blocks, longest wait ${Math.round(s.late)} ms`);
    }
    // Tuning while it runs.
    await rate(250000); await until(async () => (await seen()).fs === 250000, 6000);
    const t0 = (await seen()).now;
    await center(2402.1);
    const moved = await until(async () => { const s = await seen(); return s.hz === 2402.1e6 ? s : null; }, 6000);
    check('tuning while it runs', moved, moved ? `on 2402.1 MHz after ${Math.round(moved.now - t0)} ms` : JSON.stringify(await seen()));
    // Sound.
    await app.evaluate(() => window.__reset());
    await click('[data-action=listen]');
    const heard = await until(async () => app.evaluate(() => { const d = window.__desk, s = d && d.speaker; return s && s.playing && s.frames > 24000 ? { frames: s.frames, at: performance.now(), breaks: s.breaks, dropped: s.dropped } : null; }), 10000);
    if (check('Listen plays', heard, JSON.stringify(heard))) {
      const now = () => app.evaluate(() => { const s = window.__desk.speaker, r = window.__desk.rx; return { frames: s.frames, at: performance.now(), clock: s.ac.currentTime, breaks: s.breaks, dropped: s.dropped, ahead: s.ahead, level: r && r.level, mode: window.__desk.listen.mode }; });
      let from, s, pace, clock;
      for (let i = 0; i < 2; i++) {
        from = await now(); await sleep(5000); s = await now();
        const t = (s.at - from.at) / 1000;
        pace = (s.frames - from.frames) / t; clock = (s.clock - from.clock) / t;
        if (clock > 0.98) break;
        info('the computer\'s sound output stood still for a while', `its clock ran at ${clock.toFixed(2)} of the time, ${s.ahead.toFixed(2)} s ahead: measured again`);
      }
      check('the sound keeps pace and never breaks', Math.abs(pace / 48000 - 1) < 0.03 && s.breaks === from.breaks && s.dropped === from.dropped, `${Math.round(pace)} frames a second, ${s.breaks - from.breaks} breaks, ${s.ahead.toFixed(2)} s ahead, ${s.mode}, level ${s.level && s.level.toFixed(0)} dBFS`);
    }
    await shot('stream');
    // A recording, at both sample formats.
    for (const [fs, format, size] of [[250000, 'ci8', 2], [125000, 'ci16_le', 4]]) {
      await rate(fs); await until(async () => (await seen()).fs === fs, 6000); await sleep(500);
      const r = await record(8), n = r && r.bytes / size, g = r && r.meta.global;
      const lost = r ? r.meta.annotations.reduce((a, x) => a + x['core:sample_count'], 0) : 0;
      if (!check(`a recording at ${fs / 1000} kS/s is one piece, as long as it took`, r && g['core:datatype'] === format && g['core:sample_rate'] === fs && r.meta.captures.length === 1 && Math.abs(n / fs - r.ms / 1000) < 0.35, r ? `${format}, ${(n / fs).toFixed(2)} s in ${(r.ms / 1000).toFixed(2)} s, ${r.meta.captures.length} piece(s), ${percent(lost / n)} marked as lost in ${r.meta.annotations.length} places, ${g['core:hw']}` : 'no recording')) continue;
      await keepFile(r, `stream-${fs / 1000}k`);
    }
    if (await count('[data-action=close-listen]')) await click('[data-action=close-listen]');
    await stop();
    // Its frequency must not stay shifted, and the board must take snapshots again.
    await rate(16e6); await center(2437);
    await app.evaluate(() => window.__reset());
    check('after the stream, snapshots work again', (await start()) && await until(async () => { const s = await seen(); return s.fs === 16e6 && s.blocks > 5; }, 8000), JSON.stringify(await seen()));
    await stop();
    // The recording plays, and is as long as it says.
    await click('[data-source=file]');
    const row = await until(async () => (await count('[data-recording]')) >= 2, 4000);
    await app.evaluate(() => window.__reset());
    await app.locator('[data-recording]').first().click({ force: true });
    check('the recording plays', row && await until(async () => (await seen()).blocks > 20, 8000), `${await text('[data-role=recording-info]')}`);
    await shot('stream-recording');
    await click('[data-source=espsdr]').catch(() => {});
  }

  if (does('snapshots')) {
    console.log('\n── snapshots ──');
    if (await count('[data-action=play-pause][title=Pause]')) await click('[data-action=play-pause]');
    await click('[data-source=espsdr]');
    for (const label of ['BLE advertising 37', 'BLE advertising 38', 'BLE advertising 39', 'Wi-Fi channel 1', 'Wi-Fi channel 6', 'Wi-Fi channel 11']) {
      await preset(label);
      if (!(await running()) && !check('snapshots start', await start(), await text('[data-role=radio-log]'))) break;
      await sleep(600);
      const from = await packets(); await app.evaluate(() => window.__reset());
      await sleep(6000);
      const s = await seen(), list = await app.evaluate((n) => { const kinds = {}; for (const r of window.__espWorkbench.ctx.capture.list.slice(n)) { const k = `${r.proto || r.kind || '?'}${r.bad ? ' (bad sum)' : ''}`; kinds[k] = (kinds[k] || 0) + 1; } return kinds; }, from);
      info(label, `${(s.blocks / ((s.last - s.first) / 1000)).toFixed(1)} snapshots a second at ${s.fs / 1e6} MS/s, ${Math.round(s.n / s.blocks)} samples each, ${Math.round(s.capture / Math.max(1, s.captures))} ms to get one, longest wait ${Math.round(s.late)} ms, ${(/\d+ snapshots? taken again/.exec(await text('[data-status=radio]')) || ['none taken again'])[0]}; ${JSON.stringify(list)}; ${await count('[data-role=heard] .ew-heard-row')} senders heard`);
    }
    const total = await packets();
    check('something in the air was decoded', total > 0, `${total} packets`);
    await shot('snapshots');
    for (const [label, as] of [['BLE advertising 38', 'ble38'], ['Wi-Fi channel 6', 'wifi6'], ['The whole 2.4 GHz band', 'band']]) {
      await preset(label); await sleep(900);
      const r = await record(4);
      if (check(`a recording of snapshots (${label})`, r && r.meta.captures.length > 10, r ? `${r.meta.captures.length} snapshots in ${(r.ms / 1000).toFixed(1)} s, ${(r.bytes / 1e6).toFixed(1)} MB` : 'none')) await keepFile(r, as);
    }
    await stop();
  }

  if (does('analyse')) {
    console.log('\n── analyse ──');
    if (await count('[data-action=play-pause][title=Pause]')) await click('[data-action=play-pause]');
    await click('[data-source=espsdr]');
    for (const [label, as] of [['Wi-Fi channel 6', 'wifi6'], ['BLE advertising 38', 'ble38']]) {
      await preset(label);
      if (!(await running()) && !check('snapshots start', await start(), await text('[data-role=radio-log]'))) break;
      await sleep(400);
      const t0 = Date.now();
      await click('[data-action=analyse]');
      const done = await until(async () => (await count('[data-role=analyse-panel] [data-action=copy-report]')) > 0 || (await count('[data-role=no-signals]')) > 0, 60000);
      const cards = await app.evaluate(() => [...document.querySelectorAll('.ew-signal')].map((e) => ({ verdict: e.dataset.verdict, what: e.querySelector('.ew-signal-head b').textContent.replace(/:.*| from .*|\(.*/g, '').trim().slice(0, 60) })));
      check(`Analyse (${label})`, done, `${((Date.now() - t0) / 1000).toFixed(1)} s, ${cards.length} signals: ${cards.map((c) => `${c.verdict}: ${c.what}`).join('; ')}`);
      writeFileSync(`${KEEP}/report-${as}.txt`, await app.evaluate(() => document.querySelector('[data-role=analyse-panel]').innerText));
      await shot(`analyse-${as}`);
      await click('[data-action=close-analyse]');
    }
    await stop();
  }
  const sends = (part) => SENDER && (does('sender') || wanted.includes(`sender-${part}`));
  if (['ble', 'wifi', 'tools'].some(sends)) {
    console.log('\n── a known sender ──');
    if (await count('[data-action=play-pause][title=Pause]')) await click('[data-action=play-pause]');
    await click('[data-source=espsdr]');
    // Bytes on the air and what goes before them, in µs: an advert at 1 Mbit/s; ESP-NOW's header, element and sum.
    const advert = (1 + 4 + 2 + 6 + 20 + 3) * 8, frame = (mbit) => (mbit < 6 || mbit === 11 ? 192 + (54 * 8) / mbit : 20 + 4 * Math.ceil((22 + 54 * 8) / (4 * mbit)));
    // While `args` are being sent, `seconds` of listening: what was read of them, and what could have been.
    const listen = async (args, seconds) => {
      const tx = sender(args);
      if (!(await tx.sending)) return { said: tx.said };
      await app.evaluate(() => window.__reset());
      const from = await packets();
      await sleep(seconds * 1000);
      const s = await seen(), rows = await app.evaluate((n) => window.__espWorkbench.ctx.capture.list.slice(n).map((r) => {
        const b = Array.from(r.bytes || []), t = String.fromCharCode(...b), at = t.indexOf('WB-TEST'), k = at + (r.proto === 'BLE' ? 11 : 7);
        return { ours: at >= 0, near: at < 0 && /B-TE|TEST|WB-T/.test(t), bad: !!r.bad, n: at >= 0 && k + 4 <= b.length ? b[k] + b[k + 1] * 256 + b[k + 2] * 65536 : null, info: r.info, rssi: r.rssi };
      }).filter((r) => r.ours || r.near), from);
      await tx.done;
      const m = /sent (\d+) in ([\d.]+) s/.exec(tx.said);
      if (!m) return { said: tx.said };
      // A frame that the end of its snapshot cut off before its number is neither: it wasn't whole.
      return { sent: Number(m[1]), rate: m[1] / m[2], s, good: rows.filter((r) => r.ours && !r.bad && r.n != null), cut: rows.filter((r) => r.ours && !r.bad && r.n == null).length, bad: rows.filter((r) => r.bad || r.near), said: tx.said };
    };
    // Failed when so few would come about by chance less than once in 500 times, had 80 % been read.
    const chance = (k, mean) => { let p = Math.exp(-mean), sum = p; for (let i = 1; i <= k; i++) { p *= mean / i; sum += p; } return sum; };
    const judge = (name, r, us) => {
      if (!r.s) return check(name, false, r.said || 'the sender said nothing');
      const one = r.s.n / r.s.blocks / r.s.fs, could = r.rate * r.s.blocks * Math.max(0, Math.min(one, 1.05e-3) - us * 1e-6), numbers = r.good.map((x) => x.n), wrong = numbers.filter((n) => !(n >= 1 && n <= r.sent)).length;
      return check(name, r.good.length > 0 && !wrong && chance(r.good.length, 0.8 * could) > 0.002, `${r.good.length} read right of about ${could.toFixed(1)} that were whole in a snapshot, ${r.cut} cut off, ${r.bad.length} damaged, ${wrong} wrong numbers; ${r.rate.toFixed(0)} sent a second, ${r.s.blocks} snapshots of ${(one * 1e3).toFixed(2)} ms`);
    };
    if (sends('ble')) for (const n of [37, 38, 39]) {
      await preset(`BLE advertising ${n}`);
      if (!(await running()) && !check('snapshots start', await start(), await text('[data-role=radio-log]'))) break;
      await sleep(500);
      judge(`adverts on channel ${n}`, await listen(['ble', 10.5, 100], 10), advert);
    }
    if (sends('wifi')) {
      await preset('Wi-Fi channel 6');
      if (!(await running())) check('snapshots start', await start(), await text('[data-role=radio-log]'));
      await sleep(500);
      for (const mbit of [6, 24, 54]) judge(`Wi-Fi at ${mbit} Mbit/s`, await listen(['wifi', 6.5, 600, mbit, 6], 6), frame(mbit));
      await rate(16e6); await sleep(500); // longer snapshots: these frames last half a millisecond
      for (const mbit of [1, 2]) judge(`Wi-Fi at ${mbit} Mbit/s`, await listen(['wifi', 6.5, 250, mbit, 6], 6), frame(mbit));
    }
    if (sends('tools')) for (const [label, args, what] of [['BLE advertising 38', ['ble', 30, 100], /WB-TEST/], ['Wi-Fi channel 6', ['wifi', 30, 300, 6, 6], /ESP-NOW/]]) {
      await preset(label);
      if (!(await running())) check('snapshots start', await start(), await text('[data-role=radio-log]'));
      await sleep(500);
      const tx = sender(args);
      if (!(await tx.sending)) { check(`Analyse names the sender (${args[0]})`, false, tx.said); continue; }
      await click('[data-action=analyse]');
      await until(async () => (await count('[data-role=analyse-panel] [data-action=copy-report]')) > 0 || (await count('[data-role=no-signals]')) > 0, 60000);
      const report = await app.evaluate(() => document.querySelector('[data-role=analyse-panel]').innerText);
      writeFileSync(`${KEEP}/report-sender-${args[0]}.txt`, report);
      check(`Analyse names the sender (${args[0]})`, what.test(report), (report.split('\n').find((l) => what.test(l)) || 'not found').slice(0, 160));
      await shot(`sender-${args[0]}`);
      tx.stop(); await tx.done;
      await click('[data-action=close-analyse]');
    }
    // Listen, on the first advertising channel: 40 adverts a second are a rattle of 40 clicks a second.
    if (sends('tools')) {
    await center(2402); await rate(250000);
    await until(async () => (await seen()).fs === 250000, 8000);
    await click('[data-action=listen]');
    await until(async () => app.evaluate(() => { const s = window.__desk && window.__desk.speaker; return !!(s && s.playing && s.frames > 24000); }), 10000);
    await app.evaluate(() => { const S = window.__desk.speaker, push = S.push; window.__sound = []; S.push = function (l, r) { window.__sound.push(Float32Array.from(l)); return push.call(this, l, r); }; });
    const rhythm = async (args) => {
      const tx = args && sender(args);
      if (tx) await tx.sending;
      await sleep(700); await app.evaluate(() => { window.__sound = []; });
      await sleep(5000);
      // The loudness every millisecond, and how alike it is to itself one beat later.
      const e = await app.evaluate(() => { const all = [].concat(...window.__sound.map((x) => Array.from(x))), out = []; for (let i = 0; i + 48 <= all.length; i += 48) { let p = 0; for (let k = 0; k < 48; k++) p = Math.max(p, Math.abs(all[i + k])); out.push(p); } return out; });
      if (tx) await tx.done;
      const m = tx && /sent (\d+) in ([\d.]+) s/.exec(tx.said), mean = e.reduce((a, x) => a + x, 0) / e.length, v = e.reduce((a, x) => a + (x - mean) ** 2, 0);
      const like = (lag) => { let c = 0; for (let i = 0; i + lag < e.length; i++) c += (e[i] - mean) * (e[i + lag] - mean); return c / v; };
      // The first beat that's nearly as strong as the strongest: two beats later it's as alike again.
      const all = Array.from({ length: 47 }, (_, k) => like(14 + k)), top = Math.max(...all);
      const at = all.findIndex((v, k) => k > 0 && v >= 0.7 * top && v >= all[k - 1] && v >= (all[k + 1] ?? -1)), lag = 14 + (at < 0 ? all.indexOf(top) : at);
      return { beat: 1000 / lag, like: like(lag), rate: m && m[1] / m[2], ms: e.length };
    };
    const quiet = await rhythm(null), on = await rhythm(['ble', 8, 40, '--steady']);
    check('Listen hears its rhythm', on.rate && Math.abs(on.beat / on.rate - 1) < 0.08 && on.like > 2 * Math.max(0.02, quiet.like), `${on.beat.toFixed(1)} beats a second for ${on.rate && on.rate.toFixed(1)} adverts a second, alike ${on.like.toFixed(2)} (without the sender ${quiet.like.toFixed(2)})`);
    await click('[data-action=close-listen]');
    }
    await stop();
  }
  check('no page errors', !errors.length, errors.join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL  the test stopped  — ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' ') : e}`);
  await shot('stopped').catch(() => {});
} finally {
  await t.close();
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
