// Settings › Context Menu: drag an item into a submenu, then Undo, printing the
// tree after each step (investigating Undo after a drag).
import { chromium } from 'playwright';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.on('console', m => { if (/cm-debug/.test(m.text())) console.log(m.text()); });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForTimeout(3000);
await page.evaluate(() => window.fs.writeFileSync('/etc/contextmenu.json', JSON.stringify([
  { id: 'a', type: 'action', title: 'Alpha', command: 'ui.terminal', window: true },
  { id: 's', type: 'submenu', title: 'Sub', children: [{ id: 'c', type: 'action', title: 'Child', command: 'ui.terminal', window: true }] },
  { id: 'b', type: 'action', title: 'Beta', command: 'ui.terminal', window: true },
])));
await page.evaluate(() => window.platform.host.openWindow('ui.settings', '12-context-menu'));
let f;
for (let i = 0; i < 60 && !f; i++) { for (const fr of page.frames()) if (await fr.locator('.cm-page').count().catch(() => 0)) f = fr; await sleep(250); }
await sleep(500);
const rows = () => f.evaluate(() => [...document.querySelectorAll('.cm-tree .cm-row')].map(r => (r.closest('.cm-children') ? '  ' : '') + (r.querySelector('.cm-row-title')?.textContent ?? '—')).join(' | '));
const row = (t) => f.locator('.cm-row').filter({ has: f.locator('.cm-row-title', { hasText: new RegExp(`^${t}$`) }) }).first();
console.log('start      ', await rows());
await f.evaluate(() => {
  const seen = {};
  for (const t of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend', 'mousedown', 'mouseup']) {
    document.addEventListener(t, (e) => {
      seen[t] = (seen[t] || 0) + 1;
      if (t !== 'dragover' || seen[t] < 3) console.log('cm-debug', t, e.target.className || e.target.tagName, 'defaultPrevented=' + e.defaultPrevented);
    }, false);
  }
  window.__seen = seen;
});
// Playwright's dragTo starts no HTML5 drag in this nested frame; fire the events.
const dropped = await f.evaluate(([a, b, where]) => {
  const find = t => [...document.querySelectorAll('.cm-row')].find(r => r.querySelector('.cm-row-title')?.textContent === t);
  const src = find(a), dst = find(b), dt = new DataTransfer();
  const fire = (el, type, x, y) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
  const s = src.getBoundingClientRect(), d = dst.getBoundingClientRect();
  fire(src, 'dragstart', s.left + 10, s.top + 5);
  const x = d.left + 20, y = d.top + d.height * where;
  fire(dst, 'dragenter', x, y); fire(dst, 'dragover', x, y); fire(dst, 'dragover', x, y);
  const ok = !fire(dst, 'drop', x, y);
  fire(src, 'dragend', x, y);
  return ok;
}, ['Beta', 'Sub', 0.5]);
console.log('drop accepted', dropped);
await sleep(300);
console.log('after drag ', await rows(), JSON.stringify(await f.evaluate(() => window.__seen)));
await f.locator('[data-testid=cm-undo]').click({ force: true });
await sleep(300);
console.log('after undo ', await rows());
await f.locator('[data-testid=cm-undo]').click({ force: true });
await sleep(300);
console.log('after undo2', await rows());
console.log('undo disabled now?', await f.locator('[data-testid=cm-undo]').isDisabled());
await browser.close();
