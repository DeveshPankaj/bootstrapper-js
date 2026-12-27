// Object Storage as a folder: every bucket under /mnt/objects (src/kernel/object-mount.ts, wired in
// src/kernel/vfs.ts). Checks, in a real browser:
//   - the vfs side: buckets as folders, reading (whole, slices, before a file is open), writing
//     (new files, appends, writes through descriptors), mkdir / rename / unlink / rmdir, errors;
//   - that the storage API and the folder show the same thing, both ways, at once;
//   - what is kept across a reload, and what another tab sees;
//   - keys that can't be paths, a /mnt/objects-old sibling, the mount's errors naming full paths;
//   - fs.openAsBlob, and the service worker serving these files with byte ranges;
//   - a file larger than memory would like (64 MB) read in slices and in one go;
//   - who can reach it: first-party pages through fs, sandboxed pages not at all.
// Usage: BASE_URL=http://localhost:8093 node testing/scripts/test-object-mount.mjs
import { chromium } from 'playwright';

const BASE = (process.env.BASE_URL || 'http://localhost:8093').replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

// Helpers in the page, as window.__om.
const installHelpers = () => {
  const fs = window.platform.host.getFS();
  const s = window.platform.host.getObjectStorage();
  const code = (work) => { try { work(); return 'ok'; } catch (e) { return e.code || e.name || String(e); } };
  const acode = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code || e.name || String(e); } };
  const call = (name, ...args) => new Promise((resolve, reject) => fs[name](...args, (e, v) => (e ? reject(e) : resolve(v))));
  const text = async (b, k) => (await s.getObject(b, k)).body.text();
  const settled = () => fs.whenFlushed(10000);
  window.__om = { fs, s, code, acode, call, text, settled };
};

const boot = async (p = page) => {
  await p.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await p.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 90000 });
  await p.evaluate(installHelpers);
};

try {
  await page.goto(BASE + '/');
  await boot();

  // ── The folder ───────────────────────────────────────────────────────────────
  const m1 = await page.evaluate(async () => {
    const { fs, s, code } = __om;
    await s.createBucket('media');
    await s.putObject('media', 'notes/hello.txt', 'hello from the API');
    await s.putObject('media', 'top.json', '{"a":1}');
    return {
      mnt: fs.readdirSync('/mnt').includes('objects'),
      buckets: fs.readdirSync('/mnt/objects'),
      bucket: fs.readdirSync('/mnt/objects/media').sort(),
      isDir: fs.statSync('/mnt/objects/media/notes').isDirectory(),
      read: fs.readFileSync('/mnt/objects/media/notes/hello.txt', 'utf8'),
      size: fs.statSync('/mnt/objects/media/top.json').size,
      missing: code(() => fs.readFileSync('/mnt/objects/media/nope.txt')),
      loose: code(() => fs.writeFileSync('/mnt/objects/loose.txt', 'x')),
      badBucket: code(() => fs.mkdirSync('/mnt/objects/Not A Bucket')),
      pathOf: s.pathOf('media', 'notes/hello.txt'),
      locate: s.locate('/mnt/objects/media/notes/hello.txt'),
    };
  });
  check('every bucket is a folder under /mnt/objects, and API puts show at once', m1.mnt && m1.buckets.includes('media')
    && JSON.stringify(m1.bucket) === '["notes","top.json"]' && m1.isDir && m1.read === 'hello from the API' && m1.size === 7, JSON.stringify(m1));
  check('errors: missing file, files at the top, bucket names', m1.missing === 'ENOENT' && m1.loose === 'EPERM' && m1.badBucket === 'EINVAL', JSON.stringify(m1));
  check('pathOf / locate map keys and paths', m1.pathOf === '/mnt/objects/media/notes/hello.txt'
    && m1.locate?.bucket === 'media' && m1.locate?.key === 'notes/hello.txt', JSON.stringify(m1));

  const m2 = await page.evaluate(async () => {
    const { fs, s, text, settled, code } = __om;
    fs.mkdirSync('/mnt/objects/media/docs');
    fs.writeFileSync('/mnt/objects/media/docs/a.txt', 'one');
    fs.appendFileSync('/mnt/objects/media/docs/a.txt', ' two');
    const fd = fs.openSync('/mnt/objects/media/docs/a.txt', 'r+');
    fs.writeSync(fd, 'ONE', 0);
    const buf = Buffer.alloc(3);
    fs.readSync(fd, buf, 0, 3, 4);
    fs.closeSync(fd);
    const shown = fs.readFileSync('/mnt/objects/media/docs/a.txt', 'utf8');
    await settled();
    const stored = await text('media', 'docs/a.txt');
    fs.renameSync('/mnt/objects/media/docs/a.txt', '/mnt/objects/media/docs/b.txt');
    fs.mkdirSync('/mnt/objects/media/empty');
    await settled();
    const afterRename = (await s.listObjects('media', { prefix: 'docs/' })).objects.map((o) => o.key);
    const marker = await s.headObject('media', 'empty/').then((o) => o.contentType, (e) => e.code);
    fs.unlinkSync('/mnt/objects/media/docs/b.txt');
    await settled();
    const emptied = { list: fs.readdirSync('/mnt/objects/media/docs'), keys: (await s.listObjects('media', { prefix: 'docs/' })).objects.map((o) => o.key) };
    fs.rmdirSync('/mnt/objects/media/docs');
    fs.rmdirSync('/mnt/objects/media/empty');
    await settled();
    return {
      shown, read: buf.toString(), stored, afterRename, marker, emptied,
      gone: (await s.listObjects('media')).objects.map((o) => o.key).sort(),
      notEmpty: code(() => fs.rmdirSync('/mnt/objects/media')),
    };
  });
  check('writes, appends and descriptor writes show at once and are stored', m2.shown === 'ONE two' && m2.read === 'two' && m2.stored === 'ONE two', JSON.stringify(m2));
  check('rename, mkdir (a folder marker), unlink and rmdir are stored', JSON.stringify(m2.afterRename) === '["docs/","docs/b.txt"]'
    && m2.marker === 'application/x-directory' && m2.emptied.list.length === 0 && JSON.stringify(m2.emptied.keys) === '["docs/"]'
    && JSON.stringify(m2.gone) === '["notes/hello.txt","top.json"]' && m2.notEmpty === 'ENOTEMPTY', JSON.stringify(m2));

  const m3 = await page.evaluate(async () => {
    const { fs, s, settled } = __om;
    fs.mkdirSync('/mnt/objects/scratch');
    fs.writeFileSync('/mnt/objects/scratch/x.bin', Buffer.from([1, 2, 3]));
    await settled();
    const made = (await s.listBuckets()).map((b) => b.name);
    await s.moveObject('scratch', 'x.bin', 'media', 'moved.bin');
    const afterMove = { scratch: fs.readdirSync('/mnt/objects/scratch'), media: fs.readdirSync('/mnt/objects/media').sort(), bytes: [...fs.readFileSync('/mnt/objects/media/moved.bin')] };
    await s.deleteObject('media', 'moved.bin');
    await s.deleteBucket('scratch');
    return { made, afterMove, deleted: fs.existsSync('/mnt/objects/media/moved.bin'), noBucket: fs.existsSync('/mnt/objects/scratch') };
  });
  check('a folder made at the top is a bucket', m3.made.includes('scratch'), JSON.stringify(m3));
  check('API moves and deletes show in the folder before the call returns', m3.afterMove.scratch.length === 0
    && m3.afterMove.media.includes('moved.bin') && JSON.stringify(m3.afterMove.bytes) === '[1,2,3]' && !m3.deleted && !m3.noBucket, JSON.stringify(m3));

  // ── Odd keys, neighbours, errors ─────────────────────────────────────────────────
  const m4 = await page.evaluate(async () => {
    const { fs, s, code } = __om;
    await s.putObject('media', '../escape.txt', 'x');
    await s.putObject('media', 'a//b.txt', 'x');
    await s.putObject('media', 'twin', 'file');
    await s.putObject('media', 'twin/inside.txt', 'inside');
    fs.mkdirSync('/mnt/objects-old');
    fs.writeFileSync('/mnt/objects-old/x.txt', 'not storage');
    let message = '';
    try { fs.readFileSync('/mnt/objects/media/nothing-here'); } catch (e) { message = e.message; }
    return {
      list: fs.readdirSync('/mnt/objects/media').sort(),
      twin: fs.statSync('/mnt/objects/media/twin').isDirectory(),
      pathOfOdd: s.pathOf('media', '../escape.txt'),
      sibling: fs.readFileSync('/mnt/objects-old/x.txt', 'utf8'),
      siblingNotStored: (await s.listBuckets()).some((b) => b.name.startsWith('objects')),
      mnt: fs.readdirSync('/mnt').sort(),
      rmSibling: code(() => { fs.unlinkSync('/mnt/objects-old/x.txt'); fs.rmdirSync('/mnt/objects-old'); }),
      message,
    };
  });
  check("keys that can't be paths stay out of the folder; a key that is file and folder shows the folder",
    !m4.list.some((n) => n.includes('escape') || n === 'a') && m4.list.includes('twin') && m4.twin && m4.pathOfOdd === null, JSON.stringify(m4));
  check('/mnt/objects-old is an ordinary folder beside the mount', m4.sibling === 'not storage' && !m4.siblingNotStored && m4.rmSibling === 'ok', JSON.stringify(m4));
  check('errors name the full path', m4.message.includes("'/mnt/objects/media/nothing-here'"), m4.message);

  // ── A large file: slices, whole, and Blob ───────────────────────────────────────────
  const m5 = await page.evaluate(async () => {
    const { fs, s } = __om;
    const size = 64 * 1024 * 1024;
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i += 4096) data[i] = (i / 4096) & 0xff;
    await s.putObject('media', 'big.bin', new Blob([data]));
    const fd = fs.openSync('/mnt/objects/media/big.bin', 'r');
    const piece = Buffer.alloc(4096);
    let t0 = performance.now();
    let right = true;
    for (let n = 0; n < 200; n++) {
      const at = ((n * 7919) % (size / 4096)) * 4096;
      fs.readSync(fd, piece, 0, 4096, at);
      if (piece[0] !== ((at / 4096) & 0xff)) right = false;
    }
    const sliceMs = (performance.now() - t0) / 200;
    fs.closeSync(fd);
    t0 = performance.now();
    const whole = fs.readFileSync('/mnt/objects/media/big.bin');
    const wholeMs = performance.now() - t0;
    const blob = await fs.openAsBlob('/mnt/objects/media/big.bin', { type: 'application/x-test' });
    const tail = new Uint8Array(await blob.slice(size - 4096).arrayBuffer());
    return {
      right, sliceMs: +sliceMs.toFixed(2), wholeMs: Math.round(wholeMs), wholeRight: whole.length === size && whole[4096 * 300] === (300 & 0xff),
      blob: { size: blob.size, type: blob.type, tail: tail[0] === (((size - 4096) / 4096) & 0xff) },
      vfsBlob: await fs.openAsBlob('/home/user1/initd.run').then((b) => b.size > 0 && b.type, (e) => e.code),
    };
  });
  check('a 64 MB file reads in 4 KB slices from anywhere, quickly', m5.right && m5.sliceMs < 5, JSON.stringify(m5));
  check('…and whole, in well under a second', m5.wholeRight && m5.wholeMs < 1500, JSON.stringify(m5));
  check('fs.openAsBlob gives the file on disk (and a copy for other vfs files)', m5.blob.size === 64 * 1024 * 1024
    && m5.blob.type === 'application/x-test' && m5.blob.tail && m5.vfsBlob === 'application/octet-stream', JSON.stringify(m5));

  // ── The service worker: /(sw)/ with ranges ──────────────────────────────────────────
  const m6 = await page.evaluate(async () => {
    const whole = await fetch('/(sw)/mnt/objects/media/notes/hello.txt');
    const part = await fetch('/(sw)/mnt/objects/media/big.bin', { headers: { Range: 'bytes=4096-4097' } });
    const tail = await fetch('/(sw)/mnt/objects/media/big.bin', { headers: { Range: 'bytes=-1' } });
    const bad = await fetch('/(sw)/mnt/objects/media/notes/hello.txt', { headers: { Range: 'bytes=999-' } });
    return {
      whole: { status: whole.status, text: await whole.text(), csp: whole.headers.get('content-security-policy'), nosniff: whole.headers.get('x-content-type-options'), type: whole.headers.get('content-type') },
      part: { status: part.status, range: part.headers.get('content-range'), bytes: [...new Uint8Array(await part.arrayBuffer())] },
      tail: { status: tail.status, range: tail.headers.get('content-range') },
      bad: { status: bad.status, range: bad.headers.get('content-range') },
    };
  });
  check('the service worker serves mounted files, still sandboxed and nosniff', m6.whole.status === 200 && m6.whole.text === 'hello from the API'
    && /sandbox/.test(m6.whole.csp || '') && m6.whole.nosniff === 'nosniff' && /text\/plain/.test(m6.whole.type || ''), JSON.stringify(m6.whole));
  check('…and answers byte ranges (206, suffix, 416)', m6.part.status === 206 && m6.part.range === `bytes 4096-4097/${64 * 1024 * 1024}`
    && JSON.stringify(m6.part.bytes) === '[1,0]' && m6.tail.status === 206 && m6.bad.status === 416 && m6.bad.range === 'bytes */18', JSON.stringify(m6));

  // ── Kept across a reload; seen by another tab ──────────────────────────────────────────
  await page.evaluate(async () => {
    __om.fs.writeFileSync('/mnt/objects/media/kept.txt', 'kept');
    await __om.settled();
  });
  await page.reload();
  await boot();
  const m7 = await page.evaluate(() => ({ kept: __om.fs.readFileSync('/mnt/objects/media/kept.txt', 'utf8'), list: __om.fs.readdirSync('/mnt/objects/media').length }));
  check('changes are there after a reload', m7.kept === 'kept' && m7.list >= 4, JSON.stringify(m7));

  const other = await context.newPage();
  await other.goto(BASE + '/');
  await boot(other);
  await other.evaluate(async () => { __om.fs.writeFileSync('/mnt/objects/media/kept.txt', 'from the other tab'); await __om.settled(); });
  const m8 = await page.waitForFunction(() => { try { return __om.fs.readFileSync('/mnt/objects/media/kept.txt', 'utf8') === 'from the other tab'; } catch (_) { return false; } }, null, { timeout: 5000 }).then(() => true, () => false);
  check("another tab's change shows here", m8);
  await other.close();

  // ── Who can reach it ────────────────────────────────────────────────────────────────
  const m9 = await page.evaluate(async () => {
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.srcdoc = `<script>
      const r = {};
      try { r.platform = typeof window.top.platform; } catch (e) { r.platform = e.name; }
      navigator.storage.getDirectory().then(() => 'opened', (e) => e.name).then((opfs) => { r.opfs = opfs; parent.postMessage({ omProbe: r }, '*'); });
    <\/script>`;
    const got = new Promise((resolve) => addEventListener('message', function on(e) { if (e.data?.omProbe) { removeEventListener('message', on); resolve(e.data.omProbe); } }));
    document.body.appendChild(frame);
    const result = await Promise.race([got, new Promise((r) => setTimeout(() => r('no answer'), 5000))]);
    frame.remove();
    return result;
  });
  check('a sandboxed page reaches neither the vfs nor the private file system', m9 !== 'no answer' && m9.platform === 'SecurityError' && m9.opfs === 'SecurityError', JSON.stringify(m9));

  const m10 = await page.evaluate(async () => {
    const r = await __om.call('readFile', '/mnt/objects/media/kept.txt', 'utf8');
    await __om.s.deleteObject('media', 'big.bin');
    return { r, bigGone: !__om.fs.existsSync('/mnt/objects/media/big.bin') };
  });
  check('asynchronous reads work, and deleting through the API removes the file', m10.r === 'from the other tab' && m10.bigGone, JSON.stringify(m10));
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL  test crashed:', e.stack || e);
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
