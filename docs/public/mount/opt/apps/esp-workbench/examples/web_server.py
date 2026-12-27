# Web server: a page for your phone or computer that shows how the board is doing and switches
# its LED. No router? Leave WIFI_SSID empty and the board makes its own network to join.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
import os
import gc
import json
import time
import socket
import network
import esp32
from machine import Pin

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
WIFI_SSID = ""  # your network; empty: the board makes its own
WIFI_PASSWORD = ""
AP_PASSWORD = "workbench"  # for the board's own network: 8 characters or more
LED_PIN = {"ESP32": 2, "ESP32S2": 15, "ESP32S3": 21, "ESP32C3": 8, "ESP32C6": 15}.get(CHIP, 2)
ACTIVE_LOW = CHIP in ("ESP32S3", "ESP32C3")
PORT = 80

PAGE = """<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1">
<title>CHIP</title><style>body{font:16px system-ui;margin:2em auto;max-width:28em;padding:0 1em;color:#222}
h1{font-size:1.4em}td{padding:.3em 1em .3em 0}button{font:inherit;padding:.6em 1.4em;margin-right:.5em;border-radius:2em;border:1px solid #888;background:#fff}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}button{background:#222;color:#eee}}</style></head>
<body><h1>CHIP on MicroPython</h1><table id=t></table>
<p><button onclick="led(1)">LED on</button><button onclick="led(0)">LED off</button></p>
<script>
const t = document.getElementById('t');
function show(d) {
  t.replaceChildren(...Object.entries(d).map(([k, v]) => {
    const r = document.createElement('tr');
    r.append(Object.assign(document.createElement('td'), { textContent: k }), Object.assign(document.createElement('td'), { textContent: v }));
    return r;
  }));
}
function poll() { fetch('/api').then(r => r.json()).then(show).catch(() => {}); }
function led(on) { fetch('/led?on=' + on).then(poll); }
poll(); setInterval(poll, 2000);
</script></body></html>"""

led = Pin(LED_PIN, Pin.OUT)
led_on = False


def set_led(on):
    global led_on
    led_on = bool(on)
    led.value((not led_on) if ACTIVE_LOW else led_on)


def address(wlan):
    try:
        return wlan.ipconfig("addr4")[0]
    except (AttributeError, ValueError, OSError):
        return wlan.ifconfig()[0]


def status():
    gc.collect()
    d = {
        "Chip": CHIP,
        "Up for": "{} s".format(time.ticks_ms() // 1000),
        "Free memory": "{} KB".format(gc.mem_free() // 1024),
        "LED": "on" if led_on else "off",
    }
    if hasattr(esp32, "mcu_temperature"):
        d["Chip temperature"] = "{} °C".format(esp32.mcu_temperature())
    if sta.isconnected():
        d["Wi-Fi signal"] = "{} dBm".format(sta.status("rssi"))
    return d


def reply(conn, code, kind, body):
    if isinstance(body, str):
        body = body.encode()
    conn.send("HTTP/1.0 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".format(code, kind, len(body)).encode())
    conn.sendall(body)


def handle(conn):
    request = conn.recv(1024)
    first = request.split(b"\r\n", 1)[0].decode()
    parts = first.split(" ")
    if len(parts) < 2:
        return
    path, _, query = parts[1].partition("?")
    if path == "/":
        reply(conn, "200 OK", "text/html; charset=utf-8", PAGE.replace("CHIP", CHIP))
    elif path == "/api":
        reply(conn, "200 OK", "application/json", json.dumps(status()))
    elif path == "/led":
        set_led("on=1" in query)
        print("LED", "on" if led_on else "off")
        reply(conn, "200 OK", "application/json", json.dumps({"led": led_on}))
    else:
        reply(conn, "404 Not Found", "text/plain", "Not found")


sta = network.WLAN(network.STA_IF)
ap = network.WLAN(network.AP_IF)
sta_was, ap_was = sta.active(), ap.active()
server = None
try:
    if WIFI_SSID:
        sta.active(True)
        if not sta.isconnected():
            print("Joining", WIFI_SSID, "…")
            sta.connect(WIFI_SSID, WIFI_PASSWORD)
            for _ in range(40):
                if sta.isconnected():
                    break
                time.sleep_ms(500)
        if not sta.isconnected():
            raise OSError("Couldn't join {}: check its name and password".format(WIFI_SSID))
        ip = address(sta)
        print("Joined {} (signal {} dBm).".format(WIFI_SSID, sta.status("rssi")))
    else:
        ap.active(True)
        mac = ap.config("mac")
        name = "ESP-Workbench-{:02X}{:02X}".format(mac[-2], mac[-1])
        auth = getattr(network, "AUTH_WPA2_PSK", None)
        if auth is None:
            auth = getattr(network.WLAN, "SEC_WPA2", 3)
        ap.config(essid=name, password=AP_PASSWORD, authmode=auth)
        ip = address(ap)
        print("Made a Wi-Fi network: {}, password {}".format(name, AP_PASSWORD))
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(socket.getaddrinfo("0.0.0.0", PORT)[0][-1])
    server.listen(2)
    server.settimeout(0.5)  # so Stop gets through between visitors
    print("Open http://{}{} in a browser on the same network. Stop ends it.".format(ip, "" if PORT == 80 else ":{}".format(PORT)))
    while True:
        try:
            conn, remote = server.accept()
        except OSError:
            continue
        try:
            conn.settimeout(3)
            handle(conn)
        except OSError as e:
            print("visitor {} dropped: {}".format(remote[0], e))
        finally:
            conn.close()
except KeyboardInterrupt:
    pass
finally:
    if server:
        server.close()
    set_led(False)
    ap.active(ap_was)
    sta.active(sta_was)
