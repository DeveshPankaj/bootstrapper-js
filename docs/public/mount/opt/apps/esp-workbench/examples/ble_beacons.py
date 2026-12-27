# Beacons: the board takes turns as an iBeacon, an Eddystone-URL beacon (a link) and an
# Eddystone-UID beacon. Scan from the Devices tab with another board to see each one.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
import time
import struct
import bluetooth
import binascii

IBEACON_UUID = "2f234454-cf6d-4a0f-adf2-f4911ba9ffa6"
IBEACON_MAJOR = 1
EDDYSTONE_URL = "https://micropython.org"
SWITCH_S = 5  # time as each kind
INTERVAL_MS = 200
TX_1M = -59  # what a phone hears at 1 m: used to guess distance
TX_0M = -20  # the same at 0 m, for Eddystone

FLAGS = b"\x02\x01\x06"
SCHEMES = ("http://www.", "https://www.", "http://", "https://")
ENDINGS = (".com/", ".org/", ".edu/", ".net/", ".info/", ".biz/", ".gov/", ".com", ".org", ".edu", ".net", ".info", ".biz", ".gov")


def field(kind, data):
    return bytes((len(data) + 1, kind)) + data


def ibeacon(minor):
    uuid = binascii.unhexlify(IBEACON_UUID.replace("-", ""))
    return FLAGS + field(0xFF, b"\x4c\x00\x02\x15" + uuid + struct.pack(">HHb", IBEACON_MAJOR, minor, TX_1M))


def encode_url(url):
    for i, s in enumerate(SCHEMES):
        if url.startswith(s):
            out, rest = bytearray((i,)), url[len(s):]
            break
    else:
        raise ValueError("the link must start with http:// or https://")
    while rest:
        for i, e in enumerate(ENDINGS):
            if rest.startswith(e):
                out.append(i)
                rest = rest[len(e):]
                break
        else:
            out.append(ord(rest[0]))
            rest = rest[1:]
    if len(out) > 18:
        raise ValueError("the link is too long for Eddystone: keep it to about 17 characters")
    return bytes(out)


def eddystone(frame):
    return FLAGS + field(0x03, b"\xaa\xfe") + field(0x16, b"\xaa\xfe" + frame)


ble = bluetooth.BLE()
ble_was = ble.active()
if not ble_was:  # active(True) on would restart it, which fails after another program ran
    ble.active(True)
mac = ble.config("mac")[1]
url = encode_url(EDDYSTONE_URL)
kinds = (
    ("iBeacon {} major {} minor {}".format(IBEACON_UUID, IBEACON_MAJOR, mac[4] << 8 | mac[5]), ibeacon(mac[4] << 8 | mac[5])),
    ("Eddystone-URL " + EDDYSTONE_URL, eddystone(b"\x10" + struct.pack("b", TX_0M) + url)),
    ("Eddystone-UID namespace 'ESPWorkbch', instance " + binascii.hexlify(mac).decode(), eddystone(b"\x00" + struct.pack("b", TX_0M) + b"ESPWorkbch" + bytes(mac) + b"\x00\x00")),
)
print("Beacon address {}. Stop ends it.".format(":".join("{:02x}".format(b) for b in mac)))
try:
    while True:
        for label, data in kinds:
            ble.gap_advertise(INTERVAL_MS * 1000, adv_data=data, connectable=False)
            print("now:", label)
            time.sleep(SWITCH_S)
except KeyboardInterrupt:
    pass
finally:
    ble.gap_advertise(None)
    ble.active(ble_was)
