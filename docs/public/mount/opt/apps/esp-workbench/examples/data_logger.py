# Data logger: writes the chip temperature and free memory to a CSV file on the board, a row every
# few seconds. Download log.csv from Board files afterwards and open it in Spreadsheet.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# When the file passes MAX_KB it becomes log.old.csv and a new one starts, so the board never fills.
import os
import gc
import time
import esp32

LOG = "/log.csv"
EVERY_S = 10
MAX_KB = 64


def temperature():
    if hasattr(esp32, "mcu_temperature"):
        return esp32.mcu_temperature()
    return round((esp32.raw_temperature() - 32) / 1.8, 1)


def size(path):
    try:
        return os.stat(path)[6]
    except OSError:
        return -1


def when():
    t = time.localtime()
    if t[0] >= 2024:  # the clock was set (see "Wi-Fi and clock")
        return "{:04d}-{:02d}-{:02d} {:02d}:{:02d}:{:02d}".format(*t[:6])
    return "{}".format(time.ticks_ms() // 1000)


print("Logging to {} every {} s. Stop ends it.".format(LOG, EVERY_S))
rows = 0
try:
    while True:
        if size(LOG) > MAX_KB * 1024:
            old = LOG[:-4] + ".old.csv" if LOG.endswith(".csv") else LOG + ".old"
            if size(old) >= 0:
                os.remove(old)
            os.rename(LOG, old)
            print("started a new file; the last one is", old)
        new = size(LOG) < 0
        gc.collect()
        row = "{},{},{}\n".format(when(), temperature(), gc.mem_free())
        with open(LOG, "a") as f:
            if new:
                f.write("time,chip_c,free_bytes\n")
            f.write(row)
        rows += 1
        print(rows, row.strip())
        time.sleep(EVERY_S)
except KeyboardInterrupt:
    print("wrote {} rows; {} is {} bytes".format(rows, LOG, size(LOG)))
