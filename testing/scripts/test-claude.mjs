// Claude (docs/public/mount/opt/apps/claude/), against a mocked api.anthropic.com: nothing here
// reaches Anthropic or costs anything. Every Messages API reply is a scripted SSE stream.
//   - the key: format check, a rejected key, connecting with "Remember" (the key file is
//     encrypted, never plain, never in localStorage), the browser-access and key headers;
//   - a streamed reply: thinking, Markdown, an inline path that opens, the chat title;
//   - the request: Opus 5.5, adaptive thinking (summarized), effort, the OS tools with eager
//     input streaming, web search and fetch, top-level caching, server-side fallbacks;
//   - tools: a read runs at once; a write waits for Allow; a declined edit leaves the file
//     alone; a system folder is refused without asking; "Allow for this chat" stops asking;
//   - web search results and citations, the code container reused;
//   - a fallback (the declined part dimmed, the block echoed back), a refusal, an API error
//     with Retry, Stop, a smaller model (no fallbacks);
//   - attaching a file by opening Claude with it (one window), deleting a chat;
//   - after a reload: unlock with the passphrase (a wrong one is refused), the chats are back;
//   - the glass window in dark and light.
// Screenshots: testing/screenshots/glass-ui/claude-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-claude.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const KEY = `sk-ant-api03-${'T'.repeat(40)}`;
const BAD_KEY = `sk-ant-api03-${'B'.repeat(40)}`;
const PASS = 'correct horse battery';

// ── The mocked API ───────────────────────────────────────────────────────────
const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*, authorization',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-expose-headers': '*',
};
const requests = [];       // POST /v1/messages: { body, headers }
const modelChecks = [];    // GET /v1/models: headers
const queue = [];          // scripted replies, one per POST
let msgN = 0;
// The SDK (1.x) sends an API key as `Authorization: Bearer`; older versions used x-api-key.
const keyOf = (h) => h['x-api-key'] || String(h.authorization || '').replace(/^Bearer /, '') || null;

const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const halves = (s) => [s.slice(0, Math.ceil(s.length / 2)), s.slice(Math.ceil(s.length / 2))].filter(Boolean);
// A reply: blocks as the final message would hold them, streamed the way the API streams them.
function reply(blocks, { stop = 'end_turn', model = 'claude-opus-5-5', container, stopDetails, usage = {} } = {}) {
    const ev = [{ type: 'message_start', message: { id: `msg_${++msgN}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage } } }];
    blocks.forEach((b, index) => {
        if (b.type === 'text') {
            ev.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '', ...(b.citations ? { citations: [] } : {}) } });
            for (const part of halves(b.text)) ev.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } });
            for (const citation of b.citations || []) ev.push({ type: 'content_block_delta', index, delta: { type: 'citations_delta', citation } });
        } else if (b.type === 'thinking') {
            ev.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
            ev.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } });
            ev.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } });
        } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
            ev.push({ type: 'content_block_start', index, content_block: { type: b.type, id: b.id, name: b.name, input: {} } });
            for (const part of halves(JSON.stringify(b.input))) ev.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: part } });
        } else {
            ev.push({ type: 'content_block_start', index, content_block: b });
        }
        ev.push({ type: 'content_block_stop', index });
    });
    ev.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, ...(stopDetails ? { stop_details: stopDetails } : {}), ...(container ? { container } : {}) }, usage: { output_tokens: 80 } });
    ev.push({ type: 'message_stop' });
    return { sse: sse(ev) };
}
const text = (t, citations) => ({ type: 'text', text: t, ...(citations ? { citations } : {}) });
let toolN = 0;
const tool = (name, input) => ({ type: 'tool_use', id: `toolu_${++toolN}`, name, input });

let releaseHang = null;
async function handle(route) {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const headers = await req.allHeaders();
    if (req.method() === 'GET' && url.pathname === '/v1/models') {
        modelChecks.push(headers);
        if (keyOf(headers) !== KEY) return route.fulfill({ status: 401, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }) });
        return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ data: [{ type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z' }], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-opus-5-5' }) });
    }
    if (req.method() === 'POST' && url.pathname === '/v1/messages') {
        requests.push({ body: JSON.parse(req.postData() || '{}'), headers, url: req.url() });
        const next = queue.shift();
        if (!next) return route.fulfill({ status: 500, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'test: no reply scripted' } }) });
        if (next.status) return route.fulfill({ status: next.status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: next.errorType, message: next.message } }) });
        if (next.hang) { await new Promise((r) => { releaseHang = r; }); return route.abort().catch(() => {}); }
        return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' }, body: next.sse });
    }
    return route.fulfill({ status: 404, headers: CORS, body: 'not mocked' });
}

// ── The run ──────────────────────────────────────────────────────────────────
const browser = await chromium.launch();
try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.route('https://api.anthropic.com/**', handle);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
    const boot = async () => {
        await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
        await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    };
    await page.goto(BASE);
    await boot();
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
    check('the Claude app installs from the registry', await ensureApp(page, 'claude', 'ui.claude'));
    await page.evaluate(() => {
        const fs = window.platform.host.getFS();
        fs.writeFileSync('/home/user1/Notes.md', '# Notes\nline two\n');
        for (const p of ['/home/user1/claude-test/hello.txt', '/etc/evil.json']) { try { fs.unlinkSync(p); } catch (_) { /* none */ } }
    });

    const vfs = (fn, arg) => page.evaluate(fn, arg);
    const read = (p) => vfs((p) => { try { return window.platform.host.getFS().readFileSync(p, 'utf8'); } catch (_) { return null; } }, p);
    const exists = (p) => vfs((p) => window.platform.host.getFS().existsSync(p), p);
    const findFrame = (selector) => until(async () => {
        for (const fr of page.frames()) if (await fr.locator(selector).count().catch(() => 0)) return fr;
        return null;
    });
    const windows = () => page.evaluate(() => document.querySelectorAll('.window[data-name="ui.claude"]').length);
    const shot = async (name) => { const el = (await page.$$('.window[data-name="ui.claude"]')).pop(); await el?.screenshot({ path: `${OUT}/claude-${name}.png` }); };

    await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
    let f = await findFrame('.claude [data-screen="setup"]');
    if (!f) throw new Error('the Claude window did not open on the key screen');
    const shell = await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.claude"]')].pop(); return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth || 0 }; });
    check('a glass window, wide enough for chats and messages', shell.glass && shell.width >= 960, JSON.stringify(shell));

    // ── The key ──────────────────────────────────────────────────────────────
    await f.fill('input[name="api-key"]', 'not-a-key');
    await f.fill('input[name="passphrase"]', PASS);
    await f.fill('input[name="passphrase2"]', PASS);
    await f.click('[data-action="connect"]', { force: true });
    check('a value that isn\'t a key is refused before any request', /sk-ant-/.test(await f.locator('.cl-error').textContent()) && modelChecks.length === 0);
    await f.fill('input[name="api-key"]', BAD_KEY);
    await f.click('[data-action="connect"]', { force: true });
    const rejected = await until(async () => /rejected/i.test(await f.locator('.cl-error').textContent()) && await f.locator('.cl-error').textContent());
    check('a key the API rejects is reported, and not saved', !!rejected && !(await exists('/home/user1/.local/share/claude/key.json')), String(rejected));
    await f.fill('input[name="api-key"]', KEY);
    await f.fill('input[name="passphrase2"]', 'something else');
    await f.click('[data-action="connect"]', { force: true });
    check('passphrases that don\'t match are refused', /don't match/.test(await f.locator('.cl-error').textContent()));
    await f.fill('input[name="passphrase2"]', PASS);
    await f.click('[data-action="connect"]', { force: true });
    f = await findFrame('.claude .cl-empty');
    check('connecting opens an empty chat with suggestions', !!f && await f.locator('.cl-suggestion').count() === 4);
    const mh = modelChecks[modelChecks.length - 1] || {};
    check('the key check sends the key and the browser-access header to api.anthropic.com', keyOf(mh) === KEY && mh['anthropic-dangerous-direct-browser-access'] === 'true', JSON.stringify({ key: keyOf(mh) === KEY, browser: mh['anthropic-dangerous-direct-browser-access'] }));
    const keyFile = await read('/home/user1/.local/share/claude/key.json');
    const kf = JSON.parse(keyFile || '{}');
    check('the key file is encrypted (AES-GCM, PBKDF2 600,000 rounds) and holds no plain key', kf.format === 'wos-claude-key' && kf.cipher?.name === 'AES-GCM' && kf.kdf?.iterations === 600000 && !keyFile.includes(KEY) && !keyFile.includes('TTTTTTTT'));
    const ls = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
    check('nothing about the key is in localStorage', !ls.includes('TTTTTTTT'));

    const send = async (message) => {
        await f.fill('[data-input="message"]', message);
        await f.press('[data-input="message"]', 'Enter');
    };
    const idle = () => until(() => f.evaluate(() => window.__claude && !window.__claude.state().running), 20000);
    const lastReq = () => requests[requests.length - 1];
    const lastUser = (r = lastReq()) => r.body.messages[r.body.messages.length - 1];
    const resultFor = (r, id) => (lastUser(r).content || []).find((b) => b.type === 'tool_result' && b.tool_use_id === id);

    // ── A streamed reply ─────────────────────────────────────────────────────
    queue.push(reply([{ type: 'thinking', thinking: 'The user says hi.' }, text('Hello **there**. Your notes are in `~/Notes.md`.')]));
    await send('hi');
    await idle();
    const first = await f.evaluate(() => {
        const a = document.querySelector('.cl-assistant');
        return { strong: a?.querySelector('.cl-md strong')?.textContent, path: a?.querySelector('a.cl-path')?.getAttribute('data-path'), thinking: a?.querySelector('.cl-thinking-head')?.textContent, user: document.querySelector('.cl-user-bubble')?.textContent, title: document.querySelector('[data-status="title"]')?.textContent, usage: document.querySelector('[data-status="usage"]')?.textContent };
    });
    check('the reply renders as Markdown, with its thinking summary folded', first.strong === 'there' && /Thought process/.test(first.thinking || ''), JSON.stringify(first));
    check('an inline path to an existing file is a link that opens it', first.path === '/home/user1/Notes.md');
    check('the chat is titled from the first message, and usage is shown', first.title === 'hi' && /tokens · ≈/.test(first.usage || ''), JSON.stringify([first.title, first.usage]));
    const r1 = requests[0];
    const names = (r1.body.tools || []).map((t) => t.name);
    check('the request: Opus 5.5, streamed, adaptive thinking (summarized), effort medium, 64k max tokens', r1.body.model === 'claude-opus-5-5' && r1.body.stream === true && r1.body.thinking?.type === 'adaptive' && r1.body.thinking?.display === 'summarized' && r1.body.output_config?.effort === 'medium' && r1.body.max_tokens === 64000, JSON.stringify({ model: r1.body.model, thinking: r1.body.thinking, oc: r1.body.output_config }));
    check('the OS tools stream their input eagerly; web search and fetch are the 2026-03-18 tools', ['list_directory', 'read_file', 'search_files', 'get_desktop', 'write_file', 'edit_file', 'make_directory', 'move_path', 'open_path', 'open_app'].every((n) => names.includes(n))
        && r1.body.tools.filter((t) => !t.type).every((t) => t.eager_input_streaming === true)
        && r1.body.tools.some((t) => t.type === 'web_search_20260318') && r1.body.tools.some((t) => t.type === 'web_fetch_20260318'), names.join());
    check('top-level prompt caching and server-side fallbacks (beta header + "default")', r1.body.cache_control?.type === 'ephemeral' && r1.body.fallbacks === 'default' && /server-side-fallback-2026-07-01/.test(r1.headers['anthropic-beta'] || ''), JSON.stringify({ cc: r1.body.cache_control, fb: r1.body.fallbacks, beta: r1.headers['anthropic-beta'], url: r1.url }));
    check('the system prompt is stable text that names the home folder', Array.isArray(r1.body.system) && /\/home\/user1/.test(r1.body.system[0].text) && !/\d{2}:\d{2}:\d{2}/.test(r1.body.system[0].text));
    check('the message request carries the key and the browser-access header', keyOf(r1.headers) === KEY && r1.headers['anthropic-dangerous-direct-browser-access'] === 'true');

    // ── A read tool runs at once ─────────────────────────────────────────────
    let t = tool('list_directory', { path: '~' });
    queue.push(reply([text('Let me look.'), t], { stop: 'tool_use' }), reply([text('You have **Notes.md** there.')]));
    let before = requests.length;
    await send('what is in my home folder?');
    await idle();
    let res = resultFor(requests[before + 1], t.id);
    check('a read tool runs without asking, and its result goes back', !!res && !res.is_error && /Notes\.md/.test(typeof res.content === 'string' ? res.content : JSON.stringify(res.content)), JSON.stringify(res)?.slice(0, 160));
    check('its card shows done', await f.locator(`[data-tool-id="${t.id}"][data-status="done"]`).count() === 1);

    // ── A write waits for Allow ──────────────────────────────────────────────
    t = tool('write_file', { path: '~/claude-test/hello.txt', content: 'hi there\n' });
    queue.push(reply([t], { stop: 'tool_use' }), reply([text('Written.')]));
    before = requests.length;
    await send('write a hello file');
    const card = await until(async () => (await f.locator(`[data-approval="${t.id}"]`).count()) > 0);
    const diff = await f.evaluate(() => [...document.querySelectorAll('.cl-approval .cl-diff-line.add')].map((e) => e.textContent).join('|'));
    check('a write asks first, with the new lines, and nothing is written yet', !!card && /hi there/.test(diff) && !(await exists('/home/user1/claude-test/hello.txt')) && requests.length === before + 1, diff);
    await shot('approval-dark');
    await page.screenshot({ path: `${OUT}/claude-approval-desktop.png` });
    await f.click(`[data-approval="${t.id}"] [data-action="allow"]`, { force: true });
    await idle();
    res = resultFor(requests[before + 1], t.id);
    check('Allow writes the file and reports success', (await read('/home/user1/claude-test/hello.txt')) === 'hi there\n' && !!res && !res.is_error, JSON.stringify(res)?.slice(0, 160));

    // ── A declined edit ──────────────────────────────────────────────────────
    t = tool('edit_file', { path: '~/Notes.md', old_text: 'line two', new_text: 'line 2' });
    queue.push(reply([t], { stop: 'tool_use' }), reply([text('OK, I left it.')]));
    before = requests.length;
    await send('edit my notes');
    await until(async () => (await f.locator(`[data-approval="${t.id}"]`).count()) > 0);
    const editDiff = await f.evaluate(() => ({ del: [...document.querySelectorAll('.cl-approval .cl-diff-line.del')].map((e) => e.textContent).join('|'), add: [...document.querySelectorAll('.cl-approval .cl-diff-line.add')].map((e) => e.textContent).join('|') }));
    check('an edit shows the removed and added lines', /line two/.test(editDiff.del) && /line 2/.test(editDiff.add), JSON.stringify(editDiff));
    await f.click(`[data-approval="${t.id}"] [data-action="deny"]`, { force: true });
    await idle();
    res = resultFor(requests[before + 1], t.id);
    check('Decline leaves the file alone and tells Claude', (await read('/home/user1/Notes.md')) === '# Notes\nline two\n' && res?.is_error === true && /declined/.test(res.content), JSON.stringify(res));
    check('the declined card says so', await f.locator(`[data-tool-id="${t.id}"][data-status="denied"]`).count() === 1);

    // ── A system folder is refused without asking ────────────────────────────
    t = tool('write_file', { path: '/etc/evil.json', content: '{}' });
    queue.push(reply([t], { stop: 'tool_use' }), reply([text('I can\'t write there.')]));
    before = requests.length;
    await send('write to /etc');
    await idle();
    res = resultFor(requests[before + 1], t.id);
    check('a write to a system folder is refused at once, never asked about', res?.is_error === true && /system folder/.test(res.content) && !(await exists('/etc/evil.json')), JSON.stringify(res));

    // ── Allow for this chat ──────────────────────────────────────────────────
    const t1 = tool('make_directory', { path: '~/claude-test/a' });
    const t2 = tool('make_directory', { path: '~/claude-test/b' });
    queue.push(reply([t1], { stop: 'tool_use' }), reply([t2], { stop: 'tool_use' }), reply([text('Both made.')]));
    await send('make two folders');
    await until(async () => (await f.locator(`[data-approval="${t1.id}"]`).count()) > 0);
    await f.click(`[data-approval="${t1.id}"] [data-action="allow-chat"]`, { force: true });
    const both = await idle();
    check('"Allow for this chat" runs the next call of that tool without asking', !!both && await exists('/home/user1/claude-test/a') && await exists('/home/user1/claude-test/b'));

    // ── Web search, citations, the container ─────────────────────────────────
    const cites = [
        { type: 'web_search_result_location', url: 'https://example.com/a', title: 'Story A', encrypted_index: 'e1', cited_text: 'A happened.' },
        { type: 'web_search_result_location', url: 'https://example.org/b', title: 'Story B', encrypted_index: 'e2', cited_text: 'B happened.' },
    ];
    queue.push(reply([
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'tech news' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://example.com/a', title: 'Story A', encrypted_content: 'x', page_age: null }, { type: 'web_search_result', url: 'https://example.org/b', title: 'Story B', encrypted_content: 'y', page_age: null }] },
        text('Two things happened.', cites),
    ], { container: { id: 'container_test_1', expires_at: new Date(Date.now() + 3600e3).toISOString() }, usage: { server_tool_use: { web_search_requests: 1 } } }));
    await send('search the web for tech news');
    await idle();
    const web = await f.evaluate(() => ({ status: document.querySelector('[data-server-tool="web_search"] .cl-tool-status')?.textContent, cites: [...document.querySelectorAll('.cl-cites a')].map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('rel')]) }));
    check('the web search card counts its results', /2 results/.test(web.status || ''), web.status);
    check('citations are numbered links that open in a new tab', web.cites.length === 2 && web.cites[0][0] === '1' && web.cites[0][1] === 'https://example.com/a' && /noopener/.test(web.cites[0][2] || ''), JSON.stringify(web.cites));

    // ── A fallback ───────────────────────────────────────────────────────────
    queue.push(reply([
        text('Partial answer from the first model.'),
        { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' }, trigger: { type: 'refusal', category: 'cyber' } },
        text('The answer from the fallback model.'),
    ], { model: 'claude-opus-4-8' }));
    await send('a question that gets handed over');
    await idle();
    const fb = await f.evaluate(() => ({ notice: document.querySelector('[data-notice="fallback"]')?.textContent, dim: document.querySelector('.cl-superseded')?.textContent }));
    check('a fallback is explained, and the part before it is dimmed', /Claude Opus 5\.5 declined.*Claude Opus 4\.8 answered/.test(fb.notice || '') && /Partial answer/.test(fb.dim || ''), JSON.stringify(fb));
    queue.push(reply([text('Sure.')]));
    await send('thanks');
    await idle();
    const echoed = lastReq().body.messages.find((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'fallback'));
    check('the fallback turn is echoed back with its block in place', !!echoed && echoed.content.map((b) => b.type).join() === 'text,fallback,text', echoed && echoed.content.map((b) => b.type).join());
    check('the code container from the web search is reused', lastReq().body.container === 'container_test_1', String(lastReq().body.container));

    // ── A refusal ────────────────────────────────────────────────────────────
    queue.push(reply([], { stop: 'refusal', stopDetails: { type: 'refusal', category: 'cyber', explanation: null } }));
    const msgsBefore = await f.evaluate(() => window.__claude.state().messages);
    await send('something declined');
    await idle();
    const refusal = await f.locator('[data-notice="refusal"]').textContent().catch(() => '');
    check('a refusal is shown, and nothing from it is kept', /declined/.test(refusal) && (await f.evaluate(() => window.__claude.state().messages)) === msgsBefore + 1, refusal);

    // ── An API error, then Retry ─────────────────────────────────────────────
    queue.push({ status: 401, errorType: 'authentication_error', message: 'invalid x-api-key' });
    await send('this one fails');
    await idle();
    const err = await f.evaluate(() => { const n = [...document.querySelectorAll('[data-notice="error"]')].pop(); return { text: n?.textContent, retry: !!n?.querySelector('[data-action="retry"]'), fix: !!n?.querySelector('[data-action="fix-key"]') }; });
    check('a rejected key is reported with Replace key and Retry', /rejected/.test(err.text || '') && err.retry && err.fix, JSON.stringify(err));
    queue.push(reply([text('Worked this time.')]));
    before = requests.length;
    await f.click('[data-notice="error"] [data-action="retry"]', { force: true });
    await idle();
    check('Retry sends the same conversation again', requests.length === before + 1 && lastUser().content.some((b) => b.text === 'this one fails') && await f.locator('[data-action="retry"]').count() === 0);

    // ── Stop ─────────────────────────────────────────────────────────────────
    queue.push({ hang: true });
    await send('this one hangs');
    await until(async () => (await f.locator('[data-action="stop"]').count()) > 0);
    await until(() => Promise.resolve(releaseHang !== null));
    await f.click('[data-action="stop"]', { force: true });
    const stopped = await idle();
    check('Stop ends the request and says so', !!stopped && await f.locator('[data-notice="stopped"]').count() >= 1);
    releaseHang?.();

    // ── A smaller model ──────────────────────────────────────────────────────
    await f.selectOption('[data-control="model"]', 'claude-haiku-5-5');
    queue.push(reply([text('Haiku here.')], { model: 'claude-haiku-5-5' }));
    await send('quick one');
    await idle();
    check('Haiku 5.5 is sent without server-side fallbacks', lastReq().body.model === 'claude-haiku-5-5' && !('fallbacks' in lastReq().body) && !/server-side-fallback/.test(lastReq().headers['anthropic-beta'] || ''));
    await f.selectOption('[data-control="model"]', 'claude-opus-5-5');

    // ── Attaching by opening Claude with a file ──────────────────────────────
    await page.evaluate(() => window.platform.host.openWindow('ui.claude', '/home/user1/Notes.md'));
    await until(async () => (await f.locator('[data-attachment="/home/user1/Notes.md"]').count()) > 0, 5000);
    check('opening Claude with a file attaches it in the open window (one window)', await windows() === 1 && await f.locator('[data-attachment="/home/user1/Notes.md"]').count() === 1, `windows: ${await windows()}`);
    queue.push(reply([text('Your notes have a heading and one line.')]));
    await send('what is in this file?');
    await idle();
    const att = lastUser().content.find((b) => b.type === 'text' && b.text.startsWith('<file path="/home/user1/Notes.md">'));
    check('the attached file goes into the message', !!att && /line two/.test(att.text));

    // ── After a reload ───────────────────────────────────────────────────────
    const chatCount = await f.locator('.cl-chat-item').count();
    await shot('chat-dark');
    await page.screenshot({ path: `${OUT}/claude-desktop-dark.png` });
    await page.reload();
    await boot();
    await ensureApp(page, 'claude', 'ui.claude');
    await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
    f = await findFrame('.claude [data-screen="unlock"]');
    check('after a reload the saved key asks for its passphrase', !!f);
    await f.fill('input[name="passphrase"]', 'wrong passphrase');
    await f.click('[data-action="unlock"]', { force: true });
    const wrong = await until(async () => (await f.locator('.cl-error').count()) && await f.locator('.cl-error').textContent());
    check('a wrong passphrase doesn\'t open it', /doesn't open/.test(wrong || ''), String(wrong));
    await f.fill('input[name="passphrase"]', PASS);
    await f.click('[data-action="unlock"]', { force: true });
    f = await findFrame('.claude .cl-sidebar .cl-chat-item');
    check('the right one does, and the chats are back', !!f && await f.locator('.cl-chat-item').count() === chatCount, `${chatCount}`);
    await f.click('.cl-chat-item .cl-chat-open', { force: true });
    await until(async () => (await f.locator('.cl-assistant').count()) > 0);
    const restored = await f.evaluate(() => ({ tools: document.querySelectorAll('.cl-tool').length, notices: document.querySelectorAll('.cl-notice').length, atts: document.querySelectorAll('.cl-user .cl-att').length }));
    check('a saved chat comes back with its tool cards, notices and attachments', restored.tools >= 6 && restored.notices >= 3 && restored.atts === 1, JSON.stringify(restored));
    queue.push(reply([text('Still here.')]));
    await send('are you there?');
    await idle();
    check('the restored chat continues with its history', lastReq().body.messages.length > 20 && /Still here/.test(await f.locator('.cl-assistant').last().textContent()), String(lastReq().body.messages.length));

    // ── Light ────────────────────────────────────────────────────────────────
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
    await until(() => f.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'light'), 5000);
    const lightText = await f.evaluate(() => getComputedStyle(document.querySelector('.claude')).color);
    check('light mode switches the page to dark text', /rgba?\(0, 0, 0/.test(lightText), lightText);
    await page.screenshot({ path: `${OUT}/claude-desktop-light.png` });
    await shot('chat-light');
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

    // ── Deleting a chat ──────────────────────────────────────────────────────
    const ids = await f.evaluate(() => [...document.querySelectorAll('.cl-chat-item')].map((e) => e.getAttribute('data-chat')));
    await f.click(`.cl-chat-item[data-chat="${ids[0]}"] [data-action="delete-chat"]`, { force: true });
    await f.click('.cl-dialog [data-action="confirm"]', { force: true });
    await until(async () => (await f.locator('.cl-chat-item').count()) === ids.length - 1, 5000);
    check('a deleted chat leaves the list and the disk', await f.locator('.cl-chat-item').count() === ids.length - 1 && !(await exists(`/home/user1/.local/share/claude/chats/${ids[0]}.json`)));

    check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
    failed++;
    console.log(`FAIL  ${e.message}`);
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
