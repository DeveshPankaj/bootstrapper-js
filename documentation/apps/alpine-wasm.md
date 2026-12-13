# Alpine WASM

An x86 PC emulated in WebAssembly ([v86](https://github.com/copy/v86)) that boots Linux or KolibriOS
inside a window. Files: `docs/public/mount/opt/apps/alpine-wasm/{main.js,main.html,images/}`, command
`ui.alpine-wasm`. It is a registry app: App Manager installs it.

The name is historical. The Linux image is a small **Buildroot 2020.05** system (Linux 5.6, i686,
BusyBox, vi, Lua), not Alpine. It has no package manager, no Node.js and no network.

## Files

| File | What it is |
|---|---|
| `main.js` | Launcher. Glass window (980×680), sandboxed frame, appearance hash and messages. |
| `main.html` | The whole app: toolbar, terminal, KolibriOS screen, Bridge, About. |
| `images/v86_all.js` | copy.sh's v86 build (minified; see below). |
| `images/v86.wasm` | The emulator core. |
| `images/seabios.bin`, `vgabios.bin` | BIOS and VGA BIOS. |
| `images/buildroot-bzimage.bin` | Linux kernel with its files built in (5 MB). |
| `images/kolibri.img` | KolibriOS floppy image (1.44 MB). |

The page is loaded from `/public/mount/opt/apps/alpine-wasm/main.html`, not `/(sw)/...`. The service
worker answers `/(sw)/` requests through the desktop page, and it can't find one for a request coming
from this sandboxed frame, so the load would hang. The images are fetched from the same folder.

## Look

- **Window.** Glass material, with a transparent page and the `--vs-*` tokens shared with Settings,
  Files and Vector Store. Light and dark: `main.js` passes the mode as the URL hash (`#light` or
  `#dark`), then posts `{type: 'wos:appearance', mode}`. The page accepts that only from a same-origin
  ancestor frame. The terminal switches between a light and a dark palette (the Terminal app's).
- **Toolbar.** A Linux / KolibriOS switch, then the views: Terminal (Screen for KolibriOS), Bridge
  (Linux only) and About. On the right are a status pill (Downloading n% / Booting / Running / Error)
  and Restart. Below 720 px the views show icons only.
- **Boot card.** While downloading and booting, a card shows the OS, the MB downloaded and a progress
  bar. On failure it says what failed and offers *Try again*.
- **Status bar.** The system, RAM and uptime.
- **Switching or restarting** asks first (an in-app dialog), but only once the user has typed or clicked
  in the VM. Otherwise there is nothing to lose.

## Booting

1. `download()` streams the BIOS, VGA BIOS, the OS image and `v86.wasm` together, for one progress
   bar. If one file fails, the others are cancelled so their progress can't cover the error.
2. `v86.wasm` is compiled once (`WebAssembly.compile`) and handed to v86 through `wasm_fn`.
3. Downloads stay in memory for the window's lifetime. Each boot gets fresh copies (`slice(0)`): the VM
   writes to its disks, and a restart must start clean. A restart or a switch back takes about 2 seconds.
4. Every boot bumps `generation`. Callbacks from an older boot check it and do nothing.

**Linux.** Console output (COM1) is held back until the prompt. The image's init prints lines meant for
copy.sh's own setup: a failed `host9p` mount on `/mnt`, "Enable networking using 'udhcpc'" and "Files
send via emulator appear in /mnt/". None of that exists here. At the prompt, the terminal shows a
one-line banner and the prompt line. If no prompt comes within 20 seconds, everything printed so far is
shown. The prompt is `\W% ` (`~% `). `PROMPT_RE` also accepts `#`, `$`, `>` and `login:`, and it is
checked only after the console has been quiet for 250 ms, so a boot line ending in `%` can't count.

**KolibriOS.** The VM draws on `#screen_container`. It counts as running once v86 reports a graphics
mode (`screen-set-size` with a bpp), or after 8 seconds. KolibriOS prints its boot log in graphics mode
first, and the desktop follows a few seconds later. `fitScreen()` scales the canvas to the free space,
keeping its shape. The mouse and keyboard go to the VM while the pointer is over the screen. Pointer
lock isn't available, because the app frame's sandbox has no `allow-pointer-lock`.

## v86_all.js

The file is copy.sh's whole **site** build, not the npm library:

- **Option names are minified.** The ones in use:

  | Minified | npm name |
  |---|---|
  | `mn` | `wasm_fn` |
  | `K` | `memory_size` |
  | `La` | `vga_memory_size` |
  | `Rb` | `bios` |
  | `ye` | `vga_bios` |
  | `hc` | `bzimage` |
  | `ic` | `cmdline` |
  | `ea` | `fda` |
  | `screen.Rc` | `screen_container` |
  | `uf` | `uart1` |
  | `Xm` | `disable_keyboard` |
  | `Ym` | `disable_mouse` |
  | `ak` | `autostart` |

  Events go through `emulator.s` (the bus): `register(name, fn)` and `send(name, value)`.
- **Second serial port.** `uf: true` adds COM2 (`/dev/ttyS1`). Without it, the guest gets an I/O error
  on that port. This is why the old IPC bridge never worked.
- **Destroy.** `emulator.Ia()` stops the CPU and removes the keyboard, mouse and screen handlers.
  `stop()` only pauses. Before the VM has started, `Ia()` would leave a half-built one running, so
  `destroyEmulator()` waits for `emulator-started`.
- **Site code.** On window `load` the build starts copy.sh's demo page, which looks for that site's
  buttons and throws ("Cannot set properties of null (setting 'onclick')"). `main.html` registers a
  `load` listener before the script that stops the event, so that code never runs. Nothing in the page
  relies on `load`.
- **Linux mode** passes `Xm` and `Ym`. Input goes through xterm to COM1. With no screen container,
  v86's mouse handler covers the whole page: once the guest turns its mouse on, it cancels `mousedown`
  and `wheel` everywhere, so inputs couldn't take focus and logs couldn't scroll.

## Bridge

The Bridge view shows COM2 (`/dev/ttyS1`) as messages: the VM's lines on the left, yours on the right.
A single line that is JSON is shown indented. An unread badge counts VM messages that arrive while
another view is open. Guest lines arriving within 150 ms of each other join one message.

**Responder.** *Start responder* types this into the Linux terminal, so the user sees what runs:

```sh
stty -F /dev/ttyS1 raw -echo && ( (echo "[bridge ready]"; while IFS= read -r l; do sh -c "$l" </dev/null 2>&1; echo "[exit $?]"; done) </dev/ttyS1 >/dev/ttyS1 & )
```

- **What it does.** Each line you send then runs as a shell command. Its output comes back as one
  message, tagged with the exit code taken from the `[exit N]` line.
- **Raw mode.** `raw -echo` stops the port from echoing your own lines back.
- **No job message.** The outer `( … & )` keeps the shell from printing a job number.
- **Busy terminal.** It refuses to type while the terminal isn't at a prompt (something running there),
  and says so in the log.
- **Quick commands.** Chips for common commands, and Up / Down for history.

Without the responder, lines still go to `/dev/ttyS1` for any program that reads it, and
`echo text > /dev/ttyS1` in the terminal shows up in the log. The empty view has a button that does
exactly that.

## Tests

- `testing/scripts/test-alpine-wasm.mjs` (in `run-regressions.mjs`). It covers:
  - window and appearance; Linux boot, banner and prompt; typing in the terminal;
  - the unread badge, the responder (output, exit codes, chips, history);
  - About; the switch confirm (Cancel and Switch);
  - the KolibriOS desktop and screen scaling;
  - light mode; booting from cached images; restart; a narrow window;
  - no page errors.
- `debug-alpine-wasm-states.mjs` screenshots what a fast local boot hides: the download card on a
  throttled connection, a failed download with *Try again*, and the empty Bridge.
- `debug-alpine-wasm-guest.mjs` lists the guest's shell, tools and serial ports.
- `security/verify-viewers-cdn.mjs` checks that the page's xterm scripts keep their SRI hashes.

`window.__alpine` gives tests the state (`state`, `mode`, `responder`), the emulator and the xterm
instance.
