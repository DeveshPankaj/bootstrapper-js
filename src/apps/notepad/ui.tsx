// Small shared pieces: icons, file-type icons, the confirm dialog. Save As and Open Folder use
// the system file dialog (platform.host.showFileDialog).
import React from 'react'
import { FileIcon, fileIcon } from './model'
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
export type DialogSpec = { kind: 'confirm'; title: string; body?: string; buttons: DialogButton[]; resolve: (id: string | null) => void }

const useEscape = (ref: { current: HTMLElement | null }, onCancel: () => void) => {
    React.useEffect(() => {
        const doc = ref.current?.ownerDocument
        if (!doc) return
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onCancel() } }
        doc.addEventListener('keydown', onKey, true)
        return () => doc.removeEventListener('keydown', onKey, true)
    }, [onCancel])
}

export const DialogView = ({ spec, onDone }: { spec: DialogSpec; onDone: () => void }) => {
    const ref = React.useRef<HTMLDivElement>(null)
    const cancel = React.useCallback(() => { spec.resolve(null); onDone() }, [spec])
    useEscape(ref, cancel)
    const finish = (value: string) => { (spec.resolve as (v: string) => void)(value); onDone() }

    return (
        <div className="np-overlay" ref={ref} onMouseDown={e => { if (e.target === e.currentTarget) cancel() }}>
            <div className="np-dialog" role="dialog" aria-modal="true" aria-label={spec.title}>
                <h2>{spec.title}</h2>
                {spec.body && <p>{spec.body}</p>}
                <div className="np-dialog-actions">
                    {spec.buttons.map((b, i) => (
                        <button key={b.id} type="button" className={`np-btn${b.primary ? ' primary' : ''}`} autoFocus={i === 0} onClick={() => finish(b.id)} data-button={b.id}>{b.label}</button>
                    ))}
                </div>
            </div>
        </div>
    )
}
