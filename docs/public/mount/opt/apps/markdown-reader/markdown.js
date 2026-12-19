// Markdown → a small syntax tree, for the Markdown app (main.js turns it into React elements;
// nothing here touches the DOM). Pure, so testing/unit/markdown-reader.test.ts can pin it down.
//
// It reads CommonMark blocks (headings, paragraphs, lists with tasks, block quotes with GitHub
// alerts, fenced and indented code, rules), GitHub tables, footnotes, reference links, front
// matter, and the inline basics (emphasis, code, links, images, autolinks, strikethrough, breaks).
//
// SECURITY (audit WIN-8, APP-4): the tree holds text, never markup, and main.js renders it with
// React, so nothing from the file becomes HTML on its own:
//   - raw HTML becomes nodes only for the tags in HTML_TAGS and the attributes htmlAttrs keeps;
//     other tags are dropped (their text stays), and DROP_TAGS go with their content;
//   - link URLs must be http(s), mailto, a #fragment or relative; image URLs http(s), relative
//     or data:image (isSafeUrl). Anything else is dropped and its text kept.

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«',
  raquo: '»', bull: '•', middot: '·', deg: '°', plusmn: '±', times: '×', divide: '÷', larr: '←',
  rarr: '→', uarr: '↑', darr: '↓', harr: '↔', check: '✓', euro: '€', pound: '£', yen: '¥', cent: '¢',
  sect: '§', para: '¶', shy: '\u00ad', zwj: '\u200d', zwnj: '\u200c', ensp: '\u2002', emsp: '\u2003',
  thinsp: '\u2009', hearts: '♥', star: '☆', infin: '∞', ne: '≠', le: '≤', ge: '≥', frac12: '½',
};
const ENTITY_RE = /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;
const decodeEntities = (s) => (s.indexOf('&') < 0 ? s : s.replace(ENTITY_RE, (m, e) => {
  if (e[0] === '#') {
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd';
  }
  return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : m;
}));
const PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
const unescapeMd = (s) => s.replace(/\\([!-/:-@[-`{-~])/g, '$1');
const isPunct = (c) => !!c && (PUNCT.includes(c) || /[\p{P}\p{S}]/u.test(c));
const isSpace = (c) => c === undefined || /\s/.test(c);
const isWordChar = (c) => !!c && /[\p{L}\p{N}]/u.test(c);

/**
 * True when an (unescaped) URL may be used. Browsers ignore tabs and newlines inside URLs and
 * leading/trailing controls and spaces, so the scheme is read after removing those, exactly like
 * the URL parser would.
 */
function isSafeUrl(raw, kind) {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
  if (!cleaned) return false;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned);
  const scheme = m && m[1].toLowerCase();
  if (!scheme) return true; // relative, #fragment, //host (network path)
  if (scheme === 'http' || scheme === 'https') return true;
  if (kind === 'link') return scheme === 'mailto';
  return /^data:image\/[a-z0-9.+-]+[;,]/i.test(cleaned);
}

/** A link target in the vfs, from a document's path and a relative href ("../a.md#x"). */
function resolveRelative(docPath, href) {
  let h = String(href || '').trim();
  let hash = '';
  const hi = h.indexOf('#');
  if (hi >= 0) { hash = h.slice(hi + 1); h = h.slice(0, hi); }
  const qi = h.indexOf('?');
  if (qi >= 0) h = h.slice(0, qi);
  try { h = decodeURIComponent(h); } catch (_) { /* keep as written */ }
  try { hash = decodeURIComponent(hash); } catch (_) { /* keep as written */ }
  if (!h) return { path: docPath, hash };
  const joined = h.startsWith('/') ? h : `${docPath.slice(0, docPath.lastIndexOf('/'))}/${h}`;
  const out = [];
  for (const part of joined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return { path: `/${out.join('/')}`, hash };
}

/** GitHub-style heading slug: "Hello, World!" → "hello-world". */
const slugify = (s) => String(s).trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const normLabel = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** The text of a list of inline nodes (for alt text, slugs and the outline). */
function plainText(nodes) {
  let out = '';
  for (const n of nodes || []) {
    if (n.type === 'text' || n.type === 'code') out += n.value;
    else if (n.type === 'image') out += n.alt || '';
    else if (n.type === 'br') out += ' ';
    else if (n.children) out += plainText(n.children);
  }
  return out;
}

// ── Raw HTML ────────────────────────────────────────────────────────────────────
// Tags that become nodes; their attributes go through htmlAttrs. Everything else is dropped.
const HTML_TAGS = new Set([
  'a', 'abbr', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'dd',
  'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'nav', 'ol', 'p', 'picture', 'pre',
  'q', 's', 'samp', 'section', 'small', 'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'var',
]);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
// Dropped together with everything inside them.
const DROP_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'textarea', 'title', 'noscript', 'template', 'xmp', 'plaintext', 'select', 'svg', 'math', 'noembed', 'frameset', 'frame', 'head', 'audio', 'video', 'canvas', 'applet']);
// Containers where text between tags isn't allowed (it's whitespace in practice).
const NO_TEXT = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'ul', 'ol', 'dl', 'picture']);
const ALIGNABLE = new Set(['p', 'div', 'center', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'figure', 'td', 'th', 'img', 'header', 'footer']);
const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const TAG_RE_SRC = '<(\\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\\s+[^\\s"\'>/=]+(?:\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+))?)*)\\s*(\\/?)>';
const TAG_AT = new RegExp(`^${TAG_RE_SRC}`);

function parseAttrs(s) {
  const out = Object.create(null);
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(s))) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** The attributes kept for an allowed tag. URLs are checked; nothing else gets through. */
function htmlAttrs(tag, a) {
  const out = {};
  const anchor = a.id || a.name;
  if (anchor && /^[\w.:-]{1,100}$/.test(anchor)) out.anchor = anchor;
  if (tag === 'a' && a.href !== undefined && isSafeUrl(a.href, 'link')) out.href = a.href.trim();
  if (tag === 'img') {
    if (a.src !== undefined && isSafeUrl(a.src, 'image')) out.src = a.src.trim();
    if (a.alt) out.alt = a.alt.slice(0, 500);
    for (const k of ['width', 'height']) if (a[k] && /^\d{1,4}(px|%)?$/.test(a[k])) out[k] = a[k];
  }
  if ((tag === 'a' || tag === 'img' || tag === 'abbr') && a.title) out.title = a.title.slice(0, 500);
  if (ALIGNABLE.has(tag) && a.align && /^(left|right|center|justify)$/i.test(a.align)) out.align = a.align.toLowerCase();
  if (tag === 'td' || tag === 'th') {
    for (const k of ['colspan', 'rowspan']) if (a[k] && /^\d{1,3}$/.test(a[k]) && +a[k] > 0 && +a[k] <= 100) out[k] = +a[k];
  }
  if (tag === 'details' && 'open' in a) out.open = true;
  if (tag === 'ol' && a.start && /^\d{1,9}$/.test(a.start)) out.start = +a.start;
  return out;
}

function htmlTokens(src) {
  const out = [];
  const re = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|${TAG_RE_SRC}`, 'g');
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ t: 'text', v: src.slice(last, m.index) });
    if (!m[0].startsWith('<!--')) {
      out.push(m[1] ? { t: 'close', name: m[2].toLowerCase() } : { t: 'open', name: m[2].toLowerCase(), attrs: parseAttrs(m[3] || ''), self: !!m[4] });
    }
    last = re.lastIndex;
  }
  if (last < src.length) out.push({ t: 'text', v: src.slice(last) });
  return out;
}

const imageNode = (attrs) => (attrs.src ? { type: 'image', src: attrs.src, alt: attrs.alt || '', title: attrs.title || '', width: attrs.width, height: attrs.height, align: attrs.align } : null);

// Applies an HTML block to the tree being built. Containers it leaves open (a `<div align="center">`
// on its own line, `<details>`) take the Markdown blocks that follow until their closing tag.
function applyHtml(src, stack, root) {
  const top = () => stack[stack.length - 1];
  const cur = () => (stack.length ? top().children : root);
  const toks = htmlTokens(src);
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === 'text') {
      if (stack.length && NO_TEXT.has(top().tag)) continue;
      const v = decodeEntities(tk.v);
      if (!v.trim()) { if (stack.length && v) cur().push({ type: 'text', value: ' ' }); continue; }
      cur().push({ type: 'text', value: v });
    } else if (tk.t === 'open') {
      if (DROP_TAGS.has(tk.name)) {
        let depth = 1;
        while (++k < toks.length) {
          const t2 = toks[k];
          if (t2.t === 'open' && t2.name === tk.name && !t2.self) depth++;
          else if (t2.t === 'close' && t2.name === tk.name && --depth === 0) break;
        }
        continue;
      }
      if (!HTML_TAGS.has(tk.name)) continue;
      const attrs = htmlAttrs(tk.name, tk.attrs);
      if (tk.name === 'img') { const img = imageNode(attrs); if (img) cur().push(img); else if (attrs.alt) cur().push({ type: 'text', value: attrs.alt }); continue; }
      if (tk.name === 'br') { cur().push({ type: 'br' }); continue; }
      if (tk.name === 'hr') { cur().push({ type: 'hr' }); continue; }
      if (VOID_TAGS.has(tk.name) || tk.self || stack.length >= 48) continue;
      const node = { type: 'html', tag: tk.name, attrs, children: [] };
      cur().push(node);
      stack.push(node);
    } else {
      for (let s = stack.length - 1; s >= 0; s--) if (stack[s].tag === tk.name) { stack.length = s; break; }
    }
  }
}

// ── Blocks ──────────────────────────────────────────────────────────────────────
const RE_ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)/;
// "## Title ##" → [2, 'Title']
function atxHeading(line) {
  const m = RE_ATX.exec(line);
  if (!m) return null;
  let text = line.slice(m[0].length).trim();
  const close = /(?:^|[ \t])#+$/.exec(text);
  if (close) text = text.slice(0, close.index).trim();
  return [m[1].length, text];
}
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_QUOTE = /^ {0,3}> ?/;
const RE_LIST = /^( {0,3})([-+*]|\d{1,9}[.)])( +|$)(.*)$/;
const RE_SETEXT1 = /^ {0,3}=+[ \t]*$/;
const RE_SETEXT2 = /^ {0,3}-+[ \t]*$/;
const RE_HTML_START = /^ {0,3}<(?:!--|\/?(address|article|aside|blockquote|center|details|dialog|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|picture|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul|script|style|iframe|textarea|noscript|template|svg|object|video|audio|canvas|img|a|br)(?=[\s/>]|$))/i;
const RE_HTML_ALONE = /^ {0,3}<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>[ \t]*$/;
const RE_ALERT = /^ {0,3}\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;

const isBlank = (l) => !l || /^[ \t]*$/.test(l);
const indentOf = (l) => /^ */.exec(l)[0].length;
const expandIndent = (line) => line.replace(/^[ \t]+/, (ws) => {
  let col = 0;
  for (const ch of ws) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return ' '.repeat(col);
});
function fenceOpen(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m || (m[2][0] === '`' && m[3].includes('`'))) return null;
  return { indent: m[1].length, char: m[2][0], len: m[2].length, lang: unescapeMd(m[3].trim().split(/\s+/)[0] || '').toLowerCase() };
}
const fenceCloses = (line, f) => { const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line); return !!m && m[1][0] === f.char && m[1].length >= f.len; };
function listMatch(line) {
  const m = RE_LIST.exec(line);
  if (!m) return null;
  const indent = m[1].length, marker = m[2];
  const spaces = m[3].length;
  const content = m[4];
  const offset = indent + marker.length + (spaces === 0 || spaces > 4 || !content ? 1 : spaces);
  return { indent, marker, ordered: /\d/.test(marker), delim: marker.slice(-1), content: spaces > 4 ? ' '.repeat(spaces - 1) + content : content, offset };
}
const splitRow = (line) => {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
};
const isDelimiterRow = (line) => !!line && line.includes('|') && /^ {0,3}\|?(?:[ \t]*:?-+:?[ \t]*\|)*[ \t]*:?-+:?[ \t]*\|?[ \t]*$/.test(line);
const tableStarts = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && isDelimiterRow(lines[i + 1]) && splitRow(lines[i]).length === splitRow(lines[i + 1]).length;

// A line that ends a paragraph (and so can't be its lazy continuation).
function startsBlock(line, inParagraph) {
  if (RE_ATX.test(line) || RE_HR.test(line) || RE_QUOTE.test(line) || fenceOpen(line)) return true;
  if (RE_HTML_START.test(line)) return true;
  const m = listMatch(line);
  if (m) return !inParagraph || (!!m.content.trim() && (!m.ordered || /^1[.)]$/.test(m.marker)));
  return false;
}
// Tracks whether the lines pushed so far leave a code fence open.
function fenceTracker() {
  let f = null;
  return { push(l) { if (f) { if (fenceCloses(l, f)) f = null; } else f = fenceOpen(l); }, get open() { return !!f; } };
}

// Pulls out reference-link definitions ([id]: url "title") and footnote definitions ([^1]: …).
function collectDefinitions(lines, ctx) {
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) { if (fenceCloses(line, fence)) fence = null; out.push(line); continue; }
    const f = fenceOpen(line);
    if (f) { fence = f; out.push(line); continue; }
    if (/^ {4,}/.test(line)) { out.push(line); continue; }
    let m = /^ {0,3}\[\^([^\]\s]{1,64})\]:[ \t]?(.*)$/.exec(line);
    if (m) {
      const body = [m[2]];
      while (i + 1 < lines.length && (/^ {2,}\S/.test(lines[i + 1]) || (isBlank(lines[i + 1]) && /^ {4,}\S/.test(lines[i + 2] || '')))) {
        i++;
        body.push(lines[i].replace(/^ {1,4}/, ''));
      }
      const key = normLabel(m[1]);
      if (!ctx.footnotes.defs.has(key)) ctx.footnotes.defs.set(key, body.join('\n').trim());
      continue;
    }
    m = /^ {0,3}\[((?:[^\]\\]|\\.){1,999})\]:[ \t]*(?:<([^>\n]*)>|(\S+))(?:[ \t]+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?[ \t]*$/.exec(line);
    if (m && !m[1].startsWith('^')) {
      const key = normLabel(m[1]);
      if (!ctx.refs.has(key)) ctx.refs.set(key, { url: m[2] ?? m[3], title: decodeEntities(unescapeMd(m[4] ?? m[5] ?? m[6] ?? '')) });
      continue;
    }
    out.push(line);
  }
  return out;
}

function parseBlocks(lines, ctx, depth) {
  const root = [];
  if (depth > 32) { root.push({ type: 'paragraph', children: [{ type: 'text', value: lines.join('\n') }] }); return root; }
  const stack = []; // HTML containers left open by an HTML block
  const push = (b) => (stack.length ? stack[stack.length - 1].children : root).push(b);
  const heading = (level, text) => ({ type: 'heading', level, children: parseInline(text, ctx, 0) });
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }
    let m;
    const f = fenceOpen(line);
    if (f) {
      const code = [];
      i++;
      while (i < lines.length && !fenceCloses(lines[i], f)) { code.push(lines[i].replace(new RegExp(`^ {0,${f.indent}}`), '')); i++; }
      i++;
      push({ type: 'code', lang: f.lang, text: code.join('\n') });
      continue;
    }
    if ((m = atxHeading(line))) { push(heading(m[0], m[1])); i++; continue; }
    if (RE_HR.test(line)) { push({ type: 'hr' }); i++; continue; }
    if (RE_QUOTE.test(line)) {
      const inner = [];
      const fence = fenceTracker();
      const add = (l) => { inner.push(l); fence.push(l); i++; };
      while (i < lines.length) {
        const l = lines[i];
        if (RE_QUOTE.test(l)) { add(expandIndent(l.replace(RE_QUOTE, ''))); continue; }
        if (!isBlank(l) && inner.length && !isBlank(inner[inner.length - 1]) && !startsBlock(l, true) && !fence.open) { add(l); continue; }
        break;
      }
      let alert = null;
      const am = RE_ALERT.exec(inner[0] || '');
      if (am) { alert = am[1].toLowerCase(); inner.shift(); }
      push({ type: 'blockquote', alert, children: parseBlocks(inner, ctx, depth + 1) });
      continue;
    }
    if ((m = listMatch(line))) { const r = parseList(lines, i, ctx, depth); push(r.node); i = r.next; continue; }
    if (/^ {4,}\S/.test(line)) {
      const code = [];
      while (i < lines.length && (/^ {4,}/.test(lines[i]) || isBlank(lines[i]))) { code.push(lines[i].slice(4)); i++; }
      while (code.length && !code[code.length - 1].trim()) code.pop();
      push({ type: 'code', lang: '', text: code.join('\n') });
      continue;
    }
    if (RE_HTML_START.test(line) || RE_HTML_ALONE.test(line)) {
      const html = [line];
      const comment = /^ {0,3}<!--/.test(line);
      const raw = /^ {0,3}<(script|style|pre|textarea)(?=[\s>]|$)/i.exec(line);
      const ends = (l) => (comment ? l.includes('-->') : raw ? new RegExp(`</${raw[1]}\\s*>`, 'i').test(l) : false);
      if (!ends(line)) {
        i++;
        while (i < lines.length && (comment || raw ? true : !isBlank(lines[i]))) {
          html.push(lines[i]);
          if (ends(lines[i])) break;
          i++;
        }
      }
      i++;
      applyHtml(html.join('\n'), stack, root);
      continue;
    }
    if (tableStarts(lines, i)) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /^-+:$/.test(c) ? 'right' : /^:-+$/.test(c) ? 'left' : null));
      i += 2;
      const rows = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|') && !startsBlock(lines[i], true)) {
        const cells = splitRow(lines[i]);
        rows.push(head.map((_, c) => parseInline(cells[c] || '', ctx, 0)));
        i++;
      }
      push({ type: 'table', align, head: head.map((c) => parseInline(c, ctx, 0)), rows });
      continue;
    }
    // A paragraph, or a setext heading.
    const para = [line.replace(/^ {0,3}/, '')];
    let setext = 0;
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (isBlank(l)) break;
      if (RE_SETEXT1.test(l)) { setext = 1; i++; break; }
      if (RE_SETEXT2.test(l)) { setext = 2; i++; break; }
      if (startsBlock(l, true) || tableStarts(lines, i)) break;
      para.push(l.replace(/^ +/, ''));
      i++;
    }
    const text = para.join('\n').replace(/[ \t]+$/, '');
    push(setext ? heading(setext, text) : { type: 'paragraph', children: parseInline(text, ctx, 0) });
  }
  return root;
}

function parseList(lines, start, ctx, depth) {
  const first = listMatch(lines[start]);
  const items = [];
  let loose = false;
  let i = start;
  while (i < lines.length) {
    const m = listMatch(lines[i]);
    if (!m || m.ordered !== first.ordered || m.delim !== first.delim || RE_HR.test(lines[i])) break;
    const body = [m.content];
    const fence = fenceTracker();
    fence.push(m.content);
    const add = (l) => { body.push(l); fence.push(l); i++; };
    let blankRun = 0, innerBlank = false;
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (isBlank(l)) { add(''); blankRun++; continue; }
      if (indentOf(l) >= m.offset) { if (blankRun) innerBlank = true; add(l.slice(m.offset)); blankRun = 0; continue; }
      if (!blankRun && !listMatch(l) && !startsBlock(l, true) && !fence.open && body[body.length - 1].trim()) { add(l.trim()); continue; }
      break;
    }
    while (body.length && !body[body.length - 1].trim()) body.pop();
    let task = null;
    const tm = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0] || '');
    if (tm) { task = tm[1] !== ' '; body[0] = body[0].slice(tm[0].length); }
    const children = parseBlocks(body.map(expandIndent), ctx, depth + 1);
    if (innerBlank && children.length > 1) loose = true;
    items.push({ task, children });
    const next = i < lines.length ? listMatch(lines[i]) : null;
    const continues = next && next.ordered === first.ordered && next.delim === first.delim && !RE_HR.test(lines[i]);
    if (blankRun && continues) loose = true;
    if (!continues) break;
  }
  return { node: { type: 'list', ordered: first.ordered, start: first.ordered ? parseInt(first.marker, 10) : 1, loose, items }, next: i };
}

// ── Inline ──────────────────────────────────────────────────────────────────────
const runLength = (s, i, ch) => { let j = i; while (s[j] === ch) j++; return j - i; };
function findCodeClose(s, from, run) {
  let j = s.indexOf('`', from);
  while (j >= 0) {
    const r = runLength(s, j, '`');
    if (r === run) return j;
    j = s.indexOf('`', j + r);
  }
  return -1;
}
// For each `[` in s, the index of the `]` that closes it, or -1 (nested brackets, escapes and code
// spans respected). One pass, so a line of 10,000 `[` stays linear.
function bracketTable(s) {
  const match = new Map();
  const stack = [];
  for (let j = 0; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '`') { const r = runLength(s, j, '`'); const e = findCodeClose(s, j + r, r); j = (e >= 0 ? e + r : j + r) - 1; continue; }
    if (c === '[') { stack.push(j); match.set(j, -1); } else if (c === ']' && stack.length) match.set(stack.pop(), j);
  }
  return match;
}
function parseDestination(full, start) {
  const s = full.slice(start, start + 8192); // a destination and title longer than this isn't a link
  const r = destinationAt(s);
  return r && { url: r.url, title: r.title, end: start + r.end };
}
function destinationAt(s) {
  let j = 0;
  while (s[j] === ' ' || s[j] === '\n') j++;
  let url = '';
  if (s[j] === '<') {
    const e = s.indexOf('>', j + 1);
    if (e < 0 || s.slice(j + 1, e).includes('\n')) return null;
    url = s.slice(j + 1, e);
    j = e + 1;
  } else {
    let depth = 0;
    const st = j;
    while (j < s.length) {
      const c = s[j];
      if (c === '\\' && j + 1 < s.length) { j += 2; continue; }
      if (c === '(') { if (++depth > 32) return null; } else if (c === ')') { if (depth === 0) break; depth--; } else if (/\s/.test(c)) break;
      j++;
    }
    url = s.slice(st, j);
  }
  while (s[j] === ' ' || s[j] === '\n') j++;
  let title = '';
  if (s[j] === '"' || s[j] === "'" || s[j] === '(') {
    const close = s[j] === '(' ? ')' : s[j];
    let e = j + 1;
    while (e < s.length && s[e] !== close) { if (s[e] === '\\') e++; e++; }
    if (e >= s.length) return null;
    title = decodeEntities(unescapeMd(s.slice(j + 1, e)));
    j = e + 1;
    while (s[j] === ' ' || s[j] === '\n') j++;
  }
  if (s[j] !== ')') return null;
  return { url, title, end: j + 1 };
}

function parseLinkAt(s, i, ctx, isImage, depth, brackets) {
  const close = brackets.get(i);
  if (close === undefined || close < 0) return null;
  const text = s.slice(i + 1, close);
  let j = close + 1;
  let dest = null, title = '';
  if (s[j] === '(') {
    const d = parseDestination(s, j + 1);
    if (d) { dest = d.url; title = d.title; j = d.end; }
  }
  if (dest === null) {
    let label = text;
    if (s[j] === '[') {
      const c2 = s.indexOf(']', j + 1);
      if (c2 > 0) {
        const raw = s.slice(j + 1, c2);
        if (ctx.refs.has(normLabel(raw || text))) { label = raw || text; j = c2 + 1; }
      }
    }
    const ref = ctx.refs.get(normLabel(label));
    if (!ref) return null;
    dest = ref.url;
    title = ref.title;
  }
  const url = decodeEntities(unescapeMd(dest)).trim();
  if (isImage) {
    const alt = plainText(parseInline(text, ctx, depth + 1));
    return { node: isSafeUrl(url, 'image') ? { type: 'image', src: url, alt, title } : { type: 'text', value: alt }, end: j };
  }
  const children = parseInline(text, ctx, depth + 1);
  return { node: isSafeUrl(url, 'link') ? { type: 'link', href: url, title, children } : { type: 'span', children }, end: j };
}

// For each `<tag …>` in s (keyed by the index after it), its closing tag, or null. One pass per
// tag name, cached for the string being parsed.
function closeTagTable(s, tag, cache) {
  if (cache.has(tag)) return cache.get(tag);
  const table = new Map();
  const stack = [];
  const re = new RegExp(`<(/?)${tag}(?=[\\s/>])[^>]*>`, 'gi');
  let m;
  while ((m = re.exec(s))) {
    if (m[1]) { if (stack.length) table.set(stack.pop(), { start: m.index, end: re.lastIndex }); } else if (!m[0].endsWith('/>')) { stack.push(re.lastIndex); table.set(re.lastIndex, null); }
  }
  cache.set(tag, table);
  return table;
}

// `<…>` in a paragraph: an autolink, a comment, or a tag (only allowed ones become nodes).
function parseAngle(s, i, ctx, depth, tags) {
  const rest = s.slice(i, i + 4096);
  let m;
  if ((m = /^<!--[\s\S]*?-->/.exec(rest))) return { node: null, end: i + m[0].length };
  if ((m = /^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*)>/.exec(rest))) {
    const url = m[1];
    return { node: isSafeUrl(url, 'link') ? { type: 'link', href: url, title: '', children: [{ type: 'text', value: url }] } : { type: 'text', value: m[0] }, end: i + m[0].length };
  }
  if ((m = /^<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)>/.exec(rest))) {
    return { node: { type: 'link', href: `mailto:${m[1]}`, title: '', children: [{ type: 'text', value: m[1] }] }, end: i + m[0].length };
  }
  if ((m = TAG_AT.exec(rest))) {
    const end = i + m[0].length;
    const tag = m[2].toLowerCase();
    if (m[1]) return { node: null, end }; // a stray closing tag
    if (DROP_TAGS.has(tag)) { const c = closeTagTable(s, tag, tags).get(end); return { node: null, end: c ? c.end : s.length }; }
    const attrs = htmlAttrs(tag, parseAttrs(m[3] || ''));
    if (tag === 'br') return { node: { type: 'br' }, end };
    if (tag === 'img') { const img = imageNode(attrs); return { node: img || (attrs.alt ? { type: 'text', value: attrs.alt } : null), end }; }
    if (!HTML_TAGS.has(tag) || VOID_TAGS.has(tag) || m[4]) return { node: null, end };
    const c = closeTagTable(s, tag, tags).get(end);
    if (!c) return { node: null, end };
    return { node: { type: 'html', tag, attrs, children: parseInline(s.slice(end, c.start), ctx, depth + 1) }, end: c.end };
  }
  return null;
}

// Emphasis (* _ ** __ ***) and strikethrough (~ ~~) by CommonMark's delimiter algorithm: parseInline
// leaves each run as a { type: 'delim' } node with whether it can open or close, then this pairs
// closers with the nearest matching opener, left to right. Linear in practice, with no recursion.
const MAX_EMPHASIS_DEPTH = 48;
function processEmphasis(list) {
  if (!list.some((n) => n.type === 'delim')) return mergeText(list);
  const head = { next: null };
  let prev = head, firstDelim = null, lastDelim = null;
  for (const node of list) {
    const c = { node, prev, next: null, depth: 0 };
    prev.next = c;
    prev = c;
    if (node.type === 'delim') { c.dprev = lastDelim; c.dnext = null; if (lastDelim) lastDelim.dnext = c; else firstDelim = c; lastDelim = c; }
  }
  const unlinkDelim = (d) => {
    if (d.gone) return;
    d.gone = true;
    if (d.dprev) d.dprev.dnext = d.dnext; else firstDelim = d.dnext;
    if (d.dnext) d.dnext.dprev = d.dprev;
  };
  const unlinkCell = (c) => { c.prev.next = c.next; if (c.next) c.next.prev = c.prev; };
  const bottoms = Object.create(null);
  let cur = firstDelim;
  while (cur) {
    const d = cur.node;
    if (!d.close) { cur = cur.dnext; continue; }
    const key = d.ch + (d.open ? 1 : 0) + (d.orig % 3);
    const bottom = bottoms[key];
    let o = cur.dprev, found = null;
    while (o && o !== bottom) {
      const od = o.node;
      if (od.ch === d.ch && od.open) {
        if (d.ch === '~') { if (od.n === d.n) { found = o; break; } } else if (!((od.close || d.open) && (od.orig + d.orig) % 3 === 0 && !(od.orig % 3 === 0 && d.orig % 3 === 0))) { found = o; break; }
      }
      o = o.dprev;
    }
    let depth = 0;
    if (found) for (let c = found.next; c !== cur; c = c.next) depth = Math.max(depth, c.depth);
    if (!found || depth >= MAX_EMPHASIS_DEPTH) {
      if (!found) bottoms[key] = cur.dprev;
      const next = cur.dnext;
      if (!d.open || found) unlinkDelim(cur);
      cur = next;
      continue;
    }
    const od = found.node;
    const k = d.ch === '~' ? d.n : od.n >= 2 && d.n >= 2 ? 2 : 1;
    const inner = [];
    for (let c = found.next; c !== cur; c = c.next) { inner.push(c.node); if (c.dprev !== undefined) unlinkDelim(c); }
    const wrapped = { type: d.ch === '~' ? 'del' : k === 2 ? 'strong' : 'em', children: mergeText(inner) };
    const cell = { node: wrapped, prev: found, next: cur, depth: depth + 1 };
    found.next = cell;
    cur.prev = cell;
    od.n -= k;
    d.n -= k;
    if (!od.n) { unlinkCell(found); unlinkDelim(found); }
    if (!d.n) { const next = cur.dnext; unlinkCell(cur); unlinkDelim(cur); cur = next; }
  }
  const out = [];
  for (let c = head.next; c; c = c.next) out.push(c.node);
  return mergeText(out);
}
// Leftover delimiters become text, and neighbouring text nodes merge.
function mergeText(list) {
  const out = [];
  for (let node of list) {
    if (node.type === 'delim') { if (!node.n) continue; node = { type: 'text', value: node.ch.repeat(node.n) }; }
    const last = out[out.length - 1];
    if (node.type === 'text' && last && last.type === 'text') out[out.length - 1] = { type: 'text', value: last.value + node.value };
    else out.push(node);
  }
  return out;
}

function footnoteRef(ctx, id) {
  const key = normLabel(id);
  const fn = ctx.footnotes;
  let n = fn.order.indexOf(key) + 1;
  if (!n) { fn.order.push(key); n = fn.order.length; }
  fn.refs[key] = (fn.refs[key] || 0) + 1;
  return { type: 'footref', id: key, n, ref: fn.refs[key] };
}

function parseInline(src, ctx, depth) {
  if (depth > 24) return [{ type: 'text', value: src }];
  const out = [];
  let buf = '';
  let brackets = null; // built on the first `[`
  const tags = new Map();
  const flush = () => { if (buf) { out.push({ type: 'text', value: buf }); buf = ''; } };
  const add = (node) => { flush(); if (Array.isArray(node)) out.push(...node); else if (node) out.push(node); };
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '\\') {
      const d = src[i + 1];
      if (d === '\n') { add({ type: 'br' }); i += 2; continue; }
      if (d !== undefined && PUNCT.includes(d)) { buf += d; i += 2; continue; }
      buf += c; i++; continue;
    }
    if (c === '`') {
      const run = runLength(src, i, '`');
      const close = findCodeClose(src, i + run, run);
      if (close >= 0) {
        let code = src.slice(i + run, close).replace(/\n/g, ' ');
        if (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim()) code = code.slice(1, -1);
        add({ type: 'code', value: code });
        i = close + run;
      } else { buf += '`'.repeat(run); i += run; }
      continue;
    }
    if (c === '[' || (c === '!' && src[i + 1] === '[')) brackets = brackets || bracketTable(src);
    if (c === '!' && src[i + 1] === '[') {
      const r = parseLinkAt(src, i + 1, ctx, true, depth, brackets);
      if (r) { add(r.node); i = r.end; continue; }
    }
    if (c === '[') {
      const fm = /^\[\^([^\]\s]{1,64})\]/.exec(src.slice(i, i + 70));
      if (fm && ctx.footnotes.defs.has(normLabel(fm[1]))) { add(footnoteRef(ctx, fm[1])); i += fm[0].length; continue; }
      const r = parseLinkAt(src, i, ctx, false, depth, brackets);
      if (r) { add(r.node); i = r.end; continue; }
    }
    if (c === '<') {
      const r = parseAngle(src, i, ctx, depth, tags);
      if (r) { add(r.node); i = r.end; continue; }
    }
    if (c === '*' || c === '_' || c === '~') {
      const run = runLength(src, i, c);
      const before = src[i - 1], after = src[i + run];
      const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
      const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
      let open = left, close = right;
      if (c === '_') { open = left && (!right || isPunct(before)); close = right && (!left || isPunct(after)); }
      if (c === '~' && run > 2) open = close = false;
      if (open || close) add({ type: 'delim', ch: c, n: run, orig: run, open, close }); else buf += c.repeat(run);
      i += run;
      continue;
    }
    if (c === '\n') {
      let e = buf.length;
      while (e > 0 && buf[e - 1] === ' ') e--;
      const spaces = buf.length - e;
      if (spaces) buf = buf.slice(0, e);
      if (spaces >= 2) add({ type: 'br' }); else buf += '\n';
      i++;
      while (src[i] === ' ') i++;
      continue;
    }
    if ((c === 'h' || c === 'w' || c === 'H' || c === 'W') && (i === 0 || /[\s(*_~"']/.test(src[i - 1]))) {
      const m = /^(?:https?:\/\/|www\.)[^\s<]*[^\s<?!.,:;*_~'")\]]/i.exec(src.slice(i, i + 2048));
      if (m) {
        let url = m[0];
        while (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1);
        add({ type: 'link', href: /^www\./i.test(url) ? `https://${url}` : url, title: '', children: [{ type: 'text', value: url }] });
        i += url.length;
        continue;
      }
    }
    if (c === '&') {
      const m = /^&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/.exec(src.slice(i, i + 40));
      if (m) { buf += decodeEntities(m[0]); i += m[0].length; continue; }
    }
    buf += c;
    i++;
  }
  flush();
  return processEmphasis(out);
}

// ── Document ────────────────────────────────────────────────────────────────────
function walk(nodes, fn) {
  for (const node of nodes || []) {
    fn(node);
    if (node.children) walk(node.children, fn);
    if (node.items) for (const it of node.items) walk(it.children, fn);
  }
}

// Words in the document's text (code blocks left out).
function countWords(blocks) {
  let words = 0;
  const re = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
  const go = (nodes) => {
    for (const n of nodes || []) {
      if (n.type === 'text' || (n.type === 'code' && n.value !== undefined)) words += (n.value.match(re) || []).length;
      if (n.children) go(n.children);
      if (n.items) for (const it of n.items) go(it.children);
      if (n.head) for (const cell of n.head) go(cell);
      if (n.rows) for (const row of n.rows) for (const cell of row) go(cell);
    }
  };
  go(blocks);
  return words;
}

/**
 * Parses a document: { blocks, headings: [{ level, text, id }], frontMatter, words, minutes }.
 * Headings get unique GitHub-style ids; #fragment links use them.
 */
function parseDocument(src) {
  const text = String(src == null ? '' : src).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  let lines = text.split('\n').map(expandIndent);
  let frontMatter = '';
  if (lines[0] === '---') {
    const end = lines.findIndex((l, k) => k > 0 && k < 300 && (l === '---' || l === '...'));
    if (end > 0) { frontMatter = lines.slice(1, end).join('\n'); lines = lines.slice(end + 1); }
  }
  const ctx = { refs: new Map(), footnotes: { defs: new Map(), order: [], refs: {} } };
  lines = collectDefinitions(lines, ctx);
  const blocks = parseBlocks(lines, ctx, 0);
  if (ctx.footnotes.order.length) {
    const items = [];
    for (let k = 0; k < ctx.footnotes.order.length; k++) { // footnotes can cite more footnotes
      const id = ctx.footnotes.order[k];
      items.push({ id, n: k + 1, refs: 0, children: parseBlocks(ctx.footnotes.defs.get(id).split('\n'), ctx, 1) });
    }
    for (const it of items) it.refs = ctx.footnotes.refs[it.id] || 1;
    blocks.push({ type: 'footnotes', items });
  }
  const headings = [];
  const seen = new Map();
  walk(blocks, (node) => {
    const level = node.type === 'heading' ? node.level : node.type === 'html' && /^h[1-6]$/.test(node.tag) ? +node.tag[1] : 0;
    if (!level) return;
    const t = plainText(node.children).replace(/\s+/g, ' ').trim();
    let id = slugify(t) || 'section';
    const count = seen.get(id) || 0;
    seen.set(id, count + 1);
    if (count) id = `${id}-${count}`;
    node.id = id;
    if (t) headings.push({ level, text: t, id });
  });
  const words = countWords(blocks);
  return { blocks, headings, frontMatter, words, minutes: Math.max(1, Math.round(words / 230)) };
}

// ── Code highlighting ───────────────────────────────────────────────────────────
// A small tokenizer per language family: comments, strings, numbers, keywords, literals and
// calls. Returns [{ c, v }] runs; c is a class name ('' for plain text). main.js renders them
// as text in spans.
const JS_KW = 'await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield async';
const KEYWORDS = {
  js: JS_KW,
  ts: `${JS_KW} abstract as declare enum implements interface keyof namespace private protected public readonly type infer is satisfies unique`,
  py: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self',
  sh: 'if then else elif fi for while until do done case esac in function return export local readonly declare unset shift exit break continue source alias echo cd sudo',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
  rust: 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while',
  c: 'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected virtual template typename namespace using new delete this throw try catch bool include define',
  java: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws transient try void volatile while var record fun val when object override string bool using namespace let func struct guard',
  sql: 'select from where and or not insert into values update set delete create table index view drop alter add column join left right inner outer full cross on as group by order having limit offset union all distinct case when then else end is null like in between exists primary key foreign references default unique check constraint begin commit rollback transaction with returning asc desc if replace pragma integer text real blob',
  ruby: 'begin end def class module if elsif else unless while until for in do return yield self then case when ensure rescue raise require attr_accessor puts and or not',
  php: 'echo function class public private protected static return if else elseif foreach for while as new use namespace array',
};
const LITERALS = new Set('true false null undefined NaN Infinity True False None nil'.split(' '));
const SPECS = {
  js: { kw: 'js', line: '//', block: ['/*', '*/'], str: '"\'`' },
  ts: { kw: 'ts', line: '//', block: ['/*', '*/'], str: '"\'`' },
  json: { line: '//', block: ['/*', '*/'], str: '"', key: true },
  py: { kw: 'py', line: '#', str: '"\'', triple: true, deco: true },
  sh: { kw: 'sh', line: '#', str: '"\'', vars: true },
  go: { kw: 'go', line: '//', block: ['/*', '*/'], str: '"`' },
  rust: { kw: 'rust', line: '//', block: ['/*', '*/'], str: '"' },
  c: { kw: 'c', line: '//', block: ['/*', '*/'], str: '"\'' },
  java: { kw: 'java', line: '//', block: ['/*', '*/'], str: '"\'' },
  sql: { kw: 'sql', line: '--', block: ['/*', '*/'], str: '\'"', ci: true },
  ruby: { kw: 'ruby', line: '#', str: '"\'' },
  php: { kw: 'php', line: '//', block: ['/*', '*/'], str: '"\'', vars: true },
  yaml: { line: '#', str: '"\'', yaml: true },
  css: { block: ['/*', '*/'], str: '"\'', css: true },
  html: { markup: true },
  diff: { diff: true },
};
const LANG_ALIASES = {
  javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', node: 'js', typescript: 'ts', tsx: 'ts', mts: 'ts',
  python: 'py', python3: 'py', py3: 'py', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', shellsession: 'sh',
  terminal: 'sh', yml: 'yaml', xml: 'html', svg: 'html', xhtml: 'html', vue: 'html', htm: 'html', golang: 'go',
  rs: 'rust', 'c++': 'c', cpp: 'c', cc: 'c', h: 'c', hpp: 'c', 'c#': 'java', cs: 'java', csharp: 'java',
  kotlin: 'java', kt: 'java', swift: 'java', scala: 'java', dart: 'java', rb: 'ruby', jsonc: 'json',
  json5: 'json', scss: 'css', less: 'css', patch: 'diff', postgres: 'sql', postgresql: 'sql', mysql: 'sql', sqlite: 'sql',
};
/** The language a code block's info string names, if we highlight it. */
const languageOf = (lang) => { const l = String(lang || '').toLowerCase(); const k = LANG_ALIASES[l] || l; return SPECS[k] ? k : ''; };

function tokenRuns() {
  const toks = [];
  const add = (c, v) => {
    if (!v) return;
    const last = toks[toks.length - 1];
    if (last && last.c === c) last.v += v; else toks.push({ c, v });
  };
  return { toks, add };
}

function highlightMarkup(code) {
  const { toks, add } = tokenRuns();
  const re = /<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z][\w:.-]*|&#?\w+;/g;
  let last = 0, m;
  while ((m = re.exec(code))) {
    add('', code.slice(last, m.index));
    if (m[0].startsWith('<!--')) { add('com', m[0]); last = re.lastIndex; continue; }
    if (m[0][0] === '&') { add('lit', m[0]); last = re.lastIndex; continue; }
    add('tag', m[0]);
    // attributes up to the end of the tag
    const rest = /^((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?>)?/.exec(code.slice(re.lastIndex, re.lastIndex + 4096));
    const attrs = rest[1] || '';
    const ar = /(\s+)([^\s"'>/=]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
    let a;
    while ((a = ar.exec(attrs))) { add('', a[1]); add('attr', a[2]); if (a[3]) { add('', a[3]); add('str', a[4]); } }
    const tail = rest[0].slice(attrs.length);
    add('', tail.replace(/\/?>$/, ''));
    if (rest[2]) add('tag', rest[2]);
    last = re.lastIndex = re.lastIndex + rest[0].length;
  }
  add('', code.slice(last));
  return toks;
}

function highlight(code, lang) {
  const key = languageOf(lang);
  const spec = SPECS[key];
  if (!spec || code.length > 60000) return [{ c: '', v: code }];
  if (spec.markup) return highlightMarkup(code);
  const { toks, add } = tokenRuns();
  if (spec.diff) {
    for (const line of code.split(/(?<=\n)/)) {
      add(/^(\+\+\+|---|@@|diff |index )/.test(line) ? 'meta' : line[0] === '+' ? 'ins' : line[0] === '-' ? 'del' : '', line);
    }
    return toks;
  }
  const kws = new Set((KEYWORDS[spec.kw] || '').split(' ').filter(Boolean));
  const n = code.length;
  let braces = 0;
  let i = 0;
  while (i < n) {
    const ch = code[i];
    const lineStart = i === 0 || code[i - 1] === '\n';
    if (spec.yaml && lineStart) {
      const m = /^([ \t]*(?:- )?)((?:"[^"\n]*"|'[^'\n]*'|[^\s#:'"][^#:\n]*?))(:)(?=\s|$)/.exec(code.slice(i, i + 300));
      if (m) { add('', m[1]); add('key', m[2]); add('', m[3]); i += m[0].length; continue; }
    }
    if (spec.block && code.startsWith(spec.block[0], i)) {
      const e = code.indexOf(spec.block[1], i + spec.block[0].length);
      const end = e < 0 ? n : e + spec.block[1].length;
      add('com', code.slice(i, end)); i = end; continue;
    }
    if (spec.line && code.startsWith(spec.line, i) && !(spec.line === '#' && i > 0 && /[\w$]/.test(code[i - 1]))) {
      const e = code.indexOf('\n', i);
      const end = e < 0 ? n : e;
      add('com', code.slice(i, end)); i = end; continue;
    }
    if (spec.str && spec.str.includes(ch)) {
      let end;
      if (spec.triple && code.startsWith(ch.repeat(3), i)) {
        const e = code.indexOf(ch.repeat(3), i + 3);
        end = e < 0 ? n : e + 3;
      } else {
        let j = i + 1;
        while (j < n && code[j] !== ch) { if (code[j] === '\\') j++; else if (code[j] === '\n' && ch !== '`') break; j++; }
        end = Math.min(n, j + 1);
      }
      const isKey = spec.key && /^\s*:/.test(code.slice(end, end + 20));
      add(isKey ? 'key' : 'str', code.slice(i, end)); i = end; continue;
    }
    if (/[0-9]/.test(ch) && !(i > 0 && /[\w$.]/.test(code[i - 1]))) {
      const m = /^(?:0[xob][\da-f_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?)[a-z%]*/i.exec(code.slice(i, i + 64));
      add('num', m[0]); i += m[0].length; continue;
    }
    if (spec.vars && ch === '$') {
      const m = /^\$(?:\{[^}\n]*\}|[A-Za-z_]\w*|[0-9@#?*!$-])/.exec(code.slice(i, i + 80));
      if (m) { add('var', m[0]); i += m[0].length; continue; }
    }
    if (spec.deco && ch === '@' && /[A-Za-z_]/.test(code[i + 1] || '')) {
      const m = /^@[\w.]+/.exec(code.slice(i, i + 256));
      add('fn', m[0]); i += m[0].length; continue;
    }
    if (spec.css) {
      if (ch === '{') braces++;
      if (ch === '}') braces = Math.max(0, braces - 1);
      if (ch === '@') { const m = /^@[\w-]+/.exec(code.slice(i, i + 256)); if (m) { add('kw', m[0]); i += m[0].length; continue; } }
      if (ch === '#' && /[0-9a-fA-F]/.test(code[i + 1] || '') && braces) { const m = /^#[0-9a-fA-F]{3,8}\b/.exec(code.slice(i, i + 16)); if (m) { add('num', m[0]); i += m[0].length; continue; } }
      if (/[A-Za-z_-]/.test(ch) || ((ch === '.' || ch === '#') && !braces)) {
        const m = /^[.#]?[A-Za-z_-][\w-]*/.exec(code.slice(i, i + 256));
        const w = m[0];
        const isProp = braces && /^\s*:/.test(code.slice(i + w.length, i + w.length + 20));
        add(braces ? (isProp ? 'key' : w === 'important' ? 'kw' : '') : (w[0] === '.' || w[0] === '#' ? 'fn' : 'tag'), w);
        i += w.length; continue;
      }
      add('', ch); i++; continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(code.slice(i, i + 256));
      const w = m[0];
      const lw = spec.ci ? w.toLowerCase() : w;
      if (kws.has(lw)) add('kw', w);
      else if (LITERALS.has(w)) add('lit', w);
      else if (/^[ \t]*\(/.test(code.slice(i + w.length, i + w.length + 16))) add('fn', w);
      else add('', w);
      i += w.length; continue;
    }
    add('', ch);
    i++;
  }
  return toks;
}

// `exports`, not `module.exports =`: execString hands a script `module` and `exports` as one object.
Object.assign(exports, { parseDocument, parseInline: (s) => parseInline(s, { refs: new Map(), footnotes: { defs: new Map(), order: [], refs: {} } }, 0), isSafeUrl, resolveRelative, slugify, plainText, highlight, languageOf });
