// Second Guess in the browser, for looking at it: plays each phase of the fight with a bot (after the
// brain has learned it), takes screenshots, and reports whether the game keeps real time while it
// trains (game seconds per wall second; the loop drops time when a frame takes over 100 ms).
// Usage: node testing/scripts/debug-second-guess-ui.mjs [port] [dark|light] [bot]
// Screenshots: testing/screenshots/second-guess/debug-*.png
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const port = process.argv[2] || '8090', mode = process.argv[3] === 'light' ? 'light' : 'dark', botName = process.argv[4] || 'hunter';
const BASE = `http://localhost:${port}`, OUT = 'testing/screenshots/second-guess';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) { const v = await fn().catch(() => null); if (v) return v; }
  return null;
};

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), mode);
await ensureApp(page, 'nn-builder', 'ui.nn-builder');
await ensureApp(page, 'second-guess', 'ui.second-guess');
await page.evaluate(() => window.platform.host.openWindow('ui.second-guess'));
const sg = await until(async () => { for (const f of page.frames()) if (await f.locator('.sg-app').count().catch(() => 0)) return f; return null; });
if (!sg) { console.log('the window did not open'); await browser.close(); process.exit(1); }
await until(() => sg.evaluate(() => !!window.__sg.model()));
const S = (fn, arg) => sg.evaluate(fn, arg);

const learned = await S((b) => window.__sg.simulate(30, b), botName === 'random' || botName === 'hunter' ? botName : 'habit');
console.log(`learned ${Math.round(learned.played)} s of ${botName}: line off ${learned.line.err.toFixed(1)}, net off ${learned.net ? learned.net.err.toFixed(1) : '—'}, trusted ${learned.trusted}`);

// Real time: game seconds per wall second while it plays and trains.
await S((b) => { window.__sg.bot(b); window.__sg.start(); }, botName);
await sleep(500);
const t0 = await S(() => window.__sg.game().t), w0 = Date.now();
await sleep(4000);
const t1 = await S(() => window.__sg.game().t), w1 = Date.now();
console.log(`real time: ${((t1 - t0) / ((w1 - w0) / 1000)).toFixed(2)} game s per s; training steps ${await S(() => window.__sg.model().steps)}`);
await page.screenshot({ path: `${OUT}/debug-${mode}-phase1.png` });

for (const [phase, hp] of [[2, 190], [3, 90]]) {
  const ok = await S((h) => { const g = window.__sg.game(); if (g.over) return false; g.boss.hp = h; g.player.shields = 3; return true; }, hp);
  if (!ok) { await S((b) => { window.__sg.bot(b); window.__sg.start(); }, botName); await S((h) => { window.__sg.game().boss.hp = h; }, hp); }
  await sleep(phase === 3 ? 7000 : 5000);
  const st = await S(() => { const g = window.__sg.game(); return { phase: g.boss.phase, bullets: g.bullets.length, over: g.over, t: g.t, shields: g.player.shields }; });
  console.log(`phase ${phase}: ${JSON.stringify(st)}`);
  await page.screenshot({ path: `${OUT}/debug-${mode}-phase${phase}.png` });
}

// Without the side panel: a wider arena.
await S(() => window.__sg.setSetting('panel', false));
await sleep(1200);
await page.screenshot({ path: `${OUT}/debug-${mode}-no-panel.png` });
await S(() => window.__sg.setSetting('panel', true));
await S(() => window.__sg.end());
console.log(errors.length ? `errors: ${errors.join(' | ')}` : 'no errors');
await browser.close();
