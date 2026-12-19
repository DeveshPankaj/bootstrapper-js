// Boots the OS several times in fresh profiles and reports, per boot: time to the desktop,
// whether Files registered, whether Settings › Managers renders, and every page error and
// console error. For chasing boot races that a single test run hits only sometimes (for
// example after swapping the UI library: `npx webpack --env ui=preact`).
//
//   node testing/scripts/perf/debug-boot-repeat.mjs [port] [boots]      (default 8090, 6)
import { chromium } from 'playwright';

const PORT = process.argv[2] || '8090';
const BOOTS = Number(process.argv[3] || 6);
const BASE = process.env.BASE_URL || `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
let bad = 0;
try {
  for (let i = 1; i <= BOOTS; i++) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${String(e.stack || e.message).split('\n').slice(0, 3).join(' ⟵ ')}`));
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text().slice(0, 240)}`); });
    const t0 = Date.now();
    const row = { boot: i, desktopMs: null, files: false, settings: false };
    try {
      await page.goto(BASE + '/');
      await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
      row.desktopMs = Date.now() - t0;
      await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 }).catch(() => problems.push('spinner still active after 60 s'));
      row.files = await page.waitForFunction(() => !!window.platform?.host?.getCommand('explorer'), null, { timeout: 20000 }).then(() => true, () => false);
      await page.evaluate(() => window.platform.host.openWindow('ui.settings', '20-managers'));
      for (let t = 0; t < 40 && !row.settings; t++) {
        for (const fr of page.frames()) {
          if (await fr.evaluate(() => document.querySelector('.settings-page-title')?.textContent === 'Managers').catch(() => false)) { row.settings = true; break; }
        }
        if (!row.settings) await sleep(250);
      }
    } catch (e) {
      problems.push(`script: ${String(e.message).split('\n')[0]}`);
    }
    const ok = row.files && row.settings && !problems.some((p) => p.startsWith('pageerror'));
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'BAD '} ${JSON.stringify(row)}`);
    for (const p of problems) console.log(`       ${p}`);
    if (!ok) await page.screenshot({ path: new URL(`../../screenshots/debug-boot-repeat-${i}.png`, import.meta.url).pathname }).catch(() => {});
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(`\n${BOOTS - bad}/${BOOTS} boots OK`);
process.exit(bad ? 1 : 0);
