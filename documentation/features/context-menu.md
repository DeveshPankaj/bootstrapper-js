# Desktop context menu

Right-clicking the desktop shows the menu described in `/etc/contextmenu.json`. The layout reads the file on
every right-click, so a saved change shows on the next one. **Settings › Context Menu** edits it visually.

## The file

A JSON array of items. Every item has an `id`, a `type` and a `title`, and may have an `icon` (a
[Material Symbols](https://fonts.google.com/icons) name such as `folder`, `^[a-z0-9_]{1,40}$`).

| Item | Fields | What it does |
|---|---|---|
| App | `"command": "ui.terminal", "window": true`, optional `"args": ["…"]` | Opens the command in a new window (`host.openWindow`) |
| File | `"open": "/home/user1/notes.txt"` | Opens the path like a double-click in Files (`host.exec`, the open policy of decisions.md D10): folders in Files, files in their viewer; scripts run only in `/bin`, `/usr/bin` and `/opt/apps` |
| Script | `"cmd": "service('root', 'exec') ($args[0])", "args": ["/path/script.js"]` | Runs the script without asking (the editor's "Run the script instead of opening it") |
| Command | `"cmd": "…"`, optional `"args"` | Runs the DSL string (`execCommand`). Values reach it only as `$args`, never spliced into it (audit KRN-3) |
| Call | `"command": "name"` without `window`, optional `"args"` | Calls a registered command (`host.callCommand`) |
| Submenu | `"type": "submenu", "children": [...]` | Its items open in a flyout panel beside the menu |
| Section | `"type": "group", "children": [...]` | Its items show inline under a small heading. Only App/File/Command items are shown in a section |
| Divider | `"type": "divider"` | A separator line |

`type` is `"action"` for App, File, Script, Command and Call. When an item has more than one of these
fields, `command` wins, then `open`, then `cmd` (`runContextMenuItem`, `src/core/layout/contextmenu.tsx`).

Limits, applied when the layout reads the file (`toEntry` in `src/core/layout/index.tsx`):
- Submenus nest at most `MAX_SUBMENU_DEPTH` (4) levels; a deeper submenu shows "Empty".
- An `icon` that isn't a valid name is dropped, and so is an `open` that isn't an absolute path.
- An empty or invalid file gives the built-in menu: Explorer, Settings, Terminal.

The file is user-editable (`force_reload: false`), so boot never replaces an existing copy. A new profile
gets the shipped `docs/public/mount/etc/contextmenu.json`, which uses every kind of item except Command.

## Rendering

- `src/core/layout/contextmenu.tsx` renders the menu. Items go through the item template
  `/usr/lib/ui/menuItem.js`, loaded from the static copy (audit BOOT-11). Submenu rows, sections and flyout
  panels are compiled code.
- `.contextmenu` is only the positioned shell. The glass is on its panels: `.ctx-panel` for the menu and
  `.ctx-panel.ctx-flyout` for each open submenu (`src/core/layout/styles/contextmenu.ts`). A flyout can't
  sit inside the scrolling menu panel, which would clip it, and the shell has no `backdrop-filter`, so each
  panel blurs the desktop itself.
- A flyout opens to the right of its panel, or to the left when it would leave the window, and moves up
  to stay inside it. Pointing at a submenu row opens it after 90 ms, and pointing at another row closes it
  after 250 ms, so the pointer can cross a neighbouring row. Clicking a submenu row also opens it (touch).
- Icons are drawn from `data-icon` by CSS (`.ctx-icon::before { content: attr(data-icon) }`), so a button's
  text stays its title. When some item in a panel has an icon, the others get a blank spacer and the
  titles line up.

## Settings › Context Menu

`docs/public/mount/etc/settings/12-context-menu.js`:
- **Items:** a tree. Add App, File, Command, Submenu or Divider. A new item goes into the selected submenu,
  or after the selected item. Items move with the arrow buttons, Alt+↑/↓, "Move into" and "Move out", or by
  dragging (onto a submenu row puts an item inside it). The editor refuses moves the desktop couldn't show:
  a submenu nested too deep, or a non-action in a section.
- **Editing:** the selected row opens an editor underneath it, with these fields:
  - title and icon (a searchable picker; any Material Symbols name can be typed);
  - for an App, the installed apps, Notepad and Browser, or any command. Settings gets a list of its pages;
  - for a File, Choose File / Choose Folder and a line saying what will open it;
  - for a Command, the DSL with examples, a syntax check, and arguments.

  "Try It" runs the item.
- **Preview:** a copy of the desktop menu that updates on every change. Pointing at a submenu opens it,
  clicking an item selects it, and the submenus holding the selected item stay open. In a narrow window it
  sits above the tree, and in a wide one beside it.
- **Problems** are marked in the tree and listed in the editor: no title, no app chosen, an app that isn't
  installed, a missing file, a syntax error, an empty or too-deep submenu.
- **Saving:** Undo / Redo, Save (⌘/Ctrl+S), Revert, Edit as JSON, and Restore the Default Menu (loads the
  shipped file as unsaved changes). Unsaved work survives switching Settings pages. Fields the editor
  doesn't know are kept.
- **File format:** one line per item. A file that isn't valid JSON is reported, with a way to start from
  the default menu or fix the JSON.

Test: `testing/scripts/test-context-menu-editor.mjs` (70 checks, in `run-regressions.mjs`). Playwright's
`dragTo` starts no HTML5 drag inside the Settings frame, so the test fires the drag events itself
(`dragRow`).
