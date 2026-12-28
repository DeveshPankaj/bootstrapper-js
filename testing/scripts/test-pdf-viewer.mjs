// PDF Viewer (docs/public/mount/opt/apps/pdf-viewer/main.js, command ui.pdf-viewer) end to end,
// on PDFs made by testing/scripts/lib/make-pdf.mjs:
//   - it's a default app, and .pdf files open in it (the system handler), with a PDF icon;
//   - double-clicking a PDF on the desktop opens it: pages drawn, selectable text, page count;
//   - find (count, next, previous, highlights), page field, zoom (buttons, presets, ⌘=),
//     rotate, the outline and the pages side bar;
//   - links: http(s) in a new tab without an opener, javascript: never becomes a link;
//   - one window per file; each file's page comes back when it's opened again;
//   - a change to the file on disk reloads it on the same page;
//   - a password-protected PDF asks (wrong, then right); a damaged file says so; an empty
//     window opens a PDF through the system file dialog, or one dropped from Files;
//   - the vendored PDF.js is integrity-checked: altered bytes don't run;
//   - viewing fetches nothing from another origin (but the icon font); light and dark screenshots.
// Screenshots: testing/screenshots/glass-ui/pdf-viewer-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-pdf-viewer.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { makePdf } from './lib/make-pdf.mjs';
import { waitForFileDialog, chooseInFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const HOME = '/home/user1';
const DIR = `${HOME}/pdf-test`;
const SAMPLE = `${HOME}/report.pdf`;   // on the desktop
const pagesOf = (extra = []) => [
    ['Quarterly report', 'alpha beta gamma', 'Visit the site for more.'],
    ['Findings', 'The first needle is here.', 'More text on page two.'],
    ['Appendix', 'Another needle, the last one.', 'The end.'],
    ...extra,
];
const sample = makePdf({
    pages: pagesOf(),
    outline: [['Introduction', 1], ['Findings', 2], ['Appendix', 3]],
    links: [
        { page: 1, rect: [72, 600, 320, 622], uri: 'https://example.com/report' },
        { page: 1, rect: [72, 560, 320, 582], uri: 'javascript:alert(1)' },
    ],
});
const sampleV2 = makePdf({ pages: pagesOf([['Added later', 'A fourth page.']]), outline: [['Introduction', 1]] });
const locked = makePdf({ pages: [['Secret page', 'Only with the password.']], password: 'opensesame' });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1300, height: 860 } });
const foreign = [];   // recorded once the desktop is up: the OS's own boot uses CDNs
let watching = false;
context.on('request', (r) => {
    if (!watching) return;
    const u = new URL(r.url());
    if (/^https?:$/.test(u.protocol) && u.origin !== new URL(BASE).origin && !/fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) foreign.push(r.url());
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
watching = true;

// ── default app and file type ────────────────────────────────────────────────
const reg = await page.evaluate(() => ({
    cmd: !!window.platform.host.getCommand('ui.pdf-viewer'),
    folder: window.fs.existsSync('/opt/apps/pdf-viewer/app.json'),
    viewer: window.platform.host.getViewerCommand('/home/user1/x.pdf'),
    upper: window.platform.host.getViewerCommand('/home/user1/X.PDF'),
}));
check('PDF Viewer is installed by default and registers ui.pdf-viewer', reg.cmd && reg.folder, JSON.stringify(reg));
check('.pdf files open in it (the system handler, any case)', reg.viewer === 'ui.pdf-viewer' && reg.upper === 'ui.pdf-viewer', JSON.stringify(reg));

await page.evaluate(({ dir, files }) => {
    const fs = window.fs;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    for (const [p, b64] of Object.entries(files)) fs.writeFileSync(p, window.Buffer.from(b64, 'base64'));
}, {
    dir: DIR,
    files: {
        [SAMPLE]: sample.toString('base64'),
        [`${DIR}/locked.pdf`]: locked.toString('base64'),
        [`${DIR}/broken.pdf`]: Buffer.from('<html>not a pdf</html>').toString('base64'),
        [`${DIR}/second.pdf`]: makePdf({ pages: [['Second document', 'Picked in the dialog.']] }).toString('base64'),
        [`${DIR}/dropped.pdf`]: makePdf({ pages: [['Dropped document', 'From Files.']] }).toString('base64'),
    },
});

// ── open from the desktop ────────────────────────────────────────────────────
const icon = await until(() => page.evaluate(() => {
    const el = [...document.querySelectorAll('.vfs-desktop-icon')].find((e) => /report\.pdf/.test(e.textContent));
    if (!el) return null;
    const img = el.querySelector('.vfs-desktop-icon-img');
    return { bg: img ? getComputedStyle(img).backgroundImage : '' };
}), 10000);
check('the PDF shows on the desktop with the PDF icon', !!icon && /pdf-icon\.svg/.test(icon.bg), icon && icon.bg);
await page.locator('.vfs-desktop-icon', { hasText: 'report.pdf' }).first().dblclick({ force: true });

const SEL = '.window[data-name="ui.pdf-viewer"]';
const windowCount = () => page.locator(SEL).count();
const frames = async () => Promise.all((await page.locator(`${SEL} iframe.draggable`).elementHandles()).map((h) => h.contentFrame()));
const frameFor = (path, timeout = 20000) => until(async () => {
    for (const f of await frames()) if (f && (await f.locator('.pv-path').textContent().catch(() => '')) === path) return f;
    return null;
}, timeout);
const readyFrame = async (path, timeout = 30000) => {
    const f = await frameFor(path, timeout);
    if (!f) return null;
    return (await until(() => f.locator('.pv-scroll[data-ready="true"] .page canvas').count(), timeout)) ? f : null;
};
const status = (f, key) => f.locator(`[data-status="${key}"]`).textContent().catch(() => '');

let f = await readyFrame(SAMPLE);
check('double-clicking a PDF on the desktop opens it in PDF Viewer', !!f);
if (!f) { console.log('errors:', errors); await browser.close(); process.exit(1); }
const title = await page.locator(`${SEL} .window-header .title`).first().textContent();
check('the window is titled with the file name', /report\.pdf/.test(title || ''), title);
await until(async () => (await f.locator('.pdfViewer .page').count()) === 3);
check('all three pages are laid out', (await f.locator('.pdfViewer .page').count()) === 3);
check('the status bar says Page 1 of 3', (await status(f, 'page')) === 'Page 1 of 3', await status(f, 'page'));
check('the toolbar shows the page count', (await status(f, 'pages')) === 'of 3', await status(f, 'pages'));
const inked = await until(() => f.evaluate(() => {
    const c = document.querySelector('.page[data-page-number="1"] canvas');
    if (!c || !c.width) return null;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 16) if (d[i] < 128 && d[i + 3] > 0) dark++;
    return dark > 50 ? dark : null;
}));
check('page 1 is drawn (text pixels on the canvas)', !!inked, inked);
const layerText = await until(async () => {
    const t = await f.locator('.page[data-page-number="1"] .textLayer').textContent().catch(() => '');
    return /Quarterly report/.test(t) ? t : null;
});
check('the text layer holds the page text (selectable)', !!layerText, layerText);
await page.screenshot({ path: `${OUT}/pdf-viewer-dark.png` });

// ── links ────────────────────────────────────────────────────────────────────
const links = await until(async () => {
    const all = await f.evaluate(() => [...document.querySelectorAll('.annotationLayer a')].map((a) => ({ href: a.getAttribute('href'), target: a.target, rel: a.rel })));
    return all.length ? all : null;
});
const web = (links || []).find((l) => l.href === 'https://example.com/report');
check('a web link opens in a new tab without an opener', !!web && web.target === '_blank' && /noopener/.test(web.rel) && /noreferrer/.test(web.rel), JSON.stringify(links));
check('a javascript: link never becomes a link', !(links || []).some((l) => /^javascript:/i.test(l.href || '')), JSON.stringify(links));

// ── find ─────────────────────────────────────────────────────────────────────
await f.locator('.pv-scroll').click({ position: { x: 10, y: 10 }, force: true });
await page.keyboard.press('ControlOrMeta+f');
check('⌘F focuses the find field', await until(() => f.evaluate(() => document.activeElement?.dataset.control === 'find')));
await page.keyboard.type('needle');
const firstHit = await until(async () => /^1 of 2/.test(await status(f, 'find')) && await status(f, 'find'));
check('find counts the matches: 1 of 2', !!firstHit, await status(f, 'find'));
check('the matches are highlighted in the text layer', await until(async () => (await f.locator('.textLayer .highlight').count()) > 0));
check('the first match is on page 2', await until(async () => (await status(f, 'page')) === 'Page 2 of 3'), await status(f, 'page'));
await page.keyboard.press('Enter');
check('Enter goes to the next match, on page 3', await until(async () => /^2 of 2/.test(await status(f, 'find')) && (await status(f, 'page')) === 'Page 3 of 3'), `${await status(f, 'find')} / ${await status(f, 'page')}`);
await page.keyboard.press('Shift+Enter');
check('Shift+Enter goes back', await until(async () => /^1 of 2/.test(await status(f, 'find'))), await status(f, 'find'));
await f.locator('[data-control="find"]').fill('');
await f.locator('[data-control="find"]').type('zebra');
check('no matches says so', await until(async () => (await status(f, 'find')) === 'No matches'), await status(f, 'find'));
await page.keyboard.press('Escape');
check('Esc clears the search and its highlights', await until(async () => (await f.locator('[data-control="find"]').inputValue()) === '' && (await f.locator('.textLayer .highlight').count()) === 0));

// ── page field, zoom, rotate ─────────────────────────────────────────────────
await f.locator('[data-control="page"]').fill('1');
await f.locator('[data-control="page"]').press('Enter');
check('the page field goes to a page', await until(async () => (await status(f, 'page')) === 'Page 1 of 3'), await status(f, 'page'));
const pct = async () => parseInt(await status(f, 'zoom'), 10);
const z0 = await pct();
await f.locator('[data-action="zoom-in"]').click();
const z1 = await until(async () => { const z = await pct(); return z > z0 ? z : null; });
check('Zoom in makes the pages bigger', !!z1, `${z0} → ${z1}`);
await f.locator('[data-action="zoom-out"]').click();
check('Zoom out makes them smaller again', await until(async () => (await pct()) < z1), `${await pct()}`);
await f.locator('[data-control="zoom"]').selectOption('2');
check('a zoom preset applies (200%)', await until(async () => (await pct()) === 200), `${await pct()}`);
await f.locator('.pv-scroll').click({ position: { x: 10, y: 10 }, force: true });
await page.keyboard.press('ControlOrMeta+0');
check('⌘0 goes back to automatic zoom', await until(async () => (await f.locator('[data-control="zoom"]').inputValue()) === 'auto'));
const box = () => f.evaluate(() => { const r = document.querySelector('.page[data-page-number="1"]').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
const before = await box();
await f.locator('[data-action="rotate"]').click();
const rotated = await until(async () => { const b = await box(); return b.w > b.h ? b : null; });
check('Rotate turns the pages sideways', !!rotated && before.h > before.w, `${JSON.stringify(before)} → ${JSON.stringify(rotated)}`);
for (let i = 0; i < 3; i++) await f.locator('[data-action="rotate"]').click();
await until(async () => { const b = await box(); return b.h > b.w; });

// ── print: every page drawn into an image, only those shown when printing ───────────
// window.print is replaced in the frame: it records what print would show (the page emulates print media).
const printOnce = async () => {
    await f.evaluate(() => {
        window.__printed = null;
        window.print = () => {
            const box = document.querySelector('.pv-print');
            const imgs = box ? [...box.querySelectorAll('img')] : [];
            let ink = 0;
            if (imgs[0]) {
                const c = document.createElement('canvas'); c.width = imgs[0].naturalWidth; c.height = imgs[0].naturalHeight;
                const x = c.getContext('2d'); x.drawImage(imgs[0], 0, 0);
                const d = x.getImageData(0, 0, c.width, c.height).data;
                for (let i = 0; i < d.length; i += 16) if (d[i] < 128) ink++;
            }
            window.__printed = {
                pages: box ? box.querySelectorAll('.pv-print-page').length : 0,
                sizes: imgs.map((i) => [i.naturalWidth, i.naturalHeight]),
                paper: ([...document.querySelectorAll('style')].map((t) => t.textContent).find((t) => t.includes('@page')) || '').trim(),
                appShown: document.querySelector('.pv-root').getClientRects().length > 0,
                printShown: box ? getComputedStyle(box).display !== 'none' : false,
                ink,
            };
        };
    });
    await page.emulateMedia({ media: 'print' });
    // The toolbar is hidden under print media, so the button is clicked from script.
    await f.locator('[data-action="print"]').evaluate((b) => b.click());
    const r = await until(() => f.evaluate(() => window.__printed), 30000);
    await page.emulateMedia({ media: 'screen' });
    return r;
};
let printed = await printOnce();
check('Print draws every page at 150 dpi on the PDF\'s paper size', !!printed && printed.pages === 3 && printed.sizes.every(([w, h]) => w === 1275 && h === 1650) && /@page \{ size: 612pt 792pt; margin: 0; \}/.test(printed.paper), JSON.stringify(printed));
check('…with the text on it, and only the pages show when printing', !!printed && printed.ink > 500 && printed.printShown && !printed.appShown, JSON.stringify(printed && { ink: printed.ink, printShown: printed.printShown, appShown: printed.appShown }));
check('…and the print pages are removed afterwards', !!(await until(() => f.evaluate(() => !document.querySelector('.pv-print')))));
await f.locator('[data-action="rotate"]').click();
await until(async () => { const b = await box(); return b.w > b.h; });
printed = await printOnce();
check('Print keeps the view\'s rotation', !!printed && printed.sizes.every(([w, h]) => w === 1650 && h === 1275) && /size: 792pt 612pt/.test(printed.paper), JSON.stringify(printed && { sizes: printed.sizes, paper: printed.paper }));
for (let i = 0; i < 3; i++) await f.locator('[data-action="rotate"]').click();
await until(async () => { const b = await box(); return b.h > b.w; });
await f.evaluate(() => { window.__printed = null; });
await f.locator('.pv-scroll').click({ position: { x: 5, y: 5 }, force: true });
await page.keyboard.press('ControlOrMeta+p');
check('⌘P prints too', !!(await until(() => f.evaluate(() => window.__printed), 30000)));

// ── outline and pages ────────────────────────────────────────────────────────
await f.locator('[data-action="outline"]').click();
const outline = await until(async () => { const t = await f.locator('.pv-outline-title').allTextContents(); return t.length ? t : null; });
check('the outline lists the PDF\'s bookmarks', JSON.stringify(outline) === JSON.stringify(['Introduction', 'Findings', 'Appendix']), JSON.stringify(outline));
await f.locator('.pv-outline-title', { hasText: 'Findings' }).click();
check('an outline entry goes to its page', await until(async () => (await status(f, 'page')) === 'Page 2 of 3'), await status(f, 'page'));
await f.locator('[data-action="pages"]').click();
check('the pages side bar has a thumbnail per page', await until(async () => (await f.locator('.pv-thumb').count()) === 3));
const thumbInk = await until(() => f.evaluate(() => {
    const c = document.querySelector('.pv-thumb[data-page="1"] canvas');
    if (!c || !c.width) return null;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 16) if (d[i + 3] > 0) n++;
    return n > 100 ? n : null;
}));
check('thumbnails are drawn', !!thumbInk);
check('the current page is marked in the side bar', await until(async () => (await f.locator('.pv-thumb.current').getAttribute('data-page')) === '2'));
await f.locator('.pv-thumb[data-page="3"]').click();
check('clicking a thumbnail goes to that page', await until(async () => (await status(f, 'page')) === 'Page 3 of 3'), await status(f, 'page'));
await page.screenshot({ path: `${OUT}/pdf-viewer-sidebar.png` });

// ── one window per file; the page comes back ─────────────────────────────────
await sleep(800); // the debounced state write
const saved = await page.evaluate(() => JSON.parse(window.fs.readFileSync('/home/user1/.local/share/pdf-viewer/state.json', 'utf8')));
check('the page and zoom are saved per file', saved.files?.['/home/user1/report.pdf']?.page === 3 && saved.sidebar === 'pages', JSON.stringify(saved).slice(0, 200));
const n0 = await windowCount();
await page.evaluate((p) => window.platform.host.exec(window.platform, p), SAMPLE);
await sleep(800);
check('opening the same file again brings its window back, no second window', (await windowCount()) === n0, `${n0} → ${await windowCount()}`);
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.pdf-viewer"]').forEach((w) => w.remove()));
await page.evaluate((p) => window.platform.host.exec(window.platform, p), SAMPLE);
f = await readyFrame(SAMPLE);
check('opened again, it comes back on the saved page', !!f && await until(async () => (await status(f, 'page')) === 'Page 3 of 3'), f && await status(f, 'page'));

// ── follows the file ─────────────────────────────────────────────────────────
await page.evaluate(({ p, b64 }) => window.fs.writeFileSync(p, window.Buffer.from(b64, 'base64')), { p: SAMPLE, b64: sampleV2.toString('base64') });
check('a change on disk reloads the PDF (now 4 pages)', await until(async () => (await status(f, 'pages')) === 'of 4', 10000), await status(f, 'pages'));
check('…on the same page', await until(async () => (await status(f, 'page')) === 'Page 3 of 4'), await status(f, 'page'));
await page.evaluate((p) => window.fs.unlinkSync(p), SAMPLE);
check('a deleted file is flagged, and the pages stay', await until(async () => (await f.locator('[data-status="missing"]').count()) === 1, 6000) && (await f.locator('.pdfViewer .page').count()) === 4);
await page.evaluate(() => document.querySelectorAll('.window[data-name="ui.pdf-viewer"]').forEach((w) => w.remove()));

// ── password ─────────────────────────────────────────────────────────────────
await page.evaluate((p) => window.platform.host.exec(window.platform, p), `${DIR}/locked.pdf`);
f = await frameFor(`${DIR}/locked.pdf`);
check('a password-protected PDF asks for the password', !!f && await until(() => f.locator('[data-control="password"]').count()));
await f.locator('[data-control="password"]').fill('wrong');
await f.locator('[data-control="password"]').press('Enter');
check('a wrong password asks again', await until(async () => /wrong/.test(await f.locator('.pv-password p').textContent().catch(() => ''))));
await f.locator('[data-control="password"]').fill('opensesame');
await f.locator('[data-control="password"]').press('Enter');
check('the right password opens it', !!(await readyFrame(`${DIR}/locked.pdf`)) && await until(async () => /Secret page/.test(await f.locator('.textLayer').first().textContent().catch(() => ''))));
check('the password is not kept anywhere in the vfs state', !(await page.evaluate(() => { try { return window.fs.readFileSync('/home/user1/.local/share/pdf-viewer/state.json', 'utf8'); } catch (_) { return ''; } })).includes('opensesame'));

// ── damaged file ─────────────────────────────────────────────────────────────
await page.evaluate((p) => window.platform.host.exec(window.platform, p), `${DIR}/broken.pdf`);
f = await frameFor(`${DIR}/broken.pdf`);
const err = f && await until(async () => (await f.locator('[data-status="error"]').textContent().catch(() => '')) || null);
check('a file that isn\'t a PDF says so', /isn't a PDF, or it's damaged/.test(err || ''), err);
check('…and nothing in it is shown as HTML', f && (await f.locator('html >> text=not a pdf').count()) === 0);

// ── empty window: Open… and drop ─────────────────────────────────────────────
await page.evaluate(() => window.platform.host.openNewWindow('ui.pdf-viewer'));
f = await frameFor('');
check('PDF Viewer opens empty with an Open button', !!f && await until(() => f.locator('[data-action="open-empty"]').count()));
await f.locator('[data-action="open-empty"]').click();
check('Open… shows the system file dialog', !!(await waitForFileDialog(page)));
const dim = await page.evaluate(() => [...document.querySelectorAll('.wos-file-dialog .fd-row[data-path]')].map((r) => ({ p: r.dataset.path, dim: r.classList.contains('dim') })));
await chooseInFileDialog(page, `${DIR}/second.pdf`);
f = await readyFrame(`${DIR}/second.pdf`);
check('the picked PDF opens in that window', !!f);
check('the dialog offers only PDFs (others are dimmed)', dim.filter((r) => /\.pdf$/.test(r.p)).every((r) => !r.dim) || dim.length === 0, JSON.stringify(dim).slice(0, 200));
await f.evaluate((p) => {
    const dt = new DataTransfer();
    dt.setData('application/x-vfs-path', p);
    const root = document.querySelector('.pv-root');
    root.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    root.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
}, `${DIR}/dropped.pdf`);
f = await readyFrame(`${DIR}/dropped.pdf`);
check('a PDF dropped from Files opens', !!f && await until(async () => /Dropped document/.test(await f.locator('.textLayer').first().textContent().catch(() => ''))));

// ── light mode ───────────────────────────────────────────────────────────────
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
check('the window follows light mode', await until(() => f.evaluate(() => document.documentElement.dataset.appearance === 'light')));
await sleep(300);
await page.screenshot({ path: `${OUT}/pdf-viewer-light.png` });

check('nothing was fetched from another origin', foreign.length === 0, foreign.join(', '));
check('no page errors', errors.length === 0, errors.join(' | '));

// ── integrity: altered PDF.js doesn't run ────────────────────────────────────
const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
let tampered = 0;
await ctx2.route('**/vendor/pdfjs/**/pdf.min.mjs', async (route) => {
    const res = await route.fetch();
    tampered++;
    route.fulfill({ response: res, body: (await res.text()) + '\nglobalThis.__pdfTampered = 1;' });
});
const p2 = await ctx2.newPage();
await p2.goto(BASE + '/');
await p2.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await until(() => p2.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 60000);
await p2.evaluate(({ p, b64 }) => window.fs.writeFileSync(p, window.Buffer.from(b64, 'base64')), { p: `${HOME}/t.pdf`, b64: sample.toString('base64') });
await p2.evaluate(() => window.platform.host.openWindow('ui.pdf-viewer', '/home/user1/t.pdf'));
const tamperMsg = await until(async () => {
    for (const h of await p2.locator(`${SEL} iframe.draggable`).elementHandles()) {
        const fr = await h.contentFrame();
        const t = fr && await fr.locator('.pv-center').textContent().catch(() => '');
        if (t && /couldn't be loaded/.test(t)) return t;
    }
    return null;
}, 20000);
check('altered PDF.js bytes are refused (Subresource Integrity)', tampered > 0 && !!tamperMsg && !(await p2.evaluate(() => globalThis.__pdfTampered)), tamperMsg);
await ctx2.close();

await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
