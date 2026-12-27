// ESP Workbench: rows of the packet list, from the decoders or from a capture file.
// A record: { no, time (ms since the epoch), proto, src, dst, len, info, tree, fields, bytes (what
// the hex pane shows and the tree's offsets point into), linktype and data (what a capture file
// keeps), comment }.
// Tests: testing/unit/esp-workbench.test.ts (a capture file read back gives the same rows).

let load = null;
const setDeps = (loader) => { load = loader; };
const M = (name) => { if (!load) throw new Error('records.js: setDeps() first'); return load(name); };

const finish = (r) => {
  r.len = r.bytes.length;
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
  return null;
}

// Records → capture file bytes.
const toFile = (records) => M('pcap').write(records.map((r) => ({ linktype: r.linktype, time: r.time, data: r.data, comment: r.comment })));

exports.setDeps = setDeps;
exports.fromBle = fromBle;
exports.fromScan = fromScan;
exports.fromAdsb = fromAdsb;
exports.fromOok = fromOok;
exports.fromFile = fromFile;
exports.toFile = toFile;
