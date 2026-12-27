# Deep sleep: the board sleeps (using almost no power), wakes on a timer, and counts its wakes in
# memory that survives sleep. Battery-powered sensors work like this.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Make it main.py to watch it count: a board run from here wakes into its own main.py. While it
# sleeps, boards with USB built into the chip (C3, C6, S2, S3) drop off USB; plug in again, or
# reconnect, after it wakes. Hold BOOT during the countdown to keep it awake.
import os
import time
import machine
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SLEEP_S = 10
COUNTDOWN_S = 5
BUTTON_PIN = 9 if CHIP in ("ESP32C3", "ESP32C6") else 0

rtc = machine.RTC()
try:
    wakes = int(rtc.memory().decode())
except ValueError:
    wakes = 0
if machine.reset_cause() == machine.DEEPSLEEP_RESET:
    wakes += 1
    print("Woke from deep sleep, wake number {}.".format(wakes))
else:
    wakes = 0
    print("Fresh start (not a wake from deep sleep).")
rtc.memory(str(wakes).encode())

button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)
stay = False
print("Sleeping for {} s in {} s. Hold BOOT, or press Stop, to stay awake.".format(SLEEP_S, COUNTDOWN_S))
for left in range(COUNTDOWN_S, 0, -1):
    print(left, "…")
    for _ in range(10):
        if button.value() == 0:
            stay = True
            break
        time.sleep_ms(100)
    if stay:
        break
if stay:
    print("Staying awake.")
else:
    print("Good night.")
    time.sleep_ms(50)  # let the text go out
    machine.deepsleep(SLEEP_S * 1000)
