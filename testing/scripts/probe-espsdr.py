#!/usr/bin/env python3
"""Asks an ESP-SDR board (ESPARGOS esp-sdr firmware) each protocol question and prints the replies,
so ESP Workbench's client (opt/apps/esp-workbench/espsdr.js) can be checked against a real one.
Radio commands only: nothing is written to the flash.

    .venv/bin/python testing/scripts/probe-espsdr.py <port> [baud]
"""
import sys
import time
import zlib

import serial

PATH = sys.argv[1]
BAUD = int(sys.argv[2]) if len(sys.argv) > 2 else 2000000

# DTR and RTS stay as the OS sets them on open. Clearing them (DTR first) passes through
# DTR low / RTS high, which resets a C3 on USB-Serial/JTAG (see lib/serial-bridge.py).
p = serial.Serial()
p.port, p.baudrate, p.timeout = PATH, BAUD, 0.05
p.open()
time.sleep(0.3)
print("pending at open:", p.read(4096)[:200])


def ask(cmd, wait=0.6):
    p.write((cmd + "\n").encode())
    p.flush()
    end, buf = time.time() + wait, b""
    while time.time() < end:
        buf += p.read(4096)
    print(f"{cmd!r:28} -> {buf[:300]!r}")
    return buf


ask("")
if b"SYNC" not in ask("SYNC 12345"):
    # Not ESP-SDR (MicroPython, say): stop before typing more commands into whatever it is.
    print("no SYNC answer: this board isn't running ESP-SDR")
    p.close()
    sys.exit(1)
for c in ["SYNC a1b2c3d4", "INFO", "CAPS", "VERSION?", "RANGE?", "LIMITS?", "TRANSPORT?",
          "GAIN?", "FREQ 2426", "GAIN HARDWARE", "BANDWIDTH 0", "LPF AUTO", "ALPF AUTO", "RELEASE"]:
    ask(c)

# A capture: CAP16 <n> <rate code>; rate codes index 80, 40, 20, 10, 8, 4, 16, 32 MHz ...
for cmd, bits in [("CAP16 1024 6", 8), ("CAP16 1024 4", 8), ("CAP20 1024 6", 10)]:
    p.reset_input_buffer()
    p.write((cmd + "\n").encode())
    p.flush()
    end, buf = time.time() + 2, b""
    while time.time() < end:
        buf += p.read(65536)
        if b"\n" in buf:
            head, _, rest = buf.partition(b"\n")
            parts = head.decode(errors="replace").split()
            if parts and parts[0] == "DATA":
                n, crc = int(parts[1]), int(parts[2], 16)
                need = (n * bits * 2 + 7) // 8
                while len(rest) < need and time.time() < end:
                    rest += p.read(65536)
                got = zlib.crc32(rest[:need]) & 0xFFFFFFFF
                print(f"{cmd!r:28} -> {head!r}; payload {len(rest)}/{need} bytes, crc {'ok' if got == crc else 'BAD %08x' % got}")
            else:
                print(f"{cmd!r:28} -> {head!r}")
            break
    else:
        print(f"{cmd!r:28} -> (nothing) {buf[:120]!r}")
    time.sleep(0.2)
ask("RELEASE")
p.close()
