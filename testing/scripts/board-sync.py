#!/usr/bin/env python3
"""Puts files from the repo on a MicroPython board over USB, the way ESP Workbench's sync does: only
files whose SHA-256 differs, each written in 2 KB pieces to <path>.wbpart and then renamed over the
old one (a write cut short leaves the old file). Before replacing a file it saves the board's copy in
the backup folder. Checks each file's SHA-256 afterwards. Never sends Ctrl-D; opening the port
doesn't reset the board. It stops whatever runs first (Ctrl-C) and leaves the board at >>>.

    .venv/bin/python testing/scripts/board-sync.py <port> --example mini_os [--backup DIR] [--dry-run]
    .venv/bin/python testing/scripts/board-sync.py <port> minios/hid.py ...   (paths in examples/)
    ... --remove minios/app_paint.py   (a file the example no longer has: backed up, then deleted)

--example takes an example's index.json "files" (its package; never main.py, which holds the user's
settings). The backup folder defaults to testing/esp32-backups/<date>-sync (git-ignored: board files
can hold Wi-Fi passwords).
"""
import base64
import binascii
import hashlib
import json
import os
import struct
import sys
import time

import serial

HERE = os.path.dirname(os.path.abspath(__file__))
EXAMPLES = os.path.join(HERE, "../../docs/public/mount/opt/apps/esp-workbench/examples")

args, files, backup, dry, gone = sys.argv[2:], [], None, False, []
while args:
    a = args.pop(0)
    if a == "--example":
        ex = args.pop(0)
        index = json.load(open(os.path.join(EXAMPLES, "index.json")))
        files += next(e for e in index["examples"] if e["id"] == ex)["files"]
    elif a == "--backup":
        backup = args.pop(0)
    elif a == "--dry-run":
        dry = True
    elif a == "--remove":
        gone.append(args.pop(0).lstrip("/"))
    else:
        files.append(a)
backup = backup or os.path.join(HERE, "../esp32-backups", time.strftime("%Y-%m-%d-%H%M%S") + "-sync")

p = serial.Serial()
p.port, p.baudrate, p.timeout = sys.argv[1], 115200, 0.05
p.open()  # DTR and RTS as the OS sets them


def read_until(marker, timeout, buf=b""):
    end = time.time() + timeout
    while marker not in buf:
        if time.time() > end:
            raise TimeoutError("waited for %r, got %r" % (marker, buf[-300:]))
        buf += p.read(4096)
    return buf


def read_n(n, timeout=3):
    buf, end = b"", time.time() + timeout
    while len(buf) < n and time.time() < end:
        buf += p.read(n - len(buf))
    return buf


def run(code, timeout=20):
    """Runs code in the raw REPL (raw-paste, flow-controlled). Returns its output; raises on an error."""
    data = code.encode()
    p.write(b"\x05A\x01")
    if read_n(2) != b"R\x01":
        raise RuntimeError("no raw-paste mode")
    win = struct.unpack("<H", read_n(2))[0]
    room, i = win, 0
    while i < len(data):
        while room <= 0 or p.in_waiting:
            b = p.read(1)
            if b == b"\x01":
                room += win
            elif b == b"\x04":
                raise RuntimeError("the board ended the paste early")
        n = min(room, len(data) - i)
        p.write(data[i:i + n])
        i, room = i + n, room - n
    p.write(b"\x04")
    buf = read_until(b"\x04", 10)  # the paste acknowledged; a quick reply may follow in the same read
    buf = read_until(b"\x04>", timeout, buf[buf.index(b"\x04") + 1:])
    body = buf[: buf.rindex(b"\x04>")]
    out, _, err = body.partition(b"\x04")
    if err.strip():
        raise RuntimeError(err.decode("utf-8", "replace"))
    return out.decode("utf-8", "replace")


def q(s):
    return repr(s)


p.write(b"\r\x03\x03")
time.sleep(0.4)
p.read(65536)
p.write(b"\x01")
read_until(b"raw REPL; CTRL-B to exit\r\n>", 3)
try:
    remote = json.loads(run("""
def _wb():
    import hashlib, binascii, json
    r = {}
    for f in %s:
        try:
            h = hashlib.sha256()
            with open(f, 'rb') as fh:
                while True:
                    b = fh.read(1024)
                    if not b:
                        break
                    h.update(b)
            r[f] = binascii.hexlify(h.digest()).decode()
        except OSError:
            r[f] = None
    print(json.dumps(r))
_wb()
del _wb
""" % q(["/" + f for f in files])).strip())
    def fetch(path):
        """The board's copy of path, saved in the backup folder."""
        got = run("""
def _wb():
    import binascii
    with open(%s, 'rb') as fh:
        while True:
            b = fh.read(1536)
            if not b:
                break
            print(binascii.b2a_base64(b).decode().strip())
_wb()
del _wb
""" % q(path), timeout=60)
        keep = os.path.join(backup, path.lstrip("/"))
        os.makedirs(os.path.dirname(keep), exist_ok=True)
        with open(keep, "wb") as out:
            out.write(b"".join(binascii.a2b_base64(line) for line in got.split()))

    for f in gone:
        there = run("import os\ntry:\n    os.stat(%s)\n    print(1)\nexcept OSError:\n    print(0)\n" % q("/" + f)).strip() == "1"
        if not there:
            print("absent   " + f)
        elif dry:
            print("would remove " + f)
        else:
            fetch("/" + f)
            run("__import__('os').remove(%s)\n" % q("/" + f))
            print("removed  " + f + " (backed up)")
    changed = []
    for f in files:
        data = open(os.path.join(EXAMPLES, f), "rb").read()
        same = remote["/" + f] == hashlib.sha256(data).hexdigest()
        print(("same     " if same else "missing  " if remote["/" + f] is None else "differs  ") + f)
        if not same:
            changed.append((f, data))
    if dry or not changed:
        print("nothing written" + (" (dry run)" if dry and changed else ""))
        changed = []
    for f, data in changed:
        path = "/" + f
        if remote[path] is not None:  # the board's copy first
            fetch(path)
        folders = os.path.dirname(path).strip("/").split("/")
        run("""
def _wb():
    import os
    d = ''
    for part in %s:
        d += '/' + part
        try:
            os.mkdir(d)
        except OSError:
            pass
_wb()
del _wb
""" % q([x for x in folders if x]))
        run("_wb_f = open(%s, 'wb')\n_wb_w = _wb_f.write\n_wb_a = __import__('binascii').a2b_base64\n" % q(path + ".wbpart"))
        for i in range(0, len(data), 2048):
            run("_wb_w(_wb_a(%s))\n" % q(base64.b64encode(data[i:i + 2048]).decode()))
        run("""_wb_f.close()
del _wb_f, _wb_w, _wb_a
try:
    __import__('os').rename(%s, %s)
except OSError:
    __import__('os').remove(%s)
    __import__('os').rename(%s, %s)
""" % (q(path + ".wbpart"), q(path), q(path), q(path + ".wbpart"), q(path)))
        check = run("""
def _wb():
    import hashlib, binascii
    h = hashlib.sha256()
    with open(%s, 'rb') as fh:
        while True:
            b = fh.read(1024)
            if not b:
                break
            h.update(b)
    print(binascii.hexlify(h.digest()).decode())
_wb()
del _wb
""" % q(path)).strip()
        ok = check == hashlib.sha256(data).hexdigest()
        print(("wrote    " if ok else "MISMATCH ") + f + " (%d bytes)" % len(data))
        if not ok:
            sys.exit(1)
    if changed or (gone and not dry and os.path.isdir(backup)):
        print("backed up the board's old copies in", os.path.relpath(backup))
finally:
    p.write(b"\x02")  # back to the friendly REPL
    time.sleep(0.2)
    p.read(65536)
    p.close()
