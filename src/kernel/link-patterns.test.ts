import { describe, expect, it } from 'vitest'
import { globMatch, linkMatches, MAX_PATTERNS, parseLinkPattern, parseLinkPatterns } from './link-patterns'

describe('parseLinkPattern', () => {
    it('reads a host and a path glob', () => {
        expect(parseLinkPattern('youtu.be/*')).toEqual({ host: 'youtu.be', subdomains: false, path: '/*' })
        expect(parseLinkPattern('*.YouTube.com/watch*')).toEqual({ host: 'youtube.com', subdomains: true, path: '/watch*' })
        expect(parseLinkPattern('https://example.org')).toEqual({ host: 'example.org', subdomains: false, path: '/*' })
    })
    it('refuses patterns that would match every site', () => {
        for (const p of ['*', '*/*', '*.com', '*.com/*', 'localhost/*', '*.*/*', 'http://*/*', '']) {
            expect(parseLinkPattern(p)).toBeNull()
        }
    })
    it('refuses malformed or oversized patterns', () => {
        for (const p of [42, null, 'exa mple.com', 'example.com/a b', 'ex*ample.com/', '-x.com', 'a..b.com', 'example.com\\x', 'example.com/#x',
            'example.com/' + 'x'.repeat(300), 'example.com/' + '*a'.repeat(9)]) {
            expect(parseLinkPattern(p)).toBeNull()
        }
    })
    it('keeps at most MAX_PATTERNS valid entries', () => {
        expect(parseLinkPatterns('youtu.be/*')).toEqual([])
        expect(parseLinkPatterns(['youtu.be/*', '*', 7]).length).toBe(1)
        expect(parseLinkPatterns(Array(50).fill('youtu.be/*')).length).toBe(MAX_PATTERNS)
    })
})

describe('globMatch', () => {
    it('matches literal text and * runs', () => {
        expect(globMatch('/watch*', '/watch?v=abc')).toBe(true)
        expect(globMatch('/watch*', '/watchlater')).toBe(true)
        expect(globMatch('/shorts/*', '/shorts/')).toBe(true)
        expect(globMatch('/shorts/*', '/short')).toBe(false)
        expect(globMatch('/a*b*c', '/axxbyyc')).toBe(true)
        expect(globMatch('/a*b*c', '/axxbyy')).toBe(false)
        expect(globMatch('/exact', '/exact')).toBe(true)
        expect(globMatch('/exact', '/exactly')).toBe(false)
    })
    it('stays fast on long inputs with many stars', () => {
        const t0 = Date.now()
        expect(globMatch('/' + '*a'.repeat(8) + 'b', '/' + 'a'.repeat(4000))).toBe(false)
        expect(Date.now() - t0).toBeLessThan(500)
    })
})

describe('linkMatches', () => {
    const yt = parseLinkPatterns(['*.youtube.com/watch*', '*.youtube.com/shorts/*', 'youtu.be/*'])
    it('matches the hosts and paths given', () => {
        expect(linkMatches(yt, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true)
        expect(linkMatches(yt, 'https://youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true)
        expect(linkMatches(yt, 'https://m.youtube.com/shorts/dQw4w9WgXcQ')).toBe(true)
        expect(linkMatches(yt, 'http://youtu.be/dQw4w9WgXcQ')).toBe(true)
        expect(linkMatches(yt, 'https://WWW.YOUTUBE.COM/WATCH?v=x')).toBe(true)
    })
    it('does not match other paths, look-alike hosts or other schemes', () => {
        expect(linkMatches(yt, 'https://www.youtube.com/feed/library')).toBe(false)
        expect(linkMatches(yt, 'https://notyoutube.com/watch?v=x')).toBe(false)
        expect(linkMatches(yt, 'https://youtube.com.evil.test/watch?v=x')).toBe(false)
        expect(linkMatches(yt, 'https://sub.youtu.be/x')).toBe(false)
        expect(linkMatches(yt, 'javascript:alert(1)//youtu.be/')).toBe(false)
        expect(linkMatches(yt, 'ftp://youtu.be/x')).toBe(false)
        expect(linkMatches(yt, 'not a url')).toBe(false)
        expect(linkMatches(yt, undefined)).toBe(false)
        expect(linkMatches([], 'https://youtu.be/x')).toBe(false)
    })
})
