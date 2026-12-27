# I2C scan: which I2C devices are wired up, with a guess at what each one is. Rescans, so you can
# plug sensors in and out and watch them come and go.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# The default pins are the ones Arduino uses for each chip. Most breakout boards have pull-up
# resistors; a bare chip needs 4.7 kΩ from SDA and SCL to 3V3.
import os
import time
from machine import I2C, Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SDA_PIN = {"ESP32": 21, "ESP32C6": 23}.get(CHIP, 8)
SCL_PIN = {"ESP32": 22, "ESP32C6": 22}.get(CHIP, 9)
FREQ = 100000
RESCAN_MS = 2000

KNOWN = {
    0x0D: "QMC5883L compass", 0x10: "VEML7700 light", 0x18: "MCP9808 / LIS3DH",
    0x19: "LIS3DH / LSM303", 0x1E: "HMC5883L compass", 0x20: "PCF8574 / MCP23017",
    0x23: "BH1750 light", 0x27: "LCD backpack (PCF8574)", 0x29: "VL53L0X / TSL2591",
    0x36: "MAX17048 battery", 0x38: "AHT10 / AHT20", 0x39: "APDS9960 / TSL2561",
    0x3C: "SSD1306 / SH1106 OLED", 0x3D: "SSD1306 OLED", 0x3F: "LCD backpack (PCF8574A)",
    0x40: "INA219 / SHT21 / HDC1080", 0x44: "SHT3x / SHT4x", 0x45: "SHT3x",
    0x48: "ADS1115 / TMP102 / PCF8591", 0x49: "ADS1115", 0x4A: "ADS1115", 0x4B: "ADS1115",
    0x50: "AT24C EEPROM", 0x53: "ADXL345 accelerometer", 0x57: "MAX30102 / EEPROM",
    0x58: "SGP30", 0x59: "SGP40", 0x5A: "MLX90614 / CCS811", 0x5C: "BH1750 / AM2320",
    0x61: "SCD30 CO2", 0x62: "SCD40 / SCD41 CO2", 0x68: "MPU6050 / DS3231 clock",
    0x69: "MPU6050", 0x6A: "LSM6DS IMU", 0x6B: "LSM6DS IMU", 0x70: "TCA9548A mux",
    0x76: "BME280 / BMP280 / BME680", 0x77: "BME280 / BMP280 / BME680",
}

i2c = I2C(0, sda=Pin(SDA_PIN), scl=Pin(SCL_PIN), freq=FREQ)
print("Scanning I2C on SDA GPIO{} / SCL GPIO{}. Stop ends it.".format(SDA_PIN, SCL_PIN))
seen = None
try:
    while True:
        found = set(i2c.scan())
        if seen is None:
            if not found:
                print("Nothing answered. Check the wiring, power and pull-ups.")
            for a in sorted(found):
                print("  0x{:02X}  {}".format(a, KNOWN.get(a, "unknown")))
        else:
            for a in sorted(found - seen):
                print("+ 0x{:02X}  {}".format(a, KNOWN.get(a, "unknown")))
            for a in sorted(seen - found):
                print("- 0x{:02X}  gone".format(a))
        seen = found
        time.sleep_ms(RESCAN_MS)
except KeyboardInterrupt:
    pass
