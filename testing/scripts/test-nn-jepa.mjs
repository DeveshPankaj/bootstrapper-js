// Neural Network Builder's JEPA examples in the window. Digits: it loads without problems, trains with Play,
// its inspectors (latent loss, moving-average neurons, ports) work, and it survives undo and a copy.
// Fashion-MNIST: downloads, trains, reads clothes, and works on MNIST when that's picked instead.
// The datasets' files come from testing/.cache/nn-datasets (downloaded and checked once), not the network.
// Usage: BASE_URL=http://localhost:<port> node testing/scripts/test-nn-jepa.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { loadCore, fetchFile } from './lib/nn-builder-remote.mjs';

const BASE = process.env.BASE_URL || 'http://localhost:8080', OUT = 'testing/screenshots/nn-builder';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, more = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${more !== '' && !ok ? `  (${more})` : ''}`); };

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const files = new Map(['fashion', 'mnist'].flatMap((id) => Object.values(loadCore().REMOTE[id].files)).map((f) => [f.url, f]));
let served = 0;
for (const f of files.values()) await fetchFile(f, 'testing/.cache/nn-datasets');
await context.route((u) => files.has(u.href), async (route) => {
  served++;
  await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/octet-stream' }, body: Buffer.from((await fetchFile(files.get(route.request().url()), 'testing/.cache/nn-datasets')).bytes) });
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await ensureApp(page, 'nn-builder', 'ui.nn-builder');
await page.evaluate(() => { window.platform.host.openWindow('ui.nn-builder').maximize?.(); });
let frame = null;
for (let i = 0; i < 100 && !frame; i++) { for (const f of page.frames()) if (await f.locator('.nb-app').count().catch(() => 0)) frame = f; if (!frame) await sleep(100); }
const nnb = (fn, arg) => frame.evaluate(fn, arg);
const until = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(100); } return false; };
await sleep(500);

const load = async (id) => { await frame.click('[data-action="examples"]', { force: true }); await frame.locator(`.nb-menu [data-template="${id}"]`).click({ force: true }); await sleep(600); };
await load('jepa');
const info = () => nnb(() => { const g = window.__nnb.graph(), net = window.__nnb.net(); return { nodes: g.nodes.length, latent: g.nodes.find((n) => n.type === 'latent').id, follows: g.nodes.filter((n) => n.cfg.follow).map((n) => n.id), problems: [...net.info].filter(([, v]) => v.error).map(([k, v]) => `${k}: ${v.error}`) }; });
const at = await info();
check('the example loads without problems', at.problems.length === 0 && at.follows.length === 10, JSON.stringify(at));
check('the moving-average neurons are marked', await frame.locator('.nb-node.follows').count() === 10);
check('the latent loss has two ports', (await frame.locator(`.nb-node[data-node-id="${at.latent}"] .nb-port-label`).allTextContents()).join() === 'guess,target');
const covered = () => nnb(() => { const { graph, core } = window.__nnb, ns = graph().nodes, out = []; for (const a of ns) for (const b of ns) if (a.id < b.id) { const [aw, ah] = core.nodeSize(a), [bw, bh] = core.nodeSize(b); if (a.x < b.x + bw && b.x < a.x + aw && a.y < b.y + bh && b.y < a.y + ah) out.push(`${a.id}/${b.id}`); } return out; });
const overlaps = await covered();
check('no node covers another', overlaps.length === 0, overlaps.join(' '));
await page.screenshot({ path: `${OUT}/jepa-start.png` });

await frame.click('[data-action="play"]', { force: true });
const moving = await until(() => nnb(() => window.__nnb.trainer().steps > 100), 20000);
if (await frame.locator('[data-action="pause"]').count()) await frame.click('[data-action="pause"]', { force: true });
check('Play trains it', moving);
await nnb(() => window.__nnb.train(2500));
await sleep(400);
const last = await nnb(() => window.__nnb.trainer().history.at(-1));
// The window starts from random weights: 89 to 100% over 8 seeds in Node, chance is 20%.
check('the probe reads the digits (over 75%)', last.testAcc > 0.75 && Number.isFinite(last.testLatent), JSON.stringify(last));
await page.screenshot({ path: `${OUT}/jepa-trained.png` });

await nnb((id) => window.__nnb.select([id]), at.latent);
await frame.waitForSelector('[data-role="latent-weight"]');
check('its inspector lists four pairs and the distance', await frame.locator('[data-role="latent-port"]').count() === 8 && /\d/.test(await frame.locator('[data-status="latent"]').textContent()));
await page.screenshot({ path: `${OUT}/jepa-inspector.png` });
const firstPort = frame.locator('[data-role="latent-port"]').first();
await firstPort.selectOption('if', { force: true });
await sleep(200);
check('uneven pairs say so on the node', (await info()).problems.some((p) => /3 predictions but 5 targets/.test(p)), JSON.stringify((await info()).problems));
await frame.click('[data-action="undo"]', { force: true });
await sleep(200);
check('undo puts the pair back', (await info()).problems.length === 0, JSON.stringify((await info()).problems));

const f0 = at.follows[0];
await nnb((id) => window.__nnb.select([id]), f0);
await frame.waitForSelector('[data-role="follow"]');
check('a target neuron shows what it follows', await frame.locator('[data-role="follow"]').inputValue() === await nnb((id) => window.__nnb.graph().nodes.find((n) => n.id === id).cfg.follow, f0) && await frame.locator('[data-role="ema"]').count() === 1);
await frame.locator('[data-role="follow"]').selectOption('', { force: true });
await sleep(200);
check('it can learn by itself instead', await nnb((id) => !window.__nnb.graph().nodes.find((n) => n.id === id).cfg.follow && window.__nnb.net().params.some((p) => p.owner === id && p.t.rg), f0));
await frame.click('[data-action="undo"]', { force: true });
await sleep(200);

const pair = await nnb((id) => [window.__nnb.graph().nodes.find((n) => n.id === id).cfg.follow, id], f0);
await nnb((ids) => window.__nnb.select(ids), pair);
await frame.locator('button', { hasText: 'Duplicate' }).first().click({ force: true });
await sleep(200);
const copy = await nnb(() => { const ids = window.__nnb.selection(); return window.__nnb.graph().nodes.filter((n) => ids.includes(n.id)).map((n) => ({ id: n.id, follow: n.cfg.follow || '' })); });
check('a copied pair follows its own copy', copy.length === 2 && copy.some((c) => c.follow && copy.some((d) => d.id === c.follow)), JSON.stringify(copy));

// ── Fashion-MNIST ──
await load('jepa-fashion');
const ready = (id) => until(() => nnb((d) => { const x = window.__nnb.data(); return !x.pending && x.dataset === d; }, id), 60000);
check('Fashion-MNIST arrives', await ready('fashion') && served >= 4, `${served} files`);
await sleep(300);
const fa = await info(), side = await nnb(() => window.__nnb.data().raw.W);
check('its network fits: ten classes, 14×14 photos, no problems', fa.problems.length === 0 && fa.follows.length === 12 && side === 14, JSON.stringify([fa.problems, side]));
const over2 = await covered();
check('no node covers another there either', over2.length === 0, over2.join(' '));
await frame.click('[data-action="play"]', { force: true });
const fashionMoves = await until(() => nnb(() => window.__nnb.trainer().steps > 60), 30000);
if (await frame.locator('[data-action="pause"]').count()) await frame.click('[data-action="pause"]', { force: true });
check('Play trains it', fashionMoves);
await nnb(() => window.__nnb.train(900));
await sleep(400);
const fl = await nnb(() => window.__nnb.trainer().history.at(-1));
// 65 to 71% over 8 seeds in Node, chance is 10%.
check('the probe tells clothes apart (over 50%)', fl.testAcc > 0.5, JSON.stringify(fl));
await page.screenshot({ path: `${OUT}/jepa-fashion.png` });
await frame.locator('button', { hasText: 'MNIST' }).first().click({ force: true });
check('the same network takes MNIST', await ready('mnist') && (await sleep(300), (await info()).problems.length === 0), JSON.stringify((await info()).problems));
await nnb(() => window.__nnb.train(500));
const ml = await nnb(() => window.__nnb.trainer().history.at(-1));
check('and learns it too (over 45%)', ml.testAcc > 0.45, JSON.stringify(ml));

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
