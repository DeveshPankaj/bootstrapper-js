#!/usr/bin/env python3
"""Runs ESP Workbench's OLED examples on a real board with an OLED on I2C, over its USB serial port,
and checks what the board says: the screen found, no error, cleared and off after Stop. It can't see
the screen: watch it while this runs.

    .venv/bin/python testing/scripts/test-oled-board.py <port> [seconds] [--set NAME=VALUE ...] [--only oled_clock]

Opening the port doesn't reset the board (DTR and RTS stay as the OS sets them, as probe-board.py
does). It stops whatever runs (Ctrl-C, as Stop does), scans I2C on the examples' pins, runs each
example from RAM in the raw REPL (raw-paste, so long code arrives whole) for [seconds] (default 8),
stops it with Ctrl-C, and leaves the board at its >>> prompt. It writes nothing to the board's files
and never sends Ctrl-D to an empty raw REPL (that would soft-reset it). --set replaces a setting line
(NAME = VALUE, as Python), e.g. --set DRIVER='"SH1106"' --set SDA_PIN=5.
"""
import os
import re
import struct
import sys
import time

import serial

HERE = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.join(HERE, "../../docs/public/mount/opt/apps/esp-workbench/examples")
EXAMPLES = ["oled_hello", "oled_status", "oled_clock"]

args, sets, only = sys.argv[1:], {}, []
rest = []
while args:
    a = args.pop(0)
    if a == "--set":
        k, v = args.pop(0).split("=", 1)
        sets[k] = v
    elif a == "--only":
        only.append(args.pop(0))
    else:
        rest.append(a)
PATH = rest[0]
SECONDS = float(rest[1]) if len(rest) > 1 else 8

p = serial.Serial()
p.port, p.baudrate, p.timeout = PATH, 115200, 0.05
p.open()


def read_until(marker, timeout, show=False):
    buf, end = b"", time.time() + timeout
    while time.time() < end:
        got = p.read(4096)
        if got and show:
            sys.stdout.write(got.decode("utf-8", "replace").replace("\x04", ""))
            sys.stdout.flush()
        buf += got
        if marker in buf:
            return buf
    raise TimeoutError("waited for %r, got %r" % (marker, buf[-300:]))


def read_n(n, timeout=3):
    buf, end = b"", time.time() + timeout
    while len(buf) < n and time.time() < end:
        buf += p.read(n - len(buf))
    return buf


def enter_raw():
    p.write(b"\r\x03\x03")
    time.sleep(0.3)
    p.read(65536)
    p.write(b"\x01")
    read_until(b"raw REPL; CTRL-B to exit\r\n>", 3)


def run(code, seconds=None, timeout=30):
    """Runs code in the raw REPL; with seconds, stops it with Ctrl-C after that long. Returns (out, err)."""
    data = code.encode()
    p.write(b"\x05A\x01")  # raw-paste: the board grants a window and widens it as it reads
    head = read_n(2)
    if head == b"R\x01":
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
        read_until(b"\x04", 10)  # the end of the paste, acknowledged; then it compiles and runs
    else:  # no raw-paste: plain raw mode, in small pieces
        if head:
            read_until(b">", 2)
        for i in range(0, len(data), 128):
            p.write(data[i:i + 128])
            time.sleep(0.01)
        p.write(b"\x04")
        read_until(b"OK", 5)
    if seconds is None:
        buf = read_until(b"\x04>", timeout, show=True)
    else:
        buf = b""
        end = time.time() + seconds
        while time.time() < end and b"\x04>" not in buf:
            got = p.read(4096)
            sys.stdout.write(got.decode("utf-8", "replace").replace("\x04", ""))
            sys.stdout.flush()
            buf += got
        if b"\x04>" not in buf:
            p.write(b"\x03")  # Stop
            buf += read_until(b"\x04>", 10, show=True)
    body = buf[: buf.rindex(b"\x04>")]
    out, _, err = body.partition(b"\x04")
    return out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


def setting(code, name, value):
    code, n = re.subn(r"(?m)^%s = .*$" % re.escape(name), "%s = %s" % (name, value), code)
    return code if n else None


failed = 0


def check(cond, what):
    global failed
    print(("PASS " if cond else "FAIL ") + what)
    failed += 0 if cond else 1


heard, end = b"", time.time() + 1.0
while time.time() < end:
    heard += p.read(4096)
print("heard before stopping it:", repr(heard[-200:]) if heard else "nothing (no program printing)")
enter_raw()
probe = '''
def _wb():
    import os
    from machine import I2C, Pin
    m = os.uname().machine
    chip = m.split()[-1].replace("-", "")
    sda = %s
    scl = %s
    i2c = I2C(0, sda=Pin(sda), scl=Pin(scl), freq=400000)
    found = i2c.scan()
    print("board:", m, "MicroPython", os.uname().release)
    print("I2C on SDA GPIO%%d / SCL GPIO%%d: %%s" %% (sda, scl, ", ".join("0x%%02X" %% a for a in found) or "nothing"))
    for a in found:
        if a in (0x3C, 0x3D):
            try:
                print("status byte at 0x%%02X: 0x%%02X" %% (a, i2c.readfrom(a, 1)[0]))
            except OSError as e:
                print("status byte at 0x%%02X: %%s" %% (a, e))
_wb()
del _wb
''' % (sets.get("SDA_PIN", '{"ESP32": 21, "ESP32C6": 23}.get(chip, 8)'), sets.get("SCL_PIN", '{"ESP32": 22, "ESP32C6": 22}.get(chip, 9)'))
out, err = run(probe)
check(not err.strip(), "I2C scan ran" + (": " + err.strip().splitlines()[-1] if err.strip() else ""))
check(" 0x3C" in out or " 0x3D" in out, "an OLED answers at 0x3C or 0x3D")

for name in only or EXAMPLES:
    code = open(os.path.join(DIR, name + ".py")).read()
    for k, v in sets.items():
        code = setting(code, k, v) or code
    print("\n--- %s, %g s (watch the screen) ---" % (name, SECONDS))
    out, err = run(code, SECONDS)
    check(not err.strip(), "%s ran without an error%s" % (name, ": " + err.strip().splitlines()[-1] if err.strip() else ""))
    check("OLED at 0x" in out, "%s found the screen" % name)
    check("Screen cleared and off." in out, "%s cleared the screen and turned it off when stopped" % name)

p.write(b"\x02")  # leave the raw REPL: the board's >>> prompt again
time.sleep(0.3)
p.read(65536)
p.close()
print("\n%s" % ("all passed" if not failed else "%d failed" % failed))
sys.exit(1 if failed else 0)
