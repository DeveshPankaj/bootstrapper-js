// ESP Workbench: rows of the packet list, from the decoders or from a capture file.
// A record: { no, time (ms since the epoch), proto, src, dst, len, info, tree, fields, bytes (what
// the hex pane shows and the tree's offsets point into), linktype and data (what a capture file
// keeps), comment }.
// Tests: testing/unit/esp-workbench.test.ts (a capture file read back gives the same rows).

let load = null;
const setDeps = (loader) => { load = loader; };
const M = (name) => { if (!load) throw new Error('records.js: setDeps() first'); return load(name); };

// What a display filter calls each protocol by itself ("wlan", "ais"); the older ones name themselves.
const BARE = { 'Wi-Fi': 'wlan', '802.15.4': 'wpan', BT: 'bt', AIS: 'ais' };
const finish = (r) => {
  r.len = r.bytes.length;
  if (BARE[r.proto]) r.fields[BARE[r.proto]] = true;
  r.fields['frame.len'] = r.len;
  r.fields['frame.protocol'] = r.proto.toLowerCase();
  if (r.src) r.fields['frame.src'] = r.src;
  if (r.dst) r.fields['frame.dst'] = r.dst;
  return r;
};

// A demodulated BLE packet (ble.demodulate).
function fromBle(p, time) {
  const B = M('ble'), P = M('pcap');
  const d = B.dissect(p.frame, { channel: p.channel, crcOk: p.crcOk, rssi: p.rssi });
  d.fields['ble.snr'] = Math.round(p.snr);
  if (Number.isFinite(p.cfo)) d.fields['ble.cfo_khz'] = Math.round(p.cfo / 100) / 10;
  const data = new Uint8Array(10 + p.frame.length);
  data.set(P.blePhdr(p.channel, p.crcOk), 0);
  data.set(p.frame, 10);
  return finish({ time, proto: 'BLE', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes: p.frame, linktype: 256, data, comment: d.info, bad: !p.crcOk });
}

// An advert a board's own Bluetooth controller heard (scanner.js): no channel or I/Q, so it's kept
// as a plain link-layer frame (LINKTYPE_BLUETOOTH_LE_LL), rebuilt with its CRC.
function fromScan(o, time, source) {
  const B = M('ble'), frame = B.build({ type: o.pdu, txAdd: o.random ? 1 : 0, addr: o.address, data: o.data.subarray(0, 249) });
  const d = B.dissect(frame, { crcOk: true, rssi: o.rssi });
  if (source) d.fields['ble.scanner'] = source;
  return finish({ time, proto: 'BLE', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes: frame, linktype: 251, data: frame, comment: source ? `${d.info} (heard by ${source})` : d.info, bad: false });
}

// A Mode S message (adsb.demodulate + decode, with the tracker's position folded in).
function fromAdsb(bytes, msg, time) {
  const d = M('adsb').dissect(bytes, msg);
  return finish({ time, proto: 'ADS-B', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes, linktype: 147, data: bytes, comment: d.info });
}

// A decoded OOK burst (ook.decodeBurst).
function fromOok(dec, freqHz, time) {
  const O = M('ook'), bytes = O.encodeRecord(dec, freqHz), d = O.dissect(dec, freqHz, bytes);
  return finish({ time, proto: 'OOK', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes, linktype: 148, data: bytes, comment: d.info });
}

// A Wi-Fi frame (wifi.demodulateSpan): its header and, for a beacon, the network. `network` goes to
// Devices.
function fromWifi(f, time) {
  const W = M('wifi'), P = M('pcap'), d = W.dissect(f.bytes, { whole: f.whole, channel: f.channel, rate: f.rate, format: f.format, fcs: f.whole ? f.fcsOk : null, snr: f.snr });
  const head = P.radiotap({ mhz: W.channelMhz(f.channel), rate: f.rate, fcs: f.whole }), data = new Uint8Array(head.length + f.bytes.length);
  data.set(head); data.set(f.bytes, head.length);
  const r = finish({ time, proto: 'Wi-Fi', src: d.src, dst: d.dst === 'ff:ff:ff:ff:ff:ff' ? 'broadcast' : d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes: f.bytes, linktype: 127, data, comment: d.info, bad: f.whole && !f.fcsOk });
  if (!f.whole) r.full = head.length + f.length;
  if (d.network) r.network = d.network;
  return r;
}

// A Zigbee or Thread frame (zigbee.demodulate).
function fromZigbee(f, time) {
  const d = M('zigbee').dissect(f.bytes, { whole: f.whole, channel: f.channel, fcs: f.whole ? f.fcsOk : null });
  return finish({ time, proto: '802.15.4', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes: f.bytes, linktype: f.whole ? 195 : 230, data: f.bytes, comment: d.info, bad: f.whole && !f.fcsOk });
}

// A Bluetooth Classic sync word (btclassic.demodulate): 'B' 'T', version 1, the channel (0–78) and
// the address part, highest byte first.
function fromClassic(c, time) {
  const C = M('btclassic'), channel = Math.max(0, Math.min(78, Math.round(c.hz / 1e6) - 2402)), lap = C.lapText(c.lap), looking = c.lap === C.INQUIRY;
  const bytes = Uint8Array.of(0x42, 0x54, 1, channel, c.lap >> 16, (c.lap >> 8) & 255, c.lap & 255), info = looking ? 'A device looking for others (inquiry)' : `Packet of the connection ${lap}`;
  const kids = [{ label: `Channel ${channel} (${2402 + channel} MHz)`, start: 3, end: 4 }, { label: `Lower address part: ${lap}`, start: 4, end: 7 }];
  return finish({ time, proto: 'BT', src: lap, dst: '', info, tree: [{ label: 'Bluetooth Classic sync word', start: 0, end: 7, children: kids }], fields: { 'bt.lap': lap, 'bt.channel': channel }, bytes, linktype: 150, data: bytes, comment: info });
}

// A ship's message (ais.demodulate + decode).
function fromAis(bytes, m, time, freqHz) {
  const d = M('ais').dissect(bytes, m);
  if (freqHz) d.fields['ais.freq_mhz'] = Math.round(freqHz / 1e3) / 1e3;
  return finish({ time, proto: 'AIS', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes, linktype: 149, data: bytes, comment: d.info });
}

// A packet read from a capture file (pcap.read), or null for link types this app can't show.
function fromFile(p) {
  const P = M('pcap');
  if (p.linktype === 256 || p.linktype === 251) {
    const B = M('ble');
    let frame = p.data, channel = null, crcOk = null;
    if (p.linktype === 256) {
      const h = P.readBlePhdr(p.data);
      if (!h) return null;
      channel = h.channel;
      frame = h.dewhitened ? h.frame : (() => { const f = Uint8Array.from(h.frame); f.set(B.whiten(f.subarray(4), channel), 4); return f; })();
    }
    const d = B.dissect(frame, { channel });
    crcOk = d.fields['ble.crc_ok'];
    return finish({ time: p.time, proto: 'BLE', src: d.src, dst: d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes: frame, linktype: p.linktype, data: p.data, comment: p.comment || d.info, bad: !crcOk });
  }
  if (p.linktype === 147 && (p.data.length === 7 || p.data.length === 14)) return fromAdsb(p.data, M('adsb').decode(p.data), p.time);
  if (p.linktype === 148) {
    const r = M('ook').decodeRecord(p.data);
    return r ? fromOok(r.d, r.freq, p.time) : null;
  }
  if (p.linktype === 127 || p.linktype === 105) {
    const W = M('wifi'), h = p.linktype === 127 ? P.readRadiotap(p.data) : { frame: p.data, fcs: W.fcsOk(p.data), mhz: null, rate: null };
    if (!h || h.frame.length < 10) return null;
    const channel = h.mhz == null ? null : h.mhz === 2484 ? 14 : h.mhz < 3000 ? Math.round((h.mhz - 2407) / 5) : Math.round((h.mhz - 5000) / 5), ok = h.fcs ? W.fcsOk(h.frame) : null;
    const cut = /cut short/.test(p.comment || ''), d = W.dissect(h.frame, { whole: h.fcs, channel, rate: h.rate, format: '802.11', fcs: ok });
    // Other programs leave the check sum out: such a frame isn't cut.
    if (!h.fcs && !cut) { d.info = d.info.replace(' (cut short)', ''); delete d.fields['wlan.cut']; d.tree = d.tree.filter((n) => !/snapshot ended/.test(n.label)); }
    const r = finish({ time: p.time, proto: 'Wi-Fi', src: d.src, dst: d.dst === 'ff:ff:ff:ff:ff:ff' ? 'broadcast' : d.dst, info: d.info, tree: d.tree, fields: d.fields, bytes: h.frame, linktype: p.linktype, data: p.data, comment: p.comment || d.info, bad: ok === false });
    if (d.network) r.network = d.network;
    return r;
  }
  if ((p.linktype === 195 || p.linktype === 230) && p.data.length >= 3) {
    const whole = p.linktype === 195, Z = M('zigbee'), n = p.data.length;
    const r = fromZigbee({ bytes: p.data, whole, fcsOk: whole && Z.crc(p.data, n - 2) === (p.data[n - 2] | (p.data[n - 1] << 8)), channel: null }, p.time);
    return r;
  }
  if (p.linktype === 149 && p.data.length >= 5) return fromAis(p.data, undefined, p.time);
  if (p.linktype === 150 && p.data.length === 7 && p.data[0] === 0x42 && p.data[1] === 0x54) return fromClassic({ hz: (2402 + p.data[3]) * 1e6, lap: (p.data[4] << 16) | (p.data[5] << 8) | p.data[6] }, p.time);
  return null;
}

// Records → capture file bytes.
const toFile = (records) => M('pcap').write(records.map((r) => ({ linktype: r.linktype, time: r.time, data: r.data, comment: r.comment, full: r.full })));

exports.setDeps = setDeps;
exports.fromBle = fromBle;
exports.fromScan = fromScan;
exports.fromAdsb = fromAdsb;
exports.fromOok = fromOok;
exports.fromWifi = fromWifi;
exports.fromZigbee = fromZigbee;
exports.fromClassic = fromClassic;
exports.fromAis = fromAis;
exports.fromFile = fromFile;
exports.toFile = toFile;
