// Desktop › right-click › Delete removes files and folders (empty or not, in every desktop
// variant and the compiled fallback), and the icon goes away at once. It used to call 'rm'
// (unlink) for folders too, which left them in place without any error, and the desktop
// never re-read its folder, so even deleted files kept their icons until a reload.
// Also: the desktop picks up changes made elsewhere, and a delete that fails says so.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-desktop-delete.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const HOME = '/home/user1';
const VARIANTS = [
    // id, icon (the element that takes the right-click)
    ['default', '.vfs-desktop-icon'],
    ['windows-tiles', '.wt-tile'],
    ['scifi', '.sf-icon'],
    ['interactive', '.ix-icon'],
    ['no-such-variant', '.desktop-item .file'], // the compiled fallback
];

let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 10000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));
page.on('dialog', d => d.accept());

const onDesktop = (name) => page.evaluate((name) =>
    [...document.querySelectorAll('.content-area > .desktop *')].some(el => el.children.length === 0 && el.textContent.trim() === name), name);
const make = (spec) => page.evaluate(async (spec) => {
    const fs = window.fs;
    for (const [path, content] of spec) content === null ? fs.mkdirSync(path) : fs.writeFileSync(path, content);
    await fs.whenFlushed?.();
}, spec);
// Right-clicks the icon labelled `name` (found from its label, so a variant's own markup and
// widgets covering the right edge don't matter), then picks Delete.
const deleteFromMenu = async (sel, name) => {
    const ok = await page.evaluate(([sel, name]) => {
        const [rootSel, ...inner] = sel.split(' ');
        const leaf = [...document.querySelectorAll(`.content-area > .desktop ${rootSel} *`)]
            .find(el => el.children.length === 0 && el.textContent.trim() === name);
        let target = leaf && leaf.closest(rootSel);
        if (target && inner.length) target = target.querySelector(inner.join(' '));
        if (!target) return false;
        const r = target.getBoundingClientRect();
        target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 4, clientY: r.top + 4 }));
        return true;
    }, [sel, name]);
    if (!ok) throw new Error(`no desktop icon for ${name}`);
    // The menu stays hidden until it shows this icon's items (a quick forced click would
    // otherwise hit the previous menu's Delete).
    await page.waitForFunction(() => {
        const m = document.querySelector('.contextmenu');
        return m && m.style.display === 'block' && m.style.visibility !== 'hidden';
    });
    await page.locator('.contextmenu button', { hasText: /^Delete$/ }).click({ force: true });
};

try {
    await page.goto(BASE);
    await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });

    for (const [id, sel] of VARIANTS) {
        if (id !== 'default') {
            await page.evaluate((id) => window.platform.host.callCommand('open-vfs-desktop', id), id);
            await until(() => page.locator(sel).count().then(n => n > 0 || null));
        }
        const tag = `[${id}]`;
        const file = `del-${id}.txt`, empty = `empty-${id}`, full = `full-${id}`;
        await make([
            [`${HOME}/${file}`, 'x'],
            [`${HOME}/${empty}`, null],
            [`${HOME}/${full}`, null], [`${HOME}/${full}/a.txt`, 'a'],
            [`${HOME}/${full}/sub`, null], [`${HOME}/${full}/sub/b.txt`, 'b'],
        ]);
        // A file made without any announcement shows up by itself (the 2 s re-read).
        check(`${tag} new files and folders appear without a reload`,
            !!(await until(async () => (await onDesktop(file)) && (await onDesktop(empty)) && (await onDesktop(full)), 5000)));

        for (const name of [file, empty, full]) {
            await deleteFromMenu(sel, name);
            const t0 = Date.now();
            const gone = await until(async () => !(await onDesktop(name)), 1500);
            const inVfs = await page.evaluate((p) => window.fs.existsSync(p), `${HOME}/${name}`);
            check(`${tag} Delete removes ${name}`, !inVfs);
            check(`${tag} … and its icon goes at once`, !!gone, gone ? `${Date.now() - t0} ms` : 'still on the desktop after 1.5 s');
        }
        const leftovers = await page.evaluate((p) => ['', '/a.txt', '/sub', '/sub/b.txt'].filter(s => window.fs.existsSync(p + s)), `${HOME}/${full}`);
        check(`${tag} a folder goes with everything in it`, leftovers.length === 0, leftovers.join(' '));
    }
    await page.evaluate(() => window.platform.host.callCommand('open-vfs-desktop', 'default'));
    await until(() => page.locator('.vfs-desktop-icon').count().then(n => n > 0 || null));

    // A delete made elsewhere through the fs service (what Files' Delete calls) updates the desktop at once.
    await make([[`${HOME}/from-files`, null], [`${HOME}/from-files/x.txt`, 'x']]);
    await until(() => onDesktop('from-files'), 5000);
    await page.evaluate(() => window.platform.host.getService('root', 'fs')('rmdir', '/home/user1/from-files'));
    check('a folder deleted through the fs service (Files) leaves the desktop at once', !!(await until(async () => !(await onDesktop('from-files')), 1500)));

    // A delete that fails says so instead of doing nothing.
    await make([[`${HOME}/stuck.txt`, 'x']]);
    await until(() => onDesktop('stuck.txt'), 5000);
    await page.evaluate(() => {
        const fs = window.fs, real = fs.unlinkSync;
        window.__realUnlink = real;
        fs.unlinkSync = function (p, ...rest) { if (String(p).endsWith('/stuck.txt')) throw new Error('EPERM: test refusal'); return real.call(this, p, ...rest); };
    });
    await deleteFromMenu('.vfs-desktop-icon', 'stuck.txt');
    const toast = await until(() => page.evaluate(() => document.body.innerText.includes('Couldn\'t delete "stuck.txt"') && document.body.innerText.includes('EPERM: test refusal')), 3000);
    check('a delete that fails shows a notification', !!toast);
    check('… and the icon stays', await onDesktop('stuck.txt'));
    await page.evaluate(() => { window.fs.unlinkSync = window.__realUnlink; });

    // A hostile file name is shown as text in that notification, and deletes like any other.
    const odd = 'odd <img src=x onerror=window.__pwned=1>.txt';
    await make([[`${HOME}/${odd}`, 'x']]);
    await until(() => onDesktop(odd), 5000);
    await deleteFromMenu('.vfs-desktop-icon', odd);
    check('a file with markup in its name deletes', !!(await until(async () => !(await onDesktop(odd)), 1500)));
    check('… and runs nothing', !(await page.evaluate(() => window.__pwned)));
    await page.screenshot({ path: 'testing/screenshots/desktop-delete.png' });
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error  — ' + String(err.message || err).split('\n')[0]);
}

check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
