# ESP Workbench

ESP32 boards over USB, from the browser, and MicroPython boards over Wi-Fi (WebREPL). Files:
`docs/public/mount/opt/apps/esp-workbench/` (React through `execString`), command `ui.esp-workbench`,
registry id `esp-workbench` (category Dev). It needs Chrome or Edge on a computer: Web Serial for the
board, WebUSB for an RTL-SDR dongle. Over Wi-Fi it needs only WebSocket (see "Over Wi-Fi (WebREPL)").

The window works with several serial devices at once. The toolbar holds a chip per device (its
adapter, its state, the chip once identified), a `+` to connect another, and the six views. The
device views open for the current device; Devices and Packets belong to the window. Views open as tabs in up to three panes side by side, like an IDE's
editor groups (see "Devices, panes and tabs").

| View | What it does | File |
|---|---|---|
| Flash | Identify the chip, install MicroPython, write firmware files, erase, back up the flash. | `ui-flash.js` |
| Console | Serial monitor (xterm.js) with a baud rate, Reset, send line, Ctrl-C / Ctrl-D, Save log; also over Wi-Fi. | `ui-console.js` |
| MicroPython | The board's files beside a project folder: Sync, Upload, Run, Stop, Download, Delete, over USB or Wi-Fi; examples, a web file manager among them. | `ui-upy.js` |
| Radio | Spectrum and waterfall from ESP-SDR, an RTL-SDR or a recording: listen, watch analogue TV, analyse, record; live decoders. | `ui-radio.js` |
| Devices | What was heard, as devices: maker, kind, readings, tracker warnings; a MicroPython board scans with its own radio. | `ui-devices.js` |
| Packets | What the decoders heard, Wireshark-style; pcapng in and out. | `ui-packets.js` |

The logic is in modules without UI, loaded with `execString` and unit-tested: `esp.js` (firmware
images, partition tables, manifests, layout checks), `serial.js` (the port), `upy.js` (raw REPL),
`espsdr.js` (the ESP-SDR protocol), `dsp.js`, `ble.js`, `adsb.js`, `ook.js`, Radio's own (see
"Radio"), `pcap.js`, `filter.js` (display filters), `records.js` (decoded packets as records), `identify.js` (what sent it),
`inventory.js` (sightings into devices), `scanner.js` (the MicroPython scanner), `examples.js` (the
MicroPython examples' index and settings), `webrepl.js` (a board's WebREPL as a port) and `layout.js`
(the panes and their tabs). `ui-webrepl.js` is the Wi-Fi form both tabs use. `webrepl-relay.mjs` is a
Node script people run on their own computer (see "The relay"); the app only offers it as a download.

## Devices, panes and tabs

- **Devices** (`DeviceSet`, `main.js`): any number of ports, each a `Device` with its own link,
  console history and owner. There's always one; with nothing connected it's an empty "Choose
  device…" chip. A click on the current device's chip picks another port for it (as before); a click
  on another chip shows that board's tab; `+` connects one more board and opens its Console in the
  focused pane; the × on a chip disconnects it and closes its tabs (refused while it's busy). A port
  that's already connected isn't added twice, and a re-enumerated board is adopted only by a device
  whose port is gone and that no other device holds.
- **Tabs:** a tab is a view of one device (`console@d2`), or Devices or Packets, open at most once. Each device's
  tabs get a context whose `device` is theirs (`ctxFor`, an `Object.create` of the window's
  context), so the views are unchanged. `ctx.device` on the window's context is the current device:
  the focused tab's. Radio marks itself live in Packets as `Radio · <device>`.
- **Panes** (`layout.js`, pure and unit-tested): `{ groups: [{ tabs, active }], focus, sizes }`, at
  most three. Split right (the icon at the end of a tab strip) adds an empty pane, which offers each
  board's views and Connect another device. Tabs drag between panes (onto a strip, a pane's "Move
  here", or "Split right"); a sash between panes resizes them (double-click evens them out). Closing
  a pane's last tab closes the pane. Closing a tab whose view is still using its port asks first.
- **No remounting:** every tab's section is a direct child of one CSS grid (`.ew-panes`), placed in
  its pane's column and kept in a stable order (view, then device). Moving a tab changes only its
  column, so a running Radio or a Console's terminal carries on. Tabs mount when first shown and
  stay mounted (hidden) until closed.
- **Narrow panes:** a pane is a size container; under 780 px a view's sidebar narrows, under 560 px it
  goes above the content.

## One port, several users

Each `Device` (`main.js`) owns its port, and that device's tabs take turns with it:

- **The link** (`serial.js`): normally every byte read goes to the Console. `claim(name)` switches
  reads to a buffer that `readLine` / `readBytes` / `readUntil` consume, until the returned
  `release()`. The MicroPython tab and the ESP-SDR client work this way (`device.exclusive`).
  Writes are serialized through a promise chain and aren't claimed, so Stop (Ctrl-C) reaches the
  board while Run waits for output.
- **Flashing** closes the link, because esptool-js opens the port itself (`device.takePort`). The
  link reopens afterwards at the previous baud rate.
- **Re-enumeration:** a native-USB board can come back as a new port after a reset. A `connect`
  event for the same USB vendor and product id while the port is gone takes the new port and
  reopens the Console.

## Over Wi-Fi (WebREPL)

A MicroPython board that runs WebREPL is a device like a USB one. Its port is a `WebReplPort`
(`webrepl.js`), shaped like a Web Serial port: `open()` connects and logs in, `readable` is what the
board prints, `writable` sends keys and code, `close()` hangs up. The Link opens it as it opens a
serial port, so the MicroPython tab (Sync, Run, Stop, the board's files) and the Console work over
it. Flash, Back up, Erase, Radio's ESP-SDR and the Console's baud rate and Reset need USB:
they're hidden or say so.

- **Connect:** Wi-Fi… in the MicroPython tab or the Console opens a form: the address (default
  `192.168.4.1`, the board's own network as the Web file manager makes it), the port (8266) and the
  password. The board appears as a device chip (`WebREPL <address>`, a Wi-Fi icon, Hang up instead
  of Close port) and the tab it was asked from opens for it.
- **What's kept:** the address, port and relay port are saved (`webrepl` in `state.json`). The
  password stays in memory for the window. A Wi-Fi device isn't restored next time, and its tabs
  aren't saved.
- **The board's side:** the WebREPL example (`start_webrepl.py`) does only that: it joins your
  network or makes its own (`ESP-Workbench-xxxx`, so the form's default address fits), starts WebREPL
  with `REPL_PASSWORD` and prints the address. It isn't called `webrepl.py`, because on the board that
  name would hide MicroPython's own module. The Web file manager example also starts WebREPL, with
  its key as the password (`WEBREPL = True`). Or put `import webrepl; webrepl.start(password="…")` in
  `boot.py`. WebREPL keeps
  at most 9 password characters.
- **The protocol:** on connect the board sends `Password: `; the client sends the password and
  `\r`; the board answers `WebREPL connected` and a prompt, or `Access denied` and closes. Text
  frames are the REPL; binary frames are WebREPL's file protocol, which the app doesn't use.
- **One client at a time:** a second connection is closed without a prompt. The error says the board
  may be off, on another network, or in use (a browser tab with the Web file manager's terminal
  holds it).
- **Someone knocking:** when the board turns a second client away, it prints
  `\r\nConcurrent WebREPL connection from ('192.168.4.2', 50129) rejected\r\n` to its terminal, which
  is the connected client's stream, a few characters per frame, wherever the board was. Inside a raw
  REPL reply that broke a write ("The board didn't accept the code"), and a page that keeps
  reconnecting knocks every few seconds. The port takes these lines out (`NoticeFilter` in
  `webrepl.js`), and the Console notes them, at most once every 30 s. To do that it holds back a line
  end until the next frame shows it doesn't start a notice: up to 150 ms, or 1 s once one is under way.
- **`__main__` is shared:** the raw REPL runs code in `__main__`, where `main.py`'s program keeps its
  names, and a program running in the background (the Web file manager answers from a socket
  callback) calls them later. So the Workbench's snippets run inside `def _wb():` (`upy.snippet`) and
  leave only `_wb_` names behind. One that defined `walk` at the top level once replaced the web file
  manager's own, and its file list stopped answering. The Web file manager keeps all its code inside
  `_start()` for the same reason.
- **No raw-paste over WebREPL.** An ESP32 answers a raw-paste request with `R\x01`, its window as
  two raw bytes and a first `\x01` (`80 00 01` for its 128-byte window). That frame isn't UTF-8, and
  a browser fails a WebSocket on such a text frame ("Could not decode a text frame as UTF-8"), so
  `upy.js` uses plain raw mode when the port has `textFrames`.
- **Writing code:** plain raw mode has no flow control, and the board keeps WebREPL input in a
  260-byte buffer (more is lost). So code of up to 240 bytes goes in one piece, and longer code is
  staged: 168-byte pieces, base64, each its own small exec (`_wb_p("…")`), collect in a list on the
  board, and a last exec runs them joined in `__main__`'s globals (`upy.STAGE`). A traceback from
  staged code names `<string>`. A 2 KB file piece takes about 13 small execs; on a home network a
  3.7 KB Sync took a few seconds.
- **The Console:** keys go as typed. A write over 256 bytes (a paste) goes out as 128-byte pieces
  25 ms apart, which may still lose bytes when Wi-Fi delivers several at once. MicroPython's line
  editor at the `>>>` prompt drops characters beyond ASCII; code that Run sends keeps them.
- **Stop** (Ctrl-C) interrupts a program over WebREPL as over USB. A soft reset ends WebREPL: the tab
  asks first, and Read board or the Console's Open logs in again once the board is back.

### HTTPS and the relay

A page on HTTPS (GitHub Pages) may not open `ws://` to the local network (mixed content), only to
this computer. When the page is on HTTPS and the address isn't this computer, the form explains the
relay and connects through it. The relay is in [wos-proxy](../features/wos-proxy.md), the helper for
every app (Node.js 20): `ws://127.0.0.1:7820/relay/<board ip>:<port>?key=wos_…`. The form shows the
one-liner for macOS and Linux (`curl -fsSL <site>/public/run.sh | bash -s -- <site> wos-proxy`, see
[run.sh](../features/run-tools.md)), then the command for the downloaded script
(`node wos-proxy.mjs --origin <this page's origin>`), Copy buttons, a download of the script, and a field
for the line it prints (`data-field="wos-line"`). The field comes filled when another app was paired with
wos-proxy (`~/.config/wos-proxy/pairing.json`), and a line that connects is shared the same way. A note
under it offers the relay alone (`webrepl-relay.mjs`, Node.js 18: `node webrepl-relay.mjs <origin>
[--port N]`): leave the line empty and give its port (`ws://127.0.0.1:<port>/<board ip>:<port>`, no key). The download comes from the deployed static copy (`/public/mount/...`), never the vfs
(D1). Through the relay the address must be an IPv4 address on a local network.

**The relay** (`webrepl-relay.mjs`, Node, no dependencies):
- It listens on 127.0.0.1 only. A plain GET gets a short "running" note.
- An upgrade request needs an `Origin` on the list given on the command line (403 otherwise, and
  without an Origin). Inside wos-proxy it needs `?key=` with the pairing code instead (401), and the
  origin list only when `--origin` was given; and a path `/<ipv4>:<port>` whose address is on a local network: 10/8,
  172.16/12, 192.168/16, 169.254/16 (403 for others, 400 for host names or extra path). Loopback
  targets need `--allow-loopback`, which is for tests.
- It checks the key and version, connects to the board with a 6 s timeout, writes the handshake again
  with the header names MicroPython expects, then copies bytes both ways. It logs refusals and
  connections.
- **Gotcha (MicroPython's WebSocket server):** the handshake matches header names case-sensitively
  (`Sec-WebSocket-Key`, `Connection: Upgrade`, `Upgrade: websocket`). Browsers send those; Node's
  built-in WebSocket sends lowercase names and gets no answer. Hence the relay rewrites the
  handshake, and the tests use `testing/scripts/lib/webrepl-client.mjs` (raw TCP).

## Flash

- **esptool-js 0.8.0** (Apache-2.0), vendored with SRI. `withLoader` runs `main()` (detect, stub,
  baud change) and `detectFlashSize()`, then the action, then `after('hard_reset')`.
- **MicroPython:** official 1.29.0 images for the ESP32, C3, C6, S2 and S3 (micropython.org serves
  them without CORS, so they're vendored). "Auto" picks the build for the identified chip. The
  install erases first, writes compressed, and checks MD5.
- **Files:** `.bin`s from the vfs, each with an offset guessed from its contents
  (`describeImage`): merged image 0x0, bootloader at the chip's offset, partition table 0x8000,
  app 0x10000. Open build… takes an ESP-IDF `flasher_args.json` or an ESP Web Tools manifest.
  Paths in them are joined with `pathPolicy.safeJoin` inside the build folder. `checkLayout` reports
  overlaps, misaligned offsets and files past the end of the flash, and Flash stays off until
  they're fixed.
- **Options:** baud rate (921,600 default; esptool-js falls back to 115,200 when the board doesn't
  answer), erase all, compression, flash mode / frequency / size (default "keep": the image header is
  written as it is, so a restored backup is byte for byte the same).
- **Back up** reads the whole flash (`readFlash`, about 30 s for 4 MB on an ESP32-C3's USB) into a
  file picked in the save dialog. **Erase** asks first.

## MicroPython

`upy.js` drives the raw REPL: Ctrl-A, raw-paste mode with flow control when the board offers it,
otherwise plain raw mode. File operations are small Python snippets, each starting with a
`# wb <op>` comment (`info`, `list`, `read`, `write-*`, `sha256`, `mkdir`, `remove`, `rename`).

- **Sync** compares SHA-256 on both sides and uploads only what differs, folders included. Writes
  go in 2 KB pieces, each a separate exec, so the board's heap stays small. The pieces go to
  `<path>.wbpart` (`upy.PART`), which takes the file's place once it's whole (littlefs renames over
  a file; FAT has it removed first). A write cut short leaves the old file as it was and removes the
  piece file when it can. A board that boots a cut-off `main.py` may not come back on Wi-Fi.
- **Run** sends a file and streams its stdout. The traceback comes back whole at the end, printed
  once. Stop writes Ctrl-C. While it runs, a box under the output types to it: the line and a
  carriage return go to the board as the program's stdin (`input()`, a shell such as Mini OS's),
  control characters left out, so a line can't stop the program or end the raw REPL. The output pane
  treats a carriage return and a backspace as a terminal does (a line written again, a character
  taken back).
- **Errors** carry the board's traceback (`e.traceback`). "No MicroPython REPL" shows a button
  to the Flash tab.
- The project folder (default `~/micropython/project`) is rescanned every 2 s and on `vfs:changed`.
  Create project writes a starter `main.py`.
- **Project files** can be renamed and deleted: the buttons beside Edit, a right-click menu (drawn by
  the desktop: Edit, Run, Upload, Reveal in Files, Rename, Delete) and keys on the list (↑ ↓, Enter
  edits, Delete or ⌘⌫ deletes, F2 renames). The board's copies are left alone; a folder that a delete
  leaves empty goes too.
- **The file beside the list** (`data-role=project-file`): a click (or ↑ ↓) shows the selected file there,
  Python highlighted (`examples.js`' `highlight`), to edit. A double click or Enter opens Notepad, as before.
  - `CodeEdit` (in `ui-upy.js`) is a textarea with transparent text over the highlighted copy and line
    numbers, which follow its scrolling. Both use the same font, padding and no wrapping; keywords aren't
    bold and comments aren't italic there, so every glyph keeps the textarea's width.
  - Tab indents 4 spaces (a selection: its lines; Shift-Tab dedents), Enter keeps the line's indent (4 more
    after a `:`). Both go through `insertText`, so ⌘Z undoes them.
  - Edits are drafts (marked ● in the list, Edited in the pane): ⌘S or Save writes them, Revert drops
    them. Run, Upload, Sync and Compare save first, so the board gets what is shown. Closing the window
    writes any left.
  - A file changed on disk is read again when it has no draft. Over 512 KB or binary: a note instead of
    the editor; highlighting stops over 200 KB.
- **Stop** shows "Stopped." whether the program let the KeyboardInterrupt through or caught it to
  tidy up.

### Examples

The tab's Project | Examples switch shows the programs in `examples/`: real `.py` files listed in
`examples/index.json` (title, category, icon, summary, about, needs, chips, tags, warn, settings,
files).

| Category | Examples |
|---|---|
| Start here | Board report, Blink, RGB LED, BOOT button |
| Pins and timing | Fade (PWM with gamma), Three at once (asyncio) |
| Sensors | Chip temperature, Analog input, I2C scan (names common addresses), DHT11 / DHT22, Touch |
| Displays | OLED: hello (text, shapes, a bouncing ball), OLED: board status (dashboard with a graph), OLED: big clock (seven-segment digits, NTP) |
| Wi-Fi | Wi-Fi scan, Wi-Fi and clock (NTP), Network check (nslookup, ping, curl), Web server (joins your network or makes its own), WebREPL (only WebREPL, for the Workbench over Wi-Fi), Web file manager, ESP-NOW |
| Bluetooth | BTHome sensor, Beacons (iBeacon, Eddystone URL and UID), Bluetooth UART (Nordic UART service), Bluetooth keyboard and mouse (with an OLED) |
| Power and files | Deep sleep (RTC memory counter), Data logger (CSV with rotation) |
| Projects | USB keyboard and mouse and Wi-Fi keyboard (ESP32-S3), Mini OS (a desktop on the OLED for a Bluetooth keyboard and mouse, set up over USB) |

- **Every example stands alone.** It reads the chip with
  `CHIP = os.uname().machine.split()[-1].replace("-", "")` (a real C3 on 1.29 says
  `ESP32C3 module with ESP32-C3`) and picks pins from a table per chip. It tidies up when stopped
  (LED off, Wi-Fi and Bluetooth back as they were) and never raises `SystemExit`.
- **Settings** are single lines near the top (`NAME = value`). `examples.js` reads each one's value
  for the board's chip (a literal, `{…}.get(CHIP, d)`, `a if CHIP in (…) else b`, `CHIP in (…)`), and a
  changed setting replaces that one line with a literal. Values are checked by kind first (pin,
  number with its range, bool, choice, text, password, uuid, url; at most 64 characters, no control
  characters), so nothing typed becomes code. Changed lines are highlighted in the code view.
- **Run on board** runs it from RAM, like Run. **Add to project** copies it (with its settings) into
  the project folder and selects it. **Make it main.py** saves it on the board after a confirmation
  that says when a different `main.py` is replaced.
- **More files.** An example can bring a package (`files` in the index: relative paths at most three
  deep, `.py`, `.json` or `.txt`, checked by `checkIndex`). The detail pane lists them. Run on board
  and Make it main.py first put on the board those whose SHA-256 differs (folders made as needed);
  Add to project copies them too, with one confirmation for the ones the project has in another
  version. Mini OS drops its modules from `sys.modules` before importing them, so a second Run uses
  the files just sent, not the copies from the run before.
- Examples for other chips are dimmed (Touch: ESP32, S2, S3 only) and ask before running. Bluetooth
  examples that another board can hear point to Devices; Deep sleep warns that the board drops off
  USB while it sleeps.
- Settings are saved per example in `state.json` (`upy.examples`), except passwords, which stay in
  memory.
- **OLED examples** (SSD1306 or SH1106 on I2C, 128x64 or 128x32) carry the same small driver between
  `# ── OLED driver` and `# ── end of the driver ──` (the firmware has none): a `framebuf.FrameBuffer`
  whose `show()` writes page by page (page addressing works on both chips; an SH1106's 128 columns
  start at column 2). `open_oled()` finds the screen at 0x3C or 0x3D, or says where it looked and
  what answered. Settings: pins, Driver, Height, Upside down. Stop clears the screen and turns it off.
- **Network check** (`netcheck.py`) runs `check()`: Wi-Fi, a ping to the router, DNS, a ping to the
  internet, HTTP and HTTPS, then one line each, ok or FAILED. Run leaves its functions at the board's
  prompt until a reset, for the Console or WebREPL: `curl(url)` prints the status line, the body as it
  arrives (whole by default; `show=N`, `headers=True`) and when DNS, connect, TLS and the first byte
  finished; `ping` (raw ICMP, or TCP connections where the firmware has none), `tcping`,
  `nslookup`, `wifi`. It runs `check()` only as `__main__`, so `from netcheck import *` only defines
  them. HTTPS doesn't check certificates (MicroPython's client default): it tests the connection.
- **Bluetooth keyboard and mouse** (`ble_keyboard.py`): the board as the host (central), HID over
  GATT. It scans for keyboards and mice in pairing mode (appearance or the HID service in the advert;
  a name filter is a setting), connects, pairs and bonds, finds the HID service, then either the boot
  protocol (Protocol Mode 0, the boot input and LED reports) or the report protocol (it reads and
  parses the report map: report IDs, modifier and key arrays, buttons, X / Y and the wheel in any bit
  size). Boot only when its reports cover the device: each one it lists can notify, and what it
  advertised being (keyboard, mouse) is among them. Keys are turned into characters with Shift and Caps Lock (which
  lights the keyboard's LED), held keys repeat, and lines typed show on the OLED and print over USB;
  the mouse moves a pointer and its clicks print. The bond keys and the devices paired before are
  kept in `/ble_hid.json` (the IRQ's secret events), so a keyboard that wakes reconnects without
  pairing again; Forget (a setting) clears them.
  - **A code to type.** Most keyboards want a passkey typed on them (MITM protection). The board
    says it can display (`io=0`, `mitm=False`), so such a keyboard gets Passkey Entry with the board
    showing six digits (on the OLED, big, and over USB), and the others still pair Just Works.
    - **Offered blind:** in the central role MicroPython 1.29 (and master) never passes
      `_IRQ_PASSKEY_ACTION` to Python (`extmod/nimble/modbluetooth_nimble.c`; micropython#17805).
      So `_pair` picks a code and offers it with `gap_passkey(conn, 3, code)` every 100 ms. NimBLE's
      `ble_sm_inject_io` refuses it (EINVAL; ENOENT without a procedure) until pairing reaches the
      confirm step, then takes it, and only then is the code shown. Just Works always refuses it.
    - **EALREADY, twice:** a keyboard that asks to pair (a Security Request) gets NimBLE pairing at
      once, so the example's own `gap_pair` raises EALREADY: that's fine, it's under way. And when
      pairing fails the keyboard hangs up, and `gap_disconnect` on a link already going raises
      EALREADY too. That used to replace the real reason in the message
      (`MX Keys Mini: [Errno 120] EALREADY`); cleanup now ignores it (`_hang_up`).
    - **IRQ data is borrowed.** On the ESP32 the handler runs in Bluetooth's own task, and the data
      tuple and its memoryviews are on that task's stack, valid only during the call. Every event is
      copied before it's queued, and `tuple(data)` isn't a copy (it returns the same tuple):
      `tuple(x for x in data)` is. A kept tuple crashed the board as soon as pairing got going
      (Guru Meditation, Instruction access fault).
    - **Descriptors:** `gattc_discover_descriptors` takes the characteristic's value handle; NimBLE
      looks after it. One past it skipped the CCCD and, with a single descriptor, gave EINVAL. A
      Bluetooth error names its step: `[Errno 22] EINVAL (while finding its keys and buttons)`.
    - **Starting Bluetooth.** `active(True)` restarts Bluetooth even when it's on (`mp_bluetooth_init`
      deinits first), and after a program has run that restart fails: EIO or ETIMEDOUT until a reset
      (the heap grows into the memory Bluetooth gave back, `MICROPY_GC_SPLIT_HEAP_AUTO`, and a Run's
      objects stay after Stop). So it's turned on only when it's off, and Stop leaves it on with
      `irq(None)` for the next run. The other Bluetooth examples and Devices › Scan skip the restart
      too. If it still fails, the message says to reset the board.
    - Verified on an ESP32-C3 with a Logitech MX Keys Mini: the code shown, typed, paired; typing
      arrives; Mini OS reconnects it bonded after a reset, without a code.
  - **Mice that don't say it all** (found with an ArcticFox-BTM, `testing/esp32-backups/probe-mouse-4.log`):
    - It listed a Boot Mouse report that can't notify next to a Boot Keyboard one that can, and kept
      sending its own report 1 after Protocol Mode 0. The boot protocol got only its keyboard part: it
      paired as "(keyboard)" and drew no pointer. Hence the boot rule above.
    - It keeps MTU 23, and `gattc_read` is one ATT read (MicroPython 1.29 has no long reads), so only
      22 bytes of its report map arrive. The parser leaves out a report it was cut in the middle of,
      unless its keys or X and Y were read.
    - Such a report's layout is guessed from what it sends: 8 bytes or more is a keyboard's (boot
      layout, unless it advertised being a mouse); 3 to 8 is a mouse's, in whichever usual layout
      (8 or 16 bits of buttons, X and Y in 8, 12 or 16 bits, a wheel) looks most like a mouse over its
      first 50 reports: small steps (capped, so a fast move doesn't outweigh the rest), five buttons
      at most. Shorter ones (media keys) are left out. Its 6-byte reports came out as buttons, 12-bit
      X and Y, wheel, pan.
    - Until its reports say, a device is what it advertised being, else what was saved; its reports
      then replace that. LED reports go to keyboards only.
  - **One of each:** it connects a keyboard and a mouse (or one device that is both). A device paired
    before is skipped only while everything it is (what was saved, plus what it advertises) is already
    connected, so a device once saved wrongly still comes back.
  - A failed connect comes back as a peripheral disconnect with address type 0xFF; IRQ data is copied
    before it's queued; `gattc_read` returns at most MTU-1 bytes, so the MTU is raised first.
- **USB keyboard and mouse** (`usb_keyboard.py`, ESP32-S3): the S3's own USB port (OTG) becomes a boot
  keyboard and a mouse with a wheel, through `machine.USBDevice` (MicroPython 1.24+), beside the built-in
  serial port (`BUILTIN_CDC` keeps the REPL there). The Workbench connects through the board's other port,
  the USB-to-serial chip's (UART0 has a REPL too), because the S3's port leaves and comes back when the
  interfaces are added.
  - Interfaces and endpoints start at the built-in driver's `itf_max` / `ep_max` (2 and 3: endpoints 0x83
    and 0x84); the configuration header's length and interface count are rewritten. The S3 has 4 IN
    endpoints besides EP0: CDC takes two, so keyboard and mouse take the rest (`MOUSE = False` frees one).
  - `control_xfer_cb` answers the report and HID descriptors, SET_IDLE / GET_IDLE, SET_PROTOCOL /
    GET_PROTOCOL (boot and report formats are the same here), GET_REPORT (nothing pressed) and SET_REPORT
    (the lights, read at the ACK stage: Caps Lock is printed). Anything else stalls.
  - One transfer per endpoint at a time (`submit_xfer` until `xfer_cb`), the buffer kept until then.
  - Lines from the Run box are typed in the US layout after `DELAY_S` (to click into another window),
    `{name}` / `{ctrl+name}` for other keys; never an Enter of its own, so text typed back into the
    Workbench's box can't loop. `/move`, `/click`, `/scroll`, `/circle` drive the mouse. Stop (`finally`)
    puts the built-in port back (`BUILTIN_DEFAULT`, its own descriptors).
  - The sim's `machine.USBDevice` (S2 / S3 only) is the computer: it enumerates, reads the descriptors,
    polls the endpoints, decodes the reports into `result["usb"]` (`typed`, `mouse`, `leds`), toggles Caps
    Lock's light as a computer does, and lists configurations a computer wouldn't take in `errors`.
    `UPY_SIM_USB=unplugged`: nothing on that port.
- **Wi-Fi keyboard** (`usb_keyboard_web.py`, ESP32-S3): the same USB keyboard and mouse (the block between
  `# ── The USB keyboard and mouse` and `# ── end of …` is copied from `usb_keyboard.py`; a unit test keeps them
  equal), driven from a page the board serves over Wi-Fi (it joins `WIFI_SSID`, or makes `ESP-Keyboard-xxxx`).
  - The page: a typing field whose changes are typed (a phone keyboard's autocorrect becomes Backspaces and
    the new text), a US keyboard with sticky modifiers (once, kept, off) and repeating ⌫ / arrows, Mac or PC
    shortcuts, and a touchpad (drag, tap, two-finger tap and scroll, buttons held for dragging). Narrow
    screens get symbol labels and the touchpad first.
  - It sends batches to `POST /api/in` (`[["k", mods, code], ["t", text], ["m", dx, dy], ["w", n],
    ["b", buttons], ["c", button]]`), one request at a time, moves added up meanwhile; `/api/state` every 3 s.
    Text is typed as it is (`{enter}` is text there); characters a US keyboard lacks are counted (`skipped`).
  - Only with the key: the address the board prints ends in `#<key>` (random unless `ACCESS_KEY` is set), and
    the page sends it with `X-WB: 1`, which another site can't send without a CORS preflight the board never
    answers. The page itself holds no key. Plain HTTP: the board's own WPA2 network is the default.
  - Tests: the unit test (requests through the sim) and `testing/scripts/test-wifi-keyboard-page.mjs` (the page
    against a fake board in Chromium, phone and computer screenshots in `testing/screenshots/wifi-keyboard-*`).
- **Mini OS** (`mini_os.py` and its `minios/` package, 12 files): a desktop on a 128x64 (or 128x32)
  OLED for a Bluetooth keyboard and mouse. The home screen is a grid of icons drawn with lines and
  shapes, three to a row, under a status bar (the app's name, K and M for the devices, Wi-Fi bars and
  the time). Apps have the whole screen, with no bar. A note (a message such as a pairing failure, an
  app's keys when it opens, a question such as "Delete boot.py? Y/N") covers the first lines, the bar
  too, whole (up to 4 lines), for 2 s plus 60 ms a character (at most 8 s). Apps: Python (a
  prompt: expressions, statements, blocks, history), Notes (`/notes/*.txt`, an editor Files also
  opens text files in), Files, Clock (seven-segment; NTP, or `date` over USB), Wi-Fi (scan, join with
  a password) and System (memory, storage, the chip's temperature, text size, brightness, screen
  saver, Forget, Restart). Each app is a module loaded when it opens and dropped from memory when it
  closes. (Paint and Snake were dropped in 1.1; a board that had them keeps the files, unused.)
  - **Two fonts** (`ui.py`): small, the default, is 3x5 letters in a 4x6 cell, 32 characters by 10
    lines (9 menu rows); big is framebuf's 8x8, 16 by 8. Apps lay out with `ui.CW`, `ui.CH` and
    `ui.ROW`, so either fits; System › Text or `font small|big` switches. The small font is three
    column bytes a letter (MONO_VLSB), blitted straight from `FONT` with a buffer tuple (MicroPython
    1.20 on; a palette draws it dark on a selected row). `testing/scripts/make-minios-font.py` holds the
    glyphs as text and prints `FONT` (`--check`, `--preview`).
  - **Deleting:** in Files and in Notes' list, D, Del or a right-click asks, and Y deletes; a folder
    goes with what's in it. Over USB, `rm PATH` does the same without asking (never `/minios`).
  - **Memory, the radios first:** `start()` (`__init__.py`, kept small) turns Wi-Fi and Bluetooth on
    before `system.py` and the rest load, and both stay on. MicroPython 1.29's heap grows into free
    memory as code compiles, by doubling or else by the largest free block, whole (64 KB to 160 KB
    while `hid.py` compiled, 42 KB of it in use after), so the radio that started second failed:
    "WiFi Out of Memory" on a scan, or Bluetooth's EIO. `wifi off` leaves the network and keeps
    Wi-Fi on.
  - **Memory for pairing:** with the radios on first, the heap still took all but 6 KB of what they
    had left (47 KB), and pairing a new keyboard failed at once: its key exchange needs that memory,
    so no code was ever shown (a bonded device reconnects without it). `start()` now parks a thread
    whose stack (16 KB, `RESERVE`) comes from that memory while `hid.py` (first, the biggest) and the
    rest compile, and lets it go before anything opens the screen or Bluetooth. Measured on a C3: 21 KB
    stays for the radios (largest block 13–15 KB, the same after every app has opened and a scan), and
    the MX Keys Mini paired with a code. Held longer, I2C found no screen; 24 KB left 0.4 KB while
    compiling. `status` shows it (`Memory: 50 KB free (radios: 20 KB)`), and a pairing that fails with
    under 8 KB in a block says Bluetooth is short of memory. Wi-Fi off frees only 1.7 KB (it keeps its
    buffers), so turning it off for a pairing wouldn't help. About 50 KB of Python heap stays free.
  - **The USB shell** (`shell.py`, `minios>`): `help`, `status`, `devices`, `only NAME`, `forget`,
    `wifi NETWORK PASSWORD` (a name with spaces in quotes), `wifi off`, `scan`, `tz +5:30`, `ntp`,
    `date [2027-01-31] 18:30` (local time, in the time zone), `ls [FOLDER]`, `rm PATH`, `open APP`,
    `home`, `font`, `contrast`, `saver`, `reboot`, `exit`, and `type`, where the terminal is the
    keyboard (arrows and Esc as escape sequences, Ctrl+letters, Ctrl-] stops). It reads stdin with
    `select.poll`, so it works in the Console and in the box under Run's output.
  - Settings and the Wi-Fi network stay in `/minios/config.json`; Bluetooth comes from the keyboard
    example's code (`minios/hid.py` holds the same block).

#### Web file manager (`web_files.py`)

Updates without USB, and without a restart: the board serves a page to any browser on its network
that lists its files (with free space), uploads (file picker or drop, into a chosen folder),
downloads and deletes, and has a Python terminal (WebREPL) with Run on each `.py` file.

- **Its own names:** all of it runs inside `_start()` (the settings come in as default arguments, the
  imports are local), so nothing that later runs in `__main__` (a Run, a Workbench snippet, code
  typed at the prompt) can replace a function the server calls. Only `web_stop` is left there.
- **In the background:** it starts its server and returns, so the REPL stays free and a program runs
  beside it as long as it waits now and then (`time.sleep`, asyncio). The server answers from a
  socket callback (`setsockopt(SOL_SOCKET, 20, cb)`), which MicroPython runs while the board waits.
  A second run replaces the first (keeping its key when `ACCESS_KEY` is empty); `web_stop()` ends
  it, stops WebREPL and puts Wi-Fi back as it was. The running copy keeps its stop function in
  `sys.modules["web_files_running"]`.
- **The network:** it joins `WIFI_SSID`, or makes its own network `ESP-Workbench-XXXX` (password
  `AP_PASSWORD`), and prints `Open http://<ip>/#<key>`. The page keeps the key from the address in
  `sessionStorage` and takes it out of the address bar.
- **The key:** `ACCESS_KEY` (4 to 9 characters, because it's also WebREPL's password), or a random
  8-hex one when empty. Every `/api/` call needs the key in `X-Key` and `X-WB: 1`. A custom header
  means a page on another site can't send the request without a CORS preflight, which the board
  never answers.
- **The terminal:** with `WEBREPL = True` it starts WebREPL on port 8266 with the key as its
  password, and the page connects to it (`/api/files` says which port in `repl`). A small VT100 (CR,
  LF, backspace, erase line, cursor left and right) draws what the board prints. Keys go as typed
  (arrows, Tab, Ctrl-letters); a multi-line paste goes through paste mode (Ctrl-E … Ctrl-D); a line
  field below is for phones. It reconnects after a dropped connection. ESP Workbench can connect to
  the same WebREPL (MicroPython › Wi-Fi…), but only one client at a time: close the page's terminal
  first.
- **Run** on a `.py` file interrupts what runs (Ctrl-C until the prompt), then runs
  `exec(open(path).read(), {"__name__": "__main__"})`, so a new upload runs at once without a
  restart. Stop sends Ctrl-C.
- **API:** `GET /api/files`, `GET|PUT|DELETE /api/file?path=…`, `POST /api/restart`. Paths are
  absolute, made of letters, digits and `._-`, at most 4 folders deep, with no `..` (400 otherwise).
  An upload needs a `Content-Length` that fits in free space less 8 KB (411 / 413), creates its
  folders, is written to `<path>.part` and renamed when complete, so a dropped connection leaves the
  old file. Deleting a folder works only when it's empty (409). Restart resets the board.
- To keep it at every start: save it on the board as `webfiles.py` and put `import webfiles` at the
  top of `main.py`, or Make it main.py and give your own program another name.
- It's plain HTTP and plain WebSocket: the key crosses the network readably, and whoever has it can
  change and run the board's code. It's for a network you trust, not for the internet.

## Radio

A radio, or a recording of one, and what can be done with the signal: a spectrum and a waterfall, four
tools (Listen, TV, Analyse, Record) and decoders that run all the time.

| Source | What it sends | Listen | TV | Analyse | Record |
|---|---|---|---|---|---|
| Any ESP32 with ESP-SDR | Snapshots of 0.2 to 1 ms with gaps between them | no: gaps | no | Wi-Fi, Bluetooth, Zigbee | yes, the snapshots |
| An ESP32-S3 on its own USB port | also a stream without gaps, 15.6 to 250 kS/s | narrow signals near 2.4 GHz | no | yes | yes |
| An RTL-SDR dongle | a stream, 24 to 1766 MHz, up to 3.2 MS/s | FM, air band, voice radio | analogue | yes | yes |
| A recording or an example | what it holds | yes | analogue | yes | |

Where the code is (all pure except the UI files, with their dependencies through `setDeps`):

| File | What it does |
|---|---|
| `radio.js` | The engine: sources, `Desk` (what happens to each block), `Tape`, `Speaker`, the player. |
| `demod.js`, `rds.js` | I/Q to 48 kHz sound: FM in stereo, narrow FM, AM, sidebands. A station's name and text. |
| `tv.js` | Analogue TV to a grey picture. |
| `recording.js` | SigMF, rtl_433's and gqrx's files, I/Q WAV: read and written. |
| `analyse.js` | What is in a recording. |
| `live.js` | The decoders that run while a radio runs. |
| `wifi.js`, `zigbee.js`, `btclassic.js`, `ais.js` | Decoders added to `ble.js`, `adsb.js` and `ook.js`. |
| `signals.js` | The example recordings, computed. Also the tests' transmitter. |
| `ui-radio.js`, `ui-radio-plot.js`, `ui-radio-tools.js` | The tab, the spectrum and waterfall, the tools' panels. |

A source hands over blocks `{ iq, fs, hz, time, gap }`. `gap` says samples are missing before the block,
so sound, TV and the decoders start afresh there instead of joining what doesn't belong together.

### ESP-SDR

ESPARGOS' esp-sdr firmware turns an ESP32's Wi-Fi radio into an I/Q receiver near 2.4 GHz (5 GHz on
a C5). The board does no signal processing: it sends snapshots, and everything else runs in the
browser. It's a different firmware from MicroPython; flashing one replaces the other.

- **Installing it:** ESPARGOS' web flasher (https://espargos.net/espsdr/app/flash.html), linked under
  the ESP-SDR / RTL-SDR switch at all times. When Start gets no answer to SYNC, the tab also says so,
  with a button that frees the port and opens the flasher in a new tab. A merged ESP-SDR `.bin` can
  also be written in the Flash tab at 0x0.
- **Protocol** (`espsdr.js`): ASCII command lines, one reply line each, errors start with `ERR`.
  `SYNC <decimal nonce>`, `INFO` (`C3SDR 6 burst <n>`), `CAPS`, `VERSION?`, `RANGE?`, `LIMITS?`
  (JSON), `TRANSPORT?`, `FREQ <MHz>`, `GAIN HARDWARE | MANUAL <i>`, `BANDWIDTH`, `LPF AUTO`,
  `RELEASE`. A capture, `CAP16 <n> <rate code>` (8-bit) or `CAP20` (10-bit), answers
  `DATA <n> <crc32 hex> <µs>` and then the samples. A damaged one is taken again (see "Lost on the way").
- **Numbers:** the firmware reads them with `%u` / `%llu` and refuses anything after the digits. So
  the SYNC nonce is decimal, and FREQ is rounded to RANGE's step (1 MHz). A hex nonce or
  `FREQ 2426.5` gets `ERR command`. These formats were checked against the strings in a real
  ESP32-C3 image.
- **Sample rates:** the C3 offers 80, 40 and 16 MS/s. `pickRate` takes the slowest supported
  rate that is at least the preset's, so BLE (8 MS/s wanted) captures at 16 MS/s and the tab says so.

- **Presets:** the BLE presets tune 2 MHz above their channel (2404, 2428, 2482). Version 1.0 tuned
  onto the channel itself; a saved frequency from then (2402, 2426, 2480) moves to its preset.
- **Without gaps (S3 only):** an ESP32-S3 on its own USB port, with a firmware that knows `FOFS`, also
  offers 250, 125, 62.5, 31.25 and 15.625 kS/s. Through a UART adapter it refuses (`ERR transport`),
  and the tab says to use the other port.
  - The commands: `FOFS <kHz>`, `FREQ <MHz - 4>`, `IQS 0 <decimation> <bits> 6 <shift> 2`. The
    receiver tunes 4 MHz below and moves the slice up digitally, away from its own spike in the middle.
  - Frames start with `IQS1` and carry a number, the index of their first sample and a CRC-32
    (`IqsParser`). A missing or damaged frame becomes a gap of the right length, counted beside the
    frame rate. Any byte stops the stream; what's under way is read until `IQSEND`.
  - 8-bit streams use a shift of 5: the radio's full range (7) would leave quiet signals below the
    smallest step.
  - Written from ESPARGOS' published protocol. On a real S3 (2026-12-29): the true pace at all five rates,
    tuning in about 0.1 s, sound without a break, recordings in one piece.
- **Gain:** on an S3, Automatic means a fixed 65 of 82 up to 16 MS/s and for the stream, and the tab says so.
  - The radio's own control is made for Wi-Fi. While something else that's strong sends, it starts over
    every 13 µs and clips a bit or two each time, which no decoder can bring back.
  - Measured with a second board sending numbered adverts beside the first: the radio's control read 0 of about
    30 that were whole, the fixed gain 57 of 57. It hears weak senders as well: 35 adverts in 1,000 snapshots of
    a flat instead of 24. 35 to 50 and 75 to 82 were worse.
  - The radio's control stays where Wi-Fi is read: above 16 MS/s, and at any rate on a Wi-Fi channel. A sender that
    close overloads a fixed gain, and frames at 2 Mbit/s break then (10 of 23 right; 17 of 17 with the radio's).
  - Chips nobody measured keep it too. The radio gets its gain back when it stops.
- **Receive filter:** `BANDWIDTH` follows the sample rate (16 MS/s: 16 MHz). Left alone the chip takes 20 MHz
  or more, and what doesn't fit folds into the picture.
- **Lost on the way:** Chrome on a Mac loses a few bytes four to six times a second, whatever the rate. It opens a
  port so that macOS keeps only 1,024 bytes waiting and drops the rest, and a page can't change that. Python reads
  the same board almost without loss.
  - About one snapshot in five comes damaged: after 80 ms of silence and a SYNC it's taken again. Only after
    six in a row do snapshots get half as long (a packet needs its full length), and longer again later.
  - 1 to 4 % of a stream is missing. The gaps keep their length, so time stays right, and recordings mark
    them as annotations.

### The band strip

Above the spectrum, in rows: BLE advertising channels and allocations, Wi-Fi, 802.15.4, with row
titles in the gutter. Every label sits on its channel's centre (`dsp.bands` gives `c`), placed only
where it doesn't run into another, in order: BLE advertising, Wi-Fi 1 / 6 / 11 / 14 (drawn as their
20 MHz bars), 802.15.4, the other Wi-Fi channels (their number only). A channel without room for a
label still gets a tick at its centre. 2.4 GHz Wi-Fi channel n is centred on 2407 + 5n MHz (14:
2484); version 1.0 drew each label at its bar's left edge, 10 MHz low. The hover readout
(`dsp.describe`) names the nearest Wi-Fi channel and the BLE / 802.15.4 channel under the pointer.

### RTL-SDR

`@jtarrio/webrtlsdr` 3.0.7's RTL2832U driver (R820T / R828D tuners), bundled into one file with
SRI. Blocks are 65,536 samples. Several reads are always under way (`rtlStream`), so nothing is lost
between them, and samples from before a retune are never shown as the new frequency.

### Decoders

- **Bluetooth LE advertising** on channels 37–39, when one is inside the span
  (`ble.demodulateSpan`). The steps:
  - ESP-SDR snapshots have their DC offset subtracted first (`dsp.removeDc`).
  - Each channel is shifted to 0 Hz and low-passed to ±0.75 MHz (`dsp.lowpass`), then decimated to
    about 8 MS/s.
  - Then GFSK demodulation, the access address, dewhitening and the CRC (`ble.js`). The sender's carrier is
    measured (real ones are up to 150 kHz off), and each bit is read together with the two on either side.
  - **Why:** a real C3's snapshot has a spike at its center as tall as any signal (LO leakage).
    Without the filter, the discriminator reads that spike, and every Wi-Fi burst in the 16 MHz
    capture, as phase. For the same reason the BLE presets tune 2 MHz above their channel.
  - **On real boards:** snapshots are about 1 ms (16,380 samples at 16 MS/s), 13 to 16 a second, so the
    radio listens 1 to 2% of the time and catches about one advert in a hundred: two or three in ten
    seconds in a flat with a few phones about. Weak senders often fail the CRC; those rows are marked red.
- **ADS-B** at 1090 MHz with a 2 MS/s rate: Mode S frames, CRC, a tracker with CPR positions
  (`adsb.js`).
- **On-off keyed remotes and sensors** below 1 GHz: 0.5 s windows that overlap by 0.2 s; pulse-width or
  pulse-distance bits (`ook.js`). EV1527 / PT2262 remotes are read as address and key, Nexus
  thermometers and their many relabelled kin as temperature, humidity and channel. Repeats within
  1.5 s are counted once. A code still being sent at the end of a window waits for the next one,
  which has its repeats too.
- **Wi-Fi** in snapshots (`wifi.js`): 802.11b at 1 and 2 Mbit/s from 11 MS/s up, which is how 2.4 GHz
  access points send their beacons, and 802.11a/g at all eight speeds from 20 MS/s. Newer frames
  (n, ac, ax) are told by their headers and not read further. Only what nobody encrypts is shown:
  names, addresses, frame types.
- **Zigbee, Thread** (802.15.4, `zigbee.js`): addresses and network. **Bluetooth Classic**
  (`btclassic.js`): the sync word names the connection; nothing that's sent is read.
- **Ships** (AIS, `ais.js`) around 162 MHz, both channels at once, from 200 kS/s.

Heard lists what was decoded, refreshed every 500 ms. A click on the spectrum tunes there, or moves
what you listen to.

### Listen

`Receiver` (`demod.js`) turns one channel of a stream into 48 kHz sound: FM (stereo when the 19 kHz pilot
is there, with RDS), NFM, AM, USB, LSB, each with its widths. The mode follows the frequency
(`modeAt`). Every filter keeps its state between blocks, so the joins don't click.

- **Two clocks:** a radio's clock and the sound card's differ a little. `Speaker` keeps a quarter of a
  second of sound ahead and makes it up to 0.3% faster or slower to stay there.
- **Squelch** is the knob on the level bar. Sound records what you hear as a stereo WAV.
- Snapshots have no sound in them: they cover about 1% of the time. The bar says so, and offers the
  S3's stream where there is one.

### Recording and recordings

- **Record** writes the samples as they come, as SigMF (`NAME.sigmf-data` and `NAME.sigmf-meta`), which
  other radio tools open too. Gaps and snapshots become captures with their own start, frequency and
  time. Changing the sample rate ends the recording.
- **Where:** Object Storage, bucket `radio` (`/mnt/objects/radio`), written while it runs, so its length is
  up to the disk (2.4 MS/s is 4.8 MB a second). Without Object Storage it's `~/Radio`, 100 MB at most.
- **Source › Recording** plays a file at its own pace, with a transport, and everything works on it as on a
  radio. It opens SigMF, `.cu8 .cs8 .cs16 .cf32`, gqrx's raw files and I/Q WAVs. Rate and frequency come from
  the file, else from its name, else a small form asks. For files of bare samples they can be changed.
- **Examples** are computed by the app (an FM station, a TV test picture, remotes at 433 MHz, the 2.4 GHz
  band), so every tool can be tried without a radio. Their names and addresses are made up.

### Analyse

Looks at a recording, at the last 5 seconds of a stream, or at 50 snapshots at each of two rates (16 MS/s
for Bluetooth and Zigbee, 40 MS/s for Wi-Fi). It finds the signals, tries the protocols that could fit each
one, and gives a card per signal:

- **Decoded:** its data was read, mostly with a right check sum. **Recognised:** what kind of signal
  it is, not what it says. **Unknown:** where and how it sends, with what was tried and why each
  didn't fit. Each card says how it's known, and its number is on the spectrum.
- **Below 2.4 GHz** (`narrow`): FM stations with their name, AM and narrow FM, analogue TV, digital TV and
  radio (by the length of their symbols, even when only a slice was recorded), LoRa (by its sweeps),
  on-off keyed codes, FSK bursts with their bit rate and first bits, aircraft, ships.
- **2.4 and 5 GHz snapshots** (`wideband`): Wi-Fi networks, Bluetooth LE adverts, Zigbee, Bluetooth Classic,
  packets inside Bluetooth connections. Boards that talk over ESP-NOW are named one by one.
- **One card for one thing**, also when both looks heard it, or when it hops: "3 channels from 2424 to 2432 MHz".
- **What isn't a signal of its own** is left out: a strong signal's spill and mirror images, the click
  heard on other channels as it switches on or off, and thin lines that never stop (mostly the
  receiver's own). The panel says when it left something out, except for clicks.
- **A packet can be longer than the snapshot** (at 40 MS/s one lasts 0.2 to 0.4 ms, an advert up to 0.4 ms).
  It then fills most of the snapshot and passes for a steady signal; `look` notes when each steady range
  starts and ends to tell the two apart. Such adverts are counted as "cut off", and those the radio's
  automatic gain clipped as "spoiled" (`jumpy`).
- Add to Packets hands over what was decoded, and Wi-Fi networks go to Devices. Copy gives the report as text.

### TV

`TvReceiver` (`tv.js`) finds the 64 µs (PAL, SECAM) or 63.6 µs (NTSC) rhythm of the lines, locks onto the
sync pulses and the field sync, and draws the picture line by line onto a canvas, in black and white.
2.4 MHz of a 5 MHz picture is about 120 points a line, and colour lies outside it. Channel lists cover
PAL B/G (India, most of Europe, Africa, Australia) and NTSC M (the Americas); the sound is a click away.
Save picture writes a 4:3 PNG.

- **Only analogue TV.** Digital channels (DVB-T/T2, ATSC, ISDB-T) are 6 to 8 MHz wide, more than a dongle
  receives at once. Analyse still recognises them. An ESP can't receive TV at all: its radio starts at
  about 1.8 GHz and its stream is 250 kS/s.
- What there is to see: old consoles, VCRs and RF modulators, and the few analogue transmitters left.

### Several boards

Each board gets its own Radio tab, side by side, and all feed the same Packets and Devices. So three
boards can hold BLE channels 37, 38 and 39 at once, or cover more of the time (snapshots catch about 1% of it
per board). A second board running MicroPython can send a known signal to test the first. Boards can't be
joined into one wider receiver or a direction finder: their clocks aren't locked to each other.

## Devices

Turns what the air carries into a list of devices, the way ESPsoup does on its ESP32-C5 boards.
Everything heard goes into one `Inventory` on the window (`Sightings` in `main.js`), whether or not
the tab is open:

- **A scanning board.** Scan beside a board running MicroPython runs `scanner.js`'s script through
  the raw REPL (`device.exclusive('Scanner')`, so the Console waits). The board's own controller
  hears every advert on the three advertising channels, which a 1 ms ESP-SDR snapshot doesn't (about
  1% of adverts). It prints `B <addr_type> <addr> <adv_type> <rssi> <data>` per advert or scan
  response, at most once a second per sender and advert type unless the data changes, and
  `W <ssid> <bssid> <channel> <rssi> <security> <hidden>` per Wi-Fi network every 10–60 s. Stop is
  Ctrl-C; the script stops scanning in `finally` and turns Bluetooth and Wi-Fi off again if it turned
  them on. A board that doesn't answer as MicroPython gets buttons for Radio and Flash. Adverts also
  go to Packets (link type 251, plain LE link layer, rebuilt with their CRC; `ble.scanner` names the
  board) unless that option is off.
- **Radio.** Every live packet a decoder adds (`Capture.add` → `Sightings.record`): ESP-SDR adverts,
  RTL-SDR aircraft and remotes, with `rec.source` naming the radio.

**Identifying** (`identify.js`, pure, unit-tested). An advert's AD structures, or a scan result,
become `{ kind, address, addressType, name, vendor, vendorFrom, type, model, tracker, readings,
facts, stableId }`:

- **Trackers** (formats from SEEMOO's AirGuard): Apple Find My (status bits: AirTag, Find My
  accessory, AirPods; the long payload means away from its owner; battery), Google Find My Device
  (Eddystone frame 0x40 / 0x41, phone or tag from the flags), Samsung SmartTag (FD5A), Tile
  (FEED / FEEC), Chipolo (FE33), Pebblebee (FA25). Galaxy phones' FD69 is a phone, not a tracker.
- **Decoded payloads:** iBeacon, Eddystone UID / URL / TLM, BTHome v2, Ruuvi format 5, Xiaomi
  MiBeacon (unencrypted), the ATC / pvvx thermometer firmware (0x181A), Govee H5075. Readings come
  out as `{label, value, unit}`.
- **Kind:** Apple Continuity types (AirPods, AirPlay, Watch, Nearby / Handoff), Microsoft Swift
  Pair and CDP, Fast Pair, Exposure Notification, Remote ID, GAP Appearance, then the name. A decoded
  format beats the appearance, which beats a name.
- **Maker:** the Bluetooth SIG company id, then the owner of a member service UUID, then (public
  addresses only) the IEEE MAC registry. Random and locally administered addresses have no maker by
  address. An iBeacon isn't called Apple.
- **Wi-Fi:** the BSSID's maker or "private address", phone hotspots, Wi-Fi Direct, devices in setup
  mode (ESP_, Tasmota, Shelly…), security names.
- **Name tables:** `docs/public/vendor/idtables/<date>/` holds `bt.json` (companies, member UUIDs,
  services, appearance names) and `oui.txt` (MA-L / MA-M / MA-S blocks), built by
  `scripts/vendor-id-tables.mjs` from the Bluetooth SIG's assigned numbers and Wireshark's copy of
  the IEEE registry. They load once, SRI-checked (`ID_TABLES` in `main.js`), when Devices first opens,
  and then everything heard so far is identified again from its last raw advert.

**Devices** (`inventory.js`, pure, unit-tested): one entry per `stableId` (a Find My key, an iBeacon's
UUID / major / minor, a Ruuvi's MAC, a Wi-Fi BSSID, an aircraft's ICAO address) or else kind and
address. It keeps the surest kind, the latest name, readings and facts, first / last seen, the
sighting count, signal history (a point a second, ten minutes), and which board heard it. At most
3,000 devices; the least recently seen go first, never a flagged tracker.

**Trackers that follow you:** a tracker away from its owner is flagged once it has at least 3
sightings (at most one a minute) whose first and last are 30 minutes apart (150 for Apple's network,
whose keys change daily) within 24 hours: AirGuard's rule. The flag is a banner and a toast. "It's
mine" (or Mark as mine) silences it; the Mine list is saved.

**The view:** sources with Scan / Stop and their counts, scan options, kind chips with counts, "only
heard in the last minute", "hide mine", sort; a search box, the list (icon, name, badges, readings,
signal bars, sparkline, last seen, count, heard by), and details: readings, a signal chart with a
hover readout, everything identify found, the raw advert, Show packets (sets the Packets filter to
its addresses), Forget. Export writes CSV (every cell quoted; a cell that starts like a formula gets
a `'`) or JSON. Closing the tab while a board scans asks first, then stops it.

## Packets

A virtualized list (22 px rows) with incremental filtering, a details tree and a hex dump linked both
ways (a node highlights its bytes, a byte selects its innermost node), and an Endpoints view, which
filters on the endpoint clicked.

- **Display filters** (`filter.js`): Wireshark's syntax (`ble.name == "Tag" && ble.crc_ok == true`,
  `adsb.callsign == KLM1023 || ook.ev1527.key`, `frame.src`, `contains`, `matches`). Parsed into a
  tree and evaluated, never `eval`'d. An error names its position.
- **Files** (`pcap.js`): pcapng, with BLE as link type 256 (LE link layer with a pseudo-header), Wi-Fi
  as 127 (radiotap), 802.15.4 as 195 / 230 (with and without the check sum), and Mode S / OOK / AIS /
  Bluetooth Classic sync words as the user link types 147 to 150. Reading is capped (200,000 packets, 64 KB each). Save writes every packet; Save
  displayed writes only what the filter shows. `testing/scripts/check-esp-workbench-pcap.mjs`
  checks a saved file with tshark when it's installed.

## Saved state

`~/.local/share/esp-workbench/state.json`: the panes (`layout`, devices by their place in
`devices`), Flash options, the MicroPython tab (`upy`: project folder, Project or Examples, the
selected example and examples' settings without passwords), Radio settings, Devices' options and
Mine list (`devicesView`), and the last WebREPL address (`webrepl`: host, port, relay port; never the
password). Patches from several tabs within 300 ms are written together. `devices` holds a key per connected
port, `<usb vendor>:<product>#<n>` (the nth allowed port with those ids), since Web Serial gives no
serial numbers. On open, the app takes those ports back from `navigator.serial.getPorts()` (the ones
the user already allowed; no chooser) and puts the saved tabs on them. Tabs of a board that didn't
come back are dropped. Without a saved list it takes the port when exactly one is allowed, and
opens on the Console. Boards over Wi-Fi aren't in `devices`, and their tabs aren't saved.

## Security

- **Devices:** Web Serial and WebUSB need the user to pick each device in the browser's own chooser.
  A board over Wi-Fi needs its address and WebREPL password, typed by the user; the password is never
  saved. Addresses are checked (a host name or IPv4 address, a port 1–65535) and only become a
  `ws://` URL.
- **The relay** listens on 127.0.0.1, serves only the origins it was started with, and forwards only
  to local-network IPv4 addresses, so a web page can't use it to reach the internet or this computer's
  own services. It's a separate script the user runs; the app never starts it.
- **Vendored code:** esptool-js, the RTL-SDR driver and the MicroPython images are vendored and
  integrity-checked by `scripts/vendor-esp-workbench.mjs` (run it after a bump, then paste its
  constants into `main.js`). xterm.js comes from unpkg with SRI.
- **Data:** firmware files are only written to the board, never run here. Manifests, build files,
  pcapng files and radio data are parsed as data with caps. Board output reaches the DOM as text.
- **Off the air:** names, SSIDs, station texts and payloads are text in the DOM and quoted in CSV. The
  decoders check every length before they read. Recordings are files like any other: sizes, rates and
  counts are checked, and a recording's text file is parsed as JSON with caps. The scanner
  script is built from clamped numbers only; its output is parsed line by line with fixed formats and
  caps (`scanner.parseLine`).
- **Examples:** the index is checked (`examples.checkIndex`: ids, `<id>.py` file names, known kinds,
  capped strings) and settings only replace their own line with a checked literal. Example code is
  only sent to the board, never run here. The web file manager's page runs on the board's own
  origin, never in the OS. It asks for a key and a custom header on every call and refuses paths
  outside its rules (see above). Its key is also WebREPL's password, so it guards running code too.
- **Links:** the ESP-SDR flasher opens with `noopener,noreferrer`.
- **Backups:** a flash backup can hold Wi-Fi credentials. The tests keep theirs in the git-ignored
  `testing/esp32-backups/`.

## Tests

- **Unit:** `testing/unit/esp-workbench.test.ts` covers firmware parsing, the ESP-SDR protocol (with
  the firmware's strict number formats), DSP, the decoders (modulated test signals), pcapng round
  trips, filters, the serial link and the raw REPL, the panes, and Devices: identify (crafted adverts
  for every tracker and sensor format, Ruuvi's own test vector, hostile adverts), the inventory
  (merging, rotating trackers, the follow rule, late reports, CSV), the scanner script and its lines,
  and the examples: the index (every file listed and in the registry), setting lines on every chip,
  value checks, the highlighter, a `python3` compile of each example (also with odd settings), and a
  run of each under CPython with stand-ins for the MicroPython modules
  (`testing/scripts/lib/micropython-sim.py`: a virtual clock, Stop after a number of waits). The
  Bluetooth examples' adverts go through `identify.js` (BTHome reading and button, iBeacon,
  Eddystone URL and UID, the Nordic UART service). The sim can also hand a list of raw HTTP
  requests to `socket.accept()`; the web file manager is driven through upload, list, download,
  delete, restart and every refusal (wrong key, missing header, `..`, odd names, no length, too
  large, a broken upload, deleting a folder that isn't empty), from the background (requests reach
  the socket callback after the example returns), with a stand-in `webrepl` module; a second run
  replaces the first, `web_stop()`, and the key's length rules. The python parts are skipped without
  `python3`.
- **Unit, Wi-Fi:** `webrepl.js` against a fake WebSocket: address, port and password checks, local
  and loopback addresses, when the relay is needed, pieces on character boundaries, logging in, keys
  and output both ways, long writes in pieces, the board hanging up, a refused password, nothing
  there, no answer. The fake board answers raw-paste as an ESP32 does, and the fake WebSocket fails
  the connection on a text frame that isn't UTF-8, as Chrome does. MicroPython runs over it without
  raw-paste: long code with two-, three- and four-byte characters is staged and runs joined, short
  code goes as it is, every frame fits the board's buffer, and files write and read back. The
  board's notice about a client it turned away, frame by frame as a real ESP32 sent it, is taken out
  wherever it lands, and a write survives knocks before `OK` and inside replies (without the filter
  that test fails with "The board didn't accept the code").
- **Unit, examples (OLED):** the simulator's OLED decodes the driver's commands and data into its RAM
  and keeps a picture each time time passes; `framebuf` draws with MicroPython's own 8x8 font. For
  each example, as SSD1306, SH1106 and 128x32 upside down: the right init, the picture inside the
  panel's window and nothing outside it, the screen blank and off after Stop, no text off the screen;
  the driver block is the same in all three (and in the Bluetooth keyboard example and Mini OS).
  `debug-oled-examples.py` draws what they show as PNGs (any example: `mini_os --stdin 'open
  snake\r' --keys '{UP}' --mouse ''`, `--print files`; the pairing code: `ble_keyboard --keyboard
  passkey --steps 200`).
- **Unit, examples (Bluetooth keyboard):** the simulator plays the central's side of NimBLE as the
  real board showed it (IRQ data that goes stale after the handler, `tuple(t) is t`, the descriptor
  range starting after the value handle, EINVAL when it's empty): a
  keyboard in pairing mode (boot protocol), a mouse (a report map with 16-bit X / Y, its name in the
  advert) and a beacon to ignore. Pairing writes the keys through the IRQ's secret events; the
  keyboard types a script, sleeps, wakes and comes back. Checked: lines typed, Caps Lock and its LED
  report, a held key repeating, too many keys at once ignored, F5 and Ctrl+C named, clicks where the
  pointer is (16-bit moves clamped), reconnecting without pairing again, the store, the report-map
  parser (a map cut short) and Forget. `UPY_SIM_KEYBOARD=passkey` makes the keyboard a MITM one that
  asks to pair when it connects, as real ones do: the code offered blind is taken once pairing reaches
  that step (`ble.passkeys`), shown at 64 and 32 px, and the keyboard pairs and comes back bonded.
  `passkey-wrong` types another code (the message says so, not EALREADY), and a board saying it can't
  show one (`io=3`) is refused. `UPY_SIM_MOUSE_KIND=quirky` makes the mouse like the ArcticFox
  (MTU 23, the Boot Mouse report that can't notify, Protocol Mode ignored, 12-bit moves): it must pair
  as a mouse and click where the regular one does. `UPY_SIM_BLE_ON=1` starts with Bluetooth on, as a
  Run before left it; `BLE()` is one object and `active(True)` on it raises ETIMEDOUT, as the board's
  restart does. Also checked: the layout guess on reports recorded off the real mouse, maps cut short,
  and a mouse saved as a keyboard coming back while a keyboard is connected. The Bluetooth part is
  the same block as in `minios/hid.py`.
- **Unit, examples (Mini OS):** `UPY_SIM_BOARD` puts the package on the board, `UPY_SIM_STDIN` types
  on the USB terminal, `UPY_SIM_KEYS` and `UPY_SIM_MOUSE` replace the keyboard's and the mouse's
  scripts. Checked: the shell (help, a wrong app, the time zone saved, status and devices once both
  are paired, Wi-Fi joined and saved), scans with `UPY_SIM_WIFI_MEM=late` (Wi-Fi turned on while
  Bluetooth is on fails, as on the real C3; the test fails if `start()` doesn't turn Wi-Fi on first),
  pairing with `UPY_SIM_RADIO_MEM=tight` (the C3's measured memory outside the heap: a 16 KB reserve
  held and let go, the keyboard paired with a code, `status` showing the radios' memory; without the
  reserve, or never let go, the pairing fails at once as "short of memory"), messages shown whole on
  the home screen,
  `date` (the time zone, the time only, a wrong date), `ls` and `rm`, Python's results, a note typed
  and saved by Esc, type mode from the terminal (Enter, letters, a lone Esc, Ctrl-]), deleting in Files
  (D, N keeps it, D and Y), the font setting, and every app at both heights in both fonts with no text
  off the screen (the sim records the small font's text through `framebuf.sim_text`).
- **Real board, Bluetooth keyboard:** `.venv/bin/python testing/scripts/test-ble-keyboard-board.py <port>
  [seconds] [--until TEXT]` runs `ble_keyboard.py` from RAM and streams what the board prints while
  someone pairs (types the code from the OLED) and types; `--no-screen` leaves a loose OLED out,
  `--main` runs the board's own `main.py`, `--reset` resets the board and watches its boot. It fails on
  a Guru Meditation and stops the board's `main.py` after the reboot. `board-sync.py <port> --example
  mini_os` puts a package on the board like the Workbench's sync (SHA-256, `.wbpart`, a backup of what
  it replaces in `testing/esp32-backups/`; `--remove PATH` backs up and deletes a file the package no
  longer has); `board-stop.py`, `board-reset-to-repl.py` (Ctrl-C while it
  boots, before `main.py` gets far), `probe-ble-active.py [--cycle]` and `probe-i2c.py` (line levels, a
  scan, bus recovery) help when something's off. `probe-idf-heap.py <port> [--reset]` stops a running
  program and prints the memory outside the Python heap (what the radios have) and the heap;
  `probe-minios-reserve.py <port> [RESERVE ...]` loads Mini OS from a fresh reset with and without a
  reserve (needs a board whose `main.py` doesn't start Mini OS: a C3 drops the Ctrl-C sent while it
  resets). `board-shell.py <port> devices status` types lines into
  a running Mini OS's shell without stopping it. `probe-hid-device.py <port> NAME [seconds]` stops Mini
  OS, connects only that device (bonded or in pairing mode) and prints what the board hears, its HID
  characteristics, the MTU, the report map, the subscriptions and its raw reports; it saves nothing and
  resets the board after.
- **Real board, OLED:** `.venv/bin/python testing/scripts/test-oled-board.py <port> [seconds]` scans I2C,
  runs each OLED example from RAM (raw-paste) and stops it; watch the screen. It writes no files.
- **Unit, examples (Network check):** the simulator's small internet (join HomeNet; DNS, pings,
  pages over HTTP and HTTPS in 61-byte pieces). Off a network every step fails at once and says why;
  joined, all six pass; at the prompt `curl` prints the whole page exactly, characters split across
  pieces included, then the timings; `show`, headers, a redirect, a timeout, a refused port and an
  unknown name; importing it runs nothing. `check-upy-netcheck.py` runs the same file under CPython
  against the real network (MicroPython's names patched in).
- **Unit, examples:** WebREPL under the simulator makes its network and starts WebREPL with the
  password and port from its settings, refuses a password outside 4 to 9 characters, and stops with
  an error, WebREPL not started, when it can't join a network.
- **Unit, MicroPython:** every snippet compiles and leaves no names in `__main__` but `_wb_` ones
  (checked with Python's `ast`); a write cut short leaves the old file and no piece file; the Web file
  manager under the simulator still serves its files after `__main__`'s names (`walk`, `handle`,
  `os`, `json`, …) are replaced.
- **Unit, Radio:** `testing/unit/esp-radio.test.ts`. The signals are made in the test with seeded noise
  (`signals.js` and the decoders' own `modulate`): sound (pitch, stereo ears apart, RDS, any block size,
  a changing clock), TV in both line standards, with noise, and noise alone, every recording format and damaged files, Wi-Fi at every speed, Zigbee, sync words from the Bluetooth
  specification, an AIS message from gpsd's documentation, Analyse on all of these (cut-off adverts,
  clicks, thin lines, what never stops), the S3's stream in odd pieces with lost and damaged frames,
  and the engine (gaps, pace, free names, retuning).
- **Real recordings, by hand:** `node testing/scripts/debug-radio-file.mjs listen|analyse|tv|waterfall
  <file>` runs the same modules on an I/Q file in Node. Checked that way: an FM station with RDS,
  802.11a and n captures, 18 of rtl_433's test files. None of them are in the repo.
- **Browser, Radio:** `testing/scripts/test-esp-radio.mjs [examples] [rtl] [esp] [files]`, all four parts at
  once without one. It uses the fakes below and hears what the page plays by wrapping
  `AudioBuffer.copyToChannel`: the tone in each ear, the station's name, the WAV, the locked picture,
  a recording compared with every block the dongle sent (by CRC-32), an S3's stream with lost
  frames, broken files, a small window.
- **Real board, Radio:** an ESP32-S3 that already runs ESP-SDR. Radio commands only, nothing is written to it:
  ```
  ESP_PORT=<port> BASE_URL=http://localhost:8090 node testing/scripts/test-esp-radio-hw.mjs [stream] [snapshots] [analyse] [sender]
  ```
  - Chromium's own Web Serial opens the port (`lib/web-serial-profile.mjs` allows it in a throw-away profile), so the
    bytes take the way they take for a user. It refuses to start while another program has the port open.
  - **`sender`**, with `SENDER_PORT=<port>`: a second board running MicroPython sends numbered adverts and ESP-NOW
    frames from its memory (`send-test-signals.py`), and the test counts how many of those that were whole in a
    snapshot were read, at five Wi-Fi speeds and on each advertising channel. Then Analyse has to name the
    sender, and Listen to hear 40 beats a second for 40 adverts a second. In parts: `sender-ble`, `sender-wifi`,
    `sender-tools`, under a minute each.
  - On two S3 boards side by side (2026-12-29): 45 of about 55 adverts, 61 of about 71 Wi-Fi frames, no wrong
    number. The sender sends at irregular moments: at a steady pace it fell into step with the snapshots, which then
    missed (or hit) everything.
  - What's heard belongs to other people: it prints kinds and counts only. Recordings go to
    `testing/.cache/radio-hw/` (git-ignored).
  - Without a browser: `record-espsdr.py <port> <name>:<MHz>:<MS/s>:<count>[:gain[:bandwidth]]` records snapshots
    (compare gains and filters with it), `probe-espsdr-stream.py <port>` measures the stream.
- **Browser, fake devices:** `testing/scripts/test-esp-workbench.mjs`. It runs against
  `testing/scripts/lib/fake-esp-devices.js`, an init script that replaces `navigator.serial` and
  stubs WebUSB with:
  - an ESP32-C3 on a CP2102: ROM and stub commands, flash, MicroPython REPL emulation;
  - an ESP-SDR that replies like the real firmware (`sdrChip: 'S3'` for the one with a stream, fed by
    `iqsSamples`; `iqsDrop` loses frames; `sdrUart: true` is its other port);
  - an RTL-SDR fed by a hook, which answers reads in order and in real time.
  `window.__fakeEsp` exposes the devices and a log. The test also runs three boards at once: a
  second board's own console, a split with the third board's Radio running beside it, a tab dragged
  between panes without restarting (`DragEvent`s with a shared `DataTransfer`), the sash, closing
  panes and disconnecting boards. Then Devices: a MicroPython board scans what's in
  `window.__fakeEsp.air` (the fake knows the script by its first line), the rows are checked (AirTag
  away from its owner, thermometer readings, a name from a scan response, a maker from the IEEE
  registry), then kinds, search, details, a tracker alert (sightings with earlier times), Mine,
  export, Show packets, the ESP-SDR board's no-REPL hint, and closing while scanning. The
  MicroPython examples: chip-aware settings, a refused value, Run on board, a line typed to it (the
  fake answers stdin lines with "got …") and Stop, Make it main.py, Add to project, Mini OS's 12 files
  put on the board before it runs (none sent again on the second run) and copied by Add to project,
  search, and settings saved without the password. Over Wi-Fi: the fake also
  replaces `WebSocket` for WebREPL-shaped URLs (`__fakeEsp.addWifiBoard({host, port, password})`, a
  MicroPython board that answers like WebREPL: one client, text frames, a 260-byte input buffer, an
  ESP32's raw-paste answer that fails the connection, a soft reset hangs up, the notice about a client
  it turned away (`b.knock()`); anything else
  WebREPL-shaped is refused, so the test never reaches the network). The test checks the form's defaults, an address with `http://`, a board that isn't there,
  a wrong password, then Read board, Sync while the board is knocked on every 35 ms (the same bytes on
  the board, no piece files, one note in the Console), Run, Stop, the Console, Flash refusing, a soft
  reset and Open logging in again, and that the password isn't saved. The fake's log shows long code staged,
  and no frame that isn't UTF-8 or overflows.
  `window.__espWorkbench` has `devices`, `sightings`, `layout()` and `open(view, deviceId)`.
- **Browser, real board:** `testing/scripts/test-esp-workbench-hw.mjs`:
  ```
  ESP_PORT=<port> BASE_URL=http://localhost:8090 node testing/scripts/test-esp-workbench-hw.mjs [--write]
  ```
  - **The bridge:** Playwright can't drive the Web Serial chooser, so `lib/serial-bridge-port.js`
    gives the page one port and `lib/serial-bridge.py` (pyserial, in `.venv`) owns the real one. The
    relay is in `lib/esp-hw-harness.mjs`.
  - **It refuses** to start while another program has the port open.
  - **Read-only by default:** an esptool backup comes first, then Identify, the app's own backup
    (compared byte for byte), Console, MicroPython with test files of its own, which it deletes, and
    five examples run from RAM (Board report, Chip temperature, Wi-Fi scan once, BTHome sensor, Web
    file manager, then `web_stop()` in the Console).
  - **`--write`** also flashes `ESP_SDR_IMAGE` for the Radio test, restores the first backup through
    the app, and has esptool verify it.
  - **Debugging:** `debug-esp-hw-backup.mjs [runs] [--identify]` repeats Back up and counts bytes at
    each hop. `debug-esp-hw-radio.mjs [seconds]` listens on each BLE advertising preset of a board that
    already runs ESP-SDR and counts packets (radio commands only). `probe-espsdr.py <port>` prints a
    board's ESP-SDR replies, and stops after SYNC when the board isn't running ESP-SDR.
    `probe-board.py <port> [--restore]` says whether a board answers as ESP-SDR or MicroPython,
    writing nothing to its flash.
- **A board over Wi-Fi** (any board running the Web file manager on your network):
  - `test-esp-workbench-wifi-board.mjs http://<ip>/#<key>`: the Workbench in Chromium over WebREPL:
    Wi-Fi…, Read board, Sync of three test files (one of 3 KB of mixed UTF-8) while a second client
    keeps knocking (a wrong password, so it can't get in), Compare, Run, Stop with the program's
    `finally`, a Console line, then it deletes its files and hangs up, and the board's `/api/files`
    must still answer. Verified on a classic ESP32 with MicroPython 1.29.
  - `test-web-files-board.mjs http://<ip>/#<key>`: the HTTP API (key, header, `..`, upload into a
    folder, download) and WebREPL (a wrong password, login, Run streaming while the API still
    answers, Ctrl-C with the program's `finally`, Run again). It writes only `/wb_web_test.py` and
    `/wb_web_dir`, and deletes them.
  - `test-web-files-page.mjs http://<ip>/#<key>`: the board's page in Chromium: the terminal
    (typing, Backspace, history, the line field, paste mode), upload, Run, Stop, Delete, light mode.
  - `test-webrepl-relay.mjs [http://<ip>/#<key>]`: the relay against a fake WebREPL with
    case-sensitive headers (origins, targets, paths, logging), and through to a real board when given.
  - `probe-webrepl-paste.mjs <ip> <password>`: raw-paste over a board's WebREPL, byte by byte: the
    window it reports and whether every frame is valid UTF-8 (on a classic ESP32: `80 00 01`, not
    UTF-8), then characters beyond ASCII in plain raw mode and at the prompt.
  - `probe-webrepl-concurrent.mjs <ip> <password>`: what a connected client receives when a second
    one knocks (writes nothing).
  - **Don't poll a board someone is using:** every connection attempt prints the notice into their
    session. An older Workbench read it as a reply and stopped a write after its first pieces.
  - **Gotcha (any raw REPL):** Ctrl-D at an empty raw REPL is a soft reset, and after a soft reset
    from the raw REPL the board runs `boot.py` but not `main.py`. A board whose `main.py` starts
    WebREPL then stays off the network until it's reset by hand.
  - Close the board's page first: its terminal holds the one WebREPL connection.
- **Gotcha (the bridge):** pyserial must open with DTR and RTS as the OS sets them (both asserted,
  like Chrome). Clearing them right after opening goes DTR first, and the moment of DTR low with
  RTS high resets an ESP32-C3 on its USB-Serial/JTAG port. That killed esptool-js's stub at every
  baud change.
