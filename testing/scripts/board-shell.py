#!/usr/bin/env python3
"""Types lines into whatever reads a board's USB stdin (Mini OS's minios> shell, a Run's input())
and prints what the board says, without stopping it: no Ctrl-C, no Ctrl-D, writes no files.

    .venv/bin/python testing/scripts/board-shell.py <port> devices status
    .venv/bin/python testing/scripts/board-shell.py <port> --listen 30   # only listen

Each argument is one line; --listen S keeps listening S seconds after the last one (default 3).
"""
import sys
import time

import serial

args, listen = sys.argv[2:], 3.0
if "--listen" in args:
    i = args.index("--listen")
    listen = float(args[i + 1])
    del args[i : i + 2]
p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.1
p.open()  # DTR and RTS as the OS sets them (clearing them can reset a C3)


def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        b = p.read(4096)
        if b:
            sys.stdout.write(b.decode("utf-8", "replace"))
            sys.stdout.flush()


pump(1.0)  # whatever it was printing
for line in args:
    p.write(line.encode() + b"\r")
    pump(1.5)
pump(listen)
print()
