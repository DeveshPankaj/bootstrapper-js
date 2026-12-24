// Neural Network Builder's interface for other apps (nn.api: docs/public/mount/opt/apps/nn-builder/api.js)
// and Agent Arcade (docs/public/mount/opt/apps/agent-arcade) end to end:
//   - Agent Arcade without Neural Network Builder offers to install it (App Manager) and starts by
//     itself once it's installed;
//   - an app's script: create, add, fit, predict, classify, mistakes as messages, models();
//   - show(): a builder window on the app's model (live chip, its inputs, outputs and rows), one
//     window per model; training in the app moves the builder's counters; deleting a neuron in the
//     builder changes the app's network; a learning rate picked there reaches the model; Play there
//     trains on the app's rows; Save writes a file another app loads and predicts the same with;
//     that file opens in a window of its own; dispose() is reported;
//   - a table network trained in the builder loads in an app and predicts what the builder does;
//   - tables from files: a CSV through nn.fromFile (a text column as categories, text classes) and
//     an Excel workbook (deflated, as Excel writes them) through nn.readTable;
//   - Agent Arcade: Train learns (its best play gets better), Show network opens the agent live and
//     follows it, an edit in the builder shows in the arcade (one that leaves no working output
//     shows in its status until undone), Watch plays without learning, Save /
//     Reset / Load, a brain for another game is refused, every game runs, the brain comes back
//     after the window closes, one arcade window;
//   - screenshots in light and dark, no page errors.
// Screenshots: testing/screenshots/nn-api/
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-nn-api.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import zlib from 'node:zlib';
import { ensureApp } from './security/lib/harness.mjs';
import { chooseInFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/nn-api';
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
const digits = (s) => Number(String(s || '').replace(/[^\d]/g, '')) || 0;

// A zip of deflated files (enough of one for an .xlsx).
function makeZip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const body = zlib.deflateRawSync(data), nm = Buffer.from(name), local = Buffer.alloc(30), cd = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nm.length, 26);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nm.length, 28); cd.writeUInt32LE(offset, 42);
    parts.push(local, nm, body); central.push(cd, nm);
    offset += 30 + nm.length + body.length;
  }
  const cdBuf = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
// Houses: price = 2·area + 10·rooms, as a workbook with a shared-strings header.
const houseRows = [['area', 'rooms', 'price']];
for (let i = 0; i < 60; i++) { const area = 40 + ((i * 37) % 120), rooms = 1 + (i % 5); houseRows.push([area, rooms, 2 * area + 10 * rooms]); }
const cell = (j, i) => `${String.fromCharCode(65 + j)}${i + 1}`;
const sheetXml = `<worksheet><sheetData>${houseRows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => (typeof v === 'string' ? `<c r="${cell(j, i)}" t="s"><v>${j}</v></c>` : `<c r="${cell(j, i)}"><v>${v}</v></c>`)).join('')}</row>`).join('')}</sheetData></worksheet>`;
const sharedXml = `<sst>${houseRows[0].map((t) => `<si><t>${t}</t></si>`).join('')}</sst>`;
const XLSX_B64 = makeZip({ 'xl/sharedStrings.xml': Buffer.from(sharedXml), 'xl/worksheets/sheet1.xml': Buffer.from(sheetXml) }).toString('base64');
// Fruit: a banana is yellow, whatever it weighs.
let FRUIT_CSV = 'weight,color,kind\n';
for (let i = 0; i < 120; i++) { const color = ['green', 'yellow', 'red'][i % 3]; FRUIT_CSV += `${90 + ((i * 53) % 120)},${color},${color === 'yellow' ? 'banana' : 'apple'}\n`; }

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [], dialogs = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

const frameWith = (sel, test = null, timeout = 20000) => until(async () => {
  for (const f of page.frames()) {
    const loc = f.locator(sel);
    if (!(await loc.count().catch(() => 0))) continue;
    if (!test || test(await loc.first().textContent().catch(() => ''))) return f;
  }
  return null;
}, timeout);
const countFrames = async (sel, test = null) => {
  let n = 0;
  for (const f of page.frames()) {
    const loc = f.locator(sel);
    if (await loc.count().catch(() => 0) && (!test || test(await loc.first().textContent().catch(() => '')))) n++;
  }
  return n;
};
const closeWindowOf = (frame) => frame.evaluate(() => {
  const w = window.frameElement && window.frameElement.closest('.window');
  const b = w && w.querySelector('.wm-close, [title="close window"]');
  if (b) b.click();
  return !!b;
}).catch(() => false);
// Brings a window to the front, as a click on it would (Task Manager's "Show" does the same).
const raise = async (frame) => {
  await frame.evaluate(() => { const w = window.frameElement && window.frameElement.closest('.window'); if (w) window.top.platform.host.callCommand('process.focus', w.getAttribute('data-pid')); }).catch(() => {});
  await sleep(200);
};
const text = (frame, sel) => frame.locator(sel).first().textContent().catch(() => '');
const readJson = (path) => page.evaluate((p) => { try { return JSON.parse(window.platform.host.getFS().readFileSync(p, 'utf8')); } catch (_) { return null; } }, path);
// A neuron of the network (not an output), selected; then Delete as a key press in that window.
const deleteHiddenNeuron = async (frame) => {
  const id = await frame.evaluate(() => { const n = window.__nnb.graph().nodes.find((x) => x.type === 'neuron' && !x.cfg.label); if (n) window.__nnb.select([n.id]); return n && n.id; });
  await sleep(250);
  await frame.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
  await sleep(250);
  return id;
};

// ── Agent Arcade without Neural Network Builder ─────────────────────────────────────────────
check('Neural Network Builder is not installed on a new profile', !(await page.evaluate(() => !!window.platform.host.getCommand('nn.api'))));
check('installs Agent Arcade', await ensureApp(page, 'agent-arcade', 'ui.agent-arcade'));
await page.evaluate(() => window.platform.host.openWindow('ui.agent-arcade'));
let arcade = await frameWith('.aa-app');
check('Agent Arcade opens', !!arcade);
if (!arcade) { await page.screenshot({ path: `${OUT}/fail-open.png` }); process.exit(1); }
check('without the builder it offers to install it', !!(await until(() => arcade.locator('[data-role="missing"]').count())));
await page.screenshot({ path: `${OUT}/arcade-missing-dark.png` });
await arcade.locator('[data-action="install-builder"]').click({ force: true });
check('"Get Neural Network Builder" opens App Manager', !!(await until(() => page.evaluate(() => !!document.querySelector('.window[data-name="ui.pkg-manager"]')))));
await page.evaluate(() => { for (const w of document.querySelectorAll('.window[data-name="ui.pkg-manager"]')) w.querySelector('.wm-close, [title="close window"]')?.click(); });
check('installs Neural Network Builder', await ensureApp(page, 'nn-builder', 'ui.nn-builder'));
check('the arcade starts by itself once the builder is there', !!(await until(() => arcade.locator('.aa-stage canvas').count())));
const nnMeta = await page.evaluate(() => { const c = window.platform.host.getCommand('nn.api'); return c && { callable: c.meta.callable, title: c.meta.title || null }; });
check('nn.api is registered, not as something to launch', nnMeta && nnMeta.callable === false && !nnMeta.title, JSON.stringify(nnMeta));

// ── An app's script ─────────────────────────────────────────────────────────────────────────
const api1 = await page.evaluate(async () => {
  const nn = window.platform.host.callCommand('nn.api', { app: 'Test App' });
  const out = { version: nn.version, activations: nn.activations.length, limits: nn.limits };
  const m = nn.create({ name: 'Line', inputs: ['x'], outputs: ['y'], hidden: [8] });
  for (let i = 0; i < 200; i++) { const x = (i / 200) * 4 - 2; m.add({ x, y: 2 * x + 1 }); }
  out.fit = await m.fit({ epochs: 80 });
  out.p = m.predict({ x: 0.5 });
  out.many = m.predict([{ x: 0 }, { x: 1 }]);
  const c = nn.create({ name: 'Side', inputs: ['a', 'b'], classes: ['left', 'right'], hidden: [6] });
  for (let i = 0; i < 300; i++) { const a = Math.sin(i * 1.7) , b = Math.cos(i * 2.3); c.add({ a, b }, a + b > 0 ? 'right' : 'left'); }
  out.cls = await c.fit({ epochs: 60 });
  out.cp = c.predict({ a: 0.6, b: 0.3 });
  try { m.predict({ z: 1 }); } catch (e) { out.err = e.message; }
  try { nn.create({ inputs: [] }); } catch (e) { out.err2 = e.message; }
  out.models = nn.models().map((x) => x.name);
  out.others = window.platform.host.callCommand('nn.api', { app: 'Another App' }).models().length;
  c.dispose();
  window.__testModel = m;
  return out;
});
check('nn.api answers with version 1 and its limits', api1.version === 1 && api1.activations > 10 && api1.limits.inputs === 64, JSON.stringify(api1.limits));
check('a model learns y = 2x + 1 from rows it was given', Math.abs(api1.p - 2) < 0.2, `predicts ${api1.p} (rmse ${api1.fit.rmse})`);
check('a list of rows gives a list of predictions', Array.isArray(api1.many) && Math.abs(api1.many[1] - 3) < 0.25, JSON.stringify(api1.many));
check('a classifier learns, with labels and probabilities', api1.cls.accuracy > 0.9 && api1.cp.label === 'right' && api1.cp.probs.length === 2, JSON.stringify(api1.cp));
check('mistakes come back as messages', /no x/.test(api1.err) && /inputs/.test(api1.err2), `${api1.err} | ${api1.err2}`);
check("models() lists an app's own models only", api1.models.join() === 'Line,Side' && api1.others === 0, JSON.stringify(api1.models));

// ── show(): the builder on the app's model ──────────────────────────────────────────────────
await page.evaluate(() => window.__testModel.show());
let live = await frameWith('[data-role="live-chip"]', (t) => /Test App/.test(t));
check('show() opens the network in Neural Network Builder', !!live);
if (live) {
  await sleep(600);
  const chip = await text(live, '[data-role="live-chip"]');
  check('the window says which app feeds it', /Live · Test App/.test(chip), chip);
  check('its title is the model', await page.evaluate(() => [...document.querySelectorAll('.window[data-name="ui.nn-builder"]')].some((w) => /Line — Neural Network Builder/.test(w.textContent))));
  check('the Data section lists its inputs, outputs and rows', /x/.test(await text(live, '[data-role="app-inputs"]')) && /y/.test(await text(live, '[data-role="app-outputs"]')) && digits(await text(live, '[data-role="app-rows"]')) === 200);
  check('Examples, New and Open are gone; Save stays', !(await live.locator('[data-action="examples"]').count()) && !(await live.locator('[data-action="new"]').count()) && !(await live.locator('[data-action="open"]').count()) && (await live.locator('[data-action="save"]').count()) === 1);
  await page.evaluate(() => window.__testModel.show());
  await sleep(900);
  check('show() again keeps to one window', (await countFrames('[data-role="live-chip"]', (t) => /Test App/.test(t))) === 1);

  const before = await live.evaluate(() => window.__nnb.trainer().steps);
  await page.evaluate(() => window.__testModel.fit({ epochs: 20 }));
  await sleep(700);
  const shown = digits(await text(live, '[data-status="step"] .mono'));
  check('training in the app moves the builder', shown > before, `${before} → ${shown}`);

  const n0 = await page.evaluate(() => window.__testModel.size.neurons);
  await deleteHiddenNeuron(live);
  const n1 = await page.evaluate(() => window.__testModel.size.neurons);
  check("deleting a neuron in the builder changes the app's network", n1 === n0 - 1, `${n0} → ${n1} neurons`);
  check('the app goes on predicting with the edited network', await page.evaluate(() => Number.isFinite(window.__testModel.predict({ x: 1 }))));

  await live.locator('select[data-role="lr"]').selectOption('0.003');
  check('a learning rate picked in the builder reaches the model', (await page.evaluate(() => window.__testModel.settings.lr)) === 0.003);
  const s0 = await page.evaluate(() => window.__testModel.steps);
  await live.locator('[data-action="play"]').click({ force: true });
  await sleep(900);
  await live.locator('[data-action="pause"]').click({ force: true });
  check("Play in the builder trains on the app's rows", (await page.evaluate(() => window.__testModel.steps)) > s0 + 10);
  await page.screenshot({ path: `${OUT}/builder-on-app-model-dark.png` });

  await live.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, ctrlKey: true, bubbles: true })));
  try { await chooseInFileDialog(page, '/home/user1/line.nn.json'); } catch (e) { check('Save shows the file dialog', false, e.message); }
  await sleep(300);
  const savedJ = await readJson('/home/user1/line.nn.json');
  check('Save writes the model with its inputs and the app that made it', savedJ && savedJ.model && savedJ.model.app === 'Test App' && savedJ.data.dataset === 'app' && savedJ.model.schema.columns.length === 1, savedJ && JSON.stringify(savedJ.model).slice(0, 160));
  const same = await page.evaluate(async () => {
    const nn = window.platform.host.callCommand('nn.api', { app: 'Another App' });
    const m = await nn.load('/home/user1/line.nn.json');
    const r = [m.predict({ x: 1 }), window.__testModel.predict({ x: 1 }), m.app];
    m.dispose();
    return r;
  });
  check('another app loads that file and predicts the same', Math.abs(same[0] - same[1]) < 1e-4 && same[2] === 'Another App', JSON.stringify(same));

  await page.evaluate(() => window.platform.host.openWindow('ui.nn-builder', '/home/user1/line.nn.json'));
  const ownedWin = await frameWith('[data-role="live-chip"]', (t) => /From Test App/.test(t));
  check('the file opens in a window of its own, as the app’s model', !!ownedWin);
  if (ownedWin) {
    check('it has no rows there', digits(await text(ownedWin, '[data-role="app-rows"]')) === 0);
    await ownedWin.locator('[data-action="step"]').click({ force: true });
    check('stepping explains that the rows stayed with the app', /rows/i.test(await text(ownedWin, '.nb-toast')));
    await closeWindowOf(ownedWin);
  }

  await page.evaluate(() => window.__testModel.dispose());
  check('dispose() shows in the builder', !!(await until(async () => /Closed/.test(await text(live, '[data-role="live-chip"]')))));
  await closeWindowOf(live);
}

// ── A table network from the builder, used by an app ────────────────────────────────────────
await page.evaluate(() => window.platform.host.openNewWindow('ui.nn-builder'));
const tableWin = await until(async () => {
  for (const f of page.frames()) if (await f.locator('.nb-app').count().catch(() => 0) && !(await f.locator('[data-role="live-chip"]').count().catch(() => 0))) return f;
  return null;
});
check('a builder window of its own opens', !!tableWin);
if (tableWin) {
  await tableWin.evaluate(() => window.__nnb.loadTemplate('table-prices'));
  await sleep(500);
  await tableWin.evaluate(() => window.__nnb.train(400));
  await tableWin.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, ctrlKey: true, shiftKey: true, bubbles: true })));
  try { await chooseInFileDialog(page, '/home/user1/prices.nn.json'); } catch (e) { check('Save As shows the file dialog', false, e.message); }
  await sleep(300);
  const pj = await readJson('/home/user1/prices.nn.json');
  check('a table network is saved with what its inputs are', pj && pj.model && pj.model.schema && pj.model.schema.columns.length > 1 && pj.data.dataset === 'prices', pj && JSON.stringify(pj.model && pj.model.schema).slice(0, 200));
  if (pj && pj.model) {
    const row = {};
    for (const c of pj.model.schema.columns) if (!(c.col in row)) row[c.col] = c.cat != null ? c.cat : c.mean;
    const app = await page.evaluate(async (r) => {
      const nn = window.platform.host.callCommand('nn.api', { app: 'Pricing App' });
      const m = await nn.load('/home/user1/prices.nn.json');
      const v = m.predict(r);
      m.dispose();
      return v;
    }, row);
    const own = await tableWin.evaluate((r) => {
      const C = window.__nnb.core, d = window.__nnb.data(), res = window.__nnb.net().run(C.rowsBatch(d, [C.encodeRow(d, r)]), {});
      return res.preds[0].data[0] * d.yScale.sd + d.yScale.mean;
    }, row);
    check('an app loads it and predicts what the builder does', Number.isFinite(app) && Math.abs(app - own) <= Math.abs(own) * 1e-4 + 1e-6, `${app} vs ${own}`);
  }
  await closeWindowOf(tableWin);
}

// ── Tables from files ───────────────────────────────────────────────────────────────────────
const tables = await page.evaluate(async ({ csv, xlsx }) => {
  const fs = window.platform.host.getFS();
  fs.writeFileSync('/home/user1/fruit-test.csv', csv);
  fs.writeFileSync('/home/user1/houses-test.xlsx', window.Buffer.from(xlsx, 'base64'));
  const nn = window.platform.host.callCommand('nn.api', { app: 'Table App' });
  const out = {};
  try {
    const fruit = await nn.fromFile('/home/user1/fruit-test.csv', { target: 'kind' });
    Object.assign(out, { fruitTask: fruit.task, fruitInputs: fruit.inputs, fruitClasses: fruit.outputs, fruitRows: fruit.rows });
    out.fruitFit = await fruit.fit({ epochs: 80 });
    out.fruitP = [fruit.predict({ weight: 130, color: 'yellow' }).label, fruit.predict({ weight: 130, color: 'red' }).label];
    fruit.dispose();
  } catch (e) { out.fruitErr = e.message; }
  try {
    const t = await nn.readTable('/home/user1/houses-test.xlsx');
    out.cols = t.columns.map((c) => c.name);
    const houses = nn.table(t, { target: 'price', hidden: [] });
    out.housesTask = houses.task;
    out.housesFit = await houses.fit({ epochs: 300 });
    out.housesP = houses.predict({ area: 100, rooms: 3 });
    houses.dispose();
  } catch (e) { out.housesErr = e.message; }
  try { await nn.readTable('home/user1/houses-test.xlsx'); } catch (e) { out.relErr = e.message; }
  return out;
}, { csv: FRUIT_CSV, xlsx: XLSX_B64 });
check('a CSV becomes a classifier, its text column as categories', tables.fruitTask === 'classify' && tables.fruitClasses.join() === 'apple,banana' && tables.fruitRows === 120 && tables.fruitInputs.join() === 'weight,color', tables.fruitErr || JSON.stringify([tables.fruitTask, tables.fruitClasses, tables.fruitInputs, tables.fruitRows]));
check('it learns and predicts classes by name', tables.fruitFit && tables.fruitFit.accuracy > 0.95 && tables.fruitP.join() === 'banana,apple', tables.fruitErr || JSON.stringify([tables.fruitFit && tables.fruitFit.accuracy, tables.fruitP]));
check('an Excel workbook reads as a table', tables.cols && tables.cols.join() === 'area,rooms,price' && tables.housesTask === 'regression', tables.housesErr || JSON.stringify(tables.cols));
check('a network on it predicts in the target’s own units', Math.abs(tables.housesP - 230) < 230 * 0.03, tables.housesErr || `${tables.housesP} for 230 (rmse ${tables.housesFit && tables.housesFit.rmse})`);
check('readTable wants an absolute path', /absolute path/.test(tables.relErr || ''), tables.relErr);

// ── Agent Arcade ────────────────────────────────────────────────────────────────────────────
arcade = await frameWith('.aa-stage');
check('the arcade shows a game', !!arcade);
if (arcade) {
  const arc = (fn, arg) => arcade.evaluate(fn, arg);
  await raise(arcade);
  await arcade.locator('[data-game="paddle"]').click({ force: true });
  await until(() => arc(() => { const s = window.__arcade.slot(); return s && s.id === 'paddle'; }));
  const g0 = await arc(() => window.__arcade.greedy(5));
  check('an untrained agent shows how to start', (await arcade.locator('[data-role="intro"]').count()) === 1);
  await arcade.locator('[data-action="start"]').click({ force: true });
  await sleep(2500);
  const m1 = digits(await text(arcade, '[data-role="moves"]'));
  check('Train plays fast in the window', m1 > 500, `${m1} moves in 2.5 s`);
  check('the status says what it does', /Gathering experience|Learning/.test(await text(arcade, '[data-role="status"]')), await text(arcade, '[data-role="status"]'));
  await arcade.locator('[data-action="pause"]').click({ force: true });
  const t0 = Date.now();
  const st = await arc(() => window.__arcade.train(24000));
  const g1 = await arc(() => window.__arcade.greedy(5));
  check('training makes it play better', g1 > Math.max(5, g0 * 2), `best play ${g0} → ${g1} returns after ${st.steps} moves (${((Date.now() - t0) / 1000).toFixed(1)} s for 24000)`);
  await sleep(400);
  check('the score chart and stats follow', digits(await text(arcade, '[data-role="episodes"]')) > 5 && /\d/.test(await text(arcade, '[data-role="average"]')));
  await arcade.locator('[data-action="play"]').click({ force: true });
  await sleep(1200);
  await page.screenshot({ path: `${OUT}/arcade-paddle-dark.png` });

  await arcade.locator('[data-action="show-network"]').click({ force: true });
  const agentWin = await frameWith('[data-role="live-chip"]', (t) => /Agent Arcade/.test(t));
  check('Show network opens the agent in the builder, live', !!agentWin);
  if (agentWin) {
    check('the builder shows its actions and how it plays', /left/.test(await text(agentWin, '[data-role="app-outputs"]')) && digits(await text(agentWin, '[data-role="agent-episodes"]')) > 0);
    const a0 = digits(await text(agentWin, '[data-role="agent-steps"]'));
    await sleep(1500);
    const a1 = digits(await text(agentWin, '[data-role="agent-steps"]'));
    check('while it trains, the builder follows', a1 > a0, `${a0} → ${a1}`);
    await agentWin.locator('[data-action="play"]').click({ force: true });
    check("the builder's Play explains that the arcade trains it", /plays/.test(await text(agentWin, '.nb-toast')));
    await page.screenshot({ path: `${OUT}/arcade-and-builder-dark.png` });
    const size0 = await text(arcade, '[data-role="brain-size"]');
    await deleteHiddenNeuron(agentWin);
    await sleep(700);
    const size1 = await text(arcade, '[data-role="brain-size"]');
    check('an edit in the builder shows in the arcade', size0 !== size1 && /26 neurons/.test(size1), `${size0} → ${size1}`);
    const b0 = digits(await text(arcade, '[data-role="moves"]'));
    await sleep(1000);
    check('and it goes on playing with the edited brain', digits(await text(arcade, '[data-role="moves"]')) > b0 && !errors.length, errors.join(' | '));

    // An edit that leaves the network without a working output: the arcade says so (it plays at
    // random and doesn't learn), and an undo in the builder clears it, also while paused.
    const cut = await agentWin.evaluate(() => {
      const g = window.__nnb.graph(), out = g.nodes.find((n) => n.type === 'output');
      const ids = g.edges.filter((e) => e.to === out.id).map((e) => e.id);
      window.__nnb.select(ids);
      return ids.length;
    });
    await sleep(250);
    await agentWin.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
    await sleep(700);
    const broken = await text(arcade, '[data-role="status"]');
    check('a network left without a working output: the arcade says so', cut > 0 && /Playing at random, not learning/.test(broken) && /Connect what the network predicts/.test(broken) && (await arcade.locator('[data-role="status"].error').count()) === 1, broken);
    const l0 = await arc(() => window.__arcade.slot().agent.stats.learnSteps);
    await sleep(600);
    check('and it really stops learning', (await arc(() => window.__arcade.slot().agent.stats.learnSteps)) === l0);
    await raise(arcade);
    await page.screenshot({ path: `${OUT}/arcade-broken-network-dark.png` });
    await arc(() => window.__arcade.setRunning(false));
    await sleep(300);
    await agentWin.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true })));
    await sleep(500);
    const fixed = await text(arcade, '[data-role="status"]');
    check('an undo in the builder clears it, also while the arcade is paused', fixed === 'Paused' && (await arcade.locator('[data-role="status"].error').count()) === 0, fixed);
    await arc(() => window.__arcade.setRunning(true));
    await sleep(300);
  }
  await raise(arcade);
  await arcade.locator('[data-action="pause"]').click({ force: true });
  check('the arcade pauses', !(await arc(() => window.__arcade.running())));

  await arcade.locator('[data-mode="watch"]').click({ force: true });
  await sleep(1500);
  const watch = await arc(() => { const s = window.__arcade.slot(); return { ticks: s.watch.ticks, games: s.watchScores.length, training: s.agent.training }; });
  check('Watch plays its best, without learning', /Watching/.test(await text(arcade, '[data-role="status"]')) && (watch.ticks > 20 || watch.games > 0) && watch.training === false, JSON.stringify(watch));
  await page.screenshot({ path: `${OUT}/arcade-watch-dark.png` });
  await arcade.locator('[data-action="pause"]').click({ force: true });
  await arcade.locator('[data-mode="train"]').click({ force: true });
  await arcade.locator('[data-action="pause"]').click({ force: true });

  // Its best play on fixed games now (paused, so the brain stays as saved): Load must give it back.
  const gs = await arc(() => (window.__arcade.running() ? null : window.__arcade.greedy(5)));
  await arcade.locator('[data-action="save-brain"]').click({ force: true });
  try { await chooseInFileDialog(page, '/home/user1/paddle-brain.nn.json'); } catch (e) { check('Save shows the file dialog', false, e.message); }
  await sleep(300);
  const brain = await readJson('/home/user1/paddle-brain.nn.json');
  check('Save writes the brain with how far it got', brain && brain.model && brain.model.agent && brain.model.agent.steps > 20000, brain && JSON.stringify(brain.model.agent));
  await arcade.locator('[data-action="reset"]').click({ force: true });
  await arcade.locator('[data-action="reset"]').click({ force: true });
  await sleep(400);
  check('Reset (asked twice) starts a brain that knows nothing', digits(await text(arcade, '[data-role="moves"]')) === 0 && (await text(arcade, '[data-role="epsilon"]')) === '100%');
  await arcade.locator('[data-action="load-brain"]').click({ force: true });
  try { await chooseInFileDialog(page, '/home/user1/paddle-brain.nn.json'); } catch (e) { check('Load shows the file dialog', false, e.message); }
  await sleep(500);
  const gl = await arc(() => window.__arcade.greedy(5));
  // greedy() plays the same seeded games, so the brain that comes back plays them as it did when saved
  // (saved weights are rounded to 6 decimals). How well it had learned by then varies from run to run.
  check('Load brings the saved brain back', digits(await text(arcade, '[data-role="moves"]')) > 20000 && gs !== null && Math.abs(gl - gs) <= Math.max(1, gs * 0.2), `best play ${gs} when saved, ${gl} loaded`);

  await arcade.locator('[data-game="racer"]').click({ force: true });
  await until(() => arc(() => { const s = window.__arcade.slot(); return s && s.id === 'racer'; }));
  await arcade.locator('[data-action="load-brain"]').click({ force: true });
  try { await chooseInFileDialog(page, '/home/user1/paddle-brain.nn.json'); } catch (_) { /* reported below */ }
  check("a brain for another game is refused, saying which game it's for", !!(await until(async () => /brain for Paddle/.test(await text(arcade, '.aa-toast')), 4000)), await text(arcade, '.aa-toast'));

  for (const id of ['worm', 'racer']) {
    await arcade.locator(`[data-game="${id}"]`).click({ force: true });
    await until(() => arc((g) => { const s = window.__arcade.slot(); return s && s.id === g; }, id));
    const r = await arc(() => { try { const s = window.__arcade.train(3000); return { ok: true, episodes: s.episodes }; } catch (e) { return { ok: false, e: e.message }; } });
    await arcade.locator('[data-action="play"]').click({ force: true });
    await sleep(900);
    const drawn = await arc(() => { const c = document.querySelector('[data-role="game"]'); const g = c.getContext('2d'), d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4 * 97) if (d[i]) n++; return n; });
    check(`${id} plays, learns and draws`, r.ok && r.episodes > 0 && drawn > 50, JSON.stringify(r));
    await page.screenshot({ path: `${OUT}/arcade-${id}-dark.png` });
    await arcade.locator('[data-action="pause"]').click({ force: true });
  }

  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
  await sleep(500);
  await arcade.locator('[data-game="paddle"]').click({ force: true });
  await sleep(300);
  await arcade.locator('[data-action="play"]').click({ force: true });
  await sleep(900);
  await page.screenshot({ path: `${OUT}/arcade-paddle-light.png` });
  await arcade.locator('[data-action="pause"]').click({ force: true });
  const movesAtClose = digits(await text(arcade, '[data-role="moves"]'));
  const builderOpen = await frameWith('[data-role="live-chip"]', (t) => /Agent Arcade/.test(t), 2000);

  await closeWindowOf(arcade);
  await sleep(900);
  const auto = await readJson('/home/user1/.local/share/agent-arcade/paddle.nn.json');
  check('closing the window keeps the brain', auto && auto.model && auto.model.agent && auto.model.agent.steps === movesAtClose, auto && `${auto.model.agent.steps} vs ${movesAtClose}`);
  if (builderOpen) check('the builder says the arcade has closed the network', /Closed/.test(await text(builderOpen, '[data-role="live-chip"]')));
  await page.evaluate(() => window.platform.host.openWindow('ui.agent-arcade'));
  arcade = await frameWith('.aa-stage');
  const back = arcade && await until(() => arcade.evaluate(() => { const s = window.__arcade.slot(); return s && s.id === 'paddle' && s.agent.stats.steps; }));
  check('the brain comes back next time, with its scores', back === movesAtClose && digits(await text(arcade, '[data-role="episodes"]')) > 5, `${back} moves`);
  await page.evaluate(() => window.platform.host.openWindow('ui.agent-arcade'));
  await sleep(800);
  check('opening the arcade again brings its window to the front', (await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.agent-arcade"]').length)) === 1);
}

check('no page errors', !errors.length, errors.join(' | '));
check('no native dialogs', !dialogs.length, dialogs.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
