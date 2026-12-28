# Remote Machines

Machines reached over SSH, through a small bridge on your computer: saved connections, terminals on
the machine or inside its LXD / Incus containers, and a file browser that copies to and from the VFS.
Files: `docs/public/mount/opt/apps/remote-machines/{main.js,main.html}`, command `ui.remote-machines`
(a registry app: App Manager installs it). Ported from ts-playground's Containers page, Terminal
and Explorer (SSH part).

## Look (2.0.0)

- **Window.** A glass window (`main.js` calls `props.setWindowMaterial('glass')`) with a transparent
  page and the same `--vs-*` tokens as Settings and Files.
- **Light and dark.** The page follows the OS appearance (`platform.host.appearance$` sets
  `data-appearance` on `<html>`, falling back to `prefers-color-scheme` outside the OS). Terminals
  switch palette with it.
- **Sidebar.** The bridge status, then one row per machine with a coloured initial and a status dot.
  A search appears past six machines. In a window narrower than 640 px the list becomes a drawer
  behind a button.
- **Header.** The machine's address, OS and folder, plus *Open in Files*, a status pill, Connect /
  Disconnect and a ⋯ menu. Below it, segmented tabs; Terminal shows how many shells are open.
- **Welcome.** With nothing selected, two steps: start the bridge (with the download box when it
  isn't running) and add a machine. Each step shows a tick once done.
- **Dialogs and menus.** Confirmations, names and pickers are in-app dialogs. Escape or Cancel closes
  them, Tab stays inside, and focus returns to where it was. The one native `confirm()` left is the
  NET-7 bridge approval (below). Right-click menus and ⋯ menus work with the keyboard: arrows, Escape.
  Toasts can carry an action (*Show* after a copy to Files).

## The bridge

A browser can't open SSH connections, so the app talks to the **workspace-ssh bridge** — ts-playground's
`bridge/` (`node bridge/main.ts`), or its download `bridge.mjs`. It runs no agent on the machines and
writes nothing there.

```sh
node bridge.mjs                                                  # http://localhost:7090, localhost sites allowed
node bridge.mjs --host 0.0.0.0 --origin https://you.github.io    # a bridge on another machine (prints a token)
```

**Getting it:** the bridge is also in [wos-proxy](../features/wos-proxy.md), the helper for every app
(127.0.0.1:7820, path `/ssh`, the same protocol). Its token is wos-proxy's pairing code. The app finds it
through `~/.config/wos-proxy/pairing.json` when another app was paired (it tries `/ssh/health` first),
or the user pastes the line wos-proxy prints (`http://127.0.0.1:7820#wos_…`) on the first screen
(`data-field="wos-line"`) or as the address in *Bridge* settings. Pasting is the user choosing that
bridge, so its origin counts as approved (NET-7); the line is shared with the other apps. A bridge found
only through the shared file is confirmed once (the NET-7 question) at the first sign-in. A saved wos code
follows the shared file's for the same address, so a new code pasted into another app reaches this one. Without
`--origin`, wos-proxy's bridge takes localhost pages only. On macOS and Linux, the one-liner on the first screen,
`curl -fsSL <site>/public/run.sh | bash -s -- <site> wos-proxy`, fetches it and runs it with
`--origin <site>` (see [run.sh](../features/run-tools.md)); or download `wos-proxy.mjs` (its
`manifest.json` gives version, size and SHA-256) and run `node wos-proxy.mjs [--origin <site>]`. Without
`/public/downloads/wos-proxy/manifest.json` on the site, the box offers the bridge alone, as before
(one-liner tool `ssh-bridge`). The app also offers the bridge alone for download (*Only the SSH bridge*,
also what runs on another machine) — on the first screen while no bridge answers, and in
*Bridge* settings: `bridge.mjs` (one self-contained file, Node.js 20+, `node bridge.mjs`) or
`workspace-ssh-bridge.zip` (the same file with `start.sh` / `start.cmd` and a README), with the version
and SHA-256 (click to copy). They are served with the site from `docs/public/downloads/remote-machines/`
(not part of the VFS / `meta.json`, so they aren't fetched at boot), described by its `manifest.json`;
when the running bridge is older than that version, the app marks it *update*. They are copies of
ts-playground's build — to refresh: `node scripts/build-downloads.ts` there, then copy `bridge.mjs` (out
of the zip) and the zip here and update the sizes and SHA-256 in the manifest. The next build (or
`node scripts/build-wos-proxy.mjs`) puts the new bridge into wos-proxy; it cuts `bridge.mjs` at
`//#region bridge/main.ts` and stops with an error if that marker or `createSshBridge` is gone.

**For the Web Browser:** the page registers `remote-machines.web` (`callable: false`), through which the
[Web Browser](web-browser.md) lists the machines and opens a site through one (the bridge's `preview.open`, fetched over that
machine's SSH connection, served at `http://<id>.localhost:<bridge port>`). It connects the machine if needed, with the usual
sign-in, host-key and NET-7 rules; sign-ins stay here. It works while this window is open; the newest window serves it.

*Bridge* (top left) sets its address and token, and **Test** shows whether it runs and whether it
allows this site (`/health` → `originAllowed`). From an https site the bridge must be https too
(browsers block `ws://` from https pages), e.g. behind a reverse proxy.

Protocol (one WebSocket per machine, `<bridge>/rpc`): the first message is the login
`{type:'ssh', host, port, username, password | privateKey + passphrase | useAgent, hostKey, root, bridgeToken?}`;
the bridge answers `ready` (machine info), `prompt` (keyboard-interactive questions, answered with
`{type:'answers'}`) or `error` (`host-key-unknown`, `host-key-changed`, `auth-failed`, `bridge-token`,
`connect-failed`). Then JSON-RPC `{id, method, params}` → `{id, result | error}` and pushed
`{event, data}`. Used here: `fs.list/read/readChunk/write/mkdir/remove/rename`,
`term.open/write/resize/close` (events `term.data`, `term.exit`), `exec.run` (events `exec.output`,
`exec.exit`).

## Connections

**+** next to *Machines* adds one: `user@host`, port, sign-in (password, private key + passphrase, or
the SSH agent of the bridge's computer), and the folder the file browser shows (`/` for the whole
disk; paths outside it are refused by the bridge). Right-click a machine (or use ⋯ in its header) for
*Connect* / *Disconnect*, *Edit…*, *Duplicate…* (a copy with the same sign-in, e.g. for another
folder), *Copy SSH Command* and *Remove…* (asks first).

The pane says what's going on while a machine isn't connected: connecting, a sign-in card after a
wrong or missing password (it keeps what you typed across redraws), the changed-host-key warning, or
the connection error with *Try Again*, *Edit Machine…* and *Bridge Settings…*.

- **Host keys** are confirmed on first contact (fingerprint shown) and kept per `host:port` in
  `~/.local/share/remote-machines/known_hosts.json`. A changed key is refused, with a warning and
  *Trust the new key…*.
- **Sign-ins** stay in memory for the window's lifetime; with *Remember*, they're encrypted with AES-GCM
  under a non-extractable key kept in this browser's IndexedDB (`remote-machines-keystore`), and only
  the ciphertext goes to `~/.local/share/remote-machines/secrets.json`. A wrong or missing sign-in shows
  a sign-in form. The bridge token is kept the same way.
- Saved state: `settings.json` (bridge address), `connections.json` (no secrets), both in
  `~/.local/share/remote-machines/` (localStorage when the page runs outside the OS).
- A dropped connection reconnects with a back-off; open terminals show "[connection lost]" and a
  *Restart* button.

## In Files: `/mnt/ssh/<name>`

While a machine is connected (and the Remote Machines window is open), it is mounted at
`/mnt/ssh/<name>`: the default file explorer, Notepad, the terminal's `ls`/`cat`, every app uses it like
any folder. *Open in Files* in the app's header opens it. Closing the window or disconnecting unmounts it.

VFS calls are synchronous and the bridge isn't, so the mount is an in-memory mirror
(`FS.createBackend('InMemory')`) behind a wrapper (`Object.create(mem)`, like WebRTC's read-only view)
that this app owns and keeps in step with the machine:

- **Folders** are listed when an app reads them (`readdirSync`, re-listed if older than 5 s) and one
  level ahead: opening a folder lists its sub-folders in the background, and only those (background
  listings don't expand further, so the mirror never crawls the disk). When a listing arrives, the app
  sends `vfs:changed` (`{ detail: { path } }`) on the top window; both explorer copies re-read the folder
  they show when the change is in it, is it, or is its parent.
- **Files** start as placeholders whose `statSync` reports the remote size and date. Small ones
  (≤ 512 KB, up to 40 / 4 MB per opened folder) are fetched in the background; any other read starts a
  download and fails with `EAGAIN` ("still downloading … open it again in a moment") instead of
  returning wrong bytes, and a notification says when it's there. Files over 8 MB download on a second
  open within a minute (the explorer reads every image for its thumbnails); over 256 MB, never (use the
  app's Download).
- **Writes** (`writeFileSync`, `appendFileSync`, streams: everything through `openSync`), `mkdirSync`,
  `unlinkSync`, `rmdirSync`, `renameSync` apply to the mirror at once, so the calling app sees them, and
  go to the machine in order in the background (the header counts what is still on its way). A failure is
  notified and the folder is listed again, so the mirror shows what the machine really has.
  `mkdirSync` means "make sure it exists" (the explorer mkdirs paths it navigates to): missing levels are
  created locally, then the machine is asked (`fs.stat`) and only `mkdir -p`'d when it lacks the folder.
  `rmdirSync` uses the bridge's non-recursive `fs.rmdir`, so a folder whose remote contents were never
  listed can't be deleted with them by accident.
- **Remote changes** come from the bridge's `fs.watch` (it re-lists recently listed folders every 4 s and
  pushes `fs` events); edits on their way to the machine are never overwritten by an older listing.
- Background work runs two jobs at a time and waits while anything a person is waiting for is in flight
  (the bridge runs four commands per machine).

- **Streams for the kernel:** the wrapper has `openReadStream(path)` and `readdirFresh(path)`, behind
  `fs.openReadStream` / `fs.readdirFresh`. A file not fetched yet streams from the machine in 6 MB pieces
  (`fs.readChunk`, one piece ahead) and the mirror keeps no copy; one it has (fetched or written here) comes
  from the mirror. `readdirFresh` lists the folder (and any parents that don't know it yet) in the
  foreground. Files' copies into Object Storage use them.

Limits: opening the explorer *directly* at a deep path that hasn't been listed yet fails like any
missing folder (the explorer reads it before anything could create it); clicking down to it works.

## Files

Breadcrumbs, up, a filter for the folder, refresh, dotfiles toggle, new folder. Columns sort by name,
size or date (folders stay first). The header sits above the scrolling rows rather than over them: a
backdrop blur doesn't reach the glass behind this transparent page, so a sticky header would need an
opaque band.

- **Per item:** hover buttons (Save to Files, Download, ⋯) and a right-click menu: open (text files up
  to 4 MB, in an editor), **Save to Files** (copies into the VFS, folders with everything in them),
  **Save to Object Storage** (into a bucket or a folder in one, from the machine straight to OPFS, piece by
  piece; *Save to Files* into `/mnt/objects` does the same), download to this computer, *Copy Path*, rename,
  delete. *Show in Files* opens the mounted copy.
- **Selection:** click, Shift-click for a range, Ctrl/⌘-click to add one. With several selected, the
  status bar offers Save to Files and Delete.
- **Keyboard (on the list):**
  - arrows, with Shift to extend; Home / End;
  - Enter or ⌘↓ opens; ⌫ or ⌘↑ goes up and selects the folder you came from;
  - Delete or ⌘⌫ deletes; F2 renames; ⌘A selects all; ⌘F filters; Escape clears the selection;
  - typing jumps to a name.
- **Dialogs:**
  - New Folder and Rename check the name (no `/`, not taken); Rename preselects the name without its
    extension.
  - Delete says what goes, and folders go with their contents.
  - Copies that would overwrite ask to *Replace*.
- **Editor:** Save is enabled once edited, and Ctrl/⌘+S saves. Closing with unsaved changes asks
  before discarding.
- **Status bar:** counts (shown / matching, hidden, selected with their size), or a progress bar while
  copying or deleting.

Uploads: *Upload* (from this computer), *From Files* (pick VFS files and folders), or drop onto the list
— files from your computer, or items dragged from the OS's file explorer (`application/x-vfs-path`).
Big files go in 6 MB pieces (`fs.readChunk`, appending `fs.write`). Copies are limited to 5000 items.

This is a browser over the remote files, not a VFS mount: every VFS call in this OS is synchronous, and
a remote machine's whole tree can't be cloned into memory the way the WebRTC app clones a shared folder.

## Terminals

*Terminal* opens a login shell on the machine (a real PTY over SSH) in an xterm.js tab (xterm 5.3.0 +
fit addon 0.8.0 from unpkg, pinned). Several tabs per machine; they keep running while you switch tabs
or machines in the app. `term.open` always runs before any resize (see the CLAUDE.md terminal note).

- **Palettes:** the background is transparent (the glass shows through), with a light and a dark ANSI
  palette like the Terminal app's (`XTERM_THEMES`).
- **Tabs:** a second shell on a machine is named "web (2)". A new shell gets the keyboard.
- **Closing a tab:** the terminal is disposed a moment after it's removed. xterm 5.3 refreshes its
  viewport on animation frames that `dispose()` doesn't cancel, and those then throw "reading
  'dimensions'".

## Containers

Lists the LXD or Incus instances on the machine (`lxc list --format json --all-projects`, also on cluster
members: a *Member* column), with state and IPv4. **Terminal** opens a shell inside a running one
(`lxc exec <name> [--project p] -- sh -c 'exec bash -l || sh -l'`); start, stop and restart are there too.
Stop asks first, a row shows *Starting… / Stopping… / Restarting…* while the command runs, and a toast
reports the result. Past three instances a filter appears.
When the SSH user can't use the LXD socket, commands run with `sudo` (`sudo -n`, then asking for the
password once — kept only in memory); container terminals prefix `sudo`, which asks in the terminal.

## Monitor

The bridge samples Linux machines every 5 s once connected (CPU — the cgroup's share when the user
is in a limited one, memory without page cache, swap, disk of the attached folder, network in/out of
every interface but `lo`, load, each core) and keeps the last hour (`metrics.history`). While the
*Monitor* tab is open the app reads what's new every 5 s and stops when you leave it:

- tiles for CPU, memory, swap, load (also per core), disk and network, with meters (amber from 75 %,
  red from 90 %);
- CPU, memory and network charts over 5 min, 15 min or 1 hour, with a crosshair and one tooltip for
  every series.
  - Network shows received and sent in two colours, with a legend that also prints both current values.
  - The single-series charts need no legend.
  - The colours are CSS variables (`--series-1/2`), one validated pair per appearance against the glass
    surface. In light mode the orange is under 3:1, hence the printed values.
  - A light / dark switch repaints without a redraw.
- each core's use now, and the 15 busiest processes (`metrics.top`), each with *Stop* — SIGTERM through
  `proc.kill`, after a confirmation.

History starts when the session does (the bridge keeps it per connection), so a fresh connection shows
"Collecting the first samples" for a few seconds.

## Security behaviour (audit NET-4, NET-7)

- **Bridge approval:** credentials and the bridge token go only to an approved bridge origin. Signing in
  through an address that isn't approved, or has changed since it was approved, asks first. Declining
  opens no socket at all. Saving the address in *Bridge* settings approves it, and the default localhost
  bridge is approved on first use. The approved origin is sealed in `secrets.json` together with the
  token.
- **Names from the bridge:** names are validated before anything touches the vfs. `.`/`..`, separators
  and control characters are refused and counted. `/mnt/ssh/<name>` paths and *Save to Files*
  destinations are built with `pathPolicy.safeJoin`, so a malicious bridge can't write outside the
  mirror or the chosen folder.
- **Still open until phase 2:** the AES key protecting `secrets.json` is non-extractable but lives in
  origin-wide IndexedDB, so other same-origin code could still use it. The fix is a broker-held per-app
  secret store (`documentation/security/runtime-spec.md`, `secrets.*`).

## Testing

- **`testing/scripts/test-remote-machines.mjs`** (in `run-regressions.mjs`) runs the whole UI against
  `testing/scripts/lib/fake-ssh-bridge.mjs`, a fake bridge with machines held in memory, so no real
  machine is touched:
  - `web.test`: Linux, with files, LXD instances, processes and metrics;
  - `mac.test`: macOS, so no monitor and no LXD;
  - `down.test`: refuses the connection.

  The password is `secret`, and every host asks about its key the first time. Run the fake bridge on its
  own with `node testing/scripts/lib/fake-ssh-bridge.mjs 7199`.
- **`testing/scripts/test-remote-to-object-storage.mjs`**: copies from the fake machine into Object Storage
  (Files and this app), byte for byte, with the mirror left a placeholder.
- **`testing/scripts/remote-machines-e2e.mjs`** needs a real bridge and a reachable SSH machine (see
  its header). It writes and deletes files in that machine's `/tmp`.
- **Debug scripts:** `debug-remote-machines-baseline.mjs` (screenshots) and
  `debug-remote-machines-focus.mjs` (menu and dialog focus, and opening and closing shells quickly).
- `window.__remoteMachines` exposes the app state for tests.
