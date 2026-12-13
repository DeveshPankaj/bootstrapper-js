// Dock items: /etc/taskbar.json { "pinned": [...] }, built in Settings › Dock.
//
// The items use the desktop context menu's format (/etc/contextmenu.json), so
// the two editors agree on what an item is:
//   "ui.terminal"                                  an app (a bare command name)
//   { command, window: true, args?, title?, icon? } an app
//   { open: "/path", title?, icon? }               a file or folder, opened like a double-click
//   { cmd, args?, title?, icon? }                  DSL; values only through $args (audit KRN-3)
//   { command, args?, title?, icon? }              a command called without a window
//   { type: "divider" }
// Docks are opaque frames: they get plain data (id, kind, label, icon, and the
// command name of an app, to match its windows) and ask the layout to run an
// item by its id. The layout looks the item up in this file again, so a dock
// can only run what the user put in the dock (audit WIN-7).

export type DockItemKind = 'app' | 'file' | 'command' | 'divider'

export type DockEntry = {
    id: string
    kind: DockItemKind
    title?: string
    icon?: string
    command?: string
    args?: unknown[]
    open?: string
    cmd?: string
}

export const DOCK_ITEMS_PATH = '/etc/taskbar.json'
export const DEFAULT_DOCK_PINNED: readonly string[] = Object.freeze([
    'ui.app-drawer', 'explorer', 'ui.notepad', 'ui.terminal', 'ui.pkg-manager', 'ui.settings',
])

const ITEM_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/

export const dockItemKind = (item: Record<string, unknown>): DockItemKind | null => {
    if (item.type === 'divider') return 'divider'
    if (typeof item.command === 'string' && item.command && item.window) return 'app'
    if (typeof item.open === 'string') return item.open.startsWith('/') ? 'file' : null
    if (typeof item.cmd === 'string' && item.cmd.trim()) return 'command'
    if (typeof item.command === 'string' && item.command) return 'command'
    return null
}

/**
 * The entries of a parsed /etc/taskbar.json: anything that isn't an item is
 * dropped. Each gets an id that is unique in the list: its own `id` when that
 * is a plain token, otherwise `item-<index>`.
 */
export const parseDockEntries = (file: unknown): DockEntry[] => {
    const pinned = file && typeof file === 'object' && Array.isArray((file as { pinned?: unknown }).pinned)
        ? (file as { pinned: unknown[] }).pinned
        : []
    const seen = new Set<string>()
    const out: DockEntry[] = []
    pinned.forEach((raw, index) => {
        const item = typeof raw === 'string' ? { command: raw, window: true } : raw
        if (!item || typeof item !== 'object' || Array.isArray(item)) return
        const rec = item as Record<string, unknown>
        const kind = dockItemKind(rec)
        if (!kind) return
        let id = typeof rec.id === 'string' && ITEM_ID_RE.test(rec.id) ? rec.id : `item-${index}`
        if (seen.has(id)) id = `item-${index}`
        if (seen.has(id)) return
        seen.add(id)
        const entry: DockEntry = { id, kind }
        if (typeof rec.title === 'string' && rec.title.trim()) entry.title = rec.title.trim().slice(0, 120)
        if (typeof rec.icon === 'string' && rec.icon) entry.icon = rec.icon
        if (kind === 'app' || (kind === 'command' && typeof rec.cmd !== 'string')) entry.command = String(rec.command)
        if (kind === 'file') entry.open = String(rec.open)
        if (kind === 'command' && typeof rec.cmd === 'string') entry.cmd = rec.cmd
        if (Array.isArray(rec.args) && kind !== 'divider' && kind !== 'file') entry.args = rec.args.slice(0, 16)
        out.push(entry)
    })
    return out
}

const baseName = (path: string): string => path.split('/').filter(Boolean).pop() || path

/** A Material Symbols name for a file item without its own icon. */
export const fileIconFor = (path: string, isDirectory: boolean): string => {
    if (isDirectory) return 'folder'
    const ext = (/\.([a-z0-9]+)$/i.exec(path) || [])[1]?.toLowerCase() ?? ''
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp'].includes(ext)) return 'image'
    if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'music_note'
    if (['mp4', 'webm', 'mov'].includes(ext)) return 'movie'
    if (ext === 'html' || ext === 'htm') return 'web'
    if (ext === 'md') return 'article'
    if (ext === 'js' || ext === 'run') return 'code'
    if (ext === 'csv' || ext === 'tsv') return 'table_chart'
    return 'description'
}

/** What a dock shows for an entry without its own title. */
export const defaultDockLabel = (entry: DockEntry, appTitle?: unknown): string => {
    if (entry.title) return entry.title
    if (entry.kind === 'app') return typeof appTitle === 'string' && appTitle ? appTitle : String(entry.command)
    if (entry.kind === 'file') return baseName(String(entry.open))
    if (entry.kind === 'command') return entry.command || 'Command'
    return ''
}
