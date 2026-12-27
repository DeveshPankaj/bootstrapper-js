#!/usr/bin/env python3
"""Asks a board at its >>> prompt what answers on I2C (SDA 8, SCL 9) and whether Bluetooth turns on (bluetooth.BLE().active(True)), a few
times, and prints what it says. Writes nothing; opening the port doesn't reset the board.

    .venv/bin/python testing/scripts/probe-ble-active.py <port> [--cycle]

--cycle then turns it off and on again (on MicroPython 1.29 on a C3, on again fails with EIO).
"""
import sys
import time

import serial

p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.1
p.open()
p.write(b"\r\x03\x03")
time.sleep(0.5)
p.read(65536)
lines = [
    "import bluetooth, gc, os",
    "b = bluetooth.BLE()",
    "print('active before:', b.active())",
    "print('free:', gc.mem_free(), os.uname().release)",
    "from machine import I2C, Pin; print('i2c:', [hex(a) for a in I2C(0, sda=Pin(8), scl=Pin(9)).scan()])",
    "r = []",
    "exec(\"for i in range(3):\\n try:\\n  b.active(True); r.append('on, try %d' % i); break\\n except OSError as e:\\n  r.append('try %d: %s' % (i, e))\")",
    "print(r)",
    "print('active now:', b.active())",
]
if "--cycle" in sys.argv:
    lines += ["b.active(False)", "print('off:', b.active())", "r = []", [l for l in lines if l.startswith('exec')][0], "print('on again:', r, b.active())"]
for line in lines:
    p.write(line.encode() + b"\r\n")
    time.sleep(6 if "exec" in line else 0.4)
out, end = b"", time.time() + 3
while time.time() < end:
    out += p.read(4096)
print(out.decode("utf-8", "replace"))
