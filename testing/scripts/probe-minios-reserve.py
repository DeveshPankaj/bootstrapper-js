#!/usr/bin/env python3
"""Measures, on a real board, how much memory Bluetooth and Wi-Fi keep once Mini OS is loaded, with
and without a reserve: a parked thread whose stack (allocated outside MicroPython's heap, like the
radios' memory) holds RESERVE bytes while the code loads, and is let go after. Resets the board and
breaks in before its main.py, does what minios.start() does without the screen, prints the free
memory outside MicroPython's heap (total, largest block) at each step, then resets again so main.py
starts. Writes no files; never sends Ctrl-D.

    .venv/bin/python testing/scripts/probe-minios-reserve.py <port> [RESERVE ...]

Each RESERVE (bytes, 0 = none) is one run from a fresh reset; the default is 0 24576.
It needs a board whose main.py doesn't start Mini OS: a C3 drops the Ctrl-C sent while it resets,
so Mini OS loads before the break-in lands (the first reading then shows its heap already grown).
On such a board, probe-idf-heap.py measures what a running Mini OS left instead.
"""
import sys
import time

import serial

PORT = sys.argv[1]
SIZES = [int(a) for a in sys.argv[2:]] or [0, 24576]
p = serial.Serial()
p.port, p.baudrate, p.timeout = PORT, 115200, 0.02
p.open()  # DTR and RTS as the OS sets them


def until_prompt(seconds):
    out, end = b"", time.time() + seconds
    while time.time() < end:
        out += p.read(4096)
        if out.rstrip().endswith(b">>>"):
            break
    return out.decode("utf-8", "replace")


def reset_to_repl():
    """A real reset, broken into before main.py gets far; exits if the board didn't reboot."""
    p.write(b"\r\x03")
    time.sleep(1.5)  # a running Mini OS cleans up on Ctrl-C before its prompt
    p.write(b"\x02\r\x03")
    until_prompt(5)
    p.write(b"import machine; machine.reset()\r\n")
    heard, end = b"", time.time() + 8
    while time.time() < end:
        p.write(b"\x03")
        heard += p.read(4096)
        if b"entry 0x" in heard and heard.rstrip().endswith(b">>>"):
            break
    if b"entry 0x" not in heard:
        sys.exit("the board didn't reset: " + heard.decode("utf-8", "replace")[-300:])
    time.sleep(0.3)
    p.write(b"\x03")
    return until_prompt(2)


def run(line, seconds=20):
    p.write(line.encode() + b"\r")
    out = until_prompt(seconds)
    body = out.split("\n", 1)[1] if "\n" in out else ""
    return body.replace(">>>", "").strip()


for size in SIZES:
    reset_to_repl()
    print("── reserve {} bytes".format(size))
    steps = [
        "import gc, sys, esp32, network, bluetooth, _thread, time",
        "I = lambda: (lambda r: 'free %d, largest %d' % (sum(x[1] for x in r), max(x[2] for x in r)))(esp32.idf_heap_info(esp32.HEAP_DATA))",
        "print('boot:', I(), ' gc heap', gc.mem_free() + gc.mem_alloc(), ' minios loaded:', 'minios' in sys.modules)",
        "network.WLAN(network.STA_IF).active(True); b = bluetooth.BLE(); b.active() or b.active(True); print('radios on:', I())",
        "L = _thread.allocate_lock(); L.acquire()",
    ]
    if size:
        steps.append("_thread.stack_size({}); _thread.start_new_thread(L.acquire, ()); _thread.stack_size(0); print('reserve held:', I())".format(size))
    steps += [
        "import minios.system, minios.hid, minios.shell, minios.oled; gc.collect(); print('Mini OS loaded:', I(), ' gc heap free', gc.mem_free(), 'used', gc.mem_alloc())",
        "L.release(); time.sleep_ms(300); gc.collect(); print('reserve let go:', I())",
        "import minios.app_python, minios.app_notes, minios.app_files, minios.app_clock, minios.app_wifi, minios.app_system; gc.collect(); print('every app loaded:', I(), ' gc heap free', gc.mem_free(), 'used', gc.mem_alloc())",
        "print('Wi-Fi scan:', len(network.WLAN(network.STA_IF).scan()), 'networks;', I())",
    ]
    for s in steps:
        out = run(s)
        if out:
            print("  " + out.replace("\n", "\n  "))
p.write(b"import machine; machine.reset()\r")
time.sleep(0.5)
print("reset: main.py starts again")
