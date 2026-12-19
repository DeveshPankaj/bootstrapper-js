// Debug helper: opens a long Markdown file in the Markdown app and prints where an outline
// click scrolls to. Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug/debug-markdown-scroll.mjs
import { chromium } from 'playwright';
import { ensureApp } from '../security/lib/harness.mjs';
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1300, height: 860 } })).newPage();
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await ensureApp(page, 'markdown-reader', 'ui.markdown');
page.on('console', (m) => { if (m.text().startsWith('[dbg]')) console.log(m.text()); });
await page.evaluate(() => {
  const p = '/opt/apps/markdown-reader/main.js';
  let src = window.fs.readFileSync(p, 'utf8');
  src = src.replace('const scrollToAnchor = (id, smooth = true) => {', 'const scrollToAnchor = (id, smooth = true) => { console.log("[dbg] scrollToAnchor", id, !!scrollRef.current, scrollRef.current && scrollRef.current.className, scrollRef.current && scrollRef.current.querySelector("[data-anchor]") && 1);');
  src = src.replace('    if (!el) return false;\n    const top =', '    console.log("[dbg] el", !!el, (() => { try { return CSS.escape(id); } catch (e) { return "ERR " + e.message; } })());\n    if (!el) return false;\n    const top =');
  src = src.replace("box.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });", "console.log('[dbg] top', top); box.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' }); console.log('[dbg] now', box.scrollTop);");
  src = src.replace('const pickHeading = (id) => {', 'const pickHeading = (id) => { console.log("[dbg] pick", id);');
  window.fs.writeFileSync(p, src);
  const pl = window.platform; pl._appDir = '/opt/apps/markdown-reader'; try { pl.host.exec(pl, p); } finally { delete pl._appDir; }
});
const text = '# Top\n\n' + Array.from({ length: 40 }, (_, i) => `## H${i}\n\n` + 'Lorem ipsum dolor sit amet. '.repeat(20)).join('\n\n');
await page.evaluate((t) => { window.fs.writeFileSync('/home/user1/dbg.md', t); window.platform.host.openWindow('ui.markdown', '/home/user1/dbg.md'); }, text);
await sleep(2500);
const h = await page.locator('.window[data-name="ui.markdown"] iframe.draggable').elementHandle();
const f = await h.contentFrame();
const info = () => f.evaluate(() => {
  const box = document.querySelector('.mr-scroll'); const el = document.querySelector('[data-heading="h20"]');
  return { st: box.scrollTop, sh: box.scrollHeight, ch: box.clientHeight, elTop: el.getBoundingClientRect().top, boxTop: box.getBoundingClientRect().top, active: document.querySelector('.mr-outline-item.active')?.textContent };
});
console.log('before', await info());
await f.locator('.mr-outline-item[data-target="h20"]').click();
for (const t of [100, 400, 1000, 2000]) { await sleep(t); console.log(t, await info()); }
await f.evaluate(() => { const box = document.querySelector('.mr-scroll'); const el = document.querySelector('[data-heading="h20"]'); box.scrollTo({ top: el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 14 }); });
await sleep(300); console.log('instant', await info());
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTop = 0; });
await sleep(200);
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTo({ top: 3000, behavior: 'smooth' }); });
await sleep(1000); console.log('smooth', await info());
console.log('CSS?', await f.evaluate(() => typeof CSS));
console.log('script CSS?', await page.evaluate(() => { const r = window.platform.host.execString('exports.t = typeof CSS; exports.w = typeof window.CSS; exports.ri = typeof requestAnimationFrame', '/tmp/x.js'); return JSON.stringify(r); }));
page.on('console', (m) => console.log('console:', m.type(), m.text().slice(0, 200)));
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTop = 0; });
await f.locator('.mr-outline-item[data-target="h20"]').click();
await sleep(1500); console.log('after click 2', await info(), await f.evaluate(() => document.querySelector('[data-heading="h20"]').className));
await f.evaluate(() => { window.__log = []; const box = document.querySelector('.mr-scroll'); box.addEventListener('scroll', () => window.__log.push(box.scrollTop)); });
await f.locator('.mr-outline-item[data-target="h20"]').click();
await sleep(1500); console.log('scroll log', await f.evaluate(() => window.__log.slice(0, 20)));
console.log('anchors', await f.evaluate(() => [...document.querySelectorAll('[data-anchor]')].slice(0, 5).map((e) => e.outerHTML.slice(0, 80))));
console.log('outline btn', await f.evaluate(() => document.querySelector('.mr-outline-item[data-target="h20"]').outerHTML));
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.evaluate(() => { window.__errs = []; for (const w of [window, ...[...document.querySelectorAll('iframe')].map((i) => { try { return i.contentWindow; } catch (_) { return null; } })]) { try { w && w.addEventListener('error', (e) => window.__errs.push(String(e.message))); } catch (_) {} } });
await f.locator('.mr-outline-item[data-target="h20"]').click();
await sleep(500);
console.log('errs', await page.evaluate(() => window.__errs));
await f.evaluate(() => document.querySelector('.mr-outline-item[data-target="h20"]').click());
await sleep(1200); console.log('after js click', await info());
const bb = await f.locator('.mr-outline-item[data-target="h20"]').boundingBox();
console.log('bbox', bb, 'top hit', await page.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e && (e.tagName + '.' + e.className); }, { x: bb.x + 20, y: bb.y + 5 }));
await browser.close();
