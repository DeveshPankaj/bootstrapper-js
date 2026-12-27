import { describe, expect, it } from 'vitest'
import { FileData, folderId, MARKER_TYPE, objectId, ObjectTree, PAGE, TreeError, type FileNode, type FolderNode, type ObjectState, type Stored } from './object-tree'

// Small seeded generator, so a failure can be repeated.
function random(seed: number) {
    let s = seed
    const next = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 }
    return { int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] }
}

const code = (work: () => unknown): string => {
    try { work(); return 'ok' } catch (e) {
        if (e instanceof TreeError) return e.code
        throw e
    }
}

// --- FileData ------------------------------------------------------------------
describe('FileData', () => {
    const disks = new Map<string, Uint8Array>()
    const disk = (stored: Stored, from: number, to: number, out: Uint8Array, at: number) =>
        out.set((disks.get(stored.id) as Uint8Array).subarray(from, to), at)
    const noDisk = () => { throw new Error('not open') }
    let made = 0
    const store = async (parts: BlobPart[]): Promise<Stored> => {
        const file = new Blob(parts)
        const id = `blob${++made}`
        disks.set(id, new Uint8Array(await file.arrayBuffer()))
        return { id, size: file.size, file }
    }
    const all = (d: FileData) => d.read(0, d.size, disk)
    const contentOf = async (d: FileData) => new Uint8Array(await new Blob(d.parts()).arrayBuffer())
    const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0

    it('reads a stored file from disk and counts as stored', async () => {
        const stored = await store([new Uint8Array([1, 2, 3, 4])])
        const d = new FileData(stored)
        expect(d.stored).toBe(stored)
        expect([...d.read(1, 3, disk)]).toEqual([2, 3])
        expect([...d.read(2, 99, disk)]).toEqual([3, 4])
        expect(d.read(9, 12, disk).length).toBe(0)
        expect(d.parts()).toEqual([stored.file])
    })

    it('a small change to a large file loads only the page around it', async () => {
        const stored = await store([new Uint8Array(10 * PAGE).fill(7)])
        const d = new FileData(stored)
        const reads: [number, number][] = []
        d.write(3 * PAGE + 10, new Uint8Array([1, 2]), (s, from, to, out, at) => { reads.push([from, to]); disk(s, from, to, out, at) })
        expect(reads).toEqual([[3 * PAGE, 4 * PAGE]])
        expect(d.unsaved).toBe(PAGE)
        expect(d.stored).toBeNull()
        expect(d.base).toBe(stored)
        expect([...d.read(3 * PAGE + 9, 3 * PAGE + 13, disk)]).toEqual([7, 1, 2, 7])
    })

    it('replacing everything, or whole pages, needs nothing from disk', () => {
        const d = new FileData({ id: 'closed', size: 5 * PAGE })
        d.write(PAGE, new Uint8Array(2 * PAGE).fill(1), noDisk)
        d.write(4 * PAGE, new Uint8Array(PAGE + 5).fill(2), noDisk)
        d.resize(0)
        d.write(0, new Uint8Array([9]), noDisk)
        expect([...d.read(0, 5, noDisk)]).toEqual([9])
    })

    it("a write that can't read the disk changes nothing", () => {
        const d = new FileData({ id: 'closed', size: 3 * PAGE })
        expect(() => d.write(PAGE - 1, new Uint8Array(PAGE), noDisk)).toThrow('not open')
        expect(d.size).toBe(3 * PAGE)
        expect(d.unsaved).toBe(0)
        expect(d.stored?.id).toBe('closed')
    })

    it('what was cut off does not come back when the file grows again', async () => {
        const d = new FileData(await store([new Uint8Array(100).fill(5)]))
        d.resize(10)
        d.resize(20)
        expect([...all(d)]).toEqual([...new Array(10).fill(5), ...new Array(10).fill(0)])
        d.write(30, new Uint8Array([1]), disk)
        expect([...d.read(8, 31, disk)]).toEqual([5, 5, ...new Array(20).fill(0), 1])
    })

    it('appending many small pieces stays cheap', () => {
        const d = new FileData()
        const line = new Uint8Array(100).fill(1)
        const t0 = performance.now()
        for (let i = 0; i < 20_000; i++) d.write(d.size, line, noDisk)
        expect(d.size).toBe(2_000_000)
        expect(performance.now() - t0).toBeLessThan(1000)
    })

    it('behaves like a plain array under random writes, cuts and stores', async () => {
        for (let seed = 1; seed <= 25; seed++) {
            const r = random(seed)
            let model = new Uint8Array(r.int(4 * PAGE)).map((_, i) => i % 251)
            const d = new FileData(await store([model]))
            const resize = (n: number) => { const next = new Uint8Array(n); next.set(model.subarray(0, n)); model = next }
            let frozen: { parts: BlobPart[]; size: number; was: Uint8Array } | null = null
            for (let step = 0; step < 60; step++) {
                const what = r.int(10)
                if (what < 5) {
                    const at = r.pick([r.int(model.length + 1), r.int(5) * PAGE, model.length, model.length + r.int(PAGE)])
                    const bytes = new Uint8Array(r.pick([1, 10, PAGE, r.int(2 * PAGE)])).fill(1 + r.int(250))
                    d.write(at, bytes, disk)
                    if (bytes.length > 0 && at + bytes.length > model.length) resize(at + bytes.length)
                    model.set(bytes, bytes.length > 0 ? at : 0)
                } else if (what < 7) {
                    const n = r.pick([0, r.int(model.length + 1), r.int(5) * PAGE])
                    d.resize(n)
                    resize(n)
                } else if (!frozen) {
                    frozen = { ...d.freeze(), was: model.slice() }
                } else {
                    // What was handed over is the content at that time, whatever was written since.
                    const stored = await store(frozen.parts)
                    expect(stored.size).toBe(frozen.size)
                    expect(same(disks.get(stored.id) as Uint8Array, frozen.was), `seed ${seed} step ${step}: frozen`).toBe(true)
                    if (what === 9) d.failed()
                    else {
                        d.settled(stored)
                        if (same(model, frozen.was) && d.unsaved === 0 && d.stored) expect(d.stored).toBe(stored)
                    }
                    frozen = null
                }
                expect(d.size).toBe(model.length)
                expect(same(all(d), model), `seed ${seed} step ${step}`).toBe(true)
                const from = r.int(model.length + 1)
                const to = from + r.int(2 * PAGE)
                expect(same(d.read(from, to, disk), model.subarray(from, to))).toBe(true)
            }
            expect(same(await contentOf(d), model)).toBe(true)
            const stored = await store(d.freeze().parts)
            d.settled(stored)
            expect(d.stored).toBe(stored)
            expect(d.unsaved).toBe(0)
        }
    })
})

// --- ObjectTree ------------------------------------------------------------------
const state = (text = '', mtime = 1): ObjectState => {
    const data = new FileData()
    data.write(0, new TextEncoder().encode(text), () => {})
    return { data, contentType: 'text/plain', metadata: {}, etag: `etag:${text}`, mtime }
}
const text = (file: FileNode | undefined): string | undefined => file && new TextDecoder().decode(file.data.read(0, file.data.size, () => {}))

function treeWith(keys: string[], bucket = 'photos'): ObjectTree {
    const tree = new ObjectTree()
    tree.addBucket(bucket, 1)
    for (const key of keys) tree.put(bucket, key, state(key.endsWith('/') ? '' : key))
    return tree
}
const dirty = (tree: ObjectTree) => [...tree.dirty].sort()

describe('ObjectTree: what is stored, as folders', () => {
    it('makes the folders its keys imply', () => {
        const tree = treeWith(['a.txt', 'docs/b/c.md', 'docs/d.md', 'empty/'])
        expect(tree.list('/')).toEqual(['photos'])
        expect(tree.list('/photos').sort()).toEqual(['a.txt', 'docs', 'empty'])
        expect(tree.list('/photos/docs').sort()).toEqual(['b', 'd.md'])
        expect(tree.list('/photos/empty')).toEqual([])
        expect(tree.dirty.size).toBe(0)
        expect(text(tree.objectAt('photos/docs/b/c.md'))).toBe('docs/b/c.md')
        expect(tree.objectAt('photos/empty/')?.name).toBe('')
        for (const id of ['photos', 'photos/docs', 'photos/docs/', 'photos/nope', 'other/a.txt']) expect(tree.objectAt(id), id).toBeUndefined()
        expect(tree.lookup('/')).toBeNull()
        expect(code(() => tree.lookup('/photos/nope'))).toBe('ENOENT')
        expect(code(() => tree.lookup('/photos/nope/x'))).toBe('ENOENT')
        expect(code(() => tree.lookup('/photos/a.txt/x'))).toBe('ENOTDIR')
        expect(code(() => tree.list('/photos/a.txt'))).toBe('ENOTDIR')
    })

    it("keeps keys that can't be paths out of the folder, but knows them", () => {
        const odd = ['../x', 'a//b', '/lead', 'back\\slash']
        const tree = treeWith([...odd, 'ok'])
        expect(tree.list('/photos')).toEqual(['ok'])
        expect([...tree.keys('photos')].sort()).toEqual([...odd, 'ok'].sort())
        tree.remove('photos', '../x')
        expect([...tree.keys('photos')]).not.toContain('../x')
        // A folder marker with data in it (S3 allows that) can't show as a folder and a file.
        tree.put('photos', 'dir/', state('data'))
        expect([...tree.keys('photos')]).toContain('dir/')
    })

    it('a key that is a file and a folder shows as the folder, and the file comes back when it goes', () => {
        for (const order of [['a', 'a/b'], ['a/b', 'a']]) {
            const tree = treeWith(order)
            expect(tree.list('/photos')).toEqual(['a'])
            expect(tree.list('/photos/a')).toEqual(['b'])
            expect(text(tree.objectAt('photos/a'))).toBe('a')
            expect([...tree.keys('photos')].sort()).toEqual(['a', 'a/b'])
            tree.remove('photos', 'a/b')
            expect(tree.lookup('/photos/a')?.kind).toBe('file')
            expect(text(tree.objectAt('photos/a'))).toBe('a')
        }
    })

    it('folders go with their last object, unless they have a marker', () => {
        const tree = treeWith(['a/b/c', 'kept/', 'kept/x'])
        tree.remove('photos', 'a/b/c')
        tree.remove('photos', 'kept/x')
        expect(tree.list('/photos')).toEqual(['kept'])
        tree.remove('photos', 'kept/')
        expect(tree.list('/photos')).toEqual([])
        tree.remove('photos', 'nope')
        tree.remove('nope', 'x')
    })

    it('put keeps the node of a file that is there, so open files follow it', () => {
        const tree = treeWith(['a'])
        const node = tree.objectAt('photos/a')
        tree.put('photos', 'a', state('new', 9))
        expect(tree.objectAt('photos/a')).toBe(node)
        expect(text(node)).toBe('new')
        expect(node?.mtime).toBe(9)
    })

    it('removeBucket forgets it and what was to be written there', () => {
        const tree = treeWith(['a'])
        tree.create('/photos/b', 2)
        const file = tree.objectAt('photos/a') as FileNode
        expect(tree.isAttached(file)).toBe(true)
        tree.removeBucket('photos')
        expect(tree.list('/')).toEqual([])
        expect(tree.dirty.size).toBe(0)
        expect(tree.isAttached(file)).toBe(false)
    })
})

describe('ObjectTree: changes through the vfs', () => {
    it('mkdir makes buckets at the top and marked folders below', () => {
        const tree = treeWith([])
        tree.mkdir('/new-bucket', 5)
        tree.mkdir('/new-bucket/dir', 6)
        expect(dirty(tree)).toEqual(['new-bucket', 'new-bucket/dir/'])
        const marker = tree.objectAt('new-bucket/dir/') as FileNode
        expect([marker.contentType, marker.data.size]).toEqual([MARKER_TYPE, 0])
        expect(code(() => tree.mkdir('/', 7))).toBe('EEXIST')
        expect(code(() => tree.mkdir('/photos', 7))).toBe('EEXIST')
        expect(code(() => tree.mkdir('/new-bucket/dir', 7))).toBe('EEXIST')
        expect(code(() => tree.mkdir('/Not A Bucket', 7))).toBe('EINVAL')
        expect(code(() => tree.mkdir('/photos/a/b', 7))).toBe('ENOENT')
        expect(code(() => tree.mkdir('/photos/back\\slash', 7))).toBe('EINVAL')
        expect(code(() => tree.mkdir(`/photos/${'n'.repeat(250)}/x`, 7))).toBe('ENOENT')
    })

    it('create makes an empty file with a type from its name', () => {
        const tree = treeWith(['f'])
        const file = tree.create('/photos/a.png', 5)
        expect([file.contentType, file.data.size, file.mtime, objectId(file)]).toEqual(['image/png', 0, 5, 'photos/a.png'])
        expect(dirty(tree)).toEqual(['photos/a.png'])
        expect(code(() => tree.create('/photos/a.png', 6))).toBe('EEXIST')
        expect(code(() => tree.create('/loose.txt', 6))).toBe('EPERM')
        expect(code(() => tree.create('/photos/f/x', 6))).toBe('ENOTDIR')
        expect(code(() => tree.create('/photos/no/x', 6))).toBe('ENOENT')
    })

    it('refuses paths longer than a key may be', () => {
        const tree = treeWith([])
        let dir = '/photos'
        for (let i = 0; i < 4; i++) tree.mkdir(dir += `/${'d'.repeat(250)}`, 1)
        expect(code(() => tree.mkdir(`${dir}/${'d'.repeat(30)}`, 1))).toBe('ENAMETOOLONG')
        expect(code(() => tree.create(`${dir}/${'é'.repeat(15)}`, 1))).toBe('ENAMETOOLONG')
        tree.create(`${dir}/${'f'.repeat(20)}`, 1)
        // A move is refused as a whole, before anything has moved.
        tree.mkdir('/photos/long-enough-to-matter', 1)
        const before = dirty(tree)
        expect(code(() => tree.rename(`/photos/${'d'.repeat(250)}`, `/photos/long-enough-to-matter/${'d'.repeat(250)}`, 2))).toBe('ENAMETOOLONG')
        expect(dirty(tree)).toEqual(before)
        expect(tree.list('/photos/long-enough-to-matter')).toEqual([])
    })

    it('a folder an app empties stays, with a marker', () => {
        const tree = treeWith(['a/b', 'c/d/e'])
        tree.unlink('/photos/a/b', 5)
        expect(tree.list('/photos/a')).toEqual([])
        expect(dirty(tree)).toEqual(['photos/a/', 'photos/a/b'])
        tree.rmdir('/photos/a', 6)
        expect(code(() => tree.lookup('/photos/a'))).toBe('ENOENT')
        expect(tree.objectAt('photos/a/')).toBeUndefined()
        expect(dirty(tree)).toContain('photos/a/')
        expect(code(() => tree.unlink('/photos/c', 7))).toBe('EISDIR')
        expect(code(() => tree.rmdir('/photos/c', 7))).toBe('ENOTEMPTY')
        expect(code(() => tree.rmdir('/photos/c/d/e', 7))).toBe('ENOTDIR')
        expect(code(() => tree.rmdir('/', 7))).toBe('EBUSY')
    })

    it('removes a bucket only when it is empty, what it cannot show included', () => {
        const tree = treeWith(['a'])
        expect(code(() => tree.rmdir('/photos', 2))).toBe('ENOTEMPTY')
        tree.put('photos', '../x', state('x'))
        tree.unlink('/photos/a', 3)
        expect(tree.list('/photos')).toEqual([])
        expect(code(() => tree.rmdir('/photos', 4))).toBe('ENOTEMPTY')
        tree.remove('photos', '../x')
        tree.rmdir('/photos', 5)
        expect(tree.list('/')).toEqual([])
        expect(dirty(tree)).toEqual(['photos', 'photos/a'])
    })

    it('renames files and whole folders, and knows where the index still has them', () => {
        const tree = treeWith(['a.txt', 'dir/', 'dir/x', 'dir/sub/y'])
        tree.addBucket('other', 1)
        const y = tree.objectAt('photos/dir/sub/y') as FileNode
        tree.rename('/photos/dir', '/other/moved', 5)
        expect(tree.list('/photos')).toEqual(['a.txt'])
        expect([...tree.keys('other')].sort()).toEqual(['moved/', 'moved/sub/y', 'moved/x'])
        expect(objectId(y)).toBe('other/moved/sub/y')
        expect(folderId(y.parent as FolderNode)).toBe('other/moved/sub/')
        expect([...y.from ?? []]).toEqual(['photos/dir/sub/y'])
        expect(dirty(tree)).toEqual([
            'other/moved/', 'other/moved/sub/y', 'other/moved/x', 'photos/dir/', 'photos/dir/sub/y', 'photos/dir/x'])
        // Moved on before the first move was stored: both old ids count.
        tree.rename('/other/moved/sub/y', '/photos/y', 6)
        expect([...y.from ?? []]).toEqual(['photos/dir/sub/y', 'other/moved/sub/y'])
        expect(tree.list('/other/moved/sub')).toEqual([])
        expect(tree.objectAt('other/moved/sub/')).toBeDefined()
    })

    it('renames onto a file, but never onto a folder, itself or a bucket', () => {
        const tree = treeWith(['a', 'b', 'dir/x'])
        const a = tree.objectAt('photos/a')
        tree.rename('/photos/a', '/photos/b', 5)
        expect(tree.objectAt('photos/b')).toBe(a)
        expect(tree.list('/photos').sort()).toEqual(['b', 'dir'])
        tree.rename('/photos/b', '/photos/b', 6)
        expect(code(() => tree.rename('/photos/b', '/photos/dir', 6))).toBe('EPERM')
        expect(code(() => tree.rename('/photos/dir', '/photos/b', 6))).toBe('ENOTDIR')
        expect(code(() => tree.rename('/photos/dir', '/photos/dir/in', 6))).toBe('EBUSY')
        expect(code(() => tree.rename('/photos', '/images', 6))).toBe('EPERM')
        expect(code(() => tree.rename('/photos/b', '/b', 6))).toBe('EPERM')
        expect(code(() => tree.rename('/photos/nope', '/photos/x', 6))).toBe('ENOENT')
        expect(code(() => tree.rename('/photos/b', '/photos/no/x', 6))).toBe('ENOENT')
        expect(code(() => tree.rename('/photos/b', '/photos/dir/x/y', 6))).toBe('ENOTDIR')
    })

    it('a renamed file gets the type of its new name only if its type was a guess', () => {
        const tree = treeWith([])
        const a = tree.create('/photos/a.txt', 1)
        const b = tree.create('/photos/b.txt', 1)
        b.contentType = 'application/x-mine'
        tree.rename('/photos/a.txt', '/photos/a.json', 2)
        tree.rename('/photos/b.txt', '/photos/b.json', 2)
        expect([a.contentType, b.contentType]).toEqual(['application/json', 'application/x-mine'])
    })

    it('changes to a file that is gone are not written anywhere', () => {
        const tree = treeWith(['a'])
        const file = tree.unlink('/photos/a', 2)
        tree.dirty.clear()
        tree.changed(file, 3)
        expect(tree.dirty.size).toBe(0)
    })
})

describe('ObjectTree: `dirty` covers every change', () => {
    // An index that is only told about the dirty ids must end up holding exactly what the tree shows.
    it('under random changes from both sides', () => {
        for (let seed = 1; seed <= 60; seed++) {
            const r = random(seed)
            const tree = new ObjectTree()
            const index = new Map<string, string>()
            const buckets = new Set<string>()
            const store = () => {
                for (const id of tree.dirty) {
                    const file = tree.objectAt(id)
                    if (file) { index.set(id, text(file) as string); file.from = undefined }
                    else if (id.includes('/')) index.delete(id)
                    else if (tree.buckets.has(id)) buckets.add(id)
                    else buckets.delete(id)
                }
                tree.dirty.clear()
            }
            const names = ['aa1', 'bb2', 'c', 'd']
            const path = (max = 4) => `/${Array.from({ length: 1 + r.int(max) }, (_, i) => i === 0 ? r.pick(['aa1', 'bb2']) : r.pick(names)).join('/')}`
            for (let step = 0; step < 150; step++) {
                const p = path()
                const now = step
                const change = r.int(9)
                code(() => {
                    if (change === 0) tree.mkdir(p, now)
                    else if (change <= 2) { const f = tree.create(p, now); f.data.write(0, new TextEncoder().encode(`${seed}.${step}`), () => {}); tree.changed(f, now) }
                    else if (change === 3) tree.unlink(p, now)
                    else if (change === 4) tree.rmdir(p, now)
                    else if (change <= 6) tree.rename(p, path(), now)
                    else {
                        // The storage API: the index changes first, once ours is stored.
                        store()
                        const [bucket, ...rest] = p.split('/').filter(Boolean)
                        const key = rest.join('/') + (r.int(4) === 0 && rest.length > 0 ? '/' : '')
                        if (!buckets.has(bucket) || key === '') return
                        if (change === 7) {
                            const value = key.endsWith('/') ? '' : `api ${step}`
                            index.set(`${bucket}/${key}`, value)
                            tree.put(bucket, key, state(value, now))
                        } else { index.delete(`${bucket}/${key}`); tree.remove(bucket, key) }
                    }
                })
                if (r.int(3) === 0) store()
                for (const f of [...tree.buckets.values()].flatMap(b => [...tree.objects(b)])) expect(tree.objectAt(objectId(f))).toBe(f)
            }
            store()
            const shown = new Map([...tree.buckets.keys()].flatMap(b => [...tree.keys(b)].map(k => [`${b}/${k}`, text(tree.objectAt(`${b}/${k}`))] as const)))
            expect([...shown].sort(), `seed ${seed}`).toEqual([...index].sort())
            expect([...tree.buckets.keys()].sort()).toEqual([...buckets].sort())
        }
    })
})
