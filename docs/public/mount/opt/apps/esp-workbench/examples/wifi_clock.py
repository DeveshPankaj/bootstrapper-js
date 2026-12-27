# Wi-Fi and clock: join your network, set the board's clock from the internet (NTP) and show the time.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# The clock keeps going until the board loses power; Make it main.py to set it at every start.
import time
import network
import ntptime

WIFI_SSID = ""
WIFI_PASSWORD = ""
UTC_OFFSET_MIN = 0  # your time zone in minutes: London 0, Berlin 60, New York -300, Delhi 330, Tokyo 540
NTP_SERVER = "pool.ntp.org"

DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
sta = network.WLAN(network.STA_IF)
if not WIFI_SSID:
    print("Set WIFI_SSID and WIFI_PASSWORD first (in Settings above, or in the file).")
else:
    try:
        sta.active(True)
        if not sta.isconnected():
            print("Joining", WIFI_SSID, "…")
            sta.connect(WIFI_SSID, WIFI_PASSWORD)
            for _ in range(40):
                if sta.isconnected():
                    break
                time.sleep_ms(500)
        if not sta.isconnected():
            print("Couldn't join {}: check its name and password.".format(WIFI_SSID))
        else:
            ip, mask, gateway, dns = sta.ifconfig()
            print("Address {}, router {}, signal {} dBm, channel {}".format(ip, gateway, sta.status("rssi"), sta.config("channel")))
            ntptime.host = NTP_SERVER
            for attempt in range(3):
                try:
                    ntptime.settime()  # sets the clock to UTC
                    break
                except OSError:
                    time.sleep(1)
            else:
                print("No answer from", NTP_SERVER)
            print("Clock set. Stop ends it.")
            while True:
                t = time.localtime(time.time() + UTC_OFFSET_MIN * 60)
                print("{} {:04d}-{:02d}-{:02d} {:02d}:{:02d}:{:02d}".format(DAYS[t[6]], t[0], t[1], t[2], t[3], t[4], t[5]))
                time.sleep_ms(1000 - time.ticks_ms() % 1000)
    except KeyboardInterrupt:
        pass
