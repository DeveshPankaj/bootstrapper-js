// Notepad (`ui.notepad`): a VS Code–style editor on the glass material. The workbench is
// app.tsx; this file registers the command and mounts it in the window.
//
// `ui.notepad(body, props, target?)`: target is a file path (opens that file; a missing
// path opens an empty editor that Save creates), a folder (opens it as the workspace and
// restores its editors), a FileType object, or nothing (restores the last workspace).
import { Platform, UICallbackProps } from '@shared/index'
import { FileType } from '@shared/types'
import { followAppearance } from '@shared/glass'
import type _React from 'react'
import type { createRoot as _createRoot } from 'react-dom/client'
import { React, createRoot, setReact } from './react'
import { NOTEPAD_CSS } from './styles'
import { App, Launch } from './app'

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
    setReact(
        platform.getService('React') as typeof _React,
        (platform.getService('ReactDOM') as { createRoot: typeof _createRoot }).createRoot,
    )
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
}, { icon: 'edit_note', title: 'Notepad', fullScreen: false, fileExtensions: ['*'] })
