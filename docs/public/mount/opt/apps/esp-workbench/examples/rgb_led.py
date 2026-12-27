# RGB LED: a slow rainbow on the board's colour LED (a WS2812, or "NeoPixel").
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Espressif DevKits have one: ESP32-S3-DevKitC on GPIO48 (38 on v1.1), ESP32-C3-DevKitM and
# ESP32-C6-DevKitC on GPIO8, ESP32-S2-Saola on GPIO18. For a strip, set RGB_PIN and COUNT.
import os
import time
from machine import Pin
from neopixel import NeoPixel

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
RGB_PIN = {"ESP32S3": 48, "ESP32C3": 8, "ESP32C6": 8, "ESP32S2": 18}.get(CHIP)  # None: classic ESP32 boards have none
COUNT = 1
BRIGHTNESS = 0.15  # 0 to 1: these LEDs are bright


def wheel(hue):
    # A hue from 0 to 359 as (red, green, blue), fully saturated.
    x = (hue % 60) * 255 // 60
    return ((255, x, 0), (255 - x, 255, 0), (0, 255, x), (0, 255 - x, 255), (x, 0, 255), (255, 0, 255 - x))[hue // 60 % 6]


if RGB_PIN is None:
    print("No RGB LED is known for {} boards. Wire a WS2812 and set RGB_PIN.".format(CHIP))
else:
    np = NeoPixel(Pin(RGB_PIN, Pin.OUT), COUNT)
    print("A rainbow on GPIO{} ({} LED{}). Stop ends it.".format(RGB_PIN, COUNT, "" if COUNT == 1 else "s"))
    hue = 0
    try:
        while True:
            for i in range(COUNT):
                r, g, b = wheel((hue + i * 360 // COUNT) % 360)
                np[i] = (int(r * BRIGHTNESS), int(g * BRIGHTNESS), int(b * BRIGHTNESS))
            np.write()
            hue = (hue + 2) % 360
            time.sleep_ms(20)
    finally:
        np.fill((0, 0, 0))
        np.write()
