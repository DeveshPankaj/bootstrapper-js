// XML Viewer (src/apps/xml-parser/, ui.xml-parser):
//   - opens a file passed as its argument: the tree (elements, attributes, text) beside
//     the source, glass, "Well-formed" with the element count;
//   - clicking a tree row selects its source; clicking in the source selects its element;
//   - collapse / expand all, the tree filter;
//   - a broken document lists its problems with line and column, and refuses to Format;
//   - Format and Minify rewrite the text (undoable), Save writes it back;
//   - Open (⌘O) and Save on an untitled document ask the system file dialog;
//   - Files' Open with offers it for .xml files, and .xml opens in it by default;
//   - hostile names and values are text.
// Screenshots: testing/screenshots/glass-ui/xml-viewer-*.png
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-xml-viewer.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { chooseInFileDialog, waitForFileDialog, waitFileDialogClosed } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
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

const DIR = '/home/user1/xv-test';
const GOOD = `${DIR}/books.xml`;
const BAD = `${DIR}/broken.xml`;
const GOOD_XML = '<?xml version="1.0"?>\n<catalog>\n  <book id="1" lang="en"><title>One</title><price>10</price></book>\n  <book id="2"><title>Two &amp; more</title></book>\n  <!-- note -->\n  <hostile name="&lt;img src=x onerror=top.__PWN_XV=1&gt;"/>\n</catalog>\n';
const BAD_XML = '<catalog>\n  <book id="1" id="2">\n    <title>One</title>\n</catalog>\n';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', (d) => d.accept().catch(() => {}));

const xvFrame = async () => {
  for (const fr of [...page.frames()].reverse()) { if (await fr.evaluate(() => !!document.querySelector('.xv')).catch(() => false)) return fr; }
  return null;
};
const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').filter((p) => p.name === 'ui.xml-parser' || p.name === 'explorer').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(400);
};
const open = async (path) => {
  await page.evaluate((p) => window.platform.host.openWindow('ui.xml-parser', p), path);
  return until(xvFrame, 30000);
};
const rows = (f) => f.evaluate(() => [...document.querySelectorAll('.xv-tree .xv-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim()));
const status = (f, k) => f.evaluate((k) => document.querySelector(`[data-status="${k}"]`)?.textContent.trim(), k);
const source = (f) => f.evaluate(() => document.querySelector('.xv-text').value);
const shot = (name) => page.screenshot({ path: `${OUT}/xml-viewer-${name}.png` });

try {
  await page.goto(BASE + '/');
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 90000 });
  await page.waitForFunction(() => !!window.platform?.host?.getCommand('ui.xml-parser'), null, { timeout: 60000 });
  await page.evaluate(({ DIR, files }) => {
    const fs = window.platform.host.getFS();
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR);
    for (const [p, t] of Object.entries(files)) fs.writeFileSync(p, t);
  }, { DIR, files: { [GOOD]: GOOD_XML, [BAD]: BAD_XML } });

  // ── A file ───────────────────────────────────────────────────────────────────
  let f = await open(GOOD);
  check('the viewer opens with the file', !!f && (await source(f)) === GOOD_XML);
  const glass = await page.evaluate(() => !!document.querySelector('.window[data-name="ui.xml-parser"].material-glass'));
  check('glass window', glass);
  let r = await until(async () => { const x = await rows(f); return x.length ? x : null; });
  check('the tree shows the declaration, elements with attributes, text and the comment',
    !!r && r.some((x) => x.startsWith('<?xml')) && r.some((x) => x.includes('<catalog>')) && r.some((x) => x.includes('<book id="1" lang="en">'))
      && r.some((x) => x.includes('<title>Two & more</title>')) && r.some((x) => x.includes('note')), JSON.stringify(r));
  check('status: well-formed, element count', /Well-formed/.test(await status(f, 'problems')) && /7 elements, depth 3/.test(await status(f, 'elements')), `${await status(f, 'problems')} / ${await status(f, 'elements')}`);
  const hostileRow = r?.find((x) => x.includes('<hostile'));
  check('a hostile attribute value is text', !!hostileRow && hostileRow.includes('<img src=x onerror=top.__PWN_XV=1>') && !(await f.evaluate(() => !!document.querySelector('.xv-tree img'))), hostileRow);
  await shot('dark');

  // Tree → source
  await f.locator('.xv-row', { hasText: '<title>One</title>' }).first().click({ force: true });
  const sel = await f.evaluate(() => { const t = document.querySelector('.xv-text'); return t.value.slice(t.selectionStart, t.selectionEnd); });
  check('clicking a row selects its source', sel === '<title>One</title>', JSON.stringify(sel));

  // Source → tree
  const at = GOOD_XML.indexOf('more');
  await f.evaluate((at) => { const t = document.querySelector('.xv-text'); t.focus(); t.setSelectionRange(at, at); t.dispatchEvent(new MouseEvent('click', { bubbles: true })); }, at);
  const picked = await until(() => f.evaluate(() => document.querySelector('.xv-row.selected')?.textContent.trim()));
  check('clicking in the source selects its element', !!picked && picked.includes('Two & more'), picked);
  check('and shows the caret position', /Ln 4, Col/.test(await status(f, 'caret')), await status(f, 'caret'));

  // Collapse / expand / filter
  await f.locator('[data-action="collapse"]').click({ force: true });
  r = await rows(f);
  check('Collapse all leaves the top level', r.length === 2 && r[1].includes('<catalog>'), JSON.stringify(r));
  await f.locator('[data-action="expand"]').click({ force: true });
  r = await rows(f);
  check('Expand all shows every element', r.filter((x) => x.includes('<book')).length === 2 && r.some((x) => x.includes('<price>')), JSON.stringify(r));
  await f.locator('.xv-search input').fill('price');
  r = await rows(f);
  check('the filter keeps matches and their ancestors', r.length === 3 && r[2].includes('<price>10</price>') && await f.locator('.xv-row.match').count() === 1, JSON.stringify(r));
  await f.locator('.xv-search input').fill('');

  // Format, undo, minify, save
  await f.locator('[data-action="minify"]').click({ force: true });
  const mini = await until(async () => { const s = await source(f); return s.includes('\n') ? null : s; });
  check('Minify puts it on one line', !!mini && mini.startsWith('<?xml version="1.0"?><catalog><book id="1" lang="en"><title>One</title>'), mini);
  await f.locator('.xv-text').focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  check('…and undo brings the original back', (await until(async () => ((await source(f)) === GOOD_XML ? true : null), 3000)) === true);
  await f.locator('[data-action="minify"]').click({ force: true });
  await until(async () => ((await source(f)).includes('\n') ? null : true));
  await f.locator('[data-action="format"]').click({ force: true });
  const formatted = await until(async () => { const s = await source(f); return s.includes('\n  <book') ? s : null; });
  check('Format indents one element per line', !!formatted && formatted.includes('  <book id="1" lang="en">\n    <title>One</title>\n    <price>10</price>\n  </book>'), formatted);
  check('the title shows unsaved changes', await page.evaluate(() => /•/.test(document.querySelector('.window[data-name="ui.xml-parser"]').textContent)));
  await f.locator('[data-action="save"]').click({ force: true });
  const saved = await until(() => page.evaluate((p) => window.platform.host.getFS().readFileSync(p, 'utf8'), GOOD).then((t) => (t === formatted ? t : null)));
  check('Save writes the file', !!saved);
  await setModeLight();
  await shot('light');
  await setModeDark();
  await closeAll();

  // ── A broken file ────────────────────────────────────────────────────────────
  f = await open(BAD);
  const problems = await until(() => status(f, 'problems').then((t) => (/problem/.test(t) ? t : null)));
  check('a broken file shows its problem count', problems === 'error2 problems', problems);
  await f.locator('[data-status="problems"]').click({ force: true });
  const list = await f.evaluate(() => [...document.querySelectorAll('.xv-problem')].map((p) => p.textContent.replace(/^error/, '')));
  check('the problems list says what and where', JSON.stringify(list) === JSON.stringify(['<book> is not closedLn 2, Col 3', 'Duplicate attribute idLn 2, Col 16']), JSON.stringify(list));
  await f.locator('.xv-problem').nth(1).click({ force: true });
  const errSel = await until(() => f.evaluate(() => { const t = document.querySelector('.xv-text'); return t.value.slice(t.selectionStart, t.selectionEnd); }), 3000);
  check('clicking a problem selects it in the source', errSel === 'id="2"', JSON.stringify(errSel));
  await f.locator('[data-action="format"]').click({ force: true });
  check('Format refuses a broken document', (await source(f)) === BAD_XML && /Fix the problems first/.test(await status(f, 'note')));
  await shot('problems');
  await closeAll();

  // ── Open and Save As: the system file dialog ────────────────────────────────
  f = await open(undefined);
  await f.locator('.xv-text').focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+o' : 'Control+o');
  const openDlg = await waitForFileDialog(page);
  const openInfo = await page.evaluate(() => ({ title: document.querySelector('.wos-file-dialog h2')?.textContent, types: document.querySelector('.wos-file-dialog .fd-types')?.textContent }));
  check('⌘O asks the system file dialog for an XML file', openDlg === 'open' && openInfo.title === 'Open an XML File' && /^XML files \(\.xml, /.test(openInfo.types), JSON.stringify(openInfo));
  await chooseInFileDialog(page, GOOD);
  f = await until(xvFrame, 5000);
  check('the picked file opens', !!(await until(async () => ((await source(f)) === (await page.evaluate((p) => window.platform.host.getFS().readFileSync(p, 'utf8'), GOOD)) ? true : null), 5000)));
  await closeAll();
  f = await open(undefined);
  await f.locator('.xv-text').fill('<note>new</note>');
  await f.locator('[data-action="save"]').click({ force: true });
  const saveDlg = await waitForFileDialog(page);
  const suggested = await page.locator('.wos-file-dialog .fd-name').inputValue();
  check('Save on an untitled document asks where, in the system file dialog', saveDlg === 'save' && suggested === 'untitled.xml', `${saveDlg} ${suggested}`);
  await page.locator('.wos-file-dialog .fd-filter').fill(DIR);
  await page.locator('.wos-file-dialog .fd-filter').press('Enter');
  await page.locator('.wos-file-dialog .fd-name').fill('made');
  await page.locator('.wos-file-dialog .fd-name').press('Enter');
  await waitFileDialogClosed(page);
  const made = await until(() => page.evaluate((p) => { try { return window.platform.host.getFS().readFileSync(p, 'utf8'); } catch (_) { return null; } }, `${DIR}/made.xml`), 5000);
  check('…and writes it, adding .xml', made === '<note>new</note>', made);
  await closeAll();

  // ── Files: .xml opens in the viewer; Open with lists it ─────────────────────
  check('.xml files open in the viewer by default', await page.evaluate((p) => window.platform.host.getViewerCommand(p), GOOD) === 'ui.xml-parser');
  const handlers = await page.evaluate(() => window.platform.host.getCommandsForExtension('svg').map((c) => c.name));
  check('Open with offers it for .svg too', handlers.includes('ui.xml-parser'), JSON.stringify(handlers));

  check('no page errors', errors.length === 0, errors.join(' | '));
  check('nothing ran from the document', !(await page.evaluate(() => window.__PWN_XV)));
} catch (e) {
  failed++;
  console.log('FAIL  (exception) ' + (e?.stack || e));
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);

async function setModeLight() { await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light')); await sleep(350); }
async function setModeDark() { await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark')); await sleep(350); }
