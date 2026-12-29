// XML Viewer (`ui.xml-parser`): an XML file's tree beside its source, with
// well-formedness problems, Format and Minify. The tree and the source are linked:
// clicking one selects the other.
//
// `ui.xml-parser(body, props, target?)`: target is a vfs path or a FileType (Files'
// Open with); without one the window starts empty, for pasting.
import { Platform, UICallbackProps } from '@shared/index'
import { FileType } from '@shared/types'
import { followAppearance } from '@shared/glass'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { App, XML_EXTENSIONS } from './app'
import { XML_VIEWER_CSS } from './styles'

const platform: Platform = Platform.getInstance()

const pathOf = (target: unknown): string | null => {
    const raw = typeof target === 'string' ? target : target && typeof target === 'object' ? (target as FileType).path : undefined
    if (typeof raw !== 'string' || !raw.trim()) return null
    try { return platform.host.pathPolicy.normalizePath(raw) } catch (_) { return null }
}

platform.host.registerCommand('ui.xml-parser', (body: HTMLBodyElement, props: UICallbackProps, target?: FileType | string) => {
    const doc = body.ownerDocument
    const win = doc.defaultView!

    const windowProps = props as UICallbackProps & { setWindowMaterial?: (material: string) => void }
    if (typeof windowProps.setWindowMaterial === 'function') windowProps.setWindowMaterial('glass')
    followAppearance(platform, doc)
    const sheet = new win.CSSStyleSheet()
    sheet.replaceSync(XML_VIEWER_CSS)
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet]

    try {
        const r = props.getBoundingClientRect() as Record<string, number>
        const vw = platform.window.innerWidth, vh = platform.window.innerHeight
        const width = Math.min(1040, vw - 16), height = Math.min(680, vh - 16)
        const left = r.left + width > vw - 8 ? Math.max(8, vw - 8 - width) : r.left
        const top = r.top + height > vh - 8 ? Math.max(8, vh - 8 - height) : r.top
        props.setBoundingClientRect({ left, top, width, height })
    } catch (_) { /* keep the default size */ }
    props.setWindowView(true)

    const container = doc.createElement('div')
    container.style.height = '100%'
    body.appendChild(container)
    const root = createRoot(container)
    root.render(<App platform={platform} props={props} win={win} initialPath={pathOf(target)} />)
    props.onDestroy(() => { setTimeout(() => root.unmount(), 0) })
}, {
    icon: 'account_tree',
    title: 'XML Viewer',
    description: 'Shows an XML, SVG, RSS or plist file as a tree beside its source, points out mistakes, and formats it.',
    fullScreen: false,
    fileExtensions: XML_EXTENSIONS,
})
