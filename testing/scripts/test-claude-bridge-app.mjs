// The Claude app in bridge mode, end to end: the real bridge script on a free port, the OS in
// Chromium, and this test as the agent (running the script's commands the way an LLM would).
// Nothing reaches api.anthropic.com: any request there fails the test.
//   - the Bridge tab: download the script (the same bytes), the agent prompt, a bad line and a
//     wrong pairing code refused, the right line connects and is saved;
//   - the composer shows the bridge and whether an agent is listening, and no API cost;
//   - a message reaches `next` with the app's context; a read tool from `reply --tool` runs at
//     once and its result reaches the next `next` (new messages only); a write waits for Allow;
//     the final text renders as Markdown;
//   - Stop cancels the request, and a late reply is refused;
//   - with the bridge down, a message gets a notice that says how to start it (in a terminal);
//   - after a reload the app is still in bridge mode, with no key screen;
//   - Settings › Connection shows the bridge, and "Use an API key instead" goes back to the key screen.
// Screenshots: testing/screenshots/glass-ui/claude-bridge-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-claude-bridge-app.mjs
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SCRIPT = 'docs/public/mount/opt/apps/claude/claude-bridge.mjs';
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

// ── The agent's side: the bridge script ──────────────────────────────────────
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const PORT = await freePort();
const STATE = join(mkdtempSync(join(tmpdir(), 'wos-bridge-app-')), 'state.json');
const common = ['--port', String(PORT), '--state', STATE];
const run = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args, ...common], { encoding: 'utf8', input, timeout: 60000 });
// `next` waits for a message, so it runs alongside the browser.
const next = (timeout = 40) => new Promise((ok) => {
    const child = spawn(process.execPath, [SCRIPT, 'next', '--timeout', String(timeout), ...common]);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => ok({ code, out }));
});
// The bridge in the foreground, as the user runs it in a terminal (nothing starts it in the background).
let server = null;
const serve = async () => {
    const child = spawn(process.execPath, [SCRIPT, 'serve', ...common]);
    const s = { child, out: '', exited: new Promise((ok) => child.on('exit', (code) => ok(code))) };
    child.stdout.on('data', (d) => { s.out += d; });
    child.stderr.on('data', (d) => { s.out += d; });
    for (const end = Date.now() + 10000; Date.now() < end && !/#wcb_/.test(s.out); ) await sleep(50);
    server = s;
    return s;
};
const stopServe = async () => { if (server && server.child.exitCode === null) { server.child.kill('SIGINT'); await server.exited; } server = null; };
const requestId = (out) => (out.match(/━━━ Request (r\d+)/) || [])[1];

const browser = await chromium.launch();
try {
    const started = await serve();
    const pairing = (started.out.match(/http:\/\/127\.0\.0\.1:\d+#wcb_[\w-]+/) || [])[0];
    check('the bridge (run in the foreground) prints a pairing line', !!pairing, started.out.slice(0, 200));

    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
    const apiCalls = [];
    await context.route('https://api.anthropic.com/**', (route) => { apiCalls.push(route.request().url()); return route.abort(); });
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
        try { fs.unlinkSync('/home/user1/claude-test/bridge.txt'); } catch (_) { /* none */ }
    });
    const read = (p) => page.evaluate((p) => { try { return window.platform.host.getFS().readFileSync(p, 'utf8'); } catch (_) { return null; } }, p);
    const findFrame = (selector, timeout) => until(async () => {
        for (const fr of page.frames()) if (await fr.locator(selector).count().catch(() => 0)) return fr;
        return null;
    }, timeout);
    const shot = async (name) => { const el = (await page.$$('.window[data-name="ui.claude"]')).pop(); await el?.screenshot({ path: `${OUT}/claude-bridge-${name}.png` }); };

    await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
    let f = await findFrame('.claude [data-screen="setup"]');
    if (!f) throw new Error('the Claude window did not open on the key screen');

    // ── Pairing ──────────────────────────────────────────────────────────────
    await f.click('[data-mode="bridge"]', { force: true });
    f = await findFrame('.claude [data-screen="bridge-setup"]');
    check('the Bridge tab shows the bridge steps', !!f && await f.locator('[data-action="download-bridge"]').count() === 1);
    const prompt = await f.locator('.cl-copy:not([data-command]) code').textContent();
    check('it gives the agent prompt to copy', /node wos-proxy\.mjs claude next/.test(prompt || ''), prompt);
    const serverLine = await f.locator('.cl-copy[data-command="server-one-liner"] code').textContent();
    check('step 1: the one-liner that runs wos-proxy in a terminal (run.sh)', /^curl -fsSL \S+\/public\/run\.sh \| bash -s -- \S+ wos-proxy$/.test(serverLine || ''), serverLine);
    const oneLiner = await f.locator('.cl-copy[data-command="one-liner"] code').textContent();
    check('…and the one-liner that fetches and runs the script (run.sh)', /curl -fsSL \S+\/public\/run\.sh \| bash -s -- \S+ wos-proxy claude next/.test(oneLiner || ''), oneLiner);
    const [helper] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), f.click('[data-action="download-bridge"]', { force: true })]);
    check('the main download is wos-proxy.mjs, the same bytes as the shipped copy', helper.suggestedFilename() === 'wos-proxy.mjs' && readFileSync(await helper.path(), 'utf8') === readFileSync('docs/public/downloads/wos-proxy/wos-proxy.mjs', 'utf8'), helper.suggestedFilename());
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), f.click('[data-action="download-bridge-single"]', { force: true })]);
    const downloaded = readFileSync(await download.path(), 'utf8');
    check('the script downloads as claude-bridge.mjs, the same bytes as the shipped copy', download.suggestedFilename() === 'claude-bridge.mjs' && downloaded === readFileSync(SCRIPT, 'utf8'), download.suggestedFilename());
    await shot('setup-dark');

    await f.fill('input[name="bridge-line"]', 'https://example.com:7823#wcb_AAAAAAAAAAAAAAAAAAAAAAAA');
    await f.click('[data-action="connect-bridge"]', { force: true });
    const bad = await f.locator('.cl-error').textContent().catch(() => '');
    check('a line for another computer is refused', /this computer/.test(bad), bad);
    await f.fill('input[name="bridge-line"]', pairing.replace(/#wcb_.*/, `#wcb_${'Z'.repeat(24)}`));
    await f.click('[data-action="connect-bridge"]', { force: true });
    const wrong = await until(async () => { const t = await f.locator('.cl-error').textContent(); return /pairing code/i.test(t) && t; });
    check('a wrong pairing code is refused by the bridge', !!wrong, String(wrong));
    await f.fill('input[name="bridge-line"]', pairing);
    await f.click('[data-action="connect-bridge"]', { force: true });
    f = await findFrame('.claude .cl-empty');
    check('the right line connects and opens an empty chat', !!f);
    const saved = JSON.parse(await read('/home/user1/.local/share/claude/bridge.json') || '{}');
    const settings = JSON.parse(await read('/home/user1/.local/share/claude/settings.json') || '{}');
    check('the bridge and the choice are saved', saved.url === `http://127.0.0.1:${PORT}` && pairing.endsWith(saved.token) && settings.connection === 'bridge', JSON.stringify({ url: saved.url, connection: settings.connection }));
    const pill = () => f.locator('[data-control="bridge"]').textContent().catch(() => '');
    const noAgent = await until(async () => /No agent listening/.test(await pill()));
    check('the composer shows the bridge, with no agent listening yet, and no model or effort pills', !!noAgent && await f.locator('[data-control="model"]').count() === 0, await pill());

    // ── A turn through the agent ─────────────────────────────────────────────
    const send = async (message) => {
        await f.fill('[data-input="message"]', message);
        await f.press('[data-input="message"]', 'Enter');
    };
    const idle = () => until(() => f.evaluate(() => window.__claude && !window.__claude.state().running), 30000);
    const status = () => f.locator('[data-status="waiting"]').textContent().catch(() => '');

    let agentRun = next();
    const listening = await until(async () => /Agent listening/.test(await pill()), 12000);
    check('the pill sees the agent waiting on `next`', !!listening, await pill());
    await send('What is in my home folder?');
    let got = await agentRun;
    const r1 = requestId(got.out);
    check('the message reaches `next` with the app\'s context and the tools', got.code === 0 && !!r1 && /You're answering for the Claude app/.test(got.out) && /── user ──\nWhat is in my home folder\?/.test(got.out) && /list_directory\(path/.test(got.out), got.out.slice(0, 300));
    const working = await until(async () => /working on it/.test(await status()));
    check('the app says the agent is working on it', !!working, await status());
    await shot('waiting-dark');

    let rep = run(['reply', r1, 'Let me look.', '--tool', 'list_directory', '{"path":"/home/user1"}']);
    check('`reply` with a tool call is accepted', rep.status === 0, rep.stdout + rep.stderr);
    got = await next();
    const r2 = requestId(got.out);
    check('the read tool ran at once, and its result reaches the next `next`', !!r2 && /── result of list_directory/.test(got.out) && /Notes\.md/.test(got.out), got.out.slice(0, 400));
    check('…which shows only what is new in the chat', /messages 2–3 of 3/.test(got.out) && !/── user ──\nWhat is in my home folder\?/.test(got.out) && !/You're answering for the Claude app/.test(got.out));
    check('the tool card shows done', await f.locator('.cl-tool[data-status="done"]').count() >= 1);

    rep = run(['reply', r2, '--tool', 'write_file', JSON.stringify({ path: '/home/user1/claude-test/bridge.txt', content: 'from the bridge\n' })]);
    const approval = await until(async () => (await f.locator('[data-approval] [data-action="allow"]').count()) > 0);
    check('a write from the agent waits for Allow, and nothing is written yet', rep.status === 0 && !!approval && (await read('/home/user1/claude-test/bridge.txt')) === null);
    agentRun = next();
    await f.click('[data-approval] [data-action="allow"]', { force: true });
    got = await agentRun;
    const r3 = requestId(got.out);
    check('Allow writes the file, and the agent gets the result', (await read('/home/user1/claude-test/bridge.txt')) === 'from the bridge\n' && !!r3 && /── result of write_file/.test(got.out) && /Created \/home\/user1\/claude-test\/bridge\.txt/.test(got.out), got.out.slice(0, 300));
    rep = run(['reply', r3], 'Done. I wrote **bridge.txt** for you.');
    await idle();
    const last = await f.evaluate(() => { const a = [...document.querySelectorAll('.cl-assistant')].pop(); return { strong: a?.querySelector('.cl-md strong')?.textContent, usage: document.querySelector('[data-status="usage"]')?.textContent }; });
    check('a reply from stdin renders as Markdown', rep.status === 0 && last.strong === 'bridge.txt', JSON.stringify(last));
    check('the usage line says there is no API cost', /no API cost/.test(last.usage || ''), last.usage);
    await shot('chat-dark');

    // ── Stop ─────────────────────────────────────────────────────────────────
    await send('This one gets stopped.');
    got = await next();
    const r4 = requestId(got.out);
    await until(async () => /working on it/.test(await status()));
    await f.click('[data-action="stop"]', { force: true });
    await idle();
    check('Stop ends the turn and says so', await f.locator('[data-notice="stopped"]').count() >= 1);
    await sleep(300);
    rep = run(['reply', r4, 'Too late.']);
    check('a reply to a stopped message is refused', rep.status !== 0 && /stopped|cancel/i.test(rep.stdout + rep.stderr), (rep.stdout + rep.stderr).trim());

    // ── The bridge down ──────────────────────────────────────────────────────
    const stopped = run(['stop']);
    check('`stop` shuts the bridge down', stopped.status === 0 && (await Promise.race([server.exited, sleep(3000).then(() => 'running')])) === 0, stopped.stdout.trim());
    server = null;
    await sleep(300);
    await send('Anyone there?');
    await idle();
    const down = await f.evaluate(() => { const n = [...document.querySelectorAll('[data-notice="error"]')].pop(); return n?.textContent || ''; });
    check('with the bridge down, a message says how to start it', /Nothing answers at http:\/\/127\.0\.0\.1:\d+.*Start it in a terminal: node wos-proxy\.mjs/.test(down), down);
    const offline = await until(async () => /Bridge offline/.test(await pill()), 12000);
    check('the pill says the bridge is offline', !!offline, await pill());

    // ── After a reload ───────────────────────────────────────────────────────
    await serve();
    await page.reload();
    await boot();
    await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
    f = await findFrame('.claude [data-control="bridge"]', 20000);
    const after = f && await f.evaluate(() => window.__claude.state());
    check('after a reload the app is still in bridge mode, with no key screen', !!after && after.mode === 'bridge' && after.phase === 'ready', JSON.stringify(after));
    check('the chat is in the list', await f.locator('.cl-chat-item').count() >= 1);

    // ── Settings › Connection ────────────────────────────────────────────────
    await f.click('[data-action="settings"]', { force: true });
    await until(async () => (await f.locator('[data-connection="bridge"]').count()) > 0);
    const card = await f.locator('[data-connection="bridge"]').textContent();
    check('Settings shows the bridge connection, and no model settings', card.includes(`127.0.0.1:${PORT}`) && await f.locator('.cl-dialog [data-action="use-api"]').count() === 1, card);
    await shot('settings-dark');
    await f.click('.cl-dialog [data-action="use-api"]', { force: true });
    f = await findFrame('.claude [data-screen="setup"]');
    const back = JSON.parse(await read('/home/user1/.local/share/claude/settings.json') || '{}');
    check('"Use an API key instead" opens the key screen and saves the choice', !!f && back.connection === 'api', back.connection);

    check('nothing was sent to api.anthropic.com', apiCalls.length === 0, apiCalls.join(' '));
    check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
    failed++;
    console.log(`FAIL  ${e.stack || e}`);
} finally {
    await stopServe();
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
