// The Explorer side bar view: OPEN EDITORS, then the workspace folder as a tree (VS Code
// style), or "No Folder Opened" with Open Folder and recent folders.
import { React } from './react'
import { Icon, IconButton, NameIcon } from './ui'
import { HOME, baseName, dirName, isInside, isValidName, relativeTo, tildify } from './model'
import type { Bench } from './types'
import type { Listed } from './vfs'

const INDENT = 12
const VFS_PATH_TYPE = 'application/x-vfs-path'

type Row = { kind: 'entry'; entry: Listed; depth: number } | { kind: 'create'; parent: string; depth: number; dir: boolean }

const Section = ({ name, open, onToggle, actions, children, grow, label }: {
    name: string; open: boolean; onToggle: () => void; actions?: any; children: any; grow?: boolean; label?: string
}) => (
    <div className={`np-section${grow && open ? ' grow' : ''}`}>
        <div className="np-section-head" role="button" tabIndex={0} aria-expanded={open} aria-label={label || name}
            onClick={onToggle} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}>
            <Icon name={open ? 'expand_more' : 'chevron_right'} className="np-chev" />
            <span className="np-section-name">{name}</span>
            {actions && <span className="np-section-actions" onClick={e => e.stopPropagation()}>{actions}</span>}
        </div>
        {open && children}
    </div>
)

/** The folder shown after an open editor's name: relative to the workspace, '' at its root. */
const editorDesc = (ws: string | null, path: string): string => {
    const dir = dirName(path)
    return ws && dir === ws ? '' : relativeTo(ws, dir)
}

const OpenEditors = ({ b }: { b: Bench }) => (
    <div className="np-tree" role="listbox" aria-label="Open Editors">
        {!b.tabs.length && <div className="np-empty">No open editors</div>}
        {b.tabs.map(t => (
            <div key={t.id} role="option" aria-selected={t.id === b.active}
                className={`np-row np-open-editor${t.id === b.active ? ' active' : ''}${t.deleted ? ' deleted' : ''}`}
                style={{ paddingLeft: 6 }} title={t.path ? tildify(t.path) : t.name} data-id={t.id}
                onClick={() => b.activate(t.id)}
                onMouseDown={e => { if (e.button === 1) { e.preventDefault(); b.closeTab(t.id) } }}
                onContextMenu={e => { e.preventDefault(); b.tabMenu(e, t.id) }}>
                <button type="button" className={`np-tab-close np-close-x${t.dirty ? ' dirty' : ''}`} aria-label={`Close ${t.name}`} title="Close"
                    onClick={e => { e.stopPropagation(); b.closeTab(t.id) }}>
                    <span className="np-dot" /><Icon name="close" />
                </button>
                <NameIcon name={t.name} mode={b.mode} />
                <span className="np-row-name" style={t.preview ? { fontStyle: 'italic' } : undefined}>{t.name}</span>
                {t.path && <span className="np-row-desc">{editorDesc(b.ws, t.path)}</span>}
            </div>
        ))}
    </div>
)

const InlineInput = ({ initial, depth, isDir, name, mode, onCommit, onCancel }: {
    initial: string; depth: number; isDir: boolean; name: string; mode: any;
    onCommit: (value: string) => string | null; onCancel: () => void
}) => {
    const [value, setValue] = React.useState(initial)
    const [error, setError] = React.useState<string | null>(null)
    const ref = React.useRef<HTMLInputElement>(null)
    const done = React.useRef(false)
    React.useEffect(() => {
        const input = ref.current
        if (!input) return
        input.focus()
        const dot = isDir ? -1 : initial.lastIndexOf('.')
        input.setSelectionRange(0, dot > 0 ? dot : initial.length)
    }, [])
    const commit = () => {
        if (done.current) return
        const v = value.trim()
        if (!v || v === initial) { done.current = true; onCancel(); return }
        if (!isValidName(v)) { setError(`“${v}” is not a valid name.`); return }
        const err = onCommit(v)
        if (err) setError(err)
        else done.current = true
    }
    return (
        <>
            <div className="np-row" style={{ paddingLeft: 8 + depth * INDENT }}>
                <Icon name="chevron_right" className="np-chev none" />
                <NameIcon name={value || name} dir={isDir} mode={mode} />
                <input ref={ref} className="np-inline" value={value} spellCheck={false} aria-label={isDir ? 'Folder name' : 'File name'}
                    onChange={e => { setValue(e.target.value); setError(null) }}
                    onKeyDown={e => {
                        e.stopPropagation()
                        if (e.key === 'Enter') { e.preventDefault(); commit() }
                        else if (e.key === 'Escape') { e.preventDefault(); done.current = true; onCancel() }
                    }}
                    onBlur={() => { if (!done.current) { if (error) { done.current = true; onCancel() } else commit() } }} />
            </div>
            {error && <div className="np-inline-error" role="alert">{error}</div>}
        </>
    )
}

const FolderTree = ({ b }: { b: Bench }) => {
    const ws = b.ws!
    const treeRef = React.useRef<HTMLDivElement>(null)
    const [dropDir, setDropDir] = React.useState<string | null>(null)

    const rows: Row[] = []
    const visit = (dir: string, depth: number) => {
        if (b.creating && b.creating.parent === dir) rows.push({ kind: 'create', parent: dir, depth, dir: b.creating.kind === 'folder' })
        for (const entry of b.listDir(dir)) {
            rows.push({ kind: 'entry', entry, depth })
            if (entry.dir && b.expanded.has(entry.path)) visit(entry.path, depth + 1)
        }
    }
    visit(ws, 0)
    const entries = rows.filter((r): r is Extract<Row, { kind: 'entry' }> => r.kind === 'entry')

    React.useEffect(() => {
        if (!b.reveal) return
        const el = treeRef.current?.querySelector(`[data-path="${CSS.escape(b.reveal.path)}"]`) as HTMLElement | null
        el?.scrollIntoView({ block: 'nearest' })
    }, [b.reveal?.n, b.treeVersion])

    const openEntry = (e: Listed, preview: boolean) => {
        if (e.dir) b.toggleDir(e.path)
        else b.openFile(e.path, { preview, focus: !preview })
    }
    const onKeyDown = (ev: any) => {
        if (b.renaming || b.creating) return
        const i = entries.findIndex(r => r.entry.path === b.selected)
        const cur = i >= 0 ? entries[i] : null
        const select = (r: { entry: Listed } | undefined) => { if (r) b.setSelected(r.entry.path) }
        switch (ev.key) {
            case 'ArrowDown': ev.preventDefault(); select(entries[Math.min(entries.length - 1, i + 1)] || entries[0]); break
            case 'ArrowUp': ev.preventDefault(); select(entries[Math.max(0, i - 1)]); break
            case 'Home': ev.preventDefault(); select(entries[0]); break
            case 'End': ev.preventDefault(); select(entries[entries.length - 1]); break
            case 'ArrowRight':
                ev.preventDefault()
                if (cur?.entry.dir) {
                    if (!b.expanded.has(cur.entry.path)) b.toggleDir(cur.entry.path, true)
                    else if (entries[i + 1] && entries[i + 1].depth > cur.depth) select(entries[i + 1])
                }
                break
            case 'ArrowLeft':
                ev.preventDefault()
                if (cur?.entry.dir && b.expanded.has(cur.entry.path)) b.toggleDir(cur.entry.path, false)
                else if (cur && dirName(cur.entry.path) !== ws) b.setSelected(dirName(cur.entry.path))
                break
            case 'Enter': if (cur) { ev.preventDefault(); openEntry(cur.entry, false) } break
            case ' ': if (cur) { ev.preventDefault(); if (cur.entry.dir) b.toggleDir(cur.entry.path); else b.openFile(cur.entry.path, { preview: true }) } break
            case 'F2': if (cur) { ev.preventDefault(); b.setRenaming(cur.entry.path) } break
            case 'Delete': if (cur) { ev.preventDefault(); b.deleteEntry(cur.entry.path) } break
            case 'Backspace': if (cur && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); b.deleteEntry(cur.entry.path) } break
        }
    }

    const dragOver = (dir: string) => (ev: any) => {
        if (!Array.from(ev.dataTransfer?.types || []).includes(VFS_PATH_TYPE)) return
        ev.preventDefault()
        ev.stopPropagation()
        ev.dataTransfer.dropEffect = 'move'
        if (dropDir !== dir) setDropDir(dir)
    }
    const drop = (dir: string) => (ev: any) => {
        const src = ev.dataTransfer?.getData(VFS_PATH_TYPE)
        setDropDir(null)
        if (!src) return
        ev.preventDefault()
        ev.stopPropagation()
        b.moveEntry(src, dir)
    }

    return (
        <div className={`np-tree${dropDir === ws ? ' drop-root' : ''}`} ref={treeRef} tabIndex={0} role="tree" aria-label={`Files in ${baseName(ws)}`}
            onKeyDown={onKeyDown}
            onDragOver={dragOver(ws)} onDragLeave={e => { if (e.currentTarget === e.target) setDropDir(null) }} onDrop={drop(ws)}
            onContextMenu={e => { if (e.target === e.currentTarget) { e.preventDefault(); b.folderMenu(e) } }}
            style={dropDir === ws ? { boxShadow: 'inset 0 0 0 1px var(--np-accent)' } : undefined}>
            {!entries.length && !b.creating && <div className="np-empty">This folder is empty.</div>}
            {rows.map(r => {
                if (r.kind === 'create') {
                    return <InlineInput key={`create:${r.parent}`} initial="" depth={r.depth} isDir={r.dir} name={r.dir ? 'folder' : ''} mode={b.mode}
                        onCommit={v => b.createEntry(r.parent, r.dir ? 'folder' : 'file', v)} onCancel={() => b.setCreating(null)} />
                }
                const { entry: e, depth } = r
                if (b.renaming === e.path) {
                    return <InlineInput key={`rename:${e.path}`} initial={e.name} depth={depth} isDir={e.dir} name={e.name} mode={b.mode}
                        onCommit={v => b.renameEntry(e.path, v)} onCancel={() => b.setRenaming(null)} />
                }
                const open = e.dir && b.expanded.has(e.path)
                const tab = b.tabs.find(t => t.path === e.path)
                const cls = ['np-row']
                if (b.selected === e.path) cls.push('selected')
                if (!e.dir && e.path === b.activePath) cls.push('active')
                if (dropDir === e.path) cls.push('drop')
                return (
                    <div key={e.path} className={cls.join(' ')} role="treeitem" aria-level={depth + 1} aria-selected={b.selected === e.path}
                        aria-expanded={e.dir ? open : undefined} data-path={e.path} title={tildify(e.path)}
                        style={{ paddingLeft: 8 + depth * INDENT }} draggable
                        onDragStart={ev => {
                            ev.dataTransfer.setData(VFS_PATH_TYPE, e.path)
                            ev.dataTransfer.setData('text/plain', e.path)
                            ev.dataTransfer.effectAllowed = 'copyMove'
                        }}
                        onDragOver={e.dir ? dragOver(e.path) : dragOver(dirName(e.path))}
                        onDrop={e.dir ? drop(e.path) : drop(dirName(e.path))}
                        onClick={() => { b.setSelected(e.path); treeRef.current?.focus({ preventScroll: true }); openEntry(e, true) }}
                        onDoubleClick={() => { if (!e.dir) b.openFile(e.path, { preview: false, focus: true }) }}
                        onContextMenu={ev => { ev.preventDefault(); ev.stopPropagation(); b.setSelected(e.path); b.fileMenu(ev, e.path, e.dir) }}>
                        {Array.from({ length: depth }, (_, i) => <span key={i} className="np-guide" style={{ left: 8 + i * INDENT + 7 }} />)}
                        <Icon name={e.dir ? (open ? 'expand_more' : 'chevron_right') : 'chevron_right'} className={`np-chev${e.dir ? '' : ' none'}`} />
                        <NameIcon name={e.name} dir={e.dir} open={open} mode={b.mode} />
                        <span className="np-row-name">{e.name}</span>
                        {tab?.dirty && <span className="np-row-dirty" title="Unsaved changes" />}
                    </div>
                )
            })}
        </div>
    )
}

const NoFolder = ({ b }: { b: Bench }) => (
    <div className="np-empty">
        <p>You have not yet opened a folder.</p>
        <button type="button" className="np-btn primary block" onClick={b.openFolderDialog} data-action="open-folder">
            <Icon name="folder_open" />Open Folder
        </button>
        {b.activePath && (
            <p style={{ marginTop: 10 }}>
                <button type="button" className="np-link" onClick={() => b.openFolder(dirName(b.activePath!))}>Open containing folder</button>
                {' '}of the current file.
            </p>
        )}
        {b.recentFolders.length > 0 && (
            <>
                <p style={{ margin: '14px 0 2px' }}>Recent</p>
                <div className="np-recent">
                    {b.recentFolders.slice(0, 8).map(p => (
                        <div key={p} className="np-row" role="button" tabIndex={0} title={p} data-recent={p}
                            onClick={() => b.openFolder(p)} onKeyDown={e => { if (e.key === 'Enter') b.openFolder(p) }}>
                            <NameIcon name={p} dir mode={b.mode} />
                            <span className="np-row-name">{baseName(p)}</span>
                            <span className="np-row-desc">{tildify(dirName(p))}</span>
                        </div>
                    ))}
                </div>
            </>
        )}
        {!b.recentFolders.length && (
            <p style={{ marginTop: 10 }}>
                <button type="button" className="np-link" onClick={() => b.openFolder(HOME)}>Open your home folder</button>
            </p>
        )}
    </div>
)

export const ExplorerView = ({ b }: { b: Bench }) => {
    const dirtyCount = b.tabs.filter(t => t.dirty).length
    const s = b.sections
    return (
        <>
            <div className="np-side-title">
                <span>Explorer</span>
                <span className="np-spacer" />
                <IconButton icon="more_horiz" label="Views and More Actions…" onClick={b.sideMenu} />
            </div>
            <div className="np-side-scroll">
                <Section name={`Open Editors${dirtyCount ? ` · ${dirtyCount} unsaved` : ''}`} label="Open Editors" open={s.editors}
                    onToggle={() => b.setSections({ ...s, editors: !s.editors })}
                    actions={<>
                        <IconButton icon="note_add" label="New Untitled File" onClick={b.newUntitled} />
                        <IconButton icon="save" label="Save All" onClick={b.saveAll} disabled={!dirtyCount} />
                        <IconButton icon="close_small" label="Close All Editors" onClick={b.closeAll} disabled={!b.tabs.length} />
                    </>}>
                    <OpenEditors b={b} />
                </Section>
                {b.ws ? (
                    <Section name={baseName(b.ws)} label={`Folder ${baseName(b.ws)}`} open={s.folder} grow
                        onToggle={() => b.setSections({ ...s, folder: !s.folder })}
                        actions={<>
                            <IconButton icon="note_add" label="New File…" action="new-file" onClick={() => b.setCreating({ parent: creationParent(b), kind: 'file' })} />
                            <IconButton icon="create_new_folder" label="New Folder…" action="new-folder" onClick={() => b.setCreating({ parent: creationParent(b), kind: 'folder' })} />
                            <IconButton icon="refresh" label="Refresh Explorer" onClick={b.refreshTree} />
                            <IconButton icon="unfold_less" label="Collapse Folders in Explorer" onClick={b.collapseAll} />
                        </>}>
                        <FolderTree b={b} />
                    </Section>
                ) : (
                    <Section name="No Folder Opened" open={s.folder} grow onToggle={() => b.setSections({ ...s, folder: !s.folder })}>
                        <NoFolder b={b} />
                    </Section>
                )}
            </div>
        </>
    )
}

/** Where New File / New Folder go: the selected folder, the selected file's folder, or the root. */
const creationParent = (b: Bench): string => {
    const ws = b.ws!
    const sel = b.selected
    if (!sel || !isInside(ws, sel)) return ws
    const entry = b.listDir(dirName(sel)).find(e => e.path === sel)
    const parent = entry?.dir ? sel : dirName(sel)
    if (parent !== ws) b.toggleDir(parent, true)
    return parent
}
