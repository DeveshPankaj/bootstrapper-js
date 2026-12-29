// ESP Workbench: Bluetooth Low Energy advertising packets from I/Q (LE 1M PHY).
//   - demodulate(iq, fs, channel): finds the advertising access address 0x8E89BED6 (sent least
//     significant bit first) whatever the carrier offset, measures that offset, reads the bits,
//     then dewhitening and the CRC-24.
//   - dissect(frame): the Wireshark-style tree, fields and summary of an advertising PDU, with
//     the AD structures named (Apple Find My and iBeacon, Eddystone, Fast Pair, drone Remote ID,
//     BTHome, Ruuvi, …).
//   - build / modulate: the transmitter side, for the unit tests and the fake ESP-SDR.
// Bit conventions match Wireshark's btle dissector: bytes are sent LSB first; the CRC register
// is preset to 0x555555 for advertising and goes on air most significant bit first, so each CRC
// byte on air is bit-reversed (packet-btle.c compares reverse_bits_per_byte(ntoh24(crc))).
// Tests: testing/unit/esp-workbench.test.ts.
// SECURITY: dissect reads bytes off the air: every read is bounds-checked, and names and URLs are
// returned as text.

const ADV_AA = 0x8e89bed6;
const ADV_CRC_INIT = 0x555555;
// dsp.js, handed over by whoever loads this file (main.js, the unit tests): setDeps(name => module).
let load = null;
const DSP = () => { if (!load) throw new Error('ble.js: setDeps() first'); return load('dsp'); };
const setDeps = (loader) => { load = loader; };

const rev8 = (b) => { b = ((b & 0xf0) >> 4) | ((b & 0x0f) << 4); b = ((b & 0xcc) >> 2) | ((b & 0x33) << 2); return ((b & 0xaa) >> 1) | ((b & 0x55) << 1); };
const rfChannel = (index) => (index === 37 ? 0 : index === 38 ? 12 : index === 39 ? 39 : index <= 10 ? index + 1 : index + 2);
const channelFreq = (index) => 2402e6 + 2e6 * rfChannel(index);
const channelAt = (hz) => { for (let i = 0; i <= 39; i++) if (Math.abs(channelFreq(i) - hz) < 0.5e6) return i; return null; };

// Data whitening (x^7 + x^4 + 1, seeded with the channel index); applying it twice undoes it.
function whiten(bytes, channel) {
  const out = Uint8Array.from(bytes);
  let lfsr = rev8(channel & 0x3f) | 2;
  for (let i = 0; i < out.length; i++) {
    for (let m = 1; m < 256; m <<= 1) {
      if (lfsr & 0x80) { lfsr ^= 0x11; out[i] ^= m; }
      lfsr = (lfsr << 1) & 0xff;
    }
  }
  return out;
}

// CRC-24 (x^24 + x^10 + x^9 + x^6 + x^4 + x^3 + x + 1) over `bytes`, bits in air order.
function crc24(bytes, init = ADV_CRC_INIT, start = 0, end = bytes.length) {
  let r = init & 0xffffff;
  for (let i = start; i < end; i++) {
    let d = bytes[i];
    for (let k = 0; k < 8; k++, d >>= 1) {
      const t = (r >> 23) & 1;
      r = (r << 1) & 0xffffff;
      if (t !== (d & 1)) r ^= 0x00065b;
    }
  }
  return r;
}
const crcBytes = (r) => Uint8Array.of(rev8((r >> 16) & 0xff), rev8((r >> 8) & 0xff), rev8(r & 0xff));
const crcOf = (b, o) => (rev8(b[o]) << 16) | (rev8(b[o + 1]) << 8) | rev8(b[o + 2]);

// ── Transmitter (tests and the fake device) ─────────────────────────────────────────────────
const macBytes = (mac) => Uint8Array.from(String(mac).split(':').reverse().map((h) => parseInt(h, 16) & 0xff));
// An advertising frame: AA (4) + header (2) + payload + CRC (3), not whitened.
function build({ type = 0, txAdd = 1, rxAdd = 0, addr = 'c0:ff:ee:00:11:22', data = new Uint8Array(0), payload = null } = {}) {
  const body = payload ? Uint8Array.from(payload) : (() => { const p = new Uint8Array(6 + data.length); p.set(macBytes(addr), 0); p.set(data, 6); return p; })();
  const pdu = new Uint8Array(2 + body.length);
  pdu[0] = (type & 0x0f) | (txAdd ? 0x40 : 0) | (rxAdd ? 0x80 : 0);
  pdu[1] = body.length;
  pdu.set(body, 2);
  const frame = new Uint8Array(4 + pdu.length + 3);
  frame.set([ADV_AA & 0xff, (ADV_AA >>> 8) & 0xff, (ADV_AA >>> 16) & 0xff, ADV_AA >>> 24], 0);
  frame.set(pdu, 4);
  frame.set(crcBytes(crc24(pdu)), 4 + pdu.length);
  return frame;
}
// The bits on air for a frame on `channel`: preamble, AA, then the whitened PDU and CRC.
function airBits(frame, channel) {
  const air = new Uint8Array(frame.length);
  air.set(frame.subarray(0, 4), 0);
  air.set(whiten(frame.subarray(4), channel), 4);
  const bits = [];
  const first = air[0] & 1;
  for (let i = 0; i < 8; i++) bits.push((i & 1) ^ first); // alternating into the AA's first bit
  for (const b of air) for (let k = 0; k < 8; k++) bits.push((b >> k) & 1);
  return bits;
}
// GFSK (BT 0.5, modulation index 0.5) at `sps` samples per bit: interleaved I/Q.
function modulate(bits, sps, { amp = 0.6, phase = 0, freq = 0, fs = 1e6 * sps } = {}) {
  const n = bits.length * sps, nrz = new Float32Array(n);
  for (let i = 0; i < n; i++) nrz[i] = bits[Math.floor(i / sps)] ? 1 : -1;
  const span = Math.max(1, Math.round(1.5 * sps)), g = [], sigma = Math.sqrt(Math.log(2)) / (2 * Math.PI * 0.5) * sps;
  let gs = 0;
  for (let k = -span; k <= span; k++) { const v = Math.exp(-(k * k) / (2 * sigma * sigma)); g.push(v); gs += v; }
  const iq = new Float32Array(2 * n);
  let ph = phase;
  for (let i = 0; i < n; i++) {
    let f = 0;
    for (let k = -span; k <= span; k++) { const j = Math.min(n - 1, Math.max(0, i + k)); f += nrz[j] * g[k + span]; }
    ph += (Math.PI * 0.5 * f) / gs / sps + (2 * Math.PI * freq) / fs;
    iq[2 * i] = amp * Math.cos(ph); iq[2 * i + 1] = amp * Math.sin(ph);
  }
  return iq;
}

// ── Receiver ────────────────────────────────────────────────────────────────────────────────
// A sender may be 150 kHz beside its channel, and the receiver's own crystal adds to that: more than
// half of what a bit moves the frequency (250 kHz). So nothing is read before the offset is known:
//   1. The preamble and the access address are 40 known bits. Where the phase steps of 40 bits follow
//      them, whatever they have in common, there is a packet, and what they have in common is its offset.
//   2. Each bit is read from the five around it: of the 32 waveforms those can have, the one that fits
//      best. That hears about 4 dB further than the bit's own phase step.
const KNOWN = [...Array.from({ length: 8 }, (_, i) => (i & 1) ^ (ADV_AA & 1)), ...Array.from({ length: 32 }, (_, i) => (ADV_AA >>> i) & 1)].map((b) => (b ? 1 : -1));
const KNOWN_MEAN = KNOWN.reduce((a, v) => a + v, 0) / KNOWN.length, KNOWN_FREE = KNOWN.map((v) => v - KNOWN_MEAN), KNOWN_POWER = KNOWN_FREE.reduce((a, v) => a + v * v, 0);
const SPAN = 5, FINE = 40, shapeCache = new Map();
// What five bits look like at `sps` samples a bit, their neighbours taken as more of the same.
function shapes(sps) {
  let list = shapeCache.get(sps);
  if (!list) {
    const n = Math.round(SPAN * sps);
    list = Array.from({ length: 1 << SPAN }, (_, p) => {
      const w = modulate(Array.from({ length: SPAN + 2 }, (_, i) => (p >> Math.min(SPAN - 1, Math.max(0, i - 1))) & 1), FINE, { amp: 1 }), s = new Float32Array(2 * n);
      for (let j = 0; j < n; j++) { const k = Math.round(FINE * (1 + j / sps)) - 1; s[2 * j] = w[2 * k]; s[2 * j + 1] = w[2 * k + 1]; }
      return s;
    });
    if (shapeCache.size > 8) shapeCache.clear();
    shapeCache.set(sps, list);
  }
  return list;
}

// Where the known bits are: [{ at (the preamble's first sample), offset (rad a bit), offenses }].
function findAddress(d, sps, least = 0.75) {
  const n = d.length, K = KNOWN.length, sum = new Float64Array(n + 1), out = [];
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + d[i];
  const phase = (t) => { const i = Math.min(n - 1, Math.floor(t)); return sum[i] + (t - i) * d[i]; };
  // The phase step over one bit, from every sample on.
  const step = new Float64Array(Math.max(0, Math.floor(n - sps) + 1));
  for (let i = 0; i < step.length; i++) step[i] = phase(i + sps) - sum[i];
  const from = KNOWN.map((_, k) => Math.round(k * sps)), last = step.length - from[K - 1] - 1;
  let best = null;
  for (let i = 0; i <= last; i++) {
    let c = 0, m = 0, e = 0;
    for (let k = 0; k < K; k++) { const v = step[i + from[k]]; c += v * KNOWN_FREE[k]; m += v; e += v * v; }
    const fit = c / Math.sqrt((e - (m * m) / K) * KNOWN_POWER + 1e-12);
    if (best && i - best.at > 3 * sps) { out.push(best); best = null; }
    if (fit > least && (!best || fit > best.fit)) best = { at: i, fit, offset: m / K - (c / KNOWN_POWER) * KNOWN_MEAN };
  }
  if (best) out.push(best);
  for (const h of out) h.offenses = KNOWN.reduce((k, v, i) => k + (i >= 8 && (step[h.at + from[i]] - h.offset) * v <= 0 ? 1 : 0), 0);
  return out;
}

// Every advertising packet in `iq` (sampled at fs, centred on `channel`):
// [{ sample, time, channel, frame (AA + PDU + CRC, dewhitened), crcOk, offenses, rssi, snr, cfo }].
// One whose check sum is wrong is only given when its address is right but for `maxOffenses` bits.
function demodulate(iq, fs, channel, { maxOffenses = 1 } = {}) {
  const D = DSP(), sps = fs / 1e6, n = iq.length >> 1;
  if (sps < 1.9 || n < 80 * sps) return [];
  const out = [], size = Math.round(SPAN * sps), shape = shapes(sps);
  let floorDb = null, busy = 0;
  for (const h of findAddress(D.discriminator(iq), sps)) {
    if (h.at < busy) continue;
    // Bit 0 is the first after the address. `turn` undoes the offset.
    const start = h.at + KNOWN.length * sps, turn = -h.offset / sps, room = Math.floor((n - 1 - start) / sps);
    const bit = (b) => {
      const s = Math.round(start + (b - (SPAN >> 1)) * sps), e = Math.min(size, n - s), re = new Float32Array(size), im = new Float32Array(size);
      for (let j = 0; j < e; j++) { const c = Math.cos(turn * j), q = Math.sin(turn * j), x = iq[2 * (s + j)], y = iq[2 * (s + j) + 1]; re[j] = x * c - y * q; im[j] = x * q + y * c; }
      let one = 0, zero = 0;
      for (let p = 0; p < shape.length; p++) {
        const w = shape[p];
        let a = 0, c = 0;
        for (let j = 0; j < e; j++) { a += re[j] * w[2 * j] + im[j] * w[2 * j + 1]; c += im[j] * w[2 * j] - re[j] * w[2 * j + 1]; }
        const v = a * a + c * c;
        if ((p >> (SPAN >> 1)) & 1) { if (v > one) one = v; } else if (v > zero) zero = v;
      }
      return one > zero ? 1 : 0;
    };
    const read = (from, count) => { const b = new Uint8Array(count); for (let i = 0; i < count * 8; i++) b[i >> 3] |= bit(from * 8 + i) << (i & 7); return b; };
    if (room < 16) continue;
    const head = read(0, 2), len = whiten(head, channel)[1], total = 2 + len + 3;
    if (total * 8 > room) continue;
    const raw = new Uint8Array(total);
    raw.set(head); raw.set(read(2, total - 2), 2);
    const pdu = whiten(raw, channel), crcOk = crc24(pdu, ADV_CRC_INIT, 0, 2 + len) === crcOf(pdu, 2 + len);
    if (!crcOk && h.offenses > maxOffenses) continue;
    const frame = new Uint8Array(4 + total);
    frame.set([0xd6, 0xbe, 0x89, 0x8e], 0);
    frame.set(pdu, 4);
    const end = Math.min(n, Math.ceil(start + total * 8 * sps)), rssi = D.powerDb(iq, h.at, end);
    if (floorDb == null) floorDb = noiseDb(iq);
    if (crcOk) busy = end;
    out.push({ sample: h.at, time: h.at / fs, channel, frame, crcOk, offenses: h.offenses, rssi, snr: rssi - floorDb, cfo: (h.offset * 1e6) / (2 * Math.PI) });
  }
  return out;
}
// The quieter half of the capture's power, in dBFS.
function noiseDb(iq) {
  const n = iq.length >> 1, blocks = [], size = 64;
  for (let i = 0; i + size <= n; i += size) {
    let p = 0;
    for (let j = i; j < i + size; j++) p += iq[2 * j] * iq[2 * j] + iq[2 * j + 1] * iq[2 * j + 1];
    blocks.push(p / size);
  }
  if (!blocks.length) return -100;
  blocks.sort((a, b) => a - b);
  return 10 * Math.log10(blocks[Math.floor(blocks.length * 0.25)] + 1e-20);
}

// ── Dissecting ──────────────────────────────────────────────────────────────────────────────
const PDU_TYPES = ['ADV_IND', 'ADV_DIRECT_IND', 'ADV_NONCONN_IND', 'SCAN_REQ', 'SCAN_RSP', 'CONNECT_IND', 'ADV_SCAN_IND', 'ADV_EXT_IND'];
const COMPANIES = {
  0x0006: 'Microsoft', 0x000d: 'Texas Instruments', 0x004c: 'Apple', 0x0059: 'Nordic Semiconductor', 0x0075: 'Samsung',
  0x0087: 'Garmin', 0x00e0: 'Google', 0x0131: 'Cypress Semiconductor', 0x0157: 'Anhui Huami', 0x0171: 'Amazon',
  0x02e5: 'Espressif', 0x038f: 'Xiaomi', 0x0499: 'Ruuvi Innovations', 0x0822: 'Adafruit',
};
const UUID16 = {
  0x1800: 'Generic Access', 0x1801: 'Generic Attribute', 0x180a: 'Device Information', 0x180d: 'Heart Rate', 0x180f: 'Battery',
  0x1809: 'Health Thermometer', 0x1812: 'Human Interface Device', 0x181a: 'Environmental Sensing', 0x1826: 'Fitness Machine',
  0xfcd2: 'BTHome', 0xfd5a: 'Samsung SmartTag', 0xfd6f: 'Exposure Notification', 0xfe2c: 'Google Fast Pair',
  0xfe95: 'Xiaomi MiBeacon', 0xfe9f: 'Google', 0xfeaa: 'Eddystone', 0xfeec: 'Tile', 0xfeed: 'Tile', 0xfffa: 'ASTM Remote ID',
};
const AD_TYPES = {
  0x01: 'Flags', 0x02: 'Incomplete List of 16-bit Service UUIDs', 0x03: 'Complete List of 16-bit Service UUIDs',
  0x04: 'Incomplete List of 32-bit Service UUIDs', 0x05: 'Complete List of 32-bit Service UUIDs',
  0x06: 'Incomplete List of 128-bit Service UUIDs', 0x07: 'Complete List of 128-bit Service UUIDs',
  0x08: 'Shortened Local Name', 0x09: 'Complete Local Name', 0x0a: 'Tx Power Level', 0x0d: 'Class of Device',
  0x14: 'List of 16-bit Solicitation UUIDs', 0x16: 'Service Data - 16-bit UUID', 0x19: 'Appearance', 0x1b: 'LE Bluetooth Device Address',
  0x20: 'Service Data - 32-bit UUID', 0x21: 'Service Data - 128-bit UUID', 0x24: 'URI', 0xff: 'Manufacturer Specific',
};
const APPLE_TYPES = { 0x02: 'iBeacon', 0x05: 'AirDrop', 0x07: 'Proximity Pairing', 0x09: 'AirPlay Target', 0x0c: 'Handoff', 0x0f: 'Nearby Action', 0x10: 'Nearby Info', 0x12: 'Find My', 0x16: 'Find My' };
const EDDYSTONE_SCHEMES = ['http://www.', 'https://www.', 'http://', 'https://'];
const EDDYSTONE_EXPANSIONS = ['.com/', '.org/', '.edu/', '.net/', '.info/', '.biz/', '.gov/', '.com', '.org', '.edu', '.net', '.info', '.biz', '.gov'];

const hx = (v, d) => `0x${(v >>> 0).toString(16).padStart(d, '0')}`;
const hexBytes = (b, s, e, sep = '') => Array.from(b.subarray(s, e), (v) => v.toString(16).padStart(2, '0')).join(sep);
const macAt = (b, o) => Array.from(b.subarray(o, o + 6)).reverse().map((v) => v.toString(16).padStart(2, '0')).join(':');
const printable = (b, s, e) => {
  let t = '';
  try { t = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(s, e)); } catch (_) { t = ''; }
  return t.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 64);
};
const le16 = (b, o) => b[o] | (b[o + 1] << 8);
const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const uuid128 = (b, o) => {
  const h = Array.from(b.subarray(o, o + 16)).reverse().map((v) => v.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

// A node of the details tree: label, byte range [start, end) in the frame, children.
const node = (label, start, end, children) => (children && children.length ? { label, start, end, children } : { label, start, end });

// The service data of a few well-known 16-bit UUIDs: { text, children, fields }.
function serviceData(uuid, b, s, e, fields) {
  const kids = [], len = e - s;
  if (uuid === 0xfeaa && len >= 1) {
    const ft = b[s];
    if (ft === 0x00 && len >= 18) {
      kids.push(node(`Eddystone-UID: namespace ${hexBytes(b, s + 2, s + 12)}, instance ${hexBytes(b, s + 12, s + 18)}`, s, s + 18));
      return { text: 'Eddystone-UID', kids };
    }
    if (ft === 0x10 && len >= 3) {
      let url = EDDYSTONE_SCHEMES[b[s + 2]] || '';
      for (let i = s + 3; i < e; i++) url += b[i] < EDDYSTONE_EXPANSIONS.length ? EDDYSTONE_EXPANSIONS[b[i]] : b[i] > 0x20 && b[i] < 0x7f ? String.fromCharCode(b[i]) : '';
      fields['ble.eddystone.url'] = url;
      kids.push(node(`Eddystone-URL: ${url}`, s, e));
      return { text: `Eddystone-URL ${url}`, kids };
    }
    if (ft === 0x20 && len >= 14) {
      const mv = be16(b, s + 2), temp = (b[s + 4] << 24 >> 24) + b[s + 5] / 256;
      kids.push(node(`Eddystone-TLM: battery ${mv} mV, ${temp.toFixed(1)} °C`, s, s + 14));
      return { text: 'Eddystone-TLM', kids };
    }
    return { text: 'Eddystone', kids };
  }
  if (uuid === 0xfe2c) {
    if (len === 3) { fields['ble.fastpair.model'] = hexBytes(b, s, e); kids.push(node(`Model ID: ${hexBytes(b, s, e)}`, s, e)); return { text: `Fast Pair model ${hexBytes(b, s, e)}`, kids }; }
    return { text: 'Fast Pair', kids };
  }
  if (uuid === 0xfd6f) return { text: 'Exposure Notification', kids };
  if (uuid === 0xfffa && len >= 3 && b[s] === 0x0d) {
    // ASTM F3411 Remote ID over Bluetooth 4 legacy advertising: app code, counter, one message.
    const m = s + 2, type = b[m] >> 4;
    fields['ble.remoteid'] = true;
    if (type === 0 && e - m >= 22) {
      const id = printable(b, m + 2, m + 22);
      fields['ble.remoteid.serial'] = id;
      kids.push(node(`Basic ID: ${id}`, m, m + 22));
      return { text: `Drone Remote ID ${id}`, kids };
    }
    if (type === 1 && e - m >= 17) {
      const lat = ((b[m + 5] | (b[m + 6] << 8) | (b[m + 7] << 16) | (b[m + 8] << 24)) / 1e7), lon = ((b[m + 9] | (b[m + 10] << 8) | (b[m + 11] << 16) | (b[m + 12] << 24)) / 1e7);
      fields['ble.remoteid.lat'] = lat; fields['ble.remoteid.lon'] = lon;
      kids.push(node(`Location: ${lat.toFixed(5)}, ${lon.toFixed(5)}`, m, m + 17));
      return { text: `Drone Remote ID at ${lat.toFixed(4)}, ${lon.toFixed(4)}`, kids };
    }
    return { text: 'Drone Remote ID', kids };
  }
  if (uuid === 0xfcd2 && len >= 1) {
    // BTHome v2: a device-info byte, then (object id, value) pairs.
    const enc = b[s] & 1;
    if (enc) return { text: 'BTHome (encrypted)', kids };
    const parts = [];
    const OBJ = { 0x00: ['packet', 1, 1, ''], 0x01: ['battery', 1, 1, '%'], 0x02: ['temperature', 2, 0.01, '°C', true], 0x03: ['humidity', 2, 0.01, '%'], 0x04: ['pressure', 3, 0.01, 'hPa'], 0x05: ['illuminance', 3, 0.01, 'lx'], 0x2e: ['humidity', 1, 1, '%'], 0x45: ['temperature', 2, 0.1, '°C', true] };
    for (let i = s + 1; i < e && parts.length < 12;) {
      const o = OBJ[b[i]];
      if (!o || i + 1 + o[1] > e) break;
      let v = 0;
      for (let k = 0; k < o[1]; k++) v |= b[i + 1 + k] << (8 * k);
      if (o[4] && v & (1 << (8 * o[1] - 1))) v -= 1 << (8 * o[1]);
      const val = Math.round(v * o[2] * 100) / 100;
      if (o[0] !== 'packet') { parts.push(`${o[0]} ${val}${o[3]}`); fields[`ble.bthome.${o[0]}`] = val; }
      kids.push(node(`${o[0]}: ${val}${o[3]}`, i, i + 1 + o[1]));
      i += 1 + o[1];
    }
    return { text: `BTHome ${parts.join(', ')}`.trim(), kids };
  }
  return { text: UUID16[uuid] || '', kids };
}

// Manufacturer data after the company id: { text, kids }.
function manufacturer(company, b, s, e, fields) {
  const kids = [];
  if (company === 0x004c) {
    const names = [];
    for (let i = s; i + 2 <= e && names.length < 6;) {
      const t = b[i], l = b[i + 1], end = Math.min(e, i + 2 + l);
      const name = APPLE_TYPES[t] || `Type ${hx(t, 2)}`;
      if (t === 0x02 && l === 0x15 && end - i >= 23) {
        const uuid = uuid128(Uint8Array.from(b.subarray(i + 2, i + 18)).reverse(), 0), major = be16(b, i + 18), minor = be16(b, i + 20), tx = b[i + 22] << 24 >> 24;
        fields['ble.ibeacon.uuid'] = uuid; fields['ble.ibeacon.major'] = major; fields['ble.ibeacon.minor'] = minor;
        kids.push(node(`iBeacon: ${uuid}, major ${major}, minor ${minor}, ${tx} dBm at 1 m`, i, end));
        names.push(`iBeacon ${major}/${minor}`);
      } else if (t === 0x12 || t === 0x16) {
        // Offline finding: a long payload means the device is away from its owner (an AirTag or
        // other Find My accessory that has been separated).
        const separated = l >= 0x19;
        fields['ble.apple.findmy'] = true;
        if (separated) fields['ble.apple.findmy_separated'] = true;
        kids.push(node(`Find My${separated ? ' (separated from its owner)' : ''}: status ${hx(b[i + 2] || 0, 2)}`, i, end));
        names.push(separated ? 'Find My, separated' : 'Find My');
      } else {
        kids.push(node(`${name} (${l} bytes)`, i, end));
        names.push(name);
      }
      fields['ble.apple.type'] = fields['ble.apple.type'] ? `${fields['ble.apple.type']},${name}` : name;
      i = i + 2 + l;
    }
    return { text: names.join(', '), kids };
  }
  if (company === 0x0499 && e - s >= 7 && b[s] === 5) {
    // Ruuvi data format 5: temperature (0.005 °C), humidity (0.0025 %), pressure (Pa above 50 kPa), big-endian.
    const temp = Math.round(((be16(b, s + 1) << 16) >> 16) * 0.005 * 100) / 100, hum = Math.round(be16(b, s + 3) * 0.0025 * 100) / 100, p = (be16(b, s + 5) + 50000) / 100;
    fields['ble.ruuvi.temperature'] = temp; fields['ble.ruuvi.humidity'] = hum; fields['ble.ruuvi.pressure'] = p;
    kids.push(node(`RuuviTag: ${temp} °C, ${hum} %, ${p.toFixed(1)} hPa`, s, s + 7));
    return { text: `RuuviTag ${temp} °C`, kids };
  }
  if (company === 0x0006 && e - s >= 1 && b[s] === 0x03) return { text: 'Swift Pair', kids };
  return { text: '', kids };
}

// The AD structures of an advertising payload: tree nodes, fields, and summary words.
function adStructures(b, s, e, fields) {
  const kids = [], words = [];
  for (let i = s; i < e;) {
    const len = b[i];
    if (!len) break;
    const end = Math.min(e, i + 1 + len), type = b[i + 1], ds = i + 2;
    const name = AD_TYPES[type] || `AD type ${hx(type, 2)}`;
    const sub = [node(`Length: ${len}`, i, i + 1), node(`Type: ${name} (${hx(type, 2)})`, i + 1, i + 2)];
    let label = name;
    if (type === 0x01 && ds < end) {
      const f = b[ds], bitsText = ['LE Limited Discoverable', 'LE General Discoverable', 'BR/EDR Not Supported', 'Simultaneous LE and BR/EDR (Controller)', 'Simultaneous LE and BR/EDR (Host)'].filter((_, k) => (f >> k) & 1);
      label = `Flags: ${bitsText.join(', ') || 'none'}`;
      fields['ble.flags'] = f;
    } else if ((type === 0x08 || type === 0x09) && ds < end) {
      const nm = printable(b, ds, end);
      label = `${name}: ${nm}`;
      fields['ble.name'] = nm;
      words.push(`"${nm}"`);
    } else if (type === 0x0a && ds < end) {
      const tx = b[ds] << 24 >> 24;
      label = `Tx Power Level: ${tx} dBm`;
      fields['ble.tx_power'] = tx;
    } else if ((type === 0x02 || type === 0x03 || type === 0x14) && ds < end) {
      const list = [];
      for (let k = ds; k + 1 < end; k += 2) { const u = le16(b, k); list.push(u); sub.push(node(`UUID: ${hx(u, 4)}${UUID16[u] ? ` (${UUID16[u]})` : ''}`, k, k + 2)); }
      label = `${name}: ${list.map((u) => UUID16[u] || hx(u, 4)).join(', ')}`;
      fields['ble.uuid16'] = list.map((u) => hx(u, 4)).join(',');
      const known = list.map((u) => UUID16[u]).filter(Boolean);
      if (known.length) words.push(known[0]);
    } else if ((type === 0x06 || type === 0x07) && ds + 16 <= end) {
      label = `${name}: ${uuid128(b, ds)}`;
      fields['ble.uuid128'] = uuid128(b, ds);
    } else if (type === 0x16 && ds + 2 <= end) {
      const u = le16(b, ds), sd = serviceData(u, b, ds + 2, end, fields);
      sub.push(node(`UUID: ${hx(u, 4)}${UUID16[u] ? ` (${UUID16[u]})` : ''}`, ds, ds + 2));
      sub.push(...sd.kids);
      if (ds + 2 < end && !sd.kids.length) sub.push(node(`Data: ${hexBytes(b, ds + 2, end)}`, ds + 2, end));
      label = `Service Data: ${UUID16[u] || hx(u, 4)}${sd.text && sd.text !== UUID16[u] ? `, ${sd.text}` : ''}`;
      fields['ble.service_data'] = hx(u, 4);
      if (sd.text) words.push(sd.text);
    } else if (type === 0x19 && ds + 2 <= end) {
      label = `Appearance: ${hx(le16(b, ds), 4)}`;
      fields['ble.appearance'] = le16(b, ds);
    } else if (type === 0xff && ds + 2 <= end) {
      const c = le16(b, ds), m = manufacturer(c, b, ds + 2, end, fields);
      const cname = COMPANIES[c] || `Company ${hx(c, 4)}`;
      sub.push(node(`Company ID: ${cname} (${hx(c, 4)})`, ds, ds + 2));
      sub.push(...m.kids);
      if (ds + 2 < end && !m.kids.length) sub.push(node(`Data: ${hexBytes(b, ds + 2, end)}`, ds + 2, end));
      label = `Manufacturer Specific: ${cname}${m.text ? `, ${m.text}` : ''}`;
      fields['ble.company'] = cname;
      fields['ble.company_id'] = c;
      words.push(m.text ? `${cname} ${m.text}` : cname);
    }
    kids.push(node(label, i, end, sub));
    i = i + 1 + len;
  }
  return { kids, words };
}

// A frame (AA + PDU + CRC, dewhitened) → { src, dst, info, tree, fields }.
function dissect(frame, { channel = null, crcOk = null, rssi = null } = {}) {
  const b = frame, fields = {}, tree = [];
  const n = b.length;
  if (n < 4 + 2 + 3) return { src: '', dst: '', info: 'Malformed', tree: [node('Bluetooth Low Energy Link Layer (malformed)', 0, n)], fields: { ble: true } };
  const aa = (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  const h0 = b[4], len = Math.min(b[5], n - 9), type = h0 & 0x0f;
  const tname = PDU_TYPES[type] || `Reserved ${type}`;
  const txAdd = (h0 >> 6) & 1, rxAdd = (h0 >> 7) & 1;
  const ps = 6, pe = 6 + len;
  const crcAt = pe;
  const crcVal = crcAt + 3 <= n ? crcOf(b, crcAt) : null;
  const ok = crcOk != null ? crcOk : crcVal != null && crc24(b, ADV_CRC_INIT, 4, pe) === crcVal;
  Object.assign(fields, { ble: true, 'ble.aa': hx(aa, 8), 'ble.pdu_type': tname, 'ble.pdu_type_id': type, 'ble.length': len, 'ble.crc_ok': ok, 'ble.txadd': txAdd ? 'random' : 'public' });
  if (channel != null) fields['ble.channel'] = channel;
  if (rssi != null) fields['ble.rssi'] = Math.round(rssi);
  const kids = [node(`Access Address: ${hx(aa, 8)}${aa === ADV_AA ? ' (advertising)' : ''}`, 0, 4)];
  kids.push(node(`Packet Header: ${hx(le16(b, 4), 4)} (PDU Type: ${tname}, TxAdd: ${txAdd ? 'Random' : 'Public'}, RxAdd: ${rxAdd ? 'Random' : 'Public'})`, 4, 6, [
    node(`.... ${(type >> 3) & 1}${(type >> 2) & 1}${(type >> 1) & 1}${type & 1} = PDU Type: ${tname} (${type})`, 4, 5),
    node(`.${txAdd}.. .... = Tx Address: ${txAdd ? 'Random' : 'Public'}`, 4, 5),
    node(`${rxAdd}... .... = Rx Address: ${rxAdd ? 'Random' : 'Public'}`, 4, 5),
    node(`Length: ${b[5]}`, 5, 6),
  ]));
  let src = '', dst = 'broadcast', words = [];
  const addr = (label, o, field) => { if (o + 6 <= pe) { const m = macAt(b, o); fields[field] = m; kids.push(node(`${label}: ${m}`, o, o + 6)); return m; } return ''; };
  if (type === 0 || type === 2 || type === 4 || type === 6) {
    src = addr('Advertising Address', ps, 'ble.adv_addr');
    if (type === 4) dst = 'scanner';
    if (ps + 6 < pe) {
      const ad = adStructures(b, ps + 6, pe, fields);
      kids.push(node('Advertising Data', ps + 6, pe, ad.kids));
      words = ad.words;
    }
  } else if (type === 1) {
    src = addr('Advertising Address', ps, 'ble.adv_addr');
    dst = addr('Target Address', ps + 6, 'ble.target_addr') || dst;
  } else if (type === 3) {
    src = addr('Scanning Address', ps, 'ble.scan_addr');
    dst = addr('Advertising Address', ps + 6, 'ble.adv_addr') || dst;
  } else if (type === 5) {
    src = addr('Initiator Address', ps, 'ble.init_addr');
    dst = addr('Advertising Address', ps + 6, 'ble.adv_addr') || dst;
    if (ps + 34 <= pe) {
      const lo = ps + 12, caa = (b[lo] | (b[lo + 1] << 8) | (b[lo + 2] << 16) | (b[lo + 3] << 24)) >>> 0, interval = le16(b, lo + 10);
      fields['ble.conn_aa'] = hx(caa, 8);
      kids.push(node(`Link Layer Data: access address ${hx(caa, 8)}, interval ${(interval * 1.25).toFixed(2)} ms`, lo, lo + 22));
      words.push(`connection ${hx(caa, 8)}`);
    }
  } else if (ps < pe) {
    kids.push(node(`Payload: ${hexBytes(b, ps, pe)}`, ps, pe));
  }
  if (crcVal != null) kids.push(node(`CRC: ${hx(crcVal, 6)} [${ok ? 'correct' : 'incorrect'}]`, crcAt, crcAt + 3));
  const head = node('Bluetooth Low Energy Link Layer', 0, Math.min(n, crcAt + 3), kids);
  if (channel != null) tree.push(node(`Bluetooth Low Energy RF Info: channel ${channel} (${(channelFreq(channel) / 1e6).toFixed(0)} MHz)${rssi != null ? `, ${Math.round(rssi)} dBFS` : ''}`, 0, 0));
  tree.push(head);
  const info = `${tname}${words.length ? `, ${words.join(', ')}` : ''}${ok ? '' : ' [CRC error]'}`;
  return { src, dst, info, tree, fields };
}


// Every advertising channel inside a capture centred on centerHz (an ESP-SDR snapshot, DC already
// removed). Each is shifted to 0 Hz, low-passed to ±0.75 MHz (the discriminator would read the rest of
// the capture, Wi-Fi included, as phase) and decimated to about 8 MS/s. At 40 and 80 MS/s one filter
// isn't steep enough for that, so a second one follows. Packet times stay in seconds from the start
// of the capture.
function demodulateSpan(iq, fs, centerHz) {
  const D = DSP(), out = [];
  for (const ch of [37, 38, 39]) {
    const off = channelFreq(ch) - centerHz;
    if (Math.abs(off) > fs / 2 - 1.2e6) continue;
    let x = Math.abs(off) > 1e3 ? D.shift(iq, off, fs) : iq, r = fs;
    const factor = Math.max(1, Math.floor(fs / 8e6)), steep = fs > 24e6;
    x = D.lowpass(x, fs, steep ? 1.25e6 : 0.75e6, fs > 12e6 ? 63 : 41, factor);
    r = fs / factor;
    if (steep) x = D.lowpass(x, r, 0.75e6, 41);
    for (const p of demodulate(x, r, ch)) out.push(p);
  }
  return out;
}

exports.setDeps = setDeps;
exports.ADV_AA = ADV_AA;
exports.rev8 = rev8;
exports.rfChannel = rfChannel;
exports.channelFreq = channelFreq;
exports.channelAt = channelAt;
exports.whiten = whiten;
exports.crc24 = crc24;
exports.crcBytes = crcBytes;
exports.build = build;
exports.airBits = airBits;
exports.modulate = modulate;
exports.demodulate = demodulate;
exports.demodulateSpan = demodulateSpan;
exports.dissect = dissect;
exports.COMPANIES = COMPANIES;
