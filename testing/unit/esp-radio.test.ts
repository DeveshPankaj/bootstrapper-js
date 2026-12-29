// ESP Workbench's Radio (docs/public/mount/opt/apps/esp-workbench): recordings (recording.js), sound
// (demod.js, rds.js), TV (tv.js), the decoders added with Analyse (wifi.js, zigbee.js, btclassic.js,
// ais.js, ook.js's sensors), Analyse itself (analyse.js), ESP-SDR's continuous stream (espsdr.js) and
// the example recordings (signals.js). Signals are made here with seeded noise; no radio is needed.
// Checked by hand on real recordings too (testing/scripts/debug-radio-file.mjs): an FM station with
// RDS, 802.11a/n captures, and rtl_433's test files.
import { describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'

vi.setConfig({ testTimeout: 30000 }) // signal work: seconds on a busy computer
const APP = path.resolve(__dirname, '../../docs/public/mount/opt/apps/esp-workbench')
const mods: any = {}
const load = (name: string): any => {
    if (!mods[name]) {
        const mod: any = { exports: {} }
        new Function('module', 'exports', fs.readFileSync(path.join(APP, `${name}.js`), 'utf8'))(mod, mod.exports)
        mods[name] = mod.exports
        if (typeof mod.exports.setDeps === 'function') mod.exports.setDeps(load)
    }
    return mods[name]
}
const R = load('recording'), D = load('demod'), DSP = load('dsp'), S = load('signals'), A = load('analyse'), W = load('wifi'), M = load('records'), P = load('pcap')
const TAU = 2 * Math.PI
const ascii = (s: string) => Uint8Array.from(Array.from(s).map((c) => c.charCodeAt(0)))
// `x` with `before` and `after` samples of silence around it, and noise over all.
const inNoise = (x: Float32Array, before: number, after: number, sigma: number, seed = 5) => { const iq = new Float32Array(x.length + 2 * (before + after)); iq.set(x, 2 * before); return S.addNoise(iq, sigma, S.random(seed)) as Float32Array }
const silence = (n: number, sigma: number, seed = 9) => S.addNoise(new Float32Array(2 * n), sigma, S.random(seed)) as Float32Array
// The strength of one tone in a sound.
const toneAt = (x: Float32Array, hz: number, rate = 48000) => { let a = 0, b = 0; for (let i = 0; i < x.length; i++) { a += x[i] * Math.cos((TAU * hz * i) / rate); b += x[i] * Math.sin((TAU * hz * i) / rate) } return (2 * Math.hypot(a, b)) / x.length }
const analyse = (iq: Float32Array, fsHz: number, hz: number, opts: any = {}) => A.analyse([R.fromPieces([{ iq, hz }], { name: 'test', fs: fsHz })], { pause: async () => undefined, ...opts })

describe('recording.js: files', () => {
    it('keeps samples through every format', async () => {
        const iq = Float32Array.from([0, 0, 0.5, -0.5, 0.99, -0.99, -0.25, 0.125])
        for (const f of ['cu8', 'ci8', 'ci16_le', 'cf32_le']) {
            const back = R.FORMATS[f].decode(R.FORMATS[f].encode(iq))
            for (let i = 0; i < iq.length; i++) expect(Math.abs(back[i] - iq[i]), f).toBeLessThan(f === 'cu8' ? 0.006 : f === 'ci8' ? 0.005 : 1e-4)
        }
    })

    it('writes SigMF in pieces and reads the same pieces back', async () => {
        const rec = new R.Recorder({ format: 'ci8', fs: 16e6, hw: 'test' }), chunks: Uint8Array[] = [], t = Date.UTC(2026, 11, 29)
        for (let k = 0; k < 5; k++) chunks.push(rec.push(silence(100, 0.2, k + 1), { hz: k < 3 ? 2404e6 : 2428e6, time: t + 50 * k, gap: true }))
        const bytes = new Uint8Array(1000)
        chunks.forEach((c, k) => bytes.set(c, 200 * k))
        const back = await R.openRecording({ name: 'x.sigmf-data', bytes, metaText: rec.meta() })
        expect([back.fs, back.n, back.segments.length, back.pieces]).toEqual([16e6, 500, 5, true])
        const p = await back.read(350, 1000)
        expect([p.n, p.hz, p.time]).toEqual([50, 2428e6, t + 150 + (50 / 16e6) * 1000]) // stops at its piece's end
        expect(Array.from(p.iq.slice(0, 4))).toEqual(Array.from(R.FORMATS.ci8.decode(bytes.subarray(700, 704))))
    })

    // A tone with holes in it, of zeros.
    const holed = (n: number, hz: number, fsHz: number, lost: any[]) => { const iq = new Float32Array(2 * n); for (let i = 0; i < n; i++) { iq[2 * i] = 0.7 * Math.cos((TAU * hz * i) / fsHz); iq[2 * i + 1] = 0.7 * Math.sin((TAU * hz * i) / fsHz) } const whole = iq.slice(); for (const s of lost) iq.fill(0, 2 * s.start, 2 * (s.start + s.count)); return { iq, whole } }
    const off = (a: Float32Array, b: Float32Array) => { let worst = 0; for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i])); return worst }

    it('bridges short losses so that a steady signal runs through', () => {
        const lost = [{ start: 20, count: 512 }, { start: 3000, count: 512 }, { start: 5000, count: 1 }, { start: 9600, count: 400 }]
        const { iq, whole } = holed(10000, 31234, 250e3, lost)
        expect(R.bridge(iq, lost, 250e3)).toBe(iq)
        expect(off(iq, whole)).toBeLessThan(1e-3) // at the very start and end from one side alone
        // Over 20 ms, or with nothing around it: silence, not a stutter.
        for (const [n, span] of [[30000, { start: 10000, count: 6000 }], [512, { start: 0, count: 512 }]] as any[]) { const h = holed(n, 31234, 250e3, [span]); R.bridge(h.iq, [span], 250e3); expect(h.iq.subarray(2 * span.start, 2 * (span.start + span.count)).every((v) => v === 0)).toBe(true) }
        const n = silence(4000, 0.1); n.fill(0, 2000, 3000)
        R.bridge(n, [{ start: 1000, count: 500 }], 250e3)
        const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length)
        expect(rms(n.subarray(2000, 3000))).toBeGreaterThan(0.05) // noise stays noise
        expect(rms(n.subarray(2000, 3000))).toBeLessThan(0.13)
    })

    it('writes what was lost as zeros, marks it, and bridges it when it is read back', async () => {
        const rec = new R.Recorder({ format: 'ci16_le', fs: 125e3, hw: 'ESP-SDR on an ESP32-S3' }), spans = [{ start: 300, count: 256 }, { start: 3000, count: 256 }], { iq, whole } = holed(4000, 7777, 125e3, spans)
        const made = R.bridge(iq.slice(), spans, 125e3), chunks = [rec.push(made, { hz: 2437e6, time: 1, gap: true, lost: spans }), rec.push(made, { hz: 2437e6, lost: [{ start: 0, count: 100 }] }), rec.push(made.subarray(0, 200), { hz: 2437e6 })]
        expect(made.some((v: number, i: number) => i >= 600 && i < 1112 && v === 0 && iq[i] !== 0)).toBe(false) // the caller's samples stay as they were
        const bytes = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0)), text = rec.meta(), meta = JSON.parse(text)
        chunks.reduce((o, c) => { bytes.set(c, o); return o + c.length }, 0)
        expect(meta.annotations.map((a: any) => [a['core:sample_start'], a['core:sample_count'], a['core:label']])).toEqual([[300, 256, 'lost'], [3000, 256, 'lost'], [4000, 100, 'lost']])
        expect(meta.global['core:description']).toMatch(/^ESP-SDR on an ESP32-S3\. 7\.6 % of the samples were lost/)
        expect(bytes.subarray(4 * 300, 4 * 556).every((v) => v === 0)).toBe(true)
        const back = await R.openRecording({ name: 'x.sigmf-data', bytes, metaText: text }), a = await back.read(0, 4000), b = await back.read(3100, 100), c = await back.read(1000, 500)
        expect([back.pieces, back.lost.length, a.missing, b.missing, c.missing]).toEqual([false, 3, 512, 100, 0])
        expect(off(a.iq, whole)).toBeLessThan(2e-3)
        // Annotations of any shape: only what makes sense is kept, in order and never twice.
        const odd = await R.openRecording({ name: 'a.sigmf-data', bytes: new Uint8Array(200), metaText: JSON.stringify({ global: { 'core:datatype': 'ci8', 'core:sample_rate': 1000 }, annotations: [[50, 30], [10, 20], [20, 50], [-4, 3], [90, 1e9], ['x', 1], [5, 0], [98, 2]].map(([s, n]) => ({ 'core:sample_start': s, 'core:sample_count': n, 'core:label': 'lost' })).concat([null, { 'core:sample_start': 1, 'core:sample_count': 5, 'core:label': 'speech' }] as any) }) })
        expect(odd.lost).toEqual([{ start: 10, count: 20 }, { start: 30, count: 40 }, { start: 70, count: 10 }, { start: 98, count: 2 }])
    })

    it('reads rate and frequency from file names', () => {
        expect(R.guess('g001_433.92M_250k.cu8')).toEqual({ hz: 433.92e6, fs: 250e3, format: 'cu8' })
        expect(R.guess('gqrx_20240102_030405_100000000_1800000_fc.raw')).toEqual({ hz: 100e6, fs: 1.8e6, format: 'cf32_le' })
        expect(R.guess('SDRSharp_20240102_030405Z_433920000Hz_IQ.wav').hz).toBe(433.92e6)
        expect(R.guess('lab-2426MHz-16MSps.cs8')).toEqual({ hz: 2426e6, fs: 16e6, format: 'ci8' })
    })

    it('writes WAV that it can read, and says what it needs', async () => {
        const left = Float32Array.from([0, 0.5, -0.5, 1]), wav = R.wavFile([left, left], 48000)
        const back = await R.openRecording({ name: 'iq_7100kHz.wav', bytes: wav })
        expect([back.fs, back.n, back.hz, back.format]).toEqual([48000, 4, 7.1e6, 'ci16_le'])
        await expect(R.openRecording({ name: 'song.wav', bytes: R.wavFile([left], 48000) })).rejects.toThrow(/sound/)
        await expect(R.openRecording({ name: 'thing.bin', bytes: new Uint8Array(64) })).rejects.toMatchObject({ needs: 'format' })
        await expect(R.openRecording({ name: 'thing.cs8', bytes: new Uint8Array(64) })).rejects.toMatchObject({ needs: 'fs' })
    })

    it('refuses damaged files with a sentence', async () => {
        const bytes = new Uint8Array(64)
        for (const metaText of ['{', '{}', '{"global":{"core:datatype":"ri8","core:sample_rate":1000}}', '{"global":{"core:datatype":"ci8"}}', '{"global":{"core:datatype":"ci8","core:sample_rate":-5}}']) await expect(R.openRecording({ name: 'a.sigmf-data', bytes, metaText })).rejects.toThrow(/./)
        // Starts out of order, past the end or no numbers: only what makes sense is kept.
        const wild = await R.openRecording({ name: 'a.sigmf-data', bytes, metaText: '{"global":{"core:datatype":"ci8","core:sample_rate":1000},"captures":[{"core:sample_start":20,"core:frequency":5e6},{"core:sample_start":-3},{"core:sample_start":1e12},{"core:sample_start":"x"},null]}' })
        expect(wild.segments.map((s: any) => [s.start, s.count])).toEqual([[0, 20], [20, 12]])
        await expect(R.openRecording({ name: 'a.wav', bytes: ascii(`RIFF....WAVEfmt ${'x'.repeat(40)}`) })).rejects.toThrow(/WAV/)
        await expect(R.openRecording({ name: 'a.cu8', bytes: new Uint8Array(0) })).rejects.toThrow(/empty/)
    })
})

describe('demod.js: sound', () => {
    const fsIn = 250e3
    // `x` through a receiver in blocks of uneven length.
    const hear = (rx: any, iq: Float32Array) => { const l: number[] = [], r: number[] = []; let o: any = null; for (let i = 0, k = 0; i < iq.length; k++) { const n = 2 * (1000 + ((k * 377) % 4000)); o = rx.push(iq.subarray(i, i + n)); i += n; o.left.forEach((v: number) => l.push(v)); if (o.right) o.right.forEach((v: number) => r.push(v)) } return { left: Float32Array.from(l), right: Float32Array.from(r), last: o } }
    const fm = (tone: number, dev: number, offset = 0, seconds = 0.5) => { const n = fsIn * seconds, iq = new Float32Array(2 * n); let ph = 0; for (let i = 0; i < n; i++) { ph += (TAU * (offset + dev * Math.sin((TAU * tone * i) / fsIn))) / fsIn; iq[2 * i] = 0.5 * Math.cos(ph); iq[2 * i + 1] = 0.5 * Math.sin(ph) } return iq }

    it('plays narrow FM, AM and sidebands at the right pitch, off the middle too', () => {
        const nfm = hear(new D.Receiver({ fs: fsIn, mode: 'nfm', offset: 40e3 }), fm(1000, 2500, 40e3)).left
        expect(nfm.length).toBeGreaterThan(23000)
        expect(toneAt(nfm.slice(4000), 1000)).toBeGreaterThan(0.2)
        expect(toneAt(nfm.slice(4000), 1000)).toBeGreaterThan(20 * toneAt(nfm.slice(4000), 1700))
        const n = fsIn * 0.5, am = new Float32Array(2 * n), usb = new Float32Array(2 * n)
        for (let i = 0; i < n; i++) { const v = 0.3 * (1 + 0.6 * Math.sin((TAU * 800 * i) / fsIn)), p = (TAU * -30e3 * i) / fsIn, q = (TAU * (20e3 + 1200) * i) / fsIn; am[2 * i] = v * Math.cos(p); am[2 * i + 1] = v * Math.sin(p); usb[2 * i] = 0.3 * Math.cos(q); usb[2 * i + 1] = 0.3 * Math.sin(q) }
        const a = hear(new D.Receiver({ fs: fsIn, mode: 'am', offset: -30e3 }), am).left.slice(8000)
        expect(toneAt(a, 800)).toBeGreaterThan(10 * toneAt(a, 1500))
        const u = hear(new D.Receiver({ fs: fsIn, mode: 'usb', offset: 20e3 }), usb).left.slice(8000), l = hear(new D.Receiver({ fs: fsIn, mode: 'lsb', offset: 20e3 }), inNoise(usb, 0, 0, 0.001)).left.slice(8000)
        expect(toneAt(u, 1200)).toBeGreaterThan(0.3)
        expect(toneAt(l, 1200)).toBeLessThan(0.05) // the other sideband stays out
    })

    it('gives the same sound whatever the block sizes', () => {
        const iq = fm(700, 2500, 0, 0.2), whole = new D.Receiver({ fs: fsIn, mode: 'nfm' }).push(iq).left, parts = hear(new D.Receiver({ fs: fsIn, mode: 'nfm' }), iq).left
        expect(parts.length).toBe(whole.length)
        let worst = 0
        for (let i = 0; i < whole.length; i++) worst = Math.max(worst, Math.abs(whole[i] - parts[i]))
        expect(worst).toBeLessThan(1e-3) // 60 dB down: the resampler's phases
    })

    it('hears stereo FM with the ears apart, and reads the station’s name and text', async () => {
        const iq = await S.fmStation({ fs: fsIn, seconds: 3, left: (t: number) => 0.6 * Math.sin(TAU * 1000 * t), right: (t: number) => 0.6 * Math.sin(TAU * 1600 * t), rds: { pi: 0x5a5a, name: 'TESTING1', text: 'Hello from the test', type: 3 } })
        const rx = new D.Receiver({ fs: fsIn, mode: 'wfm' }), o = hear(rx, inNoise(iq, 0, 0, 0.02)), l = o.left.slice(48000), r = o.right.slice(48000)
        expect(o.last.stereo).toBe(true)
        expect(toneAt(l, 1000) / toneAt(r, 1000)).toBeGreaterThan(8)
        expect(toneAt(r, 1600) / toneAt(l, 1600)).toBeGreaterThan(8)
        expect([rx.rds.piText, rx.rds.name, rx.rds.text]).toEqual(['5A5A', 'TESTING1', 'Hello from the test'])
    })

    it('stays silent under the squelch', () => {
        const rx = new D.Receiver({ fs: fsIn, mode: 'nfm', squelch: -40 }), quiet = hear(rx, silence(50000, 0.001))
        expect(quiet.last.open).toBe(false)
        expect(Math.max(...Array.from(quiet.left.slice(1000)).map(Math.abs))).toBe(0)
        expect(hear(rx, fm(1000, 2500)).last.open).toBe(true)
    })

    it('follows a changed clock without a break', () => {
        const x = Float32Array.from({ length: 48000 }, (_, i) => Math.sin((TAU * 440 * i) / 50000)), a = new D.Resampler(50000, 48000), n0 = a.push(x).length
        a.trim = 1.002
        expect(Math.abs(n0 - 46080)).toBeLessThan(40)
        expect(a.push(x).length).toBeLessThan(n0 - 60)
    })
})

describe('tv.js: pictures', () => {
    const picture = (x: number, y: number) => (y < 0.5 ? x : x > 0.5 ? 0.9 : 0.1)
    for (const [standard, fsHz, noise] of [[625, 2.4e6, 0.02], [525, 2.048e6, 0.02], [625, 3.2e6, 0.08]] as number[][]) it(`locks to ${standard} lines at ${fsHz / 1e6} MS/s${noise > 0.05 ? ', with noise' : ''}`, async () => {
        const iq = S.addNoise(await S.tvPicture({ fs: fsHz, seconds: 0.2, standard, offset: 100e3, picture }), noise, S.random(3)), tv = new (load('tv').TvReceiver)({ fs: fsHz })
        for (let i = 0; i < iq.length; i += 60000) tv.push(iq.subarray(i, i + 60000))
        expect([tv.locked, tv.standard]).toEqual([true, standard])
        // What it drew against what was sent.
        let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0
        for (let y = 20; y < tv.height - 20; y += 7) for (let x = 20; x < tv.width - 20; x += 7) { const a = tv.gray[y * tv.width + x], b = picture(x / tv.width, y / tv.height); sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++ }
        expect((sab - (sa * sb) / n) / Math.sqrt((saa - (sa * sa) / n) * (sbb - (sb * sb) / n))).toBeGreaterThan(noise > 0.05 ? 0.8 : 0.9)
    })
    it('finds no picture in noise', () => { const tv = new (load('tv').TvReceiver)({ fs: 2.4e6 }), iq = silence(480000, 0.2); for (let i = 0; i < iq.length; i += 60000) tv.push(iq.subarray(i, i + 60000)); expect(tv.locked).toBe(false) })
})

// ── 802.11a/g, as transmitted (IEEE 802.11-2020, clause 17), at 20 MS/s ─────────────────────
const idft = (points: number[][]) => { const re = new Float64Array(64), im = new Float64Array(64); for (const [c, x, y] of points) { re[(c + 64) % 64] = x; im[(c + 64) % 64] = y } DSP.fft(im, re); return Array.from(re, (v, i) => [v / 64, im[i] / 64]) }
const coded = (bits: number[], keep: string) => { const out: number[] = []; let r = 0; bits.forEach((b) => { r = (r >> 1) | (b << 6); for (const g of [0o133, 0o171]) { let v = r & g, p = 0; while (v) { p ^= v & 1; v >>= 1 } out.push(p) } }); return out.filter((_, i) => keep[i % keep.length] === '1') }
const level = (bits: number[]) => { let v = 0; for (let i = bits.length - 1, w = 1; i >= 0; i--) { v = 0 } if (bits.length === 1) v = bits[0] ? 1 : -1; if (bits.length === 2) v = (bits[0] ? 1 : -1) * (bits[1] ? 1 : 3); if (bits.length === 3) v = (bits[0] ? 1 : -1) * (bits[1] ? (bits[2] ? 3 : 1) : bits[2] ? 5 : 7); return v }
function ofdmFrame(bytes: Uint8Array, rate: number) {
    let code = 0
    for (let c = 0; c < 16; c++) if (W.OFDM_RATES[c] && W.OFDM_RATES[c][0] === rate) code = c
    const [, bpsc, cbps, dbps, keep] = W.OFDM_RATES[code], out: number[] = [], scale = [0, 1, Math.SQRT2, 0, Math.sqrt(10), 0, Math.sqrt(42)]
    const send = (points: number[][], guard: number) => { const t = idft(points), all = t.slice(64 - guard).concat(t); for (const [a, b] of all) out.push(a, b) }
    const symbol = (bits: number[], b: number, n: number, s: number) => { // s: which pilot sign
        const map = W.interleaver(n, b), mixed: number[] = []
        bits.forEach((v, k) => { mixed[map[k]] = v })
        const sign = W.SCRAMBLE[s % 127] ? -1 : 1, pts = W.CARRIERS.map((c: number, i: number) => { const v = mixed.slice(i * b, i * b + b), h = Math.max(1, b / 2); return [c, level(v.slice(0, h)) / scale[b], b > 1 ? level(v.slice(h)) / scale[b] : 0] })
        send(pts.concat(W.PILOTS.map((c: number, i: number) => [c, sign * W.PILOT_SIGNS[i], 0])), 16)
    }
    // Short training: every fourth carrier, so it repeats every 16 samples; then the long one, twice.
    const q = Math.sqrt(13 / 6), short = [[-24, 1], [-20, -1], [-16, 1], [-12, -1], [-8, -1], [-4, 1], [4, -1], [8, -1], [12, 1], [16, 1], [20, 1], [24, 1]].map(([c, v]) => [c, v * q, v * q]), st = idft(short)
    for (let i = 0; i < 160; i++) out.push(st[i % 64][0], st[i % 64][1])
    const lt = idft(Array.from(W.LTF as number[]).map((v, i) => [i - 26, v, 0]).filter((p) => p[0] !== 0))
    for (let i = 0; i < 160; i++) { const v = lt[(i + 32) % 64]; out.push(v[0], v[1]) }
    const head = [3, 2, 1, 0].map((k) => (code >> k) & 1).concat([0])
    for (let i = 0; i < 12; i++) head.push((bytes.length >> i) & 1)
    head.push(head.reduce((a, b) => a ^ b, 0), 0, 0, 0, 0, 0, 0)
    symbol(coded(head, '11'), 1, 48, 0)
    const symbols = Math.ceil((22 + 8 * bytes.length) / dbps), data: number[] = new Array(symbols * dbps).fill(0)
    bytes.forEach((v, i) => { for (let k = 0; k < 8; k++) data[16 + 8 * i + k] = (v >> k) & 1 })
    let r = 0x5d
    const mixed = data.map((v, i) => { const b = ((r >> 6) ^ (r >> 3)) & 1; r = ((r << 1) | b) & 0x7f; return i >= 16 + 8 * bytes.length && i < 22 + 8 * bytes.length ? 0 : v ^ b }), line = coded(mixed, keep)
    for (let s = 0; s < symbols; s++) symbol(line.slice(s * cbps, (s + 1) * cbps), bpsc, cbps, s + 1)
    return Float32Array.from(out.map((v) => v * 2.5))
}
// To `k` times the rate, by spectrum: exact for what's inside ±10 MHz.
const faster = (iq: Float32Array, k: number) => { const n = iq.length >> 1, N = 2 ** Math.ceil(Math.log2(n)), a = new Float64Array(N), b = new Float64Array(N); for (let i = 0; i < n; i++) { a[i] = iq[2 * i]; b[i] = iq[2 * i + 1] } DSP.fft(a, b); const re = new Float64Array(N * k), im = new Float64Array(N * k); for (let i = 0; i < N; i++) { const j = i < N / 2 ? i : N * k - N + i; re[j] = a[i]; im[j] = b[i] } DSP.fft(im, re); const out = new Float32Array(2 * n * k); for (let i = 0; i < n * k; i++) { out[2 * i] = re[i] / N; out[2 * i + 1] = im[i] / N } return out }

describe('wifi.js: Wi-Fi frames', () => {
    const beacon = () => W.beacon({ ssid: 'Test net ☕', bssid: '02:00:5e:10:20:30', channel: 6, seq: 77 })
    it('reads a 1 Mbit/s beacon at every rate a radio offers', () => {
        for (const [fsHz, noise] of [[11e6, 0.02], [16e6, 0.02], [20e6, 0.3], [40e6, 0.1], [80e6, 0.1]]) {
            const f = W.dsss(inNoise(W.modulateDsss(beacon(), fsHz, { cfo: 60e3 }), 3000, 3000, noise), fsHz)
            expect(f.map((x: any) => [x.rate, x.whole, x.fcsOk]), `${fsHz}`).toEqual([[1, true, true]])
            const d = W.dissect(f[0].bytes, { whole: true, channel: 6, fcs: true })
            expect([d.src, d.network.ssid, d.network.security, d.network.channel]).toEqual(['02:00:5e:10:20:30', 'Test net ☕', 'WPA2', 6])
        }
    })
    it('reads OFDM frames at all eight speeds, and at 40 and 80 MS/s', () => {
        const bytes = W.withFcs(beacon())
        for (const rate of [6, 9, 12, 18, 24, 36, 48, 54]) {
            const f = W.ofdm(DSP.shift(inNoise(ofdmFrame(bytes, rate), 700, 900, 0.01), -55e3, 20e6))
            expect(f.map((x: any) => [x.rate, x.length, x.fcsOk, x.format]), `${rate} Mbit/s`).toEqual([[rate, bytes.length, true, '802.11a/g']])
            expect(Math.abs(f[0].cfo - 55e3)).toBeLessThan(3e3)
        }
        for (const k of [2, 4]) { const g = W.demodulateSpan(DSP.shift(inNoise(faster(ofdmFrame(bytes, 12), k), 2000, 2000, 0.01), 4e6, 20e6 * k), 20e6 * k, 2441e6); expect(g.map((x: any) => [x.channel, x.rate, x.fcsOk])).toEqual([[6, 12, true]]) }
    })
    it('marks a frame the snapshot cut short, and finds nothing in noise', () => {
        const whole = inNoise(W.modulateDsss(beacon(), 16e6), 500, 0, 0.02), f = W.dsss(whole.subarray(0, whole.length * 0.7 & ~1), 16e6)
        expect([f.length, f[0].whole, f[0].fcsOk]).toEqual([1, false, false])
        expect(W.dissect(f[0].bytes, { whole: false }).info).toMatch(/cut short/)
        expect(W.demodulateSpan(silence(60000, 0.3), 20e6, 2437e6)).toEqual([])
    })
    it('survives any bytes', () => { const r = S.random(3); for (let i = 0; i < 400; i++) { const b = Uint8Array.from({ length: Math.floor(r() * 90) }, () => Math.floor(r() * 256)); if (i % 3 === 0 && b.length) b[0] = 0x80; const d = W.dissect(b, { whole: i % 2 === 0, channel: 6 }); expect(typeof d.info).toBe('string') } })
})

describe('zigbee.js, btclassic.js, ais.js', () => {
    const Z = load('zigbee'), C = load('btclassic'), I = load('ais')
    it('reads Zigbee frames, off frequency and with noise', () => {
        const b = Uint8Array.of(0x61, 0x88, 0x5a, 0x62, 0x1a, 0, 0, 0x34, 0x12, 0x09, 0x10, 0xfc, 0xff, 1, 2, 3)
        for (const [fsHz, noise, cfo] of [[4e6, 0.02, 0], [8e6, 0.18, 90e3], [16e6, 0.18, -90e3]]) {
            const f = Z.demodulate(DSP.shift(inNoise(Z.modulate(b, fsHz), 777, 900, noise), -cfo, fsHz), fsHz)
            expect(f.map((x: any) => [x.length, x.fcsOk]), `${fsHz}`).toEqual([[18, true]])
            const d = Z.dissect(f[0].bytes, { whole: true })
            expect([d.src, d.dst, d.pan]).toEqual(['1234', '0000', '1a62'])
        }
    })
    it('makes the Bluetooth specification’s sync words, and finds them', () => {
        expect([0, 0xffffff, 0x9e8b33].map((l) => C.syncWord(l).map((v: number) => `0000000${v.toString(16)}`.slice(-8)).join(''))).toEqual(['7e7041e34000000d', 'e758b5227ffffff2', '475c58cc73345e72'])
        for (const noise of [0.02, 0.12]) expect(C.demodulate(inNoise(S.classicPacket(0x4a1b2c, 8e6, 0.6, S.random(2)), 500, 500, noise), 8e6).map((x: any) => C.lapText(x.lap))).toEqual(['4A1B2C'])
    })
    it('reads a ship’s message (the example of gpsd’s AIVDM description)', () => {
        const bytes = I.fromArmour('177KQJ5000G?tO`K>RA1wUbN0TKH')
        for (const cfo of [0, 700]) { const f = I.demodulate(inNoise(I.modulate(bytes, 48000, { cfo }), 500, 500, 0.1), 48000); expect(f.map((x: any) => I.dissect(x.bytes).src)).toEqual(['477553000']) }
        const m = I.decode(bytes)
        expect([m.type, m.status, +m.lat.toFixed(3), +m.lon.toFixed(3), m.speed]).toEqual([1, 'Moored', 47.583, -122.346, 0])
    })
    it('finds nothing in noise, and survives any bytes', () => {
        const n = silence(120000, 0.5), r = S.random(8)
        expect([Z.demodulate(n, 8e6).length, C.demodulate(n, 8e6).length, I.demodulate(n, 48000).length]).toEqual([0, 0, 0])
        for (let i = 0; i < 300; i++) { const b = Uint8Array.from({ length: Math.floor(r() * 60) }, () => Math.floor(r() * 256)); expect(typeof Z.dissect(b, { whole: i % 2 === 0 }).info).toBe('string'); if (b.length > 4) expect(typeof I.dissect(b).info).toBe('string') }
    })
})

describe('ook.js: remotes and sensors', () => {
    const O = load('ook'), read = (pulses: number[][], noise = 0.05) => { const iq = inNoise(S.keying(pulses, 250e3), 5000, 5000, noise), p = O.pulses(DSP.magnitude(iq), 250e3); return O.bursts(p.pulses).map((b: any) => O.decodeBurst(b)) }
    it('reads an outdoor thermometer, below zero too', () => {
        for (const [celsius, humidity] of [[21.4, 48], [-7.3, 100]]) { const [d] = read(S.nexus(S.nexusBits({ id: 181, celsius, humidity, channel: 3 }))); expect(d.sensor).toEqual({ id: 181, channel: 3, batteryLow: false, celsius, humidity }); const back = O.decodeRecord(O.encodeRecord(d, 433.92e6)); expect(back.d.sensor).toEqual(d.sensor); expect(O.dissect(back.d, back.freq).info).toBe(`Weather sensor: ${celsius.toFixed(1)} °C, ${humidity} %, channel 3, id 181`) }
    })
    it('isn’t put off by a click in the middle', () => { const p: number[][] = S.nexus(S.nexusBits({ id: 9, celsius: 5, humidity: 60 })); p[50] = [500, 1450]; expect(read(p)[0].sensor.celsius).toBe(5) })
    it('reads a doorbell', () => { expect(read(S.ev1527('110010011000111010100100'))[0].ev1527).toEqual({ address: 0xc98ea, key: 4 }) })
})

describe('analyse.js: what is in a recording', () => {
    const what = (r: any) => r.signals.map((s: any) => [s.verdict, s.what])
    it('finds the three senders of the 433 MHz example', async () => {
        const r = await A.analyse([await S.make('remotes')])
        expect(what(r).sort()).toEqual([['decoded', 'Remote or sensor (EV1527 / PT2262), address c98ea, key 4'], ['decoded', 'Weather sensor (Nexus type), channel 2'], ['recognised', 'Data in bursts (FSK, 19.2 kbit/s)']])
        expect(r.records.map((x: any) => x.proto)).toEqual(['OOK', 'OOK'])
        expect(A.toText(r)).toMatch(/21\.4 °C, 48 %/)
    })
    it('finds everyone in the 2.4 GHz example', async () => {
        const r = await A.analyse([await S.make('band')])
        expect(what(r).map((x: any) => x[1])).toEqual(['Wi-Fi, channel 4: “Workbench example”', 'Bluetooth Low Energy adverts from 3 devices', 'Zigbee (802.15.4), channel 16', 'Bluetooth Classic: 1 connection (headphones, speakers, keyboards…)'])
        expect(r.networks.map((n: any) => [n.ssid, n.channel, n.security])).toEqual([['Workbench example', 4, 'WPA2']])
    })
    // `count` snapshots of n samples each; draw(iq, k, random) puts signals in.
    const quick = { pause: async () => undefined }
    const snaps = (fsHz: number, n: number, count: number, draw: (iq: Float32Array, k: number, r: () => number) => void, noise = 0.01) => {
        const r = S.random(3), pieces: any[] = []
        for (let k = 0; k < count; k++) { const iq = new Float32Array(2 * n); draw(iq, k, r); pieces.push({ iq: S.addNoise(iq, noise, r), hz: 2428e6, time: 1000 + 50 * k }) }
        return R.fromPieces(pieces, { name: 'Snapshots', fs: fsHz })
    }
    const adverts = (fsHz: number) => (iq: Float32Array, k: number, r: () => number) => { if (k % 3 === 0) S.mix(iq, S.advert({ name: 'Fake Tag', addr: 'c0:ff:ee:12:34:56', fs: fsHz, amp: 0.5 }), Math.floor(300 + 1500 * r()), -1.97e6, fsHz) }
    const summary = (rep: any) => rep.signals.map((s: any) => `${s.verdict}: ${s.what}, ${s.count}`)

    it('knows an advert that a snapshot cut off, and leaves out the clicks as signals switch', async () => {
        for (const [fsHz, n] of [[40e6, 8190], [80e6, 16380]]) for (const noise of [0.004, 0.02]) {
            const rep = await A.analyse([snaps(fsHz, n, 30, adverts(fsHz), noise)], quick)
            expect(summary(rep), `${fsHz} ${noise}`).toEqual(['recognised: Bluetooth Low Energy adverts (cut off), 10'])
            expect(rep.signals[0].details[0]).toMatch(/lasts 205 µs, less than many adverts/)
        }
        // Together with a rate that has them whole, it's one signal, with the details of the whole ones.
        const both = await A.analyse([snaps(16e6, 8190, 30, adverts(16e6)), snaps(40e6, 8190, 30, adverts(40e6))], quick)
        expect(summary(both)).toEqual(['decoded: Bluetooth Low Energy adverts from 1 device, 20'])
        expect(both.signals[0].details).toEqual(['c0:ff:ee:12:34:56: ADV_IND, "Fake Tag"'])
        expect(both.signals[0].evidence.join()).toMatch(/10 packets with a right check sum.*10 cut off/)
    })

    it('names the boards that talk over ESP-NOW', async () => {
        // An action frame for everyone, with Espressif's element in it (221, length, 18:fe:34, 4, version 1).
        const body = ascii('hello'), frame = W.withFcs(Uint8Array.from([0xd0, 0, 0, 0, ...Array(6).fill(255), 2, 0, 0x5e, 0x10, 0x20, 0x31, ...Array(6).fill(255), 0x10, 0, 127, 0x18, 0xfe, 0x34, 1, 2, 3, 4, 221, 5 + body.length, 0x18, 0xfe, 0x34, 4, 1, ...body]))
        const rep = await A.analyse([snaps(40e6, 24000, 6, (iq, k) => { if (k % 2) S.mix(iq, W.modulateDsss(frame, 40e6, { amp: 0.4 }), 500, 2427e6 - 2428e6, 40e6) })], quick)
        expect(rep.signals[0].what).toBe('Wi-Fi, channel 4')
        expect(rep.signals[0].details).toEqual(['ESP-NOW (Espressif boards talking directly) from 02:00:5e:10:20:31: 3 frames', '1 sender heard'])
    })

    it('tells what never stops from packets, and a thin line from both', async () => {
        let ph = 0, v = 0
        const video = (iq: Float32Array, _k: number, r: () => number) => { for (let i = 0; i < iq.length; i += 2) { v = v * 0.9 + (r() - 0.5) * 0.9; ph += (TAU * (v * 3e6 + 3e6)) / 16e6; iq[i] += 0.3 * Math.cos(ph); iq[i + 1] += 0.3 * Math.sin(ph) } }
        const line = (iq: Float32Array) => { for (let i = 0; i < iq.length; i += 2) { iq[i] += 0.05 * Math.cos((TAU * 6 * i) / 32); iq[i + 1] += 0.05 * Math.sin((TAU * 6 * i) / 32) } }
        const wide = await A.analyse([snaps(16e6, 16380, 20, video)], quick)
        expect(summary(wide)).toEqual(['unknown: A wide signal that never stops, undefined'])
        expect([A.when(wide.signals[0]), Math.round(wide.signals[0].hz / 1e6)]).toEqual(['always on', 2431])
        const thin = await A.analyse([snaps(16e6, 16380, 20, (iq, k, r) => { line(iq); adverts(16e6)(iq, k, r) })], quick)
        expect(summary(thin)).toEqual(['decoded: Bluetooth Low Energy adverts from 1 device, 7'])
        expect(thin.notes.join()).toMatch(/A thin line at 2434 MHz that never stops was left out/)
        expect((await A.analyse([snaps(16e6, 16380, 20, () => undefined), snaps(40e6, 16380, 20, () => undefined)], quick)).signals).toEqual([])
    })

    // What a real ESP32-S3 does to a snapshot (measured 2026-12-29): while something strong sends, its gain
    // starts over every 13 µs, at full and clipping for half a microsecond, and jumps to another value, noise
    // and all; the line in the middle moves with it.
    const restless = (iq: Float32Array, fsHz: number, r: () => number) => {
        const every = Math.round(13e-6 * fsHz), clip = Math.round(0.5e-6 * fsHz), lim = (v: number) => Math.max(-1, Math.min(1, v))
        for (let i = 0, g = 1, dc = 0; i < iq.length / 2; i++) {
            if (i % every === 0) { g = 0.25 + 1.2 * r(); dc = 0.03 * (r() - 0.5) }
            const k = i % every < clip ? 12 : g
            iq[2 * i] = lim(iq[2 * i] * k + dc); iq[2 * i + 1] = lim(iq[2 * i + 1] * k - dc)
        }
        return iq
    }
    // Bluetooth Classic at 2 and 3 Mbit/s: a step of phase each microsecond, pulses with rolled-off edges.
    const phased = (fsHz: number, symbols: number, eighths: boolean, r: () => number) => {
        const T = fsHz / 1e6, x = new Float32Array(2 * symbols * T), pulse = (t: number) => (Math.abs(t) < 1e-9 ? 1 : Math.abs(Math.abs(0.8 * t) - 1) < 1e-6 ? (Math.PI / 4) * Math.sin(Math.PI * t) / (Math.PI * t) : (Math.sin(Math.PI * t) / (Math.PI * t)) * Math.cos(0.4 * Math.PI * t) / (1 - (0.8 * t) ** 2))
        for (let k = 0, ph = 0; k < symbols; k++) {
            ph += eighths ? (Math.PI / 4) * Math.floor(8 * r()) : Math.PI / 4 + (Math.PI / 2) * Math.floor(4 * r())
            for (let i = Math.max(0, (k - 4) * T); i < Math.min(symbols * T, (k + 4) * T); i++) { const v = 0.35 * pulse(i / T - k); x[2 * i] += v * Math.cos(ph); x[2 * i + 1] += v * Math.sin(ph) }
        }
        return x
    }
    const coin = (n: number, r: () => number) => Array.from({ length: n }, () => (r() < 0.5 ? '0' : '1')).join('')

    it('reads through a gain that starts over every 13 µs, and finds nothing that isn’t there', async () => {
        for (const fsHz of [16e6, 40e6]) {
            const n = 16380, rep = await A.analyse([snaps(fsHz, n, 24, (iq, k, r) => {
                const at = Math.floor(n * 0.05 + n * 0.1 * r())
                if (k % 4 === 0) S.mix(iq, S.advert({ name: 'Fake Tag', addr: 'c0:ff:ee:12:34:56', fs: fsHz, amp: 0.4 }), at, -2e6 + 12e4, fsHz)
                if (k % 4 === 1) S.mix(iq, S.classicPacket(0x5a1c2e, fsHz, 0.4, r), at, 3e6 - 11e4, fsHz)
                S.addNoise(iq, 0.01, r)
                if (k % 4 < 2) restless(iq, fsHz, r)
            }, 0.004)], quick)
            expect(summary(rep), `${fsHz}`).toEqual(['decoded: Bluetooth Low Energy adverts from 1 device, 6', 'recognised: Bluetooth Classic: 1 connection (headphones, speakers, keyboards…), 6'])
        }
    })

    it('knows Bluetooth and Wi-Fi by the middle of a packet', async () => {
        const W = load('wifi'), middle = (x: Float32Array, fsHz: number, n: number, from = 300e-6) => x.subarray(2 * Math.round(from * fsHz), 2 * (Math.round(from * fsHz) + n))
        const kinds = async (fsHz: number, draw: (r: () => number) => [Float32Array, number]) => {
            const rep = await A.analyse([snaps(fsHz, 16380, 6, (iq, _k, r) => { const [x, hz] = draw(r); S.mix(iq, x, x.length > 26000 ? 0 : 3000, hz, fsHz); S.addNoise(iq, 0.008, r); restless(iq, fsHz, r) }, 0.004)], quick)
            return rep.signals.map((s: any) => `${s.what} | ${s.evidence.join(' | ')}`)
        }
        const inside = 'Bluetooth: packets inside connections | 6 '
        expect(await kinds(16e6, (r) => [phased(16e6, 500, false, r), 3e6])).toEqual([expect.stringContaining(`${inside}in steps of phase`)])
        expect(await kinds(16e6, (r) => [phased(16e6, 500, true, r), -4e6])).toEqual([expect.stringContaining(`${inside}in steps of phase`)])
        expect(await kinds(16e6, (r) => [S.fsk(coin(500, r), 16e6, 1e6, 250e3, 0.35), 4e6])).toEqual([expect.stringContaining(`${inside}at 1 Mbit/s`)])
        expect(await kinds(16e6, (r) => [S.fsk(coin(800, r), 16e6, 2e6, 500e3, 0.35), 4e6])).toEqual([expect.stringContaining(`${inside}at 2 Mbit/s`)])
        // A frame of 802.11b without its start: whole, and the edge of a channel 11 MHz away.
        const frame = (fsHz: number) => W.modulateDsss(W.beacon({ ssid: 'Workbench example' }), fsHz, { amp: 0.35 })
        for (const [fsHz, hz] of [[40e6, 0], [16e6, 1e6], [16e6, 11e6]]) expect(await kinds(fsHz, () => [middle(frame(fsHz), fsHz, 16380), hz]), `${fsHz} ${hz}`).toEqual([expect.stringMatching(/^Wi-Fi: frames without their start \| 6 with the same eleven chips every microsecond/)])
    })

    it('makes one card of what two looks heard, and says on how many channels', async () => {
        const W = load('wifi'), hop = [-4e6, 3e6, 4e6], frame = (fsHz: number) => W.modulateDsss(W.beacon({ ssid: 'Workbench example' }), fsHz, { amp: 0.35 }).subarray(2 * Math.round(300e-6 * fsHz))
        const look = (fsHz: number) => snaps(fsHz, 16380, 12, (iq, k, r) => { if (k % 4 === 3) S.mix(iq, frame(fsHz).subarray(0, 2 * 16380), 0, 0, fsHz); else S.mix(iq, S.fsk(coin(300, r), fsHz, 1e6, 250e3, 0.3), 1500, hop[k % 4], fsHz) }, 0.01)
        const rep = await A.analyse([look(16e6), look(40e6)], quick), [blue, wifi] = rep.signals
        expect(summary(rep)).toEqual(['recognised: Bluetooth: packets inside connections, 18', 'recognised: Wi-Fi: frames without their start, 6'])
        expect([A.where(blue), blue.band, blue.evidence]).toEqual(['3 channels from 2424 to 2432 MHz', '', ['18 at 1 Mbit/s: two frequencies, 1 MHz wide']])
        // The Wi-Fi channel is 22 MHz wide, and only the look at 40 MS/s has it whole.
        expect(A.where(wifi)).toMatch(/^2428 MHz, (1[6-9]|2[0-4]) MHz wide$/)
        expect(wifi.details.join()).not.toMatch(/40 MS\/s shows it whole/)
        expect(A.toText(rep)).toMatch(/Recognised: Bluetooth: packets inside connections\n {2}3 channels from 2424 to 2432 MHz, 18 bursts of about 30\d µs\n/)
    })

    it('says when it was the radio’s gain that spoiled an advert', async () => {
        // Each restart leaves 1.2 µs at full scale that have nothing to do with the packet.
        const spoil = (iq: Float32Array, r: () => number) => { for (let i = 0; i < 16380; i += 208) { const f = 0.4 * (r() - 0.5), p = TAU * r(); for (let j = i; j < Math.min(16380, i + 19); j++) { iq[2 * j] = Math.sign(Math.cos(p + f * (j - i))); iq[2 * j + 1] = Math.sign(Math.sin(p + f * (j - i))) } } }
        const rep = await A.analyse([snaps(16e6, 16380, 12, (iq, k, r) => { adverts(16e6)(iq, k, r); if (k % 3 === 0) spoil(iq, r) }, 0.004)], quick)
        expect(summary(rep)).toEqual(['recognised: Bluetooth Low Energy adverts (spoiled by the automatic gain), 4'])
        expect(rep.signals[0].evidence.join()).toMatch(/4 spoiled by the radio’s automatic gain/)
    })

    it('leaves out the board’s own lines, though they flicker', async () => {
        const rep = await A.analyse([snaps(16e6, 16380, 20, (iq, k, r) => { const off = 4000 + Math.floor(9000 * r()); for (let i = 0; i < 16380; i++) if (i < off || i > off + 1500) { iq[2 * i] += 0.025 * Math.cos(TAU * 0.25 * i + k); iq[2 * i + 1] += 0.025 * Math.sin(TAU * 0.25 * i + k) } }, 0.02)], quick)
        expect(rep.signals).toEqual([])
        expect(rep.notes.join()).toMatch(/A thin line at 2432 MHz that never stops was left out/)
    })

    it('names the FM station and the TV picture', async () => {
        expect(what(await A.analyse([await S.make('fm')], { seconds: 4 }))).toEqual([['decoded', 'FM radio station “EXAMPLE”']])
        const r = await A.analyse([await S.make('tv')], { seconds: 0.4 })
        expect(what(r)).toEqual([['decoded', 'Analogue TV, 625 lines (PAL)']])
        expect(r.signals[0].tv).toBe(true)
    }, 20000)
    it('recognises LoRa by its sweeps', async () => {
        for (const [sf, bw, fsHz] of [[7, 125e3, 1e6], [9, 125e3, 250e3], [10, 250e3, 1.024e6]]) {
            const N = 2 ** sf, T = N / bw, r = S.random(sf), up = (k: number) => { const n = Math.round(T * fsHz), x = new Float32Array(2 * n); let ph = 0; for (let i = 0; i < n; i++) { const f = (((k / N + i / n) % 1) - 0.5) * bw; ph += (TAU * f) / fsHz; x[2 * i] = 0.4 * Math.cos(ph); x[2 * i + 1] = 0.4 * Math.sin(ph) } return x }
            const iq = new Float32Array(2 * Math.round(fsHz * (0.06 + 30 * T)))
            for (let s = 0; s < 26; s++) S.mix(iq, up(s < 8 ? 0 : Math.floor(r() * N)), Math.round((0.02 + s * T) * fsHz), 60e3 * (fsHz > 5e5 ? 1 : 0), fsHz)
            const a = await analyse(S.addNoise(iq, 0.03, r), fsHz, 868.1e6)
            expect(what(a), `SF${sf}`).toEqual([['recognised', `LoRa, SF${sf}, ${bw / 1e3} kHz wide`]])
        }
    }, 20000)
    it('counts aircraft and ships', async () => {
        const Q = load('adsb'), m = new Float32Array(2 * 200000), msgs = ['8D4840D6202CC371C32CE0576098', '8D40621D58C382D690C8AC2863A7', '8D40621D58C386435CC412692AD6']
        msgs.forEach((h, k) => { const x = Q.modulate(Q.fromHex(h), { amp: 0.5 }); for (let i = 0; i < x.length; i++) m[2 * (20000 + 50000 * k + i)] += x[i] })
        const a = await analyse(S.addNoise(m, 0.01, S.random(4)), 2e6, 1090e6)
        expect(what(a)).toEqual([['decoded', 'Aircraft (ADS-B): 2 planes']])
        expect(a.records.length).toBe(3)
        const I = load('ais'), fsHz = 250e3, iq = new Float32Array(2 * fsHz)
        S.mix(iq, I.modulate(I.fromArmour('177KQJ5000G?tO`K>RA1wUbN0TKH'), fsHz, { amp: 0.4 }), 50000, -25e3, fsHz)
        S.mix(iq, I.modulate(I.fromArmour('177KQJ5000G?tO`K>RA1wUbN0TKH'), fsHz, { amp: 0.4 }), 150000, 25e3, fsHz)
        const b = await analyse(S.addNoise(iq, 0.01, S.random(4)), fsHz, 162e6)
        expect(what(b).sort()).toEqual([['decoded', 'Ships (AIS channel A): 1 ship'], ['decoded', 'Ships (AIS channel B): 1 ship']])
    }, 20000)
    it('recognises digital TV and radio by the length of their symbols', async () => {
        for (const [us, fsHz, hz, name] of [[896, 2.4e6, 498e6, /DVB-T or T2 digital TV \(8K\)/], [1000, 2.048e6, 225.648e6, /DAB\+/]] as any[]) {
            const N = 4096, r = S.random(6), Tu = (us * fsHz) / 1e6, guard = Tu / 4, n = Math.round(fsHz * 0.12), iq = new Float32Array(2 * n), wide = us === 1000 ? 768 : 1100
            for (let t0 = 0; t0 < n; t0 += Tu + guard) {
                const re = new Float64Array(N), im = new Float64Array(N)
                for (let c = -wide; c <= wide; c++) if (c) { re[(c + N) % N] = r() < 0.5 ? 1 : -1; im[(c + N) % N] = r() < 0.5 ? 1 : -1 }
                DSP.fft(re, im)
                for (let i = Math.ceil(t0); i < Math.min(n, t0 + Tu + guard); i++) { const u = (((i - t0 - guard) / Tu) * N + N) % N, k = Math.floor(u), f = u - k, j = (k + 1) % N; iq[2 * i] = 0.004 * (re[k] * (1 - f) + re[j] * f); iq[2 * i + 1] = 0.004 * (im[k] * (1 - f) + im[j] * f) }
            }
            const a = await analyse(S.addNoise(iq, 0.01, r), fsHz, hz)
            expect(a.signals[0].what).toMatch(name)
        }
    }, 20000)
    it('tells speech on AM from a bare carrier, and says when there is nothing', async () => {
        const fsHz = 250e3, n = fsHz, am = new Float32Array(2 * n), bare = new Float32Array(2 * n)
        for (let i = 0; i < n; i++) { const t = i / fsHz, v = 0.2 * (1 + 0.5 * Math.sin(TAU * 700 * t) * Math.sin(TAU * 3 * t) + 0.3 * Math.sin(TAU * 1900 * t)); am[2 * i] = v * Math.cos(TAU * 40e3 * t); am[2 * i + 1] = v * Math.sin(TAU * 40e3 * t); bare[2 * i] = 0.2 * Math.cos(TAU * 40e3 * t); bare[2 * i + 1] = 0.2 * Math.sin(TAU * 40e3 * t) }
        expect(what(await analyse(S.addNoise(am, 0.01, S.random(1)), fsHz, 125e6))).toEqual([['recognised', 'AM: speech or music']])
        expect(what(await analyse(S.addNoise(bare, 0.01, S.random(1)), fsHz, 125e6))).toEqual([['recognised', 'A plain carrier']])
        const none = await analyse(silence(n, 0.05), fsHz, 125e6)
        expect(none.signals).toEqual([])
        expect(A.toText(none)).toMatch(/Nothing but noise/)
    }, 20000)
    it('stops when asked', async () => { await expect(A.analyse([await S.make('remotes')], { cancelled: () => true })).rejects.toMatchObject({ cancelled: true }) })
})

describe('records.js and pcap.js: the new packets in a capture file', () => {
    it('gives the same rows back', () => {
        const Z = load('zigbee'), I = load('ais'), t = Date.UTC(2026, 11, 29, 10), bytes = W.withFcs(W.beacon({ ssid: 'Home', channel: 11, bssid: '02:00:5e:10:20:30' })), z = Uint8Array.of(0x03, 0x08, 0x21, 0xff, 0xff, 0xff, 0xff, 0x07), c = Z.crc(z), whole = Uint8Array.from(Array.from(z).concat([c & 255, c >> 8]))
        const rows = [
            M.fromWifi({ bytes, whole: true, fcsOk: true, channel: 11, rate: 1, format: '802.11b', length: bytes.length, snr: 20 }, t),
            M.fromWifi({ bytes: bytes.slice(0, 40), whole: false, fcsOk: false, channel: 11, rate: 1, format: '802.11b', length: bytes.length, snr: 20 }, t + 1),
            M.fromZigbee({ bytes: whole, whole: true, fcsOk: true, channel: 15 }, t + 2),
            M.fromClassic({ lap: 0x4a1b2c, hz: 2441e6 }, t + 3),
            M.fromAis(I.fromArmour('177KQJ5000G?tO`K>RA1wUbN0TKH'), undefined, t + 4),
        ]
        const back = P.read(M.toFile(rows)).map((p: any) => M.fromFile(p))
        const row = (r: any) => [r.proto, r.src, r.dst, r.info, r.len, Math.round(r.time)]
        expect(back.map(row)).toEqual(rows.map(row))
        expect(back[0].network.ssid).toBe('Home')
        expect(rows[2].info).toMatch(/Beacon request/)
    })
})

describe('espsdr.js: the stream without gaps', () => {
    const E = load('espsdr')
    // A frame as the firmware sends it: little endian, Q negated, CRC-32 (here from Node's zlib) at the end.
    const frame = (number: number, index: number, iq: Float32Array, bits = 8) => {
        const n = iq.length / 2, size = (n * bits) / 4, f = Buffer.alloc(28 + size), k = 2 ** (bits - 1), q = (v: number) => Math.max(-k, Math.min(k - 1, Math.round(v * k)))
        f.write('IQS1'); f.writeUInt32LE(number, 4); f.writeUInt32LE(index, 8); f.writeUInt16LE(n, 16); f[18] = bits; f.writeUInt16LE(64, 20)
        for (let i = 0; i < n; i++) { const a = q(iq[2 * i]), b = q(-iq[2 * i + 1]); if (bits === 16) { f.writeInt16LE(a, 24 + 4 * i); f.writeInt16LE(b, 26 + 4 * i) } else if (bits === 8) { f.writeInt8(a, 24 + 2 * i); f.writeInt8(b, 25 + 2 * i) } else f[24 + i] = (a & 15) | ((b & 15) << 4) }
        f.writeUInt32LE((zlib as any).crc32(f.subarray(0, 24 + size)), 24 + size)
        return new Uint8Array(f)
    }
    const wave = (from: number, n: number) => { const x = new Float32Array(2 * n); for (let i = 0; i < n; i++) { x[2 * i] = 0.7 * Math.cos(0.1 * (from + i)); x[2 * i + 1] = 0.7 * Math.sin(0.1 * (from + i)) } return x }
    const glue = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))))

    it('puts frames together, however the bytes arrive, at 4, 8 and 16 bits', () => {
        for (const [bits, err] of [[4, 0.13], [8, 0.008], [16, 0.0001]]) for (const cut of [1, 7, 313, 1e6]) {
            const bytes = glue([ascii('IQS 16000000 64 8\n'), frame(0, 0, wave(0, 200), bits), frame(1, 200, wave(200, 200), bits), frame(2, 400, wave(400, 100), bits), ascii('IQSEND 0 0 3 32000 2000 0 0 3 0 0 0 1\n')]), p = new E.IqsParser(), got: number[] = []
            let end: any = null, gaps = 0
            for (let i = 0; i < bytes.length; i += cut) { const o = p.push(bytes.subarray(i, i + cut)); for (const r of o.runs) { gaps += r.gap; r.iq.forEach((v: number) => got.push(v)) } end = o.ended || end }
            expect([got.length, gaps, p.bad, p.lost, end && end.status]).toEqual([1000, 0, 0, 0, '0'])
            const want = wave(0, 500)
            let worst = 0
            for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(got[i] - want[i]))
            expect(worst).toBeLessThan(err)
        }
    })

    it('counts what was lost, and leaves out a damaged frame', () => {
        const bad = frame(1, 100, wave(100, 100)); bad[60] ^= 4
        const p = new E.IqsParser(), o = p.push(glue([frame(0, 0, wave(0, 100)), bad, frame(2, 200, wave(200, 100)), frame(4, 400, wave(400, 100))]))
        expect(o.runs.map((r: any) => [r.index, r.n, r.gap])).toEqual([[0, 100, 0], [200, 100, 100], [400, 100, 100]])
        expect([p.bad, p.lost]).toEqual([1, 200])
    })

    it('survives any bytes', () => {
        const r = S.random(4), p = new E.IqsParser()
        for (let i = 0; i < 300; i++) { const b = Uint8Array.from({ length: Math.floor(r() * 400) }, () => Math.floor(r() * 256)); if (i % 3 === 0 && b.length > 30) b.set(ascii('IQS1'), 5); expect(p.push(b).runs).toEqual([]) }
        expect(p.buf.length).toBeLessThan(2000)
    })
})

describe('live.js: what a running radio hears', () => {
    const { Live, decoderFor } = load('live')
    const play = async (rec: any, size: number) => { const l = new Live(), out: any[] = []; for (let at = 0; at < rec.n;) { const r = await rec.read(at, size); out.push(...l.feed({ iq: r.iq, fs: rec.fs, hz: r.hz, time: 1e12 + (at / rec.fs) * 1000, gap: at === 0 || r.segment.start === at })); at += r.n } return out }

    it('hears everyone in snapshots of the 2.4 GHz band', async () => {
        const out = await play(await S.make('band'), 16380), names = new Set(out.filter((o) => o.heard).map((o) => `${o.heard.kind} ${o.heard.name || o.heard.id}`))
        for (const n of ['ble Kitchen scale', 'ble Example watch', 'ble Desk lamp', 'wifi Workbench example']) expect(names).toContain(n)
        expect([...names].some((n) => /^wpan /.test(n)) && [...names].some((n) => /^bt /.test(n))).toBe(true)
        expect(out.every((o) => o.rec && o.rec.proto)).toBe(true)
    })

    it('hears a remote once for each press, whatever the block sizes', async () => {
        for (const size of [7500, 65536]) {
            const heard = (await play(await S.make('remotes'), size)).filter((o) => o.heard).map((o) => o.heard.name)
            expect(heard.filter((n) => /EV1527 key 4/.test(n)).length).toBe(2) // pressed twice, 3.5 s apart
            expect(heard.filter((n) => /Weather sensor, channel 2/.test(n)).length).toBe(1)
        }
    })

    it('hears a ship once, though its windows overlap', () => {
        const fsSea = 240e3, I = load('ais'), bytes = I.fromArmour('177KQJ5000G?tO`K>RA1wUbN0TKH'), iq = silence(fsSea * 1.5, 0.02), l = new Live(), out: any[] = []
        S.mix(iq, I.modulate(bytes, fsSea, { cfo: 0 }), Math.round(fsSea * 0.42), 161.975e6 - 162e6, fsSea)
        for (let i = 0; i < iq.length; i += 16384) out.push(...l.feed({ iq: iq.subarray(i, i + 16384), fs: fsSea, hz: 162e6, time: 1e12 + (i / 2 / fsSea) * 1000, gap: i === 0 }))
        expect(out.map((o) => o.heard.id)).toEqual(['477553000'])
    })

    it('says what it tries where', () => {
        expect([[16e6, 2428e6], [8e6, 2428e6], [250e3, 2440e6], [2e6, 1090e6], [2.4e6, 1090e6], [2.048e6, 162e6], [250e3, 433.92e6], [2.4e6, 1.5e9]].map(([f, hz]) => decoderFor({ fs: f, hz })))
            .toEqual(['Wi-Fi, Bluetooth and Zigbee', 'Bluetooth and Zigbee', 'None at this rate', 'ADS-B (Mode S)', 'ADS-B needs 2 MS/s', 'Ships (AIS)', 'On-off keyed remotes and sensors', 'None at this frequency'])
    })
})

describe('radio.js: the engine', () => {
    it('catches up after the computer\'s sound stood still, without a silence', () => {
        const queued: { at: number, n: number }[] = []
        class AudioContext {
            currentTime = 0; state = 'running'; destination = {}
            createGain() { return { gain: { value: 0 }, connect() {} } }
            createBuffer(_: number, n: number) { return { n, copyToChannel() {} } }
            createBufferSource() { return { buffer: null as any, connect() {}, start(at: number) { queued.push({ at: Math.round(at * 48000), n: this.buffer.n }) } } }
            resume() { return Promise.resolve() }
        }
        const speaker = new (load('radio').Speaker)({ AudioContext }), block = new Float32Array(960)
        // Blocks of 20 ms at their pace; the sound's own clock runs, stands still for 1.5 s, and runs again.
        const play = (seconds: number, running: boolean) => { for (let k = 0; k < seconds * 50; k++) { speaker.push(block, block); if (running) speaker.ac.currentTime += 0.02 } }
        play(2, true)
        expect([speaker.ahead < 0.3, speaker.dropped]).toEqual([true, 0])
        play(1.5, false)
        expect(speaker.ahead).toBeGreaterThan(0.95)
        play(2, true)
        expect(speaker.ahead).toBeLessThan(0.3)
        expect(speaker.breaks).toBe(0)
        const before = speaker.dropped
        play(2, true)
        expect(speaker.dropped).toBe(before) // once, not over and over
        for (let k = 1; k < queued.length; k++) expect(queued[k].at).toBe(queued[k - 1].at + queued[k - 1].n)
    })

    const E = load('radio')
    const ramp = (n: number, from = 0) => Float32Array.from({ length: 2 * n }, (_, i) => (((from + (i >> 1)) % 200) - 100) / 128)
    // Object Storage and the home folder, as the app sees them.
    const desk = (objects = true) => {
        const files = new Map<string, Uint8Array>(), bytesOf = async (d: any) => (typeof d === 'string' ? ascii(d) : new Uint8Array(await new Response(d).arrayBuffer()))
        const store = { isSupported: () => true, locate: (p: string) => { const m = /^\/mnt\/objects\/([^/]+)\/?(.*)$/.exec(p); return m && { bucket: m[1], key: m[2] } }, createBucket: async () => undefined, putObject: async (b: string, k: string, d: any) => { files.set(`/mnt/objects/${b}/${k}`, await bytesOf(d)) }, deleteObject: async (b: string, k: string) => { files.delete(`/mnt/objects/${b}/${k}`) } }
        const vfs = { existsSync: (p: string) => files.has(p) || [...files.keys()].some((f) => f.startsWith(`${p}/`)), writeFileSync: (p: string, d: any) => { files.set(p, new Uint8Array(d)) }, readdirSync: (p: string) => [...files.keys()].filter((f) => f.startsWith(`${p}/`)).map((f) => f.slice(p.length + 1)), statSync: (p: string) => ({ size: files.get(p)!.length, mtime: 0 }), unlinkSync: (p: string) => { files.delete(p) }, openAsBlob: async (p: string) => new Blob([files.get(p) as any]) }
        return { files, ctx: { platform: { host: { getObjectStorage: () => (objects ? store : null) } }, fs: vfs, HOME: '/home/user1', mkdirp: () => undefined, announce: () => undefined } }
    }

    it('keeps the last seconds of one place, with their gaps', async () => {
        const ring = new E.Ring({ format: 'ci8', seconds: 1 }), push = (from: number, hz = 100e6, gap = false) => ring.push({ iq: ramp(100, from), fs: 1000, hz, time: from, gap })
        for (let i = 0; i < 25; i++) push(i * 100, 100e6, i === 0 || i === 20)
        expect(ring.n).toBe(1100) // no less than a second
        const rec = ring.recording(), a = await rec.read(0, 2000), b = await rec.read(a.n, 2000)
        expect(rec.segments.map((s: any) => [s.start, s.count])).toEqual([[0, 600], [600, 500]])
        expect([Math.round(a.iq[0] * 128), Math.round(b.iq[0] * 128)]).toEqual([(1400 % 200) - 100, (2000 % 200) - 100])
        push(2500, 101e6)
        expect([ring.n, ring.recording().segments.length, ring.recording().hz]).toEqual([100, 1, 101e6]) // tuned elsewhere: only that
    })

    it('plays a recording at its own pace, in order, and from where it is told', async () => {
        const rec = R.fromPieces([{ iq: ramp(60000), hz: 1e6 }], { name: 'x', fs: 200e3 }), p = new E.Player(rec), got: any[] = []
        p.loop = false
        const t0 = Date.now()
        await p.run({ stopped: () => false, onBlock: (b: any) => { got.push([b.at, b.iq.length / 2, b.gap]) } })
        expect(Date.now() - t0).toBeGreaterThan(230) // 0.3 s of signal, less the last block
        expect(got[0]).toEqual([0, got[0][1], true])
        got.slice(1).forEach(([at, , gap], i) => expect([at, gap]).toEqual([got[i][0] + got[i][1], false]))
        expect([got[got.length - 1][0] + got[got.length - 1][1], p.ended]).toEqual([60000, true])
        got.length = 0; p.seek(0.25)
        await p.run({ stopped: () => got.length > 0, onBlock: (b: any) => { got.push([b.at, b.gap]) } })
        expect(got[0]).toEqual([50000, true])
    })

    it('records exactly what came, says where the gaps are, and finds a free name', async () => {
        const { files, ctx } = desk(), d = new E.Desk({ format: 'cu8' }), parts = [0, 1, 2, 3].map((i) => R.FORMATS.cu8.decode(Uint8Array.from({ length: 4000 }, (_, k) => (k * 7 + i * 31) & 255)))
        for (let round = 0; round < 2; round++) {
            d.tape = await E.Tape.begin(ctx, { format: 'cu8', fs: 2.4e6, hz: 98e6, hw: 'RTL-SDR' })
            parts.forEach((iq, i) => d.feed({ iq, fs: 2.4e6, hz: 98e6, time: 1e12 + i, gap: i === 0 || i === 2 }))
            const t = d.tape; d.tape = null
            const r = await t.finish(), data = files.get(r.path.replace(/meta$/, 'data'))!, meta = JSON.parse(Buffer.from(files.get(r.path)!).toString())
            expect(data).toEqual(Uint8Array.from(parts.flatMap((iq) => Array.from(R.FORMATS.cu8.encode(iq) as Uint8Array))))
            expect(meta.captures.map((c: any) => c['core:sample_start'])).toEqual([0, 4000])
            expect([meta.global['core:datatype'], meta.global['core:sample_rate'], meta.global['core:hw'], r.folder]).toEqual(['cu8', 2.4e6, 'RTL-SDR', '/mnt/objects/radio'])
        }
        expect(files.size).toBe(4)
        const list = E.listRecordings(ctx)
        expect(list.length).toBe(2)
        expect((await E.openFile(ctx, list[0].path)).n).toBe(8000)
        await E.removeRecording(ctx, list[0].path)
        expect(files.size).toBe(2)
    })

    it('ends a recording when the rate changes, and uses the home folder without Object Storage', async () => {
        const { files, ctx } = desk(false), d = new E.Desk({ format: 'ci8' })
        let ended: any = null
        d.onEnd = (t: any) => { ended = t }
        d.tape = await E.Tape.begin(ctx, { format: 'ci8', fs: 1e6, hz: 433.92e6, hw: '' })
        d.feed({ iq: ramp(500), fs: 1e6, hz: 433.92e6, time: 1, gap: true })
        d.feed({ iq: ramp(500), fs: 2e6, hz: 433.92e6, time: 2, gap: true })
        expect([d.tape, ended.seconds]).toEqual([null, 0.0005])
        const r = await ended.finish()
        expect([r.folder, r.bytes, files.size]).toEqual(['/home/user1/Radio', 1000, 2])
        const empty = await E.Tape.begin(ctx, { format: 'ci8', fs: 1e6, hz: 0, hw: '' })
        await expect(empty.finish()).rejects.toThrow(/Nothing was recorded/)
    })

    it('never shows samples from before the dongle was tuned', async () => {
        // Four reads are under way at once: those asked for before a retune carry the old frequency.
        let hz = 0, rate = 0, busy: Promise<any> = Promise.resolve(), n = 0
        const radio = { setSampleRate: async (r: number) => (rate = r), resetBuffer: async () => undefined, setCenterFrequency: async (f: number) => { hz = f }, setGain: async () => undefined, readSamples: (k: number) => { const p = busy.then(() => new Promise((r) => setTimeout(r, 2))).then(() => ({ data: new Uint8Array(2 * k).fill(hz / 1e6).buffer })); busy = p; return p } }
        const got: any[] = []
        await E.rtlStream(radio, { want: () => ({ mhz: n < 6 ? 100 : 120, rate: 2.4e6, gain: null }), stopped: () => n >= 14, onBlock: (b: any) => { n++; got.push([b.hz / 1e6, Math.round(b.iq[0] * 128 + 127.4), b.gap]) }, block: 64 })
        got.forEach(([want, was]) => expect(was).toBe(want))
        expect(got.map((g) => g[2])).toEqual(got.map((_, i) => i === 0 || i === 6))
        expect(rate).toBe(2.4e6)
    })

    // An S3 that sends a talker (NFM, 1 kHz) in frames of 512 samples; `script` says per read what comes.
    const streamer = (script: any[]) => {
        const fsHz = 250e3, frame = (index: number) => { const iq = new Float32Array(1024); for (let i = 0; i < 512; i++) { const x = (index + i) / fsHz, p = TAU * 20e3 * x + 2.5 * Math.sin(TAU * 1000 * x); iq[2 * i] = 0.5 * Math.cos(p); iq[2 * i + 1] = 0.5 * Math.sin(p) } return { iq, n: 512, index, gap: 0 } }
        const calls: string[] = []
        let index = 0
        const sdr = {
            gain: async () => undefined, stopStream: async () => { calls.push('stop') },
            startStream: async ({ mhz, rate }: any) => { calls.push('start'); index = 0; return { rate, bits: 8, mhz } },
            readStream: async () => { const s = script.shift() || {}, runs: any[] = []; for (const skip of s.frames || []) { const f = frame(index + skip); f.gap = skip; index += skip + 512; runs.push(f) } return { runs, ended: s.ended ? { status: s.ended, detail: '' } : null, lost: 0, bad: 0 } },
        }
        return { sdr, calls, blocks: [] as any[], run(this: any) { return E.espStream(sdr, { want: () => ({ mhz: 2440, rate: fsHz, gain: null }), stopped: () => !script.length, onBlock: (b: any) => this.blocks.push(b) }) } }
    }

    it('bridges what the stream lost, so that time runs on; a long pause starts a new piece', async () => {
        const t = streamer([{ frames: [0, 0] }, { frames: [512, 0, 1024] }, { frames: [0] }, { frames: [0, 250e3 * 0.3, 0] }, {}, {}])
        await t.run()
        expect(t.blocks.map((b: any) => [b.gap, b.iq.length / 2, b.missing])).toEqual([[true, 1024, 0], [false, 3072, 1536], [false, 512, 0], [false, 512, 0], [true, 1024, 75000]])
        expect(t.blocks[1].lost).toEqual([{ start: 0, count: 512 }, { start: 1536, count: 1024 }])
        expect(t.calls).toEqual(['start', 'stop'])
    })

    it('starts the stream again when the board ended it by itself, but not for ever', async () => {
        const t = streamer([{ frames: [0], ended: '0' }, { frames: [0] }, { frames: [0] }, {}])
        await t.run()
        expect([t.calls, t.blocks.map((b: any) => b.gap)]).toEqual([['start', 'stop', 'start', 'stop'], [true, true, false]])
        const never = streamer(Array.from({ length: 9 }, () => ({ frames: [0], ended: '3' })))
        await expect(never.run()).rejects.toThrow(/keeps ending the stream \(status 3\)/)
        expect(never.calls.filter((c) => c === 'start').length).toBe(4)
    })

    it('keeps the sound’s pace through losses, with less of a click than silence makes', async () => {
        // Two seconds with a frame lost now and then, as Chrome on a Mac loses them.
        const r = S.random(8), reads = Array.from({ length: 98 }, () => ({ frames: Array.from({ length: 10 }, () => (r() < 0.02 ? 512 : 0)) })), sound = async (script: any[], silent = false) => {
            const t = streamer(script), d = new E.Desk(), out: Float32Array[] = []
            d.speaker = { trim: 1, push: (l: Float32Array) => { out.push(l) } }
            d.listen = { hz: 2440.02e6, mode: 'nfm', width: null, squelch: null, deemphasis: 50e-6 }
            await t.run()
            let n = 0
            for (const b of t.blocks) { n += b.iq.length / 2; if (silent) for (const s of b.lost) b.iq.fill(0, 2 * s.start, 2 * (s.start + s.count)); d.feed(b) }
            const all = new Float32Array(out.reduce((a, x) => a + x.length, 0)); let o = 0; for (const x of out) { all.set(x, o); o += x.length }
            const body = all.subarray(9600), tone = toneAt(body, 1000), power = body.reduce((a, v) => a + v * v, 0) / body.length
            return { seconds: n / 250e3, played: all.length / 48000, rest: Math.sqrt(Math.max(0, power - (tone * tone) / 2)) / tone }
        }
        const whole = await sound(Array.from({ length: 98 }, () => ({ frames: Array(10).fill(0) })).concat([{} as any])), bridged = await sound(JSON.parse(JSON.stringify(reads)).concat([{}])), silent = await sound(JSON.parse(JSON.stringify(reads)).concat([{}]), true)
        expect(Math.abs(bridged.played - bridged.seconds)).toBeLessThan(0.01)
        expect([whole.rest < 0.05, bridged.rest < silent.rest * 0.7]).toEqual([true, true])
    })

    it('records a lossy stream in one piece, as long as it took', async () => {
        const { files, ctx } = desk(), t = streamer([{ frames: [0, 0, 512, 0] }, { frames: [0, 1024] }, {}]), d = new E.Desk({ format: 'ci8' })
        await t.run()
        d.tape = await E.Tape.begin(ctx, { format: 'ci8', fs: 250e3, hz: 2440e6, hw: 'S3' })
        t.blocks.forEach((b: any) => d.feed(b))
        const r = await d.tape.finish(), meta = JSON.parse(Buffer.from(files.get(r.path)!).toString())
        expect([meta.captures.length, meta.annotations.length, r.seconds, r.lost]).toEqual([1, 2, (6 * 512 + 1536) / 250e3, 1536 / (6 * 512 + 1536)])
        const played: any[] = [], p = new E.Player(await E.openFile(ctx, r.path))
        p.loop = false
        await p.run({ stopped: () => false, onBlock: (b: any) => played.push(b) })
        expect([played.length, played.reduce((a, b) => a + b.missing, 0)]).toEqual([1, 1536])
    })

    it('says when what is listened to is out of reach, and has no sound for snapshots', () => {
        const d = new E.Desk(), sound: number[] = []
        d.speaker = { trim: 1, push: (l: Float32Array) => { sound.push(l.length) } }
        d.listen = { hz: 433.92e6, mode: 'nfm', width: null, squelch: null, deemphasis: 50e-6 }
        d.feed({ iq: ramp(5000), fs: 250e3, hz: 433.9e6, time: 0, gap: false })
        expect([sound.length, d.outside]).toEqual([1, false])
        d.feed({ iq: ramp(5000), fs: 250e3, hz: 434.9e6, time: 0, gap: false })
        expect([sound.length, d.outside]).toEqual([1, true])
        d.feed({ iq: ramp(500), fs: 250e3, hz: 433.9e6, time: 0, gap: true }) // 2 ms on its own
        expect(sound.length).toBe(1)
    })
})
