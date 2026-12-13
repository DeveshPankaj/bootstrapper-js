// Vector Store: text rows, embeddings (Transformers.js), a 3D PCA view and KNN search, in
// main.html. The page runs in a sandboxed frame and reaches the vfs only through the AppSDK
// (props.sandboxAppIframe), limited to its own data folder plus readable user files.
const platform = window.platform;
const _APP_DIR = platform._appDir || '/opt/apps/vector-store';
const PAGE = `/(sw)${_APP_DIR}/main.html`;

platform.host.registerCommand('ui.vector-store', function (body, props) {
  if (!body) {
    platform.host.openWindow('ui.vector-store');
    return;
  }

  Object.assign(body.style, { margin: '0', padding: '0', overflow: 'hidden', height: '100%' });
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode): the
  // window paints the glass; the page is transparent and follows the mode.
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const appearance = () => (platform.host.getAppearance ? platform.host.getAppearance() : 'dark');

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'width:100%;height:100%;border:none;display:block;background:transparent;';
  iframe.setAttribute('allowtransparency', 'true');
  if (typeof props.sandboxAppIframe === 'function') props.sandboxAppIframe(iframe);
  // The hash only tells the page its first appearance, so it doesn't flash the wrong one.
  iframe.src = `${PAGE}#${appearance()}`;
  body.appendChild(iframe);

  // Later changes go as a message: the page takes 'light' / 'dark' from an ancestor frame
  // only, and this keeps working once app frames lose same-origin access.
  const origin = platform.window.location.origin;
  const post = (mode) => {
    try { iframe.contentWindow && iframe.contentWindow.postMessage({ type: 'wos:appearance', mode }, origin); } catch (_) {}
  };
  iframe.addEventListener('load', () => post(appearance()));
  const appearanceSub = platform.host.appearance$?.subscribe(post);

  props.setTitle('Vector Store');
  props.setWindowView(true);
  // Room for the project list, the 3D view and the results.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1080, vw - 16), height = Math.min(720, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) {}

  const cleanup = () => appearanceSub?.unsubscribe();
  if (typeof props.onDestroy === 'function') props.onDestroy(cleanup);
  else body.ownerDocument.defaultView.addEventListener('pagehide', cleanup);
}, {
  title: 'Vector Store',
  icon: 'scatter_plot',
  description: 'Embed text, see it in 3D and search it by meaning',
  category: 'AI',
});
