// ESP Workbench › Radio's tools end to end, with fake radios (testing/scripts/lib/fake-esp-devices.js):
// recording, listening, TV pictures and Analyse. Four parts, each in a browser context of its own, run
// at the same time:
//   examples  the four examples: the FM station is heard (sound in both ears, name, text, stereo), Pause,
//             seek, the sound saved as a WAV; the TV card locks and is drawn, Save picture; the remotes
//             and the 2.4 GHz band analysed (cards, marks, Listen, Copy, Add to Packets, not in Devices)
//   rtl       an RTL-SDR with an FM station and a TV channel: Listen finds the station, a click moves it;
//             Record writes exactly the samples the dongle gave (SigMF in Object Storage), plays them and
//             analyses them; Delete; a TV channel from the list; its sound
//   esp       an ESP32-C3 (snapshots only): what it can't do and why, Analyse and Record on snapshots;
//             an ESP32-S3 without gaps: the commands sent, FM heard, losses bridged, a recording;
//             an S3 on its UART port falls back to snapshots
//   files     Open… on bare samples asks for rate and frequency; a name that says them; a broken file;
//             the app opened on a recording (Files' Open with), which reuses the window
// What the app sends to the loudspeaker is caught in AudioBuffer.copyToChannel.
// Screenshots: testing/screenshots/esp-workbench/radio-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-esp-radio.mjs [part …]
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { waitForFileDialog, chooseInFileDialog } from './lib/file-dialog.mjs';
import { readPng } from './lib/png.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/esp-workbench', HOME = '/home/user1', RADIO = '/mnt/objects/radio';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

// In every frame: keeps the last second of each ear, and the contexts that play it.
const soundProbe = () => {
  try {
    const top = window.top, s = top.__sound || (top.__sound = { frames: 0, contexts: [], ear: [new Float32Array(48000), new Float32Array(48000)], pos: [0, 0] });
    if (!window.AudioBuffer || window.__probed) return;
    window.__probed = true;
    const copy = AudioBuffer.prototype.copyToChannel, AC = window.AudioContext;
    AudioBuffer.prototype.copyToChannel = function (data, ch, at) {
      if (ch < 2) { const e = s.ear[ch]; let p = s.pos[ch]; for (let i = 0; i < data.length; i++) { e[p] = data[i]; p = (p + 1) % e.length; } s.pos[ch] = p; if (!ch) s.frames += data.length; }
      return copy.call(this, data, ch, at);
    };
    window.AudioContext = class extends AC { constructor(...a) { super(...a); s.contexts.push(this); } };
  } catch (_) { /* a sandboxed frame */ }
};
// Loudness and the strongest tone (Hz) of each ear over the last `ms`.
const listenIn = (ms) => {
  const s = window.top.__sound, n = Math.round(ms * 48), of = (ch) => {
    const e = s.ear[ch], x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = e[(s.pos[ch] - n + i + e.length) % e.length];
    let sum = 0, best = 0, tone = 0;
    for (const v of x) sum += v * v;
    for (let f = 100; f < 6000; f += 20) { const w = (2 * Math.PI * f) / 48000; let c = 0, d = 0; for (let i = 0; i < n; i++) { const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n); c += x[i] * h * Math.cos(w * i); d += x[i] * h * Math.sin(w * i); } const p = c * c + d * d; if (p > best) { best = p; tone = f; } }
    return { rms: Math.sqrt(sum / n), tone, share: best / (sum * n * 0.1875 || 1) };
  };
  return { at: performance.now(), frames: s.frames, state: s.contexts.length ? s.contexts[s.contexts.length - 1].state : 'none', left: of(0), right: of(1) };
};

async function open(browser, part, { next = null, appearance = 'dark' } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addInitScript({ path: 'testing/scripts/lib/fake-esp-devices.js' });
  await context.addInitScript(soundProbe);
  const page = await context.newPage(), errors = [], dialogs = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
  await page.evaluate((a) => window.platform.host.callCommand('set-appearance-mode', a), appearance);
  const t = {
    page, errors, dialogs, part,
    check(name, ok, detail = '') { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  [${part}] ${name}${detail ? '  — ' + String(detail).replace(/\s+/g, ' ').slice(0, 320) : ''}`); return ok; },
  };
  t.check('the app installs from the registry', await ensureApp(page, 'esp-workbench', 'ui.esp-workbench'));
  t.start = async (...args) => {
    await page.evaluate((a) => window.platform.host.openWindow('ui.esp-workbench', ...a), args);
    t.app = await until(async () => { for (const f of page.frames()) if (await f.locator('.ew-app').count().catch(() => 0)) return f; return null; }, 20000);
    if (!t.app) throw new Error('the window did not open');
  };
  t.$ = (sel) => t.app.locator(sel).first();
  t.click = (sel, o = {}) => t.$(sel).click({ force: true, timeout: 8000, ...o });
  t.count = (sel) => t.app.locator(sel).count();
  t.text = (sel) => t.$(sel).textContent({ timeout: 1500 }).catch(() => '');
  t.tab = async (id) => { await t.click(`[data-tab=${id}]`); await sleep(200); };
  t.shot = async (name) => { await sleep(400); await page.screenshot({ path: `${OUT}/radio-${name}.png` }); };
  t.sound = (ms = 500) => page.evaluate(listenIn, ms);
  t.toast = () => t.text('.ew-toast');
  t.log = () => page.evaluate(() => window.__fakeEsp.log);
  t.done = async () => { t.check('no page errors', !errors.length, errors.join(' | ')); await context.close(); };
  if (next) { await t.start(); await page.evaluate((o) => { window.__fakeEsp.next = o; }, next); await t.click('[data-action=choose-device]'); await until(() => page.evaluate(() => window.__fakeEsp.devices.length === 1), 5000); }
  return t;
}

const parts = {
  async examples(browser) {
    const t = await open(browser, 'examples'), { page, check, click, text, count, tab, shot, until: _ } = { ...t, until };
    await t.start();
    await tab('radio');
    await click('[data-source=file]');
    check('Recording lists the examples', (await count('[data-example]')) === 4, await text('[data-role=examples]'));

    // ── FM ──
    await click('[data-example=fm]');
    check('the FM example plays', await until(async () => (await count('[data-role=transport] [data-action=play-pause][title=Pause]')) === 1, 20000), await text('[data-role=recording-info]'));
    check('its details: frequency, rate, length', /100\.000 MHz/.test(await text('[data-role=recording-info]')) && /250 kS\/s, 8-bit signed/.test(await text('[data-role=recording-info]')) && /8\.0 s/.test(await text('[data-role=recording-info]')), await text('[data-role=recording-info]'));
    check('Listen opens by itself, as broadcast FM', await until(async () => (await count('[data-role=listen-bar] [data-mode=wfm].on')) === 1, 5000));
    const loud = await until(async () => { const s = await t.sound(); return s.left.rms > 0.02 && s.right.rms > 0.02 ? s : null; }, 10000);
    check('sound comes out of both ears, through a running audio context', loud && loud.state === 'running', JSON.stringify(loud || await t.sound()));
    check('the station’s name and text are shown', await until(async () => /EXAMPLE\s+Made by ESP Workbench/.test(await text('[data-status=listen]')), 12000), await text('[data-status=listen]'));
    check('…and that it is stereo', /stereo/.test(await text('[data-status=listen]')));
    const level = await t.$('[data-role=level]').evaluate((e) => parseFloat(e.style.width));
    check('the level meter moves', level > 40, level);
    await shot('fm-dark');
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
    await shot('fm-light');
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

    // The sound as a file.
    await click('[data-action=record-sound]');
    await until(async () => /^stop\s*[2-9]\.\d s/.test(await text('[data-action=record-sound]')), 8000);
    await click('[data-action=record-sound]');
    const wav = await until(() => page.evaluate((d) => { const fs = window.platform.host.getFS(), f = fs.existsSync(d) && fs.readdirSync(d).find((n) => n.endsWith('.wav')); return f ? `${d}/${f}` : null; }, RADIO), 8000);
    const head = wav && await page.evaluate(async (p) => { const b = await window.platform.host.getFS().openAsBlob(p), v = new DataView(await b.slice(0, 44).arrayBuffer()), tag = (o) => String.fromCharCode(...new Uint8Array(v.buffer, o, 4)), x = new Int16Array(await b.slice(44, 44 + 384000).arrayBuffer()); let top = 0; for (const s of x) top = Math.max(top, Math.abs(s)); return { riff: tag(0), wave: tag(8), channels: v.getUint16(22, true), rate: v.getUint32(24, true), bits: v.getUint16(34, true), data: v.getUint32(40, true), size: b.size, top }; }, wav);
    check('Sound saves a 48 kHz stereo WAV with sound in it', head && head.riff === 'RIFF' && head.wave === 'WAVE' && head.channels === 2 && head.rate === 48000 && head.bits === 16 && head.data === head.size - 44 && head.size > 300000 && head.top > 2000, `${wav} ${JSON.stringify(head)}`);

    // Pause, seek.
    await click('[data-action=play-pause]');
    await sleep(400);
    const f1 = (await t.sound()).frames; await sleep(700); const f2 = (await t.sound()).frames;
    check('Pause stops the sound', f1 === f2, `${f1} → ${f2}`);
    await t.$('[data-role=seek]').evaluate((el) => { const set = Object.getOwnPropertyDescriptor(el.ownerDocument.defaultView.HTMLInputElement.prototype, 'value').set; set.call(el, '6'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); });
    check('the place can be chosen', await until(async () => /6\.0 s/.test(await text('[data-role=transport]')), 3000), await text('[data-role=transport]'));
    await click('[data-action=play-pause]');
    check('Play goes on from there', await until(async () => (await t.sound()).frames > f2 && /[67]\.\d s/.test(await text('[data-role=transport]')), 5000), await text('[data-role=transport]'));
    await click('[data-action=close-listen]');
    check('closing the bar ends the sound', await until(async () => (await t.sound()).state === 'closed', 3000), (await t.sound()).state);

    // ── TV ──
    await click('[data-example=tv]');
    check('the TV example locks onto the picture', await until(async () => (await t.$('[data-role=tv]').getAttribute('data-locked')) === 'yes', 25000), await text('[data-status=tv]'));
    check('…as 625 lines', /Locked: .*625/.test(await text('[data-status=tv]')) || await until(async () => /Locked: .*625/.test(await text('[data-status=tv]')), 3000), await text('[data-status=tv]'));
    await sleep(1500);
    const lines = await t.$('[data-role=tv]').evaluate((c) => {
      const { width: w, height: h } = c, d = c.getContext('2d').getImageData(0, 0, w, h).data, row = Math.round(h * 0.65), at = (x) => { let s = 0; const px = Math.round(x * w); for (let y = row - 4; y <= row + 4; y++) for (let k = -2; k <= 2; k++) s += d[4 * (y * w + px + k)]; return Math.round(s / 45); };
      return { w, h, steps: Array.from({ length: 8 }, (_v, i) => at(0.18 + 0.08 * (i + 0.5))) };
    });
    check('its grey steps get brighter from left to right', lines.steps.every((v, i) => !i || v > lines.steps[i - 1] + 8), JSON.stringify(lines));
    await shot('tv-dark');
    await click('[data-action=save-picture]');
    await waitForFileDialog(page);
    await chooseInFileDialog(page, `${HOME}/tv-card.png`);
    const png = await until(() => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) && fs.statSync(p).size > 1000 ? Array.from(fs.readFileSync(p)) : null; }, `${HOME}/tv-card.png`), 8000);
    const pic = png && readPng(Buffer.from(png));
    if (png) writeFileSync(`${OUT}/radio-tv-saved.png`, Buffer.from(png));
    check('Save picture writes a 4:3 PNG', pic && Math.abs(pic.width / pic.height - 4 / 3) < 0.01, pic && `${pic.width}×${pic.height}`);
    await click('[data-action=close-tv]');

    // ── Remotes ──
    await click('[data-example=remotes]');
    check('the remotes are analysed', await until(async () => (await count('.ew-signal')) >= 3 && (await count('[data-action=analyse-again]')) === 1, 30000), await text('[data-status=analyse]'));
    const found = await t.app.locator('.ew-signal').evaluateAll((els) => els.map((e) => `${e.dataset.verdict}: ${e.textContent}`));
    check('the doorbell’s code is read', found.some((f) => /^decoded/.test(f) && /EV1527/i.test(f) && /110010011000111010100100|C98EA4/i.test(f)), found.join(' ## '));
    check('the thermometer says 21.4 °C and 48 %', found.some((f) => /^decoded/.test(f) && /21\.4/.test(f) && /48/.test(f)), found.find((f) => /21/.test(f)));
    check('the tyre gauge is recognised as FSK data, not named', found.some((f) => /^recognised/.test(f) && /FSK, 19\.2 kbit/.test(f)), found.find((f) => /FSK/.test(f)));
    const marks = await t.app.evaluate(() => [...document.querySelectorAll('.ew-signal-where')].map((e) => Number(/^([\d.]+) MHz/.exec(e.textContent)[1])));
    check('each is placed on its own frequency (433.951, 433.873, 433.932 MHz)', [433.951, 433.873, 433.932].every((f) => marks.some((m) => Math.abs(m - f) < 0.0021)), marks.join(', '));
    check('every card says how it’s known or what was tried', found.every((f) => /How it’s known|What was tried/.test(f)));
    await t.$('.ew-signal').hover({ force: true });
    check('pointing at a card marks its signal in the spectrum', await until(async () => (await count('.ew-signal.selected')) === 1, 2000));
    await shot('analyse-remotes-dark');
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
    await shot('analyse-remotes-light');
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
    await click('[data-action=copy-report]');
    const copied = await until(() => page.evaluate(() => navigator.clipboard.readText().catch(() => '')).then((s) => (/EV1527/i.test(s) ? s : null)), 4000);
    check('Copy gives the report as text', copied, String(copied).slice(0, 200));
    const before = await t.app.evaluate(() => window.__espWorkbench.ctx.capture.list.length);
    await click('[data-action=add-records]');
    check('Add puts the packets in Packets', await until(async () => (await t.app.evaluate(() => window.__espWorkbench.ctx.capture.list.length)) > before && /Added/.test(await text('[data-action=add-records]')), 3000), await text('[data-action=add-records]'));

    // ── The 2.4 GHz band ──
    await click('[data-example=band]');
    check('the band is analysed', await until(async () => (await count('.ew-signal')) >= 4 && (await count('[data-action=analyse-again]')) === 1, 60000), await text('[data-status=analyse]'));
    const air = await t.app.locator('.ew-signal').evaluateAll((els) => els.map((e) => `${e.dataset.verdict}: ${e.textContent}`));
    for (const [name, re] of [['Bluetooth LE adverts, with their names', /^decoded.*Bluetooth Low Energy.*Kitchen scale/s], ['Wi-Fi, with the network’s name', /^decoded.*Wi-Fi.*Workbench example/s], ['Zigbee', /^decoded.*(Zigbee|802\.15\.4)/s], ['classic Bluetooth', /Bluetooth.*(classic|5a1c2e)/is]]) check(`found: ${name}`, air.some((f) => re.test(f)), air.map((f) => f.slice(0, 90)).join(' ## '));
    const bt = air.find((f) => /5a1c2e/i.test(f)) || '';
    check('classic Bluetooth is placed on the channel it was heard on', /2422 MHz, 1\.0 MHz wide/.test(bt), bt.slice(0, 120));
    await shot('analyse-band-dark');
    check('snapshots offer no Listen on a card', (await count('[data-action=listen-signal]')) === 0);
    await click('[data-action=listen]');
    check('Listen on snapshots says why there is no sound', await until(async () => /snapshots with gaps/.test(await text('[data-status=listen]')), 4000), await text('[data-status=listen]'));
    await click('[data-action=listen]');
    check('an example’s made-up devices stay out of Devices', (await t.app.evaluate(() => { const W = window.__espWorkbench, i = W.sightings.inventory || W.sightings; return JSON.stringify([...(i.devices ? i.devices.values() : [])].map((d) => d.name || d.id)); })).indexOf('Kitchen') < 0);
    await tab('packets');
    check('the decoders fill Packets from the recording too', await until(async () => (await count('.ew-prow.ble')) > 0 && (await count('.ew-prow.wifi')) > 0, 5000), `${await count('.ew-prow')} rows`);
    await shot('packets-band-dark');
    await tab('devices');
    await sleep(500);
    check('Devices shows none of them', !/Kitchen scale|Workbench example/.test(await text('[data-pane=devices]')), (await text('[data-pane=devices]')).slice(0, 200));
    await t.done();
  },

  async rtl(browser) {
    const t = await open(browser, 'rtl'), { page, check, click, text, count, tab, shot } = t;
    await t.start();
    await tab('radio');
    // An FM station at 98.5 MHz (1 kHz left, 1.6 kHz right) and a TV card on channel E21 (471.25 MHz),
    // whose sound is at +5.5 MHz. The size and CRC-32 of every block the dongle hands out are kept, to compare the recording with.
    await t.app.evaluate(async () => {
      const W = window.__espWorkbench, S = W.load('signals'), fe = window.top.__fakeEsp, fs = 2.4e6, tau = 2 * Math.PI;
      const [fm, tv] = await Promise.all([
        S.fmStation({ fs, seconds: 3, left: (x) => 0.6 * Math.sin(tau * 1000 * x), right: (x) => 0.6 * Math.sin(tau * 1600 * x), rds: { pi: 0x54a1, name: 'RADIO 98', text: 'A test station' }, amp: 0.4 }),
        S.tvPicture({ fs, seconds: 0.4, amp: 0.6 }),
      ]);
      W.ctx.loadRtl = async () => ({ RTL2832U_Provider: fe.RtlProvider });
      const at = { fm: 0, tv: 0 }, ph = { fm: 0, tv: 0 };
      fe.sent = []; fe.crc32 = W.load('espsdr').crc32;
      fe.rtlSamples = (n, rate, freq) => {
        const iq = new Float32Array(2 * n);
        for (let i = 0; i < iq.length; i++) iq[i] = (Math.random() - 0.5) * 0.02;
        for (const [k, x, hz] of [['fm', fm, 98.5e6], ['tv', tv, 471.25e6], ['fm', fm, 476.75e6]]) {
          if (rate !== fs || Math.abs(hz - freq) > 1.1e6) continue;
          const w = (tau * (hz - freq)) / fs, len = x.length >> 1;
          for (let i = 0; i < n; i++) { const p = at[k], c = Math.cos(ph[k]), s = Math.sin(ph[k]), a = x[2 * p], b = x[2 * p + 1]; iq[2 * i] += a * c - b * s; iq[2 * i + 1] += a * s + b * c; at[k] = p + 1 === len ? 0 : p + 1; ph[k] += w; }
          ph[k] %= tau;
        }
        const out = new Uint8Array(2 * n);
        for (let i = 0; i < out.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(iq[i] * 128 + 127.4)));
        fe.sent.push({ size: out.length, crc: fe.crc32(out) });
        return out;
      };
    });
    await click('[data-source=rtl]');
    await t.app.locator('[data-role=preset]').selectOption({ label: 'FM broadcast' });
    await click('[data-action=listen]');
    check('Listen starts the radio and finds the station', await until(async () => (await t.$('[data-role=listen-mhz]').inputValue()) === '98.500', 15000), await t.$('[data-role=listen-mhz]').inputValue().catch(() => 'no bar'));
    const s = await until(async () => { const v = await t.sound(); return Math.abs(v.left.tone - 1000) <= 20 && Math.abs(v.right.tone - 1600) <= 20 && v.left.share > 0.5 ? v : null; }, 10000);
    check('left and right are the station’s own', s, JSON.stringify(s || await t.sound()));
    check('…with its name and text', await until(async () => /RADIO 98\s*A test station/.test(await text('[data-status=listen]')), 12000), await text('[data-status=listen]'));
    const rate0 = await t.sound(100); await sleep(4000); const rate1 = await t.sound(100);
    const pace = Math.round(((rate1.frames - rate0.frames) / (rate1.at - rate0.at)) * 1000); // by the page's own clock: a busy computer answers late
    check('the sound keeps pace with the radio: 48,000 a second', Math.abs(pace - 48000) < 4000, `${pace} a second`);

    // Record what the dongle gives.
    await click('[data-action=record]');
    await until(async () => /[3-9]\.\d s/.test(await text('[data-status=tape]')), 15000);
    check('Record shows how long and how big', /\d\.\d s · \d+(\.\d)? MB/.test(await text('[data-status=tape]')), await text('[data-status=tape]'));
    await shot('rtl-listen-record-dark');
    await click('[data-action=record]');
    check('Record again saves it and says where', await until(async () => /Saved .*Object Storage › radio/.test(await t.toast()), 10000), await t.toast());
    const files = await page.evaluate((d) => window.platform.host.getFS().readdirSync(d), RADIO);
    const meta = files.find((f) => f.endsWith('.sigmf-meta')), data = files.find((f) => f.endsWith('.sigmf-data'));
    check('two files: samples and what they are', meta && data && meta.replace('-meta', '') === data.replace('-data', ''), files.join(', '));
    const same = await page.evaluate(async ([d, m, p]) => {
      const fs = window.platform.host.getFS(), info = JSON.parse(await (await fs.openAsBlob(`${d}/${m}`)).text()), got = new Uint8Array(await (await fs.openAsBlob(`${d}/${p}`)).arrayBuffer()), { sent, crc32 } = window.__fakeEsp;
      // The recording must be blocks the dongle handed out, all of them, in order.
      let first = -1, blocks = 0, at = 0;
      const same = (b) => !!b && at + b.size <= got.length && crc32(got.subarray(at, at + b.size)) === b.crc;
      first = sent.findIndex(same);
      while (first >= 0 && at < got.length && same(sent[first + blocks])) { at += sent[first + blocks].size; blocks++; }
      return { type: info.global['core:datatype'], rate: info.global['core:sample_rate'], captures: info.captures.length, hz: info.captures[0]['core:frequency'], bytes: got.length, seconds: got.length / 2 / info.global['core:sample_rate'], first, blocks, whole: at === got.length };
    }, [RADIO, meta, data]);
    check('the file holds the dongle’s samples, every one, in order', same.whole && same.first >= 0 && same.seconds > 2.5, JSON.stringify(same));
    check('its description: cu8, 2.4 MS/s, one piece, 98 MHz', same.type === 'cu8' && same.rate === 2.4e6 && same.captures === 1 && same.hz === 98e6, JSON.stringify(same));

    // A click on the spectrum moves what is heard.
    const box = await t.$('[data-role=spectrum]').boundingBox();
    await page.mouse.click(box.x + 38 + (box.width - 38) * 0.2, box.y + box.height * 0.6);
    check('a click on an empty place listens there', await until(async () => Math.abs(Number(await t.$('[data-role=listen-mhz]').inputValue()) - 97.28) < 0.06, 4000), await t.$('[data-role=listen-mhz]').inputValue());
    check('…where there is no station', await until(async () => !/RADIO 98/.test(await text('[data-status=listen]')), 4000), await text('[data-status=listen]'));
    await click('[data-action=stop-radio]');
    await until(async () => (await count('[data-action=start-radio]:not([disabled])')) > 0, 8000);
    check('Stop closes the dongle', (await t.log()).includes('rtl close'));

    // Play it back, listen to it, analyse it.
    await click('[data-source=file]');
    const row = `[data-recording="${RADIO}/${meta}"]`;
    check('the recording is under My recordings', await until(async () => (await count(row)) === 1, 5000), await text('[data-role=examples]'));
    await click(`${row} button`);
    check('it plays, with what the file says about it', await until(async () => /98\.000 MHz/.test(await text('[data-role=recording-info]')) && /2\.4 MS\/s, 8-bit unsigned/.test(await text('[data-role=recording-info]')), 8000), await text('[data-role=recording-info]'));
    await click('[data-action=listen]');
    const again = await until(async () => { const v = await t.sound(); return Math.abs(v.left.tone - 1000) <= 20 && Math.abs(v.right.tone - 1600) <= 20 ? v : null; }, 15000);
    check('the station is heard again from the file', again && (await t.$('[data-role=listen-mhz]').inputValue()) === '98.500', JSON.stringify(again || await t.sound()));
    await click('[data-action=analyse]');
    const fm = await until(async () => { const all = await t.app.locator('.ew-signal').evaluateAll((els) => els.map((e) => `${e.dataset.verdict}: ${e.textContent}`)); return all.find((x) => /FM/.test(x)) || null; }, 60000);
    check('Analyse knows it as an FM station, by name', fm && /^decoded/.test(fm) && /RADIO 98/.test(fm), fm || await text('[data-status=analyse]'));
    await shot('rtl-recording-analysed-dark');
    await click('[data-action=analyse]');
    // Delete.
    await t.$(row).hover({ force: true });
    await click(`${row} .ew-rec-x`);
    check('Delete asks, then removes both files', await until(async () => (await count(row)) === 0, 5000) && t.dialogs.some((d) => /Delete the recording/.test(d))
      && await page.evaluate(([d, m]) => !window.platform.host.getFS().readdirSync(d).some((f) => f.startsWith(m.replace('.sigmf-meta', ''))), [RADIO, meta]), t.dialogs.join(' | '));

    // A TV channel from the list.
    await click('[data-source=rtl]');
    await click('[data-action=tv]');
    check('TV shows the channels', await until(async () => (await count('[data-role=tv-channel] option')) > 50, 5000));
    await t.app.locator('[data-role=tv-channel]').selectOption('NTSC M|14');
    check('two channels on one frequency stay apart (America’s 14, Europe’s 21)', await until(async () => (await t.$('[data-role=tv-channel]').inputValue()) === 'NTSC M|14', 4000), await t.$('[data-role=tv-channel]').inputValue());
    await t.app.locator('[data-role=tv-channel]').selectOption('PAL B/G|21');
    check('choosing one tunes there and locks', await until(async () => (await t.$('[data-role=tv]').getAttribute('data-locked')) === 'yes', 20000), `${await text('[data-status=tv]')} · ${(await t.log()).filter((x) => /rtl freq/.test(x)).slice(-2).join(' ')}`);
    check('the list shows the channel', (await t.$('[data-role=tv-channel]').inputValue()) === 'PAL B/G|21');
    await sleep(1200);
    await shot('rtl-tv-dark');
    await t.app.locator('[data-role=tv-panel] button', { hasText: 'Its sound instead' }).click({ force: true });
    const snd = await until(async () => { const v = await t.sound(); return Math.abs(v.left.tone - 1000) <= 20 && v.left.rms > 0.05 ? v : null; }, 15000);
    check('its sound is a click away', snd && Math.abs(Number(await t.$('[data-role=listen-mhz]').inputValue()) - 476.75) < 0.06, `${await t.$('[data-role=listen-mhz]').inputValue().catch(() => 'no bar')} ${JSON.stringify(snd || await t.sound())}`);
    await click('[data-action=stop-radio]');
    await until(async () => (await count('[data-action=start-radio]:not([disabled])')) > 0, 8000);
    await t.done();
  },

  async esp(browser) {
    const t = await open(browser, 'esp', { next: { firmware: 'espsdr' } }), { page, check, click, text, count, tab, shot } = t;
    await tab('radio');
    await t.app.evaluate(() => {
      const W = window.__espWorkbench, B = W.load('ble'), S = W.load('espsdr'), fe = window.top.__fakeEsp, tau = 2 * Math.PI;
      const data = Uint8Array.from([2, 1, 6, 9, 9, ...new TextEncoder().encode('Fake Tag')]), frame = B.build({ addr: 'c0:ff:ee:12:34:56', data });
      let k = 0;
      fe.espsdrPayload = (n, rate, mhz) => {
        const iq = new Float32Array(2 * n);
        for (let i = 0; i < iq.length; i += 2) { iq[i] = (Math.random() - 0.5) * 0.05 + 0.2; iq[i + 1] = (Math.random() - 0.5) * 0.05 - 0.15; }
        const ch = [37, 38, 39].find((c) => Math.abs(B.channelFreq(c) - mhz * 1e6) < rate / 2 - 1.2e6);
        if (ch != null && k++ % 3 === 0) { const sig = B.modulate(B.airBits(frame, ch), rate / 1e6, { amp: 0.5, fs: rate, freq: 30e3 + B.channelFreq(ch) - mhz * 1e6 }), at = 2 * (300 + Math.floor(Math.random() * 1500)); for (let j = 0; j < sig.length && at + j < iq.length; j++) iq[at + j] += sig[j]; }
        return S.encodeIQ(iq, 8);
      };
      // A narrow FM talker at 2440.1 MHz with a 1 kHz tone, for the stream.
      fe.iqsSamples = (n, rate, hz, index) => { const iq = new Float32Array(2 * n); for (let i = 0; i < n; i++) { const x = (index + i) / rate, p = tau * (((2440.1e6 - hz) * x) % 1) + 3 * Math.sin(tau * 1000 * x); iq[2 * i] = 0.4 * Math.cos(p) + (Math.random() - 0.5) * 0.02; iq[2 * i + 1] = 0.4 * Math.sin(p) + (Math.random() - 0.5) * 0.02; } return iq; };
    });
    // ── A C3: snapshots only ──
    await t.app.locator('[data-role=preset]').selectOption({ label: 'BLE advertising 38' });
    await click('[data-action=tv]');
    check('TV on an ESP says why not, and what it takes', /can’t receive TV/.test(await text('[data-role=tv-why]')) && /RTL-SDR/.test(await text('[data-role=tv-why]')), await text('[data-role=tv-why]'));
    await shot('esp-tv-why-dark');
    await click('[data-action=close-tv]');
    await click('[data-action=start-radio]');
    check('the C3 takes snapshots', await until(async () => /ESP32-C3/.test(await text('[data-role=radio-info]')) && !/0\.0 frames/.test(await text('[data-status=radio]')), 15000), await text('[data-status=radio]'));
    check('…with the receive filter as wide as what it records', (await t.log()).includes('sdr BANDWIDTH 16'), (await t.log()).filter((x) => /BANDWIDTH|LPF/.test(x)).join(' / '));
    check('…and the C3’s own gain control, which nobody has measured yet', (await t.log()).includes('sdr GAIN HARDWARE') && !(await count('[data-role=steady-gain]')), (await t.log()).filter((x) => /GAIN/.test(x)).join(' / '));
    await page.evaluate(() => { window.__fakeEsp.sdrLose = 2; });
    check('a snapshot that arrives damaged is taken again', await until(async () => /2 snapshots taken again/.test(await text('[data-status=radio]')), 8000), await text('[data-status=radio]'));
    check('…and isn’t offered rates without gaps', !/Continuous/.test(await t.app.locator('[data-role=rate]').evaluate((e) => [...e.querySelectorAll('optgroup')].map((g) => g.label).join())));
    await click('[data-action=listen]');
    check('Listen says snapshots have no sound, and what does', await until(async () => /no sound in them/.test(await text('[data-status=listen]')) && /ESP32-S3/.test(await text('[data-status=listen]')), 6000), await text('[data-status=listen]'));
    await click('[data-action=listen]');
    await click('[data-action=analyse]');
    const ble = await until(async () => { const all = await t.app.locator('.ew-signal').evaluateAll((els) => els.map((e) => `${e.dataset.verdict}: ${e.textContent}`)); return all.find((x) => /Fake Tag/.test(x)) || null; }, 60000);
    check('Analyse takes its own snapshots and finds the advert', ble && /^decoded/.test(ble), ble || await text('[data-status=analyse]'));
    check('…at two rates', /16 MS\/s/.test(await text('[data-status=analyse]')) && /40 MS\/s/.test(await text('[data-status=analyse]')), await text('[data-status=analyse]'));
    check('…each with the filter that fits it', (await t.log()).includes('sdr BANDWIDTH 40'), (await t.log()).filter((x) => /BANDWIDTH|LPF/.test(x)).join(' / '));
    await shot('esp-analyse-dark');
    await click('[data-action=analyse]');
    await click('[data-action=record]');
    await until(async () => /\d MB|\d{3} KB/.test(await text('[data-status=tape]')), 15000);
    await click('[data-action=record]');
    check('snapshots can be recorded', await until(async () => /Saved .*Object Storage › radio/.test(await t.toast()), 10000), await t.toast());
    await click('[data-action=stop-radio]');
    await until(async () => (await count('[data-action=start-radio]:not([disabled])')) > 0, 8000);
    await click('[data-source=file]');
    await click('[data-recording] button');
    check('…and play as pieces', await until(async () => /in \d+ pieces/.test(await text('[data-role=recording-info]')), 8000), await text('[data-role=recording-info]'));
    check('its decoder reads the advert again', await until(async () => /Fake Tag/.test(await text('[data-role=heard]')), 15000), await text('[data-role=heard]'));
    await click('[data-source=espsdr]');

    // ── An S3 on its own USB port: no gaps ──
    await page.evaluate(() => { window.__fakeEsp.next = { firmware: 'espsdr', sdrChip: 'S3' }; });
    await click('[data-action=add-device]');
    await until(() => page.evaluate(() => window.__fakeEsp.devices.length === 2), 5000);
    const s3 = await t.app.evaluate(() => window.__espWorkbench.devices.current.id), P = `[data-pane=radio][data-device=${s3}]`;
    await tab('radio');
    await until(async () => (await count(`${P} [data-role=center]`)) === 1, 5000);
    if (await count(`${P} [data-source=espsdr]:not(.on)`)) await click(`${P} [data-source=espsdr]`);
    await t.$(`${P} [data-role=center]`).fill('2440');
    await t.$(`${P} [data-role=center]`).press('Enter');
    await click(`${P} [data-action=start-radio]`);
    check('the S3 says it can go without gaps', await until(async () => /ESP32-S3/.test(await text(`${P} [data-role=radio-info]`)) && /Without gaps/.test(await text(`${P} [data-role=radio-info]`)), 15000), await text(`${P} [data-role=radio-info]`));
    await click(`${P} [data-action=listen]`);
    await until(async () => (await count(`${P} [data-action=go-continuous]`)) === 1, 6000);
    await shot('s3-listen-offer-dark');
    await click(`${P} [data-action=go-continuous]`);
    check('one click receives without gaps', await until(async () => (await t.log()).some((x) => /^sdr IQS 0 64 \d+ 6 /.test(x)), 8000), (await t.log()).slice(-8).join(' / '));
    check('…at a gain that stays put, and says so', (await t.log()).includes('sdr GAIN MANUAL 65') && /fixed at 65/.test(await text(`${P} [data-role=steady-gain]`)), await text(`${P} [data-role=steady-gain]`));
    const sent = (await t.log()).filter((x) => /^sdr (FOFS|FREQ|IQS)/.test(x)).slice(-3);
    check('…with the frequency 4 MHz lower, which the firmware’s own shift makes up', /FOFS 0/.test(sent[0]) && /FREQ 2436/.test(sent[1]) && sent[2] === 'sdr IQS 0 64 8 6 5 2', sent.join(' / '));
    await until(async () => /250 kS\/s wide/.test(await text(`${P} [data-status=radio]`)), 5000);
    await t.$(`${P} [data-role=listen-mhz]`).fill('2440.1');
    await t.$(`${P} [data-role=listen-mhz]`).press('Enter');
    await click(`${P} [data-mode=nfm]`);
    const talk = await until(async () => { const v = await t.sound(); return Math.abs(v.left.tone - 1000) <= 20 && v.left.rms > 0.02 && v.left.share > 0.4 ? v : null; }, 12000);
    check('the talker’s tone is heard', talk, JSON.stringify(talk || await t.sound()));
    await shot('s3-stream-dark');
    await page.evaluate(() => { window.__fakeEsp.iqsDrop = 3; });
    check('lost frames are counted', await until(async () => /% lost/.test(await text(`${P} [data-status=radio]`)), 5000), await text(`${P} [data-status=radio]`));
    await page.evaluate(() => { window.__fakeEsp.iqsLose = 3; });
    await until(() => page.evaluate(() => window.__fakeEsp.iqsLose === 0), 5000);
    const still = await until(async () => { const v = await t.sound(); return Math.abs(v.left.tone - 1000) <= 20 && v.left.rms > 0.02 ? v : null; }, 8000);
    check('frames that lose a few bytes don’t stop the sound', still, JSON.stringify(still || await t.sound()));
    const starts = async () => (await t.log()).filter((x) => /^sdr IQS 0 64 /.test(x)).length, before = await starts();
    await page.evaluate(() => { window.__fakeEsp.iqsEnd = true; });
    check('a stream the board ends by itself is started again', await until(async () => (await starts()) === before + 1, 8000), `${before} → ${await starts()}`);
    const again = await until(async () => { const v = await t.sound(); return Math.abs(v.left.tone - 1000) <= 20 && v.left.rms > 0.02 ? v : null; }, 8000);
    check('…and heard again', again && /250 kS\/s wide/.test(await text(`${P} [data-status=radio]`)), `${JSON.stringify(again || await t.sound())} ${await text(`${P} [data-status=radio]`)}`);
    check('…with the narrowest receive filter', (await t.log()).includes('sdr BANDWIDTH 14'), (await t.log()).filter((x) => /BANDWIDTH|LPF/.test(x)).slice(-4).join(' / '));
    await click(`${P} [data-action=record]`);
    await until(async () => /[2-9]\.\d s/.test(await text(`${P} [data-status=tape]`)), 12000);
    await click(`${P} [data-action=record]`);
    await until(async () => /Saved /.test(await t.toast()), 8000);
    const tape = await page.evaluate(async (d) => { const fs = window.platform.host.getFS(), all = fs.readdirSync(d).filter((f) => f.endsWith('.sigmf-meta')).map((f) => ({ f, at: +new Date(fs.statSync(`${d}/${f}`).mtime) })).sort((a, b) => b.at - a.at), info = JSON.parse(await (await fs.openAsBlob(`${d}/${all[0].f}`)).text()); return { type: info.global['core:datatype'], rate: info.global['core:sample_rate'], captures: info.captures.length, hw: info.global['core:hw'], size: fs.statSync(`${d}/${all[0].f.replace('-meta', '-data')}`).size }; }, RADIO);
    check('the stream is recorded in one piece', tape.rate === 250000 && tape.captures === 1 && /ESP32-S3/.test(tape.hw) && tape.size > 900000, JSON.stringify(tape));
    await click(`${P} [data-action=analyse]`);
    check('Analyse waits for five seconds of it', await until(async () => (await count(`${P} .ew-signal`)) > 0, 40000), await text(`${P} [data-status=analyse]`));
    const what = await text(`${P} .ew-signal`);
    check('…and knows a narrow FM voice channel', /FM/.test(what), what);
    await shot('s3-analyse-dark');
    await click(`${P} [data-action=stop-radio]`);
    check('Stop ends the stream and hands the radio back', await until(async () => { const l = await t.log(); return l[l.length - 1] !== undefined && l.slice(-12).includes('sdr FOFS 0') && l.slice(-12).includes('sdr RELEASE'); }, 8000), (await t.log()).slice(-6).join(' / '));
    await until(async () => (await count(`${P} [data-action=start-radio]:not([disabled])`)) > 0, 8000);

    // ── An S3 on its UART port ──
    await page.evaluate(() => { window.__fakeEsp.next = { firmware: 'espsdr', sdrChip: 'S3', sdrUart: true }; });
    await click('[data-action=add-device]');
    await until(() => page.evaluate(() => window.__fakeEsp.devices.length === 3), 5000);
    const uart = await t.app.evaluate(() => window.__espWorkbench.devices.current.id), U = `[data-pane=radio][data-device=${uart}]`;
    await tab('radio');
    await until(async () => (await count(`${U} [data-role=rate]`)) === 1, 5000);
    if (await count(`${U} [data-source=espsdr]:not(.on)`)) await click(`${U} [data-source=espsdr]`);
    await t.app.locator(`${U} [data-role=rate]`).selectOption('250000');
    await click(`${U} [data-action=start-radio]`);
    check('an S3 on its UART port says why, and takes snapshots', await until(async () => /own USB port/.test(await t.toast()), 12000) && await until(async () => /MS\/s wide/.test(await text(`${U} [data-status=radio]`)) && !/ 0\.0 frames/.test(await text(`${U} [data-status=radio]`)), 8000), `${await t.toast()} ${await text(`${U} [data-status=radio]`)}`);
    await click(`${U} [data-action=stop-radio]`);
    await until(async () => (await count(`${U} [data-action=start-radio]:not([disabled])`)) > 0, 8000);
    await t.done();
  },

  async files(browser) {
    const t = await open(browser, 'files', { appearance: 'light' }), { page, check, click, text, count, tab, shot } = t;
    // Files as other tools write them: bare samples of a doorbell.
    await t.start();
    await t.app.evaluate(() => {
      const W = window.__espWorkbench, S = W.load('signals'), R = W.load('recording'), fs = 250e3, iq = new Float32Array(2 * fs), v = window.top.platform.host.getFS(), r = S.random(5);
      S.mix(iq, S.keying(S.ev1527('101100111000111100001010'), fs, 0.5), Math.round(0.2 * fs), 20e3, fs);
      const bytes = R.FORMATS.cu8.encode(S.addNoise(iq, 0.01, r)), { Buffer } = window.top;
      v.writeFileSync('/home/user1/capture.cu8', Buffer.from(bytes));
      v.writeFileSync('/home/user1/capture.cs8', Buffer.from(R.FORMATS.ci8.encode(iq)));
      v.writeFileSync('/home/user1/g001_433.92M_250k.cu8', Buffer.from(bytes));
      v.writeFileSync('/home/user1/broken.sigmf-meta', '{"global":{"core:datatype":"rf64_be","core:sample_rate":1e6},"captures":[]}');
      v.writeFileSync('/home/user1/broken.sigmf-data', Buffer.from(bytes.subarray(0, 1000)));
      v.writeFileSync('/home/user1/alone.sigmf-meta', '{}');
    });
    await tab('radio');
    await click('[data-source=file]');
    await click('[data-action=open-recording]');
    await waitForFileDialog(page);
    await chooseInFileDialog(page, `${HOME}/capture.cs8`);
    check('bare samples: the app asks what they are', await until(async () => (await count('[data-role=ask]')) === 1, 5000), await text('[data-role=ask]'));
    check('…and takes the format from the name', (await t.$('[data-role=ask-format]').inputValue()) === 'ci8');
    await shot('ask-light');
    check('Open waits for a rate', await t.$('[data-role=ask] button[type=submit]').isDisabled());
    await t.$('[data-role=ask-rate]').fill('0.25');
    await t.$('[data-role=ask-mhz]').fill('433.92');
    await t.$('[data-role=ask-mhz]').press('Enter');
    check('answered, it plays', await until(async () => /433\.920 MHz/.test(await text('[data-role=recording-info]')) && /250 kS\/s/.test(await text('[data-role=recording-info]')), 5000), await text('[data-role=recording-info]'));
    check('the doorbell is decoded while it plays', await until(async () => /EV1527/.test(await text('[data-role=heard]')), 10000), await text('[data-role=heard]'));
    const once = await text('[data-status=radio-packets]');
    await sleep(2500);
    check('playing it again doesn’t decode it again', (await text('[data-status=radio-packets]')) === once, `${once} → ${await text('[data-status=radio-packets]')}`);

    // A .cu8 without a name that says it: rtl_433's usual rate, and a way to say otherwise.
    await click('[data-action=open-recording]');
    await waitForFileDialog(page);
    await chooseInFileDialog(page, `${HOME}/capture.cu8`);
    check('an assumed rate is called that', await until(async () => /assumed/.test(await text('[data-role=recording-info]')), 5000), await text('[data-role=recording-info]'));
    await click('[data-action=change-recording]');
    await t.$('[data-role=ask-rate]').fill('1');
    await t.$('[data-role=ask-mhz]').fill('868.3');
    await t.$('[data-role=ask-mhz]').press('Enter');
    check('…and can be changed', await until(async () => /868\.300 MHz/.test(await text('[data-role=recording-info]')) && /1 MS\/s/.test(await text('[data-role=recording-info]')) && !/assumed/.test(await text('[data-role=recording-info]')), 5000), await text('[data-role=recording-info]'));

    await click('[data-action=open-recording]');
    await waitForFileDialog(page);
    await chooseInFileDialog(page, `${HOME}/broken.sigmf-meta`);
    check('a file it can’t read says so', await until(async () => /Couldn’t open it/.test(await t.toast()), 5000), await t.toast());
    await click('[data-action=open-recording]');
    await waitForFileDialog(page);
    await chooseInFileDialog(page, `${HOME}/alone.sigmf-meta`);
    check('a description without its samples says so', await until(async () => /aren’t beside it/.test(await t.toast()), 5000), await t.toast());

    // The app opened on a file: the same window, its Radio tab.
    await tab('console');
    const windows = () => page.evaluate(() => document.querySelectorAll('.window').length), had = await windows();
    check('the file types are offered to it', await page.evaluate(() => ['cu8', 'sigmf-meta', 'cf32'].every((e) => window.platform.host.getCommandsForExtension(e).some((c) => /esp-workbench/.test(c.name || c)))));
    await page.evaluate((p) => window.platform.host.openWindow('ui.esp-workbench', p), `${HOME}/g001_433.92M_250k.cu8`);
    check('opened on a recording, it plays in the window that is there', await until(async () => /g001_433\.92M_250k/.test(await text('[data-role=recording-info]')) && (await t.app.evaluate(() => window.__espWorkbench.tab())) === 'radio', 8000) && (await windows()) === had, `${await text('[data-role=recording-info]')} ${await windows()} windows`);
    check('the name said the rate and frequency', /433\.920 MHz/.test(await text('[data-role=recording-info]')) && /250 kS\/s/.test(await text('[data-role=recording-info]')));
    await shot('file-light');

    // A small window: the tools stay reachable.
    await page.evaluate(() => { const w = [...document.querySelectorAll('.window')].pop(); w.style.width = '760px'; w.style.height = '520px'; });
    await sleep(500);
    await click('[data-action=analyse]');
    await until(async () => (await count('.ew-signal')) > 0, 20000);
    const fits = await t.app.evaluate(() => { const pane = document.querySelector('.ew-radio-main').getBoundingClientRect(); return ['listen', 'tv', 'analyse', 'record'].map((a) => { const b = document.querySelector(`[data-action=${a}]`).getBoundingClientRect(); return b.width > 10 && b.left >= pane.left - 1 && b.right <= pane.right + 1; }); });
    check('in a small window the four tools still fit', fits.every(Boolean), fits.join());
    await shot('small-light');
    await t.done();
  },
};

const wanted = process.argv.slice(2).filter((a) => parts[a]);
const browser = await chromium.launch();
await Promise.all((wanted.length ? wanted : Object.keys(parts)).map((p) => parts[p](browser).catch((e) => { failed++; console.log(`FAIL  [${p}] stopped: ${String(e && e.message || e).split('\n')[0]}`); })));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
