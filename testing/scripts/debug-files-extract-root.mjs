// Repro for verify-files-zipslip's "Extract in /" step: a zip in / extracted with Files' "Extract here", with
// screenshots of the menu and of the result (testing/screenshots/files-extract-root-*.png).
// Usage: OS_URL=http://localhost:8097 node testing/scripts/debug-files-extract-root.mjs
import { launch, bootReady, sleep, findFrame, fileItem, clickMenu, vfs } from './security/verify-files-lib.mjs';

const browser = await launch();
const page = await bootReady(await browser.newContext());
// A stored zip with one entry, rootok-zip.txt = "fine".
const zip = Buffer.from('UEsDBBQAAAgAAAAAAADjlGqtBAAAAAQAAAAOAAAAcm9vdG9rLXppcC50eHRmaW5lUEsBAhQAFAAACAAAAAAAAOOUaq0EAAAABAAAAA4AAAAAAAAAAAAAAAAAAAAAAHJvb3Rvay16aXAudHh0UEsFBgAAAAABAAEAPAAAADAAAAAAAA==', 'base64');
const extra = Number(process.env.EXTRA || 0);   // more entries in /, so the zip sits lower in the window
await page.evaluate((n) => { for (let i = 0; i < n; i++) window.fs.writeFileSync(`/a-filler-${i}.txt`, 'x'); }, extra);
await vfs.writeBytes(page, '/root-test.zip', zip);
await page.evaluate(() => window.platform.host.openWindow('explorer', '/'));
const fx = await findFrame(page, '.file-explorer .file-name:text-is("root-test.zip")');
const item = fileItem(fx, 'root-test.zip');
console.log('item box', await item.boundingBox());
await item.click({ button: 'right', force: true });
await sleep(400);
console.log('element at the click', await page.evaluate(() => { const w = [...document.querySelectorAll('.window')].pop(); return w ? JSON.stringify(w.getBoundingClientRect()) : ''; }));
console.log('menu', await page.evaluate(() => [...document.querySelectorAll('.contextmenu button')].map((b) => b.innerText.trim()).join(' | ')));
await page.screenshot({ path: 'testing/screenshots/files-extract-root-menu.png' });
console.log('clicked', await clickMenu(page, 'Extract here'));
await sleep(800);
await page.screenshot({ path: 'testing/screenshots/files-extract-root-after.png' });
console.log('extracted', await vfs.exists(page, '/rootok-zip.txt'));
await browser.close();
