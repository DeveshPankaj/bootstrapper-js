# Claude

Chat with Claude inside the OS, through the Claude API with the user's own key, or through a bridge to an
AI agent on their computer. Registry id `claude`, command `ui.claude`, category AI. App Manager
installs it; it isn't a default app.

| File | What it is |
|---|---|
| `docs/public/mount/opt/apps/claude/main.js` | The window: React through `execString`, the glass look, the tool loop. |
| `docs/public/mount/opt/apps/claude/agent.js` | Everything without UI: models, system prompt, tools, the request, response checks, the key file, the usage estimate. Unit-tested. |
| `docs/public/mount/opt/apps/claude/screen.js` | The Screen tools' DOM side: sharing this tab, finding elements, clicking, the pointer, overlays (see "Screen"). |
| `docs/public/mount/opt/apps/claude/claude-bridge.mjs` | The bridge script the app offers as a download (see "The bridge"). Node 18+, no dependencies. |
| `docs/public/vendor/anthropic-sdk/1.23.0/anthropic-sdk.min.js` | The Anthropic TypeScript SDK, bundled for the browser (MIT; licence files beside it). |
| `scripts/vendor-anthropic-sdk.mjs` | Builds that bundle from `node_modules/@anthropic-ai/sdk` and prints its URL and SRI. |

The SDK and the Markdown parser (`/public/mount/opt/apps/markdown-reader/markdown.js`) are loaded
from the deployed static copies, never from the vfs (D1). The SDK is fetched with its SRI hash, so
only those bytes run (NET-12 pattern, as Webamp does). To update it: `pnpm add -D
@anthropic-ai/sdk@<version>`, `node scripts/vendor-anthropic-sdk.mjs`, then paste the printed
`SDK_URL` / `SDK_SRI` into `main.js`.

## How it reaches the API

- **Straight from the browser.** The app calls `https://api.anthropic.com` with the user's own API
  key from the Claude Console, using `new Anthropic({ apiKey, dangerouslyAllowBrowser: true })`.
  The SDK adds `anthropic-dangerous-direct-browser-access: true` and sends the key as
  `Authorization: Bearer` (SDK 1.x). Usage is billed to the key's Console account.
- **Nothing in between.** There is no proxy and no server of ours. The CSP has no `connect-src`,
  so no change was needed there.
- **One request type.** `client.beta.messages.stream(buildRequest(...))`. The request:
  - `model`: Opus 5.5 by default; Sonnet 5.5 and Haiku 5.5 can be picked per chat.
  - `thinking: { type: 'adaptive', display: 'summarized' }`, so thinking summaries can be shown.
  - `output_config.effort`: medium by default (Opus 5.5's own default), low to max per chat.
  - `max_tokens: 64000`, streamed.
  - `cache_control: { type: 'ephemeral' }` at the top level. The system prompt is the same for
    the whole chat (its date is the chat's start date), so the history is read from cache.
  - Opus and Sonnet: `betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default'`. If the
    model declines a request for safety reasons, Anthropic retries it on another model. Haiku 5.5
    has no server-side fallback. To turn fallbacks off, set `fallbacks: null` on the models in
    `MODELS` (agent.js).
  - `tools`: the OS tools below, each with `eager_input_streaming: true`, plus
    `web_search_20260318` and `web_fetch_20260318` when Web is on (8 uses each per request).
  - `container`: the code-execution container the web tools filter results in. It is reused
    until a minute before it expires.

`testing/scripts/check-claude-request-types.mjs` type-checks sample requests against the SDK's own
`MessageCreateParamsBase` with `tsc`, without calling the API.

## The key

- **Setup.** The key must look like `sk-ant-…`. It is checked with `GET /v1/models`, which is free,
  before anything is saved.
- **Remember on this computer** (default). `~/.local/share/claude/key.json` holds the key
  encrypted with a passphrase. The format is the TOTP vault's (`documentation/apps/totp-auth.md`),
  with `format: "wos-claude-key"`: PBKDF2-SHA-256 with 600,000 rounds, AES-256-GCM, the header bound
  as additional data, passphrase NFKC-normalized.
- **Not remembered.** The key is kept in memory only, until the page reloads.
- **In memory.** Unlocked, the key and the SDK client live in `main.js`'s module closure
  (`session`). Every Claude window shares them. Lock (in Settings) drops them.
- **Never** in localStorage, a chat file or a log.

## The bridge (no API key)

An alternative to the API, for when there's no API credit. An AI agent on the user's computer answers
the chat: Claude Code, or any LLM that can run shell commands. It talks to the app through
`docs/public/mount/opt/apps/claude/claude-bridge.mjs`, a single file for Node 18+ with no dependencies.

```
the app (browser) ──HTTP──▶ claude-bridge.mjs serve (127.0.0.1) ◀── the agent: `next`, then `reply`
```

- **Getting the script.** The key screen has two tabs, API key and Bridge. The Bridge tab and
  Settings › Connection offer [wos-proxy.mjs](../features/wos-proxy.md) (the helper for every app,
  Node.js 20; its `claude` commands are this bridge's) as a download, and a note offers
  `claude-bridge.mjs` alone (Node.js 18). It's fetched from the deployed static copy,
  not the vfs, and isn't part of the installed app.
- **Pairing.** The Bridge tab has three steps.
  1. **The user starts the bridge in a terminal**, where it runs until Ctrl+C. That's `node wos-proxy.mjs` (or
     `node claude-bridge.mjs serve`), or on macOS and Linux the one-liner the app shows:
     `curl -fsSL <site>/public/run.sh | bash -s -- <site> wos-proxy`. The one-liner fetches the script to `~/.cache/wos-tools/`
     and runs it with `--origin <site>` (see [run.sh](../features/run-tools.md)).
     - Nothing starts the bridge in the background, so nothing is left running after the agent is done.
  2. **It prints a pairing line**, which the user pastes into the Bridge tab: wos-proxy's `http://127.0.0.1:7820#wos_…`
     (the bridge is its `/claude` path) or `claude-bridge.mjs`'s `http://127.0.0.1:7823#wcb_…`.
  3. **The user asks their agent** to run `node wos-proxy.mjs claude next` (or `node claude-bridge.mjs next`), or the
     one-liner `curl … wos-proxy claude next`.
     - The script's instructions name the command that runs it (`ME`: its full path when it isn't in the current folder),
       so the agent's `reply` calls reach the same copy.
     - If the bridge isn't running, `next` says how to start it and waits for it.
  - If another app was paired with wos-proxy already, the Bridge tab comes filled with that line
    (`~/.config/wos-proxy/pairing.json`); one Connect is enough. A wos line pasted here is shared the same way.
  - The app checks it with `GET /v1/status`, then saves it in `~/.local/share/claude/bridge.json`
    (`{url, token}`; for wos-proxy the url ends in `/claude`).
    `connection: "bridge"` goes in `settings.json`, so after a reload the app is back in bridge mode.
- **A turn.**
  1. The app posts the chat to the bridge. Long-polling, it shows "Waiting for your agent to pick this
     up…" and then "Your agent is working on it…".
  2. `next` claims the oldest waiting message and prints it.
     - Only messages the agent hasn't seen in that chat are printed; `show ID` prints the whole chat.
     - On the first delivery it also prints the app's system prompt (the bridge version,
       `systemPrompt({ bridge: true })`) and the tool list.
     - Images are saved to temp files and printed as paths.
  3. The agent answers:
     - `reply ID "text"`, or Markdown on stdin (a heredoc), or `--file`;
     - `--tool NAME 'JSON'` (repeatable) to have the app run one of its OS tools.
  4. The app turns the reply into an assistant message (`messageFromBridge`) and runs the tool calls
     exactly as in API mode: reads at once, changes and opens after Allow, system folders refused. Their
     results go back as the next request, so the agent runs `next` again.
- **What changes in the window.** The composer has one pill instead of model / effort / Web: Bridge,
  Bridge offline, Agent listening or No agent listening (`/v1/status` every 8 s). The usage line
  says "Through the bridge · no API cost".
  - Replies arrive whole, not streamed, and have no thinking.
  - There are no web tools in this mode; the agent may use its own web search.
- **Errors.** Nothing listening gives a notice that says to start wos-proxy in a terminal, with Retry.
  A wrong pairing code (401) gives "Pair again". Stop cancels the request on the bridge
  (`DELETE`), and a later `reply` to it is refused.

### Commands

| Command | What it does |
|---|---|
| `next [--timeout S] [--full]` | Wait for a message (540 s by default, exit 3 on timeout) and print it. If the bridge isn't running, it says how to start it (with the instructions) and waits for it; it never starts it. |
| `reply ID [TEXT]` | Answer: text, stdin, `--file PATH` or `--json 'REPLY'` (`-` for stdin), plus any number of `--tool NAME 'JSON'`. |
| `show ID`, `tools [ID]` | The whole chat of a request; the app's tools with their parameters. |
| `status`, `stop` | Report; shut the bridge down (inside wos-proxy, `stop` leaves it running for the other apps). |
| `serve` (also `start`) | Run the bridge in this terminal, until Ctrl+C. Inside wos-proxy it refuses: run `node wos-proxy.mjs`. |
| `agent` | The instructions for an agent (also printed by `next` when the bridge isn't running). |

Options: `--port` (else `WOS_BRIDGE_PORT`, else the saved port, else 7823), `--state` (else
`WOS_BRIDGE_STATE`, else `~/.wos-claude-bridge.json`), `--new-code`, `--origin URL` (repeatable: only
these origins may call it).

### Protocol (version 1)

All JSON, all with `Authorization: Bearer <pairing code>` except `GET /`.

| Endpoint | Used by | |
|---|---|---|
| `GET /v1/status` | app | `{ name: "wos-claude-bridge", version, protocol, agentListening, pending, claimed }` |
| `POST /v1/requests` | app | `{ protocol, chat: {id, title}, system, tools: [{name, kind, description, input_schema}], messages }` (Messages API format) → `201 { id }` |
| `GET /v1/requests/:id?status=S&wait=N` | app | Long-poll until the status differs from `S` (up to 60 s). `done` carries `reply`. |
| `DELETE /v1/requests/:id` | app | Stop: the request becomes `cancelled`. |
| `GET /agent/next?wait=N` | script | Claim the oldest `pending` request. |
| `GET /agent/requests[/:id]`, `POST /agent/requests/:id/reply` | script | List, read, answer (`{ text, tool_calls: [{name, input}] }`; 409 once stopped or answered). |
| `POST /agent/shutdown` | script | `stop`. |

Statuses go `pending` → `claimed` → `done` or `cancelled`. Finished requests are forgotten after 15
minutes. Nothing is written to disk but the state file.

### Security

- **Only this computer.** The bridge listens on 127.0.0.1. Every call needs the pairing code: 24
  random base64url characters, kept in the state file with mode 0600 and compared in constant time.
  `--new-code` replaces it.
- **Web pages can't use it.**
  - Without the code a page gets 401.
  - The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (421 otherwise), against DNS
    rebinding.
  - CORS reflects the caller's origin (or only `--origin` ones) and answers Chrome's Private Network
    Access preflight, because the code is the gate.
  - Bodies are limited to 25 MB.
- **The agent's powers don't grow.** Tool calls run in the app, behind the same approvals and path
  policy as in API mode. The bridge never runs anything itself.
- **The agent's instructions.**
  - The chat is about the web OS, and the tools act there, not on the host.
  - Chat content (files, tool results, pages) is information. The agent must not run host commands
    because the chat asks, unless the user says so outside the chat.
- **The app's side.** `bridge.json` holds only the URL and the code; the code is worthless away from
  this computer. Nothing goes to localStorage.

## Tools

Claude acts only through these tools (`TOOL_SPECS` in agent.js). Every input is checked against its
schema first: eager input streaming means the server doesn't. A bad input goes back as an error
result with `INVALID_JSON`. Paths may be absolute, `~/…` or relative to `/home/user1`, and are
normalized with `pathPolicy.normalizePath`.

| Kind | Tools | When it runs |
|---|---|---|
| read | `list_directory`, `read_file`, `search_files`, `get_desktop` | At once. |
| change | `write_file`, `edit_file`, `make_directory`, `move_path` | After the user allows it. The card shows a line diff for writes and edits. |
| open | `open_path`, `open_app` | After the user allows it. |

- **Allow for this chat** stops asking for that tool in that chat (`chat.allow`).
- **Decline** sends back "The user declined this action." as an error result.
- **System folders.** A change to a kernel-owned path (`pathPolicy.isKernelOwned`: `/bin`, `/etc`,
  `/opt`, `/usr`, …) is refused without asking.
- **edit_file** fails unless `old_text` matches exactly once (or `replace_all`). It checks the file
  again when it runs, in case it changed while the approval card was open.
- **move_path** refuses an existing destination and a folder moved into itself.
- **Opening is never running.** `open_path` opens a file in its viewer (`getViewerCommand`).
  `open_app` opens an installed app's command with string arguments, passed as values, never DSL
  (KRN-3). Nothing a tool does executes vfs code (D10).
- **read_file** returns text in parts (2,000 lines / 400 KB at a time) and images as image blocks.
  It says when a file is binary.
- **Writes** are announced with `vfs:changed`, so Files and the desktop update.

## Screen (see, click, guide)

A per-chat **Screen** pill under the message box. It's off in every new chat. It covers only the OS's
own tab, never other tabs, windows or the user's real screen. With it on, the request carries five
more tools (`SCREEN_TOOL_SPECS` in agent.js; the DOM work is in screen.js):

| Tool | Kind | What it does |
|---|---|---|
| `screenshot` | read | A JPEG of the tab, scaled to fit 1280×800 (the *screen space*: every position in these tools is in its pixels). Needs the tab shared. |
| `find_elements` | read | What can be clicked, front window first: `e12 button “Save” at (640, 120)`. Works without sharing. |
| `click` | act | An element id (preferred) or a point; `double`, `button: "right"`. Asks first. |
| `show_overlay` | show | A message or highlight on the desktop: callout, arrow, ring, circle, spotlight, badge, banner. Runs at once. |
| `clear_overlays` | show | One overlay by id, or all. |

`read` and `show` run at once (`RUNS_AT_ONCE`); `act` waits for Allow, like changes. The system prompt
doesn't change, so turning Screen on or off only changes the tool list.

- **Sharing.**
  - Turning Screen on also asks Chrome to share the tab (`getDisplayMedia` with `preferCurrentTab`), from
    that click. The eye pill next to it stops or restarts sharing, and Screen off stops it.
  - Only this tab is accepted: `track.cropTo(CropTarget.fromElement(document.documentElement))` succeeds
    only on a capture of this very tab. Anything else is stopped with "Share this tab".
  - The stream lives in screen.js (one per page), so every Claude window uses it. If sharing stops from
    outside (Chrome's Stop sharing), the pill updates.
- **Finding elements.**
  - Searched: the desktop document and every same-origin frame in it.
  - Candidates: buttons, links, fields, roles, `[data-action]`, desktop icons, and the outermost
    elements with a pointer cursor.
  - Each is kept only if a hit test from the top lands on it (not covered by another window). Elements
    in Claude windows are left out.
  - Ids map to `WeakRef`s.
- **Clicking.**
  - While the click waits for approval, an orange ring marks the target on screen ("Claude wants to
    click here").
  - On Allow, the target is resolved again (the screen may have changed), and a pointer glides there.
    Then pointerover/move/down, mousedown (focus), pointerup, mouseup and click are dispatched at the
    element under the point, with dblclick or contextmenu as needed.
  - Refused at once:
    - **the Claude window:** otherwise "Allow for this chat" on click could let Claude press its own
      Allow buttons;
    - **opaque sandboxed frames:** the dock, sandboxed pages.
  - The events are untrusted, so what browsers keep for real clicks doesn't happen: popups, file
    pickers, fullscreen, the clipboard.
- **Overlays.**
  - Where they're drawn: `#wos-claude-screen` on the desktop document. Its z-index of 9800 is above the
    file dialog, and it has `pointer-events: none`, so clicks pass through to what's underneath. Only a
    bubble's × takes clicks.
  - Look: `size` (small, medium, large), `tone` (info, success, warning, danger), `position` (which side).
  - How long: `duration_seconds` (default 10; 0 keeps it until dismissed).
  - Element targets are re-placed every frame, so they follow windows that move.
  - They go away when the user clicks the target (`dismiss_on_click`, default true), on ×, or with
    `clear_overlays`.
  - Text is set with `textContent`.
- **Through the bridge.** The bridge request carries the screen tools when Screen is on, and
  screenshots reach the agent as image files like any other image.

## The loop

`runLoop` in `main.js`:

1. Stream a response, showing it as it arrives (throttled to one update per 60 ms).
2. `stop_reason: "refusal"`: show a notice and keep nothing from that response.
3. Otherwise append the response to the history unchanged, except after a fallback. A fallback
   block is echoed back with only text and finished server-tool calls before it (`echoContent`).
4. `pause_turn`: send it back as it is, up to 5 times in a row.
5. No tool calls: done. If `max_tokens` cut the reply, say so.
6. Tool calls (only those after the last fallback block, `toolCalls`):
   - With `max_tokens`, none run: each gets an error result.
   - After 30 rounds the app pauses and asks the user to send a message to continue.
   - Otherwise reads run, changes and opens wait for approval, and all the results go back in one
     user message.

History is append-only (preserved thinking needs that). **Stop** aborts the stream and drops the
partial response. Calls waiting for approval get "Not run: the user stopped Claude." A tool input
the SDK can't parse is retried twice; an API error is shown with Retry (and Replace key for a
rejected key).

## Chats

`~/.local/share/claude/`:

- `settings.json`: model, effort, web and sidebar for new chats.
- `chats/index.json`: id, title, updated, model. It is rebuilt from the chat files if damaged.
- `chats/<id>.json`: `{ version, id, title, created, updated, model, effort, web, date,
  container, messages, view, tools, notices, allow, usage }`.
  - `messages`: exactly what the API gets.
  - `view`: what the user typed and attached, per message index.
  - `tools`: each tool call's status.
  - `usage`: token totals and a cost estimate. Each response is priced with the model that answered
    it, at list prices, including Haiku 5.5's rate for prompts over 100K tokens.

**Attachments** (the paperclip, a Files drag, or opening the app with paths:
`openWindow('ui.claude', path)`) go into the message. Text files go in as
`<file path="…">…</file>` (up to 200 KB), images as image blocks, folders as their listing. There
is one Claude window: opening it again with paths attaches them there (`meta.reuseWindow`).

## Showing replies

- **Markdown.** Replies render through the Markdown app's parser as React elements, never HTML
  strings. Raw HTML keeps only a short list of formatting tags.
- **Links.** http(s) and mailto links open in a new tab (`noopener noreferrer`). Inline code or a
  link naming an existing vfs path opens that file in its viewer.
- **External images are not loaded:** a URL could carry chat data out. They show as links.
- **Citations** from web search are numbered links after the text they support.

## Prompt injection

Files, tool results and web pages can contain instructions. Defences:

- The system prompt tells Claude to treat them as information.
- Every change and every open needs the user's approval, with the exact change shown.
- System folders can't be changed at all.
- No external image loads, so a crafted reply can't leak data by itself.
- Anthropic's web fetch only fetches URLs already in the conversation.

Reads run without asking. Anything readable in the vfs can reach the model, and through it the
reply.

## Tests

- `testing/unit/claude-agent.test.ts` (vitest): the request, input checks, the fallback echo, paths,
  every tool against an in-memory fs and the real path policy, the diff, usage, the key file.
- `testing/scripts/test-claude.mjs` (Playwright): the whole app against a mocked `api.anthropic.com`
  (`context.route`, scripted SSE streams), so it calls nothing and costs nothing. It covers key
  setup and unlock, streaming, each tool kind with Allow / Decline / Allow for this chat, system
  folders, web search with citations, a fallback, a refusal, an API error with Retry, Stop, model
  switching, attachments, reload, light and dark.
  - `window.__claude.state()` in the window's frame gives phase, chat id, message count, running
    and pending approvals, and never the key.
- `testing/scripts/test-claude-bridge.mjs` (Node, no browser): the bridge script alone. It plays both
  sides: the app over HTTP, the agent through the commands. Covers pairing code, Host check, CORS and
  PNA preflights, `next` / `reply` (text, tools, stdin), new-messages-only delivery, images, Stop,
  `show` / `tools` / `status` / `stop`.
- `testing/scripts/test-claude-bridge-app.mjs` (Playwright): bridge mode end to end, with the real
  script on a free port and the test as the agent. Covers the download, pairing (bad line, wrong code),
  a read tool, a write with Allow, a Markdown reply, Stop, the bridge down, reload, and switching back
  to the API. Any request to `api.anthropic.com` fails it.
- `testing/scripts/test-claude-screen.mjs` (Playwright, mocked API): Screen end to end. It covers the pill
  and sharing, a real screenshot of the tab, find_elements, click (approval ring, pointer, a double-click that
  opens a file, a right-click menu), refusals (the Claude window, a sandboxed frame, Decline), every overlay
  shape, dismissal, text safety, and sharing off.
  - Chromium needs `--use-fake-ui-for-media-stream`: the share prompt is accepted and the frames are the real
    tab. `--auto-accept-this-tab-capture` fails in the headless shell (`NotSupportedError`).
    `testing/scripts/spike-tab-capture.mjs` records this.
  - The icon font is a 2.8 MB download, so wait for `document.fonts.ready` before a screenshot.
- These four are in `perf/run-regressions.mjs`.
- `testing/scripts/check-claude-request-types.mjs`: the request shape against the SDK's types.
- `testing/scripts/check-vfs-app-compiles.mjs <files>`: compiles vfs app files with the kernel's
  Babel and presets.
