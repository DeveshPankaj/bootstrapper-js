# Files

**Runtime file:** `docs/public/mount/opt/apps/file-explorer/main.js` (VFS, `force_reload: true`, loaded first by `pkg-manager/loader.js`)
**Command:** `explorer`, with `fileManager: true`
**Desktop icons:** the `/opt/desktop/*.js` variants; `src/core/layout/desktop-fallback.tsx` is the compiled fallback for an unknown or failed variant.

## The default file manager

Files is the built-in file manager. Another installed app that registers with `meta.fileManager: true` can be picked in Settings › Managers (`fileManager` in `/etc/managers.json`): folders then open in it everywhere (the desktop, `Host.exec`, `openWindow('explorer', folder)`), while the Files icon (`explorer` with no folder) still opens Files. If that app is uninstalled, folders open in Files again. Test: `testing/scripts/test-file-manager-default.mjs`.

There used to be a compiled copy (`src/apps/file-explorer/index.tsx`, `ui.file-explorer`) kept in sync by hand, and a kernel fallback `explorer` command; both are gone. The old name still resolves to `explorer`.

## UI structure

The explorer renders a macOS Finder–style UI:

- **Toolbar** — gradient header with back/forward/up nav arrows and a clickable breadcrumb bar.
- **Sidebar** — "FAVORITES" section with shortcuts to Home (`/home/user1`), Mounted (`/mnt`), Root (`/`), then "OBJECT STORAGE" with All Buckets and each bucket.
- **Content** — icon grid; single-click selects, double-click opens.
- **Status bar** — item count, pinned to the bottom via `margin-top: auto` on `.file-explorer-status`.

## Object Storage

Files also browses [Object Storage](../features/object-storage.md), the S3-style store beside the vfs. That page covers what the user can do; these are the parts in `main.js`:

- **Locations** are URIs: `objects://`, `objects://bucket/`, `objects://bucket/folder/`. `dirRef` holds either a vfs path or a URI, and `isStorageUri()` decides which code runs.
- **The mount:** every bucket is also the vfs folder `/mnt/objects/<bucket>`. Files shows those folders as the storage view: `locationOf()` (the initial folder and `goTo`) turns such a path into its URI with `storageUriOfPath()`, and `pathOfStorageUri()` goes the other way (`null` for a key that can't be a path). Up from `objects://` goes to `/mnt`.
- **Opening an object** opens its mounted file (`openStorageObject` → `openMounted`): it first opens the file asynchronously (`whenOpened`), because a synchronous read before the mount has it open on disk fails with `EAGAIN`. Apps other than Media Player read whole files, so `confirmOpenSize` asks above 300 MB and refuses above 1 GB. The storage menus' Edit, Run, Run in Python and Open with go through the same path.
- **Two lists:** `ListDirConponent` shows vfs folders and `StorageList` shows storage. They share icons (`useIconUrls`) and grid styles (`useGridStyles`).
- **Transfers:** one per window, through `runTransfer(title, work)`. It drives the status bar (progress, Cancel) and the notices.
- **Drags** carry `application/x-wos-objects` (a JSON array of URIs), which `handleDrop` reads first. Items with a path also carry `application/x-vfs-path` / `application/x-vfs-paths` and set `window.top.__vfsDragPath` (cleared on `dragend`), for other apps' drop targets. A drop treats paths from the mount as objects, and a mounted folder as its storage location.
- **Clipboard:** `window.top.__vfsClipboard` holds vfs paths, storage URIs or both.
- **Keys into the vfs** go through `archiveEntryPath`, like entries of a zip. A key that would land outside the target folder, or on a kernel-owned path, stays in storage.
- **Always in Files:** a file manager chosen in Settings › Managers gets vfs folders, but `openWindow('explorer', 'objects://…')` stays here.

- **Search** of a vfs folder (`searchVfs`) doesn't go into `/mnt/objects`: listing a mounted folder opens its files on disk.

Tests: `testing/scripts/test-object-storage.mjs`, `test-object-mount-apps.mjs`.

## File-type icons

Icons live in the VFS under `/usr/share/icons/` (bootstrapped via `meta.json` with `force_reload: true`). In `main.js`, icons are read via `fs.readFileSync` and converted to blob URLs (revoked on unmount) — this is required because those files run inside `about:blank` iframes where `/(sw)/...` URLs are not intercepted by the service worker. `desktop-fallback.tsx` uses `/(sw)/usr/share/icons/...` directly since it runs in the main document.

## Drag and drop

### Within or between explorer windows (VFS move)

Every `.file-item` is `draggable`. `onDragStart` sets `dataTransfer` with MIME type `application/x-vfs-path` containing the source path. On drop, `handleDrop` detects this MIME type and calls `fs.renameSync(src, dest)`.

Guards:
- `isDescendantOrSame(src, dest)` — prevents moving a folder into itself.
- Overwrite confirmation if the destination name already exists.

### From the user's computer (import)

If `dataTransfer` has no `application/x-vfs-path`, `importExternalDrop` reads `dataTransfer.items` using `webkitGetAsEntry()` for file/directory entries, recursing into directories via `createReader().readEntries()`. Falls back to `dataTransfer.files` if `webkitGetAsEntry` is unavailable.

### Drop target highlighting

`.file-item.drag-over` and the main content area get a dashed blue outline (`drag-over` class) during hover. Drop targets call `event.preventDefault()` and `stopPropagation()` so dropping on a folder item doesn't also trigger the background drop handler.

## Navigation

Navigation uses a history stack (back/forward/up). `getBreadcrumbs(path)` splits the path into clickable segments for the path bar.

## File operations (context menu)

Right-clicking a file or empty area shows a context menu with: Open, Edit (notepad), Rename, Delete, Copy, Paste, New File, New Folder.

## Service worker path note

`/(sw)/<path>` URLs in `<iframe src>` navigations are intercepted by the service worker (`src/sw.ts`). The SW **must** `decodeURIComponent()` the path slice before VFS lookup — `URL.pathname` keeps percent-encoding (e.g. `%20` for spaces) but VFS paths use literal characters.
