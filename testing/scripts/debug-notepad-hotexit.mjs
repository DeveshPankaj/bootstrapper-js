// Debug: Notepad hot exit (unsaved edits backed up on close, restored with the workspace).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-notepad-hotexit.mjs
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const WS = '/home/user1/np-hx';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
page.on('console', (m) => { if (/notepad|backup/i.test(m.text())) console.log('console:', m.text()); });
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }, null, { timeout: 60000 });
await page.evaluate((WS) => {
  const fs = window.platform.host.getFS();
  if (!fs.existsSync(WS)) fs.mkdirSync(WS);
  fs.writeFileSync(`${WS}/data.json`, '{ "a": 1 }\n');
}, WS);
const frame = async () => { for (const fr of [...page.frames()].reverse()) if (await fr.evaluate(() => !!window.__notepad).catch(() => false)) return fr; return null; };
await page.evaluate((WS) => window.platform.host.openWindow('ui.notepad', WS), WS);
let f; for (let i = 0; i < 60 && !(f = await frame()); i++) await sleep(250);
await f.locator(`.np-row[data-path="${WS}/data.json"]`).evaluate((el) => el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
await sleep(300);
await f.evaluate(() => { const v = window.__notepad.view(); v.dispatch({ selection: { anchor: 0 } }); v.focus(); });
await page.keyboard.type('// keep me\n');
await sleep(300);
console.log('before close', JSON.stringify(await f.evaluate(() => window.__notepad.snapshot())));
await page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.notepad').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
await sleep(600);
console.log('backups', await page.evaluate(() => { const fs = window.platform.host.getFS(); const d = '/home/user1/.local/share/notepad/backups'; return fs.existsSync(d) ? fs.readdirSync(d).map((n) => fs.readFileSync(`${d}/${n}`, 'utf8').slice(0, 200)) : []; }));
console.log('state', await page.evaluate(() => window.platform.host.getFS().readFileSync('/home/user1/.local/share/notepad/state.json', 'utf8').slice(0, 600)));
await page.evaluate(() => window.platform.host.openWindow('ui.notepad'));
f = null; for (let i = 0; i < 60 && !(f = await frame()); i++) await sleep(250);
await sleep(500);
console.log('after reopen', JSON.stringify(await f.evaluate(() => window.__notepad.snapshot())));
console.log('text', JSON.stringify(await f.evaluate(() => window.__notepad.view().state.doc.toString())));
console.log('toast', await f.evaluate(() => document.querySelector('.np-toast')?.textContent));
await browser.close();
