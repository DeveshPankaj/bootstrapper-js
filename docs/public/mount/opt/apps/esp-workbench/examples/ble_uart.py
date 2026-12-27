# Bluetooth UART: talk to the board from a phone. It offers the Nordic UART service, which phone
# apps such as nRF Connect, nRF Toolbox or Serial Bluetooth Terminal speak. Connect to "WB-UART"
# and send: help, led on, led off, temp, uptime.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
import os
import time
import bluetooth
import esp32
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
NAME = "WB-UART"
LED_PIN = {"ESP32": 2, "ESP32S2": 15, "ESP32S3": 21, "ESP32C3": 8, "ESP32C6": 15}.get(CHIP, 2)
ACTIVE_LOW = CHIP in ("ESP32S3", "ESP32C3")

_READ, _WRITE_NO_RESPONSE, _WRITE, _NOTIFY = 0x0002, 0x0004, 0x0008, 0x0010
_CONNECT, _DISCONNECT, _WRITTEN = 1, 2, 3
NUS = bluetooth.UUID("6E400001-B5A3-F393-E0A9-E50E24DCCA9E")
TX = (bluetooth.UUID("6E400003-B5A3-F393-E0A9-E50E24DCCA9E"), _READ | _NOTIFY)
RX = (bluetooth.UUID("6E400002-B5A3-F393-E0A9-E50E24DCCA9E"), _WRITE | _WRITE_NO_RESPONSE)

led = Pin(LED_PIN, Pin.OUT)
ble = bluetooth.BLE()
ble_was = ble.active()
if not ble_was:  # active(True) on would restart it, which fails after another program ran
    ble.active(True)
((tx, rx),) = ble.gatts_register_services(((NUS, (TX, RX)),))
ble.gatts_set_buffer(rx, 128)
connections = set()
inbox = []
events = []


def on_event(event, data):
    # Runs between other code: only note what happened, the loop below acts on it.
    if event == _CONNECT:
        connections.add(data[0])
        events.append("connected")
    elif event == _DISCONNECT:
        connections.discard(data[0])
        events.append("disconnected")
    elif event == _WRITTEN and data[1] == rx:
        inbox.append(bytes(ble.gatts_read(rx)))


def advertise():
    adv = b"\x02\x01\x06" + bytes((17, 0x07)) + bytes(NUS)  # the service, so apps can filter for it
    ble.gap_advertise(250000, adv_data=adv, resp_data=bytes((len(NAME) + 1, 0x09)) + NAME.encode())


def send(text):
    data = (text + "\n").encode()
    for conn in list(connections):
        for i in range(0, len(data), 20):  # 20 bytes fit any connection
            try:
                ble.gatts_notify(conn, tx, data[i:i + 20])
            except OSError:
                pass


def set_led(on):
    led.value((not on) if ACTIVE_LOW else on)


def answer(command):
    if command == "help":
        return "commands: led on, led off, temp, uptime"
    if command in ("led on", "led off"):
        set_led(command == "led on")
        return "LED " + command[4:]
    if command == "temp":
        if hasattr(esp32, "mcu_temperature"):
            return "chip at {} C".format(esp32.mcu_temperature())
        return "chip at about {:.0f} C".format((esp32.raw_temperature() - 32) / 1.8)
    if command == "uptime":
        return "up {} s".format(time.ticks_ms() // 1000)
    return "unknown: {} (try help)".format(command)


ble.irq(on_event)
advertise()
print("Advertising as {}. Connect from a phone app. Stop ends it.".format(NAME))
try:
    while True:
        while events:
            what = events.pop(0)
            print("phone", what)
            if what == "connected":
                send("hello from {} on MicroPython; send help".format(CHIP))
            else:
                advertise()
        while inbox:
            command = inbox.pop(0).decode().strip().lower()
            if command:
                reply = answer(command)
                print("> {}\n< {}".format(command, reply))
                send(reply)
        time.sleep_ms(20)
except KeyboardInterrupt:
    pass
finally:
    for conn in list(connections):
        try:
            ble.gap_disconnect(conn)
        except OSError:
            pass
    ble.gap_advertise(None)
    ble.irq(None)
    ble.active(ble_was)
    set_led(False)
