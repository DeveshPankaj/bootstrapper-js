// Neural Network Builder (docs/public/mount/opt/apps/nn-builder, command ui.nn-builder) end to end:
//   - installs from the registry, opens, lists every example network;
//   - "y = m·x + b" learns m ≈ 0.6 and b ≈ 0.4, shown live in the inspector; a frozen bias stays put;
//   - the palette adds nodes; dragging from a port draws an edge, a bad one is refused with a reason,
//     letting go on empty canvas offers nodes to add and connect;
//   - two neurons on one graph draw two lines in two colors;
//   - activations (SwiGLU gives every edge a gate weight; PAU shows six learnable parameters),
//     edge functions (a sine edge shows its curve on the canvas), formulas (parameters found,
//     a bad formula explained);
//   - conv neurons: three kernel slices (a 3×3×3 kernel), a preset, freezing; the image example
//     trains past 90% accuracy and the graph steps through samples;
//   - Delete, undo and redo; Save As / New / Open through the system file dialog; a new window
//     restores the last session; switching the problem swaps the inputs;
//   - a learning rate that's far too high stops training with a message;
//   - loops: a looped neuron fits a V and fits worse at one pass; an edge drawn back makes a loop edge;
//     a gate in a loop learns to run more passes for some points;
//   - transformers: reverse learns and Generate writes the answer; tiny GPT learns the tales, draws
//     attention, writes text, and training it leaves frames short;
//   - tables: prices trains, another target column, a CSV and a text file from the file dialog;
//     California housing downloads (MNIST too with NNB_MNIST=1);
//   - a hostile file (markup in names, code in formulas) shows as text and runs nothing;
//   - light and dark screenshots, no page errors.
// Screenshots: testing/screenshots/nn-builder/
// Usage: BASE_URL=http://localhost:8090 [NNB_MNIST=1] node testing/scripts/test-nn-builder.mjs
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { chooseInFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/nn-builder';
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

// ── install and open ─────────────────────────────────────────────────────────
check('installs from the registry', await ensureApp(page, 'nn-builder', 'ui.nn-builder'));
const meta = await page.evaluate(() => { const c = window.platform.host.getCommand('ui.nn-builder'); return c && { callable: c.meta.callable, title: c.meta.title }; });
check('registers ui.nn-builder as a window app', meta && meta.callable === true && meta.title === 'Neural Network Builder', JSON.stringify(meta));

const findFrame = async (exclude = []) => until(async () => {
  for (const f of page.frames()) if (!exclude.includes(f) && await f.locator('.nb-app').count().catch(() => 0)) return f;
  return null;
}, 20000);
await page.evaluate(() => window.platform.host.openWindow('ui.nn-builder'));
let frame = await findFrame();
check('opens a window', !!frame);
if (!frame) { await page.screenshot({ path: `${OUT}/fail-open.png` }); process.exit(1); }
await sleep(600);
const nnb = (fn, arg) => frame.evaluate(fn, arg);
check('starts with an example network', await nnb(() => window.__nnb.graph().nodes.length > 5));

const center = async (sel) => { const b = await frame.locator(sel).first().boundingBox(); return b && [b.x + b.width / 2, b.y + b.height / 2]; };
const dragFromPort = async (fromId, to) => {
  const [sx, sy] = await center(`.nb-node[data-node-id="${fromId}"] .nb-port.out`);
  const [tx, ty] = typeof to === 'string' ? await center(`.nb-node[data-node-id="${to}"]`) : to;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(sx + ((tx - sx) * i) / 8, sy + ((ty - sy) * i) / 8);
  await page.mouse.up();
  await sleep(150);
};
const clickNode = (id) => frame.locator(`.nb-node[data-node-id="${id}"] .nb-node-title, .nb-node[data-node-id="${id}"] .nb-plot-head`).first().click({ force: true });
const toastText = () => frame.locator('.nb-toast').textContent().catch(() => '');
const loadExample = async (id) => {
  await frame.click('[data-action="examples"]', { force: true });
  await frame.locator(`.nb-menu [data-template="${id}"]`).click({ force: true });
  await sleep(400);
};
const play = async (stop) => {
  await frame.click('[data-action="play"]', { force: true });
  const ok = await until(() => nnb(stop), 30000);
  if (await frame.locator('[data-action="pause"]').count()) await frame.click('[data-action="pause"]', { force: true });
  await sleep(200);
  return ok;
};

// ── examples ─────────────────────────────────────────────────────────────────
await frame.click('[data-action="examples"]', { force: true });
const templates = await frame.locator('.nb-menu [data-template]').count();
const expected = await nnb(() => window.__nnb.core.TEMPLATES.length);
check('lists every example network', templates === expected && templates >= 10, `${templates} of ${expected}`);
await frame.locator('.nb-menu [data-template="line"]').click({ force: true });
await sleep(400);
check('loads "y = m·x + b"', await nnb(() => window.__nnb.graph().nodes.map((n) => n.type).join(',') === 'input,neuron,output,plot,note'));

// ── y = m·x + b learns m and b ───────────────────────────────────────────────
const lineOk = await play(() => window.__nnb.trainer().steps > 1500);
const mb = await nnb(() => { const g = window.__nnb.graph(); const n = g.nodes.find((x) => x.type === 'neuron'); const e = g.edges.find((x) => x.to === n.id); return { m: e.params.w.data[0], b: n.params.b.data[0], id: n.id }; });
check('trains when Play is pressed', !!lineOk);
check('learns the slope m and the intercept b of the line', Math.abs(mb.m - 0.6) < 0.06 && Math.abs(mb.b - 0.4) < 0.06, JSON.stringify(mb));
await clickNode(mb.id);
await sleep(300);
const live = await frame.locator('[data-role="live-formula"]').textContent().catch(() => '');
check('shows the neuron as a live formula', /^y = 0\.[56]\d*·x \+ 0\.[34]\d*$/.test(live), live);
await frame.locator('.nb-param').filter({ hasText: 'bias b' }).locator('[data-action="freeze"]').click({ force: true });
const bBefore = await nnb((id) => window.__nnb.graph().nodes.find((n) => n.id === id).params.b.data[0], mb.id);
await nnb((id) => { window.__nnb.graph().nodes.find((n) => n.id === id).params.b.data[0] = 0; }, mb.id);
await nnb(() => window.__nnb.train(200));
const bAfter = await nnb((id) => { const r = window.__nnb.graph().nodes.find((n) => n.id === id).params.b; return { v: r.data[0], learnable: r.learnable }; }, mb.id);
check('a frozen parameter stays where it is set', bAfter.learnable === false && bAfter.v === 0, `${bBefore} → ${JSON.stringify(bAfter)}`);
await page.screenshot({ path: `${OUT}/line-dark.png` });

// ── adding and connecting nodes ──────────────────────────────────────────────
const count = () => nnb(() => ({ nodes: window.__nnb.graph().nodes.length, edges: window.__nnb.graph().edges.length }));
const c0 = await count();
await frame.click('[data-preset="relu"]', { force: true });
await sleep(200);
const relu = await nnb(() => window.__nnb.selection()[0]);
check('the palette adds a node and selects it', (await count()).nodes === c0.nodes + 1 && /^n\d+$/.test(relu || ''), relu);
await nnb((id) => { const n = window.__nnb.graph().nodes.find((x) => x.id === id); n.x = 330; n.y = 330; }, relu);
await frame.click('[data-action="new"]', { force: true }).catch(() => {}); // re-render (then undo it)
await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
await sleep(300);
check('undo brings back the network after New', (await count()).nodes === c0.nodes + 1);
await frame.click('[data-action="fit"]', { force: true });
await sleep(300);
await dragFromPort('n1', relu);
check('dragging from a port to a node draws an edge', await nnb((id) => window.__nnb.graph().edges.some((e) => e.from === 'n1' && e.to === id), relu));
await dragFromPort(relu, 'n1');
check('a bad edge is refused, with the reason', /Inputs come from the dataset/.test(await toastText()), await toastText());

// Two neurons on one graph: two lines, two colors.
const plotId = await nnb(() => window.__nnb.graph().nodes.find((n) => n.type === 'plot').id);
await dragFromPort(relu, plotId);
await sleep(400);
const legend = await frame.locator(`.nb-node[data-node-id="${plotId}"] .nb-legend-item`).count();
const strokes = await frame.locator('.nb-edge.role-probe .nb-edge-line').evaluateAll((els) => els.map((e) => e.style.stroke));
check('a second connection to a graph adds a second series', legend === 2 && new Set(strokes).size === 2, `${legend} ${strokes}`);
const colors = await frame.locator(`.nb-node[data-node-id="${plotId}"] canvas[data-role="plot"]`).evaluate((cv) => {
  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let blue = 0, orange = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (Math.abs(d[i] - 61) < 12 && Math.abs(d[i + 1] - 139) < 12 && Math.abs(d[i + 2] - 253) < 12) blue++;
    if (Math.abs(d[i] - 240) < 12 && Math.abs(d[i + 1] - 140) < 12 && Math.abs(d[i + 2] - 46) < 12) orange++;
  }
  return { blue, orange };
});
check('the graph draws both lines, each in its own color', colors.blue > 40 && colors.orange > 40, JSON.stringify(colors));

// Letting go on empty canvas offers nodes to add, connected.
const vp = await frame.locator('[data-role="canvas"]').boundingBox();
await dragFromPort(relu, [vp.x + vp.width - 60, vp.y + 50]);
const addMenu = await frame.locator('.nb-menu.kind-add .nb-menu-head').textContent().catch(() => '');
check('letting go on empty canvas offers nodes to add', /Add and connect/.test(addMenu), addMenu);
await frame.locator('.nb-menu [data-menu="linear"]').click({ force: true });
await sleep(200);
check('the node added there is connected', await nnb((id) => { const g = window.__nnb.graph(); const n = g.nodes[g.nodes.length - 1]; return n.cfg.act === 'linear' && g.edges.some((e) => e.from === id && e.to === n.id); }, relu));

// ── activations and edge functions ───────────────────────────────────────────
await clickNode(relu);
await sleep(200);
await frame.selectOption('select[data-role="activation"]', 'swiglu');
await sleep(300);
check('SwiGLU gives each incoming edge a gate weight', await nnb((id) => { const g = window.__nnb.graph(); return g.edges.filter((e) => e.to === id).every((e) => e.params.v && e.params.w); }, relu));
check('the node shows its activation', (await frame.locator(`.nb-node[data-node-id="${relu}"] .nb-node-title`).textContent()) === 'SwiGLU');
await frame.selectOption('select[data-role="activation"]', 'pau');
await sleep(300);
check('a rational activation shows its six learnable parameters', (await frame.locator('.nb-section').filter({ hasText: 'Activation' }).locator('.nb-param').count()) === 6);
check('the activation curve is drawn', await frame.locator('canvas[data-role="activation-curve"]').count() === 1);
const glyphs0 = await frame.locator('[data-edge-glyph]').count();
await frame.locator('.nb-edge-item select').first().selectOption('sine');
await sleep(300);
check('a sine edge shows its curve on the canvas', (await frame.locator('[data-edge-glyph]').count()) === glyphs0 + 1);
await frame.locator('[data-edge-glyph]').last().click({ force: true });
await sleep(300);
const edgeInsp = await frame.locator('.nb-inspector-body').getAttribute('data-inspect');
check('clicking an edge picture selects the edge', /^e\d+$/.test(edgeInsp || '') && await frame.locator('canvas[data-role="edge-curve"]').count() === 1, edgeInsp);
check('the sine edge lists a, ω and φ', (await frame.locator('.nb-param-name').allTextContents()).join(',') === 'a,ω,φ', (await frame.locator('.nb-param-name').allTextContents()).join(','));

// ── formulas ─────────────────────────────────────────────────────────────────
await loadExample('formula');
const fId = await nnb(() => window.__nnb.graph().nodes.find((n) => n.type === 'formula').id);
await clickNode(fId);
await sleep(200);
check('a formula node lists the names it learns', (await frame.locator('.nb-param-name').allTextContents()).join(',') === 'a,b,c');
await frame.fill('[data-role="formula"]', 'a*sin(');
await frame.press('[data-role="formula"]', 'Enter');
await sleep(300);
check('a broken formula is explained on the node', /ends too early/.test(await frame.locator('.nb-error').textContent().catch(() => '')) && await frame.locator(`.nb-node[data-node-id="${fId}"] .nb-badge`).count() === 1);
await frame.fill('[data-role="formula"]', 'a*sin(b*x + c) + d');
await frame.press('[data-role="formula"]', 'Enter');
await sleep(300);
check('a fixed formula picks up its new parameter', (await frame.locator('.nb-param-name').allTextContents()).join(',') === 'a,b,c,d' && await frame.locator('.nb-error').count() === 0);
const fitOk = await play(() => window.__nnb.trainer().history.length > 3 && window.__nnb.trainer().history.at(-1).test < 0.03);
check('the formula fits the sine', !!fitOk, String(await nnb(() => window.__nnb.trainer().history.at(-1)?.test)));

// ── conv neurons and kernels ─────────────────────────────────────────────────
await loadExample('cnn-shapes');
const conv3d = await nnb(() => { const g = window.__nnb.graph(); return g.nodes.find((n) => n.type === 'conv' && g.edges.filter((e) => e.to === n.id).length === 3).id; });
await clickNode(conv3d);
await sleep(300);
check('a conv neuron reading three maps shows three kernel slices', await frame.locator('canvas[data-role="kernel"]').count() === 3);
check('its kernel shows on the canvas', await frame.locator(`.nb-node[data-node-id="${conv3d}"] canvas[data-role="kernel-strip"]`).count() === 1);
await frame.locator('.nb-kernel-tools select').first().selectOption('sobelx');
await sleep(200);
const k = await nnb((id) => { const g = window.__nnb.graph(); return Array.from(g.edges.filter((e) => e.to === id)[0].params.k.data); }, conv3d);
check('a kernel preset fills the slice', JSON.stringify(k) === JSON.stringify([-0.25, 0, 0.25, -0.5, 0, 0.5, -0.25, 0, 0.25]), JSON.stringify(k));
await frame.locator('[data-role="kernel"]').first().click({ force: true });
await sleep(150);
check('clicking a kernel cell lets you edit it', /row \d, col \d/.test(await frame.locator('.nb-kernels .nb-param-name').textContent().catch(() => '')));
await frame.locator('[data-action="freeze-kernel"]').first().click({ force: true });
await sleep(150);
check('a kernel slice can be frozen', await nnb((id) => window.__nnb.graph().edges.filter((e) => e.to === id)[0].params.k.learnable === false, conv3d));
const imgOk = await play(() => { const h = window.__nnb.trainer().history.at(-1); return h && h.testAcc >= 0.9; });
check('the image network trains past 90% test accuracy', !!imgOk, await frame.locator('[data-status="accuracy"]').textContent().catch(() => ''));
check('the frozen slice did not move', await nnb((id) => JSON.stringify(Array.from(window.__nnb.graph().edges.filter((e) => e.to === id)[0].params.k.data)) === JSON.stringify([-0.25, 0, 0.25, -0.5, 0, 0.5, -0.25, 0, 0.25]), conv3d));
const sample0 = await frame.locator('.nb-sample-row > span:not(.ms)').textContent();
await frame.locator('[data-action="next-sample"]').first().click({ force: true });
await sleep(200);
check('the graph steps through the test images', (await frame.locator('.nb-sample-row > span:not(.ms)').textContent()) !== sample0);
await page.screenshot({ path: `${OUT}/cnn-shapes-dark.png` });

// ── delete, undo, redo ───────────────────────────────────────────────────────
const before = await count();
await clickNode(conv3d);
await page.keyboard.press('Delete');
await sleep(200);
const afterDel = await count();
check('Delete removes the node and its edges', afterDel.nodes === before.nodes - 1 && afterDel.edges < before.edges);
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
await page.keyboard.press(`${mod}+z`);
await sleep(200);
check('undo restores it', JSON.stringify(await count()) === JSON.stringify(before));
await page.keyboard.press(`${mod}+Shift+z`);
await sleep(200);
check('redo removes it again', JSON.stringify(await count()) === JSON.stringify(afterDel));
await page.keyboard.press(`${mod}+z`);
await sleep(200);

// ── save, new, open ──────────────────────────────────────────────────────────
const SAVED = '/home/user1/shapes-test.nn.json';
await page.evaluate((p) => { try { window.fs.unlinkSync(p); } catch (_) { /* none */ } }, SAVED);
await frame.click('[data-action="save"]', { force: true });
await chooseInFileDialog(page, SAVED);
await sleep(400);
const savedJson = await page.evaluate((p) => { try { return JSON.parse(window.fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }, SAVED);
check('Save writes the network to the chosen file', savedJson && savedJson.format === 'nn-builder' && savedJson.graph.nodes.length === before.nodes && savedJson.data.problem === 'image');
await frame.click('[data-action="new"]', { force: true });
await sleep(300);
check('New starts an empty network for the problem', await nnb(() => window.__nnb.graph().nodes.map((n) => n.type).join(',') === 'input,output'));
await frame.click('[data-action="open"]', { force: true });
await chooseInFileDialog(page, SAVED);
await sleep(500);
check('Open loads the saved network', JSON.stringify(await count()) === JSON.stringify(before) && await nnb(() => window.__nnb.file()) === SAVED);
check('the learned kernel came back with it', await nnb((id) => JSON.stringify(Array.from(window.__nnb.graph().edges.filter((e) => e.to === id)[0].params.k.data)) === JSON.stringify([-0.25, 0, 0.25, -0.5, 0, 0.5, -0.25, 0, 0.25]), conv3d));

// ── a new window restores the last session ───────────────────────────────────
await nnb(() => window.__nnb.flush());
await page.evaluate(() => window.platform.host.openWindow('ui.nn-builder'));
const frame2 = await findFrame([frame]);
await sleep(500);
check('a new window restores the last session', frame2 && await frame2.evaluate(() => window.__nnb.graph().nodes.length) === before.nodes && await frame2.evaluate(() => window.__nnb.data().problem) === 'image');
// Removing the window detaches the frame mid-call, which Playwright reports as an error.
if (frame2) await frame2.evaluate(() => { window.frameElement.closest('.window')?.remove(); }).catch(() => {});

// ── switching the problem swaps the inputs ───────────────────────────────────
await loadExample('mlp-circle');
await frame.click('[data-problem="regression"]', { force: true });
await sleep(400);
const swapped = await nnb(() => { const g = window.__nnb.graph(), net = window.__nnb.net(); return g.nodes.filter((n) => n.type === 'input').map((n) => `${n.cfg.feature}:${net.info.get(n.id).error || 'ok'}`).join(','); });
check('switching to regression gives the inputs its feature', swapped === 'x:ok,x:ok', swapped);

// ── divergence stops training with a message ─────────────────────────────────
await loadExample('line');
await frame.selectOption('select[data-role="lr"]', '3');
await frame.locator('.nb-row').filter({ hasText: 'Clip gradients' }).locator('select').selectOption('0');
await frame.click('[data-action="play"]', { force: true });
const diverged = await until(async () => /diverged/.test(await toastText()) && !(await nnb(() => window.__nnb.running())), 20000);
check('a learning rate far too high stops training and says why', !!diverged, await toastText());

// ── loops ────────────────────────────────────────────────────────────────────
const evalNow = () => nnb(() => window.__nnb.trainer().evaluate(window.__nnb.net(), window.__nnb.data()));
// Pixels that are clearly colored (not the gray background or text).
const colorful = (sel) => frame.locator(sel).first().evaluate((cv) => {
  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 100 && Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 60) n++;
  return n;
}).catch(() => 0);

await loadExample('loop-neuron');
const loopEdge = await nnb(() => window.__nnb.graph().edges.find((e) => e.loop));
const badge = loopEdge ? await frame.locator(`[data-loop-badge="${loopEdge.id}"]`).textContent().catch(() => '') : '';
check('the loop example draws its loop edge dashed, with its passes', !!loopEdge && await frame.locator(`.nb-edge.loop[data-edge-id="${loopEdge.id}"]`).count() === 1 && badge.includes('2'), `${badge} ${JSON.stringify(loopEdge && loopEdge.cfg)}`);
await nnb(() => window.__nnb.train(1500));
const twoPass = await evalNow();
check('one neuron looped twice fits the V', twoPass && twoPass.test < 0.03, JSON.stringify(twoPass));
await frame.locator(`[data-loop-badge="${loopEdge.id}"]`).click({ force: true });
await frame.selectOption('select[data-role="loop-passes"]', '1');
await sleep(200);
const onePass = await evalNow();
check('set to one pass, the same neuron fits far worse', onePass && onePass.test > 3 * twoPass.test, `${twoPass.test} → ${onePass && onePass.test}`);

const loopIds = await nnb(() => {
  const g = window.__nnb.graph(), self = g.edges.find((e) => e.loop && e.from === e.to);
  const y = g.edges.find((e) => e.from === self.from && e.to !== self.from && g.nodes.find((n) => n.id === e.to).type === 'neuron');
  return { h: self.from, y: y && y.to, edges: g.edges.length };
});
await dragFromPort(loopIds.y, loopIds.h);
const back = await nnb((a) => window.__nnb.graph().edges.find((e) => e.from === a.y && e.to === a.h), loopIds);
check('an edge drawn back to an earlier node becomes a loop edge', back && back.loop === true && back.cfg.passes === 4 && /closes a loop/.test(await toastText()), JSON.stringify(back));
const [px, py] = await center(`.nb-node[data-node-id="${loopIds.y}"] .nb-port.out`);
await page.mouse.click(px, py);
await sleep(200);
check('a click on a port draws no edge (no accidental self-loop)', (await nnb(() => window.__nnb.graph().edges.length)) === loopIds.edges + 1);

await loadExample('loop-gate');
const gateId = await nnb(() => window.__nnb.graph().nodes.find((n) => n.type === 'gate').id);
check('a gate has a value port and a condition port', await frame.locator(`.nb-node[data-node-id="${gateId}"] [data-port="in"]`).count() === 1 && await frame.locator(`.nb-node[data-node-id="${gateId}"] [data-port="if"]`).count() === 1);
await nnb(() => window.__nnb.train(1500));
await sleep(400);
const gateRes = await nnb((id) => {
  const p = window.__nnb.viz().passes.get(id);
  let lo = 99, hi = 0;
  for (const v of p.data) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  return { lo, hi, acc: window.__nnb.trainer().evaluate(window.__nnb.net(), window.__nnb.data()).testAcc };
}, gateId);
check('the gate learns to loop longer for some points than others', gateRes.acc > 0.9 && gateRes.hi - gateRes.lo > 1.5, JSON.stringify(gateRes));
await clickNode(gateId);
await sleep(200);
check('the gate inspector says how many passes the points took', /Passes per plotted sample/.test(await frame.locator('[data-role="gate-passes"]').textContent().catch(() => '')));
await page.screenshot({ path: `${OUT}/loop-gate-dark.png` });

// ── transformers and generating text ─────────────────────────────────────────
await loadExample('reverse');
await nnb(() => window.__nnb.train(400));
const rev = await evalNow();
check('the transformer learns to write letters backwards', rev && rev.testAcc > 0.95, JSON.stringify(rev));
await frame.fill('[data-role="prompt"]', 'hgabc>');
await frame.click('[data-action="generate"]', { force: true });
const revOut = await until(() => frame.locator('[data-role="generated"]').textContent(), 5000);
check('Generate writes the answer', revOut === 'hgabc>cbagh', revOut);

await loadExample('tiny-gpt');
const gpt0 = await evalNow();
const t0 = Date.now();
await nnb(() => window.__nnb.train(200));
const gptMs = (Date.now() - t0) / 200;
await sleep(400);
const gpt1 = await evalNow();
check('tiny GPT learns the tales', gpt1 && gpt1.test < gpt0.test * 0.6 && gpt1.testAcc > 0.35, `${gpt0.test.toFixed(3)} → ${gpt1.test.toFixed(3)}, ${(gpt1.testAcc * 100).toFixed(1)}%, ${gptMs.toFixed(0)} ms/step`);
check('its graph draws the text, the guesses and attention', await colorful('.nb-node.t-plot canvas[data-role="plot"]') > 300);
const attnId = await nnb(() => window.__nnb.graph().nodes.find((n) => n.type === 'attention').id);
await clickNode(attnId);
await sleep(300);
check('the attention inspector draws where each position looks', await colorful('[data-role="attention-map"] canvas') > 300);
await frame.fill('[data-role="prompt"]', 'once there was a ');
await frame.click('[data-action="generate"]', { force: true });
const story = await until(() => frame.locator('[data-role="generated"]').textContent(), 10000);
check('Generate continues a prompt', story && story.startsWith('once there was a ') && story.length >= 17 + 120, JSON.stringify(story));
await page.screenshot({ path: `${OUT}/tiny-gpt-dark.png` });
// Training a slow network keeps the window responsive: a frame stops stepping after ~30 ms.
await frame.click('[data-action="play"]', { force: true });
await sleep(300);
const gaps = await page.evaluate(() => new Promise((resolve) => {
  const ts = [];
  const tick = (t) => { ts.push(t); if (ts.length < 30) requestAnimationFrame(tick); else resolve(ts.slice(1).map((v, i) => v - ts[i])); };
  requestAnimationFrame(tick);
}));
await frame.click('[data-action="pause"]', { force: true });
gaps.sort((a, b) => a - b);
check('training a transformer leaves frames under ~100 ms', gaps[Math.floor(gaps.length / 2)] < 100, `median ${gaps[Math.floor(gaps.length / 2)].toFixed(0)} ms, max ${gaps[gaps.length - 1].toFixed(0)} ms`);

// ── tables ───────────────────────────────────────────────────────────────────
await loadExample('table-prices');
const tInputs = await nnb(() => window.__nnb.graph().nodes.filter((n) => n.type === 'input').map((n) => n.cfg.feature).join(','));
await nnb(() => window.__nnb.train(800));
await sleep(400);
const tp = await evalNow();
check('the prices table trains (regression on columns)', tp && tp.test < 0.1, `${tInputs}  ${JSON.stringify(tp)}`);
check('its graph plots predicted against true prices', await colorful('.nb-node.t-plot canvas[data-role="plot"]') > 100);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await sleep(300);
await page.screenshot({ path: `${OUT}/table-prices-light.png` });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await frame.selectOption('select[data-role="target"]', 'rooms');
await sleep(300);
const asClass = await nnb(() => { const d = window.__nnb.data(); return { task: d.task, classes: d.classes, features: d.features.join(',') }; });
check('predicting another column: whole-number rooms make it a classification', asClass.task === 'classify' && asClass.classes > 1 && !asClass.features.split(',').includes('rooms'), JSON.stringify(asClass));

const CSV = '/home/user1/data/blobs.csv';
await page.evaluate((p) => {
  let seed = 7, s = 'a,b,shade,kind\n';
  const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 300; i++) {
    const k = i % 2, a = (k ? 1.5 : -1.5) + (r() - 0.5) * 2, b = (k ? -1 : 1) + (r() - 0.5) * 2;
    s += `${a.toFixed(3)},${b.toFixed(3)},${r() < 0.5 ? 'light' : 'dark'},${k ? 'yes' : 'no'}\n`;
  }
  if (!window.fs.existsSync('/home/user1/data')) window.fs.mkdirSync('/home/user1/data');
  window.fs.writeFileSync(p, s);
}, CSV);
await frame.click('[data-dataset="file"]', { force: true });
await chooseInFileDialog(page, CSV);
const custom = await until(() => nnb(() => {
  const d = window.__nnb.data();
  return !d.pending && d.source === 'blobs.csv' && { N: d.N, task: d.task, target: d.target, features: d.features.join(','), inputs: window.__nnb.graph().nodes.filter((n) => n.type === 'input').map((n) => n.cfg.feature).join(',') };
}), 10000);
check('a CSV picked in the file dialog becomes the dataset, its last column the target', custom && custom.N === 300 && custom.target === 'kind' && custom.task === 'classify', JSON.stringify(custom));
check('the inputs move to its columns', custom && custom.inputs.split(',').every((f) => custom.features.split(',').includes(f)), custom && custom.inputs);
check('the sidebar names the file', ((await frame.locator('[data-role="data-file"]').textContent().catch(() => '')) || '').includes('blobs.csv'));
await nnb(() => window.__nnb.train(600));
const cs = await evalNow();
check('and the network trains on it', cs && cs.testAcc > 0.9, JSON.stringify(cs));

// A 5-row table (a user's report): the default 70% split leaves one test row, and every node's picture
// showed that one point. A table with few test rows shows its training rows too (as rings).
const CITIES = '/home/user1/data/cities.tsv';
await page.evaluate((p) => window.fs.writeFileSync(p, 'city\ttemp_c\thumidity_pct\trainy_days\nNew York\t22\t65\t121\nLondon\t18\t72\t164\nTokyo\t29\t80\t107\nParis\t20\t68\t111\nSydney\t17\t60\t140\n'), CITIES);
await frame.locator('[data-action="choose-file"]').first().click({ force: true });
await chooseInFileDialog(page, CITIES);
await until(() => nnb(() => { const d = window.__nnb.data(); return !d.pending && d.source === 'cities.tsv'; }), 10000);
await frame.selectOption('select[data-role="target"]', 'humidity_pct');
await sleep(300);
await frame.selectOption('select[data-role="task"]', 'regression');
await sleep(500);
const small = await nnb(() => { const d = window.__nnb.data(), v = window.__nnb.viz(); return { target: d.target, task: d.task, N: d.N, test: d.test.length, B: v && v.batch.B, nTest: v && v.batch.nTest, inputs: window.__nnb.graph().nodes.filter((n) => n.type === 'input').map((n) => n.cfg.feature) }; });
check('a 5-row table: humidity predicted as a number', small.target === 'humidity_pct' && small.task === 'regression' && small.N === 5 && small.test === 1, JSON.stringify(small));
check('its pictures show all 5 rows, the test row first', small.B === 5 && small.nTest === 1, JSON.stringify(small));
// The report's network read temp_c: switch the first input to it in the inspector.
const firstInput = await nnb(() => { const n = window.__nnb.graph().nodes.find((x) => x.type === 'input'); window.__nnb.select([n.id]); return n.id; });
await sleep(300);
await frame.selectOption('select[data-role="feature"]', 'temp_c');
await sleep(500);
const tempNode = await nnb(() => { const n = window.__nnb.graph().nodes.find((x) => x.type === 'input' && x.cfg.feature === 'temp_c'); return n ? n.id : null; });
check('an input can read temp_c', tempNode === firstInput, String(tempNode));
await nnb(() => window.__nnb.train(300));
await sleep(500);
const dots = await frame.locator(tempNode ? `.nb-node[data-node-id="${tempNode}"] .nb-thumb` : '.nb-node.t-input .nb-thumb').first().evaluate((cv) => {
  // Separate colored blobs in the input node's picture: one per point.
  const g = cv.getContext('2d'), W = cv.width, H = cv.height, d = g.getImageData(0, 0, W, H).data, seen = new Uint8Array(W * H);
  const on = (i) => d[i * 4 + 3] > 60 && d[i * 4 + 2] > d[i * 4] + 40;
  let blobs = 0;
  for (let i = 0; i < W * H; i++) {
    if (seen[i] || !on(i)) continue;
    blobs++;
    const stack = [i];
    seen[i] = 1;
    while (stack.length) {
      const j = stack.pop(), x = j % W, y = (j / W) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy, k = ny * W + nx;
        if (nx >= 0 && ny >= 0 && nx < W && ny < H && !seen[k] && on(k)) { seen[k] = 1; stack.push(k); }
      }
    }
  }
  return blobs;
});
check('the temp_c input node draws a point per row', dots >= 4, `${dots} separate points${tempNode ? '' : ' (no temp_c input: the first input)'}`);
await page.screenshot({ path: `${OUT}/table-five-rows-dark.png` });
// The graph's own pixels (the canvas isn't scaled with the view), to see its legend.
const graphPng = await frame.locator('.nb-node.t-plot canvas[data-role="plot"]').first().evaluate((cv) => cv.toDataURL('image/png')).catch(() => '');
if (graphPng) writeFileSync(`${OUT}/table-five-rows-graph-dark.png`, Buffer.from(graphPng.split(',')[1], 'base64'));

const TXT = '/home/user1/data/abc.txt';
await page.evaluate((p) => window.fs.writeFileSync(p, 'abcabcabd '.repeat(300)), TXT);
await frame.click('[data-problem="text"]', { force: true });
await sleep(300);
await frame.click('[data-dataset="file"]', { force: true });
await chooseInFileDialog(page, TXT);
const txt = await until(() => nnb(() => { const d = window.__nnb.data(); return !d.pending && d.source === 'abc.txt' && { vocab: d.vocab.join(''), N: d.N }; }), 10000);
check('a text file becomes a dataset of its characters', txt && txt.vocab === ' abcd' && txt.N > 100, JSON.stringify(txt));

// ── a Keras dataset, downloaded ──────────────────────────────────────────────
// A real download (about 1.4 MB from a pinned GitHub commit), checked against its sha256.
await frame.click('[data-problem="table"]', { force: true });
await sleep(300);
await frame.click('[data-dataset="housing"]', { force: true });
const sawBar = await until(() => frame.locator('[data-role="loading"]').count(), 8000);
const housing = await until(() => nnb(() => { const d = window.__nnb.data(); return !d.pending && d.dataset === 'housing' && { N: d.N, target: d.target, task: d.task, features: d.features.length }; }), 120000);
const housingErr = await frame.locator('[data-role="data-error"]').textContent().catch(() => '');
check('California housing downloads, with a progress bar', !!housing && housing.N > 20000 && housing.target === 'median_house_value' && housing.task === 'regression' && !!sawBar, `${JSON.stringify(housing)} bar:${!!sawBar} ${housingErr || ''}`);
if (housing) {
  // The example on it uses the copy just downloaded.
  await loadExample('table-housing');
  const again = await nnb(() => { const d = window.__nnb.data(); return !d.pending && d.dataset === 'housing' && window.__nnb.loading() == null; });
  await nnb(() => window.__nnb.train(1500));
  await sleep(300);
  const h1 = await evalNow();
  check('the California housing example loads without downloading again, and learns', again && h1 && h1.test < 0.4, `${again} ${JSON.stringify(h1)}`);
}
if (process.env.NNB_MNIST) {
  // 11.6 MB: only with NNB_MNIST=1.
  await loadExample('mnist');
  const mnist = await until(() => nnb(() => { const d = window.__nnb.data(); return !d.pending && d.dataset === 'mnist' && { N: d.N, classes: d.classes, side: d.raw.W }; }), 240000);
  check('MNIST downloads and unpacks', mnist && mnist.classes === 10 && mnist.N >= 6000, JSON.stringify(mnist));
  if (mnist) {
    await nnb(() => window.__nnb.train(300));
    const m1 = await evalNow();
    check('the MNIST example learns', m1 && m1.testAcc > 0.7, JSON.stringify(m1));
    await page.screenshot({ path: `${OUT}/mnist-dark.png` });
  }
}

// ── a hostile file is only data ──────────────────────────────────────────────
const HOSTILE = '/home/user1/hostile.nn.json';
await page.evaluate((p) => {
  window.fs.writeFileSync(p, JSON.stringify({
    format: 'nn-builder', version: 1, data: { problem: 'regression', dataset: 'line' },
    graph: {
      nodes: [
        { id: 'n1', type: 'input', x: 0, y: 0, cfg: { feature: 'x', label: '<img src=x onerror=alert(1)>' } },
        { id: 'n2', type: 'formula', x: 200, y: 0, cfg: { expr: 'constructor.constructor("alert(2)")()' } },
        { id: 'n3', type: 'note', x: 0, y: 200, w: 200, h: 80, cfg: { text: '<script>alert(3)</script>' } },
        { id: 'n4', type: 'script', x: 0, y: 0, cfg: {} },
      ],
      edges: [{ id: 'e1', from: 'n1', to: 'n2', fn: 'eval' }],
    },
  }));
}, HOSTILE);
await frame.click('[data-action="open"]', { force: true });
await chooseInFileDialog(page, HOSTILE);
await sleep(600);
const hostile = await nnb(() => ({
  title: document.querySelector('[data-node-id="n1"] .nb-node-title')?.textContent,
  note: document.querySelector('[data-node-id="n3"] .nb-note-text')?.textContent,
  imgs: document.querySelectorAll('.nb-app img, .nb-app script').length,
  nodes: window.__nnb.graph().nodes.map((n) => n.id).join(','),
  formulaError: window.__nnb.net().info.get('n2').error,
  fn: window.__nnb.graph().edges[0].fn,
}));
check('a hostile file shows its names and notes as text', hostile.title === '<img src=x onerror=alert(1)>' && hostile.note === '<script>alert(3)</script>' && hostile.imgs === 0, JSON.stringify(hostile));
check('code in a formula is refused, unknown node types and edge functions dropped', /Unexpected “\.”/.test(hostile.formulaError) && hostile.nodes === 'n1,n2,n3' && hostile.fn === 'linear', JSON.stringify(hostile));
check('nothing ran (no dialogs)', dialogs.length === 0, dialogs.join(' | '));

// ── screenshots ──────────────────────────────────────────────────────────────
await loadExample('kan');
await nnb(() => window.__nnb.train(1500));
await sleep(300);
await page.screenshot({ path: `${OUT}/kan-dark.png` });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await loadExample('swiglu');
await nnb(() => window.__nnb.train(800));
await sleep(400);
await page.screenshot({ path: `${OUT}/swiglu-light.png` });
await loadExample('two-lines');
await nnb(() => window.__nnb.train(1200));
await sleep(400);
await page.screenshot({ path: `${OUT}/two-lines-light.png` });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
