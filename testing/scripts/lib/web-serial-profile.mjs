// A real serial port through Chrome's own Web Serial, in a test browser (macOS). Playwright can't click
// the port chooser, so the browser starts with a throwaway profile that already holds the permission a
// click there would have given: one origin, one USB device (by vendor, product, serial number and
// driver). The app then finds the port with navigator.serial.getPorts(), as on a second visit.
//   usbSerialPorts()                       what's plugged in: [{ path, vendorId, productId, serial, driver, name }]
//   openWithPorts(BASE, [port, …], opts)   → { context, page, errors, close() }, on a blank page
// Unlike serial-bridge.py this has no middleman, so it shows how fast the page itself can read.
// Needs the full Chromium (npx playwright install chromium), not the headless shell.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Drawn by the graphics chip, as in anyone's own Chrome. Headless draws on the CPU by default, and that
// alone makes Chrome read a fast port late: on a Mac, bytes are lost then.
const GPU = ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'];

// From ioreg: the ports of USB devices, without opening any.
export function usbSerialPorts() {
  const out = execFileSync('ioreg', ['-r', '-c', 'IOUSBHostDevice', '-l', '-w0'], { encoding: 'utf8', maxBuffer: 1 << 28 }), ports = [];
  let dev = {}, driver = '';
  for (const line of out.split('\n')) {
    const node = /\+-o .+?<class (\w+)/.exec(line);
    if (node && node[1] === 'IOUSBHostDevice') { dev = {}; driver = ''; }
    const m = /"([^"]+)" = (?:"([^"]*)"|(\d+))\s*$/.exec(line);
    if (!m) continue;
    const [, key, text, num] = m;
    if (key === 'idVendor' && dev.vendorId === undefined) dev.vendorId = Number(num);
    else if (key === 'idProduct' && dev.productId === undefined) dev.productId = Number(num);
    else if (key === 'USB Serial Number' && !dev.serial) dev.serial = text;
    else if (key === 'USB Product Name' && !dev.name) dev.name = text;
    else if (key === 'CFBundleIdentifier' && text !== 'com.apple.iokit.IOSerialFamily') driver = text;
    else if (key === 'IOCalloutDevice') ports.push({ path: text, ...dev, driver });
  }
  return ports;
}

export function inUse(path) {
  try { return execFileSync('lsof', [path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (_) { return ''; }
}

export async function openWithPorts(base, ports, { headless = true, viewport = { width: 1440, height: 920 }, args = [], ...more } = {}) {
  const origin = new URL(base).origin, dir = mkdtempSync(join(tmpdir(), 'wos-serial-'));
  mkdirSync(join(dir, 'Default'), { recursive: true });
  const objects = ports.map((p) => ({ name: p.name || 'USB serial', vendor_id: p.vendorId, product_id: p.productId, serial_number: p.serial, usb_driver: p.driver }));
  writeFileSync(join(dir, 'Default', 'Preferences'), JSON.stringify({ profile: { content_settings: { exceptions: { serial_chooser_data: { [`${origin},*`]: { setting: { 'chosen-objects': objects } } } } } } }));
  const context = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless, viewport, args: ['--autoplay-policy=no-user-gesture-required', ...GPU, ...args], ...more });
  const page = context.pages()[0] || await context.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));
  return { context, page, errors, close: async () => { await context.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); } };
}
