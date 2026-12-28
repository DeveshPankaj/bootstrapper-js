// The Claude app's bridge script (docs/public/mount/opt/apps/claude/claude-bridge.mjs), on its own,
// without a browser. This test plays both sides: the app (HTTP, as main.js calls it) and the agent
// (the script's commands, as an LLM would run them).
//   - nothing runs in the background: `next` with no bridge running starts nothing, says how to start
//     it in a terminal (`serve`; wos-proxy itself with --wos-proxy) and gives the instructions;
//   - the bridge run in the foreground (as the user would) prints the pairing line and keeps its code;
//   - the pairing code is required, the Host is checked, CORS and Private Network Access preflights
//     are answered;
//   - a message reaches a waiting `next`, printed with the app's context, images saved to files;
//   - `reply` with text, with tool calls, and from stdin; the app's long-poll sees each change;
//   - a later turn of the same chat shows only the new messages, with tool results named;
//   - a message stopped in the app can't be answered; bad tool JSON is explained;
//   - `show`, `tools`, `status`, `stop`.
// Usage: node testing/scripts/test-claude-bridge.mjs [--wos-proxy]
//   --wos-proxy: the same checks through wos-proxy.mjs's `claude` commands (the helper for every app):
//   wos-proxy (run in the foreground) has the bridge under /claude with its one pairing code (wos_…).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';

const VIA_PROXY = process.argv.includes('--wos-proxy');
const SCRIPT = VIA_PROXY ? 'docs/public/downloads/wos-proxy/wos-proxy.mjs' : 'docs/public/mount/opt/apps/claude/claude-bridge.mjs';
const PRE = VIA_PROXY ? ['claude'] : [];
const PREFIX = VIA_PROXY ? '/claude' : '';
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const PORT = await freePort();
const DIR = mkdtempSync(join(tmpdir(), 'wos-bridge-test-'));
const STATE = join(DIR, 'state.json');
const common = ['--port', String(PORT), '--state', STATE];
const run = (args, input) => spawnSync(process.execPath, [SCRIPT, ...PRE, ...args, ...common], { encoding: 'utf8', input, timeout: 60000 });
const runAsync = (args) => new Promise((ok) => {
    const child = spawn(process.execPath, [SCRIPT, ...PRE, ...args, ...common]);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => ok({ code, out }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The bridge in the foreground, as the user runs it in a terminal: claude-bridge.mjs serve, or wos-proxy.
let server = null;
const startServer = async (cmd = 'serve') => {
    const child = spawn(process.execPath, [SCRIPT, ...(VIA_PROXY ? [] : [cmd]), ...common]);
    const s = { child, out: '', exited: new Promise((ok) => child.on('exit', (code) => ok(code))) };
    child.stdout.on('data', (d) => { s.out += d; });
    child.stderr.on('data', (d) => { s.out += d; });
    for (const end = Date.now() + 10000; Date.now() < end && !/127\.0\.0\.1:\d+#(wcb|wos)_/.test(s.out); ) await sleep(50);
    server = s;
    return s;
};
const stopServer = async () => { if (server && server.child.exitCode === null) { server.child.kill('SIGINT'); await server.exited; } server = null; };
const portUp = () => fetch(`http://127.0.0.1:${PORT}/`).then(() => true, () => false);

let token = '';
const base = `http://127.0.0.1:${PORT}${PREFIX}`;
const app = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = text; }
    return { status: res.status, data, headers: res.headers };
};
const rawRequest = (opts) => new Promise((ok) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, ...opts }, (res) => { res.resume(); res.on('end', () => ok({ status: res.statusCode, headers: res.headers })); });
    req.on('error', (e) => ok({ status: 0, error: e.message }));
    req.end();
});

const TOOLS = [
    { name: 'list_directory', kind: 'read', description: 'List a folder.', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Folder.' } }, required: ['path'] } },
    { name: 'read_file', kind: 'read', description: 'Read a file.', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'File.' }, start_line: { type: 'integer', description: 'First line.' } }, required: ['path'] } },
    { name: 'write_file', kind: 'change', description: 'Write a file.', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const chat1 = [
    { role: 'user', content: [{ type: 'text', text: '<file path="/home/user1/pic.png"> (image)' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: 'What is in my notes?' }] },
];

try {
    // ── Help, and `next` with nothing running ────────────────────────────────
    const help = run(['help']);
    check('help explains next and reply', help.status === 0 && /next/.test(help.stdout) && /reply ID/.test(help.stdout));
    check('…and nothing in it runs in the background', /Nothing here runs in the background/.test(help.stdout) && !/ start /.test(help.stdout), help.stdout);
    const first = run(['next', '--timeout', '2']);
    const how = VIA_PROXY ? new RegExp(`wos-proxy\\.mjs --port ${PORT}( |$)`, 'm') : new RegExp(`claude-bridge\\.mjs serve --port ${PORT}`);
    check('`next` with nothing running starts nothing (exit 3, the port stays free)', first.status === 3 && !(await portUp()), `exit ${first.status}`);
    check('…says how to start it in a terminal and gives the agent instructions', /isn't running/.test(first.stdout) && how.test(first.stdout) && /Ctrl\+C/.test(first.stdout) && /The loop:/.test(first.stdout) && /still isn't running/.test(first.stdout), first.stdout.slice(0, 600));
    await startServer();
    const m = server.out.match(/http:\/\/127\.0\.0\.1:(\d+)#((?:wcb|wos)_[\w-]+)/);
    token = m ? m[2] : '';
    check('the bridge run in the foreground prints the pairing line', !!m && Number(m[1]) === PORT, server.out.slice(0, 300));
    const idle = run(['next', '--timeout', '2']);
    check('`next` waits, and says so when nothing came (exit 3)', idle.status === 3 && /No message in 2 s/.test(idle.stdout), `exit ${idle.status} ${idle.stdout.slice(0, 200)}`);
    const st = JSON.parse(readFileSync(STATE, 'utf8'));
    check('the state file holds the port and code, readable by the user only', st.token === token && st.port === PORT && (statSync(STATE).mode & 0o077) === 0, (statSync(STATE).mode & 0o777).toString(8));
    const status1 = run(['status']);
    check('`status`: running, no agent waiting now, the pairing line', status1.status === 0 && /Running on port/.test(status1.stdout) && status1.stdout.includes(token));

    // ── The app's side: pairing code, Host, CORS ─────────────────────────────
    check('the root page answers without the code, and gives nothing away', (await fetch(base + '/').then((r) => r.text())).startsWith('WOS Claude bridge'));
    const noAuth = await fetch(base + '/v1/status');
    check('without the pairing code: 401', noAuth.status === 401);
    const wrongAuth = await fetch(base + '/v1/status', { headers: { authorization: 'Bearer wcb_wrong_wrong_wrong_wrong_wrong' } });
    check('with a wrong code: 401', wrongAuth.status === 401);
    const rebind = await rawRequest({ path: `${PREFIX}/`, headers: { host: `evil.example:${PORT}` } });
    check('a request for another host name is refused (DNS rebinding)', rebind.status === 421, rebind.status);
    const pre = await rawRequest({ method: 'OPTIONS', path: `${PREFIX}/v1/requests`, headers: { host: `127.0.0.1:${PORT}`, origin: 'https://example.github.io', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type', 'access-control-request-private-network': 'true' } });
    check('the CORS preflight allows the app\'s origin, its headers and private network access', pre.status === 204 && pre.headers['access-control-allow-origin'] === 'https://example.github.io' && /authorization/.test(pre.headers['access-control-allow-headers']) && pre.headers['access-control-allow-private-network'] === 'true', JSON.stringify(pre.headers));
    const s1 = await app('GET', '/v1/status');
    check('`/v1/status` with the code', s1.status === 200 && s1.data.name === 'wos-claude-bridge' && s1.data.protocol === 1, JSON.stringify(s1.data));
    const bad = await app('POST', '/v1/requests', { chat: { id: 'c1' }, messages: [] });
    check('a malformed request is refused with a reason', bad.status === 400 && /messages/.test(bad.data.error));

    // ── A message reaches a waiting agent ────────────────────────────────────
    const waiting = runAsync(['next', '--timeout', '20']);
    await sleep(700);
    const s2 = await app('GET', '/v1/status');
    check('the app can see an agent is listening', s2.data.agentListening === true);
    const r1 = await app('POST', '/v1/requests', { chat: { id: 'chat-1', title: 'My notes' }, system: 'You are answering for the Claude app. Home is /home/user1.', tools: TOOLS, messages: chat1 });
    check('the app\'s message gets an id', r1.status === 201 && r1.data.id === 'r1', JSON.stringify(r1.data));
    const got1 = await waiting;
    check('the waiting `next` prints it at once, with the chat title', got1.code === 0 && /Request r1 from the Claude app · chat "My notes"/.test(got1.out), got1.out.slice(0, 200));
    check('the first turn of a chat includes the app\'s context and the user\'s words', /context from the app/.test(got1.out) && /Home is \/home\/user1/.test(got1.out) && /What is in my notes\?/.test(got1.out));
    const img = got1.out.match(/\[image: (\S+) /);
    check('an image is saved to a file the agent can open', !!img && existsSync(img[1]) && readFileSync(img[1]).subarray(1, 4).toString() === 'PNG', img && img[1]);
    check('it lists the tools with their inputs and shows how to reply', /Tools: list_directory\(path\), read_file\(path, start_line\?\), write_file\(path, content\)/.test(got1.out) && /reply r1 <<'EOF'/.test(got1.out));
    const st1 = await app('GET', '/v1/requests/r1');
    check('the app sees it was picked up', st1.data.status === 'claimed');

    // ── A reply with a tool call; the app's long-poll wakes ──────────────────
    const poll = app('GET', '/v1/requests/r1?status=claimed&wait=20');
    await sleep(200);
    const rep1 = run(['reply', 'r1', 'Let me read them.', '--tool', 'read_file', '{"path":"~/Notes.md"}']);
    check('`reply` with text and a tool call', rep1.status === 0 && /will run read_file/.test(rep1.stdout), rep1.stdout + rep1.stderr);
    const done1 = await poll;
    check('the app\'s long-poll returns the reply as soon as it is sent', done1.data.status === 'done' && done1.data.reply.text === 'Let me read them.' && done1.data.reply.tool_calls[0].name === 'read_file' && done1.data.reply.tool_calls[0].input.path === '~/Notes.md', JSON.stringify(done1.data));
    const again = run(['reply', 'r1', 'twice']);
    check('a request can be answered once only', again.status === 1 && /already answered/.test(again.stderr));

    // ── The next turn shows only what's new ──────────────────────────────────
    const chat2 = [...chat1,
        { role: 'assistant', content: [{ type: 'text', text: 'Let me read them.' }, { type: 'tool_use', id: 'toolu_b1', name: 'read_file', input: { path: '~/Notes.md' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b1', content: '/home/user1/Notes.md (2 lines, 17 B):\n# Notes\nline two' }] },
    ];
    await app('POST', '/v1/requests', { chat: { id: 'chat-1', title: 'My notes' }, system: 'You are answering for the Claude app. Home is /home/user1.', tools: TOOLS, messages: chat2 });
    const got2 = run(['next', '--timeout', '5']);
    check('a later turn shows only the new messages', /messages 2–3 of 3/.test(got2.stdout) && !/context from the app/.test(got2.stdout) && !/What is in my notes/.test(got2.stdout), got2.stdout.slice(0, 300));
    check('the tool call and its result are labelled by tool', /assistant called read_file \{"path":"~\/Notes.md"\} \(toolu_b1\)/.test(got2.stdout) && /result of read_file \(toolu_b1\) ──\n\/home\/user1\/Notes.md \(2 lines/.test(got2.stdout), got2.stdout);
    const rep2 = run(['reply', 'r2'], 'Your notes have a heading, **Notes**, and one line.\n');
    check('`reply` reads Markdown from stdin (a heredoc)', rep2.status === 0 && /shows your reply/.test(rep2.stdout), rep2.stderr);
    const done2 = await app('GET', '/v1/requests/r2');
    check('…and the app gets that text', done2.data.status === 'done' && done2.data.reply.text === 'Your notes have a heading, **Notes**, and one line.' && done2.data.reply.tool_calls.length === 0, JSON.stringify(done2.data));

    // ── show, tools ──────────────────────────────────────────────────────────
    const show = run(['show', 'r2']);
    check('`show` prints the whole chat again', /context from the app/.test(show.stdout) && /What is in my notes/.test(show.stdout) && /\(status: done\)/.test(show.stdout));
    const tools = run(['tools']);
    check('`tools` explains each tool, and which ones ask the user', /write_file {2}\[asks the user first\]/.test(tools.stdout) && /- start_line \(optional\): integer/.test(tools.stdout), tools.stdout.slice(0, 200));

    // ── Stopped in the app; mistakes ─────────────────────────────────────────
    const r3 = await app('POST', '/v1/requests', { chat: { id: 'chat-2', title: 'Other' }, tools: TOOLS, messages: [{ role: 'user', content: 'hello' }] });
    const del = await app('DELETE', `/v1/requests/${r3.data.id}`);
    const late = run(['reply', r3.data.id, 'hi']);
    check('a message stopped in the app can\'t be answered, and the agent is told why', del.data.status === 'cancelled' && late.status === 1 && /stopped this request/.test(late.stderr), late.stderr);
    check('…and isn\'t handed out by `next`', /No message/.test(run(['next', '--timeout', '1']).stdout));
    const r4 = await app('POST', '/v1/requests', { chat: { id: 'chat-2', title: 'Other' }, tools: TOOLS, messages: [{ role: 'user', content: 'hello again' }] });
    run(['next', '--timeout', '5']);
    const badJson = run(['reply', r4.data.id, '--tool', 'read_file', '{path: ~/x}']);
    check('bad tool JSON is explained, with an example', badJson.status === 1 && /isn't valid JSON/.test(badJson.stderr) && /single quotes/.test(badJson.stderr));
    const empty = run(['reply', r4.data.id, '   ']);
    check('an empty reply is refused', empty.status === 1 && /empty/.test(empty.stderr));
    const missing = run(['reply', 'r999', 'hi']);
    check('an unknown request id is explained', missing.status === 1 && /no request r999/.test(missing.stderr));
    const jsonReply = run(['reply', r4.data.id, '--json', JSON.stringify({ text: 'Done.', tool_calls: [{ name: 'list_directory', input: { path: '~' } }] })]);
    const done4 = await app('GET', `/v1/requests/${r4.data.id}`);
    check('`reply --json` sends text and tool calls as given', jsonReply.status === 0 && done4.data.reply.tool_calls[0].name === 'list_directory', jsonReply.stderr);

    // ── stop; a restart keeps the pairing code ───────────────────────────────
    const stop = run(['stop']);
    await sleep(300);
    if (VIA_PROXY) {
        check('`stop` leaves wos-proxy running for the other apps (Ctrl-C in its terminal stops it)', /keeps running for the other apps/.test(stop.stdout) && await portUp(), stop.stdout);
        await stopServer();
    } else {
        check('`stop` stops the bridge (its terminal\'s process ends)', /Stopped/.test(stop.stdout) && (await Promise.race([server.exited, sleep(3000).then(() => 'running')])) === 0, stop.stdout);
        server = null;
    }
    const down = run(['status']);
    check('`status` then says it isn\'t running and how to start it (exit 3)', down.status === 3 && /Not running/.test(down.stdout) && how.test(down.stdout), down.stdout);
    await startServer('start');
    check(`starting it again${VIA_PROXY ? '' : ' (`start` is `serve` now, in the foreground)'} keeps the same pairing code, so the app stays paired`, server.out.includes(token) && server.child.exitCode === null, server.out.slice(0, 300));
    await stopServer();
} catch (e) {
    failed++;
    console.log(`FAIL  ${e.stack || e.message}`);
    await stopServer();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
