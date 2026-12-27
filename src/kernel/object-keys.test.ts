import { describe, expect, it } from 'vitest'
import {
    assertBucketName, assertKey, assertPrefix, contentTypeFor, groupListing, isValidBucketName, isValidKey,
    keySegments, ListingBuilder, locateObject, newId, objectPath, ObjectStorageError, rebaseKey, successor,
} from './object-keys'

describe('bucket names', () => {
    it('accepts S3-style names', () => {
        for (const n of ['abc', 'my-bucket', 'a.b.c', 'photos2026', '1st', 'a'.repeat(63)]) {
            expect(isValidBucketName(n)).toBe(true)
        }
    })
    it('refuses everything else', () => {
        for (const n of ['', 'ab', 'ABC', 'Photos', '-abc', 'abc-', '.abc', 'abc.', 'a..b', 'a_b', 'a b', 'a/b',
            '192.168.1.1', 'a'.repeat(64), 'ünï']) {
            expect(isValidBucketName(n)).toBe(false)
        }
        for (const v of [undefined, null, 42, {}, ['abc']]) expect(isValidBucketName(v)).toBe(false)
    })
    it('assertBucketName throws InvalidBucketName', () => {
        expect(assertBucketName('photos')).toBe('photos')
        try { assertBucketName('No'); throw new Error('no throw') } catch (e) {
            expect(e).toBeInstanceOf(ObjectStorageError)
            expect((e as ObjectStorageError).code).toBe('InvalidBucketName')
        }
    })
})

describe('keys', () => {
    it('accepts any 1 to 1024 bytes without control characters', () => {
        for (const k of ['a', 'photos/2026/x.jpg', 'ünï/çødé.txt', ' spaced name ', '../x', '/leading', 'a//b', 'dir/',
            'x'.repeat(1024), 'é'.repeat(512)]) {
            expect(isValidKey(k)).toBe(true)
        }
    })
    it('refuses empty, oversize and control characters', () => {
        for (const k of ['', 'x'.repeat(1025), 'é'.repeat(513), 'a\nb', 'a\u0000', 'tab\there', 'del\u007f']) {
            expect(isValidKey(k)).toBe(false)
        }
        for (const v of [undefined, null, 1, {}]) expect(isValidKey(v)).toBe(false)
    })
    it('assertKey / assertPrefix', () => {
        expect(assertKey('a/b')).toBe('a/b')
        expect(() => assertKey('')).toThrow(ObjectStorageError)
        expect(assertPrefix('')).toBe('')
        expect(assertPrefix(undefined)).toBe('')
        expect(assertPrefix('docs/')).toBe('docs/')
        expect(() => assertPrefix('a\nb')).toThrow(ObjectStorageError)
    })
    it('rebaseKey swaps the prefix', () => {
        expect(rebaseKey('a/b/c.txt', 'a/', 'x/y/')).toBe('x/y/b/c.txt')
        expect(rebaseKey('a/b/c.txt', 'a/b/', '')).toBe('c.txt')
    })
})

describe('successor', () => {
    it('is the first string past a prefix', () => {
        expect(successor('a/')).toBe('a0')
        expect(successor('abc')).toBe('abd')
        expect(successor('a\uffff')).toBe('b')
        expect(successor('')).toBeNull()
        expect(successor('\uffff\uffff')).toBeNull()
    })
    it('bounds every key under the prefix', () => {
        const prefixes = ['a/', 'docs/b', 'ü', 'x\uffff']
        const tails = ['', 'a', '\uffff', '\uffff\uffffzz', 'zzzz', '/deep/er', '\u0080']
        for (const p of prefixes) {
            const s = successor(p)!
            expect(s.startsWith(p)).toBe(false)
            for (const t of tails) expect(p + t < s).toBe(true)
        }
    })
})

const KEYS = ['a.txt', 'docs/', 'docs/a.md', 'docs/b/c.md', 'docs/z.md', 'img/1.png', 'img/2.png', 'readme', 'z/']
const entries = (keys: string[]) => [...keys].sort().map(key => ({ key }))
const keysOf = (l: { objects: { key: string }[] }) => l.objects.map(o => o.key)

describe('groupListing', () => {
    it('lists everything without a delimiter', () => {
        const l = groupListing(entries(KEYS))
        expect(keysOf(l)).toEqual(KEYS)
        expect(l.prefixes).toEqual([])
        expect(l.isTruncated).toBe(false)
        expect(l.nextContinuationToken).toBeUndefined()
    })
    it('rolls keys up into folders with a delimiter', () => {
        const root = groupListing(entries(KEYS), { delimiter: '/' })
        expect(keysOf(root)).toEqual(['a.txt', 'readme'])
        expect(root.prefixes).toEqual(['docs/', 'img/', 'z/'])
        const docs = groupListing(entries(KEYS), { prefix: 'docs/', delimiter: '/' })
        expect(keysOf(docs)).toEqual(['docs/', 'docs/a.md', 'docs/z.md'])
        expect(docs.prefixes).toEqual(['docs/b/'])
    })
    it('filters by prefix', () => {
        expect(keysOf(groupListing(entries(KEYS), { prefix: 'img/' }))).toEqual(['img/1.png', 'img/2.png'])
        expect(keysOf(groupListing(entries(KEYS), { prefix: 'nothing' }))).toEqual([])
    })
    it('pages with continuation tokens', () => {
        const p1 = groupListing(entries(KEYS), { delimiter: '/', maxKeys: 2 })
        expect([keysOf(p1), p1.prefixes, p1.isTruncated, p1.nextContinuationToken]).toEqual([['a.txt'], ['docs/'], true, 'docs/'])
        const p2 = groupListing(entries(KEYS), { delimiter: '/', maxKeys: 2, continuationToken: p1.nextContinuationToken })
        expect([keysOf(p2), p2.prefixes, p2.isTruncated, p2.nextContinuationToken]).toEqual([['readme'], ['img/'], true, 'readme'])
        const p3 = groupListing(entries(KEYS), { delimiter: '/', maxKeys: 2, continuationToken: p2.nextContinuationToken })
        expect([keysOf(p3), p3.prefixes, p3.isTruncated, p3.nextContinuationToken]).toEqual([[], ['z/'], false, undefined])
    })
    it('is not truncated when a page is exactly full', () => {
        const l = groupListing(entries(['a', 'b']), { maxKeys: 2 })
        expect(l.isTruncated).toBe(false)
    })
    it('startAfter lists a folder that has keys after it, as S3 does', () => {
        const l = groupListing(entries(KEYS), { delimiter: '/', startAfter: 'docs/a.md' })
        expect(l.prefixes).toEqual(['docs/', 'img/', 'z/'])
        expect(keysOf(l)).toEqual(['readme'])
        // A continuation token wins over startAfter.
        const t = groupListing(entries(KEYS), { delimiter: '/', startAfter: 'zzz', continuationToken: 'img/' })
        expect(t.prefixes).toEqual(['z/'])
        expect(keysOf(t)).toEqual(['readme'])
    })
    it('clamps maxKeys to 1..1000', () => {
        const many = Array.from({ length: 1500 }, (_, i) => `k${String(i).padStart(5, '0')}`)
        expect(groupListing(entries(many), { maxKeys: 0 }).objects.length).toBe(1)
        expect(groupListing(entries(many), { maxKeys: 5000 }).objects.length).toBe(1000)
        expect(groupListing(entries(many), { maxKeys: NaN }).objects.length).toBe(1000)
    })
    it('pages join up to the full listing (random keys)', () => {
        let seed = 7
        const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) % n }
        const alphabet = ['a', 'b', '/', 'c', '.', 'é']
        for (let round = 0; round < 40; round++) {
            const keys = new Set<string>()
            const count = 1 + rnd(60)
            while (keys.size < count) {
                let k = ''
                const len = 1 + rnd(8)
                for (let i = 0; i < len; i++) k += alphabet[rnd(alphabet.length)]
                keys.add(k)
            }
            const sorted = entries([...keys])
            const delimiter = rnd(3) === 0 ? '' : '/'
            const prefix = rnd(3) === 0 ? 'a' : ''
            const full = groupListing(sorted, { delimiter, prefix })
            const maxKeys = 1 + rnd(5)
            const objects: string[] = []
            const prefixes: string[] = []
            let token: string | undefined
            for (let page = 0; page < 200; page++) {
                const l = groupListing(sorted, { delimiter, prefix, maxKeys, continuationToken: token })
                objects.push(...keysOf(l))
                prefixes.push(...l.prefixes)
                expect(l.objects.length + l.prefixes.length).toBeLessThanOrEqual(maxKeys)
                if (!l.isTruncated) break
                token = l.nextContinuationToken
            }
            expect(objects).toEqual(keysOf(full))
            expect(prefixes).toEqual(full.prefixes)
        }
    })
})

describe('ListingBuilder bounds', () => {
    it('starts at the prefix or the resume point and stops at the successor', () => {
        expect(new ListingBuilder({ prefix: 'docs/' }).lowerBound).toBe('docs/')
        expect(new ListingBuilder({ prefix: 'docs/' }).upperBound).toBe('docs0')
        expect(new ListingBuilder({ prefix: 'docs/', continuationToken: 'docs/b/' }).lowerBound).toBe('docs/b/')
        expect(new ListingBuilder({ prefix: 'docs/', startAfter: 'a' }).lowerBound).toBe('docs/')
        expect(new ListingBuilder({}).upperBound).toBeNull()
    })
    it('asks the cursor to skip a listed folder', () => {
        const b = new ListingBuilder<{ key: string }>({ delimiter: '/' })
        expect(b.push({ key: 'a/1' })).toEqual({ skipTo: 'a0' })
        expect(b.push({ key: 'a/2' })).toEqual({ skipTo: 'a0' })
        expect(b.push({ key: 'b' })).toBe('next')
        expect(b.result().prefixes).toEqual(['a/'])
    })
})

describe('paths under the mount', () => {
    const ODD = ['a//b', '/a', '../x', 'a/../b', 'a/./b', 'a\\b', '//', 'x/'.repeat(2) + '/', 'n'.repeat(256)]

    it('keySegments splits a key, and a folder marker without its slash', () => {
        expect(keySegments('a')).toEqual(['a'])
        expect(keySegments('a/b c/ü.txt')).toEqual(['a', 'b c', 'ü.txt'])
        expect(keySegments('a/b/')).toEqual(['a', 'b'])
        for (const key of ODD) expect(keySegments(key), key).toBeNull()
    })
    it('objectPath gives a path only to keys that can be one', () => {
        expect(objectPath('photos')).toBe('/mnt/objects/photos')
        expect(objectPath('photos', '2026/a.jpg')).toBe('/mnt/objects/photos/2026/a.jpg')
        expect(objectPath('photos', '2026/')).toBe('/mnt/objects/photos/2026')
        for (const key of ODD) expect(objectPath('photos', key), key).toBeNull()
        for (const bucket of ['', '..', 'No', 'a/b']) expect(objectPath(bucket, 'x'), bucket).toBeNull()
    })
    it('locateObject is its reverse, and null outside the mount', () => {
        expect(locateObject('/mnt/objects')).toEqual({ bucket: '', key: '' })
        expect(locateObject('/mnt/objects/photos/')).toEqual({ bucket: 'photos', key: '' })
        expect(locateObject('/mnt//objects/photos/2026/../a.jpg')).toEqual({ bucket: 'photos', key: 'a.jpg' })
        for (const path of ['/', '/mnt', '/mnt/objects-old/x', '/mnt/objects/No/x', '/mnt/objects/photos/../../x', '/home/user1', 'a\\b']) {
            expect(locateObject(path), path).toBeNull()
        }
    })
})

describe('newId', () => {
    it('is 32 hex digits, never the same', () => {
        const ids = new Set(Array.from({ length: 1000 }, newId))
        expect(ids.size).toBe(1000)
        for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/)
    })
})

describe('contentTypeFor', () => {
    it('guesses from the last name only', () => {
        expect(contentTypeFor('x.PNG')).toBe('image/png')
        expect(contentTypeFor('a/b.json')).toBe('application/json')
        expect(contentTypeFor('noext')).toBe('application/octet-stream')
        expect(contentTypeFor('.hidden')).toBe('application/octet-stream')
        expect(contentTypeFor('dir.d/file')).toBe('application/octet-stream')
        expect(contentTypeFor('song.mp3')).toBe('audio/mpeg')
    })
})

describe('ObjectStorageError', () => {
    it('carries a code and optional conflicts', () => {
        const e = new ObjectStorageError('PreconditionFailed', 'exists', ['a', 'b'])
        expect(e).toBeInstanceOf(Error)
        expect(e.name).toBe('ObjectStorageError')
        expect(e.code).toBe('PreconditionFailed')
        expect(e.conflicts).toEqual(['a', 'b'])
    })
})
