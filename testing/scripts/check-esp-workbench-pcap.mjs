#!/usr/bin/env node
// Reads a pcap/pcapng file with ESP Workbench's reader (esp-workbench/pcap.js) and checks every
// Bluetooth LE frame (link types 251, 256 and 272, Nordic's sniffer) with its CRC-24 and
// dissector (ble.js). Used to validate the CRC conventions against captures made by other tools.
//   node testing/scripts/check-esp-workbench-pcap.mjs <file.pcapng> [--show N]
// Wireshark's BLE sample (wiki.wireshark.org/SampleCaptures, "sample.pcapng", Nordic sniffer):
// all 643 advertising frames agree with the sniffer's own CRC flag (636 good, 7 bad).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = resolve(ROOT, 'docs/public/mount/opt/apps/esp-workbench');
const mods = {};
const load = (name) => {
  if (!mods[name]) { const m = { exports: {} }; new Function('module', 'exports', readFileSync(`${APP}/${name}.js`, 'utf8'))(m, m.exports); mods[name] = m.exports; }
  return mods[name];
};
const P = load('pcap'), B = load('ble');
B.setDeps(load);

const file = process.argv[2];
if (!file) { console.error('usage: check-esp-workbench-pcap.mjs <file> [--show N]'); process.exit(2); }
const si = process.argv.indexOf('--show'), show = si > 0 ? Number(process.argv[si + 1]) : 5;
const packets = P.read(readFileSync(file));
const byType = {};
for (const p of packets) byType[p.linktype] = (byType[p.linktype] || 0) + 1;
console.log(`${packets.length} packets; link types:`, byType);

let checked = 0, good = 0, shown = 0, agree = 0, sniffer = 0;
const types = {};
for (const p of packets) {
  let frame = null, channel = null;
  if (p.linktype === 256) { const h = P.readBlePhdr(p.data); if (!h || !h.dewhitened) continue; frame = h.frame; channel = h.channel; }
  else if (p.linktype === 251) frame = p.data;
  let claimed = null;
  if (p.linktype === 272) {
    // Nordic's BLE sniffer (protocol 2+): board, payload length, protocol version (2 bytes),
    // packet counter (2), packet id, header length, flags (bit 0: CRC ok), channel, RSSI, event
    // counter (2), timestamp (4), then AA + PDU + CRC. Find the AA rather than trust the sizes.
    const at = p.data.findIndex((v, i) => v === 0xd6 && p.data[i + 1] === 0xbe && p.data[i + 2] === 0x89 && p.data[i + 3] === 0x8e);
    if (at > 0) { frame = p.data.subarray(at); if (at >= 10) { claimed = !!(p.data[8] & 1); channel = p.data[9]; } }
  }
  if (!frame || frame.length < 9) continue;
  const aa = (frame[0] | (frame[1] << 8) | (frame[2] << 16) | (frame[3] << 24)) >>> 0;
  if (aa !== 0x8e89bed6) continue; // advertising only: data channels use another CRC init
  const len = frame[5];
  if (6 + len + 3 > frame.length) continue;
  checked++;
  const d = B.dissect(frame.subarray(0, 6 + len + 3), { channel });
  if (d.fields['ble.crc_ok']) good++;
  if (claimed != null) { sniffer++; if (claimed === d.fields['ble.crc_ok']) agree++; }
  types[d.fields['ble.pdu_type']] = (types[d.fields['ble.pdu_type']] || 0) + 1;
  if (shown < show) { shown++; console.log(`  ${d.fields['ble.crc_ok'] ? 'CRC ok ' : 'CRC BAD'} ch ${channel ?? '?'} ${d.src} → ${d.dst}: ${d.info}`); }
}
console.log(`advertising frames checked: ${checked}, CRC correct: ${good}`, types);
if (sniffer) console.log(`agrees with the capturing sniffer's CRC flag on ${agree} of ${sniffer}`);
process.exit(checked && (sniffer ? agree === sniffer : good === checked) ? 0 : 1);
