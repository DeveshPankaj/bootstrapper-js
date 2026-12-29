// Sends several changes to browser-agent tools in the same instant and prints what came of them, for
// each way of asking. What to look for: every edit is made, in the order sent.
// Usage: BASE_URL=http://localhost:8097 node testing/scripts/debug-webmcp-together.mjs [part of a case's name]
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const browser = await chromium.launch({ args: ['--enable-features=WebMCP'] });
const page = await browser.newPage();
await page.goto(BASE); await page.waitForSelector('.vfs-desktop-icon');
await page.waitForFunction(async () => (await document.modelContext?.getTools?.())?.some((t) => t.name === 'edit_file'), null, { timeout: 30000 });

// calls: [tool, input] pairs, all sent in one go. Answers every question with `answer`.
const together = (ask, calls, answer = 'allow') => page.evaluate(async ({ ask, calls, answer }) => {
    const host = window.platform.host, fs = host.getFS();
    host.callCommand('webmcp.configure', { ask, changesAllowed: false });
    fs.writeFileSync('/home/user1/list.txt', 'one\ntwo\nthree\n');
    const tools = await document.modelContext.getTools(), run = async (name, input) => {
        const tool = tools.find((t) => t.name === name);
        let out; try { out = await document.modelContext.executeTool(tool, JSON.stringify(input)); } catch (e) { if (!/object/i.test(String(e))) return String(e); out = await document.modelContext.executeTool(tool, input); }
        return typeof out === 'string' ? JSON.parse(out) : out;
    };
    let questions = 0;
    const clicker = setInterval(() => { const b = document.querySelector('.wos-agent-ask [data-action="allow"]'); if (b && !b.dataset.seen) { b.dataset.seen = 1; questions++; setTimeout(() => document.querySelector(`.wos-agent-ask [data-action="${answer}"]`)?.click(), 700); } }, 50);
    const results = await Promise.all(calls.map(([name, input]) => run(name, input)));
    clearInterval(clicker);
    const text = fs.existsSync('/home/user1/list.txt') ? fs.readFileSync('/home/user1/list.txt', 'utf8') : null;
    for (const p of ['/home/user1/box/list.txt', '/home/user1/list.txt']) if (fs.existsSync(p)) fs.unlinkSync(p);
    if (fs.existsSync('/home/user1/box')) fs.rmdirSync('/home/user1/box');
    return { questions, results: results.map((r) => (r.error ? `ERROR ${r.error}` : JSON.stringify(r))), text };
}, { ask, calls, answer });

const edit = (old_text, new_text) => ['edit_file', { path: '~/list.txt', old_text, new_text }];
const cases = {
    'three edits to one file': [edit('one', '1'), edit('two', '2'), edit('three', '3')],
    'a folder, then a move into it, then an edit there': [['make_directory', { path: '~/box' }], ['move_path', { from: '~/list.txt', to: '~/box/list.txt' }], ['edit_file', { path: '~/box/list.txt', old_text: 'one', new_text: '1' }]],
    'delete a file, then write it again': [['delete_path', { path: '~/list.txt' }], ['write_file', { path: '~/list.txt', content: 'new\n' }]],
    'delete a file, then replace it': [['delete_path', { path: '~/list.txt' }], ['write_file', { path: '~/list.txt', content: 'new\n', mode: 'replace' }]],
};
const only = process.argv[2] ? new RegExp(process.argv[2]) : /./;
for (const [title, calls] of Object.entries(cases).filter(([t]) => only.test(t))) for (const ask of ['changes', 'deletes', 'never'])
    console.log(`\n${title}  [ask: ${ask}]`, JSON.stringify(await together(ask, calls), null, 1).replace(/\n\s*/g, ' '));
await browser.close();
