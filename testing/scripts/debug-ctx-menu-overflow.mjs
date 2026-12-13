// Debug: an explorer file context menu with many entries — where is the last button,
// and what is at its centre?
// Usage: OS_URL=http://localhost:8090 node testing/scripts/debug-ctx-menu-overflow.mjs
import { launch, bootReady, findFrame, fileItem, sleep } from './security/verify-files-lib.mjs';
const browser = await launch();
const page = await bootReady(await browser.newContext({ viewport: { width: 1280, height: 720 } }));
await page.evaluate(() => { window.fs.mkdirSync('/home/user1/ctxdbg'); window.fs.writeFileSync('/home/user1/ctxdbg/a.html', '<p>x</p>'); });
await page.evaluate(() => window.platform.host.openWindow('explorer', '/home/user1/ctxdbg'));
const f = await findFrame(page, '.file-item');
await fileItem(f, 'a.html').click({ button: 'right', force: true });
await sleep(800);
console.log(JSON.stringify(await page.evaluate(() => {
  const m = document.querySelector('.contextmenu');
  const r = m.getBoundingClientRect();
  const btns = [...m.querySelectorAll('button')];
  const last = btns[btns.length - 1].getBoundingClientRect();
  const hit = document.elementFromPoint(last.x + last.width / 2, last.y + last.height / 2);
  return { menu: [r.top, r.height, r.bottom].map(Math.round), viewport: innerHeight, inline: m.getAttribute('style'), count: btns.length,
    last: [btns[btns.length - 1].textContent, Math.round(last.top), Math.round(last.bottom)], hit: hit && (hit.textContent || hit.tagName).slice(0, 30) };
}), null, 1));
await browser.close();
