// ESP Workbench (ui.esp-workbench): ESP32 boards over USB, from the browser.
//   - Flash: esptool-js writes firmware (MicroPython in one click, a .bin, an ESP-IDF build's
//     flasher_args.json or an ESP Web Tools manifest), erases, reads flash back.
//   - Console: a serial monitor (xterm.js).
//   - MicroPython: the board's files beside a project folder, upload / download / run, through
//     the raw REPL (upy.js).
//   - Radio: a spectrum and waterfall from an ESP32 running ESP-SDR (Web Serial), an RTL-SDR dongle
//     (WebUSB) or a recording of a radio. Listen, TV pictures, Analyse (which protocol is this?) and
//     Record work on any of them; packets of Bluetooth, Wi-Fi, Zigbee, aircraft, ships and remotes
//     are decoded as they come.
//   - Devices: what was heard, as devices: maker, kind, model, readings, trackers away from their
//     owner (identify.js, inventory.js), from a MicroPython board scanning with its own radio
//     (scanner.js) and from what Radio decodes.
//   - Packets: what the decoders heard, Wireshark-style (display filters, details tree, hex dump,
//     endpoints), saved and opened as pcapng.
// The tabs are ui-*.js, the logic esp.js, serial.js, upy.js, pcap.js, filter.js, records.js,
// identify.js, inventory.js, scanner.js and layout.js; for Radio espsdr.js, radio.js, live.js,
// recording.js, signals.js, dsp.js, demod.js, rds.js, tv.js, analyse.js and a decoder each: ble.js,
// btclassic.js, wifi.js, zigbee.js, adsb.js, ais.js, ook.js (all loaded through execString, like
// main.js).
// Details: documentation/apps/esp-workbench.md. Tests: testing/unit/esp-workbench.test.ts and
// esp-radio.test.ts, testing/scripts/test-esp-workbench.mjs and test-esp-radio.mjs (fake devices:
// testing/scripts/lib/fake-esp-devices.js).
// SECURITY: Web Serial and WebUSB need the user to pick each device in the browser's own chooser.
// esptool-js, the RTL-SDR driver and the MicroPython images are vendored and integrity-checked
// (scripts/vendor-esp-workbench.mjs); xterm.js comes from unpkg with SRI. Firmware files the user
// picks are only written to the board, never run here; manifests are parsed as data (esp.js).
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo } = React;
const fs = platform.host.getFS();
const APP_DIR = platform._appDir || '/opt/apps/esp-workbench';
const APP_NAME = 'ESP Workbench';
const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/esp-workbench`;
const STATE_PATH = `${DATA_DIR}/state.json`;
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';

// Vendored with SRI by scripts/vendor-esp-workbench.mjs (paste its output here after a bump).
const ESPTOOL_URL = '/public/vendor/esptool-js/0.8.0/esptool.bundle.js';
const ESPTOOL_SRI = 'sha384-ZfdPG2WRDSH98HKHpcKaM+H/VydUL8hhGHGRPmZAT1JRyw11kYYECwGT50WblTha';
const RTL_URL = '/public/vendor/webrtlsdr/3.0.7/rtl2832u.min.js';
const RTL_SRI = 'sha384-xzRdIa66haVWsmtbXECD0L+8o7UllmBpGJ8LhRbqtqTDS4rVEFiijU+dSSfYNqai';
// Name tables for Devices (Bluetooth SIG assigned numbers, the IEEE MAC registry), vendored with
// SRI by scripts/vendor-id-tables.mjs (paste its output here after a refresh).
const ID_TABLES = {
  bt: ['/public/vendor/idtables/2026-12-25/bt.json', 'sha384-xUhfHGqzG/kQiyr4n41fMX6U1hbLWk4yLhqEb2jPMGPs9qu2aQBjylu5T4NxrsTt'],
  oui: ['/public/vendor/idtables/2026-12-25/oui.txt', 'sha384-O5RXUpz75zW3JIoEne4DO12JK7kzkUNb/HPBy9I6p5lspiXSYr7rlXORjFPN18UF'],
};
const XTERM_FILES = [
  ['https://unpkg.com/xterm@5.3.0/css/xterm.css', 'sha384-LJcOxlx9IMbNXDqJ2axpfEQKkAYbFjJfhXexLfiRJhjDU81mzgkiQq8rkV0j6dVh'],
  ['https://unpkg.com/xterm@5.3.0/lib/xterm.js', 'sha384-/nfmYPUzWMS6v2atn8hbljz7NE0EI1iGx34lJaNzyVjWGDzMv+ciUZUeJpKA3Glc'],
  ['https://unpkg.com/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.js', 'sha384-AQLWHRKAgdTxkolJcLOELg4E9rE89CPE2xMy3tIRFn08NcGKPTsELdvKomqji+DL'],
];

// ── Modules ─────────────────────────────────────────────────────────────────────────────────
const mods = {};
const load = (name) => {
  if (!mods[name]) {
    mods[name] = platform.host.execString(fs.readFileSync(`${APP_DIR}/${name}.js`, 'utf8'), `/(sw)${APP_DIR}/${name}.js`, platform);
    if (typeof mods[name].setDeps === 'function') mods[name].setDeps(load);
  }
  return mods[name];
};

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────
const errMsg = (e) => (e && e.message) || String(e);
const mkdirp = (dir) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readDisk = () => { try { const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); return s && typeof s === 'object' ? s : {}; } catch (_) { return {}; } };
// Patches wait 300 ms to be written together; until then reads see them too (two tabs saving in
// the same moment used to keep only the second one's patch).
let saveTimer = null, pendingState = null;
const readState = () => (pendingState ? { ...readDisk(), ...pendingState } : readDisk());
const saveState = (patch) => {
  pendingState = { ...(pendingState || {}), ...patch };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const s = { ...readDisk(), ...pendingState };
    pendingState = null;
    try { mkdirp(DATA_DIR); fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 1)); } catch (e) { console.error('esp-workbench: state', e); }
  }, 300);
};
const announce = (path) => { try { platform.window.dispatchEvent(new CustomEvent('vfs:changed', { detail: { path } })); } catch (_) { /* no listeners */ } };

// ES modules are imported from blob: URLs of their integrity-checked text. A Function keeps the
// transpiler away from import(), which it would turn into require().
const nativeImport = new Function('url', 'return import(url)');
const fetchChecked = async (url, integrity, as = 'text') => {
  const res = await fetch(url, { integrity });
  if (!res.ok) throw new Error(`${url.split('/').pop()}: HTTP ${res.status}`);
  return as === 'bytes' ? new Uint8Array(await res.arrayBuffer()) : res.text();
};
let esptoolLoad = null;
const loadEsptool = () => {
  if (!esptoolLoad) {
    esptoolLoad = fetchChecked(ESPTOOL_URL, ESPTOOL_SRI).then(async (code) => {
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      try { return await nativeImport(url); } finally { URL.revokeObjectURL(url); }
    }).catch((e) => { esptoolLoad = null; throw new Error(`Couldn't load esptool-js (${errMsg(e)})`); });
  }
  return esptoolLoad;
};
let rtlLoad = null;
const loadRtl = () => {
  if (!rtlLoad) {
    rtlLoad = fetchChecked(RTL_URL, RTL_SRI).then((code) => {
      const mod = { exports: {} };
      new Function('module', 'exports', code)(mod, mod.exports);
      const P = mod.exports.RTL2832U_Provider;
      if (typeof P !== 'function') throw new Error('unexpected bundle');
      return mod.exports;
    }).catch((e) => { rtlLoad = null; throw new Error(`Couldn't load the RTL-SDR driver (${errMsg(e)})`); });
  }
  return rtlLoad;
};
// xterm.js into a window's own document, once per window.
const loadXterm = (doc) => {
  const win = doc.defaultView;
  if (win.__ewXterm) return win.__ewXterm;
  const add = ([url, integrity]) => new Promise((ok, fail) => {
    const css = url.endsWith('.css'), el = doc.createElement(css ? 'link' : 'script');
    el.integrity = integrity; el.crossOrigin = 'anonymous';
    el.onload = ok; el.onerror = () => fail(new Error(`couldn't load ${url.split('/').pop()}`));
    if (css) { el.rel = 'stylesheet'; el.href = url; } else { el.async = false; el.src = url; }
    doc.head.appendChild(el);
  });
  const p = Promise.all(XTERM_FILES.map(add)).then(() => ({ Terminal: win.Terminal, FitAddon: win.FitAddon && win.FitAddon.FitAddon }));
  win.__ewXterm = p;
  p.catch(() => { if (win.__ewXterm === p) win.__ewXterm = null; });
  return p;
};

// ── Shared state ────────────────────────────────────────────────────────────────────────────
// What the board printed, kept for the Console (which may open later).
class ConsoleBus {
  constructor() { this.chunks = []; this.size = 0; this.listeners = new Set(); }
  write(bytes) {
    this.chunks.push(bytes); this.size += bytes.length;
    while (this.size > 256 * 1024 && this.chunks.length > 1) this.size -= this.chunks.shift().length;
    for (const f of this.listeners) f(bytes);
  }
  // A line from the app itself, dimmed.
  note(text) { this.write(new TextEncoder().encode(`\r\n\x1b[2m── ${text} ──\x1b[0m\r\n`)); }
  history() { const out = new Uint8Array(this.size); let k = 0; for (const c of this.chunks) { out.set(c, k); k += c.length; } return out; }
  clear() { this.chunks = []; this.size = 0; }
  subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
}

// A serial device. One link at a time; a tab that needs the port to itself runs inside
// exclusive() (MicroPython, ESP-SDR) or takePort() (Flash: esptool-js opens the port itself).
// A board over Wi-Fi is a device too: its port is a WebReplPort (webrepl.js), so the Console and
// MicroPython work the same; Flash and ESP-SDR need USB.
// `taken(port, device)` says another device of the window has that port already.
class Device {
  constructor(id, taken = () => false) {
    this.id = id; this.taken = taken;
    this.port = null; this.info = null; this.link = null; this.baud = 115200;
    this.owner = null; this.chip = null; this.gone = false;
    this.console = new ConsoleBus();
    this.listeners = new Set();
    this.serial = typeof navigator !== 'undefined' && navigator.serial ? navigator.serial : null;
    if (this.serial) {
      this.onDisconnect = (e) => { if (e.target === this.port || (e.port && e.port === this.port)) { this.gone = true; this.console.note('device unplugged'); this.closeLink(); this.emit(); } };
      this.onConnect = (e) => {
        const p = e.target && e.target.getInfo ? e.target : e.port;
        if (!p) return;
        if (p === this.port) { this.gone = false; this.emit(); return; }
        // A native-USB board (S2/S3 USB-OTG, sometimes USB-Serial/JTAG) re-enumerates after a reset
        // and comes back as a new port: take it when it's the same USB device (and no other device
        // of the window has it), and reopen the console.
        const i = p.getInfo ? p.getInfo() : {};
        if (this.gone && this.info && i.usbVendorId != null && i.usbVendorId === this.info.usbVendorId && i.usbProductId === this.info.usbProductId && !this.taken(p, this)) {
          const baud = this.reopenBaud;
          this.setPort(p);
          this.console.note('device back');
          if (baud) { this.reopenBaud = null; this.ensureLink(baud).catch(() => {}); }
        }
      };
      this.serial.addEventListener('disconnect', this.onDisconnect);
      this.serial.addEventListener('connect', this.onConnect);
    }
  }
  dispose() { if (this.serial) { this.serial.removeEventListener('disconnect', this.onDisconnect); this.serial.removeEventListener('connect', this.onConnect); } this.closeLink(); }
  subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
  emit() { for (const f of this.listeners) f(); }
  get wifi() { return !!(this.port && this.port.webrepl); }
  get label() { return this.wifi ? `WebREPL ${this.port.host}` : this.port ? load('esp').adapterName(this.info) : 'No device'; }
  setPort(port) {
    const same = this.port && port && this.info && port.getInfo && port.getInfo().usbVendorId === this.info.usbVendorId && port.getInfo().usbProductId === this.info.usbProductId;
    this.port = port; this.info = port && port.getInfo ? port.getInfo() : {}; this.gone = false;
    if (!same) this.chip = null;
    this.emit();
  }
  // Another port for this device, from the browser's chooser.
  async choose() {
    if (this.wifi) throw new Error('This board is connected over Wi-Fi. To use another one, disconnect it (×) or connect over Wi-Fi again.');
    if (!this.serial) throw new Error('This browser has no Web Serial. Use Chrome or Edge on a computer.');
    const port = await this.serial.requestPort();
    if (port !== this.port) {
      if (this.taken(port, this)) { const e = new Error('That port is already open as another device.'); e.code = 'taken'; e.port = port; throw e; }
      await this.closeLink(); this.setPort(port);
    }
    return port;
  }
  async ensureLink(baud = this.baud) {
    if (!this.port) throw new Error('Choose a device first.');
    // Over WebREPL there's no baud rate: any open link will do.
    if (this.link && this.link.isOpen && (this.link.baud === baud || this.wifi)) return this.link;
    await this.closeLink();
    const { Link } = load('serial');
    const link = new Link(this.port, {
      onData: (b) => this.console.write(b),
      onClose: () => { if (this.link === link) { this.link = null; if (this.wifi) this.console.note('WebREPL closed'); this.emit(); } },
      onError: (e) => this.console.note(`serial: ${errMsg(e)}`),
    });
    await link.open(baud);
    this.link = link; this.baud = baud; this.gone = false;
    this.emit();
    return link;
  }
  async closeLink() { const l = this.link; this.link = null; if (l) { await l.close(); this.emit(); } }
  claimCheck(name) { if (this.owner && this.owner !== name) throw new Error(`The port is in use (${this.owner}).`); }
  async exclusive(name, baud, fn) {
    this.claimCheck(name);
    this.owner = name; this.emit();
    try {
      const link = await this.ensureLink(baud || this.baud);
      const release = link.claim(name);
      try { return await fn(link); } finally { release(); }
    } finally { this.owner = null; this.emit(); }
  }
  async takePort(name, fn) {
    this.claimCheck(name);
    if (!this.port) throw new Error('Choose a device first.');
    if (this.wifi) throw new Error(`${name} needs the board on USB. Over Wi-Fi there are the Console and MicroPython.`);
    this.owner = name; this.emit();
    const baud = this.baud, wasOpen = !!this.link;
    try { await this.closeLink(); return await fn(this.port); } finally {
      this.owner = null; this.emit();
      if (wasOpen || name === 'Flash') { try { await this.ensureLink(baud); } catch (_) { this.reopenBaud = baud; /* re-enumerating: onConnect reopens it */ } }
    }
  }
}

// The window's devices: any number of serial ports at once, each with its own link and console.
// There's always one (an empty one, "Choose device…", when nothing is connected); `current` is
// the one the toolbar acts on.
const hex4 = (n) => (n == null ? '----' : n.toString(16).padStart(4, '0'));
class DeviceSet {
  constructor() {
    this.list = []; this.currentId = null; this.next = 1; this.listeners = new Set();
    this.serial = typeof navigator !== 'undefined' && navigator.serial ? navigator.serial : null;
    this.add();
  }
  subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
  emit() { for (const f of this.listeners) f(); }
  get current() { return this.list.find((d) => d.id === this.currentId) || this.list[0]; }
  get(id) { return this.list.find((d) => d.id === id) || null; }
  add(port) {
    const d = new Device(`d${this.next++}`, (p, self) => this.list.some((o) => o !== self && o.port === p));
    d.subscribe(() => this.emit());
    this.list.push(d);
    if (port) d.setPort(port);
    this.currentId = d.id;
    this.emit();
    return d;
  }
  select(id) { if (this.get(id) && id !== this.currentId) { this.currentId = id; this.emit(); } }
  remove(id) {
    const d = this.get(id);
    if (!d) return;
    if (d.owner) throw new Error(`${this.nameOf(d)} is busy (${d.owner}).`);
    d.dispose();
    this.list = this.list.filter((o) => o !== d);
    if (!this.list.length) this.add();
    else if (this.currentId === id) this.currentId = this.list[0].id;
    this.emit();
  }
  // One more USB serial device, from the browser's chooser. It goes into the empty slot if there
  // is one; a port that's already here just becomes the current device.
  async connect() {
    if (!this.serial) throw new Error('This browser has no Web Serial. Use Chrome or Edge on a computer.');
    const port = await this.serial.requestPort();
    const have = this.list.find((d) => d.port === port);
    if (have) { this.select(have.id); return { device: have, existed: true }; }
    const empty = this.list.find((d) => !d.port);
    if (empty) { empty.setPort(port); this.select(empty.id); return { device: empty, existed: false }; }
    return { device: this.add(port), existed: false };
  }
  // A board over Wi-Fi (WebREPL), logged in before it's added: { device, existed }. The same
  // address again gives the device that has it (logged in again if its link had closed).
  async connectWebRepl(opts) {
    const { WebReplPort } = load('webrepl');
    const port = new WebReplPort(opts);
    const have = this.list.find((d) => d.wifi && d.port.webrepl === port.webrepl);
    if (have && have.link) { this.select(have.id); return { device: have, existed: true }; }
    const empty = have || this.list.find((d) => !d.port);
    const d = empty || this.add();
    // The board turned someone else away (it takes one client at a time): a note, not board output,
    // at most one every 30 s (a page that keeps reconnecting knocks every few seconds).
    let noted = 0, since = 0;
    port.onNotice = (from) => {
      if (Date.now() - noted < 30000) { since++; return; }
      d.console.note(`WebREPL turned away ${from}${since ? ` (${since + 1} tries since the last note)` : ''}: it takes one client at a time`);
      noted = Date.now(); since = 0;
    };
    d.setPort(port);
    try { await d.ensureLink(); } catch (e) {
      if (empty) { d.setPort(null); d.emit(); } else this.remove(d.id);
      throw e;
    }
    this.select(d.id);
    return { device: d, existed: !!have };
  }
  // A short name, numbered when two devices would read the same ("ESP32-C3 2").
  nameOf(d) {
    const base = (o) => (o.port ? o.chip || o.label : 'No device');
    const same = this.list.filter((o) => base(o) === base(d));
    return same.length > 1 ? `${base(d)} ${same.indexOf(d) + 1}` : base(d);
  }
  // Keys that find the same ports next time: USB vendor:product, and which of those it was.
  keyOf(d) {
    const i = d.info || {}, k = `${hex4(i.usbVendorId)}:${hex4(i.usbProductId)}`;
    const same = this.list.filter((o) => o.port && `${hex4((o.info || {}).usbVendorId)}:${hex4((o.info || {}).usbProductId)}` === k);
    return `${k}#${same.indexOf(d)}`;
  }
  // The ports of last time, among those the user already allowed (no chooser). Without a saved
  // list, a single allowed port is taken. Returns the device id for each saved key (or null).
  async restore(keys) {
    if (!this.serial) return [];
    let ports = [];
    try { ports = await this.serial.getPorts(); } catch (_) { return []; }
    const count = {};
    const keyed = ports.map((port) => {
      const i = port.getInfo ? port.getInfo() : {}, k = `${hex4(i.usbVendorId)}:${hex4(i.usbProductId)}`;
      count[k] = (count[k] || 0) + 1;
      return { port, key: `${k}#${count[k] - 1}` };
    });
    const wanted = Array.isArray(keys) && keys.length ? keys : ports.length === 1 ? [keyed[0].key] : [];
    const ids = wanted.map((key) => {
      const hit = keyed.find((p) => p.key === key);
      if (!hit || this.list.some((d) => d.port === hit.port)) return null;
      const empty = this.list.find((d) => !d.port);
      if (empty) { empty.setPort(hit.port); return empty.id; }
      return this.add(hit.port).id;
    });
    if (this.list.length) this.currentId = this.list[0].id;
    this.emit();
    return ids;
  }
  dispose() { for (const d of this.list) d.dispose(); }
}

// What the decoders heard.
const MAX_PACKETS = 50000;
class Capture {
  constructor() { this.list = []; this.next = 1; this.listeners = new Set(); this.timer = null; this.version = 0; this.sources = new Set(); }
  subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
  notify(now) {
    if (now) { clearTimeout(this.timer); this.timer = null; this.version++; for (const f of this.listeners) f(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.version++; for (const f of this.listeners) f(); }, 250);
  }
  add(rec) {
    rec.no = this.next++;
    rec.fields['frame.number'] = rec.no;
    this.list.push(rec);
    if (this.list.length > MAX_PACKETS) this.list.splice(0, this.list.length - MAX_PACKETS);
    this.notify();
    if (this.onAdd) { try { this.onAdd(rec); } catch (e) { console.error('esp-workbench: sightings', e); } }
  }
  replace(records) { this.list = []; this.next = 1; for (const r of records.slice(-MAX_PACKETS)) { r.no = this.next++; r.fields['frame.number'] = r.no; this.list.push(r); } this.notify(true); }
  clear() { this.list = []; this.next = 1; this.notify(true); }
  // A radio tab says it's capturing (the Packets toolbar shows it).
  setLive(name, on) { if (on) this.sources.add(name); else this.sources.delete(name); this.notify(true); }
}

// What the radios heard, as devices (the Devices tab): every live packet a decoder adds, and what
// a scanning board reports (ui-devices.js), goes through identify.js into one Inventory.
class Sightings {
  constructor() { this.inv = new (load('inventory').Inventory)(); this.tables = null; this.tablesReady = false; }
  identify(raw) { const I = load('identify'); return raw.kind === 'wifi' ? I.wifi(raw) : I.ble(raw); }
  ble(o, source, time) {
    const raw = { kind: 'ble', address: o.address, random: !!o.random, pdu: o.pdu, data: o.data };
    return this.inv.add(this.identify(raw), { rssi: o.rssi, source, time, raw });
  }
  wifi(o, source, time) {
    const raw = { kind: 'wifi', ssid: o.ssid, bssid: o.bssid, channel: o.channel, security: o.security, hidden: o.hidden };
    return this.inv.add(this.identify(raw), { rssi: o.rssi, source, time, raw });
  }
  // A packet row from Radio (or a scanner's, unless it's been counted already).
  record(rec) {
    if (rec.bad || rec.noInventory) return null;
    const I = load('identify'), f = rec.fields || {};
    if (rec.proto === 'BLE') {
      const raw = I.bleFromFrame(rec.bytes);
      return raw ? this.inv.add(I.ble(raw), { rssi: f['ble.rssi'], source: rec.source, time: rec.time, raw, channel: f['ble.channel'] }) : null;
    }
    const id = I.fromRecord(rec);
    return id ? this.inv.add(id, { source: rec.source, time: rec.time }) : null;
  }
  // The full name tables, once: then everything heard so far is named again.
  loadTables() {
    if (!this.tables) {
      this.tables = Promise.all([fetchChecked(...ID_TABLES.bt), fetchChecked(...ID_TABLES.oui)]).then(([bt, oui]) => {
        load('identify').setTables({ bt: JSON.parse(bt), oui });
        this.tablesReady = true;
        this.inv.reidentify((raw) => this.identify(raw));
      }).catch((e) => { this.tables = null; throw new Error(`Couldn't load the name tables (${errMsg(e)})`); });
    }
    return this.tables;
  }
}

// ── The window ──────────────────────────────────────────────────────────────────────────────
// The views. Every one but Devices and Packets is a view of one device; several can be open at once, in up
// to three panes side by side (layout.js), with a tab strip each.
const TABS = [
  { id: 'flash', label: 'Flash', icon: 'bolt', file: 'ui-flash', owner: 'Flash' },
  { id: 'console', label: 'Console', icon: 'terminal', file: 'ui-console' },
  { id: 'upy', label: 'MicroPython', icon: 'code', file: 'ui-upy', owner: 'MicroPython' },
  { id: 'radio', label: 'Radio', icon: 'graphic_eq', file: 'ui-radio', owner: 'ESP-SDR' },
  { id: 'devices', label: 'Devices', icon: 'radar', file: 'ui-devices' },
  { id: 'packets', label: 'Packets', icon: 'table_rows', file: 'ui-packets' },
];
const TAB_BY_ID = Object.fromEntries(TABS.map((t) => [t.id, t]));

function useChanges(source) {
  const [n, set] = useState(0);
  useEffect(() => source.subscribe(() => set((v) => v + 1)), [source]);
  return n;
}

function App({ win, props, register, initialFile }) {
  const rootRef = useRef(null), gridRef = useRef(null);
  const ctxRef = useRef(null);
  if (!ctxRef.current) {
    const devices = new DeviceSet(), capture = new Capture(), sightings = new Sightings();
    capture.onAdd = (rec) => sightings.record(rec);
    const c = {
      platform, fs, win, load, mkdirp, announce, sleep, errMsg, readState, saveState, loadEsptool, loadRtl, loadXterm, fetchChecked,
      HOME, DATA_DIR, APP_DIR, devices, capture, sightings, scans: new Map(), anchor: () => rootRef.current, toast: () => {}, setTab: () => {}, addDevice: () => {},
      // A capture file to open (Open with, or the app opened on one); the Packets tab takes it.
      pendingCapture: capturePath(initialFile), openCapture: null,
      // A recording to open: the Radio tab of the device it was opened for takes it (by device id).
      radioInbox: { path: radioPath(initialFile), takers: new Map() },
    };
    // The current device (each tab gets its own device through ctxFor).
    Object.defineProperty(c, 'device', { get: () => devices.current, enumerable: true });
    ctxRef.current = c;
  }
  const ctx = ctxRef.current, devs = ctx.devices, L = load('layout');
  const devVersion = useChanges(devs);
  const saved = useMemo(() => readState(), []);
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  ctx.toast = (text, kind = 'info') => {
    clearTimeout(toastTimer.current);
    setToast({ text: String(text), kind });
    toastTimer.current = setTimeout(() => setToast(null), kind === 'error' ? 6500 : 3200);
  };

  // The panes. null until the ports of last time are back, so the saved tabs find their devices.
  const [layout, setLayout] = useState(null);
  const layoutRef = useRef(null);
  layoutRef.current = layout;
  const early = useRef([]);
  const update = (fn) => { if (!layoutRef.current) { early.current.push(fn); return; } setLayout((l) => fn(l)); };
  const openView = (view, devId, group) => {
    const id = TAB_BY_ID[view] && L.DEVICE_VIEWS.includes(view) ? devId || devs.current.id : null;
    if (id) devs.select(id);
    update((l) => L.open(l, L.tabKey(view, id), group));
  };
  ctx.setTab = (view) => openView(view);
  // Tabs that were shown once stay mounted (hidden) until they're closed, so they keep their state.
  const [seen, setSeen] = useState(() => new Set());
  const visibleKeys = layout ? layout.groups.map((g) => g.active).filter(Boolean) : [];
  useEffect(() => { if (visibleKeys.some((k) => !seen.has(k))) setSeen((s) => new Set([...s, ...visibleKeys])); }, [visibleKeys.join(' ')]);
  // Each device's tabs get a context whose `device` is theirs.
  const tabCtxs = useRef(new Map());
  const ctxFor = (devId) => {
    if (!devId) return ctx;
    let c = tabCtxs.current.get(devId);
    const dev = devs.get(devId);
    if (!c && dev) {
      c = Object.create(ctx, {
        device: { value: dev, enumerable: true },
        setTab: { value: (view) => openView(view, devId) },
        liveName: { get: () => `Radio · ${devs.nameOf(dev)}` },
      });
      tabCtxs.current.set(devId, c);
    }
    return c || null;
  };

  const [views, setViews] = useState({});
  useEffect(() => {
    // Each tab's component, from its file.
    const v = {};
    for (const t of TABS) {
      try { v[t.id] = load(t.file).default; } catch (e) { console.error(`esp-workbench: ${t.file}`, e); v[t.id] = () => <div className="ew-empty error">{`${t.label} couldn't load: ${errMsg(e)}`}</div>; }
    }
    setViews(v);
    let done = false;
    const begin = (ids) => {
      if (done) return;
      done = true;
      let l = L.restore(saved.layout, (i) => ids[i] || null);
      if (!l) {
        // At first: the current device's serial output, plus the tab version 1.0 had open.
        const cur = devs.current.id, first = L.tabKey('console', cur);
        const old = saved.tab && saved.tab !== 'console' && TAB_BY_ID[saved.tab] ? L.tabKey(saved.tab, cur) : null;
        l = L.make(old ? [first, old] : [first], old || first);
      }
      if (initialFile) l = L.open(l, radioPath(initialFile) ? L.tabKey('radio', devs.current.id) : 'packets');
      for (const fn of early.current) l = fn(l);
      early.current = [];
      setLayout(l);
    };
    devs.restore(saved.devices).then(begin, () => begin([]));
    const fallback = setTimeout(() => begin([]), 2500);
    const openFile = (path) => {
      if (radioPath(path)) {
        const box = ctx.radioInbox, take = box.takers.get(devs.current.id);
        openView('radio');
        if (take) take(path); else box.path = path;
        return;
      }
      openView('packets');
      if (ctx.openCapture) ctx.openCapture(path); else ctx.pendingCapture = path;
    };
    const unregister = register({ ctx, setTab: ctx.setTab, openFile });
    win.__espWorkbench = { ctx, load, setTab: ctx.setTab, open: openView, devices: devs, sightings: ctx.sightings, layout: () => layoutRef.current, tab: () => null };
    return () => { clearTimeout(fallback); unregister(); devs.dispose(); delete win.__espWorkbench; };
  }, []);

  const focusedKey = layout ? L.current(layout) : null;
  const focused = focusedKey ? L.parseKey(focusedKey) : null;
  useEffect(() => { if (win.__espWorkbench) win.__espWorkbench.tab = () => (focused ? focused.view : null); }, [focusedKey]);
  // The focused tab's device is the current one.
  useEffect(() => { if (focused && focused.dev) devs.select(focused.dev); }, [focusedKey]);
  // Saved: the panes, and which ports they used (by USB ids, for restore()). Boards over Wi-Fi
  // aren't kept (their password isn't saved), and neither are their tabs.
  useEffect(() => {
    if (!layout) return;
    const withPort = devs.list.filter((d) => d.port && !d.wifi);
    saveState({ layout: L.save(layout, (id) => withPort.findIndex((d) => d.id === id)), devices: withPort.map((d) => devs.keyOf(d)) });
  }, [layout, devVersion]);

  // Each strip keeps its active tab in view.
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    for (const el of grid.querySelectorAll('.ew-tabstrip > .ew-tab.on')) {
      const strip = el.parentElement;
      if (el.offsetLeft < strip.scrollLeft) strip.scrollLeft = el.offsetLeft;
      else if (el.offsetLeft + el.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = el.offsetLeft + el.offsetWidth - strip.clientWidth;
    }
  }, [layout]);

  const device = devs.current;
  const nameOf = (d) => devs.nameOf(d);
  const chooseFor = async (d) => {
    try { await d.choose(); ctx.toast(`${d.label} selected`); }
    catch (e) {
      if (e && e.name === 'NotFoundError') return;
      if (e && e.code === 'taken') { const o = devs.list.find((x) => x.port === e.port); if (o) showDevice(o.id); ctx.toast(`That port is already open as ${o ? nameOf(o) : 'another device'}.`); return; }
      ctx.toast(errMsg(e), 'error');
    }
  };
  // Another device: its serial output opens in the focused pane.
  const addDevice = async () => {
    try {
      const { device: d, existed } = await devs.connect();
      if (existed) { ctx.toast(`${nameOf(d)} is already connected`); showDevice(d.id); return; }
      ctx.toast(`${d.label} connected`);
      openView('console', d.id);
    } catch (e) { if (e && e.name === 'NotFoundError') return; ctx.toast(errMsg(e), 'error'); }
  };
  ctx.addDevice = addDevice;
  // A board over Wi-Fi: its `view` (MicroPython or Console) opens in the focused pane.
  ctx.connectWebRepl = async (opts, view = 'upy') => {
    const { device: d, existed } = await devs.connectWebRepl(opts);
    ctx.toast(existed ? `${nameOf(d)} is already connected` : `${d.label} connected`);
    openView(view, d.id);
    return d;
  };
  // A device chip: show that device's tab (the focused view if it has it open, else any of its
  // tabs), or open its Console in the focused pane.
  const showDevice = (id) => {
    devs.select(id);
    const l = layoutRef.current;
    if (!l) return;
    const all = l.groups.flatMap((g) => g.tabs).filter((k) => L.parseKey(k).dev === id);
    const same = focused && focused.dev ? L.tabKey(focused.view, id) : null;
    update((x) => L.open(x, same && all.includes(same) ? same : all[0] || L.tabKey('console', id)));
  };
  const removeDevice = (d) => {
    if (d.owner) { ctx.toast(`${nameOf(d)} is busy (${d.owner}).`, 'error'); return; }
    update((l) => L.dropDevice(l, d.id));
    tabCtxs.current.delete(d.id);
    try { devs.remove(d.id); } catch (e) { ctx.toast(errMsg(e), 'error'); }
  };
  const closeTab = (key) => {
    const { view, dev } = L.parseKey(key), d = dev ? devs.get(dev) : null, t = TAB_BY_ID[view];
    if (d && t && t.owner && d.owner === t.owner && !win.confirm(`${t.label} is still working on ${nameOf(d)}. Close it anyway?`)) return;
    if (view === 'devices' && ctx.scans.size && !win.confirm('Boards are still scanning. Stop them and close Devices?')) return;
    update((l) => L.close(l, key));
    setSeen((s) => { if (!s.has(key)) return s; const n = new Set(s); n.delete(key); return n; });
  };
  const closeGroup = (gi) => {
    const g = layoutRef.current && layoutRef.current.groups[gi];
    if (!g) return;
    // Closing its last tab closes the pane (layout.close); an empty one goes at once.
    if (!g.tabs.length) update((l) => L.removeGroup(l, gi));
    else for (const k of g.tabs.slice()) closeTab(k);
  };
  const openHere = (key, gi) => update((l) => (L.where(l, key) >= 0 ? L.move(l, key, gi) : L.open(l, key, gi)));

  // Dragging tabs between panes, and the sashes between panes.
  const dragKey = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [dropAt, setDropAt] = useState(null); // `${group}:${'here' | 'split'}`
  const endDrag = () => { dragKey.current = null; setDragging(false); setDropAt(null); };
  const dropInto = (gi, zone, before) => {
    const k = dragKey.current;
    endDrag();
    if (!k) return;
    if (zone === 'split') update((l) => { const s = L.split(l, gi); return s === l ? l : L.move(s, k, gi + 1); });
    else update((l) => L.move(l, k, gi, before && before !== k ? before : undefined));
  };
  const [sash, setSash] = useState(0);
  const startSash = (gi) => (e) => {
    const grid = gridRef.current;
    if (!grid || e.button !== 0) return;
    e.preventDefault();
    const a = grid.querySelector(`.ew-group-head[data-group="${gi - 1}"]`), b = grid.querySelector(`.ew-group-head[data-group="${gi}"]`);
    if (!a || !b) return;
    const x0 = a.getBoundingClientRect().left, x1 = b.getBoundingClientRect().right, doc = grid.ownerDocument;
    setSash(gi);
    const move = (ev) => { if (x1 > x0) update((l) => L.resize(l, gi, (ev.clientX - x0) / (x1 - x0))); };
    const up = () => { doc.removeEventListener('pointermove', move); doc.removeEventListener('pointerup', up); setSash(0); };
    doc.addEventListener('pointermove', move);
    doc.addEventListener('pointerup', up);
  };

  const status = device.owner ? `${device.owner}` : device.link ? `${device.baud.toLocaleString()} baud` : device.port ? (device.gone ? 'unplugged' : 'closed') : '';
  const groups = layout ? layout.groups : [];
  const col = (gi) => 2 * gi + 1;
  const template = groups.map((g, i) => `minmax(0, ${layout.sizes[i]}fr)`).join(' 5px ');
  const paneKeys = layout ? groups.flatMap((g) => g.tabs).filter((k) => seen.has(k) || visibleKeys.includes(k)) : [];
  // A stable order (view, then device), so moving a tab between panes never remounts it.
  paneKeys.sort((p, q) => { const a = L.parseKey(p), b = L.parseKey(q); return L.VIEWS.indexOf(a.view) - L.VIEWS.indexOf(b.view) || String(a.dev).localeCompare(String(b.dev)); });
  const many = devs.list.length > 1;
  const connected = devs.list.filter((d) => d.port);
  return (
    <div className={`ew-app${many ? ' many' : ''}`} ref={rootRef}>
      <div className="ew-toolbar">
        <div className="ew-devices" data-role="devices">
          {devs.list.map((d) => {
            const cur = d === device;
            const st = d.owner ? d.owner : d.link ? (d.wifi ? 'Wi-Fi' : `${d.baud.toLocaleString()} baud`) : d.port ? (d.gone ? 'unplugged' : 'closed') : '';
            return (
              <div key={d.id} className={`ew-device${d.port ? ' on' : ''}${d.gone ? ' gone' : ''}${cur && many ? ' current' : ''}`} data-device={d.id}>
                <button className="ew-device-main" data-action={cur ? 'choose-device' : 'select-device'} onClick={() => (cur ? chooseFor(d) : showDevice(d.id))}
                  title={cur ? (d.wifi ? `Over Wi-Fi (WebREPL ${d.port.webrepl})` : d.port ? 'Choose another port for this device' : 'Choose a USB serial device') : `Show ${nameOf(d)}`}>
                  <span className="ms">{d.wifi ? 'wifi' : 'usb'}</span>
                  <span className="ew-device-text">
                    <b>{d.port ? (many ? nameOf(d) : d.label) : 'Choose device…'}</b>
                    {st || d.chip ? (
                      <span className="ew-device-sub">
                        {st ? <i data-status={cur ? 'device' : undefined}>{st}</i> : null}
                        {d.chip ? <i data-status={cur ? 'chip' : undefined}>{many && d.chip === nameOf(d).replace(/ \d+$/, '') ? d.label : d.chip}</i> : null}
                      </span>
                    ) : null}
                  </span>
                </button>
                {many ? <button className="ew-device-x" data-action="remove-device" aria-label={`Disconnect ${nameOf(d)}`} title="Disconnect and close its tabs" onClick={() => removeDevice(d)}><span className="ms">close</span></button> : null}
              </div>
            );
          })}
        </div>
        {devs.serial && device.port ? <button className="ew-add-device" data-action="add-device" onClick={addDevice} title="Connect another USB serial device"><span className="ms">add</span></button> : null}
        <div className="ew-seg ew-tabs" role="tablist" title="Open a view of the current device">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={!!focused && focused.view === t.id} className={focused && focused.view === t.id ? 'on' : ''} data-tab={t.id} title={L.DEVICE_VIEWS.includes(t.id) ? `${t.label} · ${nameOf(device)}` : t.label} onClick={() => openView(t.id)}>
              <span className="ms">{t.icon}</span><span className="lbl">{t.label}</span>
            </button>
          ))}
        </div>
        <span className="ew-spacer" />
        {device.link ? <button className="ew-btn" data-action="close-port" onClick={() => device.closeLink()} disabled={!!device.owner} title={device.wifi ? `Hang up WebREPL (${device.port.webrepl})` : `Close ${nameOf(device)}'s serial port`}><span className="ms">link_off</span><span className="lbl">{device.wifi ? 'Hang up' : 'Close port'}</span></button> : null}
      </div>
      {!devs.serial ? <div className="ew-banner">This browser has no Web Serial, so boards can't be reached over USB. Use Chrome or Edge on a computer. MicroPython boards over Wi-Fi (MicroPython › Wi-Fi…) and capture files in Packets still work.</div> : null}
      <div className={`ew-panes${dragging ? ' dragging' : ''}${sash ? ' resizing' : ''}`} ref={gridRef} style={{ gridTemplateColumns: template || '1fr' }} data-groups={groups.length}>
        {groups.map((g, gi) => (
          <div key={`h${gi}`} className={`ew-group-head${layout.focus === gi ? ' focus' : ''}`} data-group={gi} style={{ gridColumn: col(gi), gridRow: 1 }}
            onDragOver={(e) => { if (dragKey.current) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
            onDrop={(e) => { if (!dragKey.current) return; e.preventDefault(); const t = e.target.closest && e.target.closest('[data-open-tab]'); dropInto(gi, 'here', t ? t.getAttribute('data-open-tab') : null); }}>
            <div className="ew-tabstrip" role="tablist" onWheel={(e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY; }}>
              {g.tabs.map((k) => {
                const { view, dev } = L.parseKey(k), t = TAB_BY_ID[view], d = dev ? devs.get(dev) : null, on = g.active === k;
                const busy = d ? t.owner && d.owner === t.owner : view === 'devices' && ctx.scans.size > 0;
                return (
                  <div key={k} className={`ew-tab${on ? ' on' : ''}`} data-open-tab={k} draggable
                    onDragStart={(e) => { dragKey.current = k; e.dataTransfer.setData('application/x-ew-tab', k); e.dataTransfer.effectAllowed = 'move'; setDragging(true); }}
                    onDragEnd={endDrag}
                    onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(k); } }}>
                    <button className="ew-tab-main" role="tab" aria-selected={on} onClick={() => update((l) => L.open(l, k))} title={d ? `${t.label} · ${nameOf(d)}` : t.label}>
                      <span className="ms">{t.icon}</span><span className="ew-tab-name">{t.label}</span>
                      {d && many ? <span className="ew-tab-sub">{nameOf(d)}</span> : null}
                      {busy ? <span className="ew-tab-dot" title={`${t.label} is working`} /> : null}
                    </button>
                    <button className="ew-tab-x" data-action="close-tab" aria-label={`Close ${t.label}`} onClick={() => closeTab(k)}><span className="ms">close</span></button>
                  </div>
                );
              })}
            </div>
            <div className="ew-group-actions">
              <button className="ew-icon" data-action="split" title="Split right: a new pane beside this one" onClick={() => update((l) => L.split(l, gi))} disabled={groups.length >= L.MAX_GROUPS}><span className="ms">vertical_split</span></button>
              {groups.length > 1 ? <button className="ew-icon" data-action="close-group" title="Close this pane and its tabs" onClick={() => closeGroup(gi)}><span className="ms">close</span></button> : null}
            </div>
          </div>
        ))}
        {groups.map((g, gi) => (gi ? <div key={`s${gi}`} className={`ew-sash${sash === gi ? ' active' : ''}`} data-sash={gi} style={{ gridColumn: col(gi) - 1 }} onPointerDown={startSash(gi)} onDoubleClick={() => update((l) => L.resize(l, gi, 0.5))} title="Drag to resize; double-click to even out" /> : null))}
        {groups.map((g, gi) => (!g.tabs.length ? (
          <div key={`e${gi}`} className="ew-empty-pane" data-empty-group={gi} style={{ gridColumn: col(gi) }} onMouseDown={() => update((l) => L.focus(l, gi))}>
            <div className="ew-empty-card">
              <span className="ms">vertical_split</span>
              <b>Empty pane</b>
              <p>Open a view here, or drag a tab in.</p>
              {(connected.length ? connected : [device]).map((d) => (
                <div className="ew-row" key={d.id}>
                  {many ? <span className="ew-empty-dev">{nameOf(d)}</span> : null}
                  {TABS.filter((t) => L.DEVICE_VIEWS.includes(t.id)).map((t) => (
                    <button key={t.id} className="ew-btn small" data-action="open-here" data-view={t.id} data-device={d.id} onClick={() => { devs.select(d.id); openHere(L.tabKey(t.id, d.id), gi); }}><span className="ms">{t.icon}</span>{t.label}</button>
                  ))}
                </div>
              ))}
              <div className="ew-row">
                <button className="ew-btn small" data-action="open-here" data-view="devices" onClick={() => openHere('devices', gi)}><span className="ms">radar</span>Devices</button>
                <button className="ew-btn small" data-action="open-here" data-view="packets" onClick={() => openHere('packets', gi)}><span className="ms">table_rows</span>Packets</button>
                {devs.serial ? <button className="ew-btn small" data-action="add-device" onClick={addDevice}><span className="ms">add</span>Connect another device…</button> : null}
              </div>
            </div>
          </div>
        ) : null))}
        {paneKeys.map((k) => {
          const { view, dev } = L.parseKey(k), gi = L.where(layout, k), View = views[view], c = ctxFor(dev);
          if (!View || gi < 0 || !c) return null;
          const shown = layout.groups[gi].active === k;
          return (
            <section key={k} className="ew-pane" data-pane={view} data-device={dev || undefined} data-key={k} hidden={!shown} style={{ gridColumn: col(gi) }}
              onMouseDownCapture={() => update((l) => L.focus(l, gi))}>
              <View ctx={c} active={shown} />
            </section>
          );
        })}
        {dragging ? groups.map((g, gi) => (
          <div key={`d${gi}`} className="ew-drop" data-drop-group={gi} style={{ gridColumn: col(gi) }}>
            {['here', 'split'].filter((z) => z === 'here' || groups.length < L.MAX_GROUPS).map((z) => (
              <div key={z} className={`${z}${dropAt === `${gi}:${z}` ? ' over' : ''}`} data-drop={z}
                onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropAt !== `${gi}:${z}`) setDropAt(`${gi}:${z}`); }}
                onDragLeave={() => setDropAt((v) => (v === `${gi}:${z}` ? null : v))}
                onDrop={(e) => { e.preventDefault(); dropInto(gi, z); }}>
                <span className="ms">{z === 'here' ? 'tab_move' : 'vertical_split'}</span>{z === 'here' ? 'Move here' : 'Split right'}
              </div>
            ))}
          </div>
        )) : null}
      </div>
      {toast ? <div className={`ew-toast ${toast.kind}`} role="status">{toast.text}</div> : null}
    </div>
  );
}

// ── Styles ──────────────────────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the --vs-* tokens of Settings, Files and Neural Network Builder). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent. */
:root {
  --vs-font: ${FONT};
  --vs-text: rgba(255, 255, 255, 0.96); --vs-text-2: rgba(255, 255, 255, 0.68); --vs-text-3: rgba(255, 255, 255, 0.45);
  --vs-fill: rgba(255, 255, 255, 0.075); --vs-fill-2: rgba(255, 255, 255, 0.13); --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.22); --vs-stroke: rgba(255, 255, 255, 0.13); --vs-separator: rgba(255, 255, 255, 0.1);
  --vs-selected-rim: rgba(255, 255, 255, 0.6); --vs-scroll: rgba(255, 255, 255, 0.22); --vs-dialog-bg: rgba(44, 45, 52, 0.96);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff; --danger: #ff6961; --ok: #30d158; --warn: #ffd60a;
  --row-ble: rgba(191, 90, 242, 0.16); --row-adsb: rgba(100, 210, 255, 0.14); --row-ook: rgba(255, 214, 10, 0.13);
  --row-wifi: rgba(48, 209, 88, 0.13); --row-wpan: rgba(255, 159, 10, 0.15); --row-bt: rgba(94, 92, 230, 0.24); --row-ais: rgba(0, 199, 190, 0.17);
  --row-bad: rgba(255, 69, 58, 0.22); --row-sel: rgba(10, 132, 255, 0.45); --hex-hl: rgba(10, 132, 255, 0.5);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86); --vs-text-2: rgba(0, 0, 0, 0.58); --vs-text-3: rgba(0, 0, 0, 0.4);
  --vs-fill: rgba(255, 255, 255, 0.55); --vs-fill-2: rgba(0, 0, 0, 0.06); --vs-fill-3: rgba(255, 255, 255, 0.9);
  --vs-recessed: rgba(0, 0, 0, 0.055); --vs-stroke: rgba(0, 0, 0, 0.08); --vs-separator: rgba(0, 0, 0, 0.09);
  --vs-selected-rim: rgba(0, 0, 0, 0.22); --vs-scroll: rgba(0, 0, 0, 0.22); --vs-dialog-bg: rgba(248, 248, 250, 0.97);
  --accent: #007aff; --danger: #d70015; --ok: #1f9d47; --warn: #b38600;
  --row-ble: rgba(175, 82, 222, 0.13); --row-adsb: rgba(0, 122, 255, 0.1); --row-ook: rgba(255, 204, 0, 0.18);
  --row-wifi: rgba(52, 199, 89, 0.15); --row-wpan: rgba(255, 149, 0, 0.16); --row-bt: rgba(88, 86, 214, 0.15); --row-ais: rgba(0, 199, 190, 0.16);
  --row-bad: rgba(255, 59, 48, 0.16); --row-sel: rgba(0, 122, 255, 0.28); --hex-hl: rgba(0, 122, 255, 0.3);
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button, input, select, textarea { font-family: inherit; font-size: 12px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms { font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none; display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased; font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0; }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.ew-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 12px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.ew-spacer { flex: 1; min-width: 4px; }
.ew-toolbar { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; }
.ew-devices { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 0 1 auto; overflow-x: auto; scrollbar-width: none; }
.ew-device { position: relative; display: inline-flex; align-items: center; flex-shrink: 1; height: 38px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); max-width: 250px; min-width: 120px; }
.ew-device.current { box-shadow: inset 0 0 0 1.5px var(--accent); }
.ew-device:hover { background: var(--vs-fill-2); }
.ew-device-main { display: inline-flex; align-items: center; gap: 8px; height: 100%; padding: 0 14px 0 10px; border: 0; border-radius: 999px; background: transparent; color: inherit; cursor: pointer; min-width: 0; text-align: left; }
.ew-device-main .ms { font-size: 20px; color: var(--vs-text-3); }
.ew-device.on .ew-device-main .ms { color: var(--ok); }
.ew-device.gone .ew-device-main .ms { color: var(--danger); }
.ew-device-text { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
.ew-device-text b { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-device-sub { display: flex; min-width: 0; font-size: 10.5px; color: var(--vs-text-3); white-space: nowrap; }
.ew-device-sub i { font-style: normal; overflow: hidden; text-overflow: ellipsis; }
.ew-device-sub i:first-child { flex-shrink: 0; }
.ew-device-sub i + i::before { content: ' · '; }
.ew-device-x { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; margin: 0 8px 0 -6px; flex-shrink: 0; border: 0; border-radius: 50%; background: transparent; color: var(--vs-text-3); cursor: pointer; opacity: 0; }
.ew-device:hover .ew-device-x, .ew-device-x:focus-visible { opacity: 1; }
.ew-device-x:hover { background: var(--vs-fill-3); color: var(--vs-text); }
.ew-device-x .ms { font-size: 15px; }
.ew-add-device { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; flex-shrink: 0; border: 0; border-radius: 50%; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); cursor: pointer; }
.ew-add-device:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.ew-add-device .ms { font-size: 19px; }
.ew-device-main:focus-visible, .ew-add-device:focus-visible, .ew-tab-main:focus-visible, .ew-tab-x:focus-visible, .ew-icon:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.ew-device:focus-visible, .ew-btn:focus-visible, .ew-seg button:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.ew-seg { display: inline-flex; align-items: center; gap: 2px; height: 30px; padding: 2px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); flex-shrink: 0; }
.ew-seg button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 26px; padding: 0 11px 0 9px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2); font-weight: 600; cursor: pointer; white-space: nowrap; }
.ew-seg button .ms { font-size: 16px; }
.ew-seg button:hover:not(:disabled):not(.on) { color: var(--vs-text); }
.ew-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.ew-seg button:disabled { opacity: 0.4; cursor: default; }
.ew-seg.small { height: 26px; } .ew-seg.small button { height: 22px; padding: 0 9px; font-size: 11.5px; }
.ew-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 13px 0 10px; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-weight: 550; cursor: pointer; white-space: nowrap; flex-shrink: 0; }
.ew-btn .ms { font-size: 17px; }
.ew-btn.icon { width: 30px; padding: 0; }
.ew-btn.small { height: 26px; padding: 0 10px 0 8px; font-size: 11.5px; } .ew-btn.small .ms { font-size: 15px; } .ew-btn.small.icon { width: 26px; padding: 0; }
.ew-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.ew-btn:disabled { opacity: 0.4; cursor: default; }
.ew-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.ew-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
.ew-btn.danger { color: var(--danger); box-shadow: inset 0 0 0 1px var(--danger); }
.ew-btn.on { background: var(--vs-fill-3); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.ew-btn.live { background: var(--danger); color: #fff; box-shadow: none; }
.ew-banner { padding: 8px 14px; font-size: 12px; color: var(--vs-text); background: rgba(255, 159, 10, 0.18); border-bottom: 1px solid var(--vs-separator); }
/* Panes side by side (layout.js): a grid with a tab strip row and a content row. Every tab's
   section is a child of the grid, placed in its pane's column, so moving it never remounts it. */
.ew-panes { flex: 1; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); position: relative; }
.ew-panes.resizing { cursor: col-resize; user-select: none; }
.ew-panes.resizing .ew-pane { pointer-events: none; }
.ew-group-head { grid-row: 1; display: flex; align-items: stretch; min-width: 0; height: 34px; border-bottom: 1px solid var(--vs-separator); }
.ew-tabstrip { position: relative; display: flex; flex: 1; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.ew-tab { position: relative; display: flex; align-items: center; flex-shrink: 0; max-width: 240px; min-width: 0; border-right: 1px solid var(--vs-separator); color: var(--vs-text-3); }
.ew-tab:hover { color: var(--vs-text-2); }
.ew-tab.on { color: var(--vs-text); background: var(--vs-fill); }
.ew-tab.on::after { content: ''; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: var(--vs-text-3); }
.ew-group-head.focus .ew-tab.on::after { background: var(--accent); }
.ew-tab-main { display: flex; align-items: center; gap: 6px; height: 100%; min-width: 0; padding: 0 4px 0 12px; border: 0; background: transparent; color: inherit; font-weight: 600; cursor: pointer; white-space: nowrap; }
.ew-tab-main .ms { font-size: 16px; }
.ew-tab-name { flex-shrink: 0; }
.ew-tab-sub { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 500; color: var(--vs-text-3); }
.ew-tab-dot { width: 6px; height: 6px; flex-shrink: 0; border-radius: 3px; background: var(--ok); }
.ew-tab-x { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; margin-right: 6px; flex-shrink: 0; border: 0; border-radius: 6px; background: transparent; color: var(--vs-text-3); cursor: pointer; opacity: 0; }
.ew-tab:hover .ew-tab-x, .ew-tab.on .ew-tab-x, .ew-tab-x:focus-visible { opacity: 1; }
.ew-tab-x:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.ew-tab-x .ms { font-size: 15px; }
.ew-group-actions { display: flex; align-items: center; gap: 2px; padding: 0 6px; flex-shrink: 0; }
.ew-icon { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border: 0; border-radius: 7px; background: transparent; color: var(--vs-text-2); cursor: pointer; }
.ew-icon:hover:not(:disabled) { background: var(--vs-fill-2); color: var(--vs-text); }
.ew-icon:disabled { opacity: 0.35; cursor: default; }
.ew-icon .ms { font-size: 17px; }
.ew-sash { grid-row: 1 / 3; position: relative; z-index: 3; cursor: col-resize; touch-action: none; }
.ew-sash::before { content: ''; position: absolute; top: 0; bottom: 0; left: 2px; width: 1px; background: var(--vs-separator); transition: background 0.12s; }
.ew-sash:hover::before, .ew-sash.active::before { left: 1px; width: 3px; background: var(--accent); }
.ew-pane { grid-row: 2; display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; container-type: inline-size; }
.ew-pane[hidden] { display: none; }
.ew-empty-pane { grid-row: 2; display: flex; align-items: center; justify-content: center; min-width: 0; padding: 20px; overflow: auto; }
.ew-empty-card { display: flex; flex-direction: column; align-items: center; gap: 4px; max-width: 460px; text-align: center; color: var(--vs-text-2); }
.ew-empty-card > .ms { font-size: 34px; color: var(--vs-text-3); }
.ew-empty-card b { font-size: 14px; color: var(--vs-text); }
.ew-empty-card p { margin: 0 0 6px; color: var(--vs-text-3); }
.ew-empty-card .ew-row { justify-content: center; }
.ew-empty-dev { width: 100%; font-weight: 600; color: var(--vs-text-2); }
.ew-drop { grid-row: 2; z-index: 4; display: flex; gap: 6px; padding: 8px; min-width: 0; }
.ew-drop > div { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px; min-width: 0; border-radius: 12px; border: 1.5px dashed var(--vs-stroke); background: rgba(0, 0, 0, 0.12); color: var(--vs-text-3); font-weight: 600; }
.ew-drop > div.split { flex: 0 0 30%; }
.ew-drop > div.over { border-color: var(--accent); background: rgba(10, 132, 255, 0.16); color: var(--vs-text); }
.ew-drop .ms { font-size: 18px; }
.ew-panes.dragging .ew-pane { pointer-events: none; }
.ew-toast { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 50; max-width: min(560px, calc(100% - 40px)); padding: 9px 16px; border-radius: 18px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 8px 26px rgba(0, 0, 0, 0.3); font-size: 12px; text-align: center; animation: ew-toast 0.15s ease-out; }
.ew-toast.error { box-shadow: 0 0 0 1px var(--danger), 0 8px 26px rgba(0, 0, 0, 0.3); }
@keyframes ew-toast { from { opacity: 0; transform: translate(-50%, 6px); } }
.ew-empty { padding: 40px; text-align: center; color: var(--vs-text-3); }
.ew-empty.error { color: var(--danger); }
/* Shared pieces of the tabs */
.ew-split { flex: 1; display: flex; min-height: 0; }
.ew-side { width: 330px; flex-shrink: 0; border-right: 1px solid var(--vs-separator); overflow-y: auto; }
.ew-main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.ew-section { padding: 12px 14px 14px; border-bottom: 1px solid var(--vs-separator); }
.ew-section > header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; font-size: 11px; font-weight: 650; color: var(--vs-text-2); text-transform: uppercase; letter-spacing: 0.05em; }
.ew-text { margin: 0 0 8px; line-height: 1.45; color: var(--vs-text-2); }
.ew-text b { color: var(--vs-text); font-weight: 600; }
.ew-text.error { color: var(--danger); }
.ew-muted { margin: 6px 0 0; font-size: 11px; line-height: 1.45; color: var(--vs-text-3); }
.ew-muted .ew-link { border: 0; background: transparent; color: var(--accent); font: inherit; padding: 0; cursor: pointer; text-decoration: underline; }
.ew-muted code { overflow-wrap: anywhere; }
.ew-row { display: flex; align-items: center; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.ew-grid { display: grid; grid-template-columns: auto 1fr; gap: 5px 12px; font-size: 12px; color: var(--vs-text-2); }
.ew-grid b { color: var(--vs-text); font-weight: 600; overflow-wrap: anywhere; }
.ew-field { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; font-size: 11px; color: var(--vs-text-2); }
.ew-input, .ew-select { height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); outline: none; min-width: 0; }
.ew-select { padding-right: 6px; }
.ew-input:focus, .ew-select:focus { box-shadow: inset 0 0 0 1px var(--accent); }
.ew-input.mono { font-size: 11.5px; }
.ew-check { display: flex; align-items: center; gap: 7px; margin-top: 8px; color: var(--vs-text-2); cursor: pointer; }
.ew-check input { accent-color: var(--accent); }
.ew-log { flex: 1; min-height: 0; margin: 0; padding: 10px 14px; overflow: auto; font-family: var(--mono); font-size: 11.5px; line-height: 1.5; color: var(--vs-text-2); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.ew-log .err { color: var(--danger); } .ew-log .ok { color: var(--ok); } .ew-log .dim { color: var(--vs-text-3); }
.ew-progress { height: 6px; border-radius: 3px; background: var(--vs-recessed); overflow: hidden; }
.ew-progress i { display: block; height: 100%; border-radius: 3px; background: var(--accent); transition: width 0.2s; }
.ew-badge { display: inline-flex; align-items: center; height: 18px; padding: 0 7px; border-radius: 9px; font-size: 10.5px; font-weight: 650; background: var(--vs-fill-2); color: var(--vs-text-2); white-space: nowrap; }
.ew-badge.ok { background: rgba(48, 209, 88, 0.18); color: var(--ok); }
.ew-badge.warn { background: rgba(255, 214, 10, 0.18); color: var(--warn); }
.ew-badge.err { background: rgba(255, 69, 58, 0.18); color: var(--danger); }
.ew-card { padding: 10px 12px; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-card + .ew-card { margin-top: 8px; }
.ew-card.selected { box-shadow: inset 0 0 0 1.5px var(--accent); }
.ew-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ew-table th { position: sticky; top: 0; z-index: 1; padding: 5px 8px; text-align: left; font-size: 10.5px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.04em; background: var(--vs-dialog-bg); white-space: nowrap; }
.ew-table td { padding: 4px 8px; border-top: 1px solid var(--vs-separator); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 0; }
.ew-hint { display: flex; gap: 10px; align-items: flex-start; padding: 12px 14px; margin: 12px 14px 0; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); line-height: 1.45; }
.ew-hint .ms { font-size: 20px; color: var(--accent); }
.ew-hint b { color: var(--vs-text); }
.ew-wifi { margin-top: 10px; }
.ew-wifi > b { font-size: 12px; color: var(--vs-text); }
.ew-wifi-grid { display: grid; grid-template-columns: minmax(0, 1fr) 76px; gap: 8px; }
.ew-wifi .ew-field .ew-input { width: 100%; box-sizing: border-box; }
.ew-wifi .ew-hint { margin: 10px 0 0; padding: 10px 12px; font-size: 11.5px; }
.ew-wifi code { font: 11px ui-monospace, Menlo, monospace; }
.ew-cmd { display: block; margin-top: 6px; padding: 6px 8px; border-radius: 8px; background: var(--vs-recessed); color: var(--vs-text); user-select: all; overflow-wrap: anywhere; }
.ew-wifi .ew-inline { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; }
.ew-error { margin: 8px 0 0; font-size: 11.5px; line-height: 1.4; color: var(--danger); }
@media (max-width: 1000px) { .ew-tabs .lbl, .ew-toolbar .ew-btn .lbl { display: none; } .ew-tabs button { padding: 0 9px; } .ew-side { width: 270px; } }
/* A tab in a narrow pane: a slimmer sidebar, then the sidebar above the content. */
@container (max-width: 780px) { .ew-side { width: 250px; } }
@container (max-width: 560px) { .ew-split { flex-direction: column; } .ew-side { width: auto; max-height: 46%; flex-shrink: 0; border-right: 0; border-bottom: 1px solid var(--vs-separator); } }
/* With several devices, their chips get the room first. */
@media (max-width: 1250px) { .ew-app.many .ew-tabs .lbl { display: none; } .ew-app.many .ew-tabs button { padding: 0 9px; } }
`;

// ── Window ──────────────────────────────────────────────────────────────────────────────────
// One window: opening the app again brings it to the front.
const liveWindows = new Set();

const RADIO_FILES = ['sigmf-meta', 'sigmf-data', 'cu8', 'cs8', 'cs16', 'cf32', 'cfile'];
const pathOf = (v, kinds) => (typeof v === 'string' && v.startsWith('/') && kinds.includes((/\.([^./]+)$/.exec(v.toLowerCase()) || [])[1]) ? platform.host.pathPolicy.normalizePath(v) : null);
const capturePath = (v) => pathOf(v, ['pcapng', 'pcap', 'cap']);
const radioPath = (v) => pathOf(v, RADIO_FILES);

const run = (body, props, target) => {
  if (!body) { platform.host.openWindow('ui.esp-workbench', ...(target ? [target] : [])); return; }
  const doc = body.ownerDocument, win = doc.defaultView;
  props.setTitle?.(APP_NAME);
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  // Each tab adds its own rules (ui-*.js export css).
  const extra = TABS.map((t) => { try { return load(t.file).css || ''; } catch (_) { return ''; } }).join('\n');
  const sheet2 = new win.CSSStyleSheet();
  sheet2.replaceSync(extra);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet, sheet2];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  const register = (h) => {
    const handle = { ...h, pid: props.pid, attached: () => !!(win.frameElement && win.frameElement.isConnected) };
    liveWindows.add(handle);
    return () => liveWindows.delete(handle);
  };
  const root = createRoot(container);
  root.render(<App win={win} props={props} register={register} initialFile={capturePath(target) || radioPath(target)} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1200, vw - 16), height = Math.min(800, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.esp-workbench', run, {
  callable: true,
  icon: 'developer_board',
  title: APP_NAME,
  description: 'Flash ESP32 boards over USB, a serial console, MicroPython files, and a radio: spectrum, recording, listening, analogue TV pictures, and decoders for Bluetooth, Wi-Fi, Zigbee, aircraft, ships and remote controls.',
  category: 'Dev',
  fileExtensions: ['pcapng', 'pcap', ...RADIO_FILES],
  reuseWindow: (target) => {
    for (const w of [...liveWindows]) {
      if (!w.attached()) { liveWindows.delete(w); continue; }
      const path = capturePath(target) || radioPath(target);
      if (path) w.openFile(path);
      return w.pid;
    }
    return undefined;
  },
});
