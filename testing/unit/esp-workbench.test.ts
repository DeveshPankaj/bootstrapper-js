// ESP Workbench (docs/public/mount/opt/apps/esp-workbench): firmware files (esp.js), the ESP-SDR
// protocol (espsdr.js), signal processing (dsp.js), the decoders (ble.js, adsb.js, ook.js),
// capture files (pcap.js), display filters (filter.js), the serial link (serial.js), the
// MicroPython client (upy.js), the panes (layout.js), and Devices: identify.js, inventory.js and
// the MicroPython scanner (scanner.js), and the MicroPython examples (examples.js, examples/*.py: compiled
// and run with python3 on stand-in modules, testing/scripts/lib/micropython-sim.py; skipped without python3).
// They're CommonJS files the app loads through execString, so they're evaluated that way.
// External references: real Bluetooth LE frames from Wireshark's sample capture (wiki.wireshark.org
// SampleCaptures, "sample.pcapng", a Nordic sniffer; testing/scripts/check-esp-workbench-pcap.mjs
// checks the whole file), and the Mode S examples of "The 1090 Megahertz Riddle" (mode-s.org).
// No ES2017+ library calls here: `pnpm start` type-checks this folder with target es2016.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawnSync } from 'child_process'

const ROOT = path.resolve(__dirname, '../..')
const APP = 'docs/public/mount/opt/apps/esp-workbench'
const mods: any = {}
const load = (name: string): any => {
    if (!mods[name]) {
        const mod: any = { exports: {} }
        new Function('module', 'exports', fs.readFileSync(path.join(ROOT, APP, `${name}.js`), 'utf8'))(mod, mod.exports)
        mods[name] = mod.exports
    }
    return mods[name]
}
const E = load('esp'), S = load('espsdr'), D = load('dsp'), B = load('ble'), A = load('adsb'), O = load('ook'), P = load('pcap'), F = load('filter')
const { Link } = load('serial'), { MicroPython } = load('upy')
B.setDeps(load)

const hexToBytes = (h: string) => Uint8Array.from((h.match(/../g) || []).map((x) => parseInt(x, 16)))
const toHex = (b: Uint8Array) => Array.prototype.map.call(b, (v: number) => (v < 16 ? '0' : '') + v.toString(16)).join('')
// A seeded generator, so the noisy tests are repeatable.
const rngFrom = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
const gauss = (rng: () => number) => Math.sqrt(-2 * Math.log(rng() + 1e-12)) * Math.cos(2 * Math.PI * rng())
const addNoise = (iq: Float32Array, sigma: number, rng: () => number) => { for (let i = 0; i < iq.length; i++) iq[i] += sigma * gauss(rng); return iq }
const concat = (...parts: Float32Array[]) => { const n = parts.reduce((s, p) => s + p.length, 0), out = new Float32Array(n); let k = 0; for (const p of parts) { out.set(p, k); k += p.length } return out }

describe('esp.js: firmware files', () => {
    const MP = E.MICROPYTHON
    const image = (board: string) => new Uint8Array(fs.readFileSync(path.join(ROOT, 'docs', MP.base, `${board}.bin`)))

    it('the vendored MicroPython images match their sizes and SRI hashes', () => {
        for (const board of Object.keys(MP.boards)) {
            const bytes = image(board), b = MP.boards[board]
            expect(bytes.length).toBe(b.size)
            expect(`sha384-${crypto.createHash('sha384').update(bytes).digest('base64')}`).toBe(b.sri)
        }
    })

    it('recognises each MicroPython image as a merged image at its bootloader offset', () => {
        const expectations: any = { ESP32_GENERIC: ['ESP32', 0x1000], ESP32_GENERIC_S2: ['ESP32-S2', 0x1000], ESP32_GENERIC_S3: ['ESP32-S3', 0], ESP32_GENERIC_C3: ['ESP32-C3', 0], ESP32_GENERIC_C6: ['ESP32-C6', 0] }
        for (const board of Object.keys(expectations)) {
            const [chip, offset] = expectations[board]
            const d = E.describeImage(image(board))
            expect(d.kind, board).toBe('merged')
            expect(d.offset, board).toBe(offset)
            expect(d.chip, board).toBe(chip)
            expect(d.partitions.some((p: any) => p.type === 'app' && p.subtype === 'factory'), board).toBe(true)
            expect(d.partitions.some((p: any) => p.label === 'nvs'), board).toBe(true)
            expect(d.app && d.app.idf, board).toMatch(/^v\d/) // MicroPython leaves the app's name and version empty
            // The same image with the chip known agrees, and a wrong chip is warned about.
            expect(E.describeImage(image(board), chip).warnings).toEqual([])
            const other = chip === 'ESP32-C3' ? 'ESP32-C6' : 'ESP32-C3'
            expect(E.describeImage(image(board), other).warnings.length).toBeGreaterThan(0)
            expect(E.micropythonFor(chip)).toMatchObject({ board, offset, url: `${MP.base}/${board}.bin` })
        }
        expect(E.micropythonFor('ESP32-H2')).toBe(null)
    })

    it('splits a merged image into its parts and recognises each', () => {
        const img = image('ESP32_GENERIC_C3')
        const boot = E.describeImage(img.slice(0, 0x8000))
        expect(boot.kind).toBe('bootloader')
        expect(boot.chip).toBe('ESP32-C3')
        const pt = E.describeImage(img.slice(0x8000, 0x9000))
        expect(pt.kind).toBe('partitions')
        expect(pt.offset).toBe(0x8000)
        const appPart = pt.partitions.find((p: any) => p.type === 'app')
        const app = E.describeImage(img.slice(appPart.offset))
        expect(app.kind).toBe('app')
        expect(app.offset).toBe(0x10000)
        expect(app.app.idf).toMatch(/^v\d/)
        expect(E.describeImage(new Uint8Array(4096).fill(0x42)).kind).toBe('data')
    })

    it('reads offsets, paths and layouts', () => {
        expect(E.parseOffset('0x1000')).toBe(4096)
        expect(E.parseOffset('65536')).toBe(65536)
        expect(E.parseOffset('64K')).toBe(65536)
        expect(E.parseOffset('2M')).toBe(2 * 1024 * 1024)
        expect(E.parseOffset('x10')).toBe(null)
        expect(E.parseOffset('-1')).toBe(null)
        expect(E.relPath('bootloader/bootloader.bin')).toBe('bootloader/bootloader.bin')
        expect(E.relPath('./a/../b.bin')).toBe('b.bin')
        expect(E.relPath('../b.bin')).toBe(null)
        expect(E.relPath('/etc/passwd')).toBe(null)
        expect(E.relPath('https://x/y.bin')).toBe(null)
        const issues = E.checkLayout([{ name: 'a', offset: 0, size: 0x9000 }, { name: 'b', offset: 0x8000, size: 0x1000 }, { name: 'c', offset: 0x10010, size: 10 }], 0x10000)
        expect(issues.some((m: string) => /overlaps/.test(m))).toBe(true)
        expect(issues.some((m: string) => /sector/.test(m))).toBe(true)
        expect(issues.some((m: string) => /past the end/.test(m))).toBe(true)
        expect(E.chipName('esp32c3')).toBe('ESP32-C3')
        expect(E.chipName('ESP32-S3')).toBe('ESP32-S3')
        expect(E.adapterName({ usbVendorId: 0x10c4, usbProductId: 0xea60 })).toBe('Silicon Labs CP210x')
    })

    it('reads ESP-IDF flasher_args.json and ESP Web Tools manifests', () => {
        const fa = E.parseFlasherArgs(JSON.stringify({
            write_flash_args: ['--flash_mode', 'dio', '--flash_size', '2MB', '--flash_freq', '80m'],
            flash_settings: { flash_mode: 'dio', flash_size: '2MB', flash_freq: '80m' },
            flash_files: { '0x8000': 'partition_table/partition-table.bin', '0x0': 'bootloader/bootloader.bin', '0x10000': 'hello_world.bin' },
            extra_esptool_args: { after: 'hard_reset', before: 'default_reset', stub: true, chip: 'esp32c3' },
        }))
        expect(fa.chip).toBe('ESP32-C3')
        expect(fa.files.map((f: any) => f.offset)).toEqual([0, 0x8000, 0x10000])
        expect(fa.settings).toEqual({ flashMode: 'dio', flashFreq: '80m', flashSize: '2MB' })
        expect(() => E.parseFlasherArgs(JSON.stringify({ flash_files: { '0x0': '../../x.bin' } }))).toThrow()
        expect(() => E.parseFlasherArgs('{')).toThrow()
        const m = E.parseManifest(JSON.stringify({ name: 'Demo', version: '1.0', new_install_prompt_erase: true, builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: 'demo.bin', offset: 0 }] }, { chipFamily: 'ESP32', parts: [{ path: 'b.bin', offset: 4096 }, { path: 'app.bin', offset: 65536 }] }] }))
        expect(m.name).toBe('Demo')
        expect(m.erase).toBe(true)
        expect(m.builds.map((b: any) => b.chip)).toEqual(['ESP32-S3', 'ESP32'])
        expect(m.builds[1].files).toEqual([{ path: 'b.bin', offset: 4096 }, { path: 'app.bin', offset: 65536 }])
        expect(() => E.parseManifest(JSON.stringify({ builds: [{ chipFamily: 'ESP32', parts: [{ path: 'https://evil/x.bin', offset: 0 }] }] }))).toThrow(/beside the manifest/)
    })
})

describe('espsdr.js: the ESP-SDR protocol', () => {
    it('parses replies', () => {
        expect(S.parseInfo('C3SDR 6 burst 16380')).toEqual({ family: 'C3', chip: 'ESP32-C3', burst: 16380 })
        expect(S.parseInfo('C3SDR 5 burst 16380')).toBe(null)
        expect(S.parseLimits('LIMITS {"gain":[0,63,1],"bandwidth":null,"rates":[80000000,8000000,4000000],"bits":[8,10]}')).toEqual({ gain: [0, 63, 1], bandwidth: null, rates: [80e6, 8e6, 4e6], bits: [8, 10] })
        expect(S.parseLimits('LIMITS {"gain":[0,200,1],"rates":[123],"bits":[12]}')).toEqual({ gain: null, bandwidth: null, rates: [8e6], bits: [8] })
        expect(S.parseRange('RANGE 100 6000 1')).toEqual({ min: 100, max: 6000, step: 1 })
        expect(S.parseData('DATA 16380 cbf43926 2047')).toEqual({ n: 16380, crc: 0xcbf43926, us: 2047 })
        expect(S.versionText('{"revision":"3ab3b65bb62f2d9427ee33c2c3b627427e729294","build_date":"2026-11-16","build_timestamp":"2026-11-16T22:18:08Z","profile":"esp32c3"}')).toBe('3ab3b65 · 2026-11-16 · esp32c3')
        expect(S.versionText('1.2.3')).toBe('1.2.3')
        expect(S.versionText('{broken')).toBe('{broken')
        expect(S.payloadBytes(1000, 8)).toBe(2000)
        expect(S.payloadBytes(1000, 10)).toBe(2500)
    })

    it('computes zlib CRC-32', () => {
        expect(S.crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
        expect(S.crc32(new Uint8Array(0))).toBe(0)
    })

    it('decodes 8- and 10-bit I/Q (Q negated on the wire)', () => {
        expect(Array.from(S.decodeIQ(Uint8Array.of(64, 64), 1, 8))).toEqual([0.5, -0.5])
        const rng = rngFrom(3), iq = new Float32Array(2 * 333)
        for (let i = 0; i < iq.length; i++) iq[i] = rng() * 1.9 - 0.95
        for (const bits of [8, 10]) {
            const back = S.decodeIQ(S.encodeIQ(iq, bits), 333, bits), step = bits === 8 ? 1 / 128 : 1 / 512
            for (let i = 0; i < iq.length; i++) expect(Math.abs(back[i] - iq[i])).toBeLessThanOrEqual(step)
        }
        // 10 bits: I in the low 10 bits of each 20-bit word.
        expect(Array.from(S.decodeIQ(Uint8Array.of(0x00, 0x01, 0x00), 1, 10))).toEqual([0.5, -0])
    })

    // A link to a fake ESP-SDR. Its first captures go wrong as `faults` says: 'crc' (a byte changed),
    // 'short' (bytes lost), 'line' (the line before them damaged); then they arrive.
    const fakeSdr = (faults: string[] = [], bandwidth = 'null', old = false, chip = 'S3') => {
        let pending = new Uint8Array(0)
        const caps: string[] = [], filters: string[] = [], gains: string[] = []
        const push = (b: Uint8Array | string) => { const add = typeof b === 'string' ? new TextEncoder().encode(b) : b; const n = new Uint8Array(pending.length + add.length); n.set(pending); n.set(add, pending.length); pending = n }
        const reply = (line: string) => {
            const t = line.trim()
            if (!t) return
            // Numbers as the real firmware reads them ("%llu" / "%u", nothing after the digits).
            if (t.indexOf('SYNC ') === 0) return push(/^SYNC \d+$/.test(t) ? `${t}\n` : 'ERR command\n')
            if (t.indexOf('FREQ ') === 0) return push(/^FREQ \d+$/.test(t) ? 'OK\n' : 'ERR command\n')
            if (t === 'INFO') return push(`${chip}SDR 6 burst 4096\n`)
            if (t === 'CAPS') return push('CAPS UARTBAUD\n')
            if (t === 'VERSION?') return push('VERSION 1.2.3\n')
            if (t === 'RANGE?') return push('RANGE 2300 2600 1\n')
            if (t === 'LIMITS?') return push('LIMITS {"gain":[0,82,1],"bandwidth":' + bandwidth + ',"rates":[8000000,4000000],"bits":[8]}\n')
            if (t === 'TRANSPORT?') return push('TRANSPORT USB 0\n')
            if (/^(BANDWIDTH|LPF)\b/.test(t)) { filters.push(t); return push(old ? 'ERR command\n' : 'OK\n') }
            if (/^GAIN\b/.test(t)) { gains.push(t); return push('OK\n') }
            if (/^(FREQ|ALPF|RELEASE)\b/.test(t)) return push('OK\n')
            const m = /^CAP16 (\d+) (\d+)$/.exec(t)
            if (m) {
                const n = Number(m[1]); caps.push(t)
                const iq = new Float32Array(2 * n)
                for (let i = 0; i < n; i++) { iq[2 * i] = 0.5 * Math.cos(2 * Math.PI * 0.125 * i); iq[2 * i + 1] = 0.5 * Math.sin(2 * Math.PI * 0.125 * i) }
                const payload = S.encodeIQ(iq, 8), crc = S.crc32(payload)
                const fault = faults.shift()
                if (fault === 'crc') payload[5] ^= 0xff
                push(fault === 'line' ? `DAT\x80${n}\n` : `DATA ${n} ${crc.toString(16)} 512\n`); push(fault === 'short' ? payload.subarray(40) : payload)
                return
            }
            push(`ERR unknown ${t}\n`)
        }
        const link = {
            async write(s: string) { s.split('\n').forEach(reply) },
            flush() { pending = new Uint8Array(0) },
            async readLine() { const i = pending.indexOf(10); if (i < 0) throw Object.assign(new Error('timeout'), { timeout: true }); const l = new TextDecoder().decode(pending.slice(0, i)); pending = pending.slice(i + 1); return l },
            async readBytes(n: number) { if (pending.length < n) throw new Error('timeout'); const b = pending.slice(0, n); pending = pending.slice(n); return b },
        }
        return { link, caps, filters, gains }
    }

    it('opens, tunes and captures, taking a damaged snapshot again', async () => {
        const { link, caps } = fakeSdr(['crc', 'line'])
        const sdr = new S.EspSdr(link)
        const d = await sdr.open()
        expect(d).toMatchObject({ chip: 'ESP32-S3', burst: 4096, version: '1.2.3', transport: { kind: 'USB', baud: 0 } })
        expect(await sdr.tune(2402)).toBe(2402)
        expect(await sdr.tune(2426.4)).toBe(2426) // RANGE's step is 1 MHz
        await expect(sdr.tune(5000)).rejects.toThrow(/outside/)
        expect(await sdr.gain(40)).toBe(40)
        const c = await sdr.capture({ rate: 8e6, bits: 8, fft: 1024 })
        expect(caps).toEqual(['CAP16 4096 4', 'CAP16 4096 4', 'CAP16 4096 4'])
        expect(c.n).toBe(4096)
        expect(sdr.stats).toEqual({ captures: 1, errors: 2 })
        // A tone at fs/8 lands in the bin an eighth of the way above the centre.
        const spec = D.spectrum(c.iq, 256)
        let best = 0
        for (let i = 0; i < 256; i++) if (spec[i] > spec[best]) best = i
        expect(best).toBe(128 + 32)
        await expect(sdr.capture({ rate: 12345 })).rejects.toThrow(/Unsupported/)
    })

    it('takes shorter snapshots only when whole ones keep failing, and longer ones again later', async () => {
        const { link, caps } = fakeSdr(['short', 'crc', 'line', 'short', 'crc', 'line', ...Array(6).fill('short')]), said: string[] = [], sdr = new S.EspSdr(link, { log: (l: string) => said.push(l) })
        await sdr.open()
        const take = async (k: number) => { const n: number[] = []; for (let i = 0; i < k; i++) n.push((await sdr.capture({ rate: 8e6, fft: 512 })).n); return n }
        expect(await take(1)).toEqual([1024])
        expect(caps.map((c) => Number(c.split(' ')[1]))).toEqual([...Array(6).fill(4096), ...Array(6).fill(2048), 1024])
        expect(said.length).toBe(2)
        // It failed twice at a size, so it waits four times as long before it asks for more.
        const n = await take(200), at = [2048, 4096].map((v) => n.indexOf(v))
        expect([n[0], ...at, n[199]]).toEqual([1024, 63, 127, 4096])
        // Never shorter than what the spectrum needs.
        const deaf = fakeSdr(Array(99).fill('short')), other = new S.EspSdr(deaf.link)
        await other.open()
        await expect(other.capture({ rate: 8e6, fft: 2048 })).rejects.toThrow(/Capture failed/)
        expect(Math.min(...deaf.caps.map((c) => Number(c.split(' ')[1])))).toBe(2048)
    })

    it('sets the receive filter as wide as what it records, and gives it back', async () => {
        const run = async (bandwidth: string, old = false) => {
            const { link, filters } = fakeSdr([], bandwidth, old), sdr = new S.EspSdr(link)
            await sdr.open()
            for (const rate of [16e6, 16e6, 40e6, 80e6, 4e6, 4e6]) await sdr.capture({ rate, fft: 512, n: 512 })
            await sdr.close()
            return filters
        }
        // 0 is the widest there is; below the narrowest it takes that.
        expect(await run('[13,69,1,0]')).toEqual(['BANDWIDTH 16', 'BANDWIDTH 40', 'BANDWIDTH 0', 'BANDWIDTH 13', 'LPF AUTO'])
        expect(await run('null')).toEqual(['LPF AUTO']) // a chip whose filter isn't known
        expect(await run('[13,69,1,0]', true)).toEqual(['BANDWIDTH 16', 'BANDWIDTH 40', 'BANDWIDTH 0', 'BANDWIDTH 13', 'LPF AUTO']) // refused: goes on without
    })

    // The S3's own gain control breaks up strong Bluetooth packets (measured on a real one, 2026-12-29).
    it('holds the gain still up to 16 MS/s where it is automatic, on the chip that was measured', async () => {
        const run = async (chip: string) => {
            const { link, gains } = fakeSdr([], 'null', false, chip), sdr = new S.EspSdr(link)
            await sdr.open()
            const got = [await sdr.gain(null, 16e6), await sdr.gain(null, 250e3), await sdr.gain(null, 40e6), await sdr.gain(null), await sdr.gain(30, 16e6), await sdr.gain(99, 40e6),
                // Beside an advertising channel, on Wi-Fi's channels 6 and 14, and what was chosen by hand.
                await sdr.gain(null, 16e6, 2428e6), await sdr.gain(null, 16e6, 2437e6), await sdr.gain(null, 16e6, 2484e6), await sdr.gain(30, 16e6, 2437e6)]
            await sdr.close()
            return [got, gains]
        }
        expect(await run('S3')).toEqual([[65, 65, null, null, 30, 82, 65, null, null, 30], ['GAIN MANUAL 65', 'GAIN MANUAL 65', 'GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN MANUAL 30', 'GAIN MANUAL 82', 'GAIN MANUAL 65', 'GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN MANUAL 30', 'GAIN HARDWARE']])
        expect(await run('C3')).toEqual([[null, null, null, null, 30, 82, null, null, null, 30], ['GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN MANUAL 30', 'GAIN MANUAL 82', 'GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN HARDWARE', 'GAIN MANUAL 30', 'GAIN HARDWARE']])
    })

    it('asks again when a board that was still streaming swallowed the first SYNC', async () => {
        const { link } = fakeSdr(), write = link.write
        let deaf = 1
        link.write = async (s: string) => { if (deaf) { deaf--; return } await write(s) }
        await expect(new S.EspSdr(link).open()).resolves.toMatchObject({ chip: 'ESP32-S3' })
    })

    it('picks the slowest supported rate that is fast enough', () => {
        const c3 = [80e6, 40e6, 16e6] // the ESP32-C3 firmware's LIMITS
        expect(S.pickRate(c3, 8e6)).toBe(16e6)
        expect(S.pickRate(c3, 20e6)).toBe(40e6)
        expect(S.pickRate(c3, 40e6)).toBe(40e6)
        expect(S.pickRate(c3, 100e6)).toBe(80e6)
        expect(S.pickRate([], 8e6)).toBe(8e6)
    })
})

describe('dsp.js', () => {
    it('the FFT matches a direct DFT', () => {
        const n = 64, rng = rngFrom(9), re = new Float64Array(n), im = new Float64Array(n)
        for (let i = 0; i < n; i++) { re[i] = rng() - 0.5; im[i] = rng() - 0.5 }
        const r0 = Float64Array.from(re), i0 = Float64Array.from(im)
        D.fft(re, im)
        for (let k = 0; k < n; k += 7) {
            let sr = 0, si = 0
            for (let t = 0; t < n; t++) { const a = (-2 * Math.PI * k * t) / n; sr += r0[t] * Math.cos(a) - i0[t] * Math.sin(a); si += r0[t] * Math.sin(a) + i0[t] * Math.cos(a) }
            expect(re[k]).toBeCloseTo(sr, 9); expect(im[k]).toBeCloseTo(si, 9)
        }
    })

    it('a full-scale tone reads 0 dBFS in its bin, and negative frequencies come first', () => {
        const n = 4096, iq = new Float32Array(2 * n), bin = -100
        for (let i = 0; i < n; i++) { iq[2 * i] = Math.cos((2 * Math.PI * bin * i) / 1024); iq[2 * i + 1] = Math.sin((2 * Math.PI * bin * i) / 1024) }
        for (const w of ['rect', 'hann', 'blackman']) {
            const s = D.spectrum(iq, 1024, { window: w })
            expect(s[512 + bin]).toBeCloseTo(0, 1)
            expect(s[512 + bin + 200]).toBeLessThan(-60)
        }
        const p = D.peaks(D.spectrum(iq, 1024), { count: 3 })
        expect(p[0].bin).toBe(512 + bin)
    })

    it('the discriminator of a tone is its phase step', () => {
        const n = 100, iq = new Float32Array(2 * n), f = 0.05
        for (let i = 0; i < n; i++) { iq[2 * i] = Math.cos(2 * Math.PI * f * i); iq[2 * i + 1] = Math.sin(2 * Math.PI * f * i) }
        const d = D.discriminator(iq)
        expect(d.length).toBe(n - 1)
        for (const v of Array.from(d)) expect(v).toBeCloseTo(2 * Math.PI * f, 5)
        const back = D.shift(iq, f * 1e6, 1e6)
        for (const v of Array.from(D.discriminator(back) as Float32Array)) expect(Math.abs(v)).toBeLessThan(1e-5)
        expect(D.u8ToIQ(Uint8Array.of(255, 0).buffer)[0]).toBeGreaterThan(0.99)
    })

    it('labels channels over the spectrum', () => {
        const at2402 = D.bands(2402e6, 8e6).map((b: any) => b.label)
        expect(at2402).toContain('BLE 37')
        expect(at2402).toContain('Wi-Fi 1')
        expect(D.bands(1090e6, 2e6).map((b: any) => b.label)).toContain('ADS-B 1090')
        expect(D.bands(433.92e6, 2e6).map((b: any) => b.label)).toContain('ISM 433')
    })

    it('puts each Wi-Fi channel at its centre frequency', () => {
        const wifi = D.bands(2442e6, 100e6).filter((b: any) => b.kind === 'wifi')
        const at = (n: number) => wifi.find((b: any) => b.label === `Wi-Fi ${n}`)
        expect(at(1).c).toBe(2412e6)
        expect(at(6).c).toBe(2437e6)
        expect(at(11).c).toBe(2462e6)
        expect(at(14).c).toBe(2484e6)
        expect(wifi.filter((b: any) => b.main).map((b: any) => b.short)).toEqual(['1', '6', '11', '14'])
        expect(D.describe(2437e6)).toMatch(/^Wi-Fi 6\b/)
        expect(D.describe(2426e6)).toBe('Wi-Fi 4 · BLE 38')
        expect(D.describe(2405.5e6)).toContain('802.15.4 11')
        expect(D.describe(1090e6)).toBe('ADS-B 1090')
    })
})

describe('dsp.js: DC and low-pass', () => {
    const tone = (n: number, hz: number, fs: number, amp = 1) => { const x = new Float32Array(2 * n); for (let i = 0; i < n; i++) { x[2 * i] = amp * Math.cos((2 * Math.PI * hz * i) / fs); x[2 * i + 1] = amp * Math.sin((2 * Math.PI * hz * i) / fs) } return x }
    const power = (x: Float32Array, from = 0) => { let p = 0; for (let i = 2 * from; i < x.length; i++) p += x[i] * x[i]; return p / (x.length / 2 - from) }
    it('removeDc takes out a constant offset and keeps the signal', () => {
        const x = tone(4096, 1e6, 16e6, 0.2)
        for (let i = 0; i < 4096; i++) { x[2 * i] += 0.3; x[2 * i + 1] -= 0.1 }
        const y = D.removeDc(x)
        let a = 0, b = 0
        for (let i = 0; i < 4096; i++) { a += y[2 * i]; b += y[2 * i + 1] }
        expect(Math.abs(a / 4096)).toBeLessThan(1e-3)
        expect(Math.abs(b / 4096)).toBeLessThan(1e-3)
        expect(power(y)).toBeCloseTo(0.04, 2)
    })
    it('lowpass keeps ±1 MHz and stops a tone 3 MHz away (16 MS/s, 63 taps)', () => {
        const fs = 16e6
        expect(power(D.lowpass(tone(8192, 300e3, fs), fs, 1e6, 63), 100)).toBeGreaterThan(0.9)
        const stop = 10 * Math.log10(power(D.lowpass(tone(8192, 3e6, fs), fs, 1e6, 63), 100))
        expect(stop).toBeLessThan(-35)
    })
    it('lowpass with a step gives every so-manieth sample of the same filter', () => {
        const fs = 80e6, x = addNoise(tone(4001, 400e3, fs, 0.4), 0.1, rngFrom(5)), all = D.lowpass(x, fs, 1.25e6, 63)
        for (const step of [3, 5, 10]) {
            const some = D.lowpass(x, fs, 1.25e6, 63, step)
            expect(some.length).toBe(2 * Math.floor(4001 / step))
            for (let i = 0; i < some.length / 2; i++) { expect(some[2 * i]).toBe(all[2 * i * step]); expect(some[2 * i + 1]).toBe(all[2 * i * step + 1]) }
        }
    })
})

describe('ble.js: Bluetooth LE advertising', () => {
    // Real frames (AA + PDU + CRC, dewhitened) from Wireshark's sample capture.
    const REAL = {
        advInd: 'd6be898e4023552b0b05b3c9020106110792e59c94f38f18898b40357601007b340709535445525a4f0506da',
        advIndBitFlip: 'd6be898e4023552b0b05b3c9020106110792e59c94f38f1889ab40357601007b340709535445525a4f0506da',
        scanReq: 'd6be898ec30c6ccd2e0b4d58552b0b05b3c926a46b',
        scanRsp: 'd6be898e4406552b0b05b3c940335b',
        connectInd: 'd6be898e85221371da7d1a00552b0b05b3c9ee1657fa485d51030a00180000009001e4ffffff1f26d14779',
    }

    it("the CRC matches real captures (Wireshark's conventions), and catches a flipped bit", () => {
        for (const k of ['advInd', 'scanReq', 'scanRsp', 'connectInd']) {
            const f = hexToBytes((REAL as any)[k]), len = f[5]
            expect(toHex(B.crcBytes(B.crc24(f.subarray(4, 6 + len)))), k).toBe(toHex(f.subarray(6 + len, 9 + len)))
            expect(B.dissect(f).fields['ble.crc_ok'], k).toBe(true)
        }
        expect(B.dissect(hexToBytes(REAL.advIndBitFlip)).fields['ble.crc_ok']).toBe(false)
    })

    it('dissects real frames', () => {
        const adv = B.dissect(hexToBytes(REAL.advInd), { channel: 37 })
        expect(adv.info).toBe('ADV_IND, "STERZO"')
        expect(adv.src).toBe('c9:b3:05:0b:2b:55')
        expect(adv.fields).toMatchObject({ ble: true, 'ble.pdu_type': 'ADV_IND', 'ble.name': 'STERZO', 'ble.flags': 6, 'ble.channel': 37, 'ble.txadd': 'random' })
        expect(adv.fields['ble.uuid128']).toBe('347b0001-7635-408b-8918-8ff3949ce592')
        const req = B.dissect(hexToBytes(REAL.scanReq))
        expect([req.src, req.dst, req.info]).toEqual(['58:4d:0b:2e:cd:6c', 'c9:b3:05:0b:2b:55', 'SCAN_REQ'])
        const conn = B.dissect(hexToBytes(REAL.connectInd))
        expect(conn.fields['ble.conn_aa']).toBe('0xfa5716ee')
        // Every tree node's bytes lie inside the frame.
        const walk = (nodes: any[], n: number) => { for (const x of nodes) { expect(x.start).toBeGreaterThanOrEqual(0); expect(x.end).toBeLessThanOrEqual(n); if (x.children) walk(x.children, n) } }
        walk(adv.tree, hexToBytes(REAL.advInd).length)
        // A rebuilt copy of the real frame is byte for byte the same.
        const f = hexToBytes(REAL.advInd)
        expect(toHex(B.build({ type: 0, txAdd: 1, addr: adv.src, data: f.subarray(12, 6 + f[5]) }))).toBe(REAL.advInd)
    })

    it('whitening undoes itself and matches the specification\'s 7-bit register', () => {
        // The Core specification's description: positions 0..6, position 0 = 1, positions 1..6 = the
        // channel index MSB first; output from position 6, fed back into 0 and XORed into 4.
        const spec = (bytes: Uint8Array, ch: number) => {
            const r = [1, (ch >> 5) & 1, (ch >> 4) & 1, (ch >> 3) & 1, (ch >> 2) & 1, (ch >> 1) & 1, ch & 1]
            const out = Uint8Array.from(bytes)
            for (let i = 0; i < out.length; i++) for (let k = 0; k < 8; k++) {
                const o = r[6]
                out[i] ^= o << k
                for (let p = 6; p > 0; p--) r[p] = r[p - 1]
                r[0] = o; r[4] ^= o
            }
            return out
        }
        const rng = rngFrom(5), data = new Uint8Array(40)
        for (let i = 0; i < data.length; i++) data[i] = Math.floor(rng() * 256)
        for (const ch of [0, 1, 17, 36, 37, 38, 39]) {
            expect(toHex(B.whiten(data, ch)), `channel ${ch}`).toBe(toHex(spec(data, ch)))
            expect(toHex(B.whiten(B.whiten(data, ch), ch))).toBe(toHex(data))
        }
    })

    const advData = (parts: number[][]) => Uint8Array.from(([] as number[]).concat(...parts.map((p) => [p.length].concat(p))))
    it('names AD structures: iBeacon, Find My, Eddystone, Fast Pair, Remote ID, BTHome, Ruuvi', () => {
        const ibeacon = B.dissect(B.build({ data: advData([[0x01, 0x06], [0xff, 0x4c, 0x00, 0x02, 0x15, 0xf7, 0x82, 0x6d, 0xa6, 0x4f, 0xa2, 0x4e, 0x98, 0x80, 0x24, 0xbc, 0x5b, 0x71, 0xe0, 0x89, 0x3e, 0x00, 0x01, 0x00, 0x02, 0xc5]]) }))
        expect(ibeacon.fields).toMatchObject({ 'ble.company': 'Apple', 'ble.ibeacon.uuid': 'f7826da6-4fa2-4e98-8024-bc5b71e0893e', 'ble.ibeacon.major': 1, 'ble.ibeacon.minor': 2 })
        expect(ibeacon.info).toContain('iBeacon 1/2')
        const findMy = B.dissect(B.build({ data: advData([[0xff, 0x4c, 0x00, 0x12, 0x19, 0x10].concat(new Array(24).fill(0xaa))]) }))
        expect(findMy.fields['ble.apple.findmy_separated']).toBe(true)
        expect(findMy.info).toContain('Find My, separated')
        const url = B.dissect(B.build({ data: advData([[0x03, 0xaa, 0xfe], [0x16, 0xaa, 0xfe, 0x10, 0xee, 0x03, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x07]]) }))
        expect(url.fields['ble.eddystone.url']).toBe('https://example.com')
        const fastPair = B.dissect(B.build({ data: advData([[0x16, 0x2c, 0xfe, 0x00, 0x00, 0x47]]) }))
        expect(fastPair.fields['ble.fastpair.model']).toBe('000047')
        const rid = B.dissect(B.build({ data: advData([[0x16, 0xfa, 0xff, 0x0d, 0x01, 0x02, 0x12].concat(Array.from(new TextEncoder().encode('DRONE-SERIAL-0000001'))).concat([0, 0, 0])]) }))
        expect(rid.fields['ble.remoteid.serial']).toBe('DRONE-SERIAL-0000001')
        const bthome = B.dissect(B.build({ data: advData([[0x16, 0xd2, 0xfc, 0x40, 0x01, 0x5d, 0x02, 0x7c, 0x09, 0x03, 0xbf, 0x13]]) }))
        expect(bthome.fields).toMatchObject({ 'ble.bthome.battery': 93, 'ble.bthome.temperature': 24.28, 'ble.bthome.humidity': 50.55 })
        const ruuvi = B.dissect(B.build({ data: advData([[0xff, 0x99, 0x04, 0x05, 0x12, 0xfc, 0x53, 0x94, 0xc3, 0x7c]]) }))
        expect(ruuvi.fields).toMatchObject({ 'ble.company': 'Ruuvi Innovations', 'ble.ruuvi.temperature': 24.3, 'ble.ruuvi.humidity': 53.49, 'ble.ruuvi.pressure': 1000.44 })
        // Hostile input: a length running past the end, control characters in a name.
        const bad = B.dissect(B.build({ data: Uint8Array.of(0x20, 0x09, 0x41, 0x00, 0x1b, 0x42) }))
        expect(bad.fields['ble.name']).toBe('AB')
        expect(B.dissect(Uint8Array.of(1, 2, 3)).info).toBe('Malformed')
    })

    it('finds a packet in a 16 MS/s ESP-SDR-like capture: off-centre, DC offset and an interferer', () => {
        const fs = 16e6, center = 2428e6, n = 16380, rng = rngFrom(9)
        const frame = B.build({ addr: 'c0:ff:ee:00:00:38', data: advData([[0x01, 0x06], [0x09].concat(Array.from(new TextEncoder().encode('Span')))]) })
        const sig = B.modulate(B.airBits(frame, 38), 16, { amp: 0.3, fs, freq: 40e3 + B.channelFreq(38) - center })
        const iq = addNoise(new Float32Array(2 * n), 0.03, rng)
        for (let j = 0; j < sig.length; j++) iq[2 * 2000 + j] += sig[j]
        for (let i = 0; i < n; i++) {
            iq[2 * i] += 0.4; iq[2 * i + 1] -= 0.25 // the DC offset (LO leakage)
            const ph = (2 * Math.PI * 3.1e6 * i) / fs // a strong carrier 3.1 MHz up (Wi-Fi-like energy)
            iq[2 * i] += 0.5 * Math.cos(ph); iq[2 * i + 1] += 0.5 * Math.sin(ph)
        }
        const found = B.demodulateSpan(D.removeDc(iq), fs, center)
        expect(found.length).toBe(1)
        expect(found[0]).toMatchObject({ channel: 38, crcOk: true })
        expect(toHex(found[0].frame)).toBe(toHex(frame))
        expect(Math.abs(found[0].time - 2000 / fs)).toBeLessThan(5e-6)
    })

    it('demodulates packets from noisy I/Q at 4, 8 and 10.667 MS/s, with a carrier offset', () => {
        const data = advData([[0x01, 0x06], [0x09].concat(Array.from(new TextEncoder().encode('Workbench'))), [0xff, 0xe5, 0x02, 0x01, 0x02]])
        for (const [fs, channel, cfo] of [[4e6, 37, 0], [8e6, 38, 60e3], [10666667, 39, -45e3], [8e6, 12, 20e3]]) {
            const frame = B.build({ addr: '12:34:56:78:9a:bc', data }), bits = B.airBits(frame, channel)
            const sps = fs / 1e6, rng = rngFrom(fs + channel)
            // Integer samples per bit for the modulator, then resampled by nearest sample for 10.667.
            const base = B.modulate(bits, 8, { amp: 0.5, freq: cfo, fs: 8e6 })
            const n = Math.floor((base.length / 2 / 8) * sps), sig = new Float32Array(2 * n)
            for (let i = 0; i < n; i++) { const j = Math.min(base.length / 2 - 1, Math.round((i * 8) / sps)); sig[2 * i] = base[2 * j]; sig[2 * i + 1] = base[2 * j + 1] }
            const quiet = (k: number) => new Float32Array(2 * k)
            const iq = addNoise(concat(quiet(Math.round(300 * sps)), sig, quiet(Math.round(200 * sps))), 0.03, rng)
            const found = B.demodulate(iq, fs, channel)
            expect(found.length, `${fs} ch ${channel}`).toBe(1)
            expect(found[0].crcOk).toBe(true)
            expect(toHex(found[0].frame)).toBe(toHex(frame))
            expect(found[0].snr).toBeGreaterThan(15)
            expect(Math.abs(found[0].cfo - cfo)).toBeLessThan(15e3)
            expect(Math.abs(found[0].time - 300e-6)).toBeLessThan(3e-6) // the preamble's start
            expect(B.dissect(found[0].frame).fields['ble.name']).toBe('Workbench')
        }
        // Noise alone decodes nothing.
        expect(B.demodulate(addNoise(new Float32Array(2 * 16000), 0.2, rngFrom(1)), 8e6, 37)).toEqual([])
        expect(B.channelFreq(37)).toBe(2402e6)
        expect(B.channelFreq(0)).toBe(2404e6)
        expect(B.channelAt(2480e6)).toBe(39)
    })

    // Real senders were 120 kHz beside their channel (2026-12-29); the standard allows 150.
    it('reads packets 150 kHz beside their channel, in noise, and says by how much', () => {
        const frame = B.build({ addr: '12:34:56:78:9a:bc', data: advData([[0x01, 0x06], [0xff, 0xe5, 0x02, 0x01, 0x02, 0x03]]) }), fs = 16e6, center = 2424e6
        for (const cfo of [-150e3, -120e3, 0, 120e3, 150e3]) {
            const rng = rngFrom(900 + cfo / 1e3), sig = B.modulate(B.airBits(frame, 38), 16, { amp: 0.2, fs, freq: cfo + 2e6 }), quiet = new Float32Array(2 * 3000)
            // 0.12 a component over 16 MHz: 14 dB above the noise in the packet's own 1 MHz.
            const found = B.demodulateSpan(addNoise(concat(quiet, sig, quiet), 0.12, rng), fs, center)
            expect(found.map((f: any) => [f.channel, f.crcOk, toHex(f.frame)]), `${cfo} Hz`).toEqual([[38, true, toHex(frame)]])
            expect(Math.abs(found[0].cfo - cfo), `${cfo} Hz`).toBeLessThan(25e3)
        }
    })
})

describe('adsb.js: Mode S', () => {
    // The 1090 Megahertz Riddle's examples.
    const IDENT = '8D4840D6202CC371C32CE0576098', EVEN = '8D40621D58C382D690C8AC2863A7', ODD = '8D40621D58C386435CC412692AD6', VEL = '8D485020994409940838175B284F'

    it('checks parity', () => {
        for (const m of [IDENT, EVEN, ODD, VEL]) expect(A.crc(A.fromHex(m))).toBe(0)
        const bad = A.fromHex(IDENT); bad[5] ^= 0x10
        expect(A.crc(bad)).not.toBe(0)
    })

    it('decodes identification, position and velocity', () => {
        expect(A.decode(A.fromHex(IDENT))).toMatchObject({ df: 17, icao: '4840d6', tc: 4, kind: 'identification', callsign: 'KLM1023' })
        const even = A.decode(A.fromHex(EVEN)), odd = A.decode(A.fromHex(ODD))
        expect(even).toMatchObject({ icao: '40621d', kind: 'position', alt: 38000, odd: false, latCpr: 93000, lonCpr: 51372 })
        expect(odd).toMatchObject({ odd: true, latCpr: 74158, lonCpr: 50194 })
        const pos = A.cprGlobal({ ...even, t: 1 }, { ...odd, t: 0 })
        expect(pos.lat).toBeCloseTo(52.2572021484375, 9)
        expect(pos.lon).toBeCloseTo(3.91937255859375, 9)
        expect(A.cprLocal(even, { lat: 52.258, lon: 3.918 }).lat).toBeCloseTo(52.2572021484375, 6)
        const v = A.decode(A.fromHex(VEL))
        expect(v.kind).toBe('velocity')
        expect(v.speed).toBeCloseTo(159.2, 1)
        expect(v.track).toBeCloseTo(182.88, 2)
        expect(v.vr).toBe(-832)
        expect(A.NL(0)).toBe(59)
        expect(A.NL(87)).toBe(2)
        expect(A.NL(88)).toBe(1)
    })

    it('tracks aircraft and dissects', () => {
        const t = new A.Tracker()
        t.update(A.decode(A.fromHex(EVEN)), 10)
        const msg = A.decode(A.fromHex(ODD))
        const a = t.update(msg, 11)
        expect(a.alt).toBe(38000)
        expect(a.lat).toBeCloseTo(52.2657, 3) // the odd message is newer
        expect(msg.lat).toBe(a.lat)
        expect(t.update({ df: 4, icao: 'abcdef', alt: 1000 }, 12)).toBe(null)
        const d = A.dissect(A.fromHex(IDENT))
        expect(d.info).toBe('DF17 identification, KLM1023')
        expect(d.fields).toMatchObject({ adsb: true, 'adsb.icao': '4840d6', 'adsb.callsign': 'KLM1023' })
    })

    it('demodulates messages from 2 MS/s magnitudes', () => {
        const rng = rngFrom(11)
        const parts = [IDENT, VEL, EVEN].map((h) => A.modulate(A.fromHex(h), { amp: 0.8, pad: 50 }))
        const m = new Float32Array(parts.reduce((s, p) => s + p.length, 0))
        let k = 0
        for (const p of parts) { m.set(p, k); k += p.length }
        for (let i = 0; i < m.length; i++) m[i] = Math.abs(m[i] + 0.05 * gauss(rng))
        const found = A.demodulate(m)
        expect(found.map((f: any) => toHex(f.bytes).toUpperCase())).toEqual([IDENT, VEL, EVEN])
    })
})

describe('ook.js: on-off keying', () => {
    it('decodes an EV1527 remote with its repeats', () => {
        const bits = '101100111000111101011010'
        const m = O.modulateEv1527(bits, 1e6, { t: 320, repeats: 5, rng: rngFrom(2) })
        const { pulses, snr } = O.pulses(m, 1e6)
        expect(snr).toBeGreaterThan(15)
        const bursts = O.bursts(pulses)
        expect(bursts.length).toBe(1)
        const d = O.decodeBurst(bursts[0])
        expect(d.scheme).toBe('PWM')
        expect(d.bits).toBe(bits)
        expect(d.rows[0].count).toBeGreaterThanOrEqual(5)
        expect(Math.abs(d.short - 320)).toBeLessThan(20)
        expect(Math.abs(d.long - 960)).toBeLessThan(30)
        expect(d.ev1527).toEqual({ address: parseInt(bits.slice(0, 20), 2), key: parseInt(bits.slice(20), 2) })
        const rec = O.encodeRecord(d, 433.92e6), back = O.decodeRecord(rec)
        expect(back.freq).toBe(433920000)
        expect(back.d.bits).toBe(bits)
        expect(back.d.ev1527).toEqual(d.ev1527)
        const info = O.dissect(back.d, back.freq, rec).info
        expect(info).toContain('EV1527')
        expect(info).toContain(O.bitsToHex(bits))
    })

    it('ignores noise', () => {
        const rng = rngFrom(4), m = new Float32Array(50000)
        for (let i = 0; i < m.length; i++) m[i] = Math.abs(0.05 * gauss(rng))
        expect(O.pulses(m, 1e6).pulses).toEqual([])
    })
})

describe('pcap.js', () => {
    it('writes pcapng that it reads back, one interface per link type', () => {
        const ble = hexToBytes('d6be898e4406552b0b05b3c940335b')
        const pk = [
            { linktype: 256, time: 1700000000123.456, data: concatBytes(P.blePhdr(38, true), ble), comment: 'SCAN_RSP' },
            { linktype: 147, time: 1700000001000, data: A.fromHex('8D4840D6202CC371C32CE0576098') },
            { linktype: 256, time: 1700000002000, data: concatBytes(P.blePhdr(37, false), ble) },
        ]
        const file = P.write(pk)
        expect(file.length % 4).toBe(0)
        const back = P.read(file)
        expect(back.length).toBe(3)
        expect(back.map((p: any) => p.linktype)).toEqual([256, 147, 256])
        expect(Math.abs(back[0].time - pk[0].time)).toBeLessThan(0.002)
        expect(back[0].comment).toBe('SCAN_RSP')
        expect(toHex(back[1].data)).toBe('8d4840d6202cc371c32ce0576098')
        const h = P.readBlePhdr(back[0].data)
        expect(h).toMatchObject({ channel: 38, dewhitened: true, crcChecked: true, crcOk: true })
        expect(toHex(h.frame)).toBe(toHex(ble))
        expect(P.readBlePhdr(back[2].data).crcOk).toBe(false)
        expect(P.readBlePhdr(P.blePhdr(12, true)).channel).toBe(12)
    })

    it('reads classic pcap and refuses other files', () => {
        const b = new Uint8Array(24 + 16 + 3), dv = new DataView(b.buffer)
        dv.setUint32(0, 0xa1b2c3d4, true); dv.setUint16(4, 2, true); dv.setUint16(6, 4, true); dv.setUint32(16, 65535, true); dv.setUint32(20, 147, true)
        dv.setUint32(24, 1000, true); dv.setUint32(28, 500000, true); dv.setUint32(32, 3, true); dv.setUint32(36, 3, true); b.set([1, 2, 3], 40)
        const r = P.read(b)
        expect(r).toHaveLength(1)
        expect(r[0]).toMatchObject({ linktype: 147, time: 1000500 })
        expect(() => P.read(new Uint8Array(100))).toThrow()
        // A block length running past the end stops reading instead of overrunning.
        const f = P.write([{ linktype: 147, time: 0, data: Uint8Array.of(1, 2) }])
        expect(P.read(f.slice(0, f.length - 8))).toHaveLength(0)
    })
})
function concatBytes(a: Uint8Array, b: Uint8Array) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o }

describe('filter.js', () => {
    const pk = (fields: any) => ({ fields })
    const p1 = pk({ ble: true, 'ble.company': 'Apple', 'ble.name': 'Desk Tag', 'ble.rssi': -60, 'ble.adv_addr': 'c9:b3:05:0b:2b:55', 'ble.crc_ok': true, 'frame.len': 30 })
    const p2 = pk({ adsb: true, 'adsb.alt': 38000, 'adsb.icao': '40621d', 'frame.len': 14 })
    const p3 = pk({ ble: true, 'ble.crc_ok': false, 'frame.len': 15 })
    const run = (f: string) => { const r = F.parse(f); if (!r.ok) throw new Error(r.error); return [p1, p2, p3].filter((p) => F.test(r.ast, p)).length }

    it('filters like Wireshark', () => {
        expect(run('')).toBe(3)
        expect(run('ble')).toBe(2)
        expect(run('adsb')).toBe(1)
        expect(run('!ble')).toBe(1)
        expect(run('ble.company == Apple')).toBe(1)
        expect(run('ble.company == "apple"')).toBe(1)
        expect(run('ble.name contains tag')).toBe(1)
        expect(run('ble.rssi > -70 && ble.rssi <= -60')).toBe(1)
        expect(run('adsb.alt >= 30000 or ble.company eq Apple')).toBe(2)
        expect(run('not ble.crc_ok')).toBe(2)
        expect(run('ble && !ble.crc_ok')).toBe(1)
        expect(run('ble.crc_ok == false')).toBe(1)
        expect(run('ble.adv_addr == C9B3050B2B55')).toBe(1)
        expect(run('ble.adv_addr == c9-b3-05-0b-2b-55')).toBe(1)
        expect(run('frame.len < 0x10')).toBe(2)
        expect(run('(ble || adsb) && frame.len > 20')).toBe(1)
        expect(run('ble.company matches "google|apple"')).toBe(1)
    })

    it('reports errors with their position', () => {
        expect(F.parse('ble ==')).toMatchObject({ ok: false })
        expect(F.parse('(ble')).toMatchObject({ ok: false, error: 'Missing )' })
        expect(F.parse('ble.name == "x')).toMatchObject({ ok: false, error: 'Unterminated string', at: 12 })
        expect(F.parse('ble $ adsb')).toMatchObject({ ok: false, at: 4 })
        expect(F.parse('1abc')).toMatchObject({ ok: false })
        expect(F.parse('x'.repeat(600))).toMatchObject({ ok: false })
        expect(F.parse('('.repeat(40) + 'ble' + ')'.repeat(40))).toMatchObject({ ok: false, error: 'Too many parentheses' })
    })
})

// A fake Web Serial port: whatever is written goes to `device(bytes, send)`, which answers with send().
const fakePort = (device: (b: Uint8Array, send: (b: Uint8Array | string) => void) => void) => {
    let controller: any = null
    // A string is bytes, one per character (what a board writes to its UART).
    const send = (b: Uint8Array | string) => { if (controller) controller.enqueue(typeof b === 'string' ? Uint8Array.from(b, (c) => c.charCodeAt(0) & 0xff) : b) }
    const port: any = {
        readable: null, writable: null, signals: [] as any[],
        async open() {
            port.readable = new ReadableStream({ start(c) { controller = c } })
            port.writable = new WritableStream({ write(chunk: Uint8Array) { device(chunk, send) } })
        },
        async close() { try { controller.close() } catch (_) { /* closed */ } port.readable = null; port.writable = null },
        async setSignals(s: any) { port.signals.push(s) },
    }
    return { port, send }
}

describe('serial.js: Link', () => {
    it('feeds the console until claimed, then buffers lines and bytes', async () => {
        const seen: string[] = []
        const { port, send } = fakePort((b, out) => out(b)) // an echo device
        const link = new Link(port, { onData: (b: Uint8Array) => seen.push(new TextDecoder().decode(b)) })
        await link.open(115200)
        await link.write('hello\n')
        await new Promise((r) => setTimeout(r, 10))
        expect(seen.join('')).toBe('hello\n')
        const release = link.claim('test')
        expect(() => link.claim('other')).toThrow(/busy/)
        await link.write('line one\r\nrest')
        expect(await link.readLine(500)).toBe('line one')
        expect(new TextDecoder().decode(await link.readBytes(4, 500))).toBe('rest')
        send('abc>xyz')
        expect(new TextDecoder().decode(await link.readUntil('>', 500))).toBe('abc>')
        await expect(link.readLine(50)).rejects.toThrow(/Timed out/)
        release()
        await new Promise((r) => setTimeout(r, 10))
        expect(seen.join('')).toBe('hello\nxyz')
        await link.reset()
        expect(port.signals).toEqual([{ dataTerminalReady: false, requestToSend: true }, { dataTerminalReady: false, requestToSend: false }])
        await link.close()
        expect(link.isOpen).toBe(false)
        await expect(link.write('x')).rejects.toThrow(/closed/)
    })

    it('gives up on bytes that were lost, but not on slow ones', async () => {
        const { port, send } = fakePort(() => undefined), link = new Link(port), wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
        await link.open(115200)
        link.claim('test')
        send('abc')
        const t0 = Date.now()
        await expect(link.readBytes(10, 5000, 60)).rejects.toMatchObject({ timeout: true, message: 'Only 3 bytes came of 10 bytes' })
        expect(Date.now() - t0).toBeLessThan(1500)
        const slow = link.readBytes(12, 5000, 200)
        for (const c of 'defghijkl') { await wait(30); send(c) }
        expect(new TextDecoder().decode(await slow)).toBe('abcdefghijkl')
        // Nothing at all yet: that is waiting, not a loss.
        const later = link.readLine(5000, 40)
        await wait(150); send('here\n')
        expect(await later).toBe('here')
        await link.close()
    })
})

// A fake MicroPython board: the raw REPL and raw-paste protocol, running only the "# wb" snippets
// against an in-memory file system. Its raw-paste answer is an ESP32's: "R\x01", the window (two
// bytes), then a first "\x01". It also knows upy.js's staging snippets (long code over WebREPL);
// `dev.ran` is every piece of code it ran, staged code joined.
const fakeBoard = ({ paste = true, win = 128 } = {}) => {
    const ran: string[] = []
    let staged: Uint8Array[] | null = null
    const files: any = { '/boot.py': new TextEncoder().encode('# boot\n'), '/lib/util.py': new TextEncoder().encode('X = 1\n') }
    const dirs: any = { '/': true, '/lib': true }
    let mode = 'friendly', code = '', pasteWin = 0
    let globalsWrite: string | null = null
    const run = (src: string, send: (b: string) => void) => {
        src = Buffer.from(src, 'latin1').toString('utf8') // the code arrived as bytes, one per character
        const STAGE = load('upy').STAGE
        if (src === STAGE.init) { staged = []; send('\x04\x04>'); return }
        const piece = /^_wb_p\("([A-Za-z0-9+/=]*)"\)$/.exec(src)
        if (piece && staged) { staged.push(new Uint8Array(Buffer.from(piece[1], 'base64'))); send('\x04\x04>'); return }
        if (src === STAGE.run && staged) { src = Buffer.concat(staged).toString('utf8'); staged = null }
        ran.push(src)
        const m = /^# wb (\S+)(.*)/.exec(src)
        let out = '', err = ''
        const args = m ? (m[2].match(/"(?:[^"\\]|\\.)*"/g) || []).map((s) => JSON.parse(s)) : []
        try {
            if (!m) out = 'ran\n'
            else if (m[1] === 'info') out = JSON.stringify({ machine: 'Fake ESP32-C3 with ESP32C3', release: '1.29.0', version: 'v1.29.0', platform: 'esp32', fs: [2000000, 1500000] }) + '\n'
            else if (m[1] === 'list') {
                const r: any[] = []
                Object.keys(dirs).filter((d) => d !== '/').forEach((d) => r.push([d, 1, 0]))
                Object.keys(files).forEach((f) => r.push([f, 0, files[f].length]))
                out = JSON.stringify(r) + '\n'
            } else if (m[1] === 'read') {
                const f = files[args[0]]
                if (!f) throw new Error("OSError: [Errno 2] ENOENT")
                out = Buffer.from(f).toString('base64') + '\n'
            } else if (m[1] === 'write-begin') { globalsWrite = args[0] + load('upy').PART; files[globalsWrite as string] = new Uint8Array(0) }
            else if (m[1] === 'write-chunk') {
                if (dev.failChunk && --dev.failChunk === 0) throw new Error('MemoryError: memory allocation failed')
                const b64 = JSON.parse((/_wb_a\(("[^"]*")\)/.exec(src) || [])[1])
                const add = new Uint8Array(Buffer.from(b64, 'base64'))
                files[globalsWrite as string] = concatBytes(files[globalsWrite as string], add)
            } else if (m[1] === 'write-end') { files[args[0]] = files[globalsWrite as string]; delete files[globalsWrite as string]; globalsWrite = null }
            else if (m[1] === 'write-abort') { delete files[globalsWrite as string]; globalsWrite = null }
            else if (m[1] === 'sha256') out = JSON.stringify(files[args[0]] ? crypto.createHash('sha256').update(files[args[0]]).digest('hex') : null) + '\n'
            else if (m[1] === 'mkdir') dirs[args[0]] = true
            else if (m[1] === 'remove') { delete files[args[0]]; delete dirs[args[0]] }
            else if (m[1] === 'rename') { files[args[1]] = files[args[0]]; delete files[args[0]] }
        } catch (e: any) { err = `Traceback (most recent call last):\n${e.message}\n` }
        send(`${out}\x04${err}\x04>`)
    }
    const dev: any = (bytes: Uint8Array, send: (b: string) => void) => {
        for (const c of Array.from(bytes)) {
            const ch = String.fromCharCode(c)
            if (mode === 'paste') {
                if (c === 4) { send('\x04'); mode = 'raw'; run(code, send); code = ''; continue }
                code += ch
                if (--pasteWin === 0) { pasteWin = win; send('\x01') }
                continue
            }
            if (mode === 'raw-paste-req') { code += ch; if (code.length === 2) { if (code === 'A\x01' && paste) { mode = 'paste'; pasteWin = win; send('R\x01' + String.fromCharCode(win & 0xff, win >> 8) + '\x01') } else { mode = 'raw'; send('R\x00') } code = '' } continue }
            if (c === 1) { mode = 'raw'; code = ''; send('raw REPL; CTRL-B to exit\r\n>'); continue }
            if (c === 2) { mode = 'friendly'; send('\r\nMicroPython v1.29.0\r\n>>> '); continue }
            if (c === 3) { code = ''; if (mode === 'friendly') send('\r\n>>> '); continue }
            if (mode === 'raw') {
                if (c === 5 && !code) { mode = 'raw-paste-req'; continue }
                if (c === 4) { send('OK'); run(code, send); code = ''; continue }
                code += ch
            }
        }
    }
    dev.ran = ran
    return dev
}

describe('upy.js: MicroPython over the raw REPL', () => {
    const pyOk = (() => { const r = spawnSync('python3', ['--version']); return !r.error && r.status === 0 })()
    // The raw REPL runs code in __main__, where main.py's program keeps its names (the Web file
    // manager running in the background has a walk() of its own): a snippet must leave none behind.
    it.skipIf(!pyOk)('its snippets compile and leave no names in __main__ but _wb_ ones', async () => {
        const board = fakeBoard()
        const { port } = fakePort(board)
        const link = new Link(port)
        await link.open(115200)
        link.claim('upy')
        const mp = new MicroPython(link)
        await mp.info()
        await mp.list('/')
        await mp.write('/a b.py', new TextEncoder().encode('x = 1\n'))
        await mp.read('/a b.py')
        await mp.sha256('/a b.py')
        await mp.mkdir('/lib/deep')
        await mp.rename('/a b.py', '/c.py')
        await mp.remove('/c.py')
        board.failChunk = 1
        await expect(mp.write('/d.py', new TextEncoder().encode('y = 2\n'))).rejects.toThrow(/MemoryError/)
        await mp.exitRaw()
        await link.close()
        const snippets = board.ran.filter((src: string) => src.startsWith('# wb '))
        expect(new Set(snippets.map((src: string) => src.split(/[ \n]/)[2])).size).toBe(11)
        const check = `
import ast, json, sys
bad = []
for src in json.load(sys.stdin):
    for node in ast.parse(src).body:
        names = []
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)): names = [node.name]
        elif isinstance(node, (ast.Import, ast.ImportFrom)): names = [a.asname or a.name for a in node.names]
        elif isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign, ast.For, ast.With)):
            names = [n.id for n in ast.walk(node) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)]
        bad += [(src.split(chr(10))[0], n) for n in names if n != '_wb' and not n.startswith('_wb_')]
print(json.dumps(bad))
`
        const r = spawnSync('python3', ['-I', '-c', check], { input: JSON.stringify(snippets), encoding: 'utf8' })
        expect(r.stderr).toBe('')
        expect(JSON.parse(r.stdout)).toEqual([])
    })

    for (const paste of [true, false]) {
        it(`lists, reads, writes and removes files (${paste ? 'raw-paste' : 'plain raw'} mode)`, async () => {
            const { port } = fakePort(fakeBoard({ paste }))
            const link = new Link(port)
            await link.open(115200)
            link.claim('upy')
            const mp = new MicroPython(link)
            const info = await mp.info()
            expect(info.release).toBe('1.29.0')
            expect(mp.pasteOk).toBe(paste)
            const list = await mp.list('/')
            expect(list).toContainEqual(['/lib/util.py', 0, 6])
            expect(new TextDecoder().decode(await mp.read('/boot.py'))).toBe('# boot\n')
            const big = new Uint8Array(5000)
            for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff
            const progress: number[] = []
            await mp.write('/data.bin', big, (n: number) => progress.push(n))
            expect(progress).toEqual([2048, 4096, 5000])
            expect(toHex(await mp.read('/data.bin'))).toBe(toHex(big))
            expect(await mp.sha256('/data.bin')).toBe(crypto.createHash('sha256').update(big).digest('hex'))
            expect(await mp.sha256('/missing.py')).toBe(null)
            await mp.rename('/data.bin', '/d.bin')
            await mp.remove('/d.bin')
            expect((await mp.list('/')).some((e: any) => e[0] === '/d.bin')).toBe(false)
            await expect(mp.read('/missing.py')).rejects.toThrow(/ENOENT/)
            const r = await mp.exec('print(1)')
            expect(r).toEqual({ out: 'ran\n', err: '' })
            await mp.exitRaw()
            await link.close()
        })
    }

    it('a write cut short leaves the old file as it was, and no pieces behind', async () => {
        const board = fakeBoard()
        const { port } = fakePort(board)
        const link = new Link(port)
        await link.open(115200)
        link.claim('upy')
        const mp = new MicroPython(link)
        const before = await mp.read('/boot.py')
        board.failChunk = 3 // the third 2 KB piece fails
        await expect(mp.write('/boot.py', new Uint8Array(7000).fill(65))).rejects.toThrow(/MemoryError/)
        expect(toHex(await mp.read('/boot.py'))).toBe(toHex(before))
        expect((await mp.list('/')).filter((e: any) => e[0].endsWith(load('upy').PART))).toEqual([])
        // A whole write replaces it.
        await mp.write('/boot.py', new TextEncoder().encode('# new boot\n'))
        expect(new TextDecoder().decode(await mp.read('/boot.py'))).toBe('# new boot\n')
        expect((await mp.list('/')).map((e: any) => e[0]).sort()).toEqual(['/boot.py', '/lib', '/lib/util.py'])
        await mp.exitRaw()
        await link.close()
    })
})

// A fake WebSocket to a board's WebREPL: it asks for the password, then hands each text frame to
// `device` as UTF-8 bytes and sends back what the device answers (a string of bytes, one per
// character) as a text frame. Like a browser, it fails the connection when such a frame isn't
// UTF-8 (`failed`). `frames` is every frame sent.
// What a connected client receives when the board turns another one away, frame by frame, as a
// real ESP32 sent it (probe-webrepl-concurrent.mjs).
const KNOCK = ['\r\n', 'Concurrent WebREPL connection from', ' ', '(', "'", ...'192.168.4.2'.split(''), "'", ', ', '50129', ')', ' ', 'rejected', '\r\n']

const fakeWebRepl = ({ password = 'pw1234', device = null as any, refuse = false, silent = false } = {}) => {
    const sockets: any[] = []
    class FakeWS {
        url: string; readyState = 0; binaryType = ''; frames: string[] = []; loggedIn = false; got: number[] = []; failed = false
        onmessage: any = null; onclose: any = null; onerror: any = null
        constructor(url: string) {
            this.url = url
            sockets.push(this)
            setTimeout(() => {
                if (refuse) { this.readyState = 3; if (this.onerror) this.onerror({}); if (this.onclose) this.onclose({}); return }
                this.readyState = 1
                if (!silent) this.emit('Password: ')
            }, 1)
        }
        emit(s: string) { if (this.onmessage) this.onmessage({ data: s }) }
        send(data: any) {
            if (typeof data !== 'string') throw new Error('a binary frame (that is the file protocol)')
            if (this.readyState !== 1) throw new Error('not open')
            this.frames.push(data)
            if (!this.loggedIn) {
                if (data === `${password}\r`) { this.loggedIn = true; this.emit('\r\nWebREPL connected\r\n>>> ') } else { this.emit('\r\nAccess denied\r\n'); this.close() }
                return
            }
            const bytes = new TextEncoder().encode(data)
            this.got.push(...Array.from(bytes))
            if (device) device(bytes, (b: string) => this.emitBytes(b))
        }
        emitBytes(b: string) {
            if (this.readyState !== 1) return
            let text
            try { text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(b, (c) => c.charCodeAt(0) & 0xff)) } catch (_) { this.failed = true; this.close(); return }
            this.emit(text)
        }
        close() { if (this.readyState === 3) return; this.readyState = 3; setTimeout(() => { if (this.onclose) this.onclose({}) }, 0) }
    }
    return { WS: FakeWS, sockets }
}

describe('webrepl.js: a board over Wi-Fi', () => {
    const W = load('webrepl')

    it('checks the address, port and password', () => {
        expect(W.DEFAULTS).toEqual({ host: '192.168.4.1', port: 8266, relayPort: 8267 })
        expect(W.checkTarget({ host: ' 192.168.4.1 ', port: '8266' })).toEqual({ host: '192.168.4.1', port: 8266 })
        expect(W.checkTarget({ host: 'ESP-Board.local', port: 8266 })).toEqual({ host: 'esp-board.local', port: 8266 })
        for (const host of ['', 'http://192.168.4.1', '192.168.4.1:8266', 'a/b', 'user@host', 'a..b', '-a.local', 'x'.repeat(254)]) expect(() => W.checkTarget({ host, port: 8266 }), host).toThrow()
        expect(() => W.checkTarget({ host: '192.168.1.300', port: 8266 })).toThrow(/above 255/)
        for (const port of [0, 65536, 1.5, 'abc', null]) expect(() => W.checkTarget({ host: '10.0.0.2', port }), String(port)).toThrow(/port/)
        expect(W.checkPassword('k7m2qx')).toBe('k7m2qx')
        expect(W.checkPassword(123456)).toBe('123456')
        expect(() => W.checkPassword('')).toThrow(/needs its password/)
        expect(() => W.checkPassword(null)).toThrow(/needs its password/)
        expect(() => W.checkPassword('1234567890')).toThrow(/at most 9/)
        expect(() => W.checkPassword('ab\x03cd')).toThrow(/control/)
    })

    it('knows which addresses are local and when the relay is needed', () => {
        for (const h of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.20', '169.254.3.4']) expect(W.isPrivate(h), h).toBe(true)
        for (const h of ['172.32.0.1', '172.15.0.1', '8.8.8.8', '127.0.0.1', '192.169.0.1', 'esp.local', '10.0.0.256']) expect(W.isPrivate(h), h).toBe(false)
        for (const h of ['localhost', '127.0.0.1', '127.8.9.10']) expect(W.isLoopback(h), h).toBe(true)
        for (const h of ['192.168.1.20', 'esp.local', '128.0.0.1']) expect(W.isLoopback(h), h).toBe(false)
        expect(W.relayNeeded('https:', '192.168.1.20')).toBe(true)
        expect(W.relayNeeded('https:', 'esp.local')).toBe(true)
        expect(W.relayNeeded('https:', '127.0.0.1')).toBe(false)
        expect(W.relayNeeded('http:', '192.168.1.20')).toBe(false)
        expect(W.urlFor({ host: '192.168.1.20', port: 8266 })).toBe('ws://192.168.1.20:8266/')
        expect(W.urlFor({ host: '192.168.1.20', port: 8266, relay: 8267 })).toBe('ws://127.0.0.1:8267/192.168.1.20:8266')
        expect(new W.WebReplPort({ host: '192.168.1.20', password: 'x', relay: 9000 }).url).toBe('ws://127.0.0.1:9000/192.168.1.20:8266')
        expect(() => new W.WebReplPort({ host: 'esp.local', password: 'x', relay: 8267 })).toThrow(/local network/)
        expect(() => new W.WebReplPort({ host: '8.8.8.8', password: 'x', relay: 8267 })).toThrow(/local network/)
        expect(() => new W.WebReplPort({ host: '10.0.0.2', password: 'x', relay: 70000 })).toThrow(/relay's port/)
        // wos-proxy: its relay under /relay, its pairing code as ?key=
        const key = 'wos_' + 'k'.repeat(24)
        expect(new W.WebReplPort({ host: '192.168.1.20', password: 'x', relay: { port: 7820, key } }).url).toBe(`ws://127.0.0.1:7820/relay/192.168.1.20:8266?key=${key}`)
        expect(() => new W.WebReplPort({ host: '192.168.1.20', password: 'x', relay: { port: 7820, key: 'nope' } })).toThrow(/pairing code/)
        expect(() => new W.WebReplPort({ host: '8.8.8.8', password: 'x', relay: { port: 7820, key } })).toThrow(/local network/)
        const p = new W.WebReplPort({ host: '10.0.0.2', password: 'x' })
        expect(p.getInfo()).toEqual({ webrepl: '10.0.0.2:8266' })
        expect(p.textFrames).toBe(true)
    })

    it('cuts text into pieces on character boundaries', () => {
        const text = 'aé€😀'.repeat(60)
        for (const max of [1, 4, 7, 128]) {
            const parts = W.pieces(text, max)
            expect(parts.join('')).toBe(text)
            for (const part of parts) expect(new TextEncoder().encode(part).length <= Math.max(max, 4)).toBe(true)
        }
        expect(W.pieces('', 10)).toEqual([])
    })

    it('logs in, then carries keys and output both ways, and hangs up', async () => {
        const echo = (b: Uint8Array, send: (s: string) => void) => send(String.fromCharCode(...Array.from(b)))
        const { WS, sockets } = fakeWebRepl({ password: 'k7m2qx', device: echo })
        const seen: string[] = []
        let closed = 0
        const port = new W.WebReplPort({ host: '192.168.1.20', port: 8266, password: 'k7m2qx', WebSocketImpl: WS })
        const link = new Link(port, { onData: (b: Uint8Array) => seen.push(new TextDecoder().decode(b)), onClose: () => closed++ })
        await link.open(115200)
        const ws = sockets[0]
        expect(ws.url).toBe('ws://192.168.1.20:8266/')
        expect(ws.binaryType).toBe('arraybuffer')
        expect(ws.frames[0]).toBe('k7m2qx\r')
        await new Promise((r) => setTimeout(r, 5))
        expect(seen.join('')).toContain('WebREPL connected\r\n>>> ')
        seen.length = 0
        await link.write('print("°C")\r\x03')
        await new Promise((r) => setTimeout(r, 5))
        expect(seen.join('')).toBe('print("°C")\r\x03')
        // A long paste goes out in pieces of at most 128 bytes, characters whole.
        const long = 'é'.repeat(300)
        seen.length = 0
        await link.write(long)
        const frames = ws.frames.slice(-5)
        expect(frames.join('')).toBe(long)
        expect(frames.every((f: string) => new TextEncoder().encode(f).length <= 128)).toBe(true)
        await new Promise((r) => setTimeout(r, 5))
        expect(seen.join('')).toBe(long)
        // The board hangs up: the Link sees the end.
        ws.close()
        await new Promise((r) => setTimeout(r, 20))
        expect(link.isOpen).toBe(false)
        expect(closed).toBe(1)
        expect(port.readable).toBe(null)
        await expect(link.write('x')).rejects.toThrow(/closed/)
    })

    it('says why a login failed', async () => {
        const denied = fakeWebRepl({ password: 'right' })
        await expect(new W.WebReplPort({ host: '10.0.0.2', password: 'wrong', WebSocketImpl: denied.WS }).open()).rejects.toMatchObject({ code: 'denied', message: /refused the password/ })
        const off = fakeWebRepl({ refuse: true })
        await expect(new W.WebReplPort({ host: '10.0.0.2', password: 'x', WebSocketImpl: off.WS }).open()).rejects.toMatchObject({ code: 'unreachable', message: /one at a time/ })
        await expect(new W.WebReplPort({ host: '10.0.0.2', password: 'x', relay: 8267, WebSocketImpl: off.WS }).open()).rejects.toMatchObject({ code: 'unreachable', message: /webrepl-relay\.mjs/ })
        const quiet = fakeWebRepl({ silent: true })
        const p = new W.WebReplPort({ host: '10.0.0.2', password: 'x', timeout: 30, WebSocketImpl: quiet.WS })
        await expect(p.open()).rejects.toThrow(/No answer from WebREPL at 10\.0\.0\.2:8266/)
        expect(quiet.sockets[0].readyState).toBe(3)
        expect(p.ws).toBe(null)
    })

    it('runs MicroPython over it without raw-paste (an ESP32\'s answer to it isn\'t UTF-8), long code staged', async () => {
        const board = fakeBoard({ paste: true, win: 128 })
        const { WS, sockets } = fakeWebRepl({ password: 'k3y', device: board })
        const port = new W.WebReplPort({ host: '192.168.4.1', password: 'k3y', WebSocketImpl: WS })
        const link = new Link(port)
        await link.open(115200)
        link.claim('upy')
        const mp = new MicroPython(link)
        expect((await mp.info()).release).toBe('1.29.0')
        expect(mp.pasteOk).toBe(false)
        // 1100 bytes of two-, three- and four-byte characters: staged in pieces, run joined.
        const code = `print("${'°é€😀'.repeat(100)}")`
        expect(await mp.exec(code)).toEqual({ out: 'ran\n', err: '' })
        expect(board.ran).toContain(code)
        const short = 'print("21 °C ✓")'
        expect(await mp.exec(short)).toEqual({ out: 'ran\n', err: '' })
        expect(board.ran).toContain(short)
        const big = new Uint8Array(3000).map((_, i) => (i * 13) & 0xff)
        const progress: number[] = []
        await mp.write('/data.bin', big, (n: number) => progress.push(n))
        expect(progress).toEqual([2048, 3000])
        expect(toHex(await mp.read('/data.bin'))).toBe(toHex(big))
        expect(await mp.sha256('/data.bin')).toBe(crypto.createHash('sha256').update(big).digest('hex'))
        await expect(mp.read('/missing.py')).rejects.toThrow(/ENOENT/)
        const ws = sockets[0]
        expect(ws.failed).toBe(false)
        expect(ws.frames.some((f: string) => f.includes('\x05A\x01'))).toBe(false)
        // Every piece fits the board's 260-byte input buffer in one go.
        expect(Math.max(...ws.frames.map((f: string) => new TextEncoder().encode(f).length))).toBeLessThanOrEqual(load('upy').STAGE.small)
        await mp.exitRaw()
        await link.close()
        expect(ws.readyState).toBe(3)
    })

    it('takes out the board\'s line about a client it turned away, wherever it lands', () => {
        const got: string[] = []
        const f = new W.NoticeFilter((from: string) => got.push(from))
        // Frame by frame, between a raw REPL's "OK" and its output.
        let out = f.push('OK')
        for (const k of KNOCK) out += f.push(k)
        out += f.push('{"a": 1}\r\n') + f.push('\x04\x04>')
        expect(out + f.flush()).toBe('OK{"a": 1}\r\n\x04\x04>')
        expect(got).toEqual(['192.168.4.2'])
        // In one frame, twice, in the middle of a line.
        expect(f.push(`ab${KNOCK.join('')}cd${KNOCK.join('')}`) + f.flush()).toBe('abcd')
        expect(got.length).toBe(3)
        // A line end is kept back only until the next frame shows it isn't one.
        expect(f.push('x = 1\r\n')).toBe('x = 1')
        expect(f.wait).toBe(150)
        expect(f.push('>>> ')).toBe('\r\n>>> ')
        expect(f.wait).toBe(0)
        // Something that only starts like one goes on as it was.
        expect(f.push('\r\nConcurrent WebREPL connection from you\r\n') + f.flush()).toBe('\r\nConcurrent WebREPL connection from you\r\n')
        expect(f.push('\r\nConcurrent WebREPL connection from (')).toBe('')
        expect(f.wait).toBe(1000)
        expect(f.flush()).toBe('\r\nConcurrent WebREPL connection from (')
        expect(got.length).toBe(3)
    })

    it('a write over it survives other clients knocking (the notices are reported, not read as replies)', async () => {
        const board = fakeBoard({ win: 128 })
        let oks = 0, ends = 0
        // Knocks land just before "OK" (where a write used to fail) and inside replies.
        const knocking = (b: Uint8Array, send: (s: string) => void) => board(b, (s: string) => {
            if (s === 'OK' && ++oks % 4 === 0) KNOCK.forEach(send)
            if (s.includes('\x04') && ++ends % 3 === 0) { const i = s.indexOf('\x04'); send(s.slice(0, i)); KNOCK.forEach(send); send(s.slice(i)); return }
            send(s)
        })
        const { WS, sockets } = fakeWebRepl({ password: 'k3y', device: knocking })
        const notices: string[] = []
        const seen: string[] = []
        const port = new W.WebReplPort({ host: '192.168.1.20', password: 'k3y', WebSocketImpl: WS, onNotice: (from: string) => notices.push(from) })
        const link = new Link(port, { onData: (b: Uint8Array) => seen.push(new TextDecoder().decode(b)) })
        await link.open(115200)
        link.claim('upy')
        const mp = new MicroPython(link)
        const big = new Uint8Array(6500).map((_, i) => (i * 31) & 0xff)
        await mp.write('/main.py', big)
        expect(toHex(await mp.read('/main.py'))).toBe(toHex(big))
        expect(notices.length).toBeGreaterThan(10)
        expect(new Set(notices)).toEqual(new Set(['192.168.4.2']))
        expect(seen.join('')).not.toContain('Concurrent')
        expect(sockets[0].failed).toBe(false)
        await mp.exitRaw()
        await link.close()
    })

    it('the fake fails the connection like a browser when raw-paste is asked for', async () => {
        const { WS, sockets } = fakeWebRepl({ password: 'k3y', device: fakeBoard({ win: 128 }) })
        const port = new W.WebReplPort({ host: '192.168.4.1', password: 'k3y', WebSocketImpl: WS })
        const link = new Link(port)
        await link.open(115200)
        await link.write('\r\x01')
        await new Promise((r) => setTimeout(r, 5))
        await link.write('\x05A\x01')
        await new Promise((r) => setTimeout(r, 20))
        expect(sockets[0].failed).toBe(true)
        expect(link.isOpen).toBe(false)
    })
})

describe('records.js: packet rows', () => {
    it('a capture file read back gives the same rows, and filters see the same fields', () => {
        const R = load('records')
        R.setDeps(load)
        const adv = (parts: number[][]) => Uint8Array.from(([] as number[]).concat(...parts.map((p) => [p.length].concat(p))))
        const frame = B.build({ addr: 'c0:ff:ee:12:34:56', data: adv([[0x01, 0x06], [0x09].concat(Array.from(new TextEncoder().encode('Desk Tag')))]) })
        const ble = R.fromBle({ frame, channel: 38, crcOk: true, rssi: -40, snr: 21, cfo: 12000 }, 1767225600000)
        const mode = A.fromHex('8D4840D6202CC371C32CE0576098')
        const adsb = R.fromAdsb(mode, A.decode(mode), 1767225600500)
        const bits = '101100111000111101011010'
        const burst = O.bursts(O.pulses(O.modulateEv1527(bits, 1e6, { t: 320, repeats: 5, rng: rngFrom(2) }), 1e6).pulses)[0]
        const ook = R.fromOok(O.decodeBurst(burst), 433.92e6, 1767225601000)
        const rows = [ble, adsb, ook]
        expect(rows.map((r) => r.proto)).toEqual(['BLE', 'ADS-B', 'OOK'])
        expect(ble.fields['frame.src']).toMatch(/c0:ff:ee:12:34:56/i)
        expect(ble.fields['frame.len']).toBe(frame.length)
        const back = P.read(R.toFile(rows)).map(R.fromFile)
        const view = (r: any) => [r.proto, r.src, r.dst, r.info, r.len, Math.round(r.time), toHex(r.bytes)]
        expect(back.map(view)).toEqual(rows.map(view))
        const f = F.parse('ble.name == "Desk Tag" || adsb.callsign == KLM1023 || ook.ev1527.key')
        expect(f.ok).toBe(true)
        expect(back.filter((r: any) => F.test(f.ast, r)).length).toBe(3)
        expect(back.filter((r: any) => F.test(F.parse('frame.protocol == "ads-b"').ast, r)).map((r: any) => r.proto)).toEqual(['ADS-B'])
    })
})

describe('layout.js: panes and tabs', () => {
    const L = load('layout')
    const tabs = (l: any) => l.groups.map((g: any) => g.tabs.join(' '))

    it('opens each tab once, after the active one, and shows it where it is', () => {
        let l = L.make([L.tabKey('console', 'd1')])
        expect(L.tabKey('packets', 'd1')).toBe('packets')
        l = L.open(l, 'radio@d1')
        l = L.open(l, 'console@d1')
        l = L.open(l, 'flash@d1')
        expect(tabs(l)).toEqual(['console@d1 flash@d1 radio@d1'])
        expect(L.current(l)).toBe('flash@d1')
        expect(L.open(l, 'bogus@d1')).toBe(l)
        expect(L.open(l, 'console')).toBe(l) // a device view needs its device
    })

    it('splits, moves tabs between panes and closes empty panes', () => {
        let l = L.make(['console@d1', 'radio@d1'], 'console@d1')
        l = L.split(l)
        expect(l.groups.length).toBe(2)
        expect(l.focus).toBe(1)
        expect(l.sizes).toEqual([0.5, 0.5])
        l = L.open(l, 'console@d2')
        expect(tabs(l)).toEqual(['console@d1 radio@d1', 'console@d2'])
        // Opening a tab that's open in the other pane shows it there.
        l = L.open(l, 'radio@d1')
        expect(l.focus).toBe(0)
        expect(l.groups[0].active).toBe('radio@d1')
        l = L.move(l, 'radio@d1', 1, 'console@d2')
        expect(tabs(l)).toEqual(['console@d1', 'radio@d1 console@d2'])
        expect(l.groups[0].active).toBe('console@d1')
        // Moving the last tab out of a pane closes it; the pane on the left takes its room.
        l = L.move(l, 'console@d1', 1)
        expect(tabs(l)).toEqual(['radio@d1 console@d2 console@d1'])
        expect(l.sizes).toEqual([1])
        // A move to the number of panes makes a new pane on the right.
        l = L.move(l, 'console@d2', 1)
        expect(tabs(l)).toEqual(['radio@d1 console@d1', 'console@d2'])
        l = L.close(l, 'console@d2')
        expect(tabs(l)).toEqual(['radio@d1 console@d1'])
        l = L.close(L.close(l, 'radio@d1'), 'console@d1')
        expect(l.groups).toEqual([{ tabs: [], active: null }])
    })

    it('stops at three panes and keeps widths sane', () => {
        let l = L.split(L.split(L.make(['packets'])))
        expect(l.groups.length).toBe(3)
        expect(L.split(l)).toBe(l)
        l = L.resize(L.make(['packets']), 1, 0.5)
        l = L.resize(L.split(L.make(['packets'])), 1, 0.01)
        expect(l.sizes[0]).toBeCloseTo(0.12)
        expect(l.sizes[0] + l.sizes[1]).toBeCloseTo(1)
        expect(L.normalize({ groups: [{ tabs: ['packets', 'packets', 'x'] }], sizes: [3] })).toEqual({ groups: [{ tabs: ['packets'], active: 'packets' }], focus: 0, sizes: [1] })
    })

    it('drops a removed device\'s tabs', () => {
        let l = L.open(L.split(L.make(['console@d1', 'packets'])), 'radio@d2')
        l = L.dropDevice(l, 'd2')
        expect(tabs(l)).toEqual(['console@d1 packets'])
    })

    it('saves devices by their place in the list and restores them onto new ids', () => {
        const l = L.open(L.split(L.make(['console@d1', 'packets'])), 'radio@d7')
        const saved = L.save(l, (id: string) => ['d1', 'd7'].indexOf(id))
        expect(saved.groups).toEqual([{ tabs: ['console@0', 'packets'], active: 'packets' }, { tabs: ['radio@1'], active: 'radio@1' }])
        const back = L.restore(saved, (i: number) => ['a1', 'a2'][i])
        expect(back.groups.map((g: any) => g.tabs)).toEqual([['console@a1', 'packets'], ['radio@a2']])
        // A device that didn't come back takes its tabs, and a pane left empty, with it.
        const fewer = L.restore(saved, (i: number) => ['a1'][i])
        expect(fewer.groups.map((g: any) => g.tabs)).toEqual([['console@a1', 'packets']])
        expect(fewer.sizes).toEqual([1])
        expect(L.restore(null, () => 'x')).toBe(null)
    })
})

describe('identify.js: what sent it', () => {
    const I = load('identify')
    const TABLES = 'docs/public/vendor/idtables/2026-12-25'
    I.setTables({ bt: JSON.parse(fs.readFileSync(path.join(ROOT, TABLES, 'bt.json'), 'utf8')), oui: fs.readFileSync(path.join(ROOT, TABLES, 'oui.txt'), 'utf8') })
    // AD structures from [type, bytes] pairs.
    const ad = (...parts: [number, number[]][]) => Uint8Array.from(([] as number[]).concat(...parts.map(([t, b]) => [b.length + 1, t, ...b])))
    const le = (v: number) => [v & 0xff, v >> 8]
    const RANDOM = 'd3:11:22:33:44:55' // random static (top bits 11)
    const adv = (data: Uint8Array, address = RANDOM, random = true, pdu = 0) => I.ble({ address, random, pdu, data })
    const read = (r: any, label: string) => (r.readings.find((x: any) => x.label === label) || {}).value

    it('looks makers up by MAC address, never for made-up addresses', () => {
        expect(I.macVendor('3c:22:fb:01:02:03')).toBe('Apple')
        expect(I.macVendor('00:4b:12:aa:bb:cc')).toBe('Espressif')
        expect(I.macVendor('00:1b:c5:00:1f:ff')).toBe('OpenRB.com, Direct SIA') // a 36-bit block beats its 24-bit parent
        expect(I.macVendor('3e:22:fb:01:02:03')).toBe(null) // locally administered
        expect(I.isLocalMac('da:a1:19:00:00:01')).toBe(true)
        expect(I.bleAddressType(RANDOM, true)).toBe('random static')
        expect(I.bleAddressType('5a:00:00:00:00:01', true)).toBe('random private (rotates)')
        expect(I.bleAddressType('3c:22:fb:01:02:03', false)).toBe('public')
    })

    it('warns about an AirTag away from its owner, and reads its battery', () => {
        const key = Array.from({ length: 22 }, (_, i) => i + 1)
        const r = adv(ad([0xff, [...le(0x004c), 0x12, 0x19, 0x90, ...key, 0x01, 0x00]]))
        expect(r.type).toBe('tracker')
        expect(r.model).toBe('AirTag')
        expect(r.tracker).toEqual({ network: 'Apple Find My', kind: 'AirTag', separated: true, battery: 'low' })
        expect(r.stableId).toBe(`findmy:${toHex(Uint8Array.from(key))}`)
        expect(r.vendor).toBe('Apple')
        // Near its owner the advert is short, and there's nothing to warn about.
        const near = adv(ad([0xff, [...le(0x004c), 0x12, 0x02, 0x10, 0x00]]))
        expect(near.tracker.separated).toBe(false)
        expect(near.type).toBe('tracker')
        // A third-party Find My accessory isn't called Apple.
        const acc = adv(ad([0xff, [...le(0x004c), 0x12, 0x02, 0x20, 0x00]]))
        expect(acc.model).toBe('Find My accessory')
        expect(acc.vendor).toBe(null)
    })

    it('tells the other tracker networks apart', () => {
        const eid = Array.from({ length: 20 }, () => 0xab)
        const fmdn = adv(ad([0x01, [0x06]], [0x16, [...le(0xfeaa), 0x41, ...eid, 0x00]]))
        expect(fmdn.type).toBe('tracker')
        expect(fmdn.tracker).toMatchObject({ network: 'Google Find My Device', kind: 'tag', separated: true })
        const phone = adv(ad([0x01, [0x02]], [0x16, [...le(0xfeaa), 0x40, ...eid, 0x00]]))
        expect(phone.type).toBe('phone')
        expect(phone.tracker.separated).toBe(false)
        const smart = adv(ad([0x16, [...le(0xfd5a), 0x01, 0x02, 0x03]]))
        expect(smart.tracker.network).toBe('Samsung SmartThings Find')
        expect(smart.model).toBe('Samsung SmartTag')
        const tile = adv(ad([0x03, le(0xfeed)], [0x16, [...le(0xfeed), 0x02, 0x00]]))
        expect(tile.tracker.network).toBe('Tile')
        expect(tile.vendor).toBe('Tile')
        const chipolo = adv(ad([0x16, [...le(0xfe33), 0x00, 0x01]]))
        expect(chipolo.tracker).toMatchObject({ network: 'Chipolo', separated: true })
        const pebble = adv(ad([0x03, le(0xfa25)]))
        expect(pebble.tracker.network).toBe('Pebblebee')
        const galaxy = adv(ad([0x16, [...le(0xfd69), 0x00]]))
        expect(galaxy.type).toBe('phone')
        expect(galaxy.tracker).toBe(null)
    })

    it('names beacons by what they broadcast, not by Apple', () => {
        const uuid = hexToBytes('e2c56db5dffb48d2b060d0f5a71096e0')
        const ib = adv(ad([0x01, [0x06]], [0xff, [...le(0x004c), 0x02, 0x15, ...uuid, 0x00, 0x01, 0x00, 0x2a, 0xc5]]))
        expect(ib.type).toBe('beacon')
        expect(ib.model).toBe('iBeacon')
        expect(ib.stableId).toBe('ibeacon:e2c56db5-dffb-48d2-b060-d0f5a71096e0:1:42')
        expect(ib.facts.find((f: string[]) => f[0] === 'iBeacon')[1]).toBe('e2c56db5-dffb-48d2-b060-d0f5a71096e0, major 1, minor 42, -59 dBm at 1 m')
        expect(ib.vendor).toBe(null)
        const url = adv(ad([0x03, le(0xfeaa)], [0x16, [...le(0xfeaa), 0x10, 0xeb, 0x03, ...Array.from('example', (c) => c.charCodeAt(0)), 0x07]]))
        expect(url.model).toBe('Eddystone-URL')
        expect(url.stableId).toBe('eddystone:https://example.com')
        const uid = adv(ad([0x16, [...le(0xfeaa), 0x00, 0xeb, ...Array.from({ length: 16 }, (_, i) => i)]]))
        expect(uid.facts[0]).toEqual(['Eddystone-UID', 'namespace 00010203040506070809, instance 0a0b0c0d0e0f'])
        const tlm = adv(ad([0x16, [...le(0xfeaa), 0x20, 0x00, 0x0b, 0xb8, 0x15, 0x80, 0, 0, 0, 1, 0x00, 0x00, 0x8c, 0xa0]]))
        expect(read(tlm, 'Battery')).toBe(3)
        expect(read(tlm, 'Temperature')).toBe(21.5)
        expect(read(tlm, 'Uptime')).toBe(1)
    })

    it('decodes sensor readings: BTHome, Ruuvi, Xiaomi, ATC / pvvx, Govee', () => {
        const bth = adv(ad([0x16, [...le(0xfcd2), 0x40, 0x01, 0x5d, 0x02, 0xca, 0x09, 0x03, 0xbf, 0x13, 0x3a, 0x01]]))
        expect(bth.type).toBe('sensor')
        expect([read(bth, 'Battery'), read(bth, 'Temperature'), read(bth, 'Humidity'), read(bth, 'Button')]).toEqual([93, 25.06, 50.55, 'press'])
        expect(I.bthome(Uint8Array.from([0x41, 0x01, 0x02])).encrypted).toBe(true)
        // Ruuvi's own test vector for data format 5.
        const ruuvi = adv(ad([0xff, [...le(0x0499), ...hexToBytes('0512fc5394c37c0004fffc040cac364200cdcbb8334c884f')]]))
        expect(ruuvi.model).toBe('RuuviTag')
        expect([read(ruuvi, 'Temperature'), read(ruuvi, 'Humidity'), read(ruuvi, 'Pressure'), read(ruuvi, 'Battery'), read(ruuvi, 'Movements')]).toEqual([24.3, 53.49, 1000.44, 2.977, 66])
        expect(ruuvi.stableId).toBe('ruuvi:cbb8334c884f')
        const mi = adv(ad([0x16, [...le(0xfe95), 0x50, 0x00, 0xaa, 0x01, 0x01, 1, 2, 3, 4, 5, 6, 0x0d, 0x10, 0x04, 0xe1, 0x00, 0x58, 0x02]]))
        expect(mi.type).toBe('sensor')
        expect([read(mi, 'Temperature'), read(mi, 'Humidity')]).toEqual([22.5, 60])
        expect(mi.vendor).toBe('Xiaomi')
        const atc = adv(ad([0x16, [...le(0x181a), 0xa4, 0xc1, 0x38, 1, 2, 3, 0x00, 0xe1, 0x3c, 0x5a, 0x0b, 0xb8, 0x01]]))
        expect([read(atc, 'Temperature'), read(atc, 'Humidity')]).toEqual([22.5, 60])
        const pvvx = adv(ad([0x16, [...le(0x181a), 3, 2, 1, 0x38, 0xc1, 0xa4, ...le(2251), ...le(6012), ...le(2980), 77, 9, 0]]))
        expect([read(pvvx, 'Temperature'), read(pvvx, 'Humidity')]).toEqual([22.51, 60.12])
        const govee = adv(ad([0x09, Array.from('GVH5075_1A2B', (c) => c.charCodeAt(0))], [0xff, [...le(0xec88), 0x00, 0x03, 0x6c, 0xc7, 0x64, 0x00]]))
        expect([read(govee, 'Temperature'), read(govee, 'Humidity'), read(govee, 'Battery')]).toEqual([22.4, 45.5, 100])
        expect(govee.vendor).toBe('Govee')
        // Below freezing: the top bit is the sign.
        expect(I.govee(Uint8Array.from([0x00, 0x80 | 0x00, 0xc3, 0x50 + 0x2a, 0x50]))[0].value).toBe(-5)
    })

    it('recognises phones, computers, headphones and accessories', () => {
        const nearby = adv(ad([0xff, [...le(0x004c), 0x10, 0x05, 0x01, 0x18, 0x00, 0x00, 0x00]]))
        expect(nearby.type).toBe('personal')
        expect(nearby.vendor).toBe('Apple')
        const pods = adv(ad([0xff, [...le(0x004c), 0x07, 0x19, 0x01, 0x0e, 0x20, ...Array.from({ length: 22 }, () => 0)]]))
        expect(pods.type).toBe('headphones')
        const swift = adv(ad([0xff, [...le(0x0006), 0x03, 0x00, 0x80]]))
        expect(swift.model).toBe('Swift Pair accessory')
        const watch = adv(ad([0x19, le(0x00c1)]))
        expect(watch.type).toBe('watch')
        expect(watch.facts.find((f: string[]) => f[0] === 'Appearance')[1]).toBe('Sports Watch')
        const named = adv(ad([0x09, Array.from('JBL Flip 6', (c) => c.charCodeAt(0))]))
        expect([named.name, named.type]).toEqual(['JBL Flip 6', 'speaker'])
        // A decoded format beats a guess from the name.
        const both = adv(ad([0x09, Array.from('Speaker', (c) => c.charCodeAt(0))], [0x16, [...le(0xfcd2), 0x40, 0x01, 0x50]]))
        expect(both.type).toBe('sensor')
        // A public address's maker comes from the IEEE registry.
        const esp = adv(ad([0x01, [0x06]]), '00:4b:12:aa:bb:cc', false)
        expect([esp.vendor, esp.vendorFrom, esp.type]).toEqual(['Espressif', 'MAC address', 'devboard'])
        const cid = adv(ad([0xff, [...le(0x0087), 0x01]]))
        expect([cid.vendor, cid.vendorFrom]).toEqual(['Garmin International', 'company id'])
    })

    it('describes Wi-Fi networks', () => {
        const ap = I.wifi({ ssid: 'HomeNet', bssid: '3c:22:fb:01:02:03', channel: 6, rssi: -50, security: 3, hidden: false })
        expect([ap.type, ap.vendor, ap.security, ap.stableId]).toEqual(['ap', 'Apple', 'WPA2', 'wifi:3c:22:fb:01:02:03'])
        expect(ap.facts.find((f: string[]) => f[0] === 'Channel')[1]).toBe('6 (2437 MHz)')
        const hot = I.wifi({ ssid: 'iPhone', bssid: '3e:22:fb:01:02:03', channel: 11, security: 7 })
        expect([hot.type, hot.vendor, hot.security]).toEqual(['hotspot', null, 'WPA2/WPA3'])
        expect(I.wifi({ ssid: 'ESP_1A2B3C', bssid: '00:4b:12:01:02:03', channel: 1, security: 0 }).type).toBe('home')
        expect(I.wifi({ ssid: '', bssid: 'aa:bb:cc:dd:ee:ff', channel: 36, security: 6, hidden: true }).name).toBe('(hidden network)')
    })

    it('identifies decoded packets, and leaves broken ones alone', () => {
        const data = ad([0x16, [...le(0xfcd2), 0x40, 0x02, 0xca, 0x09]])
        const r = I.fromRecord({ proto: 'BLE', bytes: B.build({ type: 2, txAdd: 1, addr: 'c0:ff:ee:00:11:22', data }), bad: false })
        expect([r.address, r.addressType, r.type, read(r, 'Temperature')]).toEqual(['c0:ff:ee:00:11:22', 'random static', 'sensor', 25.06])
        expect(I.fromRecord({ proto: 'BLE', bytes: B.build({ data }), bad: true })).toBe(null)
        expect(I.fromRecord({ proto: 'BLE', bytes: B.build({ type: 3, payload: new Uint8Array(12) }), bad: false })).toBe(null) // SCAN_REQ
        const plane = I.fromRecord({ proto: 'ADS-B', fields: { 'adsb.icao': '4840D6', 'adsb.callsign': 'KLM1023', 'adsb.alt': 38000 } })
        expect([plane.stableId, plane.name, read(plane, 'Altitude')]).toEqual(['adsb:4840d6', 'KLM1023', 38000])
        const bell = I.fromRecord({ proto: 'OOK', fields: { 'ook.scheme': 'PWM', 'ook.bits': 24, 'ook.ev1527.address': '0a5f1', 'ook.ev1527.key': '8', 'ook.freq_mhz': 433.92 } })
        expect([bell.stableId, bell.type, read(bell, 'Button')]).toEqual(['ook:ev1527:0a5f1', 'remote', '0x8'])
    })

    it('survives hostile adverts', () => {
        const rng = rngFrom(7)
        for (let n = 0; n < 2000; n++) {
            const bytes = Uint8Array.from({ length: Math.floor(rng() * 40) }, () => Math.floor(rng() * 256))
            const r = adv(bytes)
            expect(typeof r.type).toBe('string')
            expect(r.facts.length).toBeLessThan(40)
        }
        // Lengths that run past the end, and a zero length, stop the parse.
        expect(I.parseAd(Uint8Array.from([0x05, 0xff, 0x4c, 0x00])).mfr).toEqual([])
        expect(I.parseAd(Uint8Array.from([0x00, 0x02, 0x01, 0x06])).flags).toBe(null)
        // Apple TLVs with lying lengths.
        expect(adv(ad([0xff, [...le(0x004c), 0x12, 0xff, 0x10]])).tracker.kind).toBe('AirTag')
        expect(I.bthome(Uint8Array.from([0x40, 0x02, 0x01])).readings).toEqual([])
        expect(I.miBeacon(Uint8Array.from([0x50, 0x00, 0xaa, 0x01, 0x01, 1, 2, 3, 4, 5, 6, 0x0d, 0x10, 0xff, 0xe1]))!.readings).toEqual([])
    })
})

describe('inventory.js: sightings into devices', () => {
    const { Inventory, view, distance, csvCell, ago } = load('inventory'), I = load('identify')
    const ad = (...parts: [number, number[]][]) => Uint8Array.from(([] as number[]).concat(...parts.map(([t, b]) => [b.length + 1, t, ...b])))
    const MIN = 60e3
    const airtag = (addr: string) => I.ble({ address: addr, random: true, pdu: 0, data: ad([0xff, [0x4c, 0x00, 0x12, 0x19, 0x10, ...Array.from({ length: 22 }, (_, i) => i), 0x00, 0x00]]) })

    it('folds sightings into one device, keeping the latest name and the surest type', () => {
        let now = 1e12
        const inv = new Inventory({ now: () => now })
        const advert = I.ble({ address: 'd3:00:00:00:00:01', random: true, pdu: 0, data: ad([0x01, [0x06]]) })
        const rsp = I.ble({ address: 'd3:00:00:00:00:01', random: true, pdu: 4, data: ad([0x09, Array.from('JBL Flip 6', (c) => c.charCodeAt(0))]) })
        inv.add(advert, { rssi: -70, source: 'C3' })
        now += 500
        inv.add(rsp, { rssi: -60, source: 'C3' })
        now += 2000
        const d = inv.add(advert, { rssi: -80, source: 'S3' })
        expect(inv.size).toBe(1)
        expect([d.name, d.type, d.count, d.rssi, d.maxRssi]).toEqual(['JBL Flip 6', 'speaker', 3, -80, -60])
        expect(d.sources).toEqual({ C3: 2, S3: 1 })
        expect(d.history).toEqual([[1e12, -60], [1e12 + 2500, -80]]) // one point a second, the strongest
    })

    it('keeps a rotating tracker as one device by its key, not its address', () => {
        const inv = new Inventory()
        inv.add(airtag('d3:00:00:00:00:01'), { time: 0 })
        inv.add(airtag('d3:00:00:00:00:02'), { time: 1000 })
        expect(inv.size).toBe(1)
        expect(inv.list()[0].addresses).toEqual(['d3:00:00:00:00:01', 'd3:00:00:00:00:02'])
    })

    it('flags a tracker away from its owner once it keeps showing up', () => {
        let now = 0
        const inv = new Inventory({ now: () => now })
        const tag = airtag('d3:00:00:00:00:01')
        for (let m = 0; m <= 140; m += 10) { now = m * MIN; inv.add(tag, { rssi: -70 }) }
        const d = inv.list()[0]
        expect(inv.following(d)).toBe(null) // Apple's network: 150 minutes
        now = 151 * MIN; inv.add(tag, {})
        expect(inv.following(d)).toEqual({ minutes: 151, count: 16 })
        expect(inv.alerts().length).toBe(1)
        // "Mine" silences it, and it stays quiet after a day without it.
        inv.setIgnored(d.key, true)
        expect(inv.alerts()).toEqual([])
        inv.setIgnored(d.key, false)
        expect(inv.following(d, now + 25 * 60 * MIN)).toBe(null)
        // Other networks: 30 minutes. Sightings within a minute count once.
        const chipolo = I.ble({ address: 'd3:00:00:00:00:09', random: true, pdu: 0, data: ad([0x16, [0x33, 0xfe, 0x00, 0x01]]) })
        for (let s = 0; s < 120; s++) inv.add(chipolo, { time: s * 1000 })
        const c = inv.get(I.ble({ address: 'd3:00:00:00:00:09', random: true, data: new Uint8Array(0) }).stableId || 'ble:d3:00:00:00:00:09')
        expect(c.sightings.length).toBe(2)
        inv.add(chipolo, { time: 31 * MIN })
        expect(inv.following(c, 31 * MIN)).toEqual({ minutes: 31, count: 3 })
        // A tracker near its owner is never flagged.
        const near = I.ble({ address: 'd3:00:00:00:00:0a', random: true, pdu: 0, data: ad([0xff, [0x4c, 0x00, 0x12, 0x02, 0x10, 0x00]]) })
        for (let m = 0; m < 300; m += 10) inv.add(near, { time: m * MIN })
        expect(inv.following(inv.get('ble:d3:00:00:00:00:0a'), 300 * MIN)).toBe(null)
    })

    it('filters, sorts and exports', () => {
        let now = 10 * MIN
        const inv = new Inventory({ now: () => now })
        inv.add(I.wifi({ ssid: '=HYPERLINK("x")', bssid: '3c:22:fb:01:02:03', channel: 6, security: 3 }), { rssi: -40, time: now })
        inv.add(I.ble({ address: 'd3:00:00:00:00:01', random: true, pdu: 0, data: ad([0x16, [0xd2, 0xfc, 0x40, 0x02, 0xca, 0x09]]) }), { rssi: -80, time: now - 5 * MIN })
        inv.add(airtag("d3:00:00:00:00:02"), { rssi: -90, time: now - 2 * MIN })
        expect(view(inv).map((d: any) => d.type)).toEqual(['ap', 'tracker', 'sensor'])
        expect(view(inv, { sort: 'signal' }).map((d: any) => d.rssi)).toEqual([-40, -80, -90])
        expect(view(inv, { types: new Set(['sensor']) }).length).toBe(1)
        expect(view(inv, { hideStale: true }).length).toBe(1)
        expect(view(inv, { query: 'apple wpa2' }).length).toBe(0) // security isn't searched, the vendor is
        expect(view(inv, { query: 'apple' }).map((d: any) => d.type)).toEqual(['ap', 'tracker'])
        const csv = inv.toCSV().split('\r\n')
        expect(csv[0]).toBe('"name","type","model","vendor","kind","address","tracker","away from owner","first seen","last seen","sightings","rssi","max rssi","readings","heard by","mine"')
        expect(csv[1].startsWith(`"'=HYPERLINK(""x"")","ap"`)).toBe(true)
        expect(csv.some((l: string) => l.includes('"Temperature 25.06 °C"'))).toBe(true)
        expect(csvCell('-1')).toBe(`"'-1"`)
        const json = inv.toJSON()
        expect(json.length).toBe(3)
        expect(json.find((d: any) => d.type === 'tracker').tracker.network).toBe('Apple Find My')
        inv.setIgnored(json[0].key, true)
        const back = new Inventory(); back.fromState(JSON.parse(JSON.stringify(inv.toState())))
        expect(back.isIgnored(json[0].key)).toBe(true)
        expect(view(inv, { hideMine: true }).length).toBe(2)
    })

    it('stays within its size, and re-identifies when the tables arrive', () => {
        const inv = new Inventory({ maxDevices: 50 })
        for (let i = 0; i < 200; i++) inv.add({ kind: 'ble', address: `d3:00:00:00:${toHex(Uint8Array.from([i >> 8, i & 255])).replace(/(..)(..)/, '$1:$2')}`, type: 'unknown', sure: 0, readings: [], facts: [] }, { time: i })
        expect(inv.size).toBeLessThanOrEqual(50)
        expect(inv.get('ble:d3:00:00:00:00:c7')).not.toBe(null) // the newest stay
        const one = new Inventory()
        one.add({ kind: 'ble', address: 'a', type: 'unknown', sure: 0, readings: [], facts: [] }, { raw: 'x' })
        one.reidentify(() => ({ kind: 'ble', address: 'a', vendor: 'Acme', vendorFrom: 'MAC address', type: 'sensor', sure: 3, model: 'Thing', facts: [['Made by', 'Acme']] }))
        expect(one.list()[0]).toMatchObject({ vendor: 'Acme', type: 'sensor', model: 'Thing' })
    })

    it('gives rough distances and ages', () => {
        expect(distance(-59)).toBe(1)
        expect(distance(-84)).toBe(10)
        expect(distance(-65, -65)).toBe(1)
        expect(distance(undefined)).toBe(null)
        expect([ago(500), ago(12e3), ago(4 * MIN), ago(3 * 60 * MIN)]).toEqual(['now', '12 s ago', '4 min ago', '3 h ago'])
    })
})

describe('scanner.js: a MicroPython board as the scanner', () => {
    const SC = load('scanner'), R = load('records'), I = load('identify')
    R.setDeps(load)

    it('builds the script from clamped options only', () => {
        const s = SC.script({ interval: 50, window: 500, active: false, wifiEvery: 1, gap: 250 })
        expect(s.startsWith(`${SC.MARKER} ${SC.VERSION}\n`)).toBe(true)
        expect(s).toContain('_ble.gap_scan(0, 50000, 50000, False)')
        expect(s).toContain('time.ticks_add(time.ticks_ms(), 3000)')
        expect(s).toContain('>= 250:')
        expect(SC.script({ interval: '1); import os #' })).toContain('gap_scan(0, 100000, 90000, True)')
        expect(SC.script({ wifi: false })).toContain('if False:\n    try:\n        import network')
    })

    it('reads the lines the board prints', () => {
        const b = SC.parseLine('B 1 d31122334455 0 -67 0201061aff4c000215e2c56db5dffb48d2b060d0f5a71096e00001002ac5\r')
        expect(b).toMatchObject({ kind: 'ble', address: 'd3:11:22:33:44:55', random: true, advType: 0, pdu: 0, rssi: -67 })
        expect(I.ble(b).model).toBe('iBeacon')
        expect(SC.parseLine('B 0 3c22fb010203 4 -50 -')).toMatchObject({ random: false, pdu: 4, data: new Uint8Array(0) })
        expect(SC.parseLine('B 0 3c22fb010203 3 -50 02')).toMatchObject({ pdu: 2 })
        const w = SC.parseLine('W 486f6d654e6574 3c22fb010203 6 -48 3 0')
        expect(w).toEqual({ kind: 'wifi', ssid: 'HomeNet', bssid: '3c:22:fb:01:02:03', channel: 6, rssi: -48, security: 3, hidden: false })
        expect(SC.parseLine('W - 3c22fb010203 11 -80 0 1')).toMatchObject({ ssid: '', hidden: true })
        expect(SC.parseLine("X ble OSError(-1,)")).toEqual({ kind: 'note', what: 'ble', message: 'OSError(-1,)' })
        expect(SC.parseLine('S 1')).toEqual({ kind: 'start', version: 1 })
        expect(SC.parseLine('E')).toEqual({ kind: 'end' })
        for (const bad of ['', 'B 1 d311 0 -67 -', 'B 1 d31122334455 9 -67 -', 'B 1 d31122334455 0 x -', 'B 1 d31122334455 0 -67 0g', 'W zz 3c22fb010203 6 -48 3 0', 'Traceback (most recent call last):', `W ${'41'.repeat(33)} 3c22fb010203 6 -48 3 0`]) expect(SC.parseLine(bad), bad).toBe(null)
    })

    it('splits streamed output into lines', () => {
        const lines: string[] = []
        const sp = new SC.LineSplitter((l: string) => lines.push(l))
        sp.push('S 1\r\nB 1 d3'); sp.push('1122334455 0 -6'); sp.push('7 -\r\n\r\nE\r\n')
        expect(lines).toEqual(['S 1', 'B 1 d31122334455 0 -67 -', 'E'])
    })

    it('turns an advert into a packet row that survives a capture file', () => {
        const o = SC.parseLine('B 1 d31122334455 3 -71 020106')
        const rec = R.fromScan(o, 1700000000000, 'ESP32-C3')
        expect([rec.proto, rec.src, rec.linktype, rec.bad, rec.fields['ble.rssi'], rec.fields['ble.pdu_type'], rec.fields['ble.scanner']]).toEqual(['BLE', 'd3:11:22:33:44:55', 251, false, -71, 'ADV_NONCONN_IND', 'ESP32-C3'])
        const back = R.fromFile(P.read(R.toFile([rec]))[0])
        expect([back.src, back.bad, back.info]).toEqual([rec.src, false, rec.info])
        expect(I.fromRecord(rec).address).toBe('d3:11:22:33:44:55')
    })
})

describe('inventory.js: late reports', () => {
    it('keeps sightings in time order when reports come late', () => {
        const { Inventory } = load('inventory')
        const inv = new Inventory()
        const id = { kind: 'ble', address: 'a', type: 'tracker', sure: 3, readings: [], facts: [], tracker: { network: 'Chipolo', separated: true } }
        inv.add(id, { time: 100 * 60e3, rssi: -60 })
        for (const m of [40, 70, 99.5, 10]) inv.add(id, { time: m * 60e3, rssi: -90 })
        const d = inv.list()[0]
        expect(d.sightings.map((t: number) => t / 60e3)).toEqual([10, 40, 70, 100]) // 99.5 is within a minute of 100
        expect([d.rssi, d.history.length, d.firstSeen / 60e3, d.lastSeen / 60e3]).toEqual([-60, 1, 10, 100])
        expect(inv.following(d, 100 * 60e3)).toEqual({ minutes: 90, count: 4 })
    })
})

describe('examples.js: the MicroPython examples', () => {
    const X = load('examples'), I = load('identify')
    const DIR = path.join(ROOT, APP, 'examples')
    const index = X.checkIndex(JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8')))
    const source = (ex: any) => fs.readFileSync(path.join(DIR, ex.file), 'utf8')
    const py = spawnSync('python3', ['--version'])
    const hasPython = !py.error && py.status === 0
    // env: UPY_SIM_BOARD (files on the board first), UPY_SIM_STDIN, UPY_SIM_KEYS, UPY_SIM_MOUSE.
    const sim = (file: string, chip = 'ESP32C3', steps = 40, requests?: string[], env: Record<string, string> = {}) => {
        const args = ['-I', path.join(ROOT, 'testing/scripts/lib/micropython-sim.py'), file, chip, String(steps)]
        if (requests) {
            const f = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-req-')), 'requests.json')
            fs.writeFileSync(f, JSON.stringify(requests.map((r) => Buffer.from(r, 'latin1').toString('base64'))))
            args.push(f)
        }
        const r = spawnSync('python3', args, { encoding: 'utf8', env: { ...process.env, ...env } })
        if (r.status !== 0) throw new Error(r.stderr)
        return JSON.parse(r.stdout)
    }
    const simCode = (code: string, chip?: string, steps?: number, requests?: string[], env?: Record<string, string>) => {
        const tmp = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-ex-')), 'example.py')
        fs.writeFileSync(tmp, code)
        return sim(tmp, chip, steps, requests, env)
    }
    // An example's other files (index.json "files") in a folder, for UPY_SIM_BOARD.
    const boardFor = (ex: any) => {
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-board-'))
        for (const rel of ex.files) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
            fs.copyFileSync(path.join(DIR, rel), path.join(dir, rel))
        }
        return dir
    }
    const extraFiles = (dir = DIR, rel = ''): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
        const r = rel ? `${rel}/${d.name}` : d.name
        if (d.isDirectory()) return d.name === '__pycache__' ? [] : extraFiles(path.join(dir, d.name), r)
        return rel ? [r] : []
    })

    it('the index is complete: every file listed, every listed file shipped and in the registry', () => {
        expect(index.problems).toEqual([])
        expect(index.examples.length).toBe(30)
        const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.py')).sort()
        expect(index.examples.map((e: any) => e.file).sort()).toEqual(files)
        // Files in folders belong to an example (its "files"), and every one listed is shipped.
        const extra = index.examples.flatMap((e: any) => e.files)
        expect([...extra].sort()).toEqual(extraFiles().sort())
        const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/registry.json'), 'utf8')).apps.find((a: any) => a.id === 'esp-workbench')
        const dests = reg.files.map((f: any) => f.dest)
        for (const f of ['examples.js', 'examples/index.json', ...files.map((f) => `examples/${f}`), ...extra.map((f: string) => `examples/${f}`)]) expect(dests).toContain(f)
        // Every category is used, in the index's order.
        expect(index.categories.every((c: any) => index.examples.some((e: any) => e.category === c.id))).toBe(true)
    })

    it('checkIndex leaves out entries that break the rules', () => {
        const r = X.checkIndex({
            categories: [['a', 'A'], ['bad id', 'X']],
            examples: [
                { id: 'ok', file: 'ok.py', category: 'a', title: 'Fine', icon: 'bolt', chips: ['ESP32C3', 'Z80'], settings: [{ name: 'PIN', kind: 'pin' }, { name: 'lower', kind: 'pin' }, { name: 'X', kind: 'eval' }] },
                { id: 'ok', file: 'ok.py', category: 'a', title: 'Twice' },
                { id: 'path', file: '../main.js', category: 'a', title: 'Escapes' },
                { id: 'cat', file: 'cat.py', category: 'nope', title: 'No category' },
                { id: 'icon', file: 'icon.py', category: 'a', title: 'Odd icon', icon: '<img>' },
            ],
        })
        expect(r.categories.map((c: any) => c.id)).toEqual(['a'])
        expect(r.examples.map((e: any) => e.id)).toEqual(['ok', 'icon'])
        expect(r.examples[0].chips).toEqual(['ESP32C3'])
        expect(r.examples[0].settings.map((s: any) => s.name)).toEqual(['PIN'])
        expect(r.examples[1].icon).toBe('code')
        expect(r.problems.length).toBe(5)
        expect(r.examples[0].files).toEqual([])
        expect(X.checkIndex(null).examples).toEqual([])
        // More files: relative paths at most three deep, .py / .json / .txt, never the main file twice.
        const pkg = X.checkIndex({ categories: [['a', 'A']], examples: [{ id: 'pkg', file: 'pkg.py', category: 'a', title: 'P',
            files: ['pkg/a.py', 'pkg/sub/b.json', '../x.py', 'pkg/a.py', 'pkg.py', '/abs.py', 'a/b/c/d.py', 'pkg/run.sh', 'Pkg/A.py', 7] }] })
        expect(pkg.examples[0].files).toEqual(['pkg/a.py', 'pkg/sub/b.json'])
        expect(pkg.problems.length).toBe(8)
    })

    it('chipOf reads os.uname().machine and esptool names', () => {
        expect(X.chipOf('ESP32C3 module with ESP32-C3')).toBe('ESP32C3') // what a real C3 on 1.29 says
        expect(X.chipOf('ESP32C3 module with ESP32C3')).toBe('ESP32C3')
        expect(X.chipOf('Generic ESP32 module with ESP32')).toBe('ESP32')
        expect(X.chipOf('ESP32S3 module with Octal-SPIRAM with ESP32S3')).toBe('ESP32S3')
        expect(X.chipOf('ESP32-C6')).toBe('ESP32C6')
        expect(X.chipOf('ESP8266')).toBe(null)
        expect(X.chipOf('')).toBe(null)
        expect([X.chipLabel('ESP32C3'), X.chipLabel('ESP32')]).toEqual(['ESP32-C3', 'ESP32'])
        const touch = index.examples.find((e: any) => e.id === 'touch')
        expect([X.compatible(touch, 'ESP32S3'), X.compatible(touch, 'ESP32C3'), X.compatible(touch, null)]).toEqual([true, false, true])
    })

    it('setting lines: literals and the chip-dependent forms', () => {
        expect(X.resolveValue('{"ESP32": 2, "ESP32C3": 8}.get(CHIP, 5)', 'ESP32C3')).toMatchObject({ value: 8, auto: true })
        expect(X.resolveValue('{"ESP32": 2, "ESP32C3": 8}.get(CHIP, 5)', 'ESP32S2')).toMatchObject({ value: 5, auto: true })
        expect(X.resolveValue('{"ESP32S3": 48}.get(CHIP)', 'ESP32')).toMatchObject({ value: null, auto: true })
        expect(X.resolveValue('9 if CHIP in ("ESP32C3", "ESP32C6") else 0', 'ESP32C6')).toMatchObject({ value: 9 })
        expect(X.resolveValue('9 if CHIP in ("ESP32C3", "ESP32C6") else 0', null)).toMatchObject({ value: 0, auto: true })
        expect(X.resolveValue('CHIP in ("ESP32S3", "ESP32C3")', 'ESP32S3')).toEqual({ value: true, auto: true })
        expect(X.resolveValue('-59', null)).toEqual({ value: -59, auto: false })
        expect(X.resolveValue('0.15', null)).toEqual({ value: 0.15, auto: false })
        expect(X.resolveValue('"a \\"b\\" # c"', null)).toEqual({ value: 'a "b" # c', auto: false })
        expect(X.resolveValue('"a" + "b"', null)).toBe(null)
        expect(X.resolveValue('foo()', null)).toBe(null)
        expect(X.splitComment('"#1"  # the first')).toEqual(['"#1"', '# the first'])
    })

    it('literal checks each kind before it becomes code', () => {
        const pin = { kind: 'pin' }, num = { kind: 'number', min: 1, max: 10, step: 1 }, frac = { kind: 'number', min: 0, max: 1, step: 0.01 }
        const text = { kind: 'text', minLength: 0, maxLength: 8 }, pw = { kind: 'password', minLength: 8, maxLength: 63 }
        expect([X.literal(pin, '12').text, X.literal(pin, 0).text, X.literal(pin, null).text]).toEqual(['12', '0', 'None'])
        expect([X.literal(pin, 57).error, X.literal(pin, '1; import os').error, X.literal(pin, 2.5).error].every(Boolean)).toBe(true)
        expect([X.literal(num, '7').text, X.literal(num, 0).error, X.literal(num, 11).error, X.literal(num, 2.5).error, X.literal(num, '1e1').text]).toEqual(['7', 'at least 1', 'at most 10', 'a whole number', '10'])
        expect([X.literal(frac, '0.25').text, X.literal(frac, 'x').error]).toEqual(['0.25', 'a number'])
        expect(X.literal({ kind: 'bool' }, true).text).toBe('True')
        expect(X.literal({ kind: 'bool' }, 'yes').error).toBeTruthy()
        expect([X.literal({ kind: 'choice', options: [100000, 400000] }, '400000').text, X.literal({ kind: 'choice', options: ['DHT22', 'DHT11'] }, 'DHT11').text]).toEqual(['400000', '"DHT11"'])
        expect(X.literal({ kind: 'choice', options: ['A'] }, 'B').error).toBeTruthy()
        expect(X.literal(text, 'a"b\\c').text).toBe('"a\\"b\\\\c"')
        expect([X.literal(text, 'line\nbreak').error, X.literal(text, '123456789').error].every(Boolean)).toBe(true)
        expect([X.literal(pw, 'short').error, X.literal(pw, 'long enough').text]).toEqual(['at least 8 characters', '"long enough"'])
        expect(X.literal({ kind: 'uuid', minLength: 0, maxLength: 36 }, 'not-a-uuid').error).toBeTruthy()
        expect(X.literal({ kind: 'url', minLength: 0, maxLength: 40 }, 'javascript:alert(1)').error).toBeTruthy()
    })

    it('every setting is in its file, resolves on every chip, and its own value passes', () => {
        for (const ex of index.examples) {
            const code = source(ex)
            for (const chip of [null, ...X.CHIPS]) {
                const v = X.settingValues(code, ex, chip)
                for (const s of ex.settings) {
                    expect(v[s.name], `${ex.id} ${s.name} on ${chip}`).toBeTruthy()
                    expect(X.literal(s, v[s.name].value).error, `${ex.id} ${s.name} = ${v[s.name].value}`).toBeUndefined()
                }
            }
        }
    })

    it('applySettings rewrites only the setting lines and keeps their comments', () => {
        const blink = index.examples.find((e: any) => e.id === 'blink'), code = source(blink)
        const r = X.applySettings(code, blink, { LED_PIN: '5', ACTIVE_LOW: false, PERIOD_MS: 200 })
        expect(r.errors).toEqual({})
        const before = code.split('\n'), after = r.code.split('\n')
        expect(after.length).toBe(before.length)
        expect(r.changed.map((i: number) => after[i].split(' = ')[0])).toEqual(['LED_PIN', 'ACTIVE_LOW', 'PERIOD_MS'])
        expect(after.filter((l: string, i: number) => l !== before[i]).length).toBe(3)
        expect(after[r.changed[0]]).toBe('LED_PIN = 5')
        expect(after[r.changed[1]]).toBe('ACTIVE_LOW = False  # these boards\' LEDs light when the pin is low')
        // Values that don't pass are reported and leave the line alone.
        const bad = X.applySettings(code, blink, { LED_PIN: '5\nimport os', PERIOD_MS: 1 })
        expect(Object.keys(bad.errors).sort()).toEqual(['LED_PIN', 'PERIOD_MS'])
        expect(bad.code).toBe(code)
        expect(X.applySettings(code, { settings: [{ name: 'MISSING', kind: 'pin' }] }, { MISSING: 1 }).errors).toEqual({ MISSING: 'not in the file' })
        expect(X.applySettings(code, blink, {}).code).toBe(code)
    })

    it('house rules: header, chip line, no SystemExit, every loop can be stopped', () => {
        for (const ex of index.examples) {
            const code = source(ex)
            expect(code.split('\n').slice(0, 5), ex.id).toContain('# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.')
            expect(/SystemExit|sys\.exit/.test(code), ex.id).toBe(false)
            if (/\bCHIP\b/.test(code)) expect(code, ex.id).toContain('CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6')
            if (/while True:/.test(code)) expect(/KeyboardInterrupt|finally:/.test(code), ex.id).toBe(true)
        }
    })

    it('highlight gives the code back and marks Python tokens', () => {
        for (const ex of index.examples) {
            const code = source(ex)
            expect(X.highlight(code).map((l: any[]) => l.map((p) => p[1]).join('')).join('\n'), ex.id).toBe(code)
        }
        const h = X.highlight('def f(x):  # hi\n    s = """a\n#b"""\n    return print("#", 0x1F, True)\n@dec\n')
        const of = (cls: string) => h.flat().filter((p: any) => p[0] === cls).map((p: any) => p[1])
        expect(of('k')).toEqual(['def', 'return'])
        expect(of('f')).toEqual(['f'])
        expect(of('c')).toEqual(['# hi'])
        expect(of('s')).toEqual(['"""a', '#b"""', '"#"'])
        expect(of('n')).toEqual(['0x1F', 'True'])
        expect(of('b')).toEqual(['print'])
        expect(of('d')).toEqual(['@dec'])
        expect(X.highlight('x = "open').flat().pop()).toEqual(['s', '"open'])
    })

    it.skipIf(!hasPython)('every example compiles, as shipped and with odd settings', () => {
        const odd: any = { pin: 5, number: undefined, bool: true, text: 'a"b\\c #', password: 'p@ss w"rd', uuid: '00000000-0000-4000-8000-000000000000', url: 'https://ex.am/p' }
        let src = 'import sys\nfor f in sys.argv[1:]:\n    compile(open(f).read(), f, "exec")\n'
        const files: string[] = []
        const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-ex-'))
        for (const ex of index.examples) {
            files.push(path.join(DIR, ex.file), ...ex.files.filter((f: string) => f.endsWith('.py')).map((f: string) => path.join(DIR, f)))
            const vals: any = {}
            for (const s of ex.settings) if (odd[s.kind] !== undefined && !(s.kind === 'password' && s.minLength > 9)) vals[s.name] = odd[s.kind]
            const r = X.applySettings(source(ex), ex, vals)
            expect(r.errors, ex.id).toEqual({})
            const f = path.join(tmp, ex.file)
            fs.writeFileSync(f, r.code)
            files.push(f)
        }
        const r = spawnSync('python3', ['-I', '-c', src, ...files], { encoding: 'utf8' })
        expect(r.stderr).toBe('')
        expect(r.status).toBe(0)
    })

    it.skipIf(!hasPython)('every example runs on stand-in modules until Stop', { timeout: 30_000 }, () => {
        for (const ex of index.examples) {
            const chip = ex.chips.length ? ex.chips[ex.chips.length - 1] : 'ESP32C3'
            const r = sim(path.join(DIR, ex.file), chip, 200, undefined, ex.files.length ? { UPY_SIM_BOARD: boardFor(ex) } : {})
            expect(r.error, ex.id).toBe(null)
            expect(r.ok, ex.id).toBe(true)
            expect(r.out.length, ex.id).toBeGreaterThan(20)
        }
        // On the classic ESP32 too: no mcu_temperature there, and other default pins.
        for (const id of ['hello_board', 'chip_temperature', 'ble_bthome_beacon', 'rgb_led', 'touch']) {
            const r = sim(path.join(DIR, `${id}.py`), 'ESP32', 60)
            expect(r.error, id).toBe(null)
        }
        expect(sim(path.join(DIR, 'rgb_led.py'), 'ESP32', 10).out).toContain('No RGB LED is known for ESP32 boards')
        expect(sim(path.join(DIR, 'deep_sleep.py'), 'ESP32C3', 200).deepsleep).toBe(10000)
        const log = sim(path.join(DIR, 'data_logger.py'), 'ESP32C3', 5).files['/log.csv'].split('\n')
        expect(log[0]).toBe('time,chip_c,free_bytes')
        expect(log.length).toBe(8) // header, 6 rows (Stop lands in the sixth wait), final newline
        expect(sim(path.join(DIR, 'espnow_hello.py'), 'ESP32C3', 200).sent[0]).toBe('hello #1 from ESP32C3')
        expect(sim(path.join(DIR, 'web_server.py')).out).toContain('Made a Wi-Fi network: ESP-Workbench-2B3C, password workbench')
    })

    it.skipIf(!hasPython)('USB keyboard and mouse: the S3 is a HID keyboard and mouse beside its serial port', () => {
        const ex = index.examples.find((e: any) => e.id === 'usb_keyboard')
        const file = path.join(DIR, ex.file)
        const KEYBOARD = '05010906a101050719e029e71500250175019508810295017508810195057501050819012905910295017503910195067508150025650507190029658100c0'
        const r = sim(file, 'ESP32S3', 3000, undefined, {
            UPY_SIM_STDIN: '{WAIT 200}Hi there, {lbrace}x{rbrace} = "a|b"!{enter}\r/move 300 -20\r/click\r/double\r/right\r/scroll -3\r/circle 50\r'
                + '{caps}\r/now\r{ctrl+c}{cmd+space}{shift+tab}{cmd}{a}\r/bogus\r/move x 1\r',
        })
        expect(r.error).toBe(null)
        const u = r.usb
        expect(u.errors).toEqual([])
        // The built-in serial port's two interfaces stay; the keyboard and the mouse come after them.
        expect(u.interfaces.map((i: any) => [i.itf, i.class, i.protocol, i.name])).toEqual([[2, 3, 1, 'ESP Workbench keyboard'], [3, 3, 2, 'ESP Workbench mouse']])
        expect(u.interfaces[0].report).toBe(KEYBOARD)
        expect(r.out).toContain('The computer opened the keyboard.')
        expect(u.typed).toBe('Hi there, {x} = "a|b"!{ENTER}{CAPS}{CTRL+C}{CMD+SPACE}{SHIFT+TAB}{CMD}{a}') // a plain {a} is typed as it is
        expect(u.mouse).toEqual({ x: 300, y: -20, wheel: -3, clicks: ['left', 'left', 'left', 'right'] }) // the circle ends where it began
        expect(u.leds).toEqual([0, 2])
        expect(r.out).toContain('Caps Lock is on (the computer says).')
        expect(r.out).toContain('Typing in 3 s')
        expect(r.out).toContain('Unknown: /bogus.')
        expect(r.out).toContain('Not a number: x')
        expect([u.restored, u.active]).toEqual([true, true]) // Stop puts the plain serial port back
        // Keyboard only: one interface, and the mouse commands say so.
        const kb = simCode(X.applySettings(source(ex), ex, { MOUSE: false, DELAY_S: 0 }).code, 'ESP32S3', 600, undefined, { UPY_SIM_STDIN: '{WAIT 200}ok\r/click\r' })
        expect(kb.usb.interfaces.map((i: any) => i.protocol)).toEqual([1])
        expect(kb.usb.typed).toBe('ok')
        expect(kb.out).toContain('No mouse: MOUSE is off.')
        // The S3's own port not plugged in: it says so, and types nothing.
        const off = sim(file, 'ESP32S3', 600, undefined, { UPY_SIM_USB: 'unplugged', UPY_SIM_STDIN: '{WAIT 6000}hi\r' })
        expect(off.out).toContain("plug the S3's own USB port in too")
        expect(off.out).toContain("The computer hasn't opened the keyboard yet")
        expect(off.usb.typed).toBe('')
        // Chips without a USB port of their own.
        expect(sim(file, 'ESP32C3', 20).out).toContain('this needs an ESP32-S3')
        expect(sim(file, 'ESP32C3', 20).usb).toBe(null)
    })

    it('the Wi-Fi keyboard carries the USB keyboard and mouse example\'s USB code, unchanged', () => {
        const block = (f: string) => {
            const m = fs.readFileSync(path.join(DIR, f), 'utf8').match(/^# ── The USB keyboard and mouse[^]*?^# ── end of the USB keyboard and mouse.*$/m)
            expect(m, f).not.toBe(null)
            return m![0]
        }
        expect(block('usb_keyboard_web.py')).toBe(block('usb_keyboard.py'))
    })

    it.skipIf(!hasPython)('Wi-Fi keyboard: a page that types and points, only with the key', () => {
        const ex = index.examples.find((e: any) => e.id === 'usb_keyboard_web')
        const code = X.applySettings(source(ex), ex, { ACCESS_KEY: 'k3y-test' }).code
        const post = (body: string, key = 'k3y-test', wb = '1') =>
            `POST /api/in HTTP/1.1\r\nHost: 192.168.4.1\r\nX-WB: ${wb}\r\nX-Key: ${key}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${Buffer.from(body).toString('latin1')}` // sent as UTF-8, as browsers do
        const events = [['t', 'Hi {enter} é!'], ['k', 0, 40], ['k', 8, 44], ['k', 2, 4], ['m', 300, -20], ['w', -3], ['b', 1], ['m', 10, 0], ['b', 0], ['c', 2],
            ['k', 'x', 1], 'junk', ['m']]
        const r = simCode(code, 'ESP32S3', 600, [
            'GET / HTTP/1.1\r\nHost: 192.168.4.1\r\n\r\n',
            post('[["t","no"]]', 'wrong'),
            post('[["t","no"]]', 'k3y-test', ''), // a form or another site can't send X-WB
            post(JSON.stringify(events)),
            post('not json'),
            post('[]'.padEnd(9000)),
            'GET /api/state HTTP/1.1\r\nX-WB: 1\r\nX-Key: k3y-test\r\n\r\n',
            'GET /nothing HTTP/1.1\r\n\r\n',
        ])
        expect(r.error).toBe(null)
        const res = r.responses.map((b: string) => Buffer.from(b, 'base64').toString('utf8'))
        const status = res.map((t: string) => t.split('\r\n')[0])
        expect(status).toEqual(['HTTP/1.0 200 OK', 'HTTP/1.0 403 Forbidden', 'HTTP/1.0 403 Forbidden', 'HTTP/1.0 200 OK', 'HTTP/1.0 400 Bad Request',
            'HTTP/1.0 413 Too Large', 'HTTP/1.0 200 OK', 'HTTP/1.0 404 Not Found'])
        expect(res[0]).toContain('<title>Wi-Fi keyboard</title>')
        expect(res[0]).not.toContain('k3y-test') // the key is only in the address the board prints
        expect(JSON.parse(res[3].split('\r\n\r\n')[1])).toEqual({ keyboard: true, mouse: true, caps: false, skipped: 1 }) // é
        expect(JSON.parse(res[6].split('\r\n\r\n')[1]).skipped).toBe(0)
        // Text is typed as it is ({enter} is text here); keys come with their modifiers.
        expect(r.usb.typed).toBe('Hi {enter} !{ENTER}{CMD+SPACE}A')
        expect(r.usb.mouse).toEqual({ x: 310, y: -20, wheel: -3, clicks: ['left', 'right'] })
        expect(r.usb.errors).toEqual([])
        expect(r.out).toContain('On your phone, open http://192.168.4.1/#k3y-test')
        expect(r.out).toContain('Made a Wi-Fi network: ESP-Keyboard-2B3C')
        expect(r.usb.restored).toBe(true)
        // Without a key set, a random one each run.
        const rnd = sim(path.join(DIR, ex.file), 'ESP32S3', 100)
        expect(rnd.out).toMatch(/open http:\/\/192\.168\.4\.1\/#[0-9a-f]{8}\n/)
        // The page's script is valid JavaScript.
        const page = source(ex).match(/PAGE = r"""([^]*?)"""/)![1]
        expect(() => new Function(page.split('<script>')[1].split('</script>')[0])).not.toThrow()
    })

    it.skipIf(!hasPython)('WebREPL makes a network (or joins one) and starts only WebREPL', () => {
        const ex = index.examples.find((e: any) => e.id === 'start_webrepl')
        expect(ex.file).toBe('start_webrepl.py') // never webrepl.py: on the board that would hide MicroPython's own module
        const r = sim(path.join(DIR, ex.file), 'ESP32', 10)
        expect(r.error).toBe(null)
        expect(r.out).toContain('Made a Wi-Fi network: ESP-Workbench-2B3C, password workbench')
        expect(r.out).toContain('WebREPL is on 192.168.4.1, port 8266, password micropy')
        expect(r.webrepl).toEqual({ port: 8266, password: 'micropy', running: true })
        expect(r.responses).toEqual([])
        const mine = X.applySettings(source(ex), ex, { REPL_PASSWORD: 'abc123', REPL_PORT: 8270 })
        expect(mine.errors).toEqual({})
        expect(simCode(mine.code, 'ESP32C3', 10).webrepl).toEqual({ port: 8270, password: 'abc123', running: true })
        expect(X.applySettings(source(ex), ex, { REPL_PASSWORD: 'abc' }).errors.REPL_PASSWORD).toBeTruthy()
        expect(X.applySettings(source(ex), ex, { REPL_PASSWORD: '1234567890' }).errors.REPL_PASSWORD).toBeTruthy()
        // A network it can't join is an error, and WebREPL doesn't start.
        const away = simCode(X.applySettings(source(ex), ex, { WIFI_SSID: 'Nowhere', WIFI_PASSWORD: 'x' }).code, 'ESP32C3', 100)
        expect(away.error).toMatch(/Couldn't join Nowhere/)
        expect(away.webrepl).toBe(null)
    })

    it.skipIf(!hasPython)('Network check: each step, which worked, and curl prints the whole page', () => {
        const ex = index.examples.find((e: any) => e.id === 'netcheck')
        // Not on a network: every step fails at once, saying why, and nothing hangs.
        const off = sim(path.join(DIR, ex.file), 'ESP32', 200)
        expect(off.error).toBe(null)
        expect(off.out).toContain('Wi-Fi: not connected')
        expect(off.out).toContain('nslookup example.com: no address (-202)')
        expect(off.out).toContain('curl https://example.com: DNS failed')
        expect(off.out).not.toContain('0 sent')
        expect(off.out.match(/ FAILED$/gm).length).toBe(5)
        // Joined: the router, DNS, the internet, HTTP and HTTPS.
        const joined = X.applySettings(source(ex), ex, { WIFI_SSID: 'HomeNet', WIFI_PASSWORD: 'x' })
        expect(joined.errors).toEqual({})
        const on = simCode(joined.code, 'ESP32C3', 400)
        expect(on.error).toBe(null)
        expect(on.out).toContain('Wi-Fi: address 192.168.1.50, mask 255.255.255.0, router 192.168.1.1, DNS 192.168.1.1, signal -55 dBm')
        expect(on.out).toContain('40 bytes from 192.168.1.1: icmp_seq=1 ttl=64 time=3.0 ms')
        expect(on.out).toContain('nslookup example.com: 93.184.215.14 (15 ms)')
        expect(on.out).toContain('40 bytes from 8.8.8.8: icmp_seq=2 ttl=118 time=25.0 ms')
        expect(on.out).toContain('ms from the start: dns 15, connect 45, tls 405, first byte 435, total 435; 1422 bytes')
        expect(on.out.match(/ ok$/gm).length).toBe(6)
        expect(on.out).not.toContain('<!doctype') // check() shows no pages
        // At the prompt afterwards: the whole page, read in 61-byte pieces, characters split across
        // pieces whole; the timings after it; show=N; headers; a redirect; what fails, and where.
        const page = '<!doctype html>\n<html><head><title>Example Domain</title></head>\n<body>\n<h1>Example Domain</h1>\n'
            + Array.from({ length: 20 }, (_, i) => `<p>Line ${i + 1} of the page: Café ✓ naïve — 日本 🌐</p>\n`).join('') + '</body></html>\n'
        const calls = ['print("<<")', 'curl("http://example.com")', 'print(">>")', 'curl("https://example.com", show=70)',
            'curl("http://example.com", headers=True, show=0)', 'curl("http://github.com")', 'curl("http://192.0.2.1/", timeout=500)',
            'ping("192.0.2.1", 1, 500)', 'tcping("example.com", 25, 1)', 'nslookup("nothing.invalid")',
            'print(_partial(b"ab\\xe2\\x9c"), _partial(b"ab\\xe2\\x9c\\x93"), _partial(b"\\xf0\\x9f\\x8c"), _partial(b"abc"))']
        const more = simCode(`${joined.code}\n${calls.join('\n')}\n`, 'ESP32C3', 400)
        expect(more.error).toBe(null)
        const whole = more.out.split('<<\n')[1].split('>>\n')[0]
        expect(whole).toBe(`http://example.com -> HTTP/1.1 200 OK\n${page}ms from the start: dns 15, connect 45, first byte 75, total 75; 1422 bytes\n`)
        expect(more.out).toContain('https://example.com -> HTTP/1.1 200 OK\n<!doctype html>\n<html><head><title>Example Domain</title></head>\n<body ...\nms from the start: dns 15, connect 45, tls 405')
        expect(more.out).toContain('http://example.com -> HTTP/1.1 200 OK\nContent-Type: text/html; charset=UTF-8\nContent-Length: 1322\nConnection: close\n\nms from the start:')
        expect(more.out).toContain('http://github.com -> HTTP/1.1 301 Moved Permanently\nLocation: https://github.com/\n')
        expect(more.out).toContain('curl http://192.0.2.1/: connect failed after 500 ms ([Errno 110] ETIMEDOUT)')
        expect(more.out).toContain('icmp_seq=1: no reply in 500 ms\n1 sent, 0 answered, 100% lost')
        expect(more.out).toContain('93.184.215.14 port 25: [Errno 104] ECONNRESET')
        expect(more.out).toContain('nslookup nothing.invalid: no address (-202)')
        expect(more.out.trim().split('\n').pop()).toBe('2 0 3 0')
        // Imported as a module (from netcheck import *), it runs nothing.
        expect(simCode(`__name__ = "netcheck"\n${source(ex)}\nprint("imported")\n`).out).toBe('imported\n')
    })

    it.skipIf(!hasPython)('the OLED examples: one driver, the picture lands on the panel as drawn, Stop clears it', () => {
        const oleds = index.examples.filter((e: any) => e.category === 'displays')
        expect(oleds.map((e: any) => e.id)).toEqual(['oled_hello', 'oled_status', 'oled_clock'])
        const block = (code: string) => code.slice(code.indexOf('# ── OLED driver'), code.indexOf('# ── end of the driver ──'))
        const driver = block(source(oleds[0]))
        expect(driver.length).toBeGreaterThan(1500)
        for (const ex of oleds) expect(block(source(ex)), `${ex.id}: the driver is the same in every OLED example`).toBe(driver)
        const bits = (b: number) => { let n = 0; for (; b; b >>= 1) n += b & 1; return n }
        for (const ex of oleds) {
            for (const [kind, height, flip] of [['SSD1306', 64, false], ['SH1106', 64, false], ['SSD1306', 32, true]] as const) {
                const what = `${ex.id} ${kind} 128x${height}${flip ? ' upside down' : ''}`
                const set = X.applySettings(source(ex), ex, { DRIVER: kind, HEIGHT: height, FLIP: flip })
                expect(set.errors, what).toEqual({})
                const r = simCode(set.code, 'ESP32C3', 60)
                expect(r.error, what).toBe(null)
                expect(r.out, what).toContain(`OLED at 0x3C on SDA GPIO8 / SCL GPIO9: ${kind}, 128x${height}`)
                const o = r.oled
                expect(o.cmds, what).toContainEqual([0xA8, height - 1])
                expect(o.cmds, what).toContainEqual([0xDA, height === 32 ? 0x02 : 0x12])
                if (kind === 'SH1106') {
                    expect(o.cmds, what).toContainEqual([0xAD, 0x8B])
                    expect(o.cmds.some((c: number[]) => c[0] === 0x8D || c[0] === 0x20), what).toBe(false)
                } else {
                    expect(o.cmds, what).toContainEqual([0x8D, 0x14])
                    expect(o.cmds, what).toContainEqual([0x20, 0x02])
                }
                expect(o.cmds, what).toContainEqual(flip ? [0xA0] : [0xA1])
                expect(o.cmds, what).toContainEqual(flip ? [0xC0] : [0xC8])
                // The last picture before Stop: inside the panel's window (an SH1106's columns 2-129,
                // the pages the height has), and nothing outside it.
                const shots = o.shots.filter((x: any) => x.on)
                const ram = Buffer.from(shots[shots.length - 1].ram, 'hex')
                const col = kind === 'SH1106' ? 2 : 0
                let inside = 0, outside = 0
                for (let pg = 0; pg < 8; pg++) for (let c = 0; c < 132; c++) {
                    const n = bits(ram[pg * 132 + c])
                    if (pg < height / 8 && c >= col && c < col + 128) inside += n; else outside += n
                }
                expect(inside, what).toBeGreaterThan(150)
                expect(outside, what).toBe(0)
                if (ex.id === 'oled_hello') // the white title bar: its top two rows lit across all 128 columns
                    for (let c = 0; c < 128; c++) expect(ram[col + c] & 3, `${what} column ${c}`).toBe(3)
                // Stop: cleared, then off.
                expect(o.on, what).toBe(false)
                expect(o.cmds[o.cmds.length - 1], what).toEqual([0xAE])
                expect(Buffer.from(o.ram, 'hex').every((b: number) => b === 0), what).toBe(true)
                // No text runs off the screen.
                for (const [t, x, y, w, h] of r.texts) expect(x >= 0 && x + 8 * t.length <= w && y >= 0 && y + 8 <= h, `${what}: "${t}" at ${x},${y}`).toBe(true)
            }
        }
        // Status on a joined board: the address, the signal (inverted when it's graphed), the uptime.
        const status = oleds[1]
        const st = simCode(X.applySettings(source(status), status, { GRAPH: 'signal' }).code.replace('import esp32', 'import esp32, network\nnetwork.WLAN(network.STA_IF).active(True)\nnetwork.WLAN(network.STA_IF).connect("HomeNet")'), 'ESP32C3', 30)
        expect(st.error).toBe(null)
        const said = st.texts.map((t: any[]) => t[0])
        expect(said).toEqual(expect.arrayContaining(['192.168.1.50', '41.0C', '148k free', '-55dB']))
        expect(said.some((t: string) => /^up \dm \d\ds$/.test(t))).toBe(true)
        // The clock: set from NTP on a network, else from the board's clock if it was set before.
        const clock = oleds[2]
        expect(simCode(X.applySettings(source(clock), clock, { WIFI_SSID: 'HomeNet', WIFI_PASSWORD: 'x' }).code, 'ESP32C3', 20).out).toContain('Clock set from pool.ntp.org')
        expect(sim(path.join(DIR, clock.file), 'ESP32C3', 20).out).toContain("No network: the board's clock was set before")
        // No screen on the pins: an error that says where it looked and what answered.
        const none = simCode(`import machine\nmachine.I2C.scan = lambda self: [0x76]\n${source(oleds[0])}`)
        expect(none.error).toMatch(/No OLED at 0x3C or 0x3D on SDA GPIO8 \/ SCL GPIO9 \(answering: 0x76\)\. Check the wiring and the pins\./)
        expect(none.oled.cmds).toEqual([])
    })

    const between = (code: string, from: string, to: string) => code.slice(code.indexOf(from), code.indexOf(to))
    const HID_BLOCK = ['# ── Bluetooth keyboards and mice', '# ── end of the Bluetooth part ──']
    // Text that doesn't fit: each record is [text, x, y, screen width, height, character width, height]
    // (Mini OS's small font draws 4x6 cells; framebuf's text() is 8x8). The last cell's blank column
    // and row may go past the edge.
    const offScreen = (r: any) => r.texts.filter(([t, x, y, w, h, cw = 8, ch = 8]: any[]) =>
        !(x >= 0 && x + cw * t.length - (cw < 8 ? 1 : 0) <= w && y >= 0 && y + ch - (ch < 8 ? 1 : 0) <= h))

    it.skipIf(!hasPython)('Bluetooth keyboard: pairs a keyboard and a mouse, types, clicks, reconnects without pairing again', () => {
        const ex = index.examples.find((e: any) => e.id === 'ble_keyboard')
        // One copy of the Bluetooth part (also in the Mini OS) and of the OLED driver.
        const hid = between(source(ex), HID_BLOCK[0], HID_BLOCK[1])
        expect(hid.length).toBeGreaterThan(8000)
        expect(between(fs.readFileSync(path.join(DIR, 'minios/hid.py'), 'utf8'), HID_BLOCK[0], HID_BLOCK[1]), 'the Bluetooth part is the same in Mini OS').toBe(hid)
        const OLED = ['# ── OLED driver', '# ── end of the driver ──']
        const driver = between(source(index.examples.find((e: any) => e.id === 'oled_hello')), OLED[0], OLED[1])
        for (const f of ['ble_keyboard.py', 'minios/oled.py']) expect(between(fs.readFileSync(path.join(DIR, f), 'utf8'), OLED[0], OLED[1]), f).toBe(driver)

        const r = sim(path.join(DIR, ex.file), 'ESP32C3', 3000)
        expect(r.error).toBe(null)
        const lines = r.out.split('\n')
        expect(lines).toEqual(expect.arrayContaining(['Paired with WB Keyboard (keyboard)', 'Paired with WB Mouse (mouse)', 'typed: Hello, World!', 'typed: abc', 'typed: OK',
            'key: F5', 'key: Ctrl+c', 'click: left at 114, 12', 'click: right at 114, 12', 'click: left at 0, 12', 'WB Keyboard disconnected', 'Back: WB Keyboard (keyboard)', 'typed: back']))
        expect(lines).toContain(`typed: ${'z'.repeat(14)}`) // held for a second: repeats after 500 ms, then every 40 ms
        expect(r.out).not.toContain('Thermo') // a beacon, not a keyboard
        // Caps Lock lights the keyboard's LED and puts it out; coming back needs no new pairing.
        expect(r.ble.leds.map((l: any[]) => l[1])).toEqual([0, 0, 2, 0, 0])
        expect(r.ble.pairings).toBe(2)
        expect(r.ble.connects).toEqual(['WB Keyboard', 'WB Mouse', 'WB Keyboard'])
        const store = JSON.parse(r.files['/ble_hid.json'])
        expect(store.devices.map((d: any[]) => [d[2], d[3]])).toEqual([['WB Keyboard', ['keyboard']], ['WB Mouse', ['mouse']]])
        expect(store.secrets.map((x: any[]) => x[0])).toEqual([2, 1, 2, 1])
        expect(offScreen(r)).toEqual([])
        expect(r.oled.on).toBe(false) // Stop clears the screen and turns it off

        // Report maps: a keyboard with a report ID (and an LED output), a mouse with 16-bit X and Y.
        const KEYBOARD_MAP = '05010906a1018501050719e029e71500250175019508810295017508810195057501050819012905910295017503910195067508150025650507190029658100c0'
        const MOUSE_MAP = '05010902a10185020901a1000509190129051500250195057501810295017503810105010930093116018026ff7f75109502810609381581257f750895018106c0c0'
        const maps = simCode(`import os, time, json, binascii, bluetooth\n${hid}\nfor m in ("${KEYBOARD_MAP}", "${MOUSE_MAP}", "${MOUSE_MAP.slice(0, 70)}", ""):\n    print(json.dumps(parse_report_map(binascii.unhexlify(m))))\n`)
        expect(maps.error).toBe(null)
        const [kb, mouse, cut, none] = maps.out.trim().split('\n').map((l: string) => JSON.parse(l))
        expect(kb['1']).toMatchObject({ mods: 0, keys: [16, 8, 6] })
        expect(mouse['2']).toMatchObject({ buttons: [0, 5], x: [8, 16, true], y: [24, 16, true], wheel: [40, 8, true] })
        expect(cut['2'] && cut['2'].x).toBeFalsy() // a map cut short stops where it ends
        expect(none).toEqual({})

        // A real cheap mouse (ArcticFox-BTM): MTU 23, so one read gets 22 bytes of its map. A report cut
        // before its moves is left out (its layout is then guessed); one whose X and Y were read stays.
        const QUIRKY_MAP = '05010902a10185010901a1000509190129051500250195057501810295017503810105010930093116' +
            '01f826ff07750c9502810609381581257f750895018106050c0a380295018106c0c0050c0901a1018503150026ff0319002aff03751095018100c0'
        const cuts = simCode(`import os, time, json, binascii, bluetooth\n${hid}\nfor m in ("${QUIRKY_MAP}", "${QUIRKY_MAP.slice(0, 44)}", "${MOUSE_MAP.slice(0, 128)}"):\n    print(json.dumps(parse_report_map(binascii.unhexlify(m))))\n`)
        expect(cuts.error).toBe(null)
        const [whole, cut22, cutEnd] = cuts.out.trim().split('\n').map((l: string) => JSON.parse(l))
        expect(whole['1']).toMatchObject({ buttons: [0, 5], x: [8, 12, true], y: [20, 12, true], wheel: [32, 8, true] })
        expect(whole['3']).toEqual({}) // media keys: not a keyboard's keys, not subscribed
        expect(cut22).toEqual({})
        expect(cutEnd['2']).toMatchObject({ x: [8, 16, true], y: [24, 16, true] }) // only the closing items were cut
        // Its layout guessed from what it sent (recorded off the real mouse): buttons, then 12-bit X and Y.
        const REAL_REPORTS = [
            '00fd1f000000', '00fd2f000000', '00fe1f000000', '00ff1f000000', '000300000000', '000130000000', '00fe6f000000', '00fb9f000000', '00fbbf000000', '00fbcf000000',
            '00fdbf000000', '0000a0000000', '0003c0000000', '0005d0000000', '0006d0000000', '0007f0000000', '0007e0000000', '0007e0000000', '0006d0000000', '0005d0000000',
            '0005b0000000', '0004b0000000', '0005b0000000', '000a00010000', '000460000000', '000250000000', '000140000000', '000120000000', '000030000000', '000010000000',
            '000010000000', '00ff0f000000', '0000f0ff0000', '0000f0ff0000', '0000f0ff0000', '0001e0ff0000', '0005d0ff0000', '0008e0ff0000', '000ff0ff0000', '001530000000',
            '001b70000000', '001fd0000000', '002110010000', '001f40010000', '001c50010000', '0014d0000000', '000b10000000', '000460ff0000', '00ffbffe0000', '000080fe0000',
            '0000b0fe0000', '0001d0fe0000', '0002f0fe0000', '000030ff0000', '000050ff0000', '00ff7fff0000', '00ffafff0000', '00ffbfff0000', '00ffdfff0000', '0000e0ff0000',
        ]
        const guessed = simCode(`import os, time, json, binascii, bluetooth\n${hid}\nh = HidHost(lambda k, m: None, lambda *a: None, lambda s: None)\nd = _Device(1, 0, bytes(6), "m")\nd.hint = "mouse"\nfor x in ${JSON.stringify(REAL_REPORTS)}:\n    r = h._guess(d, 31, binascii.unhexlify(x))\nprint(json.dumps([d.layouts.get(31), sorted(d.kinds)]))\nprint(h._guess(d, 35, b"\\xe9\\x00"))\n` +
            // Taken for a keyboard (the stale store, a directed advert that says nothing): its reports correct it.
            `s = _Device(2, 0, b"\\x01" * 6, "m")\ns.hint, s.kinds, s.hinted = "keyboard", {"keyboard"}, True\nh.known[s.addr] = (0, "m", ["keyboard"])\nh._guess(s, 31, binascii.unhexlify("${REAL_REPORTS[0]}"))\nprint(json.dumps([sorted(s.kinds), h.known[s.addr][2]]))\n`)
        expect(guessed.error).toBe(null)
        const [layout, kinds] = JSON.parse(guessed.out.trim().split('\n')[0])
        expect(layout).toMatchObject({ buttons: [0, 8], x: [8, 12, true], y: [20, 12, true], wheel: [32, 8, true] })
        expect(kinds).toEqual(['mouse'])
        expect(guessed.out.trim().split('\n')[1]).toBe('0') // 2 bytes (a media key): left out
        expect(JSON.parse(guessed.out.trim().split('\n')[2])).toEqual([['mouse'], ['mouse']])

        // That mouse in the sim: its Boot Mouse report can't notify and it ignores the protocol mode, so
        // the boot protocol would only get its keyboard part (it used to pair as "(keyboard)", no pointer).
        const quirky = sim(path.join(DIR, ex.file), 'ESP32C3', 1500, undefined, { UPY_SIM_MOUSE_KIND: 'quirky' })
        expect(quirky.error).toBe(null)
        expect(quirky.out).toContain('Paired with WB Mouse (mouse)')
        expect(quirky.out.split('\n').filter((l: string) => l.startsWith('click: '))).toEqual(['click: left at 114, 12', 'click: right at 114, 12', 'click: left at 0, 12'])

        // A keyboard that wants a code typed on it (most do). It asks to pair as soon as it connects, so
        // gap_pair says EALREADY; MicroPython 1.29 never passes the passkey event on in the central role,
        // so the board offers six digits until Bluetooth takes them, and shows them on the screen.
        for (const height of [64, 32]) {
            const pk = simCode(X.applySettings(source(ex), ex, { HEIGHT: height }).code, 'ESP32C3', 3000, undefined, { UPY_SIM_KEYBOARD: 'passkey' })
            expect(pk.error).toBe(null)
            const asked = pk.out.match(/WB Keyboard wants a code: type (\d{6}) on it, then Enter/)
            expect(asked, pk.out).toBeTruthy()
            expect(pk.ble.passkeys).toEqual([Number(asked[1])])
            expect(pk.out).toContain('Paired with WB Keyboard (keyboard)')
            expect(pk.out).toContain('typed: Hello, World!')
            expect(pk.out).toContain('Back: WB Keyboard (keyboard)') // the bond holds: no code the second time
            expect(pk.out).not.toContain('EALREADY')
            expect(pk.ble.pairings).toBe(2)
            const shown = pk.texts.map((t: any[]) => t[0])
            expect(shown).toContain('then Enter')
            expect(offScreen(pk), `the code at ${height}`).toEqual([])
        }
        // The wrong code typed: the keyboard hangs up, and the reason is what's said (EALREADY from
        // gap_disconnect on a link already going used to hide it).
        const wrong = sim(path.join(DIR, ex.file), 'ESP32C3', 3000, undefined, { UPY_SIM_KEYBOARD: 'passkey-wrong' })
        expect(wrong.out).toContain("WB Keyboard: pairing failed: the code wasn't typed, or not the one shown")
        expect(wrong.out).not.toContain('EALREADY')
        expect(wrong.out).toContain('Paired with WB Mouse (mouse)')
        expect(wrong.ble.pairings).toBe(1)
        // A board that says it can't show a code (io 3): Just Works, which such a keyboard refuses. The
        // board never had it, so the advice is the keyboard's pairing mode (it may hold old keys).
        const noCode = simCode(source(ex).replace('io=_DISPLAY_ONLY)', 'io=3)'), 'ESP32C3', 3000, undefined, { UPY_SIM_KEYBOARD: 'passkey' })
        expect(noCode.out).toContain('WB Keyboard: pairing failed: put it in pairing mode again (often: hold its connect key until the light blinks fast)')
        expect(noCode.out).not.toContain('EALREADY')
        expect(noCode.ble.passkeys).toEqual([])
        // Run again after Stop: Bluetooth is still on, and active(True) would restart it, which on a
        // real board fails (ETIMEDOUT). It's used as it is.
        const rerun = sim(path.join(DIR, ex.file), 'ESP32C3', 600, undefined, { UPY_SIM_BLE_ON: '1' })
        expect(rerun.out).not.toContain("Bluetooth didn't start")
        expect(rerun.out).toContain('Paired with WB Keyboard (keyboard)')
        expect(rerun.out).toContain('Paired with WB Mouse (mouse)')

        // The devices paired before are known at the next start; Forget forgets them.
        const before = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-board-'))
        fs.writeFileSync(path.join(before, 'ble_hid.json'), r.files['/ble_hid.json'])
        const again = sim(path.join(DIR, ex.file), 'ESP32C3', 600, undefined, { UPY_SIM_BOARD: before })
        expect(again.out).toContain('Back: WB Keyboard (keyboard)')
        expect(again.out).not.toContain('Paired with WB Keyboard')
        // A mouse once saved as a keyboard (as the boot protocol misread one) still comes back while a
        // keyboard is connected (kept so here: its script is a long wait), as it advertises being a
        // mouse. It's saved as one then.
        const stale = JSON.parse(r.files['/ble_hid.json'])
        stale.devices = stale.devices.map((d: any[]) => d[2] === 'WB Mouse' ? [d[0], d[1], d[2], ['keyboard']] : d)
        const misread = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-board-'))
        fs.writeFileSync(path.join(misread, 'ble_hid.json'), JSON.stringify(stale))
        const back = sim(path.join(DIR, ex.file), 'ESP32C3', 1500, undefined, { UPY_SIM_BOARD: misread, UPY_SIM_KEYS: '{WAIT 30000}' })
        expect(back.out).toContain('Back: WB Keyboard (keyboard)')
        expect(back.out).toContain('Back: WB Mouse (mouse)')
        expect(JSON.parse(back.files['/ble_hid.json']).devices.map((d: any[]) => [d[2], d[3]])).toEqual([['WB Keyboard', ['keyboard']], ['WB Mouse', ['mouse']]])
        const forgot = simCode(X.applySettings(source(ex), ex, { FORGET: true }).code, 'ESP32C3', 600, undefined, { UPY_SIM_BOARD: before })
        expect(forgot.out).toContain('Forgot the keyboards and mice paired before.')
        expect(forgot.out).toContain('Paired with WB Keyboard (keyboard)')
    })

    it.skipIf(!hasPython)('Mini OS: the USB shell, the apps, typing from the terminal', () => {
        const ex = index.examples.find((e: any) => e.id === 'mini_os')
        expect(ex.files.length).toBe(12)
        const board = boardFor(ex)
        const run = (steps: number, env: Record<string, string>, set: any = {}) =>
            simCode(X.applySettings(source(ex), ex, set).code, 'ESP32C3', steps, undefined, { UPY_SIM_BOARD: board, UPY_SIM_MOUSE: '', ...env })
        const said = (r: any) => new Set(r.texts.map((t: any[]) => t[0]))

        // The shell over USB: help, status once both devices are in, the time zone, mistakes.
        const sh = run(1500, { UPY_SIM_STDIN: '{WAIT 100}help\ropen nope\rtz +5:30\rbogus\r{WAIT 5000}status\rdevices\r' })
        expect(sh.error).toBe(null)
        expect(sh.out).toContain('Mini OS 1.1')
        expect(sh.out).toContain('minios> ')
        expect(sh.out).toContain('open APP          python, notes, files, clock, wifi or system')
        expect(sh.out).toContain('Apps: python, notes, files, clock, wifi, system')
        expect(sh.out).toContain('Time zone: UTC+5:30')
        expect(sh.out).toContain('Unknown command: bogus. Type help.')
        expect(sh.out).toContain('Keyboard: WB Keyboard   Mouse: WB Mouse')
        expect(sh.out).toContain('Connected: WB Keyboard (keyboard)')
        expect(sh.out).toContain('Mini OS stopped.')
        // A mouse whose boot protocol doesn't work and whose map can't be read whole (the keyboard
        // example's test has the details): still a mouse.
        const qm = run(1500, { UPY_SIM_MOUSE_KIND: 'quirky', UPY_SIM_STDIN: '{WAIT 5000}devices\r' })
        expect(qm.error).toBe(null)
        expect(qm.out).toContain('Connected: WB Mouse (mouse)')
        expect(JSON.parse(sh.files['/minios/config.json']).tz).toBe(330)
        expect(sh.oled.on).toBe(false)

        // Wi-Fi from the shell: joins, then the clock is set from NTP.
        const wifi = run(800, { UPY_SIM_STDIN: '{WAIT 100}wifi HomeNet secret\r' })
        expect(wifi.out).toContain('Joining HomeNet')
        expect(wifi.out).toContain('Wi-Fi: 192.168.1.50')
        expect(JSON.parse(wifi.files['/minios/config.json']).wifi[0]).toBe('HomeNet')

        // Wi-Fi turned on while Bluetooth runs fails on a real C3 ("WiFi Out of Memory", the sim's
        // UPY_SIM_WIFI_MEM=late): Mini OS turns it on first and keeps it on, so scans work, before
        // and after wifi off, and so does the Wi-Fi app.
        const late = { UPY_SIM_WIFI_MEM: 'late' }
        const scans = run(1200, { ...late, UPY_SIM_STDIN: '{WAIT 3000}scan\rwifi off\rscan\rwifi HomeNet secret\r' })
        expect(scans.error).toBe(null)
        expect(scans.out).not.toContain('Out of Memory')
        expect(scans.out.match(/2 networks\. wifi NETWORK PASSWORD joins one\./g)).toHaveLength(2)
        expect(scans.out).toContain('wifi off\nLeft the network\nminios> scan')  // said while a command runs: no prompt twice
        expect(scans.out).toContain('Wi-Fi: 192.168.1.50')
        const wifiApp = run(800, { ...late, UPY_SIM_STDIN: '{WAIT 3000}open wifi\r', UPY_SIM_KEYS: '' })
        expect([...said(wifiApp)]).toEqual(expect.arrayContaining(['Not connected', 'HomeNet']))
        expect(wifiApp.out).not.toContain('No scan')

        // The clock set by hand (local time, in the time zone), and the time only.
        const date = run(900, { UPY_SIM_STDIN: '{WAIT 100}tz +5:30\rdate 2027-01-31 18:30\rdate 07:05:09\rdate 2027-13-01 10:00\r' })
        expect(date.out).toContain('2027-01-31 18:30:00')
        expect(date.out).toContain('2027-01-31 07:05:09')
        expect(date.out).toContain('ValueError: not a time: 2027-13-01 10:00')
        const clock = run(900, { UPY_SIM_STDIN: '{WAIT 100}date 2027-01-31 18:30\ropen clock\r', UPY_SIM_KEYS: '' })
        expect([...said(clock)]).toEqual(expect.arrayContaining(['Sun 2027-01-31']))

        // Files from the shell: ls, rm a file and a folder with what's in it; not Mini OS itself.
        const files = run(1200, { UPY_SIM_STDIN: '{WAIT 100}open notes\r{WAIT 3000}home\rls /notes\rrm /notes/note1.txt\rrm /notes\rrm /minios\rls /notes\r', UPY_SIM_KEYS: '{WAIT 300}{ENTER}hi{ESC}{ENTER}yo{ESC}' })
        expect(files.out).toMatch(/\s+2 note1\.txt/)
        expect(files.out).toContain('2 in /notes')
        expect(files.out).toContain('Deleted /notes/note1.txt')
        expect(files.out).toContain('Deleted /notes (2 items)')
        expect(files.out).toContain('Not that one: Mini OS runs from it.')
        expect(files.out).toContain('No folder /notes')
        expect(Object.keys(files.files).filter(f => f.startsWith('/notes'))).toEqual([])

        // Python: an expression's value and a variable.
        const py = run(800, { UPY_SIM_STDIN: '{WAIT 100}open python\r', UPY_SIM_KEYS: '{WAIT 300}1+2{ENTER}x = [i*i for i in range(4)]{ENTER}x{ENTER}' })
        expect(py.error).toBe(null)
        expect([...said(py)]).toEqual(expect.arrayContaining(['3', '[0, 1, 4, 9]']))

        // Notes: a new note from the keyboard, saved by Esc.
        const notes = run(900, { UPY_SIM_STDIN: '{WAIT 100}open notes\r', UPY_SIM_KEYS: '{WAIT 300}{ENTER}Shopping{ENTER}milk{ESC}' })
        expect(notes.files['/notes/note1.txt']).toBe('Shopping\nmilk')

        // Type mode: the terminal is the keyboard (Enter, letters, a lone Esc), Ctrl-] ends it.
        const typed = run(900, { UPY_SIM_STDIN: '{WAIT 100}open notes\rtype\r\r{WAIT 200}Hi{WAIT 100}\x1b{WAIT 300}\x1d', UPY_SIM_KEYS: '' })
        expect(typed.out).toContain('Type mode off.')
        expect(typed.files['/notes/note1.txt']).toBe('Hi')

        // Files on the screen: D asks, N keeps it, D and Y delete; a folder goes with what's in it.
        const fapp = run(1400, { UPY_SIM_STDIN: '{WAIT 100}open notes\r{WAIT 3000}open files\r', UPY_SIM_KEYS: '{WAIT 300}{ENTER}hi{ESC}{WAIT 2500}{DOWN}d{WAIT 100}n{WAIT 100}d{WAIT 100}y{WAIT 100}' })
        expect(fapp.error).toBe(null)
        expect([...said(fapp)]).toEqual(expect.arrayContaining(['notes/', 'Delete notes/ and all in it?', 'Y/N', 'Deleted notes (2 items)']))
        expect(Object.keys(fapp.files).filter(f => f.startsWith('/notes'))).toEqual([])

        // The font: small by default (32 characters a line), big from the shell, kept in the settings.
        const big = run(600, { UPY_SIM_STDIN: '{WAIT 100}font big\ropen system\r', UPY_SIM_KEYS: '' })
        expect(big.out).toContain('Font: big')
        expect(JSON.parse(big.files['/minios/config.json']).font).toBe('big')
        expect(big.texts.some((t: any[]) => t[0] === 'Mini OS 1.1' && t[5] === 8)).toBe(true)
        const small = run(600, { UPY_SIM_STDIN: '{WAIT 100}open system\r', UPY_SIM_KEYS: '' })
        expect(small.texts.some((t: any[]) => t[0] === 'Mini OS 1.1' && t[5] === 4)).toBe(true)

        // A keyboard that wants a code: the code on the screen (both sizes) and in the shell, then it's in.
        for (const height of [64, 32]) {
            const pk = run(900, { UPY_SIM_KEYBOARD: 'passkey', UPY_SIM_KEYS: '{WAIT 500}' }, { HEIGHT: height })
            expect(pk.error).toBe(null)
            const asked = pk.out.match(/WB Keyboard wants a code: type (\d{6}) on it, then Enter/)
            expect(asked, pk.out).toBeTruthy()
            expect(pk.ble.passkeys).toEqual([Number(asked[1])])
            expect(pk.out).toContain('Paired with WB Keyboard (keyboard)')
            expect(pk.out).not.toContain('EALREADY')
            expect([...said(pk)]).toEqual(expect.arrayContaining(['then Enter']))
            expect(offScreen(pk), `the code at ${height}`).toEqual([])
        }

        // A real C3's memory outside the Python heap (UPY_SIM_RADIO_MEM=tight, measured): compiling hid.py
        // leaves the radios 6 KB, too little to pair. Mini OS keeps 16 KB back while its code compiles and
        // lets it go before it opens the screen, so the screen is found and the keyboard pairs with a code.
        const tight = run(900, { UPY_SIM_KEYBOARD: 'passkey', UPY_SIM_KEYS: '{WAIT 500}', UPY_SIM_RADIO_MEM: 'tight' })
        expect(tight.error).toBe(null)
        expect(tight.out).toContain('OLED at 0x3C')
        expect(tight.out).toMatch(/WB Keyboard wants a code: type \d{6} on it, then Enter/)
        expect(tight.out).toContain('Paired with WB Keyboard (keyboard)')
        expect(tight.radio.reserves.map((r: any[]) => r[0])).toEqual([16384])
        expect(tight.radio.reserves[0][2]).not.toBe(null) // let go
        expect(tight.radio.free).toBeGreaterThanOrEqual(20 * 1024)
        const statusLine = run(900, { UPY_SIM_STDIN: '{WAIT 3000}status\r', UPY_SIM_RADIO_MEM: 'tight' }).out
        expect(statusLine).toMatch(/Memory: \d+ KB free \(radios: 2\d KB\)/)
        // Without the reserve: the pairing fails at once, before any code, and says why.
        const changed = (from: string, to: string) => {
            const dir = boardFor(ex)
            const f = path.join(dir, 'minios/__init__.py')
            const text = fs.readFileSync(f, 'utf8')
            expect(text).toContain(from)
            fs.writeFileSync(f, text.replace(from, to))
            return dir
        }
        const short = simCode(X.applySettings(source(ex), ex, {}).code, 'ESP32C3', 900, undefined,
            { UPY_SIM_BOARD: changed('hold = _reserve()', 'hold = None'), UPY_SIM_MOUSE: '', UPY_SIM_KEYBOARD: 'passkey', UPY_SIM_KEYS: '', UPY_SIM_RADIO_MEM: 'tight' })
        expect(short.out).toContain('WB Keyboard: pairing failed: Bluetooth is short of memory. Reset the board, then pair it first')
        expect(short.ble.passkeys).toEqual([])
        // The reserve never let go: the radios keep the 6 KB, and the pairing fails the same way.
        const held = simCode(X.applySettings(source(ex), ex, {}).code, 'ESP32C3', 900, undefined,
            { UPY_SIM_BOARD: changed('    _let_go(hold)\n    from .system import System', '    from .system import System'), UPY_SIM_MOUSE: '', UPY_SIM_KEYBOARD: 'passkey', UPY_SIM_KEYS: '', UPY_SIM_RADIO_MEM: 'tight' })
        expect(held.out).toContain('OLED at 0x3C')
        expect(held.out).toContain('WB Keyboard: pairing failed: Bluetooth is short of memory')

        // Messages show whole over the top lines, on the home screen too (the bar used to cut them at 16
        // characters: a pairing failure read "WB Keyboard: pai").
        const home = run(300, { UPY_SIM_KEYS: '' })
        expect([...said(home)]).toEqual(expect.arrayContaining(['Pair a keyboard: put it in', 'pairing mode']))

        // Every app on both screen sizes, in both fonts: no error, no text off the screen.
        for (const height of [64, 32]) {
            for (const font of ['small', 'big']) {
                for (const app of ['', 'python', 'notes', 'files', 'clock', 'wifi', 'system']) {
                    const what = `${app || 'home'} at ${height}, ${font}`
                    const r = run(300, { UPY_SIM_STDIN: `{WAIT 100}font ${font}\r` + (app ? `open ${app}\r` : ''), UPY_SIM_KEYS: '' }, { HEIGHT: height })
                    expect(r.error, what).toBe(null)
                    expect(r.out, what).not.toMatch(/didn't open|stopped:/)
                    expect(offScreen(r), what).toEqual([])
                }
            }
        }
    }, 60_000)

    it.skipIf(!hasPython)('the Bluetooth examples advertise what Devices decodes', () => {
        const adv = (hex: string) => hexToBytes(hex)
        // BTHome: a sensor named WB-2B3C with the chip temperature; a BOOT press adds a button event.
        const bt = sim(path.join(DIR, 'ble_bthome_beacon.py'), 'ESP32C3', 5)
        const d = I.ble({ address: '24:6f:28:1a:2b:3c', random: false, pdu: 2, data: adv(bt.adverts[0].adv) })
        expect([d.name, d.type, bt.adverts[0].connectable]).toEqual(['WB-2B3C', 'sensor', false])
        expect(d.readings).toEqual([{ label: 'Temperature', value: 41, unit: '°C' }])
        const pressed = X.applySettings(source(index.examples.find((e: any) => e.id === 'ble_bthome_beacon')), index.examples.find((e: any) => e.id === 'ble_bthome_beacon'), {}).code
            .replace('button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)', 'button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_DOWN)\nbutton.value(0)')
        const p = simCode(pressed, 'ESP32C3', 3)
        const withButton = p.adverts.filter(Boolean).map((a: any) => I.ble({ address: '24:6f:28:1a:2b:3c', pdu: 2, data: adv(a.adv) }))
        expect(withButton.some((x: any) => x.readings.some((r: any) => r.label === 'Button' && r.value === 'press'))).toBe(true)
        // Beacons: iBeacon, Eddystone-URL, Eddystone-UID in turn.
        const bc = sim(path.join(DIR, 'ble_beacons.py'), 'ESP32C3', 3).adverts.filter(Boolean).map((a: any) => I.ble({ address: '24:6f:28:1a:2b:3c', pdu: 2, data: adv(a.adv) }))
        const facts = bc.map((x: any) => x.facts.map((f: any) => f.join(': ')).join(' | '))
        expect(bc[0].type).toBe('beacon')
        expect(facts[0]).toMatch(/2f234454-cf6d-4a0f-adf2-f4911ba9ffa6/i)
        expect(facts[1]).toContain('Eddystone-URL: https://micropython.org')
        expect(facts[2]).toContain(`namespace ${Buffer.from('ESPWorkbch').toString('hex')}, instance 246f281a2b3c`)
        // Bluetooth UART: the Nordic UART service in the advert, the name in the scan response.
        const ua = sim(path.join(DIR, 'ble_uart.py'), 'ESP32C3', 3).adverts[0]
        expect(ua.adv).toContain('9ecadc240ee5a9e093f3a3b50100406e')
        expect(I.parseAd(adv(ua.resp)).name).toBe('WB-UART')
    })

    it.skipIf(!hasPython)('the web file manager saves, lists, sends and deletes files from the background, and refuses what it should', () => {
        const ex = index.examples.find((e: any) => e.id === 'web_files')
        const code = X.applySettings(source(ex), ex, { ACCESS_KEY: 'k3y-test' }).code
        const req = (method: string, target: string, { body = '', key = 'k3y-test' as string | null, wb = true, length = true } = {}) =>
            `${method} ${target} HTTP/1.1\r\nHost: 192.168.4.1\r\n${wb ? 'X-WB: 1\r\n' : ''}${key === null ? '' : `X-Key: ${key}\r\n`}${method === 'PUT' && length ? `Content-Length: ${body.length}\r\n` : ''}\r\n${body}`
        const r = simCode(code, 'ESP32C3', 20, [
            req('GET', '/', { key: null, wb: false }),
            req('GET', '/api/files', { wb: false }), // no X-WB: what another site's form could send
            req('GET', '/api/files', { key: 'guess' }),
            req('PUT', '/api/file?path=%2Flib%2Fhello.py', { body: 'print("hi")\n' }),
            req('GET', '/api/files'),
            req('GET', '/api/file?path=/lib/hello.py'),
            req('PUT', '/api/file?path=/../boot.py', { body: 'x' }),
            req('PUT', '/api/file?path=/a%2F..%2Fboot.py', { body: 'x' }),
            req('PUT', '/api/file?path=/bad%zz', { body: 'x' }),
            req('PUT', '/api/file?path=/big.bin', { body: 'x'.repeat(10), length: false }),
            `PUT /api/file?path=/huge.bin HTTP/1.1\r\nX-WB: 1\r\nX-Key: k3y-test\r\nContent-Length: 99999999\r\n\r\n`,
            `PUT /api/file?path=/cut.py HTTP/1.1\r\nX-WB: 1\r\nX-Key: k3y-test\r\nContent-Length: 100\r\n\r\nonly part`,
            req('DELETE', '/api/file?path=/lib'), // not empty yet
            req('DELETE', '/api/file?path=/lib/hello.py'),
            req('DELETE', '/api/file?path=/lib'),
            req('POST', '/api/restart'),
        ])
        expect(r.error).toBe(null)
        const res = r.responses.map((b: string) => {
            const t = Buffer.from(b, 'base64').toString('latin1'), i = t.indexOf('\r\n\r\n')
            return { status: Number(t.slice(9, 12)), body: t.slice(i + 4) }
        })
        expect(res.map((x: any) => x.status)).toEqual([200, 403, 403, 200, 200, 200, 400, 400, 400, 411, 413, 500, 409, 200, 200, 200])
        expect(res[0].body).toContain('<title>Board files</title>')
        // The page's script is the raw string's text: its escapes reach the browser as written.
        expect(res[0].body).toContain("Backspace: '\\x7f'")
        const list = JSON.parse(res[4].body)
        expect(list.chip).toBe('ESP32C3')
        expect(list.repl).toBe(8266)
        expect(list.files).toContainEqual({ path: '/lib', dir: true })
        expect(list.files).toContainEqual({ path: '/lib/hello.py', size: 12 })
        expect(res[5].body).toBe('print("hi")\n')
        // Nothing outside the rules was written, a cut-off upload left no file behind, and the
        // board restarted at the end. The script itself had returned before the first visitor.
        expect(Object.keys(r.files).sort()).toEqual(['/boot.py'])
        expect(r.files['/boot.py']).toBe('# This file is executed on every boot\n')
        expect(r.reset).toBe(true)
        expect(r.out).toContain('Open http://192.168.4.1/#k3y-test')
        expect(r.out).toContain('It runs in the background until a restart or web_stop().')
        expect(r.webrepl).toEqual({ port: 8266, password: 'k3y-test', running: true })
        // Without a key setting, each run makes up its own.
        expect(sim(path.join(DIR, 'web_files.py'), 'ESP32C3', 3).out).toMatch(/Open http:\/\/192\.168\.4\.1\/#[0-9a-f]{8} /)
    })

    it.skipIf(!hasPython)('the web file manager: a second run replaces the first (same key), web_stop ends it, WebREPL can be off', () => {
        const ex = index.examples.find((e: any) => e.id === 'web_files')
        const files = 'GET /api/files HTTP/1.1\r\nX-WB: 1\r\nX-Key: '
        // Two runs in one REPL session (as Run on board twice does), then a visitor with the first run's key.
        const twice = source(ex) + '\n' + source(ex)
        let r = simCode(twice, 'ESP32C3', 20)
        expect(r.error).toBe(null)
        expect(r.out.match(/Replaced the copy that was running\./g)).toHaveLength(1)
        const keys = [...r.out.matchAll(/#([0-9a-f]{8}) /g)].map((m: any) => m[1])
        expect(keys).toHaveLength(2)
        expect(keys[0]).toBe(keys[1])
        // web_stop: the page and WebREPL end, Wi-Fi goes back, and the next run starts afresh.
        r = simCode(source(ex) + '\nweb_stop()\n' + source(ex), 'ESP32C3', 20, [`${files}x\r\n\r\n`])
        expect(r.error).toBe(null)
        expect(r.out).toContain('The web file manager stopped.')
        expect(r.out).not.toContain('Replaced')
        expect(r.responses).toHaveLength(1) // only the second run's socket is still listening
        expect(r.webrepl.running).toBe(true)
        r = simCode(source(ex) + '\nweb_stop()\n', 'ESP32C3', 20, [`${files}x\r\n\r\n`])
        expect(r.webrepl.running).toBe(false)
        expect(r.responses).toHaveLength(0)
        // Code run later in __main__ (the REPL, the Workbench's Run, its file snippets, which once
        // defined a walk() of their own) can't break it by reusing its names.
        const clobber = '\nwalk = handle = reply = clean = query = exists = receive = on_visitor = None\nACCESS_KEY = "nope"\nPAGE = SAFE = ""\nos = json = gc = time = socket = None\n'
        r = simCode(X.applySettings(source(ex), ex, { ACCESS_KEY: 'abcd' }).code + clobber, 'ESP32C3', 20, [`${files}abcd\r\n\r\n`, 'GET / HTTP/1.1\r\n\r\n', `GET /api/files HTTP/1.1\r\nX-WB: 1\r\nX-Key: nope\r\n\r\n`])
        expect(r.error).toBe(null)
        const answers = r.responses.map((b: string) => Buffer.from(b, 'base64').toString())
        expect(answers[0]).toMatch(/^HTTP\/1\.0 200/)
        expect(Array.isArray(JSON.parse(answers[0].split('\r\n\r\n')[1]).files)).toBe(true)
        expect(answers[1]).toMatch(/^HTTP\/1\.0 200[\s\S]*Board files/)
        expect(answers[2]).toMatch(/^HTTP\/1\.0 403/)
        // WebREPL off: no terminal, and the page hears so.
        const off = X.applySettings(source(ex), ex, { WEBREPL: false, ACCESS_KEY: 'abcd' }).code
        r = simCode(off, 'ESP32C3', 20, [`${files}abcd\r\n\r\n`])
        expect(r.error).toBe(null)
        expect(r.webrepl).toBe(null)
        expect(JSON.parse(Buffer.from(r.responses[0], 'base64').toString().split('\r\n\r\n')[1]).repl).toBe(0)
        // The key is WebREPL's password: 4 to 9 characters, or empty for a random one.
        const key = ex.settings.find((s: any) => s.name === 'ACCESS_KEY')
        expect(X.literal(key, '').error).toBeFalsy()
        expect(X.literal(key, 'abc').error).toMatch(/empty, or at least 4/)
        expect(X.literal(key, 'abcd').text).toBe('"abcd"')
        expect(X.literal(key, '1234567890').error).toMatch(/at most 9/)
        expect(X.literal({ kind: 'password', minLength: 8, maxLength: 63 }, '').error).toMatch(/at least 8/)
        r = simCode(source(ex).replace(/^ACCESS_KEY = .*$/m, 'ACCESS_KEY = "much-too-long"'), 'ESP32C3', 5)
        expect(r.error).toMatch(/ACCESS_KEY needs 4 to 9 characters/)
    })
})
