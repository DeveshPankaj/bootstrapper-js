# USB keyboard and mouse: the S3's own USB port becomes a keyboard and a mouse for the computer.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# An ESP32-S3 dev board has two USB ports: one goes through a USB-to-serial chip (UART, "COM"),
# and the other is the S3's own USB (OTG, "USB"). Connect ESP Workbench through the UART one and
# plug the other into the computer too: this program adds a keyboard and a mouse to that port
# (its serial REPL stays), so the computer sees the board as both.
# A line typed in the box under the output is typed on the computer, US layout. {enter}, {tab},
# {esc}, {bs}, {up}, {f5}, {ctrl+c}, {cmd+space} and so on press keys; nothing presses Enter on its
# own. Lines starting with / move the mouse: /move 100 -50, /click, /right, /double, /scroll -3,
# /circle 80, /help. The BOOT button types TEXT.
import os
import struct
import sys
import time
import select
import machine
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
DELAY_S = 3  # seconds to click into another window before the typing starts
MOUSE = True  # also be a mouse (uses one more USB endpoint)
BUTTON_PIN = 0  # the BOOT button
TEXT = "Hello from the ESP32-S3!"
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


HELP = """Type a line in the box below and press Enter: it's typed on the computer after {} s.
  {{enter}} {{tab}} {{esc}} {{bs}} {{del}} {{up}} {{down}} {{left}} {{right}} {{home}} {{end}} {{f1}}…{{f12}} {{caps}} press keys,
  {{ctrl+c}} {{cmd+space}} {{alt+tab}} {{shift+tab}} with modifiers; {{lbrace}} {{rbrace}} type {{ and }}.
  /move dx dy   /click   /right   /middle   /double   /scroll n   /circle r   /now (no wait)   /help"""


def circle(hid, r):
    import math
    steps = 36
    x = y = 0
    for i in range(1, steps + 1):
        nx, ny = round(r * math.cos(2 * math.pi * i / steps)) - r, round(r * math.sin(2 * math.pi * i / steps))
        hid.mouse(nx - x, ny - y)
        x, y = nx, ny
        time.sleep_ms(10)


def run_line(hid, line, wait):
    if line.startswith("/"):
        words = line[1:].split()
        cmd, args = (words[0].lower(), words[1:]) if words else ("help", [])
        nums = []
        for a in args:
            try:
                nums.append(int(a))
            except ValueError:
                print("Not a number: " + a)
                return
        if cmd == "help":
            print(HELP.format(DELAY_S))
            return
        if cmd == "now":
            return "now"
        if not hid.ready("mouse"):
            print("No mouse: " + ("the computer hasn't opened it yet." if MOUSE else "MOUSE is off."))
            return
        if cmd == "move" and len(nums) == 2:
            hid.mouse(nums[0], nums[1])
        elif cmd in ("click", "right", "middle", "double"):
            hid.click({"right": 2, "middle": 4}.get(cmd, 1), 2 if cmd == "double" else 1)
        elif cmd == "scroll" and len(nums) == 1:
            hid.mouse(wheel=nums[0])
        elif cmd == "circle":
            circle(hid, nums[0] if nums else 60)
        else:
            print("Unknown: /{}. /help lists them.".format(cmd))
            return
        print("mouse: " + line)
        return
    keys = presses(line)
    if not keys:
        return
    if not hid.ready("keyboard"):
        print("The computer hasn't opened the keyboard yet: is the S3's own USB port plugged in?")
        return
    if wait:
        print("Typing in {} s: click into the window it should go to…".format(DELAY_S))
        time.sleep_ms(DELAY_S * 1000)
    if hid.type(keys):
        print("typed {} key{}: {}".format(len(keys), "" if len(keys) == 1 else "s", line))


def main():
    if not hasattr(machine, "USBDevice"):
        if CHIP in ("ESP32S2", "ESP32S3"):
            print("This MicroPython has no machine.USBDevice: flash MicroPython 1.24 or newer (Flash tab).")
        else:
            print("The {} has no USB port of its own to be a keyboard with: this needs an ESP32-S3 (or S2).".format(CHIP))
        return
    hid = HidPorts(MOUSE)
    button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)
    poller = select.poll()
    poller.register(sys.stdin, select.POLLIN)
    print("Adding a keyboard{} to the S3's own USB port…".format(" and a mouse" if MOUSE else ""))
    hid.start()
    print(HELP.format(DELAY_S))
    line, wait, was_down, told, started = "", True, False, False, time.ticks_ms()
    try:
        while True:
            while poller.poll(0):
                c = sys.stdin.read(1)
                if c in ("\r", "\n"):
                    if line.strip():
                        if run_line(hid, line.strip(), wait) == "now":
                            wait = False
                            print("Typing at once from now on.")
                    line = ""
                elif c == "\x7f" or c == "\b":
                    line = line[:-1]
                elif c >= " ":
                    line += c
            down = button.value() == 0
            if down and not was_down and hid.ready("keyboard") and hid.type(presses(TEXT)):
                print("BOOT: typed " + TEXT)
            was_down = down
            if not told and not hid.opened and time.ticks_diff(time.ticks_ms(), started) > 5000:
                told = True
                print("The computer hasn't opened the keyboard: plug the S3's own USB port in too.")
            time.sleep_ms(20)
    finally:
        hid.stop()
        print("The USB port is a plain serial port again.")


try:
    main()
except KeyboardInterrupt:
    pass
