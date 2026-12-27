# Blink: the board's LED on and off. Needs nothing but the board.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Boards put their LED on different pins. If nothing blinks, set LED_PIN (and ACTIVE_LOW) for
# yours. Most Espressif DevKits have an RGB LED instead: use the "RGB LED" example for those.
import os
import time
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
# ESP32 DevKit: 2, ESP32-S2 Mini: 15, XIAO ESP32-S3: 21, ESP32-C3 SuperMini: 8, ESP32-C6 SuperMini: 15.
LED_PIN = {"ESP32": 2, "ESP32S2": 15, "ESP32S3": 21, "ESP32C3": 8, "ESP32C6": 15}.get(CHIP, 2)
ACTIVE_LOW = CHIP in ("ESP32S3", "ESP32C3")  # these boards' LEDs light when the pin is low
PERIOD_MS = 500

led = Pin(LED_PIN, Pin.OUT)


def set_led(on):
    led.value((not on) if ACTIVE_LOW else on)


print("Blinking GPIO{} on this {}. Stop ends it.".format(LED_PIN, CHIP))
count = 0
try:
    while True:
        set_led(True)
        time.sleep_ms(PERIOD_MS // 2)
        set_led(False)
        time.sleep_ms(PERIOD_MS // 2)
        count += 1
        if count % 10 == 0:
            print("blinked", count, "times")
finally:
    set_led(False)
