// The folder view of Object Storage as plain data: the files and folders the buckets hold, the
// bytes that changed since they were stored, and which objects have to be written.
// object-mount.ts mounts it at /mnt/objects and does the reading and writing. No browser APIs
// here, so it is unit-tested in Node (object-tree.test.ts).
//
// Two kinds of change reach the tree:
// - from the vfs (mkdir, create, unlink, rename, …): they change it at once and leave the ids of
//   the objects to write in `dirty`. An id is "bucket/key"; a folder's marker ends in "/", and a
//   bucket's own id is its name. What to write is read from the tree when it is written, so any
//   number of changes to one file end up as one write.
// - from the storage API and other tabs (put, remove, addBucket, removeBucket): already stored,
//   so they only update the tree.

import { contentTypeFor, isValidBucketName, isValidKey, keySegments } from './object-keys'
import { isValidName } from './path-policy'

// --- The bytes of a file -----------------------------------------------------
// Data stays on disk. What an app writes is kept in pages over it until the whole file is stored
// again, so changing a few bytes of a large file loads only the pages around them.
export const PAGE = 64 * 1024

/** A blob on disk. `file` is its disk-backed File once it has been opened. */
export type Stored = { id: string; size: number; file?: Blob }

/** Reads bytes [from, to) of a stored blob into `out` at `at`, or throws. */
export type DiskReader = (stored: Stored, from: number, to: number, out: Uint8Array, at: number) => void

export type Segment =
  | { kind: 'memory'; bytes: Uint8Array }
  | { kind: 'disk'; stored: Stored; from: number; to: number }
  | { kind: 'zeros'; length: number }

type Layer = {
  /** Page number → its bytes. A page shorter than PAGE ends in zeros. */
  pages: Map<number, Uint8Array>
  /** What lies under the pages shows up to here (the shortest the file has been since); then zeros. */
  limit: number
  under: Stored | Layer | null
}

const isLayer = (u: Stored | Layer | null): u is Layer => u !== null && 'pages' in u
const layerOver = (under: Stored | Layer | null, limit: number): Layer => ({ pages: new Map(), limit, under })

export class FileData {
  size: number
  /** Bytes held in memory that no write to disk has picked up yet. */
  unsaved = 0
  /** Earliest time (ms) to store this file again: large files that keep changing wait (object-mount.ts). */
  notBefore = 0
  private top: Layer

  constructor(stored: Stored | null = null) {
    this.size = stored?.size ?? 0
    this.top = layerOver(stored, this.size)
  }

  /** The blob that holds exactly this data, or null while there is something to write. */
  get stored(): Stored | null {
    const { pages, limit, under } = this.top
    if (pages.size > 0 || !under || isLayer(under)) return null
    return limit === under.size && this.size === under.size ? under : null
  }

  /** The stored blob some of this data is read from, if any. */
  get base(): Stored | null {
    let { limit, under } = this.top
    while (isLayer(under)) ({ limit, under } = { limit: Math.min(limit, under.limit), under: under.under })
    return limit > 0 ? under : null
  }

  readInto(from: number, to: number, out: Uint8Array, at: number, disk: DiskReader): void {
    const end = Math.min(to, this.size)
    let pos = at
    for (const s of this.segments(from, end)) {
      if (s.kind === 'memory') { out.set(s.bytes, pos); pos += s.bytes.length }
      else if (s.kind === 'disk') { disk(s.stored, s.from, s.to, out, pos); pos += s.to - s.from }
      else { out.fill(0, pos, pos + s.length); pos += s.length }
    }
  }

  read(from: number, to: number, disk: DiskReader): Uint8Array {
    const out = new Uint8Array(Math.max(0, Math.min(to, this.size) - from))
    this.readInto(from, from + out.length, out, 0, disk)
    return out
  }

  /** Writes at any position; a gap past the end reads as zeros. Changes nothing if the disk can't be read. */
  write(at: number, bytes: Uint8Array, disk: DiskReader): void {
    if (bytes.length === 0) return
    const end = at + bytes.length
    const first = Math.floor(at / PAGE)
    const last = Math.floor((end - 1) / PAGE)
    // Only the first and last pages can be written in part, so only they may need what is there.
    const edges = new Map<number, Uint8Array>()
    for (const n of new Set([first, last])) {
      const start = n * PAGE
      const visible = Math.min(PAGE, this.size - start)
      const covered = at <= start && end >= start + visible
      if (!this.top.pages.has(n) && visible > 0 && !covered) edges.set(n, this.read(start, start + visible, disk))
    }
    for (const [n, page] of edges) { this.top.pages.set(n, page); this.unsaved += page.length }
    for (let n = first; n <= last; n++) {
      const start = n * PAGE
      const from = Math.max(at, start)
      const to = Math.min(end, start + PAGE)
      this.page(n, to - start).set(bytes.subarray(from - at, to - at), from - start)
    }
    this.size = Math.max(this.size, end)
  }

  // The page to write into, at least `length` bytes long.
  private page(n: number, length: number): Uint8Array {
    const have = this.top.pages.get(n)
    if (have && have.length >= length) return have
    const page = new Uint8Array(Math.min(PAGE, Math.max(length, (have?.length ?? 0) * 2)))
    if (have) page.set(have)
    this.top.pages.set(n, page)
    this.unsaved += page.length - (have?.length ?? 0)
    return page
  }

  resize(size: number): void {
    if (size < this.size) {
      this.top.limit = Math.min(this.top.limit, size)
      this.unsaved -= cut(this.top.pages, size)
    }
    this.size = size
  }

  /** The content (or bytes [from, to) of it) as pieces of files and memory. Throws while the file on disk isn't open. */
  parts(from = 0, to = this.size): BlobPart[] {
    const out: BlobPart[] = []
    for (const s of this.segments(from, Math.min(to, this.size))) {
      if (s.kind === 'memory') out.push(s.bytes as Uint8Array<ArrayBuffer>)
      else if (s.kind === 'disk') {
        if (!s.stored.file) throw new Error(`blob ${s.stored.id} is not open`)
        out.push(s.from === 0 && s.to === s.stored.size ? s.stored.file : s.stored.file.slice(s.from, s.to))
      } else for (let left = s.length; left > 0; left -= ZEROS.length) out.push(left < ZEROS.length ? ZEROS.subarray(0, left) : ZEROS)
    }
    return out
  }

  // Storing the data: freeze() hands it over as it is now, later writes go on top, and then
  // either settled() puts the stored blob under them, or failed() takes everything back.
  freeze(): { size: number; parts: BlobPart[] } {
    const frozen = { size: this.size, parts: this.parts() }
    this.top = layerOver(this.top, this.size)
    this.unsaved = 0
    return frozen
  }

  settled(stored: Stored): void { this.top.under = stored }

  failed(): void {
    const below = this.top.under as Layer
    cut(below.pages, this.top.limit)
    for (const [n, page] of this.top.pages) below.pages.set(n, page)
    this.top = { pages: below.pages, limit: Math.min(below.limit, this.top.limit), under: below.under }
    this.unsaved = 0
    for (const page of this.top.pages.values()) this.unsaved += page.length
  }

  *segments(from: number, to: number): Generator<Segment> { yield* segmentsOf(this.top, from, to) }
}

const ZEROS = new Uint8Array(1024 * 1024)

// Drops what the pages hold at `size` and past it; returns how many bytes that freed.
function cut(pages: Map<number, Uint8Array>, size: number): number {
  let freed = 0
  for (const [n, page] of pages) {
    const keep = size - n * PAGE
    if (keep >= page.length) continue
    if (keep <= 0) { pages.delete(n); freed += page.length }
    else { pages.set(n, page.slice(0, keep)); freed += page.length - keep }
  }
  return freed
}

function* segmentsOf(layer: Layer, from: number, to: number): Generator<Segment> {
  let pos = from
  while (pos < to) {
    const n = Math.floor(pos / PAGE)
    const page = layer.pages.get(n)
    if (page) {
      const start = n * PAGE
      const end = Math.min(to, start + PAGE)
      const have = Math.min(end, start + page.length)
      if (pos < have) yield { kind: 'memory', bytes: page.subarray(pos - start, have - start) }
      if (Math.max(pos, have) < end) yield { kind: 'zeros', length: end - Math.max(pos, have) }
      pos = end
      continue
    }
    // A run of pages this layer doesn't have: one read, however long it is.
    let end = layer.pages.size === 0 ? to : Math.min(to, (n + 1) * PAGE)
    while (end < to && !layer.pages.has(end / PAGE)) end = Math.min(to, end + PAGE)
    const seen = Math.max(pos, Math.min(end, layer.limit))
    if (pos < seen) {
      if (isLayer(layer.under)) yield* segmentsOf(layer.under, pos, seen)
      else if (layer.under) yield { kind: 'disk', stored: layer.under, from: pos, to: seen }
      else yield { kind: 'zeros', length: seen - pos }
    }
    if (seen < end) yield { kind: 'zeros', length: end - seen }
    pos = end
  }
}

// --- The tree ----------------------------------------------------------------
export const MARKER_TYPE = 'application/x-directory'

/** What an object holds besides its name. */
export type ObjectState = {
  data: FileData
  contentType: string
  metadata: Record<string, string>
  /** '' until the content is stored. */
  etag: string
  mtime: number
}

export type FileNode = ObjectState & {
  kind: 'file'
  /** '' for a folder's marker, whose parent is the folder itself. */
  name: string
  /** null once the file is gone; an open file descriptor can still hold it. */
  parent: FolderNode | null
  /** Ids the index still has this file's stored data under (it was moved). Kept until the move is stored. */
  from?: Set<string>
}

export type FolderNode = {
  kind: 'folder'
  name: string
  /** null for a bucket. */
  parent: FolderNode | null
  children: Map<string, TreeNode>
  /** The empty object "<folder>/" that keeps a folder without files. */
  marker: FileNode | null
  /** The object with the folder's own name: S3 allows `a` beside `a/b`. It shows again when the folder goes. */
  shadow: FileNode | null
  mtime: number
  /** Buckets: when it was made, and the keys that can't be paths. */
  createdAt?: number
  unnamed?: Set<string>
}

export type TreeNode = FileNode | FolderNode

export type TreeErrorCode =
  | 'ENOENT' | 'EEXIST' | 'ENOTDIR' | 'EISDIR' | 'ENOTEMPTY' | 'EPERM' | 'EBUSY' | 'EINVAL' | 'ENAMETOOLONG'

export class TreeError extends Error {
  constructor(readonly code: TreeErrorCode, readonly path: string, message?: string) {
    super(message ?? code)
    this.name = 'TreeError'
  }
}

const names = (path: string): string[] => path.split('/').filter(Boolean)

/** The id of everything in a folder starts with this. */
export const folderId = (folder: FolderNode): string => `${folder.parent ? folderId(folder.parent) : ''}${folder.name}/`

/** "bucket/key" of a file that is in the tree. */
export const objectId = (file: FileNode): string => folderId(file.parent as FolderNode) + file.name

export class ObjectTree {
  readonly buckets = new Map<string, FolderNode>()
  /** Object ids and bucket names that differ from what is stored. */
  readonly dirty = new Set<string>()

  // --- Looking things up -------------------------------------------------------
  /** The file or folder at a path relative to the mount ('/' is null: the mount itself). */
  lookup(path: string): TreeNode | null { return this.walk(names(path), path) }

  private walk([bucket, ...rest]: string[], path: string): TreeNode | null {
    if (bucket === undefined) return null
    let node: TreeNode | undefined = this.buckets.get(bucket)
    for (const name of rest) {
      if (!node) break
      if (node.kind === 'file') throw new TreeError('ENOTDIR', path)
      node = node.children.get(name)
    }
    if (!node) throw new TreeError('ENOENT', path)
    return node
  }

  list(path: string): string[] {
    const node = this.lookup(path)
    if (!node) return [...this.buckets.keys()]
    if (node.kind === 'file') throw new TreeError('ENOTDIR', path)
    return [...node.children.keys()]
  }

  /** The object with exactly this id: a file, a folder's marker, or a file hidden by a folder. */
  objectAt(id: string): FileNode | undefined {
    const slash = id.indexOf('/')
    const root = this.buckets.get(id.slice(0, slash))
    if (slash < 0 || !root) return undefined
    const segments = id.slice(slash + 1).split('/')
    const name = segments.pop() as string
    const folder = folderAt(root, segments)
    return folder && (name === '' ? folder.marker ?? undefined : fileIn(folder, name))
  }

  /** Every object in a folder and below it: files, markers, and files hidden by folders. */
  *objects(folder: FolderNode): Generator<FileNode> {
    if (folder.marker) yield folder.marker
    for (const child of folder.children.values()) {
      if (child.kind === 'file') { yield child; continue }
      if (child.shadow) yield child.shadow
      yield* this.objects(child)
    }
  }

  isAttached(file: FileNode): boolean {
    let folder = file.parent
    while (folder?.parent) folder = folder.parent
    return folder !== null && this.buckets.get(folder.name) === folder
  }

  // --- Changes from the storage API and other tabs -------------------------------
  addBucket(name: string, createdAt: number): void {
    this.dirty.delete(name)
    const known = this.buckets.get(name)
    if (known) { known.createdAt = createdAt; return }
    this.buckets.set(name, bucketNode(name, createdAt))
  }

  removeBucket(name: string): void {
    this.buckets.delete(name)
    this.dirty.delete(name)
    for (const id of this.dirty) if (id.startsWith(`${name}/`)) this.dirty.delete(id)
  }

  /** An object as it is stored now. A file already in the tree keeps its node, so open files follow it. */
  put(bucket: string, key: string, state: ObjectState): void {
    const root = this.buckets.get(bucket)
    if (!root) return
    this.dirty.delete(`${bucket}/${key}`)
    const isMarker = key.endsWith('/')
    const segments = keySegments(key)
    if (!segments || (isMarker && state.data.size > 0)) { root.unnamed?.add(key); return }
    root.unnamed?.delete(key)
    const name = isMarker ? '' : segments.pop() as string
    const folder = makeFolders(root, segments, state.mtime)
    const known = isMarker ? folder.marker : fileIn(folder, name)
    folder.mtime = Math.max(folder.mtime, state.mtime)
    if (known) { Object.assign(known, state); known.from = undefined; return }
    const file: FileNode = { kind: 'file', name, parent: folder, ...state }
    const there = folder.children.get(name)
    if (isMarker) folder.marker = file
    else if (there?.kind === 'folder') there.shadow = file
    else folder.children.set(name, file)
  }

  /** An object that is gone. Its folder goes with it when nothing else is in it, as in S3. */
  remove(bucket: string, key: string): void {
    const root = this.buckets.get(bucket)
    const id = `${bucket}/${key}`
    this.dirty.delete(id)
    if (!root || root.unnamed?.delete(key)) return
    const file = this.objectAt(id)
    if (!file) return
    let folder = file.parent as FolderNode
    detach(file)
    while (folder.parent && folder.children.size === 0 && !folder.marker) {
      const parent: FolderNode = folder.parent
      dropFolder(folder)
      folder = parent
    }
  }

  /** Every key of a bucket the tree knows, the ones without a path included. */
  *keys(bucket: string): Generator<string> {
    const root = this.buckets.get(bucket)
    if (!root) return
    for (const file of this.objects(root)) yield objectId(file).slice(bucket.length + 1)
    yield* root.unnamed ?? []
  }

  // --- Changes from the vfs ------------------------------------------------------
  mkdir(path: string, now: number): void {
    const [bucket, ...rest] = names(path)
    if (bucket === undefined) throw new TreeError('EEXIST', path)
    if (rest.length === 0) {
      if (this.buckets.has(bucket)) throw new TreeError('EEXIST', path)
      if (!isValidBucketName(bucket)) {
        throw new TreeError('EINVAL', path, 'A folder here is a bucket: its name needs 3 to 63 lowercase letters, digits, dots or hyphens')
      }
      this.buckets.set(bucket, bucketNode(bucket, now))
      this.dirty.add(bucket)
      return
    }
    const { folder, name } = this.place(path)
    if (folder.children.has(name)) throw new TreeError('EEXIST', path)
    checkId(`${folderId(folder)}${name}/`, path)
    const made: FolderNode = { kind: 'folder', name, parent: folder, children: new Map(), marker: null, shadow: null, mtime: now }
    folder.children.set(name, made)
    folder.mtime = now
    this.mark(made, now)
  }

  /** A new, empty file. */
  create(path: string, now: number): FileNode {
    if (names(path).length < 2) throw new TreeError('EPERM', path, 'Files go inside a bucket')
    const { folder, name } = this.place(path)
    if (folder.children.has(name)) throw new TreeError('EEXIST', path)
    checkId(folderId(folder) + name, path)
    const file: FileNode = {
      kind: 'file', name, parent: folder, data: new FileData(), contentType: contentTypeFor(name), metadata: {}, etag: '', mtime: now,
    }
    folder.children.set(name, file)
    folder.mtime = now
    this.dirty.add(objectId(file))
    return file
  }

  /** The bytes of a file changed. */
  changed(file: FileNode, now: number): void {
    file.mtime = now
    file.etag = ''
    if (this.isAttached(file)) this.dirty.add(objectId(file))
  }

  unlink(path: string, now: number): FileNode {
    const node = this.lookup(path)
    if (!node || node.kind === 'folder') throw new TreeError('EISDIR', path)
    const folder = node.parent as FolderNode
    this.dirty.add(objectId(node))
    detach(node)
    this.keep(folder, now)
    return node
  }

  rmdir(path: string, now: number): void {
    const node = this.lookup(path)
    if (!node) throw new TreeError('EBUSY', path)
    if (node.kind === 'file') throw new TreeError('ENOTDIR', path)
    if (node.children.size > 0) throw new TreeError('ENOTEMPTY', path)
    if (!node.parent) {
      const hidden = node.unnamed?.size ?? 0
      if (hidden > 0) {
        throw new TreeError('ENOTEMPTY', path, `${hidden} ${hidden === 1 ? 'object' : 'objects'} in this bucket can't be shown as files; delete the bucket in Files`)
      }
      this.buckets.delete(node.name)
      this.dirty.add(node.name)
      return
    }
    const folder = node.parent
    if (node.marker) { this.dirty.add(folderId(node)); node.marker.parent = null }
    dropFolder(node)
    this.keep(folder, now)
  }

  /** As the vfs's other backends: replaces a file, never a folder. */
  rename(from: string, to: string, now: number): void {
    const node = this.lookup(from)
    const target = names(to)
    if (!node) throw new TreeError('EBUSY', from)
    if (from === to) return
    if (`${to}/`.startsWith(`${from}/`)) throw new TreeError('EBUSY', from)
    if (!node.parent) throw new TreeError('EPERM', from, "A bucket can't be renamed")
    if (target.length < 2) throw new TreeError('EPERM', to, 'Files and folders go inside a bucket')
    const { folder, name } = this.place(to)
    const there = folder.children.get(name)
    if (there?.kind === 'folder') throw new TreeError('EPERM', to)
    if (there && node.kind === 'folder') throw new TreeError('ENOTDIR', to)

    // Every object it holds moves to a new key, and the index keeps the old ones until that is stored.
    const moved = node.kind === 'file' ? [node] : [...this.objects(node)]
    const oldIds = moved.map(objectId)
    const oldBase = node.kind === 'file' ? objectId(node) : folderId(node)
    const newBase = `${folderId(folder)}${name}${node.kind === 'file' ? '' : '/'}`
    for (const id of oldIds) checkId(newBase + id.slice(oldBase.length), to)

    if (there) detach(there as FileNode)
    const left = node.parent
    if (node.kind === 'file') {
      left.children.delete(node.name)
      if (node.contentType === contentTypeFor(node.name)) node.contentType = contentTypeFor(name)
    } else dropFolder(node)
    node.name = name
    node.parent = folder
    folder.children.set(name, node)
    for (const [i, file] of moved.entries()) {
      ;(file.from ??= new Set()).add(oldIds[i])
      this.dirty.add(oldIds[i])
    }
    for (const file of moved) this.dirty.add(objectId(file))
    folder.mtime = now
    this.keep(left, now)
  }

  // The folder a path would go into, and its name there.
  private place(path: string): { folder: FolderNode; name: string } {
    const segments = names(path)
    const name = segments.pop() as string
    const folder = this.walk(segments, path)
    if (!folder || folder.kind === 'file') throw new TreeError('ENOTDIR', path)
    if (!isValidName(name)) throw new TreeError('EINVAL', path, 'Not a valid file name')
    return { folder, name }
  }

  private mark(folder: FolderNode, now: number): void {
    folder.marker = {
      kind: 'file', name: '', parent: folder, data: new FileData(), contentType: MARKER_TYPE, metadata: {}, etag: '', mtime: now,
    }
    this.dirty.add(folderId(folder))
  }

  // A folder an app has emptied stays, as in any file system, so it needs a marker.
  private keep(folder: FolderNode, now: number): void {
    folder.mtime = now
    if (folder.parent && folder.children.size === 0 && !folder.marker) this.mark(folder, now)
  }
}

const bucketNode = (name: string, createdAt: number): FolderNode => ({
  kind: 'folder', name, parent: null, children: new Map(), marker: null, shadow: null, mtime: createdAt, createdAt, unnamed: new Set(),
})

function checkId(id: string, path: string): void {
  if (!isValidKey(id.slice(id.indexOf('/') + 1))) throw new TreeError('ENAMETOOLONG', path, 'The path is too long')
}

function folderAt(root: FolderNode, segments: string[]): FolderNode | undefined {
  let folder: FolderNode = root
  for (const name of segments) {
    const child = folder.children.get(name)
    if (child?.kind !== 'folder') return undefined
    folder = child
  }
  return folder
}

function fileIn(folder: FolderNode, name: string): FileNode | undefined {
  const child = folder.children.get(name)
  return child?.kind === 'folder' ? child.shadow ?? undefined : child
}

// The folders along a key; a file in the way becomes the folder's hidden twin.
function makeFolders(root: FolderNode, segments: string[], mtime: number): FolderNode {
  let folder = root
  for (const name of segments) {
    const child = folder.children.get(name)
    if (child?.kind === 'folder') { folder = child; continue }
    const made: FolderNode = { kind: 'folder', name, parent: folder, children: new Map(), marker: null, shadow: child ?? null, mtime }
    folder.children.set(name, made)
    folder = made
  }
  return folder
}

function detach(file: FileNode): void {
  const folder = file.parent as FolderNode
  if (file.name === '') folder.marker = null
  else {
    const child = folder.children.get(file.name)
    if (child?.kind === 'folder') child.shadow = null
    else folder.children.delete(file.name)
  }
  file.parent = null
}

// Takes a folder out of its parent; a file it was hiding shows again.
function dropFolder(folder: FolderNode): void {
  const parent = folder.parent as FolderNode
  parent.children.delete(folder.name)
  if (folder.shadow) { parent.children.set(folder.name, folder.shadow); folder.shadow = null }
  folder.parent = null
}
