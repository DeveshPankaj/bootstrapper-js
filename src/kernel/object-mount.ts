// Object Storage as a folder: a BrowserFS backend that initVFS mounts at /mnt/objects, with every
// bucket as a folder in it, so apps open and save objects like any other file.
//
// - Reading. The data stays on disk. The vfs API is synchronous and OPFS isn't, but a File from
//   OPFS can be read synchronously through a blob: URL (readDisk in vfs.ts, measured in
//   testing/scripts/spike-opfs-sync-read.mjs), only the bytes asked for. Getting the File takes an
//   asynchronous call, so files are opened ahead of time; a synchronous read of one that isn't
//   open yet fails with EAGAIN, and a 'vfs:changed' event follows once it is.
// - Writing. A change shows at once and is stored right after the running task: new data goes to
//   new blobs, then one index transaction covers every changed object, so a crash leaves the old
//   state or the new one. What couldn't be stored stays in memory, is tried again, and the user is told.
// - The storage API and this folder show the same thing: an API call first waits for changes made
//   here, and what it changes shows here before it resolves. Other tabs' changes come as events.
//
// Which files there are, and which bytes changed, is object-tree.ts.

import { ObjectStorageError, OBJECT_MOUNT, keySegments, newId } from './object-keys'
import {
  FileData, ObjectTree, TreeError, objectId,
  type DiskReader, type FileNode, type FolderNode, type Stored, type TreeNode,
} from './object-tree'
import type { ApiChange, BatchResult, ObjectRecord, StorageChange, StoreCore, StoreObserver } from './object-storage'

type FsError = Error & { code: string; errno: number }
type Bytes = Uint8Array & { toString(encoding?: string): string }
type Callback<T = void> = (error?: unknown, value?: T) => void

/** BrowserFS's FileFlag, the parts used here. */
type Flag = {
  getFlagString(): string
  isReadable(): boolean
  isWriteable(): boolean
  isTruncating(): boolean
  isAppendable(): boolean
  isExclusive(): boolean
  pathNotExistsAction(): number
}
const CREATE_FILE = 3
const FILE_TYPE = 0x8000
const FOLDER_TYPE = 0x4000

export type MountEnv = {
  // BrowserFS's own classes, so errors, stats and buffers are the ones the rest of the vfs uses.
  ApiError: new (errno: number, message?: string, path?: string) => FsError
  ErrorCode: Record<string, number | string>
  Stats: new (type: number, size: number, mode?: number, atime?: Date, mtime?: Date, ctime?: Date) => unknown
  Buffer: { from(data: ArrayBuffer | string, encodingOrOffset?: string | number, length?: number): Bytes }
  /** Reads bytes [from, to) of a file on disk into `out` at `at`, synchronously; throws if it can't. */
  readDisk(file: Blob, from: number, to: number, out: Uint8Array, at: number): void
  /** Bytes the browser would still let this site store. */
  room(): Promise<number>
  /** Folders that changed by other means than `fs` in this tab (vfs paths). */
  announce(folders: string[]): void
  notify(title: string, body: string): void
  /** Shows that something is going on in the background until `work` settles. */
  track(work: Promise<unknown>, label: string): void
  /** True while a change isn't on disk yet, so the page can ask before it closes. */
  holdPage(unsaved: boolean): void
}

export type ObjectMount = {
  /** For MountableFileSystem.mount(). */
  readonly backend: object
  /** Resolves once the folder shows what is stored (or couldn't be read). Never rejects. */
  readonly ready: Promise<void>
  readonly observer: StoreObserver
  /** Stores every change now; resolves when that's done or has failed. */
  flush(): Promise<void>
  /** True when everything is on disk. */
  idle(): boolean
  /** A file as a Blob that is read from disk on demand. `path` is relative to the mount. */
  openAsBlob(path: string, type?: string): Promise<Blob>
}

const MB = 1024 * 1024
const MAX_BUFFER = 0x7fffffff // the largest Buffer
const MAX_STRING = 0x1fffffe8 // the longest string V8 makes
const OPEN_AHEAD = 5000 // files opened at boot; others when their folder is listed
const OPEN_AT_ONCE = 16
const SMALL = 4 * MB // blobs up to this are written several at a time
const REWRITE_SLOW = 8 * MB // files from this size aren't stored again and again while they change
const BACKLOG = 64 * MB
const RETRY_MS = [5_000, 30_000, 120_000]
const SPINNER_AFTER_MS = 400
const ERRNO: Record<string, number> = { EAGAIN: 11, ENAMETOOLONG: 36 }

/** The disk couldn't be read: the file isn't open yet (EAGAIN), or its data is gone. */
class DiskError extends Error {
  constructor(readonly opening: boolean) { super(opening ? 'still opening' : 'unreadable') }
}

const split = (id: string): [bucket: string, key: string] => [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)]
const concerns = (ids: Set<string>, bucket: string): boolean => [...ids].some(id => id === bucket || id.startsWith(`${bucket}/`))

const isGone = (e: unknown): boolean =>
  e instanceof DiskError || ['NotFoundError', 'NotReadableError'].includes((e as { name?: string } | null)?.name ?? '')

export function createObjectMount(core: StoreCore, env: MountEnv): ObjectMount {
  const tree = new ObjectTree()
  let state: 'loading' | 'ready' | 'failed' = 'loading'
  const mountedAt = Date.now()

  // --- Errors ------------------------------------------------------------------
  function fsError(code: string, path: string, message?: string): FsError {
    const known = env.ErrorCode[code]
    const e = new env.ApiError(typeof known === 'number' ? known : env.ErrorCode.EIO as number, message, path)
    if (e.code !== code) {
      e.message = e.message.replace(e.code, code)
      e.code = code
      e.errno = ERRNO[code] ?? e.errno
    }
    return e
  }

  // Runs one file operation and reports its errors the way BrowserFS's other backends do.
  function run<T>(path: string, work: () => T): T {
    if (state === 'loading') throw fsError('EAGAIN', path, 'Object Storage is still loading')
    if (state === 'failed') throw fsError('EIO', path, "Object Storage couldn't be opened")
    try { return work() } catch (e) {
      if (e instanceof TreeError) throw fsError(e.code, e.path, e.message === e.code ? undefined : e.message)
      throw e
    }
  }

  // --- Files on disk ---------------------------------------------------------------
  const opening = new Map<Stored, Promise<void>>()
  const missing = new WeakSet<Stored>()
  const reopened = new WeakSet<Stored>() // opened again after a failed read, and not read since
  const queue: Stored[] = []

  function open(stored: Stored): Promise<void> {
    if (stored.file || missing.has(stored)) return Promise.resolve()
    let work = opening.get(stored)
    if (!work) {
      work = core.openBlob(stored.id)
        .then(file => { stored.file = file }, e => { if (isGone(e)) missing.add(stored) })
        .finally(() => { opening.delete(stored); pump() })
      opening.set(stored, work)
    }
    return work
  }

  function openSoon(stored: Stored | null): void {
    if (!stored || stored.file || missing.has(stored) || opening.has(stored)) return
    queue.push(stored)
    pump()
  }

  function pump(): void {
    while (opening.size < OPEN_AT_ONCE && queue.length > 0) void open(queue.shift() as Stored)
  }

  const disk: DiskReader = (stored, from, to, out, at) => {
    if (!stored.file) throw new DiskError(!missing.has(stored))
    try { env.readDisk(stored.file, from, to, out, at) } catch (_) { throw new DiskError(false) }
    reopened.delete(stored)
  }

  // For errors out of a synchronous read or write of a file's data.
  function diskFailure(file: FileNode, path: string, e: unknown): unknown {
    if (!(e instanceof DiskError)) return e
    const base = file.data.base as Stored
    if (e.opening) {
      void open(base).then(() => { if (tree.isAttached(file) && (base.file || missing.has(base))) announceObjects([objectId(file)]) })
      return fsError('EAGAIN', path, 'This file is still being opened, try again in a moment')
    }
    if (missing.has(base) || reopened.has(base) || !tree.isAttached(file)) return fsError('EIO', path, 'The data of this file is missing')
    // Another tab replaced or deleted it a moment ago, and its message is still on the way.
    void lookAgain(file).catch(() => { /* the next read reports it */ })
    return fsError('EAGAIN', path, 'This file has just changed, try again in a moment')
  }

  // After a file on disk couldn't be read: takes what the index says now. If that is the same
  // data, it is opened again, or counts as missing from now on.
  async function lookAgain(file: FileNode): Promise<void> {
    if (!tree.isAttached(file)) return
    const id = objectId(file)
    const { base } = file.data
    const [bucket, key] = split(id)
    await refresh(bucket, [key], true)
    if (!base || !tree.isAttached(file) || file.data.base !== base) return
    base.file = undefined
    reopened.add(base)
    await open(base)
    announceObjects([id])
  }

  const openData = async (file: FileNode): Promise<void> => {
    const base = file.data.base
    if (!base || file.data.size === 0) return
    await open(base)
    if (!base.file) throw new DiskError(false)
  }

  // --- Loading, and changes from outside -----------------------------------------
  /** Per index read under way: ids stored or changed since it began, so what it says about them may be old. */
  const guards = new Set<Set<string>>()
  // Called for what the storage API changes, and for what was stored. An object the API changes
  // while it is being stored isn't ours to store any more.
  const touched = (id: string): void => {
    for (const g of guards) g.add(id)
    if (busy.delete(id)) clashes.add(id)
  }

  /** Puts an object in the folder; returns its file on disk, or null for a key without a path. */
  function place(record: ObjectRecord, stored: Stored = { id: record.blob, size: record.size }): Stored | null {
    tree.put(record.bucket, record.key, {
      data: new FileData(stored), contentType: record.contentType, metadata: record.metadata, etag: record.etag, mtime: record.lastModified,
    })
    return keySegments(record.key) ? stored : null
  }

  // Reads objects of a bucket from the index again (all of them without `keys`). Files with changes
  // that aren't stored yet keep them, unless `force`.
  async function refresh(bucket: string, keys?: string[], force = false): Promise<void> {
    const changedMeanwhile = new Set<string>()
    const again: string[] = []
    guards.add(changedMeanwhile)
    try {
      const { bucket: info, records } = await core.read(bucket, keys)
      if (tree.buckets.has(bucket) !== (info !== null)) {
        if (tree.dirty.has(bucket)) return // made or deleted here: storing that sees the difference
        if (concerns(busy, bucket)) { clashes.add(bucket); return }
        if (concerns(changedMeanwhile, bucket) || (info && keys)) return refresh(bucket)
        if (info) tree.addBucket(bucket, info.createdAt)
        else tree.removeBucket(bucket)
        env.announce([OBJECT_MOUNT])
      }
      if (!info) return
      const found = new Map(records.map(r => [r.key, r]))
      const changed: string[] = []
      for (const key of new Set([...(keys ?? tree.keys(bucket)), ...found.keys()])) {
        const id = `${bucket}/${key}`
        if (busy.has(id)) { clashes.add(id); continue }
        if (changedMeanwhile.has(id)) { again.push(key); continue }
        const record = found.get(key)
        const known = tree.objectAt(id)
        if (record && known?.data.stored?.id === record.blob && known.etag === record.etag && known.mtime === record.lastModified) continue // as it was
        const base = known?.data.base
        if (tree.dirty.has(id) && (!force || (base && base.id === record?.blob))) continue
        if (record) openSoon(place(record))
        else tree.remove(bucket, key)
        changed.push(id)
      }
      announceObjects(changed)
    } finally { guards.delete(changedMeanwhile) }
    if (again.length > 0) await refresh(bucket, again, force)
  }

  function announceObjects(ids: string[]): void {
    const folders = new Set<string>()
    for (const id of ids) {
      const segments = keySegments(id)
      if (segments) folders.add([OBJECT_MOUNT, ...segments.slice(0, -1)].join('/'))
    }
    if (folders.size > 100) env.announce([...new Set(ids.map(id => `${OBJECT_MOUNT}/${id.slice(0, id.indexOf('/'))}`))])
    else if (folders.size > 0) env.announce([...folders])
  }

  const observer: StoreObserver = {
    async settle(every) {
      await ready
      for (let i = 0; state === 'ready' && i < 3 && due(every).length > 0; i++) await flush(every)
      if (running) await running
    },
    async changed({ bucket, puts = [], deletes = [], prefix, made, gone }: ApiChange) {
      if (state !== 'ready') return
      if (made) tree.addBucket(bucket, made.createdAt)
      if (prefix !== undefined) deletes = [...tree.keys(bucket)].filter(key => key.startsWith(prefix))
      const from = deletes.map(key => {
        const id = `${bucket}/${key}`
        const file = tree.objectAt(id)
        touched(id)
        tree.remove(bucket, key)
        return file
      })
      const opens: Promise<void>[] = []
      for (const [i, record] of puts.entries()) {
        const id = `${record.bucket}/${record.key}`
        const before = from[i]?.data
        touched(id)
        const stored = place(record, before?.base?.id === record.blob ? before.base : undefined)
        if (stored && opens.length < OPEN_AHEAD) opens.push(open(stored))
        else openSoon(stored)
        // What couldn't be stored before the move moves along, to be stored under the new name.
        const file = before && !before.stored ? tree.objectAt(id) : undefined
        if (file && before) { file.data = before; tree.changed(file, Date.now()); changed() }
      }
      if (gone) { touched(bucket); tree.removeBucket(bucket) }
      if (made || gone) env.announce([OBJECT_MOUNT])
      announceObjects([...deletes.map(k => `${bucket}/${k}`), ...puts.map(r => `${r.bucket}/${r.key}`)])
      if (deletes.length > 0 || gone) roomAgain()
      // The caller's promise waits for this, so the files can be read as soon as it resolves.
      await Promise.all(opens)
    },
    changedElsewhere(change: StorageChange) {
      void ready.then(() => {
        if (state !== 'ready') return
        return refresh(change.bucket, change.kind === 'objects' ? change.keys : undefined)
      }).catch(e => { console.warn('[object-mount] could not read a change made in another tab:', e) })
    },
    inUse() {
      const files = [...[...openFiles].map(f => f.file), ...[...tree.dirty, ...busy].map(id => tree.objectAt(id))]
      return new Set(files.flatMap(file => file?.data.base?.id ?? []))
    },
  }

  // --- Storing changes -------------------------------------------------------------
  type Put = {
    id: string
    file: FileNode
    data: FileData
    record: ObjectRecord
    /** The data to write first. Without it the record points at a blob that is stored already. */
    parts?: BlobPart[]
    blob?: { id: string; file: File }
    error?: unknown
  }

  const busy = new Set<string>() // being stored right now
  const clashes = new Set<string>() // changed by the API or another tab meanwhile: read again after the store
  const blocked = new Set<string>() // couldn't be stored; tried again at `retryAt`
  let retryAt = 0
  let failures = 0
  let failure: unknown
  let running: Promise<void> | null = null
  let scheduled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let room = Infinity

  const measure = (): void => { env.room().then(n => { room = n }, () => { room = Infinity }) }

  /** Something was deleted, so what didn't fit may fit now. */
  function roomAgain(): void {
    measure()
    if (blocked.size === 0) return
    retryAt = 0
    changed()
  }

  /** Call after every change made through the vfs. */
  function changed(): void {
    env.holdPage(true)
    if (scheduled) return
    scheduled = true
    // After the running task, so a create + write + rename is stored once, as it ended up.
    queueMicrotask(() => { scheduled = false; void flush(false) })
  }

  // The changes to store now. A large file that keeps changing waits between rewrites, since each
  // one writes all of it (`every` doesn't wait, and neither does a file that was moved).
  function due(every: boolean): string[] {
    const now = Date.now()
    if (blocked.size > 0 && now >= retryAt) blocked.clear()
    return [...tree.dirty].filter(id => {
      if (blocked.has(id)) return false
      const file = every ? undefined : tree.objectAt(id)
      if (!file || file.from) return true
      return file.data.notBefore <= now || file.data.unsaved >= Math.max(BACKLOG, file.data.size / 4)
    })
  }

  /** One run at a time. A call during a run waits for it, then stores what changed since. */
  function flush(every: boolean): Promise<void> {
    if (running) return running.then(() => flush(every))
    if (due(every).length === 0) { rest(); return Promise.resolve() }
    const work = store(every).catch(e => { console.error('[object-mount] storing changes failed:', e) })
    running = work.then(() => {
      running = null
      if (due(false).length > 0) changed()
      else rest()
    })
    const current = running
    setTimeout(() => { if (running === current) env.track(current, 'saving to Object Storage') }, SPINNER_AFTER_MS)
    return running
  }

  // Nothing to store now. Wakes up for whatever waits: a retry, or a large file's next turn.
  function rest(): void {
    clearTimeout(timer)
    if (idle()) { env.holdPage(false); return }
    let at = blocked.size > 0 ? retryAt : Infinity
    for (const id of tree.dirty) {
      const data = blocked.has(id) ? undefined : tree.objectAt(id)?.data
      if (data) at = Math.min(at, data.notBefore)
    }
    if (at !== Infinity) timer = setTimeout(() => { void flush(false) }, Math.max(50, at - Date.now()))
  }

  const idle = (): boolean => state !== 'ready' || (!running && !scheduled && tree.dirty.size === 0)

  // The old keys of moved files that aren't stored under their new ones. The index still has their
  // data there, so nothing may delete or replace it yet, nor what was moved onto those keys.
  function oldKeys(files: Iterable<FileNode>): Set<string> {
    const keys = new Set<string>()
    const all = new Set(files)
    for (const file of all) {
      for (const id of file.from ?? []) {
        keys.add(id)
        const other = tree.objectAt(id)
        if (other) all.add(other)
      }
    }
    return keys
  }

  // New data can include parts of the old, so the file on disk has to be open to store it.
  function closedBase(file: FileNode | undefined): Stored | null {
    const base = file && !file.data.stored ? file.data.base : null
    return base && !base.file && !missing.has(base) ? base : null
  }

  async function store(every: boolean): Promise<void> {
    const failed = new Map<string, unknown>()
    const lookAt: string[] = [] // ids and buckets where the index may differ from the tree
    let conflicts: Put[] = []
    let gained = 0
    try {
      await Promise.all(due(every).map(id => {
        const base = closedBase(tree.objectAt(id))
        return base ? open(base) : undefined
      }))
      await core.withWriteLock(async () => {
        const batch = collect(every)
        await write([...batch.puts.values()])
        ;({ conflicts, gained } = await commit(batch, failed, lookAt))
      })
    } catch (e) {
      for (const id of busy) if (!failed.has(id)) failed.set(id, e)
    }
    lookAt.push(...clashes)
    clashes.clear()
    for (const id of failed.keys()) if (!busy.has(id)) failed.delete(id)
    const ids = [...busy]
    busy.clear()
    ids.forEach(touched)
    block(failed)

    try {
      for (const id of new Set(lookAt)) {
        if (id.includes('/')) await refresh(split(id)[0], [split(id)[1]])
        else await refresh(id)
      }
      // The data under a change is gone. Usually another tab replaced or deleted the file; that stands.
      for (const { file, id, data } of conflicts) {
        if (!tree.isAttached(file) || file.data !== data) continue
        tree.dirty.add(id)
        await lookAgain(file)
        const there = tree.isAttached(file)
        if (there && file.data === data) block(failed.set(id, new Error("Part of its data couldn't be read from disk")))
        else env.notify(`${file.name} was ${there ? 'changed' : 'deleted'} in another tab`, "Your last change to it couldn't be saved.")
      }
    } catch (e) { console.warn('[object-mount] could not read the index again:', e) }
    report(failed)
    if (gained > MB) roomAgain()
    else measure()
  }

  type Batch = { puts: Map<string, Put>; deletes: string[]; make: { name: string; createdAt: number }[]; drop: string[]; started: number }

  // One look at the tree, in one go: what every changed object should be now.
  function collect(every: boolean): Batch {
    const batch: Batch = { puts: new Map(), deletes: [], make: [], drop: [], started: Date.now() }
    const ids = due(every)
    // Changed just now, and the file under it isn't open: the next run stores it.
    const later = ids.filter(id => closedBase(tree.objectAt(id)))
    const skip = later.length > 0 ? oldKeys(later.map(id => tree.objectAt(id) as FileNode)) : new Set<string>()
    for (const id of later) skip.add(id)
    for (const id of ids) {
      if (skip.has(id)) continue
      tree.dirty.delete(id)
      busy.add(id)
      const file = tree.objectAt(id)
      if (file) batch.puts.set(id, snapshot(id, file))
      else if (id.includes('/')) batch.deletes.push(id)
      else if (tree.buckets.has(id)) batch.make.push({ name: id, createdAt: tree.buckets.get(id)?.createdAt ?? batch.started })
      else batch.drop.push(id)
    }
    return batch
  }

  function snapshot(id: string, file: FileNode): Put {
    const { data } = file
    const [bucket, key] = split(id)
    const base = data.stored
    file.etag ||= newId()
    const put: Put = {
      id,
      file,
      data,
      record: {
        bucket, key, size: data.size, contentType: file.contentType, etag: file.etag, lastModified: file.mtime,
        metadata: file.metadata, blob: base?.id ?? '',
      },
    }
    if (!base) {
      try { put.parts = data.freeze().parts } catch (_) { put.error = new DiskError(false) }
    }
    return put
  }

  async function write(puts: Put[]): Promise<void> {
    const todo = puts.filter(p => p.parts)
    let empty: Promise<{ id: string; file: File }> | undefined
    const one = async (p: Put): Promise<void> => {
      try {
        // Folder markers and other empty files share one blob.
        const blob = p.record.size === 0 ? await (empty ??= core.writeBlob([])) : await core.writeBlob(p.parts as BlobPart[])
        p.blob = blob
        p.record.blob = blob.id
        if (blob.file.size !== p.record.size) throw new Error(`stored ${blob.file.size} of ${p.record.size} bytes`)
      } catch (e) { p.error = e }
    }
    const small = todo.filter(p => p.record.size <= SMALL)
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let p = small.shift(); p; p = small.shift()) await one(p)
    }))
    for (const p of todo) if (p.record.size > SMALL) await one(p)
  }

  // Puts the batch in the index, all of it in one transaction, except what couldn't be written and
  // the old keys that depend on it.
  async function commit(
    { puts, deletes, make, drop, started }: Batch, failed: Map<string, unknown>, lookAt: string[],
  ): Promise<{ conflicts: Put[]; gained: number }> {
    const held = oldKeys([...puts.values()].filter(p => p.error !== undefined).map(p => p.file))
    const good = [...puts.values()].filter(p => p.error === undefined && !held.has(p.id))
    const used = new Set<string>()
    let result: BatchResult | undefined
    try {
      result = await core.commit({
        puts: good.map(p => p.record),
        deletes: deletes.filter(id => !held.has(id)),
        moved: new Map(good.flatMap(p => p.file.from ? [[p.id, p.file.from]] : [])),
        make,
        drop,
      })
    } catch (e) {
      for (const p of good) p.error = e
      for (const id of [...deletes, ...make.map(m => m.name), ...drop]) failed.set(id, e)
    }
    if (result) {
      const lost = new Set(result.lost)
      for (const p of good) {
        if (lost.has(p.id)) { undo(p); continue }
        if (p.blob) used.add(p.blob.id)
        done(p, Date.now() - started)
      }
      for (const id of deletes) if (held.has(id)) failed.set(id, undefined)
      lookAt.push(...result.lost, ...result.unsure)
    }
    const conflicts: Put[] = []
    for (const p of puts.values()) {
      if (p.error === undefined && !held.has(p.id)) continue
      undo(p)
      if (isGone(p.error)) conflicts.push(p)
      else failed.set(p.id, p.error)
    }
    const unused = [...puts.values()].flatMap(p => p.blob && !used.has(p.blob.id) ? [p.blob.id] : [])
    await core.release(unused)
    return { conflicts, gained: result?.gained ?? 0 }
  }

  function done(p: Put, tookMs: number): void {
    const { file } = p
    if (p.blob) {
      p.data.settled({ id: p.blob.id, size: p.record.size, file: p.blob.file })
      if (p.record.size >= REWRITE_SLOW) p.data.notBefore = Date.now() + Math.min(20 * tookMs, 120_000)
    }
    // The index has it under this key now, which matters if it was moved again meanwhile.
    file.from = tree.isAttached(file) && objectId(file) !== p.id ? new Set([p.id]) : undefined
  }

  function undo(p: Put): void {
    if (!p.parts) return
    p.data.failed()
    if (p.file.data === p.data) p.file.etag = ''
    p.parts = undefined
  }

  // Keeps changes that couldn't be stored for a later try.
  function block(failed: Map<string, unknown>): void {
    if (failed.size === 0) return
    for (const id of failed.keys()) { tree.dirty.add(id); blocked.add(id) }
    retryAt = Date.now() + RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]
  }

  function report(failed: Map<string, unknown>): void {
    if (failed.size === 0) {
      if (blocked.size === 0) failures = 0
      return
    }
    failure = [...failed.values()].find(e => e !== undefined)
    failures++
    console.error('[object-mount] not stored:', [...failed.keys()], failure)
    if (failures > 1) return
    const names = [...failed].filter(([, e]) => e !== undefined).map(([id]) => id.split('/').filter(Boolean).pop() as string)
    const what = names.length === 1 ? names[0] : `${names.length} changes`
    env.notify(`${what} couldn't be saved to Object Storage`, `${reason(failure)} It's kept in memory and tried again; don't close this tab before it's saved.`)
  }

  const isQuota = (e: unknown): boolean => e instanceof ObjectStorageError && e.code === 'QuotaExceeded'
  const reason = (e: unknown): string => isQuota(e) ? 'There is not enough storage space.' : `${(e as Error | undefined)?.message ?? 'Unknown error'}.`

  // For callbacks of asynchronous writes: resolves once this file is on disk, rejects if it couldn't be stored.
  async function saved(file: FileNode, path: string): Promise<void> {
    const waiting = (): boolean => tree.isAttached(file) && tree.dirty.has(objectId(file))
    for (let i = 0; i < 3 && (i === 0 || waiting()); i++) await flush(true)
    if (waiting() && blocked.has(objectId(file))) throw fsError(isQuota(failure) ? 'ENOSPC' : 'EIO', path, reason(failure))
  }

  // --- Open files --------------------------------------------------------------------
  const openFiles = new Set<OpenFile>()

  function readInto(file: FileNode, path: string, from: number, to: number, out: Uint8Array, at: number): void {
    try { file.data.readInto(from, to, out, at, disk) } catch (e) { throw diskFailure(file, path, e) }
  }

  function writeAt(file: FileNode, path: string, at: number, bytes: Uint8Array): void {
    const size = Math.max(file.data.size, at + bytes.length)
    // Storing the change writes the whole file next to its old version.
    if (size > room) throw fsError('ENOSPC', path, 'There is not enough storage space')
    try { file.data.write(at, bytes, disk) } catch (e) { throw diskFailure(file, path, e) }
    tree.changed(file, Date.now())
    changed()
  }

  function resize(file: FileNode, path: string, size: number): void {
    if (size > file.data.size && size > room) throw fsError('ENOSPC', path, 'There is not enough storage space')
    file.data.resize(size)
    tree.changed(file, Date.now())
    changed()
  }

  async function bytesOf(file: FileNode, path: string, from: number, to: number): Promise<ArrayBuffer> {
    for (let again = false; ; again = true) {
      try {
        await openData(file)
        return await new Blob(file.data.parts(from, to)).arrayBuffer()
      } catch (e) {
        if (!isGone(e)) throw e
        if (again) throw fsError('EIO', path, 'The data of this file is missing')
        await lookAgain(file)
      }
    }
  }

  const statOf = (node: TreeNode | null): unknown => {
    const time = new Date(node?.mtime ?? mountedAt)
    return node?.kind === 'file'
      ? new env.Stats(FILE_TYPE, node.data.size, undefined, time, time, time)
      : new env.Stats(FOLDER_TYPE, 4096, undefined, time, time, time)
  }

  // A file descriptor works on the file itself, as in POSIX: others see what it writes at once, and
  // it survives a rename or a delete.
  class OpenFile {
    private pos = 0
    private wrote = false
    constructor(readonly file: FileNode, private readonly flag: Flag, private readonly path: string) { openFiles.add(this) }

    getPos(): number { return this.flag.isAppendable() ? this.file.data.size : this.pos }

    statSync(): unknown { return statOf(this.file) }
    stat(cb: Callback<unknown>): void { later(() => this.statSync(), cb) }

    private range(length: number, position: number | null | undefined): [number, number] {
      if (!this.flag.isReadable()) throw fsError('EPERM', this.path, 'File not opened with a readable mode.')
      const from = position ?? this.getPos()
      const to = Math.max(from, Math.min(from + length, this.file.data.size))
      this.pos = to
      return [from, to]
    }
    readSync(buffer: Uint8Array, offset: number, length: number, position?: number | null): number {
      const [from, to] = this.range(Math.min(length, buffer.length - offset), position)
      readInto(this.file, this.path, from, to, buffer, offset)
      return to - from
    }
    read(buffer: Uint8Array, offset: number, length: number, position: number | null, cb: (e?: unknown, n?: number, b?: Uint8Array) => void): void {
      let from = 0
      let to = 0
      try { [from, to] = this.range(Math.min(length, buffer.length - offset), position) } catch (e) { queueMicrotask(() => cb(e)); return }
      later(async () => {
        buffer.set(new Uint8Array(await bytesOf(this.file, this.path, from, to)), offset)
        return to - from
      }, (e, n) => cb(e, n, buffer))
    }

    writeSync(buffer: Uint8Array, offset: number, length: number, position?: number | null): number {
      if (!this.flag.isWriteable()) throw fsError('EPERM', this.path, 'File not opened with a writeable mode.')
      const at = position ?? this.getPos()
      const bytes = buffer.subarray(offset, offset + length)
      writeAt(this.file, this.path, at, bytes)
      this.wrote = true
      this.pos = at + bytes.length
      return bytes.length
    }
    // Writes at once when it can, so calls that don't wait for each other keep their order.
    write(buffer: Uint8Array, offset: number, length: number, position: number | null, cb: (e?: unknown, n?: number, b?: Uint8Array) => void): void {
      let written: number | undefined
      try { written = this.writeSync(buffer, offset, length, position) } catch (e) {
        if ((e as FsError).code !== 'EAGAIN') { queueMicrotask(() => cb(e)); return }
      }
      later(async () => {
        if (written !== undefined) return written
        await openData(this.file)
        return this.writeSync(buffer, offset, length, position)
      }, (e, n) => cb(e, n, buffer))
    }

    truncateSync(length: number): void {
      if (!this.flag.isWriteable()) throw fsError('EPERM', this.path, 'File not opened with a writeable mode.')
      resize(this.file, this.path, length)
      this.wrote = true
    }
    truncate(length: number, cb: Callback): void {
      try { this.truncateSync(length) } catch (e) { queueMicrotask(() => cb(e)); return }
      later(() => undefined, cb)
    }

    syncSync(): void { /* stored right after this task */ }
    sync(cb: Callback): void { later(() => saved(this.file, this.path), cb) }
    datasyncSync(): void { this.syncSync() }
    datasync(cb: Callback): void { this.sync(cb) }

    closeSync(): void {
      // The data of a deleted file goes with its last descriptor.
      if (openFiles.delete(this) && !tree.isAttached(this.file)) void core.release()
    }
    close(cb: Callback): void {
      this.closeSync()
      later(() => this.wrote ? saved(this.file, this.path) : undefined, cb)
    }

    chownSync(): void { throw fsError('ENOTSUP', this.path) }
    chmodSync(): void { throw fsError('ENOTSUP', this.path) }
    utimesSync(): void { throw fsError('ENOTSUP', this.path) }
    chown(_uid: number, _gid: number, cb: Callback): void { later(() => this.chownSync(), cb) }
    chmod(_mode: number, cb: Callback): void { later(() => this.chmodSync(), cb) }
    utimes(_atime: Date, _mtime: Date, cb: Callback): void { later(() => this.utimesSync(), cb) }
  }

  // --- The backend -------------------------------------------------------------------
  // `path` is relative to the mount and normalized; MountableFileSystem puts the full path in errors.

  // Asynchronous calls wait for the folder to load and for files to open, and after a write they
  // call back once it is on disk.
  function later<T>(work: () => T | Promise<T>, cb: Callback<T>): void {
    ready.then(work).then(value => { queueMicrotask(() => cb(null, value)) }, e => { queueMicrotask(() => cb(e)) })
  }

  const find = (path: string): TreeNode | null | undefined => {
    try { return tree.lookup(path) } catch (e) {
      if (e instanceof TreeError && e.code === 'ENOENT') return undefined
      throw e
    }
  }

  function openAt(path: string, flag: Flag): OpenFile {
    return run(path, () => {
      const there = find(path)
      if (there === null || there?.kind === 'folder') throw fsError('EISDIR', path)
      if (there && flag.isExclusive()) throw fsError('EEXIST', path)
      if (!there && flag.pathNotExistsAction() !== CREATE_FILE) throw fsError('ENOENT', path)
      const file = there ?? tree.create(path, Date.now())
      if (!there) changed()
      else if (flag.isTruncating()) resize(file, path, 0)
      return new OpenFile(file, flag, OBJECT_MOUNT + path)
    })
  }

  function readable(path: string, flag: Flag, encoding: string | null): FileNode {
    const open = openAt(path, flag)
    open.closeSync()
    const { size } = open.file.data
    if (size > MAX_BUFFER) throw fsError('EFBIG', path, 'This file is too large to load at once (over 2 GB)')
    if (encoding !== null && size > MAX_STRING) throw fsError('EFBIG', path, 'This file is too large to load as text (over 512 MB)')
    return open.file
  }

  function decode(bytes: ArrayBuffer, encoding: string | null): unknown {
    if (encoding === null) return env.Buffer.from(bytes)
    if (/^utf-?8$/i.test(encoding)) return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
    return env.Buffer.from(bytes).toString(encoding)
  }

  function encode(data: unknown, encoding: string | null): Uint8Array {
    if (typeof data === 'string') {
      return !encoding || /^utf-?8$/i.test(encoding) ? new TextEncoder().encode(data) : env.Buffer.from(data, encoding)
    }
    if (data instanceof Uint8Array) return data
    // Apps run in frames of their own, so these can come from another realm.
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer)
    throw new TypeError('The data to write must be a string or a buffer')
  }

  // writeFile and appendFile, up to storing it. Checks come first: an open for writing empties the file.
  function put(path: string, data: unknown, encoding: string | null, flag: Flag): FileNode {
    const bytes = encode(data, encoding)
    if (bytes.length > room) throw fsError('ENOSPC', path, 'There is not enough storage space')
    const open = openAt(path, flag)
    try { if (bytes.length > 0) writeAt(open.file, path, flag.isAppendable() ? open.file.data.size : 0, bytes) } finally { open.closeSync() }
    return open.file
  }

  const unsupported = (path: string) => (): never => { throw fsError('ENOTSUP', path) }

  const backend = {
    getName: () => 'ObjectStorage',
    isReadOnly: () => false,
    supportsProps: () => false,
    supportsSynch: () => true,
    supportsLinks: () => false,
    diskSpace: (_path: string, cb: (total: number, free: number) => void) => cb(0, 0),

    existsSync(path: string): boolean {
      try { return path === '/' || tree.lookup(path) !== undefined } catch (_) { return false }
    },
    statSync(path: string): unknown {
      if (path === '/') return statOf(null)
      return run(path, () => {
        const node = tree.lookup(path)
        if (node?.kind === 'file') openSoon(node.data.base)
        return statOf(node)
      })
    },
    readdirSync(path: string): string[] {
      if (path === '/' && state !== 'ready') return []
      return run(path, () => {
        const list = tree.list(path)
        const node = tree.lookup(path) as FolderNode | null
        for (const child of node?.children.values() ?? []) if (child.kind === 'file') openSoon(child.data.base)
        return list
      })
    },
    mkdirSync(path: string): void { run(path, () => { tree.mkdir(path, Date.now()); changed() }) },
    rmdirSync(path: string): void { run(path, () => { tree.rmdir(path, Date.now()); changed() }) },
    unlinkSync(path: string): void { run(path, () => { tree.unlink(path, Date.now()); changed() }) },
    renameSync(from: string, to: string): void { run(from, () => { tree.rename(from, to, Date.now()); changed() }) },
    openSync(path: string, flag: Flag): OpenFile { return openAt(path, flag) },
    truncateSync(path: string, length: number): void {
      run(path, () => {
        const node = tree.lookup(path)
        if (node?.kind !== 'file') throw fsError('EISDIR', path)
        resize(node, path, length)
      })
    },
    readFileSync(path: string, encoding: string | null, flag: Flag): unknown {
      const file = readable(path, flag, encoding)
      const out = new Uint8Array(file.data.size)
      readInto(file, path, 0, out.length, out, 0)
      return decode(out.buffer, encoding)
    },
    writeFileSync(path: string, data: unknown, encoding: string | null, flag: Flag): void { put(path, data, encoding, flag) },
    appendFileSync(path: string, data: unknown, encoding: string | null, flag: Flag): void { put(path, data, encoding, flag) },
    realpathSync(path: string): string {
      if (path !== '/') run(path, () => tree.lookup(path))
      return path
    },
    readlinkSync: (path: string) => unsupported(path)(),
    chmodSync: (path: string) => unsupported(path)(),
    chownSync: (path: string) => unsupported(path)(),
    utimesSync: (path: string) => unsupported(path)(),

    exists(path: string, cb: (exists: boolean) => void): void { later(() => backend.existsSync(path), (_e, there) => cb(there === true)) },
    stat(path: string, _isLstat: boolean, cb: Callback<unknown>): void { later(() => backend.statSync(path), cb) },
    readdir(path: string, cb: Callback<string[]>): void { later(() => backend.readdirSync(path), cb) },
    mkdir(path: string, _mode: number, cb: Callback): void { later(() => { backend.mkdirSync(path); return flush(true) }, cb) },
    rmdir(path: string, cb: Callback): void { later(() => { backend.rmdirSync(path); return flush(true) }, cb) },
    unlink(path: string, cb: Callback): void { later(() => { backend.unlinkSync(path); return flush(true) }, cb) },
    rename(from: string, to: string, cb: Callback): void { later(() => { backend.renameSync(from, to); return flush(true) }, cb) },
    open(path: string, flag: Flag, _mode: number, cb: Callback<OpenFile>): void {
      later(async () => {
        const file = openAt(path, flag)
        await openData(file.file).catch(() => { /* reading it reports that */ })
        return file
      }, cb)
    },
    truncate(path: string, length: number, cb: Callback): void {
      later(() => {
        backend.truncateSync(path, length)
        return saved(tree.lookup(path) as FileNode, path)
      }, cb)
    },
    readFile(path: string, encoding: string | null, flag: Flag, cb: Callback<unknown>): void {
      later(async () => {
        const file = readable(path, flag, encoding)
        return decode(await bytesOf(file, path, 0, file.data.size), encoding)
      }, cb)
    },
    writeFile(path: string, data: unknown, encoding: string | null, flag: Flag, _mode: number, cb: Callback): void {
      later(() => saved(put(path, data, encoding, flag), path), cb)
    },
    appendFile(path: string, data: unknown, encoding: string | null, flag: Flag, _mode: number, cb: Callback): void {
      later(async () => {
        const there = find(path)
        if (there?.kind === 'file') await openData(there)
        await saved(put(path, data, encoding, flag), path)
      }, cb)
    },
    realpath(path: string, _cache: unknown, cb: Callback<string>): void { later(() => backend.realpathSync(path), cb) },
    readlink(path: string, cb: Callback<string>): void { later(unsupported(path), cb) },
    chmod(path: string, _isLchmod: boolean, _mode: number, cb: Callback): void { later(unsupported(path), cb) },
    chown(path: string, _isLchown: boolean, _uid: number, _gid: number, cb: Callback): void { later(unsupported(path), cb) },
    utimes(path: string, _atime: Date, _mtime: Date, cb: Callback): void { later(unsupported(path), cb) },
  }

  async function openAsBlob(path: string, type?: string): Promise<Blob> {
    await ready
    const node = run(path, () => tree.lookup(path))
    if (node?.kind !== 'file') throw fsError('EISDIR', path)
    for (let again = false; ; again = true) {
      try {
        await openData(node)
        return new File(node.data.parts(), node.name, { type: type ?? node.contentType, lastModified: node.mtime })
      } catch (e) {
        if (!isGone(e)) throw e
        if (again) throw fsError('EIO', path, 'The data of this file is missing')
        await lookAgain(node)
      }
    }
  }

  // --- Start ---------------------------------------------------------------------------
  const ready: Promise<void> = (async () => {
    try {
      const { buckets, records } = await core.load()
      for (const b of buckets) tree.addBucket(b.name, b.createdAt)
      for (const r of records) place(r)
      state = 'ready'
      if (buckets.length > 0) env.announce([OBJECT_MOUNT])
      for (const r of [...records].sort((a, b) => b.lastModified - a.lastModified).slice(0, OPEN_AHEAD)) {
        openSoon(tree.objectAt(`${r.bucket}/${r.key}`)?.data.base ?? null)
      }
      if (records.length > 0) measure()
    } catch (e) {
      state = 'failed'
      console.error('[object-mount] Object Storage could not be read:', e)
    }
  })()

  return { backend, ready, observer, flush: () => flush(true), idle, openAsBlob }
}
