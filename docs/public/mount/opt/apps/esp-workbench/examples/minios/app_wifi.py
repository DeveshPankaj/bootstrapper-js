# Mini OS › Wi-Fi: the networks nearby, strongest first. Enter joins one: type its password, then
# Enter. Mini OS remembers the last network it joined and joins it when it starts.
# R scans again, D leaves the network (and forgets it), Esc goes back.
from . import ui


def text(b):
    try:
        return b.decode()
    except Exception:
        return "".join(chr(c) if 32 <= c < 127 else "?" for c in b)


class App(ui.App):
    title = "Wi-Fi"

    def __init__(self, s):
        super().__init__(s)
        self.menu = ui.Menu(s.TOP + ui.ROW, s.H)
        self.nets, self.ask, self.password = [], None, ""
        self.scan()
        s.show_note("Enter: join  R: scan  D: leave")

    def scan(self):
        best = {}
        try:
            for n in self.s.wifi_iface().scan():
                name = text(n[0])
                if name and n[3] > best.get(name, (-999,))[0]:
                    best[name] = (n[3], n[4])
        except OSError as e:
            self.s.status("No scan: {}".format(e))
        self.nets = sorted(((r, name, sec) for name, (r, sec) in best.items()), reverse=True)
        self.menu.set(name if sec else "{} (open)".format(name) for r, name, sec in self.nets)
        self.dirty = True

    def event(self, e):
        k = ui.key_of(e)
        self.dirty = True
        if self.ask is not None:  # typing the password
            if k == "\x1b":
                self.ask = None
            elif k == "\n":
                self.s.wifi_join(self.ask, self.password)
                self.ask = None
            elif k == "\b":
                self.password = self.password[:-1]
            elif k and len(k) == 1 and k >= " " and len(self.password) < 63:
                self.password += k
            return
        if k == "\x1b":
            self.done = True
        elif k in ("r", "R"):
            self.scan()
        elif k in ("d", "D"):
            self.s.wifi_off()
        else:
            i = self.menu.event(e)
            if i is not None:
                r, name, sec = self.nets[i]
                if sec:
                    self.ask, self.password = name, ""
                else:
                    self.s.wifi_join(name, "")

    def draw(self, o):
        s, top, row, n = self.s, self.s.TOP, ui.ROW, ui.cols()
        if self.ask is not None:
            ui.text(o, "Password for", 0, top + 2)
            ui.text(o, self.ask[:n], 0, top + 2 + row)
            shown = "*" * max(len(self.password) - 1, 0) + self.password[-1:]  # only the last letter shows
            shown = shown[-(n - 1) :]
            y = top + 2 + 2 * row
            o.rect(0, y, s.W, ui.CH + 4, 1)
            ui.text(o, shown, 2, y + 2)
            o.fill_rect(2 + ui.CW * len(shown), y + 2, 1, ui.CH - 1, 1)
            hint = "Enter joins, Esc goes back"[:n]
            if y + ui.CH + 6 + ui.CH <= s.H:
                ui.text(o, hint, 0, y + ui.CH + 6)
            return
        line = "IP " + s.ip if s.ip else "Joining..." if s.joining else "Not connected"
        ui.text(o, line[:n], 0, top + 1)
        self.menu.top = top + row  # the font may have changed
        if not self.nets:
            ui.text(o, "No networks. R scans."[:n], 0, top + 1 + row)
        self.menu.draw(o)
