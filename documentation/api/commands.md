# Command Reference

**Sources:** `src/core/window-manager.ts`, `src/core/layout/index.tsx`, `src/remote.ts`, `src/core/layout/commands.tsx`, compiled app modules

Commands are the primary IPC mechanism in bootstrapper-js. Any script with access to `platform.host` can register or call a command. Commands are identified by string names and stored in a prepended list — the most-recently-registered command with a given name wins.

---

## How to call a command

```javascript
// From any VFS script or compiled module:
platform.host.callCommand('notify', { title: 'Hello', body: 'World' });
platform.host.callCommand('set-appearance-mode', 'dark');
platform.host.callCommand('process.kill', 42);

// From a .run DSL file (command() is in scope):
command('notify')({ title: 'Hello', body: 'World' });

// Open a window from a .run DSL file:
service('001-core.layout', 'open-window')(command('ui.notepad'), '/home/user1/notes.txt');
```

---

## Process commands

Registered by `src/core/window-manager.ts` during `WindowManager` construction.

### `process.kill(pid)`

Send SIGTERM to a running window. Calls `onSignal('SIGTERM', ...)` handlers, posts a `message` event to the iframe, runs `onDestroy` callbacks, then removes the window DOM and its `/proc/<pid>/` directory.

```javascript
platform.host.callCommand('process.kill', 42);
```

### `process.sigkill(pid)`

Send SIGKILL to a running window. Immediately removes the window DOM with no callbacks, signal handlers, or cleanup. Used for force-terminating an unresponsive app.

```javascript
platform.host.callCommand('process.sigkill', 42);
```

### `process.focus(pid)`

Show a running window: restore it if it's minimized and bring it to the front, as clicking it in the dock does. Task Manager's "Show" uses it.

```javascript
platform.host.callCommand('process.focus', 42);
```

### `process.send-message(pid, message)`

Send an arbitrary message to a running process. The message is:
1. Appended to `/proc/<pid>/inbox.json` (kept capped at 50 entries) for polling.
2. Emitted live to any `onMessage` listener the process registered via `props.onMessage`.

```javascript
platform.host.callCommand('process.send-message', 42, { type: 'refresh', data: 'new' });
```

### `process.list()` → `ProcessListEntry[]`

Return a snapshot of all running windows. Used by `ps` and `htop` shell commands and the task manager app.

**Return shape:**
```typescript
type ProcessListEntry = {
  pid: number;
  name: string;           // command name (e.g. 'ui.notepad')
  title: string;          // current window title
  icon: string;           // Material Symbols icon name from command meta
  minimized: boolean;
  active: boolean;        // true if this is the frontmost window
  startedAt: number;      // Date.now() timestamp when the window was opened
  services: string[];     // services requested by this process's Platform
};
```

```javascript
const procs = platform.host.callCommand('process.list');
// or from a .run file:
const processes = command('process.list').exec();
```

### `add-desktop`

Add a new virtual desktop (Spaces). The new desktop becomes immediately active. Desktop state is persisted to `/etc/wm/desktops.json`.

```javascript
platform.host.callCommand('add-desktop');
```

---

## Layout & window manager commands

Registered by `src/core/layout/index.tsx`.

### `set-window-manager-settings(settings)`

Write partial or full WM settings to `/etc/wm/current.json` and immediately reapply as CSS custom properties on `:root`. Merges with existing settings (does not require a full object).

```javascript
platform.host.callCommand('set-window-manager-settings', {
  appearance: {
    headerBg: '#1a1a2e',
    headerColor: '#ffffff',
    accent: '#e94560',
    radius: '12px',
    blur: '16px',
    shadow: '0 8px 32px rgba(0,0,0,0.4)',
  },
  behavior: {
    dblClickHeaderFullscreen: true,
    bringToFrontOnClick: true,
  },
});
```

### `set-window-manager-theme(themeId)`

Copy `/etc/wm/themes/<themeId>.json` into `/etc/wm/current.json` and reapply CSS vars. `themeId` is the filename without `.json` extension (e.g. `'ocean'`, `'dark'`, `'light'`, `'sunset'`).

```javascript
platform.host.callCommand('set-window-manager-theme', 'ocean');
```

### `get-window-manager-themes()` → `ThemeEntry[]`

List all available theme files in `/etc/wm/themes/`. Returns an array of `{ id, name, appearance }` objects.

```javascript
const themes = platform.host.callCommand('get-window-manager-themes');
// [{ id: 'ocean', name: 'Ocean', appearance: { headerBg: '...', ... } }, ...]
```

### `set-wallpaper(url)`

Set the active wallpaper. Writes to `/user-preferences.json`. The URL should be a `/(sw)/...` VFS path or a web URL.

```javascript
platform.host.callCommand('set-wallpaper', '/(sw)/home/user1/photos/bg.jpg');
```

### `add-wallpaper(url)`

Add a URL to the `wallpapers` array in `/user-preferences.json`.

```javascript
platform.host.callCommand('add-wallpaper', '/(sw)/home/user1/photos/extra.jpg');
```

### `remove-wallpaper(url)`

Remove a URL from the `wallpapers` array. If it was the active wallpaper, falls back to `default_wallpaper` or the first remaining entry.

```javascript
platform.host.callCommand('remove-wallpaper', '/(sw)/home/user1/photos/old.jpg');
```

### `set-wallpapers-dir(vfsPath)`

Set an additional VFS folder to scan for wallpaper images. Images in this folder appear in the wallpaper picker alongside the `wallpapers` list (de-duplicated). The path is stored as `wallpapers_dir` in `/user-preferences.json`.

```javascript
platform.host.callCommand('set-wallpapers-dir', '/home/user1/wallpapers');
```

### `set-enabled-widgets(names[])`

Update which widget names are shown on the desktop. Writes the list to `enabledWidgets` in `/user-preferences.json`.

```javascript
platform.host.callCommand('set-enabled-widgets', ['clock', 'shortcuts']);
```

### `core.toggle-navbar`

Toggle the visibility of the left or right navbar panel (registered in `src/core/layout/commands.tsx`).

```javascript
platform.host.callCommand('core.toggle-navbar');
```

### `reload-dock-items`

Re-read `/etc/taskbar.json` and send the open dock its items (`wm.launchItemsChanged`). Settings › Dock calls it after saving. See [the dock](../features/dock.md).

```javascript
platform.host.callCommand('reload-dock-items');
```

### `get-dock-schema()` → `{ dockId, schema }`

The open dock's settings (`schema` is `[{ key, label, type, value, options?, when? }]`), as the dock registered them. Empty while no dock is open.

### `set-dock-setting({ key, value })` → `boolean`

Change one of the open dock's settings: saved to `/etc/dock/<dockId>.json` and sent to the dock. Only keys in its schema are accepted.

```javascript
platform.host.callCommand('set-dock-setting', { key: 'colors', value: 'custom' });
platform.host.callCommand('set-dock-setting', { key: 'bg-color', value: '#1c1c22' });
```

---

## System commands

Registered by `src/remote.ts` at boot.

### `notify({ title?, body?, duration? })`

Show a desktop notification toast. Appears in the bottom-right corner with a slide-in animation.

| Option | Type | Default | Description |
|---|---|---|---|
| `title` | `string` | `''` | Bold title line |
| `body` | `string` | `''` | Secondary text line |
| `duration` | `number` | `4000` | Auto-dismiss delay in milliseconds |

Toasts can also be dismissed by clicking them.

```javascript
platform.host.callCommand('notify', { title: 'File saved', body: 'notes.txt', duration: 2000 });
platform.host.callCommand('notify', { title: 'Error', body: 'Could not read file' });
```

### `pkg.apps-ready()` → `Promise`

Registered by `/opt/apps/pkg-manager/loader.js`. The installed apps register one per task after the desktop appears; the promise settles once all have. `initd.run` waits for it before the deep link and `/.initd.run`.

```javascript
await platform.host.callCommand('pkg.apps-ready');
```

### `reload-keybindings`

Re-read `/etc/keybindings.json` and rewire the `keydown` event listener. Called automatically when keybindings are saved in Settings. The old listener is aborted via `AbortController` before the new one is wired.

```javascript
platform.host.callCommand('reload-keybindings');
```

### `explorer(body, props, folder?)`

Files, the built-in file manager (`docs/public/mount/opt/apps/file-explorer/main.js`, loaded first by `pkg-manager/loader.js`). There is no compiled copy and no kernel fallback: until Files has loaded, `platform.host.openWindow('explorer', …)` waits for startup.

- Opened with a folder, the layout's `open-window` sends it to the **default file manager**: the one picked in Settings › Managers (`fileManager` in `/etc/managers.json`) while that app is installed, else Files. `platform.host.getViewerCommand(folder)` gives the same answer.
- Opened with no folder (the Files icon in the dock, App Drawer, Spotlight), it is always Files.
- An app becomes a file manager by registering with `meta.fileManager: true` and taking `(body, props, folder?)`. `platform.host.getFileManagers()` lists them; `platform.host.getFileManager()` is the current default.
- The retired name `ui.file-explorer` (the compiled copy) still resolves to `explorer`, so old `/.initd.run`, dock and context-menu entries keep working.

```javascript
platform.host.openWindow('explorer');                          // Files
platform.host.openWindow('explorer', '/home/user1/projects');  // the default file manager
```

### `spotlight`

Open the Spotlight search overlay. Implemented by `/opt/apps/spotlight/main.js`. Bound to `Alt+Space` by default.

```javascript
platform.host.callCommand('spotlight');
```

### `core.add-module(namespace, config)`

Dynamically register a new JS module bundle. The module is loaded into an isolated iframe-based context. Used internally and rarely needed from user scripts.

---

## UI app commands

These commands open windowed applications. All follow the signature `(body, props, ...args)` — `body` and `props` are provided by the window manager; callers only need to supply `...args` via the DSL or `callCommand`.

The standard way to open a UI app is through the `open-window` service:

```javascript
// From a .run file or execCommand string:
service('001-core.layout', 'open-window')(command('ui.notepad'), '/path/to/file.txt');

// From compiled TS (direct callCommand does NOT set up body/props):
platform.host.execCommand(
  "service('001-core.layout', 'open-window') (command('ui.notepad'), '/path/to/file.txt')",
  platform
);
```

### `ui.iframe(body, props, url, ...args)`

Open a URL or VFS HTML file in a sandboxed iframe window. The `url` can be:
- A web URL: `'https://example.com'`
- A VFS path served via the service worker: `'/(sw)/opt/apps/myapp/main.html'` or `'/cache/opt/apps/myapp/main.html'`

Source: `src/core/iframe/index.tsx`

### `ui.notepad(body, props, target?)`

A VS Code–style editor. `target` is a file (opens it), a folder (opens it as the workspace) or nothing (restores the last workspace).

Notepad keeps one window for your files (`meta.reuseWindow`): opening a file goes to the window that has it open, else the one whose folder holds it, else the last one you worked in, as a new tab, and that window comes to the front. A folder that's open already brings its window to the front; another folder takes over the last window only when it's empty. `platform.host.openNewWindow('ui.notepad', …)` (Notepad's New Window) always opens another window.

Source: `src/apps/notepad/index.tsx`

### `ui.terminal`

Open a new terminal window (xterm.js). Registered in `src/remote.ts`. Bound to `Alt+T` by default.

### `ui.settings`

Open the Settings window. Registered in `src/remote.ts`. Bound to `Alt+S` by default.

### `ui.markdown(body, props, path?)`

Markdown reader, from the registry app `markdown-reader` 2.0 (install it in App Manager). Renders a `.md` / `.markdown` file from the VFS in a glass window: an outline, links between documents, local images, code highlighting, and Edit in Notepad. It follows the file as it changes. Without it, `.md` files open in Notepad.

Source: VFS app (`opt/apps/markdown-reader/main.js`, parser `markdown.js`)

### `ui.dashboard(body, props)`

Dashboard bookmark and widget manager.

Source: VFS apps (dashboard.html / dashboard.js)

### `ui.python(body, props, filePath?)`

Python REPL powered by Pyodide. If `filePath` is given, runs the file on open.

Source: VFS app (python.html / python.js)

### `ui.task-manager(body, props)`

Task Manager. Lists systemd (PID 1), the open windows and the systemd services, sortable, searchable, flat or as a tree. A details pane shows a window (`process.focus`), ends it (`process.kill`) or force quits it (`process.sigkill`, after a confirmation). For a service it can start, stop or restart it, switch "Start at boot" (`systemd.enable`/`disable`) and show its log (`systemd.journal`). The Performance tab charts the desktop's JS heap, responsiveness (timer delay and long tasks) and frame rate over the last minute, and shows storage use.

Source: registry app (`/opt/apps/task-manager/main.js`)

### `ui.csv-viewer(body, props, path?)`

Spreadsheet: view and edit a CSV or TSV file (`path`), or start with the welcome screen (New, Open, unsaved drafts, recent files) when there's none. It's the system default for `.csv` and declares `.csv` and `.tsv` (`fileExtensions`).

- A cell grid that renders only the rows and columns in view, with an optional frozen header row (guessed on open, remembered per file).
- Type to edit, or use the formula bar. Copy, cut and paste use tab-separated text. Undo and redo. Rows and columns can be inserted and deleted.
- Formulas (`=A1*2`, `=SUM(B2:B9)`, `=IF(C2>10,"big","small")`, …) run on the app's own parser, never `eval`. References follow inserted and deleted rows and columns and pasted cells.
- Sorting by a column is an undoable edit. Column filters (`>5`, `=exact`, `<>x`) and a search narrow the rows shown, but Save always writes every row.
- A file keeps its delimiter, line endings and BOM. Unsaved edits are kept as a draft in `~/.local/share/spreadsheet/recovery` and offered back when the file opens again.

Source: registry app (`/opt/apps/csv-viewer/main.js`)

### `ui.remote-machines(body, props)`

Remote Machines: machines reached over SSH through the workspace-ssh bridge on your computer. It opens in a 1040×680 glass window that follows the OS light / dark appearance.

- Saved machines, each with its host key confirmed on first contact. Sign-ins are encrypted in this browser when remembered.
- A file browser with sorting, a filter, keyboard selection, uploads and downloads, and copies to and from Files. A connected machine is also mounted at `/mnt/ssh/<name>`.
- Terminals on the machine or inside its LXD / Incus containers. Container start, stop and restart.
- A live monitor (CPU, memory, swap, disk, network, load, each core, busiest processes) for Linux machines.

See `documentation/apps/remote-machines.md`.

Source: registry app (`/opt/apps/remote-machines/main.js`)

### `remote-machines.web()`

Registered by Remote Machines' page while its window is open (`callable: false`). Returns `{ alive, machines, open, configure,
close, show }`, through which the Web Browser opens sites through a machine. See `documentation/apps/web-browser.md`.

Source: registry app (`/opt/apps/remote-machines/main.html`)

### `ui.web-browser(body, props, url?)`

Web Browser: any web site in a window, with tabs, fetched by wos-proxy on this computer (`/web`), by a machine in Remote
Machines, or framed directly. Each proxied site runs at its own `http://<id>.localhost:<port>` origin. A `url` opens as a tab
in the last used window (`reuseWindow`). See `documentation/apps/web-browser.md`.

Source: registry app (`/opt/apps/web-browser/main.js`)

### `ui.dev-utils(body, props, tool?, a?, b?)`

Dev Utils: JSON, Diff, Base64, URL, JWT, hashes, UUIDs, timestamps, colors, images and PDFs. Only `'diff'` is accepted
as `tool`: it opens the Diff tool on the vfs file `a` and compares it with `b`, or asks for the other file in the system
file dialog. Files' "Compare with…" calls it this way.

Source: registry app (`/opt/apps/dev-utils/main.js`)

### `ui.bookmarks(body, props)`

Bookmarks manager for browser-style bookmarks stored in the VFS.

Source: VFS app (bookmarks.js)

### `ui.imageviewer(body, props, path?)`

Image viewer. Opens an image file from the VFS.

Source: VFS app (imageviewer.js)

### `ui.xml-parser(body, props, file?)`

XML Viewer: the file's tree beside its source (editable), linked both ways, with well-formedness problems (line and column), a tree filter, Format, Minify and Save. Without a file it starts empty for pasting. Declares `.xml`, `.xsd`, `.xsl`, `.xslt`, `.plist`, `.rss`, `.atom`, `.svg` and `.xhtml`.

Source: `src/apps/xml-parser/` (`parser.ts` is the parser, unit-tested in `parser.test.ts`)

### `ui.view-commands(body, props)`

Lists all currently registered commands with their names, icons, and titles.

Source: `src/modules/index.tsx`

### `webamp(body, props, ...paths)`

Webamp, a Winamp-style music player drawn on the desktop (its OS window closes at once). With no
path it opens with the demo playlist; with vfs audio files or folders it plays them. Declares the
audio extensions, so Files lists it under Open with.

Source: VFS app (`/opt/apps/wamp-client/main.js`, registry id `wamp-client`)
