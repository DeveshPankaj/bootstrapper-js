// ANOVA (ui.anova): analysis of variance for students' research papers.
//   - opens CSV / TSV / XLSX / ODS / JSON files from the vfs (system file dialog), pasted data, or
//     one of three sample data sets;
//   - one-way, two-way (Type III or II sums of squares) and repeated-measures ANOVA, with effect
//     sizes, Welch's ANOVA, Kruskal–Wallis or Friedman, assumption checks (Shapiro–Wilk, Levene,
//     Mauchly with Greenhouse–Geisser / Huynh–Feldt) and post hoc comparisons;
//   - a report (preview in the window, saved as HTML or Markdown, printable to PDF) with APA
//     sentences, plain-language interpretation, tables, charts, every formula with this data's
//     numbers, references, and a citation of the data with its SHA-256 (file and analysed data).
// Modules (loaded with execString): stats.js (distributions and tests), table.js (file formats,
// canonical CSV), analysis.js (columns → analysis), report.js (the report), samples.js.
// The report preview is a srcdoc frame sandboxed without scripts (the report has none).
// State: ~/.local/share/anova/state.json. Test: testing/scripts/test-anova.mjs.
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo, useCallback } = React;
const fs = platform.host.getFS();

const APP_DIR = platform._appDir || '/opt/apps/anova';
const APP_VERSION = '1.0.0';
const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/anova`;
const STATE_PATH = `${DATA_DIR}/state.json`;
const OPEN_EXTS = ['.csv', '.tsv', '.tab', '.txt', '.json', '.xlsx', '.ods'];
const MAX_FILE = 64 * 1024 * 1024;
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

let modules = null;
function mods() {
  if (modules) return modules;
  const load = (f) => platform.host.execString(fs.readFileSync(`${APP_DIR}/${f}`, 'utf8'), `/(sw)${APP_DIR}/${f}`, platform);
  modules = { S: load('stats.js'), T: load('table.js'), A: load('analysis.js'), Rp: load('report.js'), samples: load('samples.js').SAMPLES };
  return modules;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
const errMsg = (e) => (e && e.message) || String(e);
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const parentOf = (p) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
const tildify = (p) => (p === HOME ? '~' : p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);
const mkdirp = (dir) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } };
const writeJson = (p, v) => { try { mkdirp(parentOf(p)); fs.writeFileSync(p, JSON.stringify(v)); } catch (_) { /* best effort */ } };
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const bytesText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const slug = (s) => String(s || 'anova').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').toLowerCase().slice(0, 60) || 'anova';
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
async function sha256(bytes) { return hex(await crypto.subtle.digest('SHA-256', bytes)); }
const utf8 = (s) => new TextEncoder().encode(s);
async function inflate(u8) {
  const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const DESIGNS = [['one-way', 'One-way'], ['two-way', 'Two-way'], ['repeated', 'Repeated']];
const DESIGN_HELP = {
  'one-way': 'Compare the means of independent groups on one factor.',
  'two-way': 'Two factors and their interaction (independent groups).',
  repeated: 'The same subjects measured under every condition.',
};
const POSTHOC = {
  'one-way': [['tukey', 'Tukey HSD'], ['games-howell', 'Games–Howell (unequal variances)'], ['bonferroni', 'Bonferroni'], ['holm', 'Holm'], ['none', 'None']],
  'two-way': [['tukey', 'Tukey HSD'], ['bonferroni', 'Bonferroni'], ['holm', 'Holm'], ['none', 'None']],
  repeated: [['bonferroni', 'Bonferroni (paired t)'], ['holm', 'Holm (paired t)'], ['none', 'None']],
};
const SECTIONS = [
  ['summary', 'Summary'], ['dataset', 'Data and citation'], ['descriptives', 'Descriptive statistics'], ['anova', 'ANOVA table'],
  ['alternatives', 'Robust and nonparametric tests'], ['assumptions', 'Assumptions'], ['posthoc', 'Post hoc comparisons'],
  ['charts', 'Figures'], ['formulas', 'Formulas with this data'], ['method', 'Method and settings'], ['references', 'References'], ['appendix', 'The analysed data (appendix)'],
];
const DEFAULT_SECTIONS = Object.fromEntries(SECTIONS.map(([k]) => [k, k !== 'appendix']));
const CITE_FIELDS = ['datasetTitle', 'datasetAuthor', 'datasetYear', 'datasetSource'];

// State: report defaults, and per data source its setup and citation fields.
const loadState = () => { const v = readJson(STATE_PATH, {}); return v && typeof v === 'object' ? v : {}; };
function saveState(patch) { writeJson(STATE_PATH, { ...loadState(), ...patch }); }
function rememberSource(key, entry) {
  const st = loadState(), files = Array.isArray(st.files) ? st.files.filter((f) => f && f.key !== key) : [];
  files.unshift({ key, ...entry, at: Date.now() });
  saveState({ files: files.slice(0, 30) });
}
const recalled = (key) => (loadState().files || []).find((f) => f && f.key === key) || null;

function copyText(doc, text) {
  const nav = doc.defaultView.navigator;
  if (nav.clipboard && nav.clipboard.writeText) return nav.clipboard.writeText(text).catch(() => legacyCopy(doc, text));
  legacyCopy(doc, text);
  return Promise.resolve();
}
function legacyCopy(doc, text) {
  const ta = doc.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0';
  doc.body.appendChild(ta); ta.select();
  try { doc.execCommand('copy'); } finally { ta.remove(); }
}

// ── Small components ────────────────────────────────────────────────────────
const Icon = ({ name, className = '' }) => <span className={`ms ${className}`} aria-hidden="true">{name}</span>;
const Seg = ({ value, options, onChange, label }) => (
  <div className="av-seg" role="radiogroup" aria-label={label}>
    {options.map(([v, text]) => <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} data-value={v} onClick={() => onChange(v)}>{text}</button>)}
  </div>
);
// A labelled row. A div, not a <label>: a label forwards clicks to its first button, which would
// flip a segmented control.
const Field = ({ label, hint, children }) => (
  <div className="av-field" role="group" aria-label={label}><span className="av-label">{label}</span>{children}{hint ? <span className="av-hint">{hint}</span> : null}</div>
);
function ColumnSelect({ value, onChange, info, filter, role, empty }) {
  const cols = info.filter(filter || (() => true));
  return (
    <select className="av-select" data-role={role} value={value || ''} onChange={(e) => onChange(e.target.value)}>
      {empty ? <option value="">{empty}</option> : null}
      {!value && !empty ? <option value="" disabled>Choose a column</option> : null}
      {cols.map((c) => <option key={c.name} value={c.name}>{c.name} {c.kind === 'number' ? '(numbers)' : `(${c.distinct > 200 ? 'many' : c.distinct} values)`}</option>)}
    </select>
  );
}
function Menu({ items, onClose, anchor }) {
  const ref = useRef(null);
  useEffect(() => {
    const doc = ref.current && ref.current.ownerDocument;
    if (!doc) return undefined;
    const off = (e) => { if (ref.current && !ref.current.contains(e.target) && !(anchor && anchor.contains(e.target))) onClose(); };
    const key = (e) => { if (e.key === 'Escape') onClose(); };
    doc.addEventListener('mousedown', off, true); doc.addEventListener('keydown', key, true);
    return () => { doc.removeEventListener('mousedown', off, true); doc.removeEventListener('keydown', key, true); };
  }, [onClose, anchor]);
  return (
    <div className="av-menu" ref={ref} role="menu">
      {items.map((it, i) => (it.divider ? <div key={i} className="av-menu-sep" /> : (
        <button key={i} type="button" role="menuitem" className="av-menu-item" data-action={it.action} onClick={() => { onClose(); it.run(); }}>
          {it.icon ? <Icon name={it.icon} /> : null}
          <span className="av-menu-text"><span>{it.label}</span>{it.hint ? <span className="av-menu-hint">{it.hint}</span> : null}</span>
        </button>
      )))}
    </div>
  );
}

// ── The window ──────────────────────────────────────────────────────────────
function App({ props, hostDoc, initialPath }) {
  const { S, T, A, Rp, samples } = mods();
  const saved = useMemo(() => loadState(), []);
  const [source, setSource] = useState(null); // { key, name, path, format, bytes, sheets, fileSha256, fileHashNote, sample }
  const [sheetIx, setSheetIx] = useState(0);
  const [headerMode, setHeaderMode] = useState('auto');
  const [setup, setSetup] = useState(null);
  const [options, setOptions] = useState(() => ({ alpha: 0.05, posthoc: '', ssType: 3, correction: 'auto', ...(saved.options || {}) }));
  const [meta, setMeta] = useState(() => ({ title: '', author: '', institution: '', notes: '', ...(saved.meta || {}), datasetTitle: '', datasetAuthor: '', datasetYear: '', datasetSource: '' }));
  const [sections, setSections] = useState(() => ({ ...DEFAULT_SECTIONS, ...(saved.sections || {}) }));
  const [tab, setTab] = useState('report');
  const [panel, setPanel] = useState('analysis');
  const [busy, setBusy] = useState('');
  const [toast, setToast] = useState(null);
  const [menu, setMenu] = useState(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [dataHash, setDataHash] = useState('');
  const frameRef = useRef(null), scrollRef = useRef(0), menuAnchors = useRef({});
  const win = hostDoc.defaultView;

  const showToast = useCallback((text, kind = 'ok') => { setToast({ text, kind, at: Date.now() }); }, []);
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), toast.kind === 'err' ? 6000 : 3000); return () => clearTimeout(t); }, [toast]);

  // The table from the chosen sheet.
  const tableState = useMemo(() => {
    if (!source) return null;
    const sh = source.sheets[sheetIx] || source.sheets[0];
    try { return { table: T.tableFromRows(sh.rows, headerMode === 'auto' ? undefined : headerMode === 'yes') }; } catch (e) { return { error: errMsg(e) }; }
  }, [source, sheetIx, headerMode]);
  const table = tableState && tableState.table;
  const info = useMemo(() => (table ? A.columnSummary(table, T) : []), [table]);
  // Another sheet or header choice: a setup whose columns aren't there is guessed again.
  useEffect(() => { if (table && setup && !setupFits(table, setup)) setSetup(A.guessSetup(table, T)); }, [table]);

  // The analysis, the canonical data and its hash.
  const fullSetup = useMemo(() => (setup ? { ...setup, alpha: options.alpha, posthoc: options.posthoc || POSTHOC[setup.design][0][0], ssType: options.ssType, correction: options.correction } : null), [setup, options]);
  const run = useMemo(() => {
    if (!table || !fullSetup) return null;
    try { return { ok: A.runAnalysis(table, fullSetup, S, T) }; } catch (e) { return { error: errMsg(e) }; }
  }, [table, fullSetup]);
  const canonical = useMemo(() => (run && run.ok ? T.canonicalCsv(run.ok.dataset.header, run.ok.dataset.rows) : ''), [run]);
  useEffect(() => {
    let live = true;
    setDataHash('');
    if (canonical) sha256(utf8(canonical)).then((h) => { if (live) setDataHash(h); });
    return () => { live = false; };
  }, [canonical]);

  // The preview waits for typing in the report fields to settle (metaD); a new data source shows at
  // once (metaNow). Saving and copying always use the fields as they are (fullReport).
  const [metaD, setMetaD] = useState(meta);
  const metaNow = useRef(false);
  useEffect(() => {
    if (metaNow.current) { metaNow.current = false; setMetaD(meta); return undefined; }
    const t = setTimeout(() => setMetaD(meta), 300);
    return () => clearTimeout(t);
  }, [meta]);

  const makeModel = (m) => {
    if (!run || !run.ok || !dataHash || !source) return null;
    return {
      result: run.ok.result, labels: run.ok.labels, options: fullSetup, sections,
      meta: { ...m, date: new Date().toISOString(), appName: 'ANOVA', appVersion: APP_VERSION, platform: 'bootstrapper-js web OS' },
      dataset: {
        ...run.ok.dataset, fileName: source.name, path: source.path || '', sheet: source.sheets.length > 1 ? source.sheets[sheetIx].name : '',
        format: source.format, bytes: source.bytes, fileSha256: source.fileSha256, fileHashNote: source.fileHashNote || '', dataSha256: dataHash,
      },
    };
  };
  const model = useMemo(() => makeModel(metaD), [run, dataHash, source, sheetIx, metaD, sections, fullSetup]);
  const report = useMemo(() => {
    if (!model) return null;
    try { return Rp.buildReport({ ...model, embedded: true }, S); } catch (e) { return { error: errMsg(e) }; }
  }, [model]);

  // Remember the setup and citation per source, and the report defaults.
  useEffect(() => {
    if (!source || !setup) return;
    const t = setTimeout(() => {
      rememberSource(source.key, { setup, sheet: sheetIx, header: headerMode, cite: Object.fromEntries(CITE_FIELDS.map((k) => [k, meta[k]])), title: meta.title });
      saveState({ meta: { author: meta.author, institution: meta.institution }, sections, options });
    }, 600);
    return () => clearTimeout(t);
  }, [source, setup, sheetIx, headerMode, meta, sections, options]);

  // ── Opening data ──
  const adopt = useCallback(async ({ key, name, path, bytes, format, fileHashNote, sample }) => {
    if (bytes.length > MAX_FILE) throw new Error(`This file is ${bytesText(bytes.length)}; the limit is ${bytesText(MAX_FILE)}`);
    const sheets = await T.readFile(name, bytes, inflate);
    const usable = sheets.filter((s) => s.rows.some((r) => r.some((c) => String(c ?? '').trim())));
    if (!usable.length) throw new Error('There is no data in this file');
    const fileSha256 = await sha256(bytes);
    const prev = recalled(key);
    const hm = prev && prev.header ? prev.header : 'auto';
    // The remembered sheet, else the first one that can be analysed as guessed.
    const ix = prev && prev.sheet < usable.length ? prev.sheet : Math.max(0, usable.findIndex((sh) => {
      try { const t = T.tableFromRows(sh.rows, hm === 'auto' ? undefined : hm === 'yes'); A.runAnalysis(t, A.guessSetup(t, T), S, T); return true; } catch (_) { return false; }
    }));
    const tbl = T.tableFromRows(usable[ix].rows, hm === 'auto' ? undefined : hm === 'yes');
    const nextSetup = prev && setupFits(tbl, prev.setup) ? prev.setup : sample && setupFits(tbl, sample.setup) ? sample.setup : A.guessSetup(tbl, T);
    setSource({ key, name, path, bytes: bytes.length, format, sheets: usable, fileSha256, fileHashNote, sample: sample ? sample.id : '' });
    setSheetIx(ix);
    setHeaderMode(hm);
    setSetup(nextSetup);
    const cite = prev && prev.cite ? prev.cite : sample ? { datasetTitle: sample.source.title, datasetAuthor: sample.source.author, datasetYear: sample.source.year, datasetSource: sample.source.origin } : { datasetTitle: name.replace(/\.[^.]+$/, ''), datasetAuthor: '', datasetYear: String(new Date().getFullYear()), datasetSource: '' };
    metaNow.current = true;
    setMeta((m) => ({ ...m, ...cite, title: prev && prev.title ? prev.title : '' }));
    setTab('report');
    props.setTitle?.(`${name} – ANOVA`);
  }, []);
  const openPath = useCallback(async (path) => {
    setBusy('Reading…');
    try {
      if (!fs.existsSync(path) || fs.statSync(path).isDirectory()) throw new Error(`${tildify(path)} is not a file`);
      const buf = fs.readFileSync(path), bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
      const name = baseName(path), ext = T.extOf(name);
      await adopt({ key: path, name, path, bytes, format: (ext.slice(1) || 'text').toUpperCase() });
    } catch (e) { showToast(`Couldn’t open ${baseName(path)}: ${errMsg(e)}`, 'err'); } finally { setBusy(''); }
  }, [adopt]);
  const openDialog = useCallback(async () => {
    const st = loadState();
    const p = await platform.host.showFileDialog({ mode: 'open', title: 'Open data', extensions: OPEN_EXTS, typeLabel: 'Data files (CSV, TSV, XLSX, ODS, JSON)', anchor: win, start: st.lastDir || HOME });
    if (typeof p === 'string') { saveState({ lastDir: parentOf(p) }); openPath(p); }
  }, [openPath]);
  const openSample = useCallback(async (smp) => {
    setBusy('Loading sample…');
    try { await adopt({ key: `sample:${smp.id}`, name: smp.file, path: '', bytes: utf8(smp.csv), format: 'CSV', fileHashNote: 'sample data, as UTF-8 text', sample: smp }); } catch (e) { showToast(errMsg(e), 'err'); } finally { setBusy(''); }
  }, [adopt]);
  const openPasted = useCallback(async (text) => {
    setBusy('Reading…');
    try {
      const bytes = utf8(text);
      await adopt({ key: `paste:${(await sha256(bytes)).slice(0, 16)}`, name: 'Pasted data', path: '', bytes, format: 'Pasted text', fileHashNote: 'of the pasted text, as UTF-8' });
      setPasteOpen(false);
    } catch (e) { showToast(`Couldn’t read the pasted data: ${errMsg(e)}`, 'err'); } finally { setBusy(''); }
  }, [adopt]);

  useEffect(() => { if (initialPath) openPath(initialPath); }, []);

  // ── Setup changes ──
  const changeDesign = (design) => {
    if (!table) return;
    const layout = design === 'two-way' ? 'long' : (setup && setup.design !== 'two-way' ? setup.layout : 'long');
    setSetup(A.defaultsFor(table, T, design, layout, setup || {}));
    setOptions((o) => ({ ...o, posthoc: '' }));
  };
  const changeLayout = (layout) => { if (table) setSetup(A.defaultsFor(table, T, setup.design, layout, setup)); };
  const patchSetup = (patch) => setSetup((s) => ({ ...s, ...patch }));
  const toggleColumn = (name) => setSetup((s) => {
    const cols = s.columns || [];
    return { ...s, columns: cols.includes(name) ? cols.filter((c) => c !== name) : [...cols, name].sort((a, b) => info.findIndex((c) => c.name === a) - info.findIndex((c) => c.name === b)) };
  });

  // ── Output ──
  const fullReport = () => { const m = makeModel(meta); return m ? Rp.buildReport(m, S) : null; };
  const saveFile = async ({ ext, typeLabel, title, content, what }) => {
    const st = loadState();
    const name = `${slug(meta.title || (source && source.name.replace(/\.[^.]+$/, '')) || 'anova')}${ext}`;
    const p = await platform.host.showFileDialog({ mode: 'save', title, name, extensions: [ext], typeLabel, anchor: win, start: st.saveDir || `${HOME}/Documents` });
    if (typeof p !== 'string') return;
    try {
      mkdirp(parentOf(p));
      fs.writeFileSync(p, content);
      saveState({ saveDir: parentOf(p) });
      win.top.dispatchEvent(new win.top.CustomEvent('vfs:changed', { detail: { path: parentOf(p) } }));
      showToast(`Saved ${what} to ${tildify(p)}`);
    } catch (e) { showToast(`Couldn’t save: ${errMsg(e)}`, 'err'); }
  };
  const saveReport = (kind) => {
    const r = fullReport();
    if (!r) return showToast('Open data and choose an analysis first', 'err');
    if (kind === 'md') saveFile({ ext: '.md', typeLabel: 'Markdown', title: 'Save report as Markdown', content: r.markdown, what: 'the Markdown report' });
    else saveFile({ ext: '.html', typeLabel: 'HTML report', title: 'Save report', content: r.html, what: 'the report' });
  };
  const saveData = () => {
    if (!canonical) return showToast('Open data and choose an analysis first', 'err');
    saveFile({ ext: '.csv', typeLabel: 'CSV', title: 'Save the analysed data', content: canonical, what: `the analysed data (SHA-256 ${dataHash.slice(0, 12)}…)` });
  };
  const copy = (what) => {
    if (!report || report.error) return showToast('Open data and choose an analysis first', 'err');
    const r = what === 'hash' ? null : fullReport();
    const text = what === 'hash' ? dataHash : what === 'bibtex' ? r.bibtex : what === 'citation' ? r.citation : r.apa;
    copyText(hostDoc, text).then(() => showToast(what === 'apa' ? 'Copied the APA results' : what === 'bibtex' ? 'Copied the BibTeX entry' : what === 'hash' ? 'Copied the data SHA-256' : 'Copied the data citation'));
  };
  const print = () => {
    const f = frameRef.current;
    if (!f || !report || report.error) return showToast('Open data and choose an analysis first', 'err');
    try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) { showToast(`Couldn’t print: ${errMsg(e)}`, 'err'); }
  };

  // Keep the preview's scroll position when the report is rebuilt.
  const onFrameLoad = () => { try { frameRef.current.contentWindow.scrollTo(0, scrollRef.current); } catch (_) { /* fresh */ } };
  const rememberScroll = () => { try { scrollRef.current = frameRef.current.contentWindow.scrollY; } catch (_) { /* none */ } };
  if (frameRef.current) rememberScroll();

  // Keyboard: ⌘O open, ⌘S save report, ⇧⌘C copy APA.
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'o') { e.preventDefault(); openDialog(); } else if (k === 's') { e.preventDefault(); saveReport(e.shiftKey ? 'md' : 'html'); }
    };
    hostDoc.addEventListener('keydown', onKey, true);
    return () => hostDoc.removeEventListener('keydown', onKey, true);
  });

  // Test hooks.
  useEffect(() => {
    win.__anova = {
      state: () => ({ setup: fullSetup, error: run && run.error, reportError: report && report.error, apa: report && report.apa, title: report && report.title, dataHash, fileHash: source && source.fileSha256, source: source && { name: source.name, sheets: source.sheets.map((s) => s.name) }, columns: info.map((c) => c.name) }),
      openPath, openSample: (id) => openSample(samples.find((s) => s.id === id)), openPasted, setSetup: patchSetup, setOptions: (o) => setOptions((x) => ({ ...x, ...o })), setMeta: (m) => setMeta((x) => ({ ...x, ...m })),
      report: () => fullReport(), canonical: () => canonical,
    };
  });

  const design = setup && setup.design;
  const result = run && run.ok && run.ok.result;
  const numberCols = (c) => c.kind === 'number';
  const statusText = result ? `${DESIGNS.find((d) => d[0] === design)[1]} ANOVA · ${result.design === 'repeated' ? `${result.n} subjects × ${result.k} conditions` : `N = ${result.design === 'one-way' ? result.anova.N : result.N}`}` : '';

  // ── Render ──
  const toolbar = (
    <div className="av-toolbar">
      <div className="av-doc">
        <div className="av-doc-icon"><Icon name="query_stats" /></div>
        <div className="av-doc-text">
          <div className="av-doc-name">{source ? source.name : 'ANOVA'}</div>
          <div className="av-doc-path">{source ? (source.path ? tildify(source.path) : source.sample ? 'Sample data' : source.format) : 'Analysis of variance'}</div>
        </div>
      </div>
      <div className="av-group">
        <button type="button" className="av-btn" data-action="open" onClick={openDialog} title={`Open a data file (${MOD}O)`}><Icon name="folder_open" />Open</button>
        <button type="button" className="av-btn" data-action="paste" onClick={() => setPasteOpen(true)} title="Paste a table from a spreadsheet"><Icon name="content_paste" />Paste</button>
        <span className="av-anchor" ref={(el) => { menuAnchors.current.samples = el; }}>
          <button type="button" className="av-btn" data-action="samples" onClick={() => setMenu(menu === 'samples' ? null : 'samples')}><Icon name="science" />Samples<Icon name="expand_more" className="sm" /></button>
          {menu === 'samples' ? <Menu anchor={menuAnchors.current.samples} onClose={() => setMenu(null)} items={samples.map((s) => ({ label: s.name, hint: `${DESIGNS.find((d) => d[0] === s.design)[1]} · ${s.description}`, icon: 'dataset', action: `sample-${s.id}`, run: () => openSample(s) }))} /> : null}
        </span>
      </div>
      <div className="av-spacer" />
      <div className="av-group">
        <span className="av-anchor" ref={(el) => { menuAnchors.current.cite = el; }}>
          <button type="button" className="av-btn" data-action="copy" disabled={!report || !!report.error} onClick={() => setMenu(menu === 'cite' ? null : 'cite')}><Icon name="content_copy" />Copy<Icon name="expand_more" className="sm" /></button>
          {menu === 'cite' ? <Menu anchor={menuAnchors.current.cite} onClose={() => setMenu(null)} items={[
            { label: 'APA results', hint: 'The summary sentences, for the Results section', icon: 'format_quote', action: 'copy-apa', run: () => copy('apa') },
            { label: 'Data citation', hint: 'APA reference with the SHA-256', icon: 'menu_book', action: 'copy-citation', run: () => copy('citation') },
            { label: 'BibTeX', icon: 'code', action: 'copy-bibtex', run: () => copy('bibtex') },
            { label: 'Data SHA-256', icon: 'fingerprint', action: 'copy-hash', run: () => copy('hash') },
          ]} /> : null}
        </span>
        <span className="av-anchor" ref={(el) => { menuAnchors.current.save = el; }}>
          <button type="button" className="av-btn primary" data-action="save" disabled={!report || !!report.error} onClick={() => setMenu(menu === 'save' ? null : 'save')}><Icon name="download" />Save<Icon name="expand_more" className="sm" /></button>
          {menu === 'save' ? <Menu anchor={menuAnchors.current.save} onClose={() => setMenu(null)} items={[
            { label: 'Report (HTML)', hint: `Opens in any browser · ${MOD}S`, icon: 'description', action: 'save-html', run: () => saveReport('html') },
            { label: 'Report (Markdown)', hint: 'Formulas as LaTeX', icon: 'article', action: 'save-md', run: () => saveReport('md') },
            { divider: true },
            { label: 'Analysed data (CSV)', hint: 'The table the data hash identifies', icon: 'table_view', action: 'save-data', run: saveData },
          ]} /> : null}
        </span>
        <button type="button" className="av-icon-btn" data-action="print" disabled={!report || !!report.error} onClick={print} title="Print or save as PDF"><Icon name="print" /></button>
      </div>
    </div>
  );

  if (!source) {
    return (
      <div className="av-app">
        {toolbar}
        <div className="av-welcome">
          <div className="av-hero">
            <div className="av-hero-icon"><Icon name="query_stats" /></div>
            <h1>Analysis of variance</h1>
            <p>Open your data, choose the design, and get a report for your paper: APA results, tables, charts, assumption checks, post hoc tests, every formula with your numbers, and a citation of the data with its SHA-256.</p>
            <div className="av-hero-actions">
              <button type="button" className="av-btn primary big" data-action="open-big" onClick={openDialog}><Icon name="folder_open" />Open a data file…</button>
              <button type="button" className="av-btn big" data-action="paste-big" onClick={() => setPasteOpen(true)}><Icon name="content_paste" />Paste a table</button>
            </div>
            <p className="av-formats">CSV, TSV, Excel (.xlsx), OpenDocument (.ods) and JSON. The data stay on this computer.</p>
          </div>
          <div className="av-samples">
            <div className="av-samples-title">Or try a sample</div>
            <div className="av-sample-grid">
              {samples.map((s) => (
                <button type="button" key={s.id} className="av-sample" data-sample={s.id} onClick={() => openSample(s)}>
                  <span className="av-sample-design">{DESIGNS.find((d) => d[0] === s.design)[1]} ANOVA</span>
                  <span className="av-sample-name">{s.name}</span>
                  <span className="av-sample-desc">{s.description}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        {pasteOpen ? <PasteDialog onCancel={() => setPasteOpen(false)} onOk={openPasted} /> : null}
        {busy ? <div className="av-busy"><span className="av-spin" />{busy}</div> : null}
        {toast ? <div className={`av-toast ${toast.kind}`} role="status">{toast.text}</div> : null}
      </div>
    );
  }

  // Columns of numbers that can be groups or conditions; the subject column isn't one.
  const wideCols = info.filter((c) => numberCols(c) && !(design === 'repeated' && c.name === setup?.subject));
  return (
    <div className="av-app">
      {toolbar}
      <div className="av-main">
        <aside className="av-side">
          <div className="av-side-tabs"><Seg label="Panel" value={panel} onChange={setPanel} options={[['analysis', 'Analysis'], ['report', 'Report']]} /></div>
          <div className="av-side-scroll">
            {panel === 'analysis' ? (
              <>
                <section className="av-card">
                  <div className="av-card-title"><Icon name="table" />Data</div>
                  {source.sheets.length > 1 ? (
                    <Field label="Sheet"><select className="av-select" data-role="sheet" value={sheetIx} onChange={(e) => setSheetIx(Number(e.target.value))}>{source.sheets.map((s, i) => <option key={i} value={i}>{s.name || `Sheet ${i + 1}`}</option>)}</select></Field>
                  ) : null}
                  <Field label="First row">
                    <Seg label="First row" value={headerMode} onChange={setHeaderMode} options={[['auto', 'Detect'], ['yes', 'Header'], ['no', 'Data']]} />
                  </Field>
                  {table ? <div className="av-meta">{plural(table.rows, 'row')} · {plural(table.columns.length, 'column')}{run && run.ok && run.ok.dataset.excluded ? ` · ${run.ok.dataset.excluded} left out` : ''}</div> : null}
                  {tableState && tableState.error ? <div className="av-error">{tableState.error}</div> : null}
                </section>
                {table && setup ? (
                  <section className="av-card">
                    <div className="av-card-title"><Icon name="functions" />Design</div>
                    <Seg label="Design" value={design} onChange={changeDesign} options={DESIGNS} />
                    <div className="av-hint block">{DESIGN_HELP[design]}</div>
                    {design !== 'two-way' ? (
                      <Field label="Layout">
                        <Seg label="Layout" value={setup.layout} onChange={changeLayout} options={design === 'repeated' ? [['wide', 'A column per condition'], ['long', 'Subject, condition, value']] : [['long', 'Value + group columns'], ['wide', 'A column per group']]} />
                      </Field>
                    ) : null}
                    {design === 'one-way' && setup.layout === 'long' ? (
                      <>
                        <Field label="Dependent variable (numbers)"><ColumnSelect role="dv" info={info} filter={numberCols} value={setup.dv} onChange={(v) => patchSetup({ dv: v })} /></Field>
                        <Field label="Factor (the groups)"><ColumnSelect role="factor" info={info} value={setup.factor} onChange={(v) => patchSetup({ factor: v })} /></Field>
                      </>
                    ) : null}
                    {design === 'two-way' ? (
                      <>
                        <Field label="Dependent variable (numbers)"><ColumnSelect role="dv" info={info} filter={numberCols} value={setup.dv} onChange={(v) => patchSetup({ dv: v })} /></Field>
                        <Field label="Factor A"><ColumnSelect role="factor" info={info} value={setup.factor} onChange={(v) => patchSetup({ factor: v })} /></Field>
                        <Field label="Factor B"><ColumnSelect role="factorB" info={info} value={setup.factorB} onChange={(v) => patchSetup({ factorB: v })} /></Field>
                      </>
                    ) : null}
                    {design === 'repeated' && setup.layout === 'long' ? (
                      <>
                        <Field label="Subject"><ColumnSelect role="subject" info={info} value={setup.subject} onChange={(v) => patchSetup({ subject: v })} /></Field>
                        <Field label="Condition (within-subject factor)"><ColumnSelect role="condition" info={info} value={setup.condition} onChange={(v) => patchSetup({ condition: v })} /></Field>
                        <Field label="Dependent variable (numbers)"><ColumnSelect role="dv" info={info} filter={numberCols} value={setup.dv} onChange={(v) => patchSetup({ dv: v })} /></Field>
                      </>
                    ) : null}
                    {setup.layout === 'wide' && design !== 'two-way' ? (
                      <>
                        <div className="av-label">{design === 'repeated' ? 'Conditions (columns of numbers)' : 'Groups (columns of numbers)'}</div>
                        <div className="av-checks" data-role="columns">
                          {wideCols.length ? wideCols.map((c) => (
                            <label key={c.name} className="av-check"><input type="checkbox" checked={(setup.columns || []).includes(c.name)} onChange={() => toggleColumn(c.name)} /><span>{c.name}</span><span className="av-check-n">n = {c.numbers}</span></label>
                          )) : <div className="av-hint">No column holds only numbers.</div>}
                        </div>
                        {design === 'repeated' ? <Field label="Subject ID (optional)"><ColumnSelect role="subject" info={info} filter={(c) => !(setup.columns || []).includes(c.name)} value={setup.subject} empty="Row number" onChange={(v) => patchSetup({ subject: v })} /></Field> : null}
                        <Field label="Name of the measure"><input className="av-input" data-role="dvLabel" placeholder="Value" value={setup.dvLabel || ''} onChange={(e) => patchSetup({ dvLabel: e.target.value })} /></Field>
                        <Field label={design === 'repeated' ? 'Name of the within-subject factor' : 'Name of the factor'}>
                          {design === 'repeated'
                            ? <input className="av-input" data-role="within" placeholder="Condition" value={setup.within || ''} onChange={(e) => patchSetup({ within: e.target.value })} />
                            : <input className="av-input" data-role="factorLabel" placeholder="Group" value={setup.factorLabel || ''} onChange={(e) => patchSetup({ factorLabel: e.target.value })} />}
                        </Field>
                      </>
                    ) : null}
                  </section>
                ) : null}
                {setup ? (
                  <section className="av-card">
                    <div className="av-card-title"><Icon name="tune" />Options</div>
                    <Field label="Significance level (α)">
                      <Seg label="Significance level" value={String(options.alpha)} onChange={(v) => setOptions((o) => ({ ...o, alpha: Number(v) }))} options={[['0.01', '.01'], ['0.05', '.05'], ['0.1', '.10']]} />
                    </Field>
                    <Field label="Post hoc comparisons">
                      <select className="av-select" data-role="posthoc" value={options.posthoc && POSTHOC[design].some((p) => p[0] === options.posthoc) ? options.posthoc : POSTHOC[design][0][0]} onChange={(e) => setOptions((o) => ({ ...o, posthoc: e.target.value }))}>
                        {POSTHOC[design].map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                      </select>
                    </Field>
                    {design === 'two-way' ? (
                      <Field label="Sums of squares" hint="Type III is SPSS’s default; Type II is car::Anova’s. They agree when the design is balanced.">
                        <Seg label="Sums of squares" value={String(options.ssType)} onChange={(v) => setOptions((o) => ({ ...o, ssType: Number(v) }))} options={[['3', 'Type III'], ['2', 'Type II']]} />
                      </Field>
                    ) : null}
                    {design === 'repeated' ? (
                      <Field label="Sphericity correction" hint="Automatic: none if Mauchly’s test passes; otherwise Greenhouse–Geisser when ε < .75, else Huynh–Feldt.">
                        <select className="av-select" data-role="correction" value={options.correction} onChange={(e) => setOptions((o) => ({ ...o, correction: e.target.value }))}>
                          <option value="auto">Automatic</option><option value="gg">Greenhouse–Geisser</option><option value="hf">Huynh–Feldt</option><option value="none">None</option>
                        </select>
                      </Field>
                    ) : null}
                  </section>
                ) : null}
              </>
            ) : (
              <>
                <section className="av-card">
                  <div className="av-card-title"><Icon name="edit_note" />Report</div>
                  <Field label="Title"><input className="av-input" data-role="title" placeholder={report && !report.error ? report.title : 'ANOVA report'} value={meta.title} onChange={(e) => setMeta((m) => ({ ...m, title: e.target.value }))} /></Field>
                  <Field label="Author"><input className="av-input" data-role="author" placeholder="Your name" value={meta.author} onChange={(e) => setMeta((m) => ({ ...m, author: e.target.value }))} /></Field>
                  <Field label="Institution"><input className="av-input" data-role="institution" placeholder="University, department" value={meta.institution} onChange={(e) => setMeta((m) => ({ ...m, institution: e.target.value }))} /></Field>
                  <Field label="Notes"><textarea className="av-input" rows={3} data-role="notes" placeholder="Anything to add under Method" value={meta.notes} onChange={(e) => setMeta((m) => ({ ...m, notes: e.target.value }))} /></Field>
                </section>
                <section className="av-card">
                  <div className="av-card-title"><Icon name="menu_book" />Data citation</div>
                  <Field label="Title of the data set"><input className="av-input" data-role="datasetTitle" value={meta.datasetTitle} onChange={(e) => setMeta((m) => ({ ...m, datasetTitle: e.target.value }))} /></Field>
                  <Field label="Author(s)" hint="As in a reference list: Last, F. M., & Last, F."><input className="av-input" data-role="datasetAuthor" value={meta.datasetAuthor} onChange={(e) => setMeta((m) => ({ ...m, datasetAuthor: e.target.value }))} /></Field>
                  <Field label="Year"><input className="av-input" data-role="datasetYear" value={meta.datasetYear} onChange={(e) => setMeta((m) => ({ ...m, datasetYear: e.target.value }))} /></Field>
                  <Field label="Source" hint="Publisher, repository or DOI / URL"><input className="av-input" data-role="datasetSource" value={meta.datasetSource} onChange={(e) => setMeta((m) => ({ ...m, datasetSource: e.target.value }))} /></Field>
                  {dataHash ? <div className="av-hash"><span className="av-label">Data SHA-256</span><code>{dataHash}</code></div> : null}
                </section>
                <section className="av-card">
                  <div className="av-card-title"><Icon name="checklist" />Sections</div>
                  <div className="av-checks" data-role="sections">
                    {SECTIONS.map(([k, label]) => (
                      <label key={k} className="av-check"><input type="checkbox" data-section={k} checked={!!sections[k]} onChange={() => setSections((s) => ({ ...s, [k]: !s[k] }))} /><span>{label}</span></label>
                    ))}
                  </div>
                </section>
              </>
            )}
          </div>
        </aside>
        <main className="av-pane">
          <div className="av-pane-tabs">
            <Seg label="View" value={tab} onChange={setTab} options={[['report', 'Report'], ['data', 'Data']]} />
            <div className="av-spacer" />
            {run && run.ok ? <span className="av-pill" data-status="summary">{statusText}</span> : null}
          </div>
          {tab === 'report' ? (
            run && run.error ? (
              <div className="av-problem" data-status="error"><Icon name="error" /><div><div className="av-problem-title">This analysis can’t run yet</div><div>{run.error}</div></div></div>
            ) : report && report.error ? (
              <div className="av-problem" data-status="error"><Icon name="error" /><div><div className="av-problem-title">The report failed</div><div>{report.error}</div></div></div>
            ) : report ? (
              <iframe ref={frameRef} className="av-frame" title="Report" sandbox="allow-same-origin allow-modals" srcDoc={report.html} onLoad={onFrameLoad} />
            ) : <div className="av-problem quiet"><span className="av-spin" />Computing…</div>
          ) : (
            <DataView table={table} roles={roleMap(fullSetup)} />
          )}
        </main>
      </div>
      <div className="av-status">
        <span>{source.sheets.length > 1 ? `${source.sheets[sheetIx].name} · ` : ''}{source.format}{source.bytes ? ` · ${bytesText(source.bytes)}` : ''}</span>
        <span className="av-spacer" />
        {dataHash ? <span className="av-status-hash" title={`SHA-256 of the analysed data: ${dataHash}`}>data <code>{dataHash.slice(0, 12)}</code></span> : null}
      </div>
      {pasteOpen ? <PasteDialog onCancel={() => setPasteOpen(false)} onOk={openPasted} /> : null}
      {busy ? <div className="av-busy"><span className="av-spin" />{busy}</div> : null}
      {toast ? <div className={`av-toast ${toast.kind}`} role="status">{toast.text}</div> : null}
    </div>
  );
}

// Whether a setup's columns all exist in a table.
function setupFits(tbl, s) {
  if (!s) return false;
  const names = new Set(tbl.columns.map((c) => c.name));
  return [s.dv, s.factor, s.factorB, s.subject, s.condition, ...(s.columns || [])].filter(Boolean).every((n) => names.has(n));
}

function roleMap(s) {
  if (!s) return {};
  const m = {};
  const put = (n, r) => { if (n) m[n] = r; };
  put(s.dv, 'DV'); put(s.factor, s.design === 'two-way' ? 'A' : 'Factor'); put(s.factorB, 'B'); put(s.subject, 'Subject'); put(s.condition, 'Condition');
  if (s.layout === 'wide') for (const c of s.columns || []) m[c] = s.design === 'repeated' ? 'Condition' : 'Group';
  return m;
}

function DataView({ table, roles }) {
  if (!table) return <div className="av-problem quiet">No table.</div>;
  const shown = Math.min(table.rows, 1000);
  return (
    <div className="av-data">
      <table className="av-grid">
        <thead><tr><th className="rn">#</th>{table.columns.map((c) => <th key={c.name} className={roles[c.name] ? 'used' : ''}>{c.name}{roles[c.name] ? <span className="av-role">{roles[c.name]}</span> : null}</th>)}</tr></thead>
        <tbody>
          {Array.from({ length: shown }, (_, i) => (
            <tr key={i}><td className="rn">{i + 1}</td>{table.columns.map((c) => <td key={c.name} className={roles[c.name] ? 'used' : ''}>{c.values[i]}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {table.rows > shown ? <div className="av-more">The first {shown.toLocaleString()} of {table.rows.toLocaleString()} rows.</div> : null}
    </div>
  );
}

function PasteDialog({ onCancel, onOk }) {
  const [text, setText] = useState('');
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.focus(); }, []);
  return (
    <div className="av-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="av-dialog" role="dialog" aria-label="Paste data">
        <div className="av-dialog-title">Paste a table</div>
        <div className="av-hint block">Copy cells from a spreadsheet (with the header row) and paste them here. Tab-, comma- and semicolon-separated text all work.</div>
        <textarea ref={ref} className="av-input mono" rows={12} data-role="paste" value={text} onChange={(e) => setText(e.target.value)} placeholder={'score\tgroup\n12\tA\n15\tB\n…'} onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) onOk(text); }} />
        <div className="av-dialog-actions">
          <button type="button" className="av-btn" data-action="cancel" onClick={onCancel}>Cancel</button>
          <button type="button" className="av-btn primary" data-action="use-paste" disabled={!text.trim()} onClick={() => onOk(text)}>Use this data</button>
        </div>
      </div>
    </div>
  );
}

// ── Styles ──────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the --vs-* tokens of Settings, Files and Spreadsheet). The window paints the
   frosted material; this page is transparent. data-appearance follows platform.host.appearance$. */
:root {
  --vs-font: ${FONT};
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.08);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.9);
  --vs-dialog-bg: rgba(54, 54, 60, 0.95);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --accent-soft: rgba(10, 132, 255, 0.24);
  --err: #ff9f97;
  --grid-bg: rgba(0, 0, 0, 0.16);
  --head-bg: rgba(72, 72, 80, 0.96);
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
  --vs-separator: rgba(0, 0, 0, 0.075);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.94);
  --vs-dialog-bg: rgba(246, 246, 249, 0.97);
  --accent: #007aff;
  --accent-soft: rgba(0, 122, 255, 0.13);
  --err: #c5221f;
  --grid-bg: rgba(255, 255, 255, 0.55);
  --head-bg: rgba(244, 244, 247, 0.97);
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button, input, textarea, select { font-family: inherit; font-size: 13px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; font-size: 18px; line-height: 1;
  letter-spacing: normal; text-transform: none; display: inline-block; white-space: nowrap; direction: ltr;
  -webkit-font-smoothing: antialiased; font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none;
  width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
.ms.sm { font-size: 16px; margin-left: -2px; opacity: 0.7; }
.av-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.av-spacer { flex: 1; }

.av-toolbar { display: flex; align-items: center; gap: 10px; padding: 12px 14px 10px; flex-shrink: 0; min-width: 0; }
.av-doc { display: flex; align-items: center; gap: 10px; min-width: 0; max-width: 260px; margin-right: 4px; }
.av-doc-icon { display: grid; place-items: center; width: 32px; height: 32px; flex-shrink: 0; border-radius: 9px; background: linear-gradient(180deg, #7d6bf0, #4f3cc9); color: #fff; box-shadow: inset 0 0 0 1px rgba(255,255,255,.2), 0 2px 6px rgba(0,0,0,.18); }
.av-doc-icon .ms { font-size: 20px; }
.av-doc-text { min-width: 0; }
.av-doc-name { overflow: hidden; font-size: 13.5px; font-weight: 600; white-space: nowrap; text-overflow: ellipsis; }
.av-doc-path { overflow: hidden; color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; text-overflow: ellipsis; }
.av-group { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
.av-anchor { position: relative; display: inline-flex; }
.av-btn {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border: 0; border-radius: 999px;
  background: var(--vs-fill); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; white-space: nowrap;
  font-weight: 500; transition: background .15s;
}
.av-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.av-btn:disabled { opacity: .4; cursor: default; }
.av-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.av-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
.av-btn.big { height: 38px; padding: 0 18px; font-size: 14px; }
.av-icon-btn { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 999px; background: var(--vs-fill); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; }
.av-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.av-icon-btn:disabled { opacity: .4; cursor: default; }

.av-menu { position: absolute; top: calc(100% + 6px); left: 0; z-index: 50; min-width: 240px; max-width: 360px; padding: 6px; border-radius: 14px; background: var(--vs-menu-bg); backdrop-filter: blur(30px) saturate(1.6); -webkit-backdrop-filter: blur(30px) saturate(1.6); box-shadow: 0 0 0 1px var(--vs-stroke), 0 18px 40px rgba(0,0,0,.32); animation: av-pop .14s var(--vs-ease); }
.av-group:last-child .av-menu { left: auto; right: 0; }
@keyframes av-pop { from { opacity: 0; transform: translateY(-4px) scale(.98); } }
.av-menu-item { display: flex; align-items: flex-start; gap: 10px; width: 100%; padding: 8px 10px; border: 0; border-radius: 9px; background: none; text-align: left; cursor: pointer; }
.av-menu-item:hover { background: var(--accent); color: #fff; }
.av-menu-item:hover .av-menu-hint { color: rgba(255,255,255,.8); }
.av-menu-item .ms { margin-top: 1px; }
.av-menu-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.av-menu-text > span:first-child { font-weight: 500; }
.av-menu-hint { color: var(--vs-text-3); font-size: 11.5px; line-height: 1.35; }
.av-menu-sep { height: 1px; margin: 5px 8px; background: var(--vs-separator); }

.av-main { flex: 1; display: flex; min-height: 0; gap: 10px; padding: 0 12px 0 12px; }
.av-side { width: 300px; flex-shrink: 0; display: flex; flex-direction: column; min-height: 0; }
.av-side-tabs { padding: 2px 0 8px; }
.av-side-tabs .av-seg { width: 100%; }
.av-side-scroll { flex: 1; overflow-y: auto; padding: 0 2px 14px; display: flex; flex-direction: column; gap: 10px; }
.av-card { padding: 12px 12px 6px; border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.av-card-title { display: flex; align-items: center; gap: 7px; margin-bottom: 10px; font-size: 12.5px; font-weight: 650; color: var(--vs-text); }
.av-card-title .ms { font-size: 17px; color: var(--vs-text-2); }
.av-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; }
.av-label { font-size: 11.5px; font-weight: 500; color: var(--vs-text-2); }
.av-hint { font-size: 11.5px; line-height: 1.4; color: var(--vs-text-3); }
.av-hint.block { margin: -2px 0 10px; }
.av-meta { margin: -2px 0 8px; font-size: 11.5px; color: var(--vs-text-3); }
.av-select, .av-input { width: 100%; min-height: 30px; padding: 5px 10px; border: 0; border-radius: 9px; background: var(--vs-recessed); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); outline: none; }
.av-select { appearance: none; -webkit-appearance: none; padding-right: 28px; background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%); background-position: calc(100% - 15px) 13px, calc(100% - 10px) 13px; background-size: 5px 5px; background-repeat: no-repeat; }
.av-select option { color: #000; }
.av-input:focus, .av-select:focus { box-shadow: inset 0 0 0 1px var(--accent), 0 0 0 3px var(--accent-soft); }
textarea.av-input { resize: vertical; line-height: 1.45; }
.av-input.mono { font-family: var(--mono); font-size: 12px; }
.av-seg { display: inline-flex; padding: 2px; border-radius: 10px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); gap: 2px; }
.av-field .av-seg, .av-card > .av-seg { width: 100%; }
.av-seg button { flex: 1; min-height: 26px; padding: 3px 8px; border: 0; border-radius: 8px; background: none; color: var(--vs-text-2); font-size: 12px; font-weight: 500; cursor: pointer; line-height: 1.2; }
.av-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0,0,0,.14), inset 0 0 0 .5px var(--vs-stroke); }
.av-card > .av-seg { margin-bottom: 8px; }
.av-checks { display: flex; flex-direction: column; gap: 2px; margin: 4px 0 10px; }
.av-check { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border-radius: 8px; cursor: pointer; }
.av-check:hover { background: var(--vs-fill-2); }
.av-check input { accent-color: var(--accent); margin: 0; }
.av-check span:first-of-type { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.av-check-n { color: var(--vs-text-3); font-size: 11.5px; }
.av-error { margin-bottom: 8px; color: var(--err); font-size: 12px; }
.av-hash { margin: 2px 0 10px; display: flex; flex-direction: column; gap: 4px; }
.av-hash code { font-family: var(--mono); font-size: 11px; word-break: break-all; color: var(--vs-text-2); }

.av-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.av-pane-tabs { display: flex; align-items: center; gap: 8px; padding: 2px 0 8px; }
.av-pill { padding: 4px 10px; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.av-frame { flex: 1; width: 100%; min-height: 0; border: 0; border-radius: 14px; background: transparent; }
.av-problem { display: flex; gap: 12px; align-items: flex-start; margin: 4px 0; padding: 16px 18px; border-radius: 14px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); line-height: 1.5; }
.av-problem .ms { color: var(--err); font-size: 22px; }
.av-problem-title { font-weight: 600; margin-bottom: 2px; }
.av-problem.quiet { align-items: center; color: var(--vs-text-2); }
.av-data { flex: 1; overflow: auto; border-radius: 14px; background: var(--grid-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.av-grid { border-collapse: separate; border-spacing: 0; font-size: 12.5px; font-variant-numeric: tabular-nums; min-width: 100%; }
.av-grid th, .av-grid td { padding: 5px 12px; border-bottom: 1px solid var(--vs-separator); white-space: nowrap; text-align: left; max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
.av-grid th { position: sticky; top: 0; z-index: 1; background: var(--head-bg); font-weight: 600; }
.av-grid .rn { color: var(--vs-text-3); text-align: right; width: 1%; }
.av-grid td.used { background: var(--accent-soft); }
.av-role { margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: var(--accent); color: #fff; font-size: 10.5px; font-weight: 600; }
.av-more { padding: 8px 12px; color: var(--vs-text-3); font-size: 12px; }
.av-status { display: flex; align-items: center; gap: 10px; padding: 6px 16px 8px; color: var(--vs-text-3); font-size: 11.5px; flex-shrink: 0; }
.av-status code { font-family: var(--mono); font-size: 11px; }

.av-welcome { flex: 1; overflow-y: auto; display: flex; flex-direction: column; align-items: center; gap: 26px; padding: 24px 24px 30px; }
.av-hero { max-width: 620px; text-align: center; margin-top: 18px; }
.av-hero-icon { display: inline-grid; place-items: center; width: 64px; height: 64px; border-radius: 18px; background: linear-gradient(180deg, #7d6bf0, #4f3cc9); color: #fff; box-shadow: inset 0 0 0 1px rgba(255,255,255,.22), 0 8px 24px rgba(79,60,201,.35); }
.av-hero-icon .ms { font-size: 36px; }
.av-hero h1 { margin: 16px 0 8px; font-size: 24px; font-weight: 700; letter-spacing: -.01em; }
.av-hero p { margin: 0 auto; color: var(--vs-text-2); font-size: 14px; line-height: 1.55; }
.av-hero-actions { display: flex; justify-content: center; gap: 10px; margin: 20px 0 12px; flex-wrap: wrap; }
.av-formats { font-size: 12px !important; color: var(--vs-text-3) !important; }
.av-samples { width: 100%; max-width: 760px; }
.av-samples-title { margin: 0 0 10px 4px; color: var(--vs-text-2); font-size: 12px; font-weight: 600; }
.av-sample-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
.av-sample { display: flex; flex-direction: column; gap: 4px; padding: 14px; border: 0; border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); text-align: left; cursor: pointer; transition: background .15s, transform .15s var(--vs-ease); }
.av-sample:hover { background: var(--vs-fill-2); transform: translateY(-1px); }
.av-sample-design { color: var(--accent); font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: .04em; }
.av-sample-name { font-size: 14px; font-weight: 600; }
.av-sample-desc { color: var(--vs-text-2); font-size: 12px; line-height: 1.4; }

.av-overlay { position: absolute; inset: 0; z-index: 60; display: grid; place-items: center; background: rgba(0,0,0,.18); animation: av-fade .15s; }
@keyframes av-fade { from { opacity: 0; } }
.av-dialog { width: min(calc(100vw - 40px), 560px); padding: 18px; border-radius: 20px; background: var(--vs-dialog-bg); backdrop-filter: blur(30px) saturate(1.6); -webkit-backdrop-filter: blur(30px) saturate(1.6); box-shadow: 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0,0,0,.4); animation: av-pop .16s var(--vs-ease); }
.av-dialog-title { font-size: 15px; font-weight: 650; margin-bottom: 8px; }
.av-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.av-busy { position: absolute; left: 50%; bottom: 40px; transform: translateX(-50%); z-index: 70; display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 999px; background: var(--vs-menu-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 8px 24px rgba(0,0,0,.25); }
.av-spin { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--vs-text-3); border-top-color: var(--accent); animation: av-spin .8s linear infinite; flex-shrink: 0; }
@keyframes av-spin { to { transform: rotate(360deg); } }
.av-toast { position: absolute; left: 50%; bottom: 40px; transform: translateX(-50%); z-index: 80; max-width: min(560px, calc(100% - 40px)); padding: 9px 16px; border-radius: 12px; background: var(--vs-menu-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0,0,0,.3); backdrop-filter: blur(24px); -webkit-backdrop-filter: blur(24px); animation: av-pop .16s var(--vs-ease); line-height: 1.45; }
.av-toast.err { box-shadow: 0 0 0 1px var(--err), 0 10px 30px rgba(0,0,0,.3); }
`;

// ── Window ──────────────────────────────────────────────────────────────────
const run = (body, props, filepath) => {
  const path = typeof filepath === 'string' ? filepath : '';
  if (!body) {
    if (path) platform.host.openWindow('ui.anova', path); else platform.host.openWindow('ui.anova');
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.(path ? `${baseName(path)} – ANOVA` : 'ANOVA');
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
  try { mods(); } catch (e) {
    container.textContent = `ANOVA couldn’t load its modules: ${errMsg(e)}`;
    return;
  }
  root.render(<App props={props} hostDoc={doc} initialPath={path} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1180, vw - 16), height = Math.min(780, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.anova', run, {
  title: 'ANOVA',
  icon: 'query_stats',
  description: 'Analysis of variance for research papers: one-way, two-way and repeated measures, with a report, formulas and a citable data hash.',
  category: 'Data',
  fileExtensions: ['.csv', '.tsv', '.xlsx', '.ods'],
});
