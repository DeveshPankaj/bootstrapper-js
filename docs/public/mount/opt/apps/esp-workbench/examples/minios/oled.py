# Mini OS › the screen: the OLED driver every OLED example uses. minios.start() sets the pins.
import framebuf
from machine import I2C, Pin

SDA_PIN, SCL_PIN, DRIVER, HEIGHT, FLIP = 8, 9, "SSD1306", 64, False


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
