# WebREPL: the board's Python prompt over Wi-Fi, and nothing else. ESP Workbench connects to it
# (Wi-Fi… in MicroPython or the Console), so Sync, Run and the Console work without a cable.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# It starts WebREPL and returns; WebREPL answers in the background until a restart.
# To have it at every start, Make it main.py.
import time
import network
import webrepl

WIFI_SSID = ""  # your network; empty: the board makes its own
WIFI_PASSWORD = ""
AP_PASSWORD = "workbench"  # for the board's own network: 8 characters or more
REPL_PASSWORD = "micropy"  # WebREPL's password: 4 to 9 characters
REPL_PORT = 8266

if WIFI_SSID:
    wlan = network.WLAN(network.STA_IF)
    wlan.active(True)
    if not wlan.isconnected():
        print("Joining", WIFI_SSID, "...")
        wlan.connect(WIFI_SSID, WIFI_PASSWORD)
        for _ in range(40):
            if wlan.isconnected():
                break
            time.sleep_ms(500)
    if not wlan.isconnected():
        raise OSError("Couldn't join {}: check its name and password".format(WIFI_SSID))
else:
    wlan = network.WLAN(network.AP_IF)
    wlan.active(True)
    mac = wlan.config("mac")
    name = "ESP-Workbench-{:02X}{:02X}".format(mac[-2], mac[-1])
    wlan.config(essid=name, password=AP_PASSWORD, authmode=3)  # 3: WPA2
    print("Made a Wi-Fi network: {}, password {}".format(name, AP_PASSWORD))

webrepl.start(port=REPL_PORT, password=REPL_PASSWORD)
print("WebREPL is on {}, port {}, password {}".format(wlan.ifconfig()[0], REPL_PORT, REPL_PASSWORD))
