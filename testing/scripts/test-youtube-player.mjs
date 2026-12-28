// YouTube Player app (docs/public/mount/opt/apps/youtube-player/main.html):
//   - a glass window that follows the light/dark mode;
//   - link parsing (watch, youtu.be, embed, shorts, bare id, nocookie, list=) and the
//     embed address (youtube-nocookie, enablejsapi, origin), invalid input left alone;
//   - Recently played: saved to the vfs, capped, replaying an entry doesn't duplicate it;
//   - playlists: Add several links at once (deduped), a new playlist from the sidebar,
//     Play all, auto-advance when a video ends, Next, Repeat, play/pause commands to the
//     player, reorder, remove with Undo, drag a recent video onto a playlist;
//   - titles come from oEmbed and from the player.
// YouTube itself is never contacted: the embed, oEmbed and thumbnails are routed to fakes.
// The fake player speaks the embed API's postMessage protocol (listening → onReady,
// infoDelivery; commands are recorded). For an imported playlist (list=PLimp…) the fake lists its videos the way
// YouTube's player does (initialDelivery's info.playlist); list=PLgone… answers error 150 as for a missing one.
// Screenshots: testing/screenshots/glass-ui/youtube-player-{dark,light}.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-youtube-player.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 8090}`).replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };

const DATA = '/home/user1/.local/share/youtube-player';
const VIDEO_ID = 'dQw4w9WgXcQ';
const PLAYLIST_ID = 'PLxyz1234567890';
const [A, B, C] = ['M7lc1UVf-VE', 'jNQXAC9IVRw', 'kJQP7kiw5Fk'];

const FAKE_PLAYER = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;height:100vh;display:grid;place-items:center;background:linear-gradient(135deg,#1d1d28,#3a1f2b);color:#fff;font:600 18px system-ui">
<div id="t"></div><script>
const id = location.pathname.split('/').pop();
const list = new URLSearchParams(location.search).get('list') || '';
document.getElementById('t').textContent = '▶ ' + id;
window.__cmds = [];
addEventListener('message', (e) => {
  let m; try { m = JSON.parse(e.data); } catch (_) { return; }
  if (m.event === 'listening' && !window.__ready && list.startsWith('PLgone')) {
    window.__ready = true;
    parent.postMessage(JSON.stringify({ event: 'initialDelivery', info: { playerState: -1, playlist: null } }), '*');
    parent.postMessage(JSON.stringify({ event: 'onError', info: 150 }), '*');
  } else if (m.event === 'listening' && !window.__ready && list.startsWith('PLimp')) {
    window.__ready = true;
    parent.postMessage(JSON.stringify({ event: 'initialDelivery', info: { playerState: -1, playlistId: list, playlistIndex: 0, playlist: /*IDS*/[] } }), '*');
    parent.postMessage(JSON.stringify({ event: 'onReady', info: null }), '*');
  } else if (m.event === 'listening' && !window.__ready) {
    window.__ready = true;
    parent.postMessage(JSON.stringify({ event: 'onReady', info: null }), '*');
    parent.postMessage(JSON.stringify({ event: 'infoDelivery', info: { playerState: 1, videoData: { video_id: id, title: 'Title ' + id, author: 'Channel' } } }), '*');
  } else if (m.event === 'command') window.__cmds.push(m.func);
});
</script></body></html>`;
const THUMB = (id) => `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="hsl(${[...id].reduce((h, c) => h + c.charCodeAt(0), 0) % 360},70%,55%)"/><stop offset="1" stop-color="#222"/></linearGradient></defs><rect width="320" height="180" fill="url(#g)"/></svg>`;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
let importIds = [];   // what the fake player lists for a PLimp… playlist
const readerLoads = [];
await context.route('https://www.youtube-nocookie.com/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/embed/videoseries' && /^PLimp/.test(u.searchParams.get('list') || '')) readerLoads.push({ autoplay: u.searchParams.get('autoplay'), mute: u.searchParams.get('mute'), api: u.searchParams.get('enablejsapi'), from: u.searchParams.get('origin') });
    route.fulfill({ status: 200, contentType: 'text/html', body: FAKE_PLAYER.replace('/*IDS*/[]', JSON.stringify(importIds)) });
});
await context.route('https://www.youtube.com/oembed**', (route) => {
    const target = new URL(new URL(route.request().url()).searchParams.get('url'));
    const list = target.searchParams.get('list');
    if (list && target.pathname === '/playlist') {
        if (!list.startsWith('PLimp')) return route.fulfill({ status: 404, body: 'Not Found' });
        return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ title: 'Imported mix', author_name: 'Channel' }) });
    }
    const id = target.searchParams.get('v');
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ title: `Title ${id}`, author_name: 'Channel' }) });
});
await context.route('https://noembed.com/**', (route) => route.fulfill({ status: 404, body: '' }));
await context.route('https://i.ytimg.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: THUMB(new URL(route.request().url()).pathname.split('/')[2] || 'x') }));
await context.route('https://www.youtube.com/watch**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>YouTube</title>ok' }));
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(300); };
const app = () => page.frames().find(f => f.url().includes('youtube-player/main.html'));
const player = (id) => page.frames().find(f => f.url().startsWith(`https://www.youtube-nocookie.com/embed/${id}`));
const embed = (src) => { try { const u = new URL(src); return { origin: u.origin, path: u.pathname, list: u.searchParams.get('list'), api: u.searchParams.get('enablejsapi'), from: u.searchParams.get('origin') }; } catch (_) { return { src }; } };
const playingId = () => app().evaluate(() => (document.getElementById('video-frame').src.match(/\/embed\/([\w-]{11})/) || [])[1] || null);
const vfsJSON = (p) => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null; }, p);
// The player for `id` ends its video (as YouTube's embed reports it).
const endVideo = async (id) => {
    const f = await until(async () => player(id), 8000);
    await until(() => f.evaluate(() => !!window.__ready), 8000);
    await f.evaluate(() => parent.postMessage(JSON.stringify({ event: 'onStateChange', info: 0 }), '*'));
};

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');
    await page.evaluate((dir) => {
        const fs = window.platform.host.getFS();
        const rmrf = (p) => { try { if (fs.statSync(p).isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(p + '/' + n)); fs.rmdirSync(p); } else fs.unlinkSync(p); } catch (_) {} };
        rmrf(dir);
    }, DATA);
    check('the YouTube Player app installs', await ensureApp(page, 'youtube-player', 'ui.youtube-player'));
    await page.evaluate(() => window.platform.host.openWindow('ui.youtube-player'));
    if (!(await until(async () => app() && await app().evaluate(() => !!window.__youtubePlayerApp)))) throw new Error('the app window did not load main.html');

    const glass = await page.evaluate(() => document.querySelector('.window[data-name="ui.youtube-player"]')?.classList.contains('material-glass'));
    check('a glass window', glass === true);

    // ── Parsing and the embed address ──
    const urlFormats = [
        ['watch?v= form', `https://www.youtube.com/watch?v=${VIDEO_ID}&feature=share`],
        ['youtu.be short form', `https://youtu.be/${VIDEO_ID}?t=42`],
        ['embed form', `https://www.youtube.com/embed/${VIDEO_ID}`],
        ['shorts form', `https://www.youtube.com/shorts/${VIDEO_ID}`],
        ['bare 11-char id', VIDEO_ID],
        ['params in reversed order', `https://www.youtube.com/watch?feature=share&v=${VIDEO_ID}`],
        ['nocookie domain', `https://www.youtube-nocookie.com/embed/${VIDEO_ID}`],
    ];
    for (const [label, input] of urlFormats) {
        const r = await app().evaluate((raw) => {
            const parsed = window.__youtubePlayerApp.parseYouTubeInput(raw);
            window.__youtubePlayerApp.loadFromInput(raw);
            return { parsed, src: document.getElementById('video-frame').src };
        }, input);
        const e = embed(r.src);
        check(`${label}: plays ${VIDEO_ID} in the nocookie player`, r.parsed.videoId === VIDEO_ID && e.origin === 'https://www.youtube-nocookie.com' && e.path === `/embed/${VIDEO_ID}` && e.api === '1' && e.from === new URL(BASE).origin, { parsed: r.parsed, embed: e });
    }
    {
        const raw = `https://www.youtube.com/watch?v=${VIDEO_ID}&list=${PLAYLIST_ID}&index=3`;
        const r = await app().evaluate((raw) => { window.__youtubePlayerApp.loadFromInput(raw); return { parsed: window.__youtubePlayerApp.parseYouTubeInput(raw), src: document.getElementById('video-frame').src }; }, raw);
        check('a playlist link keeps both ids (list= in the embed)', r.parsed.playlistId === PLAYLIST_ID && embed(r.src).list === PLAYLIST_ID && embed(r.src).path === `/embed/${VIDEO_ID}`, embed(r.src));
    }
    {
        await app().evaluate((id) => window.__youtubePlayerApp.loadFromInput(`https://youtu.be/${id}`), VIDEO_ID);
        const before = await app().evaluate(() => document.getElementById('video-frame').src);
        for (const bad of ['not a youtube link at all', 'https://example.com/watch?v=123', 'short']) {
            const r = await app().evaluate((raw) => {
                document.getElementById('url-input').value = raw;
                document.getElementById('play-btn').click();
                return { error: document.getElementById('error-row').textContent, src: document.getElementById('video-frame').src };
            }, bad);
            check(`"${bad}" shows an error and leaves the player alone`, !!r.error && r.src === before, r);
        }
    }

    // ── Recently played ──
    {
        const history = await vfsJSON(`${DATA}/history.json`);
        check('history.json is saved, capped and non-empty', Array.isArray(history) && history.length > 0 && history.length <= 20, history && history.length);
        const e = history?.[0];
        check('history entries have the expected shape (videoId, input, playedAt)', !!e && typeof e.playedAt === 'number' && (typeof e.videoId === 'string' || e.videoId === null) && typeof e.input === 'string', e);
        await app().evaluate(() => window.__youtubePlayerApp.select('history'));
        const rows = (id) => app().evaluate((id) => document.querySelectorAll(`.hist-item[data-video-id="${id}"][data-playlist-id=""]`).length, id);
        const beforeClick = await rows(VIDEO_ID);
        const src = await app().evaluate((id) => {
            document.getElementById('video-frame').src = 'about:blank';
            document.querySelector(`.hist-item[data-video-id="${id}"][data-playlist-id=""]`).click();
            return document.getElementById('video-frame').src;
        }, VIDEO_ID);
        check('clicking a history entry plays that video again', embed(src).path === `/embed/${VIDEO_ID}`, src);
        await app().evaluate((id) => document.querySelector(`.hist-item[data-video-id="${id}"][data-playlist-id=""]`).click(), VIDEO_ID);
        check('replaying an entry (twice) does not duplicate it', beforeClick === 1 && (await rows(VIDEO_ID)) === 1, { beforeClick, after: await rows(VIDEO_ID) });
        const title = await until(() => app().evaluate((id) => { const t = document.querySelector(`.hist-item[data-video-id="${id}"] .hist-title`)?.textContent; return t && t.startsWith('Title') ? t : null; }, VIDEO_ID), 8000);
        check('titles come from oEmbed / the player', title === `Title ${VIDEO_ID}`, String(title));
    }

    // ── Playlists ──
    await app().evaluate(() => { document.getElementById('url-input').focus(); });
    await app().fill('#url-input', `https://youtu.be/${A} ${A}, https://www.youtube.com/watch?v=${B} not-a-link`);
    await app().click('#add-btn', { force: true });
    await sleep(300);
    let lib = await vfsJSON(`${DATA}/playlists.json`);
    const msg = await app().evaluate(() => document.getElementById('msg-row').textContent);
    check('Add takes several links at once, deduped, into a new playlist', lib?.playlists?.length === 1 && JSON.stringify(lib.playlists[0].videos.map(v => v.id)) === JSON.stringify([A, B]) && msg.includes('Added 2 videos') && msg.includes('skipped'), { lib: lib?.playlists, msg });

    await app().click('#new-list', { force: true });
    await app().fill('.nav-input', 'Focus');
    await app().press('.nav-input', 'Enter');
    await sleep(200);
    await app().fill('#url-input', `${A}\n${B}\n${C}`.replace(/\n/g, ' '));
    await app().click('#add-btn', { force: true });
    await sleep(300);
    lib = await vfsJSON(`${DATA}/playlists.json`);
    const focus = lib.playlists.find(p => p.name === 'Focus');
    const active = await app().evaluate(() => document.querySelector('.nav.active .name')?.textContent);
    check('a new playlist from the sidebar gets the next Add', active === 'Focus' && JSON.stringify(focus?.videos.map(v => v.id)) === JSON.stringify([A, B, C]), { active, focus });

    await app().click('.head .btn.primary', { force: true }); // Play all
    await sleep(300);
    const first = await playingId();
    const nowTitle = await until(() => app().evaluate((id) => { const t = document.querySelector('#now-title b').textContent; return t === `Title ${id}` ? t : null; }, A), 8000);
    const playingRow = await app().evaluate(() => document.querySelector('.track.is-playing')?.dataset.videoId);
    check('Play all starts the first video, shown as now playing', first === A && !!nowTitle && playingRow === A, { first, nowTitle, playingRow });

    await endVideo(A);
    const second = await until(async () => ((await playingId()) === B ? B : null), 8000);
    check('when a video ends, the next one plays', second === B, String(await playingId()));

    await app().click('#next-btn', { force: true });
    await sleep(200);
    check('Next skips to the following video', (await playingId()) === C, String(await playingId()));

    await endVideo(C);
    await sleep(800);
    check('at the end of the playlist (no Repeat) it stops', (await playingId()) === C, String(await playingId()));

    await app().click('#repeat-btn', { force: true });
    await app().click('#prev-btn', { force: true });
    await sleep(200);
    await app().click('#next-btn', { force: true });
    await sleep(200);
    await endVideo(C);
    const wrapped = await until(async () => ((await playingId()) === A ? A : null), 8000);
    check('with Repeat on, the last video ends into the first', wrapped === A, String(await playingId()));

    {
        const f = await until(async () => player(A), 8000);
        await until(() => f.evaluate(() => !!window.__ready), 8000);
        await sleep(300);
        await app().click('#toggle-btn', { force: true });
        await sleep(300);
        const cmds = await f.evaluate(() => window.__cmds);
        const label = await app().evaluate(() => document.getElementById('toggle-btn').getAttribute('aria-label'));
        check('the play/pause button pauses the player (embed API command)', cmds.includes('pauseVideo') && label === 'Play', { cmds, label });
    }
    await page.screenshot({ path: `${OUT}/youtube-player-dark.png` });

    await app().hover(`.track[data-video-id="${A}"]`, { force: true });
    await app().click(`.track[data-video-id="${A}"] [aria-label="Move down"]`, { force: true });
    await sleep(200);
    lib = await vfsJSON(`${DATA}/playlists.json`);
    check('Move down reorders the playlist (saved)', JSON.stringify(lib.playlists.find(p => p.name === 'Focus').videos.map(v => v.id)) === JSON.stringify([B, A, C]));

    await app().click(`.track[data-video-id="${C}"] [aria-label="Remove from playlist"]`, { force: true });
    await sleep(200);
    const afterRemove = (await vfsJSON(`${DATA}/playlists.json`)).playlists.find(p => p.name === 'Focus').videos.length;
    await app().click('#toast button', { force: true });
    await sleep(200);
    const afterUndo = (await vfsJSON(`${DATA}/playlists.json`)).playlists.find(p => p.name === 'Focus').videos.map(v => v.id);
    check('Remove takes a video out, and Undo puts it back', afterRemove === 2 && JSON.stringify(afterUndo) === JSON.stringify([B, A, C]), { afterRemove, afterUndo });

    // Drag a recently played video onto the other playlist in the sidebar.
    await app().evaluate(() => window.__youtubePlayerApp.select('history'));
    await app().evaluate(() => { window.__dt = new DataTransfer(); });
    const fire = (sel, type) => app().evaluate(({ sel, type }) => document.querySelector(sel).dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: window.__dt })), { sel, type });
    const target = await app().evaluate(() => [...document.querySelectorAll('.lists .nav')].find(n => n.textContent.includes('My playlist')).dataset.list);
    await fire(`.hist-item[data-video-id="${VIDEO_ID}"][data-playlist-id=""]`, 'dragstart');
    await fire(`.lists .nav[data-list="${target}"]`, 'dragover');
    await fire(`.lists .nav[data-list="${target}"]`, 'drop');
    await fire(`.hist-item[data-video-id="${VIDEO_ID}"][data-playlist-id=""]`, 'dragend');
    await sleep(200);
    lib = await vfsJSON(`${DATA}/playlists.json`);
    const mine = lib.playlists.find(p => p.name === 'My playlist').videos.map(v => v.id);
    check('dragging a recent video onto a playlist adds it', mine.includes(VIDEO_ID) && mine.length === 3, mine);

    // ── Importing a YouTube playlist ──
    {
        const D = 'aqz-KE-bpKQ';
        importIds = [A, B, A, 'not an id', C];
        const playingBefore = await app().evaluate(() => document.getElementById('video-frame').src);
        await app().click('#import-list', { force: true });
        check('the link button opens a field for a playlist link', await app().locator('input[name="import-link"]').count() === 1);
        await app().fill('input[name="import-link"]', 'https://www.youtube.com/playlist?list=PLimport0001');
        await app().press('input[name="import-link"]', 'Enter');
        const imported = await until(async () => { const l = await vfsJSON(`${DATA}/playlists.json`); return l && l.playlists.find(p => p.source === 'PLimport0001'); }, 15000);
        const st = await app().evaluate(() => ({ msg: document.getElementById('msg-row').textContent, active: document.querySelector('.nav.active .name')?.textContent, readers: document.querySelectorAll('.list-reader').length, frame: document.getElementById('video-frame').src }));
        check('Import: a new playlist named after the YouTube playlist, its videos in order, deduped', imported && imported.name === 'Imported mix' && JSON.stringify(imported.videos.map(v => v.id)) === JSON.stringify([A, B, C]) && st.active === 'Imported mix', { imported, st });
        check('…says what it added', /Added 3 videos from “Imported mix” to “Imported mix”/.test(st.msg), st.msg);
        check('…read through the nocookie player, off screen, never played, then removed', readerLoads.length === 1 && readerLoads[0].autoplay === '0' && readerLoads[0].mute === '1' && readerLoads[0].api === '1' && readerLoads[0].from === new URL(BASE).origin && st.readers === 0 && st.frame === playingBefore, { readerLoads, st });
        check('…with the videos\' titles', !!await until(async () => { const l = await vfsJSON(`${DATA}/playlists.json`); const p = l.playlists.find(x => x.source === 'PLimport0001'); return p.videos.every(v => v.title === `Title ${v.id}`); }, 8000));

        importIds = [A, B, C, D];
        await app().click('[data-action="update-from-youtube"]', { force: true });
        const updated = await until(async () => { const l = await vfsJSON(`${DATA}/playlists.json`); const p = l.playlists.find(x => x.source === 'PLimport0001'); return p.videos.length === 4 ? p : null; }, 15000);
        const msg2 = await app().evaluate(() => document.getElementById('msg-row').textContent);
        check('Update from YouTube adds the new videos only', !!updated && updated.videos[3].id === D && /Added 1 video .*\(3 already there\)/.test(msg2), { updated: updated && updated.videos.map(v => v.id), msg2 });

        await app().evaluate((link) => window.__youtubePlayerApp.importFromLink(link), `https://www.youtube.com/watch?v=${A}&list=PLimport0001`);
        let l = await vfsJSON(`${DATA}/playlists.json`);
        check('importing it again (a watch link with list=) goes into the same playlist', l.playlists.filter(p => p.source === 'PLimport0001').length === 1 && l.playlists.filter(p => p.name.startsWith('Imported mix')).length === 1);

        const focusId = l.playlists.find(p => p.name === 'Focus').id;
        const focusBefore = l.playlists.find(p => p.id === focusId).videos.map(v => v.id);
        await app().evaluate((id) => window.__youtubePlayerApp.select(id), focusId);
        await app().evaluate(() => window.__youtubePlayerApp.addFromInput('https://www.youtube.com/playlist?list=PLimport0002'));
        l = await vfsJSON(`${DATA}/playlists.json`);
        const focusIds = l.playlists.find(p => p.id === focusId).videos.map(v => v.id);
        const head = await app().evaluate(() => ({ text: document.getElementById('head-actions')?.textContent ?? null, update: !!document.querySelector('[data-action="update-from-youtube"]'), all: !!document.querySelector('[data-action="download-all"]') }));
        check('a playlist of your own: Download all, no Update from YouTube, nothing stray in the header', head.all && !head.update && head.text !== null && !/null|undefined/.test(head.text), head);
        check('Add with a playlist link adds its videos to the playlist on screen', JSON.stringify(focusIds) === JSON.stringify([...focusBefore, D]) && !l.playlists.some(p => p.source === 'PLimport0002'), focusIds);

        const count = l.playlists.length;
        await app().evaluate(() => window.__youtubePlayerApp.importFromLink('https://www.youtube.com/playlist?list=PLgone00001'));
        const err = await app().evaluate(() => document.getElementById('error-row').textContent);
        check('a playlist that isn\'t there: says so, adds nothing', /private, empty or doesn't exist/.test(err) && (await vfsJSON(`${DATA}/playlists.json`)).playlists.length === count, err);
        await app().evaluate((link) => window.__youtubePlayerApp.importFromLink(link), `https://youtu.be/${A}`);
        const err2 = await app().evaluate(() => document.getElementById('error-row').textContent);
        check('a link without a playlist: says so', /no playlist in it/.test(err2), err2);
        // Put Focus back as the later checks expect it.
        await app().evaluate(({ id, keep }) => { const p = window.__youtubePlayerApp.getPlaylists().find(x => x.id === id); p.videos = p.videos.filter(v => keep.includes(v.id)); }, { id: focusId, keep: [A, B, C] });
    }

    await app().evaluate((id) => window.__youtubePlayerApp.select(id), lib.playlists.find(p => p.name === 'Focus').id);
    await setMode('light');
    const look = await app().evaluate(() => ({ attr: document.documentElement.getAttribute('data-appearance'), text: getComputedStyle(document.querySelector('.head h2')).color, bg: getComputedStyle(document.body).backgroundColor }));
    check('follows light mode (transparent page, dark text)', look.attr === 'light' && lum(look.text) < 0.35 && look.bg === 'rgba(0, 0, 0, 0)', look);
    await page.screenshot({ path: `${OUT}/youtube-player-light.png` });

    // ── Sidebar and Expand ──
    const layout = () => app().evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        const vis = (s) => getComputedStyle(document.querySelector(s)).display !== 'none';
        return { side: vis('.side'), tracks: vis('#tracks'), bar: vis('.bar'), now: vis('.now'), expanded: document.getElementById('app').classList.contains('expanded'),
            player: r('.player'), now_: r('.now'), w: innerWidth, h: innerHeight, sidePressed: document.getElementById('side-btn').getAttribute('aria-pressed') };
    });
    await app().click('#side-btn', { force: true });
    let L = await layout();
    lib = await vfsJSON(`${DATA}/playlists.json`);
    check('the sidebar can be hidden (and that is saved)', !L.side && L.sidePressed === 'true' && lib.hideSide === true, { side: L.side, saved: lib.hideSide });
    await app().click('#side-btn', { force: true });
    L = await layout();
    check('…and shown again', L.side && (await vfsJSON(`${DATA}/playlists.json`)).hideSide === false);
    await app().click('#expand-btn', { force: true });
    L = await layout();
    check('Expand: the video fills the window above the controls', L.expanded && !L.side && !L.tracks && !L.bar && L.now && Math.abs(L.player.width - L.w) <= 1 && Math.abs(L.player.bottom - L.now_.top) <= 1 && L.player.top <= 1 && Math.abs(L.now_.bottom - L.h) <= 1, L);
    await page.screenshot({ path: `${OUT}/youtube-player-expanded-light.png` });
    await app().locator('.now-title').click({ force: true });
    await page.keyboard.press('Escape');
    check('Esc goes back', !(await layout()).expanded);
    await page.keyboard.press('f');
    check('F expands', (await layout()).expanded);
    await page.keyboard.press('d');
    await sleep(200);
    const sheetOpen = await app().evaluate(() => !document.getElementById('dl-sheet').hidden);
    await page.keyboard.press('Escape');
    await sleep(100);
    const afterEsc = await layout();
    check('Esc closes the download panel first, and stays expanded', sheetOpen && afterEsc.expanded && (await app().evaluate(() => document.getElementById('dl-sheet').hidden)), { sheetOpen, expanded: afterEsc.expanded });
    await page.keyboard.press('Escape');
    check('a second Esc goes back', !(await layout()).expanded);
    await setMode('dark');

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', String(err.message).slice(0, 900));
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
