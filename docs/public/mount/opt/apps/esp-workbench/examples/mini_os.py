# Mini OS: a small desktop on an OLED, used with a Bluetooth keyboard and mouse and set up over USB.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Apps: Python (a prompt), Notes, Files, Clock, Wi-Fi and System. Run on board puts
# the minios folder on the board first; Make it main.py starts Mini OS whenever the board does.
# Over USB (the Console, or the box under Run's output) type help: pair, Wi-Fi, time zone, open an
# app, or type mode, where this terminal is the keyboard (before a Bluetooth one is paired).
# A keyboard that wants a code gets one on the screen (and here): type it on the keyboard, then Enter.
import os
import sys

for name in [n for n in sys.modules if n.split(".")[0] == "minios"]:
    del sys.modules[name]  # an earlier run's copy, older than the files Run just put on the board
import minios

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SDA_PIN = {"ESP32": 21, "ESP32C6": 23}.get(CHIP, 8)
SCL_PIN = {"ESP32": 22, "ESP32C6": 22}.get(CHIP, 9)
DRIVER = "SSD1306"  # SSD1306 (most 0.96-inch modules) or SH1106 (most 1.3-inch ones)
HEIGHT = 64  # 64, or 32 for the 0.91-inch modules
FLIP = False  # True turns the picture upside down

minios.start(sda=SDA_PIN, scl=SCL_PIN, driver=DRIVER, height=HEIGHT, flip=FLIP)
