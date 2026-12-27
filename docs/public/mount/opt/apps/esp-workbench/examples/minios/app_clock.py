# Mini OS › Clock: the time in big digits, with the date. The clock is set from the internet once
# Wi-Fi is up (N sets it again now), or by hand over USB: date 2027-01-31 18:30. The time zone is
# set over USB too: tz +5:30.
import time
from . import ui

SEGMENTS = (0x3F, 0x06, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F)  # 0-9: bits for segments a-g
DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
UNSET = "The clock isn't set: join Wi-Fi (the Wi-Fi app), or type over USB: date 2027-01-31 18:30"


def digit(o, n, x, y, w, h, t):
    s, m = SEGMENTS[n], h // 2
    for bit, rx, ry, rw, rh in ((1, x + t, y, w - 2 * t, t), (2, x + w - t, y + t, t, m - t), (4, x + w - t, y + m, t, h - m - t),
                                (8, x + t, y + h - t, w - 2 * t, t), (16, x, y + m, t, h - m - t), (32, x, y + t, t, m - t),
                                (64, x + t, y + m - t // 2, w - 2 * t, t)):
        if s & bit:
            o.fill_rect(rx, ry, rw, rh, 1)


class App(ui.App):
    title = "Clock"

    def __init__(self, s):
        super().__init__(s)
        self.shown = None
        if s.localtime():
            s.show_note("N: set it from the internet")

    def event(self, e):
        k = ui.key_of(e)
        if k in ("n", "N"):
            if self.s.ip:
                self.s.sync_time()
            else:
                self.s.show_note("Join Wi-Fi first")
        else:
            super().event(e)

    def tick(self, now):
        t = self.s.localtime()
        if (t and t[5]) != self.shown:
            self.shown, self.dirty = t and t[5], True

    def draw(self, o):
        s, t = self.s, self.s.localtime()
        top = s.TOP
        if not t:
            for i, line in enumerate(ui.wrap(UNSET)[: (s.H - top - 2) // ui.CH]):
                ui.text(o, line, 0, top + 2 + ui.CH * i)
            return
        big = s.H >= 64
        w, h, th, gap = (22, 40, 4, 4) if big else (16, 24, 3, 3)
        x, y = (s.W - 4 * w - 3 * gap - 8) // 2, top + 2
        for i, n in enumerate((t[3] // 10, t[3] % 10, t[4] // 10, t[4] % 10)):
            digit(o, n, x + i * (w + gap) + (8 if i > 1 else 0), y, w, h, th)
        if t[5] % 2 == 0:  # the colon blinks
            cx = x + 2 * (w + gap) + 1
            o.fill_rect(cx, y + h // 3, 3, 3, 1)
            o.fill_rect(cx, y + 2 * h // 3, 3, 3, 1)
        o.fill_rect(0, y + h + 2, s.W * t[5] // 59, 2, 1)  # the seconds
        if big:
            ui.center(o, "{} {:04d}-{:02d}-{:02d}".format(DAYS[t[6]], t[0], t[1], t[2]), y + h + 6)
