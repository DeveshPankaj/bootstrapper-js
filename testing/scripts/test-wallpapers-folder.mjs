// Settings › Wallpaper: "Set Wallpapers Folder" asks the system file dialog for a folder
// (src/core/layout/file-dialog.tsx), saves it as `wallpapers_dir` in /user-preferences.json, and
// the folder's images join the wallpaper grid. "Choose from Files" asks for an image, with
// other files dimmed.
// Screenshot: testing/screenshots/wallpapers-folder.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-wallpapers-folder.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { chooseInFileDialog, waitForFileDialog, fileDialogRows, cancelFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (err) => errors.push(err.message));
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);

const DIR = '/home/user1/my-wallpapers';
await page.evaluate((dir) => {
  const fs = window.fs;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  fs.writeFileSync(`${dir}/wp1.png`, Buffer.from(png));
  fs.writeFileSync(`${dir}/wp2.png`, Buffer.from(png));
  fs.writeFileSync(`${dir}/notanimage.txt`, 'hello');
  window.platform.host.openWindow('ui.settings');
}, DIR);

const settings = await until(async () => {
  for (const f of page.frames()) if (await f.locator('.settings-sidebar, nav').locator('text=Wallpaper').count().catch(() => 0)) return f;
  return null;
}, 20000);
check('Settings opens', !!settings);
await settings.locator('text=Wallpaper').first().click({ force: true });
await until(() => settings.locator('.wallpaper-card').count(), 10000);
const before = await settings.locator('.wallpaper-card').count();

await settings.locator('button', { hasText: 'Choose from Files' }).click({ force: true });
check('"Choose from Files" opens the system file dialog', (await waitForFileDialog(page)) === 'open');
await page.locator('.wos-file-dialog .fd-filter').fill(DIR);
await page.locator('.wos-file-dialog .fd-filter').press('Enter');
await sleep(300);
const rows = await fileDialogRows(page);
check('…where only images can be picked', rows.find((r) => r.name === 'notanimage.txt')?.dim === true && rows.find((r) => r.name === 'wp1.png')?.dim === false, JSON.stringify(rows.map((r) => [r.name, r.dim])));
await cancelFileDialog(page);

await settings.locator('button', { hasText: 'Set Wallpapers Folder' }).click({ force: true });
check('"Set Wallpapers Folder" asks for a folder', (await waitForFileDialog(page)) === 'folder');
await chooseInFileDialog(page, DIR);
const saved = await until(() => page.evaluate(() => JSON.parse(window.fs.readFileSync('/user-preferences.json', 'utf-8')).wallpapers_dir), 5000);
check('the folder is saved as wallpapers_dir', saved === DIR, String(saved));
const after = await until(async () => { const n = await settings.locator('.wallpaper-card').count(); return n >= before + 2 ? n : 0; }, 5000);
check('its images join the wallpaper grid', !!after, `${before} → ${await settings.locator('.wallpaper-card').count()}`);
await page.screenshot({ path: 'testing/screenshots/wallpapers-folder.png' });

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
