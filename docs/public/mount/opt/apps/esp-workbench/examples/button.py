# BOOT button: presses, double presses and long presses, with an interrupt and debouncing.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Every board has a BOOT button: GPIO0 on ESP32 / S2 / S3, GPIO9 on C3 / C6. The interrupt only
# notes the time; the loop decides once the pin has been still for DEBOUNCE_MS.
import os
import time
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
BUTTON_PIN = 9 if CHIP in ("ESP32C3", "ESP32C6") else 0
DEBOUNCE_MS = 30
LONG_MS = 700
DOUBLE_MS = 350

button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)
changed = [False, 0]  # [pin moved, when]


def on_change(pin):
    changed[0] = True
    changed[1] = time.ticks_ms()


button.irq(on_change, Pin.IRQ_FALLING | Pin.IRQ_RISING)
print("Press the BOOT button (GPIO{}): once, twice, or hold it. Stop ends it.".format(BUTTON_PIN))
pressed = False
down_at = 0
waiting = None  # a short press, waiting to see if a second one follows
presses = 0
try:
    while True:
        now = time.ticks_ms()
        if changed[0] and time.ticks_diff(now, changed[1]) >= DEBOUNCE_MS:
            changed[0] = False
            level = button.value() == 0
            if level != pressed:
                pressed = level
                if pressed:
                    down_at = now
                else:
                    held = time.ticks_diff(now, down_at)
                    if held >= LONG_MS:
                        print("long press ({} ms)".format(held))
                        waiting = None
                    elif waiting is not None and time.ticks_diff(now, waiting) <= DOUBLE_MS:
                        print("double press")
                        waiting = None
                    else:
                        waiting = now
        if waiting is not None and not pressed and time.ticks_diff(now, waiting) > DOUBLE_MS:
            presses += 1
            print("press", presses)
            waiting = None
        time.sleep_ms(5)
finally:
    button.irq(handler=None)
