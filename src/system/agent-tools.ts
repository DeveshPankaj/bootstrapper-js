// The OS's tools for browser agents (WebMCP), without any UI: what each tool is called and takes,
// what it does, and what has to be asked first. src/system/webmcp.ts registers them with the
// browser, shows the approval dialog and keeps the log. Tests: agent-tools.test.ts.
//
// An agent acts on text it reads, and that text can be written by someone else, so:
//   - Nothing here runs a file, a command string or code (decisions.md D10): files open in their
//     viewer, apps open as from the App Drawer.
//   - System folders are never written, and only the home folder, /tmp and /mnt are.
//   - Hidden files are refused unless the user allows them: apps keep keys and tokens there.
//   - Changes wait for the user. Some things always do, whatever the setting: what could carry data
//     out (a web address, any file on another computer) and new software.
import type { PathPolicy } from '../kernel/path-policy'

export const HOME = '/home/user1'

/** read: only looks. open: changes what's on screen. change: changes files or settings. delete: can't be undone. */
export type Access = 'read' | 'open' | 'change' | 'delete'
export type AskMode = 'changes' | 'deletes' | 'never'
export type AgentSettings = { enabled: boolean; ask: AskMode; hidden: boolean; off: string[] }
export const DEFAULT_SETTINGS: AgentSettings = { enabled: true, ask: 'changes', hidden: false, off: [] }
export const ASK_MODES: readonly AskMode[] = ['changes', 'deletes', 'never']

export type Schema = {
    type?: string
    description?: string
    enum?: readonly unknown[]
    properties?: Record<string, Schema>
    required?: readonly string[]
    items?: Schema
    additionalProperties?: boolean
    minimum?: number
    maximum?: number
}

export type ToolSpec = {
    name: string
    title: string
    description: string
    inputSchema: Schema
    access: Access
    /** The result holds text the OS didn't write (files, windows): the agent is told not to trust it. */
    untrusted?: boolean
}

export type DiffLine = readonly [' ' | '+' | '-' | '…', string]
export type Plan = {
    /** What the user is asked about; undefined when it runs at once. Asked about whatever the setting:
        'outside' (data could leave the OS) and 'always' (an app's tool says so, e.g. installing). */
    ask?: 'change' | 'delete' | 'outside' | 'always'
    title: string
    detail?: string
    diff?: DiffLine[] | null
    run: (signal?: AbortSignal) => unknown | Promise<unknown>
}

export type WindowInfo = { pid: number; name: string; title: string; active: boolean; minimized: boolean }
export type AppInfo = { command: string; name: string; description?: string }

export type Env = {
    fs: any
    policy: PathPolicy
    settings: AgentSettings
    announce: (path: string) => void
    windows: () => WindowInfo[]
    apps: () => AppInfo[]
    appearance: () => { mode: string; appearance: string }
    setAppearance: (mode: string) => boolean
    viewerFor: (path: string) => string
    open: (command: string, ...args: string[]) => Promise<{ window?: number }>
    windowAction: (pid: number, action: string) => boolean
    windowText: (pid: number) => { text: string; note?: string } | null
    browser: () => string
    settingsSections: () => string[]
    /** The tool that searches the apps that aren't installed, when it's on offer. */
    findMore: () => string | undefined
    notify: (title: string, body: string) => void
    sleep: (ms: number) => Promise<void>
}

/** A problem the agent can read and act on (a wrong path, a refused folder). */
export class ToolError extends Error {}

const LIMITS = {
    entries: 200, chars: 6000, maxChars: 20000, readBytes: 5 * 1024 * 1024, writeChars: 2 * 1024 * 1024,
    searchFiles: 5000, searchBytes: 1024 * 1024, searchHits: 60, searchDepth: 12, apps: 60, waitMs: 20000, diffCells: 4_000_000,
}

const str = (description: string): Schema => ({ type: 'string', description })
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: 'object', properties, required, additionalProperties: false })
const PATH = 'Absolute path, or one starting with ~ for the home folder, e.g. ~/notes.md.'

// Descriptions stay under 500 characters, parameter ones under 150 and names under 30: agents may
// cut longer ones (developer.chrome.com/docs/ai/webmcp/secure-tools).
export const TOOLS: readonly ToolSpec[] = Object.freeze([
    {
        name: 'get_desktop', title: 'Look at the desktop', access: 'read', untrusted: true,
        description: 'Overview of this web OS: the open windows with their ids (which one is active, which are minimized), light or dark mode, and the main folders. Start here to see what is on screen.',
        inputSchema: object({}),
    },
    {
        name: 'list_apps', title: 'List the apps', access: 'read',
        description: 'The apps installed in this web OS, each with the command that opens it and what it is for. Use it to find the right app for open_app.',
        inputSchema: object({ query: str('What the app is for, in a few words, e.g. text editor. The best match comes first.') }),
    },
    {
        name: 'open_app', title: 'Open an app', access: 'open',
        description: 'Opens an installed app in a window, by its command from list_apps. To open a particular file or folder use open_path, and for a web page open_web_page.',
        inputSchema: object({ command: str('The app\'s command from list_apps, e.g. ui.terminal.') }, ['command']),
    },
    {
        name: 'manage_window', title: 'Manage a window', access: 'open',
        description: 'Brings an open window to the front, minimizes, maximizes or closes it. Apps that keep unsaved work, such as Notepad, keep it when closed.',
        inputSchema: object({ window: { type: 'integer', description: 'The window\'s id from get_desktop.' }, action: { type: 'string', enum: ['focus', 'minimize', 'maximize', 'close'], description: 'What to do with it.' } }, ['window', 'action']),
    },
    {
        name: 'read_window', title: 'Read a window', access: 'read', untrusted: true,
        description: 'The text shown in an open window, as the user sees it. Use it to find out what an app is showing. Text typed into fields is not included.',
        inputSchema: object({ window: { type: 'integer', description: 'The window\'s id from get_desktop.' }, offset: { type: 'integer', minimum: 0, description: 'Characters to skip, to read on in a long text.' } }, ['window']),
    },
    {
        name: 'list_directory', title: 'List a folder', access: 'read', untrusted: true,
        description: 'The files and folders in a folder of this web OS, with sizes and when they changed (the user\'s local time). The user\'s own files are in ~ (/home/user1), big ones in /mnt/objects.',
        inputSchema: object({ path: str(PATH), offset: { type: 'integer', minimum: 0, description: 'Entries to skip, for a folder with more than one page of them.' } }, ['path']),
    },
    {
        name: 'read_file', title: 'Read a file', access: 'read', untrusted: true,
        description: 'The text of a file in this web OS. A long file comes in parts: the result says which start_line reads on.',
        inputSchema: object({ path: str(PATH), start_line: { type: 'integer', minimum: 1, description: 'First line to read, counted from 1.' }, max_chars: { type: 'integer', minimum: 200, maximum: LIMITS.maxChars, description: `Most characters to return. ${LIMITS.chars} unless given.` } }, ['path']),
    },
    {
        name: 'search_files', title: 'Search the files', access: 'read', untrusted: true,
        description: 'Finds files whose name or text contains a phrase, in any letter case, under a folder. Returns paths with the matching lines.',
        inputSchema: object({ query: str('The text to look for.'), path: str('Folder to search in. The home folder unless given.'), names_only: { type: 'boolean', description: 'Look at file and folder names only, not inside files.' } }, ['query']),
    },
    {
        name: 'open_path', title: 'Open a file or folder', access: 'open',
        description: 'Opens a file in the app that shows its type, or a folder in the file manager, for the user to see. Scripts open in the editor and are not run.',
        inputSchema: object({ path: str(PATH) }, ['path']),
    },
    {
        name: 'open_web_page', title: 'Open a web page', access: 'open',
        description: 'Opens a web address in the browser app of this web OS. The user confirms the address first.',
        inputSchema: object({ url: str('The full address, starting with https:// or http://.') }, ['url']),
    },
    {
        name: 'write_file', title: 'Write a file', access: 'change',
        description: 'Creates a text file, replaces one, or adds to its end. Missing folders are created. The user may be asked first and sees the change. For a small change in an existing file use edit_file.',
        inputSchema: object({ path: str(PATH), content: str('The text to write.'), mode: { type: 'string', enum: ['create', 'replace', 'append'], description: 'create (the default) fails when the file exists; replace overwrites it; append adds to its end.' } }, ['path', 'content']),
    },
    {
        name: 'edit_file', title: 'Edit a file', access: 'change',
        description: 'Changes part of a text file: old_text, which must be in the file exactly once, becomes new_text. Read the file first. The user may be asked first and sees the change.',
        inputSchema: object({ path: str(PATH), old_text: str('The exact text to replace, with enough around it to be unique.'), new_text: str('What to put in its place.') }, ['path', 'old_text', 'new_text']),
    },
    {
        name: 'make_directory', title: 'Create a folder', access: 'change',
        description: 'Creates a folder, and the missing ones on the way to it.',
        inputSchema: object({ path: str(PATH) }, ['path']),
    },
    {
        name: 'move_path', title: 'Move or rename', access: 'change',
        description: 'Moves or renames a file or folder. The new path must be free.',
        inputSchema: object({ from: str('Where it is now.'), to: str('The new path, with its name.') }, ['from', 'to']),
    },
    {
        name: 'delete_path', title: 'Delete', access: 'delete',
        description: 'Deletes a file, or a folder with everything in it, for good: there is no trash. The user is asked first.',
        inputSchema: object({ path: str(PATH) }, ['path']),
    },
    {
        name: 'set_appearance', title: 'Light or dark', access: 'open',
        description: 'Switches the whole web OS to light or dark, to follow the computer (system), or to change with the time of day (time).',
        inputSchema: object({ mode: { type: 'string', enum: ['system', 'light', 'dark', 'time'], description: 'The mode to use.' } }, ['mode']),
    },
    {
        name: 'open_settings', title: 'Open Settings', access: 'open',
        description: 'Opens the Settings app, on a page if one is named, so the user can change something there.',
        inputSchema: object({ page: str('A page, e.g. 04-wallpapers. A wrong one is answered with the list.') }),
    },
    {
        name: 'show_notification', title: 'Show a notification', access: 'open',
        description: 'Shows the user a short message in the corner of the desktop, for example when something long has finished.',
        inputSchema: object({ title: str('A few words.'), body: str('One or two sentences.') }, ['title']),
    },
])
export const toolSpec = (name: string): ToolSpec | undefined => TOOLS.find((t) => t.name === name)

/** The settings, from a file: every field checked, the safe value in place of a wrong one. */
export function readSettings(v: unknown): AgentSettings {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    return {
        enabled: o.enabled !== false,
        ask: ASK_MODES.includes(o.ask as AskMode) ? (o.ask as AskMode) : DEFAULT_SETTINGS.ask,
        hidden: o.hidden === true,
        off: Array.isArray(o.off) ? [...new Set(o.off.filter((n): n is string => typeof n === 'string' && n.length <= 100))].slice(0, 500) : [],
    }
}

/** Whether the user is asked, given their setting. What leaves the OS and new software always are. */
export const mustAsk = (ask: Plan['ask'], mode: AskMode): boolean =>
    ask === 'outside' || ask === 'always' || (ask === 'change' && mode === 'changes') || (ask === 'delete' && mode !== 'never')

/** Agents don't have to follow the schema, so it's checked here. The problem in words, or null. */
export function checkInput(schema: Schema | undefined, input: unknown, at = 'input'): string | null {
    if (!schema) return null
    const type = Array.isArray(input) ? 'array' : input === null ? 'null' : typeof input
    const want = schema.type
    if (want === 'integer') { if (!Number.isInteger(input)) return `${at} must be a whole number.` }
    else if (want === 'number') { if (type !== 'number' || !Number.isFinite(input)) return `${at} must be a number.` }
    else if (want && want !== type) return `${at} must be ${want === 'string' ? 'text' : want === 'boolean' ? 'true or false' : want === 'array' ? 'a list' : 'an object'}.`
    if (schema.enum && !schema.enum.includes(input)) return `${at} must be one of: ${schema.enum.join(', ')}.`
    if (typeof input === 'number') {
        if (schema.minimum != null && input < schema.minimum) return `${at} must be at least ${schema.minimum}.`
        if (schema.maximum != null && input > schema.maximum) return `${at} must be at most ${schema.maximum}.`
    }
    if (type === 'array' && schema.items) {
        for (const [i, v] of (input as unknown[]).entries()) { const p = checkInput(schema.items, v, `${at}[${i}]`); if (p) return p }
    }
    if (type === 'object' && (schema.properties || schema.required)) {
        const o = input as Record<string, unknown>, props = schema.properties || {}
        for (const k of schema.required || []) if (!Object.prototype.hasOwnProperty.call(o, k) || o[k] === undefined) return `${k} is missing.`
        for (const [k, v] of Object.entries(o)) {
            if (!Object.prototype.hasOwnProperty.call(props, k)) { if (schema.additionalProperties === false) return `There is no field called ${k}. The fields are: ${Object.keys(props).join(', ') || '(none)'}.`; continue }
            if (v === undefined) continue
            const p = checkInput(props[k], v, k)
            if (p) return p
        }
    }
    return null
}

// ── Paths ────────────────────────────────────────────────────────────────────
export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1)
export const parentOf = (p: string) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i) }
export const tildify = (p: string) => (p === HOME ? '~' : p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p)
const join = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`)
const isHidden = (p: string) => p.split('/').some((s) => s.startsWith('.'))
/** Mounted machines and shared folders: not this computer. Object Storage is. */
const isRemote = (policy: PathPolicy, p: string) => policy.isInside('/mnt', p) && p !== '/mnt' && !policy.isInside('/mnt/objects', p)

export function resolvePath(env: Env, raw: string): string {
    const s = raw.trim()
    if (!s) throw new ToolError('The path is empty.')
    let p: string
    try { p = env.policy.normalizePath(s === '~' ? HOME : s.startsWith('~/') ? HOME + s.slice(1) : s.startsWith('/') ? s : `${HOME}/${s}`) }
    catch (e) { throw new ToolError(`That isn't a valid path: ${(e as Error).message}.`) }
    if (!env.settings.hidden && isHidden(p)) throw new ToolError(`${p} is hidden (a name starting with a dot). Apps keep keys and private data in such files, so agents can't use them unless the user allows it in Settings › Browser Agents.`)
    return p
}
function writable(env: Env, p: string): string {
    if (env.policy.isKernelOwned(p)) throw new ToolError(`${p} belongs to the system and can't be changed.`)
    if (![HOME, '/tmp', '/mnt'].some((base) => env.policy.isInside(base, p) && p !== base)) throw new ToolError(`Files can be changed only inside ${HOME}, /tmp and /mnt.`)
    return p
}

// Files on a mounted machine arrive when they're first read (EAGAIN until then).
async function whenReady<T>(env: Env, signal: AbortSignal | undefined, work: () => T): Promise<T> {
    for (let waited = 0; ; waited += 250) {
        try { return work() } catch (e) {
            const again = (e as { code?: string })?.code === 'EAGAIN' || /EAGAIN/.test(String((e as Error)?.message))
            if (!again || waited >= LIMITS.waitMs) throw e
        }
        if (signal?.aborted) throw new ToolError('Cancelled.')
        await env.sleep(250)
    }
}
const statOf = (env: Env, p: string) => { try { return env.fs.statSync(p) } catch (_) { return null } }
const mustStat = (env: Env, p: string) => { const st = statOf(env, p); if (!st) throw new ToolError(`${p} doesn't exist.`); return st }

export const formatSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`)
/** When a file changed, by the user's clock: an agent repeats it to them. */
const localTime = (t: unknown) => {
    const d = new Date(t as number), two = (n: number) => String(n).padStart(2, '0')
    return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

/** The text of a file's bytes, or null when they aren't text (a NUL in the first 8 KB). */
function decode(bytes: any): string | null {
    const n = Math.min(bytes.length, 8192)
    for (let i = 0; i < n; i++) if (bytes[i] === 0) return null
    return typeof bytes === 'string' ? bytes : bytes.toString('utf8')
}
async function readText(env: Env, p: string, signal?: AbortSignal): Promise<string> {
    const st = mustStat(env, p)
    if (st.isDirectory()) throw new ToolError(`${p} is a folder. list_directory shows what's in it.`)
    if (st.size > LIMITS.readBytes) throw new ToolError(`${p} is ${formatSize(st.size)}: only files up to ${formatSize(LIMITS.readBytes)} can be read as text.`)
    const text = decode(await whenReady(env, signal, () => env.fs.readFileSync(p)))
    if (text === null) throw new ToolError(`${p} isn't a text file (${formatSize(st.size)}). open_path shows it to the user.`)
    return text
}

// ── What a change looks like ─────────────────────────────────────────────────
const splitLines = (s: string) => { const l = s.split('\n'); if (l.length > 1 && l[l.length - 1] === '') l.pop(); return s === '' ? [] : l }
/** Changed lines with a little around them; null when there are too many to compare. */
export function diffLines(before: string, after: string, context = 2): DiffLine[] | null {
    const a = splitLines(before), b = splitLines(after)
    let s = 0, ea = a.length, eb = b.length
    while (s < ea && s < eb && a[s] === b[s]) s++
    while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb-- }
    const A = a.slice(s, ea), B = b.slice(s, eb), n = A.length, m = B.length
    if (n * m > LIMITS.diffCells) return null
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    const all: DiffLine[] = a.slice(0, s).map((t) => [' ', t] as const)
    for (let i = 0, j = 0; i < n || j < m;) {
        if (i < n && j < m && A[i] === B[j]) { all.push([' ', A[i]]); i++; j++ }
        else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) all.push(['-', A[i++]])
        else all.push(['+', B[j++]])
    }
    all.push(...a.slice(ea).map((t) => [' ', t] as const))
    const keep = all.map(() => false), out: DiffLine[] = []
    all.forEach((l, k) => { if (l[0] !== ' ') for (let d = Math.max(0, k - context); d <= Math.min(all.length - 1, k + context); d++) keep[d] = true })
    let skipped = 0
    const gap = () => { if (skipped) out.push(['…', `${skipped} unchanged line${skipped === 1 ? '' : 's'}`]); skipped = 0 }
    all.forEach((l, k) => { if (keep[k]) { gap(); out.push(l) } else skipped++ })
    if (out.length) gap()
    return out
}
// Characters that reorder or hide text, so a name can't look like another one when the user is asked.
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g
/** Text for the user to judge: what it hides shows as �. */
export const plain = (s: unknown, max = 1000): string => { const t = String(s ?? '').replace(HIDDEN_CHARS, '\ufffd'); return t.length > max ? `${t.slice(0, max)}…` : t }

// ── Tools of the apps ────────────────────────────────────────────────────────
/** The app a tool belongs to, from who registered it: '/opt/apps/pkg-manager/main.js' → 'pkg-manager'. */
export const appOf = (owner: string): string => /\/opt\/apps\/([^/]+)\//.exec(owner)?.[1] || owner.replace(/^.*\//, '').replace(/\.[a-z]+$/i, '')
/** The name agents see: the app's id, then the tool's own name. */
export const exposedName = (owner: string, name: string): string => `${appOf(owner).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}_${name}`.slice(0, 64)
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ── Finding an app ───────────────────────────────────────────────────────────
// Words that say nothing about which app is meant.
const FILLER = new Set('a an and app apps application for i in is it me my of on open or program some something that the this to ui use want which with'.split(' '))
const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
/** "editor" finds "edits", and "note" finds "notes": the same start, for most of the shorter word. */
const alike = (a: string, b: string) => { let n = 0; while (n < a.length && a[n] === b[n]) n++; return a === b || (n >= 4 && n >= 0.65 * Math.min(a.length, b.length)) }
/** The apps that fit the words, best first. A word in the name counts most; far weaker matches are left out. */
export function findApps(apps: readonly AppInfo[], query: string): AppInfo[] {
    const phrase = query.trim().toLowerCase()
    if (!phrase) return [...apps]
    const all = wordsOf(phrase), some = all.filter((w) => !FILLER.has(w)), words = some.length ? some : all
    const scored = apps.map((app) => {
        const name = wordsOf(`${app.name} ${app.command}`), about = wordsOf(app.description || '')
        let score = `${app.name} ${app.command}`.toLowerCase().includes(phrase) ? 6 : (app.description || '').toLowerCase().includes(phrase) ? 3 : 0
        for (const w of words) score += name.some((x) => alike(w, x)) ? 3 : about.some((x) => alike(w, x)) ? 1 : 0
        return { app, score }
    }).filter((x) => x.score)
    const best = Math.max(...scored.map((x) => x.score))
    return scored.filter((x) => x.score * 3 >= best).sort((a, b) => b.score - a.score || a.app.name.localeCompare(b.app.name)).map((x) => x.app)
}

// ── The tools ────────────────────────────────────────────────────────────────
type Input = Record<string, any>
const needWindow = (env: Env, pid: number): WindowInfo => {
    const w = env.windows().find((x) => x.pid === pid)
    if (!w) throw new ToolError(`There is no window ${pid}. Open now: ${env.windows().map((x) => `${x.pid} (${x.title})`).join(', ') || 'none'}.`)
    return w
}
const windowOut = (w: WindowInfo) => ({ window: w.pid, app: w.name, title: w.title, ...(w.active ? { active: true } : {}), ...(w.minimized ? { minimized: true } : {}) })

/** What a call would do, checked but not done yet. Throws ToolError when it can't be done. */
export async function planTool(name: string, input: Input, env: Env, signal?: AbortSignal): Promise<Plan> {
    const plan = await planOne(name, input, env, signal)
    // Reading from another computer, and writing to one (which carries data out), always asks.
    const remote = ['path', 'from', 'to'].some((k) => typeof input[k] === 'string' && isRemote(env.policy, resolvePath(env, input[k])))
    return remote ? { ...plan, ask: 'outside', detail: ['On another computer: a mounted machine or shared folder.', plan.detail].filter(Boolean).join('\n') } : plan
}
async function planOne(name: string, input: Input, env: Env, signal?: AbortSignal): Promise<Plan> {
    const spec = toolSpec(name)
    if (!spec) throw new ToolError(`There is no tool called ${name}.`)
    const problem = checkInput(spec.inputSchema, input)
    if (problem) throw new ToolError(problem)
    const { fs } = env
    const mkdirp = (dir: string) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur) } }

    switch (name) {
        case 'get_desktop': return {
            title: 'Look at the desktop',
            run: () => ({
                windows: env.windows().map(windowOut),
                ...env.appearance(),
                folders: { home: HOME, desktop: HOME, bigFiles: '/mnt/objects', scratch: '/tmp' },
            }),
        }
        case 'list_apps': return {
            title: 'List the apps',
            run: () => {
                const all = findApps(env.apps(), input.query || ''), more = env.findMore()
                return {
                    apps: all.slice(0, LIMITS.apps).map((a) => ({ command: a.command, name: a.name, ...(a.description ? { about: a.description.slice(0, 120) } : {}) })),
                    ...(all.length > LIMITS.apps ? { more: all.length - LIMITS.apps } : {}),
                    ...(all.length ? {} : { note: `No installed app matches. ${more ? `${more} searches the ones that can be installed.` : 'Without a query, list_apps gives them all.'}` }),
                }
            },
        }
        case 'open_app': {
            const app = env.apps().find((a) => a.command === input.command.trim())
            if (!app) throw new ToolError(`No app has the command ${JSON.stringify(input.command)}. list_apps lists them.`)
            return { title: `Open ${app.name}`, run: async () => ({ opened: app.name, ...(await env.open(app.command)) }) }
        }
        case 'manage_window': {
            const w = needWindow(env, input.window)
            const words = { focus: 'Bring to the front', minimize: 'Minimize', maximize: 'Maximize', close: 'Close' } as Record<string, string>
            return { title: `${words[input.action]}: ${w.title}`, run: () => { if (!env.windowAction(w.pid, input.action)) throw new ToolError(`${w.title} is not open any more.`); return { done: input.action, window: w.pid } } }
        }
        case 'read_window': {
            const w = needWindow(env, input.window)
            return {
                title: `Read the window ${w.title}`,
                run: () => {
                    const got = env.windowText(w.pid)
                    if (!got) throw new ToolError(`What ${w.title} shows is private or can't be read.`)
                    const from = input.offset || 0, text = got.text.slice(from, from + LIMITS.chars), rest = got.text.length - from - text.length
                    return { ...windowOut(w), text, ...(rest > 0 ? { next_offset: from + text.length, characters_left: rest } : {}), ...(got.note ? { note: got.note } : {}) }
                },
            }
        }
        case 'list_directory': {
            const p = resolvePath(env, input.path)
            return {
                title: `List ${tildify(p)}`,
                run: async () => {
                    if (!mustStat(env, p).isDirectory()) throw new ToolError(`${p} is a file. read_file reads it.`)
                    const all: string[] = (await whenReady(env, signal, () => fs.readdirSync(p))).filter((n: string) => env.settings.hidden || !n.startsWith('.'))
                        .sort((x: string, y: string) => x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' }))
                    const from = input.offset || 0, page = all.slice(from, from + LIMITS.entries)
                    return {
                        path: p, total: all.length,
                        entries: page.map((n) => { const st = statOf(env, join(p, n)); return !st ? { name: n } : st.isDirectory() ? { name: `${n}/` } : { name: n, size: formatSize(st.size), changed: localTime(st.mtime) } }),
                        ...(from + page.length < all.length ? { next_offset: from + page.length } : {}),
                    }
                },
            }
        }
        case 'read_file': {
            const p = resolvePath(env, input.path)
            return {
                title: `Read ${tildify(p)}`,
                run: async () => {
                    const lines = splitLines(await readText(env, p, signal)), max = input.max_chars || LIMITS.chars, from = input.start_line || 1
                    if (from > 1 && from > lines.length) throw new ToolError(`${p} has only ${count(lines.length, 'line')}.`)
                    const out: string[] = []
                    let size = 0, i = from - 1
                    for (; i < lines.length; i++) {
                        const line = lines[i]
                        if (out.length && size + line.length > max) break
                        out.push(line.length > max ? `${line.slice(0, max)} [… line cut]` : line)
                        size += line.length + 1
                    }
                    return { path: p, lines: lines.length, ...(from > 1 || i < lines.length ? { shown: `${from}–${i}` } : {}), text: out.join('\n'), ...(i < lines.length ? { next_start_line: i + 1 } : {}) }
                },
            }
        }
        case 'search_files': {
            const root = resolvePath(env, input.path || '~'), q = input.query.trim().toLowerCase()
            if (!q) throw new ToolError('The query is empty.')
            return {
                title: `Search ${tildify(root)} for “${input.query.slice(0, 60)}”`,
                run: async () => {
                    if (!mustStat(env, root).isDirectory()) throw new ToolError(`${root} isn't a folder.`)
                    const hits: string[] = []
                    let files = 0, stopped = false
                    const walk = async (dir: string, depth: number): Promise<void> => {
                        let names: string[] = []
                        try { names = fs.readdirSync(dir) } catch (_) { return }
                        for (const n of names.sort()) {
                            if (signal?.aborted) throw new ToolError('Cancelled.')
                            if (hits.length >= LIMITS.searchHits || files >= LIMITS.searchFiles) { stopped = true; return }
                            const p = join(dir, n)
                            // Other computers are searched only when asked for by name.
                            if ((!env.settings.hidden && n.startsWith('.')) || n === 'node_modules' || (isRemote(env.policy, p) && !isRemote(env.policy, root))) continue
                            const st = statOf(env, p)
                            if (!st) continue
                            const isDir = st.isDirectory()
                            if (n.toLowerCase().includes(q)) hits.push(isDir ? `${p}/` : p)
                            if (isDir) { if (depth < LIMITS.searchDepth) await walk(p, depth + 1); else stopped = true; continue }
                            if (++files % 200 === 0) await env.sleep(0)
                            if (input.names_only || st.size > LIMITS.searchBytes) continue
                            let text: string | null = null
                            try { text = decode(fs.readFileSync(p)) } catch (_) { /* not here yet, or gone */ }
                            if (!text || !text.toLowerCase().includes(q)) continue
                            let shown = 0
                            text.split('\n').some((line, k) => { if (line.toLowerCase().includes(q)) { hits.push(`${p}:${k + 1}: ${line.trim().slice(0, 160)}`); shown++ } return shown >= 3 || hits.length >= LIMITS.searchHits })
                        }
                    }
                    await walk(root, 0)
                    return { query: input.query, under: root, matches: hits, ...(stopped ? { note: 'Stopped early: search a smaller folder, or a longer phrase, for the rest.' } : {}) }
                },
            }
        }
        case 'open_path': {
            const p = resolvePath(env, input.path)
            mustStat(env, p)
            const viewer = env.viewerFor(p), app = env.apps().find((a) => a.command === viewer)
            return { title: `Open ${tildify(p)}`, run: async () => ({ opened: p, in: app ? app.name : viewer, ...(await env.open(viewer, p)) }) }
        }
        case 'open_web_page': {
            let url: URL
            try { url = new URL(input.url.trim()) } catch (_) { throw new ToolError('That isn\'t a full web address, such as https://example.com/.') }
            if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ToolError('Only https:// and http:// addresses can be opened.')
            if (url.username || url.password) throw new ToolError('An address with a user name or password in it can\'t be opened.')
            return { ask: 'outside', title: `Open ${url.host}`, detail: url.href.slice(0, 1000), run: async () => ({ opened: url.href, ...(await env.open(env.browser(), url.href)) }) }
        }
        case 'write_file': {
            const p = writable(env, resolvePath(env, input.path)), mode = input.mode || 'create', st = statOf(env, p)
            if (input.content.length > LIMITS.writeChars) throw new ToolError('That is more than 2 million characters. Write it in smaller files.')
            if (st && st.isDirectory()) throw new ToolError(`${p} is a folder.`)
            if (st && mode === 'create') throw new ToolError(`${p} already exists. Use mode replace or append, or edit_file.`)
            const before = st ? await readText(env, p, signal) : '', after = mode === 'append' ? before + input.content : input.content
            const lines = splitLines(after).length
            return {
                ask: 'change', title: `${st ? (mode === 'append' ? 'Add to' : 'Replace') : 'Create'} ${tildify(p)}`,
                detail: st ? `${count(splitLines(before).length, 'line')} → ${count(lines, 'line')}` : `A new file of ${count(lines, 'line')}`, diff: diffLines(before, after),
                run: async () => {
                    const now = statOf(env, p) ? await readText(env, p, signal) : ''
                    if (now !== before || !!statOf(env, p) !== !!st) throw new ToolError(`${p} changed in the meantime. Read it again.`)
                    mkdirp(parentOf(p)); fs.writeFileSync(p, after); env.announce(p)
                    return { [st ? 'changed' : 'created']: p, lines }
                },
            }
        }
        case 'edit_file': {
            const p = writable(env, resolvePath(env, input.path)), before = await readText(env, p, signal)
            if (!input.old_text) throw new ToolError('old_text is empty.')
            const found = before.split(input.old_text).length - 1
            if (!found) throw new ToolError(`old_text isn't in ${p}. Read the file again and copy it exactly.`)
            if (found > 1) throw new ToolError(`old_text is in ${p} ${found} times. Include more of the text around it.`)
            const after = before.replace(input.old_text, () => input.new_text)
            if (after === before) throw new ToolError('That changes nothing.')
            return {
                ask: 'change', title: `Edit ${tildify(p)}`, diff: diffLines(before, after),
                run: async () => {
                    if (await readText(env, p, signal) !== before) throw new ToolError(`${p} changed in the meantime. Read it again.`)
                    fs.writeFileSync(p, after); env.announce(p)
                    return { changed: p }
                },
            }
        }
        case 'make_directory': {
            const p = writable(env, resolvePath(env, input.path))
            if (statOf(env, p)) throw new ToolError(`${p} already exists.`)
            return { ask: 'change', title: `Create the folder ${tildify(p)}`, run: () => { mkdirp(p); env.announce(p); return { created: p } } }
        }
        case 'move_path': {
            const from = writable(env, resolvePath(env, input.from)), to = writable(env, resolvePath(env, input.to))
            mustStat(env, from)
            const check = () => {
                if (statOf(env, to)) throw new ToolError(`${to} already exists.`)
                if (!statOf(env, parentOf(to))?.isDirectory()) throw new ToolError(`The folder ${parentOf(to)} doesn't exist. make_directory creates it.`)
            }
            check()
            if (env.policy.isInside(from, to)) throw new ToolError('A folder can\'t be moved into itself.')
            const mountOf = (p: string) => (env.policy.isInside('/mnt', p) ? p.split('/').slice(0, 4).join('/') : env.policy.isInside('/tmp', p) ? '/tmp' : '/')
            if (mountOf(from) !== mountOf(to)) throw new ToolError('Moving between storage areas isn\'t possible here. The user can do it in Files.')
            return {
                ask: 'change', title: parentOf(from) === parentOf(to) ? `Rename ${tildify(from)} to ${baseName(to)}` : `Move ${tildify(from)} to ${tildify(to)}`,
                run: () => { check(); fs.renameSync(from, to); env.announce(from); env.announce(to); return { moved: from, to } },
            }
        }
        case 'delete_path': {
            const p = writable(env, resolvePath(env, input.path)), st = mustStat(env, p)
            // The folders the OS mounts things in aren't the user's files.
            if (/^\/mnt\/[^/]+$/.test(p) || /^\/mnt\/objects\/[^/]+$/.test(p)) throw new ToolError(`${p} is a mount, not a folder. The user can remove it in Files.`)
            const inside = (dir: string): number => { let n = 0; for (const name of fs.readdirSync(dir)) { const s = statOf(env, join(dir, name)); n += s && s.isDirectory() ? inside(join(dir, name)) : 1 } return n }
            const remove = (path: string) => { if (fs.statSync(path).isDirectory()) { for (const n of fs.readdirSync(path)) remove(join(path, n)); fs.rmdirSync(path) } else fs.unlinkSync(path) }
            const files = st.isDirectory() ? inside(p) : 0
            return {
                ask: 'delete', title: `Delete ${tildify(p)}`, detail: st.isDirectory() ? `The folder and the ${count(files, 'file')} in it. This can't be undone.` : `${formatSize(st.size)}. This can't be undone.`,
                run: () => {
                    if (st.isDirectory() && inside(p) !== files) throw new ToolError(`${p} changed in the meantime. Look at it again.`)
                    remove(p); env.announce(p)
                    return { deleted: p, ...(st.isDirectory() ? { files } : {}) }
                },
            }
        }
        case 'set_appearance': return { title: `Appearance: ${input.mode}`, run: () => { if (!env.setAppearance(input.mode)) throw new ToolError('The appearance couldn\'t be changed.'); return env.appearance() } }
        case 'open_settings': {
            const page = (input.page || '').trim(), all = env.settingsSections()
            if (page && !all.includes(page)) throw new ToolError(`There is no Settings page ${JSON.stringify(page)}. The pages: ${all.join(', ')}.`)
            return { title: page ? `Open Settings › ${page}` : 'Open Settings', run: async () => ({ opened: page ? `Settings: ${page}` : 'Settings', ...(await (page ? env.open('ui.settings', page) : env.open('ui.settings'))) }) }
        }
        case 'show_notification': return { title: 'Show a notification', run: () => { env.notify(input.title.slice(0, 120), (input.body || '').slice(0, 500)); return { shown: true } } }
        default: throw new ToolError(`There is no tool called ${name}.`)
    }
}
