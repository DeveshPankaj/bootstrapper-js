// docs/public/run.sh, the one-line way to run the apps' helper scripts:
//   curl -fsSL SITE/public/run.sh | bash -s -- SITE TOOL [ARGS...]
// Checks, with the system bash (3.2 on macOS) against a static server of docs/:
// - each tool is fetched from the site, kept in the cache folder and run with the site as its origin
//   (ytdl-proxy and claude-bridge: --origin after a subcommand; webrepl-relay: the site first;
//   ssh-bridge: nothing on localhost);
// - the second run reuses the cached copy (If-Modified-Since), a newer site copy replaces it, and a
//   site that's down falls back to the cached copy;
// - refused: unknown tools, http:// sites other than localhost, sites with a path, Node.js too old,
//   no Node.js; a cut-off download runs nothing;
// - the relay really starts (ytdl-proxy prints its pairing line), with its state kept in the test's folder;
// - claude-bridge, run from the cache, prints its own full path in its instructions;
// - wos-proxy (the helper for every app): `claude next` stays together before --origin SITE, its
//   Claude commands name the cached file, and it asks for Node.js 20;
// - the apps show the command (wos-proxy first, their own script still offered): YouTube Player's relay setup, Claude's bridge setup, ESP Workbench's
//   Wi-Fi relay hint and Remote Machines' bridge download.
// Usage: BASE_URL=http://localhost:8095 node testing/scripts/test-run-launcher.mjs
//        (node testing/scripts/perf/static-server.mjs 8095)
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync, utimesSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8095').replace(/\/$/, '');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const WORK = join(REPO, 'testing/.cache/run-launcher');
const CACHE = join(WORK, 'cache');
const HOST_DIR = join(CACHE, 'wos-tools', new URL(BASE).host.replace(/[^A-Za-z0-9.-]/g, '_'));
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const ENV = {
  ...process.env,
  XDG_CACHE_HOME: CACHE,
  WOS_YTDL_STATE: join(WORK, 'ytdl-state.json'),
  WOS_BRIDGE_STATE: join(WORK, 'bridge-state.json'),
};
const launcher = readFileSync(join(REPO, 'docs/public/run.sh'), 'utf8');

// Runs `curl -fsSL BASE/public/run.sh | /bin/bash -s -- ARGS`, as the apps say.
const run = (args, { env = ENV, script = null, timeout = 30000 } = {}) => {
  const quoted = args.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  const source = script === null ? `curl -fsSL '${BASE}/public/run.sh'` : `cat '${script}'`;
  const r = spawnSync('/bin/bash', ['-c', `${source} | /bin/bash -s -- ${quoted}`], { env, encoding: 'utf8', timeout });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};
const ranLine = (out) => (out.match(/wos-run: Running: (.*)/) || [])[1] || '';

// ── The tools, fetched and run
let r = run([BASE, 'ytdl-proxy', 'help']);
check('ytdl-proxy help runs from the site', r.code === 0 && /ytdl-proxy\.mjs [\d.]+/.test(r.out) && /Got ytdl-proxy\.mjs/.test(r.out), r.out.slice(0, 200));
check('it is kept in the cache folder, one per site', existsSync(join(HOST_DIR, 'ytdl-proxy.mjs')), HOST_DIR);
check('a subcommand goes before --origin SITE', ranLine(r.out).endsWith(`ytdl-proxy.mjs help --origin ${BASE}`), ranLine(r.out));
r = run([BASE, 'ytdl-proxy', 'help']);
check('the second run reuses the cached copy', r.code === 0 && !/Got /.test(r.out), r.out.slice(0, 160));
const proxyFile = join(REPO, 'docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs');
// An hour older than the site's copy (whenever that was last edited).
const old = new Date(statSync(proxyFile).mtimeMs - 3600e3);
utimesSync(join(HOST_DIR, 'ytdl-proxy.mjs'), old, old);
r = run([BASE, 'ytdl-proxy', 'help']);
check('a newer copy on the site replaces the cached one', r.code === 0 && /Got ytdl-proxy\.mjs/.test(r.out), r.out.slice(0, 160));
check('the cached copy is the site\'s file', readFileSync(join(HOST_DIR, 'ytdl-proxy.mjs'), 'utf8') === readFileSync(proxyFile, 'utf8'));

r = run([BASE, 'claude-bridge', 'help']);
const cached = join(HOST_DIR, 'claude-bridge.mjs');
check('claude-bridge, run from the cache, names its full path in its instructions', r.code === 0 && r.out.includes(`node ${cached} next`), r.out.slice(0, 400));

r = run([BASE, 'wos-proxy', 'help']);
check('wos-proxy help runs from the site', r.code === 0 && /wos-proxy\.mjs [\d.]+: the web OS's helper/.test(r.out) && ranLine(r.out).endsWith(`wos-proxy.mjs help --origin ${BASE}`), ranLine(r.out));
r = run([BASE, 'wos-proxy', 'claude', 'help']);
const cachedProxy = join(HOST_DIR, 'wos-proxy.mjs');
check('wos-proxy claude SUB: both words go before --origin SITE', r.code === 0 && ranLine(r.out).endsWith(`wos-proxy.mjs claude help --origin ${BASE}`), ranLine(r.out));
check('…and its instructions name the cached file and `claude`', r.out.includes(`node ${cachedProxy} claude next`), r.out.slice(0, 400));
check('the cached wos-proxy is the site\'s file', readFileSync(cachedProxy, 'utf8') === readFileSync(join(REPO, 'docs/public/downloads/wos-proxy/wos-proxy.mjs'), 'utf8'));

r = run([BASE, 'webrepl-relay', '--help']);
check('webrepl-relay gets the site first', r.code === 0 && ranLine(r.out).endsWith(`webrepl-relay.mjs ${BASE} --help`) && /Usage: node webrepl-relay\.mjs/.test(r.out), ranLine(r.out));

r = run([BASE, 'ssh-bridge', '--help']);
check('ssh-bridge on localhost runs without --origin (it accepts localhost pages)', r.code === 0 && ranLine(r.out).endsWith('bridge.mjs --help') && /Usage: node bridge\.mjs/.test(r.out), ranLine(r.out));

// ── The relay really starts
{
  const child = spawn('/bin/bash', ['-c', `curl -fsSL '${BASE}/public/run.sh' | /bin/bash -s -- '${BASE}' ytdl-proxy --port 7891`], { env: ENV });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const end = Date.now() + 15000;
  while (Date.now() < end && !/#ytp_/.test(out)) await new Promise((res) => setTimeout(res, 200));
  check('ytdl-proxy starts and prints its pairing line', /http:\/\/127\.0\.0\.1:7891#ytp_/.test(out), out.slice(-300));
  const status = await fetch('http://127.0.0.1:7891/', { headers: { origin: 'https://elsewhere.example' } }).then((x) => x.status).catch((e) => String(e));
  check('…and turns away other sites (--origin SITE)', status === 403, status);
  check('…its state is where the test put it, not in the home folder', existsSync(ENV.WOS_YTDL_STATE));
  child.kill('SIGINT');
  spawnSync('pkill', ['-f', `${HOST_DIR}/ytdl-proxy.mjs --origin ${BASE} --port 7891`]);
}

// ── Refusals
r = run([BASE, 'nope']);
check('an unknown tool is refused', r.code === 1 && /Unknown tool 'nope'/.test(r.out), r.out);
r = run(['http://evil.example', 'ytdl-proxy']);
check('an http:// site other than localhost is refused', r.code === 1 && /must be an https:\/\//.test(r.out), r.out);
r = run(['https://example.com/some/path', 'ytdl-proxy']);
check('a site with a path is refused', r.code === 1 && /scheme and host only/.test(r.out), r.out);
r = run(['https://example.com;rm', 'ytdl-proxy']);
check('a site with shell characters is refused', r.code === 1 && /scheme and host only/.test(r.out), r.out);
r = run([BASE]);
check('no tool: usage', r.code === 2 && /Usage:/.test(r.out), r.out);

const fake = join(WORK, 'old-node');
mkdirSync(fake, { recursive: true });
writeFileSync(join(fake, 'node'), '#!/bin/sh\necho v16.20.0\n');
chmodSync(join(fake, 'node'), 0o755);
r = run([BASE, 'ytdl-proxy', 'help'], { env: { ...ENV, PATH: `${fake}:/usr/bin:/bin` } });
check('Node.js older than the tool needs is refused', r.code === 1 && /needs Node\.js 18 or newer; this is v16\.20\.0/.test(r.out), r.out);
r = run([BASE, 'ssh-bridge', '--help'], { env: { ...ENV, PATH: `${fake}:/usr/bin:/bin` } });
check('the SSH bridge asks for Node.js 20', r.code === 1 && /needs Node\.js 20/.test(r.out), r.out);
r = run([BASE, 'wos-proxy', 'help'], { env: { ...ENV, PATH: `${fake}:/usr/bin:/bin` } });
check('wos-proxy asks for Node.js 20', r.code === 1 && /wos-proxy needs Node\.js 20/.test(r.out), r.out);
const nodeless = join(WORK, 'no-node');
mkdirSync(nodeless, { recursive: true });
for (const t of ['curl', 'sed', 'mkdir', 'chmod', 'rm', 'mv', 'head', 'cat']) {
  const p = spawnSync('/bin/sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim();
  if (p) spawnSync('ln', ['-sf', p, join(nodeless, t)]);
}
r = run([BASE, 'ytdl-proxy', 'help'], { env: { ...ENV, PATH: nodeless } });
check('without Node.js it says where to get it', r.code === 1 && /Node\.js 18 or newer is needed: https:\/\/nodejs\.org/.test(r.out), r.out);

// A download cut off in the middle runs nothing: everything is in main(), called on the last line.
const cut = join(WORK, 'cut.sh');
writeFileSync(cut, launcher.slice(0, launcher.lastIndexOf('main "$@"')));
r = run([BASE, 'ytdl-proxy', 'help'], { script: cut });
check('a cut-off download runs nothing', r.code === 0 && !/Running|ytdl-proxy\.mjs/.test(r.out), r.out);

// The site down: the cached copy runs.
r = run(['http://localhost:1', 'ytdl-proxy', 'help'], { script: join(REPO, 'docs/public/run.sh') });
check('the site down, nothing cached: a clear error', r.code === 1 && /Couldn't fetch http:\/\/localhost:1/.test(r.out), r.out);
mkdirSync(join(CACHE, 'wos-tools', 'localhost_1'), { recursive: true });
writeFileSync(join(CACHE, 'wos-tools', 'localhost_1', 'ytdl-proxy.mjs'), readFileSync(proxyFile));
r = run(['http://localhost:1', 'ytdl-proxy', 'help'], { script: join(REPO, 'docs/public/run.sh') });
check('the site down, a cached copy: it runs that', r.code === 0 && /using the copy saved before/.test(r.out) && /ytdl-proxy\.mjs [\d.]+/.test(r.out), r.out.slice(0, 200));

// ── The apps show the command
const browser = await chromium.launch();
try {
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  const frameWith = async (selector, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(300)) {
      for (const f of page.frames()) if (await f.locator(selector).count().catch(() => 0)) return f;
    }
    return null;
  };
  const one = (tool) => `curl -fsSL ${BASE}/public/run.sh | bash -s -- ${BASE} ${tool}`;
  const closeAll = () => page.evaluate(() => document.querySelectorAll('.window').forEach((w) => w.remove()));

  const { ensureApp } = await import('./security/lib/harness.mjs');
  for (const [id, cmd] of [['youtube-player', 'ui.youtube-player'], ['claude', 'ui.claude'], ['esp-workbench', 'ui.esp-workbench'], ['remote-machines', 'ui.remote-machines']]) {
    const ok = await ensureApp(page, id, cmd).then(() => true, (e) => { console.log(String(e)); return false; });
    check(`${id} installed`, ok);
  }

  // YouTube Player: the relay setup panel (Download ⬇ before pairing)
  await page.evaluate(() => window.platform.host.openWindow('ui.youtube-player'));
  let f = await frameWith('#dl-btn, [data-action="download"]');
  if (f) {
    await f.evaluate(() => window.__youtubePlayerApp.downloads.open());
    const code = await (await frameWith('[data-command="one-liner"] code'))?.locator('[data-command="one-liner"] code').textContent().catch(() => null);
    check('YouTube Player shows the wos-proxy one-liner', code === one('wos-proxy'), code);
    const node = await f.locator('[data-command="node"] code').textContent().catch(() => null);
    check('…and still the download and node command', node === `node wos-proxy.mjs --origin ${BASE}` && (await f.locator('[data-action="download-relay"]').count()) === 1, node);
    check('…and its own relay alone', (await f.locator('[data-action="download-relay-single"]').count()) === 1 && (await f.locator(`text=node ytdl-proxy.mjs --origin ${BASE}`).count()) === 1);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(REPO, 'testing/screenshots/run-launcher-youtube.png') });
  } else check('YouTube Player opens', false);
  await closeAll();

  // Claude: the bridge setup screen
  await page.evaluate(() => window.platform.host.openWindow('ui.claude'));
  f = await frameWith('[data-screen]');
  if (f && !(await f.locator('[data-screen="bridge-setup"]').count())) {
    await f.click('[data-mode="bridge"]', { force: true }).catch(() => {});
  }
  f = await frameWith('[data-screen="bridge-setup"]', 10000);
  if (f) {
    const code = await f.locator('[data-command="one-liner"] code').textContent();
    const serverCode = await f.locator('[data-command="server-one-liner"] code').textContent();
    check('Claude shows the one-liner that runs wos-proxy in a terminal', serverCode === one('wos-proxy'), serverCode);
    check('…and the agent one-liner', code === `Run \`${one('wos-proxy')} claude next\` and follow what it prints.`, code);
    check('…and still the download and its prompt', (await f.locator('[data-action="download-bridge"]').count()) === 1 && (await f.locator('text=node wos-proxy.mjs claude next').count()) === 1);
    check('…and the bridge alone', (await f.locator('[data-action="download-bridge-single"]').count()) === 1 && (await f.locator('text=node claude-bridge.mjs next').count()) === 1);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(REPO, 'testing/screenshots/run-launcher-claude.png') });
  } else check('Claude bridge setup shows', false);
  await closeAll();

  // ESP Workbench: the Wi-Fi form's relay hint (the page isn't HTTPS here, so ask for a LAN board on https terms)
  await page.evaluate(() => window.platform.host.openWindow('ui.esp-workbench'));
  f = await frameWith('[data-tab]');
  if (f) {
    await f.locator('[data-tab^="micropython"], [data-tab="micropython"]').first().click({ force: true }).catch(() => {});
    // The hint shows only on an HTTPS page (the browser blocks ws:// to the LAN there); this page is
    // http://localhost, so tell the form a relay is needed, as it would be on the deployed site.
    await f.evaluate(() => { try { window.__espWorkbench.ctx.load('webrepl').relayNeeded = () => true; } catch (_) {} });
    await f.locator('[data-action="wifi"]').first().click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
    const hint = await f.locator('[data-role="relay-one-liner"]').count();
    if (hint) {
      const code = await f.locator('[data-role="relay-one-liner"]').textContent();
      check('ESP Workbench shows the wos-proxy one-liner', code === one('wos-proxy'), code);
      check('…and the node command', (await f.locator('[data-role="relay-command"]').textContent()) === `node wos-proxy.mjs --origin ${BASE}`);
      check('…and a field for the line it prints', (await f.locator('[data-field="wos-line"]').count()) === 1);
      await f.locator('[data-field="relay-port"]').fill('8300');
      check('…and the relay alone, with its --port', (await f.locator('[data-role="relay-single"]').textContent()).includes(`node webrepl-relay.mjs ${BASE} --port 8300`));
    } else {
      // On http://localhost the relay isn't needed, so the hint isn't drawn; check the code instead.
      const src = readFileSync(join(REPO, 'docs/public/mount/opt/apps/esp-workbench/ui-webrepl.js'), 'utf8');
      check('ESP Workbench builds the relay one-liner (hint only on HTTPS pages)', src.includes('/public/run.sh | bash -s -- ${loc.origin} wos-proxy'));
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(REPO, 'testing/screenshots/run-launcher-esp.png') });
  } else check('ESP Workbench opens', false);
  await closeAll();

  // Remote Machines: the bridge download box (no bridge running)
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  f = await frameWith('.dl [data-command="one-liner"]', 25000);
  if (f) {
    const code = await f.locator('.dl [data-command="one-liner"] code').textContent();
    check('Remote Machines shows the wos-proxy one-liner', code === one('wos-proxy'), code);
    check('…the wos-proxy download and command', (await f.locator('.dl a[download="wos-proxy.mjs"]').count()) === 1 && (await f.locator('.dl [data-command="node"]').textContent()) === 'node wos-proxy.mjs');
    check('…and still the bridge alone', (await f.locator('.dl a[download="bridge.mjs"]').count()) === 1);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(REPO, 'testing/screenshots/run-launcher-remote-machines.png') });
  } else check('Remote Machines shows the bridge download', false);

  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
