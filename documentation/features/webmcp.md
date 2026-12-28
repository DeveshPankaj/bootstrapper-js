# WebMCP: tools for browser agents

[WebMCP](https://developer.chrome.com/docs/ai/webmcp) lets a page give the browser's own agent tools to call, so
it doesn't have to guess from the screen. This OS offers its files, apps and windows that way, and apps can add
tools of their own.

- **Code:** `src/system/agent-tools.ts` (what each tool does and refuses, no DOM), `webmcp.ts` (registers them with
  `document.modelContext`, runs the calls, keeps the log), `agent-approval.ts` (the question). Started by `remote.ts`.
- **Settings › Browser Agents:** on or off, when to ask, hidden files, each tool, and what agents did since the page
  loaded. Saved in `/etc/webmcp.json`, which no tool can write.

## Turning it on in the browser

WebMCP is a Chrome trial (from version 149). Without it the OS starts as always and registers nothing.

- **To try it yourself:** turn on the WebMCP flag in `chrome://flags`, or start Chromium with
  `--enable-features=WebMCP`.
- **For visitors of the deployed site:** register the site's origin for the
  [WebMCP origin trial](https://developer.chrome.com/origintrials/#/register_trial/4163014905550602241) and put the
  token in `docs/public/index.html`: `<meta http-equiv="origin-trial" content="TOKEN">`.

## The tools

| Tool | Does | Asks |
|---|---|---|
| `get_desktop` | Open windows, light or dark, main folders | |
| `list_apps`, `open_app` | The launcher's apps, and opening one | |
| `manage_window` | Focus, minimize, maximize, close | |
| `read_window` | The visible text of a window | |
| `list_directory`, `read_file`, `search_files` | Files, in pages | |
| `open_path` | A file in its viewer, a folder in Files. Never runs a script | |
| `open_web_page` | An http(s) address in the browser app | always |
| `write_file`, `edit_file`, `make_directory`, `move_path` | Changes, shown as a diff | yes |
| `delete_path` | A file or a whole folder | yes, each time |
| `set_appearance`, `open_settings`, `show_notification` | | |
| `pkg_manager_find_apps`, `pkg_manager_install_app` | App Manager: the built-in app list | installing |

Any file on another computer (a mounted machine or a shared folder) asks every time, for reading and writing.

A tool returns an object. A problem comes back as `{ "error": "…" }` in words the agent can act on.

## What an agent can't do

An agent acts on text it reads, and somebody else may have written that text (prompt injection). So:

- **System folders** are never written: only the home folder, `/tmp` and `/mnt`.
- **Hidden files** (a name starting with a dot, anywhere in the path) are refused unless the user allows them. Apps
  keep keys and pairing codes there.
- **Nothing runs:** no scripts, no Terminal, no command strings. `open_app` takes only launcher apps, without arguments.
- **What could carry data out asks every time**, whatever the setting: web addresses, and files on other computers.
- **"Allow changes until reload"** covers changes, never deleting or web addresses.
- A file that changed while the user was deciding isn't touched.
- The question ignores keys and clicks for its first 0.45 s, shows hidden and reordering characters as �, and says no
  when the agent gives up.
- `read_window` skips TOTP Authenticator, apps with `meta.private: true`, and pages of other origins.
- Tools are never exposed to other origins (`exposedTo`), and sandboxed pages see none of them.

The limit: an agent that also clicks in the page can click "Allow". The browser's own confirmations are what guards
that. What an agent reads goes to the service behind it.

## Tools of apps

```js
const tool = platform.host.registerAgentTool({
  name: 'add_task',                       // agents see <app id>_add_task
  title: 'Add a task',
  description: 'Adds a task to the board. Use it when the user wants to remember something.',
  inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'The task.' } }, required: ['text'], additionalProperties: false },
  access: 'change',                       // read | open | change | delete
  describe: ({ text }) => ({ title: `Add the task “${text}”` }),
  execute: async ({ text }, { signal }) => { addTask(text); return { added: text }; },
});
tool.remove();
```

- `access` decides the hints and the question: `change` and `delete` ask as the user set it.
- `describe` is what the user reads. It may be async, and throws when the call can't work anyway.
- `untrusted: true` marks results with text from elsewhere (the web, files).
- The input is checked against the schema first: `type`, `enum`, `required`, `properties`, `items`, `minimum`, `maximum`
  and `additionalProperties: false`.
- An app's main file runs at boot, so register there. One tool per app and name: registering again replaces it.
- Check that `platform.host.registerAgentTool` exists if the app should also run on older versions of the OS.

## Tests

`src/system/agent-tools.test.ts`; `testing/scripts/test-webmcp.mjs` (Chromium's real API, parts `basics changes
settings apps off`); `probe-webmcp.mjs` says which switches give the bundled Chromium the API.
