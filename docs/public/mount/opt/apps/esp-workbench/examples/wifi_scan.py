# Wi-Fi scan: the networks around you, strongest first, with channel, security and a signal bar.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# The Devices tab can do this for you as well (Scan with Wi-Fi on), and names the routers' makers.
import time
import network

EVERY_S = 10  # 0 scans once
SECURITY = ["open", "WEP", "WPA", "WPA2", "WPA/WPA2", "WPA2-Enterprise", "WPA3", "WPA2/WPA3", "WAPI", "OWE"]

wlan = network.WLAN(network.STA_IF)
was_active = wlan.active()
wlan.active(True)


def name(ssid):
    try:
        return ssid.decode() or "(hidden)"
    except UnicodeError:
        return repr(ssid)


def bar(rssi):
    n = max(0, min(5, (rssi + 100) // 10))
    return "▮" * n + "▯" * (5 - n)


try:
    while True:
        nets = sorted(wlan.scan(), key=lambda n: -n[3])
        print()
        print("{} networks".format(len(nets)))
        print("{:<28} {:<17} {:>3} {:>5}  {:<6} {}".format("Name", "Address", "Ch", "dBm", "Signal", "Security"))
        for ssid, bssid, ch, rssi, sec, hidden in nets:
            mac = ":".join("{:02x}".format(b) for b in bssid)
            sec_name = SECURITY[sec] if sec < len(SECURITY) else str(sec)
            print("{:<28} {} {:>3} {:>5}  {} {}".format(name(ssid)[:28], mac, ch, rssi, bar(rssi), sec_name))
        if not EVERY_S:
            break
        time.sleep(EVERY_S)
except KeyboardInterrupt:
    pass
finally:
    wlan.active(was_active)
