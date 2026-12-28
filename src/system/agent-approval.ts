// The question a browser agent's tool waits on: what it wants to do, with the lines that change.
// Drawn on the desktop over everything, in plain DOM. All of it is text from elsewhere, so it goes
// in as text, with hidden and reordering characters made visible (plain()).
//
// Test selectors: .wos-agent-ask, [data-action="allow" | "session" | "deny"].
import { plain, type DiffLine } from './agent-tools'

export type Question = { title: string; detail?: string; diff?: DiffLine[] | null; danger?: boolean; session?: boolean }
export type Answer = 'allow' | 'session' | 'deny'

const MAX_LINES = 400
/** Keys and clicks meant for what was there before don't answer the question. */
const SETTLE_MS = 450

const CSS = `
.wos-agent-ask { position: fixed; inset: 0; z-index: 100000; display: grid; place-items: center; background: rgba(0,0,0,0.28); font: 13px/1.45 var(--vs-font, -apple-system, sans-serif); color: var(--vs-text, #fff); animation: wos-agent-in .16s ease-out; }
@keyframes wos-agent-in { from { opacity: 0 } }
.wos-agent-ask .aa-box { box-sizing: border-box; width: min(calc(100vw - 32px), 560px); max-height: calc(100vh - 48px); display: flex; flex-direction: column; gap: 14px; padding: 22px; border-radius: 24px; outline: none; background: var(--vs-dialog-bg, rgba(54,54,60,0.92)); backdrop-filter: blur(40px) saturate(170%); -webkit-backdrop-filter: blur(40px) saturate(170%); box-shadow: 0 30px 80px rgba(0,0,0,0.38), inset 0 0 0 1px var(--vs-stroke, rgba(255,255,255,0.13)); }
.wos-agent-ask .aa-head { display: flex; gap: 14px; align-items: flex-start; }
.wos-agent-ask .aa-icon { flex: none; width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center; background: var(--vs-fill-2, rgba(255,255,255,0.13)); }
.wos-agent-ask .aa-icon svg { width: 22px; height: 22px; }
.wos-agent-ask .aa-who { color: var(--vs-text-2, rgba(255,255,255,0.66)); font-size: 12px; }
.wos-agent-ask .aa-title { font-size: 16px; font-weight: 600; margin-top: 2px; overflow-wrap: anywhere; }
.wos-agent-ask .aa-detail { margin-top: 4px; color: var(--vs-text-2, rgba(255,255,255,0.66)); overflow-wrap: anywhere; white-space: pre-line; max-height: 30vh; overflow: auto; }
.wos-agent-ask .aa-diff { flex: 0 1 auto; min-height: 60px; overflow: auto; border-radius: 14px; background: var(--vs-recessed, rgba(0,0,0,0.2)); padding: 8px 0; font: 12px/1.55 var(--vs-mono, ui-monospace, monospace); }
.wos-agent-ask .aa-line { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0 12px 0 28px; text-indent: -16px; }
.wos-agent-ask .aa-line.add { background: color-mix(in srgb, var(--vs-success, #5ee28a) 18%, transparent); }
.wos-agent-ask .aa-line.del { background: color-mix(in srgb, var(--vs-danger, #ff7a70) 18%, transparent); }
.wos-agent-ask .aa-line.gap { color: var(--vs-text-3, rgba(255,255,255,0.44)); }
.wos-agent-ask .aa-buttons { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.wos-agent-ask button { font: inherit; font-weight: 500; color: inherit; border: 0; border-radius: 999px; padding: 8px 16px; background: var(--vs-fill-2, rgba(255,255,255,0.13)); cursor: pointer; }
.wos-agent-ask button:hover { filter: brightness(1.12); }
.wos-agent-ask button:focus-visible { outline: 2px solid var(--vs-link, #7cc7ff); outline-offset: 2px; }
.wos-agent-ask button.main { background: var(--vs-strong, #fff); color: var(--vs-on-strong, #1c1c1e); }
.wos-agent-ask button.main.danger { background: var(--vs-danger, #ff7a70); color: #fff; }
:root:not([data-appearance="light"]) .wos-agent-ask button.main.danger { color: #1c1c1e; }
.wos-agent-ask .aa-session { margin-right: auto; }
`
// A robot head, drawn here so the question doesn't wait for the icon font.
const ICON = 'M12 3v3M7 6h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3zM9 11.5v1.5M15 11.5v1.5M9.5 16h5M1.5 11v3M22.5 11v3'

let current: ((answer: Answer) => void) | null = null
/** Takes the open question away, answered no. */
export const closeAsk = (): void => current?.('deny')

export function askUser(win: Window, q: Question, signal?: AbortSignal): Promise<Answer> {
    closeAsk()
    const doc = win.document
    const el = (tag: string, cls = '', text = '') => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e }
    return new Promise((resolve) => {
        const layer = el('div', 'wos-agent-ask'), box = el('div', 'aa-box'), shown = Date.now(), before = doc.activeElement as HTMLElement | null
        const style = el('style'); style.textContent = CSS
        box.tabIndex = -1
        box.setAttribute('role', 'alertdialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-labelledby', 'wos-agent-ask-title')
        const done = (answer: Answer) => {
            if (current !== done) return
            current = null
            signal?.removeEventListener('abort', cancel)
            doc.removeEventListener('keydown', onKey, true)
            layer.remove()
            try { before?.focus?.() } catch (_) { /* gone */ }
            resolve(answer)
        }
        const cancel = () => done('deny')
        const early = () => Date.now() - shown < SETTLE_MS
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!early()) done('deny'); return }
            // Keep Tab inside.
            if (e.key === 'Tab') {
                const all = Array.from(box.querySelectorAll('button')), at = all.indexOf(doc.activeElement as HTMLButtonElement)
                e.preventDefault(); e.stopPropagation()
                all[(at + (e.shiftKey ? -1 : 1) + all.length) % all.length]?.focus()
            }
        }
        const button = (label: string, action: Answer, cls = '') => {
            const b = el('button', cls, label) as HTMLButtonElement
            b.type = 'button'; b.dataset.action = action
            b.addEventListener('click', () => { if (!early()) done(action) })
            return b
        }

        const head = el('div', 'aa-head'), icon = el('div', 'aa-icon'), words = el('div')
        const NS = 'http://www.w3.org/2000/svg', svg = doc.createElementNS(NS, 'svg'), path = doc.createElementNS(NS, 'path')
        svg.setAttribute('viewBox', '0 0 24 24'); path.setAttribute('d', ICON)
        for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.6'], ['stroke-linecap', 'round']]) path.setAttribute(k, v)
        svg.appendChild(path); icon.appendChild(svg)
        const title = el('div', 'aa-title', plain(q.title, 500)); title.id = 'wos-agent-ask-title'
        words.append(el('div', 'aa-who', 'A browser agent wants to:'), title)
        words.style.minWidth = '0'
        if (q.detail) words.append(el('div', 'aa-detail', plain(q.detail, 2000)))
        head.append(icon, words); box.append(head)
        if (q.diff?.length) {
            const diff = el('div', 'aa-diff')
            for (const [kind, text] of q.diff.slice(0, MAX_LINES)) diff.append(el('div', `aa-line ${kind === '+' ? 'add' : kind === '-' ? 'del' : kind === '…' ? 'gap' : ''}`, `${kind} ${plain(text, 2000)}`))
            if (q.diff.length > MAX_LINES) diff.append(el('div', 'aa-line gap', `… ${q.diff.length - MAX_LINES} more lines that aren't shown`))
            diff.tabIndex = 0
            box.append(diff)
        } else if (q.diff === null) box.append(el('div', 'aa-detail', 'The change is too large to show here.'))
        const buttons = el('div', 'aa-buttons')
        if (q.session) buttons.append(button('Allow changes until reload', 'session', 'aa-session'))
        buttons.append(button('Don’t allow', 'deny'), button('Allow', 'allow', `main${q.danger ? ' danger' : ''}`))
        box.append(buttons)
        layer.append(style, box); doc.body.append(layer)

        current = done
        doc.addEventListener('keydown', onKey, true)
        signal?.addEventListener('abort', cancel)
        if (signal?.aborted) cancel()
        else { win.focus(); box.focus() }
    })
}
