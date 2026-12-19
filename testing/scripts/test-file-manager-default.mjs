// The default file manager (Settings › Managers › File manager):
//   - Files ('explorer', opt/apps/file-explorer/main.js) is the only built-in one; there is
//     no compiled explorer and no kernel fallback, and the old name ui.file-explorer still
//     reaches Files;
//   - an installed app that declares `fileManager: true` is listed in Settings at once;
//   - picking it makes folders open in it (Host.exec / the desktop / openWindow('explorer',
//     folder)), while the Files app icon (explorer, no folder) still opens Files;
//   - when that app goes away, folders open in Files again.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-file-manager-default.mjs
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  return null;
};

const FAKE = '/home/user1/fm-test/fake-fm.js';
const FOLDER = '/home/user1/fm-folder';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => { errors.push(String(e.message).slice(0, 200)); if (process.env.DEBUG_ERRORS) console.log('PAGEERROR', e.stack); });

const windows = () => page.evaluate(() => [...document.querySelectorAll('.window[data-name]')].map((w) => w.dataset.name));
const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(400);
};
const opened = async (name) => until(async () => ((await windows()).includes(name) ? true : null), 10000);
const settingsFrame = async () => {
  for (const fr of page.frames()) { if (await fr.evaluate(() => !!document.querySelector('.settings-page-title') && document.querySelector('.settings-page-title').textContent === 'Managers').catch(() => false)) return fr; }
  return null;
};
const fileManagerOptions = (f) => f.evaluate(() => {
  const heading = [...document.querySelectorAll('.muted-small')].find((p) => p.textContent === 'FILE MANAGER');
  const list = heading?.nextElementSibling?.nextElementSibling;
  return list ? [...list.querySelectorAll('button')].map((b) => ({ label: b.querySelector('div > span')?.textContent, active: b.textContent.includes('check_circle') })) : null;
});

try {
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 90000 });
  await page.waitForFunction(() => !!window.platform?.host?.getCommand('explorer'), null, { timeout: 60000 });

  // ── Files is the one built-in file manager ───────────────────────────────────
  const base = await page.evaluate(() => {
    const h = window.platform.host;
    let all = []; h.commands$.subscribe((c) => { all = c; }).unsubscribe();
    return {
      managers: h.getFileManagers().map((m) => m.name),
      owners: all.filter((c) => c.name === 'explorer').map((c) => c.servicePlatformName),
      compiled: all.some((c) => c.name === 'ui.file-explorer'),
      alias: h.getCommand('ui.file-explorer')?.name,
      folder: h.getViewerCommand('/home/user1'),
    };
  });
  check('Files is the only file manager, registered once, by its main.js', JSON.stringify(base.managers) === '["explorer"]' && JSON.stringify(base.owners) === '["/(sw)/opt/apps/file-explorer/main.js"]', JSON.stringify(base));
  check('there is no compiled explorer; ui.file-explorer still reaches Files', !base.compiled && base.alias === 'explorer', JSON.stringify(base));
  check('folders open in Files', base.folder === 'explorer');

  await page.evaluate(() => window.platform.host.openWindow('ui.settings', '20-managers'));
  let sf = await until(settingsFrame, 30000);
  let opts = sf && await until(() => fileManagerOptions(sf));
  check('Settings › Managers lists Files as the file manager', !!opts && opts.length === 1 && opts[0].label === 'Files' && opts[0].active, JSON.stringify(opts));

  // ── An installed file manager ────────────────────────────────────────────────
  await page.evaluate(({ FAKE, FOLDER }) => {
    const fs = window.platform.host.getFS();
    for (const d of ['/home/user1/fm-test', FOLDER]) if (!fs.existsSync(d)) fs.mkdirSync(d);
    fs.writeFileSync(FAKE, `
      const { remove } = platform.host.registerCommand('zz.fake-fm', (body, props, folder) => {
        const p = body.ownerDocument.createElement('p');
        p.className = 'fake-fm';
        p.textContent = 'Fake Files: ' + (typeof folder === 'string' ? folder : folder && folder.path || '');
        body.appendChild(p);
        props.setWindowView(true);
      }, { title: 'Fake Files', icon: 'folder_special', fileManager: true });
      window.top.__removeFakeFm = remove;
    `);
    window.platform.host.runFile(window.platform, FAKE, [], { confirm: false });
  }, { FAKE, FOLDER });
  opts = await until(async () => { const o = await fileManagerOptions(sf); return o && o.length === 2 ? o : null; });
  check('an installed file manager shows up in Settings at once', !!opts && opts.some((o) => o.label === 'Fake Files' && !o.active), JSON.stringify(opts));
  await sf.locator('button', { hasText: 'Fake Files' }).first().click({ force: true });
  const cfg = await page.evaluate(() => JSON.parse(window.platform.host.getFS().readFileSync('/etc/managers.json', 'utf8')));
  check('picking it saves fileManager in /etc/managers.json', cfg.fileManager === 'zz.fake-fm', JSON.stringify(cfg));
  check('folders now open in it', await page.evaluate((f) => window.platform.host.getViewerCommand(f), FOLDER) === 'zz.fake-fm');
  await closeAll();

  await page.evaluate((f) => window.platform.host.openWindow('explorer', f), FOLDER);
  check("openWindow('explorer', folder) opens the chosen file manager", !!(await opened('zz.fake-fm')) && !(await windows()).includes('explorer'), JSON.stringify(await windows()));
  const shown = await until(async () => { for (const fr of page.frames()) { const t = await fr.evaluate(() => document.querySelector('.fake-fm')?.textContent).catch(() => null); if (t) return t; } return null; });
  check('…with the folder', shown === `Fake Files: ${FOLDER}`, shown);
  await closeAll();

  await page.evaluate(() => window.platform.host.openWindow('explorer'));
  check('the Files app icon (no folder) still opens Files', !!(await opened('explorer')) && !(await windows()).includes('zz.fake-fm'), JSON.stringify(await windows()));
  await closeAll();

  await page.evaluate((f) => window.platform.host.exec(window.platform, f), FOLDER);
  check('opening a folder (Host.exec) uses it', !!(await opened('zz.fake-fm')), JSON.stringify(await windows()));
  await closeAll();

  const icon = page.locator('.vfs-desktop-icon', { hasText: 'fm-folder' }).first();
  if (await until(() => icon.count(), 10000)) {
    await icon.dblclick({ force: true });
    check('a folder on the desktop opens in it', !!(await opened('zz.fake-fm')), JSON.stringify(await windows()));
    await closeAll();
  } else check('the folder shows on the desktop', false);

  // ── It goes away ─────────────────────────────────────────────────────────────
  await page.evaluate(() => window.top.__removeFakeFm());
  check('when it is gone, folders open in Files again', await page.evaluate((f) => window.platform.host.getViewerCommand(f), FOLDER) === 'explorer');
  await page.evaluate((f) => window.platform.host.openWindow('explorer', f), FOLDER);
  check("…and openWindow('explorer', folder) opens Files", !!(await opened('explorer')), JSON.stringify(await windows()));
  await closeAll();
  await page.evaluate(() => window.platform.host.openWindow('ui.settings', '20-managers'));
  sf = await until(settingsFrame, 30000);
  opts = sf && await until(() => fileManagerOptions(sf));
  check('Settings shows Files as the file manager again', !!opts && opts.length === 1 && opts[0].active, JSON.stringify(opts));

  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL  (exception) ' + (e?.stack || e));
  await page.screenshot({ path: new URL('../screenshots/test-file-manager-default-fail.png', import.meta.url).pathname }).catch(() => {});
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
