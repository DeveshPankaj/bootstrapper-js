// SQLite Charts: a desktop widget's life. Open the app, open the sample database, chart a
// table (average price by category), add it to the desktop, check it's saved in
// /etc/widgets/instances.json, close the window (the widget stays), then remove it with
// its close button (gone from the desktop and the file).
// The app's own UI is covered by test-sqlite-charts.mjs.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-sqlite-charts-widget.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
const instances = () => page.evaluate(() => {
  try { return JSON.parse(window.platform.host.getFS().readFileSync('/etc/widgets/instances.json', 'utf8')).filter((w) => w.typeId === 'sqlite-chart'); } catch (_) { return []; }
});
const windows = () => page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.sqlite-charts').map((p) => p.pid));

try {
  await page.goto(BASE);
  await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
  await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
  check('ui.sqlite-charts is registered', await ensureApp(page, 'sqlite-charts', 'ui.sqlite-charts'));

  await page.evaluate(() => window.platform.host.openWindow('ui.sqlite-charts'));
  const f = await until(async () => {
    for (const fr of page.frames()) if (await fr.evaluate(() => !!document.querySelector('.sc-welcome')).catch(() => false)) return fr;
    return null;
  });
  check('the window opens', !!f && (await windows()).length === 1);
  await until(() => f.evaluate(() => { const b = document.querySelector('[data-testid="sc-sample"]'); return b && !b.disabled; }), 60000);
  await f.locator('[data-testid="sc-sample"]').evaluate((el) => el.click());
  await until(() => f.evaluate(() => !!document.querySelector('.sc-table-row[data-table="products"]')));
  check('the sample database is written to the vfs', await page.evaluate(() => window.platform.host.getFS().existsSync('/home/user1/sample-charts.db')));

  // Chart the products table: labels = category, value = price, averaged.
  await f.locator('.sc-table-row[data-table="products"] .sc-table-name').evaluate((el) => el.click());
  await until(() => f.evaluate(() => document.querySelectorAll('[data-testid="sc-table"] tbody tr').length === 12));
  await f.locator('[data-testid="sc-view-chart"]').evaluate((el) => el.click());
  await f.locator('[data-testid="sc-label-col"]').selectOption('1', { force: true });
  const values = await f.evaluate(() => [...document.querySelectorAll('.sc-check input')].map((c) => c.checked));
  check('price, the first column of numbers, is charted', values.join() === 'true,false', values.join());
  await f.locator('[data-testid="sc-combine"]').selectOption('avg', { force: true });
  await sleep(200);
  const bars = await f.evaluate(() => [...document.querySelectorAll('[data-testid="sc-chart"] .sc-bar-row')].map((r) => r.firstChild.textContent));
  check('average price by category: one bar per category', bars.join() === 'Home,Office,Electronics,Outdoor', bars.join());

  const before = (await instances()).length;
  await f.locator('[data-testid="sc-add-widget"]').evaluate((el) => el.click());
  const saved = await until(async () => { const list = await instances(); return list.length > before ? list[list.length - 1] : null; }, 3000);
  check('Add to Desktop saves the widget', !!saved && saved.config.chartType === 'bar' && saved.config.combine === 'avg' && saved.config.labelCol === 1 && saved.config.valueCol === 2 && saved.title === 'Average price by category', JSON.stringify({ title: saved?.title, ...saved?.config }));
  const drawn = await until(() => page.evaluate((id) => document.querySelectorAll(`.widget[data-widget="${id}"] .sc-bar-row`).length || null, saved?.id), 30000);
  check('the widget draws on the desktop', drawn === 4, String(drawn));

  for (const pid of await windows()) await page.evaluate((p) => window.platform.host.callCommand('process.kill', p), pid);
  await sleep(500);
  check('the window closes', (await windows()).length === 0);
  check('the widget stays after the window closes', await page.evaluate((id) => !!document.querySelector(`.widget[data-widget="${id}"] .sc-bar-row`), saved?.id));
  await page.screenshot({ path: `${OUT}/sqlite-charts-widget-added.png` });

  await page.evaluate((id) => document.querySelector(`.widget[data-widget="${id}"] .widget-close`).click(), saved?.id);
  await sleep(400);
  check('its close button removes it from the desktop', await page.evaluate((id) => !document.querySelector(`.widget[data-widget="${id}"]`), saved?.id));
  check('…and from instances.json', !(await instances()).some((w) => w.id === saved?.id));
} catch (e) {
  check('script error', false, String((e && e.stack) || e));
}
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
