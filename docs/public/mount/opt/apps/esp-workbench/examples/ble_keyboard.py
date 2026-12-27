# Bluetooth keyboard and mouse: type on the OLED. The board connects to a Bluetooth (BLE) keyboard
# or mouse, pairs and remembers it; what you type shows on the screen and the mouse moves a pointer.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Put the keyboard or mouse in pairing mode (often a long press on its Bluetooth or Connect key).
# It connects to one keyboard and one mouse. Paired ones come back by themselves after a reset.
# A keyboard that wants a code (most do) gets one: six digits on the screen and here, to type on
# the keyboard, then Enter. Others pair without one ("Just Works").
# Classic Bluetooth keyboards and mice (most older ones, Apple's) don't work: only Bluetooth LE.
import os
import time
import json
import binascii
import bluetooth
import framebuf
from machine import I2C, Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SDA_PIN = {"ESP32": 21, "ESP32C6": 23}.get(CHIP, 8)
SCL_PIN = {"ESP32": 22, "ESP32C6": 22}.get(CHIP, 9)
DRIVER = "SSD1306"  # SSD1306 (most 0.96-inch modules) or SH1106 (most 1.3-inch ones)
HEIGHT = 64  # 64, or 32 for the 0.91-inch modules
FLIP = False  # True turns the picture upside down
DEVICE_NAME = ""  # connect only to a keyboard or mouse whose name has this in it ("": any in pairing mode)
FORGET = False  # True forgets the keyboards and mice paired before (then pair them again)


# ── OLED driver: SSD1306 or SH1106 on I2C, drawn with framebuf (the same in every OLED example) ──
class OLED(framebuf.FrameBuffer):
    def __init__(self, i2c, addr, width=128, height=64, sh1106=False, flip=False):
        self.i2c, self.addr, self.width, self.height = i2c, addr, width, height
        self.pages = height // 8
        self.col = 2 if sh1106 else 0  # an SH1106 has 132 columns, the panel's 128 in the middle
        self.buf = bytearray(width * self.pages)
        super().__init__(self.buf, width, height, framebuf.MONO_VLSB)
        self.cmd(0xAE, 0xD5, 0x80, 0xA8, height - 1, 0xD3, 0x00, 0x40, 0xA0 if flip else 0xA1, 0xC0 if flip else 0xC8,
                 0xDA, 0x02 if height == 32 else 0x12, 0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6)
        # Power: the SH1106's DC-DC converter, or the SSD1306's charge pump (and page addressing).
        self.cmd(*((0xAD, 0x8B) if sh1106 else (0x20, 0x02, 0x8D, 0x14)))
        self.fill(0)
        self.show()
        self.cmd(0xAF)

    def cmd(self, *c):
        self.i2c.writeto(self.addr, bytes((0x00,) + c))

    def show(self):
        mv = memoryview(self.buf)
        for p in range(self.pages):
            self.cmd(0xB0 | p, self.col & 0x0F, 0x10 | self.col >> 4)
            self.i2c.writevto(self.addr, (b"\x40", mv[p * self.width : (p + 1) * self.width]))

    def contrast(self, v):
        self.cmd(0x81, v)

    def invert(self, on):
        self.cmd(0xA7 if on else 0xA6)

    def off(self):
        self.cmd(0xAE)


def open_oled():
    i2c = I2C(0, sda=Pin(SDA_PIN), scl=Pin(SCL_PIN), freq=400000)
    found = i2c.scan()
    addr = 0x3C if 0x3C in found else 0x3D if 0x3D in found else None
    if addr is None:
        raise OSError("No OLED at 0x3C or 0x3D on SDA GPIO{} / SCL GPIO{} (answering: {}). Check the wiring and the pins.".format(
            SDA_PIN, SCL_PIN, ", ".join("0x{:02X}".format(a) for a in found) or "nothing"))
    print("OLED at 0x{:02X} on SDA GPIO{} / SCL GPIO{}: {}, 128x{}".format(addr, SDA_PIN, SCL_PIN, DRIVER, HEIGHT))
    return OLED(i2c, addr, 128, HEIGHT, DRIVER == "SH1106", FLIP)
# ── end of the driver ──


# ── Bluetooth keyboards and mice: HID over GATT, the board as the host (the same in the mini OS) ──
# HidHost(on_key, on_mouse, on_status) scans, connects, pairs and subscribes; call poll() often.
# on_key(key, mods): key is one character ("a", "A", "\n", "\b", "\t", "\x1b") or a name ("UP",
# "F5", "DEL", ...); mods has CTRL, SHIFT, ALT and GUI bits. on_mouse(buttons, dx, dy, wheel):
# buttons has bit 0 left, 1 right, 2 middle. Keys repeat while held. Bonds go in STORE.
# on_passkey(name, code), if given, shows the code a keyboard wants typed (pairing waits meanwhile,
# so draw it at once); it's always told through on_status too.
_SCAN_RESULT, _SCAN_DONE, _CONNECT, _DISCONNECT = 5, 6, 7, 8
_SERVICE_RESULT, _SERVICE_DONE, _CHAR_RESULT, _CHAR_DONE, _DESC_RESULT, _DESC_DONE = 9, 10, 11, 12, 13, 14
_READ_RESULT, _READ_DONE, _WRITE_DONE, _NOTIFY, _MTU, _ENCRYPTION, _GET_SECRET, _SET_SECRET = 15, 16, 17, 18, 21, 28, 29, 30
_PASSKEY, _SHOW_CODE, _DISPLAY_ONLY = 31, 3, 0  # the passkey event, its "display" action, an IO capability
_U = bluetooth.UUID
_HID, _REPORT, _REPORT_MAP, _PROTOCOL = _U(0x1812), _U(0x2A4D), _U(0x2A4B), _U(0x2A4E)
_BOOT_KEYS, _BOOT_LEDS, _BOOT_MOUSE, _CCCD, _REPORT_REF = _U(0x2A22), _U(0x2A32), _U(0x2A33), _U(0x2902), _U(0x2908)
CTRL, SHIFT, ALT, GUI = 0x11, 0x22, 0x44, 0x88  # each is the left and the right key's bit
_PLAIN = "abcdefghijklmnopqrstuvwxyz1234567890\n\x1b\b\t -=[]\\#;'`,./"  # HID usages 0x04 to 0x38, US layout
_SHIFTED = "ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()\n\x1b\b\t _+{}|~:\"~<>?"
_PAD = "/*-+\n1234567890."  # the keypad, 0x54 to 0x63
_NAMED = {0x39: "CAPS", 0x46: "PRINT", 0x49: "INSERT", 0x4A: "HOME", 0x4B: "PGUP", 0x4C: "DEL", 0x4D: "END",
          0x4E: "PGDN", 0x4F: "RIGHT", 0x50: "LEFT", 0x51: "DOWN", 0x52: "UP", 0x65: "MENU"}
_BOOT_KEYBOARD = {"mods": 0, "keys": (16, 8, 6)}  # boot reports: modifiers, a spare byte, six keys
_BOOT_POINTER = {"buttons": (0, 8), "x": (8, 8, True), "y": (16, 8, True), "wheel": (24, 8, True)}
STORE = "/ble_hid.json"


def key_name(usage, mods, caps=False):
    """The key a HID usage is on a US keyboard: one character, or a name (F1, UP, DEL, ...)."""
    if 4 <= usage <= 0x38:
        c = (_SHIFTED if mods & SHIFT else _PLAIN)[usage - 4]
        return (c.lower() if c.isupper() else c.upper()) if caps and c.isalpha() else c
    if 0x3A <= usage <= 0x45:
        return "F{}".format(usage - 0x39)
    if 0x54 <= usage <= 0x63:
        return _PAD[usage - 0x54]
    return _NAMED.get(usage)


def parse_report_map(m):
    """What each input report in a HID report map holds, by report id: "keys" (bit, size, count),
    "mods" bit, "buttons" (bit, count), "x" / "y" / "wheel" (bit, size, signed). Stops where the
    map was cut short (a read gives at most the connection's MTU - 1 bytes); a report it was cut in
    the middle of is left out unless its keys or X and Y were read (what it holds is then guessed
    from what it sends)."""
    out, bits, stack = {}, {}, []
    page = size = count = rid = lmin = depth = 0
    usages, lo = [], None
    i = 0
    while i < len(m):
        b = m[i]
        n = (0, 1, 2, 4)[b & 3]
        if b == 0xFE or i + 1 + n > len(m):  # a long item (keyboards and mice have none), or the end of what was read
            break
        v = int.from_bytes(m[i + 1 : i + 1 + n], "little")
        i += 1 + n
        kind, tag = b >> 2 & 3, b >> 4
        if kind == 1:  # global items: they stay until changed
            if tag == 0:
                page = v
            elif tag == 1:
                lmin = v - (1 << 8 * n) if n and v >> (8 * n - 1) else v
            elif tag == 7:
                size = v
            elif tag == 8:
                rid = v
            elif tag == 9:
                count = v
            elif tag == 10:
                stack.append((page, size, count, rid, lmin))
            elif tag == 11 and stack:
                page, size, count, rid, lmin = stack.pop()
        elif kind == 2:  # local items: the usages of the next main item
            u = v if n == 4 else page << 16 | v
            if tag == 0:
                usages.append(u)
            elif tag == 1:
                lo = u
        elif kind == 0:  # main items
            if tag == 8:  # an input: count fields of size bits
                at = bits.get(rid, 0)
                bits[rid] = at + size * count
                r = out.setdefault(rid, {})
                first = usages[0] if usages else lo or 0
                if v & 1:  # constant: padding
                    pass
                elif not v & 2:  # an array: the keys held
                    if first >> 16 == 7:
                        r["keys"] = (at, size, count)
                else:  # variables: one usage per field
                    for j in range(count):
                        u = usages[min(j, len(usages) - 1)] if usages else first + j
                        p, u, f = u >> 16, u & 0xFFFF, at + j * size
                        if p == 7 and u == 0xE0:
                            r["mods"] = f
                        elif p == 9 and u == 1:
                            r["buttons"] = (f, min(count - j, 8))
                        elif p == 1 and u in (0x30, 0x31, 0x38):
                            r["x" if u == 0x30 else "y" if u == 0x31 else "wheel"] = (f, size, lmin < 0)
            elif tag == 10:  # a collection
                depth += 1
            elif tag == 12:  # its end
                depth -= 1
            usages, lo = [], None
    r = out.get(rid)
    if depth and r is not None and "keys" not in r and not ("x" in r and "y" in r):
        del out[rid]  # cut short inside it, before its keys or moves
    return out


def _pointer_layouts(n):
    """The usual layouts of an n-byte mouse report: 8 or 16 bits of buttons, X and Y in 8, 12 or
    16 bits each, then a wheel if there's room."""
    out = []
    for bb in (8, 16):
        for ax in (8, 12, 16):
            used = bb + 2 * ax
            if used <= 8 * n:
                r = {"bb": bb, "buttons": (0, 8), "x": (bb, ax, True), "y": (bb + ax, ax, True)}
                if 8 * n - used >= 8:
                    r["wheel"] = (used, 8, True)
                out.append(r)
    return out


def _cost(r, data):
    """How unlike a mouse's report data is, read with layout r: a mouse mostly moves in small steps,
    turns its wheel a notch at a time and has five buttons at most. Capped, so one fast move doesn't
    outweigh many small ones."""
    c = abs(_bits(data, *r["x"])) + abs(_bits(data, *r["y"]))
    if "wheel" in r:
        c += 4 * abs(_bits(data, *r["wheel"]))
    return min(c, 32) + (256 if _bits(data, 0, r["bb"]) >> 5 else 0)


def _bits(data, at, size, signed=False):
    v = int.from_bytes(data, "little") >> at & ((1 << size) - 1)
    return v - (1 << size) if signed and v >> (size - 1) else v


def _fields(adv):
    out, i = {}, 0
    while i + 1 < len(adv) and adv[i]:
        out[adv[i + 1]] = adv[i + 2 : i + 1 + adv[i]]
        i += 1 + adv[i]
    return out


def _hid_kind(adv):
    """From an advert: "keyboard", "mouse", "" (a HID device that doesn't say which) or None."""
    f = _fields(adv)
    a = f.get(0x19, b"")
    if len(a) == 2:
        a = a[0] | a[1] << 8
        if a >> 6 == 0x0F:  # the HID appearances: 0x3C1 keyboard, 0x3C2 mouse
            return "keyboard" if a == 0x3C1 else "mouse" if a == 0x3C2 else ""
    for t in (2, 3):  # 16-bit service UUIDs: 0x1812 is HID
        u = f.get(t, b"")
        for j in range(0, len(u) - 1, 2):
            if u[j] == 0x12 and u[j + 1] == 0x18:
                return ""
    return None


def _name(adv):
    f = _fields(adv)
    n = f.get(9) or f.get(8)
    try:
        return str(n, "utf-8") if n else None
    except Exception:
        return None


def _addr_text(a):
    return ":".join("{:02X}".format(b) for b in a)


def _short_of_memory():
    """Pairing's key exchange needs memory outside Python's heap, where Bluetooth's comes from. On
    the ESP32 that heap grows into it as code compiles (MicroPython 1.29): a C3 left with 6 KB
    failed every pairing at once, one with 13 KB in a block paired."""
    try:
        import esp32
        return max(r[2] for r in esp32.idf_heap_info(esp32.HEAP_DATA)) < 8192
    except Exception:
        return False


class _Device:
    def __init__(self, conn, addr_type, addr, name):
        self.conn, self.addr_type, self.addr, self.name = conn, addr_type, addr, name
        self.kinds, self.layouts, self.held, self.leds, self.ready = set(), {}, [], None, False
        self.hint, self.guesses = "", {}  # "keyboard" or "mouse", as it advertised; layouts being guessed
        self.hinted = False  # its kinds are only the hint so far (its reports are past where the map was cut)


class HidHost:
    def __init__(self, on_key, on_mouse, on_status=print, only="", forget=False, store=STORE, on_passkey=None):
        self.on_key, self.on_mouse, self.on_status, self.only, self.store = on_key, on_mouse, on_status, only.lower(), store
        self.on_passkey = on_passkey
        self.events, self.devices, self.seen, self.secrets, self.known, self.hid = [], {}, {}, {}, {}, set()
        self.scanning, self.dirty, self.caps, self.repeat, self.busy, self.rest = False, False, False, None, None, {}
        self.step = ""
        if forget:
            try:
                os.remove(store)
                on_status("Forgot the keyboards and mice paired before.")
            except OSError:
                pass
        self._load()
        self.ble = bluetooth.BLE()
        self.ble.irq(self._irq)
        # active(True) restarts Bluetooth even when it's on, and a restart after another program ran
        # fails (EIO or ETIMEDOUT, see close): so only when it's off.
        if not self.ble.active():
            try:
                self.ble.active(True)
            except OSError as e:
                raise OSError("Bluetooth didn't start ({}). Reset the board (its RST button, or machine.reset()), then run this again.".format(e))
        try:
            self.ble.config(mtu=247)
            # The board shows a code (on the screen, or printed) for a keyboard that wants one typed;
            # devices that don't ask for one pair without ("Just Works").
            self.ble.config(bond=True, mitm=False, le_secure=True, io=_DISPLAY_ONLY)
            self.can_pair = hasattr(self.ble, "gap_pair")
        except (ValueError, OSError):
            self.can_pair = False

    # ── the bond store (Bluetooth's keys for each paired device) and the devices paired before ──
    def _load(self):
        try:
            with open(self.store) as f:
                d = json.load(f)
            for t, k, v in d.get("secrets", []):
                self.secrets[(t, binascii.unhexlify(k))] = binascii.unhexlify(v)
            for t, a, name, kinds in d.get("devices", []):
                self.known[binascii.unhexlify(a)] = (t, name, kinds)
        except (OSError, ValueError, TypeError):
            pass

    def _save(self):
        self.dirty = False
        try:
            with open(self.store, "w") as f:
                json.dump({"secrets": [[t, binascii.hexlify(k).decode(), binascii.hexlify(v).decode()] for (t, k), v in self.secrets.items()],
                           "devices": [[t, binascii.hexlify(a).decode(), name, kinds] for a, (t, name, kinds) in self.known.items()]}, f)
        except OSError as e:
            self.on_status("Couldn't save the pairing: {}".format(e))

    # ── events from Bluetooth: they arrive between other code, so they're only queued here ──
    # Everything is copied first: the tuple and the memoryviews in it are Bluetooth's (on the ESP32,
    # on its task's stack) and only valid during this call. Kept, they turn to garbage, and reading
    # one later crashes the board.
    def _irq(self, event, data):
        if event == _GET_SECRET:
            t, index, key = data
            if key is None:  # the index'th secret of this type
                mine = [v for (tt, _), v in self.secrets.items() if tt == t]
                return mine[index] if index < len(mine) else None
            return self.secrets.get((t, bytes(key)))
        if event == _SET_SECRET:
            t, key, value = data
            if value is None:
                self.secrets.pop((t, bytes(key)), None)
            else:
                self.secrets[(t, bytes(key))] = bytes(value)
            self.dirty = True
            return True
        if event == _SCAN_RESULT:
            addr_type, addr, adv_type, rssi, adv = data
            addr = bytes(addr)
            if adv_type == 4:  # a scan response: wanted for the name of a keyboard or mouse
                if addr not in self.hid:
                    return
            elif adv_type in (2, 3) or (addr not in self.known and _hid_kind(adv) is None):
                return  # not connectable, or not a keyboard or mouse: dropped here so adverts can't fill the memory
            else:
                self.hid.add(addr)
            data = (addr_type, addr, adv_type, rssi, bytes(adv))
        elif event in (_CONNECT, _DISCONNECT, _READ_RESULT, _NOTIFY):
            data = (data[0], data[1], bytes(data[2]))
        elif event == _SERVICE_RESULT:
            data = (data[0], data[1], data[2], _U(data[3]))
        elif event == _CHAR_RESULT:
            data = (data[0], data[1], data[2], data[3], _U(data[4]))
        elif event == _DESC_RESULT:
            data = (data[0], data[1], _U(data[2]))
        else:
            data = tuple(x for x in data)  # numbers only; tuple(data) would be the same tuple, not a copy
        if len(self.events) < 100:
            self.events.append((event, data))

    def _handle(self, event, data):
        if event == _SCAN_RESULT:
            addr_type, addr, adv_type, rssi, adv = data
            s = self.seen.get(addr)
            if s is None:
                s = self.seen[addr] = [addr_type, None, None, time.ticks_ms(), rssi]
            if adv:
                s[1] = _name(adv) or s[1]
                k = _hid_kind(adv)
                s[2] = k if k is not None else s[2]
            s[4] = rssi
        elif event == _SCAN_DONE:
            self.scanning = False
        elif event == _DISCONNECT:
            d = self.devices.pop(data[0], None)
            if d:
                if self.repeat and self.repeat[4] == d.conn:
                    self.repeat = None
                self.on_status("{} disconnected".format(d.name))
        elif event == _NOTIFY:
            d = self.devices.get(data[0])
            r = d.layouts.get(data[1], 0) if d and d.ready else 0
            if r is None:  # a report the map didn't get to (it was cut short): guessed from what it sends
                r = self._guess(d, data[1], data[2])
            if r:
                self._report(d, r, data[2])
        elif event == _CONNECT and data[0] not in self.devices:
            self._hang_up(data[0])  # a connection given up on, made after all

    def _hang_up(self, conn):
        try:
            self.ble.gap_disconnect(conn)
        except OSError:
            pass  # gone, or already going (EALREADY): either way it ends

    def _report(self, d, r, data):
        if "keys" in r:
            at, size, n = r["keys"]
            keys = [_bits(data, at + j * size, size) for j in range(n)]
            if 1 in keys:  # too many keys held at once
                return
            keys = [k for k in keys if k > 3]
            mods = _bits(data, r["mods"], 8) if "mods" in r else 0
            for k in keys:
                if k not in d.held:
                    if k == 0x39:
                        self.caps = not self.caps
                        self._leds()
                    key = key_name(k, mods, self.caps)
                    if key:
                        self.on_key(key, mods)
                        self.repeat = [k, key, mods, time.ticks_add(time.ticks_ms(), 500), d.conn] if k != 0x39 else None
            if self.repeat and self.repeat[4] == d.conn and self.repeat[0] not in keys:
                self.repeat = None
            d.held = keys
        if "x" in r or "buttons" in r:
            b = _bits(data, *r["buttons"]) if "buttons" in r else 0
            x, y, w = (_bits(data, *r[k]) if k in r else 0 for k in ("x", "y", "wheel"))
            self.on_mouse(b, x, y, w)

    def _guess(self, d, handle, data):
        """The layout of a report the map didn't get to. 8 bytes or more (unless it's a mouse): a
        keyboard's, read as a boot report. 3 to 8: a mouse's, in the usual layout its moves look most
        like over its first 50 reports. Anything else (a media key's 2 bytes, say) is left out."""
        n = len(data)
        if n >= 8 and d.hint != "mouse":
            self._is(d, "keyboard")
            r = d.layouts[handle] = _BOOT_KEYBOARD
            return r
        if not 3 <= n <= 8:
            return 0
        g = d.guesses.get(handle)
        if g is None:
            g = d.guesses[handle] = [0] + [[r, 0] for r in _pointer_layouts(n)]  # reports seen, then [layout, cost]
        g[0] += 1
        for e in g[1:]:
            e[1] += _cost(e[0], data)
        r = min(g[1:], key=lambda e: e[1])[0]
        if g[0] >= 50:
            d.layouts[handle] = r
            del d.guesses[handle]
        self._is(d, "mouse")
        return r

    def _is(self, d, kind):
        """What its reports show it is. A kind only taken from its advert or the bond store goes."""
        if d.hinted:
            d.kinds, d.hinted = set(), False
        if kind not in d.kinds:
            d.kinds.add(kind)
            k = self.known.get(d.addr)
            if k:
                self.known[d.addr], self.dirty = (k[0], k[1], sorted(d.kinds)), True

    def _leds(self):
        for d in self.devices.values():
            if d.leds and "keyboard" in d.kinds:  # a mouse's output report may be something else
                try:
                    self.ble.gattc_write(d.conn, d.leds, bytes((2 if self.caps else 0,)), 0)  # bit 1: Caps Lock
                except OSError:
                    pass

    # ── connecting: one request at a time, handling other events while it waits ──
    def _until(self, d, done, ms, results=()):
        got, start = [], time.ticks_ms()
        while True:
            while self.events:
                event, data = self.events.pop(0)
                if data[0] == d.conn and event in results:
                    got.append(data)
                elif data[0] == d.conn and event == done:
                    return got, data
                else:
                    self._handle(event, data)
            if d.conn not in self.devices:
                raise OSError("it disconnected")
            if time.ticks_diff(time.ticks_ms(), start) > ms:
                raise OSError("no answer")
            time.sleep_ms(5)

    def _connect(self, addr, addr_type, name, hint=""):
        self._scan(False)
        self.busy, self.step = name, "connecting"
        self.on_status("Connecting to {}".format(name))
        self.ble.gap_connect(addr_type, addr, 4000)
        start, conn = time.ticks_ms(), None
        while conn is None:
            while self.events and conn is None:
                event, data = self.events.pop(0)
                if event == _CONNECT and data[2] == addr:
                    conn = data[0]
                elif event == _DISCONNECT and data[1] == 0xFF:  # how a connection that failed is told
                    raise OSError("no answer")
                else:
                    self._handle(event, data)
            if conn is None:
                if time.ticks_diff(time.ticks_ms(), start) > 6000:
                    self.ble.gap_connect(None)
                    raise OSError("no answer")
                time.sleep_ms(5)
        d = self.devices[conn] = _Device(conn, addr_type, addr, name)
        d.hint = hint
        try:
            self._setup(d)
        except Exception:
            self.devices.pop(conn, None)
            self._hang_up(conn)  # never in the way of the reason
            raise
        return d

    def _setup(self, d):
        ble, c = self.ble, d.conn
        if self.can_pair:
            self.step = "pairing"
            try:
                ble.gap_pair(c)
            except OSError:
                pass  # it asked to pair first (EALREADY): that's under way
            self._pair(d)
            if self.dirty:
                self._save()
        self.step = "finding its keys and buttons"
        try:
            ble.gattc_exchange_mtu(c)  # longer reads, for the report map
            self._until(d, _MTU, 3000)
        except OSError:
            if c not in self.devices:
                raise
        ble.gattc_discover_services(c, _HID)
        found, _ = self._until(d, _SERVICE_DONE, 5000, (_SERVICE_RESULT,))
        if not found:
            raise OSError("it isn't a keyboard or mouse")
        ble.gattc_discover_characteristics(c, found[0][1], found[0][2])
        chars, _ = self._until(d, _CHAR_DONE, 5000, (_CHAR_RESULT,))
        find = lambda u: [ch for ch in chars if ch[4] == u]
        boot = [(ch, _BOOT_KEYBOARD) for ch in find(_BOOT_KEYS)] + [(ch, _BOOT_POINTER) for ch in find(_BOOT_MOUSE)]
        covers = set("keyboard" if layout is _BOOT_KEYBOARD else "mouse" for _, layout in boot)
        # Only when the boot reports cover it: each can notify (a mouse listed a Boot Mouse report
        # that can't, and went on sending its own reports anyway), and what it advertised being is there.
        if boot and find(_PROTOCOL) and all(ch[3] & 0x10 for ch, _ in boot) and (not d.hint or d.hint in covers):
            # Boot protocol: the simple fixed reports every keyboard and mouse that has it sends.
            ble.gattc_write(c, find(_PROTOCOL)[0][2], b"\x00", 0)
            for ch, layout in boot:
                self._subscribe(d, ch, layout)
            leds = find(_BOOT_LEDS)
            d.leds = leds[0][2] if leds else None
        else:
            # Report protocol: what the reports hold is in the report map.
            layouts = {}
            if find(_REPORT_MAP):
                layouts = parse_report_map(self._read(d, find(_REPORT_MAP)[0][2]))
            for ch in find(_REPORT):
                ref = [h for h, u in self._descriptors(d, ch) if u == _REPORT_REF]
                rid, kind = self._read(d, ref[0])[:2] if ref else (0, 1)
                layout = layouts.get(rid)  # None: the map was cut short before it
                if kind == 1 and ch[3] & 0x10 and layout != {}:  # an input report that notifies (and holds keys or moves)
                    self._subscribe(d, ch, layout)
                elif kind == 2 and not d.leds:  # the keyboard's lights
                    d.leds = ch[2]
        for r in d.layouts.values():
            d.kinds.update(("keyboard",) if r and "keys" in r else ("mouse",) if r and "x" in r else ())
        if not d.kinds and d.hint:  # its reports are past where the map was cut: what it advertised being
            d.kinds.add(d.hint)
            d.hinted = True
        if not d.layouts:
            raise OSError("it sends no reports")
        d.ready = True
        self._leds()

    def _pair(self, d):
        """Waits until the link is encrypted. A keyboard that wants a code typed on it gets one: the
        board picks six digits and offers them until Bluetooth takes them, which it does once pairing
        reaches that step (before, it refuses them and nothing changes). Offered, not answered:
        MicroPython 1.29 doesn't pass the passkey event on when the board connected (micropython#17805)."""
        code, start, offered, wait = None, time.ticks_ms(), 0, 30000
        pick = int.from_bytes(os.urandom(4), "big") % 1000000
        while True:
            while self.events:
                event, data = self.events.pop(0)
                if event == _ENCRYPTION and data[0] == d.conn:
                    if data[1]:
                        return
                    if code is not None:
                        raise OSError("pairing failed: the code wasn't typed, or not the one shown")
                    if _short_of_memory():
                        raise OSError("pairing failed: Bluetooth is short of memory. Reset the board, then pair it first")
                    if d.addr in self.known:
                        raise OSError("pairing failed: it no longer takes the keys this board kept. Forget it here, then pair it again")
                    raise OSError("pairing failed: put it in pairing mode again (often: hold its connect key until the light blinks fast)")
                if event == _PASSKEY and data[0] == d.conn:
                    offered = time.ticks_ms()  # a firmware that tells: offer the code now
                else:
                    self._handle(event, data)
            if d.conn not in self.devices:
                raise OSError("it hung up before the code was typed" if code is not None else "it hung up while pairing")
            now = time.ticks_ms()
            if code is None and time.ticks_diff(now, offered) >= 0:
                offered = time.ticks_add(now, 100)
                try:
                    self.ble.gap_passkey(d.conn, _SHOW_CODE, pick)
                except (OSError, AttributeError):
                    pass  # not at that step (or no code needed)
                else:
                    code, start, wait = "{:06d}".format(pick), now, 60000  # time to type it
                    self.on_status("{} wants a code: type {} on it, then Enter".format(d.name, code))
                    if self.on_passkey:
                        self.on_passkey(d.name, code)
            if time.ticks_diff(now, start) > wait:
                raise OSError("no code was typed" if code is not None else "pairing took too long")
            time.sleep_ms(5)

    def _read(self, d, handle):
        self.ble.gattc_read(d.conn, handle)
        got, done = self._until(d, _READ_DONE, 5000, (_READ_RESULT,))
        if done[2]:
            raise OSError("couldn't read it (error {})".format(done[2]))
        return b"".join(r[2] for r in got)

    def _descriptors(self, d, ch):
        if ch[1] <= ch[2]:
            return []  # nothing after its value
        # NimBLE takes the value handle and looks after it (one past it skips the first descriptor,
        # and with only one, start > end: EINVAL).
        self.ble.gattc_discover_descriptors(d.conn, ch[2], ch[1])
        got, _ = self._until(d, _DESC_DONE, 5000, (_DESC_RESULT,))
        return [(h, u) for _, h, u in got]

    def _subscribe(self, d, ch, layout):
        cccd = [h for h, u in self._descriptors(d, ch) if u == _CCCD]
        if cccd:
            self.ble.gattc_write(d.conn, cccd[0], b"\x01\x00", 1)  # notifications on
            _, done = self._until(d, _WRITE_DONE, 5000)
            if done[2]:
                raise OSError("it refused notifications (error {})".format(done[2]))
            d.layouts[ch[2]] = layout

    def _scan(self, on):
        if on and not self.scanning:
            try:
                # Without a device it listens all the time; with one, a third of the time.
                self.ble.gap_scan(0, 30000 if not self.devices else 90000, 30000, True)
            except OSError:
                pass  # still stopping the last scan: try again next time
            else:
                self.scanning = True
        elif not on and self.scanning:
            self.ble.gap_scan(None)
            self.scanning = False

    def kinds(self):
        k = set()
        for d in self.devices.values():
            k.update(d.kinds)
        return k

    def poll(self):
        """Handles what arrived, connects to a keyboard or mouse that turned up, repeats a held key."""
        while self.events:
            self._handle(*self.events.pop(0))
        if self.dirty:
            self._save()
        now = time.ticks_ms()
        if self.repeat and time.ticks_diff(now, self.repeat[3]) >= 0:
            self.repeat[3] = time.ticks_add(now, 40)
            self.on_key(self.repeat[1], self.repeat[2])
        have = self.kinds()
        if len(self.devices) >= 2 or {"keyboard", "mouse"} <= have:
            self._scan(False)
            return
        self._scan(True)
        for addr, (addr_type, name, kind, first, rssi) in list(self.seen.items()):
            if time.ticks_diff(now, self.rest.get(addr, now)) < 0 or any(d.addr == addr for d in self.devices.values()):
                continue
            known = self.known.get(addr)
            if known:
                name, kinds = known[1], set(known[2]) | ({kind} if kind else set())
            elif kind is None or (self.only and self.only not in (name or "").lower()):
                continue
            elif name is None and time.ticks_diff(now, first) < 500:
                continue  # its name may follow in the scan response
            else:
                kinds = {kind} if kind else set()
            if kinds and kinds <= have:
                continue  # one of each: a second keyboard (or mouse) waits, a keyboard-and-mouse doesn't
            name = name or _addr_text(addr)
            del self.seen[addr]
            try:
                d = self._connect(addr, addr_type, name, kind or (known[2][0] if known and len(known[2]) == 1 else ""))
            except Exception as e:
                self.rest[addr] = time.ticks_add(time.ticks_ms(), 10000)  # not again for 10 s
                bt = isinstance(e, OSError) and e.args and isinstance(e.args[0], int)  # Bluetooth's own error: say where
                self.on_status("{}: {}{}".format(name, e, " (while {})".format(self.step) if bt else ""))
            else:
                # Kinds not known yet (its reports will tell): what was saved stays until then.
                self.known[addr] = (addr_type, name, sorted(d.kinds) or (known[2] if known else []))
                self._save()
                what = " and ".join(sorted(d.kinds))
                self.on_status("{} {}{}".format("Back:" if known else "Paired with", name, " ({})".format(what) if what else ""))
            finally:
                self.busy = None
            return

    def close(self):
        self._scan(False)
        for c in list(self.devices):
            try:
                self.ble.gap_disconnect(c)
            except OSError:
                pass
        time.sleep_ms(200)
        if self.dirty:
            self._save()
        # Bluetooth stays on, for the next run to use as it is. Off, its memory goes back to the heap,
        # which MicroPython 1.29 grows into (the last program's objects stay after Stop): starting it
        # again then fails with EIO or ETIMEDOUT.
        self.ble.irq(None)
# ── end of the Bluetooth part ──


oled = open_oled()
W, H = 128, HEIGHT
ROWS = (H - 12) // 8  # lines of text under the title bar
lines, para, scroll = [""], "", 0
pointer, buttons = [W // 2, H // 2], 0
note, note_until, dirty = "", 0, True
ARROW = ("X", "XX", "XXX", "XXXX", "XXXXX", "XX", "X X")  # the mouse pointer
DOTS = [(x, y) for y, row in enumerate(ARROW) for x, c in enumerate(row) if c == "X"]
RIM = sorted({(x + i, y + j) for x, y in DOTS for i in (-1, 0, 1) for j in (-1, 0, 1)} - set(DOTS))


def status(text):
    global note, note_until, dirty
    print(text)
    note, note_until, dirty = text, time.ticks_add(time.ticks_ms(), 3000), True


def on_key(key, mods):
    global para, scroll, dirty
    scroll, dirty = 0, True
    if key == "\n":
        print("typed:", para)
        para = ""
        lines.append("")
    elif key == "\b":
        para = para[:-1]
        if lines[-1]:
            lines[-1] = lines[-1][:-1]
        elif len(lines) > 1:
            lines.pop()
    elif key == "\x1b":  # Esc clears the screen
        lines[:] = [""]
    elif len(key) == 1 and not mods & (CTRL | ALT | GUI):
        key = "    " if key == "\t" else key
        para += key
        for c in key:
            if len(lines[-1]) == W // 8:
                lines.append("")
            lines[-1] += c
    else:
        print("key:", ("Ctrl+" if mods & CTRL else "") + ("Alt+" if mods & ALT else "") + ("Win+" if mods & GUI else "") + key)
    del lines[:-50]  # keep the last 50 lines


def on_mouse(b, dx, dy, wheel):
    global buttons, scroll, dirty
    pointer[0] = min(max(pointer[0] + dx, 0), W - 1)
    pointer[1] = min(max(pointer[1] + dy, 0), H - 1)
    for bit, name in ((1, "left"), (2, "right"), (4, "middle")):
        if b & bit and not buttons & bit:
            print("click: {} at {}, {}".format(name, pointer[0], pointer[1]))
    buttons = b
    if wheel:  # the wheel scrolls back through the text
        scroll = min(max(scroll - wheel, 0), max(len(lines) - ROWS, 0))
    dirty = True


def big(text, x, y, scale=2):
    """Text drawn twice the size: each character drawn small, then copied pixel by pixel."""
    g = framebuf.FrameBuffer(bytearray(8), 8, 8, framebuf.MONO_VLSB)
    for i, c in enumerate(text):
        g.fill(0)
        g.text(c, 0, 0, 1)
        for yy in range(8):
            for xx in range(8):
                if g.pixel(xx, yy):
                    oled.fill_rect(x + (8 * i + xx) * scale, y + yy * scale, scale, scale, 1)


def on_passkey(name, code):
    """The code to type on the keyboard, drawn at once: pairing waits for it."""
    global dirty
    oled.fill(0)
    if H >= 64:
        oled.text("Type on keyboard", 0, 4)
        big(code, (W - 96) // 2, 22)
        oled.text("then Enter", (W - 80) // 2, 48)
    else:
        big(code, (W - 96) // 2, 0)
        oled.text("then Enter", (W - 80) // 2, 22)
    oled.show()
    dirty = True


def draw(now):
    oled.fill(0)
    oled.fill_rect(0, 0, W, 10, 1)
    kinds = host.kinds()
    marks = ("A" if host.caps else "") + ("K" if "keyboard" in kinds else "") + ("M" if "mouse" in kinds else "")
    title = note if time.ticks_diff(note_until, now) > 0 else ("Connecting..." if host.busy else "BT keyboard")
    oled.text(title[: 15 - len(marks)], 1, 1, 0)
    oled.text(marks, W - 8 * len(marks), 1, 0)
    if not host.devices and lines == [""]:
        hint = ("Put a keyboard", "or a mouse in", "pairing mode.") if ROWS >= 3 else ("Pair a keyboard", "or a mouse.")
        for i, s in enumerate(hint):
            oled.text(s, 0, 12 + 8 * i + (12 if ROWS >= 5 else 0))
    else:
        view = lines[max(0, len(lines) - ROWS - scroll) : len(lines) - scroll]
        for i, s in enumerate(view):
            oled.text(s, 0, 12 + 8 * i)
        if not scroll and now // 500 % 2:  # the caret blinks
            oled.fill_rect(8 * len(view[-1]), 12 + 8 * (len(view) - 1) + 7, 7, 1, 1)
    if "mouse" in kinds:
        x, y = pointer
        for i, j in RIM:
            oled.pixel(x + i, y + j, 0)
        for i, j in DOTS:
            oled.pixel(x + i, y + j, 1)
    oled.show()


host = HidHost(on_key, on_mouse, status, DEVICE_NAME, FORGET, on_passkey=on_passkey)
print("Looking for Bluetooth keyboards and mice{}. Put one in pairing mode. Stop ends it.".format(
    ' named "{}"'.format(DEVICE_NAME) if DEVICE_NAME else ""))
for t, name, kinds in host.known.values():
    print("Paired before: {} ({}): it reconnects when it wakes up".format(name, " and ".join(kinds)))
drawn = blink = 0
try:
    while True:
        host.poll()
        now = time.ticks_ms()
        if now // 500 != blink or (note and time.ticks_diff(note_until, now) <= 0):
            blink, dirty = now // 500, True
            if time.ticks_diff(note_until, now) <= 0:
                note = ""
        if dirty and time.ticks_diff(now, drawn) >= 40:  # at most 25 pictures a second
            draw(now)
            drawn, dirty = now, False
        time.sleep_ms(10)
except KeyboardInterrupt:
    pass
finally:
    host.close()
    oled.fill(0)
    oled.show()
    oled.off()
    print("Disconnected. Screen cleared and off.")
