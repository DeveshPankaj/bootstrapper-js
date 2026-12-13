// Debug: does ?app=ui.notepad open Notepad on a fresh profile? Prints the launcher's console lines.
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8090';
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', m => { const t = m.text(); if (/query-launch|notepad/i.test(t)) console.log('console:', t); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await page.goto(BASE + '/?app=ui.notepad');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await page.waitForTimeout(8000);
const info = await page.evaluate(() => ({
  windows: [...document.querySelectorAll('.window')].map(w => w.getAttribute('data-command') || w.className),
  has: !!window.platform?.host?.getCommand?.('ui.notepad'),
  meta: window.platform?.host?.getCommand?.('ui.notepad')?.meta,
}));
console.log(JSON.stringify(info));
await browser.close();
