# ESP-NOW: boards talking to each other directly, without a router. Run this on two boards at once
# (each board gets its own tabs) and press BOOT on one: the other one hears it.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
import os
import time
import network
import espnow
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
BUTTON_PIN = 9 if CHIP in ("ESP32C3", "ESP32C6") else 0
CHANNEL = 1  # every board must be on the same channel
HELLO_S = 5  # say hello this often

BROADCAST = b"\xff" * 6
sta = network.WLAN(network.STA_IF)
sta_was = sta.active()
sta.active(True)
e = espnow.ESPNow()
try:
    try:
        sta.config(channel=CHANNEL)
    except OSError:
        print("(Joined to a network, so on its channel {} instead.)".format(sta.config("channel")))
    e.active(True)
    e.add_peer(BROADCAST)
    me = ":".join("{:02x}".format(b) for b in sta.config("mac"))
    print("I'm {} ({}), on channel {}. Press BOOT to shout; Stop ends it.".format(me, CHIP, sta.config("channel")))
    button = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)
    was_down = False
    said = time.ticks_ms() - HELLO_S * 1000
    count = 0
    while True:
        host, msg = e.recv(50)
        if msg:
            sender = ":".join("{:02x}".format(b) for b in host)
            rssi = e.peers_table.get(host, [None])[0]
            print("{} ({} dBm): {}".format(sender, rssi, msg.decode()))
        if time.ticks_diff(time.ticks_ms(), said) >= HELLO_S * 1000:
            count += 1
            said = time.ticks_ms()
            e.send(BROADCAST, "hello #{} from {}".format(count, CHIP), False)
        down = button.value() == 0
        if down and not was_down:
            e.send(BROADCAST, "BOOT pressed on {}!".format(me), False)
            print("you pressed BOOT")
        was_down = down
except KeyboardInterrupt:
    pass
finally:
    e.active(False)
    sta.active(sta_was)
