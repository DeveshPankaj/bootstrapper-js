// Notepad's workbench, VS Code style: an activity bar (Explorer, Search), a side bar,
// editor tabs (preview tabs, dirty dots, drag to reorder), breadcrumbs, one CodeMirror
// view whose state is swapped per tab, a status bar, Quick Open and a command palette.
//
// Unsaved edits survive the window closing (windows close without asking): dirty
// buffers are backed up to ~/.local/share/notepad/backups and restored when the file
// is opened again. Each workspace remembers its open editors and expanded folders
// (~/.local/share/notepad/state.json).
import { Subject } from 'rxjs'
import { Annotation, EditorSelection, StateEffect, Text } from '@codemirror/state'
import { openSearchPanel } from '@codemirror/search'
import type { Appearance, FileDialogOptions, Platform, UICallbackProps } from '@shared/index'
import React from 'react'
import { EditorState, EditorView, indentComp, indentExtension, langComp, makeState, wrapComp, wrapExtension } from './editor-setup'
import { languageSupport } from './languages'
import {
    Eol, HOME, Indent, LANGUAGE_NAMES, LanguageId, baseName, detectEol, detectIndent, dirName, extOf, formatBytes,
    hashKey, isBinaryName, isImageName, isInside, joinPath, languageFor, looksBinary, relativeTo, tabDescriptions, tildify,
} from './model'
import { listFolder, mkdirp, statOf, walkFiles, Listed } from './vfs'
import { DialogSpec, DialogView, Icon, IconButton, Kbd, NameIcon } from './ui'
import { ExplorerView } from './explorer'
import { SearchRequest, SearchView } from './search'
import { Palette, PaletteItem, PaletteSpec } from './palette'
import type { Bench, Creating, OpenOptions, TabInfo } from './types'

const DATA_DIR = `${HOME}/.local/share/notepad`
const STATE_FILE = `${DATA_DIR}/state.json`
const BACKUP_DIR = `${DATA_DIR}/backups`
const MAX_TEXT = 5 * 1024 * 1024
const POLL_MS = 2000
const VFS_PATH_TYPE = 'application/x-vfs-path'
const TAB_TYPE = 'application/x-notepad-tab'
const IMAGE_MIME: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
}

// ── Persistent state ─────────────────────────────────────────────────────────
type UiPrefs = { sidebarWidth: number; sidebarVisible: boolean; view: 'explorer' | 'search'; wordWrap: boolean; fontSize: number }
type SessionTab = { id: string; path: string | null; preview?: boolean; untitled?: number }
type Session = { tabs: SessionTab[]; active: string | null; expanded: string[]; time: number }
type SavedState = { version: 1; recentFolders: string[]; lastWorkspace: string | null; sessions: Record<string, Session>; ui: UiPrefs }

const DEFAULT_UI: UiPrefs = { sidebarWidth: 250, sidebarVisible: true, view: 'explorer', wordWrap: false, fontSize: 13 }
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.startsWith('/')) : [])

const readState = (fs: any): SavedState => {
    let raw: any = {}
    try { raw = JSON.parse(String(fs.readFileSync(STATE_FILE))) || {} } catch (_) { /* first run */ }
    const ui = { ...DEFAULT_UI, ...(raw.ui && typeof raw.ui === 'object' ? raw.ui : {}) } as UiPrefs
    ui.sidebarWidth = Math.max(170, Math.min(600, Number(ui.sidebarWidth) || DEFAULT_UI.sidebarWidth))
    ui.fontSize = Math.max(9, Math.min(28, Number(ui.fontSize) || DEFAULT_UI.fontSize))
    if (ui.view !== 'search') ui.view = 'explorer'
    const sessions: Record<string, Session> = {}
    if (raw.sessions && typeof raw.sessions === 'object') {
        for (const [k, s] of Object.entries(raw.sessions as Record<string, any>)) {
            if (!s || !Array.isArray(s.tabs)) continue
            sessions[k] = {
                tabs: s.tabs.filter((t: any) => t && typeof t.id === 'string').map((t: any) => ({
                    id: t.id, path: typeof t.path === 'string' ? t.path : null, preview: !!t.preview, untitled: Number(t.untitled) || undefined,
                })),
                active: typeof s.active === 'string' ? s.active : null,
                expanded: strings(s.expanded),
                time: Number(s.time) || 0,
            }
        }
    }
    return {
        version: 1,
        recentFolders: strings(raw.recentFolders).slice(0, 12),
        lastWorkspace: typeof raw.lastWorkspace === 'string' ? raw.lastWorkspace : null,
        sessions,
        ui,
    }
}

type Backup = { id: string; path: string | null; text: string; eol: Eol; lang: LanguageId; untitled?: number; time: number }
const backupPath = (id: string) => `${BACKUP_DIR}/${hashKey(id)}.json`
const readBackup = (fs: any, id: string): Backup | null => {
    try {
        const b = JSON.parse(String(fs.readFileSync(backupPath(id))))
        return b && b.id === id && typeof b.text === 'string' ? b : null
    } catch (_) { return null }
}
const deleteBackup = (fs: any, id: string) => { try { fs.unlinkSync(backupPath(id)) } catch (_) { /* none */ } }

// Every open Notepad window: so one window doesn't restore another's unsaved buffer, and
// so an open request can go to a window that's already open (reuseWindow in index.tsx).
export type LiveWindow = {
    pid: number
    /** When the user last worked in it. */
    lastActive: number
    has: (id: string) => boolean
    workspace: () => string | null
    /** No folder and no editors: a fresh window a folder can take over. */
    isEmpty: () => boolean
    /** Its frame is still on the desktop (a window removed without closing never unmounts). */
    attached: () => boolean
    open: (launch: Launch) => void
}
export const liveWindows = new Set<LiveWindow>()

// ── Documents ────────────────────────────────────────────────────────────────
type DocKind = 'text' | 'image' | 'binary' | 'large'
type Doc = {
    id: string
    path: string | null
    untitled: number
    kind: DocKind
    state: EditorState | null
    saved: Text
    eol: Eol
    savedEol: Eol
    bom: boolean
    lang: LanguageId
    indent: Indent
    mtime: number
    size: number
    exists: boolean
    scroll: { top: number; left: number } | null
    imageUrl: string | null
}
type TabState = { id: string; preview: boolean }

const reloadAnno = Annotation.define<boolean>()
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const K = isMac
    ? { mod: '⌘', shift: '⇧', alt: '⌥', ctrl: '⌃' }
    : { mod: 'Ctrl', shift: 'Shift', alt: 'Alt', ctrl: 'Ctrl' }

const keyLabel = (k: string[]) => (isMac ? k.join('') : k.join('+'))

function useSync<T>(initial: T): [T, (v: T) => void, { current: T }] {
    const [value, setValue] = React.useState<T>(initial)
    const ref = React.useRef<T>(value)
    const set = React.useCallback((v: T) => { ref.current = v; setValue(v) }, [])
    return [value, set, ref]
}

// The caret position changes on every keystroke: it lives in a small store that only the
// status bar's Ln/Col item subscribes to, so typing doesn't re-render the workbench.
type CursorInfo = { line: number; col: number; selected: number; ranges: number; lines: number }
const makeCursorStore = () => {
    const listeners = new Set<() => void>()
    const store = {
        value: { line: 1, col: 1, selected: 0, ranges: 1, lines: 1 } as CursorInfo,
        set(v: CursorInfo) { store.value = v; listeners.forEach(fn => fn()) },
        subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    }
    return store
}
type CursorStore = ReturnType<typeof makeCursorStore>
const CursorStatus = ({ store, onClick }: { store: CursorStore; onClick: () => void }) => {
    const [, force] = React.useReducer((x: number) => x + 1, 0)
    React.useEffect(() => store.subscribe(force), [store])
    const c = store.value
    return (
        <button type="button" className="np-status-item" title="Go to Line/Column" data-status="cursor" onClick={onClick}>
            Ln {c.line}, Col {c.col}{c.selected ? ` (${c.selected} selected)` : ''}{c.ranges > 1 ? ` · ${c.ranges} selections` : ''}
        </button>
    )
}

export type Launch = { kind: 'none' } | { kind: 'file'; path: string } | { kind: 'folder'; path: string }
type MenuItem = { type: 'action' | 'group' | 'divider' | 'submenu'; id: string; title: string; icon?: string; children?: MenuItem[]; onSelect?: () => unknown }

export const App = ({ platform, props, win, launch }: { platform: Platform; props: UICallbackProps; win: Window; launch: Launch }) => {
    const fs = React.useMemo(() => platform.host.getFS(), [])
    const initial = React.useMemo(() => readState(fs), [])

    const [mode, setMode] = React.useState<Appearance>(platform.host.getAppearance())
    const [ws, setWs, wsRef] = useSync<string | null>(null)
    const [tabs, setTabs, tabsRef] = useSync<TabState[]>([])
    const [active, setActive, activeRef] = useSync<string | null>(null)
    const [dirty, setDirty, dirtyRef] = useSync<Set<string>>(new Set())
    const [deleted, setDeleted, deletedRef] = useSync<Set<string>>(new Set())
    const [expanded, setExpanded, expandedRef] = useSync<Set<string>>(new Set())
    const [ui, setUi, uiRef] = useSync<UiPrefs>(initial.ui)
    const [recentFolders, setRecentFolders, recentRef] = useSync<string[]>(initial.recentFolders)
    const [, bump] = React.useReducer((x: number) => x + 1, 0)
    const [treeVersion, bumpTree] = React.useReducer((x: number) => x + 1, 0)
    const cursor = React.useMemo(makeCursorStore, [])
    const [selected, setSelected] = React.useState<string | null>(null)
    const [creating, setCreating] = React.useState<Creating>(null)
    const [renaming, setRenaming] = React.useState<string | null>(null)
    const [reveal, setReveal] = React.useState<{ path: string; n: number } | null>(null)
    const [sections, setSections] = React.useState({ editors: true, folder: true })
    const [palette, setPalette] = React.useState<PaletteSpec | null>(null)
    const [dialog, setDialog] = React.useState<DialogSpec | null>(null)
    const [toast, setToast] = React.useState<{ text: string; bad?: boolean; n: number } | null>(null)
    const [searchReq, setSearchReq] = React.useState<SearchRequest>({ n: 0 })
    const [dropBefore, setDropBefore] = React.useState<string | null | undefined>(undefined)

    const docs = React.useRef(new Map<string, Doc>()).current
    const listCache = React.useRef(new Map<string, { sig: string; list: Listed[] }>()).current
    const viewRef = React.useRef<EditorView | null>(null)
    const viewDocRef = React.useRef<string | null>(null)
    const hostRef = React.useRef<HTMLDivElement>(null)
    const mru = React.useRef<string[]>([])
    const sessionWritable = React.useRef(true)
    const dialogQueue = React.useRef<DialogSpec[]>([])
    const running = React.useRef<Array<() => void>>([])
    const onUpdateRef = React.useRef<(u: any) => void>(() => { })
    const listener = React.useMemo(() => EditorView.updateListener.of(u => onUpdateRef.current(u)), [])
    const backupTimer = React.useRef<any>(null)
    const toastTimer = React.useRef<any>(null)
    const stateTimer = React.useRef<any>(null)
    const openLaunchRef = React.useRef<(launch: Launch) => void>(() => { })
    const self = React.useRef<LiveWindow>({
        pid: props.pid,
        lastActive: Date.now(),
        has: (id: string) => docs.has(id),
        workspace: () => wsRef.current,
        isEmpty: () => !wsRef.current && !tabsRef.current.length,
        attached: () => !!win.frameElement?.isConnected,
        open: (l: Launch) => openLaunchRef.current(l),
    })
    const titleRef = React.useRef('')
    const keyRef = React.useRef<(e: KeyboardEvent) => void>(() => { })

    // ── Small helpers ────────────────────────────────────────────────────────
    const say = (text: string, bad = false) => {
        clearTimeout(toastTimer.current)
        setToast({ text, bad, n: Date.now() })
        toastTimer.current = setTimeout(() => setToast(null), bad ? 5000 : 3200)
    }
    const announce = (path: string) => {
        try {
            const top = (win.top || win) as any
            top.dispatchEvent(new top.CustomEvent('vfs:changed', { detail: { path } }))
        } catch (_) { /* no listeners */ }
    }
    const ask = (spec: any): Promise<string | null> => new Promise(resolve => {
        dialogQueue.current.push({ ...spec, resolve } as DialogSpec)
        if (dialogQueue.current.length === 1) setDialog(dialogQueue.current[0])
    })
    // Where to save, or which folder to open: the system file dialog, over this window.
    const pickPath = async (options: FileDialogOptions): Promise<string | null> => {
        try {
            const chosen = await platform.host.showFileDialog({ ...options, anchor: win })
            return typeof chosen === 'string' ? chosen : null
        } catch (e) {
            say(`The file dialog isn't available: ${(e as Error)?.message || e}`, true)
            return null
        } finally {
            setTimeout(() => focusEditor(), 0)
        }
    }
    const dialogDone = () => {
        dialogQueue.current.shift()
        setDialog(dialogQueue.current[0] || null)
        if (!dialogQueue.current.length) setTimeout(() => focusEditor(), 0)
    }
    const focusEditor = () => {
        const view = viewRef.current
        if (view && viewDocRef.current && viewDocRef.current === activeRef.current) view.focus()
    }
    const currentState = (d: Doc): EditorState | null =>
        d.kind !== 'text' ? null : (viewDocRef.current === d.id && viewRef.current ? viewRef.current.state : d.state)
    const isDirty = (d: Doc): boolean => {
        const st = currentState(d)
        if (!st) return false
        if (!d.path) return st.doc.length > 0
        return d.eol !== d.savedEol || st.doc.length !== d.saved.length || !st.doc.eq(d.saved)
    }
    const refreshDirty = (d: Doc) => {
        const now = isDirty(d)
        if (now === dirtyRef.current.has(d.id)) return
        const next = new Set(dirtyRef.current)
        if (now) next.add(d.id); else next.delete(d.id)
        setDirty(next)
    }
    const tabName = (d: Doc) => (d.path ? baseName(d.path) : `Untitled-${d.untitled}`)
    const newState = (text: string, d: Pick<Doc, 'lang' | 'indent'>) =>
        makeState(text, { lang: d.lang, indent: d.indent, wrap: uiRef.current.wordWrap, listener })
    const reconfigure = (d: Doc, effects: StateEffect<unknown> | StateEffect<unknown>[]) => {
        if (d.kind !== 'text') return
        if (viewDocRef.current === d.id && viewRef.current) viewRef.current.dispatch({ effects })
        else if (d.state) d.state = d.state.update({ effects }).state
    }
    const updateCursor = (st: EditorState) => {
        const sel = st.selection.main
        const line = st.doc.lineAt(sel.head)
        cursor.set({
            line: line.number, col: sel.head - line.from + 1, lines: st.doc.lines, ranges: st.selection.ranges.length,
            selected: st.selection.ranges.reduce((n, r) => n + (r.to - r.from), 0),
        })
    }

    // ── Loading files ────────────────────────────────────────────────────────
    const blobUrl = (bytes: any, path: string): string | null => {
        try {
            const top = (win.top || win) as any
            return top.URL.createObjectURL(new top.Blob([bytes], { type: IMAGE_MIME[extOf(path)] || 'application/octet-stream' }))
        } catch (_) { return null }
    }
    const fillText = (d: Doc, raw: string) => {
        d.bom = raw.charCodeAt(0) === 0xfeff
        const text = d.bom ? raw.slice(1) : raw
        d.eol = d.savedEol = detectEol(text)
        d.indent = detectIndent(text)
        d.kind = 'text'
        d.state = newState(text, d)
        d.saved = d.state.doc
    }
    const loadDoc = (path: string): Doc => {
        const st = statOf(fs, path)
        const d: Doc = {
            id: path, path, untitled: 0, kind: 'text', state: null, saved: Text.empty, eol: '\n', savedEol: '\n', bom: false,
            lang: languageFor(path), indent: { tabs: false, size: 4 }, mtime: st?.mtime || 0, size: st?.size || 0, exists: !!st,
            scroll: null, imageUrl: null,
        }
        if (!st) { fillText(d, ''); return d }
        if (isImageName(path)) {
            d.kind = 'image'
            try { d.imageUrl = blobUrl(fs.readFileSync(path), path) } catch (_) { /* unreadable */ }
            return d
        }
        if (st.size > MAX_TEXT) { d.kind = 'large'; return d }
        let bytes: any
        try { bytes = fs.readFileSync(path) } catch (e) { fillText(d, ''); return d }
        if (isBinaryName(path) || looksBinary(bytes)) { d.kind = 'binary'; return d }
        fillText(d, bytes.toString('utf8'))
        return d
    }
    const restoreBackup = (d: Doc) => {
        if (d.kind !== 'text' || !d.state) return
        for (const w of liveWindows) if (w !== self.current && w.attached() && w.has(d.id)) return
        const b = readBackup(fs, d.id)
        if (!b) return
        if (b.text === d.state.doc.toString() && b.eol === d.eol) { deleteBackup(fs, d.id); return }
        d.state = d.state.update({ changes: { from: 0, to: d.state.doc.length, insert: d.state.toText(b.text) } }).state
        if (b.eol === '\n' || b.eol === '\r\n') d.eol = b.eol
        say(`Restored unsaved changes to ${tabName(d)}`)
    }
    const disposeDoc = (id: string) => {
        const d = docs.get(id)
        if (!d) return
        if (d.imageUrl) { try { ((win.top || win) as any).URL.revokeObjectURL(d.imageUrl) } catch (_) { /* gone */ } }
        docs.delete(id)
    }
    const nextUntitled = () => {
        const used = new Set([...docs.values()].map(d => d.untitled))
        let n = 1
        while (used.has(n)) n++
        return n
    }
    const makeUntitled = (n: number, text = '', id = `untitled:${Math.random().toString(16).slice(2, 10)}`): Doc => {
        const d: Doc = {
            id, path: null, untitled: n, kind: 'text', state: null, saved: Text.empty, eol: '\n', savedEol: '\n', bom: false,
            lang: 'plaintext', indent: { tabs: false, size: 4 }, mtime: 0, size: 0, exists: false, scroll: null, imageUrl: null,
        }
        d.state = newState(text, d)
        return d
    }

    // ── Showing a tab ────────────────────────────────────────────────────────
    const showDoc = (id: string | null, restoreScroll = true) => {
        const view = viewRef.current
        if (!view) return
        const prev = viewDocRef.current ? docs.get(viewDocRef.current) : undefined
        if (prev && prev.kind === 'text') {
            prev.state = view.state
            prev.scroll = { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft }
        }
        const d = id ? docs.get(id) : undefined
        if (d && d.kind === 'text') {
            if (!d.state) d.state = newState('', d)
            viewDocRef.current = d.id
            view.setState(d.state)
            updateCursor(d.state)
            const sc = d.scroll
            if (restoreScroll && sc) {
                requestAnimationFrame(() => {
                    if (viewDocRef.current !== d.id) return
                    view.scrollDOM.scrollTop = sc.top
                    view.scrollDOM.scrollLeft = sc.left
                })
            }
        } else {
            viewDocRef.current = null
            view.setState(newState('', { lang: 'plaintext', indent: { tabs: false, size: 4 } }))
        }
    }
    const activate = (id: string, o: { focus?: boolean; restoreScroll?: boolean } = {}) => {
        const d = docs.get(id)
        if (!d) return
        if (viewDocRef.current !== id || activeRef.current !== id) showDoc(id, o.restoreScroll !== false)
        setActive(id)
        mru.current = [id, ...mru.current.filter(x => x !== id)]
        const w = wsRef.current
        if (d.path && w && isInside(w, d.path)) {
            let next: Set<string> | null = null
            for (let p = dirName(d.path); p !== w && isInside(w, p); p = dirName(p)) {
                if (!expandedRef.current.has(p)) (next = next || new Set(expandedRef.current)).add(p)
            }
            if (next) setExpanded(next)
            setSelected(d.path)
            setReveal(r => ({ path: d.path!, n: (r?.n || 0) + 1 }))
        }
        if (o.focus) requestAnimationFrame(() => focusEditor())
    }
    const pin = (id: string) => {
        if (!tabsRef.current.some(t => t.id === id && t.preview)) return
        setTabs(tabsRef.current.map(t => (t.id === id ? { ...t, preview: false } : t)))
    }
    const goTo = (at: { line: number; col?: number; len?: number }, focus = false) => {
        const view = viewRef.current
        if (!view || !viewDocRef.current) return
        const doc = view.state.doc
        const ln = doc.line(Math.max(1, Math.min(doc.lines, at.line)))
        const from = ln.from + Math.max(0, Math.min(ln.length, (at.col || 1) - 1))
        const to = Math.min(ln.to, from + (at.len || 0))
        view.dispatch({ selection: EditorSelection.single(from, to), effects: EditorView.scrollIntoView(from, { y: 'center' }) })
        if (focus) view.focus()
    }

    const insertTab = (entry: TabState, replacePreview: boolean) => {
        const next = tabsRef.current.slice()
        const pi = next.findIndex(t => t.preview)
        if (replacePreview && pi >= 0 && !dirtyRef.current.has(next[pi].id)) {
            const old = next[pi].id
            next[pi] = entry
            disposeDoc(old)
            mru.current = mru.current.filter(x => x !== old)
        } else {
            const ai = next.findIndex(t => t.id === activeRef.current)
            next.splice(ai >= 0 ? ai + 1 : next.length, 0, entry)
        }
        setTabs(next)
    }

    const openFile = (rawPath: string, o: OpenOptions = {}) => {
        let path: string
        try { path = platform.host.pathPolicy.normalizePath(rawPath) } catch (_) { return }
        const preview = !!o.preview
        if (tabsRef.current.some(t => t.id === path)) {
            if (!preview) pin(path)
        } else {
            const st = statOf(fs, path)
            if (st?.dir) { revealPath(path); return }
            const d = loadDoc(path)
            restoreBackup(d)
            docs.set(path, d)
            insertTab({ id: path, preview }, preview)
            refreshDirty(d)
        }
        activate(path, { focus: o.focus, restoreScroll: !o.at })
        if (o.at) goTo({ line: o.at.line, col: o.at.col === undefined ? undefined : o.at.col + 1, len: o.at.len ?? 0 }, !!o.focus)
    }
    const newUntitled = (text = '') => {
        const d = makeUntitled(nextUntitled(), text)
        docs.set(d.id, d)
        insertTab({ id: d.id, preview: false }, false)
        activate(d.id, { focus: true })
    }
    const forceText = (id: string) => {
        const d = docs.get(id)
        if (!d || !d.path) return
        try { fillText(d, fs.readFileSync(d.path).toString('utf8')) } catch (e) { say(`Couldn't read ${tabName(d)}`, true); return }
        if (d.imageUrl) { try { ((win.top || win) as any).URL.revokeObjectURL(d.imageUrl) } catch (_) { /* gone */ } d.imageUrl = null }
        if (d.lang === 'plaintext' && extOf(d.path) === 'svg') d.lang = 'xml'
        viewDocRef.current = null
        showDoc(id)
        bump()
    }

    // ── Saving ───────────────────────────────────────────────────────────────
    const rekey = (d: Doc, newPath: string) => {
        const old = d.id
        if (old === newPath) return
        const nameChanged = !d.path || baseName(d.path) !== baseName(newPath)
        docs.delete(old)
        d.id = newPath
        d.path = newPath
        d.untitled = 0
        docs.set(newPath, d)
        if (nameChanged) {
            const lang = languageFor(newPath)
            if (lang !== d.lang) { d.lang = lang; if (viewDocRef.current === old) viewDocRef.current = newPath; reconfigure(d, langComp.reconfigure(languageSupport(lang))) }
        }
        if (viewDocRef.current === old) viewDocRef.current = newPath
        setTabs(tabsRef.current.map(t => (t.id === old ? { id: newPath, preview: false } : t)))
        if (activeRef.current === old) setActive(newPath)
        mru.current = mru.current.map(x => (x === old ? newPath : x))
        for (const ref of [dirtyRef, deletedRef] as const) {
            if (ref.current.has(old)) {
                const next = new Set(ref.current)
                next.delete(old)
                next.add(newPath)
                ;(ref === dirtyRef ? setDirty : setDeleted)(next)
            }
        }
        deleteBackup(fs, old)
    }
    const save = async (id: string, o: { as?: boolean } = {}): Promise<boolean> => {
        let d = docs.get(id)
        if (!d || d.kind !== 'text') return false
        let path = d.path
        if (o.as || !path) {
            const start = path ? dirName(path) : (wsRef.current || HOME)
            const name = path ? baseName(path) : `Untitled-${d.untitled}.txt`
            // The dialog itself asks before replacing a file and refuses folders.
            const chosen = await pickPath({ mode: 'save', title: o.as ? 'Save As' : `Save ${tabName(d)}`, start, name })
            if (!chosen) return false
            if (chosen !== path && fs.existsSync(chosen)) {
                if (statOf(fs, chosen)?.dir) { say(`“${baseName(chosen)}” is a folder.`, true); return false }
                const other = docs.get(chosen)
                if (other && isDirty(other)) { say(`“${baseName(chosen)}” is open with unsaved changes. Save or close it first.`, true); return false }
                if (other) removeTab(chosen)
            }
            path = chosen
        } else if (d.exists) {
            const cur = statOf(fs, path)
            if (cur && (cur.mtime !== d.mtime || cur.size !== d.size)) {
                const c = await ask({
                    kind: 'confirm', title: `“${baseName(path)}” changed on disk since you opened it.`,
                    body: 'Overwrite it with your version, or cancel and use Revert File to load the version on disk.',
                    buttons: [{ id: 'overwrite', label: 'Overwrite', primary: true }, { id: 'cancel', label: 'Cancel' }],
                })
                if (c !== 'overwrite') return false
            }
        }
        d = docs.get(id)
        const st = d && currentState(d)
        if (!d || !st) return false
        const text = (d.bom ? '﻿' : '') + st.doc.sliceString(0, st.doc.length, d.eol)
        try {
            mkdirp(fs, dirName(path))
            fs.writeFileSync(path, text)
        } catch (e) {
            say(`Couldn't save ${baseName(path)}: ${(e as Error)?.message || e}`, true)
            return false
        }
        const after = statOf(fs, path)
        d.saved = st.doc
        d.savedEol = d.eol
        d.mtime = after?.mtime || Date.now()
        d.size = after?.size || text.length
        d.exists = true
        deleteBackup(fs, d.id)
        if (path !== d.id) rekey(d, path)
        else pin(d.id)
        if (deletedRef.current.has(d.id)) { const n = new Set(deletedRef.current); n.delete(d.id); setDeleted(n) }
        refreshDirty(d)
        invalidate(dirName(path))
        announce(path)
        bump()
        return true
    }
    const saveAll = async () => {
        for (const id of tabsRef.current.map(t => t.id)) {
            const d = docs.get(id)
            if (d && isDirty(d) && !(await save(id))) return
        }
    }
    const reloadFromDisk = (d: Doc) => {
        if (!d.path || d.kind !== 'text') return
        let raw: string
        try {
            const bytes = fs.readFileSync(d.path)
            if (looksBinary(bytes)) return
            raw = bytes.toString('utf8')
        } catch (_) { return }
        const st = currentState(d)!
        const bom = raw.charCodeAt(0) === 0xfeff
        const text = bom ? raw.slice(1) : raw
        const next = st.toText(text)
        const s = statOf(fs, d.path)
        d.mtime = s?.mtime || 0
        d.size = s?.size || 0
        d.exists = true
        d.bom = bom
        d.eol = d.savedEol = detectEol(text)
        if (!next.eq(st.doc)) {
            const head = Math.min(st.selection.main.head, next.length)
            const spec = { changes: { from: 0, to: st.doc.length, insert: next }, selection: EditorSelection.cursor(head), annotations: reloadAnno.of(true) }
            if (viewDocRef.current === d.id && viewRef.current) viewRef.current.dispatch(spec)
            else d.state = st.update(spec).state
        }
        d.saved = currentState(d)!.doc
        deleteBackup(fs, d.id)
        refreshDirty(d)
    }
    const revert = (id: string) => {
        const d = docs.get(id)
        if (!d || d.kind !== 'text') return
        if (!d.path) {
            const st = currentState(d)!
            const spec = { changes: { from: 0, to: st.doc.length, insert: '' } }
            if (viewDocRef.current === d.id && viewRef.current) viewRef.current.dispatch(spec)
            else d.state = st.update(spec).state
            refreshDirty(d)
            return
        }
        if (!fs.existsSync(d.path)) { say(`${tabName(d)} no longer exists on disk.`, true); return }
        reloadFromDisk(d)
        bump()
    }

    // ── Closing ──────────────────────────────────────────────────────────────
    const removeTab = (id: string) => {
        const next = tabsRef.current.filter(t => t.id !== id)
        deleteBackup(fs, id)
        disposeDoc(id)
        mru.current = mru.current.filter(x => x !== id)
        setTabs(next)
        for (const [ref, set] of [[dirtyRef, setDirty], [deletedRef, setDeleted]] as const) {
            if (ref.current.has(id)) { const n = new Set(ref.current); n.delete(id); set(n) }
        }
        if (activeRef.current === id) {
            const nid = mru.current.find(x => next.some(t => t.id === x)) || next[next.length - 1]?.id
            if (nid) activate(nid)
            else { setActive(null); showDoc(null) }
        }
    }
    const closeTab = async (id: string): Promise<boolean> => {
        const d = docs.get(id)
        if (!d) return true
        if (isDirty(d)) {
            activate(id)
            const choice = await ask({
                kind: 'confirm', title: `Do you want to save the changes you made to ${tabName(d)}?`,
                body: "Your changes will be lost if you don't save them.",
                buttons: [{ id: 'save', label: 'Save', primary: true }, { id: 'discard', label: "Don't Save" }, { id: 'cancel', label: 'Cancel' }],
            })
            if (choice === 'save') { if (!(await save(id))) return false }
            else if (choice !== 'discard') return false
        }
        removeTab(d.id)
        return true
    }
    const closeMany = async (ids: string[]) => {
        for (const id of ids) if (!(await closeTab(id))) return false
        return true
    }
    const closeAll = () => { closeMany(tabsRef.current.map(t => t.id)) }

    // ── Workspace ────────────────────────────────────────────────────────────
    const listDir = (dir: string): Listed[] => {
        const hit = listCache.get(dir)
        if (hit) return hit.list
        const list = listFolder(fs, dir) || []
        listCache.set(dir, { sig: list.map(e => (e.dir ? 'd:' : 'f:') + e.name).join('/'), list })
        return list
    }
    const invalidate = (dir: string) => {
        if (listCache.delete(dir)) bumpTree()
    }
    const toggleDir = (dir: string, open?: boolean) => {
        const has = expandedRef.current.has(dir)
        const want = open === undefined ? !has : open
        if (want === has) return
        const next = new Set(expandedRef.current)
        if (want) next.add(dir)
        else for (const p of next) if (isInside(dir, p)) next.delete(p)
        if (!want) next.delete(dir)
        setExpanded(next)
    }
    const revealPath = (path: string) => {
        const w = wsRef.current
        if (!w || !isInside(w, path)) return
        const next = new Set(expandedRef.current)
        for (let p = dirName(path); p !== w && isInside(w, p); p = dirName(p)) next.add(p)
        setExpanded(next)
        setSelected(path)
        setReveal(r => ({ path, n: (r?.n || 0) + 1 }))
        setUi({ ...uiRef.current, sidebarVisible: true, view: 'explorer' })
        setSections(s => ({ ...s, folder: true }))
    }
    const remember = (folder: string) => {
        setRecentFolders([folder, ...recentRef.current.filter(p => p !== folder)].slice(0, 12))
    }
    const restoreSession = (key: string) => {
        const s = readState(fs).sessions[key]
        if (!s) return
        const w = wsRef.current
        setExpanded(new Set(w ? s.expanded.filter(p => isInside(w, p) && p !== w) : []))
        let last: string | null = null
        for (const t of s.tabs) {
            if (tabsRef.current.some(x => x.id === t.id)) continue
            if (t.path) {
                if (!fs.existsSync(t.path) && !readBackup(fs, t.id)) continue
                if (statOf(fs, t.path)?.dir) continue
                const d = loadDoc(t.path)
                restoreBackup(d)
                docs.set(d.id, d)
                setTabs([...tabsRef.current, { id: d.id, preview: !!t.preview }])
                refreshDirty(d)
                last = d.id
            } else {
                const b = readBackup(fs, t.id)
                if (!b || !b.text) continue
                const d = makeUntitled(nextUntitled(), b.text, t.id)
                d.lang = b.lang && LANGUAGE_NAMES[b.lang] ? b.lang : 'plaintext'
                if (d.lang !== 'plaintext') d.state = newState(b.text, d)
                docs.set(d.id, d)
                setTabs([...tabsRef.current, { id: d.id, preview: false }])
                refreshDirty(d)
                last = d.id
            }
        }
        const want = s.active && docs.has(s.active) ? s.active : last
        if (want) activate(want)
    }
    const openFolder = (folder: string | null, o: { launch?: boolean } = {}) => {
        if (folder === wsRef.current && !o.launch) return
        if (folder) {
            const st = statOf(fs, folder)
            if (!st?.dir) { say(`Can't open ${tildify(folder)}: it isn't a folder.`, true); return }
        }
        if (!o.launch) { flushBackups(); writeState() }
        // Clean editors from the old workspace close; unsaved ones stay open.
        if (wsRef.current) {
            for (const t of tabsRef.current.slice()) {
                const d = docs.get(t.id)
                if (d && !isDirty(d)) removeTab(t.id)
            }
        }
        listCache.clear()
        setWs(folder)
        setSelected(null)
        setCreating(null)
        setRenaming(null)
        sessionWritable.current = true
        if (folder) {
            remember(folder)
            restoreSession(folder)
            setUi({ ...uiRef.current, sidebarVisible: true, view: 'explorer' })
        } else setExpanded(new Set())
        bumpTree()
    }
    const openFolderDialog = async () => {
        const start = wsRef.current || (activeDoc()?.path ? dirName(activeDoc()!.path!) : HOME)
        const chosen = await pickPath({ mode: 'folder', title: 'Open Folder', start, confirmLabel: 'Open' })
        if (chosen) openFolder(chosen)
    }

    // ── File operations (explorer) ───────────────────────────────────────────
    const movedDocs = (from: string, to: string) => {
        for (const d of [...docs.values()]) {
            if (d.path && isInside(from, d.path)) rekey(d, to + d.path.slice(from.length))
        }
        const next = new Set<string>()
        for (const p of expandedRef.current) next.add(isInside(from, p) ? to + p.slice(from.length) : p)
        setExpanded(next)
    }
    const createEntry = (parent: string, kind: 'file' | 'folder', name: string): string | null => {
        const path = joinPath(parent, name)
        if (fs.existsSync(path)) return `A file or folder “${name}” already exists at this location. Choose a different name.`
        try {
            if (kind === 'folder') fs.mkdirSync(path)
            else fs.writeFileSync(path, '')
        } catch (e) { return `Couldn't create “${name}”: ${(e as Error)?.message || e}` }
        setCreating(null)
        invalidate(parent)
        bumpTree()
        announce(path)
        setSelected(path)
        if (kind === 'file') openFile(path, { preview: false, focus: true })
        else toggleDir(path, true)
        return null
    }
    const renameEntry = (path: string, name: string): string | null => {
        const to = joinPath(dirName(path), name)
        if (to === path) { setRenaming(null); return null }
        if (fs.existsSync(to) && to.toLowerCase() !== path.toLowerCase()) return `A file or folder “${name}” already exists at this location. Choose a different name.`
        try { fs.renameSync(path, to) } catch (e) { return `Couldn't rename: ${(e as Error)?.message || e}` }
        setRenaming(null)
        movedDocs(path, to)
        invalidate(dirName(path))
        bumpTree()
        setSelected(to)
        announce(path)
        announce(to)
        return null
    }
    const deleteEntry = async (path: string) => {
        const isDir = !!statOf(fs, path)?.dir
        const c = await ask({
            kind: 'confirm', title: `Are you sure you want to delete “${baseName(path)}”${isDir ? ' and its contents' : ''}?`,
            body: "This can't be undone.",
            buttons: [{ id: 'delete', label: 'Delete', primary: true }, { id: 'cancel', label: 'Cancel' }],
        })
        if (c !== 'delete') return
        try { (platform.host.getService('root', 'fs') as Function)(isDir ? 'rmdir' : 'rm', path) } catch (e) { say(`Couldn't delete: ${(e as Error)?.message || e}`, true); return }
        for (const d of [...docs.values()]) {
            if (d.path && isInside(path, d.path) && !isDirty(d)) removeTab(d.id)
        }
        invalidate(dirName(path))
        bumpTree()
        if (selected && isInside(path, selected)) setSelected(null)
    }
    const moveEntry = async (src: string, destDir: string) => {
        const to = joinPath(destDir, baseName(src))
        if (to === src || dirName(src) === destDir) return
        if (isInside(src, destDir)) { say("Can't move a folder into itself.", true); return }
        if (!statOf(fs, destDir)?.dir) return
        if (fs.existsSync(to)) { say(`“${baseName(src)}” already exists in ${baseName(destDir)}.`, true); return }
        const c = await ask({
            kind: 'confirm', title: `Move “${baseName(src)}” into “${baseName(destDir)}”?`,
            buttons: [{ id: 'move', label: 'Move', primary: true }, { id: 'cancel', label: 'Cancel' }],
        })
        if (c !== 'move') return
        try { fs.renameSync(src, to) } catch (e) { say(`Couldn't move: ${(e as Error)?.message || e}`, true); return }
        movedDocs(src, to)
        invalidate(dirName(src))
        invalidate(destDir)
        bumpTree()
        toggleDir(destDir, true)
        setSelected(to)
        announce(src)
        announce(to)
    }

    // ── Opening elsewhere ────────────────────────────────────────────────────
    const commandTitle = (name: string) => {
        const meta = (platform.host.getCommand(name) as any)?.meta
        return typeof meta?.title === 'string' && meta.title.trim() ? meta.title.trim().slice(0, 60) : name
    }
    const commandIcon = (name: string) => {
        const icon = (platform.host.getCommand(name) as any)?.meta?.icon
        return typeof icon === 'string' && /^[a-z0-9_]{1,40}$/.test(icon) ? icon : 'apps'
    }
    const openWithChoices = (path: string): Array<{ name: string; title: string; icon: string }> => {
        const out: Array<{ name: string; title: string; icon: string }> = []
        const seen = new Set(['ui.notepad'])
        const add = (name: string, title: string, icon: string) => {
            if (!name || seen.has(name) || !platform.host.getCommand(name)) return
            seen.add(name)
            out.push({ name, title, icon })
        }
        const ext = extOf(path)
        let viewer = ''
        try { viewer = platform.host.getViewerCommand(path) } catch (_) { /* bad path */ }
        if (viewer) add(viewer, `${commandTitle(viewer)} (default)`, commandIcon(viewer))
        for (const c of ext ? platform.host.getCommandsForExtension(ext) : []) add(c.name, c.title, commandIcon(c.name))
        if (/^(html?|svg)$/.test(ext) || isImageName(path)) add('ui.iframe', 'Browser', 'public')
        return out
    }
    const openWith = (name: string, path: string) => { platform.host.openWindow(name, path) }
    const openInBrowser = (path: string) => {
        const d = docs.get(path)
        if (d && isDirty(d)) say('Showing the saved file. Save to see your latest edits.')
        platform.host.openWindow('ui.iframe', path)
    }
    const runFile = (id: string) => {
        const d = docs.get(id)
        if (!d?.path || !/\.(js|run)$/i.test(d.path)) return
        // Runs the editor's buffer, saved or not. Outside the system folders that's an
        // explicit Run that asks first, naming the file (decisions.md D10).
        if (!platform.host.confirmRun(d.path)) return
        const code = currentState(d)?.doc.toString() || ''
        if (/\.run$/i.test(d.path)) { platform.host.execCommand(code, platform); return }
        running.current.forEach(stop => typeof stop === 'function' && stop())
        running.current = []
        const P = platform.constructor as any
        const child = new P(new Subject(), (props as any).url, d.path)
        child.setHost(platform.host)
        const destroy = child.host.execString(code, d.path, child)
        if (typeof destroy === 'function') running.current.push(destroy)
    }
    const copy = (text: string) => {
        const nav = (platform.window as Window).navigator
        nav.clipboard?.writeText(text).then(() => say('Copied'), () => say("Couldn't copy to the clipboard", true))
    }
    const revealInFiles = (path: string, isDir = false) => { platform.host.openWindow('explorer', isDir ? path : dirName(path)) }

    // ── Context menus (drawn by the desktop) ────────────────────────────────
    let menuIds = 0
    const act = (title: string, icon: string | undefined, onSelect: () => unknown): MenuItem => ({ type: 'action', id: `np${menuIds++}`, title, icon, onSelect })
    const divider = (): MenuItem => ({ type: 'divider', id: `np${menuIds++}`, title: '' })
    const sub = (title: string, icon: string | undefined, children: MenuItem[]): MenuItem => ({ type: 'submenu', id: `np${menuIds++}`, title, icon, children })
    const showMenu = (e: { clientX: number; clientY: number }, items: MenuItem[]) => {
        const open = platform.host.getService('001-core.layout', 'show-context-menu') as Function | undefined
        if (typeof open !== 'function') return
        const frame = win.frameElement as HTMLElement | null
        const r = frame ? frame.getBoundingClientRect() : (props.getBoundingClientRect() as any)
        open((r.left ?? r.x) + e.clientX, (r.top ?? r.y) + e.clientY, items.filter((it, i, all) => it.type !== 'divider' || (i > 0 && i < all.length - 1 && all[i - 1].type !== 'divider')))
    }
    const openWithMenu = (path: string): MenuItem[] => {
        const choices = openWithChoices(path)
        return choices.length ? [sub('Open With', 'open_in_new', choices.map(c => act(c.title, c.icon, () => openWith(c.name, path))))] : []
    }
    const copyItems = (path: string) => [
        act('Copy Path', 'content_copy', () => copy(path)),
        act('Copy Relative Path', undefined, () => copy(relativeTo(wsRef.current, path))),
    ]
    const fileMenu = (e: { clientX: number; clientY: number }, path: string, dir: boolean) => {
        const w = wsRef.current
        const inWs = !!w && isInside(w, path)
        if (dir) {
            showMenu(e, [
                ...(inWs ? [
                    act('New File…', 'note_add', () => { toggleDir(path, true); setCreating({ parent: path, kind: 'file' }) }),
                    act('New Folder…', 'create_new_folder', () => { toggleDir(path, true); setCreating({ parent: path, kind: 'folder' }) }),
                    divider(),
                ] : []),
                act('Open Folder in New Window', 'open_in_new', () => platform.host.openNewWindow('ui.notepad', path)),
                act('Reveal in Files', 'folder_open', () => revealInFiles(path, true)),
                ...(inWs ? [act('Find in Folder…', 'search', () => showSearch({ scope: path }))] : []),
                divider(),
                ...copyItems(path),
                ...(inWs && path !== w ? [divider(), act('Rename…', 'edit', () => setRenaming(path)), act('Delete', 'delete', () => deleteEntry(path))] : []),
            ])
            return
        }
        showMenu(e, [
            act('Open', 'draft', () => openFile(path, { preview: false, focus: true })),
            ...openWithMenu(path),
            ...(/\.(js|run)$/i.test(path) ? [act('Run', 'play_arrow', () => { platform.host.runFile(platform, path) })] : []),
            divider(),
            act('Reveal in Files', 'folder_open', () => revealInFiles(path)),
            ...(inWs ? [] : [act('Open Containing Folder', 'folder', () => openFolder(dirName(path)))]),
            divider(),
            ...copyItems(path),
            ...(inWs ? [divider(), act('Rename…', 'edit', () => setRenaming(path)), act('Delete', 'delete', () => deleteEntry(path))] : []),
        ])
    }
    const tabMenu = (e: { clientX: number; clientY: number }, id: string) => {
        const d = docs.get(id)
        if (!d) return
        const ids = tabsRef.current.map(t => t.id)
        const i = ids.indexOf(id)
        const isPreview = tabsRef.current.find(t => t.id === id)?.preview
        showMenu(e, [
            act('Close', 'close', () => closeTab(id)),
            act('Close Others', undefined, () => closeMany(ids.filter(x => x !== id))),
            act('Close to the Right', undefined, () => closeMany(ids.slice(i + 1))),
            act('Close Saved', undefined, () => closeMany(ids.filter(x => { const o = docs.get(x); return !!o && !isDirty(o) }))),
            act('Close All', undefined, () => closeAll()),
            divider(),
            ...(d.path ? [
                ...copyItems(d.path),
                divider(),
                ...(wsRef.current && isInside(wsRef.current, d.path) ? [act('Reveal in Explorer View', 'segment', () => revealPath(d.path!))] : []),
                act('Reveal in Files', 'folder_open', () => revealInFiles(d.path!)),
                ...openWithMenu(d.path),
            ] : []),
            ...(isPreview ? [divider(), act('Keep Open', 'push_pin', () => pin(id))] : []),
        ])
    }
    const folderMenu = (e: { clientX: number; clientY: number }) => { if (wsRef.current) fileMenu(e, wsRef.current, true) }
    const sideMenu = (e: { clientX: number; clientY: number }) => {
        showMenu(e, [
            act('Open Folder…', 'folder_open', () => openFolderDialog()),
            ...(recentRef.current.length ? [sub('Open Recent', 'history', recentRef.current.slice(0, 10).map(p => act(tildify(p), 'folder', () => openFolder(p))))] : []),
            ...(wsRef.current ? [act('Close Folder', 'folder_off', () => openFolder(null))] : []),
            divider(),
            act(sections.editors ? 'Hide Open Editors' : 'Show Open Editors', undefined, () => setSections(s => ({ ...s, editors: !s.editors }))),
        ])
    }

    // ── Views, palette ───────────────────────────────────────────────────────
    const showView = (view: 'explorer' | 'search') => setUi({ ...uiRef.current, sidebarVisible: true, view })
    const toggleView = (view: 'explorer' | 'search') => {
        const u = uiRef.current
        setUi(u.sidebarVisible && u.view === view ? { ...u, sidebarVisible: false } : { ...u, sidebarVisible: true, view })
    }
    const showSearch = (o: { scope?: string | null; text?: string } = {}) => {
        showView('search')
        const view = viewRef.current
        let text = o.text
        if (text === undefined && view && viewDocRef.current) {
            const sel = view.state.selection.main
            const s = view.state.sliceDoc(sel.from, sel.to)
            if (s && !s.includes('\n') && s.length < 200) text = s
        }
        setSearchReq(r => ({ n: r.n + 1, text, scope: o.scope }))
    }
    const setFont = (size: number) => setUi({ ...uiRef.current, fontSize: Math.max(9, Math.min(28, size)) })
    const setWrap = (wrap: boolean) => {
        setUi({ ...uiRef.current, wordWrap: wrap })
        for (const d of docs.values()) reconfigure(d, wrapComp.reconfigure(wrapExtension(wrap)))
    }
    const activeDoc = (): Doc | undefined => (activeRef.current ? docs.get(activeRef.current) : undefined)
    const setLanguage = (lang: LanguageId) => {
        const d = activeDoc()
        if (!d || d.kind !== 'text') return
        d.lang = lang
        reconfigure(d, langComp.reconfigure(languageSupport(lang)))
        bump()
    }
    const setIndent = (indent: Indent) => {
        const d = activeDoc()
        if (!d || d.kind !== 'text') return
        d.indent = indent
        reconfigure(d, indentComp.reconfigure(indentExtension(indent)))
        bump()
    }
    const setEol = (eol: Eol) => {
        const d = activeDoc()
        if (!d || d.kind !== 'text') return
        d.eol = eol
        refreshDirty(d)
        scheduleBackup()
        bump()
    }
    const pickLanguage = () => {
        const d = activeDoc()
        if (!d || d.kind !== 'text') return
        const auto = d.path ? languageFor(d.path) : 'plaintext'
        const ids = (Object.keys(LANGUAGE_NAMES) as LanguageId[]).sort((a, b) => LANGUAGE_NAMES[a].localeCompare(LANGUAGE_NAMES[b]))
        setPalette({
            kind: 'pick', placeholder: 'Select Language Mode', activeId: d.lang,
            items: ids.map(id => ({ id, label: LANGUAGE_NAMES[id], desc: `${id}${id === auto ? ' · detected' : ''}${id === d.lang ? ' · current' : ''}`, run: () => setLanguage(id) })),
        })
    }
    const pickEol = () => {
        const d = activeDoc()
        if (!d || d.kind !== 'text') return
        setPalette({
            kind: 'pick', placeholder: 'Select End of Line Sequence', activeId: d.eol === '\n' ? 'lf' : 'crlf',
            items: [
                { id: 'lf', label: 'LF', desc: 'Unix, macOS', run: () => setEol('\n') },
                { id: 'crlf', label: 'CRLF', desc: 'Windows', run: () => setEol('\r\n') },
            ],
        })
    }
    const pickIndent = () => {
        const d = activeDoc()
        if (!d || d.kind !== 'text') return
        const items: PaletteItem[] = []
        for (const size of [2, 4, 8]) items.push({ id: `s${size}`, label: `Indent Using Spaces: ${size}`, run: () => setIndent({ tabs: false, size }) })
        for (const size of [2, 4, 8]) items.push({ id: `t${size}`, label: `Indent Using Tabs: tab size ${size}`, run: () => setIndent({ tabs: true, size }) })
        items.push({
            id: 'detect', label: 'Detect Indentation from Content', run: () => {
                const st = currentState(d)
                if (st) setIndent(detectIndent(st.doc.toString()))
            },
        })
        setPalette({ kind: 'pick', placeholder: 'Select Indentation', activeId: `${d.indent.tabs ? 't' : 's'}${d.indent.size}`, items })
    }
    const pickRecent = () => {
        setPalette({
            kind: 'pick', placeholder: recentRef.current.length ? 'Select a folder to open' : 'No recent folders',
            items: recentRef.current.map(p => ({ id: p, label: baseName(p), desc: tildify(dirName(p)), icon: 'folder', run: () => openFolder(p) })),
        })
    }
    const openWithPicker = () => {
        const d = activeDoc()
        if (!d?.path) return
        const path = d.path
        setPalette({ kind: 'pick', placeholder: `Open ${baseName(path)} with…`, items: openWithChoices(path).map(c => ({ id: c.name, label: c.title, desc: c.name, icon: c.icon, run: () => openWith(c.name, path) })) })
    }
    const keys = {
        save: [K.mod, 'S'], saveAs: [K.shift, K.mod, 'S'], saveAll: [K.alt, K.mod, 'S'], quick: [K.mod, 'P'], commands: [K.shift, K.mod, 'P'],
        line: [K.ctrl, 'G'], sidebar: [K.mod, 'B'], explorer: [K.shift, K.mod, 'E'], search: [K.shift, K.mod, 'F'], wrap: [K.alt, 'Z'],
        close: [K.alt, 'W'], newFile: [K.alt, 'N'], find: [K.mod, 'F'], zoomIn: [K.mod, '='], zoomOut: [K.mod, '-'], zoomReset: [K.mod, '0'],
    }
    const commands = (): PaletteItem[] => {
        const d = activeDoc()
        const text = d?.kind === 'text'
        const list: Array<PaletteItem | false | undefined> = [
            { id: 'new', label: 'File: New Untitled File', icon: 'note_add', keys: keys.newFile, run: () => newUntitled() },
            { id: 'open-folder', label: 'File: Open Folder…', icon: 'folder_open', run: () => openFolderDialog() },
            { id: 'new-window', label: 'New Window', icon: 'open_in_new', run: () => platform.host.openNewWindow('ui.notepad') },
            { id: 'open-recent', label: 'File: Open Recent Folder…', icon: 'history', run: () => setTimeout(pickRecent, 0) },
            !!ws && { id: 'close-folder', label: 'Workspaces: Close Folder', icon: 'folder_off', run: () => openFolder(null) },
            text && { id: 'save', label: 'File: Save', icon: 'save', keys: keys.save, run: () => save(d!.id) },
            text && { id: 'save-as', label: 'File: Save As…', keys: keys.saveAs, run: () => save(d!.id, { as: true }) },
            { id: 'save-all', label: 'File: Save All', keys: keys.saveAll, run: () => saveAll() },
            text && { id: 'revert', label: 'File: Revert File', icon: 'undo', run: () => revert(d!.id) },
            !!d && { id: 'close', label: 'View: Close Editor', keys: keys.close, run: () => closeTab(d!.id) },
            { id: 'close-all', label: 'View: Close All Editors', run: () => closeAll() },
            { id: 'close-saved', label: 'View: Close Saved Editors', run: () => closeMany(tabsRef.current.map(t => t.id).filter(x => { const o = docs.get(x); return !!o && !isDirty(o) })) },
            { id: 'goto-file', label: 'Go to File…', icon: 'description', keys: keys.quick, run: () => setTimeout(() => setPalette({ kind: 'quick', initial: '' }), 0) },
            text && { id: 'goto-line', label: 'Go to Line/Column…', icon: 'east', keys: keys.line, run: () => setTimeout(() => setPalette({ kind: 'quick', initial: ':' }), 0) },
            text && { id: 'find', label: 'Find', icon: 'search', keys: keys.find, run: () => { focusEditor(); if (viewRef.current) openSearchPanel(viewRef.current) } },
            { id: 'search', label: 'Search: Find in Files', icon: 'manage_search', keys: keys.search, run: () => showSearch() },
            { id: 'sidebar', label: 'View: Toggle Side Bar Visibility', icon: 'side_navigation', keys: keys.sidebar, run: () => setUi({ ...uiRef.current, sidebarVisible: !uiRef.current.sidebarVisible }) },
            { id: 'explorer', label: 'View: Show Explorer', icon: 'file_copy', keys: keys.explorer, run: () => showView('explorer') },
            { id: 'wrap', label: 'View: Toggle Word Wrap', icon: 'wrap_text', keys: keys.wrap, run: () => setWrap(!uiRef.current.wordWrap) },
            { id: 'zoom-in', label: 'View: Increase Font Size', icon: 'zoom_in', keys: keys.zoomIn, run: () => setFont(uiRef.current.fontSize + 1) },
            { id: 'zoom-out', label: 'View: Decrease Font Size', icon: 'zoom_out', keys: keys.zoomOut, run: () => setFont(uiRef.current.fontSize - 1) },
            { id: 'zoom-reset', label: 'View: Reset Font Size', keys: keys.zoomReset, run: () => setFont(DEFAULT_UI.fontSize) },
            text && { id: 'language', label: 'Change Language Mode', icon: 'code', run: () => setTimeout(pickLanguage, 0) },
            text && { id: 'eol', label: 'Change End of Line Sequence', run: () => setTimeout(pickEol, 0) },
            text && { id: 'indent', label: 'Change Indentation', icon: 'format_indent_increase', run: () => setTimeout(pickIndent, 0) },
            !!d?.path && { id: 'open-with', label: 'Open Active File With…', icon: 'open_in_new', run: () => setTimeout(openWithPicker, 0) },
            !!d?.path && /\.(js|run)$/i.test(d.path) && { id: 'run', label: 'Run Active File', icon: 'play_arrow', run: () => runFile(d!.id) },
            !!d?.path && /\.(html?|svg)$/i.test(d.path) && { id: 'browser', label: 'Open in Browser', icon: 'open_in_browser', run: () => openInBrowser(d!.path!) },
            !!d?.path && /\.(md|markdown)$/i.test(d.path) && !!platform.host.getCommand('ui.markdown') && { id: 'md', label: 'Markdown: Open Preview', icon: 'preview', run: () => platform.host.openWindow('ui.markdown', d!.path!) },
            !!d?.path && !!ws && isInside(ws, d.path) && { id: 'reveal', label: 'File: Reveal Active File in Explorer View', icon: 'segment', run: () => revealPath(d!.path!) },
            !!d?.path && { id: 'reveal-files', label: 'File: Reveal Active File in Files', icon: 'folder_open', run: () => revealInFiles(d!.path!) },
            !!d?.path && { id: 'copy-path', label: 'File: Copy Path of Active File', icon: 'content_copy', run: () => copy(d!.path!) },
        ]
        return list.filter((x): x is PaletteItem => !!x)
    }

    // ── Backups and state ────────────────────────────────────────────────────
    const flushBackups = () => {
        clearTimeout(backupTimer.current)
        backupTimer.current = null
        for (const d of docs.values()) {
            if (d.kind !== 'text') continue
            if (!isDirty(d)) continue
            const st = currentState(d)!
            const b: Backup = { id: d.id, path: d.path, text: st.doc.toString(), eol: d.eol, lang: d.lang, untitled: d.untitled || undefined, time: Date.now() }
            try { mkdirp(fs, BACKUP_DIR); fs.writeFileSync(backupPath(d.id), JSON.stringify(b)) } catch (_) { /* best effort */ }
        }
    }
    const scheduleBackup = () => {
        if (backupTimer.current) return
        backupTimer.current = setTimeout(flushBackups, 800)
    }
    const writeState = () => {
        clearTimeout(stateTimer.current)
        stateTimer.current = null
        const s = readState(fs)
        s.ui = uiRef.current
        s.recentFolders = recentRef.current
        if (sessionWritable.current) {
            const w = wsRef.current
            s.lastWorkspace = w
            const key = w || ''
            s.sessions[key] = {
                tabs: tabsRef.current.map(t => {
                    const d = docs.get(t.id)
                    return { id: t.id, path: d?.path || null, preview: t.preview || undefined, untitled: d?.untitled || undefined }
                }),
                active: activeRef.current,
                expanded: [...expandedRef.current],
                time: Date.now(),
            }
            const keep = Object.entries(s.sessions).sort((a, b) => b[1].time - a[1].time).slice(0, 20)
            s.sessions = {}
            for (const [k, v] of keep) s.sessions[k] = v
        }
        try { mkdirp(fs, DATA_DIR); fs.writeFileSync(STATE_FILE, JSON.stringify(s)) } catch (_) { /* best effort */ }
    }
    const scheduleState = () => {
        clearTimeout(stateTimer.current)
        stateTimer.current = setTimeout(writeState, 500)
    }

    // ── Editor updates ───────────────────────────────────────────────────────
    onUpdateRef.current = (u: any) => {
        const id = viewDocRef.current
        const d = id ? docs.get(id) : undefined
        if (!d) return
        d.state = u.state
        if (u.docChanged) {
            refreshDirty(d)
            const external = u.transactions.some((tr: any) => tr.annotation(reloadAnno))
            if (!external) { pin(d.id); scheduleBackup() }
        }
        if (u.docChanged || u.selectionSet) updateCursor(u.state)
    }

    // Another open request, handed to this window (reuseWindow in index.tsx).
    openLaunchRef.current = (l: Launch) => {
        if (l.kind === 'folder') openFolder(l.path)
        else if (l.kind === 'file') openFile(l.path, { preview: false, focus: true })
        else focusEditor()
    }
    React.useEffect(() => {
        const touch = () => { self.current.lastActive = Date.now() }
        win.addEventListener('focus', touch)
        win.document.addEventListener('pointerdown', touch, true)
        return () => { win.removeEventListener('focus', touch); win.document.removeEventListener('pointerdown', touch, true) }
    }, [])

    // ── Mount: editor, launch, polling ───────────────────────────────────────
    React.useLayoutEffect(() => {
        const view = new EditorView({ parent: hostRef.current!, state: newState('', { lang: 'plaintext', indent: { tabs: false, size: 4 } }) })
        viewRef.current = view
        liveWindows.add(self.current)

        if (launch.kind === 'folder') {
            openFolder(launch.path, { launch: true })
        } else if (launch.kind === 'file') {
            const p = launch.path
            const homes = [initial.lastWorkspace, ...initial.recentFolders]
                .filter((f): f is string => !!f && isInside(f, p) && f !== p && !!statOf(fs, f)?.dir)
                .sort((a, b) => b.length - a.length)
            const w = homes[0] || null
            sessionWritable.current = false
            setWs(w)
            if (w) {
                const s = initial.sessions[w]
                if (s) setExpanded(new Set(s.expanded.filter(x => isInside(w, x) && x !== w)))
            }
            openFile(p, { preview: false, focus: true })
        } else {
            const lw = initial.lastWorkspace && statOf(fs, initial.lastWorkspace)?.dir ? initial.lastWorkspace : null
            setWs(lw)
            restoreSession(lw || '')
        }
        return () => {
            liveWindows.delete(self.current)
        }
    }, [])

    React.useEffect(() => {
        const sub = platform.host.appearance$.subscribe(setMode)
        return () => sub.unsubscribe()
    }, [])

    React.useEffect(() => { scheduleState() }, [tabs, active, ws, expanded, ui, recentFolders])

    // Polling: open files changed on disk (reload clean ones), deleted files, and the
    // visible folders of the tree. vfs:changed makes the tree catch up at once.
    React.useEffect(() => {
        const tick = () => {
            for (const d of [...docs.values()]) {
                if (!d.path) continue
                const st = statOf(fs, d.path)
                const wasDeleted = deletedRef.current.has(d.id)
                if (!st) {
                    if (d.exists && !wasDeleted) { const n = new Set(deletedRef.current); n.add(d.id); setDeleted(n) }
                    continue
                }
                if (wasDeleted) { const n = new Set(deletedRef.current); n.delete(d.id); setDeleted(n) }
                if (st.dir || (st.mtime === d.mtime && st.size === d.size && d.exists)) continue
                if (d.kind === 'text' && !isDirty(d)) reloadFromDisk(d)
                else if (d.kind === 'image') {
                    if (d.imageUrl) { try { ((win.top || win) as any).URL.revokeObjectURL(d.imageUrl) } catch (_) { /* gone */ } }
                    try { d.imageUrl = blobUrl(fs.readFileSync(d.path), d.path) } catch (_) { d.imageUrl = null }
                    d.mtime = st.mtime; d.size = st.size; d.exists = true
                    bump()
                }
            }
            const w = wsRef.current
            if (!w) return
            const visible = new Set([w, ...[...expandedRef.current].filter(p => isInside(w, p))])
            let changed = false
            for (const dir of [...listCache.keys()]) {
                if (!visible.has(dir)) { listCache.delete(dir); continue }
                const list = listFolder(fs, dir) || []
                const sig = list.map(e => (e.dir ? 'd:' : 'f:') + e.name).join('/')
                if (sig !== listCache.get(dir)!.sig) { listCache.set(dir, { sig, list }); changed = true }
            }
            if (changed) bumpTree()
        }
        const timer = setInterval(tick, POLL_MS)
        const top = (win.top || win) as Window
        const onChanged = (e: Event) => {
            const path = (e as CustomEvent).detail?.path
            if (typeof path !== 'string') return
            listCache.delete(path)
            listCache.delete(dirName(path))
            bumpTree()
        }
        top.addEventListener('vfs:changed', onChanged)
        return () => { clearInterval(timer); top.removeEventListener('vfs:changed', onChanged) }
    }, [])

    // Closing the window: keep unsaved edits and the session.
    React.useEffect(() => {
        props.onDestroy(() => {
            flushBackups()
            writeState()
            running.current.forEach(stop => typeof stop === 'function' && stop())
            for (const id of [...docs.keys()]) disposeDoc(id)
            viewRef.current?.destroy()
            liveWindows.delete(self.current)
        })
    }, [])

    // Window title: "name ● — folder".
    const activeTab = active ? docs.get(active) : undefined
    React.useEffect(() => {
        const parts: string[] = []
        if (activeTab) parts.push(`${tabName(activeTab)}${dirty.has(activeTab.id) ? ' ●' : ''}`)
        if (ws) parts.push(baseName(ws))
        const title = parts.length ? parts.join(' — ') : 'Notepad'
        if (title !== titleRef.current) { titleRef.current = title; props.setTitle(title) }
    })

    // Keyboard shortcuts (capture, so they win over the editor's own keymap).
    keyRef.current = (e: KeyboardEvent) => {
            if (dialogQueue.current.length) return
            const mod = isMac ? e.metaKey : e.ctrlKey
            const code = e.code
            const stop = () => { e.preventDefault(); e.stopPropagation() }
            const d = activeDoc()
            if (mod && !e.altKey && code === 'KeyS') { stop(); if (d) save(d.id, { as: e.shiftKey }); return }
            if (mod && e.altKey && code === 'KeyS') { stop(); saveAll(); return }
            if (mod && !e.altKey && code === 'KeyP') { stop(); setPalette({ kind: 'quick', initial: e.shiftKey ? '>' : '' }); return }
            if (e.key === 'F1') { stop(); setPalette({ kind: 'quick', initial: '>' }); return }
            if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && code === 'KeyG') { stop(); setPalette({ kind: 'quick', initial: ':' }); return }
            if (mod && !e.altKey && !e.shiftKey && code === 'KeyB') { stop(); setUi({ ...uiRef.current, sidebarVisible: !uiRef.current.sidebarVisible }); return }
            if (mod && e.shiftKey && code === 'KeyE') { stop(); showView('explorer'); return }
            if (mod && e.shiftKey && code === 'KeyF') { stop(); showSearch(); return }
            if (e.altKey && !mod && !e.shiftKey && code === 'KeyZ') { stop(); setWrap(!uiRef.current.wordWrap); return }
            if (e.altKey && !mod && !e.shiftKey && code === 'KeyW') { stop(); if (d) closeTab(d.id); return }
            if (e.altKey && !mod && !e.shiftKey && code === 'KeyN') { stop(); newUntitled(); return }
            if (e.altKey && !mod && !e.shiftKey && /^Digit[1-9]$/.test(code)) {
                const t = tabsRef.current[Number(code.slice(5)) - 1]
                if (t) { stop(); activate(t.id, { focus: true }) }
                return
            }
            if (mod && !e.altKey && (e.key === '=' || e.key === '+')) { stop(); setFont(uiRef.current.fontSize + 1); return }
            if (mod && !e.altKey && e.key === '-') { stop(); setFont(uiRef.current.fontSize - 1); return }
            if (mod && !e.altKey && e.key === '0') { stop(); setFont(DEFAULT_UI.fontSize); return }
    }
    React.useEffect(() => {
        const doc = win.document
        const onKey = (e: KeyboardEvent) => keyRef.current(e)
        doc.addEventListener('keydown', onKey, true)
        return () => doc.removeEventListener('keydown', onKey, true)
    }, [])

    // Test hook (testing/scripts/test-notepad.mjs).
    React.useEffect(() => {
        (win as any).__notepad = {
            view: () => viewRef.current,
            snapshot: () => ({
                ws: wsRef.current, active: activeRef.current, dirty: [...dirtyRef.current], deleted: [...deletedRef.current],
                tabs: tabsRef.current.map(t => ({ ...t, path: docs.get(t.id)?.path || null, kind: docs.get(t.id)?.kind, lang: docs.get(t.id)?.lang, eol: docs.get(t.id)?.eol })),
                expanded: [...expandedRef.current],
            }),
            flush: () => { flushBackups(); writeState() },
        }
    }, [])

    // ── Render ───────────────────────────────────────────────────────────────
    const descs = tabDescriptions(tabs.map(t => ({ id: t.id, path: docs.get(t.id)?.path || null })), ws)
    const tabInfos: TabInfo[] = tabs.flatMap(t => {
        const d = docs.get(t.id)
        return d ? [{ id: t.id, path: d.path, name: tabName(d), desc: descs[t.id] || '', preview: t.preview, dirty: dirty.has(t.id), deleted: deleted.has(t.id) }] : []
    })
    const bench: Bench = {
        fs, mode, mod: K.mod, ws, tabs: tabInfos, active, activePath: activeTab?.path || null, recentFolders,
        treeVersion, listDir, expanded, toggleDir, selected, setSelected, creating, setCreating, renaming, setRenaming, reveal,
        sections, setSections,
        openFile, activate: id => activate(id, { focus: true }), closeTab: id => { closeTab(id) }, closeAll, saveAll: () => { saveAll() },
        newUntitled: () => newUntitled(), openFolderDialog: () => { openFolderDialog() }, openFolder,
        createEntry, renameEntry, deleteEntry: p => { deleteEntry(p) }, moveEntry: (s, d) => { moveEntry(s, d) },
        refreshTree: () => { listCache.clear(); bumpTree() }, collapseAll: () => setExpanded(new Set()),
        fileMenu, tabMenu, folderMenu, sideMenu, focusEditor,
        bufferText: (path: string) => { const d = docs.get(path); const st = d && currentState(d); return st ? st.doc.toString() : null },
    }

    const dirtyCount = dirty.size
    const kind = activeTab?.kind
    const showEditor = kind === 'text'
    const ext = activeTab?.path ? extOf(activeTab.path) : ''

    const crumbs = (() => {
        if (!activeTab) return null
        if (!activeTab.path) return [{ label: tabName(activeTab), path: null as string | null, dir: false }]
        const p = activeTab.path
        const base = ws && isInside(ws, p) ? ws : null
        const out: Array<{ label: string; path: string | null; dir: boolean }> = []
        if (base) {
            out.push({ label: baseName(base), path: base, dir: true })
            let cur = base
            for (const part of p.slice(base.length + 1).split('/')) { cur = joinPath(cur, part); out.push({ label: part, path: cur, dir: cur !== p }) }
        } else {
            const t = tildify(p)
            let cur = t.startsWith('~') ? HOME : ''
            const parts = t.split('/').filter(Boolean)
            parts.forEach((part, i) => {
                if (i === 0 && part === '~') { out.push({ label: '~', path: HOME, dir: true }); return }
                cur = joinPath(cur || '/', part)
                out.push({ label: part, path: cur, dir: cur !== p })
            })
        }
        return out
    })()

    const startSash = (e: any) => {
        e.preventDefault()
        const startX = e.clientX
        const startW = uiRef.current.sidebarWidth
        const el = e.currentTarget as HTMLElement
        el.classList.add('drag')
        const doc = win.document
        const move = (ev: MouseEvent) => setUi({ ...uiRef.current, sidebarWidth: Math.max(170, Math.min(600, startW + ev.clientX - startX)) })
        const up = () => { el.classList.remove('drag'); doc.removeEventListener('mousemove', move); doc.removeEventListener('mouseup', up) }
        doc.addEventListener('mousemove', move)
        doc.addEventListener('mouseup', up)
    }

    const dropOnTabs = (e: any, before: string | null) => {
        const types: string[] = Array.from(e.dataTransfer?.types || [])
        const tabId = types.includes(TAB_TYPE) ? e.dataTransfer.getData(TAB_TYPE) : ''
        const vfsPath = !tabId && types.includes(VFS_PATH_TYPE) ? e.dataTransfer.getData(VFS_PATH_TYPE) : ''
        setDropBefore(undefined)
        if (!tabId && !vfsPath) return
        e.preventDefault()
        e.stopPropagation()
        if (vfsPath) { openFile(vfsPath, { preview: false, focus: true }); return }
        if (tabId === before) return
        const list = tabsRef.current.slice()
        const from = list.findIndex(t => t.id === tabId)
        if (from < 0) return
        const [moved] = list.splice(from, 1)
        const to = before ? list.findIndex(t => t.id === before) : list.length
        list.splice(to < 0 ? list.length : to, 0, moved)
        setTabs(list)
    }
    const dragOverTabs = (e: any, before: string | null) => {
        const types: string[] = Array.from(e.dataTransfer?.types || [])
        if (!types.includes(TAB_TYPE) && !types.includes(VFS_PATH_TYPE)) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = types.includes(TAB_TYPE) ? 'move' : 'copy'
        if (dropBefore !== before) setDropBefore(before)
    }

    return (
        <div className="np" style={{ ['--np-font-size' as any]: `${ui.fontSize}px` }}>
            <div className="np-body">
                <nav className="np-activity" aria-label="Views">
                    <button type="button" className={`np-act${ui.sidebarVisible && ui.view === 'explorer' ? ' on' : ''}`} data-view="explorer"
                        title={`Explorer (${keyLabel(keys.explorer)})`} aria-label="Explorer" aria-pressed={ui.sidebarVisible && ui.view === 'explorer'}
                        onClick={() => toggleView('explorer')}>
                        <Icon name="file_copy" />
                        {dirtyCount > 0 && <span className="np-act-badge" aria-label={`${dirtyCount} unsaved`}>{dirtyCount}</span>}
                    </button>
                    <button type="button" className={`np-act${ui.sidebarVisible && ui.view === 'search' ? ' on' : ''}`} data-view="search"
                        title={`Search (${keyLabel(keys.search)})`} aria-label="Search" aria-pressed={ui.sidebarVisible && ui.view === 'search'}
                        onClick={() => { if (ui.sidebarVisible && ui.view === 'search') toggleView('search'); else showSearch() }}>
                        <Icon name="search" />
                    </button>
                    <span style={{ flex: 1 }} />
                    <button type="button" className="np-act" data-view="commands" title={`Command Palette (${keyLabel(keys.commands)})`} aria-label="Command Palette"
                        onClick={() => setPalette({ kind: 'quick', initial: '>' })} style={{ marginBottom: 6 }}>
                        <Icon name="settings" />
                    </button>
                </nav>
                <aside className="np-sidebar" style={{ width: ui.sidebarWidth, display: ui.sidebarVisible ? undefined : 'none' }} aria-label="Side Bar">
                    <div style={{ display: ui.view === 'explorer' ? 'contents' : 'none' }}><ExplorerView b={bench} /></div>
                    <div style={{ display: ui.view === 'search' ? 'contents' : 'none' }}><SearchView b={bench} request={searchReq} /></div>
                </aside>
                {ui.sidebarVisible && <div className="np-sash" onMouseDown={startSash} role="separator" aria-orientation="vertical" aria-label="Resize side bar" />}
                <main className="np-main"
                    onDragOver={e => dragOverTabs(e, null)} onDrop={e => dropOnTabs(e, null)}
                    onDragLeave={e => { if (e.currentTarget === e.target) setDropBefore(undefined) }}>
                    {tabs.length > 0 && (
                        <div className="np-tabbar">
                            <div className="np-tabs" role="tablist" aria-label="Open editors" onDragOver={e => dragOverTabs(e, null)} onDrop={e => dropOnTabs(e, null)}
                                onWheel={e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY }}>
                                {tabInfos.map(t => (
                                    <div key={t.id} role="tab" aria-selected={t.id === active} tabIndex={t.id === active ? 0 : -1} data-id={t.id}
                                        className={`np-tab${t.id === active ? ' active' : ''}${t.preview ? ' preview' : ''}${t.deleted ? ' deleted' : ''}${dropBefore === t.id ? ' drop-before' : ''}`}
                                        title={t.path ? `${tildify(t.path)}${t.deleted ? ' (deleted)' : ''}` : t.name} draggable
                                        onClick={() => activate(t.id, { focus: true })}
                                        onDoubleClick={() => pin(t.id)}
                                        onMouseDown={e => { if (e.button === 1) { e.preventDefault(); closeTab(t.id) } }}
                                        onAuxClick={e => e.preventDefault()}
                                        onContextMenu={e => { e.preventDefault(); tabMenu(e, t.id) }}
                                        onDragStart={e => { e.dataTransfer.setData(TAB_TYPE, t.id); if (t.path) e.dataTransfer.setData('text/plain', t.path); e.dataTransfer.effectAllowed = 'move' }}
                                        onDragEnd={() => setDropBefore(undefined)}
                                        onDragOver={e => dragOverTabs(e, t.id)} onDrop={e => dropOnTabs(e, t.id)}
                                        onKeyDown={e => {
                                            const i = tabInfos.findIndex(x => x.id === t.id)
                                            if (e.key === 'ArrowRight' && tabInfos[i + 1]) activate(tabInfos[i + 1].id)
                                            else if (e.key === 'ArrowLeft' && tabInfos[i - 1]) activate(tabInfos[i - 1].id)
                                        }}>
                                        <NameIcon name={t.name} mode={mode} />
                                        <span className="np-tab-name">{t.name}</span>
                                        {t.desc && <span className="np-tab-desc">{t.desc}</span>}
                                        <button type="button" className={`np-tab-close${t.dirty ? ' dirty' : ''}`} aria-label={`Close ${t.name}`} title={t.dirty ? 'Unsaved changes · Close' : 'Close'} tabIndex={-1}
                                            onClick={e => { e.stopPropagation(); closeTab(t.id) }} onMouseDown={e => e.stopPropagation()}>
                                            <span className="np-dot" /><Icon name="close" />
                                        </button>
                                    </div>
                                ))}
                            </div>
                            <div className="np-title-actions">
                                {activeTab?.path && /^(js|run)$/.test(ext) && <IconButton icon="play_arrow" label="Run" action="run" onClick={() => runFile(activeTab.id)} />}
                                {activeTab?.path && (/^(html?|svg)$/.test(ext) || isImageName(activeTab.path)) &&
                                    <IconButton icon="open_in_browser" label="Open in Browser" action="open-in-browser" onClick={() => openInBrowser(activeTab.path!)} />}
                                {activeTab?.path && /^(md|markdown)$/.test(ext) && platform.host.getCommand('ui.markdown') &&
                                    <IconButton icon="preview" label="Open Preview" action="open-preview" onClick={() => platform.host.openWindow('ui.markdown', activeTab.path!)} />}
                                {activeTab?.kind === 'text' && <IconButton icon="save" label={`Save (${keyLabel(keys.save)})`} action="save" onClick={() => save(activeTab.id)} />}
                                <IconButton icon="more_horiz" label="More Actions…" action="more" onClick={e => {
                                    const d = activeDoc()
                                    showMenu(e, [
                                        ...(d?.kind === 'text' ? [
                                            act('Save As…', 'save_as', () => save(d.id, { as: true })),
                                            act('Revert File', 'undo', () => revert(d.id)),
                                            divider(),
                                        ] : []),
                                        ...(d?.path ? openWithMenu(d.path) : []),
                                        act(ui.wordWrap ? 'Turn Off Word Wrap' : 'Turn On Word Wrap', 'wrap_text', () => setWrap(!uiRef.current.wordWrap)),
                                        divider(),
                                        act('Close All', 'close', () => closeAll()),
                                        act('Close Saved', undefined, () => closeMany(tabsRef.current.map(t => t.id).filter(x => { const o = docs.get(x); return !!o && !isDirty(o) }))),
                                    ])
                                }} />
                            </div>
                        </div>
                    )}
                    {crumbs && (
                        <nav className="np-crumbs" aria-label="Breadcrumbs">
                            {crumbs.map((c, i) => (
                                <React.Fragment key={`${i}:${c.label}`}>
                                    {i > 0 && <Icon name="chevron_right" className="np-crumb-sep" />}
                                    <button type="button" className={`np-crumb${i === crumbs.length - 1 ? ' last' : ''}`} title={c.path ? tildify(c.path) : c.label}
                                        onClick={() => { if (c.path && c.dir) { if (ws && isInside(ws, c.path)) revealPath(c.path); else revealInFiles(c.path, true) } }}>
                                        {i === crumbs.length - 1 && <NameIcon name={c.label} mode={mode} />}
                                        {c.label}
                                    </button>
                                </React.Fragment>
                            ))}
                        </nav>
                    )}
                    <div className="np-editor-wrap">
                        <div className={`np-editor${showEditor ? '' : ' hidden'}`} ref={hostRef} />
                        {kind === 'image' && (
                            <div className="np-image">
                                {activeTab!.imageUrl ? <img src={activeTab!.imageUrl} alt={tabName(activeTab!)} /> : <p>This image can't be shown.</p>}
                            </div>
                        )}
                        {(kind === 'binary' || kind === 'large') && (
                            <div className="np-pane-msg" role="status">
                                <Icon name={kind === 'binary' ? 'block' : 'data_object'} />
                                <h3>{kind === 'binary' ? 'This file is binary or uses an unsupported text encoding.' : `This file is large (${formatBytes(activeTab!.size)}).`}</h3>
                                <p>{kind === 'binary' ? 'Notepad shows text files. Open it with another app, or open it here anyway.' : 'Opening it may make Notepad slow.'}</p>
                                <div className="np-pane-actions">
                                    {activeTab!.path && openWithChoices(activeTab!.path).slice(0, 3).map(c => (
                                        <button key={c.name} type="button" className="np-btn" onClick={() => openWith(c.name, activeTab!.path!)}><Icon name={c.icon} />{c.title}</button>
                                    ))}
                                    <button type="button" className="np-btn primary" onClick={() => forceText(activeTab!.id)} data-action="open-anyway">Open Anyway</button>
                                </div>
                            </div>
                        )}
                        {!activeTab && (
                            <div className="np-watermark">
                                <div className="np-watermark-logo"><Icon name="edit_note" /></div>
                                <dl className="np-keys">
                                    <dt>Show All Commands</dt><dd><Kbd keys={keys.commands} /></dd>
                                    <dt>Go to File</dt><dd><Kbd keys={keys.quick} /></dd>
                                    <dt>Find in Files</dt><dd><Kbd keys={keys.search} /></dd>
                                    <dt>New Untitled File</dt><dd><Kbd keys={keys.newFile} /></dd>
                                    <dt>Toggle Side Bar</dt><dd><Kbd keys={keys.sidebar} /></dd>
                                </dl>
                                <div className="np-pane-actions">
                                    <button type="button" className="np-btn" onClick={() => newUntitled()} data-action="new-untitled"><Icon name="note_add" />New File</button>
                                    <button type="button" className="np-btn" onClick={() => openFolderDialog()} data-action="open-folder-main"><Icon name="folder_open" />Open Folder…</button>
                                </div>
                            </div>
                        )}
                    </div>
                </main>
            </div>
            <footer className="np-status" role="status">
                <button type="button" className="np-status-item" title={ws ? tildify(ws) : 'Open a folder'} onClick={() => (ws ? showView('explorer') : openFolderDialog())}>
                    <Icon name={ws ? 'folder' : 'folder_off'} />{ws ? baseName(ws) : 'No Folder'}
                </button>
                {dirtyCount > 0 && <span className="np-status-item" title="Unsaved editors"><Icon name="radio_button_checked" />{dirtyCount} unsaved</span>}
                <span className="np-spacer" />
                {kind === 'text' && activeTab && (
                    <>
                        <CursorStatus store={cursor} onClick={() => setPalette({ kind: 'quick', initial: ':' })} />
                        <button type="button" className="np-status-item" title="Select Indentation" data-status="indent" onClick={pickIndent}>
                            {activeTab.indent.tabs ? 'Tab Size' : 'Spaces'}: {activeTab.indent.size}
                        </button>
                        <span className="np-status-item" title="Encoding">{activeTab.bom ? 'UTF-8 with BOM' : 'UTF-8'}</span>
                        <button type="button" className="np-status-item" title="Select End of Line Sequence" data-status="eol" onClick={pickEol}>
                            {activeTab.eol === '\n' ? 'LF' : 'CRLF'}
                        </button>
                        <button type="button" className="np-status-item" title="Select Language Mode" data-status="language" onClick={pickLanguage}>
                            {LANGUAGE_NAMES[activeTab.lang]}
                        </button>
                    </>
                )}
                {kind === 'image' && activeTab && <span className="np-status-item">{formatBytes(activeTab.size)}</span>}
                <button type="button" className="np-status-item" title={ui.wordWrap ? 'Word wrap is on' : 'Word wrap is off'} onClick={() => setWrap(!ui.wordWrap)} aria-pressed={ui.wordWrap}>
                    <Icon name="wrap_text" />
                </button>
            </footer>
            {palette && (
                <Palette spec={palette} mode={mode} ws={ws}
                    recent={mru.current.map(id => docs.get(id)?.path).filter((p): p is string => !!p)}
                    files={() => (wsRef.current ? walkFiles(fs, wsRef.current, 5000).files : [])}
                    commands={commands}
                    openFile={(path, line, col) => openFile(path, { preview: false, focus: true, at: line ? { line, col: col ? col - 1 : 0, len: 0 } : undefined })}
                    line={kind === 'text' ? { current: cursor.value.line, count: cursor.value.lines } : null}
                    gotoLine={(line, col) => goTo({ line, col: col || 1, len: 0 }, true)}
                    onClose={() => { setPalette(null); setTimeout(() => focusEditor(), 0) }} />
            )}
            {dialog && <DialogView spec={dialog} onDone={dialogDone} />}
            {toast && <div key={toast.n} className={`np-toast${toast.bad ? ' bad' : ''}`} role="status">{toast.text}</div>}
        </div>
    )
}
