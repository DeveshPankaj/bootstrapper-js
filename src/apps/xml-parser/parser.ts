// An XML parser for the XML viewer: a tree with the source position of every node and
// attribute, and well-formedness errors. It doesn't stop at the first error: it reports it
// and carries on, so the tree shows as much of a broken document as it can. Pure (no DOM),
// unit-tested in parser.test.ts.

/** Offsets into the source, [start, end). */
export type Span = { start: number; end: number }

export type XmlAttr = {
    name: string
    /** The value with entities decoded. */
    value: string
    /** The value as written, between its quotes. */
    raw: string
    quote: '"' | "'"
    span: Span
}

export type XmlElement = {
    kind: 'element'
    name: string
    attrs: XmlAttr[]
    children: XmlNode[]
    /** The whole element, from `<` of its start tag to `>` of its end tag. */
    span: Span
    openTag: Span
    closeTag?: Span
    selfClosing: boolean
}

export type XmlText = { kind: 'text'; value: string; raw: string; span: Span }
export type XmlCData = { kind: 'cdata'; value: string; span: Span }
export type XmlComment = { kind: 'comment'; value: string; span: Span }
/** `<?target …?>`, including the `<?xml …?>` declaration. */
export type XmlInstruction = { kind: 'pi'; target: string; value: string; span: Span }
export type XmlDoctype = { kind: 'doctype'; value: string; span: Span }

export type XmlNode = XmlElement | XmlText | XmlCData | XmlComment | XmlInstruction | XmlDoctype
export type XmlError = { message: string; span: Span }
export type XmlDocument = { nodes: XmlNode[]; errors: XmlError[] }

const NAME = /[A-Za-z_:À-￿][\w.\-:·À-￿]*/y
const SPACE = /[ \t\r\n]*/y
const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

/** 1-based line and column of an offset. */
export const lineColAt = (source: string, offset: number): { line: number; col: number } => {
    let line = 1, lineStart = 0
    const end = Math.min(Math.max(0, offset), source.length)
    for (let i = 0; i < end; i++) {
        if (source.charCodeAt(i) === 10) { line++; lineStart = i + 1 }
    }
    return { line, col: end - lineStart + 1 }
}

export const parseXml = (source: string): XmlDocument => {
    const n = source.length
    const errors: XmlError[] = []
    const nodes: XmlNode[] = []
    const stack: XmlElement[] = []
    let hasDoctype = false
    let rootSeen = false
    let i = 0
    // Elements already reported as broken, so "is not closed" isn't said twice.
    const reported = new Set<XmlElement>()

    const error = (message: string, start: number, end = start + 1) =>
        errors.push({ message, span: { start, end: Math.min(Math.max(end, start), n) } })
    const siblings = () => (stack.length ? stack[stack.length - 1].children : nodes)
    const readName = (at: number): string => {
        NAME.lastIndex = at
        const m = NAME.exec(source)
        return m ? m[0] : ''
    }
    const skipSpace = (at: number): number => {
        SPACE.lastIndex = at
        SPACE.exec(source)
        return SPACE.lastIndex
    }

    // Entities in text and attribute values. With a DOCTYPE, other named entities may be
    // declared there, so they are kept as written instead of being reported.
    const decode = (raw: string, offset: number): string => {
        if (raw.indexOf('&') < 0) return raw
        let out = ''
        let k = 0
        while (k < raw.length) {
            const amp = raw.indexOf('&', k)
            if (amp < 0) { out += raw.slice(k); break }
            out += raw.slice(k, amp)
            const semi = raw.indexOf(';', amp)
            const body = semi < 0 ? '' : raw.slice(amp + 1, semi)
            if (semi < 0 || !/^(#[0-9]+|#x[0-9A-Fa-f]+|[A-Za-z_:][\w.\-:]*)$/.test(body)) {
                error('A bare "&" must be written as &amp;', offset + amp)
                out += '&'
                k = amp + 1
                continue
            }
            if (body[0] === '#') {
                const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
                if (code > 0 && code <= 0x10ffff) out += String.fromCodePoint(code)
                else { error(`&${body}; is not a valid character`, offset + amp, offset + semi + 1); out += `&${body};` }
            } else if (PREDEFINED[body] !== undefined) {
                out += PREDEFINED[body]
            } else {
                if (!hasDoctype) error(`Unknown entity &${body};`, offset + amp, offset + semi + 1)
                out += `&${body};`
            }
            k = semi + 1
        }
        return out
    }

    // Reads `<!--`, `<![CDATA[` or `<?` up to its terminator; returns [body, end].
    const readUntil = (from: number, bodyStart: number, terminator: string, what: string): [string, number] => {
        const close = source.indexOf(terminator, bodyStart)
        if (close < 0) {
            error(`${what} is not closed (expected ${terminator})`, from, n)
            return [source.slice(bodyStart), n]
        }
        return [source.slice(bodyStart, close), close + terminator.length]
    }

    const closeElement = (el: XmlElement, closeTag: Span | undefined, end: number) => {
        el.closeTag = closeTag
        el.span = { start: el.span.start, end }
    }

    while (i < n) {
        const lt = source.indexOf('<', i)
        // Text up to the next tag.
        if (lt !== i) {
            const end = lt < 0 ? n : lt
            const raw = source.slice(i, end)
            if (raw.trim()) {
                if (!stack.length) error('Text outside the root element', i + raw.search(/\S/), end)
                siblings().push({ kind: 'text', raw, value: decode(raw, i), span: { start: i, end } })
            } else if (stack.length) {
                siblings().push({ kind: 'text', raw, value: raw, span: { start: i, end } })
            }
            i = end
            continue
        }

        if (source.startsWith('<!--', i)) {
            const [value, end] = readUntil(i, i + 4, '-->', 'Comment')
            if (value.includes('--')) error('"--" is not allowed inside a comment', i, end)
            siblings().push({ kind: 'comment', value, span: { start: i, end } })
            i = end
            continue
        }
        if (source.startsWith('<![CDATA[', i)) {
            const [value, end] = readUntil(i, i + 9, ']]>', 'CDATA section')
            if (!stack.length) error('CDATA outside the root element', i, end)
            siblings().push({ kind: 'cdata', value, span: { start: i, end } })
            i = end
            continue
        }
        if (/^<!DOCTYPE/i.test(source.slice(i, i + 9))) {
            // Up to the `>` that isn't inside the internal subset [ … ] or a quoted string.
            let k = i + 9, depth = 0, quote = ''
            for (; k < n; k++) {
                const c = source[k]
                if (quote) { if (c === quote) quote = ''; continue }
                if (c === '"' || c === "'") quote = c
                else if (c === '[') depth++
                else if (c === ']') depth = Math.max(0, depth - 1)
                else if (c === '>' && depth === 0) break
            }
            const end = k < n ? k + 1 : n
            if (k >= n) error('DOCTYPE is not closed', i, n)
            if (stack.length || rootSeen) error('DOCTYPE must come before the root element', i, end)
            hasDoctype = true
            nodes.push({ kind: 'doctype', value: source.slice(i + 9, k < n ? k : n).trim(), span: { start: i, end } })
            i = end
            continue
        }
        if (source.startsWith('<?', i)) {
            const [body, end] = readUntil(i, i + 2, '?>', 'Processing instruction')
            const target = readName(i + 2)
            if (!target) error('Expected a name after <?', i, end)
            if (target.toLowerCase() === 'xml' && i !== 0) error('The XML declaration must be at the very start', i, end)
            siblings().push({ kind: 'pi', target, value: body.slice(target.length).trim(), span: { start: i, end } })
            i = end
            continue
        }

        // End tag.
        if (source[i + 1] === '/') {
            const name = readName(i + 2)
            let k = skipSpace(i + 2 + name.length)
            if (source[k] !== '>') {
                error(name ? `Expected ">" to end </${name}>` : 'Expected a tag name after </', i, k + 1)
                const gt = source.indexOf('>', k)
                const lt2 = source.indexOf('<', k)
                k = gt >= 0 && (lt2 < 0 || gt < lt2) ? gt : (lt2 >= 0 ? lt2 - 1 : n - 1)
            }
            const end = Math.min(k + 1, n)
            const closeTag = { start: i, end }
            const at = name ? stack.map(e => e.name).lastIndexOf(name) : -1
            if (at < 0) {
                if (name) error(`</${name}> has no matching start tag`, i, end)
            } else {
                // Elements opened inside it and never closed.
                for (let d = stack.length - 1; d > at; d--) {
                    const open = stack[d]
                    if (!reported.has(open)) error(`<${open.name}> is not closed`, open.openTag.start, open.openTag.end)
                    closeElement(open, undefined, i)
                }
                closeElement(stack[at], closeTag, end)
                stack.length = at
            }
            i = end
            continue
        }

        // Start tag.
        const name = readName(i + 1)
        if (!name) {
            error('"<" must be followed by a tag name (write &lt; for a literal "<")', i)
            siblings().push({ kind: 'text', raw: '<', value: '<', span: { start: i, end: i + 1 } })
            i++
            continue
        }
        const attrs: XmlAttr[] = []
        let k = i + 1 + name.length
        let selfClosing = false
        let closed = false
        while (k < n) {
            const before = k
            k = skipSpace(k)
            if (source.startsWith('/>', k)) { selfClosing = true; closed = true; k += 2; break }
            if (source[k] === '>') { closed = true; k += 1; break }
            if (source[k] === '<') break // the tag never ended
            const attrName = readName(k)
            if (!attrName) { error(`Unexpected "${source[k]}" in <${name}>`, k); k++; continue }
            if (k === before) error(`Attributes need a space between them (before ${attrName})`, k, k + attrName.length)
            const attrStart = k
            k = skipSpace(k + attrName.length)
            if (source[k] !== '=') {
                error(`Attribute ${attrName} has no value`, attrStart, k)
                attrs.push({ name: attrName, value: '', raw: '', quote: '"', span: { start: attrStart, end: attrStart + attrName.length } })
                continue
            }
            k = skipSpace(k + 1)
            const quote = source[k]
            let raw: string
            let rawStart: number
            let q: '"' | "'" = '"'
            if (quote === '"' || quote === "'") {
                q = quote
                rawStart = k + 1
                const closeQ = source.indexOf(quote, rawStart)
                const stop = closeQ < 0 ? n : closeQ
                raw = source.slice(rawStart, stop)
                if (closeQ < 0) error(`The value of ${attrName} is not closed`, attrStart, n)
                k = closeQ < 0 ? n : closeQ + 1
            } else {
                rawStart = k
                const m = /[^\s>]*/y
                m.lastIndex = k
                raw = m.exec(source)![0].replace(/\/$/, '')
                error(`The value of ${attrName} must be in quotes`, attrStart, k + raw.length)
                k += raw.length
            }
            const ltInValue = raw.indexOf('<')
            if (ltInValue >= 0) error(`"<" is not allowed in an attribute value (write &lt;)`, rawStart + ltInValue)
            if (attrs.some(a => a.name === attrName)) error(`Duplicate attribute ${attrName}`, attrStart, k)
            attrs.push({ name: attrName, value: decode(raw, rawStart), raw, quote: q, span: { start: attrStart, end: k } })
        }
        const openTag = { start: i, end: k }
        const el: XmlElement = { kind: 'element', name, attrs, children: [], span: { start: i, end: k }, openTag, selfClosing }
        if (!closed) { error(`Start tag <${name}> is not closed`, i, k); reported.add(el) }
        if (!stack.length) {
            if (rootSeen) error('A document has one root element: this is a second one', i, k)
            rootSeen = true
        }
        siblings().push(el)
        if (!selfClosing) stack.push(el)
        i = k
    }

    for (let d = stack.length - 1; d >= 0; d--) {
        const open = stack[d]
        if (!reported.has(open)) error(`<${open.name}> is not closed`, open.openTag.start, open.openTag.end)
        closeElement(open, undefined, n)
    }
    if (!rootSeen && source.trim()) error('The document has no root element', 0, n)
    errors.sort((a, b) => a.span.start - b.span.start)
    return { nodes, errors }
}

// ─── Walking ───────────────────────────────────────────────────────────────────

export const isBlankText = (node: XmlNode) => node.kind === 'text' && !node.raw.trim()

/** Elements in the document, and how deep they nest. */
export const measure = (nodes: XmlNode[]): { elements: number; depth: number } => {
    let elements = 0, depth = 0
    const visit = (list: XmlNode[], d: number) => {
        for (const node of list) {
            if (node.kind !== 'element') continue
            elements++
            depth = Math.max(depth, d)
            visit(node.children, d + 1)
        }
    }
    visit(nodes, 1)
    return { elements, depth }
}

/**
 * Where `offset` is in the tree: the index of each element from the top down to the
 * innermost one whose span contains it (for revealing the caret's element in the tree).
 */
export const pathAt = (nodes: XmlNode[], offset: number): number[] => {
    const path: number[] = []
    let list = nodes
    for (;;) {
        const at = list.findIndex(x => x.kind === 'element' && x.span.start <= offset && offset < x.span.end)
        if (at < 0) return path
        path.push(at)
        list = (list[at] as XmlElement).children
    }
}

// ─── Writing ───────────────────────────────────────────────────────────────────

const attrsOf = (el: XmlElement) => el.attrs.map(a => ` ${a.name}=${a.quote}${a.raw}${a.quote}`).join('')

const preservesSpace = (el: XmlElement) => el.attrs.some(a => a.name === 'xml:space' && a.value === 'preserve')

const writeNode = (node: XmlNode, source: string, indent: string | null, depth: number, out: string[]) => {
    const pad = indent === null ? '' : indent.repeat(depth)
    switch (node.kind) {
        case 'text': {
            const text = node.raw.trim()
            if (text) out.push(pad + text)
            return
        }
        case 'comment': out.push(`${pad}<!--${node.value}-->`); return
        case 'cdata': out.push(`${pad}<![CDATA[${node.value}]]>`); return
        case 'pi':
        case 'doctype': out.push(pad + source.slice(node.span.start, node.span.end)); return
        case 'element': {
            // xml:space="preserve": its content is kept exactly as written.
            if (preservesSpace(node)) { out.push(pad + source.slice(node.span.start, node.span.end)); return }
            const open = `<${node.name}${attrsOf(node)}`
            const content = node.children.filter(c => !isBlankText(c))
            if (node.selfClosing) { out.push(`${pad}${open}/>`); return }
            if (!content.length) { out.push(`${pad}${open}></${node.name}>`); return }
            // Text-only content stays on the element's line.
            if (content.every(c => c.kind === 'text' || c.kind === 'cdata')) {
                const inner: string[] = []
                content.forEach(c => writeNode(c, source, null, 0, inner))
                out.push(`${pad}${open}>${inner.join('')}</${node.name}>`)
                return
            }
            out.push(`${pad}${open}>`)
            content.forEach(c => writeNode(c, source, indent, depth + 1, out))
            out.push(`${pad}</${node.name}>`)
        }
    }
}

/**
 * The document re-indented, one element per line; text is trimmed and kept on its
 * element's line when it's the only content. Attribute values, comments, CDATA and
 * xml:space="preserve" elements are written as they were.
 */
export const formatXml = (doc: XmlDocument, source: string, indent = '  '): string => {
    const out: string[] = []
    doc.nodes.forEach(node => writeNode(node, source, indent, 0, out))
    return out.join('\n') + '\n'
}

/** The document on one line: whitespace between tags removed, text trimmed. */
export const minifyXml = (doc: XmlDocument, source: string): string => {
    const out: string[] = []
    doc.nodes.forEach(node => writeNode(node, source, null, 0, out))
    return out.join('')
}
