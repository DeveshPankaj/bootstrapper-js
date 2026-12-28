# YouTube Player

Watches YouTube links in the privacy-enhanced embed, keeps your own playlists (or ones imported from
YouTube), and downloads the video that's playing (or just its audio), or a whole playlist, into Files or
onto the computer. A video that was downloaded plays from its file. Command `ui.youtube-player`,
registry id `youtube-player` (3.3), category Media.
It isn't a default app; install it from App Manager.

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

- **Importing a YouTube playlist** (3.3): the link button next to + in the sidebar takes a playlist link
  (`list=…`, also a watch link with one, or a bare `PL…` id). Add with a playlist link puts its videos
  into the playlist on screen.
  - **How:** a page can't read YouTube's playlist pages (no CORS), but YouTube's player tells the page
    that embeds it which videos a playlist has (`info.playlist` in its `initialDelivery` message,
    measured with `testing/scripts/probe-yt-embed-playlist.mjs`). `readYouTubePlaylist` loads the nocookie
    embed of the list off screen (`.list-reader`, `autoplay=0`, `mute=1`), says "listening", takes the
    ids and removes the frame. Nothing plays. The playlist's name comes from oEmbed.
  - **Limits:** the player lists at most the first 200 videos, and the message says so. A private or
    missing playlist gives error 150 and no list: "Couldn't read that playlist: it's private, empty or
    doesn't exist."
  - **The new playlist** is named after the YouTube one and remembers it (`source` in `playlists.json`).
    Importing it again, or the header's Update from YouTube (refresh), adds only the videos it doesn't
    have yet; nothing is removed.

- **Downloaded videos play from their file** (3.2). `load()` asks `downloads.js` for the video's copy
  (`localCopy(videoId, { skip, canPlay })`):
  - Which copy: a finished download of that video id whose file is still there, of a type the browser
    plays (`canPlayType`), video before audio, then the higher quality, then the newest.
  - How: it plays in the window's own `<video id="local-video">` from `fs.openAsBlob`, so a file in
    Object Storage is read from disk. YouTube's frame goes to `about:blank`. An audio copy shows the
    video's thumbnail behind the controls.
  - The now-playing row says "From your download · 360p". Play/Pause, Space, auto-advance at the end
    and the playlist buttons work as with the embed.
  - **The Downloaded button** (`#src-btn`, `aria-pressed`, shown only when the video has a copy)
    switches between the download and YouTube's player, from the same moment: the embed's `start`
    parameter one way, and YouTube's reported `currentTime` the other.
  - **Fallback:** a copy that won't open or play (a media `error`, or `openAsBlob` failing) hands over
    to YouTube's player, from where it was, with "Couldn't play your download (…), so it plays from
    YouTube." The window doesn't offer that file again.
  - A YouTube playlist link (`list=`) always plays in YouTube's player: its videos change inside the
    embed.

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
sandbox.js frame             wos-proxy 127.0.0.1:7820/ytdl ──HTTPS──▶ YouTube's hosts only
(opaque, no network)         (or ytdl-proxy.mjs on 127.0.0.1:7824)
```

### The Download panel

The Download button (⬇, or the D key) in the now-playing row opens a panel for the video the player
is on. That's `state.nowVideo`, the id the player reports, so in a YouTube playlist it follows the
player from video to video. Until the player names one, Download stays off. The panel follows the
player while it's open: another video plays, and its options come up. Esc or a click elsewhere in the
window closes it.

**Not paired yet: setup.**
1. **Run the relay:** it's in [wos-proxy](../features/wos-proxy.md), the helper for every app (Node.js 20).
   On macOS or Linux, the one-liner the panel shows,
   `curl -fsSL <site>/public/run.sh | bash -s -- <site> wos-proxy`, fetches it and runs it (see
   [run.sh](../features/run-tools.md)). Or download `wos-proxy.mjs` and run
   `node wos-proxy.mjs --origin <this site>`. A note under it offers the relay alone, `ytdl-proxy.mjs`
   (Node.js 18, `node ytdl-proxy.mjs --origin <this site>`, port 7824). Either way it accepts only this site.
2. **Paste the line it prints** and press Connect: wos-proxy's `http://127.0.0.1:7820#wos_…` (the app uses
   its `/ytdl` path), or the relay's own `http://127.0.0.1:7824#ytp_…`. The app checks it against
   `/v1/status` (name `wos-ytdl-proxy`, protocol 1) before saving it to
   `~/.local/share/youtube-player/relay.json`. A wos line also goes to the shared
   `~/.config/wos-proxy/pairing.json`, so the other apps are paired too.

**Already paired elsewhere:** with no `relay.json` at all, the app uses that shared line (pasted into Claude,
ESP Workbench or Remote Machines) without asking. Disconnect writes `relay.json` as `{off: true}`, so it doesn't
come back by itself.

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
- **Save to:** Files or This computer, kept in `download-settings.json`.
  - **The default folder** is `/mnt/objects/youtube/videos`: the `youtube` bucket in Object Storage,
    made by the first download.
  - A browser without Object Storage (no OPFS) uses `~/YouTube/Videos`.
  - Change folder… opens the system file dialog. The system's folders and the top of `/mnt/objects`
    (only buckets live there) are refused (`folderProblem`).
  - The folder is saved only when it isn't the default, so the default can follow the browser. A saved
    `~/Videos/YouTube` (3.1's default, which was saved with every change) reads as the default.
- **Download.** Over 300 MB into a folder outside Object Storage asks first, inside the panel.
- Below it, this video's last five downloads, with their progress. While one runs, the Download button
  shows a progress ring.
- **Footer:** the relay (checked every 15 s while the panel is open; how to start it when it stops
  answering), the engine's state, All downloads, and Disconnect (forgets the pairing and stops the
  engine). A 401 (the relay was started with `--new-code`) forgets it too and goes back to setup.

### Download all (a whole playlist)

A playlist's header has Download all. It opens the same panel in playlist mode (`data-view="batch"`):
- **Quality:** one choice for every video, Up to 1080p / 720p / 480p, Audio or MP3. Each video gets
  the nearest it offers (`pickChoice` in `downloads.js`): the tallest video at or under that height,
  else its smallest one.
- **Save to:** the same Files folder or This computer as single downloads. A folder outside Object
  Storage gets a warning instead of the per-video question (a playlist fills memory fast; videos over
  1 GB aren't saved there). This computer means one browser download per video.
- **Skip videos already downloaded** (on by default): a finished copy of the same kind (video, or
  audio for Audio and MP3) whose file is still there. The panel counts them.
- **How it runs** (`startMany`): every video gets a row at once ("Waiting…"). Then one at a time:
  "Looking up the qualities…", the pick, the download, the save. A video that can't be read fails on
  its own row and the next goes on. Cancel on a row that hasn't reached the engine just marks it
  cancelled. The panel shows how many of the playlist's videos are on their way, with Cancel.
- The Downloads view has **Cancel all** while anything runs or waits. Finished rows are kept up to 500,
  so a downloaded playlist's videos still play from their files.

### The Downloads view

Downloads in the sidebar (with "N downloading" while any run) lists every download, newest first,
with the video's thumbnail.
- While running: the part (video 1 of 2, then audio), percentage, speed and time left, then "Joining
  video and audio…" or "Making the MP3…", then "Saving…" while a file goes into Object Storage. Cancel
  stops it.
- Done in Files: Open (the file's viewer; double-click the row too), Show in Files, Save to this
  computer, Remove from the list (never the file). A file moved or deleted since says so.
- Done on this computer: the browser's own download. The row keeps it in memory to save again until
  removed or the page reloads.
- Clear finished. Finished rows are kept in `~/.local/share/youtube-player/downloads.json` (the last
  500, 100 before 3.3), checked when read.

**Saving:** into Object Storage with `putObject` (written straight to disk; the bucket is made if it
isn't there; `ifNoneMatch: '*'`, so a name taken meanwhile gets the next "(2)"), anywhere else with
`writeFileSync`.

**Sizes:** a folder outside Object Storage asks first over 300 MB and refuses over 1 GB, because the vfs
keeps files in memory as well as in IndexedDB. Object Storage reads its files from disk, so it has
neither limit. Any download over 2 GB is refused: the worker's WebAssembly memory can't hold it. A file
that can't be saved stays in the row to save to the computer.

### The engine

`downloads.js` keeps one engine worker for every window. It starts with the first look-up, and stops
5 minutes after its last job (Python holds about 100 MB, and the player may stay open for hours); the
next look-up starts it again, mostly from the HTTP cache.

- **Start** (`ensureReady`): checks for JSPI, then loads Pyodide 0.26.4 (Python 3.12, jsDelivr, SRI),
  its `ssl` package (yt-dlp imports it), then the yt-dlp and yt-dlp-ejs wheels, unpacked into
  site-packages, then `engine.py` as module `wos_engine`. The first time that is about 12 MB of Python
  and 3 MB of yt-dlp; the browser caches them.
- **The wheels** (`WHEELS`, pinned with SRI) come from the site, which serves them from
  `docs/public/vendor/<name>/<version>/`. PyPI's file server can be very slow (30 to 70 KB/s measured,
  and a download that stalled after 16 KB), so its copy is only the fallback (`pypi`): when the site's
  fails, the engine logs a warning and the panel shows "Getting yt-dlp … from PyPI". Both copies are
  checked against the same SHA-256.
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
   - It puts both wheels in `docs/public/vendor/<name>/<version>/`, each with its license files as
     `LICENSE.txt`, and removes the versions that were there.
   - A download that gets nothing for 30 s starts again, up to 3 times.
   - With a version (`node scripts/pin-yt-dlp.mjs 2026.12.12 --write`) it pins that one.
2. Run `npx vitest run testing/unit/youtube-engine-wheels.test.ts`,
   `testing/scripts/test-youtube-player-downloads.mjs` and
   `testing/scripts/check-youtube-downloads-live.mjs --app`.
3. Deploy, with the new wheels. The worker loads from the site, so there is no app update to publish. A
   browser still holding the old worker gets the old version from PyPI, since its folder is gone.

### Rights

The setup panel and the relay's `help` both carry one line: download only videos you have the right to keep.

## Tests and tools

- **Player:** `testing/scripts/test-youtube-player.mjs` (link parsing, the embed, history, playlists,
  auto-advance, drag and drop, importing a YouTube playlist, light/dark). YouTube is never contacted:
  the embed, oEmbed and thumbnails are routed to fakes. The fake embed lists videos for `list=PLimp…`
  and answers error 150 for `list=PLgone…`.
- **Playlist probe:** `testing/scripts/probe-yt-embed-playlist.mjs [listId] [--headed]` asks the real
  embed what it reports for a playlist, and oEmbed for its name (contacts YouTube; not in the suite).
- **Downloads:** `testing/scripts/test-youtube-player-downloads.mjs [base-url]` runs the real relay and
  engine against `testing/scripts/lib/fake-video-site.mjs`, through the player with a fake embed.
  - The site is a DASH manifest with separate H.264 video (360p, 180p) and AAC audio, made once with
    this computer's ffmpeg into `testing/.cache/fake-video-site/`. It also serves `/slow.mpd` (for
    cancel), `/gone.mpd` (404) and routes for the relay's checks.
  - The player's video ids are looked up on that site (`downloads.setTestSource`), which the engine
    accepts after `allowTestOrigin`.
  - It checks the relay's rules, then the app: setup, the playing video's qualities, the download
    folder's rules, downloads into Object Storage checked with ffprobe, MP3 into a home folder, This
    computer, the panel following the player, cancel, a YouTube playlist, the Downloads view, the
    sandbox's isolation, the list after a reload and the relay going away.
  - Download all: the nearest quality, the skip count, one job at a time (counted on every downloads
    event), a failing video not stopping the rest, and Cancel all on rows still waiting.
  - Playing downloads: the copy plays in the window, with Play/Pause, the Downloaded button both ways
    and the end of the video (alone, and in a playlist). A broken copy falls back to YouTube with the
    message, and a missing one isn't offered. A second context without OPFS gets `~/YouTube/Videos`.
    Chromium is launched with `--autoplay-policy=no-user-gesture-required`.
  - Playwright's Chromium plays H.264/AAC (checked 2026-12-27 with `probe-media-canplay.mjs`), so the
    downloaded MP4 itself is played.
  - It checks that the wheels come from the site and never from PyPI, and that a failing site copy
    falls back to PyPI's (stood in for with the vendored bytes).
  - It needs ffmpeg/ffprobe and the network for the CDNs. It never touches YouTube or PyPI.
- **Wheels:** `testing/unit/youtube-engine-wheels.test.ts` (vitest) checks that every pinned wheel is in
  `docs/public/vendor` with the pinned size and SHA-256 and a `LICENSE.txt`, and that no other version
  is there.
- **Live:** `testing/scripts/check-youtube-downloads-live.mjs [base-url] [video-id] [choice] [--app]`
  downloads a real video ("Me at the zoo" by default) through the relay and checks it with ffprobe:
  the engine alone, or through the player's Download panel with `--app`. It needs the network and
  depends on YouTube, so it isn't in the suite.
- **Debug:** `testing/scripts/debug-yt-engine.mjs [base-url] [choice]` drives the worker directly
  against the fake site and prints every message.
- **Test hooks:** `window.__youtubePlayerApp` in the page.
  - `player()` tells what plays the video: `source` ('youtube' or 'local'), `copy`, `frame`, `src`,
    `paused`, `time`, `error`.
  - `downloads` has `api()` (the module), `open()`, `close()`, `isOpen()`, `target()`,
    `setTestSource(videoId, url)` and `state()`.
  - The module's `test` has `allowTestOrigin(origin)`, `log()`, `solve(code, timeoutMs)`, `sandbox()`,
    `stopEngine()`, `addDownload(row)` (a finished download, checked like a saved row) and the pure
    helpers.
  - Selectors: `#dl-btn`, `#src-btn`, `#local-video`, `#dl-sheet` (`data-view` setup / video / empty),
    `[data-choice]`, `[data-dest]`, `[data-action]`, `[data-download][data-state]`, `[data-status]`,
    `#nav-downloads`.
- **Media:** `testing/scripts/probe-media-canplay.mjs [file …]` prints what Playwright's Chromium says it
  plays and whether it really plays the fake site's media.
