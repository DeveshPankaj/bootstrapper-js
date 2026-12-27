# OLED: hello. Text, lines and shapes on an SSD1306 or SH1106 OLED, then a ball bouncing in a box.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# framebuf draws in the board's memory (text, pixel, line, rect, ellipse, …) and show() sends the
# picture to the screen. Its 8x8 font fits 16 characters on a line.
import os
import time
import framebuf
from machine import I2C, Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
SDA_PIN = {"ESP32": 21, "ESP32C6": 23}.get(CHIP, 8)
SCL_PIN = {"ESP32": 22, "ESP32C6": 22}.get(CHIP, 9)
DRIVER = "SSD1306"  # SSD1306 (most 0.96-inch modules) or SH1106 (most 1.3-inch ones)
HEIGHT = 64  # 64, or 32 for the 0.91-inch modules
FLIP = False  # True turns the picture upside down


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

oled = open_oled()
W, H = 128, HEIGHT
board = CHIP.replace("ESP32", "ESP32-").rstrip("-")


def center(s, y, c=1):
    oled.text(s, (W - 8 * len(s)) // 2, y, c)


oled.fill_rect(0, 0, W, 11, 1)  # a white bar ...
center("ESP Workbench", 2, 0)  # ... with black text on it
if H == 64:
    center("Hello, {}!".format(board), 15)
    center("MicroPython " + ".".join(os.uname().release.split(".")[:2]), 24)
top = 34 if H == 64 else 13  # the box the ball bounces in
oled.rect(0, top, W, H - top, 1)
x, y, vx, vy, r = 16.0, top + 8.0, 2.0, 1.25, 3
frames, fps, since = 0, 0, time.ticks_ms()
print("A ball bounces in the box, with the frames per second. Stop ends it.")
try:
    while True:
        oled.fill_rect(1, top + 1, W - 2, H - top - 2, 0)  # empty the box
        label = "{} fps".format(fps)
        oled.text(label, W - 8 * len(label) - 3, top + 3)
        x, y = x + vx, y + vy
        if not r + 1 <= x <= W - r - 2:  # off a side: back in, the other way
            vx, x = -vx, min(max(x, r + 1), W - r - 2)
        if not top + r + 1 <= y <= H - r - 2:
            vy, y = -vy, min(max(y, top + r + 1), H - r - 2)
        oled.ellipse(int(x), int(y), r, r, 1, True)
        oled.show()
        frames += 1
        if time.ticks_diff(time.ticks_ms(), since) >= 1000:
            fps, frames, since = frames, 0, time.ticks_ms()
        time.sleep_ms(10)
except KeyboardInterrupt:
    pass
finally:
    oled.fill(0)
    oled.show()
    oled.off()
    print("Screen cleared and off.")
