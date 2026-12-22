// Desktop icon manager — the default desktop icon renderer.
// Loaded and mounted by the layout on boot, from the static copy that ships
// with the build (the vfs copy is view-only); exports { render }.
//
// API: render(container, api) where api = { openFile, showFileActions }
// Return a cleanup function (or nothing) from render.

const React = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')

const DESKTOP_DIR = '/home/user1'

const EXT_ICON_MAP = {
    '.js':    '/(sw)/usr/share/icons/js-icon.png',
    '.ts':    '/(sw)/usr/share/icons/ts-icon.png',
    '.proj':  '/(sw)/usr/share/icons/game-icon.png',
    '.html':  '/(sw)/usr/share/icons/html-icon.png',
    '.png':   '/(sw)/usr/share/icons/png-icon.png',
    '.jpg':   '/(sw)/usr/share/icons/png-icon.png',
    '.jpeg':  '/(sw)/usr/share/icons/png-icon.png',
    '.gif':   '/(sw)/usr/share/icons/png-icon.png',
    '.webp':  '/(sw)/usr/share/icons/png-icon.png',
    '.svg':   '/(sw)/usr/share/icons/png-icon.png',
    '.bmp':   '/(sw)/usr/share/icons/png-icon.png',
    '.ico':   '/(sw)/usr/share/icons/png-icon.png',
    '.avif':  '/(sw)/usr/share/icons/png-icon.png',
    '.run':   '/(sw)/usr/share/icons/bash.png',
    '.md':    '/(sw)/usr/share/icons/note-icon.webp',
    '.json':  '/(sw)/usr/share/icons/json.png',
    '.db':    '/(sw)/usr/share/icons/db-icon.svg',
    '.sqlite':'/(sw)/usr/share/icons/db-icon.svg',
    '.sqlite3':'/(sw)/usr/share/icons/db-icon.svg',
    '.pdf':   '/(sw)/usr/share/icons/pdf-icon.svg',
    '.ipynb': '/(sw)/usr/share/icons/ipynb-icon.png',
    '.mp3':   '/(sw)/usr/share/icons/audio-icon.png',
    '.wav':   '/(sw)/usr/share/icons/audio-icon.png',
    '.ogg':   '/(sw)/usr/share/icons/audio-icon.png',
    '.flac':  '/(sw)/usr/share/icons/audio-icon.png',
    '.m4a':   '/(sw)/usr/share/icons/audio-icon.png',
    '.aac':   '/(sw)/usr/share/icons/audio-icon.png',
    '.opus':  '/(sw)/usr/share/icons/audio-icon.png',
    '.mp4':   '/(sw)/usr/share/icons/video-icon.svg',
    '.mkv':   '/(sw)/usr/share/icons/video-icon.svg',
    '.webm':  '/(sw)/usr/share/icons/video-icon.svg',
    '.':      '/(sw)/usr/share/icons/folder-icon.png',
    '':       '/(sw)/usr/share/icons/invalid-file-icon.png',
}

const IMAGE_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.webp','.svg','.bmp','.ico','.avif'])

const getExt = (name) => {
    const dot = name.lastIndexOf('.')
    if (dot === -1) return ''
    return name.slice(dot).toLowerCase()
}

const getIconUrl = (file) => {
    if (file.type === 'dir') return EXT_ICON_MAP['.']
    const ext = getExt(file.name)
    if (IMAGE_EXTS.has(ext)) return `/(sw)${file.path}`
    return EXT_ICON_MAP[ext] || EXT_ICON_MAP['']
}

const readDir = () => {
    const fs = platform.host.getFS()
    try {
        return fs.readdirSync(DESKTOP_DIR, {}).map(name => ({
            name,
            path: `${DESKTOP_DIR}/${name}`,
            type: fs.statSync(`${DESKTOP_DIR}/${name}`).isDirectory() ? 'dir' : 'file',
            meta: { ext: getExt(name) },
        }))
    } catch (_) { return [] }
}

// Re-reads the desktop folder when it changes: at once when a change is announced
// ('vfs:changed' on the top window, e.g. a Delete here or in Files), and every 2 s for
// changes nobody announces (Terminal, an app saving to the desktop). It re-renders only
// when the listing differs.
const sameListing = (a, b) => a.length === b.length && a.every((f, i) => f.name === b[i].name && f.type === b[i].type)
const touchesDesktop = (p) => typeof p !== 'string' || p === DESKTOP_DIR ||
    p.slice(0, p.lastIndexOf('/')) === DESKTOP_DIR || DESKTOP_DIR.startsWith(p === '/' ? '/' : p + '/')
const useDesktopFiles = () => {
    const [files, setFiles] = React.useState(readDir)
    React.useEffect(() => {
        const refresh = () => setFiles(prev => { const next = readDir(); return sameListing(prev, next) ? prev : next })
        const onChanged = (e) => { if (touchesDesktop(e && e.detail && e.detail.path)) refresh() }
        const top = window.top
        top.addEventListener('vfs:changed', onChanged)
        const timer = setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 2000)
        return () => { top.removeEventListener('vfs:changed', onChanged); clearInterval(timer) }
    }, [])
    return files
}

const ORDER_PATH = `${DESKTOP_DIR}/.desktop-order.json`

const readOrder = () => {
    try { return JSON.parse(platform.host.getFS().readFileSync(ORDER_PATH, 'utf-8')) } catch { return [] }
}

const saveOrder = (names) => {
    try { platform.host.getFS().writeFileSync(ORDER_PATH, JSON.stringify(names)) } catch {}
}

// The icon columns only scroll sideways, so a plain (vertical) mouse wheel scrolls them.
const scrollSideways = (e) => {
    const el = e.currentTarget
    if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
    el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1)
}

const DesktopIcons = ({ onOpen, onContextMenu }) => {
    const files = useDesktopFiles()
    const [selected, setSelected] = React.useState(null)
    const [order, setOrder] = React.useState(readOrder)
    const [dragOver, setDragOver] = React.useState(null)
    const dragSrc = React.useRef(null)

    const sortedFiles = React.useMemo(() => {
        if (!order.length) return files
        return [...files].sort((a, b) => {
            const ia = order.indexOf(a.name), ib = order.indexOf(b.name)
            if (ia === -1 && ib === -1) return 0
            if (ia === -1) return 1
            if (ib === -1) return -1
            return ia - ib
        })
    }, [files, order])

    const onDragStart = (e, name) => {
        dragSrc.current = name
        e.dataTransfer.setData('application/x-desktop-reorder', name)
        e.dataTransfer.effectAllowed = 'move'
    }
    const onDragOver = (e, name) => {
        if (!e.dataTransfer.types.includes('application/x-desktop-reorder')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setDragOver(name)
    }
    const onDrop = (e, targetName) => {
        e.preventDefault()
        setDragOver(null)
        const src = dragSrc.current
        if (!src || src === targetName) return
        const names = sortedFiles.map(f => f.name)
        const from = names.indexOf(src), to = names.indexOf(targetName)
        if (from === -1 || to === -1) return
        names.splice(from, 1)
        names.splice(to, 0, src)
        saveOrder(names)
        setOrder(names)
    }
    const onDragEnd = () => { dragSrc.current = null; setDragOver(null) }

    return React.createElement('div', {
        className: 'vfs-desktop-icons',
        onClick: (e) => {
            if (e.target.classList.contains('vfs-desktop-icons')) setSelected(null)
        },
        onWheel: scrollSideways,
    },
        sortedFiles.map(file =>
            React.createElement('div', {
                key: file.path,
                className: 'vfs-desktop-icon' +
                    (selected === file.path ? ' selected' : '') +
                    (dragOver === file.name ? ' drag-over' : ''),
                draggable: true,
                onDragStart: (e) => onDragStart(e, file.name),
                onDragOver: (e) => onDragOver(e, file.name),
                onDragLeave: () => setDragOver(null),
                onDrop: (e) => onDrop(e, file.name),
                onDragEnd,
                onClick: (e) => { e.stopPropagation(); setSelected(file.path) },
                onDoubleClick: (e) => { e.stopPropagation(); setSelected(null); onOpen(file) },
                onContextMenu: (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(file, e) },
            },
                React.createElement('div', {
                    className: 'vfs-desktop-icon-img',
                    style: {
                        backgroundImage: `url('${getIconUrl(file)}')`,
                        backgroundSize: 'contain',
                        backgroundRepeat: 'no-repeat',
                        backgroundPosition: 'center',
                    },
                }),
                React.createElement('span', { className: 'vfs-desktop-icon-label' }, file.name)
            )
        )
    )
}

const DESKTOP_CSS = `
/* Icons fill columns top to bottom within the desktop's height (the layout sizes it to
   the visible desktop, above a dock drawn over it), then the next column. A grid, since a
   column-wrap flexbox doesn't widen for its extra columns and they were clipped. Past the
   right edge the icons scroll sideways (wheel, trackpad or scrollbar). */
.vfs-desktop-icons {
    box-sizing: border-box;
    display: grid;
    grid-auto-flow: column;
    grid-template-rows: repeat(auto-fill, 88px);
    grid-auto-columns: 80px;
    gap: 4px 0;
    justify-items: center;
    align-items: start;
    padding: 0.75rem;
    width: max-content;
    max-width: 100%;
    height: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: thin;
    pointer-events: auto;
}
.vfs-desktop-icon {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    padding: 4px;
    border-radius: 6px;
    width: 72px;
    transition: background 0.1s;
    user-select: none;
}
.vfs-desktop-icon:hover { background: rgba(255,255,255,0.12); }
.vfs-desktop-icon.selected { background: rgba(10,132,255,0.25); outline: 1.5px solid rgba(10,132,255,0.6); }
.vfs-desktop-icon.drag-over { outline: 2px dashed rgba(10,132,255,0.7); border-radius: 6px; background: rgba(10,132,255,0.12); }
.vfs-desktop-icon-img {
    width: 48px;
    height: 48px;
    flex-shrink: 0;
}
.vfs-desktop-icon-label {
    // color: #fff;
    font-size: 11px;
    text-align: center;
    word-break: break-all;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    line-height: 1.2;
    max-width: 68px;
    // text-shadow: 0 1px 3px rgba(0,0,0,0.8);
    mix-blend-mode: normal;
}
`

export const render = (container, api) => {
    const styleEl = document.createElement('style')
    styleEl.textContent = DESKTOP_CSS
    container.appendChild(styleEl)

    const mountEl = document.createElement('div')
    mountEl.style.cssText = 'width:100%;height:100%;'
    container.appendChild(mountEl)

    const root = ReactDOM.createRoot(mountEl)
    root.render(React.createElement(DesktopIcons, {
        onOpen: (file) => api.openFile(file),
        onContextMenu: (file, e) => api.showFileActions(file, e),
    }))

    return () => {
        setTimeout(() => root.unmount(), 0)
        styleEl.remove()
        mountEl.remove()
    }
}
