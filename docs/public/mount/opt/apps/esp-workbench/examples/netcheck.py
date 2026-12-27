# Network check: is the board on the internet? Wi-Fi, router, DNS, ping, HTTP and HTTPS in turn.
# Then nslookup, ping and curl at the board's prompt, as on a computer.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# After Run the functions stay at the board's prompt (Console or WebREPL) until a reset:
#   curl("https://example.com")  # the status line, the whole page, then the timings
#   curl(url, headers=True)      # the headers too, like curl -i; show=300: the first 300 bytes only
#   ping("8.8.8.8")              # ICMP echo: ping(host, count=4, timeout=2000)
#   tcping("example.com", 443)   # time to open a TCP connection, where pings are dropped
#   nslookup("example.com"), wifi(), check()
# In a project it's a module too: from netcheck import *
import gc
import socket
import struct
import time
import network

WIFI_SSID = ""  # empty: the connection the board already has
WIFI_PASSWORD = ""
HOST = "example.com"  # looked up, then fetched over HTTP and HTTPS
PING_HOST = "8.8.8.8"  # an address on the internet that answers pings


def _ms(t0):
    return time.ticks_diff(time.ticks_us(), t0) / 1000


def _addr(host, port):
    return socket.getaddrinfo(host, port)[0][-1]


def _summary(times, tries):
    if not tries:  # it said why
        return None
    print("%d sent, %d answered, %d%% lost" % (tries, len(times), 100 * (tries - len(times)) // max(tries, 1)))
    if times:
        avg = sum(times) / len(times)
        print("min/avg/max = %.1f/%.1f/%.1f ms" % (min(times), avg, max(times)))
        return avg
    return None


def join(ssid, password):
    """Join a Wi-Fi network (if the board isn't on one yet)."""
    sta = network.WLAN(network.STA_IF)
    sta.active(True)
    if not sta.isconnected():
        print("Joining", ssid, "...")
        sta.connect(ssid, password)
        for _ in range(40):
            if sta.isconnected():
                break
            time.sleep_ms(500)
    if not sta.isconnected():
        print("Couldn't join %s: check its name and password" % ssid)


def wifi():
    """Print how the board is connected; return the router's address (None when not on a network)."""
    sta = network.WLAN(network.STA_IF)
    if not sta.isconnected():
        ap = network.WLAN(network.AP_IF)
        if ap.active():
            print("Wi-Fi: not joined to a network; the board's own is up at", ap.ifconfig()[0], "(no internet there)")
        else:
            print("Wi-Fi: not connected")
        return None
    ip, mask, router, dns = sta.ifconfig()
    try:
        signal = ", signal %d dBm" % sta.status("rssi")
    except Exception:
        signal = ""
    print("Wi-Fi: address %s, mask %s, router %s, DNS %s%s" % (ip, mask, router, dns, signal))
    return router


def nslookup(host):
    """Resolve host; print and return its address (None when DNS gives none)."""
    t0 = time.ticks_us()
    try:
        info = socket.getaddrinfo(host, 80)
    except OSError as e:
        print("nslookup %s: no address (%s)" % (host, e))
        return None
    ips = []
    for entry in info:
        if entry[-1][0] not in ips:
            ips.append(entry[-1][0])
    print("nslookup %s: %s (%.0f ms)" % (host, ", ".join(ips), _ms(t0)))
    return ips[0] if ips else None


def _checksum(b):
    if len(b) % 2:
        b += b"\0"
    s = 0
    for i in range(0, len(b), 2):
        s += (b[i] << 8) | b[i + 1]
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return ~s & 0xFFFF


def ping(host, count=4, timeout=2000, size=32):
    """ICMP echo, like ping -c count. Returns the average time in ms, None when nothing answered."""
    try:
        ip = _addr(host, 1)[0]
    except OSError as e:
        print("ping %s: no address (%s)" % (host, e))
        return None
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_RAW, 1)  # 1: ICMP
    except (AttributeError, OSError) as e:
        print("ping: no ICMP on this board (%s); timing TCP connections to port 80 instead" % e)
        return tcping(host, 80, count, timeout)
    ident = time.ticks_us() & 0xFFFF
    payload = struct.pack("!H", ident) + (b"netcheck" * (size // 8 + 1))[: size - 2]
    times = []
    sent = 0
    print("PING %s (%s): %d data bytes" % (host, ip, size))
    try:
        s.connect((ip, 1))
        for seq in range(1, count + 1):
            pkt = struct.pack("!BBHHH", 8, 0, 0, ident, seq) + payload  # 8: echo request
            pkt = pkt[:2] + struct.pack("!H", _checksum(pkt)) + pkt[4:]
            t0 = time.ticks_us()
            s.send(pkt)
            sent += 1
            while True:
                try:
                    s.settimeout(max(timeout - _ms(t0), 1) / 1000)
                    r = s.recv(64 + size)
                except OSError as e:
                    print("icmp_seq=%d: %s" % (seq, "no reply in %d ms" % timeout if _ms(t0) >= timeout - 10 else e))
                    break
                ttl = ""
                if r and r[0] >> 4 == 4:  # the reply starts with its IP header
                    ttl = " ttl=%d" % r[8]
                    r = r[(r[0] & 15) * 4 :]
                if r[:1] == b"\0" and r[6:8] == pkt[6:8] and r[8:] == payload:  # 0: echo reply, ours
                    times.append(_ms(t0))
                    print("%d bytes from %s: icmp_seq=%d%s time=%.1f ms" % (len(r), ip, seq, ttl, times[-1]))
                    break
                # anything else (another program's ping, our own request): keep listening
            if seq < count:
                time.sleep_ms(max(0, int(1000 - _ms(t0))))
    except OSError as e:
        print("ping %s: %s" % (host, e))
    finally:
        s.close()
    return _summary(times, sent)


def tcping(host, port=80, count=4, timeout=2000):
    """Time opening a TCP connection, for hosts and networks that drop pings. Returns the average ms."""
    try:
        addr = _addr(host, port)
    except OSError as e:
        print("tcping %s: no address (%s)" % (host, e))
        return None
    times = []
    for i in range(count):
        s = socket.socket()
        s.settimeout(timeout / 1000)
        t0 = time.ticks_us()
        try:
            s.connect(addr)
            times.append(_ms(t0))
            print("connected to %s port %d: time=%.1f ms" % (addr[0], port, times[-1]))
        except OSError as e:
            print("%s port %d: %s" % (addr[0], port, e))
        finally:
            s.close()
        if i < count - 1:
            time.sleep_ms(max(0, int(1000 - _ms(t0))))
    return _summary(times, count)


def _text(b):
    try:
        return b.decode()
    except UnicodeError:
        return repr(b)


def _partial(b):
    # How many bytes at the end of b begin a UTF-8 character that the next piece finishes.
    for k in range(1, min(len(b), 3) + 1):
        c = b[-k]
        if c < 0x80:
            return 0
        if c >= 0xC0:
            return k if k < (2 if c < 0xE0 else 3 if c < 0xF0 else 4) else 0
    return 0


def _status(url, head, headers):
    lines = _text(head).split("\r\n")
    try:
        code = int(lines[0].split()[1])
    except (IndexError, ValueError):
        code = 0
    print("%s -> %s" % (url, lines[0] or "(empty answer)"))
    for line in lines[1:]:
        if headers or (300 <= code < 400 and line.lower().startswith("location:")):
            print(line)
    if headers:
        print()
    return code


def curl(url, headers=False, show=None, timeout=10000):
    """GET url (http or https) and print what comes back: the status line, the body as it arrives
    (show=N: its first N bytes, show=0: none), then the timings. headers=True adds the headers.
    Returns the status code, None when no answer came."""
    scheme, rest = url.split("://", 1) if "://" in url else ("http", url)
    hostport, path = (rest.split("/", 1) + [""])[:2]
    host, port = (hostport.split(":", 1) + [""])[:2]
    tls = scheme == "https"
    port = int(port) if port else 443 if tls else 80
    t0 = time.ticks_us()
    marks = []
    step = "DNS"
    s = None
    head = b""  # the status line and headers, until the blank line
    code = None
    left = -1 if show is None else show  # body bytes still to print; -1: all of it
    pend = b""  # the start of a character that the next piece finishes
    last = b"\n"
    size = body = 0
    try:
        addr = _addr(host, port)
        marks.append("dns %.0f" % _ms(t0))
        step = "connect"
        s = socket.socket()
        s.settimeout(timeout / 1000)
        s.connect(addr)
        marks.append("connect %.0f" % _ms(t0))
        if tls:
            step = "TLS"
            import ssl

            gc.collect()  # the handshake needs about 40 KB
            try:
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                ctx.verify_mode = ssl.CERT_NONE  # tests the connection, not the server's certificate
                s = ctx.wrap_socket(s, server_hostname=host)
            except AttributeError:  # MicroPython before 1.23
                s = ssl.wrap_socket(s, server_hostname=host)
            marks.append("tls %.0f" % _ms(t0))
        step = "request"
        s.write(("GET /%s HTTP/1.0\r\nHost: %s\r\nUser-Agent: netcheck\r\nConnection: close\r\n\r\n" % (path, host)).encode())
        step = "answer"
        while True:
            chunk = s.read(512)
            if not chunk:
                break
            if not size:
                marks.append("first byte %.0f" % _ms(t0))
            size += len(chunk)
            if code is None:
                head += chunk
                end = head.find(b"\r\n\r\n")
                if end < 0:
                    if len(head) < 16384:
                        continue
                    raise OSError("the headers don't end")
                chunk = head[end + 4 :]
                code = _status(url, head[:end], headers)
            body += len(chunk)
            if left and chunk:
                if left > 0:
                    chunk = chunk[:left]
                    left -= len(chunk)
                pend += chunk
                cut = len(pend) - _partial(pend)
                if cut:
                    print(_text(pend[:cut]), end="")
                    last = pend[cut - 1 : cut]
                pend = pend[cut:]
    except (OSError, MemoryError) as e:
        if last != b"\n":
            print()
        print("curl %s: %s failed after %.0f ms (%s)" % (url, step, _ms(t0), e))
        return None
    finally:
        if s:
            s.close()
    if code is None:
        code = _status(url, head, headers)
    if pend:
        print(_text(pend), end="")
        last = pend[-1:]
    if show is not None and 0 < show < body:
        print(" ...")
    elif last != b"\n":
        print()
    marks.append("total %.0f" % _ms(t0))
    print("ms from the start: %s; %d bytes" % (", ".join(marks), size))
    return code or None


def check(host="example.com", internet="8.8.8.8"):
    """Each step in turn, then which worked: Wi-Fi, router, DNS, internet, HTTP, HTTPS."""
    results = []
    router = wifi()
    results.append(("Wi-Fi", router is not None))
    if router:
        results.append(("router (ping %s)" % router, ping(router, 2) is not None))
    results.append(("DNS (%s)" % host, nslookup(host) is not None))
    results.append(("internet (ping %s)" % internet, ping(internet, 2) is not None))
    results.append(("HTTP", curl("http://" + host, show=0) is not None))
    results.append(("HTTPS", curl("https://" + host, show=0) is not None))
    print()
    for name, ok in results:
        print("%-28s %s" % (name, "ok" if ok else "FAILED"))


if __name__ == "__main__":  # Run, or main.py; not on import
    if WIFI_SSID:
        join(WIFI_SSID, WIFI_PASSWORD)
    check(HOST, PING_HOST)
