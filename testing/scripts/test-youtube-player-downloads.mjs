// YouTube Player's downloads, end to end, without YouTube: the real relay (ytdl-proxy.mjs) and the real engine
// (yt-dlp in Pyodide, ffmpeg.wasm) against a local video site (lib/fake-video-site.mjs: a DASH manifest
// with separate video and audio, made with this computer's ffmpeg), which the relay allows only through
// WOS_YTDL_PROXY_TEST_ORIGIN.
//   The relay: no code / a wrong code (401), a wrong Host (421), --origin (403), the Private Network
//   Access preflight, where requests may go (YouTube's hosts over HTTPS only; no IPs, ports, user names
//   or look-alikes), private addresses, methods and headers refused, redirects passed back (never
//   followed), gzip decoded, request headers forwarded without hop-by-hop ones or its own pairing code,
//   repeated Set-Cookie kept, upstream errors passed back.
//   The app (YouTube Player, Download under the video): the setup steps (the relay's command carries
//   --origin), the relay download (the same bytes), bad lines and wrong codes refused, pairing saved, the
//   engine starting, the playing video's qualities, the download folder (Object Storage's
//   /mnt/objects/youtube/videos by default; 3.1's default follows it; not the top of Object Storage or a
//   system folder), downloads into it (checked with ffprobe) with the button's progress ring, a second one
//   named "(2)", MP3 into a home folder, "This computer" (a browser download), the panel
//   following the player to another video, cancel, a video yt-dlp can't read, Esc, a YouTube playlist
//   (Download waits for the player's video id), the Downloads view (thumbnails, Show in Files), the solver
//   sandbox (no network, opaque, no storage, timeout and recovery), the list after a reload, a deleted
//   file noticed, the relay down, a new pairing code sending the panel back to setup.
//   Playing a downloaded video: from its file in the window (not YouTube), Play/Pause, the Downloaded button
//   (YouTube from the same moment, and back), its end, the next video of a playlist after it, a copy that
//   won't play (YouTube takes over and says so), a copy that's gone (YouTube, quietly).
//   A browser without Object Storage (no OPFS): downloads go to ~/YouTube/Videos.
//   The wheels: yt-dlp and yt-dlp-ejs come from the site (docs/public/vendor), never PyPI; when the site's
//   copy fails, PyPI's (stood in for with the same bytes) is taken, and the engine says so.
// Screenshots: testing/screenshots/youtube-player-downloads-*.png
// Needs ffmpeg/ffprobe on this computer, and the network for Pyodide and ffmpeg.wasm (CDNs).
// Usage: node testing/scripts/test-youtube-player-downloads.mjs [base-url]   (default http://localhost:8090, the
// production build served by testing/scripts/perf/static-server.mjs)
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { ensureApp } from './security/lib/harness.mjs';
import { startFakeVideoSite } from './lib/fake-video-site.mjs';
import { checkTarget, isPrivateAddress, encodeHeaders } from '../../docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs';

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SCRIPT = 'docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs';
const ENGINE = '/public/mount/opt/apps/youtube-player/engine-worker.js';
// The wheels the engine pins: [{ name, version, size, url (the site's copy), pypi, integrity }].
const WHEELS = new Function(`${/const WHEELS = \[[\s\S]*?\n\];/.exec(readFileSync(`docs${ENGINE}`, 'utf8'))[0]}\nreturn WHEELS`)();
const OUT = 'testing/screenshots';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const work = mkdtempSync(join(tmpdir(), 'wos-ytdl-test-'));
let probes = 0;
const probe = (bytes, ext) => {
    const file = join(work, `probe-${++probes}.${ext}`);
    writeFileSync(file, bytes);
    const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type,width,height', '-of', 'compact=p=0:nk=1', file], { encoding: 'utf8' });
    return (r.stdout || r.stderr || '').trim().split('\n').join(' ; ');
};

// ── A relay ──────────────────────────────────────────────────────────────────
const relays = [];
async function startRelay({ port, state, extra = [], testOrigin } = {}) {
    port = port || await freePort();
    state = state || join(mkdtempSync(join(tmpdir(), 'wos-ytdl-proxy-')), 'state.json');
    const child = spawn(process.execPath, [SCRIPT, '--port', String(port), '--state', state, ...extra],
        { env: { ...process.env, ...(testOrigin ? { WOS_YTDL_PROXY_TEST_ORIGIN: testOrigin } : {}) } });
    relays.push(child);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const line = await until(async () => (out.match(/http:\/\/127\.0\.0\.1:\d+#ytp_[\w-]+/) || [])[0], 10000);
    if (!line) throw new Error(`the relay didn't start: ${out}`);
    const token = line.split('#')[1];
    const call = (method, path, { body, headers = {} } = {}) => new Promise((ok, no) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers: { authorization: `Bearer ${token}`, ...headers } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                let json = null;
                try { json = JSON.parse(buf.toString('utf8')); } catch (_) { /* not JSON */ }
                const up = res.headers['x-upstream-headers'] ? JSON.parse(Buffer.from(res.headers['x-upstream-headers'], 'base64url').toString('utf8')) : null;
                ok({ status: res.statusCode, headers: res.headers, json, buf, upStatus: Number(res.headers['x-upstream-status']) || null, up });
            });
        });
        req.on('error', no);
        if (body) req.write(body);
        req.end();
    });
    const fetchVia = (target, { method = 'GET', headers = [], body } = {}) => call('POST', '/v1/fetch', { body, headers: { 'x-target': target, 'x-method': method, 'x-headers': encodeHeaders(headers) } });
    return { port, state, token, line, call, fetchVia, child, out: () => out };
}

let browser;
let site;
try {
    site = await startFakeVideoSite();

    // ── The relay alone ──
    const r = await startRelay({ testOrigin: site.origin });
    check('the relay prints its pairing line', /^http:\/\/127\.0\.0\.1:\d+#ytp_[\w-]{20,}$/.test(r.line), r.line);
    const root = await r.call('GET', '/', { headers: { authorization: '' } });
    check('GET /: a plain answer without the code', root.status === 200 && /ytdl-proxy/.test(root.buf.toString()), root.status);
    const noAuth = await r.call('GET', '/v1/status', { headers: { authorization: '' } });
    const badAuth = await r.call('GET', '/v1/status', { headers: { authorization: 'Bearer ytp_wrongwrongwrongwrongwrong' } });
    check('no pairing code or a wrong one: 401', noAuth.status === 401 && badAuth.status === 401 && noAuth.headers['x-proxy-error'] === 'auth', `${noAuth.status} ${badAuth.status}`);
    const wrongHost = await r.call('GET', '/v1/status', { headers: { host: `evil.example:${r.port}` } });
    check('a DNS name pointing here (wrong Host): 421', wrongHost.status === 421, wrongHost.status);
    const pre = await r.call('OPTIONS', '/v1/fetch', { headers: { origin: 'https://os.example', 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true', authorization: '' } });
    check('the Private Network Access preflight is answered', pre.status === 204 && pre.headers['access-control-allow-private-network'] === 'true' && pre.headers['access-control-allow-origin'] === 'https://os.example' && /x-target/.test(pre.headers['access-control-allow-headers']), JSON.stringify(pre.headers));
    const st = await r.call('GET', '/v1/status');
    check('status: name, protocol and YouTube\'s hosts', st.json && st.json.name === 'wos-ytdl-proxy' && st.json.protocol === 1 && st.json.hosts.includes('*.googlevideo.com') && st.json.hosts.includes('*.youtube.com'), JSON.stringify(st.json));
    const o = await startRelay({ extra: ['--origin', 'https://os.example'] });
    const oBad = await o.call('GET', '/v1/status', { headers: { origin: 'https://evil.example' } });
    const oGood = await o.call('GET', '/v1/status', { headers: { origin: 'https://os.example' } });
    check('--origin: other sites refused (403), that one allowed', oBad.status === 403 && oGood.status === 200, `${oBad.status} ${oGood.status}`);
    o.child.kill();

    const allowed = ['https://www.youtube.com/watch?v=x', 'https://youtu.be/x', 'https://rr1---sn-abc.googlevideo.com/videoplayback?x=1', 'https://i.ytimg.com/vi/x/hq.jpg', 'https://youtubei.googleapis.com/youtubei/v1/player', 'https://www.youtube-nocookie.com/embed/x'];
    const refused = ['http://www.youtube.com/', 'https://www.youtube.com:8443/', 'https://evilyoutube.com/', 'https://youtube.com.evil.test/', 'https://user:pw@www.youtube.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://142.250.1.1/', 'https://storage.googleapis.com/x', 'https://googleapis.com/', 'file:///etc/passwd', 'not a url', `${site.origin}/video.mpd`];
    const badAllowed = allowed.filter((u) => checkTarget(u) instanceof Error);
    const badRefused = refused.filter((u) => !(checkTarget(u) instanceof Error));
    check('targets: YouTube\'s hosts over HTTPS only (no IPs, ports, user names or look-alikes)', !badAllowed.length && !badRefused.length, `allowed but refused: ${badAllowed} / refused but allowed: ${badRefused}`);
    check('the test origin is allowed only when given', !(checkTarget(`${site.origin}/x`, site.origin) instanceof Error) && checkTarget(`${site.origin}/x`, 'http://127.0.0.1:1') instanceof Error);
    const priv = ['10.1.2.3', '192.168.1.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.0.1'].filter((a) => !isPrivateAddress(a));
    const pub = ['142.250.1.1', '8.8.8.8', '2a00:1450:4009::1'].filter((a) => isPrivateAddress(a));
    check('private addresses are refused as DNS answers, public ones not', !priv.length && !pub.length, `${priv} / ${pub}`);

    const off = await r.fetchVia('https://example.com/');
    check('a target off the list: 403', off.status === 403 && off.headers['x-proxy-error'] === 'target' && /isn't one of YouTube's servers/.test(off.json.error), `${off.status} ${off.json && off.json.error}`);
    const put = await r.fetchVia(`${site.origin}/echo`, { method: 'PUT' });
    check('methods other than GET/HEAD/POST: 400', put.status === 400 && put.headers['x-proxy-error'] === 'method', put.status);
    const badHeaders = await r.call('POST', '/v1/fetch', { headers: { 'x-target': `${site.origin}/echo`, 'x-headers': '!!!' } });
    check('bad X-Headers: 400', badHeaders.status === 400 && badHeaders.headers['x-proxy-error'] === 'headers', badHeaders.status);
    const before = site.requests.filter((q) => q.path === '/video.mpd').length;
    const redir = await r.fetchVia(`${site.origin}/redirect`);
    const loc = (redir.up || []).find(([k]) => k.toLowerCase() === 'location');
    check('a redirect comes back as it is, never followed', redir.status === 200 && redir.upStatus === 302 && loc && loc[1] === '/video.mpd' && site.requests.filter((q) => q.path === '/video.mpd').length === before, `${redir.upStatus} ${JSON.stringify(redir.up)}`);
    const gz = await r.fetchVia(`${site.origin}/gzip`);
    check('a gzip body comes back decoded, without content-encoding', gz.buf.toString() === 'hello, gzip' && !(gz.up || []).some(([k]) => /^content-(encoding|length)$/i.test(k)), `${gz.buf.toString().slice(0, 40)} ${JSON.stringify(gz.up)}`);
    const echo = await r.fetchVia(`${site.origin}/echo`, { method: 'POST', body: 'abc', headers: [['X-Test', '1'], ['Cookie', 'a=1'], ['Connection', 'close'], ['Host', 'evil.example'], ['Proxy-Authorization', 'x'], ['Bad\nName', 'x'], ['X-Inject', 'a\r\nX-Evil: 1']] });
    const eh = (echo.json && echo.json.headers) || {};
    check('the request goes on with its method, body and headers', echo.json && echo.json.method === 'POST' && echo.json.body === 'abc' && eh['x-test'] === '1' && eh.cookie === 'a=1', JSON.stringify(echo.json).slice(0, 300));
    check('…without hop-by-hop headers, Proxy-*, a forged Host, bad names or CR/LF', !eh['proxy-authorization'] && eh.host === new URL(site.origin).host && !eh['x-inject'] && !eh['x-evil'] && !Object.keys(eh).some((k) => /bad/.test(k)), JSON.stringify(eh));
    check('…and never the relay\'s own pairing code', !eh.authorization && !JSON.stringify(eh).includes(r.token));
    const cookies = await r.fetchVia(`${site.origin}/cookies`);
    check('repeated Set-Cookie headers are kept', (cookies.up || []).filter(([k]) => k.toLowerCase() === 'set-cookie').length === 2, JSON.stringify(cookies.up));
    const missing = await r.fetchVia(`${site.origin}/nothing-here`);
    check('an upstream 404 comes back as the upstream status', missing.status === 200 && missing.upStatus === 404 && missing.buf.toString() === 'Not here.', `${missing.status} ${missing.upStatus}`);

    // ── The app: YouTube Player's Download panel and Downloads view ──
    // YouTube itself is never contacted: the embed is a fake that speaks the embed API, oEmbed and
    // thumbnails are routed, and the video ids played here are looked up on the local site instead
    // (downloads.setTestSource), which the engine accepts after allowTestOrigin.
    const FAKE_PLAYER = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;height:100vh;display:grid;place-items:center;background:#222;color:#fff;font:600 18px system-ui"><div id="t"></div><script>
const id = location.pathname.split('/').pop();
document.getElementById('t').textContent = '▶ ' + id;
addEventListener('message', (e) => {
  let m; try { m = JSON.parse(e.data); } catch (_) { return; }
  if (m.event === 'listening' && !window.__ready) {
    window.__ready = true;
    parent.postMessage(JSON.stringify({ event: 'onReady', info: null }), '*');
    parent.postMessage(JSON.stringify({ event: 'infoDelivery', info: { playerState: 1, videoData: { video_id: id, title: 'Title ' + id, author: 'Channel' } } }), '*');
  }
});
</script></body></html>`;
    browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
    await context.route('https://www.youtube-nocookie.com/**', (q) => q.fulfill({ status: 200, contentType: 'text/html', body: FAKE_PLAYER }));
    await context.route('https://www.youtube.com/oembed**', (q) => {
        const id = new URL(new URL(q.request().url()).searchParams.get('url')).searchParams.get('v');
        q.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ title: `Title ${id}`, author_name: 'Channel' }) });
    });
    await context.route('https://noembed.com/**', (q) => q.fulfill({ status: 404, body: '' }));
    await context.route('https://i.ytimg.com/**', (q) => q.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#3a7bd5"/></svg>' }));
    const wheelRequests = [];
    context.on('request', (q) => { if (/\.whl$/.test(new URL(q.url()).pathname)) wheelRequests.push(q.url()); });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
    const boot = async () => {
        await page.goto(BASE, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
        await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 }).catch(() => {});
    };
    await boot();
    check('YouTube Player installs from the registry, with downloads.js and sandbox.js', await ensureApp(page, 'youtube-player', 'ui.youtube-player')
        && await page.evaluate(() => ['downloads.js', 'sandbox.js'].every((n) => window.platform.host.getFS().existsSync(`/opt/apps/youtube-player/${n}`))));
    check('there is no separate YouTube Downloader any more', await page.evaluate(() => !window.platform.host.getCommand('ui.yt-downloader')));
    const VID = 'jNQXAC9IVRw', SLOW = 'M7lc1UVf-VE', GONE = 'kJQP7kiw5Fk', NEXT = 'dQw4w9WgXcQ';
    const appFrame = () => until(async () => page.frames().find((fr) => fr.url().includes('youtube-player/main.html')), 20000);
    const openPlayer = (...args) => page.evaluate((a) => window.platform.host.openWindow('ui.youtube-player', ...a), args);
    const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach((w) => w.remove()));
    // A file's bytes, from the vfs or Object Storage (openAsBlob waits for a file there to open).
    const vfsBytes = (path) => page.evaluate(async (p) => {
        const fs = window.platform.host.getFS();
        if (!fs.existsSync(p)) return null;
        const bytes = new Uint8Array(await (await fs.openAsBlob(p)).arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(s);
    }, path).then((b) => (b ? Buffer.from(b, 'base64') : null));
    const FOLDER = '/mnt/objects/youtube/videos', HOME_FOLDER = '/home/user1/YouTube/Videos';
    const API = 'window.__youtubePlayerApp.downloads.api()';

    await openPlayer(`https://www.youtube.com/watch?v=${VID}`);
    let f = await appFrame();
    const targetIs = (id) => until(() => f.evaluate((x) => window.__youtubePlayerApp && window.__youtubePlayerApp.downloads.target() === x, id), 15000);
    check('playing a video: the Download button is on, for that video', !!await targetIs(VID) && await f.locator('#dl-btn:not([disabled])').count() === 1);
    check('the sidebar has Downloads', await f.locator('#nav-downloads', { hasText: 'Downloads' }).count() === 1);
    let sheet = f.locator('#dl-sheet');
    await f.locator('#dl-btn').click({ force: true });
    const command = await sheet.locator('[data-command="node"] code').textContent().catch(() => '');
    check('Download, not paired yet: the setup steps, the relay command with --origin', await sheet.getAttribute('data-view') === 'setup' && await sheet.isVisible() && command === `node wos-proxy.mjs --origin ${BASE}`, command);
    const oneLiner = await sheet.locator('[data-command="one-liner"] code').textContent().catch(() => '');
    check('…and the one-liner (run.sh fetches and runs the relay)', oneLiner === `curl -fsSL ${BASE}/public/run.sh | bash -s -- ${BASE} wos-proxy`, oneLiner);
    check('…and the button says the panel is open', await f.locator('#dl-btn[aria-expanded="true"]').count() === 1);
    const [helper] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), sheet.locator('[data-action="download-relay"]').click({ force: true })]);
    check('the main download is wos-proxy.mjs, the same bytes', helper.suggestedFilename() === 'wos-proxy.mjs' && readFileSync(await helper.path()).equals(readFileSync('docs/public/downloads/wos-proxy/wos-proxy.mjs')), helper.suggestedFilename());
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), sheet.locator('[data-action="download-relay-single"]').click({ force: true })]);
    check('the relay downloads, the same bytes', dl.suggestedFilename() === 'ytdl-proxy.mjs' && readFileSync(await dl.path()).equals(readFileSync(SCRIPT)), dl.suggestedFilename());
    const pairing = sheet.locator('input[name="pairing"]');
    const connect = async (line) => { await pairing.fill(line); await sheet.locator('[data-action="connect"]').click({ force: true }); };
    await connect('hello');
    check('a line that isn\'t one: refused', !!await until(async () => /Paste the whole line/.test(await sheet.locator('[data-status="setup-error"]').textContent())));
    await connect(`http://127.0.0.1:${r.port}#ytp_wrongwrongwrongwrongwrong`);
    check('a wrong code: refused', !!await until(async () => /doesn't match/.test(await sheet.locator('[data-status="setup-error"]').textContent())));
    await page.screenshot({ path: `${OUT}/youtube-player-downloads-setup.png` });
    await f.locator('.brand').click({ force: true });
    check('a click elsewhere in the window closes the panel', !!await until(async () => !(await sheet.isVisible())));

    // The engine looks up the local site in place of YouTube for these ids.
    await f.evaluate(({ origin, url, slow, gone, VID, SLOW, GONE }) => {
        const d = window.__youtubePlayerApp.downloads;
        d.api().test.allowTestOrigin(origin);
        d.setTestSource(VID, url); d.setTestSource(SLOW, slow); d.setTestSource(GONE, gone);
    }, { origin: site.origin, url: site.url, slow: `${site.origin}/slow.mpd`, gone: `${site.origin}/gone.mpd`, VID, SLOW, GONE });
    const notYt = await f.evaluate(`${API}.test.checkLink('https://vimeo.com/1').message`);
    check('only YouTube links are looked up', /Only YouTube/.test(notYt), notYt);
    await f.locator('#dl-btn').click({ force: true });
    await connect(r.line);
    check('the right line connects: the panel shows the playing video', !!await until(async () => await sheet.getAttribute('data-view') === 'video') && /Title jNQXAC9IVRw/.test(await sheet.locator('.sheet-head small').textContent()));
    check('the pairing is saved', await page.evaluate(() => { try { return JSON.parse(window.platform.host.getFS().readFileSync('/home/user1/.local/share/youtube-player/relay.json', 'utf8')).token.startsWith('ytp_'); } catch (_) { return false; } }));
    const t0 = Date.now();
    const ready = await until(async () => (await sheet.locator('[data-status="engine"]').getAttribute('data-phase')) === 'ready', 180000);
    const eng = await f.evaluate(`${API}.engine()`);
    check('the engine starts: Python and yt-dlp', !!ready && /^2026\./.test(eng.ytdlp) && /^3\.12/.test(eng.python), `${JSON.stringify(eng)} after ${Math.round((Date.now() - t0) / 1000)} s`);
    check('the wheels come from the site, not PyPI', WHEELS.every((w) => wheelRequests.includes(`${BASE}${w.url}`))
        && !wheelRequests.some((u) => u.includes('pythonhosted')) && !(await f.evaluate(`${API}.test.log()`)).some((l) => /PyPI/.test(l)), JSON.stringify(wheelRequests));
    check('the footer: relay and engine', /Relay 127\.0\.0\.1:\d+/.test(await sheet.locator('[data-status="relay"]').textContent()) && /yt-dlp 2026/.test(await sheet.locator('[data-status="engine"]').textContent()));
    await until(async () => (await sheet.locator('[data-choice]').count()) > 0, 60000);
    const ids = await sheet.locator('[data-choice]').evaluateAll((els) => els.map((e) => e.dataset.choice));
    check('the qualities on offer (360p, 180p, audio, MP3), 360p picked', JSON.stringify(ids) === JSON.stringify(['v360', 'v180', 'audio', 'mp3']) && await sheet.locator('[data-choice="v360"][aria-checked="true"]').count() === 1, JSON.stringify(ids));
    const folders = await f.evaluate(() => {
        const api = window.__youtubePlayerApp.downloads.api();
        const fs = window.platform.host.getFS();
        const file = '/home/user1/.local/share/youtube-player/download-settings.json';
        const read = (v) => { fs.writeFileSync(file, JSON.stringify(v)); return api.settings().folder; };
        const out = {
            byDefault: api.defaultFolder(),
            old: read({ dest: 'files', folder: '/home/user1/Videos/YouTube' }),
            picked: read({ dest: 'files', folder: '/home/user1/Movies' }),
            top: api.folderProblem('/mnt/objects'), system: api.folderProblem('/etc'), bucket: api.folderProblem('/mnt/objects/youtube'),
        };
        api.setSettings({ dest: 'files', folder: api.defaultFolder() });
        out.saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        return out;
    });
    check('the default folder is Object Storage\'s; 3.1\'s default (~/Videos/YouTube) follows it, a picked folder stays, the default isn\'t saved',
        folders.byDefault === FOLDER && folders.old === FOLDER && folders.picked === '/home/user1/Movies' && !('folder' in folders.saved), JSON.stringify(folders));
    check('…and not the top of Object Storage, nor a system folder', /top of Object Storage/.test(folders.top) && /belongs to the system/.test(folders.system) && folders.bucket === '', JSON.stringify(folders));
    check('saves into Object Storage, /mnt/objects/youtube/videos, by default', !!await until(async () => await sheet.locator('[data-dest="files"][aria-checked="true"]').count() === 1 && (await sheet.locator('[data-dest="files"]').textContent()).includes(FOLDER)));

    const row = (i) => sheet.locator('[data-download]').nth(i);
    const waitDone = (i, timeout = 120000) => until(async () => { const s = await row(i).getAttribute('data-state'); return ['done', 'failed', 'cancelled'].includes(s) && s; }, timeout);
    await sheet.locator('[data-action="download"]').click({ force: true });
    const ring = await until(async () => (await f.locator('#dl-btn.busy').count()) === 1, 30000);
    check('while it downloads, the Download button shows its progress', !!ring);
    const s1 = await waitDone(0);
    const status1 = await row(0).locator('[data-status="download"]').textContent();
    check('360p: downloaded, joined and saved in Object Storage', s1 === 'done' && status1.startsWith(`Saved in ${FOLDER} · `), `${s1}: ${status1} ${(await f.evaluate(`${API}.test.log().slice(-4)`)).join(' | ')}`);
    const mp4 = await vfsBytes(`${FOLDER}/video.mp4`);
    const p1 = mp4 ? probe(mp4, 'mp4') : '';
    check('…and it is H.264 640×360 with AAC audio', /h264\|video\|640\|360/.test(p1) && /aac\|audio/.test(p1), p1);
    check('…and the row remembers the video (for its thumbnail)', await f.evaluate((v) => window.__youtubePlayerApp.downloads.api().list()[0].videoId === v, VID));
    check('…it is an object in the youtube bucket', await page.evaluate(async () => {
        const o = await window.platform.host.getObjectStorage().headObject('youtube', 'videos/video.mp4');
        return o.size > 1000 && o.contentType === 'video/mp4';
    }).catch((e) => e.message) === true);
    await sleep(400);
    await page.screenshot({ path: `${OUT}/youtube-player-downloads-panel.png` });
    await page.evaluate(() => window.platform.host.getCommand('set-appearance-mode')?.exec('dark'));
    await sleep(500);
    await page.screenshot({ path: `${OUT}/youtube-player-downloads-dark.png` });
    await page.evaluate(() => window.platform.host.getCommand('set-appearance-mode')?.exec('system'));

    await sheet.locator('[data-action="download"]').click({ force: true });
    await waitDone(0);
    check('the same again: saved as "video (2).mp4"', !!await vfsBytes(`${FOLDER}/video (2).mp4`));
    // MP3 into a folder in the home (the vfs), as Change folder… would set it.
    const setFolder = (folder) => f.evaluate((dir) => { const api = window.__youtubePlayerApp.downloads.api(); api.setSettings({ dest: 'files', folder: dir || api.defaultFolder() }); }, folder);
    await setFolder(HOME_FOLDER);
    await sheet.locator('[data-choice="mp3"]').click({ force: true });
    await sheet.locator('[data-action="download"]').click({ force: true });
    const s3 = await waitDone(0);
    const status3 = await row(0).locator('[data-status="download"]').textContent();
    const mp3 = await vfsBytes(`${HOME_FOLDER}/video.mp3`);
    const p3 = mp3 ? probe(mp3, 'mp3') : '';
    check('MP3: made with ffmpeg.wasm, saved in ~/YouTube/Videos', s3 === 'done' && /mp3\|audio/.test(p3) && status3.startsWith('Saved in ~/YouTube/Videos · '), `${s3} ${p3} ${status3}`);
    await setFolder(null);

    await sheet.locator('[data-choice="audio"]').click({ force: true });
    await sheet.locator('[data-dest="computer"]').click({ force: true });
    const [comp] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), sheet.locator('[data-action="download"]').click({ force: true })]);
    const compBytes = readFileSync(await comp.path());
    check('"This computer": a browser download of the m4a', comp.suggestedFilename() === 'video.m4a' && /aac\|audio/.test(probe(compBytes, 'm4a')), comp.suggestedFilename());
    await waitDone(0);
    check('…and the row offers to save it again', await row(0).locator('[data-action="save-computer"]').count() === 1 && /Saved to this computer/.test(await row(0).locator('[data-status="download"]').textContent()));
    await sheet.locator('[data-dest="files"]').click({ force: true });
    check('the panel lists this video\'s downloads (at most five)', await sheet.locator('[data-download]').count() === 4, await sheet.locator('[data-download]').count());

    // The panel follows the player: another video plays, its options come up; cancel stops a download.
    await f.evaluate((id) => window.__youtubePlayerApp.loadFromInput(id), SLOW);
    check('another video plays: the open panel switches to it', !!await until(async () => /Title M7lc1UVf-VE/.test(await sheet.locator('.sheet-head small').textContent()) && (await sheet.locator('[data-choice="v360"]').count()) === 1, 60000)
        && await sheet.locator('[data-download]').count() === 0);
    await sheet.locator('[data-choice="v360"]').click({ force: true });
    await sheet.locator('[data-action="download"]').click({ force: true });
    const going = await until(async () => (await row(0).getAttribute('data-state')) === 'downloading', 60000);
    await row(0).locator('[data-action="cancel"]').click({ force: true });
    const sc = await waitDone(0, 30000);
    check('cancel stops a download', !!going && sc === 'cancelled', sc);
    await f.evaluate((id) => window.__youtubePlayerApp.loadFromInput(id), GONE);
    const goneErr = await until(async () => { const t = await sheet.locator('[data-status="dl-error"]').textContent(); return /404/.test(t) && t; }, 60000);
    check('a video yt-dlp can\'t read: its reason, and Try again', !!goneErr && await sheet.locator('[data-action="retry-lookup"]').count() === 1, goneErr);
    await f.evaluate((id) => window.__youtubePlayerApp.loadFromInput(id), VID);
    check('…and the next video\'s options come up (remembered from before)', !!await until(async () => (await sheet.locator('[data-choice="v360"]').count()) === 1, 30000));
    await page.keyboard.press('Escape');
    check('Esc closes the panel', !!await until(async () => !(await sheet.isVisible())) && await f.locator('#dl-btn[aria-expanded="false"]').count() === 1);

    // A YouTube playlist: nothing to download until the player says which video it's on.
    await f.evaluate(() => window.__youtubePlayerApp.loadFromInput('https://www.youtube.com/playlist?list=PLxyz1234567890'));
    check('a playlist link: no video yet, Download is off', !!await until(async () => (await f.locator('#dl-btn[disabled]').count()) === 1));
    const pl = await until(async () => page.frames().find((fr) => fr.url().includes('youtube-nocookie.com/embed/videoseries')), 15000);
    // Only after the app's handshake: before it the app ignores the frame, and the fake player's answer to it
    // names "videoseries" (11 letters, like a video id), which would replace the id posted here.
    await until(() => pl.evaluate(() => window.__ready === true).catch(() => false), 15000);
    await pl.evaluate((id) => parent.postMessage(JSON.stringify({ event: 'infoDelivery', info: { videoData: { video_id: id, title: 'Next one', author: 'Channel' } } }), '*'), NEXT);
    check('…the player moves to a video: Download is for that one', !!await targetIs(NEXT) && await f.locator('#dl-btn:not([disabled])').count() === 1);

    // A downloaded video plays from its file, in the window's own player.
    const P = 'window.__youtubePlayerApp.player()', S = 'window.__youtubePlayerApp.getState()';
    const press = (sel) => f.locator(sel).evaluate((el) => el.click());
    const seek = (t) => f.evaluate((at) => { const v = document.getElementById('local-video'); v.currentTime = at < 0 ? Math.max(0, v.duration + at) : at; }, t);
    await f.evaluate((id) => window.__youtubePlayerApp.loadFromInput(id), VID);
    const local = await until(async () => { const p = await f.evaluate(P); return p.source === 'local' && !p.paused && p.time > 0.1 && p; }, 20000);
    check('a downloaded video plays from its file (the newest of its best quality), not YouTube\'s player', !!local && /^blob:/.test(local.src) && local.frame === 'about:blank' && local.copy === `${FOLDER}/video (2).mp4`, JSON.stringify(local || await f.evaluate(P)));
    await sleep(400);
    await page.screenshot({ path: `${OUT}/youtube-player-downloads-local.png` });
    check('…the row under it says so, and the Downloaded button is on', await f.locator('#src-btn:not([hidden])[aria-pressed="true"]').count() === 1 && /From your download · 360p/.test(await f.locator('#now-title small').textContent()), await f.locator('#now-title small').textContent());
    await press('#toggle-btn');
    const pausedLocal = await until(async () => (await f.evaluate(P)).paused && !(await f.evaluate(S)).isPlaying);
    await press('#toggle-btn');
    check('Play/Pause works on it', !!pausedLocal && !!await until(async () => !(await f.evaluate(P)).paused && (await f.evaluate(S)).isPlaying));
    await seek(1.5);
    await until(async () => (await f.evaluate(P)).time >= 1.5);
    await press('#src-btn');
    const onYt = await until(async () => { const p = await f.evaluate(P); return p.source === 'youtube' && p.frame.includes(`/embed/${VID}?`) && p; });
    check('the Downloaded button: the same video from YouTube, from the same moment', !!onYt && /[?&]start=1(&|$)/.test(onYt.frame) && !onYt.src && await f.locator('#src-btn:not([hidden])[aria-pressed="false"]').count() === 1, JSON.stringify(onYt));
    const embed = await until(async () => page.frames().find((fr) => fr.url().includes(`youtube-nocookie.com/embed/${VID}?`)), 15000);
    await until(() => embed.evaluate(() => window.__ready === true).catch(() => false), 15000);
    await embed.evaluate(() => parent.postMessage(JSON.stringify({ event: 'infoDelivery', info: { currentTime: 2 } }), '*'));
    await sleep(300);
    await press('#src-btn');
    const backLocal = await until(async () => { const p = await f.evaluate(P); return p.source === 'local' && p.time >= 1.9 && p; });
    check('…and back to the download, from where YouTube was', !!backLocal && await f.locator('#src-btn[aria-pressed="true"]').count() === 1, JSON.stringify(backLocal || await f.evaluate(P)));
    const ended = await until(async () => { const p = await f.evaluate(P); return p.source === 'local' && p.paused && p.time > 2.5 && !(await f.evaluate(S)).isPlaying && p; });
    check('at its end it stops (not in a playlist)', !!ended, JSON.stringify(await f.evaluate(P)));

    // A copy that won't play: YouTube's player takes over, and says so. A copy that's gone isn't offered.
    const BROKEN = 'aqz-KE-bpKQ', LOST = 'ScMzIvxBSi4';
    await page.evaluate((dir) => window.platform.host.getFS().writeFileSync(`${dir}/broken.mp4`, 'not a video '.repeat(400)), HOME_FOLDER);
    await f.evaluate(([dir, broken, lost]) => {
        const t = window.__youtubePlayerApp.downloads.api().test;
        const row = (id, videoId, name) => ({ id, videoId, url: `https://www.youtube.com/watch?v=${videoId}`, title: name, label: '360p', choice: 'v360', kind: 'video', path: `${dir}/${name}.mp4`, ext: 'mp4', name, size: 4800 });
        t.addDownload(row('test-broken', broken, 'broken'));
        t.addDownload(row('test-lost', lost, 'lost'));
    }, [HOME_FOLDER, BROKEN, LOST]);
    await f.evaluate((id) => window.__youtubePlayerApp.loadFromInput(id), BROKEN);
    const over = await until(async () => { const p = await f.evaluate(P); return p.source === 'youtube' && p.frame.includes(`/embed/${BROKEN}?`) && p; }, 20000);
    const note = await f.locator('#msg-row').textContent();
    check('a download that won\'t play: YouTube\'s player takes over, and says why', !!over && /^Couldn't play your download \(.+\), so it plays from YouTube\.$/.test(note) && await f.locator('#src-btn[hidden]').count() === 1, `${note} ${JSON.stringify(over || await f.evaluate(P))}`);
    await f.evaluate((id) => window.__youtubePlayerApp.loadFromInput(id), LOST);
    const lostP = await f.evaluate(P);
    check('a download whose file is gone: YouTube, without a word', lostP.source === 'youtube' && lostP.frame.includes(`/embed/${LOST}?`) && !lostP.copy && await f.locator('#src-btn[hidden]').count() === 1 && !await f.locator('#msg-row').textContent(), JSON.stringify(lostP));
    await f.evaluate(() => { const api = window.__youtubePlayerApp.downloads.api(); api.remove('test-broken'); api.remove('test-lost'); });

    // In a playlist, the end of a download plays the next video.
    await f.evaluate(([a, b]) => window.__youtubePlayerApp.addFromInput(`https://youtu.be/${a} https://youtu.be/${b}`), [VID, NEXT]);
    await until(async () => (await f.locator(`#tracks .track[data-video-id="${VID}"]`).count()) === 1);
    await press(`#tracks .track[data-video-id="${VID}"]`);
    await until(async () => { const p = await f.evaluate(P); return p.source === 'local' && p.time > 0.1; }, 20000);
    await seek(-0.3);
    const nextUp = await until(async () => { const s = await f.evaluate(S); const p = await f.evaluate(P); return s.playing && s.playing.videoId === NEXT && p.source === 'youtube' && p; }, 15000);
    check('in a playlist, the end of a download plays the next video (from YouTube, it has no download)', !!nextUp, JSON.stringify({ state: await f.evaluate(S), player: await f.evaluate(P) }));

    // The Downloads view.
    await f.locator('#nav-downloads').click({ force: true });
    const viewRows = await until(async () => { const n = await f.locator('#tracks [data-download]').count(); return n >= 5 && n; });
    check('Downloads: every download listed, newest first (the cancelled one), with the count in the sidebar', !!viewRows && /\d+ downloads/.test(await f.locator('#downloads-count').textContent()) && await f.locator('#tracks [data-download]').first().getAttribute('data-state') === 'cancelled', `${viewRows} ${await f.locator('#downloads-count').textContent()}`);
    check('…with thumbnails from the video ids, and Clear finished', await f.locator('#tracks [data-download] .thumb img').count() >= 4 && await f.locator('[data-action="clear-downloads"]').count() === 1);
    await sleep(400);
    await page.screenshot({ path: `${OUT}/youtube-player-downloads-list.png` });
    await f.locator('#tracks [data-download][data-state="done"] [data-action="reveal"]').last().evaluate((el) => el.click());
    check('Show in Files opens the folder', !!await until(async () => {
        for (const fr of page.frames()) if (await fr.locator('.file-item', { hasText: 'video.mp4' }).count().catch(() => 0)) return true;
        return false;
    }, 15000));
    f = await appFrame();

    // "Download all" on a playlist: one at a time, the nearest quality, skipping what's downloaded.
    {
        const B2 = 'aqz-KE-bpKQ', B3 = 'ZZ5LpwO-An4';
        // Show in Files left a Files window on top, and forced clicks land on whatever is on top.
        await page.evaluate(() => document.querySelectorAll('.window:not([data-name="ui.youtube-player"])').forEach((w) => w.remove()));
        const picks = await f.evaluate(`(() => { const p = ${API}.test.pickChoice; const c = [{ id: 'v1080', kind: 'video', height: 1080 }, { id: 'v360', kind: 'video', height: 360 }, { id: 'v180', kind: 'video', height: 180 }, { id: 'audio', kind: 'audio' }, { id: 'mp3', kind: 'audio' }];
            return [p(c, 'v1080'), p(c, 'v720'), p(c.slice(1), 'v120'), p(c, 'mp3'), p(c.slice(0, 3), 'audio')].map((x) => x && x.id); })()`);
        check('the nearest quality: the tallest at or under, else the smallest; audio and MP3 as they are', JSON.stringify(picks) === JSON.stringify(['v1080', 'v360', 'v180', 'mp3', null]), JSON.stringify(picks));
        await f.evaluate(({ url, B2, B3 }) => { const d = window.__youtubePlayerApp.downloads; d.setTestSource(B2, url); d.setTestSource(B3, url); }, { url: site.url, B2, B3 });
        await f.locator('#new-list').click({ force: true });
        await f.fill('.nav-input', 'Batch');
        await f.press('.nav-input', 'Enter');
        await f.evaluate((ids) => window.__youtubePlayerApp.addFromInput(ids.join(' ')), [VID, B2, GONE, B3]);
        await f.locator('[data-action="download-all"]').click({ force: true });
        const batchView = await until(async () => await sheet.getAttribute('data-view') === 'batch' && await sheet.isVisible());
        const summary = await sheet.locator('[data-status="batch-summary"]').textContent().catch(() => '');
        const startLabel = await sheet.locator('[data-action="download-all-start"]').textContent().catch(() => '');
        check('Download all: the panel for the playlist, the one downloaded already counted', !!batchView && /^4 videos, 1 downloaded already\./.test(summary) && startLabel === 'Download 3 videos' && /Batch/.test(await sheet.locator('.sheet-head small').textContent()), { summary, startLabel });
        await sheet.locator('[data-choice="v720"]').click({ force: true });
        await page.screenshot({ path: `${OUT}/youtube-player-download-all.png` });
        const before = await f.evaluate(`${API}.list().length`);
        // How many of the batch's rows are past waiting, counted at every change.
        await f.evaluate(([api, ids]) => {
            const d = eval(api);
            window.__mostAtOnce = 0;
            d.subscribe(() => { window.__mostAtOnce = Math.max(window.__mostAtOnce, d.list().filter((r) => ids.includes(r.videoId) && (r.status === 'downloading' || r.status === 'processing' || r.step === 'lookup')).length); });
        }, [API, [B2, GONE, B3]]);
        await sheet.locator('[data-action="download-all-start"]').click({ force: true });
        check('…starts: the panel closes, a row per video at once', !!await until(async () => !(await sheet.isVisible())) && await f.evaluate(`${API}.list().length`) === before + 3);
        const batchRows = () => f.evaluate(([api, ids]) => eval(api).list().filter((d) => ids.includes(d.videoId) && d.when > Date.now() - 600000), [API, [B2, GONE, B3]]);
        const finished = await until(async () => {
            const rows = await batchRows();
            return rows.length === 3 && rows.every((d) => !d.active) && rows;
        }, 300000);
        const by = (id) => (finished || []).find((d) => d.videoId === id) || {};
        const most = await f.evaluate(() => window.__mostAtOnce);
        check('…one at a time', most === 1, String(most));
        check('…each saved in the nearest quality (360p for "Up to 720p")', by(B2).status === 'done' && by(B3).status === 'done' && by(B2).label === '360p' && by(B2).path && by(B2).path.startsWith(`${FOLDER}/`) && !!await vfsBytes(by(B3).path), JSON.stringify(finished));
        check('…a video that can\'t be read fails on its own, the others go on', by(GONE).status === 'failed' && !!by(GONE).error, JSON.stringify(by(GONE)));
        check('…the already downloaded one wasn\'t downloaded again', !(finished || []).some((d) => d.videoId === VID));
        await f.locator('[data-action="download-all"]').click({ force: true });
        await until(async () => await sheet.getAttribute('data-view') === 'batch');
        const summary2 = await sheet.locator('[data-status="batch-summary"]').textContent();
        check('…opened again: 3 downloaded, 1 left', /^4 videos, 3 downloaded already\./.test(summary2) && await sheet.locator('[data-action="download-all-start"]').textContent() === 'Download 1 video', summary2);
        // Cancel all: rows still waiting never reach the engine.
        await sheet.locator('[data-choice="mp3"]').click({ force: true });
        await sheet.locator('input[name="skip-done"]').uncheck({ force: true });
        const known = (await f.evaluate(`${API}.list()`)).map((d) => d.id);
        await sheet.locator('[data-action="download-all-start"]').click({ force: true });
        const mine = async () => (await f.evaluate(`${API}.list()`)).filter((d) => !known.includes(d.id));
        await f.locator('#nav-downloads').click({ force: true });
        await until(async () => (await f.locator('[data-action="cancel-all"]').count()) === 1, 10000);
        await f.locator('[data-action="cancel-all"]').click({ force: true });
        const cancelled = await until(async () => { const rows = await mine(); return rows.length === 4 && rows.every((d) => !d.active) && rows; }, 60000);
        check('Cancel all: every row not finished by then is cancelled (the last ones were still waiting)', !!cancelled && cancelled.every((d) => d.status === 'cancelled' || d.status === 'done') && cancelled.slice(-2).every((d) => d.status === 'cancelled'), JSON.stringify(cancelled ? cancelled.map((d) => d.status) : (await f.evaluate(`${API}.list()`)).slice(0, 6).map((d) => [d.label, d.status, d.videoId])));
        check('…and the Cancel all button goes', !!await until(async () => (await f.locator('[data-action="cancel-all"]').count()) === 0, 10000));
        await f.evaluate(([api, ids]) => ids.forEach((id) => eval(api).remove(id)), [API, (await mine()).map((d) => d.id)]);
    }

    // The solver sandbox.
    const two = await f.evaluate(`${API}.test.solve('console.log(1 + 1)')`);
    check('the sandbox runs code and returns what it printed', two === '2', two);
    const sb = await f.evaluate(`${API}.test.sandbox()`);
    check('the sandbox frame is opaque, with no storage', sb && sb.origin === 'null' && sb.storage === 'none', JSON.stringify(sb));
    const probeUrl = `${site.origin}/sandbox-probe`;
    const probeCode = [
        'var out = [];',
        `try { var x = new XMLHttpRequest(); x.open('GET', '${probeUrl}', false); x.send(); out.push('xhr ' + x.status); } catch (e) { out.push('xhr blocked'); }`,
        `try { importScripts('${probeUrl}'); out.push('import ran'); } catch (e) { out.push('import blocked'); }`,
        `try { fetch('${probeUrl}').catch(function () {}); out.push('fetch called'); } catch (e) { out.push('fetch threw'); }`,
        "out.push('origin ' + self.origin, 'platform ' + typeof platform);",
        "console.log(out.join(', '));",
    ].join('\n');
    const beforeProbe = site.requests.filter((q) => q.path === '/sandbox-probe').length;
    const net1 = await f.evaluate(([api, code]) => eval(api).test.solve(code), [API, probeCode]);
    await sleep(800);
    check('the sandbox: XHR and importScripts blocked, origin null, no platform', /xhr blocked/.test(net1) && /import blocked/.test(net1) && /origin null/.test(net1) && /platform undefined/.test(net1), net1);
    check('…and nothing reached the network from it', site.requests.filter((q) => q.path === '/sandbox-probe').length === beforeProbe);
    const t1 = Date.now();
    const spin = await f.evaluate(`${API}.test.solve('while (true) {}', 1500).then(() => 'finished', (e) => e.message)`);
    check('an endless solver is stopped by its timeout', /timed out/.test(spin) && Date.now() - t1 < 8000, `${spin} in ${Date.now() - t1} ms`);
    check('…and the sandbox works again after', await f.evaluate(`${API}.test.solve('console.log("again")')`) === 'again');

    // After a reload: the list is still there; a deleted file is noticed.
    await closeAll();
    await boot();
    await ensureApp(page, 'youtube-player', 'ui.youtube-player');
    await openPlayer();
    f = await appFrame();
    sheet = f.locator('#dl-sheet');
    check('after a reload: the sidebar counts the downloads at once', !!await until(async () => /\d+ downloads/.test(await f.locator('#downloads-count').textContent())));
    await f.locator('#nav-downloads').click({ force: true });
    const rows = await until(async () => { const n = await f.locator('#tracks [data-download]').count(); return n >= 5 && n; });
    check('…and the Downloads view lists them', !!rows && (await f.locator('#tracks [data-download][data-state="done"]').last().locator('[data-status="download"]').textContent()).startsWith(`Saved in ${FOLDER}`), rows);
    await page.evaluate((dir) => { const fs = window.platform.host.getFS(); fs.unlinkSync(`${dir}/video.mp3`); window.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path: dir } })); }, HOME_FOLDER);
    check('a deleted file: the row says so', !!await until(async () => (await f.locator('#tracks [data-download]', { hasText: 'Moved or deleted' }).count()) === 1));

    // The relay down, then back with a new code: the panel goes back to setup.
    await f.evaluate(({ origin, url, VID }) => { const d = window.__youtubePlayerApp.downloads; d.api().test.allowTestOrigin(origin); d.setTestSource(VID, url); window.__youtubePlayerApp.loadFromInput(VID); }, { origin: site.origin, url: site.url, VID });
    await targetIs(VID);
    await f.locator('#dl-btn').click({ force: true });
    await until(async () => await sheet.getAttribute('data-view') === 'video');
    await page.evaluate(() => window.platform.host.getCommand('set-appearance-mode')?.exec('light'));
    await sleep(500);
    await page.screenshot({ path: `${OUT}/youtube-player-downloads-light.png` });
    await page.evaluate(() => window.platform.host.getCommand('set-appearance-mode')?.exec('system'));
    r.child.kill();
    const downText = await until(async () => { const t = await sheet.locator('[data-status="relay"]').textContent(); return /Nothing answers/.test(t) && t; }, 25000);
    check('the relay down: the panel says how to start it', !!downText, downText);
    await startRelay({ port: r.port, state: r.state, extra: ['--new-code'], testOrigin: site.origin });
    // Whichever notices first says why: the panel's status check ("doesn't match") or the engine ("refused").
    const back = await until(async () => await sheet.getAttribute('data-view') === 'setup' && /doesn't match|refused the pairing code/.test(await sheet.locator('[data-status="setup-error"]').textContent()), 25000);
    check('a new pairing code: back to setup, saying why', !!back, back ? '' : JSON.stringify({
        view: await sheet.getAttribute('data-view'), error: await sheet.locator('[data-status="setup-error"]').textContent().catch(() => null),
        relay: await sheet.locator('[data-status="relay"]').textContent().catch(() => null), open: await sheet.isVisible() }));

    // The site's copy of yt-dlp fails: a new engine takes PyPI's, checked against the same SHA-256. PyPI is
    // stood in for with the vendored bytes, so this never waits on the real one.
    const [yt] = WHEELS, fromPypi = [];
    const sitesCopy = (u) => u.pathname === yt.url;
    await context.route(sitesCopy, (q) => q.fulfill({ status: 404, body: 'Not here' }));
    await context.route('https://files.pythonhosted.org/**', (q) => {
        const w = WHEELS.find((x) => x.pypi === q.request().url());
        fromPypi.push(q.request().url());
        return w ? q.fulfill({ status: 200, contentType: 'binary/octet-stream', headers: { 'access-control-allow-origin': '*' }, body: readFileSync(`docs${w.url}`) })
            : q.fulfill({ status: 404, body: '' });
    });
    const fallback = await page.evaluate((url) => new Promise((resolve) => {
        const w = new Worker(url), seen = { logs: [], stages: [] };
        const done = (m) => { clearTimeout(timer); w.terminate(); resolve({ ...seen, ...m }); };
        const timer = setTimeout(() => done({ t: 'timed out' }), 150000);
        w.onmessage = (e) => {
            const m = e.data || {};
            if (m.t === 'log') seen.logs.push(m.text);
            if (m.t === 'stage') seen.stages.push(m.detail);
            if (m.t === 'ready' || m.t === 'failed') done({ t: m.t, ytdlp: m.ytdlp, error: m.error });
        };
        w.postMessage({ t: 'init', proxy: null, testOrigins: [] });
    }), ENGINE);
    await context.unroute(sitesCopy);
    await context.unroute('https://files.pythonhosted.org/**');
    check("the site's copy of yt-dlp failing: the engine takes PyPI's, and says so", fallback.t === 'ready' && fallback.ytdlp === yt.version
        && JSON.stringify(fromPypi) === JSON.stringify([yt.pypi]) && fallback.logs.some((t) => /from PyPI/.test(t)) && fallback.stages.includes(`Getting yt-dlp ${yt.version} from PyPI (3 MB)`),
        JSON.stringify({ ...fallback, fromPypi }));

    // A browser without Object Storage (no OPFS): the default folder is ~/YouTube/Videos.
    const plain = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await plain.addInitScript(() => { try { delete StorageManager.prototype.getDirectory; } catch (_) { /* not there */ } });
    const p2 = await plain.newPage();
    await p2.goto(BASE, { waitUntil: 'domcontentloaded' });
    await p2.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
    await p2.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 }).catch(() => {});
    await ensureApp(p2, 'youtube-player', 'ui.youtube-player');
    const fb = await p2.evaluate(() => {
        const host = window.platform.host, api = host.callCommand('youtube-player.downloads');
        const store = host.getObjectStorage();
        return { storage: !!(store && store.isSupported()), mounted: host.getFS().existsSync('/mnt/objects/youtube'), folder: api.settings().folder, objects: api.folderProblem('/mnt/objects/youtube/videos') };
    });
    check('without Object Storage (no OPFS): downloads go to ~/YouTube/Videos', !fb.storage && fb.folder === HOME_FOLDER && /no Object Storage/.test(fb.objects), JSON.stringify(fb));
    await plain.close();
    check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
    failed++;
    console.log(`FAIL  ${e.stack || e}`);
} finally {
    for (const c of relays) c.kill();
    if (browser) await browser.close();
    if (site) await site.close();
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
