// ESP Workbench › Wi-Fi: connect to a MicroPython board's WebREPL, from the MicroPython tab or the
// Console. useWifiConnect(ctx, view) gives { button, form }: the tab puts the button in its
// toolbar and the form under it. The form has the address (default 192.168.4.1, the board's own
// network, as the Web file manager example makes it), the port (8266) and the password, which is
// kept in memory only. On an HTTPS page the browser won't open ws:// to the local network, so the
// form explains the relay on this computer (webrepl-relay.mjs) and connects through it.
const React = platform.getService('React');
const { useState } = React;

// The relay people download comes from the deployed static copy (D1), never the vfs copy.
const RELAY_SCRIPT_URL = '/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs';

async function downloadRelay(win) {
  const res = await fetch(RELAY_SCRIPT_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const url = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
  const a = win.document.createElement('a');
  a.href = url; a.download = 'webrepl-relay.mjs';
  win.document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

const topLocation = (ctx) => { try { return (ctx.win.top || ctx.win).location; } catch (_) { return ctx.win.location; } };

function useWifiConnect(ctx, view) {
  const W = ctx.load('webrepl');
  const saved = ctx.readState().webrepl || {};
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState(typeof saved.host === 'string' && saved.host.length <= 253 ? saved.host : W.DEFAULTS.host);
  const [port, setPort] = useState(String(Number.isInteger(saved.port) ? saved.port : W.DEFAULTS.port));
  const [relayPort, setRelayPort] = useState(String(Number.isInteger(saved.relayPort) ? saved.relayPort : W.DEFAULTS.relayPort));
  // In memory for this window, so a second tab or a reconnect doesn't ask again.
  const [password, setPassword] = useState(ctx.webreplPassword || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const loc = topLocation(ctx);
  const relay = W.relayNeeded(loc.protocol, host.trim().toLowerCase());
  const command = `node webrepl-relay.mjs ${loc.origin}${Number(relayPort) !== W.DEFAULTS.relayPort ? ` --port ${Number(relayPort) || W.DEFAULTS.relayPort}` : ''}`;

  const connect = async (e) => {
    if (e) e.preventDefault();
    setError('');
    let opts;
    try {
      opts = { host: host.trim(), port: Number(port), password, relay: relay ? Number(relayPort) : 0 };
      W.checkTarget(opts);
      W.checkPassword(password);
    } catch (err) { setError(ctx.errMsg(err)); return; }
    ctx.saveState({ webrepl: { host: opts.host.toLowerCase(), port: opts.port, relayPort: Number(relayPort) || W.DEFAULTS.relayPort } });
    ctx.webreplPassword = password;
    setBusy(true);
    try { await ctx.connectWebRepl(opts, view); setOpen(false); }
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
          <div>This page is on HTTPS, so the browser won't open a plain <code>ws://</code> link to your network, only to this computer. Run the relay here once; it forwards to boards on your local network and only for this page:
            <code className="ew-cmd" data-role="relay-command">{command}</code>
            <div className="ew-row">
              <button type="button" className="ew-btn small" data-action="download-relay" onClick={() => downloadRelay(ctx.win).catch((err) => setError(`The relay couldn't be downloaded: ${ctx.errMsg(err)}`))}><span className="ms">download</span>webrepl-relay.mjs</button>
              <button type="button" className="ew-btn small" data-action="copy-relay" onClick={() => ctx.win.navigator.clipboard.writeText(command).then(() => ctx.toast('Copied'), () => ctx.toast('Copy failed', 'error'))}><span className="ms">content_copy</span>Copy command</button>
              <label className="ew-inline">Relay port<input className="ew-input mono" data-field="relay-port" value={relayPort} onChange={(e) => setRelayPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))} inputMode="numeric" style={{ width: 64 }} /></label>
            </div>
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
