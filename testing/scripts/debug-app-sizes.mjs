// Opens every registry app (installing it first) and prints the size its window opens at, with a screenshot of each
// in testing/screenshots/app-sizes/<id>.png. Overlays (App Drawer, Spotlight, Webamp, the dock) are skipped.
// Usage: node testing/scripts/debug-app-sizes.mjs [os-port] [id,id,…] [WxH]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const PORT = process.argv[2] || '8097';
const ONLY = process.argv[3] && process.argv[3] !== 'all' ? new Set(process.argv[3].split(',')) : null;
const [VW, VH] = (process.argv[4] || '1400x900').split('x').map(Number);
const SHOTS = join(fileURLToPath(new URL('../..', import.meta.url)), 'testing/screenshots/app-sizes');
mkdirSync(SHOTS, { recursive: true });
const SKIP = new Set(['app-drawer', 'spotlight', 'wamp-client', 'dock']);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: VW, height: VH } });
page.on('dialog', (d) => d.dismiss());
await page.goto(`http://localhost:${PORT}`);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
const registry = await page.evaluate(async () => (await (await fetch('/registry.json')).json()).apps);
const rows = [];
for (const app of registry) {
  if (SKIP.has(app.id) || (ONLY && !ONLY.has(app.id))) continue;
  const html = !app.commandName;
  try {
    if (!html && !(await ensureApp(page, app.id, app.commandName))) { rows.push([app.id, 'install failed']); continue; }
    if (html) await ensureApp(page, app.id, `__none_${app.id}`).catch(() => {});
    const before = await page.locator('.window').count();
    await page.evaluate(({ cmd, id }) => (cmd ? window.platform.host.openWindow(cmd) : window.platform.host.openWindow('ui.iframe', `/opt/apps/${id}/main.html`)), { cmd: app.commandName, id: app.id });
    const opened = await page.waitForFunction((n) => document.querySelectorAll('.window').length > n, before, { timeout: 15000 }).then(() => true, () => false);
    if (!opened) { rows.push([app.id, 'no window']); continue; }
    await page.waitForTimeout(3000);
    const r = await page.evaluate(() => { const w = [...document.querySelectorAll('.window')].pop(); const b = w.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), pid: w.dataset.pid }; });
    rows.push([app.id, `${r.w}x${r.h}`]);
    await page.screenshot({ path: join(SHOTS, `${app.id}.png`) });
    await page.evaluate((pid) => { try { window.platform.host.callCommand('process.kill', Number(pid)); } catch (_) {} document.querySelector(`.window[data-pid="${pid}"]`)?.remove(); }, r.pid);
  } catch (e) { rows.push([app.id, `error: ${String(e.message || e).split('\n')[0].slice(0, 80)}`]); }
}
for (const [id, s] of rows) console.log(`${id.padEnd(30)} ${s}`);
await browser.close();
