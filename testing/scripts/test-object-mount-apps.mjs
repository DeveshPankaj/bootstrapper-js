// Object Storage's mount (/mnt/objects) from the apps' side: Files, Notepad, Terminal, Media Player,
// Settings › VFS Snapshot and sandboxed pages. Checks, in a real browser:
//   - Files shows mounted folders as its storage view, and Up from that view goes to /mnt;
//   - opening an object opens its mounted file (no copy in /tmp); a key that can't be a path says so;
//   - storage menus offer Edit / Open in Notepad, and storage drags carry the file's path;
//   - Notepad saves a mounted file back into its bucket, and shows a change made through the API;
//   - Terminal lists, reads and writes mounted files;
//   - Media Player plays a large file from disk without asking, and a large file opened in an app
//     that reads it whole asks first;
//   - VFS Snapshot leaves the mount out;
//   - a sandboxed page opened from a bucket reads its own folder, but never a whole bucket.
// Usage: BASE_URL=http://localhost:8093 node testing/scripts/test-object-mount-apps.mjs
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8093').replace(/\/$/, '');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

// confirm / alert: answered from a queue, in order; anything unexpected is dismissed and recorded.
const answers = [];
const dialogs = [];
page.on('dialog', async (d) => {
  const next = answers.shift();
  dialogs.push({ type: d.type(), message: d.message() });
  if (next) await d.accept(); else await d.dismiss();
});

const installHelpers = () => {
  const fs = window.platform.host.getFS();
  const s = window.platform.host.getObjectStorage();
  const text = async (b, k) => (await s.getObject(b, k)).body.text();
  const read = (p) => { try { return fs.statSync(p).isDirectory() ? 'dir' : fs.readFileSync(p, 'utf8'); } catch (e) { return null; } };
  window.__oma = { fs, s, text, read, settled: () => fs.whenFlushed(10000) };
};

const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(400);
};
const windows = () => page.evaluate(() => [...document.querySelectorAll('.window[data-name]')].map((w) => w.dataset.name));
const frameWhere = (test, timeout = 15000) => until(async () => {
  for (const fr of [...page.frames()].reverse()) if (await fr.evaluate(test).catch(() => false)) return fr;
  return null;
}, timeout);
const filesFrame = () => frameWhere(() => !!document.querySelector('.file-explorer-body'));
const where = (fr) => fr.evaluate(() => {
  const main = document.querySelector('.dir-list > main');
  return main?.dataset.storageUri ?? main?.dataset.dir ?? null;
});
const names = (fr) => fr.evaluate(() => [...document.querySelectorAll('.dir-list .file-item .file-name')].map((e) => e.textContent.trim()));
const waitWhere = (fr, place, items = []) => until(async () => {
  if ((await where(fr)) !== place) return false;
  const have = await names(fr);
  return items.every((n) => have.includes(n));
});
const item = (uri) => `.file-item[data-uri="${uri}"]`;
const dbl = (fr, target) => fr.evaluate((target) => {
  const el = target.startsWith('.') ? document.querySelector(target)
    : [...document.querySelectorAll('.dir-list .file-item')].find((e) => e.querySelector('.file-name')?.textContent.trim() === target);
  el?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  return !!el;
}, target);
const menuFor = async (fr, selector) => {
  await page.evaluate(() => { const m = document.querySelector('.contextmenu'); if (m) m.style.display = 'none'; });
  await fr.evaluate((selector) => {
    const el = document.querySelector(selector);
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 10, clientY: r.top + 10 }));
  }, selector);
  await sleep(300);
  const entries = await page.evaluate(() => [...document.querySelectorAll('.contextmenu button')].map((b) => b.textContent.trim()));
  await page.evaluate(() => { const m = document.querySelector('.contextmenu'); if (m) m.style.display = 'none'; });
  return entries;
};

try {
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 90000 });
  await page.waitForFunction(() => !!window.platform?.host?.getCommand('explorer') && !!window.platform.host.getCommand('ui.notepad'), null, { timeout: 60000 });
  await page.evaluate(installHelpers);

  await page.evaluate(async () => {
    const { s } = __oma;
    await s.createBucket('apps');
    await s.putObject('apps', 'notes/hello.txt', 'hello from storage');
    await s.putObject('apps', 'notes/sub/deep.txt', 'deep file content');
    await s.putObject('apps', 'back\\slash.txt', 'a key with no path');
    await s.putObject('apps', 'root-secret.txt', 'at the top of the bucket');
    await s.putObject('apps', 'site/secret.txt', 'beside the page');
    const probe = (paths) => `<!doctype html><title>probe</title><body><script>
      (async () => {
        while (!window.ipc) await new Promise((r) => setTimeout(r, 20));
        const out = {};
        for (const [name, p] of Object.entries(${JSON.stringify(paths)})) {
          try { out[name] = await ipc.fs.readText(p); } catch (e) { out[name] = 'refused'; }
        }
        document.body.dataset.result = JSON.stringify(out);
      })();
    <\/script></body>`;
    await s.putObject('apps', 'site/page.html', probe({ self: '/mnt/objects/apps/site/page.html', sibling: '/mnt/objects/apps/site/secret.txt', top: '/mnt/objects/apps/root-secret.txt' }));
    await s.putObject('apps', 'top-page.html', probe({ self: '/mnt/objects/apps/top-page.html', top: '/mnt/objects/apps/root-secret.txt' }));
  });

  // ── Files: locations ────────────────────────────────────────────────────────────────
  await page.evaluate(() => window.platform.host.openWindow('explorer', '/mnt/objects/apps/notes'));
  let fr = await filesFrame();
  check('Files opened on a mounted folder shows it as its storage location', !!fr && !!(await waitWhere(fr, 'objects://apps/notes/', ['hello.txt', 'sub'])), fr && await where(fr));
  const up = async () => { await fr.evaluate(() => document.querySelector('[aria-label="up"]')?.click()); await sleep(250); };
  await up(); await up();
  const atRoot = await waitWhere(fr, 'objects://', ['apps']);
  await up();
  const atMnt = await waitWhere(fr, '/mnt', ['objects']);
  check('Up from Object Storage goes to /mnt, which lists the mount as "objects"', !!atRoot && !!atMnt, await where(fr));
  await dbl(fr, 'objects');
  check('…and opening "objects" there shows Object Storage again', !!(await waitWhere(fr, 'objects://', ['apps'])), await where(fr));

  // ── Files: menus, drags, a key without a path ───────────────────────────────────────
  await dbl(fr, item('objects://apps/'));
  await waitWhere(fr, 'objects://apps/', ['notes', 'back\\slash.txt']);
  // The key has a backslash, which a CSS string escapes: the selector doubles it.
  const ODD = item('objects://apps/back\\\\slash.txt');
  const oddMenu = await menuFor(fr, ODD);
  const folderMenu = await menuFor(fr, item('objects://apps/notes/'));
  const oddDrag = await fr.evaluate((sel) => {
    const dt = new DataTransfer();
    document.querySelector(sel).dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return { types: [...dt.types], path: dt.getData('application/x-vfs-path') };
  }, ODD);
  check("a key that can't be a path has no Edit and carries no path when dragged", oddMenu.length > 0 && !oddMenu.includes('Edit') && !oddDrag.path && oddDrag.types.includes('application/x-wos-objects'), JSON.stringify({ oddMenu, oddDrag }));
  check('a storage folder offers Open in Notepad', folderMenu.includes('Open in Notepad'), JSON.stringify(folderMenu));
  const before = (await windows()).length;
  await dbl(fr, ODD);
  const cantOpen = await until(() => page.evaluate(() => document.body.innerText.includes("Can't open")), 5000);
  check("…and opening it says it can't be opened, opening nothing", !!cantOpen && (await windows()).length === before);

  await dbl(fr, item('objects://apps/notes/'));
  await waitWhere(fr, 'objects://apps/notes/', ['hello.txt']);
  const fileMenu = await menuFor(fr, item('objects://apps/notes/hello.txt'));
  check('an object with a path offers Edit first', fileMenu[0] === 'Edit' && fileMenu.includes('Open'), JSON.stringify(fileMenu));
  const drag = await fr.evaluate((sel) => {
    const dt = new DataTransfer();
    document.querySelector(sel).dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return { path: dt.getData('application/x-vfs-path'), objects: dt.getData('application/x-wos-objects') };
  }, item('objects://apps/notes/hello.txt'));
  check('a storage drag carries the mounted path beside the object', drag.path === '/mnt/objects/apps/notes/hello.txt' && drag.objects === '["objects://apps/notes/hello.txt"]', JSON.stringify(drag));
  await fr.evaluate(() => document.dispatchEvent(new DragEvent('dragend', { bubbles: true })));

  // ── Opening in place, Notepad ───────────────────────────────────────────────────────
  await dbl(fr, item('objects://apps/notes/hello.txt'));
  const np = await frameWhere(() => !!window.__notepad && window.__notepad.snapshot().active?.endsWith('/hello.txt'), 20000);
  const opened = np && await np.evaluate(() => ({ active: window.__notepad.snapshot().active, text: window.__notepad.view().state.doc.toString() }));
  check('opening an object opens its mounted file, with no copy in /tmp', opened?.active === '/mnt/objects/apps/notes/hello.txt'
    && opened.text === 'hello from storage' && (await page.evaluate(() => __oma.read('/tmp/object-storage'))) === null, JSON.stringify(opened));
  if (np) {
    await np.evaluate(() => { const v = window.__notepad.view(); v.dispatch({ selection: { anchor: 0 } }); v.focus(); });
    await page.keyboard.type('edited: ');
    await page.keyboard.press(`${MOD}+s`);
    await sleep(400);
    const stored = await page.evaluate(async () => { await __oma.settled(); return __oma.text('apps', 'notes/hello.txt'); });
    check('Notepad saves it back into the bucket', stored === 'edited: hello from storage', stored);
    await page.evaluate(() => __oma.s.putObject('apps', 'notes/hello.txt', 'changed through the API'));
    const reloaded = await until(() => np.evaluate(() => window.__notepad.view().state.doc.toString() === 'changed through the API'), 8000);
    check('…and shows a change made through the API', !!reloaded);
  }
  await closeAll();

  // ── Terminal (typed, as a user does: output goes to the session that read the line) ───
  await page.evaluate(() => window.platform.host.callCommand('ui.terminal'));
  const term = await frameWhere(() => !!document.querySelector('#tab-bar') && !!window.__terminalApp?.sessions?.[0], 20000);
  let termOut = null;
  if (term) {
    await term.waitForFunction(() => {
      const t = window.__terminalApp.sessions[0];
      if (!t || t.busy) return false;
      const buf = t.terminal.buffer.active;
      return buf.getLine(buf.baseY + buf.cursorY).translateToString(true).trim().endsWith('$');
    }, null, { timeout: 20000 });
    await sleep(300);
    await term.locator('.terminal-pane').first().click({ force: true });
    const buffer = () => term.evaluate(() => {
      const buf = window.__terminalApp.sessions[0].terminal.buffer.active;
      const out = [];
      for (let i = 0; i < buf.length; i++) out.push(buf.getLine(i).translateToString(true).trim());
      return out;
    });
    // Types a line and returns what it printed: the lines between it and the next prompt.
    const run = async (line) => {
      for (const ch of line) await page.keyboard.type(ch, { delay: 5 });
      await page.keyboard.press('Enter');
      return until(async () => {
        const out = (await buffer()).filter(Boolean);
        let typed = -1;
        out.forEach((l, i) => { if (l.includes(`$ ${line.slice(0, 15)}`)) typed = i; });
        return typed >= 0 && typed < out.length - 1 && out[out.length - 1].endsWith('$') ? out.slice(typed + 1, -1) : null;
      }, 10000);
    };
    termOut = {
      ls: await run('ls /mnt/objects/apps/notes'),
      // cat.run reads $pwd/<argument> even for an absolute path, so this cds first.
      cd: await run('cd /mnt/objects/apps/notes'),
      cat: await run('cat sub/deep.txt'),
      echo: await run('echo written-by-terminal > /mnt/objects/apps/notes/term.txt'),
    };
  }
  const termStored = await page.evaluate(async () => { await __oma.settled(); try { return (await __oma.text('apps', 'notes/term.txt')).trim(); } catch (e) { return e.code; } });
  check('Terminal lists and reads mounted files', !!termOut?.ls?.some((l) => /hello\.txt/.test(l)) && termOut.ls.some((l) => /\bsub\b/.test(l))
    && !!termOut.cat?.includes('deep file content'), JSON.stringify(termOut));
  check('…and writes one into the bucket (> file)', termStored === 'written-by-terminal', termStored);
  await closeAll();

  // ── Large files: Media Player plays from disk, other apps ask ───────────────────────
  const wav = await page.evaluate(async () => {
    const seconds = 1900; // 44.1 kHz, 16-bit stereo: 320 MiB
    const dataBytes = 176400 * seconds;
    const header = new DataView(new ArrayBuffer(44));
    const tag = (at, t) => [...t].forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0)));
    tag(0, 'RIFF'); header.setUint32(4, 36 + dataBytes, true); tag(8, 'WAVE');
    tag(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true); header.setUint16(22, 2, true);
    header.setUint32(24, 44100, true); header.setUint32(28, 176400, true); header.setUint16(32, 4, true); header.setUint16(34, 16, true);
    tag(36, 'data'); header.setUint32(40, dataBytes, true);
    const mb = new Uint8Array(1024 * 1024);
    const parts = [header.buffer];
    for (let left = dataBytes; left > 0; left -= mb.length) parts.push(left >= mb.length ? mb : mb.subarray(0, left));
    await __oma.s.putObject('apps', 'media/long.wav', new Blob(parts));
    await __oma.s.copyObject('apps', 'media/long.wav', 'apps', 'media/long.bin');
    return { size: 44 + dataBytes, seconds };
  });
  await page.evaluate(() => window.platform.host.openWindow('explorer', 'objects://apps/media/'));
  fr = await filesFrame();
  await waitWhere(fr, 'objects://apps/media/', ['long.wav', 'long.bin']);
  const asked = dialogs.length;
  const t0 = Date.now();
  await dbl(fr, item('objects://apps/media/long.wav'));
  const player = await frameWhere(() => location.pathname.endsWith('/audio-player/player.html') && document.getElementById('playerVideo')?.duration > 0, 20000);
  const played = player && await player.evaluate(() => { const v = document.getElementById('playerVideo'); return { duration: Math.round(v.duration), src: v.src.slice(0, 5) }; });
  check(`Media Player plays a ${Math.round(wav.size / 1048576)} MB file from disk, without asking`, played?.src === 'blob:' && Math.abs(played.duration - wav.seconds) <= 1
    && dialogs.length === asked && Date.now() - t0 < 10000, JSON.stringify({ played, dialogs: dialogs.slice(asked), ms: Date.now() - t0 }));
  await closeAll();
  await page.evaluate(() => window.platform.host.openWindow('explorer', 'objects://apps/media/'));
  fr = await filesFrame();
  await waitWhere(fr, 'objects://apps/media/', ['long.bin']);
  const windowsBefore = (await windows()).length;
  await dbl(fr, item('objects://apps/media/long.bin')); // dismissed: nothing opens
  const question = await until(async () => dialogs.slice(asked).find((d) => d.type === 'confirm'), 8000);
  await sleep(500);
  check('a large file opened in an app that reads it whole asks first (and Cancel opens nothing)', !!question && /reads all of it into memory/.test(question.message)
    && (await windows()).length === windowsBefore, JSON.stringify(dialogs.slice(asked)));
  await closeAll();

  // ── A sandboxed page opened from a bucket ───────────────────────────────────────────
  const probeResult = async (uri) => {
    await page.evaluate((u) => window.platform.host.openWindow('explorer', u.slice(0, u.lastIndexOf('/') + 1)), uri);
    const f = await filesFrame();
    await until(() => f.evaluate((sel) => !!document.querySelector(sel), item(uri)));
    await dbl(f, item(uri));
    const probe = await frameWhere(() => !!document.body?.dataset?.result, 15000);
    const result = probe && JSON.parse(await probe.evaluate(() => document.body.dataset.result));
    await closeAll();
    return result;
  };
  const inFolder = await probeResult('objects://apps/site/page.html');
  check('a sandboxed page in a bucket folder reads its own folder, not the bucket', inFolder?.self?.includes('probe') && inFolder.sibling === 'beside the page' && inFolder.top === 'refused', JSON.stringify(inFolder));
  const atTop = await probeResult('objects://apps/top-page.html');
  check('…and one at the top of a bucket reads only itself', atTop?.self?.includes('probe') && atTop.top === 'refused', JSON.stringify(atTop));

  // ── VFS Snapshot ────────────────────────────────────────────────────────────────────
  await page.evaluate(() => window.platform.host.openWindow('ui.settings'));
  const settings = await frameWhere(() => document.querySelectorAll('.settings-nav-item').length > 3, 20000);
  await sleep(1500);
  await settings.locator('.settings-nav-item').filter({ has: settings.locator('span:last-child', { hasText: /^VFS Snapshot$/ }) }).first().click({ force: true });
  await settings.locator('.settings-content button', { hasText: /^Export$/ }).waitFor({ timeout: 10000 });
  answers.push(true);
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    settings.locator('.settings-content button', { hasText: /^Export$/ }).click({ force: true }),
  ]);
  const snapshot = JSON.parse(readFileSync(await download.path(), 'utf8'));
  const paths = snapshot.map((e) => e.path);
  check('VFS Snapshot leaves Object Storage out', paths.length > 50 && paths.includes('/home/user1/initd.run') && !paths.some((p) => p.startsWith('/mnt/objects')),
    `${paths.length} files, ${paths.filter((p) => p.startsWith('/mnt/objects')).length} in the mount`);
  await closeAll();

  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL  test crashed:', e.stack || e);
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
