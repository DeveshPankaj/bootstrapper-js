#!/usr/bin/env python3
"""Shows how Mini OS's Bluetooth part (minios/hid.py, the board's own copy) sees one keyboard or
mouse: its HID characteristics, the MTU, the report map (hex) and what it was parsed into, which
reports got subscribed, and the raw reports it sends. Runs from RAM over USB; writes no files (the
bond store isn't saved, so a device paired before must come back bonded, not pair anew).

    .venv/bin/python testing/scripts/probe-hid-device.py <port> arcticfox [seconds] [--no-reset]

NAME is part of the device's name (any case). Only that device is connected, bonded or in pairing
mode. Someone moves and clicks it meanwhile. Stops Mini OS (Ctrl-C) first, and resets the board at
the end, so its main.py starts again as it was (--no-reset: leave it at >>>). No Ctrl-D.
"""
import os
import struct
import sys
import time

import serial

args = [a for a in sys.argv[1:] if not a.startswith("--")]
PATH, NAME = args[0], args[1].lower()
SECONDS = int(args[2]) if len(args) > 2 else 90
RESET = "--no-reset" not in sys.argv

PROBE = r'''
import sys, time, binascii
for _m in [k for k in sys.modules if k.startswith("minios")]:
    del sys.modules[_m]
import minios.hid as H
NAME, SECONDS = %r, %d
hx = lambda b: binascii.hexlify(bytes(b)).decode()
_parse0 = H.parse_report_map
def _parse(m):
    print("MAP", len(m), "bytes")
    for i in range(0, len(m), 32):
        print("  " + hx(m[i:i + 32]))
    r = _parse0(m)
    print("LAYOUTS", r)
    return r
H.parse_report_map = _parse
C = H.HidHost
_until0, _read0, _desc0, _sub0, _handle0 = C._until, C._read, C._descriptors, C._subscribe, C._handle
def _until(self, d, done, ms, results=()):
    got, data = _until0(self, d, done, ms, results)
    if done == H._MTU:
        print("MTU", data[1])
    elif done == H._SERVICE_DONE:
        print("HID SERVICE", [(s[1], s[2]) for s in got])
    elif done == H._CHAR_DONE:
        for ch in got:
            print("CHAR value", ch[2], "end", ch[1], "props", hex(ch[3]), ch[4])
    return got, data
def _read(self, d, h):
    v = _read0(self, d, h)
    print("READ", h, len(v), "bytes", hx(v[:16]))
    return v
def _desc(self, d, ch):
    r = _desc0(self, d, ch)
    print("DESCRIPTORS of", ch[2], [(h, str(u)) for h, u in r])
    return r
def _sub(self, d, ch, layout):
    _sub0(self, d, ch, layout)
    print("SUBSCRIBE", ch[2], ch[4], layout, "->", "on" if ch[2] in d.layouts else "NOT (no CCCD)")
seen, heard = [0], {}
def _handle(self, event, data):
    if event == H._NOTIFY and seen[0] < 60:
        seen[0] += 1
        print("NOTIFY", data[1], hx(data[2]))
    elif event == H._SCAN_RESULT:
        t, a, adv_type, rssi, adv = data
        name, kind = H._name(adv) if adv else None, H._hid_kind(adv) if adv else None
        key = (bytes(a), adv_type)
        # Once each: anything HID, named like NAME, known, or a directed advert (adv_type 1: a bonded
        # device calling its host, with no name or appearance in it).
        if key not in heard and (kind is not None or adv_type == 1 or bytes(a) in self.known or (name and NAME in name.lower())):
            heard[key] = 1
            print("HEARD", H._addr_text(a), "addr_type", t, "adv_type", adv_type, "rssi", rssi, "name", name, "kind", kind, "known" if bytes(a) in self.known else "")
    _handle0(self, event, data)
C._until, C._read, C._descriptors, C._subscribe, C._handle = _until, _read, _desc, _sub, _handle
moves = [0]
def on_mouse(b, x, y, w):
    if moves[0] < 40:
        moves[0] += 1
        print("MOUSE buttons", b, "dx", x, "dy", y, "wheel", w)
h = C(lambda k, m: print("KEY", repr(k), m), on_mouse, print, NAME)
h._save = lambda: None
h.known = {a: v for a, v in h.known.items() if NAME in v[1].lower()}
print("known:", [v[1:] for v in h.known.values()], "- move or click it now")
end = time.ticks_add(time.ticks_ms(), SECONDS * 1000)
try:
    while time.ticks_diff(end, time.ticks_ms()) > 0:
        h.poll()
        time.sleep_ms(5)
finally:
    for d in h.devices.values():
        print("DEVICE", d.name, "kinds", d.kinds, "layouts", d.layouts)
    h.close()
    print("PROBE DONE")
''' % (NAME, SECONDS)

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
    for _ in range(3):
        p.write(b"\r\x03\x03")
        try:
            read_until(b">>> ", 3)
            return
        except TimeoutError:
            pass
    raise TimeoutError("no >>> prompt")


def paste(code):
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


to_prompt()
paste(PROBE)
print("── probing %r for %ds ──" % (NAME, SECONDS))
buf, end = b"", time.time() + SECONDS + 15
while time.time() < end and b"\x04>" not in buf:
    got = p.read(4096)
    if got:
        show(got)
        buf += got
    if b"Guru Meditation" in buf or b"Rebooting..." in buf:
        time.sleep(4)
        show(p.read(65536))
        print("\nCRASHED")
        break
if b"\x04>" not in buf and b"CRASHED" not in buf:
    p.write(b"\x03")
    try:
        read_until(b"\x04>", 10, echo=True)
    except TimeoutError:
        pass
p.write(b"\x02")
to_prompt()
if RESET:
    p.write(b"import machine; machine.reset()\r\n")
    time.sleep(1)
    print("\n── reset: its main.py starts again ──")
else:
    print("\n── left at >>> ──")
p.close()
