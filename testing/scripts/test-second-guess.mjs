// Second Guess (docs/public/mount/opt/apps/second-guess) end to end:
//   - without Neural Network Builder: the title card and the side panel say it guesses in straight
//     lines and offer the builder (App Manager); a run plays (keys move the ship, Space pauses, the
//     window losing focus pauses, End run shows the card);
//   - with the builder (installed while the window is open): the brain starts by itself, learns a
//     bot's habits in the window (__sg.simulate) and then reads it better than a straight line; the
//     boss aims with the network in a run; the run's card and the saved runs; Show network opens the
//     Oracle live in the builder;
//   - the brain is saved, and comes back with the same guesses after the window closes; one window;
//     Forget me starts over; G and M toggle the guess and the sound;
//   - the pilot: You | Pilot (disabled without the builder), it takes off and flies without keys and
//     on when the window loses focus, 1× / 4× / Max, its runs in the panel, it learns (trainPilot)
//     while the Oracle learns it with a brain of its own, Show network, pause and Stop; its network,
//     the Oracle's brain for it and You | Pilot come back with the window; Start over;
//   - screenshots in dark and light, no page errors or dialogs.
// Screenshots: testing/screenshots/second-guess/
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-second-guess.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/second-guess';
const DATA = '/home/user1/.local/share/second-guess';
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

const frameWith = (sel, test = null, timeout = 20000) => until(async () => {
  for (const f of page.frames()) {
    const loc = f.locator(sel);
    if (!(await loc.count().catch(() => 0))) continue;
    if (!test || test(await loc.first().textContent().catch(() => ''))) return f;
  }
  return null;
}, timeout);
const countFrames = async (sel) => {
  let n = 0;
  for (const f of page.frames()) if (await f.locator(sel).count().catch(() => 0)) n++;
  return n;
};
const closeWindowOf = (frame) => frame.evaluate(() => {
  const w = window.frameElement && window.frameElement.closest('.window');
  const b = w && w.querySelector('.wm-close, [title="close window"]');
  if (b) b.click();
  return !!b;
}).catch(() => false);
const raise = async (frame) => {
  await frame.evaluate(() => { const w = window.frameElement && window.frameElement.closest('.window'); if (w) window.top.platform.host.callCommand('process.focus', w.getAttribute('data-pid')); }).catch(() => {});
  await sleep(200);
};
const text = (frame, sel) => frame.locator(sel).first().textContent().catch(() => '');
const fileExists = (p) => page.evaluate((x) => window.platform.host.getFS().existsSync(x), p);
const readJson = (p) => page.evaluate((x) => { try { return JSON.parse(window.platform.host.getFS().readFileSync(x, 'utf8')); } catch (_) { return null; } }, p);
// Whether the game canvas has been drawn (an untouched canvas is transparent).
const drawn = (frame) => frame.evaluate(() => { const c = document.querySelector('canvas[data-role="game"]'); return !!c && c.width > 0 && c.getContext('2d').getImageData(4, 4, 1, 1).data[3] === 255; });
// A bullet on the player: a hit (game.js keeps no secrets from tests).
const hitPlayer = (frame) => frame.evaluate(() => { const g = window.__sg.game(), p = g.player; p.inv = 0; g.bullets.push({ x: p.x, y: p.y, vx: 0, vy: 0, r: 6, kind: 'ring', grazed: false }); });

// ── Without Neural Network Builder ──────────────────────────────────────────────────────────
check('Neural Network Builder is not installed on a new profile', !(await page.evaluate(() => !!window.platform.host.getCommand('nn.api'))));
check('installs Second Guess', await ensureApp(page, 'second-guess', 'ui.second-guess'));
const meta = await page.evaluate(() => { const c = window.platform.host.getCommand('ui.second-guess'); return c && { callable: c.meta.callable, title: c.meta.title, icon: c.meta.icon }; });
check('it registers as an app to launch', meta && meta.callable === true && meta.title === 'Second Guess' && !!meta.icon, JSON.stringify(meta));
await page.evaluate(() => window.platform.host.openWindow('ui.second-guess'));
let sg = await frameWith('.sg-app');
check('Second Guess opens', !!sg);
if (!sg) { await page.screenshot({ path: `${OUT}/fail-open.png` }); await browser.close(); process.exit(1); }
const S = (fn, arg) => sg.evaluate(fn, arg);
const box = await sg.evaluate(() => { const r = window.frameElement.closest('.window').getBoundingClientRect(); return { w: r.width, h: r.height, x: r.x, y: r.y }; });
check('the window is large and on screen', box.w >= 1000 && box.h >= 640 && box.x >= 0 && box.y >= 0 && box.x + box.w <= 1440 && box.y + box.h <= 900, JSON.stringify(box));
check('the title card shows', (await sg.locator('[data-role="title"]').count()) === 1);
check('the title says it guesses in straight lines without the builder', (await sg.locator('[data-action="install-builder"]').count()) === 1);
check('the panel says so too', /straight lines/.test(await text(sg, '[data-role="status"]')), await text(sg, '[data-role="status"]'));
check("there's no pilot without the builder", (await sg.locator('[data-flyer="pilot"]').isDisabled()) && /Neural Network Builder/.test(await text(sg, '[data-role="pilot-status"]')), await text(sg, '[data-role="pilot-status"]'));
check('and the pill', /Straight-line/.test(await text(sg, '[data-role="aim-pill"]')));
check('a demo plays behind the title', !!(await until(() => S(() => { const d = window.__sg.demo(); return d && d.t > 0.5; }))));
check('the arena is drawn', !!(await until(() => drawn(sg))));
await sleep(600);
await page.screenshot({ path: `${OUT}/title-no-builder-dark.png` });

await raise(sg);
await sg.locator('[data-action="start"]').click({ force: true });
check('Play starts a run', !!(await until(() => S(() => window.__sg.mode() === 'play' && window.__sg.game().t > 0.3))));
const x0 = await S(() => window.__sg.game().player.x);
await page.keyboard.down('ArrowLeft');
await sleep(450);
await page.keyboard.up('ArrowLeft');
const x1 = await S(() => window.__sg.game().player.x);
check('the arrow keys move the ship', x1 < x0 - 60, `${Math.round(x0)} → ${Math.round(x1)}`);
await page.keyboard.press('Space');
check('Space pauses', !!(await until(() => S(() => window.__sg.mode() === 'paused'))) && (await sg.locator('[data-role="paused"]').count()) === 1);
const tPaused = await S(() => window.__sg.game().t);
await sleep(400);
check('a paused game stands still', (await S(() => window.__sg.game().t)) === tPaused);
await page.keyboard.press('Space');
check('Space plays on', !!(await until(() => S(() => window.__sg.mode() === 'play'))));
// Focus leaves the window (to the desktop document): it pauses.
await page.evaluate(() => { const i = document.createElement('input'); i.id = 'sg-test-focus'; i.style.cssText = 'position:fixed;left:-50px'; document.body.appendChild(i); i.focus(); });
check('losing focus pauses', !!(await until(() => S(() => window.__sg.mode() === 'paused'))));
await page.evaluate(() => document.getElementById('sg-test-focus')?.remove());
await S(() => window.__sg.bot('hunter'));
await sg.locator('[data-action="resume"]').click({ force: true });
await sleep(1800);
await page.screenshot({ path: `${OUT}/play-no-builder-dark.png` });
const g0 = await S(() => { const g = window.__sg.game(); return { aimed: g.stats.aimed, net: g.stats.aimedNet + g.stats.foresightNet, t: g.t }; });
check('without a brain the boss aims with the straight line', g0.net === 0 && g0.t > 1, JSON.stringify(g0));
await page.keyboard.press('Escape');
await until(() => S(() => window.__sg.mode() === 'paused'));
await sg.locator('[data-action="end-run"]').click({ force: true });
check('End run shows the card', !!(await until(() => sg.locator('[data-role="result"]').count())) && /Run ended/.test(await text(sg, '[data-role="result"] h2')));
check("an ended run isn't counted as a run", (await S(() => window.__sg.state().runs.length)) === 0);

// ── Neural Network Builder arrives ──────────────────────────────────────────────────────────
await sg.locator('[data-action="install-builder-side"]').click({ force: true });
check('"Get Neural Network Builder" opens App Manager', !!(await until(() => page.evaluate(() => !!document.querySelector('.window[data-name="ui.pkg-manager"]')))));
await page.evaluate(() => { for (const w of document.querySelectorAll('.window[data-name="ui.pkg-manager"]')) w.querySelector('.wm-close, [title="close window"]')?.click(); });
check('installs Neural Network Builder', await ensureApp(page, 'nn-builder', 'ui.nn-builder'));
check('the brain starts by itself', !!(await until(() => S(() => !!window.__sg.model()))));
check('the panel says it watches', /Watching how you move/.test(await text(sg, '[data-role="status"]')), await text(sg, '[data-role="status"]'));
check('it shows the network', /neurons/.test(await text(sg, '[data-role="size"]')), await text(sg, '[data-role="size"]'));
const fit = await S(() => { const m = window.__sg.model(); return { kind: m.kind, inputs: m.inputs.length, outputs: m.outputs.length, fits: window.__sg.B.fits(m, window.__sg.G) }; });
check('the brain is a network of the game\'s 21 inputs and 6 outputs', fit.fits && fit.inputs === 21 && fit.outputs === 6, JSON.stringify(fit));

// Learning, at the window's speed: 24 s of a bot with habits.
const t0 = Date.now();
const learned = await S(() => window.__sg.simulate(24, 'habit'));
const ms = Date.now() - t0;
check('it learns a habit in the window', learned.rows > 240 && learned.net && learned.net.err < learned.line.err * 0.85, JSON.stringify({ rows: learned.rows, line: learned.line, net: learned.net, trusted: learned.trusted, ms }));
check('and then aims with its network', learned.trusted === true);
await sleep(400);
check('the panel shows how often each guess reads it', /%/.test(await text(sg, '[data-role="reads-net"]')) && /%/.test(await text(sg, '[data-role="reads-line"]')));
check('training steps are counted', Number((await text(sg, '[data-role="steps"]')).replace(/\D/g, '')) > 1000, await text(sg, '[data-role="steps"]'));

// A run with the habit bot: the boss reads it with its network.
await raise(sg);
await S(() => window.__sg.bot('habit'));
await sg.locator('[data-action="again"]').click({ force: true });
check('Play again starts a new run', !!(await until(() => S(() => window.__sg.mode() === 'play' && window.__sg.game().t < 1))));
const aimed = await until(() => S(() => { const g = window.__sg.game(); return g.stats.aimedNet + g.stats.foresightNet > 0 && g.stats; }), 20000);
check('in a run the boss aims with the network', !!aimed, JSON.stringify(aimed));
check('the pill says it reads you', /Reading you/.test(await text(sg, '[data-role="aim-pill"]')) || !(await S(() => window.__sg.brain().trusted)));
await sleep(500);
await page.screenshot({ path: `${OUT}/play-reading-dark.png` });
await S(() => window.__sg.setSetting('guess', false));
await sleep(300);
await page.screenshot({ path: `${OUT}/play-no-guess-dark.png` });
await S(() => window.__sg.setSetting('guess', true));

// Show network: the Oracle opens live in the builder.
await sg.locator('[data-action="show-network"]').click({ force: true });
const nb = await frameWith('[data-role="live-chip"]', (t) => /Second Guess/.test(t));
check('Show network opens the Oracle live in the builder', !!nb);
if (nb) {
  await sleep(800);
  await page.screenshot({ path: `${OUT}/oracle-in-builder-dark.png` });
  await closeWindowOf(nb);
}
await raise(sg);

// The run ends: three hits.
await S(() => window.__sg.bot(null));
for (let i = 0; i < 3; i++) { await hitPlayer(sg); await sleep(i < 2 ? 1800 : 100); }
check('the run is lost after the last shield', !!(await until(() => S(() => window.__sg.game().over === 'lost'))));
const lost = await S(() => window.__sg.result());
check('the card shows', !!(await until(() => sg.locator('[data-role="result"]').count(), 5000)) && (lost.readHits > 0 ? /It read you/ : /Shot down/).test(await text(sg, '[data-role="result"] h2')), `${await text(sg, '[data-role="result"] h2')} (hits by its network: ${lost.readHits})`);
check('it says how often it read the player', /%/.test(await text(sg, '[data-role="result-reads"]')), await text(sg, '[data-role="result-reads"]'));
await sleep(400); // the card fades in
await page.screenshot({ path: `${OUT}/result-dark.png` });
const state = await readJson(`${DATA}/state.json`);
check('the run is saved', state && state.runs.length === 1 && state.runs[0].won === false && Number.isFinite(state.runs[0].readLine) && state.watched > 1, JSON.stringify(state && state.runs[0]));
check('the panel lists it', (await text(sg, '[data-role="runs-count"]')) === '1');
check('the brain is saved', await fileExists(`${DATA}/oracle.nn.json`));

// One window.
await page.evaluate(() => window.platform.host.openWindow('ui.second-guess'));
await sleep(800);
check('opening it again keeps one window', (await countFrames('.sg-app')) === 1);

// The brain comes back after the window closes, with the same guesses.
const before = await S(() => { const g = window.__sg.game(), f = g.features(); return { f, out: window.__sg.model().predict(f) }; });
await closeWindowOf(sg);
await sleep(800);
check('the window closes', (await countFrames('.sg-app')) === 0);
await page.evaluate(() => window.platform.host.openWindow('ui.second-guess'));
sg = await frameWith('.sg-app');
check('it opens again', !!sg);
if (sg) {
  check('the brain comes back', !!(await until(() => sg.evaluate(() => !!window.__sg.model()))));
  check('the new window draws and plays its demo', !!(await until(() => sg.evaluate(() => { const d = window.__sg.demo(); return d && d.t > 0.5; }))) && !!(await until(() => drawn(sg))));
  const after = await sg.evaluate((f) => window.__sg.model().predict(f), before.f);
  check('with the same guesses', after.every((v, i) => Math.abs(v - before.out[i]) < 0.01), `${before.out.map((v) => v.toFixed(3))} vs ${after.map((v) => v.toFixed(3))}`);
  check('it says it remembers', /remembers you/.test(await text(sg, '[data-role="status"]')), await text(sg, '[data-role="status"]'));
  check('the title says how long it has watched', /watched you play for/.test(await text(sg, '[data-role="watched"]')), await text(sg, '[data-role="watched"]'));
  await sleep(500);
  await page.screenshot({ path: `${OUT}/title-dark.png` });

  // Keys: G and M.
  await raise(sg);
  await sg.locator('.sg-stage').click({ force: true, position: { x: 30, y: 30 } });
  const g1 = await sg.evaluate(() => window.__sg.state().guess);
  await page.keyboard.press('g');
  const g2 = await sg.evaluate(() => window.__sg.state().guess);
  await page.keyboard.press('g');
  await page.keyboard.press('m');
  const m2 = await sg.evaluate(() => ({ sound: window.__sg.state().sound, muted: window.__sg.sound().muted }));
  await page.keyboard.press('m');
  check('G toggles the guess, M the sound', g1 === true && g2 === false && m2.sound === false && m2.muted === true && (await sg.evaluate(() => window.__sg.state().guess && window.__sg.state().sound)), JSON.stringify({ g1, g2, m2 }));

  // Forget me.
  await sg.evaluate(() => window.__sg.simulate(3, 'habit'));
  await sg.locator('[data-action="forget"]').click({ force: true });
  check('Forget me asks once more', /Sure/.test(await text(sg, '[data-action="forget"]')));
  await sg.locator('[data-action="forget"]').click({ force: true });
  await sleep(300);
  const fresh = await sg.evaluate(() => ({ rows: window.__sg.brain().rows, steps: window.__sg.model().steps, watched: window.__sg.state().watched }));
  check('Forget me starts over', fresh.rows === 0 && fresh.steps === 0 && fresh.watched === 0, JSON.stringify(fresh));

  // ── The pilot ──
  check('the Pilot can be chosen once the builder is there', !!(await until(() => sg.evaluate(() => !document.querySelector('[data-flyer="pilot"]').disabled))));
  const agentInfo = await sg.evaluate(() => { const a = window.__sg.agent(); return a && { fits: window.__sg.P.fits(a, window.__sg.G), inputs: a.inputs.length, actions: a.actions.length, name: a.name }; });
  check('the pilot is an agent with nine moves that fits the game', !!agentInfo && agentInfo.fits && agentInfo.actions === 9 && agentInfo.name === 'The Pilot', JSON.stringify(agentInfo));
  await raise(sg);
  await sg.locator('[data-flyer="pilot"]').click({ force: true });
  check('Pilot takes off at once', !!(await until(() => sg.evaluate(() => window.__sg.mode() === 'play' && window.__sg.who() === 'pilot' && window.__sg.game().t > 0.6))));
  check('the toolbar shows who flies, and the speeds', (await sg.locator('[data-flyer="pilot"][aria-pressed="true"]').count()) === 1 && (await sg.locator('[data-speed]').count()) === 3 && (await sg.locator('[data-speed="1"][aria-pressed="true"]').count()) === 1);
  check('the panel leads with the pilot', (await sg.evaluate(() => document.querySelector('.sg-side .sg-section').getAttribute('data-role'))) === 'pilot');
  check('it says what the pilot is doing', /random|learn/i.test(await text(sg, '[data-role="pilot-status"]')), await text(sg, '[data-role="pilot-status"]'));
  const p0 = await sg.evaluate(() => { const g = window.__sg.game(); return { x: g.player.x, y: g.player.y, steps: window.__sg.agent().stats.steps }; });
  await sleep(1200);
  const p1 = await sg.evaluate(() => { const g = window.__sg.game(); return { x: g.player.x, y: g.player.y, steps: window.__sg.agent().stats.steps, memory: window.__sg.agent().stats.memory }; });
  check('the pilot flies the ship, deciding ten times a second', Math.hypot(p1.x - p0.x, p1.y - p0.y) > 5 && p1.steps - p0.steps >= 8 && p1.memory > 0, JSON.stringify({ p0, p1 }));
  await page.evaluate(() => { const i = document.createElement('input'); i.id = 'sg-test-focus'; i.style.cssText = 'position:fixed;left:-50px'; document.body.appendChild(i); i.focus(); });
  await sleep(700);
  check('the pilot flies on when the window loses focus', (await sg.evaluate(() => window.__sg.mode())) === 'play');
  await page.evaluate(() => document.getElementById('sg-test-focus')?.remove());
  await sleep(300);
  await page.screenshot({ path: `${OUT}/pilot-1x-dark.png` });

  // Max: run after run.
  await raise(sg);
  await sg.locator('[data-speed="max"]').click({ force: true });
  const m0 = await sg.evaluate(() => ({ steps: window.__sg.agent().stats.steps, count: window.__sg.state().pilotCount }));
  const t0Max = Date.now();
  const manyRuns = await until(() => sg.evaluate((c) => window.__sg.state().pilotCount >= c + 2, m0.count), 40000);
  const m1 = await sg.evaluate(() => ({ steps: window.__sg.agent().stats.steps, count: window.__sg.state().pilotCount, runs: window.__sg.state().pilotRuns.slice(-2) }));
  const perSec = (m1.steps - m0.steps) / ((Date.now() - t0Max) / 1000);
  check('at Max it flies run after run, far faster than at 1×', !!manyRuns && perSec > 100, JSON.stringify({ count: m1.count, decisionsPerSecond: Math.round(perSec), last: m1.runs }));
  check('the panel counts its runs', Number((await text(sg, '[data-role="pilot-runs"]')).replace(/\D/g, '')) >= 2, await text(sg, '[data-role="pilot-runs"]'));
  check('the HUD and the canvas say the pilot flies', /the pilot flying/.test(await sg.locator('canvas[data-role="game"]').getAttribute('aria-label')));
  await sleep(500);
  await page.screenshot({ path: `${OUT}/pilot-max-dark.png` });
  await sg.locator('[data-speed="4"]').click({ force: true });
  check('4× is a speed too', (await sg.evaluate(() => window.__sg.state().speed)) === 4);

  // Learning, without drawing: ten minutes of play.
  const tTrain = Date.now();
  const tr = await sg.evaluate(() => window.__sg.trainPilot(600));
  check('the pilot learns as it flies', tr && tr.agent.learnSteps > 3000 && tr.agent.memory > 5000 && tr.runs >= 2, JSON.stringify(tr && { runs: tr.runs, played: Math.round(tr.played), steps: tr.agent.steps, learnSteps: tr.agent.learnSteps, epsilon: tr.agent.epsilon.toFixed(3), memory: tr.agent.memory, ms: Date.now() - tTrain }));
  check('the Oracle learns the pilot with a brain of its own', tr && tr.oracle.rows > 240 && (await sg.evaluate(() => window.__sg.brain().rows)) === 0 && (await sg.evaluate(() => window.__sg.oracle('pilot').name)) === 'The Oracle, reading the pilot', JSON.stringify(tr && { rows: tr.oracle.rows, trusted: tr.oracle.trusted, net: tr.oracle.net, line: tr.oracle.line }));
  check('the pilot flies on after training', !!(await until(() => sg.evaluate(() => window.__sg.mode() === 'play' && window.__sg.who() === 'pilot' && !window.__sg.game().over && window.__sg.game().t > 0.2))));
  await sleep(500);
  check('its chart and the Oracle\'s show its runs', (await sg.locator('[data-role="pilot-chart"]').count()) === 1 && /run/.test(await sg.locator('[data-role="reads-chart"]').getAttribute('aria-label')));
  await page.screenshot({ path: `${OUT}/pilot-panel-dark.png` });

  // Show network: the pilot's network, live in the builder.
  await sg.locator('[data-action="show-pilot"]').click({ force: true });
  const nbp = await frameWith('[data-role="live-chip"]', (t) => /Second Guess/.test(t));
  const shown = nbp && await nbp.evaluate(() => { try { const m = window.__nnb.model(); return m && m.name; } catch (_) { return null; } });
  check("Show network opens the pilot's network live in the builder", shown === 'The Pilot', String(shown));
  if (nbp) { await sleep(600); await page.screenshot({ path: `${OUT}/pilot-in-builder-dark.png` }); await closeWindowOf(nbp); }
  await raise(sg);

  // Pause and Stop.
  await sg.locator('.sg-stage').click({ force: true, position: { x: 30, y: 30 } });
  await page.keyboard.press('Space');
  check('Space pauses the pilot', !!(await until(() => sg.evaluate(() => window.__sg.mode() === 'paused'))) && /pilot is paused/.test(await text(sg, '[data-role="paused"] h2')));
  await sg.locator('[data-action="end-run"]').click({ force: true });
  check('Stop goes back to the pilot\'s title card', !!(await until(() => sg.evaluate(() => window.__sg.mode() === 'title'))) && /pilot learns to play/.test(await text(sg, '[data-role="title"]')));
  check('its network and the Oracle\'s brain for it are saved', (await fileExists(`${DATA}/pilot.nn.json`)) && (await fileExists(`${DATA}/oracle-pilot.nn.json`)));
  const ps = await readJson(`${DATA}/state.json`);
  check('and its runs, with You | Pilot and the speed', ps && ps.flyer === 'pilot' && ps.speed === 4 && ps.pilotCount >= 2 && ps.pilotRuns.length === Math.min(ps.pilotCount, 200) && ps.pilotFlown > 600 && ps.pilotRuns.every((r) => Number.isFinite(r.boss) && ['won', 'lost', 'time'].includes(r.over)), JSON.stringify(ps && { flyer: ps.flyer, speed: ps.speed, count: ps.pilotCount, flown: ps.pilotFlown, last: ps.pilotRuns[ps.pilotRuns.length - 1] }));
  const agentBefore = await sg.evaluate(() => { const a = window.__sg.agent(), g = window.__sg.G.createGame(77); return { steps: a.stats.steps, episodes: a.stats.episodes, q: a.q(window.__sg.P.senses(g)) }; });

  // Everything comes back with the window.
  await closeWindowOf(sg);
  await sleep(800);
  await page.evaluate(() => window.platform.host.openWindow('ui.second-guess'));
  sg = await frameWith('.sg-app');
  check('it opens again on the pilot', !!sg && !!(await until(() => sg.evaluate(() => !!window.__sg.agent() && window.__sg.state().flyer === 'pilot'))) && /pilot learns to play/.test(await text(sg, '[data-role="title"]')));
  if (sg) {
    const agentAfter = await sg.evaluate(() => { const a = window.__sg.agent(), g = window.__sg.G.createGame(77); return { steps: a.stats.steps, episodes: a.stats.episodes, q: a.q(window.__sg.P.senses(g)) }; });
    check('the pilot comes back as it was', agentAfter.steps === agentBefore.steps && agentAfter.episodes === agentBefore.episodes && agentAfter.q.every((v, i) => Math.abs(v - agentBefore.q[i]) < 0.01), JSON.stringify({ before: agentBefore.steps, after: agentAfter.steps }));
    check('it says it remembers how to fly', /remembers how to fly/.test(await text(sg, '[data-role="pilot-status"]')), await text(sg, '[data-role="pilot-status"]'));
    check("so does the Oracle's brain for it", (await sg.evaluate(() => window.__sg.oracle('pilot').name)) === 'The Oracle, reading the pilot' && /remembers the pilot/.test(await text(sg, '[data-role="status"]')), await text(sg, '[data-role="status"]'));
    await sleep(400);
    await page.screenshot({ path: `${OUT}/pilot-title-dark.png` });
    // Start over.
    await raise(sg);
    await sg.locator('[data-action="reset-pilot"]').click({ force: true });
    check('Start over asks once more', /Sure/.test(await text(sg, '[data-action="reset-pilot"]')));
    await sg.locator('[data-action="reset-pilot"]').click({ force: true });
    await sleep(300);
    const reset = await sg.evaluate(() => ({ steps: window.__sg.agent().stats.steps, epsilon: window.__sg.agent().epsilon, count: window.__sg.state().pilotCount, runs: window.__sg.state().pilotRuns.length }));
    check('Start over: a pilot that knows nothing yet', reset.steps === 0 && reset.epsilon === 1 && reset.count === 0 && reset.runs === 0, JSON.stringify(reset));
    // Back to You.
    await sg.locator('[data-flyer="you"]').click({ force: true });
    check('You: your title card again, no speeds', !!(await until(() => sg.evaluate(() => window.__sg.state().flyer === 'you'))) && /learns how you move/.test(await text(sg, '[data-role="title"]')) && (await sg.locator('[data-speed]').count()) === 0);
  }

  // Light.
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
  await sleep(600);
  check('the window follows the light appearance', (await sg.evaluate(() => document.documentElement.getAttribute('data-appearance'))) === 'light');
  await page.screenshot({ path: `${OUT}/title-light.png` });
  await sg.evaluate(() => { window.__sg.bot('hunter'); window.__sg.start(); });
  await sleep(2500);
  await page.screenshot({ path: `${OUT}/play-light.png` });
  await sg.evaluate(() => window.__sg.end());
}

check('no page errors', errors.length === 0, errors.join(' | '));
check('no dialogs', dialogs.length === 0, dialogs.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
