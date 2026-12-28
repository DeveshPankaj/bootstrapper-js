# Wi-Fi keyboard: a page on your phone with a keyboard and a touchpad that type and point on the
# computer the S3's own USB port is plugged into.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# The board joins your Wi-Fi (or makes its own network when WIFI_SSID is empty) and serves the page;
# its own USB port (OTG, "USB") is a keyboard and a mouse for the computer, as in the USB keyboard
# and mouse example. Connect ESP Workbench through the other port (UART, "COM"). The page's address
# carries an access key after the #: only a browser with it can type, since what it types runs on
# the computer like anything typed on its keyboard.
import os
import gc
import json
import time
import struct
import socket
import binascii
import network
import machine

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
WIFI_SSID = ""  # your network; empty: the board makes its own
WIFI_PASSWORD = ""
AP_PASSWORD = "workbench"  # for the board's own network: 8 characters or more
ACCESS_KEY = ""  # empty: a random one, printed below
PORT = 80
MOUSE = True  # also be a mouse (uses one more USB endpoint)
KEY_MS = 12  # how long each key stays down

# ── The USB keyboard and mouse (the same in usb_keyboard.py and usb_keyboard_web.py) ─────────
# Descriptors: what the computer reads to learn what the board is.
KEYBOARD_REPORT = bytes((  # the boot keyboard: 8 modifier bits, a reserved byte, 6 keys; 5 LEDs back
    0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01,
    0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x95, 0x01, 0x75, 0x08, 0x81, 0x01, 0x95, 0x05, 0x75, 0x01,
    0x05, 0x08, 0x19, 0x01, 0x29, 0x05, 0x91, 0x02, 0x95, 0x01, 0x75, 0x03, 0x91, 0x01, 0x95, 0x06,
    0x75, 0x08, 0x15, 0x00, 0x25, 0x65, 0x05, 0x07, 0x19, 0x00, 0x29, 0x65, 0x81, 0x00, 0xC0))
MOUSE_REPORT = bytes((  # a boot mouse plus a wheel: 3 buttons, x, y, wheel (-127 to 127 each)
    0x05, 0x01, 0x09, 0x02, 0xA1, 0x01, 0x09, 0x01, 0xA1, 0x00, 0x05, 0x09, 0x19, 0x01, 0x29, 0x03,
    0x15, 0x00, 0x25, 0x01, 0x95, 0x03, 0x75, 0x01, 0x81, 0x02, 0x95, 0x01, 0x75, 0x05, 0x81, 0x01,
    0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x09, 0x38, 0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x03,
    0x81, 0x06, 0xC0, 0xC0))
LED_NAMES = ((1, "Num Lock"), (2, "Caps Lock"), (4, "Scroll Lock"))

# Keys: characters on a US keyboard, as (modifiers, key code).
SHIFT = 0x02
MODS = {"ctrl": 0x01, "shift": 0x02, "alt": 0x04, "option": 0x04, "cmd": 0x08, "win": 0x08, "gui": 0x08}
NAMED = {"enter": 0x28, "esc": 0x29, "bs": 0x2A, "backspace": 0x2A, "tab": 0x2B, "space": 0x2C, "caps": 0x39,
         "right": 0x4F, "left": 0x50, "down": 0x51, "up": 0x52, "ins": 0x49, "home": 0x4A, "pgup": 0x4B,
         "del": 0x4C, "end": 0x4D, "pgdn": 0x4E}
for _i in range(1, 13):
    NAMED["f{}".format(_i)] = 0x39 + _i
KEYMAP = {" ": (0, 0x2C), "\t": (0, 0x2B), "\n": (0, 0x28)}
for _i, _c in enumerate("abcdefghijklmnopqrstuvwxyz"):
    KEYMAP[_c] = (0, 4 + _i)
    KEYMAP[_c.upper()] = (SHIFT, 4 + _i)
for _i, (_c, _s) in enumerate(zip("1234567890", "!@#$%^&*()")):
    KEYMAP[_c] = (0, 0x1E + _i)
    KEYMAP[_s] = (SHIFT, 0x1E + _i)
for _code, _c, _s in ((0x2D, "-", "_"), (0x2E, "=", "+"), (0x2F, "[", "{"), (0x30, "]", "}"), (0x31, "\\", "|"),
                      (0x33, ";", ":"), (0x34, "'", '"'), (0x35, "`", "~"), (0x36, ",", "<"), (0x37, ".", ">"), (0x38, "/", "?")):
    KEYMAP[_c] = (0, _code)
    KEYMAP[_s] = (SHIFT, _code)


def presses(line):
    """The key presses for a line: plain characters, {name} and {ctrl+shift+name} for others."""
    out, i = [], 0
    while i < len(line):
        c = line[i]
        end = line.find("}", i) if c == "{" else -1
        key = token(line[i + 1:end]) if end > i else None
        if key:
            out.append(key)
            i = end + 1
            continue
        if c in KEYMAP:
            out.append(KEYMAP[c])
        i += 1
    return out


def token(text):
    """(modifiers, key code) for "enter", "ctrl+c", "cmd+space", "cmd" …; None if it isn't one."""
    parts = text.lower().split("+")
    mods = 0
    for p in parts[:-1]:
        if p not in MODS:
            return None
        mods |= MODS[p]
    last = parts[-1]
    if last in ("lbrace", "rbrace"):
        return KEYMAP["{" if last == "lbrace" else "}"]
    if last in NAMED:
        return (mods, NAMED[last])
    if last in MODS:  # a modifier alone, e.g. {cmd}
        return (mods | MODS[last], 0)
    if mods and len(last) == 1 and last in KEYMAP:  # {ctrl+c}; a plain {a} is typed as it is
        m, code = KEYMAP[last]
        return (mods | m, code)
    return None


class HidPorts:
    """A keyboard and a mouse added to the board's built-in USB serial port (machine.USBDevice)."""

    def __init__(self, mouse):
        self.usbd = machine.USBDevice()
        self.kinds = [("keyboard", 1, KEYBOARD_REPORT, 8)] + ([("mouse", 2, MOUSE_REPORT, 4)] if mouse else [])
        self.opened = set()
        self.busy = {}  # endpoint → the report being sent (kept alive until it's sent)
        self.queue = {}  # endpoint → reports waiting
        self.leds = 0
        self.protocol = {}
        self.pending = None  # the buffer a SET_REPORT is writing into
        self.answer = None  # the last control answer, kept until it's sent
        self.resets = 0
        self.buttons = 0  # mouse buttons held

    def start(self):
        usbd = self.usbd
        usbd.active(False)
        usbd.builtin_driver = usbd.BUILTIN_CDC  # keep the serial REPL on this port
        builtin = usbd.builtin_driver
        self.itfs, self.eps = {}, {}
        cfg = bytearray(builtin.desc_cfg)
        strs = {}
        for n, (name, protocol, report, size) in enumerate(self.kinds):
            itf, ep, s = builtin.itf_max + n, 0x80 | (builtin.ep_max + n), builtin.str_max + n
            strs[s] = "ESP Workbench " + name
            cfg += struct.pack("<BBBBBBBBB", 9, 4, itf, 0, 1, 3, 1, protocol, s)  # interface: HID, boot
            cfg += struct.pack("<BBHBBBH", 9, 0x21, 0x0111, 0, 1, 0x22, len(report))  # HID descriptor
            cfg += struct.pack("<BBBBHB", 7, 5, ep, 3, size, 10)  # interrupt IN, polled every 10 ms
            self.itfs[itf] = (name, report, bytes(cfg[-16:-7]))
            self.eps[name] = ep
            self.protocol[itf] = 1
        total, count = len(cfg), builtin.itf_max + len(self.kinds)
        struct.pack_into("<HB", cfg, 2, total, count)  # the configuration header's length and interfaces
        dev = bytearray(builtin.desc_dev)
        dev[12] = 0x48  # bcdDevice: another version, so the computer reads the new layout
        self.strs = strs
        self.cfg, self.dev = bytes(cfg), bytes(dev)
        usbd.config(self.dev, self.cfg, strs, self._open, self._reset, self._control, self._sent)
        usbd.active(True)

    def stop(self):
        """Back to the plain serial port, as after a reset."""
        usbd = self.usbd
        usbd.active(False)
        usbd.builtin_driver = getattr(usbd, "BUILTIN_DEFAULT", usbd.BUILTIN_CDC)
        usbd.config(usbd.builtin_driver.desc_dev, usbd.builtin_driver.desc_cfg)
        usbd.active(True)

    # Callbacks (MicroPython runs them between Python lines, e.g. during time.sleep_ms).
    def _open(self, desc):
        itf = desc[2]
        if itf in self.itfs and itf not in self.opened:
            self.opened.add(itf)
            print("The computer opened the {}.".format(self.itfs[itf][0]))
            if self.itfs[itf][0] == "keyboard":
                print("A Mac asks once which keyboard this is (Keyboard Setup Assistant): type z, then /, through")
                print("the board while its window is in front. Or Skip there and choose ANSI.")

    def _reset(self):
        self.resets += 1
        self.opened = set()
        self.busy, self.queue = {}, {}
        self.buttons = 0

    def _control(self, stage, request):
        kind, req, value, index, length = struct.unpack("<BBHHH", request)
        itf = index & 0xFF
        if kind & 0x1F != 1 or itf not in self.itfs:
            return False  # not one of ours
        name, report, hid = self.itfs[itf]
        if stage != 1:  # the data and status stages
            if stage == 3 and req == 9 and self.pending is not None and name == "keyboard":
                self.leds_changed(self.pending[0] if len(self.pending) else 0)
            return True
        typ = (kind >> 5) & 3
        if typ == 0 and req == 6:  # GET_DESCRIPTOR
            what = value >> 8
            self.answer = report[:length] if what == 0x22 else hid[:length] if what == 0x21 else None
            return self.answer if self.answer else False
        if typ != 1:
            return False
        if req == 0x0A:  # SET_IDLE: send reports only when they change, which we do anyway
            return True
        if req == 0x02:  # GET_IDLE
            self.answer = bytes(1)
            return self.answer
        if req == 0x0B:  # SET_PROTOCOL: boot (0) or report (1); our reports are the same in both
            self.protocol[itf] = value & 1
            return True
        if req == 0x03:  # GET_PROTOCOL
            self.answer = bytes((self.protocol[itf],))
            return self.answer
        if req == 0x01:  # GET_REPORT: nothing pressed
            self.answer = bytes(8 if name == "keyboard" else 4)
            return self.answer
        if req == 0x09:  # SET_REPORT: the keyboard's lights
            self.pending = bytearray(max(1, length))
            return self.pending
        return False

    def _sent(self, ep, result, count):
        self.busy.pop(ep, None)
        self._next(ep)

    # Sending reports, one at a time per endpoint.
    def _next(self, ep):
        q = self.queue.get(ep)
        if q and ep not in self.busy:
            if self.usbd.submit_xfer(ep, q[0]):
                self.busy[ep] = q.pop(0)

    def send(self, name, report):
        ep = self.eps[name]
        self.queue.setdefault(ep, []).append(report)
        self._next(ep)

    def ready(self, name):
        return any(n == name for n, _, _ in [self.itfs[i] for i in self.opened])

    def flush(self, ms=2000):
        start = time.ticks_ms()
        while any(self.queue.values()) or self.busy:
            if time.ticks_diff(time.ticks_ms(), start) > ms:
                for ep in list(self.queue):
                    self._next(ep)  # a computer that went to sleep: try again
                return False
            time.sleep_ms(2)
        return True

    def leds_changed(self, leds):
        was, self.leds = self.leds, leds
        for bit, name in LED_NAMES:
            if (was ^ leds) & bit:
                print("{} is {} (the computer says).".format(name, "on" if leds & bit else "off"))

    # Keyboard and mouse.
    def type(self, keys):
        for n, (mods, code) in enumerate(keys):
            self.send("keyboard", bytes((mods, 0, code, 0, 0, 0, 0, 0)))
            ok = self.flush()
            time.sleep_ms(KEY_MS)
            self.send("keyboard", bytes(8))
            if not (self.flush() and ok):
                print("The computer stopped reading the keyboard (asleep, or unplugged?): {} of {} keys sent.".format(n, len(keys)))
                return False
        return True

    def mouse(self, dx=0, dy=0, buttons=None, wheel=0):
        if buttons is not None:
            self.buttons = buttons & 7  # held until changed: a drag
        while True:  # each report moves at most 127 in each direction
            sx, sy, sw = (max(-127, min(127, v)) for v in (dx, dy, wheel))
            self.send("mouse", struct.pack("<Bbbb", self.buttons, sx, sy, sw))
            dx, dy, wheel = dx - sx, dy - sy, wheel - sw
            if not (dx or dy or wheel):
                break
        self.flush()

    def click(self, button=1, times=1):
        for _ in range(times):
            self.mouse(buttons=self.buttons | button)
            time.sleep_ms(30)
            self.mouse(buttons=self.buttons & ~button)
            time.sleep_ms(60)
# ── end of the USB keyboard and mouse ─────────────────────────────────────────────────────────

PAGE = r"""<!doctype html><html><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Wi-Fi keyboard</title><style>
:root{color-scheme:light dark;--bg:#f2f2f7;--fg:#1c1c1e;--key:#fff;--key2:#d1d1d6;--on:#0a84ff;--mut:#6e6e73;--pad:#e5e5ea;--line:#c7c7cc}
@media(prefers-color-scheme:dark){:root{--bg:#000;--fg:#f2f2f7;--key:#3a3a3c;--key2:#232326;--mut:#98989f;--pad:#1c1c1e;--line:#38383a}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg);color:var(--fg);font:15px -apple-system,system-ui,sans-serif;touch-action:manipulation;-webkit-user-select:none;user-select:none}
main{max-width:900px;margin:0 auto;padding:12px;display:flex;flex-direction:column;gap:12px}
header{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
h1{font-size:18px;margin:0 auto 0 0}
.pill{font-size:12px;padding:3px 10px;border-radius:99px;background:var(--key2);color:var(--mut)}
.pill.on{background:var(--on);color:#fff}.pill.bad{background:#ff453a;color:#fff}
.type{display:flex;gap:6px}
#field{flex:1;min-width:0;font:inherit;font-size:17px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:var(--key);color:var(--fg);-webkit-user-select:text;user-select:text}
#msg{font-size:13px;color:var(--mut);min-height:1.2em;margin-top:-6px}
.tools{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.k{flex:var(--w,1) 1 0;min-width:0;height:44px;border:0;border-radius:8px;background:var(--key);color:var(--fg);font:inherit;font-size:16px;box-shadow:0 1px 0 rgba(0,0,0,.3);padding:0 2px;white-space:nowrap;overflow:hidden;cursor:pointer}
.k.fn,.k.mod{background:var(--key2);font-size:13px}
.k.once{background:var(--on);color:#fff}.k.lock{background:var(--on);color:#fff;box-shadow:inset 0 0 0 2px #fff}
.k:active,.k.down{filter:brightness(.75)}
.tools .k{flex:0 0 auto;height:34px;padding:0 12px;font-size:13px}
select,input[type=range]{font:inherit;font-size:13px}
.kb{display:flex;flex-direction:column;gap:6px}.row{display:flex;gap:5px}
.small .k{height:32px;font-size:12px}
.padwrap{display:flex;flex-direction:column;gap:6px}
#pad{height:230px;border-radius:14px;background:var(--pad);touch-action:none;display:grid;place-items:center;color:var(--mut);font-size:13px;text-align:center;padding:12px}
.btns .k{height:46px}
label{font-size:13px;color:var(--mut);display:inline-flex;align-items:center;gap:6px}
h2{font-size:13px;font-weight:600;color:var(--mut);margin:4px 0 -4px;text-transform:uppercase;letter-spacing:.04em}
.both{display:flex;flex-direction:column;gap:12px}.both .padwrap{order:-1}.k .s{display:none}
@media(max-width:600px){.k .s{display:inline}.k .l{display:none}}
@media(min-width:760px){.both{display:grid;grid-template-columns:1fr 300px;align-items:start}.both .padwrap{order:0}}
</style></head><body><main>
<header><h1>Wi-Fi keyboard</h1><span class=pill id=link>…</span><span class=pill id=pkb>Keyboard</span><span class=pill id=pmouse>Mouse</span><span class=pill id=pcaps>Caps Lock</span></header>
<div class=type><input id=field autocomplete=off autocapitalize=off spellcheck=false placeholder="Type here: it's typed on the computer"><button class="k fn" id=clear style="flex:0 0 64px">Clear</button></div>
<div id=msg></div>
<div class=tools id=tools><select id=os><option value=mac>Mac</option><option value=pc>PC</option></select></div>
<div class=both><div class=kb id=kb></div>
<div class=padwrap><div id=pad>Touchpad<br>drag to move · tap to click<br>two fingers: scroll · two-finger tap: right click</div>
<div class="row btns"><button class=k id=bl>Left</button><button class=k id=bm style="--w:.6">Middle</button><button class=k id=br>Right</button></div>
<div class=tools><label>Speed <input type=range id=speed min=1 max=6 step=.5 value=2.5></label><label><input type=checkbox id=invert> Invert scroll</label></div></div></div>
</main><script>
const KEY = decodeURIComponent(location.hash.slice(1)), $ = s => document.querySelector(s);
let queue = [], busy = false, mx = 0, my = 0, mw = 0;
const store = (k, v) => { try { v === undefined ? (v = localStorage.getItem('wk-' + k)) : localStorage.setItem('wk-' + k, v); } catch (e) {} return v; };
const msg = t => { $('#msg').textContent = t || ''; };
function pill(id, on, text, bad) { const p = $(id); p.className = 'pill' + (on ? ' on' : bad ? ' bad' : ''); if (text) p.textContent = text; }
function show(s) {
  pill('#link', true, 'Connected');
  pill('#pkb', s.keyboard, s.keyboard ? 'Keyboard' : 'Keyboard: not open', !s.keyboard);
  pill('#pmouse', s.mouse, 'Mouse'); pill('#pcaps', s.caps, 'Caps Lock');
  if (!s.keyboard) msg("The computer hasn't opened the keyboard: is the S3's own USB port plugged in?");
  else if (s.skipped) msg(s.skipped + ' character(s) left out: only what a US keyboard can type.');
  else msg('');
}
function fail(t) { pill('#link', false, 'Offline', true); msg(t); queue = []; }
function moves() {
  const dx = Math.trunc(mx), dy = Math.trunc(my), w = Math.trunc(mw);
  if (dx || dy) { queue.push(['m', dx, dy]); mx -= dx; my -= dy; }
  if (w) { queue.push(['w', w]); mw -= w; }
}
function send(e) { moves(); queue.push(e); pump(); }
async function call(path, body) {
  const r = await fetch(path, { method: body ? 'POST' : 'GET', body, headers: { 'X-WB': '1', 'X-Key': KEY } });
  if (r.status === 403) throw new Error('key');
  return r.json();
}
async function pump() {
  if (busy) return;
  moves();
  if (!queue.length) return;
  busy = true;
  try { show(await call('/api/in', JSON.stringify(queue.splice(0, 64)))); }
  catch (e) { fail(e.message === 'key' ? 'Wrong key: open the address the board printed, with the part after #.' : "Can't reach the board."); }
  busy = false;
  if (queue.length || Math.trunc(mx) || Math.trunc(my) || Math.trunc(mw)) pump();
}
setInterval(() => { if (!busy && !queue.length) call('/api/state').then(show, () => fail("Can't reach the board.")); }, 3000);
call('/api/state').then(show, e => fail(e.message === 'key' ? 'Wrong key: open the address the board printed, with the part after #.' : "Can't reach the board."));

// Modifiers: tap once for the next key, twice to keep, a third time to let go.
const mods = { 1: 0, 2: 0, 4: 0, 8: 0 }, modKeys = [];
const bits = () => Object.keys(mods).reduce((b, k) => mods[k] ? b | k : b, 0);
function paint() {
  for (const [el, bit] of modKeys) el.className = 'k mod' + (mods[bit] === 1 ? ' once' : mods[bit] === 2 ? ' lock' : '');
  for (const el of document.querySelectorAll('[data-up]')) el.textContent = mods[2] ? el.dataset.up : el.dataset.low;
}
function pressed(code) { send(['k', bits(), code]); let c = false; for (const k in mods) if (mods[k] === 1) { mods[k] = 0; c = true; } if (c) paint(); }

const L = s => [...s].map(ch => [ch, ch.toUpperCase(), 4 + 'abcdefghijklmnopqrstuvwxyz'.indexOf(ch)]);
const ROWS = [
  [['Esc', 0, 0x29, 1, 'fn'], ...Array.from({ length: 12 }, (_, i) => ['F' + (i + 1), 0, 0x3a + i, 1, 'fn']), ['Del', 0, 0x4c, 1, 'fn']],
  [['`', '~', 0x35], ['1', '!', 0x1e], ['2', '@', 0x1f], ['3', '#', 0x20], ['4', '$', 0x21], ['5', '%', 0x22], ['6', '^', 0x23], ['7', '&', 0x24],
   ['8', '*', 0x25], ['9', '(', 0x26], ['0', ')', 0x27], ['-', '_', 0x2d], ['=', '+', 0x2e], ['⌫', 0, 0x2a, 1.4, 'fn']],
  [['Tab|⇥', 0, 0x2b, 1.4, 'fn'], ...L('qwertyuiop'), ['[', '{', 0x2f], [']', '}', 0x30], ['\\', '|', 0x31]],
  [['Caps|⇪', 0, 0x39, 1.6, 'fn'], ...L('asdfghjkl'), [';', ':', 0x33], ["'", '"', 0x34], ['Return|⏎', 0, 0x28, 1.6, 'fn']],
  [['Shift|⇧', 0, -2, 2], ...L('zxcvbnm'), [',', '<', 0x36], ['.', '>', 0x37], ['/', '?', 0x38], ['Shift|⇧', 0, -2, 2]],
  [['Ctrl|⌃', 0, -1, 1.3], ['⌥ Alt|⌥', 0, -4, 1.3], ['⌘ Cmd|⌘', 0, -8, 1.5], ['Space', 0, 0x2c, 5], ['Home|⇱', 0, 0x4a, 1, 'fn'], ['End|⇲', 0, 0x4d, 1, 'fn'],
   ['←', 0, 0x50, 1, 'fn'], ['↑', 0, 0x52, 1, 'fn'], ['↓', 0, 0x51, 1, 'fn'], ['→', 0, 0x4f, 1, 'fn']],
];
const REPEAT = new Set([0x2a, 0x4c, 0x50, 0x52, 0x51, 0x4f, 0x2c]);
function key(label, up, code, w, cls) {
  const b = document.createElement('button');
  b.className = 'k' + (code < 0 ? ' mod' : cls ? ' ' + cls : ''); b.style.setProperty('--w', w || 1);
  const [long, short] = label.split('|');
  if (short) { b.title = long; b.append(Object.assign(document.createElement('span'), { className: 'l', textContent: long }), Object.assign(document.createElement('span'), { className: 's', textContent: short })); }
  else b.textContent = label;
  if (up) { b.dataset.low = label; b.dataset.up = up; }
  if (code < 0) { modKeys.push([b, -code]); b.onclick = () => { mods[-code] = (mods[-code] + 1) % 3; paint(); }; return b; }
  let timer = null;
  const stop = () => { clearTimeout(timer); clearInterval(timer); timer = null; b.classList.remove('down'); };
  b.onpointerdown = e => {
    e.preventDefault(); b.classList.add('down'); pressed(code);
    if (REPEAT.has(code)) timer = setTimeout(() => { timer = setInterval(() => send(['k', bits(), code]), 70); }, 450);
  };
  b.onpointerup = b.onpointerleave = b.onpointercancel = stop;
  return b;
}
ROWS.forEach((row, i) => { const r = document.createElement('div'); r.className = 'row' + (i ? '' : ' small'); for (const k of row) r.append(key(...k)); $('#kb').append(r); });

// Shortcuts, for a Mac or a PC.
const SHORT = [['Copy', 'c'], ['Paste', 'v'], ['Cut', 'x'], ['Undo', 'z'], ['Select all', 'a'], ['New tab', 't'], ['Close', 'w'],
  ['Switch app', 'tab'], ['Search', 'search'], ['Lock', 'lock']];
const code = ch => 4 + 'abcdefghijklmnopqrstuvwxyz'.indexOf(ch);
function shortcut(what) {
  const mac = $('#os').value === 'mac', cmd = mac ? 8 : 1;
  if (what === 'tab') return send(['k', mac ? 8 : 4, 0x2b]);
  if (what === 'search') return send(mac ? ['k', 8, 0x2c] : ['k', 8, 0]);
  if (what === 'lock') return send(mac ? ['k', 9, code('q')] : ['k', 8, code('l')]);
  send(['k', cmd, code(what)]);
}
for (const [label, what] of SHORT) { const b = document.createElement('button'); b.className = 'k fn'; b.textContent = label; b.onclick = () => shortcut(what); $('#tools').append(b); }
$('#os').value = store('os') || (/Mac|iPhone|iPad/.test(navigator.userAgent) ? 'mac' : 'pc');
$('#os').onchange = () => store('os', $('#os').value);

// The typing field: what changes in it is typed (autocorrect too: it deletes and types again).
const field = $('#field'); let last = '', composing = false;
function sync() {
  const v = field.value; let i = 0;
  while (i < last.length && i < v.length && last[i] === v[i]) i++;
  for (let n = last.length - i; n > 0; n--) send(['k', 0, 0x2a]);
  if (v.length > i) send(['t', v.slice(i)]);
  last = v;
  if (v.length > 300) { field.value = ''; last = ''; }
}
field.addEventListener('compositionstart', () => { composing = true; });
field.addEventListener('compositionend', () => { composing = false; sync(); });
field.addEventListener('input', () => { if (!composing) sync(); });
const FIELD_KEYS = { Enter: 0x28, Tab: 0x2b, Escape: 0x29, ArrowLeft: 0x50, ArrowRight: 0x4f, ArrowUp: 0x52, ArrowDown: 0x51 };
field.addEventListener('keydown', e => {
  if (e.isComposing) return;
  if (e.key in FIELD_KEYS) { e.preventDefault(); send(['k', 0, FIELD_KEYS[e.key]]); if (e.key === 'Enter') { field.value = ''; last = ''; } }
  else if (e.key === 'Backspace' && !field.value) { e.preventDefault(); send(['k', 0, 0x2a]); }
});
$('#clear').onclick = () => { field.value = ''; last = ''; field.focus(); };

// The touchpad.
const pad = $('#pad'), pts = new Map(); let t0 = 0, moved = 0, most = 0;
$('#speed').value = store('speed') || 2.5; $('#invert').checked = store('invert') === '1';
$('#speed').onchange = () => store('speed', $('#speed').value); $('#invert').onchange = () => store('invert', $('#invert').checked ? '1' : '0');
pad.onpointerdown = e => {
  try { pad.setPointerCapture(e.pointerId); } catch (err) {}
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 1) { t0 = performance.now(); moved = 0; most = 0; }
  most = Math.max(most, pts.size);
};
pad.onpointermove = e => {
  const p = pts.get(e.pointerId); if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
  if (pts.size === 1) { const a = +$('#speed').value * (1 + Math.min(3, Math.hypot(dx, dy) / 14)); mx += dx * a; my += dy * a; }
  else mw += (($('#invert').checked ? -dy : dy) / 18) / pts.size;
  pump();
};
pad.onpointerup = e => { if (pts.delete(e.pointerId) && !pts.size && performance.now() - t0 < 250 && moved < 12) send(['c', most > 1 ? 2 : 1]); };
pad.onpointercancel = e => pts.delete(e.pointerId);
for (const [id, bit] of [['#bl', 1], ['#bm', 4], ['#br', 2]]) {
  const b = $(id); let held = false;
  b.onpointerdown = e => { e.preventDefault(); held = true; b.classList.add('down'); send(['b', bit]); };
  b.onpointerup = b.onpointerleave = b.onpointercancel = () => { if (held) { held = false; b.classList.remove('down'); send(['b', 0]); } };
}
paint();
</script></body></html>"""


def state(hid, skipped=0):
    return {"keyboard": hid.ready("keyboard"), "mouse": hid.ready("mouse"), "caps": bool(hid.leds & 2), "skipped": skipped}


def apply(hid, events):
    """Does what the page sent: [["k", mods, code], ["t", text], ["m", dx, dy], ["w", n], ["b", buttons], ["c", button]]."""
    skipped = 0
    for e in events[:200] if isinstance(events, list) else ():
        try:
            kind = e[0]
            if kind == "k" and hid.ready("keyboard"):
                hid.type([(int(e[1]) & 0xFF, int(e[2]) & 0xFF)])
            elif kind == "t" and hid.ready("keyboard"):
                text = str(e[1])[:500]
                keys = [KEYMAP[c] for c in text if c in KEYMAP]  # as it is: {enter} here is text
                skipped += len(text) - len(keys)
                hid.type(keys)
            elif kind in ("m", "w", "b", "c") and hid.ready("mouse"):
                n = [max(-4000, min(4000, int(v))) for v in e[1:3]]
                if kind == "m":
                    hid.mouse(n[0], n[1])
                elif kind == "w":
                    hid.mouse(wheel=n[0])
                elif kind == "b":
                    hid.mouse(buttons=n[0])
                else:
                    hid.click(n[0] & 7 or 1)
        except (TypeError, ValueError, IndexError):
            pass
    return skipped


def reply(conn, code, kind, body):
    if isinstance(body, str):
        body = body.encode()
    conn.send("HTTP/1.0 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".format(code, kind, len(body)).encode())
    for i in range(0, len(body), 2048):
        conn.sendall(body[i:i + 2048])


def handle(conn, hid, key):
    first = conn.readline(512).decode().split(" ")
    if len(first) < 3:
        return
    method, path = first[0], first[1].partition("?")[0]
    headers = {}
    while len(headers) < 40:
        line = conn.readline(512)
        if not line or line == b"\r\n":
            break
        k, _, v = line.decode().partition(":")
        headers[k.strip().lower()] = v.strip()
    if path == "/" and method == "GET":
        return reply(conn, "200 OK", "text/html; charset=utf-8", PAGE)
    if not path.startswith("/api/"):
        return reply(conn, "404 Not Found", "text/plain", "Not found")
    # X-WB is a header other sites can't send without asking first (CORS), and the key is the page's.
    if headers.get("x-wb") != "1" or headers.get("x-key", "") != key:
        return reply(conn, "403 Forbidden", "text/plain", "Wrong key")
    if path == "/api/state":
        return reply(conn, "200 OK", "application/json", json.dumps(state(hid)))
    if path == "/api/in" and method == "POST":
        size = int(headers.get("content-length", "0") or 0)
        if size > 8192:
            return reply(conn, "413 Too Large", "text/plain", "Too much at once")
        body = b""
        while len(body) < size:
            piece = conn.recv(size - len(body))
            if not piece:
                break
            body += piece
        try:
            events = json.loads(body)
        except ValueError:
            return reply(conn, "400 Bad Request", "text/plain", "Not JSON")
        skipped = apply(hid, events)
        return reply(conn, "200 OK", "application/json", json.dumps(state(hid, skipped)))
    reply(conn, "404 Not Found", "text/plain", "Not found")


def address(wlan):
    try:
        return wlan.ipconfig("addr4")[0]
    except (AttributeError, ValueError, OSError):
        return wlan.ifconfig()[0]


def wifi(sta, ap):
    if WIFI_SSID:
        sta.active(True)
        if not sta.isconnected():
            print("Joining", WIFI_SSID, "…")
            sta.connect(WIFI_SSID, WIFI_PASSWORD)
            for _ in range(40):
                if sta.isconnected():
                    break
                time.sleep_ms(500)
        if not sta.isconnected():
            raise OSError("Couldn't join {}: check its name and password".format(WIFI_SSID))
        print("Joined {} (signal {} dBm).".format(WIFI_SSID, sta.status("rssi")))
        return address(sta)
    ap.active(True)
    mac = ap.config("mac")
    name = "ESP-Keyboard-{:02X}{:02X}".format(mac[-2], mac[-1])
    auth = getattr(network, "AUTH_WPA2_PSK", None)
    if auth is None:
        auth = getattr(network.WLAN, "SEC_WPA2", 3)
    ap.config(essid=name, password=AP_PASSWORD, authmode=auth)
    print("Made a Wi-Fi network: {}, password {}. Join it from your phone.".format(name, AP_PASSWORD))
    return address(ap)


def main():
    if not hasattr(machine, "USBDevice"):
        if CHIP in ("ESP32S2", "ESP32S3"):
            print("This MicroPython has no machine.USBDevice: flash MicroPython 1.24 or newer (Flash tab).")
        else:
            print("The {} has no USB port of its own to be a keyboard with: this needs an ESP32-S3 (or S2).".format(CHIP))
        return
    key = ACCESS_KEY or binascii.hexlify(os.urandom(4)).decode()
    hid = HidPorts(MOUSE)
    sta, ap = network.WLAN(network.STA_IF), network.WLAN(network.AP_IF)
    sta_was, ap_was = sta.active(), ap.active()
    server = None
    print("Adding a keyboard{} to the S3's own USB port…".format(" and a mouse" if MOUSE else ""))
    hid.start()
    try:
        start = time.ticks_ms()
        while not hid.ready("keyboard") and time.ticks_diff(time.ticks_ms(), start) < 4000:
            time.sleep_ms(50)
        if not hid.ready("keyboard"):
            print("The computer hasn't opened the keyboard yet: plug the S3's own USB port in too.")
        ip = wifi(sta, ap)
        server = socket.socket()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(socket.getaddrinfo("0.0.0.0", PORT)[0][-1])
        server.listen(2)
        server.settimeout(0.2)  # so Stop gets through between visitors
        print("On your phone, open http://{}{}/#{}".format(ip, "" if PORT == 80 else ":{}".format(PORT), key))
        print("(the part after # is the access key: without it the page can't type). Stop ends it.")
        seen = set()
        while True:
            try:
                conn, remote = server.accept()
            except OSError:
                continue
            if remote[0] not in seen:
                seen.add(remote[0])
                print("A browser at {} opened the page.".format(remote[0]))
            try:
                conn.settimeout(3)
                handle(conn, hid, key)
            except OSError as e:
                print("visitor {} dropped: {}".format(remote[0], e))
            finally:
                conn.close()
                gc.collect()
    finally:
        if server:
            server.close()
        hid.stop()
        ap.active(ap_was)
        sta.active(sta_was)
        print("The USB port is a plain serial port again.")


try:
    main()
except KeyboardInterrupt:
    pass
