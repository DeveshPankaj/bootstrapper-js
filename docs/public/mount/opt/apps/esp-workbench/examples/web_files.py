# Web file manager: a page in any browser on your network with the board's files (upload, download,
# delete) and a Python terminal (WebREPL) whose Run stops what runs and runs a file again.
# Updates without USB, and without a restart.
# ESP Workbench › MicroPython › Examples. Run it, or Add to project to change it.
# It works in the background: the REPL stays free, and your own program runs beside it as long as
# it waits now and then (time.sleep, asyncio). A second run replaces the first; web_stop() ends it.
# To have it at every start, save it on the board as webfiles.py and put "import webfiles" at the
# top of main.py. Whoever has the key can change the board's code: it's printed below.
import os

CHIP = os.uname().machine.split()[-1].replace("-", "")  # ESP32, ESP32S2, ESP32S3, ESP32C3 or ESP32C6
WIFI_SSID = ""  # your network; empty: the board makes its own
WIFI_PASSWORD = ""
AP_PASSWORD = "workbench"  # for the board's own network: 8 characters or more
ACCESS_KEY = ""  # 4 to 9 characters (WebREPL's limit); empty: a random one, printed below
PORT = 80
WEBREPL = True  # the page's Python terminal and Run (WebREPL on port 8266, the key as its password)

REPL_PORT = 8266
MAX_DEPTH = 4  # folder levels
SAFE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"
STATE = "web_files_running"  # a running copy leaves its stop function here, so a new run replaces it
PAGE = r"""<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1"><title>Board files</title>
<style>body{font:15px system-ui;margin:1.5em auto;max-width:46em;padding:0 1em;color:#222}h1{font-size:1.3em;margin:0}
h2{font-size:1.05em;margin:1.6em 0 .5em;display:flex;align-items:center}p{color:#777;margin:.3em 0 1em}
table{width:100%;border-collapse:collapse}td{padding:.35em .4em;border-bottom:1px solid #8883}
td.n{text-align:right;color:#777;white-space:nowrap}button{font:inherit;padding:.3em .9em;margin-left:.3em;border-radius:2em;
border:1px solid #8888;background:none;color:inherit;cursor:pointer}#drop{border:2px dashed #8886;border-radius:1em;padding:1em;
margin:1em 0;text-align:center}#drop.on{border-color:#0a84ff}#msg{min-height:1.4em;color:#0a84ff}#msg.err,#state.err{color:#d70015}
#state{flex:1;margin-left:.6em;font-size:.85em;font-weight:400;color:#777}
#term{margin:0;height:20em;overflow:auto;padding:.6em .8em;border-radius:.8em;background:#16181d;color:#e4e4e4;outline:none;
font:13px/1.4 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-all}#term:focus{box-shadow:0 0 0 2px #0a84ff99}
#term b{font-weight:400;background:#e4e4e4;color:#16181d}#term:not(:focus) b{background:none;color:inherit;box-shadow:inset 0 0 0 1px #888}
#line{width:100%;box-sizing:border-box;margin-top:.5em;padding:.45em .7em;border-radius:.6em;border:1px solid #8886;background:none;
color:inherit;font:13px ui-monospace,Menlo,Consolas,monospace}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}#term{background:#000}}</style></head><body>
<h1>Files on the <span id=chip>board</span></h1><p id=space></p>
<div id=drop>Drop files here, or <input type=file id=pick multiple> into folder <input id=dir value="/" size=8></div>
<div id=msg></div><table id=list></table>
<section id=repl hidden><h2>Python<span id=state></span><button id=connect hidden>Connect</button>
<button id=stop title="Ctrl-C: stops what runs">Stop</button><button id=clear>Clear</button></h2>
<pre id=term tabindex=0 aria-label="Python terminal"></pre>
<input id=line placeholder="Type a line and press Enter, or type in the terminal" autocomplete=off autocapitalize=off spellcheck=false></section>
<p><button id=restart>Restart the board</button> boot.py and main.py run again.</p>
<script>
let key = location.hash.slice(1) || sessionStorage.getItem('key') || '', info = {};
if (location.hash) { sessionStorage.setItem('key', key); history.replaceState(null, '', '/'); }
const $ = (id) => document.getElementById(id), q = encodeURIComponent, wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (t, bad) => { $('msg').textContent = t; $('msg').className = bad ? 'err' : ''; };
async function api(method, path, body) {
  const r = await fetch(path, { method, body, headers: { 'X-WB': '1', 'X-Key': key } });
  if (r.status === 403) {
    key = prompt('The key (printed where the board was started)') || '';
    sessionStorage.setItem('key', key);
    if (key) return api(method, path, body);
  }
  if (!r.ok) throw new Error(await r.text());
  return r;
}
function btn(t, fn) { const b = document.createElement('button'); b.textContent = t; b.onclick = () => fn().catch((e) => say(e.message, true)); return b; }
function cell(t, cls) { const c = document.createElement('td'); c.textContent = t; if (cls) c.className = cls; return c; }
async function load() {
  info = await (await api('GET', '/api/files')).json();
  $('chip').textContent = info.chip;
  $('space').textContent = Math.round(info.free / 1024) + ' KB free of ' + Math.round(info.total / 1024) + ' KB';
  $('list').replaceChildren(...info.files.map((f) => {
    const tr = document.createElement('tr'), act = cell('', 'n');
    if (info.repl && !f.dir && f.path.endsWith('.py')) act.append(btn('Run', () => run(f.path)));
    if (!f.dir) act.append(btn('Download', () => download(f.path)));
    act.append(btn('Delete', () => remove(f)));
    tr.append(cell(f.path + (f.dir ? '/' : '')), cell(f.dir ? '' : f.size + ' B', 'n'), act);
    return tr;
  }));
  if (info.repl) { $('repl').hidden = false; if (!repl.ws) connect(); }
}
async function download(p) {
  const blob = await (await api('GET', '/api/file?path=' + q(p))).blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = p.split('/').pop(); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function remove(f) {
  if (!confirm('Delete ' + f.path + (f.dir ? ' (only if it is empty)' : '') + '?')) return;
  await api('DELETE', '/api/file?path=' + q(f.path));
  say('Deleted ' + f.path); load();
}
async function upload(files) {
  const dir = $('dir').value.split('/').filter(Boolean).join('/');
  let n = 0;
  for (const f of files) {
    const p = '/' + (dir ? dir + '/' : '') + f.name;
    say('Uploading ' + p + ' (' + (++n) + ' of ' + files.length + ')');
    await api('PUT', '/api/file?path=' + q(p), f);
  }
  say('Uploaded ' + n + ' file' + (n === 1 ? '' : 's') + '.'); load();
}
$('pick').onchange = (e) => upload([...e.target.files]).catch((x) => say(x.message, true)).finally(() => { $('pick').value = ''; });
const drop = $('drop');
drop.ondragover = (e) => { e.preventDefault(); drop.className = 'on'; };
drop.ondragleave = () => { drop.className = ''; };
drop.ondrop = (e) => { e.preventDefault(); drop.className = ''; upload([...e.dataTransfer.files]).catch((x) => say(x.message, true)); };
$('restart').onclick = async () => {
  if (!confirm('Restart the board? boot.py and main.py run again.')) return;
  await api('POST', '/api/restart').catch(() => {});
  say('Restarting. This page comes back if main.py starts it again.');
};

// The terminal: the board's WebREPL, drawn with the few VT100 codes MicroPython's line editor sends.
const term = $('term'), dec = new TextDecoder(), T = { lines: [''], row: 0, col: 0, esc: null, tail: '' };
const repl = { ws: null, ok: false, retry: 0, out: Promise.resolve() };
function put(s) {
  T.tail = (T.tail + s).slice(-80);
  for (const c of s) {
    if (T.esc !== null) {
      T.esc += c;
      if (T.esc[0] !== '[' || T.esc.length > 12) T.esc = null;
      else if (T.esc.length > 1 && c >= '@' && c <= '~') { csi(T.esc); T.esc = null; }
    } else if (c === '\x1b') T.esc = '';
    else if (c === '\r') T.col = 0;
    else if (c === '\n') { T.col = 0; if (++T.row === T.lines.length) T.lines.push(''); }
    else if (c === '\b') T.col = Math.max(0, T.col - 1);
    else if (c >= ' ' || c === '\t') { const l = T.lines[T.row].padEnd(T.col); T.lines[T.row] = l.slice(0, T.col) + c + l.slice(T.col + 1); T.col++; }
  }
  if (T.lines.length > 2000) { const cut = T.lines.length - 1500; T.lines.splice(0, cut); T.row -= cut; }
  draw();
}
function csi(e) {
  const n = parseInt(e.slice(1), 10) || 1;
  if (e.endsWith('K')) T.lines[T.row] = T.lines[T.row].slice(0, T.col);
  else if (e.endsWith('D')) T.col = Math.max(0, T.col - n);
  else if (e.endsWith('C')) T.col += n;
}
let frame = 0;
function draw() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const end = term.scrollTop + term.clientHeight >= term.scrollHeight - 8, l = T.lines[T.row].padEnd(T.col + 1), cur = document.createElement('b');
    cur.textContent = l[T.col];
    term.replaceChildren(T.lines.slice(0, T.row).map((x) => x + '\n').join('') + l.slice(0, T.col), cur, l.slice(T.col + 1) + T.lines.slice(T.row + 1).map((x) => '\n' + x).join(''));
    if (end) term.scrollTop = term.scrollHeight;
  });
}
// Keys go out at once; longer text in small pieces, so the board's 256-byte input buffer keeps up.
function send(s) {
  const a = Array.from(s);
  for (let i = 0; i < a.length; i += 32) {
    const part = a.slice(i, i + 32).join(''), more = i + 32 < a.length;
    repl.out = repl.out.then(async () => { if (repl.ok) repl.ws.send(part); if (more) await wait(40); });
  }
  return repl.out;
}
function status(t, bad) { $('state').textContent = t; $('state').className = bad ? 'err' : ''; $('connect').hidden = !bad; }
function connect() {
  if (repl.ws) return;
  status('connecting…');
  const ws = new WebSocket('ws://' + location.hostname + ':' + info.repl + '/');
  let got = '', asked = false, denied = false;
  ws.binaryType = 'arraybuffer';
  repl.ws = ws;
  ws.onmessage = (e) => {
    const t = typeof e.data === 'string' ? e.data : dec.decode(e.data, { stream: true });
    if (repl.ok) return put(t);
    got += t;
    if (!asked && got.includes('Password: ')) { asked = true; ws.send(key + '\r'); }
    const i = got.indexOf('WebREPL connected');
    if (i >= 0) { repl.ok = true; repl.retry = 0; status('connected'); put('\r\n' + got.slice(i)); }
    else if (got.includes('Access denied')) denied = true;
  };
  ws.onclose = () => {
    const was = repl.ok;
    repl.ws = null; repl.ok = false;
    status(denied ? 'the key was refused' : asked ? 'disconnected' : 'not connected: the board is busy or restarting, or the terminal is open in another window (it takes one)', true);
    // The board started it again (Run of this file, Restart): try a few more times.
    if (!denied && (was || (repl.retry && repl.retry < 6))) { repl.retry++; setTimeout(connect, 3000); }
  };
}
const KEYS = { Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D', Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~' };
term.onkeydown = (e) => {
  if (e.metaKey || e.altKey || e.isComposing) return;
  let s = KEYS[e.key] || (e.key.length === 1 ? e.key : '');
  if (e.ctrlKey) {
    // Ctrl-letter is a control key; Ctrl-C with text selected copies it, and Ctrl-V pastes.
    if (!/^[a-z]$/i.test(e.key) || /^v$/i.test(e.key) || (/^c$/i.test(e.key) && String(getSelection()))) return;
    s = String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64);
  }
  if (!s) return;
  e.preventDefault();
  send(s);
};
// More than one line goes in MicroPython's paste mode (Ctrl-E … Ctrl-D), so it isn't indented again.
term.onpaste = (e) => {
  e.preventDefault();
  const t = e.clipboardData.getData('text').replace(/\r\n?/g, '\n');
  send(t.includes('\n') ? '\x05' + t.replace(/\n/g, '\r') + '\x04' : t);
};
$('line').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); send(e.target.value + '\r'); e.target.value = ''; } };
$('stop').onclick = () => send('\x03');
$('clear').onclick = () => { T.lines = [T.lines[T.row]]; T.row = 0; draw(); term.focus(); };
$('connect').onclick = () => { repl.retry = 0; connect(); };
// Run: Ctrl-C until the prompt is back (what ran stops; its finally blocks tidy up), then the file
// runs at the prompt as __main__, the way main.py does.
async function run(p) {
  if (!repl.ok) throw new Error('The terminal is not connected.');
  $('repl').scrollIntoView({ block: 'nearest' });
  for (let i = 0; ; i++) {
    T.tail = '';
    await send(i === 3 ? '\x02' : '\x03');  // the last try is Ctrl-B, for a board left in its raw REPL
    const t0 = Date.now();
    while (!T.tail.endsWith('>>> ') && Date.now() - t0 < 1500) await wait(50);
    if (T.tail.endsWith('>>> ')) break;
    if (i === 3) throw new Error("The board didn't stop what runs. A loop that never waits stops only from USB, or with Restart.");
  }
  await send('exec(open(' + JSON.stringify(p) + ').read(), {"__name__": "__main__"})\r');
  say('Running ' + p + '. Stop (Ctrl-C) ends it.');
  term.focus();
}
load().catch((e) => say(e.message, true));
</script></body></html>"""


# Everything below runs inside _start, so the server's functions and state are its own: code that
# runs later in __main__ (the REPL, ESP Workbench's Run, your program) can't replace them by using
# the same names. The settings above come in as default arguments.
def _start(CHIP=CHIP, WIFI_SSID=WIFI_SSID, WIFI_PASSWORD=WIFI_PASSWORD, AP_PASSWORD=AP_PASSWORD, ACCESS_KEY=ACCESS_KEY,
           PORT=PORT, WEBREPL=WEBREPL, REPL_PORT=REPL_PORT, MAX_DEPTH=MAX_DEPTH, SAFE=SAFE, STATE=STATE, PAGE=PAGE):
    import os
    import gc
    import sys
    import json
    import time
    import socket
    import binascii
    import network
    import machine

    def unquote(s):
        out, i = bytearray(), 0
        while i < len(s):
            if s[i] == "%":
                out.append(int(s[i + 1:i + 3], 16))  # a bad escape raises ValueError: a 400
                i += 3
            else:
                out.extend((" " if s[i] == "+" else s[i]).encode())
                i += 1
        return out.decode()


    def query(q):
        args = {}
        for part in q.split("&")[:8]:
            k, _, v = part.partition("=")
            if k:
                args[unquote(k)] = unquote(v)
        return args


    def clean(path):
        # A path on the board from the page: "/lib/util.py". Anything with "..", odd characters or too
        # many levels is refused (None).
        parts = [p for p in path.split("/") if p]
        if not parts or len(parts) > MAX_DEPTH:
            return None
        for p in parts:
            if p in (".", "..") or len(p) > 64 or any(c not in SAFE for c in p):
                return None
        return "/" + "/".join(parts)


    def is_dir(path):
        try:
            return os.stat(path)[0] & 0x4000 != 0
        except OSError:
            return False


    def exists(path):
        try:
            os.stat(path)
            return True
        except OSError:
            return False


    def walk(path, out):
        for entry in sorted(os.ilistdir(path)):
            full = path.rstrip("/") + "/" + entry[0]
            if entry[1] == 0x4000:
                out.append({"path": full, "dir": True})
                if full.count("/") < MAX_DEPTH:
                    walk(full, out)
            else:
                out.append({"path": full, "size": os.stat(full)[6]})
            if len(out) >= 500:
                break
        return out


    def free_space():
        st = os.statvfs("/")
        return st[0] * st[3], st[0] * st[2]


    def reply(conn, status, kind, body, extra=""):
        if isinstance(body, str):
            body = body.encode()
        head = "HTTP/1.0 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n{}Connection: close\r\n\r\n"
        conn.sendall(head.format(status, kind, len(body), extra).encode())
        conn.sendall(body)


    def receive(conn, path, length):
        # The upload goes to path.part first, so a dropped connection never leaves half a file.
        parent = path[:path.rfind("/")]
        made = ""
        for part in parent.split("/")[1:]:
            made += "/" + part
            if not exists(made):
                os.mkdir(made)
            elif not is_dir(made):
                raise ValueError(made + " is a file")
        tmp = path + ".part"
        left = length
        try:
            with open(tmp, "wb") as f:
                while left:
                    chunk = conn.recv(min(1024, left))
                    if not chunk:
                        raise OSError("the upload stopped early")
                    f.write(chunk)
                    left -= len(chunk)
            if exists(path):
                os.remove(path)
            os.rename(tmp, path)
        except Exception:
            if exists(tmp):
                os.remove(tmp)
            raise


    def handle(conn):
        # One request. Returns True when the board should restart. Nothing is printed: the page shows
        # what happened, and the Workbench may be talking to the board over USB at the same time.
        first = conn.readline(512).decode().split(" ")
        if len(first) < 3:
            return False
        method, target = first[0], first[1]
        headers = {}
        while len(headers) < 40:
            line = conn.readline(512)
            if not line or line == b"\r\n":
                break
            k, _, v = line.decode().partition(":")
            headers[k.strip().lower()] = v.strip()
        path, _, q = target.partition("?")
        if path == "/" and method == "GET":
            reply(conn, "200 OK", "text/html; charset=utf-8", PAGE)
            return False
        if not path.startswith("/api/"):
            reply(conn, "404 Not Found", "text/plain", "Not found")
            return False
        # The page sends X-WB, which other sites can't send without asking first (CORS), and the key.
        if headers.get("x-wb") != "1" or headers.get("x-key", "") != ACCESS_KEY:
            reply(conn, "403 Forbidden", "text/plain", "Wrong key")
            return False
        try:
            args = query(q)
        except ValueError:
            reply(conn, "400 Bad Request", "text/plain", "Bad address")
            return False
        if path == "/api/files" and method == "GET":
            free, total = free_space()
            gc.collect()
            reply(conn, "200 OK", "application/json", json.dumps({"chip": CHIP, "free": free, "total": total, "repl": repl_port, "files": walk("/", [])}))
            return False
        if path == "/api/restart" and method == "POST":
            reply(conn, "200 OK", "text/plain", "Restarting")
            print("Restarting, as the page asked.")
            return True
        file = clean(args.get("path", ""))
        if path != "/api/file" or not file:
            reply(conn, "400 Bad Request", "text/plain", "Bad request or file name (letters, digits, . _ - only)")
            return False
        if method == "GET":
            if not exists(file) or is_dir(file):
                reply(conn, "404 Not Found", "text/plain", "No such file")
                return False
            size = os.stat(file)[6]
            conn.sendall("HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".format(size).encode())
            with open(file, "rb") as f:
                while True:
                    chunk = f.read(1024)
                    if not chunk:
                        break
                    conn.sendall(chunk)
        elif method == "PUT":
            try:
                length = int(headers.get("content-length", ""))
            except ValueError:
                reply(conn, "411 Length Required", "text/plain", "No Content-Length")
                return False
            if length > free_space()[0] - 8192:
                reply(conn, "413 Payload Too Large", "text/plain", "Not enough room on the board")
                return False
            if is_dir(file):
                reply(conn, "409 Conflict", "text/plain", file + " is a folder")
                return False
            try:
                receive(conn, file, length)
            except (OSError, ValueError) as e:
                reply(conn, "500 Internal Server Error", "text/plain", "Couldn't save {}: {}".format(file, e))
                return False
            reply(conn, "200 OK", "text/plain", "Saved")
        elif method == "DELETE":
            try:
                (os.rmdir if is_dir(file) else os.remove)(file)
            except OSError:
                reply(conn, "409 Conflict", "text/plain", "Couldn't delete {} (a folder must be empty)".format(file))
                return False
            reply(conn, "200 OK", "text/plain", "Deleted")
        else:
            reply(conn, "405 Method Not Allowed", "text/plain", "Not allowed")
        return False


    def on_visitor(listener):
        # MicroPython calls this when someone connects, whenever the board waits (a sleep, the REPL):
        # the same mechanism WebREPL uses (setsockopt(SOL_SOCKET, 20, callback)).
        try:
            conn, _ = listener.accept()
        except OSError:
            return
        restart = False
        try:
            conn.settimeout(5)
            restart = handle(conn)
        except (OSError, ValueError, UnicodeError):
            pass  # the visitor went away
        finally:
            conn.close()
        if restart:
            time.sleep_ms(300)
            machine.reset()


    def web_stop(restore=True):
        # Ends the page and its terminal, and puts Wi-Fi back as it was (unless a new run takes over).
        server.close()
        if repl_port:
            webrepl.stop()
        sys.modules.pop(STATE, None)
        if restore:
            ap.active(ap_was)
            sta.active(sta_was)
            print("The web file manager stopped.")
        return sta_was, ap_was


    def address(wlan):
        try:
            return wlan.ipconfig("addr4")[0]
        except (AttributeError, ValueError, OSError):
            return wlan.ifconfig()[0]


    sta = network.WLAN(network.STA_IF)
    ap = network.WLAN(network.AP_IF)
    sta_was, ap_was = sta.active(), ap.active()
    running = sys.modules.get(STATE)
    if running:
        if not ACCESS_KEY:
            ACCESS_KEY = running["key"]  # the open page keeps working
        sta_was, ap_was = running["stop"](False)
        print("Replaced the copy that was running.")
    if not ACCESS_KEY:
        ACCESS_KEY = binascii.hexlify(os.urandom(4)).decode()
    if WEBREPL and not 4 <= len(ACCESS_KEY) <= 9:
        raise ValueError("ACCESS_KEY needs 4 to 9 characters: it's also WebREPL's password")
    server = None
    repl_port = 0
    try:
        if WIFI_SSID:
            sta.active(True)
            if not sta.isconnected():
                print("Joining", WIFI_SSID, "...")
                sta.connect(WIFI_SSID, WIFI_PASSWORD)
                for _ in range(40):
                    if sta.isconnected():
                        break
                    time.sleep_ms(500)
            if not sta.isconnected():
                raise OSError("Couldn't join {}: check its name and password".format(WIFI_SSID))
            ip = address(sta)
        else:
            ap.active(True)
            mac = ap.config("mac")
            name = "ESP-Workbench-{:02X}{:02X}".format(mac[-2], mac[-1])
            auth = getattr(network, "AUTH_WPA2_PSK", None)
            if auth is None:
                auth = getattr(network.WLAN, "SEC_WPA2", 3)
            ap.config(essid=name, password=AP_PASSWORD, authmode=auth)
            ip = address(ap)
            print("Made a Wi-Fi network: {}, password {}".format(name, AP_PASSWORD))
        server = socket.socket()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(socket.getaddrinfo("0.0.0.0", PORT)[0][-1])
        server.listen(2)
        server.setsockopt(socket.SOL_SOCKET, 20, on_visitor)
        if WEBREPL:
            try:
                import webrepl
                webrepl.start(port=REPL_PORT, password=ACCESS_KEY)
                repl_port = REPL_PORT
            except ImportError:
                print("This firmware has no WebREPL: the page works without its terminal.")
    except BaseException:
        if server:
            server.close()
        ap.active(ap_was)
        sta.active(sta_was)
        raise
    sys.modules[STATE] = {"stop": web_stop, "key": ACCESS_KEY}
    print("Open http://{}{}/#{} (the part after # is the key).".format(ip, "" if PORT == 80 else ":{}".format(PORT), ACCESS_KEY))
    print("It runs in the background until a restart or {}web_stop().".format("" if __name__ == "__main__" else __name__ + "."))
    return web_stop


web_stop = _start()
del _start
