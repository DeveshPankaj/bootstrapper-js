# TODO — security hardening & ring restructure

Goal: apps run sandboxed — each gets only its own DOM plus mediated vfs/storage access; the layout
(selected at boot) is the only code that touches the top document. Constraint: static hosting on GitHub
Pages from `docs/` (no response headers, one origin).

Docs: [security model](documentation/security/README.md) · [audit](documentation/security/audit.md)
(finding IDs used below) · [decisions D1–D18](documentation/security/decisions.md) · tests in
`testing/scripts/security/`.

Legend: `[ ]` todo · `[~]` in progress · `[x]` done · `[-]` deferred (reason given). Each Phase 1 workstream
owns the files listed under it, so the workstreams could land in parallel without touching each other's files.

---

## Next version — the secure rewrite (backlog)

The OS is being rebuilt from scratch with this repo as the reference. The kernel holds only the vfs and
resource management, and apps run isolated (workers, WebAssembly, in-browser Linux) with no direct access
to the DOM, globals or storage. Its own TODO list, guidelines, security rules and architecture come first;
carry these items into them:

- [ ] **`chroot` and multiple users.** No app touches a resource directly, so the kernel can give each
  user, and each process, its own root.
  - A `chroot <dir> <command>` shell command runs a process whose `/` is that folder.
  - Users with their own home, files and settings, and processes that run as a user.
  - Every vfs, storage and device request is checked against the calling process's root and user.
  - Still local to one browser profile: no remote sync or shared server.

---

## Phase 0 — Audit & plan  [x]
- [x] 0.1 Audit of five areas: KRN (kernel/IPC/SW), WIN (window manager/hosting), BOOT (boot code/packages/shell), NET (peer & network apps), APP (viewers/utilities + app inventory) → `documentation/security/audit.md`
- [x] 0.2 Browser feasibility spike (Playwright) → matrix in `decisions.md` D3/D7/D8; scripts `testing/scripts/security/spike-*.mjs`; `spike-ipc-exploit.mjs` proves KRN-1 three ways (sandboxed frame, page in the Browser app, cross-site popup)
- [x] 0.3 Decisions D1–D16, threat model, invariants I1–I8
- [x] 0.4 Shared contracts for phase 1: `src/kernel/path-policy.ts` (+14 vitest cases) exposed as `platform.host.pathPolicy`; IPC frame registry contract `registerIpcFrame`/`getIpcFramePolicy` in `src/kernel/ipc-bus.ts`, exposed as `platform.host.registerIpcFrame` via the frozen `window.__wosKernel` hook

## Phase 1 — Close remote and zero-click holes (in-place fixes)  [x]

### 1A Kernel, service worker, boot — workstream `kernel`
Files: `src/kernel/{ipc-bus,vfs,sw-bridge,deeplink}.ts`, `src/sw.ts`, `src/index.ts`, `docs/public/index.html`, `docs/404.html`, `docs/public/mount/usr/lib/ipc.js`, `docs/public/mount/usr/bin/deeplink.js`
- [x] 1A.1 KRN-1, WIN-7, NET-2, APP-9 — IPC listener serves only frames registered via `registerIpcFrame`, only their events/paths (normalised, `isInside`); foreign/unregistered senders get nothing; reply only to the registered source
- [x] 1A.2 KRN-13 — `broadcastIpcEvent` posts only to registered frames
- [x] 1A.3 KRN-7 (D11) — SW: `CSP: sandbox …`, `nosniff`, `CORP: same-origin`, `application/octet-stream` default on every `/(sw)/` and `/cache/` response; transitional exemption only for iframe navigations under `/(sw)/opt/apps/**`; top-level navigations always sandboxed
- [x] 1A.4 KRN-8 — SW: random request ids, reply accepted only from the client asked, null-safe handler, no broadcast of requests
- [x] 1A.5 KRN-9, BOOT-7 — remove the `__BOOTSTRAP_SCRIPT_PATH__` override; `?fsBackend=` from a URL needs confirmation
- [x] 1A.6 BOOT-6 — server `meta.json` authoritative; only same-origin `/public/mount/` sources
- [x] 1A.7 KRN-11 (D12) — refuse to boot in a cross-origin frame; drop `window.opener`; `window.open` wrapper forces `noopener,noreferrer` cross-origin; meta CSP in `docs/public/index.html` + `docs/404.html` (smoke-tested)
- [x] 1A.8 KRN-12, BOOT-9 — deep links: no leading dot / `..` in names, app-id regex, only installed apps
- [x] 1A.9 KRN-6, WIN-10 (SW side) — the injected AppSDK bootstrap takes the port once, from its parent or a same-origin window that isn't itself or one of its own child frames (a strict `=== parent` breaks every `sandboxAppIframe` app: the layout posts from its module iframe); unrelated messages don't consume it. `/usr/lib/ipc.js` walks parent…top until the OS answers, then pins it; random ids; 30 s timeout

### 1B Host, exec, open policy, ACL, compiled apps — workstream `host`
Files: `src/shared/index.ts`, `src/remote.ts`, `src/platform/**`, `src/core/iframe/index.tsx`, `src/apps/**`, `src/modules/**`
- [x] 1B.1 KRN-2, BOOT-1 — `?app=`/`?apps=` launcher: validated name, no code strings, args only for `deepLink: true`
- [x] 1B.2 KRN-3, BOOT-2, WIN-2, APP-1 — `Host.exec`, `src/remote.ts:406`, compiled explorer (mirror of 1D.1), notepad, markdown → structured calls; no `${…}` in any `execCommand` string
- [x] 1B.3 WIN-3, BOOT-3, APP-2, NET-8 — open policy (D10): `.js`/`.run` outside system dirs → editor, Run needs confirmation; `.svg`/`.ico` → image viewer; `.html` → `ui.sandboxed-app`; default handler not picked by title sort
- [x] 1B.4 WIN-4, NET-2 — Browser (`ui.iframe`): cross-origin URLs get a restrictive sandbox + `no-referrer`; same-origin/`/(sw)` URLs only via the opaque path; no `platform`/`fetch` injection into non-first-party frames
- [x] 1B.5 KRN-5 — Namespace: normalise both sides, validate ids, kernel-owned paths read-only, per-app `/tmp/<id>`, deny reads of other apps' `~/.local/share/<id>`
- [x] 1B.6 KRN-10 — command registry records owners; a different owner can't replace a name unless the existing registration is `fallback` (the `explorer` fallback in `src/remote.ts`)
- [x] 1B.7 WIN-8, APP-4 — compiled markdown viewer: escape attributes, URL scheme allowlist, no raw HTML
- [x] 1B.8 `ui.sandboxed-app` registers its frame (`fs.*` read-only on its own folder)
- [x] 1B.9 D15 — delete dead `src/platform/exec-engine.ts` and `src/platform/message-bus.ts` (0 importers; exec-engine duplicates the KRN-3 sinks)
- [x] 1B.10 WIN-5 (Host part) — `appendDomElement` layout-only; `hardenWindow` on WindowService module frames. `add`/`removeCSSStyleSheet` stay open: `/etc/widgets/{shortcuts,notifications,toolbar}.js` use them (→ phase 2, widget CSS in the widget's own frame)

### 1C Window chrome & layout — workstream `layout`
Files: `src/core/window-manager.ts`, `src/core/layout/**`, `src/system/**`, `docs/public/mount/opt/window-manager.js`, `docs/public/mount/opt/wm/**`, `docs/public/mount/opt/desktop/**`
- [x] 1C.1 WIN-5 — titles via `textContent`, icon regex, header style allowlist, numeric clamped geometry, `appendDomElement`/`addCSSStyleSheet` layout-only
- [x] 1C.2 WIN-6, BOOT-5, BOOT-11 — `/opt/window-manager.js`, `/opt/wm/<id>.js`, `/opt/desktop/<id>.js`, `menuItem.js` run from the static `/public/mount` copy (or bundle), ids validated against the shipped list
- [x] 1C.3 KRN-3, WIN-2 — layout context menu / desktop actions → structured `{command, args}`
- [x] 1C.4 WIN-7 — dock + canvas-wallpaper frames registered with narrow policies; no `'*'` posts of titles/pointer to unregistered frames
- [x] 1C.5 WIN-10, KRN-6 — `props` stops exposing `namespace`/`proxyFs`; `sandboxAppIframe` port posted once with a pinned target; re-navigation = new port
- [-] 1C.6 WIN-9 — caller identity for `process.kill`/`send-message` (needs the broker → 2.2)

### 1D File, package and shell apps — workstream `apps-files`
Files: `docs/public/mount/opt/apps/{file-explorer,explorer-sifi,pkg-manager,app-drawer,app-launcher,spotlight,bookmarks,terminal,task-manager}/**`, `docs/public/mount/bin/**` (except `webrtc.run`), `docs/registry.json`, `scripts/**`
- [x] 1D.1 KRN-3, APP-1 — DSL sinks in file-explorer `main.js`, explorer-sifi, app-drawer, spotlight, pkg-manager → structured calls
- [x] 1D.2 BOOT-8, APP-3 — zip-slip: explorer Extract, explorer-sifi, `unzip.run`, `tar.run` → `pathPolicy.safeJoin`
- [x] 1D.3 BOOT-4 — pkg-manager: id/dest/main validation, per-file sha256 (generator `scripts/gen-registry-integrity.mjs`), consent for third-party registries
- [x] 1D.4 BOOT-10 — uninstall/rollback derive `appDir` from the validated id; no unsandboxed `pre-uninstall`
- [x] 1D.5 BOOT-12 — terminal rejects `/`/`..` in command names; `curl.run` neutralises terminal escape sequences
- [x] 1D.6 APP-9 — bookmarks open correctly; external opens `noopener,noreferrer`

### 1E Network & peer apps — workstream `apps-net`
Files: `docs/public/mount/opt/apps/{webrtc,remote-machines,distributed-compute,distributed-kv,wamp-client,youtube-player,speed-test,vscode-online}/**`, `docs/public/mount/bin/webrtc.run`
- [x] 1E.1 NET-1 — compute responder off by default, per-group opt-in; peer tasks run in an opaque sandboxed frame with `connect-src 'none'`
- [x] 1E.2 NET-3 — WebRTC mount names validated, writes stay inside the mount
- [x] 1E.3 NET-4 — Remote Machines reconcile/saveToVfs/cleanName validated
- [x] 1E.4 NET-5 — compute roster renders names as text
- [x] 1E.5 NET-6 — mutating `webrtc.api` calls need confirmation in the WebRTC window
- [x] 1E.6 NET-7 — Remote Machines: bridge URL sealed with the token / confirm host change
- [x] 1E.7 NET-9 — SVG never a same-origin `blob:` document
- [x] 1E.8 NET-10 — no read-write shares of system folders; `~/.local/share` excluded by default
- [x] 1E.9 NET-11 — `autoMesh` off by default; joining a group needs acceptance
- [x] 1E.10 NET-12 — Webamp pinned with SRI (or vendored)
- [x] 1E.11 NET-13 — decompression and reassembly caps
- [x] 1E.12 NET-2 — YouTube / fast.com / code-server frames get restrictive `sandbox` attributes

### 1F Viewers & tools — workstream `apps-viewers`
Files: every other `docs/public/mount/opt/apps/*/**` (notebook, mermaid-viewer, trainboard, dashboard, audio-player, fs-inspector, dock, totp-auth, ai-dom-lens, ts-ide, markdown-reader, csv/diff/image viewers, graph-editor, sqlite-*, snakes, …), `docs/public/vendor/**` (new: vendored, pinned libraries)
- [x] 1F.1 APP-5 — notebook markdown cells sanitised
- [x] 1F.2 APP-6 — ai-dom-lens page frame without `allow-scripts`
- [x] 1F.3 APP-7 — mermaid `securityLevel: 'strict'`, pinned
- [x] 1F.4 APP-8 — TOTP secrets out of localStorage into its own data dir; names escaped
- [x] 1F.5 APP-10 — TrainBoard renders log values as text; validates run/metric
- [x] 1F.6 APP-13 — dashboard picker without inline handlers; http(s)-only URLs
- [x] 1F.7 APP-14 — audio-player, fs-inspector, docks render names/titles as text
- [x] 1F.8 APP-12 — ts-ide preview without `allow-same-origin`
- [x] 1F.9 APP-11 — CDN libraries in owned apps pinned with SRI or vendored into `docs/public/vendor/`
- [x] 1F.10 `/etc/settings/20-managers.js` — text no longer claims live-edited WM modules; interpolated `execCommand` (~377) → structured call

### 1G Security regression suite — workstream `tests`
Files: `testing/scripts/security/**` (keeps the spike scripts)
- [x] 1G.1 Harness `lib/harness.mjs` (boot, vfs helpers, frame finding, cross-origin pages, realistic launch)
- [x] 1G.2 One test per finding group + static checks; `run-all.mjs` prints PASS/FAIL by finding ID
- [x] 1G.3 Red baseline: suite run against the pre-fix code (worktree of `HEAD` on `:8090`)
- [x] 1G.4 Green run against the fixed tree (`:8080`) once 1A–1F land

### 1H Integration
- [x] 1H.1 Merge check: build (`npx webpack`), vitest, full security suite, smoke-test core apps (explorer, terminal, settings, notepad, webrtc, remote-machines, pkg-manager)
- [x] 1H.2 Update audit statuses + this file; CLAUDE.md notes for new conventions (the "edit /opt/window-manager.js live" note is obsolete — 1C.2)
- [x] 1H.3 Follow-ups: `meta.json` `force_reload: true` for `/opt/window-manager.js`, `/opt/wm/{classic,minimal,ubuntu,glass,tiling}.js`, `/opt/systemd/lib/shell-init.js` (vfs copies are view-only / must carry the runFile call); bounded `borderRadius` back on window bounds (`safeBorderRadius`, Settings' 1.5rem corners); dead `execCommand(child.cmd)` branch removed from `/usr/lib/ui/menuItem.js`. Moved on: `/etc/settings/20-managers.js` + `02-projects.js` → 1F.10; `addCSSStyleSheet` → phase 2 (1B.10). Verified: `verify-integration.mjs` 8/8
- [x] 1H.5 Docs for 1E behaviour changes: `documentation/apps/webrtc.md` (group invites need acceptance, `autoMesh` off for new users, CLI/other-app mutations prompt, system folders unshareable rw, downloads as attachments, SVG previews as data: URLs), `documentation/apps/remote-machines.md` (bridge-origin approval, token pinned to its bridge, name validation), Distributed Compute ("Run tasks for others" opt-in per group, hidden no-network/no-storage sandbox, 60 s timeout, 4 concurrent), CLAUDE.md; `docs/registry.json` re-run of `scripts/gen-registry-integrity.mjs` after all owners finish
- [x] 1H.6 Autorun callers use `runFile(..., {confirm:false})`: `src/core/cron.ts` (.js/.run jobs), `/opt/systemd/lib/shell-init.js` (initd), `/etc/widgets/public-ip.js`; `src/core/systemd.ts` units get `host.forPlatform(svcPlatform)` with the stable owner `systemd:<unit>`. `LEGACY_AUTORUN_PATHS` kept as a compatibility net for old vfs copies / cached meta.json → remove in phase 4
- [x] 1H.7 `/home/user1/projects/temp.html` demo ported to the sandbox SDK (`window.ipc`): Babel + React from pinned CDN builds with SRI, `ipc.fs.readText` + live reload, "temp.js" link → `ipc.editor.open` (new IPC event, read-scope checked, throttled). Tests: `testing/scripts/test-demo-project-sandboxed.mjs`, `test-temp-html-demo.mjs`
- [x] 1H.8 Pre-existing: `ai-dom-lens`, `vector-store`, `wamp-client` are CORE_APPS but not in `meta.json` → never bootstrapped on a fresh install (wamp-client logs ENOENT at boot)
- [ ] 1H.9 Pre-existing bugs found by owners (not security): double-clicking a `.zip` in the standard explorer never extracts (`'zip'` vs `.zip` comparison; right-click Extract works); wamp-client is in the default `installed.json` with no files (ENOENT at boot, see 1H.8)
- [ ] 1H.4 Later (phase 4/5): bundle the window-manager / desktop / menu modules at build time — removes the boot race where the first window gets built-in defaults and the last top-realm `execString` of layout code (1C.2)

## Phase 2 — Sandbox runtime  [ ]
Spec: [documentation/security/runtime-spec.md](documentation/security/runtime-spec.md) (manifest, permissions, handshake, RPC, code delivery, SDK).
- [ ] 2.1 App manifest (`app.json`) + declarative loader: commands, file types, permissions, window size; no app code in the top realm at install/boot
- [ ] 2.2 Broker: per-instance `MessagePort` handshake; RPC `fs`/`window`/`commands`/`storage`/`secrets`/`dialogs`/`notify`/`openExternal`/`mesh`; ACL from manifest + user grants (powerbox); caller identity for process ops (WIN-9)
- [ ] 2.3 Sandbox host: static mode (srcdoc + `<base>` + SDK), vfs mode (inlining + import map → `data:`), headless mode
- [ ] 2.4 SDK `src/sdk/` → `docs/wos-sdk.bundle.js`, with `AppSDK` / `window.ipc` compatibility
- [ ] 2.5 Window manager: sandboxed window type; chrome actions over the port
- [ ] 2.6 Media relay (`wos.media.getUserMedia`) and kernel-owned embed frames (`wos.embed`)
- [ ] 2.7 Invariant tests I1–I8 with an attacker-app fixture

## Phase 3 — Migrate apps to the sandbox (in waves)  [ ]
- [ ] Wave 1 — pilots already on `AppSDK`: snake-lstm, trainboard, cpp-ide
- [ ] Wave 3 — viewers: csv-viewer, diff-viewer, image-viewer, graph-editor, mermaid-viewer, markdown-reader, totp-auth, screen-reader, bookmarks, dev-utils, docks
- [ ] Wave 4 — medium: audio-player, colleps, python-repl, python-demo, todo-python, dashboard, notebook, sqlite-browser, sqlite-charts, spotlight, app-drawer, task-manager, ai-dom-lens, alpine-wasm, ts-ide, vector-store, robot-sim, fs-inspector, youtube-player, wamp-client, distributed-kv
- [ ] Wave 5 — large: file-explorer (+ compiled copy), pkg-manager, settings (+ `/etc/settings` sections), terminal (+ `/bin/*.run` in the terminal realm), nn-ide, webrtc, remote-machines, distributed-compute; compiled notepad, markdown, xml-parser, game-of-life, vs-code
- [ ] Headless — cron jobs, widgets, initd user hooks, systemd units

## Phase 4 — Remove legacy paths  [ ]
- [ ] `LEGACY_AUTORUN_PATHS` in `src/shared/index.ts` (1H.6)
- [ ] Same-origin `ui.iframe` for vfs content, `window.platform` injection, `execString`/`execCommand` in the top realm, the `wos-ipc` window listener, `window.fs` / `__wosHost` globals, `sandboxAppIframe`'s `allow-same-origin`, CSP `'unsafe-eval'`; I1–I8 hold

## Phase 5 — Ring structure cleanup  [ ]
- [ ] Registries (commands, processes, services) as kernel closure state, never on `window`
- [ ] `src/shared/index.ts` slimmed to delegators; layout split into `src/system/*` managers
- [ ] `documentation/api/*` updated for the SDK; legacy plan below closed out

---

## Progress log
- **2026-11-18** — Phase 0: audit of five areas plus a browser feasibility spike; threat model, decisions D1–D16 and the phase-2 runtime spec written; shared path policy (`src/kernel/path-policy.ts`, 14 unit tests) and the IPC frame-registry contract landed.
- **2026-11-19** — 1B (host) done: `Host.runFile`, `confirmRun`, `getViewerCommand`, `forPlatform` (per-script command owner), safe markdown renderer; dead `exec-engine.ts` / `message-bus.ts` removed. 1C (layout) done: window chrome as text, structured context menus, dock/wallpaper frames registered, WM/desktop/menu modules from the static copy. 1E (network apps) done: Distributed Compute opt-in + opaque task sandbox, group consent, mount/SSH name validation, Webamp vendored.
- **2026-11-20** — 1A (kernel) done: IPC answers registered frames only, SW headers and reply binding, no bootstrap override, server `meta.json` authoritative, framing refusal + meta CSP, deep-link validation. CLAUDE.md "Security model" section; webrtc / remote-machines docs updated.
- **2026-11-21** — 1D (files, packages, shell) done: structured explorer menus with explicit Run, zip-slip fixed, App Manager per-file sha256 (`scripts/gen-registry-integrity.mjs`), terminal/xargs `runFile`. 1F (viewers) done: DOMPurify vendored, mermaid strict, TOTP secrets out of localStorage, text-only rendering, CDN libraries pinned with SRI. 1G: regression suite `testing/scripts/security/run-all.mjs` — baseline (pre-fix) 0/121 phase-1 checks, final run 121/121 (47/47 findings); phase-2 checks fail as expected.
- **2026-11-21** — Integration: `meta.json` fixes (docks, missing core apps), last CDN tags given SRI, registry hashes regenerated, bundles rebuilt. Projects demo (`/home/user1/projects/temp.html`) ported to the sandbox SDK (`window.ipc`): renders opaque, live-reloads `temp.js`, opens it in Notepad through the new `editor.open` IPC event (path checked against the frame's read scope).
- **2026-11-22** — Boot loading (no security model change, D1 intact):
  - Production webpack build. Babel is only in the remote bundle (bundles 49.6 → 5.4 MB).
  - meta.json carries generated `sha256`/`when`/`app`. Boot downloads only changed or missing files, and the rest syncs after landing.
  - Apps that aren't preinstalled are left out of meta.json; registry apps install once from App Manager.
  - No service-worker reload on a first visit. Deferred bundles and a background spinner.
  - System modules run from the vfs only when their hash matches the server's (`metaSha256`), otherwise from the static copy.
  - Measured on a local GitHub Pages-like server: first visit 610 → 130 requests before the desktop (4.1 → 1.6 s); repeat visit 281 → 24 requests.
  - Security tests now install non-preinstalled apps first. BOOT-11 clicks an empty desktop spot (the dock iframe covered the old one).
- **2026-11-22** — Default apps cut to the essentials: File Explorer, Settings, Terminal, Spotlight, Audio Player and App Drawer, plus App Manager and Image Viewer (28 → 8). The rest install from App Manager.
  - A deep link to an app that isn't installed opens App Manager on it and carries on after Install; nothing installs because of a link alone.
  - Settings: section names are unique (the "Apps" entry used to duplicate on every open). Theme Builder (broken copy) is merged into Window Manager as "Save as Theme", with the file name checked.
  - Managers no longer repeats the theme and appearance controls. The Example page, two empty stubs and the unused `/home/user1/settings.html` copy are gone.
- **2026-11-22** — Spatial glass UI (visionOS-like) for Settings and Files, in light and dark.
  - Fixed window materials (`props.setWindowMaterial('glass')`) with design tokens (`--vs-*`).
  - Appearance mode System / Dark / Light / Time (`src/system/appearance.ts`, `host.appearance$`), chosen in Settings › Window Manager › Themes; System is the default.
  - Settings got a section search, and dragging a slider or selecting text no longer moves its window.
- **2026-11-22** — Installed apps are the `/opt/apps` folders.
  - Each folder has its own `app.json`; deleting a folder uninstalls the app.
  - `loader.js` scans the folder and answers `pkg.installed-apps`; `installed.json` is now a snapshot.
  - The kernel records delivered preinstalled apps (`/etc/pkg/seeded.json`), so a deleted one stays deleted.
  - App Manager and Terminal use the glass UI in light and dark.
- **2026-12-03** — Glass rollout finished for the default apps and the desktop:
  - Apps: Notepad (CodeMirror glass theme), Markdown, Image Viewer, Audio Player, App Drawer and Spotlight.
  - Desktop: context menus, toasts, widget cards and the notifications panel, plus the default dock (`ui.appearance`).
  - Shared compiled tokens are in `src/shared/glass.ts`. Registry-only apps are left as they are.
- **2026-12-04** — Fixes:
  - `?app=ui.iframe&args=[path, "maximize=true"]` links (the LinkedIn profile link) work again. The path opens the file like a double-click, and the window manager maximizes. No deepLink opt-in for `ui.iframe` (D9).
  - Double-clicking a window header maximizes to the full desktop area, like snapping to the top.
  - Notepad's rail icons are centred in their buttons.
- **2026-12-04** — Portfolio page (`/home/user1/index.html`):
  - Glass, light/dark and compact; Elixir, Phoenix and Incus added; the LLMs tag removed.
  - Its links work: `link.open` in the kernel (D3) plus a page helper for every `ui.sandboxed-app` page. The page has no `allow-popups`.
  - A sun/moon toggle in its nav switches the page between light and dark for that visit.
- **2026-12-09** — Bookmarks and YouTube Player:
  - Bookmarks: groups (sidebar, sections, drag to move or reorder, delete with Undo), open in a window or a new tab, search, list or grid view, glass UI.
  - Bookmarks of vfs files and folders: typed, picked, pasted or dropped from Files; they open with their viewer or an app for the file type, never run.
  - Link handlers (D18): apps declare `urlPatterns`, `host.getLinkHandlers(url)` lists them, and Bookmarks offers "Open in <app>". YouTube Player declares YouTube links.
  - YouTube Player: thumbnails and titles, playlists with play all, shuffle, repeat and auto-advance, and a recently played list.
- **2026-12-09** — Notebook, Vector Store and Dev Utils (registry apps, each 2.0.0):
  - Notebook: glass UI. Cells run one at a time on a queue, output streams while a cell runs, and the last expression shows as `Out[n]`.
  - Vector Store: glass UI with a welcome screen and a sample project. It has a data table with filters, an import dialog (paste, vfs files, upload) and model switching that asks first. It also has a 3D PCA map coloured by source and search by meaning, plus Undo for deletes and keyboard shortcuts. Test: `test-vector-store.mjs`.
  - Dev Utils: glass UI with grouped, searchable tools. The text tools use CodeMirror 5 (SRI-pinned, loaded into the window's own document) with highlighting, folding and the JSON error line marked. JWT tokens are coloured and their claims and expiry are shown. It adds hash compare, a timestamp reader and color contrast. Test: `test-dev-utils.mjs`.
- **2026-12-09** — Task Manager 2.0.0 (registry app):
  - Glass UI in light and dark. Processes has search, sortable columns, Flat/Tree and keyboard selection. A details pane shows, ends or force quits a window (Force Quit asks first). For a service it starts, stops or restarts it, switches "Start at boot" and shows its log.
  - The Performance tab charts the JS heap, responsiveness (timer delay, long tasks) and frame rate over the last minute, and shows storage use. Browsers don't report CPU per app.
  - New kernel command `process.focus(pid)`: restores and raises a window, like the dock does.
  - Test: `test-task-manager.mjs` (replaces the old log-only script).
- **2026-12-09** — Vector Store 2.1.0: categories come from each record, as public datasets store them.
  - Import reads a category per row from JSON / JSON Lines fields (`category`, `label`, `label_text`, `topic`, `class`, `sentiment`, …), a CSV / TSV column, Hugging Face rows (numeric labels mapped to the `ClassLabel` names) and fastText `__label__` lines. A record's own `source` is kept. A pasted export (`{rows: [...]}`) imports again with its categories; before, any `{…}` paste became raw lines.
  - The import dialog has an optional category for rows that have none. Rows show a category chip (click to filter) and there's a category filter. Add Row and Edit set the category, and changing only the category keeps the vector.
  - The 3D map colours by category when rows have one, with a Category / Source switch. Search results show a tally of their categories.
  - 16 embedding models instead of 3, grouped as English, Long texts (Jina v2 small, Nomic v1.5) and Multilingual (paraphrase-multilingual MiniLM, multilingual E5), each with its vector size, download size and a description. Each model has its own recipe (CLS or mean pooling, E5 / Nomic prefixes for rows and searches, the BGE-style search prompt). A replaced model is disposed once idle, to free its WebAssembly memory.
  - Tests: `test-vector-store.mjs` (82 checks, up from 43). `check-vector-store-models.mjs` downloads and runs every listed model in the browser (not part of the regression run).
- **2026-12-09** — Spreadsheet 2.0.0 (registry app `csv-viewer`, command `ui.csv-viewer`), rewritten:
  - Glass UI in light and dark. A welcome screen (New, Open, unsaved drafts, recent files), a toolbar with the file name and an Edited marker, a name box and formula bar, and a status bar with the row count, the selection's Sum / Average / Count and the file format.
  - The grid renders only the rows and columns in view (a 20,000-row file opens in well under a second). The header row is frozen, guessed on open and remembered per file. Numbers align right. Columns resize, and a double-click fits them.
  - Editing: type to replace or double-click to edit, Enter / Tab / arrows commit and move, Alt+Enter adds a line break, Delete clears. Copy, cut and paste use tab-separated text, and a single value fills a selected range. Undo / redo (200 steps). Rows and columns are inserted and deleted from the right-click menu.
  - Formulas run on the app's own parser: arithmetic, comparisons, `&`, `%`, 23 functions (SUM, AVERAGE, IF, ROUND, …) and `#DIV/0!`, `#NAME?`, `#REF!`, `#CYCLE!` errors. References follow inserted and deleted rows and columns, and pasted formulas move theirs.
  - Fixed: Save used to write the filtered and sorted view, dropping hidden rows. Sorting is now an undoable edit, and filters only change what's shown. Save always writes every row.
  - Files keep their delimiter (comma, tab, semicolon or pipe, switchable), line endings and BOM. Save As asks before replacing another file, and opening another file with unsaved changes asks first. Since windows close without asking, unsaved edits are also kept as a draft and offered back (Restore / Discard) when the file opens again.
  - Test: `test-spreadsheet.mjs` (63 checks; added to `run-regressions.mjs`).
- **2026-12-09** — The desktop right-click menu no longer has the "VsCode (password:demo)" entry (`/home/user1/projects/VSCode.html` itself stays). `/etc/contextmenu.json` is user-editable, so boot doesn't replace existing copies: the layout removes that exact entry from them once (`RETIRED_CONTEXT_MENU_ENTRIES`, `src/core/layout/index.tsx`) and keeps the user's own entries. Test: `security/verify-layout-contextmenu.mjs`.
- **2026-12-09** — Remote Machines 2.0.0 (registry app `remote-machines`, command `ui.remote-machines`), new UI:
  - **Look:** a glass window that follows the OS light / dark appearance; terminals switch palette with
    it. The sidebar has coloured initials with status dots and a search past six machines; in a narrow
    window it becomes a drawer. The header shows the address, OS and folder, with actions and a ⋯ menu.
    Segmented tabs.
  - **Screens:** a welcome screen with two steps (start the bridge, add a machine), and clear screens
    for connecting, sign-in, a changed host key and connection errors.
  - **Machines:** right-click menu with Duplicate (keeps the sign-in), Copy SSH Command and Remove.
  - **Files:** sortable columns, a filter, keyboard selection and Shift / ⌘ clicks, right-click and ⋯
    menus, and a progress bar.
  - **Dialogs:** New Folder, Rename, Delete, Replace and discard-changes are in-app dialogs. The only
    native `confirm()` left is the NET-7 bridge approval.
  - **Containers:** Stop asks first; busy states and toasts; a filter.
  - **Monitor:** chart colours are CSS variables validated per appearance; the network legend prints
    its values; tiles fill even rows.
  - **Fixed:**
    - Closing a terminal could throw from xterm 5.3 (a viewport refresh after `dispose()`).
    - A late redraw could take the keyboard from an open menu or dialog.
  - The window is 1040×680 (`verify-layout-chrome.mjs` updated).
  - Test: `test-remote-machines.mjs` (106 checks, in `run-regressions.mjs`) against a new fake bridge,
    `testing/scripts/lib/fake-ssh-bridge.mjs`. `remote-machines-bridge-download.mjs` now installs the
    app first.
- **2026-12-09** — Desktop context menu: submenus, icons and file items, and a visual editor in
  Settings › Context Menu (`/etc/settings/12-context-menu.js`). Details: `documentation/features/context-menu.md`.
  - **Menu:** `type: "submenu"` opens its `children` in a flyout panel, up to 4 levels deep. A flyout opens to the right,
    or to the left near the edge, and stays inside the window. Items take an optional Material Symbols `icon`, and an
    `open: "/path"` item opens a file like a double-click (`host.exec`).
  - **Glass:** `.contextmenu` is now only the positioned shell; the glass is on `.ctx-panel` and each `.ctx-flyout`
    (`test-glass-rollout.mjs`, `test-ambient-context-menu.mjs` updated). `menuItem.js` renders icons.
  - **Editor:**
    - A tree of items: add App / File / Command / Submenu / Divider; move with buttons, Alt+↑/↓ or drag.
    - An editor under the selected row: title, icon picker, app list, file chooser, a DSL syntax check, Try It.
    - A live preview of the menu, with its submenus.
    - Problem markers, Undo / Redo, Save, Revert, Edit as JSON, and Restore the Default Menu.
  - **Default menu:** the shipped `/etc/contextmenu.json` uses structured items with icons and a Settings submenu
    (with "Edit This Menu"), instead of DSL strings. Existing copies are left alone.
    `security/verify-layout-contextmenu.mjs` now plants its own DSL entry to check that DSL still runs.
  - **Test:** `test-context-menu-editor.mjs` (70 checks, in `run-regressions.mjs`).
- **2026-12-13** — Alpine WASM 2.0.0 (registry app `alpine-wasm`, command `ui.alpine-wasm`), new UI. Details:
  `documentation/apps/alpine-wasm.md`.
  - **Look:** a glass window (980×680) in light and dark, with a light and a dark terminal palette. The toolbar has
    a Linux / KolibriOS switch, Terminal (or Screen) / Bridge / About views, a status pill and Restart.
  - **Booting:** a progress card (downloaded MB and a bar) instead of one terminal line per chunk. Errors say what
    failed and offer Try again. Downloads and the compiled emulator are kept for the window's lifetime, so a restart
    or a switch back boots in about 2 seconds.
  - **Linux:** the terminal opens on a one-line banner and the prompt. The image's lines about a `/mnt` share and
    networking (copy.sh's setup, neither exists here) are held back; if no prompt comes, the whole log shows.
  - **KolibriOS:** the screen is scaled to fit the window, in a rounded frame.
  - **Switching or restarting** a VM the user typed or clicked in asks first (in-app dialog).
  - **Bridge:** a message view for `/dev/ttyS1` (VM lines on the left, yours on the right, JSON indented, unread
    badge). *Start responder* types a short loop into the terminal that runs each line you send as a command and
    sends back its output and exit code; quick-command chips and Up / Down history.
  - **About:** what the VM really is (Buildroot 2020.05, Linux 5.6, BusyBox, vi, Lua, 128 MB, no network), the two
    serial ports, things to try and credits. The old "Install Node.js (apk)" button and text are gone (this image has
    no Node.js or apk).
  - **Fixed:**
    - Status stayed on "Booting Linux…": the ready check didn't know the `~% ` prompt.
    - The bridge never worked: v86 only adds COM2 when asked (`uf: true`).
    - Every load threw "Cannot set properties of null (setting 'onclick')" from copy.sh's site code inside
      `v86_all.js`; the page now stops that code's `load` handler.
    - Switching OS left the old VM's keyboard and mouse handlers attached; it is now destroyed.
  - **Test:** `test-alpine-wasm.mjs` (42 checks, in `run-regressions.mjs`). `debug-alpine-wasm-states.mjs` screenshots
    the download, error and empty states; `debug-alpine-wasm-guest.mjs` lists what the guest has.
- **2026-12-13** — Registry cleanup: 14 apps removed (58 → 44).
  - **Removed:** threejs-demo, threejs-flow, webgl-demo, webgl-earth, glsl-shader, speed-test, analyze, anova,
    app-launcher, snake-game, snake-qlearning, snake-cnn3d, vscode-online and explorer-sifi. Their entries and folders
    are gone. Profiles that already installed one keep it until it is uninstalled in App Manager.
  - **Kept:** snake-lstm (the one Snake app), the Python apps, screen-reader and model-builder.
  - **One file explorer:** Settings › Apps (`19-apps.js`, the default-explorer choice) is retired (`RETIRED_SECTIONS`).
    The `explorer` fallback in `src/remote.ts` and Files' `run()` no longer hand folders to another command; a
    `default_explorer` left in `/user-preferences.json` is ignored.
  - **Tests:** the security tests that used snake-game now use snake-lstm (also an AppSDK sandbox app). The
    explorer-sifi, speed-test, vscode, analyze, anova and webgl-demo checks are gone, and `verify-files-dsl.mjs`
    checks that a stale `default_explorer` is ignored. `test-explorer-sifi.mjs` and `dbg-sifi.mjs` are deleted.
  - **Query links:** `?app=` now waits for the background bundles as well as the 4 s delay. On a slow machine
    `?app=ui.notepad` fired before Notepad's bundle had registered and opened nothing (KRN-2 info check).
- **2026-12-13** — Webamp 1.1.0 (registry id `wamp-client`, command `webamp`). It was listed as "WAMP Client, a
  WebSocket pub/sub client"; it is now "Webamp" in Media.
  - **vfs audio:** Files › Open with › Webamp (it declares the audio extensions), a drag from Files (main
    window: play now; playlist: add to the end), and Play › From Files… in Webamp's menu: a glass picker with a
    path bar, Home / Music / Mounted, multi-select and Play Folder. Files are read into Blobs; a remote file still
    downloading is skipped with a notification.
  - **Fixed:** the player opened at the top-left corner of the screen; it now opens centered on the desktop.
  - **Test:** `test-webamp.mjs` (35 checks, in `run-regressions.mjs`).
- **2026-12-13** — TOTP Authenticator 2.0.0 (registry app `totp-auth`): encrypted vault and a new UI. Details:
  `documentation/apps/totp-auth.md`.
  - **Security:** the 2FA secrets were plaintext JSON in `~/.local/share/totp-auth/accounts.json` (and the old
    `~/.totp-accounts.json` was kept). Any app, the terminal or a peer the home folder was shared with could read
    them. They are now in `vault.json`, encrypted with the user's passphrase (PBKDF2-SHA-256 600,000 rounds →
    AES-256-GCM). Unlocked, only non-extractable HMAC keys stay in memory. It auto-locks when idle, and wrong
    passphrases are throttled. All three plaintext stores are encrypted on first run and then deleted.
  - **UI:** glass window in light and dark:
    - first-run setup (strength meter, the accounts it will encrypt), a locked screen, a searchable list
      (copy on click, countdown ring, next code in the last 5 s, edit, delete with a confirm);
    - Add by setup key (live code preview, digits, period, algorithm), otpauth:// link or QR image;
    - change passphrase, auto-lock time, and erase when the passphrase is forgotten.
  - **New:** SHA-256 / SHA-512, 7–8 digit and 60 s accounts (1.x did SHA-1, 6 digits, 30 s only). **Fixed:** codes
    after 2106 (only the counter's low 32 bits were set).
  - **Tests:** `test-totp-auth.mjs` (52 checks, in `run-regressions.mjs`, RFC 6238 vectors);
    `security/verify-viewers-totp.mjs` rewritten for the vault (25 checks).
- **2026-12-13** — Fixed: with many files on the desktop, icons ran off screen and couldn't be reached
  (57 of 65 at 1280×720).
  - **Cause:** the desktop wrapper had no height, so the variants' `height: 100%` resolved to nothing. Icons
    formed one column (default, scifi, interactive), or the tiles grid grew past the screen where it couldn't
    scroll.
  - **Fix:**
    - `.desktop` now fills the content area and keeps clear of a dock drawn over it (pinned while no window
      is open, it takes clicks across the bottom strip).
    - The default variant and the compiled fallback are column-flow grids (a column-wrap flexbox with
      `width: min-content` doesn't widen for its extra columns).
    - Past the edge, the columns scroll sideways, and the mouse wheel scrolls them.
  - **Tests:** `test-desktop-overflow.mjs` (69 checks: every variant plus the fallback, at 1280×720 and
    900×600). The seven older `test-desktop-*`, widget and toolbar scripts now take `BASE_URL`. Three of them
    test features that are gone (the `canvas` WM, "Add Desktop", `/home/user1/settings.html`) and fail.
- **2026-12-13** — Fixed: Delete on a desktop folder did nothing, with no message.
  - **Causes:**
    - The desktop's Delete always called the fs service's `'rm'` (unlink), which left folders in place without
      an error.
    - No desktop variant ever re-read its folder, so even a deleted file kept its icon until a reload.
    - In the tiles, scifi and interactive variants and the compiled fallback, the right-click also reached the
      desktop background, whose menu replaced the file menu, so Delete wasn't reachable there.
  - **Fix:**
    - Folders go to `'rmdir'` (recursive), the way Files does it. A failed delete shows a notification.
    - The fs service announces each removal as `vfs:changed`.
    - The variants re-read the folder on that event and every 2 s.
    - The background menu skips a right-click that's already handled.
  - **Test:** `test-desktop-delete.mjs` (46 checks): file, empty folder and folder with files in every variant
    and the fallback; Files' delete; a failure message; a file name with markup.
- **2026-12-13** — File menus without duplicates.
  - **Name:** Notepad was registered as "Edit (about.html)", a name left over from the first commit. Open with and
    App Drawer showed that name. It's "Notepad" now.
  - **Open with** on the desktop and in Files no longer repeats a top-level item: Notepad (Edit), Browser (Open,
    listed twice for `.html`), and Python for `.py` in Files ("Run in Python").
  - **Tests:** `verify-layout-contextmenu.mjs` and `verify-files-dsl.mjs` check this.
- **2026-12-13** — Removed the compiled VS Code app (`ui.vs-code`).
  - **What it was:** it embedded a code-server at `code-public.pankajdevesh.com`, and as an app for every file type
    it was in every "Open with" list.
  - **Removed:**
    - `src/apps/vs-code/`, its webpack entry, `008-core.vs-code` in `src/modules/modules.json`, and
      `docs/vscode.bundle.js` (+ `.map`, `.LICENSE.txt`);
    - its dock icon, the docs entry, the README line, and `home/user1/projects/VSCode.html` (not in meta.json,
      so never delivered).
  - **Kept:** the retired desktop-menu entry, so older `/etc/contextmenu.json` copies still lose it.
  - **Tests:** `verify-layout-contextmenu.mjs` and `verify-files-dsl.mjs` test "Open with" through Markdown, on a
    hostile `.md` file name, and check that no VS Code entry is left.
  - **Open:** `src/modules/modules.ts` still lets localStorage `__BOOTSTRAP_MODULES__` replace the bundle list.
    Nothing writes it, but a one-time script write would persist across boots (same class as BOOT-5).
- **2026-12-13** — Settings › Dock (`/etc/settings/14-dock.js`), replacing the dock part of Managers.
  - **Colors:** every dock style has Follow theme (default; light or dark with the desktop) or Custom (a
    color and its opacity, icons in the contrasting tone). The docks used to stay dark: each one set its
    saved `rgba()` background inline, which overrode the light CSS. Old saved backgrounds are read as Custom.
  - **Items:** `/etc/taskbar.json` uses the context menu's item format: apps, files, DSL commands, command
    calls and dividers. The page edits it like the context menu editor (inspector, drag, undo, JSON,
    preview). The file is now `force_reload: false`.
  - **Security (WIN-7):** docks get plain item data and launch by id; the layout re-reads the file and runs
    only that item.
  - **Tests:** `test-dock-settings.mjs` (32 checks), `dock-items.test.ts`. `verify-layout-frames.mjs` now
    accepts a forged-dockId write that lands in the open dock's own file.
- **2026-12-13** — `heartbeat.service` is off by default; a profile with the old default list loses it once.
  Tests that use it now start it themselves: `test-task-manager.mjs`, `test-systemd.mjs`, `test-journalctl.mjs`.
- **2026-12-13** — Faster landing: the desktop no longer waits for systemd.
  - **Cause:** systemd's units (widgets, and the shell's loader running Babel on every core app) ran before the
    layout rendered, about 740 ms on a repeat visit (`debug-boot-timeline.mjs`).
  - **Fix:**
    - Units start after landing, one per task. Widgets and apps load one per task, and `initd.run` awaits the
      loader. `openWindow` waits for startup like for a pending bundle.
    - Boot starts on `DOMContentLoaded`, and `remote.bundle.js` is preloaded.
  - **Result:** local production build, `measure-boot.mjs`, label `after-2026-12-13` vs `baseline-2026-12-13`:

    | Visit | Desktop ready before | After |
    |---|---|---|
    | First | 1770 ms | 650 ms |
    | Repeat | 1335 ms | 834 ms |
    | Second repeat | 1284 ms | 798 ms |

    On the timeline, the icons now show at about 460 ms on a repeat visit, against 1176 ms before.
  - **Regressions:** `run-regressions.mjs` 91/93. The other two were outdated by this change and pass after
    their updates: `verify-layout-smoke.mjs` (dock styles are on Settings › Dock) and `test-task-manager.mjs`
    (heartbeat).
- **2026-12-13** — SQLite Charts 2.0 (registry `sqlite-charts`, `opt/apps/sqlite-charts/main.js`). No security
  model change: database values still reach the page only as text (APP-14), and sql.js keeps its SRI (NET-12).
  - **Look:** glass window, light and dark with the desktop, welcome screen with recent and found databases.
  - **Charts:** Bar, Line, Share and Number, on one shared DOM renderer for the window and the desktop widget.
    - **Palette:** checked with the dataviz validator against the card and widget surfaces in both modes.
    - **First chart:** picked from the result. Months or dates make a line, repeated labels are added up,
      and one row makes a number.
    - **Controls:** labels, up to 4 values on one axis, how rows combine, order, and how many to show.
    - **Reading values:** tooltips and a keyboard crosshair.
  - **Queries:** writes mark the database Edited until Save or Revert, which the old version didn't track.
    Each database's last query, view and chart come back when it opens again.
  - **Widgets:** 1.x configs (`'pie'`) still draw, as Share.
  - **Layout fix:** `add-persistent-widget` gave two widgets added in the same millisecond one id.
  - **Tests:** `test-sqlite-charts.mjs` (new, 61 checks); `test-sqlite-charts-widget.mjs` rewritten for 2.0. Both are
    in `run-regressions.mjs`.
- **2026-12-13** — Notepad as a VS Code–style editor (`src/apps/notepad/`, `ui.notepad`). No security model
  change: Run still asks through `confirmRun` (D10), and file names reach the page only as text.
  - **Workspace:** a folder opens as the workspace, with an Explorer tree (file-type icons, New File / New
    Folder / Rename / Delete / drag to move) and OPEN EDITORS. Recent folders, and each workspace's tabs, come back.
  - **Tabs:** preview tabs, dirty dots, drag to reorder, a tab menu (Close Others / to the Right / Saved…).
  - **Editor:** languages for about 30 file types, CRLF kept, indentation detected, word wrap and font size.
    Images show as images; binary and large files ask first.
  - **Go to:** Quick Open (⌘P), a command palette (⇧⌘P), Go to Line (⌃G), Find in Files (⇧⌘F).
  - **Open With:** in the file, tab and title-bar menus. Files gained "Open in Notepad" for folders.
  - **Hot exit:** unsaved edits are backed up when the window closes and restored with the file.
  - **Tests:** `test-notepad.mjs` (new, 66 checks, in `run-regressions.mjs`). `test-glass-rollout`,
    `verify-host-dsl` and `test-webrtc-mount` point at the new controls.
  - **Found, not fixed:** `verify-files-dsl` fails at its App Manager step on the previous commit too.
    `test-webrtc-mount` can't run since the default-apps change, because it never installs WebRTC Chat.
- **2026-12-14** — Cleanup and shared bundles. Threat model written down (CLAUDE.md, security section):
  single user, every installed app trusted; isolation stays, for separating app environments. No invariant
  changes: nothing new runs vfs code, and the D1 boundary is the same.
  - **Removed:**
    - the compiled file explorer (`ui.file-explorer`, now an alias of `explorer`) and its kernel fallback;
    - Game of Life, the compiled Markdown (the registry app `markdown-reader` keeps `ui.markdown`);
    - the registry apps SQLite Browser and Colleps (`.db` files open in SQLite Charts);
    - source maps (~20 MB of `docs/`).
  - **Default file manager:** Files is the only built-in one. An installed app with `meta.fileManager: true`
    shows in Settings › Managers, and the choice (`fileManager` in `/etc/managers.json`) opens folders.
    `explorer` with no folder is always Files.
  - **One React:** the app bundles read the kernel's React through `src/shared/react-shim.js`, and
    `--env ui=preact` aliases the kernel to `preact/compat`. Sizes: layout 347 → 130 KB, iframe 236 → 19 KB,
    modules 241 → 24 KB.
    - **Preact tried** (11.3, not kept): the kernel is 96 KB, and boot and the app tests pass. It showed two
      races, both fixed for React too. The Browser gave a first-party page its `platform` in a passive effect,
      which Preact runs after the page's `load` (now a layout effect). And Settings opened on a first visit,
      before the background sync delivered `/etc/settings`, stayed empty (the sync now announces each folder
      with `vfs:changed`, and Settings loads late sections). `perf/debug-boot-repeat.mjs` boots N times and
      reports such races.
  - **Babel** is its own `babel.bundle.js` (2.7 MB), so a kernel change doesn't download it again;
    `remote.bundle.js` is 3.0 MB → 290 KB. How app files are transpiled is unchanged.
  - **Notepad reuses its window** (`meta.reuseWindow`, `WindowManager.reuseWindow`): a file goes to the
    window that has it or whose folder holds it, else the last used one. New Window opens another
    (`host.openNewWindow`). A window whose element was removed without closing (many tests do this) is
    never reused.
  - **XML Viewer** (`ui.xml-parser`, rewritten): glass window, tree and editable source linked both ways, a
    recovering parser with problems listed, Format / Minify (undoable), Save.
  - **Tests:** `test-xml-viewer.mjs`, `test-file-manager-default.mjs` and `parser.test.ts` are new;
    `test-notepad.mjs` checks window reuse. Tests of the removed apps are gone, and the others point at
    Files, SQLite Charts or an installed `markdown-reader`.
  - **Fixed:** `verify-files-dsl`'s App Manager step (found 2026-12-13). Its clicks by coordinates could land
    beside the item while the window was still opening; it clicks in the page now.
- **2026-12-19** — System file dialog and Markdown 2.0. No invariant changes: the dialog only returns paths,
  and Markdown renders a parsed tree, never HTML strings.
  - **File dialog** (`host.showFileDialog`, `src/core/layout/file-dialog.tsx`). It has open, save and folder
    modes, file types, multiple selection, picking folders, New Folder, a typed path, Replace, and remembers
    the last folder. It replaces the file browsers of Notepad, Settings, Spreadsheet, SQLite Charts, Bookmarks,
    Notebook, Webamp, Diff Viewer, Dashboard, Remote Machines and WebRTC, and the XML Viewer's `prompt()`.
    The XML Viewer gained Open (⌘O). D5's per-file grants (the powerbox) can build on it later.
  - **Markdown** (`markdown-reader` 2.0): the compiled viewer's features, rebuilt. A parser in the app
    (`markdown.js`, no CDN), glass and light/dark, an outline, links between documents, local images, code
    highlighting, Edit in Notepad, and it follows the file. `md-renderer.html` is gone.
  - **Registry:** the changed apps' versions are bumped, so App Manager offers the update.
  - **Tests:** `test-file-dialog.mjs`, `test-markdown-reader.mjs` and `testing/unit/markdown-reader.test.ts`
    are new. The apps' tests drive the dialog through `testing/scripts/lib/file-dialog.mjs`.
    `verify-viewers-dashboard` and `test-xss` check APP-13 in the dialog now.
  - **Fixed:** `test-webrtc-refresh-mute`, `test-webrtc-whiteboard` and `test-webrtc-listen` install WebRTC
    Chat on each peer first; they had stopped working at the default-apps change.
- **2026-12-20** — `python` runs in the Terminal. Typing `python` used to open the Python app's window.
  No invariant changes: the worker loads from its static copy (D1), and write-back skips kernel-owned
  paths.
  - **Python:** `/bin/python.run` (REPL line editor, scripts, `-c`, `-m`, `-i`, file sync) and
    `/usr/lib/py/terminal-worker.js` (Pyodide 0.26.4 in a worker). `input()` works through JSPI
    `run_sync`, Ctrl+C restarts the worker, and pasted blocks run as one.
  - **Terminal:** `info.run` awaited nothing, so its banner kept redrawing for 2.5 s after the prompt
    appeared and moved the cursor over whatever was typed. It awaits its animation now, and the
    terminal replays keys typed meanwhile.
  - **Tests:** `test-terminal-python.mjs` is new and in `run-regressions`. `test-htop.mjs` is still stale (it
    opens `/home/user1/apps/xtermjs.html`, from before `/opt/apps`).
- **2026-12-20** — Claude (registry app `claude`, command `ui.claude`; `documentation/apps/claude-app.md`).
  No invariant changes: the SDK and the Markdown parser load from static copies (D1, SRI for the SDK),
  tools open files only in their viewer (D10), app arguments are values (KRN-3), and changes to
  kernel-owned paths are refused.
  - **API:** the user's own Console key, called from the browser through the vendored Anthropic SDK
    1.23.0 (`scripts/vendor-anthropic-sdk.mjs`). Opus 5.5 by default, adaptive thinking, effort, prompt
    caching, server-side fallbacks, web search and fetch.
  - **Key:** encrypted with a passphrase in `~/.local/share/claude/key.json` (the TOTP vault's recipe),
    or kept in memory only.
  - **Bridge:** for use without API credit. `claude-bridge.mjs` (Node 18+, offered as a download)
    runs a 127.0.0.1-only server with a pairing code. An agent on the computer (Claude Code or any LLM
    with a shell) takes messages with `next` and answers with `reply`, text or tool calls. The app runs
    those tools behind the same approvals.
  - **Tools:** reads run at once. Writes, edits, moves and opening files or apps wait for Allow, with a
    diff for changes.
  - **Screen** (per chat, this tab only; `screen.js`): screenshot (the user shares the tab, and Region
    Capture confirms it's this tab), find_elements, click (each one approved; refused in the Claude
    window and sandboxed frames) and guiding overlays (callout, arrow, ring, circle, spotlight, badge,
    banner). `test-claude-screen.mjs`.
  - **Tests:** `testing/unit/claude-agent.test.ts`; `test-claude.mjs` against a mocked
    `api.anthropic.com`; `test-claude-bridge.mjs` (the script alone) and `test-claude-bridge-app.mjs`
    (bridge mode end to end), all three in `run-regressions`; `check-claude-request-types.mjs` (request
    vs. the SDK's types); `check-vfs-app-compiles.mjs` (any vfs app file through the kernel's Babel).
- **2026-12-22** — PDF Viewer (default app `pdf-viewer`, command `ui.pdf-viewer`;
  `documentation/apps/pdf-viewer.md`). `.pdf` is a system file type now, and used to open in Notepad
  as binary text. No invariant changes: PDF.js 6.5.438 loads from its static copy with SRI (D1,
  `scripts/vendor-pdfjs.mjs`), PDF scripts and XFA never run, and links leave only as http(s) / mailto
  without an opener.
  - **Window:** thumbnails or outline in a side bar, find with highlights, page field, zoom, rotate,
    selectable text, Open… (file dialog) and drop from Files, password prompt, reload on change, page
    and zoom kept per file.
  - **Tests:** `test-pdf-viewer.mjs` (in `run-regressions`) on PDFs from `lib/make-pdf.mjs`, which
    writes text pages, outlines, links and RC4-encrypted files by hand. `test-default-apps.mjs` lists it.
- **2026-12-28** — Neural Network Builder 1.2 (`nn-builder`; `documentation/apps/nn-builder.md`) takes over from Model
  Builder, which is gone (registry entry, `opt/apps/model-builder/`, its tests). Profiles that installed Model Builder
  keep it until it's uninstalled in App Manager.
  - **New:** an answer for typed values or any picture (with a Resize node), SQLite tables, a 3-D PCA of any node's
    latent space, a Data loader node (a class with `init()` and `index(i)`), and two JEPA examples.
  - **Security:** a Data loader's code can come with somebody else's network. It runs only in `sandbox.js`: an opaque
    frame with no network and no storage, a Worker with a 60 s limit, and a checked reply. It gets only the files its
    node lists. The invariants stand: no vfs code runs in the top realm.
  - **Tests:** `test-nn-own-data.mjs` and `test-nn-jepa.mjs` are new. The security checks that used Model Builder use
    NN Builder now.

---

## Appendix — legacy plan: Platform Rings Refactor (superseded by Phases 2–5 above)

Status reconciled 2026-11-18 by checking imports:

| Legacy task | State |
|---|---|
| 1.1–1.4 kernel `vfs.ts`, `ipc-bus.ts`, `sw-bridge.ts`, `index.ts` | done (wired) |
| 2.1–2.3 `namespace.ts`, `process-manager.ts`, `proxy-fs.ts` | exist and wired, but advisory — apps also have raw `getFS()` (KRN-5) |
| 2.4 `message-bus.ts`, 2.7 `exec-engine.ts` | exist, **0 importers** (dead; removal = 1B.9) |
| 2.5 `command-registry.ts`, 2.6 `service-registry.ts` | exist, partly used; Host still owns the live registries |
| 2.8 slim `src/shared/index.ts` | not done → Phase 5 |
| 3.1–3.3 `src/system/*` managers | exist, partly wired; 3.4 slim layout not done → Phase 5 |
| 4.x app launch flow | partial: a namespace per window; `sandboxAppIframe` exists but is same-origin (KRN-6) → Phases 2–3 |
| 5.x tests/cleanup | → Phases 1G, 2.7, 4 |

### Platform Rings Refactor

Restructure bootstrapper-js into Linux-style privilege rings so apps are
fully isolated and all resource access is mediated by Platform.

---

#### Architecture

```
Ring 0 — Kernel
  vfs         BrowserFS mount, sync mirror, path helpers
  sw-bridge   Service worker registration + /(sw)/ request routing
  ipc-bus     Raw postMessage router (send/reply/broadcast)

Ring 1 — Platform  (the only entry point rings 2-3 can call)
  process-manager   PID generator, namespace lifecycle
  namespace         Per-app context: pid, id, ACL, owned resources
  message-bus       Mediated send between namespaces via platform
  proxy-fs          FS API for apps — path ACL + segment-safe mkdir
  command-registry  Registered commands (moved out of Host)
  service-registry  Named service map (moved out of Host)
  exec-engine       execString / execCommand / exec (moved out of Host)
  platform          Platform class (thin — delegates to above)
  host              Host class (kept, delegates to platform)

Ring 2 — System  (system services, access platform via approved API)
  layout-manager    Grid areas, active layout, layout switching
  window-manager    Window open/close/minimize/focus/pid tracking
  desktop-manager   Desktop icons, context menu, wallpaper

Ring 3 — Apps  (access nothing below platform)
  Each app launch:
    1. platform creates Namespace (pid + id + ACL)
    2. platform creates iframe + postMessage IPC channel for that namespace
    3. app receives proxy-fs + message-bus handle only
    4. to reach another process: app → platform.send(targetPid, msg)
    5. platform routes the message (enforces ACL) → target namespace
```

---

#### Tasks

##### Phase 1 — Kernel layer  [ ]
- [ ] 1.1  Create `src/kernel/vfs.ts`
        Extract VFS init from `src/index.ts`:
        `initVFS()` → mounts BrowserFS (indexeddb / localstorage),
        `bootstrapMetaFiles()` → reads meta.json, copies force_reload files,
        `mkdirRecursive(fs, path)` → segment-by-segment mkdir helper (fixes BrowserFS bug)
        Export: `getFS()`, `mkdirRecursive`
- [ ] 1.2  Create `src/kernel/ipc-bus.ts`
        Move `initIpc`, `registerIpcHandler`, `broadcastIpcEvent` out of `src/core/ipc.ts`
        Add `IpcBus` class: `register(event, handler)`, `dispatch(event, data)`, `broadcast(event, data)`
        Keep WmBridge / DockBridge types here
- [ ] 1.3  Create `src/kernel/sw-bridge.ts`
        Extract SW registration from `src/index.ts`
        `registerServiceWorker()`, `getServiceWorker()`
- [ ] 1.4  Update `src/index.ts` to call kernel layer only (no inline VFS/SW code)

##### Phase 2 — Platform core  [ ]
- [ ] 2.1  Create `src/platform/namespace.ts`
        `Namespace` class: `{ pid, id, appDir, acl: { paths: string[], read, write } }`
        ACL defaults: read `/opt/apps/<id>/`, `/home/user1/.local/share/<id>/`, write same
        `checkRead(path)`, `checkWrite(path)` → throws if denied
- [ ] 2.2  Create `src/platform/process-manager.ts`
        `ProcessManager`: PID counter, `Map<pid, Namespace>`, `spawn(id, opts)`, `kill(pid)`, `list()`
        Emits observable `processes$` (used by task-manager)
- [ ] 2.3  Create `src/platform/proxy-fs.ts`
        `ProxyFS` wraps kernel VFS with a `Namespace`
        All path args are checked via `ns.checkRead` / `ns.checkWrite` before calling real fs
        `mkdirRecursive(path)` uses segment-by-segment approach (no { recursive } flag)
        Exported to app as its only FS interface — no raw `getFS()` access
- [ ] 2.4  Create `src/platform/message-bus.ts`
        `MessageBus` singleton owned by Platform
        `subscribe(pid, handler)`, `unsubscribe(pid)`
        `send(fromPid, toPid, channel, payload)` — platform checks ACL then routes
        `broadcast(fromPid, channel, payload)` — sends to all subscribed pids
        IPC wire: wraps existing `ipc-bus` postMessage under the hood
- [ ] 2.5  Create `src/platform/command-registry.ts`
        Extract `Command` type, `registerCommand`, `getCommand`, `callCommand`,
        `getCommandsForExtension` from `Host` in `src/shared/index.ts`
        Backed by `BehaviorSubject<Command[]>` (same as today)
- [ ] 2.6  Create `src/platform/service-registry.ts`
        Extract `register`, `getServiceSync`, `getService` from `Platform` class
        `ServiceRegistry`: `Map<string, unknown>`, `register(name, value)`, `get(name)`
- [ ] 2.7  Create `src/platform/exec-engine.ts`
        Extract `execString`, `execCommand`, `exec` from `Host`
        `ExecEngine` takes `CommandRegistry`, `ServiceRegistry`, `ProcessManager`
        `execString` creates a Namespace via ProcessManager before running the script
        Window shim passed to scripts: `{ platform: namespacedProxy, document, top }`
        namespacedProxy exposes only: `ProxyFS`, `MessageBus.send`, `CommandRegistry` (read-only)
- [ ] 2.8  Slim down `src/shared/index.ts`
        `Host` delegates all methods to the new modules above
        `Platform` becomes a thin proxy; constructor accepts registry + bus + exec refs
        Remove direct `getFS()` from Host public API (internal only via ProxyFS)
        Keep `execCommand` on Host for backward compat during transition

##### Phase 3 — System layer  [ ]
- [ ] 3.1  Create `src/system/layout-manager.ts`
        Extract layout load/switch/config from `src/core/layout/index.tsx`
        `LayoutManager`: `layouts$`, `active$`, `setLayout(id)`, `readLayouts()`
- [ ] 3.2  Create `src/system/window-manager.ts`
        Extract window open/close/minimize/focus from `src/core/layout/index.tsx`
        Each window tracks its namespace pid
        `WindowManager`: `openWindow(cmd, pid, body, props)`, `closeWindow(pid)`,
        `minimizeWindow(pid)`, `focusWindow(pid)`, `windows$`
- [ ] 3.3  Create `src/system/desktop-manager.ts`
        Extract desktop icon rendering, right-click context menu from layout
        `DesktopManager`: `icons$`, `refresh()`, wallpaper apply
- [ ] 3.4  Slim `src/core/layout/index.tsx`
        Becomes a thin React shell that wires LayoutManager + WindowManager + DesktopManager
        No more direct VFS calls or business logic in the component

##### Phase 4 — App launch flow  [ ]
- [ ] 4.1  Update `pkg-manager/loader.js` boot flow
        Each CORE_APPS entry: `ProcessManager.spawn(id)` → get namespace → `ExecEngine.exec`
        Script runs in namespace context, gets ProxyFS + MessageBus only
- [ ] 4.2  Update window open flow in `open-window` service
        `WindowManager.openWindow` calls `ProcessManager.spawn` for the new window pid
        Iframe gets its namespace pid injected; AppSDK injected = ProxyFS + MessageBus
- [ ] 4.3  Update AppSDK injection (in app main.js loaders)
        Replace raw `fs.*` with `ProxyFS` methods from the namespace
        Replace `iframe.contentWindow.AppSDK = { readText: fs... }` with
        `iframe.contentWindow.AppSDK = namespace.proxyFs` (same API shape)
- [ ] 4.4  Update snake + NN app loaders
        Same pattern: get namespace from ProcessManager, inject ProxyFS
- [ ] 4.5  IPC channel per app iframe
        Each iframe postMessage channel registered in MessageBus under its pid
        Apps call `AppSDK.send(channel, payload)` → platform routes via MessageBus

##### Phase 5 — Tests + cleanup  [ ]
- [ ] 5.1  Update/add browser tests for new launch flow
- [ ] 5.2  Remove dead code from old Host (direct fs exposure, inline IPC handlers)
- [ ] 5.3  Verify task-manager still shows processes via `ProcessManager.list()`
- [ ] 5.4  Verify settings, spotlight, pkg-manager still work
- [ ] 5.5  Rebuild (`npx webpack`) and smoke-test in browser

---

#### File map (new vs old)

| New file | Replaces / source |
|---|---|
| `src/kernel/vfs.ts` | inline in `src/index.ts` |
| `src/kernel/ipc-bus.ts` | `src/core/ipc.ts` |
| `src/kernel/sw-bridge.ts` | inline in `src/index.ts` |
| `src/platform/namespace.ts` | new |
| `src/platform/process-manager.ts` | new |
| `src/platform/proxy-fs.ts` | new (replaces raw `host.getFS()` in apps) |
| `src/platform/message-bus.ts` | new (wraps existing `ipc-bus`) |
| `src/platform/command-registry.ts` | extracted from `src/shared/index.ts` Host |
| `src/platform/service-registry.ts` | extracted from `src/shared/index.ts` Platform |
| `src/platform/exec-engine.ts` | extracted from `src/shared/index.ts` Host |
| `src/system/layout-manager.ts` | extracted from `src/core/layout/index.tsx` |
| `src/system/window-manager.ts` | extracted from `src/core/layout/index.tsx` |
| `src/system/desktop-manager.ts` | extracted from `src/core/layout/index.tsx` |

---

#### Rules
- Apps MUST NOT import from `src/kernel/*` or call `host.getFS()` directly
- All FS access from apps goes through `ProxyFS` (enforced by namespace ACL)
- All inter-app messaging goes through `MessageBus.send(fromPid, toPid, ...)`
- Platform is the only layer that instantiates `Namespace` or calls kernel directly
- `src/shared/index.ts` is kept during transition; Host methods become thin delegators
