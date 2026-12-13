// Link handlers (decisions.md D18). An app lists the web links it can open in its command
// meta, e.g. `urlPatterns: ['*.youtube.com/watch*', 'youtu.be/*']`, and apps that save or
// show links (Bookmarks) offer "Open in <app>" for a link that matches.
//
// A pattern is data, never code (no RegExp from apps):
//   - a host: exact (`youtu.be`), or `*.` + a domain for that domain and its subdomains;
//   - an optional path glob over the path and query (`*` = any run of characters,
//     default: any path). Hosts and paths compare case-insensitively.
// Only http(s) links match. A pattern can't cover every site: the host needs at least two
// labels, so `*`, `*.com` and `localhost` are refused and an app can't put itself on every
// link. The kernel only answers "which apps can open this link"; opening one in an app is
// always the user's pick.

export const MAX_PATTERNS = 20
export const MAX_PATTERN_LENGTH = 200
const MAX_STARS = 8

export type LinkPattern = Readonly<{ host: string; subdomains: boolean; path: string }>

const HOST_RE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)$/

/** One pattern, or null when it isn't a valid (and specific enough) pattern. */
export function parseLinkPattern(raw: unknown): LinkPattern | null {
    if (typeof raw !== 'string') return null
    const text = raw.trim().toLowerCase().replace(/^https?:\/\//, '')
    if (!text || text.length > MAX_PATTERN_LENGTH || /[\s\\#]/.test(text)) return null
    const slash = text.indexOf('/')
    const hostPart = slash < 0 ? text : text.slice(0, slash)
    const path = slash < 0 ? '/*' : text.slice(slash)
    const m = HOST_RE.exec(hostPart)
    if (!m) return null
    if ((path.match(/\*/g) || []).length > MAX_STARS) return null
    return Object.freeze({ host: m[2], subdomains: !!m[1], path })
}

/** An app's `urlPatterns` meta: the valid ones, at most MAX_PATTERNS. */
export function parseLinkPatterns(raw: unknown): LinkPattern[] {
    if (!Array.isArray(raw)) return []
    return raw.slice(0, MAX_PATTERNS).map(parseLinkPattern).filter((p): p is LinkPattern => p !== null)
}

/** `*` matches any run of characters (including none); everything else matches itself. */
export function globMatch(pattern: string, text: string): boolean {
    let p = 0, t = 0, star = -1, mark = 0
    while (t < text.length) {
        if (p < pattern.length && pattern[p] === '*') { star = p++; mark = t }
        else if (p < pattern.length && pattern[p] === text[t]) { p++; t++ }
        else if (star >= 0) { p = star + 1; t = ++mark }
        else return false
    }
    while (p < pattern.length && pattern[p] === '*') p++
    return p === pattern.length
}

/** True when the http(s) link matches one of the patterns. */
export function linkMatches(patterns: readonly LinkPattern[], url: unknown): boolean {
    if (!patterns.length || typeof url !== 'string' || url.length > 4096) return false
    let u: URL
    try { u = new URL(url) } catch (_) { return false }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase().replace(/\.$/, '')
    const target = (u.pathname + u.search).toLowerCase()
    return patterns.some((p) =>
        (host === p.host || (p.subdomains && host.endsWith('.' + p.host))) && globMatch(p.path, target))
}
