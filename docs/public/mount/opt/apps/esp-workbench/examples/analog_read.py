# Analog input: a voltage on a pin as a number and a bar, e.g. a potentiometer or a light sensor.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Wire a potentiometer's ends to 3V3 and GND and its middle pin to ADC_PIN. Keep below 3.3 V.
# The default pins are on ADC1, which keeps working while Wi-Fi is on (ADC2 doesn't on the ESP32).
import os
import time
from machine import ADC, Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
ADC_PIN = {"ESP32": 34, "ESP32S2": 1, "ESP32S3": 1, "ESP32C3": 3, "ESP32C6": 2}.get(CHIP, 1)
EVERY_MS = 200
WIDTH = 40  # characters in the bar

adc = ADC(Pin(ADC_PIN), atten=ADC.ATTN_11DB)  # the full range, about 0 to 3.1 V
print("Reading GPIO{} every {} ms. Stop ends it.".format(ADC_PIN, EVERY_MS))
last = None
try:
    while True:
        # Average a few readings: the ESP32's ADC is noisy.
        raw = sum(adc.read_u16() for _ in range(8)) // 8
        volts = sum(adc.read_uv() for _ in range(8)) / 8 / 1e6
        if last is None or abs(raw - last) > 300:
            last = raw
            n = raw * WIDTH // 65535
            print("{:5.2f} V  {:5d}  |{}{}|".format(volts, raw, "#" * n, " " * (WIDTH - n)))
        time.sleep_ms(EVERY_MS)
except KeyboardInterrupt:
    pass
