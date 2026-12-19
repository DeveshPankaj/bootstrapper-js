// Spatial glass design tokens (visionOS-like), for compiled code: the layout's
// desktop surfaces (context menus, toasts, widget cards) and compiled glass apps
// (Notepad, XML Viewer). The same --vs-* values are copied into the vfs glass apps
// (Settings, Files, App Manager, Terminal, Image Viewer, App Drawer, Spotlight,
// Audio Player); keep them in step.
//
// Light/dark: `data-appearance` on the document root, set by src/system/appearance.ts
// on the desktop document and by each app on its own document (followAppearance).
import type { Platform } from './index'

export const GLASS_TOKENS_CSS = `
:root {
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
  --vs-mono: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, "Courier New", monospace;
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.09);
  --vs-sidebar: rgba(255, 255, 255, 0.045);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-track: rgba(255, 255, 255, 0.21);
  --vs-strong: rgba(255, 255, 255, 0.94);
  --vs-on-strong: #1c1c1e;
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.82);
  --vs-dialog-bg: rgba(54, 54, 60, 0.88);
  --vs-surface: rgba(64, 64, 72, 0.58);          /* floating glass on the desktop */
  --vs-surface-rim: rgba(255, 255, 255, 0.18);
  --vs-surface-shadow: 0 18px 50px rgba(0, 0, 0, 0.28);
  --vs-link: #7cc7ff;
  --vs-danger: #ff7a70;
  --vs-success: #5ee28a;
  --vs-warning: #ffcc66;
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.56);
  --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.06);
  --vs-stroke: rgba(0, 0, 0, 0.07);
  --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-sidebar: rgba(255, 255, 255, 0.28);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-track: rgba(0, 0, 0, 0.14);
  --vs-strong: #1c1c1e;
  --vs-on-strong: #ffffff;
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.88);
  --vs-dialog-bg: rgba(246, 246, 249, 0.92);
  --vs-surface: rgba(255, 255, 255, 0.62);
  --vs-surface-rim: rgba(255, 255, 255, 0.70);
  --vs-surface-shadow: 0 18px 50px rgba(0, 0, 0, 0.14);
  --vs-link: #0a64d6;
  --vs-danger: #d70015;
  --vs-success: #1f8a3b;
  --vs-warning: #a35200;
}
`

/** Material Symbols as `<span class="ms">name</span>`, for compiled apps' own documents. */
export const ICON_FONT_CSS = `
@font-face {
    font-family: 'Material Symbols Outlined';
    font-style: normal;
    font-weight: 100 700;
    src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
    font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; font-size: 18px; line-height: 1;
    letter-spacing: normal; text-transform: none; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
    font-variation-settings: 'FILL' 0, 'wght' 300; user-select: none; display: inline-block; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
`

/** Thin, token-coloured scrollbars for a glass page. */
export const GLASS_SCROLLBAR_CSS = `
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { background: var(--vs-scroll); border-radius: 999px; border: 3px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-track { background: transparent; }
`

/**
 * Keeps `data-appearance` on `doc`'s root in step with the user's light/dark mode.
 * Returns the unsubscribe function (also called when the document's window goes away).
 */
export const followAppearance = (platform: Platform, doc: Document): (() => void) => {
  const sub = platform.host.appearance$?.subscribe(a => doc.documentElement.setAttribute('data-appearance', a))
  const stop = () => sub?.unsubscribe()
  doc.defaultView?.addEventListener('pagehide', stop)
  return stop
}
