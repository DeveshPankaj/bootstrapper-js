// The portfolio page (/home/user1/index.html), opened by its profile link:
//   - a glass window titled from the page, maximized by the link;
//   - the page follows the light/dark mode (transparent background, readable text);
//   - its nav toggle picks the page's own theme, kept across OS mode changes;
//   - no tall empty hero, every section visible without scrolling into it first;
//   - skills: Elixir, Phoenix, Incus next to LXC, no "LLMs" tag;
//   - links work: an external one opens a new tab, a nav link scrolls the page.
// Screenshots: testing/screenshots/glass-ui/portfolio-{dark,light}.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-portfolio.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const lum = (css) => { const c = String(css).match(/[\d.]+/g).map(Number); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await context.route('https://github.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>GitHub</title>ok' }));
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));
const setMode = async (m) => { await page.evaluate((x) => window.platform.host.callCommand('set-appearance-mode', x), m); await sleep(400); };

try {
    const link = `${BASE}/?redirect_from=linkedin.com&app=ui.iframe&args=${encodeURIComponent(Buffer.from(JSON.stringify(['/home/user1/index.html', 'maximize=true'])).toString('base64'))}`;
    await page.goto(link);
    const frame = await until(async () => {
        for (const f of page.frames()) if (await f.locator('#typewriter').count().catch(() => 0)) return f;
        return null;
    }, 60000);
    if (!frame) throw new Error('the portfolio did not open');
    await sleep(1200);

    const win = await page.evaluate(() => {
        const w = document.querySelector('.window[data-name="ui.sandboxed-app"]');
        return w && { glass: w.classList.contains('material-glass'), title: w.querySelector('.window-header')?.innerText || '', fullscreen: w.getAttribute('data-fullscreen') };
    });
    check('a glass window titled from the page, maximized', !!win && win.glass && win.title.includes('Pankaj Devesh') && win.fullscreen === 'true', JSON.stringify(win));

    const skills = await frame.evaluate(() => Object.fromEntries([...document.querySelectorAll('.skill-card')].map(c => [c.querySelector('h4').textContent, [...c.querySelectorAll('.tag')].map(t => t.textContent)])));
    const tags = Object.values(skills).flat();
    const lxc = (skills['Infra & Tools'] || []);
    check('skills: Elixir, Phoenix and Incus (next to LXC), no LLMs tag',
        skills.Languages?.includes('Elixir') && skills.Frameworks?.includes('Phoenix') && lxc.indexOf('Incus') === lxc.indexOf('LXC') + 1 && !tags.includes('LLMs'),
        JSON.stringify(skills));

    const layout = await frame.evaluate(() => ({
        hero: Math.round(document.querySelector('.hero').getBoundingClientRect().height),
        view: innerHeight,
        hidden: [...document.querySelectorAll('section')].filter(s => getComputedStyle(s).opacity !== '1').length,
    }));
    check('no full-screen hero and no hidden sections', layout.hero < layout.view * 0.75 && layout.hidden === 0, JSON.stringify(layout));

    for (const mode of ['dark', 'light']) {
        await setMode(mode);
        const look = await frame.evaluate(() => ({
            attr: document.documentElement.getAttribute('data-appearance'),
            bg: getComputedStyle(document.body).backgroundColor,
            text: getComputedStyle(document.querySelector('.hero h1')).color,
        }));
        const ok = look.attr === mode && look.bg === 'rgba(0, 0, 0, 0)' && (mode === 'dark' ? lum(look.text) > 0.6 : lum(look.text) < 0.35);
        check(`follows ${mode} mode`, ok, JSON.stringify(look));
        await page.screenshot({ path: `${OUT}/portfolio-${mode}.png` });
    }

    // The nav toggle: the page's own theme, kept when the OS mode changes; a pick that
    // differs from the OS mode gets the page's own tint (the window glass keeps the OS one).
    const theme = () => frame.evaluate(() => ({
        os: document.documentElement.getAttribute('data-appearance'),
        theme: document.documentElement.getAttribute('data-theme'),
        bg: getComputedStyle(document.body).backgroundColor,
        text: getComputedStyle(document.querySelector('.hero h1')).color,
    }));
    await frame.click('#theme-toggle');
    await sleep(300);
    const picked = await theme();
    check('the toggle switches the page to dark on a light OS, with its own tint', picked.os === 'light' && picked.theme === 'dark' && lum(picked.text) > 0.6 && picked.bg !== 'rgba(0, 0, 0, 0)', JSON.stringify(picked));
    await page.screenshot({ path: `${OUT}/portfolio-toggled-dark.png` });
    await setMode('dark');
    const kept = await theme();
    check('the pick survives an OS mode change (no tint once they match)', kept.os === 'dark' && kept.theme === 'dark' && kept.bg === 'rgba(0, 0, 0, 0)', JSON.stringify(kept));
    await frame.click('#theme-toggle');
    await sleep(300);
    const back = await theme();
    check('toggling again shows light on the dark OS, readable', back.os === 'dark' && back.theme === 'light' && lum(back.text) < 0.35 && back.bg !== 'rgba(0, 0, 0, 0)', JSON.stringify(back));
    await page.screenshot({ path: `${OUT}/portfolio-toggled-light.png` });

    const [tab] = await Promise.all([
        context.waitForEvent('page', { timeout: 8000 }).catch(() => null),
        frame.click('.hero-links a[href^="https://github.com"]'),
    ]);
    await tab?.waitForLoadState().catch(() => {});
    check('the GitHub link opens in a new tab', (tab?.url() ?? '') === 'https://github.com/DeveshPankaj', tab?.url() || 'no new tab');
    await tab?.close();

    await frame.click('.nav-links a[href="#projects"]');
    await sleep(1000);
    const scrolled = await frame.evaluate(() => ({ y: Math.round(scrollY), top: Math.round(document.getElementById('projects').getBoundingClientRect().top), same: !!document.getElementById('typewriter') }));
    check('a nav link scrolls to its section', scrolled.same && scrolled.y > 200 && Math.abs(scrolled.top) < 80, JSON.stringify(scrolled));

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
    failed++;
    console.log('FAIL  unexpected error —', String(err.message).slice(0, 900));
}

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
