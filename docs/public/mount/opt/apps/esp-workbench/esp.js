// ESP Workbench: what the Flash tab knows about chips and firmware files. No I/O: main.js reads
// the files and hands the bytes here.
//   - CHIPS: every chip esptool-js can talk to, keyed by its CHIP_NAME, with the bootloader's flash
//     offset and the image chip id (the ID in an image's extended header).
//   - MICROPYTHON: the vendored MicroPython images (scripts/vendor-esp-workbench.mjs), checked
//     with Subresource Integrity before they are written.
//   - describeImage(bytes): what a .bin is (bootloader, partition table, app, merged image, or
//     unknown) and the offset it most likely belongs at.
//   - parseFlasherArgs / parseManifest: an ESP-IDF build's flasher_args.json and an ESP Web Tools
//     manifest.json, as a list of { path, offset } (paths relative to the JSON file's folder).
// Tests: testing/unit/esp-workbench.test.ts.
// SECURITY: everything here reads untrusted bytes. Every loop is bounded by the input's length,
// and strings from files are returned as data (the window renders them as text).

const KB = 1024, MB = 1024 * 1024;

const CHIPS = {
  'ESP32':     { id: 0,  boot: 0x1000, target: 'esp32',    micropython: 'ESP32_GENERIC' },
  'ESP32-S2':  { id: 2,  boot: 0x1000, target: 'esp32s2',  micropython: 'ESP32_GENERIC_S2' },
  'ESP32-S3':  { id: 9,  boot: 0x0,    target: 'esp32s3',  micropython: 'ESP32_GENERIC_S3' },
  'ESP32-C2':  { id: 12, boot: 0x0,    target: 'esp32c2' },
  'ESP32-C3':  { id: 5,  boot: 0x0,    target: 'esp32c3',  micropython: 'ESP32_GENERIC_C3' },
  'ESP32-C5':  { id: 23, boot: 0x2000, target: 'esp32c5' },
  'ESP32-C6':  { id: 13, boot: 0x0,    target: 'esp32c6',  micropython: 'ESP32_GENERIC_C6' },
  'ESP32-C61': { id: 20, boot: 0x0,    target: 'esp32c61' },
  'ESP32-H2':  { id: 16, boot: 0x0,    target: 'esp32h2' },
  'ESP32-H21': { id: 25, boot: 0x0,    target: 'esp32h21' },
  'ESP32-H4':  { id: 28, boot: 0x2000, target: 'esp32h4' },
  'ESP32-P4':  { id: 18, boot: 0x2000, target: 'esp32p4' },
  'ESP32-S31': { id: 32, boot: 0x2000, target: 'esp32s31' },
  'ESP32-E22': { id: 31, boot: 0x0,    target: 'esp32e22' },
  'ESP8266':   { id: null, boot: 0x0,  target: 'esp8266' },
};
const chipById = (id) => Object.keys(CHIPS).find((k) => CHIPS[k].id === id) || null;
// "esp32c3", "ESP32-C3", "ESP32C3" → "ESP32-C3" (manifests and flasher_args name chips differently).
const chipName = (s) => {
  const k = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return Object.keys(CHIPS).find((name) => name.replace(/-/g, '') === k) || null;
};

const MICROPYTHON = {
  version: '1.29.0',
  base: '/public/vendor/micropython/1.29.0',
  // Each board's image starts with the bootloader, so it's written at the chip's bootloader offset.
  boards: {
    ESP32_GENERIC:    { chip: 'ESP32',    size: 1790544, sri: 'sha384-SN7h/EFrbWvPuVlz21bIrTqPacAPTHC5QYi2qigVba18bCAplnGZ97J2dhPLDbCs' },
    ESP32_GENERIC_S2: { chip: 'ESP32-S2', size: 1535312, sri: 'sha384-gF2p97LvIfUbhoe20cXn1tfBomMd57th8VxsarCkWBg0W4GE5V0Zw1qqxOjstKCg' },
    ESP32_GENERIC_S3: { chip: 'ESP32-S3', size: 1783296, sri: 'sha384-kdr8xjwQODjkzU3CaGXTLYxlKLqZ+do0zNhpwGdXzL58esvj3K0QYpdVLy6UqOox' },
    ESP32_GENERIC_C3: { chip: 'ESP32-C3', size: 1754736, sri: 'sha384-ePGdaG2QTdqOf2ZjBftXuMDYSqBmP8jo/wN4xLJJEpmEhv7lj2N76ydxSt3zZERX' },
    ESP32_GENERIC_C6: { chip: 'ESP32-C6', size: 1967664, sri: 'sha384-Q5QSVcdZ3a4DWtVwJPVwhrNavib2RlgkZi3/UV9iZEEiJh3LYNEUFt0H8tZQcWZK' },
  },
};
const micropythonFor = (chip) => {
  const board = CHIPS[chip] && CHIPS[chip].micropython;
  if (!board) return null;
  const b = MICROPYTHON.boards[board];
  return { board, chip, version: MICROPYTHON.version, url: `${MICROPYTHON.base}/${board}.bin`, size: b.size, sri: b.sri, offset: CHIPS[chip].boot };
};

// ── Numbers ──────────────────────────────────────────────────────────────────────────────────
const hex = (v, digits = 0) => `0x${(v >>> 0).toString(16).padStart(digits, '0')}`;
// "0x1000", "4096", "64K", "1M" → a byte offset, or null.
const parseOffset = (s) => {
  const t = String(s == null ? '' : s).trim().toLowerCase();
  let v = null;
  if (/^0x[0-9a-f]{1,8}$/.test(t)) v = parseInt(t.slice(2), 16);
  else if (/^\d{1,10}$/.test(t)) v = parseInt(t, 10);
  else if (/^\d{1,5}k$/.test(t)) v = parseInt(t, 10) * KB;
  else if (/^\d{1,3}m$/.test(t)) v = parseInt(t, 10) * MB;
  return v != null && v >= 0 && v < 256 * MB ? v : null;
};
const sizeText = (n) => (n >= MB ? `${(n / MB).toFixed(n % MB ? 2 : 0)} MB` : n >= KB ? `${(n / KB).toFixed(n % KB ? 1 : 0)} KB` : `${n} B`);

// ── Reading images ───────────────────────────────────────────────────────────────────────────
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const cstr = (b, o, n) => {
  let s = '';
  for (let i = 0; i < n && o + i < b.length; i++) { const c = b[o + i]; if (!c) break; s += c >= 32 && c < 127 ? String.fromCharCode(c) : '?'; }
  return s;
};

const FLASH_MODES = ['QIO', 'QOUT', 'DIO', 'DOUT'];
const FLASH_SIZES = ['1MB', '2MB', '4MB', '8MB', '16MB', '32MB', '64MB', '128MB'];
const APP_DESC_MAGIC = 0xabcd5432;

// The image header at `o`: { segments, mode, size, entry, chipId, appDesc? }, or null.
function imageHeader(b, o = 0) {
  if (o + 24 > b.length || b[o] !== 0xe9) return null;
  const segments = b[o + 1];
  if (!segments || segments > 16) return null;
  const h = {
    segments,
    mode: FLASH_MODES[b[o + 2]] || `mode ${b[o + 2]}`,
    flashSize: FLASH_SIZES[b[o + 3] >> 4] || null,
    entry: u32(b, o + 4),
    chipId: u16(b, o + 12),
    minRev: b[o + 14],
  };
  // An app has esp_app_desc_t at the start of its first segment (after the 24-byte header and
  // the 8-byte segment header).
  if (o + 32 + 256 <= b.length && u32(b, o + 32) === APP_DESC_MAGIC) {
    const d = o + 32;
    h.app = { version: cstr(b, d + 16, 32), project: cstr(b, d + 48, 32), time: cstr(b, d + 80, 16), date: cstr(b, d + 96, 16), idf: cstr(b, d + 112, 32) };
  }
  return h;
}

// An ESP-IDF partition table at `o`: [{ label, type, subtype, offset, size }], or null.
const PART_TYPES = { 0: 'app', 1: 'data' };
const APP_SUBTYPES = { 0x00: 'factory', 0x20: 'test' };
const DATA_SUBTYPES = { 0x00: 'ota', 0x01: 'phy', 0x02: 'nvs', 0x03: 'coredump', 0x04: 'nvs_keys', 0x05: 'efuse', 0x06: 'undefined', 0x80: 'esphttpd', 0x81: 'fat', 0x82: 'spiffs', 0x83: 'littlefs' };
function partitionTable(b, o = 0) {
  if (o + 32 > b.length || b[o] !== 0xaa || b[o + 1] !== 0x50) return null;
  const parts = [];
  for (let p = o; p + 32 <= b.length && parts.length < 95; p += 32) {
    if (b[p] !== 0xaa || b[p + 1] !== 0x50) break; // 0xEBEB (MD5) or 0xFFFF ends it
    const type = b[p + 2], sub = b[p + 3];
    parts.push({
      label: cstr(b, p + 12, 16),
      type: PART_TYPES[type] || hex(type, 2),
      subtype: type === 0 ? (APP_SUBTYPES[sub] || (sub >= 0x10 && sub < 0x20 ? `ota_${sub - 0x10}` : hex(sub, 2))) : type === 1 ? (DATA_SUBTYPES[sub] || hex(sub, 2)) : hex(sub, 2),
      offset: u32(b, p + 4),
      size: u32(b, p + 8),
    });
  }
  return parts.length ? parts : null;
}

// ESP8266 images have no extended header, so their chip id means nothing.
const mismatch = (imgChip, chip, warnings) => {
  if (chip && imgChip && imgChip !== chip && chip !== 'ESP8266') warnings.push(`This image is for ${imgChip}, not ${chip}.`);
};

// What a firmware file is, and where it goes. `chip` (a CHIPS key, if known) picks the bootloader
// offset. Returns { kind, offset, label, chip?, app?, partitions?, mode?, flashSize?, warnings }.
//   kind: 'merged' (bootloader + partition table + app in one file), 'bootloader', 'partitions',
//   'app', or 'data' (unknown: the user must give the offset).
function describeImage(bytes, chip = null) {
  const b = bytes, warnings = [];
  const boots = chip && CHIPS[chip] ? [CHIPS[chip].boot] : [0x0, 0x1000, 0x2000];
  // A merged image: the partition table sits 0x8000 - start into the file, and the bootloader at
  // its own offset - start. Try a start of 0 first (esptool merge_bin output), then the bootloader
  // offset (MicroPython's images, which begin with the bootloader).
  for (const boot of boots) {
    for (const start of [0, boot]) {
      if (start > boot || 0x8000 - start >= b.length) continue;
      const parts = partitionTable(b, 0x8000 - start);
      const hdr = imageHeader(b, boot - start);
      if (parts && hdr) {
        const imgChip = chipById(hdr.chipId);
        const appPart = parts.find((p) => p.type === 'app');
        const app = appPart && appPart.offset - start + 32 < b.length ? imageHeader(b, appPart.offset - start) : null;
        mismatch(imgChip, chip, warnings);
        return { kind: 'merged', offset: start, label: 'Merged image', chip: imgChip || chip, partitions: parts, app: app && app.app, mode: hdr.mode, flashSize: hdr.flashSize, warnings };
      }
    }
  }
  const parts = partitionTable(b, 0);
  if (parts) return { kind: 'partitions', offset: 0x8000, label: 'Partition table', partitions: parts, warnings };
  const hdr = imageHeader(b, 0);
  if (hdr) {
    const imgChip = chipById(hdr.chipId);
    mismatch(imgChip, chip, warnings);
    if (hdr.app) return { kind: 'app', offset: 0x10000, label: hdr.app.project ? `App: ${hdr.app.project}` : 'App', chip: imgChip, app: hdr.app, mode: hdr.mode, flashSize: hdr.flashSize, warnings };
    // A bootloader is small and has no app description.
    if (b.length <= 0x8000) {
      const boot = (imgChip && CHIPS[imgChip] ? CHIPS[imgChip] : chip && CHIPS[chip] ? CHIPS[chip] : CHIPS.ESP32).boot;
      return { kind: 'bootloader', offset: boot, label: 'Bootloader', chip: imgChip, mode: hdr.mode, flashSize: hdr.flashSize, warnings };
    }
    return { kind: 'app', offset: 0x10000, label: 'App', chip: imgChip, mode: hdr.mode, flashSize: hdr.flashSize, warnings };
  }
  return { kind: 'data', offset: null, label: 'Data', warnings };
}

// Overlaps and alignment of the files about to be written: [message].
function checkLayout(files, flashBytes = 0) {
  const out = [];
  const list = files.filter((f) => f && Number.isFinite(f.offset) && f.size > 0).slice().sort((a, b) => a.offset - b.offset);
  for (const f of list) {
    if (f.offset % 0x1000) out.push(`${f.name} starts at ${hex(f.offset)}, which isn't on a 4 KB sector boundary.`);
    if (flashBytes && f.offset + f.size > flashBytes) out.push(`${f.name} ends past the end of the ${sizeText(flashBytes)} flash.`);
  }
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1], b = list[i];
    if (a.offset + a.size > b.offset) out.push(`${a.name} (${hex(a.offset)}–${hex(a.offset + a.size)}) overlaps ${b.name} at ${hex(b.offset)}.`);
  }
  return out;
}

// ── Build outputs ────────────────────────────────────────────────────────────────────────────
// A relative path inside a build folder, or null ("bootloader/bootloader.bin" yes; "/x", "../x",
// "a/../../x", URLs no).
const relPath = (p) => {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s || s.length > 512 || s.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(s) || /[\0?#]/.test(s)) return null;
  const out = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!out.length) return null; out.pop(); continue; }
    out.push(part);
  }
  return out.length ? out.join('/') : null;
};

// ESP-IDF's build/flasher_args.json → { chip, files: [{ path, offset }], settings }.
function parseFlasherArgs(text) {
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('flasher_args.json is not valid JSON.'); }
  if (!j || typeof j !== 'object' || !j.flash_files || typeof j.flash_files !== 'object') throw new Error('No "flash_files" in this file: is it an ESP-IDF flasher_args.json?');
  const files = [];
  for (const [addr, p] of Object.entries(j.flash_files).slice(0, 32)) {
    const offset = parseOffset(addr), path = relPath(p);
    if (offset == null || !path) throw new Error(`Unreadable entry: ${String(addr).slice(0, 20)} → ${String(p).slice(0, 80)}`);
    files.push({ path, offset });
  }
  const fs = j.flash_settings && typeof j.flash_settings === 'object' ? j.flash_settings : {};
  const pick = (v, ok) => (typeof v === 'string' && ok.includes(v) ? v : 'keep');
  const extra = j.extra_esptool_args && typeof j.extra_esptool_args === 'object' ? j.extra_esptool_args : {};
  return {
    chip: chipName(extra.chip),
    files: files.sort((a, b) => a.offset - b.offset),
    settings: {
      flashMode: pick(fs.flash_mode, ['qio', 'qout', 'dio', 'dout']),
      flashFreq: pick(fs.flash_freq, ['80m', '60m', '48m', '40m', '30m', '26m', '24m', '20m', '16m', '15m', '12m']),
      flashSize: pick(fs.flash_size, ['256KB', '512KB', '1MB', '2MB', '4MB', '8MB', '16MB', '32MB', '64MB', '128MB']),
    },
  };
}

// An ESP Web Tools manifest → { name, version, erase, builds: [{ chip, files: [{ path, offset }] }] }.
// Only parts beside the manifest are used: a part on a web server isn't fetched.
function parseManifest(text) {
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('The manifest is not valid JSON.'); }
  if (!j || typeof j !== 'object' || !Array.isArray(j.builds)) throw new Error('No "builds" in this file: is it an ESP Web Tools manifest?');
  const builds = [];
  for (const b of j.builds.slice(0, 16)) {
    if (!b || !Array.isArray(b.parts)) continue;
    const chip = chipName(b.chipFamily);
    const files = [];
    for (const part of b.parts.slice(0, 32)) {
      const path = relPath(part && part.path), offset = Number.isInteger(part && part.offset) ? part.offset : parseOffset(part && part.offset);
      if (!path || offset == null) throw new Error(`A part of the ${String(b.chipFamily).slice(0, 20)} build can't be used: ${String(part && part.path).slice(0, 80)} (only files beside the manifest are read).`);
      files.push({ path, offset });
    }
    builds.push({ chip, family: String(b.chipFamily || '').slice(0, 40), files });
  }
  if (!builds.length) throw new Error('The manifest has no builds with parts.');
  return { name: typeof j.name === 'string' ? j.name.slice(0, 120) : '', version: typeof j.version === 'string' ? j.version.slice(0, 60) : '', erase: j.new_install_prompt_erase === true, builds };
}

// The serial adapter, from a Web Serial port's USB IDs.
const USB_BRIDGES = {
  '10c4:ea60': 'Silicon Labs CP210x', '1a86:7523': 'WCH CH340', '1a86:55d4': 'WCH CH9102', '1a86:55d3': 'WCH CH343',
  '0403:6001': 'FTDI FT232R', '0403:6010': 'FTDI FT2232', '0403:6015': 'FTDI FT231X', '303a:1001': 'Espressif USB Serial/JTAG',
  '303a:0002': 'Espressif USB (S2/S3 native)', '303a:4001': 'Espressif USB (TinyUSB)', '067b:2303': 'Prolific PL2303',
};
function adapterName(info) {
  if (!info || info.usbVendorId == null) return 'Serial port';
  const key = `${info.usbVendorId.toString(16).padStart(4, '0')}:${(info.usbProductId || 0).toString(16).padStart(4, '0')}`;
  return USB_BRIDGES[key] || (info.usbVendorId === 0x303a ? 'Espressif USB' : `USB ${key}`);
}

exports.CHIPS = CHIPS;
exports.MICROPYTHON = MICROPYTHON;
exports.micropythonFor = micropythonFor;
exports.chipById = chipById;
exports.chipName = chipName;
exports.hex = hex;
exports.parseOffset = parseOffset;
exports.sizeText = sizeText;
exports.imageHeader = imageHeader;
exports.partitionTable = partitionTable;
exports.describeImage = describeImage;
exports.checkLayout = checkLayout;
exports.relPath = relPath;
exports.parseFlasherArgs = parseFlasherArgs;
exports.parseManifest = parseManifest;
exports.adapterName = adapterName;
