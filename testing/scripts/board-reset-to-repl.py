#!/usr/bin/env python3
"""Resets a MicroPython board (machine.reset() from its prompt) and breaks into its REPL with
Ctrl-C while it boots, before its main.py gets far (e.g. before a main.py program turns Bluetooth
on). Prints what the board said. Writes nothing; never sends Ctrl-D.

    .venv/bin/python testing/scripts/board-reset-to-repl.py <port>

The port stays open across the reset (an ESP32-C3's USB-Serial/JTAG survives a software reset).
"""
import sys
import time

import serial

p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.02
p.open()  # DTR and RTS as the OS sets them
p.write(b"\r\x03\x03")
time.sleep(0.4)
p.read(65536)
p.write(b"import machine; machine.reset()\r\n")
heard, end = b"", time.time() + 5
while time.time() < end:
    p.write(b"\x03")
    heard += p.read(4096)
    if heard.count(b">>> ") and b"entry 0x" in heard and heard.rstrip().endswith(b">>>"):
        break
time.sleep(0.5)
p.write(b"\r\x03")
time.sleep(0.4)
heard += p.read(65536)
text = heard.decode("utf-8", "replace").replace("\x03", "")
print(text[-1500:])
print("at the prompt" if text.rstrip().endswith(">>>") else "NOT at the prompt")
