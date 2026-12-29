#!/usr/bin/env python3
"""A known sender for testing Radio: an ESP32 running MicroPython sends numbered packets, and
test-esp-radio-hw.mjs (its part "sender") counts which of them the board with ESP-SDR reads.

    .venv/bin/python testing/scripts/send-test-signals.py <port> ble  [seconds] [a second] [--steady]
    .venv/bin/python testing/scripts/send-test-signals.py <port> wifi [seconds] [a second] [Mbit/s] [channel]

ble: adverts named WB-TEST on channels 37, 38 and 39, with their number as data of company 0xFFFF
(kept free for tests). wifi: ESP-NOW broadcasts, "WB-TEST" and their number, at 1, 2, 11 or 6 to 54 Mbit/s.
The program runs from the board's memory (raw REPL): no file is written, and what runs there is stopped
first. They come at irregular moments, so that a receiver that looks at regular ones can't be in step with
them and miss (or hit) them all; --steady: at a steady beat. Prints "sending" with the first one and "sent N in S s" at the end; Ctrl-C or SIGTERM ends it
early. Keep it short: others use the band too.
"""
import re
import signal
import sys
import time

import serial

COMMON = """
import time, struct, random
SECONDS, EVERY, UNEVEN = {seconds}, {every}, {uneven}
def loop(send):
    n, t0 = 0, time.ticks_us()
    print("sending")
    try:
        while time.ticks_diff(time.ticks_us(), t0) < SECONDS * 1000000:
            if send(n + 1):
                n += 1
            rest = int((n + UNEVEN * random.random()) * EVERY) - time.ticks_diff(time.ticks_us(), t0)
            if rest > 0:
                time.sleep_us(rest)
    except KeyboardInterrupt:
        pass
    print("sent", n, "in", time.ticks_diff(time.ticks_us(), t0) / 1000000, "s")
"""
BLE = COMMON + """
import bluetooth
ble = bluetooth.BLE()
if not ble.active():
    ble.active(True)
def send(n):
    # Started anew for each number: the first one goes out at once.
    data = struct.pack("<HI", 0xFFFF, n)
    ble.gap_advertise(20000, adv_data=b"\\x02\\x01\\x06\\x08\\x09WB-TEST" + bytes((len(data) + 1, 0xFF)) + data, connectable=False)
    return True
try:
    loop(send)
finally:
    ble.gap_advertise(None)
"""
WIFI = COMMON + """
import network, espnow
sta = network.WLAN(network.STA_IF)
sta.active(True)
sta.config(channel={channel}, pm=network.WLAN.PM_NONE)
e = espnow.ESPNow()
e.config(rate={code})
e.active(True)
ALL = b"\\xff" * 6
e.add_peer(ALL)
def send(n):
    try:
        e.send(ALL, b"WB-TEST" + struct.pack("<I", n), False)
        return True
    except OSError:  # its queue is full
        time.sleep_us(300)
        return False
try:
    loop(send)
finally:
    e.active(False)
    sta.active(False)
"""
# wifi_phy_rate_t
RATES = {"1": 0x00, "2": 0x01, "11": 0x03, "6": 0x0B, "9": 0x0F, "12": 0x0A, "18": 0x0E, "24": 0x09, "36": 0x0D, "48": 0x08, "54": 0x0C}

a = [x for x in sys.argv[1:] if not x.startswith("--")]
if len(a) < 2 or a[1] not in ("ble", "wifi"):
    sys.exit(__doc__)
kind, seconds = a[1], float(a[2]) if len(a) > 2 else 10
per_second = float(a[3]) if len(a) > 3 else (100 if kind == "ble" else 300)
speed, channel = a[4] if len(a) > 4 else "6", int(a[5]) if len(a) > 5 else 6
if speed not in RATES or not 1 <= channel <= 13 or not 0 < seconds <= 120:
    sys.exit(__doc__)
code = (BLE if kind == "ble" else WIFI).format(seconds=seconds, every=int(1e6 / per_second), uneven=int("--steady" not in sys.argv), channel=channel, code=RATES[speed])
if "--print" in sys.argv:  # only the board's program, for the simulator
    print(code)
    sys.exit()

p = serial.Serial()  # DTR and RTS stay as the OS sets them: opening doesn't reset the board
p.port, p.baudrate, p.timeout = a[0], 115200, 0.05
p.open()


buf = b""


def wait_for(mark, timeout, show=False):
    """What comes up to the mark; what comes after it stays for the next call. show: prints its lines."""
    global buf
    end = time.time() + timeout
    while True:
        while show and b"\n" in buf and mark not in buf.split(b"\n")[0]:
            line, buf = buf.split(b"\n", 1)
            print(line.decode("utf-8", "replace").strip(), flush=True)
        if mark in buf:
            got, buf = buf[:buf.index(mark) + len(mark)], buf[buf.index(mark) + len(mark):]
            return got
        if time.time() > end:
            raise SystemExit("no answer: %r" % buf[-300:])
        buf += p.read(4096)


def stop(*_):
    p.write(b"\x03")


p.write(b"\r\x03\x03")
time.sleep(0.3)
p.read(65536)
p.write(b"\x01")
wait_for(b"raw REPL; CTRL-B to exit\r\n>", 3)
for i in range(0, len(code), 64):  # slowly enough for its input buffer
    p.write(code[i:i + 64].encode())
    time.sleep(0.004)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
p.write(b"\x04")
wait_for(b"OK", 5)
rest = wait_for(b"\x04>", seconds + 15, show=True)
error = re.sub(rb"^\x04|\x04>$", b"", rest[rest.index(b"\x04"):]).strip(b"\x04")
p.write(b"\x02")
time.sleep(0.1)
p.close()
if error:
    sys.exit(error.decode("utf-8", "replace"))
