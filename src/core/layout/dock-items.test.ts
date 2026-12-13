import { describe, expect, it } from 'vitest'
import { DEFAULT_DOCK_PINNED, defaultDockLabel, dockItemKind, fileIconFor, parseDockEntries } from './dock-items'

describe('dockItemKind', () => {
    it('tells the item kinds apart', () => {
        expect(dockItemKind({ type: 'divider' })).toBe('divider')
        expect(dockItemKind({ command: 'ui.terminal', window: true })).toBe('app')
        expect(dockItemKind({ open: '/home/user1/notes.md' })).toBe('file')
        expect(dockItemKind({ cmd: "service('root', 'exec')('/usr/bin/fullscreen.js')" })).toBe('command')
        expect(dockItemKind({ command: 'set-layout', args: ['default'] })).toBe('command')
    })

    it('rejects what is not an item', () => {
        expect(dockItemKind({})).toBeNull()
        expect(dockItemKind({ open: 'https://example.com' })).toBeNull()
        expect(dockItemKind({ open: 'relative/path' })).toBeNull()
        expect(dockItemKind({ cmd: '   ' })).toBeNull()
        expect(dockItemKind({ command: '' , window: true })).toBeNull()
    })
})

describe('parseDockEntries', () => {
    it('reads the default dock (bare command names are apps)', () => {
        const entries = parseDockEntries({ pinned: [...DEFAULT_DOCK_PINNED] })
        expect(entries.map(e => e.kind)).toEqual(DEFAULT_DOCK_PINNED.map(() => 'app'))
        expect(entries.map(e => e.command)).toEqual([...DEFAULT_DOCK_PINNED])
        expect(entries.map(e => e.id)).toEqual(DEFAULT_DOCK_PINNED.map((_, i) => `item-${i}`))
    })

    it('keeps each kind\'s own fields only', () => {
        const [app, file, script, call, divider] = parseDockEntries({ pinned: [
            { id: 'term', command: 'ui.terminal', window: true, args: ['/tmp'], title: '  Shell  ', icon: 'terminal', open: '/x' },
            { id: 'notes', open: '/home/user1/notes.md', args: ['ignored'], cmd: 'ignored' },
            { id: 'full', cmd: "service('root', 'exec')($args[0])", args: ['/usr/bin/fullscreen.js'], command: 'ignored' },
            { id: 'layout', command: 'set-layout', args: ['default'] },
            { id: 'sep', type: 'divider', title: 'x', args: [1] },
        ] })
        expect(app).toEqual({ id: 'term', kind: 'app', command: 'ui.terminal', args: ['/tmp'], title: 'Shell', icon: 'terminal' })
        expect(file).toEqual({ id: 'notes', kind: 'file', open: '/home/user1/notes.md' })
        expect(script).toEqual({ id: 'full', kind: 'command', cmd: "service('root', 'exec')($args[0])", args: ['/usr/bin/fullscreen.js'] })
        expect(call).toEqual({ id: 'layout', kind: 'command', command: 'set-layout', args: ['default'] })
        expect(divider).toEqual({ id: 'sep', kind: 'divider', title: 'x' })
    })

    it('gives every entry a unique, plain id', () => {
        const ids = parseDockEntries({ pinned: [
            { id: 'a', command: 'x', window: true },
            { id: 'a', command: 'y', window: true },
            { id: '../../etc', command: 'z', window: true },
            { id: 'item-4', command: 'w', window: true },
            { command: 'v', window: true },
        ] }).map(e => e.id)
        expect(ids).toEqual(['a', 'item-1', 'item-2', 'item-4'])
        expect(new Set(ids).size).toBe(ids.length)
    })

    it('drops what is not an item and survives a broken file', () => {
        expect(parseDockEntries(null)).toEqual([])
        expect(parseDockEntries({})).toEqual([])
        expect(parseDockEntries({ pinned: 'ui.terminal' })).toEqual([])
        expect(parseDockEntries({ pinned: [42, null, [], { open: 'nope' }, 'ui.terminal'] }).map(e => e.command)).toEqual(['ui.terminal'])
    })

    it('caps titles and arguments', () => {
        const [entry] = parseDockEntries({ pinned: [{ command: 'x', window: true, title: 't'.repeat(500), args: Array.from({ length: 40 }, (_, i) => i) }] })
        expect(entry.title).toHaveLength(120)
        expect(entry.args).toHaveLength(16)
    })
})

describe('labels and icons', () => {
    it('labels an entry without its own title', () => {
        expect(defaultDockLabel({ id: 'a', kind: 'app', command: 'ui.terminal' }, 'Terminal')).toBe('Terminal')
        expect(defaultDockLabel({ id: 'a', kind: 'app', command: 'ui.terminal' })).toBe('ui.terminal')
        expect(defaultDockLabel({ id: 'f', kind: 'file', open: '/home/user1/notes.md' })).toBe('notes.md')
        expect(defaultDockLabel({ id: 'd', kind: 'file', open: '/home/user1/projects/' })).toBe('projects')
        expect(defaultDockLabel({ id: 'c', kind: 'command', cmd: 'x' })).toBe('Command')
        expect(defaultDockLabel({ id: 'c', kind: 'command', command: 'set-layout' })).toBe('set-layout')
        expect(defaultDockLabel({ id: 's', kind: 'divider' })).toBe('')
        expect(defaultDockLabel({ id: 'f', kind: 'file', open: '/a', title: 'Mine' })).toBe('Mine')
    })

    it('picks a file icon by type', () => {
        expect(fileIconFor('/home/user1', true)).toBe('folder')
        expect(fileIconFor('/a/b.PNG', false)).toBe('image')
        expect(fileIconFor('/a/b.mp3', false)).toBe('music_note')
        expect(fileIconFor('/a/b.md', false)).toBe('article')
        expect(fileIconFor('/a/b.csv', false)).toBe('table_chart')
        expect(fileIconFor('/a/b', false)).toBe('description')
    })
})
