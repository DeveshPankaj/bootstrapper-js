"""Runs ESP Workbench's Network check example (examples/netcheck.py: nslookup, ping, curl for a MicroPython
board's prompt) under CPython on this computer, against the real network. MicroPython's names are patched in: time.ticks_* and sleep_ms,
read/write on sockets, one IPv4 answer from getaddrinfo, a client TLS context that doesn't verify (as on
the board), and ICMP through an unprivileged datagram socket (macOS allows it; a raw one needs root).
A fake `network` module reports this computer's address and router as the board's station.

Usage: python3 -I testing/scripts/check-upy-netcheck.py   (needs network access; about 20 s)
"""
import contextlib
import importlib.util
import io
import os
import re
import socket
import ssl
import subprocess
import sys
import time
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True  # no __pycache__ in the shipped examples folder

# --- MicroPython's names on CPython ---------------------------------------------------------------
time.ticks_us = lambda: int(time.monotonic() * 1_000_000)
time.ticks_ms = lambda: int(time.monotonic() * 1000)
time.ticks_diff = lambda a, b: a - b
time.sleep_ms = lambda ms: time.sleep(ms / 1000)
socket.socket.write = lambda self, b: self.sendall(b)
socket.socket.read = lambda self, n: self.recv(n)
_getaddrinfo = socket.getaddrinfo
socket.getaddrinfo = lambda host, port: _getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)[:1]
socket.SOCK_RAW = socket.SOCK_DGRAM


def _client_context(protocol):
    ctx = ssl.SSLContext(protocol)
    ctx.check_hostname = False  # MicroPython's client context checks nothing unless asked
    return ctx


# netcheck imports ssl when it needs TLS: it gets this, and CPython's ssl keeps its own names
sys.modules["ssl"] = types.SimpleNamespace(
    SSLContext=_client_context, PROTOCOL_TLS_CLIENT=ssl.PROTOCOL_TLS_CLIENT, CERT_NONE=ssl.CERT_NONE)


def _router():
    out = subprocess.run(["route", "-n", "get", "default"], capture_output=True, text=True).stdout
    m = re.search(r"gateway:\s*(\S+)", out)
    return m.group(1) if m else None


def _local_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))
        return s.getsockname()[0]
    finally:
        s.close()


ROUTER = _router()


class _WLAN:
    def __init__(self, which):
        self.which = which

    def isconnected(self):
        return self.which == "sta" and ROUTER is not None

    def active(self):
        return self.which == "sta"

    def ifconfig(self):
        return (_local_ip(), "255.255.255.0", ROUTER, ROUTER)

    def status(self, what):
        return -55


sys.modules["network"] = types.SimpleNamespace(STA_IF="sta", AP_IF="ap", WLAN=_WLAN)
EXAMPLE = os.path.join(HERE, "../../docs/public/mount/opt/apps/esp-workbench/examples/netcheck.py")
_spec = importlib.util.spec_from_file_location("netcheck", EXAMPLE)  # as `import netcheck`: check() doesn't run
netcheck = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(netcheck)

# --- checks -----------------------------------------------------------------------------------------
failed = 0


def run(fn, *a, **k):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        result = fn(*a, **k)
    text = out.getvalue()
    print("    " + text.rstrip().replace("\n", "\n    "))
    return result, text


def ok(cond, what):
    global failed
    print(("PASS " if cond else "FAIL ") + what)
    if not cond:
        failed += 1


ok(netcheck._checksum(bytes.fromhex("0001f203f4f5f6f7")) == 0x220D, "checksum: RFC 1071's example")
ok(netcheck._checksum(b"\x08\x00\x00\x00\x12\x34\x00\x01abc") == netcheck._checksum(b"\x08\x00\x00\x00\x12\x34\x00\x01abc\0"),
   "checksum: an odd length is padded with a zero byte")

r, t = run(netcheck.wifi)
ok(r == ROUTER and "router " + str(ROUTER) in t and "signal -55 dBm" in t, "wifi(): address, router, DNS and signal")

r, t = run(netcheck.nslookup, "example.com")
ok(bool(r) and re.fullmatch(r"\d+\.\d+\.\d+\.\d+", r) is not None and "nslookup example.com: " in t, "nslookup: an address and the time")
r, t = run(netcheck.nslookup, "nothing.invalid")
ok(r is None and "no address" in t, "nslookup: a name that doesn't exist gives None, said so")

r, t = run(netcheck.ping, ROUTER, 2)
ok(isinstance(r, float) and "icmp_seq=1 ttl=" in t and "2 sent, 2 answered, 0% lost" in t, "ping the router: two answers with TTL and time")
r, t = run(netcheck.ping, "8.8.8.8", 2)
ok(isinstance(r, float) and "min/avg/max" in t, "ping 8.8.8.8: answers, min/avg/max")
r, t = run(netcheck.ping, "192.0.2.1", 1, 500)
ok(r is None and "no reply in 500 ms" in t and "1 sent, 0 answered, 100% lost" in t, "ping an address nobody answers: no reply, 100% lost")

raw = socket.SOCK_RAW
del socket.SOCK_RAW
r, t = run(netcheck.ping, "example.com", 2)
socket.SOCK_RAW = raw
ok(isinstance(r, float) and "no ICMP on this board" in t and "connected to " in t, "ping without raw sockets: times TCP connections instead")

r, t = run(netcheck.tcping, "example.com", 443, 2)
ok(isinstance(r, float) and "port 443: time=" in t, "tcping: two connections timed")

r, t = run(netcheck.curl, "http://example.com")
ok(r == 200 and "-> HTTP/1." in t and "<!doctype html" in t.lower() and "</html>" in t.lower() and " ..." not in t,
   "curl http: 200 and the whole page")
ok(t.rstrip().split("\n")[-1].startswith("ms from the start: dns ") and "first byte " in t, "curl: the timings come after the page")
r, t = run(netcheck.curl, "http://example.com", show=40)
ok(r == 200 and "</html>" not in t.lower() and re.search(r"\n.{1,40} \.\.\.\n", t) is not None, "curl show=40: the first 40 bytes, then ...")
r, t = run(netcheck.curl, "https://example.com/", headers=True, show=0)
ok(r == 200 and "tls " in t and "content-type:" in t.lower() and "<html" not in t.lower(), "curl https: 200 through TLS, headers shown, body not")
r, t = run(netcheck.curl, "http://github.com")
ok(r == 301 and "Location: https://github.com/" in t, "curl: a redirect shows where it points")
r, t = run(netcheck.curl, "http://127.0.0.1:9/")
ok(r is None and "connect failed" in t, "curl: a closed port says which step failed")
r, t = run(netcheck.curl, "http://nothing.invalid/")
ok(r is None and "DNS failed" in t, "curl: a name that doesn't exist fails at DNS")

r, t = run(netcheck.check)
ok("FAILED" not in t and t.count(" ok\n") == 6, "check(): every step, one line each, all ok")

print("\n%s" % ("all passed" if not failed else "%d failed" % failed))
sys.exit(1 if failed else 0)
