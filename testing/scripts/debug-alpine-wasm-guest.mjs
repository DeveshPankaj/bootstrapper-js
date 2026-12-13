// Alpine WASM: boots the guest Linux and records what it offers (shell, tools, /dev/ttyS1),
// so the app's Bridge panel and About text only describe what works.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/debug-alpine-wasm-guest.mjs
import { chromium } from 'playwright';
import { ensureApp } from './security/lib/harness.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 30000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(300)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
await ensureApp(page, 'alpine-wasm', 'ui.alpine-wasm');
await page.evaluate(() => window.platform.host.openWindow('ui.alpine-wasm'));
const frame = await until(async () => {
  for (const f of page.frames()) if (f.url().includes('alpine-wasm/main.html') && await f.locator('body').count()) return f;
  return null;
}, 20000);
const rows = () => frame.evaluate(() => document.querySelector('.xterm-rows')?.innerText || '');
const t0 = Date.now();
await until(async () => /~%\s*$/.test((await rows()).trimEnd() + ' '), 120000);
console.log('prompt after', ((Date.now() - t0) / 1000).toFixed(1), 's');
await frame.locator('.xterm-helper-textarea').focus();
const run = async (cmd, wait = 2500) => {
  await page.keyboard.type(cmd + '\n', { delay: 5 });
  await sleep(wait);
};
await run('clear');
await run('uname -a; echo SHELL=$0; ls /dev/ttyS*; free -m | head -2');
console.log((await rows()).trim());
await run('clear');
await run('for t in date stty od base64 sed awk node python3 vi wget nc lua; do printf "%s=" $t; which $t || echo -; done');
console.log((await rows()).trim());
await run('clear');
await run('cat /etc/os-release 2>/dev/null | head -3; echo PS1=$PS1; ls /');
console.log((await rows()).trim());
// serial1: guest -> host
await run('clear');
await run('stty -F /dev/ttyS1 raw -echo 2>&1; echo to-host > /dev/ttyS1');
console.log('ipc log after guest->host:', await frame.evaluate(() => document.getElementById('ipc-log').innerText));
// host -> guest
await run('(while IFS= read -r l < /dev/ttyS1; do echo "got:$l"; done) &', 1500);
await frame.evaluate(() => { const i = document.getElementById('ipc-input'); i.disabled = false; document.getElementById('ipc-send').disabled = false; });
await frame.evaluate(() => { const i = document.getElementById('ipc-input'); i.value = 'from-host'; document.getElementById('ipc-send').click(); });
await sleep(2500);
console.log('after host->guest:', (await rows()).trim().split('\n').slice(-4).join(' | '));
await browser.close();
