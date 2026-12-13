// Debug: right-click a file in Files, click "Browser" in the Open-with group, report
// what opened and where the button was.
// Usage: OS_URL=http://localhost:8090 node testing/scripts/debug-ctx-menu-click.mjs
import { launch, bootReady, findFrame, fileItem, sleep, clickMenu } from './security/verify-files-lib.mjs';
const browser = await launch();
const page = await bootReady(await browser.newContext());
page.on('console', m => { if (/contextmenu|error/i.test(m.text())) console.log('console', m.text().slice(0, 200)); });
await page.evaluate(() => { window.fs.mkdirSync('/home/user1/ctxdbg'); window.fs.writeFileSync('/home/user1/ctxdbg/a.html', '<p>x</p>'); });
await page.evaluate(() => window.platform.host.openWindow('explorer', '/home/user1/ctxdbg'));
const f = await findFrame(page, '.file-item');
await fileItem(f, 'a.html').click({ button: 'right', force: true });
await sleep(300);
const before = await page.evaluate(() => { const b = [...document.querySelectorAll('.contextmenu button')].find(x => x.textContent.trim() === 'Browser'); const r = b.getBoundingClientRect(); return { top: Math.round(r.top), vh: innerHeight }; });
console.log('button before click', JSON.stringify(before));
console.log('clicked', await clickMenu(page, 'Browser'));
await sleep(1500);
console.log('windows', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('.window')].map(w => w.dataset.name))));
await browser.close();
