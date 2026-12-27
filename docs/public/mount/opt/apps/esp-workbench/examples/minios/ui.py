# Mini OS › what apps draw with: text, the app base class, a scrolling menu, icons and the pointer.
# Two fonts (System › Text, or font over USB): small, 3x5 letters in a 4x6 cell (32 characters by
# 10 lines), and big, framebuf's 8x8 one (16 by 8). Apps lay out with CW, CH and ROW, so both fit.
import framebuf

# The small font, from " " to "~": three column bytes a letter, bit 0 the top row (framebuf's
# MONO_VLSB), drawn straight from these bytes. testing/scripts/make-minios-font.py makes it.
FONT = (
    b"\x00\x00\x00\x00\x17\x00\x03\x00\x03\x1f\x0a\x1f\x12\x1f\x09\x19\x04\x13\x0a\x15\x1a\x00\x03\x00"
    b"\x00\x0e\x11\x11\x0e\x00\x0a\x04\x0a\x04\x0e\x04\x10\x08\x00\x04\x04\x04\x00\x10\x00\x18\x04\x03"
    b"\x1f\x11\x1f\x12\x1f\x10\x19\x15\x12\x11\x15\x0a\x07\x04\x1f\x17\x15\x09\x1e\x15\x1d\x01\x1d\x03"
    b"\x1f\x15\x1f\x17\x15\x0f\x00\x0a\x00\x10\x0a\x00\x04\x0a\x11\x0a\x0a\x0a\x11\x0a\x04\x01\x15\x02"
    b"\x0e\x15\x16\x1e\x05\x1e\x1f\x15\x0a\x0e\x11\x11\x1f\x11\x0e\x1f\x15\x11\x1f\x05\x01\x0e\x11\x1d"
    b"\x1f\x04\x1f\x11\x1f\x11\x08\x10\x0f\x1f\x04\x1b\x1f\x10\x10\x1f\x06\x1f\x1f\x0e\x1f\x0e\x11\x0e"
    b"\x1f\x05\x02\x0e\x19\x1e\x1f\x05\x1a\x12\x15\x09\x01\x1f\x01\x1f\x10\x1f\x07\x18\x07\x1f\x0c\x1f"
    b"\x1b\x04\x1b\x03\x1c\x03\x19\x15\x13\x1f\x11\x00\x03\x04\x18\x00\x11\x1f\x02\x01\x02\x10\x10\x10"
    b"\x01\x02\x00\x0c\x12\x1e\x1f\x12\x0c\x0c\x12\x12\x0c\x12\x1f\x0c\x16\x14\x04\x1e\x05\x14\x1a\x0e"
    b"\x1f\x02\x1c\x00\x1d\x00\x08\x10\x0d\x1f\x0c\x12\x00\x0f\x10\x1e\x06\x1e\x1e\x02\x1c\x0c\x12\x0c"
    b"\x1e\x0a\x04\x04\x0a\x1e\x1e\x04\x02\x14\x12\x0a\x02\x0f\x12\x0e\x10\x1e\x0e\x10\x0e\x1e\x18\x1e"
    b"\x12\x0c\x12\x16\x08\x06\x1a\x1e\x16\x04\x1f\x11\x00\x1f\x00\x11\x1f\x04\x06\x04\x0c"
)
_MV = memoryview(FONT)
_INV = framebuf.FrameBuffer(bytearray(2), 2, 1, framebuf.MONO_VLSB)  # a palette: lit pixels drawn dark
_INV.pixel(0, 0, 1)
_SIM = getattr(framebuf, "sim_text", None)  # the test simulator's record of text; None on a board
BIG = False
CW, CH, ROW = 4, 6, 7  # a character's cell, and a menu row (the letters and a line between)


def set_font(name):
    global BIG, CW, CH, ROW
    BIG = name == "big"
    CW, CH, ROW = (8, 8, 9) if BIG else (4, 6, 7)


def cols(w=128):
    return w // CW


def text(o, s, x, y, c=1):
    """s at x, y in the font chosen: the letters' pixels only, in colour c."""
    if BIG:
        o.text(s, x, y, c)
        return
    if _SIM:
        _SIM(o, s, x, y, CW, CH)
    key, pal = (0, None) if c else (1, _INV)
    for ch in s:
        i = ord(ch) - 32
        if not 0 <= i < 95:
            i = 31  # "?"
        if i:
            o.blit((_MV[3 * i : 3 * i + 3], 3, 5, framebuf.MONO_VLSB), x, y, key, pal)
        x += 4


ARROW = ("X", "XX", "XXX", "XXXX", "XXXXX", "XX", "X X")  # the mouse pointer
DOTS = [(x, y) for y, row in enumerate(ARROW) for x, c in enumerate(row) if c == "X"]
RIM = sorted({(x + i, y + j) for x, y in DOTS for i in (-1, 0, 1) for j in (-1, 0, 1)} - set(DOTS))
CTRL, SHIFT, ALT, GUI = 0x11, 0x22, 0x44, 0x88


class App:
    """An app: Mini OS calls event(e) for each input, tick(now) every loop, draw(o) when dirty
    is set, and close() when it ends (done = True, or Esc by default). Events:
    ("key", key, mods), ("click" | "release", "left" | "right" | "middle", x, y),
    ("move", x, y, buttons), ("wheel", n)."""
    title = ""

    def __init__(self, s, *args):
        self.s, self.dirty, self.done = s, True, False

    def event(self, e):
        if e[0] == "key" and e[1] == "\x1b":
            self.done = True

    def tick(self, now):
        pass

    def draw(self, o):
        pass

    def close(self):
        pass


def clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def center(o, s, y, c=1, w=128, big=False):
    """s centred on the line at y; big: in the 8x8 font whatever the font chosen."""
    if big:
        o.text(s, (w - 8 * len(s)) // 2, y, c)
    else:
        text(o, s, (w - CW * len(s)) // 2, y, c)


def big(o, text, x, y, scale=2, c=1):
    """Text drawn `scale` times the size: each character drawn small, then copied pixel by pixel."""
    import framebuf
    g = framebuf.FrameBuffer(bytearray(8), 8, 8, framebuf.MONO_VLSB)
    for i, ch in enumerate(text):
        g.fill(0)
        g.text(ch, 0, 0, 1)
        for yy in range(8):
            for xx in range(8):
                if g.pixel(xx, yy):
                    o.fill_rect(x + (8 * i + xx) * scale, y + yy * scale, scale, scale, c)


def wrap(s, n=None):
    """Lines of at most n characters (a screen's width), broken at spaces where it can."""
    n, out = n or cols(), []
    for para in s.split("\n"):
        while len(para) > n:
            cut = para.rfind(" ", 0, n + 1)
            cut = cut if cut > 0 else n
            out.append(para[:cut])
            para = para[cut:].lstrip(" ")
        out.append(para)
    return out


def key_of(e):
    """The key of a key event, else None."""
    return e[1] if e[0] == "key" else None


class Menu:
    """A list of rows from top to bottom, one selected. event(e) moves it with the arrows, the
    wheel or a click and returns the row chosen (Enter, or a click on the selected row), else None."""

    def __init__(self, top, bottom, items=()):
        self.top, self.bottom, self.items, self.sel, self.first = top, bottom, list(items), 0, 0

    @property
    def rows(self):  # as many as fit in the font chosen
        return max(1, (self.bottom - self.top) // ROW)

    def at(self, y):
        """The row at y on the screen, else None."""
        i = self.first + (y - self.top) // ROW if y >= self.top else -1
        return i if 0 <= i < len(self.items) and i < self.first + self.rows else None

    def set(self, items):
        self.items = list(items)
        self.sel = clamp(self.sel, 0, max(len(self.items) - 1, 0))

    def event(self, e):
        last = max(len(self.items) - 1, 0)
        k = key_of(e)
        steps = {"UP": -1, "DOWN": 1, "PGUP": -self.rows, "PGDN": self.rows, "HOME": -9999, "END": 9999}
        if k in steps:
            self.sel = clamp(self.sel + steps[k], 0, last)
        elif k == "\n" and self.items:
            return self.sel
        elif e[0] == "wheel":
            self.sel = clamp(self.sel - e[1], 0, last)
        elif e[0] == "click" and e[1] == "left":
            i = self.at(e[3])
            if i is not None:
                if i == self.sel:
                    return i
                self.sel = i
        return None

    def draw(self, o, w=128):
        rows = self.rows
        if self.sel < self.first:
            self.first = self.sel
        elif self.sel >= self.first + rows:
            self.first = self.sel - rows + 1
        self.first = clamp(self.first, 0, max(len(self.items) - rows, 0))
        scroll = len(self.items) > rows
        n = (w - 4) // CW  # from x=1, and beside a scroll bar: 31 characters, or 15 in the big font
        for j in range(rows):
            i = self.first + j
            if i >= len(self.items):
                break
            y = self.top + ROW * j
            if i == self.sel:
                o.fill_rect(0, y, w - 3 if scroll else w, ROW, 1)
            text(o, self.items[i][:n], 1, y + 1, 0 if i == self.sel else 1)
        if scroll:  # a scroll bar
            h = max(3, rows * ROW * rows // len(self.items))
            y = self.top + (rows * ROW - h) * self.first // max(len(self.items) - rows, 1)
            o.fill_rect(w - 2, y, 2, h, 1)


def pointer(o, x, y):
    for i, j in RIM:
        o.pixel(x + i, y + j, 0)
    for i, j in DOTS:
        o.pixel(x + i, y + j, 1)


def bars(o, x, y, n, c=0):
    """Signal strength: n of 4 bars, 7 pixels tall."""
    for i in range(4):
        h = 2 + 2 * i
        if i < n:
            o.fill_rect(x + 2 * i, y + 7 - h, 1, h, c)
        else:
            o.pixel(x + 2 * i, y + 6, c)


def icon(o, name, x, y, c=1):
    """A 16x16 app icon, drawn with lines and shapes."""
    if name == "python":  # a terminal window with a prompt
        o.rect(x, y + 1, 16, 14, c)
        o.fill_rect(x, y + 1, 16, 3, c)
        o.line(x + 3, y + 6, x + 5, y + 8, c)
        o.line(x + 5, y + 8, x + 3, y + 10, c)
        o.hline(x + 7, y + 11, 5, c)
    elif name == "notes":  # a page of lines, its corner folded
        o.hline(x + 2, y, 9, c)
        o.vline(x + 2, y, 16, c)
        o.hline(x + 2, y + 15, 12, c)
        o.vline(x + 13, y + 3, 13, c)
        o.line(x + 10, y, x + 13, y + 3, c)
        o.vline(x + 10, y, 4, c)
        o.hline(x + 10, y + 3, 4, c)
        for yy in (6, 9, 12):
            o.hline(x + 5, y + yy, 6, c)
    elif name == "files":  # a folder
        o.fill_rect(x + 1, y + 2, 6, 2, c)
        o.rect(x, y + 4, 16, 11, c)
        o.hline(x, y + 6, 16, c)
    elif name == "clock":  # a clock face at ten past ten
        o.ellipse(x + 7, y + 8, 7, 7, c)
        o.line(x + 7, y + 8, x + 4, y + 4, c)
        o.line(x + 7, y + 8, x + 11, y + 5, c)
    elif name == "wifi":  # waves above a dot
        for r in (13, 9, 5):
            o.ellipse(x + 8, y + 14, r, r, c, False, 3)
        o.fill_rect(x + 7, y + 13, 3, 2, c)
    elif name == "system":  # a gear
        for i, j in ((6, 0), (6, 13), (0, 6), (13, 6), (2, 2), (11, 2), (2, 11), (11, 11)):
            o.fill_rect(x + i, y + j, 3, 3, c)
        o.ellipse(x + 7, y + 7, 5, 5, c, True)
        o.ellipse(x + 7, y + 7, 2, 2, 0 if c else 1, True)
