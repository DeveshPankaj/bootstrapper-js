// Verifies `link.open` (decisions.md D3, src/kernel/ipc-bus.ts) and the page helper that
// ui.sandboxed-app injects (src/core/iframe/index.tsx):
//   - a clicked http(s) link to another site opens in a new tab with no opener;
//   - the frame still has no allow-popups (window.open from the page is blocked);
//   - link.open is refused without a click, for our own origin and for javascript:;
//   - a `#id` link scrolls the page and doesn't navigate the frame away.
//
// Run: OS_URL=http://localhost:8090 node testing/scripts/security/verify-host-link-open.mjs
// Exit code: 0 = all checks pass, 1 = a check failed.
import { launch, bootOS, OS_URL } from './spike-lib.mjs';

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const OS_ORIGIN = new URL(OS_URL).origin;
const PATH = '/home/user1/link-verify.html';

const APP = `<!doctype html><html><head><title>link-verify</title></head><body style="margin:0">
<a id="ext" href="https://example.org/landing" target="_blank">external</a>
<a id="jump" href="#bottom">jump</a>
<button id="own">own origin</button>
<button id="js">javascript</button>
<button id="popup">window.open</button>
<div style="height:3000px"></div>
<div id="bottom">bottom</div>
<script>
  window.__marker = 'same-document';
  window.__r = {};
  const ask = (k, url) => ipc.call('link.open', { url }).then(() => { window.__r[k] = 'OK'; }, (e) => { window.__r[k] = 'ERR:' + e.message; });
  ask('noClick', 'https://example.org/no-click');
  document.getElementById('own').onclick = () => ask('own', ${JSON.stringify(OS_ORIGIN + '/')});
  document.getElementById('js').onclick = () => ask('js', 'javascript:alert(1)');
  document.getElementById('popup').onclick = () => { let w = null; try { w = window.open('https://example.org/popup'); } catch (_) {} window.__r.popup = w ? 'opened' : 'blocked'; };
</script></body></html>`;

const browser = await launch();
const context = await browser.newContext();
await context.route('https://example.org/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>example</title>ok' }));
try {
  const page = await bootOS(context, { legacyApps: false });
  await page.evaluate(({ PATH, APP }) => window.fs.writeFileSync(PATH, APP), { PATH, APP });
  await page.evaluate((p) => platform.host.openWindow('ui.sandboxed-app', p), PATH);
  let frame = null;
  for (let i = 0; i < 40 && !frame; i++) {
    for (const f of page.frames()) {
      if (await f.evaluate(() => document.title === 'link-verify' && origin === 'null').catch(() => false)) { frame = f; break; }
    }
    if (!frame) await page.waitForTimeout(250);
  }
  check('the page opens in an opaque sandbox', !!frame);
  if (frame) {
    const sandbox = await page.evaluate(() => [...document.querySelectorAll('.window iframe')].map(w => w.contentDocument?.querySelector('iframe[sandbox]')?.getAttribute('sandbox')).find(Boolean));
    check('the frame still has no allow-popups', !!sandbox && !sandbox.includes('allow-popups'), sandbox);

    await page.waitForTimeout(800);
    const noClick = await frame.evaluate(() => window.__r.noClick);
    check('link.open without a click is refused', String(noClick).includes('only after a click'), noClick);

    const [tab] = await Promise.all([
      context.waitForEvent('page', { timeout: 8000 }).catch(() => null),
      frame.click('#ext'),
    ]);
    await tab?.waitForLoadState().catch(() => {});
    const tabUrl = tab?.url() ?? '';
    const opener = tab ? await tab.evaluate(() => window.opener === null).catch(() => null) : null;
    check('a clicked external link opens in a new tab', tabUrl === 'https://example.org/landing', tabUrl || 'no new tab');
    check('the new tab has no opener', opener === true, `opener===null: ${opener}`);
    await tab?.close();

    await page.waitForTimeout(1100);
    await frame.click('#own');
    await page.waitForTimeout(600);
    await frame.click('#js', { delay: 0 }).catch(() => {});
    await page.waitForTimeout(1300);
    await frame.click('#js');
    await page.waitForTimeout(600);
    const r = await frame.evaluate(() => window.__r);
    check('our own origin is refused', String(r.own).startsWith('ERR:'), r.own);
    check('javascript: is refused', String(r.js).startsWith('ERR:') && !String(r.js).includes('too many'), r.js);

    const pagesBefore = context.pages().length;
    await frame.click('#popup');
    await page.waitForTimeout(800);
    const popup = await frame.evaluate(() => window.__r.popup);
    check('window.open from the page stays blocked', popup === 'blocked' && context.pages().length === pagesBefore, `${popup}, pages ${pagesBefore}→${context.pages().length}`);

    await frame.click('#jump');
    await page.waitForTimeout(900);
    const jump = await frame.evaluate(() => ({ marker: window.__marker, y: Math.round(window.scrollY) })).catch((e) => ({ error: e.message }));
    check('a #id link scrolls within the page', jump.marker === 'same-document' && jump.y > 1000, JSON.stringify(jump));
  }
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
