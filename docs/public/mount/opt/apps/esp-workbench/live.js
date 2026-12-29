// ESP Workbench › Radio: what the running radio hears, block by block.
//   feed({ iq, fs, hz, time, gap }) → [{ rec, heard }]: a row for Packets (records.js) and, when the
//   sender is known, its line in the Heard list: { key, kind, id, name, detail, rssi }.
//   decoderFor({ fs, hz }) says in words what is tried there.
//   - 2.4 and 5 GHz, 4 MS/s and more: Wi-Fi, Bluetooth, Zigbee (analyse.readSnapshot), one
//     millisecond of each block. Bursts end well inside that, and more would take too long.
//   - 1090 MHz at 2 MS/s: aircraft. 162 MHz: ships. Elsewhere below 1 GHz: on-off keyed remotes and
//     sensors, in half-second windows that overlap; repeats are merged.
// Tests: testing/unit/esp-radio.test.ts.

let load = null;
const setDeps = (loader) => { load = loader; };
const isPlanes = (hz) => Math.abs(hz - 1090e6) < 1e6;
const seaChannels = ({ fs, hz }) => (fs >= 200e3 ? Object.entries(load('ais').CHANNELS).filter(([, f]) => Math.abs(f - hz) < fs * 0.45 - 12e3) : []);
const freqText = (hz) => `${(hz / 1e6).toFixed(3).replace(/\.?0+$/, '')} MHz`;

function decoderFor({ fs, hz }) {
  if (hz > 2.3e9) {
    if (fs < 4e6) return 'None at this rate';
    if (hz > 3e9) return fs >= 20e6 ? 'Wi-Fi' : 'None at this rate';
    return `${fs >= 11e6 ? 'Wi-Fi, ' : ''}Bluetooth and Zigbee`;
  }
  if (isPlanes(hz)) return Math.abs(fs - 2e6) < 2e3 ? 'ADS-B (Mode S)' : 'ADS-B needs 2 MS/s';
  if (seaChannels({ fs, hz }).length) return 'Ships (AIS)';
  return hz < 1e9 ? 'On-off keyed remotes and sensors' : 'None at this frequency';
}

class Live {
  constructor() { this.reset(); }
  reset() { this.tracker = null; this.ook = { chunks: [], n: 0, seen: new Map() }; this.sea = null; }

  feed(b) {
    if (b.hz > 2.3e9) return b.fs >= 4e6 ? this.snapshot(b) : [];
    if (b.gap) { this.ook.chunks = []; this.ook.n = 0; this.sea = null; }
    if (isPlanes(b.hz)) return Math.abs(b.fs - 2e6) < 2e3 ? this.planes(b) : [];
    if (seaChannels(b).length) return this.ships(b);
    return b.hz < 1e9 && b.fs >= 60e3 ? this.remotes(b) : [];
  }

  snapshot({ iq, fs, hz, time }) {
    const R = load('records'), n = 2 * Math.round(fs * 1.05e-3), s = load('analyse').readSnapshot(iq.length > n ? iq.subarray(0, n) : iq, fs, hz), out = [], at = (k) => time + (k / fs) * 1000;
    for (const p of s.ble) {
      const rec = R.fromBle(p, time + p.time * 1000);
      out.push({ rec, heard: p.crcOk && rec.src ? { key: `ble:${rec.src}`, kind: 'ble', id: rec.src, name: rec.fields['ble.name'] || rec.fields['ble.company'] || '', rssi: Math.round(p.rssi), detail: rec.fields['ble.pdu_type'] || '' } : null });
    }
    for (const f of s.wifi) {
      // A wrong sum means noise, or two at once. A frame cut short can't be checked: only a strong one counts.
      if (f.bytes.length < 10 || (f.bytes[0] & 3) || (f.whole ? !f.fcsOk : !(f.snr > 10))) continue;
      const rec = R.fromWifi(f, at(f.at)), net = rec.network;
      out.push({ rec, heard: net ? { key: `wifi:${net.bssid}`, kind: 'wifi', id: net.bssid, name: net.hidden ? 'Hidden network' : net.ssid, detail: `channel ${net.channel}, ${net.security}` } : f.fcsOk && rec.src ? { key: `wifi:${rec.src}`, kind: 'wifi', id: rec.src, name: '', detail: rec.info } : null });
    }
    for (const f of s.zigbee) {
      if (f.whole && !f.fcsOk) continue;
      const rec = R.fromZigbee(f, at(f.at));
      out.push({ rec, heard: rec.src ? { key: `wpan:${rec.fields['wpan.pan']}:${rec.src}`, kind: 'wpan', id: rec.src, name: rec.fields['wpan.network'] || '', detail: `channel ${f.channel}, network ${rec.fields['wpan.pan'] || '?'}` } : null });
    }
    for (const c of s.classic) {
      const rec = R.fromClassic(c, at(c.at));
      out.push({ rec, heard: { key: `bt:${rec.src}`, kind: 'bt', id: rec.src, name: c.lap === load('btclassic').INQUIRY ? 'A device looking for others' : 'Bluetooth connection', detail: `channel ${rec.fields['bt.channel']}` } });
    }
    return out;
  }

  planes({ iq, time }) {
    const A = load('adsb'), R = load('records');
    if (!this.tracker) this.tracker = new A.Tracker();
    const t = this.tracker;
    return A.demodulate(load('dsp').magnitude(iq), { known: (icao) => t.aircraft.has(icao) }).map((f) => {
      const msg = A.decode(f.bytes), a = t.update(msg, time / 1000);
      return { rec: R.fromAdsb(f.bytes, msg, time + f.sample / 2000), heard: a ? { key: `adsb:${a.icao}`, kind: 'adsb', id: a.icao, name: a.callsign || '', detail: [a.alt != null ? `${a.alt} ft` : '', a.speed != null ? `${Math.round(a.speed)} kt` : '', a.lat != null ? `${a.lat.toFixed(3)}, ${a.lon.toFixed(3)}` : ''].filter(Boolean).join(' · ') } : null };
    });
  }

  ships(b) {
    const { Mixer, Fir, lowpassTaps } = load('demod'), A = load('ais'), out = [];
    if (!this.sea || this.sea.fs !== b.fs || this.sea.hz !== b.hz) {
      const k = Math.max(1, Math.floor(b.fs / 48e3)), fs = b.fs / k;
      this.sea = { fs: b.fs, hz: b.hz, rate: fs, seen: new Map(), channels: seaChannels(b).map(([, f]) => ({ f, mix: new Mixer(f - b.hz, b.fs), fir: new Fir(lowpassTaps(b.fs, 8e3, Math.min(fs - 9e3, 36e3), 50), k, 2), held: new Float32Array(0) })) };
    }
    const { rate, seen } = this.sea;
    for (const c of this.sea.channels) {
      const x = c.fir.push(c.mix.push(b.iq)), all = new Float32Array(c.held.length + x.length);
      all.set(c.held); all.set(x, c.held.length); c.held = all;
      if (all.length < rate) continue; // half a second of pairs
      c.held = all.slice(all.length - 2 * Math.round(rate * 0.15)); // as long as a message may last
      for (const f of A.demodulate(all, rate)) {
        const key = `${c.f} ${f.bytes}`;
        if (b.time - (seen.get(key) || -1e9) < 2000) continue;
        seen.set(key, b.time); if (seen.size > 500) seen.delete(seen.keys().next().value);
        const m = A.decode(f.bytes), rec = load('records').fromAis(f.bytes, m, b.time, c.f);
        out.push({ rec, heard: { key: `ais:${m.mmsi}`, kind: 'ais', id: m.mmsi, name: m.name || '', detail: [m.speed != null ? `${m.speed} kt` : '', m.lat != null ? `${m.lat.toFixed(3)}, ${m.lon.toFixed(3)}` : '', m.ship].filter(Boolean).join(' · ') } });
      }
    }
    return out;
  }

  remotes({ iq, fs, hz, time }) {
    const O = load('ook'), st = this.ook, out = [];
    st.chunks.push(load('dsp').magnitude(iq)); st.n += iq.length >> 1;
    if (st.n < fs * 0.5) return out;
    const all = new Float32Array(st.n);
    let k = 0;
    for (const c of st.chunks) { all.set(c, k); k += c.length; }
    const keep = Math.round(fs * 0.2);
    st.chunks = [all.slice(all.length - keep)]; st.n = Math.min(keep, all.length);
    for (const [key, t] of st.seen) if (Math.abs(time - t) > 1500) st.seen.delete(key);
    const list = O.bursts(O.pulses(all, fs).pulses);
    for (const u of list) {
      const d = O.decodeBurst(u);
      // Still being sent, and read once so far: the next window has its repeats too, which make it sure.
      if (u === list[list.length - 1] && u[u.length - 1].low < 20000 && d.rows.length && d.rows[0].count < 2) continue;
      // Short codes count only when they come again, as a remote's do: a few pulses are easily noise.
      if (!d.bits || d.bits.length < 8 || d.short < 60 || (d.bits.length < 20 && d.rows[0].count < 2) || st.seen.has(d.bits)) continue;
      st.seen.set(d.bits, time);
      const rec = load('records').fromOok(d, hz, time), id = O.bitsToHex(d.bits);
      out.push({ rec, heard: d.sensor ? { key: `ook:s${d.sensor.id}:${d.sensor.channel}`, kind: 'ook', id: `id ${d.sensor.id}`, name: `Weather sensor, channel ${d.sensor.channel}`, detail: `${d.sensor.celsius.toFixed(1)} °C${d.sensor.humidity == null ? '' : `, ${d.sensor.humidity} %`}` } : { key: `ook:${d.bits}`, kind: 'ook', id, name: d.ev1527 ? `EV1527 key ${d.ev1527.key}` : `${d.scheme}, ${d.bits.length} bits`, detail: freqText(hz) } });
    }
    return out;
  }
}

exports.setDeps = setDeps;
exports.decoderFor = decoderFor;
exports.Live = Live;
