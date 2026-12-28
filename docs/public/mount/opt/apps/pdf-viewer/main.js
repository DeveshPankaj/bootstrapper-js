// PDF Viewer (command ui.pdf-viewer): PDF files from the vfs, drawn by Mozilla's PDF.js.
//
// - PDF.js 6.5.438 is vendored in docs/public/vendor/pdfjs/<version>/ (scripts/vendor-pdfjs.mjs)
//   and fetched with Subresource Integrity, so only those exact bytes run. The API and the viewer
//   components load once per page; every open document gets its own worker, ended when the
//   document closes.
// - A PDF is untrusted data: no PDF scripts (no scripting manager), no XFA forms, form fields drawn
//   but not editable, and links leave only as http(s) / mailto in a new tab without an opener.
// - The window keeps each file's page and zoom in ~/.local/share/pdf-viewer/state.json, follows
//   changes to the file, and finds text (⌘F), with pages or the outline in a side bar.
const platform = window.platform;
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useCallback } = React;
const fs = platform.host.getFS();
const pathPolicy = platform.host.pathPolicy;

const PDFJS_BASE = '/public/vendor/pdfjs/6.5.438';
const PDFJS_LIB_SRI = 'sha384-6MTG6VynDVMfHzijur0VKc9BdrA6HaXHZd+pK6iGWh2acDj3CibR0CRwHizMoy1N';
const PDFJS_WORKER_SRI = 'sha384-/+r9qqXFj/8aZJ0d2yiuf6sqAR9T1UyN6NdZoI8cMvzccicdUNx62wDS8JsPedce';
const PDFJS_VIEWER_SRI = 'sha384-pmLPgvVnGFAA22SzckRG8vJhppTc348a+7BnIBYcey1riNYInJppj3uezhnV6A3J';
const PDFJS_CSS_SRI = 'sha384-JMAfmfZb3jJNY915HqouBeRvXbwv9J6mH0SQ5fpwf2CKEVh0IfB4DKvwIQ+3yiG7';

const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/pdf-viewer`;
const STATE_PATH = `${DATA_DIR}/state.json`;
const MAX_REMEMBERED = 50;   // files whose page and zoom are kept
const POLL_MS = 2000;        // how often the open file is checked for changes
const THUMB_W = 120;         // side bar page width, CSS px
const PRINT_DPI = 150;       // pages are printed as images drawn at this resolution (as PDF.js's own viewer does)
const PRINT_MAX_PIXELS = 16e6; // per page: bigger pages are drawn at a lower resolution
const PDF_EXTS = ['.pdf'];
const ZOOM_PRESETS = [
  ['auto', 'Automatic'], ['page-width', 'Page width'], ['page-fit', 'Whole page'],
  ['0.5', '50%'], ['0.75', '75%'], ['1', '100%'], ['1.25', '125%'], ['1.5', '150%'], ['2', '200%'], ['3', '300%'], ['4', '400%'],
];
const SAFE_LINK = /^(https?:|mailto:)/i;

const norm = (p) => pathPolicy.normalizePath(p);
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1) || p;
const parentOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
const isPdf = (p) => typeof p === 'string' && /\.pdf$/i.test(p);

// ── Saved state: page and zoom per file, and the side bar ───────────────────
let stateCache = null;
let saveTimer = null;
const readState = () => {
  if (stateCache) return stateCache;
  let v = {};
  try { v = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {}; } catch (_) { /* first run */ }
  stateCache = {
    files: v.files && typeof v.files === 'object' ? v.files : {},
    sidebar: v.sidebar === 'pages' || v.sidebar === 'outline' ? v.sidebar : null,
  };
  return stateCache;
};
const mkdirp = (dir) => {
  let cur = '';
  for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
};
const saveState = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { mkdirp(DATA_DIR); fs.writeFileSync(STATE_PATH, JSON.stringify(stateCache)); } catch (_) { /* best effort */ }
  }, 500);
};
const rememberFile = (path, view) => {
  const st = readState();
  st.files[path] = { page: view.page, scale: view.scale, at: Date.now() };
  const names = Object.keys(st.files);
  if (names.length > MAX_REMEMBERED) {
    names.sort((a, b) => (st.files[b].at || 0) - (st.files[a].at || 0));
    for (const old of names.slice(MAX_REMEMBERED)) delete st.files[old];
  }
  saveState();
};
const savedView = (path) => {
  const f = readState().files[path];
  if (!f) return null;
  const page = Number.isInteger(f.page) && f.page > 0 ? f.page : 1;
  const scale = ZOOM_PRESETS.some(([v]) => v === f.scale) || (Number(f.scale) > 0 && Number(f.scale) <= 10) ? String(f.scale) : 'auto';
  return { page, scale };
};

// ── PDF.js (once per page) ───────────────────────────────────────────────────
// The scripts are ES modules: import() them from blob: URLs of the integrity-checked text. A
// Function keeps the transpiler away from import(), which it would turn into require().
const nativeImport = new Function('url', 'return import(url)');
let pdfjsLoad = null;
const loadPdfjs = () => {
  if (!pdfjsLoad) {
    pdfjsLoad = (async () => {
      const get = async (file, integrity) => {
        const res = await fetch(`${PDFJS_BASE}/${file}`, { integrity });
        if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
        return res.text();
      };
      const [lib, viewer, worker, css] = await Promise.all([
        get('pdf.min.mjs', PDFJS_LIB_SRI), get('pdf_viewer.mjs', PDFJS_VIEWER_SRI),
        get('pdf.worker.min.mjs', PDFJS_WORKER_SRI), get('pdf_viewer.css', PDFJS_CSS_SRI),
      ]);
      const moduleUrl = (code) => URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const importText = async (code) => {
        const url = moduleUrl(code);
        try { return await nativeImport(url); } finally { URL.revokeObjectURL(url); }
      };
      const pdfjsLib = await importText(lib);
      globalThis.pdfjsLib = pdfjsLib; // pdf_viewer.mjs reads the API from there
      const components = await importText(viewer);
      // Kept for the page's life: each document starts its own worker from it.
      pdfjsLib.GlobalWorkerOptions.workerSrc = moduleUrl(worker);
      return { pdfjsLib, components, css };
    })().catch((e) => { pdfjsLoad = null; throw e; });
  }
  return pdfjsLoad;
};
const dataUrl = (dir) => new URL(`${PDFJS_BASE}/${dir}/`, platform.window.location.origin).href;

// ── Windows ──────────────────────────────────────────────────────────────────
// One window per file: opening a file that's already open brings its window to the front.
const liveWindows = new Set();
const reuseWindow = (target) => {
  for (const w of liveWindows) if (!w.attached()) liveWindows.delete(w);
  if (typeof target !== 'string' || !target) return undefined;
  let p;
  try { p = norm(target); } catch (_) { return undefined; }
  const w = [...liveWindows].find((x) => x.path() === p);
  return w ? w.pid : undefined;
};

// ── Small pieces ─────────────────────────────────────────────────────────────
const Icon = ({ name }) => <span className="pv-icon" aria-hidden="true">{name}</span>;
const Btn = ({ icon, label, action, onClick, disabled, pressed }) => (
  <button type="button" className={`pv-btn${pressed ? ' on' : ''}`} title={label} aria-label={label}
    data-action={action} onClick={onClick} disabled={disabled} aria-pressed={pressed === undefined ? undefined : !!pressed}>
    <Icon name={icon} />
  </button>
);

// A page in the side bar, drawn when it scrolls into view.
const Thumb = ({ pdf, n, ratio, rotation, current, onPick, observer }) => {
  const ref = useRef(null);
  const canvasRef = useRef(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => { setDrawn(false); }, [pdf, rotation]);
  useEffect(() => {
    const el = ref.current;
    if (!el || drawn || !observer) return undefined;
    el.__draw = async () => {
      if (el.__busy) return;
      el.__busy = true;
      try {
        const page = await pdf.getPage(n);
        const base = page.getViewport({ scale: 1, rotation: (page.rotate + rotation) % 360 });
        const dpr = el.ownerDocument.defaultView.devicePixelRatio || 1;
        const vp = page.getViewport({ scale: (THUMB_W / base.width) * dpr, rotation: (page.rotate + rotation) % 360 });
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = Math.round(vp.width);   // CSS width is fixed; the height follows the canvas
        canvas.height = Math.round(vp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        setDrawn(true);
      } catch (_) { /* the document closed meanwhile */ } finally { el.__busy = false; }
    };
    observer.observe(el);
    return () => observer.unobserve(el);
  }, [pdf, n, drawn, observer, rotation]);
  useEffect(() => { if (current) ref.current?.scrollIntoView({ block: 'nearest' }); }, [current]);
  return (
    <button type="button" ref={ref} className={`pv-thumb${current ? ' current' : ''}`} data-page={n}
      onClick={() => onPick(n)} aria-label={`Page ${n}`} aria-current={current ? 'page' : undefined}>
      <canvas ref={canvasRef} style={{ width: THUMB_W, height: drawn ? undefined : Math.round(THUMB_W * ratio) }} />
      <span className="pv-thumb-n">{n}</span>
    </button>
  );
};

const OutlineItems = ({ items, onPick, depth = 0 }) => (
  <ul className="pv-outline-list" role={depth ? 'group' : 'tree'}>
    {items.map((it, i) => <OutlineItem key={i} item={it} onPick={onPick} depth={depth} />)}
  </ul>
);
const OutlineItem = ({ item, onPick, depth }) => {
  const kids = Array.isArray(item.items) ? item.items : [];
  const [open, setOpen] = useState(depth === 0 && kids.length <= 12);
  return (
    <li role="treeitem" aria-expanded={kids.length ? open : undefined}>
      <div className="pv-outline-row" style={{ paddingLeft: 6 + depth * 14 }}>
        {kids.length
          ? <button type="button" className="pv-twisty" aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}><Icon name={open ? 'expand_more' : 'chevron_right'} /></button>
          : <span className="pv-twisty-gap" />}
        <button type="button" className="pv-outline-title" data-outline={item.title || ''}
          style={{ fontWeight: item.bold ? 600 : undefined, fontStyle: item.italic ? 'italic' : undefined }}
          onClick={() => onPick(item)} title={item.title || ''}>
          {item.title || 'Untitled'}
        </button>
      </div>
      {kids.length > 0 && open && <OutlineItems items={kids} onPick={onPick} depth={depth + 1} />}
    </li>
  );
};

// ── The window ───────────────────────────────────────────────────────────────
const App = ({ props, win, initialPath, register }) => {
  const doc = win.document;
  const [lib, setLib] = useState(null);
  const [libError, setLibError] = useState('');
  const [path, setPath] = useState(initialPath);
  const [reloadKey, setReloadKey] = useState(0);
  const [phase, setPhase] = useState(initialPath ? 'loading' : 'empty'); // empty | loading | ready | error | password
  const [error, setError] = useState('');
  const [pdf, setPdf] = useState(null);
  const [pageCount, setPageCount] = useState(0);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [scale, setScale] = useState({ value: 'auto', percent: 100 });
  const [rotation, setRotation] = useState(0);
  const [sidebar, setSidebar] = useState(() => readState().sidebar);
  const [outline, setOutline] = useState(null);
  const [ratio, setRatio] = useState(1.294);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState({ current: 0, total: 0, state: null });
  const [askPassword, setAskPassword] = useState(null); // { incorrect, submit, cancel }
  const [passwordText, setPasswordText] = useState('');
  const [missing, setMissing] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [printing, setPrinting] = useState(null); // { done, total } while pages are drawn for printing
  const scrollRef = useRef(null);
  const pagesRef = useRef(null);
  const thumbsRef = useRef(null);
  const findRef = useRef(null);
  const engine = useRef(null);       // { eventBus, linkService, findController, viewer }
  const pathRef = useRef(path);
  const viewRef = useRef({ page: 1, scale: 'auto' });
  const keepView = useRef(null);     // the view to restore after a reload of the same file
  const [thumbObserver, setThumbObserver] = useState(null);
  pathRef.current = path;

  // This window, for reuseWindow.
  useEffect(() => register({ path: () => pathRef.current }), []);

  // Load PDF.js and its stylesheet into this window's document.
  useEffect(() => {
    let live = true;
    loadPdfjs().then((l) => {
      if (!live) return;
      const sheet = new win.CSSStyleSheet();
      sheet.replaceSync(l.css);
      doc.adoptedStyleSheets = [sheet, ...doc.adoptedStyleSheets];
      setLib(l);
    }).catch((e) => { if (live) setLibError(String(e && e.message || e)); });
    return () => { live = false; };
  }, []);

  // The viewer: one per window, kept across documents.
  useEffect(() => {
    if (!lib) return undefined;
    const { pdfjsLib, components } = lib;
    const eventBus = new components.EventBus();
    const linkService = new components.PDFLinkService({
      eventBus,
      externalLinkTarget: components.LinkTarget.BLANK,
      externalLinkRel: 'noopener noreferrer nofollow',
    });
    const findController = new components.PDFFindController({ eventBus, linkService, updateMatchesCountOnProgress: true });
    const viewer = new components.PDFViewer({
      container: scrollRef.current,
      viewer: pagesRef.current,
      eventBus,
      linkService,
      findController,
      textLayerMode: 1,                                  // selectable text
      annotationMode: pdfjsLib.AnnotationMode.ENABLE,    // links and appearances; no editable forms
    });
    linkService.setViewer(viewer);
    eventBus.on('pagesinit', () => {
      const want = keepView.current || savedView(pathRef.current) || { page: 1, scale: 'auto' };
      keepView.current = null;
      viewer.currentScaleValue = want.scale;
      if (want.page > 1 && want.page <= viewer.pagesCount) viewer.currentPageNumber = want.page;
    });
    eventBus.on('pagechanging', ({ pageNumber }) => {
      setPage(pageNumber);
      setPageInput(String(pageNumber));
      viewRef.current = { ...viewRef.current, page: pageNumber };
      if (pathRef.current) rememberFile(pathRef.current, viewRef.current);
    });
    eventBus.on('scalechanging', ({ scale: s, presetValue }) => {
      const value = presetValue || String(Math.round(s * 100) / 100);
      setScale({ value, percent: Math.round(s * 100) });
      viewRef.current = { ...viewRef.current, scale: value };
      if (pathRef.current) rememberFile(pathRef.current, viewRef.current);
    });
    eventBus.on('rotationchanging', ({ pagesRotation }) => setRotation(pagesRotation));
    eventBus.on('updatefindmatchescount', ({ matchesCount }) => setFound((f) => ({ ...f, current: matchesCount.current, total: matchesCount.total })));
    eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => setFound({ state, current: matchesCount?.current || 0, total: matchesCount?.total || 0 }));
    engine.current = { eventBus, linkService, findController, viewer };
    return () => { engine.current = null; };
  }, [lib]);

  // Open the file (again after a change on disk, keeping the page and zoom).
  useEffect(() => {
    if (!lib || !engine.current) return undefined;
    const { viewer, linkService } = engine.current;
    props.setTitle?.(path ? baseName(path) : 'PDF Viewer');
    setAskPassword(null);
    setMissing(false);
    if (!path) { setPhase('empty'); setPdf(null); return undefined; }
    let bytes;
    try {
      bytes = new Uint8Array(fs.readFileSync(path)); // a copy: the worker takes the buffer
    } catch (_) {
      setPhase('error');
      setError(`${path} doesn't exist any more.`);
      return undefined;
    }
    if (!keepView.current) {
      const sv = savedView(path) || { page: 1, scale: 'auto' };
      viewRef.current = sv;
    }
    setPhase('loading');
    const { pdfjsLib } = lib;
    const task = pdfjsLib.getDocument({
      data: bytes,
      ownerDocument: doc,                  // fonts load into this window's document
      cMapUrl: dataUrl('cmaps'), cMapPacked: true,
      standardFontDataUrl: dataUrl('standard_fonts'),
      wasmUrl: dataUrl('wasm'),
      iccUrl: dataUrl('iccs'),
      enableXfa: false,
    });
    let live = true;
    task.onPassword = (update, reason) => {
      if (!live) return;
      setPasswordText('');
      setAskPassword({
        incorrect: reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD,
        submit: (pw) => { setAskPassword(null); update(pw); },
        cancel: () => { setAskPassword(null); setPhase('error'); setError('This PDF is protected with a password.'); task.destroy(); },
      });
      setPhase('password');
    };
    task.promise.then(async (doc_) => {
      if (!live) return;
      setPdf(doc_);
      setPageCount(doc_.numPages);
      viewer.setDocument(doc_);
      linkService.setDocument(doc_, null); // the viewer hands it to the find controller
      setPhase('ready');
      try {
        const first = await doc_.getPage(1);
        const vp = first.getViewport({ scale: 1 });
        if (live) setRatio(vp.height / vp.width);
      } catch (_) { /* keep the default */ }
      doc_.getOutline().then((o) => { if (live) setOutline(Array.isArray(o) && o.length ? o : null); }).catch(() => {});
      if (query) engine.current?.eventBus.dispatch('find', findArgs('', query, false));
      scrollRef.current?.focus({ preventScroll: true });
    }).catch((e) => {
      if (!live) return;
      setPhase('error');
      const name = e && e.name;
      setError(name === 'InvalidPDFException' ? `${baseName(path)} isn't a PDF, or it's damaged.`
        : name === 'PasswordException' ? 'This PDF is protected with a password.'
          : `${baseName(path)} couldn't be opened: ${String(e && e.message || e)}`);
    });
    return () => {
      live = false;
      setPdf(null);
      setOutline(null);
      try { viewer.setDocument(null); } catch (_) { /* nothing open */ }
      try { linkService.setDocument(null, null); } catch (_) { /* nothing open */ }
      task.destroy();                      // ends this document's worker
    };
  }, [lib, path, reloadKey]);

  // Follow changes to the file on disk.
  useEffect(() => {
    if (!path || phase !== 'ready') return undefined;
    let sig = null;
    const read = () => { try { const s = fs.statSync(path); return `${s.size}:${+s.mtime}`; } catch (_) { return null; } };
    sig = read();
    const t = setInterval(() => {
      const now = read();
      if (now === null) { setMissing(true); return; }
      setMissing(false);
      if (now !== sig) {
        sig = now;
        keepView.current = { ...viewRef.current };
        setReloadKey((k) => k + 1);
      }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [path, phase]);

  // Side bar pages are drawn as they scroll into view.
  useEffect(() => {
    if (sidebar !== 'pages' || !thumbsRef.current) { setThumbObserver(null); return undefined; }
    const io = new win.IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) e.target.__draw?.();
    }, { root: thumbsRef.current, rootMargin: '300px 0px' });
    setThumbObserver(io);
    return () => io.disconnect();
  }, [sidebar, pdf]);

  // ── Actions ──
  const findArgs = (type, q, previous) => ({
    source: null, type, query: q, caseSensitive: false, entireWord: false,
    highlightAll: true, findPrevious: !!previous, matchDiacritics: false,
  });
  const runFind = (q) => {
    setQuery(q);
    const e = engine.current;
    if (!e || !pdf) return;
    if (!q) { e.eventBus.dispatch('findbarclose', { source: null }); setFound({ current: 0, total: 0, state: null }); return; }
    e.eventBus.dispatch('find', findArgs('', q, false));
  };
  const findAgain = (previous) => {
    const e = engine.current;
    if (!e || !pdf || !query) return;
    e.eventBus.dispatch('find', findArgs('again', query, previous));
  };
  const goTo = (n) => {
    const e = engine.current;
    if (!e || !pageCount) return;
    const p = Math.max(1, Math.min(pageCount, Math.round(Number(n)) || 1));
    e.viewer.currentPageNumber = p;
    setPageInput(String(p));
  };
  const setZoom = (value) => { if (engine.current && pdf) engine.current.viewer.currentScaleValue = value; };
  const zoomIn = () => { if (engine.current && pdf) engine.current.viewer.increaseScale(); };
  const zoomOut = () => { if (engine.current && pdf) engine.current.viewer.decreaseScale(); };
  const rotate = () => { if (engine.current && pdf) engine.current.viewer.pagesRotation = (engine.current.viewer.pagesRotation + 90) % 360; };
  const toggleSidebar = (which) => {
    const next = sidebar === which ? null : which;
    setSidebar(next);
    readState().sidebar = next;
    saveState();
  };
  const openFile = useCallback(async () => {
    const picked = await platform.host.showFileDialog({
      title: 'Open a PDF', extensions: PDF_EXTS, typeLabel: 'PDF documents',
      start: pathRef.current ? parentOf(pathRef.current) : HOME, anchor: win,
    });
    if (typeof picked === 'string' && picked) setPath(norm(picked));
  }, []);
  const download = () => {
    if (!path) return;
    try {
      const url = URL.createObjectURL(new Blob([fs.readFileSync(path)], { type: 'application/pdf' }));
      const a = doc.createElement('a');
      a.href = url;
      a.download = baseName(path);
      doc.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (_) { /* the file went away */ }
  };
  // Print: PDF.js draws every page (as the view shows it: rotation included) into an image, the
  // images go into a container only print shows, and this window prints. Chrome's own PDF viewer
  // isn't used, so PDF scripts still never run.
  const printBusy = useRef(false);
  const print = async () => {
    if (!pdf || printBusy.current) return;
    printBusy.current = true;
    const { pdfjsLib } = lib;
    const total = pdf.numPages;
    const turn = engine.current ? engine.current.viewer.pagesRotation : rotation;
    const box = doc.createElement('div');
    box.className = 'pv-print';
    const pageStyle = doc.createElement('style');
    const urls = [];
    setPrinting({ done: 0, total });
    try {
      for (let n = 1; n <= total; n++) {
        const pg = await pdf.getPage(n);
        const at = (pg.rotate + turn) % 360;
        const base = pg.getViewport({ scale: 1, rotation: at });
        // The printer's paper: the first page's size, in points.
        if (n === 1) pageStyle.textContent = `@page { size: ${base.width}pt ${base.height}pt; margin: 0; }`;
        let scale = PRINT_DPI / 72;
        if (base.width * base.height * scale * scale > PRINT_MAX_PIXELS) scale = Math.sqrt(PRINT_MAX_PIXELS / (base.width * base.height));
        const vp = pg.getViewport({ scale, rotation: at });
        const canvas = doc.createElement('canvas');
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await pg.render({ canvasContext: ctx, viewport: vp, intent: 'print', annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        canvas.width = canvas.height = 0;
        pg.cleanup();
        if (!blob) throw new Error(`Page ${n} couldn't be drawn`);
        const url = URL.createObjectURL(blob);
        urls.push(url);
        const sheet = doc.createElement('div');
        sheet.className = 'pv-print-page';
        const img = doc.createElement('img');
        img.src = url;
        img.alt = `Page ${n}`;
        sheet.appendChild(img);
        box.appendChild(sheet);
        setPrinting({ done: n, total });
      }
      doc.head.appendChild(pageStyle);
      doc.body.appendChild(box);
      await Promise.all([...box.querySelectorAll('img')].map((i) => i.decode().catch(() => {})));
      setPrinting(null);
      await new Promise((r) => win.requestAnimationFrame(() => r()));
      win.print();
    } catch (e) {
      console.warn('[pdf-viewer] print:', e);
      platform.host.callCommand('notify', { title: 'Print failed', body: String(e && e.message || e), duration: 4000 });
    } finally {
      // print() returns once the dialog is closed (Chrome); afterwards the images can go.
      setTimeout(() => { box.remove(); pageStyle.remove(); urls.forEach((u) => URL.revokeObjectURL(u)); }, 1000);
      setPrinting(null);
      printBusy.current = false;
    }
  };
  const pickOutline = (item) => {
    const e = engine.current;
    if (!e) return;
    if (item.dest) { e.linkService.goToDestination(item.dest); return; }
    if (typeof item.url === 'string' && SAFE_LINK.test(item.url)) win.open(item.url, '_blank', 'noopener,noreferrer');
  };

  // Keys: ⌘F find, ⌘O open, ⌘P print, ⌘= / ⌘- / ⌘0 zoom.
  useEffect(() => {
    const onKey = (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'f' && phase === 'ready') { e.preventDefault(); findRef.current?.focus(); findRef.current?.select(); }
      else if (k === 'o') { e.preventDefault(); openFile(); }
      else if (k === 'p') { e.preventDefault(); if (pdf) print(); }
      else if ((k === '=' || k === '+') && pdf) { e.preventDefault(); zoomIn(); }
      else if (k === '-' && pdf) { e.preventDefault(); zoomOut(); }
      else if (k === '0' && pdf) { e.preventDefault(); setZoom('auto'); }
    };
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, [phase, pdf]);

  // Drop a PDF from Files onto the window.
  const vfsDrag = (e) => Array.from(e.dataTransfer?.types || []).includes('application/x-vfs-path');
  const onDragOver = (e) => { if (!vfsDrag(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDragOver(true); };
  const onDrop = (e) => {
    setDragOver(false);
    if (!vfsDrag(e)) return;
    e.preventDefault();
    const p = e.dataTransfer.getData('application/x-vfs-path');
    if (isPdf(p)) { try { setPath(norm(p)); } catch (_) { /* not a path */ } }
  };

  const zoomValue = ZOOM_PRESETS.some(([v]) => v === scale.value) ? scale.value : 'custom';
  const findLabel = !query ? '' : found.state === 1 ? 'No matches'
    : found.total ? `${found.current} of ${found.total}${found.state === 2 ? ' · wrapped' : ''}` : found.state === 3 ? 'Finding…' : '';
  const ready = phase === 'ready';

  return (
    <div className={`pv-root${dragOver ? ' drag-over' : ''}`} onDragOver={onDragOver} onDragLeave={() => setDragOver(false)} onDrop={onDrop}>
      <div className="pv-toolbar">
        <Btn icon="view_sidebar" label="Pages" action="pages" pressed={sidebar === 'pages'} onClick={() => toggleSidebar('pages')} disabled={!ready} />
        <Btn icon="toc" label="Outline" action="outline" pressed={sidebar === 'outline'} onClick={() => toggleSidebar('outline')} disabled={!ready || !outline} />
        <span className="pv-sep" />
        <div className="pv-pager">
          <input className="pv-page-input" aria-label="Page" data-control="page" value={pageInput} disabled={!ready}
            onChange={(e) => setPageInput(e.target.value.replace(/[^0-9]/g, ''))}
            onKeyDown={(e) => { if (e.key === 'Enter') goTo(pageInput); }}
            onBlur={() => setPageInput(String(page))} />
          <span className="pv-page-of" data-status="pages">of {pageCount || '–'}</span>
        </div>
        <span className="pv-sep" />
        <Btn icon="remove" label="Zoom out (⌘−)" action="zoom-out" onClick={zoomOut} disabled={!ready} />
        <select className="pv-zoom" aria-label="Zoom" data-control="zoom" value={zoomValue} disabled={!ready} onChange={(e) => setZoom(e.target.value)}>
          {zoomValue === 'custom' && <option value="custom">{scale.percent}%</option>}
          {ZOOM_PRESETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <Btn icon="add" label="Zoom in (⌘=)" action="zoom-in" onClick={zoomIn} disabled={!ready} />
        <Btn icon="rotate_right" label="Rotate" action="rotate" onClick={rotate} disabled={!ready} />
        <span className="pv-grow" />
        <div className={`pv-find${query ? ' active' : ''}`}>
          <Icon name="search" />
          <input ref={findRef} className="pv-find-input" placeholder="Find" aria-label="Find in document" data-control="find"
            value={query} disabled={!ready} spellCheck={false}
            onChange={(e) => runFind(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); findAgain(e.shiftKey); }
              else if (e.key === 'Escape') { e.preventDefault(); runFind(''); scrollRef.current?.focus({ preventScroll: true }); }
            }} />
          {query && <span className="pv-find-count" data-status="find">{findLabel}</span>}
          {query && <button type="button" className="pv-mini" aria-label="Previous match" data-action="find-prev" onClick={() => findAgain(true)}><Icon name="keyboard_arrow_up" /></button>}
          {query && <button type="button" className="pv-mini" aria-label="Next match" data-action="find-next" onClick={() => findAgain(false)}><Icon name="keyboard_arrow_down" /></button>}
        </div>
        <Btn icon="folder_open" label="Open… (⌘O)" action="open" onClick={openFile} />
        <Btn icon="print" label="Print… (⌘P)" action="print" onClick={print} disabled={!ready || !!printing} />
        <Btn icon="download" label="Download a copy" action="download" onClick={download} disabled={!path || phase === 'error'} />
      </div>

      <div className="pv-body">
        {ready && sidebar && (
          <aside className="pv-sidebar" ref={sidebar === 'pages' ? thumbsRef : null} data-sidebar={sidebar}>
            {sidebar === 'pages' && pdf && Array.from({ length: pageCount }, (_, i) => (
              <Thumb key={i + 1} pdf={pdf} n={i + 1} ratio={ratio} rotation={rotation} current={page === i + 1} onPick={goTo} observer={thumbObserver} />
            ))}
            {sidebar === 'outline' && (outline ? <OutlineItems items={outline} onPick={pickOutline} /> : <div className="pv-side-empty">No outline in this PDF.</div>)}
          </aside>
        )}
        <div className="pv-stage">
          <div className="pv-scroll" ref={scrollRef} tabIndex={0} data-ready={ready ? 'true' : undefined} style={{ visibility: ready ? 'visible' : 'hidden' }}>
            <div className="pdfViewer" ref={pagesRef} />
          </div>
          {phase !== 'ready' && (
            <div className="pv-center" data-phase={phase}>
              {libError ? <div className="pv-msg"><Icon name="error" /><p>PDF.js couldn't be loaded: {libError}</p></div>
                : phase === 'empty' ? (
                  <div className="pv-msg">
                    <Icon name="picture_as_pdf" />
                    <p>Open a PDF, or drop one here from Files.</p>
                    <button type="button" className="pv-cta" data-action="open-empty" onClick={openFile}>Open…</button>
                  </div>
                ) : phase === 'loading' ? <div className="pv-msg pv-dim"><div className="pv-spinner" /><p>Opening {path ? baseName(path) : ''}…</p></div>
                  : phase === 'password' && askPassword ? (
                    <form className="pv-msg pv-password" onSubmit={(e) => { e.preventDefault(); askPassword.submit(passwordText); }}>
                      <Icon name="lock" />
                      <p>{askPassword.incorrect ? 'That password is wrong. Try again.' : `${path ? baseName(path) : 'This PDF'} is protected with a password.`}</p>
                      <input type="password" className="pv-password-input" aria-label="Password" data-control="password" autoFocus
                        value={passwordText} onChange={(e) => setPasswordText(e.target.value)} />
                      <div className="pv-row">
                        <button type="button" className="pv-cta pv-cta-2" onClick={askPassword.cancel}>Cancel</button>
                        <button type="submit" className="pv-cta" data-action="unlock">Open</button>
                      </div>
                    </form>
                  ) : phase === 'error' ? <div className="pv-msg" data-status="error"><Icon name="error" /><p>{error}</p><button type="button" className="pv-cta" onClick={openFile}>Open another…</button></div>
                    : null}
            </div>
          )}
        </div>
      </div>

      <div className="pv-status">
        <span data-status="page">{ready ? `Page ${page} of ${pageCount}` : ''}</span>
        <span data-status="zoom">{ready ? `${scale.percent}%` : ''}</span>
        {printing && <span data-status="print">{`Preparing to print… page ${printing.done} of ${printing.total}`}</span>}
        {missing && <span className="pv-warn" data-status="missing">The file was deleted or moved</span>}
        <span className="pv-path" title={path || ''}>{path || ''}</span>
      </div>
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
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
  --vs-danger: #ff7a70;
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --page-shadow: 0 2px 6px rgba(0, 0, 0, 0.25), 0 10px 30px rgba(0, 0, 0, 0.25);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.56);
  --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.06);
  --vs-stroke: rgba(0, 0, 0, 0.07);
  --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-sidebar: rgba(255, 255, 255, 0.28);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-strong: #1c1c1e;
  --vs-on-strong: #ffffff;
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-danger: #d70015;
  --page-shadow: 0 1px 4px rgba(0, 0, 0, 0.12), 0 8px 24px rgba(0, 0, 0, 0.12);
}
/* PDF.js asks for "light dark"; a scheme unlike the desktop's makes Chrome paint the frame opaque. */
:root { color-scheme: normal; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; width: 100%; overflow: hidden; background: transparent; color: var(--vs-text); font-family: var(--vs-font); font-size: 13px; -webkit-font-smoothing: antialiased; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.pv-icon { font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; font-size: 19px; line-height: 1; letter-spacing: normal; text-transform: none; white-space: nowrap; direction: ltr; font-feature-settings: 'liga'; font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none; display: inline-block; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0; }
.pv-root { display: flex; flex-direction: column; height: 100%; }
.pv-root.drag-over .pv-stage { outline: 2px dashed var(--vs-selected-rim); outline-offset: -8px; border-radius: 14px; }
.pv-toolbar { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; }
.pv-btn { height: 30px; width: 30px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); cursor: pointer; transition: background .18s var(--vs-ease); flex-shrink: 0; padding: 0; }
.pv-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.pv-btn.on { background: var(--vs-strong); color: var(--vs-on-strong); }
.pv-btn:disabled { opacity: .4; cursor: default; }
.pv-sep { width: 1px; height: 18px; background: var(--vs-separator); margin: 0 2px; flex-shrink: 0; }
.pv-grow { flex: 1; min-width: 4px; }
.pv-pager { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.pv-page-input { width: 44px; height: 28px; border: 0; border-radius: 8px; background: var(--vs-recessed); color: var(--vs-text); font: inherit; text-align: center; font-variant-numeric: tabular-nums; outline: none; }
.pv-page-input:focus, .pv-find-input:focus, .pv-password-input:focus { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.pv-page-of { color: var(--vs-text-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
.pv-zoom { height: 28px; border: 0; border-radius: 999px; padding: 0 10px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font: inherit; cursor: pointer; flex-shrink: 0; }
.pv-zoom option { color: #1c1c1e; }
.pv-zoom:disabled { opacity: .4; }
.pv-find { display: flex; align-items: center; gap: 4px; height: 30px; padding: 0 6px 0 10px; border-radius: 999px; background: var(--vs-recessed); color: var(--vs-text-2); min-width: 120px; max-width: 320px; flex: 0 1 220px; }
.pv-find.active { flex-basis: 320px; }
.pv-find .pv-icon { font-size: 17px; }
.pv-find-input { flex: 1; min-width: 40px; height: 26px; border: 0; background: transparent; color: var(--vs-text); font: inherit; outline: none; border-radius: 6px; }
.pv-find-input:focus { box-shadow: none; }
.pv-find-input::placeholder, .pv-password-input::placeholder { color: var(--vs-text-3); }
.pv-find-count { font-size: 11px; color: var(--vs-text-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.pv-mini { width: 22px; height: 22px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; }
.pv-mini:hover { background: var(--vs-fill-2); }
.pv-mini .pv-icon { font-size: 18px; }
.pv-body { flex: 1; display: flex; min-height: 0; }
.pv-sidebar { width: 168px; flex-shrink: 0; overflow: auto; border-right: 1px solid var(--vs-separator); background: var(--vs-sidebar); padding: 10px 0; }
.pv-sidebar[data-sidebar="pages"] { display: flex; flex-direction: column; align-items: center; gap: 12px; }
.pv-thumb { display: flex; flex-direction: column; align-items: center; gap: 4px; border: 0; background: transparent; padding: 4px; border-radius: 8px; cursor: pointer; color: var(--vs-text-2); flex-shrink: 0; }
.pv-thumb canvas { display: block; background: #fff; box-shadow: var(--page-shadow); border-radius: 2px; }
.pv-thumb.current { background: var(--vs-fill-2); color: var(--vs-text); }
.pv-thumb.current canvas { outline: 2px solid var(--vs-selected-rim); outline-offset: 2px; }
.pv-thumb-n { font-size: 11px; font-variant-numeric: tabular-nums; }
.pv-outline-list { list-style: none; margin: 0; padding: 0; }
.pv-outline-row { display: flex; align-items: center; gap: 2px; padding-right: 8px; }
.pv-twisty, .pv-twisty-gap { width: 20px; height: 22px; flex-shrink: 0; }
.pv-twisty { border: 0; background: transparent; color: var(--vs-text-2); padding: 0; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.pv-twisty .pv-icon { font-size: 16px; }
.pv-outline-title { flex: 1; min-width: 0; text-align: left; border: 0; background: transparent; color: var(--vs-text); font: inherit; font-size: 12px; padding: 4px 6px; border-radius: 6px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pv-outline-title:hover { background: var(--vs-fill-2); }
.pv-side-empty { padding: 12px; color: var(--vs-text-3); font-size: 12px; }
.pv-stage { flex: 1; position: relative; min-width: 0; }
.pv-scroll { position: absolute; inset: 0; overflow: auto; outline: none; }
/* PDF.js's page border (9px, transparent) is the gutter; its page-width zoom leaves room for it. */
.pv-scroll { --page-margin: 2px auto 0; }
.pv-scroll .pdfViewer { padding: 6px 0 20px; }
.pv-scroll .pdfViewer .page .canvasWrapper { box-shadow: var(--page-shadow); border-radius: 2px; }
.pv-center { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 24px; }
.pv-msg { display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; color: var(--vs-text-2); max-width: 420px; }
.pv-msg > .pv-icon { font-size: 40px; color: var(--vs-text-3); }
.pv-msg p { margin: 0; line-height: 1.45; overflow-wrap: anywhere; }
.pv-dim { color: var(--vs-text-3); }
.pv-cta { height: 30px; padding: 0 16px; border: 0; border-radius: 999px; background: var(--vs-strong); color: var(--vs-on-strong); font: inherit; font-weight: 600; cursor: pointer; }
.pv-cta-2 { background: var(--vs-fill-2); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.pv-row { display: flex; gap: 8px; }
.pv-password-input { width: 240px; height: 32px; border: 0; border-radius: 8px; padding: 0 10px; background: var(--vs-recessed); color: var(--vs-text); font: inherit; outline: none; }
.pv-spinner { width: 22px; height: 22px; border-radius: 50%; border: 2px solid var(--vs-fill-3); border-top-color: var(--vs-text-2); animation: pv-spin .8s linear infinite; }
@keyframes pv-spin { to { transform: rotate(360deg); } }
.pv-status { display: flex; gap: 14px; flex-shrink: 0; padding: 5px 12px; border-top: 1px solid var(--vs-separator); font-size: 11px; color: var(--vs-text-3); white-space: nowrap; min-width: 0; }
.pv-status [data-status="page"], .pv-status [data-status="zoom"] { font-variant-numeric: tabular-nums; }
.pv-warn { color: var(--vs-danger); }
.pv-path { overflow: hidden; text-overflow: ellipsis; margin-left: auto; }
/* Print: only the pages drawn for it (print() in this window), one per sheet, white paper. */
.pv-print { display: none; }
@media print {
  html, body { height: auto !important; overflow: visible !important; background: #fff !important; }
  body > *:not(.pv-print) { display: none !important; }
  .pv-print { display: block; }
  .pv-print-page { width: 100vw; height: 100vh; display: flex; align-items: center; justify-content: center; break-after: page; page-break-after: always; overflow: hidden; }
  .pv-print-page:last-child { break-after: auto; page-break-after: auto; }
  .pv-print-page img { display: block; max-width: 100%; max-height: 100%; }
}
`;

// ── The command ──────────────────────────────────────────────────────────────
const run = (body, props, filepath) => {
  if (!body) {
    // Called without a window (an old-style launch): open one, the path as a value (KRN-3).
    platform.host.openWindow('ui.pdf-viewer', typeof filepath === 'string' ? filepath : '');
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  let path = '';
  try { path = typeof filepath === 'string' && filepath ? norm(filepath) : ''; } catch (_) { path = ''; }
  props.setTitle?.(path ? baseName(path) : 'PDF Viewer');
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
  root.render(<App props={props} win={win} initialPath={path} register={register} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(980, vw - 16), height = Math.min(780, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0); // closes the document and ends its worker
  });
};

platform.host.registerCommand('ui.pdf-viewer', run, {
  title: 'PDF Viewer',
  icon: 'picture_as_pdf',
  description: 'Read PDF files: pages, outline, find, zoom and rotate.',
  category: 'Files',
  fileExtensions: PDF_EXTS,
  reuseWindow,
});
