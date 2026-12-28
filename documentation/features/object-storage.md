# Object Storage

**Source:** `src/kernel/object-storage.ts` (the service), `src/kernel/object-keys.ts` (names, keys, listing), `src/kernel/object-mount.ts` and `object-tree.ts` (the folder at `/mnt/objects`)
**API:** `platform.host.getObjectStorage()`, and `fs` under `/mnt/objects`
**In Files:** the sidebar's Object Storage section, or `openWindow('explorer', 'objects://')`
**Tests:** `testing/scripts/test-object-storage.mjs` (the service and Files), `test-object-mount.mjs` (the folder), `test-object-mount-apps.mjs` (apps on it); unit tests `src/kernel/object-{keys,tree,mount}.test.ts`

A second store beside the virtual filesystem, for files that are too big for it. It follows Amazon S3's model: buckets hold objects, and each object has a key.

| | Virtual filesystem | Object Storage |
|---|---|---|
| Data lives in | IndexedDB, with a full copy in memory | The origin private file system (OPFS), on disk |
| Access | Synchronous `fs` | Asynchronous, S3-style, and `fs` under `/mnt/objects` |
| Named by | A path: `/home/user1/a.txt` | A bucket and a key: `photos`, `2026/a.jpg` |
| Practical limit | Memory | The browser's quota for the site |

Every bucket is also a folder of the vfs, `/mnt/objects/<bucket>`, so apps and the terminal open and save objects like any other file (see [As a folder](#as-a-folder-mntobjects)). The API itself has no folders: a "folder" is a key prefix that ends in `/`.

## Using it

```javascript
const objects = platform.host.getObjectStorage();
if (!objects?.isSupported()) return; // no OPFS in this browser

await objects.createBucket('videos');
await objects.putObject('videos', 'trip/day1.mp4', file, {
  onProgress: (written, total) => { /* … */ },
  signal: controller.signal,
});

// The body is a File that is read from disk as it's used, so this doesn't load the video.
const { body, contentType, etag } = await objects.getObject('videos', 'trip/day1.mp4');
video.src = URL.createObjectURL(body);

// One folder level: objects, plus the "folders" as common prefixes.
const page = await objects.listObjects('videos', { prefix: 'trip/', delimiter: '/' });
```

## Methods

Every method except `isSupported` and `subscribe` returns a promise.

### Buckets

| Method | Notes |
|---|---|
| `listBuckets()` | `{ name, createdAt, objects, bytes }` for each, in name order |
| `createBucket(name)` | |
| `headBucket(name)` | |
| `deleteBucket(name, { force })` | Refuses a bucket with objects in it (`BucketNotEmpty`) unless `force` |

### Objects

| Method | Notes |
|---|---|
| `putObject(bucket, key, body, options)` | `body`: a string, `Blob`/`File`, `ArrayBuffer`, typed array or `ReadableStream`. Options: `contentType`, `metadata`, `ifNoneMatch: '*'` (don't replace), `onProgress`, `signal` |
| `getObject(bucket, key)` | The object's info plus `body`, a disk-backed `File` |
| `headObject(bucket, key)` | `{ bucket, key, size, contentType, etag, lastModified, metadata }` |
| `deleteObject(bucket, key)` | `{ deleted }`: deleting a missing key isn't an error |
| `deleteObjects(bucket, keys)` | `{ deleted: [keys] }` |
| `copyObject(srcBucket, srcKey, dstBucket, dstKey, options)` | Options: `ifNoneMatch: '*'`, `metadata`, `contentType` |
| `listObjects(bucket, options)` | Options: `prefix`, `delimiter`, `startAfter`, `continuationToken`, `maxKeys` (up to 1000). Returns `{ objects, prefixes, isTruncated, nextContinuationToken }` |

### Beyond S3

A general-purpose S3 bucket can't rename an object. Here moves and renames are cheap, because they only edit the index.

| Method | Notes |
|---|---|
| `moveObject(srcBucket, srcKey, dstBucket, dstKey, options)` | Keeps the date and etag |
| `movePrefix(…)`, `copyPrefix(…)` | A whole folder: `(srcBucket, 'a/', dstBucket, 'b/', options)`. Returns `{ count, bytes }` |
| `deletePrefix(bucket, prefix)` | |
| `usage()` | `{ buckets, objects, bytes, disk }`, see [Size](#size) |
| `pathOf(bucket, key?)` | The object's file under `/mnt/objects` (no key: the bucket's folder), or `null` when the key can't be a path |
| `locate(path)` | The `{ bucket, key }` of a path under `/mnt/objects` (the folder itself: bucket `''`), or `null` |
| `subscribe(listener)` | Returns a function that unsubscribes, see [Changes](#changes) |
| `gc({ minAgeMs })` | Removes data files nothing refers to. The service runs it by itself a minute after its first use |

## Names and limits

- **Buckets:** S3's rules. 3 to 63 characters from `a-z 0-9 . -`, a letter or digit at both ends, no `..`, and not shaped like an IP address.
- **Keys:** 1 to 1024 bytes of UTF-8 with no control characters. Anything else goes, including `..`, so **a key is not a safe path**. See [Security](#security).
- **Metadata:** string values, 2 KB in all.
- **Content type:** the one given, else the body's, else a guess from the key's extension.
- **ETag:** random, and new on every put. It isn't an MD5 of the data.

## Errors

Rejections are `ObjectStorageError`s with a `code`, S3's own where it has one:

`NoSuchBucket`, `NoSuchKey`, `BucketAlreadyExists`, `BucketNotEmpty`, `InvalidBucketName`, `InvalidKey`, `InvalidArgument`, `InvalidMove` (a folder into itself), `PreconditionFailed` (`ifNoneMatch: '*'` and the key is taken; `conflicts` lists the keys), `QuotaExceeded`, `NotSupported`, `Aborted`.

## Changes

`subscribe(listener)` reports every change, including those made in other tabs of the site:

```javascript
const stop = objects.subscribe((change) => {
  // { kind: 'bucket', action: 'create' | 'delete', bucket }
  // { kind: 'objects', action: 'put' | 'delete', bucket, keys }
});
```

`keys` is left out when more than 1000 changed at once, so treat a missing `keys` as "anything in this bucket".

## As a folder: /mnt/objects

The kernel mounts every bucket at `/mnt/objects/<bucket>`. An object is a file there, and the `/`s in its key are folders. Files, Notepad, the Terminal and every other app use these files without knowing they're objects.

```javascript
const fs = platform.host.getFS();
fs.readFileSync('/mnt/objects/videos/trip/notes.txt', 'utf8');
fs.writeFileSync('/mnt/objects/videos/trip/notes.txt', 'day 1');    // stored in the bucket
objects.pathOf('videos', 'trip/notes.txt');                          // '/mnt/objects/videos/trip/notes.txt'
objects.locate('/mnt/objects/videos/trip/notes.txt');                // { bucket: 'videos', key: 'trip/notes.txt' }
```

- **What shows:**
  - A folder marker (`trip/`) is a folder.
  - When a key is both a file and a folder (`a` and `a/b`), the folder shows.
  - A key that can't be a path isn't in the folder: an empty part (`a//b`), `.` or `..`, a backslash, a control character. It stays reachable through the API, and `pathOf` gives `null` for it.
- **The top level:** a folder made there is a new bucket, so its name follows the bucket rules (`EINVAL` otherwise). A file there is refused (`EPERM`).
- **Reading** takes the bytes from disk, only those asked for:
  - A 4 KB read takes under a millisecond.
  - A whole file takes about 0.4 s per 64 MB (2 s per 256 MB), and the page doesn't respond meanwhile.
  - Read large files in pieces (`readSync` with a position), or use `fs.openAsBlob`.
- **Before a file is read,** it has to be opened on disk, which only an asynchronous call can do:
  - The 5000 newest files are opened at boot, and others when their folder is listed.
  - A synchronous read before that fails with `EAGAIN` ("try again in a moment"), and a `vfs:changed` event for its folder follows once it's open.
  - Asynchronous calls (`fs.readFile`, `fs.open` with a callback) wait for it. Files opens a file that way before handing it to an app.
- **Writing:**
  - A change shows at once. It's kept in memory and stored right after, in the background: new data goes to a new blob, then one index transaction covers every changed file.
  - A file of 8 MB or more that keeps changing is stored at intervals, not after every change.
  - While a change isn't stored yet, closing the page asks first. `fs.whenFlushed()` waits for it.
  - What couldn't be stored (no space, for example) stays in memory and is tried again, and a notice says so. Writes are refused with `ENOSPC` beforehand when the browser's quota is plainly too small.
- **Size limits:** a file over 2 GB can't be read whole (`EFBIG`), and over about 512 MB not as a string. Pieces and `openAsBlob` work at any size.
- **Two writers:**
  - The storage API and the folder always agree. An API call first waits for changes made in the folder, and what it changes is in the folder before it resolves.
  - Other tabs' changes arrive as events.
  - Two tabs changing the same file: the one stored last wins. If another tab replaced or deleted a file while this tab had unsaved changes to part of it, the other tab's version stands, and a notice says the change couldn't be saved.
- **`fs.openAsBlob(path, { type })`** gives a mounted file as a `File` read from disk as it's used: for `<video>`, uploads and other Blob consumers, at any size. For other vfs files it's a `File` of their bytes.
- **Copying in without a copy in memory:** `putObject` takes a `ReadableStream` (from any frame; bodies are told apart
  by shape, not class), and `fs.openReadStream(path)` gives one for any vfs file. Files uses it for Paste, drops and
  **Copy to Object Storage…** (on vfs files and folders), so a file on a remote mount (`/mnt/ssh`) goes from the machine
  to disk piece by piece. Remote Machines' **Save to Object Storage…** (and Save to Files… into `/mnt/objects`) does the
  same. Test: `testing/scripts/test-remote-to-object-storage.mjs`.
- **The service worker** serves mounted files at `/(sw)/mnt/objects/…` with byte ranges (`206`, `416`), and the same `CSP: sandbox` and `nosniff` headers as every vfs file.
- **An existing `/mnt/objects` folder** from before the mount is moved to `/mnt/objects-old` at boot, so nothing in it is hidden.

## Size

`usage()` gives two figures, and they can differ:

- **`bytes`** is the sum of the objects' sizes. Copies count again, although they share their data.
- **`disk`** is what the browser reports for the private file system (`navigator.storage.estimate().usageDetails.fileSystem`). Only Chromium reports it.

The Memory widget shows `disk` when there is one, else `bytes`.

## How it's stored

- **Data:** one file per blob, at `object-storage/blobs/<2 hex>/<32 hex id>` in OPFS. A blob never changes: replacing an object writes a new blob, so a reader is never handed half-written data.
- **Index:** the IndexedDB database `wos-object-storage`, with the buckets (and their counters) and the objects.
- **Copies share one blob.** The blob goes when the last object that uses it goes.
- **Crashes:** a put that never finished leaves a blob without an object, which `gc()` removes later. Writers hold a shared Web Lock and `gc()` an exclusive one, so it never removes a put in progress in another tab.

## In Files

Locations look like `objects://bucket/folder/`, and an object is `objects://bucket/folder/file.txt`.

- **Sidebar:** All Buckets and each bucket. Every bucket is a drop target.
- **Moving between the vfs and a bucket:** drag either way, or Cut / Copy and Paste. A move deletes the source only after the copy is written.
- **From the computer:** drop files or folders, or use the upload button. Files are streamed to disk, with progress and Cancel in the status bar.
- **Folders:** New Folder writes a zero-byte marker object whose key ends in `/`, as S3 consoles do, so an empty folder stays.
- **Opening an object** opens its file in the mount, so what the app saves goes back into the bucket.
  - Media Player plays from disk at any size.
  - An app that reads the whole file (Notepad, the image viewer, …): Files asks above 300 MB and refuses above 1 GB.
  - An object whose key can't be a path can't be opened: rename it, or download it.
- **Menus:** objects have Edit, Run (scripts, after the usual question), Run in Python and Open with, as files do. Buckets and folders have Open in Notepad, and a location's background menu has Open Folder in Notepad.
- **Paths:** the details pane and Properties show an item's path in the mount. Opening a `/mnt/objects/…` folder in Files shows its storage location, and Up from Object Storage goes to `/mnt`.
- **Into the vfs:** Files asks above 300 MB and refuses above 1 GB, since the vfs would hold it in memory. Download works at any size.

Drags carry `application/x-wos-objects`, a JSON array of `objects://` URIs, which Files reads first. Items that have a path also carry it, as `application/x-vfs-path` (and `application/x-vfs-paths` for several), so other apps' drop targets take the file itself. Files treats a dragged path from the mount as the object, so a move stays an index edit.

## Security

- **Who can call it:** anything with a platform, which means vfs apps, widgets, compiled apps and first-party pages. The OS trusts every app you install (see [security](../security/README.md)), so there is no permission per app, and any of them can read every bucket.
- **Sandboxed pages can't:** they have no platform, and the browser refuses OPFS and IndexedDB to an opaque origin. A page opened from a bucket (`.html` outside `/opt/apps`) reads its own folder through the IPC bus, as anywhere else, but never a whole bucket or `/mnt/objects`: at the top of a bucket it reads only itself.
- **Keys are untrusted names.** Show them as text. To turn one into a vfs path, use `pathPolicy.safeJoin` and refuse kernel-owned targets, as `archiveEntryPath` does in Files: `../../etc/x` is a valid key. Files leaves such objects in storage and says so.
- **Nothing in storage is run by opening it.** Its files follow the normal open policy (D10): a script opens in Notepad, and a page in the sandboxed viewer. Run asks first, as for any script outside the system folders.

## Worth knowing

- **Not in backups:** Settings › VFS Snapshot leaves `/mnt/objects` out, and restoring one doesn't write into it.
- **Not searched:** Spotlight doesn't look in `/mnt`, and Files' search of a vfs folder doesn't go into the mount (listing a folder there opens its files on disk). Searching a storage location searches its keys.
- **Memory:** an app that reads a whole file holds all of it while the file is open, as it would for any vfs file.
- **Best-effort storage:** the OS doesn't ask the browser for persistent storage by itself, so when the disk is nearly full the browser may clear the site's data. That would take the vfs and Object Storage together. Settings › Storage has "Ask to keep" (`navigator.storage.persist()`); the browser decides.
- **Settings › Storage** shows the buckets, objects and size (`usage()`), what the site uses of the browser's quota, and whether storage is persistent.
- **Browser support:** it needs OPFS with `createWritable`. Without it `isSupported()` is false, and Files and the widget hide it. Only Chromium has been tested.
