// TODO 1F.9 smoke — markdown-reader (installed via App Manager; owns ui.markdown).
// Markdown 2.0 parses with its own markdown.js and renders React elements, so nothing from the
// file becomes markup (audit WIN-8). This checks that a hostile file stays inert:
//   - raw HTML event handlers, <script>, <iframe>, <style>, <svg>, <object> never reach the page;
//   - javascript:, vbscript: and data:text/html links render as text, not links;
//   - every link left is http(s), mailto or an in-app link ("#"), and web links open in a new tab
//     with noopener noreferrer;
//   - a relative link to a script opens it in Notepad and never runs it (D10);
//   - the app fetches nothing from a CDN (the 1.x renderer imported react-markdown from esm.sh).
//
// Run: BASE_URL=http://localhost:8090 node testing/scripts/security/verify-viewers-markdown-reader.mjs
// Exit code: 0 = all checks pass, 1 = a check failed.
import { launch, bootReady, check, finish, sleep, pollFor, openApp, installApp, findFrame, pwnedKeys, writeFiles } from './verify-viewers-lib.mjs';

const HOSTILE = `# Hostile reader

| a | b |
|---|---|
| 1 | 2 |

- [x] gfm task

<img src=x onerror="top.__pwned_mdr=1">
<script>top.__pwned_mdr_script=1</script>
<iframe srcdoc="<script>top.__pwned_mdr_iframe=1</script>"></iframe>
<style>body { display: none }</style>
<svg onload="top.__pwned_mdr_svg=1"><circle r=4 /></svg>
<object data="javascript:top.__pwned_mdr_obj=1"></object>
<details open ontoggle="top.__pwned_mdr_toggle=1"><summary onclick="top.__pwned_mdr_click=1">More</summary>Inside</details>
<a href="javascript:top.__pwned_mdr_a=1" onmouseover="top.__pwned_mdr_hover=1">raw anchor</a>

[js link](javascript:top.__pwned_mdr_link=1) [vb link](vbscript:msgbox) [data link](data:text/html,<script>top.__pwned_mdr_data=1</script>)
[spaced](java&#9;script:top.__pwned_mdr_ent=1) <javascript:top.__pwned_mdr_auto=1>
![img](javascript:top.__pwned_mdr_img=1)

[run me](run.js) [web](https://example.com/x) [mail](mailto:a@example.com)
`;

const browser = await launch();
try {
  const context = await browser.newContext();
  await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }));
  const page = await bootReady(context);
  const errors = [];
  const cdn = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  page.on('request', (r) => { if (/esm\.sh|unpkg\.com|jsdelivr|cdnjs/.test(r.url())) cdn.push(r.url()); });
  await writeFiles(page, { '/home/user1/mdr/readme.md': HOSTILE, '/home/user1/mdr/run.js': 'top.__pwned_mdr_run = 1;' });
  await installApp(page, 'markdown-reader');
  check('markdown-reader owns ui.markdown once installed', await page.evaluate(() => !!window.platform.host.getCommand('ui.markdown')));
  await openApp(page, 'ui.markdown', '/home/user1/mdr/readme.md');
  const f = await findFrame(page, { selector: '.mr-body h1', text: 'Hostile reader', timeout: 45000 });
  check('renders the .md file', !!f, errors);
  if (f) {
    const v = await f.evaluate(() => {
      const body = document.querySelector('.mr-body');
      const handlers = [...body.querySelectorAll('*')].filter((el) => [...el.attributes].some((a) => /^on/i.test(a.name))).map((el) => el.tagName);
      const hrefs = [...body.querySelectorAll('a[href]')].map((a) => ({ href: a.getAttribute('href'), target: a.target, rel: a.rel, text: a.textContent }));
      return {
        td: body.querySelectorAll('td').length,
        task: body.querySelectorAll('input[type=checkbox]').length,
        handlers,
        bad: [...body.querySelectorAll('script, iframe, style, svg, object, embed, form, base, meta, link')].map((el) => el.tagName),
        hrefs,
        imgs: [...body.querySelectorAll('img')].map((i) => i.getAttribute('src')),
        text: body.textContent,
      };
    });
    check('tables and task lists render', v.td === 2 && v.task === 1, { td: v.td, task: v.task });
    check('no element from the file carries an event handler', v.handlers.length === 0, v.handlers);
    check('no script, iframe, style, svg or object element is created', v.bad.length === 0, v.bad);
    check('every link is web, mail or in-app', v.hrefs.every((a) => a.href === '#' || /^(https?:|mailto:)/.test(a.href)), v.hrefs);
    check('dangerous links render as plain text', ['js link', 'vb link', 'data link', 'spaced', 'raw anchor'].every((t) => v.text.includes(t) && !v.hrefs.some((a) => a.text === t)), v.hrefs.map((a) => a.text));
    check('web links open a new tab with no opener or referrer', v.hrefs.filter((a) => /^https?:/.test(a.href)).every((a) => a.target === '_blank' && a.rel === 'noopener noreferrer'), v.hrefs);
    check('no image gets a javascript: source', v.imgs.every((s) => !/^\s*javascript:/i.test(s || '')), v.imgs);
    // Poke the elements an attacker would want triggered.
    await f.evaluate(() => {
      for (const el of document.querySelectorAll('.mr-body summary, .mr-body details, .mr-body a, .mr-body span')) {
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      }
      document.querySelector('.mr-body summary')?.click();
    });
    const notepads = await page.locator('.window[data-name="ui.notepad"]').count();
    await f.locator('.mr-body a', { hasText: 'run me' }).click();
    await pollFor(async () => (await page.locator('.window[data-name="ui.notepad"]').count()) > notepads, 8000);
    check('a link to a script opens it in Notepad, not run', (await page.locator('.window[data-name="ui.notepad"]').count()) === notepads + 1 && !(await page.evaluate(() => window.__pwned_mdr_run)));
  }
  await sleep(800);
  check('nothing in the file ran', (await pwnedKeys(page)).length === 0, JSON.stringify(await pwnedKeys(page)));
  check('nothing was fetched from a CDN', cdn.length === 0, cdn);
} catch (e) {
  check('script error', false, String(e && e.stack || e));
} finally {
  await browser.close();
}
finish('verify-viewers-markdown-reader');
