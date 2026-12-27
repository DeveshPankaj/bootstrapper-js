# Mini OS › Python: a Python prompt on the screen. Enter runs the line; what print() prints and the
# value of an expression show here. A line ending in ":" starts a block, ended by an empty line.
# Up and Down go through what was typed, the wheel and PgUp/PgDn scroll, Esc goes back.
import os
from . import ui

LIMIT = 80  # lines kept


class App(ui.App):
    title = "Python"

    def __init__(self, s):
        super().__init__(s)
        self.out, self.line, self.block, self.history, self.back, self.scroll = [], "", [], [], 0, 0
        self.add("MicroPython {}. Esc goes back.".format(os.uname().release))
        self.g = {"__name__": "__screen__", "print": self.print, "minios": s}

    @property
    def rows(self):  # lines on the screen, in the font chosen
        return (self.s.H - self.s.TOP) // ui.CH

    def add(self, text):
        self.out.extend(ui.wrap(text))
        del self.out[:-LIMIT]

    def print(self, *args, sep=" ", end="\n"):
        self.add(sep.join(str(a) for a in args) + end.rstrip("\n"))
        self.dirty = True

    def run(self, src):
        try:
            try:
                code = compile(src, "<screen>", "eval")
            except SyntaxError:
                code = None
            if code is not None:
                r = eval(code, self.g)
                if r is not None:
                    self.g["_"] = r
                    self.add(repr(r))
            else:
                exec(src, self.g)
        except Exception as e:
            self.add("{}: {}".format(type(e).__name__, e))

    def enter(self):
        src, self.line = self.line, ""
        self.add(("... " if self.block else ">>> ") + src)
        if src.strip():
            self.history.append(src)
            del self.history[:-20]
        self.back = 0
        if self.block or src.rstrip().endswith(":"):
            if src.strip():
                self.block.append(src)
                return
            src, self.block = "\n".join(self.block), []
        if src.strip():
            self.run(src)

    def event(self, e):
        k = ui.key_of(e)
        if k is None:
            if e[0] == "wheel":
                self.scroll = ui.clamp(self.scroll + e[1], 0, max(len(self.out) - self.rows + 1, 0))
                self.dirty = True
            return
        mods = e[2]
        if k == "\x1b":
            self.done = True
        elif k == "\n":
            self.enter()
        elif k == "\b":
            self.line = self.line[:-1]
        elif k in ("UP", "DOWN") and self.history:
            self.back = ui.clamp(self.back + (1 if k == "UP" else -1), 0, len(self.history))
            self.line = self.history[-self.back] if self.back else ""
        elif k in ("PGUP", "PGDN"):
            self.scroll = ui.clamp(self.scroll + (self.rows if k == "PGUP" else -self.rows), 0, max(len(self.out) - self.rows + 1, 0))
        elif mods & ui.CTRL and k == "c":
            self.add(">>> " + self.line + "^C")
            self.line, self.block = "", []
        elif k == "\t":
            self.line += "    "
        elif len(k) == 1 and not mods & (ui.CTRL | ui.ALT | ui.GUI):
            self.line += k
        else:
            return
        if k not in ("PGUP", "PGDN"):
            self.scroll = 0
        self.dirty = True

    def draw(self, o):
        top, rows, ch = self.s.TOP, self.rows, ui.CH
        shown = self.out[max(0, len(self.out) - (rows - 1) - self.scroll) : len(self.out) - self.scroll]
        for i, text in enumerate(shown):
            ui.text(o, text, 0, top + ch * i)
        typed = ("... " if self.block else ">>> ") + self.line
        typed = typed[-(ui.cols() - 1) :]
        y = top + ch * (rows - 1)
        ui.text(o, typed, 0, y)
        o.fill_rect(ui.CW * len(typed), y, ui.CW - 1, ch - 1, 1)  # the cursor
