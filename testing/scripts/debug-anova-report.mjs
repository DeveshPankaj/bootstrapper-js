// Builds the ANOVA app's report for each sample data set (or a file) outside the OS, writes the HTML
// and Markdown to testing/screenshots/anova/, and screenshots each HTML report (full page).
//   node testing/scripts/debug-anova-report.mjs [sample-id|file.csv ...] [--no-shots] [--appendix]
// The modules are the shipped ones (docs/public/mount/opt/apps/anova), loaded as execString would.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const APP = path.join(ROOT, 'docs/public/mount/opt/apps/anova');
const OUT = path.join(ROOT, 'testing/screenshots/anova');
fs.mkdirSync(OUT, { recursive: true });

export function loadAnova() {
  const load = (f) => { const m = { exports: {} }; m.exports = m; new Function('module', 'exports', fs.readFileSync(path.join(APP, f), 'utf8'))(m, m); return m; };
  return { S: load('stats.js'), T: load('table.js'), A: load('analysis.js'), Rp: load('report.js'), samples: load('samples.js').SAMPLES };
}

export async function reportFor({ name, bytes, setup, meta = {}, sections = {} }, mods) {
  const { S, T, A, Rp } = mods;
  const sheets = await T.readFile(name, bytes, async (u8) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()));
  const table = T.tableFromRows(sheets[0].rows);
  const s = setup || A.guessSetup(table, T);
  const run = A.runAnalysis(table, s, S, T);
  const csv = T.canonicalCsv(run.dataset.header, run.dataset.rows);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const model = {
    result: run.result, labels: run.labels, options: s,
    meta: { date: '2026-12-27T10:00:00Z', appName: 'ANOVA', appVersion: '1.0.0', platform: 'bootstrapper-js web OS', ...meta },
    dataset: { fileName: name, format: name.split('.').pop().toUpperCase(), bytes: bytes.length, fileSha256: sha(bytes), dataSha256: sha(Buffer.from(csv, 'utf8')), ...run.dataset },
    sections,
  };
  return { model, csv, report: Rp.buildReport(model, S), setup: s, table };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), shots = !args.includes('--no-shots'), appendix = args.includes('--appendix');
  const mods = loadAnova(), picks = args.filter((a) => !a.startsWith('--'));
  const jobs = [];
  for (const smp of mods.samples) if (!picks.length || picks.includes(smp.id)) {
    jobs.push({ id: smp.id, name: smp.file, bytes: Buffer.from(smp.csv, 'utf8'), setup: smp.setup, meta: { datasetAuthor: smp.source.author, datasetYear: smp.source.year, datasetTitle: smp.source.title, datasetSource: smp.source.origin, author: 'A. Student', institution: 'Example University' } });
  }
  for (const p of picks) if (fs.existsSync(p)) jobs.push({ id: path.basename(p).replace(/\W+/g, '-'), name: path.basename(p), bytes: fs.readFileSync(p) });
  const written = [];
  for (const j of jobs) {
    const { report, setup, csv } = await reportFor({ ...j, sections: { appendix } }, mods);
    fs.writeFileSync(path.join(OUT, `${j.id}.html`), report.html);
    fs.writeFileSync(path.join(OUT, `${j.id}.md`), report.markdown);
    fs.writeFileSync(path.join(OUT, `${j.id}.data.csv`), csv);
    console.log(`\n== ${j.id} (${setup.design}, ${setup.layout})\n${report.apa}\n${report.citation}`);
    written.push(j.id);
  }
  if (shots) {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    for (const id of written) {
      await page.goto(`file://${path.join(OUT, `${id}.html`)}`);
      await page.screenshot({ path: path.join(OUT, `${id}.png`), fullPage: true });
      const h = await page.evaluate(() => document.documentElement.scrollHeight);
      console.log(`screenshot ${id}.png (${h}px tall)`);
    }
    await browser.close();
    if (errors.length) { console.log('page errors:', errors); process.exitCode = 1; }
  }
}
