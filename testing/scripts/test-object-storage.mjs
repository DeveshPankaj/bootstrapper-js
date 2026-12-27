// Object Storage: the kernel's S3-style service (platform.host.getObjectStorage(),
// src/kernel/object-storage.ts), its view in Files (objects://…) and the memory widget's row.
//   Part A drives the service from the page: buckets, puts (string, Blob, bytes, stream), listing
//   and pages, blobs shared by copies, moves, prefixes, deletes, counters, usage, events (here and
//   in another tab), progress and cancel, gc of orphans, data kept across a reload.
//   Part B drives Files: the sidebar section, buckets and folders, drags between the vfs and
//   storage both ways, drops from the computer, copy / cut / paste both ways, rename, delete,
//   Properties, the details pane, search, open, upload through the file picker, cancelling, keys
//   that can't be vfs names, buckets made and deleted; who can reach the service (modules and
//   first-party pages, not sandboxed ones); the memory widget.
// Usage: BASE_URL=http://localhost:8093 node testing/scripts/test-object-storage.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SHOTS = 'testing/screenshots';
mkdirSync(SHOTS, { recursive: true });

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
const MB = 1024 * 1024;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => { errors.push(String(e.message).slice(0, 200)); if (process.env.DEBUG_ERRORS) console.log('PAGEERROR', e.stack); });

// prompt / confirm / alert (Files uses the desktop's): answered from a queue, in order; anything
// unexpected is dismissed and recorded.
const answers = [];
const dialogs = [];
page.on('dialog', async (d) => {
  const next = answers.shift();
  dialogs.push({ type: d.type(), message: d.message(), answered: !!next });
  if (!next || next.accept === false) await d.dismiss();
  else await d.accept(next.text);
});
const answer = (...list) => { answers.push(...list); };

// Helpers in the page, as window.__ost.
const installHelpers = () => {
  const s = window.platform.host.getObjectStorage();
  const code = async (p) => { try { await p; return 'ok'; } catch (e) { return (e && (e.code || e.name)) || String(e); } };
  const blobsDir = async () => {
    const root = await navigator.storage.getDirectory();
    try { return await (await root.getDirectoryHandle('object-storage')).getDirectoryHandle('blobs'); } catch (_) { return null; }
  };
  const countBlobs = async () => {
    const dir = await blobsDir();
    if (!dir) return 0;
    let n = 0;
    for await (const [, shard] of dir.entries()) {
      if (shard.kind !== 'directory') continue;
      for await (const [name, f] of shard.entries()) if (f.kind === 'file' && /^[0-9a-f]{32}$/.test(name)) n++;
    }
    return n;
  };
  const text = async (b, k) => (await s.getObject(b, k)).body.text();
  const keys = async (b, prefix = '') => {
    const out = [];
    let token;
    do {
      const p = await s.listObjects(b, { prefix, continuationToken: token });
      out.push(...p.objects.map((o) => o.key));
      token = p.isTruncated ? p.nextContinuationToken : undefined;
    } while (token);
    return out;
  };
  const exists = async (b, k) => { try { await s.headObject(b, k); return true; } catch (e) { if (e.code === 'NoSuchKey') return false; throw e; } };
  const vfs = (p) => { const fs = window.platform.host.getFS(); try { return fs.statSync(p).isDirectory() ? 'dir' : String(fs.readFileSync(p)); } catch (_) { return null; } };
  window.__ost = { s, code, countBlobs, blobsDir, text, keys, exists, vfs };
};

const boot = async () => {
  await page.waitForSelector('.vfs-desktop-icon', { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#wos-background-spinner.active'), null, { timeout: 90000 });
  await page.waitForFunction(() => !!window.platform?.host?.getCommand('explorer'), null, { timeout: 60000 });
  await page.evaluate(installHelpers);
};

const closeAll = async () => {
  await page.evaluate(() => window.platform.host.callCommand('process.list').forEach((p) => window.platform.host.callCommand('process.kill', p.pid)));
  await sleep(400);
};

try {
  await page.goto(BASE + '/');
  await boot();

  // ══ Part A: the service ═══════════════════════════════════════════════════════════════════
  const a1 = await page.evaluate(() => ({
    supported: __ost.s.isSupported(),
    frozen: Object.isFrozen(__ost.s),
    same: window.platform.host.getObjectStorage() === __ost.s,
  }));
  check('the service is there, supported, frozen and shared', a1.supported && a1.frozen && a1.same, JSON.stringify(a1));

  const a2 = await page.evaluate(async () => {
    const { s, code } = __ost;
    const created = await s.createBucket('alpha');
    return {
      created,
      bad: await Promise.all(['Bad_Name', 'ab', '192.168.1.1', '-abc', 'abc-', 'a..b', 'x'.repeat(64), 'has space'].map((n) => code(s.createBucket(n)))),
      dup: await code(s.createBucket('alpha')),
      list: (await s.listBuckets()).map((b) => b.name),
      missing: await code(s.headBucket('no-such-bucket')),
    };
  });
  check('createBucket returns an empty bucket', a2.created.name === 'alpha' && a2.created.objects === 0 && a2.created.bytes === 0, JSON.stringify(a2.created));
  check('bucket names follow S3 rules', a2.bad.every((c) => c === 'InvalidBucketName'), JSON.stringify(a2.bad));
  check('a taken bucket name is BucketAlreadyExists', a2.dup === 'BucketAlreadyExists', a2.dup);
  check('listBuckets lists it; a missing bucket is NoSuchBucket', a2.list.includes('alpha') && a2.missing === 'NoSuchBucket', JSON.stringify(a2));

  const a3 = await page.evaluate(async () => {
    const { s, code, text, countBlobs } = __ost;
    const r = {};
    const str = await s.putObject('alpha', 'hello.txt', 'hi there');
    r.str = { size: str.size, type: str.contentType, text: await text('alpha', 'hello.txt') };
    r.blobType = (await s.putObject('alpha', 'img/dot.png', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))).contentType;
    await s.putObject('alpha', 'bytes.bin', new Uint8Array([1, 2, 3]).buffer);
    await s.putObject('alpha', 'view.bin', new Uint8Array([9, 8, 7, 6]).subarray(1, 3));
    const got = await s.getObject('alpha', 'bytes.bin');
    r.bytes = Array.from(new Uint8Array(await got.body.arrayBuffer()));
    r.view = Array.from(new Uint8Array(await (await s.getObject('alpha', 'view.bin')).body.arrayBuffer()));
    r.body = { isFile: got.body instanceof File, name: got.body.name, type: got.body.type };
    const chunks = ['one ', 'two ', 'three'];
    const stream = new ReadableStream({ pull(c) { const n = chunks.shift(); if (n) c.enqueue(new TextEncoder().encode(n)); else c.close(); } });
    const st = await s.putObject('alpha', 'stream.txt', stream);
    r.stream = { size: st.size, text: await text('alpha', 'stream.txt') };
    await s.putObject('alpha', 'meta.json', '{}', { metadata: { owner: 'test', note: 'x' }, contentType: 'application/json' });
    const head = await s.headObject('alpha', 'meta.json');
    r.meta = { metadata: head.metadata, type: head.contentType };
    r.ifNoneMatch = await code(s.putObject('alpha', 'hello.txt', 'again', { ifNoneMatch: '*' }));
    r.keptAfterRefusal = await text('alpha', 'hello.txt');
    r.badKeys = await Promise.all(['', 'a\u0001b', 'k'.repeat(1025), 'é'.repeat(513)].map((k) => code(s.putObject('alpha', k, 'x'))));
    r.longKeyOk = await code(s.putObject('alpha', 'k'.repeat(1024), 'x'));
    await s.deleteObject('alpha', 'k'.repeat(1024));
    r.badMeta = await code(s.putObject('alpha', 'm2', 'x', { metadata: { big: 'y'.repeat(3000) } }));
    r.missingBucket = await code(s.putObject('no-such-bucket', 'a', 'x'));
    r.missingKey = await code(s.getObject('alpha', 'nope.txt'));
    const before = await countBlobs();
    const e1 = (await s.headObject('alpha', 'hello.txt')).etag;
    await s.putObject('alpha', 'hello.txt', 'replaced');
    r.overwrite = { etagChanged: (await s.headObject('alpha', 'hello.txt')).etag !== e1, text: await text('alpha', 'hello.txt'), blobsSame: (await countBlobs()) === before };
    return r;
  });
  check('a string body round-trips, typed from its extension', a3.str.size === 8 && a3.str.text === 'hi there' && a3.str.type.startsWith('text/plain'), JSON.stringify(a3.str));
  check("a Blob keeps its own type; ArrayBuffer and views store their bytes", a3.blobType === 'image/png' && a3.bytes.join() === '1,2,3' && a3.view.join() === '8,7', JSON.stringify(a3));
  check('getObject gives a File named after the key', a3.body.isFile && a3.body.name === 'bytes.bin', JSON.stringify(a3.body));
  check('a ReadableStream body is stored whole', a3.stream.size === 13 && a3.stream.text === 'one two three', JSON.stringify(a3.stream));
  check('metadata and an explicit content type are kept', a3.meta.metadata.owner === 'test' && a3.meta.metadata.note === 'x' && a3.meta.type === 'application/json', JSON.stringify(a3.meta));
  check("ifNoneMatch '*' refuses to replace, and leaves the object", a3.ifNoneMatch === 'PreconditionFailed' && a3.keptAfterRefusal === 'hi there', JSON.stringify(a3));
  check('keys: empty, control characters and over 1024 bytes are InvalidKey; 1024 is fine', a3.badKeys.every((c) => c === 'InvalidKey') && a3.longKeyOk === 'ok', JSON.stringify([a3.badKeys, a3.longKeyOk]));
  check('metadata over 2 KB is refused', a3.badMeta !== 'ok', a3.badMeta);
  check('NoSuchBucket / NoSuchKey', a3.missingBucket === 'NoSuchBucket' && a3.missingKey === 'NoSuchKey', JSON.stringify([a3.missingBucket, a3.missingKey]));
  check('overwriting changes the etag and frees the old blob', a3.overwrite.etagChanged && a3.overwrite.text === 'replaced' && a3.overwrite.blobsSame, JSON.stringify(a3.overwrite));

  const a4 = await page.evaluate(async () => {
    const { s } = __ost;
    await s.createBucket('list-test');
    for (const k of ['docs/a.txt', 'docs/b.txt', 'docs/sub/c.txt', 'img/x.png', 'top.txt']) await s.putObject('list-test', k, k);
    const root = await s.listObjects('list-test', { delimiter: '/' });
    const docs = await s.listObjects('list-test', { prefix: 'docs/', delimiter: '/' });
    for (let i = 0; i < 25; i++) await s.putObject('list-test', `p/k${String(i).padStart(2, '0')}`, String(i));
    const pages = [];
    let token;
    do {
      const p = await s.listObjects('list-test', { prefix: 'p/', maxKeys: 7, continuationToken: token });
      pages.push({ n: p.objects.length, truncated: p.isTruncated, keys: p.objects.map((o) => o.key) });
      token = p.isTruncated ? p.nextContinuationToken : undefined;
    } while (token && pages.length < 10);
    const after = await s.listObjects('list-test', { prefix: 'p/', startAfter: 'p/k20' });
    return {
      root: { objects: root.objects.map((o) => o.key), prefixes: root.prefixes },
      docs: { objects: docs.objects.map((o) => o.key), prefixes: docs.prefixes },
      pages: pages.map((p) => [p.n, p.truncated]),
      joined: pages.flatMap((p) => p.keys),
      after: after.objects.map((o) => o.key),
    };
  });
  check('a delimiter groups folders at the top level', JSON.stringify(a4.root) === JSON.stringify({ objects: ['top.txt'], prefixes: ['docs/', 'img/'] }), JSON.stringify(a4.root));
  check('a prefix plus delimiter lists one folder', JSON.stringify(a4.docs) === JSON.stringify({ objects: ['docs/a.txt', 'docs/b.txt'], prefixes: ['docs/sub/'] }), JSON.stringify(a4.docs));
  const expectKeys = Array.from({ length: 25 }, (_, i) => `p/k${String(i).padStart(2, '0')}`);
  check('pages of 7 cover all 25 keys once, the last not truncated', JSON.stringify(a4.pages) === '[[7,true],[7,true],[7,true],[4,false]]' && JSON.stringify(a4.joined) === JSON.stringify(expectKeys), JSON.stringify(a4.pages));
  check('startAfter starts after that key', JSON.stringify(a4.after) === JSON.stringify(['p/k21', 'p/k22', 'p/k23', 'p/k24']), JSON.stringify(a4.after));

  const a5 = await page.evaluate(async () => {
    const { s, countBlobs } = __ost;
    const n0 = await countBlobs();
    const orig = await s.putObject('alpha', 'share/orig.bin', new Uint8Array(1024).fill(7));
    const n1 = await countBlobs();
    await new Promise((r) => setTimeout(r, 5));
    const copy = await s.copyObject('alpha', 'share/orig.bin', 'alpha', 'share/copy.bin');
    const n2 = await countBlobs();
    await s.deleteObject('alpha', 'share/orig.bin');
    const n3 = await countBlobs();
    const copyBytes = (await s.getObject('alpha', 'share/copy.bin')).body.size;
    const del = await s.deleteObject('alpha', 'share/copy.bin');
    const delAgain = await s.deleteObject('alpha', 'share/copy.bin');
    const n4 = await countBlobs();
    return { n0, n1, n2, n3, n4, sameEtag: copy.etag === orig.etag, newerCopy: copy.lastModified > orig.lastModified, copyBytes, del, delAgain };
  });
  check('a put adds one blob; a copy shares it', a5.n1 === a5.n0 + 1 && a5.n2 === a5.n1, JSON.stringify(a5));
  check('the blob stays while the copy refers to it', a5.n3 === a5.n1 && a5.copyBytes === 1024, JSON.stringify(a5));
  check('the last reference going removes the blob', a5.n4 === a5.n0, JSON.stringify(a5));
  check('a copy keeps the etag and gets a new lastModified', a5.sameEtag && a5.newerCopy, JSON.stringify(a5));
  check('deleteObject says whether it deleted something', a5.del.deleted === true && a5.delAgain.deleted === false, JSON.stringify([a5.del, a5.delAgain]));

  const a6 = await page.evaluate(async () => {
    const { s, code, keys, countBlobs } = __ost;
    const a = await s.putObject('alpha', 'mv/a.txt', 'move me');
    await new Promise((r) => setTimeout(r, 5));
    const n0 = await countBlobs();
    const b = await s.moveObject('alpha', 'mv/a.txt', 'alpha', 'mv/b.txt');
    const r = { keptEtag: b.etag === a.etag, keptTime: b.lastModified === a.lastModified, srcGone: await code(s.headObject('alpha', 'mv/a.txt')), blobsSame: (await countBlobs()) === n0 };
    for (const k of ['tree/x/', 'tree/x/1.txt', 'tree/x/2.txt', 'tree/x/deep/3.txt']) {
      await s.putObject('alpha', k, k.endsWith('/') ? '' : k, k.endsWith('/') ? { contentType: 'application/x-directory' } : {});
    }
    r.renamed = await s.movePrefix('alpha', 'tree/x/', 'alpha', 'tree/y/');
    r.afterRename = { x: await keys('alpha', 'tree/x/'), y: await keys('alpha', 'tree/y/') };
    r.intoItself = await code(s.movePrefix('alpha', 'tree/y/', 'alpha', 'tree/y/inner/'));
    r.copyOntoItself = await code(s.copyPrefix('alpha', 'tree/y/', 'alpha', 'tree/y/'));
    r.objectOntoItself = await code(s.copyObject('alpha', 'mv/b.txt', 'alpha', 'mv/b.txt'));
    await s.putObject('alpha', 'tree/z/1.txt', 'taken');
    try { await s.movePrefix('alpha', 'tree/y/', 'alpha', 'tree/z/', { ifNoneMatch: '*' }); r.conflict = 'no error'; }
    catch (e) { r.conflict = { code: e.code, conflicts: e.conflicts }; }
    r.afterConflict = await keys('alpha', 'tree/y/');
    await s.createBucket('beta');
    const n1 = await countBlobs();
    r.copied = await s.copyPrefix('alpha', 'tree/y/', 'beta', 'copied/');
    r.beta = await keys('beta');
    r.copyBlobsSame = (await countBlobs()) === n1;
    r.crossMove = await s.moveObject('alpha', 'mv/b.txt', 'beta', 'moved.txt').then((o) => `${o.bucket}/${o.key}`);
    return r;
  });
  check('moveObject keeps etag and lastModified, moves no data', a6.keptEtag && a6.keptTime && a6.srcGone === 'NoSuchKey' && a6.blobsSame, JSON.stringify(a6));
  check('movePrefix renames a folder with everything in it', a6.renamed.count === 4 && a6.afterRename.x.length === 0
    && JSON.stringify(a6.afterRename.y) === JSON.stringify(['tree/y/', 'tree/y/1.txt', 'tree/y/2.txt', 'tree/y/deep/3.txt']), JSON.stringify([a6.renamed, a6.afterRename]));
  check('moving a folder into itself and copying onto itself are refused', a6.intoItself === 'InvalidMove' && a6.copyOntoItself === 'InvalidMove' && a6.objectOntoItself === 'InvalidArgument', JSON.stringify([a6.intoItself, a6.copyOntoItself, a6.objectOntoItself]));
  check("ifNoneMatch '*' on a prefix lists the conflicts and moves nothing", a6.conflict.code === 'PreconditionFailed' && (a6.conflict.conflicts || []).includes('tree/z/1.txt') && a6.afterConflict.length === 4, JSON.stringify([a6.conflict, a6.afterConflict]));
  check('copyPrefix copies across buckets, sharing blobs', a6.copied.count === 4 && a6.beta.length === 4 && a6.beta.every((k) => k.startsWith('copied/')) && a6.copyBlobsSame, JSON.stringify([a6.copied, a6.beta]));
  check('moveObject across buckets', a6.crossMove === 'beta/moved.txt', a6.crossMove);

  const a7 = await page.evaluate(async () => {
    const { s, code, keys, countBlobs } = __ost;
    const r = {};
    r.delPrefix = await s.deletePrefix('alpha', 'tree/');
    r.treeLeft = await keys('alpha', 'tree/');
    r.delMany = await s.deleteObjects('alpha', ['hello.txt', 'stream.txt', 'not-there.txt']);
    r.notEmpty = await code(s.deleteBucket('beta'));
    const n0 = await countBlobs();
    r.betaObjects = (await s.headBucket('beta')).objects;
    await s.deleteBucket('beta', { force: true });
    r.betaGone = await code(s.headBucket('beta'));
    r.blobsFreed = n0 - (await countBlobs());
    const sum = async (b) => {
      let n = 0;
      let bytes = 0;
      let token;
      do {
        const p = await s.listObjects(b, { continuationToken: token });
        for (const o of p.objects) { n++; bytes += o.size; }
        token = p.isTruncated ? p.nextContinuationToken : undefined;
      } while (token);
      return { n, bytes };
    };
    r.counters = [];
    for (const b of await s.listBuckets()) r.counters.push({ name: b.name, objects: b.objects, bytes: b.bytes, real: await sum(b.name) });
    return r;
  });
  check('deletePrefix removes a folder tree', a7.delPrefix.count === 5 && a7.treeLeft.length === 0, JSON.stringify([a7.delPrefix, a7.treeLeft]));
  check('deleteObjects reports what it deleted', JSON.stringify([...a7.delMany.deleted].sort()) === '["hello.txt","stream.txt"]', JSON.stringify(a7.delMany));
  check('a bucket with objects is BucketNotEmpty; force deletes it and its blobs', a7.notEmpty === 'BucketNotEmpty' && a7.betaGone === 'NoSuchBucket' && a7.blobsFreed === a7.betaObjects && a7.betaObjects === 5, JSON.stringify(a7));
  check("every bucket's counters match its listing", a7.counters.every((c) => c.objects === c.real.n && c.bytes === c.real.bytes), JSON.stringify(a7.counters));

  const a8 = await page.evaluate(async () => {
    const { s } = __ost;
    const u0 = await s.usage();
    await s.putObject('alpha', 'big/5mb.bin', new Blob([new Uint8Array(5 * 1024 * 1024)]));
    const u1 = await s.usage();
    const buckets = await s.listBuckets();
    return { u0, u1, nBuckets: buckets.length, sumObjects: buckets.reduce((n, b) => n + b.objects, 0), sumBytes: buckets.reduce((n, b) => n + b.bytes, 0) };
  });
  check('usage() adds up the buckets', a8.u1.buckets === a8.nBuckets && a8.u1.objects === a8.sumObjects && a8.u1.bytes === a8.sumBytes, JSON.stringify(a8));
  check('usage().bytes grows by the size written', a8.u1.bytes - a8.u0.bytes === 5 * MB, JSON.stringify(a8));
  check("usage().disk is the browser's figure for the private file system", typeof a8.u1.disk === 'number' && a8.u1.disk >= 5 * MB, String(a8.u1.disk));

  // Events: subscribe() here, BroadcastChannel in another tab of this site.
  const page2 = await context.newPage();
  await page2.goto(BASE + '/public/mount/meta.json');
  await page2.evaluate(() => { window.__got = []; window.__ch = new BroadcastChannel('wos-object-storage'); window.__ch.onmessage = (e) => window.__got.push(e.data); });
  const evKey = (c) => `${c.kind}:${c.action}:${c.bucket}${c.keys ? ':' + c.keys.join(',') : ''}`;
  const a9 = await page.evaluate(async () => {
    const { s } = __ost;
    const got = [];
    const off = s.subscribe((c) => got.push(c));
    await s.createBucket('ev-test');
    await s.putObject('ev-test', 'k1', 'x');
    await s.deleteObject('ev-test', 'k1');
    await s.deleteBucket('ev-test');
    off();
    await s.createBucket('ev-after');
    await s.deleteBucket('ev-after');
    await new Promise((r) => setTimeout(r, 50));
    return got;
  });
  const evExpected = ['bucket:create:ev-test', 'objects:put:ev-test:k1', 'objects:delete:ev-test:k1', 'bucket:delete:ev-test'];
  check('subscribe() reports each change, and nothing after unsubscribing', JSON.stringify(a9.map(evKey)) === JSON.stringify(evExpected), JSON.stringify(a9));
  const other = await until(() => page2.evaluate(() => (window.__got.length >= 6 ? window.__got : null)), 5000);
  check('another tab hears every change over BroadcastChannel', !!other && JSON.stringify(other.map(evKey)) === JSON.stringify([...evExpected, 'bucket:create:ev-after', 'bucket:delete:ev-after']), JSON.stringify(other));
  await page2.close();

  const a10 = await page.evaluate(async () => {
    const { s, code, countBlobs, exists } = __ost;
    const mb = 1024 * 1024;
    const body = new Blob(Array.from({ length: 64 }, () => new Uint8Array(mb)));
    const calls = [];
    const t0 = performance.now();
    const info = await s.putObject('alpha', 'big/64mb.bin', body, { onProgress: (w, t) => calls.push([w, t]) });
    const ms = Math.round(performance.now() - t0);
    const n0 = await countBlobs();
    const controller = new AbortController();
    let aborted = false;
    const abortCode = await code(s.putObject('alpha', 'big/aborted.bin', body, {
      signal: controller.signal,
      onProgress: (w) => { if (!aborted && w > 0) { aborted = true; controller.abort(); } },
    }));
    await new Promise((r) => setTimeout(r, 200));
    const r = {
      size: info.size, ms, calls: calls.length, first: calls[0], last: calls[calls.length - 1],
      monotonic: calls.every((c, i) => i === 0 || c[0] >= calls[i - 1][0]),
      abortCode, abortedExists: await exists('alpha', 'big/aborted.bin'), blobsAfterAbort: (await countBlobs()) - n0,
      preAborted: await code(s.putObject('alpha', 'big/pre.bin', 'x', { signal: AbortSignal.abort() })),
      preAbortedExists: await exists('alpha', 'big/pre.bin'),
    };
    const after = await s.getObject('alpha', 'big/64mb.bin');
    r.readBack = after.body.size;
    await s.deleteObject('alpha', 'big/64mb.bin');
    return r;
  });
  console.log(`      (64 MB put took ${a10.ms} ms, ${a10.calls} progress calls)`);
  check('a 64 MB put reports progress up to its size', a10.size === 64 * MB && a10.calls >= 2 && a10.last[0] === 64 * MB && a10.last[1] === 64 * MB && a10.monotonic && a10.readBack === 64 * MB, JSON.stringify(a10));
  check('cancelling a put rejects with Aborted and leaves no object or blob', a10.abortCode === 'Aborted' && !a10.abortedExists && a10.blobsAfterAbort === 0, JSON.stringify(a10));
  check('an already aborted signal writes nothing', a10.preAborted === 'Aborted' && !a10.preAbortedExists, JSON.stringify(a10));

  const a11 = await page.evaluate(async () => {
    const { s, countBlobs, blobsDir } = __ost;
    const n0 = await countBlobs();
    const dir = await blobsDir();
    const shard = await dir.getDirectoryHandle('ab', { create: true });
    const w = await (await shard.getFileHandle('ab' + '0'.repeat(30), { create: true })).createWritable();
    await w.write('orphan');
    await w.close();
    await shard.getFileHandle('notes.txt', { create: true }); // not a blob name: never touched
    const n1 = await countBlobs();
    const young = await s.gc();
    const res = await s.gc({ minAgeMs: 0 });
    const n2 = await countBlobs();
    let otherKept = true;
    try { await shard.getFileHandle('notes.txt'); } catch (_) { otherKept = false; }
    await shard.removeEntry('notes.txt').catch(() => {});
    return { n0, n1, n2, young: young.removed, removed: res.removed, otherKept };
  });
  check('gc() leaves a young orphan alone', a11.young === 0, JSON.stringify(a11));
  check('gc({minAgeMs: 0}) removes an unreferenced blob file, nothing in use, no other files', a11.n1 === a11.n0 + 1 && a11.removed >= 1 && a11.n2 === a11.n0 && a11.otherKept, JSON.stringify(a11));

  await page.evaluate(() => __ost.s.putObject('alpha', 'persist/p.txt', 'still here'));
  await page.reload();
  await boot();
  const a12 = await page.evaluate(async () => ({ text: await __ost.text('alpha', 'persist/p.txt'), buckets: (await __ost.s.listBuckets()).map((b) => b.name) }));
  check('objects and buckets are still there after a reload', a12.text === 'still here' && a12.buckets.includes('alpha') && a12.buckets.includes('list-test'), JSON.stringify(a12));

  // ══ Part B: Files ═════════════════════════════════════════════════════════════════════════
  await page.evaluate(async () => {
    const { s } = __ost;
    await s.createBucket('photos');
    await s.putObject('photos', 'hello-storage.txt', 'hello storage');
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    await s.putObject('photos', 'pics/dot.png', new Blob([png], { type: 'image/png' }));
    await s.putObject('photos', 'pics/b.txt', 'bee');
    const fs = window.platform.host.getFS();
    for (const d of ['/home/user1/ost', '/home/user1/ost/sub']) if (!fs.existsSync(d)) fs.mkdirSync(d);
    fs.writeFileSync('/home/user1/ost/up.txt', 'to upload');
    fs.writeFileSync('/home/user1/ost/sub/inner.txt', 'inner');
  });

  const filesFrame = () => until(async () => {
    for (const fr of page.frames()) {
      if (await fr.evaluate(() => !!document.querySelector('.file-explorer-body')).catch(() => false)) return fr;
    }
    return null;
  });
  // What the window shows: the location (storage URI or vfs folder) and its items.
  const shown = (fr) => fr.evaluate(() => {
    const main = document.querySelector('.dir-list > main');
    return {
      where: main?.dataset.storageUri ?? main?.dataset.dir ?? null,
      items: [...document.querySelectorAll('.dir-list .file-item')].map((el) => ({
        kind: el.dataset.kind || 'vfs', name: el.querySelector('.file-name')?.textContent.trim(), uri: el.dataset.uri,
      })),
      status: document.querySelector('.file-explorer-status')?.textContent,
      busy: !!document.querySelector('.file-explorer-status[data-transfer]'),
    };
  });
  const waitShown = (fr, where, names = [], gone = []) => until(async () => {
    const s = await shown(fr);
    if (s.where !== where || s.busy) return null;
    const have = s.items.map((i) => i.name);
    return names.every((n) => have.includes(n)) && !gone.some((n) => have.includes(n)) ? s : null;
  }, 15000);
  const idle = (fr) => until(async () => !(await shown(fr)).busy, 30000);
  // Synthetic drags (Playwright can't start an HTML5 drag inside a frame): source and target are
  // CSS selectors, or {name} for a vfs item by its name, or {nav} for a sidebar entry by label.
  const drag = (fr, source, target) => fr.evaluate(({ source, target }) => {
    const find = (t) => {
      if (typeof t === 'string') return document.querySelector(t);
      if (t.name) return [...document.querySelectorAll('.dir-list .file-item')].find((el) => el.querySelector('.file-name')?.textContent.trim() === t.name);
      if (t.nav) return [...document.querySelectorAll('.file-explorer-nav > div')].find((el) => el.textContent.trim().endsWith(t.nav));
      return null;
    };
    const src = find(source);
    const dst = find(target);
    if (!src || !dst) return { error: `missing ${src ? 'target' : 'source'}` };
    const dataTransfer = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
    const types = [...dataTransfer.types];
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    return { types };
  }, { source, target });
  // A right-click on an element (an item, or a corner of the background), then a menu entry.
  const rightClick = (fr, target, corner = false) => fr.evaluate(({ target, corner }) => {
    const el = typeof target === 'string'
      ? document.querySelector(target)
      : [...document.querySelectorAll('.dir-list .file-item')].find((e) => e.querySelector('.file-name')?.textContent.trim() === target.name);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2,
      clientX: corner ? r.right - 12 : r.left + r.width / 2, clientY: corner ? r.bottom - 12 : r.top + r.height / 2,
    }));
    return true;
  }, { target, corner });
  const menuEntries = () => page.evaluate(() => [...document.querySelectorAll('.contextmenu button')].map((b) => b.textContent.trim()));
  const menu = async (label) => {
    const btn = page.locator('.contextmenu button', { hasText: label }).first();
    await btn.waitFor({ timeout: 5000 });
    await btn.click();
  };
  const navTo = (fr, label) => fr.evaluate((label) => {
    const el = [...document.querySelectorAll('.file-explorer-nav > div')].find((e) => e.textContent.trim().endsWith(label));
    el?.click();
    return !!el;
  }, label);
  const dbl = (fr, target) => fr.evaluate((target) => {
    const el = typeof target === 'string'
      ? document.querySelector(target)
      : [...document.querySelectorAll('.dir-list .file-item')].find((e) => e.querySelector('.file-name')?.textContent.trim() === target.name);
    el?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    return !!el;
  }, target);
  const st = (b, k) => page.evaluate(({ b, k }) => __ost.text(b, k).catch((e) => e.code), { b, k });
  const vfs = (p) => page.evaluate((p) => __ost.vfs(p), p);

  // ── Opening objects:// ──────────────────────────────────────────────────────────────────
  await closeAll();
  await page.evaluate(() => window.platform.host.openWindow('explorer', 'objects://'));
  let fr = await filesFrame();
  let view = fr && await waitShown(fr, 'objects://', ['photos', 'alpha', 'list-test']);
  check('Files opens objects:// and lists the buckets', !!view && view.items.filter((i) => i.kind === 'bucket').length === 3, JSON.stringify(view));
  const side = fr && await fr.evaluate(() => ({
    titles: [...document.querySelectorAll('.nav-section-title')].map((e) => e.textContent),
    buckets: [...document.querySelectorAll('[data-storage-nav]')].map((e) => e.dataset.storageNav),
    crumbs: [...document.querySelectorAll('.breadcrumbs .crumb')].map((e) => e.textContent),
    createTitle: document.querySelector('[aria-label="create_new_folder"]')?.title,
    up: document.querySelector('[aria-label="up"]')?.className || '',
  }));
  check('the sidebar has an Object Storage section with each bucket', !!side && side.titles.includes('Object Storage') && JSON.stringify(side.buckets) === JSON.stringify(['', 'alpha', 'list-test', 'photos']), JSON.stringify(side));
  check('the path bar starts at Object Storage; the toolbar makes buckets here', !!side && side.crumbs[0] === 'cloud' && side.createTitle === 'create bucket', JSON.stringify(side));
  await page.screenshot({ path: `${SHOTS}/object-storage-buckets.png` });

  await dbl(fr, '.file-item[data-uri="objects://photos/"]');
  view = await waitShown(fr, 'objects://photos/', ['pics', 'hello-storage.txt']);
  check('double-clicking a bucket opens it: folders first, then objects', !!view && JSON.stringify(view.items.map((i) => `${i.kind}:${i.name}`)) === '["folder:pics","object:hello-storage.txt"]', JSON.stringify(view));
  check('the status bar counts the items', view?.status === '2 items', view?.status);
  const crumbs = await fr.evaluate(() => [...document.querySelectorAll('.breadcrumbs .crumb')].map((e) => e.textContent));
  check('the path bar shows the bucket', JSON.stringify(crumbs) === '["cloud","photos"]', JSON.stringify(crumbs));

  // ── New Folder (toolbar) ──────────────────────────────────────────────────────────────────
  answer({ text: 'notes' });
  await fr.locator('[aria-label="create_new_folder"]').click({ force: true });
  view = await waitShown(fr, 'objects://photos/', ['notes']);
  const marker = await page.evaluate(() => __ost.s.headObject('photos', 'notes/').then((o) => ({ size: o.size, type: o.contentType })).catch((e) => e.code));
  check('New Folder keeps an empty folder as a zero-byte marker', !!view && marker.size === 0 && marker.type === 'application/x-directory', JSON.stringify(marker));
  check('…and the folder shows', !!view?.items.find((i) => i.kind === 'folder' && i.name === 'notes'), JSON.stringify(view));

  // ── vfs → storage by dragging onto a bucket in the sidebar ───────────────────────────────
  await navTo(fr, 'Home');
  await waitShown(fr, '/home/user1', ['ost']);
  await dbl(fr, { name: 'ost' });
  await waitShown(fr, '/home/user1/ost', ['up.txt', 'sub']);
  let d = await drag(fr, { name: 'up.txt' }, '[data-storage-nav="photos"]');
  await until(() => page.evaluate(() => __ost.exists('photos', 'up.txt')));
  await idle(fr);
  check('dragging a vfs file onto a bucket moves it there', !d.error && (await st('photos', 'up.txt')) === 'to upload' && (await vfs('/home/user1/ost/up.txt')) === null, JSON.stringify(d));
  d = await drag(fr, { name: 'sub' }, '[data-storage-nav="photos"]');
  await until(() => page.evaluate(() => __ost.exists('photos', 'sub/inner.txt')));
  await idle(fr);
  const subKeys = await page.evaluate(() => __ost.keys('photos', 'sub/'));
  check('a vfs folder moves with its contents and a folder marker', JSON.stringify(subKeys) === '["sub/","sub/inner.txt"]' && (await vfs('/home/user1/ost/sub')) === null, JSON.stringify(subKeys));
  view = await waitShown(fr, '/home/user1/ost', [], ['up.txt', 'sub']);
  check('the vfs folder no longer shows them', !!view, JSON.stringify(await shown(fr)));

  // ── storage → vfs by dragging onto Home ───────────────────────────────────────────────────
  await navTo(fr, 'photos');
  await waitShown(fr, 'objects://photos/', ['hello-storage.txt', 'up.txt', 'sub']);
  d = await drag(fr, '.file-item[data-uri="objects://photos/hello-storage.txt"]', { nav: 'Home' });
  // The mounted path rides along for other apps' drop targets; Files reads the storage URIs first,
  // so the drop below still moves the object out of storage.
  check('a storage drag carries the storage URIs (and the mounted path)', !d.error && d.types.includes('application/x-wos-objects') && d.types.includes('application/x-vfs-path'), JSON.stringify(d));
  await until(async () => (await vfs('/home/user1/hello-storage.txt')) === 'hello storage');
  await idle(fr);
  check('dragging an object onto Home moves it into the vfs', (await vfs('/home/user1/hello-storage.txt')) === 'hello storage' && (await st('photos', 'hello-storage.txt')) === 'NoSuchKey');
  view = await waitShown(fr, 'objects://photos/', [], ['hello-storage.txt']);
  check('…and it leaves the bucket view', !!view, JSON.stringify(await shown(fr)));

  // ── Drops from the computer ─────────────────────────────────────────────────────────────
  await fr.evaluate(() => {
    const main = document.querySelector('main[data-storage-uri="objects://photos/"]');
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['dropped from the computer'], 'dropped.txt', { type: 'text/plain' }));
    main.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await until(() => page.evaluate(() => __ost.exists('photos', 'dropped.txt')));
  await idle(fr);
  check('a file dropped from the computer is uploaded', (await st('photos', 'dropped.txt')) === 'dropped from the computer');
  await fr.evaluate(() => {
    // A folder from the computer: webkitGetAsEntry needs a real OS drag, so the items are stand-ins.
    // Like the real API, they call back asynchronously.
    const nested = new File(['nested file content'], 'nested.txt', { type: 'text/plain' });
    const later = (fn) => setTimeout(fn, 0);
    const fileEntry = { isDirectory: false, isFile: true, name: 'nested.txt', file: (ok) => later(() => ok(nested)) };
    const dirEntry = {
      isDirectory: true, isFile: false, name: 'dropped-folder',
      createReader: () => {
        let done = false;
        return { readEntries: (ok) => { const batch = done ? [] : [fileEntry]; done = true; later(() => ok(batch)); } };
      },
    };
    const dataTransfer = new DataTransfer();
    Object.defineProperty(dataTransfer, 'items', { value: [{ kind: 'file', webkitGetAsEntry: () => dirEntry }] });
    const main = document.querySelector('main[data-storage-uri="objects://photos/"]');
    main.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await until(() => page.evaluate(() => __ost.exists('photos', 'dropped-folder/nested.txt')));
  await idle(fr);
  const droppedKeys = await page.evaluate(() => __ost.keys('photos', 'dropped-folder/'));
  check('a folder dropped from the computer keeps its layout', JSON.stringify(droppedKeys) === '["dropped-folder/","dropped-folder/nested.txt"]', JSON.stringify(droppedKeys));

  // ── Cancelling an upload from the status bar ─────────────────────────────────────────────
  const blobsBeforeCancel = await page.evaluate(() => __ost.countBlobs());
  const cancelledAt = await fr.evaluate(() => {
    const chunk = new Uint8Array(8 * 1024 * 1024);
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(Array.from({ length: 48 }, () => chunk), 'huge.bin')); // 384 MB
    const main = document.querySelector('main[data-storage-uri="objects://photos/"]');
    const clicked = new Promise((resolve) => {
      const end = Date.now() + 20000;
      const tick = () => {
        const label = document.querySelector('.transfer-label')?.textContent || '';
        if (/huge\.bin.*%/.test(label)) { document.querySelector('.transfer-cancel').click(); resolve(label); return; }
        if (Date.now() > end) { resolve(null); return; }
        setTimeout(tick, 5);
      };
      tick();
    });
    main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    return clicked;
  });
  await idle(fr);
  check('the status bar shows an upload with its progress', !!cancelledAt && /^Upload: huge\.bin — \d+%$/.test(cancelledAt), String(cancelledAt));
  check('Cancel stops it: no object, no blob left behind', (await st('photos', 'huge.bin')) === 'NoSuchKey' && (await page.evaluate(() => __ost.countBlobs())) === blobsBeforeCancel);

  // ── Copy and paste inside storage (no data copied) ──────────────────────────────────────
  view = await waitShown(fr, 'objects://photos/', ['dropped.txt', 'dropped-folder']);
  const blobs0 = await page.evaluate(() => __ost.countBlobs());
  await rightClick(fr, '.file-item[data-uri="objects://photos/dropped.txt"]');
  const objectMenu = await until(async () => { const m = await menuEntries(); return m.length ? m : null; }, 5000);
  check("an object's menu", JSON.stringify(objectMenu) === JSON.stringify(['Edit', 'Open', 'Download', 'Rename', 'Copy', 'Cut', 'Properties', 'Delete']), JSON.stringify(objectMenu));
  await menu(/^Copy$/);
  await dbl(fr, '.file-item[data-uri="objects://photos/notes/"]');
  await waitShown(fr, 'objects://photos/notes/');
  await rightClick(fr, 'main[data-storage-uri="objects://photos/notes/"]', true);
  const bgMenu = await until(async () => { const m = await menuEntries(); return m.length ? m : null; }, 5000);
  check("a bucket folder's background menu", JSON.stringify(bgMenu) === JSON.stringify(['Paste "dropped.txt"', 'New Folder', 'New File', 'Upload Files…', 'Upload Folder…', 'Open Folder in Notepad']), JSON.stringify(bgMenu));
  await menu(/^Paste "dropped\.txt"$/);
  view = await waitShown(fr, 'objects://photos/notes/', ['dropped.txt']);
  check('Paste copies into a folder, and the original stays', !!view && (await st('photos', 'notes/dropped.txt')) === 'dropped from the computer' && (await st('photos', 'dropped.txt')) === 'dropped from the computer');
  await navTo(fr, 'photos');
  await waitShown(fr, 'objects://photos/', ['dropped.txt']);
  await rightClick(fr, 'main[data-storage-uri="objects://photos/"]', true);
  await menu(/^Paste "dropped\.txt"$/);
  view = await waitShown(fr, 'objects://photos/', ['dropped copy.txt']);
  check('pasting into the same folder makes "dropped copy.txt"', !!view && (await st('photos', 'dropped copy.txt')) === 'dropped from the computer', JSON.stringify(await shown(fr)));
  check('copies share the blob: no new data was written', (await page.evaluate(() => __ost.countBlobs())) === blobs0);

  // ── Rename, Delete, Properties, details ─────────────────────────────────────────────────
  answer({ text: 'renamed.txt' });
  await rightClick(fr, '.file-item[data-uri="objects://photos/dropped copy.txt"]');
  await menu(/^Rename$/);
  view = await waitShown(fr, 'objects://photos/', ['renamed.txt'], ['dropped copy.txt']);
  check('Rename', !!view && (await st('photos', 'renamed.txt')) === 'dropped from the computer' && (await st('photos', 'dropped copy.txt')) === 'NoSuchKey');
  answer({ text: 'pics2' });
  await rightClick(fr, '.file-item[data-uri="objects://photos/pics/"]');
  await menu(/^Rename$/);
  view = await waitShown(fr, 'objects://photos/', ['pics2'], ['pics']);
  const pics2 = await page.evaluate(() => __ost.keys('photos', 'pics2/'));
  check('renaming a folder moves everything in it', !!view && JSON.stringify(pics2) === '["pics2/b.txt","pics2/dot.png"]', JSON.stringify(pics2));
  answer({ accept: true });
  await rightClick(fr, '.file-item[data-uri="objects://photos/renamed.txt"]');
  await menu(/^Delete$/);
  view = await waitShown(fr, 'objects://photos/', [], ['renamed.txt']);
  check('Delete asks, then deletes', !!view && (await st('photos', 'renamed.txt')) === 'NoSuchKey' && dialogs.some((x) => x.type === 'confirm' && x.message.includes('renamed.txt')));

  await rightClick(fr, '.file-item[data-uri="objects://photos/dropped.txt"]');
  await menu(/^Properties$/);
  const props = await until(() => fr.evaluate(() => {
    const rows = [...document.querySelectorAll('.explorer-modal tr')].map((tr) => [tr.children[0]?.textContent, tr.children[1]?.textContent]);
    return rows.length > 3 ? Object.fromEntries(rows) : null;
  }), 5000);
  const head = await page.evaluate(() => __ost.s.headObject('photos', 'dropped.txt'));
  check('Properties shows the key, type, size and etag', !!props && props.Key === 'dropped.txt' && props.ETag === head.etag && props.Type === 'text/plain' && props.Kind === 'Object', JSON.stringify(props));
  await page.screenshot({ path: `${SHOTS}/object-storage-properties.png` });
  await fr.evaluate(() => document.querySelector('.explorer-modal-overlay')?.click());

  await fr.locator('[aria-label="details"]').click({ force: true });
  await fr.evaluate(() => document.querySelector('.file-item[data-uri="objects://photos/dropped.txt"]')?.click());
  const details = await until(() => fr.evaluate(() => {
    const pane = document.querySelector('[data-storage-details="objects://photos/dropped.txt"]');
    const rows = pane ? [...pane.querySelectorAll('.details-row')].map((r) => [r.children[0].textContent, r.children[1].textContent]) : [];
    return rows.length ? Object.fromEntries(rows) : null;
  }), 5000);
  check('the details pane describes the selected object, with its path in the mount', !!details && details.Key === 'dropped.txt' && details.Location === 'objects://photos/' && details.Path === '/mnt/objects/photos/dropped.txt', JSON.stringify(details));
  await fr.evaluate(() => document.querySelector('.file-item[data-uri="objects://photos/pics2/"]')?.click());
  const folderDetails = await until(() => fr.evaluate(() => {
    const pane = document.querySelector('[data-storage-details="objects://photos/pics2/"]');
    const rows = pane ? [...pane.querySelectorAll('.details-row')].map((r) => [r.children[0].textContent, r.children[1].textContent]) : [];
    return rows.length ? Object.fromEntries(rows) : null;
  }), 5000);
  check('…and a folder: its object count', !!folderDetails && folderDetails.Kind === 'Folder' && folderDetails.Contents === '2 objects', JSON.stringify(folderDetails));
  await page.screenshot({ path: `${SHOTS}/object-storage-bucket.png` });
  await fr.locator('[aria-label="details"]').click({ force: true });

  // ── Search, and opening an object ───────────────────────────────────────────────────────
  await fr.locator('[aria-label="search"]').click({ force: true });
  await fr.locator('.explorer-search-input').fill('nested');
  const results = await until(() => fr.evaluate(() => {
    const r = [...document.querySelectorAll('.explorer-search-result')].map((e) => e.querySelector('.result-path')?.textContent);
    return r.length ? r : null;
  }), 8000);
  check('search finds keys in the bucket', JSON.stringify(results) === '["objects://photos/dropped-folder/nested.txt"]', JSON.stringify(results));
  const before = await page.evaluate(() => [...document.querySelectorAll('.window[data-name]')].map((w) => w.dataset.name));
  await fr.evaluate(() => document.querySelector('.explorer-search-result')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  const opened = await until(async () => {
    const now = await page.evaluate(() => [...document.querySelectorAll('.window[data-name]')].map((w) => w.dataset.name));
    return now.length > before.length ? now : null;
  }, 10000);
  check('opening an object opens its file in the mount in its viewer, with no copy in /tmp',
    !!opened && (await vfs('/mnt/objects/photos/dropped-folder/nested.txt')) === 'nested file content' && (await vfs('/tmp/object-storage')) === null,
    JSON.stringify(opened));
  await closeAll();

  // ── Upload through the file picker (toolbar) ────────────────────────────────────────────
  await page.evaluate(() => window.platform.host.openWindow('explorer', 'objects://photos/notes'));
  fr = await filesFrame();
  view = fr && await waitShown(fr, 'objects://photos/notes/', ['dropped.txt']);
  check('openWindow with a folder URI without the slash opens the folder', !!view, JSON.stringify(fr && await shown(fr)));
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 8000 }),
    fr.locator('[aria-label="upload"]').click({ force: true }),
  ]);
  await chooser.setFiles([
    { name: 'picked.txt', mimeType: 'text/plain', buffer: Buffer.from('picked from the computer') },
    { name: 'picked2.txt', mimeType: 'text/plain', buffer: Buffer.from('second') },
  ]);
  view = await waitShown(fr, 'objects://photos/notes/', ['picked.txt', 'picked2.txt']);
  check('Upload (toolbar) puts the picked files in the folder', !!view && (await st('photos', 'notes/picked.txt')) === 'picked from the computer' && (await st('photos', 'notes/picked2.txt')) === 'second');

  // ── Copy and cut / paste between storage and the vfs ────────────────────────────────────
  await rightClick(fr, '.file-item[data-uri="objects://photos/notes/picked.txt"]');
  await menu(/^Copy$/);
  await navTo(fr, 'Home');
  await waitShown(fr, '/home/user1', ['ost']);
  await dbl(fr, { name: 'ost' });
  await waitShown(fr, '/home/user1/ost');
  await rightClick(fr, 'main[data-dir="/home/user1/ost"]', true);
  await menu(/^Paste "picked\.txt"/);
  view = await waitShown(fr, '/home/user1/ost', ['picked.txt']);
  check('Copy in storage, Paste in a vfs folder', !!view && (await vfs('/home/user1/ost/picked.txt')) === 'picked from the computer' && (await st('photos', 'notes/picked.txt')) === 'picked from the computer');
  await rightClick(fr, { name: 'picked.txt' });
  await menu(/^Cut$/);
  await navTo(fr, 'photos');
  await waitShown(fr, 'objects://photos/', ['notes']);
  await rightClick(fr, 'main[data-storage-uri="objects://photos/"]', true);
  await menu(/^Paste "picked\.txt"/);
  view = await waitShown(fr, 'objects://photos/', ['picked.txt']);
  check('Cut in the vfs, Paste in storage moves the file', !!view && (await st('photos', 'picked.txt')) === 'picked from the computer' && (await vfs('/home/user1/ost/picked.txt')) === null);

  // ── Keys that can't be vfs names stay in storage ────────────────────────────────────────
  await page.evaluate(async () => {
    await __ost.s.putObject('photos', 'unsafe/../../escape.txt', 'must not land');
    await __ost.s.putObject('photos', 'etc/x.txt', 'kernel-owned');
  });
  view = await waitShown(fr, 'objects://photos/', ['unsafe', 'etc']);
  d = await drag(fr, '.file-item[data-uri="objects://photos/unsafe/"]', { nav: 'Home' });
  await sleep(800);
  await idle(fr);
  check("a key with '..' is skipped and stays in storage", (await vfs('/home/escape.txt')) === null && (await vfs('/home/user1/unsafe')) === null
    && (await st('photos', 'unsafe/../../escape.txt')) === 'must not land', JSON.stringify(d));
  answer({ accept: true }); // "etc" already exists in / : merge
  d = await drag(fr, '.file-item[data-uri="objects://photos/etc/"]', { nav: 'Root' });
  await sleep(800);
  await idle(fr);
  check('a key that would land on a kernel-owned path is skipped and stays', (await vfs('/etc/x.txt')) === null && (await st('photos', 'etc/x.txt')) === 'kernel-owned', JSON.stringify(dialogs.slice(-1)));
  const toasts = await page.evaluate(() => document.body.innerText);
  check('the notice says what was skipped', /skipped/.test(toasts), '');

  // ── Buckets made and deleted in Files ───────────────────────────────────────────────────
  await navTo(fr, 'All Buckets');
  await waitShown(fr, 'objects://', ['photos']);
  answer({ text: 'Bad Name' }, { accept: true });
  await rightClick(fr, 'main[data-storage-uri="objects://"]', true);
  await menu(/^New Bucket…$/);
  await until(async () => dialogs.some((x) => x.type === 'alert' && x.message.startsWith('Could not create the bucket')), 5000);
  check('an invalid bucket name is refused with a message', dialogs.some((x) => x.type === 'alert' && x.message.startsWith('Could not create the bucket')), JSON.stringify(dialogs.slice(-2)));
  answer({ text: 'tmp-bucket' });
  await rightClick(fr, 'main[data-storage-uri="objects://"]', true);
  await menu(/^New Bucket…$/);
  view = await waitShown(fr, 'objects://', ['tmp-bucket']);
  const inSide = await until(() => fr.evaluate(() => !!document.querySelector('[data-storage-nav="tmp-bucket"]')), 5000);
  check('New Bucket… adds it to the grid and the sidebar', !!view && !!inSide);
  answer({ accept: true });
  await rightClick(fr, '.file-item[data-uri="objects://tmp-bucket/"]');
  await menu(/^Delete Bucket$/);
  view = await waitShown(fr, 'objects://', [], ['tmp-bucket']);
  const goneSide = await until(() => fr.evaluate(() => !document.querySelector('[data-storage-nav="tmp-bucket"]')), 5000);
  check('Delete Bucket asks, then removes it from the grid and the sidebar', !!view && !!goneSide && dialogs.some((x) => x.message === 'Delete the empty bucket "tmp-bucket"?'));

  await navTo(fr, 'list-test');
  await waitShown(fr, 'objects://list-test/', ['docs']);
  await page.evaluate(() => __ost.s.deleteBucket('list-test', { force: true }));
  view = await waitShown(fr, 'objects://', ['photos'], ['list-test']);
  check('a bucket deleted elsewhere while shown sends the window to All Buckets', !!view, JSON.stringify(await shown(fr)));

  // ── Who can reach the service ───────────────────────────────────────────────────────────
  await closeAll();
  const frameWith = (selector) => until(async () => {
    for (const f of page.frames()) if (await f.evaluate((sel) => !!document.querySelector(sel), selector).catch(() => false)) return f;
    return null;
  }, 20000);
  const fromModule = await page.evaluate(async () => {
    const s = window.platform.host.getModulePlatform('001-core.layout')?.host.getObjectStorage();
    return { same: s === __ost.s, buckets: s ? (await s.listBuckets()).map((b) => b.name) : null };
  });
  check('compiled modules get the same service', fromModule.same && fromModule.buckets.includes('photos'), JSON.stringify(fromModule));
  await page.evaluate(() => window.platform.host.openWindow('ui.settings'));
  const settings = await frameWith('.settings-page-title');
  const fromPage = settings && await settings.evaluate(async () => {
    const s = window.platform?.host?.getObjectStorage?.();
    return s ? (await s.listBuckets()).map((b) => b.name) : null;
  });
  check('a first-party page gets it through window.platform', !!fromPage && fromPage.includes('photos'), JSON.stringify(fromPage));
  await page.evaluate(() => {
    const p = '/home/user1/ost/page.html';
    window.platform.host.getFS().writeFileSync(p, '<!doctype html><title>Sandboxed</title><p id="ost-sandbox">hi</p>');
    window.platform.host.exec(window.platform, p);
  });
  const sandboxed = await frameWith('#ost-sandbox');
  const fromSandbox = sandboxed && await sandboxed.evaluate(async () => {
    const name = async (f) => { try { await f(); return 'allowed'; } catch (e) { return e.name; } };
    let top = 'allowed';
    try { void window.top.platform.host; } catch (e) { top = e.name; }
    return {
      platform: typeof window.platform, top,
      opfs: await name(() => navigator.storage.getDirectory()),
      idb: await name(() => new Promise((ok, no) => { const r = indexedDB.open('wos-object-storage'); r.onsuccess = ok; r.onerror = () => no(r.error); })),
    };
  });
  check('a sandboxed page reaches neither the service nor its data', !!fromSandbox && fromSandbox.platform === 'undefined' && fromSandbox.top === 'SecurityError'
    && fromSandbox.opfs === 'SecurityError' && fromSandbox.idb === 'SecurityError', JSON.stringify(fromSandbox));

  // ── The memory widget ───────────────────────────────────────────────────────────────────
  await closeAll();
  const widget = await until(() => page.evaluate(async () => {
    const section = document.querySelector('.widget-memory-section[data-role="object-storage"]');
    if (!section || section.hidden) return null;
    const value = section.querySelector('.widget-memory-value');
    return { label: section.querySelector('.widget-memory-label')?.textContent, value: value?.textContent, title: value?.title };
  }), 15000);
  check('the memory widget shows Object Storage with its size', !!widget && widget.label === 'Object Storage' && /^\d+(\.\d+)? (B|KB|MB|GB)$/.test(widget.value) && widget.title === 'On disk, as the browser reports it', JSON.stringify(widget));
  const subOk = await until(() => page.evaluate(async () => {
    const sub = document.querySelector('.widget-memory-section[data-role="object-storage"] .widget-memory-sub');
    const u = await __ost.s.usage();
    const n = (k, w) => `${k.toLocaleString()} ${w}${k !== 1 ? 's' : ''}`;
    return sub?.textContent === `${n(u.objects, 'object')} in ${n(u.buckets, 'bucket')}`;
  }), 12000);
  check('…and how many objects in how many buckets', !!subOk, JSON.stringify(widget));
  // Unmoved widgets stack: none overlaps the next, however tall the memory widget is now.
  const overlaps = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.widgets-panel .widget')].map((el) => ({ name: el.dataset.widget, r: el.getBoundingClientRect() }));
    const out = [];
    for (const a of cards) for (const b of cards) {
      if (a === b || a.name > b.name) continue;
      if (a.r.left < b.r.right && b.r.left < a.r.right && a.r.top < b.r.bottom && b.r.top < a.r.bottom) out.push(`${a.name}/${b.name}`);
    }
    return { out, cards: cards.map((c) => `${c.name}@${Math.round(c.r.top)}+${Math.round(c.r.height)}`) };
  });
  check('the widgets down the right edge no longer overlap', overlaps.out.length === 0, JSON.stringify(overlaps));
  const box = await page.locator('.widget[data-widget="memory"]').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }).catch(() => null);
  if (box && box.width > 0) await page.screenshot({ path: `${SHOTS}/object-storage-widget.png`, clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 8), width: box.width + 16, height: box.height + 16 } });

  const unexpected = dialogs.filter((x) => !x.answered);
  check('no unexpected dialogs', unexpected.length === 0, JSON.stringify(unexpected));
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL  (exception)', e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n') : e);
  await page.screenshot({ path: `${SHOTS}/object-storage-failure.png` }).catch(() => {});
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
