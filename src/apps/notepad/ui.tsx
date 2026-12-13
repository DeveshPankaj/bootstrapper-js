// Small shared pieces: icons, file-type icons, dialogs (confirm, folder picker, save as).
import { React } from './react'
import { FileIcon, HOME, baseName, dirName, fileIcon, isValidName, joinPath, tildify } from './model'
import { listFolder } from './vfs'
import type { Appearance } from '@shared/index'

export const Icon = ({ name, className = '' }: { name: string; className?: string }) =>
    <span className={`ms ${className}`} aria-hidden="true">{name}</span>

export const FileIconView = ({ icon, mode }: { icon: FileIcon; mode: Appearance }) => {
    const color = mode === 'light' ? icon.light : icon.dark
    return (
        <span className="np-ficon" style={{ color }} title={icon.label} aria-hidden="true">
            {icon.glyph
                ? <span className="ms">{icon.glyph}</span>
                : <span className={`np-ficon-text${(icon.text || '').length > 2 ? ' long' : ''}`}>{icon.text}</span>}
        </span>
    )
}
export const NameIcon = ({ name, dir = false, open = false, mode }: { name: string; dir?: boolean; open?: boolean; mode: Appearance }) =>
    <FileIconView icon={fileIcon(name, dir, open)} mode={mode} />

export const IconButton = ({ icon, label, onClick, disabled, action }: { icon: string; label: string; onClick: (e: any) => void; disabled?: boolean; action?: string }) => (
    <button type="button" className="np-icon-btn" title={label} aria-label={label} onClick={onClick} disabled={disabled} data-action={action}>
        <Icon name={icon} />
    </button>
)

export const Kbd = ({ keys }: { keys: string[] }) => <>{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</>

// ── Dialogs ──────────────────────────────────────────────────────────────────
export type DialogButton = { id: string; label: string; primary?: boolean }
export type DialogSpec =
    | { kind: 'confirm'; title: string; body?: string; buttons: DialogButton[]; resolve: (id: string | null) => void }
    | { kind: 'folder'; title: string; start: string; confirmLabel: string; resolve: (path: string | null) => void }
    | { kind: 'save'; title: string; start: string; name: string; resolve: (path: string | null) => void }

const useEscape = (ref: { current: HTMLElement | null }, onCancel: () => void) => {
    React.useEffect(() => {
        const doc = ref.current?.ownerDocument
        if (!doc) return
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onCancel() } }
        doc.addEventListener('keydown', onKey, true)
        return () => doc.removeEventListener('keydown', onKey, true)
    }, [onCancel])
}

export const DialogView = ({ spec, fs, mode, onDone }: { spec: DialogSpec; fs: any; mode: Appearance; onDone: () => void }) => {
    const ref = React.useRef<HTMLDivElement>(null)
    const cancel = React.useCallback(() => { spec.resolve(null); onDone() }, [spec])
    useEscape(ref, cancel)
    const finish = (value: string) => { (spec.resolve as (v: string) => void)(value); onDone() }

    let content: any
    if (spec.kind === 'confirm') {
        content = (
            <>
                <h2>{spec.title}</h2>
                {spec.body && <p>{spec.body}</p>}
                <div className="np-dialog-actions">
                    {spec.buttons.map((b, i) => (
                        <button key={b.id} type="button" className={`np-btn${b.primary ? ' primary' : ''}`} autoFocus={i === 0} onClick={() => finish(b.id)} data-button={b.id}>{b.label}</button>
                    ))}
                </div>
            </>
        )
    } else {
        content = <FolderPicker spec={spec} fs={fs} mode={mode} onPick={finish} onCancel={cancel} />
    }
    return (
        <div className="np-overlay" ref={ref} onMouseDown={e => { if (e.target === e.currentTarget) cancel() }}>
            <div className={`np-dialog${spec.kind === 'confirm' ? '' : ' wide'}`} role="dialog" aria-modal="true" aria-label={spec.title}>
                {content}
            </div>
        </div>
    )
}

const FolderPicker = ({ spec, fs, mode, onPick, onCancel }: {
    spec: Extract<DialogSpec, { kind: 'folder' | 'save' }>; fs: any; mode: Appearance; onPick: (path: string) => void; onCancel: () => void
}) => {
    const isDir = (p: string) => { try { return fs.statSync(p).isDirectory() } catch (_) { return false } }
    const [dir, setDir] = React.useState(() => (isDir(spec.start) ? spec.start : HOME))
    const [name, setName] = React.useState(spec.kind === 'save' ? spec.name : '')
    const nameRef = React.useRef<HTMLInputElement>(null)
    const listRef = React.useRef<HTMLDivElement>(null)
    const entries = listFolder(fs, dir)?.slice(0, 1000) || null
    React.useEffect(() => {
        listRef.current?.scrollTo?.(0, 0)
        if (spec.kind === 'save') {
            const input = nameRef.current
            if (input && input.ownerDocument.activeElement !== input) {
                input.focus()
                const dot = input.value.lastIndexOf('.')
                input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
            }
        }
    }, [dir])
    const valid = spec.kind === 'folder' || isValidName(name.trim())
    const submit = () => {
        if (!valid) return
        onPick(spec.kind === 'folder' ? dir : joinPath(dir, name.trim()))
    }
    return (
        <>
            <h2>{spec.title}</h2>
            <div className="np-picker-bar">
                <IconButton icon="arrow_upward" label="Enclosing Folder" disabled={dir === '/'} onClick={() => setDir(dirName(dir))} />
                <IconButton icon="home" label="Home" onClick={() => setDir(HOME)} />
                <div className="np-picker-path" title={dir}>{tildify(dir)}</div>
            </div>
            <div className="np-picker-list" ref={listRef} role="listbox" aria-label={`Contents of ${tildify(dir)}`}>
                {!entries && <div className="np-empty">This folder can't be read.</div>}
                {entries && !entries.length && <div className="np-empty">Empty folder</div>}
                {(entries || []).map(e => (
                    <div key={e.path} role="option" aria-selected="false" className={`np-row${e.dir ? '' : ' file'}`} data-path={e.path}
                        onClick={() => { if (e.dir) setDir(e.path); else if (spec.kind === 'save') setName(e.name) }}
                        onDoubleClick={() => { if (e.dir) setDir(e.path) }}>
                        <NameIcon name={e.name} dir={e.dir} mode={mode} />
                        <span className="np-row-name">{e.name}</span>
                        {e.dir && <Icon name="chevron_right" className="np-chev" />}
                    </div>
                ))}
            </div>
            {spec.kind === 'save' && (
                <div className="np-name-field">
                    <label htmlFor="np-save-name">Name</label>
                    <input id="np-save-name" ref={nameRef} value={name} spellCheck={false} onChange={e => setName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit() } }} data-testid="np-save-name" />
                </div>
            )}
            <div className="np-dialog-actions">
                <button type="button" className="np-btn" onClick={onCancel}>Cancel</button>
                <button type="button" className="np-btn primary" disabled={!valid || !entries} onClick={submit} data-button="ok">
                    {spec.kind === 'folder' ? `${spec.confirmLabel} “${baseName(dir)}”` : 'Save'}
                </button>
            </div>
        </>
    )
}
