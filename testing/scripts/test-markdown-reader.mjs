// Markdown app (registry app markdown-reader, ui.markdown; docs/public/mount/opt/apps/markdown-reader):
//   - a glass window titled with the file name, in light and dark;
//   - GitHub Markdown: headings, alerts, a highlighted code block with Copy, a table with
//     alignment, task lists, footnotes; word count;
//   - the outline lists the headings, scrolls to one, and follows the scroll;
//   - links: a #section scrolls, another .md opens in the window (with Back / Forward and its
//     section), a missing file says so, a script opens in Notepad and never runs, a web link
//     opens a new tab with no opener;
//   - images from the vfs show as blobs; a missing one shows a placeholder, and neither is
//     fetched from the network;
//   - follows the file: an edit shows at once and keeps the scroll position, a deleted file
//     gets a note and comes back when the file does;
//   - text size (saved), Edit in Notepad, Show in Files, Open… through the system file dialog,
//     ⌘O, a dropped file from Files, one window per file, the welcome screen's recent files,
//     a narrow window's floating outline.
// Screenshots: testing/screenshots/glass-ui/markdown-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-markdown-reader.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { chooseInFileDialog, waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 10000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };
const DIR = '/home/user1/mdt';
const GUIDE = `${DIR}/guide.md`;
const OTHER = `${DIR}/docs/other.md`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const filler = (n, word) => Array.from({ length: n }, (_, i) => `${word} paragraph ${i + 1}. ` + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(3)).join('\n\n');
const guideText = `---
title: front matter
---
# Reader Guide

Intro with **bold**, *em*, ~~gone~~, \`code\`, [the other doc](docs/other.md#second-part), [tables](#tables),
[a missing file](nope.md), [a script](tool.js), [a web page](https://example.com/page) and a note[^n].

> [!WARNING]
> Be careful here.

## Code

\`\`\`js
const answer = 42; // the answer
\`\`\`

## Tables

| Name | Qty |
|:-----|----:|
| apples | 1 |
| pears | 2 |

## Tasks

- [x] done
- [ ] todo

## Images

![logo](img/logo.png) ![gone](img/missing.png)

## Long Section

${filler(30, 'Guide')}

### The End

Last words.

[^n]: The footnote text.
`;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1300, height: 860 } });
await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>example</title>ok' }));
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const imageRequests = [];
page.on('request', (r) => { if (/logo\.png|missing\.png/.test(r.url())) imageRequests.push(r.url()); });
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
check('the Markdown app installs and registers ui.markdown', await ensureApp(page, 'markdown-reader', 'ui.markdown'));
await page.evaluate(({ dir, guide, other, guideText, otherText, png }) => {
    const fs = window.fs;
    const mk = (p) => { let cur = ''; for (const part of p.split('/').filter(Boolean)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
    mk(`${dir}/docs`); mk(`${dir}/img`);
    fs.writeFileSync(guide, guideText);
    fs.writeFileSync(other, otherText);
    fs.writeFileSync(`${dir}/third.md`, '# Third Doc\n\nPicked in the dialog.');
    fs.writeFileSync(`${dir}/dropped.md`, '# Dropped Doc\n\nFrom Files.');
    fs.writeFileSync(`${dir}/tool.js`, 'top.__mdt_ran = 1;');
    fs.writeFileSync(`${dir}/img/logo.png`, window.Buffer.from(png, 'base64'));
}, { dir: DIR, guide: GUIDE, other: OTHER, guideText, otherText: `# Other Doc\n\n[back to the guide](../guide.md)\n\n${filler(20, 'Other')}\n\n## Second Part\n\nHere.\n\n${filler(10, 'More')}`, png: PNG });

const SEL = '.window[data-name="ui.markdown"]';
const windowCount = () => page.locator(SEL).count();
const frames = async () => Promise.all((await page.locator(`${SEL} iframe.draggable`).elementHandles()).map((h) => h.contentFrame()));
const frameWith = (h1) => until(async () => { for (const f of await frames()) if (f && await f.locator('.mr-body h1', { hasText: h1 }).count()) return f; return null; });
const scrollTop = (f) => f.evaluate(() => document.querySelector('.mr-scroll').scrollTop);

await page.evaluate((p) => window.platform.host.openWindow('ui.markdown', p), GUIDE);
let f = await frameWith('Reader Guide');
check('the window shows the document', !!f);
if (!f) { console.log(errors.join('\n')); process.exit(1); }
check('the window is glass and titled with the file name', await page.locator(SEL).first().evaluate((w) => w.classList.contains('material-glass') && w.textContent.includes('guide.md')));

// ── rendering ────────────────────────────────────────────────────────────────
const r = await f.evaluate(() => ({
    h2: [...document.querySelectorAll('.mr-body h2')].map((h) => h.textContent),
    front: document.querySelector('.mr-body').textContent.includes('front matter'),
    alert: document.querySelector('.mr-alert-warning .mr-alert-title')?.textContent,
    lang: document.querySelector('.mr-code-lang')?.textContent,
    kw: document.querySelector('.mr-code .hl-kw')?.textContent,
    com: document.querySelector('.mr-code .hl-com')?.textContent,
    th: [...document.querySelectorAll('.mr-body th')].map((t) => `${t.textContent}:${t.style.textAlign}`),
    td: document.querySelectorAll('.mr-body td').length,
    tasks: [...document.querySelectorAll('.mr-task input[type=checkbox]')].map((c) => c.checked && c.disabled),
    del: document.querySelector('.mr-body del')?.textContent,
    words: document.querySelector('[data-status="words"]')?.textContent || '',
    img: document.querySelector('.mr-body img[alt="logo"]')?.getAttribute('src') || '',
    missing: document.querySelector('.mr-img-missing')?.textContent || '',
    footnote: document.querySelector('.mr-footnotes li')?.textContent || '',
}));
check('headings render', r.h2.join('|') === 'Code|Tables|Tasks|Images|Long Section', r.h2.join('|'));
check('front matter is left out', !r.front);
check('a GitHub alert renders with its title', r.alert === 'warningWarning' || r.alert === 'Warning' || /Warning$/.test(r.alert || ''), r.alert);
check('a code block has its language and highlighting', r.lang === 'JavaScript' && r.kw === 'const' && r.com === '// the answer', JSON.stringify([r.lang, r.kw, r.com]));
check('a table keeps its column alignment', r.th.join('|') === 'Name:left|Qty:right' && r.td === 4, r.th.join('|'));
check('task list items are read-only checkboxes', JSON.stringify(r.tasks) === JSON.stringify([true, false]), JSON.stringify(r.tasks));
check('strikethrough renders', r.del === 'gone');
check('the word count shows', /^\d[\d,]* words · \d+ min read$/.test(r.words), r.words);
check('a vfs image shows as a blob', r.img.startsWith('blob:'), r.img);
check('a missing image shows a placeholder', r.missing.includes('gone'), r.missing);
check('footnotes render at the end', r.footnote.includes('The footnote text.'), r.footnote);
await f.locator('.mr-code-copy').click();
check('Copy on a code block confirms', !!(await until(async () => (await f.locator('.mr-code-copy').textContent()).includes('Copied'), 2000)));
await page.screenshot({ path: `${OUT}/markdown-dark.png` });

// ── outline ──────────────────────────────────────────────────────────────────
const outline = await f.locator('.mr-outline-item').allTextContents();
check('the outline lists the headings', outline.join('|') === 'Reader Guide|Code|Tables|Tasks|Images|Long Section|The End', outline.join('|'));
await f.locator('.mr-outline-item[data-target="long-section"]').click();
await until(async () => (await scrollTop(f)) > 200, 3000);
await sleep(700);
check('an outline item scrolls to its heading', await f.evaluate(() => {
    const h = document.querySelector('[data-heading="long-section"]').getBoundingClientRect().top;
    const box = document.querySelector('.mr-scroll').getBoundingClientRect().top;
    return Math.abs(h - box) < 40;
}));
check('the outline follows the scroll', (await f.locator('.mr-outline-item.active').textContent()) === 'Long Section');
await f.evaluate(() => { const b = document.querySelector('.mr-scroll'); b.scrollTop = b.scrollHeight; });
check('scrolled to the end, the last heading is active', !!(await until(async () => (await f.locator('.mr-outline-item.active').textContent()) === 'The End', 2000)));
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTop = 0; });

// ── links ────────────────────────────────────────────────────────────────────
await f.locator('.mr-body a', { hasText: 'tables' }).click();
await sleep(700);
check('a #section link scrolls to it', await f.evaluate(() => Math.abs(document.querySelector('[data-heading="tables"]').getBoundingClientRect().top - document.querySelector('.mr-scroll').getBoundingClientRect().top) < 40));
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTop = 0; });
await f.locator('.mr-footref a').click();
await sleep(700);
check('a footnote reference scrolls to the note', await f.evaluate(() => { const li = document.querySelector('[data-anchor="fn-n"]').getBoundingClientRect(); return li.top >= 0 && li.bottom <= innerHeight; }));
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTop = 0; });
await f.locator('.mr-body a', { hasText: 'a missing file' }).click();
check('a link to a missing file says so', !!(await until(async () => (await f.locator('.mr-toast').textContent()).includes('nope.md'), 2000)));
const notepadBefore = await page.locator('.window[data-name="ui.notepad"]').count();
await f.locator('.mr-body a', { hasText: 'a script' }).click();
await sleep(1500);
check('a link to a script opens it in Notepad and doesn\'t run it', (await page.locator('.window[data-name="ui.notepad"]').count()) === notepadBefore + 1 && !(await page.evaluate(() => window.__mdt_ran)));
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.notepad"]').forEach((w) => w.remove()));
const ext = await f.locator('.mr-body a', { hasText: 'a web page' }).evaluate((a) => ({ href: a.getAttribute('href'), target: a.target, rel: a.rel }));
check('a web link opens in a new tab with no opener or referrer', ext.href === 'https://example.com/page' && ext.target === '_blank' && ext.rel === 'noopener noreferrer', JSON.stringify(ext));
const [tab] = await Promise.all([context.waitForEvent('page', { timeout: 6000 }).catch(() => null), f.locator('.mr-body a', { hasText: 'a web page' }).click()]);
check('clicking it opens the page without access back', !!tab && (await tab.evaluate(() => window.opener === null).catch(() => false)));
if (tab) await tab.close();

await f.locator('.mr-body a', { hasText: 'the other doc' }).click();
f = await frameWith('Other Doc');
check('a link to another .md opens it in the same window', !!f && (await windowCount()) === 1);
await sleep(300);
check('…at the linked section', !!f && await f.evaluate(() => Math.abs(document.querySelector('[data-heading="second-part"]').getBoundingClientRect().top - document.querySelector('.mr-scroll').getBoundingClientRect().top) < 40));
check('…and the title follows', await page.locator(SEL).first().evaluate((w) => w.textContent.includes('other.md')));
await f.locator('[data-action="back"]').click();
f = await frameWith('Reader Guide');
check('Back returns to the guide', !!f);
check('…at the top where it was', (await scrollTop(f)) < 50, String(await scrollTop(f)));
await f.locator('[data-action="forward"]').click();
f = await frameWith('Other Doc');
check('Forward goes to the other doc again', !!f);
await f.locator('.mr-body a', { hasText: 'back to the guide' }).click();
f = await frameWith('Reader Guide');
check('a ../ link goes up a folder', !!f);

// ── following the file ───────────────────────────────────────────────────────
await f.evaluate(() => { document.querySelector('.mr-scroll').scrollTop = 600; });
await sleep(200);
await page.evaluate(({ p, t }) => window.fs.writeFileSync(p, t.replace('# Reader Guide', '# Reader Guide\n\n## Added Live')), { p: GUIDE, t: guideText });
check('an edit on disk shows at once', !!(await until(() => f.locator('.mr-body h2', { hasText: 'Added Live' }).count(), 3000)));
check('…and the scroll position stays', Math.abs((await scrollTop(f)) - 600) < 120, String(await scrollTop(f)));
await page.evaluate((p) => window.fs.renameSync(p, p + '.bak'), GUIDE);
check('a deleted file gets a note', !!(await until(() => f.locator('[data-status="missing"]').count(), 3000)));
check('…and its text stays', (await f.locator('.mr-body h1').textContent()) === 'Reader Guide');
await page.evaluate((p) => window.fs.renameSync(p + '.bak', p), GUIDE);
check('when it comes back, the note goes', !!(await until(async () => (await f.locator('[data-status="missing"]').count()) === 0, 3000)));

// ── toolbar ──────────────────────────────────────────────────────────────────
const fontSize = () => f.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.mr-body')).fontSize));
const size0 = await fontSize();
await f.locator('[data-action="larger"]').click();
await f.locator('[data-action="larger"]').click();
const size2 = await fontSize();
check('Larger text makes the text larger', size2 > size0 + 1, `${size0} → ${size2}`);
await sleep(600);
check('the text size is saved', await page.evaluate(() => JSON.parse(window.fs.readFileSync('/home/user1/.local/share/markdown-reader/state.json', 'utf8')).scale > 1));
await f.locator('.mr-body').click({ position: { x: 5, y: 5 } });
await page.keyboard.press('ControlOrMeta+0');
check('⌘0 resets the text size', Math.abs((await fontSize()) - size0) < 0.5);
await f.locator('[data-action="edit"]').click();
check('Edit opens the file in Notepad', !!(await until(() => page.locator('.window[data-name="ui.notepad"]').count(), 8000)));
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.notepad"]').forEach((w) => w.remove()));
await f.locator('[data-action="show-in-files"]').click();
check('Show in Files opens the folder', !!(await until(() => page.locator('.window[data-name="explorer"]').count(), 8000)));
await page.evaluate(() => document.querySelectorAll('.window[data-name="explorer"]').forEach((w) => w.remove()));

// Open… through the system file dialog
await f.locator('[data-action="open"]').click();
check('Open… shows the system file dialog', (await waitForFileDialog(page)) === 'open');
const dlg = await page.evaluate(() => ({
    title: document.querySelector('.wos-file-dialog h2')?.textContent,
    types: document.querySelector('.wos-file-dialog .fd-types')?.textContent,
    dir: document.querySelector('.wos-file-dialog .fd-list')?.getAttribute('aria-label'),
    js: document.querySelector('.wos-file-dialog .fd-row[data-path$="tool.js"]')?.classList.contains('dim'),
}));
check('…for Markdown files, starting in the document\'s folder', dlg.title === 'Open a Markdown File' && dlg.types === 'Markdown files (.md, .markdown)' && dlg.dir === 'Contents of ~/mdt' && dlg.js === true, JSON.stringify(dlg));
await page.screenshot({ path: `${OUT}/markdown-open-dialog.png` });
await chooseInFileDialog(page, `${DIR}/third.md`);
f = await frameWith('Third Doc');
check('the picked file opens in the window', !!f);
await f.locator('.mr-body').click({ position: { x: 5, y: 5 } });
await page.keyboard.press('ControlOrMeta+o');
check('⌘O shows the dialog too', !!(await waitForFileDialog(page)));
await page.keyboard.press('Escape');
await waitFileDialogClosed(page);
check('Esc leaves the document as it was', !!(await frameWith('Third Doc')));

// A file dropped from Files
await f.evaluate((p) => {
    const dt = new DataTransfer();
    dt.setData('application/x-vfs-path', p);
    const app = document.querySelector('.mr-app');
    app.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    app.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
}, `${DIR}/dropped.md`);
check('a Markdown file dropped from Files opens', !!(await frameWith('Dropped Doc')));

// ── windows ──────────────────────────────────────────────────────────────────
await page.evaluate((p) => window.platform.host.openWindow('ui.markdown', p), `${DIR}/dropped.md`);
await sleep(800);
check('opening a file that\'s already open reuses its window', (await windowCount()) === 1);
await page.evaluate((p) => window.platform.host.openWindow('ui.markdown', p), GUIDE);
await until(async () => (await windowCount()) === 2, 5000);
check('another file gets its own window', (await windowCount()) === 2);
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.markdown"]').forEach((w) => w.remove()));
await page.evaluate(() => window.platform.host.openWindow('ui.markdown'));
const welcome = await until(async () => { for (const fr of await frames()) if (fr && await fr.locator('.mr-welcome').count()) return fr; return null; });
check('with no file, the welcome screen shows', !!welcome);
const recent = welcome ? await welcome.locator('[data-list="recent"] .mr-file-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-path'))) : [];
check('…with the recent files, latest first', recent[0] === GUIDE && recent.includes(`${DIR}/dropped.md`) && recent.includes(`${DIR}/third.md`), recent.join(', '));
await welcome.locator(`[data-list="recent"] .mr-file-row[data-path="${DIR}/third.md"]`).click();
check('a recent file opens', !!(await frameWith('Third Doc')));
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.markdown"]').forEach((w) => w.remove()));

// ── light mode, narrow window ────────────────────────────────────────────────
await page.evaluate((p) => window.platform.host.openWindow('ui.markdown', p), GUIDE);
f = await frameWith('Reader Guide');
const darkText = await f.evaluate(() => getComputedStyle(document.querySelector('.mr-body')).color);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await sleep(400);
const lightText = await f.evaluate(() => getComputedStyle(document.querySelector('.mr-body')).color);
check('the document follows light and dark', lum(darkText) > 0.8 && lum(lightText) < 0.3, `${darkText} → ${lightText}`);
await sleep(300);
await page.screenshot({ path: `${OUT}/markdown-light.png` });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await page.locator(SEL).first().evaluate((w) => { w.style.width = '600px'; });
await sleep(500);
check('a narrow window hides the outline column', (await f.locator('.mr-main > .mr-outline').count()) === 0);
await f.locator('[data-action="outline"]').click();
check('…and the outline button shows it floating', (await f.locator('.mr-outline-pop .mr-outline-item').count()) > 3);
await page.screenshot({ path: `${OUT}/markdown-narrow.png` });
await f.locator('.mr-outline-pop .mr-outline-item[data-target="tasks"]').click();
check('picking a heading closes the floating outline', (await f.locator('.mr-outline-pop').count()) === 0);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'system'));

check('nothing relative was fetched from the network', imageRequests.length === 0, imageRequests.join(', '));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
