// Dev Utils: everyday developer tools in one window (JSON, Diff, Base64, URL, JWT, hashes, UUIDs,
// timestamps, colors, and image / PDF helpers). A React app rendered into its window's
// document. The text tools use CodeMirror 5, loaded into that document (see loadCodeMirror).
const platform = window.platform;
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo, useContext, createContext } = React;
const APP_DIR = platform._appDir || '/opt/apps/dev-utils';

// ── CodeMirror ───────────────────────────────────────────────────────────────
// Exact versions with SRI (audit APP-11), the same build the Notebook uses. They're loaded
// into the window's own document, next to the editors they build, once per window.
const CM_FILES = [
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/codemirror.min.css', 'sha384-zaeBlB/vwYsDRSlFajnDd7OydJ0cWk+c2OWybl3eSUf6hW2EbhlCsQPqKr3gkznT'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/fold/foldgutter.min.css', 'sha384-lENpJzDaUuHSHqXgx1AS0L3FWb6wmvqGlEMJQ7c/13RO5V/IB/rSu3R/o9Cdh+js'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/codemirror.min.js', 'sha384-ZYmwuq4n2gOcNxMSiJ6jyTj+BbIrilr7p6dlq6q5nmSWKmsH9UU4K1qqjycMkfmR'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/mode/javascript/javascript.min.js', 'sha384-g0o+WW9mdIxA7LaaCKTkRm0M5TVT+Bb4s9eocxPsI2G0Xm0POG9iD6G6qP1IIsfS'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/edit/matchbrackets.min.js', 'sha384-LjCI3E8qhhxXZvu7+FCvqx9eZYSowFvuJ7z54KsgI/BDPGKEuysqCg/vYiKHvC4Y'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/edit/closebrackets.min.js', 'sha384-69mJoUoPPF/C7qPs6lLjvXvrt6w225+rmxWqGO3a1glVjITdnnwPQOtG9FRTd2Ni'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/display/placeholder.min.js', 'sha384-l05Wp1XtebCkGEIvEqqocN2o/YCyo0osxmJkB2k1cKkA29Au//d29LAph5kRro5I'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/fold/foldcode.min.js', 'sha384-W02BpSarmulrXSlX8vGo+pIMmj77J5/466I8FNZUadgZnzCRDW0voXoe9lVELNx6'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/fold/foldgutter.min.js', 'sha384-Ac/3zEI5dlnDOqcbGRHTFqD6PaE02DrexbwN3Gkp05zzHS/Lml381fYFxc/Ltg8T'],
  ['https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/addon/fold/brace-fold.min.js', 'sha384-zzWC7M208QkDtoZg1qnzYyhUoRgjEG1H/k7m0G5OZM5BT/NYyLFGO9EAfSEhMHPt'],
];
function loadCodeMirror(doc) {
  const win = doc.defaultView;
  if (win.__duCodeMirror) return win.__duCodeMirror;
  const add = ([url, integrity]) => new Promise((ok, fail) => {
    const css = url.endsWith('.css');
    const el = doc.createElement(css ? 'link' : 'script');
    el.integrity = integrity;
    el.crossOrigin = 'anonymous';
    el.onload = ok;
    el.onerror = () => fail(new Error(`couldn't load ${url.split('/').pop()}`));
    if (css) { el.rel = 'stylesheet'; el.href = url; } else { el.async = false; el.src = url; }
    doc.head.appendChild(el);
  });
  const core = (u) => u.endsWith('.css') || u.endsWith('/codemirror.min.js');
  const p = (async () => {
    // Styles and the core first: the mode and the add-ons need the CodeMirror global.
    await Promise.all(CM_FILES.filter(([u]) => core(u)).map(add));
    await Promise.all(CM_FILES.filter(([u]) => !core(u)).map(add));
    return win.CodeMirror;
  })();
  win.__duCodeMirror = p;
  p.catch(() => { if (win.__duCodeMirror === p) win.__duCodeMirror = null; });
  return p;
}

// ── jsPDF / pdf-lib ──────────────────────────────────────────────────────────
// Exact versions + SRI (audit APP-11). These load into the desktop's document, as before.
const loadScript = (url, integrity) => {
  const win = document.defaultView || window;
  if (win.__loadedScripts?.[url]) return Promise.resolve();
  return new Promise((ok, err) => {
    const s = document.createElement('script');
    if (integrity) { s.integrity = integrity; s.crossOrigin = 'anonymous'; }
    s.src = url; s.onload = () => { (win.__loadedScripts = win.__loadedScripts || {})[url] = true; ok(); }; s.onerror = err;
    document.head.appendChild(s);
  });
};

// ── Small helpers ────────────────────────────────────────────────────────────
const DocCtx = createContext(null);
const ToastCtx = createContext(() => {});
const cls = (...a) => a.filter(Boolean).join(' ');
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const utf8Len = (s) => new TextEncoder().encode(s).length;
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
function useDebounced(value, ms) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}
async function copyToClipboard(doc, text) {
  try { await doc.defaultView.navigator.clipboard.writeText(text); return true; } catch (_) {}
  const ta = doc.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
  doc.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = doc.execCommand('copy'); } catch (_) {}
  ta.remove();
  return ok;
}
function download(doc, blob, name) {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url; a.download = name;
  doc.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function relTime(ms) {
  const s = (ms - Date.now()) / 1000, a = Math.abs(s);
  if (a < 45) return rtf.format(Math.round(s), 'second');
  if (a < 2700) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 64800) return rtf.format(Math.round(s / 3600), 'hour');
  if (a < 2592000) return rtf.format(Math.round(s / 86400), 'day');
  if (a < 31536000) return rtf.format(Math.round(s / 2592000), 'month');
  return rtf.format(Math.round(s / 31536000), 'year');
}

// ── UI pieces ────────────────────────────────────────────────────────────────
const Icon = ({ name, size }) => <span className="ms" aria-hidden="true" style={size ? { fontSize: size } : undefined}>{name}</span>;
const Btn = ({ icon, children, kind, ...rest }) => (
  <button type="button" className={cls('du-btn', kind)} {...rest}>{icon && <Icon name={icon} />}{children}</button>
);
const IconBtn = ({ icon, title, ...rest }) => (
  <button type="button" className="du-icon-btn" title={title} aria-label={title} {...rest}><Icon name={icon} /></button>
);
const Badge = ({ kind, children, title }) => <span className={cls('du-badge', kind)} title={title}>{children}</span>;
const Seg = ({ value, onChange, options, label }) => (
  <div className="du-seg" role="radiogroup" aria-label={label}>
    {options.map(([v, text]) => (
      <button key={v} type="button" role="radio" aria-checked={value === v} className={cls(value === v && 'active')} onClick={() => onChange(v)}>{text}</button>
    ))}
  </div>
);
const Toggle = ({ checked, onChange, children, disabled }) => (
  <label className={cls('du-toggle', disabled && 'disabled')}>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span className="du-switch" aria-hidden="true" />{children}
  </label>
);
const CopyBtn = ({ text, title = 'Copy' }) => {
  const doc = useContext(DocCtx);
  const notify = useContext(ToastCtx);
  return <IconBtn icon="content_copy" title={title} disabled={!text} onClick={async () => notify((await copyToClipboard(doc, String(text))) ? 'Copied' : "Couldn't copy")} />;
};
const Pane = ({ title, badge, actions, grow = true, className, foot, children }) => (
  <section className={cls('du-pane', grow && 'grow', className)}>
    <header className="du-pane-head">
      <span className="du-pane-title">{title}</span>{badge}<span className="du-spacer" />{actions}
    </header>
    {children}
    {foot && <footer className="du-pane-foot">{foot}</footer>}
  </section>
);
const KV = ({ rows }) => (
  <div className="du-kv">
    {rows.map(([k, v, note], i) => (
      <div className="du-kv-row" key={k + i}>
        <span className="du-kv-key">{k}</span>
        <span className="du-kv-val">{v}{note && <span className="du-kv-note">{note}</span>}</span>
        <CopyBtn text={v} title={`Copy ${k}`} />
      </div>
    ))}
  </div>
);

// Colours a token's header, payload and signature. CodeMirror overlays can't keep state,
// so the part is the number of dots before the current position.
const JWT_OVERLAY = {
  token(stream) {
    if (stream.eat('.')) return 'jwt-dot';
    const part = (stream.string.slice(0, stream.pos).match(/\./g) || []).length;
    stream.eatWhile(/[^.]/);
    return ['jwt-header', 'jwt-payload', 'jwt-sig'][Math.min(part, 2)];
  },
};
// A CodeMirror editor. Falls back to a plain textarea if the editor can't be loaded.
const CodeEditor = ({ value, onChange, mode, readOnly, placeholder, lineNumbers, wrap = true, fold, errorLine = -1, overlay, error, label }) => {
  const doc = useContext(DocCtx);
  const host = useRef(null);
  const cmRef = useRef(null);
  const errHandle = useRef(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [state, setState] = useState('loading');
  useEffect(() => {
    let alive = true, cm = null, ro = null;
    loadCodeMirror(doc).then((CM) => {
      if (!alive || !host.current) return;
      const gutters = [lineNumbers && 'CodeMirror-linenumbers', fold && 'CodeMirror-foldgutter'].filter(Boolean);
      cm = CM(host.current, {
        value: value || '', mode: mode || null, theme: 'du', readOnly: !!readOnly,
        lineNumbers: !!lineNumbers, lineWrapping: wrap, placeholder: placeholder || '',
        matchBrackets: !!mode && !readOnly, autoCloseBrackets: !readOnly && !!mode, foldGutter: !!fold, gutters,
        tabSize: 2, indentUnit: 2, viewportMargin: 30, screenReaderLabel: label,
        extraKeys: { Tab: (c) => (c.somethingSelected() ? c.indentSelection('add') : c.replaceSelection(' '.repeat(c.getOption('indentUnit')))), 'Shift-Tab': (c) => c.indentSelection('subtract') },
      });
      if (overlay) cm.addOverlay(overlay);
      cm.on('change', (c, ch) => { if (ch.origin !== 'setValue') onChangeRef.current && onChangeRef.current(c.getValue()); });
      cmRef.current = cm;
      ro = new doc.defaultView.ResizeObserver(() => cm.refresh());
      ro.observe(host.current);
      setState('ready');
    }).catch((e) => { console.warn('[dev-utils] editor unavailable:', e); if (alive) setState('failed'); });
    return () => { alive = false; if (ro) ro.disconnect(); cmRef.current = null; };
  }, []);
  useEffect(() => {
    const cm = cmRef.current;
    if (!cm || value == null || cm.getValue() === value) return;
    const cursor = cm.getCursor();
    cm.setValue(value);
    if (!readOnly) cm.setCursor(cursor);
  }, [value, state]);
  useEffect(() => { if (cmRef.current) cmRef.current.setOption('placeholder', placeholder || ''); }, [placeholder, state]);
  useEffect(() => {
    const cm = cmRef.current;
    if (!cm || (cm.getOption('lineNumbers') === !!lineNumbers && cm.getOption('foldGutter') === !!fold)) return;
    cm.setOption('lineNumbers', !!lineNumbers);
    cm.setOption('gutters', [lineNumbers && 'CodeMirror-linenumbers', fold && 'CodeMirror-foldgutter'].filter(Boolean));
    cm.setOption('foldGutter', !!fold);
  }, [lineNumbers, fold, state]);
  useEffect(() => {
    const cm = cmRef.current;
    if (!cm) return;
    if (errHandle.current) { cm.removeLineClass(errHandle.current, 'background', 'du-err-line'); errHandle.current = null; }
    if (errorLine >= 0 && errorLine < cm.lineCount()) errHandle.current = cm.addLineClass(errorLine, 'background', 'du-err-line');
  }, [errorLine, value, state]);
  return (
    <div className={cls('du-cm', readOnly && 'ro')}>
      {state === 'failed'
        ? <textarea className="du-fallback" value={value || ''} readOnly={readOnly} placeholder={placeholder} aria-label={label} spellCheck={false} onChange={(e) => onChange && onChange(e.target.value)} />
        : <div ref={host} className="du-cm-host" />}
      {state === 'loading' && <div className="du-cm-note">Loading the editor…</div>}
      {error && <div className="du-cm-error" role="alert"><Icon name="error" />{error}</div>}
    </div>
  );
};

const DropZone = ({ accept, multiple, onFiles, label, hint }) => {
  const ref = useRef(null);
  const [over, setOver] = useState(false);
  return (
    <div
      className={cls('du-dropzone', over && 'dragover')}
      role="button" tabIndex={0}
      onClick={() => ref.current?.click()}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ref.current?.click(); } }}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); onFiles(Array.from(e.dataTransfer.files)); }}
    >
      <input ref={ref} type="file" accept={accept || ''} multiple={!!multiple} onChange={(e) => { onFiles(Array.from(e.target.files)); e.target.value = ''; }} />
      <Icon name="upload_file" size={30} />
      <b>{label || 'Drop files here or click to browse'}</b>
      {hint && <small>{hint}</small>}
    </div>
  );
};

// ── JSON ─────────────────────────────────────────────────────────────────────
const sortDeep = (v) => Array.isArray(v) ? v.map(sortDeep)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v;
function jsonStats(v) {
  let keys = 0, items = 0, depth = 0;
  const walk = (x, d) => {
    depth = Math.max(depth, d);
    if (Array.isArray(x)) { items += x.length; x.forEach((y) => walk(y, d + 1)); }
    else if (x && typeof x === 'object') { const k = Object.keys(x); keys += k.length; k.forEach((y) => walk(x[y], d + 1)); }
  };
  walk(v, 0);
  return { keys, items, depth };
}
// Where invalid JSON goes wrong. Browsers' JSON.parse messages differ, and some don't give a
// position at all, so a small scanner finds the first error itself.
function findJsonError(s) {
  let i = 0;
  const fail = (message) => { throw { pos: i, message }; };
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  const shown = () => (i >= s.length ? 'Unexpected end of the text' : `Unexpected ${JSON.stringify(s[i])}`);
  const string = () => {
    i++;
    while (i < s.length) {
      const c = s[i];
      if (c === '"') { i++; return; }
      if (c === '\\') {
        if (s[i + 1] === 'u' ? !/^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6)) : !'"\\/bfnrt'.includes(s[i + 1] || '!')) fail('Invalid escape in a string');
        i += s[i + 1] === 'u' ? 6 : 2;
        continue;
      }
      if (c < ' ') fail(c === '\n' ? 'Line break inside a string (write it as \\n)' : 'Control character inside a string');
      i++;
    }
    fail('A string is never closed (missing ")');
  };
  const value = (depth) => {
    if (depth > 5000) fail('Nested too deeply');
    ws();
    const c = s[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i++; ws();
      if (s[i] === close) { i++; return; }
      for (;;) {
        ws();
        if (s[i] === close) fail(`Trailing comma before ${close}`);
        if (c === '{') {
          if (s[i] !== '"') fail(s[i] === "'" ? 'Keys need double quotes, not single quotes' : 'Expected a key in double quotes');
          string(); ws();
          if (s[i] !== ':') fail('Expected : after the key');
          i++;
        }
        value(depth + 1); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === close) { i++; return; }
        fail(i >= s.length ? `Missing ${close}` : `Expected , or ${close}`);
      }
    }
    if (c === '"') return string();
    if (c === "'") fail('Strings need double quotes, not single quotes');
    if (c === '-' || (c >= '0' && c <= '9')) {
      const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i, i + 400));
      if (!m) fail('Invalid number');
      i += m[0].length;
      return;
    }
    for (const w of ['true', 'false', 'null']) if (s.startsWith(w, i)) { i += w.length; return; }
    fail(shown());
  };
  try {
    value(0); ws();
    if (i < s.length) fail('Unexpected text after the JSON value');
    return null;
  } catch (e) { if (e && typeof e.pos === 'number') return e; throw e; }
}
function jsonError(text, e) {
  let found = null;
  try { found = findJsonError(text); } catch (_) { /* too deep for the scanner: use the browser's message */ }
  if (!found) return { message: e.message, line: 0, col: 0 };
  const before = text.slice(0, found.pos);
  return { message: found.message, line: before.split('\n').length, col: found.pos - before.lastIndexOf('\n') };
}
const JSON_SAMPLE = '{"name":"Dev Utils","version":2,"tools":["json","base64","url","jwt","hash"],"window":{"material":"glass","size":{"width":1000,"height":700}},"offline":false,"maintainer":null}';
const JsonTool = () => {
  const doc = useContext(DocCtx);
  const [input, setInput] = useState('');
  const [minify, setMinify] = useState(false);
  const [indent, setIndent] = useState('2');
  const [sortKeys, setSortKeys] = useState(false);
  const src = useDebounced(input, 150);
  const res = useMemo(() => {
    if (!src.trim()) return null;
    try {
      let v = JSON.parse(src);
      if (sortKeys) v = sortDeep(v);
      const text = minify ? JSON.stringify(v) : JSON.stringify(v, null, indent === 'tab' ? '\t' : +indent);
      return { ok: true, text, stats: jsonStats(v) };
    } catch (e) { return { ok: false, ...jsonError(src, e) }; }
  }, [src, minify, indent, sortKeys]);
  const badge = !res ? null : res.ok ? <Badge kind="ok">Valid</Badge> : <Badge kind="err">Invalid</Badge>;
  const foot = !res ? 'Paste or type JSON. It is checked as you type.'
    : res.ok ? `${plural(res.stats.keys, 'key')} · ${plural(res.stats.items, 'array item')} · ${res.stats.depth} ${res.stats.depth === 1 ? 'level' : 'levels'} deep · ${fmtBytes(utf8Len(src))} → ${fmtBytes(utf8Len(res.text))}`
      : <span className="du-err-text">{res.line ? `Line ${res.line}, column ${res.col}: ` : ''}{res.message}</span>;
  return (
    <div className="du-tool">
      <div className="du-bar">
        <Seg value={minify ? 'min' : 'fmt'} onChange={(v) => setMinify(v === 'min')} options={[['fmt', 'Format'], ['min', 'Minify']]} label="Output style" />
        <label className={cls('du-select', minify && 'disabled')}>
          <select value={indent} disabled={minify} onChange={(e) => setIndent(e.target.value)} aria-label="Indent">
            <option value="2">2 spaces</option><option value="4">4 spaces</option><option value="tab">Tabs</option>
          </select>
          <Icon name="expand_more" />
        </label>
        <Toggle checked={sortKeys} onChange={setSortKeys}>Sort keys</Toggle>
        <span className="du-spacer" />
        {!input && <Btn icon="auto_awesome" onClick={() => setInput(JSON_SAMPLE)}>Try a Sample</Btn>}
      </div>
      <div className="du-split h">
        <Pane title="Input" badge={badge} foot={foot}
          actions={<>
            <IconBtn icon="format_align_left" title="Replace the input with the output" disabled={!res || !res.ok} onClick={() => setInput(res.text)} />
            <IconBtn icon="backspace" title="Clear" disabled={!input} onClick={() => setInput('')} />
          </>}>
          <CodeEditor value={input} onChange={setInput} mode={{ name: 'javascript', json: true }} lineNumbers fold placeholder='{"paste": "JSON here"}' errorLine={res && !res.ok && res.line ? res.line - 1 : -1} label="JSON input" />
        </Pane>
        <Pane title="Output"
          actions={<>
            <IconBtn icon="download" title="Download as .json" disabled={!res || !res.ok} onClick={() => download(doc, new Blob([res.text], { type: 'application/json' }), 'formatted.json')} />
            <CopyBtn text={res && res.ok ? res.text : ''} />
          </>}>
          <CodeEditor value={res && res.ok ? res.text : ''} readOnly mode={{ name: 'javascript', json: true }} lineNumbers={!minify} fold={!minify} placeholder={res && !res.ok ? 'Fix the input to see the output.' : 'Formatted JSON appears here.'} label="JSON output" />
        </Pane>
      </div>
    </div>
  );
};

// ── Base64 ───────────────────────────────────────────────────────────────────
function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const toUrlSafe = (b) => b.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function b64ToBytes(s) {
  let t = s.trim().replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (/[^A-Za-z0-9+/=]/.test(t)) throw new Error("This isn't Base64: it has characters other than A–Z, a–z, 0–9, + / (or - _) and =.");
  if (/=[^=]/.test(t) || t.length % 4 === 1) throw new Error("This isn't valid Base64: the padding or the length is wrong.");
  t += '='.repeat((4 - (t.length % 4)) % 4);
  let bin;
  try { bin = atob(t); } catch (_) { throw new Error("This isn't valid Base64."); }
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64ToUtf8(s) {
  const bytes = b64ToBytes(s);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (_) { throw new Error(`The decoded ${plural(bytes.length, 'byte')} aren't UTF-8 text (binary data?).`); }
}
const Base64Tool = () => {
  const [mode, setMode] = useState('encode');
  const [urlSafe, setUrlSafe] = useState(false);
  const [input, setInput] = useState('');
  const [file, setFile] = useState(null);
  const [asDataUrl, setAsDataUrl] = useState(false);
  const fileRef = useRef(null);
  const out = useMemo(() => {
    if (file) return { text: asDataUrl ? `data:${file.type || 'application/octet-stream'};base64,${file.b64}` : urlSafe ? toUrlSafe(file.b64) : file.b64 };
    if (!input) return { text: '' };
    try { return { text: mode === 'encode' ? (urlSafe ? toUrlSafe(bytesToB64(new TextEncoder().encode(input))) : bytesToB64(new TextEncoder().encode(input))) : b64ToUtf8(input) }; }
    catch (e) { return { text: '', error: e.message }; }
  }, [mode, urlSafe, input, file, asDataUrl]);
  const pickFile = async (f) => {
    if (!f) return;
    setFile({ name: f.name, size: f.size, type: f.type, b64: bytesToB64(new Uint8Array(await f.arrayBuffer())) });
    setMode('encode');
  };
  const swap = () => { setInput(out.text); setMode(mode === 'encode' ? 'decode' : 'encode'); };
  const inTitle = file ? 'File' : mode === 'encode' ? 'Text' : 'Base64';
  const outTitle = file || mode === 'encode' ? 'Base64' : 'Text';
  return (
    <div className="du-tool">
      <div className="du-bar">
        <Seg value={mode} onChange={(m) => { setFile(null); setMode(m); }} options={[['encode', 'Encode'], ['decode', 'Decode']]} label="Direction" />
        <Toggle checked={urlSafe} onChange={setUrlSafe} disabled={!!file && asDataUrl}>URL-safe (- _ , no padding)</Toggle>
        {file && <Toggle checked={asDataUrl} onChange={setAsDataUrl}>As a data: URL</Toggle>}
        <span className="du-spacer" />
        <Btn icon="upload_file" onClick={() => fileRef.current.click()}>Encode a File…</Btn>
        <input ref={fileRef} type="file" hidden onChange={(e) => { pickFile(e.target.files[0]); e.target.value = ''; }} />
      </div>
      <div className="du-split">
        <Pane title={inTitle} foot={file ? null : input ? `${plural(input.length, 'character')} · ${fmtBytes(utf8Len(input))}` : null}
          actions={!file && <IconBtn icon="backspace" title="Clear" disabled={!input} onClick={() => setInput('')} />}>
          {file
            ? <div className="du-file-card"><Icon name="draft" size={28} /><div><b>{file.name}</b><span>{fmtBytes(file.size)}{file.type ? ` · ${file.type}` : ''}</span></div><IconBtn icon="close" title="Remove the file" onClick={() => setFile(null)} /></div>
            : <CodeEditor value={input} onChange={setInput} placeholder={mode === 'encode' ? 'Text to encode…' : 'Base64 to decode…'} label="Input" />}
        </Pane>
        <Pane title={outTitle} badge={out.error && <Badge kind="err">Not valid</Badge>}
          foot={out.text ? `${plural(out.text.length, 'character')}` : null}
          actions={<>
            {!file && <IconBtn icon="swap_vert" title="Use as input (and switch direction)" disabled={!out.text} onClick={swap} />}
            <CopyBtn text={out.text} />
          </>}>
          <CodeEditor value={out.text} readOnly error={out.error} placeholder="The result appears here as you type." label="Output" />
        </Pane>
      </div>
    </div>
  );
};

// ── URL ──────────────────────────────────────────────────────────────────────
const UrlTool = () => {
  const [mode, setMode] = useState('encode');
  const [whole, setWhole] = useState(false);
  const [input, setInput] = useState('');
  const out = useMemo(() => {
    if (!input) return { text: '' };
    try {
      if (mode === 'encode') return { text: whole ? encodeURI(input) : encodeURIComponent(input) };
      return { text: whole ? decodeURI(input) : decodeURIComponent(input.replace(/\+/g, '%20')) };
    } catch (_) { return { text: '', error: 'Malformed: every % must start a valid UTF-8 escape like %20 or %C3%A9.' }; }
  }, [mode, whole, input]);
  // The parts of whichever side is a URL (the input as typed, or a fully encoded one decoded).
  const parsed = useMemo(() => {
    for (const src of [input.trim(), out.text.trim()]) {
      if (!/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(src)) continue;
      try { return new URL(src); } catch (_) { /* try the other side */ }
    }
    return null;
  }, [input, out.text]);
  const params = parsed ? [...parsed.searchParams.entries()] : [];
  return (
    <div className="du-tool">
      <div className="du-bar">
        <Seg value={mode} onChange={setMode} options={[['encode', 'Encode'], ['decode', 'Decode']]} label="Direction" />
        <Toggle checked={whole} onChange={setWhole}>Whole URL (keep : / ? # & =)</Toggle>
      </div>
      <div className="du-split">
        <Pane title="Input" actions={<IconBtn icon="backspace" title="Clear" disabled={!input} onClick={() => setInput('')} />}>
          <CodeEditor value={input} onChange={setInput} placeholder={mode === 'encode' ? 'Text or a URL to encode…' : 'Percent-encoded text to decode…'} label="Input" />
        </Pane>
        <Pane title="Output" badge={out.error && <Badge kind="err">Not valid</Badge>}
          actions={<>
            <IconBtn icon="swap_vert" title="Use as input (and switch direction)" disabled={!out.text} onClick={() => { setInput(out.text); setMode(mode === 'encode' ? 'decode' : 'encode'); }} />
            <CopyBtn text={out.text} />
          </>}>
          <CodeEditor value={out.text} readOnly error={out.error} placeholder="The result appears here as you type." label="Output" />
        </Pane>
        {parsed && (
          <Pane title="URL Parts" grow={false} badge={params.length ? <Badge>{plural(params.length, 'parameter')}</Badge> : null}>
            <KV rows={[
              ['Protocol', parsed.protocol.replace(/:$/, '')],
              ['Host', parsed.hostname],
              ...(parsed.port ? [['Port', parsed.port]] : []),
              ['Path', decodeURIComponentSafe(parsed.pathname)],
              ...params.map(([k, v]) => [`?${k}`, v]),
              ...(parsed.hash ? [['Fragment', decodeURIComponentSafe(parsed.hash.slice(1))]] : []),
            ]} />
          </Pane>
        )}
      </div>
    </div>
  );
};
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch (_) { return s; } }

// ── JWT ──────────────────────────────────────────────────────────────────────
const b64url = (obj) => toUrlSafe(bytesToB64(new TextEncoder().encode(JSON.stringify(obj))));
function sampleJwt() {
  const now = Math.floor(Date.now() / 1000);
  return [b64url({ alg: 'HS256', typ: 'JWT' }), b64url({ sub: '1234567890', name: 'Ada Lovelace', admin: true, iat: now - 3600, exp: now + 86400 }), 'c2lnbmF0dXJlLW5vdC1jaGVja2Vk'].join('.');
}
function decodeJwt(token) {
  const t = token.trim().replace(/^Bearer\s+/i, '');
  const parts = t.split('.');
  if (parts.length === 5) throw new Error('This is an encrypted token (JWE): its payload can only be read with the key.');
  if (parts.length !== 3 && parts.length !== 2) throw new Error('A JWT has three parts separated by dots: header.payload.signature.');
  let header, payload, payloadText;
  try { header = JSON.parse(b64ToUtf8(parts[0])); } catch (_) { throw new Error("The header (the first part) isn't Base64URL-encoded JSON."); }
  try { payloadText = b64ToUtf8(parts[1]); } catch (_) { throw new Error("The payload (the second part) isn't Base64URL-encoded text."); }
  try { payload = JSON.parse(payloadText); } catch (_) { payload = null; }
  return { header, payload, payloadText, signature: parts[2] || '' };
}
const JwtTool = () => {
  const [input, setInput] = useState('');
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  const res = useMemo(() => {
    if (!input.trim()) return null;
    try { return { ok: true, ...decodeJwt(input) }; } catch (e) { return { ok: false, error: e.message }; }
  }, [input]);
  const p = res && res.ok && res.payload && typeof res.payload === 'object' ? res.payload : null;
  const at = (k) => (p && typeof p[k] === 'number' ? p[k] * 1000 : null);
  const exp = at('exp'), nbf = at('nbf');
  let status = null;
  if (res && res.ok) {
    if (exp && exp < now) status = <Badge kind="err">Expired {relTime(exp)}</Badge>;
    else if (nbf && nbf > now) status = <Badge kind="warn">Not valid until {relTime(nbf)}</Badge>;
    else if (exp) status = <Badge kind="ok">Valid, expires {relTime(exp)}</Badge>;
    else status = <Badge>No expiry</Badge>;
  }
  const claims = [];
  if (p) {
    for (const [k, name] of [['iss', 'Issuer'], ['sub', 'Subject'], ['aud', 'Audience'], ['jti', 'Token ID']]) if (p[k] != null) claims.push([name, Array.isArray(p[k]) ? p[k].join(', ') : String(p[k])]);
    for (const [k, name] of [['iat', 'Issued'], ['nbf', 'Not before'], ['exp', 'Expires']]) {
      const ms = at(k);
      if (ms) claims.push([name, new Date(ms).toLocaleString(), ` · ${relTime(ms)} · ${p[k]}`]);
    }
  }
  return (
    <div className="du-tool">
      <Pane title="Token" grow={false} className="du-token"
        badge={res ? (res.ok ? <><Badge>{String(res.header.alg || 'no alg')}</Badge>{status}</> : <Badge kind="err">Not a JWT</Badge>) : null}
        actions={<>
          {!input && <Btn icon="auto_awesome" onClick={() => setInput(sampleJwt())}>Try a Sample</Btn>}
          <IconBtn icon="backspace" title="Clear" disabled={!input} onClick={() => setInput('')} />
        </>}>
        <CodeEditor value={input} onChange={setInput} overlay={JWT_OVERLAY} error={res && !res.ok ? res.error : null} placeholder="Paste a token (header.payload.signature). It's decoded here and never sent anywhere." label="JWT" />
      </Pane>
      <div className="du-split h">
        <Pane title="Header" actions={<CopyBtn text={res && res.ok ? JSON.stringify(res.header, null, 2) : ''} />}>
          <CodeEditor value={res && res.ok ? JSON.stringify(res.header, null, 2) : ''} readOnly mode={{ name: 'javascript', json: true }} placeholder="Algorithm and token type." label="Header" />
        </Pane>
        <Pane title="Payload" actions={<CopyBtn text={res && res.ok ? (res.payload ? JSON.stringify(res.payload, null, 2) : res.payloadText) : ''} />}>
          <CodeEditor value={res && res.ok ? (res.payload ? JSON.stringify(res.payload, null, 2) : res.payloadText) : ''} readOnly mode={{ name: 'javascript', json: true }} placeholder="The claims: who, what and until when." label="Payload" />
        </Pane>
      </div>
      {res && res.ok && (
        <Pane title="Claims" grow={false} foot="The signature isn't checked: decoding doesn't prove the token is genuine.">
          {claims.length ? <KV rows={claims} /> : <div className="du-empty-line">No registered claims (iss, sub, aud, iat, nbf, exp).</div>}
        </Pane>
      )}
    </div>
  );
};

// ── Hash ─────────────────────────────────────────────────────────────────────
const ALGOS = ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'];
const HashTool = () => {
  const [input, setInput] = useState('');
  const [file, setFile] = useState(null);
  const [upper, setUpper] = useState(false);
  const [compare, setCompare] = useState('');
  const [hashes, setHashes] = useState({});
  const fileRef = useRef(null);
  const src = useDebounced(input, 120);
  useEffect(() => {
    let alive = true;
    (async () => {
      if (!file && !src) { setHashes({}); return; }
      const data = file ? file.buf : new TextEncoder().encode(src);
      const out = {};
      for (const a of ALGOS) { try { out[a] = hex(await crypto.subtle.digest(a, data)); } catch (_) { out[a] = ''; } }
      if (alive) setHashes(out);
    })();
    return () => { alive = false; };
  }, [src, file]);
  const want = compare.trim().toLowerCase().replace(/^sha-?\d+[:=-]/, '');
  const match = want ? ALGOS.find((a) => hashes[a] === want) : null;
  const show = (h) => (upper ? h.toUpperCase() : h);
  return (
    <div className="du-tool">
      <div className="du-bar">
        <Toggle checked={upper} onChange={setUpper}>Uppercase</Toggle>
        <span className="du-spacer" />
        <Btn icon="upload_file" onClick={() => fileRef.current.click()}>Hash a File…</Btn>
        <input ref={fileRef} type="file" hidden onChange={async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) setFile({ name: f.name, size: f.size, buf: await f.arrayBuffer() }); }} />
      </div>
      <Pane title={file ? 'File' : 'Text'} className="du-hash-in" foot={!file && input ? `${fmtBytes(utf8Len(input))} of UTF-8` : null}
        actions={!file && <IconBtn icon="backspace" title="Clear" disabled={!input} onClick={() => setInput('')} />}>
        {file
          ? <div className="du-file-card"><Icon name="draft" size={28} /><div><b>{file.name}</b><span>{fmtBytes(file.size)}</span></div><IconBtn icon="close" title="Remove the file" onClick={() => setFile(null)} /></div>
          : <CodeEditor value={input} onChange={setInput} placeholder="Text to hash. It never leaves this window." label="Text to hash" />}
      </Pane>
      <Pane title="Digests" grow={false}
        badge={want ? (match ? <Badge kind="ok">Matches {match}</Badge> : <Badge kind="err">No match</Badge>) : null}
        actions={<label className="du-compare"><Icon name="compare_arrows" /><input value={compare} onChange={(e) => setCompare(e.target.value)} placeholder="Compare with a hash…" aria-label="Expected hash" spellCheck={false} /></label>}>
        <div className="du-kv">
          {ALGOS.map((a) => (
            <div className={cls('du-kv-row', match === a && 'match')} key={a}>
              <span className="du-kv-key">{a}</span>
              <span className="du-kv-val mono">{hashes[a] ? show(hashes[a]) : <span className="du-dim">—</span>}</span>
              <CopyBtn text={hashes[a] ? show(hashes[a]) : ''} title={`Copy ${a}`} />
            </div>
          ))}
        </div>
      </Pane>
    </div>
  );
};

// ── UUID ─────────────────────────────────────────────────────────────────────
const UuidTool = () => {
  const [count, setCount] = useState(5);
  const [upper, setUpper] = useState(false);
  const [hyphens, setHyphens] = useState(true);
  const [list, setList] = useState(() => Array.from({ length: 5 }, () => crypto.randomUUID()));
  const fmt = (u) => { const s = hyphens ? u : u.replace(/-/g, ''); return upper ? s.toUpperCase() : s; };
  const n = Math.max(1, Math.min(100, Math.floor(+count) || 1));
  const all = list.map(fmt).join('\n');
  return (
    <div className="du-tool">
      <div className="du-bar">
        <label className="du-num">How many<input type="number" min="1" max="100" value={count} onChange={(e) => setCount(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') setList(Array.from({ length: n }, () => crypto.randomUUID())); }} /></label>
        <Toggle checked={upper} onChange={setUpper}>Uppercase</Toggle>
        <Toggle checked={hyphens} onChange={setHyphens}>Hyphens</Toggle>
        <span className="du-spacer" />
        <Btn kind="primary" icon="refresh" onClick={() => setList(Array.from({ length: n }, () => crypto.randomUUID()))}>Generate</Btn>
      </div>
      <Pane title="Version 4 UUIDs" grow={false} badge={<Badge>{list.length}</Badge>} actions={<CopyBtn text={all} title="Copy all" />}>
        <div className="du-list">
          {list.map((u, i) => (
            <div className="du-list-row" key={u}><span className="du-list-n">{i + 1}</span><span className="mono">{fmt(u)}</span><CopyBtn text={fmt(u)} /></div>
          ))}
        </div>
      </Pane>
    </div>
  );
};

// ── Timestamp ────────────────────────────────────────────────────────────────
function parseWhen(s) {
  const v = s.trim();
  if (!v) return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) {
    const n = +v, digits = v.replace(/^-/, '').split('.')[0].length;
    const [ms, unit] = digits > 16 ? [n / 1e6, 'nanoseconds'] : digits > 14 ? [n / 1e3, 'microseconds'] : digits > 11 ? [n, 'milliseconds'] : [n * 1000, 'seconds'];
    return isFinite(new Date(ms).getTime()) ? { ms, unit } : { error: 'That number is out of the range a date can have.' };
  }
  const ms = Date.parse(v);
  return isNaN(ms) ? { error: "That isn't a Unix time or a date this browser can read (try 2026-12-09T10:30:00Z)." } : { ms, unit: 'date' };
}
const pad = (n) => String(n).padStart(2, '0');
const toLocalInput = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const TimestampTool = () => {
  const [now, setNow] = useState(Date.now());
  const [input, setInput] = useState(() => String(Math.floor(Date.now() / 1000)));
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const res = parseWhen(input);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <div className="du-tool">
      <Pane title="Now" grow={false} className="du-now" actions={<Btn icon="south" onClick={() => setInput(String(Math.floor(now / 1000)))}>Convert</Btn>}>
        <div className="du-now-row">
          <div><span>Unix seconds</span><b className="mono">{Math.floor(now / 1000)}</b><CopyBtn text={String(Math.floor(now / 1000))} /></div>
          <div><span>Milliseconds</span><b className="mono">{now}</b><CopyBtn text={String(now)} /></div>
          <div><span>ISO 8601</span><b className="mono">{new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z')}</b><CopyBtn text={new Date(now).toISOString()} /></div>
        </div>
      </Pane>
      <div className="du-bar">
        <label className="du-field grow">
          <Icon name="schedule" />
          <input className="mono" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Unix time (s, ms, µs or ns) or a date" aria-label="Unix time or date" spellCheck={false} />
          {res && res.unit && <Badge>{res.unit === 'date' ? 'date' : `in ${res.unit}`}</Badge>}
        </label>
        <input className="du-datetime" type="datetime-local" step="1" aria-label="Pick a date and time" value={res && res.ms != null ? toLocalInput(res.ms) : ''} onChange={(e) => { const ms = new Date(e.target.value).getTime(); if (!isNaN(ms)) setInput(new Date(ms).toISOString()); }} />
      </div>
      <Pane title="Converted" grow={false} badge={res && res.error ? <Badge kind="err">Can't read it</Badge> : null}>
        {!res ? <div className="du-empty-line">Type a Unix time or a date.</div>
          : res.error ? <div className="du-empty-line du-err-text">{res.error}</div>
            : <KV rows={[
              ['Unix seconds', String(Math.floor(res.ms / 1000))],
              ['Milliseconds', String(Math.round(res.ms))],
              ['ISO 8601', new Date(res.ms).toISOString()],
              ['Local', new Date(res.ms).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' }), ` · ${zone}`],
              ['UTC', new Date(res.ms).toUTCString()],
              ['Relative', relTime(res.ms)],
            ]} />}
      </Pane>
    </div>
  );
};

// ── Color ────────────────────────────────────────────────────────────────────
function parseColor(doc, str) {
  const ctx = parseColor.ctx || (parseColor.ctx = doc.createElement('canvas').getContext('2d'));
  ctx.fillStyle = '#010203'; ctx.fillStyle = str; const a = ctx.fillStyle;
  ctx.fillStyle = '#040506'; ctx.fillStyle = str; const b = ctx.fillStyle;
  if (a !== b) return null; // an invalid value leaves the sentinel in place
  if (a.startsWith('#')) return { r: parseInt(a.slice(1, 3), 16), g: parseInt(a.slice(3, 5), 16), b: parseInt(a.slice(5, 7), 16), a: 1 };
  const [r, g, bl, al = 1] = a.replace(/^rgba?\(|\)$/g, '').split(',').map(Number);
  return { r, g, b: bl, a: al };
}
const toHex2 = (n) => Math.round(n).toString(16).padStart(2, '0');
const rgbHex = ({ r, g, b, a }) => `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${a < 1 ? toHex2(a * 255) : ''}`;
function rgbToHsl({ r, g, b }) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) / 6 : max === g ? ((b - r) / d + 2) / 6 : ((r - g) / d + 4) / 6;
  }
  return { h: Math.round(h * 360), s: Math.round(s * 100), l: Math.round(l * 100) };
}
const luminance = ({ r, g, b }) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const contrast = (c1, c2) => { const a = luminance(c1), b = luminance(c2); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
const mix = (c, t, w) => ({ r: c.r + (t.r - c.r) * w, g: c.g + (t.g - c.g) * w, b: c.b + (t.b - c.b) * w, a: 1 });
const ColorTool = () => {
  const doc = useContext(DocCtx);
  const [text, setText] = useState('#5e9bff');
  const [last, setLast] = useState(() => parseColor(doc, '#5e9bff'));
  const parsed = useMemo(() => parseColor(doc, text.trim()), [text]);
  useEffect(() => { if (parsed) setLast(parsed); }, [parsed]);
  const c = parsed || last;
  const hsl = rgbToHsl(c);
  const solid = { ...c, a: 1 };
  const W = { r: 255, g: 255, b: 255 }, K = { r: 0, g: 0, b: 0 };
  const level = (r) => (r >= 7 ? 'AAA' : r >= 4.5 ? 'AA' : r >= 3 ? 'AA large' : 'Fails');
  const rows = [
    ['HEX', rgbHex(c)],
    ['RGB', c.a < 1 ? `rgba(${c.r}, ${c.g}, ${c.b}, ${+c.a.toFixed(2)})` : `rgb(${c.r}, ${c.g}, ${c.b})`],
    ['HSL', c.a < 1 ? `hsla(${hsl.h}, ${hsl.s}%, ${hsl.l}%, ${+c.a.toFixed(2)})` : `hsl(${hsl.h}, ${hsl.s}%, ${hsl.l}%)`],
  ];
  const steps = [0.8, 0.6, 0.4, 0.2, 0, -0.2, -0.4, -0.6, -0.8].map((w) => rgbHex(w > 0 ? mix(solid, W, w) : w < 0 ? mix(solid, K, -w) : solid));
  return (
    <div className="du-tool">
      <div className="du-color-top">
        <label className="du-swatch" title="Pick a color" style={{ '--c': rgbHex(c) }}>
          <input type="color" value={rgbHex(solid).slice(0, 7)} onChange={(e) => setText(e.target.value)} aria-label="Pick a color" />
        </label>
        <div className="du-color-side">
          <label className="du-field">
            <Icon name="palette" />
            <input className="mono" value={text} onChange={(e) => setText(e.target.value)} placeholder="#5e9bff, rgb(94 155 255), hsl(…), tomato" aria-label="Color" spellCheck={false} />
            {!parsed && <Badge kind="err">Not a color</Badge>}
          </label>
          <div className="du-contrast">
            {[['On white', W, '#fff', '#000'], ['On black', K, '#000', '#fff']].map(([label, bg, bgc]) => {
              const r = contrast(solid, bg);
              return (
                <div key={label} className="du-contrast-card" style={{ background: bgc }}>
                  <span style={{ color: rgbHex(solid) }}>Aa</span>
                  <div><b>{r.toFixed(2)} : 1</b><small>{label} · {level(r)}</small></div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <Pane title="Formats" grow={false}><KV rows={rows} /></Pane>
      <Pane title="Tints and Shades" grow={false}>
        <div className="du-steps">
          {steps.map((h, i) => <button key={i} type="button" className={cls('du-step', i === 4 && 'base')} style={{ background: h }} title={h} aria-label={`Use ${h}`} onClick={() => setText(h)} />)}
        </div>
      </Pane>
    </div>
  );
};

// ── Image lightbox ───────────────────────────────────────────────────────────
const Lightbox = ({ src, onClose }) => {
  const doc = useContext(DocCtx);
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom((z) => Math.min(z + 0.25, 5)); }
      else if (e.key === '-') { e.preventDefault(); setZoom((z) => Math.max(z - 0.25, 0.25)); }
      else if (e.key === '0') setZoom(1);
    };
    const onWheel = (e) => { e.preventDefault(); setZoom((z) => Math.max(0.25, Math.min(5, z + (e.deltaY > 0 ? -0.15 : 0.15)))); };
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('wheel', onWheel, { passive: false });
    return () => { doc.removeEventListener('keydown', onKey); doc.removeEventListener('wheel', onWheel); };
  }, [onClose]);
  return <>
    <div className="du-lightbox" onClick={onClose}>
      <img src={src} style={{ transform: `scale(${zoom})` }} onClick={(e) => e.stopPropagation()} alt="" />
    </div>
    <div className="du-lb-controls">
      <IconBtn icon="remove" title="Zoom out (-)" onClick={() => setZoom((z) => Math.max(z - 0.25, 0.25))} />
      <span className="du-lb-zoom">{Math.round(zoom * 100)}%</span>
      <IconBtn icon="add" title="Zoom in (+)" onClick={() => setZoom((z) => Math.min(z + 0.25, 5))} />
      <IconBtn icon="fit_screen" title="Actual size (0)" onClick={() => setZoom(1)} />
      <IconBtn icon="close" title="Close (Esc)" onClick={onClose} />
    </div>
  </>;
};
const PreviewImg = ({ src }) => {
  const [open, setOpen] = useState(false);
  return <>
    <img className="du-preview-img" src={src} onClick={() => setOpen(true)} alt="" title="Click to zoom" />
    {open && <Lightbox src={src} onClose={() => setOpen(false)} />}
  </>;
};

// ── Resize image ─────────────────────────────────────────────────────────────
const ResizeTool = () => {
  const doc = useContext(DocCtx);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState('');
  const [orig, setOrig] = useState({ w: 0, h: 0 });
  const [mode, setMode] = useState('percent');
  const [pct, setPct] = useState(50);
  const [w, setW] = useState(0);
  const [h, setH] = useState(0);
  const [lock, setLock] = useState(true);
  const [result, setResult] = useState('');
  const [resultSize, setResultSize] = useState(null);
  const imgRef = useRef(null);
  const loadFile = (files) => {
    const f = files[0];
    if (!f || !f.type.startsWith('image/')) return;
    setFile(f); setResult(''); setResultSize(null);
    const url = URL.createObjectURL(f);
    setPreview((old) => { if (old) URL.revokeObjectURL(old); return url; });
    const img = new Image();
    img.onload = () => { imgRef.current = img; setOrig({ w: img.width, h: img.height }); setW(img.width); setH(img.height); };
    img.src = url;
  };
  const tw = mode === 'percent' ? Math.round((orig.w * pct) / 100) : w;
  const th = mode === 'percent' ? Math.round((orig.h * pct) / 100) : h;
  useEffect(() => {
    if (!file || !imgRef.current || tw < 1 || th < 1) return;
    const t = setTimeout(() => {
      const cv = doc.createElement('canvas'); cv.width = tw; cv.height = th;
      const ctx = cv.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(imgRef.current, 0, 0, tw, th);
      cv.toBlob((blob) => {
        if (!blob) return;
        setResult((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(blob); });
        setResultSize({ w: tw, h: th, bytes: blob.size });
      }, file.type || 'image/png', 0.92);
    }, 200);
    return () => clearTimeout(t);
  }, [file, tw, th, orig]);
  const setWidth = (v) => { setW(v); if (lock && orig.w) setH(Math.round((v * orig.h) / orig.w)); };
  const setHeight = (v) => { setH(v); if (lock && orig.h) setW(Math.round((v * orig.w) / orig.h)); };
  const save = () => { const a = doc.createElement('a'); a.href = result; a.download = 'resized_' + (file?.name || 'image.png'); doc.body.appendChild(a); a.click(); a.remove(); };
  return (
    <div className="du-tool">
      <DropZone accept="image/*" onFiles={loadFile} label={file ? 'Drop another image, or click to browse' : 'Drop an image or click to browse'} hint="PNG, JPEG, WebP, GIF…" />
      {preview && <>
        <div className="du-bar">
          <Seg value={mode} onChange={setMode} options={[['percent', 'By Percent'], ['pixels', 'By Pixels']]} label="Resize by" />
          {mode === 'percent'
            ? <label className="du-num">Scale<input type="number" min="1" max="500" value={pct} onChange={(e) => setPct(Math.max(1, +e.target.value || 1))} /><span>%</span></label>
            : <>
              <label className="du-num">Width<input type="number" min="1" value={w} onChange={(e) => setWidth(Math.max(1, +e.target.value || 1))} /></label>
              <IconBtn icon={lock ? 'link' : 'link_off'} title={lock ? 'Keep the aspect ratio (on)' : 'Keep the aspect ratio (off)'} onClick={() => setLock(!lock)} />
              <label className="du-num">Height<input type="number" min="1" value={h} onChange={(e) => setHeight(Math.max(1, +e.target.value || 1))} /></label>
            </>}
          <span className="du-spacer" />
          <Btn kind="primary" icon="download" disabled={!result} onClick={save}>Download</Btn>
        </div>
        <div className="du-split h">
          <Pane title={`Original · ${orig.w} × ${orig.h}`} badge={<Badge>{fmtBytes(file.size)}</Badge>}>
            <div className="du-img-box"><PreviewImg src={preview} /></div>
          </Pane>
          <Pane title={`Resized · ${tw} × ${th}`} badge={resultSize ? <Badge kind={resultSize.bytes <= file.size ? 'ok' : 'warn'}>{fmtBytes(resultSize.bytes)}</Badge> : null}>
            <div className="du-img-box">{result ? <PreviewImg src={result} /> : <span className="du-dim">Generating…</span>}</div>
          </Pane>
        </div>
      </>}
    </div>
  );
};

// ── Image → PDF ──────────────────────────────────────────────────────────────
const FileList = ({ files, thumbs, onMove, onRemove, icon }) => (
  <div className="du-files">
    {files.map((f, i) => (
      <div className="du-file-item" key={f.name + i}>
        {thumbs ? <img className="du-thumb" src={thumbs[i]} alt="" /> : <Icon name={icon} />}
        <span className="du-file-name">{f.name}</span>
        <span className="du-dim">{fmtBytes(f.size)}</span>
        <IconBtn icon="arrow_upward" title="Move up" disabled={i === 0} onClick={() => onMove(i, -1)} />
        <IconBtn icon="arrow_downward" title="Move down" disabled={i === files.length - 1} onClick={() => onMove(i, 1)} />
        <IconBtn icon="close" title="Remove" onClick={() => onRemove(i)} />
      </div>
    ))}
  </div>
);
const moveIn = (arr, i, d) => { const a = [...arr], j = i + d; if (j < 0 || j >= a.length) return a; [a[i], a[j]] = [a[j], a[i]]; return a; };
const Img2PdfTool = () => {
  const [files, setFiles] = useState([]);
  const [previews, setPreviews] = useState([]);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const addFiles = (more) => {
    const imgs = more.filter((f) => f.type.startsWith('image/'));
    setFiles((p) => [...p, ...imgs]);
    setPreviews((p) => [...p, ...imgs.map((f) => URL.createObjectURL(f))]);
  };
  const removeFile = (i) => { URL.revokeObjectURL(previews[i]); setFiles((p) => p.filter((_, j) => j !== i)); setPreviews((p) => p.filter((_, j) => j !== i)); };
  const move = (i, d) => { setFiles((p) => moveIn(p, i, d)); setPreviews((p) => moveIn(p, i, d)); };
  const convert = async () => {
    if (!files.length) return;
    setBusy(true);
    try {
      setStatus('Loading jsPDF…');
      await loadScript('https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js', 'sha384-en/ztfPSRkGfME4KIm05joYXynqzUgbsG5nMrj/xEFAHXkeZfO3yMK8QQ+mP7p1/');
      const jsPDF = (window.jspdf || window.top.jspdf || {}).jsPDF;
      if (!jsPDF) { setStatus("Couldn't load jsPDF."); return; }
      setStatus('Generating PDF…');
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'px', format: 'a4' });
      const pageW = pdf.internal.pageSize.getWidth(), pageH = pdf.internal.pageSize.getHeight(), padding = 20;
      for (let i = 0; i < files.length; i++) {
        if (i > 0) pdf.addPage();
        setStatus(`Processing image ${i + 1} of ${files.length}…`);
        const dataUrl = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(files[i]); });
        const img = await new Promise((ok) => { const im = new Image(); im.onload = () => ok(im); im.src = dataUrl; });
        const scale = Math.min((pageW - padding * 2) / img.width, (pageH - padding * 2) / img.height, 1);
        const iw = img.width * scale, ih = img.height * scale;
        pdf.addImage(dataUrl, 'JPEG', (pageW - iw) / 2, (pageH - ih) / 2, iw, ih);
      }
      const blob = pdf.output('blob');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'images.pdf'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setStatus(`Done — ${files.length} image(s), ${(blob.size / 1024).toFixed(0)} KB`);
    } catch (e) { setStatus(`Couldn't make the PDF: ${e.message || e}`); }
    finally { setBusy(false); }
  };
  return (
    <div className="du-tool">
      <DropZone accept="image/*" multiple onFiles={addFiles} label="Drop images or click to browse" hint="Each image gets its own A4 page, in this order." />
      {files.length > 0 && (
        <Pane title="Pages" grow={false} badge={<Badge>{files.length}</Badge>} foot={status || null}
          actions={<>
            <Btn onClick={() => { previews.forEach((u) => URL.revokeObjectURL(u)); setFiles([]); setPreviews([]); setStatus(''); }}>Clear All</Btn>
            <Btn kind="primary" disabled={busy} onClick={convert}>Convert to PDF</Btn>
          </>}>
          <FileList files={files} thumbs={previews} onMove={move} onRemove={removeFile} />
        </Pane>
      )}
    </div>
  );
};

// ── Join PDFs ────────────────────────────────────────────────────────────────
const JoinPdfTool = () => {
  const [files, setFiles] = useState([]);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const addFiles = (more) => setFiles((p) => [...p, ...more.filter((f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'))]);
  const merge = async () => {
    if (files.length < 2) { setStatus('Add at least two PDFs.'); return; }
    setBusy(true);
    try {
      setStatus('Loading pdf-lib…');
      await loadScript('https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js', 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI');
      const libWin = window.PDFLib ? window : window.top;
      const PDFDocument = (libWin.PDFLib || {}).PDFDocument;
      if (!PDFDocument) { setStatus("Couldn't load pdf-lib."); return; }
      setStatus('Merging…');
      const merged = await PDFDocument.create();
      for (let i = 0; i < files.length; i++) {
        setStatus(`Processing ${i + 1} of ${files.length}: ${files[i].name}`);
        // the File (and so its ArrayBuffer) belongs to this window's realm, pdf-lib to the
        // document it was loaded into: hand it bytes from pdf-lib's own realm (its instanceof check)
        const buf = new libWin.Uint8Array(await files[i].arrayBuffer());
        try {
          const src = await PDFDocument.load(buf);
          const pages = await merged.copyPages(src, src.getPageIndices());
          pages.forEach((p) => merged.addPage(p));
        } catch (e) { setStatus(`Couldn't read ${files[i].name}: ${e.message}`); return; }
      }
      const out = await merged.save();
      const blob = new Blob([out], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'merged.pdf'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setStatus(`Done — ${merged.getPageCount()} pages, ${(blob.size / 1024).toFixed(0)} KB`);
    } finally { setBusy(false); }
  };
  return (
    <div className="du-tool">
      <DropZone accept=".pdf,application/pdf" multiple onFiles={addFiles} label="Drop PDFs or click to browse" hint="They're joined in the order below." />
      {files.length > 0 && (
        <Pane title="Documents" grow={false} badge={<Badge>{files.length}</Badge>} foot={status || null}
          actions={<>
            <Btn onClick={() => { setFiles([]); setStatus(''); }}>Clear All</Btn>
            <Btn kind="primary" disabled={busy || files.length < 2} onClick={merge}>Merge PDFs</Btn>
          </>}>
          <FileList files={files} icon="picture_as_pdf" onMove={(i, d) => setFiles((p) => moveIn(p, i, d))} onRemove={(i) => setFiles((p) => p.filter((_, j) => j !== i))} />
        </Pane>
      )}
    </div>
  );
};

// ── Diff ─────────────────────────────────────────────────────────────────────
// The comparison is diff.js (Myers' line diff, word changes, unified patches), loaded once from this app's folder.
let diffLib = null;
const diffEngine = () => diffLib || (diffLib = platform.host.execString(platform.host.getFS().readFileSync(`${APP_DIR}/diff.js`, 'utf8'), `/(sw)${APP_DIR}/diff.js`, platform));
const DIFF_FILE_MAX = 5e6;
const DIFF_CONTEXT = 3;        // unchanged lines kept around a change when only changes are shown
const DIFF_ROW_PAGE = 3000;    // rows drawn at a time
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
/** A vfs text file for the Diff tool: { text, name, path }. Async, so a file in Object Storage loads first. */
async function readTextFile(path) {
  const fsys = platform.host.getFS();
  const st = await new Promise((ok, no) => fsys.stat(path, (e, s) => (e ? no(e) : ok(s))));
  if (!st.isFile()) throw new Error(`${baseName(path)} is a folder.`);
  if (st.size > DIFF_FILE_MAX) throw new Error(`${baseName(path)} is ${fmtBytes(st.size)}: Diff compares files up to 5 MB.`);
  const text = await new Promise((ok, no) => fsys.readFile(path, 'utf8', (e, d) => (e ? no(e) : ok(d))));
  if (text.includes('\u0000')) throw new Error(`${baseName(path)} looks like a binary file.`);
  return { text, name: baseName(path), path };
}
const DIFF_SAMPLE_A = `function greet(name) {
  const message = "Hello, " + name + "!";
  console.log(message);
  return message;
}

const users = ["Ada", "Linus", "Grace"];
users.forEach(greet);
`;
const DIFF_SAMPLE_B = `function greet(name, greeting = "Hello") {
  const message = \`\${greeting}, \${name}!\`;
  console.log(message);
  return message;
}

const users = ["Ada", "Linus", "Grace", "Margaret"];
for (const user of users) greet(user, "Hi");
`;
/** A line's text, with the words that changed marked. */
const DiffCode = ({ text, parts }) => (parts ? parts.map(([t, changed], k) => (changed ? <mark key={k}>{t}</mark> : t)) : text);

const DiffTool = ({ init }) => {
  const notify = useContext(ToastCtx);
  const doc = useContext(DocCtx);
  const scrollRef = useRef(null);
  const rootRef = useRef(null);
  const [left, setLeft] = useState({ text: '', name: '', path: '' });
  const [right, setRight] = useState({ text: '', name: '', path: '' });
  const [view, setView] = useState('split');
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [onlyChanges, setOnlyChanges] = useState(true);
  const [showInputs, setShowInputs] = useState(true);
  const [unfolded, setUnfolded] = useState(() => new Set());
  const [limit, setLimit] = useState(DIFF_ROW_PAGE);
  const [current, setCurrent] = useState(-1);
  const a = useDebounced(left.text, 200), b = useDebounced(right.text, 200);
  const res = useMemo(() => {
    if (!a && !b) return null;
    try { return diffEngine().compare(a, b, { ignoreWhitespace: ignoreWs, ignoreCase }); } catch (e) { console.warn('[dev-utils] diff:', e); return { error: String(e.message || e) }; }
  }, [a, b, ignoreWs, ignoreCase]);
  useEffect(() => { setUnfolded(new Set()); setLimit(DIFF_ROW_PAGE); setCurrent(-1); }, [res, view]);
  const rows = useMemo(() => (!res || res.error ? [] : view === 'split' ? res.rows : diffEngine().unifiedRows(res.rows)), [res, view]);
  // Where each change starts (row indexes), for Previous / Next.
  const starts = useMemo(() => rows.reduce((acc, r, i) => { if (r.kind !== 'same' && (i === 0 || rows[i - 1].kind === 'same')) acc.push(i); return acc; }, []), [rows]);
  // What's drawn: rows, with long unchanged runs folded into "N unchanged lines" (unless opened).
  const items = useMemo(() => {
    const out = [];
    let i = 0;
    while (i < rows.length) {
      if (rows[i].kind !== 'same') { out.push(i++); continue; }
      let e = i;
      while (e < rows.length && rows[e].kind === 'same') e++;
      const keepStart = i === 0 ? 0 : DIFF_CONTEXT, keepEnd = e === rows.length ? 0 : DIFF_CONTEXT;
      if (onlyChanges && e - i > keepStart + keepEnd + 2 && !unfolded.has(i)) {
        for (let k = i; k < i + keepStart; k++) out.push(k);
        out.push({ fold: i, from: i + keepStart, count: e - i - keepStart - keepEnd });
        for (let k = e - keepEnd; k < e; k++) out.push(k);
      } else for (let k = i; k < e; k++) out.push(k);
      i = e;
    }
    return out;
  }, [rows, onlyChanges, unfolded]);
  const patchText = useMemo(() => (res && !res.error ? diffEngine().patch(res, left.name || 'original', right.name || 'changed') : ''), [res, left.name, right.name]);
  const digits = String(Math.max(res && res.linesA ? res.linesA.length : 0, res && res.linesB ? res.linesB.length : 0, 9)).length;

  const open = async (side) => {
    let p;
    try { p = await platform.host.showFileDialog({ mode: 'open', title: side === 'a' ? 'Open the Original' : 'Open the Changed File', anchor: rootRef.current || undefined, confirmLabel: 'Compare' }); } catch (_) { p = null; }
    if (!p) return false;
    try { const f = await readTextFile(p); (side === 'a' ? setLeft : setRight)(f); return true; } catch (e) { notify(String(e.message || e)); return false; }
  };
  // Opened with files (Files › Compare with…): the original, then a pick of the other unless it came too.
  useEffect(() => {
    if (!init || !init.a) return;
    (async () => {
      try { setLeft(await readTextFile(init.a)); } catch (e) { notify(String(e.message || e)); return; }
      if (init.b) { try { setRight(await readTextFile(init.b)); } catch (e) { notify(String(e.message || e)); } }
      else await open('b');
    })();
  }, []);
  // Previous / Next change, round the ends.
  const go = (delta) => {
    if (!starts.length) return;
    let k = -1;
    if (delta > 0) k = starts.findIndex((s) => s > current);
    else for (let j = starts.length - 1; j >= 0 && k < 0; j--) if (starts[j] < current) k = j;
    if (k < 0) k = delta > 0 ? 0 : starts.length - 1;
    const row = starts[k];
    setCurrent(row);
    const at = items.indexOf(row);
    if (at >= limit) setLimit(at + 200);
    setTimeout(() => scrollRef.current?.querySelector(`[data-row="${row}"]`)?.scrollIntoView({ block: 'center' }), 0);
  };
  const swap = () => { const l = left; setLeft(right); setRight(l); };
  const changeNo = current >= 0 ? starts.indexOf(current) + 1 : 0;

  const side = (which) => {
    const f = which === 'a' ? left : right, set = which === 'a' ? setLeft : setRight;
    return (
      <Pane title={which === 'a' ? 'Original' : 'Changed'}
        badge={f.name ? <span className="dd-file" title={f.path}><Icon name="description" />{f.name}</span> : null}
        actions={<>
          <IconBtn icon="folder_open" title="Open a file…" data-action={`open-${which}`} onClick={() => open(which)} />
          <IconBtn icon="backspace" title="Clear" disabled={!f.text} onClick={() => set({ text: '', name: '', path: '' })} />
        </>}>
        <CodeEditor value={f.text} onChange={(text) => set((x) => ({ ...x, text }))} lineNumbers wrap={false} label={which === 'a' ? 'Original text' : 'Changed text'}
          placeholder={which === 'a' ? 'Paste the original text, or open a file' : 'Paste the changed text, or open a file'} />
      </Pane>
    );
  };

  const drawn = items.slice(0, limit);
  const rowEl = (i) => {
    const r = rows[i];
    const cur = i === current ? ' current' : '';
    if (view === 'split') {
      return (
        <div key={i} className={`dd-row ${r.kind}${cur}`} data-row={i}>
          <span className="dd-num">{r.a >= 0 ? r.a + 1 : ''}</span>
          <span className={cls('dd-code', r.a < 0 ? 'empty' : r.kind !== 'same' && 'del')}>{r.a >= 0 && <DiffCode text={res.linesA[r.a]} parts={r.partsA} />}</span>
          <span className="dd-num b">{r.b >= 0 ? r.b + 1 : ''}</span>
          <span className={cls('dd-code', r.b < 0 ? 'empty' : r.kind !== 'same' && 'add')}>{r.b >= 0 && <DiffCode text={res.linesB[r.b]} parts={r.partsB} />}</span>
        </div>
      );
    }
    return (
      <div key={i} className={`dd-row u ${r.kind}${cur}`} data-row={i}>
        <span className="dd-num">{r.a >= 0 ? r.a + 1 : ''}</span>
        <span className="dd-num">{r.b >= 0 ? r.b + 1 : ''}</span>
        <span className="dd-sign">{r.kind === 'del' ? '−' : r.kind === 'add' ? '+' : ''}</span>
        <span className={cls('dd-code', r.kind === 'del' && 'del', r.kind === 'add' && 'add')}><DiffCode text={r.a >= 0 ? res.linesA[r.a] : res.linesB[r.b]} parts={r.parts} /></span>
      </div>
    );
  };
  const st = res && res.stats;
  const badge = !res || res.error ? null : st.identical ? <Badge kind="ok">Same</Badge>
    : <span className="dd-stat" data-status="diff-stats"><b className="add">+{st.added}</b><b className="del">−{st.removed}</b></span>;
  const ignored = [ignoreWs && 'whitespace', ignoreCase && 'case'].filter(Boolean).join(' and ');
  const foot = !res ? 'Paste or open two texts. They are compared as you type.'
    : res.error ? <span className="du-err-text">{res.error}</span>
    : <>
      {st.identical ? `The texts are the same${ignored ? ` (ignoring ${ignored})` : ''}.` : `${plural(st.changes, 'change')} · ${plural(st.added, 'line')} added · ${plural(st.removed, 'line')} removed`}
      {` · ${plural(res.linesA.length, 'line')} → ${plural(res.linesB.length, 'line')}`}
      {res.eol.differs && ` · ${res.eol.a ? 'The changed text' : 'The original'} has no line break at the end`}
      {res.approx && <span className="du-err-text"> · Too many differences to line up: the middle is shown as replaced.</span>}
    </>;

  return (
    <div className="du-tool" ref={rootRef}>
      <div className="du-bar">
        <Seg value={view} onChange={setView} options={[['split', 'Side by Side'], ['unified', 'Unified']]} label="View" />
        <Toggle checked={ignoreWs} onChange={setIgnoreWs}>Ignore whitespace</Toggle>
        <Toggle checked={ignoreCase} onChange={setIgnoreCase}>Ignore case</Toggle>
        <Toggle checked={onlyChanges} onChange={setOnlyChanges}>Only changes</Toggle>
        <span className="du-spacer" />
        {!left.text && !right.text && <Btn icon="auto_awesome" onClick={() => { setLeft({ text: DIFF_SAMPLE_A, name: '', path: '' }); setRight({ text: DIFF_SAMPLE_B, name: '', path: '' }); }}>Try a Sample</Btn>}
        <IconBtn icon="swap_horiz" title="Swap sides" data-action="swap" disabled={!left.text && !right.text} onClick={swap} />
        <Btn icon={showInputs ? 'unfold_less' : 'edit'} data-action="toggle-inputs" onClick={() => setShowInputs((v) => !v)}>{showInputs ? 'Hide Texts' : 'Edit Texts'}</Btn>
      </div>
      {showInputs && <div className="du-split h dd-inputs">{side('a')}{side('b')}</div>}
      <Pane title="Differences" className="dd-result" badge={badge} foot={foot}
        actions={<>
          {starts.length > 0 && <span className="dd-pos">{changeNo ? `${changeNo} of ${starts.length}` : plural(starts.length, 'change')}</span>}
          <IconBtn icon="keyboard_arrow_up" title="Previous change" data-action="prev-change" disabled={!starts.length} onClick={() => go(-1)} />
          <IconBtn icon="keyboard_arrow_down" title="Next change" data-action="next-change" disabled={!starts.length} onClick={() => go(1)} />
          <IconBtn icon="download" title="Download as a .patch" disabled={!patchText} onClick={() => download(doc, new Blob([patchText], { type: 'text/x-diff' }), `${(right.name || 'changes').replace(/\.[^.]*$/, '')}.patch`)} />
          <CopyBtn text={patchText} title="Copy as a unified diff" />
        </>}>
        <div className={cls('dd-scroll', view === 'unified' && 'u')} ref={scrollRef} style={{ '--dd-num': `${digits + 2}ch` }} data-role="diff">
          {!res && <div className="dd-empty"><Icon name="difference" size={34} /><b>Compare two texts</b><span>Paste them above, or open files from this computer's folders.</span></div>}
          {res && !res.error && st.identical && onlyChanges && <div className="dd-empty"><Icon name="check_circle" size={34} /><b>No differences</b><span>Turn off Only changes to see the text.</span></div>}
          {res && !res.error && !(st.identical && onlyChanges) && drawn.map((it) => (typeof it === 'number' ? rowEl(it)
            : <button key={`f${it.fold}`} type="button" className="dd-fold" data-action="unfold" onClick={() => setUnfolded((s) => new Set(s).add(it.fold))}><Icon name="unfold_more" />{plural(it.count, 'unchanged line')}</button>))}
          {items.length > limit && <button type="button" className="dd-fold" onClick={() => setLimit((l) => l + DIFF_ROW_PAGE)}><Icon name="expand_more" />Show {plural(Math.min(DIFF_ROW_PAGE, items.length - limit), 'more row')}</button>}
        </div>
      </Pane>
    </div>
  );
};

// ── App ──────────────────────────────────────────────────────────────────────
const TOOLS = [
  { id: 'json', name: 'JSON', icon: 'data_object', group: 'Text', hue: 210, desc: 'Check, format, minify and sort JSON.', C: JsonTool },
  { id: 'diff', name: 'Diff', icon: 'difference', group: 'Text', hue: 25, desc: 'Compare two texts or files line by line, with the words that changed.', C: DiffTool },
  { id: 'base64', name: 'Base64', icon: 'code', group: 'Text', hue: 265, desc: 'Encode text or a file as Base64, or decode it back.', C: Base64Tool },
  { id: 'url', name: 'URL Encode', icon: 'link', group: 'Text', hue: 190, desc: "Percent-encode or decode text, and see a URL's parts.", C: UrlTool },
  { id: 'jwt', name: 'JWT Decode', icon: 'token', group: 'Text', hue: 320, desc: "Read a JSON Web Token's header, payload and dates.", C: JwtTool },
  { id: 'hash', name: 'Hash', icon: 'fingerprint', group: 'Text', hue: 150, desc: 'SHA-1, SHA-256, SHA-384 and SHA-512 of text or a file.', C: HashTool },
  { id: 'uuid', name: 'UUID', icon: 'key', group: 'Generate & Convert', hue: 35, desc: 'Random version 4 UUIDs.', C: UuidTool },
  { id: 'timestamp', name: 'Timestamp', icon: 'schedule', group: 'Generate & Convert', hue: 0, desc: 'Convert between Unix time and dates, in your time zone and UTC.', C: TimestampTool },
  { id: 'color', name: 'Color', icon: 'palette', group: 'Generate & Convert', hue: 290, desc: 'Convert colors between HEX, RGB and HSL, and check their contrast.', C: ColorTool },
  { id: 'resize', name: 'Resize Image', icon: 'photo_size_select_large', group: 'Files', hue: 170, desc: 'Scale an image by percent or to a size, then download it.', C: ResizeTool },
  { id: 'img2pdf', name: 'Image → PDF', icon: 'picture_as_pdf', group: 'Files', hue: 5, desc: 'Put images on A4 pages of one PDF.', C: Img2PdfTool },
  { id: 'joinpdf', name: 'Join PDFs', icon: 'merge', group: 'Files', hue: 225, desc: 'Merge PDFs into one, in the order you choose.', C: JoinPdfTool },
];
let lastTool = 'json';

const App = ({ doc, initial }) => {
  if (initial) lastTool = initial.tool;
  const [active, setActive] = useState(lastTool);
  const [visited, setVisited] = useState(() => [lastTool]);
  const [query, setQuery] = useState('');
  // The message stays while the toast fades out, so the pill doesn't shrink as it goes.
  const [toast, setToast] = useState({ m: '', show: false });
  const toastTimer = useRef(0);
  const notify = (m) => { setToast({ m, show: true }); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast((t) => ({ ...t, show: false })), 1600); };
  const open = (id) => { lastTool = id; setActive(id); setVisited((v) => (v.includes(id) ? v : [...v, id])); };
  const q = query.trim().toLowerCase();
  const shown = TOOLS.filter((t) => !q || t.name.toLowerCase().includes(q) || t.desc.toLowerCase().includes(q));
  const groups = [...new Set(shown.map((t) => t.group))];
  const tool = TOOLS.find((t) => t.id === active);
  return (
    <DocCtx.Provider value={doc}>
      <ToastCtx.Provider value={notify}>
        <div className="du-root">
          <nav className="du-sidebar" aria-label="Tools">
            <label className="du-search">
              <Icon name="search" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search tools" aria-label="Search tools" spellCheck={false}
                onKeyDown={(e) => { if (e.key === 'Enter' && shown[0]) open(shown[0].id); if (e.key === 'Escape') setQuery(''); }} />
            </label>
            <div className="du-nav-list">
              {groups.map((g) => (
                <div key={g} className="du-nav-group">
                  <div className="du-sidebar-label">{g}</div>
                  {shown.filter((t) => t.group === g).map((t) => (
                    <button key={t.id} type="button" className={cls('du-nav', active === t.id && 'active')} aria-current={active === t.id ? 'page' : undefined} onClick={() => open(t.id)}>
                      <Icon name={t.icon} />{t.name}
                    </button>
                  ))}
                </div>
              ))}
              {!shown.length && <div className="du-empty-line">No tool matches.</div>}
            </div>
          </nav>
          <main className="du-main">
            <header className="du-header">
              <span className="du-tile" style={{ '--hue': tool.hue }}><Icon name={tool.icon} /></span>
              <div><h1>{tool.name}</h1><p>{tool.desc}</p></div>
            </header>
            {TOOLS.filter((t) => visited.includes(t.id)).map((t) => (
              <div key={t.id} className="du-body" hidden={t.id !== active}><t.C init={initial && initial.tool === t.id ? initial : null} /></div>
            ))}
          </main>
          <div className={cls('du-toast', toast.show && 'show')} role="status" aria-live="polite">{toast.m}</div>
        </div>
      </ToastCtx.Provider>
    </DocCtx.Provider>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the same --vs-* tokens as Settings, Files and Notebook). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.09);
  --vs-sidebar: rgba(255, 255, 255, 0.045);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-strong: rgba(255, 255, 255, 0.94);
  --vs-on-strong: #1c1c1e;
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.82);
  --vs-dialog-bg: rgba(54, 54, 60, 0.88);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --accent-soft: rgba(10, 132, 255, 0.22);
  --green: #30d158;
  --amber: #ffd60a;
  --red: #ff6961;
  --option-bg: #2c2c2e;
  --option-text: #ffffff;
  --jwt-header: #ff7b8a; --jwt-payload: #d59bff; --jwt-sig: #5fd8e6;
  /* Syntax colours (Xcode-like, as in Notepad and Notebook) */
  --hl-keyword: #ff8ac0; --hl-string: #ff9a8a; --hl-number: #f0e08a; --hl-comment: #b4bec8;
  --hl-type: #8fe6ff; --hl-function: #8ef0d4; --hl-property: #c6f5ea; --hl-tag: #ff8ac0;
  --hl-selection: rgba(255, 255, 255, 0.22); --hl-match: rgba(255, 255, 255, 0.2);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.56);
  --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.055);
  --vs-stroke: rgba(0, 0, 0, 0.07);
  --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-sidebar: rgba(255, 255, 255, 0.28);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-strong: #1c1c1e;
  --vs-on-strong: #ffffff;
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.88);
  --vs-dialog-bg: rgba(246, 246, 249, 0.92);
  --accent: #007aff;
  --accent-soft: rgba(0, 122, 255, 0.15);
  --green: #248a3d;
  --amber: #b25000;
  --red: #d70015;
  --option-bg: #ffffff;
  --option-text: #1c1c1e;
  --jwt-header: #d70015; --jwt-payload: #8944ab; --jwt-sig: #0071a4;
  --hl-keyword: #ad3da4; --hl-string: #c41a16; --hl-number: #1c00cf; --hl-comment: #707f8c;
  --hl-type: #0b4f79; --hl-function: #326d74; --hl-property: #3e6d74; --hl-tag: #ad3da4;
  --hl-selection: rgba(10, 100, 214, 0.18); --hl-match: rgba(10, 100, 214, 0.16);
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
[hidden] { display: none !important; }
button, input, select, textarea { font-family: inherit; font-size: 13px; color: inherit; }
option { background: var(--option-bg); color: var(--option-text); }
input[type=checkbox], input[type=range] { accent-color: var(--accent); }
.mono { font-family: var(--mono); font-size: 12.5px; }
@font-face {
  font-family: 'Material Symbols Outlined';
  font-style: normal;
  font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none;
  width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}

.du-root { display: flex; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }

/* Sidebar */
.du-sidebar { width: 208px; flex-shrink: 0; display: flex; flex-direction: column; gap: 8px; padding: 14px 10px 10px; background: var(--vs-sidebar); border-right: 1px solid var(--vs-separator); }
.du-search, .du-field, .du-compare {
  display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border-radius: 999px;
  background: var(--vs-recessed); color: var(--vs-text-3);
}
.du-search .ms, .du-field .ms, .du-compare .ms { font-size: 16px; }
.du-search input, .du-field input, .du-compare input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; outline: 0; background: transparent; color: var(--vs-text); font-size: 12.5px; }
.du-search input::placeholder, .du-field input::placeholder, .du-compare input::placeholder { color: var(--vs-text-3); }
.du-search:focus-within, .du-field:focus-within, .du-compare:focus-within { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.du-nav-list { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.du-nav-group { display: flex; flex-direction: column; gap: 1px; }
.du-sidebar-label { padding: 8px 10px 4px; color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }
.du-nav {
  display: flex; align-items: center; gap: 10px; width: 100%; height: 32px; padding: 0 10px; border: 0; border-radius: 10px;
  background: transparent; color: var(--vs-text); font-size: 13px; text-align: left; cursor: pointer;
  transition: background 0.15s var(--vs-ease);
}
.du-nav .ms { color: var(--vs-text-2); }
.du-nav:hover { background: var(--vs-fill); }
.du-nav.active { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-weight: 500; }
.du-nav.active .ms { color: var(--accent); font-variation-settings: 'FILL' 1, 'wght' 400; }
.du-nav:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Main */
.du-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.du-header { display: flex; align-items: center; gap: 12px; padding: 16px 20px 12px; }
.du-tile {
  --hue: 210; display: grid; place-items: center; flex-shrink: 0; width: 38px; height: 38px; border-radius: 11px; color: #fff;
  background: linear-gradient(140deg, hsl(var(--hue) 78% 62%), hsl(calc(var(--hue) + 35) 70% 46%));
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.2);
}
.du-tile .ms { font-size: 21px; }
.du-header h1 { margin: 0; font-size: 17px; font-weight: 600; }
.du-header p { margin: 1px 0 0; color: var(--vs-text-3); font-size: 12px; }
.du-body { flex: 1; min-height: 0; overflow-y: auto; padding: 0 20px 20px; display: flex; flex-direction: column; }
.du-tool { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; }
.du-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.du-spacer { flex: 1; }
.du-split { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; }
@media (min-width: 880px) { .du-split.h { flex-direction: row; } .du-split.h > .du-pane { flex: 1 1 0; min-width: 0; } }

/* Controls */
.du-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex-shrink: 0; height: 30px; padding: 0 13px;
  border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke);
  color: var(--vs-text); font-size: 12.5px; font-weight: 500; white-space: nowrap; cursor: pointer;
  transition: background 0.18s var(--vs-ease), transform 0.18s var(--vs-ease), opacity 0.18s;
}
.du-btn .ms { font-size: 17px; margin-left: -3px; }
.du-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.du-btn:active:not(:disabled) { transform: scale(0.97); }
.du-btn:disabled { opacity: 0.4; cursor: default; }
.du-btn.primary { background: var(--accent); box-shadow: none; color: #fff; font-weight: 600; }
.du-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
.du-icon-btn {
  display: grid; place-items: center; flex-shrink: 0; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%;
  background: transparent; color: var(--vs-text-2); cursor: pointer;
}
.du-icon-btn .ms { font-size: 17px; }
.du-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); color: var(--vs-text); }
.du-icon-btn:disabled { opacity: 0.3; cursor: default; }
.du-seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: var(--vs-recessed); }
.du-seg button {
  height: 26px; padding: 0 14px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2);
  font-size: 12.5px; font-weight: 500; cursor: pointer; transition: background 0.18s var(--vs-ease), color 0.18s var(--vs-ease);
}
.du-seg button:hover { color: var(--vs-text); }
.du-seg button.active { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 1px 3px rgba(0, 0, 0, 0.12); }
.du-toggle { display: inline-flex; align-items: center; gap: 8px; color: var(--vs-text-2); font-size: 12.5px; cursor: pointer; user-select: none; }
.du-toggle.disabled { opacity: 0.45; cursor: default; }
.du-toggle input { position: absolute; opacity: 0; pointer-events: none; }
.du-switch { position: relative; width: 30px; height: 18px; flex-shrink: 0; border-radius: 999px; background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.2s var(--vs-ease); }
.du-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3); transition: transform 0.2s var(--vs-ease); }
.du-toggle input:checked + .du-switch { background: var(--green); }
.du-toggle input:checked + .du-switch::after { transform: translateX(12px); }
.du-toggle input:focus-visible + .du-switch { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.du-select { position: relative; display: inline-flex; align-items: center; }
.du-select select {
  height: 30px; padding: 0 30px 0 12px; border: 0; border-radius: 999px; outline: none; appearance: none; cursor: pointer;
  background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font-size: 12.5px;
}
.du-select .ms { position: absolute; right: 9px; font-size: 16px; color: var(--vs-text-2); pointer-events: none; }
.du-select.disabled { opacity: 0.45; }
.du-num { display: inline-flex; align-items: center; gap: 8px; color: var(--vs-text-2); font-size: 12.5px; }
.du-num input {
  width: 76px; height: 30px; padding: 0 10px; border: 0; border-radius: 10px; outline: none;
  background: var(--vs-recessed); color: var(--vs-text); font-size: 13px; font-variant-numeric: tabular-nums;
}
.du-num input:focus { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.du-field.grow { flex: 1; min-width: 240px; height: 34px; }
.du-datetime { height: 34px; padding: 0 10px; border: 0; border-radius: 999px; outline: none; background: var(--vs-recessed); color: var(--vs-text); font-size: 12.5px; }
:root:not([data-appearance="light"]) .du-datetime::-webkit-calendar-picker-indicator { filter: invert(1); }
.du-badge {
  display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; white-space: nowrap;
  background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 11px; font-weight: 600; text-transform: none; letter-spacing: 0;
}
.du-badge.ok { background: color-mix(in srgb, var(--green) 18%, transparent); color: var(--green); }
.du-badge.err { background: color-mix(in srgb, var(--red) 18%, transparent); color: var(--red); }
.du-badge.warn { background: color-mix(in srgb, var(--amber) 16%, transparent); color: var(--amber); }
/* On dark glass a tinted pill is too faint (the glass is mid-grey over a light wallpaper): use solid ones. */
:root:not([data-appearance="light"]) .du-badge.ok { background: rgba(36, 138, 61, 0.92); color: #fff; }
:root:not([data-appearance="light"]) .du-badge.err { background: rgba(200, 30, 40, 0.9); color: #fff; }
:root:not([data-appearance="light"]) .du-badge.warn { background: rgba(255, 214, 10, 0.92); color: #1c1c1e; }
.du-dim { color: var(--vs-text-3); }
.du-err-text { color: var(--red); }
.du-empty-line { padding: 14px; color: var(--vs-text-3); font-size: 12.5px; }

/* Panes */
.du-pane { display: flex; flex-direction: column; min-width: 0; overflow: hidden; border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.du-pane.grow { flex: 1 1 0; min-height: 150px; }
.du-pane-head { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 5px 8px 5px 14px; border-bottom: 1px solid var(--vs-separator); }
.du-pane-title { color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; white-space: nowrap; }
.du-pane-foot { padding: 7px 14px; border-top: 1px solid var(--vs-separator); color: var(--vs-text-3); font-size: 11.5px; }
.du-token { flex-shrink: 0; }
.du-token .du-cm { min-height: 92px; flex: none; height: 92px; }
.du-hash-in { flex: 1 1 0; min-height: 130px; }

/* Editors */
.du-cm { position: relative; flex: 1; min-height: 100px; }
.du-cm-host { position: absolute; inset: 0; }
.du-cm-host .CodeMirror { height: 100%; background: transparent; color: var(--vs-text); font: 12.5px/1.6 var(--mono); }
.du-cm .CodeMirror-lines { padding: 8px 0; }
.du-cm .CodeMirror pre.CodeMirror-line, .du-cm .CodeMirror pre.CodeMirror-line-like { padding: 0 14px; }
.du-cm .CodeMirror-gutters { background: transparent; border-right: 0; }
.du-cm .CodeMirror-linenumber { min-width: 24px; padding: 0 4px 0 10px; color: var(--vs-text-3); font-size: 11.5px; }
.du-cm .CodeMirror-foldgutter { width: 14px; }
.du-cm .CodeMirror-foldgutter-open, .du-cm .CodeMirror-foldgutter-folded { color: var(--vs-text-3); cursor: pointer; }
.du-cm .CodeMirror-foldmarker { padding: 0 4px; border-radius: 4px; background: var(--vs-fill-2); color: var(--vs-text-2); text-shadow: none; font-family: var(--mono); }
.du-cm .CodeMirror-cursor { border-left: 2px solid var(--accent); }
.du-cm.ro .CodeMirror-cursor { display: none !important; }
.du-cm .CodeMirror-selected, .du-cm .CodeMirror-focused .CodeMirror-selected { background: var(--hl-selection) !important; }
.du-cm .CodeMirror-line::selection, .du-cm .CodeMirror-line > span::selection, .du-cm .CodeMirror-line > span > span::selection { background: var(--hl-selection); }
.du-cm .CodeMirror-placeholder { color: var(--vs-text-3) !important; font-family: var(--vs-font); }
.du-cm .CodeMirror-matchingbracket { color: inherit !important; background: var(--hl-match); border-radius: 2px; }
.du-cm .CodeMirror-nonmatchingbracket { color: var(--red) !important; }
.du-cm .du-err-line { background: color-mix(in srgb, var(--red) 16%, transparent); }
.cm-s-du .cm-string, .cm-s-du .cm-string-2 { color: var(--hl-string); }
.cm-s-du .cm-number { color: var(--hl-number); }
.cm-s-du .cm-atom, .cm-s-du .cm-keyword { color: var(--hl-keyword); font-weight: 600; }
.cm-s-du .cm-property { color: var(--hl-property); }
.cm-s-du .cm-string.cm-property { color: var(--hl-type); }
.cm-s-du .cm-comment { color: var(--hl-comment); font-style: italic; }
.cm-s-du .cm-variable, .cm-s-du .cm-def { color: var(--vs-text); }
.cm-s-du .cm-operator, .cm-s-du .cm-punctuation, .cm-s-du .cm-bracket { color: var(--vs-text-2); }
.cm-s-du .cm-error { color: var(--red); background: none; }
.cm-s-du .cm-jwt-header { color: var(--jwt-header); }
.cm-s-du .cm-jwt-payload { color: var(--jwt-payload); }
.cm-s-du .cm-jwt-sig { color: var(--jwt-sig); }
.cm-s-du .cm-jwt-dot { color: var(--vs-text); font-weight: 700; }
.du-fallback {
  position: absolute; inset: 0; width: 100%; height: 100%; padding: 10px 14px; border: 0; outline: none; resize: none;
  background: transparent; color: var(--vs-text); font: 12.5px/1.6 var(--mono);
}
.du-cm-note { position: absolute; left: 14px; top: 10px; color: var(--vs-text-3); font-size: 12px; pointer-events: none; }
.du-cm-error {
  position: absolute; left: 10px; right: 10px; top: 10px; z-index: 5; display: flex; align-items: flex-start; gap: 6px;
  padding: 8px 12px; border-radius: 12px; background: color-mix(in srgb, var(--red) 14%, transparent); color: var(--red); font-size: 12.5px; line-height: 1.4;
}
.du-cm-error .ms { font-size: 17px; }
:root:not([data-appearance="light"]) .du-cm-error { background: rgba(200, 30, 40, 0.9); color: #fff; }
/* Code sits in a recessed well in dark mode, so the syntax colours stand out from the glass. */
:root:not([data-appearance="light"]) .du-pane:has(.du-cm) { background: rgba(0, 0, 0, 0.24); }

/* Key / value rows */
.du-kv { display: flex; flex-direction: column; }
.du-kv-row { display: grid; grid-template-columns: 120px 1fr auto; align-items: center; gap: 10px; min-height: 36px; padding: 4px 8px 4px 14px; }
.du-kv-row + .du-kv-row { border-top: 1px solid var(--vs-separator); }
.du-kv-row.match { background: color-mix(in srgb, var(--green) 12%, transparent); }
.du-kv-key { color: var(--vs-text-3); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.du-kv-val { min-width: 0; font-family: var(--mono); font-size: 12.5px; word-break: break-all; user-select: text; }
.du-kv-note { color: var(--vs-text-3); font-family: var(--vs-font); font-size: 12px; word-break: normal; }
.du-list { display: flex; flex-direction: column; max-height: 420px; overflow-y: auto; }
.du-list-row { display: flex; align-items: center; gap: 12px; min-height: 34px; padding: 2px 8px 2px 14px; }
.du-list-row + .du-list-row { border-top: 1px solid var(--vs-separator); }
.du-list-row .mono { flex: 1; user-select: text; }
.du-list-n { min-width: 22px; color: var(--vs-text-3); font-size: 11.5px; font-variant-numeric: tabular-nums; text-align: right; }
.du-compare { height: 28px; width: 240px; }

/* Timestamp */
.du-now-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.du-now-row > div { display: grid; grid-template-columns: 1fr auto; grid-template-rows: auto auto; column-gap: 4px; padding: 10px 8px 10px 14px; }
.du-now-row > div + div { border-left: 1px solid var(--vs-separator); }
.du-now-row span { grid-column: 1; color: var(--vs-text-3); font-size: 11.5px; }
.du-now-row b { grid-column: 1; font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.du-now-row .du-icon-btn { grid-column: 2; grid-row: 1 / 3; align-self: center; }

/* Color */
.du-color-top { display: flex; gap: 16px; align-items: stretch; }
.du-swatch {
  position: relative; flex-shrink: 0; width: 132px; height: 132px; border-radius: 22px; cursor: pointer; overflow: hidden;
  background: linear-gradient(var(--c), var(--c)), repeating-conic-gradient(#bbb 0 25%, #fff 0 50%) 0 0 / 16px 16px;
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 8px 24px rgba(0, 0, 0, 0.18);
}
.du-swatch input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.du-color-side { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 12px; }
.du-color-side .du-field { height: 36px; }
.du-contrast { flex: 1; display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.du-contrast-card { display: flex; align-items: center; gap: 14px; padding: 10px 16px; border-radius: 16px; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.du-contrast-card > span { font-size: 30px; font-weight: 700; }
.du-contrast-card b { display: block; font-size: 14px; color: #888; }
.du-contrast-card small { color: #888; font-size: 11.5px; }
.du-steps { display: grid; grid-template-columns: repeat(9, 1fr); gap: 6px; padding: 12px 14px; }
.du-step { height: 36px; border: 0; border-radius: 10px; box-shadow: inset 0 0 0 1px rgba(127, 127, 127, 0.25); cursor: pointer; transition: transform 0.15s var(--vs-ease); }
.du-step:hover { transform: translateY(-2px); }
.du-step.base { box-shadow: inset 0 0 0 2px var(--vs-text); }

/* Files */
.du-dropzone {
  display: flex; flex-direction: column; align-items: center; gap: 4px; flex-shrink: 0; padding: 26px 16px; border: 1.5px dashed var(--vs-stroke);
  border-radius: 18px; color: var(--vs-text-2); text-align: center; cursor: pointer; outline: none;
  transition: border-color 0.15s, background 0.15s;
}
.du-dropzone .ms { color: var(--vs-text-3); }
.du-dropzone small { color: var(--vs-text-3); font-size: 11.5px; }
.du-dropzone:hover, .du-dropzone.dragover, .du-dropzone:focus-visible { border-color: var(--accent); background: var(--accent-soft); color: var(--vs-text); }
.du-dropzone input[type=file] { display: none; }
.du-files { display: flex; flex-direction: column; max-height: 360px; overflow-y: auto; }
.du-file-item { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 4px 8px 4px 14px; }
.du-file-item + .du-file-item { border-top: 1px solid var(--vs-separator); }
.du-file-item > .ms { color: var(--red); }
.du-file-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.du-thumb { width: 34px; height: 34px; flex-shrink: 0; border-radius: 8px; object-fit: cover; background: var(--vs-fill-2); }
.du-file-card { display: flex; align-items: center; gap: 12px; margin: auto; padding: 14px 10px 14px 16px; border-radius: 14px; background: var(--vs-fill-2); }
.du-file-card > div { display: flex; flex-direction: column; min-width: 0; }
.du-file-card span:not(.ms) { color: var(--vs-text-3); font-size: 12px; }
.du-img-box { flex: 1; min-height: 160px; display: grid; place-items: center; padding: 12px; }
.du-preview-img { max-width: 100%; max-height: 260px; border-radius: 10px; cursor: zoom-in; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2); }
.du-lightbox { position: fixed; inset: 0; z-index: 9999; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.82); cursor: zoom-out; }
.du-lightbox img { transform-origin: center; transition: transform 0.15s ease; border-radius: 6px; box-shadow: 0 4px 32px rgba(0, 0, 0, 0.5); }
.du-lb-controls {
  position: fixed; left: 50%; bottom: 20px; z-index: 10000; display: flex; align-items: center; gap: 2px; padding: 4px 6px; transform: translateX(-50%);
  border-radius: 999px; background: rgba(40, 40, 44, 0.85); -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px); color: #fff;
}
.du-lb-controls .du-icon-btn { color: rgba(255, 255, 255, 0.85); }
.du-lb-controls .du-icon-btn:hover { background: rgba(255, 255, 255, 0.15); color: #fff; }
.du-lb-zoom { min-width: 44px; color: rgba(255, 255, 255, 0.7); font-size: 12px; text-align: center; }

/* Toast */
.du-toast {
  position: fixed; left: 50%; bottom: 18px; z-index: 300; padding: 7px 16px; border-radius: 999px; transform: translate(-50%, 12px);
  background: var(--vs-menu-bg); -webkit-backdrop-filter: blur(30px) saturate(170%); backdrop-filter: blur(30px) saturate(170%);
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0, 0, 0, 0.28); color: var(--vs-text);
  font-size: 12.5px; opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 0.2s var(--vs-ease), transform 0.2s var(--vs-ease), visibility 0s linear 0.2s;
}
.du-toast.show { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 0.2s var(--vs-ease), transform 0.2s var(--vs-ease); }
/* Diff */
.dd-inputs { flex: 0 0 36%; min-height: 170px; }
.dd-inputs > .du-pane.grow { min-height: 0; }
.dd-result { flex: 1 1 0; min-height: 190px; }
.dd-file { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 220px; overflow: hidden; color: var(--vs-text-2); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.dd-file .ms { font-size: 15px; color: var(--vs-text-3); }
.dd-stat { display: inline-flex; gap: 8px; font: 600 12px/1 var(--mono); }
.dd-stat .add { color: var(--green); }
.dd-stat .del { color: var(--red); }
.dd-pos { color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.dd-scroll { flex: 1; min-height: 0; overflow: auto; padding: 6px 0; font: 12.5px/1.6 var(--mono); color: var(--vs-text); }
.dd-row { display: grid; grid-template-columns: var(--dd-num) minmax(0, 1fr) var(--dd-num) minmax(0, 1fr); }
.dd-row.u { grid-template-columns: var(--dd-num) var(--dd-num) 18px minmax(0, 1fr); }
.dd-num { padding: 0 8px 0 4px; text-align: right; color: var(--vs-text-3); font-size: 11px; user-select: none; }
.dd-num.b { border-left: 1px solid var(--vs-separator); }
.dd-sign { text-align: center; color: var(--vs-text-3); user-select: none; }
.dd-code { min-height: 1.6em; padding: 0 12px 0 4px; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.dd-code.del, .dd-row.u.del > * { background: var(--dd-del); }
.dd-code.add, .dd-row.u.add > * { background: var(--dd-add); }
.dd-row.del .dd-sign { color: var(--red); }
.dd-row.add .dd-sign { color: var(--green); }
.dd-code.empty { background: repeating-linear-gradient(135deg, transparent 0 5px, var(--vs-fill) 5px 6px); }
.dd-code mark { border-radius: 3px; color: inherit; background: var(--dd-del-strong); }
.dd-code.add mark, .dd-row.u.add mark { background: var(--dd-add-strong); }
.dd-row.current > .dd-num { color: var(--vs-text); font-weight: 700; }
.dd-row.current > .dd-num:first-child { box-shadow: inset 3px 0 0 var(--accent); }
.dd-fold {
  display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; height: 26px; margin: 2px 0; border: 0;
  background: var(--vs-fill); color: var(--vs-text-3); font: 500 11.5px var(--vs-font); cursor: pointer;
}
.dd-fold .ms { font-size: 16px; }
.dd-fold:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.dd-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; height: 100%; min-height: 140px; color: var(--vs-text-3); font: 13px var(--vs-font); text-align: center; }
.dd-empty b { color: var(--vs-text-2); font-weight: 600; }
:root { --dd-del: rgba(255, 69, 58, 0.2); --dd-del-strong: rgba(255, 69, 58, 0.48); --dd-add: rgba(48, 209, 88, 0.18); --dd-add-strong: rgba(48, 209, 88, 0.45); }
:root[data-appearance="light"] { --dd-del: rgba(215, 0, 21, 0.08); --dd-del-strong: rgba(215, 0, 21, 0.22); --dd-add: rgba(36, 138, 61, 0.09); --dd-add-strong: rgba(36, 138, 61, 0.26); }
`;

// ── Window ───────────────────────────────────────────────────────────────────
// Arguments: ('diff', pathA, pathB?) opens the Diff tool on those files (Files › Compare with…; without
// pathB it asks for the other file). Paths are values, read only as text.
const initialOf = (tool, a, b) => {
  if (tool !== 'diff' || typeof a !== 'string' || !a) return null;
  const norm = (p) => { try { return typeof p === 'string' && p ? platform.host.pathPolicy.normalizePath(p) : ''; } catch (_) { return ''; } };
  return norm(a) ? { tool: 'diff', a: norm(a), b: norm(b) } : null;
};

const run = (body, props, ...args) => {
  if (!body) {
    platform.host.openWindow('ui.dev-utils', ...args);
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.('Dev Utils');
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
  const root = createRoot(container);
  root.render(<App doc={doc} initial={initialOf(...args)} />);
  props.setWindowView(true);
  // Room for side-by-side editors.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1040, vw - 16), height = Math.min(720, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) {}
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.dev-utils', run, {
  icon: 'handyman',
  title: 'Dev Utils',
  category: 'Dev',
});
