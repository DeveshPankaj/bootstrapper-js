// Runs the browser regression scripts against one server (usually a static server of the
// production build, like GitHub Pages): every testing/scripts/security/verify-*.mjs, the
// app tests and the boot-loading test. Prints one line per script and the failures' tails.
// Usage: node testing/scripts/perf/run-regressions.mjs [port=8090] [--jobs 3] [filter]
//        (serve docs/ first: node testing/scripts/perf/static-server.mjs 8090)
//        node testing/scripts/perf/run-regressions.mjs --scrub   (cleans an existing results file)
// The results file is committed, so local folders in it are written as <repo>, <tmp> and ~.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RESULTS = join(ROOT, 'testing/scripts/perf/results/regressions.json');

// Each folder as a path and as a file:// URL, longest first: the repo sits inside the home
// folder, and macOS's temp folder is also reached as /private/var/folders/….
const real = p => { try { return realpathSync(p); } catch { return p; } };
const SHARED = new Set(['/', '/tmp', '/var/tmp', '/private/tmp']);
const LOCAL = [[ROOT, '<repo>'], [real(ROOT), '<repo>'], [tmpdir(), '<tmp>'], [real(tmpdir()), '<tmp>'], [homedir(), '~']]
    .filter(([p]) => p && !SHARED.has(p))
    .flatMap(([p, label]) => [[pathToFileURL(p).href, label], [p, label]])
    .sort((a, b) => b[0].length - a[0].length);
const scrub = text => LOCAL.reduce((t, [p, label]) => t.split(p).join(label), text);

const args = process.argv.slice(2);
if (args.includes('--scrub')) {
    const old = JSON.parse(readFileSync(RESULTS, 'utf8'));
    writeFileSync(RESULTS, JSON.stringify(old.map(r => ({ ...r, out: scrub(r.out) })), null, 1));
    console.log(`Scrubbed ${RESULTS.slice(ROOT.length + 1)}`);
    process.exit(0);
}
const jobsAt = args.indexOf('--jobs');
const jobs = jobsAt >= 0 ? Number(args.splice(jobsAt, 2)[1]) : 3;
const port = /^\d+$/.test(args[0] || '') ? args.shift() : '8090';
const filter = args[0] ? new RegExp(args[0]) : null;
const url = `http://localhost:${port}`;

const security = readdirSync(join(ROOT, 'testing/scripts/security'))
    .filter(n => /^verify-.*\.mjs$/.test(n) && !n.endsWith('-lib.mjs'))
    .map(n => `testing/scripts/security/${n}`);
const scripts = [
    ...security,
    'testing/scripts/test-implicit-function-visualizer.mjs',
    'testing/scripts/test-demo-project-sandboxed.mjs',
    'testing/scripts/test-temp-html-demo.mjs',
    'testing/scripts/test-default-apps.mjs',
    'testing/scripts/test-settings-sections.mjs',
    'testing/scripts/test-webmcp.mjs',
    'testing/scripts/test-appearance.mjs',
    'testing/scripts/test-force-reload-source.mjs',
    'testing/scripts/test-installed-from-folders.mjs',
    'testing/scripts/test-glass-rollout.mjs',
    'testing/scripts/test-query-launch.mjs',
    'testing/scripts/test-window-maximize.mjs',
    'testing/scripts/test-portfolio.mjs',
    'testing/scripts/test-bookmarks.mjs',
    'testing/scripts/test-youtube-player.mjs',
    'testing/scripts/test-notebook-ui.mjs',
    'testing/scripts/test-notebook-input.mjs',
    'testing/scripts/test-vector-store.mjs',
    'testing/scripts/test-spreadsheet.mjs',
    'testing/scripts/test-sqlite-charts.mjs',
    'testing/scripts/test-sqlite-charts-widget.mjs',
    'testing/scripts/test-remote-machines.mjs',
    'testing/scripts/test-context-menu-editor.mjs',
    'testing/scripts/test-dock-settings.mjs',
    'testing/scripts/test-alpine-wasm.mjs',
    'testing/scripts/test-webamp.mjs',
    'testing/scripts/test-totp-auth.mjs',
    'testing/scripts/test-desktop-overflow.mjs',
    'testing/scripts/test-desktop-delete.mjs',
    'testing/scripts/test-dev-utils.mjs',
    'testing/scripts/test-task-manager.mjs',
    'testing/scripts/test-notepad.mjs',
    'testing/scripts/test-xml-viewer.mjs',
    'testing/scripts/test-file-manager-default.mjs',
    'testing/scripts/test-file-dialog.mjs',
    'testing/scripts/test-markdown-reader.mjs',
    'testing/scripts/test-terminal-python.mjs',
    'testing/scripts/test-terminal-paths.mjs',
    'testing/scripts/test-claude.mjs',
    'testing/scripts/test-claude-bridge.mjs',
    'testing/scripts/test-claude-bridge-app.mjs',
    'testing/scripts/test-claude-screen.mjs',
    'testing/scripts/test-run-launcher.mjs',
    'testing/scripts/test-wos-proxy.mjs',
    'testing/scripts/test-wos-proxy-apps.mjs',
    'testing/scripts/test-web-browser.mjs',
    'testing/scripts/test-pdf-viewer.mjs',
    'testing/scripts/test-fit-on-resize.mjs',
    'testing/scripts/test-spotlight-launch.mjs',
    'testing/scripts/test-nn-builder.mjs',
    'testing/scripts/test-nn-own-data.mjs',
    'testing/scripts/test-nn-jepa.mjs',
    'testing/scripts/test-nn-api.mjs',
    'testing/scripts/test-second-guess.mjs',
    'testing/scripts/test-esp-workbench.mjs',
    'testing/scripts/test-anova.mjs',
    'testing/scripts/test-media-player.mjs',
    'testing/scripts/test-youtube-player-downloads.mjs',
    'testing/scripts/perf/test-boot-loading.mjs',
].filter(s => !filter || filter.test(s));

const run = (script) => new Promise(resolve => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [script], {
        cwd: ROOT,
        env: { ...process.env, OS_URL: url, BASE_URL: url, PORT: port },
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { out += '\n[timed out after 6 min]'; child.kill('SIGKILL'); }, 6 * 60 * 1000);
    child.on('close', code => {
        clearTimeout(timer);
        resolve({ script, code, ms: Date.now() - t0, out });
    });
});

const queue = [...scripts];
const results = [];
await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
    for (let s; (s = queue.shift());) {
        const r = await run(s);
        results.push(r);
        const passes = (r.out.match(/^\s*(PASS|ok)\b/gm) || []).length;
        const fails = (r.out.match(/^\s*(FAIL|not ok)\b/gm) || []).length;
        console.log(`${r.code === 0 ? 'PASS' : 'FAIL'}  ${s.replace('testing/scripts/', '')}  (${(r.ms / 1000).toFixed(0)}s, ${passes} pass, ${fails} fail, exit ${r.code})`);
    }
}));

const failed = results.filter(r => r.code !== 0);
for (const r of failed) {
    console.log(`\n── ${r.script} (exit ${r.code})`);
    const lines = r.out.trim().split('\n');
    console.log(lines.filter(l => /FAIL|Error|error|timed out/.test(l)).slice(0, 12).join('\n') || lines.slice(-12).join('\n'));
}
mkdirSync(dirname(RESULTS), { recursive: true });
writeFileSync(RESULTS,
    JSON.stringify(results.map(({ script, code, ms, out }) => ({ script, code, ms, out: scrub(out) })), null, 1));
console.log(`\n${results.length - failed.length}/${results.length} scripts passed`);
process.exit(failed.length ? 1 : 0);
