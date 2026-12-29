import { describe, expect, it } from 'vitest'
import { pathPolicy } from '../kernel/path-policy'
import { checkInput, DEFAULT_SETTINGS, diffLines, exposedName, findApps, mustAsk, plain, planTool, readSettings, TOOLS, type AgentSettings, type Env } from './agent-tools'

// A small file system in memory, with the calls the tools use.
function memFs(files: Record<string, string | Uint8Array>) {
    const f = new Map<string, Buffer>(), d = new Set<string>(['/'])
    const parents = (p: string) => { let cur = ''; for (const s of p.split('/').slice(1, -1)) { cur += `/${s}`; d.add(cur) } }
    const fail = (code: string, p: string) => { throw Object.assign(new Error(`${code}: ${p}`), { code }) }
    const fs = {
        slow: new Map<string, number>(), // path → how many reads fail with EAGAIN first
        existsSync: (p: string) => f.has(p) || d.has(p),
        statSync: (p: string) => { if (!fs.existsSync(p)) fail('ENOENT', p); return { isDirectory: () => d.has(p), size: f.get(p)?.length ?? 0, mtime: new Date(2026, 0, 2, 3, 4) } },
        readdirSync: (p: string) => { if (!d.has(p)) fail('ENOENT', p); const base = p === '/' ? '/' : `${p}/`; return [...new Set([...f.keys(), ...d].filter((x) => x.startsWith(base) && x !== p).map((x) => x.slice(base.length).split('/')[0]))] },
        readFileSync: (p: string) => { const left = fs.slow.get(p) || 0; if (left) { fs.slow.set(p, left - 1); fail('EAGAIN', p) } if (!f.has(p)) fail('ENOENT', p); return f.get(p)! },
        writeFileSync: (p: string, v: string) => { if (!d.has(p.slice(0, p.lastIndexOf('/')) || '/')) fail('ENOENT', p); f.set(p, Buffer.from(v)) },
        mkdirSync: (p: string) => { if (!d.has(p.slice(0, p.lastIndexOf('/')) || '/')) fail('ENOENT', p); d.add(p) },
        unlinkSync: (p: string) => { if (!f.delete(p)) fail('ENOENT', p) },
        rmdirSync: (p: string) => { if (fs.readdirSync(p).length) fail('ENOTEMPTY', p); d.delete(p) },
        renameSync: (a: string, b: string) => { for (const k of [...f.keys()]) if (k === a || k.startsWith(`${a}/`)) { f.set(b + k.slice(a.length), f.get(k)!); f.delete(k) } for (const k of [...d]) if (k === a || k.startsWith(`${a}/`)) { d.add(b + k.slice(a.length)); d.delete(k) } },
        text: (p: string) => f.get(p)?.toString('utf8'),
    }
    for (const [p, v] of Object.entries(files)) { parents(p); if (p.endsWith('/')) d.add(p.slice(0, -1)); else f.set(p, Buffer.from(v as string)) }
    return fs
}
const FILES = {
    '/home/user1/notes.md': 'one\ntwo\nthree\n', '/home/user1/projects/a/plan.txt': 'Buy TWO apples\nand pears',
    '/home/user1/.local/share/claude/key.json': '{"key":"secret two"}', '/home/user1/pic.png': new Uint8Array([137, 80, 0, 0, 1]),
    '/etc/webmcp.json': '{}', '/bin/ls.run': 'ls', '/tmp/x.txt': 'x', '/mnt/objects/big/video.txt': 'two', '/mnt/ssh/box/etc/two.txt': 'two',
}
function setup(settings: Partial<AgentSettings> = {}) {
    const fs = memFs(FILES), opened: unknown[][] = [], announced: string[] = [], acted: unknown[][] = []
    const env: Env = {
        fs, policy: pathPolicy, settings: { ...DEFAULT_SETTINGS, ...settings }, announce: (p) => { announced.push(p) },
        windows: () => [{ pid: 7, name: 'ui.notepad', title: 'notes.md', active: true, minimized: false }],
        apps: () => [{ command: 'ui.notepad', name: 'Notepad', description: 'Edits text' }, { command: 'ui.terminal', name: 'Terminal' }],
        appearance: () => ({ mode: 'system', appearance: 'dark' }), setAppearance: (m) => m === 'dark', viewerFor: () => 'ui.notepad',
        open: async (...a) => { opened.push(a); return { window: 8 } }, windowAction: (...a) => { acted.push(a); return true }, windowText: () => ({ text: 'x'.repeat(7000) }),
        browser: () => 'ui.web-browser', settingsSections: () => ['04-wallpapers'], findMore: () => 'pkg_manager_find_apps', notify: () => {}, sleep: async () => {},
    }
    const run = async (name: string, input: Record<string, unknown> = {}) => (await planTool(name, input, env)).run() as Promise<any>
    const fails = async (name: string, input: Record<string, unknown>) => { try { const r = await run(name, input); return `no error: ${JSON.stringify(r)}` } catch (e) { return (e as Error).message } }
    return { env, fs, opened, announced, acted, run, fails, plan: (name: string, input: Record<string, unknown> = {}) => planTool(name, input, env) }
}

describe('the definitions', () => {
    it('stay inside the sizes agents read', () => {
        for (const t of TOOLS) {
            expect(t.name).toMatch(/^[a-z][a-z_]{1,29}$/)
            expect(t.description.length, t.name).toBeLessThanOrEqual(500)
            for (const [k, p] of Object.entries(t.inputSchema.properties || {})) expect(p.description!.length, `${t.name}.${k}`).toBeLessThanOrEqual(150)
            expect(t.inputSchema.additionalProperties).toBe(false)
        }
        expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length)
    })
    it('are all carried out by planTool', async () => {
        const { env } = setup()
        for (const t of TOOLS) {
            const input = Object.fromEntries((t.inputSchema.required || []).map((k) => { const p = t.inputSchema.properties![k]; return [k, p.enum ? p.enum[0] : p.type === 'integer' ? 7 : 'zzz'] }))
            const said = await planTool(t.name, input, env).then(() => '', (e) => e.message)
            expect(said).not.toMatch(/There is no tool/)
        }
    })
    it('name app tools after the app', () => {
        expect(exposedName('/(sw)/opt/apps/pkg-manager/main.js', 'find_apps')).toBe('pkg_manager_find_apps')
        expect(exposedName('/opt/apps/nn-builder/main.js', 'train')).toBe('nn_builder_train')
        expect(exposedName('notepad', 'x_y')).toBe('notepad_x_y')
    })
})

describe('input and settings', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' }, n: { type: 'integer', minimum: 1 }, l: { type: 'array', items: { type: 'number' } } }, required: ['a'], additionalProperties: false }
    it('is checked against the schema', () => {
        expect(checkInput(schema, { a: 'x', n: 2, l: [1, 2.5] })).toBeNull()
        for (const bad of [null, [], 'x', {}, { a: 1 }, { a: 'x', n: 0 }, { a: 'x', n: 1.5 }, { a: 'x', l: ['1'] }, { a: 'x', extra: 1 }, { a: 'x', __proto__x: 1 }]) expect(checkInput(schema, bad), JSON.stringify(bad)).toBeTruthy()
        expect(checkInput({ type: 'object', properties: {}, required: ['toString'] }, {})).toMatch(/missing/)
        expect(checkInput({ type: 'object', properties: {}, additionalProperties: false }, JSON.parse('{"constructor":1}'))).toMatch(/no field called constructor/)
    })
    it('settings fall back to the careful value', () => {
        expect(readSettings({ ask: 'whatever', hidden: 'yes', off: ['a', 3, 'a'], enabled: 0 })).toEqual({ enabled: true, ask: 'changes', hidden: false, off: ['a'] })
        expect(readSettings(null)).toEqual(DEFAULT_SETTINGS)
        expect(readSettings({ enabled: false }).enabled).toBe(false)
    })
    it('asks as set, and always about what leaves the OS', () => {
        expect(['changes', 'deletes', 'never'].map((m) => [mustAsk('change', m as any), mustAsk('delete', m as any), mustAsk('outside', m as any), mustAsk(undefined, m as any)])).toEqual([[true, true, true, false], [false, true, true, false], [false, false, true, false]])
        for (const m of ['changes', 'deletes', 'never'] as const) expect(mustAsk('always', m), m).toBe(true)
    })
    it('shows hidden characters', () => { expect(plain('a\u202egnp.exe\u200b')).toBe('a\ufffdgnp.exe\ufffd'); expect(plain('x'.repeat(20), 5)).toBe('xxxxx…') })
})

describe('reading', () => {
    it('lists and reads', async () => {
        const { run } = setup()
        const l = await run('list_directory', { path: '~' })
        expect(l.entries.map((e: any) => e.name)).toEqual(['notes.md', 'pic.png', 'projects/'])
        expect(l.entries[0].changed).toBe('2026-01-02 03:04') // the user's clock, not UTC
        expect(await run('read_file', { path: '~/notes.md' })).toEqual({ path: '/home/user1/notes.md', lines: 3, text: 'one\ntwo\nthree' })
        expect(await run('read_file', { path: 'notes.md', start_line: 2 })).toMatchObject({ shown: '2–3', text: 'two\nthree' })
    })
    it('gives long files in parts that join up', async () => {
        const { run, fs } = setup()
        const lines = Array.from({ length: 900 }, (_, i) => `line ${i} ${'x'.repeat(i % 40)}`)
        fs.writeFileSync('/tmp/long.txt', lines.join('\n'))
        const got: string[] = []
        for (let at: number | undefined = 1; at;) { const r: any = await run('read_file', { path: '/tmp/long.txt', start_line: at }); expect(r.text.length).toBeLessThan(6100); got.push(r.text); at = r.next_start_line }
        expect(got.length).toBeGreaterThan(2)
        expect(got.join('\n')).toBe(lines.join('\n'))
        fs.writeFileSync('/tmp/one.txt', 'y'.repeat(50000))
        expect((await run('read_file', { path: '/tmp/one.txt' })).text).toMatch(/line cut\]$/)
    })
    it('refuses hidden files, however they are written', async () => {
        const { fails, run } = setup()
        for (const path of ['~/.local/share/claude/key.json', '/home/user1/projects/../.local/share/claude/key.json', '/home/user1//.local', '.local']) {
            expect(await fails('read_file', { path })).toMatch(/hidden/)
            expect(await fails('list_directory', { path })).toMatch(/hidden/)
            expect(await fails('open_path', { path })).toMatch(/hidden/)
        }
        expect(JSON.stringify(await run('search_files', { query: 'secret' }))).not.toMatch(/secret two|claude/)
        expect(JSON.stringify(await setup({ hidden: true }).run('search_files', { query: 'secret' }))).toMatch(/key\.json/)
    })
    it('searches names and text, but not other computers unasked', async () => {
        const { run, plan } = setup()
        expect((await run('search_files', { query: 'TWO' })).matches).toEqual(['/home/user1/notes.md:2: two', '/home/user1/projects/a/plan.txt:1: Buy TWO apples'])
        expect((await run('search_files', { query: 'two', path: '/mnt' })).matches).toEqual(['/mnt/objects/big/video.txt:1: two'])
        expect((await run('search_files', { query: 'plan', names_only: true })).matches).toEqual(['/home/user1/projects/a/plan.txt'])
        expect((await plan('search_files', { query: 'two', path: '/mnt/ssh/box' })).ask).toBe('outside')
        expect((await plan('read_file', { path: '/mnt/ssh/box/etc/two.txt' })).ask).toBe('outside')
        expect((await plan('read_file', { path: '/mnt/objects/big/video.txt' })).ask).toBeUndefined()
    })
    it('asks about anything on another computer, writing most of all', async () => {
        const { plan } = setup({ ask: 'never' })
        for (const [name, input] of [['write_file', { path: '/mnt/webrtc/peer/x.txt', content: 'notes' }], ['edit_file', { path: '/mnt/ssh/box/etc/two.txt', old_text: 'two', new_text: '2' }],
            ['make_directory', { path: '/mnt/ssh/box/new' }], ['delete_path', { path: '/mnt/ssh/box/etc/two.txt' }], ['move_path', { from: '/mnt/ssh/box/etc/two.txt', to: '/mnt/ssh/box/etc/2.txt' }], ['open_path', { path: '/mnt/ssh/box/etc/two.txt' }]] as const) {
            const p = await plan(name, input)
            expect([name, p.ask, mustAsk(p.ask, 'never')]).toEqual([name, 'outside', true])
            expect(p.detail).toMatch(/another computer/)
        }
        expect((await plan('write_file', { path: '/mnt/objects/big/x.txt', content: 'x' })).ask).toBe('change')
    })
    it('waits for a file that is still coming, and says when one isn\'t text', async () => {
        const { run, fs, fails } = setup()
        fs.slow.set('/tmp/x.txt', 3)
        expect((await run('read_file', { path: '/tmp/x.txt' })).text).toBe('x')
        fs.slow.set('/tmp/x.txt', 1e6)
        expect(await fails('read_file', { path: '/tmp/x.txt' })).toMatch(/EAGAIN/)
        expect(await fails('read_file', { path: '~/pic.png' })).toMatch(/isn't a text file/)
    })
    it('pages a window\'s text', async () => {
        const { run, fails } = setup()
        const r = await run('read_window', { window: 7 })
        expect([r.text.length, r.next_offset, r.characters_left]).toEqual([6000, 6000, 1000])
        expect(await fails('read_window', { window: 9 })).toMatch(/no window 9.*7 \(notes\.md\)/)
    })
})

describe('changing', () => {
    it('never touches the system or anything outside the user\'s folders', async () => {
        const { fails } = setup({ hidden: true, ask: 'never' })
        for (const path of ['/etc/webmcp.json', '/bin/new.run', '/opt/apps/x/main.js', '/home/user1/../../etc/x', '/home/user1/initd.run', '/meta.json', '/usr/x']) {
            expect(await fails('write_file', { path, content: 'x', mode: 'replace' }), path).toMatch(/system|only inside/)
            expect(await fails('delete_path', { path }), path).toMatch(/system|only inside/)
            expect(await fails('move_path', { from: '/tmp/x.txt', to: path }), path).toMatch(/system|only inside/)
        }
        for (const path of ['/', '/home', '/home/user1', '/tmp', '/mnt', '/var/log/a']) expect(await fails('delete_path', { path }), path).toMatch(/only inside|system/)
        for (const path of ['/mnt/objects', '/mnt/objects/big', '/mnt/ssh']) expect(await fails('delete_path', { path }), path).toMatch(/mount/)
    })
    it('creates, with the folders on the way, and shows what changes', async () => {
        const { plan, fs, announced, fails } = setup()
        const p = await plan('write_file', { path: '~/new/deep/a.txt', content: 'a\nb\n' })
        expect(p).toMatchObject({ ask: 'change', title: 'Create ~/new/deep/a.txt', diff: [['+', 'a'], ['+', 'b']] })
        expect(fs.existsSync('/home/user1/new')).toBe(false)
        expect(await p.run()).toEqual({ created: '/home/user1/new/deep/a.txt', lines: 2 })
        expect(fs.text('/home/user1/new/deep/a.txt')).toBe('a\nb\n')
        expect(announced).toEqual(['/home/user1/new/deep/a.txt'])
        expect(await fails('write_file', { path: '~/notes.md', content: 'x' })).toMatch(/already exists/)
    })
    it('edits one place, literally', async () => {
        const { run, fs, fails } = setup()
        await run('edit_file', { path: '~/notes.md', old_text: 'two', new_text: "$& $1 $' 2" })
        expect(fs.text('/home/user1/notes.md')).toBe("one\n$& $1 $' 2\nthree\n")
        expect(await fails('edit_file', { path: '~/notes.md', old_text: 'e', new_text: 'E' })).toMatch(/3 times/)
        expect(await fails('edit_file', { path: '~/notes.md', old_text: 'nope', new_text: 'E' })).toMatch(/isn't in/)
    })
    it('stops when the file changed while the user was deciding', async () => {
        const { plan, fs } = setup()
        const edit = await plan('edit_file', { path: '~/notes.md', old_text: 'two', new_text: '2' }), write = await plan('write_file', { path: '/tmp/n.txt', content: 'x' })
        fs.writeFileSync('/home/user1/notes.md', 'other two'); fs.writeFileSync('/tmp/n.txt', 'theirs')
        await expect((async () => edit.run())()).rejects.toThrow(/changed in the meantime/)
        await expect((async () => write.run())()).rejects.toThrow(/changed in the meantime/)
        expect(fs.text('/tmp/n.txt')).toBe('theirs')
    })
    it('moves and deletes', async () => {
        const { run, fs, plan, fails } = setup()
        expect(await run('move_path', { from: '~/notes.md', to: '~/projects/notes.md' })).toEqual({ moved: '/home/user1/notes.md', to: '/home/user1/projects/notes.md' })
        expect(await fails('move_path', { from: '~/projects', to: '~/projects/a/b' })).toMatch(/into itself/)
        expect(await fails('move_path', { from: '~/projects', to: '/tmp/p' })).toMatch(/storage areas/)
        expect(await fails('move_path', { from: '~/pic.png', to: '~/projects/notes.md' })).toMatch(/already exists/)
        const p = await plan('delete_path', { path: '~/projects' })
        expect(p).toMatchObject({ ask: 'delete', title: 'Delete ~/projects' })
        expect(p.detail).toMatch(/2 files/)
        fs.writeFileSync('/home/user1/projects/late.txt', 'x')
        await expect((async () => p.run())()).rejects.toThrow(/changed in the meantime/)
        await run('delete_path', { path: '~/projects' })
        expect(fs.existsSync('/home/user1/projects')).toBe(false)
    })
})

describe('finding an app', () => {
    const app = (command: string, name: string, description = '') => ({ command, name, description })
    const APPS = [
        app('ui.pkg-manager', 'App Manager', 'Install and manage apps from registries.'),
        app('ui.audioplayer', 'Media Player', 'Music player for audio files stored in the VFS. Playlist, shuffle and repeat.'),
        app('ui.iframe', 'Browser', 'Simple web browser: shows one web address or HTML page in a window.'),
        app('explorer', 'Files', 'File manager: browse, open, copy, move and delete files and folders.'),
        app('ui.notepad', 'Notepad', 'Text and code editor: write notes, edit any text file, work in a folder as a project, search in files.'),
        app('ui.pdf-viewer', 'PDF Viewer', 'Read PDF files: pages and outline in a side bar, find, zoom, rotate, selectable text and links.'),
        app('ui.terminal', 'Terminal', 'xterm.js-powered terminal with tabbed sessions, shell commands, and VFS access.'),
    ]
    const first = (q: string) => findApps(APPS, q)[0]?.name
    it('takes words, not only the exact phrase, and gives the best match first', () => {
        const want = { 'text editor': 'Notepad', 'write a note': 'Notepad', 'an app to edit code': 'Notepad', 'command line': 'Terminal', 'music player': 'Media Player', 'web browser': 'Browser', 'file manager': 'Files', 'read a pdf': 'PDF Viewer', 'install apps': 'App Manager', NOTEPAD: 'Notepad', 'ui.terminal': 'Terminal', pad: 'Notepad' }
        expect(Object.fromEntries(Object.keys(want).map((q) => [q, first(q)]))).toEqual(want)
    })
    it('leaves out what only just matches, and gives everything without a query', () => {
        expect(findApps(APPS, 'text editor').map((a) => a.name)).not.toContain('Terminal')
        expect(findApps(APPS, 'notepad')).toHaveLength(1)
        expect(findApps(APPS, '  ')).toHaveLength(APPS.length)
        expect(findApps(APPS, 'spreadsheet')).toEqual([])
        expect(findApps(APPS, '((( $& \\')).toEqual([])
    })
    it('says where to look when nothing installed fits', async () => {
        const { run, env } = setup()
        expect(await run('list_apps', { query: 'spreadsheet' })).toEqual({ apps: [], note: 'No installed app matches. pkg_manager_find_apps searches the ones that can be installed.' })
        env.findMore = () => undefined
        expect((await run('list_apps', { query: 'spreadsheet' })).note).toMatch(/Without a query/)
        expect(await run('list_apps')).toMatchObject({ apps: [{ command: 'ui.notepad' }, { command: 'ui.terminal' }] })
    })
})

describe('opening', () => {
    it('opens listed apps and files, nothing else', async () => {
        const { run, fails, opened } = setup()
        expect(await run('open_app', { command: 'ui.terminal' })).toEqual({ opened: 'Terminal', window: 8 })
        expect(await run('open_path', { path: '/bin/ls.run' })).toMatchObject({ in: 'Notepad' })
        expect(await fails('open_app', { command: 'process.kill' })).toMatch(/No app/)
        expect(await fails('open_app', { command: "x') (alert(1)" })).toMatch(/No app/)
        expect(await fails('open_path', { path: '~/none' })).toMatch(/doesn't exist/)
        expect(await fails('open_settings', { page: 'x' })).toMatch(/04-wallpapers/)
        expect(opened).toEqual([['ui.terminal'], ['ui.notepad', '/bin/ls.run']])
    })
    it('asks about every web address and takes only http(s)', async () => {
        const { plan, fails } = setup()
        expect(await plan('open_web_page', { url: 'https://example.com/?q=notes' })).toMatchObject({ ask: 'outside', title: 'Open example.com', detail: 'https://example.com/?q=notes' })
        for (const url of ['javascript:alert(1)', 'file:///etc/x', 'data:text/html,x', '/etc/x', 'https://a:b@example.com/', 'blob:https://x/y']) expect(await fails('open_web_page', { url }), url).toMatch(/address/)
    })
    it('manages windows', async () => {
        const { run, acted, fails } = setup()
        await run('manage_window', { window: 7, action: 'minimize' })
        expect(acted).toEqual([[7, 'minimize']])
        expect(await fails('manage_window', { window: 7, action: 'explode' })).toMatch(/one of/)
    })
})

describe('diffLines', () => {
    it('keeps a little around a change and folds the rest', () => {
        const a = Array.from({ length: 12 }, (_, i) => `l${i}`), b = a.slice(); b[6] = 'new'
        expect(diffLines(a.join('\n'), b.join('\n'))).toEqual([['…', '4 unchanged lines'], [' ', 'l4'], [' ', 'l5'], ['-', 'l6'], ['+', 'new'], [' ', 'l7'], [' ', 'l8'], ['…', '3 unchanged lines']])
        expect(diffLines('', 'x')).toEqual([['+', 'x']])
        expect(diffLines('same', 'same')).toEqual([])
    })
})
