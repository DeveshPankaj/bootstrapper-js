// ESP Workbench › Wi-Fi: connect to a MicroPython board's WebREPL, from the MicroPython tab or the
// Console. useWifiConnect(ctx, view) gives { button, form }: the tab puts the button in its
// toolbar and the form under it. The form has the address (default 192.168.4.1, the board's own
// network, as the Web file manager example makes it), the port (8266) and the password, which is
// kept in memory only. On an HTTPS page the browser won't open ws:// to the local network, so the
// form explains the relay on this computer (webrepl-relay.mjs) and connects through it.
const React = platform.getService('React');
const { useState } = React;

// The scripts people download come from the deployed static copies (D1), never the vfs copy:
// wos-proxy is the helper for every app (Node 20+; its relay is this one, same port), and
// webrepl-relay.mjs is the relay alone (Node 18+).
const HELPER_SCRIPT_URL = '/public/downloads/wos-proxy/wos-proxy.mjs';
const RELAY_SCRIPT_URL = '/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs';

async function downloadRelay(win, which = 'wos-proxy') {
  const single = which === 'webrepl-relay';
  const res = await fetch(single ? RELAY_SCRIPT_URL : HELPER_SCRIPT_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const url = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
  const a = win.document.createElement('a');
  a.href = url; a.download = single ? 'webrepl-relay.mjs' : 'wos-proxy.mjs';
  win.document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// wos-proxy's pairing, shared by the apps that use it (YouTube Player, Claude, ESP Workbench, Remote
// Machines; each has a copy of these lines): the line http://127.0.0.1:7820#wos_… pasted into one is
// saved here, and the others use it from there. Only this computer, only a wos_ code.
const WOS_PAIRING_PATH = '/home/user1/.config/wos-proxy/pairing.json';
function parseWosLine(text) {
  const m = /^\s*http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?#(wos_[A-Za-z0-9_-]{20,64})\s*$/.exec(String(text || ''));
  const port = m ? Number(m[1]) : 0;
  return port >= 1 && port <= 65535 ? { url: `http://127.0.0.1:${port}`, token: m[2] } : null;
}
function readWosPairing(fsys) {
  try { const j = JSON.parse(fsys.readFileSync(WOS_PAIRING_PATH, 'utf8')); return j && parseWosLine(`${j.url}#${j.token}`); } catch (_) { return null; }
}
function saveWosPairing(fsys, p) {
  try {
    let dir = '';
    for (const part of ['home', 'user1', '.config', 'wos-proxy']) { dir += `/${part}`; if (!fsys.existsSync(dir)) fsys.mkdirSync(dir); }
    fsys.writeFileSync(WOS_PAIRING_PATH, JSON.stringify({ url: p.url, token: p.token }, null, 2));
  } catch (_) { /* best effort: this app is paired either way */ }
}

const topLocation = (ctx) => { try { return (ctx.win.top || ctx.win).location; } catch (_) { return ctx.win.location; } };

function useWifiConnect(ctx, view) {
  const W = ctx.load('webrepl');
  const saved = ctx.readState().webrepl || {};
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState(typeof saved.host === 'string' && saved.host.length <= 253 ? saved.host : W.DEFAULTS.host);
  const [port, setPort] = useState(String(Number.isInteger(saved.port) ? saved.port : W.DEFAULTS.port));
  const [relayPort, setRelayPort] = useState(String(Number.isInteger(saved.relayPort) ? saved.relayPort : W.DEFAULTS.relayPort));
  // wos-proxy's line (one pairing for every app): from its shared file, or pasted here. Empty: the
  // relay alone (webrepl-relay.mjs) on the relay port.
  const fsys = platform.host.getFS();
  const [wosLine, setWosLine] = useState(() => { const w = readWosPairing(fsys); return w ? `${w.url}#${w.token}` : ''; });
  // In memory for this window, so a second tab or a reconnect doesn't ask again.
  const [password, setPassword] = useState(ctx.webreplPassword || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const loc = topLocation(ctx);
  const relay = W.relayNeeded(loc.protocol, host.trim().toLowerCase());
  const otherPort = Number(relayPort) !== W.DEFAULTS.relayPort ? Number(relayPort) || W.DEFAULTS.relayPort : 0;
  const command = `node wos-proxy.mjs --origin ${loc.origin}`;
  // The same without saving it first (macOS, Linux): the site's run.sh fetches and runs it.
  const oneLiner = `curl -fsSL ${loc.origin}/public/run.sh | bash -s -- ${loc.origin} wos-proxy`;
  const single = `node webrepl-relay.mjs ${loc.origin}${otherPort ? ` --port ${otherPort}` : ''}`;
  const download = (which) => downloadRelay(ctx.win, which).catch((err) => setError(`The relay couldn't be downloaded: ${ctx.errMsg(err)}`));
  const copy = (text) => ctx.win.navigator.clipboard.writeText(text).then(() => ctx.toast('Copied'), () => ctx.toast('Copy failed', 'error'));

  const connect = async (e) => {
    if (e) e.preventDefault();
    setError('');
    let opts;
    const wos = relay && wosLine.trim() ? parseWosLine(wosLine) : null;
    if (relay && wosLine.trim() && !wos) { setError("That isn't wos-proxy's line: paste it whole, like http://127.0.0.1:7820#wos_…"); return; }
    try {
      opts = { host: host.trim(), port: Number(port), password, relay: !relay ? 0 : wos ? { port: Number(new URL(wos.url).port), key: wos.token } : Number(relayPort) };
      W.checkTarget(opts);
      W.checkPassword(password);
    } catch (err) { setError(ctx.errMsg(err)); return; }
    ctx.saveState({ webrepl: { host: opts.host.toLowerCase(), port: opts.port, relayPort: Number(relayPort) || W.DEFAULTS.relayPort } });
    ctx.webreplPassword = password;
    setBusy(true);
    try {
      await ctx.connectWebRepl(opts, view);
      if (wos) saveWosPairing(fsys, wos);
      setOpen(false);
    }
    catch (err) { setError(ctx.errMsg(err)); }
    finally { setBusy(false); }
  };

  const button = (
    <button className={`ew-btn small${open ? ' on' : ''}`} data-action="wifi" onClick={() => { setOpen(!open); setError(''); }} aria-expanded={open}
      title="Connect to a MicroPython board over Wi-Fi (WebREPL)"><span className="ms">wifi</span>Wi-Fi…</button>
  );
  const form = !open ? null : (
    <form className="ew-card ew-wifi" data-role="wifi-form" onSubmit={connect}>
      <b>MicroPython over Wi-Fi (WebREPL)</b>
      <p className="ew-muted">The board runs WebREPL: the Web file manager example starts it, or <code>import webrepl; webrepl.start(password="…")</code> in boot.py. Then Sync, Run and the Console work without USB.</p>
      <div className="ew-wifi-grid">
        <label className="ew-field">Address<input className="ew-input mono" data-field="host" value={host} onChange={(e) => setHost(e.target.value)} placeholder={W.DEFAULTS.host} spellCheck={false} autoComplete="off" maxLength={253} /></label>
        <label className="ew-field">Port<input className="ew-input mono" data-field="port" value={port} onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))} inputMode="numeric" /></label>
      </div>
      <label className="ew-field">Password<input className="ew-input" type="password" data-field="password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={9} autoComplete="off" placeholder="4 to 9 characters (not saved)" /></label>
      {relay ? (
        <div className="ew-hint" data-role="relay">
          <span className="ms">lan</span>
          <div>This page is on HTTPS, so the browser won't open a plain <code>ws://</code> link to your network, only to this computer. Run wos-proxy here once; its relay forwards to boards on your local network:
            <div className="ew-muted">In a terminal (macOS, Linux):</div>
            <code className="ew-cmd" data-role="relay-one-liner">{oneLiner}</code>
            <div className="ew-row">
              <button type="button" className="ew-btn small" data-action="copy-relay-one-liner" onClick={() => copy(oneLiner)}><span className="ms">content_copy</span>Copy</button>
            </div>
            <div className="ew-muted">Or download it and run:</div>
            <code className="ew-cmd" data-role="relay-command">{command}</code>
            <div className="ew-row">
              <button type="button" className="ew-btn small" data-action="download-relay" onClick={() => download('wos-proxy')}><span className="ms">download</span>wos-proxy.mjs</button>
              <button type="button" className="ew-btn small" data-action="copy-relay" onClick={() => copy(command)}><span className="ms">content_copy</span>Copy command</button>
            </div>
            <label className="ew-field">The line wos-proxy prints (one pairing for every app)<input className="ew-input mono" data-field="wos-line" value={wosLine} onChange={(e) => setWosLine(e.target.value)} placeholder="http://127.0.0.1:7820#wos_…" spellCheck={false} autoComplete="off" /></label>
            <div className="ew-muted" data-role="relay-single">Needs Node.js 20 or newer. wos-proxy is the helper for every app that needs one (YouTube Player, Claude, Remote Machines too). Only the relay, on Node.js 18:{' '}
              <button type="button" className="ew-link" data-action="download-relay-single" onClick={() => download('webrepl-relay')}>webrepl-relay.mjs</button>, then <code>{single}</code>, leave the line empty and give its port:{' '}
              <input className="ew-input mono" data-field="relay-port" aria-label="Relay port" value={relayPort} onChange={(e) => setRelayPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))} inputMode="numeric" style={{ width: 64 }} /></div>
          </div>
        </div>
      ) : null}
      {error ? <p className="ew-error" data-status="wifi-error">{error}</p> : null}
      <div className="ew-row">
        <button type="submit" className="ew-btn small primary" data-action="wifi-connect" disabled={busy}><span className="ms">link</span>{busy ? 'Connecting…' : 'Connect'}</button>
        <button type="button" className="ew-btn small" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
  return { button, form };
}

exports.useWifiConnect = useWifiConnect;
exports.RELAY_SCRIPT_URL = RELAY_SCRIPT_URL;
exports.HELPER_SCRIPT_URL = HELPER_SCRIPT_URL;
