// Alpine WASM: an x86 PC emulated in WebAssembly (v86) that boots Linux or KolibriOS, in
// main.html. The page runs in a sandboxed frame (props.sandboxAppIframe).
const platform = window.platform;

platform.host.registerCommand('ui.alpine-wasm', function (body, props) {
  if (!body) {
    platform.host.openWindow('ui.alpine-wasm');
    return;
  }

  Object.assign(body.style, { margin: '0', padding: '0', overflow: 'hidden', height: '100%' });
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode): the
  // window paints the glass; the page is transparent and follows the mode.
  if (props && typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const appearance = () => (platform.host.getAppearance ? platform.host.getAppearance() : 'dark');

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'width:100%;height:100%;border:none;display:block;background:transparent;';
  iframe.setAttribute('allowtransparency', 'true');
  if (props && typeof props.sandboxAppIframe === 'function') props.sandboxAppIframe(iframe);

  // The static path, not /(sw)/: the service worker answers /(sw)/ requests through the
  // desktop page, which it can't find for a request from this sandboxed frame, so it would hang.
  // The hash only tells the page its first appearance, so it doesn't flash the wrong one.
  iframe.src = `/public/mount/opt/apps/alpine-wasm/main.html#${appearance()}`;
  body.appendChild(iframe);

  // Later changes go as a message: the page takes 'light' / 'dark' from an ancestor frame only.
  const origin = platform.window.location.origin;
  const post = (mode) => {
    try { iframe.contentWindow && iframe.contentWindow.postMessage({ type: 'wos:appearance', mode }, origin); } catch (_) {}
  };
  iframe.addEventListener('load', () => post(appearance()));
  const appearanceSub = platform.host.appearance$?.subscribe(post);

  if (props && typeof props.setTitle === 'function') props.setTitle('Alpine WASM');
  if (props && typeof props.setWindowView === 'function') props.setWindowView(true);
  // Room for an 80-column terminal, or KolibriOS's 800×600 screen.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(980, vw - 16), height = Math.min(680, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) {}

  const cleanup = () => appearanceSub?.unsubscribe();
  if (props && typeof props.onDestroy === 'function') props.onDestroy(cleanup);
  else body.ownerDocument.defaultView.addEventListener('pagehide', cleanup);
}, {
  title: 'Alpine WASM',
  icon: 'terminal',
  description: 'Boot Linux or KolibriOS in an x86 PC emulated in WebAssembly',
  category: 'Dev',
});
