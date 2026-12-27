# OLED: big clock. The time in big digits, set from the internet (NTP), with the date and a bar for
# the seconds. Without a network it counts the time since it started.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# The digits are drawn from rectangles, like a seven-segment display. The board keeps the time until
# it loses power.
import os
import time
import framebuf
import network
import ntptime
from machine import I2C, Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SDA_PIN = {"ESP32": 21, "ESP32C6": 23}.get(CHIP, 8)
SCL_PIN = {"ESP32": 22, "ESP32C6": 22}.get(CHIP, 9)
DRIVER = "SSD1306"  # SSD1306 (most 0.96-inch modules) or SH1106 (most 1.3-inch ones)
HEIGHT = 64  # 64, or 32 for the 0.91-inch modules
FLIP = False  # True turns the picture upside down
WIFI_SSID = ""  # empty: the connection the board already has, if any
WIFI_PASSWORD = ""
UTC_OFFSET_MIN = 0  # your time zone in minutes: London 0, Berlin 60, New York -300, Delhi 330, Tokyo 540
NTP_SERVER = "pool.ntp.org"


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

DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
SEGMENTS = (0x3F, 0x06, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F)  # 0-9: bits for segments a-g


def digit(n, x, y, w, h, t):
    # A seven-segment digit w x h with strokes t thick; the corners stay open, as on a real one.
    s, m = SEGMENTS[n], h // 2
    for bit, rx, ry, rw, rh in ((1, x + t, y, w - 2 * t, t), (2, x + w - t, y + t, t, m - t), (4, x + w - t, y + m, t, h - m - t),
                                (8, x + t, y + h - t, w - 2 * t, t), (16, x, y + m, t, h - m - t), (32, x, y + t, t, m - t),
                                (64, x + t, y + m - t // 2, w - 2 * t, t)):
        if s & bit:
            oled.fill_rect(rx, ry, rw, rh, 1)


def clock(hh, mm, colon):
    w, h, t, gap = (24, 44, 4, 4) if HEIGHT == 64 else (16, 24, 3, 3)
    x, y = (128 - 4 * w - 4 * gap - t) // 2, 2 if HEIGHT == 64 else 0
    for i, n in enumerate((hh // 10, hh % 10, mm // 10, mm % 10)):
        digit(n, x, y, w, h, t)
        x += w + gap
        if i == 1:
            if colon:
                oled.fill_rect(x, y + h // 3 - t // 2, t, t, 1)
                oled.fill_rect(x, y + 2 * h // 3 - t // 2, t, t, 1)
            x += t + gap


def set_clock():
    sta = network.WLAN(network.STA_IF)
    if WIFI_SSID and not sta.isconnected():
        sta.active(True)
        print("Joining", WIFI_SSID, "...")
        sta.connect(WIFI_SSID, WIFI_PASSWORD)
        for _ in range(40):
            if sta.isconnected():
                break
            time.sleep_ms(500)
    if not sta.isconnected():
        return False
    ntptime.host = NTP_SERVER
    for attempt in range(3):
        try:
            ntptime.settime()  # sets the clock to UTC
            return True
        except OSError:
            time.sleep(1)
    print("No answer from", NTP_SERVER)
    return False


def draw(now):
    if real:
        t = time.localtime(now + UTC_OFFSET_MIN * 60)
        hh, mm, ss = t[3], t[4], t[5]
        below = "{} {} {} {}".format(DAYS[t[6]], t[2], MONTHS[t[1] - 1], t[0])
    else:
        e = now - start
        hh, mm, ss = e // 3600 % 100, e // 60 % 60, e % 60
        below = "since start"
    oled.fill(0)
    clock(hh, mm, ss % 2 == 0)
    by = 49 if HEIGHT == 64 else 27  # the seconds bar
    oled.rect(0, by, 128, 5, 1)
    oled.fill_rect(2, by + 2, ss * 124 // 59, 1, 1)
    if HEIGHT == 64:
        oled.text(below, (128 - 8 * len(below)) // 2, 56)
    oled.show()


oled = open_oled()
oled.text("Setting clock...", 0, 0)
oled.show()
synced = set_clock()
real = synced or time.localtime()[0] >= 2025  # set from NTP now, or before (it survives a soft reset)
start = time.time()
if synced:
    print("Clock set from", NTP_SERVER)
elif real:
    print("No network: the board's clock was set before, so it shows that.")
else:
    print("No network: counting from now.")
print("Stop ends it.")
last = None
try:
    while True:
        now = time.time()
        if now != last:
            last = now
            draw(now)
        time.sleep_ms(100)
except KeyboardInterrupt:
    pass
finally:
    oled.fill(0)
    oled.show()
    oled.off()
    print("Screen cleared and off.")
