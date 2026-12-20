// Debug: records every terminal write and the buffer around `python` starting in the Terminal.
// Usage: node testing/scripts/debug/debug-terminal-python-rows.mjs [baseUrl]
// Note: the write hook below is an own property, so python.run takes the output as redirected
// (no loading line, no bracketed paste). It found the info.run banner redrawing after the prompt.
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://localhost:8090';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 60000 });
await page.evaluate(() => window.platform.host.callCommand('ui.terminal'));
let term = null;
for (let i = 0; i < 50 && !term; i++) {
  for (const frame of page.frames()) {
    if (await frame.locator('#tab-bar').count().catch(() => 0)) { term = frame; break; }
  }
  if (!term) await page.waitForTimeout(200);
}
await term.waitForFunction(() => {
  const s = window.__terminalApp && window.__terminalApp.sessions[0];
  if (!s || s.busy) return false;
  const buf = s.terminal.buffer.active;
  return buf.getLine(buf.baseY + buf.cursorY).translateToString(true).trim().endsWith('$');
}, null, { timeout: 20000 });
await page.waitForTimeout(300);
await term.locator('.terminal-pane').first().click({ force: true });

const state = () => term.evaluate(() => {
  const s = window.__terminalApp.sessions[0];
  const buf = s.terminal.buffer.active;
  const out = [];
  for (let i = 0; i < buf.length; i++) out.push(`${i}${buf.getLine(i).isWrapped ? 'w' : ' '}|${buf.getLine(i).translateToString(true)}`);
  return { out, baseY: buf.baseY, cursorY: buf.cursorY, rows: s.terminal.rows, cols: s.terminal.cols };
});

await term.evaluate(() => {
  const t = window.__terminalApp.sessions[0].terminal;
  window.__writes = [];
  const orig = t.write.bind(t);
  t.write = (d, cb) => { window.__writes.push(typeof d === 'string' ? d : '[bytes]'); return orig(d, cb); };
  t.onResize(({ cols, rows }) => window.__writes.push(`[resize ${cols}x${rows}]`));
});
const before = await state();
console.log('BEFORE', before.rows, before.cols, before.baseY, before.cursorY);
console.log(before.out.slice(-8).join('\n'));
await page.keyboard.type('python', { delay: 10 });
await page.keyboard.press('Enter');
await term.waitForFunction(() => {
  const buf = window.__terminalApp.sessions[0].terminal.buffer.active;
  return buf.getLine(buf.baseY + buf.cursorY).translateToString(true).startsWith('>>>');
}, null, { timeout: 120000 });
await page.waitForTimeout(500);
const after = await state();
console.log('AFTER', after.rows, after.cols, after.baseY, after.cursorY);
console.log(after.out.slice(-14).join('\n'));
console.log('WRITES', JSON.stringify(await term.evaluate(() => window.__writes), null, 1));
await browser.close();
