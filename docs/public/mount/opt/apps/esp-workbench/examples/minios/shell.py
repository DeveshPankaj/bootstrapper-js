# Mini OS › the USB shell: set Mini OS up from a terminal on the computer (ESP Workbench's
# Console, or the box under Run's output). Ctrl-C there stops Mini OS.
import gc
import os
import sys
import time
import select

HELP = """Commands:
  status            what's connected, Wi-Fi, memory, the time
  devices           keyboards and mice: connected, paired, nearby
  only NAME         connect only to devices with NAME in their name (only -: any)
  forget            forget the paired keyboards and mice
  wifi              Wi-Fi now;  wifi NETWORK PASSWORD  joins and remembers it ("MY NET" PASSWORD)
  wifi off          leave the network (and forget it);  scan  the networks nearby
  tz +5:30          the time zone (hours from UTC);  ntp  set the clock from the internet
  date              the time;  date 2027-01-31 18:30  sets the clock (date 18:30: the time only)
  ls [FOLDER]       the files;  rm PATH  deletes a file, or a folder with all in it
  open APP          python, notes, files, clock, wifi or system
  home              back to the apps
  type              this terminal is the keyboard (Ctrl-] stops)
  font small|big    the screen's text: 32 or 16 characters a line
  contrast 0-255    screen brightness;  saver MINUTES  screen off when idle (0: never)
  reboot            restart the board;  exit  stop Mini OS (back to >>>)"""
SEQUENCES = {"[A": "UP", "[B": "DOWN", "[C": "RIGHT", "[D": "LEFT", "[H": "HOME", "[F": "END", "OH": "HOME", "OF": "END",
             "[1~": "HOME", "[4~": "END", "[2~": "INSERT", "[3~": "DEL", "[5~": "PGUP", "[6~": "PGDN",
             "OP": "F1", "OQ": "F2", "OR": "F3", "OS": "F4"}
CTRL = 0x11


class Shell:
    def __init__(self, s):
        self.s, self.line, self.typing, self.esc, self.last, self.busy = s, "", False, None, "", False
        self.poller = select.poll()
        self.poller.register(sys.stdin, select.POLLIN)

    def prompt(self):
        sys.stdout.write("minios> " + self.line)

    def say(self, text):
        """A message between prompts: the line being typed comes back after it."""
        if self.typing or self.busy:  # type mode, or a command's own output
            print(text)
        else:
            sys.stdout.write("\r" + " " * (8 + len(self.line)) + "\r")
            print(text)
            self.prompt()

    def poll(self):
        n = 0
        while n < 64 and self.poller.poll(0):
            c = sys.stdin.read(1)
            if not c:
                break
            n += 1
            self.typed(c) if self.typing else self.char(c)
        if self.typing and self.esc == "":  # Esc on its own: nothing followed it
            self.esc = None
            self.s.key("\x1b")

    def char(self, c):
        last, self.last = self.last, c
        if c == "\n" and last == "\r":
            return
        if c in "\r\n":
            print()
            line, self.line = self.line.strip(), ""
            if line:
                self.busy = True
                try:
                    self.run(line)
                except Exception as e:
                    print("{}: {}".format(type(e).__name__, e))
                self.busy = False
            if not self.typing:
                self.prompt()
        elif c in "\x08\x7f":
            if self.line:
                self.line = self.line[:-1]
                sys.stdout.write("\b \b")
        elif c >= " " and len(self.line) < 120:
            self.line += c
            sys.stdout.write(c)

    def typed(self, c):  # type mode: what's typed here goes to Mini OS as keys
        key, mods = c, 0
        if c == "\x1d":  # Ctrl-]
            self.typing = False
            print("\nType mode off.")
            self.prompt()
            return
        if self.esc is not None:
            self.esc += c
            if self.esc in SEQUENCES:
                key, self.esc = SEQUENCES[self.esc], None
            elif any(k.startswith(self.esc) for k in SEQUENCES):
                return
            else:
                self.esc = None
                return
        elif c == "\x1b":
            self.esc = ""
            return
        elif c == "\r":
            key = "\n"
        elif c in "\x08\x7f":
            key = "\b"
        elif c == "\n" or (c < " " and c != "\t"):  # Ctrl+letter
            if c == "\n":
                return
            key, mods = chr(ord(c) + 96), CTRL
        self.s.key(key, mods)

    def run(self, line):
        s = self.s
        word, _, rest = line.partition(" ")
        word, rest = word.lower(), rest.strip()
        if word in ("help", "?"):
            print(HELP)
        elif word == "status":
            self.status()
        elif word == "devices":
            self.devices()
        elif word == "only":
            s.config["only"] = "" if rest in ("", "-") else rest
            s.hid.only = s.config["only"].lower()
            s.save_config()
            print('Connects to {}.'.format('any keyboard or mouse in pairing mode' if not rest or rest == "-" else 'devices named "{}"'.format(rest)))
        elif word == "forget":
            s.forget_devices()
        elif word == "wifi":
            if not rest:
                print("Wi-Fi: {}".format(s.ip if s.ip else "joining {}".format(s.joining[0]) if s.joining else "not connected"))
            elif rest == "off":
                s.wifi_off()
            else:  # a name with spaces goes in quotes: wifi "My Network" password
                if rest[0] == '"' and '"' in rest[1:]:
                    ssid, _, password = rest[1:].partition('"')
                else:
                    ssid, _, password = rest.partition(" ")
                s.wifi_join(ssid, password.strip())
        elif word == "scan":
            nets = {}
            for n in s.wifi_iface().scan():
                try:
                    name = n[0].decode()
                except Exception:
                    name = "".join(chr(c) if 32 <= c < 127 else "?" for c in n[0])
                if name and n[3] > nets.get(name, (-999,))[0]:
                    nets[name] = (n[3], n[4])
            for name, (rssi, sec) in sorted(nets.items(), key=lambda kv: -kv[1][0]):
                print("{:4d} dBm  {}{}".format(rssi, name, "" if sec else "  (open)"))
            print("{} networks. wifi NETWORK PASSWORD joins one.".format(len(nets)))
        elif word == "tz":
            if rest:
                sign = -1 if rest.startswith("-") else 1
                h, _, m = rest.lstrip("+-").partition(":")
                s.config["tz"] = sign * (int(h) * 60 + int(m or 0))
                s.save_config()
                s.dirty = True
            tz = s.config["tz"]
            print("Time zone: UTC{}{}:{:02d}".format("-" if tz < 0 else "+", abs(tz) // 60, abs(tz) % 60))
        elif word == "ntp":
            s.sync_time()
        elif word == "date":
            if rest:
                self.set_date(rest)
            t = s.localtime()
            print("{:04d}-{:02d}-{:02d} {:02d}:{:02d}:{:02d}".format(*t[:6]) if t else "The clock isn't set: date 2027-01-31 18:30")
        elif word == "ls":
            self.ls(rest or "/")
        elif word == "rm":
            if not rest.startswith("/"):
                print("rm needs a whole path: rm /notes/note1.txt")
            elif rest.rstrip("/") in ("", "/minios"):
                print("Not that one: Mini OS runs from it.")
            else:
                from .app_files import remove
                if not (s.app and s.app.key == "files"):
                    s.unload("files")  # only borrowed: let it go again
                n = remove(rest.rstrip("/"))
                print("Deleted {}{}".format(rest, "" if n == 1 else " ({} items)".format(n)))
        elif word == "font":
            if rest:
                if rest not in ("small", "big"):
                    raise ValueError("font small or font big")
                s.set_font(rest)
            print("Font: {}".format(s.config["font"]))
        elif word == "open":
            from . import APPS
            keys = [k for k, _ in APPS]
            if rest.lower() not in keys:
                print("Apps: " + ", ".join(keys))
            else:
                s.open_app(rest.lower())
        elif word == "home":
            s.close_app()
        elif word == "type":
            self.typing = True
            print("Type mode: keys typed here go to Mini OS (arrows, Enter, Esc too). Ctrl-] stops.")
        elif word in ("contrast", "saver"):
            if rest:
                s.config[word] = max(0, min(int(rest), 255))
                s.save_config()
                if word == "contrast":
                    s.o.contrast(s.config[word])
            print("{}: {}".format(word, s.config[word]))
        elif word == "reboot":
            import machine
            s.close_app()
            s.hid.close()
            machine.reset()
        elif word == "exit":
            s.quit = True
        else:
            print("Unknown command: {}. Type help.".format(word))

    def set_date(self, text):
        """date 2027-01-31 18:30[:05], or 18:30 for the time only: local time, in the time zone."""
        import machine
        s, parts = self.s, text.split()
        day, hm = (parts[0], parts[1]) if len(parts) == 2 else (None, parts[0])
        if day:
            y, mo, d = (int(v) for v in day.split("-"))
        else:
            t = s.localtime()
            if not t:
                raise ValueError("the date too: date 2027-01-31 18:30")
            y, mo, d = t[:3]
        hms = [int(v) for v in hm.split(":")]
        h, mi, sec = hms[0], hms[1], hms[2] if len(hms) > 2 else 0
        if not (2000 <= y < 2100 and 1 <= mo <= 12 and 1 <= d <= 31 and 0 <= h < 24 and 0 <= mi < 60 and 0 <= sec < 60):
            raise ValueError("not a time: {}".format(text))
        u = time.gmtime(time.mktime((y, mo, d, h, mi, sec, 0, 0)) - 60 * s.config["tz"])
        machine.RTC().datetime((u[0], u[1], u[2], u[6], u[3], u[4], u[5], 0))
        s.dirty = True

    def ls(self, path):
        try:
            entries = sorted(os.ilistdir(path), key=lambda e: (e[1] != 0x4000, e[0]))
        except OSError:
            print("No folder {}".format(path))
            return
        for e in entries:
            if e[1] == 0x4000:
                print("        {}/".format(e[0]))
            else:
                print("{:7d} {}".format(os.stat(path.rstrip("/") + "/" + e[0])[6], e[0]))
        print("{} in {}".format(len(entries), path))

    def status(self):
        s = self.s
        gc.collect()
        st = os.statvfs("/")
        by = {}
        for d in s.hid.devices.values():
            for k in d.kinds:
                by[k] = d.name
        t = s.localtime()
        print("Mini OS on {}, MicroPython {}".format(os.uname().machine.split()[-1], os.uname().release))
        print("Keyboard: {}   Mouse: {}".format(by.get("keyboard", "none"), by.get("mouse", "none")))
        print("Wi-Fi: {}".format(s.ip or ("joining" if s.joining else "not connected")))
        print("Time: {}".format("{:04d}-{:02d}-{:02d} {:02d}:{:02d}".format(*t[:5]) if t else "not set (join Wi-Fi, or: date 2027-01-31 18:30)"))
        try:  # the memory outside Python's heap, where Bluetooth and Wi-Fi get theirs (pairing needs some)
            import esp32
            radios = " (radios: {} KB)".format(sum(r[1] for r in esp32.idf_heap_info(esp32.HEAP_DATA)) // 1024)
        except Exception:
            radios = ""
        print("Memory: {} KB free{}   Flash: {} KB free".format(gc.mem_free() // 1024, radios, st[0] * st[3] // 1024))
        print("App: {}".format(s.app.title if s.app else "home"))

    def devices(self):
        h = self.s.hid
        for d in h.devices.values():
            print("Connected: {} ({})".format(d.name, " and ".join(sorted(d.kinds)) or "setting up"))
        for a, (t, name, kinds) in h.known.items():
            if not any(d.addr == a for d in h.devices.values()):
                print("Paired: {} ({}), reconnects when it wakes".format(name, " and ".join(kinds)))
        near = [(v[1] or ":".join("{:02X}".format(b) for b in a), v[2]) for a, v in h.seen.items() if v[2] is not None and a not in h.known]
        for name, kind in near:
            print("Nearby, in pairing mode: {} ({})".format(name, kind or "keyboard or mouse"))
        if not (h.devices or h.known or near):
            print("None yet. Put a Bluetooth keyboard or mouse in pairing mode: it connects by itself.")
