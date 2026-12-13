// Dev Utils (docs/public/mount/opt/apps/dev-utils/main.js):
//   - a glass window that follows light/dark; tools grouped in the sidebar, with search;
//   - the text tools use CodeMirror 5, loaded (with SRI) into the window's own document:
//     JSON highlighting, fold gutter, the error line marked, typing with auto-closed brackets;
//   - JSON: valid/invalid as you type with line and column, format / minify / tabs / sort keys;
//   - Base64 (UTF-8, URL-safe, swap, bad input), URL (encode, decode, URL parts),
//     JWT (sample, claims, expiry, coloured parts, not-a-JWT), Hash (SHA-256 of "abc",
//     compare), UUID (count, format), Timestamp (seconds / ms / dates, errors), Color
//     (names, formats, contrast, tints);
//   - Copy puts the text on the clipboard; a tool keeps its input when you switch away;
//   - without the CDN the editors fall back to plain text areas that still work.
// Image → PDF and Join PDFs are covered by security/verify-viewers-cdn.mjs.
// Screenshots: testing/screenshots/glass-ui/dev-utils-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-dev-utils.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };

const browser = await chromium.launch();

async function boot(context) {
    const page = await context.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(String(e.message).slice(0, 200)));
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
    const installed = await ensureApp(page, 'dev-utils', 'ui.dev-utils');
    await page.evaluate(() => window.platform.host.openWindow('ui.dev-utils'));
    const f = await until(async () => {
        for (const fr of page.frames()) if (await fr.locator('.du-root').count().catch(() => 0)) return fr;
        return null;
    });
    return { page, f, installed };
}
// The visible tool's editors, and setting one the way typing does (setValue changes are ignored).
const editors = (f) => f.evaluate(() => [...document.querySelectorAll('.du-body:not([hidden]) .CodeMirror')].map(e => e.CodeMirror.getValue()));
const setEditor = (f, i, v) => f.evaluate(({ i, v }) => { const cm = [...document.querySelectorAll('.du-body:not([hidden]) .CodeMirror')][i].CodeMirror; cm.execCommand('selectAll'); cm.replaceSelection(v); }, { i, v });
const openTool = (f, name) => f.locator('.du-nav', { hasText: name }).first().click({ force: true });
const visibleText = (f, sel) => f.evaluate((sel) => [...document.querySelectorAll(`.du-body:not([hidden]) ${sel}`)].map(e => e.textContent), sel);

try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    const { page, f, installed } = await boot(context);
    check('the Dev Utils app installs', installed);
    if (!f) throw new Error('the Dev Utils window did not open');

    const shell = await page.evaluate(() => {
        const w = [...document.querySelectorAll('.window[data-name="ui.dev-utils"]')].pop();
        return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth || 0 };
    });
    check('a glass window with room for two editors', shell.glass && shell.width >= 1000, JSON.stringify(shell));
    const first = await f.evaluate(() => ({
        appearance: document.documentElement.getAttribute('data-appearance'),
        bg: getComputedStyle(document.body).backgroundColor,
        groups: [...document.querySelectorAll('.du-sidebar-label')].map(e => e.textContent),
        active: document.querySelector('.du-nav.active')?.textContent,
        title: document.querySelector('.du-header h1')?.textContent,
    }));
    check('dark, transparent, tools in three groups, JSON first', first.appearance === 'dark' && first.bg === 'rgba(0, 0, 0, 0)' && first.groups.join() === 'Text,Generate & Convert,Files' && /JSON$/.test(first.active) && first.title === 'JSON', JSON.stringify(first));

    // ── CodeMirror ─────────────────────────────────────────────────────────────
    const cm = await until(() => f.evaluate(() => {
        const eds = document.querySelectorAll('.du-body:not([hidden]) .CodeMirror');
        return eds.length === 2 ? { version: window.CodeMirror?.version, inWindowDoc: eds[0].ownerDocument === document, fold: typeof window.CodeMirror?.fold?.brace } : null;
    }));
    check('CodeMirror 5.65.16 loads into the window document', !!cm && cm.version === '5.65.16' && cm.inWindowDoc && cm.fold === 'function', JSON.stringify(cm));
    const topCm = await page.evaluate(() => typeof window.CodeMirror);
    check("the desktop's document doesn't get CodeMirror", topCm === 'undefined', topCm);

    // Real typing: brackets and quotes close themselves.
    await f.locator('.du-body:not([hidden]) .CodeMirror').first().click({ force: true });
    await page.keyboard.type('{"b":2,"a":[1,true,null]');
    const typed = await until(async () => { const [inp, out] = await editors(f); return out.includes('"b": 2') ? { inp, out } : null; }, 5000);
    check('typing into the JSON editor formats it live', !!typed && typed.inp === '{"b":2,"a":[1,true,null]}' && typed.out === '{\n  "b": 2,\n  "a": [\n    1,\n    true,\n    null\n  ]\n}', JSON.stringify(typed));
    // (the fold gutter updates a moment after a change)
    const hl = await until(() => f.evaluate(() => {
        const out = document.querySelectorAll('.du-body:not([hidden]) .CodeMirror')[1];
        const r = { prop: out.querySelectorAll('.cm-string.cm-property').length, num: out.querySelectorAll('.cm-number').length, atom: out.querySelectorAll('.cm-atom').length, folds: out.querySelectorAll('.CodeMirror-foldgutter-open').length, badge: document.querySelector('.du-body:not([hidden]) .du-badge')?.textContent };
        return r.folds ? r : null;
    }), 4000) || { folds: 0 };
    check('the output is highlighted, with fold markers, and marked Valid', hl.prop >= 2 && hl.num >= 2 && hl.atom >= 2 && hl.folds >= 2 && hl.badge === 'Valid', JSON.stringify(hl));
    const stats = (await visibleText(f, '.du-pane-foot'))[0];
    check('the stats count keys, items and depth', /2 keys · 3 array items · 2 levels deep/.test(stats), stats);

    await setEditor(f, 0, '{\n  "a": 1,\n  "b": [1, 2,]\n}');
    const bad = await until(() => f.evaluate(() => {
        const foot = document.querySelector('.du-body:not([hidden]) .du-pane-foot')?.textContent || '';
        const badge = document.querySelector('.du-body:not([hidden]) .du-badge')?.textContent;
        const errLines = [...document.querySelectorAll('.du-body:not([hidden]) .CodeMirror')[0].querySelectorAll('.du-err-line')].length;
        return badge === 'Invalid' && errLines ? { foot, errLines } : null;
    }), 5000);
    check('invalid JSON: line, column and why, and the line is marked', bad?.foot === 'Line 3, column 14: Trailing comma before ]' && bad.errLines === 1, JSON.stringify(bad));

    await setEditor(f, 0, '{"zeta":1,"alpha":{"y":2,"x":3}}');
    await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Sort keys' }).click({ force: true });
    await f.locator('.du-body:not([hidden]) .du-select select').selectOption('tab');
    const sorted = await until(async () => { const [, out] = await editors(f); return out.startsWith('{\n\t"alpha"') ? out : null; }, 5000);
    check('Sort keys and tab indent', sorted === '{\n\t"alpha": {\n\t\t"x": 3,\n\t\t"y": 2\n\t},\n\t"zeta": 1\n}', JSON.stringify(sorted));
    await f.locator('.du-body:not([hidden]) .du-seg button', { hasText: 'Minify' }).click({ force: true });
    const minified = await until(async () => { const [, out] = await editors(f); return out === '{"alpha":{"x":3,"y":2},"zeta":1}' ? out : null; }, 5000);
    const minGutters = await f.evaluate(() => document.querySelectorAll('.du-body:not([hidden]) .CodeMirror')[1].querySelectorAll('.CodeMirror-gutter').length);
    check('Minify, without line numbers or folding', !!minified && minGutters === 0, `gutters ${minGutters}`);
    await f.locator('.du-body:not([hidden]) .du-seg button', { hasText: 'Format' }).click({ force: true });
    await f.locator('.du-body:not([hidden]) .du-select select').selectOption('2');
    await sleep(300);

    // Copy → clipboard
    await f.locator('.du-body:not([hidden]) .du-pane').nth(1).locator('button[title="Copy"]').click({ force: true });
    const toast = await until(() => f.evaluate(() => document.querySelector('.du-toast.show')?.textContent), 3000);
    const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(e => 'ERR ' + e.message);
    check('Copy puts the output on the clipboard', toast === 'Copied' && clip.startsWith('{\n  "alpha"'), `${toast} | ${JSON.stringify(clip.slice(0, 30))}`);
    await page.screenshot({ path: `${OUT}/dev-utils-json-dark.png` });
    const gone = await until(() => f.evaluate(() => getComputedStyle(document.querySelector('.du-toast')).visibility === 'hidden'), 4000);
    check('the toast goes away by itself', !!gone);

    // ── Base64 ───────────────────────────────────────────────────────────────
    await openTool(f, 'Base64');
    await until(async () => (await editors(f)).length === 2);
    await setEditor(f, 0, 'héllo ✓?>');
    const b64 = await until(async () => { const [, out] = await editors(f); return out || null; }, 5000);
    check('Base64 encodes UTF-8', b64 === 'aMOpbGxvIOKckz8+', b64);
    await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'URL-safe' }).click({ force: true });
    const safe = await until(async () => { const [, out] = await editors(f); return out !== b64 ? out : null; }, 5000);
    check('URL-safe swaps + / for - _ and drops padding', safe === 'aMOpbGxvIOKckz8-', safe);
    await f.locator('.du-body:not([hidden]) button[title^="Use as input"]').click({ force: true });
    const back = await until(async () => { const [inp, out] = await editors(f); return inp === 'aMOpbGxvIOKckz8-' && out === 'héllo ✓?>' ? true : null; }, 5000);
    check('swap decodes it back (URL-safe accepted)', !!back);
    await setEditor(f, 0, 'abc$');
    const b64err = await until(() => f.evaluate(() => document.querySelector('.du-body:not([hidden]) .du-cm-error')?.textContent), 5000);
    check('bad Base64 says why', /isn't Base64/.test(b64err || ''), b64err);
    await page.screenshot({ path: `${OUT}/dev-utils-base64-error-dark.png` });

    // ── URL ──────────────────────────────────────────────────────────────────
    await openTool(f, 'URL Encode');
    await until(async () => (await editors(f)).length === 2);
    await setEditor(f, 0, 'a b&c=d/é');
    const enc = await until(async () => { const [, out] = await editors(f); return out || null; }, 5000);
    check('URL-encodes a component', enc === 'a%20b%26c%3Dd%2F%C3%A9', enc);
    await f.locator('.du-body:not([hidden]) .du-seg button', { hasText: 'Decode' }).click({ force: true });
    await setEditor(f, 0, 'https://example.com:8080/a%20b?q=hello%20world&n=1#top');
    const parts = await until(() => f.evaluate(() => {
        const rows = [...document.querySelectorAll('.du-body:not([hidden]) .du-kv-row')].map(r => r.querySelector('.du-kv-key').textContent + '=' + r.querySelector('.du-kv-val').textContent);
        return rows.length ? rows : null;
    }), 5000);
    check('a URL is split into its parts, decoded', !!parts && parts.includes('Host=example.com') && parts.includes('Port=8080') && parts.includes('Path=/a b') && parts.includes('?q=hello world') && parts.includes('Fragment=top'), JSON.stringify(parts));

    // ── JWT ──────────────────────────────────────────────────────────────────
    await openTool(f, 'JWT Decode');
    await f.locator('.du-body:not([hidden]) button', { hasText: 'Try a Sample' }).click({ force: true });
    const jwt = await until(() => f.evaluate(() => {
        const badges = [...document.querySelectorAll('.du-body:not([hidden]) .du-token .du-badge')].map(b => b.textContent);
        const claims = [...document.querySelectorAll('.du-body:not([hidden]) .du-kv-key')].map(k => k.textContent);
        const colours = ['header', 'payload', 'sig'].map(p => document.querySelectorAll(`.du-body:not([hidden]) .cm-jwt-${p}`).length);
        return badges.length >= 2 && claims.length ? { badges, claims, colours } : null;
    }), 8000);
    check('the sample JWT decodes: alg, valid until, claims', !!jwt && jwt.badges[0] === 'HS256' && /^Valid, expires (tomorrow|in )/.test(jwt.badges[1]) && jwt.claims.join() === 'Subject,Issued,Expires', JSON.stringify(jwt));
    check('the token parts are coloured', !!jwt && jwt.colours.every(n => n > 0), JSON.stringify(jwt?.colours));
    const payload = (await editors(f))[2];
    check('the payload is shown as JSON', /"name": "Ada Lovelace"/.test(payload || ''), payload);
    await page.screenshot({ path: `${OUT}/dev-utils-jwt-dark.png` });
    const now = Math.floor(Date.now() / 1000);
    const enc64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    await setEditor(f, 0, `${enc64({ alg: 'none' })}.${enc64({ exp: now - 7200 })}.`);
    const expired = await until(() => f.evaluate(() => [...document.querySelectorAll('.du-body:not([hidden]) .du-token .du-badge')].map(b => b.textContent).join('|')), 5000);
    check('an expired token says so', /Expired 2 hours ago/.test(expired || ''), expired);
    await setEditor(f, 0, 'not.a-token');
    const notJwt = await until(() => f.evaluate(() => { const b = [...document.querySelectorAll('.du-body:not([hidden]) .du-token .du-badge')].map(x => x.textContent); return b.includes('Not a JWT') ? document.querySelector('.du-body:not([hidden]) .du-cm-error')?.textContent : null; }), 5000);
    check('a non-JWT is explained', /header/.test(notJwt || ''), notJwt);

    // ── Hash ─────────────────────────────────────────────────────────────────
    await openTool(f, 'Hash');
    await until(async () => (await editors(f)).length === 1);
    await setEditor(f, 0, 'abc');
    const SHA256_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    const hashes = await until(() => f.evaluate(() => { const r = {}; for (const row of document.querySelectorAll('.du-body:not([hidden]) .du-kv-row')) r[row.querySelector('.du-kv-key').textContent] = row.querySelector('.du-kv-val').textContent; return r['SHA-256'] && r['SHA-256'] !== '—' ? r : null; }), 5000);
    check('SHA-256 of "abc"', hashes?.['SHA-256'] === SHA256_ABC && hashes?.['SHA-1'] === 'a9993e364706816aba3e25717850c26c9cd0d89d', JSON.stringify(hashes));
    await f.locator('.du-body:not([hidden]) .du-compare input').fill(SHA256_ABC.toUpperCase());
    const cmp = await until(() => f.evaluate(() => ({ badge: [...document.querySelectorAll('.du-body:not([hidden]) .du-badge')].map(b => b.textContent).join(), row: document.querySelector('.du-body:not([hidden]) .du-kv-row.match .du-kv-key')?.textContent })), 3000);
    check('Compare finds the matching digest', cmp?.badge === 'Matches SHA-256' && cmp?.row === 'SHA-256', JSON.stringify(cmp));

    await page.screenshot({ path: `${OUT}/dev-utils-hash-dark.png` });

    // ── UUID ─────────────────────────────────────────────────────────────────
    await openTool(f, 'UUID');
    const uuids = await until(() => visibleText(f, '.du-list-row .mono'));
    check('five v4 UUIDs to start with', uuids?.length === 5 && uuids.every(u => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(u)), JSON.stringify(uuids?.slice(0, 2)));
    await f.locator('.du-body:not([hidden]) .du-num input').fill('3');
    await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Hyphens' }).click({ force: true });
    await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Uppercase' }).click({ force: true });
    await f.locator('.du-body:not([hidden]) button', { hasText: 'Generate' }).click({ force: true });
    const three = await until(async () => { const u = await visibleText(f, '.du-list-row .mono'); return u.length === 3 ? u : null; }, 3000);
    check('count, no hyphens, uppercase', !!three && three.every(u => /^[0-9A-F]{32}$/.test(u)), JSON.stringify(three));

    // ── Timestamp ────────────────────────────────────────────────────────────
    await openTool(f, 'Timestamp');
    const tsRows = async () => f.evaluate(() => { const r = {}; for (const row of document.querySelectorAll('.du-body:not([hidden]) .du-kv-row')) r[row.querySelector('.du-kv-key').textContent] = row.querySelector('.du-kv-val').textContent; return r; });
    await f.locator('.du-body:not([hidden]) .du-field input').fill('0');
    const epoch = await until(async () => { const r = await tsRows(); return r['ISO 8601'] === '1970-01-01T00:00:00.000Z' ? r : null; }, 3000);
    check('0 is the Unix epoch', !!epoch, JSON.stringify(epoch));
    await f.locator('.du-body:not([hidden]) .du-field input').fill('1700000000000');
    const ms = await until(async () => { const r = await tsRows(); const b = await visibleText(f, '.du-field .du-badge'); return r['Unix seconds'] === '1700000000' ? { r, b } : null; }, 3000);
    check('13 digits are read as milliseconds', !!ms && ms.b[0] === 'in milliseconds' && ms.r['ISO 8601'] === '2023-11-14T22:13:20.000Z', JSON.stringify(ms?.b));
    await f.locator('.du-body:not([hidden]) .du-field input').fill('2026-12-09T10:30:00Z');
    const iso = await until(async () => { const r = await tsRows(); return r['Unix seconds'] === '1796812200' ? r : null; }, 3000);
    check('a date string converts to Unix time', !!iso, JSON.stringify(iso));
    await page.screenshot({ path: `${OUT}/dev-utils-timestamp-dark.png` });
    await f.locator('.du-body:not([hidden]) .du-field input').fill('next tuesday-ish');
    const tsErr = await until(() => f.evaluate(() => document.querySelector('.du-body:not([hidden]) .du-empty-line.du-err-text')?.textContent), 3000);
    check('an unreadable date is explained', /isn't a Unix time or a date/.test(tsErr || ''), tsErr);

    // ── Color ────────────────────────────────────────────────────────────────
    await openTool(f, 'Color');
    await f.locator('.du-body:not([hidden]) .du-field input').fill('tomato');
    const color = await until(async () => { const r = await f.evaluate(() => { const o = {}; for (const row of document.querySelectorAll('.du-body:not([hidden]) .du-kv-row')) o[row.querySelector('.du-kv-key').textContent] = row.querySelector('.du-kv-val').textContent; return o; }); return r.HEX === '#ff6347' ? r : null; }, 3000);
    check('a color name converts to HEX, RGB and HSL', !!color && color.RGB === 'rgb(255, 99, 71)' && color.HSL === 'hsl(9, 100%, 64%)', JSON.stringify(color));
    const ratios = await visibleText(f, '.du-contrast-card b');
    check('contrast against white and black', ratios.join() === '2.95 : 1,7.13 : 1', ratios.join());
    await f.locator('.du-body:not([hidden]) .du-step').first().click({ force: true });
    const tint = await f.evaluate(() => document.querySelector('.du-body:not([hidden]) .du-field input').value);
    check('a tint can be picked', /^#[0-9a-f]{6}$/.test(tint) && tint !== '#ff6347', tint);

    // ── Resize Image, Image → PDF (the PDF output itself: security/verify-viewers-cdn.mjs) ──
    const mkPng = (w, h, color) => page.evaluate(({ w, h, color }) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, w, h); x.fillStyle = '#fff'; x.fillRect(w / 4, h / 4, w / 2, h / 2); return c.toDataURL('image/png').split(',')[1]; }, { w, h, color }).then(b => Buffer.from(b, 'base64'));
    await openTool(f, 'Resize Image');
    await f.setInputFiles('.du-body:not([hidden]) .du-dropzone input[type=file]', { name: 'wide.png', mimeType: 'image/png', buffer: await mkPng(200, 100, '#5e5ce6') });
    const titles = () => visibleText(f, '.du-pane-title');
    const half = await until(async () => { const t = await titles(); return t.join() === 'Original · 200 × 100,Resized · 100 × 50' ? t : null; }, 5000);
    const resized = await until(() => f.evaluate(() => document.querySelectorAll('.du-body:not([hidden]) .du-img-box img').length === 2), 5000);
    check('an image is resized by percent, with a preview', !!half && !!resized, JSON.stringify(await titles()));
    await f.locator('.du-body:not([hidden]) .du-seg button', { hasText: 'By Pixels' }).click({ force: true });
    await f.locator('.du-body:not([hidden]) .du-num', { hasText: 'Width' }).locator('input').fill('50');
    const px = await until(async () => { const t = await titles(); return t[1] === 'Resized · 50 × 25' ? t : null; }, 3000);
    check('by pixels keeps the aspect ratio', !!px, JSON.stringify(await titles()));
    await sleep(400);
    await page.screenshot({ path: `${OUT}/dev-utils-resize-dark.png` });
    await openTool(f, 'Image → PDF');
    await f.setInputFiles('.du-body:not([hidden]) .du-dropzone input[type=file]', [
        { name: 'one.png', mimeType: 'image/png', buffer: await mkPng(120, 160, '#ff9f0a') },
        { name: 'two.png', mimeType: 'image/png', buffer: await mkPng(160, 120, '#30d158') },
    ]);
    const listed = await until(async () => { const n = await visibleText(f, '.du-file-name'); return n.length === 2 ? n : null; }, 5000);
    check('Image → PDF lists the images in order', listed?.join() === 'one.png,two.png', JSON.stringify(listed));
    await sleep(400);
    await page.screenshot({ path: `${OUT}/dev-utils-image-pdf-dark.png` });

    // ── State, search, light mode ───────────────────────────────────────────
    await openTool(f, 'JSON');
    const kept = (await editors(f))[0];
    check('a tool keeps its input when you come back', kept === '{"zeta":1,"alpha":{"y":2,"x":3}}', kept);
    await f.locator('.du-search input').fill('pdf');
    const found = await f.evaluate(() => [...document.querySelectorAll('.du-nav')].map(n => n.lastChild.textContent));
    check('search narrows the tools', found.join() === 'Image → PDF,Join PDFs', found.join());
    await f.locator('.du-search input').fill('');

    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
    const light = await until(() => f.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'light' && getComputedStyle(document.querySelector('.du-root')).color), 3000);
    check('light mode with dark text', !!light && lum(light) < 0.3, light);
    await openTool(f, 'Color');
    await f.locator('.du-body:not([hidden]) .du-field input').fill('#5e9bff');
    await sleep(400);
    await page.screenshot({ path: `${OUT}/dev-utils-color-light.png` });
    await openTool(f, 'JSON');
    await sleep(400);
    await page.screenshot({ path: `${OUT}/dev-utils-json-light.png` });
    await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

    check('no page errors', page.errors.length === 0, page.errors.join(' | '));
    await context.close();

    // ── Without the CDN: plain text areas ───────────────────────────────────
    const offline = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await offline.route(/cdnjs\.cloudflare\.com\/ajax\/libs\/codemirror\//, (r) => r.abort());
    const o = await boot(offline);
    if (!o.f) throw new Error('the offline Dev Utils window did not open');
    const fb = await until(() => o.f.evaluate(() => document.querySelectorAll('.du-body:not([hidden]) .du-fallback').length === 2), 15000);
    check('without CodeMirror the editors are plain text areas', !!fb);
    await o.f.locator('.du-body:not([hidden]) .du-fallback').first().fill('[3,1]');
    const fbOut = await until(() => o.f.evaluate(() => { const v = document.querySelectorAll('.du-body:not([hidden]) .du-fallback')[1].value; return v || null; }), 5000);
    check('…and still work', fbOut === '[\n  3,\n  1\n]', JSON.stringify(fbOut));
    await offline.close();
} catch (e) {
    failed++;
    console.log('FAIL  test aborted —', e.message);
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
