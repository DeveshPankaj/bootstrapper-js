import { describe, expect, it } from 'vitest'
import { formatXml, lineColAt, measure, minifyXml, parseXml, pathAt, XmlElement } from './parser'

const root = (src: string) => parseXml(src).nodes.find((n): n is XmlElement => n.kind === 'element')!
const messages = (src: string) => parseXml(src).errors.map(e => e.message)

describe('parseXml', () => {
    it('builds the tree with attributes, text and positions', () => {
        const src = '<?xml version="1.0"?>\n<book id="7" lang=\'en\'><title>A &amp; B</title><empty/></book>'
        const doc = parseXml(src)
        expect(doc.errors).toEqual([])
        expect(doc.nodes[0]).toMatchObject({ kind: 'pi', target: 'xml', value: 'version="1.0"' })
        const book = root(src)
        expect(book.name).toBe('book')
        expect(book.attrs.map(a => [a.name, a.value, a.quote])).toEqual([['id', '7', '"'], ['lang', 'en', "'"]])
        expect(src.slice(book.span.start, book.span.end)).toBe(src.slice(src.indexOf('<book')))
        const [title, empty] = book.children as XmlElement[]
        expect(title.children[0]).toMatchObject({ kind: 'text', value: 'A & B', raw: 'A &amp; B' })
        expect(src.slice(title.openTag.start, title.openTag.end)).toBe('<title>')
        expect(src.slice(title.closeTag!.start, title.closeTag!.end)).toBe('</title>')
        expect(empty.selfClosing).toBe(true)
    })

    it('reads comments, CDATA, DOCTYPE with an internal subset, and namespaced names', () => {
        const src = '<!DOCTYPE note [<!ENTITY who "me">]>\n<n:note xmlns:n="urn:x"><!-- hi --><![CDATA[<raw> & stuff]]>&who;</n:note>'
        const doc = parseXml(src)
        expect(doc.errors).toEqual([])
        expect(doc.nodes[0]).toMatchObject({ kind: 'doctype' })
        const note = root(src)
        expect(note.name).toBe('n:note')
        expect(note.children.map(c => c.kind)).toEqual(['comment', 'cdata', 'text'])
        expect(note.children[1]).toMatchObject({ value: '<raw> & stuff' })
        // A DOCTYPE may declare entities: unknown ones are kept, not reported.
        expect(note.children[2]).toMatchObject({ value: '&who;' })
    })

    it('decodes character references', () => {
        expect(root('<a b="&#65;&#x42;">&#x1F600;</a>').attrs[0].value).toBe('AB')
        expect(root('<a>&#x1F600;</a>').children[0]).toMatchObject({ value: '😀' })
    })

    it('reports mismatched and unclosed tags, and keeps going', () => {
        const src = '<a><b><c></b></a>'
        const doc = parseXml(src)
        expect(doc.errors.map(e => e.message)).toEqual(['<c> is not closed'])
        expect(src.slice(doc.errors[0].span.start, doc.errors[0].span.end)).toBe('<c>')
        const a = root(src)
        expect((a.children[0] as XmlElement).name).toBe('b')
        expect(messages('<a><b>')).toEqual(['<a> is not closed', '<b> is not closed'])
        expect(messages('<a></b></a>')).toEqual(['</b> has no matching start tag'])
    })

    it('reports attribute mistakes', () => {
        expect(messages('<a b="1" b="2"/>')).toEqual(['Duplicate attribute b'])
        expect(messages('<a b=1/>')).toEqual(['The value of b must be in quotes'])
        expect(messages('<a b/>')).toEqual(['Attribute b has no value'])
        expect(messages('<a b="1"c="2"/>')).toEqual(['Attributes need a space between them (before c)'])
        expect(messages('<a b="x<y"/>')).toEqual(['"<" is not allowed in an attribute value (write &lt;)'])
        expect(messages('<a b="1>')).toEqual(['Start tag <a> is not closed', 'The value of b is not closed'])
    })

    it('reports document-level mistakes', () => {
        expect(messages('<a/><b/>')).toEqual(['A document has one root element: this is a second one'])
        expect(messages('hello <a/>')).toEqual(['Text outside the root element'])
        expect(messages('<!-- only a comment -->')).toEqual(['The document has no root element'])
        expect(messages('')).toEqual([])
        expect(messages('<a>x & y</a>')).toEqual(['A bare "&" must be written as &amp;'])
        expect(messages('<a>&nbsp;</a>')).toEqual(['Unknown entity &nbsp;'])
        expect(messages('<a>1 < 2</a>')).toEqual(['"<" must be followed by a tag name (write &lt; for a literal "<")'])
        expect(messages('<a><!-- open</a>')).toEqual(['<a> is not closed', 'Comment is not closed (expected -->)'])
        expect(messages(' <?xml version="1.0"?><a/>')).toEqual(['The XML declaration must be at the very start'])
    })
})

describe('helpers', () => {
    it('lineColAt counts from 1', () => {
        expect(lineColAt('ab\ncd', 0)).toEqual({ line: 1, col: 1 })
        expect(lineColAt('ab\ncd', 4)).toEqual({ line: 2, col: 2 })
    })

    it('measure counts elements and depth', () => {
        expect(measure(parseXml('<a><b><c/></b><b/></a>').nodes)).toEqual({ elements: 4, depth: 3 })
    })

    it('pathAt gives the indices down to the innermost element', () => {
        const src = '<?xml version="1.0"?><a><x/><b>text</b></a>'
        expect(pathAt(parseXml(src).nodes, src.indexOf('text'))).toEqual([1, 1])
        expect(pathAt(parseXml(src).nodes, src.length)).toEqual([])
    })
})

describe('formatXml / minifyXml', () => {
    const src = '<?xml version="1.0"?><root a=\'1\'>\n<item>one</item><item><sub>two</sub>   </item><empty></empty><self/><!--c--><pre xml:space="preserve">  keep\n  me </pre></root>'

    it('indents one element per line and keeps text inline', () => {
        const doc = parseXml(src)
        expect(doc.errors).toEqual([])
        expect(formatXml(doc, src)).toBe([
            '<?xml version="1.0"?>',
            "<root a='1'>",
            '  <item>one</item>',
            '  <item>',
            '    <sub>two</sub>',
            '  </item>',
            '  <empty></empty>',
            '  <self/>',
            '  <!--c-->',
            '  <pre xml:space="preserve">  keep\n  me </pre>',
            '</root>',
            '',
        ].join('\n'))
    })

    it('minifies to one line', () => {
        expect(minifyXml(parseXml(src), src)).toBe(
            '<?xml version="1.0"?><root a=\'1\'><item>one</item><item><sub>two</sub></item><empty></empty><self/><!--c--><pre xml:space="preserve">  keep\n  me </pre></root>')
    })

    it('round-trips: formatting a formatted document changes nothing', () => {
        const once = formatXml(parseXml(src), src)
        expect(formatXml(parseXml(once), once)).toBe(once)
        expect(minifyXml(parseXml(once), once)).toBe(minifyXml(parseXml(src), src))
    })
})
