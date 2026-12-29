// WebMCP: lets a browser's agent use the OS through tools instead of guessing at the screen.
// https://github.com/webmachinelearning/webmcp · documentation/features/webmcp.md
//
// This registers the OS's tools (./agent-tools.ts) and the ones apps offer
// (host.registerAgentTool) with `document.modelContext`, and runs their calls: input check, the
// user's approval (./agent-approval.ts), a log for Settings › Browser Agents. Browsers without
// WebMCP get nothing: no tools, no code run.
//
// Tools go only to the browser's own agent and this origin. `exposedTo` is never used, so other
// sites can't see them, and sandboxed pages have an opaque origin and can't either.
import { whenStarted, type AgentTool, type Host } from '@shared/index'
import { askUser, closeAsk } from './agent-approval'
import {
    ASK_MODES, checkInput, exposedName, appOf, mustAsk, plain, planTool, readSettings, toolSpec, ToolError, TOOLS,
    type Access, type AgentSettings, type AppInfo, type Env, type Plan, type Schema, type WindowInfo,
} from './agent-tools'

const SETTINGS_PATH = '/etc/webmcp.json'
const MAX_LOG = 100
const MAX_RESULT = 60_000
/** How long the next change waits for the one before it to be made, and how long an app may take to describe a call. */
const MAX_HOLD = 20_000
/** Windows an agent can't read: they show secrets. An app says so with `meta.private: true`. */
const PRIVATE_APPS = ['ui.totp-auth']
export const TOOLS_READY_EVENT = 'wos:agent-tools-ready'
/** App Manager's tool, which list_apps points to when nothing installed fits. */
const FIND_MORE = 'pkg_manager_find_apps'

type Definition = { name: string; title: string; description: string; inputSchema: Schema; access: Access; untrusted?: boolean; app?: string; tool?: AgentTool }
type LogEntry = { at: number; tool: string; title: string; result: 'running' | 'done' | 'failed' | 'declined'; asked: boolean; error?: string }
type ModelContext = { registerTool: (tool: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<void> | void }

export function modelContextOf(win: Window): ModelContext | null {
    // Before Chrome 150 it was on `navigator`.
    const mc = (win.document as any).modelContext || (win.navigator as any).modelContext
    return mc && typeof mc.registerTool === 'function' ? mc : null
}

// ── What a window shows ──────────────────────────────────────────────────────
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'INPUT', 'TEXTAREA', 'SELECT'])
const MAX_NODES = 30_000, MAX_TEXT = 300_000
/** The visible text of a page, a line per block. Icon fonts are left out; an icon button gives its label. */
function pageText(win: Window, budget: { nodes: number; chars: number }): string {
    const out: string[] = []
    let line = ''
    const flush = () => { const t = line.replace(/[ \t\u00a0]+/g, ' ').trim(); if (t) { out.push(t); budget.chars -= t.length } line = '' }
    const walk = (el: Element) => {
        if (--budget.nodes < 0 || budget.chars < 0) return
        const cs = win.getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden' || /Material (Symbols|Icons)/i.test(cs.fontFamily)) return
        const block = !/^(inline|contents)/.test(cs.display), pre = cs.whiteSpace.startsWith('pre')
        if (block) flush()
        const label = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()
        const before = out.length, had = line.length
        for (const n of Array.from(el.childNodes)) {
            if (n.nodeType === 3) { const t = n.nodeValue || ''; if (pre) t.split('\n').forEach((part, i) => { if (i) flush(); line += part }); else line += t.replace(/\s+/g, ' ') }
            else if (n.nodeType === 1 && !SKIP.has((n as Element).tagName.toUpperCase())) walk(n as Element)
        }
        if (label && out.length === before && !line.slice(had).trim() && /^(BUTTON|A)$/.test(el.tagName)) line += ` [${label}] `
        if (block) flush()
    }
    if (win.document.body) walk(win.document.body)
    flush()
    return out.join('\n')
}

export function startWebMcp(host: Host, win: Window = window): void {
    const fs = host.getFS() as any, policy = host.pathPolicy
    const context = modelContextOf(win)
    let settings: AgentSettings = (() => { try { return readSettings(JSON.parse(String(fs.readFileSync(SETTINGS_PATH, 'utf8')))) } catch (_) { return readSettings(null) } })()
    let changesAllowed = false, announced = false
    const log: LogEntry[] = []
    const problems = new Map<string, string>()

    const commands = () => { let list: any[] = []; host.commands$.subscribe((c) => { list = c as any[] }).unsubscribe(); return list }
    const windows = (): WindowInfo[] => ((host.callCommand('process.list') as any) || []).map((w: any) => ({ pid: w.pid, name: w.name, title: w.title || String(host.getCommand(w.name)?.meta?.title || w.name), active: !!w.active, minimized: !!w.minimized }))
    const announce = (path: string) => win.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path } }))

    // The launcher's rule (App Drawer, Spotlight): a title, an icon and not `callable: false`.
    const apps = (): AppInfo[] => {
        let installed: any[] = []
        try { const l = host.getCommand('pkg.installed-apps')?.exec() as any; if (Array.isArray(l)) installed = l } catch (_) { /* the loader isn't in */ }
        const seen = new Set<string>()
        return commands().filter((c) => c.meta?.title && c.meta?.icon && c.meta?.callable !== false && !seen.has(c.name) && seen.add(c.name))
            .map((c) => ({ command: c.name, name: plain(c.meta.title, 80), description: plain(c.meta.description || installed.find((a) => a?.commandName === c.name)?.description || '', 200) || undefined }))
            .sort((a, b) => a.name.localeCompare(b.name))
    }
    const open = async (name: string, ...args: string[]): Promise<{ window?: number }> => {
        const before = new Set(windows().map((w) => w.pid))
        const handle = (!args.length && host.getCommand(name)?.meta?.callable === true ? await host.callCommand(name) : await host.openWindow(name, ...args)) as any
        await sleep(400) // the window draws itself
        const pid = typeof handle?.pid === 'number' ? handle.pid : windows().find((w) => !before.has(w.pid))?.pid
        return pid === undefined ? {} : { window: pid }
    }
    const sleep = (ms: number) => new Promise<void>((ok) => win.setTimeout(ok, ms))
    const windowText = (pid: number): { text: string; note?: string } | null => {
        const w = windows().find((x) => x.pid === pid), box = win.document.querySelector(`.window[data-pid="${Number(pid)}"]`)
        if (!w || !box) return null
        if (PRIVATE_APPS.includes(w.name) || host.getCommand(w.name)?.meta?.private === true) return null
        if (w.minimized) throw new ToolError(`${w.title} is minimized. manage_window can bring it to the front first.`)
        const parts: string[] = [], budget = { nodes: MAX_NODES, chars: MAX_TEXT }
        let closed = false
        const visit = (frame: HTMLIFrameElement, depth: number) => {
            let inner: Window | null = null
            try { inner = frame.contentWindow; void inner!.document.body } catch (_) { closed = true; return }
            if (!inner?.document) { closed = true; return }
            const text = pageText(inner, budget)
            if (text) parts.push(text)
            if (depth < 4) inner.document.querySelectorAll('iframe').forEach((f) => { if (f.getClientRects().length) visit(f, depth + 1) })
        }
        box.querySelectorAll('iframe').forEach((f) => visit(f, 0))
        return { text: parts.join('\n\n'), ...(closed ? { note: 'Part of the window is a separate page that can\'t be read here.' } : {}) }
    }
    const env = (): Env => ({
        fs, policy, settings, announce, windows, apps, open, windowText, sleep,
        appearance: () => host.callCommand('get-appearance-mode') as any,
        setAppearance: (mode) => host.callCommand('set-appearance-mode', mode) as any === true,
        viewerFor: (p) => host.getViewerCommand(p),
        windowAction: (pid, action) => {
            if (!windows().some((w) => w.pid === pid)) return false
            const command = { focus: 'process.focus', minimize: 'process.minimize', maximize: 'process.maximize', close: 'process.kill' }[action]
            if (!command) return false
            host.callCommand(command, pid)
            if (action === 'maximize') host.callCommand('process.focus', pid)
            return true
        },
        browser: () => (host.getCommand('ui.web-browser') ? 'ui.web-browser' : 'ui.iframe'),
        settingsSections: () => { try { return fs.readdirSync('/etc/settings').filter((n: string) => n.endsWith('.js') && host.metaSha256(`/etc/settings/${n}`)).map((n: string) => n.slice(0, -3)).sort() } catch (_) { return [] } },
        findMore: () => (isOn(FIND_MORE) && definitions().some((d) => d.name === FIND_MORE) ? FIND_MORE : undefined),
        notify: (title, body) => { host.callCommand('notify', { title: `Browser agent: ${plain(title)}`, body: plain(body) }) },
    })

    // ── The tools on offer ───────────────────────────────────────────────────
    let appTools: readonly AgentTool[] = []
    const isOn = (name: string) => settings.enabled && !settings.off.includes(name)
    const definitions = (): Definition[] => {
        const all = new Map<string, Definition>(TOOLS.map((t) => [t.name, { ...t }]))
        for (const t of appTools) {
            const name = exposedName(t.owner, t.name)
            if (toolSpec(name)) continue
            all.set(name, { name, title: plain(t.title || t.name, 80), description: t.description.slice(0, 500), inputSchema: (t.inputSchema as Schema) || { type: 'object', properties: {} }, access: t.access, untrusted: t.untrusted, app: appOf(t.owner), tool: t })
        }
        return [...all.values()]
    }
    // An app that never answers may not hold up the changes after it.
    const inTime = <T>(answer: T | Promise<T>): Promise<T> => new Promise((ok, no) => {
        const timer = win.setTimeout(() => no(new ToolError('The app took too long to answer.')), MAX_HOLD)
        Promise.resolve(answer).then(ok, no).finally(() => win.clearTimeout(timer))
    })
    const planAppTool = async (d: Definition, input: any, signal?: AbortSignal): Promise<Plan> => {
        const t = d.tool!
        if (t.owner.includes(`/opt/apps/${d.app}/`) && !fs.existsSync(`/opt/apps/${d.app}`)) throw new ToolError(`The app ${d.app} isn't installed any more.`)
        const problem = checkInput(d.inputSchema, input)
        if (problem) throw new ToolError(problem)
        const said = await inTime(t.describe?.(input))
        return {
            ask: t.alwaysAsk ? 'always' : t.access === 'change' || t.access === 'delete' ? t.access : undefined,
            title: said?.title || d.title, detail: said?.detail,
            run: () => t.execute(input, { signal }),
        }
    }

    // One at a time, in the order they came. The next one waits until this one is done, because it
    // may be about the same file; `free` lets it go on sooner.
    let last: Promise<unknown> = Promise.resolve()
    const inTurn = <T>(work: (free: () => void) => Promise<T>): Promise<T> => {
        let free = () => {}
        const before = last
        last = new Promise<void>((ok) => { free = ok })
        return before.then(() => work(free)).finally(free)
    }

    const call = async (name: string, rawInput: unknown, signal?: AbortSignal): Promise<unknown> => {
        const entry: LogEntry = { at: Date.now(), tool: name, title: name, result: 'running', asked: false }
        log.unshift(entry); log.length = Math.min(log.length, MAX_LOG)
        try {
            await host.whenLandingReady()
            await whenStarted()
            const input = rawInput === undefined || rawInput === null ? {} : rawInput
            const find = () => { const d = isOn(name) && definitions().find((x) => x.name === name); if (!d) throw new ToolError(`${name} is turned off.`); entry.title = d.title; return d }
            const makePlan = async (): Promise<Plan> => {
                const def = find(), plan = def.tool ? await planAppTool(def, input, signal) : await planTool(name, input as Record<string, unknown>, env(), signal)
                entry.title = plain(plan.title, 200)
                return plan
            }
            const asks = (plan: Plan) => mustAsk(plan.ask, settings.ask) && !(plan.ask === 'change' && changesAllowed)
            const carryOut = async (plan: Plan): Promise<unknown> => {
                // The last moment a cancel stops it: from here on it's done.
                if (signal?.aborted) throw new ToolError('Cancelled.')
                const text = JSON.stringify((await plan.run(signal)) ?? { done: true })
                entry.result = 'done'
                return text.length > MAX_RESULT ? { note: 'The result was too long and is cut.', text: text.slice(0, MAX_RESULT) } : JSON.parse(text)
            }
            const declined = (error: string) => { entry.result = 'declined'; return { error } }

            const access = find().access, changes = access === 'change' || access === 'delete'
            if (!announced) {
                announced = true
                host.callCommand('notify', { title: 'A browser agent is using this desktop', body: 'Settings › Browser Agents shows what it does.', duration: 6000 })
            }
            // Reading and opening don't wait, unless the user has to be asked.
            if (!changes) { const plan = await makePlan(); if (!asks(plan)) return await carryOut(plan) }
            // Changes are worked out in their turn, also those nobody is asked about: the one before
            // may be to the same file. So what the user sees is what will be done, several edits to one
            // file can come together, and a write never overtakes a delete that's still being asked about.
            return await inTurn(async (free) => {
                if (signal?.aborted) return declined('Cancelled.')
                const plan = await makePlan()
                if (asks(plan)) {
                    entry.asked = true
                    const answer = await askUser(win, { title: plan.title, detail: plan.detail, diff: plan.diff, danger: access === 'delete', session: plan.ask === 'change' }, signal)
                    if (answer === 'session') changesAllowed = true
                    if (answer === 'deny') return declined(signal?.aborted ? 'Cancelled.' : 'The user said no. Don\'t try it again unless they ask for it.')
                }
                win.setTimeout(free, MAX_HOLD)
                return await carryOut(plan)
            })
        } catch (e) {
            entry.result = 'failed'
            entry.error = plain((e as Error)?.message || e, 300)
            if (!(e instanceof ToolError)) console.warn(`[webmcp] ${name} failed:`, e)
            return { error: plain((e as Error)?.message || e, 1000) }
        }
    }

    // ── With the browser ─────────────────────────────────────────────────────
    const registered = new Map<string, { key: string; tool?: AgentTool; off: AbortController }>()
    const sync = () => {
        if (!context) return
        const wanted = new Map((settings.enabled ? definitions().filter((d) => !settings.off.includes(d.name)) : []).map((d) => [d.name, d]))
        for (const [name, r] of registered) {
            const d = wanted.get(name)
            if (!d || r.key !== JSON.stringify([d.title, d.description, d.inputSchema, d.access, d.untrusted])) { r.off.abort(); registered.delete(name) }
        }
        for (const [name, d] of wanted) {
            if (registered.has(name)) continue
            const off = new AbortController()
            registered.set(name, { key: JSON.stringify([d.title, d.description, d.inputSchema, d.access, d.untrusted]), off })
            problems.delete(name)
            // A refused definition (an app's odd schema) costs that tool, not the others.
            Promise.resolve().then(() => context.registerTool({
                name, title: d.title, description: d.description, inputSchema: JSON.parse(JSON.stringify(d.inputSchema)),
                annotations: { readOnlyHint: d.access === 'read', untrustedContentHint: !!d.untrusted, consequentialHint: d.access === 'delete' },
                execute: (input: unknown, client?: { signal?: AbortSignal }) => call(name, input, client?.signal),
            }, { signal: off.signal })).catch((e) => { if (!off.signal.aborted) { problems.set(name, String(e?.message || e)); registered.delete(name); console.warn(`[webmcp] ${name} was not registered:`, e) } })
        }
    }
    host.agentTools$.subscribe((list) => { appTools = list; sync() })

    const status = () => ({
        supported: !!context, settings: { ...settings, off: [...settings.off] }, changesAllowed,
        tools: definitions().map((d) => ({ name: d.name, title: d.title, description: d.description, access: d.access, app: d.app, on: settings.enabled && !settings.off.includes(d.name), problem: problems.get(d.name) })),
        log: log.map((l) => ({ ...l })),
    })
    host.registerCommand('webmcp.status', status)
    host.registerCommand('webmcp.configure', (patch: unknown) => {
        const p = (patch && typeof patch === 'object' ? patch : {}) as Partial<AgentSettings> & { changesAllowed?: boolean }
        if (p.ask !== undefined && !ASK_MODES.includes(p.ask)) throw new Error('webmcp.configure: ask must be changes, deletes or never')
        settings = readSettings({ ...settings, ...p })
        if (p.changesAllowed === false || !settings.enabled) changesAllowed = false
        if (!settings.enabled) closeAsk()
        try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)) } catch (e) { console.error('[webmcp] the settings could not be saved:', e) }
        sync()
        return status()
    })

    // The browser waits for this before it reads the tools (src/index.ts, waitForToolsUntil).
    host.whenLandingReady().then(whenStarted).finally(() => win.dispatchEvent(new Event(TOOLS_READY_EVENT)))
}
