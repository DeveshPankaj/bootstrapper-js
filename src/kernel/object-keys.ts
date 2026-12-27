// Object Storage (src/kernel/object-storage.ts): the parts that need no browser — bucket
// names, keys, errors, S3-style listing and paths under the mount — kept apart so they are
// unit-tested in Node (object-keys.test.ts).

import { isValidName, normalizePath } from './path-policy'

export type ObjectStorageErrorCode =
  | 'NoSuchBucket'
  | 'NoSuchKey'
  | 'BucketAlreadyExists'
  | 'BucketNotEmpty'
  | 'InvalidBucketName'
  | 'InvalidKey'
  | 'InvalidArgument'
  | 'InvalidMove'
  | 'PreconditionFailed'
  | 'QuotaExceeded'
  | 'NotSupported'
  | 'Aborted'

// Errors carry S3's error codes where S3 has one, so callers can branch on `code`.
export class ObjectStorageError extends Error {
  readonly code: ObjectStorageErrorCode
  /** PreconditionFailed on a prefix copy or move: the destination keys that already exist. */
  readonly conflicts?: string[]
  constructor(code: ObjectStorageErrorCode, message: string, conflicts?: string[]) {
    super(message)
    this.name = 'ObjectStorageError'
    this.code = code
    if (conflicts) this.conflicts = conflicts
  }
}

// --- Bucket names ------------------------------------------------------------
// S3's rules: 3–63 characters of lowercase letters, digits, dots and hyphens, starting and
// ending with a letter or digit, no "..", and not shaped like an IP address. Buckets are also
// folders under OBJECT_MOUNT, and these rules make every bucket name a safe folder name.
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

export const isValidBucketName = (name: unknown): name is string =>
  typeof name === 'string'
  && BUCKET_RE.test(name)
  && !name.includes('..')
  && !/^\d{1,3}(\.\d{1,3}){3}$/.test(name)

export function assertBucketName(name: unknown): string {
  if (!isValidBucketName(name)) {
    throw new ObjectStorageError('InvalidBucketName',
      'A bucket name needs 3 to 63 lowercase letters, digits, dots or hyphens, starting and ending with a letter or digit')
  }
  return name
}

// --- Keys --------------------------------------------------------------------
// 1 to 1024 bytes of UTF-8, as in S3. Control characters are refused (S3 allows them, but they
// break names in Files and in logs). "/" separates folders only by convention: the key space
// is flat, and a "folder" is a prefix.
export const MAX_KEY_BYTES = 1024
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const encoder = new TextEncoder()

export const isValidKey = (key: unknown): key is string =>
  typeof key === 'string'
  && key.length > 0
  && !CONTROL_RE.test(key)
  && encoder.encode(key).length <= MAX_KEY_BYTES

export function assertKey(key: unknown): string {
  if (!isValidKey(key)) {
    throw new ObjectStorageError('InvalidKey', 'A key needs 1 to 1024 bytes and no control characters')
  }
  return key
}

/** '' (the whole bucket) or a valid key. */
export function assertPrefix(prefix: unknown): string {
  if (prefix === undefined || prefix === null || prefix === '') return ''
  return assertKey(prefix)
}

/** The key `key` gets when the prefix `from` becomes `to` (prefix copies and moves). */
export const rebaseKey = (key: string, from: string, to: string): string => to + key.slice(from.length)

/** A random id for blobs and etags: 32 hex digits. */
export const newId = (): string => {
  let id = ''
  for (const b of crypto.getRandomValues(new Uint8Array(16))) id += b.toString(16).padStart(2, '0')
  return id
}

// --- Paths under the mount ---------------------------------------------------
// Every bucket is a folder of the vfs here (object-mount.ts). Keys are untrusted names: one becomes
// a path only when each of its segments is a valid file name, so `a//b`, `../x` and `a\b` have no
// path. They are left out of the folder and stay reachable through the storage API.
export const OBJECT_MOUNT = '/mnt/objects'

/** The names along a key (`a/b` and the folder marker `a/b/` give a, b), or null if it can't be a path. */
export function keySegments(key: string): string[] | null {
  const segments = (key.endsWith('/') ? key.slice(0, -1) : key).split('/')
  return segments.every(s => isValidName(s)) ? segments : null
}

/** Where an object (or, for an empty key, its bucket) is mounted; null when the key can't be a path. */
export function objectPath(bucket: string, key = ''): string | null {
  if (!isValidBucketName(bucket)) return null
  if (key === '') return `${OBJECT_MOUNT}/${bucket}`
  const segments = isValidKey(key) ? keySegments(key) : null
  return segments && `${OBJECT_MOUNT}/${bucket}/${segments.join('/')}`
}

/** The bucket and key of a path under the mount (the mount itself: bucket ''), or null outside it. */
export function locateObject(path: string): { bucket: string; key: string } | null {
  let p: string
  try { p = normalizePath(path) } catch (_) { return null }
  if (p === OBJECT_MOUNT) return { bucket: '', key: '' }
  if (!p.startsWith(`${OBJECT_MOUNT}/`)) return null
  const rest = p.slice(OBJECT_MOUNT.length + 1)
  const slash = rest.indexOf('/')
  const bucket = slash < 0 ? rest : rest.slice(0, slash)
  return isValidBucketName(bucket) ? { bucket, key: slash < 0 ? '' : rest.slice(slash + 1) } : null
}

// --- Listing (S3 ListObjectsV2) ----------------------------------------------
export type ListOptions = {
  /** Only keys that start with this. */
  prefix?: string
  /** Keys holding this after the prefix roll up into one common prefix each ('/' gives folders). */
  delimiter?: string
  /** Start after this key. Ignored with a continuation token, as in S3. */
  startAfter?: string
  /** The `nextContinuationToken` of the previous page. */
  continuationToken?: string
  /** Objects plus common prefixes per page: 1 to 1000, default 1000. */
  maxKeys?: number
}

export type Listing<T> = {
  objects: T[]
  prefixes: string[]
  isTruncated: boolean
  nextContinuationToken?: string
}

const clampMaxKeys = (n: unknown): number => {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.floor(n) : 1000
  return Math.min(1000, Math.max(1, v))
}

/**
 * The smallest string above every string that starts with `prefix`, or null when there is none
 * (an empty prefix, or one made only of U+FFFF). A cursor can jump there to skip a whole prefix.
 */
export function successor(prefix: string): string | null {
  let end = prefix.length
  while (end > 0 && prefix.charCodeAt(end - 1) === 0xffff) end--
  if (end === 0) return null
  return prefix.slice(0, end - 1) + String.fromCharCode(prefix.charCodeAt(end - 1) + 1)
}

/** What `ListingBuilder.push` asks of the cursor feeding it. */
export type PushResult = 'next' | 'stop' | { skipTo: string }

// Builds one page of a listing from entries fed in key order. As in S3, objects and common
// prefixes together count toward maxKeys, a common prefix is listed once however many keys
// share it, and the continuation token is the last key or prefix listed (opaque to callers).
export class ListingBuilder<T extends { key: string }> {
  private readonly prefix: string
  private readonly delimiter: string
  private readonly startAfter: string
  private readonly token: string
  private readonly maxKeys: number
  private readonly objects: T[] = []
  private readonly prefixes: string[] = []
  private last = ''
  private truncated = false

  constructor(opts: ListOptions = {}) {
    this.prefix = typeof opts.prefix === 'string' ? opts.prefix : ''
    this.delimiter = typeof opts.delimiter === 'string' ? opts.delimiter : ''
    this.token = typeof opts.continuationToken === 'string' ? opts.continuationToken : ''
    this.startAfter = !this.token && typeof opts.startAfter === 'string' ? opts.startAfter : ''
    this.maxKeys = clampMaxKeys(opts.maxKeys)
  }

  /** Where a cursor should start (inclusive): the prefix, or the resume point if that is later. */
  get lowerBound(): string {
    const resume = this.token || this.startAfter
    return resume > this.prefix ? resume : this.prefix
  }

  /** Where a cursor can stop (exclusive), or null for the end of the bucket. */
  get upperBound(): string | null {
    return successor(this.prefix)
  }

  /**
   * Feeds the next entry: 'stop' when the page is full or the prefix is behind us, `{ skipTo }`
   * when every key below `skipTo` belongs to a prefix already listed (a cursor may jump there),
   * 'next' to go on.
   */
  push(entry: T): PushResult {
    const key = entry.key
    if (!key.startsWith(this.prefix)) return key < this.prefix ? 'next' : 'stop'
    const resume = this.token || this.startAfter
    if (resume && key <= resume) return 'next'
    if (this.delimiter) {
      const at = key.indexOf(this.delimiter, this.prefix.length)
      if (at >= 0) {
        const common = key.slice(0, at + this.delimiter.length)
        const skip = successor(common)
        const past: PushResult = skip ? { skipTo: skip } : 'next'
        // A token that is a common prefix means the whole prefix was listed on an earlier page.
        if (this.token && common <= this.token) return past
        if (this.prefixes[this.prefixes.length - 1] === common) return past
        if (this.count === this.maxKeys) { this.truncated = true; return 'stop' }
        this.prefixes.push(common)
        this.last = common
        return past
      }
    }
    if (this.count === this.maxKeys) { this.truncated = true; return 'stop' }
    this.objects.push(entry)
    this.last = key
    return 'next'
  }

  private get count(): number { return this.objects.length + this.prefixes.length }

  result(): Listing<T> {
    return {
      objects: this.objects,
      prefixes: this.prefixes,
      isTruncated: this.truncated,
      ...(this.truncated ? { nextContinuationToken: this.last } : {}),
    }
  }
}

/** One page of a listing over entries already sorted by key (the store does the same with a cursor). */
export function groupListing<T extends { key: string }>(sorted: Iterable<T>, opts: ListOptions = {}): Listing<T> {
  const builder = new ListingBuilder<T>(opts)
  for (const entry of sorted) if (builder.push(entry) === 'stop') break
  return builder.result()
}

// --- Content types -----------------------------------------------------------
// For objects put without a type. Only a guess from the name, never used to decide what runs.
const TYPES: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', xml: 'application/xml', html: 'text/html', htm: 'text/html',
  css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', ts: 'text/plain', py: 'text/x-python',
  yaml: 'application/yaml', yml: 'application/yaml', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4',
  aac: 'audio/aac', opus: 'audio/opus', mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
  mov: 'video/quicktime', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
  tar: 'application/x-tar', wasm: 'application/wasm', sqlite: 'application/vnd.sqlite3',
  db: 'application/vnd.sqlite3', ipynb: 'application/x-ipynb+json',
}

export function contentTypeFor(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return 'application/octet-stream'
  return TYPES[base.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}
