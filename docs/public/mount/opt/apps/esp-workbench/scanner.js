// ESP Workbench: a board running MicroPython as a scanner. The board's own radio listens (its
// Bluetooth controller hears every advert on the three advertising channels, unlike a 1 ms SDR
// snapshot), and the script prints one line per sighting:
//   S <version>                                          started
//   B <addr_type> <addr hex> <adv_type> <rssi> <data hex | ->   a Bluetooth LE advert or scan response
//   W <ssid hex | -> <bssid hex> <channel> <rssi> <security> <hidden>   a Wi-Fi network
//   X <what> <message>                                   something it can't do (no Bluetooth, …)
//   E                                                    stopped (Ctrl-C)
// The same advert from the same sender is printed again only when its data changes or `gap` ms
// have passed, so a busy room stays within what 115200 baud carries. Bluetooth and Wi-Fi are left
// as they were found (turned off again if the script turned them on).
// No React, no DOM. Tests: testing/unit/esp-workbench.test.ts; the fake board
// (testing/scripts/lib/fake-esp-devices.js) knows the script by its first line.

const VERSION = 1;
const MARKER = '# ESP Workbench scanner';
const DEFAULTS = { ble: true, active: true, wifi: true, wifiEvery: 15, gap: 1000, interval: 100, window: 90 };

// The script for opts (numbers are clamped; nothing from outside goes into the text otherwise).
function script(opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const n = (v, lo, hi, d) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  const interval = n(o.interval, 10, 10000, 100), win = Math.min(interval, n(o.window, 10, 10000, 90));
  const P = (b) => (b ? 'True' : 'False');
  return `${MARKER} ${VERSION}
import time, binascii
_h = lambda b: binascii.hexlify(b).decode() if b else '-'
_q = []
_ble = None
_ble_was = _wlan_was = True
if ${P(o.ble)}:
    try:
        import bluetooth
        _ble = bluetooth.BLE()
        _ble_was = _ble.active()
        if not _ble_was:  # active(True) on would restart it, which fails after another program ran
            _ble.active(True)
    except Exception as e:
        _ble = None
        print('X ble', repr(e))
def _irq(ev, data):
    if ev == 5 and len(_q) < 96:
        _q.append((data[0], bytes(data[1]), data[2], data[3], bytes(data[4])))
_wlan = None
if ${P(o.wifi)}:
    try:
        import network
        _wlan = network.WLAN(network.STA_IF)
        _wlan_was = _wlan.active()
        _wlan.active(True)
    except Exception as e:
        _wlan = None
        print('X wifi', repr(e))
_seen = {}
_next = time.ticks_ms()
print('S ${VERSION}')
try:
    if _ble:
        _ble.irq(_irq)
        _ble.gap_scan(0, ${interval * 1000}, ${win * 1000}, ${P(o.active)})
    while True:
        while _q:
            at, a, adv, rssi, d = _q.pop(0)
            k = a + bytes((adv,))
            now = time.ticks_ms()
            old = _seen.get(k)
            if old is None or old[1] != d or time.ticks_diff(now, old[0]) >= ${n(o.gap, 0, 60000, 1000)}:
                _seen[k] = (now, d)
                print('B', at, _h(a), adv, rssi, _h(d))
        if len(_seen) > 400:
            _seen = {}
        if _wlan and time.ticks_diff(time.ticks_ms(), _next) >= 0:
            try:
                for w in _wlan.scan():
                    print('W', _h(w[0]), _h(w[1]), w[2], w[3], w[4], int(w[5]))
            except Exception as e:
                print('X wifi', repr(e))
            _next = time.ticks_add(time.ticks_ms(), ${n(o.wifiEvery, 3, 3600, 15) * 1000})
        if not _ble and not _wlan:
            break
        time.sleep_ms(15)
finally:
    if _ble:
        try:
            _ble.gap_scan(None)
            _ble.irq(None)
            if not _ble_was:
                _ble.active(False)
        except Exception:
            pass
    if _wlan and not _wlan_was:
        try:
            _wlan.active(False)
        except Exception:
            pass
    print('E')
`;
}

const hexBytes = (h) => {
  if (!h || h === '-') return new Uint8Array(0);
  if (!/^[0-9a-f]*$/i.test(h) || h.length % 2 || h.length > 600) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
};
const mac = (b) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join(':');
// MicroPython's adv_type → the link-layer PDU type: ADV_IND, ADV_DIRECT_IND, ADV_SCAN_IND,
// ADV_NONCONN_IND, SCAN_RSP.
const PDU_OF = [0, 1, 6, 2, 4];
const int = (s) => (/^-?\d{1,6}$/.test(s) ? parseInt(s, 10) : NaN);

// A line the board printed → an observation, or null for anything else (a traceback, noise).
function parseLine(line) {
  const p = String(line).trim().split(/\s+/);
  if (p[0] === 'B' && p.length >= 5) {
    const at = int(p[1]), a = hexBytes(p[2]), adv = int(p[3]), rssi = int(p[4]), data = hexBytes(p[5] || '-');
    if (!a || a.length !== 6 || !(adv >= 0 && adv < PDU_OF.length) || !Number.isFinite(rssi) || !data || data.length > 255) return null;
    // The address comes most significant byte first, as it's displayed.
    return { kind: 'ble', address: mac(a), random: at === 1, advType: adv, pdu: PDU_OF[adv], rssi, data };
  }
  if (p[0] === 'W' && p.length >= 7) {
    const ssid = hexBytes(p[1]), b = hexBytes(p[2]), ch = int(p[3]), rssi = int(p[4]), sec = int(p[5]), hidden = int(p[6]);
    if (!ssid || ssid.length > 32 || !b || b.length !== 6 || !Number.isFinite(ch) || !Number.isFinite(rssi)) return null;
    let name = '';
    try { name = new TextDecoder('utf-8', { fatal: false }).decode(ssid); } catch (_) { name = ''; }
    return { kind: 'wifi', ssid: name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ''), bssid: mac(b), channel: ch, rssi, security: Number.isFinite(sec) ? sec : null, hidden: hidden === 1 };
  }
  if (p[0] === 'X' && p.length >= 2) return { kind: 'note', what: p[1], message: p.slice(2).join(' ').slice(0, 200) };
  if (p[0] === 'S' && p.length === 2) return { kind: 'start', version: int(p[1]) };
  if (p[0] === 'E' && p.length === 1) return { kind: 'end' };
  return null;
}

// Splits streamed text into whole lines (the rest waits for the next chunk).
class LineSplitter {
  constructor(onLine) { this.buf = ''; this.onLine = onLine; }
  push(text) {
    this.buf += text;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i).replace(/\r$/, ''); this.buf = this.buf.slice(i + 1); if (line) this.onLine(line); }
    if (this.buf.length > 4096) this.buf = this.buf.slice(-4096);
  }
}

exports.VERSION = VERSION;
exports.MARKER = MARKER;
exports.DEFAULTS = DEFAULTS;
exports.script = script;
exports.parseLine = parseLine;
exports.LineSplitter = LineSplitter;
exports.PDU_OF = PDU_OF;
