// Webamp (opt/apps/wamp-client, command `webamp`): its registry name, Files › Open with, playing
// vfs files and folders, drops from Files (play now / add to the playlist), the "Play › From
// Files…" picker (browse, select, cancel, light and dark), and file names shown as text.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-webamp.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';
import { fileDialogOpen, fileDialogRows, waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';
import { clickMenu, menuTitles, fileItem, closeAllWindows } from './security/verify-files-lib.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SHOTS = 'testing/screenshots';
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};

// A short mono 16-bit PCM WAV with a sine tone.
const wav = (freq, secs = 2, rate = 8000) => {
    const n = rate * secs;
    const b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
    b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 6000), 44 + i * 2);
    return b.toString('base64');
};

const DIR = '/home/user1/Music/Webamp Test';
const ODD = '/home/user1/Music/Odd';
const XSS_NAME = '<img src=x onerror=top.__waXss=1>.wav';
const FILES = {
    [`${DIR}/01 - Alpha.wav`]: wav(440),
    [`${DIR}/02 - Beta.wav`]: wav(523),
    [`${DIR}/10 - Gamma.wav`]: wav(659),
    [`${DIR}/notes.txt`]: Buffer.from('not audio').toString('base64'),
    [`${DIR}/Disc 2/01 - Delta.wav`]: wav(784),
    [`${ODD}/${XSS_NAME}`]: wav(330),
};

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', d => d.dismiss().catch(() => {}));

await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

// ── Registry and install ─────────────────────────────────────────────────────────────────
const entry = await page.evaluate(async () => (await (await fetch('/registry.json', { cache: 'no-cache' })).json()).apps.find(a => a.id === 'wamp-client'));
check('registry: named Webamp, in Media, version 1.2.0', entry?.name === 'Webamp' && entry?.category === 'Media' && entry?.version === '1.2.0', JSON.stringify({ name: entry?.name, category: entry?.category, version: entry?.version }));
check('registry: the description is about a music player', /music player/i.test(entry?.description || '') && !/WebSocket|WAMP/i.test(entry?.description || ''), entry?.description);
check('app installs', await ensureApp(page, 'wamp-client', 'webamp'));

await page.evaluate((files) => {
    const fs = window.fs;
    for (const [path, b64] of Object.entries(files)) {
        let cur = '';
        for (const part of path.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
        fs.writeFileSync(path, Buffer.from(b64, 'base64'));
    }
}, FILES);

const meta = await page.evaluate(() => {
    const host = window.platform.host;
    const names = (ext) => host.getCommandsForExtension(ext).map(c => c.name);
    return { mp3: names('mp3'), flac: names('.FLAC'), wav: names('wav'), txt: names('txt'), title: host.getCommand('webamp')?.meta?.title };
});
check('declares audio extensions (Open with lists it for mp3, FLAC, wav)', ['mp3', 'flac', 'wav'].every(k => meta[k].includes('webamp')), JSON.stringify(meta));
check('not offered for other files', !meta.txt.includes('webamp'), JSON.stringify(meta.txt));

// ── Files › Open with › Webamp ───────────────────────────────────────────────────────────
await page.evaluate((dir) => window.platform.host.openWindow('explorer', dir), DIR);
const files = await until(async () => {
    for (const f of page.frames()) if (await f.locator('.file-item', { hasText: '01 - Alpha.wav' }).count()) return f;
    return null;
}, 20000);
check('Files shows the test folder', !!files);
if (files) {
    await fileItem(files, '01 - Alpha.wav').click({ button: 'right', force: true });
    const listed = await clickMenu(page, 'Webamp');
    check('Files › Open with lists Webamp for a .wav, and opens it', listed, JSON.stringify(await menuTitles(page)));
    if (!listed) await page.evaluate((p) => window.platform.host.openWindow('webamp', p), `${DIR}/01 - Alpha.wav`);
}

const state = () => page.evaluate(() => {
    const w = window.webamp;
    if (!w) return null;
    return {
        status: w.getMediaStatus(),
        names: w.getPlaylistTracks().map(t => t.defaultName || t.title),
        urls: w.getPlaylistTracks().map(t => String(t.url || '').slice(0, 5)),
        el: !!document.getElementById('webamp'),
        windows: [...document.querySelectorAll('.window[data-name="webamp"]')].length,
    };
});
const s1 = await until(async () => { const s = await state(); return s && s.el && s.status === 'PLAYING' ? s : null; }, 30000);
check('Webamp opens and plays the file', !!s1 && s1.names.length === 1 && s1.names[0] === '01 - Alpha', JSON.stringify(s1 || await state()));
check('the file is played from a blob (no network, no code)', !!s1 && s1.urls.every(u => u === 'blob:'), JSON.stringify(s1?.urls));
check('no empty OS window is left behind', !!s1 && s1.windows === 0, JSON.stringify(s1?.windows));
const placed = await page.evaluate(() => {
    const r = document.getElementById('main-window')?.getBoundingClientRect();
    return r ? { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width) } : null;
});
check('the player opens centered on the desktop, at double size', !!placed && Math.abs(placed.left + placed.w / 2 - 700) < 40 && placed.top > 40 && placed.w === 550, JSON.stringify(placed));
// Close Files so the player is the only thing on the desktop for the screenshots.
await closeAllWindows(page);
await sleep(600);
await page.screenshot({ path: `${SHOTS}/webamp-playing-dark.png` });

// ── A folder plays every audio file in it, subfolders too, in name order ───────────────────
await page.evaluate((dir) => window.platform.host.openWindow('webamp', dir), DIR);
const s2 = await until(async () => { const s = await state(); return s && s.names.length === 4 ? s : null; }, 15000);
check('a folder plays its audio files in natural order (02 before 10) with subfolders', !!s2
    && JSON.stringify(s2.names) === JSON.stringify(['01 - Alpha', '02 - Beta', '10 - Gamma', '01 - Delta']), JSON.stringify(s2?.names || (await state())?.names));
check('non-audio files are skipped', !!s2 && !s2.names.some(n => /notes/.test(n)));

// A path with no audio changes nothing and says so.
await page.evaluate((p) => window.platform.host.openWindow('webamp', p), `${DIR}/notes.txt`);
await sleep(800);
const s3 = await state();
check('opening a non-audio file leaves the playlist alone', s3?.names.length === 4, JSON.stringify(s3?.names));
const toast = await page.evaluate(() => document.body.innerText.includes('no audio file to play'));
check('…and shows a notification', toast);

// ── Drops from Files ───────────────────────────────────────────────────────────────────────
// Synthetic drag events with a DataTransfer, as a drag from Files delivers them. `reachedWebamp`:
// the drop got past the capture phase to Webamp's own elements.
const drop = (selector, data) => page.evaluate(({ selector, data }) => {
    const el = document.querySelector(selector);
    const r = el.getBoundingClientRect();
    const dt = new DataTransfer();
    for (const [k, v] of Object.entries(data)) dt.setData(k, v);
    let effect = null, reachedWebamp = false;
    const seeEffect = (e) => { effect = e.dataTransfer.dropEffect; };
    const seeDrop = () => { reachedWebamp = true; };
    window.addEventListener('dragover', seeEffect, true); // after the app's capture listener
    el.addEventListener('drop', seeDrop);
    const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const over = new DragEvent('dragover', opts);
    el.dispatchEvent(new DragEvent('dragenter', opts));
    el.dispatchEvent(over);
    el.dispatchEvent(new DragEvent('drop', opts));
    window.removeEventListener('dragover', seeEffect, true);
    el.removeEventListener('drop', seeDrop);
    return { overAccepted: over.defaultPrevented, dropEffect: effect, reachedWebamp };
}, { selector, data });
// A real mouse drag from a Files window: Files allows only "move", which Webamp's own handling
// would refuse.
await page.evaluate((dir) => window.platform.host.openWindow('explorer', dir), DIR);
const fx = await until(async () => {
    for (const f of page.frames()) if (await f.locator('.file-item', { hasText: '02 - Beta.wav' }).count()) return f;
    return null;
}, 20000);
await page.evaluate(() => {
    window.__waDrag = [];
    window.addEventListener('drop', (e) => { if (e.target.closest?.('#webamp')) window.__waDrag.push(e.dataTransfer.dropEffect); }, true);
});
const ib = fx && await fileItem(fx, '02 - Beta.wav').boundingBox();
// A point of the playlist that no window covers.
const pb = await page.evaluate(() => {
    const r = document.getElementById('playlist-window').getBoundingClientRect();
    for (let y = r.bottom - 30; y > r.top + 20; y -= 12) for (let x = r.right - 20; x > r.left + 20; x -= 25) {
        if (document.elementFromPoint(x, y)?.closest('#playlist-window')) return { x, y };
    }
    return null;
});
// …and a point of the file's icon that Webamp doesn't cover.
const from = ib && await page.evaluate((b) => {
    for (let y = b.y + 6; y < b.y + b.height - 6; y += 8) for (let x = b.x + 6; x < b.x + b.width - 6; x += 8) {
        if (!document.elementFromPoint(x, y)?.closest('#webamp')) return { x, y };
    }
    return null;
}, ib);
if (from && pb) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 10, from.y + 10, { steps: 5 });
    await page.mouse.move(pb.x, pb.y, { steps: 15 });
    await page.mouse.up();
}
const s4 = await until(async () => { const s = await state(); return s && s.names.length === 5 ? s : null; }, 5000);
const effects = await page.evaluate(() => window.__waDrag);
check('a mouse drag from Files onto the playlist adds the file to the end', !!s4 && s4.names[4] === '02 - Beta' && effects.includes('move'), JSON.stringify({ names: s4?.names || (await state())?.names, effects, from, at: pb }));
const d1 = await drop('#playlist-window', { 'application/x-vfs-path': `${DIR}/10 - Gamma.wav` });
check('a vfs drop is handled before Webamp sees it', d1.overAccepted && !d1.reachedWebamp, JSON.stringify(d1));
await until(async () => (await state())?.names.length === 6, 5000);
await closeAllWindows(page);
await drop('#main-window', { 'application/x-vfs-paths': JSON.stringify([`${DIR}/10 - Gamma.wav`, `${DIR}/01 - Alpha.wav`]), 'application/x-vfs-path': `${DIR}/10 - Gamma.wav` });
const s5 = await until(async () => { const s = await state(); return s && s.names.length === 2 ? s : null; }, 5000);
check('a multi-file drop on the main window plays those files now', !!s5 && s5.names[0] === '10 - Gamma' && s5.names[1] === '01 - Alpha', JSON.stringify(s5?.names || (await state())?.names));
const d2 = await drop('#main-window', { 'text/plain': 'hello' });
check('other drags are left to Webamp', d2.reachedWebamp, JSON.stringify(d2));

// ── Play › From Files… ───────────────────────────────────────────────────────────────────
const openPickerFromMenu = async () => {
    await page.click('#main-window', { button: 'right', position: { x: 60, y: 30 }, force: true });
    await sleep(300);
    const pick = page.locator('#webamp-context-menu li:not(.parent)', { hasText: 'From Files…' }).first();
    const play = page.locator('#webamp-context-menu li.parent').filter({ has: page.locator('li', { hasText: 'From Files…' }) }).first();
    if (!await play.waitFor({ timeout: 3000 }).then(() => true, () => false)) return false;
    await play.hover();
    if (!await pick.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) return false;
    await pick.click();
    return true;
};
let viaMenu = await openPickerFromMenu();
if (!viaMenu) {
    // Fall back to the option Webamp builds its menu from, so the picker itself is still checked.
    await page.evaluate(() => { window.webamp.options.filePickers[0].filePicker().then(t => window.webamp.setTracksToPlay(t)); });
}
check('Webamp menu › Play › From Files… opens the file dialog', viaMenu);
const reopen = async () => {
    if (viaMenu) await openPickerFromMenu();
    else await page.evaluate(() => { window.webamp.options.filePickers[0].filePicker().then(t => window.webamp.setTracksToPlay(t)); });
    return waitForFileDialog(page, 5000);
};
const dlgState = () => page.evaluate(() => {
    const d = document.querySelector('.wos-file-dialog');
    return d && {
        title: d.querySelector('h2')?.textContent,
        crumbs: [...d.querySelectorAll('.fd-crumb')].map(b => b.textContent),
        types: d.querySelector('.fd-types')?.textContent,
        status: d.querySelector('.fd-status')?.textContent,
        confirm: d.querySelector('[data-action="confirm"]')?.textContent,
        confirmDisabled: d.querySelector('[data-action="confirm"]')?.disabled,
    };
});
const row = (name) => page.locator('.wos-file-dialog .fd-row', { has: page.locator('.fd-row-name', { hasText: name }) }).first();
check('the system file dialog shows', (await waitForFileDialog(page, 5000)) === 'open');
const p1 = await dlgState();
const top1 = (await fileDialogRows(page)).map(r => r.name);
check('it starts in ~/Music, asks for audio files and folders, and plays them', JSON.stringify(p1.crumbs) === JSON.stringify(['Home', 'Music'])
    && p1.title === 'Play from Files' && p1.confirm === 'Play' && /^Audio files \(\.mp3.*\) and folders$/.test(p1.types)
    && top1.includes('Webamp Test') && top1.includes('Odd'), JSON.stringify({ p1, top1 }));
check('Play is disabled until something is selected', p1.confirmDisabled === true);

await row('Webamp Test').dblclick();
await sleep(200);
const p2 = (await fileDialogRows(page)).filter(r => !r.dim).map(r => r.name);
check('a folder opens on double-click; folders first, audio only, natural order', JSON.stringify(p2) === JSON.stringify(['Disc 2', '01 - Alpha.wav', '02 - Beta.wav', '10 - Gamma.wav']), JSON.stringify(p2));
await row('02 - Beta.wav').click();
await row('10 - Gamma.wav').click({ modifiers: ['Meta'] });
const p3 = { selected: (await fileDialogRows(page)).filter(r => r.selected).map(r => r.name), ...(await dlgState()) };
check('⌘-click adds files and the status counts them', p3.selected.length === 2 && p3.status === '2 items selected', JSON.stringify(p3));
await page.screenshot({ path: `${SHOTS}/webamp-picker-dark.png` });
await page.locator('.wos-file-dialog [data-action="confirm"]').click();
const s6 = await until(async () => { const s = await state(); return s && s.names.length === 2 && s.names[0] === '02 - Beta' && s.status === 'PLAYING' ? s : null; }, 8000);
check('Play replaces the playlist with the picked files and plays', !!s6 && s6.names[1] === '10 - Gamma' && s6.status === 'PLAYING', JSON.stringify(s6 || await state()));
check('the dialog closes', await waitFileDialogClosed(page));

// Cancel keeps the playlist (Webamp would empty it on an empty pick).
await reopen();
const p4 = (await dlgState()).crumbs.pop();
check('the dialog reopens in the last folder', p4 === 'Webamp Test', p4);
await page.keyboard.press('Escape');
await sleep(400);
const s7 = await state();
check('Escape cancels and the playlist stays', !(await fileDialogOpen(page)) && s7?.names.length === 2 && s7.names[0] === '02 - Beta', JSON.stringify(s7?.names));

// File names are text, never markup.
await reopen();
await page.locator('.wos-file-dialog .fd-crumb', { hasText: 'Music' }).click();
await row('Odd').dblclick();
await sleep(300);
const odd = await page.evaluate((name) => ({
    shown: [...document.querySelectorAll('.wos-file-dialog .fd-row-name')].some(n => n.textContent === name),
    img: !!document.querySelector('.wos-file-dialog img'),
    ran: window.__waXss === 1,
}), XSS_NAME);
check('a file name with markup shows as text and runs nothing', odd.shown && !odd.img && !odd.ran, JSON.stringify(odd));

// Light mode follows the desktop's appearance.
await page.locator('.wos-file-dialog .fd-crumb', { hasText: 'Music' }).click();
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await sleep(500);
const light = await page.evaluate(() => getComputedStyle(document.querySelector('.wos-file-dialog .fd-row-name')).color);
check('the dialog follows light mode (dark text)', /rgba?\(0, 0, 0/.test(light) || /rgba?\(([0-5]?\d), \1, \1/.test(light), light);
await page.screenshot({ path: `${SHOTS}/webamp-picker-light.png` });

// A picked folder plays everything in it: its own files first, then its subfolders'.
await row('Webamp Test').click();
await page.locator('.wos-file-dialog [data-action="confirm"]').click();
const s7b = await until(async () => { const s = await state(); return s && s.names.length === 4 && s.names[0] === '01 - Alpha' ? s : null; }, 8000);
check('a picked folder plays its audio files in order', !!s7b && JSON.stringify(s7b.names) === JSON.stringify(['01 - Alpha', '02 - Beta', '10 - Gamma', '01 - Delta']), JSON.stringify(s7b?.names || (await state())?.names));
check('the dialog closes after a folder pick', await waitFileDialogClosed(page));
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

// ── Closed and reopened from Files ─────────────────────────────────────────────────────────
await page.evaluate(() => window.webamp.close());
await sleep(400);
await page.evaluate((p) => window.platform.host.openWindow('webamp', p), `${DIR}/Disc 2/01 - Delta.wav`);
const s8 = await until(async () => { const s = await state(); return s && s.names.length === 1 && s.names[0] === '01 - Delta' && s.status === 'PLAYING' ? s : null; }, 10000);
check('after closing Webamp, Open with reopens it and plays the file', !!s8, JSON.stringify(await state()));
await page.screenshot({ path: `${SHOTS}/webamp-playing-light.png` });

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
