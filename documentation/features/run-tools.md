# Helper scripts in one line: run.sh

**Source:** `docs/public/run.sh` (served at `/public/run.sh`)
**Tests:** `testing/scripts/test-run-launcher.mjs`

Some apps need a small Node.js script on the user's computer, for what a web page can't do: reach a site without CORS, open SSH, talk to the local network. One script does it for all of them: [wos-proxy](wos-proxy.md). Each app offers it as a download and shows the `node …` command to run it, with the app's own script as a second choice. They also show one command that does both, for macOS and Linux:

```sh
curl -fsSL https://SITE/public/run.sh | bash -s -- https://SITE TOOL [ARGS...]
```

The apps build it from their own page's origin, so it always names the site the user is on.

| Tool | Script | Node.js | Gets the site as | Shown in |
|---|---|---|---|---|
| `wos-proxy` | `/public/downloads/wos-proxy/wos-proxy.mjs` | 20 | `--origin SITE` | All four apps, first (Claude: `… wos-proxy claude next`) |
| `ytdl-proxy` | `/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs` | 18 | `--origin SITE` | YouTube Player › Download (relay setup) |
| `claude-bridge` | `/public/mount/opt/apps/claude/claude-bridge.mjs` | 18 | `--origin SITE` | Claude › Bridge (the prompt for the agent: `… claude-bridge next`) |
| `webrepl-relay` | `/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs` | 18 | `SITE` (first argument) | ESP Workbench › Wi-Fi… (on an HTTPS page) |
| `ssh-bridge` | `/public/downloads/remote-machines/bridge.mjs` | 20 | `--origin SITE`, nothing on localhost | Remote Machines (no bridge running) |

## What it does

1. Checks the site: `https://`, or `http://` on this computer (`localhost`, `127.0.0.1`, `[::1]`), scheme and host only.
2. Looks the tool up in its table (`tool_info`). Any other name is refused.
3. Checks for Node.js and its version, and for curl.
4. Fetches the script from the site into `~/.cache/wos-tools/<host>/` (`$XDG_CACHE_HOME` if set), one folder per site. On later runs it asks with `If-Modified-Since` and fetches again only when the site's copy is newer. If the site can't be reached, it runs the copy it has, and says so.
5. Runs `node <cached file> [subcommand] <site arguments> ARGS…`, printing the line first. A subcommand (`help`, `next`, …) goes before `--origin`; for wos-proxy, `claude next` stays together.

The scripts find their own path through `import.meta.url` (Claude's bridge names its own file in the commands it prints, for example), so the launcher saves the file instead of piping it into `node -`.

## Details

- **A cut-off download runs nothing:** everything is inside `main()`, which the last line calls.
- **stdin:** the tool gets the terminal (`/dev/tty`), or nothing when there isn't one (an agent's shell). Without this, the tool's stdin would be the pipe the script came through.
- **bash 3.2** (macOS's own) is supported. Empty arrays use `${a[@]+"${a[@]}"}`, since `set -u` treats them as unset there.
- **Claude's bridge** prints its instructions with the command that runs it: `node claude-bridge.mjs` (or `node wos-proxy.mjs claude`) in its own folder, otherwise its full path (`ME` in the script). An agent started with the one-liner then calls the cached copy for `reply`.
- **Windows:** no one-liner. The Download button and the `node` command work everywhere.

## Security

- It's the same file the app's Download button gives, from the same site over HTTPS. The user runs it in their own terminal, so the trust is the same as downloading and running it.
- Only the tools in the table run, and only from the site named in the command. The site check also refuses paths and shell characters.
- Each tool limits itself to that site (`--origin`), as the `node` command in the app does.
- No secrets go in the command. The tools make their pairing codes on the computer and print them.

## Adding a tool

1. Put the script under `docs/public/` (a `/public/mount/...` static copy, or `/public/downloads/...`). It must work from any folder, and keep its state in the home folder or a path given by an environment variable, not next to itself.
2. Add a line to `tool_info` in `run.sh`: `name) echo "/public/path/to/script.mjs|<lowest Node major>|origin-flag|origin-arg|none" ;;`. Add the name to `TOOLS` too.
3. Show the command in the app: `` `curl -fsSL ${origin}/public/run.sh | bash -s -- ${origin} <name>` ``, next to the download.
4. Add the tool to `test-run-launcher.mjs`.

A new helper for an app is better as a service in wos-proxy (`scripts/wos-proxy/main.mjs`, see [wos-proxy.md](wos-proxy.md)), so users keep running one script.
