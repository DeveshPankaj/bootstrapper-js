# Mini OS › Notes: text notes in /notes on the board, and the editor Files opens text files in.
# The arrows, Home, End, PgUp and PgDn move; a click puts the cursor there. Ctrl+S saves, and Esc
# saves and goes back. In the list, D, Del or a right-click deletes a note (Y to confirm).
import os
from . import ui

DIR = "/notes"
BIGGEST = 16384  # bytes: bigger files would take too much of the board's memory


class Editor:
    def __init__(self, path, top, bottom):
        self.path, self.top, self.bottom = path, top, bottom
        self.r = self.c = self.first = self.left = 0
        self.changed, self.error = False, None
        try:
            if os.stat(path)[6] > BIGGEST:
                self.error = "Too big to edit here"
            with open(path) as f:
                text = f.read() if not self.error else ""
        except OSError:
            text = ""  # a new file
        self.lines = text.replace("\r\n", "\n").split("\n")

    @property
    def rows(self):  # lines on the screen, in the font chosen
        return (self.bottom - self.top) // ui.CH

    def save(self):
        if not self.changed or self.error:
            return
        folder = self.path.rsplit("/", 1)[0]
        if folder:
            try:
                os.mkdir(folder)
            except OSError:
                pass  # it's there
        with open(self.path, "w") as f:
            f.write("\n".join(self.lines))
        self.changed = False

    def event(self, e):
        """Returns "back" for Esc, "saved" after Ctrl+S, else None."""
        L = self.lines
        k = ui.key_of(e)
        if e[0] == "click" and e[1] == "left" and e[3] >= self.top:
            self.r = ui.clamp(self.first + (e[3] - self.top) // ui.CH, 0, len(L) - 1)
            self.c = ui.clamp(self.left + e[2] // ui.CW, 0, len(L[self.r]))
            return None
        if e[0] == "wheel":
            self.r = ui.clamp(self.r - e[1], 0, len(L) - 1)
        if k is None:
            self.c = min(self.c, len(L[self.r]))
            return None
        mods = e[2]
        if k == "\x1b":
            return "back"
        if self.error:
            return None
        line = L[self.r]
        if mods & ui.CTRL:
            if k == "s":
                self.save()
                return "saved"
            return None
        if k == "\n":
            L[self.r], self.r, self.c = line[: self.c], self.r + 1, 0
            L.insert(self.r, line[len(L[self.r - 1]) :])
        elif k == "\b":
            if self.c:
                L[self.r], self.c = line[: self.c - 1] + line[self.c :], self.c - 1
            elif self.r:
                self.r -= 1
                self.c = len(L[self.r])
                L[self.r] += L.pop(self.r + 1)
            else:
                return None
        elif k == "DEL":
            if self.c < len(line):
                L[self.r] = line[: self.c] + line[self.c + 1 :]
            elif self.r + 1 < len(L):
                L[self.r] += L.pop(self.r + 1)
            else:
                return None
        elif k == "LEFT":
            if self.c:
                self.c -= 1
            elif self.r:
                self.r, self.c = self.r - 1, len(L[self.r - 1])
            return None
        elif k == "RIGHT":
            if self.c < len(line):
                self.c += 1
            elif self.r + 1 < len(L):
                self.r, self.c = self.r + 1, 0
            return None
        elif k in ("UP", "DOWN", "PGUP", "PGDN"):
            step = {"UP": -1, "DOWN": 1, "PGUP": -self.rows, "PGDN": self.rows}[k]
            self.r = ui.clamp(self.r + step, 0, len(L) - 1)
            self.c = min(self.c, len(L[self.r]))
            return None
        elif k == "HOME":
            self.c = 0
            return None
        elif k == "END":
            self.c = len(line)
            return None
        elif len(k) == 1 and not mods & (ui.ALT | ui.GUI) or k == "\t":
            text = "    " if k == "\t" else k
            L[self.r], self.c = line[: self.c] + text + line[self.c :], self.c + len(text)
        else:
            return None
        self.changed = True
        return None

    def draw(self, o, w=128):
        cw, ch, rows = ui.CW, ui.CH, self.rows
        if self.error:
            for i, t in enumerate(ui.wrap(self.error)[:rows]):
                ui.text(o, t, 0, self.top + ch * i)
            return
        cols = w // cw
        self.first = ui.clamp(self.first, self.r - rows + 1, self.r)
        self.left = ui.clamp(self.left, self.c - cols + 1, self.c)
        for i in range(rows):
            j = self.first + i
            if j < len(self.lines):
                ui.text(o, self.lines[j][self.left : self.left + cols], 0, self.top + ch * i)
        x, y = cw * (self.c - self.left), self.top + ch * (self.r - self.first)
        o.fill_rect(max(x - 1, 0), y, 1 if cw < 8 else 2, ch - 1, 1)  # the cursor: a bar before the character


class App(ui.App):
    title = "Notes"

    def __init__(self, s, path=None):
        super().__init__(s)
        self.menu, self.ed, self.ask, self.names = ui.Menu(s.TOP, s.H), None, None, []
        if path:
            self.open(path)
        else:
            self.refresh()
            s.show_note("Enter: open  D: delete  Esc: back")

    def refresh(self):
        try:
            self.names = sorted(n for n in os.listdir(DIR) if n.endswith(".txt"))
        except OSError:
            self.names = []
        self.menu.set(["+ New note"] + [n[:-4] for n in self.names])

    def open(self, path):
        self.ed = Editor(path, self.s.TOP, self.s.H)
        self.title = path.rsplit("/", 1)[-1]

    def new_path(self):
        n = 1
        while "note{}.txt".format(n) in self.names:
            n += 1
        return "{}/note{}.txt".format(DIR, n)

    def event(self, e):
        self.dirty = True
        if self.ed:
            r = self.ed.event(e)
            if r == "saved":
                self.s.status("Saved {}".format(self.title))
            elif r == "back":
                self.ed.save()
                self.ed, self.title = None, "Notes"
                self.refresh()
            return
        k = ui.key_of(e)
        if self.ask is not None:  # deleting: Y does it
            if k is None and e[0] != "click":
                return
            if k in ("y", "Y"):
                os.remove("{}/{}".format(DIR, self.names[self.ask - 1]))
                self.s.show_note("Deleted")
                self.refresh()
            else:
                self.s.show_note("", 0)
            self.ask = None
            return
        if e[0] == "click" and e[1] == "right":  # a right-click on a note: delete it
            i = self.menu.at(e[3])
            if i:
                self.menu.sel = i
                k = "DEL"
        if k == "\x1b":
            self.done = True
        elif k in ("DEL", "d", "D") and self.menu.sel:
            self.ask = self.menu.sel
            self.s.show_note("Delete {}? Y/N".format(self.names[self.ask - 1][:-4]), 60000)
        else:
            i = self.menu.event(e)
            if i == 0:
                self.open(self.new_path())
            elif i is not None:
                self.open("{}/{}".format(DIR, self.names[i - 1]))

    def draw(self, o):
        if self.ed:
            self.ed.draw(o)
        else:
            self.menu.draw(o)

    def close(self):
        if self.ed:
            self.ed.save()
