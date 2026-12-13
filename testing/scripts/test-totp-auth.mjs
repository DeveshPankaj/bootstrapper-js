// TOTP Authenticator (opt/apps/totp-auth/main.html): RFC 6238 codes, otpauth:// links, first-run
// setup that encrypts the accounts older versions left in plaintext (and deletes those copies),
// the vault format (opened here independently with the documented scheme), add / copy / search /
// edit / delete, lock and unlock (wrong passphrase, throttling), change passphrase, idle
// auto-lock, erase, and light / dark.
// Usage: BASE_URL=http://localhost:8090 node testing/scripts/test-totp-auth.mjs
//        (a static server of docs/: node testing/scripts/perf/static-server.mjs 8090)
import { chromium } from 'playwright';
import { installApp, findFrame, writeFiles } from './security/verify-viewers-lib.mjs';

const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const SHOTS = 'testing/screenshots';
let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
        const v = await fn().catch(() => null);
        if (v) return v;
    }
    return null;
};
const base32 = (buf) => {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, value = 0, out = '';
    for (const b of buf) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += A[(value >>> (bits - 5)) & 31]; bits -= 5; } value &= 0xff; }
    if (bits > 0) out += A[(value << (5 - bits)) & 31];
    return out;
};

const DATA = '/home/user1/.local/share/totp-auth';
const VAULT = `${DATA}/vault.json`;
const PLAIN = `${DATA}/accounts.json`;
const LEGACY = '/home/user1/.totp-accounts.json';
const S1 = 'JBSWY3DPEHPK3PXP', S2 = 'GEZDGNBVGY3TQOJQ', S3 = 'MFRGGZDFMZTWQ2LK', S4 = 'KRSXG5CTMVRXEZLUKN2XAZLSKNSWG4TFOQ';
const XSS1 = 'LS acct <img src=x onerror=top.__pwned_totp1=1>';
const XSS2 = '<img src=x onerror=top.__pwned_totp2=1>';
const PASS = 'correct horse battery';
const PASS2 = 'Tr0ub4dor & 3 staples';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
page.on('dialog', d => d.dismiss().catch(() => {}));

await page.goto(BASE);
await page.waitForSelector('.vfs-desktop-icon', { timeout: 60000 });
await until(() => page.evaluate(() => { const s = document.getElementById('wos-background-spinner'); return s && !s.classList.contains('active'); }), 60000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));

const entry = await page.evaluate(async () => (await (await fetch('/registry.json', { cache: 'no-cache' })).json()).apps.find(a => a.id === 'totp-auth'));
check('registry: version 2.0.0, says the vault is encrypted', entry?.version === '2.0.0' && /encrypted/i.test(entry?.description || ''), JSON.stringify({ v: entry?.version }));
await installApp(page, 'totp-auth');

// What three older versions left behind, in plaintext.
await page.evaluate((v) => localStorage.setItem('totp_entries', v), JSON.stringify([{ name: XSS1, secret: S1 }, { name: 'VFS acct', secret: S2 }]));
await writeFiles(page, {
    [LEGACY]: JSON.stringify([{ name: 'VFS acct', secret: S2 }, { name: XSS2, secret: S1 }]),
    [PLAIN]: JSON.stringify([{ name: 'Plain acct', secret: S3 }]),
});

const openApp = async () => {
    await page.evaluate(() => window.platform.host.exec(window.platform, '/opt/apps/totp-auth/main.html'));
    return findFrame(page, { urlPart: 'totp-auth/main.html', selector: '.screen', timeout: 20000 });
};
let f = await openApp();
check('opens in a window', !!f);
if (!f) { await browser.close(); process.exit(1); }
const click = (sel, opts = {}) => f.locator(sel).first().click({ force: true, ...opts });
const text = (sel) => f.locator(sel).first().textContent().catch(() => null);
const screen = () => f.evaluate(() => document.querySelector('.screen')?.id);

// ── Pure TOTP checks ─────────────────────────────────────────────────────────────────────
const SEEDS = {
    SHA1: base32(Buffer.from('12345678901234567890')),
    SHA256: base32(Buffer.from('12345678901234567890123456789012')),
    SHA512: base32(Buffer.from('1234567890123456789012345678901234567890123456789012345678901234')),
};
const VECTORS = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
];
const got = await f.evaluate(async ({ SEEDS, VECTORS }) => {
    const out = [];
    for (const [t, ...want] of VECTORS) {
        for (const [i, alg] of ['SHA1', 'SHA256', 'SHA512'].entries()) {
            const code = await window.__totp.generate(SEEDS[alg], { time: t, digits: 8, algorithm: alg });
            if (code !== want[i]) out.push(`${alg}@${t}: ${code} ≠ ${want[i]}`);
        }
    }
    return out;
}, { SEEDS, VECTORS });
check('RFC 6238 test vectors (SHA-1, SHA-256, SHA-512; 8 digits; past 2038 and 2106)', got.length === 0, got.join(' | '));
const parsed = await f.evaluate(() => {
    const ok = window.__totp.parseOtpauth('otpauth://totp/ACME%20Co:john@example.com?secret=HXDMVJECJJWSRB3HWIZR4IFUGFTMXBOZ&issuer=ACME%20Co&algorithm=SHA256&digits=8&period=60');
    const errs = ['otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1', 'https://example.com/?secret=JBSWY3DPEHPK3PXP', 'otpauth://totp/x?secret=not*base32'].map((t) => {
        try { window.__totp.parseOtpauth(t); return 'accepted'; } catch (e) { return e.message; }
    });
    return { ok, errs };
});
check('otpauth links: issuer, account, algorithm, digits and period are read', JSON.stringify(parsed.ok) === JSON.stringify({ issuer: 'ACME Co', label: 'john@example.com', digits: 8, period: 60, algorithm: 'SHA256' }), JSON.stringify(parsed.ok));
check('otpauth links: HOTP, other schemes and bad keys are refused', parsed.errs.every((e) => e !== 'accepted') && /HOTP/.test(parsed.errs[0]), JSON.stringify(parsed.errs));
check('nothing about the vault is exposed on window', await f.evaluate(() => Object.keys(window.__totp).sort().join(',') === 'base32Decode,generate,parseOtpauth'));

// ── First run: setup takes in the plaintext accounts ──────────────────────────────────────
check('first run shows setup', await screen() === 'screen-setup', await screen());
const notice = await text('#setup-migrate');
check('setup names the 4 unencrypted accounts it will encrypt (duplicates merged)', /4 accounts are stored unencrypted/.test(notice || ''), notice);
check('the button says what it does', /Encrypt 4 Accounts/.test(await text('#setup-submit') || ''));
await f.fill('#setup-pass', 'short', { force: true });
check('a short passphrase is refused', await f.locator('#setup-submit').isDisabled() && /At least 8/.test(await text('#setup-hint') || ''));
await f.fill('#setup-pass', PASS, { force: true });
await f.fill('#setup-again', PASS + 'x', { force: true });
check('mismatched passphrases are refused', await f.locator('#setup-submit').isDisabled() && /don't match/.test(await text('#setup-hint') || ''));
await f.fill('#setup-again', PASS, { force: true });
await page.screenshot({ path: `${SHOTS}/totp-setup-dark.png` });
await click('#setup-submit');
check('setup leads to the account list', !!await until(async () => (await screen()) === 'screen-main', 20000), await screen());
await sleep(1200);

const rowsNow = () => f.evaluate(() => [...document.querySelectorAll('.row')].map((r) => ({
    name: r.querySelector('.issuer').textContent, label: r.querySelector('.label')?.textContent || '', code: r.querySelector('.code').textContent.replace(/\s/g, ''),
})));
let rows = await rowsNow();
check('the 4 migrated accounts are listed', rows.length === 4 && ['Plain acct', 'VFS acct', XSS1, XSS2].every((n) => rows.some((r) => r.name === n)), JSON.stringify(rows.map(r => r.name)));
const expect = await f.evaluate(async (secrets) => Promise.all(secrets.map((s) => window.__totp.generate(s))), [S3, S2]);
const live = await rowsNow();
const plainRow = live.find((r) => r.name === 'Plain acct'), vfsRow = live.find((r) => r.name === 'VFS acct');
check('codes are the current TOTP codes', plainRow?.code === expect[0] && vfsRow?.code === expect[1], JSON.stringify({ plainRow, vfsRow, expect }));
check('account names are text, not markup', await f.evaluate(() => !document.querySelector('.row img')));

const disk = await page.evaluate(({ VAULT, PLAIN, LEGACY }) => ({
    vault: window.fs.existsSync(VAULT) ? window.fs.readFileSync(VAULT, 'utf8') : null,
    plain: window.fs.existsSync(PLAIN), legacy: window.fs.existsSync(LEGACY), ls: localStorage.getItem('totp_entries'),
}), { VAULT, PLAIN, LEGACY });
check('the vault file exists', !!disk.vault);
check('the vault holds no secret and no account name in the clear', !!disk.vault && ![S1, S2, S3, 'Plain acct', 'VFS acct', 'LS acct'].some((s) => disk.vault.includes(s)));
check('the plaintext copies are deleted (accounts.json, ~/.totp-accounts.json, localStorage)', !disk.plain && !disk.legacy && disk.ls === null, JSON.stringify({ plain: disk.plain, legacy: disk.legacy, ls: disk.ls }));
const v = JSON.parse(disk.vault || '{}');
check('vault header: PBKDF2-SHA-256 with 600,000 rounds and a 16-byte salt, AES-GCM with a 12-byte IV', v.format === 'wos-totp-vault' && v.version === 1 && v.kdf?.name === 'PBKDF2'
    && v.kdf?.hash === 'SHA-256' && v.kdf?.iterations === 600000 && Buffer.from(v.kdf?.salt || '', 'base64').length === 16
    && v.cipher?.name === 'AES-GCM' && Buffer.from(v.cipher?.iv || '', 'base64').length === 12, JSON.stringify({ ...v, data: undefined }));

// Opens the vault as documented, outside the app: proves the format, and that the passphrase is the key.
const openVault = (pass) => page.evaluate(async ({ VAULT, pass }) => {
    const v = JSON.parse(window.fs.readFileSync(VAULT, 'utf8'));
    const b = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b(v.kdf.salt), iterations: v.kdf.iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const aad = new TextEncoder().encode([v.format, v.version, v.kdf.name, v.kdf.hash, v.kdf.iterations, v.kdf.salt].join('|'));
    try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b(v.cipher.iv), additionalData: aad }, key, b(v.data));
        return JSON.parse(new TextDecoder().decode(plain)).accounts;
    } catch (_) { return null; }
}, { VAULT, pass });
const opened = await openVault(PASS);
check('the vault opens with the passphrase (documented scheme) and holds the 4 accounts', Array.isArray(opened) && opened.length === 4 && opened.some((a) => a.secret === S3), opened && opened.length);
check('…and not with another passphrase', (await openVault('wrong passphrase')) === null);

// ── Add ──────────────────────────────────────────────────────────────────────────────────
await click('#add');
await until(() => f.locator('#add-issuer').count(), 3000);
await f.fill('#add-issuer', 'GitHub', { force: true });
await f.fill('#add-label', 'octocat', { force: true });
await f.fill('#add-secret', 'jbsw y3dp ehpk 3pxp!', { force: true });
await sleep(300);
check('a bad setup key is flagged and Add stays off', /can't be in a setup key/.test(await text('#add-hint') || '') && await f.locator('#add-submit').isDisabled(), await text('#add-hint'));
await f.fill('#add-secret', 'jbsw y3dp ehpk 3pxp', { force: true });
const preview = await until(async () => (await f.locator('#add-preview:not([hidden]) .code').count()) ? (await text('#add-preview .code')).replace(/\s/g, '') : null, 3000);
const want1 = await f.evaluate((s) => window.__totp.generate(s), S1);
check('the setup key form previews the current code (spaces and lower case accepted)', preview === want1, `${preview} vs ${want1}`);
await page.screenshot({ path: `${SHOTS}/totp-add-dark.png` });
await click('#add-submit');
check('Add puts it in the list', !!await until(async () => (await rowsNow()).some((r) => r.name === 'GitHub' && r.label === 'octocat'), 8000));

await click('#add');
await until(() => f.locator('.seg button[data-mode="link"]').count(), 3000);
await click('.seg button[data-mode="link"]');
await f.fill('#add-link', `otpauth://totp/Example:alice@example.com?secret=${S4}&issuer=Example&digits=8&period=60&algorithm=SHA256`, { force: true });
await until(() => f.locator('#add-preview:not([hidden])').count(), 3000);
await click('#add-submit');
const ex = await until(async () => (await rowsNow()).find((r) => r.name === 'Example'), 8000);
const want8 = await f.evaluate((s) => window.__totp.generate(s, { digits: 8, period: 60, algorithm: 'SHA256' }), S4);
check('an otpauth link adds an 8-digit SHA-256 account with its own code', ex?.code === want8 && ex?.label === 'alice@example.com', JSON.stringify({ ex, want8 }));
check('8-digit codes are shown in two groups of four', /^\d{4} \d{4}$/.test(await f.evaluate(() => [...document.querySelectorAll('.row')].find((r) => r.querySelector('.issuer').textContent === 'Example').querySelector('.code').textContent)));
check('the vault on disk has 6 accounts and still no secret in the clear', ((await openVault(PASS)) || []).length === 6 && !(await page.evaluate((p) => window.fs.readFileSync(p, 'utf8'), VAULT)).includes(S4));

// ── Copy, search ─────────────────────────────────────────────────────────────────────────
await f.locator('.row', { hasText: 'Plain acct' }).first().click({ force: true });
await sleep(400);
const clip = await f.evaluate(() => navigator.clipboard.readText().catch(() => null));
const nowPlain = await f.evaluate((s) => window.__totp.generate(s), S3);
check('clicking an account copies its code', clip === nowPlain, `${clip} vs ${nowPlain}`);
check('…and says so', /Copied the code for Plain acct/.test(await text('.toast') || ''), await text('.toast'));
await f.fill('#search', 'exam', { force: true });
await sleep(200);
rows = await rowsNow();
check('search filters by service and account', rows.length === 1 && rows[0].name === 'Example', JSON.stringify(rows.map(r => r.name)));
await f.fill('#search', 'zzz', { force: true });
await sleep(200);
check('no matches says so', /No matches/.test(await text('#empty') || ''));
await f.fill('#search', '', { force: true });
await sleep(300);
await page.screenshot({ path: `${SHOTS}/totp-main-dark.png` });

// ── Edit, delete ─────────────────────────────────────────────────────────────────────────
const rowMenu = async (name, item) => {
    await f.locator('.row', { hasText: name }).first().locator('.row-more').click({ force: true });
    await f.locator('.menu button', { hasText: item }).first().click({ force: true });
};
await rowMenu('VFS acct', 'Edit');
await until(() => f.locator('#edit-issuer').count(), 3000);
await f.fill('#edit-issuer', 'Renamed', { force: true });
await f.fill('#edit-label', 'me@example.com', { force: true });
await click('#edit-save');
check('Edit renames it', !!await until(async () => (await rowsNow()).some((r) => r.name === 'Renamed' && r.label === 'me@example.com'), 8000));
await rowMenu(XSS2, 'Delete');
await until(() => f.locator('.dialog .btn.danger').count(), 3000);
await click('.dialog .btn.danger');
check('Delete (after a confirm) removes it', !!await until(async () => { const r = await rowsNow(); return r.length === 5 && !r.some((x) => x.name === XSS2); }, 8000));
check('both are saved in the vault', ((await openVault(PASS)) || []).map((a) => a.issuer).sort().join('|') === ['Example', 'GitHub', XSS1, 'Plain acct', 'Renamed'].sort().join('|'));

// ── Lock, unlock ─────────────────────────────────────────────────────────────────────────
await click('#lock');
await sleep(300);
check('Lock shows the locked screen', await screen() === 'screen-locked');
check('…and no code or account name stays in the page', await f.evaluate(() => !document.querySelector('.row') && !/Plain acct|GitHub|\d{3} \d{3}/.test(document.body.innerText)));
await page.screenshot({ path: `${SHOTS}/totp-locked-dark.png` });
for (let i = 0; i < 3; i++) {
    await f.fill('#unlock-pass', 'not it ' + i, { force: true });
    await click('#unlock-submit');
    await until(async () => /isn't right/.test(await text('#unlock-hint') || '') && !(await f.locator('#unlock-submit').isDisabled()), 15000);
}
check('a wrong passphrase is refused', /isn't right/.test(await text('#unlock-hint') || ''), await text('#unlock-hint'));
await f.fill('#unlock-pass', PASS, { force: true });
await click('#unlock-submit');
await sleep(300);
check('after 3 wrong tries, the next one has to wait', /Try again in \d+ s/.test(await text('#unlock-hint') || ''), await text('#unlock-hint'));
await sleep(1300);
await click('#unlock-submit');
check('the right passphrase unlocks it', !!await until(async () => (await screen()) === 'screen-main' && (await rowsNow()).length === 5, 20000));

// ── Change passphrase ────────────────────────────────────────────────────────────────────
await click('#more');
await f.locator('.menu button', { hasText: 'Change Passphrase' }).first().click({ force: true });
await until(() => f.locator('#cp-current').count(), 3000);
await f.fill('#cp-current', 'nope nope nope', { force: true });
await f.fill('#cp-new', PASS2, { force: true });
await f.fill('#cp-again', PASS2, { force: true });
await click('#cp-save');
check('changing needs the current passphrase', !!await until(async () => /current passphrase isn't right/.test(await text('#cp-hint') || ''), 15000), await text('#cp-hint'));
await f.fill('#cp-current', PASS, { force: true });
await click('#cp-save');
check('the passphrase changes', !!await until(async () => /Passphrase changed/.test(await text('.toast') || ''), 20000));
check('the vault opens with the new passphrase only', ((await openVault(PASS2)) || []).length === 5 && (await openVault(PASS)) === null);

// ── Auto-lock ────────────────────────────────────────────────────────────────────────────
await click('#more');
await f.locator('.menu button', { hasText: 'Security' }).first().click({ force: true });
await until(() => f.locator('#autolock-choice').count(), 3000);
await click('#autolock-choice button[data-min="1"]');
await sleep(200);
check('auto-lock can be set to 1 minute', await f.evaluate(() => document.getElementById('autolock').textContent) === 'Locks after 1 min without use');
await page.screenshot({ path: `${SHOTS}/totp-security-dark.png` });
await page.keyboard.press('Escape');
await f.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow.call(Date) + 61000; });
check('it locks itself after that long without use', !!await until(async () => (await screen()) === 'screen-locked', 5000), await screen());
await f.evaluate(() => { Date.now = window.__realNow; delete window.__realNow; });
check('…and says why', /Locked after 1 minute without use/.test(await text('#unlock-hint') || ''), await text('#unlock-hint'));

// ── Light mode, then erase ───────────────────────────────────────────────────────────────
await f.fill('#unlock-pass', PASS2, { force: true });
await click('#unlock-submit');
await until(async () => (await screen()) === 'screen-main', 20000);
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await sleep(500);
check('it follows light mode', await f.evaluate(() => document.documentElement.dataset.appearance) === 'light');
await page.screenshot({ path: `${SHOTS}/totp-main-light.png` });
await click('#lock');
await sleep(300);
await click('#forgot');
await until(() => f.locator('#erase-confirm').count(), 3000);
check('erase needs ERASE typed', await f.locator('#erase-ok').isDisabled());
await f.fill('#erase-confirm', 'ERASE', { force: true });
await click('#erase-ok');
await sleep(400);
check('erasing deletes the vault and starts over', await screen() === 'screen-setup' && !(await page.evaluate((p) => window.fs.existsSync(p), VAULT)));
check('…with nothing to migrate', await f.locator('#setup-migrate').count() === 0 && /Create Vault/.test(await text('#setup-submit') || ''));

check('nothing was ever written to localStorage', await page.evaluate(() => !Object.values(localStorage).some((v) => /JBSW|GEZD|MFRG|KRSX/.test(v))));
check('no payload ran', await page.evaluate(() => Object.keys(window).filter((k) => k.startsWith('__pwned')).length === 0));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
