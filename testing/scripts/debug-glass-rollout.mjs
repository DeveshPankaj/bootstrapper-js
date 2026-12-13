// Screenshots of the rest of the glass rollout in dark and light mode, to
// testing/screenshots/glass-ui/: Notepad, Markdown, Image Viewer, Audio Player,
// App Drawer, Spotlight, the desktop context menu, a toast, widgets and the dock.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-glass-rollout.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message.slice(0, 200)));
await page.goto(BASE);
await until(() => page.evaluate(() => document.querySelectorAll('.vfs-desktop-icon').length > 0), 60000);
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
await page.evaluate(async () => {
    const fs = window.fs;
    fs.writeFileSync('/home/user1/sample.js', [
        '// Glass editor sample',
        'import { useState } from "react";',
        '',
        'export function Counter({ start = 0 }) {',
        '  const [count, setCount] = useState(start); // state',
        '  const label = `Clicked ${count} times`;',
        '  return <button onClick={() => setCount(count + 1)}>{label}</button>;',
        '}',
    ].join('\n'));
    fs.writeFileSync('/home/user1/sample.md', '# Glass notes\n\nA **markdown** page with `inline code` and a [link](https://example.com).\n\n## A list\n\n- one\n- two\n\n> A quote on glass.\n\n```\nconst x = 1;\n```\n');
    const png = await (await fetch('/public/wp-12.webp')).arrayBuffer();
    fs.writeFileSync('/home/user1/sample.webp', window.Buffer.from(png));
});

const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach(w => w.remove()));
const shot = async (name) => { await sleep(900); await page.screenshot({ path: `${OUT}/${name}.png` }); };

for (const mode of ['dark', 'light']) {
    await page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), mode);
    await closeAll();
    await page.evaluate(() => window.platform.host.openWindow('ui.notepad', '/home/user1/sample.js'));
    await shot(`notepad-${mode}`);
    await closeAll();
    await page.evaluate(() => window.platform.host.openWindow('ui.markdown', '/home/user1/sample.md'));
    await shot(`markdown-${mode}`);
    await closeAll();
    await page.evaluate(() => window.platform.host.openWindow('ui.imageviewer', '/home/user1/sample.webp'));
    await shot(`image-viewer-${mode}`);
    await closeAll();
    await page.evaluate(() => window.platform.host.openWindow('ui.audioplayer'));
    await shot(`audio-player-${mode}`);
    await closeAll();
    await page.evaluate(() => window.platform.host.callCommand('ui.app-drawer'));
    await shot(`app-drawer-${mode}`);
    await page.keyboard.press('Escape');
    await sleep(300);
    await page.evaluate(() => window.platform.host.callCommand('spotlight'));
    await page.keyboard.type('se');
    await shot(`spotlight-${mode}`);
    await page.keyboard.press('Escape');
    await sleep(300);
    // desktop context menu + a toast + widgets + dock
    const spot = await page.evaluate(() => {
        const el = document.querySelector('.content-area'); const r = el.getBoundingClientRect();
        for (let fy = 0.5; fy > 0.1; fy -= 0.1) for (let fx = 0.7; fx > 0.3; fx -= 0.1) {
            const x = r.left + r.width * fx, y = r.top + r.height * fy, hit = document.elementFromPoint(x, y);
            if (hit && el.contains(hit) && !hit.closest('iframe, .window, .vfs-desktop-icon')) return { x, y };
        }
        return { x: r.width * 0.6, y: r.height * 0.4 };
    });
    await page.evaluate(() => window.platform.host.callCommand('notify', { title: 'Saved', body: 'sample.js was saved to /home/user1', duration: 8000 }));
    await page.mouse.click(spot.x, spot.y, { button: 'right' });
    await shot(`desktop-${mode}`);
    await page.keyboard.press('Escape');
    await page.mouse.click(spot.x - 150, spot.y - 150);
}
console.log('errors:', JSON.stringify(errors));
await browser.close();
