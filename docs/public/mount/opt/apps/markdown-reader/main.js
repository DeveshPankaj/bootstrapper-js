// Markdown (ui.markdown): reads Markdown files from the vfs.
//   - GitHub-flavoured Markdown from markdown.js (tables, task lists, alerts, footnotes, a safe
//     subset of HTML), rendered as React elements, so nothing from a file becomes markup;
//   - an outline of the headings that follows the scroll, links between documents with
//     Back / Forward, code blocks with highlighting and Copy, images from the vfs;
//   - follows the file: an edit on disk shows at once and the scroll position stays;
//   - Open… (the system file dialog), Edit in Notepad, Show in Files, text size, recent files,
//     drop a file from Files; one window per file; glass window in light and dark.
// SECURITY (audit WIN-8, D10): links open in a new tab only as http(s)/mailto (noopener,
// noreferrer), #fragments scroll the page, and vfs targets open with their viewer
// (getViewerCommand), never run. Relative images are read from the vfs as blobs: nothing
// relative is fetched from the network.
// Tests: testing/scripts/test-markdown-reader.mjs, testing/unit/markdown-reader.test.ts,
//        testing/scripts/security/verify-viewers-markdown-reader.mjs
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo, useLayoutEffect } = React;
const fs = platform.host.getFS();
const APP_DIR = platform._appDir || '/opt/apps/markdown-reader';

const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/markdown-reader`;
const STATE_PATH = `${DATA_DIR}/state.json`; // recent files, scroll positions, outline, text size
const MD_RE = /\.(md|markdown|mdown|mkd)$/i;
const MD_EXTS = ['.md', '.markdown'];
const VFS_PATH_MIME = 'application/x-vfs-path';
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_RECENT = 12, MAX_SCROLLS = 60;
const POLL_MS = 1000;
const SCALES = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.7];
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif' };
const ALERTS = { note: ['info', 'Note'], tip: ['lightbulb', 'Tip'], important: ['feedback', 'Important'], warning: ['warning', 'Warning'], caution: ['report', 'Caution'] };
const LANG_LABELS = { js: 'JavaScript', ts: 'TypeScript', json: 'JSON', py: 'Python', sh: 'Shell', go: 'Go', rust: 'Rust', c: 'C / C++', java: 'Java', sql: 'SQL', ruby: 'Ruby', php: 'PHP', yaml: 'YAML', css: 'CSS', html: 'HTML', diff: 'Diff' };

// ── Helpers ──────────────────────────────────────────────────────────────────
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const parentOf = (p) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const tildify = (p) => (p === HOME ? '~' : p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);
const norm = (p) => { try { return platform.host.pathPolicy.normalizePath(p); } catch (_) { return p; } };
const statOf = (p) => { try { return fs.statSync(p); } catch (_) { return null; } };
const isFile = (p) => { const st = statOf(p); return !!st && !st.isDirectory(); };
const errMsg = (e) => (e && e.message) || String(e);
const formatSize = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const announce = (path) => { try { platform.window.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path } })); } catch (_) { /* no listeners */ } };
const mkdirp = (dir) => {
  let cur = '';
  for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
};

// The parser lives next to this file; it's loaded once, on the first window.
let parser = null;
const md = () => {
  if (!parser) parser = platform.host.execString(fs.readFileSync(`${APP_DIR}/markdown.js`, 'utf8'), `/(sw)${APP_DIR}/markdown.js`, platform);
  return parser;
};

// ── Saved state ──────────────────────────────────────────────────────────────
let stateCache = null, saveTimer = 0;
const getState = () => {
  if (stateCache) return stateCache;
  let v = {};
  try { v = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {}; } catch (_) { /* first run */ }
  stateCache = {
    recent: Array.isArray(v.recent) ? v.recent.filter((x) => typeof x === 'string').slice(0, MAX_RECENT) : [],
    scroll: v.scroll && typeof v.scroll === 'object' && !Array.isArray(v.scroll) ? v.scroll : {},
    outline: v.outline !== false,
    scale: SCALES.includes(v.scale) ? v.scale : 1,
  };
  return stateCache;
};
const saveState = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { mkdirp(DATA_DIR); fs.writeFileSync(STATE_PATH, JSON.stringify(stateCache)); } catch (_) { /* best effort */ }
  }, 400);
};
const updateState = (fn) => { fn(getState()); saveState(); };
const rememberRecent = (path) => updateState((s) => { s.recent = [path, ...s.recent.filter((p) => p !== path)].slice(0, MAX_RECENT); });
const rememberScroll = (path, top) => updateState((s) => {
  delete s.scroll[path];
  if (top > 0) s.scroll[path] = Math.round(top);
  const keys = Object.keys(s.scroll);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SCROLLS))) delete s.scroll[k];
});

// Reads a document; { text, sig } or throws with a message for the user.
const readDoc = (path) => {
  const st = fs.statSync(path);
  if (st.isDirectory()) throw new Error(`“${baseName(path)}” is a folder.`);
  if (st.size > MAX_BYTES) throw new Error(`“${baseName(path)}” is too large to show here (${formatSize(st.size)}).`);
  return { text: fs.readFileSync(path).toString('utf8'), sig: `${+st.mtime}:${st.size}` };
};
const docSig = (path) => { const st = statOf(path); return st ? `${+st.mtime}:${st.size}` : null; };

// Markdown files under a folder for the welcome screen (dot folders skipped, a few levels deep).
const findMarkdown = (root, limit) => {
  const out = [];
  const queue = [[root, 0]];
  let visited = 0;
  while (queue.length && out.length < limit && visited < 300) {
    const [dir, depth] = queue.shift();
    visited++;
    let names = [];
    try { names = fs.readdirSync(dir).sort(); } catch (_) { continue; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const p = joinPath(dir, n);
      const st = statOf(p);
      if (!st) continue;
      if (st.isDirectory()) { if (depth < 3) queue.push([p, depth + 1]); } else if (MD_RE.test(n) && out.length < limit) out.push(p);
    }
  }
  return out;
};

const copyText = async (win, text) => {
  try { await win.navigator.clipboard.writeText(text); return true; } catch (_) { /* fall back */ }
  try {
    const ta = win.document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0;';
    win.document.body.appendChild(ta);
    ta.select();
    const ok = win.document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) { return false; }
};

// ── Rendering ────────────────────────────────────────────────────────────────
// What links and images need from the window: the document's path, following a link, and
// blob URLs for vfs images.
const Ctx = React.createContext(null);
const Icon = ({ name, className = '' }) => <span className={`ms ${className}`} aria-hidden="true">{name}</span>;

const linkKind = (href) => {
  const h = String(href).trim();
  if (h.startsWith('#')) return 'fragment';
  if (h.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(h.replace(/[\t\n\r]/g, ''))) return 'external';
  return 'vfs';
};

const Link = ({ href, title, children }) => {
  const ctx = React.useContext(Ctx);
  if (linkKind(href) === 'external') {
    const url = href.trim().startsWith('//') ? `https:${href.trim()}` : href.trim();
    return <a href={url} target="_blank" rel="noopener noreferrer" title={title || url}>{children}</a>;
  }
  return (
    <a href="#" data-href={href} title={title || ctx.describe(href)} onClick={(e) => { e.preventDefault(); ctx.follow(href, e); }}
      onAuxClick={(e) => e.preventDefault()}>{children}</a>
  );
};

const Img = ({ node }) => {
  const ctx = React.useContext(Ctx);
  const src = node.src;
  const size = { width: node.width, height: node.height, align: node.align };
  if (/^https?:|^\/\//i.test(src) || /^data:image\//i.test(src)) {
    const url = src.startsWith('//') ? `https:${src}` : src;
    return <img src={url} alt={node.alt} title={node.title || undefined} {...size} loading="lazy" referrerPolicy="no-referrer" draggable={false} />;
  }
  const url = ctx.imageUrl(src);
  if (!url) {
    return <span className="mr-img-missing" title={ctx.describe(src)} data-missing={src}><Icon name="broken_image" />{node.alt || baseName(src.split(/[?#]/)[0]) || 'image'}</span>;
  }
  return <img src={url} alt={node.alt} title={node.title || undefined} {...size} draggable={false} />;
};

const CodeBlock = ({ lang, text }) => {
  const ctx = React.useContext(Ctx);
  const [copied, setCopied] = useState('');
  const runs = useMemo(() => md().highlight(text, lang), [text, lang]);
  const key = md().languageOf(lang);
  const label = LANG_LABELS[key] || lang;
  const copy = async () => {
    const ok = await copyText(ctx.win, text);
    setCopied(ok ? 'Copied' : 'Couldn\'t copy');
    setTimeout(() => setCopied(''), 1600);
  };
  return (
    <div className="mr-code" data-lang={key || lang || undefined}>
      <div className="mr-code-head">
        <span className="mr-code-lang">{label}</span>
        <button type="button" className="mr-code-copy" data-action="copy-code" onClick={copy} title="Copy code">
          <Icon name={copied === 'Copied' ? 'check' : 'content_copy'} />{copied || 'Copy'}
        </button>
      </div>
      <pre><code>{runs.map((r, i) => (r.c ? <span key={i} className={`hl-${r.c}`}>{r.v}</span> : r.v))}</code></pre>
    </div>
  );
};

const FootRef = ({ node }) => {
  const ctx = React.useContext(Ctx);
  return (
    <sup className="mr-footref" data-anchor={`fnref-${node.id}${node.ref > 1 ? `-${node.ref}` : ''}`}>
      <a href="#" onClick={(e) => { e.preventDefault(); ctx.scrollTo(`fn-${node.id}`); }}>{node.n}</a>
    </sup>
  );
};
const FootBack = ({ id }) => {
  const ctx = React.useContext(Ctx);
  return <a href="#" className="mr-footback" aria-label="Back to the text" onClick={(e) => { e.preventDefault(); ctx.scrollTo(`fnref-${id}`); }}>↩</a>;
};

const all = (nodes) => (nodes || []).map((n, i) => r(n, i));

// A list item: in a tight list its paragraphs render without <p>.
const itemBody = (item, loose) => {
  const kids = item.children.map((n, i) => (!loose && n.type === 'paragraph' ? <React.Fragment key={i}>{all(n.children)}</React.Fragment> : r(n, i)));
  if (item.task === null) return kids;
  return [<input key="t" type="checkbox" checked={item.task} disabled readOnly aria-label={item.task ? 'Done' : 'Not done'} />, ...kids];
};

function htmlElement(node, key) {
  const { tag, attrs } = node;
  if (tag === 'a') {
    const kids = all(node.children);
    if (attrs.href) return <span key={key} data-anchor={attrs.anchor}><Link href={attrs.href} title={attrs.title}>{kids}</Link></span>;
    return <span key={key} data-anchor={attrs.anchor}>{kids}</span>;
  }
  const p = { key };
  if (attrs.anchor) p['data-anchor'] = attrs.anchor;
  if (node.id) { p['data-anchor'] = node.id; p['data-heading'] = node.id; }
  if (attrs.align) p.align = attrs.align;
  if (attrs.title) p.title = attrs.title;
  if (attrs.colspan) p.colSpan = attrs.colspan;
  if (attrs.rowspan) p.rowSpan = attrs.rowspan;
  if (attrs.start) p.start = attrs.start;
  if (tag === 'details' && attrs.open) p.open = true;
  if (tag === 'center') { p.className = 'mr-center'; return React.createElement('div', p, all(node.children)); }
  return React.createElement(tag, p, all(node.children));
}

// One node of the tree (block or inline) as a React element. Text stays text.
function r(node, key) {
  switch (node.type) {
    case 'text': return node.value;
    case 'em': return <em key={key}>{all(node.children)}</em>;
    case 'strong': return <strong key={key}>{all(node.children)}</strong>;
    case 'del': return <del key={key}>{all(node.children)}</del>;
    case 'code': return node.text !== undefined ? <CodeBlock key={key} lang={node.lang} text={node.text} /> : <code key={key}>{node.value}</code>;
    case 'br': return <br key={key} />;
    case 'link': return <Link key={key} href={node.href} title={node.title}>{all(node.children)}</Link>;
    case 'image': return <Img key={key} node={node} />;
    case 'span': return <span key={key}>{all(node.children)}</span>;
    case 'footref': return <FootRef key={key} node={node} />;
    case 'html': return htmlElement(node, key);
    case 'heading': return React.createElement(`h${node.level}`, { key, 'data-anchor': node.id, 'data-heading': node.id }, all(node.children));
    case 'paragraph': return <p key={key}>{all(node.children)}</p>;
    case 'hr': return <hr key={key} />;
    case 'blockquote': {
      const alert = node.alert && ALERTS[node.alert];
      if (!alert) return <blockquote key={key}>{all(node.children)}</blockquote>;
      return (
        <div key={key} className={`mr-alert mr-alert-${node.alert}`} role="note">
          <div className="mr-alert-title"><Icon name={alert[0]} />{alert[1]}</div>
          {all(node.children)}
        </div>
      );
    }
    case 'list': {
      const items = node.items.map((it, i) => <li key={i} className={it.task === null ? undefined : 'mr-task'}>{itemBody(it, node.loose)}</li>);
      const cls = node.items.some((it) => it.task !== null) ? 'mr-tasks' : undefined;
      return node.ordered ? <ol key={key} start={node.start !== 1 ? node.start : undefined} className={cls}>{items}</ol> : <ul key={key} className={cls}>{items}</ul>;
    }
    case 'table': {
      const style = (c) => (node.align[c] ? { textAlign: node.align[c] } : undefined);
      return (
        <div key={key} className="mr-table">
          <table>
            <thead><tr>{node.head.map((cell, c) => <th key={c} style={style(c)}>{all(cell)}</th>)}</tr></thead>
            {node.rows.length > 0 && <tbody>{node.rows.map((row, i) => <tr key={i}>{row.map((cell, c) => <td key={c} style={style(c)}>{all(cell)}</td>)}</tr>)}</tbody>}
          </table>
        </div>
      );
    }
    case 'footnotes':
      return (
        <section key={key} className="mr-footnotes" aria-label="Footnotes">
          <ol>
            {node.items.map((it) => (
              <li key={it.id} data-anchor={`fn-${it.id}`}>
                {it.children.map((n, i) => (i === it.children.length - 1 && n.type === 'paragraph'
                  ? <p key={i}>{all(n.children)} <FootBack id={it.id} /></p>
                  : r(n, i)))}
                {(!it.children.length || it.children[it.children.length - 1].type !== 'paragraph') && <FootBack id={it.id} />}
              </li>
            ))}
          </ol>
        </section>
      );
    default: return null;
  }
}

// The rendered document; re-rendered only when the tree changes.
const Doc = React.memo(({ doc }) => <article className="mr-body">{all(doc.blocks)}</article>);

// ── Pieces of the window ─────────────────────────────────────────────────────
const IconBtn = ({ icon, label, action, onClick, disabled, pressed }) => (
  <button type="button" className={`mr-icon-btn${pressed ? ' on' : ''}`} aria-label={label} title={label} data-action={action}
    aria-pressed={pressed === undefined ? undefined : !!pressed} disabled={disabled} onClick={onClick}><Icon name={icon} /></button>
);

const Outline = ({ headings, active, onPick }) => {
  const list = headings.filter((h) => h.level <= 4);
  const top = Math.min(...list.map((h) => h.level));
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current?.querySelector('.mr-outline-item.active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [active]);
  return (
    <nav className="mr-outline" aria-label="Outline" ref={ref}>
      <div className="mr-outline-title">On This Page</div>
      {list.map((h) => (
        <button key={h.id} type="button" className={`mr-outline-item${active === h.id ? ' active' : ''}`} data-target={h.id}
          style={{ paddingLeft: 12 + (h.level - top) * 12 }} title={h.text} onClick={() => onPick(h.id)}>{h.text}</button>
      ))}
    </nav>
  );
};

const FileRow = ({ path, onOpen }) => (
  <button type="button" className="mr-file-row" data-path={path} onClick={() => onOpen(path)} title={path}>
    <Icon name="description" />
    <span className="mr-file-name">{baseName(path)}</span>
    <span className="mr-file-dir">{tildify(parentOf(path))}</span>
  </button>
);

const Welcome = ({ onOpen, onPick }) => {
  const recent = useMemo(() => getState().recent.filter(isFile).slice(0, 6), []);
  const found = useMemo(() => findMarkdown(HOME, 12).filter((p) => !recent.includes(p)).slice(0, 8), []);
  return (
    <div className="mr-welcome">
      <div className="mr-welcome-icon"><Icon name="description" /></div>
      <h1>Markdown</h1>
      <p>Open a Markdown file to read it here, or drop one from Files.</p>
      <button type="button" className="mr-btn primary" data-action="open" onClick={onOpen}><Icon name="folder_open" />Open…</button>
      {recent.length > 0 && (
        <section className="mr-file-list" data-list="recent"><h2>Recent</h2>{recent.map((p) => <FileRow key={p} path={p} onOpen={onPick} />)}</section>
      )}
      {found.length > 0 && (
        <section className="mr-file-list" data-list="found"><h2>In Your Home Folder</h2>{found.map((p) => <FileRow key={p} path={p} onOpen={onPick} />)}</section>
      )}
    </div>
  );
};

// ── The window ───────────────────────────────────────────────────────────────
const App = ({ props, win, initial, register }) => {
  const saved = getState();
  const [cur, setCur] = useState({ path: '', text: '', sig: '', error: '', loading: false, missing: false });
  const [back, setBack] = useState([]);
  const [fwd, setFwd] = useState([]);
  const [scale, setScale] = useState(saved.scale);
  const [outlinePref, setOutlinePref] = useState(saved.outline);
  const [narrow, setNarrow] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false); // the floating outline in a narrow window
  const [active, setActive] = useState('');
  const [toast, setToast] = useState(null);
  const [dropping, setDropping] = useState(false);
  const scrollRef = useRef(null);
  const appRef = useRef(null);
  const pending = useRef(null); // where to scroll once the next document renders
  const curRef = useRef(cur);
  curRef.current = cur;
  const images = useRef(new Map());

  const doc = useMemo(() => {
    if (!cur.text && !cur.path) return null;
    try { return md().parseDocument(cur.text); } catch (e) { return { error: errMsg(e) }; }
  }, [cur.text, cur.path]);

  const showToast = (text, kind = '') => {
    setToast({ text, kind, at: Date.now() });
  };
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), 3200); return () => clearTimeout(t); }, [toast]);

  const scrollTop = () => scrollRef.current?.scrollTop || 0;

  // Opens a document in this window. history: 'push' (a link, Open…), 'replace', or 'none'.
  const load = (path, { hash = '', history = 'push', restore = true } = {}) => {
    const p = norm(path);
    const prev = curRef.current;
    if (prev.path && prev.path === p && !prev.error) {
      if (hash) scrollToAnchor(hash);
      return;
    }
    if (prev.path) rememberScroll(prev.path, scrollTop());
    if (history === 'push' && prev.path) { setBack((b) => [...b, { path: prev.path, top: scrollTop() }]); setFwd([]); }
    try {
      const { text, sig } = readDoc(p);
      pending.current = hash ? { hash } : { top: restore ? getState().scroll[p] || 0 : 0 };
      setCur({ path: p, text, sig, error: '', loading: false, missing: false });
      rememberRecent(p);
    } catch (e) {
      const loading = e && e.code === 'EAGAIN'; // a lazy remote mount fetching the file
      pending.current = { top: 0 };
      setCur({ path: p, text: '', sig: '', error: loading ? '' : (e && e.code === 'ENOENT' ? `“${baseName(p)}” doesn't exist.` : errMsg(e)), loading, missing: false });
    }
    setActive('');
    setOutlineOpen(false);
  };
  const loadRef = useRef(load);
  loadRef.current = load;

  const goBack = () => {
    if (!back.length) return;
    const to = back[back.length - 1];
    setBack(back.slice(0, -1));
    if (cur.path) setFwd([{ path: cur.path, top: scrollTop() }, ...fwd]);
    load(to.path, { history: 'none' });
    pending.current = { top: to.top };
  };
  const goForward = () => {
    if (!fwd.length) return;
    const [to, ...rest] = fwd;
    setFwd(rest);
    if (cur.path) setBack([...back, { path: cur.path, top: scrollTop() }]);
    load(to.path, { history: 'none' });
    pending.current = { top: to.top };
  };

  const scrollToAnchor = (id, smooth = true) => {
    const box = scrollRef.current;
    if (!box || !id) return false;
    const find = (x) => { try { return box.querySelector(`[data-anchor="${win.CSS.escape(x)}"]`); } catch (_) { return null; } };
    const el = find(id) || find(md().slugify(id)) || find(id.toLowerCase());
    if (!el) return false;
    const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 14;
    box.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    el.classList.remove('mr-flash');
    void el.offsetWidth;
    el.classList.add('mr-flash');
    return true;
  };

  // After a document renders: its saved scroll position, the linked section, or the top.
  useLayoutEffect(() => {
    const box = scrollRef.current;
    const want = pending.current;
    pending.current = null;
    if (!box || !want) return;
    if (want.hash) { if (!scrollToAnchor(want.hash, false)) box.scrollTop = 0; } else box.scrollTop = want.top || 0;
  }, [doc]);

  // The first document, and requests from other windows (reuseWindow).
  useEffect(() => {
    if (initial.path) load(initial.path, { hash: initial.hash, history: 'none' });
    return register({ path: () => curRef.current.path, show: (p, hash) => loadRef.current(p, { hash }) });
  }, []);

  useEffect(() => { props.setTitle?.(cur.path ? baseName(cur.path) : 'Markdown'); }, [cur.path]);

  // Follow the file on disk: an app announcing a change, else a check every second. A file
  // that goes away keeps its last text, with a note; when it comes back it reloads.
  useEffect(() => {
    if (!cur.path) return undefined;
    const path = cur.path;
    const check = () => {
      const now = curRef.current;
      if (now.path !== path) return;
      const sig = docSig(path);
      if (!sig) { if (!now.missing && !now.error) setCur({ ...now, missing: true }); return; }
      if (sig === now.sig && !now.missing && !now.loading) return;
      try {
        const { text, sig: s2 } = readDoc(path);
        setCur({ path, text, sig: s2, error: '', loading: false, missing: false });
      } catch (e) {
        if (e && e.code === 'EAGAIN') return;
        setCur({ ...now, sig, error: errMsg(e), missing: false });
      }
    };
    const onChanged = (e) => {
      const p = e && e.detail && e.detail.path;
      if (typeof p === 'string' && (p === path || p === parentOf(path) || path.startsWith(`${p}/`))) setTimeout(check, 30);
      // images in the document may have changed too
      if (typeof p === 'string' && images.current.size) setImageTick((t) => t + 1);
    };
    const timer = setInterval(check, POLL_MS);
    platform.window.addEventListener('vfs:changed', onChanged);
    return () => { clearInterval(timer); platform.window.removeEventListener('vfs:changed', onChanged); };
  }, [cur.path]);

  // vfs images as blob URLs, cached by path and version; all revoked when the window closes.
  const [imageTick, setImageTick] = useState(0);
  useEffect(() => () => { for (const v of images.current.values()) win.URL.revokeObjectURL(v.url); images.current.clear(); }, []);
  const imageUrl = (src) => {
    const target = md().resolveRelative(curRef.current.path || `${HOME}/x.md`, src).path;
    const ext = target.slice(target.lastIndexOf('.') + 1).toLowerCase();
    const type = IMAGE_TYPES[ext];
    const st = type ? statOf(target) : null;
    if (!st || st.isDirectory() || st.size > MAX_IMAGE_BYTES) return null;
    const version = `${+st.mtime}:${st.size}`;
    const hit = images.current.get(target);
    if (hit && hit.version === version) return hit.url;
    try {
      const url = win.URL.createObjectURL(new win.Blob([fs.readFileSync(target)], { type }));
      if (hit) win.URL.revokeObjectURL(hit.url);
      images.current.set(target, { url, version });
      return url;
    } catch (_) { return null; }
  };

  // Links: #fragments scroll, other documents open here (⌘-click: a new window), folders in
  // Files, other files with their viewer. Nothing is run.
  const follow = (href, e) => {
    const path = curRef.current.path;
    if (href.trim().startsWith('#')) {
      let id = href.trim().slice(1);
      try { id = decodeURIComponent(id); } catch (_) { /* as written */ }
      if (!scrollToAnchor(id)) showToast(`There's no “${id}” section in this document.`);
      return;
    }
    const { path: target, hash } = md().resolveRelative(path || `${HOME}/x.md`, href);
    const st = statOf(target);
    if (!st) { showToast(`Can't find “${tildify(target)}”.`, 'err'); return; }
    if (st.isDirectory()) { platform.host.openWindow('explorer', target); return; }
    if (MD_RE.test(target)) {
      if (e && (e.metaKey || e.ctrlKey)) platform.host.openNewWindow('ui.markdown', target, hash);
      else load(target, { hash });
      return;
    }
    try { platform.host.openWindow(platform.host.getViewerCommand(target), target); } catch (err) { showToast(errMsg(err), 'err'); }
  };
  const describe = (href) => {
    if (href.trim().startsWith('#')) return href.trim();
    try { return tildify(md().resolveRelative(curRef.current.path || `${HOME}/x.md`, href).path); } catch (_) { return href; }
  };
  const ctx = useMemo(() => ({ win, follow, describe, imageUrl, scrollTo: (id) => scrollToAnchor(id) }), [cur.path, imageTick]);

  // Actions
  const openDialog = async () => {
    try {
      const picked = await platform.host.showFileDialog({
        title: 'Open a Markdown File', extensions: MD_EXTS, typeLabel: 'Markdown files',
        start: cur.path ? parentOf(cur.path) : undefined, anchor: win,
      });
      if (typeof picked === 'string') load(picked);
    } catch (e) { showToast(errMsg(e), 'err'); }
  };
  const edit = () => { if (cur.path) platform.host.openWindow('ui.notepad', cur.path); };
  const showInFiles = () => { if (cur.path) platform.host.openWindow('explorer', parentOf(cur.path)); };
  const zoom = (dir) => {
    const i = SCALES.indexOf(scale);
    const next = dir === 0 ? 1 : SCALES[clamp((i < 0 ? 2 : i) + dir, 0, SCALES.length - 1)];
    setScale(next);
    updateState((s) => { s.scale = next; });
  };
  const toggleOutline = () => {
    if (narrow) { setOutlineOpen((o) => !o); return; }
    const next = !outlinePref;
    setOutlinePref(next);
    updateState((s) => { s.outline = next; });
  };

  // Keyboard: ⌘O, ⌘E, ⌘= / ⌘- / ⌘0, ⌘[ / ⌘] (and ⌥← / ⌥→).
  const keys = useRef(null);
  keys.current = { openDialog, edit, zoom, goBack, goForward, toggleOutline };
  useEffect(() => {
    const onKey = (e) => {
      const k = keys.current;
      const mod = e.metaKey || e.ctrlKey;
      let hit = true;
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') k.openDialog();
      else if (mod && e.key.toLowerCase() === 'e') k.edit();
      else if (mod && (e.key === '=' || e.key === '+')) k.zoom(1);
      else if (mod && e.key === '-') k.zoom(-1);
      else if (mod && e.key === '0') k.zoom(0);
      else if ((mod && e.key === '[') || (e.altKey && e.key === 'ArrowLeft')) k.goBack();
      else if ((mod && e.key === ']') || (e.altKey && e.key === 'ArrowRight')) k.goForward();
      else if (mod && e.shiftKey && e.key.toLowerCase() === 'o') k.toggleOutline();
      else hit = false;
      if (hit) { e.preventDefault(); e.stopPropagation(); }
    };
    win.document.addEventListener('keydown', onKey, true);
    return () => win.document.removeEventListener('keydown', onKey, true);
  }, []);

  // A narrow window shows the outline as a floating panel instead of a column.
  useEffect(() => {
    const el = appRef.current;
    if (!el || !win.ResizeObserver) return undefined;
    const ro = new win.ResizeObserver(() => setNarrow(el.clientWidth < 760));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Scroll-spy for the outline, and the scroll position to come back to.
  useEffect(() => {
    const box = scrollRef.current;
    if (!box || !doc || !doc.headings) return undefined;
    let raf = 0, saveT = 0;
    const els = () => [...box.querySelectorAll('[data-heading]')];
    let list = els();
    const spy = () => {
      raf = 0;
      if (!list.length || !list[0].isConnected) list = els();
      const top = box.getBoundingClientRect().top + 72;
      let id = list.length ? list[0].getAttribute('data-heading') : '';
      for (const el of list) { if (el.getBoundingClientRect().top <= top) id = el.getAttribute('data-heading'); else break; }
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4 && list.length) {
        const last = list[list.length - 1];
        if (last.getBoundingClientRect().top < box.getBoundingClientRect().bottom) id = last.getAttribute('data-heading');
      }
      setActive(id);
    };
    const onScroll = () => {
      if (!raf) raf = win.requestAnimationFrame(spy);
      clearTimeout(saveT);
      const path = curRef.current.path;
      saveT = setTimeout(() => { if (path && curRef.current.path === path) rememberScroll(path, box.scrollTop); }, 300);
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    spy();
    return () => { box.removeEventListener('scroll', onScroll); if (raf) win.cancelAnimationFrame(raf); clearTimeout(saveT); };
  }, [doc]);

  // Dropping a Markdown file from Files opens it.
  const dragHasPath = (e) => [...(e.dataTransfer?.types || [])].includes(VFS_PATH_MIME);
  const onDragOver = (e) => { if (!dragHasPath(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDropping(true); };
  const onDragLeave = (e) => { if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget)) setDropping(false); };
  const onDrop = (e) => {
    setDropping(false);
    if (!dragHasPath(e)) return;
    e.preventDefault();
    const p = e.dataTransfer.getData(VFS_PATH_MIME);
    if (p && MD_RE.test(p)) load(p); else if (p) showToast(`“${baseName(p)}” isn't a Markdown file.`, 'err');
  };

  const headings = doc && doc.headings ? doc.headings.filter((h) => h.level <= 4) : [];
  const hasOutline = headings.length > 1;
  const showColumn = hasOutline && !narrow && outlinePref;
  const showFloating = hasOutline && narrow && outlineOpen;
  const pickHeading = (id) => { scrollToAnchor(id); if (narrow) setOutlineOpen(false); };

  let content;
  if (!cur.path) content = <Welcome onOpen={openDialog} onPick={(p) => load(p)} />;
  else if (cur.loading) content = <div className="mr-state"><div className="mr-spinner" /><p>Loading “{baseName(cur.path)}”…</p></div>;
  else if (cur.error || (doc && doc.error)) {
    content = (
      <div className="mr-state" role="alert">
        <Icon name="error" className="mr-state-icon" />
        <p>{cur.error || doc.error}</p>
        <button type="button" className="mr-btn" onClick={openDialog}><Icon name="folder_open" />Open Another File…</button>
      </div>
    );
  } else if (doc && !doc.blocks.length) content = <div className="mr-state"><Icon name="draft" className="mr-state-icon" /><p>This document is empty.</p></div>;
  else if (doc) content = <Doc doc={doc} />;

  return (
    <Ctx.Provider value={ctx}>
      <div ref={appRef} className={`mr-app${dropping ? ' dropping' : ''}`} style={{ '--mr-scale': scale }}
        onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
        <div className="mr-toolbar">
          <IconBtn icon="chevron_left" label="Back" action="back" disabled={!back.length} onClick={goBack} />
          <IconBtn icon="chevron_right" label="Forward" action="forward" disabled={!fwd.length} onClick={goForward} />
          <IconBtn icon="toc" label={`Outline (⇧${MOD}O)`} action="outline" disabled={!hasOutline} pressed={hasOutline && (narrow ? outlineOpen : outlinePref)} onClick={toggleOutline} />
          {cur.path ? (
            <button type="button" className="mr-path" data-action="show-in-files" title={`Show in Files: ${cur.path}`} onClick={showInFiles}>
              <Icon name="description" />
              <span className="mr-path-dir">{tildify(parentOf(cur.path)).replace(/\/?$/, '/')}</span>
              <span className="mr-path-name">{baseName(cur.path)}</span>
            </button>
          ) : <div className="mr-path empty">No file open</div>}
          <div className="mr-spacer" />
          {doc && doc.blocks && doc.blocks.length > 0 && (
            <span className="mr-meta" data-status="words">{doc.words.toLocaleString()} words · {doc.minutes} min read</span>
          )}
          <div className="mr-seg" role="group" aria-label="Text size">
            <IconBtn icon="text_decrease" label={`Smaller text (${MOD}-)`} action="smaller" disabled={scale <= SCALES[0]} onClick={() => zoom(-1)} />
            <IconBtn icon="text_increase" label={`Larger text (${MOD}=)`} action="larger" disabled={scale >= SCALES[SCALES.length - 1]} onClick={() => zoom(1)} />
          </div>
          <IconBtn icon="folder_open" label={`Open… (${MOD}O)`} action="open" onClick={openDialog} />
          <button type="button" className="mr-btn" data-action="edit" disabled={!cur.path} onClick={edit} title={`Edit in Notepad (${MOD}E)`}>
            <Icon name="edit_note" />Edit
          </button>
        </div>
        {cur.missing && (
          <div className="mr-banner" role="status" data-status="missing">
            <Icon name="error" />This file was moved or deleted. You're reading its last version.
          </div>
        )}
        <div className="mr-main">
          {showColumn && <Outline headings={headings} active={active} onPick={pickHeading} />}
          <div ref={scrollRef} className="mr-scroll">{content}</div>
          {showFloating && <div className="mr-outline-pop"><Outline headings={headings} active={active} onPick={pickHeading} /></div>}
        </div>
        {dropping && <div className="mr-drop"><Icon name="download" />Drop to open</div>}
        {toast && <div key={toast.at} className={`mr-toast ${toast.kind}`} role="status">{toast.text}</div>}
      </div>
    </Ctx.Provider>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the same --vs-* tokens as Settings, Files and Spreadsheet). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). Code colours are
   Notepad's (Xcode-like) palettes. */
:root {
  --vs-font: ${FONT};
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.68);
  --vs-text-3: rgba(255, 255, 255, 0.45);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.22);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.1);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-dialog-bg: rgba(54, 54, 60, 0.94);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --link: #7cc7ff;
  --code-bg: rgba(0, 0, 0, 0.24);
  --mark: rgba(255, 214, 10, 0.32);
  --flash: rgba(10, 132, 255, 0.22);
  --hl-keyword: #ff8ac0; --hl-string: #ff9a8a; --hl-number: #f0e08a; --hl-comment: #b4bec8;
  --hl-type: #8fe6ff; --hl-function: #8ef0d4; --hl-property: #c6f5ea; --hl-tag: #ff8ac0;
  --hl-ins: #7ee787; --hl-del: #ffa198;
  --alert-note: #4493f8; --alert-tip: #3fb950; --alert-important: #ab7df8; --alert-warning: #d29922; --alert-caution: #f85149;
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.58);
  --vs-text-3: rgba(0, 0, 0, 0.4);
  --vs-fill: rgba(255, 255, 255, 0.55);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.9);
  --vs-recessed: rgba(0, 0, 0, 0.055);
  --vs-stroke: rgba(0, 0, 0, 0.08);
  --vs-separator: rgba(0, 0, 0, 0.09);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-dialog-bg: rgba(246, 246, 249, 0.96);
  --accent: #007aff;
  --link: #0a64d6;
  --code-bg: rgba(255, 255, 255, 0.6);
  --mark: rgba(255, 204, 0, 0.4);
  --flash: rgba(0, 122, 255, 0.14);
  --hl-keyword: #ad3da4; --hl-string: #c41a16; --hl-number: #1c00cf; --hl-comment: #707f8c;
  --hl-type: #0b4f79; --hl-function: #326d74; --hl-property: #3e6d74; --hl-tag: #ad3da4;
  --hl-ins: #116329; --hl-del: #82071e;
  --alert-note: #0969da; --alert-tip: #1a7f37; --alert-important: #8250df; --alert-warning: #9a6700; --alert-caution: #cf222e;
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button, input { font-family: inherit; font-size: 13px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
.mr-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.mr-spacer { flex: 1; min-width: 4px; }

/* Toolbar */
.mr-toolbar { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; }
.mr-icon-btn { display: grid; place-items: center; width: 30px; height: 30px; flex-shrink: 0; padding: 0; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; transition: background 0.15s, opacity 0.15s; }
.mr-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.mr-icon-btn:disabled { opacity: 0.32; cursor: default; }
.mr-icon-btn.on { background: var(--vs-fill-3); }
.mr-icon-btn:focus-visible, .mr-btn:focus-visible, .mr-path:focus-visible, .mr-outline-item:focus-visible, .mr-file-row:focus-visible, .mr-code-copy:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.mr-seg { display: flex; gap: 2px; padding: 2px; border-radius: 999px; background: var(--vs-recessed); }
.mr-seg .mr-icon-btn { width: 28px; height: 28px; background: transparent; box-shadow: none; }
.mr-seg .mr-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.mr-btn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 14px 0 11px; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-weight: 550; cursor: pointer; white-space: nowrap; transition: background 0.15s, opacity 0.15s; }
.mr-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.mr-btn:disabled { opacity: 0.35; cursor: default; }
.mr-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.mr-btn.primary:hover { filter: brightness(1.08); background: var(--accent); }
.mr-path { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 46%; height: 30px; padding: 0 12px 0 9px; border: 0; border-radius: 999px; background: var(--vs-recessed); cursor: pointer; text-align: left; }
.mr-path:hover { background: var(--vs-fill-2); }
.mr-path .ms { color: var(--vs-text-2); }
.mr-path-dir { color: var(--vs-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex-shrink: 1; }
.mr-path-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; max-width: 70%; }
.mr-path.empty { color: var(--vs-text-3); cursor: default; padding-left: 14px; }
.mr-meta { color: var(--vs-text-3); font-size: 12px; white-space: nowrap; margin-right: 4px; }
@media (max-width: 700px) { .mr-meta { display: none; } .mr-btn[data-action="edit"] { padding: 0 9px; font-size: 0; gap: 0; } .mr-btn[data-action="edit"] .ms { font-size: 18px; } }

.mr-banner { display: flex; align-items: center; gap: 8px; padding: 8px 16px; background: rgba(255, 159, 10, 0.16); color: var(--vs-text); border-bottom: 1px solid var(--vs-separator); font-size: 12.5px; flex-shrink: 0; }
.mr-banner .ms { color: #ff9f0a; }

/* Body: outline + document */
.mr-main { position: relative; flex: 1; display: flex; min-height: 0; }
.mr-scroll { flex: 1; min-width: 0; overflow: auto; scroll-padding-top: 14px; }
.mr-outline { width: 230px; flex-shrink: 0; overflow-y: auto; padding: 14px 8px 20px; border-right: 1px solid var(--vs-separator); }
.mr-outline-title { padding: 0 12px 8px; font-size: 11px; font-weight: 650; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vs-text-3); }
.mr-outline-item { display: block; width: 100%; padding: 5px 10px 5px 12px; border: 0; border-radius: 9px; background: none; text-align: left; color: var(--vs-text-2); font-size: 12.5px; line-height: 1.35; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mr-outline-item:hover { background: var(--vs-fill); color: var(--vs-text); }
.mr-outline-item.active { background: var(--vs-fill-2); color: var(--vs-text); font-weight: 600; }
.mr-outline-pop { position: absolute; top: 8px; left: 8px; bottom: 8px; width: min(260px, calc(100% - 16px)); z-index: 5; border-radius: 16px; background: var(--vs-dialog-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 16px 40px rgba(0, 0, 0, 0.3); -webkit-backdrop-filter: blur(30px); backdrop-filter: blur(30px); overflow: hidden; display: flex; animation: mr-pop 0.18s var(--vs-ease); }
.mr-outline-pop .mr-outline { width: 100%; border: 0; }
@keyframes mr-pop { from { opacity: 0; transform: translateY(-6px); } }

/* States */
.mr-state { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; color: var(--vs-text-2); font-size: 14px; }
.mr-state p { margin: 0; max-width: 440px; line-height: 1.5; overflow-wrap: anywhere; }
.mr-state-icon { font-size: 40px !important; color: var(--vs-text-3); }
.mr-spinner { width: 26px; height: 26px; border-radius: 50%; border: 2.5px solid var(--vs-fill-3); border-top-color: var(--accent); animation: mr-spin 0.8s linear infinite; }
@keyframes mr-spin { to { transform: rotate(360deg); } }
.mr-welcome { max-width: 520px; margin: 0 auto; padding: 56px 24px 40px; display: flex; flex-direction: column; align-items: center; text-align: center; }
.mr-welcome-icon { display: grid; place-items: center; width: 68px; height: 68px; border-radius: 20px; background: linear-gradient(160deg, #5ac8fa, #007aff); color: #fff; box-shadow: 0 10px 30px rgba(0, 122, 255, 0.35); }
.mr-welcome-icon .ms { font-size: 38px; }
.mr-welcome h1 { margin: 18px 0 6px; font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
.mr-welcome > p { margin: 0 0 18px; color: var(--vs-text-2); font-size: 14px; }
.mr-file-list { align-self: stretch; margin-top: 28px; text-align: left; }
.mr-file-list h2 { margin: 0 0 6px 10px; font-size: 11px; font-weight: 650; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vs-text-3); }
.mr-file-row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 12px; border: 0; border-radius: 12px; background: none; cursor: pointer; text-align: left; }
.mr-file-row:hover { background: var(--vs-fill); }
.mr-file-row .ms { color: var(--accent); }
.mr-file-name { font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mr-file-dir { margin-left: auto; color: var(--vs-text-3); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 55%; }

.mr-drop { position: absolute; inset: 8px; z-index: 6; display: flex; align-items: center; justify-content: center; gap: 8px; border-radius: 18px; border: 2px dashed var(--accent); background: var(--flash); font-size: 15px; font-weight: 600; pointer-events: none; }
.mr-toast { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 7; max-width: calc(100% - 40px); padding: 9px 16px; border-radius: 999px; background: var(--vs-dialog-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0, 0, 0, 0.3); -webkit-backdrop-filter: blur(30px); backdrop-filter: blur(30px); font-size: 12.5px; animation: mr-toast-in 0.2s var(--vs-ease); overflow-wrap: anywhere; }
.mr-toast.err { color: var(--alert-caution); }
@keyframes mr-toast-in { from { opacity: 0; transform: translate(-50%, 8px); } }

/* The document */
.mr-body { max-width: 50rem; margin: 0 auto; padding: 28px 40px 64px; font-size: calc(15px * var(--mr-scale, 1)); line-height: 1.68; overflow-wrap: break-word; }
@media (max-width: 640px) { .mr-body { padding: 20px 20px 48px; } }
.mr-body > :first-child { margin-top: 0 !important; }
.mr-body h1, .mr-body h2, .mr-body h3, .mr-body h4, .mr-body h5, .mr-body h6 { line-height: 1.28; margin: 1.6em 0 0.6em; scroll-margin-top: 14px; border-radius: 8px; }
.mr-body h1 { font-size: 2.05em; font-weight: 750; letter-spacing: -0.022em; margin-top: 0.4em; }
.mr-body h2 { font-size: 1.5em; font-weight: 680; letter-spacing: -0.014em; padding-bottom: 0.3em; border-bottom: 1px solid var(--vs-separator); border-radius: 0; }
.mr-body h3 { font-size: 1.22em; font-weight: 650; }
.mr-body h4 { font-size: 1.04em; font-weight: 650; }
.mr-body h5 { font-size: 0.94em; font-weight: 650; }
.mr-body h6 { font-size: 0.86em; font-weight: 650; color: var(--vs-text-2); }
.mr-body p { margin: 0 0 1em; }
.mr-body a { color: var(--link); text-decoration: none; border-radius: 3px; }
.mr-body a:hover { text-decoration: underline; text-underline-offset: 2px; }
.mr-body strong { font-weight: 680; }
.mr-body del, .mr-body s, .mr-body strike { color: var(--vs-text-3); }
.mr-body mark { background: var(--mark); color: inherit; border-radius: 3px; padding: 0 2px; }
.mr-body hr { border: 0; height: 1px; background: var(--vs-separator); margin: 2em 0; }
.mr-body ul, .mr-body ol { margin: 0 0 1em; padding-left: 1.7em; }
.mr-body li { margin: 0.28em 0; }
.mr-body li > p { margin: 0.4em 0; }
.mr-body li > ul, .mr-body li > ol { margin: 0.2em 0 0.3em; }
.mr-body li::marker { color: var(--vs-text-3); }
.mr-body ul.mr-tasks { list-style: none; padding-left: 0.4em; }
.mr-body ol.mr-tasks { padding-left: 1.7em; }
.mr-body li.mr-task { position: relative; padding-left: 1.75em; }
.mr-body ol li.mr-task { padding-left: 1.6em; }
.mr-body li.mr-task > input { position: absolute; left: 0; top: 0.32em; margin: 0; width: 1.05em; height: 1.05em; accent-color: var(--accent); opacity: 1; }
.mr-body ul.mr-tasks li:not(.mr-task) { list-style: disc; margin-left: 1.3em; }
.mr-body code, .mr-body kbd, .mr-body samp, .mr-body tt { font-family: var(--mono); font-size: 0.86em; }
.mr-body :not(pre) > code { padding: 0.14em 0.42em; border-radius: 6px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.mr-body kbd { display: inline-block; padding: 0.08em 0.45em; border-radius: 6px; background: var(--vs-fill-2); box-shadow: inset 0 -1px 0 var(--vs-stroke), inset 0 0 0 1px var(--vs-stroke); line-height: 1.4; }
.mr-body blockquote { margin: 0 0 1em; padding: 0.15em 1.1em; border-left: 3px solid var(--vs-fill-3); color: var(--vs-text-2); }
.mr-body blockquote > :last-child { margin-bottom: 0.4em; }
.mr-body blockquote > :first-child { margin-top: 0.4em; }
.mr-alert { margin: 0 0 1em; padding: 0.7em 1.1em 0.35em; border-radius: 14px; background: var(--vs-fill); box-shadow: inset 3px 0 0 var(--alert-color), inset 0 0 0 1px var(--vs-stroke); }
.mr-alert > p:last-child { margin-bottom: 0.5em; }
.mr-alert-title { display: flex; align-items: center; gap: 7px; margin-bottom: 0.35em; color: var(--alert-color); font-weight: 650; }
.mr-alert-title .ms { font-size: 1.15em; }
.mr-alert-note { --alert-color: var(--alert-note); } .mr-alert-tip { --alert-color: var(--alert-tip); } .mr-alert-important { --alert-color: var(--alert-important); }
.mr-alert-warning { --alert-color: var(--alert-warning); } .mr-alert-caution { --alert-color: var(--alert-caution); }
.mr-code { margin: 0 0 1.1em; border-radius: 14px; background: var(--code-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke); overflow: hidden; }
.mr-code-head { display: flex; align-items: center; height: 30px; padding: 0 6px 0 14px; border-bottom: 1px solid var(--vs-separator); font-size: 11.5px; color: var(--vs-text-3); font-family: var(--vs-font); line-height: 1; }
.mr-code-lang { flex: 1; font-weight: 600; letter-spacing: 0.02em; }
.mr-code-copy { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 9px 0 7px; border: 0; border-radius: 999px; background: none; color: var(--vs-text-2); font-size: 11.5px; cursor: pointer; opacity: 0.75; }
.mr-code-copy .ms { font-size: 14px; }
.mr-code:hover .mr-code-copy { opacity: 1; }
.mr-code-copy:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.mr-body pre { margin: 0; padding: 12px 16px 14px; overflow-x: auto; font-family: var(--mono); font-size: 0.84em; line-height: 1.55; tab-size: 4; }
.mr-body pre code { font-size: inherit; padding: 0; background: none; box-shadow: none; white-space: pre; }
.mr-body > pre, .mr-body div > pre:not(.mr-code pre) { margin: 0 0 1em; border-radius: 14px; background: var(--code-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.hl-kw, .hl-lit { color: var(--hl-keyword); font-weight: 600; } .hl-str { color: var(--hl-string); } .hl-num { color: var(--hl-number); }
.hl-com, .hl-meta { color: var(--hl-comment); font-style: italic; } .hl-fn { color: var(--hl-function); } .hl-key { color: var(--hl-property); }
.hl-tag { color: var(--hl-tag); } .hl-attr, .hl-var { color: var(--hl-type); } .hl-ins { color: var(--hl-ins); } .hl-del { color: var(--hl-del); }
.mr-table { margin: 0 0 1.1em; overflow-x: auto; border-radius: 12px; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
/* The window document is in quirks mode, where tables don't inherit color or font. */
.mr-body table { border-collapse: collapse; width: max-content; min-width: 100%; color: inherit; font: inherit; font-size: 0.94em; line-height: 1.5; }
.mr-body th, .mr-body td { padding: 0.5em 0.9em; border-bottom: 1px solid var(--vs-separator); text-align: left; vertical-align: top; }
.mr-body th { font-weight: 650; background: var(--vs-fill); }
.mr-body tbody tr:last-child td { border-bottom: 0; }
.mr-body tbody tr:nth-child(even) td { background: color-mix(in srgb, var(--vs-fill) 50%, transparent); }
.mr-table table { margin: 0; }
.mr-body img { max-width: 100%; height: auto; border-radius: 10px; vertical-align: middle; }
.mr-body img[align="right"] { float: right; margin: 0 0 0.6em 1em; } .mr-body img[align="left"] { float: left; margin: 0 1em 0.6em 0; }
.mr-body p[align="center"] img, .mr-center img, .mr-body div[align="center"] img { display: inline-block; }
.mr-center { text-align: center; }
.mr-img-missing { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px 3px 8px; border-radius: 8px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-3); font-size: 0.85em; }
.mr-body details { margin: 0 0 1em; padding: 0.5em 1em; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.mr-body summary { cursor: pointer; font-weight: 600; margin: 0 -0.2em; padding: 0.1em 0.2em; border-radius: 6px; }
.mr-body details[open] > summary { margin-bottom: 0.5em; }
.mr-body abbr[title] { text-decoration: underline dotted; cursor: help; }
.mr-body sup, .mr-body sub { font-size: 0.75em; line-height: 0; }
.mr-footref a { padding: 0 0.15em; font-weight: 600; }
.mr-footnotes { margin-top: 2.6em; padding-top: 1em; border-top: 1px solid var(--vs-separator); font-size: 0.88em; color: var(--vs-text-2); }
.mr-footnotes li p { margin: 0.2em 0; }
.mr-footback { margin-left: 0.3em; }
.mr-flash { animation: mr-flash 1.4s ease-out; }
@keyframes mr-flash { from { background: var(--flash); box-shadow: 0 0 0 6px var(--flash); } to { background: transparent; box-shadow: 0 0 0 6px transparent; } }
`;

// ── Windows ──────────────────────────────────────────────────────────────────
// One window per document: opening a file that's already open brings its window to the front.
const liveWindows = new Set();
const reuseWindow = (target, hash) => {
  for (const w of liveWindows) if (!w.attached()) liveWindows.delete(w);
  if (typeof target !== 'string' || !target) return undefined;
  const p = norm(target);
  const w = [...liveWindows].find((x) => x.path() === p);
  if (!w) return undefined;
  if (typeof hash === 'string' && hash) w.show(p, hash);
  return w.pid;
};

const run = (body, props, filepath, hash) => {
  if (!body) return;
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  const path = typeof filepath === 'string' && filepath ? norm(filepath) : '';
  props.setTitle?.(path ? baseName(path) : 'Markdown');
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  const register = (w) => {
    const entry = { ...w, pid: props.pid, attached: () => !!win.frameElement?.isConnected };
    liveWindows.add(entry);
    return () => liveWindows.delete(entry);
  };
  const root = createRoot(container);
  root.render(<App props={props} win={win} initial={{ path, hash: typeof hash === 'string' ? hash : '' }} register={register} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1000, vw - 16), height = Math.min(720, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.markdown', run, {
  title: 'Markdown',
  icon: 'description',
  description: 'Read Markdown files: outline, links between documents, code highlighting, live reload.',
  category: 'Editors',
  fileExtensions: MD_EXTS,
  reuseWindow,
});
