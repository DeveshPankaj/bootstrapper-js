// The Web file manager example (examples/web_files.py) on a real board, over Wi-Fi only:
//   node testing/scripts/test-web-files-board.mjs http://<ip>/#<key>
// The board must be running the current example (from main.py or Run on board). It checks the
// HTTP API (key, header, upload, download, delete), WebREPL (login, a wrong password), that the
// file API answers while a program runs (background serving), that Ctrl-C over WebREPL stops the
// program, and that Run's way of starting a file (exec at the prompt) works again without a restart.
// It writes only /wb_web_test.py and /wb_web_dir/, and deletes them again.
import { openWebRepl } from './lib/webrepl-client.mjs';

const url = new URL(process.argv[2] || '');
const KEY = decodeURIComponent(url.hash.slice(1));
const BASE = `${url.protocol}//${url.host}`;
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  — ${String(detail).slice(0, 400)}`}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (method, path, { body, key = KEY, wb = true } = {}) => fetch(BASE + path, { method, body, headers: { ...(wb ? { 'X-WB': '1' } : {}), 'X-Key': key } });

const ours = (f) => f.path === '/wb_web_test.py' || f.path.startsWith('/wb_web_dir');
let info = await (await api('GET', '/api/files')).json();
// Leftovers of an interrupted run go first.
for (const p of ['/wb_web_test.py', '/wb_web_dir/note.txt', '/wb_web_dir']) if (info.files && info.files.some((f) => f.path === p)) await api('DELETE', `/api/file?path=${p}`);
info = await (await api('GET', '/api/files')).json();
check('the board runs the current example (repl in /api/files)', info.repl > 0, JSON.stringify(info));
console.log(`      ${info.chip}, ${info.files.length} files, ${Math.round(info.free / 1024)} KB free`);
check('a wrong key is refused', (await api('GET', '/api/files', { key: 'nope' })).status === 403);
check('no X-WB header is refused', (await api('GET', '/api/files', { wb: false })).status === 403);
check('a path with .. is refused', (await api('PUT', '/api/file?path=/../x.py', { body: 'x' })).status === 400);

const prog = 'import time\nn = 0\ntry:\n    while True:\n        print("tick", n)\n        n += 1\n        time.sleep(0.2)\nfinally:\n    print("tidied up")\n';
check('upload into a new folder', (await api('PUT', '/api/file?path=/wb_web_dir/note.txt', { body: 'über wifi' })).status === 200);
check('download gives the same bytes back', (await (await api('GET', '/api/file?path=/wb_web_dir/note.txt')).text()) === 'über wifi');
check('upload a program', (await api('PUT', '/api/file?path=/wb_web_test.py', { body: prog })).status === 200);

let bad = null;
try { const r = await openWebRepl(url.hostname, info.repl, "wrong"); await r.close(); } catch (e) { bad = e.message; }
check('WebREPL refuses a wrong password', /refused/.test(bad || ''), bad);
await sleep(500);

const repl = await openWebRepl(url.hostname, info.repl, KEY);
check('WebREPL logs in with the key', /WebREPL connected/.test(repl.text));
try {
  repl.send('\x03');
  await repl.waitFor(/>>> $/);
  repl.send('print(6 * 7)\r');
  await repl.waitFor(/\r\n42\r\n>>> $/);
  check('the REPL answers', true);
  // Run, the page's way: exec at the prompt as __main__.
  let mark = repl.text.length;
  repl.send('exec(open("/wb_web_test.py").read(), {"__name__": "__main__"})\r');
  await repl.waitFor(/tick 3/, 8000, mark);
  check('Run starts the file and its output streams', true);
  const during = await api('GET', '/api/files');
  const listed = during.status === 200 && (await during.json()).files.some((f) => f.path === '/wb_web_test.py');
  check('the file API answers while the program runs (served while it sleeps)', listed);
  repl.send('\x03');
  const stopped = await repl.waitFor(/KeyboardInterrupt[\s\S]*>>> $/, 8000, mark).then(() => true, () => false);
  check('Ctrl-C over WebREPL stops it, and its finally block runs', stopped && /tidied up/.test(repl.text.slice(mark)), repl.text.slice(-300));
  // Run again: no restart in between, the file API still there.
  mark = repl.text.length;
  repl.send('exec(open("/wb_web_test.py").read(), {"__name__": "__main__"})\r');
  await repl.waitFor(/tick 1/, 8000, mark);
  repl.send('\x03');
  await repl.waitFor(/KeyboardInterrupt[\s\S]*>>> $/, 8000, mark);
  check('Run again starts it afresh (tick 0 again) without a restart', /tick 0\r\ntick 1/.test(repl.text.slice(mark)));
} catch (e) {
  check('WebREPL session', false, e.message);
} finally {
  await repl.close();
}
await sleep(300);
check('delete the test files', (await api('DELETE', '/api/file?path=/wb_web_test.py')).status === 200
  && (await api('DELETE', '/api/file?path=/wb_web_dir/note.txt')).status === 200
  && (await api('DELETE', '/api/file?path=/wb_web_dir')).status === 200);
const after = await (await api('GET', '/api/files')).json();
check("the board's files are as they were", JSON.stringify(after.files) === JSON.stringify(info.files) && !after.files.some(ours), JSON.stringify(after.files));
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
