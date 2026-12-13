// Focus probe for Remote Machines menus and dialogs (fake bridge): where the keyboard goes after a
// context menu opens, after a menu item opens a dialog, and the dialog's text selection.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-remote-machines-focus.mjs
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
import { startFakeBridge } from './lib/fake-ssh-bridge.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(120)) { const v = await fn().catch(() => null); if (v) return v; } return null; };
const B = await startFakeBridge({ port: 7197 });
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', (e.stack || e.message).split('\n').slice(0, 6).join(' / ')));
page.on('dialog', (d) => d.accept());
const where = (f) => f.evaluate(() => { const a = document.activeElement; return `${document.hasFocus() ? 'doc-focused' : 'doc-NOT-focused'} ${a?.tagName}.${a?.className || ''} ${a?.getAttribute?.('aria-label') || ''}`; });
try {
  await page.goto(BASE);
  await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
  await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
  await ensureApp(page, 'remote-machines', 'ui.remote-machines');
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  const f = await until(async () => { for (const fr of page.frames()) if (await fr.locator('#bridge').count().catch(() => 0)) return fr; return null; });
  await until(() => f.evaluate(() => !!window.__remoteMachines));
  await f.locator('#bridge').click({ force: true });
  await f.locator('.modal input[type=url]').fill(B.url);
  await f.locator('.modal button', { hasText: /^Save$/ }).click({ force: true });
  await until(async () => /Bridge 1\.3\.0/.test(await f.locator('#bridge').textContent()));
  await f.locator('#add-btn').click({ force: true });
  await f.locator('.modal input[placeholder^="user@host"]').fill('demo@web.test');
  await f.locator('.modal input[type=password]').first().fill('secret');
  await f.locator('.modal button', { hasText: 'Add and connect' }).click({ force: true });
  await until(() => f.locator('.modal button', { hasText: 'Trust and connect' }).count());
  await f.locator('.modal button', { hasText: 'Trust and connect' }).click({ force: true });
  await until(() => f.evaluate(() => window.__remoteMachines.stateOf(window.__remoteMachines.conns[0]).session.status === 'online'));
  await f.evaluate(() => window.__remoteMachines.loadDir(window.__remoteMachines.conns[0], '/home/demo'));
  await until(() => f.locator('tr.item[data-path="/home/demo/notes.txt"]').count());
  console.log('before right-click:', await where(f));
  await f.locator('tr.item[data-path="/home/demo/notes.txt"]').click({ button: 'right', force: true });
  await sleep(200);
  console.log('menu open:', await f.locator('.menu').count(), await where(f));
  await page.keyboard.press('Escape');
  await sleep(200);
  console.log('after Escape: menus', await f.locator('.menu').count(), await where(f));
  await f.locator('button[aria-label="More for notes.txt"]').click({ force: true });
  await sleep(200);
  console.log('More menu:', await f.locator('.menu').count(), await where(f));
  await f.locator('.menu .menu-item', { hasText: 'Rename…' }).click({ force: true });
  await sleep(50);
  console.log('rename +50ms:', await where(f), JSON.stringify(await f.evaluate(() => { const i = document.querySelector('.modal input'); return i && [i.value, i.selectionStart, i.selectionEnd]; })));
  await sleep(300);
  console.log('rename +350ms:', await where(f), JSON.stringify(await f.evaluate(() => { const i = document.querySelector('.modal input'); return i && [i.value, i.selectionStart, i.selectionEnd]; })));
  // Terminals opened and closed at once, and a theme switch while the Terminal tab is hidden: xterm
  // must not throw ("reading 'dimensions'") from a frame it queued before.
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  const R = (fn, arg) => f.evaluate(fn, arg);
  for (let i = 0; i < 6; i++) {
    await R(async () => { const M = window.__remoteMachines; const c = M.conns[0]; await M.openTerminal(c, {}); });
    await R(() => { const M = window.__remoteMachines; const st = M.stateOf(M.conns[0]); const t = st.terms.list[st.terms.list.length - 1]; document.querySelector('.term-tab.on .x').click(); return st.terms.list.length; });
    await sleep(i * 30);
  }
  console.log('open/close x6 errors:', errs.length, errs.slice(0, 2));
  await R(async () => { const M = window.__remoteMachines; await M.openTerminal(M.conns[0], {}); });
  await f.locator('.tabs button', { hasText: 'Files' }).click({ force: true });
  for (const m of ['light', 'dark', 'light', 'dark']) { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(150); }
  await f.locator('.tabs button', { hasText: 'Terminal' }).click({ force: true });
  await sleep(500);
  console.log('theme switches while hidden, errors:', errs.length, errs.slice(0, 2));
} finally {
  await browser.close();
  await B.close();
}
