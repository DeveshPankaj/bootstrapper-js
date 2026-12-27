// Notebook: a Jupyter-style Python notebook (Pyodide) in notebook.html, registered as
// command('ui.notebook'). Opens .ipynb files from the vfs (main.js passes the path), and
// reaches the vfs through the bridge below (window.__nbBridge in the page, also usable from
// Python: `from js import window; window.__nbBridge.readFile(...)`).
const platform = window.platform;
const _APP_DIR = platform._appDir || '/opt/apps/notebook';
const NOTEBOOK_HTML = `/(sw)${_APP_DIR}/notebook.html`;

// The page's way to the vfs (window.__nbBridge in the page, also usable from Python).
const makeBridge = (iframe, props, path) => {
  const fs = platform.host.getFS();
  return {
    readFile(p) {
      try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
    },
    writeFile(p, content) {
      try {
        const dir = p.slice(0, p.lastIndexOf('/'));
        if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(p, content, 'utf8');
        return true;
      } catch (e) {
        console.error('[notebook] writeFile', e);
        return false;
      }
    },
    existsFile(p) {
      try { return fs.existsSync(p); } catch { return false; }
    },
    isDir(p) {
      try { return fs.statSync(p).isDirectory(); } catch { return false; }
    },
    // [{ name, isDir }], or null if it can't be read.
    listDir(p) {
      try {
        return fs.readdirSync(p).map((name) => {
          let isDir = false;
          try { isDir = fs.statSync(p === '/' ? `/${name}` : `${p}/${name}`).isDirectory(); } catch {}
          return { name, isDir };
        });
      } catch { return null; }
    },
    normalizePath(p) {
      try { return platform.host.pathPolicy.normalizePath(String(p)); } catch { return null; }
    },
    // Open / Save: the system file dialog, over this window. Resolves a path or null.
    showFileDialog({ mode, start, name } = {}) {
      const saving = mode === 'save';
      return platform.host.showFileDialog({
        mode: saving ? 'save' : 'open', title: saving ? 'Save Notebook' : 'Open Notebook',
        start: typeof start === 'string' ? start : undefined, name: typeof name === 'string' ? name : undefined,
        extensions: ['.ipynb'], typeLabel: 'Notebooks', anchor: iframe,
      });
    },
    // setTitle persists because props is a plain JS object (not a Pyodide borrowed proxy)
    setTitle(t) { props.setTitle(t); },
    initialFile: path,
  };
};

const run = (body, props, filePath) => {
  if (!body) {
    platform.host.openWindow('ui.notebook');
    return;
  }

  Object.assign(body.style, { margin: '0', padding: '0', overflow: 'hidden', height: '100%' });
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode): the
  // window paints the glass; the page is transparent and follows the mode.
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const appearance = () => (platform.host.getAppearance ? platform.host.getAppearance() : 'dark');

  const path = typeof filePath === 'string' && filePath ? filePath : null;
  const iframe = document.createElement('iframe');
  // The hash only tells the page its first appearance, so it doesn't flash the wrong one.
  iframe.src = `${NOTEBOOK_HTML}#${appearance()}`;
  iframe.style.cssText = 'width:100%;height:100%;border:none;display:block;background:transparent;';
  iframe.setAttribute('allowtransparency', 'true');
  // The page takes the bridge from its frame element as soon as its script runs. The frame's
  // load event waits for every font and script (over 10 s on a slow link), and until then the
  // page showed its example notebook instead of the file.
  iframe.__nbBridge = makeBridge(iframe, props, path);
  body.appendChild(iframe);

  const applyAppearance = (a) => {
    try { iframe.contentDocument && iframe.contentDocument.documentElement.setAttribute('data-appearance', a); } catch (_) {}
  };
  const appearanceSub = platform.host.appearance$?.subscribe(applyAppearance);

  props.setTitle(path ? path.split('/').pop() : 'Untitled.ipynb');
  props.setWindowView(true);
  // Room for the outline and a readable cell column.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1080, vw - 16), height = Math.min(760, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) {}

  iframe.addEventListener('load', () => {
    applyAppearance(appearance());
    const bridge = iframe.__nbBridge;
    iframe.contentWindow.__nbBridge = bridge;
    // A page that didn't take it from the frame element starts now (it ignores a second call).
    if (typeof iframe.contentWindow.__nbInit === 'function') {
      iframe.contentWindow.__nbInit(bridge);
    }
  });

  const cleanup = () => appearanceSub?.unsubscribe();
  if (typeof props.onDestroy === 'function') props.onDestroy(cleanup);
  else body.ownerDocument.defaultView.addEventListener('pagehide', cleanup);
};

platform.host.registerCommand('ui.notebook', run, {
  title: 'Notebook',
  icon: 'menu_book',
  description: 'Jupyter-style Python notebook — run cells, render markdown, read/write .ipynb files',
  category: 'Development',
  fileExtensions: ['.ipynb'],
});
