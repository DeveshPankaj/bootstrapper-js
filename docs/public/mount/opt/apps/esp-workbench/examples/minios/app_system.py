# Mini OS › System: about the board, and settings. Left and Right change Text, Brightness and Screen
# off; Enter on Forget Bluetooth or Restart asks first (Y to go ahead). Esc goes back.
import gc
import os
import time
from . import ui, VERSION

SAVERS = (0, 1, 2, 5, 10, 30)


class App(ui.App):
    title = "System"

    def __init__(self, s):
        super().__init__(s)
        self.menu, self.ask, self.shown = ui.Menu(s.TOP, s.H), None, 0
        self.fill()

    def fill(self):
        s = self.s
        gc.collect()
        st = os.statvfs("/")
        up = time.ticks_ms() // 1000
        try:
            import esp32
            temp = "{:.0f}C".format(esp32.mcu_temperature()) if hasattr(esp32, "mcu_temperature") else "{:.0f}C".format((esp32.raw_temperature() - 32) / 1.8)
        except Exception:
            temp = "?"
        kinds = s.hid.kinds()
        saver = s.config["saver"]
        self.rows = [
            ("Mini OS " + VERSION, None),
            ("{} {}".format(os.uname().machine.split()[-1], temp), None),
            ("uPy " + os.uname().release, None),
            ("RAM  {}k free".format(gc.mem_free() // 1024), None),
            ("Disk {}k free".format(st[0] * st[3] // 1024), None),
            ("Up {}:{:02d}:{:02d}".format(up // 3600, up // 60 % 60, up % 60), None),
            ("IP " + s.ip if s.ip else "No Wi-Fi", None),
            ("BT " + (" ".join(sorted(kinds)) if kinds else "nothing"), None),
            ("Text < {} >".format("big" if ui.BIG else "small"), "font"),
            ("Bright < {}% >".format(s.config["contrast"] * 100 // 255), "contrast"),
            ("Off < {} >".format("{} min".format(saver) if saver else "never"), "saver"),
            ("Forget Bluetooth", "forget"),
            ("Restart", "restart"),
        ]
        self.menu.set(r[0] for r in self.rows)
        self.dirty = True

    def change(self, what, step):
        c = self.s.config
        if what == "font":
            self.s.set_font("small" if ui.BIG else "big")
        elif what == "contrast":
            c["contrast"] = ui.clamp(c["contrast"] + 32 * step, 15, 255)
            self.s.o.contrast(c["contrast"])
        else:
            i = SAVERS.index(c["saver"]) if c["saver"] in SAVERS else 3
            c["saver"] = SAVERS[ui.clamp(i + step, 0, len(SAVERS) - 1)]
        self.s.save_config()
        self.fill()

    def event(self, e):
        k = ui.key_of(e)
        if self.ask:
            if k is None and e[0] != "click":
                return
            self.s.show_note("", 0)
            if k in ("y", "Y"):
                if self.ask == "forget":
                    self.s.forget_devices()
                else:
                    import machine
                    self.s.close_app()
                    self.s.hid.close()
                    machine.reset()
            self.ask = None
            self.fill()
            return
        what = self.rows[self.menu.sel][1]
        if k in ("LEFT", "RIGHT") and what in ("font", "contrast", "saver"):
            self.change(what, 1 if k == "RIGHT" else -1)
        elif k == "\x1b":
            self.done = True
        else:
            i = self.menu.event(e)
            self.dirty = True
            if i is not None and self.rows[i][1] in ("forget", "restart"):
                self.ask = self.rows[i][1]
                self.s.show_note("{}? Y/N".format(self.rows[i][0]), 60000)
            elif i is not None and self.rows[i][1]:
                self.change(self.rows[i][1], 1)

    def tick(self, now):
        if time.ticks_diff(now, self.shown) >= 1000:
            self.shown = now
            self.fill()

    def draw(self, o):
        self.menu.draw(o)
