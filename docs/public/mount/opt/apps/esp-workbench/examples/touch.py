# Touch: a bare wire or a coin on a pin becomes a button. No parts needed beyond a jumper wire.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Only the ESP32, S2 and S3 have touch sensing (the C3 and C6 don't). GPIO4 is a touch pin on all
# three. It learns the untouched level when it starts, so don't touch it for the first second.
import os
import time
from machine import Pin, TouchPad

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
TOUCH_PIN = 4
CHANGE = 15  # percent away from the untouched level that counts as a touch

pad = TouchPad(Pin(TOUCH_PIN))
print("Learning GPIO{}'s untouched level: hands off for a second…".format(TOUCH_PIN))
base = sum(pad.read() for _ in range(20)) / 20
time.sleep_ms(500)
print("Untouched: {:.0f}. Now touch the wire. Stop ends it.".format(base))
touched = False
count = 0
try:
    while True:
        value = pad.read()
        # The ESP32's reading drops when touched; the S2's and S3's rise.
        moved = abs(value - base) * 100 / base
        now = moved > CHANGE
        if now != touched:
            touched = now
            if now:
                count += 1
                print("touch {} (reading {}, {:.0f}% off)".format(count, value, moved))
            else:
                print("released")
        if not touched:
            base = base * 0.98 + value * 0.02  # follow slow drift
        time.sleep_ms(50)
except KeyboardInterrupt:
    pass
