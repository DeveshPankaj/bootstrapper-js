"""Runs an ESP Workbench MicroPython example under CPython with stand-ins for the MicroPython
modules it uses (machine, esp32, network, bluetooth, espnow, …), on a virtual clock.

    python3 -I testing/scripts/lib/micropython-sim.py <example.py> [CHIP] [STEPS] [REQUESTS.json]

Every sleep (and every blocking wait) spends a step; when STEPS run out it raises
KeyboardInterrupt once, as Stop does on a board (a program that swallows it is stopped again
2000 steps later). Prints one JSON object: ok, error (a traceback),
out (what the example printed), adverts (each gap_advertise call), deepsleep (ms or null), files
(what it wrote: its "/" is a temporary folder) and sent (ESP-NOW messages). I2C has an OLED at
0x3C (and a plain device at 0x76): oled has its commands, RAM (8 pages of 132 columns, hex) and a
picture of the RAM each time time passed and it had changed (shots, the last 60); texts has every
framebuf text() call. framebuf draws with MicroPython's own 8x8 font.
REQUESTS.json is a list of raw HTTP requests (base64): a listening socket's accept() hands them
out one by one, and what the example answers comes back in responses (base64, in order). A socket
with a callback (setsockopt(SOL_SOCKET, 20, f), as WebREPL uses) gets them after the example
returns, the way the board calls it while it waits; webrepl.start/stop are recorded in webrepl.
A board that joins HomeNet (any password) reaches a small internet: DNS for example.com and
github.com, pings to the router (192.168.1.1), 8.8.8.8 and those hosts, and their web pages over
HTTP and HTTPS (ssl), read in small pieces. Nothing answers before it joins.
Bluetooth as the central (the board connecting to keyboards and mice, HID over GATT): PEERS are a
keyboard in pairing mode (boot protocol; it types KEYBOARD_SCRIPT, sleeps, wakes and types
again), a mouse (a report map with 16-bit X / Y; MOUSE_SCRIPT) and a beacon to ignore. Pairing
stores the keys through the IRQ's secret events. As in MicroPython 1.29's central role, the
passkey event never reaches Python: a code is offered with gap_passkey, which Bluetooth refuses
(EINVAL) until pairing reaches that step. As on the ESP32, an IRQ's data tuple and its memoryviews
are only valid during the handler call: reading a kept one later raises Crash (the board's Guru
Meditation). BLE() is one object, as in MicroPython, and active(True) restarts Bluetooth even when
it's on (mp_bluetooth_init deinits first): on a board that ran a program before, that restart fails
with ETIMEDOUT, so a restart here always raises it. ble has the scans, connects, pairings, passkeys
(codes taken), writes and LED reports.
Environment: UPY_SIM_BOARD, a folder put on the board's "/" first (a package such as minios/,
importable; only files the run changed come back in files); UPY_SIM_STDIN, what's typed on the
USB terminal (sys.stdin and select.poll); UPY_SIM_KEYS, the keyboard's script instead (text and
{ENTER}, {ESC}, {UP}, {F5}, {CTRL+S}, …); UPY_SIM_MOUSE, the mouse's ("dx,dy[,buttons[,wheel]]"
moves; empty keeps it still). Each takes {WAIT ms} marks, in virtual milliseconds.
UPY_SIM_KEYBOARD=passkey makes the keyboard one that wants a code typed (MITM, like most real
ones): it asks to pair as soon as it connects (so gap_pair says EALREADY), pairing fails without a
code shown (io 3) or none taken within 30 s, and then it hangs up (gap_disconnect meanwhile says
EALREADY). passkey-wrong: the user types another code. UPY_SIM_BLE_ON=1: Bluetooth is already on
when the run starts, as a run before (stopped) left it. UPY_SIM_MOUSE_KIND=quirky makes the mouse
one like a real cheap one: MTU 23 (so one read gets 22 bytes of its report map), a Boot Mouse
report that can't notify next to a Boot Keyboard one that can, the protocol mode ignored (it
always sends its report 1), and moves in 12 bits (6-byte reports). UPY_SIM_WIFI_MEM=late: Wi-Fi
turned on while Bluetooth is on fails with "WiFi Out of Memory", a stand-in for a real C3 whose
Python heap has grown into the memory Wi-Fi needs (Mini OS's scan did that before it turned Wi-Fi
on first). UPY_SIM_RADIO_MEM=tight models the memory outside the Python heap on a real C3 with
both radios on (what esp32.idf_heap_info reports, measured): 47 KB, of which compiling a board
module over 20 KB (Mini OS's hid.py) leaves 6 KB; a _thread stack holds its size meanwhile (Mini
OS's reserve) until the thread's lock is released. Under 8 KB a new pairing fails at once (an
encryption update, not encrypted), under 2 KB I2C finds nothing. result["radio"] has the free
memory's low point, and each reserve (bytes, held at, let go at, in virtual ms).
machine.RTC().datetime(...) sets the clock that time.time() reads.
On the ESP32-S2 and S3, machine.USBDevice is there, with a computer on the other end of the USB
cable: after active(True) it resets the device, opens every interface past the built-in ones
(open_itf_cb), reads each HID interface's report descriptor, sends SET_IDLE (and a keyboard its
lights, SET_REPORT), polls interrupt IN endpoints once each time time passes (xfer_cb), and decodes
boot keyboard and mouse reports: result["usb"] has the interfaces, typed (text, {ENTER}-style
names for other keys, {CTRL+C} with modifiers), the mouse (x, y, wheel, clicks), the lights it sent
(Caps Lock toggles when Caps Lock is typed, as a computer does), errors (a configuration a computer
wouldn't take) and restored (the built-in serial port back at the end). UPY_SIM_USB=unplugged: no
computer on that port.

The stand-ins encode what the examples expect of MicroPython 1.29 on the ESP32 port; they catch
Python mistakes (names, formats, logic) and let tests check the Bluetooth payloads. They don't
prove the real modules behave the same: test-esp-workbench-hw.mjs runs examples on a real board.
Used by testing/unit/esp-workbench.test.ts.
"""
import asyncio as _asyncio
import calendar as _calendar
import builtins
import importlib.abc as _abc
import importlib.util as _imputil
import math as _math
import shutil as _shutil
import io
import json
import os as _os
import sys
import tempfile
import time as _time
import traceback
import types

path = sys.argv[1]
CHIP = sys.argv[2] if len(sys.argv) > 2 else "ESP32C3"
steps = [int(sys.argv[3]) if len(sys.argv) > 3 else 40]
clock = [0]  # virtual milliseconds
root = tempfile.mkdtemp(prefix="upy-sim-")
result = {"ok": False, "error": None, "out": "", "adverts": [], "deepsleep": None, "files": {}, "sent": [], "responses": [], "reset": False, "webrepl": None}
requests = []
if len(sys.argv) > 4:
    import base64 as _b64
    with open(sys.argv[4]) as _f:
        requests = [_b64.b64decode(r) for r in json.load(_f)]


class _Stop(BaseException):
    pass


on_spend = []  # called whenever time passes (the OLED stand-in takes its pictures then)


def spend(ms):
    for f in on_spend:
        f()
    clock[0] += int(ms)
    steps[0] -= 1
    # Stop raises KeyboardInterrupt once, as on a board, so cleanup (finally:) can take its time;
    # a program that swallows it is stopped again after 2000 more steps, and then at every step.
    if steps[0] == -1 or steps[0] < -2000:
        raise KeyboardInterrupt


def mod(name, **attrs):
    m = types.ModuleType(name)
    m.__dict__.update(attrs)
    sys.modules[name] = m
    return m


def real(p):
    if not isinstance(p, str) or not p.startswith("/"):
        raise OSError(2, "ENOENT")
    return _os.path.join(root, p.lstrip("/"))


# ── time, gc, os ───────────────────────────────────────────────────────────────────────────
EPOCH = 1767225600  # 2026-01-01, as if the clock had been set
rtc_set = [0]  # seconds machine.RTC().datetime() moved the clock by
_now = lambda: EPOCH + rtc_set[0] + clock[0] // 1000
_tm = lambda t=None: tuple(_time.gmtime(_now() if t is None else t))[:8]
mod("time",
    sleep=lambda s: spend(s * 1000), sleep_ms=lambda ms: spend(ms), sleep_us=lambda us: spend(us / 1000),
    ticks_ms=lambda: clock[0], ticks_us=lambda: clock[0] * 1000, ticks_add=lambda a, b: a + b, ticks_diff=lambda a, b: a - b,
    time=_now, localtime=_tm, gmtime=_tm, mktime=lambda t: _calendar.timegm(tuple(t[:6]) + (0, 0, 0)))
mod("gc", collect=lambda: None, mem_free=lambda: 151552, mem_alloc=lambda: 40960)
Uname = types.SimpleNamespace
mod("os",
    uname=lambda: Uname(sysname="esp32", nodename="esp32", release="1.29.0", version="v1.29.0 on 2026-01-01",
                        machine=("Generic ESP32 module with ESP32" if CHIP == "ESP32" else "{} module with {}".format(CHIP, CHIP.replace("ESP32", "ESP32-")))),  # as real boards say
    statvfs=lambda p: (4096, 4096, 352, 300, 300, 0, 0, 0, 0, 255),
    stat=lambda p: tuple(_os.stat(real(p)))[:7] + (0, 0, 0),
    remove=lambda p: _os.remove(real(p)),
    rename=lambda a, b: _os.rename(real(a), real(b)),
    mkdir=lambda p: _os.mkdir(real(p)),
    rmdir=lambda p: _os.rmdir(real(p)),
    listdir=lambda p="/": sorted(_os.listdir(real(p))),
    urandom=lambda n: _os.urandom(n),
    ilistdir=lambda p="/": [(n, 0x4000 if _os.path.isdir(_os.path.join(real(p), n)) else 0x8000, 0, 0) for n in sorted(_os.listdir(real(p)))])
with open(real("/boot.py"), "w") as f:
    f.write("# This file is executed on every boot\n")
_open = builtins.open
sim_builtins = dict(builtins.__dict__)
sim_builtins["open"] = lambda p, mode="r", *a, **k: _open(real(p), mode, *a, **k)

# ── machine, esp, esp32 ────────────────────────────────────────────────────────────────────
class Pin:
    IN, OUT, OPEN_DRAIN, PULL_UP, PULL_DOWN, IRQ_FALLING, IRQ_RISING = 1, 3, 7, 2, 1, 2, 1

    def __init__(self, n, mode=None, pull=None, value=None):
        self.n, self.mode, self.v = n, mode, 1 if pull == Pin.PULL_UP else 0

    def value(self, v=None):
        if v is None:
            return self.v
        self.v = 1 if v else 0

    def irq(self, handler=None, trigger=None):
        return None

    def __call__(self, v=None):
        return self.value(v)


class PWM:
    def __init__(self, pin, freq=None, duty_u16=None):
        self.pin = pin

    def freq(self, f=None):
        return 1000

    def duty_u16(self, d=None):
        assert d is None or 0 <= d <= 65535, d

    def deinit(self):
        pass


class ADC:
    ATTN_0DB, ATTN_2_5DB, ATTN_6DB, ATTN_11DB = 0, 1, 2, 3

    def __init__(self, pin, atten=None):
        self.k = 0

    def read_u16(self):
        self.k += 1
        return (self.k * 1777) % 65536

    def read_uv(self):
        return 1650000


OLED_ARGS = {0x20: 1, 0x21: 2, 0x22: 2, 0x81: 1, 0x8D: 1, 0xA8: 1, 0xAD: 1, 0xD3: 1, 0xD5: 1, 0xD9: 1, 0xDA: 1, 0xDB: 1}


class Oled:
    # An SSD1306 / SH1106 controller: 8 pages of 132 columns (an SSD1306 shows columns 0-127, an
    # SH1106 2-129). It decodes the control bytes (Co, D/C), commands with their arguments, page and
    # column addresses, and data, and keeps a picture of its RAM each time time passes and it changed.
    def __init__(self):
        self.ram = [bytearray(132) for _ in range(8)]
        self.page = self.col = 0
        self.on, self.mode, self.cmds, self.pending, self.shots, self.last = False, 2, [], [], [], None
        on_spend.append(self.shoot)

    def write(self, data):
        data, i = bytes(data), 0
        while i < len(data):
            ctrl = data[i]
            chunk = data[i + 1:i + 2] if ctrl & 0x80 else data[i + 1:]  # Co: one byte, then another control byte
            i += 1 + len(chunk)
            for b in chunk:
                self.data(b) if ctrl & 0x40 else self.command(b)

    def command(self, b):
        if self.pending:
            self.pending.append(b)
            if len(self.pending) == 1 + OLED_ARGS[self.pending[0]]:
                self.cmds.append(self.pending)
                if self.pending[0] == 0x20:
                    self.mode = self.pending[1]
                self.pending = []
            return
        if b in OLED_ARGS:
            self.pending = [b]
            return
        self.cmds.append([b])
        if b in (0xAE, 0xAF):
            self.on = b == 0xAF
        elif 0xB0 <= b <= 0xB7:
            self.page = b & 7
        elif b <= 0x0F:
            self.col = (self.col & 0xF0) | b
        elif b <= 0x1F:
            self.col = (self.col & 0x0F) | (b & 0x0F) << 4

    def data(self, b):
        self.ram[self.page][self.col % 132] = b
        self.col += 1
        if self.mode == 0 and self.col >= 128:  # horizontal addressing goes on to the next page
            self.col, self.page = 0, (self.page + 1) % 8
        else:
            self.col %= 132

    def shoot(self):
        state = (self.on, b"".join(self.ram))
        if state != self.last:
            self.last = state
            self.shots = (self.shots + [{"t": clock[0], "on": self.on, "ram": state[1].hex()}])[-60:]

    def report(self):
        self.shoot()
        return {"on": self.on, "cmds": self.cmds, "ram": b"".join(self.ram).hex(), "shots": self.shots}


class I2CDevice:
    def write(self, data):
        pass


I2C_DEVICES = {0x3C: Oled(), 0x76: I2CDevice()}


class I2C:
    def __init__(self, bus, sda=None, scl=None, freq=400000):
        assert sda is not None and scl is not None

    def scan(self):
        return [] if radio_short(2048) else sorted(I2C_DEVICES)  # no memory for the I2C driver: nothing answers

    def writeto(self, addr, buf, stop=True):
        if addr not in I2C_DEVICES or radio_short(2048):
            raise OSError(19, "ENODEV")  # what the ESP32 port raises when nothing acknowledges
        I2C_DEVICES[addr].write(buf)
        return len(buf)

    def writevto(self, addr, vector, stop=True):
        return self.writeto(addr, b"".join(bytes(v) for v in vector), stop)


class TouchPad:
    def __init__(self, pin):
        assert CHIP in ("ESP32", "ESP32S2", "ESP32S3"), "no touch on " + CHIP

    def read(self):
        return 30000


class RTC:
    mem = b""

    def datetime(self, t=None):  # (year, month, day, weekday, hours, minutes, seconds, subseconds)
        if t is None:
            n = _time.gmtime(_now())
            return (n[0], n[1], n[2], n[6], n[3], n[4], n[5], 0)
        rtc_set[0] = _calendar.timegm((t[0], t[1], t[2], t[4], t[5], t[6], 0, 0, 0)) - EPOCH - clock[0] // 1000

    def memory(self, b=None):
        if b is None:
            return RTC.mem
        RTC.mem = bytes(b)


def deepsleep(ms=0):
    result["deepsleep"] = ms
    raise _Stop


def reset():
    result["reset"] = True
    raise _Stop


mod("machine", Pin=Pin, PWM=PWM, ADC=ADC, I2C=I2C, SoftI2C=I2C, TouchPad=TouchPad, RTC=RTC,
    freq=lambda f=None: 160000000, unique_id=lambda: b"\x24\x6f\x28\x1a\x2b\x3c", reset_cause=lambda: 1,
    wake_reason=lambda: 0, deepsleep=deepsleep, reset=reset, lightsleep=lambda ms=0: spend(ms),
    PWRON_RESET=1, HARD_RESET=2, WDT_RESET=3, DEEPSLEEP_RESET=4, SOFT_RESET=5)
mod("esp", flash_size=lambda: 4 * 1024 * 1024)
esp32 = mod("esp32", Partition=type("Partition", (), {"RUNNING": 1, "__init__": lambda s, k: None,
                                                       "info": lambda s: (0, 0, 0x10000, 0x1F0000, "factory", False)}))
# The memory outside the Python heap, where the radios get theirs (UPY_SIM_RADIO_MEM=tight); None: plenty.
RADIO = {"free": 47 * 1024 if _os.environ.get("UPY_SIM_RADIO_MEM") == "tight" else None, "low": None, "reserves": []}


def radio_take(n):
    RADIO["free"] -= n
    RADIO["low"] = RADIO["free"] if RADIO["low"] is None else min(RADIO["low"], RADIO["free"])


def radio_short(n):
    return RADIO["free"] is not None and RADIO["free"] < n


esp32.HEAP_DATA, esp32.HEAP_EXEC = 4, 1
esp32.idf_heap_info = lambda caps: [(126272, f, f, f) for f in [RADIO["free"] if RADIO["free"] is not None else 40960]]
if CHIP == "ESP32":
    esp32.raw_temperature = lambda: 113
else:
    esp32.mcu_temperature = lambda: 41

# ── neopixel, dht ──────────────────────────────────────────────────────────────────────────
class NeoPixel:
    def __init__(self, pin, n):
        self.px = [(0, 0, 0)] * n

    def __setitem__(self, i, v):
        assert len(v) == 3 and all(0 <= c <= 255 and int(c) == c for c in v), v
        self.px[i] = v

    def fill(self, v):
        self.px = [v] * len(self.px)

    def write(self):
        pass


mod("neopixel", NeoPixel=NeoPixel)
DHT = type("DHT", (), {"__init__": lambda s, p: None, "measure": lambda s: None, "temperature": lambda s: 21.5, "humidity": lambda s: 40.0})
mod("dht", DHT11=DHT, DHT22=DHT)

# ── framebuf (MONO_VLSB, as the OLED drivers use) ──────────────────────────────────────────
# MicroPython's 8x8 font for characters 32-127, 8 bytes each, one per column, top row in bit 0
# (extmod/font_petme128_8x8.h, MIT licence, Copyright (c) 2013, 2014 Damien P. George).
FONT = bytes.fromhex(
    "00000000000000000000004f4f0000000007070000070700147f7f14147f7f1400242e6b6b3a1200006333180c666300"
    "00327f4d4d777250000000040603010000001c3e63410000000041633e1c0000082a3e1c1c3e2a080008083e3e080800"
    "000080e0600000000008080808080800000000606000000000406030180c0602003e7f49457f3e000040447f7f404000"
    "00627351494f460000226349497f360000181814167f7f1000276745457d3900003e7f49497b3200000303797d070300"
    "00367f49497f360000266f49497f3e000000002424000000000080e46400000000081c36634141000014141414141400"
    "00414163361c080000020351590f0600003e7f414d4f2e00007c7e0b0b7e7c00007f7f49497f3600003e7f4141632200"
    "007f7f41633e1c00007f7f4949414100007f7f0909010100003e7f41497b3a00007f7f08087f7f000000417f7f410000"
    "002060417f3f0100007f7f1c36634100007f7f4040404000007f7f060c067f7f007f7f0e1c7f7f00003e7f41417f3e00"
    "007f7f09090f0600001e3f21617f5e00007f7f19396f460000266f49497b32000001017f7f010100003f7f40407f3f00"
    "001f3f60603f1f00007f7f3018307f7f0063771c1c77630000070f78780f0700006171594d47430000007f7f41410000"
    "0002060c18306040000041417f7f000000080c06060c0800c0c0c0c0c0c0c0c0000001030604000000207454547c7800"
    "007f7f44447c380000387c44446c280000387c44447f7f0000387c54545c580000087e7f090302000098bca4a4fc7c00"
    "007f7f04047c78000000007d7d0000000040c08080fd7d00007f7f30386c44000000417f7f400000007c7c1830187c7c"
    "007c7c04047c780000387c44447c380000fcfc24243c180000183c2424fcfc00007c7c04040c080000485c5454742000"
    "04043f7f44642000003c7c40407c3c00001c3c60603c1c00001c7c3018307c1c00446c38386c4400009cbca0a0fc7c00"
    "004464745c4c44000008083e77414100000000ffff000000004141773e0808000002030103020301aa55aa55aa55aa55"
)
texts = []  # every text() call: [string, x, y, buffer width, buffer height, character width, height]


class FrameBuffer:
    def __init__(self, buf, width, height, fmt, stride=None):
        assert fmt == 0, "only MONO_VLSB here"
        assert len(buf) >= ((height + 7) // 8) * width, "buffer too small"
        self._buf, self._w, self._h = buf, width, height

    def pixel(self, x, y, c=None):
        if not (0 <= x < self._w and 0 <= y < self._h):
            return None if c is None else None
        i, bit = (y >> 3) * self._w + x, 1 << (y & 7)
        if c is None:
            return 1 if self._buf[i] & bit else 0
        self._buf[i] = self._buf[i] | bit if c else self._buf[i] & ~bit

    def fill(self, c):
        v = 0xFF if c else 0
        for i in range(((self._h + 7) // 8) * self._w):
            self._buf[i] = v

    def fill_rect(self, x, y, w, h, c):
        for yy in range(max(y, 0), min(y + h, self._h)):
            for xx in range(max(x, 0), min(x + w, self._w)):
                self.pixel(xx, yy, c)

    def hline(self, x, y, w, c):
        self.fill_rect(x, y, w, 1, c)

    def vline(self, x, y, h, c):
        self.fill_rect(x, y, 1, h, c)

    def rect(self, x, y, w, h, c, f=False):
        if f:
            return self.fill_rect(x, y, w, h, c)
        self.hline(x, y, w, c), self.hline(x, y + h - 1, w, c), self.vline(x, y, h, c), self.vline(x + w - 1, y, h, c)

    def line(self, x1, y1, x2, y2, c):
        dx, dy, sx, sy = abs(x2 - x1), -abs(y2 - y1), 1 if x1 < x2 else -1, 1 if y1 < y2 else -1
        err = dx + dy
        while True:
            self.pixel(x1, y1, c)
            if x1 == x2 and y1 == y2:
                return
            e2 = 2 * err
            if e2 >= dy:
                err, x1 = err + dy, x1 + sx
            if e2 <= dx:
                err, y1 = err + dx, y1 + sy

    def ellipse(self, x, y, xr, yr, c, f=False, m=15):
        # Quadrants (m): bit 0 top right, 1 top left, 2 bottom left, 3 bottom right.
        quad = lambda dx, dy: m & (1 if dx >= 0 and dy <= 0 else 2 if dx <= 0 and dy <= 0 else 4 if dx <= 0 else 8)
        if f:
            for dy in range(-yr, yr + 1):
                half = int(round(xr * (1 - (dy / yr) ** 2) ** 0.5)) if yr else xr
                for dx in range(-half, half + 1):
                    if quad(dx, dy):
                        self.pixel(x + dx, y + dy, c)
            return
        n = 8 * max(xr, yr, 1)
        for i in range(n):
            a = 2 * 3.141592653589793 * i / n
            dx, dy = int(round(xr * _math.cos(a))), int(round(-yr * _math.sin(a)))
            if quad(dx, dy):
                self.pixel(x + dx, y + dy, c)

    def text(self, s, x, y, c=1):
        texts.append([s, x, y, self._w, self._h, 8, 8])
        for ch in s:
            o = ord(ch)
            g = FONT[((o if 32 <= o <= 127 else 127) - 32) * 8:][:8]
            for j in range(8):
                for k in range(8):
                    if g[j] >> k & 1:
                        self.pixel(x + j, y + k, c)
            x += 8

    def scroll(self, dx, dy):
        old = bytes(self._buf)
        ref = FrameBuffer(bytearray(old), self._w, self._h, 0)
        for yy in range(self._h):
            for xx in range(self._w):
                sx, sy = xx - dx, yy - dy
                if 0 <= sx < self._w and 0 <= sy < self._h:
                    self.pixel(xx, yy, ref.pixel(sx, sy))

    def blit(self, fb, x, y, key=-1, palette=None):
        # fb: a FrameBuffer, or (buffer, width, height, format[, stride]) with a read-only buffer
        # allowed (MicroPython 1.20 on). As there, key is compared with the colour after the palette.
        if isinstance(fb, (tuple, list)):
            fb = FrameBuffer(bytearray(fb[0]), fb[1], fb[2], fb[3])
        for yy in range(fb._h):
            for xx in range(fb._w):
                c = fb.pixel(xx, yy)
                if palette is not None:
                    c = palette.pixel(c, 0)
                if c != key:
                    self.pixel(x + xx, y + yy, c)


def _sim_text(fb, s, x, y, cw, ch):  # Mini OS's ui.text() tells it what its own font draws
    texts.append([s, x, y, fb._w, fb._h, cw, ch])


mod("framebuf", FrameBuffer=FrameBuffer, MONO_VLSB=0, MONO_HLSB=3, MONO_HMSB=4, sim_text=_sim_text)

# ── network, espnow, ntptime, socket ───────────────────────────────────────────────────────
NETS = [(b"HomeNet", b"\x3c\x22\xfb\x01\x02\x03", 6, -48, 3, False), (b"", b"\x10\x20\x30\x40\x50\x60", 11, -81, 7, True),
        (b"Cafe \xff", b"\x00\x11\x22\x33\x44\x55", 1, -70, 0, False)]


JOINABLE = ("HomeNet",)  # the networks connect() joins (any password)
_ifaces = {}  # one state per interface, shared by every WLAN object, as on a board


class WLAN:
    def __init__(self, iface):
        self.iface = iface
        self.st = _ifaces.setdefault(iface, {"on": False, "net": None, "cfg": {"mac": b"\x24\x6f\x28\x1a\x2b\x3c", "channel": 1}})
        self.cfg = self.st["cfg"]

    def active(self, v=None):
        if v is None:
            return self.st["on"]
        if v and not self.st["on"] and _os.environ.get("UPY_SIM_WIFI_MEM") == "late" and BLE._one is not None and BLE._one.on:
            raise OSError("WiFi Out of Memory")
        self.st["on"] = bool(v)
        if not v:
            self.st["net"] = None

    def scan(self):
        assert self.st["on"], "scan while inactive"
        return list(NETS)

    def config(self, *a, **k):
        if a:
            return self.cfg[a[0]]
        self.cfg.update(k)

    def isconnected(self):
        return self.iface == 0 and self.st["net"] is not None

    def connect(self, ssid, key=None):
        if ssid in JOINABLE:
            self.st["net"] = ssid

    def disconnect(self):
        self.st["net"] = None

    def status(self, what=None):
        return -55 if what == "rssi" else 0

    def ifconfig(self):
        if self.isconnected():
            return ("192.168.1.50", "255.255.255.0", "192.168.1.1", "192.168.1.1")
        return ("192.168.4.1", "255.255.255.0", "192.168.4.1", "192.168.4.1")


def _joined():
    return _ifaces.get(0, {}).get("net") is not None


mod("network", WLAN=WLAN, STA_IF=0, AP_IF=1, AUTH_OPEN=0, AUTH_WPA2_PSK=3)


class ESPNow:
    def __init__(self):
        self.peers_table = {}

    def active(self, v=None):
        return True

    def add_peer(self, mac, *a):
        assert len(mac) == 6

    def recv(self, timeout_ms=None):
        spend(timeout_ms or 0)
        return (None, None)

    def send(self, mac, msg, sync=True):
        assert len(msg) <= 250
        result["sent"].append(msg if isinstance(msg, str) else msg.decode())
        return True


mod("espnow", ESPNow=ESPNow)
mod("ntptime", settime=lambda: None, host="pool.ntp.org")


class Conn:
    # One accepted connection: reads the scripted request, collects the answer.
    def __init__(self, data):
        self.inp, self.out = io.BytesIO(data), bytearray()

    def settimeout(self, t):
        pass

    def readline(self, n=-1):
        return self.inp.readline(n)

    def recv(self, n):
        return self.inp.read(n)

    def read(self, n=-1):
        return self.inp.read(n)

    def sendall(self, b):
        self.out += b

    send = write = sendall

    def close(self):
        import base64
        result["responses"].append(base64.b64encode(bytes(self.out)).decode())


listeners = []  # sockets with a callback


# The internet a joined board reaches (nothing answers before it joins).
DNS = {"example.com": "93.184.215.14", "github.com": "140.82.121.4"}
HOSTS = {  # address: (ms there and back, TTL of its echo replies or None, open TCP ports)
    "192.168.1.1": (3, 64, (80,)),
    "8.8.8.8": (25, 118, (53, 443)),
    "93.184.215.14": (30, 52, (80, 443)),
    "140.82.121.4": (35, 50, (80, 443)),
}
PAGE = ("<!doctype html>\n<html><head><title>Example Domain</title></head>\n<body>\n<h1>Example Domain</h1>\n"
        + "".join("<p>Line %d of the page: Caf\u00e9 \u2713 na\u00efve \u2014 \u65e5\u672c \U0001f310</p>\n" % i for i in range(1, 21))
        + "</body></html>\n")
PAGES = {  # (host, scheme, path): (status, reason, headers, body)
    ("example.com", "http", "/"): (200, "OK", [("Content-Type", "text/html; charset=UTF-8")], PAGE),
    ("example.com", "https", "/"): (200, "OK", [("Content-Type", "text/html; charset=UTF-8")], PAGE),
    ("github.com", "http", "/"): (301, "Moved Permanently", [("Location", "https://github.com/")], ""),
    ("github.com", "https", "/"): (200, "OK", [("Content-Type", "text/html")], "<html>GitHub</html>\n"),
}


def _is_ip(h):
    p = h.split(".")
    return len(p) == 4 and all(x.isdigit() and int(x) < 256 for x in p)


def _getaddrinfo(host, port, *a):
    if _is_ip(host):
        return [(2, 1, 0, "", (host, port))]
    if not _joined() or host not in DNS:
        spend(20)
        raise OSError(-202)  # what the ESP32 port raises for a name it can't resolve
    spend(15)
    return [(2, 1, 0, "", (DNS[host], port))]


def _csum(b):
    b = bytes(b) + (b"\0" if len(b) % 2 else b"")
    t = sum((b[i] << 8) | b[i + 1] for i in range(0, len(b), 2))
    while t >> 16:
        t = (t & 0xFFFF) + (t >> 16)
    return ~t & 0xFFFF


def _http(peer, req, tls):
    lines = req.decode("latin1").split("\r\n")
    path = lines[0].split()[1] if len(lines[0].split()) > 1 else "/"
    host = next((l.split(":", 1)[1].strip() for l in lines[1:] if l.lower().startswith("host:")), peer[0])
    page = PAGES.get((host, "https" if tls else "http", path), (404, "Not Found", [("Content-Type", "text/plain")], "Not found\n"))
    body = page[3].encode()
    head = "HTTP/1.1 %d %s\r\n" % page[:2] + "".join("%s: %s\r\n" % h for h in page[2])
    return (head + "Content-Length: %d\r\nConnection: close\r\n\r\n" % len(body)).encode() + body


class Socket:
    # A listening socket (bind/listen/accept, a WebREPL-style callback), or a client one: TCP to
    # HOSTS (connect, write a request, read the answer in small pieces) or raw ICMP (echo replies).
    def __init__(self, af=2, kind=1, proto=0):
        self.cb, self.closed = None, False
        self.kind, self.t, self.peer, self.tls = kind, None, None, False
        self.inbox, self.answer, self.first = [], b"", True

    def setsockopt(self, level, opt, value=None):
        if opt == 20:  # MicroPython's "call this when a visitor waits" (ESP32 / ESP8266)
            self.cb = value
            if self not in listeners:
                listeners.append(self)

    def bind(self, a):
        pass

    def listen(self, n):
        pass

    def settimeout(self, t):
        self.t = t

    def accept(self):
        if requests:
            return Conn(requests.pop(0)), ("192.168.4.2", 50000)
        spend(500)
        raise OSError(110, "ETIMEDOUT")

    def connect(self, addr):
        ip, port = addr[0], addr[1]
        if self.kind == 3:  # raw: only says where send() goes
            self.peer = (ip, port)
            return
        if not _joined():
            spend(5)
            raise OSError(113, "EHOSTUNREACH")
        host = HOSTS.get(ip)
        if host is None:  # nobody there: it waits out the timeout
            spend((self.t or 30) * 1000)
            raise OSError(110, "ETIMEDOUT")
        spend(host[0])
        if port not in host[2]:
            raise OSError(104, "ECONNRESET")  # how lwIP reports a refused connection
        self.peer = (ip, port)

    def send(self, b):
        b = bytes(b)
        if self.kind == 3:
            if not _joined():
                raise OSError(113, "EHOSTUNREACH")
            host = HOSTS.get(self.peer[0])
            if b[0] == 8 and host and host[1]:  # an echo request to a host that answers
                reply = bytearray(b)
                reply[0], reply[2:4] = 0, b"\0\0"
                reply[2:4] = _csum(reply).to_bytes(2, "big")
                ip = bytes([0x45, 0, 0, 20 + len(b), 0, 0, 0, 0, host[1], 1, 0, 0])
                ip += bytes(int(x) for x in self.peer[0].split(".")) + bytes([192, 168, 1, 50])
                self.inbox.append((host[0], ip + bytes(reply)))
            return len(b)
        self.answer, self.first = _http(self.peer, b, self.tls), True
        return len(b)

    write = sendall = send

    def recv(self, n):
        if self.kind != 3:
            return self.read(n)
        if self.inbox:
            ms, data = self.inbox.pop(0)
            spend(ms)
            return data[:n]
        spend((self.t or 1) * 1000)
        raise OSError(110, "ETIMEDOUT")

    def read(self, n=-1):
        if self.first and self.answer:
            spend(HOSTS[self.peer[0]][0])
            self.first = False
        piece = self.answer[: 61 if n < 0 else min(n, 61)]  # small pieces, as a network hands them over
        self.answer = self.answer[len(piece):]
        return piece

    def close(self):
        self.closed, self.cb = True, None


class SSLContext:
    def __init__(self, protocol):
        self.verify_mode = 0  # MicroPython's client context checks no certificate unless asked

    def wrap_socket(self, sock, server_hostname=None, **k):
        if not sock.peer or sock.peer[1] != 443:
            raise OSError(-29312, "MBEDTLS_ERR_SSL_CONN_EOF")
        spend(2 * HOSTS[sock.peer[0]][0] + 300)  # the handshake is slow on the board
        sock.tls = True
        return sock


mod("socket", socket=lambda *a: Socket(*a), getaddrinfo=_getaddrinfo, SOL_SOCKET=1, SO_REUSEADDR=4,
    AF_INET=2, SOCK_STREAM=1, SOCK_DGRAM=2, SOCK_RAW=3)
mod("ssl", SSLContext=SSLContext, PROTOCOL_TLS_CLIENT=0, PROTOCOL_TLS_SERVER=1, CERT_NONE=0, CERT_OPTIONAL=1, CERT_REQUIRED=2,
    wrap_socket=lambda sock, server_hostname=None, **k: SSLContext(0).wrap_socket(sock, server_hostname))


def _webrepl_start(port=8266, password=None, accept_handler=None):
    if password is not None and len(password) > 9:
        raise ValueError  # _webrepl.password() keeps at most 9 characters
    result["webrepl"] = {"port": port, "password": password, "running": True}
    print("WebREPL server started on http://192.168.4.1:%d/" % port)
    print("Started webrepl in manual override mode")


def _webrepl_stop():
    if result["webrepl"]:
        result["webrepl"]["running"] = False


mod("webrepl", start=_webrepl_start, stop=_webrepl_stop)


def visitors():
    # What the board does while it waits after the example returned: each waiting visitor goes to
    # the callback of a listening socket that's still open.
    steps[0] = max(steps[0], 1000)
    while requests:
        live = [s for s in listeners if s.cb and not s.closed]
        if not live:
            break
        live[0].cb(live[0])

# ── asyncio (real asyncio, MicroPython's sleep_ms) ─────────────────────────────────────────
async def _sleep_ms(ms):
    spend(ms)
    await _asyncio.sleep(0)


async def _sleep(s):
    await _sleep_ms(s * 1000)


_asyncio.get_event_loop_policy()  # before the stand-in takes the name (asyncio imports from itself)
mod("asyncio", **{k: v for k, v in _asyncio.__dict__.items() if not k.startswith("__")})
sys.modules["asyncio"].__dict__.update(sleep=_sleep, sleep_ms=_sleep_ms, new_event_loop=lambda: None)

# ── bluetooth ──────────────────────────────────────────────────────────────────────────────
class UUID:
    def __init__(self, v):
        if isinstance(v, UUID):
            self.b = v.b
        elif isinstance(v, int):
            self.b = v.to_bytes(2, "little")
        else:
            self.b = bytes.fromhex(v.replace("-", ""))[::-1]

    def __bytes__(self):
        return self.b

    def __eq__(self, o):
        return isinstance(o, UUID) and o.b == self.b

    def __hash__(self):
        return hash(self.b)

    def __repr__(self):
        return "UUID(0x{})".format(self.b[::-1].hex())


# Bluetooth devices around the board, for the central role (scan, connect, GATT client, pairing).
# A keyboard in pairing mode with the boot protocol, a mouse that turns up later with only the
# report protocol (16-bit moves), and a beacon that isn't connectable. Once subscribed, the
# keyboard types what's in its script and the mouse moves and clicks; the keyboard then goes to
# sleep and comes back with directed adverts, as a paired keyboard does.
KEYBOARD_MAP = bytes.fromhex(  # report 1: modifiers, a spare byte, six keys; LEDs out
    "05010906a1018501050719e029e71500250175019508810295017508810195057501050819012905910295017503910195067508150025650507190029658100c0")
MOUSE_MAP = bytes.fromhex(  # report 2: five buttons, X and Y in 16 bits, a wheel
    "05010902a10185020901a1000509190129051500250195057501810295017503810105010930093116018026ff7f75109502810609381581257f750895018106c0c0")
QUIRKY_MOUSE_MAP = bytes.fromhex(  # report 1: five buttons, X and Y in 12 bits, a wheel, a pan; report 3: a media key
    "05010902a10185010901a1000509190129051500250195057501810295017503810105010930093116"
    "01f826ff07750c9502810609381581257f750895018106050c0a380295018106c0c0"
    "050c0901a1018503150026ff0319002aff03751095018100c0")
_USAGE = {c: (4 + i, False) for i, c in enumerate("abcdefghijklmnopqrstuvwxyz1234567890")}
_USAGE.update({c: (4 + i, True) for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()")})
_USAGE.update({"\n": (0x28, False), "\b": (0x2A, False), " ": (0x2C, False), ",": (0x36, False), ".": (0x37, False), "?": (0x38, True)})


def _typing(text, gap=60):
    """Boot keyboard reports for typing text: each key down, then all keys up."""
    out = []
    for c in text:
        u, shift = _USAGE[c]
        out += [(gap, bytes((2 if shift else 0, 0, u, 0, 0, 0, 0, 0))), (gap, bytes(8))]
    return out


def _gatt(services):
    """[(uuid, [(uuid, properties, value, [(uuid, value), ...]), ...]), ...] → handles, as a GATT server numbers them."""
    out, h = [], 1
    for su, chars in services:
        start, cs = h, []
        h += 1
        for cu, props, value, dscs in chars:
            vh = h + 1
            ds = [(vh + 1 + i, du, dv) for i, (du, dv) in enumerate(dscs)]
            h = vh + 1 + len(ds)
            cs.append({"decl": vh - 1, "vh": vh, "end": h - 1, "props": props, "uuid": cu, "value": value, "dscs": ds})
        out.append({"start": start, "end": h - 1, "uuid": su, "chars": cs})
    return out


class Peer:
    def __init__(self, name, addr_type, addr, kind, appearance, services, mtu, adv_from, name_in_adv, script, again=None):
        self.name, self.addr_type, self.addr, self.kind, self.appearance = name, addr_type, bytes.fromhex(addr.replace(":", "")), kind, appearance
        self.gatt, self.mtu, self.adv_from, self.name_in_adv, self.script, self.again = _gatt(services), mtu, adv_from, name_in_adv, script, again
        self.mode = "pairing" if kind != "beacon" else "beacon"  # pairing (undirected adverts), directed, connected, asleep, beacon
        self.next_adv, self.conn, self.bonded, self.protocol, self.subs, self.leds, self.played = adv_from, None, False, 1, set(), [], 0
        self.mitm, self.secreq, self.typo, self.ending = False, False, False, False  # wants a code; asks to pair first; the user types it wrong; hanging up
        self.stuck = False  # ignores the protocol mode: always sends its input report

    def key(self):  # NimBLE's store key: ble_addr_t (type, then the address least significant byte first)
        return bytes((self.addr_type,)) + self.addr[::-1]

    def chars(self):
        return [c for s in self.gatt for c in s["chars"]]

    def advert(self):
        if self.mode == "directed":
            return 1, b"", None
        if self.kind == "beacon":
            return 3, bytes.fromhex("020106") + bytes.fromhex("0716d2fc4002c409"), None
        adv = bytes.fromhex("020106") + bytes((3, 0x19)) + self.appearance.to_bytes(2, "little") + bytes.fromhex("03031218")
        name = bytes((len(self.name) + 1, 9)) + self.name.encode()
        return (0, adv + name, None) if self.name_in_adv else (0, adv, name)

    def input_handle(self):  # where its reports go: the boot input once in boot protocol, else the input report
        for c in self.chars():
            report = self.protocol == 1 or self.stuck
            if c["uuid"] in (0x2A22, 0x2A33) and not report or c["uuid"] == 0x2A4D and report and any(dv == b"\x02\x01" or dv[1:] == b"\x01" for _, du, dv in c["dscs"] if du == 0x2908):
                return c["vh"]


BOOT_KEYBOARD_SERVICES = [
    (0x1800, [(0x2A00, 2, b"WB Keyboard", []), (0x2A01, 2, b"\xc1\x03", [])]),
    (0x180F, [(0x2A19, 0x12, b"\x5a", [(0x2902, b"\x00\x00")])]),
    (0x1812, [(0x2A4A, 2, b"\x11\x01\x00\x02", []), (0x2A4B, 2, KEYBOARD_MAP, []), (0x2A4C, 4, b"\x00", []), (0x2A4E, 6, b"\x01", []),
              (0x2A22, 0x12, bytes(8), [(0x2902, b"\x00\x00")]), (0x2A32, 0x0E, b"\x00", []),
              (0x2A4D, 0x12, bytes(8), [(0x2902, b"\x00\x00"), (0x2908, b"\x01\x01")]), (0x2A4D, 0x0E, b"\x00", [(0x2908, b"\x01\x02")])]),
]
REPORT_MOUSE_SERVICES = [
    (0x1800, [(0x2A00, 2, b"WB Mouse", [])]),
    (0x1812, [(0x2A4A, 2, b"\x11\x01\x00\x02", []), (0x2A4B, 2, MOUSE_MAP, []), (0x2A4C, 4, b"\x00", []),
              (0x2A4D, 0x12, bytes(6), [(0x2902, b"\x00\x00"), (0x2908, b"\x02\x01")])]),
]


QUIRKY_MOUSE_SERVICES = [  # in the order a real one listed them (testing/esp32-backups/probe-mouse-4.log)
    (0x1800, [(0x2A00, 2, b"WB Mouse", [])]),
    (0x1812, [(0x2A4B, 2, QUIRKY_MOUSE_MAP, []),
              (0x2A4D, 0x12, bytes(6), [(0x2902, b"\x00\x00"), (0x2908, b"\x01\x01")]),
              (0x2A4D, 0x12, bytes(2), [(0x2902, b"\x00\x00"), (0x2908, b"\x03\x01")]),
              (0x2A4D, 0x0E, b"\x00", [(0x2908, b"\x02\x02")]),
              (0x2A33, 0x0A, bytes(3), []),  # Boot Mouse: read and write, no notify, no CCCD
              (0x2A22, 0x12, bytes(8), [(0x2902, b"\x00\x00")]),
              (0x2A32, 0x0E, b"\x00", []), (0x2A4E, 0x06, b"\x01", []), (0x2A4A, 2, b"\x11\x01\x00\x02", []), (0x2A4C, 4, b"\x00", [])]),
]


def _to12(report):
    """A 16-bit move report (buttons, X, Y, wheel) as the quirky mouse's: buttons, X and Y in 12 bits, wheel, pan."""
    dx, dy = int.from_bytes(report[1:3], "little", signed=True), int.from_bytes(report[3:5], "little", signed=True)
    return report[:1] + ((dx & 0xFFF) | (dy & 0xFFF) << 12).to_bytes(3, "little") + report[5:6] + b"\x00"


def _move(dx, dy, buttons=0, wheel=0, gap=20):
    return (gap, bytes((buttons,)) + dx.to_bytes(2, "little", signed=True) + dy.to_bytes(2, "little", signed=True) + wheel.to_bytes(1, "little", signed=True))


KEYBOARD_SCRIPT = (_typing("Hello, World!\n") + _typing("abcx\b\n")
                   + [(60, bytes((0, 0, 0x39, 0, 0, 0, 0, 0))), (60, bytes(8))] + _typing("ok") + [(60, bytes((0, 0, 0x39, 0, 0, 0, 0, 0))), (60, bytes(8))] + _typing("\n")
                   + [(60, bytes((0, 0, 0x1D, 0, 0, 0, 0, 0))), (1000, bytes(8))] + _typing("\n")  # z held for a second: it repeats
                   + [(60, bytes((0, 0, 1, 1, 1, 1, 1, 1))), (60, bytes(8))]  # too many keys at once: ignored
                   + [(60, bytes((0, 0, 0x3E, 0, 0, 0, 0, 0))), (60, bytes(8))]  # F5
                   + [(60, bytes((1, 0, 0x06, 0, 0, 0, 0, 0))), (60, bytes(8))])  # Ctrl+C
MOUSE_SCRIPT = ([_move(5, -2) for _ in range(10)] + [_move(0, 0, 1), _move(0, 0, 0), _move(0, 0, 2), _move(0, 0, 0), _move(0, 0, 0, -1)]
                + [_move(-300, 0), _move(0, 0, 1), _move(0, 0, 0)])
PEERS = [
    Peer("WB Keyboard", 1, "C0:11:22:33:44:55", "keyboard", 0x3C1, BOOT_KEYBOARD_SERVICES, 185, 100, False, KEYBOARD_SCRIPT, again=_typing("back\n")),
    Peer("WB Mouse", 0, "24:0A:C4:01:02:03", "mouse", 0x3C2, REPORT_MOUSE_SERVICES, 65, 2500, True, MOUSE_SCRIPT),
    Peer("Thermo", 1, "D0:01:02:03:04:05", "beacon", 0, [], 23, 0, True, []),
]


_EALREADY = 120  # newlib's number, as the ESP32 port reports it ("[Errno 120] EALREADY")
_ETIMEDOUT = 116


class Crash(BaseException):
    """What a real board does instead (a Guru Meditation): nothing in the program can catch it."""


class _IrqData:
    """An IRQ's data as MicroPython 1.29 hands it over on the ESP32 (sync events): a tuple built on
    Bluetooth's task stack, its bytes as memoryviews, all valid only during the handler call. Kept
    and read later it's garbage on a board, and the board crashes; here it raises Crash."""
    __slots__ = ("items", "live")

    def __init__(self, items):
        self.items, self.live = items, True

    def _check(self):
        if not self.live:
            raise Crash("an IRQ's data tuple was kept after the handler returned: on a board it's Bluetooth's stack by then, and reading it crashes")

    def __getitem__(self, i):
        self._check()
        return tuple(self.items[i]) if isinstance(i, slice) else self.items[i]  # a slice is a new tuple

    def __len__(self):
        self._check()
        return len(self.items)

    def __iter__(self):
        self._check()
        return iter(self.items)


class _TupleType(type):
    """MicroPython's tuple(), for the example: tuple(t) of a tuple is t itself, no copy (CPython does
    the same). So tuple(data) of an IRQ's data keeps Bluetooth's own tuple; a copy is tuple(x for x in data)."""
    def __call__(cls, it=()):
        return it if type(it) is _IrqData else _real_tuple(it)

    def __instancecheck__(cls, obj):
        return isinstance(obj, (_real_tuple, _IrqData))

    def __subclasscheck__(cls, sub):
        return issubclass(sub, _real_tuple)


_real_tuple = tuple
sim_builtins["tuple"] = _TupleType("tuple", (), {})


class BLE:
    _one = None

    def __new__(cls):  # one object, as MicroPython's bluetooth.BLE() is
        if cls._one is None:
            cls._one = super().__new__(cls)
            cls._one._made = False
        return cls._one

    def __init__(self):
        if self._made:
            return
        self._made = True
        self.on, self.handler, self.cfg, self.queue, self.conns, self.next_conn, self.scanning = False, None, {}, [], {}, 1, None
        self.sm = {}  # conn -> the security procedure under way (NimBLE's ble_sm_proc)
        on_spend.append(self._tick)

    def active(self, v=None):
        if v is None:
            return self.on
        if v and self.on:  # a restart: off first, and then it doesn't come back (see the docstring)
            self.active(False)
            raise OSError(_ETIMEDOUT, "ETIMEDOUT")
        self.on = bool(v)
        if not self.on:
            for conn, p in list(self.conns.items()):
                self._drop(p, "pairing" if not p.bonded else "directed")
            self.conns, self.scanning = {}, None

    def config(self, *a, **k):
        if a and a[0] == "mac":
            return (0, b"\x24\x6f\x28\x1a\x2b\x3c")
        if a and a[0] in self.cfg:
            return self.cfg[a[0]]
        self.cfg.update(k)
        return None

    def gap_advertise(self, interval_us, adv_data=None, resp_data=None, connectable=True):
        assert self.on, "advertising while Bluetooth is off"
        if interval_us is None:
            result["adverts"].append(None)
            return
        assert adv_data is None or len(adv_data) <= 31, "advert longer than 31 bytes"
        assert resp_data is None or len(resp_data) <= 31, "scan response longer than 31 bytes"
        result["adverts"].append({"interval_us": interval_us, "adv": (adv_data or b"").hex(), "resp": (resp_data or b"").hex(), "connectable": connectable})

    def irq(self, handler):
        def call(event, data):
            views = [memoryview(bytes(x)) if isinstance(x, (bytes, bytearray)) else x for x in data]
            d = _IrqData(views)
            try:
                return handler(event, d)
            finally:
                d.live = False
                for v in views:
                    if isinstance(v, memoryview):
                        try:
                            v.release()  # a memoryview kept from it fails from now on, as on a board
                        except BufferError:
                            pass
        self.handler = call if handler else None

    def gatts_register_services(self, services):
        return tuple(tuple(10 + 2 * i + j for j in range(len(chars))) for i, (uuid, chars) in enumerate(services))

    def gatts_set_buffer(self, handle, n, append=False):
        pass

    def gatts_read(self, handle):
        return b""

    def gatts_notify(self, conn, handle, data):
        assert len(data) <= 20

    # ── the central role ──
    def _post(self, delay, event, data=None):
        self.queue.append((clock[0] + delay, event, data))

    def _tick(self):  # time passes: due events, and adverts while scanning
        if not self.on or not self.handler:
            return
        if self.scanning:
            if self.scanning["until"] and clock[0] >= self.scanning["until"]:
                self.scanning = None
                self.handler(6, ())
            else:
                for p in PEERS:
                    if p.mode in ("pairing", "directed", "beacon") and clock[0] >= p.next_adv:
                        p.next_adv = clock[0] + 100
                        adv_type, adv, rsp = p.advert()
                        self.handler(5, (p.addr_type, p.addr, adv_type, -50, adv))
                        if rsp and self.scanning["active"]:
                            self.handler(5, (p.addr_type, p.addr, 4, -50, rsp))
        due = [q for q in self.queue if q[0] <= clock[0]]
        self.queue = [q for q in self.queue if q[0] > clock[0]]
        for _, event, data in due:
            if callable(event):
                event()
            elif event in (18, 28) and self.conns.get(data[0]) is None:
                pass  # a report from a device that's gone
            else:
                r = self.handler(event, data)

    def gap_scan(self, duration_ms, interval_us=1280000, window_us=11250, active=False):
        assert self.on, "scanning while Bluetooth is off"
        if duration_ms is None:
            if self.scanning:
                self.scanning = None
                self._post(0, 6, ())
            return
        if self.scanning:
            raise OSError(_EALREADY, "EALREADY")
        result["ble"]["scans"] += 1
        self.scanning = {"until": clock[0] + duration_ms if duration_ms else None, "active": active}

    def gap_connect(self, addr_type, addr=None, scan_duration_ms=2000, *a):
        if addr_type is None:  # cancel
            self._post(0, 8, (0xFFFF, 0xFF, bytes(6)))
            return
        if self.scanning:
            self.scanning = None
            self._post(0, 6, ())
        p = next((p for p in PEERS if p.addr == bytes(addr) and p.addr_type == addr_type and p.mode in ("pairing", "directed")), None)
        if p is None:
            self._post(scan_duration_ms, 8, (0xFFFF, 0xFF, bytes(6)))
            return
        conn, self.next_conn = self.next_conn, self.next_conn + 1
        p.conn, p.mode, p.protocol, p.subs, p.mtu_done, p.ending = conn, "connected", 1, set(), False, False
        self.conns[conn] = p
        result["ble"]["connects"].append(p.name)
        if p.secreq:  # its Security Request: NimBLE starts the procedure itself, before Python hears of the link
            self._post(150, lambda: p.conn == conn and conn not in self.sm and self._secure(conn, p))
        self._post(150, 7, (conn, p.addr_type, p.addr))

    def _drop(self, p, then, after=1000):
        p.conn, p.mode, p.subs, p.next_adv = None, "asleep", set(), clock[0] + after
        def wake():
            if p.mode == "asleep":
                p.mode = then
        self._post(after, wake)

    def gap_disconnect(self, conn):
        p = self.conns.get(conn)
        if p is None:
            return False  # ENOTCONN
        if p.ending:
            raise OSError(_EALREADY, "EALREADY")  # ble_gap_terminate on a link already going
        self.conns.pop(conn)
        self.sm.pop(conn, None)
        self._post(50, 8, (conn, p.addr_type, p.addr))
        self._drop(p, "directed" if p.bonded else "pairing")
        return True

    def _hang_up(self, conn, p, after=200):  # the peer ends the link
        p.ending = True
        def gone():
            if self.conns.get(conn) is p:
                self.conns.pop(conn)
                self.sm.pop(conn, None)
                self.handler(8, (conn, p.addr_type, p.addr))
                self._drop(p, "directed" if p.bonded else "pairing")
        self._post(after, gone)

    def _peer(self, conn):
        p = self.conns.get(conn)
        if p is None:
            raise OSError(128, "ENOTCONN")
        return p

    def gap_pair(self, conn):
        p = self._peer(conn)
        if conn in self.sm:
            raise OSError(_EALREADY, "EALREADY")  # ble_gap_security_initiate with a procedure under way
        self._secure(conn, p)

    def _secure(self, conn, p):
        key = p.key()
        proc = self.sm[conn] = {"state": "start", "action": None, "code": None}
        def end(ok, mitm=False):
            if p.conn != conn or self.sm.get(conn) is not proc:
                return
            del self.sm[conn]
            if not ok:
                self.handler(28, (conn, False, False, False, 0))
                self._hang_up(conn, p)
                return
            if self.cfg.get("bond"):
                assert self.handler(30, (2, key, b"\x02" * 80)) is True
                assert self.handler(30, (1, key, b"\x01" * 80)) is True
                p.bonded = True
            result["ble"]["pairings"] += 1
            self.handler(28, (conn, True, mitm, bool(self.cfg.get("bond")), 16))
        if p.bonded and self.handler(29, (2, 0, key)):  # both sides have the keys: encryption, no pairing
            def encrypted():
                if p.conn == conn and self.sm.get(conn) is proc:
                    del self.sm[conn]
                    self.handler(28, (conn, True, p.mitm, True, 16))
            self._post(120, encrypted)
            return
        if radio_short(8192):  # the key exchange's memory isn't there: it fails at once, before any code
            self._post(150, lambda: end(False))
            return
        io = self.cfg.get("io", 3)
        if not p.mitm:  # neither side wants MITM protection: Just Works, whatever the IO
            self._post(500, lambda: end(True))
            return
        if io == 3:  # it wants a code, the board says it can't show or type one: Just Works, refused
            self._post(300, lambda: end(False))
            return
        # Passkey entry: a board that can display shows it (DISP, 3), a keyboard-only one types it (INPUT, 2).
        # MicroPython 1.29 never gives Python the passkey event here: the code has to be offered blind.
        proc["action"] = 2 if io == 2 else 3
        def confirm():
            if self.sm.get(conn) is proc:
                proc["state"] = "confirm"
        self._post(400, confirm)
        self._post(400 + 30000, lambda: proc["code"] is None and end(False))  # SMP's 30 s timeout

    def gap_passkey(self, conn, action, passkey):  # ble_sm_inject_io
        proc = self.sm.get(conn)
        if proc is None:
            raise OSError(2, "ENOENT")
        if proc["code"] is not None:
            raise OSError(_EALREADY, "EALREADY")
        if proc["action"] is None or proc["action"] != action or proc["state"] != "confirm":
            raise OSError(22, "EINVAL")
        assert 0 <= passkey <= 999999, "a passkey is six digits"
        proc["code"] = passkey
        result["ble"]["passkeys"].append(passkey)
        p = self.conns[conn]
        def typed():  # the user types it on the keyboard, then Enter
            if self.sm.get(conn) is not proc:
                return
            if p.typo:
                del self.sm[conn]
                self.handler(28, (conn, False, False, False, 0))
                self._hang_up(conn, p)
                return
            del self.sm[conn]
            key = p.key()
            if self.cfg.get("bond"):
                assert self.handler(30, (2, key, b"\x02" * 80)) is True
                assert self.handler(30, (1, key, b"\x01" * 80)) is True
                p.bonded = True
            result["ble"]["pairings"] += 1
            self.handler(28, (conn, True, True, bool(self.cfg.get("bond")), 16))
        self._post(2000, typed)

    def gattc_exchange_mtu(self, conn):
        p = self._peer(conn)
        if p.mtu_done:
            raise OSError(_EALREADY, "EALREADY")
        p.mtu_done = min(self.cfg.get("mtu", 23), p.mtu)
        self._post(40, 21, (conn, p.mtu_done))

    def gattc_discover_services(self, conn, uuid=None):
        p, t = self._peer(conn), 30
        for s in p.gatt:
            if uuid is None or UUID(s["uuid"]) == uuid:
                self._post(t, 9, (conn, s["start"], s["end"], UUID(s["uuid"])))
                t += 10
        self._post(t, 10, (conn, 0))

    def gattc_discover_characteristics(self, conn, start, end, uuid=None):
        p, t = self._peer(conn), 30
        for c in p.chars():
            if start <= c["decl"] <= end and (uuid is None or UUID(c["uuid"]) == uuid):
                self._post(t, 11, (conn, c["end"], c["vh"], c["props"], UUID(c["uuid"])))
                t += 10
        self._post(t, 12, (conn, 0))

    def gattc_discover_descriptors(self, conn, start, end):
        # NimBLE's ble_gattc_disc_all_dscs: start is the characteristic's value handle, and Find
        # Information asks from start + 1 to end (ble_att_clt_tx_find_info: EINVAL if that's empty).
        p, t = self._peer(conn), 30
        if start + 1 > end:
            raise OSError(22, "EINVAL")
        for s in p.gatt:  # every attribute in the range, as Find Information gives them
            for c in s["chars"]:
                for h, u in [(c["decl"], 0x2803), (c["vh"], c["uuid"])] + [(h, du) for h, du, _ in c["dscs"]]:
                    if start < h <= end:
                        self._post(t, 13, (conn, h, UUID(u)))
                        t += 10
        self._post(t, 14, (conn, 0))

    def _attr(self, p, h):
        for c in p.chars():
            if c["vh"] == h:
                return c, None
            for dh, du, dv in c["dscs"]:
                if dh == h:
                    return c, (du, dv)
        return None, None

    def gattc_read(self, conn, h):
        p = self._peer(conn)
        c, d = self._attr(p, h)
        if c is None:
            self._post(30, 16, (conn, h, 1))
            return
        value = d[1] if d else c["value"]
        self._post(30, 15, (conn, h, value[: (p.mtu_done or 23) - 1]))  # one read: at most MTU - 1 bytes
        self._post(31, 16, (conn, h, 0))

    def gattc_write(self, conn, h, data, mode=0):
        p = self._peer(conn)
        data = bytes(data)
        c, d = self._attr(p, h)
        result["ble"]["writes"].append([p.name, c["uuid"] if c else None, d[0] if d else None, data.hex()])
        if c and not d and c["uuid"] == 0x2A4E:
            p.protocol = data[0]
        elif c and not d and (c["uuid"] == 0x2A32 or c["uuid"] == 0x2A4D and c["props"] & 8):
            p.leds.append(data[0])
            result["ble"]["leds"].append([p.name, data[0]])
        elif d and d[0] == 0x2902:
            if data[:1] == b"\x01":
                p.subs.add(c["vh"])
                if c["vh"] == p.input_handle():
                    self._play(p, conn)
        if mode == 1:
            self._post(30, 17, (conn, h, 0 if c else 1))

    def _play(self, p, conn):  # the user types or moves: the script (once), then the keyboard sleeps and comes back
        script = p.script if not p.played else (p.again or [])
        p.played += 1
        t = 300
        for gap, report in script:
            t += gap
            self._post(t, 18, (conn, p.input_handle(), report))
        if p.again and p.played == 1:
            def sleep():
                if p.conn == conn:
                    self.conns.pop(conn, None)
                    self.handler(8, (conn, p.addr_type, p.addr))
                    self._drop(p, "directed")
            self._post(t + 500, sleep)


result["ble"] = {"scans": 0, "connects": [], "pairings": 0, "passkeys": [], "writes": [], "leds": []}
result["radio"] = RADIO


class _SimLock:
    """A lock whose acquire, given to start_new_thread, parks a thread: the thread isn't run, its stack
    is taken from the radios' memory until release (what Mini OS's reserve relies on)."""
    def __init__(self):
        self.held, self.parked = False, None

    def acquire(self, waitflag=1, timeout=-1):
        if self.held and waitflag:
            raise RuntimeError("the simulator has no other thread to release this lock")
        got, self.held = not self.held, True
        return got

    def release(self):
        self.held = False
        if self.parked:
            if RADIO["free"] is not None:
                radio_take(-self.parked[0])
            self.parked[2] = clock[0]
            self.parked = None

    def locked(self):
        return self.held


_stack = [0]


def _start_new_thread(f, args=(), kwargs=None):
    lock = getattr(f, "__self__", None)
    if not isinstance(lock, _SimLock) or f.__name__ != "acquire" or not lock.held:
        raise NotImplementedError("the simulator only parks threads on a held lock")
    size = _stack[0] or 4096
    if RADIO["free"] is not None:
        if RADIO["free"] < size + 512:
            raise OSError("can't create thread")
        radio_take(size)
    lock.parked = [size, clock[0], None]
    RADIO["reserves"].append(lock.parked)
    return id(lock)


def _stack_size(n=None):
    old = _stack[0]
    if n is not None:
        _stack[0] = n
    return old


mod("_thread", allocate_lock=_SimLock, start_new_thread=_start_new_thread, stack_size=_stack_size,
    get_ident=lambda: 1)
mod("bluetooth", BLE=BLE, UUID=UUID, FLAG_READ=2, FLAG_WRITE_NO_RESPONSE=4, FLAG_WRITE=8, FLAG_NOTIFY=16)

# ── machine.USBDevice (ESP32-S2 / S3) with a computer on the other end ──────────────────────
import struct as _struct


class _Builtin:
    def __init__(self, cfg, itf_max, ep_max, str_max):
        self.desc_dev = _struct.pack("<BBHBBBBHHHBBBB", 18, 1, 0x0200, 0xEF, 2, 1, 64, 0xF055, 0x9802, 0x0100, 1, 2, 3, 1)
        self.desc_cfg = _struct.pack("<BBHBBBB", 9, 2, 9 + len(cfg), itf_max, 1, 0, 0x80) + bytes((125,)) + cfg
        self.itf_max, self.ep_max, self.str_max = itf_max, ep_max, str_max


_CDC = bytes((8, 0x0B, 0, 2, 2, 2, 0, 0, 9, 4, 0, 0, 1, 2, 2, 0, 4, 5, 0x24, 0, 0x20, 1, 5, 0x24, 1, 0, 1, 4, 0x24, 2, 2,
              5, 0x24, 6, 0, 1, 7, 5, 0x81, 3, 8, 0, 16, 9, 4, 1, 0, 2, 0x0A, 0, 0, 0, 7, 5, 2, 2, 64, 0, 0, 7, 5, 0x82, 2, 64, 0, 0))
_KEY_NAMES = {0x28: "ENTER", 0x29: "ESC", 0x2A: "BS", 0x2B: "TAB", 0x39: "CAPS", 0x4F: "RIGHT", 0x50: "LEFT", 0x51: "DOWN",
              0x52: "UP", 0x49: "INS", 0x4A: "HOME", 0x4B: "PGUP", 0x4C: "DEL", 0x4D: "END", 0x4E: "PGDN",
              **{0x39 + i: "F{}".format(i) for i in range(1, 13)}}
_US = "abcdefghijklmnopqrstuvwxyz1234567890\n\x1b\b\t -=[]\\#;'`,./"
_US_SHIFT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()\n\x1b\b\t _+{}|~:\"~<>?"


class USBDevice:
    BUILTIN_NONE = _Builtin(b"", 0, 1, 1)
    BUILTIN_CDC = BUILTIN_DEFAULT = _Builtin(_CDC, 2, 3, 4)
    _one = None

    def __new__(cls):
        if USBDevice._one is None:
            USBDevice._one = me = object.__new__(cls)
            me._on, me._driver, me._cfg, me._cbs, me._strs = True, cls.BUILTIN_DEFAULT, None, (None,) * 4, None
            me._due, me._configured, me._busy, me._keys, me._busy_tick = None, False, {}, set(), False
            me.state = result["usb"] = {"interfaces": [], "typed": "", "mouse": {"x": 0, "y": 0, "wheel": 0, "clicks": []},
                                        "leds": [], "resets": 0, "errors": [], "restored": None, "active": True}
            me._eps, me._buttons = {}, 0
            on_spend.append(me._tick)
        return USBDevice._one

    def _need_off(self, what):
        if self._on:
            self.state["errors"].append(what + " while active")
            raise OSError(16, "EBUSY")

    @property
    def builtin_driver(self):
        return self._driver

    @builtin_driver.setter
    def builtin_driver(self, d):
        self._need_off("builtin_driver set")
        self._driver = d

    def config(self, desc_dev, desc_cfg, desc_strs=None, open_itf_cb=None, reset_cb=None, control_xfer_cb=None, xfer_cb=None):
        self._need_off("config()")
        dev, cfg = bytes(desc_dev), bytes(desc_cfg)
        if len(dev) != 18 or dev[:2] != b"\x12\x01":
            self.state["errors"].append("device descriptor is not 18 bytes of type 1")
        base = self._driver.desc_cfg
        if cfg[9:len(base)] != base[9:]:
            self.state["errors"].append("the built-in driver's descriptors were changed")
        total, count = _struct.unpack_from("<HB", cfg, 2)
        itfs, eps, i = set(), [], 9
        while i < len(cfg):
            n, kind = cfg[i], cfg[i + 1]
            if n < 2:
                self.state["errors"].append("descriptor of length {} at {}".format(n, i))
                break
            if kind == 4:
                itfs.add(cfg[i + 2])
            if kind == 5:
                eps.append(cfg[i + 2])
            i += n
        if total != len(cfg):
            self.state["errors"].append("wTotalLength {} but {} bytes".format(total, len(cfg)))
        if count != len(itfs):
            self.state["errors"].append("bNumInterfaces {} but {} interfaces".format(count, len(itfs)))
        if len(set(eps)) != len(eps):
            self.state["errors"].append("an endpoint address is used twice")
        if CHIP in ("ESP32S2", "ESP32S3") and len([e for e in eps if e & 0x80]) > 4:
            self.state["errors"].append("more IN endpoints than the S2 / S3 has (4 besides EP0)")
        self._dev, self._cfg, self._strs = dev, cfg, desc_strs
        self._cbs = (open_itf_cb, reset_cb, control_xfer_cb, xfer_cb)

    def active(self, v=None):
        if v is None:
            return self._on
        self._on = bool(v)
        self.state["active"] = self._on
        self._configured, self._busy, self._keys = False, {}, set()
        if self._on:
            cfg = self._cfg or self._driver.desc_cfg
            self.state["restored"] = cfg == self.BUILTIN_DEFAULT.desc_cfg
            ok = not self.state["errors"] and _os.environ.get("UPY_SIM_USB") != "unplugged"
            self._due = clock[0] + 30 if ok else None
        return self._on

    def submit_xfer(self, ep, buf):
        if not self._configured or ep in self._busy:
            return False
        if ep not in self._eps:
            raise ValueError("endpoint 0x{:02x} isn't in the configuration".format(ep))
        self._busy[ep] = bytes(buf)
        return True

    def remote_wakeup(self):
        return False

    # The computer.
    def _control(self, bm, req, value, index, length, data=None):
        setup = memoryview(_struct.pack("<BBHHH", bm, req, value, index, length))
        cb = self._cbs[2]
        r = cb(1, setup) if cb else False
        if r is False or r is None:
            return None  # stalled
        got = b""
        if r is not True:
            if bm & 0x80:
                got = bytes(memoryview(r)[:length])
            else:
                if len(r) < length or isinstance(r, bytes):
                    self.state["errors"].append("SET buffer can't take {} bytes".format(length))
                    return None
                r[:length] = data
            cb(2, setup)
        cb(3, setup)
        return got

    def _enumerate(self):
        open_cb, reset_cb = self._cbs[0], self._cbs[1]
        self.state["resets"] += 1
        if reset_cb:
            reset_cb()
        cfg, base = self._cfg, self._driver
        i, itfs, cur = 9, [], None
        while i < len(cfg):
            n, kind = cfg[i], cfg[i + 1]
            if kind == 4:
                cur = {"itf": cfg[i + 2], "class": cfg[i + 5], "sub": cfg[i + 6], "protocol": cfg[i + 7], "string": cfg[i + 8], "at": i, "end": i + n, "eps": []}
                itfs.append(cur)
            elif cur is not None:
                cur["end"] = i + n
                if kind == 0x21:
                    cur["report_len"] = _struct.unpack_from("<H", cfg, i + 7)[0]
                if kind == 5:
                    cur["eps"].append((cfg[i + 2], _struct.unpack_from("<H", cfg, i + 4)[0]))
            i += n
        self._configured = True
        for it in itfs:
            if it["itf"] < base.itf_max:
                continue
            if open_cb:
                open_cb(memoryview(cfg)[it["at"]:it["end"]])
            for ep, size in it["eps"]:
                self._eps[ep] = (it, size)
            name = None
            if it["string"] and self._strs is not None:
                try:
                    name = self._strs[it["string"]]
                except (KeyError, IndexError):
                    pass
            info = {"itf": it["itf"], "class": it["class"], "protocol": it["protocol"], "name": name}
            if it["class"] == 3:
                rep = self._control(0x81, 6, 0x2200, it["itf"], it.get("report_len", 0))
                info["report"] = rep.hex() if rep is not None else None
                if rep is not None and len(rep) != it.get("report_len"):
                    self.state["errors"].append("report descriptor is {} bytes, the HID descriptor says {}".format(len(rep), it.get("report_len")))
                self._control(0x21, 0x0A, 0, it["itf"], 0)
                if it["protocol"] == 1:
                    self._leds(it["itf"], 0)
            self.state["interfaces"].append(info)

    def _leds(self, itf, value):
        if self._control(0x21, 9, 0x0200, itf, 1, bytes((value,))) is not None:
            self.state["leds"].append(value)

    def _tick(self):
        if self._busy_tick or not self._on:
            return
        self._busy_tick = True
        try:
            if self._due is not None and clock[0] >= self._due:
                self._due = None
                self._enumerate()
            for ep, data in list(self._busy.items()):
                it, size = self._eps[ep]
                del self._busy[ep]
                if len(data) > size:
                    self.state["errors"].append("a {}-byte report on a {}-byte endpoint".format(len(data), size))
                if it["protocol"] == 1:
                    self._key_report(it["itf"], data)
                elif it["protocol"] == 2:
                    self._mouse_report(data)
                if self._cbs[3]:
                    self._cbs[3](ep, 0, len(data))
        finally:
            self._busy_tick = False

    def _key_report(self, itf, data):
        if len(data) != 8:
            self.state["errors"].append("a keyboard report of {} bytes".format(len(data)))
            return
        mods, keys = data[0], set(k for k in data[2:] if k)
        for k in sorted(keys - self._keys):
            named = _KEY_NAMES.get(k)
            plain = _US[k - 4] if 4 <= k < 4 + len(_US) and not named else None
            if mods & ~0x22 or not plain:
                names = [m for b, m in ((0x11, "CTRL"), (0x44, "ALT"), (0x88, "CMD"), (0x22, "SHIFT")) if mods & b and (m != "SHIFT" or not plain)]
                key = named or ("SPACE" if plain == " " else plain.upper() if plain else "0x{:02X}".format(k))
                self.state["typed"] += "{" + "+".join(names + [key]) + "}"
            else:
                self.state["typed"] += (_US_SHIFT if mods & 0x22 else _US)[k - 4]
            if k == 0x39:  # Caps Lock: the computer turns its light on or off
                self._leds(itf, (self.state["leds"][-1] if self.state["leds"] else 0) ^ 2)
        if mods and not keys and not self._keys:
            self.state["typed"] += "{" + "+".join(m for b, m in ((0x11, "CTRL"), (0x44, "ALT"), (0x88, "CMD"), (0x22, "SHIFT")) if mods & b) + "}"
        self._keys = keys

    def _mouse_report(self, data):
        m = self.state["mouse"]
        b, x, y = data[0], *_struct.unpack_from("<bb", data, 1)
        m["x"] += x
        m["y"] += y
        if len(data) > 3:
            m["wheel"] += _struct.unpack_from("<b", data, 3)[0]
        for bit, name in ((1, "left"), (2, "right"), (4, "middle")):
            if b & bit and not self._buttons & bit:
                m["clicks"].append(name)
        self._buttons = b


result["usb"] = None
if CHIP in ("ESP32S2", "ESP32S3"):
    sys.modules["machine"].USBDevice = USBDevice


# ── files put on the board first, stdin (the USB terminal) and select ─────────────────────
# UPY_SIM_BOARD: a folder whose contents are on the board's "/" before the run (a package such as
# Mini OS); its modules import with the board's open() and the stand-ins, as on the board.
# UPY_SIM_STDIN: what's typed on the USB terminal; "{WAIT 500}" waits that many virtual ms.
# UPY_SIM_KEYS: replaces the keyboard's script: text, keys as {UP}, {ESC}, {F5}, {CTRL+S}, and {WAIT ms}.
# UPY_SIM_MOUSE: replaces the mouse's script: moves "dx,dy[,buttons[,wheel]]" (buttons 1 left, 2 right), and {WAIT ms}.
# UPY_SIM_KEYBOARD: "passkey" makes the keyboard want a code typed on it; "passkey-wrong" types another one.
board_files = {}
if _os.environ.get("UPY_SIM_BOARD"):
    _shutil.copytree(_os.environ["UPY_SIM_BOARD"], root, dirs_exist_ok=True)
    for _d, _, _names in _os.walk(root):
        for _n in _names:
            with _open(_os.path.join(_d, _n), "rb") as _f:
                board_files[_os.path.join(_d, _n)] = _f.read()


class _BoardImports(_abc.MetaPathFinder, _abc.Loader):
    def find_spec(self, name, path=None, target=None):
        rel = _os.path.join(root, *name.split("."))
        for p, pkg in ((_os.path.join(rel, "__init__.py"), True), (rel + ".py", False)):
            if _os.path.isfile(p):
                return _imputil.spec_from_file_location(name, p, loader=self, submodule_search_locations=[rel] if pkg else None)
        return None

    def create_module(self, spec):
        return None

    def exec_module(self, m):
        m.__dict__["__builtins__"] = sim_builtins
        source = _open(m.__spec__.origin).read()
        if RADIO["free"] is not None and len(source) > 20000 and RADIO["free"] > 6 * 1024:
            radio_take(RADIO["free"] - 6 * 1024)  # the heap grows by the largest free block, whole
        exec(compile(source, m.__spec__.origin, "exec"), m.__dict__)


sys.meta_path.insert(0, _BoardImports())
sys.dont_write_bytecode = True
sys.print_exception = lambda e, f=None: traceback.print_exception(type(e), e, e.__traceback__, file=f or sys.stdout)


def _script(text):
    """[(virtual ms, piece)]: the text cut at {WAIT n} marks, each piece due once the waits before it pass."""
    out, t = [], 0
    for part in __import__("re").split(r"(\{WAIT \d+\})", text):
        if part.startswith("{WAIT "):
            t += int(part[6:-1])
        elif part:
            out.append((t, part))
    return out


class _Stdin:
    def __init__(self, text):
        self.chars = [(t, ch) for t, piece in _script(text) for ch in piece]

    def ready(self):
        return bool(self.chars) and self.chars[0][0] <= clock[0]

    def read(self, n=1):
        out = ""
        while len(out) < n and self.ready():
            out += self.chars.pop(0)[1]
        return out


class _Poll:
    def __init__(self):
        self.objs = []

    def register(self, obj, mask=1):
        self.objs.append(obj)

    def unregister(self, obj):
        self.objs.remove(obj)

    def poll(self, timeout=-1):
        ready = [(o, 1) for o in self.objs if getattr(o, "ready", lambda: False)()]
        if not ready and timeout:
            spend(timeout if timeout > 0 else 10)
        return ready


stdin = _Stdin(_os.environ.get("UPY_SIM_STDIN", ""))
mod("select", poll=_Poll, POLLIN=1, POLLOUT=4, POLLERR=8, POLLHUP=16)
_KEYS = {"UP": 0x52, "DOWN": 0x51, "LEFT": 0x50, "RIGHT": 0x4F, "ESC": 0x29, "ENTER": 0x28, "BS": 0x2A, "TAB": 0x2B, "DEL": 0x4C,
         "HOME": 0x4A, "END": 0x4D, "PGUP": 0x4B, "PGDN": 0x4E, "CAPS": 0x39, **{"F{}".format(i): 0x39 + i for i in range(1, 13)}}
_PLAIN = "abcdefghijklmnopqrstuvwxyz1234567890\n\x1b\b\t -=[]\\#;'`,./"
_SHIFTED = "ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()\n\x1b\b\t _+{}|~:\"~<>?"


def _keys_script(text, gap=60):
    """Boot keyboard reports for a key script (see UPY_SIM_KEYS)."""
    out, wait = [], 0
    for t, piece in _script(text):
        delay = t - wait
        wait = t
        presses = []
        for tok in __import__("re").findall(r"\{[A-Z0-9+]+\}|.", piece, flags=16):
            if len(tok) > 2 and tok[0] == "{":
                name = tok[1:-1]
                mods = 1 if name.startswith("CTRL+") else 0
                name = name[5:] if mods else name
                presses.append((mods, _KEYS[name] if name in _KEYS else 4 + _PLAIN.index(name.lower())))
            elif tok in _PLAIN:
                presses.append((0, 4 + _PLAIN.index(tok)))
            else:
                presses.append((2, 4 + _SHIFTED.index(tok)))
        for i, (mods, u) in enumerate(presses):
            out += [(delay + gap if i == 0 else gap, bytes((mods, 0, u, 0, 0, 0, 0, 0))), (gap, bytes(8))]
            delay = 0
    return out


def _mouse_script(text, gap=20):
    """Mouse reports for a mouse script (see UPY_SIM_MOUSE): "dx,dy[,buttons[,wheel]]" moves."""
    out, wait = [], 0
    for t, piece in _script(text):
        delay, wait = t - wait, t
        for tok in piece.split():
            n = [int(v) for v in tok.split(",")] + [0, 0]
            out.append(_move(n[0], n[1], n[2], n[3], delay + gap))
            delay = 0
    return out


if _os.environ.get("UPY_SIM_KEYS") is not None:
    PEERS[0].script, PEERS[0].again = _keys_script(_os.environ["UPY_SIM_KEYS"]), None
if _os.environ.get("UPY_SIM_MOUSE") is not None:
    PEERS[1].script = _mouse_script(_os.environ["UPY_SIM_MOUSE"])
if _os.environ.get("UPY_SIM_MOUSE_KIND") == "quirky":
    PEERS[1].gatt, PEERS[1].mtu, PEERS[1].stuck = _gatt(QUIRKY_MOUSE_SERVICES), 23, True
    PEERS[1].script = [(g, _to12(r)) for g, r in PEERS[1].script]
if _os.environ.get("UPY_SIM_BLE_ON") == "1":  # left on by a run before
    BLE().on = True
if _os.environ.get("UPY_SIM_KEYBOARD", "").startswith("passkey"):  # a keyboard that wants a code typed on it
    PEERS[0].mitm = PEERS[0].secreq = True
    PEERS[0].typo = _os.environ["UPY_SIM_KEYBOARD"] == "passkey-wrong"

# ── Run ────────────────────────────────────────────────────────────────────────────────────
code = _open(path).read()
out = io.StringIO()
real_stdout, real_stdin = sys.stdout, sys.stdin
sys.stdout, sys.stdin = out, stdin
try:
    exec(compile(code, path, "exec"), {"__name__": "__main__", "__builtins__": sim_builtins})
    visitors()
    result["ok"] = True
except _Stop:
    result["ok"] = True
except KeyboardInterrupt:
    result["ok"] = True
    result["interrupted"] = True  # the example didn't catch Stop itself
except BaseException:
    result["error"] = traceback.format_exc(limit=6)
finally:
    sys.stdout, sys.stdin = real_stdout, real_stdin
result["out"] = out.getvalue()
result["oled"] = I2C_DEVICES[0x3C].report()
result["texts"] = texts
for dirpath, _, names in _os.walk(root):
    for n in names:
        p = _os.path.join(dirpath, n)
        with _open(p, "rb") as f:
            data = f.read()
        if board_files.get(p) != data:  # what the run wrote (not the files put there first, unchanged)
            result["files"]["/" + _os.path.relpath(p, root)] = data.decode("utf-8", "replace")
print(json.dumps(result))
