// Debug: are the example notebook's code cells rendered by CodeMirror on open?
import { chromium } from 'playwright';
import { ensureApp } from '../security/lib/harness.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto(BASE);
for (let i = 0; i < 120 && !(await page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length)); i++) await sleep(500);
await ensureApp(page, 'notebook', 'ui.notebook');
await page.evaluate(() => window.platform.host.openWindow('ui.notebook'));
let f; for (let i = 0; i < 60 && !f; i++) { await sleep(500); f = page.frames().find(x => x.url().includes('notebook.html')); if (f && !(await f.evaluate(() => typeof cells !== 'undefined' && cells.length).catch(() => 0))) f = null; }
await sleep(1500);
console.log(JSON.stringify(await f.evaluate(() => cells.slice(0, 3).map(c => ({ type: c.type, value: c.cm.getValue().slice(0, 30), lines: c.el.querySelectorAll('.CodeMirror-line').length, h: c.el.querySelector('.CodeMirror').offsetHeight, sizer: c.el.querySelector('.CodeMirror-sizer').style.minHeight })))));
await f.evaluate(() => cells.forEach(c => c.cm.refresh()));
console.log(JSON.stringify(await f.evaluate(() => cells.slice(0, 3).map(c => ({ lines: c.el.querySelectorAll('.CodeMirror-line').length, h: c.el.querySelector('.CodeMirror').offsetHeight })))));
await browser.close();
