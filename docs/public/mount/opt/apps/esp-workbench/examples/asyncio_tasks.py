# asyncio: three things at once without threads: a blinking LED, a clock, and the BOOT button.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Each task runs until it awaits; await asyncio.sleep_ms() hands the processor to the others.
import os
import time
import asyncio
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
LED_PIN = {"ESP32": 2, "ESP32S2": 15, "ESP32S3": 21, "ESP32C3": 8, "ESP32C6": 15}.get(CHIP, 2)
BUTTON_PIN = 9 if CHIP in ("ESP32C3", "ESP32C6") else 0

led = Pin(LED_PIN, Pin.OUT)
start = time.ticks_ms()


async def blink():
    while True:
        led.value(not led.value())
        await asyncio.sleep_ms(250)


async def clock():
    while True:
        await asyncio.sleep(2)
        print("up {} s".format(time.ticks_diff(time.ticks_ms(), start) // 1000))


async def watch_button():
    pin = Pin(BUTTON_PIN, Pin.IN, Pin.PULL_UP)
    was = pin.value()
    while True:
        now = pin.value()
        if now != was:
            was = now
            print("button", "down" if now == 0 else "up")
        await asyncio.sleep_ms(20)


async def main():
    asyncio.create_task(blink())
    asyncio.create_task(watch_button())
    await clock()


print("A blinking LED (GPIO{}), a clock and the BOOT button, all at once. Stop ends it.".format(LED_PIN))
try:
    asyncio.run(main())
finally:
    led.value(0)
    asyncio.new_event_loop()  # a clean loop for the next run
