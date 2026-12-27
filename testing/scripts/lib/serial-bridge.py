#!/usr/bin/env python3
"""A real serial port for browser tests (Playwright can't drive Chrome's Web Serial chooser).

testing/scripts/lib/serial-bridge-port.js puts a Web Serial port in the page; the test script
relays between it and this process, which owns the real port.

    .venv/bin/python testing/scripts/lib/serial-bridge.py <port>

stdin, one JSON object per line (each with an "id", answered by {"ev": "ack", "id", "err"?}):
    {"op": "open", "baud": 115200}     opens with DTR and RTS asserted, as Chrome's Web Serial does
    {"op": "close"}
    {"op": "write", "b64": "..."}
    {"op": "signals", "dtr": true, "rts": false}   either may be left out
    {"op": "stats"}                    answers {"rx", "tx", "open"}: bytes read from and written to the port
stdout events: {"ev": "data", "b64"}, {"ev": "gone"} (the port vanished, e.g. a USB re-enumeration),
{"ev": "back"} (it's there again), {"ev": "log", "msg"}.
"""
import base64
import json
import os
import sys
import threading
import time

import serial  # pyserial (pip install pyserial into .venv)

PATH = sys.argv[1]
out_lock = threading.Lock()
state = {"port": None, "gone": False, "dtr": False, "rts": False, "rx": 0, "tx": 0}
port_lock = threading.Lock()


def emit(obj):
    with out_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def reader():
    # Reads whatever has arrived, in chunks of up to 64 KB, and watches for the port vanishing.
    while True:
        p = state["port"]
        if p is None:
            exists = os.path.exists(PATH)
            if state["gone"] and exists:
                state["gone"] = False
                emit({"ev": "back"})
            time.sleep(0.05)
            continue
        try:
            n = p.in_waiting
            data = p.read(min(max(n, 1), 65536))
            if data:
                # Batch a little: a READ_FLASH arrives as many small USB packets.
                deadline = time.time() + 0.004
                while time.time() < deadline and len(data) < 65536:
                    more = p.read(min(p.in_waiting, 65536 - len(data))) if p.in_waiting else b""
                    if more:
                        data += more
                    else:
                        time.sleep(0.001)
                state["rx"] += len(data)
                emit({"ev": "data", "b64": base64.b64encode(data).decode()})
        except (serial.SerialException, OSError, TypeError, AttributeError) as e:
            # A read on a port that "close" just closed fails too: that's not the device leaving.
            lost = False
            with port_lock:
                if state["port"] is p:
                    try:
                        p.close()
                    except Exception:
                        pass
                    state["port"] = None
                    state["gone"] = lost = True
            if lost:
                emit({"ev": "log", "msg": f"read failed: {e}"})
                emit({"ev": "gone"})


def handle(msg):
    op = msg.get("op")
    if op == "open":
        with port_lock:
            if state["port"] is not None:
                raise RuntimeError("The port is already open.")
            p = serial.Serial()
            p.port = PATH
            p.baudrate = int(msg.get("baud", 115200))
            p.timeout = 0.02
            p.write_timeout = 5
            # Leave DTR and RTS as the OS sets them on open (both asserted), like Chrome. Clearing
            # them here goes DTR first, and the moment of DTR low with RTS high resets an ESP32-C3
            # on its USB-Serial/JTAG port (it killed esptool-js's stub at every baud change).
            p.open()
            state["dtr"] = True
            state["rts"] = True
            state["port"] = p
    elif op == "close":
        with port_lock:
            p = state["port"]
            state["port"] = None
            if p is not None:
                p.close()
    elif op == "write":
        p = state["port"]
        if p is None:
            raise RuntimeError("The port is closed.")
        b = base64.b64decode(msg["b64"])
        p.write(b)
        p.flush()
        state["tx"] += len(b)
    elif op == "signals":
        p = state["port"]
        if p is None:
            raise RuntimeError("The port is closed.")
        # Set both in one go where possible, like Web Serial's setSignals.
        if "dtr" in msg:
            p.dtr = bool(msg["dtr"])
        if "rts" in msg:
            p.rts = bool(msg["rts"])
        if "rts" in msg and "dtr" not in msg:
            p.dtr = p.dtr  # macOS applies RTS only with the next DTR write (as esptool works around)
    elif op == "stats":
        return {"rx": state["rx"], "tx": state["tx"], "open": state["port"] is not None}
    else:
        raise RuntimeError(f"unknown op {op}")
    return None


def main():
    threading.Thread(target=reader, daemon=True).start()
    emit({"ev": "log", "msg": f"bridge for {PATH}"})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        try:
            r = handle(msg)
            emit({"ev": "ack", "id": msg.get("id"), **({"value": r} if r is not None else {})})
        except Exception as e:  # report every failure to the page as the promise's rejection
            emit({"ev": "ack", "id": msg.get("id"), "err": str(e)})
    with port_lock:
        if state["port"] is not None:
            state["port"].close()


if __name__ == "__main__":
    main()
