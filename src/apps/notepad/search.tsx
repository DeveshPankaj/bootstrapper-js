// The Search side bar view (Find in Files): the workspace (or one of its folders, or the
// open editors when there's no folder), plain text, whole word or a regular expression.
// Open editors are searched as they are, unsaved edits included.
import { React } from './react'
import { Icon, IconButton, NameIcon } from './ui'
import { LineMatch, baseName, dirName, findInText, isBinaryName, looksBinary, relativeTo, searchPattern, tildify } from './model'
import { walkFiles } from './vfs'
import type { Bench } from './types'

const MAX_FILE = 1024 * 1024
const MAX_RESULTS = 2000
const MAX_FILES = 5000

type FileResult = { path: string; matches: LineMatch[] }
type Status = { text: string; bad?: boolean } | null

export type SearchRequest = { n: number; text?: string; scope?: string | null }

const Highlight = ({ text, ranges }: { text: string; ranges: Array<[number, number]> }) => {
    const parts: any[] = []
    let at = 0
    ranges.forEach(([a, b], i) => {
        if (a < at) return
        if (a > at) parts.push(text.slice(at, a))
        parts.push(<mark key={i} className="np-hit">{text.slice(a, b)}</mark>)
        at = b
    })
    if (at < text.length) parts.push(text.slice(at))
    return <span className="np-row-name">{parts}</span>
}

export const SearchView = ({ b, request }: { b: Bench; request: SearchRequest }) => {
    const [query, setQuery] = React.useState('')
    const [opts, setOpts] = React.useState({ caseSensitive: false, wholeWord: false, regex: false })
    const [scope, setScope] = React.useState<string | null>(null)
    const [results, setResults] = React.useState<FileResult[]>([])
    const [status, setStatus] = React.useState<Status>(null)
    const [collapsed, setCollapsed] = React.useState<Set<string>>(new Set())
    const [running, setRunning] = React.useState(false)
    const inputRef = React.useRef<HTMLInputElement>(null)
    const gen = React.useRef(0)

    React.useEffect(() => {
        if (!request.n) return
        if (request.scope !== undefined) setScope(request.scope)
        if (request.text) setQuery(request.text)
        const input = inputRef.current
        if (input) { input.focus(); input.select() }
    }, [request.n])

    const run = React.useCallback((q: string, o: typeof opts, sc: string | null) => {
        const my = ++gen.current
        if (!q) { setResults([]); setStatus(null); setRunning(false); return }
        const re = searchPattern(q, o)
        if (typeof re === 'string') { setResults([]); setStatus({ text: re, bad: true }); setRunning(false); return }
        const root = sc || b.ws
        let files: string[]
        let truncated = false
        if (root) ({ files, truncated } = walkFiles(b.fs, root, MAX_FILES))
        else files = b.tabs.map(t => t.path).filter((p): p is string => !!p)
        const found: FileResult[] = []
        let total = 0, i = 0
        setRunning(true)
        const step = () => {
            if (my !== gen.current) return
            const end = Math.min(files.length, i + 60)
            for (; i < end && total < MAX_RESULTS; i++) {
                const path = files[i]
                let text = b.bufferText(path)
                if (text === null) {
                    if (isBinaryName(path)) continue
                    try {
                        const st = b.fs.statSync(path)
                        if (st.size > MAX_FILE) continue
                        const bytes = b.fs.readFileSync(path)
                        if (looksBinary(bytes)) continue
                        text = bytes.toString('utf8') as string
                    } catch (_) { continue }
                }
                const matches = findInText(text, re, MAX_RESULTS - total)
                if (matches.length) {
                    found.push({ path, matches })
                    total += matches.length
                }
            }
            setResults(found.slice())
            if (i < files.length && total < MAX_RESULTS) { setTimeout(step, 0); return }
            setRunning(false)
            const where = root ? '' : ' in open editors'
            const capped = total >= MAX_RESULTS ? ` (stopped at ${MAX_RESULTS})` : truncated ? ` (searched the first ${MAX_FILES} files)` : ''
            setStatus({
                text: total
                    ? `${total} result${total === 1 ? '' : 's'} in ${found.length} file${found.length === 1 ? '' : 's'}${where}${capped}`
                    : `No results found${where}.${capped}`,
            })
        }
        step()
    }, [b.ws, b.tabs, b.fs, b.bufferText])

    // Search as you type (debounced), and again when the options change.
    React.useEffect(() => {
        const t = setTimeout(() => run(query, opts, scope), query.length > 2 ? 250 : 450)
        return () => clearTimeout(t)
    }, [query, opts, scope])

    const toggle = (k: keyof typeof opts) => setOpts(o => ({ ...o, [k]: !o[k] }))
    const allCollapsed = results.length > 0 && results.every(r => collapsed.has(r.path))
    const base = scope || b.ws

    return (
        <>
            <div className="np-side-title">
                <span>Search</span>
                <span className="np-spacer" />
                <IconButton icon="refresh" label="Refresh" onClick={() => run(query, opts, scope)} disabled={!query} />
                <IconButton icon="clear_all" label="Clear Search Results" onClick={() => { setQuery(''); setResults([]); setStatus(null) }} disabled={!query && !results.length} />
                <IconButton icon={allCollapsed ? 'unfold_more' : 'unfold_less'} label={allCollapsed ? 'Expand All' : 'Collapse All'} disabled={!results.length}
                    onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(results.map(r => r.path)))} />
            </div>
            <div className="np-search-box">
                <div className="np-field">
                    <input ref={inputRef} value={query} placeholder="Search" aria-label="Search" spellCheck={false} data-testid="np-search-input"
                        onChange={e => setQuery(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); run(query, opts, scope) } }} />
                    <span className="np-field-toggles">
                        <button type="button" className={`np-toggle${opts.caseSensitive ? ' on' : ''}`} title="Match Case" aria-pressed={opts.caseSensitive} onClick={() => toggle('caseSensitive')}>Aa</button>
                        <button type="button" className={`np-toggle${opts.wholeWord ? ' on' : ''}`} title="Match Whole Word" aria-pressed={opts.wholeWord} onClick={() => toggle('wholeWord')}><span style={{ textDecoration: 'underline' }}>ab</span></button>
                        <button type="button" className={`np-toggle${opts.regex ? ' on' : ''}`} title="Use Regular Expression" aria-pressed={opts.regex} onClick={() => toggle('regex')}>.*</button>
                    </span>
                </div>
                {scope && (
                    <div className="np-search-meta" style={{ padding: 0, display: 'flex', alignItems: 'center', gap: 4 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>In folder: {relativeTo(b.ws, scope)}</span>
                        <IconButton icon="close" label="Search the Whole Workspace" onClick={() => setScope(null)} />
                    </div>
                )}
            </div>
            {(status || running) && (
                <div className={`np-search-meta${status?.bad ? ' bad' : ''}`} role="status">
                    {running && !status ? 'Searching…' : status?.text}
                </div>
            )}
            {!query && !b.ws && <div className="np-empty">Without a folder, Search looks through the open editors. Open a folder to search all its files.</div>}
            <div className="np-results" role="tree" aria-label="Search results">
                {results.map(r => {
                    const closed = collapsed.has(r.path)
                    const rel = base ? relativeTo(base, dirName(r.path)) : tildify(dirName(r.path))
                    return (
                        <div key={r.path} role="treeitem" aria-expanded={!closed}>
                            <div className="np-row np-result-file" title={tildify(r.path)} data-result={r.path}
                                onClick={() => setCollapsed(c => { const n = new Set(c); if (n.has(r.path)) n.delete(r.path); else n.add(r.path); return n })}
                                onContextMenu={e => { e.preventDefault(); b.fileMenu(e, r.path, false) }}>
                                <Icon name={closed ? 'chevron_right' : 'expand_more'} className="np-chev" />
                                <NameIcon name={r.path} mode={b.mode} />
                                <span className="np-row-name">{baseName(r.path)} <span className="np-row-desc">{base && dirName(r.path) === base ? '' : rel}</span></span>
                                <span className="np-count">{r.matches.length}</span>
                            </div>
                            {!closed && r.matches.map(m => (
                                <div key={m.line} className="np-row np-result-line" title={`Line ${m.line}`} data-line={m.line}
                                    onClick={() => b.openFile(r.path, { preview: true, at: { line: m.line, col: m.col, len: m.len } })}
                                    onDoubleClick={() => b.openFile(r.path, { preview: false, focus: true, at: { line: m.line, col: m.col, len: m.len } })}>
                                    <Highlight text={m.text} ranges={m.ranges} />
                                </div>
                            ))}
                        </div>
                    )
                })}
            </div>
        </>
    )
}
