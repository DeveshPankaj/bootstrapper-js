// Quick Open (⌘P: files; ">" commands; ":" go to line) and quick picks (language mode,
// line endings, indentation, recent folders), drawn as a VS Code–style palette.
import { React } from './react'
import { Kbd, NameIcon, Icon } from './ui'
import { baseName, dirName, fuzzyMatch, relativeTo } from './model'
import type { Appearance } from '@shared/index'

export type PaletteItem = {
    id: string
    label: string
    desc?: string
    icon?: string
    fileIcon?: string
    keys?: string[]
    run: () => void
}
export type PaletteSpec =
    | { kind: 'quick'; initial: string }
    | { kind: 'pick'; placeholder: string; items: PaletteItem[]; activeId?: string }

export type PaletteProps = {
    spec: PaletteSpec
    mode: Appearance
    ws: string | null
    recent: string[]
    files: () => string[]
    commands: () => PaletteItem[]
    openFile: (path: string, line?: number, col?: number) => void
    line: { current: number; count: number } | null
    gotoLine: (line: number, col?: number) => void
    onClose: () => void
}

type Shown = PaletteItem & { hits?: number[]; sep?: string }

const Label = ({ text, hits }: { text: string; hits?: number[] }) => {
    if (!hits || !hits.length) return <span className="np-pal-label">{text}</span>
    const set = new Set(hits)
    const parts: any[] = []
    let run = '', marked = false
    const flush = (k: number) => { if (run) parts.push(marked ? <mark key={k}>{run}</mark> : run); run = '' }
    for (let i = 0; i < text.length; i++) {
        const m = set.has(i)
        if (m !== marked) { flush(i); marked = m }
        run += text[i]
    }
    flush(text.length)
    return <span className="np-pal-label">{parts}</span>
}

const fuzzyRank = (q: string, items: PaletteItem[]): Shown[] =>
    items
        .map(it => ({ it, m: fuzzyMatch(q, it.label, `${it.desc || ''} ${it.label}`) }))
        .filter(x => x.m)
        .sort((a, b) => b.m!.score - a.m!.score)
        .map(x => ({ ...x.it, hits: x.m!.nameHits }))

export const Palette = (p: PaletteProps) => {
    const { spec } = p
    const [value, setValue] = React.useState(spec.kind === 'quick' ? spec.initial : '')
    const [index, setIndex] = React.useState(0)
    const inputRef = React.useRef<HTMLInputElement>(null)
    const listRef = React.useRef<HTMLDivElement>(null)
    const filesRef = React.useRef<string[] | null>(null)
    const commandsRef = React.useRef<PaletteItem[] | null>(null)

    React.useEffect(() => {
        const input = inputRef.current
        if (!input) return
        input.focus()
        input.setSelectionRange(input.value.length, input.value.length)
    }, [])

    const mode = spec.kind === 'pick' ? 'pick' : value.startsWith('>') ? 'commands' : value.startsWith(':') ? 'line' : 'files'
    let items: Shown[] = []
    let hint: string | null = null

    if (spec.kind === 'pick') {
        items = value.trim() ? fuzzyRank(value, spec.items) : spec.items
    } else if (mode === 'commands') {
        commandsRef.current = commandsRef.current || p.commands()
        const q = value.slice(1).trim()
        items = q ? fuzzyRank(q, commandsRef.current) : commandsRef.current
        if (!items.length) hint = 'No matching commands'
    } else if (mode === 'line') {
        const m = value.slice(1).trim().match(/^(\d+)(?:[:,](\d+))?$/)
        if (!p.line) hint = 'Open a text editor first to go to a line.'
        else if (!m) hint = `Current line: ${p.line.current}. Type a line number between 1 and ${p.line.count} to go to.`
        else {
            const line = Math.max(1, Math.min(p.line.count, Number(m[1])))
            const col = m[2] ? Number(m[2]) : undefined
            items = [{ id: 'goto', label: col ? `Go to line ${line}, character ${col}` : `Go to line ${line}`, icon: 'east', run: () => p.gotoLine(line, col) }]
        }
    } else {
        const raw = value.trim()
        const lm = raw.match(/^(.*?)(?::(\d+)(?::(\d+))?)?$/)!
        const q = lm[1]
        const line = lm[2] ? Number(lm[2]) : undefined
        const col = lm[3] ? Number(lm[3]) : undefined
        const toItem = (path: string, sep?: string): Shown => ({
            id: path, label: baseName(path), desc: relativeTo(p.ws, dirName(path)) || undefined, fileIcon: path, sep,
            run: () => p.openFile(path, line, col),
        })
        if (!q) {
            items = p.recent.map((path, i) => toItem(path, i === 0 ? 'recently opened' : undefined))
            if (!items.length) hint = p.ws ? 'Type to search for files by name.' : 'Open a folder to search its files, or type > for commands.'
        } else {
            filesRef.current = filesRef.current || p.files()
            const recentSet = new Set(p.recent)
            const all = [...p.recent, ...filesRef.current.filter(f => !recentSet.has(f))]
            items = all
                .map(path => ({ path, m: fuzzyMatch(q, baseName(path), p.ws ? relativeTo(p.ws, path) : path) }))
                .filter(x => x.m)
                .sort((a, b) => (b.m!.score + (recentSet.has(b.path) ? 5 : 0)) - (a.m!.score + (recentSet.has(a.path) ? 5 : 0)))
                .slice(0, 80)
                .map(x => ({ ...toItem(x.path), hits: x.m!.nameHits }))
            if (!items.length) hint = 'No matching files'
        }
    }

    React.useEffect(() => {
        if (spec.kind === 'pick' && spec.activeId && !value) {
            const i = spec.items.findIndex(it => it.id === spec.activeId)
            setIndex(i >= 0 ? i : 0)
        } else setIndex(0)
    }, [value])
    React.useEffect(() => {
        const el = listRef.current?.querySelector('.np-pal-row.on') as HTMLElement | null
        el?.scrollIntoView({ block: 'nearest' })
    }, [index, items.length])

    const choose = (it: Shown | undefined) => {
        if (!it) return
        p.onClose()
        it.run()
    }
    const onKeyDown = (e: any) => {
        e.stopPropagation()
        const n = items.length
        if (e.key === 'Escape') { e.preventDefault(); p.onClose() }
        else if (e.key === 'ArrowDown') { e.preventDefault(); if (n) setIndex((index + 1) % n) }
        else if (e.key === 'ArrowUp') { e.preventDefault(); if (n) setIndex((index - 1 + n) % n) }
        else if (e.key === 'PageDown') { e.preventDefault(); if (n) setIndex(Math.min(n - 1, index + 10)) }
        else if (e.key === 'PageUp') { e.preventDefault(); if (n) setIndex(Math.max(0, index - 10)) }
        else if (e.key === 'Enter') { e.preventDefault(); choose(items[index]) }
    }
    const placeholder = spec.kind === 'pick' ? spec.placeholder
        : mode === 'files' ? 'Search files by name (append :line to go to a line, > for commands)' : ''

    return (
        <>
            <div className="np-palette-shade" onMouseDown={p.onClose} />
            <div className="np-palette" role="dialog" aria-label={spec.kind === 'pick' ? spec.placeholder : 'Quick Open'}>
                <input ref={inputRef} value={value} placeholder={placeholder} spellCheck={false} aria-label={placeholder || 'Command'}
                    role="combobox" aria-expanded="true" aria-controls="np-palette-list" data-testid="np-palette-input"
                    onChange={e => setValue(e.target.value)} onKeyDown={onKeyDown} />
                <div className="np-palette-list" id="np-palette-list" ref={listRef} role="listbox">
                    {hint && <div className="np-pal-hint">{hint}</div>}
                    {items.map((it, i) => (
                        <React.Fragment key={it.id}>
                            {it.sep && <div className="np-pal-sep">{it.sep}</div>}
                            <div className={`np-pal-row${i === index ? ' on' : ''}`} role="option" aria-selected={i === index} data-id={it.id}
                                onMouseMove={() => { if (i !== index) setIndex(i) }} onMouseDown={e => e.preventDefault()} onClick={() => choose(it)}>
                                {it.fileIcon ? <NameIcon name={it.fileIcon} mode={p.mode} /> : it.icon ? <Icon name={it.icon} /> : null}
                                <Label text={it.label} hits={it.hits} />
                                {it.desc && <span className="np-pal-desc">{it.desc}</span>}
                                {it.keys && <span className="np-pal-keys"><Kbd keys={it.keys} /></span>}
                            </div>
                        </React.Fragment>
                    ))}
                </div>
            </div>
        </>
    )
}
