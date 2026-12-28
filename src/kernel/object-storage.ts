// Object Storage: an S3-like store for files too big for the rest of the vfs.
//
// The vfs keeps every file in memory (BrowserFS AsyncMirror over IndexedDB), so it can't hold
// gigabytes. Objects here live on disk in the origin private file system (OPFS) and are read
// as disk-backed Files, never loaded whole. The service has S3's model: buckets hold objects
// named by flat keys, and "folders" are only key prefixes. object-mount.ts shows the same objects
// as files under /mnt/objects.
//
// - Data: OPFS `object-storage/blobs/<2 hex>/<32 hex id>`. Blobs never change once written: a put
//   writes a new blob, and copies share one.
// - Index: IndexedDB `wos-object-storage`. `buckets` (counters for usage) and `objects`
//   (key [bucket, key], index `byBlob` for reference counts). Moves and renames are index edits.
// - A blob is removed when its last object goes; `gc()` removes orphans a crash left behind.
//   Writers hold a shared Web Lock while a blob exists without an object, and gc an exclusive one.
// - Changes are announced to `subscribe()` listeners in this tab and others (BroadcastChannel).
//
// Created once by the kernel (initVFS): apps reach `api` through `platform.host.getObjectStorage()`,
// and `core` is the mount's.
// Apps are trusted (threat model 2026-12-13), and sandboxed frames have no storage at all.

import {
  assertBucketName, assertKey, assertPrefix, contentTypeFor, isValidBucketName, isValidKey,
  ListingBuilder, locateObject, newId, ObjectStorageError, objectPath, rebaseKey, successor,
  type Listing, type ListOptions,
} from './object-keys'

export { ObjectStorageError } from './object-keys'
export type { Listing, ListOptions, ObjectStorageErrorCode } from './object-keys'

export type ObjectInfo = {
  bucket: string
  key: string
  size: number
  contentType: string
  /** Changes with every put; copies keep it. Random, not an MD5 of the data. */
  etag: string
  lastModified: number
  metadata: Record<string, string>
}

export type StoredObject = ObjectInfo & {
  /** The data, read from disk on demand. Valid while the object exists. */
  body: File
}

export type BucketInfo = { name: string; createdAt: number; objects: number; bytes: number }

export type PutBody = Blob | ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array>

export type PutOptions = {
  /** Defaults to the body's type, else a guess from the key's extension. */
  contentType?: string
  /** User metadata, strings only, at most 2 KB in all (S3's limit). */
  metadata?: Record<string, string>
  /** '*' refuses to replace an existing object (S3's If-None-Match): PreconditionFailed. */
  ifNoneMatch?: '*'
  onProgress?: (written: number, total: number | undefined) => void
  signal?: AbortSignal
}

export type CopyOptions = {
  /** '*' refuses to replace an existing object: PreconditionFailed (with `conflicts` for prefixes). */
  ifNoneMatch?: '*'
  /** Replaces the metadata (single objects only). */
  metadata?: Record<string, string>
  contentType?: string
}

export type StorageChange =
  | { kind: 'bucket'; action: 'create' | 'delete'; bucket: string }
  /** `keys` is left out when many keys changed at once. */
  | { kind: 'objects'; action: 'put' | 'delete'; bucket: string; keys?: string[] }

export type StorageUsage = {
  buckets: number
  objects: number
  /** Sum of the objects' sizes (copies count again). */
  bytes: number
  /** What the browser reports for the origin private file system, when it does (Chromium). */
  disk?: number
}

export type PrefixResult = { count: number; bytes: number }

export type ObjectStorageApi = Readonly<{
  isSupported(): boolean
  listBuckets(): Promise<BucketInfo[]>
  createBucket(name: string): Promise<BucketInfo>
  headBucket(name: string): Promise<BucketInfo>
  deleteBucket(name: string, opts?: { force?: boolean }): Promise<void>
  putObject(bucket: string, key: string, body: PutBody, opts?: PutOptions): Promise<ObjectInfo>
  getObject(bucket: string, key: string): Promise<StoredObject>
  headObject(bucket: string, key: string): Promise<ObjectInfo>
  deleteObject(bucket: string, key: string): Promise<{ deleted: boolean }>
  deleteObjects(bucket: string, keys: string[]): Promise<{ deleted: string[] }>
  copyObject(srcBucket: string, srcKey: string, dstBucket: string, dstKey: string, opts?: CopyOptions): Promise<ObjectInfo>
  listObjects(bucket: string, opts?: ListOptions): Promise<Listing<ObjectInfo>>
  // Not in S3: index-only operations.
  moveObject(srcBucket: string, srcKey: string, dstBucket: string, dstKey: string, opts?: CopyOptions): Promise<ObjectInfo>
  copyPrefix(srcBucket: string, srcPrefix: string, dstBucket: string, dstPrefix: string, opts?: CopyOptions): Promise<PrefixResult>
  movePrefix(srcBucket: string, srcPrefix: string, dstBucket: string, dstPrefix: string, opts?: CopyOptions): Promise<PrefixResult>
  deletePrefix(bucket: string, prefix: string): Promise<PrefixResult>
  usage(): Promise<StorageUsage>
  /** The object's file in the vfs (without a key: the bucket's folder), or null when its key can't be a path. */
  pathOf(bucket: string, key?: string): string | null
  /** The bucket and key of a vfs path under /mnt/objects (the folder itself: bucket ''), or null. */
  locate(path: string): { bucket: string; key: string } | null
  subscribe(listener: (change: StorageChange) => void): () => void
  /** Removes blobs no object refers to (left by a crash mid-upload). Runs by itself after first use. */
  gc(opts?: { minAgeMs?: number }): Promise<{ removed: number }>
}>

export type ObjectRecord = ObjectInfo & { blob: string }

// --- For the mount (object-mount.ts) -------------------------------------------
// Ids are "bucket/key".

/** Changes made through the folder, stored in one transaction. */
export type Batch = {
  puts: ObjectRecord[]
  deletes: string[]
  /** New id → old ids of files that moved. */
  moved: Map<string, Iterable<string>>
  make: { name: string; createdAt: number }[]
  /** Buckets to delete, if they are empty. */
  drop: string[]
}

export type BatchResult = {
  /** Ids left as they were: another tab deleted the bucket, or the data of a file that only moved here (then its old ids stay too). */
  lost: string[]
  /** Buckets that are not what the batch took them for (made, filled or deleted by another tab). */
  unsure: string[]
  /** Bytes freed, less the bytes written. */
  gained: number
}

/** What a call of the API changed. */
export type ApiChange = {
  bucket: string
  puts?: ObjectRecord[]
  /** Keys of `bucket` that are gone (applied before the puts). A move has both, in the same order. */
  deletes?: string[]
  /** Everything that starts with this is gone. */
  prefix?: string
  made?: BucketInfo
  gone?: boolean
}

export type StoreObserver = {
  /** Resolves when changes made through the folder are stored (or can't be). Without `every`, large files that are still being written can wait. */
  settle(every: boolean): Promise<void>
  /** Called after the API stored a change in this tab, before it deletes data nobody refers to any more. */
  changed(change: ApiChange): Promise<void>
  changedElsewhere(change: StorageChange): void
  /** Blobs that open files and unsaved changes read from: kept even when no object refers to them. */
  inUse(): Set<string>
}

export type StoreCore = {
  load(): Promise<{ buckets: BucketInfo[]; records: ObjectRecord[] }>
  /** Objects of a bucket (all without `keys`). `bucket` is null when there is no such bucket. */
  read(bucket: string, keys?: string[]): Promise<{ bucket: BucketInfo | null; records: ObjectRecord[] }>
  openBlob(id: string): Promise<File>
  /** Held while a blob exists that no object refers to yet, so no tab collects it. */
  withWriteLock<T>(work: () => Promise<T>): Promise<T>
  /** Stores data as a new blob, to be committed or released. */
  writeBlob(parts: BlobPart[]): Promise<{ id: string; file: File }>
  commit(batch: Batch): Promise<BatchResult>
  /** Deletes the blobs no object refers to (new ones given here, and replaced ones) that aren't in use any more. Never rejects. */
  release(blobs?: string[]): Promise<void>
  observe(observer: StoreObserver): void
}

const DB_NAME = 'wos-object-storage'
const DB_VERSION = 1
const CHANNEL = 'wos-object-storage'
const LOCK = 'wos-object-storage'
const ROOT_DIR = 'object-storage'
const BLOB_DIR = 'blobs'
const BLOB_ID_RE = /^[0-9a-f]{32}$/
const SHARD_RE = /^[0-9a-f]{2}$/
const WRITE_SLICE = 8 * 1024 * 1024
const ORPHAN_AGE_MS = 10 * 60 * 1000
const SWAP_AGE_MS = 24 * 60 * 60 * 1000
const GC_DELAY_MS = 60 * 1000
const MAX_METADATA_BYTES = 2048
const MAX_EVENT_KEYS = 1000
const CONTROL_RE = /[\u0000-\u001f\u007f]/

const err = (code: ObjectStorageError['code'], message: string, conflicts?: string[]) =>
  new ObjectStorageError(code, message, conflicts)
const noSuchBucket = (name: string) => err('NoSuchBucket', `There is no bucket named ${name}`)
const noSuchKey = (key: string) => err('NoSuchKey', `There is no object ${key}`)

function mapError(e: unknown): unknown {
  if (e instanceof ObjectStorageError) return e
  const name = (e as { name?: string } | null)?.name
  if (name === 'QuotaExceededError') return err('QuotaExceeded', 'There is not enough storage space for this')
  if (name === 'AbortError') return err('Aborted', 'Cancelled')
  return e
}

const baseName = (key: string): string => key.slice(key.lastIndexOf('/') + 1)

function checkMetadata(meta: unknown): Record<string, string> {
  if (meta === undefined || meta === null) return {}
  if (typeof meta !== 'object' || Array.isArray(meta)) throw err('InvalidArgument', 'Metadata must be an object of strings')
  const out: Record<string, string> = {}
  let size = 0
  for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
    if (typeof v !== 'string' || !k || CONTROL_RE.test(k) || k === '__proto__') {
      throw err('InvalidArgument', 'Metadata must be an object of strings')
    }
    size += k.length + v.length
    out[k] = v
  }
  if (size > MAX_METADATA_BYTES) throw err('InvalidArgument', 'Metadata is limited to 2 KB')
  return out
}

const cleanType = (t: unknown): string | null =>
  typeof t === 'string' && t.length > 0 && t.length <= 255 && t.includes('/') && !CONTROL_RE.test(t) ? t : null

const info = (r: ObjectRecord): ObjectInfo => ({
  bucket: r.bucket,
  key: r.key,
  size: r.size,
  contentType: r.contentType,
  etag: r.etag,
  lastModified: r.lastModified,
  metadata: { ...r.metadata },
})

const bucketInfo = (b: BucketInfo): BucketInfo => ({ name: b.name, createdAt: b.createdAt, objects: b.objects, bytes: b.bytes })

// --- IndexedDB helpers -------------------------------------------------------
// Only IndexedDB requests are awaited inside a transaction: anything else would let it commit.
const req = <T>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result)
  r.onerror = () => reject(r.error)
})

const bucketRange = (bucket: string, lower: string, upper: string | null): IDBKeyRange =>
  IDBKeyRange.bound([bucket, lower], upper === null ? [bucket, []] : [bucket, upper], false, true)

const prefixRange = (bucket: string, prefix: string): IDBKeyRange => bucketRange(bucket, prefix, successor(prefix))

async function readAll(store: IDBObjectStore, range: IDBKeyRange): Promise<ObjectRecord[]> {
  return (await req(store.getAll(range))) as ObjectRecord[]
}

// Blob ids among `blobs` that no object refers to any more (call after the deletes and puts).
async function unreferenced(objects: IDBObjectStore, blobs: Iterable<string>): Promise<string[]> {
  const index = objects.index('byBlob')
  const ids = [...new Set(blobs)]
  const uses = await Promise.all(ids.map(id => req(index.count(id))))
  return ids.filter((_, i) => uses[i] === 0)
}

const objectId = (r: { bucket: string; key: string }): string => `${r.bucket}/${r.key}`
const primaryKey = (id: string): [string, string] => [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)]
const total = (records: Iterable<{ size: number }>): number => { let n = 0; for (const r of records) n += r.size; return n }

// --- The service -------------------------------------------------------------
export function createObjectStorage(): { api: ObjectStorageApi; core: StoreCore } {
  let dbPromise: Promise<IDBDatabase> | null = null
  let dirPromise: Promise<FileSystemDirectoryHandle> | null = null
  const shardDirs = new Map<string, FileSystemDirectoryHandle>()
  const listeners = new Set<(change: StorageChange) => void>()
  // Blobs no object refers to, which gc must leave alone: being written, and replaced but maybe
  // still in use (release).
  const pending = new Set<string>()
  const replaced = new Set<string>()
  let channel: BroadcastChannel | null = null
  let gcScheduled = false
  let observer: StoreObserver | null = null

  const isSupported = (): boolean => {
    try {
      return typeof indexedDB !== 'undefined'
        && typeof navigator !== 'undefined'
        && typeof navigator.storage?.getDirectory === 'function'
        && typeof FileSystemFileHandle !== 'undefined'
        && typeof FileSystemFileHandle.prototype.createWritable === 'function'
    } catch (_) { return false }
  }

  const requireSupport = () => {
    if (!isSupported()) throw err('NotSupported', 'This browser has no private file system for Object Storage')
  }

  function scheduleGc() {
    if (gcScheduled) return
    gcScheduled = true
    setTimeout(() => { gc().catch(() => { /* next session */ }) }, GC_DELAY_MS)
  }

  function getDb(): Promise<IDBDatabase> {
    requireSupport()
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(DB_NAME, DB_VERSION)
        r.onupgradeneeded = () => {
          const db = r.result
          if (!db.objectStoreNames.contains('buckets')) db.createObjectStore('buckets', { keyPath: 'name' })
          if (!db.objectStoreNames.contains('objects')) {
            db.createObjectStore('objects', { keyPath: ['bucket', 'key'] }).createIndex('byBlob', 'blob')
          }
        }
        r.onsuccess = () => {
          const db = r.result
          db.onversionchange = () => { db.close(); dbPromise = null }
          resolve(db)
        }
        r.onerror = () => reject(r.error)
      })
      dbPromise.catch(() => { dbPromise = null })
      scheduleGc()
    }
    return dbPromise
  }

  async function transact<T>(
    stores: string[], mode: IDBTransactionMode, body: (t: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const db = await getDb()
    const t = mode === 'readwrite' ? db.transaction(stores, mode, { durability: 'strict' }) : db.transaction(stores, mode)
    const done = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve()
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error ?? err('Aborted', 'The change was cancelled'))
    })
    let result: T
    try {
      result = await body(t)
    } catch (e) {
      done.catch(() => { /* reported below */ })
      try { t.abort() } catch (_) { /* already finished */ }
      throw mapError(e)
    }
    try { await done } catch (e) { throw mapError(e) }
    return result
  }

  // --- OPFS --------------------------------------------------------------------
  function blobRoot(): Promise<FileSystemDirectoryHandle> {
    requireSupport()
    if (!dirPromise) {
      dirPromise = (async () => {
        const root = await navigator.storage.getDirectory()
        const base = await root.getDirectoryHandle(ROOT_DIR, { create: true })
        return base.getDirectoryHandle(BLOB_DIR, { create: true })
      })()
      dirPromise.catch(() => { dirPromise = null })
    }
    return dirPromise
  }

  async function shardDir(id: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    const name = id.slice(0, 2)
    const known = shardDirs.get(name)
    if (known) return known
    const dir = await (await blobRoot()).getDirectoryHandle(name, { create })
    shardDirs.set(name, dir)
    return dir
  }

  async function removeBlob(id: string): Promise<void> {
    try { await (await shardDir(id, false)).removeEntry(id) } catch (_) { /* gone already, or gc's job */ }
  }

  async function removeBlobs(ids: string[]): Promise<void> {
    const left = [...ids]
    await Promise.all(Array.from({ length: Math.min(8, left.length) }, async () => {
      for (let id = left.pop(); id !== undefined; id = left.pop()) await removeBlob(id)
    }))
  }

  const openBlob = async (id: string): Promise<File> => (await (await shardDir(id, false)).getFileHandle(id)).getFile()

  // A body can come from an app's frame, whose ReadableStream / Blob / Uint8Array aren't this
  // realm's classes (`instanceof` is false), so bodies are told apart by their shape.
  const isStreamBody = (b: unknown): b is ReadableStream<Uint8Array> =>
    typeof b === 'object' && b !== null && typeof (b as ReadableStream).getReader === 'function' && !isBlobBody(b)
  const isBlobBody = (b: unknown): b is Blob =>
    (typeof Blob !== 'undefined' && b instanceof Blob) || /^\[object (Blob|File)\]$/.test(Object.prototype.toString.call(b))

  async function writeBlob(id: string, body: PutBody, opts: PutOptions = {}): Promise<number> {
    const handle = await (await shardDir(id, true)).getFileHandle(id, { create: true })
    const writable = await handle.createWritable()
    const aborted = () => opts.signal?.aborted
    let written = 0
    try {
      if (aborted()) throw err('Aborted', 'Cancelled')
      if (isStreamBody(body)) {
        const reader = body.getReader()
        try {
          for (;;) {
            if (aborted()) throw err('Aborted', 'Cancelled')
            const { done, value } = await reader.read()
            if (done) break
            const chunk = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value as ArrayBuffer)
            await writable.write(chunk as Uint8Array<ArrayBuffer>)
            written += chunk.byteLength
            opts.onProgress?.(written, undefined)
          }
        } catch (e) {
          reader.cancel().catch(() => { /* the error below matters */ })
          throw e
        }
      } else {
        // A File from the user's disk stays on disk: each slice is read as it is written.
        const blob = isBlobBody(body) ? body : new Blob([body as BlobPart])
        const total = blob.size
        opts.onProgress?.(0, total)
        for (let offset = 0; offset < total; offset += WRITE_SLICE) {
          if (aborted()) throw err('Aborted', 'Cancelled')
          const piece = blob.slice(offset, Math.min(total, offset + WRITE_SLICE))
          await writable.write(piece)
          written += piece.size
          opts.onProgress?.(written, total)
        }
      }
      await writable.close()
    } catch (e) {
      try { await writable.abort() } catch (_) { /* closed already */ }
      await removeBlob(id)
      throw mapError(e)
    }
    return written
  }

  function withWriteLock<T>(work: () => Promise<T>): Promise<T> {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks
    return locks ? locks.request(LOCK, { mode: 'shared' }, work) as Promise<T> : work()
  }

  // --- Events ------------------------------------------------------------------
  function ensureChannel(): BroadcastChannel | null {
    if (channel || typeof BroadcastChannel === 'undefined') return channel
    channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = (e: MessageEvent) => {
      const change = validChange(e.data)
      if (!change) return
      observer?.changedElsewhere(change)
      deliver(change)
    }
    return channel
  }

  function validChange(d: unknown): StorageChange | null {
    const c = d as StorageChange | null
    if (!c || typeof c !== 'object' || !isValidBucketName(c.bucket)) return null
    if (c.kind === 'bucket' && (c.action === 'create' || c.action === 'delete')) {
      return { kind: 'bucket', action: c.action, bucket: c.bucket }
    }
    if (c.kind === 'objects' && (c.action === 'put' || c.action === 'delete')) {
      const keys = Array.isArray(c.keys) && c.keys.every(isValidKey) ? c.keys.slice(0, MAX_EVENT_KEYS) : undefined
      return { kind: 'objects', action: c.action, bucket: c.bucket, ...(keys ? { keys } : {}) }
    }
    return null
  }

  function deliver(change: StorageChange) {
    for (const listener of [...listeners]) {
      try { listener(change) } catch (e) { console.error('[object-storage] listener failed', e) }
    }
  }

  function emit(change: StorageChange) {
    deliver(change)
    try { ensureChannel()?.postMessage(change) } catch (_) { /* other tabs refresh on their own */ }
  }

  const emitObjects = (action: 'put' | 'delete', bucket: string, keys: string[]) => {
    if (keys.length === 0) return
    emit({ kind: 'objects', action, bucket, ...(keys.length <= MAX_EVENT_KEYS ? { keys } : {}) })
  }

  // After a commit: shows the change in the folder, then deletes the data nobody needs any more.
  async function applied(change: ApiChange, freed: string[] = []): Promise<void> {
    for (const id of freed) replaced.add(id)
    await observer?.changed(change)
    await release()
  }

  async function release(blobs: string[] = []): Promise<void> {
    const inUse = observer?.inUse()
    for (const id of blobs) { pending.delete(id); replaced.add(id) }
    const drop = [...replaced].filter(id => !inUse?.has(id))
    for (const id of drop) replaced.delete(id)
    await removeBlobs(drop) // what can't be deleted now is gc's job
  }

  // --- Buckets -----------------------------------------------------------------
  async function listBuckets(): Promise<BucketInfo[]> {
    const all = await transact(['buckets'], 'readonly', async t => (await req(t.objectStore('buckets').getAll())) as BucketInfo[])
    return all.map(bucketInfo)
  }

  async function headBucket(name: string): Promise<BucketInfo> {
    assertBucketName(name)
    const b = await transact(['buckets'], 'readonly', async t => (await req(t.objectStore('buckets').get(name))) as BucketInfo | undefined)
    if (!b) throw noSuchBucket(name)
    return bucketInfo(b)
  }

  async function createBucket(name: string): Promise<BucketInfo> {
    assertBucketName(name)
    const record: BucketInfo = { name, createdAt: Date.now(), objects: 0, bytes: 0 }
    await transact(['buckets'], 'readwrite', async t => {
      const store = t.objectStore('buckets')
      if (await req(store.get(name))) throw err('BucketAlreadyExists', `A bucket named ${name} already exists`)
      await req(store.add(record))
    })
    await applied({ bucket: name, made: record })
    emit({ kind: 'bucket', action: 'create', bucket: name })
    return bucketInfo(record)
  }

  async function deleteBucket(name: string, opts: { force?: boolean } = {}): Promise<void> {
    assertBucketName(name)
    const { freed, keys } = await transact(['buckets', 'objects'], 'readwrite', async t => {
      const buckets = t.objectStore('buckets')
      const objects = t.objectStore('objects')
      if (!(await req(buckets.get(name)))) throw noSuchBucket(name)
      const range = prefixRange(name, '')
      const count = await req(objects.count(range))
      if (count > 0 && !opts.force) throw err('BucketNotEmpty', `The bucket ${name} is not empty`)
      const records = count > 0 ? await readAll(objects, range) : []
      if (count > 0) await req(objects.delete(range))
      await req(buckets.delete(name))
      return { freed: await unreferenced(objects, records.map(r => r.blob)), keys: records.map(r => r.key) }
    })
    await applied({ bucket: name, gone: true }, freed)
    emitObjects('delete', name, keys)
    emit({ kind: 'bucket', action: 'delete', bucket: name })
  }

  // --- Objects -----------------------------------------------------------------
  async function readRecord(bucket: string, key: string): Promise<ObjectRecord> {
    return transact(['buckets', 'objects'], 'readonly', async t => {
      if (!(await req(t.objectStore('buckets').get(bucket)))) throw noSuchBucket(bucket)
      const r = (await req(t.objectStore('objects').get([bucket, key]))) as ObjectRecord | undefined
      if (!r) throw noSuchKey(key)
      return r
    })
  }

  async function putObject(bucket: string, key: string, body: PutBody, opts: PutOptions = {}): Promise<ObjectInfo> {
    assertBucketName(bucket)
    assertKey(key)
    const metadata = checkMetadata(opts.metadata)
    if (body === null || body === undefined) throw err('InvalidArgument', 'Nothing to store')
    // Fail before writing a large body when the put can't succeed.
    await headBucket(bucket)
    if (opts.ifNoneMatch === '*') {
      const exists = await transact(['objects'], 'readonly', async t => !!(await req(t.objectStore('objects').getKey([bucket, key]))))
      if (exists) throw err('PreconditionFailed', `${key} already exists`, [key])
    }
    const id = newId()
    pending.add(id)
    try {
      return await withWriteLock(async () => {
        const size = await writeBlob(id, body, opts)
        const contentType = cleanType(opts.contentType)
          ?? (isBlobBody(body) ? cleanType(body.type) : null)
          ?? contentTypeFor(key)
        const record: ObjectRecord = {
          bucket, key, size, contentType, etag: newId(), lastModified: Date.now(), metadata, blob: id,
        }
        let freed: string[]
        try {
          freed = await transact(['buckets', 'objects'], 'readwrite', async t => {
            const buckets = t.objectStore('buckets')
            const objects = t.objectStore('objects')
            const b = (await req(buckets.get(bucket))) as BucketInfo | undefined
            if (!b) throw noSuchBucket(bucket)
            const old = (await req(objects.get([bucket, key]))) as ObjectRecord | undefined
            if (old && opts.ifNoneMatch === '*') throw err('PreconditionFailed', `${key} already exists`, [key])
            await req(objects.put(record))
            b.objects += old ? 0 : 1
            b.bytes += size - (old?.size ?? 0)
            await req(buckets.put(b))
            return old ? unreferenced(objects, [old.blob]) : []
          })
        } catch (e) {
          await removeBlob(id)
          throw e
        }
        await applied({ bucket, puts: [record] }, freed)
        emitObjects('put', bucket, [key])
        return info(record)
      })
    } finally {
      pending.delete(id)
    }
  }

  async function getObject(bucket: string, key: string): Promise<StoredObject> {
    assertBucketName(bucket)
    assertKey(key)
    const r = await readRecord(bucket, key)
    let file: File
    try { file = await openBlob(r.blob) } catch (_) { throw err('NoSuchKey', `The data of ${key} is missing`) }
    // Wrapping keeps it disk-backed; it only adds the name and type.
    const body = new File([file], baseName(key), { type: r.contentType, lastModified: r.lastModified })
    return { ...info(r), body }
  }

  async function headObject(bucket: string, key: string): Promise<ObjectInfo> {
    assertBucketName(bucket)
    assertKey(key)
    return info(await readRecord(bucket, key))
  }

  async function deleteObjects(bucket: string, keys: string[]): Promise<{ deleted: string[] }> {
    assertBucketName(bucket)
    if (!Array.isArray(keys)) throw err('InvalidArgument', 'Expected a list of keys')
    const unique = [...new Set(keys.map(k => assertKey(k)))]
    const { deleted, freed } = await transact(['buckets', 'objects'], 'readwrite', async t => {
      const buckets = t.objectStore('buckets')
      const objects = t.objectStore('objects')
      const b = (await req(buckets.get(bucket))) as BucketInfo | undefined
      if (!b) throw noSuchBucket(bucket)
      const gone: ObjectRecord[] = []
      for (const key of unique) {
        const old = (await req(objects.get([bucket, key]))) as ObjectRecord | undefined
        if (!old) continue
        await req(objects.delete([bucket, key]))
        gone.push(old)
      }
      if (gone.length) {
        b.objects -= gone.length
        b.bytes -= gone.reduce((n, r) => n + r.size, 0)
        await req(buckets.put(b))
      }
      return { deleted: gone.map(r => r.key), freed: await unreferenced(objects, gone.map(r => r.blob)) }
    })
    await applied({ bucket, deletes: unique }, freed)
    emitObjects('delete', bucket, deleted)
    return { deleted }
  }

  async function deleteObject(bucket: string, key: string): Promise<{ deleted: boolean }> {
    const { deleted } = await deleteObjects(bucket, [assertKey(key)])
    return { deleted: deleted.length > 0 }
  }

  async function transferObject(
    srcBucket: string, srcKey: string, dstBucket: string, dstKey: string, move: boolean, opts: CopyOptions,
  ): Promise<ObjectInfo> {
    assertBucketName(srcBucket)
    assertKey(srcKey)
    assertBucketName(dstBucket)
    assertKey(dstKey)
    const metadata = opts.metadata !== undefined ? checkMetadata(opts.metadata) : undefined
    const contentType = opts.contentType !== undefined ? cleanType(opts.contentType) : undefined
    if (contentType === null) throw err('InvalidArgument', 'Not a content type')
    const same = srcBucket === dstBucket && srcKey === dstKey
    if (same && move) return headObject(srcBucket, srcKey)
    if (same && !metadata && !contentType) throw err('InvalidArgument', 'Copying an object onto itself needs new metadata or a new content type')
    const { record, freed } = await transact(['buckets', 'objects'], 'readwrite', async t => {
      const buckets = t.objectStore('buckets')
      const objects = t.objectStore('objects')
      const srcB = (await req(buckets.get(srcBucket))) as BucketInfo | undefined
      if (!srcB) throw noSuchBucket(srcBucket)
      const dstB = srcBucket === dstBucket ? srcB : (await req(buckets.get(dstBucket))) as BucketInfo | undefined
      if (!dstB) throw noSuchBucket(dstBucket)
      const src = (await req(objects.get([srcBucket, srcKey]))) as ObjectRecord | undefined
      if (!src) throw noSuchKey(srcKey)
      const old = same ? undefined : (await req(objects.get([dstBucket, dstKey]))) as ObjectRecord | undefined
      if (old && opts.ifNoneMatch === '*') throw err('PreconditionFailed', `${dstKey} already exists`, [dstKey])
      const record: ObjectRecord = {
        ...src,
        bucket: dstBucket,
        key: dstKey,
        // A move is a rename and keeps the date; a copy is a new object, as in S3.
        lastModified: move ? src.lastModified : Date.now(),
        metadata: metadata ?? { ...src.metadata },
        contentType: contentType ?? src.contentType,
      }
      if (move) {
        await req(objects.delete([srcBucket, srcKey]))
        srcB.objects -= 1
        srcB.bytes -= src.size
      }
      await req(objects.put(record))
      if (!same) {
        dstB.objects += old ? 0 : 1
        dstB.bytes += src.size - (old?.size ?? 0)
      }
      await req(buckets.put(srcB))
      if (dstB !== srcB) await req(buckets.put(dstB))
      const freed = old && old.blob !== src.blob ? await unreferenced(objects, [old.blob]) : []
      return { record, freed }
    })
    await applied({ bucket: srcBucket, deletes: move ? [srcKey] : [], puts: [record] }, freed)
    if (move) emitObjects('delete', srcBucket, [srcKey])
    emitObjects('put', dstBucket, [dstKey])
    return info(record)
  }

  async function transferPrefix(
    srcBucket: string, srcPrefix: string, dstBucket: string, dstPrefix: string, move: boolean, opts: CopyOptions,
  ): Promise<PrefixResult> {
    assertBucketName(srcBucket)
    assertBucketName(dstBucket)
    const from = assertPrefix(srcPrefix)
    const to = assertPrefix(dstPrefix)
    const sameBucket = srcBucket === dstBucket
    if (sameBucket && from === to) {
      if (move) return { count: 0, bytes: 0 }
      throw err('InvalidMove', 'Copying a folder onto itself')
    }
    if (move && sameBucket && to.startsWith(from)) throw err('InvalidMove', 'A folder cannot move into itself')
    const result = await transact(['buckets', 'objects'], 'readwrite', async t => {
      const buckets = t.objectStore('buckets')
      const objects = t.objectStore('objects')
      const srcB = (await req(buckets.get(srcBucket))) as BucketInfo | undefined
      if (!srcB) throw noSuchBucket(srcBucket)
      const dstB = sameBucket ? srcB : (await req(buckets.get(dstBucket))) as BucketInfo | undefined
      if (!dstB) throw noSuchBucket(dstBucket)
      const sources = await readAll(objects, prefixRange(srcBucket, from))
      if (sources.length === 0) return { moved: [] as ObjectRecord[], placed: [] as ObjectRecord[], freed: [] as string[] }
      const vacated = new Set(move && sameBucket ? sources.map(r => r.key) : [])
      const placed: ObjectRecord[] = []
      const replaced = new Map<string, ObjectRecord>()
      const conflicts: string[] = []
      const now = Date.now()
      for (const src of sources) {
        const key = rebaseKey(src.key, from, to)
        if (!isValidKey(key)) throw err('InvalidKey', `The new key for ${src.key} would be too long`)
        placed.push({ ...src, bucket: dstBucket, key, lastModified: move ? src.lastModified : now })
        if (vacated.has(key)) continue
        const old = (await req(objects.get([dstBucket, key]))) as ObjectRecord | undefined
        if (old) { replaced.set(key, old); conflicts.push(key) }
      }
      if (conflicts.length && opts.ifNoneMatch === '*') {
        throw err('PreconditionFailed', `${conflicts.length} of the keys already exist`, conflicts.slice(0, 100))
      }
      if (move) {
        await req(objects.delete(prefixRange(srcBucket, from)))
        srcB.objects -= sources.length
        srcB.bytes -= sources.reduce((n, r) => n + r.size, 0)
      }
      for (const record of placed) {
        const old = replaced.get(record.key)
        await req(objects.put(record))
        dstB.objects += old ? 0 : 1
        dstB.bytes += record.size - (old?.size ?? 0)
      }
      await req(buckets.put(srcB))
      if (dstB !== srcB) await req(buckets.put(dstB))
      const freed = await unreferenced(objects, [...replaced.values()].map(r => r.blob))
      return { moved: move ? sources : [], placed, freed }
    })
    await applied({ bucket: srcBucket, deletes: result.moved.map(r => r.key), puts: result.placed }, result.freed)
    emitObjects('delete', srcBucket, result.moved.map(r => r.key))
    emitObjects('put', dstBucket, result.placed.map(r => r.key))
    return { count: result.placed.length, bytes: result.placed.reduce((n, r) => n + r.size, 0) }
  }

  async function deletePrefix(bucket: string, prefix: string): Promise<PrefixResult> {
    assertBucketName(bucket)
    const p = assertPrefix(prefix)
    const { gone, freed } = await transact(['buckets', 'objects'], 'readwrite', async t => {
      const buckets = t.objectStore('buckets')
      const objects = t.objectStore('objects')
      const b = (await req(buckets.get(bucket))) as BucketInfo | undefined
      if (!b) throw noSuchBucket(bucket)
      const range = prefixRange(bucket, p)
      const gone = await readAll(objects, range)
      if (gone.length) {
        await req(objects.delete(range))
        b.objects -= gone.length
        b.bytes -= gone.reduce((n, r) => n + r.size, 0)
        await req(buckets.put(b))
      }
      return { gone, freed: await unreferenced(objects, gone.map(r => r.blob)) }
    })
    await applied({ bucket, prefix: p }, freed)
    emitObjects('delete', bucket, gone.map(r => r.key))
    return { count: gone.length, bytes: total(gone) }
  }

  async function listObjects(bucket: string, opts: ListOptions = {}): Promise<Listing<ObjectInfo>> {
    assertBucketName(bucket)
    const o = opts ?? {}
    const prefix = assertPrefix(o.prefix)
    if (o.delimiter !== undefined && typeof o.delimiter !== 'string') throw err('InvalidArgument', 'The delimiter must be a string')
    for (const v of [o.startAfter, o.continuationToken]) {
      if (v !== undefined && typeof v !== 'string') throw err('InvalidArgument', 'Expected a string')
    }
    const builder = new ListingBuilder<ObjectRecord>({ ...o, prefix })
    await transact(['buckets', 'objects'], 'readonly', async t => {
      if (!(await req(t.objectStore('buckets').get(bucket)))) throw noSuchBucket(bucket)
      const lower = builder.lowerBound
      const upper = builder.upperBound
      if (upper !== null && lower >= upper) return
      const r = t.objectStore('objects').openCursor(bucketRange(bucket, lower, upper))
      let cursor = await req(r)
      while (cursor) {
        const next = builder.push(cursor.value as ObjectRecord)
        if (next === 'stop') break
        if (next === 'next') cursor.continue()
        else {
          const target = [bucket, next.skipTo]
          if (indexedDB.cmp(target, cursor.primaryKey) > 0) cursor.continue(target)
          else cursor.continue()
        }
        cursor = await req(r)
      }
    })
    const listing = builder.result()
    return { ...listing, objects: listing.objects.map(info) }
  }

  async function usage(): Promise<StorageUsage> {
    const buckets = await listBuckets()
    const out: StorageUsage = {
      buckets: buckets.length,
      objects: buckets.reduce((n, b) => n + b.objects, 0),
      bytes: buckets.reduce((n, b) => n + b.bytes, 0),
    }
    try {
      const estimate = await navigator.storage.estimate() as StorageEstimate & { usageDetails?: { fileSystem?: number } }
      const disk = estimate.usageDetails?.fileSystem
      if (typeof disk === 'number') out.disk = disk
    } catch (_) { /* not reported by this browser */ }
    return out
  }

  function subscribe(listener: (change: StorageChange) => void): () => void {
    if (typeof listener !== 'function') throw err('InvalidArgument', 'Expected a function')
    listeners.add(listener)
    ensureChannel()
    return () => { listeners.delete(listener) }
  }

  // Each file in the blob folder is checked against the index; ones nobody refers to (and that are
  // old enough not to be another tab's upload in a browser without Web Locks) are removed.
  async function gc(opts: { minAgeMs?: number } = {}): Promise<{ removed: number }> {
    if (!isSupported()) return { removed: 0 }
    const minAge = typeof opts.minAgeMs === 'number' && opts.minAgeMs >= 0 ? opts.minAgeMs : ORPHAN_AGE_MS
    type Entry = FileSystemHandle & { name: string; kind: 'file' | 'directory' }
    type Iter = { next(): Promise<IteratorResult<Entry>> }
    const values = (dir: FileSystemDirectoryHandle): Iter => (dir as unknown as { values(): Iter }).values()
    const run = async (): Promise<{ removed: number }> => {
      const root = await blobRoot()
      const now = Date.now()
      let removed = 0
      const shards = values(root)
      for (let s = await shards.next(); !s.done; s = await shards.next()) {
        if (s.value.kind !== 'directory' || !SHARD_RE.test(s.value.name)) continue
        const shard = s.value as unknown as FileSystemDirectoryHandle
        const files = values(shard)
        const doomed: string[] = []
        for (let f = await files.next(); !f.done; f = await files.next()) {
          const { name, kind } = f.value
          if (kind !== 'file' || pending.has(name) || replaced.has(name)) continue
          const isBlob = BLOB_ID_RE.test(name)
          if (!isBlob && !name.endsWith('.crswap')) continue
          let age = Infinity
          try { age = now - (await (f.value as unknown as FileSystemFileHandle).getFile()).lastModified } catch (_) { /* in use */ }
          if (age < (isBlob ? minAge : SWAP_AGE_MS)) continue
          if (isBlob) {
            const used = await transact(['objects'], 'readonly', async t => req(t.objectStore('objects').index('byBlob').count(name)))
            if (used > 0) continue
          }
          doomed.push(name)
        }
        for (const name of doomed) {
          try { await shard.removeEntry(name); removed++ } catch (_) { /* in use */ }
        }
      }
      return { removed }
    }
    const locks = (navigator as Navigator & { locks?: LockManager }).locks
    if (!locks) return run()
    return locks.request(LOCK, { mode: 'exclusive', ifAvailable: true },
      (lock: Lock | null) => (lock ? run() : { removed: 0 })) as Promise<{ removed: number }>
  }

  // --- For the mount -------------------------------------------------------------
  async function load(): Promise<{ buckets: BucketInfo[]; records: ObjectRecord[] }> {
    return transact(['buckets', 'objects'], 'readonly', async t => {
      const [buckets, records] = await Promise.all([req(t.objectStore('buckets').getAll()), req(t.objectStore('objects').getAll())])
      return { buckets, records }
    })
  }

  async function read(bucket: string, keys?: string[]): Promise<{ bucket: BucketInfo | null; records: ObjectRecord[] }> {
    return transact(['buckets', 'objects'], 'readonly', async t => {
      const objects = t.objectStore('objects')
      const [known, records] = await Promise.all([
        req<BucketInfo | undefined>(t.objectStore('buckets').get(bucket)),
        keys ? Promise.all(keys.map(key => req<ObjectRecord | undefined>(objects.get([bucket, key])))) : readAll(objects, prefixRange(bucket, '')),
      ])
      return { bucket: known ?? null, records: records.filter(r => r !== undefined) }
    })
  }

  async function writeNewBlob(parts: BlobPart[]): Promise<{ id: string; file: File }> {
    const id = newId()
    pending.add(id)
    try {
      await writeBlob(id, new Blob(parts))
      return { id, file: await openBlob(id) }
    } catch (e) {
      await release([id])
      throw mapError(e)
    }
  }

  async function commit({ puts, deletes, moved, make, drop }: Batch): Promise<BatchResult> {
    if (puts.length + deletes.length + make.length + drop.length === 0) return { lost: [], unsure: [], gained: 0 }
    const bucketOf = (id: string) => primaryKey(id)[0]
    const { lost, good, removed, made, dropped, unsure, freed, gained } = await transact(['buckets', 'objects'], 'readwrite', async t => {
      const buckets = t.objectStore('buckets')
      const objects = t.objectStore('objects')
      const names = [...new Set([...make.map(m => m.name), ...drop, ...puts.map(r => r.bucket), ...deletes.map(bucketOf)])]
      const there = await Promise.all(names.map(name => req<BucketInfo | undefined>(buckets.get(name))))
      const known = new Map(there.flatMap(b => b ? [[b.name, b]] : []))
      const made = make.filter(m => !known.has(m.name))
      const unsure = make.filter(m => known.has(m.name)).map(m => m.name)
      for (const m of made) known.set(m.name, { ...m, objects: 0, bytes: 0 })
      unsure.push(...names.filter(name => !known.has(name)))

      // A file that only moved needs its data to be there still.
      const missing = new Set(await unreferenced(objects, puts.map(r => r.blob).filter(id => !pending.has(id) && !replaced.has(id))))
      const lost = new Set(puts.filter(r => !known.has(r.bucket) || missing.has(r.blob)).map(objectId))
      for (const id of lost) for (const old of moved.get(id) ?? []) lost.add(old) // and so on: this visits what it adds
      const good = puts.filter(r => !lost.has(objectId(r)))
      const gone = deletes.filter(id => !lost.has(id) && known.has(bucketOf(id)))

      const current = async (ids: string[]) =>
        (await Promise.all(ids.map(id => req<ObjectRecord | undefined>(objects.get(primaryKey(id)))))).filter(r => r !== undefined)
      const removed = await current(gone)
      const old = [...removed, ...await current(good.map(objectId))]
      const count = (records: ObjectRecord[], sign: 1 | -1) => {
        for (const r of records) {
          const b = known.get(r.bucket) as BucketInfo
          b.objects += sign
          b.bytes += sign * r.size
        }
      }
      count(old, -1)
      count(good, 1)
      await Promise.all([...gone.map(id => req(objects.delete(primaryKey(id)))), ...good.map(r => req(objects.put(r)))])

      const dropped: string[] = []
      for (const name of drop.filter(n => known.has(n))) {
        if ((await req(objects.count(prefixRange(name, '')))) > 0) { unsure.push(name); continue }
        await req(buckets.delete(name))
        known.delete(name)
        dropped.push(name)
      }
      await Promise.all([...known.values()].map(b => req(buckets.put(b))))
      const freed = await unreferenced(objects, old.map(r => r.blob))
      const sizes = new Map(old.map(r => [r.blob, r.size]))
      const gained = freed.reduce((n, id) => n + (sizes.get(id) ?? 0), 0) - total(good.filter(r => pending.has(r.blob)))
      return { lost, good, removed, made, dropped, unsure, freed, gained }
    })
    for (const r of good) { pending.delete(r.blob); replaced.delete(r.blob) }
    for (const id of freed) replaced.add(id)

    for (const m of made) emit({ kind: 'bucket', action: 'create', bucket: m.name })
    for (const [action, records] of [['delete', removed], ['put', good]] as const) {
      const keys = new Map<string, string[]>()
      for (const r of records) keys.get(r.bucket)?.push(r.key) ?? keys.set(r.bucket, [r.key])
      for (const [bucket, list] of keys) emitObjects(action, bucket, list)
    }
    for (const bucket of dropped) emit({ kind: 'bucket', action: 'delete', bucket })
    return { lost: [...lost], unsure, gained }
  }

  const core: StoreCore = {
    load, read, openBlob, withWriteLock, writeBlob: writeNewBlob, commit, release,
    observe(o) { observer = o; ensureChannel() },
  }

  // --- The API -------------------------------------------------------------------
  // Calls see what apps changed through the folder, because that is stored first. Listings and
  // counters don't wait for a large file that an app keeps changing.
  const after = <A extends unknown[], R>(call: (...args: A) => Promise<R>, every = true) =>
    async (...args: A): Promise<R> => {
      await observer?.settle(every)
      return call(...args)
    }

  const api: ObjectStorageApi = Object.freeze({
    isSupported,
    listBuckets: after(listBuckets, false),
    createBucket: after(createBucket),
    headBucket: after(headBucket, false),
    deleteBucket: after(deleteBucket),
    putObject: after(putObject),
    getObject: after(getObject),
    headObject: after(headObject),
    deleteObject: after(deleteObject),
    deleteObjects: after(deleteObjects),
    copyObject: after((sb: string, sk: string, db: string, dk: string, o?: CopyOptions) => transferObject(sb, sk, db, dk, false, o ?? {})),
    moveObject: after((sb: string, sk: string, db: string, dk: string, o?: CopyOptions) => transferObject(sb, sk, db, dk, true, o ?? {})),
    listObjects: after(listObjects, false),
    copyPrefix: after((sb: string, sp: string, db: string, dp: string, o?: CopyOptions) => transferPrefix(sb, sp, db, dp, false, o ?? {})),
    movePrefix: after((sb: string, sp: string, db: string, dp: string, o?: CopyOptions) => transferPrefix(sb, sp, db, dp, true, o ?? {})),
    deletePrefix: after(deletePrefix),
    usage: after(usage, false),
    pathOf: (bucket: string, key = '') => observer ? objectPath(bucket, key) : null,
    locate: (path: string) => observer ? locateObject(path) : null,
    subscribe,
    gc,
  })
  return { api, core }
}
