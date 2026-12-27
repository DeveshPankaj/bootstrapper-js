# Mini OS › Files: the board's files. Enter opens a folder, or a text file in the Notes editor;
# Backspace goes up a folder; D, Del or a right-click deletes (Y to confirm; a folder goes with
# what's in it).
import os
from . import ui

TEXT = (".txt", ".py", ".json", ".md", ".csv", ".log", ".cfg", ".ini", ".html", ".css", ".js")


def size_text(n):
    """At most 4 characters: 999, 9.9k, 999k, 9.9M."""
    if n < 1000:
        return str(n)
    for unit in "kMG":
        n /= 1024
        if n < 9.95:
            return "{:.1f}{}".format(n, unit)
        if n < 999.5:
            return "{}{}".format(int(n + 0.5), unit)
    return "big"


def row(name, size, width):
    """width characters (the line beside a scroll bar): the name, cut with ~, a space and the size."""
    room = width - 1 - len(size)
    name = name if len(name) <= room else name[: room - 1] + "~"
    return name + " " * (width - len(name) - len(size)) + size


def remove(path):
    """A file, or a folder with everything in it. Returns how many things went."""
    if os.stat(path)[0] & 0x4000 == 0:
        os.remove(path)
        return 1
    n = 0
    for e in list(os.ilistdir(path)):
        n += remove(path.rstrip("/") + "/" + e[0])
    os.rmdir(path)
    return n + 1


class App(ui.App):
    def __init__(self, s, path="/"):
        super().__init__(s)
        self.menu, self.ask = ui.Menu(s.TOP, s.H), None
        self.go(path)
        s.show_note("D: delete  Bksp: up  Esc: back")

    @property
    def title(self):
        return self.path if len(self.path) < 8 else ".." + self.path[-6:]

    def go(self, path):
        self.path, entries = path, []
        try:
            for e in os.ilistdir(path):
                full = self.full(e[0])
                folder = e[1] == 0x4000
                entries.append((not folder, e[0], 0 if folder else os.stat(full)[6]))
        except OSError as e:
            self.s.status("Can't read {}: {}".format(path, e))
        entries.sort()
        self.entries = ([(False, "..", 0)] if path != "/" else []) + entries
        self.menu.sel = 0
        self.label()

    def label(self):
        """The rows, as wide as the font allows; the way up shows where this is."""
        w = self.width = ui.cols() - 1
        self.menu.set(("<- " + self.path)[:w] if n == ".." else "{}/".format(n) if not f else row(n, size_text(z), w)
                      for f, n, z in self.entries)

    def full(self, name):
        return (self.path.rstrip("/") + "/" + name) if name != ".." else (self.path.rsplit("/", 1)[0] or "/")

    def event(self, e):
        self.dirty = True
        k = ui.key_of(e)
        if self.ask is not None:  # deleting: Y does it, anything else doesn't
            if k is None and e[0] != "click":
                return
            if k in ("y", "Y"):
                name = self.ask[1]
                try:
                    n = remove(self.full(name))
                    self.s.show_note("Deleted {}{}".format(name, "" if n == 1 else " ({} items)".format(n)))
                except OSError as err:
                    self.s.show_note("Not deleted: {}".format(err))
                self.go(self.path)
            else:
                self.s.show_note("", 0)
            self.ask = None
            return
        if e[0] == "click" and e[1] == "right":  # a right-click on a row: delete it
            i = self.menu.at(e[3])
            if i is not None:
                self.menu.sel = i
                k = "DEL"
        if k == "\x1b":
            self.done = True
        elif k == "\b" and self.path != "/":
            self.go(self.full(".."))
        elif k in ("DEL", "d", "D") and self.entries and self.entries[self.menu.sel][1] != "..":
            self.ask = entry = self.entries[self.menu.sel]
            what = entry[1] if entry[0] else "{}/ and all in it".format(entry[1])
            self.s.show_note("Delete {}? Y/N".format(what), 60000)
        else:
            i = self.menu.event(e)
            if i is None:
                return
            is_file, name, _ = self.entries[i]
            if not is_file:
                self.go(self.full(name))
            elif any(name.lower().endswith(t) for t in TEXT):
                self.s.open_app("notes", self.full(name))
            else:
                self.s.show_note("Only text files open here")

    def draw(self, o):
        if self.width != ui.cols() - 1:  # the font changed
            self.label()
        self.menu.draw(o)
