// Debug: TOTP first-run setup (with legacy plaintext to migrate) inside the security harness: hint, button, errors.
import { launch, installApp, bootReady, findFrame, sleep } from './security/verify-viewers-lib.mjs';
const browser = await launch();
const context = await browser.newContext();
const page = await bootReady(context);
page.on('console', m => { if (/totp|error/i.test(m.text())) console.log('console:', m.type(), m.text().slice(0, 300)); });
page.on('pageerror', e => console.log('pageerror', e.message));
await page.evaluate(() => localStorage.setItem('totp_entries', JSON.stringify([{ name: 'LS <img src=x>', secret: 'JBSWY3DPEHPK3PXP' }, { name: 'VFS acct', secret: 'GEZDGNBVGY3TQOJQ' }])));
await page.evaluate(() => window.fs.writeFileSync('/home/user1/.totp-accounts.json', JSON.stringify([{ name: 'VFS acct', secret: 'GEZDGNBVGY3TQOJQ' }])));
await installApp(page, 'totp-auth');
await page.evaluate(() => window.platform.host.exec(window.platform, '/opt/apps/totp-auth/main.html'));
const f = await findFrame(page, { urlPart: 'totp-auth/main.html', selector: '#screen-setup', timeout: 20000 });
console.log('url', f.url(), 'secure', await f.evaluate(() => window.isSecureContext), 'subtle', await f.evaluate(() => !!crypto.subtle));
await f.fill('#setup-pass', 'verify viewers totp', { force: true });
await f.fill('#setup-again', 'verify viewers totp', { force: true });
console.log('disabled', await f.locator('#setup-submit').isDisabled(), 'hint', await f.locator('#setup-hint').textContent());
await page.screenshot({ path: 'testing/screenshots/debug-totp-setup-720.png' });
console.log('button box', JSON.stringify(await f.locator('#setup-submit').boundingBox()), 'viewport', JSON.stringify(page.viewportSize()));
console.log('at point', await f.evaluate(() => { const r = document.getElementById('setup-submit').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return el ? el.id || el.className || el.tagName : 'none'; }), 'frame size', await f.evaluate(() => innerWidth + 'x' + innerHeight));
await f.click('#setup-submit', { force: true });
for (let i = 0; i < 10; i++) {
  await sleep(1000);
  console.log(i, await f.evaluate(() => ({ screen: document.querySelector('.screen')?.id, hint: document.getElementById('setup-hint')?.textContent, btn: document.getElementById('setup-submit')?.textContent })));
}
await browser.close();
