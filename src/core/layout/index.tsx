import { BehaviorSubject, debounceTime, filter } from 'rxjs'
import { Command, FileDialogOptions, Platform } from '@shared/index'
import { readJsonFile, writeJsonFile, ensureDir } from '@shared/fs-utils'
import { LAYOUTS_PATH, LAYOUT_CONFIG_PATH, WM_CURRENT_PATH, WM_THEMES_DIR, WM_DEFAULT_THEME_PATH, WM_DIR, WIDGET_POSITIONS_PATH, WIDGETS_CONFIG_PATH } from '@shared/constants'
import { createRoot } from 'react-dom/client'
import React from 'react'
import { Taskbar } from './commands'
import { ContextMenu, ContextMenuItem, isMenuIconName, MAX_SUBMENU_DEPTH, runContextMenuItem } from './contextmenu'
import { DockEntry, DOCK_ITEMS_PATH, DEFAULT_DOCK_PINNED, parseDockEntries, fileIconFor, defaultDockLabel } from './dock-items'
import { DESKTOP_CONTAINER_CLASS, WINDOWS_CONTAINER_CLASS, WindowManager, windowsSubject, safeIconName, TaskbarWindowInfo, preloadWindowManagerCode } from '../window-manager'
import { getSystemModule, loadSystemModule } from '../../system/static-code'
import { registerWindowIpcHandlers } from '../ipc'
import type { IpcFramePolicy } from '../../kernel/ipc-bus'
import { LayoutManager } from '../../system/layout-manager'
import { DesktopManager } from '../../system/desktop-manager'
import { FileType } from '../../shared/types'
import { ListDirComponent } from './desktop-fallback'
import { Header } from './header'
import { RESET_CSS, MATERIAL_SYMBOLS_CSS } from './styles/base'
import { layoutCss } from './styles/layout'
import { updateAmbientColor } from './ambient-color'
import { WINDOW_CSS } from './styles/window'
import { TASKBAR_CSS } from './styles/taskbar'
import { WIDGETS_CSS } from './styles/widgets'
import { CONTEXTMENU_CSS } from './styles/contextmenu'
import { GLASS_TOKENS_CSS } from '@shared/glass'
import { DESKTOP_ENV_CSS } from './styles/desktop-env'
import { FILE_DIALOG_CSS } from './styles/file-dialog'
import { showFileDialog } from './file-dialog'
import { AnchoredPosition, anchorPosition, placeAnchored, sanitizeAnchored } from '@shared/fit-rect'

const platform = Platform.getInstance()

const styles = platform.host.createCSSStyleSheet()
// document.body.requestFullscreen()

// Layout presets are stored in the virtual filesystem (standard Linux config
// location: /etc/wm) so they can be edited either through Settings or by
// directly editing the JSON files.

type LayoutDef = {
    id: string
    name: string
    grid: {
        areas: string
        columns: string
        rows: string
    }
    commands: {
        slot: 'header' | 'left-nav' | 'right-nav' | 'footer' | 'toolbar'
        vertical?: boolean
        align?: 'start' | 'center' | 'end'
    }
}

const DEFAULT_LAYOUTS: Array<LayoutDef> = [
    {
        id: 'default',
        name: 'Floating Dock',
        grid: {
            areas: `"header header header" "left-nav content-area right-nav" "footer footer footer"`,
            columns: 'auto 1fr auto',
            rows: 'auto 1fr auto'
        },
        commands: { slot: 'toolbar', vertical: false, align: 'center' }
    },
    {
        id: 'linux-top-header',
        name: 'Linux Top Header',
        grid: {
            areas: `"header header header" "content-area content-area content-area"`,
            columns: '1fr',
            rows: 'auto 1fr'
        },
        commands: { slot: 'header', vertical: false, align: 'start' }
    },
    {
        id: 'ubuntu-left-bar',
        name: 'Ubuntu Left Bar',
        grid: {
            areas: `"left-nav content-area"`,
            columns: 'auto 1fr',
            rows: '1fr'
        },
        commands: { slot: 'left-nav', vertical: true, align: 'start' }
    },
    {
        id: 'windows-bottom-bar',
        name: 'Windows Bottom Taskbar',
        grid: {
            areas: `"content-area" "footer"`,
            columns: '1fr',
            rows: '1fr auto'
        },
        commands: { slot: 'footer', vertical: false, align: 'start' }
    }
]

type WmSettings = {
    appearance: {
        headerBackground: string
        headerColor: string
        windowBackground: string
        taskbarBackground: string
        taskbarSize: number
        accentColor: string
        borderRadius: number
        blur: number
        shadow: boolean
    }
    behavior: {
        dblClickHeaderFullscreen: boolean
        bringToFrontOnClick: boolean
    }
}

const DEFAULT_WM_SETTINGS: WmSettings = {
    appearance: {
        headerBackground: '#000000',
        headerColor: '#ffffff',
        windowBackground: 'rgba(255, 255, 255, 0.15)',
        taskbarBackground: 'rgba(0, 0, 0, 0.5)',
        taskbarSize: 56,
        accentColor: '#0a84ff',
        borderRadius: 5,
        blur: 10,
        shadow: true,
    },
    behavior: {
        dblClickHeaderFullscreen: true,
        bringToFrontOnClick: true,
    },
}

const readJsonFileLocal = (path: string): any | null => readJsonFile(platform.host.getFS(), path)

const mergeWmSettings = (raw: any): WmSettings => ({
    appearance: { ...DEFAULT_WM_SETTINGS.appearance, ...raw?.appearance },
    behavior: { ...DEFAULT_WM_SETTINGS.behavior, ...raw?.behavior },
})

const writeWmCurrent = (raw: any) => {
    writeJsonFile(platform.host.getFS(), WM_CURRENT_PATH, raw, true)
}

// Ensures /etc/wm/current.json exists, seeding it from themes/default.json,
// or failing that, from any other theme file found in /etc/wm/themes.
const ensureWmCurrent = (): any => {
    const fs = platform.host.getFS()
    const current = readJsonFileLocal(WM_CURRENT_PATH)
    if (current) return current

    let seed = readJsonFileLocal(WM_DEFAULT_THEME_PATH)
    if (!seed) {
        try {
            if (fs.existsSync(WM_THEMES_DIR)) {
                const files = (fs.readdirSync(WM_THEMES_DIR) as string[]).filter(f => f.endsWith('.json'))
                for (const file of files) {
                    seed = readJsonFileLocal(`${WM_THEMES_DIR}/${file}`)
                    if (seed) break
                }
            }
        } catch (err) { console.error(err) }
    }
    if (!seed) seed = DEFAULT_WM_SETTINGS

    writeWmCurrent(seed)
    return seed
}

const readWmSettings = (): WmSettings => mergeWmSettings(ensureWmCurrent())

const readThemes = (): Array<{ id: string, name: string, appearance: WmSettings['appearance'] }> => {
    const fs = platform.host.getFS()
    try {
        if (!fs.existsSync(WM_THEMES_DIR)) return []
        const files = (fs.readdirSync(WM_THEMES_DIR) as string[]).filter(f => f.endsWith('.json'))
        return files.map(file => {
            const id = file.replace(/\.json$/, '')
            const raw = readJsonFileLocal(`${WM_THEMES_DIR}/${file}`)
            const merged = mergeWmSettings(raw)
            return { id, name: raw?.name || id, appearance: merged.appearance }
        })
    } catch (err) { console.error(err); return [] }
}

const applyTheme = (themeId: string): WmSettings => {
    const raw = readJsonFileLocal(`${WM_THEMES_DIR}/${themeId}.json`) || DEFAULT_WM_SETTINGS
    writeWmCurrent(raw)
    const settings = mergeWmSettings(raw)
    applyWmSettings(settings)
    return settings
}

// Window appearance is applied as CSS custom properties on the document root,
// so both already-open and newly-opened windows pick up changes immediately.
const applyWmSettings = (settings: WmSettings) => {
    const root = platform.window.document.documentElement
    const { appearance } = settings

    const tokens: Record<string, string> = {
        '--wm-header-bg': appearance.headerBackground,
        '--wm-header-color': appearance.headerColor,
        '--wm-window-bg': appearance.windowBackground,
        '--wm-taskbar-bg': appearance.taskbarBackground,
        '--wm-taskbar-size': `${appearance.taskbarSize}px`,
        '--wm-accent': appearance.accentColor,
        '--wm-radius': `${appearance.borderRadius}px`,
        '--wm-blur': `${appearance.blur}px`,
        '--wm-shadow': appearance.shadow ? '0 8px 32px rgba(31, 38, 135, 0.37)' : 'none',

        '--wm-font-family': "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif",
        '--wm-font-mono': "'SF Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
        '--wm-font-size-xs': '0.7rem',
        '--wm-font-size-sm': '0.8rem',
        '--wm-font-size-base': '0.875rem',
        '--wm-font-size-lg': '1rem',
        '--wm-font-size-xl': '1.25rem',
        '--wm-font-size-2xl': '1.75rem',

        '--wm-space-1': '0.25rem',
        '--wm-space-2': '0.5rem',
        '--wm-space-3': '0.75rem',
        '--wm-space-4': '1rem',
        '--wm-space-5': '1.5rem',
        '--wm-space-6': '2rem',

        '--wm-surface-hover': 'rgba(127, 127, 127, 0.2)',
        '--wm-surface-active': 'rgba(127, 127, 127, 0.3)',
        '--wm-border': 'rgba(255, 255, 255, 0.18)',
        '--wm-divider': 'rgba(127, 127, 127, 0.2)',

        '--wm-transition-fast': '0.15s ease',
        '--wm-transition-normal': '0.3s ease',
    }

    for (const [prop, value] of Object.entries(tokens)) {
        root.style.setProperty(prop, value)
    }
}

// Desktop menu entries the OS no longer ships, removed from older /etc/contextmenu.json copies.
const RETIRED_CONTEXT_MENU_ENTRIES: Array<{ title: string, cmd: string }> = [
    { title: 'VsCode (password:demo)', cmd: "service('root', 'exec') ('/home/user1/projects/VSCode.html');" },
]

const readLayouts = (): Array<LayoutDef> => {
    const parsed = readJsonFileLocal(LAYOUTS_PATH)
    if (parsed && Array.isArray(parsed.layouts) && parsed.layouts.length) return parsed.layouts
    return DEFAULT_LAYOUTS
}

const readCurrentLayoutId = (): string => {
    const parsed = readJsonFileLocal(LAYOUT_CONFIG_PATH)
    return parsed?.layout || 'default'
}

const writeCurrentLayoutId = (layoutId: string) => {
    writeJsonFile(platform.host.getFS(), LAYOUT_CONFIG_PATH, { layout: layoutId }, true)
}

const layoutSubject = new BehaviorSubject<string>(readCurrentLayoutId())

const getCurrentLayout = (): LayoutDef => {
    const layouts = readLayouts()
    return layouts.find(l => l.id === layoutSubject.getValue()) || layouts[0] || DEFAULT_LAYOUTS[0]
}

const wallpaperImageMimeTypes: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.avif': 'image/avif',
}

// `styles` is a Constructable Stylesheet adopted via `document.adoptedStyleSheets` -
// `url()` resource fetches from such stylesheets aren't intercepted by the service
// worker (unlike `<iframe src="/(sw)/...">` navigations), so `/(sw)/<path>` virtual-fs
// wallpaper URLs 404. Read the file directly from the virtual fs and use a blob URL
// instead, mirroring the thumbnail workaround in file-explorer/settings.html.
const resolveWallpaperUrl = (wallpaper: string): string => {
    const swMarker = '/(sw)/'
    const idx = wallpaper.indexOf(swMarker)
    if (idx === -1) return wallpaper

    const path = wallpaper.slice(idx + swMarker.length - 1) // keep leading '/'
    try {
        const fs = platform.host.getFS()
        const ext = path.slice(path.lastIndexOf('.'))
        const data = fs.readFileSync(path)
        const blob = new Blob([data], { type: wallpaperImageMimeTypes[ext] || 'application/octet-stream' })
        return URL.createObjectURL(blob)
    } catch (err) {
        console.error('Failed to load wallpaper', path, err)
        return wallpaper
    }
}

// ── Layout extension frames (decisions.md D2/D4, audit WIN-7, KRN-13) ────────
// Docks and the canvas wallpaper are opaque srcdoc frames the layout creates
// itself. Each one is registered with the kernel IPC bus with the narrowest
// policy that keeps it working, and the layout posts its own events (window
// list, dock settings, pointer position) only to these frames — never `'*'`
// to every iframe in the document. The kernel's frame registry lives in
// another bundle, so the layout tracks the frames it registered itself.
type LayoutFrame = {
    iframe: HTMLIFrameElement
    /** `wos-ipc-event` names the layout pushes to this frame. */
    events: ReadonlySet<string>
    /** Unregisters the frame and stops all posts to it. Idempotent. */
    detach: () => void
}
const layoutFrames = new Set<LayoutFrame>()

// Call right after the iframe is inserted (contentWindow exists from then on,
// and the srcdoc hasn't run yet). The first `load` is the srcdoc we built; a
// later one means the frame navigated away from it, and the new document must
// not inherit the registration or our event stream (D4: re-navigation is a
// restart) — the frame is detached and `onRenavigate` tears it down.
const attachLayoutFrame = (
    iframe: HTMLIFrameElement,
    policy: IpcFramePolicy,
    events: string[],
    hooks: { onFirstLoad?: () => void, onRenavigate: () => void },
): LayoutFrame => {
    const unregister = platform.host.registerIpcFrame(iframe.contentWindow, policy)
    let loads = 0
    const onLoad = () => {
        loads += 1
        if (loads === 1) { hooks.onFirstLoad?.(); return }
        console.warn(`[layout] ${policy.id} navigated away from its srcdoc — closing it`)
        frame.detach()
        hooks.onRenavigate()
    }
    const frame: LayoutFrame = {
        iframe,
        events: new Set(events),
        detach: () => {
            iframe.removeEventListener('load', onLoad)
            unregister()
            layoutFrames.delete(frame)
        },
    }
    iframe.addEventListener('load', onLoad)
    layoutFrames.add(frame)
    return frame
}

// Opaque frames have origin 'null', so '*' is the only usable targetOrigin;
// what keeps the posts contained is that only attached frames get them.
const postToLayoutFrame = (frame: LayoutFrame, message: unknown) => {
    if (!layoutFrames.has(frame)) return
    try { frame.iframe.contentWindow?.postMessage(message, '*') } catch (_) {}
}

const postLayoutEvent = (event: string, data: unknown) => {
    layoutFrames.forEach(frame => {
        if (frame.events.has(event)) postToLayoutFrame(frame, { type: 'wos-ipc-event', event, data })
    })
}

// A canvas wallpaper is a VFS .js file exporting `render(canvas)`, run
// live behind the desktop (fixed, z-index:-1) instead of a static
// background-image. It executes in a sandboxed iframe (allow-scripts,
// no allow-same-origin) — same trust boundary as every other app iframe
// in this codebase — via a dynamically-created module blob so the file
// can use real `export function render(canvas) {...}` syntax.
const CANVAS_WALLPAPER_PREFIX = 'canvas:'
let canvasWallpaperIframe: HTMLIFrameElement | null = null
let canvasWallpaperFrame: LayoutFrame | null = null
let canvasWallpaperMouseHandler: ((e: MouseEvent) => void) | null = null
let canvasWallpaperWindowsSub: { unsubscribe: () => void } | null = null

const unmountCanvasWallpaper = () => {
    if (canvasWallpaperMouseHandler) {
        platform.window.document.removeEventListener('mousemove', canvasWallpaperMouseHandler)
        canvasWallpaperMouseHandler = null
    }
    if (canvasWallpaperWindowsSub) { canvasWallpaperWindowsSub.unsubscribe(); canvasWallpaperWindowsSub = null }
    if (canvasWallpaperFrame) { canvasWallpaperFrame.detach(); canvasWallpaperFrame = null }
    if (canvasWallpaperIframe) { canvasWallpaperIframe.remove(); canvasWallpaperIframe = null }
}

const buildCanvasWallpaperSrcdoc = (code: string): string => {
    // JSON.stringify handles quote/newline/backslash escaping correctly for
    // embedding as a JS string literal; it does NOT escape '/', so any
    // </script> inside the user's code would otherwise prematurely close
    // this wrapper's own <script> tag — neutralize just that substring in
    // the serialized payload (mirrors the same trick used for the VFS dock
    // and sandboxed app iframes elsewhere in this file).
    const codeJson = JSON.stringify(code).replace(/<\/script/gi, '<\\/script')
    return `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0}
html,body{width:100%;height:100%;overflow:hidden;background:#000}
canvas{display:block;width:100%;height:100%}
</style></head><body>
<canvas id="wallpaper-canvas"></canvas>
<script>window.__WALLPAPER_SRC__ = ${codeJson};<\/script>
<script type="module">
(async function(){
  var canvas = document.getElementById('wallpaper-canvas');
  function fit(){ canvas.width = window.innerWidth; canvas.height = window.innerHeight; }
  fit();
  window.addEventListener('resize', fit);

  // The wallpaper iframe itself stays pointer-events:none (removing that
  // would swallow desktop clicks/drag-select for the whole empty-desktop
  // area, since iframe-internal mouse events never bubble to the parent
  // document). Instead the outer layout forwards real cursor position
  // over the desktop via postMessage, so a script can still react to the
  // mouse — read it from the second argument passed to render().
  var mouse = { x: -1, y: -1, active: false };
  // Live count of open windows — lets a wallpaper react to the desktop
  // being empty (e.g. a character that peeks out from the side only
  // when nothing is open). Updated by the same postMessage channel.
  var windows = { count: 0 };
  window.addEventListener('message', function(ev){
    if (!ev.data) return;
    if (ev.data.t === 'mouse') { mouse.x = ev.data.x; mouse.y = ev.data.y; mouse.active = true; }
    else if (ev.data.t === 'windows') { windows.count = ev.data.count; }
  });

  try {
    var blob = new Blob([window.__WALLPAPER_SRC__], { type: 'text/javascript' });
    var url = URL.createObjectURL(blob);
    var mod = await import(url);
    URL.revokeObjectURL(url);
    if (typeof mod.render !== 'function') { console.error('Canvas wallpaper must export a render(canvas) function'); return; }
    mod.render(canvas, { mouse: mouse, windows: windows });
  } catch (e) { console.error('Canvas wallpaper error:', e); }
})();
<\/script>
</body></html>`
}

const mountCanvasWallpaper = (vfsPath: string) => {
    unmountCanvasWallpaper()
    let code: string
    try {
        code = platform.host.getFS().readFileSync(vfsPath, 'utf-8') as string
    } catch (err) {
        console.error('Failed to load canvas wallpaper', vfsPath, err)
        return
    }
    const doc = platform.window.document
    const iframe = doc.createElement('iframe')
    iframe.id = 'canvas-wallpaper-iframe'
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:none;z-index:-1;pointer-events:none;'
    iframe.srcdoc = buildCanvasWallpaperSrcdoc(code)
    doc.body.insertBefore(iframe, doc.body.firstChild)
    canvasWallpaperIframe = iframe

    const postWindowCount = () => postToLayoutFrame(frame, { t: 'windows', count: windowsSubject.getValue().length })
    // The wallpaper uses no wos-ipc events at all: an empty policy records it
    // as a layout frame the bus answers nothing (audit WIN-7). Its only input
    // is the pointer position and window count the layout posts below.
    const frame = canvasWallpaperFrame = attachLayoutFrame(iframe, { id: 'wallpaper:canvas', events: [] }, [], {
        // Posts made before the srcdoc's listener exists are lost, so send the
        // current count once it has loaded.
        onFirstLoad: postWindowCount,
        onRenavigate: unmountCanvasWallpaper,
    })

    // Forwards real mouse position over the desktop into the sandboxed
    // wallpaper (see the message listener built into the srcdoc above) —
    // this is what lets a wallpaper be "interactive" without the iframe
    // itself ever intercepting real pointer events.
    canvasWallpaperMouseHandler = (e: MouseEvent) => {
        postToLayoutFrame(frame, { t: 'mouse', x: e.clientX, y: e.clientY })
    }
    doc.addEventListener('mousemove', canvasWallpaperMouseHandler)

    // Forwards live open-window count so a wallpaper can react to the
    // desktop being empty (see api.windows.count in buildCanvasWallpaperSrcdoc).
    canvasWallpaperWindowsSub = windowsSubject.subscribe(postWindowCount)
}

const applyCss = ({wallpaper, grid}: {wallpaper: string, grid: LayoutDef['grid']}) => {
    if (wallpaper.startsWith(CANVAS_WALLPAPER_PREFIX)) {
        mountCanvasWallpaper(wallpaper.slice(CANVAS_WALLPAPER_PREFIX.length))
        styles.replace([
            RESET_CSS,
            GLASS_TOKENS_CSS,
            MATERIAL_SYMBOLS_CSS,
            layoutCss(grid, 'none'),
            WIDGETS_CSS,
            WINDOW_CSS,
            TASKBAR_CSS,
            CONTEXTMENU_CSS,
            DESKTOP_ENV_CSS,
            FILE_DIALOG_CSS,
        ].join('\n'))
        updateAmbientColor(platform.window.document, wallpaper, '')
        return
    }
    unmountCanvasWallpaper()
    const wallpaperUrl = resolveWallpaperUrl(wallpaper)
    styles.replace([
        RESET_CSS,
        GLASS_TOKENS_CSS,
        MATERIAL_SYMBOLS_CSS,
        layoutCss(grid, wallpaperUrl),
        WIDGETS_CSS,
        WINDOW_CSS,
        TASKBAR_CSS,
        CONTEXTMENU_CSS,
        DESKTOP_ENV_CSS,
        FILE_DIALOG_CSS,
    ].join('\n'))
    updateAmbientColor(platform.window.document, wallpaper, wallpaperUrl)
}

const userPrefWallpaper = platform.userPref.getWallpaper()
applyCss({wallpaper: userPrefWallpaper || '/public/wp-11.jpg', grid: getCurrentLayout().grid})
applyWmSettings(readWmSettings())
// Fetch the static copies of /opt/window-manager.js and the /opt/wm styles now,
// so they're in memory before the first window opens (src/system/static-code.ts).
preloadWindowManagerCode()

// Init Ring 2 managers so they mirror the current system state
try {
    LayoutManager.getInstance().init(platform.host.getFS())
    if (userPrefWallpaper) DesktopManager.getInstance().setWallpaper(userPrefWallpaper)
} catch (_) {}

const applyWindowManagerSettings = (settings: WmSettings) => {
    writeWmCurrent(settings)
    applyWmSettings(settings)
}

platform.register('set-window-manager-settings', applyWindowManagerSettings)
platform.host.registerCommand('set-window-manager-settings', applyWindowManagerSettings)

platform.register('set-window-manager-theme', applyTheme)
platform.host.registerCommand('set-window-manager-theme', applyTheme)

platform.register('get-window-manager-themes', readThemes)
platform.host.registerCommand('get-window-manager-themes', readThemes)

platform.register('set-wallpaper', (wallpaperUrl: string) => {
    applyCss({wallpaper: wallpaperUrl, grid: getCurrentLayout().grid});
    platform.userPref.setWallpaper(wallpaperUrl);
    DesktopManager.getInstance().setWallpaper(wallpaperUrl);
})

platform.register('add-wallpaper', (wallpaperUrl: string) => {
    platform.userPref.addWallpaper(wallpaperUrl);
})

platform.host.registerCommand('set-wallpaper', (wallpaperUrl: string) => {
    applyCss({wallpaper: wallpaperUrl, grid: getCurrentLayout().grid});
    platform.userPref.setWallpaper(wallpaperUrl);
    DesktopManager.getInstance().setWallpaper(wallpaperUrl);
})

platform.host.registerCommand('add-wallpaper', (wallpaperUrl: string) => {
    platform.userPref.addWallpaper(wallpaperUrl);
})

platform.register('remove-wallpaper', (wallpaperUrl: string) => {
    const activeWallpaper = platform.userPref.removeWallpaper(wallpaperUrl);
    if (activeWallpaper) applyCss({wallpaper: activeWallpaper, grid: getCurrentLayout().grid});
})

platform.host.registerCommand('remove-wallpaper', (wallpaperUrl: string) => {
    const activeWallpaper = platform.userPref.removeWallpaper(wallpaperUrl);
    if (activeWallpaper) applyCss({wallpaper: activeWallpaper, grid: getCurrentLayout().grid});
})

platform.register('set-wallpapers-dir', (dir: string) => {
    platform.userPref.setWallpapersDir(dir);
})

platform.host.registerCommand('set-wallpapers-dir', (dir: string) => {
    platform.userPref.setWallpapersDir(dir);
})

const applyLayout = (layoutId: string) => {
    writeCurrentLayoutId(layoutId)
    layoutSubject.next(layoutId)
    applyCss({wallpaper: platform.userPref.getWallpaper() || '/public/wp-11.jpg', grid: getCurrentLayout().grid})
    // Sync Ring 2 LayoutManager
    LayoutManager.getInstance().setLayout(layoutId, platform.host.getFS())
}

platform.register('set-layout', applyLayout)
platform.host.registerCommand('set-layout', applyLayout)

type DesktopEnvDef = {
    id: string
    name: string
    layoutId: string
    themeId: string
    cssClass: string
    description: string
}

const DESKTOP_ENVS: DesktopEnvDef[] = [
    {
        id: 'macos',
        name: 'macOS',
        layoutId: 'default',
        themeId: 'ocean',
        cssClass: 'de-macos',
        description: 'Floating dock, traffic light buttons, glassmorphism',
    },
    {
        id: 'windows',
        name: 'Windows 11',
        layoutId: 'windows-bottom-bar',
        themeId: 'windows',
        cssClass: 'de-windows',
        description: 'Bottom taskbar, Fluent-style controls, Mica materials',
    },
    {
        id: 'linux',
        name: 'Linux (GNOME)',
        layoutId: 'linux-top-header',
        themeId: 'linux',
        cssClass: 'de-linux',
        description: 'Top header bar, GNOME-style controls, dark theme',
    },
]

const DE_PREF_KEY = 'desktop_env'

const ensureDeThemes = () => {
    const fs = platform.host.getFS()

    const windowsTheme = {
        name: 'Windows 11',
        appearance: {
            headerBackground: '#202020',
            headerColor: '#ffffff',
            windowBackground: 'rgba(32, 32, 32, 0.92)',
            taskbarBackground: 'rgba(32, 32, 32, 0.85)',
            taskbarSize: 48,
            accentColor: '#0078d4',
            borderRadius: 8,
            blur: 12,
            shadow: true,
        },
        behavior: { dblClickHeaderFullscreen: true, bringToFrontOnClick: true },
    }

    const linuxTheme = {
        name: 'Linux GNOME',
        appearance: {
            headerBackground: '#303030',
            headerColor: '#ffffff',
            windowBackground: 'rgba(36, 36, 36, 0.95)',
            taskbarBackground: 'rgba(36, 36, 36, 0.95)',
            taskbarSize: 40,
            accentColor: '#3584e4',
            borderRadius: 12,
            blur: 8,
            shadow: true,
        },
        behavior: { dblClickHeaderFullscreen: true, bringToFrontOnClick: true },
    }

    try {
        ensureDir(fs, WM_THEMES_DIR)
        if (!fs.existsSync(`${WM_THEMES_DIR}/windows.json`)) {
            writeJsonFile(fs, `${WM_THEMES_DIR}/windows.json`, windowsTheme)
        }
        if (!fs.existsSync(`${WM_THEMES_DIR}/linux.json`)) {
            writeJsonFile(fs, `${WM_THEMES_DIR}/linux.json`, linuxTheme)
        }
    } catch (err) {
        console.error('Failed to write DE themes', err)
    }
}

const applyDesktopEnv = (envId: string) => {
    const de = DESKTOP_ENVS.find(d => d.id === envId)
    if (!de) return

    ensureDeThemes()

    const root = platform.window.document.documentElement
    DESKTOP_ENVS.forEach(d => root.classList.remove(d.cssClass))
    root.classList.add(de.cssClass)

    applyTheme(de.themeId)
    applyLayout(de.layoutId)

    try {
        const fs = platform.host.getFS()
        const prefs = readJsonFileLocal('/user-preferences.json') || {}
        prefs[DE_PREF_KEY] = envId
        writeJsonFile(fs, '/user-preferences.json', prefs)
    } catch (_) {}
}

const getDesktopEnvs = () => DESKTOP_ENVS

const getCurrentDesktopEnv = (): string => {
    const prefs = readJsonFileLocal('/user-preferences.json')
    return prefs?.[DE_PREF_KEY] || 'macos'
}

const initDesktopEnv = () => {
    const envId = getCurrentDesktopEnv()
    const de = DESKTOP_ENVS.find(d => d.id === envId)
    if (de) {
        platform.window.document.documentElement.classList.add(de.cssClass)
    }
}
initDesktopEnv()

platform.register('set-desktop-env', applyDesktopEnv)
platform.host.registerCommand('set-desktop-env', applyDesktopEnv)
platform.register('get-desktop-envs', getDesktopEnvs)
platform.host.registerCommand('get-desktop-envs', getDesktopEnvs)
platform.register('get-current-desktop-env', getCurrentDesktopEnv)
platform.host.registerCommand('get-current-desktop-env', getCurrentDesktopEnv)

// Per-widget positions (keyed by widget name), persisted so dragged widgets stay where the
// user left them. Each is kept from the edges nearest to the widget ({right, top}, {left,
// bottom}, …; older files hold {top, left}), so a widget by the right edge stays by it on a
// narrower screen, and it's always placed inside the widget area (src/shared/fit-rect.ts).
const readWidgetPositions = (): Record<string, AnchoredPosition> => {
    const raw = readJsonFileLocal(WIDGET_POSITIONS_PATH)
    const out: Record<string, AnchoredPosition> = {}
    if (raw && typeof raw === 'object') {
        for (const [name, value] of Object.entries(raw)) {
            const pos = sanitizeAnchored(value)
            if (pos) out[name] = pos
        }
    }
    return out
}

const writeWidgetPosition = (name: string, pos: AnchoredPosition) => {
    const positions = readWidgetPositions()
    positions[name] = pos
    try {
        writeJsonFile(platform.host.getFS(), WIDGET_POSITIONS_PATH, positions, true)
    } catch (err) { /* best effort */ }
}

// Widgets hidden by default until the user enables them from Settings ->
// Widgets, even though their script is loaded/registered at boot.
// Only clock, memory, shortcuts are shown by default.
const DEFAULT_HIDDEN_WIDGETS = ['toolbar', 'public-ip', 'sticky-notes', 'rss', 'shortcuts']

const readEnabledWidgets = (): string[] | null => {
    const cfg = readJsonFileLocal(WIDGETS_CONFIG_PATH)
    if (cfg && Array.isArray(cfg.enabled)) return cfg.enabled
    return null
}

const enabledWidgetsSubject = new BehaviorSubject<string[] | null>(readEnabledWidgets())

const setEnabledWidgets = (enabled: string[]) => {
    try {
        writeJsonFile(platform.host.getFS(), WIDGETS_CONFIG_PATH, { enabled }, true)
    } catch (err) { /* best effort */ }
    enabledWidgetsSubject.next(enabled)
}

platform.register('set-enabled-widgets', setEnabledWidgets)
platform.host.registerCommand('set-enabled-widgets', setEnabledWidgets)

const WIDGET_INSTANCES_PATH = '/etc/widgets/instances.json'

type PersistedWidgetEntry = { id: string, typeId: string, config: Record<string, unknown>, title: string }

const readWidgetInstances = (): PersistedWidgetEntry[] => {
    return readJsonFileLocal(WIDGET_INSTANCES_PATH) || []
}

const writeWidgetInstances = (instances: PersistedWidgetEntry[]) => {
    try {
        writeJsonFile(platform.host.getFS(), WIDGET_INSTANCES_PATH, instances, true)
    } catch (_) {}
}

const addPersistentWidget = (typeId: string, config: Record<string, unknown>, meta: Record<string, unknown> = {}): string => {
    const title = (meta.title as string) || typeId

    const instances = readWidgetInstances()
    // Two widgets added in the same millisecond used to share an id (and be removed together).
    let id = `${typeId}-${Date.now()}`
    for (let n = 2; instances.some(w => w.id === id); n++) id = `${typeId}-${Date.now()}-${n}`
    instances.push({ id, typeId, config, title })
    writeWidgetInstances(instances)

    hydrateWidget({ id, typeId, config, title })

    const enabled = enabledWidgetsSubject.getValue()
    if (enabled && !enabled.includes(id)) {
        setEnabledWidgets([...enabled, id])
    }

    return id
}

const removePersistentWidget = (widgetId: string) => {
    const instances = readWidgetInstances().filter(w => w.id !== widgetId)
    writeWidgetInstances(instances)

    const remover = (platform as any)._widgetRemovers?.get(widgetId)
    if (remover) { remover(); (platform as any)._widgetRemovers.delete(widgetId) }

    const enabled = enabledWidgetsSubject.getValue()
    if (enabled) {
        setEnabledWidgets(enabled.filter(id => id !== widgetId))
    }
}

const hydrateWidget = (entry: PersistedWidgetEntry) => {
    const renderer = platform.host.getWidgetTypeRenderer(entry.typeId)
    if (!renderer) {
        console.warn(`[widgets] No renderer for type "${entry.typeId}" — widget "${entry.id}" skipped`)
        return
    }

    const { remove } = platform.host.registerWidget(entry.id, (container, api) => {
        renderer(container, entry.config, api)
    }, { title: entry.title, alwaysVisible: true })

    if (!(platform as any)._widgetRemovers) (platform as any)._widgetRemovers = new Map()
    ;(platform as any)._widgetRemovers.set(entry.id, remove)
}

const hydrateAllWidgets = () => {
    const instances = readWidgetInstances()
    for (const entry of instances) {
        hydrateWidget(entry)
    }
}

platform.register('add-persistent-widget', addPersistentWidget)
platform.host.registerCommand('add-persistent-widget', addPersistentWidget)
platform.register('remove-persistent-widget', removePersistentWidget)
platform.host.registerCommand('remove-persistent-widget', removePersistentWidget)
platform.register('get-persistent-widgets', readWidgetInstances)
platform.host.registerCommand('get-persistent-widgets', readWidgetInstances)
platform.register('hydrate-widgets', hydrateAllWidgets)
platform.host.registerCommand('hydrate-widgets', hydrateAllWidgets)

// Renders one container <div> per widget registered via
// `platform.host.registerWidget(...)` (e.g. files in `/etc/widgets/`).
// Each widget owns its container and is responsible for its own contents;
// if `render` returns a cleanup function, it's called when the widget is
// removed or this panel unmounts. The whole widget is draggable - its
// position is persisted to WIDGET_POSITIONS_PATH on drop.
const WidgetItem = ({ widget, savedPosition, defaultTop, panelRef, onRemove, onHeight, onMoved }: {
    widget: import('@shared/index').WidgetDef
    savedPosition?: AnchoredPosition
    defaultTop: number
    panelRef: React.RefObject<HTMLDivElement | null>
    onRemove: (name: string) => void
    onHeight: (name: string, height: number) => void
    onMoved: (name: string) => void
}) => {
    const ref = React.useRef<HTMLDivElement>(null)
    // Where the widget belongs; placed inside the panel again whenever the panel or the
    // widget changes size (a smaller screen, a widget whose content grows).
    const position = React.useRef<AnchoredPosition>(savedPosition ?? { right: 0, top: defaultTop })
    // Until the user moves it, a widget keeps its slot in the column, which moves when the
    // widgets above it change height.
    const moved = React.useRef(!!savedPosition)
    const placeRef = React.useRef<() => void>(() => {})
    const reportRef = React.useRef({ onHeight, onMoved })
    reportRef.current = { onHeight, onMoved }
    React.useEffect(() => {
        if (moved.current) return
        position.current = { right: 0, top: defaultTop }
        placeRef.current()
    }, [defaultTop])

    React.useEffect(() => {
        if (!ref.current) return;
        const el = ref.current
        let dragging = false

        const place = () => {
            const panel = panelRef.current
            if (dragging || !panel || !el.isConnected) return
            const area = { width: panel.clientWidth, height: panel.clientHeight }
            if (!area.width || !area.height) return
            const { left, top } = placeAnchored(position.current, { width: el.offsetWidth, height: el.offsetHeight }, area)
            el.style.left = `${left}px`
            el.style.top = `${top}px`
            el.style.right = 'auto'
        }
        placeRef.current = place
        place()
        const view = (el.ownerDocument.defaultView || platform.window) as Window & typeof globalThis
        let frame = 0
        const resized = new view.ResizeObserver(() => {
            reportRef.current.onHeight(widget.name, el.offsetHeight)
            view.cancelAnimationFrame(frame)
            frame = view.requestAnimationFrame(place)
        })
        resized.observe(el)
        if (panelRef.current) resized.observe(panelRef.current)

        const cleanup = widget.render(el, {
            platform,
            onDestroy: (cb: Function) => {
                const existing = (el as any)._onDestroy ?? []
                existing.push(cb)
                ;(el as any)._onDestroy = existing
            },
        })

        // Distinguish a drag from a click on an interactive child (e.g. a
        // toolbar widget's buttons): pointer capture is set immediately on
        // pointerdown (so move/up keep reaching `el` even once the pointer
        // leaves its bounds), but dragging - and the resulting style/position
        // change - only kicks in once the pointer moves past a small
        // threshold. If it never does, releasing capture on pointerup re-fires
        // a click on the original target so the child's click handler runs.
        const DRAG_THRESHOLD = 4
        let pointerDown = false
        let downTarget: HTMLElement | null = null
        let startX = 0, startY = 0, origLeft = 0, origTop = 0

        const beginDrag = () => {
            dragging = true
            el.classList.add('dragging')
            const elRect = el.getBoundingClientRect()
            const panelRect = panelRef.current?.getBoundingClientRect()
            origLeft = elRect.left - (panelRect?.left ?? 0)
            origTop = elRect.top - (panelRect?.top ?? 0)
            el.style.left = `${origLeft}px`
            el.style.top = `${origTop}px`
            el.style.right = 'auto'
        }
        const onPointerDown = (e: PointerEvent) => {
            pointerDown = true
            downTarget = e.target as HTMLElement
            startX = e.clientX
            startY = e.clientY
            el.setPointerCapture(e.pointerId)
        }
        const onPointerMove = (e: PointerEvent) => {
            if (!pointerDown) return
            if (!dragging) {
                if (Math.abs(e.clientX - startX) < DRAG_THRESHOLD && Math.abs(e.clientY - startY) < DRAG_THRESHOLD) return
                beginDrag()
            }
            el.style.left = `${origLeft + (e.clientX - startX)}px`
            el.style.top = `${origTop + (e.clientY - startY)}px`
        }
        const onPointerUp = (e: PointerEvent) => {
            pointerDown = false
            el.releasePointerCapture(e.pointerId)
            if (!dragging) {
                downTarget?.click()
                return
            }
            dragging = false
            el.classList.remove('dragging')
            const panel = panelRef.current
            if (panel) {
                const area = { width: panel.clientWidth, height: panel.clientHeight }
                position.current = anchorPosition(
                    { left: parseFloat(el.style.left), top: parseFloat(el.style.top), width: el.offsetWidth, height: el.offsetHeight }, area)
                writeWidgetPosition(widget.name, position.current)
                moved.current = true
                reportRef.current.onMoved(widget.name)
            }
            place() // a drop past the edge comes back inside
        }

        el.addEventListener('pointerdown', onPointerDown)
        el.addEventListener('pointermove', onPointerMove)
        el.addEventListener('pointerup', onPointerUp)

        return () => {
            placeRef.current = () => {}
            resized.disconnect()
            view.cancelAnimationFrame(frame)
            el.removeEventListener('pointerdown', onPointerDown)
            el.removeEventListener('pointermove', onPointerMove)
            el.removeEventListener('pointerup', onPointerUp)
            const callbacks: Function[] = (el as any)._onDestroy ?? []
            callbacks.forEach(cb => cb())
            if (typeof cleanup === 'function') cleanup()
        }
    }, [widget])

    const onClose = (e: React.MouseEvent) => {
        e.stopPropagation()
        onRemove(widget.name)
        const callbacks: Function[] = (ref.current as any)?._onDestroy ?? []
        callbacks.forEach(cb => cb())
    }

    return <div className="widget" data-widget={widget.name} ref={ref}>
        <div className="widget-close" onClick={onClose} title="Remove widget">×</div>
    </div>
}

// Widgets the user hasn't moved stack down the right edge, each below the one before it by its
// height now, so a widget whose content grows pushes the next ones down instead of running under
// them (they used to sit 100px apart).
const WIDGET_GAP = 12
const WIDGET_HEIGHT_GUESS = 88

const WidgetsPanel = () => {
    const [widgetList, setWidgetList] = React.useState<Array<import('@shared/index').WidgetDef>>([])
    const [enabled, setEnabled] = React.useState<string[] | null>(enabledWidgetsSubject.getValue())
    const panelRef = React.useRef<HTMLDivElement>(null)
    const positions = React.useMemo(readWidgetPositions, [])
    const [heights, setHeights] = React.useState<Record<string, number>>({})
    const [movedNames, setMovedNames] = React.useState<string[]>([])
    const onHeight = React.useCallback((name: string, height: number) => {
        if (height > 0) setHeights(prev => (prev[name] === height ? prev : { ...prev, [name]: height }))
    }, [])
    const onMoved = React.useCallback((name: string) => {
        setMovedNames(prev => (prev.includes(name) ? prev : [...prev, name]))
    }, [])

    React.useEffect(() => {
        const widgetsSub = platform.host.widgets$.subscribe(setWidgetList)
        const enabledSub = enabledWidgetsSubject.subscribe(setEnabled)
        return () => {
            widgetsSub.unsubscribe()
            enabledSub.unsubscribe()
        }
    }, [])

    const visibleWidgets = enabled
        ? widgetList.filter(w => enabled.includes(w.name) || w.meta?.['alwaysVisible'])
        : widgetList.filter(w => !DEFAULT_HIDDEN_WIDGETS.includes(w.name))

    const handleRemove = (name: string) => {
        const isPersistent = readWidgetInstances().some(w => w.id === name)
        if (isPersistent) {
            removePersistentWidget(name)
        } else {
            if (enabled) {
                setEnabledWidgets(enabled.filter(id => id !== name))
            } else {
                setEnabledWidgets(visibleWidgets.map(w => w.name).filter(n => n !== name))
            }
        }
    }

    if (!visibleWidgets.length) return null;

    let nextTop = 0
    return (
        <div className="widgets-panel" ref={panelRef}>
            {visibleWidgets.map((widget) => {
                const saved = positions[widget.name]
                const defaultTop = nextTop
                if (!saved && !movedNames.includes(widget.name)) nextTop += (heights[widget.name] ?? WIDGET_HEIGHT_GUESS) + WIDGET_GAP
                return (
                    <WidgetItem
                        key={widget.name}
                        widget={widget}
                        savedPosition={saved}
                        defaultTop={defaultTop}
                        panelRef={panelRef}
                        onRemove={handleRemove}
                        onHeight={onHeight}
                        onMoved={onMoved}
                    />
                )
            })}
        </div>
    )
}

// Desktop Manager — pluggable desktop-icon renderer, mirroring the dock's
// variant system (see openVfsDock below) but running in-process (direct
// callback access) instead of a sandboxed iframe, since desktop icons need
// tight synchronous access to openFile/showFileActions - the same trust level
// as /opt/wm/*.js window-manager styles, not the dock's postMessage boundary.
//
// Variants are the modules that ship in docs/public/mount/opt/desktop/
// ('default' is manager.js, the original single file) and run from that
// immutable static copy, never from the writable vfs (decisions.md D1, audit
// WIN-6/BOOT-5) — the vfs copies are view-only. An id (Settings > Managers,
// /etc/managers.json) only selects one of them; an unknown id, or a variant
// whose static copy can't be loaded, gets the compiled ListDirComponent. A
// variant exports render(container, api) and optionally
// getSettingsSchema(storedValues)/applySetting(key, value) for a live
// per-variant settings panel in Settings > Managers (see
// get-desktop-schema/set-desktop-setting below, which mirror
// get-dock-schema/set-dock-setting but stay in-process).
const DESKTOP_VARIANT_PATHS: Readonly<Record<string, string>> = Object.freeze({
    'default': '/opt/desktop/manager.js',
    'windows-tiles': '/opt/desktop/windows-tiles.js',
    'scifi': '/opt/desktop/scifi.js',
    'interactive': '/opt/desktop/interactive.js',
})
const desktopVariantPath = (id: string): string | undefined =>
    typeof id === 'string' && Object.prototype.hasOwnProperty.call(DESKTOP_VARIANT_PATHS, id) ? DESKTOP_VARIANT_PATHS[id] : undefined
const desktopManagerSubject = new BehaviorSubject<string>('default')

let activeDesktopModule: any = null
let activeDesktopId = 'default'
let activeDesktopSchema: Array<{ key: string; label: string; type: string; value: unknown; [k: string]: unknown }> = []

const readDesktopSettings = (id: string): Record<string, unknown> => {
    try {
        const fs = platform.host.getFS()
        const path = `/etc/desktop/${id}.json`
        if (fs.existsSync(path)) return JSON.parse(fs.readFileSync(path, 'utf-8') as string)
    } catch (_) {}
    return {}
}

const DesktopMount = ({ openFile, showFileActionsHandler }: {
    openFile: (file: FileType) => void
    showFileActionsHandler: (file: FileType, event: React.MouseEvent<HTMLDivElement, MouseEvent>) => void
}) => {
    const ref = React.useRef<HTMLDivElement>(null)
    const [desktopId, setDesktopId] = React.useState(desktopManagerSubject.getValue())

    // Reacts to open-vfs-desktop calls (Settings > Managers) - the dependency
    // on desktopId in the effect below re-runs mount/cleanup, giving a hot
    // swap with no page reload.
    React.useEffect(() => {
        const sub = desktopManagerSubject.subscribe(setDesktopId)
        return () => sub.unsubscribe()
    }, [])

    React.useEffect(() => {
        const container = ref.current
        if (!container) return

        // Boot waits for this before starting anything that isn't the desktop
        // (whenLandingReady, src/kernel/background.ts): the icons come first.
        const markDesktopReady = () => platform.window.document.documentElement.setAttribute('data-wos-desktop', 'ready')

        if (desktopId === 'none') {
            activeDesktopModule = null
            activeDesktopId = desktopId
            activeDesktopSchema = []
            markDesktopReady()
            return undefined
        }

        const path = desktopVariantPath(desktopId)
        let cancelled = false
        let cleanup: (() => void) | undefined

        // Compile-time ListDirComponent: unknown ids, and any variant whose
        // static copy can't be loaded.
        const mountFallback = () => {
            activeDesktopModule = null
            activeDesktopId = path ? desktopId : 'default'
            activeDesktopSchema = []
            const root = createRoot(container)
            root.render(<ListDirComponent openFile={openFile} showFileActions={showFileActionsHandler} customClass='desktop-icons' />)
            cleanup = () => setTimeout(() => root.unmount(), 0)
        }

        const mountModule = (mod: any) => {
            activeDesktopModule = mod
            activeDesktopId = desktopId
            try {
                activeDesktopSchema = typeof mod.getSettingsSchema === 'function'
                    ? mod.getSettingsSchema(readDesktopSettings(desktopId)) : []
            } catch (err) {
                console.error('[desktop-manager] getSettingsSchema failed:', err)
                activeDesktopSchema = []
            }
            const done = mod.render(container, { openFile, showFileActions: showFileActionsHandler })
            cleanup = () => {
                activeDesktopModule = null
                activeDesktopSchema = []
                if (typeof done === 'function') done()
            }
        }

        const mount = (mod: any) => {
            if (cancelled) return
            if (!mod || typeof mod.render !== 'function') { mountFallback(); markDesktopReady(); return }
            try {
                mountModule(mod)
            } catch (err) {
                console.error('[desktop-manager] render failed:', err)
                cleanup?.()
                container.replaceChildren()
                mountFallback()
            }
            markDesktopReady()
        }

        if (!path) {
            console.warn('[desktop-manager] unknown desktop variant — using the built-in icons:', desktopId)
            mountFallback()
            markDesktopReady()
        } else {
            // Synchronous when the source is already here (hot swap); otherwise
            // the desktop stays empty for the moment the fetch takes.
            const ready = getSystemModule(path)
            if (ready !== undefined) mount(ready)
            else loadSystemModule(path).then(mount)
        }

        return () => {
            cancelled = true
            cleanup?.()
        }
    }, [desktopId])

    return <div ref={ref} style={{ width: '100%', height: '100%' }} />
}

const LayoutShell = (props: {
    contentRef: React.RefObject<HTMLDivElement | null>
    contextMenuRef: React.RefObject<HTMLDivElement | null>
    onCommandClick: (command: Command, ...args: unknown[]) => void
    onContextMenu: React.MouseEventHandler<HTMLDivElement>
    openFile: (file: FileType) => void
    showFileActionsHandler: (file: FileType, event: React.MouseEvent<HTMLDivElement, MouseEvent>) => void
    contextMenuComponentRef: { current: any }
}) => {
    const [layoutId, setLayoutId] = React.useState(layoutSubject.getValue())

    React.useEffect(() => {
        const subscription = layoutSubject.subscribe(setLayoutId)
        return () => subscription.unsubscribe()
    }, [])

    const layouts = readLayouts()
    const currentLayout = layouts.find(l => l.id === layoutId) || layouts[0] || DEFAULT_LAYOUTS[0]
    const { slot, vertical, align } = currentLayout.commands

    // Only render slot containers that the active layout actually places in its
    // grid-template-areas. Rendering an unused .header/.left-nav/.right-nav/.footer
    // div would make it an unassigned grid item, which the browser auto-places into
    // extra implicit rows/columns and pushes the real content off-screen.
    const usedAreas = new Set(currentLayout.grid.areas.match(/[\w-]+/g) ?? [])

    const commands = <Taskbar onCommandClick={props.onCommandClick} vertical={vertical} align={align} />

    return (
        <>
            {usedAreas.has('header') ? (
                <div className="header">
                    {slot === 'header' ? commands : null}
                </div>
            ) : null}
            {usedAreas.has('left-nav') ? (
                <div className="left-nav">
                    {slot === 'left-nav' ? commands : null}
                </div>
            ) : null}
            <div className="content-area" ref={props.contentRef} onContextMenu={props.onContextMenu}>
                <div className={DESKTOP_CONTAINER_CLASS}>
                    <DesktopMount openFile={props.openFile} showFileActionsHandler={props.showFileActionsHandler} />
                </div>
                <WidgetsPanel />
                <div className={WINDOWS_CONTAINER_CLASS}></div>
            </div>
            {usedAreas.has('right-nav') ? (
                <div className="right-nav">
                    {slot === 'right-nav' ? commands : null}
                </div>
            ) : null}
            {usedAreas.has('footer') ? (
                <div className="footer">
                    {slot === 'footer' ? commands : null}
                </div>
            ) : null}
            {slot === 'toolbar' ? (
                <div className='toolbar'>
                    {commands}
                </div>
            ) : null}
            <div className='contextmenu' ref={props.contextMenuRef}>
                <ContextMenu componentRef={obj => props.contextMenuComponentRef.current = obj} />
            </div>
        </>
    )
}

export const render = (container: HTMLElement) => {
    platform.host.addCSSStyleSheet(styles)

    const contentRef = React.createRef<HTMLDivElement>();

    const windowManager = new WindowManager(contentRef)

    // Every window opens here (host.openWindow and the DSL's `open-window` service), which
    // returns the window's handle ({ pid, maximize }); host.openWindow passes it on.
    // - Folders: `explorer` with a folder goes to the default file manager (Settings ›
    //   Managers; host.getFileManager), so every "open this folder" follows that choice.
    //   Without one it is Files itself (the app icon). Object Storage locations
    //   (`objects://bucket/prefix/`) always stay in Files: other file managers know only the vfs.
    // - An app with `meta.reuseWindow` may take the request into a window it has open.
    const resolveOpen = (command: Command, args: unknown[]): Command => {
        if (command.name !== 'explorer' || args[0] == null) return command
        if (typeof args[0] === 'string' && args[0].startsWith('objects://')) return command
        const chosen = platform.host.getFileManager()
        return (chosen !== command.name && platform.host.getCommand(chosen)) || command
    }
    const onCommandClick = (command: Command, ...args: unknown[]) => {
        const target = resolveOpen(command, args)
        return windowManager.reuseWindow(target.name, ...args) ?? windowManager.createWindow(target.name, ...args)
    }
    const onNewWindowClick = (command: Command, ...args: unknown[]) =>
        windowManager.createWindow(resolveOpen(command, args).name, ...args)

    // Bridge WM handlers onto platform.window (the main window) so the remote
    // bundle's IPC listener — which runs in a different module instance — can
    // serve wm.getWindows / wm.toggleWindow requests from sandboxed dock iframes.
    const DEFAULT_ICON: Record<string, string> = {
      'explorer': 'folder',
      'ui.notepad': 'edit_note',
      'ui.task-manager': 'monitoring',
      'ui.terminal': 'terminal', 'ui.settings': 'settings',
      'ui.pkg-manager': 'package_2', 'ui.app-drawer': 'apps',
    }
    // The dock's items (src/core/layout/dock-items.ts): /etc/taskbar.json, or
    // the default apps when there's no such file.
    const readDockEntries = (): DockEntry[] => {
      try {
        const fs = platform.host.getFS()
        if (!fs.existsSync(DOCK_ITEMS_PATH)) return parseDockEntries({ pinned: DEFAULT_DOCK_PINNED })
        return parseDockEntries(JSON.parse(fs.readFileSync(DOCK_ITEMS_PATH, 'utf-8') as string))
      } catch { return [] }
    }
    const isDirectoryPath = (path: string) => {
      try { return platform.host.getFS().statSync(path).isDirectory() } catch { return false }
    }
    // What docks get: plain data. `name` is an app's command name (docks match
    // its windows by it); other kinds have none.
    const getLaunchItems = () => readDockEntries().map(entry => {
      if (entry.kind === 'divider') return { id: entry.id, kind: entry.kind, name: '', label: '', icon: '' }
      const meta = (entry.command ? (platform.host.getCommand(entry.command) as any)?.meta : undefined) ?? {}
      const fallbackIcon = entry.kind === 'app' ? (meta.icon ?? DEFAULT_ICON[entry.command!])
        : entry.kind === 'file' ? fileIconFor(entry.open!, isDirectoryPath(entry.open!))
        : 'bolt'
      return {
        id: entry.id,
        kind: entry.kind,
        name: entry.kind === 'app' ? entry.command! : '',
        label: defaultDockLabel(entry, meta.title),
        icon: safeIconName(entry.icon ?? fallbackIcon, 'apps'),
        // Kept only for the kernel's WmBridge type: no consumer runs it, and it
        // never carries DSL (audit KRN-3). Docks run an item by its id.
        cmd: '',
      }
    })

    // A command that isn't registered yet: apps register after the desktop is
    // on screen (systemd starts then), so a dock click can come first.
    const whenCommand = (name: string, timeoutMs = 15000): Promise<Command | undefined> => {
      const now = platform.host.getCommand(name)
      if (now) return Promise.resolve(now)
      return new Promise(resolve => {
        let sub: { unsubscribe: () => void } | undefined
        let done = false
        const finish = (cmd: Command | undefined) => {
          if (done) return
          done = true
          clearTimeout(timer)
          setTimeout(() => sub?.unsubscribe())
          resolve(cmd)
        }
        const timer = setTimeout(() => finish(undefined), timeoutMs)
        sub = platform.host.commands$.subscribe(() => {
          const cmd = platform.host.getCommand(name)
          if (cmd) finish(cmd)
        })
      })
    }

    // Runs a dock item the way the desktop menu runs the same kind of item
    // (contextmenu.tsx runContextMenuItem). `key` is an item id, or an app's
    // command name (docks before item ids).
    const runDockItem = (key: string) => {
      const entries = readDockEntries()
      const entry = entries.find(e => e.id === key && e.kind !== 'divider')
        ?? entries.find(e => e.kind === 'app' && e.command === key)
      if (!entry) {
        console.warn('[layout] wm.launch refused — not a dock item:', key)
        return
      }
      const args = Array.isArray(entry.args) ? entry.args : []
      const report = (err: unknown) => console.error(`[layout] dock item "${entry.title ?? entry.command ?? entry.open}" failed:`, err)
      try {
        if (entry.kind === 'file') {
          Promise.resolve(platform.host.exec(platform, entry.open!)).catch(report)
        } else if (entry.kind === 'command') {
          Promise.resolve(typeof entry.cmd === 'string'
            ? platform.host.execCommand(entry.cmd, platform, ...args.map(String))
            : platform.host.callCommand(entry.command!, ...args)).catch(report)
        } else {
          void whenCommand(entry.command!).then(cmd => {
            if (!cmd) { console.warn('[layout] dock item: no such app:', entry.command); return }
            // Commands with meta.callable=true manage their own lifecycle (overlay toggles,
            // singletons, etc.) — call them directly instead of wrapping in a WM window.
            if ((cmd.meta as any)?.callable) platform.host.callCommand(cmd.name, ...args)
            else windowManager.createWindow(cmd.name, ...args)
          }).catch(report)
        }
      } catch (err) { report(err) }
    }

    // What docks see of the window list: plain data, icons as checked names.
    const dockWindowList = (wins: TaskbarWindowInfo[]) => wins.map(w => ({
      pid: w.pid, name: w.name, title: w.title,
      icon: safeIconName(w.icon), minimized: w.minimized, active: w.active,
    }))

    registerWindowIpcHandlers(
      () => dockWindowList(windowsSubject.getValue()),
      (pid) => {
        const win = windowsSubject.getValue().find(w => w.pid === pid);
        win?.toggle();
      },
      platform.window,
      getLaunchItems,
    );
    // Docks may launch only what they were offered (audit WIN-7): an item of
    // the dock file, by id (or an app in it, by name), never an arbitrary
    // command or callable.
    platform.window.__wosWmBridge!.launch = runDockItem;
    // Window-list changes go only to the layout frames that asked for them
    // (the dock), not to every iframe in the document (audit KRN-13).
    windowsSubject.subscribe(wins => {
      postLayoutEvent('wm.windowsChanged', dockWindowList(wins));
    });
    // The dock's items change when the user saves them (Settings › Dock calls
    // reload-dock-items) and when an app in them registers (its title and icon).
    let publishedItems = ''
    const publishLaunchItems = (force = false) => {
      const items = getLaunchItems()
      const json = JSON.stringify(items)
      if (!force && json === publishedItems) return
      publishedItems = json
      postLayoutEvent('wm.launchItemsChanged', items)
    }
    platform.host.commands$.pipe(debounceTime(250)).subscribe(() => publishLaunchItems())
    const reloadDockItems = () => { publishLaunchItems(true); return true }
    platform.register('reload-dock-items', reloadDockItems)
    platform.host.registerCommand('reload-dock-items', reloadDockItems)
    // Light/dark for the dock (src/system/appearance.ts); only frames that asked
    // for 'ui.appearance' get it, and it carries nothing but 'light' or 'dark'.
    platform.host.appearance$?.subscribe(a => postLayoutEvent('ui.appearance', a));

    platform.register('open-window', onCommandClick)
    platform.register('open-new-window', onNewWindowClick)
    // The system file dialog (./file-dialog.tsx), behind host.showFileDialog.
    platform.register('file-dialog', (options?: FileDialogOptions) => showFileDialog(platform, options || {}))

    // Dock settings commands — read/write dock schema and persist to /etc/dock/{id}.json.
    // Dock ids name /opt/apps/dock/<id>.html and /etc/dock/<id>.json, so they
    // must be a plain name. The settings file path is built from the id the
    // layout opened, never from the dockId a dock frame reports about itself
    // through dock.registerSettings.
    const DOCK_ID_RE = /^[a-z0-9-]{1,64}$/
    let activeDockId = ''
    // The kernel keeps the last dock.registerSettings payload; it only counts
    // when it came from the dock that is open now.
    const getActiveDockBridge = () => {
        const bridge = platform.window.__wosDockBridge
        return bridge && activeDockId && bridge.dockId === activeDockId ? bridge : undefined
    }
    const getDockSchema = () => {
        const bridge = getActiveDockBridge()
        return bridge ? { schema: bridge.schema, dockId: activeDockId } : { schema: [], dockId: '' }
    }
    const setDockSetting = (data: { key: string; value: unknown }) => {
        const bridge = getActiveDockBridge()
        if (!bridge || typeof data?.key !== 'string') return false
        // Only keys the dock declared in its schema are persisted.
        const entry = bridge.schema.find((e: any) => e.key === data.key)
        if (!entry) return false
        entry.value = data.value
        try {
            const fs = platform.host.getFS()
            const settingsPath = `/etc/dock/${activeDockId}.json`
            let current: Record<string, unknown> = {}
            try { current = JSON.parse(fs.readFileSync(settingsPath, 'utf-8') as string) } catch (_) {}
            current[data.key] = data.value
            if (!fs.existsSync('/etc/dock')) fs.mkdirSync('/etc/dock', { recursive: true })
            fs.writeFileSync(settingsPath, JSON.stringify(current, null, 2))
        } catch (_) {}
        postLayoutEvent('dock.settingChanged', { key: data.key, value: data.value })
        return true
    }
    platform.register('get-dock-schema', getDockSchema)
    platform.host.registerCommand('get-dock-schema', getDockSchema)
    platform.register('set-dock-setting', setDockSetting)
    platform.host.registerCommand('set-dock-setting', setDockSetting)

    // Desktop-icons settings commands — same shape as get-dock-schema/
    // set-dock-setting, but the active variant's schema array lives in-process
    // (activeDesktopSchema) rather than behind an IPC bridge, since desktop
    // variants aren't sandboxed. Settings > Managers polls get-desktop-schema
    // the same way it polls get-dock-schema for the active dock.
    const getDesktopSchema = () => ({ desktopId: activeDesktopId, schema: activeDesktopSchema })
    const setDesktopSetting = (data: { key: string; value: unknown }) => {
        // Only keys the active (shipped, validated) variant declared are persisted,
        // to /etc/desktop/<its id>.json.
        if (typeof data?.key !== 'string' || !desktopVariantPath(activeDesktopId)) return false
        const entry = activeDesktopSchema.find(e => e.key === data.key)
        if (!entry) return false
        entry.value = data.value
        try {
            const fs = platform.host.getFS()
            if (!fs.existsSync('/etc/desktop')) fs.mkdirSync('/etc/desktop', { recursive: true })
            const settingsPath = `/etc/desktop/${activeDesktopId}.json`
            let current: Record<string, unknown> = {}
            try { current = JSON.parse(fs.readFileSync(settingsPath, 'utf-8') as string) } catch (_) {}
            current[data.key] = data.value
            fs.writeFileSync(settingsPath, JSON.stringify(current, null, 2))
        } catch (_) {}
        try { activeDesktopModule?.applySetting?.(data.key, data.value) } catch (err) { console.error('[desktop-manager] applySetting failed:', err) }
        return true
    }
    platform.register('get-desktop-schema', getDesktopSchema)
    platform.host.registerCommand('get-desktop-schema', getDesktopSchema)
    platform.register('set-desktop-setting', setDesktopSetting)
    platform.host.registerCommand('set-desktop-setting', setDesktopSetting)

    // Switch the active desktop-icons variant - DesktopMount's subscription to
    // desktopManagerSubject reacts immediately (hot-swap, no reload), mirroring
    // openVfsDock's immediate-replace semantics for the dock.
    const openVfsDesktop = (id: string) => desktopManagerSubject.next(id || 'default')
    platform.register('open-vfs-desktop', openVfsDesktop)
    platform.host.registerCommand('open-vfs-desktop', openVfsDesktop)

    // Open a VFS dock HTML as a fixed-position frameless iframe in the layout.
    // Sandboxed (no same-origin), IPC SDK inlined so it can communicate.
    // Auto-hide behaviour: dock starts hidden below the viewport (translateY 100%,
    // pointer-events:none) so it never blocks app content. Moving the mouse within
    // TRIGGER_PX of the bottom edge reveals it; moving away hides it after a delay.
    const closeVfsDock = () => {
        const doc = platform.window.document

        // Abort previous dock's listeners (and its IPC registration) before replacing it.
        const existing = doc.getElementById('vfs-dock-iframe') as HTMLIFrameElement | null
        if (existing) {
            const cleanup = (existing as any).__dockCleanup
            if (typeof cleanup === 'function') cleanup()
            existing.remove()
        }
        activeDockId = ''
        doc.body.classList.remove('vfs-dock-active')
        doc.body.classList.remove('vfs-dock-occupy')
        doc.documentElement.style.removeProperty('--vfs-dock-height')
    }

    const openVfsDock = (id: string) => {
        const doc = platform.window.document
        closeVfsDock()

        if (!id || id === 'none') return
        if (typeof id !== 'string' || !DOCK_ID_RE.test(id)) { console.warn('[dock] invalid dock id:', id); return }

        const fs = platform.host.getFS()
        const dockPath = `/opt/apps/dock/${id}.html`
        if (!fs.existsSync(dockPath)) { console.warn('[dock] not found:', dockPath); return }

        try {
            const ipcSdk = fs.existsSync('/usr/lib/ipc.js')
                ? (fs.readFileSync('/usr/lib/ipc.js', 'utf-8') as string) : ''
            const appHtml = fs.readFileSync(dockPath, 'utf-8') as string
            const safeIpcSdk = ipcSdk.replace(/<\/script>/gi, '<\\/script>')
            const sdkTag = `<script>\n${safeIpcSdk}\n</script>`
            const srcdoc = appHtml.includes('</head>')
                ? appHtml.replace('</head>', `${sdkTag}\n</head>`)
                : `${sdkTag}\n${appHtml}`
            // Read optional height hint from HTML comment: <!-- dock:height=80 -->
            const hMatch = appHtml.match(/<!--\s*dock:height=(\d+)\s*-->/)
            const h = hMatch ? parseInt(hMatch[1]) : 64

            const iframe = doc.createElement('iframe') as HTMLIFrameElement
            iframe.id = 'vfs-dock-iframe'
            iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals')
            iframe.srcdoc = srcdoc
            // Hidden by default: translated off screen + no pointer events.
            // Transition eases the slide-in/out animation.
            iframe.style.cssText = `position:fixed;bottom:0;left:0;width:100%;height:${h}px;border:none;background:transparent;z-index:9000;pointer-events:none;transform:translateY(100%);transition:transform 0.18s ease;`
            doc.body.appendChild(iframe)
            activeDockId = id
            // Exactly what docks/*.html use (audit WIN-7): the window list,
            // toggling a window, launching one of the offered launch items,
            // registering their settings schema, and reading their own
            // settings file. They are sent the window-list and setting events.
            const dockFrame = attachLayoutFrame(iframe, {
                id: `dock:${id}`,
                events: ['wm.getWindows', 'wm.toggleWindow', 'wm.getLaunchItems', 'wm.launch', 'dock.registerSettings', 'fs.readText'],
                fs: { read: [`/etc/dock/${id}.json`] },
            }, ['wm.windowsChanged', 'wm.launchItemsChanged', 'dock.settingChanged', 'ui.appearance'], {
                onRenavigate: closeVfsDock,
                onFirstLoad: () => postLayoutEvent('ui.appearance', platform.host.getAppearance?.() ?? 'dark'),
            })
            doc.body.classList.add('vfs-dock-active')
            doc.documentElement.style.setProperty('--vfs-dock-height', `${h}px`)

            // ── Auto-hide logic ──────────────────────────────────────────────
            // Pixels from the bottom of the viewport that trigger reveal.
            const TRIGGER_PX = 14
            let shown = false
            let hideTimer: ReturnType<typeof setTimeout> | null = null
            // When no windows are open the dock stays visible; auto-hide only
            // activates while at least one window exists.
            let windowsOpen = windowsSubject.getValue().length > 0

            const showDock = () => {
                if (shown) return
                shown = true
                if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
                iframe.style.transform = 'translateY(0)'
                iframe.style.pointerEvents = 'auto'
            }

            const hideDock = (ms = 450) => {
                if (hideTimer) clearTimeout(hideTimer)
                hideTimer = setTimeout(() => {
                    shown = false
                    iframe.style.transform = 'translateY(100%)'
                    iframe.style.pointerEvents = 'none'
                }, ms)
            }

            // Mouse moves over the main document (fires when NOT over the iframe).
            const onDocMouseMove = (e: MouseEvent) => {
                if (!windowsOpen) return // stays pinned open
                const fromBottom = doc.documentElement.clientHeight - e.clientY
                if (fromBottom <= TRIGGER_PX) {
                    showDock()
                } else if (shown) {
                    hideDock()
                }
            }

            // Mouse entered the iframe element → cancel any pending hide.
            const onIframeEnter = () => {
                shown = true
                if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
            }

            // Mouse left the iframe element → schedule hide only when apps are open.
            const onIframeLeave = () => { if (windowsOpen) hideDock(450) }

            doc.addEventListener('mousemove', onDocMouseMove)
            iframe.addEventListener('mouseenter', onIframeEnter)
            iframe.addEventListener('mouseleave', onIframeLeave)

            // Subscribe to window count changes to switch between pinned and auto-hide.
            const winsSub = windowsSubject.subscribe(wins => {
                const hadWindows = windowsOpen
                windowsOpen = wins.length > 0
                if (!windowsOpen && hadWindows) {
                    // Last window closed → pin dock visible immediately.
                    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
                    showDock()
                } else if (windowsOpen && !hadWindows) {
                    // First window opened → start auto-hide; hide after short delay.
                    hideDock(800)
                }
            })

            // Show dock immediately when no windows are open on mount.
            if (!windowsOpen) showDock()

            // Store cleanup so switching docks removes the old listeners.
            ;(iframe as any).__dockCleanup = () => {
                dockFrame.detach()
                doc.removeEventListener('mousemove', onDocMouseMove)
                iframe.removeEventListener('mouseenter', onIframeEnter)
                iframe.removeEventListener('mouseleave', onIframeLeave)
                if (hideTimer) clearTimeout(hideTimer)
                winsSub.unsubscribe()
            }
            // ────────────────────────────────────────────────────────────────

        } catch (err) {
            console.error('[dock-manager] Failed to open dock:', err)
        }
    }

    // Toggle whether the dock reserves bottom space (shrinks content-area).
    const setDockOccupy = (occupy: boolean) => {
        const doc = platform.window.document
        const fs = platform.host.getFS()
        try {
            const cfg = fs.existsSync('/etc/managers.json')
                ? JSON.parse(fs.readFileSync('/etc/managers.json', 'utf-8') as string) : {}
            cfg.occupyBottom = occupy
            fs.writeFileSync('/etc/managers.json', JSON.stringify(cfg, null, 2))
        } catch (_) {}
        const h = doc.documentElement.style.getPropertyValue('--vfs-dock-height')
        if (occupy && h) doc.body.classList.add('vfs-dock-occupy')
        else doc.body.classList.remove('vfs-dock-occupy')
    }

    platform.register('open-vfs-dock', openVfsDock)
    platform.host.registerCommand('open-vfs-dock', openVfsDock)
    platform.register('set-dock-occupy', setDockOccupy)
    platform.host.registerCommand('set-dock-occupy', setDockOccupy)

    // Restore dock from persisted config on layout boot.
    // Default to 'default' VFS dock when no config exists — the compiled taskbar is hidden.
    try {
        const fs = platform.host.getFS()
        const cfg = fs.existsSync('/etc/managers.json')
            ? JSON.parse(fs.readFileSync('/etc/managers.json', 'utf-8') as string)
            : { dockManager: 'default' }
        if (cfg.dockManager && cfg.dockManager !== 'none') openVfsDock(cfg.dockManager)
        if (cfg.desktopManager) openVfsDesktop(cfg.desktopManager)
    } catch (_) {}

    const root = createRoot(container)
    const contextMenuRef = React.createRef<HTMLDivElement>()
    // registerContextMenu(container, contextMenuRef)
    container.addEventListener('click', ev => {
        const clickTarget = ev.target as HTMLDivElement;
        const contextTarget = contextMenuRef.current as HTMLDivElement;
        if (!contextTarget) return;


        if (!contextTarget.contains(clickTarget)) {
            contextTarget.style.display = 'none';
        }
    })

    const openFile = (file: FileType) => {
        platform.host.exec(platform, file.path)
    }

    const contextMenuItems: Array<ContextMenuItem> = [
        // {id: 'edit_file', type:'action', title: 'Edit'},
        // {id: 'open_file', type:'action', title: 'Open'},
        // {id: 'delete_file', type:'action', title: 'Delete'},
    ]

    const contextMenuComponentRef = ({
        current: {
            setItems: (items: Array<ContextMenuItem>) => { },
            setOnClick: (callback: (item: ContextMenuItem) => void) => { }
        }
    })

    // Delete from a desktop icon, the way Files does it: a folder goes through 'rmdir'
    // (with its contents). 'rm' is unlink, which left folders in place without an error.
    // The fs service announces the removal, so the desktop drops the icon.
    const deleteDesktopEntry = (path: string, name: string) => {
        const fs = platform.host.getFS()
        let error = ''
        try {
            const isDir = fs.statSync(path).isDirectory()
            ;(platform.host.getService('root', 'fs') as Function)(isDir ? 'rmdir' : 'rm', path)
            if (fs.existsSync(path)) error = 'It is still there.'
        } catch (err) {
            error = (err as Error)?.message || String(err)
        }
        if (error) platform.host.callCommand('notify', { title: `Couldn't delete "${name}"`, body: error, duration: 5000 })
    }

    // Desktop icon actions: the path travels as a value (audit KRN-3) — a file
    // name can't become code however it is spelled.
    const showFileActionsHandler =(file: FileType, event: React.MouseEvent<HTMLDivElement, MouseEvent>) => {
        const path = file.path
        const items: Array<ContextMenuItem> = [
            { id: 'edit_file',   type: 'action', title: 'Edit',   command: 'ui.notepad', args: [path], window: true },
            { id: 'open_file',   type: 'action', title: 'Open',   command: 'ui.iframe',  args: [path], window: true },
            { id: 'delete_file', type: 'action', title: 'Delete', onSelect: () => deleteDesktopEntry(path, file.name) },
        ]
        if (file.type === 'file') {
            const ext = file.name.split('.').pop()?.toLowerCase() || ''
            // Edit (Notepad) and Open (Browser) are already above: don't list them again.
            const offered = new Set(['ui.notepad', 'ui.iframe'])
            const owChildren: Array<ContextMenuItem> = platform.host.getCommandsForExtension(ext)
                .filter(app => !offered.has(app.name))
                .map(app => ({
                    id: `ow_${app.name}`, type: 'action' as const, title: app.title,
                    command: app.name, args: [path], window: true,
                }))
            if (owChildren.length) {
                items.push({ id: 'divider_ow', type: 'divider', title: '' })
                items.push({ id: 'open_with', type: 'group', title: 'Open with', children: owChildren })
            }
        }
        showContextMenuHandler(event.clientX, event.clientY, items)
    }


    let contextMenuResizeObserver: ResizeObserver | null = null
    const showContextMenuHandler = (x: number, y: number, items: Array<ContextMenuItem>) => {
        if (!contextMenuRef.current) return;

        contextMenuComponentRef.current.setItems(items);
        contextMenuComponentRef.current.setOnClick(item => {
            contextMenuRef.current!.style.display = 'none';
            try {
                const result = runContextMenuItem(item) as any
                if (result && typeof result.catch === 'function') result.catch((err: unknown) => console.error('[contextmenu]', err))
            } catch (err) {
                console.error('[contextmenu]', err)
            }
        });

        contextMenuRef.current.style.visibility = 'hidden';
        contextMenuRef.current.style.display = 'block';
        contextMenuRef.current.style.top = `${y}px`;
        contextMenuRef.current.style.left = `${x}px`;

        // Keep the menu on screen: flip it left of the pointer if it would run off the
        // right edge, and shift it up if it would run off the bottom. Item styles can
        // land after the first measurement (the template module loads lazily), so
        // re-place whenever the menu's size changes while it's open; a menu taller
        // than the window scrolls (.contextmenu max-height, styles/contextmenu.ts).
        const place = () => {
            const menu = contextMenuRef.current
            if (!menu || menu.style.display === 'none') return
            const rect = menu.getBoundingClientRect()
            const vw = platform.window.innerWidth
            const vh = platform.window.innerHeight
            const margin = 8
            menu.style.left = `${x + rect.width > vw - margin ? Math.max(margin, x - rect.width) : x}px`
            menu.style.top = `${y + rect.height > vh - margin ? Math.max(margin, vh - rect.height - margin) : y}px`
        }
        contextMenuResizeObserver?.disconnect()
        const ResizeObserverCtor = (platform.window as any).ResizeObserver as typeof ResizeObserver | undefined
        contextMenuResizeObserver = ResizeObserverCtor ? new ResizeObserverCtor(() => place()) : null
        contextMenuResizeObserver?.observe(contextMenuRef.current)
        // setTimeout(0) fires after React flushes the setItems re-render.
        setTimeout(() => {
            const menu = contextMenuRef.current
            if (!menu) return
            place()
            menu.style.visibility = ''
        }, 0)

    }

    platform.register('show-context-menu', showContextMenuHandler)

    // Desktop right-click menu: load items from /etc/contextmenu.json (VFS),
    // falling back to a minimal hardcoded set if the file is absent or invalid.
    // Entries there are user-authored (Settings › Context Menu builds them):
    // `command`/`window`/`args`, an `open` path or `cmd` DSL (decisions.md D9),
    // and get no values from the layout; anything that isn't a plain entry is
    // dropped. Submenus nest up to MAX_SUBMENU_DEPTH; `icon` must be a
    // Material Symbols name.
    const loadContextMenuItems = (): Array<ContextMenuItem> => {
        const fallback: Array<ContextMenuItem> = [
            { id: '1', type: 'action', title: 'Explorer', command: 'explorer',    window: true },
            { id: '4', type: 'action', title: 'Settings', command: 'ui.settings', window: true },
            { id: '0', type: 'action', title: 'Terminal', command: 'ui.terminal', window: true },
        ]
        const toEntry = (depth: number) => (item: any, index: number): ContextMenuItem | null => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return null
            const type = ['action', 'group', 'divider', 'submenu'].includes(item.type) ? item.type : 'action'
            const nests = type === 'submenu' ? depth < MAX_SUBMENU_DEPTH : type === 'group'
            const children = nests && Array.isArray(item.children)
                ? item.children.map(toEntry(type === 'submenu' ? depth + 1 : depth)).filter((c: ContextMenuItem | null): c is ContextMenuItem => !!c)
                : (type === 'submenu' ? [] : undefined)
            const entry: ContextMenuItem = { ...item, id: String(item.id ?? index), title: String(item.title ?? ''), type, children, onSelect: undefined }
            if (!isMenuIconName(entry.icon)) delete entry.icon
            if (entry.open !== undefined && (typeof entry.open !== 'string' || !entry.open.startsWith('/'))) delete entry.open
            return entry
        }
        try {
            const fs = platform.host.getFS()
            if (fs.existsSync('/etc/contextmenu.json')) {
                let parsed = JSON.parse(fs.readFileSync('/etc/contextmenu.json', 'utf-8') as string)
                // The file is user-editable, so boot never replaces an existing copy. Entries the
                // OS used to ship and no longer does are taken out of it here, once: only exact
                // copies (same title and cmd), so anything the user wrote stays.
                if (Array.isArray(parsed)) {
                    const kept = parsed.filter((e: any) => !RETIRED_CONTEXT_MENU_ENTRIES.some(r => e && e.title === r.title && e.cmd === r.cmd))
                    if (kept.length !== parsed.length) {
                        parsed = kept
                        try { fs.writeFileSync('/etc/contextmenu.json', JSON.stringify(kept, null, 4) + '\n') } catch (_) {}
                    }
                }
                const entries = Array.isArray(parsed)
                    ? parsed.map(toEntry(0)).filter((e: ContextMenuItem | null): e is ContextMenuItem => !!e)
                    : []
                if (entries.length) return entries
            }
        } catch (_) {}
        return fallback
    }

    const onContextMenu: React.MouseEventHandler<HTMLDivElement>  = (event) => {
        if ((event.target as HTMLElement).closest('.window, iframe')) return;
        // Already handled inside (a desktop icon opened its file menu): not every desktop
        // variant stops the event, and the desktop menu used to replace the file menu.
        if (event.nativeEvent.defaultPrevented) return;
        event.preventDefault()
        showContextMenuHandler(event.clientX, event.clientY, loadContextMenuItems())
    }
    root.render(
        <LayoutShell
            contentRef={contentRef}
            contextMenuRef={contextMenuRef}
            onCommandClick={onCommandClick}
            onContextMenu={onContextMenu}
            openFile={openFile}
            showFileActionsHandler={showFileActionsHandler}
            contextMenuComponentRef={contextMenuComponentRef}
        />
    )

}


// TODO: convert registerContextMenu to ReactHook, to prevent multiple addEventListener
const registerContextMenu = (container: HTMLElement, ref: React.RefObject<HTMLDivElement>) => {
    container.addEventListener('contextmenu', event => {
        event.preventDefault();
        // console.log(event)
        if (ref.current) {
            ref.current.style.display = 'block'
            ref.current.style.top = `${event.clientY}px`
            ref.current.style.left = `${event.clientX}px`
        }
    })
}


platform.events$.pipe(filter(x => x.type === 'loaded')).subscribe(
    event => {
        const container = platform.window.document.createElement('div')
        container.classList.add('layout-default')
        platform.host.appendDomElement(container)
        render(container)
    }
)

platform.events$.pipe(filter(x => x.type === 'exit')).subscribe(
    event => {
        console.log(event)
    }
)
