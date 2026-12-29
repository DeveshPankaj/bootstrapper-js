const platform = window.platform;
const fs = platform.host.getFS();

const React = platform.getService("React");
const { createRoot } = platform.getService("ReactDOM");
const { DESKTOP_PATH, appendStyleSheet, getFileExtension, mountLocalDirectory } = platform.getService("utils");
const { DESKTOP_CONTAINER_CLASS, WINDOWS_CONTAINER_CLASS } = platform.getService("window-manager");

const MOUNT_PATH = '/mnt';

const NAV_SHORTCUTS = [
  { label: 'Home', path: DESKTOP_PATH, icon: 'home' },
  { label: 'Mounted', path: MOUNT_PATH, icon: 'drive_folder_upload' },
  { label: 'Root', path: '/', icon: 'dns' },
];

// Resolves `.`/`..`/`//` segments without delegating to fs.realpathSync, since
// MountableFileSystem's realpathSync returns paths relative to the mounted
// filesystem's own root (e.g. realpathSync('/tmp') => '/') instead of the
// global path.
const normalizePath = (path) => {
  const parts = path.split('/').filter((p) => p && p !== '.');
  const result = [];
  for (const part of parts) {
    if (part === '..') result.pop();
    else result.push(part);
  }
  return '/' + result.join('/');
};

// Splits a normalized path into breadcrumb segments, each carrying the
// absolute path it represents (Finder-style path bar).
const getBreadcrumbs = (path) => {
  const parts = path.split('/').filter(Boolean);
  const crumbs = [{ name: 'Root', path: '/' }];
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
};

// Context-menu entries (audit KRN-3/WIN-2/APP-1, decisions.md D9): what an entry
// does is a function over values — the layout's ContextMenuItem `onSelect` —
// so no file name is ever turned into DSL source. `children` makes an "Open with" group.
const toContextMenuItems = (entries) => entries.map((entry) =>
  entry.divider ? { id: entry.id, type: 'divider', title: '' }
    : entry.children ? { id: entry.id, type: 'group', title: entry.title, children: toContextMenuItems(entry.children) }
      : { id: entry.id, type: 'action', title: entry.title, onSelect: entry.run });

// "Run" for scripts (decisions.md D10): opening a .js/.run file only views it;
// running it is this explicit action. host.runFile asks for confirmation naming
// the file when it lives outside the system folders (/bin, /usr/bin, /opt/apps).
// A .run script gets its folder as `$args[0]`, like a command run from a shell.
const SCRIPT_EXTS = new Set(['js', 'run']);
const runScript = (path) => {
  const report = (e) => platform.host.callCommand('notify', { title: 'Run failed', body: `${path.split('/').pop()}: ${(e && e.message) || e}`, duration: 4000 });
  try {
    const result = platform.host.runFile(platform, path, [path.split('/').slice(0, -1).join('/') || '/']);
    if (result && typeof result.catch === 'function') result.catch(report);
    return result;
  } catch (e) { report(e); }
};

// ── ZIP support via fflate v0.8.2 ─────────────────────────────────────────
// fflate source: https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js
let _fflate = null;
const loadFflate = () => {
  if (_fflate) return _fflate;
  try {
    const code = fs.readFileSync('/usr/lib/fflate.min.js', 'utf8');
    const mod = { exports: {} };
    new Function('module', 'exports', code)(mod, mod.exports);
    _fflate = mod.exports;
  } catch (e) {
    throw new Error('fflate not available: ' + e.message);
  }
  return _fflate;
};

// Where an archive entry may be written (audit BOOT-8/APP-3, decisions.md D6):
// pathPolicy.safeJoin keeps it inside destDir — it refuses absolute names, '..',
// backslashes and control characters — and an entry may not land on a
// kernel-owned path (/etc, /bin, /opt, /.initd.run, ~/initd.run, …) unless the
// user is extracting inside one already. Throws otherwise.
const archiveEntryPath = (destDir, name) => {
  const { safeJoin, isKernelOwned, PathPolicyError } = platform.host.pathPolicy;
  const target = safeJoin(destDir, name);
  if (isKernelOwned(target) && !isKernelOwned(destDir)) throw new PathPolicyError(`protected path: ${target}`);
  return target;
};

// Returns { count, skipped }: entries that would escape destDir are not written.
const extractZip = (zipPath, destDir) => {
  const fflate = loadFflate();
  const data = fs.readFileSync(zipPath);
  const uint8 = new Uint8Array(data.buffer ?? data);
  const entries = fflate.unzipSync(uint8);
  let count = 0;
  const skipped = [];
  for (const [name, content] of Object.entries(entries)) {
    if (name.endsWith('/')) continue;
    let fullPath;
    try { fullPath = archiveEntryPath(destDir, name); }
    catch (_) { skipped.push(name); continue; }
    const parentDir = fullPath.split('/').slice(0, -1).join('/');
    try { fs.mkdirSync(parentDir, { recursive: true }); } catch (_) {}
    fs.writeFileSync(fullPath, Buffer.from(content));
    count++;
  }
  return { count, skipped };
};

// Notification for an extraction, naming (quoted, shortened) any refused entries.
const extractNotice = ({ count, skipped }) => {
  const body = `${count} file${count !== 1 ? 's' : ''} extracted`;
  if (!skipped.length) return { title: 'Extracted', body, duration: 3000 };
  const names = skipped.slice(0, 5).map((n) => JSON.stringify(n.length > 80 ? n.slice(0, 77) + '…' : n)).join(', ');
  return {
    title: 'Extracted — unsafe entries skipped',
    body: `${body}. Skipped ${skipped.length} entr${skipped.length !== 1 ? 'ies' : 'y'} that would land outside the folder or on a system path: ${names}${skipped.length > 5 ? ', …' : ''}`,
    duration: 10000,
  };
};

const addToZip = (zipFiles, vfsPath, zipEntryName) => {
  try {
    const stat = fs.statSync(vfsPath);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(vfsPath);
      if (entries.length === 0) {
        zipFiles[zipEntryName + '/'] = [new Uint8Array(0), { level: 0 }];
      }
      for (const e of entries) addToZip(zipFiles, `${vfsPath}/${e}`, `${zipEntryName}/${e}`);
    } else {
      const data = fs.readFileSync(vfsPath);
      zipFiles[zipEntryName] = [new Uint8Array(data.buffer ?? data), { level: 6 }];
    }
  } catch (_) {}
};

const compressToZip = (vfsPath, outputPath) => {
  const fflate = loadFflate();
  const zipFiles = {};
  const baseName = vfsPath.split('/').pop();
  addToZip(zipFiles, vfsPath, baseName);
  const zipped = fflate.zipSync(zipFiles);
  fs.writeFileSync(outputPath, Buffer.from(zipped));
};
const copyEntry = (src, dest) => {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    fs.readdirSync(src).forEach(name => copyEntry(`${src}/${name}`, `${dest}/${name}`));
  } else {
    fs.writeFileSync(dest, fs.readFileSync(src));
  }
};

// Downloads a vfs file to the user's device: read raw bytes (works for both
// text and binary), wrap in a Blob, and trigger a real browser download via a
// temporary <a download> click. 100% local - no vfs network operations.
const downloadFile = (path) => {
  try {
    const data = fs.readFileSync(path);
    const name = path.split('/').filter(Boolean).pop() || 'download';
    const blob = new Blob([data]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    platform.host.callCommand('notify', { title: 'Download failed', body: e.message || String(e), duration: 4000 });
  }
};

// Human-readable file size, e.g. "3.4 KB".
const fmtBytes = (n) => {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
};
// ──────────────────────────────────────────────────────────────────────────

// ── Object Storage ─────────────────────────────────────────────────────────
// platform.host.getObjectStorage(): an S3-like store beside the vfs. Buckets hold objects kept on
// disk (OPFS), not in memory (documentation/features/object-storage.md). Files shows it at
// objects://<bucket>/<prefix> locations. A folder is a key prefix ending in "/"; an empty one is
// kept by a zero-byte marker object whose key is the prefix itself, as S3 consoles do.
// Every bucket is also a vfs folder, /mnt/objects/<bucket> (the mount), and an object whose key
// can be a path is a file there: opening one opens that file, and apps save into the bucket.
// Files shows those folders as this storage view (storageUriOfPath).
// Keys are untrusted names (any app can write any key): they're shown as text, and a key becomes
// a path outside the mount only through archiveEntryPath (pathPolicy.safeJoin plus the
// kernel-owned check).
const STORAGE_ROOT = 'objects://';
const OBJECTS_PATH = '/mnt/objects';
const OBJECTS_MIME = 'application/x-wos-objects';
const FOLDER_TYPE = 'application/x-directory';
// What moves into the vfs is held in memory: ask above 300 MB, refuse above 1 GB. The same goes
// for opening a file in an app that reads it whole.
const VFS_ASK_BYTES = 300 * 1024 * 1024;
const VFS_MAX_BYTES = 1024 * 1024 * 1024;
const STORAGE_LIST_LIMIT = 5000;
const STORAGE_THUMB_MAX = 25 * 1024 * 1024;
const STORAGE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']);
const storage = typeof platform.host.getObjectStorage === 'function' ? platform.host.getObjectStorage() : undefined;
const storageReady = !!(storage && storage.isSupported());

const notify = (title, body = '', duration = 3000) => platform.host.callCommand('notify', { title, body, duration });
const errorText = (e) => (e && e.message) || String(e);
const isAbort = (e) => !!e && (e.code === 'Aborted' || e.name === 'AbortError');
const abortError = () => Object.assign(new Error('Cancelled'), { code: 'Aborted' });

const isStorageUri = (p) => typeof p === 'string' && p.startsWith(STORAGE_ROOT);
// objects:// → { bucket: null, key: '' }; objects://b/ → { bucket: 'b', key: '' };
// objects://b/a/x.txt → { bucket: 'b', key: 'a/x.txt' }.
const parseStorageUri = (uri) => {
  const rest = uri.slice(STORAGE_ROOT.length);
  if (!rest) return { bucket: null, key: '' };
  const slash = rest.indexOf('/');
  return slash < 0 ? { bucket: rest, key: '' } : { bucket: rest.slice(0, slash), key: rest.slice(slash + 1) };
};
const storageUri = (bucket, key = '') => (bucket ? `${STORAGE_ROOT}${bucket}/${key}` : STORAGE_ROOT);
// A location is the root, a bucket or a folder: its key ends in "/".
const normalizeStorageUri = (uri) => {
  const { bucket, key } = parseStorageUri(uri);
  return bucket ? storageUri(bucket, key && !key.endsWith('/') ? `${key}/` : key) : STORAGE_ROOT;
};
const isFolderKey = (key) => key === '' || key.endsWith('/');
// 'a/b/c.txt' → 'c.txt', 'a/b/' → 'b'.
const keyName = (key) => {
  const k = key.endsWith('/') ? key.slice(0, -1) : key;
  return k.slice(k.lastIndexOf('/') + 1);
};
// The folder a key sits in: 'a/b/c.txt' → 'a/b/', 'a/b/' → 'a/', 'x' → ''.
const parentPrefix = (key) => {
  const k = key.endsWith('/') ? key.slice(0, -1) : key;
  return k.slice(0, k.lastIndexOf('/') + 1);
};
// The name a vfs path or storage URI goes by (clipboard, notices).
const entryName = (p) => {
  if (!isStorageUri(p)) return p.split('/').filter(Boolean).pop() || p;
  const { bucket, key } = parseStorageUri(p);
  return key ? keyName(key) || '/' : bucket || 'Object Storage';
};
// "photo.jpg" → "photo copy.jpg", then "photo copy 2.jpg"; a folder "dir" → "dir copy".
const copyName = (name, n, isFolder) => {
  const suffix = n === 1 ? ' copy' : ` copy ${n}`;
  const dot = isFolder ? -1 : name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
};
const replacePrompt = (name, isFolder) => isFolder
  ? `"${name}" already exists in the destination. Merge, replacing items with the same names?`
  : `"${name}" already exists in the destination. Replace it?`;

const getStorageBreadcrumbs = (uri) => {
  const { bucket, key } = parseStorageUri(uri);
  const crumbs = [{ name: 'Object Storage', path: STORAGE_ROOT, icon: 'cloud' }];
  if (!bucket) return crumbs;
  crumbs.push({ name: bucket, path: storageUri(bucket) });
  let acc = '';
  for (const part of key.split('/').slice(0, -1)) {
    acc += `${part}/`;
    crumbs.push({ name: part || '/', path: storageUri(bucket, acc) });
  }
  return crumbs;
};

const vfsIsDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
// BrowserFS ignores mkdirSync's { recursive }: make each missing level.
const mkdirs = (dir) => {
  let acc = '';
  for (const part of normalizePath(dir).split('/').filter(Boolean)) {
    acc += `/${part}`;
    if (!fs.existsSync(acc)) fs.mkdirSync(acc);
  }
};

// The mount's paths (null without the mount, i.e. a kernel that has none).
const mountedRoot = () => (storageReady && typeof storage.locate === 'function' && storage.locate(OBJECTS_PATH) ? OBJECTS_PATH : null);
// The file or folder of a storage URI, or null when its key can't be a path (an empty part, "..",
// a backslash…): such an object stays reachable here and through the API only.
const pathOfStorageUri = (uri) => {
  const { bucket, key } = parseStorageUri(uri);
  if (!bucket) return mountedRoot();
  return storageReady && typeof storage.pathOf === 'function' ? storage.pathOf(bucket, key) : null;
};
// The storage location or object of a path under the mount, else null.
const storageUriOfPath = (path) => {
  if (!mountedRoot() || typeof path !== 'string') return null;
  const at = storage.locate(path);
  if (!at) return null;
  if (!at.bucket) return STORAGE_ROOT;
  return storageUri(at.bucket, at.key && vfsIsDir(path) ? `${at.key}/` : at.key);
};
// The mount opens a file on disk in the background, and a synchronous read before that fails with
// EAGAIN. An asynchronous open waits for it, so do one before an app reads the file.
const whenOpened = (path) => new Promise((resolve) => {
  try {
    fs.open(path, 'r', (err, fd) => {
      if (err || fd === undefined) { resolve(); return; }
      fs.close(fd, () => resolve());
    });
  } catch (_) { resolve(); }
});

// Every object under a prefix (no delimiter), in key order, up to about `limit`.
const listAllObjects = async (bucket, prefix, limit = Infinity) => {
  const out = [];
  let token;
  do {
    const page = await storage.listObjects(bucket, { prefix, continuationToken: token });
    out.push(...page.objects);
    token = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (token && out.length < limit);
  return out;
};

// Whether bucket/key is taken: the object, or for 'prefix/' anything in that folder.
const storageEntryExists = async (bucket, key) => {
  if (key.endsWith('/')) return (await storage.listObjects(bucket, { prefix: key, maxKeys: 1 })).objects.length > 0;
  try { await storage.headObject(bucket, key); return true; }
  catch (e) { if (e && e.code === 'NoSuchKey') return false; throw e; }
};

// A move or copy inside Object Storage: index edits, no data is copied. Asks before replacing;
// false when nothing was done.
const storageTransfer = async (method, srcBucket, srcKey, dstBucket, dstKey) => {
  try {
    await storage[method](srcBucket, srcKey, dstBucket, dstKey, { ifNoneMatch: '*' });
  } catch (e) {
    if (e && e.code === 'InvalidMove') { alert('Cannot move a folder into itself.'); return false; }
    if (!e || e.code !== 'PreconditionFailed') throw e;
    if (!confirm(replacePrompt(keyName(dstKey), dstKey.endsWith('/')))) return false;
    await storage[method](srcBucket, srcKey, dstBucket, dstKey);
  }
  return true;
};

// Uploads a vfs file or folder to bucket/key (a folder's key ends in "/"). Files are streamed
// (fs.openReadStream): one on a remote mount (/mnt/ssh) comes from the machine piece by piece,
// without a copy in the vfs first. A lazy mount's folder is listed in full first (fs.readdirFresh).
const putVfsEntry = async (path, bucket, key, ctx) => {
  if (ctx.signal.aborted) throw abortError();
  if (vfsIsDir(path)) {
    const prefix = key.endsWith('/') ? key : `${key}/`;
    await storage.putObject(bucket, prefix, new Blob([]), { contentType: FOLDER_TYPE });
    const names = typeof fs.readdirFresh === 'function' ? await fs.readdirFresh(path) : fs.readdirSync(path);
    for (const name of names) await putVfsEntry(`${path}/${name}`, bucket, prefix + name, ctx);
    return;
  }
  ctx.step(keyName(key));
  if (typeof fs.openReadStream === 'function') {
    const { size, stream } = await fs.openReadStream(path, { signal: ctx.signal });
    ctx.progress(0, size);
    await storage.putObject(bucket, key, stream, { signal: ctx.signal, onProgress: (written) => ctx.progress(written, size) });
    return;
  }
  const data = fs.readFileSync(path);
  await storage.putObject(bucket, key, new Blob([data]), { signal: ctx.signal, onProgress: ctx.progress });
};

// What a storage URI covers: one object, or every object in a folder (its marker too).
const planStorageEntry = async (uri) => {
  const { bucket, key } = parseStorageUri(uri);
  if (!bucket || !key) return null; // a bucket itself doesn't go into a folder
  const objects = isFolderKey(key) ? await listAllObjects(bucket, key) : [await storage.headObject(bucket, key)];
  return { bucket, key, objects, bytes: objects.reduce((n, o) => n + o.size, 0) };
};

const confirmVfsSize = (bytes, what) => {
  if (bytes > VFS_MAX_BYTES) {
    alert(`${what} is ${fmtBytes(bytes)}. The vfs keeps files in memory, so at most ${fmtBytes(VFS_MAX_BYTES)} can go there at once. Download it instead.`);
    return false;
  }
  if (bytes > VFS_ASK_BYTES) return confirm(`${what} is ${fmtBytes(bytes)}. The vfs keeps files in memory while the OS runs. Continue?`);
  return true;
};

// Opening a mounted file in an app that reads it whole: it's read into memory, and the OS waits
// while it is (about 2 s per 256 MB).
const confirmOpenSize = (bytes, what) => {
  if (bytes > VFS_MAX_BYTES) {
    alert(`${what} is ${fmtBytes(bytes)}. Opening it would read all of it into memory, so files over ${fmtBytes(VFS_MAX_BYTES)} don't open in apps. Download it instead.`);
    return false;
  }
  if (bytes > VFS_ASK_BYTES) return confirm(`${what} is ${fmtBytes(bytes)}. The app reads all of it into memory, and the OS stops responding for a few seconds while it does. Open it?`);
  return true;
};

// Writes planned objects into the vfs folder `targetDir`, each keeping its name ('a/b/' lands as
// targetDir/b/…). Keys that can't be vfs names are skipped, never written elsewhere.
const writeObjectsToVfs = async (plan, targetDir, ctx) => {
  const written = [];
  const skipped = [];
  let failed = 0;
  for (const { bucket, key, objects } of plan) {
    const base = parentPrefix(key);
    for (const o of objects) {
      if (ctx.signal.aborted) throw abortError();
      const rel = o.key.slice(base.length).replace(/\/$/, '');
      let target;
      try { target = archiveEntryPath(targetDir, rel); } catch (_) { skipped.push(o.key); continue; }
      try {
        if (o.key.endsWith('/')) { mkdirs(target); written.push({ bucket, key: o.key }); continue; }
        ctx.step(keyName(o.key));
        mkdirs(target.slice(0, target.lastIndexOf('/')) || '/');
        const { body } = await storage.getObject(bucket, o.key);
        fs.writeFileSync(target, Buffer.from(await body.arrayBuffer()));
        ctx.progress(o.size, o.size);
        written.push({ bucket, key: o.key });
      } catch (e) {
        if (isAbort(e)) throw e;
        failed++;
        console.error('[files] could not copy', o.key, e);
      }
    }
  }
  return { written, skipped, failed };
};

// Copies or moves storage URIs into the vfs folder `targetDir`. A move deletes only the objects
// that were written.
const transferToVfs = async (uris, targetDir, op, ctx) => {
  const plan = [];
  for (const uri of uris) {
    const entry = await planStorageEntry(uri);
    if (entry) plan.push(entry);
  }
  if (!plan.length) return null;
  const bytes = plan.reduce((n, p) => n + p.bytes, 0);
  if (!confirmVfsSize(bytes, plan.length === 1 ? `"${keyName(plan[0].key)}"` : 'The selection')) return null;
  const chosen = plan.filter((p) => {
    const name = keyName(p.key);
    return !fs.existsSync(normalizePath(`${targetDir}/${name}`)) || confirm(replacePrompt(name, isFolderKey(p.key)));
  });
  const { written, skipped, failed } = await writeObjectsToVfs(chosen, targetDir, ctx);
  if (op === 'move' && written.length) {
    const byBucket = new Map();
    for (const w of written) {
      if (!byBucket.has(w.bucket)) byBucket.set(w.bucket, []);
      byBucket.get(w.bucket).push(w.key);
    }
    for (const [bucket, keys] of byBucket) await storage.deleteObjects(bucket, keys);
  }
  try { window.top.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path: normalizePath(targetDir) } })); } catch (_) {}
  return { count: written.filter((w) => !w.key.endsWith('/')).length, skipped, failed };
};

// Copies or moves vfs paths and storage URIs into a storage location. vfs sources of a move are
// deleted after their upload finished.
const transferToStorage = async (sources, targetUri, op, ctx) => {
  const { bucket: dstBucket, key: dstPrefix } = parseStorageUri(targetUri);
  if (!dstBucket) {
    notify('Open a bucket first', 'Objects live in buckets: open one, or drop onto a bucket in the sidebar', 4000);
    return null;
  }
  const fsService = platform.host.getService('root', 'fs');
  let count = 0;
  for (const src of sources) {
    if (ctx.signal.aborted) throw abortError();
    if (isStorageUri(src)) {
      const { bucket, key } = parseStorageUri(src);
      if (!bucket || !key) continue;
      const folder = isFolderKey(key);
      const name = keyName(key);
      let dst = dstPrefix + name + (folder ? '/' : '');
      if (bucket === dstBucket && dst === key) {
        if (op === 'move') continue; // already here
        // A copy into its own folder gets a new name, as in Finder.
        let n = 1;
        do { dst = dstPrefix + copyName(name, n, folder) + (folder ? '/' : ''); n++; }
        while (n < 100 && await storageEntryExists(bucket, dst));
      }
      ctx.step(name);
      const method = `${op === 'move' ? 'move' : 'copy'}${folder ? 'Prefix' : 'Object'}`;
      if (await storageTransfer(method, bucket, key, dstBucket, dst)) count++;
      continue;
    }
    const path = normalizePath(src);
    const name = path.split('/').filter(Boolean).pop();
    if (!name || !fs.existsSync(path)) continue;
    const isDir = vfsIsDir(path);
    const dst = dstPrefix + name + (isDir ? '/' : '');
    if (await storageEntryExists(dstBucket, dst) && !confirm(replacePrompt(name, isDir))) continue;
    await putVfsEntry(path, dstBucket, dst, ctx);
    if (op === 'move') fsService(isDir ? 'rmdir' : 'rm', path);
    count++;
  }
  return { count };
};

const readAllEntries = (dirEntry) => new Promise((resolve, reject) => {
  const reader = dirEntry.createReader();
  const all = [];
  const next = () => reader.readEntries((batch) => {
    if (!batch.length) { resolve(all); return; }
    all.push(...batch);
    next();
  }, reject);
  next();
});

// Uploads a file or folder dropped from the computer. A dropped File stays on disk: it is
// streamed into storage, never read whole.
const putDroppedEntry = async (entry, bucket, prefix, ctx) => {
  if (ctx.signal.aborted) throw abortError();
  if (entry.isDirectory) {
    const folder = `${prefix}${entry.name}/`;
    await storage.putObject(bucket, folder, new Blob([]), { contentType: FOLDER_TYPE });
    for (const child of await readAllEntries(entry)) await putDroppedEntry(child, bucket, folder, ctx);
    return;
  }
  const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
  ctx.step(file.name);
  await storage.putObject(bucket, prefix + entry.name, file, { signal: ctx.signal, onProgress: ctx.progress });
};

// Starts uploading what was dropped from the computer. The DataTransfer is read before the first
// await: it can't be read once the drop event is over.
const uploadDrop = (dataTransfer, targetUri, ctx) => {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);
  const files = entries.length ? [] : Array.from(dataTransfer.files || []);
  return (async () => {
    const { bucket, key: prefix } = parseStorageUri(targetUri);
    if (!bucket) {
      notify('Open a bucket first', 'Objects live in buckets: open one, or drop onto a bucket in the sidebar', 4000);
      return null;
    }
    let count = 0;
    for (const entry of entries) {
      const dst = prefix + entry.name + (entry.isDirectory ? '/' : '');
      if (await storageEntryExists(bucket, dst) && !confirm(replacePrompt(entry.name, entry.isDirectory))) continue;
      await putDroppedEntry(entry, bucket, prefix, ctx);
      count++;
    }
    for (const file of files) {
      if (ctx.signal.aborted) throw abortError();
      if (await storageEntryExists(bucket, prefix + file.name) && !confirm(replacePrompt(file.name, false))) continue;
      ctx.step(file.name);
      await storage.putObject(bucket, prefix + file.name, file, { signal: ctx.signal, onProgress: ctx.progress });
      count++;
    }
    return { count };
  })();
};

// Uploads files picked with <input type=file>; a picked folder keeps its layout (webkitRelativePath).
const uploadPicked = async (files, targetUri, ctx) => {
  const { bucket, key: prefix } = parseStorageUri(targetUri);
  const keyOf = (file) => prefix + (file.webkitRelativePath || file.name);
  const taken = [];
  for (const file of files) if (await storageEntryExists(bucket, keyOf(file))) taken.push(file);
  const replace = !taken.length || confirm(taken.length === 1
    ? replacePrompt(taken[0].name, false)
    : `${taken.length} of these files already exist in the destination. Replace them?`);
  let count = 0;
  for (const file of files) {
    if (ctx.signal.aborted) throw abortError();
    if (!replace && taken.includes(file)) continue;
    ctx.step(file.name);
    await storage.putObject(bucket, keyOf(file), file, { signal: ctx.signal, onProgress: ctx.progress });
    count++;
  }
  return { count };
};

// Saves objects to the user's computer. The File is read from disk as the browser downloads it.
const downloadObjects = async (uris) => {
  let skipped = 0;
  for (const uri of uris) {
    const { bucket, key } = parseStorageUri(uri);
    if (!bucket || isFolderKey(key)) { skipped++; continue; }
    const { body } = await storage.getObject(bucket, key);
    const url = URL.createObjectURL(body);
    const a = document.createElement('a');
    a.href = url;
    a.download = keyName(key) || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  if (skipped) notify('Some items skipped', `${skipped} folder${skipped !== 1 ? 's' : ''} skipped (only files download)`, 4000);
};

const storageErrorMessage = (e) => {
  if (e && e.code === 'NoSuchBucket') return 'This bucket no longer exists.';
  if (e && e.code === 'NotSupported') return 'Object Storage needs the origin private file system, which this browser does not offer.';
  return errorText(e);
};

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

// The items of a storage location: buckets at the root, else its folders, then its objects.
const loadStorageItems = async (bucket, prefix) => {
  if (!storageReady) throw Object.assign(new Error('Object Storage is not available'), { code: 'NotSupported' });
  if (!bucket) {
    const buckets = await storage.listBuckets();
    return {
      items: buckets.map((b) => ({ kind: 'bucket', name: b.name, uri: storageUri(b.name), size: b.bytes, count: b.objects, modified: b.createdAt })).sort(byName),
      more: false,
    };
  }
  const folders = [];
  const objects = [];
  let token;
  let more = false;
  do {
    const page = await storage.listObjects(bucket, { prefix, delimiter: '/', continuationToken: token });
    for (const p of page.prefixes) folders.push({ kind: 'folder', name: keyName(p) || '/', uri: storageUri(bucket, p) });
    for (const o of page.objects) {
      if (o.key === prefix) continue; // the folder's own marker
      const name = keyName(o.key);
      objects.push({
        kind: 'object', name, uri: storageUri(bucket, o.key), size: o.size, modified: o.lastModified,
        contentType: o.contentType, ext: getFileExtension(name).toLowerCase(),
      });
    }
    token = page.isTruncated ? page.nextContinuationToken : undefined;
    if (token && folders.length + objects.length >= STORAGE_LIST_LIMIT) { more = true; break; }
  } while (token);
  return { items: [...folders.sort(byName), ...objects.sort(byName)], more };
};

// Search under a storage location: bucket names at the root, else keys (and the folders in them)
// whose last name contains the query.
const searchStorage = async (uri, query) => {
  const { bucket, key: prefix } = parseStorageUri(uri);
  if (!bucket) {
    return (await storage.listBuckets())
      .filter((b) => b.name.includes(query))
      .map((b) => ({ name: b.name, path: storageUri(b.name), isDir: true }));
  }
  const results = [];
  const folders = new Set();
  for (const o of await listAllObjects(bucket, prefix, 20000)) {
    const parts = o.key.slice(prefix.length).split('/');
    let acc = prefix;
    for (const part of parts.slice(0, -1)) {
      acc += `${part}/`;
      if (!folders.has(acc) && part.toLowerCase().includes(query)) {
        folders.add(acc);
        results.push({ name: part || '/', path: storageUri(bucket, acc), isDir: true });
      }
    }
    const name = parts[parts.length - 1];
    if (name && name.toLowerCase().includes(query)) results.push({ name, path: storageUri(bucket, o.key), isDir: false });
    if (results.length >= 500) break;
  }
  return results;
};
// ──────────────────────────────────────────────────────────────────────────

const run = (...args) => {
  const [body, props, dir = DESKTOP_PATH] = args;

  // Called with no args (e.g. from a keybinding or Spotlight) — route through
  // open-window so the window manager provides body/props correctly.
  if (!body) {
    platform.host.openWindow('explorer');
    return
  }

  const container = platform.window.document.createElement("div");
  const root = createRoot(container);
  body.appendChild(container);

  const win = body.ownerDocument.defaultView;

  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const docEl = body.ownerDocument.documentElement;
  const appearanceSub = platform.host.appearance$?.subscribe(a => docEl.setAttribute('data-appearance', a));
  win.addEventListener('pagehide', () => appearanceSub?.unsubscribe());

  const styles = new win.CSSStyleSheet();
  styles.replace(`
        /* Spatial glass look (same tokens as Settings, /opt/apps/settings/main.html).
           The window paints the frosted material (props.setWindowMaterial('glass'));
           this page is transparent. data-appearance comes from platform.host.appearance$. */
        :root {
            --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
            --vs-text: rgba(255, 255, 255, 0.96);
            --vs-text-2: rgba(255, 255, 255, 0.66);
            --vs-text-3: rgba(255, 255, 255, 0.44);
            --vs-fill: rgba(255, 255, 255, 0.075);
            --vs-fill-2: rgba(255, 255, 255, 0.13);
            --vs-fill-3: rgba(255, 255, 255, 0.21);
            --vs-recessed: rgba(0, 0, 0, 0.20);
            --vs-stroke: rgba(255, 255, 255, 0.13);
            --vs-separator: rgba(255, 255, 255, 0.09);
            --vs-sidebar: rgba(255, 255, 255, 0.045);
            --vs-selected-rim: rgba(255, 255, 255, 0.6);
            --vs-strong: rgba(255, 255, 255, 0.94);
            --vs-on-strong: #1c1c1e;
            --vs-scroll: rgba(255, 255, 255, 0.22);
            --vs-dialog-bg: rgba(54, 54, 60, 0.88);
            --vs-danger: #ff7a70;
            --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
        }
        :root[data-appearance="light"] {
            --vs-text: rgba(0, 0, 0, 0.86);
            --vs-text-2: rgba(0, 0, 0, 0.56);
            --vs-text-3: rgba(0, 0, 0, 0.38);
            --vs-fill: rgba(255, 255, 255, 0.50);
            --vs-fill-2: rgba(0, 0, 0, 0.06);
            --vs-fill-3: rgba(255, 255, 255, 0.88);
            --vs-recessed: rgba(0, 0, 0, 0.06);
            --vs-stroke: rgba(0, 0, 0, 0.07);
            --vs-separator: rgba(0, 0, 0, 0.08);
            --vs-sidebar: rgba(255, 255, 255, 0.28);
            --vs-selected-rim: rgba(0, 0, 0, 0.22);
            --vs-strong: #1c1c1e;
            --vs-on-strong: #ffffff;
            --vs-scroll: rgba(0, 0, 0, 0.22);
            --vs-dialog-bg: rgba(246, 246, 249, 0.92);
            --vs-danger: #d70015;
        }

        html, body {
            margin: 0;
            padding: 0;
            font-family: var(--vs-font);
            height: 100svh;
            background: transparent;
            color: var(--vs-text);
            -webkit-font-smoothing: antialiased;
        }

        @font-face {
            font-family: 'Material Symbols Outlined';
            font-style: normal;
            font-weight: 100 700;
            src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
        }
        .material-symbols-outlined {
            font-family: 'Material Symbols Outlined';
            font-weight: normal;
            font-style: normal;
            font-size: 20px;
            line-height: 1;
            letter-spacing: normal;
            text-transform: none;
            display: inline-block;
            white-space: nowrap;
            word-wrap: normal;
            direction: ltr;
            -webkit-font-feature-settings: 'liga';
            -webkit-font-smoothing: antialiased;
            font-variation-settings: 'FILL' 0, 'wght' 300;
        }

        * {
            box-sizing: border-box;
            scrollbar-width: thin;
            scrollbar-color: var(--vs-scroll) transparent;
        }
        ::-webkit-scrollbar { width: 10px; height: 10px; }
        ::-webkit-scrollbar-thumb { background: var(--vs-scroll); border-radius: 999px; border: 3px solid transparent; background-clip: padding-box; }
        ::-webkit-scrollbar-track { background: transparent; }

        .file-explorer {
            color: var(--vs-text);
            background: transparent;
        }

        .file-explorer > header {
            display: flex;
            align-items: center;
            gap: .6rem;
            padding: .6rem .8rem;
            background: transparent;
            border-bottom: 1px solid var(--vs-separator);
        }

        /* Round glass buttons */
        .toolbar-nav-buttons,
        .toolbar-actions {
            display: flex;
            align-items: center;
            gap: .3rem;
            flex-shrink: 0;
        }

        .toolbar-nav-buttons .material-symbols-outlined,
        .toolbar-actions .material-symbols-outlined {
            width: 2rem;
            height: 2rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            border-radius: 50%;
            background: var(--vs-fill-2);
            box-shadow: inset 0 0 0 1px var(--vs-stroke);
            color: var(--vs-text);
            font-size: 19px;
            cursor: pointer;
            transition: background .18s var(--vs-ease), transform .18s var(--vs-ease);
        }

        .toolbar-nav-buttons .material-symbols-outlined:not(.disabled):hover,
        .toolbar-actions .material-symbols-outlined:not(.disabled):hover {
            background: var(--vs-fill-3);
        }

        .toolbar-nav-buttons .material-symbols-outlined:not(.disabled):active,
        .toolbar-actions .material-symbols-outlined:not(.disabled):active {
            transform: scale(.94);
        }

        .toolbar-nav-buttons .material-symbols-outlined.disabled,
        .toolbar-actions .material-symbols-outlined.disabled {
            opacity: .35;
            cursor: default;
        }

        .toolbar-actions .material-symbols-outlined.active,
        .toolbar-actions .material-symbols-outlined.active:not(.disabled):hover {
            background: var(--vs-strong);
            color: var(--vs-on-strong);
            box-shadow: none;
        }

        /* Path bar: a recessed capsule */
        .breadcrumbs {
            flex-grow: 1;
            display: flex;
            align-items: center;
            gap: .1rem;
            height: 2.1rem;
            padding: 0 .35rem;
            border-radius: 999px;
            background: var(--vs-recessed);
            box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12);
            overflow: hidden;
            white-space: nowrap;
            font-size: 13px;
            color: var(--vs-text-2);
            min-width: 0;
        }

        .breadcrumbs > span.crumb {
            padding: .22rem .6rem;
            border-radius: 999px;
            cursor: pointer;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .breadcrumbs > span.crumb:hover {
            background: var(--vs-fill-2);
        }

        .breadcrumbs > span.crumb.current {
            font-weight: 600;
            color: var(--vs-text);
        }

        .breadcrumbs > span.sep {
            color: var(--vs-text-3);
            font-size: 15px;
            flex-shrink: 0;
        }

        .explorer-search {
            flex: 1;
            display: flex;
            align-items: center;
            gap: .4rem;
            min-width: 0;
        }

        .explorer-search-input {
            flex: 1;
            min-width: 0;
            height: 2.1rem;
            padding: 0 .9rem;
            border: 0;
            border-radius: 999px;
            background: var(--vs-recessed);
            box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12);
            color: var(--vs-text);
            font: inherit;
            font-size: 13px;
            outline: none;
        }
        .explorer-search-input::placeholder { color: var(--vs-text-3); }
        .explorer-search-input:focus { box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12), 0 0 0 2px var(--vs-selected-rim); }

        .explorer-search-close {
            cursor: pointer;
            color: var(--vs-text-2);
            font-size: 18px;
        }

        .explorer-search-results {
            position: absolute;
            inset: 0;
            z-index: 10;
            display: flex;
            flex-direction: column;
            overflow-y: auto;
            padding: .6rem;
            background: var(--vs-dialog-bg);
            backdrop-filter: blur(30px) saturate(170%);
            -webkit-backdrop-filter: blur(30px) saturate(170%);
        }
        .explorer-search-empty { padding: 1rem; color: var(--vs-text-3); font-size: 13px; }
        .explorer-search-result {
            display: flex;
            align-items: center;
            gap: .55rem;
            padding: .45rem .65rem;
            border-radius: 12px;
            cursor: pointer;
            font-size: 13px;
        }
        .explorer-search-result:hover { background: var(--vs-fill-2); }
        .explorer-search-result .material-symbols-outlined { font-size: 17px; color: var(--vs-text-2); }
        .explorer-search-result .result-name { font-weight: 500; }
        .explorer-search-result .result-path {
            font-size: 11px;
            color: var(--vs-text-3);
            margin-left: auto;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            max-width: 60%;
        }

        .file-explorer-body {
            display: flex;
            flex-grow: 1;
            min-height: 0;
        }

        /* Details pane */
        .file-explorer-details {
            flex: 0 0 14rem;
            background: var(--vs-sidebar);
            border-left: 1px solid var(--vs-separator);
            overflow: auto;
            padding: .95rem;
            font-size: 12px;
            color: var(--vs-text);
        }

        .file-explorer-details h4 {
            margin: 0 0 .85rem;
            font-size: 11px;
            font-weight: 600;
            color: var(--vs-text-3);
            text-transform: uppercase;
            letter-spacing: .06em;
        }

        .file-explorer-details .details-empty {
            color: var(--vs-text-3);
            font-size: 12px;
            padding-top: 1rem;
            text-align: center;
        }

        .file-explorer-details .details-thumb {
            width: 100%;
            height: 8rem;
            border-radius: 14px;
            background-size: contain;
            background-repeat: no-repeat;
            background-position: center;
            background-color: var(--vs-fill);
            box-shadow: inset 0 0 0 1px var(--vs-stroke);
            margin-bottom: .85rem;
        }

        .file-explorer-details .details-name {
            font-weight: 600;
            font-size: 13px;
            word-break: break-all;
            margin-bottom: .85rem;
        }

        .file-explorer-details .details-row {
            display: flex;
            flex-direction: column;
            gap: 2px;
            margin-bottom: .65rem;
        }

        .file-explorer-details .details-row .details-label {
            color: var(--vs-text-3);
            font-size: 10px;
            text-transform: uppercase;
            letter-spacing: .05em;
        }

        .file-explorer-details .details-row .details-value {
            word-break: break-all;
            font-size: 12px;
        }

        .file-explorer-details .details-multi-list {
            max-height: 12rem;
            overflow-y: auto;
            border-top: 1px solid var(--vs-separator);
            padding-top: .5rem;
            display: flex;
            flex-direction: column;
            gap: .3rem;
        }

        .file-explorer-details .details-multi-item {
            font-size: 12px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .file-explorer-details .details-multi-item .material-symbols-outlined {
            color: var(--vs-text-2);
        }

        /* Sidebar */
        .file-explorer-nav {
            flex: 0 0 11.5rem;
            background: var(--vs-sidebar);
            border-right: 1px solid var(--vs-separator);
            overflow: auto;
            padding: .8rem .55rem;
        }

        .file-explorer-nav .nav-section-title {
            font-size: 11px;
            font-weight: 600;
            color: var(--vs-text-3);
            text-transform: uppercase;
            letter-spacing: .06em;
            padding: .3rem .65rem .5rem;
        }

        .file-explorer-nav > div {
            display: flex;
            align-items: center;
            gap: .6rem;
            padding: .45rem .65rem;
            margin-bottom: 2px;
            border-radius: 12px;
            cursor: pointer;
            white-space: nowrap;
            font-size: 13px;
            color: var(--vs-text);
            transition: background .18s var(--vs-ease);
        }

        .file-explorer-nav > div .material-symbols-outlined {
            font-size: 19px;
            color: var(--vs-text-2);
        }

        .file-explorer-nav > div:hover {
            background: var(--vs-fill);
        }

        .file-explorer-nav > div.active {
            background: var(--vs-fill-3);
            box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 1px 3px rgba(0, 0, 0, 0.06);
            font-weight: 600;
        }

        .file-explorer-nav > div.active .material-symbols-outlined {
            color: var(--vs-text);
        }

        .file-explorer-nav > div.nav-section-title:hover {
            background: none;
        }

        .file-explorer-nav > div.nav-section-title:not(:first-child) {
            margin-top: .7rem;
        }

        .file-explorer-nav .nav-label {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .dir-list {
            flex-grow: 1;
            overflow: auto;
            background: transparent;
            display: flex;
            flex-direction: column;
        }

        .dir-list-files {
            flex-grow: 1;
        }

        .file-explorer-status {
            flex-shrink: 0;
            margin-top: auto;
            border-top: 1px solid var(--vs-separator);
            background: transparent;
            color: var(--vs-text-3);
            font-size: 11px;
            padding: .3rem .9rem;
            display: flex;
            gap: .8rem;
            min-width: 0;
        }
        .file-explorer-status .transfer-label {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            color: var(--vs-text-2);
        }
        .file-explorer-status .transfer-cancel {
            flex-shrink: 0;
            margin-left: auto;
            cursor: pointer;
            color: var(--vs-text);
            text-decoration: underline;
        }

        /* Properties dialog */
        .explorer-modal-overlay {
            position: absolute;
            inset: 0;
            z-index: 100;
            display: flex;
            align-items: center;
            justify-content: center;
            background: rgba(0, 0, 0, 0.25);
        }
        .explorer-modal {
            min-width: 280px;
            max-width: 400px;
            padding: 1.4rem 1.5rem;
            border-radius: 22px;
            background: var(--vs-dialog-bg);
            backdrop-filter: blur(36px) saturate(170%);
            -webkit-backdrop-filter: blur(36px) saturate(170%);
            box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0, 0, 0, 0.35);
            color: var(--vs-text);
            font-family: inherit;
        }
        .explorer-modal h3 {
            margin: 0 0 .9rem;
            padding-bottom: .75rem;
            font-size: 15px;
            border-bottom: 1px solid var(--vs-separator);
        }
        .explorer-modal table { width: 100%; font-size: 13px; border-collapse: collapse; }
        .explorer-modal tr { border-bottom: 1px solid var(--vs-separator); }
        .explorer-modal tr:last-child { border-bottom: 0; }
        .explorer-modal td { padding: .45rem .5rem; vertical-align: top; word-break: break-all; }
        .explorer-modal td.prop-key { color: var(--vs-text-2); font-weight: 500; white-space: nowrap; word-break: normal; }
        .explorer-modal .prop-error { color: var(--vs-danger); font-size: 13px; }
        .explorer-modal-actions { text-align: right; margin-top: 1rem; }
        .explorer-btn {
            padding: .45rem 1.2rem;
            border: 0;
            border-radius: 999px;
            background: var(--vs-strong);
            color: var(--vs-on-strong);
            font: inherit;
            font-size: 13px;
            font-weight: 600;
            cursor: pointer;
        }
        .explorer-btn:hover { filter: brightness(1.08); }

    `);

  body.ownerDocument.adoptedStyleSheets.push(styles);

  root.render(<App {...props} dir={dir} />);

  const move = (diff) => {
    return () => {
      const rect = props.getBoundingClientRect();
      const dir = { left: 0, right: 0, top: 0, bottom: 0, ...diff };
      const newPosition = {
        ...rect,
        left: rect.left + dir.left,
        right: rect.right + dir.right,
        top: rect.top + dir.top,
        bottom: rect.bottom + dir.bottom,
      };
      props.setBoundingClientRect(newPosition);
    };
  };

  move({ right: 100, left: 100, top: 100, bottom: 100 })();
  props.setWindowView(true);
  sizeWindow(props, 920, 580);
};

// Recursively searches for files/dirs whose name contains `query` (case-insensitive). It doesn't
// go into Object Storage's folder: listing a mounted folder opens its files on disk, and buckets
// can hold many. Searching there searches the storage view.
const searchVfs = (fs, dir, query, results = [], depth = 0) => {
  if (depth > 6) return results;
  try {
    for (const name of fs.readdirSync(dir)) {
      const path = normalizePath(`${dir}/${name}`);
      if (name.toLowerCase().includes(query)) {
        try { results.push({ name, path, isDir: fs.statSync(path).isDirectory() }); } catch (_) {}
      }
      if (path === OBJECTS_PATH) continue;
      try { if (fs.statSync(path).isDirectory()) searchVfs(fs, path, query, results, depth + 1); } catch (_) {}
    }
  } catch (_) {}
  return results;
};

// Right-side details panel for the currently selected file/folder. Image
// thumbnails use the same blob-URL treatment as the grid thumbnails above
// (the explorer renders inside an `about:blank` iframe, so `/(sw)/...`
// sub-resource URLs don't reach the SW).
const DETAILS_PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']);
const DETAILS_PREVIEW_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
};

const DetailsPanel = ({ paths }) => {
  const fs = platform.host.getFS();
  const [thumbUrl, setThumbUrl] = React.useState(null);

  const path = paths.length === 1 ? paths[0] : null;

  let info = null;
  if (path) {
    try {
      const stat = fs.statSync(path);
      const name = path.split('/').filter(Boolean).pop() || path;
      info = { stat, name, ext: getFileExtension(name), isDir: stat.isDirectory() };
    } catch (_) { info = null; }
  }

  const isPreviewable = !!(info && !info.isDir && DETAILS_PREVIEW_EXTS.has(info.ext));

  React.useEffect(() => {
    if (!isPreviewable) { setThumbUrl(null); return; }
    let url = null;
    try {
      const data = fs.readFileSync(path);
      const blob = new Blob([data], { type: DETAILS_PREVIEW_MIME[info.ext] || 'application/octet-stream' });
      url = URL.createObjectURL(blob);
      setThumbUrl(url);
    } catch (_) { setThumbUrl(null); }
    return () => { if (url) URL.revokeObjectURL(url); };
    // eslint-disable-next-line
  }, [path, isPreviewable]);

  if (paths.length === 0) {
    return (
      <aside className="file-explorer-details">
        <h4>Details</h4>
        <div className="details-empty">Select a file or folder to see details</div>
      </aside>
    );
  }

  // Multi-selection summary: total count, combined size of files (folders'
  // contents are not recursed into), and a scrollable list of names.
  if (paths.length > 1) {
    let totalSize = 0;
    const items = paths.map((p) => {
      const name = p.split('/').filter(Boolean).pop() || p;
      let isDir = false;
      try {
        const stat = fs.statSync(p);
        isDir = stat.isDirectory();
        if (!isDir) totalSize += stat.size || 0;
      } catch (_) {}
      return { path: p, name, isDir };
    });
    return (
      <aside className="file-explorer-details">
        <h4>Details</h4>
        <div className="details-row">
          <span className="details-label">Selected</span>
          <span className="details-value">{paths.length} items</span>
        </div>
        <div className="details-row">
          <span className="details-label">Combined size</span>
          <span className="details-value">{fmtBytes(totalSize)}</span>
        </div>
        <div className="details-row">
          <span className="details-label">Names</span>
        </div>
        <div className="details-multi-list">
          {items.map((it) => (
            <div key={it.path} className="details-multi-item">
              <span className="material-symbols-outlined" style={{ fontSize: 14, verticalAlign: 'middle', marginRight: 4 }}>
                {it.isDir ? 'folder' : 'insert_drive_file'}
              </span>
              {it.name}
            </div>
          ))}
        </div>
      </aside>
    );
  }

  if (!info) {
    return (
      <aside className="file-explorer-details">
        <h4>Details</h4>
        <div className="details-empty">Select a file or folder to see details</div>
      </aside>
    );
  }

  const { stat, name, ext, isDir } = info;
  let childCount = null;
  if (isDir) { try { childCount = fs.readdirSync(path).length; } catch (_) {} }

  return (
    <aside className="file-explorer-details">
      <h4>Details</h4>
      {thumbUrl && <div className="details-thumb" style={{ backgroundImage: `url('${thumbUrl}')` }} />}
      <div className="details-name">{name}</div>
      <div className="details-row">
        <span className="details-label">Path</span>
        <span className="details-value">{path}</span>
      </div>
      <div className="details-row">
        <span className="details-label">Type</span>
        <span className="details-value">{isDir ? 'Folder' : (ext ? `${ext.slice(1).toUpperCase()} file` : 'File')}</span>
      </div>
      {isDir ? (
        <div className="details-row">
          <span className="details-label">Items</span>
          <span className="details-value">{childCount === null ? '—' : `${childCount} item${childCount !== 1 ? 's' : ''}`}</span>
        </div>
      ) : (
        <div className="details-row">
          <span className="details-label">Size</span>
          <span className="details-value">{fmtBytes(stat.size || 0)}</span>
        </div>
      )}
      <div className="details-row">
        <span className="details-label">Modified</span>
        <span className="details-value">{stat.mtime ? new Date(stat.mtime).toLocaleString() : '—'}</span>
      </div>
    </aside>
  );
};

// File-type icons live in the vfs under /usr/share/icons and are shown as blob URLs: the explorer
// renders inside an about:blank frame, which no service worker controls, so `/(sw)/...` URLs
// wouldn't load. "." is a folder (getFileExtension gives "." for names without an extension).
const EXT_ICON_MAP = {
  ".js": "/usr/share/icons/js-icon.png",
  ".ts": "/usr/share/icons/ts-icon.png",
  ".proj": "/usr/share/icons/game-icon.png",
  ".html": "/usr/share/icons/html-icon.png",
  ".png": "/usr/share/icons/png-icon.png",
  ".jpg": "/usr/share/icons/png-icon.png",
  ".jpeg": "/usr/share/icons/png-icon.png",
  ".gif": "/usr/share/icons/png-icon.png",
  ".webp": "/usr/share/icons/png-icon.png",
  ".svg": "/usr/share/icons/png-icon.png",
  ".bmp": "/usr/share/icons/png-icon.png",
  ".ico": "/usr/share/icons/png-icon.png",
  ".avif": "/usr/share/icons/png-icon.png",
  ".run": "/usr/share/icons/bash.png",
  '.md': '/usr/share/icons/note-icon.webp',
  ".json": "/usr/share/icons/json.png",
  ".db": "/usr/share/icons/db-icon.svg",
  ".sqlite": "/usr/share/icons/db-icon.svg",
  ".sqlite3": "/usr/share/icons/db-icon.svg",
  ".pdf": "/usr/share/icons/pdf-icon.svg",
  ".ipynb": "/usr/share/icons/ipynb-icon.png",
  ".mp3":  "/usr/share/icons/audio-icon.png",
  ".wav":  "/usr/share/icons/audio-icon.png",
  ".ogg":  "/usr/share/icons/audio-icon.png",
  ".flac": "/usr/share/icons/audio-icon.png",
  ".m4a":  "/usr/share/icons/audio-icon.png",
  ".aac":  "/usr/share/icons/audio-icon.png",
  ".opus": "/usr/share/icons/audio-icon.png",
  ".mp4":  "/usr/share/icons/video-icon.svg",
  ".mkv":  "/usr/share/icons/video-icon.svg",
  ".webm": "/usr/share/icons/video-icon.svg",
  ".": "/usr/share/icons/folder-icon.png",
  "": "/usr/share/icons/invalid-file-icon.png",
};

const useIconUrls = () => {
  const [iconUrls, setIconUrls] = React.useState({});
  React.useEffect(() => {
    const urls = [];
    const next = {};
    Object.entries(EXT_ICON_MAP).forEach(([ext, path]) => {
      try {
        const data = fs.readFileSync(path);
        const blob = new Blob([data], { type: path.endsWith(".webp") ? "image/webp" : path.endsWith(".svg") ? "image/svg+xml" : "image/png" });
        const url = URL.createObjectURL(blob);
        next[ext] = url;
        urls.push(url);
      } catch (err) {
        console.error("Failed to load icon for", ext, err);
      }
    });
    setIconUrls(next);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, []);
  return iconUrls;
};

// The icon grid's styles, shared by folder and storage listings: installed once per window.
const GRID_CSS = `
      .${DESKTOP_CONTAINER_CLASS}-files {
          padding: .9rem;
          display: flex;
          gap: .35rem;
          flex-wrap: wrap;
          align-content: flex-start;
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-item {
          box-sizing: border-box;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: .4rem;
          width: 5.75rem;
          padding: .55rem .3rem .45rem;
          border-radius: 16px;
          cursor: pointer;
          user-select: none;
          transition: background .15s;
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-item:hover {
          background: var(--vs-fill, rgba(0, 90, 255, 0.06));
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-item.selected {
          background: var(--vs-fill-3, rgba(0, 122, 255, 0.16));
          box-shadow: inset 0 0 0 1px var(--vs-stroke, transparent), 0 1px 3px rgba(0, 0, 0, 0.06);
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-item.selected .file-name {
          font-weight: 600;
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-item.drag-over {
          background: var(--vs-fill-2, rgba(10, 132, 255, 0.18));
          outline: 2px dashed var(--vs-selected-rim, #0a84ff);
          outline-offset: -2px;
      }

      .${DESKTOP_CONTAINER_CLASS}-files.drag-over {
          outline: 2px dashed var(--vs-selected-rim, #0a84ff);
          outline-offset: -6px;
          border-radius: 18px;
          background: var(--vs-fill, rgba(10, 132, 255, 0.04));
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file {
          box-sizing: border-box;
          display: inline-block;
          width: 3rem;
          height: 3rem;
          overflow: hidden;
          cursor: pointer;
          filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.18));
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-name {
          font-size: 12px;
          color: var(--vs-text, #1d1d1f);
          text-align: center;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          max-width: 100%;
          padding: 1px 5px;
          border-radius: 6px;
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file-item.cut {
          opacity: 0.45;
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file.storage-icon {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border-radius: 14px;
          background: var(--vs-fill-2, rgba(127, 127, 127, 0.15));
          box-shadow: inset 0 0 0 1px var(--vs-stroke, transparent);
      }

      .${DESKTOP_CONTAINER_CLASS}-files .file.storage-icon .material-symbols-outlined {
          font-size: 30px;
          color: var(--vs-text, #1d1d1f);
      }

      .${DESKTOP_CONTAINER_CLASS}-files .storage-note {
          flex-basis: 100%;
          padding: 1.5rem .5rem;
          text-align: center;
          font-size: 13px;
          color: var(--vs-text-3, #888);
      }

      .${DESKTOP_CONTAINER_CLASS}-files .storage-note.error {
          color: var(--vs-danger, #d70015);
      }
`;

const gridSheets = new WeakMap();
const useGridStyles = (ref) => {
  React.useLayoutEffect(() => {
    const doc = ref.current && ref.current.ownerDocument;
    if (!doc || gridSheets.has(doc)) return;
    const sheet = new doc.defaultView.CSSStyleSheet();
    sheet.replaceSync(GRID_CSS);
    gridSheets.set(doc, sheet);
    appendStyleSheet(doc, sheet);
  }, []);
};

// A storage location as an icon grid, with the same selection, drag and drop and menus as a
// folder. Items carry data-uri / data-kind (bucket, folder, object).
const StorageList = ({ uri, version, selectedPaths, onSelect, onOpen, onItemMenu, onBackgroundMenu, handleDragOver, handleDrop, onLoaded }) => {
  const { bucket, key: prefix } = parseStorageUri(uri);
  const [state, setState] = React.useState({ loading: true, items: [], error: null, more: false });
  const iconUrls = useIconUrls();
  const containerRef = React.useRef(null);
  useGridStyles(containerRef);
  const onLoadedRef = React.useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  React.useEffect(() => {
    let alive = true;
    loadStorageItems(bucket, prefix).then(
      (r) => { if (alive) { setState({ loading: false, error: null, ...r }); onLoadedRef.current(r.items); } },
      (e) => { if (alive) { setState({ loading: false, items: [], error: e, more: false }); onLoadedRef.current([]); } },
    );
    return () => { alive = false; };
  }, [uri, version]);

  // Image thumbnails: the object's own File (disk-backed) as a blob URL.
  const items = state.items;
  const [thumbs, setThumbs] = React.useState({});
  const thumbKey = items.filter((i) => i.kind === 'object' && STORAGE_IMAGE_EXTS.has(i.ext)).map((i) => `${i.uri}@${i.modified}`).join('\n');
  React.useEffect(() => {
    let alive = true;
    const urls = [];
    (async () => {
      const next = {};
      let n = 0;
      for (const item of items) {
        if (item.kind !== 'object' || !STORAGE_IMAGE_EXTS.has(item.ext) || item.size > STORAGE_THUMB_MAX) continue;
        if (++n > 150) break;
        try {
          const { bucket: b, key } = parseStorageUri(item.uri);
          const { body } = await storage.getObject(b, key);
          const url = URL.createObjectURL(new Blob([body], { type: DETAILS_PREVIEW_MIME[item.ext] || body.type }));
          if (!alive) { URL.revokeObjectURL(url); return; }
          urls.push(url);
          next[item.uri] = url;
        } catch (_) { /* no thumbnail */ }
      }
      if (alive) setThumbs(next);
    })();
    return () => { alive = false; urls.forEach((url) => URL.revokeObjectURL(url)); };
  }, [thumbKey]);

  const selectedSet = new Set(selectedPaths);
  const lastClickedIndexRef = React.useRef(null);
  const handleItemClick = (item, index, event) => {
    event.stopPropagation();
    if (event.shiftKey && lastClickedIndexRef.current !== null) {
      const start = Math.min(lastClickedIndexRef.current, index);
      const end = Math.max(lastClickedIndexRef.current, index);
      onSelect(items.slice(start, end + 1).map((i) => i.uri));
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      const next = new Set(selectedPaths);
      if (next.has(item.uri)) next.delete(item.uri);
      else next.add(item.uri);
      onSelect(Array.from(next));
    } else {
      onSelect([item.uri]);
    }
    lastClickedIndexRef.current = index;
  };

  const rightClick = (item, index, event) => {
    event.preventDefault();
    event.stopPropagation();
    const keep = selectedPaths.length > 1 && selectedSet.has(item.uri);
    if (!keep) { onSelect([item.uri]); lastClickedIndexRef.current = index; }
    onItemMenu(item, event, keep ? selectedPaths : [item.uri]);
  };

  // Drags carry storage URIs as application/x-wos-objects, which Files reads first. Items that
  // have a path in the mount also carry it, as a vfs drag does, so an app's drop target (Media
  // Player, Notepad, …) takes the file itself. Never a URI there: it would be read as a path.
  const [dragOverUri, setDragOverUri] = React.useState(null);
  const [mainDragOver, setMainDragOver] = React.useState(false);
  const dragStart = (item, event) => {
    const multi = selectedPaths.length > 1 && selectedSet.has(item.uri);
    const uris = (multi ? selectedPaths : [item.uri]).filter((u) => isStorageUri(u) && parseStorageUri(u).key);
    event.dataTransfer.setData(OBJECTS_MIME, JSON.stringify(uris));
    const paths = uris.map(pathOfStorageUri).filter(Boolean);
    const path = parseStorageUri(item.uri).key ? pathOfStorageUri(item.uri) : null;
    if (multi && paths.length) event.dataTransfer.setData('application/x-vfs-paths', JSON.stringify(paths));
    if (path) {
      event.dataTransfer.setData('application/x-vfs-path', path);
      if (window.top) window.top.__vfsDragPath = path;
    }
    event.dataTransfer.effectAllowed = 'move';
  };
  // Media Player and Spreadsheet also read the path from window.top.__vfsDragPath; only a drop
  // there clears it.
  const dragEnd = () => { if (window.top) window.top.__vfsDragPath = null; };

  const clipboard = window.top?.__vfsClipboard;
  const cutSet = clipboard?.op === 'cut' ? new Set(clipboard.paths) : new Set();
  const iconFor = (item) => {
    if (item.kind === 'folder') return iconUrls['.'];
    if (thumbs[item.uri]) return thumbs[item.uri];
    return (item.ext !== '.' && iconUrls[item.ext]) || iconUrls[''];
  };

  return (
    <main
      className={`${DESKTOP_CONTAINER_CLASS}-files storage-files ${mainDragOver ? "drag-over" : ""}`}
      ref={containerRef}
      data-storage-uri={uri}
      onClick={() => { onSelect([]); lastClickedIndexRef.current = null; }}
      onContextMenu={(ev) => { ev.preventDefault(); onBackgroundMenu(ev); }}
      onDragOver={(ev) => { handleDragOver(ev); if (bucket) setMainDragOver(true); }}
      onDragLeave={() => setMainDragOver(false)}
      onDrop={(ev) => { setMainDragOver(false); handleDrop(ev, uri); }}
    >
      {state.loading && <div className="storage-note">Loading…</div>}
      {state.error && <div className="storage-note error">{storageErrorMessage(state.error)}</div>}
      {!state.loading && !state.error && items.length === 0 && (
        <div className="storage-note">
          {bucket ? 'Nothing here yet. Drop files here, or right-click to upload.' : 'No buckets yet. Right-click to create one.'}
        </div>
      )}
      {items.map((item, index) => {
        const target = item.kind !== 'object';
        return (
          <div
            key={item.uri}
            className={`file-item ${selectedSet.has(item.uri) ? "selected" : ""} ${cutSet.has(item.uri) ? "cut" : ""} ${dragOverUri === item.uri ? "drag-over" : ""}`}
            data-uri={item.uri}
            data-kind={item.kind}
            title={item.kind === 'object' ? `${item.name}\n${fmtBytes(item.size)}` : item.kind === 'bucket' ? `${item.name}\n${item.count} object${item.count !== 1 ? 's' : ''}, ${fmtBytes(item.size)}` : item.name}
            draggable={item.kind !== 'bucket'}
            onDragStart={(ev) => dragStart(item, ev)}
            onDragEnd={dragEnd}
            onDragOver={target ? (ev) => { handleDragOver(ev); setDragOverUri(item.uri); } : undefined}
            onDragLeave={target ? () => setDragOverUri(null) : undefined}
            onDrop={target ? (ev) => { setDragOverUri(null); handleDrop(ev, item.uri); } : undefined}
            onClick={(ev) => handleItemClick(item, index, ev)}
            onDoubleClick={() => onOpen(item)}
            onContextMenu={(ev) => rightClick(item, index, ev)}
          >
            {item.kind === 'bucket' ? (
              <div className="file storage-icon"><span className="material-symbols-outlined">inventory_2</span></div>
            ) : (
              <div
                className="file"
                data-ext={item.ext || ''}
                style={{
                  backgroundImage: `url('${iconFor(item) ?? ''}')`,
                  backgroundRepeat: "no-repeat",
                  backgroundSize: "cover",
                  backgroundPosition: "center center",
                }}
              ></div>
            )}
            <span className="file-name">{item.name}</span>
          </div>
        );
      })}
      {state.more && <div className="storage-note">Showing the first {items.length} items.</div>}
    </main>
  );
};

// What the details pane and Properties show for one storage URI (and an image's preview).
const useStorageInfo = (uri, withThumb) => {
  const [info, setInfo] = React.useState(null);
  const [thumb, setThumb] = React.useState(null);
  React.useEffect(() => {
    setInfo(null);
    setThumb(null);
    if (!uri || !storageReady) return undefined;
    let alive = true;
    let url = null;
    const { bucket, key } = parseStorageUri(uri);
    (async () => {
      if (!bucket) return null;
      if (!key) return { kind: 'bucket', bucket: await storage.headBucket(bucket) };
      if (isFolderKey(key)) {
        const objects = await listAllObjects(bucket, key, 10000);
        const inside = objects.filter((o) => o.key !== key);
        return { kind: 'folder', bucket, key, count: inside.length, bytes: inside.reduce((n, o) => n + o.size, 0), capped: objects.length >= 10000 };
      }
      const object = await storage.headObject(bucket, key);
      const ext = getFileExtension(keyName(key)).toLowerCase();
      if (withThumb && STORAGE_IMAGE_EXTS.has(ext) && object.size <= STORAGE_THUMB_MAX) {
        const { body } = await storage.getObject(bucket, key);
        const made = URL.createObjectURL(new Blob([body], { type: DETAILS_PREVIEW_MIME[ext] || body.type }));
        if (alive) { url = made; setThumb(made); } else URL.revokeObjectURL(made);
      }
      return { kind: 'object', object };
    })().then(
      (d) => { if (alive) setInfo(d); },
      (e) => { if (alive) setInfo({ kind: 'error', message: storageErrorMessage(e) }); },
    );
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [uri]);
  return { info, thumb };
};

// Where a bucket, folder or object is in the vfs (nothing without the mount).
const pathRows = (bucket, key = '') => {
  if (!mountedRoot()) return [];
  return [['Path', storage.pathOf(bucket, key) || 'None: its key can\'t be a file name. Rename it to open it in apps.']];
};

const storageRows = (info) => {
  if (!info) return [];
  if (info.kind === 'bucket') {
    const b = info.bucket;
    return [['Kind', 'Bucket'], ...pathRows(b.name), ['Objects', b.objects.toLocaleString()], ['Size', fmtBytes(b.bytes)], ['Created', new Date(b.createdAt).toLocaleString()]];
  }
  if (info.kind === 'folder') {
    const more = info.capped ? '+' : '';
    return [
      ['Kind', 'Folder'],
      ['Location', storageUri(info.bucket, parentPrefix(info.key))],
      ...pathRows(info.bucket, info.key),
      ['Contents', `${info.count.toLocaleString()}${more} object${info.count !== 1 ? 's' : ''}`],
      ['Size', `${fmtBytes(info.bytes)}${more}`],
    ];
  }
  const o = info.object;
  const rows = [
    ['Kind', 'Object'],
    ['Location', storageUri(o.bucket, parentPrefix(o.key))],
    ...pathRows(o.bucket, o.key),
    ['Key', o.key],
    ['Type', o.contentType],
    ['Size', fmtBytes(o.size)],
    ['Modified', new Date(o.lastModified).toLocaleString()],
    ['ETag', o.etag],
  ];
  for (const [k, v] of Object.entries(o.metadata || {})) rows.push([`Metadata: ${k}`, v]);
  return rows;
};

const StorageDetails = ({ uris, items }) => {
  const one = uris.length === 1 ? uris[0] : null;
  const { info, thumb } = useStorageInfo(one, true);
  if (!uris.length) {
    return (
      <aside className="file-explorer-details">
        <h4>Details</h4>
        <div className="details-empty">Select an item to see details</div>
      </aside>
    );
  }
  if (uris.length > 1) {
    const chosen = new Set(uris);
    const picked = items.filter((i) => chosen.has(i.uri));
    const size = picked.reduce((n, i) => n + (i.kind === 'object' ? i.size || 0 : 0), 0);
    return (
      <aside className="file-explorer-details">
        <h4>Details</h4>
        <div className="details-row">
          <span className="details-label">Selected</span>
          <span className="details-value">{uris.length} items</span>
        </div>
        <div className="details-row">
          <span className="details-label">Combined size (files)</span>
          <span className="details-value">{fmtBytes(size)}</span>
        </div>
        <div className="details-multi-list">
          {picked.map((it) => (
            <div key={it.uri} className="details-multi-item">
              <span className="material-symbols-outlined" style={{ fontSize: 14, verticalAlign: 'middle', marginRight: 4 }}>
                {it.kind === 'object' ? 'insert_drive_file' : it.kind === 'bucket' ? 'inventory_2' : 'folder'}
              </span>
              {it.name}
            </div>
          ))}
        </div>
      </aside>
    );
  }
  return (
    <aside className="file-explorer-details" data-storage-details={one}>
      <h4>Details</h4>
      {thumb && <div className="details-thumb" style={{ backgroundImage: `url('${thumb}')` }} />}
      <div className="details-name">{entryName(one)}</div>
      {!info ? <div className="details-empty">Loading…</div>
        : info.kind === 'error' ? <div className="details-empty">{info.message}</div>
          : storageRows(info).map(([k, v]) => (
            <div className="details-row" key={k}>
              <span className="details-label">{k}</span>
              <span className="details-value">{v}</span>
            </div>
          ))}
    </aside>
  );
};

const StorageProperties = ({ uri }) => {
  const { info } = useStorageInfo(uri, false);
  if (!info) return <div className="details-empty">Loading…</div>;
  if (info.kind === 'error') return <div className="prop-error">Error: {info.message}</div>;
  const rows = [['Name', entryName(uri)], ...storageRows(info)];
  return (
    <table><tbody>{rows.map(([k, v]) => (
      <tr key={k}>
        <td className="prop-key">{k}</td>
        <td>{v}</td>
      </tr>
    ))}</tbody></table>
  );
};

const App = (props) => {
  const fs = platform.host.getFS();
  // A folder of Object Storage's mount (/mnt/objects/…) is shown as its storage location.
  const locationOf = (dir) => {
    if (isStorageUri(dir)) return normalizeStorageUri(dir);
    const mapped = storageUriOfPath(dir);
    return mapped ? normalizeStorageUri(mapped) : dir;
  };
  const dirRef = React.useRef(locationOf(props.dir || "/"));

  // Finder-style back/forward navigation history.
  const historyRef = React.useRef([dirRef.current]);
  const historyIndexRef = React.useRef(0);

  const [dirList, setDirList] = React.useState(() =>
    isStorageUri(dirRef.current) ? [] : fs.readdirSync(dirRef.current || "/")
  );
  // Object Storage locations (objects://…) list asynchronously: StorageList reloads when
  // storageVersion changes, and reports its items back (status bar, details pane).
  const [storageVersion, setStorageVersion] = React.useState(0);
  const [storageItems, setStorageItems] = React.useState([]);
  const [buckets, setBuckets] = React.useState([]);
  // A running upload, download or move (status bar), and how to cancel it.
  const [transfer, setTransfer] = React.useState(null);
  const transferRef = React.useRef(null);
  const searchSeqRef = React.useRef(0);
  const goToRef = React.useRef(null);
  const pasteRef = React.useRef(null);
  const [, forceUpdate] = React.useState(0);
  const [searchActive, setSearchActive] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchResults, setSearchResults] = React.useState([]);
  const [propsFile, setPropsFile] = React.useState(null);
  const setPropsFileRef = React.useRef(setPropsFile);
  setPropsFileRef.current = setPropsFile;

  // Currently selected files/folders (lifted up from ListDirConponent so the
  // details panel can show it live) - a plain array, order not significant
  // for correctness (only for range-select anchoring, tracked separately in
  // ListDirConponent) - and whether the details panel is open.
  const [selectedPaths, setSelectedPaths] = React.useState([]);
  const [detailsOpen, setDetailsOpen] = React.useState(false);

  // Root element ref so Escape-to-clear-selection can be scoped to this
  // window/iframe's own document (each explorer window is its own iframe,
  // so a keydown listener on its ownerDocument only fires while that
  // specific window/iframe has focus).
  const rootRef = React.useRef(null);

  const cmdPrefix = React.useRef(`__e${Date.now().toString(36)}`);

  const refresh = () => {
    if (isStorageUri(dirRef.current)) setStorageVersion((n) => n + 1);
    else setDirList(fs.readdirSync(dirRef.current));
    forceUpdate((n) => n + 1);
  };
  const refreshRef = React.useRef(refresh);
  refreshRef.current = refresh;

  // Backends that fill in asynchronously (e.g. Remote Machines' /mnt/ssh/<machine> mirror) announce
  // changes with a 'vfs:changed' event on the top window ({ detail: { path } }); re-read the shown
  // folder when the change is in it, is it, or is its parent.
  React.useEffect(() => {
    const top = window.top;
    if (!top) return;
    const onChanged = (e) => {
      const p = e && e.detail && e.detail.path;
      const dir = dirRef.current;
      if (typeof p !== 'string' || !dir) return;
      if (p === dir || p.startsWith(dir === '/' ? '/' : dir + '/') || dir.startsWith(p === '/' ? '/' : p + '/')) {
        try { refreshRef.current(); } catch (_) { /* the folder went away; the next navigation shows it */ }
      }
    };
    top.addEventListener('vfs:changed', onChanged);
    return () => top.removeEventListener('vfs:changed', onChanged);
  }, []);

  // Object Storage announces its changes (from any window or tab): keep the sidebar's buckets and
  // a shown storage location current. Bursts (an upload of many files) refresh once.
  React.useEffect(() => {
    if (!storageReady) return undefined;
    let timer = 0;
    let alive = true;
    const loadBuckets = () => storage.listBuckets()
      .then((list) => { if (alive) setBuckets(list.map((b) => b.name)); })
      .catch(() => { /* shown as an error in the listing */ });
    loadBuckets();
    const unsubscribe = storage.subscribe((change) => {
      if (change.kind === 'bucket') loadBuckets();
      const dir = dirRef.current;
      if (!isStorageUri(dir)) return;
      const { bucket } = parseStorageUri(dir);
      if (change.kind === 'bucket' && change.action === 'delete' && bucket === change.bucket) {
        goToRef.current && goToRef.current(STORAGE_ROOT);
        return;
      }
      if (bucket && bucket !== change.bucket) return;
      clearTimeout(timer);
      timer = setTimeout(() => refreshRef.current(), 120);
    });
    return () => { alive = false; unsubscribe(); clearTimeout(timer); };
  }, []);

  React.useEffect(() => {
    const k = cmdPrefix.current;
    const regs = [
      platform.host.registerCommand(`${k}.zip-extract`, (zipPath) => {
        try {
          const destDir = zipPath.split('/').slice(0, -1).join('/') || '/';
          platform.host.callCommand('notify', extractNotice(extractZip(zipPath, destDir)));
          refreshRef.current();
        } catch (e) {
          platform.host.callCommand('notify', { title: 'Extract failed', body: e.message || String(e), duration: 4000 });
        }
      }),
      platform.host.registerCommand(`${k}.zip-compress`, (vfsPath) => {
        try {
          const dir = vfsPath.split('/').slice(0, -1).join('/');
          const name = vfsPath.split('/').pop();
          const outPath = `${dir}/${name}.zip`;
          compressToZip(vfsPath, outPath);
          platform.host.callCommand('notify', { title: 'Compressed', body: `Created ${name}.zip`, duration: 3000 });
          refreshRef.current();
        } catch (e) {
          platform.host.callCommand('notify', { title: 'Compress failed', body: e.message || String(e), duration: 4000 });
        }
      }),
      platform.host.registerCommand(`${k}.rename`, (path) => {
        const oldName = path.split('/').pop();
        const dir     = path.split('/').slice(0, -1).join('/') || '/';
        const newName = prompt('New name:', oldName);
        if (!newName || newName.trim() === oldName) return;
        const trimmed = newName.trim();
        if (/[/\\]/.test(trimmed)) { alert('Name cannot contain "/" or "\\".'); return; }
        const newPath = normalizePath(`${dir}/${trimmed}`);
        if (fs.existsSync(newPath)) {
          if (!confirm(`"${trimmed}" already exists. Overwrite?`)) return;
        }
        try { fs.renameSync(path, newPath); refreshRef.current(); }
        catch (e) { alert(`Rename failed: ${e.message}`); }
      }),
      platform.host.registerCommand(`${k}.show-properties`, (path) => { setPropsFileRef.current(path); }),
      platform.host.registerCommand(`${k}.download-file`, (path) => downloadFile(path)),
      platform.host.registerCommand(`${k}.download-files`, (paths) => {
        const list = Array.isArray(paths) ? paths : [paths];
        let skipped = 0;
        list.forEach((p) => {
          try {
            if (fs.statSync(p).isDirectory()) { skipped++; return; }
            downloadFile(p);
          } catch (_) { skipped++; }
        });
        if (skipped) {
          platform.host.callCommand('notify', {
            title: 'Some items skipped',
            body: `${skipped} folder${skipped !== 1 ? 's' : ''} skipped (folders can't be downloaded individually)`,
            duration: 4000,
          });
        }
      }),
      platform.host.registerCommand(`${k}.delete-files`, (paths) => {
        const list = Array.isArray(paths) ? paths : [paths];
        if (!list.length) return;
        if (!confirm(`Delete ${list.length} item${list.length !== 1 ? 's' : ''}?`)) return;
        const files_ = list.filter(p => { try { return !fs.statSync(p).isDirectory(); } catch (_) { return false; } });
        const dirs_ = list.filter(p => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } });
        const fsService = platform.host.getService('root', 'fs');
        try {
          if (files_.length) fsService('rm', ...files_);
          if (dirs_.length) fsService('rmdir', ...dirs_);
        } catch (e) {
          platform.host.callCommand('notify', { title: 'Delete error', body: e.message || String(e), duration: 4000 });
        }
        setSelectedPaths([]);
        refreshRef.current();
      }),
      platform.host.registerCommand(`${k}.copy-file`, (path) => {
        window.top.__vfsClipboard = { op: 'copy', paths: [path] };
        platform.host.callCommand('notify', { title: 'Copied', body: path.split('/').pop(), duration: 2000 });
        refreshRef.current();
      }),
      platform.host.registerCommand(`${k}.cut-file`, (path) => {
        window.top.__vfsClipboard = { op: 'cut', paths: [path] };
        platform.host.callCommand('notify', { title: 'Ready to move', body: path.split('/').pop(), duration: 2000 });
        refreshRef.current();
      }),
      platform.host.registerCommand(`${k}.paste-files`, (destDir) => {
        const cb = window.top?.__vfsClipboard;
        if (!cb || !cb.paths.length) { platform.host.callCommand('notify', { title: 'Nothing to paste', body: '', duration: 2000 }); return; }
        if (isStorageUri(destDir) || cb.paths.some(isStorageUri)) { pasteRef.current(destDir, cb); return; }
        let errors = 0;
        cb.paths.forEach(srcPath => {
          const destPath = normalizePath(`${destDir}/${srcPath.split('/').pop()}`);
          try { if (cb.op === 'cut') fs.renameSync(srcPath, destPath); else copyEntry(srcPath, destPath); }
          catch (e) { errors++; console.error('Paste failed:', srcPath, e); }
        });
        if (cb.op === 'cut') window.top.__vfsClipboard = null;
        platform.host.callCommand('notify', errors
          ? { title: 'Paste error', body: `${errors} item(s) failed`, duration: 4000 }
          : { title: 'Pasted', body: `${cb.paths.length} item${cb.paths.length !== 1 ? 's' : ''}`, duration: 2000 });
        refreshRef.current();
      }),
      platform.host.registerCommand(`${k}.make-dir`, (dir) => {
        const name = prompt('Folder name?'); if (!name || !name.trim()) return;
        try { fs.mkdirSync(normalizePath(`${dir}/${name.trim()}`)); refreshRef.current(); } catch (e) { alert(`Failed: ${e.message}`); }
      }),
      platform.host.registerCommand(`${k}.make-file`, (dir) => {
        const name = prompt('File name?'); if (!name || !name.trim()) return;
        try { fs.writeFileSync(normalizePath(`${dir}/${name.trim()}`), ''); refreshRef.current(); } catch (e) { alert(`Failed: ${e.message}`); }
      }),
    ];
    return () => regs.forEach(r => r.remove());
  }, []);

  // Escape clears the current selection while this explorer window/iframe
  // has focus - scoped to this window's own document via ownerDocument
  // (each explorer window is its own iframe with its own document, so a
  // keydown listener here only fires while that iframe is the focused frame).
  React.useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const doc = node.ownerDocument;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setSelectedPaths([]);
    };
    doc.addEventListener('keydown', onKeyDown);
    return () => doc.removeEventListener('keydown', onKeyDown);
  }, []);

  const onSearchChange = (q) => {
    setSearchQuery(q);
    const query = q.trim().toLowerCase();
    const seq = ++searchSeqRef.current;
    if (!query) { setSearchResults([]); return; }
    if (isStorageUri(dirRef.current)) {
      if (!storageReady) { setSearchResults([]); return; }
      searchStorage(dirRef.current, query)
        .then((results) => { if (seq === searchSeqRef.current) setSearchResults(results); })
        .catch(() => { if (seq === searchSeqRef.current) setSearchResults([]); });
      return;
    }
    setSearchResults(searchVfs(fs, dirRef.current, query));
  };

  const activateSearch = () => { setSearchActive(true); setSearchQuery(''); setSearchResults([]); };
  const deactivateSearch = () => { setSearchActive(false); setSearchQuery(''); setSearchResults([]); };

  const openSearchResult = (result) => {
    deactivateSearch();
    if (result.isDir) goTo(result.path);
    else if (isStorageUri(result.path)) openStorageObject(result.path);
    else if (storageUriOfPath(result.path)) openStorageObject(storageUriOfPath(result.path));
    else platform.host.exec(platform, result.path);
  };

  const goTo = (path, { pushHistory = true } = {}) => {
    const normalized = locationOf(isStorageUri(path) ? path : normalizePath(path));
    if (!isStorageUri(normalized) && !fs.existsSync(normalized)) fs.mkdirSync(normalized, { recursive: true });
    dirRef.current = normalized;
    setSelectedPaths([]);

    if (pushHistory) {
      const history = historyRef.current.slice(0, historyIndexRef.current + 1);
      history.push(normalized);
      historyRef.current = history;
      historyIndexRef.current = history.length - 1;
    }

    refresh();
  };

  const IMAGE_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.webp','.svg','.bmp','.ico','.avif']);
  const AUDIO_EXTS = new Set(['.mp3','.wav','.ogg','.flac','.m4a','.aac','.opus']);

  const open = (file) => {
    const selectedFilePath = normalizePath(
      dirRef.current.endsWith("/")
        ? `${dirRef.current}${file}`
        : `${dirRef.current}/${file}`
    );
    const stat = fs.statSync(selectedFilePath);

    if (stat.isDirectory()) goTo(selectedFilePath);
    else openVfsFile(selectedFilePath);
  };

  // Opens a vfs file the way a double-click does.
  const openVfsFile = (selectedFilePath) => {
    const ext = getFileExtension(selectedFilePath);
    if (IMAGE_EXTS.has(ext)) {
      const cmd = platform.host.getCommand('ui.imageviewer');
      if (cmd) { cmd.exec(null, null, selectedFilePath); return; }
    }
    if (ext === 'csv') {
      const cmd = platform.host.getCommand('ui.csv-viewer');
      if (cmd) { cmd.exec(null, null, selectedFilePath); return; }
    }
    if (ext === 'py') {
      const cmd = platform.host.getCommand('ui.python');
      if (cmd) { cmd.exec(null, null, selectedFilePath); return; }
    }
    if (AUDIO_EXTS.has(ext)) {
      platform.host.openWindow('ui.audioplayer', selectedFilePath);
      return;
    }
    if (ext === 'zip' && !isStorageUri(dirRef.current)) {
      if (confirm(`Extract "${selectedFilePath.split('/').pop()}" into current folder?`)) {
        try {
          platform.host.callCommand('notify', extractNotice(extractZip(selectedFilePath, dirRef.current)));
          refresh();
        } catch (e) {
          platform.host.callCommand('notify', { title: 'Extract failed', body: e.message || String(e), duration: 4000 });
        }
      }
      return;
    }
    platform.host.exec(platform, selectedFilePath);
  };

  const navigateTo = (path) => goTo(path);

  const goBack = () => {
    if (historyIndexRef.current <= 0) return;
    historyIndexRef.current -= 1;
    dirRef.current = historyRef.current[historyIndexRef.current];
    refresh();
  };

  const goForward = () => {
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    historyIndexRef.current += 1;
    dirRef.current = historyRef.current[historyIndexRef.current];
    refresh();
  };

  const goUp = () => {
    if (isStorageUri(dirRef.current)) {
      const { bucket, key } = parseStorageUri(dirRef.current);
      if (bucket) goTo(key ? storageUri(bucket, parentPrefix(key)) : STORAGE_ROOT);
      else if (mountedRoot()) goTo(MOUNT_PATH);
      return;
    }
    if (dirRef.current === "/") return;
    const parent = normalizePath(dirRef.current.split("/").slice(0, -1).join("/")) || "/";
    goTo(parent);
  };

  const mountLocalFolderClick = async () => {
    if (!platform.window.showDirectoryPicker) {
      alert("Mounting a local folder is not supported in this browser.");
      return;
    }

    try {
      const dirHandle = await platform.window.showDirectoryPicker();
      const targetPath = `${MOUNT_PATH}/${dirHandle.name}`;
      await mountLocalDirectory(fs, dirHandle, targetPath);
      navigateTo(targetPath);
    } catch (error) {
      if (error?.name !== "AbortError") console.error(error);
    }
  };

  const makeDirClick = () => {
    if (isStorageUri(dirRef.current)) {
      if (parseStorageUri(dirRef.current).bucket) makeStorageEntry(dirRef.current, true);
      else createBucketClick();
      return;
    }
    const dirName = prompt("Dir name?");
    if (!dirName) return;
    const dirPath = dirRef.current.endsWith("/")
      ? `${dirRef.current}${dirName}`
      : `${dirRef.current}/${dirName}`;
    fs.mkdirSync(dirPath);
    refresh();
  };
  const makeFileClick = () => {
    if (isStorageUri(dirRef.current)) {
      if (parseStorageUri(dirRef.current).bucket) makeStorageEntry(dirRef.current, false);
      return;
    }
    const fileName = prompt("File name?");
    if (!fileName) return;
    const filePath = dirRef.current.endsWith("/")
      ? `${dirRef.current}${fileName}`
      : `${dirRef.current}/${fileName}`;
    fs.writeFileSync(filePath, "");
    refresh();
  };

  const openFile = (file) => {
    open(file.name);
  };

  goToRef.current = goTo;

  // --- Object Storage actions ---------------------------------------------

  const reportError = (title) => (e) => notify(title, storageErrorMessage(e), 4000);

  // Runs one transfer per window, shown in the status bar with a Cancel link. `work(ctx)` starts
  // at once: a drop's DataTransfer can only be read while the drop event lasts.
  const runTransfer = (title, work) => {
    if (transferRef.current) {
      notify('Still busy', 'This window is still transferring. Wait for it, or cancel it in the status bar.', 3000);
      return;
    }
    const controller = new AbortController();
    transferRef.current = controller;
    let count = 0;
    let shownAt = 0;
    const ctx = {
      signal: controller.signal,
      step: (name) => { count += 1; setTransfer({ title, name, count, written: 0, total: 0 }); },
      progress: (written, total) => {
        const now = Date.now();
        if (now - shownAt < 100 && written !== total) return;
        shownAt = now;
        setTransfer((t) => (t ? { ...t, written, total: total || 0 } : t));
      },
    };
    setTransfer({ title, name: '', count: 0, written: 0, total: 0 });
    let promise;
    try { promise = Promise.resolve(work(ctx)); } catch (e) { promise = Promise.reject(e); }
    promise.then((result) => {
      if (!result) return;
      const done = { Upload: 'Uploaded', Move: 'Moved', Copy: 'Copied' }[title] || title;
      const parts = [`${result.count} item${result.count !== 1 ? 's' : ''}`];
      const skipped = result.skipped || [];
      if (skipped.length) {
        const names = skipped.slice(0, 3).map((k) => JSON.stringify(k.length > 60 ? `${k.slice(0, 57)}…` : k)).join(', ');
        parts.push(`${skipped.length} skipped: their keys can't be file names here (${names}${skipped.length > 3 ? ', …' : ''})`);
      }
      if (result.failed) parts.push(`${result.failed} failed`);
      notify(done, parts.join('. '), skipped.length ? 8000 : 3000);
    }).catch((e) => {
      if (isAbort(e)) notify(`${title} cancelled`, '', 2500);
      else notify(`${title} failed`, storageErrorMessage(e), 5000);
    }).finally(() => {
      transferRef.current = null;
      setTransfer(null);
      setSelectedPaths([]);
      try { refreshRef.current(); } catch (_) { /* the folder went away */ }
    });
  };
  const cancelTransfer = () => { if (transferRef.current) transferRef.current.abort(); };

  // Opening an object opens its file in the mount, /mnt/objects/<bucket>/<key>: the app reads it
  // from disk, and what the app saves goes back into the bucket.
  const openStorageObject = async (uri) => {
    const { bucket, key } = parseStorageUri(uri);
    const path = pathOfStorageUri(uri);
    if (!path) { cantOpen(key); return; }
    try {
      const { size } = await storage.headObject(bucket, key);
      await openMounted(path, size, () => openVfsFile(path), opensFromDisk(path));
    } catch (e) {
      notify('Open failed', storageErrorMessage(e), 4000);
    }
  };
  // An object whose key can't be a path has no file to open.
  const cantOpen = (key) => {
    const name = keyName(key);
    notify(`Can't open "${name.length > 60 ? `${name.slice(0, 57)}…` : name}"`, mountedRoot()
      ? 'Its key has a part that can\'t be a file name (empty, "..", or with a backslash or control character). Rename it, or download it.'
      : 'Download it to open it.', 6000);
  };
  // Opens a mounted file once the mount has it open on disk: a read before that fails with EAGAIN.
  // Apps other than Media Player read the whole file into memory, so a large one asks first.
  const openMounted = async (path, size, open, streams = false) => {
    if (!streams && !confirmOpenSize(size, `"${path.split('/').pop()}"`)) return;
    await whenOpened(path);
    open();
  };
  // Whether openVfsFile hands the file to Media Player, which plays it as it reads it from disk
  // (fs.openAsBlob): audio goes there directly, other files to their viewer.
  const opensFromDisk = (path) => AUDIO_EXTS.has(getFileExtension(path)) || platform.host.getViewerCommand(path) === 'ui.audioplayer';
  const openStorageItem = (item) => {
    if (item.kind === 'object') openStorageObject(item.uri);
    else goTo(item.uri);
  };

  // The clipboard is shared by every Files window; it holds vfs paths and/or storage URIs.
  const setClipboard = (op, paths) => {
    window.top.__vfsClipboard = { op, paths };
    notify(op === 'cut' ? 'Ready to move' : 'Copied', paths.length === 1 ? entryName(paths[0]) : `${paths.length} items`, 2000);
    refreshRef.current();
  };

  // Paste where Object Storage is involved (as source or destination).
  pasteRef.current = (destDir, cb) => {
    const op = cb.op === 'cut' ? 'move' : 'copy';
    runTransfer(op === 'move' ? 'Move' : 'Copy', async (ctx) => {
      let count = 0;
      let skipped = [];
      let failed = 0;
      if (isStorageUri(destDir)) {
        const r = await transferToStorage(cb.paths, destDir, op, ctx);
        if (!r) return null;
        count = r.count;
      } else {
        const fromStorage = cb.paths.filter(isStorageUri);
        if (fromStorage.length) {
          const r = await transferToVfs(fromStorage, destDir, op, ctx);
          if (r) { count += r.count; skipped = r.skipped; failed += r.failed; }
        }
        for (const srcPath of cb.paths.filter((p) => !isStorageUri(p))) {
          const destPath = normalizePath(`${destDir}/${srcPath.split('/').pop()}`);
          try { if (op === 'move') fs.renameSync(srcPath, destPath); else copyEntry(srcPath, destPath); count++; }
          catch (e) { failed++; console.error('Paste failed:', srcPath, e); }
        }
      }
      if (op === 'move') window.top.__vfsClipboard = null;
      return { count, skipped, failed };
    });
  };

  // Copy to Object Storage…: vfs files and folders (a remote machine's too, streamed from it) into
  // a bucket picked in the file dialog, at /mnt/objects/<bucket>/….
  const canCopyToStorage = (paths) => !!mountedRoot() && paths.every((p) => !isStorageUri(p) && !storageUriOfPath(p));
  const copyToStorage = async (paths) => {
    const dir = await platform.host.showFileDialog({
      mode: 'folder', title: paths.length === 1 ? `Copy "${entryName(paths[0])}" to Object Storage` : `Copy ${paths.length} items to Object Storage`,
      message: 'Choose a bucket, or a folder in one.', start: OBJECTS_PATH, confirmLabel: 'Copy here', anchor: rootRef.current || undefined,
    });
    if (!dir) return;
    const uri = storageUriOfPath(normalizePath(dir));
    if (!uri || !parseStorageUri(uri).bucket) { notify('Choose a bucket', 'Objects live in buckets: pick one in Object Storage, or a folder in one.', 4000); return; }
    runTransfer('Copy', (ctx) => transferToStorage(paths, uri.endsWith('/') ? uri : `${uri}/`, 'copy', ctx));
  };

  const deleteStorageItems = async (uris) => {
    try {
      for (const u of uris.filter((x) => !parseStorageUri(x).key)) {
        const { bucket } = parseStorageUri(u);
        if (!bucket) continue;
        const b = await storage.headBucket(bucket);
        const question = b.objects
          ? `Delete the bucket "${bucket}" and its ${b.objects.toLocaleString()} object${b.objects !== 1 ? 's' : ''} (${fmtBytes(b.bytes)})? This can't be undone.`
          : `Delete the empty bucket "${bucket}"?`;
        if (confirm(question)) await storage.deleteBucket(bucket, { force: true });
      }
      const rest = uris.filter((x) => parseStorageUri(x).key);
      if (rest.length && confirm(rest.length === 1
        ? `Delete "${entryName(rest[0])}"? This can't be undone.`
        : `Delete ${rest.length} items? This can't be undone.`)) {
        const objects = new Map();
        for (const u of rest) {
          const { bucket, key } = parseStorageUri(u);
          if (isFolderKey(key)) { await storage.deletePrefix(bucket, key); continue; }
          if (!objects.has(bucket)) objects.set(bucket, []);
          objects.get(bucket).push(key);
        }
        for (const [bucket, keys] of objects) await storage.deleteObjects(bucket, keys);
      }
    } catch (e) {
      notify('Delete failed', storageErrorMessage(e), 4000);
    }
    setSelectedPaths([]);
    refreshRef.current();
  };

  const renameStorageItem = async (uri) => {
    const { bucket, key } = parseStorageUri(uri);
    if (!bucket || !key) return;
    const oldName = keyName(key);
    const input = prompt('New name:', oldName);
    if (!input || input.trim() === oldName) return;
    const name = input.trim();
    if (name.includes('/')) { alert('Name cannot contain "/".'); return; }
    const folder = isFolderKey(key);
    try {
      await storageTransfer(folder ? 'movePrefix' : 'moveObject', bucket, key, bucket, parentPrefix(key) + name + (folder ? '/' : ''));
    } catch (e) {
      alert(`Rename failed: ${storageErrorMessage(e)}`);
    }
    refreshRef.current();
  };

  const createBucketClick = async () => {
    const input = prompt('Bucket name (3 to 63 lowercase letters, digits, dots or hyphens):');
    if (!input || !input.trim()) return;
    try { await storage.createBucket(input.trim()); }
    catch (e) { alert(`Could not create the bucket: ${storageErrorMessage(e)}`); }
    refreshRef.current();
  };

  // New Folder puts a zero-byte marker "<name>/"; New File an empty object.
  const makeStorageEntry = async (dir, folder) => {
    const { bucket, key: prefix } = parseStorageUri(dir);
    if (!bucket) return;
    const input = prompt(folder ? 'Folder name?' : 'File name?');
    if (!input || !input.trim()) return;
    const name = input.trim();
    if (name.includes('/')) { alert('Name cannot contain "/".'); return; }
    try {
      await storage.putObject(bucket, prefix + name + (folder ? '/' : ''), new Blob([]),
        folder ? { contentType: FOLDER_TYPE, ifNoneMatch: '*' } : { ifNoneMatch: '*' });
    } catch (e) {
      alert(e && e.code === 'PreconditionFailed' ? `"${name}" already exists.` : `Failed: ${storageErrorMessage(e)}`);
    }
    refreshRef.current();
  };

  // The file input lives in the desktop document: a click in the desktop's context menu gives the
  // user activation to that document, not to this window's frame.
  const pickUploads = (dir, folder) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (folder) input.webkitdirectory = true;
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      input.remove();
      if (files.length) runTransfer('Upload', (ctx) => uploadPicked(files, dir, ctx));
    }, { once: true });
    input.addEventListener('cancel', () => input.remove(), { once: true });
    document.body.appendChild(input);
    input.click();
  };

  const contextMenuAt = (event) => {
    const openContextMenu = platform.host.getService('001-core.layout', 'show-context-menu');
    if (!openContextMenu) return null;
    const rect = props.getBoundingClientRect();
    return (actions) => openContextMenu(event.clientX + rect.x, event.clientY + rect.y, toContextMenuItems(actions));
  };

  const showStorageItemMenu = (item, event, selection) => {
    const show = contextMenuAt(event);
    if (!show) return;
    const uris = Array.isArray(selection) && selection.length > 1 ? [...selection] : [item.uri];
    const actions = [];
    if (uris.length > 1) {
      const movable = uris.filter((u) => parseStorageUri(u).key);
      actions.push({ id: 'st_download', title: 'Download', run: () => downloadObjects(uris).catch(reportError('Download failed')) });
      if (movable.length) {
        actions.push({ id: 'st_div_clip', divider: true });
        actions.push({ id: 'st_copy', title: `Copy ${movable.length} items`, run: () => setClipboard('copy', movable) });
        actions.push({ id: 'st_cut', title: `Cut ${movable.length} items`, run: () => setClipboard('cut', movable) });
      }
      actions.push({ id: 'st_div_delete', divider: true });
      actions.push({ id: 'st_delete', title: `Delete ${uris.length} items`, run: () => deleteStorageItems(uris) });
    } else if (item.kind === 'bucket') {
      const path = pathOfStorageUri(item.uri);
      actions.push({ id: 'st_open', title: 'Open', run: () => goTo(item.uri) });
      if (path) actions.push({ id: 'st_open_notepad', title: 'Open in Notepad', run: () => platform.host.openWindow('ui.notepad', path) });
      actions.push({ id: 'st_props', title: 'Properties', run: () => setPropsFile(item.uri) });
      actions.push({ id: 'st_div_delete', divider: true });
      actions.push({ id: 'st_delete', title: 'Delete Bucket', run: () => deleteStorageItems([item.uri]) });
    } else {
      // An item with a path in the mount is a file or folder like any other: apps open it there.
      const path = pathOfStorageUri(item.uri);
      const ext = item.name.split('.').pop().toLowerCase();
      const openIn = (commandName) => () => openMounted(path, item.size || 0, () => platform.host.openWindow(commandName, path), commandName === 'ui.audioplayer');
      if (item.kind === 'object' && path) {
        actions.push({ id: 'st_edit', title: 'Edit', run: openIn('ui.notepad') });
        if (SCRIPT_EXTS.has(ext)) actions.push({ id: 'st_run', title: 'Run', run: () => whenOpened(path).then(() => runScript(path)) });
        if (ext === 'py') actions.push({ id: 'st_run_python', title: 'Run in Python', run: openIn('ui.python') });
      }
      actions.push({ id: 'st_open', title: 'Open', run: () => openStorageItem(item) });
      if (item.kind === 'folder' && path) actions.push({ id: 'st_open_notepad', title: 'Open in Notepad', run: () => platform.host.openWindow('ui.notepad', path) });
      if (item.kind === 'object') {
        actions.push({ id: 'st_download', title: 'Download', run: () => downloadObjects([item.uri]).catch(reportError('Download failed')) });
      }
      actions.push({ id: 'st_rename', title: 'Rename', run: () => renameStorageItem(item.uri) });
      actions.push({ id: 'st_div_clip', divider: true });
      actions.push({ id: 'st_copy', title: 'Copy', run: () => setClipboard('copy', [item.uri]) });
      actions.push({ id: 'st_cut', title: 'Cut', run: () => setClipboard('cut', [item.uri]) });
      actions.push({ id: 'st_props', title: 'Properties', run: () => setPropsFile(item.uri) });
      actions.push({ id: 'st_div_delete', divider: true });
      actions.push({ id: 'st_delete', title: 'Delete', run: () => deleteStorageItems([item.uri]) });
      // Edit (Notepad) and Run in Python are above: don't list them again.
      const offered = new Set(['ui.notepad']);
      if (ext === 'py') offered.add('ui.python');
      const openWith = item.kind === 'object' && path && platform.host.getCommandsForExtension
        ? platform.host.getCommandsForExtension(ext).filter((app) => !offered.has(app.name))
        : [];
      if (openWith.length) {
        actions.push({ id: 'st_div_open_with', divider: true });
        actions.push({ id: 'st_open_with', title: 'Open with', children: openWith.map((app) => ({ id: `ow_${app.name}`, title: app.title, run: openIn(app.name) })) });
      }
    }
    show(actions);
  };

  const showStorageBackgroundMenu = (event) => {
    if (!storageReady) return;
    const show = contextMenuAt(event);
    if (!show) return;
    const dir = dirRef.current;
    if (!parseStorageUri(dir).bucket) {
      show([{ id: 'st_new_bucket', title: 'New Bucket…', run: () => createBucketClick() }]);
      return;
    }
    const actions = [];
    const cb = window.top?.__vfsClipboard;
    if (cb && cb.paths.length) {
      const more = cb.paths.length > 1 ? ` and ${cb.paths.length - 1} more` : '';
      actions.push({ id: 'paste', title: `Paste "${entryName(cb.paths[0])}"${more}`, run: () => pasteRef.current(dir, cb) });
      actions.push({ id: 'div_paste', divider: true });
    }
    actions.push({ id: 'st_new_folder', title: 'New Folder', run: () => makeStorageEntry(dir, true) });
    actions.push({ id: 'st_new_file', title: 'New File', run: () => makeStorageEntry(dir, false) });
    actions.push({ id: 'st_div_upload', divider: true });
    actions.push({ id: 'st_upload', title: 'Upload Files…', run: () => pickUploads(dir, false) });
    actions.push({ id: 'st_upload_folder', title: 'Upload Folder…', run: () => pickUploads(dir, true) });
    const path = pathOfStorageUri(dir);
    if (path) {
      actions.push({ id: 'st_div_notepad', divider: true });
      actions.push({ id: 'st_open_dir_notepad', title: 'Open Folder in Notepad', run: () => platform.host.openWindow('ui.notepad', path) });
    }
    show(actions);
  };
  const showFileActionsHandler = (file, event, selection) => {
    const openContextMenu = platform.host.getService(
      "001-core.layout",
      "show-context-menu"
    );
    if (!openContextMenu) return;
    const rect = props.getBoundingClientRect();
    const k = cmdPrefix.current;
    const call = (name, ...values) => () => platform.host.callCommand(`${k}.${name}`, ...values);
    const openIn = (commandName, ...values) => () => platform.host.openWindow(commandName, ...values);
    const fsService = (op, path) => () => platform.host.getService('root', 'fs')(op, path);

    // Batch actions for a multi-selection - shown instead of the single-item
    // action list below when the right-clicked item is part of a selection
    // of more than one item.
    if (Array.isArray(selection) && selection.length > 1) {
      const paths = [...selection];
      const hasFolder = paths.some(p => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } });
      const actions = [
        { id: 'download_selected', title: hasFolder ? 'Download files (skips folders)' : 'Download', run: call('download-files', paths) },
        { id: 'div_batch_clip', divider: true },
        { id: 'copy_selected', title: `Copy ${paths.length} items`, run: () => setClipboard('copy', paths) },
        { id: 'cut_selected', title: `Cut ${paths.length} items`, run: () => setClipboard('cut', paths) },
        ...(canCopyToStorage(paths) ? [{ id: 'copy_selected_storage', title: 'Copy to Object Storage…', run: () => copyToStorage(paths) }] : []),
        { id: 'div_batch', divider: true },
        { id: 'delete_selected', title: `Delete ${paths.length} items`, run: call('delete-files', paths) },
      ];
      openContextMenu(event.clientX + rect.x, event.clientY + rect.y, toContextMenuItems(actions));
      return;
    }

    const actions = [];
    const path = file.path = normalizePath(file.path);
    const stats = fs.statSync(path);
    if (stats.isFile()) {
      const ctxExt = file.name.split('.').pop().toLowerCase();
      actions.push({ id: 'edit_file', title: 'Edit', run: openIn('ui.notepad', path) });
      if (SCRIPT_EXTS.has(ctxExt)) actions.push({ id: 'run_file', title: 'Run', run: () => runScript(path) });
      if (ctxExt === 'py') actions.push({ id: 'run_python', title: 'Run in Python', run: openIn('ui.python', path) });
      actions.push({ id: 'open_file', title: 'Open', run: openIn('ui.iframe', path) });
      actions.push({ id: 'download_file', title: 'Download', run: call('download-file', path) });
      actions.push({ id: 'delete_file', title: 'Delete', run: fsService('rm', path) });
      actions.push({ id: 'rename_file', title: 'Rename', run: call('rename', path) });
      // Compare with…: Dev Utils' Diff, which asks for the other file.
      if (platform.host.getCommand('ui.dev-utils')) actions.push({ id: 'diff_file', title: 'Compare with…', run: openIn('ui.dev-utils', 'diff', path) });
      if (ctxExt === 'zip') actions.push({ id: 'zip_extract', title: 'Extract here', run: call('zip-extract', path) });
      actions.push({ id: 'zip_compress_file', title: 'Compress to ZIP', run: call('zip-compress', path) });
      actions.push({ id: 'div_clip', divider: true });
      actions.push({ id: 'copy_file', title: 'Copy', run: call('copy-file', path) });
      actions.push({ id: 'cut_file', title: 'Cut', run: call('cut-file', path) });
      if (canCopyToStorage([path])) actions.push({ id: 'copy_file_storage', title: 'Copy to Object Storage…', run: () => copyToStorage([path]) });
      actions.push({ id: 'props_file', title: 'Properties', run: call('show-properties', path) });
      // Edit (Notepad), Open (Browser) and Run in Python are already above: don't list them again.
      const offered = new Set(['ui.notepad', 'ui.iframe']);
      if (ctxExt === 'py') offered.add('ui.python');
      const openWithApps = platform.host.getCommandsForExtension ? platform.host.getCommandsForExtension(ctxExt) : [];
      const openWithChildren = openWithApps
        .filter(app => !offered.has(app.name))
        .map(app => ({ id: `ow_${app.name}`, title: app.title, run: openIn(app.name, path) }));
      if (openWithChildren.length) {
        actions.push({ id: 'divider_open_with', divider: true });
        actions.push({ id: 'open_with', title: 'Open with', children: openWithChildren });
      }
    } else {
      actions.push({ id: 'open_file', title: 'Open in explorer', run: openIn('explorer', path) });
      // Notepad opens a folder as its workspace (Explorer tree, Go to File, Find in Files).
      actions.push({ id: 'open_folder_notepad', title: 'Open in Notepad', run: openIn('ui.notepad', path) });
      actions.push({ id: 'delete_file', title: 'Delete', run: fsService('rmdir', path) });
      actions.push({ id: 'rename_dir', title: 'Rename', run: call('rename', path) });
      actions.push({ id: 'zip_compress_dir', title: 'Compress to ZIP', run: call('zip-compress', path) });
      actions.push({ id: 'div_clip_dir', divider: true });
      actions.push({ id: 'copy_dir', title: 'Copy', run: call('copy-file', path) });
      actions.push({ id: 'cut_dir', title: 'Cut', run: call('cut-file', path) });
      if (canCopyToStorage([path])) actions.push({ id: 'copy_dir_storage', title: 'Copy to Object Storage…', run: () => copyToStorage([path]) });
      actions.push({ id: 'props_dir', title: 'Properties', run: call('show-properties', path) });
    }

    openContextMenu(event.clientX + rect.x, event.clientY + rect.y, toContextMenuItems(actions));
  };

  const showDirActionsHandler = (event) => {
    const openContextMenu = platform.host.getService('001-core.layout', 'show-context-menu');
    if (!openContextMenu) return;
    const rect = props.getBoundingClientRect();
    const dir = dirRef.current;
    const k = cmdPrefix.current;
    const call = (name, ...values) => () => platform.host.callCommand(`${k}.${name}`, ...values);
    const cb = window.top?.__vfsClipboard;
    const actions = [];
    if (cb && cb.paths.length) {
      actions.push({ id: 'paste', title: `Paste "${entryName(cb.paths[0])}"${cb.paths.length > 1 ? ` and ${cb.paths.length - 1} more` : ''}`, run: call('paste-files', dir) });
      actions.push({ id: 'div_paste', divider: true });
    }
    actions.push({ id: 'mk_folder', title: 'New Folder', run: call('make-dir', dir) });
    actions.push({ id: 'mk_file_bg', title: 'New File', run: call('make-file', dir) });
    actions.push({ id: 'div_notepad_bg', divider: true });
    actions.push({ id: 'open_dir_notepad', title: 'Open Folder in Notepad', run: () => platform.host.openWindow('ui.notepad', dir) });
    openContextMenu(event.clientX + rect.x, event.clientY + rect.y, toContextMenuItems(actions));
  };

  // --- Drag & drop: move files between explorer windows, and import files from the OS ---

  const isDescendantOrSame = (parentPath, childPath) => {
    const normalizedParent = normalizePath(parentPath);
    const normalizedChild = normalizePath(childPath);
    if (normalizedChild === normalizedParent) return true;
    const prefix = normalizedParent.endsWith("/") ? normalizedParent : `${normalizedParent}/`;
    return normalizedChild.startsWith(prefix);
  };

  const moveEntry = (sourcePath, targetDir) => {
    const normalizedSource = normalizePath(sourcePath);
    const name = normalizedSource.split("/").filter(Boolean).pop();
    const destPath = normalizePath(`${targetDir}/${name}`);
    if (destPath === normalizedSource) return;
    if (isDescendantOrSame(normalizedSource, destPath)) {
      alert("Cannot move a folder into itself.");
      return;
    }
    if (fs.existsSync(destPath)) {
      if (!confirm(`"${name}" already exists in the destination. Overwrite?`)) return;
      const stat = fs.statSync(destPath);
      if (stat.isDirectory()) fs.rmdirSync(destPath);
      else fs.unlinkSync(destPath);
    }
    try {
      fs.renameSync(normalizedSource, destPath);
    } catch (err) {
      console.error("Failed to move", normalizedSource, "->", destPath, err);
      alert(`Failed to move "${name}".`);
    }
  };

  // Recursively imports a dropped OS file/directory entry (File System Entry API).
  const importDroppedEntry = async (entry, targetDir) => {
    const destPath = normalizePath(`${targetDir}/${entry.name}`);
    if (entry.isDirectory) {
      if (!fs.existsSync(destPath)) fs.mkdirSync(destPath, { recursive: true });
      const reader = entry.createReader();
      const readAllEntries = () =>
        new Promise((resolve, reject) => {
          const all = [];
          const readBatch = () => {
            reader.readEntries((batch) => {
              if (batch.length === 0) {
                resolve(all);
                return;
              }
              all.push(...batch);
              readBatch();
            }, reject);
          };
          readBatch();
        });
      const children = await readAllEntries();
      for (const child of children) await importDroppedEntry(child, destPath);
    } else {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      const buffer = await file.arrayBuffer();
      fs.writeFileSync(destPath, Buffer.from(buffer));
    }
  };

  const importDroppedFile = async (file, targetDir) => {
    const buffer = await file.arrayBuffer();
    fs.writeFileSync(normalizePath(`${targetDir}/${file.name}`), Buffer.from(buffer));
  };

  // Imports files/folders dragged in from the user's computer.
  const importExternalDrop = async (dataTransfer, targetDir) => {
    const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
    const entries = items
      .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (entries.length > 0) {
      for (const entry of entries) await importDroppedEntry(entry, targetDir);
    } else {
      const droppedFiles = Array.from(dataTransfer.files || []);
      for (const file of droppedFiles) await importDroppedFile(file, targetDir);
    }
  };

  const handleDragOver = (event) => {
    event.preventDefault();
    event.stopPropagation();
    const isVfsMove = event.dataTransfer.types.includes("application/x-vfs-path")
      || event.dataTransfer.types.includes("application/x-vfs-paths")
      || event.dataTransfer.types.includes(OBJECTS_MIME);
    event.dataTransfer.dropEffect = isVfsMove ? "move" : "copy";
  };

  // Handles a drop onto `targetDir` - either moving item(s) dragged from an explorer
  // window (`application/x-vfs-paths` for a multi-selection drag, `application/x-vfs-path`
  // for a single item), importing a file from FS.html (`application/x-fs-export`),
  // or importing files/folders dragged from the OS.
  const handleDrop = (event, targetDir) => {
    event.preventDefault();
    event.stopPropagation();

    // Object Storage: objects dragged out of a storage view (application/x-wos-objects), and
    // anything dropped onto a storage location. Both ways it's a move, like between folders.
    // A folder of the mount is its storage location, and paths dragged from the mount (another
    // app's list of a mounted folder) are its objects.
    if (!isStorageUri(targetDir)) targetDir = storageUriOfPath(targetDir) || targetDir;
    let objectUris = [];
    try {
      const v = JSON.parse(event.dataTransfer.getData(OBJECTS_MIME) || '[]');
      if (Array.isArray(v)) objectUris = v.filter(isStorageUri);
    } catch (_) {}
    if (!objectUris.length) {
      let dragged = [];
      try {
        const v = JSON.parse(event.dataTransfer.getData("application/x-vfs-paths") || '[]');
        if (Array.isArray(v)) dragged = v.filter((p) => typeof p === 'string');
      } catch (_) {}
      if (!dragged.length && event.dataTransfer.getData("application/x-vfs-path")) dragged = [event.dataTransfer.getData("application/x-vfs-path")];
      const mapped = dragged.map(storageUriOfPath);
      if (dragged.length && mapped.every(Boolean)) objectUris = mapped;
    }
    if ((isStorageUri(targetDir) || objectUris.length) && !storageReady) {
      notify('Object Storage unavailable', 'This browser has no origin private file system', 4000);
      return;
    }
    if (isStorageUri(targetDir)) {
      let sources = objectUris;
      if (!sources.length) {
        try {
          const v = JSON.parse(event.dataTransfer.getData("application/x-vfs-paths") || '[]');
          if (Array.isArray(v)) sources = v.filter((p) => typeof p === 'string' && p.startsWith('/'));
        } catch (_) {}
      }
      if (!sources.length) {
        const p = event.dataTransfer.getData("application/x-vfs-path");
        if (p && p.startsWith('/')) sources = [p];
      }
      if (sources.length) { runTransfer('Move', (ctx) => transferToStorage(sources, targetDir, 'move', ctx)); return; }
      if (event.dataTransfer.getData("application/x-fs-export")) { notify('Drop it into a folder first', '', 3000); return; }
      runTransfer('Upload', (ctx) => uploadDrop(event.dataTransfer, targetDir, ctx));
      return;
    }
    if (objectUris.length) { runTransfer('Move', (ctx) => transferToVfs(objectUris, targetDir, 'move', ctx)); return; }

    const vfsPathsJson = event.dataTransfer.getData("application/x-vfs-paths");
    if (vfsPathsJson) {
      let paths = [];
      try { paths = JSON.parse(vfsPathsJson); } catch (_) {}
      if (Array.isArray(paths) && paths.length) {
        paths.forEach((p) => moveEntry(p, targetDir));
        setSelectedPaths([]);
        refresh();
        return;
      }
    }

    const vfsPath = event.dataTransfer.getData("application/x-vfs-path");
    if (vfsPath) {
      moveEntry(vfsPath, targetDir);
      refresh();
      return;
    }

    // File dragged from FS.html — data is in window.top.__fsDrop
    const fsExport = event.dataTransfer.getData("application/x-fs-export");
    if (fsExport) {
      const drop = window.top?.__fsDrop;
      if (drop) {
        try {
          const destPath = `${targetDir}/${drop.name}`.replace(/\/+/g, "/");
          fs.writeFileSync(destPath, drop.binary ? Buffer.from(drop.content) : drop.content);
          refresh();
        } catch (e) { console.error("FS export import failed", e); }
      }
      return;
    }

    importExternalDrop(event.dataTransfer, targetDir)
      .then(refresh)
      .catch((err) => console.error("Failed to import dropped files", err));
  };

  const inStorage = isStorageUri(dirRef.current);
  const storageBucket = inStorage ? parseStorageUri(dirRef.current).bucket : null;
  const breadcrumbs = inStorage ? getStorageBreadcrumbs(dirRef.current) : getBreadcrumbs(dirRef.current);

  const selectedFilePaths = selectedPaths.filter((p) => {
    if (isStorageUri(p)) return !isFolderKey(parseStorageUri(p).key);
    try { return fs.statSync(p).isFile(); } catch (_) { return false; }
  });
  const canDownloadSelected = selectedFilePaths.length > 0;
  const downloadSelected = () => {
    if (!canDownloadSelected) return;
    if (inStorage) { downloadObjects(selectedFilePaths).catch(reportError('Download failed')); return; }
    selectedFilePaths.forEach(downloadFile);
    if (selectedFilePaths.length !== selectedPaths.length) {
      platform.host.callCommand('notify', {
        title: 'Some items skipped',
        body: `${selectedPaths.length - selectedFilePaths.length} folder(s) skipped (folders can't be downloaded individually)`,
        duration: 4000,
      });
    }
  };

  return (
    <div
      ref={rootRef}
      style={{ display: "flex", height: "100%", flexDirection: "column", position: "relative" }}
      className="file-explorer"
    >
      {propsFile && (
        <div className="explorer-modal-overlay" onClick={() => setPropsFile(null)}>
          <div className="explorer-modal" onClick={e => e.stopPropagation()}>
            <h3>Properties</h3>
            {isStorageUri(propsFile) ? <StorageProperties uri={propsFile} /> : (() => {
              try {
                const stat=fs.statSync(propsFile); const name=propsFile.split('/').pop(); const dir=propsFile.split('/').slice(0,-1).join('/')||'/';
                const ext=getFileExtension(name); const isDir=stat.isDirectory();
                const fmtSize=n=>n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(1)} KB`:n<1073741824?`${(n/1048576).toFixed(1)} MB`:`${(n/1073741824).toFixed(2)} GB`;
                let childCount=null; if(isDir){try{childCount=fs.readdirSync(propsFile).length;}catch(_){}}
                const rows=[['Name',name],['Location',dir],['Type',isDir?'Folder':(ext?`${ext.slice(1).toUpperCase()} file`:'File')]];
                if(isDir&&childCount!==null)rows.push(['Contents',`${childCount} item${childCount!==1?'s':''}`]);
                else if(!isDir)rows.push(['Size',fmtSize(stat.size||0)]);
                if(stat.mtime)rows.push(['Modified',new Date(stat.mtime).toLocaleString()]);
                return(<table><tbody>{rows.map(([k,v])=>(
                  <tr key={k}>
                    <td className="prop-key">{k}</td>
                    <td>{v}</td>
                  </tr>
                ))}</tbody></table>);
              } catch(e){return <div className="prop-error">Error: {e.message}</div>;}
            })()}
            <div className="explorer-modal-actions">
              <button className="explorer-btn" onClick={() => setPropsFile(null)}>OK</button>
            </div>
          </div>
        </div>
      )}
      <header>
        <div className="toolbar-nav-buttons">
          <span
            className={`material-symbols-outlined ${historyIndexRef.current <= 0 ? "disabled" : ""}`}
            onClick={goBack}
            aria-label="back"
            title="back"
          >
            chevron_left
          </span>
          <span
            className={`material-symbols-outlined ${historyIndexRef.current >= historyRef.current.length - 1 ? "disabled" : ""}`}
            onClick={goForward}
            aria-label="forward"
            title="forward"
          >
            chevron_right
          </span>
          <span
            className={`material-symbols-outlined ${dirRef.current === "/" || (dirRef.current === STORAGE_ROOT && !mountedRoot()) ? "disabled" : ""}`}
            onClick={goUp}
            aria-label="up"
            title="enclosing folder"
          >
            arrow_upward
          </span>
        </div>

        {searchActive ? (
          <div className="explorer-search">
            <input
              className="explorer-search-input"
              autoFocus
              type="text"
              value={searchQuery}
              onChange={e => onSearchChange(e.target.value)}
              onKeyDown={e => e.key === 'Escape' && deactivateSearch()}
              placeholder={`Search in ${dirRef.current}…`}
            />
            <span className="material-symbols-outlined explorer-search-close" onClick={deactivateSearch}>close</span>
          </div>
        ) : (
          <div className="breadcrumbs">
            {breadcrumbs.map((crumb, idx) => (
              <React.Fragment key={crumb.path}>
                {idx > 0 ? <span className="sep material-symbols-outlined">chevron_right</span> : null}
                <span
                  className={`crumb ${crumb.path === dirRef.current ? "current" : ""}`}
                  onClick={() => navigateTo(crumb.path)}
                  title={crumb.path}
                >
                  {idx === 0 ? <span className="material-symbols-outlined" style={{ fontSize: '16px', verticalAlign: 'middle' }}>{crumb.icon || 'dns'}</span> : crumb.name}
                </span>
              </React.Fragment>
            ))}
          </div>
        )}

        <div className="toolbar-actions">
          <span
            className="material-symbols-outlined"
            onClick={activateSearch}
            aria-label="search"
            title="search"
          >
            search
          </span>
          <span
            className="material-symbols-outlined"
            onClick={makeDirClick}
            aria-label="create_new_folder"
            title={inStorage && !storageBucket ? "create bucket" : "create folder"}
          >
            create_new_folder
          </span>
          <span
            className={`material-symbols-outlined ${inStorage && !storageBucket ? "disabled" : ""}`}
            onClick={makeFileClick}
            aria-label="create_file"
            title="create file"
          >
            post_add
          </span>
          {storageBucket ? (
            <span
              className="material-symbols-outlined"
              onClick={() => pickUploads(dirRef.current, false)}
              aria-label="upload"
              title="upload files from this computer"
            >
              upload
            </span>
          ) : null}
          <span
            className="material-symbols-outlined"
            onClick={mountLocalFolderClick}
            aria-label="mount_local_folder"
            title="mount local folder"
          >
            drive_folder_upload
          </span>
          <span
            className={`material-symbols-outlined ${canDownloadSelected ? "" : "disabled"}`}
            onClick={downloadSelected}
            aria-label="download"
            title="download selected file(s)"
          >
            download
          </span>
          <span
            className={`material-symbols-outlined ${detailsOpen ? "active" : ""}`}
            onClick={() => setDetailsOpen((o) => !o)}
            aria-label="details"
            title="toggle details panel"
          >
            info
          </span>
        </div>
      </header>
      {searchActive && searchQuery.trim() && (
        <div className="explorer-search-results">
          {searchResults.length === 0 ? (
            <div className="explorer-search-empty">No results for "{searchQuery}"</div>
          ) : searchResults.map((r, i) => (
            <div key={i} className="explorer-search-result" onDoubleClick={() => openSearchResult(r)}>
              <span className="material-symbols-outlined">{r.isDir ? 'folder' : 'insert_drive_file'}</span>
              <span className="result-name">{r.name}</span>
              <span className="result-path">{r.path}</span>
            </div>
          ))}
        </div>
      )}
      <div className="file-explorer-body" style={{ position: 'relative' }}>
        <nav className="file-explorer-nav">
          <div className="nav-section-title">Favorites</div>
          {NAV_SHORTCUTS.map((item) => (
            <div
              key={item.path}
              className={dirRef.current === item.path ? "active" : ""}
              onClick={() => navigateTo(item.path)}
              onDragOver={handleDragOver}
              onDrop={(ev) => handleDrop(ev, item.path)}
            >
              <span className="material-symbols-outlined">{item.icon}</span>
              <span>{item.label}</span>
            </div>
          ))}
          {storageReady && (
            <>
              <div className="nav-section-title">Object Storage</div>
              <div
                className={dirRef.current === STORAGE_ROOT ? "active" : ""}
                data-storage-nav=""
                onClick={() => navigateTo(STORAGE_ROOT)}
              >
                <span className="material-symbols-outlined">cloud</span>
                <span className="nav-label">All Buckets</span>
              </div>
              {buckets.map((name) => {
                const uri = storageUri(name);
                return (
                  <div
                    key={uri}
                    className={dirRef.current === uri ? "active" : ""}
                    data-storage-nav={name}
                    title={name}
                    onClick={() => navigateTo(uri)}
                    onDragOver={handleDragOver}
                    onDrop={(ev) => handleDrop(ev, uri)}
                  >
                    <span className="material-symbols-outlined">inventory_2</span>
                    <span className="nav-label">{name}</span>
                  </div>
                );
              })}
            </>
          )}
        </nav>
        <section className="dir-list">
          {inStorage ? (
            <StorageList
              key={dirRef.current}
              uri={dirRef.current}
              version={storageVersion}
              selectedPaths={selectedPaths}
              onSelect={setSelectedPaths}
              onOpen={openStorageItem}
              onItemMenu={showStorageItemMenu}
              onBackgroundMenu={showStorageBackgroundMenu}
              handleDragOver={handleDragOver}
              handleDrop={handleDrop}
              onLoaded={setStorageItems}
            />
          ) : (
            <ListDirConponent
              key={dirRef.current}
              dir={dirRef.current}
              openFile={openFile}
              showFileActions={showFileActionsHandler}
              showDirActions={showDirActionsHandler}
              handleDragOver={handleDragOver}
              handleDrop={handleDrop}
              selectedPaths={selectedPaths}
              onSelect={setSelectedPaths}
            />
          )}
          <div className="file-explorer-status" data-transfer={transfer ? "active" : undefined}>
            {transfer ? (
              <>
                <span className="transfer-label">
                  {transfer.title}{transfer.name ? `: ${transfer.name}` : '…'}
                  {transfer.count > 1 ? ` (${transfer.count})` : ''}
                  {transfer.total ? ` — ${Math.min(100, Math.floor((transfer.written / transfer.total) * 100))}%` : ''}
                </span>
                <span className="transfer-cancel" role="button" onClick={cancelTransfer}>Cancel</span>
              </>
            ) : (() => {
              const n = inStorage ? storageItems.length : dirList.length;
              return `${n} item${n === 1 ? "" : "s"}`;
            })()}
          </div>
        </section>
        {detailsOpen && (inStorage
          ? <StorageDetails uris={selectedPaths} items={storageItems} />
          : <DetailsPanel paths={selectedPaths} />)}
      </div>
    </div>
  );
};

const ListDirConponent = ({ dir, openFile, showFileActions, showDirActions, handleDragOver, handleDrop, selectedPaths, onSelect }) => {
  dir ??= DESKTOP_PATH;

  const imageExtensions = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif",
  ]);

  const imageMimeTypes = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
  };

  const fs = platform.host.getFS();
  const ls = fs.readdirSync(dir, {}).map((x) => ({
    name: x,
    path: `${dir}/${x}`,
    type: fs.statSync(`${dir}/${x}`).isDirectory() ? "dir" : "file",
    meta: { ext: getFileExtension(x) },
  }));

  const files = [...ls];

  // Selection is lifted up to the parent App (so the details panel can react
  // to it live) instead of local state. `selectedPaths` is a plain array;
  // `selectedSet` is just a membership-check convenience for rendering.
  const selectedSet = new Set(selectedPaths);

  // Anchor for shift-click range selection - the index (in current visual/
  // sort order) of the last item clicked without Shift. Local to this
  // component (which remounts, via its `key={dir}` in App, on every
  // directory change) so the anchor naturally resets when navigating.
  const lastClickedIndexRef = React.useRef(null);

  // Standard file-manager click semantics:
  // - plain click: select just this item.
  // - Ctrl/Cmd-click: toggle this item's membership in the selection.
  // - Shift-click: select the contiguous range from the last plain/ctrl
  //   click to this item, in the current visual order.
  const handleItemClick = (file, index, event) => {
    event.stopPropagation();
    const isToggle = event.metaKey || event.ctrlKey;
    const isRange = event.shiftKey;

    if (isRange && lastClickedIndexRef.current !== null) {
      const start = Math.min(lastClickedIndexRef.current, index);
      const end = Math.max(lastClickedIndexRef.current, index);
      onSelect(files.slice(start, end + 1).map((f) => f.path));
      return;
    }

    if (isToggle) {
      const next = new Set(selectedPaths);
      if (next.has(file.path)) next.delete(file.path);
      else next.add(file.path);
      onSelect(Array.from(next));
      lastClickedIndexRef.current = index;
      return;
    }

    onSelect([file.path]);
    lastClickedIndexRef.current = index;
  };

  // Image thumbnails are generated as blob URLs read straight from the
  // virtual fs instead of `/(sw)<path>` - the explorer renders inside an
  // `about:blank` window iframe, which has no service-worker controller, so
  // sub-resource fetches (CSS background-image) to `/(sw)/...` never reach
  // the SW's fetch handler (unlike `<iframe src="/(sw)/...">` navigations,
  // which the SW intercepts regardless of the embedding document's controller).
  const [thumbnails, setThumbnails] = React.useState({});
  const filesKey = files.map((f) => f.path).join(" ");
  React.useEffect(() => {
    const urls = [];
    const next = {};
    files.forEach((file) => {
      if (file.type !== "file" || !imageExtensions.has(file.meta.ext)) return;
      try {
        const data = fs.readFileSync(file.path);
        const blob = new Blob([data], { type: imageMimeTypes[file.meta.ext] || "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        next[file.path] = url;
        urls.push(url);
      } catch (err) {
        console.error("Failed to load thumbnail for", file.path, err);
      }
    });
    setThumbnails(next);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [filesKey]);

  // File-type icons (EXT_ICON_MAP), as blob URLs for the same reason as the thumbnails above.
  const iconUrls = useIconUrls();

  const containerRef = React.useRef(null);
  useGridStyles(containerRef);

  const rightClickHandler = (file, event) => {
    event.preventDefault();
    event.stopPropagation();
    // Right-clicking an item that's already part of a multi-selection keeps
    // the whole selection (so batch actions apply); right-clicking anything
    // else replaces the selection with just that item, as before.
    const keepSelection = selectedPaths.length > 1 && selectedSet.has(file.path);
    if (!keepSelection) {
      onSelect([file.path]);
      lastClickedIndexRef.current = files.findIndex((f) => f.path === file.path);
    }
    const effectiveSelection = keepSelection ? selectedPaths : [file.path];
    const customEvent = new CustomEvent("showmenu", { detail: {} });
    event.target.dispatchEvent(customEvent);
    showFileActions(file, event, effectiveSelection);
  };

  const [dragOverPath, setDragOverPath] = React.useState(null);
  const [mainDragOver, setMainDragOver] = React.useState(false);

  const dragStartHandler = (file, event) => {
    // Dragging an item that's part of the current multi-selection carries
    // the whole selection along; dragging a non-selected item (even while
    // other items are selected) only drags that one item.
    const isMultiDrag = selectedPaths.length > 1 && selectedSet.has(file.path);
    if (isMultiDrag) {
      event.dataTransfer.setData("application/x-vfs-paths", JSON.stringify(selectedPaths));
    }
    // Always set the singular path too - the item actually under the
    // pointer - so other single-file drop targets (audio player, desktop,
    // fs-inspector) keep working exactly as before for both single- and
    // multi-drag.
    event.dataTransfer.setData("application/x-vfs-path", file.path);
    event.dataTransfer.effectAllowed = "move";
    if (window.top) window.top.__vfsDragPath = file.path;
  };

  const clipboard = window.top?.__vfsClipboard;
  const cutPaths = clipboard?.op === 'cut' ? new Set(clipboard.paths) : new Set();

  return (
    <main
      className={`${DESKTOP_CONTAINER_CLASS}-files ${mainDragOver ? "drag-over" : ""}`}
      ref={containerRef}
      data-dir={dir}
      onClick={() => { onSelect([]); lastClickedIndexRef.current = null; }}
      onContextMenu={(ev) => { ev.preventDefault(); showDirActions && showDirActions(ev); }}
      onDragOver={(ev) => {
        handleDragOver(ev);
        setMainDragOver(true);
      }}
      onDragLeave={() => setMainDragOver(false)}
      onDrop={(ev) => {
        setMainDragOver(false);
        handleDrop(ev, dir);
      }}
    >
      {files.map((file, index) => (
        <div
          key={file.path}
          className={`file-item ${selectedSet.has(file.path) ? "selected" : ""} ${cutPaths.has(file.path) ? "cut" : ""} ${dragOverPath === file.path ? "drag-over" : ""}`}
          draggable
          onDragStart={(ev) => dragStartHandler(file, ev)}
          onDragOver={
            file.type === "dir"
              ? (ev) => {
                  handleDragOver(ev);
                  setDragOverPath(file.path);
                }
              : undefined
          }
          onDragLeave={file.type === "dir" ? () => setDragOverPath(null) : undefined}
          onDrop={
            file.type === "dir"
              ? (ev) => {
                  setDragOverPath(null);
                  handleDrop(ev, file.path);
                }
              : undefined
          }
          onClick={(ev) => handleItemClick(file, index, ev)}
          onDoubleClick={() => openFile(file)}
          onContextMenu={(ev) => rightClickHandler(file, ev)}
        >
          <div
            className={`file`}
            data-ext={file.meta.ext}
            style={{
              backgroundImage: `url('${
                file.type === "file" && imageExtensions.has(file.meta.ext) && thumbnails[file.path]
                  ? thumbnails[file.path]
                  : iconUrls[file.meta.ext] ?? iconUrls[""] ?? ""
              }')`,
              backgroundRepeat: "no-repeat",
              backgroundSize: "cover",
              backgroundPosition: "center center",
            }}
          ></div>
          <span className="file-name">
            {file.name}
          </span>
        </div>
      ))}
    </main>
  );
};

// The built-in file manager (`fileManager: true`: listed in Settings › Managers, where
// another installed one can be made the default for opening folders).
// Not callable:false: that marks internal registrations, which App Drawer and Spotlight leave out.
const { remove } = platform.host.registerCommand("explorer", run, {
  icon: "folder",
  title: "Files",
  description: "File manager: browse, open, copy, move and delete files and folders.",
  fileManager: true,
  fullScreen: false,
  header: {style: {backgroundColor: ''}}
});

// setTimeout(remove, 6000)

// The size this app opens at (the window manager's default, 700×420, is too small for it), kept on screen.
function sizeWindow(props, width, height) {
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const w = Math.min(width, vw - 16), h = Math.min(height, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - w - 8)), top: Math.max(8, Math.min(r.top, vh - h - 8)), width: w, height: h });
  } catch (_) { /* keep the default size */ }
}
