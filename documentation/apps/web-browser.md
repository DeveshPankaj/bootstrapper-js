# Web Browser

**Source:** `docs/public/mount/opt/apps/web-browser/main.js` (registry app `web-browser`, command `ui.web-browser`)
**Tests:** `testing/scripts/test-web-browser.mjs` (two local sites, wos-proxy, the fake SSH bridge),
`debug-web-browser.mjs [os-port] [url] [light|dark]` (a real site through wos-proxy, a screenshot; not in the suite),
`debug-web-browser-requests.mjs [os-port] [url] [search]` (every request of a real site: through the proxy or direct),
`debug-web-browser-cookies.mjs [os-port]` (a site's own cookies), `debug-wos-proxy-sites.mjs` (raw requests, no browser),
`test-web-browser-files.mjs` (files of this OS; needs only the OS)

Any web site in a window, with tabs. A page can't frame most sites (X-Frame-Options, CSP `frame-ancestors`), and can't reach
a machine's network, so the browser opens each site through a **route**:

| Route | What fetches the site | Needs |
|---|---|---|
| This computer | wos-proxy's `/web` service | [wos-proxy](../features/wos-proxy.md) running and paired (the shared line) |
| A machine | that machine, over its SSH connection (the SSH bridge's `preview.open`) | Remote Machines open, the machine added (it connects when used) |
| Direct | nothing: the site framed as it is | only sites that allow framing |

The route is per tab (the button left of the address) and the last one picked is the default.

## How a site is shown

Both proxies use ts-playground's previews (`agent/preview.ts`, in the bridge, and in wos-proxy through it):

- Each site gets **its own origin**, `http://<id>.localhost:<port>` (a random 128-bit id; Chrome resolves `*.localhost` to
  this computer). It is never the OS's origin, so a page can't reach the OS, the vfs or other sites' data.
- Framing blockers are removed (X-Frame-Options, CSP `frame-ancestors` and its upgrade rules), the site's own absolute links
  and redirects are rewritten to that origin, and cookies become partitioned cookies of that origin.
- **Requests to other hosts go through the route too.**
  - wos-proxy gives every site a service worker, which sends the page's requests for other hosts (CDN scripts, fonts,
    images, `fetch` to an API) as `/__wos/f/<scheme>/<host>/…` on the site's own origin.
  - So no request is cross-origin and CORS never stops one. Nothing goes to the real server from the browser.
  - A site's first load shows a blank "Loading…" page for a moment while the worker is installed.
  - Those hosts' cookies are kept apart from the site's, and a public site can't reach this computer's network that way.
    Details: [wos-proxy.md](../features/wos-proxy.md).
- One site keeps one id (the app keeps `route|origin → id` in `sites.json` and reuses it while the proxy still knows it,
  checked with `configure`), so it keeps its cookies. Ids expire 12 hours after their last request.

**The page script.** wos-proxy puts one small script into every HTML page it serves at a site origin (both routes, when the
SSH bridge is wos-proxy's). The page's CSP lets it run by its hash. It only posts to the browser window (the page's parent)
and does nothing in other frames. It sends:

- `nav` (address, title, icon): the address bar, tab title and Back / Forward follow the page;
- `go` when the page leaves for another site: a link, a form, `location = …`. The Navigation API sees all of them, and
  without it only links are caught. The browser opens that site as a site of its own, in the same tab.
  - A POST form comes with its fields (`post: {enctype, fields}`, files included). The browser submits them to the new
    site's address in the frame (`postInto`, a hidden form in the window).
- `open` for `target=_blank`, ⌘/Ctrl/Shift-click and `window.open`: a new tab.

It also sends WebSockets to other hosts through wos-proxy (a service worker can't see them).

A page load **redirected to another site** (example.com → www.example.com) would leave the preview, so wos-proxy answers
it with a small page that sends `go` (replacing the entry). The SSH bridge on its own port (7090) adds no script: pages work,
but the address bar keeps the address that was opened.

**History.** The browser keeps each tab's entries itself. Back / Forward point the frame with `location.replace` (no entry in
the OS page's joint session history); the first load sets `src`.

**Frames.** Proxied: `sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads"` (same-origin is the
site's own `<id>.localhost`), `referrerpolicy="no-referrer"`. Direct: the same without downloads; a URL on the OS's own origin
gets an opaque sandbox (no `allow-same-origin`). No popups or top navigation anywhere.

## Files of this OS

The browser also shows files from the vfs: **Open with › Web Browser** (desktop, Files, Notepad) for `.html`, `.svg`,
images (`.png .jpg .jpeg .gif .webp .avif .bmp .ico`) and `.txt`, or a `/path` or `file:///path` typed in the address bar
(which also shows `.htm`, `.xhtml` and `.log`). It takes no file type's default: `.html` still opens in the sandboxed
viewer, images in Image Viewer. Types without a system default (`.htm`, `.xhtml`, `.json`, `.md`…) aren't offered: the
first app to declare one becomes its default (`getDefaultCommandForExtension`), and `.xhtml` is XML Viewer's.

- **Address:** `file:///<path>` (percent-encoded), in the tab's history like any page. Reload reads the file again.
- **Frame:** opaque, `sandbox="allow-scripts allow-forms allow-modals"`, never `allow-same-origin` (origin `null`: no
  storage, no `window.platform`, as any `.html` outside `/opt/apps`, D10). The page is a `srcdoc` this window builds.
- **Relative resources** are read here and put into the page: stylesheets (as `<style>`, their `url()`s too), scripts
  (inline), images, media, tracks, icons, inline `style` / `<style>` `url()`s. Only from the folder `ui.sandboxed-app`
  would let the page read (the file's own folder; nothing for a file in `/`, `/tmp`, `/mnt`, a bucket's root, the home
  folder or an ancestor of `~/.local/share`), never from a hidden folder or file in it. Limits: 20 MB a resource, 60 MB in
  all, 50 MB for the file. A module script's own imports, `fetch()` and other requests to relative addresses don't work.
- The page's own `<base>`, `meta refresh` and CSP `<meta>` are taken out (its inlined scripts and `data:` images would
  break under a CSP written for its folder). The OS's CSP still applies (the srcdoc inherits it).
- **Links** (a script put first in the page, `filePageScript`): `#id` scrolls; another file opens in the tab, a web link
  through the tab's route; `target=_blank`, a middle or ⌘ click and `window.open` open a tab. A GET form to a web page
  opens it with its fields; other forms go nowhere. Messages are `{wosFile: 1, type: go|open, href}`, taken only from a
  tab's own file frame.
- Images show centred on a checkerboard, text files as text. A folder, a missing file or another type shows a message
  with Show in Files / Open in Files.

## Through a machine

Remote Machines registers `remote-machines.web` (`callable: false`) from its page; `callCommand` returns:

| | |
|---|---|
| `alive()` | false once its window closed (the SSH connections live in that page) |
| `machines()` | `[{ id, name, address, status }]` |
| `open(machineId, url, options)` | connects the machine if needed (sign-in, host key and NET-7 rules unchanged), then `preview.open` → `{ id, url, target, path }` |
| `configure(machineId, id, options)`, `close(machineId, id)` | the preview's options, or closes it |
| `show(machineId)` | brings Remote Machines forward on that machine (to sign in) |

Sign-ins never leave Remote Machines; the browser gets only the site's address. Without Remote Machines open, the route
menu offers to open it.

## Window

- Tabs (⌥T new, ⌥W close, middle-click closes), Back, Forward, Reload (⌘R), the address (⌘L; an address, a host name, or a
  search on DuckDuckGo's HTML page), the route, site settings, Open in a browser tab (the real address, `noopener`).
- The start page: a search field, the routes with their state, pairing wos-proxy (the one-liner, the download, the line), and
  recent pages (Clear history).
- **Site settings** (per route and site, `settings.json`): rewrite links, remove the site's CSP, accept invalid TLS
  certificates, request headers. Applied with `configure`, then a reload.
- A link or file opened with `ui.web-browser` and a URL or path (`reuseWindow`) becomes a tab in the last used window.
- Files: `~/.local/share/web-browser/settings.json`, `sites.json`, `history.json` (200 pages). All of it is re-checked when
  read (other apps can write the vfs).

`window.__webBrowser` in the window's frame (tests): `tabs`, `active`, `frame(id)`, `open(url)`, `route(r)`, `sites()`, `wos()`.

## Limits

- Sites that check where they're embedded in script, or compare their own address (`location.hostname` is
  `<id>.localhost`; OAuth sign-ins) may not work through a route.
- Bot checks see a proxy. Google showed headless Chromium its "unusual traffic" page (2026-12-28). A test browser's
  `HeadlessChrome` user agent may be part of why; we don't try to get around such checks.
- Without the Navigation API, a form or `location = …` to another site still leaves the preview (and usually fails to frame).
- Sites that detect proxies or data-center addresses (some video and bank sites) behave as they would from that machine.
- Chrome may ask once whether this site may reach devices on the local network (the `*.localhost` frames, wos-proxy).
