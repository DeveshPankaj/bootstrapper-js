// ESP Workbench's Radio on a real board that already runs ESP-SDR: listens on each Bluetooth LE
// advertising preset for a while and counts what was decoded. Radio commands only: nothing is
// written to the board's flash. Goes through the pyserial bridge (lib/esp-hw-harness.mjs).
//   ESP_PORT=<port> BASE_URL=http://localhost:8090 node testing/scripts/debug-esp-hw-radio.mjs [seconds per channel]
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { startBridge, openWorkbench, sleep, until } from './lib/esp-hw-harness.mjs';

const PORT = process.env.ESP_PORT;
const BASE = process.env.BASE_URL || 'http://localhost:8090';
const SECONDS = Number(process.argv[2]) || 30;
const OUT = 'testing/screenshots/esp-workbench-hw';
if (!PORT) { console.error('Set ESP_PORT to the board\'s serial port.'); process.exit(2); }
// The board may be open in the user's own browser: leave it alone then.
let holders = '';
try { holders = execSync(`lsof ${PORT} 2>/dev/null`, { encoding: 'utf8' }).trim(); } catch (_) { /* nobody */ }
if (holders) { console.error(`${PORT} is in use:\n${holders}`); process.exit(2); }
mkdirSync(OUT, { recursive: true });

const bridge = startBridge(PORT);
const w = await openWorkbench(BASE, bridge);
const { ui, app, page } = w;
const packets = () => app.evaluate(() => window.__espWorkbench.ctx.capture.list.length);
try {
  await ui.click('[data-action=choose-device]');
  await until(async () => /Espressif|USB/.test(await ui.text('.ew-device')), 5000);
  await ui.tab('radio');
  await ui.click('[data-source=espsdr]');
  for (const label of ['BLE advertising 37', 'BLE advertising 38', 'BLE advertising 39']) {
    await app.locator('[data-role=preset]').selectOption({ label });
    const before = await packets();
    await ui.click('[data-action=start-radio]');
    const ok = await until(async () => /ESP-SDR on an ESP32/.test(await ui.text('[data-role=radio-info]')), 20000);
    if (!ok) { console.log(`${label}: ESP-SDR didn't answer. ${(await ui.text('[data-role=radio-log]')).slice(-300)}`); break; }
    await sleep(SECONDS * 1000);
    const status = await ui.text('[data-status=radio]');
    const got = (await packets()) - before;
    const bad = await app.evaluate((n) => window.__espWorkbench.ctx.capture.list.slice(-n).filter((r) => r.bad).length, got);
    console.log(`${label}: ${got} packets in ${SECONDS} s (${bad} with a bad CRC) · ${status}`);
    await page.screenshot({ path: `${OUT}/radio-${label.split(' ').pop()}.png` });
    await ui.click('[data-action=stop-radio]');
    await until(async () => (await app.locator('[data-action=start-radio]:not([disabled])').count()) > 0, 8000);
  }
  console.log('heard:', (await ui.text('[data-role=heard]')).slice(0, 600));
  if (w.errors.length) console.log('page errors:', w.errors.join(' | '));
} finally {
  await w.browser.close();
  bridge.close();
}
