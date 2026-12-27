#!/usr/bin/env python3
"""Runs ESP Workbench's Bluetooth keyboard example (ble_keyboard.py) on a real board, from RAM over
its USB serial port, and prints what the board says as it says it. Someone at the board pairs a
keyboard (types the code the OLED shows, then Enter) and types on it.

    .venv/bin/python testing/scripts/test-ble-keyboard-board.py <port> [seconds] [--set NAME=VALUE ...] [--until TEXT] [--no-screen] [--main] [--reset]

It stops the program with Ctrl-C (as Stop does) after [seconds] (default 180), or soon after TEXT
was printed (e.g. --until "typed: "), and leaves the board at its >>> prompt. Opening the port doesn't
reset the board, and it never sends Ctrl-D to an empty raw REPL. The example writes /ble_hid.json (the
bond keys) when a device pairs; this script writes nothing else.
A crash (Guru Meditation) reboots the board into its own main.py; then it's stopped with Ctrl-C too,
and the run FAILs. Checks: no crash, no Python error, a device paired (or came back bonded).
--no-screen draws into memory instead of the OLED (for a screen that's missing or loosely wired):
the code to type is then only in what the board prints. --main runs the board's own /main.py instead
(e.g. Mini OS, with the files already on the board) rather than the example from the repo. --reset
resets the board (machine.reset()) and watches what its main.py does at boot, as it does on power-up.
"""
import os
import re
import struct
import sys
import time

import serial

HERE = os.path.dirname(os.path.abspath(__file__))
EXAMPLE = os.path.join(HERE, "../../docs/public/mount/opt/apps/esp-workbench/examples/ble_keyboard.py")

args, sets, until, rest = sys.argv[1:], {}, None, []
while args:
    a = args.pop(0)
    if a == "--set":
        k, v = args.pop(0).split("=", 1)
        sets[k] = v
    elif a == "--until":
        until = args.pop(0).encode()
    elif a == "--no-screen":
        sets["no_screen"] = True
    elif a == "--main":
        sets["main"] = True
    elif a == "--reset":
        sets["reset"] = True
    else:
        rest.append(a)
PATH = rest[0]
SECONDS = float(rest[1]) if len(rest) > 1 else 180

p = serial.Serial()
p.port, p.baudrate, p.timeout = PATH, 115200, 0.05
p.open()  # DTR and RTS as the OS sets them: pyserial clearing them can reset a C3


def show(got):
    sys.stdout.write(got.decode("utf-8", "replace").replace("\x04", ""))
    sys.stdout.flush()


def read_until(marker, timeout, echo=False):
    buf, end = b"", time.time() + timeout
    while time.time() < end:
        got = p.read(4096)
        if got and echo:
            show(got)
        buf += got
        if marker in buf:
            return buf
    raise TimeoutError("waited for %r, got %r" % (marker, buf[-300:]))


def read_n(n, timeout=3):
    buf, end = b"", time.time() + timeout
    while len(buf) < n and time.time() < end:
        buf += p.read(n - len(buf))
    return buf


def to_prompt():
    """Stops whatever runs (Ctrl-C, twice) and waits for the friendly >>> prompt."""
    for _ in range(3):
        p.write(b"\r\x03\x03")
        try:
            read_until(b">>> ", 3)
            return
        except TimeoutError:
            pass
    raise TimeoutError("no >>> prompt")


def paste(code):
    """Sends code in the raw REPL's raw-paste mode; it compiles and starts once it's all there."""
    p.write(b"\x01")
    read_until(b"raw REPL; CTRL-B to exit\r\n>", 3)
    data = code.encode()
    p.write(b"\x05A\x01")
    if read_n(2) != b"R\x01":
        raise RuntimeError("the board has no raw-paste mode")
    win = struct.unpack("<H", read_n(2))[0]
    room, i = win, 0
    while i < len(data):
        while room <= 0 or p.in_waiting:
            b = p.read(1)
            if b == b"\x01":
                room += win
            elif b == b"\x04":
                raise RuntimeError("the board ended the paste early")
        n = min(room, len(data) - i)
        p.write(data[i:i + n])
        i, room = i + n, room - n
    p.write(b"\x04")
    read_until(b"\x04", 10)


code = open(EXAMPLE).read()
RESET = sets.pop("reset", False)
if sets.pop("main", False):
    code = "exec(open('/main.py').read(), {'__name__': '__main__'})\n"
if sets.pop("no_screen", False):
    NO_SCREEN = (
        "class _NoScreen(framebuf.FrameBuffer):  # test-ble-keyboard-board.py --no-screen\n"
        "    def __init__(self, w, h):\n"
        "        super().__init__(bytearray(w * h // 8), w, h, framebuf.MONO_VLSB)\n"
        "    def show(self):\n"
        "        pass\n"
        "    def off(self):\n"
        "        pass\n"
        "    def cmd(self, *a):\n"
        "        pass\n"
        "oled = _NoScreen(128, HEIGHT)\n"
        "print('No screen: drawing into memory')\n")
    code, n = re.subn(r"(?m)^oled = open_oled\(\)\n", lambda m: NO_SCREEN, code)
    if n != 1:
        sys.exit("no 'oled = open_oled()' line")
for k, v in sets.items():
    code, n = re.subn(r"(?m)^%s = .*$" % re.escape(k), "%s = %s" % (k, v), code)
    if not n:
        sys.exit("no setting %s" % k)

heard, end = b"", time.time() + 1.0
while time.time() < end:
    heard += p.read(4096)
print("heard before stopping it:", repr(heard[-200:]) if heard else "nothing (no program printing)")
to_prompt()
if RESET:
    p.write(b"import machine; machine.reset()\r\n")
    print("── reset: watching its main.py for up to %ds ──" % SECONDS)
else:
    paste(code)
if not RESET:
    print("── running %s for up to %ds ──" % ("the board's /main.py" if code.startswith("exec(open('/main.py')") else "ble_keyboard.py from RAM (%d bytes)" % len(code), SECONDS))

buf, end, crashed, stop_at = b"", time.time() + SECONDS, False, None
while time.time() < end and b"\x04>" not in buf:
    got = p.read(4096)
    if got:
        show(got)
        buf += got
    if b"Guru Meditation" in buf or b"Rebooting..." in buf:
        crashed = True
        time.sleep(4)  # the dump, the reboot, then its own main.py starts
        show(p.read(65536))
        break
    if until and until in buf and stop_at is None:
        stop_at = time.time() + 3
    if stop_at and time.time() > stop_at:
        break
if not crashed and b"\x04>" not in buf:
    p.write(b"\x03")  # Stop
    try:
        buf += read_until(b"\x04>", 10, echo=True)
    except TimeoutError:
        pass
p.write(b"\x02")  # out of the raw REPL (after a crash: harmless)
to_prompt()  # after a crash this stops the board's main.py
print("\n── back at >>> ──")

out = buf.decode("utf-8", "replace")
failed = 0


def check(cond, what):
    global failed
    print(("PASS " if cond else "FAIL ") + what)
    failed += 0 if cond else 1


check(not crashed, "no crash (Guru Meditation)")
check("Traceback" not in out, "no Python error")
check("Paired with" in out or "Back:" in out, "a device paired, or came back bonded")
codes = re.findall(r"wants a code: type (\d{6})", out)
if codes:
    print("codes shown:", ", ".join(codes))
typed = [l for l in out.splitlines() if l.startswith("typed: ") or l.startswith("key: ")]
if typed:
    print("typed:", typed[:10])
p.close()
sys.exit(1 if failed else 0)
