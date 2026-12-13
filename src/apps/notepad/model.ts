// Pure helpers for Notepad (no DOM, no React): paths, file kinds and icons, languages,
// fuzzy matching for Go to File, text search, indentation and line endings.
// Unit tests: model.test.ts.

export const HOME = '/home/user1'

// ── Paths ────────────────────────────────────────────────────────────────────
export const baseName = (p: string): string => String(p || '').split('/').filter(Boolean).pop() || '/'
export const dirName = (p: string): string => {
    const s = String(p || '')
    const i = s.lastIndexOf('/')
    return i > 0 ? s.slice(0, i) : '/'
}
export const joinPath = (dir: string, name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`)
export const isInside = (base: string, p: string): boolean =>
    base === '/' ? p.startsWith('/') : p === base || p.startsWith(`${base}/`)
export const relativeTo = (base: string | null, p: string): string => {
    if (!base) return tildify(p)
    if (p === base) return baseName(p)
    return isInside(base, p) ? p.slice(base === '/' ? 1 : base.length + 1) : tildify(p)
}
export const tildify = (p: string): string =>
    p === HOME ? '~' : p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p
export const extOf = (name: string): string => {
    const n = baseName(name).toLowerCase()
    const i = n.lastIndexOf('.')
    return i > 0 ? n.slice(i + 1) : ''
}
/** A file or folder name someone can type: no slashes, not . or .., no control characters. */
export const isValidName = (name: string): boolean =>
    !!name && name.length <= 255 && name !== '.' && name !== '..' && !/[/\\\u0000-\u001f]/.test(name)

// ── Kinds ────────────────────────────────────────────────────────────────────
export const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'])
const BINARY_EXTS = new Set([
    ...IMAGE_EXTS, 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'mp4', 'webm', 'mov', 'mkv', 'avi',
    'pdf', 'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'bz2', 'xz', 'db', 'sqlite', 'sqlite3', 'db3', 'wasm',
    'woff', 'woff2', 'ttf', 'otf', 'eot', 'exe', 'dll', 'so', 'dylib', 'bin', 'class', 'jar', 'pyc', 'onnx',
    'psd', 'xls', 'xlsx', 'doc', 'docx', 'ppt', 'pptx', 'iso', 'dmg', 'img',
])
export const isImageName = (name: string): boolean => IMAGE_EXTS.has(extOf(name))
export const isBinaryName = (name: string): boolean => BINARY_EXTS.has(extOf(name))
/** True when the bytes look like binary data (a zero byte in the first 8 KB). */
export const looksBinary = (bytes: ArrayLike<number>): boolean => {
    const n = Math.min(bytes.length, 8000)
    for (let i = 0; i < n; i++) if (bytes[i] === 0) return true
    return false
}

// ── Icons ────────────────────────────────────────────────────────────────────
// Either a Material Symbols ligature (`glyph`) or a short badge (`text`), in a colour
// for dark glass and one for light glass.
export type FileIcon = { glyph?: string; text?: string; dark: string; light: string; label: string }
const badge = (text: string, dark: string, light: string, label: string): FileIcon => ({ text, dark, light, label })
const glyph = (name: string, dark: string, light: string, label: string): FileIcon => ({ glyph: name, dark, light, label })

const ICONS: Record<string, FileIcon> = {}
const add = (exts: string[], icon: FileIcon) => exts.forEach(e => { ICONS[e] = icon })
add(['js', 'mjs', 'cjs'], badge('JS', '#f1d64a', '#9a7b00', 'JavaScript'))
add(['jsx'], badge('JSX', '#61dafb', '#0b7fa3', 'JavaScript React'))
add(['ts', 'mts', 'cts'], badge('TS', '#4c9be8', '#1d5fae', 'TypeScript'))
add(['tsx'], badge('TSX', '#4c9be8', '#1d5fae', 'TypeScript React'))
add(['json', 'jsonc', 'json5', 'webmanifest', 'map'], badge('{ }', '#f2b53c', '#a86b00', 'JSON'))
add(['html', 'htm', 'xhtml'], badge('<>', '#f0743e', '#c2410c', 'HTML'))
add(['css'], badge('#', '#5aa9f0', '#1d63b8', 'CSS'))
add(['scss', 'sass'], badge('S', '#e07bb0', '#b0397a', 'Sass'))
add(['less'], badge('L', '#6d8fd0', '#2f4f9a', 'Less'))
add(['md', 'markdown', 'mdx'], badge('M↓', '#6cb6e0', '#1f6c99', 'Markdown'))
add(['py', 'pyw', 'ipynb'], badge('PY', '#5d9cd6', '#2b6aa8', 'Python'))
add(['sh', 'bash', 'zsh', 'fish', 'run'], badge('>_', '#8fd15f', '#3d7f11', 'Shell'))
add(['ps1', 'psm1'], badge('>_', '#5d96f0', '#1f57b8', 'PowerShell'))
add(['xml', 'xsd', 'xsl', 'xslt', 'plist', 'rss', 'atom'], badge('</>', '#f0884a', '#b35213', 'XML'))
add(['svg'], glyph('image', '#ffb547', '#b86e00', 'SVG'))
add(['yml', 'yaml'], badge('YML', '#ef6b6b', '#b4232c', 'YAML'))
add(['toml', 'ini', 'cfg', 'conf', 'properties', 'env'], glyph('settings', '#a6b0bd', '#5b6470', 'Settings'))
add(['c'], badge('C', '#6ca4f5', '#255fc0', 'C'))
add(['h', 'hpp', 'hh'], badge('H', '#b48ee0', '#6d3fb0', 'Header'))
add(['cpp', 'cc', 'cxx', 'c++'], badge('C++', '#f27a9b', '#b8264f', 'C++'))
add(['cs'], badge('C#', '#a67ee8', '#6a3cbc', 'C#'))
add(['java', 'class', 'jar'], badge('J', '#f0913a', '#b35a00', 'Java'))
add(['kt', 'kts'], badge('KT', '#b48cff', '#6f3fd8', 'Kotlin'))
add(['go'], badge('GO', '#4fd0e8', '#00799a', 'Go'))
add(['rs'], badge('RS', '#e0a77b', '#9c5a26', 'Rust'))
add(['rb'], badge('RB', '#f06060', '#b4232c', 'Ruby'))
add(['php'], badge('PHP', '#9aa4d8', '#4f5b9e', 'PHP'))
add(['swift'], badge('SW', '#f27a55', '#c2410c', 'Swift'))
add(['lua'], badge('LUA', '#7d8ff0', '#3445b4', 'Lua'))
add(['r'], badge('R', '#5aa6ee', '#1d63b8', 'R'))
add(['pl', 'pm'], badge('PL', '#7dc4e4', '#1f6f99', 'Perl'))
add(['dart'], badge('DT', '#4fc3e8', '#0a7aa0', 'Dart'))
add(['scala'], badge('SC', '#e86060', '#b4232c', 'Scala'))
add(['sql'], glyph('database', '#e0a050', '#a05a00', 'SQL'))
add(['db', 'sqlite', 'sqlite3', 'db3'], glyph('database', '#6aa8e0', '#2565a5', 'Database'))
add(['csv', 'tsv'], glyph('table', '#57c27a', '#1f7a3d', 'Table'))
add(['txt', 'text', 'log', 'nfo'], glyph('description', '#b8bec8', '#5f6670', 'Text'))
add(['diff', 'patch'], glyph('difference', '#5fcf9a', '#1f7a4d', 'Diff'))
add([...IMAGE_EXTS], glyph('image', '#c09af0', '#7b44c4', 'Image'))
add(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus'], glyph('music_note', '#f27ab6', '#b8327a', 'Audio'))
add(['mp4', 'webm', 'mov', 'mkv', 'avi'], glyph('movie', '#f59a4a', '#b35a00', 'Video'))
add(['pdf'], glyph('picture_as_pdf', '#f06a6a', '#c0262d', 'PDF'))
add(['zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'bz2', 'xz'], glyph('folder_zip', '#d0a56a', '#8a5f22', 'Archive'))
add(['wasm'], badge('WA', '#8c7cf5', '#4b39c4', 'WebAssembly'))
add(['woff', 'woff2', 'ttf', 'otf', 'eot'], glyph('font_download', '#e07b7b', '#a83232', 'Font'))
add(['lock'], glyph('lock', '#a6b0bd', '#5b6470', 'Lock file'))

const NAMED: Record<string, FileIcon> = {
    'dockerfile': glyph('deployed_code', '#4fa8f0', '#1a64b4', 'Dockerfile'),
    'makefile': glyph('build', '#e0a050', '#a05a00', 'Makefile'),
    'license': glyph('license', '#e0c050', '#8a6d00', 'License'),
    'license.md': glyph('license', '#e0c050', '#8a6d00', 'License'),
    'license.txt': glyph('license', '#e0c050', '#8a6d00', 'License'),
    '.gitignore': glyph('visibility_off', '#a6b0bd', '#5b6470', 'Ignore file'),
    'package.json': badge('npm', '#e86060', '#b4232c', 'npm package'),
    'crontab': glyph('schedule', '#a6b0bd', '#5b6470', 'Schedule'),
}
export const FOLDER_ICON: FileIcon = glyph('folder', '#e8b24f', '#b07a14', 'Folder')
export const FOLDER_OPEN_ICON: FileIcon = glyph('folder_open', '#e8b24f', '#b07a14', 'Folder')
export const DEFAULT_ICON: FileIcon = glyph('draft', '#b8bec8', '#5f6670', 'File')

export const fileIcon = (name: string, isDir = false, open = false): FileIcon => {
    if (isDir) return open ? FOLDER_OPEN_ICON : FOLDER_ICON
    const n = baseName(name).toLowerCase()
    if (NAMED[n]) return NAMED[n]
    if (/^readme(\.|$)/.test(n)) return glyph('info', '#6cb6e0', '#1f6c99', 'Read me')
    return ICONS[extOf(n)] || DEFAULT_ICON
}

// ── Languages ────────────────────────────────────────────────────────────────
export type LanguageId =
    | 'plaintext' | 'javascript' | 'jsx' | 'typescript' | 'tsx' | 'json' | 'html' | 'css' | 'markdown'
    | 'python' | 'xml' | 'yaml' | 'shell' | 'powershell' | 'c' | 'cpp' | 'csharp' | 'java' | 'kotlin'
    | 'scala' | 'dart' | 'go' | 'rust' | 'ruby' | 'lua' | 'sql' | 'toml' | 'properties' | 'diff'
    | 'dockerfile' | 'swift' | 'perl' | 'r'

export const LANGUAGE_NAMES: Record<LanguageId, string> = {
    plaintext: 'Plain Text', javascript: 'JavaScript', jsx: 'JavaScript React', typescript: 'TypeScript',
    tsx: 'TypeScript React', json: 'JSON', html: 'HTML', css: 'CSS', markdown: 'Markdown', python: 'Python',
    xml: 'XML', yaml: 'YAML', shell: 'Shell Script', powershell: 'PowerShell', c: 'C', cpp: 'C++',
    csharp: 'C#', java: 'Java', kotlin: 'Kotlin', scala: 'Scala', dart: 'Dart', go: 'Go', rust: 'Rust',
    ruby: 'Ruby', lua: 'Lua', sql: 'SQL', toml: 'TOML', properties: 'Properties', diff: 'Diff',
    dockerfile: 'Dockerfile', swift: 'Swift', perl: 'Perl', r: 'R',
}
const LANG_BY_EXT: Record<string, LanguageId> = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', run: 'javascript', jsx: 'jsx',
    ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
    json: 'json', jsonc: 'json', json5: 'json', webmanifest: 'json', map: 'json', ipynb: 'json',
    html: 'html', htm: 'html', xhtml: 'html', css: 'css', scss: 'css', sass: 'css', less: 'css',
    md: 'markdown', markdown: 'markdown', mdx: 'markdown', py: 'python', pyw: 'python',
    xml: 'xml', xsd: 'xml', xsl: 'xml', xslt: 'xml', plist: 'xml', svg: 'xml', rss: 'xml', atom: 'xml',
    yml: 'yaml', yaml: 'yaml', sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'powershell', psm1: 'powershell',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', 'c++': 'cpp', hpp: 'cpp', hh: 'cpp', cs: 'csharp',
    java: 'java', kt: 'kotlin', kts: 'kotlin', scala: 'scala', dart: 'dart', go: 'go', rs: 'rust',
    rb: 'ruby', lua: 'lua', sql: 'sql', toml: 'toml', ini: 'properties', cfg: 'properties', conf: 'properties',
    properties: 'properties', env: 'properties', diff: 'diff', patch: 'diff', swift: 'swift', pl: 'perl', pm: 'perl', r: 'r',
}
export const languageFor = (name: string): LanguageId => {
    const n = baseName(name).toLowerCase()
    if (n === 'dockerfile' || n.startsWith('dockerfile.')) return 'dockerfile'
    if (n === 'crontab') return 'shell'
    return LANG_BY_EXT[extOf(n)] || 'plaintext'
}

// ── Text ─────────────────────────────────────────────────────────────────────
export type Eol = '\n' | '\r\n'
/** The line ending most lines use (LF when there are none). */
export const detectEol = (text: string): Eol => {
    const crlf = (text.match(/\r\n/g) || []).length
    const lf = (text.match(/\n/g) || []).length - crlf
    return crlf > lf ? '\r\n' : '\n'
}
export type Indent = { tabs: boolean; size: number }
/** Tabs when more indented lines start with a tab; otherwise the most common space step (2, 4 or 8). */
export const detectIndent = (text: string): Indent => {
    const lines = text.split(/\r?\n/, 2000)
    let tabs = 0, spaces = 0
    const steps: Record<number, number> = {}
    let prev = 0
    for (const line of lines) {
        if (!line.trim()) continue
        if (line[0] === '\t') { tabs++; continue }
        const n = line.length - line.trimStart().length
        if (n > 0) spaces++
        const d = Math.abs(n - prev)
        if (d === 2 || d === 4 || d === 8) steps[d] = (steps[d] || 0) + 1
        prev = n
    }
    if (tabs > spaces) return { tabs: true, size: 4 }
    const best = Object.entries(steps).sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]))[0]
    return { tabs: false, size: best ? Number(best[0]) : (spaces ? 4 : 2) }
}

// ── Go to File ───────────────────────────────────────────────────────────────
export type FuzzyResult = { score: number; nameHits: number[]; pathHits: number[] }
/**
 * Fuzzy match of `query` against a file: the letters must appear in order, in the name
 * if they can (scored higher), otherwise in the relative path. Consecutive letters and
 * letters at word starts score more. Null when it doesn't match.
 */
export const fuzzyMatch = (query: string, name: string, path: string): FuzzyResult | null => {
    const q = query.replace(/\s+/g, '').toLowerCase()
    if (!q) return { score: 0, nameHits: [], pathHits: [] }
    const run = (target: string): { score: number; hits: number[] } | null => {
        const t = target.toLowerCase()
        const hits: number[] = []
        let score = 0, from = 0, prev = -2
        for (const ch of q) {
            const i = t.indexOf(ch, from)
            if (i < 0) return null
            hits.push(i)
            score += 1
            if (i === prev + 1) score += 3
            if (i === 0 || /[\s/._-]/.test(t[i - 1]) || (target[i] !== t[i] && target[i - 1] === t[i - 1])) score += 2
            prev = i
            from = i + 1
        }
        return { score, hits }
    }
    const inName = run(name)
    if (inName) return { score: 100 + inName.score * 2 - name.length * 0.1, nameHits: inName.hits, pathHits: [] }
    const inPath = run(path)
    if (inPath) return { score: inPath.score - path.length * 0.05, nameHits: [], pathHits: inPath.hits }
    return null
}

// ── Find in Files ────────────────────────────────────────────────────────────
export type SearchOptions = { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean }
export type LineMatch = { line: number; text: string; ranges: Array<[number, number]>; col: number; len: number }
/** Builds the RegExp for a search, or returns an error message for a bad pattern. */
export const searchPattern = (query: string, o: SearchOptions = {}): RegExp | string => {
    if (!query) return 'Empty search'
    let src = o.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (o.wholeWord) src = `\\b(?:${src})\\b`
    try {
        const re = new RegExp(src, o.caseSensitive ? 'g' : 'gi')
        if (re.test('')) return 'The pattern matches empty text'
        re.lastIndex = 0
        return re
    } catch (e) { return String((e as Error).message || e) }
}
/**
 * Matches of `re` in `text`, one entry per line (1-based), with the line's text trimmed
 * to `maxLine` characters around the first match. `col`/`len` place the line's first
 * match (0-based column in the untrimmed line). Stops after `limit` lines.
 */
export const findInText = (text: string, re: RegExp, limit = 1000, maxLine = 220): LineMatch[] => {
    const out: LineMatch[] = []
    const lines = text.split('\n')
    for (let i = 0; i < lines.length && out.length < limit; i++) {
        const raw = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
        re.lastIndex = 0
        const ranges: Array<[number, number]> = []
        let m: RegExpExecArray | null
        while ((m = re.exec(raw)) && ranges.length < 50) {
            ranges.push([m.index, m.index + m[0].length])
            if (m[0].length === 0) re.lastIndex++
        }
        if (ranges.length) {
            let start = 0
            if (raw.length > maxLine) start = Math.max(0, Math.min(ranges[0][0] - 40, raw.length - maxLine))
            const lead = raw.slice(start).match(/^\s*/)![0].length
            start += lead
            const shown = raw.slice(start, start + maxLine)
            out.push({
                line: i + 1,
                text: shown,
                ranges: ranges.map(([a, b]) => [a - start, b - start] as [number, number]).filter(([a]) => a >= 0 && a < shown.length),
                col: ranges[0][0],
                len: ranges[0][1] - ranges[0][0],
            })
        }
    }
    return out
}

// ── Misc ─────────────────────────────────────────────────────────────────────
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
/** Explorer order: folders first, then names in natural order. */
export const compareEntries = (a: { name: string; dir: boolean }, b: { name: string; dir: boolean }): number =>
    a.dir === b.dir ? collator.compare(a.name, b.name) : a.dir ? -1 : 1
/** FNV-1a, as 8 hex digits: a short, stable file name for a path. */
export const hashKey = (s: string): string => {
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) }
    return (h >>> 0).toString(16).padStart(8, '0')
}
/**
 * Labels for tabs: the file name, plus enough of the folder path to tell apart tabs
 * with the same name (VS Code style). Returns a description per id ('' when unique).
 */
export const tabDescriptions = (items: Array<{ id: string; path: string | null }>, base: string | null): Record<string, string> => {
    const out: Record<string, string> = {}
    const byName = new Map<string, Array<{ id: string; path: string }>>()
    for (const it of items) {
        out[it.id] = ''
        if (!it.path) continue
        const n = baseName(it.path)
        if (!byName.has(n)) byName.set(n, [])
        byName.get(n)!.push({ id: it.id, path: it.path })
    }
    for (const group of byName.values()) {
        if (group.length < 2) continue
        for (const g of group) {
            const rel = relativeTo(base, dirName(g.path))
            out[g.id] = base && dirName(g.path) === base ? '.' : rel
        }
    }
    return out
}
export const formatBytes = (n: number): string =>
    n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`
