# Chip temperature: the processor's own sensor, with the lowest and highest seen.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# It measures the chip, not the room: expect a few degrees above room temperature, more with Wi-Fi on.
import os
import time
import esp32

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
EVERY_MS = 1000
BARS = " ▁▂▃▄▅▆▇█"


def read_c():
    if hasattr(esp32, "mcu_temperature"):
        return esp32.mcu_temperature()
    # The classic ESP32 reports degrees Fahrenheit from an uncalibrated sensor.
    return (esp32.raw_temperature() - 32) / 1.8


print("Chip temperature on this {}, every {} ms. Stop ends it.".format(CHIP, EVERY_MS))
if not hasattr(esp32, "mcu_temperature"):
    print("(The classic ESP32's sensor isn't calibrated: watch how it changes, not the number.)")
low = high = None
recent = []
try:
    while True:
        t = read_c()
        low = t if low is None else min(low, t)
        high = t if high is None else max(high, t)
        recent = (recent + [t])[-30:]
        span = (max(recent) - min(recent)) or 1
        spark = "".join(BARS[int((v - min(recent)) / span * (len(BARS) - 1))] for v in recent)
        print("{:5.1f} °C   low {:5.1f}   high {:5.1f}   {}".format(t, low, high, spark))
        time.sleep_ms(EVERY_MS)
except KeyboardInterrupt:
    print("lowest {:.1f} °C, highest {:.1f} °C".format(low, high))
