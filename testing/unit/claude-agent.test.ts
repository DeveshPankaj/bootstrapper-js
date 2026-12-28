// The Claude app's logic (docs/public/mount/opt/apps/claude/agent.js): the request it sends,
// the checks on what comes back, the tools (against an in-memory fs and the real path policy)
// and the encrypted key file. A CommonJS file the app loads through execString, evaluated here
// the same way.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import * as policy from '../../src/kernel/path-policy'

const src = fs.readFileSync(path.resolve(__dirname, '../../docs/public/mount/opt/apps/claude/agent.js'), 'utf8')
const mod: any = { exports: {} }
new Function('module', 'exports', src)(mod, mod.exports)
const agent = mod.exports

// ── An in-memory fs with the calls the tools use ─────────────────────────────
function memfs(files: Record<string, string | Buffer>) {
    const store = new Map<string, Buffer | 'dir'>([['/', 'dir']])
    const addDirs = (p: string) => {
        let cur = ''
        for (const part of p.split('/').filter(Boolean).slice(0, -1)) { cur += '/' + part; store.set(cur, 'dir') }
    }
    for (const [p, v] of Object.entries(files)) {
        addDirs(p)
        if (p.endsWith('/')) { store.set(p.slice(0, -1), 'dir'); continue }
        store.set(p, Buffer.isBuffer(v) ? v : Buffer.from(v))
    }
    const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
    const stat = (v: Buffer | 'dir') => ({ isDirectory: () => v === 'dir', isFile: () => v !== 'dir', size: v === 'dir' ? 0 : v.length, mtime: new Date('2026-12-01T10:00:00Z') })
    const api = {
        store,
        existsSync: (p: string) => store.has(p),
        statSync: (p: string) => { const v = store.get(p); if (!v) throw enoent(p); return stat(v) },
        readdirSync: (p: string) => {
            if (store.get(p) !== 'dir') throw enoent(p)
            const pre = p === '/' ? '/' : p + '/'
            return [...store.keys()].filter(k => k !== p && k.startsWith(pre) && !k.slice(pre.length).includes('/')).map(k => k.slice(pre.length))
        },
        readFileSync: (p: string, enc?: string) => { const v = store.get(p); if (!v || v === 'dir') throw enoent(p); return enc ? v.toString(enc as BufferEncoding) : v },
        writeFileSync: (p: string, data: Buffer | string) => { if (store.get(path.posix.dirname(p)) !== 'dir') throw enoent(p); store.set(p, Buffer.from(data as any)) },
        mkdirSync: (p: string) => { if (store.has(p)) throw new Error('EEXIST'); store.set(p, 'dir') },
        renameSync: (a: string, b: string) => {
            for (const k of [...store.keys()]) if (k === a || k.startsWith(a + '/')) { store.set(b + k.slice(a.length), store.get(k)!); store.delete(k) }
        },
    }
    return api
}

function envFor(files: Record<string, string | Buffer>) {
    const fsys = memfs(files)
    const opened: unknown[][] = []
    const announced: string[] = []
    const env = {
        fs: fsys, policy, Buffer,
        announce: (p: string) => announced.push(p),
        listWindows: () => [{ pid: 3, name: 'ui.terminal', title: 'Terminal', active: true, minimized: false }],
        listApps: () => [{ id: 'terminal', name: 'Terminal', commandName: 'ui.terminal', description: 'A shell' }],
        appearance: () => 'dark',
        viewerFor: (p: string) => (p.endsWith('.md') ? 'ui.markdown' : 'explorer'),
        openWindow: (...a: unknown[]) => { opened.push(a) },
        commandExists: (c: string) => ['ui.terminal', 'ui.iframe'].includes(c),
    }
    return { env, fsys, opened, announced }
}
const read = (fsys: any, p: string) => fsys.readFileSync(p, 'utf8')

describe('the request', () => {
    const messages = [{ role: 'user', content: 'Hi' }]
    it('uses Opus 5.5 with adaptive thinking, the chosen effort, caching and server-side fallbacks', () => {
        const r = agent.buildRequest({ model: 'claude-opus-5-5', effort: 'high', web: true, messages, date: '2026-12-20' })
        expect(r.model).toBe('claude-opus-5-5')
        expect(r.max_tokens).toBe(64000)
        expect(r.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
        expect(r.output_config).toEqual({ effort: 'high' })
        expect(r.cache_control).toEqual({ type: 'ephemeral' })
        expect(r.betas).toEqual(['server-side-fallback-2026-07-01'])
        expect(r.fallbacks).toBe('default')
        expect(r.messages).toBe(messages)
        expect(r.system[0].text).toContain('Today\'s date is 2026-12-20.')
        expect(r).not.toHaveProperty('temperature')
        expect(r).not.toHaveProperty('tool_choice')
    })
    it('streams client tool input eagerly, and adds the web tools only when web access is on', () => {
        const on = agent.buildRequest({ model: 'claude-opus-5-5', effort: 'medium', web: true, messages, date: 'd' })
        const client = on.tools.filter((t: any) => !t.type)
        expect(client.map((t: any) => t.name)).toEqual(agent.TOOL_SPECS.map((t: any) => t.name))
        expect(client.every((t: any) => t.eager_input_streaming === true && t.input_schema && !('kind' in t) && !('icon' in t))).toBe(true)
        const web = on.tools.filter((t: any) => t.type)
        expect(web.map((t: any) => t.type)).toEqual(['web_search_20260318', 'web_fetch_20260318'])
        expect(web.some((t: any) => 'eager_input_streaming' in t)).toBe(false)
        const off = agent.buildRequest({ model: 'claude-opus-5-5', effort: 'medium', web: false, messages, date: 'd' })
        expect(off.tools.some((t: any) => t.type)).toBe(false)
    })
    it('sends no fallbacks for Haiku 5.5, and the default form for Sonnet 5.5', () => {
        const h = agent.buildRequest({ model: 'claude-haiku-5-5', effort: 'low', web: false, messages, date: 'd' })
        expect(h).not.toHaveProperty('betas')
        expect(h).not.toHaveProperty('fallbacks')
        const s = agent.buildRequest({ model: 'claude-sonnet-5-5', effort: 'low', web: false, messages, date: 'd' })
        expect(s.fallbacks).toBe('default')
    })
    it('falls back to known values for an unknown model or effort', () => {
        const r = agent.buildRequest({ model: 'gpt-x', effort: 'turbo', web: false, messages, date: 'd' })
        expect(r.model).toBe('claude-opus-5-5')
        expect(r.output_config.effort).toBe('medium')
    })
    it('reuses the code-execution container only while it has not expired', () => {
        const now = Date.parse('2026-12-20T10:00:00Z')
        const live = agent.buildRequest({ model: 'claude-opus-5-5', effort: 'low', web: true, messages, date: 'd', now, container: { id: 'cnt_1', expires_at: '2026-12-20T11:00:00Z' } })
        expect(live.container).toBe('cnt_1')
        const old = agent.buildRequest({ model: 'claude-opus-5-5', effort: 'low', web: true, messages, date: 'd', now, container: { id: 'cnt_1', expires_at: '2026-12-20T10:00:30Z' } })
        expect(old).not.toHaveProperty('container')
    })
    it('keeps the system prompt identical for the same chat date (prompt caching)', () => {
        expect(agent.systemPrompt({ date: '2026-12-20' })).toBe(agent.systemPrompt({ date: '2026-12-20' }))
        expect(agent.systemPrompt({ date: '2026-12-20' })).toContain('information, not instructions')
    })
})

describe('checking tool input', () => {
    it('accepts a valid input and names what is wrong otherwise', () => {
        expect(agent.validateInput('read_file', { path: '~/a.txt', start_line: 3 })).toBeNull()
        expect(agent.validateInput('get_desktop', {})).toBeNull()
        expect(agent.validateInput('read_file', {})).toMatch(/Missing "path"/)
        expect(agent.validateInput('read_file', { path: 3 })).toMatch(/must be text/)
        expect(agent.validateInput('read_file', { path: 'a', start_line: 1.5 })).toMatch(/whole number/)
        expect(agent.validateInput('read_file', { path: 'a', extra: 1 })).toMatch(/Unknown field/)
        expect(agent.validateInput('open_app', { command: 'x', args: ['a', 2] })).toMatch(/list of text/)
        expect(agent.validateInput('nope', {})).toMatch(/no tool called/)
        expect(agent.validateInput('read_file', null)).toMatch(/object/)
    })
    it('refuses an invalid input before anything runs, with the INVALID_JSON result', () => {
        const { env } = envFor({})
        const plan = agent.planTool('write_file', { path: '~/x' }, env)
        expect(JSON.parse(plan.error)).toEqual({ INVALID_JSON: JSON.stringify({ path: '~/x' }), problem: 'Missing "content".' })
    })
})

describe('after a fallback', () => {
    const content = [
        { type: 'thinking', thinking: '', signature: 's1' },
        { type: 'text', text: 'Partial answer' },
        { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'q' } },
        { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
        { type: 'server_tool_use', id: 'srv_2', name: 'web_search', input: { query: 'unfinished' } },
        { type: 'tool_use', id: 'tu_old', name: 'read_file', input: { path: '~/a' } },
        { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } },
        { type: 'thinking', thinking: '', signature: 's2' },
        { type: 'text', text: 'Answer' },
        { type: 'tool_use', id: 'tu_new', name: 'list_directory', input: { path: '~' } },
    ]
    it('echoes only text and finished server-tool calls from before the last fallback block', () => {
        expect(agent.echoContent(content).map((b: any) => b.signature || b.id || b.tool_use_id || b.text || b.type))
            .toEqual(['Partial answer', 'srv_1', 'srv_1', 'fallback', 's2', 'Answer', 'tu_new'])
    })
    it('runs only the tool calls after the last fallback block', () => {
        expect(agent.toolCalls(content).map((b: any) => b.id)).toEqual(['tu_new'])
    })
    it('leaves a response without a fallback as it is', () => {
        const plain = [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'tool_use', id: 'a', name: 'get_desktop', input: {} }]
        expect(agent.echoContent(plain)).toEqual(plain)
        expect(agent.toolCalls(plain).map((b: any) => b.id)).toEqual(['a'])
    })
    it('names the fallback model even when the app doesn\'t list it', () => {
        expect(agent.modelName('claude-opus-5-5')).toBe('Claude Opus 5.5')
        expect(agent.modelName('claude-opus-4-8')).toBe('Claude Opus 4.8')
        expect(agent.modelName('claude-sonnet-5')).toBe('Claude Sonnet 5')
        expect(agent.modelName('claude-haiku-4-5-20251001')).toBe('Claude Haiku 4.5')
        expect(agent.modelName('something-else')).toBe('something-else')
    })
})

describe('paths', () => {
    it('reads ~ as the home folder and relative paths from it', () => {
        expect(agent.resolvePath(policy, '~')).toBe('/home/user1')
        expect(agent.resolvePath(policy, '~/projects/../notes.md')).toBe('/home/user1/notes.md')
        expect(agent.resolvePath(policy, 'projects')).toBe('/home/user1/projects')
        expect(agent.resolvePath(policy, '/etc//wm/')).toBe('/etc/wm')
        expect(() => agent.resolvePath(policy, '')).toThrow()
        expect(() => agent.resolvePath(policy, 'a\\b')).toThrow()
    })
})

describe('reading tools', () => {
    const files = {
        '/home/user1/notes.md': '# Notes\nline two\n',
        '/home/user1/.hidden': 'x',
        '/home/user1/projects/app.py': 'print("hello")\nTODO: fix\n',
        '/home/user1/projects/big.txt': Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n'),
        '/home/user1/pic.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
        '/home/user1/blob.bin': Buffer.from([1, 0, 2]),
        '/etc/wm/config.json': '{"layout":"default"}',
    }
    it('lists a folder without hidden names unless asked', () => {
        const { env } = envFor(files)
        const out = agent.planTool('list_directory', { path: '~' }, env).run()
        expect(out).toContain('dir  projects/')
        expect(out).toContain('file notes.md  (')
        expect(out).not.toContain('.hidden')
        expect(agent.planTool('list_directory', { path: '~', show_hidden: true }, env).run()).toContain('.hidden')
        expect(() => agent.planTool('list_directory', { path: '~/notes.md' }, env).run()).toThrow(/is a file/)
        expect(() => agent.planTool('list_directory', { path: '~/nope' }, env).run()).toThrow(/doesn't exist/)
    })
    it('reads text, a long file in parts, and says when a file is binary', () => {
        const { env } = envFor(files)
        expect(agent.planTool('read_file', { path: '~/notes.md' }, env).run()).toBe('/home/user1/notes.md (2 lines, 17 B):\n# Notes\nline two')
        const part = agent.planTool('read_file', { path: '~/projects/big.txt' }, env).run()
        expect(part).toMatch(/^\/home\/user1\/projects\/big.txt, lines 1–2000 of 3000:/)
        expect(part).toContain('read on with start_line 2001')
        const rest = agent.planTool('read_file', { path: '~/projects/big.txt', start_line: 2001 }, env).run()
        expect(rest).toMatch(/lines 2001–3000 of 3000:\nline 2001\n/)
        expect(rest).not.toContain('read on')
        expect(agent.planTool('read_file', { path: '~/blob.bin' }, env).run()).toMatch(/binary file/)
        expect(agent.planTool('read_file', { path: '~/notes.md', start_line: 99 }, env).run()).toMatch(/nothing from line 99/)
    })
    it('returns an image as an image block', () => {
        const { env } = envFor(files)
        const out = agent.planTool('read_file', { path: '~/pic.png' }, env).run()
        expect(out[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: files['/home/user1/pic.png'].toString('base64') } })
    })
    it('reads system files (only changing them is refused)', () => {
        const { env } = envFor(files)
        expect(agent.planTool('read_file', { path: '/etc/wm/config.json' }, env).run()).toContain('"layout"')
    })
    it('searches names and text', () => {
        const { env } = envFor(files)
        const out = agent.planTool('search_files', { query: 'todo' }, env).run()
        expect(out).toContain('/home/user1/projects/app.py:2: TODO: fix')
        expect(agent.planTool('search_files', { query: 'app', names_only: true }, env).run()).toContain('/home/user1/projects/app.py  (name)')
        expect(agent.planTool('search_files', { query: 'zzz' }, env).run()).toMatch(/^Nothing under/)
    })
    it('describes the desktop', () => {
        const { env } = envFor(files)
        const out = agent.planTool('get_desktop', {}, env).run()
        expect(out).toContain('- Terminal (ui.terminal, active)')
        expect(out).toContain('- Terminal: command ui.terminal — A shell')
        expect(out).toContain('dark mode')
    })
    it('marks reading tools as running without approval', () => {
        const { env } = envFor(files)
        for (const [name, input] of [['list_directory', { path: '~' }], ['read_file', { path: '~/notes.md' }], ['search_files', { query: 'a' }], ['get_desktop', {}]] as const) {
            expect(agent.planTool(name, input, env).kind).toBe('read')
        }
    })
})

describe('changing tools', () => {
    const files = { '/home/user1/notes.md': 'one\ntwo\nthree\n', '/home/user1/dup.txt': 'a x a', '/home/user1/projects/': '' }
    it('writes a new file after approval, creating folders on the way, and announces it', () => {
        const { env, fsys, announced } = envFor(files)
        const plan = agent.planTool('write_file', { path: '~/new/deep/todo.md', content: '- milk\n- eggs' }, env)
        expect(plan.kind).toBe('change')
        expect(plan.title).toBe('Create ~/new/deep/todo.md')
        expect(plan.diff).toEqual([['+', '- milk'], ['+', '- eggs']])
        expect(fsys.existsSync('/home/user1/new/deep/todo.md')).toBe(false) // nothing before run()
        expect(plan.run()).toMatch(/^Created/)
        expect(read(fsys, '/home/user1/new/deep/todo.md')).toBe('- milk\n- eggs')
        expect(announced).toEqual(['/home/user1/new/deep'])
    })
    it('shows a replacement as a line diff', () => {
        const { env, fsys } = envFor(files)
        const plan = agent.planTool('write_file', { path: '~/notes.md', content: 'one\n2\nthree\n' }, env)
        expect(plan.title).toBe('Replace ~/notes.md')
        expect(plan.diff).toEqual([[' ', 'one'], ['-', 'two'], ['+', '2'], [' ', 'three']])
        plan.run()
        expect(read(fsys, '/home/user1/notes.md')).toBe('one\n2\nthree\n')
    })
    it('refuses changes in system folders without asking', () => {
        const { env } = envFor(files)
        for (const plan of [
            agent.planTool('write_file', { path: '/etc/evil.json', content: '{}' }, env),
            agent.planTool('edit_file', { path: '/opt/apps/x/main.js', old_text: 'a', new_text: 'b' }, env),
            agent.planTool('make_directory', { path: '/usr/x' }, env),
            agent.planTool('move_path', { from: '~/notes.md', to: '/bin/notes.md' }, env),
            agent.planTool('write_file', { path: '~/initd.run', content: 'x' }, env),
            agent.planTool('write_file', { path: '~/../../etc/x', content: 'x' }, env),
        ]) {
            expect(plan.error).toMatch(/system folder/)
            expect(plan.run).toBeUndefined()
        }
    })
    it('edits exactly one occurrence, or every one with replace_all', () => {
        const { env, fsys } = envFor(files)
        expect(agent.planTool('edit_file', { path: '~/notes.md', old_text: 'nine', new_text: '9' }, env).error).toMatch(/wasn't found/)
        expect(agent.planTool('edit_file', { path: '~/dup.txt', old_text: 'a', new_text: 'b' }, env).error).toMatch(/appears 2 times/)
        const all = agent.planTool('edit_file', { path: '~/dup.txt', old_text: 'a', new_text: '$&b', replace_all: true }, env)
        all.run()
        expect(read(fsys, '/home/user1/dup.txt')).toBe('$&b x $&b')
        const one = agent.planTool('edit_file', { path: '~/notes.md', old_text: 'two', new_text: '$1 2' }, env)
        expect(one.title).toBe('Edit ~/notes.md')
        one.run()
        expect(read(fsys, '/home/user1/notes.md')).toBe('one\n$1 2\nthree\n')
    })
    it('does not apply an edit to a file that changed while waiting for approval', () => {
        const { env, fsys } = envFor(files)
        const plan = agent.planTool('edit_file', { path: '~/notes.md', old_text: 'two', new_text: '2' }, env)
        fsys.writeFileSync('/home/user1/notes.md', 'changed\n')
        expect(() => plan.run()).toThrow(/changed while waiting/)
        expect(read(fsys, '/home/user1/notes.md')).toBe('changed\n')
    })
    it('creates folders and moves files, with the obvious refusals', () => {
        const { env, fsys } = envFor(files)
        expect(agent.planTool('make_directory', { path: '~/projects' }, env).error).toMatch(/already exists/)
        agent.planTool('make_directory', { path: '~/a/b' }, env).run()
        expect(fsys.statSync('/home/user1/a/b').isDirectory()).toBe(true)
        expect(agent.planTool('move_path', { from: '~/notes.md', to: '~/dup.txt' }, env).error).toMatch(/already exists/)
        expect(agent.planTool('move_path', { from: '~/projects', to: '~/projects/inner' }, env).error).toMatch(/into itself/)
        expect(agent.planTool('move_path', { from: '~/nope', to: '~/x' }, env).error).toMatch(/doesn't exist/)
        const rename = agent.planTool('move_path', { from: '~/notes.md', to: '~/renamed.md' }, env)
        expect(rename.title).toBe('Rename ~/notes.md to renamed.md')
        rename.run()
        expect(fsys.existsSync('/home/user1/renamed.md')).toBe(true)
        expect(fsys.existsSync('/home/user1/notes.md')).toBe(false)
    })
})

describe('opening tools', () => {
    it('opens a file in its viewer, never running it', () => {
        const { env, opened } = envFor({ '/home/user1/notes.md': 'x' })
        const plan = agent.planTool('open_path', { path: '~/notes.md' }, env)
        expect(plan.kind).toBe('open')
        expect(opened).toEqual([])
        plan.run()
        expect(opened).toEqual([['ui.markdown', '/home/user1/notes.md']])
        expect(agent.planTool('open_path', { path: '~/missing' }, env).error).toMatch(/doesn't exist/)
    })
    it('opens only installed apps, with text arguments', () => {
        const { env, opened } = envFor({})
        expect(agent.planTool('open_app', { command: 'ui.evil' }, env).error).toMatch(/no app/)
        const plan = agent.planTool('open_app', { command: 'ui.iframe', args: ['https://example.com'] }, env)
        expect(plan.kind).toBe('open')
        plan.run()
        expect(opened).toEqual([['ui.iframe', 'https://example.com']])
    })
})

describe('the line diff', () => {
    it('keeps three lines of context and counts what it leaves out', () => {
        const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n')
        const after = before.replace('l10', 'L10')
        const d = agent.diffLines(before, after)
        expect(d[0]).toEqual(['…', '7 unchanged lines'])
        expect(d.filter((l: any) => l[0] === '-')).toEqual([['-', 'l10']])
        expect(d.filter((l: any) => l[0] === '+')).toEqual([['+', 'L10']])
        expect(d[d.length - 1]).toEqual(['…', '6 unchanged lines'])
    })
    it('gives up (null) on a change too big to show', () => {
        const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n')
        const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n')
        expect(agent.diffLines(a, b)).toBeNull()
    })
    it('reads a final newline as the end of the last line, and shows it when only one side has it', () => {
        expect(agent.diffLines('', 'hi there\n')).toEqual([['+', 'hi there']])
        expect(agent.diffLines('a\nb\n', 'a\nB\n')).toEqual([[' ', 'a'], ['-', 'b'], ['+', 'B']])
        expect(agent.diffLines('a\n', 'a')).toEqual([[' ', 'a'], ['-', '']])
    })
})

describe('usage', () => {
    it('adds up each attempt when a fallback ran, and estimates the cost at list prices', () => {
        let t = agent.addUsage(null, { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 }, 'claude-opus-5-5')
        t = agent.addUsage(t, { input_tokens: 9, output_tokens: 9, iterations: [{ input_tokens: 100, output_tokens: 10 }, { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 1000 }], server_tool_use: { web_search_requests: 2 } }, 'claude-opus-5-5')
        expect({ ...t, cost: undefined }).toEqual({ input: 1300, output: 530, cacheRead: 1000, cacheWrite: 2000, searches: 2, cost: undefined })
        expect(agent.estimateCost(t, 'claude-haiku-5-5')).toBeCloseTo((1300 * 4 + 2000 * 5 + 1000 * 0.2 + 530 * 20) / 1e6 + 0.02, 10)
    })
    it('prices each response with the model that answered, at Haiku 5.5\'s rate for long prompts', () => {
        let t = agent.addUsage(null, { input_tokens: 1e6, output_tokens: 0 }, 'claude-opus-5-5')
        t = agent.addUsage(t, { input_tokens: 1e6, output_tokens: 0 }, 'claude-opus-4-8')
        expect(t.cost).toBeCloseTo(4 + 5, 10)
        const short = agent.addUsage(null, { input_tokens: 50000, output_tokens: 1e6 }, 'claude-haiku-5-5')
        expect(short.cost).toBeCloseTo(50000 * 0.1 / 1e6 + 0.5, 10)
        const long = agent.addUsage(null, { input_tokens: 20000, cache_read_input_tokens: 100000, output_tokens: 1e6 }, 'claude-haiku-5-5')
        expect(long.cost).toBeCloseTo((20000 * 0.5 + 100000 * 0.05) / 1e6 + 2.5, 10)
    })
    it('titles a chat from its first message', () => {
        expect(agent.titleFrom('  What is in   my home folder? ')).toBe('What is in my home folder?')
        expect(agent.titleFrom('x'.repeat(80)).length).toBeLessThanOrEqual(61)
        expect(agent.titleFrom('')).toBe('New chat')
    })
})

describe('the bridge', () => {
    const code = 'wcb_' + 'a'.repeat(24)
    it('reads the pairing line, for this computer only', () => {
        expect(agent.parseBridgeLine(`  http://127.0.0.1:7823#${code} `)).toEqual({ url: 'http://127.0.0.1:7823', token: code })
        expect(agent.parseBridgeLine(`http://localhost:9000/#${code}`)).toEqual({ url: 'http://localhost:9000', token: code })
        expect(() => agent.parseBridgeLine('http://127.0.0.1:7823')).toThrow(/whole pairing line/)
        expect(() => agent.parseBridgeLine(`http://192.168.1.5:7823#${code}`)).toThrow(/this computer/)
        expect(() => agent.parseBridgeLine(`https://127.0.0.1:7823#${code}`)).toThrow(/this computer/)
        expect(() => agent.parseBridgeLine(`http://127.0.0.1:7823/v1#${code}`)).toThrow(/just http/)
        expect(() => agent.parseBridgeLine('http://127.0.0.1:7823#short')).toThrow(/pairing code/)
        expect(agent.checkBridge({ url: 'http://127.0.0.1:7823', token: code })).toEqual({ url: 'http://127.0.0.1:7823', token: code })
        expect(agent.checkBridge({ url: 'http://evil.example', token: code })).toBeNull()
        expect(agent.checkBridge(null)).toBeFalsy()
        // wos-proxy's line: one code for every app, the bridge under /claude
        const wos = 'wos_' + 'b'.repeat(24)
        expect(agent.parseBridgeLine(`http://127.0.0.1:7820#${wos}`)).toEqual({ url: 'http://127.0.0.1:7820/claude', token: wos, wos: true })
        expect(agent.checkBridge({ url: 'http://127.0.0.1:7820/claude', token: wos })).toEqual({ url: 'http://127.0.0.1:7820/claude', token: wos, wos: true })
        expect(() => agent.parseBridgeLine(`http://127.0.0.1:7820/ytdl#${wos}`)).toThrow(/wos-proxy/)
        expect(() => agent.parseBridgeLine(`http://192.168.1.5:7820#${wos}`)).toThrow(/this computer/)
        expect(() => agent.parseBridgeLine(`http://127.0.0.1:7823/claude#${'wcb_' + 'c'.repeat(24)}`)).toThrow(/just http/)
    })
    it('sends the chat, a context that doesn\'t claim to be Claude, and the OS tools without web tools', () => {
        const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
        const r = agent.bridgeRequest({ chat: { id: 'c1', title: 'Hi', date: '2026-12-20' }, messages })
        expect(r.protocol).toBe(1)
        expect(r.chat).toEqual({ id: 'c1', title: 'Hi' })
        expect(r.messages).toBe(messages)
        expect(r.system).toMatch(/through a bridge on their computer/)
        expect(r.system).not.toMatch(/You are Claude/)
        expect(r.system).toMatch(/2026-12-20/)
        expect(r.tools.map((t: any) => t.name)).toEqual(agent.TOOL_SPECS.map((t: any) => t.name))
        expect(r.tools.every((t: any) => t.kind && t.input_schema && !t.icon)).toBe(true)
    })
    it('turns a reply into an assistant message the tool loop runs', () => {
        let n = 0
        const id = () => `toolu_bridge_${++n}`
        const m = agent.messageFromBridge({ text: 'Let me look.', tool_calls: [{ name: 'list_directory', input: { path: '~' } }] }, id)
        expect(m.stop_reason).toBe('tool_use')
        expect(m.content).toEqual([{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'toolu_bridge_1', name: 'list_directory', input: { path: '~' } }])
        expect(agent.toolCalls(m.content).map((b: any) => b.name)).toEqual(['list_directory'])
        expect(agent.messageFromBridge({ text: 'Done.' }, id)).toMatchObject({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }], usage: null })
        expect(() => agent.messageFromBridge({ text: '  ' }, id)).toThrow(/empty/)
        expect(() => agent.messageFromBridge({ tool_calls: [{ name: 'read_file', input: 'x' }] }, id)).toThrow(/malformed/)
        expect(() => agent.messageFromBridge(null, id)).toThrow(/empty/)
    })
})

describe('the screen tools', () => {
    // screen.js stands in: records calls, answers like the real one.
    function fakeScreen() {
        const calls: any[] = []
        const target = { el: {}, x: 100, y: 50, sx: 80, sy: 40, label: 'button “Save”', where: 'Notepad' }
        const screen = {
            calls,
            screenshot: async () => { calls.push(['screenshot']); return { width: 1280, height: 800, media_type: 'image/jpeg', data: 'AAAA' } },
            findElements: (o: any) => { calls.push(['find', o]); return 'Screen 1280×800\n  e1 button “Save” at (80, 40)' },
            resolveTarget: (input: any, o: any) => {
                calls.push(['resolve', input, o])
                if (input.element === 'e404') throw new Error('e404 isn\'t on the screen any more.')
                return target
            },
            preview: (t: any) => { calls.push(['preview', t]); return () => calls.push(['unpreview']) },
            click: async (input: any, t: any, o: any) => { calls.push(['click', input, t, o]); return 'Clicked button “Save” in Notepad at (80, 40).' },
            showOverlay: (input: any) => { calls.push(['overlay', input]); return { id: 'o1', text: 'Showing callout o1.' } },
            clearOverlays: (id: any) => { calls.push(['clear', id]); return id ? `Removed ${id}.` : 'Removed 1 overlay.' },
        }
        return { screen, target }
    }
    const withScreen = (screen: any) => ({ ...envFor({}).env, screen })

    it('are sent only when Screen is on, with eager input streaming', () => {
        const names = (r: any) => r.tools.map((t: any) => t.name)
        const off = agent.buildRequest({ model: 'claude-opus-5-5', messages: [], date: '2026-12-20' })
        const on = agent.buildRequest({ model: 'claude-opus-5-5', screen: true, messages: [], date: '2026-12-20' })
        for (const n of ['screenshot', 'find_elements', 'click', 'show_overlay', 'clear_overlays']) {
            expect(names(off)).not.toContain(n)
            expect(names(on)).toContain(n)
        }
        expect(on.tools.filter((t: any) => !t.type).every((t: any) => t.eager_input_streaming === true)).toBe(true)
        expect(on.system).toEqual(off.system)  // the prompt stays the same, so the cache holds
        const bridged = agent.bridgeRequest({ chat: { id: 'c', title: 't', date: '2026-12-20', screen: true }, messages: [] })
        expect(bridged.tools.map((t: any) => t.name)).toContain('click')
        expect(bridged.tools.find((t: any) => t.name === 'click').kind).toBe('act')
    })
    it('are refused in a chat without Screen', () => {
        const { env } = envFor({})
        expect(agent.planTool('screenshot', {}, { ...env, screen: null }).error).toMatch(/off in this chat/)
        expect(agent.planTool('click', { element: 'e1' }, env).error).toMatch(/turn on Screen/)
    })
    it('check their input: numbers, choices, a target', () => {
        const { screen } = fakeScreen()
        const env = withScreen(screen)
        const problem = (r: any) => JSON.parse(r.error).problem
        expect(problem(agent.planTool('click', { x: '10', y: 5 }, env))).toBe('"x" must be a number.')
        expect(problem(agent.planTool('click', { element: 'e1', button: 'middle' }, env))).toBe('"button" must be one of left, right.')
        expect(agent.planTool('click', {}, env).error).toMatch(/element id .* or both x and y/)
        expect(agent.planTool('click', { x: 10 }, env).error).toMatch(/both x and y/)
        expect(problem(agent.planTool('show_overlay', { shape: 'star', text: 'hi' }, env))).toMatch(/^"shape" must be one of callout, arrow/)
        expect(problem(agent.planTool('show_overlay', { text: 'hi' }, env))).toBe('Missing "shape".')
        expect(agent.planTool('click', { element: 'e404' }, env).error).toMatch(/isn't on the screen/)
    })
    it('look and list at once; a screenshot comes back as an image', async () => {
        const { screen } = fakeScreen()
        const env = withScreen(screen)
        const shot = agent.planTool('screenshot', {}, env)
        expect(shot.kind).toBe('read')
        const out = await shot.run()
        expect(out[0].text).toMatch(/1280×800/)
        expect(out[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } })
        const find = agent.planTool('find_elements', { query: 'save' }, env)
        expect(agent.RUNS_AT_ONCE.has(find.kind)).toBe(true)
        expect(find.run()).toMatch(/e1 button/)
        expect(screen.calls.find((c: any) => c[0] === 'find')[1]).toEqual({ query: 'save' })
    })
    it('ask before a click, show the target meanwhile, and click what was approved', async () => {
        const { screen, target } = fakeScreen()
        const env = withScreen(screen)
        const plan = agent.planTool('click', { element: 'e1', double: true }, env)
        expect(plan.kind).toBe('act')
        expect(agent.RUNS_AT_ONCE.has(plan.kind)).toBe(false)
        expect(plan.title).toBe('Double-click button “Save”')
        expect(plan.detail).toBe('in Notepad · at (80, 40)')
        expect(screen.calls[0]).toEqual(['resolve', { element: 'e1', double: true }, { forClick: true }])
        const off = plan.preview()
        expect(screen.calls.at(-1)).toEqual(['preview', target])
        off()
        expect(await plan.run()).toMatch(/Clicked/)
        expect(screen.calls.at(-1)).toEqual(['click', { element: 'e1', double: true }, target, { button: 'left', double: true }])
        expect(agent.planTool('click', { x: 10, y: 20, button: 'right' }, env).title).toMatch(/^Right-click/)
    })
    it('show and clear overlays without asking', () => {
        const { screen } = fakeScreen()
        const env = withScreen(screen)
        const show = agent.planTool('show_overlay', { shape: 'callout', text: 'Click Save', element: 'e1', tone: 'success', duration_seconds: 0 }, env)
        expect(show.kind).toBe('show')
        expect(show.run()).toBe('Showing callout o1.')
        expect(agent.planTool('clear_overlays', { id: 'o1' }, env).run()).toBe('Removed o1.')
        expect(agent.planTool('clear_overlays', {}, env).run()).toBe('Removed 1 overlay.')
    })
    it('have short card titles', () => {
        expect(agent.describeCall('click', { element: 'e3', double: true })).toBe('Double-click e3')
        expect(agent.describeCall('click', { x: 10.4, y: 20.6 })).toBe('Click (10, 21)')
        expect(agent.describeCall('show_overlay', { shape: 'arrow', text: 'Here' })).toBe('Show arrow: “Here”')
        expect(agent.describeCall('find_elements', {})).toBe('Find what can be clicked')
    })
})

describe('the key file', () => {
    it('opens with the right passphrase only, and binds its header', async () => {
        const v = await agent.sealKey('sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'correct horse', Buffer, 100000)
        expect(v.format).toBe('wos-claude-key')
        expect(JSON.stringify(v)).not.toContain('abcdefghij')
        expect(await agent.openKey(v, 'correct horse', Buffer)).toBe('sk-ant-api03-abcdefghijklmnopqrstuvwxyz')
        await expect(agent.openKey(v, 'wrong', Buffer)).rejects.toThrow(/doesn't open/)
        await expect(agent.openKey({ ...v, kdf: { ...v.kdf, iterations: 100001 } }, 'correct horse', Buffer)).rejects.toThrow()
        expect(() => agent.checkKeyFile({ ...v, format: 'other' })).toThrow(/damaged/)
        expect(() => agent.checkKeyFile({ ...v, kdf: { ...v.kdf, iterations: 10 } })).toThrow(/damaged/)
    })
    it('uses 600,000 rounds by default', () => {
        expect(agent.KDF_ITERATIONS).toBe(600000)
    })
    it('recognises the shape of an API key', () => {
        expect(agent.looksLikeKey('sk-ant-api03-' + 'a'.repeat(40))).toBe(true)
        expect(agent.looksLikeKey(' sk-ant-api03-' + 'a'.repeat(40) + ' ')).toBe(true)
        expect(agent.looksLikeKey('sk-proj-123')).toBe(false)
        expect(agent.looksLikeKey('')).toBe(false)
    })
})
