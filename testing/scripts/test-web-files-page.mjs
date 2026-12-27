// The Web file manager's page (examples/web_files.py) in Chromium, against a real board running it:
//   node testing/scripts/test-web-files-page.mjs http://<ip>/#<key>
// The terminal (WebREPL) connects with the key from the address; typing, the line field and a
// multi-line paste reach the REPL; a program uploaded through the page runs with its Run button
// and stops with Stop; Run again restarts it without a restart of the board; Delete removes it.
// Screenshots: testing/screenshots/web-files-page-{dark,light}.png. Writes only /wb_page_test.py.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const URL_ = process.argv[2];
if (!URL_) { console.error('usage: node testing/scripts/test-web-files-page.mjs http://<board>/#<key>'); process.exit(2); }
const SHOTS = 'testing/screenshots';
mkdirSync(SHOTS, { recursive: true });
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  — ${String(detail).slice(0, 400)}`}`); if (!ok) failures++; };
const until = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await new Promise((r) => setTimeout(r, 100)); } };

const browser = await chromium.launch();
const errors = [];
for (const scheme of ['dark', 'light']) {
  const page = await browser.newPage({ colorScheme: scheme, viewport: { width: 900, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(URL_);
  const term = page.locator('#term');
  const termText = () => term.innerText();
  const connected = await until(async () => (await page.locator('#state').innerText()) === 'connected', 10000);
  if (scheme === 'light') {
    // The second window: the terminal is taken by the first only if that one is still open.
    check('light mode: the terminal connects again after the dark window closed', !!connected, await page.locator('#state').innerText());
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/web-files-page-light.png`, fullPage: true });
    await page.close();
    break;
  }
  check('the key from the address opens the list, and leaves the address bar', (await page.locator('#list tr').count()) > 0 && !page.url().includes('#'), page.url());
  check('the terminal connects (WebREPL, the key as password)', !!connected, await page.locator('#state').innerText());
  check('it shows the WebREPL greeting', await until(async () => /WebREPL connected/.test(await termText())));

  await term.click();
  await page.keyboard.press('Control+C');
  await until(async () => /> $/.test((await termText()).trimEnd() + ' '));
  await page.keyboard.type('6*7');
  await page.keyboard.press('Enter');
  check('typing in the terminal reaches the REPL', await until(async () => /6\*7\n42\n>>>/.test(await termText())), (await termText()).slice(-200));
  await page.keyboard.type('12');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Enter');
  check('Backspace edits the line (MicroPython echoes \\b and ESC[K)', await until(async () => />>> 1\n1\n>>>/.test(await termText())), (await termText()).slice(-200));
  await page.keyboard.press('ArrowUp');
  check('the arrow keys reach the line editor (history)', await until(async () => /\n>>> 1\s*$/.test(await termText())), (await termText()).slice(-120));
  await page.keyboard.press('Control+C');

  await page.locator('#line').fill('print("from the line field")');
  await page.locator('#line').press('Enter');
  check('the line field (for phones) sends a line', await until(async () => /\nfrom the line field\n/.test(await termText())));

  await term.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'for i in range(2):\n    print("pasted", i)\n');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  check('a multi-line paste runs as one block (paste mode)', await until(async () => /pasted 0\npasted 1\n/.test(await termText()), 10000), (await termText()).slice(-300));

  const prog = 'import time\nn = 0\ntry:\n    while True:\n        print("page tick", n)\n        n += 1\n        time.sleep(0.25)\nfinally:\n    print("page tidied up")\n';
  writeFileSync('testing/screenshots/wb_page_test.py', prog);
  await page.locator('#dir').fill('/');
  await page.locator('#pick').setInputFiles('testing/screenshots/wb_page_test.py');
  const row = page.locator('#list tr', { hasText: '/wb_page_test.py' });
  check('upload through the page lists the file with Run', !!(await until(async () => (await row.locator('button', { hasText: 'Run' }).count()) === 1)));
  await row.locator('button', { hasText: 'Run' }).click();
  check('Run starts it, its output in the terminal', await until(async () => /page tick 2/.test(await termText()), 10000), (await page.locator('#msg').innerText()) + ' | ' + (await termText()).slice(-200));
  await page.screenshot({ path: `${SHOTS}/web-files-page-dark.png`, fullPage: true });
  await page.locator('#stop').click();
  check('Stop (Ctrl-C) ends it, and its finally block runs', await until(async () => /page tidied up[\s\S]*KeyboardInterrupt[\s\S]*>>> ?$/.test((await termText()).trimEnd() + ' ')), (await termText()).slice(-300));
  const before = (await termText()).length;
  await row.locator('button', { hasText: 'Run' }).click();
  check('Run again starts it afresh without restarting the board', await until(async () => /page tick 0\npage tick 1/.test((await termText()).slice(before - 5)), 10000), (await termText()).slice(-200));
  // Run while it runs: Ctrl-C first, then the file again.
  const before2 = (await termText()).length;
  await row.locator('button', { hasText: 'Run' }).click();
  check('Run while it runs stops it and starts it again', await until(async () => /page tidied up[\s\S]*page tick 0/.test((await termText()).slice(before2 - 5)), 10000), (await termText()).slice(-300));
  await page.locator('#stop').click();
  await until(async () => /KeyboardInterrupt[\s\S]*>>> ?$/.test((await termText()).trimEnd() + ' '));
  await row.locator('button', { hasText: 'Delete' }).click();
  check('Delete removes it', await until(async () => (await row.count()) === 0));
  await page.close();
}
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
