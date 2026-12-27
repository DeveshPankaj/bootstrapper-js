import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ObjectStorageError, newId, OBJECT_MOUNT } from './object-keys'
import { createObjectMount, type MountEnv, type ObjectMount } from './object-mount'
import type { ApiChange, Batch, BucketInfo, ObjectRecord, StorageChange, StoreCore, StoreObserver } from './object-storage'

// The store the mount writes to, in memory: an index and blobs, shared by any number of tabs.
// Every call takes a few turns of the event loop, and can be made to fail.
class Disk {
    buckets = new Map<string, BucketInfo>()
    index = new Map<string, ObjectRecord>()
    blobs = new Map<string, Uint8Array>()
    full = false // no room for new data
    broken = false // the index refuses every change
    writes: number[] = []
    beforeCommit: (() => void) | null = null
    reads = 0
    latency = () => 0

    /** What every answer waits for: a few microtasks, or `latency` ms, in which other things can happen. */
    async wait() {
        const ms = this.latency()
        if (ms > 0) await new Promise(resolve => { setTimeout(resolve, ms) })
        else await turns()
    }

    content(id: string): string | undefined {
        const r = this.index.get(id)
        return r && new TextDecoder().decode(this.blobs.get(r.blob) ?? new TextEncoder().encode('<<no data>>'))
    }
    get ids(): string[] { return [...this.index.keys()].sort() }
    uses(blob: string): number { return [...this.index.values()].filter(r => r.blob === blob).length }
    get orphans(): string[] { return [...this.blobs.keys()].filter(b => this.uses(b) === 0) }
}

// Node's Blobs copy their data; these fail like the browser's once the file behind them is deleted.
type Source = { disk: Disk; id: string }
const sources = new WeakMap<Blob, Source[]>()
const RealBlob = globalThis.Blob
const RealFile = globalThis.File
const link = <T extends Blob>(blob: T, parts: Iterable<unknown>): T => {
    const from = [...parts].flatMap(p => p instanceof RealBlob ? sources.get(p) ?? [] : [])
    if (from.length > 0) sources.set(blob, from)
    return blob
}
class DiskBlob extends RealBlob {
    constructor(parts: BlobPart[] = [], options?: BlobPropertyBag) { super(parts, options); link(this, parts) }
}
class DiskFile extends RealFile {
    constructor(parts: BlobPart[], name: string, options?: FilePropertyBag) { super(parts, name, options); link(this, parts) }
}
for (const type of [DiskBlob, DiskFile]) {
    Object.assign(type.prototype, {
        async arrayBuffer(this: Blob) {
            if (sources.get(this)?.some(s => !s.disk.blobs.has(s.id))) throw gone()
            return RealBlob.prototype.arrayBuffer.call(this)
        },
        slice(this: Blob, ...args: Parameters<Blob['slice']>) { return link(RealBlob.prototype.slice.apply(this, args), [this]) },
    })
}
const split = (id: string): [string, string] => [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)]
const idOf = (r: { bucket: string; key: string }) => `${r.bucket}/${r.key}`
const turns = async (n = 3) => { for (let i = 0; i < n; i++) await Promise.resolve() }
const gone = () => Object.assign(new Error('not there'), { name: 'NotFoundError' })

class Tab {
    observer!: StoreObserver
    mount: ObjectMount
    announced: string[] = []
    notices: string[] = []
    held = false
    roomLeft = Infinity
    pending = new Set<string>()
    replaced = new Set<string>()
    unreadable = new Set<string>()
    tell: (change: StorageChange) => void = () => {}
    core: StoreCore

    // The index answers one tab in the order it was asked, as IndexedDB does.
    private last = Promise.resolve()
    private answer(): Promise<void> {
        this.last = this.last.then(() => this.disk.wait())
        return this.last
    }

    constructor(readonly disk: Disk) {
        const { pending, replaced } = this
        this.core = {
            load: async () => {
                const found = { buckets: [...disk.buckets.values()].map(b => ({ ...b })), records: [...disk.index.values()].map(r => ({ ...r })) }
                await this.answer()
                return found
            },
            read: async (bucket, keys) => {
                disk.reads++
                const records = keys ? keys.map(k => disk.index.get(`${bucket}/${k}`)) : [...disk.index.values()].filter(r => r.bucket === bucket)
                const found = { bucket: disk.buckets.get(bucket) ?? null, records: records.filter(r => r !== undefined).map(r => ({ ...r })) }
                await this.answer()
                return found
            },
            openBlob: async id => { await disk.wait(); return this.fileOf(id) },
            withWriteLock: work => work(),
            writeBlob: async parts => {
                const id = newId()
                pending.add(id)
                const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
                await disk.wait()
                if (disk.full && bytes.length > 0) { pending.delete(id); throw new ObjectStorageError('QuotaExceeded', 'There is not enough storage space for this') }
                disk.blobs.set(id, bytes)
                disk.writes.push(bytes.length)
                return { id, file: this.fileOf(id) }
            },
            release: async (blobs = []) => {
                const inUse = this.observer.inUse()
                for (const id of blobs) { pending.delete(id); replaced.add(id) }
                const drop = [...replaced].filter(id => !inUse.has(id))
                for (const id of drop) replaced.delete(id)
                await disk.wait()
                for (const id of drop) { expect(disk.uses(id)).toBe(0); disk.blobs.delete(id) }
            },
            commit: async batch => {
                await this.answer()
                disk.beforeCommit?.()
                const result = this.commit(batch)
                await this.answer()
                return result
            },
            observe: o => { this.observer = o },
        }
        this.mount = createObjectMount(this.core, this.env())
        this.core.observe(this.mount.observer)
    }

    private fileOf(id: string): File {
        const bytes = this.disk.blobs.get(id)
        if (!bytes) throw gone()
        const file = new File([bytes as Uint8Array<ArrayBuffer>], id)
        sources.set(file, [{ disk: this.disk, id }])
        return file
    }

    // The rules of the real one (object-storage.ts), which the browser tests cover.
    private commit({ puts, deletes, moved, make, drop }: Batch) {
        const { disk, pending, replaced } = this
        if (disk.broken) throw new ObjectStorageError('QuotaExceeded', 'There is not enough storage space for this')
        const unsure = make.filter(m => disk.buckets.has(m.name)).map(m => m.name)
        for (const m of make) if (!disk.buckets.has(m.name)) disk.buckets.set(m.name, { ...m, objects: 0, bytes: 0 })
        const lost = new Set(puts.filter(r => !disk.buckets.has(r.bucket) || (!pending.has(r.blob) && !replaced.has(r.blob) && disk.uses(r.blob) === 0)).map(idOf))
        for (const id of lost) for (const old of moved.get(id) ?? []) lost.add(old)
        const before: string[] = []
        const take = (id: string) => { const r = disk.index.get(id); if (r) before.push(r.blob); disk.index.delete(id) }
        for (const id of deletes) if (!lost.has(id)) take(id)
        const good = puts.filter(r => !lost.has(idOf(r)))
        for (const r of good) { take(idOf(r)); disk.index.set(idOf(r), { ...r }) }
        for (const name of drop) {
            if ([...disk.index.keys()].some(id => id.startsWith(`${name}/`))) unsure.push(name)
            else disk.buckets.delete(name)
        }
        for (const r of good) { pending.delete(r.blob); replaced.delete(r.blob) }
        for (const b of before) if (disk.uses(b) === 0) replaced.add(b)
        for (const bucket of new Set(make.map(m => m.name))) this.tell({ kind: 'bucket', action: 'create', bucket })
        for (const id of [...deletes, ...good.map(idOf)]) this.tell({ kind: 'objects', action: 'put', bucket: split(id)[0], keys: [split(id)[1]] })
        for (const bucket of drop) this.tell({ kind: 'bucket', action: 'delete', bucket })
        return { lost: [...lost], unsure, gained: 0 }
    }

    // --- The storage API, as far as the mount can tell ---
    private async apply(change: ApiChange) {
        if ([change, ...change.puts ?? []].some(c => !change.made && !this.disk.buckets.has(c.bucket))) return // NoSuchBucket
        const freed: string[] = []
        const take = (id: string) => { const r = this.disk.index.get(id); this.disk.index.delete(id); if (r) freed.push(r.blob) }
        if (change.prefix !== undefined) for (const id of this.disk.ids) if (id.startsWith(`${change.bucket}/${change.prefix}`)) take(id)
        for (const key of change.deletes ?? []) take(`${change.bucket}/${key}`)
        if (change.gone) { for (const id of this.disk.ids) if (id.startsWith(`${change.bucket}/`)) take(id); this.disk.buckets.delete(change.bucket) }
        if (change.made) this.disk.buckets.set(change.bucket, change.made)
        for (const r of change.puts ?? []) { take(idOf(r)); this.disk.index.set(idOf(r), r) }
        for (const b of freed) if (this.disk.uses(b) === 0) this.replaced.add(b)
        await this.answer()
        await this.observer.changed(change)
        await this.core.release()
        const { bucket, puts = [], deletes = [], made, gone: dropped } = change
        if (made || dropped) this.tell({ kind: 'bucket', action: made ? 'create' : 'delete', bucket })
        for (const id of [...deletes.map(k => `${bucket}/${k}`), ...puts.map(idOf)]) this.tell({ kind: 'objects', action: 'put', bucket: split(id)[0], keys: [split(id)[1]] })
    }
    record(id: string, text: string, more: Partial<ObjectRecord> = {}): ObjectRecord {
        const [bucket, key] = split(id)
        const blob = newId()
        const bytes = new TextEncoder().encode(text)
        this.disk.blobs.set(blob, bytes)
        return { bucket, key, size: bytes.length, contentType: 'text/plain', etag: newId(), lastModified: Date.now(), metadata: {}, blob, ...more }
    }
    async apiBucket(name: string) { await this.observer.settle(true); await this.apply({ bucket: name, made: { name, createdAt: Date.now(), objects: 0, bytes: 0 } }) }
    async apiPut(id: string, text: string) { await this.observer.settle(true); await this.apply({ bucket: split(id)[0], puts: [this.record(id, text)] }) }
    async apiDelete(...ids: string[]) { await this.observer.settle(true); await this.apply({ bucket: split(ids[0])[0], deletes: ids.map(id => split(id)[1]) }) }
    async apiMove(from: string, to: string) {
        await this.observer.settle(true)
        const r = this.disk.index.get(from)
        if (r) await this.apply({ bucket: r.bucket, deletes: [r.key], puts: [{ ...r, bucket: split(to)[0], key: split(to)[1] }] })
    }

    private env(): MountEnv {
        const codes = ['ENOENT', 'EIO', 'EEXIST', 'ENOTDIR', 'EISDIR', 'EINVAL', 'EFBIG', 'ENOSPC', 'ENOTEMPTY', 'EPERM', 'EBUSY', 'ENOTSUP']
        const ErrorCode: Record<string, number | string> = {}
        codes.forEach((c, i) => { ErrorCode[c] = i + 1; ErrorCode[i + 1] = c })
        class ApiError extends Error {
            code: string
            constructor(public errno: number, message = 'failed', public path?: string) {
                super(message)
                this.code = String(ErrorCode[errno])
                this.message = `Error: ${this.code}: ${message}${path ? `, '${path}'` : ''}`
            }
        }
        class Stats { constructor(public type: number, public size: number, public mode?: number, public atime?: Date, public mtime?: Date) {} isDirectory() { return this.type === 0x4000 } }
        return {
            ApiError, ErrorCode, Stats,
            Buffer: Buffer as unknown as MountEnv['Buffer'],
            readDisk: (file, from, to, out, at) => {
                const [source] = sources.get(file) ?? []
                const bytes = source?.disk.blobs.get(source.id)
                if (!bytes || this.unreadable.has(source.id)) throw new Error('NetworkError')
                out.set(bytes.subarray(from, to), at)
            },
            room: async () => this.roomLeft,
            announce: folders => { this.announced.push(...folders) },
            notify: (title, body) => { this.notices.push(`${title} | ${body}`) },
            track: () => {},
            holdPage: unsaved => { this.held = unsaved },
        }
    }

    // --- What the vfs calls, with paths relative to the mount ---
    get fs() { return this.mount.backend as Record<string, (...args: unknown[]) => any> }
    write(path: string, data: unknown, flag = 'w') { (flag === 'a' ? this.fs.appendFileSync : this.fs.writeFileSync)(path, data, 'utf8', flagOf(flag)) }
    read(path: string): string { return this.fs.readFileSync(path, 'utf8', flagOf('r')) }
    ls(path: string): string[] { return [...this.fs.readdirSync(path)].sort() }
    call(name: string, ...args: unknown[]): Promise<any> {
        return new Promise((resolve, reject) => this.fs[name](...args, (e: unknown, value: unknown) => e ? reject(e) : resolve(value)))
    }
}

const flagOf = (s: string) => ({
    getFlagString: () => s,
    isReadable: () => s.includes('r') || s.includes('+'),
    isWriteable: () => /[wa+]/.test(s),
    isTruncating: () => s.includes('w'),
    isAppendable: () => s.includes('a'),
    isExclusive: () => s.includes('x'),
    pathNotExistsAction: () => s.includes('r') ? 1 : 3,
})
const code = (work: () => unknown): string => { try { work(); return 'ok' } catch (e) { return (e as { code?: string }).code ?? String(e) } }
const codeOf = (work: Promise<unknown>): Promise<string> => work.then(() => 'ok', e => (e as { code?: string }).code ?? String(e))

async function start(files: Record<string, string> = {}, bucket = 'docs') {
    const disk = new Disk()
    disk.buckets.set(bucket, { name: bucket, createdAt: 1, objects: 0, bytes: 0 })
    for (const [key, text] of Object.entries(files)) {
        const blob = newId()
        const bytes = new TextEncoder().encode(text)
        disk.blobs.set(blob, bytes)
        disk.index.set(`${bucket}/${key}`, { bucket, key, size: bytes.length, contentType: 'text/plain', etag: 'e', lastModified: 1000, metadata: { m: '1' }, blob })
    }
    const tab = new Tab(disk)
    await tab.mount.ready
    await vi.advanceTimersByTimeAsync(20) // files open
    tab.announced = []
    return { disk, tab }
}

let errors: ReturnType<typeof vi.spyOn>
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_800_000_000_000 })
    vi.stubGlobal('Blob', DiskBlob)
    vi.stubGlobal('File', DiskFile)
    errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('reading', () => {
    it('shows what is stored and reads it at once', async () => {
        const { tab } = await start({ 'a.txt': 'hello', 'dir/b.txt': 'world', '../odd': 'x' })
        expect(tab.ls('/')).toEqual(['docs'])
        expect(tab.ls('/docs')).toEqual(['a.txt', 'dir'])
        expect(tab.read('/docs/a.txt')).toBe('hello')
        expect(tab.fs.readFileSync('/docs/dir/b.txt', null, flagOf('r'))).toEqual(Buffer.from('world'))
        expect(tab.fs.statSync('/docs/a.txt')).toMatchObject({ type: 0x8000, size: 5, mtime: new Date(1000) })
        expect(tab.fs.statSync('/docs/dir').isDirectory()).toBe(true)
        expect([tab.fs.existsSync('/'), tab.fs.existsSync('/docs/dir'), tab.fs.existsSync('/docs/nope')]).toEqual([true, true, false])
        expect(code(() => tab.read('/docs/nope'))).toBe('ENOENT')
        expect(code(() => tab.read('/docs/dir'))).toBe('EISDIR')
        expect(tab.mount.idle()).toBe(true)
        expect(tab.held).toBe(false)
    })

    it('errors name the path and say what is wrong', async () => {
        const { tab } = await start()
        expect(() => tab.read('/docs/nope')).toThrow("ENOENT: ")
        expect(() => tab.read('/docs/nope')).toThrow("'/docs/nope'")
        expect(() => tab.fs.mkdirSync('/No Bucket')).toThrow(/3 to 63 lowercase/)
    })

    it('before it has loaded: EAGAIN, and calls with a callback wait', async () => {
        const { disk } = await start({ 'a.txt': 'hello' })
        const tab = new Tab(disk)
        expect(code(() => tab.read('/docs/a.txt'))).toBe('EAGAIN')
        expect(tab.ls('/')).toEqual([])
        expect(await tab.call('readFile', '/docs/a.txt', 'utf8', flagOf('r'))).toBe('hello')
        expect(tab.announced).toEqual([OBJECT_MOUNT])
    })

    it("a store that can't be read gives EIO, not an empty folder", async () => {
        const disk = new Disk()
        const tab = new Tab(disk)
        tab.core.load = async () => { throw new Error('broken') }
        const mount = createObjectMount(tab.core, (tab as unknown as { env(): MountEnv }).env())
        await mount.ready
        const fs = mount.backend as Record<string, (...a: unknown[]) => unknown>
        expect(code(() => fs.statSync('/docs'))).toBe('EIO')
        expect(errors).toHaveBeenCalled()
        await mount.observer.settle(true)
    })

    it('a file that is not open yet: EAGAIN, then an event once it is', async () => {
        const { disk, tab } = await start()
        const r = tab.record('docs/late.txt', 'late')
        disk.index.set('docs/late.txt', r)
        tab.observer.changedElsewhere({ kind: 'objects', action: 'put', bucket: 'docs', keys: ['late.txt'] })
        await turns(6)
        while (!tab.fs.existsSync('/docs/late.txt')) await turns(1)
        expect(code(() => tab.read('/docs/late.txt'))).toBe('EAGAIN')
        tab.announced = []
        await vi.advanceTimersByTimeAsync(1)
        expect(tab.announced).toEqual(['/mnt/objects/docs'])
        expect(tab.read('/docs/late.txt')).toBe('late')
    })

    it('data that is gone from the disk: EIO, and no endless asking', async () => {
        const { disk, tab } = await start({ 'a.txt': 'hello' })
        disk.blobs.clear()
        expect(code(() => tab.read('/docs/a.txt'))).toBe('EAGAIN')
        await vi.advanceTimersByTimeAsync(1)
        expect(code(() => tab.read('/docs/a.txt'))).toBe('EIO')
        const { reads } = disk
        for (let i = 0; i < 5; i++) { code(() => tab.read('/docs/a.txt')); await vi.advanceTimersByTimeAsync(1) }
        expect(disk.reads).toBe(reads)
        expect(await codeOf(tab.call('readFile', '/docs/a.txt', null, flagOf('r')))).toBe('EIO')
        expect(await codeOf(tab.mount.openAsBlob('/docs/a.txt'))).toBe('EIO')
    })

    it('a file that opens but never reads gives up too', async () => {
        const { disk, tab } = await start({ 'a.txt': 'hello' })
        tab.unreadable = new Set(disk.blobs.keys())
        const seen: string[] = []
        for (let i = 0; i < 4; i++) { seen.push(code(() => tab.read('/docs/a.txt'))); await vi.advanceTimersByTimeAsync(1) }
        expect(seen).toEqual(['EAGAIN', 'EIO', 'EIO', 'EIO'])
        tab.unreadable.clear()
        expect(code(() => tab.read('/docs/a.txt'))).toBe('ok')
    })

    it('openAsBlob hands out the file on disk, with unsaved changes over it', async () => {
        const { tab } = await start({ 'a.txt': 'hello' })
        tab.write('/docs/a.txt', '!!', 'a')
        const blob = await tab.mount.openAsBlob('/docs/a.txt', 'video/mp4')
        expect([await blob.text(), blob.type, (blob as File).name]).toEqual(['hello!!', 'video/mp4', 'a.txt'])
        expect(await codeOf(tab.mount.openAsBlob('/docs'))).toBe('EISDIR')
        expect(await codeOf(tab.mount.openAsBlob('/docs/nope'))).toBe('ENOENT')
    })

    it('refuses what would not fit in memory', async () => {
        const { disk, tab } = await start({ 'a.bin': 'x' })
        for (const [size, encoding, expected] of [[3e9, null, 'EFBIG'], [6e8, 'utf8', 'EFBIG']] as const) {
            await tab.apiPut('docs/a.bin', 'x')
            const r = disk.index.get('docs/a.bin') as ObjectRecord
            r.size = size
            await tab.observer.changed({ bucket: 'docs', puts: [r] })
            expect(code(() => tab.fs.readFileSync('/docs/a.bin', encoding, flagOf('r')))).toBe(expected)
        }
    })
})

describe('writing', () => {
    it('shows at once and is stored right after the running task, in one go', async () => {
        const { disk, tab } = await start({ 'a.txt': 'old' })
        tab.fs.mkdirSync('/docs/new')
        tab.write('/docs/new/tmp', 'one')
        tab.write('/docs/new/tmp', 'two')
        tab.fs.renameSync('/docs/new/tmp', '/docs/a.txt')
        expect(tab.read('/docs/a.txt')).toBe('two')
        expect(tab.held).toBe(true)
        expect(disk.content('docs/a.txt')).toBe('old')
        await tab.mount.flush()
        expect(disk.content('docs/a.txt')).toBe('two')
        expect(disk.ids).toEqual(['docs/a.txt', 'docs/new/'])
        expect(disk.writes).toEqual([0, 3])
        expect(disk.orphans).toEqual([])
        expect([tab.mount.idle(), tab.held]).toEqual([true, false])
    })

    it('keeps the metadata, and gives a new etag only to new content', async () => {
        const { disk, tab } = await start({ 'a.txt': 'x' })
        tab.fs.renameSync('/docs/a.txt', '/docs/b.txt')
        await tab.mount.flush()
        expect(disk.index.get('docs/b.txt')).toMatchObject({ etag: 'e', metadata: { m: '1' }, lastModified: 1000 })
        tab.write('/docs/b.txt', 'y')
        await tab.mount.flush()
        const { etag, metadata } = disk.index.get('docs/b.txt') as ObjectRecord
        expect(etag).toMatch(/^[0-9a-f]{32}$/)
        expect(metadata).toEqual({ m: '1' })
    })

    it('takes strings, buffers, views and array buffers, in any encoding', async () => {
        const { tab } = await start()
        const bytes = Buffer.from('héllo')
        const cases: [unknown, string][] = [['héllo', 'utf8'], [bytes, 'utf8'], [new Uint8Array(bytes), 'utf8'], [new Uint8Array(bytes).buffer, 'utf8'],
            [new DataView(new Uint8Array(bytes).buffer), 'utf8'], [bytes.toString('base64'), 'base64'], [bytes.toString('hex'), 'hex']]
        for (const [data, encoding] of cases) {
            tab.fs.writeFileSync('/docs/f', data, encoding, flagOf('w'))
            expect(tab.read('/docs/f')).toBe('héllo')
        }
        expect(tab.fs.readFileSync('/docs/f', 'base64', flagOf('r'))).toBe(bytes.toString('base64'))
        expect(() => tab.write('/docs/f', 42)).toThrow(TypeError)
        expect(tab.read('/docs/f')).toBe('héllo')
    })

    it('open files read, write and seek, and follow a rename or a delete', async () => {
        const { disk, tab } = await start({ 'a.txt': 'hello world' })
        const f = tab.fs.openSync('/docs/a.txt', flagOf('r+'))
        const buffer = Buffer.alloc(5)
        expect(f.readSync(buffer, 0, 5, null)).toBe(5)
        expect([buffer.toString(), f.getPos()]).toEqual(['hello', 5])
        f.writeSync(Buffer.from('J'), 0, 1, 0)
        expect(tab.read('/docs/a.txt')).toBe('Jello world')
        tab.fs.renameSync('/docs/a.txt', '/docs/b.txt')
        f.writeSync(Buffer.from('!'), 0, 1, 11)
        await tab.mount.flush()
        expect(disk.content('docs/b.txt')).toBe('Jello world!')
        tab.fs.unlinkSync('/docs/b.txt')
        await tab.mount.flush()
        expect(disk.ids).toEqual([])
        expect(f.readSync(buffer, 0, 5, 6)).toBe(5)
        expect(buffer.toString()).toBe('world')
        expect(disk.orphans.length).toBe(1)
        f.closeSync()
        await vi.advanceTimersByTimeAsync(1)
        expect(disk.blobs.size).toBe(0)
    })

    it('checks how a file was opened', async () => {
        const { tab } = await start({ a: '1' })
        const r = tab.fs.openSync('/docs/a', flagOf('r'))
        expect(code(() => r.writeSync(Buffer.from('x'), 0, 1, 0))).toBe('EPERM')
        expect(code(() => r.truncateSync(0))).toBe('EPERM')
        const w = tab.fs.openSync('/docs/a', flagOf('a'))
        expect(code(() => w.readSync(Buffer.alloc(1), 0, 1, 0))).toBe('EPERM')
        w.writeSync(Buffer.from('2'), 0, 1, null)
        w.writeSync(Buffer.from('3'), 0, 1, null)
        expect(tab.read('/docs/a')).toBe('123')
        expect(code(() => tab.fs.openSync('/docs/a', flagOf('wx')))).toBe('EEXIST')
        expect(code(() => tab.fs.openSync('/docs/none', flagOf('r+')))).toBe('ENOENT')
        expect(code(() => tab.write('/loose', 'x'))).toBe('EPERM')
    })

    it('calls with a callback resolve once it is stored', async () => {
        const { disk, tab } = await start({ a: '1' })
        await tab.call('mkdir', '/docs/d', 0o777)
        await tab.call('writeFile', '/docs/d/f', 'one', 'utf8', flagOf('w'), 0o666)
        expect(disk.content('docs/d/f')).toBe('one')
        await tab.call('appendFile', '/docs/d/f', ' two', 'utf8', flagOf('a'), 0o666)
        expect(disk.content('docs/d/f')).toBe('one two')
        await tab.call('truncate', '/docs/d/f', 3)
        expect(disk.content('docs/d/f')).toBe('one')
        await tab.call('rename', '/docs/d/f', '/docs/f')
        await tab.call('rmdir', '/docs/d')
        await tab.call('unlink', '/docs/a')
        expect(disk.ids).toEqual(['docs/f'])
        const f = await tab.call('open', '/docs/f', flagOf('r+'), 0o666)
        const io = (name: string, ...args: unknown[]) => new Promise((resolve, reject) => f[name](...args, (e: unknown, n: unknown) => e ? reject(e) : resolve(n)))
        const buffer = Buffer.alloc(3)
        expect(await io('read', buffer, 0, 3, 0)).toBe(3)
        expect(buffer.toString()).toBe('one')
        await Promise.all([io('write', Buffer.from('AB'), 0, 2, 0), io('write', Buffer.from('C'), 0, 1, 1)])
        await io('close')
        expect(disk.content('docs/f')).toBe('ACe')
        expect(await tab.call('stat', '/docs/f', false)).toMatchObject({ size: 3 })
        expect(await tab.call('readdir', '/docs')).toEqual(['f'])
        expect(await codeOf(tab.call('stat', '/docs/a', false))).toBe('ENOENT')
        expect(await new Promise(resolve => tab.fs.exists('/docs/f', resolve))).toBe(true)
        expect(await codeOf(tab.call('chmod', '/docs/f', false, 0o644))).toBe('ENOTSUP')
    })

    it('buckets are folders at the top', async () => {
        const { disk, tab } = await start()
        tab.fs.mkdirSync('/new-one')
        tab.write('/new-one/a', '1')
        await tab.mount.flush()
        expect([...disk.buckets.keys()]).toEqual(['docs', 'new-one'])
        expect(disk.ids).toEqual(['new-one/a'])
        expect(code(() => tab.fs.rmdirSync('/new-one'))).toBe('ENOTEMPTY')
        tab.fs.unlinkSync('/new-one/a')
        tab.fs.rmdirSync('/new-one')
        await tab.mount.flush()
        expect([...disk.buckets.keys()]).toEqual(['docs'])
        expect(disk.blobs.size).toBe(0)
    })

    it('a large file that keeps changing is not rewritten every time', async () => {
        const { disk, tab } = await start()
        const big = Buffer.alloc(9 * 1024 * 1024, 1)
        const slow = tab.core.writeBlob
        tab.core.writeBlob = async parts => { vi.setSystemTime(Date.now() + 100); return slow(parts) }
        tab.write('/docs/big', big)
        await tab.mount.flush()
        const f = tab.fs.openSync('/docs/big', flagOf('r+'))
        for (let i = 0; i < 20; i++) { f.writeSync(Buffer.from([i + 2]), 0, 1, i); await vi.advanceTimersByTimeAsync(10) }
        expect(disk.writes.length).toBe(1)
        expect([tab.mount.idle(), tab.held]).toEqual([false, true])
        await vi.advanceTimersByTimeAsync(2500)
        expect(disk.writes.length).toBe(2)
        expect(tab.mount.idle()).toBe(true)
        expect(disk.content('docs/big')?.charCodeAt(19)).toBe(21)
        // An API call that needs it doesn't wait for that.
        f.writeSync(Buffer.from([99]), 0, 1, 0)
        await tab.observer.settle(false)
        expect(disk.writes.length).toBe(2)
        await tab.observer.settle(true)
        expect(disk.content('docs/big')?.charCodeAt(0)).toBe(99)
        f.closeSync()
    })
})

describe('when it cannot be stored', () => {
    it('keeps the change, says so once, and stores it when there is room again', async () => {
        const { disk, tab } = await start({ a: 'old' })
        disk.full = true
        tab.write('/docs/a', 'new')
        tab.write('/docs/b', 'second')
        await tab.mount.flush()
        expect([tab.read('/docs/a'), disk.content('docs/a')]).toEqual(['new', 'old'])
        expect(tab.held).toBe(true)
        expect(tab.notices.length).toBe(1)
        expect(tab.notices[0]).toMatch(/2 changes couldn't be saved.*not enough storage space/)
        await vi.advanceTimersByTimeAsync(40_000)
        expect(tab.notices.length).toBe(1)
        disk.full = false
        await vi.advanceTimersByTimeAsync(130_000)
        expect([disk.content('docs/a'), disk.content('docs/b')]).toEqual(['new', 'second'])
        expect([tab.mount.idle(), tab.held]).toEqual([true, false])
        // The next episode is announced again.
        disk.full = true
        tab.write('/docs/a', 'newer')
        await tab.mount.flush()
        expect(tab.notices.length).toBe(2)
        expect(tab.notices[1]).toMatch(/^a couldn't be saved/)
    })

    it('tries again as soon as something is deleted', async () => {
        const { disk, tab } = await start({ a: 'old', b: 'x' })
        disk.full = true
        tab.write('/docs/a', 'new')
        await tab.mount.flush()
        disk.full = false
        await tab.apiDelete('docs/b')
        await vi.advanceTimersByTimeAsync(5)
        expect(disk.content('docs/a')).toBe('new')
    })

    it('callbacks get ENOSPC, and early where it is clear', async () => {
        const { disk, tab } = await start({ a: 'old' })
        disk.full = true
        expect(await codeOf(tab.call('writeFile', '/docs/a', 'new', 'utf8', flagOf('w'), 0))).toBe('ENOSPC')
        disk.full = false
        await vi.advanceTimersByTimeAsync(10_000)
        expect(disk.content('docs/a')).toBe('new')
        tab.roomLeft = 10
        await tab.apiPut('docs/x', 'x')
        await tab.apiDelete('docs/x')
        await vi.advanceTimersByTimeAsync(1)
        expect(code(() => tab.write('/docs/a', 'much more than ten bytes'))).toBe('ENOSPC')
        expect(tab.read('/docs/a')).toBe('new')
    })

    it('a moved file whose new content is not stored keeps its old object, and what moved onto that name waits', async () => {
        const { disk, tab } = await start({ a: 'A', b: 'B' })
        tab.write('/docs/a', 'A2')
        tab.fs.renameSync('/docs/a', '/docs/c')
        tab.fs.renameSync('/docs/b', '/docs/a')
        disk.full = true
        await tab.mount.flush()
        expect([disk.content('docs/a'), disk.content('docs/b'), disk.content('docs/c')]).toEqual(['A', 'B', undefined])
        expect([tab.read('/docs/a'), tab.read('/docs/c')]).toEqual(['B', 'A2'])
        disk.full = false
        await tab.mount.flush()
        await vi.advanceTimersByTimeAsync(6000)
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/a', 'B'], ['docs/c', 'A2']])
        expect(disk.orphans).toEqual([])
    })

    it('once a move is stored, its old name holds nothing back', async () => {
        const { disk, tab } = await start({ a: 'A' })
        tab.fs.renameSync('/docs/a', '/docs/b')
        await tab.mount.flush()
        disk.full = true
        tab.write('/docs/b', 'B2')
        tab.write('/docs/a', '')
        await tab.mount.flush()
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/a', ''], ['docs/b', 'A']])
    })

    it('a file moved again while its move is being stored keeps the object it is stored as', async () => {
        const { disk, tab } = await start({ a: 'A' })
        tab.fs.renameSync('/docs/a', '/docs/b')
        disk.beforeCommit = () => {
            disk.beforeCommit = null
            disk.full = true
            tab.fs.renameSync('/docs/b', '/docs/c')
            tab.write('/docs/c', 'C')
        }
        await tab.mount.flush()
        await tab.mount.flush()
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/b', 'A']])
        disk.full = false
        await vi.advanceTimersByTimeAsync(130_000)
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/c', 'C']])
        expect(disk.orphans).toEqual([])
    })

    it('a file cut short before it was open is stored in the next run, without a false alarm', async () => {
        const { disk, tab } = await start({ x: 'x' })
        disk.index.set('docs/late', tab.record('docs/late', 'later than the rest'))
        disk.latency = () => 50
        tab.observer.changedElsewhere({ kind: 'objects', action: 'put', bucket: 'docs', keys: ['late'] })
        await vi.advanceTimersByTimeAsync(51)
        tab.core.withWriteLock = async work => {
            if (tab.fs.statSync('/docs/late').size > 5) tab.fs.truncateSync('/docs/late', 5)
            return work()
        }
        tab.write('/docs/x', 'x2')
        await vi.advanceTimersByTimeAsync(2000)
        expect([disk.content('docs/late'), disk.content('docs/x')]).toEqual(['later', 'x2'])
        expect(tab.notices).toEqual([])
        expect(tab.mount.idle()).toBe(true)
    })

    it("an index that won't take the batch leaves everything as it was", async () => {
        const { disk, tab } = await start({ a: 'A' })
        disk.broken = true
        tab.fs.mkdirSync('/other-bucket')
        tab.fs.renameSync('/docs/a', '/other-bucket/a')
        tab.write('/docs/n', 'N')
        await tab.mount.flush()
        expect(disk.ids).toEqual(['docs/a'])
        expect(disk.orphans).toEqual([])
        expect(tab.read('/other-bucket/a')).toBe('A')
        disk.broken = false
        await vi.advanceTimersByTimeAsync(6000)
        expect(disk.ids).toEqual(['docs/n', 'other-bucket/a'])
        expect(tab.mount.idle()).toBe(true)
    })

    it('deleting or moving such a file through the API takes the unsaved content into account', async () => {
        const { disk, tab } = await start({ a: 'A', b: 'B' })
        disk.full = true
        tab.write('/docs/a', 'A2')
        tab.write('/docs/b', 'B2')
        await tab.mount.flush()
        await tab.apiMove('docs/a', 'docs/moved')
        await tab.apiDelete('docs/b')
        expect(tab.ls('/docs')).toEqual(['moved'])
        expect(tab.read('/docs/moved')).toBe('A2')
        disk.full = false
        await vi.advanceTimersByTimeAsync(130_000)
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/moved', 'A2']])
        expect(disk.orphans).toEqual([])
    })

    it('the data of an unsaved move survives the API replacing its old name', async () => {
        const { disk, tab } = await start({ a: 'A' })
        disk.broken = true
        tab.fs.renameSync('/docs/a', '/docs/b')
        await tab.mount.flush()
        disk.broken = false
        // Straight into the index: the API's put started before the move and ends now.
        const change = { bucket: 'docs', puts: [tab.record('docs/a', 'A2')] }
        await (tab as unknown as { apply(c: ApiChange): Promise<void> }).apply(change)
        expect([tab.read('/docs/a'), tab.read('/docs/b')]).toEqual(['A2', 'A'])
        await vi.advanceTimersByTimeAsync(6000)
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/a', 'A2'], ['docs/b', 'A']])
        expect(disk.orphans).toEqual([])
    })
})

describe('changes from elsewhere', () => {
    it('the storage API: shown and readable as soon as the call returns', async () => {
        const { disk, tab } = await start({ a: 'A' })
        await tab.apiPut('docs/dir/n', 'N')
        expect(tab.read('/docs/dir/n')).toBe('N')
        expect(tab.announced).toEqual(['/mnt/objects/docs/dir'])
        await tab.apiMove('docs/dir/n', 'docs/m')
        expect([tab.ls('/docs'), tab.read('/docs/m')]).toEqual([['a', 'm'], 'N'])
        await tab.apiDelete('docs/a', 'docs/m')
        expect(tab.ls('/docs')).toEqual([])
        await tab.apiBucket('more')
        expect(tab.ls('/')).toEqual(['docs', 'more'])
        expect(disk.orphans).toEqual([])
    })

    it('the API sees what apps wrote', async () => {
        const { disk, tab } = await start()
        tab.write('/docs/a', 'A')
        await tab.apiMove('docs/a', 'docs/b')
        expect(disk.content('docs/b')).toBe('A')
        expect(tab.ls('/docs')).toEqual(['b'])
    })

    it('an API change during a store wins if it came last', async () => {
        const { disk, tab } = await start({ a: 'A', b: 'B' })
        tab.write('/docs/a', 'mine')
        tab.write('/docs/b', 'mine')
        disk.beforeCommit = () => {
            disk.beforeCommit = null
            const theirs = tab.record('docs/a', 'theirs')
            disk.index.set('docs/a', theirs)
            void tab.observer.changed({ bucket: 'docs', puts: [theirs] })
            disk.index.delete('docs/b')
            void tab.observer.changed({ bucket: 'docs', deletes: ['b'] })
        }
        await tab.mount.flush()
        await vi.advanceTimersByTimeAsync(5)
        // Our commit ran after both, so the index has ours, and the folder agrees with the index.
        for (const name of ['a', 'b']) expect([tab.read(`/docs/${name}`), disk.content(`docs/${name}`)]).toEqual(['mine', 'mine'])
    })

    it('another tab: new, changed, moved and deleted files', async () => {
        const { disk, tab } = await start({ a: 'A', b: 'B' })
        const other = new Tab(disk)
        await other.mount.ready
        await vi.advanceTimersByTimeAsync(5)
        const tell = (keys?: string[], bucket = 'docs') => tab.observer.changedElsewhere({ kind: 'objects', action: 'put', bucket, ...(keys ? { keys } : {}) })
        other.write('/docs/a', 'A2')
        other.fs.renameSync('/docs/b', '/docs/dir-b')
        other.fs.mkdirSync('/fresh')
        other.write('/fresh/x', 'X')
        await other.mount.flush()
        tell(['a', 'b', 'dir-b'])
        tab.observer.changedElsewhere({ kind: 'bucket', action: 'create', bucket: 'fresh' })
        tell(undefined, 'fresh')
        await vi.advanceTimersByTimeAsync(5)
        expect([tab.read('/docs/a'), tab.read('/docs/dir-b'), tab.read('/fresh/x')]).toEqual(['A2', 'B', 'X'])
        expect(tab.ls('/docs')).toEqual(['a', 'dir-b'])
        expect(tab.announced).toContain('/mnt/objects/docs')
        other.fs.unlinkSync('/fresh/x')
        other.fs.rmdirSync('/fresh')
        await other.mount.flush()
        tab.observer.changedElsewhere({ kind: 'bucket', action: 'delete', bucket: 'fresh' })
        await vi.advanceTimersByTimeAsync(5)
        expect(tab.ls('/')).toEqual(['docs'])
    })

    it('a read just after another tab replaced the file finds the new version', async () => {
        const { disk, tab } = await start({ a: 'A' })
        const other = new Tab(disk)
        await other.mount.ready
        await vi.advanceTimersByTimeAsync(5)
        other.write('/docs/a', 'A2')
        await other.mount.flush()
        expect(code(() => tab.read('/docs/a'))).toBe('EAGAIN')
        await vi.advanceTimersByTimeAsync(1)
        expect(tab.read('/docs/a')).toBe('A2')
        other.write('/docs/a', 'A3')
        await other.mount.flush()
        expect(await tab.call('readFile', '/docs/a', 'utf8', flagOf('r'))).toBe('A3')
    })

    it("another tab's version doesn't replace a change that couldn't be stored yet", async () => {
        const { disk, tab } = await start({ a: 'A' })
        disk.full = true
        tab.write('/docs/a', 'mine')
        await tab.mount.flush()
        disk.index.set('docs/a', tab.record('docs/a', 'theirs'))
        tab.observer.changedElsewhere({ kind: 'objects', action: 'put', bucket: 'docs', keys: ['a'] })
        await vi.advanceTimersByTimeAsync(100)
        expect(tab.read('/docs/a')).toBe('mine')
        disk.full = false
        await vi.advanceTimersByTimeAsync(6000)
        expect(disk.content('docs/a')).toBe('mine')
    })

    it('another file moved over one with the same date and etag is noticed', async () => {
        const { disk, tab } = await start({ a: 'A', b: 'B' })
        disk.index.set('docs/a', { ...disk.index.get('docs/b') as ObjectRecord, key: 'a' })
        disk.index.delete('docs/b')
        tab.observer.changedElsewhere({ kind: 'objects', action: 'put', bucket: 'docs' })
        await vi.advanceTimersByTimeAsync(5)
        expect([tab.ls('/docs'), tab.read('/docs/a')]).toEqual([['a'], 'B'])
    })

    it('a late "that bucket is gone" does not take what was stored since', async () => {
        const { disk, tab } = await start({ a: 'A' })
        const bucket = disk.buckets.get('docs') as BucketInfo
        disk.latency = () => 20
        tab.write('/docs/new', 'N') // being stored while another tab deletes the bucket and makes it again
        await vi.advanceTimersByTimeAsync(1)
        disk.buckets.delete('docs')
        disk.index.delete('docs/a')
        tab.observer.changedElsewhere({ kind: 'bucket', action: 'delete', bucket: 'docs' })
        await turns(6)
        disk.buckets.set('docs', bucket)
        await vi.advanceTimersByTimeAsync(1000)
        expect(disk.ids).toEqual(['docs/new'])
        expect(tab.ls('/docs')).toEqual(['new'])
        expect(tab.read('/docs/new')).toBe('N')
    })

    it('an index read that is overtaken by a change does not undo it', async () => {
        const { disk, tab } = await start({ a: 'A', b: 'B', c: 'C' })
        disk.latency = () => 20
        // Read: the state before the changes that follow.
        for (const key of ['a', 'b', 'c']) disk.index.set(`docs/${key}`, tab.record(`docs/${key}`, 'from the other tab'))
        tab.observer.changedElsewhere({ kind: 'objects', action: 'put', bucket: 'docs' })
        await turns()
        tab.write('/docs/a', 'unsaved then')
        const put = tab.record('docs/b', 'from the API')
        disk.index.set('docs/b', put)
        void tab.observer.changed({ bucket: 'docs', puts: [put] })
        await vi.advanceTimersByTimeAsync(500)
        expect(['a', 'b', 'c'].map(n => tab.read(`/docs/${n}`))).toEqual(['unsaved then', 'from the API', 'from the other tab'])
        expect(['a', 'b', 'c'].map(n => disk.content(`docs/${n}`))).toEqual(['unsaved then', 'from the API', 'from the other tab'])
    })

    it('a change on top of data another tab deleted is given up, and the user is told', async () => {
        const { disk, tab } = await start({ a: 'A'.repeat(200_000), b: 'B'.repeat(200_000) })
        const other = new Tab(disk)
        await other.mount.ready
        await vi.advanceTimersByTimeAsync(5)
        const edit = (path: string) => { const f = tab.fs.openSync(path, flagOf('r+')); f.writeSync(Buffer.from('x'), 0, 1, 0); f.closeSync() }
        edit('/docs/a')
        edit('/docs/b')
        const theirs = other.record('docs/a', 'theirs')
        const [a, b] = ['docs/a', 'docs/b'].map(id => disk.index.get(id) as ObjectRecord)
        disk.index.set('docs/a', theirs)
        disk.index.delete('docs/b')
        disk.blobs.delete(a.blob)
        disk.blobs.delete(b.blob)
        await tab.mount.flush()
        await vi.advanceTimersByTimeAsync(5)
        expect(tab.read('/docs/a')).toBe('theirs')
        expect(tab.ls('/docs')).toEqual(['a'])
        expect(tab.notices.map(n => n.split(' | ')[0]).sort()).toEqual(['a was changed in another tab', 'b was deleted in another tab'])
        expect(tab.mount.idle()).toBe(true)
        // A whole new file needs nothing from the old one, so that is simply stored.
        tab.write('/docs/a', 'all mine')
        disk.blobs.delete(theirs.blob)
        await tab.mount.flush()
        expect(disk.content('docs/a')).toBe('all mine')
    })

    it("a move doesn't take another tab's new version of the old name with it", async () => {
        const { disk, tab } = await start({ a: 'A' })
        tab.fs.renameSync('/docs/a', '/docs/b')
        disk.beforeCommit = () => {
            disk.beforeCommit = null
            disk.blobs.delete((disk.index.get('docs/a') as ObjectRecord).blob)
            disk.index.set('docs/a', tab.record('docs/a', 'theirs'))
        }
        await tab.mount.flush()
        await vi.advanceTimersByTimeAsync(5)
        expect(disk.ids.map(id => [id, disk.content(id)])).toEqual([['docs/a', 'theirs']])
        expect(tab.ls('/docs')).toEqual(['a'])
        expect(tab.read('/docs/a')).toBe('theirs')
    })

    it('a bucket another tab deleted or made first', async () => {
        const { disk, tab } = await start({ a: 'A' })
        tab.write('/docs/new', 'N')
        disk.beforeCommit = () => { disk.beforeCommit = null; disk.index.clear(); disk.buckets.clear() }
        await tab.mount.flush()
        await vi.advanceTimersByTimeAsync(5)
        expect(tab.ls('/')).toEqual([])
        tab.fs.mkdirSync('/shared')
        disk.beforeCommit = () => {
            disk.beforeCommit = null
            disk.buckets.set('shared', { name: 'shared', createdAt: 5, objects: 0, bytes: 0 })
            disk.index.set('shared/theirs', tab.record('shared/theirs', 'T'))
        }
        await tab.mount.flush()
        await vi.advanceTimersByTimeAsync(5)
        expect(tab.ls('/shared')).toEqual(['theirs'])
    })
})

// More random runs: SEEDS=1-5000 npx vitest run src/kernel/object-mount.test.ts -t "everything at once"
describe('everything at once', () => {
    const [FROM, TO] = (process.env.SEEDS ?? '1-60').split('-').map(Number)

    function random(seed: number) {
        let s = seed
        const next = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 }
        return { int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] }
    }

    // One tab, both sides changing things, disks filling up and recovering: in the end the folder,
    // the index and a plain model agree, and no data is left behind.
    it('ends with the folder and the store agreeing, whatever failed on the way', async () => {
        for (let seed = FROM; seed <= TO; seed++) {
            const { disk, tab } = await start({ c: 'c0', 'd/c': 'c1' })
            const r = random(seed)
            const model = new Map<string, string>([['/docs/c', 'c0'], ['/docs/d/c', 'c1']])
            const path = () => `/docs/${r.pick(['', 'd/', 'e/', 'd/d/'])}${r.pick(['c', 'f', 'g'])}`
            const dirOk = (p: string) => { const dir = p.slice(0, p.lastIndexOf('/')); return tab.fs.existsSync(dir) && tab.fs.statSync(dir).isDirectory() }
            for (let step = 0; step < 80; step++) {
                const p = path()
                const what = r.int(12)
                const value = `${seed}.${step}`
                if (what < 4) { if (code(() => tab.write(p, value)) === 'ok') model.set(p, value) }
                else if (what === 4) { if (code(() => tab.write(p, value, 'a')) === 'ok') model.set(p, (model.get(p) ?? '') + value) }
                else if (what === 5) { if (code(() => tab.fs.unlinkSync(p)) === 'ok') model.delete(p) }
                else if (what === 6) code(() => tab.fs.mkdirSync(p.slice(0, p.lastIndexOf('/'))))
                else if (what <= 8) {
                    const to = path()
                    if (p !== to && dirOk(to) && code(() => tab.fs.renameSync(p, to)) === 'ok') { model.set(to, model.get(p) as string); model.delete(p) }
                } else if (what === 9) { disk.full = r.int(3) === 0; disk.broken = r.int(5) === 0 }
                else if (what === 10) await vi.advanceTimersByTimeAsync(r.pick([0, 1, 6000]))
                else if (!disk.broken && disk.index.has(`docs${p.slice(5)}`)) {
                    if (r.int(2) === 0) { await tab.apiDelete(`docs${p.slice(5)}`); model.delete(p) }
                    else if (tab.mount.idle()) { await tab.apiPut(`docs${p.slice(5)}`, value); model.set(p, value) }
                }
                for (const [file, text] of model) expect(tab.read(file), `seed ${seed} step ${step} ${file}`).toBe(text)
            }
            disk.full = disk.broken = false
            for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(130_000); await tab.mount.flush() }
            expect(tab.mount.idle(), `seed ${seed}`).toBe(true)
            const files = disk.ids.filter(id => !id.endsWith('/')).map(id => [`/${id}`, disk.content(id)])
            expect(files, `seed ${seed}`).toEqual([...model].sort((a, b) => a[0] < b[0] ? -1 : 1))
            expect(disk.orphans, `seed ${seed}`).toEqual([])
            // A fresh tab reads the same.
            const again = new Tab(disk)
            await again.mount.ready
            await vi.advanceTimersByTimeAsync(5)
            for (const [file, text] of model) expect(again.read(file)).toBe(text)
            expect(walk(again)).toEqual(walk(tab))
        }
    })

    const walk = (t: Tab, dir = ''): string[] => t.ls(dir || '/').flatMap(n => t.fs.statSync(`${dir}/${n}`).isDirectory()
        ? [`${dir}/${n}/`, ...walk(t, `${dir}/${n}`)]
        : [`${dir}/${n}: ${contentOr(t, `${dir}/${n}`)}`])
    const contentOr = (t: Tab, path: string): string => { try { return t.read(path) } catch (e) { return `<${(e as { code: string }).code}>` } }

    // Who wins a race is open, but both tabs must end up showing what the store has.
    it('two tabs changing the same files end up showing the same', async () => {
        for (let seed = FROM; seed <= TO; seed++) {
            const { disk, tab } = await start({ c: 'c0', 'd/c': 'c1' })
            const tabs = [tab, new Tab(disk)]
            await tabs[1].mount.ready
            const r = random(seed)
            const slow = random(seed + 1000)
            disk.latency = () => slow.pick([0, 0, 1, 2, 7])
            tabs.forEach((t, i) => { t.tell = change => { setTimeout(() => tabs[1 - i].observer.changedElsewhere(change), r.pick([0, 1, 5])) } })
            await vi.advanceTimersByTimeAsync(5)
            const path = () => `/${r.pick(['docs', 'docs', 'more'])}/${r.pick(['', 'd/', 'e/'])}${r.pick(['c', 'f', 'g'])}`
            const id = (p: string) => p.slice(1)
            for (let step = 0; step < 100; step++) {
                const t = r.pick(tabs)
                const p = path()
                const what = r.int(11)
                const text = `${seed}.${step};`
                if (what < 3) code(() => t.write(p, text))
                else if (what === 3) code(() => t.write(p, text, 'a'))
                else if (what === 4) code(() => { const f = t.fs.openSync(p, flagOf('r+')); try { f.writeSync(Buffer.from('!'), 0, 1, 0) } finally { f.closeSync() } })
                else if (what === 5) code(() => t.fs.unlinkSync(p))
                else if (what === 6) code(() => t.fs.mkdirSync(p.slice(0, p.lastIndexOf('/'))))
                else if (what === 7) code(() => t.fs.rmdirSync(p.slice(0, p.lastIndexOf('/'))))
                else if (what === 8) code(() => t.fs.renameSync(p, path()))
                else if (what === 9) await vi.advanceTimersByTimeAsync(r.pick([0, 1, 3, 10]))
                else if (disk.index.has(id(p))) void r.pick([() => t.apiDelete(id(p)), () => t.apiPut(id(p), text), () => t.apiMove(id(p), id(path()))])()
                if (r.int(4) === 0) await turns(r.int(12))
            }
            await vi.advanceTimersByTimeAsync(500_000)
            disk.latency = () => 0
            const fresh = new Tab(disk)
            await fresh.mount.ready
            await vi.advanceTimersByTimeAsync(5)
            for (const t of tabs) {
                expect(t.mount.idle(), `seed ${seed}`).toBe(true)
                expect(walk(t), `seed ${seed}, tab ${tabs.indexOf(t) + 1}`).toEqual(walk(fresh))
            }
            expect(disk.orphans, `seed ${seed}`).toEqual([])
        }
    })
})
