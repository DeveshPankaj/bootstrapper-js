#!/usr/bin/env python3
"""Stops what a MicroPython board runs (Ctrl-C, as Stop does) and prints the memory outside
MicroPython's heap (esp32.idf_heap_info: what Wi-Fi, Bluetooth and their crypto allocate from) and
the GC heap, as the program left them. Writes no files; never sends Ctrl-D.

    .venv/bin/python testing/scripts/probe-idf-heap.py <port> [--reset]

--reset then resets the board (machine.reset()), so its main.py (Mini OS, say) starts again.
Opening the port doesn't reset the board (DTR and RTS stay as the OS sets them).
"""
import sys
import time

import serial

p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.1
p.open()


def until_prompt(seconds):
    out, end = b"", time.time() + seconds
    while time.time() < end:
        out += p.read(4096)
        if out.rstrip().endswith(b">>>"):
            break
    return out.decode("utf-8", "replace")


p.write(b"\x03")
time.sleep(1.5)  # Mini OS's cleanup runs on the first Ctrl-C
p.write(b"\x02\r")
said = until_prompt(5)
if not said.rstrip().endswith(">>>"):
    p.write(b"\x03")
    said += until_prompt(3)
print(said[-400:].strip())
lines = [
    "import esp32, gc, network, bluetooth",
    "gc.collect()",
    "print('GC heap: free', gc.mem_free(), 'used', gc.mem_alloc())",
    "print('Wi-Fi on:', network.WLAN(network.STA_IF).active(), ' Bluetooth on:', bluetooth.BLE().active())",
    "r = esp32.idf_heap_info(esp32.HEAP_DATA)",
    "print('IDF regions (total, free, largest free block, least free ever):', r)",
    "print('IDF free in all:', sum(x[1] for x in r), ' largest block:', max(x[2] for x in r))",
]
for line in lines:
    p.write(line.encode() + b"\r")
    print(until_prompt(4).strip())
if "--reset" in sys.argv:
    p.write(b"import machine; machine.reset()\r")
    time.sleep(0.5)
    print("reset: main.py starts again")
