#!/usr/bin/env python3
"""Checks a board's I2C bus from its >>> prompt: the SDA / SCL levels (both 1 when idle, through the
pull-ups), a scan, and if nothing answers, a bus recovery (nine SCL pulses and a STOP, which frees a
device stuck holding SDA low after a reset mid-transfer), then a scan again. Writes nothing.

    .venv/bin/python testing/scripts/probe-i2c.py <port> [SDA] [SCL]    (default 8 9)
"""
import sys
import time

import serial

sda = sys.argv[2] if len(sys.argv) > 2 else "8"
scl = sys.argv[3] if len(sys.argv) > 3 else "9"
p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.1
p.open()
p.write(b"\r\x03\x03")
time.sleep(0.5)
p.read(65536)
code = f"""
from machine import Pin, I2C, SoftI2C
import time
def _lv():
    return Pin({sda}, Pin.IN).value(), Pin({scl}, Pin.IN).value()
print('levels sda,scl (no pull):', _lv())
print('levels with pull-ups:', Pin({sda}, Pin.IN, Pin.PULL_UP).value(), Pin({scl}, Pin.IN, Pin.PULL_UP).value())
print('scan:', [hex(a) for a in I2C(0, sda=Pin({sda}), scl=Pin({scl})).scan()])
c = Pin({scl}, Pin.OPEN_DRAIN, value=1); d = Pin({sda}, Pin.OPEN_DRAIN, value=1)
for _ in range(9):
    c.value(0); time.sleep_us(10); c.value(1); time.sleep_us(10)
d.value(0); time.sleep_us(10); c.value(1); time.sleep_us(10); d.value(1)
print('after recovery, levels:', _lv())
print('scan:', [hex(a) for a in I2C(0, sda=Pin({sda}), scl=Pin({scl})).scan()])
print('soft scan:', [hex(a) for a in SoftI2C(sda=Pin({sda}), scl=Pin({scl})).scan()])
"""
p.write(b"\x05")  # paste mode: the lines go in as written
time.sleep(0.2)
p.write(code.encode().replace(b"\n", b"\r"))
p.write(b"\x04")
out, end = b"", time.time() + 6
while time.time() < end:
    out += p.read(4096)
text = out.decode("utf-8", "replace")
print("\n".join(l for l in text.splitlines() if not l.startswith("===")))
