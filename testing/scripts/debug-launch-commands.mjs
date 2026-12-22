// Lists every registered command that a launcher (Spotlight, App Drawer) offers, with what it
// needs to start: `callable` (calls itself, e.g. an overlay) or a window. Installs every registry
// app first, so the list covers them all.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-launch-commands.mjs
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });

const registry = await page.evaluate(async () => (await (await fetch('/registry.json')).json()).apps);
for (const app of registry) {
    if (!app.commandName || !app.files?.some((f) => f.dest === 'main.js')) continue;
    await ensureApp(page, app.id, app.commandName).catch(() => false);
}
const rows = await page.evaluate(() => {
    const seen = new Set();
    let all = []; window.platform.host.commands$.subscribe((v) => { all = v; }).unsubscribe();
    return all.filter((c) => {
        if (seen.has(c.name)) return false;
        seen.add(c.name);
        return c.meta?.callable !== false;
    }).map((c) => ({
        name: c.name, title: c.meta?.title || '', icon: c.meta?.icon || '',
        callable: c.meta?.callable === true, params: c.exec?.length ?? -1, owner: c.servicePlatformName,
    }));
});
for (const r of rows.sort((a, b) => a.name.localeCompare(b.name))) {
    console.log([r.name.padEnd(34), (r.title || '-').slice(0, 24).padEnd(25), (r.icon || '-').padEnd(16), r.callable ? 'callable' : '        ', String(r.params).padEnd(3), r.owner].join(' '));
}
await browser.close();
