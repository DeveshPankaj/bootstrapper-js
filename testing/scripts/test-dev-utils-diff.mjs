// Dev Utils' Diff tool (docs/public/mount/opt/apps/dev-utils/main.js + diff.js):
//   - the sample: two changes, the changed words marked, +4 −4; Previous / Next go from change to change;
//   - Unified view; Swap; Ignore whitespace / case; identical texts say so;
//   - Only changes folds long unchanged runs ("N unchanged lines"), which open on a click;
//   - the patch it downloads is a unified diff; Hide Texts gives the result the whole tool;
//   - opened with a file (Files › Compare with… → ui.dev-utils 'diff' path): it reads the file and asks for the
//     other one in the system file dialog; Files' menu offers it;
//   - light and dark screenshots (testing/screenshots/glass-ui/dev-utils-diff-*.png).
// The engine itself is unit-tested in testing/unit/dev-utils-diff.test.ts.
// Usage: BASE_URL=http://localhost:8097 node testing/scripts/test-dev-utils-diff.mjs
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { ensureApp } from './security/lib/harness.mjs';
import { waitForFileDialog, chooseInFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8097').replace(/\/$/, '');
const OUT = 'testing/screenshots/glass-ui';
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) { const v = await fn().catch(() => null); if (v) return v; } return null; };

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
const duFrame = () => until(async () => { for (const fr of page.frames()) if (await fr.locator('.du-root').count().catch(() => 0)) return fr; return null; });
const setEditor = (f, i, v) => f.evaluate(({ i, v }) => { const cm = [...document.querySelectorAll('.du-body:not([hidden]) .CodeMirror')][i].CodeMirror; cm.execCommand('selectAll'); cm.replaceSelection(v); }, { i, v });
const state = (f) => f.evaluate(() => {
  const text = (el) => { const c = el.cloneNode(true); c.querySelectorAll('.ms').forEach((x) => x.remove()); return c.textContent; };
  const body = document.querySelector('.du-body:not([hidden])');
  const q = (s) => [...body.querySelectorAll(s)];
  return {
    stats: body.querySelector('[data-status="diff-stats"]')?.textContent || '',
    same: !!q('.du-badge.ok').find((b) => b.textContent === 'Same'),
    rows: q('.dd-row').map((r) => r.className.replace('dd-row ', '')),
    marks: q('.dd-code mark').map((m) => m.textContent),
    folds: q('.dd-fold').map(text),
    pos: body.querySelector('.dd-pos')?.textContent || '',
    current: body.querySelector('.dd-row.current')?.dataset.row ?? null,
    foot: body.querySelector('.dd-result .du-pane-foot')?.textContent || '',
    empty: body.querySelector('.dd-empty')?.textContent || '',
    files: q('.dd-file').map(text),
    inputs: q('.dd-inputs').length,
  };
});

try {
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
  check('Dev Utils installs (with diff.js)', await ensureApp(page, 'dev-utils', 'ui.dev-utils') && await page.evaluate(() => window.platform.host.getFS().existsSync('/opt/apps/dev-utils/diff.js')));
  await page.evaluate(() => window.platform.host.openWindow('ui.dev-utils'));
  let f = await duFrame();
  await f.locator('.du-nav', { hasText: 'Diff' }).first().click({ force: true });
  await until(() => f.locator('.du-body:not([hidden]) .CodeMirror').count().then((n) => n === 2));
  let s = await state(f);
  check('the Diff tool: two editors and an empty result', s.inputs === 1 && /Compare two texts/.test(s.empty), JSON.stringify(s));

  // ── The sample ──
  await f.locator('.du-body:not([hidden]) .du-btn', { hasText: 'Try a Sample' }).click({ force: true });
  s = await until(async () => { const x = await state(f); return x.stats && x; });
  check('the sample: +4 −4 in two changes', s.stats === '+4−4' && /2 changes · 4 lines added · 4 lines removed/.test(s.foot), JSON.stringify({ stats: s.stats, foot: s.foot }));
  check('…changed lines side by side, the words that changed marked', s.rows.filter((r) => r === 'change').length === 4 && s.marks.some((m) => m.includes('greeting')) && s.marks.some((m) => m.includes('"Margaret"')), JSON.stringify(s.marks));
  await f.locator('[data-action="next-change"]').click({ force: true });
  s = await until(async () => { const x = await state(f); return x.current !== null && x; });
  check('Next change: the first one, "1 of 2"', s.current === '0' && s.pos === '1 of 2', JSON.stringify({ current: s.current, pos: s.pos }));
  await f.locator('[data-action="next-change"]').click({ force: true });
  await f.locator('[data-action="next-change"]').click({ force: true });
  s = await state(f);
  check('…and round the end back to the first', s.pos === '1 of 2', s.pos);
  await f.locator('[data-action="prev-change"]').click({ force: true });
  s = await state(f);
  check('Previous change: round the start to the last', s.pos === '2 of 2', s.pos);
  await page.screenshot({ path: `${OUT}/dev-utils-diff-dark.png` });

  // ── Unified, Swap ──
  await f.locator('.du-body:not([hidden]) .du-seg button', { hasText: 'Unified' }).click({ force: true });
  s = await state(f);
  check('Unified: removed lines, then added ones', s.rows.filter((r) => r.includes('del')).length === 4 && s.rows.filter((r) => r.includes('add')).length === 4 && s.rows.every((r) => r.startsWith('u ')), JSON.stringify(s.rows));
  await f.locator('[data-action="swap"]').click({ force: true });
  const firstDel = await until(() => f.evaluate(() => { const t = document.querySelector('.du-body:not([hidden]) .dd-row.del .dd-code')?.textContent || ''; return /greeting/.test(t) && t; })) || '';
  check('Swap: the sides change places', /greeting = "Hello"/.test(firstDel), firstDel);
  await f.locator('.du-body:not([hidden]) .du-seg button', { hasText: 'Side by Side' }).click({ force: true });

  // ── Ignore whitespace / case, identical ──
  await setEditor(f, 0, 'if (a)  {\n  Return 1;\n}\n');
  await setEditor(f, 1, 'if (a) {\n  return 1;   \n}\n');
  s = await until(async () => { const x = await state(f); return x.stats === '+2−2' && x; });
  check('spaces and case count by default', !!s, JSON.stringify(s && s.stats));
  await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Ignore whitespace' }).click({ force: true });
  s = await until(async () => { const x = await state(f); return x.stats === '+1−1' && x; });
  check('Ignore whitespace: only the case change is left', !!s && s.marks.join() === 'Return,return', JSON.stringify(s && s.marks));
  await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Ignore case' }).click({ force: true });
  s = await until(async () => { const x = await state(f); return x.same && x; });
  check('…and Ignore case: the same, "No differences"', !!s && /No differences/.test(s.empty) && /ignoring whitespace and case/.test(s.foot), JSON.stringify(s && { empty: s.empty, foot: s.foot }));
  await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Ignore whitespace' }).click({ force: true });
  await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Ignore case' }).click({ force: true });

  // ── Folding ──
  const long = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  const changed = [...long]; changed[49] = 'line fifty';
  await setEditor(f, 0, long.join('\n') + '\n');
  await setEditor(f, 1, changed.join('\n') + '\n');
  s = await until(async () => { const x = await state(f); return x.stats === '+1−1' && x; });
  check('Only changes: the unchanged runs fold, 3 lines kept by the change', s && s.folds.join('|') === '46 unchanged lines|47 unchanged lines' && s.rows.length === 7, JSON.stringify(s && { folds: s.folds, rows: s.rows.length }));
  await f.locator('.du-body:not([hidden]) [data-action="unfold"]').first().click({ force: true });
  s = await state(f);
  check('…a fold opens on a click', s.folds.length === 1 && s.rows.length === 53, JSON.stringify({ folds: s.folds, rows: s.rows.length }));
  await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Only changes' }).click({ force: true });
  s = await state(f);
  check('…and Only changes off shows every line', s.folds.length === 0 && s.rows.length === 100, s.rows.length);
  await f.locator('.du-body:not([hidden]) .du-toggle', { hasText: 'Only changes' }).click({ force: true });

  // ── The patch ──
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), f.locator('.du-body:not([hidden]) [title="Download as a .patch"]').click({ force: true })]);
  const patchText = readFileSync(await dl.path(), 'utf8');
  check('Download: a unified diff', patchText === '--- original\n+++ changed\n@@ -47,7 +47,7 @@\n line 47\n line 48\n line 49\n-line 50\n+line fifty\n line 51\n line 52\n line 53\n' && dl.suggestedFilename() === 'changes.patch', JSON.stringify(patchText.slice(0, 200)));

  // ── Hide Texts ──
  await f.locator('[data-action="toggle-inputs"]').click({ force: true });
  s = await state(f);
  const tall = await f.evaluate(() => document.querySelector('.du-body:not([hidden]) .dd-result').offsetHeight);
  check('Hide Texts: the result takes the whole tool', s.inputs === 0 && tall > 500, `${tall}px`);
  await f.locator('[data-action="toggle-inputs"]').click({ force: true });

  // ── Light ──
  await f.locator('.du-body:not([hidden]) .du-btn', { hasText: 'Try a Sample' }).count();
  await setEditor(f, 0, readFileSync(new URL('../../docs/public/mount/opt/apps/dev-utils/diff.js', import.meta.url), 'utf8').split('\n').slice(0, 40).join('\n'));
  await setEditor(f, 1, readFileSync(new URL('../../docs/public/mount/opt/apps/dev-utils/diff.js', import.meta.url), 'utf8').split('\n').slice(0, 40).join('\n').replace(/const /g, 'let ').replace('MAX_TOKENS = 800', 'MAX_TOKENS = 1000'));
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
  await sleep(600);
  await page.screenshot({ path: `${OUT}/dev-utils-diff-light.png` });
  await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

  // ── Opened with a file (Files › Compare with…) ──
  await page.evaluate(() => {
    const fs = window.platform.host.getFS();
    fs.writeFileSync('/home/user1/diff-a.txt', 'one\ntwo\nthree\n');
    fs.writeFileSync('/home/user1/diff-b.txt', 'one\n2\nthree\nfour\n');
  });
  await page.evaluate(() => window.platform.host.openWindow('ui.dev-utils', 'diff', '/home/user1/diff-a.txt'));
  check('opened with a file: it asks for the other one', !!(await waitForFileDialog(page)));
  await chooseInFileDialog(page, '/home/user1/diff-b.txt');
  f = await until(async () => {
    for (const fr of page.frames()) {
      const ok = await fr.evaluate(() => [...document.querySelectorAll('.du-body:not([hidden]) .dd-file')].map((x) => x.title).join() === '/home/user1/diff-a.txt,/home/user1/diff-b.txt').catch(() => false);
      if (ok) return fr;
    }
    return null;
  });
  s = f && (await until(async () => { const x = await state(f); return x.stats === '+2−1' && x; }) || await state(f));
  check('…and compares the two files', !!s && s.stats === '+2−1' && s.files.join() === 'diff-a.txt,diff-b.txt', JSON.stringify(s));
  const menuOffers = await page.evaluate(() => !!window.platform.host.getCommand('ui.dev-utils'));
  check('Files offers Compare with… (Dev Utils is installed)', menuOffers);

  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL  ${String(e.message || e).split('\n')[0]}`);
  await page.screenshot({ path: `${OUT}/dev-utils-diff-failed.png` }).catch(() => {});
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
