#!/usr/bin/env python3
"""Snapshots from a board running ESP-SDR, straight over its serial port (no browser), as SigMF files
that ESP Workbench opens and testing/scripts/debug-radio-file.mjs reads. For checking Analyse and the
decoders on what a real radio hears, and for measuring the board's gain and filter.
Radio commands only: nothing is written to the flash.

    .venv/bin/python testing/scripts/record-espsdr.py <port> <name>:<MHz>:<MS/s>:<count>[:gain[:bandwidth]] …

One recording per argument, into testing/.cache/radio-hw/<name>.sigmf-* (git-ignored: what is heard
belongs to other people). Gain: "auto" or an index from LIMITS. Bandwidth: MHz, 0 for the widest, "auto"
for the chip's own ("LPF AUTO"); left out, it stays as it was. For each: snapshots a second, the level,
and how wide the noise is (the quiet snapshots' spectrum, within 10 dB of its top).
"""
import json
import math
import re
import sys
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path

import serial

PATH, WANTED = sys.argv[1], [a.split(":") for a in sys.argv[2:]]
OUT = Path(__file__).resolve().parent.parent / ".cache" / "radio-hw"
OUT.mkdir(parents=True, exist_ok=True)
CODES = {80: 0, 40: 1, 20: 2, 10: 3, 8: 4, 4: 5, 16: 6, 32: 7}

# DTR and RTS stay as the OS sets them on open (see probe-espsdr.py).
p = serial.Serial()
p.port, p.baudrate, p.timeout = PATH, 2000000, 0.5
p.open()
time.sleep(0.2)
p.reset_input_buffer()


def ask(cmd):
    p.write((cmd + "\n").encode())
    return p.readline().decode(errors="replace").strip()


# Back in step, after a damaged reply too.
def sync():
    time.sleep(0.1)
    p.reset_input_buffer()
    p.write(b"\nSYNC 4711\n")
    time.sleep(0.4)
    return b"SYNC 4711" in p.read(p.in_waiting or 1)


if not sync():
    print("no SYNC answer: this board isn't running ESP-SDR")
    sys.exit(1)
info, limits = ask("INFO"), ask("LIMITS?")
print(info, "|", limits, flush=True)
burst = int(re.search(r"burst (\d+)", info).group(1))


# A plain FFT (radix 2) on lists: no numpy needed.
def fft(x):
    n = len(x)
    if n == 1:
        return x
    a, b = fft(x[0::2]), fft(x[1::2])
    w = [complex(math.cos(2 * math.pi * k / n), -math.sin(2 * math.pi * k / n)) * b[k] for k in range(n // 2)]
    return [a[k] + w[k] for k in range(n // 2)] + [a[k] - w[k] for k in range(n // 2)]


def spectrum(snapshots, n=64):
    p_ = [0.0] * n
    s8 = lambda v: v - 256 if v & 128 else v
    win = [0.5 - 0.5 * math.cos(2 * math.pi * i / n) for i in range(n)]
    for d in snapshots:
        for at in range(0, len(d) - 2 * n, max(2 * n, len(d) // 12 // 2 * 2)):
            f = fft([complex(s8(d[at + 2 * i]) / 128, -s8(d[at + 2 * i + 1]) / 128) * win[i] for i in range(n)])
            for i in range(n):
                p_[(i + n // 2) % n] += abs(f[i]) ** 2
    # Against the strongest beside the DC line in the middle, which stands out when the gain is low.
    top = max(v for i, v in enumerate(p_) if abs(i - n // 2) > 1) or 1
    return [10 * math.log10(v / top + 1e-9) for v in p_]


def record(name, mhz, rate, count, *more):
    mhz, rate, count = int(mhz), int(rate), int(count)
    gain, width = more[0] if more else "auto", more[1] if len(more) > 1 else ""
    said = [ask("GAIN HARDWARE" if gain == "auto" else f"GAIN MANUAL {gain}"), ask(f"FREQ {mhz}")]
    if width:
        said.append(ask("LPF AUTO" if width == "auto" else f"BANDWIDTH {width}"))
    if any(s != "OK" for s in said):
        print(f"{name}: the board said {said}")
        return
    data, times, bad, t0 = [], [], 0, time.time()
    for _ in range(count):
        p.write(f"CAP16 {burst} {CODES[rate]}\n".encode())
        line = p.readline().decode(errors="replace").strip()
        m = re.match(r"DATA (\d+) ([0-9a-fA-F]+) (\d+)$", line)
        body = p.read(2 * int(m.group(1))) if m else b""
        if not m or zlib.crc32(body) != int(m.group(2), 16):
            bad += 1
            if not sync():
                print(f"{name}: the board stopped answering")
                break
            continue
        data.append(body)
        times.append(time.time())
    took = time.time() - t0
    if not data:
        return
    # On the wire Q is negated; in the file it's as it should be.
    flip = bytes(127 if v == 128 else (256 - v) & 255 for v in range(256))
    with open(OUT / f"{name}.sigmf-data", "wb") as f:
        for d in data:
            b = bytearray(d)
            b[1::2] = b[1::2].translate(flip)
            f.write(b)
    n = [len(d) // 2 for d in data]
    starts = [sum(n[:i]) for i in range(len(n))]
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    json.dump({"global": {"core:datatype": "ci8", "core:sample_rate": rate * 1e6, "core:version": "1.0.0", "core:num_channels": 1, "core:hw": info, "core:recorder": "record-espsdr.py"},
               "captures": [{"core:sample_start": s, "core:frequency": mhz * 1e6, "core:datetime": iso(t)} for s, t in zip(starts, times)], "annotations": []},
              open(OUT / f"{name}.sigmf-meta", "w"))
    s8 = [v - 256 if v & 128 else v for v in range(256)]
    level = sorted(10 * math.log10(sum(s8[v] ** 2 for v in d[::7]) / len(d[::7]) / 16384 * 2 + 1e-9) for d in data)
    quiet = sorted(range(len(data)), key=lambda i: sum(s8[v] ** 2 for v in data[i][::7]))[: max(4, len(data) // 5)]
    sp = spectrum([data[i] for i in quiet[:12]])
    wide = [i for i, v in enumerate(sp) if v > -10 and abs(i - 32) > 1]
    print(f"{name}: {mhz} MHz, {rate} MS/s, gain {gain}, filter {width or 'as it was'}: {len(data)} snapshots, {len(data) / took:.1f} a second, {bad} damaged; "
          f"level {level[len(level) // 10]:.0f} to {level[-1 - len(level) // 10]:.0f} dBFS; noise {(wide[-1] - wide[0] + 1) * rate / 64:.0f} MHz wide", flush=True)


try:
    for one in WANTED:
        record(*one)
finally:
    for cmd in ("GAIN HARDWARE", "LPF AUTO", "RELEASE"):
        ask(cmd)
    p.close()
