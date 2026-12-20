// screen.js: the Claude app's screen tools, for the OS's own tab only. Loaded by main.js through
// execString, in the desktop's realm. Plain DOM on the desktop document; no React.
//
//   - Seeing: the user shares this tab (getDisplayMedia, preferCurrentTab). Region Capture
//     (track.cropTo) confirms the capture is this very tab; any other tab, window or screen is
//     refused and its stream stopped. Frames are drawn scaled to fit 1280×800, the "screen space"
//     every tool's coordinates are in.
//   - Elements: the desktop document and every same-origin frame in it (each window's frame,
//     nested frames too) are searched for things that can be clicked. Sandboxed frames (the dock,
//     sandboxed pages) can't be read or clicked.
//   - Clicking: a visible pointer moves to the point, then pointer, mouse and click events are
//     dispatched at the element there, as a mouse would. Never inside a Claude window. What
//     browsers keep for real clicks (popups, file pickers, fullscreen, the clipboard) doesn't happen.
//   - Overlays: messages and highlights on the desktop document. They never take clicks, except a
//     bubble's close button. Their text is always set as text.

const MAX_W = 1280;
const MAX_H = 800;
const ROOT_ID = 'wos-claude-screen';
const STYLE_ID = 'wos-claude-screen-style';
const OWN_WINDOWS = new Set(['ui.claude']);
const LIST_LIMIT = 150;
const SCAN_LIMIT = 6000;      // elements per document checked for a pointer cursor
const MAX_OVERLAYS = 12;
const MAX_TEXT = 300;
const SHAPES = ['callout', 'arrow', 'ring', 'circle', 'spotlight', 'badge', 'banner'];
const SIZES = { small: { fs: 12, pad: '6px 10px', mw: 220, bw: 2 }, medium: { fs: 14, pad: '9px 13px', mw: 300, bw: 3 }, large: { fs: 18, pad: '12px 18px', mw: 420, bw: 4 } };
// Dark enough for white text on top of them.
const TONES = { info: '#0b67d0', success: '#1f7a3a', warning: '#b35900', danger: '#c4271d' };
const CLICKABLE = [
  'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary', 'label',
  '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
  '[role="option"]', '[role="checkbox"]', '[role="switch"]', '[role="radio"]', '[role="treeitem"]', '[role="slider"]',
  '[tabindex]:not([tabindex="-1"])', '.vfs-desktop-icon', '[data-path]', '[contenteditable=""]', '[contenteditable="true"]', '[onclick]', '[draggable="true"]', '[data-action]',
].join(',');

const STYLE = `
#${ROOT_ID} { position: fixed; inset: 0; z-index: 9800; pointer-events: none; font: 13px/1.4 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #fff; }
#${ROOT_ID} * { box-sizing: border-box; }
#${ROOT_ID} .wcs-ov { position: absolute; inset: 0; z-index: 1; animation: wcs-in 0.18s ease-out; }
#${ROOT_ID} .wcs-ov[data-shape="spotlight"] { z-index: 0; }
#${ROOT_ID} .wcs-bubble { position: absolute; left: 0; top: 0; max-width: var(--mw); padding: var(--pad); border-radius: 12px; background: var(--tone); font-size: var(--fs); font-weight: 500; white-space: pre-line; overflow-wrap: anywhere; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.28); pointer-events: auto; }
#${ROOT_ID} .wcs-bubble.has-x { padding-right: 30px; }
#${ROOT_ID} .wcs-x { position: absolute; top: 4px; right: 4px; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; background: rgba(255, 255, 255, 0.18); color: #fff; font: 600 14px/22px sans-serif; cursor: pointer; }
#${ROOT_ID} .wcs-x:hover { background: rgba(255, 255, 255, 0.32); }
#${ROOT_ID} .wcs-tip { position: absolute; width: 12px; height: 12px; background: var(--tone); transform: rotate(45deg); }
#${ROOT_ID} .wcs-ring { position: absolute; border: var(--bw) solid var(--tone); border-radius: 10px; box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.85), 0 0 18px var(--tone); animation: wcs-pulse 1.4s ease-in-out infinite; }
#${ROOT_ID} .wcs-ring.circle { border-radius: 50%; }
#${ROOT_ID} .wcs-spot { position: absolute; border-radius: 10px; box-shadow: 0 0 0 200vmax rgba(0, 0, 0, 0.55); outline: var(--bw) solid var(--tone); outline-offset: 0; }
#${ROOT_ID} .wcs-badge { position: absolute; display: grid; place-items: center; min-width: 24px; height: 24px; padding: 0 8px; border-radius: 999px; background: var(--tone); font-weight: 700; font-size: var(--fs); white-space: nowrap; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35), 0 0 0 2px rgba(255, 255, 255, 0.9); }
#${ROOT_ID} .wcs-svg { position: absolute; left: 0; top: 0; overflow: visible; }
#${ROOT_ID} .wcs-cursor { position: absolute; z-index: 2; left: 0; top: 0; width: 26px; height: 26px; margin: -2px 0 0 -3px; opacity: 0; transition: transform 0.38s cubic-bezier(0.3, 0.7, 0.2, 1), opacity 0.25s; filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.45)); }
#${ROOT_ID} .wcs-cursor.on { opacity: 1; }
#${ROOT_ID} .wcs-ripple { position: absolute; z-index: 2; width: 40px; height: 40px; margin: -20px 0 0 -20px; border-radius: 50%; border: 3px solid ${TONES.info}; box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.8); animation: wcs-ripple 0.55s ease-out forwards; }
@keyframes wcs-in { from { opacity: 0; } }
@keyframes wcs-pulse { 50% { box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.85), 0 0 30px var(--tone); } }
@keyframes wcs-ripple { from { transform: scale(0.4); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { #${ROOT_ID} .wcs-ov, #${ROOT_ID} .wcs-ring, #${ROOT_ID} .wcs-ripple { animation: none; } #${ROOT_ID} .wcs-cursor { transition: opacity 0.2s; } }
`;
const CURSOR_SVG = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2.5 L4 19.5 L8.6 15.4 L11.6 22 L14.6 20.7 L11.7 14.3 L18 14.3 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const SVG_NS = 'http://www.w3.org/2000/svg';

function createScreen({ win }) {
  const doc = win.document;
  let capture = null;                 // { stream, track, video }
  const listeners = new Set();
  const refs = new Map();             // 'e12' → WeakRef(element)
  let refN = 0;
  const overlays = new Map();         // 'o3' → overlay
  let overlayN = 0;
  let frame = 0;
  let cursor = null, cursorPos = null, cursorTimer = 0;

  const emit = () => { for (const f of listeners) { try { f(); } catch (_) { /* listener gone */ } } };

  // ── Screen space ───────────────────────────────────────────────────────────
  const space = () => {
    const w = win.innerWidth, h = win.innerHeight;
    const s = Math.min(1, MAX_W / w, MAX_H / h);
    return { s, w: Math.round(w * s), h: Math.round(h * s), cssW: w, cssH: h };
  };
  const pt = (v) => Math.round(v * space().s);

  // ── Seeing: this tab, shared by the user ───────────────────────────────────
  const sharing = () => !!(capture && capture.track.readyState === 'live');
  // Must run from the user's click (browsers ask only then).
  async function startSharing() {
    if (sharing()) return;
    const md = win.navigator.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== 'function') throw new Error('This browser can\'t share a tab.');
    const stream = await md.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude' });
    const track = stream.getVideoTracks()[0];
    const stopAll = () => stream.getTracks().forEach((t) => t.stop());
    if (!track) { stopAll(); throw new Error('Nothing was shared.'); }
    // Only this tab: cropping to an element of this document works only on a capture of this tab.
    let own = false;
    if (typeof track.cropTo === 'function' && typeof win.CropTarget === 'function') {
      try {
        await track.cropTo(await win.CropTarget.fromElement(doc.documentElement));
        own = true;
        await track.cropTo(null);
      } catch (_) { own = false; }
    } else {
      const st = track.getSettings ? track.getSettings() : {};
      own = st.displaySurface === 'browser' && st.width && st.height && Math.abs(st.width / st.height - win.innerWidth / win.innerHeight) < 0.03;
    }
    if (!own) { stopAll(); throw new Error('Share this tab (the one the OS is in), not another tab, window or screen.'); }
    const video = doc.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    track.addEventListener('ended', () => { if (capture && capture.track === track) { capture = null; emit(); } });
    capture = { stream, track, video };
    emit();
  }
  function stopSharing() {
    if (!capture) return;
    capture.stream.getTracks().forEach((t) => t.stop());
    capture = null;
    emit();
  }

  async function screenshot() {
    if (!sharing()) throw new Error('Screen sharing is off, so the screen can\'t be seen. Ask the user to share the tab (the eye button next to Screen, under the message box), or use find_elements, which works without it.');
    const { video } = capture;
    // A fresh frame if one comes soon; a still page sends none, and the last one is current.
    if (typeof video.requestVideoFrameCallback === 'function') {
      await new Promise((resolve) => { const t = win.setTimeout(resolve, 150); video.requestVideoFrameCallback(() => { win.clearTimeout(t); resolve(); }); });
    }
    if (!video.videoWidth) throw new Error('The shared screen isn\'t ready yet. Try again in a moment.');
    const sp = space();
    const canvas = doc.createElement('canvas');
    canvas.width = sp.w;
    canvas.height = sp.h;
    canvas.getContext('2d').drawImage(video, 0, 0, video.videoWidth, video.videoHeight, 0, 0, sp.w, sp.h);
    const url = canvas.toDataURL('image/jpeg', 0.85);
    return { width: sp.w, height: sp.h, media_type: 'image/jpeg', data: url.slice(url.indexOf(',') + 1) };
  }

  // ── Geometry across frames ─────────────────────────────────────────────────
  // An element's box in the desktop's coordinates (CSS pixels), through the frames it is in.
  function topRectOf(el) {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    let x = r.left, y = r.top;
    let w = el.ownerDocument.defaultView;
    while (w && w !== win) {
      const fe = w.frameElement;
      if (!fe) return null;
      const pw = fe.ownerDocument.defaultView;
      const fr = fe.getBoundingClientRect();
      const cs = pw.getComputedStyle(fe);
      x += fr.left + fe.clientLeft + (parseFloat(cs.paddingLeft) || 0);
      y += fr.top + fe.clientTop + (parseFloat(cs.paddingTop) || 0);
      w = pw;
    }
    return { x, y, w: r.width, h: r.height };
  }
  const inRoot = (el) => { const root = doc.getElementById(ROOT_ID); return !!(root && root.contains(el)); };
  // What is at a point (desktop CSS pixels): the element in the deepest same-origin frame, or the
  // sandboxed frame that stops the search.
  function hitTest(x, y) {
    let d = doc, ox = 0, oy = 0;
    for (let depth = 0; depth < 10; depth++) {
      const list = d.elementsFromPoint(x - ox, y - oy).filter((e) => d !== doc || !inRoot(e));
      const el = list[0];
      if (!el) return null;
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let inner = null;
        try { inner = el.contentDocument; } catch (_) { inner = null; }
        if (!inner || !inner.documentElement) return { el, blocked: true };
        const fr = el.getBoundingClientRect();
        const cs = d.defaultView.getComputedStyle(el);
        ox += fr.left + el.clientLeft + (parseFloat(cs.paddingLeft) || 0);
        oy += fr.top + el.clientTop + (parseFloat(cs.paddingTop) || 0);
        d = inner;
        continue;
      }
      return { el, x: x - ox, y: y - oy };
    }
    return null;
  }
  // The OS window (.window in the desktop document) an element is in, or null for the desktop.
  function windowOf(el) {
    let node = el;
    let w = el.ownerDocument.defaultView;
    while (w && w !== win) {
      node = w.frameElement;
      if (!node) return null;
      w = node.ownerDocument.defaultView;
    }
    return (node.closest && node.closest('.window')) || null;
  }
  function windowInfo(box) {
    if (!box) return { key: 'desktop', title: 'the desktop', name: '', z: -1 };
    const t = box.querySelector('.window-header .title span:last-child');
    const title = ((t && t.textContent) || box.getAttribute('aria-label') || box.getAttribute('data-name') || 'a window').trim();
    return { key: box.getAttribute('data-pid') || title, title, name: box.getAttribute('data-name') || '', z: Number(win.getComputedStyle(box).zIndex) || 0, active: box.classList.contains('top') };
  }
  const isOwn = (el) => { const box = windowOf(el); return !!(box && OWN_WINDOWS.has(box.getAttribute('data-name'))); };
  const frameName = (f) => {
    const t = (f.getAttribute('title') || f.getAttribute('aria-label') || '').trim();
    const box = windowOf(f);
    if (t) return `“${t}”`;
    if (box) return `the ${windowInfo(box).title} window`;
    return f.id === 'vfs-dock-iframe' ? 'the dock' : '';
  };

  // ── Describing elements ────────────────────────────────────────────────────
  const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  function labelOf(el) {
    const attr = (n) => squash(el.getAttribute && el.getAttribute(n));
    let t = attr('aria-label') || attr('title') || attr('alt');
    if (!t && el.getAttribute && el.getAttribute('aria-labelledby')) {
      t = squash(el.getAttribute('aria-labelledby').split(/\s+/).map((id) => { const n = el.ownerDocument.getElementById(id); return n ? n.textContent : ''; }).join(' '));
    }
    if (!t && el.tagName === 'INPUT' && el.labels && el.labels.length) t = squash(el.labels[0].textContent);
    if (!t) t = attr('placeholder');
    if (!t && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) t = squash(el.innerText || el.textContent);
    if (!t) t = attr('name') || attr('data-action');
    return t.length > 80 ? `${t.slice(0, 79)}…` : t;
  }
  function roleOf(el) {
    const role = el.getAttribute && el.getAttribute('role');
    if (role) return role;
    const tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'dropdown';
    if (tag === 'TEXTAREA') return 'text area';
    if (tag === 'LABEL') return 'label';
    if (tag === 'IMG') return 'image';
    if (tag === 'INPUT') {
      const type = (el.type || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') return type;
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'range') return 'slider';
      if (type === 'file') return 'file picker';
      return type === 'password' ? 'password field' : 'text field';
    }
    if (el.isContentEditable) return 'editable text';
    if (/icon/i.test(String(el.className || ''))) return 'icon';
    return 'item';
  }
  function stateOf(el) {
    const bits = [];
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) bits.push(el.checked ? 'checked' : 'unchecked');
    else if (el.getAttribute && el.getAttribute('aria-checked')) bits.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
    if (el.getAttribute && el.getAttribute('aria-selected') === 'true') bits.push('selected');
    if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) bits.push('disabled');
    if ((el.tagName === 'INPUT' && !['checkbox', 'radio', 'password', 'file', 'button', 'submit', 'reset', 'image', 'range'].includes((el.type || 'text').toLowerCase())) || el.tagName === 'TEXTAREA') {
      const v = squash(el.value);
      bits.push(v ? `“${v.length > 40 ? `${v.slice(0, 39)}…` : v}”` : 'empty');
    }
    if (el.tagName === 'SELECT' && el.selectedOptions && el.selectedOptions[0]) bits.push(`“${squash(el.selectedOptions[0].textContent).slice(0, 40)}”`);
    return bits.length ? ` (${bits.join(', ')})` : '';
  }
  const describe = (el) => { const l = labelOf(el); return `${roleOf(el)}${l ? ` “${l}”` : ''}`; };

  // ── Finding elements ───────────────────────────────────────────────────────
  function remember(el) {
    for (const [k, ref] of refs) if (ref.deref() === el) return k;
    const id = `e${++refN}`;
    refs.set(id, new WeakRef(el));
    if (refs.size > 2000) refs.delete(refs.keys().next().value);
    return id;
  }
  function deref(id) {
    const ref = refs.get(String(id || '').trim());
    const el = ref && ref.deref();
    return el && el.isConnected ? el : null;
  }
  // Candidates in one document (and, through its frames, the documents inside it).
  function collect(d, out, depth) {
    if (depth > 8 || !d || !d.body) return;
    const seen = new Set();
    const add = (el) => { if (!seen.has(el)) { seen.add(el); out.push(el); } };
    d.querySelectorAll(CLICKABLE).forEach(add);
    // Things that only look clickable (a pointer cursor), outermost only: desktop icons, rows, cards.
    const all = d.body.getElementsByTagName('*');
    const view = d.defaultView;
    for (let i = 0; i < all.length && i < SCAN_LIMIT; i++) {
      const el = all[i];
      if (seen.has(el)) continue;
      const cs = view.getComputedStyle(el);
      if (cs.cursor !== 'pointer') continue;
      const parent = el.parentElement;
      if (parent && view.getComputedStyle(parent).cursor === 'pointer') continue;
      add(el);
    }
    d.querySelectorAll('iframe, frame').forEach((f) => {
      let inner = null;
      try { inner = f.contentDocument; } catch (_) { inner = null; }
      if (inner) collect(inner, out, depth + 1);
    });
  }
  function findElements({ query } = {}) {
    const sp = space();
    const found = [];
    const candidates = [];
    collect(doc, candidates, 0);
    for (const el of candidates) {
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME' || inRoot(el)) continue;
      const r = topRectOf(el);
      if (!r || r.w < 2 || r.h < 2) continue;
      // The visible part, inside the viewport.
      const x0 = Math.max(r.x, 0), y0 = Math.max(r.y, 0), x1 = Math.min(r.x + r.w, sp.cssW), y1 = Math.min(r.y + r.h, sp.cssH);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const hit = hitTest(cx, cy);
      if (!hit || hit.blocked || !(hit.el === el || el.contains(hit.el))) continue;  // covered
      if (isOwn(el)) continue;
      const label = labelOf(el);
      const role = roleOf(el);
      if (!label && (role === 'item' || role === 'label')) continue;
      found.push({ el, role, label, state: stateOf(el), cx, cy, win: windowInfo(windowOf(el)) });
    }
    // Inner candidates that are the same thing as an outer one (a button and the span in it).
    const kept = found.filter((f) => !found.some((g) => g !== f && g.el.contains(f.el) && g.label === f.label));
    const q = squash(query).toLowerCase();
    const matches = q ? kept.filter((f) => `${f.role} ${f.label} ${f.state}`.toLowerCase().includes(q)) : kept;
    // Front windows first, then the desktop; top to bottom, left to right.
    matches.sort((a, b) => (b.win.z - a.win.z) || (a.cy - b.cy) || (a.cx - b.cx));
    const shown = matches.slice(0, LIST_LIMIT);
    const lines = [`Screen ${sp.w}×${sp.h} (screenshot pixels; each position is the element's centre). Only this tab: sandboxed frames such as the dock can't be listed or clicked.`];
    let group = null;
    for (const f of shown) {
      if (f.win.key !== group) {
        group = f.win.key;
        lines.push(f.win.key === 'desktop' ? 'The desktop:' : `Window “${f.win.title}” (${f.win.name}${f.win.active ? ', in front' : ''}):`);
      }
      lines.push(`  ${remember(f.el)} ${f.role}${f.label ? ` “${f.label}”` : ''}${f.state} at (${pt(f.cx)}, ${pt(f.cy)})`);
    }
    if (!shown.length) lines.push(q ? `Nothing on screen matches “${query}”.` : 'Nothing clickable is on screen.');
    if (matches.length > shown.length) lines.push(`… and ${matches.length - shown.length} more; pass a query to narrow the list.`);
    return lines.join('\n');
  }

  // ── Targets (click and overlays) ───────────────────────────────────────────
  // { element } or { x, y } in screen space → what is there, or an error.
  function resolveTarget(input, { forClick = false } = {}) {
    const sp = space();
    let cx, cy, wanted = null, hit;
    if (input.element) {
      wanted = deref(input.element);
      if (!wanted) throw new Error(`${input.element} isn't on the screen any more (or never was). Call find_elements again.`);
      const r = topRectOf(wanted);
      if (!r || r.w < 1 || r.h < 1) throw new Error(`${input.element} is hidden right now.`);
      const x0 = Math.max(r.x, 0), y0 = Math.max(r.y, 0), x1 = Math.min(r.x + r.w, sp.cssW), y1 = Math.min(r.y + r.h, sp.cssH);
      if (x1 <= x0 || y1 <= y0) throw new Error(`${input.element} is off the screen.`);
      cx = (x0 + x1) / 2;
      cy = (y0 + y1) / 2;
      hit = hitTest(cx, cy);
      if (forClick && (!hit || hit.blocked || !(hit.el === wanted || wanted.contains(hit.el)))) {
        const over = hit && !hit.blocked ? `${describe(hit.el)} (${windowInfo(windowOf(hit.el)).title})` : 'something else';
        throw new Error(`${input.element} is covered by ${over}. Bring its window to the front or close what covers it first.`);
      }
    } else {
      if (typeof input.x !== 'number' || typeof input.y !== 'number') throw new Error('Give an element id from find_elements, or both x and y.');
      if (input.x < 0 || input.y < 0 || input.x >= sp.w || input.y >= sp.h) throw new Error(`(${input.x}, ${input.y}) is off the screen, which is ${sp.w}×${sp.h}.`);
      cx = input.x / sp.s;
      cy = input.y / sp.s;
      hit = hitTest(cx, cy);
      if (forClick && !hit) throw new Error(`Nothing is at (${input.x}, ${input.y}).`);
    }
    if (hit && hit.blocked && forClick) {
      const name = frameName(hit.el);
      throw new Error(`(${pt(cx)}, ${pt(cy)}) is inside ${name ? `${name}, ` : ''}a sandboxed frame that can't be clicked from here.`);
    }
    const el = wanted || (hit && !hit.blocked ? hit.el : null);
    if (forClick && el && isOwn(el)) throw new Error('That is the Claude window itself, which Claude can\'t click.');
    const win0 = el ? windowInfo(windowOf(el)) : null;
    return { el, hitEl: hit && !hit.blocked ? hit.el : null, x: cx, y: cy, sx: pt(cx), sy: pt(cy), label: el ? describe(el) : `the point (${pt(cx)}, ${pt(cy)})`, where: win0 ? win0.title : '' };
  }

  // ── The overlay layer ──────────────────────────────────────────────────────
  function root() {
    if (!doc.getElementById(STYLE_ID)) {
      const st = doc.createElement('style');
      st.id = STYLE_ID;
      st.textContent = STYLE;
      doc.head.appendChild(st);
    }
    let r = doc.getElementById(ROOT_ID);
    if (!r) {
      r = doc.createElement('div');
      r.id = ROOT_ID;
      r.setAttribute('aria-live', 'polite');
      doc.body.appendChild(r);
    }
    return r;
  }
  const make = (tag, className, parent) => { const n = doc.createElement(tag); if (className) n.className = className; if (parent) parent.appendChild(n); return n; };

  // ── The pointer ────────────────────────────────────────────────────────────
  function moveCursor(x, y) {
    const r = root();
    if (!cursor || !cursor.isConnected) {
      cursor = make('div', 'wcs-cursor', r);
      cursor.innerHTML = CURSOR_SVG;  // a fixed string, no data in it
      cursorPos = null;
    }
    const start = cursorPos || { x: clamp(x - 90, 0, win.innerWidth), y: clamp(y + 70, 0, win.innerHeight) };
    if (!cursorPos) { cursor.style.transition = 'none'; cursor.style.transform = `translate(${start.x}px, ${start.y}px)`; void cursor.offsetWidth; cursor.style.transition = ''; }
    cursor.classList.add('on');
    cursor.style.transform = `translate(${x}px, ${y}px)`;
    cursorPos = { x, y };
    win.clearTimeout(cursorTimer);
    cursorTimer = win.setTimeout(() => { if (cursor) cursor.classList.remove('on'); cursorPos = null; }, 3500);
    return new Promise((resolve) => win.setTimeout(resolve, 420));
  }
  function ripple(x, y) {
    const n = make('div', 'wcs-ripple', root());
    n.style.left = `${x}px`;
    n.style.top = `${y}px`;
    win.setTimeout(() => n.remove(), 700);
  }

  // ── Clicking ───────────────────────────────────────────────────────────────
  function focusFor(target) {
    const f = target.closest && target.closest('input, textarea, select, button, a[href], summary, [tabindex], [contenteditable=""], [contenteditable="true"]');
    try { (f || target).ownerDocument.defaultView.focus(); } catch (_) { /* fine */ }
    if (f && typeof f.focus === 'function') { try { f.focus({ preventScroll: true }); } catch (_) { /* fine */ } }
  }
  function dispatchClick(target, x, y, { button = 'left', double = false } = {}) {
    const w = target.ownerDocument.defaultView;
    const base = { bubbles: true, cancelable: true, composed: true, view: w, clientX: x, clientY: y, screenX: x, screenY: y };
    const P = w.PointerEvent || w.MouseEvent;
    const ptr = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
    const fire = (type, Ctor, extra) => target.dispatchEvent(new Ctor(type, { ...base, ...extra }));
    const b = button === 'right' ? 2 : 0;
    const held = button === 'right' ? 2 : 1;
    fire('pointerover', P, ptr); fire('mouseover', w.MouseEvent, {});
    fire('pointermove', P, ptr); fire('mousemove', w.MouseEvent, {});
    const press = (detail) => {
      fire('pointerdown', P, { ...ptr, button: b, buttons: held });
      if (fire('mousedown', w.MouseEvent, { button: b, buttons: held, detail })) focusFor(target);
      fire('pointerup', P, { ...ptr, button: b, buttons: 0 });
      fire('mouseup', w.MouseEvent, { button: b, buttons: 0, detail });
      if (button !== 'right') fire('click', w.MouseEvent, { button: 0, buttons: 0, detail });
    };
    press(1);
    if (double && button !== 'right') { press(2); fire('dblclick', w.MouseEvent, { button: 0, buttons: 0, detail: 2 }); }
    if (button === 'right') fire('contextmenu', w.MouseEvent, { button: 2, buttons: 0, detail: 1 });
  }
  async function click(input, planned, { button = 'left', double = false } = {}) {
    // The screen may have changed while the user was deciding.
    const now = resolveTarget(input, { forClick: true });
    if (planned && planned.el && now.el !== planned.el) throw new Error('The screen changed while waiting for approval, so nothing was clicked. Look again.');
    await moveCursor(now.x, now.y);
    const again = hitTest(now.x, now.y);
    if (!again || again.blocked || isOwn(again.el)) throw new Error('Something else moved under the pointer, so nothing was clicked. Look again.');
    ripple(now.x, now.y);
    dispatchClick(again.el, again.x, again.y, { button, double });
    const what = `${button === 'right' ? 'Right-clicked' : double ? 'Double-clicked' : 'Clicked'} ${now.label}${now.where ? ` in ${now.where}` : ''} at (${now.sx}, ${now.sy})`;
    return `${what}. Check what happened with screenshot or find_elements before going on.`;
  }

  // ── Overlays ───────────────────────────────────────────────────────────────
  function place(R, bw, bh, gap, vw, vh, prefer) {
    const room = { bottom: vh - (R.y + R.h), top: R.y, right: vw - (R.x + R.w), left: R.x };
    const fits = (s) => (s === 'bottom' || s === 'top' ? room[s] >= bh + gap + 8 : room[s] >= bw + gap + 8);
    const order = prefer ? [prefer, 'bottom', 'top', 'right', 'left'] : ['bottom', 'top', 'right', 'left'];
    const side = order.find(fits) || 'inside';
    const cx = R.x + R.w / 2, cy = R.y + R.h / 2;
    let left = cx - bw / 2, top = cy - bh / 2;
    if (side === 'bottom') top = R.y + R.h + gap;
    else if (side === 'top') top = R.y - gap - bh;
    else if (side === 'right') left = R.x + R.w + gap;
    else if (side === 'left') left = R.x - gap - bw;
    return { side, left: clamp(left, 8, Math.max(8, vw - bw - 8)), top: clamp(top, 8, Math.max(8, vh - bh - 8)) };
  }
  // The point on rectangle R nearest to (px, py), pushed out by `pad`.
  const edgePoint = (R, px, py, pad) => ({ x: clamp(px, R.x - pad, R.x + R.w + pad), y: clamp(py, R.y - pad, R.y + R.h + pad) });

  function overlayRect(o) {
    if (o.el) {
      if (!o.el.isConnected) return null;
      const r = topRectOf(o.el);
      return r && r.w > 0 && r.h > 0 ? r : { hidden: true };
    }
    return o.rect;
  }
  function layout(o) {
    const vw = win.innerWidth, vh = win.innerHeight;
    const R = o.shape === 'banner' ? null : overlayRect(o);
    if (o.shape !== 'banner' && !R) { removeOverlay(o.id); return; }
    o.node.style.display = R && R.hidden ? 'none' : '';
    if (R && R.hidden) return;
    const pad = o.shape === 'circle' ? 10 : 6;
    if (o.ring) {
      o.ring.style.left = `${R.x - pad}px`; o.ring.style.top = `${R.y - pad}px`;
      o.ring.style.width = `${R.w + pad * 2}px`; o.ring.style.height = `${R.h + pad * 2}px`;
    }
    if (o.badge) {
      const bw = o.badge.offsetWidth, bh = o.badge.offsetHeight;
      o.badge.style.left = `${clamp(R.x + R.w - bw / 2, 4, vw - bw - 4)}px`;
      o.badge.style.top = `${clamp(R.y - bh / 2, 4, vh - bh - 4)}px`;
    }
    if (!o.bubble) return;
    const bw = o.bubble.offsetWidth, bh = o.bubble.offsetHeight;
    if (o.shape === 'banner') {
      o.bubble.style.left = `${clamp((vw - bw) / 2, 8, vw - bw - 8)}px`;
      o.bubble.style.top = `${o.position === 'bottom' ? vh - bh - 90 : 16}px`;
      return;
    }
    const gap = o.shape === 'arrow' ? 64 : o.ring ? pad + 10 : 14;
    const p = place(R, bw, bh, gap, vw, vh, o.position);
    o.bubble.style.left = `${p.left}px`;
    o.bubble.style.top = `${p.top}px`;
    const cx = R.x + R.w / 2, cy = R.y + R.h / 2;
    if (o.tip) {
      o.tip.style.display = p.side === 'inside' ? 'none' : '';
      if (p.side === 'bottom' || p.side === 'top') {
        o.tip.style.left = `${clamp(cx - p.left - 6, 10, bw - 22)}px`;
        o.tip.style.top = p.side === 'bottom' ? '-6px' : `${bh - 6}px`;
      } else {
        o.tip.style.top = `${clamp(cy - p.top - 6, 10, bh - 22)}px`;
        o.tip.style.left = p.side === 'right' ? '-6px' : `${bw - 6}px`;
      }
    }
    if (o.svg) {
      // From the middle of the bubble's side that faces the target, to the target's edge.
      const from = p.side === 'bottom' ? { x: clamp(cx, p.left + 16, p.left + bw - 16), y: p.top }
        : p.side === 'top' ? { x: clamp(cx, p.left + 16, p.left + bw - 16), y: p.top + bh }
          : p.side === 'right' ? { x: p.left, y: clamp(cy, p.top + 12, p.top + bh - 12) }
            : p.side === 'left' ? { x: p.left + bw, y: clamp(cy, p.top + 12, p.top + bh - 12) }
              : { x: p.left + bw / 2, y: p.top + bh };
      const to = edgePoint(R, from.x, from.y, 4);
      const ang = Math.atan2(to.y - from.y, to.x - from.x);
      const head = 14 + SIZES[o.size].bw * 2;
      const back = { x: to.x - Math.cos(ang) * head * 0.8, y: to.y - Math.sin(ang) * head * 0.8 };
      const wing = (a) => `${to.x - Math.cos(ang + a) * head},${to.y - Math.sin(ang + a) * head}`;
      o.line.setAttribute('x1', from.x); o.line.setAttribute('y1', from.y);
      o.line.setAttribute('x2', back.x); o.line.setAttribute('y2', back.y);
      o.head.setAttribute('points', `${to.x},${to.y} ${wing(0.45)} ${wing(-0.45)}`);
      o.svg.setAttribute('width', vw); o.svg.setAttribute('height', vh);
    }
  }
  function tick() {
    frame = 0;
    for (const o of [...overlays.values()]) layout(o);
    if (overlays.size) frame = win.requestAnimationFrame(tick);
  }
  const startTicking = () => { if (!frame) frame = win.requestAnimationFrame(tick); };

  function removeOverlay(id) {
    const o = overlays.get(id);
    if (!o) return false;
    overlays.delete(id);
    win.clearTimeout(o.timer);
    for (const off of o.cleanup) { try { off(); } catch (_) { /* gone */ } }
    o.node.remove();
    return true;
  }

  // input: { shape, text?, element? | x, y, width?, height?, size?, tone?, duration_seconds?, position? }
  // internal: { preview: true } for the highlight shown while a click waits for approval.
  function showOverlay(input, { internal = false } = {}) {
    const shape = input.shape || 'callout';
    if (!SHAPES.includes(shape)) throw new Error(`shape must be one of ${SHAPES.join(', ')}.`);
    const size = SIZES[input.size] ? input.size : 'medium';
    const toneName = TONES[input.tone] ? input.tone : 'info';
    const text = String(input.text || '').split('\n').map(squash).join('\n').trim().slice(0, MAX_TEXT);
    if (['callout', 'arrow', 'banner', 'badge'].includes(shape) && !text) throw new Error(`A ${shape} needs text.`);
    const sp = space();
    let target = null;
    if (internal && input.target) {
      target = input.target;
    } else if (shape !== 'banner') {
      if (!input.element && (typeof input.x !== 'number' || typeof input.y !== 'number')) throw new Error('Give an element id from find_elements, or x and y (and optionally width and height) in screenshot pixels.');
      if (input.element) {
        const t = resolveTarget(input);
        if (isOwn(t.el)) throw new Error('That is the Claude window itself; point at something else.');
        target = { el: t.el, label: t.label, where: t.where };
      } else {
        const w = typeof input.width === 'number' ? Math.max(0, input.width) : 0;
        const h = typeof input.height === 'number' ? Math.max(0, input.height) : 0;
        if (input.x < 0 || input.y < 0 || input.x > sp.w || input.y > sp.h) throw new Error(`(${input.x}, ${input.y}) is off the screen, which is ${sp.w}×${sp.h}.`);
        // A point (no size) is a small circle around it; a box starts at x, y.
        const rect = w && h ? { x: input.x / sp.s, y: input.y / sp.s, w: w / sp.s, h: h / sp.s } : { x: input.x / sp.s - 16, y: input.y / sp.s - 16, w: 32, h: 32 };
        const hit = hitTest(rect.x + rect.w / 2, rect.y + rect.h / 2);
        target = { rect, hitEl: hit && !hit.blocked ? hit.el : null, label: `(${input.x}, ${input.y})`, where: hit && !hit.blocked ? windowInfo(windowOf(hit.el)).title : '' };
      }
    }
    while (overlays.size >= MAX_OVERLAYS) removeOverlay(overlays.keys().next().value);

    const id = internal ? `p${++overlayN}` : `o${++overlayN}`;
    const node = make('div', 'wcs-ov', root());
    node.dataset.overlay = id;
    node.dataset.shape = shape;
    const sz = SIZES[size];
    node.style.setProperty('--tone', TONES[toneName]);
    node.style.setProperty('--fs', `${sz.fs}px`);
    node.style.setProperty('--pad', sz.pad);
    node.style.setProperty('--mw', `${sz.mw}px`);
    node.style.setProperty('--bw', `${sz.bw}px`);
    const o = { id, shape, size, node, el: target && target.el, rect: target && target.rect, position: ['top', 'bottom', 'left', 'right'].includes(input.position) ? input.position : null, cleanup: [] };
    if (shape === 'ring' || shape === 'circle') o.ring = make('div', `wcs-ring${shape === 'circle' ? ' circle' : ''}`, node);
    if (shape === 'spotlight') o.ring = make('div', 'wcs-spot', node);
    if (shape === 'badge') { o.badge = make('div', 'wcs-badge', node); o.badge.textContent = text; }
    if (shape === 'arrow') {
      o.svg = doc.createElementNS(SVG_NS, 'svg');
      o.svg.setAttribute('class', 'wcs-svg');
      o.line = doc.createElementNS(SVG_NS, 'line');
      o.line.setAttribute('stroke', TONES[toneName]);
      o.line.setAttribute('stroke-width', String(sz.bw + 2));
      o.line.setAttribute('stroke-linecap', 'round');
      o.head = doc.createElementNS(SVG_NS, 'polygon');
      o.head.setAttribute('fill', TONES[toneName]);
      o.svg.append(o.line, o.head);
      node.appendChild(o.svg);
    }
    if (text && shape !== 'badge') {
      o.bubble = make('div', 'wcs-bubble', node);
      const span = make('span', '', o.bubble);
      span.textContent = text;
      if (shape === 'callout') o.tip = make('div', 'wcs-tip', o.bubble);
      if (!internal) {
        o.bubble.classList.add('has-x');
        const x = make('button', 'wcs-x', o.bubble);
        x.type = 'button';
        x.textContent = '×';
        x.setAttribute('aria-label', 'Dismiss');
        x.addEventListener('click', () => removeOverlay(id));
      }
    }
    // Gone when the user clicks the thing it points at.
    const clickTarget = target && (target.el || target.hitEl);
    if (!internal && clickTarget && input.dismiss_on_click !== false) {
      const off = () => removeOverlay(id);
      clickTarget.addEventListener('pointerdown', off, { capture: true, once: true });
      o.cleanup.push(() => clickTarget.removeEventListener('pointerdown', off, { capture: true }));
    }
    const secs = internal ? 0 : typeof input.duration_seconds === 'number' ? clamp(input.duration_seconds, 0, 300) : 10;
    if (secs > 0) o.timer = win.setTimeout(() => removeOverlay(id), secs * 1000);
    overlays.set(id, o);
    layout(o);
    startTicking();
    const at = target ? ` at ${target.label}${target.where ? ` in ${target.where}` : ''}` : '';
    return { id, text: `Showing ${shape} ${id}${at}${secs > 0 ? ` for ${secs} s` : ' until the user dismisses it'}${clickTarget && input.dismiss_on_click !== false ? '; it goes away when the user clicks there' : ''}.` };
  }
  function clearOverlays(id) {
    if (id) return removeOverlay(String(id).trim()) ? `Removed ${id}.` : `There is no overlay ${id} on screen (it may have timed out or been dismissed).`;
    const n = [...overlays.keys()].filter((k) => k.startsWith('o'));
    n.forEach(removeOverlay);
    return n.length ? `Removed ${n.length} overlay${n.length === 1 ? '' : 's'}.` : 'No overlays were on screen.';
  }
  // While a click waits for approval: a ring around what would be clicked. Returns its remover.
  function preview(t) {
    const target = t && (t.el || t.hitEl);
    if (!target) return () => {};
    const shown = showOverlay({ shape: 'ring', text: 'Claude wants to click here', tone: 'warning', size: 'small', target: { el: target, label: t.label, where: t.where } }, { internal: true });
    return () => removeOverlay(shown.id);
  }

  return {
    space, sharing, startSharing, stopSharing, screenshot, findElements, resolveTarget, click, preview,
    showOverlay, clearOverlays, onChange: (f) => { listeners.add(f); return () => listeners.delete(f); },
    // tests
    _hitTest: hitTest, _overlays: () => [...overlays.keys()],
  };
}

// `exports`, not `module.exports =`: execString hands a script `module` and `exports` as one object.
Object.assign(exports, { createScreen, SHAPES, SIZES: Object.keys(SIZES), TONES: Object.keys(TONES), MAX_W, MAX_H });
