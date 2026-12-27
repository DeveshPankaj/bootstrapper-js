// Runs a few Terminal command lines on files in Object Storage's mount and prints what the
// terminal shows after each (and any errors). For debugging test-object-mount-apps.mjs.
// Usage: node testing/scripts/debug-terminal-mount.mjs [port]
import { chromium } from 'playwright';

const BASE = `http://localhost:${process.argv[2] || 8093}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`console.${m.type()}:`, m.text().slice(0, 300)); });
try {
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 90000 });
  await page.evaluate(async () => {
    const s = window.platform.host.getObjectStorage();
    await s.createBucket('dbg');
    await s.putObject('dbg', 'notes/hello.txt', 'hello');
  });
  await page.evaluate(() => window.platform.host.callCommand('ui.terminal'));
  let term = null;
  for (let i = 0; i < 100 && !term; i++) {
    await page.waitForTimeout(200);
    for (const f of page.frames()) if (await f.evaluate(() => !!window.__terminalApp?.sessions?.[0]?.terminal?.element).catch(() => false)) term = f;
  }
  const lines = [
    'echo plain-echo',
    'ls /home/user1',
    'ls /mnt/objects/dbg/notes',
    'cat /mnt/objects/dbg/notes/hello.txt',
    'echo into-file > /mnt/objects/dbg/notes/t.txt',
  ];
  for (const line of lines) {
    const out = await term.evaluate(async (line) => {
      const session = window.__terminalApp.sessions[0];
      for (let i = 0; i < 100 && session.busy; i++) await new Promise((r) => setTimeout(r, 100));
      const dump = () => {
        const buf = session.terminal.buffer.active;
        const out = [];
        for (let i = 0; i < buf.length; i++) out.push(buf.getLine(i)?.translateToString(true) ?? '');
        return out;
      };
      const before = dump().length;
      let error = null;
      const via = typeof session.runWithRedirects === 'function' ? 'runWithRedirects' : 'processCommand';
      try { await session[via](line); } catch (e) { error = String(e && e.message || e); }
      await new Promise((r) => setTimeout(r, 300));
      const after = dump();
      return { via, error, busy: session.busy, tail: after.slice(Math.max(0, before - 2)).filter((l) => l.trim()).slice(-6) };
    }, line);
    console.log(line, '→', JSON.stringify(out));
  }
  console.log('t.txt:', await page.evaluate(() => { try { return window.platform.host.getFS().readFileSync('/mnt/objects/dbg/notes/t.txt', 'utf8'); } catch (e) { return e.code; } }));
} finally {
  await browser.close();
}
