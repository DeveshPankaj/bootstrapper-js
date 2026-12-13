// Webamp: a Winamp-style music player (registry id `wamp-client`, command `webamp`). The id is
// kept from the package's old, wrong "WAMP Client" name, so existing installs update in place.
//
// Webamp draws its own windows straight onto the desktop document, so the OS window this
// command opens is closed at once. It plays:
//   - the demo playlist (streamed) when it is opened with no file;
//   - audio files and folders from the vfs: Files › Open with › Webamp, a drag from Files onto
//     Webamp (main window: play now; playlist: add to the end), or Webamp's menu › Play ›
//     From Files… (a picker drawn on the desktop).
// vfs files are read with fs.readFileSync and handed to Webamp as Blobs: data, never code.

const win = window.top || window;
const doc = win.document;
const fs = platform.host.getFS();
const HOME = '/home/user1';

// What an <audio> element plays in Chromium, Firefox and Safari (the same list as Audio Player).
const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};
const MAX_TRACKS = 300; // per open / drop / pick
const MAX_DEPTH = 3;    // folder levels walked below a dropped or picked folder

const extOf = (p) => { const n = p.slice(p.lastIndexOf('/') + 1); const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i).toLowerCase() : ''; };
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const isAudio = (p) => Object.prototype.hasOwnProperty.call(AUDIO_TYPES, extOf(p));
const statOf = (p) => { try { return fs.statSync(p); } catch (_) { return null; } };
const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const naturally = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const normalize = (p) => { try { return platform.host.pathPolicy.normalizePath(String(p)); } catch (_) { return null; } };
const notify = (title, body) => { try { platform.host.callCommand('notify', { title, body, duration: 4000 }); } catch (_) {} };

// Folders first, then files, in natural name order. Hidden entries are skipped. null: unreadable.
const listDir = (dir) => {
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return null; }
  const out = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const path = joinPath(dir, name);
    const st = statOf(path);
    if (st) out.push({ name, path, isDir: st.isDirectory(), size: st.size });
  }
  return out.sort((a, b) => (a.isDir === b.isDir ? naturally(a.name, b.name) : a.isDir ? -1 : 1));
};

// The audio files among `paths`. A folder gives its own files in name order, then its subfolders'.
const collectAudio = (paths) => {
  const files = [];
  const walk = (path, depth) => {
    if (files.length >= MAX_TRACKS) return;
    const st = statOf(path);
    if (!st) return;
    if (st.isDirectory()) {
      if (depth > MAX_DEPTH) return;
      const entries = listDir(path) || [];
      for (const e of entries) if (!e.isDir) walk(e.path, depth + 1);
      for (const e of entries) if (e.isDir) walk(e.path, depth + 1);
    } else if (isAudio(path)) files.push(path);
  };
  for (const p of paths) { const path = normalize(p); if (path) walk(path, 0); }
  return files;
};

// Webamp tracks for `paths`. A file that can't be read yet (a remote machine's file that is
// still downloading throws EAGAIN) is skipped and named in a notification.
const tracksFor = (paths) => {
  const tracks = [];
  const failed = [];
  for (const path of collectAudio(paths)) {
    try {
      const data = fs.readFileSync(path);
      tracks.push({ blob: new Blob([data], { type: AUDIO_TYPES[extOf(path)] }), defaultName: baseName(path).replace(/\.[^.]+$/, '') });
    } catch (_) { failed.push(baseName(path)); }
  }
  if (failed.length) {
    notify('Webamp', `Couldn't read ${failed.length === 1 ? failed[0] : `${failed.length} files`}. If it's on a remote machine, try again once it has downloaded.`);
  }
  return tracks;
};

// ── "Play › From Files…": a picker drawn on the desktop, next to Webamp ─────────────────────

// The backdrop animates its colour, not its opacity: an ancestor with opacity < 1 becomes the
// dialog's backdrop root, and its blur would then see only the dim layer, not the desktop.
const PICKER_CSS = `
.wa-picker-backdrop { position: fixed; inset: 0; z-index: 9400; display: grid; place-items: center;
  background: rgba(0, 0, 0, 0.18); animation: wa-dim .18s var(--vs-ease, ease) both; }
.wa-picker { width: min(calc(100vw - 32px), 520px); height: min(calc(100vh - 64px), 560px);
  display: flex; flex-direction: column; overflow: hidden; border-radius: 22px;
  font: 13px/1.35 var(--vs-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  color: var(--vs-text, #fff); background: var(--vs-dialog-bg, rgba(54, 54, 60, 0.88));
  -webkit-backdrop-filter: blur(40px) saturate(1.6); backdrop-filter: blur(40px) saturate(1.6);
  box-shadow: inset 0 0 0 1px var(--vs-surface-rim, rgba(255, 255, 255, 0.18)), 0 24px 70px rgba(0, 0, 0, 0.35);
  animation: wa-rise .22s var(--vs-ease, ease) both; }
@keyframes wa-dim { from { background: transparent } }
@keyframes wa-rise { from { opacity: 0; transform: translateY(8px) scale(.98) } }
.wa-picker .ms { font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 20px; line-height: 1; letter-spacing: normal; text-transform: none; white-space: nowrap;
  direction: ltr; -webkit-font-feature-settings: 'liga'; font-feature-settings: 'liga'; -webkit-font-smoothing: antialiased; }
.wa-picker-head { display: flex; align-items: center; gap: 10px; padding: 18px 20px 10px; }
.wa-picker-head h2 { margin: 0; font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
.wa-picker-head .wa-badge { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center;
  background: linear-gradient(135deg, #ff9f0a, #ff375f); color: #fff; }
.wa-picker-bar { display: flex; align-items: center; gap: 8px; padding: 4px 16px 10px; }
.wa-round { flex: none; width: 30px; height: 30px; border-radius: 50%; border: 0; display: grid; place-items: center;
  color: var(--vs-text, #fff); background: var(--vs-fill-2, rgba(255, 255, 255, 0.13)); cursor: pointer; }
.wa-round .ms { font-size: 18px; }
.wa-round:disabled { opacity: .4; cursor: default; }
.wa-path { flex: 1; min-width: 0; display: flex; align-items: center; gap: 2px; height: 30px; padding: 0 6px;
  border-radius: 15px; background: var(--vs-recessed, rgba(0, 0, 0, 0.2)); overflow-x: auto; scrollbar-width: none; }
.wa-path::-webkit-scrollbar { display: none; }
.wa-crumb { flex: none; border: 0; background: none; color: var(--vs-text-2, rgba(255, 255, 255, 0.66));
  font: inherit; padding: 3px 7px; border-radius: 10px; cursor: pointer; white-space: nowrap; }
.wa-crumb:last-child { color: var(--vs-text, #fff); font-weight: 600; }
.wa-crumb:hover { background: var(--vs-fill-2, rgba(255, 255, 255, 0.13)); }
.wa-sep { flex: none; color: var(--vs-text-3, rgba(255, 255, 255, 0.44)); font-size: 15px; }
.wa-places { display: flex; gap: 6px; padding: 0 16px 10px; }
.wa-place { border: 0; font: inherit; font-size: 12px; display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 10px 4px 8px; border-radius: 999px; cursor: pointer;
  color: var(--vs-text-2, rgba(255, 255, 255, 0.66)); background: var(--vs-fill, rgba(255, 255, 255, 0.075)); }
.wa-place .ms { font-size: 15px; }
.wa-place[aria-current="true"] { color: var(--vs-text, #fff); background: var(--vs-fill-3, rgba(255, 255, 255, 0.21)); }
.wa-list { flex: 1; min-height: 0; overflow-y: auto; margin: 0 10px; padding: 4px; border-radius: 14px;
  background: var(--vs-recessed, rgba(0, 0, 0, 0.2)); }
.wa-list::-webkit-scrollbar { width: 10px; }
.wa-list::-webkit-scrollbar-thumb { background: var(--vs-scroll, rgba(255, 255, 255, 0.22)); border-radius: 5px;
  border: 3px solid transparent; background-clip: padding-box; }
.wa-item { width: 100%; display: flex; align-items: center; gap: 10px; border: 0; background: none; font: inherit;
  color: var(--vs-text, #fff); text-align: left; padding: 7px 10px; border-radius: 10px; cursor: pointer; }
.wa-item:hover { background: var(--vs-fill, rgba(255, 255, 255, 0.075)); }
.wa-item[aria-selected="true"] { background: var(--vs-fill-3, rgba(255, 255, 255, 0.21));
  box-shadow: inset 0 0 0 1px var(--vs-selected-rim, rgba(255, 255, 255, 0.6)); }
.wa-item .wa-ico { flex: none; width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; }
.wa-item .wa-ico.dir { color: #64b5ff; }
.wa-item .wa-ico.audio { color: #fff; background: linear-gradient(135deg, #ff9f0a, #ff375f); }
.wa-item .wa-ico .ms { font-size: 19px; }
.wa-item .wa-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wa-item .wa-meta { flex: none; color: var(--vs-text-3, rgba(255, 255, 255, 0.44)); font-size: 12px; font-variant-numeric: tabular-nums; }
.wa-item .wa-check { flex: none; color: var(--vs-text, #fff); font-size: 18px; visibility: hidden; }
.wa-item[aria-selected="true"] .wa-check { visibility: visible; }
.wa-empty { padding: 40px 16px; text-align: center; color: var(--vs-text-2, rgba(255, 255, 255, 0.66)); }
.wa-empty .ms { display: block; margin: 0 auto 8px; font-size: 32px; color: var(--vs-text-3, rgba(255, 255, 255, 0.44)); }
.wa-foot { display: flex; align-items: center; gap: 8px; padding: 12px 16px 16px; }
.wa-count { flex: 1; min-width: 0; color: var(--vs-text-2, rgba(255, 255, 255, 0.66)); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wa-btn { border: 0; font: inherit; font-weight: 600; height: 32px; padding: 0 16px; border-radius: 16px; cursor: pointer;
  color: var(--vs-text, #fff); background: var(--vs-fill-2, rgba(255, 255, 255, 0.13)); }
.wa-btn.primary { color: var(--vs-on-strong, #1c1c1e); background: var(--vs-strong, rgba(255, 255, 255, 0.94)); }
.wa-btn:disabled { opacity: .4; cursor: default; }
.wa-picker button:focus-visible { outline: 2px solid var(--vs-link, #7cc7ff); outline-offset: 1px; }
`;

const ensurePickerStyles = () => {
  if (doc.getElementById('wa-picker-styles')) return;
  const style = doc.createElement('style');
  style.id = 'wa-picker-styles';
  style.textContent = PICKER_CSS;
  doc.head.appendChild(style);
};

const h = (tag, attrs = {}, ...children) => {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c != null) el.append(c);
  return el;
};
const icon = (name, cls = '') => h('span', { class: `ms ${cls}`.trim(), 'aria-hidden': 'true' }, name);
const formatSize = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);

const startDir = () => {
  const last = win.__webampPickerDir;
  if (last && statOf(last)?.isDirectory()) return last;
  return statOf(`${HOME}/Music`)?.isDirectory() ? `${HOME}/Music` : HOME;
};

// Resolves with the picked paths, or null when the picker is cancelled.
const pickAudio = () => new Promise((resolve) => {
  doc.querySelector('.wa-picker-backdrop')?.__close?.(null);
  ensurePickerStyles();
  let dir = startDir();
  let entries = [];
  const selected = new Set();

  const close = (result) => {
    backdrop.remove();
    doc.removeEventListener('keydown', onKey, true);
    win.__webampPickerDir = dir;
    resolve(result);
  };

  const list = h('div', { class: 'wa-list', role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': 'Folders and audio files' });
  const path = h('div', { class: 'wa-path' });
  const up = h('button', { type: 'button', class: 'wa-round', 'aria-label': 'Enclosing folder', title: 'Enclosing folder', onclick: () => go(dir.slice(0, dir.lastIndexOf('/')) || '/') }, icon('arrow_upward'));
  const count = h('div', { class: 'wa-count', 'aria-live': 'polite' });
  const playFolder = h('button', { type: 'button', class: 'wa-btn', onclick: () => close([dir]) }, 'Play Folder');
  const play = h('button', { type: 'button', class: 'wa-btn primary', onclick: () => selected.size && close([...selected]) }, 'Play');
  const places = [
    { label: 'Home', icon: 'home', path: HOME },
    ...(statOf(`${HOME}/Music`)?.isDirectory() ? [{ label: 'Music', icon: 'library_music', path: `${HOME}/Music` }] : []),
    { label: 'Mounted', icon: 'storage', path: '/mnt' },
  ].map((p) => Object.assign(h('button', { type: 'button', class: 'wa-place', onclick: () => go(p.path) }, icon(p.icon), p.label), { __path: p.path }));

  const update = () => {
    const audio = entries.filter((e) => !e.isDir).length;
    count.textContent = selected.size
      ? `${selected.size} selected`
      : audio ? `${audio} audio file${audio === 1 ? '' : 's'} here` : '';
    play.disabled = !selected.size;
    play.textContent = selected.size > 1 ? `Play ${selected.size}` : 'Play';
    playFolder.disabled = !collectAudio([dir]).length;
    for (const el of list.querySelectorAll('.wa-item[data-file]')) el.setAttribute('aria-selected', String(selected.has(el.dataset.path)));
  };

  const go = (next) => {
    const target = normalize(next);
    if (!target) return;
    const items = listDir(target);
    dir = target;
    selected.clear();
    entries = (items || []).filter((e) => e.isDir || isAudio(e.path));
    up.disabled = dir === '/';
    for (const p of places) p.setAttribute('aria-current', String(p.__path === dir));

    path.replaceChildren();
    const parts = dir.split('/').filter(Boolean);
    path.append(h('button', { type: 'button', class: 'wa-crumb', onclick: () => go('/') }, 'Root'));
    parts.forEach((part, i) => {
      path.append(icon('chevron_right', 'wa-sep'));
      path.append(h('button', { type: 'button', class: 'wa-crumb', title: '/' + parts.slice(0, i + 1).join('/'), onclick: () => go('/' + parts.slice(0, i + 1).join('/')) }, part));
    });
    path.scrollLeft = path.scrollWidth;

    list.replaceChildren();
    if (!items) list.append(h('div', { class: 'wa-empty' }, icon('folder_off'), "This folder can't be read."));
    else if (!entries.length) list.append(h('div', { class: 'wa-empty' }, icon('music_off'), 'No folders or audio files here.'));
    for (const e of entries) {
      const item = e.isDir
        ? h('button', { type: 'button', class: 'wa-item', role: 'option', 'aria-selected': 'false', 'data-path': e.path, title: e.path,
            onclick: () => go(e.path) },
            h('span', { class: 'wa-ico dir' }, icon('folder')), h('span', { class: 'wa-name' }, e.name), icon('chevron_right', 'wa-meta'))
        : h('button', { type: 'button', class: 'wa-item', role: 'option', 'aria-selected': 'false', 'data-path': e.path, 'data-file': '', title: e.path,
            onclick: () => { selected.has(e.path) ? selected.delete(e.path) : selected.add(e.path); update(); },
            ondblclick: () => close([e.path]) },
            h('span', { class: 'wa-ico audio' }, icon('music_note')), h('span', { class: 'wa-name' }, e.name),
            h('span', { class: 'wa-meta' }, formatSize(e.size)), icon('check_circle', 'wa-check'));
      list.append(item);
    }
    list.scrollTop = 0;
    update();
  };

  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); }
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && selected.size) { e.preventDefault(); close([...selected]); }
  };

  const dialog = h('div', { class: 'wa-picker', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wa-picker-title' },
    h('div', { class: 'wa-picker-head' }, h('span', { class: 'wa-badge' }, icon('library_music')), h('h2', { id: 'wa-picker-title' }, 'Play from Files')),
    h('div', { class: 'wa-picker-bar' }, up, path),
    h('div', { class: 'wa-places' }, ...places),
    list,
    h('div', { class: 'wa-foot' }, count, playFolder, h('button', { type: 'button', class: 'wa-btn', onclick: () => close(null) }, 'Cancel'), play),
  );
  const backdrop = h('div', { class: 'wa-picker-backdrop', onmousedown: (e) => { if (e.target === backdrop) close(null); } }, dialog);
  backdrop.__close = close;
  doc.body.appendChild(backdrop);
  doc.addEventListener('keydown', onKey, true);
  go(dir);
  (list.querySelector('.wa-item') || play).focus();
});

// Webamp passes the picker's tracks to "replace the playlist", and treats a cancel the same way
// (it would empty the playlist), so a cancelled pick never settles.
const filePickers = [{
  contextMenuName: 'From Files…',
  requiresNetwork: false,
  filePicker: () => pickAudio().then((paths) => {
    const tracks = paths ? tracksFor(paths) : [];
    return tracks.length ? tracks : new Promise(() => {});
  }),
}];

// ── Drops from Files ───────────────────────────────────────────────────────────────────────
// Files starts its drags with effectAllowed "move", and Webamp's own drop handling asks for
// "link", which the browser refuses. So a vfs drag over Webamp is handled here, in the capture
// phase, before Webamp sees it: on the playlist it adds to the end, anywhere else it plays now.

const vfsPathsOf = (dt) => {
  try {
    const many = dt.getData('application/x-vfs-paths');
    if (many) { const list = JSON.parse(many); if (Array.isArray(list)) return list.filter((p) => typeof p === 'string'); }
  } catch (_) {}
  const one = dt.getData('application/x-vfs-path');
  return one ? [one] : [];
};
const isVfsDrag = (e) => {
  const types = e.dataTransfer ? [...e.dataTransfer.types] : [];
  return types.includes('application/x-vfs-path') || types.includes('application/x-vfs-paths');
};
const overWebamp = (e) => e.target && e.target.closest && e.target.closest('#webamp');

const installDropHandling = () => {
  if (win.__webampDropHandling) return;
  win.__webampDropHandling = true;
  const onDragOver = (e) => {
    if (!overWebamp(e) || !isVfsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
  };
  win.addEventListener('dragenter', onDragOver, true);
  win.addEventListener('dragover', onDragOver, true);
  win.addEventListener('drop', (e) => {
    if (!overWebamp(e) || !isVfsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const tracks = tracksFor(vfsPathsOf(e.dataTransfer));
    if (!tracks.length || !win.webamp) return;
    if (e.target.closest('#playlist-window')) win.webamp.appendTracks(tracks);
    else win.webamp.setTracksToPlay(tracks);
  }, true);
};

// ── The player ─────────────────────────────────────────────────────────────────────────────

// Double size: the main window (550×232), the playlist widened to match (11 extra 25px
// columns, 3 extra 29px rows) and the equalizer shaded under it. Positions are relative: Webamp
// centers the stack in the node it renders into (anchor()).
const WINDOW_LAYOUT = {
  main: { position: { top: 0, left: 0 }, shadeMode: false, closed: false },
  playlist: { position: { top: 232, left: 0 }, shadeMode: false, size: { extraHeight: 3, extraWidth: 11 }, closed: false },
  equalizer: { position: { top: 232 + 116 + 3 * 29, left: 0 }, shadeMode: true, closed: false },
};

// An empty, invisible box over the desktop area: Webamp centers its windows in it (they are drawn
// on document.body, outside it). A detached node would put them at the top-left corner.
const anchor = () => {
  let node = doc.getElementById('webamp-anchor');
  if (!node) {
    node = doc.createElement('div');
    node.id = 'webamp-anchor';
    node.setAttribute('aria-hidden', 'true');
    doc.body.appendChild(node);
  }
  const area = doc.querySelector('.content-area');
  const r = area ? area.getBoundingClientRect() : { left: 0, top: 0, width: win.innerWidth, height: win.innerHeight };
  node.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;visibility:hidden;pointer-events:none;z-index:-1`;
  return node;
};

const DEMO_MUSIC = 'https://raw.githubusercontent.com/captbaritone/webamp-music/4b556fbf/';
const DEMO_TRACKS = [
  {
    metaData: { artist: 'DJ Mike Llama', title: "Llama Whippin' Intro" },
    url: 'https://cdn.jsdelivr.net/gh/captbaritone/webamp@43434d82cfe0e37286dbbe0666072dc3190a83bc/mp3/llama-2.91.mp3',
    duration: 5.322286,
  },
  ...[
    ['Diablo_Swing_Orchestra_-_01_-_Heroines.mp3', 322.612245, 'Heroines', 'Diablo Swing Orchestra'],
    ['Eclectek_-_02_-_We_Are_Going_To_Eclecfunk_Your_Ass.mp3', 190.093061, 'We Are Going To Eclecfunk Your Ass', 'Eclectek'],
    ['Auto-Pilot_-_03_-_Seventeen.mp3', 214.622041, 'Seventeen', 'Auto-Pilot'],
    ['Muha_-_04_-_Microphone.mp3', 181.838367, 'Microphone', 'Muha'],
    ['Just_Plain_Ant_-_05_-_Stumble.mp3', 86.047347, 'Stumble', 'Just Plain Ant'],
    ['Sleaze_-_06_-_God_Damn.mp3', 226.795102, 'God Damn', 'Sleaze'],
    ['Juanitos_-_07_-_Hola_Hola_Bossa_Nova.mp3', 207.072653, 'Hola Hola Bossa Nova', 'Juanitos'],
    ['Entertainment_for_the_Braindead_-_08_-_Resolutions_Chris_Summer_Remix.mp3', 314.331429, 'Resolutions (Chris Summer Remix)', 'Entertainment for the Braindead'],
    ['Nobara_Hayakawa_-_09_-_Trail.mp3', 204.042449, 'Trail', 'Nobara Hayakawa'],
    ['Paper_Navy_-_10_-_Tongue_Tied.mp3', 201.116735, 'Tongue Tied', 'Paper Navy'],
    ['60_Tigres_-_11_-_Garage.mp3', 245.394286, 'Garage', '60 Tigres'],
    ['CM_aka_Creative_-_12_-_The_Cycle_Featuring_Mista_Mista.mp3', 221.44, 'The Cycle (Featuring Mista Mista)', 'CM aka Creative'],
  ].map(([file, duration, title, artist]) => ({ url: DEMO_MUSIC + file, duration, metaData: { title, artist } })),
];

// Skins must be served with CORS headers. They appear under Options › Skins.
const SKINS = [
  { url: 'https://r2.webampskins.org/skins/c4e6507d36c7cd088f8d3face19441aa.wsz', name: 'Museum Skin 1' },
  { url: 'https://r2.webampskins.org/skins/b2a45ec6829c60d8ccb66cfce2b6e9c7.wsz', name: 'Museum Skin 2' },
  { url: 'https://archive.org/cors/winampskin_Green-Dimension-V2/Green-Dimension-V2.wsz', name: 'Green Dimension V2' },
  { url: 'https://archive.org/cors/winampskin_mac_os_x_1_5-aqua/mac_os_x_1_5-aqua.wsz', name: 'Mac OS X v1.5 (Aqua)' },
];

// `tracks` null: open with the demo playlist (first open) or as it was (later opens).
const openPlayer = (Webamp, tracks) => {
  if (win.webamp) {
    win.webamp.reopen();
    if (tracks) win.webamp.setTracksToPlay(tracks);
    else win.webamp.play();
    return;
  }
  const webamp = new Webamp({
    zIndex: 10,
    windowLayout: WINDOW_LAYOUT,
    enableDoubleSizeMode: true,
    availableSkins: SKINS,
    initialTracks: tracks || DEMO_TRACKS,
    filePickers,
  });
  win.webamp = webamp;
  installDropHandling();
  webamp.renderWhenReady(anchor()).then(() => webamp.play());
};

// Webamp 2.2.0, vendored (audit NET-12): docs/public/vendor/webamp/2.2.0/webamp.bundle.min.js is
// byte-for-byte npm webamp@2.2.0 package/built/webamp.bundle.min.js (tarball integrity
// sha512-XzKr65Z4d+4rxA1J//aPkZRqvPS0aqAxpryNKaWt/EDQ4uCJadxjr966QElagH+iZxWMCDekW5dV/dTx5b+WPQ==,
// MIT, LICENSE.txt alongside). It's fetched with Subresource Integrity, so only those exact bytes
// ever run — they render into the top document by design (a sandboxed Webamp window comes with
// the app runtime). Its UMD wrapper takes the CommonJS branch here, so nothing else is consulted.
const WEBAMP_URL = '/public/vendor/webamp/2.2.0/webamp.bundle.min.js';
const WEBAMP_SRI = 'sha384-+AKhGEx9w4GEb4tXumyWRl7ZsS0PH+wBLRqhvmZBo5S5GrAHYMUzU67tD8EPcIj9';
const loadWebamp = () => {
  if (win.Webamp) return Promise.resolve(win.Webamp);
  if (!win.__webampLoad) {
    win.__webampLoad = fetch(WEBAMP_URL, { integrity: WEBAMP_SRI })
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.text(); })
      .then((code) => {
        const mod = { exports: {} };
        new Function('module', 'exports', 'define', code)(mod, mod.exports, undefined);
        const Webamp = mod.exports && typeof mod.exports.default === 'function' ? mod.exports.default : mod.exports;
        if (typeof Webamp !== 'function') throw new Error('unexpected Webamp bundle');
        win.Webamp = Webamp;
        return Webamp;
      })
      .catch((e) => { win.__webampLoad = null; throw e; });
  }
  return win.__webampLoad;
};

// (body, props, ...paths): paths are vfs files or folders (Files › Open with passes one).
platform.host.registerCommand(
  'webamp',
  (...args) => {
    const paths = args.slice(2).filter((a) => typeof a === 'string' && a);
    // Webamp draws its own windows (with their own close and minimize) on the desktop, so the
    // OS window opened for this command would only linger as an empty taskbar entry.
    args[1]?.close?.();
    let tracks = null;
    if (paths.length) {
      tracks = tracksFor(paths);
      if (!tracks.length) { notify('Webamp', 'There is no audio file to play there.'); return; }
    }
    loadWebamp()
      .then((Webamp) => openPlayer(Webamp, tracks))
      .catch((e) => {
        console.error('[webamp] could not load the vendored Webamp bundle:', e);
        notify('Webamp', "Webamp couldn't be loaded.");
      });
  },
  {
    callable: true,
    icon: 'music_note',
    title: 'Webamp',
    fullScreen: false,
    fileExtensions: Object.keys(AUDIO_TYPES),
    header: { style: { backgroundColor: '' } },
  }
);
