# BTHome beacon: the board broadcasts its chip temperature, and BOOT presses, the way BTHome sensors
# do. Scan from the Devices tab with another board (or listen with Radio): it shows up as a sensor
# named WB-xxxx with its reading. Home Assistant finds it on its own as well.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
import os
import time
import struct
import bluetooth
import esp32
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
NAME_PREFIX = "WB"
BUTTON_PIN = 9 if CHIP in ("ESP32C3", "ESP32C6") else 0
EVERY_S = 10  # a new reading this often
INTERVAL_MS = 500  # time between adverts


def temperature():
    if hasattr(esp32, "mcu_temperature"):
        return esp32.mcu_temperature()
    return (esp32.raw_temperature() - 32) / 1.8


def advert(name, packet, temp, button):
    # BTHome v2, not encrypted: 0x40, then objects in ID order. 0x00 packet id, 0x02 temperature
    # (0.01 °C), 0x3A button event (1 = press).
    data = struct.pack("<HBBBBh", 0xFCD2, 0x40, 0x00, packet & 0xFF, 0x02, int(round(temp * 100)))
    if button:
        data += bytes((0x3A, 1))
    return b"\x02\x01\x06" + bytes((len(name) + 1, 0x09)) + name.encode() + bytes((len(data) + 1, 0x16)) + data


ble = bluetooth.BLE()
ble_was = ble.active()
if not ble_was:  # active(True) on would restart it, which fails after another program ran
    ble.active(True)
mac = ble.config("mac")[1]
name = "{}-{:02X}{:02X}".format(NAME_PREFIX, mac[4], mac[5])
button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)
print("Broadcasting as {} ({}). Press BOOT to send a button press. Stop ends it.".format(name, ":".join("{:02x}".format(b) for b in mac)))
packet = 0
try:
    while True:
        packet += 1
        t = temperature()
        ble.gap_advertise(INTERVAL_MS * 1000, adv_data=advert(name, packet, t, False), connectable=False)
        print("#{}: {:.1f} °C".format(packet, t))
        until = time.ticks_add(time.ticks_ms(), EVERY_S * 1000)
        while time.ticks_diff(until, time.ticks_ms()) > 0:
            if button.value() == 0:
                packet += 1
                ble.gap_advertise(INTERVAL_MS * 1000, adv_data=advert(name, packet, t, True), connectable=False)
                print("#{}: button press".format(packet))
                while button.value() == 0:
                    time.sleep_ms(20)
                time.sleep_ms(1500)  # long enough for listeners to hear it
                break
            time.sleep_ms(20)
except KeyboardInterrupt:
    pass
finally:
    ble.gap_advertise(None)
    ble.active(ble_was)
