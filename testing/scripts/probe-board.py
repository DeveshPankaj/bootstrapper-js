#!/usr/bin/env python3
"""Says what firmware a board on a serial port answers as: ESP-SDR or MicroPython, without
writing anything to it. Opening doesn't reset the board (DTR and RTS stay as the OS sets them).

    .venv/bin/python testing/scripts/probe-board.py <port> [baud]

It listens first, then asks ESP-SDR's VERSION; only if that gets no answer does it send Ctrl-C
(which stops a running MicroPython program, as Stop does) and look for the >>> prompt. With
--restore it then sends Ctrl-D (soft reset), so boot.py and main.py run again as they did.
"""
import sys
import time

import serial

args = [a for a in sys.argv[1:] if not a.startswith("--")]
PATH = args[0]
BAUD = int(args[1]) if len(args) > 1 else 115200
RESTORE = "--restore" in sys.argv

p = serial.Serial()
p.port, p.baudrate, p.timeout = PATH, BAUD, 0.05
p.open()


def read_for(seconds):
    end, buf = time.time() + seconds, b""
    while time.time() < end:
        buf += p.read(4096)
    return buf


heard = read_for(1.0)
print("heard while listening:", heard[-300:])
p.write(b"VERSION\n")
p.flush()
reply = read_for(1.0)
print("VERSION reply:", reply[-300:])
if b'"version"' in reply or b"esp-sdr" in reply.lower() or b"ERR" in reply:
    print("RESULT: ESP-SDR")
else:
    p.write(b"\r\x03\x03")
    p.flush()
    reply = read_for(1.0)
    print("Ctrl-C reply:", reply[-300:])
    if b">>>" in reply or b">>>" in heard:
        print("RESULT: MicroPython")
        if RESTORE:
            p.write(b"\x04")
            p.flush()
            print("soft reset:", read_for(1.5)[-300:])
    else:
        print("RESULT: unknown")
p.close()
