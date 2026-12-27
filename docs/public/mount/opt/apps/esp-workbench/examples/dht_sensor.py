# DHT sensor: temperature and humidity from a DHT11 or DHT22 (AM2302).
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# Wire the sensor's data pin to DHT_PIN, plus 3V3 and GND. A bare sensor (not on a module) needs a
# 10 kΩ resistor from data to 3V3. The DHT22 answers at most every 2 seconds, the DHT11 every second.
import time
import dht
from machine import Pin

DHT_PIN = 4
DHT_TYPE = "DHT22"  # or "DHT11"
EVERY_S = 3

sensor = (dht.DHT11 if DHT_TYPE == "DHT11" else dht.DHT22)(Pin(DHT_PIN))
print("Reading a {} on GPIO{} every {} s. Stop ends it.".format(DHT_TYPE, DHT_PIN, EVERY_S))
misses = 0
try:
    while True:
        try:
            sensor.measure()
            t, h = sensor.temperature(), sensor.humidity()
            print("{:5.1f} °C   {:5.1f} % humidity".format(t, h))
            misses = 0
        except OSError:
            misses += 1
            if misses in (1, 5):
                print("No answer on GPIO{}: check the wiring, and that it is a {}.".format(DHT_PIN, DHT_TYPE))
        time.sleep(EVERY_S)
except KeyboardInterrupt:
    pass
