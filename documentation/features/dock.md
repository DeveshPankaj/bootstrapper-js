# Dock

The dock is a bar of launch items and open windows at the edge of the desktop. **Settings › Dock**
(`/etc/settings/14-dock.js`) picks its style, its colors and what it holds.

## Styles

`/etc/managers.json` `dockManager` names the style: `default`, `macos`, `windows`, `gnome`, `sidebar`,
`minimal` or `none`. Each style is `/opt/apps/dock/<id>.html`, opened by the layout (`open-vfs-dock`) as an
opaque sandboxed frame (`sandbox="allow-scripts allow-forms allow-modals"`). The frame reaches the layout
only over the IPC bus, with these calls:

| Call | What it does |
|---|---|
| `wm.getWindows`, `wm.toggleWindow` | Lists the open windows; shows, hides or raises one |
| `wm.getLaunchItems` | The dock items, as plain data (see "Items") |
| `wm.launch { id }` | Runs one dock item (`{ name }` still works for an app item) |
| `dock.registerSettings` | Publishes the style's settings schema to Settings › Dock |
| `fs.readText` | Reads only its own `/etc/dock/<id>.json` |

It receives the events `wm.windowsChanged`, `wm.launchItemsChanged`, `dock.settingChanged` and
`ui.appearance` (`'light'` or `'dark'`).

"Keep windows above the dock" (`occupyBottom` in `/etc/managers.json`, `set-dock-occupy`) reserves the
dock's height, so windows never go behind it.

## Colors

Every style has a **Colors** setting:
- **Follow theme** (default): the dock is light or dark with the rest of the desktop, the mode picked in
  Settings › Window Manager › Themes › Appearance. Each style keeps its own look; its CSS variables
  (`--dock-bg`, `--dock-fg`, …) have a `:root[data-appearance="light"]` set.
- **Custom**: a background color (`bg-color`, `#rrggbb`) and its opacity (`bg-alpha`). The icons take the
  tone that contrasts with it (light icons on a dark color, dark on a light one).

Settings are saved per style in `/etc/dock/<id>.json`. A file saved before Colors existed, with an `rgba()`
`bg-color`, is read as Custom with that color and opacity.

The style's own settings (corner radius, opacity, icon size, …) sit next to Colors. A setting with
`when: { key, value }` shows only while that other setting has that value.

## Items

`/etc/taskbar.json` holds the items as `{ "pinned": [ ... ] }`, in the desktop context menu's item format
(see [context-menu.md](context-menu.md)):

| Item | Fields | What a click does |
|---|---|---|
| App | `"ui.terminal"` (a bare command name), or `{ "command": "ui.terminal", "window": true, "args"?: [...] }` | Shows the app's window, or opens one |
| File | `{ "open": "/home/user1/notes.txt" }` | Opens it like a double-click in Files (`host.exec`, decisions.md D10) |
| Command | `{ "cmd": "service('root', 'exec') ($args[0])", "args"?: [...] }` | Runs the DSL string; values only as `$args` (audit KRN-3) |
| Call | `{ "command": "set-appearance-mode", "args"?: [...] }` (no `window`) | Calls the command |
| Divider | `{ "type": "divider" }` | A separator |

Items may also have `id`, `title` and `icon` (a Material Symbols name). There are no submenus or groups.
The file is user-editable (`force_reload: false`); a new profile gets the shipped copy.

`src/core/layout/dock-items.ts` (`parseDockEntries`) reads the file. Anything that isn't an item is
dropped. Each item gets a unique id: its own `id` when it is a plain token, otherwise `item-<index>`.

**Docks run only what is in the dock (audit WIN-7).** `wm.getLaunchItems` gives a dock
`{ id, kind, name, label, icon }`: `name` is the command of an app item (to match it to its windows) and
empty otherwise, with no DSL, args or paths. `wm.launch` names an item by its id; the layout reads the file
again and runs that item (`runDockItem`). An id that isn't in the file is refused.

An app that hasn't registered yet (apps register in the background after the desktop appears) is opened
once its command registers, for up to 15 s (`whenCommand`).

The layout posts `wm.launchItemsChanged` when the items change: when Settings › Dock saves (it calls
`reload-dock-items`), and when an app registers or goes away (labels and icons come from the app).

## Settings › Dock

The items editor works like the context menu editor: a list with an inspector, Add App / File / Command /
Divider, drag to reorder (or `Alt ↑/↓`), Duplicate, Remove, Try It, undo and redo, Revert, Edit as JSON and
Restore the Default Dock (the shipped `/public/mount/etc/taskbar.json`). A preview shows the dock as it
will look. Save writes one item per line, and plain apps as bare names.

## Tests

- `testing/scripts/test-dock-settings.mjs`: colors (theme, custom, old saved files), the editor (add a
  file and a divider, save, the dock shows them, a click opens the file) and WIN-7.
- `src/core/layout/dock-items.test.ts`: the item parser.
- `testing/scripts/security/verify-layout-frames.mjs`: the dock frame's IPC limits.
