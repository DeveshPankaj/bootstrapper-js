# Terminal

**Source:** `docs/public/mount/opt/apps/terminal/main.html`  
**Opened via:** `command('ui.terminal')` or Alt+T shortcut

## Architecture

The terminal is a self-contained HTML app running inside a `ui.iframe` window. It uses **xterm.js 5.3.0** (DOM renderer) and supports multiple tabbed sessions.

### Session lifecycle

Each `TerminalSession` calls `initializeTerminal()` which is async:
1. `terminal.open(element)` — must happen before any resize call.
2. `resizeTerminal()` — called after `open()` to size correctly.
3. `await processCommand('info')` — displays the boot banner. `info.run` awaits its colour
   animation (about 2 s), so nothing is drawn over it. Keys typed meanwhile are kept in
   `startupInput` and replayed after the prompt.
4. `displayPrompt()` — shows the prompt and accepts input.

`terminal.resize()` must **never** be called before `terminal.open()`. Doing so corrupts the buffer once it scrolls (overlapping rows from earlier lines reappear). `activate(session)` guards resize behind `if (session.terminal.element)`.

## Command processing pipeline

```
user input  →  processEnterKey()
            →  runWithRedirects(raw)      (handles >, >>, < operators)
            →  parseRedirects(raw)        (tokenizes redirects)
            →  processCommand(cmd)
            →  parseArgs(cmd)             (splits on whitespace, respects quotes)
            →  findCommandFile(name)      (looks in PATH for <name>.run)
            →  platform.host.exec(...)   (runs the .run file)
```

If no `.run` file is found, `handleInternalCommands()` handles built-ins.

## Built-in commands

| Command | Description |
|---|---|
| `cd [path]` | Change working directory |
| `export VAR=value` | Set an environment variable |
| `env` | List all exported variables |
| `alias [name=value]` | Define or list aliases |
| `unalias name` | Remove an alias |
| `exit` | Close the current tab (or the window if last tab) |

## I/O redirection

`parseRedirects(raw)` tokenizes the command line into command tokens and redirect operators:

| Operator | Behavior |
|---|---|
| `> file` | Redirect stdout to file (overwrite) |
| `>> file` | Redirect stdout to file (append) |
| `< file` | Pass file path as last argument (simulates stdin) |

When output is redirected, `runWithRedirects` monkey-patches `terminal.write` to capture text (ANSI codes stripped), then writes to the VFS file.

## Variable expansion

Shell variables are expanded inside `.run` command files using context passed via `platform.register('context', {...env})`. The terminal merges `this.context` and `this.env` (from `export` commands) into this context before each command runs.

Variable substitution syntax (in scripts like echo.run):
- `$VAR`, `${VAR}`, `$(VAR)` → expanded from context

## Environment

- `PWD` — current working directory
- `HOME` — `/home/user1`
- `PATH` — colon-separated list of directories to search for `.run` files (e.g. `/bin:/usr/bin`)
- Exported variables from `export VAR=value` are merged into context per command

## Commands that own the keyboard

While a command runs the shell ignores keys (`busy`), but every `terminal.onData` listener still
gets them, so a command can read input itself: `htop` (q to quit) and `python` do. Dispose the
subscription when the command ends.

## Python (`/bin/python.run`)

`python` runs Python in the same terminal (usage: `documentation/api/shell.md`). Two files:

- **`/bin/python.run`** is the terminal side: argument parsing, a line editor for the `>>> ` /
  `... ` prompts and for `input()`, and file sync. It writes through one queue (at most 128 KB
  waiting in xterm; past 4 MB the oldest output is dropped with a note), so a print loop can't
  bury the terminal.
- **`/usr/lib/py/terminal-worker.js`** runs Pyodide 0.26.4 in a dedicated worker. `python.run`
  creates it from the static copy, `/public/mount/usr/lib/py/terminal-worker.js`; the vfs copy is
  only for reading (decisions.md D1). Pyodide's `pyodide.js` is fetched with its SRI hash.

How it works:

- **REPL:** the worker compiles lines with `codeop` in `'single'` mode (with top-level `await`), so
  values are echoed and `_` is set. A pasted block (bracketed paste) is compiled statement by
  statement, and the last one shows its value. Tab completion asks the worker (`rlcompleter`).
- **input():** `builtins.input` and `sys.stdin` wait for the terminal with `pyodide.ffi.run_sync`
  (JS Promise Integration, Chrome 137+). The worker posts `input`, and the line editor answers
  `input-reply`. `time.sleep` waits the same way, so output keeps flowing.
- **Ctrl+C:** Pyodide can't be interrupted without `SharedArrayBuffer`, and GitHub Pages can't send
  the cross-origin isolation headers that needs. So Ctrl+C terminates the worker and starts a new
  one (the REPL's variables are lost).
- **Files:** the shared folders (the terminal's, plus the script's) are copied into MEMFS at the same
  paths. Before each statement the terminal sends what changed in the vfs (`mtime:size`
  signatures). After it, the worker reports what Python changed under those folders, and
  `python.run` writes it back. It writes only inside the shared folders, never into kernel-owned
  paths (`pathPolicy.isKernelOwned`), and announces `vfs:changed`. Limits: 2000 files, 64 MB, depth
  8; dot folders, `__pycache__` and Pyodide's own folders (`/lib`, `/dev`, `/proc`, `/sys`,
  `/home/pyodide`) are skipped.
- **Isolation:** Python's `js` module is the worker's global scope: no DOM, no `window.top`, no
  `platform`. It reaches the vfs only through the sync above.

Test: `testing/scripts/test-terminal-python.mjs` (needs network for Pyodide).

## Testing

`window.__terminalApp` exposes the `TerminalApp` instance. For testing xterm.js output, use the buffer API:

```javascript
const session = window.__terminalApp.sessions[0];
const buf = session.terminal.buffer.active;
for (let i = 0; i < buf.length; i++) {
    console.log(buf.getLine(i)?.translateToString(true));
}
```

Do **not** read `.xterm-rows` innerText — it breaks if a non-DOM renderer is ever used.
