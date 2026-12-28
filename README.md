# bootstrapper-js

A browser-based desktop environment ("web OS") built with TypeScript, React and
[BrowserFS](https://github.com/jvilk/BrowserFS). It boots a virtual file system in the
browser, exposes a window manager/desktop shell, and runs a set of bundled mini-apps as
isolated iframes/windows.

[preview](https://deveshpankaj.github.io/bootstrapper-js/)

![Desktop](docs/screenshots/desktop.png)

## Features

- **Virtual filesystem** – BrowserFS-backed `/`, `/tmp` and `/mnt`, persisted in the
  browser. Choose between an **IndexedDB** backend (default, GB-scale) or a
  **LocalStorage** backend (for older saved data) from Settings → Storage.
- **Object Storage** – an S3-style store for big files in the browser's origin private
  file system (OPFS), read from disk as it's used. Every bucket is also a folder,
  `/mnt/objects/<bucket>`; Settings → Storage shows its size and the browser's quota.
- **Desktop shell & window manager** – draggable/resizable app windows, a floating dock
  (several styles, set up in Settings → Dock) with pinned launchers and the open windows,
  desktop icons, and a right-click context menu.
- **Theming** – multiple window manager themes (Default, Dark, Light, Ocean, Sunset)
  plus fine-grained controls for title bar colors, window background, accent color,
  corner radius, blur and shadow.
- **File explorer** – macOS Finder-style UI with a favorites sidebar (Home, Mounted,
  Root), breadcrumb navigation, icon grid, thumbnails, and the ability to mount a local
  folder from your computer.
- **Terminal** – tabbed xterm.js terminal with a small shell (history navigation,
  async commands like `sleep`, `ls`, `echo`, etc.).
- **Task manager** – the open windows and the systemd services, with a details pane
  (show, end or force quit a window; start, stop or restart a service and read its log)
  and a live Performance view.
- **Settings app** – pages for the wallpaper, window manager, dock, widgets, storage,
  keyboard shortcuts, services, startup apps, the context menu and more.
- **One helper script for every app** – `wos-proxy.mjs` (Node.js 20) does on your computer what
  the apps can't do from a web page: YouTube downloads, the Claude bridge, ESP Workbench's Wi-Fi
  relay, the SSH bridge and the Web Browser's proxy, on one port with one pairing code: paste its line into one app and the
  others are paired too. Download it, or run it with one command on macOS and Linux:
  `curl -fsSL https://SITE/public/run.sh | bash -s -- https://SITE wos-proxy`.
  Each app's own script is still offered.
- **Desktop widgets** – a widgets panel (clock, public IP, etc.) defined in
  `/etc/widgets/`.

## Apps

- **File explorer** – browse, create and delete files/folders in the virtual file system,
  and mount a local folder from your computer (see below).
- **Terminal (xterm.js)** – tabbed terminal with a built-in shell.
- **Notepad** – a VS Code–style editor (CodeMirror based): folders as workspaces, tabs, Quick Open,
  Find in Files. Opening another file uses the Notepad window you were working in.
- **Markdown viewer** – renders `.md` files (install it from App Manager).
- **Task Manager** – view and kill running app processes.
- **XML Viewer** – an XML file's tree beside its source, with well-formedness problems, Format and Minify.
- **Webamp** – Winamp-style music player; plays audio files from Files (Open with, drag and drop).
- **Remote Machines** – machines reached over SSH through a bridge on your computer: saved
  connections, terminals on the machine or inside its LXD containers, and a file browser that copies
  to and from the virtual FS (see `documentation/apps/remote-machines.md`). It offers the bridge
  (`bridge.mjs`, one file for Node.js 20+) for download on first use.
- **Web Browser** – any web site in a window, with tabs: fetched by wos-proxy on your computer or by one
  of your machines in Remote Machines (so sites that refuse to be framed work too), each at an address of its
  own so it can't reach the OS (see `documentation/apps/web-browser.md`).
- **TOTP Authenticator** – two-factor codes, kept in a passphrase-encrypted vault that locks itself when idle.
- **Neural Network Builder** – build a network on a canvas from neurons, conv neurons and formulas, give
  each edge its own learnable function, train it, and plot what any node outputs. Networks can loop
  (with gates that decide when to stop), small transformers learn text and write it, and data comes
  from built-in sets, Keras datasets (MNIST, Fashion-MNIST, California housing) or your own CSV,
  Excel, NumPy, text and image files (install it from App Manager; see
  `documentation/apps/nn-builder.md`). Other apps can make, train and use its networks through the
  `nn.api` command, and open them in the builder while they run (see `documentation/api/nn.md`).
- **Agent Arcade** – Paddle, Worm and Racer, each played by an agent that starts knowing nothing and
  learns from its rewards. Its brain opens live in Neural Network Builder, where changing the network
  changes how it goes on learning (needs Neural Network Builder; see `documentation/apps/agent-arcade.md`).
- **Second Guess** – a neon arena shooter against a boss that learns how you move while you play and
  fires where it thinks you're going, so you win by staying unpredictable. With Neural Network Builder
  its guesses come from a network you can open while you play; without it, it guesses in straight lines.
  Or let the Pilot fly: a second network that learns to play by itself, at up to about 90 seconds of
  play a second, while the Oracle learns the Pilot (see `documentation/apps/second-guess.md`).
- **ESP Workbench** – ESP32 boards over USB, in Chrome or Edge: identify the chip, install MicroPython
  in one click or write your own firmware files and ESP-IDF builds, back up and erase the flash, a
  serial console, and the board's MicroPython files beside a project folder (sync, run, stop). Radio
  shows a spectrum and waterfall from an ESP32 running ESP-SDR or an RTL-SDR dongle and decodes
  Bluetooth LE adverts, ADS-B aircraft and 433 MHz remotes into a Wireshark-style packet list with
  display filters and pcapng files (install it from App Manager; see `documentation/apps/esp-workbench.md`).
- **ANOVA** – analysis of variance for research papers: open a CSV, Excel or ODS file (or paste a
  table), pick one-way, two-way or repeated measures, and get a report with APA results, tables,
  charts, assumption checks, post hoc tests, every formula with your numbers, and a citation of the
  data with its SHA-256. Save it as HTML or Markdown, or print it to PDF. Results match R's (install it
  from App Manager; see `documentation/apps/anova.md`).
- **YouTube Player** – watch YouTube links and build your own playlists (or import one from a YouTube
  playlist link), and download what's playing, or a whole playlist at once:
  Download under the video offers its qualities (up to 4K, audio only, or MP3), and the file lands in
  Object Storage (`/mnt/objects/youtube/videos`; `~/YouTube/Videos` in a browser without it) or on your
  computer. A downloaded video then plays from its file, and from YouTube if the file won't play.
  yt-dlp and ffmpeg run in the browser (Pyodide, ffmpeg.wasm; Chrome or Edge 137+); a tiny relay on
  your computer (`ytdl-proxy.mjs`, Node.js 18+) passes the requests to YouTube's servers and nowhere
  else (install it from App Manager; see `documentation/apps/youtube-player.md`).
- **FS / WebRTC tools** – small utility apps under `/opt/apps`.

## Development

```sh
pnpm install
pnpm start         # webpack dev server
pnpm start:https   # webpack dev server over HTTPS (needed for some browser APIs)
pnpm build:dev     # build bundles into ./docs
```

## File explorer

The file explorer has a left navigation sidebar with quick shortcuts to **Home**
(`/home/user1`), **Mounted** (`/mnt`) and **Root** (`/`).

![Files](docs/screenshots/files.png)

### Mounting a local folder

The file explorer can import a folder from your local machine into the virtual file
system using the browser's File System Access API. Click the "mount local folder" icon
(folder-upload icon) in the header and pick a directory — its contents will be copied
recursively into `/mnt/<folder name>` in the virtual file system, and the explorer will
navigate there automatically. This requires a browser that supports
`window.showDirectoryPicker` (e.g. Chrome/Edge) and a secure context (HTTPS or
localhost).

## Terminal

A tabbed terminal app (xterm.js) with a small built-in shell — supports multiple tabs,
command history (up/down arrow), and async commands.

![Terminal](docs/screenshots/terminal.png)

## Window manager themes

Settings → Window Manager lets you pick a preset theme or fine-tune colors, corner
radius, blur and shadow — changes apply live to existing and new windows.

![Window manager themes](docs/screenshots/window-manager.png)

## Task manager

The Task Manager app lists systemd (PID 1), every open window and the systemd services,
sortable, searchable, flat or as a tree. Select a row for its details: show, end or force
quit a window; start, stop or restart a service, choose whether it starts at boot, and
read its log. The Performance tab charts memory, responsiveness and frame rate over the
last minute and shows storage use.

![Task manager](docs/screenshots/task-manager.png)

## Storage backend

Settings → Storage lets you switch the virtual filesystem between an IndexedDB backend
(default, large quota) and a LocalStorage backend (small quota, useful for accessing
data saved by older versions of this app). Switching reloads the desktop.

![Storage settings](docs/screenshots/storage-settings.png)
