// Notepad (`ui.notepad`): a VS Code–style editor on the glass material. The workbench is
// app.tsx; this file registers the command and mounts it in the window.
//
// `ui.notepad(body, props, target?)`: target is a file path (opens that file; a missing
// path opens an empty editor that Save creates), a folder (opens it as the workspace and
// restores its editors), a FileType object, or nothing (restores the last workspace).
import { Platform, UICallbackProps } from '@shared/index'
import { FileType } from '@shared/types'
import { followAppearance } from '@shared/glass'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { NOTEPAD_CSS } from './styles'
import { App, Launch, LiveWindow, liveWindows } from './app'

const platform: Platform = window.platform

const fullScreenCallbackRef = { current: (..._args: any[]) => { } }
const resizeCallbackRef = { current: (..._args: any[]) => { } }
platform.register('fullscreen', (...args: any[]) => fullScreenCallbackRef.current(...args))
platform.register('resize', (...args: any[]) => resizeCallbackRef.current(...args))

const toLaunch = (fs: any, target: unknown): Launch => {
    const raw = typeof target === 'string' ? target : target && typeof target === 'object' ? (target as FileType).path : undefined
    if (typeof raw !== 'string' || !raw.trim()) return { kind: 'none' }
    let path: string
    try { path = platform.host.pathPolicy.normalizePath(raw) } catch (_) { return { kind: 'none' } }
    let dir = false
    try { dir = fs.statSync(path).isDirectory() } catch (_) { /* a new file */ }
    return dir ? { kind: 'folder', path } : { kind: 'file', path }
}

platform.host.registerCommand('ui.notepad', (body: HTMLBodyElement, props: UICallbackProps, target?: FileType | string) => {
    const fs = platform.host.getFS()
    const doc = body.ownerDocument
    const win = doc.defaultView!

    // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
    const windowProps = props as UICallbackProps & { setWindowMaterial?: (material: string) => void }
    if (typeof windowProps.setWindowMaterial === 'function') windowProps.setWindowMaterial('glass')
    followAppearance(platform, doc)
    const styles = new (win as any).CSSStyleSheet() as CSSStyleSheet
    styles.replaceSync(NOTEPAD_CSS)
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, styles]

    // A roomy window, kept on screen.
    try {
        const r = props.getBoundingClientRect() as Record<string, number>
        const vw = platform.window.innerWidth, vh = platform.window.innerHeight
        const width = Math.min(1180, vw - 16), height = Math.min(740, vh - 16)
        const left = r.left + width > vw - 8 ? Math.max(8, vw - 8 - width) : r.left
        const top = r.top + height > vh - 8 ? Math.max(8, vh - 8 - height) : r.top
        props.setBoundingClientRect({ left, top, width, height })
    } catch (_) { /* keep the default size */ }

    const launch = toLaunch(fs, target)
    props.setTitle(launch.kind === 'none' ? 'Notepad' : launch.path.split('/').pop() || 'Notepad')
    props.setWindowView(true)
    fullScreenCallbackRef.current = props.toggleFullScreen
    resizeCallbackRef.current = props.setBoundingClientRect

    const container = doc.createElement('div')
    container.style.height = '100%'
    body.appendChild(container)
    const root = createRoot(container)
    root.render(<App platform={platform} props={props} win={win} launch={launch} />)
    props.onDestroy(() => { setTimeout(() => root.unmount(), 0) })
}, { icon: 'edit_note', title: 'Notepad', description: 'Text and code editor: write notes, edit any text file, work in a folder as a project, search in files.', fullScreen: false, fileExtensions: ['*'], reuseWindow: (target?: FileType | string) => reuseWindow(target) })

// Opening Notepad when it's already open uses the window you were working in, like an
// editor does (the window manager brings it to the front; src/core/window-manager.ts):
// - a file: the window that has it open, else the one whose folder holds it, else the
//   last active one, as a new tab;
// - a folder: the window that has it open, else the last active window if it's empty;
//   otherwise a new window;
// - nothing: the last active window.
// "New Window" (and host.openNewWindow) always opens another one.
const reuseWindow = (target: unknown): number | undefined => {
    for (const w of liveWindows) if (!w.attached()) liveWindows.delete(w)
    const open = [...liveWindows].sort((a, b) => b.lastActive - a.lastActive)
    if (!open.length) return undefined
    const launch = toLaunch(platform.host.getFS(), target)
    const within = (dir: string | null, path: string) => {
        try { return !!dir && platform.host.pathPolicy.isInside(dir, path) } catch (_) { return false }
    }
    let w: LiveWindow | undefined
    if (launch.kind === 'file') {
        w = open.find(x => x.has(launch.path)) || open.find(x => within(x.workspace(), launch.path)) || open[0]
    } else if (launch.kind === 'folder') {
        w = open.find(x => x.workspace() === launch.path) || (open[0].isEmpty() ? open[0] : undefined)
    } else {
        w = open[0]
    }
    if (!w) return undefined
    if (launch.kind !== 'folder' || w.workspace() !== launch.path) w.open(launch)
    return w.pid
}
