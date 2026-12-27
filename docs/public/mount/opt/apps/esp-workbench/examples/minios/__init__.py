# Mini OS: a small desktop on an OLED, used with a Bluetooth keyboard and mouse, set up over USB.
# ESP Workbench › MicroPython › Examples › Mini OS. start() runs it (mini_os.py, or main.py).
# The parts: system (the home screen, the loop), oled (the screen), hid (Bluetooth keyboards and
# mice), shell (the USB terminal), ui (text, menus, icons) and an app_<name>.py per app, loaded
# when opened and let go when closed.

VERSION = "1.1"
APPS = (("python", "Python"), ("notes", "Notes"), ("files", "Files"),
        ("clock", "Clock"), ("wifi", "Wi-Fi"), ("system", "System"))


def start(sda=8, scl=9, driver="SSD1306", height=64, flip=False):
    # Both radios first, before the rest is loaded. Their memory comes from what the Python heap
    # hasn't taken, and on the ESP32 (MicroPython 1.29) the heap grows as code loads: compiling
    # hid.py once took it from 64 to 160 KB, the largest free block with it, and whichever radio
    # started after that failed ("WiFi Out of Memory", or Bluetooth's EIO). Both stay on: Wi-Fi
    # unconnected until a network is joined.
    try:
        import network
        network.WLAN(network.STA_IF).active(True)
    except Exception as e:
        print("Wi-Fi didn't start: {}".format(e))
    try:
        import bluetooth
        ble = bluetooth.BLE()
        if not ble.active():  # on, active(True) would restart it (see hid.py)
            ble.active(True)
    except Exception as e:
        print("Bluetooth didn't start: {}".format(e))
    # Then memory kept for the radios while the code compiles. The heap grows by doubling, or else
    # by the largest free block, whole. Measured on a C3: 47 KB free with both radios on, and
    # compiling hid.py took all but 6 KB of it, too little for pairing a keyboard (its key
    # exchange fails at once, before any code is shown). A parked thread's stack comes from that
    # memory, so it holds RESERVE bytes while the modules compile (the biggest first), and lets go
    # before anything opens the screen or Bluetooth: 21 KB stays free. Held longer, I2C found no
    # screen; 24 KB left 0.4 KB while compiling. Short of memory with it held, it goes at once.
    hold = _reserve()
    try:
        _compile()
    except MemoryError:
        _let_go(hold)
        hold = None
        _compile()
    _let_go(hold)
    from .system import System
    s = System(sda, scl, driver, height, flip)
    s.run()


def _compile():
    import gc
    from . import hid  # the biggest first, while the heap holds the least: compiling it needs the most
    gc.collect()
    from . import system, shell, oled
    gc.collect()


RESERVE = 16 * 1024


def _reserve():
    try:
        import _thread
        lock = _thread.allocate_lock()
        lock.acquire()
        _thread.stack_size(RESERVE)
        try:
            _thread.start_new_thread(lock.acquire, ())  # waits there, its stack held
        finally:
            _thread.stack_size(0)
        return lock
    except Exception:  # no threads, or no room for one: no reserve
        return None


def _let_go(lock):
    if lock:
        import time
        lock.release()
        time.sleep_ms(50)  # the thread ends, and FreeRTOS frees its stack
