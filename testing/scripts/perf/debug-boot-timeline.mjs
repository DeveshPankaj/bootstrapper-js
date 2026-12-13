// Where boot time goes: navigation timing, the kernel's boot log, every bundle /
// script / meta.json request (start, end, size) and when the desktop appeared,
// for a first and a repeat visit.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/perf/debug-boot-timeline.mjs [--cpu 4]
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const cpuIdx = process.argv.indexOf('--cpu');
const cpu = cpuIdx > 0 ? Number(process.argv[cpuIdx + 1]) : 1;

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
if (cpu > 1) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
}

// Marks from inside the page: when the layout root, the first desktop icon and the dock appear.
await page.addInitScript(() => {
    const marks = {};
    window.__wosMarks = marks;
    const check = () => {
        const now = performance.now();
        if (!marks.layout && document.querySelector('.layout-default')) marks.layout = now;
        if (!marks.icons && document.querySelector('.vfs-desktop-icon')) marks.icons = now;
        if (!marks.dock && document.getElementById('vfs-dock-iframe')) marks.dock = now;
        if (!marks.wallpaper) {
            const el = document.querySelector('.layout-default');
            const bg = el && getComputedStyle(el).backgroundImage;
            if (bg && bg !== 'none') marks.wallpaper = now;
        }
        if (!(marks.layout && marks.icons && marks.dock)) requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
    document.addEventListener('DOMContentLoaded', () => { marks.dcl = performance.now(); });
    window.addEventListener('load', () => { marks.load = performance.now(); });
});

async function visit(reload) {
    if (reload) await page.reload({ waitUntil: 'commit' }); else await page.goto(BASE, { waitUntil: 'commit' });
    await page.waitForSelector('.vfs-desktop-icon', { timeout: 120000 });
    await page.waitForTimeout(4000);
    return page.evaluate(() => {
        const r = (n) => Math.round(n);
        const res = performance.getEntriesByType('resource')
            .filter(e => /\.bundle\.js|meta\.json|\.css|font|googleapis|gstatic|index\.html|\/ipc\.js/.test(e.name))
            .map(e => ({ name: e.name.replace(location.origin, '').slice(0, 70), start: r(e.startTime), end: r(e.responseEnd), kb: Math.round((e.transferSize || 0) / 1024), decodedKb: Math.round((e.decodedBodySize || 0) / 1024) }))
            .sort((a, b) => a.start - b.start);
        const spans = performance.getEntriesByType('measure').filter(m => m.name.startsWith('wos:'))
            .map(m => ({ name: m.name, start: r(m.startTime), ms: r(m.duration) })).sort((a, b) => a.start - b.start);
        return { marks: Object.fromEntries(Object.entries(window.__wosMarks || {}).map(([k, v]) => [k, r(v)])), bootLog: window.__bootLog || [], res, spans };
    });
}

for (const [label, reload] of [['first', false], ['repeat', true], ['repeat2', true]]) {
    const out = await visit(reload);
    console.log(`\n=== ${label} (cpu x${cpu})`);
    console.log('marks', JSON.stringify(out.marks));
    for (const b of out.bootLog) console.log(`  boot: ${String(b.durationMs).padStart(6)} ms  ${b.label}${b.error ? '  ERR ' + b.error : ''}`);
    for (const m of out.spans) if (m.ms >= 3 || !/^wos:run/.test(m.name)) console.log(`  span ${String(m.start).padStart(6)} +${String(m.ms).padStart(5)} ms  ${m.name}`);
    for (const e of out.res) console.log(`  ${String(e.start).padStart(6)} → ${String(e.end).padStart(6)}  ${String(e.kb).padStart(6)} KB (${e.decodedKb} KB)  ${e.name}`);
}
await browser.close();
