// Screenshots of Remote Machines against the fake bridge (testing/scripts/lib/fake-ssh-bridge.mjs):
// add web.test, trust its key, then Files, Terminal, Containers and Monitor.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-remote-machines-baseline.mjs [label]
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { startFakeBridge } from './lib/fake-ssh-bridge.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const LABEL = process.argv[2] || 'before';
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) { const v = await fn().catch(() => null); if (v) return v; } return null; };

const bridge = await startFakeBridge({ port: 7199 });
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));
page.on('dialog', (d) => d.accept());
try {
  await page.goto(BASE);
  await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
  await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
  console.log('installed', await ensureApp(page, 'remote-machines', 'ui.remote-machines'));
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  const f = await until(async () => { for (const fr of page.frames()) if (await fr.locator('#bridge').count().catch(() => 0)) return fr; return null; });
  await sleep(800);
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-welcome.png` });
  await f.locator('#bridge').click({ force: true });
  await f.locator('.modal input[type=url]').fill(bridge.url);
  await f.locator('.modal button:has-text("Save")').click({ force: true });
  await sleep(500);
  await f.locator('#add-btn').click({ force: true });
  await f.locator('.modal input[placeholder^="user@host"]').fill('demo@web.test');
  await f.locator('.modal input[type=password]').first().fill('secret');
  await f.locator('.modal button:has-text("Add and connect")').click({ force: true });
  await until(() => f.locator('.modal button:has-text("Trust and connect")').count());
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-hostkey.png` });
  await f.locator('.modal button:has-text("Trust and connect")').click({ force: true });
  await until(() => f.evaluate(() => window.__remoteMachines.stateOf(window.__remoteMachines.conns[0]).session.status === 'online'));
  await f.evaluate(() => window.__remoteMachines.loadDir(window.__remoteMachines.conns[0], '/home/demo'));
  await sleep(600);
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-files.png` });
  await f.evaluate(() => window.__remoteMachines.openTerminal(window.__remoteMachines.conns[0], {}));
  await sleep(800);
  await page.keyboard.type('hostname\n');
  await sleep(400);
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-terminal.png` });
  await f.locator('.tabs button', { hasText: 'Containers' }).click({ force: true });
  await sleep(800);
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-containers.png` });
  await f.locator('.tabs button', { hasText: 'Monitor' }).click({ force: true });
  await sleep(1200);
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-monitor.png` });
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
  await sleep(500);
  await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-monitor-light.png` });
  for (const tab of ['Files', 'Terminal', 'Containers']) {
    await f.locator('.tabs button', { hasText: tab }).click({ force: true });
    await sleep(700);
    await page.screenshot({ path: `${OUT}/remote-machines-${LABEL}-${tab.toLowerCase()}-light.png` });
  }
  console.log('logins', JSON.stringify(bridge.logins.map((l) => [l.host, !!l.hostKey])));
  console.log('errors', JSON.stringify(errors));
} finally {
  await browser.close();
  await bridge.close();
}
