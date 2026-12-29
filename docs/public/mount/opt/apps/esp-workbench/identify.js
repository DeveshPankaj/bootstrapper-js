// ESP Workbench: what a sender is, from what it sent. A Bluetooth LE advertisement, a Wi-Fi network
// from a scan, an aircraft or a remote control becomes { kind, address, vendor, type, model, name,
// tracker, readings, facts, stableId }. No React, no DOM; the name tables come in through
// setTables (vendored by scripts/vendor-id-tables.mjs: Bluetooth SIG assigned numbers and the IEEE
// MAC registry), and without them only the few names below are known.
// Formats: Apple Continuity, Find My and the tracker rules follow AirGuard (SEEMOO, TU Darmstadt);
// BTHome v2 (bthome.io), Ruuvi data format 5, Xiaomi MiBeacon, the ATC / pvvx thermometer firmware,
// Govee H5075, Eddystone, iBeacon, Microsoft Swift Pair / CDP, Google Fast Pair and FMDN.
// Tests: testing/unit/esp-workbench.test.ts.

// ── Names ───────────────────────────────────────────────────────────────────────────────────
const FALLBACK = {
  companies: { '004c': 'Apple', '0006': 'Microsoft', '0075': 'Samsung Electronics', '00e0': 'Google', '038f': 'Xiaomi', '0499': 'Ruuvi Innovations', '0087': 'Garmin', '02e5': 'Espressif' },
  members: { feed: 'Tile', feec: 'Tile', fd5a: 'Samsung Electronics', fd69: 'Samsung Electronics', fe33: 'Chipolo', fa25: 'Pebblebee', fe2c: 'Google', feaa: 'Google', fe95: 'Xiaomi', fd6f: 'Apple', fcd2: 'Allterco Robotics' },
  services: { '180f': 'Battery', '180d': 'Heart Rate', '1812': 'Human Interface Device', '181a': 'Environmental Sensing', '1809': 'Health Thermometer', '180a': 'Device Information' },
  appearance: { categories: {}, sub: {} },
};
let BT = FALLBACK, OUI = null;
// tables: { bt: parsed bt.json, oui: the text of oui.txt }.
function setTables({ bt, oui } = {}) {
  if (bt && bt.companies) BT = { companies: { ...FALLBACK.companies, ...bt.companies }, members: { ...FALLBACK.members, ...bt.members }, services: { ...FALLBACK.services, ...bt.services }, appearance: bt.appearance || FALLBACK.appearance };
  if (typeof oui === 'string') {
    const maps = { 6: new Map(), 7: new Map(), 9: new Map() };
    for (const line of oui.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab < 6) continue;
      const p = line.slice(0, tab);
      if (maps[p.length]) maps[p.length].set(p, line.slice(tab + 1));
    }
    OUI = maps;
  }
}
const hex4 = (v) => (v >>> 0).toString(16).padStart(4, '0');
const company = (id) => BT.companies[hex4(id)] || null;
const uuidOwner = (u) => BT.members[hex4(u)] || null;
const serviceName = (u) => BT.services[hex4(u)] || null;
const appearanceName = (v) => {
  const cat = v >> 6, sub = v & 0x3f, a = BT.appearance;
  return (sub && a.sub[`${cat}.${sub}`]) || a.categories[cat] || null;
};

// A MAC address's maker, or why there's none. Locally administered addresses (the second bit of
// the first byte) are made up by the device: phones' private Wi-Fi addresses, BLE random ones.
function macVendor(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (hex.length !== 12) return null;
  if (parseInt(hex.slice(0, 2), 16) & 0x02) return null;
  if (!OUI) return null;
  return OUI[9].get(hex.slice(0, 9)) || OUI[7].get(hex.slice(0, 7)) || OUI[6].get(hex.slice(0, 6)) || null;
}
const isLocalMac = (mac) => { const b = parseInt(String(mac || '').slice(0, 2), 16); return Number.isFinite(b) && !!(b & 0x02); };

// A BLE address's kind, from its two top bits when it's random.
function bleAddressType(addr, random) {
  if (!random) return 'public';
  const top = parseInt(String(addr).slice(0, 2), 16) >> 6;
  return top === 3 ? 'random static' : top === 1 ? 'random private (rotates)' : top === 0 ? 'random private (one-off)' : 'random';
}

// ── Device types ────────────────────────────────────────────────────────────────────────────
// id → [label, Material Symbols icon]. The Devices view filters on these.
const TYPES = {
  phone: ['Phone', 'smartphone'], computer: ['Computer', 'computer'], personal: ['Phone, tablet or computer', 'devices'],
  tablet: ['Tablet', 'tablet_mac'], watch: ['Watch', 'watch'], wearable: ['Wearable', 'monitor_heart'],
  headphones: ['Headphones', 'headphones'], speaker: ['Speaker', 'speaker'], tv: ['TV or streamer', 'tv'],
  tracker: ['Tracker', 'location_searching'], beacon: ['Beacon', 'sensors'], sensor: ['Sensor', 'thermostat'],
  input: ['Keyboard, mouse or controller', 'keyboard'], light: ['Light', 'lightbulb'], home: ['Smart home', 'home_iot_device'],
  appliance: ['Appliance', 'kitchen'], vehicle: ['Vehicle', 'directions_car'], drone: ['Drone', 'flight'],
  devboard: ['Dev board', 'developer_board'], accessory: ['Accessory', 'cable'], ap: ['Wi-Fi network', 'wifi'],
  hotspot: ['Phone hotspot', 'wifi_tethering'], aircraft: ['Aircraft', 'flight'], ship: ['Ship', 'directions_boat'], node: ['Zigbee or Thread device', 'hub'], remote: ['Remote control', 'settings_remote'],
  unknown: ['Unknown', 'bluetooth'],
};
const typeLabel = (t) => (TYPES[t] || TYPES.unknown)[0];
const typeIcon = (t) => (TYPES[t] || TYPES.unknown)[1];
// How sure each guess is, so a later, better one wins (a name beats nothing; a decoded format beats a name).
const SURE = { format: 3, appearance: 2, name: 1, vendor: 0.5 };

// Appearance category → type.
const APPEARANCE_TYPES = {
  1: 'phone', 2: 'computer', 3: 'watch', 5: 'tv', 6: 'remote', 8: 'tracker', 9: 'tracker', 10: 'speaker', 12: 'sensor',
  13: 'wearable', 15: 'input', 17: 'wearable', 18: 'wearable', 20: 'home', 21: 'sensor', 22: 'light', 23: 'appliance',
  24: 'appliance', 25: 'appliance', 26: 'appliance', 27: 'appliance', 28: 'home', 29: 'home', 30: 'home', 31: 'light',
  32: 'home', 33: 'speaker', 34: 'speaker', 35: 'vehicle', 36: 'appliance', 37: 'headphones', 38: 'drone', 39: 'tv',
  40: 'tv', 41: 'headphones', 42: 'input', 49: 'wearable', 50: 'sensor', 52: 'wearable', 81: 'wearable',
};
// Advertised names → type (the first that matches).
const NAME_TYPES = [
  [/airtag|smarttag|smart tag|\btile\b|chipolo|pebblebee|nut ?find/i, 'tracker'],
  [/airpods|buds|earbuds|headphone|headset|beats|\bwh-|\bwf-|\bqc ?\d|jabra|soundcore|sennheiser|\bbose\b|le-bose|pixel buds|\bjbl (live|tune|tour|reflect|endurance)/i, 'headphones'],
  [/speaker|soundlink|homepod|sonos|\becho\b|jbl (flip|charge|go|clip|xtreme|boombox|pulse)|\bboom\b|marshall/i, 'speaker'],
  [/^\[tv\]|\btv\b|bravia|webos|roku|fire ?tv|chromecast|apple tv|android tv|shield/i, 'tv'],
  [/apple watch|galaxy watch|\bwatch\b|forerunner|fenix|venu|instinct|amazfit|gts|gtr/i, 'watch'],
  [/mi (smart )?band|\bband\b|fitbit|charge \d|inspire|whoop|oura|polar|wahoo|\bhrm\b|heart ?rate/i, 'wearable'],
  [/keyboard|mouse|\bmx (master|keys|anywhere)|\bk\d{3}\b|logi|controller|gamepad|dualsense|dualshock|xbox wireless|joy-con|stylus|pencil/i, 'input'],
  [/lywsd|mj_ht|\batc_|thermo|hygro|\bgvh5|govee|inkbird|switchbot meter|ruuvi|\bbthome|shelly ?(blu|ht)|sensor|qingping|cgg1/i, 'sensor'],
  [/elk-bledom|triones|\bled\b|light|bulb|lamp|\bhue\b|nanoleaf|govee h6/i, 'light'],
  [/iphone|galaxy (s|a|z|note)\d*|pixel \d|oneplus|redmi|\bpoco\b|xperia|moto g|nokia|huawei p\d|honor/i, 'phone'],
  [/ipad|galaxy tab|tablet/i, 'tablet'],
  [/macbook|imac|mac mini|thinkpad|surface|laptop|desktop-|\bpc\b/i, 'computer'],
  [/\bespressif|esp32|esp8266|arduino|nrf5\d|\bxiao\b|pico ?w|micro:?bit|adafruit/i, 'devboard'],
  [/tesla|\bcar\b|vw |bmw|audi|toyota|ford|kia|hyundai/i, 'vehicle'],
  [/toothbrush|oral-b|sonicare|scale|kettle|vacuum|roomba|roborock|dishwasher|washer|fridge/i, 'appliance'],
  [/lock|nuki|doorbell|ring |camera|plug|switchbot|tuya|smartthings|hub\b/i, 'home'],
];

// ── Payloads ────────────────────────────────────────────────────────────────────────────────
const le16 = (b, o) => b[o] | (b[o + 1] << 8);
const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const s16le = (b, o) => (le16(b, o) << 16) >> 16;
const s16be = (b, o) => (be16(b, o) << 16) >> 16;
const hexOf = (b, s = 0, e = b.length) => Array.from(b.subarray(s, e), (v) => v.toString(16).padStart(2, '0')).join('');
const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const printable = (b) => { let t = ''; try { t = new TextDecoder('utf-8').decode(b); } catch (_) { t = ''; } return t.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 64); };
const uuid128 = (b, o) => { const h = Array.from(b.subarray(o, o + 16)).reverse().map((v) => v.toString(16).padStart(2, '0')).join(''); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const reading = (label, value, unit = '') => ({ label, value, unit });

// AD structures → { name, flags, tx, appearance, uuids16: [], uuids128: [], service: [[uuid, bytes]], mfr: [[company, bytes]] }.
function parseAd(data) {
  const ad = { name: '', flags: null, tx: null, appearance: null, uuids16: [], uuids128: [], service: [], mfr: [] };
  for (let i = 0; i < data.length;) {
    const len = data[i];
    if (!len || i + 1 + len > data.length) break;
    const t = data[i + 1], s = i + 2, e = i + 1 + len, v = data.subarray(s, e);
    if (t === 0x01 && v.length) ad.flags = v[0];
    else if ((t === 0x08 || t === 0x09) && v.length) { if (t === 0x09 || !ad.name) ad.name = printable(v); }
    else if (t === 0x0a && v.length) ad.tx = (v[0] << 24) >> 24;
    else if (t === 0x19 && v.length >= 2) ad.appearance = le16(v, 0);
    else if (t === 0x02 || t === 0x03 || t === 0x14) for (let k = 0; k + 1 < v.length; k += 2) ad.uuids16.push(le16(v, k));
    else if ((t === 0x06 || t === 0x07) && v.length >= 16) for (let k = 0; k + 15 < v.length; k += 16) ad.uuids128.push(uuid128(v, k));
    else if (t === 0x16 && v.length >= 2) ad.service.push([le16(v, 0), v.subarray(2)]);
    else if (t === 0xff && v.length >= 2) ad.mfr.push([le16(v, 0), v.subarray(2)]);
    i = e;
  }
  return ad;
}

// BTHome v2 objects: id → [label, bytes, factor, unit, signed]. Parsing stops at an unknown id
// (its length isn't known).
const BTHOME = {
  0x00: ['Packet', 1, 1, ''], 0x01: ['Battery', 1, 1, '%'], 0x02: ['Temperature', 2, 0.01, '°C', true], 0x03: ['Humidity', 2, 0.01, '%'],
  0x04: ['Pressure', 3, 0.01, 'hPa'], 0x05: ['Illuminance', 3, 0.01, 'lx'], 0x06: ['Mass', 2, 0.01, 'kg'], 0x08: ['Dew point', 2, 0.01, '°C', true],
  0x09: ['Count', 1, 1, ''], 0x0a: ['Energy', 3, 0.001, 'kWh'], 0x0b: ['Power', 3, 0.01, 'W'], 0x0c: ['Voltage', 2, 0.001, 'V'],
  0x0d: ['PM2.5', 2, 1, 'µg/m³'], 0x0e: ['PM10', 2, 1, 'µg/m³'], 0x0f: ['State', 1, 1, ''], 0x10: ['Power on', 1, 1, ''],
  0x11: ['Opening', 1, 1, ''], 0x12: ['CO₂', 2, 1, 'ppm'], 0x13: ['TVOC', 2, 1, 'µg/m³'], 0x14: ['Moisture', 2, 0.01, '%'],
  0x15: ['Battery low', 1, 1, ''], 0x16: ['Charging', 1, 1, ''], 0x1a: ['Door', 1, 1, ''], 0x21: ['Motion', 1, 1, ''],
  0x2d: ['Window', 1, 1, ''], 0x2e: ['Humidity', 1, 1, '%'], 0x2f: ['Moisture', 1, 1, '%'], 0x3a: ['Button', 1, 1, ''],
  0x45: ['Temperature', 2, 0.1, '°C', true],
};
const BUTTON = ['none', 'press', 'double press', 'triple press', 'long press', 'long double press', 'long triple press'];
function bthome(v) {
  if (!v.length) return null;
  if (v[0] & 1) return { encrypted: true, readings: [] };
  const out = [];
  for (let i = 1; i < v.length && out.length < 16;) {
    const o = BTHOME[v[i]];
    if (!o || i + 1 + o[1] > v.length) break;
    let x = 0;
    for (let k = 0; k < o[1]; k++) x += v[i + 1 + k] * 2 ** (8 * k);
    if (o[4] && x >= 2 ** (8 * o[1] - 1)) x -= 2 ** (8 * o[1]);
    if (o[0] === 'Packet') { /* the packet id: receivers use it to drop repeats */ }
    else if (o[0] === 'Button') out.push(reading('Button', BUTTON[x] || `event ${x}`));
    else if (o[2] === 1 && o[1] === 1 && !o[3] && o[0] !== 'Count') out.push(reading(o[0], x ? 'yes' : 'no'));
    else out.push(reading(o[0], round(x * o[2], 3), o[3]));
    i += 1 + o[1];
  }
  return { encrypted: false, readings: out };
}

// Xiaomi MiBeacon (unencrypted objects only).
function miBeacon(v) {
  if (v.length < 5) return null;
  const fc = le16(v, 0), product = le16(v, 2);
  const out = { product: `0x${hex4(product)}`, encrypted: !!(fc & 0x08), readings: [] };
  if (out.encrypted) return out;
  let i = 5;
  if (fc & 0x10) i += 6;
  if (fc & 0x20) { const cap = v[i]; i += 1 + (cap & 0x20 ? 2 : 0); }
  if (!(fc & 0x40) || i + 3 > v.length) return out;
  const id = le16(v, i), n = v[i + 2], d = i + 3;
  if (d + n > v.length) return out;
  if (id === 0x1004 && n >= 2) out.readings.push(reading('Temperature', round(s16le(v, d) / 10, 1), '°C'));
  else if (id === 0x1006 && n >= 2) out.readings.push(reading('Humidity', round(le16(v, d) / 10, 1), '%'));
  else if (id === 0x100a && n >= 1) out.readings.push(reading('Battery', v[d], '%'));
  else if (id === 0x100d && n >= 4) out.readings.push(reading('Temperature', round(s16le(v, d) / 10, 1), '°C'), reading('Humidity', round(le16(v, d + 2) / 10, 1), '%'));
  else if (id === 0x1007 && n >= 3) out.readings.push(reading('Illuminance', v[d] | (v[d + 1] << 8) | (v[d + 2] << 16), 'lx'));
  else if (id === 0x1008 && n >= 1) out.readings.push(reading('Moisture', v[d], '%'));
  else if (id === 0x1009 && n >= 2) out.readings.push(reading('Conductivity', le16(v, d), 'µS/cm'));
  return out;
}

// Ruuvi data format 5 (RAWv2).
function ruuvi5(v) {
  if (v.length < 24 || v[0] !== 5) return null;
  const power = be16(v, 13);
  return [
    reading('Temperature', round(s16be(v, 1) * 0.005, 2), '°C'), reading('Humidity', round(be16(v, 3) * 0.0025, 2), '%'),
    reading('Pressure', round((be16(v, 5) + 50000) / 100, 2), 'hPa'), reading('Battery', round(((power >> 5) + 1600) / 1000, 3), 'V'),
    reading('Movements', v[15]),
  ];
}

// The ATC (13 bytes, big-endian) and pvvx (15 bytes, little-endian) firmware for Xiaomi
// thermometers, in Environmental Sensing (0x181A) service data.
function atcThermometer(v) {
  if (v.length === 13) return [reading('Temperature', round(s16be(v, 6) / 10, 1), '°C'), reading('Humidity', v[8], '%'), reading('Battery', v[9], '%'), reading('Battery', round(be16(v, 10) / 1000, 3), 'V')];
  if (v.length === 15) return [reading('Temperature', round(s16le(v, 6) / 100, 2), '°C'), reading('Humidity', round(le16(v, 8) / 100, 2), '%'), reading('Battery', round(le16(v, 10) / 1000, 3), 'V'), reading('Battery', v[12], '%')];
  return null;
}

// Govee H5075 family: three bytes holding temperature and humidity, then the battery.
function govee(v) {
  if (v.length < 5 || v[0] !== 0) return null;
  const raw = (v[1] << 16) | (v[2] << 8) | v[3], neg = raw & 0x800000, x = raw & 0x7fffff;
  const temp = Math.floor(x / 1000) / 10;
  return [reading('Temperature', neg ? -temp : temp, '°C'), reading('Humidity', (x % 1000) / 10, '%'), reading('Battery', v[4], '%')];
}

// Eddystone frames (service data 0xFEAA). Frame types 0x40 / 0x41 are Google's Find My Device
// network (FMDN); 0x41 (bit 0) is a tracker away from its owner.
const EDDY_SCHEMES = ['http://www.', 'https://www.', 'http://', 'https://'];
const EDDY_EXPANSIONS = ['.com/', '.org/', '.edu/', '.net/', '.info/', '.biz/', '.gov/', '.com', '.org', '.edu', '.net', '.info', '.biz', '.gov'];
function eddystone(v) {
  if (!v.length) return null;
  const ft = v[0];
  if (ft === 0x00 && v.length >= 18) return { frame: 'UID', id: `${hexOf(v, 2, 12)}:${hexOf(v, 12, 18)}`, facts: [['Eddystone-UID', `namespace ${hexOf(v, 2, 12)}, instance ${hexOf(v, 12, 18)}`]] };
  if (ft === 0x10 && v.length >= 3) {
    let url = EDDY_SCHEMES[v[2]] || '';
    for (let i = 3; i < v.length; i++) url += v[i] < EDDY_EXPANSIONS.length ? EDDY_EXPANSIONS[v[i]] : v[i] > 0x20 && v[i] < 0x7f ? String.fromCharCode(v[i]) : '';
    return { frame: 'URL', id: url, facts: [['Eddystone-URL', url]] };
  }
  if (ft === 0x20 && v.length >= 14) {
    return { frame: 'TLM', facts: [], readings: [reading('Battery', round(be16(v, 2) / 1000, 3), 'V'), reading('Temperature', round(((v[4] << 24) >> 24) + v[5] / 256, 1), '°C'), reading('Uptime', Math.round(((v[10] * 2 ** 24) + (v[11] << 16) + (v[12] << 8) + v[13]) / 10 / 3600), 'h')] };
  }
  if (ft === 0x30) return { frame: 'EID', facts: [['Eddystone-EID', hexOf(v, 2, Math.min(v.length, 10))]] };
  if (ft === 0x40 || ft === 0x41) return { frame: 'FMDN', separated: !!(ft & 1), facts: [] };
  return { frame: `0x${ft.toString(16)}`, facts: [] };
}

// Apple Continuity: type, length, value records after company 0x004C.
const APPLE = { 0x02: 'iBeacon', 0x03: 'AirPrint', 0x05: 'AirDrop', 0x06: 'HomeKit', 0x07: 'Proximity Pairing', 0x08: 'Hey Siri', 0x09: 'AirPlay Target', 0x0a: 'AirPlay Source', 0x0b: 'Magic Switch', 0x0c: 'Handoff', 0x0d: 'Tethering Target', 0x0e: 'Tethering Source', 0x0f: 'Nearby Action', 0x10: 'Nearby Info', 0x12: 'Find My' };
const FINDMY_KIND = ['Apple device', 'AirTag', 'Find My accessory', 'AirPods'];
const BATTERY = ['full', 'medium', 'low', 'very low'];

// ── Bluetooth LE ────────────────────────────────────────────────────────────────────────────
// adv: { address ('aa:bb:…', as displayed), random (TxAdd), data (the AD bytes), pdu (LL PDU type) }.
function ble(adv) {
  const ad = parseAd(adv.data || new Uint8Array(0));
  const r = {
    kind: 'ble', address: String(adv.address || '').toLowerCase(), addressType: bleAddressType(adv.address, adv.random),
    name: ad.name, vendor: null, vendorFrom: '', type: 'unknown', sure: 0, model: '', tracker: null, readings: [], facts: [], stableId: null,
    connectable: adv.pdu === 0 || adv.pdu === 1, power1m: ad.tx != null ? ad.tx - 41 : null,
  };
  const guess = (type, how, model) => { if (SURE[how] > r.sure) { r.type = type; r.sure = SURE[how]; } if (model && !r.model) r.model = model; };
  const vendor = (name, from) => { if (name && !r.vendor) { r.vendor = name; r.vendorFrom = from; } };
  const fact = (k, v) => r.facts.push([k, v]);

  // Manufacturer data.
  for (const [cid, v] of ad.mfr) {
    const cname = company(cid);
    if (cid === 0x004c) {
      const kinds = [];
      for (let i = 0; i + 2 <= v.length && kinds.length < 6;) {
        const t = v[i], l = v[i + 1], val = v.subarray(i + 2, Math.min(v.length, i + 2 + l));
        kinds.push(APPLE[t] || `type 0x${t.toString(16)}`);
        if (t === 0x02 && l === 0x15 && val.length >= 21) {
          const uuid = uuid128(Uint8Array.from(val.subarray(0, 16)).reverse(), 0), major = be16(val, 16), minor = be16(val, 18), tx = (val[20] << 24) >> 24;
          guess('beacon', 'format', 'iBeacon');
          fact('iBeacon', `${uuid}, major ${major}, minor ${minor}, ${tx} dBm at 1 m`);
          r.stableId = `ibeacon:${uuid}:${major}:${minor}`;
          if (tx < 0) r.power1m = tx;
        } else if (t === 0x12 && val.length >= 1) {
          // Status byte: bits 4–5 the kind (AirGuard's classifier), bits 6–7 the battery. A long
          // payload (0x19) means offline finding: away from its owner.
          const kind = (val[0] & 0x30) >> 4, separated = l === 0x19;
          r.tracker = { network: 'Apple Find My', kind: FINDMY_KIND[kind], separated, battery: BATTERY[(val[0] >> 6) & 3] };
          if (kind === 1 || kind === 2) guess('tracker', 'format', FINDMY_KIND[kind]);
          else if (kind === 3) guess('headphones', 'format', 'AirPods');
          else guess('personal', 'format', 'Apple device');
          vendor(kind === 2 ? null : 'Apple', 'Find My');
          if (separated && val.length >= 23) r.stableId = `findmy:${hexOf(val, 1, 23)}`;
        } else if (t === 0x07) { guess('headphones', 'format', 'AirPods or Beats'); vendor('Apple', 'company id'); }
        else if (t === 0x09) { guess('tv', 'format', 'AirPlay receiver (Apple TV, HomePod)'); vendor('Apple', 'company id'); }
        else if (t === 0x0b) { guess('watch', 'format', 'Apple Watch'); vendor('Apple', 'company id'); }
        else if (t === 0x06) { guess('home', 'format', 'HomeKit accessory'); }
        else if (t === 0x10 || t === 0x0c || t === 0x0f || t === 0x05 || t === 0x0d || t === 0x0e || t === 0x08) { guess('personal', 'format', 'iPhone, iPad, Mac or Watch'); vendor('Apple', 'company id'); }
        i += 2 + l;
      }
      fact('Apple', kinds.join(', '));
      continue;
    }
    if (cid === 0x0006 && v.length >= 1) {
      if (v[0] === 0x03) { guess('accessory', 'format', 'Swift Pair accessory'); fact('Microsoft', 'Swift Pair'); }
      else if (v[0] === 0x01) { guess('computer', 'format', 'Windows device'); vendor('Microsoft', 'company id'); fact('Microsoft', 'Connected Devices Platform'); }
      continue;
    }
    if (cid === 0x0499) {
      const rd = ruuvi5(v);
      if (rd) { guess('sensor', 'format', 'RuuviTag'); r.readings.push(...rd); vendor('Ruuvi', 'company id'); if (v.length >= 24) r.stableId = `ruuvi:${hexOf(v, 18, 24)}`; continue; }
    }
    if (cid === 0xec88 && /^gvh5|govee/i.test(ad.name || 'gvh5')) {
      const rd = govee(v);
      if (rd) { guess('sensor', 'format', 'Govee thermometer'); r.readings.push(...rd); vendor('Govee', 'payload'); continue; }
    }
    if (cname) { vendor(cname, 'company id'); fact('Manufacturer data', `${cname} (0x${hex4(cid)}), ${v.length} bytes`); }
    else fact('Manufacturer data', `company 0x${hex4(cid)}, ${v.length} bytes`);
  }

  // Service data.
  for (const [u, v] of ad.service) {
    const owner = uuidOwner(u);
    if (u === 0xfeaa) {
      const e = eddystone(v);
      if (e && e.frame === 'FMDN') {
        r.tracker = { network: 'Google Find My Device', kind: ad.flags === 0x02 ? 'phone' : ad.flags === 0x06 ? 'tag' : 'device', separated: e.separated };
        if (ad.flags === 0x02) guess('phone', 'format', 'Android phone (Find My Device)'); else guess('tracker', 'format', 'Find My Device tracker');
      } else if (e) {
        guess('beacon', 'format', `Eddystone-${e.frame}`);
        r.facts.push(...e.facts);
        if (e.readings) r.readings.push(...e.readings);
        if (e.id) r.stableId = `eddystone:${e.id}`;
      }
      continue;
    }
    if (u === 0xfcd2) {
      const bt = bthome(v);
      guess('sensor', 'format', bt && bt.encrypted ? 'BTHome sensor (encrypted)' : 'BTHome sensor');
      if (bt) r.readings.push(...bt.readings);
      continue;
    }
    if (u === 0xfe95) {
      const mi = miBeacon(v), climate = !!mi && mi.readings.some((x) => x.label === 'Temperature' || x.label === 'Humidity' || x.label === 'Moisture');
      guess(climate ? 'sensor' : 'home', 'format', 'Xiaomi (MiBeacon)');
      vendor('Xiaomi', 'service data');
      if (mi) { fact('MiBeacon', `product ${mi.product}${mi.encrypted ? ', encrypted' : ''}`); r.readings.push(...mi.readings); }
      continue;
    }
    if (u === 0x181a) {
      const rd = atcThermometer(v);
      if (rd) { guess('sensor', 'format', 'Thermometer (ATC firmware)'); r.readings.push(...rd); continue; }
    }
    if (u === 0xfe2c) { guess('headphones', 'format', 'Google Fast Pair accessory'); if (v.length === 3) fact('Fast Pair model', hexOf(v)); continue; }
    if (u === 0xfd6f) { guess('phone', 'format', 'Phone (Exposure Notification)'); continue; }
    if (u === 0xfffa) { guess('drone', 'format', 'Drone (Remote ID)'); continue; }
    if (u === 0xfd5a) { r.tracker = { network: 'Samsung SmartThings Find', kind: 'SmartTag', separated: null }; guess('tracker', 'format', 'Samsung SmartTag'); vendor('Samsung', 'service uuid'); continue; }
    if (u === 0xfd69) { guess('phone', 'format', 'Samsung Galaxy (Find My Mobile)'); vendor('Samsung', 'service uuid'); continue; }
    if (u === 0xfe33) { r.tracker = { network: 'Chipolo', kind: 'Chipolo', separated: v.length >= 2 ? !!(v[1] & 1) : null }; guess('tracker', 'format', 'Chipolo'); vendor('Chipolo', 'service uuid'); continue; }
    if (u === 0xfeed || u === 0xfeec) { r.tracker = { network: 'Tile', kind: 'Tile', separated: null }; guess('tracker', 'format', 'Tile'); vendor('Tile', 'service uuid'); continue; }
    if (owner) vendor(owner, 'service uuid');
    fact('Service data', `${serviceName(u) || owner || `0x${hex4(u)}`} (0x${hex4(u)}), ${v.length} bytes`);
  }

  // Advertised services.
  for (const u of ad.uuids16) {
    if (u === 0xfeed || u === 0xfeec) { if (!r.tracker) r.tracker = { network: 'Tile', kind: 'Tile', separated: null }; guess('tracker', 'format', 'Tile'); vendor('Tile', 'service uuid'); }
    else if (u === 0xfd5a) { if (!r.tracker) r.tracker = { network: 'Samsung SmartThings Find', kind: 'SmartTag', separated: null }; guess('tracker', 'format', 'Samsung SmartTag'); vendor('Samsung', 'service uuid'); }
    else if (u === 0xfe33) { if (!r.tracker) r.tracker = { network: 'Chipolo', kind: 'Chipolo', separated: null }; guess('tracker', 'format', 'Chipolo'); vendor('Chipolo', 'service uuid'); }
    else if (u === 0xfa25) { if (!r.tracker) r.tracker = { network: 'Pebblebee', kind: 'Pebblebee', separated: null }; guess('tracker', 'format', 'Pebblebee'); vendor('Pebblebee', 'service uuid'); }
    else if (u === 0xfd69) { guess('phone', 'format', 'Samsung Galaxy (Find My Mobile)'); vendor('Samsung', 'service uuid'); }
    else if (u === 0x1812) guess('input', 'appearance');
    else if (u === 0x180d) guess('wearable', 'appearance');
    else if (u === 0x181a) guess('sensor', 'appearance');
    else if (uuidOwner(u)) vendor(uuidOwner(u), 'service uuid');
  }
  if (ad.uuids16.length) fact('Services', ad.uuids16.map((u) => serviceName(u) || uuidOwner(u) || `0x${hex4(u)}`).join(', '));
  if (ad.uuids128.length) fact('Services (128-bit)', ad.uuids128.slice(0, 3).join(', '));

  if (ad.appearance != null) {
    const nm = appearanceName(ad.appearance), cat = ad.appearance >> 6;
    if (nm) fact('Appearance', nm);
    if (APPEARANCE_TYPES[cat]) guess(cat === 2 && (ad.appearance & 0x3f) === 7 ? 'tablet' : APPEARANCE_TYPES[cat], 'appearance');
  }
  if (r.name) { const hit = NAME_TYPES.find(([re]) => re.test(r.name)); if (hit) guess(hit[1], 'name'); }
  if (!adv.random) vendor(macVendor(r.address), 'MAC address');
  if (ad.tx != null) fact('Tx power', `${ad.tx} dBm`);
  fact('Address', `${r.address} (${r.addressType})`);
  if (r.type === 'unknown' && r.vendor && /^(espressif|nordic|telink|silicon labs|dialog)/i.test(r.vendor) && !ad.mfr.length) guess('devboard', 'vendor');
  return r;
}

// ── Wi-Fi ───────────────────────────────────────────────────────────────────────────────────
const SECURITY = ['open', 'WEP', 'WPA', 'WPA2', 'WPA/WPA2', 'WPA2-Enterprise', 'WPA3', 'WPA2/WPA3', 'WAPI', 'OWE'];
// A network from a scan: { ssid, bssid, channel, rssi, security, hidden }.
function wifi(n) {
  const ssid = n.ssid || '', bssid = String(n.bssid || '').toLowerCase(), local = isLocalMac(bssid);
  const r = {
    kind: 'wifi', address: bssid, addressType: local ? 'random (locally administered)' : 'public', name: ssid || '(hidden network)',
    vendor: macVendor(bssid), vendorFrom: 'MAC address', type: 'ap', sure: 1, model: 'Access point', tracker: null, readings: [],
    facts: [], stableId: `wifi:${bssid}`, channel: n.channel, security: typeof n.security === 'string' ? n.security : SECURITY[n.security] || (n.security != null ? `type ${n.security}` : ''), // a radio reads the words, a scanning board gives numbers
  };
  if (/iphone|ipad|galaxy|androidap|android_|redmi|oneplus|pixel|xiaomi|huawei|oppo|vivo|realme|'s phone|mobile hotspot/i.test(ssid)) { r.type = 'hotspot'; r.model = 'Phone or tablet hotspot'; }
  else if (/^direct-/i.test(ssid)) { r.model = 'Wi-Fi Direct (printer, TV, camera)'; r.type = /tv|bravia|samsung|lg/i.test(ssid) ? 'tv' : 'ap'; }
  else if (/^(esp[_-]|espressif|esp32|esp8266|tasmota|shelly|wled|sonoff|tuya|smartlife)/i.test(ssid)) { r.type = 'home'; r.model = 'Smart-home device in setup mode'; }
  else if (/^(\[?tv\]?|.*bravia|.*roku|.*chromecast|.*firetv)/i.test(ssid)) { r.type = 'tv'; r.model = 'TV or streamer'; }
  else if (/^(hp-|epson|canon|brother|xerox)/i.test(ssid)) r.model = 'Printer';
  if (local && r.type === 'ap') r.model = 'Access point (private address: a mesh node or a phone)';
  r.facts.push(['BSSID', `${bssid}${r.vendor ? ` (${r.vendor})` : local ? ' (locally administered)' : ''}`]);
  if (n.channel != null) r.facts.push(['Channel', `${n.channel} (${n.channel <= 14 ? (n.channel === 14 ? 2484 : 2407 + 5 * n.channel) : 5000 + 5 * n.channel} MHz)`]);
  if (r.security) r.facts.push(['Security', r.security]);
  if (n.hidden) r.facts.push(['Hidden', 'the network doesn’t broadcast its name']);
  return r;
}

// ── From decoded records (Packets) ──────────────────────────────────────────────────────────
// A BLE record's link-layer frame (AA + PDU + CRC) → ble(); ADS-B and OOK records by their fields.
// An advertising frame (AA + PDU + CRC) → ble()'s input, or null for PDUs that aren't adverts.
function bleFromFrame(b) {
  if (!b || b.length < 4 + 2 + 6 + 3) return null;
  const type = b[4] & 0x0f, len = Math.min(b[5], b.length - 9);
  if ((type !== 0 && type !== 2 && type !== 4 && type !== 6) || len < 6) return null;
  const address = Array.from(b.subarray(6, 12)).reverse().map((v) => v.toString(16).padStart(2, '0')).join(':');
  return { kind: 'ble', address, random: !!(b[4] & 0x40), pdu: type, data: Uint8Array.from(b.subarray(12, 6 + len)) };
}
function fromRecord(rec) {
  const f = rec.fields || {};
  if (rec.proto === 'BLE') {
    const raw = rec.bad ? null : bleFromFrame(rec.bytes);
    return raw ? ble(raw) : null;
  }
  if (rec.proto === 'ADS-B' && f['adsb.icao']) {
    const icao = String(f['adsb.icao']).toLowerCase(), r = { kind: 'adsb', address: icao, addressType: 'ICAO 24-bit', name: f['adsb.callsign'] || '', vendor: null, vendorFrom: '', type: 'aircraft', sure: 3, model: 'Aircraft (ADS-B)', tracker: null, readings: [], facts: [['ICAO address', icao]], stableId: `adsb:${icao}` };
    if (f['adsb.category']) r.facts.push(['Category', String(f['adsb.category'])]);
    if (f['adsb.alt'] != null) r.readings.push(reading('Altitude', f['adsb.alt'], 'ft'));
    if (f['adsb.speed'] != null) r.readings.push(reading('Speed', f['adsb.speed'], 'kt'));
    if (f['adsb.track'] != null) r.readings.push(reading('Track', f['adsb.track'], '°'));
    if (f['adsb.lat'] != null && f['adsb.lon'] != null) r.readings.push(reading('Position', `${round(f['adsb.lat'], 4)}, ${round(f['adsb.lon'], 4)}`));
    return r;
  }
  // What a radio read: a Wi-Fi network's beacon, a ship.
  if (rec.network) return wifi(rec.network);
  if (rec.proto === 'AIS' && f['ais.mmsi']) {
    const mmsi = String(f['ais.mmsi']), r = { kind: 'ais', address: mmsi, addressType: 'MMSI', name: f['ais.name'] || '', vendor: null, vendorFrom: '', type: 'ship', sure: 3, model: f['ais.ship'] ? `Ship (${f['ais.ship']})` : f['ais.type'] === 4 ? 'Coast station (AIS)' : f['ais.type'] === 21 ? 'Aid to navigation (AIS)' : 'Ship (AIS)', tracker: null, readings: [], facts: [['Number (MMSI)', mmsi]], stableId: `ais:${mmsi}` };
    if (f['ais.callsign']) r.facts.push(['Call sign', f['ais.callsign']]);
    if (f['ais.destination']) r.facts.push(['Going to', f['ais.destination']]);
    if (f['ais.status']) r.facts.push(['Status', f['ais.status']]);
    if (f['ais.speed'] != null) r.readings.push(reading('Speed', f['ais.speed'], 'kt'));
    if (f['ais.course'] != null) r.readings.push(reading('Course', f['ais.course'], '°'));
    if (f['ais.lat'] != null) r.readings.push(reading('Position', `${round(f['ais.lat'], 4)}, ${round(f['ais.lon'], 4)}`));
    return r;
  }
  if (rec.proto === '802.15.4' && rec.src && !rec.bad) return { kind: 'wpan', address: rec.src, addressType: 'network address', name: '', vendor: null, vendorFrom: '', type: 'node', sure: 2, model: f['wpan.network'] ? `${f['wpan.network']} device` : 'Zigbee or Thread device', tracker: null, readings: [], facts: f['wpan.pan'] ? [['Network (PAN)', String(f['wpan.pan'])]] : [], stableId: `wpan:${f['wpan.pan'] || ''}:${rec.src}` };
  if (rec.proto === 'OOK' && f['ook.sensor'] != null) {
    const id = f['ook.sensor'], r = { kind: 'ook', address: `id ${id}`, addressType: 'sensor id', name: '', vendor: null, vendorFrom: '', type: 'sensor', sure: 3, model: `Weather sensor, channel ${f['ook.channel']}`, tracker: null, readings: [reading('Temperature', f['ook.celsius'], '°C')], facts: [['Format', 'Nexus and its many relabelled kin']], stableId: `ook:nexus:${id}:${f['ook.channel']}` };
    if (f['ook.humidity'] != null) r.readings.push(reading('Humidity', f['ook.humidity'], '%'));
    if (f['ook.freq_mhz']) r.facts.push(['Frequency', `${f['ook.freq_mhz']} MHz`]);
    return r;
  }
  if (rec.proto === 'OOK') {
    // An EV1527 remote is its 20-bit address (the key is the button); anything else, its bits.
    const ev = f['ook.ev1527.address'], code = ev ? `ev1527:${ev}` : f['ook.data'] ? `${f['ook.scheme'] || 'ook'}:${f['ook.bits']}:${f['ook.data']}` : null;
    if (!code) return null;
    const r = { kind: 'ook', address: ev ? `0x${ev}` : String(f['ook.data']), addressType: ev ? 'EV1527 address' : 'code', name: '', vendor: null, vendorFrom: '', type: 'remote', sure: 3, model: ev ? 'EV1527 remote (doorbell, alarm sensor, socket)' : `On-off keyed transmitter (${f['ook.scheme'] || 'unknown'}, ${f['ook.bits']} bits)`, tracker: null, readings: [], facts: [], stableId: `ook:${code}` };
    if (ev) r.readings.push(reading('Button', `0x${f['ook.ev1527.key']}`));
    if (f['ook.freq_mhz']) r.facts.push(['Frequency', `${f['ook.freq_mhz']} MHz`]);
    r.facts.push(['Pulses', `${f['ook.short_us']} µs short${f['ook.long_us'] ? `, ${f['ook.long_us']} µs long` : ''}`]);
    return r;
  }
  return null;
}

exports.setTables = setTables;
exports.macVendor = macVendor;
exports.isLocalMac = isLocalMac;
exports.bleAddressType = bleAddressType;
exports.parseAd = parseAd;
exports.ble = ble;
exports.wifi = wifi;
exports.fromRecord = fromRecord;
exports.bleFromFrame = bleFromFrame;
exports.bthome = bthome;
exports.miBeacon = miBeacon;
exports.ruuvi5 = ruuvi5;
exports.govee = govee;
exports.eddystone = eddystone;
exports.company = company;
exports.uuidOwner = uuidOwner;
exports.appearanceName = appearanceName;
exports.TYPES = TYPES;
exports.typeLabel = typeLabel;
exports.typeIcon = typeIcon;
exports.SECURITY = SECURITY;
