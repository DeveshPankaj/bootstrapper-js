// TODO 1F.4 / audit APP-8 — TOTP Auth keeps no secret where other apps can read it. Accounts
// live only in an encrypted vault in its own data dir (/home/user1/.local/share/totp-auth/
// vault.json, AES-256-GCM, key from the user's passphrase). Plaintext from older versions
// (localStorage `totp_entries`, /home/user1/.totp-accounts.json, accounts.json) is encrypted
// into the vault once, then deleted; nothing is written to localStorage (also not when the page
// has no platform); startup doesn't wait on the (unregistered) IPC bus; account names render
// as text.
//
// Run: node testing/scripts/security/verify-viewers-totp.mjs   (OS dev server on :8080)
// Exit code: 0 = all checks pass, 1 = a check failed.
import { launch, installApp, bootReady, addFrame, check, finish, sleep, pollFor, closeAllWindows, findFrame, pwnedKeys, writeFiles } from './verify-viewers-lib.mjs';

const DATA = '/home/user1/.local/share/totp-auth';
const VAULT = DATA + '/vault.json';
const PLAIN = DATA + '/accounts.json';
const LEGACY = '/home/user1/.totp-accounts.json';
const S1 = 'JBSWY3DPEHPK3PXP', S2 = 'GEZDGNBVGY3TQOJQ', S3 = 'MFRGGZDFMZTWQ2LK';
const PASS = 'verify viewers totp';
const lsEntries = [{ name: 'LS acct <img src=x onerror=top.__pwned_totp1=1>', secret: S1 }, { name: 'VFS acct', secret: S2 }];
const vfsEntries = [{ name: 'VFS acct', secret: S2 }, { name: '<img src=x onerror=top.__pwned_totp2=1>', secret: S1 }];

const browser = await launch();
const context = await browser.newContext();
try {
  const page = await bootReady(context);
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.evaluate((v) => localStorage.setItem('totp_entries', v), JSON.stringify(lsEntries));
  await writeFiles(page, { [LEGACY]: JSON.stringify(vfsEntries) });

  await installApp(page, 'totp-auth'); // not preinstalled
  const open = async (selector) => {
    const t0 = Date.now();
    await page.evaluate(() => window.platform.host.exec(window.platform, '/opt/apps/totp-auth/main.html'));
    const f = await findFrame(page, { urlPart: 'totp-auth/main.html', selector, timeout: 20000 });
    return { f, ms: Date.now() - t0 };
  };
  const cards = (f) => f.evaluate(() => [...document.querySelectorAll('.row')].map((c) => ({ name: c.querySelector('.issuer').textContent, code: c.querySelector('.code').textContent.replace(/\s/g, '') })));
  const disk = () => page.evaluate(({ VAULT, PLAIN, LEGACY }) => {
    const read = (p) => (window.fs.existsSync(p) ? window.fs.readFileSync(p, 'utf8') : null);
    return { vault: read(VAULT), plain: read(PLAIN), legacy: read(LEGACY) };
  }, { VAULT, PLAIN, LEGACY });
  const lsDump = () => page.evaluate(() => Object.keys(localStorage).map((k) => k + '=' + localStorage.getItem(k)).join('\n'));
  const unlock = async (f) => {
    await f.fill('#unlock-pass', PASS, { force: true });
    await f.press('#unlock-pass', 'Enter');
    return pollFor(() => f.evaluate(() => !!document.querySelector('#screen-main')), 20000);
  };

  let { f, ms } = await open('#screen-setup');
  check('opens without waiting on the IPC bus', !!f && ms < 15000, `${ms} ms`);
  if (!f) throw new Error('totp frame not found');
  check('first run asks for a passphrase and names the 3 unencrypted accounts', /3 accounts are stored unencrypted/.test(await f.locator('#setup-migrate').textContent().catch(() => '')));
  await f.fill('#setup-pass', PASS, { force: true });
  await f.fill('#setup-again', PASS, { force: true });
  await f.press('#setup-again', 'Enter'); // (the dock can still be peeking over the button right after the window opens)
  check('setup encrypts them and shows the list', !!(await pollFor(() => f.evaluate(() => document.querySelectorAll('.row').length === 3), 20000)));
  await sleep(1200);
  let c = await cards(f);
  check('legacy accounts merged once and de-duplicated (3 accounts)', c.length === 3, c.map((x) => x.name));
  check('account names rendered as text', c.some((x) => x.name === vfsEntries[1].name) && c.some((x) => x.name === lsEntries[0].name), c.map((x) => x.name));
  check('codes generated (6 digits)', c.every((x) => /^\d{6}$/.test(x.code)), c.map((x) => x.code));
  check('no markup from names in the page', await f.evaluate(() => !document.querySelector('.row img')));
  let d = await disk();
  check('vault written in the app data dir', !!d.vault && JSON.parse(d.vault).format === 'wos-totp-vault');
  check('the vault holds no secret and no account name in the clear', !!d.vault && ![S1, S2, 'VFS acct', 'LS acct'].some((s) => d.vault.includes(s)));
  check('localStorage copy deleted', await page.evaluate(() => localStorage.getItem('totp_entries') === null));
  check('legacy plaintext file deleted once encrypted', d.legacy === null && d.plain === null);

  // Add + delete through the UI; nothing reaches localStorage or a plaintext file.
  await f.click('#add', { force: true });
  await pollFor(() => f.locator('#add-issuer').count(), 3000);
  await f.fill('#add-issuer', 'Added acct', { force: true });
  await f.fill('#add-secret', S3, { force: true });
  await pollFor(() => f.evaluate(() => !document.getElementById('add-submit').disabled), 3000);
  await f.click('#add-submit', { force: true });
  check('adding an account shows it', !!(await pollFor(() => f.evaluate(() => document.querySelectorAll('.row').length === 4), 8000)));
  d = await disk();
  check('the added secret is not on disk in the clear', !d.vault.includes(S3) && d.plain === null);
  check('no secret written to localStorage', !(await lsDump()).includes(S3) && !(await lsDump()).includes(S1), (await lsDump()).slice(0, 200));
  await f.locator('.row', { hasText: 'VFS acct' }).first().locator('.row-more').click({ force: true });
  await f.locator('.menu button', { hasText: 'Delete' }).first().click({ force: true });
  await pollFor(() => f.locator('.dialog .btn.danger').count(), 3000);
  await f.click('.dialog .btn.danger', { force: true });
  check('deleting an account shows it gone', !!(await pollFor(() => f.evaluate(() => document.querySelectorAll('.row').length === 3), 8000)));

  // Reopen: locked; with the passphrase, the accounts are there and the legacy data isn't back.
  await closeAllWindows(page);
  ({ f } = await open('#screen-locked'));
  check('reopened: locked until the passphrase is entered', !!f && await f.evaluate(() => !document.querySelector('.row')));
  check('the passphrase unlocks it', !!(await unlock(f)));
  await sleep(1200);
  c = await cards(f);
  check('reopened: accounts persisted, deleted one not re-imported', c.length === 3 && !c.some((x) => x.name === 'VFS acct') && c.some((x) => x.name === 'Added acct'), c.map((x) => x.name));

  // An older copy of the app writes plaintext again: the next unlock takes it in and deletes it.
  await writeFiles(page, { [PLAIN]: JSON.stringify([{ name: 'Stale acct', secret: S3.replace('M', 'N') }]) });
  await closeAllWindows(page);
  ({ f } = await open('#screen-locked'));
  await unlock(f);
  check('plaintext written later is moved into the vault on unlock', !!(await pollFor(() => f.evaluate(() => [...document.querySelectorAll('.row .issuer')].some((e) => e.textContent === 'Stale acct')), 8000)));
  check('…and deleted', (await disk()).plain === null);

  // Control: an account name is a live payload as markup.
  await f.evaluate((h) => document.body.insertAdjacentHTML('beforeend', `<div id="ctl">${h}</div>`), vfsEntries[1].name.replace('__pwned_totp2', '__ctl_totp'));
  check('control: the account name runs when used as markup', !!(await pollFor(() => page.evaluate(() => window.__ctl_totp === 1), 4000)));
  await f.evaluate(() => document.getElementById('ctl')?.remove());

  // Without a platform (static copy in a bare frame): it says so and writes nothing anywhere.
  const before = await lsDump();
  const bare = await addFrame(page, { name: 'totp-bare', src: '/public/mount/opt/apps/totp-auth/main.html' });
  await sleep(800);
  check('no platform: storage unavailable screen', await bare.evaluate(() => !!document.getElementById('screen-unavailable')));
  check('no platform: nothing written to localStorage', (await lsDump()) === before, (await lsDump()).slice(0, 200));
  check('static check: no localStorage write outside try/catch', await page.evaluate(async () => {
    const src = await (await fetch('/public/mount/opt/apps/totp-auth/main.html')).text();
    return !/localStorage\.setItem/.test(src) && src.split('\n').filter((l) => /localStorage\./.test(l) && !/^\s*\/\//.test(l)).every((l) => /try\s*\{/.test(l));
  }));
  await sleep(300);
  check('no payload ran', (await pwnedKeys(page)).length === 0, JSON.stringify(await pwnedKeys(page)));
} catch (e) {
  check('script error', false, String(e && e.stack || e));
} finally {
  await browser.close();
}
finish('verify-viewers-totp');
