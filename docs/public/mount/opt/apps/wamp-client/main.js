// Webamp: a Winamp-style music player (registry id `wamp-client`, command `webamp`). The id is
// kept from the package's old, wrong "WAMP Client" name, so existing installs update in place.
//
// Webamp draws its own windows straight onto the desktop document, so the OS window this
// command opens is closed at once. It plays:
//   - the demo playlist (streamed) when it is opened with no file;
//   - audio files and folders from the vfs: Files › Open with › Webamp, a drag from Files onto
//     Webamp (main window: play now; playlist: add to the end), or Webamp's menu › Play ›
//     From Files… (the system file dialog).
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

// ── "Play › From Files…": the system file dialog ────────────────────────────────────────────
// Several files and folders can be picked at once; a folder plays its audio files.

const startDir = () => {
  const last = win.__webampPickerDir;
  if (last && statOf(last)?.isDirectory()) return last;
  return statOf(`${HOME}/Music`)?.isDirectory() ? `${HOME}/Music` : HOME;
};

// Resolves with the picked paths, or null when the dialog is cancelled.
const pickAudio = async () => {
  const picked = await platform.host.showFileDialog({
    title: 'Play from Files', message: 'Choose audio files or folders. A folder plays everything in it.',
    start: startDir(), multiple: true, folders: true,
    extensions: Object.keys(AUDIO_TYPES), typeLabel: 'Audio files', confirmLabel: 'Play',
    anchor: doc.querySelector('#webamp #main-window') || doc.getElementById('webamp'),
  });
  if (!picked || !picked.length) return null;
  const first = picked[0];
  win.__webampPickerDir = first.slice(0, first.lastIndexOf('/')) || '/';
  return picked;
};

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
