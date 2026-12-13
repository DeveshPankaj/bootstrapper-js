// Debug: how long after load until the desktop shows, the background spinner stops, and ui.notepad registers.
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8090';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
for (let run = 0; run < 2; run++) {
  const t0 = Date.now();
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  const tDesk = Date.now() - t0;
  let tNotepad = null, tIdle = null;
  while (Date.now() - t0 < 60000 && (tNotepad == null || tIdle == null)) {
    const s = await page.evaluate(() => ({
      n: !!window.platform?.host?.getCommand?.('ui.notepad'),
      busy: !!document.querySelector('#wos-background-spinner.active'),
    })).catch(() => ({}));
    if (s.n && tNotepad == null) tNotepad = Date.now() - t0;
    if (s.n && !s.busy && tIdle == null) tIdle = Date.now() - t0;
    await page.waitForTimeout(200);
  }
  console.log(JSON.stringify({ run, tDesk, tNotepad, tIdle }));
}
await browser.close();
