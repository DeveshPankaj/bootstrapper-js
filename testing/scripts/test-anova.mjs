// ANOVA (docs/public/mount/opt/apps/anova, ui.anova), in the OS:
//   - installs from the registry like App Manager (hashes checked) and opens a glass window;
//   - the welcome screen's samples: one-way (PlantGrowth), two-way (ToothGrowth) and repeated
//     measures (RoundingTimes), with R's results in the APA text and the known data SHA-256s;
//   - the controls: design, roles, post hoc, sphericity correction, α; errors shown as text;
//   - files from the vfs through the system file dialog: CSV with hostile names (escaped in the
//     report, which runs no script), XLSX with two sheets (deflated), ODS, Files' Open with;
//   - pasted data; the Data tab with role badges; report fields and the citation;
//   - Save as HTML / Markdown / the analysed data (its SHA-256 is the cited one), ⌘S;
//   - setup and citation remembered per file; light and dark screenshots.
// Screenshots: testing/screenshots/anova/app-*.png
// Usage: BASE_URL=http://localhost:8080 node testing/scripts/test-anova.mjs
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { ensureApp } from './security/lib/harness.mjs';
import { xlsx, ods } from './lib/make-spreadsheet.mjs';
import { chooseInFileDialog, cancelFileDialog, waitForFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || process.env.OS_URL || 'http://localhost:8080').replace(/\/$/, '');
const OUT = 'testing/screenshots/anova';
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
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// PlantGrowth (R datasets), the one-way sample, as rows.
const PLANT = [4.17, 5.58, 5.18, 6.11, 4.50, 4.61, 5.17, 4.53, 5.33, 5.14, 4.81, 4.17, 4.41, 3.59, 5.87, 3.83, 6.03, 4.89, 4.32, 4.69, 6.31, 5.12, 5.54, 5.50, 5.37, 5.29, 4.92, 6.15, 5.80, 5.26];
const plantRows = PLANT.map((w, i) => [w, ['ctrl', 'trt1', 'trt2'][Math.floor(i / 10)]]);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR|Failed to load resource|youtube|ERR_BLOCKED/i.test(m.text())) errors.push(m.text()); });
page.on('dialog', (d) => d.dismiss().catch(() => {}));

await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 120000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 90000);
check('installs from the registry', await ensureApp(page, 'anova', 'ui.anova'));
const meta = await page.evaluate(() => { const c = window.platform.host.getCommand('ui.anova'); return c && { title: c.meta?.title, ext: c.meta?.fileExtensions }; });
check('command meta: title and file types', meta && meta.title === 'ANOVA' && meta.ext.includes('.xlsx'), JSON.stringify(meta));

const vfs = (files) => page.evaluate((list) => {
  const fs = window.platform.host.getFS();
  for (const { path, b64 } of list) {
    let cur = '';
    for (const part of path.split('/').slice(1, -1)) { cur += '/' + part; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
    fs.writeFileSync(path, Buffer.from(b64, 'base64'));
  }
}, files.map(([path, data]) => ({ path, b64: Buffer.from(data).toString('base64') })));
const vfsRead = (p) => page.evaluate((p) => { const fs = window.platform.host.getFS(); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; }, p);

async function openApp(...args) {
  const before = await page.locator('.window[data-name="ui.anova"]').count();
  await page.evaluate((a) => window.platform.host.openWindow('ui.anova', ...a), args);
  await until(async () => (await page.locator('.window[data-name="ui.anova"]').count()) > before, 10000);
  const handle = page.locator('.window[data-name="ui.anova"] iframe').last();
  const frame = await until(async () => { const f = await (await handle.elementHandle()).contentFrame(); return f && (await f.locator('.av-app').count()) ? f : null; }, 15000);
  return { frame, win: page.locator('.window[data-name="ui.anova"]').last() };
}
const closeApp = (win) => win.evaluate((w) => { const b = w.querySelector('.wm-close, [title="close window"]'); if (b) b.click(); else w.remove(); });
const st = (f) => f.evaluate(() => window.__anova.state());
const settled = (f, pred = (s) => s.dataHash && (s.apa || s.error)) => until(async () => { const s = await st(f); return pred(s) ? s : null; }, 15000);
const frameReport = (f) => f.evaluate(() => { const fr = document.querySelector('iframe.av-frame'); return fr ? { srcdoc: fr.srcdoc, sandbox: fr.getAttribute('sandbox'), text: fr.contentDocument?.body?.innerText || '' } : null; });
async function waitFonts(f) {
  await until(() => f.evaluate(async () => { const faces = [...document.fonts].filter((x) => x.family.includes('Material Symbols')); await Promise.all(faces.map((x) => x.load().catch(() => {}))); return faces.length && faces.every((x) => x.status === 'loaded'); }), 20000);
}
const setAppearance = (mode) => page.evaluate((m) => window.platform.host.callCommand('set-appearance-mode', m), mode);

// ── Welcome screen ──
let { frame, win } = await openApp();
check('window opens with the glass material', await win.evaluate((w) => w.classList.contains('material-glass')));
const cards = await frame.locator('.av-sample').evaluateAll((els) => els.map((e) => e.getAttribute('data-sample')));
check('welcome screen offers the three samples', cards.join() === 'plantgrowth,toothgrowth,roundingtimes', cards.join());
await waitFonts(frame);
for (const mode of ['dark', 'light']) {
  await setAppearance(mode);
  await sleep(400);
  check(`welcome follows the ${mode} appearance`, (await frame.evaluate(() => document.documentElement.getAttribute('data-appearance'))) === mode);
  await win.screenshot({ path: `${OUT}/app-welcome-${mode}.png` });
}

// ── One-way sample ──
await frame.locator('[data-sample="plantgrowth"]').click({ force: true });
let s = await settled(frame);
check('PlantGrowth: one-way, long layout, weight by group', s && s.setup.design === 'one-way' && s.setup.dv === 'weight' && s.setup.factor === 'group', JSON.stringify(s && s.setup));
check('PlantGrowth: F(2, 27) = 4.85, p = .016 (R: aov)', s && /F\(2, 27\) = 4\.85, p = \.016/.test(s.apa), s && s.apa);
check('PlantGrowth: data SHA-256', s && s.dataHash === '152cdae1d16a99bb4c12a251d89be3eecd9856a27c857c1fa51848f15064e1ac', s && s.dataHash);
check('status bar shows the short hash', (await frame.locator('.av-status-hash code').textContent()) === s.dataHash.slice(0, 12));
check('summary pill: N = 30', /One-way ANOVA · N = 30/.test(await frame.locator('[data-status="summary"]').textContent()));
let rep = await until(async () => { const r = await frameReport(frame); return r && r.text.length > 500 ? r : null; });
check('report preview: sandboxed without scripts', rep && rep.sandbox === 'allow-same-origin allow-modals' && !/<script/i.test(rep.srcdoc), rep && rep.sandbox);
check('report preview: has a CSP that allows no script', rep && /Content-Security-Policy[^>]*default-src 'none'/.test(rep.srcdoc));
check('report: sections, Tukey, formulas, citation', rep && ['Descriptive statistics', 'Tukey', 'Formulas', 'SHA-256', 'References'].every((t) => rep.text.includes(t)), rep && rep.text.slice(0, 200));
check('report: formulas are MathML', rep && (rep.srcdoc.match(/<math/g) || []).length > 10);
check('report: Tukey trt2 − trt1, p = .012', rep && /trt2[^\n]*trt1|trt1[^\n]*trt2/.test(rep.text) && /\.012/.test(rep.text));
await waitFonts(frame);
for (const mode of ['dark', 'light']) {
  await setAppearance(mode);
  await sleep(500);
  await win.screenshot({ path: `${OUT}/app-oneway-${mode}.png` });
}

// Post hoc and α through the controls.
await frame.locator('select[data-role="posthoc"]').selectOption('bonferroni');
s = await settled(frame, (x) => x.setup && x.setup.posthoc === 'bonferroni' && x.apa);
rep = await until(async () => { const r = await frameReport(frame); return r && /Bonferroni/.test(r.text) ? r : null; });
check('post hoc: Bonferroni appears in the report', !!rep);
await frame.locator('.av-seg[aria-label="Significance level"] button[data-value="0.01"]').click({ force: true });
s = await settled(frame, (x) => x.setup && x.setup.alpha === 0.01 && x.apa);
check('α = .01: the setup follows', !!s);
await frame.locator('.av-seg[aria-label="Significance level"] button[data-value="0.05"]').click({ force: true });

// The same column for two roles is an error shown as text, not a crash.
await frame.locator('select[data-role="factor"]').selectOption('weight').catch(() => {});
await sleep(400);
const hasErr = await frame.locator('[data-status="error"]').count();
s = await st(frame);
check('the same column in two roles: an error in the window', hasErr > 0 || (s.setup.factor !== 'weight'), s.error || '');
await frame.locator('select[data-role="factor"]').selectOption('group');
s = await settled(frame, (x) => x.setup.factor === 'group' && x.apa);
check('choosing the factor again recovers', !!s);

// Data tab with role badges.
await frame.locator('.av-seg[aria-label="View"] button[data-value="data"]').click({ force: true });
const badges = await until(() => frame.locator('.av-grid th .av-role').allTextContents().then((t) => (t.length ? t : null)));
check('Data tab: role badges DV and Factor', badges && badges.includes('DV') && badges.includes('Factor'), badges && badges.join());
check('Data tab: 30 rows', (await frame.locator('.av-grid tbody tr').count()) === 30);
await frame.locator('.av-seg[aria-label="View"] button[data-value="report"]').click({ force: true });

// ── Two-way sample (Samples menu) ──
await frame.locator('[data-action="samples"]').click({ force: true });
await frame.locator('.av-menu [data-action="sample-toothgrowth"], .av-menu-item:has-text("ToothGrowth"), .av-menu-item:has-text("Tooth")').first().click({ force: true });
s = await settled(frame, (x) => x.setup && x.setup.design === 'two-way' && x.apa && x.dataHash);
check('ToothGrowth: two-way from the Samples menu', !!s, s && JSON.stringify(s.setup));
check('ToothGrowth: supp F(1, 54) = 15.57, dose F(2, 54) = 92.00, interaction F(2, 54) = 4.11', s && /F\(1, 54\) = 15\.57/.test(s.apa) && /F\(2, 54\) = 92\.00/.test(s.apa) && /F\(2, 54\) = 4\.11/.test(s.apa), s && s.apa);
check('ToothGrowth: data SHA-256 starts 5b96c211', s && s.dataHash.startsWith('5b96c211'), s && s.dataHash);
await frame.locator('.av-seg[aria-label="Sums of squares"] button[data-value="2"]').click({ force: true });
s = await settled(frame, (x) => x.setup.ssType === 2 && x.apa);
check('Type II on a balanced design gives the same F', s && /F\(1, 54\) = 15\.57/.test(s.apa));
await setAppearance('light');
await sleep(500);
await win.screenshot({ path: `${OUT}/app-twoway-light.png` });

// ── Repeated measures ──
await frame.evaluate(() => window.__anova.openSample('roundingtimes'));
s = await settled(frame, (x) => x.setup && x.setup.design === 'repeated' && x.apa && x.dataHash);
check('RoundingTimes: repeated, wide, three conditions', s && s.setup.layout === 'wide' && s.setup.columns.length === 3, s && JSON.stringify(s.setup));
check('RoundingTimes: Huynh–Feldt F(1.65, 34.58) = 6.29 (Mauchly p = .031)', s && /F\(1\.65, 34\.58\) = 6\.29/.test(s.apa), s && s.apa);
check('RoundingTimes: data SHA-256 starts eafeed8e', s && s.dataHash.startsWith('eafeed8e'));
await frame.locator('select[data-role="correction"]').selectOption('gg');
s = await settled(frame, (x) => x.setup.correction === 'gg' && x.apa);
check('Greenhouse–Geisser chosen: df follow ε = .774', s && /F\(1\.55, 32\.49\) = 6\.29/.test(s.apa), s && s.apa);
await frame.locator('select[data-role="correction"]').selectOption('auto');
const phOpts = await frame.locator('select[data-role="posthoc"] option').evaluateAll((o) => o.map((x) => x.value));
check('repeated measures: post hoc is paired t (Bonferroni / Holm)', phOpts.join() === 'bonferroni,holm,none', phOpts.join());
// Untick a condition: two left still runs.
await frame.locator('[data-role="columns"] input[type="checkbox"]').first().click({ force: true });
s = await settled(frame, (x) => x.setup.columns.length === 2 && x.apa);
check('unticking a condition re-runs with two', s && /F\(1, 21\)/.test(s.apa), s && s.apa);
await frame.locator('[data-role="columns"] input[type="checkbox"]').first().click({ force: true });
s = await settled(frame, (x) => x.setup.columns.length === 3 && x.apa);
await waitFonts(frame);
for (const mode of ['dark', 'light']) {
  await setAppearance(mode);
  await sleep(500);
  await win.screenshot({ path: `${OUT}/app-repeated-${mode}.png` });
}

// ── A CSV from the vfs with hostile names, through the file dialog ──
const evil = '<img src=x onerror=alert(1)>';
const csv = `score,"${evil.replace(/"/g, '""')}"\n` + plantRows.map(([w, g]) => `${w},${g === 'ctrl' ? '<b>ctrl</b>' : g}`).join('\n') + '\n';
await vfs([['/home/user1/Documents/anova-test/evil.csv', csv]]);
await frame.locator('[data-action="open"]').click({ force: true });
check('Open shows the system file dialog', (await waitForFileDialog(page)) === 'open');
await chooseInFileDialog(page, '/home/user1/Documents/anova-test/evil.csv');
s = await settled(frame, (x) => x.source && x.source.name === 'evil.csv' && x.apa && x.dataHash);
check('CSV from the vfs: same F as the sample', s && /F\(2, 27\) = 4\.85/.test(s.apa), s && (s.apa || s.error));
const evilRep = await frame.evaluate(() => window.__anova.report());
check('hostile column and level names are escaped (HTML)', evilRep && !evilRep.html.includes('<img src=x') && !evilRep.html.includes('<b>ctrl</b>') && evilRep.html.includes('&lt;img src=x'));
// Outside code spans, < is written \< (CommonMark); inside one it is literal text.
const mdText = evilRep ? evilRep.markdown.replace(/(`+)[^`][\s\S]*?\1/g, '') : '';
check('hostile names are escaped (Markdown)', evilRep && !/(^|[^\\])<(img|b)\b/.test(mdText) && mdText.includes('\\<img src=x'), (mdText.match(/.{0,30}[^\\]<(img|b)\b.{0,30}/) || [''])[0]);
const evilDom = await frame.evaluate(() => { const d = document.querySelector('iframe.av-frame')?.contentDocument; return d ? { img: d.querySelectorAll('img').length, b: [...d.querySelectorAll('b')].some((x) => x.textContent === 'ctrl') } : null; });
check('nothing from the data became an element in the preview', evilDom && evilDom.img === 0 && !evilDom.b, JSON.stringify(evilDom));
check('the file hash is the file’s bytes', s && s.fileHash === sha(Buffer.from(csv, 'utf8')));

// ── XLSX, two sheets, deflated ──
const book = xlsx([['Notes', [['About'], ['Weights of plants']]], ['Plants', [['weight', 'group'], ...plantRows]]]);
await vfs([['/home/user1/Documents/anova-test/plants.xlsx', book]]);
await frame.evaluate(() => window.__anova.openPath('/home/user1/Documents/anova-test/plants.xlsx'));
s = await settled(frame, (x) => x.source && x.source.name === 'plants.xlsx' && x.apa);
check('XLSX: both sheets are listed', s && s.source.sheets.join() === 'Notes,Plants', s && JSON.stringify(s.source));
check('XLSX: opens on the sheet that can be analysed (Plants)', s && s.columns.join() === 'weight,group' && (await frame.locator('select[data-role="sheet"]').inputValue()) === '1', s && s.columns.join());
check('XLSX: F(2, 27) = 4.85', s && /F\(2, 27\) = 4\.85/.test(s.apa), s && (s.apa || s.error));
check('XLSX: same analysed-data hash as the sample', s && s.dataHash === '152cdae1d16a99bb4c12a251d89be3eecd9856a27c857c1fa51848f15064e1ac', s && s.dataHash);
await frame.locator('select[data-role="sheet"]').selectOption({ label: 'Notes' });
s = await settled(frame, (x) => x.columns.join() === 'About' && x.error);
check('XLSX: the Notes sheet says why it can’t run', s && (await frame.locator('[data-status="error"]').count()) > 0, s && s.error);
await frame.locator('select[data-role="sheet"]').selectOption({ label: 'Plants' });
s = await settled(frame, (x) => x.columns.join() === 'weight,group' && x.apa);
check('XLSX: back on Plants, the analysis is guessed again', s && /F\(2, 27\) = 4\.85/.test(s.apa), s && (s.apa || s.error));

// ── ODS, opened from Files' Open with (a path argument) ──
await vfs([['/home/user1/Documents/anova-test/plants.ods', ods([['weight', 'group'], ...plantRows])]]);
const second = await openApp('/home/user1/Documents/anova-test/plants.ods');
s = await settled(second.frame, (x) => x.source && x.source.name === 'plants.ods' && x.apa);
check('ODS opened with a path: F(2, 27) = 4.85', s && /F\(2, 27\) = 4\.85/.test(s.apa), s && (s.apa || s.error));
check('window title follows the file', /plants\.ods/.test(await second.win.locator('.window-header, .wm-title, [class*="title"]').first().textContent().catch(() => '')));
await closeApp(second.win);

// ── Paste ──
await frame.locator('[data-action="paste"]').click({ force: true });
await frame.locator('textarea[data-role="paste"]').fill('score\tgroup\n' + plantRows.map(([w, g]) => `${w}\t${g}`).join('\n'));
await frame.locator('[data-action="use-paste"]').click({ force: true });
s = await settled(frame, (x) => x.source && x.source.name === 'Pasted data' && x.apa);
check('pasted tab-separated data runs', s && /F\(2, 27\) = 4\.85/.test(s.apa), s && (s.apa || s.error));
check('the paste dialog closes', (await frame.locator('textarea[data-role="paste"]').count()) === 0);

// ── Report fields, citation, saving ──
await frame.evaluate(() => window.__anova.openSample('plantgrowth'));
await settled(frame, (x) => x.source && x.source.name.startsWith('PlantGrowth') && x.apa);
await frame.locator('.av-seg[aria-label="Panel"] button[data-value="report"]').click({ force: true });
await frame.locator('input[data-role="title"]').fill('Fertiliser and plant weight');
await frame.locator('input[data-role="author"]').fill('A. Student');
await frame.locator('input[data-role="datasetAuthor"]').fill('Dobson, A. J.');
rep = await until(async () => { const r = await frameReport(frame); return r && r.text.includes('Fertiliser and plant weight') && r.text.includes('A. Student') ? r : null; });
check('report fields appear in the preview', !!rep);
check('citation names the data author and the SHA-256', rep && /Dobson, A\. J\./.test(rep.text) && rep.text.includes('152cdae1d16a99bb'));
check('Data citation card shows the full hash', (await frame.locator('.av-hash code').textContent()) === '152cdae1d16a99bb4c12a251d89be3eecd9856a27c857c1fa51848f15064e1ac');
await frame.locator('input[data-section="appendix"]').click({ force: true });
rep = await until(async () => { const r = await frameReport(frame); return r && /appendix/i.test(r.text) && r.text.includes('trt2') ? r : null; });
check('appendix section can be turned on', !!rep);
await win.screenshot({ path: `${OUT}/app-report-panel-light.png` });

async function saveVia(action, path) {
  await frame.locator('[data-action="save"]').click({ force: true });
  await frame.locator(`.av-menu [data-action="${action}"]`).click({ force: true });
  await chooseInFileDialog(page, path);
  return until(() => vfsRead(path), 5000);
}
const html = await saveVia('save-html', '/home/user1/Documents/anova-test/report.html');
check('Save › HTML writes the report', html && html.startsWith('<!DOCTYPE html>') && html.includes('Fertiliser and plant weight') && !/<script/i.test(html));
const md = await saveVia('save-md', '/home/user1/Documents/anova-test/report.md');
check('Save › Markdown writes the report, formulas as LaTeX', md && /^# Fertiliser and plant weight/m.test(md) && /\$\$\n.*\\frac/.test(md), md && md.slice(0, 80));
const data = await saveVia('save-data', '/home/user1/Documents/anova-test/analysed.csv');
check('Save › data: its SHA-256 is the cited one', data && sha(Buffer.from(data, 'utf8')) === '152cdae1d16a99bb4c12a251d89be3eecd9856a27c857c1fa51848f15064e1ac', data && sha(Buffer.from(data, 'utf8')));
await frame.locator('input[data-role="title"]').fill('Typed just now');
check('a title typed just before saving is in the saved report', await frame.evaluate(() => window.__anova.report().html.includes('Typed just now')));
await frame.locator('.av-status').click({ force: true });
await page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
check('⌘S opens the save dialog', (await waitForFileDialog(page, 5000)) === 'save');
await cancelFileDialog(page);

// Copy menu: the APA text reaches the clipboard (or the fallback) without an error.
await frame.locator('[data-action="copy"]').click({ force: true });
await frame.locator('.av-menu [data-action="copy-apa"]').click({ force: true });
const toast = await until(async () => { const t = await frame.locator('.av-toast').textContent(); return /Copied/.test(t) ? t : null; }, 5000);
check('Copy › APA confirms', toast && /Copied the APA results/.test(toast), toast || '');

// ── Remembered per file ──
await frame.evaluate(() => window.__anova.openPath('/home/user1/Documents/anova-test/evil.csv'));
await settled(frame, (x) => x.source && x.source.name === 'evil.csv' && x.apa);
await frame.locator('.av-seg[aria-label="Panel"] button[data-value="analysis"]').click({ force: true });
await frame.locator('select[data-role="posthoc"]').selectOption('holm');
await frame.locator('.av-seg[aria-label="Panel"] button[data-value="report"]').click({ force: true });
await frame.locator('input[data-role="datasetTitle"]').fill('Hostile names test');
await sleep(1200);
const remembered = JSON.parse((await vfsRead('/home/user1/.local/share/anova/state.json')) || '{}');
const entry = (remembered.files || []).find((f) => f.key === '/home/user1/Documents/anova-test/evil.csv');
console.log('  (field:', await frame.locator('input[data-role="datasetTitle"]').inputValue(), '· remembered:', JSON.stringify(entry && entry.cite), ')');
await closeApp(win);
await sleep(500);
({ frame, win } = await openApp('/home/user1/Documents/anova-test/evil.csv'));
s = await settled(frame, (x) => x.source && x.source.name === 'evil.csv' && x.apa);
const stateJson = JSON.parse((await vfsRead('/home/user1/.local/share/anova/state.json')) || '{}');
check('state.json remembers the file', Array.isArray(stateJson.files) && stateJson.files.some((f) => f.key === '/home/user1/Documents/anova-test/evil.csv'));
check('reopening restores the post hoc choice', s && s.setup.posthoc === 'holm', s && s.setup.posthoc);
const cite = await frame.evaluate(() => window.__anova.report().citation);
check('reopening restores the citation fields', /Hostile names test/.test(cite), cite);

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
writeFileSync(`${OUT}/test-anova.log`, errors.join('\n'));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
