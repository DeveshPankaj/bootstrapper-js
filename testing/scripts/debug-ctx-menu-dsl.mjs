// Debug: the verify-files-dsl "Open with › Browser" case — where are the menu and the
// Browser button, and what is under the button's centre?
// Usage: OS_URL=http://localhost:8090 node testing/scripts/debug-ctx-menu-dsl.mjs
import { launch, bootReady, writeVfs, findFrame, fileItem, sleep } from './security/verify-files-lib.mjs';
const DIR = '/home/user1/dsltest';
const H1 = "x'),top.__pwnedDsl=1,('.txt", H2 = 'y"),top.__pwnedDsl=2,("b.txt', H3 = "d'),top.__pwnedDsl=3,('.txt";
const browser = await launch();
const page = await bootReady(await browser.newContext());
await writeVfs(page, { [`${DIR}/${H1}`]: 'one', [`${DIR}/${H2}`]: 'two', [`${DIR}/${H3}`]: 'three', [`${DIR}/plain.txt`]: 'p', [`${DIR}/script.js`]: '1', [`${DIR}/runner.run`]: '1', [`${DIR}/sub/keep.txt`]: 'k' });
await page.evaluate((d) => window.platform.host.openWindow('explorer', d), DIR);
const f = await findFrame(page, '.file-explorer .file-name:text-is("script.js")');
await fileItem(f, H2).click({ button: 'right', force: true });
for (const t of [50, 300, 800]) {
  await sleep(t);
  console.log(t, JSON.stringify(await page.evaluate(() => {
    const m = document.querySelector('.contextmenu'); const r = m.getBoundingClientRect();
    const b = [...m.querySelectorAll('button')].find(x => x.textContent.trim() === 'Browser');
    const br = b.getBoundingClientRect();
    const hit = document.elementFromPoint(br.x + br.width / 2, br.y + br.height / 2);
    return { menu: [Math.round(r.top), Math.round(r.left), Math.round(r.height), m.scrollTop, m.scrollHeight], btn: [Math.round(br.top), Math.round(br.left)], vis: m.style.visibility, hit: hit && (hit.textContent || hit.tagName).trim().slice(0, 20), vh: innerHeight };
  })));
}
await browser.close();
