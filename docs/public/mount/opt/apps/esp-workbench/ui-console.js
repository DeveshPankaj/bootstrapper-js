// ESP Workbench › Console: a serial monitor. What the board prints goes through the Device's
// ConsoleBus (main.js), so output that arrived before this tab opened, or while Flash or
// MicroPython had the port, is shown too. Keys typed in the terminal go to the board.
// xterm.js (SRI) is loaded into the window's own document; without it the tab shows plain text.
// A board over Wi-Fi (WebREPL, Wi-Fi… here or in MicroPython) works the same, without baud or RTS.
const React = platform.getService('React');
const { useState, useEffect, useRef } = React;

const BAUDS = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600, 1500000, 2000000];
const ENDINGS = { none: '', lf: '\n', cr: '\r', crlf: '\r\n' };
const THEMES = {
  dark: {
    background: 'rgba(0, 0, 0, 0)', foreground: '#e9e9ec', cursor: '#e9e9ec', cursorAccent: '#1c1c1e', selectionBackground: 'rgba(10, 132, 255, 0.38)',
    black: '#1c1c1e', red: '#ff6b62', green: '#4cd964', yellow: '#ffd60a', blue: '#5ac8fa', magenta: '#d38cff', cyan: '#64d2ff', white: '#d1d1d6',
    brightBlack: '#8e8e93', brightRed: '#ff8a80', brightGreen: '#7ae58b', brightYellow: '#ffe066', brightBlue: '#8ad6ff', brightMagenta: '#e3b0ff', brightCyan: '#99e3ff', brightWhite: '#ffffff',
  },
  light: {
    background: 'rgba(0, 0, 0, 0)', foreground: '#1d1d1f', cursor: '#1d1d1f', cursorAccent: '#ffffff', selectionBackground: 'rgba(0, 122, 255, 0.25)',
    black: '#1d1d1f', red: '#c41a16', green: '#1a7f37', yellow: '#8a6100', blue: '#0b4fd1', magenta: '#9b2fae', cyan: '#0e7490', white: '#6e6e73',
    brightBlack: '#8e8e93', brightRed: '#e0352b', brightGreen: '#248a3d', brightYellow: '#a06f00', brightBlue: '#1e66f5', brightMagenta: '#b03fc4', brightCyan: '#0891b2', brightWhite: '#3a3a3c',
  },
};
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b[()][0-9A-Za-z]/g, '');

function ConsoleTab({ ctx, active }) {
  const device = ctx.device, host = ctx.platform.host;
  const saved = ctx.readState().console || {};
  const [baud, setBaud] = useState(BAUDS.includes(saved.baud) ? saved.baud : 115200);
  const [ending, setEnding] = useState(ENDINGS[saved.ending] != null ? saved.ending : 'crlf');
  const [line, setLine] = useState('');
  const [mode, setMode] = useState('loading'); // 'xterm' | 'text' | 'loading'
  const [text, setText] = useState('');
  const [, bump] = useState(0);
  const hostRef = useRef(null), termRef = useRef(null), fitRef = useRef(null), inputRef = useRef(null);
  useEffect(() => device.subscribe(() => bump((v) => v + 1)), []);
  useEffect(() => { ctx.saveState({ console: { baud, ending } }); }, [baud, ending]);

  const send = async (data) => {
    if (!device.link) { ctx.toast('Open the port first.'); return; }
    if (device.owner) { ctx.toast(`The port is in use (${device.owner}).`); return; }
    try { await device.link.write(data); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  // The terminal, once.
  useEffect(() => {
    const el = hostRef.current;
    let disposed = false, unsub = null, appearanceSub = null, ro = null;
    const doc = el.ownerDocument;
    const decoder = new TextDecoder();
    const startText = () => {
      setMode('text');
      const MAX = 200000;
      let buf = stripAnsi(decoder.decode(device.console.history()));
      setText(buf.slice(-MAX));
      unsub = device.console.subscribe((b) => { buf = (buf + stripAnsi(decoder.decode(b, { stream: true }))).slice(-MAX); setText(buf); });
    };
    ctx.loadXterm(doc).then(({ Terminal, FitAddon }) => {
      if (disposed) return;
      if (typeof Terminal !== 'function') throw new Error('xterm.js missing');
      const appearance = () => (doc.documentElement.getAttribute('data-appearance') === 'light' ? 'light' : 'dark');
      const term = new Terminal({
        convertEol: true, allowTransparency: true, scrollback: 10000, cursorBlink: false, fontSize: 12.5,
        fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace', theme: THEMES[appearance()],
      });
      const fit = FitAddon ? new FitAddon() : null;
      if (fit) term.loadAddon(fit);
      term.open(el);
      termRef.current = term; fitRef.current = fit;
      setMode('xterm');
      const refit = () => { if (fit && el.clientWidth > 0 && el.clientHeight > 0) { try { fit.fit(); } catch (_) { /* not laid out */ } } };
      refit();
      term.write(device.console.history());
      unsub = device.console.subscribe((b) => term.write(b));
      term.onData((d) => sendRef.current(d));
      ro = new doc.defaultView.ResizeObserver(refit);
      ro.observe(el);
      appearanceSub = host.appearance$ && host.appearance$.subscribe((a) => { term.options.theme = THEMES[a === 'light' ? 'light' : 'dark']; });
    }).catch((e) => { if (!disposed) { console.warn('esp-workbench: xterm', e); startText(); } });
    return () => {
      disposed = true;
      if (unsub) unsub();
      if (appearanceSub) appearanceSub.unsubscribe();
      if (ro) ro.disconnect();
      const term = termRef.current;
      termRef.current = null;
      // xterm 5.3 queues animation frames that throw if they run after dispose: remove first.
      if (term) { try { term.element && term.element.remove(); } catch (_) { /* gone */ } setTimeout(() => { try { term.dispose(); } catch (_) { /* gone */ } }, 100); }
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    const t = termRef.current, fit = fitRef.current, el = hostRef.current;
    if (fit && el && el.clientWidth > 0) { try { fit.fit(); } catch (_) { /* not laid out */ } }
    if (t) t.focus();
  }, [active, mode]);

  const open = async () => { try { await device.ensureLink(baud); device.console.note(`port open at ${baud} baud`); if (termRef.current) termRef.current.focus(); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); } };
  const close = async () => { await device.closeLink(); device.console.note('port closed'); };
  const changeBaud = async (b) => {
    setBaud(b);
    if (device.link && !device.owner) { try { await device.ensureLink(b); device.console.note(`${b} baud`); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); } }
  };
  const reset = async () => {
    try { const link = await device.ensureLink(device.link ? device.baud : baud); device.console.note('reset'); await link.reset(); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const clear = () => { device.console.clear(); if (termRef.current) termRef.current.reset(); setText(''); };
  const saveLog = async () => {
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const name = `serial-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.log`;
    const target = await host.showFileDialog({ mode: 'save', title: 'Save the Serial Log', start: ctx.HOME, name, extensions: ['log', 'txt'], anchor: ctx.anchor() });
    if (!target) return;
    try {
      const body = stripAnsi(new TextDecoder().decode(device.console.history())).replace(/\r\n?/g, '\n');
      ctx.fs.writeFileSync(target, body);
      ctx.announce(target.slice(0, target.lastIndexOf('/')) || '/');
      ctx.toast(`Saved ${target.slice(target.lastIndexOf('/') + 1)}`);
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const submit = (e) => {
    e.preventDefault();
    send(line + ENDINGS[ending]);
    setLine('');
  };
  const wifi = ctx.load('ui-webrepl').useWifiConnect(ctx, 'console');
  const ctrl = (ch, label) => <button className="ew-btn small" onClick={() => send(String.fromCharCode(ch))} disabled={!device.link || !!device.owner} title={label}>{`Ctrl-${String.fromCharCode(64 + ch)}`}</button>;

  const state = !device.port ? 'No device chosen.' : device.owner ? `${device.owner} is using the port. What it prints shows here when it's done.`
    : device.wifi ? (device.link ? `Over Wi-Fi (WebREPL ${device.port.webrepl}). Type in the terminal to send keys.` : 'WebREPL hung up. Open connects again.')
      : device.link ? `Open at ${device.baud.toLocaleString()} baud. Type in the terminal to send keys.` : device.gone ? 'The device was unplugged.' : 'The port is closed.';
  return (
    <div className="ew-console">
      <div className="ew-console-bar">
        {device.link ? <button className="ew-btn" data-action="close" onClick={close} disabled={!!device.owner}><span className="ms">link_off</span>Close</button>
          : <button className="ew-btn primary" data-action="open" onClick={open} disabled={!device.port || !!device.owner}><span className="ms">power</span>Open</button>}
        {device.wifi ? null : (
          <select className="ew-select" value={baud} onChange={(e) => changeBaud(Number(e.target.value))} aria-label="Baud rate" data-role="baud">
            {BAUDS.map((b) => <option key={b} value={b}>{`${b.toLocaleString()} baud`}</option>)}
          </select>
        )}
        {device.wifi ? null : <button className="ew-btn" data-action="reset" onClick={reset} disabled={!device.port || !!device.owner} title="Restart the board (RTS)"><span className="ms">restart_alt</span>Reset</button>}
        {wifi.button}
        <span className="ew-console-state" data-status="console">{state}</span>
        <button className="ew-btn small" data-action="save-log" onClick={saveLog}><span className="ms">save</span>Save log…</button>
        <button className="ew-btn small" data-action="clear" onClick={clear}><span className="ms">delete</span>Clear</button>
      </div>
      {wifi.form ? <div className="ew-console-wifi">{wifi.form}</div> : null}
      <div className={`ew-term${mode === 'xterm' ? '' : ' hidden'}`} ref={hostRef} data-role="terminal" />
      {mode === 'text' ? <pre className="ew-log ew-console-text" data-role="console-text">{text}</pre> : null}
      {mode === 'loading' ? <div className="ew-empty">Loading the terminal…</div> : null}
      <form className="ew-send" onSubmit={submit}>
        <input ref={inputRef} className="ew-input mono" value={line} onChange={(e) => setLine(e.target.value)} placeholder="Send a line" aria-label="Line to send" data-role="send-line" disabled={!device.link || !!device.owner} />
        <select className="ew-select" value={ending} onChange={(e) => setEnding(e.target.value)} aria-label="Line ending">
          <option value="none">No line ending</option><option value="lf">LF</option><option value="cr">CR</option><option value="crlf">CR LF</option>
        </select>
        <button className="ew-btn" type="submit" disabled={!device.link || !!device.owner}><span className="ms">send</span>Send</button>
        {ctrl(3, 'Interrupt (MicroPython: stop the program)')}
        {ctrl(4, 'MicroPython: soft reset')}
      </form>
    </div>
  );
}

exports.default = ConsoleTab;
exports.css = `
.ew-console { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.ew-console-bar { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border-bottom: 1px solid var(--vs-separator); flex-wrap: wrap; }
.ew-console-bar .ew-select { height: 30px; border-radius: 999px; padding: 0 10px; }
.ew-console-state { flex: 1; min-width: 160px; color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-term { flex: 1; min-height: 0; padding: 8px 4px 4px 12px; overflow: hidden; }
.ew-term.hidden { display: none; }
.ew-term .xterm { height: 100%; }
.ew-term .xterm-viewport { background: transparent !important; }
.ew-term .xterm-viewport::-webkit-scrollbar { width: 8px; } .ew-term .xterm-viewport::-webkit-scrollbar-thumb { background: var(--vs-scroll); border-radius: 4px; }
.ew-console-text { color: var(--vs-text); }
.ew-console-wifi { padding: 0 12px 10px; border-bottom: 1px solid var(--vs-separator); max-width: 560px; }
.ew-send { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--vs-separator); }
.ew-send .ew-input { flex: 1; height: 30px; border-radius: 999px; padding: 0 14px; }
.ew-send .ew-select { height: 30px; border-radius: 999px; }
`;
