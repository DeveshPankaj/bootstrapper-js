# Layout System

**Source:** `src/core/layout/index.tsx`

## Overview

The layout system is a CSS Grid–based desktop shell with one layout: the floating dock over the content area (`DESKTOP_LAYOUT` in `layout/index.tsx`). The dock itself is a sandboxed frame the layout puts over the desktop; its style, look and items are in Settings › Dock (see [dock](../features/dock.md)).

There used to be four layouts (Floating Dock, a top header, a left bar and a bottom taskbar), chosen in Settings › Layout and stored in `/etc/wm/layouts.json` and `/etc/wm/config.json`, with a `set-layout` command. They were retired: the page, the two files and the command are gone, and copies of the files left in an older profile are not read.

## Grid areas

The grid's `grid-template-areas` names five areas:

| Area | Role |
|---|---|
| `header`, `left-nav`, `right-nav`, `footer` | Empty edges of the grid |
| `content-area` | Desktop icons, widgets and app windows |

`LayoutShell` renders a `<div>` for each of these and no others. A div for an area the template doesn't name would be an unassigned grid item, which the browser places in extra implicit tracks that overflow the grid.

## CSS Grid gotcha

The `.content-area` must have:
```css
min-height: 0;
min-width: 0;
overflow: hidden;
```

Grid items default to `min-height: auto`, which lets content dictate track size and can push the grid beyond `1fr` bounds. `min-height: 0` overrides this.

## Desktop icons

`ListDirComponent` from `src/core/layout/desktop-fallback.tsx` renders the desktop icon grid inside `.content-area`. Its `.desktop-icons` wrapper must use `height: 100%` (not `100vh`) to stay inside the grid track.

## Wallpaper

The wallpaper is a CSS `background-image` on `.layout-default`. Because the constructable stylesheet's `url()` requests are not intercepted by the service worker, wallpaper files are read directly from the VFS and converted to blob URLs rather than using `/(sw)/...` URLs.
