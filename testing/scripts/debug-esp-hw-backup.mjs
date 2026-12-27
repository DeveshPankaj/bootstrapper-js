// Runs ESP Workbench's "Back up flash" on a real board several times and prints, for each run,
// whether it finished and how many bytes each hop of the test bridge saw (the board → pyserial →
// the relay → the page's port), to tell a lost byte in the bridge from one the board never sent.
// Read-only: nothing is written to the board.
//   ESP_PORT=<port> BASE_URL=http://localhost:8090 node testing/scripts/debug-esp-hw-backup.mjs [runs] [--identify]
// --identify runs Identify right before each backup (the order the hardware test uses).
import { writeFileSync, mkdirSync } from 'node:fs';
import { startBridge, openWorkbench, until, sleep } from './lib/esp-hw-harness.mjs';
import { waitForFileDialog, chooseInFileDialog } from './lib/file-dialog.mjs';

const PORT = process.env.ESP_PORT;
const BASE = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/$/, '');
const RUNS = Number(process.argv[2]) || 3;
const IDENTIFY = process.argv.includes('--identify');
if (!PORT) { console.error('Set ESP_PORT.'); process.exit(2); }
mkdirSync('testing/screenshots/esp-workbench-hw', { recursive: true });

const bridge = startBridge(PORT);
const w = await openWorkbench(BASE, bridge);
const { ui } = w;
try {
  await ui.tab('flash'); // the window opens on the Console
  await ui.click('[data-action=choose-device]');
  await until(async () => /Espressif|USB/.test(await ui.text('.ew-device')), 5000);
  for (let run = 1; run <= RUNS; run++) {
    if (IDENTIFY) {
      const l0 = (await ui.flashLog()).length;
      await until(async () => !(await ui.$('[data-action=identify]').isDisabled()), 20000);
      await ui.click('[data-action=identify]');
      await until(async () => /Hard resetting|rror|lost/.test((await ui.flashLog()).slice(l0)), 60000);
      await until(async () => !(await ui.$('[data-action=backup]').isDisabled()), 20000);
    }
    const before = await bridge.stats();
    const logBefore = (await ui.flashLog()).length;
    await until(async () => !(await ui.$('[data-action=backup]').isDisabled()), 20000);
    const t0 = Date.now();
    await ui.click('[data-action=backup]');
    if (await waitForFileDialog(w.page, 60000)) await chooseInFileDialog(w.page, `/home/user1/debug-backup-${run}.bin`);
    // Done when Back up lets go of the port; a retried piece ("… failed (…): reconnecting") isn't the end.
    const end = await until(async () => {
      const t = (await ui.flashLog()).slice(logBefore);
      if (/Saved .* to/.test(t)) return 'saved';
      return (await ui.$('[data-action=backup]').isDisabled()) ? null : t.slice(-200) || 'nothing logged';
    }, 600000, 300);
    const retries = ((await ui.flashLog()).slice(logBefore).match(/reconnecting to read that part again/g) || []).length;
    const after = await bridge.stats();
    const d = (k) => (after.bridge[k] ?? 0) - (before.bridge[k] ?? 0);
    const pd = (k) => (after.page ? after.page[k] : 0) - (before.page ? before.page[k] : 0);
    console.log(`run ${run}: ${end === 'saved' ? `saved${retries ? ` after ${retries} retried piece(s)` : ''}` : `FAILED (${end})`} in ${Math.round((Date.now() - t0) / 1000)} s · board→bridge ${d('rx')} B, page got ${pd('rx')} B (dropped while closed ${pd('dropped')}), page wrote ${pd('tx')} B, bridge wrote ${d('tx')} B, relay failures ${after.lostPushes - before.lostPushes}`);
    if (end !== 'saved' || retries) writeFileSync(`testing/screenshots/esp-workbench-hw/debug-backup-run${run}.txt`, (await ui.flashLog()).slice(logBefore));
    await sleep(1500);
  }
} finally {
  await w.browser.close().catch(() => {});
  await bridge.close();
}
