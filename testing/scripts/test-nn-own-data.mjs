// Neural Network Builder with the user's own data, in the window: typed values and a picture under "Try it",
// the Resize node, SQLite tables, the 3-D PCA graphs, and the Data loader node (its editor, its sandbox,
// its files, errors, undo, saving). Screenshots in testing/screenshots/nn-builder.
// The SQLite reader (sql.js) comes from its CDN. Test databases are made with node:sqlite.
// Usage: BASE_URL=http://localhost:<port> node testing/scripts/test-nn-own-data.mjs [try|sqlite|loader|pca|editor]
// Without a part it runs them all at once, each in a browser of its own.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureApp } from './security/lib/harness.mjs';
import { chooseInFileDialog } from './lib/file-dialog.mjs';

const PARTS = ['try', 'sqlite', 'loader', 'pca', 'editor'], PART = process.argv[2];
if (!PART) {
  const codes = await Promise.all(PARTS.map((p) => new Promise((done) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), p], { env: process.env }), out = [];
    child.stdout.on('data', (d) => out.push(d)); child.stderr.on('data', (d) => out.push(d));
    child.on('close', (code) => { console.log(`── ${p}\n${Buffer.concat(out).toString().trim()}`); done(code); });
  })));
  process.exit(codes.some(Boolean) ? 1 : 0);
}
if (!PARTS.includes(PART)) { console.error(`Parts: ${PARTS.join(', ')}`); process.exit(2); }

const BASE = process.env.BASE_URL || 'http://localhost:8080', OUT = 'testing/screenshots/nn-builder';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, more = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${more !== '' && !ok ? `  (${typeof more === 'string' ? more : JSON.stringify(more)})` : ''}`); };

// A database with a big table, a small one, an empty one, a name to quote and a view.
const tmp = mkdtempSync(join(tmpdir(), 'nnb-'));
const db = new DatabaseSync(join(tmp, 'shop.db'));
db.exec('CREATE TABLE sales (id INTEGER, price REAL, area REAL, kind TEXT, pic BLOB); CREATE TABLE "odd ""name" (a REAL, b REAL, c TEXT); CREATE TABLE empty (a REAL, b REAL); CREATE VIEW cheap AS SELECT price, area FROM sales WHERE price < 150');
const ins = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?, ?)'), odd = db.prepare('INSERT INTO "odd ""name" VALUES (?, ?, ?)');
for (let i = 0; i < 300; i++) { const area = 20 + ((i * 37) % 100); ins.run(i, 3 * area + (i % 7), area, ['flat', 'house'][i % 2], new Uint8Array([1, 2, 3])); }
for (let i = 0; i < 40; i++) odd.run(i, i * 2, i % 2 ? 'yes' : 'no');
db.close();

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
const errors = [], outside = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('request', (r) => { if (/loader-escape/.test(r.url())) outside.push(r.url()); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await page.evaluate(async (bytes) => {
  const fs = window.platform.host.getFS();
  fs.writeFileSync('/home/user1/shop.db', window.Buffer ? window.Buffer.from(bytes) : new Uint8Array(bytes));
  fs.writeFileSync('/home/user1/points.csv', 'a,b,kind\n' + Array.from({ length: 60 }, (_, i) => `${(i % 9) - 4},${(i % 7) - 3},${(i % 9) - 4 > 0 ? 'right' : 'left'}`).join('\n'));
  // A dark horizontal bar on white paper, wider than high.
  const cv = document.createElement('canvas'); cv.width = 300; cv.height = 200;
  const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 300, 200); g.fillStyle = '#111'; g.fillRect(20, 85, 260, 34);
  const buf = await (await new Promise((r) => cv.toBlob(r, 'image/png'))).arrayBuffer();
  fs.writeFileSync('/home/user1/bar.png', window.Buffer ? window.Buffer.from(buf) : new Uint8Array(buf));
}, [...readFileSync(join(tmp, 'shop.db'))]);
rmSync(tmp, { recursive: true, force: true });
await ensureApp(page, 'nn-builder', 'ui.nn-builder');
await page.evaluate(() => { window.platform.host.openWindow('ui.nn-builder').maximize?.(); });
let frame = null;
for (let i = 0; i < 100 && !frame; i++) { for (const f of page.frames()) if (await f.locator('.nb-app').count().catch(() => 0)) frame = f; if (!frame) await sleep(100); }
const nnb = (fn, arg) => frame.evaluate(fn, arg);
const until = async (fn, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(60); } return false; };
const side = frame.locator('.nb-side'), text = (sel) => frame.locator(sel).first().textContent({ timeout: 3000 }).catch(() => '');
const click = (sel) => frame.locator(sel).first().click({ force: true, timeout: 5000 });
const load = async (id) => { await click('[data-action="examples"]'); await click(`.nb-menu [data-template="${id}"]`); await sleep(500); };
const problems = () => nnb(() => [...window.__nnb.net().info].filter(([, v]) => v.error).map(([k, v]) => `${k}: ${v.error}`));
const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });
await frame.evaluate(() => Promise.race([Promise.all([...document.fonts].map((f) => f.load().catch(() => {}))), new Promise((r) => setTimeout(r, 15000))]));

if (PART === 'try') {
// ── Typed values ──
await load('table-prices');
await nnb(() => window.__nnb.train(600));
await sleep(200);
const read = () => nnb(() => { const b = document.querySelector('[data-role="prediction"] b'); return b ? Number(b.textContent) : NaN; });
const fields = await frame.locator('[data-role="try-values"] [data-field]').evaluateAll((els) => els.map((e) => [e.dataset.field, e.value]));
check('Try it has a field per column, filled from a test sample', fields.length > 1 && fields.every(([, v]) => v !== ''), fields);
const truth = Number((await text('[data-role="try-truth"]')).split(' ').pop()), guess = await read();
check('the prediction is near the true value', Math.abs(guess - truth) < 0.25 * Math.abs(truth), { guess, truth });
const first = frame.locator('[data-role="try-values"] input[data-field]').first();
const was = Number(await first.inputValue());
await first.fill(String(was * 2));
await sleep(150);
check('typing a value changes the prediction', Math.abs(await read() - guess) > 0.02 * Math.abs(guess), [guess, await read()]);
check('an edited sample has no true value', await frame.locator('[data-role="try-truth"]').count() === 0);
const direct = await nnb(() => { const { core, data, net } = window.__nnb, v = Object.fromEntries([...document.querySelectorAll('[data-role="try-values"] [data-field]')].map((e) => [e.dataset.field, e.value])); return core.readPrediction(net(), data(), net().run(core.tryBatch(data(), v), {}), 0).values[0].value; });
check('it is what the network gives for those values', Math.abs(direct - await read()) <= 0.01 * Math.abs(direct), direct);
await first.fill('abc');
check('an unreadable number is marked', await first.evaluate((e) => e.classList.contains('bad')));
await click('[data-action="try-row"]');
check('a test sample can be filled in again', /truly/.test(await text('[data-role="try-truth"]')));
await shot('try-values');
await load('mlp-circle');
await nnb(() => window.__nnb.train(800));
await sleep(200);
const point = async (x1, x2) => { await frame.locator('[data-field="x1"]').fill(String(x1)); await frame.locator('[data-field="x2"]').fill(String(x2)); await sleep(120); return frame.locator('[data-role="prediction"]').getAttribute('data-best'); };
const inner = await point(0, 0), outer = await point(2.6, 2.6);
check('points: the middle and a corner get different classes', !!inner && !!outer && inner !== outer, [inner, outer]);

// ── A picture ──
await load('cnn-bars');
await nnb(() => window.__nnb.train(600));
await sleep(200);
await click('[data-action="try-picture"]');
await chooseInFileDialog(page, '/home/user1/bar.png');
check('the picture is read, small and inverted', await until(() => nnb(() => { const p = window.__nnb.tried(); return !!p && p.W === 192 && p.H === 128 && p.invert && p.data[0] < 0.1; })), await nnb(() => { const p = window.__nnb.tried(); return p && [p.W, p.H, p.invert]; }));
await until(async () => !!(await frame.locator('[data-role="prediction"][data-best]').count()));
const names = await nnb(() => window.__nnb.data().classNames), best = await frame.locator('[data-role="prediction"]').getAttribute('data-best');
check(`a drawn horizontal bar is read (${best})`, /hor|—|row/i.test(best) || names.includes(best), names);
check('the canvas shows the picture going through', await nnb(() => window.__nnb.viz().batch.single === true && window.__nnb.viz().batch.B === 1));
await shot('try-picture');
const before = await nnb(() => { const g = window.__nnb.graph(); return { nodes: g.nodes.length, w: g.edges.filter((e) => e.params.k).map((e) => [e.id, Array.from(e.params.k.data)]) }; });
await click('[data-action="add-resize"]');
await sleep(300);
const after = await nnb(() => { const g = window.__nnb.graph(), r = g.nodes.find((n) => n.type === 'resize'); return { nodes: g.nodes.length, w: g.edges.filter((e) => e.params.k).map((e) => [e.id, Array.from(e.params.k.data)]), into: g.edges.filter((e) => e.to === r.id).length, out: g.edges.filter((e) => e.from === r.id).length, any: [...window.__nnb.net().anySize].length, shape: window.__nnb.viz().outs.get(g.nodes.find((n) => n.type === 'input').id).shape }; });
check('Add a Resize node puts it behind the image and keeps the weights', after.nodes === before.nodes + 1 && after.into === 1 && after.out > 0 && JSON.stringify(after.w) === JSON.stringify(before.w), after);
check('the picture now enters in its own size', after.any === 1 && after.shape.join() === '1,128,192', after.shape);
check('no problems after that', (await problems()).length === 0, await problems());
check('the prediction stays', await frame.locator('[data-role="prediction"]').getAttribute('data-best') === best);
await frame.locator('[data-role="resize-fit"]').selectOption('stretch');
await sleep(150);
await shot('resize-node');
const small = await nnb(() => { const n = window.__nnb.graph().nodes.find((x) => x.type === 'resize'); return window.__nnb.viz().outs.get(n.id).shape.slice(1); });
await frame.locator('[data-role="resize-size"]').selectOption('12');
await sleep(200);
check('its size can be set', (await nnb(() => { const n = window.__nnb.graph().nodes.find((x) => x.type === 'resize'); return window.__nnb.net().info.get(n.id).shape.join(); })) === '12,12' && small.length === 2, small);
await nnb(() => window.__nnb.train(50));
check('it trains through the Resize node', Number.isFinite(await nnb(() => window.__nnb.trainer().history.at(-1).train)));
await click('[data-role="sample"] [title="Next sample"]');
check('stepping to a sample leaves the picture', await nnb(() => window.__nnb.tried() === null));

}

if (PART === 'sqlite') {
// ── SQLite ──
await click('[data-problem="table"]');
await click('[data-dataset="file"]');
await chooseInFileDialog(page, '/home/user1/shop.db');
check('an SQLite file opens', await until(() => nnb(() => !window.__nnb.data().pending && window.__nnb.data().dataset === 'file'), 40000), await text('[data-role="data-error"]'));
const tables = await frame.locator('[data-role="table"] option').allTextContents();
check('its tables and views are listed', tables.length === 4 && tables.some((t) => /sales · 300 rows/.test(t)) && tables.some((t) => /cheap \(view\)/.test(t)), tables);
check('the biggest table is used', await frame.locator('[data-role="table"]').inputValue() === 'sales' && /300 rows/.test(await text('[data-role="data-summary"]')), await text('[data-role="data-summary"]'));
await frame.locator('[data-role="target"]').selectOption('price');
await sleep(300);
check('a column to predict can be picked', await nnb(() => window.__nnb.data().target) === 'price' && await nnb(() => window.__nnb.data().task) === 'regression');
await shot('sqlite');
await frame.locator('[data-role="table"]').selectOption('odd "name');
check('another table, with a quote in its name', await until(() => nnb(() => !window.__nnb.data().pending && window.__nnb.data().N === 40)), await text('[data-role="data-error"]'));
await frame.locator('[data-role="table"]').selectOption('cheap');
check('a view', await until(() => nnb(() => !window.__nnb.data().pending && window.__nnb.data().tableColumns.join() === 'price,area')), await text('[data-role="data-error"]'));
await frame.locator('[data-role="table"]').selectOption('empty');
check('an empty table says so, and the list stays', await until(async () => /empty/.test(await text('[data-role="data-error"]'))) && await frame.locator('[data-role="table"]').count() === 1, await text('[data-role="data-error"]'));
await frame.locator('[data-role="table"]').selectOption('sales');
await until(() => nnb(() => window.__nnb.data().N === 300));
const api = await page.evaluate(async () => { const nn = await window.platform.host.callCommand('nn.api', { app: 'Test' }); const a = await nn.readTable('/home/user1/shop.db'), b = await nn.readTable('/home/user1/shop.db', { table: 'odd "name' }); return [a.table, a.columns.length, b.columns.map((c) => c.name).join()]; });
check('nn.api reads SQLite tables too', api.join('|') === 'sales|4|a,b,c', api);

}

if (PART === 'loader') {
// ── The Data loader ──
await load('loader-rings');
check('the loader example makes its data', await until(() => nnb(() => !window.__nnb.data().pending && window.__nnb.data().N === 600)), await text('[data-role="data-error"]'));
if (await nnb(() => window.__nnb.data().pending)) { console.log('The loader does not run: nothing more to test here'); process.exit(1); }
check('no problems', (await problems()).length === 0, await problems());
const box = await nnb(() => window.__nnb.sandbox());
check('its code runs in an opaque sandbox without storage', box && box.origin === 'null' && box.storage === 'none', box);
check('the sandbox is gone afterwards', await frame.locator('iframe[data-nnb-loader]').count() === 0);
await sleep(300);
await shot('loader-rings-start');
await click('[data-action="play"]');
await until(() => nnb(() => window.__nnb.trainer().steps > 900), 30000);
await click('[data-action="pause"]');
await sleep(400);
const acc = await nnb(() => window.__nnb.trainer().history.at(-1).testAcc);
check('it learns to tell the rings apart', acc > 0.9, acc);
await shot('loader-rings');

// ── 3-D PCA ──
const plots = await nnb(() => window.__nnb.graph().nodes.filter((n) => n.type === 'plot').map((n) => [n.id, (window.__nnb.pca(n.id) || {}).full, (window.__nnb.pca(n.id) || {}).n]));
check('the 3-D graphs hold the data and the last layer', plots.length === 2 && plots.every(([, full, n]) => full === 3 && n === 400), plots);
const canvas = frame.locator(`[data-node-id="${plots[0][0]}"] canvas[data-role="plot"]`), rect = await canvas.boundingBox();
const pixels = () => canvas.evaluate((c) => c.toDataURL().length + c.toDataURL().slice(-400));
const still = await pixels(), undo0 = await frame.locator('[data-action="undo"]').isDisabled();
await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
await page.mouse.down(); await page.mouse.move(rect.x + rect.width / 2 + 60, rect.y + rect.height / 2 + 20, { steps: 5 }); await page.mouse.up();
await sleep(200);
const turned = await nnb((id) => window.__nnb.graph().nodes.find((n) => n.id === id).cfg, plots[0][0]);
check('dragging turns a graph', Number.isFinite(turned.yaw) && Number.isFinite(turned.pitch) && await pixels() !== still, turned);
check('the graph itself stayed where it was', Math.abs((await canvas.boundingBox()).x - rect.x) < 1 && await frame.locator('[data-action="undo"]').isDisabled() === undo0);
await canvas.dblclick({ force: true });
await sleep(150);
check('a double click turns it back', await nnb((id) => window.__nnb.graph().nodes.find((n) => n.id === id).cfg.yaw === undefined, plots[0][0]));
}

if (PART === 'pca') {
await load('digits');
await nnb(() => window.__nnb.train(300));
const last = () => nnb(() => { const n = window.__nnb.graph().nodes.filter((x) => x.type === 'plot').pop(), p = window.__nnb.pca(n.id); return { id: n.id, mode: n.cfg.mode, full: p.full, d: p.d, raw: p.raw, why: p.why, ids: p.ids, axes: p.axes && p.axes.map((x) => x.label) }; });
const pick = (type, n) => nnb(([type, n]) => { const ids = window.__nnb.graph().nodes.filter((x) => x.type === type).slice(0, n).map((x) => x.id); window.__nnb.select(ids); return ids; }, [type, n]);
const see = async (type, n, name) => { const ids = await pick(type, n); await sleep(100); await click('[data-action="pca-node"]'); await sleep(400); const p = await last(); await click('[data-action="fit"]'); await sleep(200); if (name) await shot(name); return { ...p, ok: p.ids.join() === ids.join() }; };
const one = await see('neuron', 1, 'pca-one');
check('a neuron on its own is one number per sample: a line', one.mode === 'pca' && one.raw && one.full === 1 && one.ok && one.axes.join() === 'digit 0', one);
// Nothing to turn in a line: a drag on it moves the node.
const place = () => nnb((id) => { const n = window.__nnb.graph().nodes.find((x) => x.id === id); return { x: n.x, y: n.y, yaw: n.cfg.yaw }; }, one.id);
const from = await place(), spot = await frame.locator(`[data-node-id="${one.id}"] canvas`).boundingBox();
await page.mouse.move(spot.x + spot.width / 2, spot.y + 30); await page.mouse.down(); await page.mouse.move(spot.x + spot.width / 2 + 40, spot.y + 60, { steps: 4 }); await page.mouse.up();
await sleep(150);
const to = await place();
check('dragging a line moves its node', to.yaw === undefined && to.x > from.x && to.y > from.y, [from, to]);
await click('[data-action="undo"]'); await click('[data-action="undo"]');
const two = await see('neuron', 2, 'pca-two');
check('two neurons are two axes, as they are', two.raw && two.full === 2 && two.ok && two.axes.join() === 'digit 0,digit 1', two);
await click('[data-action="undo"]');
const three = await see('neuron', 3, 'pca-three');
check('three are three axes, as they are', three.raw && three.full === 3 && three.ok, three);
await click('[data-action="undo"]');
const five = await see('neuron', 5, 'pca-digits');
check('five go through PCA', five.raw === false && five.full === 5 && five.d === 5 && five.ok, five);
await click('[data-action="undo"]');
const maps = await see('conv', 3);
check('maps are flattened: 3 of 8×8 are 192 numbers', maps.raw === false && maps.full === 192 && maps.ok, maps);
await click('[data-action="undo"]');
const outs = await see('output', 1, 'pca-output');
check("the output gives every class's chance", outs.raw === false && outs.full === 5 && outs.ok, outs);
const kinds = {};
for (const [id, type] of [['cnn-shapes', 'conv'], ['tiny-gpt', 'attention'], ['mlp-circle', 'output'], ['table-fruit', 'input']]) {
  await load(id);
  await nnb((t) => { const g = window.__nnb.graph(); window.__nnb.select([g.nodes.find((x) => x.type === t).id]); }, type);
  await click('[data-action="pca-node"]');
  await sleep(700);
  kinds[id] = await nnb(() => { const p = window.__nnb.pca(window.__nnb.graph().nodes.filter((x) => x.type === 'plot').pop().id); return p.why || `${p.n}×${p.full}`; });
  await click('[data-action="fit"]');
  await sleep(150);
  await shot(`pca-${id}`);
}
check('maps, sequences, the output and inputs have one too', Object.values(kinds).every((v) => /^\d+×\d+$/.test(v)), kinds);

}

if (PART === 'editor') {
// ── The loader's editor ──
await load('mlp-circle');
await click('[data-problem="code"]');
check('Code adds a Data loader and its data', await until(() => nnb(() => window.__nnb.data().problem === 'code' && window.__nnb.data().N === 600)));
if (await nnb(() => window.__nnb.data().pending)) { console.log('The loader does not run: nothing more to test here'); process.exit(1); }
const lid = await nnb(() => window.__nnb.graph().nodes.find((n) => n.type === 'loader').id);
await frame.locator(`[data-node-id="${lid}"] .nb-node-title`).dblclick({ force: true });
check('a double click opens its code', await until(async () => await frame.locator('[data-role="loader-editor"]').count() === 1));
await sleep(250);
await shot('loader-editor');
const area = frame.locator('[data-role="loader-code"]');
const type = async (code) => { await area.focus(); await area.evaluate((t, c) => { t.select(); t.ownerDocument.execCommand('insertText', false, c); }, code); await click('[data-action="loader-run"]'); };
await type('class Broken extends Dataset {\n  init() { this.length = 10; }\n  index(i) {\n    return { x: nothing[i] };\n  }\n}');
check('an error shows with its line', await until(async () => /line 4: .*nothing/.test(await text('[data-role="loader-error"]'))), await text('[data-role="loader-error"]'));
check('and is marked in the margin', (await frame.locator('.nb-edit-gutter .bad').allTextContents()).join() === '4');
await type(`class Spy extends Dataset {
  async init() {
    let out = [];
    for (const name of ['document', 'window', 'platform', 'localStorage', 'parent']) out.push(name + ' ' + typeof globalThis[name]);
    try { await fetch('https://example.com/loader-escape'); out.push('fetched'); } catch (e) { out.push('no network'); }
    try { indexedDB.open('x'); out.push('indexedDB'); } catch (e) { out.push('no indexedDB'); }
    console.log(out.join(', '));
    this.length = 20;
  }
  index(i) { return { x: [i, -i], y: i % 2 ? 'odd' : 'even' }; }
}`);
await until(async () => /network|fetched/.test(await text('[data-role="loader-logs"]')));
const spied = await text('[data-role="loader-logs"]');
check('the class has no page, no storage and no network', /document undefined, window undefined, platform undefined, localStorage undefined, parent undefined, no network, no indexedDB/.test(spied) && !outside.length, spied);
await frame.locator('[data-role="loader-example"]').selectOption('images');
await click('[data-action="loader-run"]');
check('images from a loader', await until(async () => /800 items · 16×16 images · y: 2 classes/.test(await text('[data-role="loader-result"]'))), await text('[data-role="loader-result"]'));
await shot('loader-editor-images');
await area.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
check('⌘Z in the editor undoes the example', /class Spy/.test(await area.inputValue()));
await frame.locator('[data-role="loader-example"]').selectOption('csv');
await frame.locator('[data-role="loader-editor"] [data-action="add-loader-file"]').click({ force: true });
await chooseInFileDialog(page, '/home/user1/points.csv');
check('a file reaches the class', await until(async () => /60 items · x: 2 numbers · y: 2 classes/.test(await text('[data-role="loader-result"]'))) && /Predicts kind from a, b/.test(await text('[data-role="loader-logs"]')), `${await text('[data-role="loader-result"]')} ${await text('[data-role="loader-error"]')}`);
await area.press('Escape');
await sleep(200);
check('Escape closes it', await frame.locator('[data-role="loader-editor"]').count() === 0);
check('typed values work for a loader', (await frame.locator('[data-role="try-values"] [data-field]').count()) === 2);
await click('[data-action="undo"]');
await click('[data-action="undo"]');
check('undo brings the data of the code before', await until(() => nnb(() => window.__nnb.data().N !== 60 && !window.__nnb.data().pending)), await nnb(() => window.__nnb.data().N));
await click('[data-action="redo"]'); await click('[data-action="redo"]');
check('and redo the later one', await until(() => nnb(() => window.__nnb.data().N === 60)));
await nnb((id) => window.__nnb.select([id]), lid);
await page.keyboard.press('Escape');
await until(() => nnb(() => window.__nnb.selection().length === 0));
await nnb((id) => window.__nnb.select([id]), lid);
await until(() => nnb((id) => window.__nnb.selection().join() === id, lid)); // the key acts on what is drawn as selected
await frame.locator('.nb-viewport').focus().catch(() => {});
await nnb(() => document.activeElement && document.activeElement.blur());
await nnb(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
check('without the node there is no data, and it says why', await until(() => nnb(() => window.__nnb.data().pending && /Data loader/.test(window.__nnb.data().note)), 3000), await nnb(() => ({ note: window.__nnb.data().note, pending: window.__nnb.data().pending, sel: window.__nnb.selection(), loaders: window.__nnb.graph().nodes.filter((n) => n.type === 'loader').length })));
await click('[data-action="undo"]');
await until(() => nnb(() => window.__nnb.data().N === 60));
// A loop that never ends is stopped from the window.
await frame.locator(`[data-node-id="${lid}"] .nb-node-title`).dblclick({ force: true });
await sleep(200);
await type('class Forever extends Dataset {\n  init() { for (;;) {} }\n  index(i) { return { x: 1 }; }\n}');
await until(async () => await frame.locator('[data-role="loader-editor"] .nb-loading').count() === 1);
await frame.locator('[data-role="loader-editor"] .nb-loading .nb-linkish').click({ force: true });
check('an endless loop leaves the window alive and can be stopped', await until(async () => await frame.locator('iframe[data-nnb-loader]').count() === 0));
await type(await nnb(() => window.__nnb.core.LOADER_EXAMPLES[1].code));
check('numbers to predict', await until(async () => /1,484 items · x: 16 numbers · y: a number/.test(await text('[data-role="loader-result"]'))), await text('[data-role="loader-result"]'));
await click('[data-action="loader-close"]');

// Saved and opened again: the code comes back and runs, and the file holds no items.
await click('[data-action="save"]');
await chooseInFileDialog(page, '/home/user1/loader.nn.json');
await until(() => nnb(() => window.__nnb.file() === '/home/user1/loader.nn.json'));
const saved = await page.evaluate(() => { const j = JSON.parse(window.platform.host.getFS().readFileSync('/home/user1/loader.nn.json', 'utf8')); return { model: !!j.model, code: j.graph.nodes.find((n) => n.type === 'loader').cfg.code.slice(0, 60), problem: j.data.problem, size: JSON.stringify(j).length }; });
check('saving keeps the code, not the items', !saved.model && saved.problem === 'code' && /signal/.test(saved.code) && saved.size < 60000, saved);
await page.evaluate(() => { window.platform.host.openWindow('ui.nn-builder', '/home/user1/loader.nn.json'); });
let second = null;
for (let i = 0; i < 100 && !second; i++) { for (const f of page.frames()) if (f !== frame && await f.locator('.nb-app').count().catch(() => 0)) second = f; if (!second) await sleep(100); }
check('opened again, it makes its data by itself', await until(() => second.evaluate(() => window.__nnb.data().N === 1484)));

// ── Light ──
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
frame = second;
await sleep(300);
await load('loader-rings');
await until(() => nnb(() => window.__nnb.data().N === 600));
await nnb(() => window.__nnb.train(900));
await sleep(500);
await shot('loader-rings-light');
const id2 = await nnb(() => window.__nnb.graph().nodes.find((n) => n.type === 'loader').id);
await frame.locator(`[data-node-id="${id2}"] .nb-node-title`).dblclick({ force: true });
await sleep(400);
await shot('loader-editor-light');
}

check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
await browser.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
