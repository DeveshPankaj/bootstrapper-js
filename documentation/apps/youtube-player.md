# YouTube Player

Watches YouTube links in the privacy-enhanced embed, keeps your own playlists, and downloads the
video that's playing (or just its audio) into Files or onto the computer. Command
`ui.youtube-player`, registry id `youtube-player` (3.0), category Media. It isn't a default app;
install it from App Manager.

## Watching

- **The page:** `main.html`, a first-party page in a `ui.iframe` window (glass, light and dark from
  `appearance$`), drawn with plain DOM (`h()`, inline SVG icons).
- **The player:** the `youtube-nocookie.com` embed in a sandboxed frame (audit NET-2), driven over
  its postMessage API (`enablejsapi`): play/pause, the end of a video (auto-advance), errors, and the
  title and video id of what it plays.
- **Links:** watch, youtu.be, shorts, live, embed, a bare video id, and `list=` playlists.
  `ui.youtube-player` takes a link as its argument, and its `urlPatterns` make it an "Open in YouTube
  Player" choice for YouTube links (Bookmarks).
- **Library:** Recently played (the last 20) and playlists (Add takes several links at once, Play all,
  shuffle, repeat, reorder, drag and drop, remove with Undo) in
  `~/.local/share/youtube-player/history.json` and `playlists.json`. Titles come from oEmbed and from
  the player. Both files are checked when read, since other apps can write them.

- **Layout:** the first button in the now-playing row hides the sidebar (saved as `hideSide` in
  `playlists.json`). Expand (the last button, or F) gives the video the whole window above the
  now-playing row, and Esc or the button goes back. The row stays visible: the embed is YouTube's
  frame, which passes no mouse moves out, so the controls couldn't fade and come back the way
  Media Player's do. Esc closes the download panel first.

## Downloading

yt-dlp runs in the browser, in Python compiled to WebAssembly ([Pyodide](https://pyodide.org)), and
[ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) joins video and audio and makes MP3s. The
only thing outside the browser is a small relay on the user's computer that passes requests to
YouTube's servers.

### Files

All in `docs/public/mount/opt/apps/youtube-player/`:

| File | What it is | Where it runs |
|---|---|---|
| `main.js` | Registers `ui.youtube-player`, and `youtube-player.downloads` (`callable: false`), which loads `downloads.js` once and returns it | the OS (registry file) |
| `main.html` | The page: the player, the library, the Download panel and the Downloads view | the window (registry file) |
| `downloads.js` | The engine manager, the relay pairing, look-ups and the list of downloads. No UI | the OS, module level (registry file) |
| `sandbox.js` | Runs YouTube's player code for yt-dlp's challenge solver | the OS (registry file) |
| `engine-worker.js` | The engine: Pyodide, the wheels, `engine.py`, ffmpeg.wasm, the job queue | a Worker, always from `/public/mount/…` |
| `engine.py` | yt-dlp's glue: a request handler, a challenge provider, look-ups and downloads | Python in that worker |
| `ytdl-proxy.mjs` | The relay (Node 18+, no dependencies) | the user's computer |

The registry's `files` are `main.js`, `main.html`, `downloads.js` and `sandbox.js`. The worker and
`engine.py` are always loaded from the site's static copy, never from the vfs (D1), so a deploy
updates the engine for every installed copy. The relay is offered as a download from its static copy.

`downloads.js` is loaded the first time a window needs it: when the Download panel or the Downloads
view opens, or when the page opens and downloads were used before (`relay.json` or `downloads.json`
exists). A player that never downloads pays nothing for it. Its state lives in `main.js`'s module, so
every window shares it, and a download carries on after its window closes.

### Why a relay

A page can't read YouTube's servers: they send no CORS headers. The relay is the narrowest piece
that fixes that. Everything else (finding the formats, YouTube's challenges, choosing, downloading,
joining) happens in the browser.

```
    downloads.js ──messages──▶ engine worker: Pyodide + yt-dlp + engine.py, ffmpeg.wasm
      ▲                              │ every HTTP request (wosFetch, Bearer code)
      │ 'jsc': YouTube's player code ▼
sandbox.js frame             ytdl-proxy.mjs on 127.0.0.1:7824 ──HTTPS──▶ YouTube's hosts only
(opaque, no network)
```

### The Download panel

The Download button (⬇, or the D key) in the now-playing row opens a panel for the video the player
is on. That's `state.nowVideo`, the id the player reports, so in a YouTube playlist it follows the
player from video to video. Until the player names one, Download stays off. The panel follows the
player while it's open: another video plays, and its options come up. Esc or a click elsewhere in the
window closes it.

**Not paired yet: setup.**
1. **Run the relay:** download `ytdl-proxy.mjs`, then run the command the panel shows,
   `node ytdl-proxy.mjs --origin <this site>`, so it accepts only this site.
2. **Paste the line it prints** (`http://127.0.0.1:7824#ytp_…`) and press Connect. The app checks it
   against `/v1/status` (name `wos-ytdl-proxy`, protocol 1) before saving it to
   `~/.local/share/youtube-player/relay.json`.

The browser needs WebAssembly JSPI (Chrome or Edge 137+). Without it the panel says so
(`data-status="no-jspi"`). From a public site such as GitHub Pages, Chrome may ask once whether the
site may reach devices on the local network (the relay on 127.0.0.1). The relay answers the Private
Network Access preflight.

**Paired: the playing video's options.**
- It looks the video up (`https://www.youtube.com/watch?v=<id>`), showing what the engine is doing
  while it starts. Look-ups are kept for 20 minutes, so reopening the panel is instant.
- One chip per height the video has (up to 8, 4K down to 144p), then Audio (m4a or the best audio) and
  MP3. A chip shows its size where YouTube gives it; a video's size includes its audio. The best height
  up to 1080p is picked.
- **Save to:** Files (`~/Videos/YouTube` by default; Change folder… opens the system file dialog, and
  the system's folders are refused) or This computer. Kept in `download-settings.json`.
- **Download.** Over 300 MB into Files asks first, inside the panel.
- Below it, this video's last five downloads, with their progress. While one runs, the Download button
  shows a progress ring.
- **Footer:** the relay (checked every 15 s while the panel is open; how to start it when it stops
  answering), the engine's state, All downloads, and Disconnect (forgets the pairing and stops the
  engine). A 401 (the relay was started with `--new-code`) forgets it too and goes back to setup.

### The Downloads view

Downloads in the sidebar (with "N downloading" while any run) lists every download, newest first,
with the video's thumbnail.
- While running: the part (video 1 of 2, then audio), percentage, speed and time left, then "Joining
  video and audio…" or "Making the MP3…". Cancel stops it.
- Done in Files: Open (the file's viewer; double-click the row too), Show in Files, Save to this
  computer, Remove from the list (never the file). A file moved or deleted since says so.
- Done on this computer: the browser's own download. The row keeps it in memory to save again until
  removed or the page reloads.
- Clear finished. Finished rows are kept in `~/.local/share/youtube-player/downloads.json` (the last
  100), checked when read.

**Sizes:** into Files, over 300 MB asks first and over 1 GB is refused, because the vfs keeps files in
memory as well as in IndexedDB. Any download over 2 GB is refused: the worker's WebAssembly memory
can't hold it. A file that can't be written to Files stays in the row to save to the computer.

### The engine

`downloads.js` keeps one engine worker for every window. It starts with the first look-up, and stops
5 minutes after its last job (Python holds about 100 MB, and the player may stay open for hours); the
next look-up starts it again, mostly from the HTTP cache.

- **Start** (`ensureReady`): checks for JSPI, then loads Pyodide 0.26.4 (Python 3.12, jsDelivr, SRI),
  its `ssl` package (yt-dlp imports it), then the yt-dlp and yt-dlp-ejs wheels from PyPI (pinned,
  SRI), unpacked into site-packages, then `engine.py` as module `wos_engine`. The first time that is
  about 12 MB of Python and 3 MB of yt-dlp; the browser caches them.
- **ffmpeg.wasm** (`@ffmpeg/core` 0.13.0, single thread, 35 MB, SRI) loads the first time a download
  needs it. The wasm's address reaches the UMD core through `mainScriptUrlOrBlob`'s hash.
- **One job at a time**, look-ups ahead of waiting downloads. Parts are downloaded into Pyodide's
  MEMFS, moved to ffmpeg's (and freed as they go), and the result is transferred to `downloads.js`.
- **Protocol:** `hello {protocol}` must match `ENGINE_PROTOCOL` in `downloads.js`, or the panel asks
  for an app update. Messages in: `init`, `proxy`, `info`, `download`, `cancel`, `jsc-result`; out:
  `hello`, `stage`, `ready`, `failed`, `progress`, `result`, `jsc`, `log`, `unpaired`.

#### How yt-dlp is adapted (`engine.py`)

- **Requests:** `WosProxyRH`, a yt-dlp request handler, sends each request through the worker's
  `wosFetch` (JSPI `run_sync`) to the relay. The body is read in chunks as it streams (`wosRead`).
  The relay never follows redirects, so the handler does (up to 10, with yt-dlp's method rules), and
  it keeps yt-dlp's cookies.
- **Challenges:** YouTube's stream addresses need its n/sig challenges solved by running the video's
  player JavaScript. `WosSandboxJCP`, a yt-dlp challenge provider built on the EJS scripts, hands the
  whole solver script to `downloads.js` (`wosSolve` → `jsc`). With a provider present, yt-dlp uses its
  `tv_samsung` and `visionos` clients.
- **Choices:** `v<height>` is `bv*+ba/b` sorted by `res:<height>`, then H.264 and AAC where YouTube has
  them at that height (QuickTime, iPhones and most TVs don't play VP9/AV1), then mp4/m4a. `audio` is
  `ba[ext=m4a]/ba`; `mp3` is the best audio, encoded with LAME (`-q:a 2`).
- **Joining:** `-c copy -movflags +faststart` into MP4, or MKV if MP4 can't hold the codecs.
- Live and upcoming streams, and playlists, are refused. Errors lose yt-dlp's bug-report boilerplate.

#### The solver sandbox (`sandbox.js`)

YouTube's player code runs only here, never in the OS's realm or in the engine worker.
- A hidden `<iframe sandbox="allow-scripts">` from srcdoc on the desktop document: an opaque origin,
  so no storage, cookies, service worker, `window.platform` or parent DOM.
- Its CSP is `default-src 'none'` (no fetch, XHR, WebSocket, beacon or image loads). It allows only its
  own nonce'd script, eval (the solver builds functions) and blob: workers.
- Each solve runs in a fresh Worker made from the frame's own blob URL, with a 60 s timeout that
  terminates it; a parent watchdog replaces a frame that stops answering. Only a string comes back.
- The in-frame code is a string, not a serialised function, because `execString`'s Babel may rewrite a
  function to use helpers the frame doesn't have.
- Same pattern as Distributed Compute's task sandbox (audit NET-1).

### The relay (`ytdl-proxy.mjs`)

```
node ytdl-proxy.mjs [--port N] [--origin URL]… [--state FILE] [--new-code] [--verbose]
```

- **Pairing:** prints `http://127.0.0.1:PORT#ytp_…`. The code and port are kept in
  `~/.wos-ytdl-proxy.json` (mode 0600), so a restart keeps them; `--new-code` makes a new code.
- **API:** `GET /v1/status`; `POST /v1/fetch` with `X-Target`, `X-Method` (GET, HEAD, POST) and
  `X-Headers` (base64url JSON pairs, repeats kept), the request body as the body. It answers 200 with
  `X-Upstream-Status`, `X-Upstream-Headers` and the body streamed. Its own refusals carry
  `X-Proxy-Error` (`auth`, `target`, `method`, `headers`, `busy`, `size`, `upstream`, `host`, `origin`).
- **Where requests may go:** HTTPS on port 443 to `youtube.com`, `youtu.be`, `youtube-nocookie.com`,
  `googlevideo.com`, `ytimg.com`, `ggpht.com`, `googleusercontent.com` and their subdomains, plus
  `youtubei.googleapis.com`. No IP addresses, user names or other ports, and DNS answers in private
  ranges are refused, so a name can't be pointed at the home network.
- **What passes:** redirects come back as they are (never followed). Hop-by-hop and `Proxy-*` request
  headers, a forged Host and the relay's own pairing code never go upstream. Compressed bodies are
  decoded; CSP and similar response headers are dropped.
- **Its own guard:** the Host header must be `127.0.0.1:PORT` or `localhost:PORT` (421 otherwise, so a
  DNS name pointed at 127.0.0.1 can't reach it), the Bearer code is compared in constant time, and
  `--origin` refuses other sites (403). At most 24 requests at once, 2 MB request bodies, 30 s timeouts.
- **Test hook:** `WOS_YTDL_PROXY_TEST_ORIGIN=http://127.0.0.1:PORT` allows that one plain-HTTP origin.

### Updating yt-dlp

YouTube changes often, and an old yt-dlp stops working.
1. `node scripts/pin-yt-dlp.mjs --write` pins the latest yt-dlp and the yt-dlp-ejs it requires in
   `engine-worker.js`, after checking each download against PyPI's SHA-256. It refuses a yt-dlp that
   needs a newer Python than Pyodide's.
2. Run `testing/scripts/test-youtube-player-downloads.mjs` and
   `testing/scripts/check-youtube-downloads-live.mjs --app`.
3. Deploy. The worker loads from the site, so there is no app update to publish.

### Rights

The setup panel and the relay's `help` both carry one line: download only videos you have the right to keep.

## Tests and tools

- **Player:** `testing/scripts/test-youtube-player.mjs` (link parsing, the embed, history, playlists,
  auto-advance, drag and drop, light/dark). YouTube is never contacted: the embed, oEmbed and
  thumbnails are routed to fakes.
- **Downloads:** `testing/scripts/test-youtube-player-downloads.mjs [base-url]` runs the real relay and
  engine against `testing/scripts/lib/fake-video-site.mjs`, through the player with a fake embed.
  - The site is a DASH manifest with separate H.264 video (360p, 180p) and AAC audio, made once with
    this computer's ffmpeg into `testing/.cache/fake-video-site/`. It also serves `/slow.mpd` (for
    cancel), `/gone.mpd` (404) and routes for the relay's checks.
  - The player's video ids are looked up on that site (`downloads.setTestSource`), which the engine
    accepts after `allowTestOrigin`.
  - It checks the relay's rules, then the app: setup, the playing video's qualities, downloads into
    Files checked with ffprobe, MP3, This computer, the panel following the player, cancel, a YouTube
    playlist, the Downloads view, the sandbox's isolation, the list after a reload and the relay going
    away.
  - It needs ffmpeg/ffprobe and the network for the CDNs. It never touches YouTube.
- **Live:** `testing/scripts/check-youtube-downloads-live.mjs [base-url] [video-id] [choice] [--app]`
  downloads a real video ("Me at the zoo" by default) through the relay and checks it with ffprobe:
  the engine alone, or through the player's Download panel with `--app`. It needs the network and
  depends on YouTube, so it isn't in the suite.
- **Debug:** `testing/scripts/debug-yt-engine.mjs [base-url] [choice]` drives the worker directly
  against the fake site and prints every message.
- **Test hooks:** `window.__youtubePlayerApp` in the page. `downloads` has `api()` (the module; its
  `test` has `allowTestOrigin(origin)`, `log()`, `solve(code, timeoutMs)`, `sandbox()`, `stopEngine()`
  and the pure helpers), `open()`, `close()`, `isOpen()`, `target()`, `setTestSource(videoId, url)` and
  `state()`. Selectors: `#dl-btn`, `#dl-sheet` (`data-view` setup / video / empty), `[data-choice]`,
  `[data-dest]`, `[data-action]`, `[data-download][data-state]`, `[data-status]`, `#nav-downloads`.
