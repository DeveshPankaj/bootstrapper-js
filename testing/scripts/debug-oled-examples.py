"""Draws what ESP Workbench's OLED examples show, from the MicroPython simulator's OLED stand-in
(testing/scripts/lib/micropython-sim.py), as PNGs in testing/screenshots/: oled-<example>[-<tag>].png.

    python3 -I testing/scripts/debug-oled-examples.py [example ...] [--set NAME=VALUE ...] [--steps N] [--tag T] [--chip C]
        [--stdin TEXT] [--keys TEXT] [--mouse TEXT] [--keyboard KIND] [--print KEY ...]

Examples default to every oled_*.py. --set replaces a setting line (NAME = VALUE, as Python), e.g.
--set DRIVER='"SH1106"' --set HEIGHT=32. The picture is the last one the screen showed before Stop
(the examples clear it when stopped), drawn as the panel shows it: an SH1106's columns 2-129, turned
round when the example flips it. An example with more files (index.json "files", e.g. Mini OS) has
them on the board. --stdin is typed on the USB terminal, --keys on the Bluetooth keyboard and
--mouse moves the Bluetooth mouse (UPY_SIM_STDIN / UPY_SIM_KEYS / UPY_SIM_MOUSE in
micropython-sim.py: {WAIT ms}, {UP}, {ESC}, {CTRL+S}, ...; "dx,dy[,buttons[,wheel]]"; --mouse ''
keeps it still). --keyboard passkey makes the keyboard one that wants a code typed (UPY_SIM_KEYBOARD;
stop it within a few hundred steps to see the code on the screen). --print shows a part of the simulator's result, e.g. --print files --print out.
"""
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "../.."))
DIR = os.path.join(ROOT, "docs/public/mount/opt/apps/esp-workbench/examples")
OUT = os.path.join(ROOT, "testing/screenshots")
SCALE, ON, OFF = 4, (170, 215, 255), (6, 8, 12)


def png(path, rows):
    raw = b"".join(b"\0" + bytes(c for px in row for c in px) for row in rows)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", len(rows[0]), len(rows), 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def panel(oled, shot):
    cmds = oled["cmds"]
    height = next((c[1] + 1 for c in cmds if c[0] == 0xA8), 64)
    col = 2 if [0xAD, 0x8B] in cmds else 0
    flipped = [0xA0] in cmds and [0xC0] in cmds
    ram = bytes.fromhex(shot["ram"])
    px = [[(ram[(y >> 3) * 132 + col + x] >> (y & 7)) & 1 for x in range(128)] for y in range(height)]
    if flipped:
        px = [row[::-1] for row in px[::-1]]
    return px


def main():
    args, names, sets, steps, tag, chip, env, show = sys.argv[1:], [], {}, 200, "", "ESP32C3", dict(os.environ), []
    index = {e["id"]: e for e in json.load(open(os.path.join(DIR, "index.json")))["examples"]}
    while args:
        a = args.pop(0)
        if a == "--set":
            k, v = args.pop(0).split("=", 1)
            sets[k] = v
        elif a == "--steps":
            steps = int(args.pop(0))
        elif a == "--tag":
            tag = "-" + args.pop(0)
        elif a == "--chip":
            chip = args.pop(0)
        elif a == "--stdin":
            env["UPY_SIM_STDIN"] = args.pop(0).replace("\\n", "\n").replace("\\r", "\r")
        elif a == "--keys":
            env["UPY_SIM_KEYS"] = args.pop(0)
        elif a == "--mouse":
            env["UPY_SIM_MOUSE"] = args.pop(0)
        elif a == "--keyboard":
            env["UPY_SIM_KEYBOARD"] = args.pop(0)
        elif a == "--print":
            show.append(args.pop(0))
        else:
            names.append(a.replace(".py", ""))
    names = names or sorted(os.path.basename(p)[:-3] for p in glob.glob(os.path.join(DIR, "oled_*.py")))
    os.makedirs(OUT, exist_ok=True)
    for name in names:
        code = open(os.path.join(DIR, name + ".py")).read()
        for k, v in sets.items():
            code, n = re.subn(r"(?m)^%s = .*$" % re.escape(k), "%s = %s" % (k, v), code)
            if not n:
                print("%s: no setting %s" % (name, k))
        with tempfile.TemporaryDirectory() as tmp:
            f = os.path.join(tmp, name + ".py")
            open(f, "w").write(code)
            extra = index.get(name, {}).get("files", [])
            if extra:
                board = os.path.join(tmp, "board")
                for rel in extra:
                    os.makedirs(os.path.dirname(os.path.join(board, rel)), exist_ok=True)
                    shutil.copy(os.path.join(DIR, rel), os.path.join(board, rel))
                env["UPY_SIM_BOARD"] = board
            r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "lib/micropython-sim.py"), f, chip, str(steps)],
                               capture_output=True, text=True, env=env)
            env.pop("UPY_SIM_BOARD", None)
        res = json.loads(r.stdout)
        for key in show:
            print(json.dumps(res.get(key), indent=1))
        if res["error"]:
            print("%s: %s" % (name, res["error"]))
            continue
        shots = [s for s in res["oled"]["shots"] if s["on"] and int(s["ram"], 16)]
        if not shots:
            print("%s: the screen showed nothing" % name)
            continue
        px = panel(res["oled"], shots[-1])
        rows = []
        for line in px:
            row = [ON if v else OFF for v in line for _ in range(SCALE)]
            rows += [row] * SCALE
        path = os.path.join(OUT, "oled-%s%s.png" % (name, tag))
        png(path, rows)
        print("%s -> %s (%d pictures; out: %s)" % (name, os.path.relpath(path, ROOT), len(res["oled"]["shots"]), res["out"].strip().splitlines()[0]))


main()
