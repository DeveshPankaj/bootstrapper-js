// ESP Workbench: Mode S and ADS-B on 1090 MHz, from an RTL-SDR's magnitude at 2 MS/s.
//   - demodulate(mag): the preamble (pulses at 0, 1, 3.5 and 4.5 µs), then 56 or 112 bits of pulse
//     position modulation, kept when the CRC-24 checks out.
//   - decode(bytes): DF17/18 extended squitter (identification and category, airborne position
//     with altitude, airborne velocity), DF11 all-call replies, DF4/20 altitude replies.
//   - cpr*: compact position reporting (global decoding of an even/odd pair, local decoding near
//     a known position), as described in "The 1090 Megahertz Riddle" (mode-s.org).
//   - Tracker: the aircraft seen, merged from their messages.
//   - dissect(bytes): the Wireshark-style tree and summary.
// Tests: testing/unit/esp-workbench.test.ts (the book's example messages, and a synthetic signal).

const GEN = 0x1fff409;
// Remainder of the whole message divided by the generator: 0 for a good DF17/18 message; the
// interrogator id for DF11; the aircraft address for DF4/5/20/21.
function crc(bytes, nbits = bytes.length * 8) {
  let r = 0;
  for (let i = 0; i < nbits; i++) {
    r = (r << 1) | ((bytes[i >> 3] >> (7 - (i & 7))) & 1);
    if (r & 0x1000000) r ^= GEN;
  }
  return r & 0xffffff;
}
const lengthOf = (df) => (df >= 16 ? 112 : 56);

// Message bits, 1-based like the book: bits(b, 1, 5) is the downlink format.
function bits(b, start, len) {
  let v = 0;
  for (let i = start - 1; i < start - 1 + len; i++) v = v * 2 + ((b[i >> 3] >> (7 - (i & 7))) & 1);
  return v;
}

// [{ sample, bytes, df, ap }] from magnitudes at 2 MS/s. DF17/18 must have a clean parity and DF11
// an interrogator id in it; the formats whose parity is XORed with the aircraft address
// (DF0/4/5/16/20/21) are kept only when `known(address)` says that aircraft has been seen.
function demodulate(mag, { known = () => false } = {}) {
  const m = mag, out = [], n = m.length;
  for (let i = 0; i + 16 + 224 < n; i++) {
    if (!(m[i] > m[i + 1] && m[i + 1] < m[i + 2] && m[i + 2] > m[i + 3] && m[i + 3] < m[i] && m[i + 4] < m[i] && m[i + 5] < m[i] && m[i + 6] < m[i] && m[i + 7] > m[i + 8] && m[i + 8] < m[i + 9] && m[i + 9] > m[i + 6])) continue;
    const high = (m[i] + m[i + 2] + m[i + 7] + m[i + 9]) / 6;
    if (m[i + 4] >= high || m[i + 5] >= high) continue;
    if (m[i + 11] >= high || m[i + 12] >= high || m[i + 13] >= high || m[i + 14] >= high) continue;
    const bytes = new Uint8Array(14);
    for (let k = 0; k < 112; k++) {
      const a = m[i + 16 + 2 * k], c = m[i + 17 + 2 * k];
      if (a > c) bytes[k >> 3] |= 0x80 >> (k & 7);
    }
    const df = bytes[0] >> 3, len = lengthOf(df), msg = bytes.slice(0, len / 8);
    const r = crc(msg);
    const ok = df === 17 || df === 18 ? r === 0 : df === 11 ? r < 0x80 : [0, 4, 5, 16, 20, 21].includes(df) ? known(r.toString(16).padStart(6, '0')) : false;
    if (!ok) continue;
    out.push({ sample: i, bytes: msg, df, ap: r });
    i += 16 + len * 2 - 1;
  }
  return out;
}

// ── Fields ──────────────────────────────────────────────────────────────────────────────────
const CHARS = '#ABCDEFGHIJKLMNOPQRSTUVWXYZ##### ###############0123456789######';
const CATEGORIES = {
  4: ['', 'Light', 'Small', 'Large', 'High vortex large', 'Heavy', 'High performance', 'Rotorcraft'],
  3: ['', 'Glider', 'Lighter-than-air', 'Parachutist', 'Ultralight', 'Reserved', 'UAV', 'Space vehicle'],
  2: ['', 'Surface emergency vehicle', 'Surface service vehicle', 'Obstacle', 'Obstacle', 'Obstacle', 'Obstacle', 'Obstacle'],
};
const icaoOf = (b) => ((b[1] << 16) | (b[2] << 8) | b[3]).toString(16).padStart(6, '0');

// 12-bit altitude (airborne position) in feet, when the Q bit says 25 ft steps.
function altitude12(code) {
  if (!(code & 0x10)) return null; // Gillham (100 ft steps): not decoded
  const n = ((code >> 5) << 4) | (code & 0x0f);
  return n * 25 - 1000;
}
// 13-bit altitude code (DF4/20).
function altitude13(code) {
  if (code & 0x40) return null; // metres
  if (!(code & 0x10)) return null;
  const n = ((code >> 7) << 5) | (((code >> 5) & 1) << 4) | (code & 0x0f);
  return n * 25 - 1000;
}

function decode(bytes) {
  const b = bytes, df = b[0] >> 3, msg = { df };
  if (df === 17 || df === 18) {
    msg.icao = icaoOf(b);
    msg.ca = b[0] & 7;
    const me = b.subarray(4, 11), tc = me[0] >> 3;
    msg.tc = tc;
    const mb = (s, l) => bits(me, s, l);
    if (tc >= 1 && tc <= 4) {
      msg.kind = 'identification';
      let cs = '';
      for (let k = 0; k < 8; k++) cs += CHARS[mb(9 + 6 * k, 6)];
      msg.callsign = cs.replace(/[#_ ]+$/g, '').replace(/#/g, '');
      msg.category = (CATEGORIES[tc] && CATEGORIES[tc][mb(6, 3)]) || '';
    } else if ((tc >= 9 && tc <= 18) || (tc >= 20 && tc <= 22)) {
      msg.kind = 'position';
      const alt = mb(9, 12);
      msg.alt = tc <= 18 ? altitude12(alt) : alt ? Math.round(alt * 3.28084) : null; // GNSS height in metres
      msg.altSource = tc <= 18 ? 'barometric' : 'GNSS';
      msg.odd = mb(22, 1) === 1;
      msg.latCpr = mb(23, 17);
      msg.lonCpr = mb(40, 17);
    } else if (tc === 19) {
      msg.kind = 'velocity';
      const st = mb(6, 3);
      msg.subtype = st;
      if (st === 1 || st === 2) {
        const k = st === 2 ? 4 : 1;
        const vew = mb(15, 10), vns = mb(26, 10);
        if (vew && vns) {
          const vx = (vew - 1) * k * (mb(14, 1) ? -1 : 1), vy = (vns - 1) * k * (mb(25, 1) ? -1 : 1);
          msg.speed = Math.hypot(vx, vy);
          msg.track = ((Math.atan2(vx, vy) * 180) / Math.PI + 360) % 360;
          msg.speedType = 'ground speed';
        }
      } else if (st === 3 || st === 4) {
        if (mb(14, 1)) msg.track = (mb(15, 10) * 360) / 1024;
        const as = mb(26, 10);
        if (as) { msg.speed = (as - 1) * (st === 4 ? 4 : 1); msg.speedType = mb(25, 1) ? 'true airspeed' : 'indicated airspeed'; }
      }
      const vr = mb(38, 9);
      if (vr) msg.vr = (vr - 1) * 64 * (mb(37, 1) ? -1 : 1);
    } else if (tc >= 5 && tc <= 8) msg.kind = 'surface position';
    else if (tc === 28) msg.kind = 'aircraft status';
    else if (tc === 29) msg.kind = 'target state';
    else if (tc === 31) msg.kind = 'operational status';
    else msg.kind = `type code ${tc}`;
  } else if (df === 11) {
    msg.icao = icaoOf(b);
    msg.kind = 'all-call reply';
  } else if (df === 4 || df === 20) {
    msg.kind = 'altitude reply';
    msg.alt = altitude13(bits(b, 20, 13));
    msg.icao = crc(b).toString(16).padStart(6, '0');
  } else if (df === 5 || df === 21) {
    msg.kind = 'identity reply';
    msg.icao = crc(b).toString(16).padStart(6, '0');
  } else if (df === 0 || df === 16) {
    msg.kind = df === 0 ? 'short air-air surveillance' : 'long air-air surveillance';
    msg.alt = altitude13(bits(b, 20, 13));
    msg.icao = crc(b).toString(16).padStart(6, '0');
  } else msg.kind = `DF${df}`;
  return msg;
}

// ── CPR ─────────────────────────────────────────────────────────────────────────────────────
const NZ = 15;
function NL(lat) {
  if (lat === 0) return 59;
  if (Math.abs(lat) === 87) return 2;
  if (Math.abs(lat) > 87) return 1;
  const a = 1 - Math.cos(Math.PI / (2 * NZ)), c = Math.cos((Math.PI * lat) / 180);
  return Math.floor((2 * Math.PI) / Math.acos(1 - a / (c * c)));
}
const mod = (a, b) => a - b * Math.floor(a / b);

// Global decoding of an even and an odd message: { lat, lon } of the newer one, or null.
function cprGlobal(even, odd) {
  const le = even.latCpr / 131072, lo = odd.latCpr / 131072, ge = even.lonCpr / 131072, go = odd.lonCpr / 131072;
  const dLatE = 360 / (4 * NZ), dLatO = 360 / (4 * NZ - 1);
  const j = Math.floor(59 * le - 60 * lo + 0.5);
  let latE = dLatE * (mod(j, 60) + le), latO = dLatO * (mod(j, 59) + lo);
  if (latE >= 270) latE -= 360;
  if (latO >= 270) latO -= 360;
  if (NL(latE) !== NL(latO)) return null;
  const useOdd = (odd.t || 0) > (even.t || 0);
  const lat = useOdd ? latO : latE, nl = NL(lat);
  const m = Math.floor(ge * (nl - 1) - go * nl + 0.5);
  const n = Math.max(useOdd ? nl - 1 : nl, 1), dLon = 360 / n;
  let lon = dLon * (mod(m, n) + (useOdd ? go : ge));
  if (lon >= 180) lon -= 360;
  return { lat, lon };
}
// Local decoding near a reference position (within 180 NM).
function cprLocal(msg, ref) {
  const i = msg.odd ? 1 : 0, latC = msg.latCpr / 131072, lonC = msg.lonCpr / 131072;
  const dLat = 360 / (4 * NZ - i);
  const j = Math.floor(ref.lat / dLat) + Math.floor(mod(ref.lat, dLat) / dLat - latC + 0.5);
  const lat = dLat * (j + latC);
  const dLon = 360 / Math.max(NL(lat) - i, 1);
  const m = Math.floor(ref.lon / dLon) + Math.floor(mod(ref.lon, dLon) / dLon - lonC + 0.5);
  return { lat, lon: dLon * (m + lonC) };
}

// ── Tracking ────────────────────────────────────────────────────────────────────────────────
class Tracker {
  constructor() { this.aircraft = new Map(); }
  // Folds one decoded message (with t in seconds) in; returns the aircraft, or null.
  update(msg, t) {
    if (!msg.icao) return null;
    if (msg.df !== 17 && msg.df !== 18 && msg.df !== 11 && !this.aircraft.has(msg.icao)) return null; // DF4/5/20/21 addresses come from the CRC: only trust known ones
    let a = this.aircraft.get(msg.icao);
    if (!a) { a = { icao: msg.icao, messages: 0, first: t }; this.aircraft.set(msg.icao, a); }
    a.messages++;
    a.last = t;
    if (msg.callsign) a.callsign = msg.callsign;
    if (msg.category) a.category = msg.category;
    if (msg.alt != null) a.alt = msg.alt;
    if (msg.speed != null) a.speed = msg.speed;
    if (msg.track != null) a.track = msg.track;
    if (msg.vr != null) a.vr = msg.vr;
    if (msg.kind === 'position') {
      const rec = { latCpr: msg.latCpr, lonCpr: msg.lonCpr, odd: msg.odd, t };
      if (msg.odd) a.odd = rec; else a.even = rec;
      let pos = null;
      if (a.even && a.odd && Math.abs(a.even.t - a.odd.t) <= 10) pos = cprGlobal(a.even, a.odd);
      else if (a.lat != null && t - (a.posTime || 0) < 60) pos = cprLocal(msg, { lat: a.lat, lon: a.lon });
      if (pos && Math.abs(pos.lat) <= 90 && Math.abs(pos.lon) <= 180) { a.lat = pos.lat; a.lon = pos.lon; a.posTime = t; msg.lat = pos.lat; msg.lon = pos.lon; }
    }
    return a;
  }
  list() { return [...this.aircraft.values()].sort((x, y) => y.last - x.last); }
}

// ── Dissecting ──────────────────────────────────────────────────────────────────────────────
const DF_NAMES = { 0: 'Short air-air surveillance', 4: 'Surveillance, altitude reply', 5: 'Surveillance, identity reply', 11: 'All-call reply', 16: 'Long air-air surveillance', 17: 'Extended squitter', 18: 'Extended squitter (non-transponder)', 20: 'Comm-B, altitude reply', 21: 'Comm-B, identity reply' };
const node = (label, start, end, children) => (children && children.length ? { label, start, end, children } : { label, start, end });
const hexOf = (b) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');

function dissect(bytes, msg = decode(bytes)) {
  const fields = { adsb: true, 'adsb.df': msg.df, 'adsb.kind': msg.kind, 'adsb.raw': hexOf(bytes) };
  if (msg.icao) fields['adsb.icao'] = msg.icao;
  const kids = [node(`Downlink Format: ${msg.df} (${DF_NAMES[msg.df] || 'unknown'})`, 0, 1)];
  if (msg.df === 17 || msg.df === 18) {
    kids.push(node(`Capability: ${msg.ca}`, 0, 1), node(`ICAO address: ${msg.icao}`, 1, 4));
    const me = [node(`Type code: ${msg.tc} (${msg.kind})`, 4, 5)];
    if (msg.callsign != null) { me.push(node(`Callsign: ${msg.callsign}`, 5, 11)); fields['adsb.callsign'] = msg.callsign; }
    if (msg.category) { me.push(node(`Category: ${msg.category}`, 4, 5)); fields['adsb.category'] = msg.category; }
    if (msg.kind === 'position') {
      me.push(node(`Altitude: ${msg.alt != null ? `${msg.alt} ft (${msg.altSource})` : 'not decoded'}`, 5, 7));
      me.push(node(`CPR format: ${msg.odd ? 'odd' : 'even'}`, 6, 7), node(`CPR latitude: ${msg.latCpr}`, 6, 9), node(`CPR longitude: ${msg.lonCpr}`, 8, 11));
      if (msg.lat != null) { me.push(node(`Position: ${msg.lat.toFixed(5)}, ${msg.lon.toFixed(5)}`, 6, 11)); fields['adsb.lat'] = msg.lat; fields['adsb.lon'] = msg.lon; }
    }
    if (msg.kind === 'velocity') {
      if (msg.speed != null) { me.push(node(`Speed: ${Math.round(msg.speed)} kt (${msg.speedType})`, 5, 9)); fields['adsb.speed'] = Math.round(msg.speed); }
      if (msg.track != null) { me.push(node(`Track: ${msg.track.toFixed(2)}°`, 5, 9)); fields['adsb.track'] = Math.round(msg.track * 100) / 100; }
      if (msg.vr != null) { me.push(node(`Vertical rate: ${msg.vr} ft/min`, 8, 10)); fields['adsb.vrate'] = msg.vr; }
    }
    kids.push(node('ME (extended squitter message)', 4, 11, me));
    kids.push(node(`Parity: ${hexOf(bytes.subarray(11, 14))} [correct]`, 11, 14));
  } else {
    if (msg.icao) kids.push(node(`${msg.df === 11 ? 'ICAO address' : 'Address (from parity)'}: ${msg.icao}`, msg.df === 11 ? 1 : bytes.length - 3, msg.df === 11 ? 4 : bytes.length));
    if (msg.alt != null) kids.push(node(`Altitude: ${msg.alt} ft`, 2, 4));
  }
  if (msg.alt != null) fields['adsb.alt'] = msg.alt;
  const tree = [node(`Mode S, ${DF_NAMES[msg.df] || `DF${msg.df}`}`, 0, bytes.length, kids)];
  const parts = [msg.kind];
  if (msg.callsign) parts.push(msg.callsign);
  if (msg.alt != null) parts.push(`${msg.alt} ft`);
  if (msg.lat != null) parts.push(`${msg.lat.toFixed(4)}, ${msg.lon.toFixed(4)}`);
  if (msg.speed != null) parts.push(`${Math.round(msg.speed)} kt`);
  if (msg.track != null && msg.kind === 'velocity') parts.push(`${Math.round(msg.track)}°`);
  if (msg.vr != null) parts.push(`${msg.vr > 0 ? '+' : ''}${msg.vr} ft/min`);
  return { src: msg.icao || '', dst: 'broadcast', info: `DF${msg.df} ${parts.join(', ')}`, tree, fields };
}

// ── Transmitter (tests) ─────────────────────────────────────────────────────────────────────
const fromHex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
// Magnitudes at 2 MS/s for one message: preamble then PPM, with `pad` quiet samples either side.
function modulate(bytes, { amp = 1, pad = 40 } = {}) {
  const nb = bytes.length * 8, m = new Float32Array(pad + 16 + nb * 2 + pad);
  for (const p of [0, 2, 7, 9]) m[pad + p] = amp;
  for (let k = 0; k < nb; k++) { const bit = (bytes[k >> 3] >> (7 - (k & 7))) & 1; m[pad + 16 + 2 * k + (bit ? 0 : 1)] = amp; }
  return m;
}

exports.crc = crc;
exports.bits = bits;
exports.demodulate = demodulate;
exports.decode = decode;
exports.NL = NL;
exports.cprGlobal = cprGlobal;
exports.cprLocal = cprLocal;
exports.Tracker = Tracker;
exports.dissect = dissect;
exports.fromHex = fromHex;
exports.modulate = modulate;
