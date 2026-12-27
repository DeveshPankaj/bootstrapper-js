# OLED: board status. The board's own dashboard: Wi-Fi address and signal, chip temperature, free
# memory and uptime, with a graph of the last two minutes of one of them.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# One reading per EVERY_MS, one graph column each: 128 columns. The graphed value is shown inverted.
import esp32
import gc
import os
import time
import framebuf
import network
from machine import I2C, Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SDA_PIN = {"ESP32": 21, "ESP32C6": 23}.get(CHIP, 8)
SCL_PIN = {"ESP32": 22, "ESP32C6": 22}.get(CHIP, 9)
DRIVER = "SSD1306"  # SSD1306 (most 0.96-inch modules) or SH1106 (most 1.3-inch ones)
HEIGHT = 64  # 64, or 32 for the 0.91-inch modules
FLIP = False  # True turns the picture upside down
GRAPH = "temperature"  # temperature, memory or signal
EVERY_MS = 1000


# ── OLED driver: SSD1306 or SH1106 on I2C, drawn with framebuf (the same in every OLED example) ──
class OLED(framebuf.FrameBuffer):
    def __init__(self, i2c, addr, width=128, height=64, sh1106=False, flip=False):
        self.i2c, self.addr, self.width, self.height = i2c, addr, width, height
        self.pages = height // 8
        self.col = 2 if sh1106 else 0  # an SH1106 has 132 columns, the panel's 128 in the middle
        self.buf = bytearray(width * self.pages)
        super().__init__(self.buf, width, height, framebuf.MONO_VLSB)
        self.cmd(0xAE, 0xD5, 0x80, 0xA8, height - 1, 0xD3, 0x00, 0x40, 0xA0 if flip else 0xA1, 0xC0 if flip else 0xC8,
                 0xDA, 0x02 if height == 32 else 0x12, 0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6)
        # Power: the SH1106's DC-DC converter, or the SSD1306's charge pump (and page addressing).
        self.cmd(*((0xAD, 0x8B) if sh1106 else (0x20, 0x02, 0x8D, 0x14)))
        self.fill(0)
        self.show()
        self.cmd(0xAF)

    def cmd(self, *c):
        self.i2c.writeto(self.addr, bytes((0x00,) + c))

    def show(self):
        mv = memoryview(self.buf)
        for p in range(self.pages):
            self.cmd(0xB0 | p, self.col & 0x0F, 0x10 | self.col >> 4)
            self.i2c.writevto(self.addr, (b"\x40", mv[p * self.width : (p + 1) * self.width]))

    def contrast(self, v):
        self.cmd(0x81, v)

    def invert(self, on):
        self.cmd(0xA7 if on else 0xA6)

    def off(self):
        self.cmd(0xAE)


def open_oled():
    i2c = I2C(0, sda=Pin(SDA_PIN), scl=Pin(SCL_PIN), freq=400000)
    found = i2c.scan()
    addr = 0x3C if 0x3C in found else 0x3D if 0x3D in found else None
    if addr is None:
        raise OSError("No OLED at 0x3C or 0x3D on SDA GPIO{} / SCL GPIO{} (answering: {}). Check the wiring and the pins.".format(
            SDA_PIN, SCL_PIN, ", ".join("0x{:02X}".format(a) for a in found) or "nothing"))
    print("OLED at 0x{:02X} on SDA GPIO{} / SCL GPIO{}: {}, 128x{}".format(addr, SDA_PIN, SCL_PIN, DRIVER, HEIGHT))
    return OLED(i2c, addr, 128, HEIGHT, DRIVER == "SH1106", FLIP)
# ── end of the driver ──

W = 128
MIN_SPAN = {"temperature": 2, "memory": 4096, "signal": 10}  # so the graph doesn't magnify noise


def chip_c():
    if hasattr(esp32, "mcu_temperature"):
        return esp32.mcu_temperature()
    return (esp32.raw_temperature() - 32) / 1.8  # the classic ESP32: Fahrenheit, and not calibrated


def address():
    sta, ap = network.WLAN(network.STA_IF), network.WLAN(network.AP_IF)
    if sta.isconnected():
        return sta.ifconfig()[0]
    return "AP " + ap.ifconfig()[0] if ap.active() else "no Wi-Fi"


def rssi():
    sta = network.WLAN(network.STA_IF)
    return sta.status("rssi") if sta.isconnected() else None


def uptime(s):
    if s >= 86400:
        return "{}d {:02d}h".format(s // 86400, s // 3600 % 24)
    if s >= 3600:
        return "{}h {:02d}m".format(s // 3600, s // 60 % 60)
    return "{}m {:02d}s".format(s // 60, s % 60)


def bars(x, y, dbm):
    # Four bars, as many filled as the signal is strong.
    n = 0 if dbm is None else sum(dbm >= t for t in (-85, -75, -65, -55))
    for i in range(4):
        if i < n:
            oled.fill_rect(x + 3 * i, y + 6 - 2 * i, 2, 2 + 2 * i, 1)
        else:
            oled.hline(x + 3 * i, y + 7, 2, 1)


def label(s, x, y, inverted):
    if inverted:
        oled.fill_rect(x - 1, y - 1, 8 * len(s) + 1, 10, 1)
    oled.text(s, x, y, 0 if inverted else 1)


def graph(values, top, bottom):
    known = [v for v in values if v is not None]
    if not known:
        return
    lo, hi = min(known), max(known)
    span = max(hi - lo, MIN_SPAN[GRAPH])
    lo = (lo + hi - span) / 2
    prev = None
    for i, v in enumerate(values):
        p = None if v is None else (W - len(values) + i, bottom - int((v - lo) * (bottom - top) / span + 0.5))
        if p and prev:
            oled.line(prev[0], prev[1], p[0], p[1], 1)
        elif p:
            oled.pixel(p[0], p[1], 1)
        prev = p


oled = open_oled()
top = 31 if HEIGHT == 64 else 21  # the graph's top row
history = []
print("Board status every {} ms, graphing {}. Stop ends it.".format(EVERY_MS, GRAPH))
try:
    while True:
        gc.collect()
        t, free, dbm = chip_c(), gc.mem_free(), rssi()
        history = (history + [{"temperature": t, "memory": free, "signal": dbm}[GRAPH]])[-W:]
        oled.fill(0)
        oled.text(address()[:14], 0, 0)
        bars(117, 0, dbm)
        temp, mem = "{:.1f}C".format(t), "{}k free".format(free // 1024)
        label(temp, 0, 11, GRAPH == "temperature")
        label(mem, W - 8 * len(mem), 11, GRAPH == "memory")
        if HEIGHT == 64:
            oled.text("up " + uptime(time.ticks_ms() // 1000), 0, 21)
            if dbm is not None:
                db = "{}dB".format(dbm)
                label(db, W - 8 * len(db), 21, GRAPH == "signal")
        graph(history, top, HEIGHT - 1)
        oled.show()
        time.sleep_ms(EVERY_MS)
except KeyboardInterrupt:
    pass
finally:
    oled.fill(0)
    oled.show()
    oled.off()
    print("Screen cleared and off.")
