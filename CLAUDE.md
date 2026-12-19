# bootstrapper-js — project notes for LLM context

This file captures architecture/convention knowledge accumulated while working on this
repo, so a fresh session can be productive quickly. See `README.md` for the
user-facing overview.

## Big picture

A browser-based "web OS" (TypeScript + React + BrowserFS). On load it boots a virtual
filesystem in IndexedDB, then renders a desktop shell (layout, window manager, desktop
icons) and a set of bundled mini-apps that run inside iframe "windows".

- Build: webpack, output to `./docs` (also the GitHub Pages preview root).
- Dev server: `pnpm start` → `http://localhost:8080`.
- Build once: `npx webpack`. This is a **production** build (minified JS, production
  React), which is what `docs/` should hold. `pnpm start` builds in development mode.
  `optimization.minimize: { html: false }` keeps `docs/index.html` unminified, so its CSP
  `<meta>` stays readable and the KRN-11 check can parse it.
- Every build/watch first runs `scripts/gen-meta-manifest.mjs` (meta.json `sha256`/`when`/
  `app` annotations) and `scripts/gen-registry-integrity.mjs` (registry `sha256`s), via
  `ManifestHashesPlugin` in `webpack.config.js`. After editing a `docs/public/mount` file
  without a build, run `node scripts/gen-meta-manifest.mjs` (`--check` only verifies).
- The webpack build always prints one pre-existing, unrelated warning about
  `src/shared/babel.js` critical dependency expression — ignore it.
- `webpack.config.js` returns two configs:
  - **kernel**: `bootstrapper`, `remote`, `sw`. It holds the one copy of React and Babel.
  - **apps**: `layout`, `iframe`, `notepad`, `xml-parser`, `modules`.
- **One React.** The kernel registers React as the `React` and `ReactDOM` services before it
  loads any bundle. ReactDOM is `react-dom` and `react-dom/client` merged.
  - In the apps config, `react`, `react-dom` and `react-dom/client` are aliased to
    `src/shared/react-shim.js` / `react-dom-shim.js`, which read those services. So every
    bundle and every vfs app shares the kernel's copy. Before this, each bundle carried its
    own (~180 KB each).
  - Import React normally (`import React from 'react'`).
  - **Preact:** `UI_LIBRARIES` in `webpack.config.js` aliases the kernel's imports to
    `preact/compat`. Swap with `pnpm add preact`, then `npx webpack --env ui=preact`
    (tried with Preact 11.3: the kernel is 96 KB instead of 290 KB).
    - **Gotcha:** Preact runs `useEffect` after the next frame, React almost at once. Anything that
      must happen before a frame's page loads (the Browser giving a first-party page its `platform`,
      `src/core/iframe/index.tsx`) belongs in `useLayoutEffect`.
- **Babel standalone** is needed only by the kernel. `remote.ts` hands it over with
  `provideBabel()`; `src/shared/index.ts` doesn't import it.
  - A `splitChunks` group puts it in its own `babel.bundle.js` (~2.7 MB). It changes only
    when Babel does, so a kernel deploy doesn't make browsers download it again (GitHub
    Pages revalidates by ETag).
  - `src/index.ts` loads `babel.bundle.js` and `remote.bundle.js` (either order), and
    `index.html` preloads both.
  - Don't `require` Babel from any other entry: it used to be in every bundle (49.6 MB
    total). How app files are transpiled (execString) is unchanged.
- **No source maps** in the production build (`devtool: false`); they were ~20 MB of
  `docs/`. `pnpm start` keeps cheap eval maps.

## Boot loading (what loads when)

The landing page (desktop) comes first, and everything else loads in the background after it.
`testing/scripts/perf/` measures this (`measure-boot.mjs`) and checks it (`test-boot-loading.mjs`).
`debug-boot-repeat.mjs [port] [boots]` boots fresh profiles repeatedly and reports the ones that went wrong, for races.
- **Service worker.** `registerServiceWorker()` (`src/kernel/sw-bridge.ts`) waits for
  `clients.claim()` instead of reloading on a first visit, so the boot runs once. A page
  that loaded while the worker was activating, after its claim (e.g. reloaded during the
  first install), sends the active worker `sw/claim` on `navigator.serviceWorker.ready`.
  Don't wait for a worker `statechange` instead: it may already have happened. It reloads
  only as a last resort, at most once per session.
- **meta.json sync** (`bootstrapMetaFiles`, `src/kernel/vfs.ts`). It fetches meta.json with
  `no-cache`, then downloads only files that are missing or whose `sha256` differs from the vfs
  copy (a repeat visit downloads nothing but meta.json). `when: "boot"` entries are awaited,
  and `when: "background"` ones are synced after landing, then announced with a `vfs:changed`
  event per folder written. A downloaded file whose hash doesn't
  match is refetched with `cache: 'reload'` (GitHub Pages caches for 10 minutes).
- **Installed apps are the `/opt/apps` folders.** An app is installed when
  `/opt/apps/<id>/` holds a main file, so deleting the folder uninstalls it.
  - **Manifest:** each folder carries its own `app.json` (`id, name, version, description, icon,
    category, author, main, commandName, registryUrl, installedAt`). App Manager writes it on
    install, update and rollback; the default apps ship one.
  - **Scanner:** `opt/apps/pkg-manager/loader.js` scans the folder at boot and on
    `wos:apps-installed`. It loads every `.js` main file (some apps first: `LOAD_FIRST`) and
    answers the `pkg.installed-apps` command, which App Manager, Spotlight and deep links read.
    Main files are always resolved inside the app's folder (BOOT-5/BOOT-10).
  - **Snapshot:** `/etc/pkg/installed.json` is only a compatibility snapshot of that list, and
    nothing decides from it. Once, a folder without `app.json` gets one from its old record.
  - **Hidden apps:** `/etc/pkg/uninstalled.json` hides apps removed in App Manager whose files
    the system restores.
  - **Test:** `testing/scripts/test-installed-from-folders.mjs`.
- **Default apps.** A fresh profile gets only the essential apps: File Explorer, Settings,
  Terminal, Spotlight, Audio Player and App Drawer, plus App Manager (installs everything else)
  and Image Viewer (the explorer opens images with it). Notepad and the dock are part of the
  shell. The default set is whichever apps have `/opt/apps/<id>/` entries (with `app.json`) in
  meta.json. `testing/scripts/test-default-apps.mjs` checks this.
- **Apps install once.** Preinstalled apps' meta.json entries are marked `app: "<id>"` by the
  generator. The kernel delivers an app once and records it in `/etc/pkg/seeded.json`. It never
  delivers it again: not after a meta.json change, and not after the user deletes its folder.
  It also skips apps in `uninstalled.json`. Other registry apps are downloaded only when the user
  installs them in App Manager. To ship an app update, bump its `version` in
  `docs/registry.json` (App Manager offers "Update"). The generator's `SYSTEM_APPS` (the shell's
  own apps) are the exception: they are `force_reload`, refreshed on hash change and restored if
  deleted.
- **Bundles.** In `src/modules/modules.json`, `preload: true` bundles (layout, iframe)
  load before the desktop, and the rest (notepad, xml-parser, modules) load after landing. `host.openWindow` on a
  command that a pending bundle will register waits for it (`setModulesPending`), not "not found".
- **Background work + spinner.** `src/kernel/background.ts`: `whenLandingReady()` (desktop
  rendered + idle), `trackBackground(work, label)` (shows the near-invisible 10px
  `#wos-background-spinner` at the bottom right while anything is pending). Apps reach them
  as `platform.host.whenLandingReady()` / `platform.host.trackBackgroundTask(work, label)`.
  "Rendered" means the layout set `<html data-wos-desktop>` once the desktop icons mounted
  (`markDesktopReady`), with a 3 s grace fallback after `.layout-default` appears.
- **Startup after landing** (`src/remote.ts`):
  - systemd's units start once the desktop is on screen, one unit per task. They used to run
    first and held the desktop back by most of a second.
  - Widgets (`load-widgets`) and the installed apps (`pkg-manager/loader.js`) load one per task.
    `initd.run` awaits the loader's `ready` (also the `pkg.apps-ready` command) before
    `deeplink.js` and `/.initd.run`.
  - The spinner ("starting services") stays on until both are done, and `host.openWindow` on a
    command that isn't registered yet waits for it (`setStartupPending`).
  - The boot itself starts on `DOMContentLoaded`, not `load` (which waited for the loading gif),
    and `index.html` preloads `remote.bundle.js`.
- **Profiling.** `execString` records `wos:babel <file>` / `wos:run <file>` performance measures, and
  boot adds `wos:preload bundles`, `wos:unit <name>`, `wos:systemd start` and `wos:apps loaded`.
  `testing/scripts/perf/debug-boot-timeline.mjs [--cpu N]` prints them with the first-paint marks
  and the boot log.
- **systemd defaults.** `heartbeat.service` is off by default. A profile whose enabled list is exactly the
  old default (with heartbeat) loses it once (`applyNewDefaults`, marker
  `/etc/systemd/.defaults-applied.json`); enabling it again in Settings › Services sticks.
- **Verified vfs reads.** `src/system/static-code.ts` runs a system module (`/opt/window-manager.js`,
  `/opt/wm/*`, `/opt/desktop/*`, `menuItem.js`) from its vfs copy only if those exact bytes
  hash to the server's meta.json `sha256` (`host.metaSha256`, kernel closure state). Otherwise
  it fetches the immutable static copy. The D1 trust boundary is unchanged, and it saves a
  request per module.
- Lazy fetches: Spotlight fetches the registry the first time it opens.

## Security model (read before touching the kernel, app hosting or file opening)

**Threat model (decided 2026-12-13).**
- The OS is single-user, and every installed app is trusted.
- Isolation between apps is for separating their environments (globals, env variables, library
  versions), not for defending against them.
- Still keep as much isolation as is practical: it is what allows untrusted apps later. The
  invariants below stand.

Docs: `documentation/security/` — README (trust levels, invariants I1–I8), `audit.md`
(finding IDs such as KRN-1 / NET-1 used in code comments), `decisions.md` (D1–D18) and
`runtime-spec.md` (the phase-2 sandbox runtime). Plan and progress live in the root
`TODO.md`.

- **Trust boundary (D1).** Trusted code is what GitHub Pages serves from `docs/`: the
  bundles and the immutable `/public/mount/**` copies. **Nothing read from the vfs is
  trusted code.** Apps, peers, archives and drag-drop can all write it. Never add a code
  path that executes a vfs file in the top realm without the user's explicit Run.
- **Target (phase 2+).** Only the layout touches the top document. Every app runs in an
  opaque-origin `sandbox="allow-scripts …"` iframe, never `allow-same-origin`, and
  talks to a capability broker over a `MessagePort`. Until then, first-party apps still
  run same-origin, so treat every XSS in an app as a full compromise.
- **Hosting limits.** There are no response headers on GitHub Pages: the CSP is a
  `<meta>` in `docs/public/index.html` (keep it a superset of what inheriting frames
  need). Framing defence is a boot check in `src/index.ts`; a cross-origin parent means
  refuse to boot.
- **Service worker (D11).** Every `/(sw)/` and `/cache/` response carries `CSP: sandbox`,
  `nosniff` and `CORP` headers and a real type. The only transitional exemption is
  iframe loads under `/(sw)/opt/apps/**`. So a vfs HTML/SVG opened top-level, or framed
  anywhere else, runs opaque with no storage and no `window.platform`. Cache Storage is
  not used; the SW purges it.
- **Boot integrity.** The kernel is always `/remote.bundle.js`; there's no localStorage
  override. The server `meta.json` decides what is reloaded, and only same-origin
  `/public/mount/` sources are accepted. Its `sha256`s are recorded in kernel closure
  (`src/kernel/meta-hashes.ts`) and are never readable as vfs state apps could rewrite.
- **Sandboxed pages** (`ui.sandboxed-app`, any `.html` outside `/opt/apps`, `src/core/iframe/index.tsx`).
  - The frame is `sandbox="allow-scripts allow-forms allow-modals"`: no popups (D3).
  - The srcdoc gets the IPC SDK plus a page helper:
    - `data-appearance` on `<html>`: the mode at load, then each `ui.appearance` event.
    - `#id` links scroll the page. A srcdoc's base URL is the OS page, so they'd otherwise load the OS
      into the frame.
    - http(s)/mailto: clicks go to the kernel's `link.open` (`src/kernel/ipc-bus.ts`).
  - `link.open` opens only:
    - other-origin http(s), in a new tab with `noopener,noreferrer`, or `mailto:`;
    - right after a click: user activation *and* the focus chain must end at that frame;
    - at most once a second.
  - A page may ask for the glass window with `<meta name="wos-window-material" content="glass">`; its
    `<title>` becomes the window title.
  - Tests: `security/verify-host-link-open.mjs`, `test-portfolio.mjs` (the portfolio page
    `/home/user1/index.html` uses all of this).
  - The portfolio's nav toggle sets its own `data-theme` and leaves `data-appearance` (the OS mode)
    alone, so the helper and the toggle never fight. The choice isn't saved: the page has no storage.
- **Peers / network.** Distributed Compute runs other peers' tasks only for groups the
  user opted into ("Run tasks for others"), inside a no-network, no-storage sandbox.
  WebRTC group invites need acceptance, and `autoMesh` defaults to off.
- **Tests.** `testing/scripts/security/`. `test-*.mjs` plus `run-all.mjs` is the
  regression suite, keyed by finding ID. `verify-*.mjs` are the per-owner checks from the
  phase-1 fixes. `spike-*.mjs` record browser facts; `spike-ipc-exploit.mjs` must
  report SAFE.

## Virtual filesystem

- BrowserFS 2.0, `MountableFileSystem` mounting `/`, `/tmp`, `/mnt` separately, each an
  IndexedDB-backed store mirrored behind an InMemory fs (`AsyncMirror`) for sync access.
- `defaultDirs` and the default-files bootstrap list live in `src/index.ts`. Default
  files are described in `docs/public/mount/meta.json` — each entry is
  `{ path, file, force_reload, sha256, when, app? }` (`sha256`/`when`/`app` are generated,
  see "Boot loading"):
  - `force_reload: true` → re-fetched from the server when its `sha256` differs from the vfs
    copy, overwriting any user edits (used for app/runtime files that aren't meant to be
    user-customized).
  - `force_reload: false` / absent → only written if the path doesn't already exist in
    the virtual fs (safe for user-editable config/content).
    To retire something such a file used to ship, remove the exact old value from existing
    copies in code (e.g. `RETIRED_CONTEXT_MENU_ENTRIES` for `/etc/contextmenu.json` in
    `src/core/layout/index.tsx`), never the user's own edits.
  - `app: "<id>"` → a preinstalled app's file: written once, never overwritten by boot.
  - Parent directories are created with `mkdirSync(..., { recursive: true })`
    automatically, so a dir doesn't need to be in `defaultDirs` for a meta.json file to
    land there (e.g. `/opt` is not in `defaultDirs` but `/opt/window-manager.js` works).
- `normalizePath()` (in `docs/public/mount/opt/apps/file-explorer/main.js`; compiled code uses
  `host.pathPolicy.normalizePath`) resolves `.`/`..`/`//` manually — don't use
  `fs.realpathSync`, it returns paths relative to the mounted filesystem's own root
  under `MountableFileSystem` (e.g. `realpathSync('/tmp')` → `/`, not the global path).

### "FHS-lite" vfs layout

The vfs loosely mirrors Linux's filesystem hierarchy. When adding a new system file,
follow these existing conventions (all bootstrapped via `meta.json`, all currently
`force_reload: true` except where noted):
- `/bin/*.run` — built-in shell commands (`ls.run`, `cp.run`, `cat.run`, ...), run via
  `execCommand`/the terminal.
- `/usr/bin/*.js` — small standalone scripts (e.g. `fullscreen.js`).
- `/usr/lib/ui/*.js` — shared UI snippets consumed by other vfs scripts (currently
  `menuItem.js`, a context-menu item template).
- `/usr/share/icons/*` — file-type icon images for the explorer's `extIconMap` (see
  "File-type icons" below).
- `/etc/wm/` — window manager config (`layouts.json`, `config.json`, `current.json`,
  `themes/*.json`).
- `/etc/crontab`, `/etc/widgets/*.js` — cron schedule and desktop widget scripts
  (`force_reload: false`, user-editable).
- `/opt/window-manager.js` — per-window behavior. Runs from the shipped static copy
  (`/public/mount/opt/window-manager.js`), never from the vfs, whose copy is view-only
  (see "Window manager appearance & behavior").
- `/opt/cron/*.js` — cron job scripts (`force_reload: false`).
- `/home/user1/` — user home: `initd.run` (boot script run by
  `initd`), user content dirs (`projects/`, `welcome/`). All apps live under
  `/opt/apps/<name>/` now (see below) — there is no more `/home/user1/apps/`.
- `/tmp`, `/mnt` — ephemeral / mounted-folder space, not part of `meta.json`.

Rule of thumb: files under `/usr`, `/etc`, `/opt`, `/bin` are "system" — not meant for
direct user editing (`force_reload: true`); files under `/home/user1` and `/etc/crontab`
/`/etc/widgets`/`/opt/cron` are user-editable (`force_reload: false`/absent).
`src/kernel/path-policy.ts` (`KERNEL_OWNED_PATHS`) is the security version of this rule:
`/bin`, `/boot`, `/etc`, `/opt`, `/usr`, `/meta.json`, `/.initd.run` and
`/home/user1/initd.run` are never writable through a namespace or the IPC bus.

### Storage backend switch (IndexedDB vs LocalStorage)

- `src/index.ts` resolves which backend to mount via `resolveFsBackend()`: reads the
  `__app_fs_backend__` localStorage key (default `'indexeddb'`), overridable/persisted
  via the `?fsBackend=indexeddb|localstorage` query param. A link that would *change*
  the backend asks for confirmation first, and the param is stripped from the URL
  (audit KRN-9).
  - `'indexeddb'` (default, GB-scale): `/`, `/tmp`, `/mnt` each `AsyncMirror` over
    IndexedDB (`createIndexedDBMirror`).
  - `'localstorage'` (~5-10MB, for accessing data saved by older app versions): `/` is
    a raw `LocalStorage` backend; `/tmp` and `/mnt` are `InMemory` (ephemeral, to avoid
    key collisions since LocalStorage has no namespacing).
  - Each backend is a completely separate filesystem — switching doesn't move/merge
    files.
- Settings → Storage → Default Files → **Force Reload** re-downloads every meta.json file.
  - **Source:** an optional field, prefilled with this site's `meta.json`; empty means this site.
    It accepts another site running this OS (its `/public/mount/meta.json` is used) or a
    `meta.json` URL, `https:` only (`http:` only for localhost). It's never saved, so nothing
    can pre-point it.
  - **Another source:** gets its own confirmation naming the origin. Entries are checked with
    the kernel's rules (no URLs / `..` / query characters; normalized targets), and sha256 is
    checked where given.
  - **What sticks:** the boot sync still restores this site's system files on the next start.
  - **Saving:** before reloading it waits on `fs.whenFlushed()` (`src/kernel/vfs.ts`: the
    AsyncMirror IndexedDB queues are empty). Use it whenever code reloads right after writing
    many files.
  - **Test:** `testing/scripts/test-force-reload-source.mjs`.
- Settings → "Storage" page (`docs/public/mount/etc/settings/08-storage.js`) lets the user pick a backend and reloads
  (`top.location.href` with the query param set) to apply it. Keep its
  `FS_BACKEND_STORAGE_KEY`/`FS_BACKEND_QUERY_PARAM` constants in sync with `src/index.ts`.
- **Gotcha (legacy data only)**: apps used to live at `/home/user1/apps/*.js` with
  `force_reload` absent, so a LocalStorage-backend fs from an old app version may still
  contain a stale copy of `/home/user1/apps/explorer.js` that never gets overwritten.
  If that stale copy calls `registerCommand("explorer", ...)` with an outdated
  implementation, it can shadow the real one. All apps now live under `/opt/apps/`
  (`force_reload: true`, always refreshed) — new installs are unaffected.

## Platform / Host architecture (`src/shared/index.ts`)

- `Platform.getInstance()` — per-module/per-script platform instance.
- `platform.host` — shared `Host` singleton:
  - `getFS()` — the virtual fs.
  - `exec(platform, filepath, ...args)` — **opens** a file (open policy, decisions.md D10).
    It only *runs* `.js`/`.run` in `/bin`, `/usr/bin` and `/opt/apps`. Scripts anywhere
    else open in Notepad, `.svg`/`.ico` in the image viewer, `.html` outside `/opt/apps`
    in the opaque `ui.sandboxed-app`, and other files in the extension's default handler.
    Defaults come from a fixed system table (`getViewerCommand`), and apps can't take them
    over.
  - `runFile(platform, filepath, args = [], { confirm })` — explicit **Run** of a
    `.js`/`.run`. Outside the system folders it `confirm()`s with the file name unless
    `confirm: false`, which is for callers that *are* the user's intent: the terminal,
    cron, the initd boot script.
  - `openWindow(commandName, ...args)` — structured open-window; args are values, never
    code.
  - `execString(source, filenameAlias, _platform?)` — Babel-transpiles
    (`env`+`react`+`typescript`, commonjs modules) and runs source via `new Function`,
    returns `module.exports`. This is how `.js` files in the virtual fs and dynamic
    "scripts" (the Settings page's `<script type="text/React-Jsx">`) get executed. Inside the
    executed code, `window` is a *shim* (`{ platform: newPlatform, document, top }`),
    not the real `window` — `window.platform` gives you a working `Platform` whose
    `.host` is the same shared `Host`. `Buffer` (Node polyfill) IS available as a bare
    global identifier here (e.g. `Buffer.from(arrayBuffer)`) even though it's not part
    of `window` shim — it resolves via the real global object, where webpack's
    polyfill installs it. Use `Buffer.from(...)`, not `new Uint8Array(...)`, when
    writing binary data with `fs.writeFileSync` — BrowserFS's `writeSync` calls
    `.copy()` on the data, which `Uint8Array` lacks but `Buffer` has.
  - `execCommand(commandStr, platform, ...args)` — runs a small DSL string with
    `service(moduleName, serviceName)`, `command(commandName)`, `$args` in scope (used
    for context-menu actions like
    `service('001-core.layout', 'open-window') (command('ui.notepad'), $args[0])`).
    **Never splice data into a DSL string** — no `${…}` in an `execCommand` argument
    (audit KRN-3: a crafted file name became code). Pass values as `$args`, or call
    `openWindow` / `callCommand` directly. `testing/scripts/security` has a static check
    for this.
  - `registerCommand(name, callback, meta)` / `getCommand` / `callCommand`. Each
    registration records its **owner** (the registering platform's name; `forPlatform()`
    gives every `execString` script and first-party page its own). A different owner
    can't replace an existing name unless the active registration has
    `meta.fallback: true` (audit KRN-10).
  - `getLinkHandlers(url)` — apps whose `meta.urlPatterns` match a web link
    (`src/kernel/link-patterns.ts`, decisions.md D18). It's only for offering
    "Open in <app>": nothing opens a link in an app without the user picking it.
    Catch-all patterns (`*`, `*.com`, other schemes) are ignored.
    `getCommandsForExtension(ext)` is the same for file types (`meta.fileExtensions`).
  - `pathPolicy` — `normalizePath`, `isInside`, `isValidName`, `safeJoin`,
    `isKernelOwned`, `isValidAppId` (`src/kernel/path-policy.ts`, unit-tested). Use these
    for every path built from untrusted input: archive entries, peer listings, package
    `dest`, SSH names.
  - `registerIpcFrame(win, {id, events, fs})` — the only way a frame gets to use the
    `wos-ipc` bus (`src/kernel/ipc-bus.ts`, `/usr/lib/ipc.js`). Unregistered senders get
    no reply. Frame owners must unregister when the frame navigates.
  - `hardenWindow(win)` — a cross-origin `win.open()` gets `noopener,noreferrer`.
- `platform.register(name, value)` / `platform.getService(moduleName, serviceName)` —
  cross-module service registry.
- `UserPreference` — reads/writes `/user-preferences.json` (wallpaper, etc.).
- **`explorer` is Files** (`opt/apps/file-explorer/main.js`, loaded first by
  `pkg-manager/loader.js`). There is no compiled explorer and no kernel fallback, and
  `openWindow('explorer', …)` before Files loads waits for startup.
  - `RETIRED_COMMANDS` makes `getCommand('ui.file-explorer')` (the compiled copy's old name)
    return `explorer`.
- **Default file manager.** An app with `meta.fileManager: true` that takes `(body, props, folder?)`
  is a file manager (`host.getFileManagers()`).
  - Settings › Managers picks one (`fileManager` in `/etc/managers.json`).
  - `host.getFileManager()` returns it while it's installed and still declares itself one,
    else `explorer`. `getViewerCommand(folder)` uses it.
  - The layout's `open-window` sends `explorer` *with a folder* to it. `explorer` with no
    folder (the Files icon) is always Files.
  - Test: `test-file-manager-default.mjs`.
- **One window per app (opt-in).** A command's `meta.reuseWindow(...args)` runs before a new
  window opens (`WindowManager.reuseWindow`).
  - It returns the pid of one of that command's windows that took the request. The window
    comes to the front and its handle is returned.
  - Anything else opens a new window, and so does a pid whose container is no longer in the page.
    Many tests close windows by removing `.window` elements, which never unmounts the app, so an
    app's own window list must skip frames that are gone (Notepad: `attached()`).
  - `host.openNewWindow(name, ...args)` (layout service `open-new-window`) always opens a new one.
  - Notepad uses it (see "Notepad").
- **System file dialog.** `host.showFileDialog(options)` (layout service `file-dialog`,
  `src/core/layout/file-dialog.tsx`) resolves a path, an array with `multiple`, or null on cancel.
  Apps don't draw their own file browsers any more.
  - Options: `mode` (`open` / `save` / `folder`), `title`, `message`, `start`, `extensions` (others
    show dimmed), `typeLabel`, `name` (save), `confirmLabel`, `multiple`, `folders` (open: a folder can
    be picked; with `multiple` files and folders mix), and `anchor` (an element or window of the app:
    the dialog sits over its window and gives focus back). Reference: `documentation/api/platform.md`.
  - It's drawn on the desktop document. Save asks before replacing a file and appends the first
    extension. It only returns paths: nothing in it opens or runs a file, and names are text.
  - It keeps the last folder, recent folders and the hidden-files toggle in
    `~/.local/share/file-dialog/state.json`.
  - Users: Notepad (Save As, Open Folder), Settings' `FilePicker` (a wrapper), Markdown, Spreadsheet,
    SQLite Charts, XML Viewer, Bookmarks, Notebook (through its bridge), Webamp, Diff Viewer, Dashboard,
    Remote Machines, WebRTC. dev-utils keeps a native `<input type=file>`: it uploads from the computer.
  - Tests: `test-file-dialog.mjs`. Other tests drive it with `testing/scripts/lib/file-dialog.mjs`
    (`waitForFileDialog`, `chooseInFileDialog(page, path)`, `fileDialogRows`, `cancelFileDialog`).
    Selectors: `.wos-file-dialog`, `.fd-row[data-path]` (`.dim`, `.selected`), `.fd-filter` (type a
    path + Enter), `.fd-name`, `[data-action]` (`confirm`, `cancel`, `replace`, `keep`, `new-folder`).

## Layout & window manager (`src/core/layout/index.tsx`, `src/core/window-manager.ts`)

### Layouts (desktop arrangement presets)

- Config lives in virtual fs under `/etc/wm/` (standard Linux config location):
  - `/etc/wm/layouts.json` — array of `LayoutDef` `{id, name, grid: {areas, columns,
    rows}, commands: {slot, vertical, align}}`. Falls back to `DEFAULT_LAYOUTS` in code
    if missing/invalid.
  - `/etc/wm/config.json` — `{ "layout": "<id>" }`, the active layout.
- `layoutSubject` (rxjs `BehaviorSubject`) makes layout switches reactive without
  remounting. `set-layout` command (both `platform.register` and
  `platform.host.registerCommand`) writes config + pushes to the subject.
- `LayoutShell` renders only the grid-area `<div>`s (`header`/`left-nav`/`right-nav`/
  `footer`/`content-area`) that actually appear in the active layout's
  `grid-template-areas`. **Important CSS Grid gotcha**: rendering unused
  `grid-area` divs makes them unassigned grid items → extra implicit rows/columns →
  layout overflow (this caused the "windows bottom bar footer cropped" bug). Always
  compute `usedAreas` from `grid.areas.match(/[\w-]+/g)`.
- `.content-area` needs `min-height: 0; min-width: 0; overflow: hidden` — grid items
  default to `min-height: auto`, which lets intrinsic content size override `1fr`
  track sizing otherwise.
- **Desktop icon area.** `.content-area > .desktop` is `height: 100%`, plus bottom padding
  of `--vfs-dock-height` while a dock is drawn over the desktop (`vfs-dock-active` without
  `vfs-dock-occupy`). The dock stays pinned while no window is open, and its frame takes
  clicks across the whole bottom strip.
  - Desktop variants (`/opt/desktop/*.js`) size their icon box `height: 100%` with
    `box-sizing: border-box`. Icons wrap into columns, and past the edge the box scrolls
    (sideways for columns, with the wheel too), never `overflow: hidden`.
  - Before this, the wrapper had no height: icons ran off screen in one column.
  - Use a column-flow grid, not a column-wrap flexbox, for a box that must be only as wide as
    its columns: Chrome doesn't widen a `width: min-content` column-wrap flexbox for its
    extra columns.
  - Test: `test-desktop-overflow.mjs`.
- **Desktop files and actions.**
  - **Refresh:** each variant reads the folder through `useDesktopFiles`: at once on `vfs:changed`, and every
    2 s for changes nobody announces (Terminal, an app's save). It re-renders only when the listing
    differs. The compiled fallback reads the folder in render, and re-renders on the same triggers.
  - **Delete:** an icon's Delete (`deleteDesktopEntry`) sends folders to the root `fs` service's `'rmdir'`
    (recursive) and files to `'rm'`. `'rm'` is unlink, which left folders in place without an error. A
    failure shows a notification.
  - **Announcing:** the service dispatches `vfs:changed` for each path it removes, so Files' deletes update
    the desktop too.
  - **Right-click:** the desktop background menu ignores a right-click that's already `defaultPrevented`.
    Only the default variant stops propagation, and the desktop menu used to replace the others' file
    menu.
  - Test: `test-desktop-delete.mjs`.
- **Open with** (desktop file menu, Files' `main.js`) lists the apps that declare the file's type
  (`getCommandsForExtension`), minus those already in the menu: Notepad is Edit, the Browser
  (`ui.iframe`) is Open, and in Files, Python is "Run in Python" for `.py`. Without any app left, the group is left out.
- Settings UI: "Layout" page (`/etc/settings/05-layout.js`), lists layouts from
  `/etc/wm/layouts.json`, calls `platform.host.callCommand('set-layout', id)`.

### Window manager appearance & behavior

Split into two halves on purpose:

1. **Appearance** (colors, border radius, blur, shadow, accent) — compiled TS, applied
   as CSS custom properties on `document.documentElement` so both existing and new
   windows update live:
   - Active settings live in `/etc/wm/current.json` (`{name?, appearance: {...},
     behavior: {...}}`), with `DEFAULT_WM_SETTINGS` fallback in
     `src/core/layout/index.tsx`. **All edits write only to `current.json`** —
     `current.json` is the single source of truth read at runtime.
   - Presets live as individual files in `/etc/wm/themes/` (e.g. `default.json`,
     `dark.json`, `light.json`, `ocean.json`, `sunset.json`), each the same
     `{name, appearance, behavior}` shape.
   - `ensureWmCurrent()` seeds `current.json` on startup if missing: tries
     `WM_DEFAULT_THEME_PATH` (`/etc/wm/themes/ocean.json` — the default theme), then
     any other `.json` file in `/etc/wm/themes/`, then falls back to in-code
     `DEFAULT_WM_SETTINGS`.
   - `applyWmSettings(settings)` sets `--wm-header-bg`, `--wm-header-color`,
     `--wm-window-bg`, `--wm-accent`, `--wm-radius`, `--wm-blur`, `--wm-shadow` on
     `:root`. `.window`, `.window-header`, `.window.top` CSS rules consume these via
     `var(--wm-*, fallback)`.
   - Commands (register + host.registerCommand):
     - `set-window-manager-settings` — writes given settings to `current.json` and
       re-applies CSS vars.
     - `set-window-manager-theme(themeId)` — copies `/etc/wm/themes/<themeId>.json` into
       `current.json` and re-applies CSS vars.
     - `get-window-manager-themes` — lists `{id, name, appearance}` for each file in
       `/etc/wm/themes/`.

2. **Behavior** (event wiring per window) — `/opt/window-manager.js`, plus the
   window-style modules `/opt/wm/<id>.js`, the desktop variants `/opt/desktop/<id>.js` and
   `/usr/lib/ui/menuItem.js`. `src/system/static-code.ts` loads each once and evaluates it
   on first use, so `createWindow` stays synchronous. It loads the vfs copy only when its
   bytes match the server's meta.json `sha256`, and otherwise the **immutable static copy**
   (`/public/mount<path>`). The window manager preloads the base module and the
   *selected* style only. Ids must be in the shipped lists. Until the load lands, or if
   it fails, compiled defaults apply. Editing the vfs copy has **no effect**: a changed
   copy fails the hash check and the static one is used (audit WIN-6/BOOT-5: a one-time vfs
   write used to persist top-realm code). To
   change behavior, edit the file under `docs/public/mount/` and redeploy. It exports:
   - `DEFAULT_SETTINGS`, `readSettings()` (reads `/etc/wm/current.json`).
   - `setupWindow({ container, head, iframe, command, settings, toggleFullScreen,
     moveOnTop })` — called once per new window; currently wires up
     `behavior.dblClickHeaderFullscreen` (double-click header toggles fullscreen: the whole visible desktop
     area, the same rect as snapping to the top; `test-window-maximize.mjs`) and
     `behavior.bringToFrontOnClick` (mousedown anywhere in window brings it to front).
   - If the file is missing or throws, `window-manager.ts` falls back to a small inline
     `FALLBACK_WM_SETTINGS` default and skips `setupWindow`.

**Window materials.** An app can ask its window for a fixed look with
`props.setWindowMaterial(name)`, where name is one of `WINDOW_MATERIALS`
(`src/core/window-manager.ts`). It becomes a `material-<name>` class on the container,
styled in `src/core/layout/styles/window.ts`. Apps pick a name, never supply CSS. `glass`
is the spatial (visionOS-like) frosted material: a strong backdrop blur, a neutral dark
tint and a light rim, independent of the WM theme so white text stays readable. It also sets a
22px radius (`--glass-radius`) and makes a glass window's title bar transparent. A theme can
override `--glass-window-bg`, `--glass-blur`, `--glass-shadow` and `--glass-radius` on `:root`
(plus the `-light` variants below).

**Appearance (light / dark).**
- The user picks a mode in Settings › Window Manager › Themes: System (default), Dark, Light or
  Time. Time is light 07:00–19:00 (`DAY_START_HOUR`/`DAY_END_HOUR`) and dark otherwise.
- `src/system/appearance.ts` (started in `remote.ts`) stores the mode as `appearance_mode` in
  `/user-preferences.json`. It resolves the mode (System follows `prefers-color-scheme`; Time is
  re-checked every minute) and sets `data-appearance="light|dark"` on the desktop document, so
  `.window.material-glass` gets a light variant there. It also publishes the result on
  `platform.host.appearance$` / `getAppearance()`. Commands: `get-appearance-mode`,
  `set-appearance-mode(mode)` (unknown modes are refused).
- The value lives at module level in `src/shared/index.ts`, not on a Host instance: every module
  window has its own Host (all built in `remote.ts`), and an instance field wouldn't be shared.
- **Glass tokens.** Compiled code imports `GLASS_TOKENS_CSS`, `GLASS_SCROLLBAR_CSS` and
  `followAppearance(platform, doc)` from `src/shared/glass.ts`. The layout puts the tokens on the
  desktop document, so its context menus, toasts and widget cards use them, as do overlays drawn
  there: App Drawer, Spotlight and the notifications panel. vfs apps embed the same `--vs-*`
  block, light set included; keep them in step.
- **Glass apps.** Each sets `data-appearance` on its own document from `appearance$`:
  - Settings (`main.html`) and Files.
  - App Manager (`pkg-manager/main.js`) and Terminal (`terminal/main.html`).
  - Notepad and XML Viewer (compiled).
  - Image Viewer and Audio Player. Audio Player's launcher sets it on the nested `player.html`.
  - Sandboxed `.html` pages get it from `ui.sandboxed-app` (see "Sandboxed pages" above).
- **Terminal** also swaps xterm's theme (`XTERM_THEMES`: transparent background, a light and a
  dark ANSI palette). **Notepad** uses a CodeMirror theme plus a `HighlightStyle` whose colours
  are `--hl-*` CSS variables (Xcode-like palettes), so it switches without a rebuild (see "Notepad"
  below for its deps).
- **Context menu placement** (`showContextMenuHandler`, `src/core/layout/index.tsx`): the menu is
  re-placed whenever its size changes, via a `ResizeObserver`. Item styles can land after the
  first measurement, which used to leave long menus partly off screen. It flips left of the
  pointer or shifts up to stay 8px inside the window, and scrolls past `max-height`. Its z-index
  (9500) sits above windows and the dock (9000), so a dock that peeks after a window opens
  can't cover its last items.
- **Docks** (`opt/apps/dock/*.html`, sandboxed, IPC-only): the layout posts `ui.appearance`
  ('light' or 'dark' only) on change and on the dock's first load. Every style has a Colors
  setting: Follow theme (default; light or dark with the desktop) or Custom (a color and its
  opacity, icons in the contrasting tone). Details: `documentation/features/dock.md`.
- **Tests:** `testing/scripts/test-appearance.mjs` and `test-glass-rollout.mjs`.

Settings → "Window Manager" page (`/etc/settings/06-window-manager.js`) is the one place for
window looks. It shows clickable theme cards (swatch preview from each theme's
`appearance`, active one matched by `current.json`'s `name`), color pickers / sliders /
checkboxes that write straight to `current.json`, and "Save as Theme", which writes
`/etc/wm/themes/<slug>.json` and refuses names that are taken. Settings → "Managers"
(`20-managers.js`) picks the components instead: title bar style and desktop icons.
Don't add theme or color controls there (it used to duplicate them). The dock has its own page.

**Settings → Dock** (`/etc/settings/14-dock.js`; details in `documentation/features/dock.md`):
- **Style:** the style (`/etc/managers.json` `dockManager`) and "Keep windows above the dock".
- **Look:** the open dock's settings schema (`get-dock-schema` / `set-dock-setting`, saved in
  `/etc/dock/<id>.json`).
- **Items:** an editor for `/etc/taskbar.json` modeled on the context menu editor. The items
  use the context menu's item format: apps (a bare command name or `{command, window: true}`),
  `{open}` files, `{cmd, args}` DSL, `{command}` calls and dividers. `dock-items.ts` parses them.
- **Launching:** docks get plain `{id, kind, name, label, icon}` and launch by id (`wm.launch`).
  The layout re-reads the file and runs only that item (WIN-7).
- **Refresh:** `reload-dock-items` and command registrations post `wm.launchItemsChanged`.
- Tests: `test-dock-settings.mjs`, `src/core/layout/dock-items.test.ts`. Deeper behavior
customization means editing `docs/public/mount/opt/window-manager.js` in the repo (the
shipped copy); the vfs copy is view-only.

## Files (macOS Finder-style UI)

- `docs/public/mount/opt/apps/file-explorer/main.js` is **Files**, the one built-in file
  explorer (command `explorer`, `meta.fileManager: true`).
  - `pkg-manager/loader.js` loads it first, on every boot.
  - Its component is named `ListDirConponent` (typo kept).
  - Other installed file managers can be made the default; see "Default file manager" under
    Platform / Host. Details: `documentation/apps/file-explorer.md`.
  - The compiled copy (`src/apps/file-explorer/index.tsx`, `ui.file-explorer`), kept in sync
    by hand, is gone.
- `src/core/layout/desktop-fallback.tsx` exports the `ListDirComponent` used for desktop icons
  when the chosen `/opt/desktop` variant is unknown or fails to load.
  - Its `.desktop-icons` class must stay `height: 100%` (not `100vh`), or it overflows the grid's
    `content-area` track (see "Desktop icon area" above).

### File-type icons

The icon images used for `extIconMap` (per-extension file icons, e.g. `.js`, `.json`,
`.run`, folders, the generic/invalid-file icon) live in the virtual fs under
`/usr/share/icons/` (bootstrapped via `meta.json` entries with `force_reload: true`,
sourced from `docs/public/mount/usr/share/icons/*`, mirroring the existing
`/usr/lib/ui/menuItem.js` "system dir" convention) rather than as `/public/*.png`
webpack static assets.
- In `main.js` (which renders inside an `about:blank` iframe, so
  `/(sw)/...` sub-resource URLs don't reach the SW — same reason thumbnails use blob
  URLs), `extIconMap` maps extensions to `/usr/share/icons/...` vfs paths, and a
  mount-only `useEffect` (`[]` deps) reads each via `fs.readFileSync` and converts to a
  blob URL (`iconUrls` state), revoked on unmount.
- In `desktop-fallback.tsx` (renders in the main document, which the SW does control),
  `extIconMap` instead references `/(sw)/usr/share/icons/...` directly — no blob-URL
  conversion needed there.

Files has the spatial glass look (glass window material, light/dark via `appearance$`, the same
`--vs-*` tokens as Settings, round glass toolbar buttons, a capsule path bar, pill selection in
the sidebar and grid):
- Toolbar: round glass back/forward/up buttons (history-stack based; `chevron_left`/
  `chevron_right`/`arrow_upward`, aria-labels back/forward/up) and a clickable breadcrumb path
  bar (`getBreadcrumbs()`) in a recessed capsule.
- Sidebar: "FAVORITES" section (`NAV_SHORTCUTS` = Home `/home/user1`, Mounted `/mnt`,
  Root `/`), lighter-pill active highlight.
- Content: icon grid, single-click selects (pill highlight), double-click opens
  (`.file-item`/`.file-item.selected`).
- Status bar `.file-explorer-status` at the bottom (`margin-top: auto` so it sticks to
  the bottom of a flex column even with few items).

### Drag and drop

Files supports dragging files in two directions, implemented in `App`
(handlers: `moveEntry`, `importDroppedEntry`/`importDroppedFile`, `importExternalDrop`,
`handleDragOver`, `handleDrop`) and wired up in `ListDirConponent`:

- **Within/between explorer windows** — every `.file-item` is `draggable`; `onDragStart`
  puts the item's vfs path in `dataTransfer` under the custom MIME type
  `application/x-vfs-path`. Dropping onto a folder `.file-item`, the file-list
  background (`<main>`, drops into the current dir), or a sidebar `NAV_SHORTCUTS` item
  calls `handleDrop`, which detects this MIME type and does `fs.renameSync` (with an
  `isDescendantOrSame` guard against moving a folder into itself/its own descendant,
  and an overwrite-confirm if the destination name already exists). Native HTML5 DnD
  works across iframes/windows in the same page, so this works between two explorer
  windows.
- **From the user's computer** — same drop handlers; if `dataTransfer` has no
  `application/x-vfs-path`, `importExternalDrop` reads `dataTransfer.items`, calling
  `webkitGetAsEntry()` for `FileSystemFileEntry`/`FileSystemDirectoryEntry` (recursing
  into directories via `entry.createReader().readEntries()`), falling back to
  `dataTransfer.files` if `webkitGetAsEntry` isn't available.
- `.file-item.drag-over` / `.${DESKTOP_CONTAINER_CLASS}-files.drag-over` CSS classes
  (dashed blue outline) highlight the current drop target.
- Drop targets call `event.preventDefault()`/`stopPropagation()` in `handleDragOver`/
  `handleDrop` so a drop on a folder item doesn't *also* fire the background drop on
  `<main>`.


## Terminal (`docs/public/mount/opt/apps/terminal/main.html`)

- xterm.js 5.3.0 from `https://unpkg.com/xterm/lib/xterm.js`, DOM renderer (no canvas
  addon — was tried and reverted, see below), `convertEol: true`.
- `TerminalApp` manages multiple tabbed `TerminalSession`s. Each session's
  `initializeTerminal()` is `async`: calls `terminal.open()`, then `resizeTerminal()`,
  then `await`s the initial `processCommand('info')` banner (guarded by a `busy` flag)
  before `displayPrompt()`.
- **`terminal.resize()` must never be called before `terminal.open()`** — doing so
  permanently corrupts the buffer once it scrolls (overlapping/leftover text from
  earlier rows). `TerminalApp.activate(session)` guards `resizeTerminal()`/`focus()`
  behind `if (session.terminal.element)`, and `addTab()` calls `initializeTerminal()`
  (which resizes after `open()`) before focusing.
- `window.__terminalApp` exposes the `TerminalApp` instance for test introspection.
- **Known remaining cosmetic bug**: after an async command (e.g. `sleep 1`) causes the
  terminal to scroll, one row can briefly show leftover/overlapping text from a row
  that scrolled past. Left unfixed per explicit instruction — revisit only if asked.

## Notepad (`src/apps/notepad/`, command `ui.notepad`)

A VS Code–style editor, compiled (webpack entry `notepad`, loaded after landing).
- **Modules:**
  - `index.tsx` registers the command and mounts `app.tsx`, the workbench (tabs, one editor,
    status bar, saving, session, menus, shortcuts).
  - `explorer.tsx`, `search.tsx` and `palette.tsx` are the side bar views and Quick Open.
  - `ui.tsx` holds icons and dialogs, `editor-setup.ts` the shared `makeState` and compartments,
    `languages.ts` a CodeMirror language per `LanguageId`, and `styles.ts` the page CSS.
  - `model.ts` holds the pure helpers (paths, file-type icons, languages, EOL and indent detection,
    fuzzy match, search), unit-tested in `model.test.ts`.
- **React:** `import React from 'react'` like any bundle; webpack gives it the kernel's copy
  (see "One React" at the top).
- **Deps:** `@codemirror/{commands,search,language,lang-*,legacy-modes}` and `@lezer/highlight` are
  direct deps, pinned to the versions `codemirror` uses so there's one copy of each.
- **Arguments** `(body, props, target?)`.
  - A folder opens as the workspace and restores its editors.
  - A file opens alone. The workspace is the deepest recent folder that contains it, else none.
  - A missing path opens an empty editor that Save creates.
  - No target restores the last workspace and its editors.
- **One window** (`meta.reuseWindow` in `index.tsx`; open windows are `liveWindows` in `app.tsx`,
  each with its pid and when it was last used):
  - A file goes to the window that has it open, else the one whose workspace holds it, else the
    last used one, as a tab.
  - A folder goes to the window showing it, or takes over the last used window if that's empty;
    otherwise it gets a new window.
  - No target focuses the last used window.
  - New Window (palette) and "Open Folder in New Window" use `host.openNewWindow`.
- **Tabs:** one `EditorView`; each tab keeps its `EditorState`, swapped in with `view.setState`.
  - A single click opens a preview tab (italic), which the next single click replaces. A double click
    or an edit keeps it.
  - Dirty means the doc differs from the saved `Text`, or the line ending changed.
  - Save writes `doc.sliceString(0, len, eol)`, so CRLF files stay CRLF. It asks before overwriting a
    file that changed on disk.
- **Hot exit:** windows close without asking.
  - Dirty buffers are backed up to `~/.local/share/notepad/backups/<hashKey(id)>.json` (debounced, and
    on `onDestroy`). They come back when the file opens again, unless another Notepad window has it
    open (`liveWindows`).
  - `state.json` beside it holds recent folders, the last workspace, each workspace's tabs and
    expanded folders, and UI prefs. A window opened on a single file doesn't write its workspace's
    session.
- **Polling** every 2 s: clean tabs reload when the file changed on disk, deleted files strike
  through, and the visible tree folders re-list. `vfs:changed` refreshes the tree at once, and
  Notepad's own writes announce it.
- **Open With and Run:**
  - Open With lists the viewer (`getViewerCommand`, marked "(default)"), apps from
    `getCommandsForExtension` (minus Notepad), and Browser for html/svg/images.
  - Run (`title="Run"`) runs the buffer after `confirmRun` (D10).
  - Menus are the desktop's (`show-context-menu`), placed with `frameElement.getBoundingClientRect()`.
- **Shortcuts** (a capture listener on the window document): ⌘S, ⇧⌘S, ⌥⌘S, ⌘P, ⇧⌘P/F1, ⌃G, ⌘B,
  ⇧⌘E, ⇧⌘F, ⌥Z, ⌥W, ⌥N, ⌥1–9, ⌘= / ⌘- / ⌘0. Chrome keeps ⌘W, ⌘T, ⌘N and ⌃Tab, hence the ⌥ ones.
- **Performance:** the caret position lives in a small store that only the status bar's Ln/Col item
  subscribes to, so typing doesn't re-render the workbench. Keep per-keystroke state out of `App`.
- **Files** has "Open in Notepad" on folders and "Open Folder in Notepad" on the background.
- **Tests:** `testing/scripts/test-notepad.mjs`.
  - `window.__notepad` in the window's frame has `view()`, `snapshot()` and `flush()`.
  - Title-bar buttons carry `data-action` (`save`, `run`, `open-in-browser`, `open-preview`), and
    status bar items `data-status`.
  - **Gotcha:** a click on `.cm-content` puts the caret after the last line. Set the selection through
    `__notepad.view()` before typing.

## XML Viewer (`src/apps/xml-parser/`, command `ui.xml-parser`)

A glass window with an XML file's tree beside its editable source, compiled (entry `xml-parser`,
loaded after landing).
- **Parser:** `parser.ts` (pure, unit-tested in `parser.test.ts`).
  - It gives every node and attribute its source span, and keeps going after a well-formedness
    error, so a broken document still shows a tree.
  - `formatXml` / `minifyXml` keep attribute values, comments, CDATA and `xml:space="preserve"`
    elements as written.
- **The two panes are linked:** clicking a row selects its span in the source, and clicking in the
  source selects its element (`pathAt`).
- **Writing:** Format and Minify go through `execCommand('insertText')`, so ⌘Z undoes them. Save
  (⌘S) asks before overwriting a file that changed on disk. Open (⌘O) and Save on an untitled
  document use the system file dialog.
- **File types:** `.xml`, `.xsd`, `.xsl(t)`, `.plist`, `.rss`, `.atom`, `.xhtml` (the default for
  those, since they have no system handler) and `.svg` (Open with only).
- **Tree rows:** a row's tag and attributes sit in one inline `.xv-label`. Whitespace between
  flex items is dropped, so spaces between attributes would vanish otherwise.
- Tests: `testing/scripts/test-xml-viewer.mjs` (selectors `.xv-row`, `data-action`, `data-status`).

## Deep links (`src/kernel/deeplink.ts`, `/usr/bin/deeplink.js`)

URL hash `#open=<command>&app=<appId>&arg=<string>` opens a command with a string arg (used for
WebRTC invite/answer links). Two halves:
- **Pre-boot** (`src/index.ts`, `tryHandoffDeepLink`): if the hash has a link, ask other tabs over
  `BroadcastChannel('wos-deeplink')`; if one acks, this tab shows "Opened in your other tab" and doesn't boot.
- **Post-boot** (`/usr/bin/deeplink.js`, run from `initd.run` after the pkg loader): receives handoffs and
  handles this tab's own hash (consumed via `history.replaceState`). Waits for `.content-area` before
  `open-window` (it silently no-ops until the desktop is mounted).
- **App not installed** (`app=<id>` names an app with no `/opt/apps/<id>` folder, e.g. a WebRTC invite
  sent to a new user): App Manager opens filtered to that app, with a toast. Nothing installs because of
  a link. If the user clicks Install, the link carries on as soon as the command registers (it waits up
  to 15 minutes).
- **Opt-in security**: a command is reachable only if its `registerCommand` meta has `deepLink: true`;
  optional `hasDeepLinkTarget()` / `onDeepLink(arg)` route the link to a running window instead of a new one.
  Names are regex-validated, `arg` is capped, and passed only as `$args` (never interpolated).
- `ui.iframe` only treats `/`-prefixed strings as vfs paths, so apps needing `?query` params pass an absolute
  `origin/(sw)/...?x=y` URL (the SW ignores the search part).
- **Query links** (`?app=<cmd>&args=<base64 JSON [strings]>`, `?apps=`; `launchFromQuery` in `src/remote.ts`,
  ~4 s after boot, and not before the background bundles are in). The rules:
  - Args reach the app only with `deepLink: true`.
  - Without the opt-in, a single vfs path for `ui.iframe` (or for the file's own viewer) opens the file like
    a double-click: viewer from `getViewerCommand`, never run.
  - `maximize=true` maximizes the window through the handle `host.openWindow` returns (`{ pid, maximize }`,
    from `createWindow`).
  - Other params (`redirect_from=…`) are ignored.
  - Test: `testing/scripts/test-query-launch.mjs`.

## Runtime vfs mounts (`FS.mount`/`FS.umount`/`FS.createBackend`, added in `src/kernel/vfs.ts`)

The top-level `fs` (== `platform.host.getFS()`, one object shared across every same-origin
iframe) gained three extra methods beyond BrowserFS's normal Node-`fs`-like surface:
- `fs.mount(path, backend)` / `fs.umount(path)` — thin wrappers around the real, boot-time
  `MountableFileSystem`'s own `.mount()`/`.umount()` (BrowserFS 2.0 supports grafting backends in
  after `initialize()`; the mount point auto-appears in its parent's `readdirSync` via the
  library's own internal bookkeeping — no manual placeholder directory needed).
- `fs.createBackend(name, opts)` — Promise-wrapped `window.BrowserFS.FileSystem[name].Create(...)`
  (e.g. `'InMemory'`), for building a new backend to mount.
Used by the WebRTC app (see "Mounting a remote folder" in `documentation/apps/webrtc.md`) to graft
a remote peer's shared folder into `/mnt/webrtc/<label>` as a real, synchronous, editable
filesystem — every existing app (file explorer, notepad, terminal) reads and writes it exactly
like any local folder, no special-casing anywhere else in the codebase.

### Lazy remote mounts and `vfs:changed` (Remote Machines, `/mnt/ssh/<machine>`)

Remote Machines (`docs/public/mount/opt/apps/remote-machines/`) mounts each connected SSH machine at
`/mnt/ssh/<name>` with the same `FS.mount` + `InMemory` + `Object.create(mem)` wrapper technique, but
*lazily* (a whole disk can't be cloned): folders are listed when an app reads them and one level ahead;
files are placeholders whose `statSync` reports the remote size until fetched, and a read of an
unfetched one throws `EAGAIN` (never wrong bytes) while it downloads. Writes go through `openSync`
(BaseFileSystem routes `readFileSync`/`writeFileSync`/`appendFileSync` there) and are pushed to the
machine in order. **Gotcha:** BaseFileSystem's truncating `openSync` calls `this.unlinkSync` first, so
the wrapper's `openSync` must call `mem.openSync` directly or every save would become a remote delete.
Since a lazy backend can't block, it announces finished listings/downloads with
`window.top.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path } }))`; Files
(`opt/apps/file-explorer/main.js`) re-reads the folder it shows
when the change is in it, is it, or is its parent. Any future async-backed mount can use the same event.
Details: `documentation/apps/remote-machines.md`.

## Markdown, Bookmarks, YouTube Player, Notebook, Vector Store, Dev Utils, Task Manager, Spreadsheet, SQLite Charts, Remote Machines, Alpine WASM, Webamp and TOTP Authenticator (registry apps)

- **Markdown** (`opt/apps/markdown-reader/`, command `ui.markdown`, 2.0). It replaced both the compiled
  viewer and the old `md-renderer.html` page (react-markdown from a CDN).
  - `markdown.js` is a pure parser to a tree: CommonMark blocks and emphasis, GFM tables, task lists,
    footnotes, alerts, front matter, and a small highlighter. It's unit-tested in
    `testing/unit/markdown-reader.test.ts`, including hostile inputs that must stay fast (every loop is
    bounded, nothing backtracks). `main.js` loads it with `execString` and renders the tree as React
    elements, never an HTML string.
  - Raw HTML passes only through `HTML_TAGS` and checked attributes. script, style, iframe and svg go
    with their content. Links: http(s) and mailto open in a new tab (`noopener noreferrer`), `#id`
    scrolls, relative `.md` opens in place (⌘-click: new window), folders open in Files, other files
    with `getViewerCommand`. Nothing is run.
  - vfs images are blob URLs. The window follows the file (a 1 s poll plus `vfs:changed`), has an outline
    with scroll-spy, back / forward, zoom, Edit in Notepad, and keeps recent files, scroll and zoom in
    `~/.local/share/markdown-reader/state.json`.
  - Tests: `test-markdown-reader.mjs` (`data-action`, `data-status`, `.mr-outline [data-target]`),
    `security/verify-viewers-markdown-reader.mjs`.

- **Bookmarks** (`opt/apps/bookmarks/main.js`). The store is `/home/user1/bookmarks.json`
  (version 2: `groups` plus `bookmarks`); the old bare array still loads. A bookmark has a web `url`
  or a vfs `path`.
  - Links open in a Browser window (`ui.iframe`), a new tab (`noopener,noreferrer`, APP-9) or an
    app from `getLinkHandlers`.
  - Files open with `getViewerCommand` or an app that declared the extension, and are never run
    (D10). Folders open in Files.
  - Other apps can write the store, so everything is re-checked on read: only http(s) links open,
    paths are normalized, and a stored app is used only while it still handles the link or file.
  - A dragged file bookmark carries only `text/plain`. An `application/x-vfs-path` drop onto Files
    would move the file itself.
  - Test: `testing/scripts/test-bookmarks.mjs`.
- **YouTube Player** (`opt/apps/youtube-player/main.html`). It keeps playlists and the recently played
  list in `/home/user1/.local/share/youtube-player/`, and drives the youtube-nocookie embed over its
  postMessage API (`enablejsapi`). `ui.youtube-player` takes a link as its argument (`$args[0]` in the
  page) and plays it. It declares `urlPatterns` for YouTube links. Test: `test-youtube-player.mjs`.
- **Notebook** (`opt/apps/notebook/notebook.html`, Pyodide). `main.js` hands the page a vfs bridge
  (`window.__nbBridge`, also reachable from Python) through `__nbInit`.
  - Cells run one at a time on a queue. Output streams while a cell runs, and the last
    expression's value shows as `Out[n]`.
  - `_repr_html_` results go through DOMPurify without `<style>`. `<nb-html>` output runs in an opaque
    `sandbox="allow-scripts"` frame.
  - **Gotcha:** CodeMirror 5 is created before its cell is in the page, so call `cm.refresh()` once
    the cell is inserted (`placed()`), or the editor shows empty.
  - Tests: `test-notebook-ui.mjs`, `security/verify-viewers-notebook.mjs`.
- **Vector Store** (`opt/apps/vector-store/main.html`). It's a sandboxed page that reaches the vfs
  only through the AppSDK (`props.sandboxAppIframe`). Projects are compact JSON files in
  `/home/user1/.local/share/ui.vector-store/`, and the file name is the project id.
  - The launcher (`main.js`) passes the appearance as the URL hash (`#light`/`#dark`) and then posts
    `{type: 'wos:appearance', mode}`. The page accepts that only from a same-origin ancestor frame.
  - Embeddings come from Transformers.js through `window.ensureModel(name)`. Tests replace it with a
    stub that returns fixed vectors of the model's size, so no model is downloaded. A project
    refuses vectors of another length.
  - A row is `{id, text, vector, source, category?}`. Importers take the category from each
    record (`CATEGORY_KEYS`: `category`, `label_text`, `label`, `topic`, …; a CSV/TSV header
    column; HF `ClassLabel` names; fastText `__label__`), never from one dialog-wide key. The
    dialog's category field only fills rows without one. `parseImport` (paste) tries JSON, JSON
    Lines, fastText, a CSV/TSV with a recognised header, then plain lines; `parseFile` goes by
    extension. Both are page globals, so tests call them directly.
  - `MODELS` entries carry a recipe: `pooling` ('mean' default, 'cls'), and `doc` / `query` prefixes.
    All embedding goes through `embedTexts(model, texts, 'doc'|'query')`. Stored vectors were made
    with that recipe, so never change a listed model's recipe (bge-small stays 'mean'); add a new
    entry instead. Only models with `onnx/model_quantized.onnx` on Hugging Face load in
    Transformers.js 2.17.
  - Tests: `test-vector-store.mjs` (stubbed model) and `check-vector-store-models.mjs`, which
    downloads and runs every listed model (run it after changing `MODELS`).
- **Dev Utils** (`opt/apps/dev-utils/main.js`, React through `execString`). Tools stay mounted
  (hidden) after you switch away, so they keep their input. Tests must scope selectors to
  `.du-body:not([hidden])`.
  - CodeMirror 5.65.16 (SRI-pinned, `CM_FILES`) is loaded into the **window's own document**
    (`loadCodeMirror(doc)`), not the desktop's. jsPDF and pdf-lib still load into the top document
    (`loadScript`). If CodeMirror can't load, the editors fall back to textareas.
  - **Gotchas:** a CM5 overlay may not have `startState` (`addOverlay` throws "Overlays may not be
    stateful"), so the JWT overlay counts dots instead. Some V8 `JSON.parse` messages carry no
    position, so `findJsonError` locates the error itself.
  - Tests: `test-dev-utils.mjs` (also with the CDN blocked), `security/verify-viewers-cdn.mjs`
    (SRI, Image → PDF, Join PDFs).
- **Task Manager** (`opt/apps/task-manager/main.js`, React through `execString`). It reads
  `systemd.self`, `process.list` and `systemd.list` every second and acts through `process.focus`,
  `process.kill`, `process.sigkill` and `systemd.*`.
  - `process.focus(pid)` (restore and raise, `src/core/window-manager.ts`) exists for its "Show".
  - Performance samples the desktop window (`platform.window`): `performance.memory`, timer
    delay, `longtask` entries and rAF frames. Every window shares that main thread and heap, so
    there are no per-app memory or CPU figures.
  - Its own row is found through `frameElement.closest('.window')`'s `data-pid`.
  - Actions refresh the rows at once: a controlled switch would otherwise snap back until the
    next refresh.
  - **Gotcha (any `execString` window):** the window document is `about:blank` in quirks mode,
    where tables don't inherit `font-size`. Set it on the `<table>`.
  - Test: `test-task-manager.mjs`. The older 8080 scripts (`test-systemd-pid1.mjs`,
    `test-process-mgmt.mjs`) rely on the same class names and column order (name, type, PID).
- **Spreadsheet** (`opt/apps/csv-viewer/main.js`, command `ui.csv-viewer`, React through
  `execString`). CSV / TSV with formulas on its own parser (never `eval`).
  - Sort is a data edit (undoable). Filters and search only change the view rows (`viewRows`,
    header first), and **Save always writes `book.data`, every row**: the old app saved the
    filtered view and lost rows.
  - Windows close without asking, so unsaved edits go to a draft in
    `~/.local/share/spreadsheet/recovery` (debounced, and on `onDestroy`), offered back when the
    file opens. Recent files, with their header-row choice and column widths, are in `files.json`
    next to it.
  - Selections are in view rows; `rowAt(vr)` maps one to a data row. Status-bar stats skip the
    header row.
  - Test: `test-spreadsheet.mjs`. It edits through the grid (`.ss-cell[data-r][data-c]`, view rows)
    and fires `ClipboardEvent`s on `.ss-scroll` for copy and paste.
- **SQLite Charts** (`opt/apps/sqlite-charts/main.js`, command `ui.sqlite-charts`, React through
  `execString`). sql.js 1.10.3 (SRI) loads once into a hidden frame on the desktop document.
  - **Editing:** queries run on an in-memory copy; a write marks it Edited (`total_changes()` or a write
    keyword) until Save (`db.export()`) or Revert.
  - **Saved state:** `~/.local/share/sqlite-charts/state.json` holds recent files and each database's last
    query, view and chart. A saved query is run again on open only if it only reads (`isReadOnly`).
  - **Charts:**
    - `drawChart` is plain DOM, shared by the window and the desktop widget type `sqlite-chart`.
    - `prepare(result, cfg)` shapes a result into labels and series; `autoConfig` picks the first chart.
    - Series colors come from `SERIES[mode]` by a column's slot, so a column keeps its color when
      others are toggled.
  - **Widget config:** `{dbPath, query, chartType: bar|line|share|number, labelCol, valueCol, valueCols, combine,
    sort, limit, autoRefresh, title}`. 1.x `'pie'` draws as Share.
  - **DOM contract:** `verify-viewers-names` and `verify-viewers-cdn` look for label `span`s (Share legend) and
    label `div`s (bars). Keep those.
  - **Gotcha (any `execString` window):** `document` in the script is the desktop's document. A window's own
    key listeners go on an element's `ownerDocument`.
  - Tests: `test-sqlite-charts.mjs`, `test-sqlite-charts-widget.mjs`.
- **Remote Machines** (`opt/apps/remote-machines/main.html`, a same-origin `ui.iframe` page; details in
  `documentation/apps/remote-machines.md`). It uses in-app dialogs (`confirmDialog`, `promptDialog`,
  `showMenu`). Keep the one native `window.confirm`, the NET-7 bridge approval, because
  `verify-net-bridge.mjs` relies on it.
  - **Fake bridge:** `testing/scripts/lib/fake-ssh-bridge.mjs` speaks the workspace-ssh protocol over
    machines held in memory, so tests never touch a real one. Use it in tests with
    `startFakeBridge({ port })`, or run it alone: `node testing/scripts/lib/fake-ssh-bridge.mjs 7199`.
    The password is `secret`. Test: `test-remote-machines.mjs`.
  - **Gotcha (xterm 5.3):** `term.dispose()` doesn't cancel the viewport's queued animation frames,
    which then throw "reading 'dimensions'". Remove the element first, then dispose a few frames
    later (`closeTerminal`).
  - **Gotcha (any transparent glass page):** `backdrop-filter` inside the page doesn't blur what
    scrolls beneath it, so a translucent sticky header shows rows through it. Put headers above the
    scroller instead (`.grid-head`).
  - **Gotcha (any glass page):** dialogs and menus fade in. Wait about 300 ms before screenshotting one.
- **Alpine WASM** (`opt/apps/alpine-wasm/main.html`, v86 in a sandboxed frame; details in
  `documentation/apps/alpine-wasm.md`). The guest is Buildroot Linux (no Node.js, no network) or KolibriOS.
  - `images/v86_all.js` is copy.sh's minified **site** build: V86 options use minified names (`uf` = uart1/COM2,
    `Xm` / `Ym` = disable keyboard / mouse, `mn` = wasm_fn, `hc` = bzimage, `ea` = fda), and `emulator.Ia()` is
    destroy. Its site code throws on `load`, so the page stops that event before the script loads.
  - The page is loaded from `/public/mount/...`, not `/(sw)/` (a sandboxed frame's SW request would hang).
  - Tests: `test-alpine-wasm.mjs`; `window.__alpine` exposes `state`, `mode`, `responder` and the xterm.
- **Webamp** (registry id `wamp-client`, kept from its old wrong name "WAMP Client"; command `webamp`;
  `opt/apps/wamp-client/main.js`). The vendored, SRI-checked Webamp 2.2.0 (NET-12) draws its windows on the
  desktop document, so the command closes its OS window at once. `window.webamp` is the instance.
  - vfs audio plays as Blobs from `fs.readFileSync`: `webamp(body, props, ...paths)` (Files › Open with passes
    a path; `fileExtensions` lists the audio types), and Play › From Files… in Webamp's menu (the system file
    dialog, `multiple` + `folders`). Folders give their own files in name order, then their subfolders'.
  - **Gotcha:** Webamp treats a cancelled `filePicker` like an empty pick and empties the playlist, so a
    cancel never settles its promise.
  - **Gotcha:** Files starts drags with `effectAllowed = "move"`, and Webamp's drop handling asks for "link",
    which the browser refuses. A capture listener on the desktop window takes vfs drags over `#webamp` first.
  - Webamp centers its windows in the node given to `renderWhenReady`; a detached node puts them at the
    top-left corner, so it gets an invisible box over `.content-area` (`#webamp-anchor`).
  - Test: `test-webamp.mjs` (a real mouse drag from Files; Playwright drags into the top document work).
- **TOTP Authenticator** (`opt/apps/totp-auth/main.html`, a `ui.iframe` page; details in
  `documentation/apps/totp-auth.md`). Accounts live only in `~/.local/share/totp-auth/vault.json`:
  AES-256-GCM, key from the passphrase via PBKDF2-SHA-256 (600,000 rounds), header bound as additional data.
  - Unlocked, it keeps only non-extractable HMAC keys; secrets are decrypted only while the vault is
    rewritten (`commit`). It locks when idle (1/5/15/30 min) and on Lock.
  - Plaintext from older versions (`accounts.json`, `~/.totp-accounts.json`, localStorage `totp_entries`) is
    encrypted on first run or the next unlock, then deleted. Never add a localStorage write
    (`test-static.mjs` checks).
  - `window.__totp` has only pure helpers (`generate`, `parseOtpauth`, `base32Decode`) for tests. Keep vault
    state in the closure.
  - Icons are inline SVG: the page loads nothing from other origins.
  - **Gotcha (tests):** the dock can still be peeking over the window's bottom right after it opens, so a
    forced click there lands on the dock. Submit forms with Enter.
  - Tests: `test-totp-auth.mjs` (RFC 6238 vectors; opens the vault independently),
    `security/verify-viewers-totp.mjs` (APP-8).

## Desktop context menu (`/etc/contextmenu.json`, Settings › Context Menu)

Details: `documentation/features/context-menu.md`.
- **The file:** an array of items read on every right-click (`loadContextMenuItems`/`toEntry` in
  `src/core/layout/index.tsx`).
  - Item kinds:
    - `{command, window: true, args?}` opens an app;
    - `{open: "/path"}` opens a file like a double-click;
    - `{cmd, args?}` is DSL (values only as `$args`);
    - `{type: "submenu", children}` is a flyout, at most `MAX_SUBMENU_DEPTH` (4) levels deep;
    - `{type: "group", children}` shows inline;
    - `{type: "divider"}`.
  - Optional `icon`: a Material Symbols name.
- **Rendering** (`src/core/layout/contextmenu.tsx`):
  - `.contextmenu` is only the positioned shell. The glass is on `.ctx-panel`, and on each open submenu's
    `.ctx-panel.ctx-flyout`. Flyouts are siblings of the menu panel, so its scrolling doesn't clip them.
  - Icons come from `data-icon` via CSS `::before`, so a button's `textContent` is still its title. Tests
    match on that.
  - The compiled fallback styles apply only until `/usr/lib/ui/menuItem.js` loads; after that, only its
    `getStyles` applies.
- **Editor:** `docs/public/mount/etc/settings/12-context-menu.js` builds the file (tree, inline editor,
  live preview, undo, JSON view). Keep its `MAX_SUBMENU_DEPTH` and kind rules in step with the layout.
  It writes one line per item.
  - **Gotcha (tests):** Playwright's `dragTo` starts no HTML5 drag inside the Settings frame. Fire
    `DragEvent`s with a shared `DataTransfer` (`dragRow` in `test-context-menu-editor.mjs`).
  - **Gotcha (React drag and drop):** `drop` can fire before React re-renders after the last `dragover`,
    so keep the drop target in a ref, not only in state.

## Modal width vs. a CSS Grid overlay (webrtc app, `openModal`)

`.overlay` (the backdrop behind every modal in `docs/public/mount/opt/apps/webrtc/main.html`) is
`display:grid; place-items:center`. `place-items:center` sizes the grid track to the item's
max-content width rather than the viewport — so a modal's `width: min(100%, Xpx)` doesn't actually
clamp to the window once its content (e.g. a wrapping toolbar) *wants* to be wider than the window:
"100%" resolves against that content-sized track, not the real viewport, and the modal silently
overflows the window's edge. Anchor to the real viewport instead: `min(calc(100vw - 28px), Xpx)`.
Affects any sufficiently wide modal content, not just one call site — fixed once in `openModal`.

## Testing conventions

- **Never run ad-hoc test scripts from `/tmp`** — create them in the repo (now under
  `testing/scripts/`), run them, and keep them (don't delete) unless told otherwise.
  Screenshots go in `testing/screenshots/`.
- Playwright: `import { chromium } from 'playwright'` — it is a devDependency, so
  `pnpm install` makes the bare import work.
- Unit tests: `npx vitest run` covers `src/**/*.test.ts` and `testing/unit/**/*.test.ts` (tests of vfs
  modules, such as the Markdown parser, which they load with `new Function`).
- A first visit no longer reloads for the service worker. Wait for
  `.vfs-desktop-icon` after `goto()`, then wait for `#wos-background-spinner` to lose
  `.active` before relying on background-loaded apps or bundles. Older scripts that
  reload twice after `goto()` still work, just more slowly.
- Only the default apps are in the vfs. A test that needs another registry app installs
  it first: `ensureApp(page, id, command)` (`security/lib/harness.mjs`) or
  `installApp(page, id)` (`verify-viewers-lib.mjs` / `verify-files-lib.mjs`). `bootOS()`
  (`security/spike-lib.mjs`, behind every `verify-*` script) installs `LEGACY_TEST_APPS`, the
  apps that were preinstalled before the cut, as a preinstall would, unless called with
  `{ legacyApps: false }`. Tests of the real defaults (`test-default-apps.mjs`,
  `perf/test-boot-loading.mjs`) don't use it.
- To test like GitHub Pages (production build, 10-minute cache headers), serve `docs/` with
  `node testing/scripts/perf/static-server.mjs <port>`. Then run
  `node testing/scripts/perf/run-regressions.mjs <port> [--jobs 3] [filter-regex]`: every
  `security/verify-*.mjs`, the app tests and the boot-loading test, with one line per
  script. Use `BASE_URL=http://localhost:<port> node testing/scripts/security/run-all.mjs
  <label>` for the finding-keyed suite.
- Windows render inside `<iframe>` elements; `page.frames()` returns many transient
  `about:blank` frames. To find the right one, search `page.frames()` for a frame whose
  `.locator('text=...')` count is > 0 — and **re-run this search after any action that
  re-renders the iframe's React tree** (frame references found before a click/state
  change can stop matching afterward).
- In headless mode, the draggable `<iframe class="draggable">` overlay intercepts
  pointer events — use `{ force: true }` on `click`/`dblclick`.
- For xterm.js content, don't read `.xterm-rows` innerText (breaks if a canvas/webgl
  renderer is ever used) — use the buffer API via `window.__terminalApp` instead:
  `session.terminal.buffer.active.getLine(i).translateToString(true)` for each `i` in
  `0..buf.length`.
- After verifying, stop the dev server: `pkill -f "pnpm start"` /
  `pkill -f "webpack serve"`.

## Misc gotchas

- **`CSS.escape` in `execString` code:** the realm's global `CSS` has no `escape`, so
  `CSS.escape(x)` throws and a `querySelector` built with it never runs. Use the window's own:
  `el.ownerDocument.defaultView.CSS.escape(x)`. This silently broke Markdown's outline and footnote
  links.

- **`src/sw.ts` `/(sw)/<path>` and `/cache/<path>` handlers must `decodeURIComponent()`
  the path slice** before sending it to the page (`postMessage` `fs/file-request`) for
  `fs.readFileSync`. `URL.pathname` keeps percent-encoding (e.g. spaces as `%20`), but
  vfs paths from `fs.readdirSync`/`fs.statSync` have literal characters — without
  decoding, any file whose name has a space or other encoded character fails
  `fs.existsSync` in `src/index.ts`'s `fs/file-request` handler, the SW's error
  fallback does `fetch(_url.pathname.slice('/(sw)'.length))` (i.e. the bare un-prefixed
  path, which 404s since it isn't a real static file) instead of the original
  `/(sw)/...` URL. This bit drag-and-dropped files with spaces in their names (e.g.
  `5C27-EN - Detailed version.jpg`).
- Material Symbols Outlined icon font is loaded from Google Fonts CDN and re-declared
  via `@font-face`/`.material-symbols-outlined` in several stylesheets (layout, both
  explorer copies) — keep consistent if editing.
- **Settings app** (`/opt/apps/settings/main.html`; the old `/home/user1/settings.html` copy is
  gone). Every sidebar section is a script in `/etc/settings/NN-name.js`, loaded in file-name
  order each time Settings opens. A script must register under its file name without `.js`
  (`registerSection('05-layout', …)`), because that's how a reopen knows it's loaded.
  `registerSettingsSection` keeps one entry per name (registering again replaces it), so a
  mismatch costs a re-run, never a duplicate. To retire a section, delete its file and its
  meta.json entry, and add its name to `RETIRED_SECTIONS` in `main.html` (older vfs copies
  stay on disk). `testing/scripts/test-settings-sections.mjs` checks the sidebar.
  The section files are `when: "background"`, so a Settings window opened on a first visit before
  they arrive loads them on the `vfs:changed` for `/etc/settings` (it used to stay empty).
- **Settings look** (spatial glass). The window uses `setWindowMaterial('glass')`, and the page is
  transparent with white text. Colors, fills and radii come from the `--vs-*` tokens at the top of
  the stylesheet in `main.html`: text levels `--vs-text/-2/-3`, platters `--vs-fill/-2/-3`, fields
  `--vs-recessed`, rims `--vs-stroke`, and `--vs-radius-*`. Section scripts should use those
  tokens (`'var(--vs-fill)'`), not hard-coded light colors. Checkboxes render as switches and
  buttons as capsules. Don't set `color-scheme: dark` in the page: a color scheme different
  from the desktop's makes Chrome paint the iframe opaque.
- Settings → "Wallpaper" page: in addition to the `wallpapers` list in
  `/user-preferences.json`, an optional `wallpapers_dir` vfs path (set via "Set
  Wallpapers Folder" / `UserPreference.getWallpapersDir`/`setWallpapersDir`, command
  `set-wallpapers-dir`) is scanned for image files and shown in the same grid
  (de-duped against `wallpapers`, referenced as `/(sw)<dir>/<name>`). Picking a folder
  uses `FilePicker`'s `mode="folder"`, which opens the system file dialog in folder mode
  (`FilePicker` in `main.html` is a wrapper that renders nothing). Right-click "Delete" only
  removes wallpapers from the `wallpapers` list/preferences (never deletes the
  underlying file — folder-sourced images have no delete action since they aren't in
  the list).
