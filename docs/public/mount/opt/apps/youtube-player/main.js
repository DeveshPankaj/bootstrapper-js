const platform = window.platform;
const _APP_DIR = platform._appDir || null;
const APP_DIR = _APP_DIR || '/opt/apps/youtube-player';

// `link`: a YouTube address to play right away (Bookmarks' "Open in YouTube Player", from
// urlPatterns below — decisions.md D18). It reaches the page as a value ($args), never as code,
// and the page plays it only if it parses as a YouTube link.
platform.host.registerCommand('ui.youtube-player', (body, props, link) => {
  const iframeCmd = platform.host.getCommand('ui.iframe');
  if (!iframeCmd || !body) return;
  const htmlPath = `${APP_DIR}/main.html`;
  const args = typeof link === 'string' && link.length <= 2048 ? [link] : [];
  iframeCmd.exec(body, props, htmlPath, ...args);
  // Room for the player, the playlists sidebar and a few tracks.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - 1020)), top: Math.max(8, Math.min(r.top, vh - 740)), width: Math.min(1000, vw - 16), height: Math.min(720, vh - 16) });
  } catch (_) {}
}, {
  title: 'YouTube Player',
  icon: 'smart_display',
  description: 'Watch YouTube links, build your own playlists, and download what you play',
  // Links this app can open (offered as "Open in YouTube Player"; src/kernel/link-patterns.ts).
  urlPatterns: ['*.youtube.com/watch*', '*.youtube.com/shorts/*', '*.youtube.com/live/*', '*.youtube.com/embed/*', '*.youtube.com/playlist*', 'youtu.be/*', '*.youtube-nocookie.com/embed/*'],
});

// Downloads (downloads.js): the engine and the list of downloads, loaded the first time a window asks
// and kept here, so a download carries on after its window closes. The windows draw it.
let downloads = null;
platform.host.registerCommand('youtube-player.downloads', () => {
  if (!downloads) {
    const source = platform.host.getFS().readFileSync(`${APP_DIR}/downloads.js`, 'utf8');
    downloads = platform.host.execString(source, `/(sw)${APP_DIR}/downloads.js`, platform).create({ platform, appDir: APP_DIR });
  }
  return downloads;
}, { callable: false });
