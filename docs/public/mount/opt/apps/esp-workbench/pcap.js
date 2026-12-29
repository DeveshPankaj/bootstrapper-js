// ESP Workbench: capture files Wireshark opens.
//   - write(packets) → a pcapng file: one interface per link type, one Enhanced Packet Block per
//     packet (µs timestamps, the summary as a comment).
//   - read(bytes) → [{ linktype, time, data, comment }] from pcap (µs or ns) or pcapng.
// Link types: 256 Bluetooth LE link layer with a 10-byte pseudo-header (channel, flags: dewhitened,
// CRC checked / passed) — Wireshark dissects these fully; 251 the same without it (read only);
// 127 802.11 frames behind a radiotap header (channel, rate, check sum there or not); 195 and 230
// 802.15.4 frames with and without their check sum; 147 (USER0) Mode S messages, 148 (USER1) OOK
// records, 149 (USER2) AIS messages and 150 (USER3) Bluetooth Classic sync words, which Wireshark
// shows as raw data.
// Tests: testing/unit/esp-workbench.test.ts.
// SECURITY: read() takes files from the vfs: block lengths are checked against the file, and the
// packet count and sizes are capped.

const LINKTYPE = { BLE_LL: 251, BLE_LL_PHDR: 256, MODE_S: 147, OOK: 148, RADIOTAP: 127, WPAN: 195, WPAN_NOFCS: 230, AIS: 149, BT_SYNC: 150 };
const MAX_PACKETS = 200000;
const MAX_PACKET = 65535;

// BLE: the pseudo-header for a frame (AA + PDU + CRC, dewhitened) heard on `channel`.
function blePhdr(channel, crcOk) {
  const h = new Uint8Array(10), rf = channel === 37 ? 0 : channel === 38 ? 12 : channel === 39 ? 39 : channel <= 10 ? channel + 1 : channel + 2;
  h[0] = rf;
  const aa = 0x8e89bed6;
  h[4] = aa & 0xff; h[5] = (aa >>> 8) & 0xff; h[6] = (aa >>> 16) & 0xff; h[7] = aa >>> 24;
  const flags = 0x0001 | 0x0010 | 0x0400 | (crcOk ? 0x0800 : 0); // dewhitened, reference AA valid, CRC checked (+ passed)
  h[8] = flags & 0xff; h[9] = flags >> 8;
  return h;
}
// The other way: { channel, crcChecked, crcOk, dewhitened, frame }.
function readBlePhdr(data) {
  if (data.length < 10) return null;
  const rf = data[0], flags = data[8] | (data[9] << 8);
  const channel = rf === 0 ? 37 : rf === 12 ? 38 : rf === 39 ? 39 : rf <= 11 ? rf - 1 : rf - 2;
  return { channel, dewhitened: !!(flags & 1), crcChecked: !!(flags & 0x400), crcOk: !!(flags & 0x800), frame: data.subarray(10) };
}

// 802.11: a radiotap header (radiotap.org) with flags, rate and channel.
function radiotap({ mhz, rate = null, fcs = false }) {
  const h = new Uint8Array(14), v = new DataView(h.buffer), b = rate === 1 || rate === 2 || rate === 5.5 || rate === 11;
  v.setUint16(2, 14, true); v.setUint32(4, 0b1110, true);
  h[8] = fcs ? 0x10 : 0; h[9] = rate ? Math.min(255, Math.round(rate * 2)) : 0;
  v.setUint16(10, mhz, true); v.setUint16(12, (mhz < 3000 ? 0x80 : 0x100) | (b ? 0x20 : 0x40), true);
  return h;
}
// The other way, for headers from any program: { mhz, rate, fcs, frame }.
function readRadiotap(d) {
  if (d.length < 8 || d[0] !== 0) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), len = v.getUint16(2, true), out = { mhz: null, rate: null, fcs: false };
  if (len < 8 || len > d.length) return null;
  const present = v.getUint32(4, true);
  let o = 8;
  for (let more = present; more >>> 31 && o + 4 <= len; o += 4) more = v.getUint32(o, true);
  if (present & 1) o = ((o + 7) & ~7) + 8;
  if (present & 2 && o < len) out.fcs = !!(d[o++] & 0x10);
  if (present & 4 && o < len) out.rate = d[o++] / 2 || null;
  if (present & 8) { o = (o + 1) & ~1; if (o + 2 <= len) out.mhz = v.getUint16(o, true); }
  out.frame = d.subarray(len);
  return out;
}

const pad4 = (n) => (4 - (n % 4)) % 4;
const enc = new TextEncoder();

// packets: [{ linktype, time (ms since epoch), data: Uint8Array, comment?, full? }]; `full` is the
// length of a packet whose end wasn't heard.
function write(packets, { app = 'ESP Workbench' } = {}) {
  const ifaces = [];
  for (const p of packets) if (!ifaces.includes(p.linktype)) ifaces.push(p.linktype);
  const chunks = [];
  const block = (type, body) => {
    const len = 12 + body.length;
    const b = new Uint8Array(len), dv = new DataView(b.buffer);
    dv.setUint32(0, type, true); dv.setUint32(4, len, true); b.set(body, 8); dv.setUint32(len - 4, len, true);
    chunks.push(b);
  };
  const option = (code, bytes) => {
    const o = new Uint8Array(4 + bytes.length + pad4(bytes.length)), dv = new DataView(o.buffer);
    dv.setUint16(0, code, true); dv.setUint16(2, bytes.length, true); o.set(bytes, 4);
    return o;
  };
  const concat = (parts) => { const n = parts.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let k = 0; for (const x of parts) { o.set(x, k); k += x.length; } return o; };
  const END = new Uint8Array(4);
  // Section header: byte-order magic, version 1.0, unknown section length, the writing app.
  const shb = new Uint8Array(16), sdv = new DataView(shb.buffer);
  sdv.setUint32(0, 0x1a2b3c4d, true); sdv.setUint16(4, 1, true); sdv.setUint16(6, 0, true); sdv.setInt32(8, -1, true); sdv.setInt32(12, -1, true);
  block(0x0a0d0d0a, concat([shb, option(4, enc.encode(app)), END]));
  const NAMES = { 256: 'Bluetooth LE (ESP-SDR)', 251: 'Bluetooth LE', 147: 'Mode S 1090 MHz (RTL-SDR)', 148: 'OOK (RTL-SDR)', 127: 'Wi-Fi (ESP-SDR)', 195: 'IEEE 802.15.4', 230: 'IEEE 802.15.4, cut short', 149: 'AIS (RTL-SDR)', 150: 'Bluetooth Classic sync words' };
  for (const lt of ifaces) {
    const h = new Uint8Array(8), dv = new DataView(h.buffer);
    dv.setUint16(0, lt, true); dv.setUint32(4, MAX_PACKET, true);
    block(0x00000001, concat([h, option(2, enc.encode(NAMES[lt] || `linktype ${lt}`)), option(9, Uint8Array.of(6)), END]));
  }
  for (const p of packets) {
    const data = p.data.subarray(0, MAX_PACKET), us = BigInt(Math.round((p.time || 0) * 1000));
    const h = new Uint8Array(20), dv = new DataView(h.buffer);
    dv.setUint32(0, ifaces.indexOf(p.linktype), true);
    dv.setUint32(4, Number(us >> BigInt(32)), true); dv.setUint32(8, Number(us & BigInt(0xffffffff)), true);
    dv.setUint32(12, data.length, true); dv.setUint32(16, Math.max(data.length, p.full || 0), true);
    const parts = [h, data, new Uint8Array(pad4(data.length))];
    if (p.comment) parts.push(option(1, enc.encode(String(p.comment).slice(0, 400))), END);
    block(0x00000006, concat(parts));
  }
  return concat(chunks);
}

function read(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 24) throw new Error('Too short for a capture file.');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const m = dv.getUint32(0, true);
  if (m === 0x0a0d0d0a) return readNg(b, dv);
  let le, nano;
  if (m === 0xa1b2c3d4) { le = true; nano = false; } else if (m === 0xd4c3b2a1) { le = false; nano = false; } else if (m === 0xa1b23c4d) { le = true; nano = true; } else if (m === 0x4d3cb2a1) { le = false; nano = true; } else throw new Error('Not a pcap or pcapng file.');
  const linktype = dv.getUint32(20, le) & 0x0fffffff, out = [];
  for (let o = 24; o + 16 <= b.length && out.length < MAX_PACKETS;) {
    const sec = dv.getUint32(o, le), frac = dv.getUint32(o + 4, le), incl = dv.getUint32(o + 8, le);
    if (incl > MAX_PACKET || o + 16 + incl > b.length) break;
    out.push({ linktype, time: sec * 1000 + (nano ? frac / 1e6 : frac / 1e3), data: b.slice(o + 16, o + 16 + incl) });
    o += 16 + incl;
  }
  return out;
}

function readNg(b, dv0) {
  const out = [];
  let le = true, ifaces = [];
  for (let o = 0; o + 12 <= b.length && out.length < MAX_PACKETS;) {
    let type = dv0.getUint32(o, le);
    if (type === 0x0a0d0d0a) {
      const magic = dv0.getUint32(o + 8, true);
      le = magic === 0x1a2b3c4d;
      if (!le && dv0.getUint32(o + 8, false) !== 0x1a2b3c4d) throw new Error('Bad pcapng byte-order magic.');
      ifaces = [];
      type = 0x0a0d0d0a;
    }
    const len = dv0.getUint32(o + 4, le);
    if (len < 12 || len % 4 || o + len > b.length) break;
    if (type === 0x00000001 && len >= 20) {
      const lt = dv0.getUint16(o + 8, le);
      let res = 1e-6;
      for (let p = o + 16; p + 4 <= o + len - 4;) {
        const code = dv0.getUint16(p, le), olen = dv0.getUint16(p + 2, le);
        if (code === 0) break;
        if (code === 9 && olen >= 1) { const v = b[p + 4]; res = v & 0x80 ? 2 ** -(v & 0x7f) : 10 ** -(v & 0x7f); }
        p += 4 + olen + pad4(olen);
      }
      ifaces.push({ linktype: lt, res });
    } else if (type === 0x00000006 && len >= 32) {
      const iface = ifaces[dv0.getUint32(o + 8, le)];
      const ts = dv0.getUint32(o + 12, le) * 4294967296 + dv0.getUint32(o + 16, le);
      const cap = dv0.getUint32(o + 20, le);
      if (iface && cap <= MAX_PACKET && o + 28 + cap <= o + len) {
        let comment = '';
        const optStart = o + 28 + cap + pad4(cap);
        for (let p = optStart; p + 4 <= o + len - 4;) {
          const code = dv0.getUint16(p, le), olen = dv0.getUint16(p + 2, le);
          if (code === 0 || p + 4 + olen > o + len - 4) break;
          if (code === 1) comment = new TextDecoder().decode(b.subarray(p + 4, p + 4 + olen)).slice(0, 400);
          p += 4 + olen + pad4(olen);
        }
        out.push({ linktype: iface.linktype, time: ts * iface.res * 1000, data: b.slice(o + 28, o + 28 + cap), comment });
      }
    } else if (type === 0x00000003 && len >= 16) {
      const iface = ifaces[0], orig = dv0.getUint32(o + 8, le), cap = Math.min(orig, len - 16);
      if (iface && cap <= MAX_PACKET) out.push({ linktype: iface.linktype, time: 0, data: b.slice(o + 12, o + 12 + cap) });
    }
    o += len;
  }
  return out;
}

exports.LINKTYPE = LINKTYPE;
exports.blePhdr = blePhdr;
exports.readBlePhdr = readBlePhdr;
exports.radiotap = radiotap;
exports.readRadiotap = readRadiotap;
exports.write = write;
exports.read = read;
