// ESP Workbench: AIS, the position reports ships send on 161.975 and 162.025 MHz (9600 bit/s GMSK).
//   - demodulate(iq, fs): `iq` centred on one of the two channels, about 48 kS/s → [{ at, bytes }]
//     with a right check sum.
//   - decode(bytes): who, where, how fast, going where. dissect(bytes): the packet list's tree.
// Written from ITU-R M.1371-5. Tests: testing/unit/esp-radio.test.ts.
// SECURITY: names come off the air: six-bit letters only, and always shown as text.

let load = null;
const setDeps = (loader) => { load = loader; };
const BAUD = 9600;
const CHANNELS = { A: 161.975e6, B: 162.025e6 };

// HDLC's CRC-16: over a whole frame with its check sum it leaves this.
function crc(bytes) { let r = 0xffff; for (const v of bytes) { r ^= v; for (let k = 0; k < 8; k++) r = r & 1 ? (r >> 1) ^ 0x8408 : r >> 1; } return r; }
const GOOD = 0xf0b8;

function demodulate(iq, fs) {
  const D = load('dsp'), d = D.discriminator(fs > 20e3 ? D.lowpass(iq, fs, 6.5e3, 41) : iq), n = d.length, sps = fs / BAUD, out = [];
  if (sps < 2 || n < 100 * sps) return out;
  const sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + d[i];
  const wide = Math.round(12 * sps), mean = (c) => { const a = Math.max(0, c - wide), b = Math.min(n, c + wide); return (sum[b] - sum[a]) / (b - a); };
  const phases = Math.min(10, Math.ceil(sps));
  for (let p = 0; p < phases; p++) {
    let last = 0, run = 0, bits = null, from = 0, k = 0;
    for (let t = (p * sps) / phases; t + sps < n; t += sps, k++) {
      const a = Math.round(t), b = Math.round(t + sps), v = (sum[b] - sum[a]) / (b - a) > mean((a + b) >> 1) ? 1 : 0;
      const bit = v === last ? 1 : 0; // a 0 is sent as a change
      last = v;
      if (bit) { run++; if (bits) bits.push(1); if (run > 6) bits = null; continue; }
      if (run === 6) { // a flag: 0 111111 0
        if (bits && bits.length > 7) {
          const body = bits.slice(0, bits.length - 7);
          if (body.length >= 56 && body.length <= 1100 && body.length % 8 === 0) {
            const bytes = new Uint8Array(body.length / 8);
            body.forEach((x, i) => { bytes[i >> 3] |= x << (i & 7); });
            if (crc(bytes) === GOOD) out.push({ at: Math.round(from), end: b, bytes: bytes.slice(0, -2) });
          }
        }
        bits = []; from = t - 40 * sps;
      } else if (run === 5) { /* a stuffed 0 */ } else if (bits) bits.push(0);
      run = 0;
    }
  }
  out.sort((x, y) => x.at - y.at);
  return out.filter((f, i) => !i || f.at - out[i - 1].at > 20 * sps || String(f.bytes) !== String(out[i - 1].bytes));
}

const SHIPS = { 30: 'Fishing', 31: 'Towing', 32: 'Towing', 33: 'Dredging', 34: 'Diving', 35: 'Military', 36: 'Sailing', 37: 'Pleasure craft', 50: 'Pilot', 51: 'Search and rescue', 52: 'Tug', 53: 'Port tender', 55: 'Law enforcement', 58: 'Medical', 6: 'Passenger', 4: 'High-speed craft', 7: 'Cargo', 8: 'Tanker', 9: 'Other' };
const STATUS = ['Under way', 'At anchor', 'Not under command', 'Restricted', 'Constrained by draught', 'Moored', 'Aground', 'Fishing', 'Under sail'];
const LETTERS = '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_ !"#$%&\'()*+,-./0123456789:;<=>?';

// The message's bits, highest first in each byte.
function decode(bytes) {
  const size = bytes.length * 8, bit = (i) => (i < size ? (bytes[i >> 3] >> (7 - (i & 7))) & 1 : 0);
  const u = (o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 2 + bit(o + i); return v; };
  const s = (o, n) => { const v = u(o, n); return v >= 2 ** (n - 1) ? v - 2 ** n : v; };
  const text = (o, n) => { let t = ''; for (let i = 0; i < n && o + 6 * i + 6 <= size; i++) t += LETTERS[u(o + 6 * i, 6)]; return t.split('@')[0].trim(); };
  const m = { type: u(0, 6), mmsi: String(u(8, 30)).padStart(9, '0') };
  const place = (o) => { const lon = s(o, 28) / 600000, lat = s(o + 28, 27) / 600000; if (Math.abs(lon) <= 180 && Math.abs(lat) <= 90) { m.lat = lat; m.lon = lon; } };
  const move = (o, sp) => { const v = u(sp, 10), c = u(o, 12), h = u(o + 12, 9); if (v < 1023) m.speed = v / 10; if (c < 3600) m.course = c / 10; if (h < 360) m.heading = h; };
  const kind = (t) => SHIPS[t] || SHIPS[Math.floor(t / 10)] || '';
  if (m.type >= 1 && m.type <= 3) { m.status = STATUS[u(38, 4)] || ''; place(61); move(116, 50); } else if (m.type === 4) { m.station = true; place(79); } else if (m.type === 5) { m.callsign = text(70, 7); m.name = text(112, 20); m.ship = kind(u(232, 8)); m.length = u(240, 9) + u(249, 9); m.destination = text(302, 20); } else if (m.type === 18) { place(57); move(112, 46); } else if (m.type === 19) { place(57); move(112, 46); m.name = text(143, 20); m.ship = kind(u(263, 8)); } else if (m.type === 21) { m.name = text(43, 20); place(164); m.aid = true; } else if (m.type === 24) { if (u(38, 2) === 0) m.name = text(40, 20); else { m.ship = kind(u(40, 8)); m.callsign = text(90, 7); } }
  return m;
}

const node = (label, start, end, children) => (children && children.length ? { label, start, end, children } : { label, start, end });
const NAMES = { 1: 'Position', 2: 'Position', 3: 'Position', 4: 'Base station', 5: 'Ship and voyage', 18: 'Position (class B)', 19: 'Position (class B)', 21: 'Aid to navigation', 24: 'Ship (class B)' };
function dissect(bytes, m = decode(bytes)) {
  const fields = { 'ais.type': m.type, 'ais.mmsi': m.mmsi }, n = bytes.length, kids = [node(`Message ${m.type}: ${NAMES[m.type] || 'other'}`, 0, 1), node(`Number (MMSI): ${m.mmsi}`, 1, 5)], bits = [];
  const add = (key, label, v, short) => { if (v == null || v === '') return; fields[`ais.${key}`] = v; kids.push(node(`${label}: ${short || v}`, 0, n)); bits.push(short || String(v)); };
  add('name', 'Name', m.name); add('callsign', 'Call sign', m.callsign); add('ship', 'Kind', m.ship); add('destination', 'Going to', m.destination);
  if (m.lat != null) { fields['ais.lat'] = m.lat; fields['ais.lon'] = m.lon; add('position', 'Position', `${m.lat.toFixed(5)}, ${m.lon.toFixed(5)}`); }
  add('speed', 'Speed', m.speed, m.speed == null ? '' : `${m.speed} kt`); add('course', 'Course', m.course, m.course == null ? '' : `${m.course}°`); add('status', 'Status', m.status);
  return { src: m.mmsi, dst: 'broadcast', info: `${NAMES[m.type] || `Message ${m.type}`}${bits.length ? `: ${bits.join(', ')}` : ''}`, tree: [node(`AIS message ${m.type}`, 0, n, kids)], fields };
}

// The transmitter (tests): message bytes → I/Q at fs, with its training, flags, stuffing and check.
function modulate(bytes, fs, { amp = 0.5, cfo = 0 } = {}) {
  const c = ~crc(bytes) & 0xffff, all = [...bytes, c & 255, c >> 8], bits = Array.from({ length: 24 }, (_, i) => i & 1), flag = [0, 1, 1, 1, 1, 1, 1, 0];
  bits.push(...flag);
  let run = 0;
  for (const v of all) for (let k = 0; k < 8; k++) { const b = (v >> k) & 1; bits.push(b); run = b ? run + 1 : 0; if (run === 5) { bits.push(0); run = 0; } }
  bits.push(...flag, 0, 0, 0, 0);
  let level = 1;
  const line = bits.map((b) => (b ? level : (level = -level))), sps = fs / BAUD, n = Math.floor(line.length * sps), f = new Float32Array(n), iq = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) f[i] = line[Math.floor(i / sps)];
  // GMSK's Gaussian edge (BT 0.4), near enough as two passes of a moving average.
  const w = Math.max(1, Math.round(sps * 0.45)), smooth = (x) => { const o = new Float32Array(n); let s = 0; for (let i = 0; i < n; i++) { s += x[i]; if (i >= w) s -= x[i - w]; o[i] = s / Math.min(i + 1, w); } return o; };
  const g = smooth(smooth(f));
  let ph = 0;
  for (let i = 0; i < n; i++) { ph += (Math.PI / 2 / sps) * g[i] + (2 * Math.PI * cfo) / fs; iq[2 * i] = amp * Math.cos(ph); iq[2 * i + 1] = amp * Math.sin(ph); }
  return iq;
}
// The body of an !AIVDM sentence → message bytes (tests).
function fromArmour(s) { const bits = []; for (const c of s) { let v = c.charCodeAt(0) - 48; if (v > 40) v -= 8; for (let k = 5; k >= 0; k--) bits.push((v >> k) & 1); } const out = new Uint8Array(bits.length >> 3); for (let i = 0; i < out.length * 8; i++) out[i >> 3] |= bits[i] << (7 - (i & 7)); return out; }

exports.setDeps = setDeps;
exports.CHANNELS = CHANNELS;
exports.crc = crc;
exports.demodulate = demodulate;
exports.decode = decode;
exports.dissect = dissect;
exports.modulate = modulate;
exports.fromArmour = fromArmour;
