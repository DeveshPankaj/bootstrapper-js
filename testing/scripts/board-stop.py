#!/usr/bin/env python3
"""Stops whatever a MicroPython board runs (Ctrl-C, as Stop does), leaves the raw REPL if it was
in it (Ctrl-B), and prints what the board said until its >>> prompt. Writes nothing; no Ctrl-D.

    .venv/bin/python testing/scripts/board-stop.py <port>
"""
import sys
import time

import serial

p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.1
p.open()  # DTR and RTS as the OS sets them
out = b""
p.write(b"\x03")
end = time.time() + 4
while time.time() < end:
    out += p.read(4096)
p.write(b"\x02\r\x03")
time.sleep(0.5)
out += p.read(65536)
text = out.decode("utf-8", "replace").replace("\x04", "")
print(text[-1200:])
print("at the prompt" if text.rstrip().endswith(">>>") else "NOT at the prompt")
