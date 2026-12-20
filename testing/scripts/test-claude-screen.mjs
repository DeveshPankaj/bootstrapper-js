// The Claude app's Screen feature (docs/public/mount/opt/apps/claude/screen.js), end to end,
// against a mocked api.anthropic.com (scripted SSE, nothing spent). Chromium runs with
// --use-fake-ui-for-media-stream, which accepts the share prompt: the capture is the real tab.
//   - the Screen pill turns the tools on and shares this tab from the user's click; the request
//     then carries the five screen tools, and without Screen it doesn't;
//   - screenshot: a real JPEG of the tab, scaled to the screen space;
//   - find_elements: desktop icons with ids, front window first, never the Claude window;
//   - click: asks first and rings the target meanwhile; Allow moves the pointer and double-clicks
//     a desktop icon (a window opens); a right-click by position opens the context menu; the Claude
//     window and an opaque sandboxed frame are refused without asking; Decline clicks nothing;
//   - overlays: callout, arrow, ring, circle, spotlight, badge, banner; positioned at the target;
//     text stays text; × and a click on the target dismiss; duration; clear_overlays;
//   - stopping the share: screenshot says sharing is off; Screen off stops sharing.
// Screenshots: testing/screenshots/glass-ui/claude-screen-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-claude-screen.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const KEY = `sk-ant-api03-${'S'.repeat(40)}`;
const PASS = 'correct horse battery';

// ── The mocked API (as in test-claude.mjs) ───────────────────────────────────
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-expose-headers': '*' };
const requests = [];
const queue = [];   // a reply, or a function of the request body that returns one
let msgN = 0;
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
function reply(blocks, { stop = 'end_turn' } = {}) {
    const ev = [{ type: 'message_start', message: { id: `msg_${++msgN}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }];
    blocks.forEach((b, index) => {
        if (b.type === 'text') {
            ev.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
            ev.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
        } else {
            ev.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
            ev.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
        }
        ev.push({ type: 'content_block_stop', index });
    });
    ev.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 40 } });
    ev.push({ type: 'message_stop' });
    return { sse: sse(ev) };
}
const text = (t) => ({ type: 'text', text: t });
let toolN = 0;
const tool = (name, input) => ({ type: 'tool_use', id: `toolu_${++toolN}`, name, input });
const calls = (...tools) => reply(tools, { stop: 'tool_use' });
async function handle(route) {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname === '/v1/models') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ data: [{ type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z' }], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-opus-5-5' }) });
    if (req.method() === 'POST' && url.pathname === '/v1/messages') {
        const body = JSON.parse(req.postData() || '{}');
        requests.push(body);
        let next = queue.shift();
        if (typeof next === 'function') next = next(body);
        if (!next) return route.fulfill({ status: 500, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'test: no reply scripted' } }) });
        return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' }, body: next.sse });
    }
    return route.fulfill({ status: 404, headers: CORS, body: 'not mocked' });
}
const lastUser = (body = requests[requests.length - 1]) => body.messages[body.messages.length - 1];
const resultFor = (id) => { for (let i = requests.length - 1; i >= 0; i--) { const r = (lastUser(requests[i]).content || []).find((b) => b.type === 'tool_result' && b.tool_use_id === id); if (r) return r; } return null; };
const resultText = (r) => (!r ? '' : typeof r.content === 'string' ? r.content : (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
// Width and height from a JPEG's frame header.
function jpegSize(buf) {
    for (let i = 2; i < buf.length - 9;) {
        if (buf[i] !== 0xff) return null;
        const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xc3) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        i += 2 + len;
    }
    return null;
}

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream'] });
try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.route('https://api.anthropic.com/**', handle);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
    check('the Claude app installs from the registry', await ensureApp(page, 'claude', 'ui.claude'));
    await page.evaluate(() => window.platform.host.getFS().writeFileSync('/home/user1/Notes.md', '# Notes\nline two\n'));
    const findFrame = (selector, timeout) => until(async () => { for (const fr of page.frames()) if (await fr.locator(selector).count().catch(() => 0)) return fr; return null; }, timeout);
    // The icon font is a 2.8 MB download: wait for it in the Claude window before a screenshot.
    const shot = async (name) => {
        for (const fr of page.frames()) await fr.evaluate(() => (document.querySelector('.claude') ? document.fonts.ready.then(() => true) : null)).catch(() => null);
        await page.screenshot({ path: `${OUT}/claude-screen-${name}.png` });
    };

    // Open Claude, connect, and move its window to the right so the desktop icons stay visible.
    await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
    let f = await findFrame('.claude [data-screen="setup"]');
    await f.fill('input[name="api-key"]', KEY);
    await f.fill('input[name="passphrase"]', PASS);
    await f.fill('input[name="passphrase2"]', PASS);
    await f.click('[data-action="connect"]', { force: true });
    f = await findFrame('.claude .cl-empty');
    await page.evaluate(() => { const w = document.querySelector('.window[data-name="ui.claude"]'); w.style.left = '560px'; w.style.top = '40px'; w.style.width = '800px'; w.style.height = '760px'; });
    const S = await page.evaluate(() => Math.min(1, 1280 / innerWidth, 800 / innerHeight));
    const send = async (m) => { await f.fill('[data-input="message"]', m); await f.press('[data-input="message"]', 'Enter'); };
    const idle = () => until(() => f.evaluate(() => window.__claude && !window.__claude.state().running), 20000);
    const state = () => f.evaluate(() => window.__claude.state());

    // ── Screen on ───────────────────────────────────────────────────────────
    check('Screen starts off, and the request has no screen tools', !(await state()).screen && await f.locator('[data-control="share"]').count() === 0);
    queue.push(reply([text('Hi.')]));
    await send('hello');
    await idle();
    check('…no screen tools in that request', !requests[0].tools.some((t) => t.name === 'click'));
    await f.click('[data-control="screen"]', { force: true });
    const shared = await until(async () => (await state()).sharing);
    check('the Screen pill turns the tools on and shares this tab (from the click in the window)', !!shared && (await state()).screen, JSON.stringify(await state()));
    check('the eye pill shows the tab is shared', await f.locator('[data-control="share"][aria-pressed="true"]').count() === 1);

    // ── screenshot ───────────────────────────────────────────────────────────
    let t1 = tool('screenshot', {});
    queue.push(calls(t1), reply([text('I can see your desktop.')]));
    await send('what is on my screen?');
    await idle();
    const req = requests[requests.length - 1];
    check('with Screen on, the request carries the five screen tools', ['screenshot', 'find_elements', 'click', 'show_overlay', 'clear_overlays'].every((n) => req.tools.some((t) => t.name === n)));
    let res = resultFor(t1.id);
    const img = res && Array.isArray(res.content) && res.content.find((b) => b.type === 'image');
    const size = img && jpegSize(Buffer.from(img.source.data, 'base64'));
    const want = { width: Math.round(1400 * S), height: Math.round(900 * S) };
    check('screenshot: a JPEG of the tab, scaled to the screen space', !!size && img.source.media_type === 'image/jpeg' && size.width === want.width && size.height === want.height && /1244×800/.test(resultText(res)), JSON.stringify({ size, want, text: resultText(res) }));
    const colours = img && await page.evaluate(async (b64) => {
        const im = new Image(); im.src = `data:image/jpeg;base64,${b64}`; await im.decode();
        const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
        const g = c.getContext('2d'); g.drawImage(im, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data; const seen = new Set();
        for (let i = 0; i < d.length; i += 4 * 97) seen.add(`${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}`);
        return seen.size;
    }, img.source.data);
    check('…of the real page (many colours, not a test pattern)', colours > 40, `${colours} colour buckets`);
    check('its card shows the image', await f.locator(`[data-tool-id="${t1.id}"][data-status="done"]`).count() === 1);

    // ── find_elements ────────────────────────────────────────────────────────
    t1 = tool('find_elements', { query: 'Notes.md' });
    let notesId = null;
    queue.push(calls(t1), (body) => {
        const r = (lastUser(body).content || []).find((b) => b.tool_use_id === t1.id);
        notesId = (resultText(r).match(/(e\d+) [^\n]*“Notes\.md”/) || [])[1];
        return reply([text('Found it.')]);
    });
    await send('find my notes');
    await idle();
    res = resultFor(t1.id);
    check('find_elements lists the desktop icon with an id and its position', !!notesId && /The desktop:/.test(resultText(res)) && /Screen 1244×800/.test(resultText(res)), resultText(res));
    t1 = tool('find_elements', {});
    queue.push(calls(t1), reply([text('ok')]));
    await send('list everything');
    await idle();
    res = resultText(resultFor(t1.id));
    check('…and never the Claude window', !/Window “Claude”/.test(res) && !/Ask Claude/.test(res), res.split('\n').slice(0, 6).join(' | '));

    // ── click: approval, preview, the pointer, a double-click that opens ────
    const windowsBefore = await page.evaluate(() => document.querySelectorAll('.window').length);
    t1 = tool('click', { element: notesId, double: true });
    queue.push(calls(t1), reply([text('Opened.')]));
    await send('open my notes');
    const card = await until(async () => (await f.locator(`[data-approval="${t1.id}"]`).count()) > 0);
    const title = await f.locator(`[data-approval="${t1.id}"] .cl-approval-title b`).textContent().catch(() => '');
    const preview = await page.evaluate(() => { const n = document.querySelector('#wos-claude-screen [data-overlay^="p"]'); return n ? n.textContent : null; });
    check('a click waits for approval, saying what it will click', !!card && /^Double-click .*“Notes\.md”/.test(title), title);
    check('…and rings the target on screen meanwhile', preview === 'Claude wants to click here', String(preview));
    await shot('click-preview');
    await f.click(`[data-approval="${t1.id}"] [data-action="allow"]`, { force: true });
    const cursorShown = await until(() => page.evaluate(() => !!document.querySelector('#wos-claude-screen .wcs-cursor.on')), 3000);
    await idle();
    const opened = await until(() => page.evaluate((n) => document.querySelectorAll('.window').length > n, windowsBefore), 8000);
    res = resultFor(t1.id);
    check('Allow moves the pointer there, and the double-click opens the file in a window', !!cursorShown && !!opened && /Double-clicked .*Notes\.md/.test(resultText(res)), resultText(res));
    check('the ring is gone once decided', await page.evaluate(() => !document.querySelector('#wos-claude-screen [data-overlay^="p"]')));
    await page.evaluate(() => { for (const w of document.querySelectorAll('.window')) if (w.getAttribute('data-name') !== 'ui.claude') w.remove(); });

    // ── click by position: a right-click opens the context menu ─────────────
    const iconAt = await page.evaluate(({ s }) => {
        const icon = [...document.querySelectorAll('.vfs-desktop-icon')].find((e) => /Notes\.md/.test(e.textContent));
        const r = icon.getBoundingClientRect();
        return { x: Math.round((r.left + r.width / 2) * s), y: Math.round((r.top + r.height / 2) * s) };
    }, { s: S });
    t1 = tool('click', { x: iconAt.x, y: iconAt.y, button: 'right' });
    queue.push(calls(t1), reply([text('Menu open.')]));
    await send('right-click my notes');
    await until(async () => (await f.locator(`[data-approval="${t1.id}"]`).count()) > 0);
    await f.click(`[data-approval="${t1.id}"] [data-action="allow"]`, { force: true });
    await idle();
    const menu = await until(() => page.evaluate(() => { const m = document.querySelector('.contextmenu'); return m && m.offsetParent !== null && m.textContent.length > 0 ? m.textContent.slice(0, 80) : null; }), 5000);
    check('a right-click by position opens the context menu', !!menu && /Right-clicked/.test(resultText(resultFor(t1.id))), String(menu));
    await page.keyboard.press('Escape');
    await page.mouse.click(300, 600);

    // ── refused without asking ──────────────────────────────────────────────
    const own = await page.evaluate(({ s }) => { const r = document.querySelector('.window[data-name="ui.claude"]').getBoundingClientRect(); return { x: Math.round((r.left + r.width / 2) * s), y: Math.round((r.top + r.height / 2) * s) }; }, { s: S });
    t1 = tool('click', own);
    queue.push(calls(t1), reply([text('ok')]));
    await send('click your own window');
    await idle();
    res = resultFor(t1.id);
    check('a click on the Claude window is refused, without asking', res?.is_error && /Claude window itself/.test(resultText(res)), resultText(res));
    // An opaque sandboxed frame on the desktop, like the dock or a sandboxed page.
    const sandboxed = await page.evaluate(({ s }) => {
        const fr = document.createElement('iframe');
        fr.id = 'test-sandboxed';
        fr.setAttribute('sandbox', 'allow-scripts');
        fr.srcdoc = '<button>inside</button>';
        fr.style.cssText = 'position:fixed;left:220px;top:620px;width:220px;height:110px;z-index:8;border:0';
        document.body.appendChild(fr);
        return { x: Math.round(330 * s), y: Math.round(675 * s) };
    }, { s: S });
    t1 = tool('click', sandboxed);
    queue.push(calls(t1), reply([text('ok')]));
    await send('click the sandboxed page');
    await idle();
    res = resultFor(t1.id);
    check('a click inside a sandboxed frame is refused, without asking', res?.is_error && /is inside a sandboxed frame that can't be clicked/.test(resultText(res)), resultText(res));
    await page.evaluate(() => document.getElementById('test-sandboxed').remove());
    t1 = tool('click', { element: notesId });
    queue.push(calls(t1), reply([text('ok')]));
    const before = await page.evaluate(() => document.querySelectorAll('.window').length);
    await send('click notes once');
    await until(async () => (await f.locator(`[data-approval="${t1.id}"]`).count()) > 0);
    await f.click(`[data-approval="${t1.id}"] [data-action="deny"]`, { force: true });
    await idle();
    check('Decline clicks nothing', resultFor(t1.id)?.is_error && /declined/.test(resultText(resultFor(t1.id))) && await page.evaluate(() => document.querySelectorAll('.window').length) === before);

    // ── overlays ─────────────────────────────────────────────────────────────
    const overlayIds = {};
    const ov = (input) => tool('show_overlay', input);
    const shapes = [
        ov({ shape: 'callout', element: notesId, text: 'Double-click here to open your notes', tone: 'success', duration_seconds: 0 }),
        ov({ shape: 'arrow', x: Math.round(700 * S), y: Math.round(500 * S), text: 'Your windows open here', position: 'left', duration_seconds: 0 }),
        ov({ shape: 'circle', element: notesId, duration_seconds: 0, size: 'large' }),
        ov({ shape: 'badge', element: notesId, text: '1', tone: 'danger', duration_seconds: 0 }),
        ov({ shape: 'banner', text: 'Step 1 of 2: open your notes', size: 'large', duration_seconds: 0 }),
    ];
    queue.push(calls(...shapes), reply([text('Shown.')]));
    await send('show me where my notes are');
    await idle();
    shapes.forEach((s) => { overlayIds[s.input.shape] = (resultText(resultFor(s.id)).match(/\b(o\d+)\b/) || [])[1]; });
    const drawn = await page.evaluate(() => [...document.querySelectorAll('#wos-claude-screen .wcs-ov')].map((n) => n.dataset.shape));
    check('callout, arrow, circle, badge and banner are drawn, each with an id', ['callout', 'arrow', 'circle', 'badge', 'banner'].every((x) => drawn.includes(x)) && Object.values(overlayIds).every(Boolean), JSON.stringify({ drawn, overlayIds }));
    const geo = await page.evaluate(() => {
        const icon = [...document.querySelectorAll('.vfs-desktop-icon')].find((e) => /Notes\.md/.test(e.textContent)).getBoundingClientRect();
        const bubble = document.querySelector('#wos-claude-screen [data-shape="callout"] .wcs-bubble').getBoundingClientRect();
        const ring = document.querySelector('#wos-claude-screen [data-shape="circle"] .wcs-ring').getBoundingClientRect();
        const banner = document.querySelector('#wos-claude-screen [data-shape="banner"] .wcs-bubble').getBoundingClientRect();
        const dist = Math.hypot((bubble.left + bubble.width / 2) - (icon.left + icon.width / 2), (bubble.top + bubble.height / 2) - (icon.top + icon.height / 2));
        return { dist: Math.round(dist), ringAround: ring.left <= icon.left && ring.right >= icon.right && ring.top <= icon.top && ring.bottom >= icon.bottom, bannerTop: Math.round(banner.top), bannerCentre: Math.round(banner.left + banner.width / 2 - innerWidth / 2) };
    });
    check('the callout sits next to its target, the circle around it, the banner at the top centre', geo.dist < 220 && geo.ringAround && geo.bannerTop < 40 && Math.abs(geo.bannerCentre) < 4, JSON.stringify(geo));
    const passThrough = await page.evaluate(() => { const r = document.querySelector('#wos-claude-screen [data-shape="circle"] .wcs-ring').getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!(e && e.closest('.vfs-desktop-icon')); });
    check('overlays don\'t take clicks: the icon under the circle is still what is there', passThrough);
    await shot('overlays');

    // spotlight with a box, and HTML in text stays text
    const spot = ov({ shape: 'spotlight', x: 10, y: 10, width: 200, height: 120, text: '<img src=x onerror="window.__pwned=1">Look here', duration_seconds: 0 });
    queue.push(calls(spot), reply([text('ok')]));
    await send('spotlight');
    await idle();
    const spotInfo = await page.evaluate(() => { const n = document.querySelector('#wos-claude-screen [data-shape="spotlight"]'); return n && { text: n.textContent, imgs: n.querySelectorAll('img').length, pwned: !!window.__pwned }; });
    check('a spotlight on a box; text with HTML in it shows as text', !!spotInfo && spotInfo.imgs === 0 && !spotInfo.pwned && spotInfo.text.includes('<img src=x'), JSON.stringify(spotInfo));
    await shot('spotlight');

    // dismissing: ×, a click on the target, clear_overlays by id and all
    await page.click('#wos-claude-screen [data-shape="callout"] .wcs-x');
    check('the × button dismisses a callout', await page.evaluate(() => !document.querySelector('#wos-claude-screen [data-shape="callout"]')));
    const ring2 = ov({ shape: 'ring', element: notesId, text: 'Click me', duration_seconds: 0 });
    queue.push(calls(ring2), reply([text('ok')]));
    await send('ring it');
    await idle();
    const ringBox = await page.evaluate(() => { const r = [...document.querySelectorAll('.vfs-desktop-icon')].find((e) => /Notes\.md/.test(e.textContent)).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.click(ringBox.x, ringBox.y);
    check('clicking the target dismisses its ring (and the circle and badge on it)', await until(() => page.evaluate(() => !document.querySelector('#wos-claude-screen [data-shape="ring"]') && !document.querySelector('#wos-claude-screen [data-shape="circle"]')), 2000));
    const short = ov({ shape: 'ring', x: 300, y: 300, width: 80, height: 40, duration_seconds: 1 });
    const clearOne = tool('clear_overlays', { id: overlayIds.arrow });
    queue.push(calls(short, clearOne), reply([text('ok')]));
    await send('short ring');
    await idle();
    check('clear_overlays removes one by id', await page.evaluate(() => !document.querySelector('#wos-claude-screen [data-shape="arrow"]')) && /Removed o\d+/.test(resultText(resultFor(clearOne.id))));
    check('an overlay goes when its time is up', await until(() => page.evaluate(() => !document.querySelector('#wos-claude-screen [data-shape="ring"]')), 3000));
    const clearAll = tool('clear_overlays', {});
    queue.push(calls(clearAll), reply([text('ok')]));
    await send('clear');
    await idle();
    check('clear_overlays with no id removes the rest', await page.evaluate(() => !document.querySelector('#wos-claude-screen [data-overlay^="o"]')), resultText(resultFor(clearAll.id)));

    // ── sharing off ──────────────────────────────────────────────────────────
    await f.click('[data-control="share"]', { force: true });
    await until(async () => !(await state()).sharing);
    t1 = tool('screenshot', {});
    queue.push(calls(t1), reply([text('ok')]));
    await send('look again');
    await idle();
    res = resultFor(t1.id);
    check('with the share stopped, screenshot says so and points to find_elements', res?.is_error && /sharing is off/.test(resultText(res)) && /find_elements/.test(resultText(res)), resultText(res));
    await f.click('[data-control="share"]', { force: true });
    await until(async () => (await state()).sharing);
    await shot('chat');
    await f.click('[data-control="screen"]', { force: true });
    const off = await until(async () => { const s = await state(); return !s.screen && !s.sharing; });
    queue.push(reply([text('ok')]));
    await send('screen is off now');
    await idle();
    check('Screen off stops sharing, and the tools leave the request', !!off && !requests[requests.length - 1].tools.some((t) => t.name === 'screenshot'));

    check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
    failed++;
    console.log(`FAIL  ${e.stack || e}`);
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
