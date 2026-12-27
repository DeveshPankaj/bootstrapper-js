# Board report: what this board is and how it's doing. Needs nothing but the board.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
import os
import gc
import time
import machine
import binascii

try:
    import esp
except ImportError:
    esp = None
try:
    import esp32
except ImportError:
    esp32 = None

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
u = os.uname()
RESETS = {
    machine.PWRON_RESET: "power on",
    machine.HARD_RESET: "reset button or USB",
    machine.WDT_RESET: "watchdog",
    machine.DEEPSLEEP_RESET: "woke from deep sleep",
    machine.SOFT_RESET: "soft reset",
}


def row(name, value):
    print("{:<14}{}".format(name, value))


row("MicroPython", u.release)
row("Build", u.version)
row("Chip", CHIP)
row("Board", u.machine)
row("CPU", "{} MHz".format(machine.freq() // 1000000))
if esp:
    row("Flash", "{} KB".format(esp.flash_size() // 1024))
gc.collect()
free, used = gc.mem_free(), gc.mem_alloc()
row("Memory", "{} KB free of {} KB".format(free // 1024, (free + used) // 1024))
st = os.statvfs("/")
row("Files", "{} KB free of {} KB".format(st[0] * st[3] // 1024, st[0] * st[2] // 1024))
row("Unique ID", binascii.hexlify(machine.unique_id()).decode())
try:
    import network

    mac = network.WLAN(network.STA_IF).config("mac")
    row("Wi-Fi MAC", ":".join("{:02x}".format(b) for b in mac))
except Exception as e:
    row("Wi-Fi MAC", "unknown ({})".format(e))
row("Last reset", RESETS.get(machine.reset_cause(), "USB, brownout or another cause"))
row("Up for", "{} s".format(time.ticks_ms() // 1000))
if esp32:
    if hasattr(esp32, "mcu_temperature"):
        row("Chip temp", "{} °C".format(esp32.mcu_temperature()))
    elif hasattr(esp32, "raw_temperature"):
        row("Chip temp", "{:.0f} °C (rough: the classic ESP32's sensor isn't calibrated)".format((esp32.raw_temperature() - 32) / 1.8))
    try:
        part = esp32.Partition(esp32.Partition.RUNNING).info()
        row("Running from", "{} at 0x{:x} ({} KB)".format(part[4], part[2], part[3] // 1024))
    except Exception:
        pass


def tree(path, depth):
    for entry in sorted(os.ilistdir(path)):
        name, kind = entry[0], entry[1]
        full = path.rstrip("/") + "/" + name
        if kind == 0x4000:
            print("  " * depth + name + "/")
            tree(full, depth + 1)
        else:
            print("  " * depth + "{} ({} bytes)".format(name, os.stat(full)[6]))


print()
print("Files on the board:")
tree("/", 1)
