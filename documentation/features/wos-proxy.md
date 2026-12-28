# wos-proxy: one helper, one port, one pairing code

**Built file:** `docs/public/downloads/wos-proxy/wos-proxy.mjs` (+ `manifest.json`), served at `/public/downloads/wos-proxy/`
**Source:** `scripts/wos-proxy/main.mjs` (the server and command line), joined with the apps' own scripts by `scripts/build-wos-proxy.mjs`
**Tests:** `testing/scripts/test-wos-proxy.mjs` (the script), `test-wos-proxy-apps.mjs` (pairing once for every app, in the OS),
`test-claude-bridge.mjs --wos-proxy`, `test-run-launcher.mjs`

Five apps need a Node.js script on the user's computer, for what a web page can't do by itself. wos-proxy is all of them in
one file and one server: run it once, paste its line into any one of the apps, and the others are paired too.

```sh
curl -fsSL https://SITE/public/run.sh | bash -s -- https://SITE wos-proxy   # macOS, Linux
node wos-proxy.mjs --origin https://SITE                                    # after downloading it
```

It prints one line to paste:

```
wos-proxy.mjs 2.0.0 on http://127.0.0.1:7820. Ctrl-C stops it.
Pages from: https://SITE

Paste this line into any of these apps (one pairing for all of them):

  http://127.0.0.1:7820#wos_…
```

## The services

One HTTP server on 127.0.0.1:7820 (only 127.0.0.1, no `--host`). Each service is the app's own script, mounted under a path;
`main.mjs` strips the path before handing the request on.

| Path | App | Script | What it does | How the code is checked |
|---|---|---|---|---|
| `/ytdl` | YouTube Player | `ytdl-proxy.mjs` (`createHandler`) | Passes yt-dlp's requests to YouTube's servers only | `Authorization: Bearer wos_…` |
| `/claude` | Claude | `claude-bridge.mjs` (`createBridge`) | An AI agent on this computer answers the app | `Authorization: Bearer wos_…` |
| `/relay` | ESP Workbench | `webrepl-relay.mjs` (`createRelay`) | WebSocket to boards on the local network (WebREPL): `ws://127.0.0.1:7820/relay/HOST:PORT?key=wos_…` | `?key=` (a page's WebSocket can't send headers) |
| `/ssh` | Remote Machines | `bridge.mjs` cut at `//#region bridge/main.ts` (`createSshBridge`) | SSH to the user's machines | the bridge's own token (`bridgeToken` in the login message) |
| `/web` | Web Browser | the bridge's `Previews` (ts-playground's `agent/preview.ts`), without SSH | Opens any site from this computer: `POST /open {url, options}` → `{id, url, target, path}`, `/configure {id, options}`, `/close {id}` | `Authorization: Bearer wos_…` |

wos-proxy's own paths: `/` (a line of text) and `/status` (Bearer; `{name: 'wos-proxy', version, protocol: 1, services}`).
Every path checks Host (`127.0.0.1:PORT` or `localhost:PORT`, else 421) and, with `--origin`, the page's origin (403), and
answers CORS and Private Network Access preflights.

**Sites** (the Web Browser's pages): `http://<32 hex>.localhost:PORT` is a site opened through `/web`, or through a machine
by the SSH bridge's `preview.open`; the same server serves both (`siteFor` in `main.mjs`), before the path routes and
without the origin check (the id is the capability). A request for a site id that neither knows gets the bridge's refusal.
- Each site is its own origin, with framing blockers removed and links, redirects and cookies rewritten
  ([web-browser.md](../apps/web-browser.md)). `/web/open` refuses wos-proxy itself (its port on any loopback or `*.localhost`
  name).
- `navResponse` puts the browser's page script (`navPage`, sent as `NAV_SCRIPT`) after `<head>` of every successful,
  unencoded HTML **page load** (up to 20 MB; HTML a page fetches is left alone), and adds its hash to the page's CSP
  (`script-src-elem`, else `script-src`, else `default-src`; not when that directive allows `'unsafe-inline'` without hashes
  or nonces, which already lets it run).
- **Every request through the proxy** (`siteRequest` / `siteUpgrade`):
  - **Service worker:** each site gets one, `/__wos/sw.js` (`swMain`; `Service-Worker-Allowed: /`). It turns the page's
    requests for other hosts (fetch, XHR, scripts, styles, images, fonts) into `/__wos/f/<scheme>/<host>/<path>` on the
    site's own origin. The page never makes a cross-origin request, so CORS never stops one.
    - The site's own requests and page loads don't go through the worker. In a frame of another site, the worker's
      requests use a cookie jar of their own, apart from the page's, so the site's own cookies must come and go with the page.
  - **First load:** a site's first page load (no `__wos_sw` / `__wos_nosw` / `__wos_boot` cookie) gets `BOOT_PAGE`. It
    registers the worker, sets `__wos_sw` (or `__wos_nosw` if the browser won't run one) and loads the page again.
    `__wos_*` cookies never reach the site.
  - **`/__wos/f/…`:** goes to that host through the same route. A ticket per host is opened on the same `Previews` with the
    parent's dialer (through a machine: the same machine), `rewrite: false`.
    - `Previews.prototype.open` / `configure` / `close` are wrapped to record every ticket (`tickets`). Nothing in
      ts-playground changed.
    - The request says Origin = the page's real origin and Referer = its origin.
    - The worker's marks (`x-wos-sw` = the request's destination, `x-wos-mode`) become `Sec-Fetch-Dest` / `-Mode` / `-Site`.
    - Redirects stay inside `/__wos/f/`.
    - Cookies: the host's are renamed `__wos_<10 hex of sha256(origin)>_<name>` with `Path=/__wos/f/<scheme>/<host>/…`, and
      only those go back to it (renamed back). The site's own cookies never reach other hosts.
  - **Private hosts:** a public site can't reach private ones. When the site's host is public, a `/__wos/f/` host that is
    loopback, private, link-local, CGNAT, `.local` / `.localhost` / `.internal` / `.lan` / `.home.arpa` or a single label
    gets 403 (`isPrivateHost`).
    - From this computer the name is also looked up (DNS) first. A name that changes its answer later (DNS rebinding) is
      not caught.
    - A site that is itself private (a dev server) may reach private hosts.
  - **The page script:**
    - catches leaving the site through the Navigation API (`navigate`: links, GET and POST forms, `location = …`) and sends
      `go`;
    - sends WebSockets (and beacons) to `ws://<site>/__wos/f/ws|wss/…`;
    - without a worker, routes fetch, XHR and EventSource the same way;
    - installs the worker again if it's gone.
- A page load (`Sec-Fetch-Dest: iframe` or `document`) redirected to another site gets a small page instead that asks the
  browser to open that site (`go`, replacing the entry), so the frame never leaves the preview.

**State:** `~/.wos-proxy.json` (`--state`, env `WOS_PROXY_STATE`), mode 0600: `{port, token}`. The token is `wos_` + 18 random
bytes in base64url. The next run uses the same port and code, so the apps stay paired. `--new-code` makes a new one.

## Pairing once for every app

Each app accepts the wos line where it took its own, and keeps it in one shared vfs file,
`/home/user1/.config/wos-proxy/pairing.json` (`{url: 'http://127.0.0.1:PORT', token}`). Every app has the same small copy of
`parseWosLine` / `readWosPairing(fs)` / `saveWosPairing(fs, p)`.

| App | Takes the line in | With no pairing of its own, it… |
|---|---|---|
| YouTube Player | the Download panel's pairing field | uses the shared one (`getProxy()`); `relay.json` gets `{url: …/ytdl, token}`. Unpairing writes `{off: true}`, so the shared line isn't picked up again |
| Claude | Bridge tab (`bridge-line`) | prefills the Bridge tab with the shared line; `bridge.json` gets `{url: …/claude, token}` |
| ESP Workbench | Wi-Fi… form, relay hint (`data-field="wos-line"`, HTTPS pages) | prefills the field; connecting uses `/relay` with `?key=` |
| Remote Machines | first screen when no bridge answers (`wos-line`), or Bridge Settings' address | tries `/ssh/health` through the shared line first; pasting saves `bridgeUrl = …/ssh` |
| Web Browser | start page and the route's problem screen (`wos-line`) | reads the shared file every time (it keeps no copy) |

**A new code reaches every app:** an app whose own saved pairing is a wos one uses the shared file's code instead (every paste
writes it, so it's the newest). After `--new-code`, pasting the new line into any one app is enough again.

Remote Machines (NET-7) asks before a sign-in goes to a bridge origin the user didn't set. Pasting the wos line is the user
setting it, so `pairWithWos` approves that origin. A bridge found only through the shared file (any app can write the vfs)
gets that question once, at the first sign-in.

The apps still take their old lines (`#ytp_…`, `#wcb_…`, `ws://127.0.0.1:8267`, `http://localhost:7090`) for the single scripts.

## Command line

```
node wos-proxy.mjs [serve] [options]   the server (the default)
node wos-proxy.mjs claude <command>    the Claude bridge's commands: next, reply, show, tools, agent, start, status, stop
node wos-proxy.mjs help | version
```

- `--origin URL` (repeatable): pages from this site only. Without it, any site with the line; the SSH bridge then takes
  localhost pages only (a site on the web needs `--origin`).
- `--port N` (default 7820, or the last one), `--state FILE`, `--only LIST` / `--skip LIST` (`ytdl,claude,relay,ssh,web`),
  `--new-code`, `--verbose` (each YouTube request). Hidden: `--relay-allow-loopback` (tests' fake board).
- A port in use: "Port N is in use. Is wos-proxy already running? …", exit 1.
- Log lines name their service: `[01:02:03] claude: r1 answered`, `[…] relay: …`, `[…] ssh: …`, `[…] web: browsing https://…`.

**Claude's commands** run `claude-bridge.mjs`'s `main(rest, embed)` with `{base: '/claude', state, port}`, so they
talk to `/claude` with the shared code.
- **Nothing runs in the background.** wos-proxy runs only in a terminal the user opened, until Ctrl+C. None of the
  scripts starts a detached process: the auto-started copy used to outlive the agent, with nobody left to stop it.
- `claude next` with no wos-proxy running starts nothing. It prints the line to run in a terminal (`node wos-proxy.mjs`,
  plus `--port` / `--origin` if they were given) and the agent's instructions, then waits for it until its timeout (exit 3).
  Once the user starts it, the waiting `next` gets the message.
- `claude start` refuses and names that line. `claude stop` leaves wos-proxy running for the other apps, and says so.

## How the file is built

`scripts/build-wos-proxy.mjs` is a small bundler for these files only. The webpack build runs it first (`ManifestHashesPlugin`),
and `--check` says whether the file is up to date. The manifest has `{name, version, node, size, sha256, port, services}`.

- Every module becomes `const __wos_x = await (async () => { …; return { exports }; })();`, so their top-level names never meet.
- `import … from 'node:x'` lines become one shared `import * as __wos_node_x`, destructured in each module. Only single-line
  `node:` imports and `export const/function/class` (and `export { … }`) are understood. Anything else fails the build.
- `globalThis.__WOS_PROXY__ = true` comes first, so no script starts its own command line (the check is also false when a test
  imports one).
- The SSH bridge is Remote Machines' bundled `bridge.mjs` cut at `//#region bridge/main.ts`, with `createSshBridge`,
  `Previews` and `VERSION` exported. After rebuilding `bridge.mjs` in ts-playground, check the marker, `createSshBridge(opts)`
  and `var Previews = class` (the build says if they're gone).

The scripts export a handler for wos-proxy and still run on their own, on their old ports with their own codes:

| Script | For wos-proxy | Alone |
|---|---|---|
| `ytdl-proxy.mjs` | `createHandler(opts, state)` → `(req, res)` | `serve(opts, …)`, port 7824, `ytp_…` |
| `claude-bridge.mjs` | `createBridge(opts, state, { log, onShutdown })`, `main(argv, embed)` | port 7823, `wcb_…` |
| `webrepl-relay.mjs` | `createRelay({ origins, allowLoopback, key, log })` (an `upgrade` handler) | `serveRelay(…)`, port 8267, `--origin` required |
| `bridge.mjs` | `createSshBridge({ origins, token, loopback, … })` | port 7090 |

## In the apps

Each app shows wos-proxy first: the one-liner, then Download + the `node` command. Its own script follows in a short note.

| App | One-liner tool / command | Its own script |
|---|---|---|
| YouTube Player (relay setup) | `wos-proxy` / `node wos-proxy.mjs --origin SITE` | `ytdl-proxy.mjs` (`data-action="download-relay-single"`) |
| Claude (Bridge) | `wos-proxy claude next` / `node wos-proxy.mjs claude next` | `claude-bridge.mjs` (`download-bridge-single`) |
| ESP Workbench (Wi-Fi…, HTTPS pages) | `wos-proxy` / `node wos-proxy.mjs --origin SITE` | `webrepl-relay.mjs` (`relay-single`: leave the line empty and give its port) |
| Remote Machines (no bridge) | `wos-proxy` / `node wos-proxy.mjs [--origin SITE]` | `bridge.mjs` and its zip, also for another machine |
| Web Browser (start page, This computer) | `wos-proxy` / `node wos-proxy.mjs --origin SITE` | none (a machine in Remote Machines is the other route) |

## Security

- One code opens every service. It stays on this computer: the server keeps it in a 0600 file, the apps in
  `~/.config/wos-proxy/pairing.json` (installed apps are trusted, see the threat model; sandboxed pages can't read the vfs).
- Each service keeps its own rules on top: YouTube's hosts only and never a redirect, local-network IPv4 only for the relay,
  the SSH bridge's origin rules. wos-proxy, the YouTube relay, the Claude bridge and the board relay compare the code in
  constant time.
- `/web` makes this computer fetch any address for a page that has the code (and, with `--origin`, is on that site),
  local-network and localhost services included: that is what the Web Browser is for. `--skip web` turns it off. Sites it
  opens run at `*.localhost` origins, which can't read the code, the OS or each other.
- A site's requests to other hosts (`/__wos/f/`) come back readable by that site, so a public site may not use them to reach
  this computer or its network (`isPrivateHost`, plus a DNS check on this computer).
- The relay now runs without `--origin`, because it needs the code (`?key=`). The single `webrepl-relay.mjs` still needs
  `--origin`.
- To reach machines from another computer, run `bridge.mjs` there (Remote Machines says how).
