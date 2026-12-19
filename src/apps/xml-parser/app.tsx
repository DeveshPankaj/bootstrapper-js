// The XML viewer's window: the source (editable) beside a collapsible tree, the
// well-formedness problems with their positions, and Format / Minify / Save.
// Clicking a tree row selects its source; clicking in the source reveals its element.
import React from 'react'
import { FileDialogOptions, Platform, UICallbackProps } from '@shared/index'
import { Span, XmlElement, XmlNode, formatXml, isBlankText, lineColAt, measure, minifyXml, parseXml, pathAt } from './parser'

type View = 'split' | 'tree' | 'source'
type Expand = 'auto' | 'all' | 'none'

const VFS_PATH_TYPE = 'application/x-vfs-path'
export const XML_EXTENSIONS = ['.xml', '.xsd', '.xsl', '.xslt', '.plist', '.rss', '.atom', '.svg', '.xhtml']
const HOME = '/home/user1'
const AUTO_OPEN_DEPTH = 2       // levels open when a document is first shown
const CHILD_LIMIT = 500         // rows per element before "Show more"
const LINE_HEIGHT = 18          // .xv-text line height, for scrolling to a line
const PARSE_DELAY_MS = 150

const clip = (s: string, max = 80) => {
    const t = s.replace(/\s+/g, ' ').trim()
    return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
const contentOf = (el: XmlElement) => el.children.filter(c => !isBlankText(c))
const isTextOnly = (el: XmlElement) => {
    const c = contentOf(el)
    return c.length > 0 && c.every(x => x.kind === 'text' || x.kind === 'cdata')
}
const textOf = (el: XmlElement) => contentOf(el).map(c => (c.kind === 'text' || c.kind === 'cdata' ? c.value : '')).join('')
const childKey = (parent: string, index: number) => (parent ? `${parent}.${index}` : `${index}`)

const statOf = (fs: any, path: string): { mtime: number } | null => {
    try {
        const st = fs.statSync(path)
        return { mtime: typeof st.mtimeMs === 'number' ? st.mtimeMs : st.mtime ? +new Date(st.mtime) : 0 }
    } catch (_) { return null }
}

const matches = (node: XmlNode, q: string): boolean => {
    if (node.kind === 'element') {
        return node.name.toLowerCase().includes(q)
            || node.attrs.some(a => a.name.toLowerCase().includes(q) || a.value.toLowerCase().includes(q))
            || (isTextOnly(node) && textOf(node).toLowerCase().includes(q))
    }
    if (node.kind === 'text' || node.kind === 'cdata' || node.kind === 'comment') return node.value.toLowerCase().includes(q)
    return false
}

// Keys of the nodes to show for a search: the matches and their ancestors.
const searchHits = (nodes: XmlNode[], q: string) => {
    const shown = new Set<string>()
    const hits = new Set<string>()
    const visit = (list: XmlNode[], parent: string): boolean => {
        let any = false
        list.forEach((node, i) => {
            if (isBlankText(node)) return
            const key = childKey(parent, i)
            const self = matches(node, q)
            const below = node.kind === 'element' && !isTextOnly(node) && visit(node.children, key)
            if (self) hits.add(key)
            if (self || below) { shown.add(key); any = true }
        })
        return any
    }
    visit(nodes, '')
    return { shown, hits }
}

export const App = ({ platform, props, win, initialPath }: { platform: Platform; props: UICallbackProps; win: Window; initialPath: string | null }) => {
    const fs = platform.host.getFS() as any
    const load = (path: string | null) => {
        if (!path) return { text: '', mtime: 0, error: '' }
        try { return { text: fs.readFileSync(path, 'utf-8') as string, mtime: statOf(fs, path)?.mtime || 0, error: '' } }
        catch (err) { return { text: '', mtime: 0, error: `Couldn't read ${path}` } }
    }
    const first = React.useMemo(() => load(initialPath), [])

    const [path, setPath] = React.useState<string | null>(initialPath)
    const [text, setText] = React.useState(first.text)
    const [saved, setSaved] = React.useState(first.text)
    const [mtime, setMtime] = React.useState(first.mtime)
    const [parsedText, setParsedText] = React.useState(first.text)
    const [view, setView] = React.useState<View>('split')
    const [expand, setExpand] = React.useState<Expand>('auto')
    const [open, setOpen] = React.useState<Map<string, boolean>>(() => new Map())
    const [more, setMore] = React.useState<Map<string, number>>(() => new Map())
    const [selected, setSelected] = React.useState<string | null>(null)
    const [query, setQuery] = React.useState('')
    const [showProblems, setShowProblems] = React.useState(false)
    const [note, setNote] = React.useState(first.error)
    const [caret, setCaret] = React.useState({ line: 1, col: 1 })
    const [dropping, setDropping] = React.useState(false)

    const textRef = React.useRef<HTMLTextAreaElement>(null)
    const gutterRef = React.useRef<HTMLPreElement>(null)
    const treeRef = React.useRef<HTMLDivElement>(null)
    const revealRef = React.useRef(false)

    // Parse a moment after typing stops.
    React.useEffect(() => {
        if (parsedText === text) return
        const t = setTimeout(() => setParsedText(text), PARSE_DELAY_MS)
        return () => clearTimeout(t)
    }, [text])
    const doc = React.useMemo(() => parseXml(parsedText), [parsedText])
    const stats = React.useMemo(() => measure(doc.nodes), [doc])
    const lineCount = React.useMemo(() => text.split('\n').length, [text])
    const gutter = React.useMemo(() => Array.from({ length: lineCount }, (_, i) => i + 1).join('\n'), [lineCount])
    const q = query.trim().toLowerCase()
    const search = React.useMemo(() => (q ? searchHits(doc.nodes, q) : null), [doc, q])
    const dirty = text !== saved
    const name = path ? path.slice(path.lastIndexOf('/') + 1) : 'Untitled'

    React.useEffect(() => { props.setTitle(`${name}${dirty ? ' •' : ''} — XML Viewer`) }, [name, dirty])

    // Notes fade after a while.
    React.useEffect(() => {
        if (!note) return
        const t = setTimeout(() => setNote(''), 6000)
        return () => clearTimeout(t)
    }, [note])

    const announce = (changed: string) => {
        try {
            const top = (win.top || win) as any
            top.dispatchEvent(new top.CustomEvent('vfs:changed', { detail: { path: changed } }))
        } catch (_) { /* no listeners */ }
    }

    const openPath = (next: string) => {
        if (dirty && !win.confirm(`Discard the changes to ${name}?`)) return
        let normalized: string
        try { normalized = platform.host.pathPolicy.normalizePath(next) } catch (_) { setNote(`Not a valid path: ${next}`); return }
        const loaded = load(normalized)
        if (loaded.error) { setNote(loaded.error); return }
        setPath(normalized); setText(loaded.text); setSaved(loaded.text); setParsedText(loaded.text); setMtime(loaded.mtime)
        setOpen(new Map()); setMore(new Map()); setSelected(null); setExpand('auto')
    }

    // Open and Save As ask the system file dialog, over this window.
    const pickPath = (options: FileDialogOptions) =>
        platform.host.showFileDialog({ extensions: XML_EXTENSIONS, typeLabel: 'XML files', anchor: win, ...options }) as Promise<string | null>
    const folderOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'
    const openDialog = async () => {
        const picked = await pickPath({ title: 'Open an XML File', start: path ? folderOf(path) : HOME })
        if (picked) openPath(picked)
    }

    const save = async () => {
        let target = path
        if (!target) {
            // The dialog asks before replacing a file.
            const answer = await pickPath({ mode: 'save', title: 'Save As', start: HOME, name: 'untitled.xml' })
            if (!answer) return
            target = answer
        } else {
            const now = statOf(fs, target)?.mtime
            if (mtime && now && now !== mtime && !win.confirm(`${name} changed on disk since it was opened. Overwrite it?`)) return
        }
        try { fs.writeFileSync(target, text) }
        catch (err) { setNote(`Couldn't save: ${(err as Error)?.message || err}`); return }
        setPath(target); setSaved(text); setMtime(statOf(fs, target)?.mtime || 0)
        setNote(`Saved ${target}`)
        announce(target)
    }

    // Replaces the whole text through the editor, so ⌘Z undoes it.
    const replaceText = (next: string) => {
        const ta = textRef.current
        if (ta && view !== 'tree') {
            ta.focus()
            ta.select()
            if (ta.ownerDocument.execCommand('insertText', false, next)) return
        }
        setText(next)
    }
    const current = () => (parsedText === text ? doc : parseXml(text))
    const reformat = (how: 'format' | 'minify') => {
        const d = current()
        if (d.errors.length) { setNote('Fix the problems first'); setShowProblems(true); return }
        replaceText(how === 'format' ? formatXml(d, text) : minifyXml(d, text))
    }
    const copy = () => {
        win.navigator.clipboard?.writeText(text).then(() => setNote('Copied'), () => setNote("Couldn't copy"))
    }

    // Selects a span in the source and scrolls it into view.
    const selectSpan = (span: Span) => {
        const ta = textRef.current
        if (!ta || view === 'tree') return
        ta.focus()
        ta.setSelectionRange(span.start, span.end)
        const { line } = lineColAt(text, span.start)
        const top = (line - 1) * LINE_HEIGHT
        if (top < ta.scrollTop || top > ta.scrollTop + ta.clientHeight - LINE_HEIGHT * 2) ta.scrollTop = Math.max(0, top - LINE_HEIGHT * 3)
        setCaret(lineColAt(text, span.start))
    }

    // The element at the caret becomes the tree's selection, its ancestors opened.
    const revealCaret = () => {
        const ta = textRef.current
        if (!ta) return
        setCaret(lineColAt(ta.value, ta.selectionStart))
        if (parsedText !== text) return
        const indices = pathAt(doc.nodes, ta.selectionStart)
        if (!indices.length) return
        const keys: string[] = []
        indices.forEach((index, d) => keys.push(childKey(keys[d - 1] || '', index)))
        setOpen(prev => {
            const next = new Map(prev)
            keys.slice(0, -1).forEach(k => next.set(k, true))
            return next
        })
        revealRef.current = true
        setSelected(keys[keys.length - 1])
    }
    React.useEffect(() => {
        if (!revealRef.current || !selected) return
        revealRef.current = false
        treeRef.current?.querySelector(`[data-key="${selected}"]`)?.scrollIntoView({ block: 'nearest' })
    }, [selected, open])

    const isOpen = (key: string, depth: number) => {
        if (search) return search.shown.has(key)
        const set = open.get(key)
        if (set !== undefined) return set
        return expand === 'all' ? true : expand === 'none' ? false : depth < AUTO_OPEN_DEPTH
    }
    const toggle = (key: string, depth: number) => setOpen(prev => new Map(prev).set(key, !isOpen(key, depth)))
    const setAll = (mode: Expand) => { setExpand(mode); setOpen(new Map()) }

    // ── Tree rows (flat, so a large document is one list of rows) ──
    const rows: React.ReactNode[] = []
    const pad = (depth: number) => ({ paddingLeft: 6 + depth * 14 })
    const rowProps = (key: string, span: Span, extra = '') => ({
        key, 'data-key': key,
        className: `xv-row${selected === key ? ' selected' : ''}${search?.hits.has(key) ? ' match' : ''}${extra}`,
        onClick: () => { setSelected(key); selectSpan(span) },
    })
    const emit = (list: XmlNode[], parent: string, depth: number) => {
        const limit = more.get(parent) ?? CHILD_LIMIT
        let count = 0
        for (let i = 0; i < list.length; i++) {
            const node = list[i]
            if (isBlankText(node)) continue
            const key = childKey(parent, i)
            if (search && !search.shown.has(key)) continue
            if (count++ >= limit) {
                const rest = list.slice(i).filter(n => !isBlankText(n)).length
                rows.push(<button key={`${key}-more`} type="button" className="xv-more" style={pad(depth)}
                    onClick={() => setMore(prev => new Map(prev).set(parent, limit + CHILD_LIMIT))}>Show {Math.min(rest, CHILD_LIMIT)} more of {rest}</button>)
                break
            }
            if (node.kind === 'element') {
                const textOnly = isTextOnly(node)
                const kids = textOnly ? [] : contentOf(node)
                const expandable = kids.length > 0
                const opened = expandable && isOpen(key, depth)
                rows.push(
                    <div {...rowProps(key, node.span)} style={pad(depth)} title={node.name}>
                        <span className={`xv-caret${opened ? ' open' : ''}`} onClick={e => { if (!expandable) return; e.stopPropagation(); toggle(key, depth) }}>
                            {expandable && <span className="ms">chevron_right</span>}
                        </span>
                        <span className="xv-label">
                            <span className="xv-punct">&lt;</span><span className="xv-tag">{node.name}</span>
                            {node.attrs.map((a, k) => (
                                <React.Fragment key={k}>
                                    {' '}<span className="xv-attr">{a.name}</span><span className="xv-punct">=</span><span className="xv-value">"{clip(a.value, 60)}"</span>
                                </React.Fragment>
                            ))}
                            <span className="xv-punct">{node.selfClosing ? '/>' : '>'}</span>
                            {textOnly && <><span className="xv-content">{clip(textOf(node), 120)}</span><span className="xv-punct">&lt;/</span><span className="xv-tag">{node.name}</span><span className="xv-punct">&gt;</span></>}
                        </span>
                        {expandable && !opened && <span className="xv-badge">{node.children.filter(c => c.kind === 'element').length || kids.length}</span>}
                    </div>,
                )
                if (opened) emit(node.children, key, depth + 1)
            } else if (node.kind === 'text') {
                rows.push(<div {...rowProps(key, node.span)} style={pad(depth)}><span className="xv-caret" /><span className="xv-content">{clip(node.value, 160)}</span></div>)
            } else if (node.kind === 'cdata') {
                rows.push(<div {...rowProps(key, node.span)} style={pad(depth)}><span className="xv-caret" /><span className="xv-badge" style={{ marginLeft: 0, marginRight: 6 }}>CDATA</span><span className="xv-content">{clip(node.value, 140)}</span></div>)
            } else if (node.kind === 'comment') {
                rows.push(<div {...rowProps(key, node.span)} style={pad(depth)}><span className="xv-caret" /><span className="xv-comment">&lt;!-- {clip(node.value, 140)} --&gt;</span></div>)
            } else {
                const label = node.kind === 'pi' ? `<?${node.target} ${clip(node.value, 120)}?>` : `<!DOCTYPE ${clip(node.value, 120)}>`
                rows.push(<div {...rowProps(key, node.span)} style={pad(depth)}><span className="xv-caret" /><span className="xv-comment">{label}</span></div>)
            }
        }
    }
    emit(doc.nodes, '', 0)

    // ⌘S / Ctrl+S saves, ⌘O / Ctrl+O opens.
    const keyRef = React.useRef<(e: KeyboardEvent) => void>(() => {})
    keyRef.current = (e: KeyboardEvent) => {
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return
        const k = e.key.toLowerCase()
        if (k === 's') { e.preventDefault(); save() }
        else if (k === 'o') { e.preventDefault(); openDialog() }
    }
    React.useEffect(() => {
        const onKey = (e: KeyboardEvent) => keyRef.current(e)
        win.document.addEventListener('keydown', onKey, true)
        return () => win.document.removeEventListener('keydown', onKey, true)
    }, [])

    // A file dragged from Files opens here.
    const onDragOver = (e: React.DragEvent) => {
        if (!Array.from(e.dataTransfer.types).includes(VFS_PATH_TYPE)) return
        e.preventDefault()
        setDropping(true)
    }
    const onDrop = (e: React.DragEvent) => {
        setDropping(false)
        const dropped = e.dataTransfer.getData(VFS_PATH_TYPE)
        if (!dropped) return
        e.preventDefault()
        openPath(dropped)
    }

    const problems = doc.errors
    const notepad = path && platform.host.getCommand('ui.notepad')
    return (
        <div className={`xv${dropping ? ' drop' : ''}`} onDragOver={onDragOver} onDragLeave={() => setDropping(false)} onDrop={onDrop}>
            <div className="xv-bar">
                <button type="button" className="xv-btn" data-action="open" title="Open… (⌘O)" onClick={openDialog}><span className="ms">folder_open</span></button>
                <span className="xv-name" title={path || ''}>{name}{dirty && <span className="dirty">•</span>}</span>
                <span className="xv-spacer" />
                <div className="xv-seg" role="group" aria-label="View">
                    {(['tree', 'split', 'source'] as View[]).map(v => (
                        <button key={v} type="button" aria-pressed={view === v} data-view={v} onClick={() => setView(v)}>{v[0].toUpperCase() + v.slice(1)}</button>
                    ))}
                </div>
                <label className="xv-search">
                    <span className="ms">search</span>
                    <input type="search" placeholder="Filter" aria-label="Filter the tree" value={query} onChange={e => setQuery(e.target.value)} />
                </label>
                <button type="button" className="xv-btn" data-action="expand" title="Expand all" onClick={() => setAll('all')}><span className="ms">unfold_more</span></button>
                <button type="button" className="xv-btn" data-action="collapse" title="Collapse all" onClick={() => setAll('none')}><span className="ms">unfold_less</span></button>
                <button type="button" className="xv-btn" data-action="format" disabled={!text.trim()} onClick={() => reformat('format')}><span className="ms">format_align_left</span>Format</button>
                <button type="button" className="xv-btn" data-action="minify" disabled={!text.trim()} onClick={() => reformat('minify')}><span className="ms">compress</span>Minify</button>
                <button type="button" className="xv-btn" data-action="copy" title="Copy the text" disabled={!text} onClick={copy}><span className="ms">content_copy</span></button>
                {notepad && <button type="button" className="xv-btn" data-action="edit" title="Edit in Notepad" onClick={() => platform.host.openWindow('ui.notepad', path)}><span className="ms">edit_note</span></button>}
                <button type="button" className="xv-btn" data-action="save" disabled={!dirty && !!path} onClick={save}><span className="ms">save</span>Save</button>
            </div>
            <div className={`xv-main ${view}`}>
                <div className="xv-source">
                    <pre className="xv-gutter" ref={gutterRef} aria-hidden="true">{gutter}</pre>
                    <textarea
                        className="xv-text" ref={textRef} value={text} spellCheck={false} wrap="off" aria-label="XML source"
                        placeholder="Paste XML here, or drop a file from Files."
                        onChange={e => setText(e.target.value)}
                        onScroll={e => { if (gutterRef.current) gutterRef.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop }}
                        onClick={revealCaret} onKeyUp={revealCaret}
                    />
                </div>
                <div className="xv-tree" ref={treeRef} role="tree" aria-label="XML tree">
                    {rows.length ? rows : <div className="xv-empty">{text.trim() ? (search ? 'Nothing matches the filter.' : 'Nothing to show.') : 'Paste XML into the source, or open an .xml file from Files.'}</div>}
                </div>
            </div>
            {showProblems && problems.length > 0 && (
                <div className="xv-problems" role="list" aria-label="Problems">
                    {problems.map((p, i) => {
                        const at = lineColAt(parsedText, p.span.start)
                        return (
                            <button key={i} type="button" role="listitem" className="xv-problem" onClick={() => { if (view === 'tree') setView('split'); setTimeout(() => selectSpan(p.span), 0) }}>
                                <span className="ms">error</span><span>{p.message}</span><span className="at">Ln {at.line}, Col {at.col}</span>
                            </button>
                        )
                    })}
                </div>
            )}
            <div className="xv-status">
                {problems.length
                    ? <button type="button" className="bad" data-status="problems" onClick={() => setShowProblems(s => !s)}><span className="ms">error</span>{problems.length} {problems.length === 1 ? 'problem' : 'problems'}</button>
                    : <span className={text.trim() ? 'ok' : ''} data-status="problems"><span className="ms">{text.trim() ? 'check_circle' : 'remove'}</span> {text.trim() ? 'Well-formed' : 'Empty'}</span>}
                <span data-status="elements">{stats.elements} {stats.elements === 1 ? 'element' : 'elements'}, depth {stats.depth}</span>
                <span data-status="caret">Ln {caret.line}, Col {caret.col}</span>
                <span>{text.length.toLocaleString()} chars</span>
                {note && <span className="xv-note" data-status="note">{note}</span>}
            </div>
        </div>
    )
}
