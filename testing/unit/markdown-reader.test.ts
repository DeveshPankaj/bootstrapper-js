// The Markdown app's parser (docs/public/mount/opt/apps/markdown-reader/markdown.js). It's a
// CommonJS file the app loads through execString, so it's evaluated here the same way.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

const src = fs.readFileSync(path.resolve(__dirname, '../../docs/public/mount/opt/apps/markdown-reader/markdown.js'), 'utf8')
const mod: any = { exports: {} }
new Function('module', 'exports', src)(mod, mod.exports)
const md = mod.exports

const doc = (s: string) => md.parseDocument(s)
const blocks = (s: string) => doc(s).blocks
const inline = (s: string) => md.parseInline(s)
// Every node of a tree, depth first.
function all(nodes: any[]): any[] {
    const out: any[] = []
    const go = (list: any[]) => {
        for (const n of list || []) {
            out.push(n)
            if (n.children) go(n.children)
            if (n.items) for (const it of n.items) go(it.children)
            if (n.head) for (const c of n.head) go(c)
            if (n.rows) for (const r of n.rows) for (const c of r) go(c)
        }
    }
    go(nodes)
    return out
}
const text = (nodes: any[]) => md.plainText(nodes)

describe('blocks', () => {
    it('reads ATX and setext headings', () => {
        const b = blocks('# One #\n\nTwo\n===\n\nThree\n---\n###### Six')
        expect(b.map((n: any) => [n.type, n.level, text(n.children)])).toEqual([
            ['heading', 1, 'One'], ['heading', 1, 'Two'], ['heading', 2, 'Three'], ['heading', 6, 'Six'],
        ])
    })

    it('gives headings unique GitHub-style ids and lists them', () => {
        const d = doc('# Hello, World!\n## Hello, World!\n## Ünïcode café')
        expect(d.headings).toEqual([
            { level: 1, text: 'Hello, World!', id: 'hello-world' },
            { level: 2, text: 'Hello, World!', id: 'hello-world-1' },
            { level: 2, text: 'Ünïcode café', id: 'ünïcode-café' },
        ])
    })

    it('reads fenced and indented code without parsing inside', () => {
        const b = blocks('```JS title\nconst a = `*x*`;\n```\n\n    <b>raw</b>\n    line 2\n\n~~~~\n```\n~~~~')
        expect(b).toEqual([
            { type: 'code', lang: 'js', text: 'const a = `*x*`;' },
            { type: 'code', lang: '', text: '<b>raw</b>\nline 2' },
            { type: 'code', lang: '', text: '```' },
        ])
    })

    it('reads nested, ordered and task lists', () => {
        const b = blocks('- a\n  - b\n- [x] done\n- [ ] todo\n\n3. three\n4. four')
        expect(b[0].type).toBe('list')
        expect(b[0].ordered).toBe(false)
        expect(b[0].loose).toBe(false)
        expect(b[0].items.map((i: any) => i.task)).toEqual([null, true, false])
        expect(b[0].items[0].children[1].type).toBe('list')
        expect(b[1]).toMatchObject({ type: 'list', ordered: true, start: 3 })
        expect(b[1].items).toHaveLength(2)
    })

    it('tells loose lists from tight ones', () => {
        expect(blocks('- a\n\n- b')[0].loose).toBe(true)
        expect(blocks('- a\n- b')[0].loose).toBe(false)
    })

    it('keeps lazy continuation lines in a list item and a quote', () => {
        const b = blocks('- one\ncontinued\n\n> quote\nlazy')
        expect(text(b[0].items[0].children[0].children)).toBe('one\ncontinued')
        expect(text(b[1].children[0].children)).toBe('quote\nlazy')
    })

    it('reads GitHub alerts in block quotes', () => {
        const b = blocks('> [!WARNING]\n> Careful **now**')
        expect(b[0]).toMatchObject({ type: 'blockquote', alert: 'warning' })
        expect(text(b[0].children)).toBe('Careful now')
        expect(blocks('> plain')[0].alert).toBeNull()
    })

    it('reads tables with alignment and escaped pipes', () => {
        const b = blocks('| a | b | c |\n|:--|:-:|--:|\n| 1 | `x\\|y` | 3 |\n| only |')
        expect(b[0].type).toBe('table')
        expect(b[0].align).toEqual(['left', 'center', 'right'])
        expect(b[0].head.map(text)).toEqual(['a', 'b', 'c'])
        expect(b[0].rows.map((r: any) => r.map(text))).toEqual([['1', 'x|y', '3'], ['only', '', '']])
    })

    it('needs a matching delimiter row for a table', () => {
        expect(blocks('a | b\n--|--|--')[0].type).toBe('paragraph')
    })

    it('reads thematic breaks, but a dash line under text is a heading', () => {
        expect(blocks('***\n\n- - -').map((n: any) => n.type)).toEqual(['hr', 'hr'])
        expect(blocks('text\n---')[0].type).toBe('heading')
    })

    it('drops front matter', () => {
        const d = doc('---\ntitle: x\n---\n# Body')
        expect(d.frontMatter).toBe('title: x')
        expect(d.blocks[0].type).toBe('heading')
    })

    it('counts words outside code', () => {
        const d = doc('one two three\n\n```\nnot counted at all\n```\n')
        expect(d.words).toBe(3)
        expect(d.minutes).toBe(1)
    })
})

describe('inline', () => {
    it('reads emphasis, strong and strikethrough', () => {
        const n = inline('*a* **b** ***c*** _d_ __e__ ~~f~~')
        expect(n.filter((x: any) => x.type !== 'text').map((x: any) => x.type)).toEqual(['em', 'strong', 'em', 'em', 'strong', 'del'])
        expect(n[4].children[0].type).toBe('strong')
    })

    it('follows CommonMark nesting and the rule of three', () => {
        const types = (x: any): any => (x.type === 'text' ? x.value : { [x.type]: x.children.map(types) })
        expect(inline('*a **b** c*').map(types)).toEqual([{ em: ['a ', { strong: ['b'] }, ' c'] }])
        expect(inline('**a *b* c**').map(types)).toEqual([{ strong: ['a ', { em: ['b'] }, ' c'] }])
        expect(inline('*foo**bar**baz*').map(types)).toEqual([{ em: ['foo', { strong: ['bar'] }, 'baz'] }])
        expect(inline('**unclosed *em*').map(types)).toEqual(['**unclosed ', { em: ['em'] }])
        expect(inline('~one~ ~~two~~ ~~~three~~~').map(types)).toEqual([{ del: ['one'] }, ' ', { del: ['two'] }, ' ~~~three~~~'])
        expect(inline('[*a*](x) *b*').map(types)).toEqual([{ link: [{ em: ['a'] }] }, ' ', { em: ['b'] }])
    })

    it('leaves intraword underscores and lone stars alone', () => {
        expect(inline('snake_case_name')).toEqual([{ type: 'text', value: 'snake_case_name' }])
        expect(inline('2 * 3 * 4')).toEqual([{ type: 'text', value: '2 * 3 * 4' }])
    })

    it('reads code spans literally', () => {
        expect(inline('a `` b`c `` d')).toEqual([
            { type: 'text', value: 'a ' }, { type: 'code', value: 'b`c' }, { type: 'text', value: ' d' },
        ])
        expect(inline('`*no*`')[0]).toEqual({ type: 'code', value: '*no*' })
    })

    it('reads links, images and titles', () => {
        const [link] = inline('[the *site*](https://example.com/a_(b) "T")')
        expect(link).toMatchObject({ type: 'link', href: 'https://example.com/a_(b)', title: 'T' })
        expect(text(link.children)).toBe('the site')
        expect(inline('![alt *text*](img/a.png)')[0]).toMatchObject({ type: 'image', src: 'img/a.png', alt: 'alt text' })
        expect(inline('[x](<a b.md>)')[0]).toMatchObject({ href: 'a b.md' })
    })

    it('reads reference links and footnotes', () => {
        const d = doc('See [docs][d], [Docs], [d][] and a note[^1].\n\n[d]: https://d.example "Docs"\n[docs]: /x.md\n[^1]: The **note**.')
        const nodes = all(d.blocks)
        expect(nodes.filter((n) => n.type === 'link').map((n) => n.href)).toEqual(['https://d.example', '/x.md', 'https://d.example'])
        expect(nodes.find((n) => n.type === 'footref')).toMatchObject({ id: '1', n: 1 })
        const fns = d.blocks[d.blocks.length - 1]
        expect(fns.type).toBe('footnotes')
        expect(text(fns.items[0].children)).toBe('The note.')
    })

    it('reads autolinks and bare URLs', () => {
        expect(inline('<https://a.example/x>')[0]).toMatchObject({ type: 'link', href: 'https://a.example/x' })
        expect(inline('<me@example.com>')[0]).toMatchObject({ href: 'mailto:me@example.com' })
        const n = inline('see https://example.com/path. and www.example.org!')
        expect(n.filter((x: any) => x.type === 'link').map((x: any) => x.href)).toEqual(['https://example.com/path', 'https://www.example.org'])
        expect(inline('(https://example.com/a)')[1]).toMatchObject({ href: 'https://example.com/a' })
    })

    it('reads escapes, entities and hard breaks', () => {
        expect(inline('\\*not\\* &amp; &copy; &#x41; &bogus;')).toEqual([{ type: 'text', value: '*not* & © A &bogus;' }])
        expect(inline('a  \nb').map((x: any) => x.type)).toEqual(['text', 'br', 'text'])
        expect(inline('a\\\nb').map((x: any) => x.type)).toEqual(['text', 'br', 'text'])
    })
})

describe('safety', () => {
    it('drops unsafe link and image URLs but keeps their text', () => {
        expect(inline('[x](javascript:alert(1))')[0]).toEqual({ type: 'span', children: [{ type: 'text', value: 'x' }] })
        expect(inline('[x](java\tscript:alert(1))').some((n: any) => n.type === 'link')).toBe(false)
        expect(inline('[x](JAVASCRIPT:alert(1))')[0].type).toBe('span')
        expect(inline('[x](data:text/html,hi)')[0].type).toBe('span')
        expect(inline('![pic](javascript:x)')[0]).toEqual({ type: 'text', value: 'pic' })
        expect(inline('![pic](data:image/png;base64,AAAA)')[0].type).toBe('image')
        expect(inline('<javascript:alert(1)>')[0].type).toBe('text')
    })

    it('isSafeUrl follows the URL parser', () => {
        expect(md.isSafeUrl('https://x', 'link')).toBe(true)
        expect(md.isSafeUrl('mailto:a@b', 'link')).toBe(true)
        expect(md.isSafeUrl('#frag', 'link')).toBe(true)
        expect(md.isSafeUrl('../a.md', 'link')).toBe(true)
        expect(md.isSafeUrl(' \u0001javascript:x', 'link')).toBe(false)
        expect(md.isSafeUrl('vbscript:x', 'link')).toBe(false)
        expect(md.isSafeUrl('mailto:a@b', 'image')).toBe(false)
        expect(md.isSafeUrl('data:image/svg+xml,<svg>', 'image')).toBe(true)
        expect(md.isSafeUrl('data:image/svg+xml,<svg>', 'link')).toBe(false)
    })

    it('turns only allowed HTML into nodes, with checked attributes', () => {
        const b = blocks('<p align="center"><img src="logo.png" onerror="top.x=1" width="80"><br><kbd>⌘K</kbd></p>')
        const nodes = all(b)
        const p = nodes.find((n) => n.type === 'html' && n.tag === 'p')
        expect(p.attrs).toEqual({ align: 'center' })
        expect(nodes.find((n) => n.type === 'image')).toEqual({ type: 'image', src: 'logo.png', alt: '', title: '', width: '80', height: undefined, align: undefined })
        expect(nodes.some((n) => n.type === 'html' && n.tag === 'kbd')).toBe(true)
        expect(JSON.stringify(b)).not.toContain('onerror')
    })

    it('drops script, style and iframe with their content, and unknown tags but not their text', () => {
        const b = blocks('<script>top.x=1</script>\n\n<style>body{}</style>\n\nHi <custom-el>there</custom-el> <iframe src="x">inside</iframe>!')
        const json = JSON.stringify(b)
        expect(json).not.toMatch(/top\.x|body\{|inside|iframe|custom/)
        expect(text(b[0].children)).toBe('Hi there !')
    })

    it('checks href in raw anchors', () => {
        const nodes = all(blocks('<a href="javascript:alert(1)">a</a> <a href="https://ok.example" target="_top">b</a>'))
        const anchors = nodes.filter((n) => n.tag === 'a')
        expect(anchors.map((a) => a.attrs)).toEqual([{}, { href: 'https://ok.example' }])
    })

    it('keeps HTML containers open across Markdown blocks', () => {
        const b = blocks('<div align="center">\n\n# Title\n\nText\n\n</div>\n\nAfter')
        expect(b[0]).toMatchObject({ type: 'html', tag: 'div', attrs: { align: 'center' } })
        expect(b[0].children.map((n: any) => n.type)).toEqual(['heading', 'paragraph'])
        expect(b[1].type).toBe('paragraph')
    })

    it('reads details and summary', () => {
        const b = blocks('<details open>\n<summary>More</summary>\n\nHidden *text*\n\n</details>')
        expect(b[0]).toMatchObject({ tag: 'details', attrs: { open: true } })
        expect(b[0].children.find((n: any) => n.tag === 'summary')).toBeTruthy()
    })

    it('drops comments', () => {
        expect(blocks('<!-- hidden\nlines -->\n\nshown')).toEqual([{ type: 'paragraph', children: [{ type: 'text', value: 'shown' }] }])
        expect(inline('a <!-- x --> b')).toEqual([{ type: 'text', value: 'a  b' }])
    })

    it('survives deep nesting and stays fast on hostile input', () => {
        const inputs = [
            '>'.repeat(5000) + ' x',
            '['.repeat(20000) + 'a',
            '*'.repeat(5000) + 'a' + '*'.repeat(5000),
            '*a '.repeat(20000),
            'a* '.repeat(20000),
            '[a]('.repeat(10000),
            '<b>'.repeat(10000),
            '<div>\n'.repeat(5000),
            '```a\n'.repeat(10000),
            '- '.repeat(3000) + 'a',
            '# a' + ' '.repeat(50000) + 'b',
            '- a\n' + 'lazy\n'.repeat(20000),
        ]
        for (const input of inputs) {
            const t = Date.now()
            expect(() => doc(input)).not.toThrow()
            expect(Date.now() - t, input.slice(0, 12)).toBeLessThan(1500)
        }
        // Emphasis nesting is capped, so rendering it can't exhaust the stack.
        let depth = 0
        let n: any = inline('*'.repeat(5000) + 'a' + '*'.repeat(5000))
        while (n.find((x: any) => x.children)) { n = n.find((x: any) => x.children).children; depth++ }
        expect(depth).toBeLessThanOrEqual(50)
    })
})

describe('helpers', () => {
    it('resolves relative links against the document', () => {
        expect(md.resolveRelative('/home/user1/docs/a.md', '../b.md#Part%201')).toEqual({ path: '/home/user1/b.md', hash: 'Part 1' })
        expect(md.resolveRelative('/home/user1/a.md', 'img/x%20y.png?v=2')).toEqual({ path: '/home/user1/img/x y.png', hash: '' })
        expect(md.resolveRelative('/a.md', '../../../etc/x')).toEqual({ path: '/etc/x', hash: '' })
        expect(md.resolveRelative('/home/a.md', '#top')).toEqual({ path: '/home/a.md', hash: 'top' })
    })

    it('highlights code by language', () => {
        const runs = md.highlight('const x = "a"; // hi\nfoo(1)', 'javascript')
        const of = (c: string) => runs.filter((r: any) => r.c === c).map((r: any) => r.v)
        expect(of('kw')).toEqual(['const'])
        expect(of('str')).toEqual(['"a"'])
        expect(of('com')).toEqual(['// hi'])
        expect(of('fn')).toEqual(['foo'])
        expect(of('num')).toEqual(['1'])
        expect(runs.map((r: any) => r.v).join('')).toBe('const x = "a"; // hi\nfoo(1)')
    })

    it('highlights markup, JSON keys and diffs, and leaves unknown languages plain', () => {
        expect(md.highlight('<a href="x">t</a>', 'html').filter((r: any) => r.c === 'attr')[0].v).toBe('href')
        expect(md.highlight('{"k": 1}', 'json').find((r: any) => r.c === 'key').v).toBe('"k"')
        expect(md.highlight('+a\n-b\n', 'diff').map((r: any) => r.c)).toEqual(['ins', 'del'])
        expect(md.highlight('x', 'brainfuck')).toEqual([{ c: '', v: 'x' }])
        expect(md.languageOf('TSX')).toBe('ts')
    })
})
