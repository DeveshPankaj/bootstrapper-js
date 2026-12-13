import { describe, expect, it } from 'vitest'
import {
    baseName, compareEntries, detectEol, detectIndent, dirName, extOf, fileIcon, findInText, fuzzyMatch,
    hashKey, isInside, isValidName, languageFor, looksBinary, relativeTo, searchPattern, tabDescriptions,
} from './model'

describe('paths', () => {
    it('splits and relates paths', () => {
        expect(baseName('/home/user1/a.js')).toBe('a.js')
        expect(dirName('/home/user1/a.js')).toBe('/home/user1')
        expect(dirName('/a.js')).toBe('/')
        expect(isInside('/home/user1', '/home/user1/x/y')).toBe(true)
        expect(isInside('/home/user1', '/home/user10/y')).toBe(false)
        expect(isInside('/', '/etc')).toBe(true)
        expect(relativeTo('/home/user1/p', '/home/user1/p/src/a.js')).toBe('src/a.js')
        expect(relativeTo('/home/user1/p', '/etc/x')).toBe('/etc/x')
        expect(relativeTo(null, '/home/user1/a.js')).toBe('~/a.js')
        expect(extOf('/x/Archive.TAR.GZ')).toBe('gz')
        expect(extOf('.gitignore')).toBe('')
    })
    it('accepts only plain names', () => {
        expect(isValidName('a b.txt')).toBe(true)
        for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\nb']) expect(isValidName(bad)).toBe(false)
    })
})

describe('kinds and icons', () => {
    it('finds icons by name, extension and folder state', () => {
        expect(fileIcon('main.ts').text).toBe('TS')
        expect(fileIcon('App.TSX').text).toBe('TSX')
        expect(fileIcon('photo.jpeg').glyph).toBe('image')
        expect(fileIcon('README.md').glyph).toBe('info')
        expect(fileIcon('Dockerfile').glyph).toBe('deployed_code')
        expect(fileIcon('src', true, false).glyph).toBe('folder')
        expect(fileIcon('src', true, true).glyph).toBe('folder_open')
        expect(fileIcon('unknown.zzz').glyph).toBe('draft')
    })
    it('spots binary bytes', () => {
        expect(looksBinary([104, 105, 10])).toBe(false)
        expect(looksBinary([137, 80, 78, 71, 0, 1])).toBe(true)
    })
    it('picks a language from the file name', () => {
        expect(languageFor('a.js')).toBe('javascript')
        expect(languageFor('a.run')).toBe('javascript')
        expect(languageFor('a.tsx')).toBe('tsx')
        expect(languageFor('notes.txt')).toBe('plaintext')
        expect(languageFor('Dockerfile')).toBe('dockerfile')
        expect(languageFor('x.yml')).toBe('yaml')
        expect(languageFor('noext')).toBe('plaintext')
    })
})

describe('text', () => {
    it('detects line endings', () => {
        expect(detectEol('a\nb\n')).toBe('\n')
        expect(detectEol('a\r\nb\r\nc\n')).toBe('\r\n')
        expect(detectEol('one line')).toBe('\n')
    })
    it('detects indentation', () => {
        expect(detectIndent('a\n\tb\n\tc')).toEqual({ tabs: true, size: 4 })
        expect(detectIndent('a {\n    b\n        c\n    d\n}')).toEqual({ tabs: false, size: 4 })
        expect(detectIndent('a:\n  b:\n    c: 1\n  d: 2')).toEqual({ tabs: false, size: 2 })
        expect(detectIndent('flat\ntext')).toEqual({ tabs: false, size: 2 })
    })
})

describe('fuzzyMatch', () => {
    it('prefers name matches and rejects non-matches', () => {
        const name = fuzzyMatch('mjs', 'main.js', 'src/main.js')!
        const path = fuzzyMatch('srcm', 'main.js', 'src/main.js')!
        expect(name.nameHits).toEqual([0, 5, 6])
        expect(path.pathHits.length).toBe(4)
        expect(name.score).toBeGreaterThan(path.score)
        expect(fuzzyMatch('xyz', 'main.js', 'src/main.js')).toBeNull()
        expect(fuzzyMatch('', 'a', 'a')!.score).toBe(0)
    })
    it('ranks consecutive letters higher', () => {
        const a = fuzzyMatch('index', 'index.ts', 'index.ts')!
        const b = fuzzyMatch('index', 'iinnddeexx.ts', 'iinnddeexx.ts')!
        expect(a.score).toBeGreaterThan(b.score)
    })
})

describe('find in text', () => {
    it('builds patterns and refuses bad ones', () => {
        expect(searchPattern('a.b')).toBeInstanceOf(RegExp)
        expect((searchPattern('a.b') as RegExp).test('axb')).toBe(false)
        expect(typeof searchPattern('(', { regex: true })).toBe('string')
        expect(typeof searchPattern('x*', { regex: true })).toBe('string') // matches empty text
        expect(typeof searchPattern('')).toBe('string')
    })
    it('finds matches per line with offsets', () => {
        const text = 'const foo = 1\nbar(foo, Foo)\r\nnone\n'
        const re = searchPattern('foo') as RegExp
        const m = findInText(text, re)
        expect(m.map(x => x.line)).toEqual([1, 2])
        expect(m[1].ranges).toEqual([[4, 7], [9, 12]])
        expect([m[1].col, m[1].len]).toEqual([4, 3])
        const cs = findInText(text, searchPattern('Foo', { caseSensitive: true }) as RegExp)
        expect(cs.map(x => x.line)).toEqual([2])
        expect(findInText('foobar foo', searchPattern('foo', { wholeWord: true }) as RegExp)[0].ranges).toEqual([[7, 10]])
    })
    it('trims long lines around the first match', () => {
        const line = 'x'.repeat(500) + 'needle' + 'y'.repeat(500)
        const [m] = findInText(line, searchPattern('needle') as RegExp, 10, 100)
        expect(m.text.length).toBe(100)
        expect(m.text.slice(m.ranges[0][0], m.ranges[0][1])).toBe('needle')
    })
})

describe('misc', () => {
    it('orders folders first, then natural names', () => {
        const items = [{ name: 'b10', dir: false }, { name: 'z', dir: true }, { name: 'b2', dir: false }, { name: 'A', dir: true }]
        expect(items.sort(compareEntries).map(x => x.name)).toEqual(['A', 'z', 'b2', 'b10'])
    })
    it('hashes to 8 hex digits', () => {
        expect(hashKey('/home/user1/a.js')).toMatch(/^[0-9a-f]{8}$/)
        expect(hashKey('a')).not.toBe(hashKey('b'))
    })
    it('describes tabs that share a name', () => {
        const d = tabDescriptions([
            { id: '1', path: '/w/src/index.ts' }, { id: '2', path: '/w/lib/index.ts' }, { id: '3', path: '/w/a.ts' }, { id: '4', path: null },
        ], '/w')
        expect(d).toEqual({ '1': 'src', '2': 'lib', '3': '', '4': '' })
    })
})
