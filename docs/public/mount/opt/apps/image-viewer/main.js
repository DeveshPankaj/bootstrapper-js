const platform = window.platform;
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { appendStyleSheet } = platform.getService('utils');
const fs = platform.host.getFS();

const IMAGE_EXTENSIONS = new Set(['.png','.jpg','.jpeg','.gif','.webp','.svg','.bmp','.ico','.avif']);
const IMAGE_MIME = { '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.svg':'image/svg+xml','.bmp':'image/bmp','.ico':'image/x-icon','.avif':'image/avif' };

const getExt = (name) => {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
};

const ImageViewer = ({ filePath }) => {
  const [url, setUrl] = React.useState(null);
  const [info, setInfo] = React.useState({ w: 0, h: 0 });
  const [zoom, setZoom] = React.useState(1);
  const [fitMode, setFitMode] = React.useState(true);
  const [pan, setPan] = React.useState({ x: 0, y: 0 });
  const [dragging, setDragging] = React.useState(null);
  const imgRef = React.useRef(null);

  React.useEffect(() => {
    if (!filePath) return;   // opened without a file (e.g. App Manager → Open): empty state below
    const ext = getExt(filePath);
    const mime = IMAGE_MIME[ext] || 'application/octet-stream';
    try {
      const data = fs.readFileSync(filePath);
      const blob = new Blob([data], { type: mime });
      const objUrl = URL.createObjectURL(blob);
      setUrl(objUrl);
      return () => URL.revokeObjectURL(objUrl);
    } catch (err) {
      console.error('imageviewer: failed to load', filePath, err);
    }
  }, [filePath]);

  const onImgLoad = () => {
    if (imgRef.current) setInfo({ w: imgRef.current.naturalWidth, h: imgRef.current.naturalHeight });
  };

  const onWheel = (e) => {
    e.preventDefault();
    setFitMode(false);
    setZoom(z => Math.max(0.1, Math.min(10, z * (e.deltaY < 0 ? 1.15 : 0.87))));
  };

  const onMouseDown = (e) => {
    if (e.button !== 0) return;
    setDragging({ startX: e.clientX - pan.x, startY: e.clientY - pan.y });
  };
  const onMouseMove = (e) => {
    if (!dragging) return;
    setPan({ x: e.clientX - dragging.startX, y: e.clientY - dragging.startY });
  };
  const onMouseUp = () => setDragging(null);

  if (!filePath) {
    return (
      <div className="iv-empty">
        No image open — open an image file from Files.
      </div>
    );
  }

  const name = filePath.split('/').pop();

  return (
    <div className="iv-root">
      <div className="iv-toolbar">
        <span className="iv-name">{name}</span>
        <button className="iv-btn" onClick={() => { setFitMode(true); setPan({x:0,y:0}); }} title="Fit to window">Fit</button>
        <button className="iv-btn iv-round" onClick={() => { setFitMode(false); setZoom(z => Math.min(10, z * 1.25)); }} title="Zoom in">+</button>
        <button className="iv-btn iv-round" onClick={() => { setFitMode(false); setZoom(z => Math.max(0.1, z * 0.8)); }} title="Zoom out">−</button>
        <span className="iv-zoom">{Math.round(zoom * 100)}%</span>
      </div>

      <div
        className="iv-stage"
        style={{ cursor: dragging ? 'grabbing' : 'grab' }}
        onWheel={onWheel}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
      >
        {url && (
          <img
            ref={imgRef}
            src={url}
            onLoad={onImgLoad}
            style={{
              maxWidth: fitMode ? '100%' : 'none',
              maxHeight: fitMode ? '100%' : 'none',
              transform: fitMode ? 'none' : `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
              pointerEvents: 'none',
              display: 'block',
              borderRadius: fitMode ? 12 : 0,
              boxShadow: '0 12px 40px rgba(0,0,0,0.25)',
            }}
            alt={name}
            draggable={false}
          />
        )}
      </div>

      <div className="iv-status">
        {info.w > 0 ? `${info.w} × ${info.h}px` : ''} &nbsp; {filePath}
      </div>
    </div>
  );
};

const run = (...args) => {
  const [body, props, filePath] = args;
  if (!body) {
    const path = filePath || args[2] || '';
    // the path travels as a value, never as DSL source (audit KRN-3)
    platform.host.openWindow('ui.imageviewer', path);
    return;
  }
  const container = platform.window.document.createElement('div');
  const root = createRoot(container);
  body.appendChild(container);

  const doc = body.ownerDocument;
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const appearanceSub = platform.host.appearance$?.subscribe(a => doc.documentElement.setAttribute('data-appearance', a));
  doc.defaultView.addEventListener('pagehide', () => appearanceSub?.unsubscribe());
  const sheet = new doc.defaultView.CSSStyleSheet();
  sheet.replaceSync(`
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
  --vs-track: rgba(255, 255, 255, 0.21);
  --vs-strong: rgba(255, 255, 255, 0.94);
  --vs-on-strong: #1c1c1e;
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.82);
  --vs-dialog-bg: rgba(54, 54, 60, 0.88);
  --vs-danger: #ff7a70;
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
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
  --vs-track: rgba(0, 0, 0, 0.14);
  --vs-strong: #1c1c1e;
  --vs-on-strong: #ffffff;
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.88);
  --vs-dialog-bg: rgba(246, 246, 249, 0.92);
  --vs-danger: #d70015;
}
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
html,body{margin:0;padding:0;height:100%;width:100%;overflow:hidden;background:transparent;color:var(--vs-text);font-family:var(--vs-font);-webkit-font-smoothing:antialiased;}
.iv-root{display:flex;flex-direction:column;height:100%;user-select:none;}
.iv-empty{display:flex;align-items:center;justify-content:center;height:100%;color:var(--vs-text-3);font-family:var(--vs-font);font-size:13px;}
.iv-toolbar{display:flex;align-items:center;gap:.4rem;padding:.55rem .8rem;border-bottom:1px solid var(--vs-separator);flex-shrink:0;}
.iv-name{flex:1;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.iv-btn{height:28px;min-width:28px;padding:0 12px;border:0;border-radius:999px;background:var(--vs-fill-2);box-shadow:inset 0 0 0 1px var(--vs-stroke);color:var(--vs-text);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background .18s var(--vs-ease);}
.iv-btn:hover{background:var(--vs-fill-3);}
.iv-round{padding:0;width:28px;font-size:16px;line-height:1;}
.iv-zoom{font-size:12px;color:var(--vs-text-2);min-width:3rem;text-align:right;font-variant-numeric:tabular-nums;}
.iv-stage{flex:1;overflow:hidden;display:flex;align-items:center;justify-content:center;position:relative;padding:12px;}
.iv-status{flex-shrink:0;padding:.3rem .9rem;border-top:1px solid var(--vs-separator);font-size:11px;color:var(--vs-text-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
`);
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];

  root.render(React.createElement(ImageViewer, { filePath }));
  props.setWindowView(true);
  sizeWindow(props, 900, 640);
};

platform.host.registerCommand('ui.imageviewer', run, { icon: 'image', title: 'Image Viewer', fileExtensions: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.svg', '.ico'] });

// The size this app opens at (the window manager's default, 700×420, is too small for it), kept on screen.
function sizeWindow(props, width, height) {
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const w = Math.min(width, vw - 16), h = Math.min(height, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - w - 8)), top: Math.max(8, Math.min(r.top, vh - h - 8)), width: w, height: h });
  } catch (_) { /* keep the default size */ }
}
