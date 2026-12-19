// SQLite Charts 2.0 (docs/public/mount/opt/apps/sqlite-charts/main.js, ui.sqlite-charts):
//   - a glass window, dark and light with the desktop; the welcome screen and the engine;
//   - the sample database (fixed data; a 1.x sample under the same name is replaced);
//   - tables with row counts, columns that insert into the query, odd table names quoted;
//   - queries: results table, errors, Run on a selection, recent queries;
//   - the first chart is picked from the result (months make a line, repeated labels add up,
//     one row makes a number); Bar / Line / Share / Number, values, order, Show;
//   - the line chart's crosshair (pointer and arrow keys), the bars' tooltip;
//   - the series colors come from the validated palette, per mode;
//   - writes mark the database Edited; Save writes the file, Revert throws the edits away;
//   - Add to Desktop makes a live widget; 1.x widget configs ('pie') still draw; a missing
//     file shows an error as text; database values are text everywhere;
//   - each database's last query, view and chart come back when it opens again, and a query
//     that changes data is not run again on its own;
//   - ⌘O opens the file browser.
// Screenshots: testing/screenshots/glass-ui/sqlite-charts-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-sqlite-charts.mjs
import { chromium } from 'playwright';
import { mkdirSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureApp } from './security/lib/harness.mjs';
import { fileDialogRows, waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};
const SAMPLE = '/home/user1/sample-charts.db';
const STATE = '/home/user1/.local/share/sqlite-charts/state.json';
const HOSTILE = '<img src=x onerror="top.__PWN_SC=1">';

// A database file built in Node, as bytes for the vfs.
const dbBytes = (sql, rows = []) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wos-sc-'));
  const file = path.join(dir, 'x.db');
  const db = new DatabaseSync(file);
  db.exec(sql);
  for (const [stmt, args] of rows) db.prepare(stmt).run(...args);
  db.close();
  const bytes = [...readFileSync(file)];
  rmSync(dir, { recursive: true, force: true });
  return bytes;
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(350); };
const writeBytes = (p, bytes) => page.evaluate(({ p, bytes }) => {
  const fs = window.platform.host.getFS();
  let cur = '';
  for (const part of p.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
  fs.writeFileSync(p, window.Buffer.from(bytes));
}, { p, bytes });
const fileHash = (p) => page.evaluate(async (p) => {
  const fs = window.platform.host.getFS();
  if (!fs.existsSync(p)) return null;
  const b = fs.readFileSync(p);
  const d = await crypto.subtle.digest('SHA-256', new Uint8Array(b));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}, p);
const scFrame = async () => {
  for (const fr of [...page.frames()].reverse()) { if (await fr.evaluate(() => !!document.querySelector('.sc')).catch(() => false)) return fr; }
  return null;
};
const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.sqlite-charts').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(400);
};
const open = async (...args) => {
  await page.evaluate((a) => window.platform.host.openWindow('ui.sqlite-charts', ...a), args);
  return until(async () => { const fr = await scFrame(); return fr && await fr.evaluate(() => !!document.querySelector('.sc-welcome, .sc-toolbar')) ? fr : null; });
};
let f;
const tid = (id) => f.locator(`[data-testid="${id}"]`);
const click = async (sel) => { await f.locator(sel).first().evaluate((el) => el.click()); await sleep(120); };
const clickId = (id) => click(`[data-testid="${id}"]`);
const select = async (id, value) => { await tid(id).selectOption(String(value), { force: true }); await sleep(150); };
const runQuery = async (sql) => {
  await tid('sc-sql').fill(sql, { force: true });
  await clickId('sc-run');
  await sleep(150);
};
const ui = () => f.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const chart = q('[data-testid="sc-chart"]');
  return {
    db: q('[data-testid="sc-db-name"]')?.childNodes[0]?.textContent || '',
    edited: !!q('[data-testid="sc-edited"]'),
    meta: q('[data-testid="sc-meta"]')?.textContent || '',
    error: q('[data-testid="sc-error"]')?.textContent || '',
    view: q('.sc-seg button.on')?.lastChild?.textContent || '',
    type: chart?.getAttribute('data-type') || '',
    title: q('[data-testid="sc-chart-title"]')?.textContent || '',
    sub: q('.sc-card-sub')?.textContent || '',
    rows: document.querySelectorAll('[data-testid="sc-table"] tbody tr').length,
    head: [...document.querySelectorAll('[data-testid="sc-table"] thead th')].slice(1).map((e) => e.textContent),
    bars: [...(chart?.querySelectorAll('.sc-bar-row') || [])].map((r) => r.firstChild.textContent),
    barFills: [...(chart?.querySelectorAll('.sc-bar') || [])].map((b) => getComputedStyle(b).backgroundColor),
    parts: [...(chart?.querySelectorAll('.sc-part') || [])].map((p) => ({ text: p.textContent, bg: getComputedStyle(p).backgroundColor, label: p.getAttribute('aria-label') })),
    legend: [...(chart?.querySelectorAll('.sc-legend > div') || [])].map((r) => r.children[1]?.textContent),
    lines: chart?.querySelectorAll('svg path[fill="none"]').length || 0,
    number: chart?.querySelector('.sc-number')?.firstChild?.textContent || '',
    numberLabel: chart?.querySelector('.sc-number')?.lastChild?.textContent || '',
    tables: [...document.querySelectorAll('.sc-table-row')].map((r) => `${r.getAttribute('data-table')}:${r.querySelector('.sc-table-count')?.textContent || ''}`),
    query: q('[data-testid="sc-sql"]')?.value ?? null,
  };
});
const tip = () => f.evaluate(() => {
  const t = [...document.querySelectorAll('[data-testid="sc-chart"] .sc-tip')].find((e) => e.style.display !== 'none');
  return t ? t.textContent : null;
});
const shot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await sleep(350);
  await page.screenshot({ path: `${OUT}/sqlite-charts-${name}.png` });
};

try {
  await page.goto(BASE);
  await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
  await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
  await setMode('dark');
  check('the SQLite Charts app installs', await ensureApp(page, 'sqlite-charts', 'ui.sqlite-charts'));
  const handlers = await page.evaluate(() => ['.db', '.sqlite', '.sqlite3'].map((e) => window.platform.host.getCommandsForExtension(e).map((c) => c.name || c.command || c).join()));
  check('.db, .sqlite and .sqlite3 files list SQLite Charts under Open with', handlers.every((h) => h.includes('ui.sqlite-charts')), JSON.stringify(handlers));

  // A sample from 1.x (random numbers, no visits table) under the sample's name.
  await writeBytes(SAMPLE, dbBytes('CREATE TABLE sales (month TEXT, region TEXT, revenue INTEGER); CREATE TABLE products (name TEXT, category TEXT, price REAL, stock INTEGER);'));
  // A database with a hostile label and an odd table name.
  await writeBytes('/home/user1/data/odd.db', dbBytes('CREATE TABLE "my ""odd"" table" (label TEXT, n INTEGER)', [
    ['INSERT INTO "my ""odd"" table" VALUES (?, ?)', [HOSTILE, 3]],
    ['INSERT INTO "my ""odd"" table" VALUES (?, ?)', ['plain', 2]],
  ]));
  await writeBytes('/home/user1/data/notes.txt', [104, 105]);

  // ── Welcome ──────────────────────────────────────────────────────────────────
  f = await open();
  if (!f) throw new Error('the SQLite Charts window did not open');
  const shell = await page.evaluate(() => { const w = [...document.querySelectorAll('.window[data-name="ui.sqlite-charts"]')].pop(); return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth, height: w?.offsetHeight }; });
  const look = await f.evaluate(() => ({ appearance: document.documentElement.getAttribute('data-appearance'), bg: getComputedStyle(document.body).backgroundColor }));
  check('a glass window, dark from the start, transparent page, room for the chart', shell.glass && shell.width >= 1000 && shell.height >= 650 && look.appearance === 'dark' && look.bg === 'rgba(0, 0, 0, 0)', JSON.stringify({ ...shell, ...look }));
  const ready = await until(() => f.evaluate(() => { const b = document.querySelector('[data-testid="sc-sample"]'); return b && !b.disabled; }), 60000);
  check('the SQL engine loads and the welcome buttons enable', !!ready);
  const found = await f.evaluate(() => [...document.querySelectorAll('.sc-list-item')].map((e) => e.getAttribute('data-path')));
  check('databases on this computer are listed', found.includes('/home/user1/data/odd.db') && found.includes(SAMPLE), JSON.stringify(found));
  await shot('welcome-dark');

  // ── Sample database ──────────────────────────────────────────────────────────
  await clickId('sc-sample');
  await until(() => f.evaluate(() => !!document.querySelector('.sc-toolbar')));
  let s = await ui();
  check('the sample opens, named in the toolbar', s.db === 'sample-charts.db', s.db);
  check('the 1.x sample is replaced by the new one (four tables, row counts)', s.tables.join() === 'products:12,sales:48,tasks:40,visits:61', s.tables.join());
  const title = await page.evaluate(() => window.platform.host.callCommand('process.list').find((p) => p.name === 'ui.sqlite-charts')?.title);
  check('the window is titled with the file name', title === 'sample-charts.db — SQLite Charts', title);
  const chips = await f.evaluate(() => [...document.querySelectorAll('.sc-chip')].map((c) => c.textContent));
  check('the sample offers starting queries', chips.length === 5 && chips[0] === 'Revenue by month', chips.join(' | '));
  await shot('start-dark');

  // ── Revenue by month: table, then the first chart is a line ──────────────────
  await f.locator('.sc-chip', { hasText: 'Revenue by month' }).evaluate((el) => el.click());
  s = await until(async () => { const x = await ui(); return x.rows ? x : null; });
  check('a query fills the table', s.rows === 12 && s.head.join() === 'month,revenue,expenses' && /^12 rows · 3 columns · /.test(s.meta), `${s.rows} ${s.head} ${s.meta}`);
  const align = await f.evaluate(() => [...document.querySelectorAll('[data-testid="sc-table"] tbody tr:first-child td')].map((td) => td.className));
  check('numbers align right in the table', align[1] === '' && align[2] === 'num' && align[3] === 'num', JSON.stringify(align));
  await clickId('sc-view-chart');
  s = await ui();
  check('months make a line, revenue and expenses on one axis', s.type === 'line' && s.lines === 2 && s.legend.join() === 'revenue,expenses', JSON.stringify({ type: s.type, lines: s.lines, legend: s.legend }));
  check('the chart is titled from its columns', s.title === 'Revenue and expenses by month', s.title);
  const circles = await f.evaluate(() => document.querySelectorAll('[data-testid="sc-chart"] svg circle[visibility]').length + '/' + document.querySelectorAll('[data-testid="sc-chart"] svg circle:not([visibility])').length);
  check('12 points per line get markers', circles === '2/24', circles);
  const box = await tid('sc-chart').locator('svg').boundingBox();
  await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2);
  let t = await until(tip, 3000);
  check('pointing at the line shows the nearest month in a tooltip', !!t && t.startsWith('Dec') && /revenue/.test(t) && /expenses/.test(t), t);
  await page.mouse.move(5, 5);
  await tid('sc-chart').locator('svg').focus();
  await page.keyboard.press('Home');
  t = await tip();
  check('arrow keys move the crosshair (Home → Jan)', !!t && t.startsWith('Jan'), t);
  await page.keyboard.press('ArrowRight');
  t = await tip();
  check('…ArrowRight → Feb', !!t && t.startsWith('Feb'), t);
  await shot('line-dark');

  // ── Bars ─────────────────────────────────────────────────────────────────────
  await clickId('sc-type-bar');
  s = await ui();
  check('Bar draws grouped bars for two values, in the dark palette', s.type === 'bar' && s.bars.length === 12 && s.barFills.length === 24
    && s.barFills[0] === 'rgb(51, 140, 237)' && s.barFills[1] === 'rgb(231, 102, 36)', `${s.bars.length} ${s.barFills.slice(0, 2)}`);
  await click('[data-testid="sc-value-2"]');
  s = await ui();
  check('unticking expenses leaves revenue, retitled', s.barFills.length === 12 && s.title === 'Revenue by month', `${s.barFills.length} ${s.title}`);
  await select('sc-sort', 'desc');
  await select('sc-limit', 5);
  s = await ui();
  const order = await f.evaluate(() => [...document.querySelectorAll('[data-testid="sc-chart"] .sc-bar-row')].map((r) => Number(r.getAttribute('aria-label').split(': ')[1].replace(/,/g, ''))));
  check('Largest first, First 5', s.bars.length === 5 && order.every((v, i) => i === 0 || v <= order[i - 1]) && /5 of 12 shown/.test(s.sub), `${order} | ${s.sub}`);
  await f.locator('[data-testid="sc-chart"] .sc-bar-row').first().focus();
  t = await tip();
  check('a bar row has a tooltip on focus', !!t && t.startsWith(s.bars[0]), t);
  await shot('bar-dark');

  // ── Share and Number ─────────────────────────────────────────────────────────
  await select('sc-limit', 0);
  await clickId('sc-type-share');
  s = await ui();
  const pctSum = s.parts.reduce((a, p) => a + Number((p.label.match(/, ([\d.]+)%$/) || [0, 0])[1]), 0);
  check('Share keeps 5 parts and folds the rest into Other', s.type === 'share' && s.parts.length === 6 && s.legend[5] === 'Other' && s.parts[5].bg === 'rgb(99, 99, 102)', JSON.stringify(s.legend));
  check('the shares add up to about 100%', Math.abs(pctSum - 100) < 2, String(pctSum));
  await shot('share-dark');
  await clickId('sc-type-number');
  s = await ui();
  check('Number adds the column up', s.type === 'number' && s.numberLabel === 'Total of revenue' && /^[\d.]+[KM]$/.test(s.number), `${s.number} ${s.numberLabel}`);

  // ── The first chart follows the result ──────────────────────────────────────
  await runQuery('SELECT region, revenue FROM sales');
  s = await ui();
  check('repeated labels are added up into one bar each', s.type === 'bar' && s.bars.length === 4 && /Rows with the same region: added up/.test(s.sub), `${s.type} ${s.bars} ${s.sub}`);
  await runQuery('SELECT COUNT(*) AS tasks FROM tasks');
  s = await ui();
  check('one row makes a number', s.type === 'number' && s.number === '40', `${s.type} ${s.number}`);
  await runQuery('SELECT name FROM products');
  const noChart = await f.evaluate(() => !!document.querySelector('[data-testid="sc-no-chart"]'));
  check('a result without numbers explains what a chart needs', noChart);
  await clickId('sc-view-table');

  // ── Errors, selection, history ───────────────────────────────────────────────
  await runQuery('SELECT * FROM nope');
  s = await ui();
  check('an error shows as a message', /no such table: nope/.test(s.error), s.error);
  await tid('sc-sql').fill('SELECT 1 AS one;\nSELECT COUNT(*) AS n FROM visits', { force: true });
  await tid('sc-sql').evaluate((ta) => { ta.focus(); ta.setSelectionRange(ta.value.indexOf('SELECT COUNT'), ta.value.length); });
  await page.keyboard.press(`${MOD}+Enter`);
  await sleep(150);
  s = await ui();
  check(`${MOD}+Enter runs only the selected part`, s.head.join() === 'n' && s.error === '', `${s.head} ${s.error}`);
  await clickId('sc-history');
  const hist = await f.evaluate(() => [...document.querySelectorAll('.sc-pop-item')].map((e) => e.textContent));
  check('recent queries are listed, newest first', hist[0] === 'SELECT COUNT(*) AS n FROM visits' && hist.length >= 5, hist.slice(0, 3).join(' | '));
  await clickId('sc-history');

  // ── Columns insert into the query ────────────────────────────────────────────
  await tid('sc-sql').fill('SELECT  FROM products', { force: true });
  await tid('sc-sql').evaluate((ta) => { ta.focus(); ta.setSelectionRange(7, 7); });
  await f.locator('.sc-table-row[data-table="products"] .sc-chev').evaluate((el) => el.click());
  await sleep(100);
  await f.locator('.sc-col', { hasText: 'category' }).first().evaluate((el) => el.click());
  await sleep(150);
  s = await ui();
  check('clicking a column inserts its name at the cursor', s.query === 'SELECT category FROM products', s.query);

  // ── Write, Save, Revert ──────────────────────────────────────────────────────
  const before = await fileHash(SAMPLE);
  await runQuery('UPDATE products SET stock = stock + 1');
  s = await ui();
  check('an UPDATE marks the database Edited and counts the rows', s.edited && /12 rows changed/.test(s.meta), s.meta);
  check('…but leaves the file alone until Save', (await fileHash(SAMPLE)) === before);
  await clickId('sc-save');
  await sleep(200);
  s = await ui();
  const after = await fileHash(SAMPLE);
  check('Save writes the file and clears Edited', !s.edited && after && after !== before);
  await runQuery('DELETE FROM products');
  check('a DELETE is Edited too', (await ui()).edited);
  await clickId('sc-revert');
  await until(() => f.evaluate(() => !document.querySelector('[data-testid="sc-edited"]')), 3000);
  await runQuery('SELECT COUNT(*) AS n, SUM(stock) AS stock FROM products');
  const kept = await f.evaluate(() => [...document.querySelectorAll('[data-testid="sc-table"] tbody td')].map((td) => td.textContent));
  check('Revert throws the edits away (the saved stock +1 stays)', kept[1] === '12' && kept[2] === String(140 + 18 + 32 + 620 + 85 + 210 + 64 + 120 + 27 + 95 + 300 + 56 + 12), kept.join());

  // ── Add to Desktop ───────────────────────────────────────────────────────────
  await runQuery('SELECT status, COUNT(*) AS tasks FROM tasks GROUP BY status ORDER BY tasks DESC');
  await clickId('sc-view-chart');
  await tid('sc-widget-title').fill('Open tasks', { force: true });
  await select('sc-refresh', 30);
  const preview = await f.evaluate(() => ({ head: document.querySelector('.sc-widget-title')?.textContent, every: document.querySelector('.sc-widget-every')?.textContent, bars: document.querySelectorAll('[data-testid="sc-preview"] .sc-bar').length }));
  check('the widget preview shows the title, refresh and bars', preview.head === 'Open tasks' && preview.every === '↻ 30s' && preview.bars === 4, JSON.stringify(preview));
  await clickId('sc-add-widget');
  const inst = await until(() => page.evaluate(() => {
    const fs = window.platform.host.getFS();
    try { return JSON.parse(fs.readFileSync('/etc/widgets/instances.json', 'utf8')).filter((w) => w.typeId === 'sqlite-chart').pop() || null; } catch (_) { return null; }
  }), 3000);
  check('Add to Desktop saves the widget with its chart', !!inst && inst.title === 'Open tasks' && inst.config.chartType === 'bar' && inst.config.autoRefresh === 30
    && inst.config.dbPath === SAMPLE && /GROUP BY status/.test(inst.config.query) && inst.config.valueCol === 1, JSON.stringify(inst?.config));
  const widget = await until(() => page.evaluate((id) => {
    const w = document.querySelector(`.widget[data-widget="${id}"]`);
    if (!w || !w.querySelector('.sc-bar')) return null;
    return { text: w.firstElementChild?.nextElementSibling?.textContent, bars: w.querySelectorAll('.sc-bar-row').length, fill: getComputedStyle(w.querySelector('.sc-bar')).backgroundColor };
  }, inst?.id), 30000);
  check('the widget draws on the desktop', !!widget && /Open tasks/.test(widget.text) && /↻ 30s/.test(widget.text) && widget.bars === 4 && widget.fill === 'rgb(51, 140, 237)', JSON.stringify(widget));
  const toast = await f.evaluate(() => document.querySelector('.sc-toast')?.textContent);
  check('a toast confirms it', toast === 'Added "Open tasks" to the desktop', toast);
  const cleared = await f.evaluate(() => ({ value: document.querySelector('[data-testid="sc-widget-title"]').value, head: document.querySelector('.sc-widget-title')?.textContent }));
  check('the title field clears for the next chart', cleared.value === '' && cleared.head === 'Tasks by status', JSON.stringify(cleared));
  await shot('add-widget-dark');

  // ── Light mode ───────────────────────────────────────────────────────────────
  await setMode('light');
  const lightUi = await f.evaluate(() => ({
    appearance: document.documentElement.getAttribute('data-appearance'),
    fill: getComputedStyle(document.querySelector('[data-testid="sc-chart"] .sc-bar')).backgroundColor,
  }));
  const lightWidget = await page.evaluate((id) => getComputedStyle(document.querySelector(`.widget[data-widget="${id}"] .sc-bar`)).backgroundColor, inst?.id);
  check('light mode repaints the window and the chart (light palette)', lightUi.appearance === 'light' && lightUi.fill === 'rgb(37, 125, 224)', JSON.stringify(lightUi));
  check('…and the desktop widget', lightWidget === 'rgb(37, 125, 224)', lightWidget);
  await shot('bar-light');
  await runQuery('SELECT day, visits, signups FROM visits ORDER BY day');
  s = await ui();
  check('dates make a line; signups (a far smaller scale) stay off the axis', s.type === 'line' && s.lines === 1 && s.legend.length === 0, `${s.type} ${s.lines} ${s.legend}`);
  const axis = await f.evaluate(() => {
    const all = [...document.querySelectorAll('[data-testid="sc-chart"] svg text')];
    const bottom = Math.max(...all.map((t) => Number(t.getAttribute('y'))));
    const labels = all.filter((t) => Number(t.getAttribute('y')) === bottom).map((t) => ({ text: t.textContent, box: t.getBBox() }));
    const overlaps = labels.some((a, i) => i > 0 && labels[i - 1].box.x + labels[i - 1].box.width > a.box.x);
    return { texts: labels.map((l) => l.text), overlaps };
  });
  check('days read as "Oct 1" along the axis, first and last shown, none overlapping', axis.texts[0] === 'Oct 1' && axis.texts[axis.texts.length - 1] === 'Nov 30' && axis.texts.length >= 5 && !axis.overlaps, JSON.stringify(axis));
  await shot('line-light');
  await clickId('sc-view-table');
  await shot('table-light');

  // ── Hostile values and odd names ─────────────────────────────────────────────
  await f.evaluate(() => document.querySelector('[data-testid="sc-open-other"]').click());
  check('Open asks the system file dialog', (await waitForFileDialog(page)) === 'open');
  await page.locator('.wos-file-dialog .fd-row[data-path="/home/user1/data"]').dblclick();
  await sleep(150);
  const listed = (await fileDialogRows(page)).filter((r) => !r.dim).map((r) => r.name);
  check('only databases can be picked in it', listed.join() === 'odd.db', listed.join());
  await page.locator('.wos-file-dialog .fd-row[data-path="/home/user1/data/odd.db"]').dblclick();
  await waitFileDialogClosed(page);
  await until(() => f.evaluate(() => document.querySelector('[data-testid="sc-db-name"]')?.textContent.startsWith('odd.db')));
  await f.locator('.sc-table-name').first().evaluate((el) => el.click());
  await sleep(200);
  s = await ui();
  check('an odd table name is quoted', s.error === '' && s.rows === 2 && s.query === 'SELECT * FROM "my ""odd"" table" LIMIT 500', `${s.error} ${s.query}`);
  const cellText = await f.evaluate(() => document.querySelector('[data-testid="sc-table"] tbody td:nth-child(2)')?.textContent);
  await clickId('sc-view-chart');
  s = await ui();
  const imgs = await f.evaluate(() => document.querySelectorAll('img').length);
  check('database values stay text in the table and the chart', cellText === HOSTILE && s.bars[0] === cellText && imgs === 0, `${cellText} ${s.bars[0]} ${imgs}`);
  await setMode('dark');

  // ── Widgets: 1.x configs, errors ─────────────────────────────────────────────
  const ids = await page.evaluate(() => [
    window.platform.host.callCommand('add-persistent-widget', 'sqlite-chart', { dbPath: '/home/user1/data/odd.db', query: 'SELECT label, n FROM "my ""odd"" table"', labelCol: 0, valueCol: 1, chartType: 'pie', autoRefresh: 0, title: 'old pie' }, { title: 'old pie' }),
    window.platform.host.callCommand('add-persistent-widget', 'sqlite-chart', { dbPath: '/home/user1/missing.db', query: 'SELECT 1', labelCol: 0, valueCol: 0, chartType: 'bar', autoRefresh: 0, title: 'gone' }, { title: 'gone' }),
  ]);
  const old = await until(() => page.evaluate((id) => {
    const w = document.querySelector(`.widget[data-widget="${id}"]`);
    const spans = [...(w?.querySelectorAll('.sc-legend span') || [])].map((e) => e.textContent);
    return w && w.querySelector('.sc-share') ? spans : null;
  }, ids[0]), 20000);
  check('a 1.x "pie" widget draws as Share, labels as text', !!old && old.includes(HOSTILE) && old.includes('plain'), JSON.stringify(old));
  const gone = await until(() => page.evaluate((id) => document.querySelector(`.widget[data-widget="${id}"]`)?.textContent.match(/Can't read missing\.db\./)?.[0], ids[1]), 10000);
  check('a missing database shows an error in the widget', !!gone, gone);
  check('nothing ran', await page.evaluate(() => window.__PWN_SC === undefined) && await f.evaluate(() => window.__PWN_SC === undefined && top.__PWN_SC === undefined));
  await closeAll();
  await shot('widgets-dark');
  await page.evaluate((ids) => ids.forEach((id) => window.platform.host.callCommand('remove-persistent-widget', id)), ids);

  // ── Reopen: recent files and the last query, view and chart come back ────────
  f = await open();
  await until(() => f.evaluate(() => { const b = document.querySelector('[data-testid="sc-sample"]'); return b && !b.disabled; }), 30000);
  const recent = await f.evaluate(() => [...document.querySelectorAll('.sc-list')][0]?.querySelector('.sc-h')?.textContent + ':' + [...[...document.querySelectorAll('.sc-list')][0].querySelectorAll('.sc-list-item')].map((e) => e.getAttribute('data-path')).join());
  check('recent databases are listed first, newest first', recent === `Recent:/home/user1/data/odd.db,${SAMPLE}`, recent);
  await click(`.sc-list-item[data-path="${SAMPLE}"]`);
  s = await until(async () => { const x = await ui(); return x.rows ? x : null; }, 5000);
  check('the last query runs again, in the view it was left in (Table)', !!s && /FROM visits/.test(s.query) && s.view === 'Table' && s.rows === 61, s && `${s.query} ${s.view} ${s.rows}`);
  await clickId('sc-view-chart');
  s = await ui();
  check('…and its chart comes back (Line)', s.type === 'line', s.type);
  await clickId('sc-type-bar');
  await sleep(600);
  await closeAll();
  f = await open(SAMPLE);
  s = await until(async () => { const x = await ui(); return x.type ? x : null; }, 30000);
  check('opening a file directly restores its chart settings (Bar)', !!s && s.type === 'bar', s?.type);
  await runQuery('DELETE FROM tasks WHERE 0');
  await sleep(600);
  await closeAll();
  f = await open(SAMPLE);
  await until(() => f.evaluate(() => !!document.querySelector('.sc-toolbar')), 30000);
  await sleep(300);
  s = await ui();
  check('a query that changes data is put back but not run', s.query === 'DELETE FROM tasks WHERE 0' && s.meta === '' && !s.edited, `${s.query} | ${s.meta} | ${s.edited}`);
  const state = await page.evaluate((p) => JSON.parse(window.platform.host.getFS().readFileSync(p, 'utf8')), STATE);
  check('state is kept in ~/.local/share/sqlite-charts/state.json', Array.isArray(state.recent) && !!state.dbs[SAMPLE], Object.keys(state).join());

  // ── ⌘O ──────────────────────────────────────────────────────────────────────
  await tid('sc-sql').focus();
  await page.keyboard.press(`${MOD}+o`);
  await waitForFileDialog(page, 3000);
  const dlg = await page.evaluate(() => document.querySelector('.wos-file-dialog h2')?.textContent);
  check(`${MOD}+O opens the file dialog`, dlg === 'Open a Database', dlg);
  await page.keyboard.press('Escape');
  check('Escape closes it', await waitFileDialogClosed(page, 2000));
  await closeAll();
  const leftover = await page.evaluate(() => [...document.querySelectorAll('iframe')].filter((i) => i.style.display === 'none' && i.contentWindow?.initSqlJs).length);
  check('one hidden sql.js frame is shared by every window and widget', leftover === 1, String(leftover));
} catch (e) {
  check('script error', false, String((e && e.stack) || e));
}
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
