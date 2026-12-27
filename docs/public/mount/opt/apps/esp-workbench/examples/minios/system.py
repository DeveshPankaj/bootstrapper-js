# Mini OS › the system: the home screen, input, apps, Wi-Fi and the clock, the screen and the loop.
# minios.start() loads it once Wi-Fi is on (see __init__.py).
import gc
import os
import sys
import time
import json
from . import ui, APPS, VERSION

CONFIG = "/minios/config.json"
DEFAULTS = {"wifi": None, "tz": 0, "contrast": 207, "saver": 5, "only": "", "font": "small"}
BAR = 10  # the home screen's status bar; apps have the whole screen
PER_ROW = 3


class Launcher(ui.App):
    """The home screen: the status bar, and the apps as icons, three to a row."""

    def __init__(self, s):
        super().__init__(s)
        self.sel, self.rows = 0, 2 if s.H >= 64 else 1

    @property
    def title(self):
        return "Mini OS" if self.rows > 1 else APPS[self.sel][1]

    def cell(self, i):
        j = i % (PER_ROW * self.rows)
        return 13 + 43 * (j % PER_ROW), BAR + 3 + 22 * (j // PER_ROW)

    def event(self, e):
        n, k, sel = len(APPS), ui.key_of(e), self.sel
        moves = {"LEFT": -1, "RIGHT": 1, "UP": -PER_ROW, "DOWN": PER_ROW}
        if k in moves:
            self.sel = (self.sel + moves[k]) % n
        elif k in ("\n", " "):
            self.s.open_app(APPS[self.sel][0])
        elif k and len(k) == 1 and k.isalpha():  # a letter: the next app starting with it
            for j in range(1, n + 1):
                if APPS[(self.sel + j) % n][1][0].lower() == k.lower():
                    self.sel = (self.sel + j) % n
                    break
        elif e[0] in ("move", "click"):
            x, y = e[-2:] if e[0] == "click" else e[1:3]
            per = PER_ROW * self.rows
            page = self.sel // per
            for i in range(page * per, min(n, (page + 1) * per)):
                cx, cy = self.cell(i)
                if cx - 6 <= x < cx + 22 and cy - 2 <= y < cy + 20:
                    self.sel = i
                    if e[0] == "click" and e[1] == "left":
                        self.s.open_app(APPS[i][0])
        self.dirty = self.dirty or self.sel != sel

    def draw(self, o):
        per = PER_ROW * self.rows
        page = self.sel // per
        for i in range(page * per, min(len(APPS), (page + 1) * per)):
            x, y = self.cell(i)
            if i == self.sel:
                o.fill_rect(x - 4, y - 2, 24, 20, 1)
            ui.icon(o, APPS[i][0], x, y, 0 if i == self.sel else 1)
        if self.rows > 1:
            ui.center(o, APPS[self.sel][1], self.s.H - 8, big=True)


class System:
    def __init__(self, sda, scl, driver, height, flip):
        from . import oled as screen
        screen.SDA_PIN, screen.SCL_PIN, screen.DRIVER, screen.HEIGHT, screen.FLIP = sda, scl, driver, height, flip
        self.o = screen.open_oled()
        self.W, self.H, self.TOP = 128, height, 0  # apps draw from TOP: the whole screen is theirs
        self.config = dict(DEFAULTS)
        try:
            with open(CONFIG) as f:
                self.config.update(json.load(f))
        except (OSError, ValueError):
            pass
        ui.set_font(self.config["font"])
        self.o.contrast(self.config["contrast"])
        self.events, self.pointer, self.buttons = [], [64, height // 2], 0
        self.app, self.quit, self.dirty, self.drawn = None, False, True, 0
        self.note, self.note_until, self.bar_was = "", 0, None
        self.last_input, self.asleep = time.ticks_ms(), False
        self.wlan, self.ip, self.rssi, self.joining, self.wifi_checked, self.synced = None, None, 0, None, 0, False
        self.boot_screen()
        self.launcher = Launcher(self)
        from .hid import HidHost
        self.hid = HidHost(self.key, self.mouse, self.status, self.config["only"], on_passkey=self.passkey)
        from .shell import Shell
        self.shell = Shell(self)
        if self.config["wifi"]:
            self.wifi_join(*self.config["wifi"], save=False)

    def boot_screen(self):
        o = self.o
        o.fill(0)
        y = self.H // 2 - 12
        o.rect(16, y - 4, 96, 28, 1)
        ui.center(o, "Mini OS", y + 2, big=True)
        ui.center(o, VERSION, y + 12, big=True)
        o.show()

    # ── input: keyboards and mice (Bluetooth), the USB terminal's type mode ──
    def post(self, e):
        self.last_input = time.ticks_ms()
        if self.asleep:  # the first key or move only wakes the screen
            self.asleep, self.dirty = False, True
            self.o.cmd(0xAF)
            return
        if e[0] == "move" and self.events and self.events[-1][0] == "move":
            self.events[-1] = e  # moves add up to the last one
        elif len(self.events) < 64:
            self.events.append(e)

    def key(self, k, mods=0):
        self.post(("key", k, mods))

    def mouse(self, b, dx, dy, wheel):
        p = self.pointer
        p[0], p[1] = ui.clamp(p[0] + dx, 0, self.W - 1), ui.clamp(p[1] + dy, 0, self.H - 1)
        if dx or dy:
            self.post(("move", p[0], p[1], b))
            self.dirty = True
        for bit, name in ((1, "left"), (2, "right"), (4, "middle")):
            if b & bit and not self.buttons & bit:
                self.post(("click", name, p[0], p[1]))
            elif self.buttons & bit and not b & bit:
                self.post(("release", name, p[0], p[1]))
        self.buttons = b
        if wheel:
            self.post(("wheel", wheel))

    def passkey(self, name, code):
        """Pairing: the code to type on the keyboard. Drawn at once, as pairing holds up the loop."""
        o, W, H = self.o, self.W, self.H
        if self.asleep:
            self.asleep = False
            o.cmd(0xAF)
        o.fill(0)
        if H >= 64:
            ui.center(o, "Type on keyboard", 4, big=True)
            ui.big(o, code, (W - 96) // 2, 22)
            ui.center(o, "then Enter", 48, big=True)
        else:
            ui.big(o, code, (W - 96) // 2, 0)
            ui.center(o, "then Enter", 22, big=True)
        o.show()
        self.dirty = True

    def status(self, text):
        """A message: on the USB terminal, and on the screen for a few seconds."""
        self.shell.say(text) if hasattr(self, "shell") else print(text)
        self.show_note(text)

    def show_note(self, text, ms=0):
        """A message on the screen only (an app's keys, say), over the first lines, for ms (by
        default long enough to read it: 2 s and 60 ms a character, at most 8 s). "" clears it."""
        ms = ms or (min(8000, 2000 + 60 * len(text)) if text else 0)
        self.note, self.note_until, self.dirty = text, time.ticks_add(time.ticks_ms(), ms), True

    def set_font(self, name):
        ui.set_font(name)
        self.config["font"] = "big" if ui.BIG else "small"
        self.save_config()
        self.dirty = True
        if self.app:
            self.app.dirty = True

    # ── apps ──
    def open_app(self, key, *args):
        self.close_app()
        gc.collect()
        try:
            m = __import__("minios.app_" + key, None, None, ("App",))
            self.app = m.App(self, *args)
            self.app.key = key
        except Exception as e:
            sys.print_exception(e)
            self.app = None
            self.unload(key)
            self.status("{} didn't open: {}".format(key, e))
        self.dirty = True

    def close_app(self):
        app, self.app = self.app, None
        if app:
            try:
                app.close()
            except Exception as e:
                sys.print_exception(e)
            self.unload(app.key)
            gc.collect()
        self.dirty = True

    def unload(self, key):
        sys.modules.pop("minios.app_" + key, None)
        try:
            delattr(sys.modules["minios"], "app_" + key)
        except (AttributeError, KeyError, TypeError):
            pass

    def guard(self, f, *a):
        try:
            return f(*a)
        except Exception as e:
            sys.print_exception(e)
            if not self.app:
                raise
            title = self.app.title
            self.close_app()
            self.status("{} stopped: {}".format(title, e))

    def save_config(self):
        try:
            with open(CONFIG, "w") as f:
                json.dump(self.config, f)
        except OSError as e:
            self.status("Couldn't save the settings: {}".format(e))

    def forget_devices(self):
        h = self.hid
        for c in list(h.devices):
            h.ble.gap_disconnect(c)
        h.secrets.clear()
        h.known.clear()
        h._save()
        self.status("Forgot the keyboards and mice")

    # ── Wi-Fi and the clock ──
    def wifi_iface(self):
        if not self.wlan:
            import network
            self.wlan = network.WLAN(network.STA_IF)
        if not self.wlan.active():  # start() turned it on; off, it may not come back (see wifi_off)
            self.wlan.active(True)
        return self.wlan

    def wifi_join(self, ssid, password, save=True):
        w = self.wifi_iface()
        try:
            w.disconnect()
        except OSError:
            pass
        self.ip = None
        w.connect(ssid, password)
        self.joining = (ssid, password, save, time.ticks_ms())
        self.status("Joining {}".format(ssid))

    def wifi_off(self):
        """Leaves the network and forgets it. Wi-Fi itself stays on: turned off, its memory goes to the
        Python heap, which grows into it, and turning it on again fails (WiFi Out of Memory)."""
        if self.wlan:
            try:
                self.wlan.disconnect()
            except OSError:
                pass
        self.ip, self.joining = None, None
        if self.config["wifi"]:
            self.config["wifi"] = None
            self.save_config()
        self.status("Left the network")

    def wifi_poll(self, now):
        if not self.wlan or time.ticks_diff(now, self.wifi_checked) < 1000:
            return
        self.wifi_checked = now
        up = self.wlan.active() and self.wlan.isconnected()
        if up and not self.ip:
            self.ip = self.wlan.ifconfig()[0]
            if self.joining:
                ssid, password, save, _ = self.joining
                if save and self.config["wifi"] != [ssid, password]:
                    self.config["wifi"] = [ssid, password]
                    self.save_config()
            self.joining = None
            self.status("Wi-Fi: {}".format(self.ip))
            if not self.synced:
                self.sync_time()
        elif not up and self.ip:
            self.ip = None
            self.status("Wi-Fi lost")
        elif self.joining and time.ticks_diff(now, self.joining[3]) > 20000:
            self.status("Couldn't join {}".format(self.joining[0]))
            self.joining = None
        if up:
            try:
                self.rssi = self.wlan.status("rssi")
            except (OSError, ValueError):
                pass

    def sync_time(self):
        try:
            import ntptime
            ntptime.settime()
            self.synced = True
            self.status("Clock set from the internet")
        except Exception as e:
            self.status("Clock: no time from the internet ({})".format(e))

    def localtime(self):
        """(year, month, day, hour, minute, second, weekday, yearday) in the time zone, or None if the clock isn't set."""
        t = time.localtime(time.time() + 60 * self.config["tz"])
        return t if self.synced or t[0] >= 2025 else None

    # ── the screen ──
    def draw_bar(self, app, now):
        o, W = self.o, self.W
        o.fill_rect(0, 0, W, BAR, 1)
        x = W
        kinds = self.hid.kinds()
        for letter, kind in (("M", "mouse"), ("K", "keyboard")):
            if kind in kinds:
                x -= 8
                o.text(letter, x, 1, 0)
        if self.ip:
            x -= 9
            ui.bars(o, x + 1, 1, 4 if self.rssi > -60 else 3 if self.rssi > -70 else 2 if self.rssi > -80 else 1)
        t = self.localtime()
        if t:
            x -= 42
            o.text("{:02d}:{:02d}".format(t[3], t[4]), x, 1, 0)
        o.text(app.title[: max(0, (x - 2) // 8)], 1, 1, 0)

    def draw(self, app, now):
        o = self.o
        o.fill(0)
        self.guard(app.draw, o)
        if not self.app:  # it may have stopped while drawing
            self.draw_bar(self.launcher, now)
        if time.ticks_diff(self.note_until, now) > 0:  # a message, over the first lines (the bar too), whole
            lines = ui.wrap(self.note, ui.cols() - 1)[: 4 if self.H >= 64 else 3]
            o.fill_rect(0, 0, self.W, ui.ROW * len(lines) + 1, 1)
            for i, line in enumerate(lines):
                ui.text(o, line, 1, 1 + ui.ROW * i, 0)
        if "mouse" in self.hid.kinds():
            ui.pointer(o, *self.pointer)
        o.show()
        app.dirty = self.dirty = False
        self.drawn = now

    def sleep_screen(self):
        self.asleep = True
        self.o.off()

    def run(self):
        print("Mini OS {} on {}. Type help for the commands.".format(VERSION, os.uname().machine.split()[-1]))
        self.shell.prompt()
        if not self.hid.known:
            self.status("Pair a keyboard: put it in pairing mode")
        try:
            while not self.quit:
                self.hid.poll()
                self.shell.poll()
                now = time.ticks_ms()
                self.wifi_poll(now)
                app = self.app or self.launcher
                while self.events:
                    self.guard(app.event, self.events.pop(0))
                    if self.app is not None and self.app.done:
                        self.close_app()
                    if (self.app or self.launcher) is not app:  # opened or closed: the rest is for the next one
                        self.events.clear()
                        break
                app = self.app or self.launcher
                self.guard(app.tick, now)
                if self.app is not None and self.app.done:
                    self.close_app()
                    app = self.launcher
                t = self.localtime()
                bar = (t and t[4], self.ip, self.rssi > -60, len(self.hid.devices), self.hid.busy, self.note and time.ticks_diff(self.note_until, now) > 0)
                if bar != self.bar_was:
                    self.bar_was, self.dirty = bar, True
                saver = self.config["saver"]
                if not self.asleep and saver and time.ticks_diff(now, self.last_input) > saver * 60000:
                    self.sleep_screen()
                if not self.asleep and (app.dirty or self.dirty) and time.ticks_diff(now, self.drawn) >= 40:
                    self.draw(app, now)
                time.sleep_ms(10)
        except KeyboardInterrupt:
            pass
        finally:
            self.hid.close()  # first: a second Ctrl-C may cut the rest short
            self.close_app()
            self.o.fill(0)
            self.o.show()
            self.o.off()
            print("\nMini OS stopped. Screen off, Bluetooth disconnected.")
