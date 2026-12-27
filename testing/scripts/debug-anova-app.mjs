// Opens the ANOVA app in the OS (installed from the registry) and runs one scenario, printing
// the app's state after each step. For chasing a failure in test-anova.mjs without the whole run.
//   BASE_URL=http://localhost:8080 node testing/scripts/debug-anova-app.mjs <untick|keys|memory>
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
import { waitForFileDialog, cancelFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || process.env.OS_URL || 'http://localhost:8080').replace(/\/$/, '');
const which = process.argv[2] || 'untick';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 920 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('console', m.type(), m.text().slice(0, 300)); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 120000 });
console.log('installed', await ensureApp(page, 'anova', 'ui.anova'));
async function open(...args) {
  await page.evaluate((a) => window.platform.host.openWindow('ui.anova', ...a), args);
  for (let i = 0; i < 60; i++) {
    const h = await page.locator('.window[data-name="ui.anova"] iframe').last().elementHandle().catch(() => null);
    const f = h && (await h.contentFrame());
    if (f && (await f.locator('.av-app').count())) return f;
    await sleep(250);
  }
  throw new Error('no window');
}
const show = async (f, label) => console.log(label, JSON.stringify(await f.evaluate(() => { const s = window.__anova.state(); return { setup: s.setup, error: s.error, apa: s.apa && s.apa.slice(0, 160), hash: s.dataHash.slice(0, 12) }; })));
let f = await open();

if (which === 'untick') {
  await f.evaluate(() => window.__anova.openSample('roundingtimes'));
  await sleep(1500);
  await show(f, 'before');
  const boxes = f.locator('[data-role="columns"] input[type="checkbox"]');
  console.log('boxes', await boxes.count(), await boxes.evaluateAll((b) => b.map((x) => x.checked)));
  await boxes.first().click({ force: true });
  await sleep(800);
  console.log('after click', await boxes.evaluateAll((b) => b.map((x) => x.checked)));
  await show(f, 'after');
}
if (which === 'keys') {
  await f.evaluate(() => window.__anova.openSample('plantgrowth'));
  await sleep(1500);
  console.log('active in frame', await f.evaluate(() => document.activeElement && document.activeElement.tagName));
  await f.locator('.av-status').click({ force: true });
  console.log('active after click', await f.evaluate(() => document.activeElement && document.activeElement.tagName), await page.evaluate(() => document.activeElement && document.activeElement.tagName));
  await page.keyboard.press('Meta+s');
  console.log('dialog after Meta+s', await waitForFileDialog(page, 3000));
  await cancelFileDialog(page);
  await page.keyboard.press('Control+s');
  console.log('dialog after Control+s', await waitForFileDialog(page, 3000));
  await cancelFileDialog(page);
}
if (which === 'memory') {
  await page.evaluate(() => { const fs = window.platform.host.getFS(); fs.writeFileSync('/home/user1/m.csv', 'y,g\n1,a\n2,a\n3,a\n4,b\n5,b\n7,b\n'); });
  await f.evaluate(() => window.__anova.openPath('/home/user1/m.csv'));
  await sleep(1500);
  await f.locator('.av-seg[aria-label="Panel"] button[data-value="report"]').click({ force: true });
  await f.locator('input[data-role="datasetTitle"]').fill('Memory test');
  await sleep(1500);
  console.log('field', await f.locator('input[data-role="datasetTitle"]').inputValue());
  const stateNow = () => page.evaluate(() => JSON.parse(window.platform.host.getFS().readFileSync('/home/user1/.local/share/anova/state.json', 'utf8')).files.map((x) => ({ key: x.key, cite: x.cite })));
  console.log('state', JSON.stringify(await stateNow()));
  await page.evaluate(() => document.querySelector('.window[data-name="ui.anova"] .wm-close, .window[data-name="ui.anova"] [title="close window"]')?.click());
  await sleep(800);
  console.log('state after close', JSON.stringify(await stateNow()));
  f = await open('/home/user1/m.csv');
  await sleep(1500);
  console.log('citation', await f.evaluate(() => window.__anova.report().citation));
}
await browser.close();
