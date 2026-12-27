#!/usr/bin/env node
// Builds the name tables ESP Workbench's Devices view uses to say who made what it hears
// (docs/public/mount/opt/apps/esp-workbench/identify.js), loaded with Subresource Integrity:
//
//   - bt.json: Bluetooth SIG assigned numbers (bitbucket.org/bluetooth-SIG/public): company
//     identifiers (manufacturer data), member UUIDs (16-bit service UUIDs owned by companies, such
//     as Tile's 0xFEED), service UUIDs, and appearance categories / subcategories.
//   - oui.txt: the IEEE MAC address registry (MA-L, MA-M, MA-S blocks), from Wireshark's weekly
//     copy (wireshark.org/download/automated/data/manuf), since standards-oui.ieee.org often
//     refuses scripted downloads. "<hex prefix>\t<name>" per line, 6, 7 or 9 hex digits.
//
// Names are shortened to their brand ("Apple, Inc." → "Apple"). Run it now and then, and paste the
// printed constants into esp-workbench/main.js:
//
//   node scripts/vendor-id-tables.mjs                 # downloads the sources
//   node scripts/vendor-id-tables.mjs --from <dir>    # company_identifiers.yaml, member_uuids.yaml,
//                                                     # service_uuids.yaml, appearance_values.yaml, manuf
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SIG = 'https://bitbucket.org/bluetooth-SIG/public/raw/main/assigned_numbers';
const SOURCES = {
  'company_identifiers.yaml': `${SIG}/company_identifiers/company_identifiers.yaml`,
  'member_uuids.yaml': `${SIG}/uuids/member_uuids.yaml`,
  'service_uuids.yaml': `${SIG}/uuids/service_uuids.yaml`,
  'appearance_values.yaml': `${SIG}/core/appearance_values.yaml`,
  manuf: 'https://www.wireshark.org/download/automated/data/manuf',
};
const fromAt = process.argv.indexOf('--from');
const FROM = fromAt > 0 ? process.argv[fromAt + 1] : null;
const sri = (bytes) => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;

async function source(name) {
  if (FROM) return readFileSync(join(FROM, name), 'utf8');
  const res = await fetch(SOURCES[name]);
  if (!res.ok) throw new Error(`${SOURCES[name]}: HTTP ${res.status}`);
  return res.text();
}

// "Apple, Inc." → "Apple", "Samsung Electronics Co. Ltd." → "Samsung Electronics".
const SUFFIX = /(?:[,.\s]+)(?:inc|incorporated|corp|corporation|co|company|ltd|limited|llc|l\.l\.c|gmbh(?:\s*&\s*co\.?\s*kg)?|kg|ag|s\.?a|s\.?a\.?s|b\.?v|n\.?v|ab|oy|oyj|aps|a\/s|as|s\.?r\.?l|s\.?p\.?a|pty|plc|k\.?k|sdn\.?\s*bhd|pte|s\.?l|d\.?o\.?o|spa|srl|sas|sarl)\.?\s*$/i;
function brand(name) {
  let s = String(name).replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) { const t = s.replace(SUFFIX, '').trim(); if (t === s || !t) break; s = t; }
  return s.replace(/[,\s]+$/, '');
}

// The SIG files: "- <key>: 0x..." lines, each followed by "name: ..." (quoted or not).
function pairs(text, key) {
  const out = [];
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '');
    const k = line.match(new RegExp(`^\\s*-\\s*${key}:\\s*(0x[0-9a-fA-F]+)`));
    if (k) { cur = { value: parseInt(k[1], 16) }; out.push(cur); continue; }
    const n = line.match(/^\s*name:\s*(.+?)\s*$/);
    if (n && cur && cur.name == null) cur.name = n[1].replace(/^(['"])(.*)\1$/, '$2').replace(/''/g, "'");
  }
  return out.filter((p) => p.name);
}
function appearance(text) {
  const categories = {}, sub = {};
  let cat = null, inSub = false, pending = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '');
    let m;
    if ((m = line.match(/^\s*-\s*category:\s*(0x[0-9a-fA-F]+)/))) { cat = parseInt(m[1], 16); inSub = false; pending = null; continue; }
    if (/^\s*subcategory:/.test(line)) { inSub = true; continue; }
    if ((m = line.match(/^\s*-\s*value:\s*(0x[0-9a-fA-F]+)/)) && inSub) { pending = parseInt(m[1], 16); continue; }
    if ((m = line.match(/^\s*name:\s*(.+?)\s*$/)) && cat != null) {
      const name = m[1].replace(/^(['"])(.*)\1$/, '$2');
      if (inSub && pending != null) { sub[`${cat}.${pending}`] = name; pending = null; } else if (!inSub) categories[cat] = name;
    }
  }
  return { categories, sub };
}

const hex4 = (v) => v.toString(16).padStart(4, '0');
const companies = Object.fromEntries(pairs(await source('company_identifiers.yaml'), 'value').map((p) => [hex4(p.value), brand(p.name)]));
const members = Object.fromEntries(pairs(await source('member_uuids.yaml'), 'uuid').map((p) => [hex4(p.value), brand(p.name)]));
const services = Object.fromEntries(pairs(await source('service_uuids.yaml'), 'uuid').map((p) => [hex4(p.value), p.name]));
const app = appearance(await source('appearance_values.yaml'));
if (companies['004c'] !== 'Apple' || members.feed !== 'Tile' || !services['180f'] || app.categories[1] !== 'Phone') {
  throw new Error(`unexpected tables: ${companies['004c']} / ${members.feed} / ${services['180f']} / ${app.categories[1]}`);
}

// manuf: "<block>\t<short>\t<full>", blocks as "00:1B:63" or "00:1B:C5:00:00:00/36".
const oui = [];
for (const line of (await source('manuf')).split('\n')) {
  if (!line || line.startsWith('#')) continue;
  const [block, short, full] = line.split('\t').map((s) => (s || '').trim());
  const m = block.match(/^([0-9A-Fa-f:]+)(?:\/(\d+))?$/);
  if (!m) continue;
  const bits = m[2] ? Number(m[2]) : 24, hex = m[1].replace(/:/g, '').toLowerCase().slice(0, bits / 4);
  if (![24, 28, 36].includes(bits) || hex.length !== bits / 4) continue;
  const name = brand(full || short);
  if (name) oui.push(`${hex}\t${name}`);
}
if (oui.length < 30000) throw new Error(`only ${oui.length} OUI blocks`);
oui.sort();

const stamp = new Date().toISOString().slice(0, 10);
const dest = join(ROOT, 'docs', 'public', 'vendor', 'idtables', stamp);
mkdirSync(dest, { recursive: true });
const bt = Buffer.from(JSON.stringify({ companies, members, services, appearance: app }));
const ouiBytes = Buffer.from(oui.join('\n') + '\n');
writeFileSync(join(dest, 'bt.json'), bt);
writeFileSync(join(dest, 'oui.txt'), ouiBytes);
writeFileSync(join(dest, 'SOURCES.txt'), [
  `Built ${stamp} by scripts/vendor-id-tables.mjs; names shortened to their brand.`,
  '',
  'bt.json: Bluetooth SIG assigned numbers, https://bitbucket.org/bluetooth-SIG/public',
  '  (company_identifiers, member_uuids, service_uuids, appearance_values).',
  '  Copyright Bluetooth SIG, Inc. Provided "as is"; see the notices at the top of those files.',
  'oui.txt: the IEEE Registration Authority MAC address registry (MA-L, MA-M, MA-S),',
  '  through Wireshark\'s copy, https://www.wireshark.org/download/automated/data/manuf',
  '',
].join('\n'));
console.log(`bt.json: ${Object.keys(companies).length} companies, ${Object.keys(members).length} member UUIDs, ${Object.keys(services).length} services, ${Object.keys(app.categories).length} appearance categories (${(bt.length / 1024).toFixed(0)} KB)`);
console.log(`oui.txt: ${oui.length} blocks (${(ouiBytes.length / 1024).toFixed(0)} KB)`);
console.log(`\nconst ID_TABLES = {\n  bt: ['/public/vendor/idtables/${stamp}/bt.json', '${sri(bt)}'],\n  oui: ['/public/vendor/idtables/${stamp}/oui.txt', '${sri(ouiBytes)}'],\n};`);
