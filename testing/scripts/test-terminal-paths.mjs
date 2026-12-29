// Full paths in the Terminal's file commands: cat, head, tail, cp, rm and edit work on a path
// that starts with / from any folder, and on a relative one as before. Everything is typed.
// Usage: BASE_URL=http://localhost:<port> node testing/scripts/test-terminal-paths.mjs
import { chromium } from 'playwright';

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
let failed = 0;
const say = (what, ok, more) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && more !== undefined ? `  ${JSON.stringify(more).slice(0, 600)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const t = Date.now(); for (;;) { const v = await Promise.resolve().then(f).catch(() => null); if (v || Date.now() - t > ms) return v; await sleep(80); } };

const browser = await chromium.launch(), page = await browser.newPage({ viewport: { width: 1280, height: 860 } }), errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`${BASE}/`);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
await page.evaluate(() => {
  const fs = window.platform.host.getFS();
  for (const d of ['/home/user1/paths', '/tmp/paths']) if (!fs.existsSync(d)) fs.mkdirSync(d);
  fs.writeFileSync('/home/user1/paths/a.txt', Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n'));
  fs.writeFileSync('/tmp/paths/near.txt', 'close by');
});
const text = (p) => page.evaluate((p) => { try { return String(window.platform.host.getFS().readFileSync(p, 'utf8')); } catch (_) { return null; } }, p);

await page.evaluate(() => window.platform.host.callCommand('ui.terminal'));
const term = await until(async () => { for (const f of page.frames()) if (await f.locator('#tab-bar').count().catch(() => 0)) return f; return null; }, 15000);
const lines = () => term.evaluate(() => { const s = window.__terminalApp.sessions[0], b = s.terminal.buffer.active, out = []; for (let i = 0; i <= b.baseY + b.cursorY; i++) out.push(b.getLine(i).translateToString(true).trimEnd()); return { busy: s.busy, out }; });
const atPrompt = () => until(async () => { const { busy, out } = await lines(); return !busy && out[out.length - 1].endsWith('$') && out; }, 20000);
await atPrompt(); await sleep(300);
await term.locator('.terminal-pane').first().click({ force: true });
/** Types a command and gives what it printed. */
const run = async (command) => {
  await page.keyboard.type(command, { delay: 4 });
  await until(async () => (await lines()).out.at(-1).endsWith(command));
  await page.keyboard.press('Enter'); await sleep(150);
  const all = await atPrompt() || (await lines()).out, from = all.findLastIndex((l) => l.endsWith(`$ ${command}`));
  return all.slice(from + 1).join('\n').replace(/\S+@\S+: \S+\$$/, '').trim();
};

const A = '/home/user1/paths/a.txt';
await run('cd /tmp/paths');
let out = await run(`cat ${A}`);
say('cat', /line 1\b/.test(out) && /line 12/.test(out), out);
out = await run('cat near.txt'); say('cat, a file in this folder', /close by/.test(out), out);
out = await run(`cat < ${A}`); say('cat with < and a full path', /line 12/.test(out), out);
out = await run('cat < near.txt'); say('cat with < in this folder', /close by/.test(out), out);
out = await run(`head ${A} 2`); say('head', /line 1\s+line 2$/.test(out), out);
out = await run(`tail ${A} 2`); say('tail', /^line 11\s+line 12$/.test(out), out);
await run(`cp ${A} /tmp/paths/b.txt`); say('cp', await until(async () => (await text('/tmp/paths/b.txt')) === await text(A)), await text('/tmp/paths/b.txt'));
await run('cp near.txt /home/user1/paths'); say('cp into a folder', await until(async () => (await text('/home/user1/paths/near.txt')) === 'close by'));
await run('cp near.txt far.txt'); say('cp in this folder', await until(async () => (await text('/tmp/paths/far.txt')) === 'close by'));
await run('rm /home/user1/paths/near.txt'); say('rm, and only that file', (await text('/home/user1/paths/near.txt')) === null && (await text('/tmp/paths/near.txt')) === 'close by');
await run('rm far.txt'); say('rm in this folder', (await text('/tmp/paths/far.txt')) === null);
out = await run('cat /nope/none.txt'); say('a missing file is said to be missing', /does not exist/.test(out), out);
out = await run('ls /tmp/paths'); say('the folder is as expected', /b\.txt/.test(out) && /near\.txt/.test(out) && !/far/.test(out), out);
await page.screenshot({ path: 'testing/screenshots/terminal-paths.png' });
await run(`edit ${A}`);
say('edit opens Notepad on it', await until(() => page.evaluate((p) => [...document.querySelectorAll('.window iframe')].some((f) => { try { const n = f.contentWindow.__notepad; return n && JSON.stringify(n.snapshot()).includes(p); } catch (_) { return false; } }), A), 15000));
say('no page errors', !errors.length, errors);
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
