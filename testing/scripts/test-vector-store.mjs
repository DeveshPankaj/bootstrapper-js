// Vector Store (docs/public/mount/opt/apps/vector-store/main.html):
//   - a glass window that follows light/dark (the hash first, then 'wos:appearance' messages);
//   - a fresh profile shows the welcome screen; New Project is a dialog (no prompt()), and a
//     taken name is refused; the project is a JSON file in ~/.local/share/ui.vector-store;
//   - rows: add, edit (clears the vector), delete with Undo, filter, "Not embedded" filter;
//   - Embed makes vectors and saves them (the model is stubbed with a deterministic
//     bag-of-words embedder, so no model is downloaded);
//   - import: paste (live row count, duplicates skipped) and Files (folders open on click,
//     files are checkboxes, rows keep the file name as their source);
//   - 3D view: the layout is computed on its own, points are drawn and coloured by source,
//     clicking a point opens its card;
//   - query: top-K by cosine similarity, the expected row first; Find Similar from a row;
//   - switching the model asks first and clears the old vectors (Cancel keeps them);
//   - the model list is grouped (English, Long texts, Multilingual) with size and download; each
//     model's recipe is applied: E5's "passage: " / "query: " prefixes, CLS pooling for Arctic;
//     check-vector-store-models.mjs runs the real models;
//   - categories: every import format reads each record's own category (JSON, JSON Lines,
//     CSV / TSV columns, Hugging Face rows, fastText labels, a re-imported export), chips,
//     the category filter, edit, 3D colour by category / source, the results tally;
//   - rename, delete with Undo; markup in rows and names stays text.
// Screenshots: testing/screenshots/glass-ui/vector-store-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-vector-store.mjs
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
const until = async (fn, timeout = 20000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };
const STORE = '/home/user1/.local/share/ui.vector-store';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(300); };
const vsFrame = () => page.frames().filter(f => f.url().includes('vector-store/main.html')).pop();
const readStore = () => page.evaluate((dir) => {
    const fs = window.platform.host.getFS();
    if (!fs.existsSync(dir)) return {};
    const out = {};
    for (const n of fs.readdirSync(dir)) out[n] = JSON.parse(fs.readFileSync(`${dir}/${n}`, 'utf8'));
    return out;
}, STORE);
const writeFiles = (files) => page.evaluate((files) => {
    const fs = window.platform.host.getFS();
    for (const [path, text] of Object.entries(files)) {
        let cur = '';
        for (const part of path.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
        fs.writeFileSync(path, text);
    }
}, files);

// A deterministic stand-in for the Transformers.js pipeline: hashed bag of words, 384d,
// normalised. Rows sharing words come out close, which is all the checks need.
const stubModel = (f) => f.evaluate(() => {
    const embed = (t, dims) => {
        const v = new Array(dims).fill(0);
        for (const w of String(t).toLowerCase().match(/[a-z]+/g) || []) {
            let x = 7;
            for (const c of w) x = (x * 31 + c.charCodeAt(0)) >>> 0;
            v[x % dims] += 1;
        }
        const n = Math.hypot(...v) || 1;
        return v.map((y) => y / n);
    };
    // Records what it was asked: the texts (with the model's prefixes) and the pooling.
    window.__embedLog = [];
    const fake = (name, dims) => async (texts, opts) => { window.__embedLog.push({ name, texts, pooling: opts && opts.pooling }); return { tolist: () => texts.map((t) => embed(t, dims)) }; };
    window.__embedCalls = 0;
    window.ensureModel = async (name) => { window.__embedCalls++; const m = MODELS.find((x) => x.id === name); return fake(name, m ? m.dims : /mpnet/.test(name) ? 768 : 384); };
});

try {
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    await setMode('dark');
    check('the Vector Store app installs', await ensureApp(page, 'vector-store', 'ui.vector-store'));

    await page.evaluate(() => window.platform.host.openWindow('ui.vector-store'));
    let f = await until(async () => { const x = vsFrame(); return x && await x.evaluate(() => !!document.getElementById('noProj') && document.getElementById('stTxt').textContent !== 'Loading projects…') ? x : null; });
    if (!f) throw new Error('the Vector Store window did not open');
    await stubModel(f);

    const shell = await page.evaluate(() => {
        const w = [...document.querySelectorAll('.window[data-name="ui.vector-store"]')].pop();
        return { glass: !!w?.classList.contains('material-glass'), width: w?.offsetWidth || 0 };
    });
    check('a glass window, sized for the 3D view', shell.glass && shell.width >= 1000, JSON.stringify(shell));
    const first = await f.evaluate(() => ({
        appearance: document.documentElement.getAttribute('data-appearance'),
        bg: getComputedStyle(document.body).backgroundColor,
        hero: !document.getElementById('noProj').hidden,
        view: document.getElementById('projView').hidden,
        sample: !!document.getElementById('sampleBtn'),
    }));
    check('dark appearance from the start, transparent page', first.appearance === 'dark' && first.bg === 'rgba(0, 0, 0, 0)', JSON.stringify(first));
    check('a fresh profile shows the welcome screen', first.hero && first.view && first.sample);
    await sleep(300);
    await page.screenshot({ path: `${OUT}/vector-store-welcome-dark.png` });

    // ── New Project dialog ─────────────────────────────────────────────────────
    await f.locator('#heroNewBtn').click({ force: true });
    await until(() => f.locator('.overlay input[name="name"]').count());
    await f.locator('.overlay input[name="name"]').fill('Test KB');
    await f.locator('.overlay button[type="submit"]').click({ force: true });
    await until(() => f.evaluate(() => !document.getElementById('projView').hidden));
    const created = await f.evaluate(() => ({ title: document.getElementById('projTitle').value, items: [...document.querySelectorAll('.proj-name')].map(e => e.textContent), embed: document.getElementById('embedAllBtn').disabled }));
    check('New Project creates and opens the project', created.title === 'Test KB' && created.items.includes('Test KB'), JSON.stringify(created));
    let store = await until(async () => { const s = await readStore(); return Object.values(s).some(p => p.name === 'Test KB') ? s : null; });
    const file = store && Object.keys(store).find(k => store[k].name === 'Test KB');
    check('the project is saved as JSON in ~/.local/share/ui.vector-store', !!file && store[file].model === 'Xenova/all-MiniLM-L6-v2' && Array.isArray(store[file].rows), file);
    await f.locator('#newProjBtn').click({ force: true });
    await f.locator('.overlay input[name="name"]').fill('test kb');
    await f.locator('.overlay button[type="submit"]').click({ force: true });
    const dupErr = await until(() => f.evaluate(() => document.querySelector('.overlay .dlg-error')?.textContent || ''), 3000);
    check('a taken name is refused', /already/.test(dupErr || ''), dupErr);
    await f.locator('.overlay .btn', { hasText: 'Cancel' }).click({ force: true });

    // ── Rows ───────────────────────────────────────────────────────────────────
    const empty = await f.evaluate(() => !!document.querySelector('#rowsBody .empty'));
    check('an empty project offers Add Row and Import', empty);
    await f.locator('#addRowBtn').click({ force: true });
    for (const text of ['Bread dough rises in a warm kitchen', 'The rocket launched toward the Moon', 'Bake the bread until the crust is golden', '<img src=x onerror=top.__pwned_vs_row=1>']) {
        await f.locator('#newRowText').fill(text);
        await f.locator('#newRowText').press('Meta+Enter');
        await sleep(150);
    }
    const rows = await f.evaluate(() => ({
        n: document.querySelectorAll('#rowsBody .row').length,
        badges: [...document.querySelectorAll('#rowsBody .vec-badge')].map(b => b.textContent),
        formOpen: document.getElementById('addRowForm').classList.contains('open'),
        embedLabel: document.querySelector('#embedAllBtn .lbl').textContent,
        img: document.querySelectorAll('img').length,
        last: [...document.querySelectorAll('#rowsBody .row-text')].pop()?.textContent,
    }));
    check('⌘↩ adds rows and keeps the form open', rows.n === 4 && rows.formOpen, JSON.stringify(rows));
    check('new rows are "Not embedded" and Embed counts them', rows.badges.every(b => b === 'Not embedded') && rows.embedLabel === 'Embed 4', rows.embedLabel);
    check('row text with markup stays text', rows.img === 0 && rows.last === '<img src=x onerror=top.__pwned_vs_row=1>');
    await f.locator('#cancelRowBtn').click({ force: true });

    // ── Embed ──────────────────────────────────────────────────────────────────
    await f.locator('#embedAllBtn').click({ force: true });
    const embedded = await until(() => f.evaluate(() => {
        const b = [...document.querySelectorAll('#rowsBody .vec-badge')].map(x => x.textContent);
        return b.length && b.every(x => x === '384d') && !embedJob ? { b, label: document.querySelector('#embedAllBtn .lbl').textContent, disabled: document.getElementById('embedAllBtn').disabled, calls: window.__embedCalls } : null;
    }));
    check('Embed gives every row a 384d vector', !!embedded && embedded.label === 'Embedded' && embedded.disabled, JSON.stringify(embedded));
    store = await until(async () => { const s = await readStore(); return s[file].rows.every(r => Array.isArray(r.vector)) ? s : null; }, 5000) || await readStore();
    check('the vectors are saved', store[file].rows.length === 4 && store[file].rows.every(r => Array.isArray(r.vector) && r.vector.length === 384));

    // ── Import: paste ──────────────────────────────────────────────────────────
    await f.locator('#importBtn').click({ force: true });
    await f.locator('#importTa').fill('Jupiter is the largest planet\nThe Moon orbits the Earth\nBake the bread until the crust is golden');
    const pasteCount = await until(() => f.evaluate(() => document.getElementById('importCount').textContent), 3000);
    check('paste shows a live row count', pasteCount === '3 rows', pasteCount);
    await f.locator('#importConfirm').click({ force: true });
    const pasted = await until(() => f.evaluate(() => !document.getElementById('importModal').classList.contains('open') && document.getElementById('toast').textContent));
    check('paste import adds new rows and skips a duplicate', /Added 2 rows, skipped 1/.test(pasted || ''), pasted);

    // ── Import: Files (folder navigation) ─────────────────────────────────────
    await writeFiles({
        '/home/user1/vsimport/notes.md': '# Planets\nMars is red and dusty.\n\n# Kitchen\nKnead the bread dough for ten minutes.',
        '/home/user1/vsimport/data.csv': 'id,text\n1,Saturn has bright rings\n2,Sourdough bread needs a starter',
        '/home/user1/vsimport/skip.png': 'x',
        '/home/user1/vsimport/deeper/inner.txt': 'A paragraph about comets and their tails.\n\nA paragraph about baking cookies.',
    });
    await f.locator('#importBtn').click({ force: true });
    await f.locator('.import-tab[data-itab="vfs"]').click({ force: true });
    await f.locator('#vfsPathInput').fill('/home/user1/vsimport');
    await f.locator('#vfsBrowseBtn').click({ force: true });
    const listing = await until(() => f.evaluate(() => {
        const files = [...document.querySelectorAll('#vfsFileList .fi-name')].map(e => e.textContent);
        return files.length ? { files, dirs: [...document.querySelectorAll('#vfsFileList .fi-dir-name')].map(e => e.textContent), note: document.querySelector('#vfsFileList .fl-note')?.textContent || '' } : null;
    }));
    check('Files lists folders and the files it can import', !!listing && listing.dirs.join() === 'deeper' && listing.files.join() === 'data.csv,notes.md' && /1 other file/.test(listing.note), JSON.stringify(listing));
    await f.locator('#vfsFileList .vfs-file-item', { hasText: 'notes.md' }).click({ force: true });
    await f.locator('#vfsFileList .vfs-file-item', { hasText: 'data.csv' }).click({ force: true });
    await f.locator('#vfsFileList .vfs-dir-item', { hasText: 'deeper' }).click({ force: true });
    const inner = await until(() => f.evaluate(() => document.getElementById('vfsPathInput').value === '/home/user1/vsimport/deeper' && [...document.querySelectorAll('#vfsFileList .fi-name')].map(e => e.textContent).join()));
    check('a folder opens on click', inner === 'inner.txt', inner);
    await f.locator('#vfsFileList .vfs-file-item', { hasText: 'inner.txt' }).click({ force: true });
    const sel = await f.evaluate(() => document.getElementById('vfsSel').textContent);
    check('the selection is kept across folders', sel === '3 files selected', sel);
    await f.locator('#importConfirm').click({ force: true });
    await until(() => f.evaluate(() => !document.getElementById('importModal').classList.contains('open')));
    store = await readStore();
    const sources = store[file].rows.map(r => r.source);
    check('file rows keep their file name as the source', sources.filter(s => s === 'notes.md').length === 2 && sources.filter(s => s === 'data.csv').length === 2 && sources.filter(s => s === 'inner.txt').length === 2, JSON.stringify(sources));
    check('a CSV "text" column is used and its header skipped', store[file].rows.some(r => r.text === 'Saturn has bright rings') && !store[file].rows.some(r => /^id\b|^text$/.test(r.text)));
    await f.locator('#embedAllBtn').click({ force: true });
    await until(() => f.evaluate(() => document.querySelector('#embedAllBtn .lbl').textContent === 'Embedded'));

    // ── Filters ────────────────────────────────────────────────────────────────
    await f.locator('#rowFilter').fill('bread');
    const filtered = await f.evaluate(() => [...document.querySelectorAll('#rowsBody .row-text')].map(e => e.textContent));
    check('the filter narrows the rows', filtered.length >= 3 && filtered.every(t => /bread/i.test(t)), JSON.stringify(filtered));
    await f.locator('#rowFilter').fill('');

    // ── 3D view ────────────────────────────────────────────────────────────────
    await f.locator('.tab[data-tab="view3d"]').click({ force: true });
    const view = await until(() => f.evaluate(() => {
        if (!pca || !screenPts.length) return null;
        const c = document.getElementById('c3d');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let painted = 0;
        for (let i = 3; i < d.length; i += 16) if (d[i] > 0) painted++;
        return { pts: screenPts.length, painted, status: document.getElementById('pcaStatus').textContent, legend: [...document.querySelectorAll('.lg-name')].map(e => e.textContent) };
    }));
    check('the 3D layout is computed when the tab opens', !!view && view.pts === 12 && /12 points/.test(view.status), JSON.stringify(view));
    check('points are drawn, coloured by source with a legend', !!view && view.painted > 200 && view.legend.includes('notes.md') && view.legend.includes('Typed or pasted'), JSON.stringify(view?.legend));
    await page.screenshot({ path: `${OUT}/vector-store-3d-dark.png` });
    const pt = await f.evaluate(() => { const s = screenPts[screenPts.length - 1]; return { x: s.x, y: s.y, text: s.row.text }; });
    await f.locator('#c3d').click({ position: { x: pt.x, y: pt.y }, force: true });
    const card = await until(() => f.evaluate(() => !document.getElementById('c3dCard').hidden && document.querySelector('#c3dCard .card-text').textContent), 3000);
    check('clicking a point opens its card', card === pt.text, `${card} vs ${pt.text}`);

    // ── Query ──────────────────────────────────────────────────────────────────
    await f.locator('.tab[data-tab="query"]').click({ force: true });
    await f.locator('#qInput').fill('rocket launched toward the Moon');
    await f.locator('#qInput').press('Enter');
    const results = await until(() => f.evaluate(() => {
        const r = [...document.querySelectorAll('.q-result')];
        return r.length ? { n: r.length, first: r[0].querySelector('.q-result-text').textContent, score: r[0].querySelector('.q-result-score').textContent, head: document.querySelector('.q-head span').textContent } : null;
    }));
    check('a query returns the top K rows, the closest first', !!results && results.n === 5 && results.first === 'The rocket launched toward the Moon' && /^1\.000$|^0\.9\d\d$/.test(results.score), JSON.stringify(results));
    await sleep(300); // let the tab highlight finish its transition
    await page.screenshot({ path: `${OUT}/vector-store-query-dark.png` });
    await f.locator('.tab[data-tab="view3d"]').click({ force: true });
    const qIn3d = await until(() => f.evaluate(() => [...document.querySelectorAll('.lg-name')].map(e => e.textContent).includes('Query')), 3000);
    check('the query shows in the 3D view', !!qIn3d);

    await f.locator('.tab[data-tab="data"]').click({ force: true });
    await f.locator('#rowsBody .row', { hasText: 'Bread dough rises' }).hover({ force: true });
    await f.locator('#rowsBody .row', { hasText: 'Bread dough rises' }).locator('button[title="Find Similar Rows"]').click({ force: true });
    const similar = await until(() => f.evaluate(() => {
        const r = [...document.querySelectorAll('.q-result-text')].map(e => e.textContent);
        return document.querySelector('.tab.active')?.dataset.tab === 'query' && r.length ? { head: document.querySelector('.q-head span').textContent, r } : null;
    }));
    check('Find Similar searches with the row itself', !!similar && /Closest to row 1/.test(similar.head) && !similar.r.includes('Bread dough rises in a warm kitchen') && /bread/i.test(similar.r[0]), JSON.stringify(similar));
    await f.locator('.tab[data-tab="data"]').click({ force: true });

    // ── Edit / delete with Undo ───────────────────────────────────────────────
    const editRow = f.locator('#rowsBody .row', { hasText: 'Jupiter is the largest planet' });
    await editRow.hover({ force: true });
    await editRow.locator('button[title="Edit"]').click({ force: true });
    await f.locator('#rowsBody .row-edit').fill('Jupiter is the biggest planet');
    await f.locator('#rowsBody .row-edit').press('Meta+Enter');
    const edited = await until(async () => { const s = await readStore(); const r = s[file].rows.find(x => x.text === 'Jupiter is the biggest planet'); return r ? r : null; });
    check('editing a row saves the text and clears its vector', !!edited && edited.vector === null);
    const before = (await readStore())[file].rows.length;
    const delRow = f.locator('#rowsBody .row', { hasText: 'The Moon orbits the Earth' });
    await delRow.hover({ force: true });
    await delRow.locator('.row-del').click({ force: true });
    const afterDel = await until(async () => { const n = (await readStore())[file].rows.length; return n === before - 1 ? n : null; });
    check('Delete removes the row at once', afterDel === before - 1);
    await f.locator('#toast button', { hasText: 'Undo' }).click({ force: true });
    const restored = await until(async () => { const s = await readStore(); return s[file].rows.length === before && s[file].rows.some(r => r.text === 'The Moon orbits the Earth'); });
    check('Undo puts the row back', !!restored);

    // ── Model switch ──────────────────────────────────────────────────────────
    await f.locator('#modelSel').selectOption('Xenova/all-mpnet-base-v2');
    await until(() => f.locator('.overlay .btn.danger').count(), 3000);
    await f.locator('.overlay .btn', { hasText: 'Cancel' }).click({ force: true });
    const kept = await f.evaluate(() => ({ sel: document.getElementById('modelSel').value, n: document.querySelectorAll('#rowsBody .vec-badge.ok').length }));
    check('Cancel keeps the model and the vectors', kept.sel === 'Xenova/all-MiniLM-L6-v2' && kept.n > 0, JSON.stringify(kept));
    await f.locator('#modelSel').selectOption('Xenova/all-mpnet-base-v2');
    await until(() => f.locator('.overlay .btn.danger').count(), 3000);
    await f.locator('.overlay .btn.danger').click({ force: true });
    const switched = await until(async () => { const s = (await readStore())[file]; return s.model === 'Xenova/all-mpnet-base-v2' ? s : null; });
    const badges = await f.evaluate(() => ({ ok: document.querySelectorAll('#rowsBody .vec-badge.ok').length, label: document.querySelector('#embedAllBtn .lbl').textContent }));
    check('switching the model clears the old vectors', !!switched && switched.rows.every(r => r.vector === null) && badges.ok === 0 && /Embed \d+/.test(badges.label), JSON.stringify(badges));
    await f.locator('#embedAllBtn').click({ force: true });
    const reembedded = await until(() => f.evaluate(() => document.querySelector('#embedAllBtn .lbl').textContent === 'Embedded' && [...document.querySelectorAll('#rowsBody .vec-badge')].every(b => b.textContent === '768d')));
    check('Embed again makes vectors of the new model\'s size (768d)', !!reembedded);

    // ── Light mode ─────────────────────────────────────────────────────────────
    await setMode('light');
    const light = await until(() => f.evaluate(() => document.documentElement.getAttribute('data-appearance') === 'light' && getComputedStyle(document.body).color), 3000);
    check('light mode reaches the page (wos:appearance) with dark text', !!light && lum(light) < 0.3, light);
    await f.locator('.tab[data-tab="view3d"]').click({ force: true });
    await sleep(400);
    await page.screenshot({ path: `${OUT}/vector-store-3d-light.png` });
    await f.locator('.tab[data-tab="data"]').click({ force: true });
    await sleep(200);
    await page.screenshot({ path: `${OUT}/vector-store-data-light.png` });
    const spoof = await f.evaluate(async () => {
        window.postMessage({ type: 'wos:appearance', mode: 'dark' }, '*');
        await new Promise(r => setTimeout(r, 200));
        return document.documentElement.getAttribute('data-appearance');
    });
    check("the page ignores appearance messages that aren't from the OS", spoof === 'light', spoof);
    await setMode('dark');

    // ── Rename, delete with Undo ──────────────────────────────────────────────
    await f.locator('#projTitle').fill('Renamed <b>KB</b>');
    await f.locator('#projTitle').press('Enter');
    const renamed = await until(async () => (await readStore())[file]?.name === 'Renamed <b>KB</b>');
    const side = await f.evaluate(() => ({ names: [...document.querySelectorAll('.proj-name')].map(e => e.textContent), b: document.querySelectorAll('#projList b').length }));
    check('renaming saves to the same file and the sidebar shows it as text', !!renamed && side.names.includes('Renamed <b>KB</b>') && side.b === 0, JSON.stringify(side));
    await page.screenshot({ path: `${OUT}/vector-store-data-dark.png` });
    await f.locator('#delProjBtn').click({ force: true });
    await until(() => f.locator('.overlay .btn.danger').count(), 3000);
    await f.locator('.overlay .btn.danger').click({ force: true });
    const gone = await until(async () => !(file in await readStore()));
    const hero = await f.evaluate(() => !document.getElementById('noProj').hidden);
    check('Delete Project asks, removes the file and shows the welcome screen', !!gone && hero);
    await f.locator('#toast button', { hasText: 'Undo' }).click({ force: true });
    const back = await until(async () => { const s = await readStore(); return s[file] && s[file].rows.length === before; });
    check('Undo restores the project file', !!back);

    // ── Sample + import dialog screenshot ────────────────────────────────────
    await f.locator('#newProjBtn').click({ force: true });
    await f.locator('.overlay .btn', { hasText: 'Cancel' }).click({ force: true });
    await f.evaluate(() => createSample());
    const sample = await until(() => f.evaluate(() => document.getElementById('projTitle').value === 'Sample: Four Topics' && document.querySelectorAll('#rowsBody .row').length));
    check('Try a Sample makes a project of 24 rows', sample === 24, String(sample));
    await f.locator('#importBtn').click({ force: true });
    await f.locator('.import-tab[data-itab="vfs"]').click({ force: true });
    const reopened = await until(() => f.evaluate(() => document.getElementById('vfsSel').textContent === '0 files selected' && !document.getElementById('importCount').textContent
        && document.querySelectorAll('#vfsFileList .vfs-cb').length > 0 && [...document.querySelectorAll('#vfsFileList .vfs-cb')].every(c => !c.checked)), 5000);
    check('reopening Import starts with nothing selected', !!reopened);
    await sleep(300);
    await page.screenshot({ path: `${OUT}/vector-store-import-dark.png` });
    await f.locator('#importCancel').click({ force: true });

    // A model whose vectors don't match the project's size is an error; nothing is stored.
    await f.evaluate(() => { window.__realEnsure = window.ensureModel; window.ensureModel = async () => window.__realEnsure('mpnet'); });
    await f.locator('#embedAllBtn').click({ force: true });
    const mismatch = await until(() => f.evaluate(() => /returned 768d vectors/.test(document.getElementById('stTxt').textContent) && !embedJob
        && document.querySelectorAll('#rowsBody .vec-badge.ok').length === 0 && document.querySelector('#embedAllBtn .lbl').textContent === 'Embed 24'), 5000);
    check('vectors of the wrong size are refused, not stored', !!mismatch);
    await f.evaluate(() => { window.ensureModel = window.__realEnsure; hideToast(); }); // the error toast would cover the next screenshots

    // ── Categories: parsers ───────────────────────────────────────────────────
    // Public datasets keep each record's class next to its text, so every format reads it per row.
    const parsed = await f.evaluate(() => {
        const brief = (rows) => rows.map((r) => [r.text, r.category || '', r.source]);
        const run = (fn) => { try { return brief(fn()); } catch (e) { return 'ERR ' + e.message; } };
        return {
            jsonArray: run(() => parseImport('[{"text":"Goal in extra time","category":"Sports"},{"content":"New phone released","label":"Tech"},{"text":"Plain one"}]')),
            jsonLines: run(() => parseImport('{"text":"Stocks fell","label":"Business"}\n{"sentence":"Great film","sentiment":"positive","source":"imdb"}')),
            csv: run(() => parseImport('text,category\n"Rain later, then sun",Weather\nThe striker scored,Sports')),
            tsv: run(() => parseImport('label\ttext\tid\nspam\tWin a prize now\t1\nham\tSee you at noon\t2')),
            keyed: run(() => parseImport('{"Sports":["Match tonight","Final whistle"],"Music":"A new album"}')),
            hfRows: run(() => parseImport(JSON.stringify({ features: [{ name: 'text', type: { dtype: 'string' } }, { name: 'label', type: { _type: 'ClassLabel', names: ['World', 'Sports', 'Business', 'Sci/Tech'] } }], rows: [{ row_idx: 0, row: { text: 'Election results are in', label: 0 } }, { row_idx: 1, row: { text: 'Chip makers report earnings', label: 3 } }] }))),
            labelText: run(() => parseImport('[{"text":"I love it","label":1,"label_text":"positive"}]')),
            titleBody: run(() => parseImport('[{"title":"Mars rover","body":"It found clay.","topic":"Space"}]')),
            fastText: run(() => parseImport('__label__sports The match went to extra time\n__label__music __label__live A concert in the park')),
            exported: run(() => parseImport(JSON.stringify({ slug: 'x', name: 'X', model: 'm', rows: [{ id: 'a', text: 'Row A', vector: null, source: 'notes.md', category: 'Notes' }, { id: 'b', text: 'Row B', vector: null, source: 'paste' }] }))),
            fallback: run(() => parseImport('[{"text":"has one","category":"Kept"},{"text":"has none"}]', 'paste', 'Misc')),
            plain: run(() => parseImport('Just a line, with a comma\nAnother line')),
            jsonlFile: run(() => parseFile('{"text":"From a file","intent":"greeting"}\n{"text":"Second","intent":"goodbye"}', 'chat.jsonl')),
            csvNoCat: run(() => parseFile('id,text\n1,Saturn has rings', 'data.csv')),
            mdFallback: run(() => parseFile('# A\nText a\n\n# B\nText b', 'notes.md', 'Docs')),
            badJson: run(() => parseImport('{"oops": 1')),
            summary: rowsSummary(parseImport('[{"text":"a","category":"X"},{"text":"b","category":"Y"},{"text":"c"}]')),
        };
    });
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    check('JSON: each object\'s category / label is kept', eq(parsed.jsonArray, [['Goal in extra time', 'Sports', 'paste'], ['New phone released', 'Tech', 'paste'], ['Plain one', '', 'paste']]), JSON.stringify(parsed.jsonArray));
    check('JSON Lines: category per line, a record\'s own source is kept', eq(parsed.jsonLines, [['Stocks fell', 'Business', 'paste'], ['Great film', 'positive', 'imdb']]), JSON.stringify(parsed.jsonLines));
    check('CSV with a header: the category column (quoted commas kept)', eq(parsed.csv, [['Rain later, then sun', 'Weather', 'paste'], ['The striker scored', 'Sports', 'paste']]), JSON.stringify(parsed.csv));
    check('TSV with a label column first', eq(parsed.tsv, [['Win a prize now', 'spam', 'paste'], ['See you at noon', 'ham', 'paste']]), JSON.stringify(parsed.tsv));
    check('{ "Category": [texts] } still works', eq(parsed.keyed, [['Match tonight', 'Sports', 'paste'], ['Final whistle', 'Sports', 'paste'], ['A new album', 'Music', 'paste']]), JSON.stringify(parsed.keyed));
    check('Hugging Face rows: numeric labels become the feature\'s names', eq(parsed.hfRows, [['Election results are in', 'World', 'paste'], ['Chip makers report earnings', 'Sci/Tech', 'paste']]), JSON.stringify(parsed.hfRows));
    check('label_text wins over a numeric label', eq(parsed.labelText, [['I love it', 'positive', 'paste']]), JSON.stringify(parsed.labelText));
    check('title + body join, topic is the category', eq(parsed.titleBody, [['Mars rover\nIt found clay.', 'Space', 'paste']]), JSON.stringify(parsed.titleBody));
    check('fastText __label__ lines', eq(parsed.fastText, [['The match went to extra time', 'sports', 'paste'], ['A concert in the park', 'music, live', 'paste']]), JSON.stringify(parsed.fastText));
    check('an exported project re-imports with its categories and sources', eq(parsed.exported, [['Row A', 'Notes', 'notes.md'], ['Row B', '', 'paste']]), JSON.stringify(parsed.exported));
    check('the fallback category fills only rows without one', eq(parsed.fallback, [['has one', 'Kept', 'paste'], ['has none', 'Misc', 'paste']]), JSON.stringify(parsed.fallback));
    check('plain lines with commas stay one row per line', eq(parsed.plain, [['Just a line, with a comma', '', 'paste'], ['Another line', '', 'paste']]), JSON.stringify(parsed.plain));
    check('.jsonl file: category per line, the file name as source', eq(parsed.jsonlFile, [['From a file', 'greeting', 'chat.jsonl'], ['Second', 'goodbye', 'chat.jsonl']]), JSON.stringify(parsed.jsonlFile));
    check('CSV without a category column is unchanged', eq(parsed.csvNoCat, [['Saturn has rings', '', 'data.csv']]), JSON.stringify(parsed.csvNoCat));
    check('Markdown takes the fallback category', eq(parsed.mdFallback, [['# A\nText a', 'Docs', 'notes.md'], ['# B\nText b', 'Docs', 'notes.md']]), JSON.stringify(parsed.mdFallback));
    check('broken JSON is an error, not raw lines', typeof parsed.badJson === 'string' && /doesn't parse/.test(parsed.badJson), String(parsed.badJson));
    check('the count names the categories', parsed.summary === '3 rows · 2 categories', parsed.summary);

    // ── Categories: the sample in the UI ──────────────────────────────────────
    const chips = await f.evaluate(() => ({
        chips: document.querySelectorAll('#rowsBody .cat-chip').length,
        names: [...new Set([...document.querySelectorAll('#rowsBody .cat-chip span:last-child')].map(e => e.textContent))],
        srcChips: document.querySelectorAll('#rowsBody .src-chip').length,
        filterShown: !document.querySelector('.cat-filter').hidden,
        options: [...document.getElementById('catFilter').options].map(o => o.textContent),
    }));
    check('sample rows show their category chip (and no "sample" source chip)', chips.chips === 24 && eq(chips.names, ['Space', 'Cooking', 'Programming', 'Music']) && chips.srcChips === 0, JSON.stringify(chips));
    check('the category filter lists the categories with counts', chips.filterShown && chips.options[0] === 'All categories (4)' && chips.options.includes('Music · 6'), JSON.stringify(chips.options));
    // The first row's chip: the "Sample project created" toast covers rows near the bottom.
    await f.locator('#rowsBody .cat-chip', { hasText: 'Space' }).first().click({ force: true });
    const byChip = await f.evaluate(() => ({ cats: [...new Set([...document.querySelectorAll('#rowsBody .cat-chip span:last-child')].map(e => e.textContent))], n: document.querySelectorAll('#rowsBody .row').length, count: document.getElementById('rowCount').textContent, sel: document.getElementById('catFilter').value }));
    check('clicking a chip shows only that category', byChip.n === 6 && eq(byChip.cats, ['Space']) && byChip.sel === 'Space' && /^6 rows of 24 shown/.test(byChip.count), JSON.stringify(byChip));
    await f.locator('#rowFilter').fill('music');
    const catSearch = await f.evaluate(() => document.querySelectorAll('#rowsBody .row').length);
    await f.locator('#catFilter').selectOption({ index: 0 });
    const catSearchAll = await f.evaluate(() => document.querySelectorAll('#rowsBody .row').length);
    check('the text filter also matches the category', catSearch === 0 && catSearchAll >= 6, `${catSearch} / ${catSearchAll}`);
    await f.locator('#rowFilter').fill('');

    // Add Row with a category; editing only the category keeps the vector.
    await f.locator('#addRowBtn').click({ force: true });
    await f.locator('#newRowCategory').fill('Space');
    await f.locator('#newRowText').fill('Saturn has bright rings of ice');
    await f.locator('#newRowText').press('Meta+Enter');
    await f.locator('#cancelRowBtn').click({ force: true });
    const sampleStore = await until(async () => { const s = await readStore(); const k = Object.keys(s).find(x => s[x].name === 'Sample: Four Topics'); return k && s[k].rows.length === 25 ? { k, rows: s[k].rows } : null; });
    const sampleFile = sampleStore?.k;
    check('Add Row saves the category', !!sampleStore && sampleStore.rows[24].category === 'Space' && sampleStore.rows[24].text === 'Saturn has bright rings of ice', JSON.stringify(sampleStore?.rows[24]));
    check('the sample saves a category on every row', !!sampleStore && sampleStore.rows.every(r => r.category), '');
    await f.locator('#embedAllBtn').click({ force: true });
    await until(() => f.evaluate(() => document.querySelector('#embedAllBtn .lbl').textContent === 'Embedded'));
    const recat = f.locator('#rowsBody .row', { hasText: 'Saturn has bright rings of ice' });
    await recat.hover({ force: true });
    await recat.locator('button[title="Edit"]').click({ force: true });
    await f.locator('#rowsBody .row-edit-bar input').fill('Astronomy');
    await f.locator('#rowsBody .row-edit-bar input').press('Enter');
    const recatSaved = await until(async () => { const r = (await readStore())[sampleFile]?.rows.find(x => x.text === 'Saturn has bright rings of ice'); return r && r.category === 'Astronomy' ? r : null; });
    check('editing only the category keeps the vector', !!recatSaved && Array.isArray(recatSaved.vector) && recatSaved.vector.length === 384, JSON.stringify(recatSaved && { c: recatSaved.category, v: recatSaved.vector && recatSaved.vector.length }));
    await sleep(200);
    await page.screenshot({ path: `${OUT}/vector-store-categories-dark.png` });

    // 3D: coloured by category, with a switch to colour by source.
    await f.locator('.tab[data-tab="view3d"]').click({ force: true });
    const legendCat = await until(() => f.evaluate(() => pca && screenPts.length ? { title: document.querySelector('.lg-title')?.textContent, names: [...document.querySelectorAll('.lg-name')].map(e => e.textContent), seg: !document.getElementById('colorBy').hidden } : null));
    check('3D colours by category when the rows have one', !!legendCat && legendCat.title === 'Category' && ['Space', 'Cooking', 'Programming', 'Music', 'Astronomy'].every(c => legendCat.names.includes(c)) && legendCat.seg, JSON.stringify(legendCat));
    await sleep(300);
    await page.screenshot({ path: `${OUT}/vector-store-3d-categories-dark.png` });
    await f.locator('#colorBy button[data-by="source"]').click({ force: true });
    const legendSrc = await until(() => f.evaluate(() => document.querySelector('.lg-title')?.textContent === 'Source' ? [...document.querySelectorAll('.lg-name')].map(e => e.textContent) : null), 3000);
    check('Colour by Source switches the legend', !!legendSrc && legendSrc.includes('Sample') && legendSrc.includes('Typed or pasted'), JSON.stringify(legendSrc));
    await f.locator('#colorBy button[data-by="category"]').click({ force: true });

    // Query: results show their category and a tally.
    await f.locator('.tab[data-tab="query"]').click({ force: true });
    await f.locator('#qInput').fill('bake bread in the oven');
    await f.locator('#qInput').press('Enter');
    const vote = await until(() => f.evaluate(() => {
        const v = document.querySelector('.q-vote');
        return v && document.querySelectorAll('.q-result').length ? { label: v.querySelector('.q-vote-label')?.textContent, chips: [...v.querySelectorAll('.cat-chip')].map(e => e.textContent), resultChips: [...document.querySelectorAll('.q-result .cat-chip')].length } : null;
    }));
    check('query results show their categories and a tally', !!vote && vote.label === 'Categories of these results' && vote.chips.length > 0 && vote.resultChips === 5, JSON.stringify(vote));
    await sleep(300);
    await page.screenshot({ path: `${OUT}/vector-store-query-categories-dark.png` });
    await f.locator('.tab[data-tab="data"]').click({ force: true });

    // ── Categories: import through the dialog ─────────────────────────────────
    await f.evaluate(() => addProject(uniqueName('Datasets'), DEFAULT_MODEL, []));
    await until(() => f.evaluate(() => document.getElementById('projTitle').value === 'Datasets'));
    const exportText = JSON.stringify((await readStore())[sampleFile]);
    await f.locator('#importBtn').click({ force: true });
    await f.locator('#importTa').fill(exportText);
    const expCount = await until(() => f.evaluate(() => document.getElementById('importCount').textContent), 3000);
    check('pasting an exported project counts its rows and categories', expCount === '25 rows · 5 categories', expCount);
    await f.locator('#importConfirm').click({ force: true });
    const expToast = await until(() => f.evaluate(() => !document.getElementById('importModal').classList.contains('open') && document.getElementById('toast').textContent));
    check('the import toast names the categories', /Added 25 rows in 5 categories/.test(expToast || ''), expToast);
    let dsFile, ds;
    await until(async () => { const s = await readStore(); dsFile = Object.keys(s).find(k => s[k].name === 'Datasets'); ds = dsFile && s[dsFile]; return ds && ds.rows.length === 25; });
    check('the re-imported rows keep category and source', !!ds && ds.rows.filter(r => r.category === 'Music').length === 6 && ds.rows.filter(r => r.source === 'sample').length === 24 && ds.rows.every(r => r.vector === null), JSON.stringify(ds?.rows.slice(0, 2)));

    await f.locator('#importBtn').click({ force: true });
    await f.locator('#importTa').fill('A line with no category\nAnother uncategorised line');
    await f.locator('#importCategory').fill('Misc');
    await f.locator('#importConfirm').click({ force: true });
    await until(() => f.evaluate(() => !document.getElementById('importModal').classList.contains('open')));
    ds = await until(async () => { const p = (await readStore())[dsFile]; return p.rows.length === 27 ? p : null; });
    check('the dialog\'s category fills rows that have none', !!ds && ds.rows.slice(25).every(r => r.category === 'Misc'), JSON.stringify(ds?.rows.slice(25)));

    await writeFiles({
        '/home/user1/vsimport/reviews.jsonl': '{"review":"Loved every minute","sentiment":"positive"}\n{"review":"Fell asleep halfway","sentiment":"negative"}',
        '/home/user1/vsimport/news.tsv': 'text\tlabel\nMarkets rallied today\tBusiness\nThe team won the cup\tSports',
    });
    await f.locator('#importBtn').click({ force: true });
    const catCleared = await f.evaluate(() => document.getElementById('importCategory').value);
    await f.locator('.import-tab[data-itab="vfs"]').click({ force: true });
    await f.locator('#vfsPathInput').fill('/home/user1/vsimport');
    await f.locator('#vfsBrowseBtn').click({ force: true });
    await until(() => f.evaluate(() => [...document.querySelectorAll('#vfsFileList .fi-name')].map(e => e.textContent).includes('reviews.jsonl')));
    await f.locator('#vfsFileList .vfs-file-item', { hasText: 'reviews.jsonl' }).click({ force: true });
    await f.locator('#vfsFileList .vfs-file-item', { hasText: 'news.tsv' }).click({ force: true });
    await f.locator('#importConfirm').click({ force: true });
    await until(() => f.evaluate(() => !document.getElementById('importModal').classList.contains('open')));
    ds = await until(async () => { const p = (await readStore())[dsFile]; return p.rows.length === 31 ? p : null; });
    const fileRows = (ds?.rows.slice(27) || []).map(r => [r.text, r.category, r.source]);
    check('reopening Import clears the category field', catCleared === '', catCleared);
    check('.jsonl and .tsv files keep each row\'s category', eq(fileRows.sort(), [['Fell asleep halfway', 'negative', 'reviews.jsonl'], ['Loved every minute', 'positive', 'reviews.jsonl'], ['Markets rallied today', 'Business', 'news.tsv'], ['The team won the cup', 'Sports', 'news.tsv']]), JSON.stringify(fileRows));
    await setMode('light');
    await sleep(300);
    await page.screenshot({ path: `${OUT}/vector-store-categories-light.png` });
    await setMode('dark');

    // ── Models ─────────────────────────────────────────────────────────────────
    const picker = await f.evaluate(() => ({
        groups: [...document.querySelectorAll('#modelSel optgroup')].map(g => `${g.label}:${g.querySelectorAll('option').length}`),
        n: document.querySelectorAll('#modelSel option').length,
        labels: [...document.querySelectorAll('#modelSel option')].map(o => o.textContent),
        listed: MODELS.length,
    }));
    check('the model picker is grouped, with size and download for each', eq(picker.groups, ['English:12', 'Long texts:2', 'Multilingual:2']) && picker.n === picker.listed && picker.labels.includes('all-MiniLM-L6-v2 · fast · 384d · 23 MB') && picker.labels.every(l => / · \d+d · \d+ MB$/.test(l)), JSON.stringify(picker));
    await f.locator('#newProjBtn').click({ force: true });
    await until(() => f.locator('.overlay select[name="model"]').count());
    const hint0 = await f.evaluate(() => document.querySelector('.overlay .field-hint').textContent);
    await f.locator('.overlay select[name="model"]').selectOption('Xenova/e5-small-v2');
    const hint1 = await f.evaluate(() => document.querySelector('.overlay .field-hint').textContent);
    check('New Project describes the chosen model', /good default/.test(hint0) && /^Microsoft E5, small\..* 34 MB, downloaded/.test(hint1), `${hint0} | ${hint1}`);
    await sleep(200);
    await page.screenshot({ path: `${OUT}/vector-store-models-dark.png` });
    await f.locator('.overlay input[name="name"]').fill('E5 test');
    await f.locator('.overlay button[type="submit"]').click({ force: true });
    await until(() => f.evaluate(() => document.getElementById('projTitle').value === 'E5 test' && document.getElementById('modelSel').value === 'Xenova/e5-small-v2'));
    await f.evaluate(() => { window.__embedLog = []; });
    await f.locator('#addRowBtn').click({ force: true });
    for (const text of ['Comets have icy tails', 'Sourdough needs a starter', 'Chess openings have names']) {
        await f.locator('#newRowText').fill(text);
        await f.locator('#newRowText').press('Meta+Enter');
        await sleep(120);
    }
    await f.locator('#cancelRowBtn').click({ force: true });
    await f.locator('#embedAllBtn').click({ force: true });
    await until(() => f.evaluate(() => document.querySelector('#embedAllBtn .lbl').textContent === 'Embedded'));
    await f.locator('.tab[data-tab="query"]').click({ force: true });
    await f.locator('#qInput').fill('icy comets');
    await f.locator('#qInput').press('Enter');
    await until(() => f.evaluate(() => document.querySelectorAll('.q-result').length));
    const e5 = await f.evaluate(() => window.__embedLog.map(c => ({ name: c.name, texts: c.texts, pooling: c.pooling })));
    const e5Docs = e5.filter(c => c.texts.some(t => /^passage: /.test(t))).flatMap(c => c.texts);
    const e5Query = e5.flatMap(c => c.texts).filter(t => /^query: /.test(t));
    check('E5 rows get "passage: " and searches "query: "', eq(e5Docs, ['passage: Comets have icy tails', 'passage: Sourdough needs a starter', 'passage: Chess openings have names']) && eq(e5Query, ['query: icy comets']) && e5.every(c => c.pooling === 'mean'), JSON.stringify(e5));
    const stored = await until(async () => { const s = await readStore(); return Object.values(s).find(p => p.name === 'E5 test'); });
    check('the stored row text has no prefix', !!stored && stored.rows.every(r => !/^passage: /.test(r.text) && r.vector?.length === 384), JSON.stringify(stored?.rows.map(r => r.text)));
    await f.locator('.tab[data-tab="data"]').click({ force: true });
    await f.locator('#modelSel').selectOption('Snowflake/snowflake-arctic-embed-xs');
    await until(() => f.locator('.overlay .btn.danger').count(), 3000);
    await f.locator('.overlay .btn.danger').click({ force: true });
    await until(() => f.evaluate(() => /Embed 3/.test(document.querySelector('#embedAllBtn .lbl').textContent)));
    await f.evaluate(() => { window.__embedLog = []; });
    await f.locator('#embedAllBtn').click({ force: true });
    await until(() => f.evaluate(() => document.querySelector('#embedAllBtn .lbl').textContent === 'Embedded'));
    await f.locator('.tab[data-tab="query"]').click({ force: true });
    await f.locator('#qInput').fill('bread');
    await f.locator('#qInput').press('Enter');
    await until(() => f.evaluate(() => window.__embedLog.some(c => c.texts.some(t => /bread$/.test(t)))));
    const arctic = await f.evaluate(() => window.__embedLog.map(c => ({ texts: c.texts, pooling: c.pooling })));
    check('Arctic uses CLS pooling, plain rows and a search prompt', arctic.length === 2 && arctic.every(c => c.pooling === 'cls') && eq(arctic[0].texts, ['Comets have icy tails', 'Sourdough needs a starter', 'Chess openings have names']) && arctic[1].texts[0] === 'Represent this sentence for searching relevant passages: bread', JSON.stringify(arctic));
    const tip = await f.evaluate(() => document.querySelector('.model-pick').title);
    check('the header picker explains the model on hover', /Snowflake Arctic: tiny but strong at search\. 23 MB/.test(tip), tip);
    await f.locator('.tab[data-tab="data"]').click({ force: true });

    const pwned = await page.evaluate(() => Object.keys(window).filter(k => k.startsWith('__pwned')));
    check('no markup ran', pwned.length === 0, pwned.join());
    check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
    failed++;
    console.log('FAIL  test aborted —', e.message);
} finally {
    await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
