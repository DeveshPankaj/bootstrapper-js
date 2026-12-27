# Fade: an LED breathing in and out with PWM, its brightness corrected for the eye (gamma).
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Works on a plain LED (see "Blink" for the pins); an RGB LED needs "RGB LED" instead.
import os
import time
import math
from machine import Pin, PWM

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
LED_PIN = {"ESP32": 2, "ESP32S2": 15, "ESP32S3": 21, "ESP32C3": 8, "ESP32C6": 15}.get(CHIP, 2)
ACTIVE_LOW = CHIP in ("ESP32S3", "ESP32C3")
BREATH_S = 3  # one breath in and out
GAMMA = 2.2

pwm = PWM(Pin(LED_PIN))
pwm.freq(1000)
STEPS = 120
print("Breathing on GPIO{}. Stop ends it.".format(LED_PIN))
try:
    while True:
        for i in range(STEPS):
            level = (1 - math.cos(2 * math.pi * i / STEPS)) / 2
            duty = int((level ** GAMMA) * 65535)
            pwm.duty_u16(65535 - duty if ACTIVE_LOW else duty)
            time.sleep_ms(BREATH_S * 1000 // STEPS)
finally:
    pwm.deinit()
    Pin(LED_PIN, Pin.OUT).value(1 if ACTIVE_LOW else 0)
