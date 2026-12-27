#!/usr/bin/env python3
"""Mini OS's small font: 3x5 letters in a 4x6 cell, 32 characters by 10 lines on a 128x64 OLED.

The glyphs are drawn below as text (X = lit). Running this prints FONT, the bytes literal that
docs/public/mount/opt/apps/esp-workbench/examples/minios/ui.py carries: three bytes per character
from " " to "~", each a column in framebuf's MONO_VLSB (bit 0 the top row), so ui.text() blits
them straight from the bytes.

  python3 testing/scripts/make-minios-font.py            # print FONT
  python3 testing/scripts/make-minios-font.py --check    # fail if ui.py's FONT is not this one
  python3 testing/scripts/make-minios-font.py --preview  # every glyph, drawn in the terminal
"""
import os
import re
import sys

GLYPHS = r"""
' ' ... ... ... ... ...
'!' .X. .X. .X. ... .X.
'"' X.X X.X ... ... ...
'#' X.X XXX X.X XXX X.X
'$' .XX XX. .X. .XX XX.
'%' X.X ..X .X. X.. X.X
'&' .X. X.X .X. X.X .XX
"'" .X. .X. ... ... ...
'(' ..X .X. .X. .X. ..X
')' X.. .X. .X. .X. X..
'*' ... X.X .X. X.X ...
'+' ... .X. XXX .X. ...
',' ... ... ... .X. X..
'-' ... ... XXX ... ...
'.' ... ... ... ... .X.
'/' ..X ..X .X. X.. X..
'0' XXX X.X X.X X.X XXX
'1' .X. XX. .X. .X. XXX
'2' XX. ..X .X. X.. XXX
'3' XX. ..X .X. ..X XX.
'4' X.X X.X XXX ..X ..X
'5' XXX X.. XX. ..X XX.
'6' .XX X.. XXX X.X XXX
'7' XXX ..X .X. .X. .X.
'8' XXX X.X XXX X.X XXX
'9' XXX X.X XXX ..X XX.
':' ... .X. ... .X. ...
';' ... .X. ... .X. X..
'<' ..X .X. X.. .X. ..X
'=' ... XXX ... XXX ...
'>' X.. .X. ..X .X. X..
'?' XX. ..X .X. ... .X.
'@' .X. X.X XXX X.. .XX
'A' .X. X.X XXX X.X X.X
'B' XX. X.X XX. X.X XX.
'C' .XX X.. X.. X.. .XX
'D' XX. X.X X.X X.X XX.
'E' XXX X.. XX. X.. XXX
'F' XXX X.. XX. X.. X..
'G' .XX X.. X.X X.X .XX
'H' X.X X.X XXX X.X X.X
'I' XXX .X. .X. .X. XXX
'J' ..X ..X ..X X.X .X.
'K' X.X X.X XX. X.X X.X
'L' X.. X.. X.. X.. XXX
'M' X.X XXX XXX X.X X.X
'N' X.X XXX XXX XXX X.X
'O' .X. X.X X.X X.X .X.
'P' XX. X.X XX. X.. X..
'Q' .X. X.X X.X XXX .XX
'R' XX. X.X XX. X.X X.X
'S' .XX X.. .X. ..X XX.
'T' XXX .X. .X. .X. .X.
'U' X.X X.X X.X X.X XXX
'V' X.X X.X X.X .X. .X.
'W' X.X X.X XXX XXX X.X
'X' X.X X.X .X. X.X X.X
'Y' X.X X.X .X. .X. .X.
'Z' XXX ..X .X. X.. XXX
'[' XX. X.. X.. X.. XX.
'\' X.. X.. .X. ..X ..X
']' .XX ..X ..X ..X .XX
'^' .X. X.X ... ... ...
'_' ... ... ... ... XXX
'`' X.. .X. ... ... ...
'a' ... .XX X.X X.X .XX
'b' X.. XX. X.X X.X XX.
'c' ... .XX X.. X.. .XX
'd' ..X .XX X.X X.X .XX
'e' ... .X. XXX X.. .XX
'f' ..X .X. XXX .X. .X.
'g' ... .XX X.X .XX XX.
'h' X.. XX. X.X X.X X.X
'i' .X. ... .X. .X. .X.
'j' ..X ... ..X X.X .X.
'k' X.. X.X XX. XX. X.X
'l' .X. .X. .X. .X. ..X
'm' ... XXX XXX X.X X.X
'n' ... XX. X.X X.X X.X
'o' ... .X. X.X X.X .X.
'p' ... XX. X.X XX. X..
'q' ... .XX X.X .XX ..X
'r' ... X.X XX. X.. X..
's' ... .XX X.. ..X XX.
't' .X. XXX .X. .X. ..X
'u' ... X.X X.X X.X .XX
'v' ... X.X X.X X.X .X.
'w' ... X.X X.X XXX XXX
'x' ... X.X .X. .X. X.X
'y' ... X.X X.X .X. X..
'z' ... XXX .XX XX. XXX
'{' .XX .X. XX. .X. .XX
'|' .X. .X. .X. .X. .X.
'}' XX. .X. .XX .X. XX.
'~' ... X.. XXX ..X ...
"""

UI = os.path.join(os.path.dirname(__file__), "..", "..", "docs/public/mount/opt/apps/esp-workbench/examples/minios/ui.py")


def glyphs():
    out = {}
    for line in GLYPHS.strip().split("\n"):
        ch, rows = line[1], line[4:].split()
        assert len(rows) == 5 and all(len(r) == 3 and set(r) <= {"X", "."} for r in rows), line
        out[ch] = rows
    assert sorted(out) == [chr(c) for c in range(32, 127)], "every character from space to ~, once"
    return out


def font():
    g, data = glyphs(), bytearray()
    for c in range(32, 127):
        rows = g[chr(c)]
        for x in range(3):
            data.append(sum(1 << y for y in range(5) if rows[y][x] == "X"))
    return bytes(data)


def literal(data):
    hexed = "".join("\\x{:02x}".format(b) for b in data)
    lines = [hexed[i : i + 96] for i in range(0, len(hexed), 96)]
    return "FONT = (\n" + "\n".join('    b"{}"'.format(l) for l in lines) + "\n)"


def main():
    data = font()
    if "--preview" in sys.argv:
        g = glyphs()
        for start in range(32, 127, 16):
            chars = [chr(c) for c in range(start, min(start + 16, 127))]
            for y in range(5):
                print("  ".join(g[ch][y].replace(".", " ").replace("X", "#") for ch in chars))
            print()
    elif "--check" in sys.argv:
        src = open(UI).read()
        m = re.search(r"FONT = \(\n(.*?)\n\)", src, re.S)
        if not m or "FONT = (\n" + m.group(1) + "\n)" != literal(data):
            sys.exit("ui.py's FONT differs: run make-minios-font.py and paste what it prints")
        print("ui.py's FONT is up to date")
    else:
        print(literal(data))


if __name__ == "__main__":
    main()
