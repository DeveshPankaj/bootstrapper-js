// The system file dialog. Apps ask it for a path instead of drawing their own file browser:
//
//   const path = await platform.host.showFileDialog({
//       title: 'Open a Markdown File', extensions: ['.md'], anchor: someElementInTheApp })
//
// Modes: 'open' (a file, or several with `multiple`; with `folders: true` a selected folder
// can be picked too, and a double-click still goes into it; both together let ⌘/⇧-click mix
// files and folders), 'folder', and 'save' (a folder
// and a name; asks before replacing a file). It's drawn on the desktop document over the asking
// window, and resolves to the path(s), or null when the user cancels.
//
// It only returns paths: reading or writing them is the app's job, and nothing here opens or
// runs a file. Names and paths reach the page as text.
//
// Test: testing/scripts/test-file-dialog.mjs (selectors: .wos-file-dialog, .fd-row[data-path],
// [data-action], .fd-filter, .fd-name).
import React from 'react'
import { createRoot } from 'react-dom/client'
import type { FileDialogOptions, Platform } from '@shared/index'

type Mode = 'open' | 'save' | 'folder'
type Result = string | string[] | null
type Entry = { name: string; path: string; dir: boolean; size: number; mtime: number }
type Options = {
    mode: Mode
    title: string
    message: string
    start: string
    exts: string[]
    typeLabel: string
    name: string
    confirmLabel: string
    multiple: boolean
    folders: boolean
}
type SavedState = { last?: string; recent: string[]; hidden: boolean }

const HOME = '/home/user1'
const STATE_PATH = `${HOME}/.local/share/file-dialog/state.json`
const MAX_ENTRIES = 3000
const MAX_RECENT = 6
const PLACES = [
    { label: 'Home', path: HOME, icon: 'home' },
    { label: 'Mounted', path: '/mnt', icon: 'drive_folder_upload' },
    { label: 'Root', path: '/', icon: 'dns' },
]
const TITLES: Record<Mode, string> = { open: 'Open', save: 'Save', folder: 'Choose a Folder' }
const CONFIRMS: Record<Mode, string> = { open: 'Open', save: 'Save', folder: 'Choose' }
const ICONS: Array<[RegExp, string]> = [
    [/\.(md|markdown|txt|rtf|log)$/i, 'description'],
    [/\.(png|jpe?g|gif|webp|bmp|avif|svg|ico)$/i, 'image'],
    [/\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i, 'music_note'],
    [/\.(mp4|webm|mov|mkv|avi)$/i, 'movie'],
    [/\.(csv|tsv|xlsx?)$/i, 'table_chart'],
    [/\.(db|sqlite3?)$/i, 'database'],
    [/\.(zip|tar|gz|tgz|7z|rar)$/i, 'folder_zip'],
    [/\.(pdf)$/i, 'picture_as_pdf'],
    [/\.(html?|xml|xhtml)$/i, 'code'],
    [/\.(js|mjs|cjs|ts|tsx|jsx|json|py|sh|run|css|go|rs|c|cpp|h|java|rb|php|sql|ya?ml|toml)$/i, 'data_object'],
]

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const extOf = (name: string) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i).toLowerCase() : '' }
const joinPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`)
const parentOf = (p: string) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i) }
const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const tildify = (p: string) => (p === HOME ? '~' : p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p)
const iconFor = (e: Entry) => (e.dir ? 'folder' : ICONS.find(([re]) => re.test(e.name))?.[1] || 'draft')
const formatSize = (n: number) => {
    if (n < 1024) return `${n} B`
    const units = ['KB', 'MB', 'GB']
    let v = n / 1024, i = 0
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}
const formatDate = (ms: number) => {
    if (!ms) return ''
    const d = new Date(ms)
    return d.toDateString() === new Date().toDateString()
        ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const normalizeOptions = (o: FileDialogOptions): Options => {
    const mode: Mode = o.mode === 'save' || o.mode === 'folder' ? o.mode : 'open'
    const exts = Array.isArray(o.extensions)
        ? o.extensions.filter((e): e is string => typeof e === 'string' && !!e && e.length < 32)
            .map((e) => (e === '*' ? '*' : (e.startsWith('.') ? e : `.${e}`).toLowerCase()))
        : []
    return {
        mode,
        title: str(o.title, 200) || TITLES[mode],
        message: str(o.message, 400),
        start: str(o.start, 4096),
        exts,
        typeLabel: str(o.typeLabel, 80),
        name: str(o.name, 255),
        confirmLabel: str(o.confirmLabel, 40) || CONFIRMS[mode],
        multiple: mode === 'open' && !!o.multiple,
        folders: mode === 'open' && !!o.folders,
    }
}

// Where the asking app's window is, in desktop coordinates: walk up the frames from the anchor
// to the desktop document and take its `.window`.
const anchorRect = (top: Window, anchor: unknown): DOMRect | null => {
    try {
        let node: Element | null = null
        if (anchor && typeof anchor === 'object' && 'frameElement' in anchor && 'document' in anchor) node = (anchor as Window).frameElement
        else if (anchor && (anchor as Node).nodeType === 1) node = anchor as Element
        while (node) {
            const win = node.ownerDocument?.defaultView
            if (!win || win === top) break
            node = win.frameElement
        }
        if (!node || !node.isConnected) return null
        return (node.closest('.window') || node).getBoundingClientRect()
    } catch (_) {
        return null
    }
}
const anchorWindow = (anchor: unknown): Window | null => {
    try {
        if (anchor && typeof anchor === 'object' && 'frameElement' in anchor && 'document' in anchor) return anchor as Window
        if (anchor && (anchor as Node).nodeType === 1) return (anchor as Element).ownerDocument.defaultView
    } catch (_) { /* gone */ }
    return null
}

const readState = (fs: any): SavedState => {
    try {
        const v = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
        return {
            last: typeof v.last === 'string' ? v.last : undefined,
            recent: Array.isArray(v.recent) ? v.recent.filter((x: unknown) => typeof x === 'string').slice(0, MAX_RECENT) : [],
            hidden: v.hidden === true,
        }
    } catch (_) {
        return { recent: [], hidden: false }
    }
}
const writeState = (fs: any, state: SavedState) => {
    try {
        let cur = ''
        for (const part of parentOf(STATE_PATH).split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur) }
        fs.writeFileSync(STATE_PATH, JSON.stringify(state))
    } catch (_) { /* best effort */ }
}

let active: { close: (value: Result) => void } | null = null

/** Shows the dialog; a second call cancels the first. */
export function showFileDialog(platform: Platform, options: FileDialogOptions = {}): Promise<Result> {
    active?.close(null)
    const opts = normalizeOptions(options || {})
    const anchor = options?.anchor
    const top = platform.window
    const doc = top.document
    return new Promise((resolve) => {
        const host = doc.createElement('div')
        host.className = 'wos-file-dialog-host'
        doc.body.appendChild(host)
        const root = createRoot(host)
        let done = false
        const close = (value: Result) => {
            if (done) return
            done = true
            if (active?.close === close) active = null
            // Out of the page at once (a dialog opened next mustn't find this one), unmounted
            // after the event that closed it.
            host.remove()
            setTimeout(() => root.unmount(), 0)
            resolve(value)
            // Back to the app that asked, so its keyboard shortcuts work again.
            try { anchorWindow(anchor)?.focus() } catch (_) { /* gone */ }
        }
        active = { close }
        root.render(<FileDialog platform={platform} opts={opts} rect={anchorRect(top, anchor)} onClose={close} />)
    })
}

const Icon = ({ name, className = '' }: { name: string; className?: string }) =>
    <span className={`material-symbols-outlined fd-ms ${className}`} aria-hidden='true'>{name}</span>

const FileDialog = ({ platform, opts, rect, onClose }: { platform: Platform; opts: Options; rect: DOMRect | null; onClose: (v: Result) => void }) => {
    const fs = platform.host.getFS() as any
    const policy = platform.host.pathPolicy
    const norm = (p: string) => { try { return policy.normalizePath(p) } catch (_) { return p } }
    const stat = (p: string) => { try { return fs.statSync(p) } catch (_) { return null } }
    const isDir = (p: string) => !!stat(p)?.isDirectory()
    const saved = React.useMemo(() => readState(fs), [])

    // Start in the given folder (or the folder of a given file), else where the user last was.
    const initial = React.useMemo(() => {
        const start = opts.start ? norm(opts.start.replace(/^~(?=\/|$)/, HOME)) : ''
        if (start && isDir(start)) return { dir: start, file: '' }
        if (start && isDir(parentOf(start))) return { dir: parentOf(start), file: stat(start) ? start : '', name: baseName(start) }
        for (const d of [saved.last, HOME, '/']) if (d && isDir(d)) return { dir: d, file: '' }
        return { dir: '/', file: '' }
    }, [])

    const [dir, setDir] = React.useState(initial.dir)
    const [back, setBack] = React.useState<string[]>([])
    const [fwd, setFwd] = React.useState<string[]>([])
    const [hidden, setHidden] = React.useState(saved.hidden)
    const [filter, setFilter] = React.useState('')
    const [name, setName] = React.useState(opts.name || (opts.mode === 'save' ? (initial as { name?: string }).name || '' : ''))
    const [selected, setSelected] = React.useState<string[]>(initial.file && opts.mode === 'open' ? [initial.file] : [])
    const [tick, setTick] = React.useState(0)
    const [error, setError] = React.useState('')
    const [replace, setReplace] = React.useState<string | null>(null)
    const [creating, setCreating] = React.useState<string | null>(null)
    const [pos, setPos] = React.useState<{ left: number; top: number } | null>(null)
    const dialogRef = React.useRef<HTMLDivElement>(null)
    const listRef = React.useRef<HTMLDivElement>(null)
    const filterRef = React.useRef<HTMLInputElement>(null)
    const nameRef = React.useRef<HTMLInputElement>(null)
    const leadRef = React.useRef<string | null>(null)

    const typeOk = (n: string) => !opts.exts.length || opts.exts.includes('*') || opts.exts.includes(extOf(n))
    const selectable = (e: Entry) => e.dir || (opts.mode !== 'folder' && typeOk(e.name))

    const listing = React.useMemo(() => {
        try {
            const out: Entry[] = []
            for (const n of fs.readdirSync(dir) as string[]) {
                if (!hidden && n.startsWith('.')) continue
                if (out.length >= MAX_ENTRIES) break
                const p = joinPath(dir, n)
                const st = stat(p)
                if (st) out.push({ name: n, path: p, dir: st.isDirectory(), size: st.size || 0, mtime: st.mtime ? +st.mtime : 0 })
            }
            out.sort((a, b) => (a.dir === b.dir ? collator.compare(a.name, b.name) : a.dir ? -1 : 1))
            return { entries: out, failed: false }
        } catch (_) {
            return { entries: [] as Entry[], failed: true }
        }
    }, [dir, hidden, tick])

    const pathLike = /^(\/|~(\/|$))/.test(filter)
    const q = pathLike ? '' : filter.trim().toLowerCase()
    const visible = q ? listing.entries.filter((e) => e.name.toLowerCase().includes(q)) : listing.entries

    // Re-read when the folder changes: at once when an app announces it, and every 2 s otherwise.
    React.useEffect(() => {
        const top = platform.window
        let sig = ''
        const read = () => { try { return (fs.readdirSync(dir) as string[]).join('\0') } catch (_) { return '!' } }
        sig = read()
        const onChanged = (e: Event) => {
            const p = (e as CustomEvent).detail?.path
            if (typeof p === 'string' && (p === dir || parentOf(p) === dir || p === parentOf(dir))) setTick((t) => t + 1)
        }
        const timer = setInterval(() => { const s = read(); if (s !== sig) { sig = s; setTick((t) => t + 1) } }, 2000)
        top.addEventListener('vfs:changed', onChanged)
        return () => { clearInterval(timer); top.removeEventListener('vfs:changed', onChanged) }
    }, [dir])

    // Over the asking window, just below its title bar; centred on the desktop otherwise.
    React.useLayoutEffect(() => {
        const el = dialogRef.current
        if (!el) return
        const vw = platform.window.innerWidth, vh = platform.window.innerHeight
        const { width, height } = el.getBoundingClientRect()
        const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
        if (rect) setPos({ left: clamp(rect.left + rect.width / 2 - width / 2, 8, vw - width - 8), top: clamp(rect.top + 34, 8, vh - height - 8) })
        else setPos({ left: clamp(vw / 2 - width / 2, 8, vw - width - 8), top: clamp((vh - height) / 2.4, 8, vh - height - 8) })
    }, [])

    // Focus once it's placed: a `visibility: hidden` element can't take focus. In save mode the
    // name is selected up to its extension, like in Finder.
    const placed = pos !== null
    React.useEffect(() => {
        if (!placed) return
        const el = (opts.mode === 'save' ? nameRef : filterRef).current
        el?.focus()
        if (el && opts.mode === 'save' && name) {
            const dot = name.lastIndexOf('.')
            el.setSelectionRange(0, dot > 0 ? dot : name.length)
        }
    }, [placed])

    // Showing hidden files sticks, whether or not this dialog is confirmed.
    const firstHidden = React.useRef(true)
    React.useEffect(() => {
        if (firstHidden.current) { firstHidden.current = false; return }
        writeState(fs, { ...readState(fs), hidden })
    }, [hidden])

    const scrollToPath = (p: string) => {
        const list = listRef.current
        const esc = list?.ownerDocument.defaultView?.CSS?.escape
        const row = list && esc ? list.querySelector(`[data-path="${esc(p)}"]`) as HTMLElement | null : null
        row?.scrollIntoView({ block: 'nearest' })
    }

    const navigate = (to: string, how: 'push' | 'back' | 'forward' = 'push') => {
        const target = norm(to)
        if (target === dir || !isDir(target)) return
        if (how === 'push') { setBack((b) => [...b, dir]); setFwd([]) }
        setDir(target)
        setSelected([])
        setFilter('')
        setError('')
        setReplace(null)
        setCreating(null)
        leadRef.current = null
        listRef.current?.scrollTo(0, 0)
        filterRef.current?.focus()
    }
    const goBack = () => { if (!back.length) return; const to = back[back.length - 1]; setBack(back.slice(0, -1)); setFwd([dir, ...fwd]); navigate(to, 'back') }
    const goForward = () => { if (!fwd.length) return; const [to, ...rest] = fwd; setFwd(rest); setBack([...back, dir]); navigate(to, 'forward') }
    const goUp = () => { if (dir !== '/') navigate(parentOf(dir)) }

    const finish = (value: string | string[]) => {
        // The next dialog starts where this one's answer is.
        const first = Array.isArray(value) ? value[0] : value
        const folder = opts.mode === 'folder' ? first : parentOf(first)
        writeState(fs, { last: folder, recent: [folder, ...saved.recent.filter((x) => x !== folder)].slice(0, MAX_RECENT), hidden })
        onClose(value)
    }

    const confirm = (nameOverride?: string) => {
        setError('')
        if (opts.mode === 'folder') return finish(selected.length === 1 && isDir(selected[0]) ? selected[0] : dir)
        if (opts.mode === 'open') {
            if (selected.length === 1 && isDir(selected[0])) {
                if (opts.folders) return finish(opts.multiple ? [selected[0]] : selected[0])
                return navigate(selected[0])
            }
            const picked = selected.filter((p) => (isDir(p) ? opts.folders : typeOk(baseName(p))))
            if (!picked.length) return
            return finish(opts.multiple ? picked : picked[0])
        }
        let n = (typeof nameOverride === 'string' ? nameOverride : name).trim()
        if (!n) { setError('Enter a name.'); nameRef.current?.focus(); return }
        if (n.includes('/') || !policy.isValidName(n)) { setError(`“${n}” can't be used as a file name.`); nameRef.current?.focus(); return }
        const wanted = opts.exts.filter((e) => e !== '*')
        if (wanted.length && !wanted.includes(extOf(n))) n += wanted[0]
        const target = joinPath(dir, n)
        const st = stat(target)
        if (st?.isDirectory()) { setError(`“${n}” is a folder.`); return }
        if (st) { setReplace(target); return }
        finish(target)
    }

    // A path typed in the filter field: Enter goes there (a folder) or picks it (a file).
    const goToPath = () => {
        const p = norm(filter.trim().replace(/^~(?=\/|$)/, HOME))
        const st = stat(p)
        if (st?.isDirectory()) return navigate(p)
        const parent = parentOf(p)
        if (st && opts.mode === 'open' && typeOk(baseName(p))) return finish(opts.multiple ? [p] : p)
        if (opts.mode === 'save' && isDir(parent)) { navigate(parent); setName(baseName(p)); nameRef.current?.focus(); return }
        if (st && isDir(parent)) {
            navigate(parent)
            if (opts.mode === 'folder') setError(`“${baseName(p)}” is a file. Choose a folder.`)
            else setError(`“${baseName(p)}” isn't a type that can be opened here.`)
            return
        }
        setError(`Can't find “${tildify(p)}”.`)
    }

    const visibleSelectable = visible.filter(selectable)
    const select = (e: Entry, ev?: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) => {
        if (!selectable(e)) return
        setError('')
        if (opts.mode === 'save' && !e.dir) setName(e.name)
        // Several at once: files, plus folders when they can be picked.
        const many = opts.multiple && (!e.dir || opts.folders)
        if (many && ev && (ev.metaKey || ev.ctrlKey)) {
            setSelected((s) => (s.includes(e.path) ? s.filter((x) => x !== e.path) : [...s.filter((x) => opts.folders || !isDir(x)), e.path]))
            leadRef.current = e.path
            return
        }
        if (many && ev?.shiftKey && leadRef.current) {
            const pool = visibleSelectable.filter((x) => opts.folders || !x.dir)
            const a = pool.findIndex((x) => x.path === leadRef.current), b = pool.findIndex((x) => x.path === e.path)
            if (a >= 0 && b >= 0) { setSelected(pool.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.path)); return }
        }
        setSelected([e.path])
        leadRef.current = e.path
    }
    const activate = (e: Entry) => {
        if (e.dir) return navigate(e.path)
        if (!selectable(e)) return
        if (opts.mode === 'open') return finish(opts.multiple ? [e.path] : e.path)
        if (opts.mode === 'save') { setName(e.name); confirm(e.name) }
    }
    const move = (delta: number, extend: boolean) => {
        const list = visibleSelectable
        if (!list.length) return
        const cur = list.findIndex((x) => x.path === (leadRef.current || selected[selected.length - 1]))
        const next = list[Math.max(0, Math.min(list.length - 1, cur < 0 ? (delta > 0 ? 0 : list.length - 1) : cur + delta))]
        select(next, extend ? { shiftKey: true } : undefined)
        if (!extend) leadRef.current = next.path
        scrollToPath(next.path)
    }

    const createFolder = () => {
        const n = (creating || '').trim()
        if (!n) { setCreating(null); return }
        if (!policy.isValidName(n)) { setError(`“${n}” can't be used as a folder name.`); return }
        const p = joinPath(dir, n)
        if (stat(p)) { setError(`“${n}” already exists.`); return }
        try { fs.mkdirSync(p) } catch (e: any) { setError(`The folder couldn't be created: ${e?.message || e}`); return }
        try { platform.window.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path: p } })) } catch (_) { /* no listeners */ }
        setCreating(null)
        setTick((t) => t + 1)
        setSelected([p])
        leadRef.current = p
        setTimeout(() => scrollToPath(p), 0)
    }

    const onKeyDown = (e: React.KeyboardEvent) => {
        const mod = e.metaKey || e.ctrlKey
        const t = e.target as HTMLElement
        if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation()
            if (replace) setReplace(null)
            else if (creating !== null) setCreating(null)
            else onClose(null)
            return
        }
        if (replace || creating !== null) return
        if (mod && e.key === 'ArrowUp') { e.preventDefault(); goUp(); return }
        if (mod && e.key === 'ArrowDown') { e.preventDefault(); if (selected.length === 1 && isDir(selected[0])) navigate(selected[0]); return }
        if (mod && e.key === '[') { e.preventDefault(); goBack(); return }
        if (mod && e.key === ']') { e.preventDefault(); goForward(); return }
        if (mod && e.shiftKey && (e.key === '.' || e.key === '>')) { e.preventDefault(); setHidden((h) => !h); return }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey && opts.multiple); return }
        if (e.key === 'Enter') {
            if (t.tagName === 'BUTTON') return
            e.preventDefault()
            if (t === filterRef.current && pathLike) { goToPath(); return }
            confirm()
        }
    }

    const crumbs = (() => {
        const out: Array<{ label: string; path: string }> = []
        const inHome = dir === HOME || dir.startsWith(`${HOME}/`)
        const rest = inHome ? dir.slice(HOME.length) : dir
        let cur = inHome ? HOME : ''
        out.push(inHome ? { label: 'Home', path: HOME } : { label: '/', path: '/' })
        for (const part of rest.split('/').filter(Boolean)) { cur = `${cur}/${part}`; out.push({ label: part, path: cur }) }
        return out
    })()
    const recent = saved.recent.filter((d) => !PLACES.some((p) => p.path === d) && isDir(d)).slice(0, 4)
    const chosen = opts.folders ? selected : selected.filter((p) => !isDir(p))
    const canConfirm = opts.mode === 'folder' || (opts.mode === 'save' ? !!name.trim() : selected.length > 0)
    const types = opts.exts.filter((e) => e !== '*')
    const typeText = opts.mode === 'folder' ? 'Folders' : types.length
        ? `${opts.typeLabel || 'Files'} (${types.join(', ')})${opts.folders ? ' and folders' : ''}`
        : opts.typeLabel || (opts.folders ? 'Files and folders' : 'All files')
    const status = opts.multiple && chosen.length > 1 ? `${chosen.length} ${opts.folders ? 'items' : 'files'} selected` : `${visible.length.toLocaleString()} item${visible.length === 1 ? '' : 's'}`

    return (
        <div className='wos-fd-backdrop' onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(null) }}>
            <div ref={dialogRef} className={`wos-file-dialog fd-mode-${opts.mode}`} role='dialog' aria-modal='true' aria-labelledby='wos-fd-title'
                data-mode={opts.mode} style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden' }} onKeyDown={onKeyDown}>
                <div className='fd-head'>
                    <div className='fd-head-text'>
                        <h2 id='wos-fd-title'>{opts.title}</h2>
                        {opts.message && <p>{opts.message}</p>}
                    </div>
                    <button type='button' className='fd-icon-btn' aria-label='Cancel' title='Cancel (Esc)' data-action='close' onClick={() => onClose(null)}><Icon name='close' /></button>
                </div>
                {opts.mode === 'save' && (
                    <label className='fd-name-row'>
                        <span>Save as</span>
                        <input ref={nameRef} className='fd-name' value={name} spellCheck={false} autoComplete='off'
                            onChange={(e) => { setName(e.target.value); setError('') }} aria-label='File name' />
                    </label>
                )}
                <div className='fd-body'>
                    <nav className='fd-side' aria-label='Places'>
                        <div className='fd-side-label'>Places</div>
                        {PLACES.map((p) => (
                            <button key={p.path} type='button' className={`fd-side-item${dir === p.path ? ' active' : ''}`} onClick={() => navigate(p.path)} data-place={p.path}>
                                <Icon name={p.icon} />{p.label}
                            </button>
                        ))}
                        {recent.length > 0 && <div className='fd-side-label'>Recent</div>}
                        {recent.map((d) => (
                            <button key={d} type='button' className={`fd-side-item${dir === d ? ' active' : ''}`} onClick={() => navigate(d)} title={tildify(d)}>
                                <Icon name='history' />{baseName(d) || '/'}
                            </button>
                        ))}
                    </nav>
                    <div className='fd-main'>
                        <div className='fd-toolbar'>
                            <button type='button' className='fd-icon-btn' aria-label='Back' title='Back' data-action='back' disabled={!back.length} onClick={goBack}><Icon name='chevron_left' /></button>
                            <button type='button' className='fd-icon-btn' aria-label='Forward' title='Forward' data-action='forward' disabled={!fwd.length} onClick={goForward}><Icon name='chevron_right' /></button>
                            <button type='button' className='fd-icon-btn' aria-label='Enclosing folder' title='Enclosing folder' data-action='up' disabled={dir === '/'} onClick={goUp}><Icon name='arrow_upward' /></button>
                            <div className='fd-crumbs' title={dir}>
                                {crumbs.map((c, i) => (
                                    <React.Fragment key={c.path}>
                                        {i > 0 && <Icon name='chevron_right' className='fd-crumb-sep' />}
                                        <button type='button' className='fd-crumb' disabled={c.path === dir} onClick={() => navigate(c.path)}>{c.label}</button>
                                    </React.Fragment>
                                ))}
                            </div>
                            <label className='fd-filter-box'>
                                <Icon name='search' />
                                <input ref={filterRef} className='fd-filter' value={filter} placeholder='Filter, or type a path' spellCheck={false} autoComplete='off'
                                    aria-label='Filter, or type a path and press Enter' onChange={(e) => { setFilter(e.target.value); setError('') }} />
                            </label>
                        </div>
                        <div className='fd-list' ref={listRef} role='listbox' aria-label={`Contents of ${tildify(dir)}`} aria-multiselectable={opts.multiple || undefined}>
                            {creating !== null && (
                                <div className='fd-row fd-creating'>
                                    <Icon name='create_new_folder' className='fd-row-icon folder' />
                                    <input className='fd-new-name' autoFocus value={creating} aria-label='New folder name' spellCheck={false}
                                        onChange={(e) => { setCreating(e.target.value); setError('') }}
                                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); createFolder() } }}
                                        onFocus={(e) => e.target.select()} />
                                </div>
                            )}
                            {listing.failed && <div className='fd-empty'>This folder can't be read.</div>}
                            {!listing.failed && !visible.length && creating === null && (
                                <div className='fd-empty'>{q ? `Nothing here matches “${filter.trim()}”` : 'This folder is empty'}</div>
                            )}
                            {visible.map((e) => {
                                const ok = selectable(e)
                                const isSel = selected.includes(e.path)
                                return (
                                    <div key={e.path} className={`fd-row${isSel ? ' selected' : ''}${ok ? '' : ' dim'}`} role='option' aria-selected={isSel}
                                        aria-disabled={!ok || undefined} data-path={e.path} data-kind={e.dir ? 'folder' : 'file'}
                                        onMouseDown={(ev) => { if (ev.button === 0) select(e, ev) }} onDoubleClick={() => activate(e)}>
                                        <Icon name={iconFor(e)} className={`fd-row-icon${e.dir ? ' folder' : ''}`} />
                                        <span className='fd-row-name'>{e.name}</span>
                                        <span className='fd-row-size'>{e.dir ? '' : formatSize(e.size)}</span>
                                        <span className='fd-row-date'>{formatDate(e.mtime)}</span>
                                        {e.dir && <Icon name='chevron_right' className='fd-row-chev' />}
                                    </div>
                                )
                            })}
                        </div>
                    </div>
                </div>
                <div className='fd-foot'>
                    <div className='fd-foot-info'>
                        {error ? <span className='fd-error' role='alert'>{error}</span> : <><span className='fd-types'>{typeText}</span><span className='fd-status'>{status}</span></>}
                    </div>
                    <button type='button' className={`fd-icon-btn${hidden ? ' on' : ''}`} aria-pressed={hidden} aria-label='Show hidden files' title='Show hidden files (⇧⌘.)'
                        data-action='hidden' onClick={() => setHidden((h) => !h)}><Icon name={hidden ? 'visibility' : 'visibility_off'} /></button>
                    {opts.mode !== 'open' && (
                        <button type='button' className='fd-btn' data-action='new-folder' onClick={() => { setError(''); setCreating('untitled folder') }}>
                            <Icon name='create_new_folder' />New Folder
                        </button>
                    )}
                    <button type='button' className='fd-btn' data-action='cancel' onClick={() => onClose(null)}>Cancel</button>
                    <button type='button' className='fd-btn primary' data-action='confirm' disabled={!canConfirm} onClick={() => confirm()}>{opts.confirmLabel}</button>
                </div>
                {replace && (
                    <div className='fd-sheet' role='alertdialog' aria-labelledby='wos-fd-replace'>
                        <div className='fd-sheet-card'>
                            <Icon name='warning' className='fd-sheet-icon' />
                            <h3 id='wos-fd-replace'>“{baseName(replace)}” already exists. Replace it?</h3>
                            <p>A file with the same name already exists in “{baseName(dir) || '/'}”. Replacing it overwrites its contents.</p>
                            <div className='fd-sheet-actions'>
                                <button type='button' className='fd-btn' data-action='keep' autoFocus onClick={() => setReplace(null)}>Cancel</button>
                                <button type='button' className='fd-btn danger' data-action='replace' onClick={() => finish(replace)}>Replace</button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    )
}
