# Platform & Host API

**Sources:** `src/shared/index.ts`

The `Platform` and `Host` classes form the backbone of the bootstrapper-js module system. Every compiled bundle and every VFS script gets a `Platform` instance. All `Platform` instances share a single `Host` singleton that owns the command registry, widget registry, and the virtual filesystem.

---

## Platform class

Accessed as `window.platform` inside any VFS script, or via `Platform.getInstance()` in compiled TS modules.

```javascript
// Inside a VFS script (e.g. /etc/widgets/clock.js or /opt/apps/file-explorer/main.js):
const platform = window.platform;
// or equivalently:
const platform = Platform.getInstance();
```

### Properties

| Property | Type | Description |
|---|---|---|
| `platform.host` | `Host` | The shared Host singleton. Same instance across all Platform objects in the page. |
| `platform.window` | `Window` | The browser Window object this Platform was created in. For VFS scripts run via `execString`, this is the *real* top-level window. |
| `platform.userPref` | `UserPreference` | User preferences helper (wallpaper, etc.). See [user-preferences.md](user-preferences.md). |
| `platform.name` | `string` | Unique module name string (e.g. `"root"`, `"001-core.layout"`, or the VFS filepath alias for dynamically executed scripts). |
| `platform.cwd` | `string` | Current working directory for this platform context. Used by `require()` to resolve `./` relative paths. |
| `platform.events$` | `Observable<PlatformEvent>` | RxJS observable emitting platform lifecycle events. |
| `platform.requestedServices` | `Set<string>` | Services this platform has requested via `getService`. Read by the task manager to show per-process service usage. |

### Methods

#### `platform.register(serviceName, value)`

Register a named value so other modules can look it up via `getService`.

```javascript
platform.register('terminal', terminalInstance);
platform.register('myService', { doThing() { ... } });
```

#### `platform.getService<T>(serviceName)` → `T | undefined`

Look up a service by name. Checks this Platform's own map first, then falls back to the root platform's map (via `host.getService('root', serviceName)`). Logs the lookup to console. Marks `serviceName` in `requestedServices`.

```javascript
const fs = platform.host.getFS();
const terminal = platform.getService('terminal');
```

#### `platform.getServiceSync<T>(serviceName)` → `T | undefined`

Synchronous service lookup in this Platform's own map only — does not check other modules. Used internally for cross-module resolution without logging.

#### `platform.getServiceList()` → `string[]`

Returns an array of service names registered on this Platform instance.

#### `platform.require(filepath, by?, _platform?)` → `module.exports`

Load and execute a VFS JS/TS/TSX file, returning its `module.exports`. Supports:
- Absolute VFS paths: `platform.require('/usr/lib/ui/menuItem.js')`
- Relative paths (resolved from `cwd`): `platform.require('./utils.js')`
- `/(sw)/` prefix (stripped automatically): `platform.require('/(sw)/usr/lib/ui/menuItem.js')`
- HTTPS URLs (fetched, Babel-transformed, executed): `platform.require('https://example.com/lib.js')`

The file is Babel-transpiled (env + react + typescript, commonjs modules) before execution. The returned value is `module.exports` from the executed module.

```javascript
const { menuItem } = platform.require('/usr/lib/ui/menuItem.js');
```

---

## Host class

Accessed as `platform.host`. The Host is a singleton shared by all Platform instances — every command/widget/settings-section registered anywhere is visible everywhere.

### Observable properties

| Property | Type | Description |
|---|---|---|
| `platform.host.commands$` | `Observable<Command[]>` | Emits the full command array whenever any command is registered or removed. |
| `platform.host.widgets$` | `Observable<WidgetDef[]>` | Emits when widgets are registered or removed. |
| `platform.host.settingsSections$` | `Observable<SettingsSectionDef[]>` | Emits when settings sections are registered or removed. |

### Command methods

#### `platform.host.registerCommand(name, callback, meta?)` → `{ remove() }`

Register a named command. New registrations are **prepended** to the command list, so the most-recently-registered command with a given name wins. A name belongs to whoever registered it first: another owner can't replace it unless that registration has `meta.fallback: true` (audit KRN-10). A console warning is emitted if a command with the same name is already registered.

```javascript
const { remove } = platform.host.registerCommand('my-command', (arg1, arg2) => {
  // handle the command
}, { icon: 'star', title: 'My Command' });

// To unregister:
remove();
```

The `meta` object is stored on the command and used by the window manager and the shell:

| Key | Meaning |
|---|---|
| `icon`, `title`, `fullScreen` | The window's icon, title and starting size. |
| `fileExtensions` | File types the app opens (Open with, and the default for types without a system handler). |
| `urlPatterns` | Web links the app can open ("Open in …"). |
| `deepLink` | Reachable from `#open=` and `?app=` links. |
| `fileManager: true` | A file manager, listed in Settings › Managers (see `getFileManager`). |
| `reuseWindow(...args)` | Called before a new window opens; return the pid of one of this app's open windows that took the request (it's brought to the front), or nothing to open a new window. Notepad uses it. |

#### `platform.host.getCommand(name)` → `Command | undefined`

Look up a command by name. Uses `.find()` on the prepended list, so returns the most recently registered one. A retired name (`ui.file-explorer`) returns the command that replaced it (`explorer`).

```javascript
const cmd = platform.host.getCommand('ui.notepad');
if (cmd) cmd.exec(body, props, '/path/to/file.txt');
```

#### `platform.host.callCommand(name, ...args)`

Call a command by name with arguments. Logs a warning and returns if the command is not found.

```javascript
platform.host.callCommand('notify', { title: 'Hello', body: 'World' });
platform.host.callCommand('set-appearance-mode', 'dark');
platform.host.callCommand('process.kill', 42);
```

#### `platform.host.openWindow(name, ...args)` / `platform.host.openNewWindow(name, ...args)`

Open an app's window; arguments travel as values. `openWindow` lets an app with `meta.reuseWindow` take the request into a window it has open, and sends `explorer` with a folder to the default file manager. `openNewWindow` always opens a new window. Both wait for the command if a background bundle or app is still loading.

#### `platform.host.getFileManager()` → `string` / `platform.host.getFileManagers()`

The command that opens folders: the file manager picked in Settings › Managers (`fileManager` in `/etc/managers.json`) while it's installed and declares `fileManager: true`, else `'explorer'` (Files). `getFileManagers()` lists `{ name, title, icon }` for every file manager.

#### `platform.host.showFileDialog(options?)` → `Promise<string | string[] | null>`

The system file dialog. Apps ask it for a path instead of drawing their own file browser. It's drawn on the desktop over the asking window and resolves to the chosen path, an array with `multiple`, or `null` when the user cancels. It only returns paths: reading or writing the file is the app's job, and nothing in the dialog opens or runs a file.

| Option | Meaning |
|---|---|
| `mode` | `'open'` (default), `'save'` (a folder and a name; asks before replacing a file) or `'folder'` |
| `title`, `message` | The heading, and an optional line under it |
| `start` | The folder it opens in. Default: where the last dialog's answer was, else `~` |
| `extensions` | Files that can be picked (`['.md', '.markdown']`). Others are listed but dimmed. Save appends the first one to a name without it |
| `typeLabel` | What those files are called in the footer ("Markdown files") |
| `name` | Save: the suggested name. The part before the extension is selected |
| `confirmLabel` | The main button. Default: Open, Save or Choose |
| `multiple` | Open: ⌘-click and ⇧-click pick several files |
| `folders` | Open: a selected folder can be picked too (a double-click still goes into it). With `multiple`, files and folders mix |
| `anchor` | An element or window of the app. The dialog sits over that window and gives focus back to it |

```javascript
const path = await platform.host.showFileDialog({
    title: 'Open a Spreadsheet', extensions: ['.csv', '.tsv'], typeLabel: 'CSV and TSV files', anchor: rootElement,
});
if (path) openFile(path);

const target = await platform.host.showFileDialog({ mode: 'save', name: 'Untitled.csv', anchor: rootElement });
```

The dialog keeps its last folder, recent folders and the hidden-files toggle in `~/.local/share/file-dialog/state.json`. Tests drive it with `testing/scripts/lib/file-dialog.mjs`.

#### `platform.host.registerAgentTool(tool)` → `{ remove }`

Offers a tool to browser agents (WebMCP). Reference: [features/webmcp.md](../features/webmcp.md#tools-of-apps).

### Widget methods

#### `platform.host.registerWidget(name, render, meta?)` → `{ remove() }`

Register a desktop widget. Widgets are rendered onto the desktop by the layout system.

```javascript
const { remove } = platform.host.registerWidget(
  'clock',
  (container, api) => {
    container.textContent = new Date().toLocaleTimeString();
    const id = setInterval(() => {
      container.textContent = new Date().toLocaleTimeString();
    }, 1000);
    api.onDestroy(() => clearInterval(id));
  },
  { label: 'Clock', icon: 'schedule' }
);
```

The `render` function receives:
- `container` — `HTMLElement` to render into
- `api` — `WidgetApi` with `api.platform` and `api.onDestroy(cb)`

#### `platform.host.registerSettingsSection(name, render, meta?)` → `{ remove() }`

Register a custom settings page. See [settings-sections.md](settings-sections.md) for full details.

### Execution methods

#### `platform.host.exec(platform, filepath, ...args)`

Execute a VFS file by its extension. Routing table:

| Extension | Action |
|---|---|
| `.js` | `execString(source, '/(sw)' + filepath)` |
| `.run` | `execCommand(source, platform, ...args)` |
| `.html`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.ico`, `.avif` | Opens with `ui.iframe` |
| `.txt`, `.ts` (no ext) | Opens with `ui.notepad` |
| `.md` | Opens with `ui.markdown` |
| directory | Opens with `explorer` |

```javascript
platform.host.exec(platform, '/opt/apps/file-explorer/main.js');
platform.host.exec(platform, '/home/user1/initd.run');
```

#### `platform.host.execString(source, filenameAlias?, _platform?)` → `module.exports`

Babel-transpile (env + react + typescript, commonjs) and execute a JS/TS/TSX source string. Returns the `module.exports` of the executed code.

**The `window` shim:** Inside the executed code, `window` is `{ platform: newPlatform, document, top }` — not the real `window`. Use `window.platform` to get the Platform for the current script. `top` is the real top-level window.

**`Buffer` availability:** `Buffer` is available as a bare global (resolves via webpack's Node polyfill) even though it is not in the `window` shim. Use `Buffer.from(arrayBuffer)` when writing binary data with `fs.writeFileSync`.

**Source maps:** Source maps are generated and embedded as base64 data URIs so errors in VFS scripts point to their filename alias in browser devtools.

```javascript
const source = fs.readFileSync('/opt/window-manager.js', 'utf-8');
const exports = platform.host.execString(source, '/opt/window-manager.js');
exports.setupWindow({ container, head, iframe, command, settings });
```

#### `platform.host.execCommand(commandStr, platform, ...args)` → `Promise`

Execute a DSL command string in an async IIFE context. The following identifiers are in scope:

| Identifier | Value |
|---|---|
| `service(moduleName, serviceName)` | Look up a service from another module |
| `command(commandName)` | Look up a registered command by name |
| `$args` | The `args` array passed to `execCommand` |
| `platform` | The `Platform` instance passed as second argument |

The command string runs as an async IIFE so it can `await` — callers can await the returned Promise for async commands.

```javascript
// Open a window:
platform.host.execCommand(
  "service('001-core.layout', 'open-window') (command('ui.notepad'), '/etc/wm/config.json')",
  platform
);

// Open the file explorer for a directory:
platform.host.execCommand(
  `service('001-core.layout', 'open-window') (command('explorer'), '/home/user1')`,
  platform
);
```

#### `platform.host.getFS()` → `typeof fs`

Returns the BrowserFS filesystem instance (the `AsyncMirror`-backed synchronous API). Also marks `'fs'` in the calling platform's `requestedServices`.

```javascript
const fs = platform.host.getFS();
const contents = fs.readFileSync('/home/user1/.bash_history', 'utf-8');
fs.writeFileSync('/tmp/output.txt', 'hello world');
```

`/mnt/objects` is Object Storage: every bucket is a folder there, and its files stay on disk (see `getObjectStorage()` below). Beyond Node's `fs`, the object also has:

| Method | Notes |
|---|---|
| `fs.openAsBlob(path, { type })` → `Promise<File>` | A file under `/mnt/objects` read from disk as it's used, at any size (for `<video>`, uploads); other files as a `File` of their bytes |
| `fs.openReadStream(path, { signal })` → `Promise<{ size, stream }>` | The file as a `ReadableStream` of `Uint8Array`s, made in the kernel's realm (so `putObject` takes it). Under `/mnt/objects` from disk; on a mount whose backend has `openReadStream` (Remote Machines' `/mnt/ssh`) from where the file lives, without a copy in the vfs; elsewhere the file's bytes. Use it to copy into Object Storage |
| `fs.readdirFresh(path)` → `Promise<string[]>` | A folder's names once a lazy mount has listed it in full (its backend's `readdirFresh`); `readdirSync` elsewhere |
| `fs.whenFlushed(timeoutMs = 30000)` → `Promise<boolean>` | `true` once every change is written to IndexedDB and Object Storage, `false` if the time ran out first. Await it before reloading the page right after many writes |
| `fs.mount(path, backend)`, `fs.umount(path)`, `fs.createBackend(name, opts)` | Graft another BrowserFS backend into the tree (the WebRTC app's remote folders) |

#### `platform.host.getObjectStorage()` → `ObjectStorageApi | undefined`

Returns Object Storage, an asynchronous S3-style store that keeps its data on disk. Use it for files too big for the vfs, which holds everything in memory. Every bucket is also the vfs folder `/mnt/objects/<bucket>`, so `fs` reads and writes its objects as files. A key that can't be a path (`a//b`, `../x`) is only in the API. Check `isSupported()` before using it.

```javascript
const objects = platform.host.getObjectStorage();
await objects.createBucket('videos');
await objects.putObject('videos', 'trip/day1.mp4', file);
const { body } = await objects.getObject('videos', 'trip/day1.mp4'); // a disk-backed File
objects.pathOf('videos', 'trip/day1.mp4');                         // '/mnt/objects/videos/trip/day1.mp4'
objects.locate('/mnt/objects/videos/trip/day1.mp4');               // { bucket: 'videos', key: 'trip/day1.mp4' }
```

Reference: [Object Storage](../features/object-storage.md).

#### `platform.host.getModulePlatform(name)` → `Platform | undefined`

Look up a module's Platform instance by its module name. Used by the task manager to inspect `requestedServices` for a running process.

```javascript
const proc = platform.host.getModulePlatform('001-core.layout');
console.log(proc?.requestedServices);
```

---

## Type definitions

### `PlatformEvent`

```typescript
type PlatformEvent = {
  type: string;        // e.g. 'loaded', 'core.module-loaded'
  service?: { namespace: string; name: string };
  payload: any;
  module?: Module;
};
```

### `Command`

```typescript
type Command = {
  name: string;
  exec: (...args: unknown[]) => void;
  servicePlatformName: string;   // module name of the registering platform
  meta: Record<string, unknown>; // e.g. { icon, title, fullScreen }
};
```

### `WidgetDef`

```typescript
type WidgetDef = {
  name: string;
  render: (container: HTMLElement, api: WidgetApi) => void | (() => void);
  servicePlatformName: string;
  meta: Record<string, unknown>;
};
```

### `WidgetApi`

```typescript
type WidgetApi = {
  platform: Platform;
  onDestroy: (cb: Function) => void;
};
```

### `SettingsSectionDef`

```typescript
type SettingsSectionDef = {
  name: string;
  render: (container: HTMLElement, api: SettingsSectionApi) => void | (() => void);
  servicePlatformName: string;
  meta: Record<string, unknown>; // { label, icon }
};
```

### `SettingsSectionApi`

```typescript
type SettingsSectionApi = {
  platform: Platform;
  onDestroy: (cb: Function) => void;
};
```

### `UICallbackProps`

See [props.md](props.md) for the full props object passed to window app exec callbacks.

---

## Usage examples

### Widget script (`/etc/widgets/clock.js`)

```javascript
// This file is loaded by remote.ts's loadWidgets() via execString.
// window.platform is the Platform for this script.

const { remove } = platform.host.registerWidget(
  'clock',
  (container, api) => {
    container.style.cssText = 'font-size:1.2rem;color:#fff;padding:0.5rem;';
    const update = () => { container.textContent = new Date().toLocaleTimeString(); };
    update();
    const id = setInterval(update, 1000);
    api.onDestroy(() => clearInterval(id));
  },
  { label: 'Clock', icon: 'schedule' }
);
```

### Reading user preferences in a VFS script

```javascript
const wallpaper = platform.userPref.getWallpaper();
platform.userPref.setWallpaper('/(sw)/home/user1/photos/bg.jpg');
```

### Registering a command from `initd.run` or a boot script

```javascript
// /opt/apps/file-explorer/main.js (loaded as a CORE_APP by pkg-manager/loader.js)
const { remove } = platform.host.registerCommand('explorer', (body, props, path) => {
  // render file explorer into body
}, { icon: 'folder', title: 'Files', fileManager: true });
```

### Cross-module service lookup

```javascript
// Get the 'open-window' service registered by 001-core.layout:
const openWindow = platform.host.getService('001-core.layout', 'open-window');
const notepadCmd = platform.host.getCommand('ui.notepad');
openWindow(notepadCmd, '/home/user1/notes.txt');
```
