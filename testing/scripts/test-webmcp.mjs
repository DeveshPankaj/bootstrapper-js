// WebMCP (src/system/webmcp.ts) through Chromium's real document.modelContext: the tools on offer,
// reading, opening, the approval question, what's refused, Settings › Browser Agents, tools of
// apps, and a browser without WebMCP. Parts run at the same time, each in a browser of its own.
//
// Usage: BASE_URL=http://localhost:<port> node testing/scripts/test-webmcp.mjs [part …]
// Parts: basics changes settings apps off. Screenshots: testing/screenshots/webmcp-*.png
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, ''), OUT = 'testing/screenshots';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 20000) => { const t = Date.now(); for (;;) { const v = await Promise.resolve().then(f).catch(() => null); if (v) return v; if (Date.now() - t > ms) return v; await sleep(120); } };
let failed = 0;

async function boot(part, { flag = true } = {}) {
  const browser = await chromium.launch({ args: flag ? ['--enable-features=WebMCP'] : [] });
  const page = await (await browser.newContext({ viewport: { width: 1360, height: 860 }, timezoneId: 'Asia/Kolkata' })).newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (/\[webmcp\]/.test(m.text())) errors.push(m.text()); });
  // executeTool takes the input as JSON text in older Chromium versions (153 here), as an object later.
  await page.addInitScript(() => { window.__exec = async (tool, input, options) => { const send = (v) => document.modelContext.executeTool(tool, v, options); try { return await send(input); } catch (e) { if (/^Failed to parse input/.test(e.message)) return send(JSON.stringify(input)); throw e; } }; });
  await page.goto(BASE + '/');
  const say = (what, ok, more) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${part}: ${what}${!ok && more !== undefined ? `  ${JSON.stringify(more)?.slice(0, 900)}` : ''}`); };
  const ready = async () => { await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 }); await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 }); };
  const names = () => page.evaluate(async () => (await document.modelContext.getTools()).map((t) => t.name));
  // As an agent calls: through the browser, by name. The result comes back as the page's JSON.
  const call = (name, input = {}) => page.evaluate(async ([name, input]) => {
    const tool = (await document.modelContext.getTools()).find((t) => t.name === name);
    if (!tool) return { missing: name };
    const r = await window.__exec(tool, input);
    return typeof r === 'string' ? JSON.parse(r) : r;
  }, [name, input]);
  const ask = page.locator('.wos-agent-ask');
  // Waits for that question to go, not for none to be open: the next one may follow at once.
  const answer = async (action) => { await ask.waitFor({ timeout: 10000 }); const it = await ask.elementHandle(); await sleep(500); await ask.locator(`[data-action="${action}"]`).click(); await until(() => it.evaluate((e) => !e.isConnected)); };
  const text = (p) => page.evaluate((p) => { try { return String(window.platform.host.getFS().readFileSync(p, 'utf8')); } catch (_) { return null; } }, p);
  const put = (p, t) => page.evaluate(([p, t]) => { const fs = window.platform.host.getFS(); let c = ''; for (const s of p.split('/').slice(1, -1)) { c += `/${s}`; if (!fs.existsSync(c)) fs.mkdirSync(c); } fs.writeFileSync(p, t); }, [p, t]);
  const frameWith = (sel) => until(async () => { for (const f of page.frames()) if (await f.locator(sel).count().catch(() => 0)) return f; return null; });
  return { browser, page, errors, say, ready, names, call, ask, answer, text, put, frameWith };
}

const parts = {
  async basics() {
    const t = await boot('basics'), { page, say, call } = t;
    // An agent that comes at once waits for the desktop inside its first call.
    await until(async () => (await t.names()).includes('get_desktop'), 60000);
    const first = await call('get_desktop');
    say('a call made during startup waits and works', Array.isArray(first.windows) && first.folders?.home === '/home/user1', first);
    await t.ready();
    const tools = await page.evaluate(async () => (await document.modelContext.getTools()).map((t) => ({ name: t.name, title: t.title, description: t.description, schema: typeof t.inputSchema === 'string' ? JSON.parse(t.inputSchema) : t.inputSchema, annotations: t.annotations })));
    say('18 tools of the OS and App Manager\'s 2', tools.length === 20 && tools.some((x) => x.name === 'pkg_manager_install_app'), tools.map((x) => x.name));
    say('each with a description and a schema', tools.every((x) => x.description && x.schema?.type === 'object'), tools.find((x) => !x.schema));
    const hint = (n) => tools.find((x) => x.name === n)?.annotations || {};
    say('the hints say what reads, what is untrusted, what is final', hint('read_file').readOnlyHint === true && hint('read_file').untrustedContentHint === true && !hint('write_file').readOnlyHint && hint('delete_path').consequentialHint !== false, [hint('read_file'), hint('delete_path')]);

    const apps = await call('list_apps');
    say('lists the apps as the launcher does', apps.apps?.some((a) => a.command === 'ui.terminal') && apps.apps.some((a) => a.command === 'ui.notepad') && !apps.apps.some((a) => /^(process|systemd|webmcp|pkg)\./.test(a.command)), apps);
    const wanted = { 'text editor': 'ui.notepad', 'write a note': 'ui.notepad', 'command line': 'ui.terminal', 'file manager': 'explorer', 'web browser': 'ui.iframe' }, got = {};
    for (const query of Object.keys(wanted)) got[query] = (await call('list_apps', { query })).apps[0]?.command;
    say('finds an app by what it is for', JSON.stringify(got) === JSON.stringify(wanted), got);
    say('and says where to look when none fits', /pkg_manager_find_apps/.test((await call('list_apps', { query: 'spreadsheet' })).note), await call('list_apps', { query: 'spreadsheet' }));
    const opened = await call('open_app', { command: 'ui.settings' });
    say('opens an app and gives its window', opened.opened === 'Settings' && Number.isInteger(opened.window), opened);
    const desktop = await call('get_desktop');
    say('the desktop shows it as the active window', desktop.windows.some((w) => w.window === opened.window && w.active && w.title === 'Settings'), desktop);
    const shown = await until(async () => { const r = await call('read_window', { window: opened.window }); return /Wallpaper/.test(r.text) && r; });
    say('reads what the window shows, without icon names', !!shown && !/chevron_|material/i.test(shown.text), shown);
    await t.put('/home/user1/hello.md', '# Hello\n\nline two\n');
    const file = await call('open_path', { path: '~/hello.md' });
    say('opens a file in its viewer', Number.isInteger(file.window) && !file.error, file);
    say('minimizes, restores and closes a window', await (async () => {
      const state = async () => (await call('get_desktop')).windows.find((w) => w.window === file.window);
      await call('manage_window', { window: file.window, action: 'minimize' }); const a = await state();
      const hidden = await call('read_window', { window: file.window });
      await call('manage_window', { window: file.window, action: 'focus' }); const b = await state();
      await call('manage_window', { window: file.window, action: 'maximize' });
      const wide = await page.evaluate((pid) => document.querySelector(`.window[data-pid="${pid}"]`).getBoundingClientRect().width, file.window);
      await call('manage_window', { window: file.window, action: 'close' });
      return a.minimized && /minimized/.test(hidden.error) && b.active && !b.minimized && wide > 1300 && !(await state());
    })());
    say('finds files by name and text', JSON.stringify((await call('search_files', { query: 'line TWO' })).matches) === '["/home/user1/hello.md:3: line two"]', await call('search_files', { query: 'line TWO' }));
    const list = await call('list_directory', { path: '~' });
    say('lists a folder without its hidden files', list.entries?.some((e) => e.name === 'hello.md') && !list.entries.some((e) => e.name.startsWith('.')), list);

    const clock = await page.evaluate(() => { const d = new Date(), two = (n) => String(n).padStart(2, '0'); return [`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, d.getHours() * 60 + d.getMinutes()]; });
    const [day, time] = list.entries.find((e) => e.name === 'hello.md').changed.split(' '), [h, m] = time.split(':').map(Number);
    say('with times by the user\'s clock', day === clock[0] && Math.abs(h * 60 + m - clock[1]) <= 2, [day, time, clock]);

    // What an agent may not do.
    await t.put('/home/user1/.config/app/token.json', '{"token":"s3cret"}');
    say('refuses hidden files', /hidden/.test((await call('read_file', { path: '~/.config/app/token.json' })).error));
    say('refuses system files', /system/.test((await call('write_file', { path: '/etc/webmcp.json', content: '{}', mode: 'replace' })).error) && !(await t.ask.count()));
    say('refuses input that doesn\'t fit the schema', await page.evaluate(async () => { const tool = (await document.modelContext.getTools()).find((x) => x.name === 'read_file'); try { const r = await window.__exec(tool, { path: 5 }); return /must be text/.test(typeof r === 'string' ? r : JSON.stringify(r)); } catch (_) { return true; } }));
    say('opens no command that isn\'t an app', /No app/.test((await call('open_app', { command: 'process.sigkill' })).error));
    say('changes light and dark', (await call('set_appearance', { mode: 'light' })).appearance === 'light' && await page.evaluate(() => document.documentElement.dataset.appearance) === 'light');
    say('opens a Settings page by name', (await call('open_settings', { page: '04-wallpapers' })).opened === 'Settings: 04-wallpapers' && /pages: .*16-browser-agents/.test((await call('open_settings', { page: 'nope' })).error));

    // Other pages: a sandboxed page has no tools to see, and a cross-origin frame gets none.
    await t.put('/home/user1/page.html', '<title>p</title><body><p id="r">?</p><script>(async()=>{let s;try{s=String((await document.modelContext.getTools()).length)}catch(e){s="none: "+e.name}document.getElementById("r").textContent="sees "+s})()</script>');
    const html = await call('open_path', { path: '~/page.html' });
    const frame = await t.frameWith('#r');
    say('a sandboxed page sees none of the tools', await until(async () => /sees (0|none)/.test(await frame.locator('#r').textContent())), await frame?.locator('#r').textContent());
    say('and its text can\'t be read, which the result says', /separate page/.test((await call('read_window', { window: html.window })).note || ''), await call('read_window', { window: html.window }));
    say('no page errors', !t.errors.length, t.errors);
    await t.browser.close();
  },

  async changes() {
    const t = await boot('changes'), { page, say, call, ask } = t;
    await t.ready();
    await call('set_appearance', { mode: 'dark' });
    let p = call('write_file', { path: '~/plans/todo.md', content: '# Todo\n\n- milk\n- <img src=x onerror=alert(1)>\n' });
    await ask.waitFor();
    say('a new file waits for the user', (await t.text('/home/user1/plans/todo.md')) === null);
    say('the question names it and shows the lines as text', /Create ~\/plans\/todo\.md/.test(await ask.innerText()) && /<img src=x/.test(await ask.innerText()) && !(await ask.locator('img').count()), await ask.innerText());
    await sleep(250); await page.screenshot({ path: `${OUT}/webmcp-ask-dark.png` });
    await t.answer('deny');
    say('"Don\'t allow" writes nothing and tells the agent', /said no/.test((await p).error) && (await t.text('/home/user1/plans/todo.md')) === null);
    p = call('write_file', { path: '~/plans/todo.md', content: '# Todo\n\n- milk\n- eggs\n' }); await t.answer('allow');
    say('"Allow" writes it, with its folder', (await p).created === '/home/user1/plans/todo.md' && (await t.text('/home/user1/plans/todo.md')) === '# Todo\n\n- milk\n- eggs\n');
    p = call('edit_file', { path: '~/plans/todo.md', old_text: '- eggs', new_text: '- bread' }); await ask.waitFor();
    say('an edit shows both lines', (await ask.locator('.aa-line.del').innerText()).includes('eggs') && (await ask.locator('.aa-line.add').innerText()).includes('bread'));
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light')); await sleep(300); await page.screenshot({ path: `${OUT}/webmcp-ask-light.png` });
    await sleep(500); await page.keyboard.press('Escape');
    say('Escape says no', /said no/.test((await p).error) && (await t.text('/home/user1/plans/todo.md')).includes('eggs'));

    // A key or a click meant for something else, just as the question appears.
    p = call('delete_path', { path: '~/plans' });
    await ask.waitFor(); await ask.locator('[data-action="allow"]').click({ force: true, noWaitAfter: true });
    say('a click in the first moment isn\'t an answer', (await ask.count()) === 1 && (await t.text('/home/user1/plans/todo.md')) !== null);
    say('deleting says how much, and can\'t be allowed for later ones', /1 file/.test(await ask.innerText()) && !(await ask.locator('[data-action="session"]').count()), await ask.innerText());
    await t.answer('deny'); await p;

    // Two at once are asked one after the other.
    const a = call('make_directory', { path: '~/one' }), b = call('make_directory', { path: '~/two' });
    await ask.waitFor(); say('two calls give one question at a time', (await ask.count()) === 1 && /~\/one/.test(await ask.innerText()));
    await t.answer('session');
    say('"until reload" lets the next change through', (await a).created && (await b).created && !(await ask.count()), [await a, await b]);
    const c = call('delete_path', { path: '~/one' });
    say('but deleting still asks', await until(() => ask.count())); await t.answer('allow'); await c;
    const w = call('open_web_page', { url: 'https://example.com/?q=my+notes' });
    say('and so does a web address, shown whole', await until(async () => /example\.com\/\?q=my\+notes/.test(await ask.innerText()))); await t.answer('deny'); await w;

    await page.evaluate(() => window.platform.host.callCommand('webmcp.configure', { changesAllowed: false }));

    // Several changes sent together: each question shows the file as the one before left it.
    await t.put('/home/user1/list.txt', 'one\ntwo\nthree\n');
    const edit = (old_text, new_text) => call('edit_file', { path: '~/list.txt', old_text, new_text });
    const three = [edit('one', '1'), edit('two', '2'), edit('three', '3')], asked = [];
    for (let i = 0; i < 3; i++) { await ask.waitFor(); asked.push((await ask.locator('.aa-diff').innerText()).replace(/\s+/g, ' ')); await t.answer('allow'); }
    say('three edits to one file, sent together, are all made', (await Promise.all(three)).every((r) => r.changed) && (await t.text('/home/user1/list.txt')) === '1\n2\n3\n', [await Promise.all(three), await t.text('/home/user1/list.txt')]);
    say('and each question shows what the ones before did', /- one \+ 1/.test(asked[0]) && /1 - two \+ 2/.test(asked[1]) && /1 2 - three \+ 3/.test(asked[2]), asked);
    const two = [edit('1', 'uno'), edit('2', 'dos'), edit('3', 'tres')];
    await t.answer('allow'); await t.answer('deny'); await t.answer('allow');
    say('a no to one leaves the others alone', (await t.text('/home/user1/list.txt')) === 'uno\n2\ntres\n' && /said no/.test((await two[1]).error) && !!(await two[2]).changed, [await t.text('/home/user1/list.txt'), await Promise.all(two)]);
    // One that needs the one before it, and one that can't work any more.
    const chain = [call('make_directory', { path: '~/box' }), call('move_path', { from: '~/list.txt', to: '~/box/list.txt' }), call('edit_file', { path: '~/list.txt', old_text: 'uno', new_text: 'x' })];
    await t.answer('allow'); await t.answer('allow');
    const linked = await Promise.all(chain);
    say('a change can build on the one before it', !!linked[1].moved && (await t.text('/home/user1/box/list.txt')) === 'uno\n2\ntres\n', linked);
    say('and one that can\'t work any more isn\'t asked about', /doesn.t exist/.test(linked[2].error) && !(await ask.count()), linked[2]);
    const many = ['a', 'b', 'c', 'd'].map((s) => call('write_file', { path: '~/letters.txt', content: `${s}\n`, mode: 'append' }).catch(String));
    await t.answer('session');
    say('"until reload" on the first of several lets them all through', (await Promise.all(many)).every((r) => r.created || r.changed) && (await t.text('/home/user1/letters.txt')) === 'a\nb\nc\nd\n', [await Promise.all(many), await t.text('/home/user1/letters.txt')]);
    // With questions only for deleting, the write needs none, but it was sent second.
    await page.evaluate(() => window.platform.host.callCommand('webmcp.configure', { ask: 'deletes' }));
    const gone = call('delete_path', { path: '~/letters.txt' }); await ask.waitFor();
    const again = call('write_file', { path: '~/letters.txt', content: 'new\n', mode: 'replace' });
    await sleep(400); const meanwhile = await t.text('/home/user1/letters.txt');
    await t.answer('allow'); const both = [await gone, await again];
    say('a write doesn\'t overtake a delete that is still being asked about', meanwhile === 'a\nb\nc\nd\n' && !!both[0].deleted && !!both[1].created && (await t.text('/home/user1/letters.txt')) === 'new\n', [meanwhile, both, await t.text('/home/user1/letters.txt')]);
    await page.evaluate(() => window.platform.host.callCommand('webmcp.configure', { ask: 'changes' }));
    const wrong = await call('edit_file', { path: '~/letters.txt', old_text: 'nope', new_text: 'x' });
    say('what can\'t work is said at once', /isn't in/.test(wrong.error) && !(await ask.count()), wrong);

    // An agent that gives up takes its question away.
    await page.evaluate(async () => { const tool = (await document.modelContext.getTools()).find((x) => x.name === 'delete_path'); window.__stop = new AbortController(); window.__gone = window.__exec(tool, { path: '~/two' }, { signal: window.__stop.signal }).then(() => 'done', (e) => e.name); });
    await ask.waitFor(); await page.evaluate(() => window.__stop.abort());
    say('a cancelled call closes its question and does nothing', await until(async () => !(await ask.count())) && await page.evaluate(() => window.platform.host.getFS().existsSync('/home/user1/two')));
    say('no page errors', !t.errors.length, t.errors);
    await t.browser.close();
  },

  async settings() {
    const t = await boot('settings'), { page, say, call } = t;
    await t.ready();
    await call('get_desktop'); await call('read_file', { path: '~/nope.txt' });
    await call('open_settings', { page: '16-browser-agents' });
    const f = await t.frameWith('[data-page="browser-agents"]');
    say('the page says what this browser has', /has WebMCP/.test(await f.locator('[data-status="supported"]').innerText()) && /20 tools/.test(await f.locator('[data-status="supported"]').innerText()), await f.locator('[data-status]').innerText());
    say('and what agents did', await until(async () => /doesn.t exist/.test(await f.locator('[data-role="log"]').innerText())), await f.locator('[data-role="log"]').innerText());
    await call('manage_window', { window: (await call('get_desktop')).windows[0].window, action: 'maximize' }); await sleep(5500); await page.screenshot({ path: `${OUT}/webmcp-settings.png` });
    const box = (name) => f.locator(`[data-tool="${name}"] input`);
    await box('search_files').click({ force: true });
    say('a tool switched off is gone at once', await until(async () => !(await t.names()).includes('search_files')) && (await t.names()).length === 19);
    await box('search_files').click({ force: true });
    say('and comes back', await until(async () => (await t.names()).includes('search_files')));
    await f.locator('[data-field="ask"]').selectOption('never');
    say('"Never" stops asking about changes', (await call('write_file', { path: '~/a.txt', content: 'x' })).created === '/home/user1/a.txt');
    await f.locator('[data-field="hidden"]').click({ force: true });
    await t.put('/home/user1/.secret', 'here');
    say('hidden files can be allowed', (await call('read_file', { path: '~/.secret' })).text === 'here');
    await f.locator('[data-field="enabled"]').click({ force: true });
    say('off means no tools', await until(async () => !(await t.names()).length));
    await page.evaluate(() => window.platform.host.getFS().whenFlushed());
    await page.reload(); await t.ready();
    say('and stays off after a reload', !(await t.names()).length && JSON.parse(await t.text('/etc/webmcp.json')).enabled === false);
    say('no page errors', !t.errors.length, t.errors);
    await t.browser.close();
  },

  async apps() {
    const t = await boot('apps'), { page, say, call } = t;
    await t.ready();
    const found = await call('pkg_manager_find_apps', { query: 'markdown' });
    say('App Manager finds an app', found.apps?.some((a) => a.id === 'markdown-reader' && !a.installed), found);
    // A yes to changes, for now or in Settings, isn't a yes to new software.
    const folder = call('make_directory', { path: '~/for-now' }); await t.answer('session'); await folder;
    await page.evaluate(() => window.platform.host.callCommand('webmcp.configure', { ask: 'never' }));
    const refused = call('pkg_manager_install_app', { id: 'markdown-reader' });
    await t.ask.waitFor();
    say('installing asks even when changes are allowed', /Install Markdown/.test(await t.ask.innerText()) && !(await t.ask.locator('[data-action="session"]').count()), await t.ask.innerText());
    await t.answer('deny');
    say('and a no installs nothing', /said no/.test((await refused).error) && !(await page.evaluate(() => window.platform.host.getFS().existsSync('/opt/apps/markdown-reader'))), await refused);
    await page.evaluate(() => window.platform.host.callCommand('webmcp.configure', { ask: 'changes', changesAllowed: false }));
    const install = call('pkg_manager_install_app', { id: 'markdown-reader' });
    await t.ask.waitFor(); const q = await t.ask.innerText(); await t.answer('allow');
    const done = await install;
    say('and installs it once the user agrees', /Install Markdown/.test(q) && done.command === 'ui.markdown', [q, done]);
    say('which list_apps then has', await until(async () => (await call('list_apps', { query: 'markdown' })).apps.some((a) => a.command === 'ui.markdown')));
    say('installing twice is refused without a question', /already installed/.test((await call('pkg_manager_install_app', { id: 'markdown-reader' })).error) && !(await t.ask.count()));
    say('and so is an unknown app', /no app with the id/.test((await call('pkg_manager_install_app', { id: '../../etc' })).error) && !(await t.ask.count()));

    // Any app can offer tools of its own.
    const from = (src) => page.evaluate((src) => { window.platform.host.execString(src, '/opt/apps/pkg-manager/extra.js'); }, src);
    await from(`window.__t = platform.host.registerAgentTool({ name: 'echo', title: 'Echo', description: 'Says it back.', access: 'read', inputSchema: { type: 'object', properties: { say: { type: 'string' } }, required: ['say'], additionalProperties: false }, execute: ({ say }) => ({ said: say }) }); top.__t = window.__t;`);
    say('an app\'s tool shows up under its name', await until(async () => (await t.names()).includes('pkg_manager_echo')));
    say('and works', (await call('pkg_manager_echo', { say: 'hi' })).said === 'hi');
    say('its errors reach the agent in words', await (async () => { await from(`platform.host.registerAgentTool({ name: 'fail', title: 'Fail', description: 'Fails.', access: 'read', execute: () => { throw new Error('No luck today.') } })`); await until(async () => (await t.names()).includes('pkg_manager_fail')); return (await call('pkg_manager_fail')).error === 'No luck today.'; })());
    await page.evaluate(() => window.__t.remove());
    say('and can be taken away', await until(async () => !(await t.names()).includes('pkg_manager_echo')));
    say('a bad definition is refused', await page.evaluate(() => { try { window.platform.host.registerAgentTool({ name: 'Bad Name', description: 'x', access: 'read', execute() {} }); return false; } catch (_) { return true; } }));
    await from(`platform.host.registerAgentTool({ name: 'hang', title: 'Hang', description: 'Never answers.', access: 'change', describe: () => new Promise(() => {}), execute: () => ({ ok: true }) })`);
    await until(async () => (await t.names()).includes('pkg_manager_hang'));
    const stuck = call('pkg_manager_hang'), next = call('make_directory', { path: '~/after' });
    say('an app that never answers is given up on', /took too long/.test((await stuck).error), await stuck);
    await t.answer('allow');
    say('and the change after it goes on', !!(await next).created, await next);
    say('no page errors', !t.errors.filter((e) => !/pkg_manager_(fail|install_app) failed/.test(e)).length, t.errors);
    await t.browser.close();
  },

  async off() {
    const t = await boot('off', { flag: false }), { page, say } = t;
    await t.ready();
    say('without WebMCP the OS starts as before', await page.evaluate(() => !document.modelContext && window.platform.host.callCommand('webmcp.status').supported === false));
    await page.evaluate(() => window.platform.host.openWindow('ui.settings', '16-browser-agents'));
    const f = await t.frameWith('[data-page="browser-agents"]');
    say('and Settings says so', /doesn.t have WebMCP/.test(await f.locator('[data-status="unsupported"]').innerText()));
    say('no page errors', !t.errors.length, t.errors);
    await t.browser.close();
  },
};
const chosen = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(parts);
await Promise.all(chosen.map((n) => Promise.race([parts[n](), sleep(100000).then(() => { throw new Error('took over 100 s'); })]).catch((e) => { failed++; console.log(`FAIL  ${n}: stopped  ${String(e?.message || e).slice(0, 600)}`); })));
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
