// Real-model check of Vector Store's model list (docs/public/mount/opt/apps/vector-store/main.html).
// Not part of the regression run: it downloads every model (about 1.5 GB the first time; the
// browser profile in the OS temp dir keeps them for the next run).
// For each model in MODELS, in a fresh tab: load it with the page's own Transformers.js and embed
// rows and searches through embedTexts (the model's pooling and prefixes). Checks:
//   - the vectors have the listed size and unit length;
//   - each search's closest row is the expected one (multilingual models also get German and
//     Spanish searches over the English rows).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/check-vector-store-models.mjs [id-regex]
import { chromium } from 'playwright';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const only = process.argv[2] ? new RegExp(process.argv[2], 'i') : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 20000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) { const v = await fn().catch(() => null); if (v) return v; }
    return null;
};

const ROWS = [
    'The Moon orbits Earth about once every 27 days.',
    'Knead the bread dough for ten minutes, then let it rise.',
    'Python lists are ordered and can hold values of any type.',
    'A violin has four strings tuned in fifths.',
    'Regular exercise strengthens the heart and lungs.',
    'The stock market fell sharply after the interest rate rise.',
];
const SEARCHES = [
    ['How long does it take the Moon to go around the Earth?', 0],
    ['how to make bread at home', 1],
    ['which musical instrument has four strings', 3],
    ['why did share prices drop', 5],
];
const MULTILINGUAL = [
    ['Wie lange braucht der Mond für eine Erdumrundung?', 0],
    ['¿Cómo se hace el pan en casa?', 1],
];

const context = await chromium.launchPersistentContext(join(tmpdir(), 'wos-vector-store-models'), { viewport: { width: 1400, height: 900 } });
let failed = 0;
const openApp = async () => {
    const page = await context.newPage();
    await page.goto(BASE);
    await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
    await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
    if (!await ensureApp(page, 'vector-store', 'ui.vector-store')) throw new Error("the Vector Store app didn't install");
    await page.evaluate(() => window.platform.host.openWindow('ui.vector-store'));
    const f = await until(async () => {
        const x = page.frames().filter(fr => fr.url().includes('vector-store/main.html')).pop();
        return x && await x.evaluate(() => typeof embedTexts === 'function') ? x : null;
    });
    if (!f) throw new Error("the Vector Store window didn't open");
    return { page, f };
};

try {
    const probe = await openApp();
    const models = (await probe.f.evaluate(() => MODELS.map(m => ({ id: m.id, dims: m.dims, group: m.group })))).filter(m => !only || only.test(m.id));
    await probe.page.close();
    console.log(`${models.length} model(s)`);
    for (const m of models) {
        const t0 = Date.now();
        // A fresh tab per model: each one's WebAssembly memory goes with its tab.
        const { page, f } = await openApp();
        const searches = m.group === 'Multilingual' ? [...SEARCHES, ...MULTILINGUAL] : SEARCHES;
        const r = await f.evaluate(async ({ id, rows, searches }) => {
            try {
                const docs = await embedTexts(id, rows);
                const qs = await embedTexts(id, searches.map(s => s[0]), 'query');
                const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
                return {
                    dims: [...new Set([...docs, ...qs].map(v => v.length))],
                    norm: Math.max(...[...docs, ...qs].map(v => Math.abs(Math.hypot(...v) - 1))),
                    top: qs.map((q) => { const sc = docs.map(d => dot(q, d)); const best = sc.indexOf(Math.max(...sc)); return { best, score: sc[best] }; }),
                };
            } catch (e) { return { error: String(e && e.message || e) }; }
        }, { id: m.id, rows: ROWS, searches });
        const secs = ((Date.now() - t0) / 1000).toFixed(0);
        if (r.error) { failed++; console.log(`FAIL  ${m.id}  — ${r.error}`); await page.close(); continue; }
        const wrong = r.top.map((t, i) => (t.best === searches[i][1] ? null : `"${searches[i][0]}" → row ${t.best}`)).filter(Boolean);
        const ok = r.dims.length === 1 && r.dims[0] === m.dims && r.norm < 1e-3 && !wrong.length;
        if (!ok) failed++;
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${m.id}  ${r.dims.join('/')}d, ${r.top.filter((t, i) => t.best === searches[i][1]).length}/${searches.length} searches right, ${secs}s${wrong.length ? '  — ' + wrong.join('; ') : ''}${r.dims[0] !== m.dims ? `  — listed as ${m.dims}d` : ''}`);
        await page.close();
    }
} finally {
    await context.close();
}
console.log(failed ? `\n${failed} model(s) failed` : '\nall models passed');
process.exit(failed ? 1 : 0);
