// Copies from a remote machine (/mnt/ssh, Remote Machines + the fake SSH bridge) into Object Storage (OPFS)
// go straight to disk, piece by piece, without a copy in the vfs first:
//   - fs.openReadStream / fs.readdirFresh (kernel, src/kernel/vfs.ts): a remote file streams from the machine
//     and its mirror stays a placeholder; a folder never listed is listed in full;
//   - Files › Copy to Object Storage… on a remote file (20 MB, several 6 MB pieces) and on a remote folder whose
//     subfolder was never opened; the bytes match;
//   - Remote Machines › Save to Object Storage… (into a folder of a bucket), and Save to Files… into
//     /mnt/objects/<bucket> takes the same route;
//   - no page errors.
// Usage: BASE_URL=http://localhost:8097 node testing/scripts/test-remote-to-object-storage.mjs
import { chromium } from 'playwright';
import { createHash, randomBytes } from 'node:crypto';
import { ensureApp } from './security/lib/harness.mjs';
import { startFakeBridge } from './lib/fake-ssh-bridge.mjs';
import { chooseInFileDialog } from './lib/file-dialog.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8097').replace(/\/$/, '');
let failed = 0;
let lastCheck = '(start)';
const check = (name, ok, detail = '') => {
  lastCheck = name;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 300) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 20000) => { for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) { const v = await fn().catch(() => null); if (v) return v; } return null; };
const sha = (b) => createHash('sha256').update(b).digest('hex');

const B = await startFakeBridge({ port: 7196 });
const web = B.machines['web.test'];
const now = Date.now();
const put = (p, data) => web.disk.set(p, { kind: 'file', data: Buffer.isBuffer(data) ? data : Buffer.from(data), mtime: now });
const dir = (p) => web.disk.set(p, { kind: 'dir', mtime: now });
const BIG = randomBytes(20 * 1024 * 1024 + 12345);
const BIG2 = randomBytes(7 * 1024 * 1024 + 7);
put('/home/demo/big.bin', BIG);
put('/home/demo/big2.bin', BIG2);
dir('/home/demo/stuff'); put('/home/demo/stuff/a.txt', 'alpha\n');
dir('/home/demo/stuff/sub'); put('/home/demo/stuff/sub/b.txt', 'beta\n');
dir('/home/demo/stuff/sub/deeper'); put('/home/demo/stuff/sub/deeper/c.txt', 'gamma\n');
let chunkReads = 0;
const origRpc = web.rpc;
void origRpc;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`after “${lastCheck}”: ${String(e.message).slice(0, 200)}`));
page.on('dialog', (d) => d.accept());
const MNT = '/mnt/ssh/web.test';
const fileItem = (name) => `.file-item:has(.file-name:text-is("${name}"))`;
const object = (bucket, key) => page.evaluate(async ([bucket, key]) => {
  const s = window.platform.host.getObjectStorage();
  try {
    const info = await s.headObject(bucket, key);
    const blob = await window.platform.host.getFS().openAsBlob(`/mnt/objects/${bucket}/${key}`);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))).map((b) => b.toString(16).padStart(2, '0')).join('');
    return { size: info.size, hash };
  } catch (e) { return { error: String(e.code || e.message) }; }
}, [bucket, key]);
const mirror = (rel) => rm.evaluate((rel) => {
  const R = window.__remoteMachines; const m = R.stateOf(R.conns[0]).mount;
  const meta = m.meta.get(rel);
  let held = -1; try { held = m.inside(() => m.mem.statSync(rel, false).size); } catch (_) { /* not there */ }
  return { fetched: !!meta?.fetched, held };
}, rel);

let rm = null;
try {
  await page.goto(BASE);
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('wos-background-spinner')?.classList.contains('active'), null, { timeout: 60000 });
  check('Remote Machines installs', await ensureApp(page, 'remote-machines', 'ui.remote-machines'));
  await page.evaluate(async () => { const s = window.platform.host.getObjectStorage(); await s.createBucket('test'); await s.putObject('test', 'inbox/', new Blob([]), { contentType: 'application/x-directory' }); });

  // ── Connect web.test (the fake bridge) ──
  await page.evaluate(() => window.platform.host.openWindow('ui.remote-machines'));
  rm = await until(async () => { for (const fr of page.frames()) if (await fr.locator('#bridge').count().catch(() => 0)) return fr; return null; });
  await until(() => rm.evaluate(() => !!window.__remoteMachines));
  await rm.locator('#bridge').click({ force: true });
  await rm.locator('.modal input[type=url]').fill(B.url);
  await rm.locator('.modal button', { hasText: 'Save' }).last().click({ force: true });
  await sleep(800);
  await rm.locator('#add-btn').click({ force: true });
  await rm.locator('.modal input[placeholder^="user@host"]').fill('demo@web.test');
  await rm.locator('.modal input[type=password]').first().fill('secret');
  await rm.locator('.modal button', { hasText: 'Add and connect' }).last().click({ force: true });
  await until(() => rm.locator('.modal button', { hasText: 'Trust and connect' }).count());
  await rm.locator('.modal button', { hasText: 'Trust and connect' }).last().click({ force: true });
  const mounted = await until(() => page.evaluate((p) => { try { return window.platform.host.getFS().readdirSync(p).length > 0; } catch (_) { return false; } }, MNT));
  check('web.test is mounted at /mnt/ssh/web.test', !!mounted);

  // ── The kernel's calls ──
  // The mirror lists lazily, a level at a time, as an app reads it.
  const listed = await until(() => page.evaluate((p) => {
    const fs = window.platform.host.getFS();
    for (const d of [p, `${p}/home`, `${p}/home/demo`]) { try { fs.readdirSync(d); } catch (_) { return false; } }
    return fs.existsSync(`${p}/home/demo/big.bin`) && fs.existsSync(`${p}/home/demo/stuff`);
  }, MNT));
  check('the machine\'s folders list', !!listed);
  const fresh = await page.evaluate((p) => window.platform.host.getFS().readdirFresh(p), `${MNT}/home/demo/stuff/sub/deeper`);
  check('fs.readdirFresh lists a folder nobody opened', JSON.stringify(fresh) === '["c.txt"]', JSON.stringify(fresh));
  const streamed = await page.evaluate(async (p) => {
    const { size, stream } = await window.platform.host.getFS().openReadStream(p);
    let n = 0, pieces = 0, sameRealm = true;
    const reader = stream.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.byteLength; pieces++; if (!(value instanceof Uint8Array)) sameRealm = false; }
    return { size, n, pieces, sameRealm, isStream: stream instanceof ReadableStream };
  }, `${MNT}/home/demo/big2.bin`);
  check('fs.openReadStream streams a remote file in pieces, in the top realm', streamed.size === BIG2.length && streamed.n === BIG2.length && streamed.pieces >= 2 && streamed.sameRealm && streamed.isStream, JSON.stringify(streamed));
  let m = await mirror('/home/demo/big2.bin');
  check('…and the mirror keeps no copy', !m.fetched && m.held === 0, JSON.stringify(m));

  // ── Files › Copy to Object Storage… ──
  await page.evaluate((p) => window.platform.host.openWindow('explorer', p), `${MNT}/home/demo`);
  const files = await until(async () => { for (const fr of page.frames()) if (await fr.locator(fileItem('big.bin')).count().catch(() => 0)) return fr; return null; });
  check('Files shows the machine\'s folder', !!files);
  const menuOf = async (sel) => {
    // A toast from the last copy can sit over the item, and a forced right-click would land on it.
    await page.evaluate(() => document.getElementById('__toast_container__')?.replaceChildren());
    await files.locator(sel).first().click({ button: 'right', force: true });
    await until(() => page.locator('.contextmenu').count());
    await sleep(400); // it settles into place (and fades in) before a click lands on the right item
    return page.$$eval('.contextmenu button', (els) => els.map((e) => e.textContent.trim()));
  };
  let items = await menuOf(fileItem('big.bin'));
  check('a remote file\'s menu has Copy to Object Storage…', items.includes('Copy to Object Storage…'), JSON.stringify(items));
  await page.locator('.contextmenu button', { hasText: 'Copy to Object Storage…' }).first().click({ force: true });
  await chooseInFileDialog(page, '/mnt/objects/test');
  let o = await until(async () => { const x = await object('test', 'big.bin'); return x.size ? x : null; }, 60000);
  check('the 20 MB file is in the bucket, byte for byte', !!o && o.size === BIG.length && o.hash === sha(BIG), JSON.stringify(o));
  m = await mirror('/home/demo/big.bin');
  check('…streamed: never downloaded into the vfs', !m.fetched && m.held === 0, JSON.stringify(m));

  await page.keyboard.press('Escape');
  items = await menuOf(fileItem('stuff'));
  check('a remote folder\'s menu has it too', items.includes('Copy to Object Storage…'), JSON.stringify(items));
  await page.locator('.contextmenu button', { hasText: 'Copy to Object Storage…' }).first().click({ force: true });
  await chooseInFileDialog(page, '/mnt/objects/test');
  o = await until(async () => { const x = await object('test', 'stuff/sub/deeper/c.txt'); return x.size ? x : null; });
  const a = await object('test', 'stuff/a.txt'), b = await object('test', 'stuff/sub/b.txt');
  check('a remote folder goes in whole, subfolders nobody opened too', !!o && o.hash === sha(Buffer.from('gamma\n')) && a.hash === sha(Buffer.from('alpha\n')) && b.hash === sha(Buffer.from('beta\n')), JSON.stringify({ o, a, b }));
  const vfsItems = await menuOf(fileItem('big2.bin'));
  await page.keyboard.press('Escape');
  void vfsItems;

  // ── Remote Machines › Save to Object Storage… ──
  await page.evaluate(() => document.querySelectorAll('.window').forEach((w) => { if (w.getAttribute('data-name') !== 'ui.remote-machines') w.remove(); }));
  await rm.evaluate(() => window.__remoteMachines.loadDir(window.__remoteMachines.conns[0], '/home/demo'));
  await until(() => rm.locator('tr.item[data-path="/home/demo/big2.bin"]').count());
  await rm.locator('tr.item[data-path="/home/demo/big2.bin"]').click({ button: 'right', force: true });
  const rmItems = await rm.$$eval('.menu .menu-item .label', (els) => els.map((e) => e.textContent));
  check('Remote Machines\' menu has Save to Object Storage…', rmItems.includes('Save to Object Storage…'), JSON.stringify(rmItems));
  await rm.locator('.menu .menu-item', { hasText: 'Save to Object Storage…' }).first().click({ force: true });
  await chooseInFileDialog(page, '/mnt/objects/test/inbox');
  o = await until(async () => { const x = await object('test', 'inbox/big2.bin'); return x.size ? x : null; }, 60000);
  check('…saves into a folder of a bucket, byte for byte', !!o && o.size === BIG2.length && o.hash === sha(BIG2), JSON.stringify(o));
  m = await mirror('/home/demo/big2.bin');
  check('…without a copy in the vfs', !m.fetched && m.held === 0, JSON.stringify(m));
  const toast = await until(async () => { const t = await rm.$$eval('#toasts .toast', (els) => els.map((e) => e.textContent).join(' | ')); return /Saved 1 file to Object Storage/.test(t) && t; });
  check('…and says so', !!toast, toast);

  await rm.locator('tr.item[data-path="/home/demo/big.bin"]').click({ button: 'right', force: true });
  await rm.locator('.menu .menu-item', { hasText: 'Save to Files…' }).first().click({ force: true });
  await chooseInFileDialog(page, '/mnt/objects/test/inbox');
  o = await until(async () => { const x = await object('test', 'inbox/big.bin'); return x.size ? x : null; }, 60000);
  m = await mirror('/home/demo/big.bin');
  check('Save to Files… into /mnt/objects goes the same way', !!o && o.hash === sha(BIG) && !m.fetched && m.held === 0, JSON.stringify({ o, m }));

  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL  ${String(e.message || e).split('\n')[0]}  (after “${lastCheck}”)`);
  await page.screenshot({ path: 'testing/screenshots/remote-to-object-storage-failed.png' }).catch(() => {});
} finally {
  await browser.close();
  await B.close?.();
}
void chunkReads;
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
