// Times a write → fs.whenFlushed() → reload → desktop + spinner cycle, step by step
// (used while writing test-dock-settings.mjs, whose reloads stalled).
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-reload-after-write.mjs [--drop-marker] [--observer]
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`${String(Date.now() - t0).padStart(6)} ms`, ...a);
const until = async (fn, timeout) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const state = (page) => page.evaluate(() => ({
    icons: document.querySelectorAll('.vfs-desktop-icon').length,
    spinner: document.getElementById('wos-background-spinner')?.className ?? 'none',
    title: document.getElementById('wos-background-spinner')?.title ?? '',
})).catch(e => ({ error: e.message.slice(0, 80) }));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
if (process.argv.includes('--observer')) {
    // The same boot observer test-dock-settings.mjs installs.
    await context.addInitScript(() => {
        if (window !== window.top) return;
        const seen = {};
        window.__bootSeen = seen;
        new MutationObserver(() => {
            if (!seen.icons && document.querySelector('.vfs-desktop-icon')) seen.icons = performance.now();
            if (!seen.desktop && document.documentElement.hasAttribute('data-wos-desktop')) seen.desktop = performance.now();
        }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-wos-desktop'] });
    });
}
const page = await context.newPage();
page.on('console', m => { if (/error|warn/i.test(m.type())) log('console', m.type(), m.text().slice(0, 160)); });
page.on('pageerror', e => log('pageerror', e.message.slice(0, 160)));
await page.goto(BASE);
log('icons', await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000));
log('spinner idle', await until(() => page.evaluate(() => !document.getElementById('wos-background-spinner')?.classList.contains('active')), 60000), JSON.stringify(await state(page)));
const dropMarker = process.argv.includes('--drop-marker');
await page.evaluate((dropMarker) => {
    window.fs.writeFileSync('/etc/systemd/enabled.json', JSON.stringify(['cron.service', 'widgets.service', 'shell.service', 'heartbeat.service']));
    if (dropMarker) window.fs.unlinkSync('/etc/systemd/.defaults-applied.json');
}, dropMarker);
log('written');
log('flushed', await page.evaluate(() => window.fs.whenFlushed ? window.fs.whenFlushed(20000) : 'no whenFlushed'));
await page.reload();
log('reloaded');
for (let i = 0; i < 40; i++) {
    const s = await state(page);
    log(JSON.stringify(s));
    if (s.icons && !/active/.test(s.spinner)) break;
    await sleep(1000);
}
log('enabled.json', await page.evaluate(() => window.fs.readFileSync('/etc/systemd/enabled.json', 'utf8')).catch(e => e.message));
await browser.close();
