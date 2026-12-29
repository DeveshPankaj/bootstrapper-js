#!/usr/bin/env python3
"""An ESP32-S3 running ESP-SDR, on its own USB port: does its stream without gaps (IQS) do what
ESP Workbench's client (opt/apps/esp-workbench/espsdr.js) expects? Sends the same commands as the
app at each of its five rates and measures what arrives, without a browser in between.
Radio commands only: nothing is written to the flash.

    .venv/bin/python testing/scripts/probe-espsdr-stream.py <port> [MHz] [seconds per rate] [gain] [filter MHz] [kS/s] [shift]

gain: "auto" (the radio's own control, the default) or an index from LIMITS. filter: as the firmware
has it unless given. kS/s: only this rate. shift: how far the 8-bit samples are scaled down (5, as the
app has it; 7 is the radio's full range). For each rate: the reply, samples a second by this computer's
clock, frames, bad checksums, samples missing (by the frames' own index), the level and how much it moves
from frame to frame, the gains the frames name, and the IQSEND line after one byte stopped it.
"""
import math
import struct
import sys
import time
import zlib

import serial

PATH = sys.argv[1]
MHZ = float(sys.argv[2]) if len(sys.argv) > 2 else 2437.0
SECONDS = float(sys.argv[3]) if len(sys.argv) > 3 else 6.0
GAIN = sys.argv[4] if len(sys.argv) > 4 else "auto"
FILTER = sys.argv[5] if len(sys.argv) > 5 else ""
ONLY = float(sys.argv[6]) * 1000 if len(sys.argv) > 6 else 0
SHIFT = int(sys.argv[7]) if len(sys.argv) > 7 else 5

# DTR and RTS stay as the OS sets them on open (see probe-espsdr.py).
p = serial.Serial()
p.port, p.baudrate, p.timeout = PATH, 2000000, 0.05
p.open()
time.sleep(0.2)
p.reset_input_buffer()


def ask(cmd, wait=1.5):
    p.write((cmd + "\n").encode())
    p.flush()
    end, buf = time.time() + wait, b""
    while time.time() < end and b"\n" not in buf:
        buf += p.read(1)
    return buf.decode(errors="replace").strip()


p.write(b"\nSYNC 4711\n")
time.sleep(0.4)
if b"SYNC 4711" not in p.read(65536):
    print("no SYNC answer: this board isn't running ESP-SDR")
    sys.exit(1)
print("INFO", ask("INFO"), "|", ask("TRANSPORT?"))

bad_runs = 0
for rate, bits in [(250000, 8), (125000, 16), (62500, 16), (31250, 16), (15625, 16)]:
    if ONLY and rate != ONLY:
        continue
    base, khz = round(MHZ), round((MHZ - round(MHZ)) * 1000)
    dec = 16000000 // rate
    replies = [ask(f"FOFS {khz}"), ask("GAIN HARDWARE" if GAIN == "auto" else f"GAIN MANUAL {GAIN}"), ask(f"FREQ {base - 4}")]
    if FILTER:
        replies.append(ask("LPF AUTO" if FILTER == "auto" else f"BANDWIDTH {FILTER}"))
    start = ask(f"IQS 0 {dec} {bits} 6 {0 if bits == 16 else SHIFT} 2", 3)
    print(f"\n{rate / 1000:g} kS/s, {bits} bits: {replies} -> {start!r}")
    if not start.startswith("IQS "):
        bad_runs += 1
        continue
    buf, frames, bad, missing, samples, nxt, flags = b"", 0, 0, 0, 0, None, 0
    first = last = None
    power = peak = 0
    levels, gains = [], {}
    longest_wait, t_read = 0.0, time.time()
    t0 = time.time()
    while time.time() < t0 + SECONDS:
        got = p.read(max(1, p.in_waiting))
        now = time.time()
        if got:
            longest_wait, t_read = max(longest_wait, now - t_read), now
        buf += got
        while True:
            at = buf.find(b"IQS1")
            if at < 0:
                buf = buf[-3:]
                break
            if len(buf) - at < 24:
                buf = buf[at:]
                break
            n, b, fl = struct.unpack_from("<HBB", buf, at + 16)
            size = n * b * 2 // 8
            if b not in (4, 8, 16) or not n or size > 1024:
                bad += 1
                buf = buf[at + 1:]
                continue
            if len(buf) - at < 28 + size:
                buf = buf[at:]
                break
            frame = buf[at:at + 24 + size]
            crc = struct.unpack_from("<I", buf, at + 24 + size)[0]
            if zlib.crc32(frame) & 0xFFFFFFFF != crc:
                bad += 1
                buf = buf[at + 1:]
                continue
            index = struct.unpack_from("<Q", frame, 8)[0]
            if nxt is not None and index != nxt:
                missing += index - nxt
            nxt = index + n
            frames += 1
            samples += n
            flags |= fl
            v = struct.unpack(f"<{2 * n}{'h' if b == 16 else 'b'}", frame[24:]) if b != 4 else ()
            part = sum(x * x for x in v[::8])
            power += part
            levels.append(10 * math.log10(part / max(1, len(v[::8])) / 4 ** (b - 1) + 1e-9))
            gains[frame[22]] = gains.get(frame[22], 0) + 1
            peak = max(peak, max((abs(x) for x in v), default=0))
            first = first or now
            last = now
            buf = buf[at + 28 + size:]
    p.write(b"\n")
    p.flush()
    end, tail = time.time() + 2.5, b""
    while time.time() < end and not (b"IQSEND" in tail and b"\n" in tail[tail.find(b"IQSEND"):]):
        tail += p.read(max(1, p.in_waiting))
    i = tail.find(b"IQSEND")
    ended = tail[i:].split(b"\n")[0].decode(errors="replace") if i >= 0 else "(no IQSEND)"
    after = tail[i:].split(b"\n", 1)[1][:80] if i >= 0 else b""
    span = (last - first) if first and last and last > first else 1
    full = 2 ** (bits - 1)
    level = (power / max(1, samples / 4)) ** 0.5 / full
    print(f"   {samples / span / 1000:.1f} kS/s over {span:.1f} s in {frames} frames, {bad} damaged, {missing} samples missing, flags {flags}, "
          f"longest wait {longest_wait * 1000:.0f} ms, rms {level:.4f}, peak {peak / full:.3f} of full scale")
    levels.sort()
    if levels:
        print(f"   level of a frame {levels[len(levels) // 10]:.0f} to {levels[-1 - len(levels) // 10]:.0f} dBFS (8 of 10), gains named {dict(sorted(gains.items()))}")
    print(f"   {ended}   then {after!r}")
    if bad or missing or abs(samples / span / rate - 1) > 0.02:
        bad_runs += 1
    p.write(b"\nSYNC 815\n")
    time.sleep(0.3)
    print("   SYNC after the stream:", b"SYNC 815" in p.read(65536))
print("\nFOFS 0 ->", ask("FOFS 0"), "| GAIN HARDWARE ->", ask("GAIN HARDWARE"), "| LPF AUTO ->", ask("LPF AUTO"), "| RELEASE ->", ask("RELEASE"))
p.close()
print("RESULT:", "every rate without gaps" if not bad_runs else f"{bad_runs} rate(s) with a problem")
