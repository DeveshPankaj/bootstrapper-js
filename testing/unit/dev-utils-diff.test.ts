// Dev Utils' Diff engine (docs/public/mount/opt/apps/dev-utils/diff.js), evaluated as the app's execString does.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

const src = fs.readFileSync(path.resolve(__dirname, '../../docs/public/mount/opt/apps/dev-utils/diff.js'), 'utf8')
const mod: any = { exports: {} }
new Function('module', 'exports', src)(mod, mod.exports)
const D = mod.exports

// A small seeded random source, so failures repeat.
function rng(seed: number) {
    let s = seed >>> 0
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}
const randomText = (r: () => number, lines: number, alphabet = 'abcde') => {
    const out: string[] = []
    for (let i = 0; i < lines; i++) out.push(alphabet[Math.floor(r() * alphabet.length)])
    return out
}
const lcs = (a: string[], b: string[]) => {
    const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1])
    return dp[a.length][b.length]
}

// Applies a unified diff to a text (only what patch() writes: whole-file hunks in order).
function applyPatch(text: string, diff: string): string {
    if (!diff) return text
    const { lines, eol } = D.splitLines(text)
    const out: string[] = []
    let outEol = eol
    let pos = 0
    const body = diff.split('\n')
    body.pop()   // the final line break
    let k = 2
    while (k < body.length) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(body[k])
        if (!m) throw new Error(`bad hunk header: ${body[k]}`)
        const startA = Number(m[1]) - (m[2] === '0' ? 0 : 1)
        while (pos < startA) out.push(lines[pos++])
        k++
        let lastSide = ''
        while (k < body.length && !body[k].startsWith('@@')) {
            const line = body[k], tag = line[0], rest = line.slice(1)
            if (tag === ' ') { if (lines[pos] !== rest) throw new Error(`context mismatch at ${pos}: ${rest}`); out.push(rest); pos++; lastSide = ' ' }
            else if (tag === '-') { if (lines[pos] !== rest) throw new Error(`removed line mismatch at ${pos}: ${rest}`); pos++; lastSide = '-' }
            else if (tag === '+') { out.push(rest); lastSide = '+' }
            else if (line === '\\ No newline at end of file') { if (lastSide !== '-') outEol = false }
            else throw new Error(`bad line: ${line}`)
            if (tag === '+' || tag === ' ') outEol = true
            k++
            if (body[k] === '\\ No newline at end of file' && (tag === '+' || tag === ' ')) { outEol = false; k++ }
        }
    }
    while (pos < lines.length) { out.push(lines[pos++]); outEol = eol }
    return out.length ? out.join('\n') + (outEol ? '\n' : '') : ''
}

describe('compare', () => {
    it('finds identical texts', () => {
        const r = D.compare('a\nb\n', 'a\nb\n')
        expect(r.stats.identical).toBe(true)
        expect(r.rows.every((x: any) => x.kind === 'same')).toBe(true)
        expect(D.patch(r)).toBe('')
    })

    it('pairs a changed line and marks the words that differ', () => {
        const r = D.compare('const a = 1;\nkeep\n', 'const b = 1;\nkeep\n')
        expect(r.stats).toMatchObject({ added: 1, removed: 1, changes: 1 })
        const row = r.rows[0]
        expect(row.kind).toBe('change')
        expect(row.partsA.filter((p: any) => p[1]).map((p: any) => p[0])).toEqual(['a'])
        expect(row.partsB.filter((p: any) => p[1]).map((p: any) => p[0])).toEqual(['b'])
        expect(row.partsA.map((p: any) => p[0]).join('')).toBe('const a = 1;')
    })

    it('keeps unpaired removed and added lines as their own rows', () => {
        const r = D.compare('a\nx\ny\nb', 'a\nz\nb')
        expect(r.rows.map((x: any) => x.kind)).toEqual(['same', 'change', 'del', 'same'])
        expect(D.unifiedRows(r.rows).map((x: any) => x.kind)).toEqual(['same', 'del', 'del', 'add', 'same'])
    })

    it('treats \\r\\n, \\n and \\r alike', () => {
        expect(D.compare('a\r\nb\r\n', 'a\nb\n').stats.identical).toBe(true)
        expect(D.compare('a\rb', 'a\nb').stats.identical).toBe(true)
    })

    it('can ignore whitespace and case', () => {
        expect(D.compare('if (a)  {\n', 'if (a) {   \n').stats.identical).toBe(false)
        expect(D.compare('if (a)  {\n', 'if (a) {   \n', { ignoreWhitespace: true }).stats.identical).toBe(true)
        expect(D.compare('Hello\n', 'hello\n', { ignoreCase: true }).stats.identical).toBe(true)
        // The text shown is still each side's own.
        const r = D.compare('A  b\nx\n', 'a b\ny\n', { ignoreWhitespace: true, ignoreCase: true })
        expect(r.linesA[0]).toBe('A  b')
        expect(r.rows[0].kind).toBe('same')
    })

    it('marks a missing line break at the end', () => {
        const r = D.compare('a\nb\n', 'a\nb')
        expect(r.stats.identical).toBe(false)
        expect(r.eol).toEqual({ a: true, b: false, differs: true })
        expect(D.patch(r, 'x', 'y')).toBe('--- x\n+++ y\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file\n')
    })

    it('writes the hunk ranges diff -u writes', () => {
        const a = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
        const b = [...a]
        b[9] = 'changed'
        b.splice(17, 1)
        const p = D.patch(D.compare(a.join('\n') + '\n', b.join('\n') + '\n'), 'a', 'b')
        expect(p).toBe([
            '--- a', '+++ b',
            '@@ -7,7 +7,7 @@', ' line 7', ' line 8', ' line 9', '-line 10', '+changed', ' line 11', ' line 12', ' line 13',
            '@@ -15,6 +15,5 @@', ' line 15', ' line 16', ' line 17', '-line 18', ' line 19', ' line 20', '',
        ].join('\n'))
        expect(D.patch(D.compare('', 'x\n'))).toBe('--- a\n+++ b\n@@ -0,0 +1 @@\n+x\n')
    })

    it('rebuilds both texts from its edit script, with the fewest edits', () => {
        const r = rng(7)
        for (let t = 0; t < 300; t++) {
            const a = randomText(r, Math.floor(r() * 25)), b = randomText(r, Math.floor(r() * 25))
            const res = D.compare(a.map((l) => `${l}\n`).join(''), b.map((l) => `${l}\n`).join(''))   // every line ends with a break
            const fromA = res.ops.filter((o: any) => o[0] !== 'add').map((o: any) => res.linesA[o[1]])
            const fromB = res.ops.filter((o: any) => o[0] !== 'del').map((o: any) => res.linesB[o[2]])
            expect(fromA).toEqual(a)
            expect(fromB).toEqual(b)
            for (const o of res.ops) if (o[0] === 'same') expect(res.linesA[o[1]]).toBe(res.linesB[o[2]])
            expect(res.stats.added + res.stats.removed).toBe(a.length + b.length - 2 * lcs(a, b))
        }
    })

    it('writes patches that turn one text into the other', () => {
        const r = rng(11)
        for (let t = 0; t < 400; t++) {
            const a = randomText(r, Math.floor(r() * 30), 'abc'), b = randomText(r, Math.floor(r() * 30), 'abc')
            const ta = a.join('\n') + (a.length && r() < 0.7 ? '\n' : '')
            const tb = b.join('\n') + (b.length && r() < 0.7 ? '\n' : '')
            const p = D.patch(D.compare(ta, tb))
            expect(applyPatch(ta, p)).toBe(tb)
        }
    })

    it('shows a huge, unrelated pair as replaced instead of aligning it', () => {
        const n = D.MAX_EDITS + 200
        const a = Array.from({ length: n }, (_, i) => `a${i}`).join('\n')
        const b = Array.from({ length: n }, (_, i) => `b${i}`).join('\n')
        const start = Date.now()
        const r = D.compare(`same\n${a}\nend`, `same\n${b}\nend`)
        expect(r.approx).toBe(true)
        expect(r.stats).toMatchObject({ added: n, removed: n, same: 2 })
        expect(Date.now() - start).toBeLessThan(5000)
    })

    it('handles a large file with a few changes quickly', () => {
        const a = Array.from({ length: 50000 }, (_, i) => `line ${i}`)
        const b = [...a]
        for (let i = 100; i < 50000; i += 5000) b[i] = `changed ${i}`
        const start = Date.now()
        const r = D.compare(a.join('\n'), b.join('\n'))
        expect(r.approx).toBe(false)
        expect(r.stats.changes).toBe(10)
        expect(Date.now() - start).toBeLessThan(3000)
    })
})

describe('inlineParts', () => {
    it('splits words, spaces and symbols, letters of any script', () => {
        expect(D.tokenize('größe = 1;')).toEqual(['größe', ' ', '=', ' ', '1', ';'])
    })
    it('marks the whole line when the lines are too long to compare word by word', () => {
        const long = 'x '.repeat(1000)
        expect(D.inlineParts(long, long + 'y').b).toEqual([[long + 'y', true]])
    })
})
