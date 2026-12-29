// ESP Workbench › Devices: what the radios heard, as devices.
//   - Listen with: each connected board can scan with its own radio. A board running MicroPython
//     runs scanner.js (Bluetooth LE adverts with scan responses, Wi-Fi networks every few seconds);
//     Radio adds what it decodes (ESP-SDR adverts, RTL-SDR aircraft and remotes).
//   - The list: one row per sender (inventory.js): what it is and who made it (identify.js with the
//     Bluetooth SIG and IEEE tables), decoded readings, its signal, when it was last seen, which
//     board heard it. Filters by kind, search, sort.
//   - Details: readings, the signal over the last ten minutes, everything identify.js found, the
//     raw advert, Show packets.
//   - Trackers away from their owner that keep showing up (AirTag, Find My accessories, Find My
//     Device tags, Chipolo) are flagged; Mine marks your own and silences them.
//   - Export as CSV or JSON.
// Everything shown comes off the air: it's rendered as text, never as markup.
const React = platform.getService('React');
const { useState, useEffect, useRef, useMemo } = React;

const TYPE_ORDER = ['tracker', 'phone', 'personal', 'computer', 'tablet', 'watch', 'wearable', 'headphones', 'speaker', 'tv', 'input', 'sensor', 'beacon', 'light', 'home', 'appliance', 'vehicle', 'drone', 'devboard', 'accessory', 'ap', 'hotspot', 'aircraft', 'remote', 'unknown'];
const MAX_ROWS = 500;
const SPAN = 10 * 60e3; // the signal chart: at most the last ten minutes
const SPARK = 2 * 60e3; // the row sparkline: at most the last two minutes
// A window that fits what there is: from the first point (at least `min`) up to `max`.
const fit = (pts, now, min, max) => (pts.length ? Math.min(max, Math.max(min, now - pts[0][0])) : max);
const dur = (ms) => (ms >= 60e3 ? `${Math.round(ms / 60e3)} min` : `${Math.round(ms / 1000)} s`);
const SORTS = [['seen', 'Last seen'], ['signal', 'Signal'], ['name', 'Name'], ['first', 'First seen'], ['count', 'Sightings']];
const DEFAULTS = { active: true, wifi: true, wifiEvery: 15, toPackets: true, sort: 'seen', hideStale: false, hideMine: false, types: [] };
const bars = (rssi) => (rssi == null ? 0 : [-90, -78, -67, -55].filter((t) => rssi >= t).length);
const p2 = (n) => String(n).padStart(2, '0');
const stamp = (t) => { const d = new Date(t); return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`; };
const clock = (t) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };
const lastLine = (text) => String(text).trim().split(/\r?\n/).filter(Boolean).pop() || '';
const span = (ms) => (ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${Math.floor(ms / 3600e3)} h ${Math.round((ms % 3600e3) / 60e3)} min`);

// A device's title: its own name, else what it is.
const titleOf = (d, I) => d.name || d.model || I.typeLabel(d.type);
// The display filter that shows its packets in Packets, or null.
function packetFilter(d) {
  const q = (v) => `"${String(v).replace(/["\\]/g, '')}"`;
  if (d.kind === 'ble') return (d.addresses.length ? d.addresses : [d.address]).slice(-6).map((a) => `frame.src == ${q(a)}`).join(' || ');
  if (d.kind === 'adsb') return `adsb.icao contains ${q(d.address)}`;
  if (d.kind === 'ook') { const s = /^ook:nexus:(\d+):(\d+)$/.exec(d.key); return s ? `ook.sensor == ${s[1]} && ook.channel == ${s[2]}` : d.key.startsWith('ook:ev1527:') ? `ook.ev1527.address == ${q(d.key.slice(11))}` : `ook.data == ${q(d.address)}`; }
  if (d.kind === 'ais') return `ais.mmsi == ${q(d.address)}`;
  if (d.kind === 'wpan') return `frame.src == ${q(d.address)}`;
  return null;
}

// The signal of the last two minutes (or since it was first heard), as a line.
function Spark({ history, now }) {
  const W = 56, H = 16, pts = history.filter((p) => now - p[0] <= SPARK);
  if (pts.length < 2) return <svg className="ew-dv-spark" width={W} height={H} aria-hidden="true" />;
  const win = fit(pts, now, 20e3, SPARK);
  const x = (t) => (1 - (now - t) / win) * W, y = (r) => 1 + ((-30 - Math.max(-100, Math.min(-30, r))) / 70) * (H - 2);
  return (
    <svg className="ew-dv-spark" width={W} height={H} aria-hidden="true">
      <polyline points={pts.map((p) => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ')} />
    </svg>
  );
}

// The signal over the last ten minutes (or since it was first heard), with a hover readout. Gaps
// of more than 5 s break the line.
function SignalChart({ history, now }) {
  const ref = useRef(null);
  const [w, setW] = useState(420);
  const [hover, setHover] = useState(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const RO = el.ownerDocument.defaultView.ResizeObserver;
    const ro = new RO(() => setW(Math.max(200, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 120, L = 36, R = 10, T = 8, B = 20;
  const pts = history.filter((p) => now - p[0] <= SPAN), win = fit(pts, now, 60e3, SPAN);
  const x = (t) => L + (1 - (now - t) / win) * (w - L - R);
  const y = (r) => T + ((-30 - Math.max(-100, Math.min(-30, r))) / 70) * (H - T - B);
  const segs = [];
  for (const p of pts) { const s = segs[segs.length - 1]; if (s && p[0] - s[s.length - 1][0] <= 5000) s.push(p); else segs.push([p]); }
  const onMove = (e) => {
    if (!pts.length) return;
    const box = e.currentTarget.getBoundingClientRect(), t = now - (1 - (e.clientX - box.left - L) / (w - L - R)) * win;
    let best = pts[0];
    for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    setHover(best);
  };
  return (
    <div className="ew-dv-chart" ref={ref}>
      <svg width={w} height={H} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={`Signal strength over the last ${dur(win)}`}>
        {[-90, -70, -50].map((r) => (
          <g key={r} className="grid"><line x1={L} x2={w - R} y1={y(r)} y2={y(r)} /><text x={L - 6} y={y(r) + 3.5} textAnchor="end">{r}</text></g>
        ))}
        <text className="axis" x={L} y={H - 5}>{`${dur(win)} ago`}</text>
        <text className="axis" x={L + (w - L - R) / 2} y={H - 5} textAnchor="middle">{dur(win / 2)}</text>
        <text className="axis" x={w - R} y={H - 5} textAnchor="end">now</text>
        {segs.map((s, i) => (s.length > 1
          ? <polyline key={i} className="line" points={s.map((p) => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ')} />
          : <circle key={i} className="dot" cx={x(s[0][0])} cy={y(s[0][1])} r={2} />))}
        {hover ? (
          <g className="hover">
            <line x1={x(hover[0])} x2={x(hover[0])} y1={T} y2={H - B} />
            <circle cx={x(hover[0])} cy={y(hover[1])} r={4} />
          </g>
        ) : null}
        {!pts.length ? <text className="axis" x={(L + w - R) / 2} y={H / 2} textAnchor="middle">No signal readings in the last ten minutes</text> : null}
      </svg>
      {hover ? <div className="ew-dv-tip" style={{ left: Math.min(w - 120, Math.max(0, x(hover[0]) + 8)) }}><b>{`${hover[1]} dBm`}</b>{` · ${clock(hover[0])}`}</div> : null}
    </div>
  );
}

function DevicesTab({ ctx, active }) {
  const I = ctx.load('identify'), N = ctx.load('inventory'), host = ctx.platform.host;
  const S = ctx.sightings, inv = S.inv, devs = ctx.devices;
  if (!inv.stateLoaded) { inv.fromState(ctx.readState().devicesView); inv.stateLoaded = true; }
  const [opts, setOpts] = useState(() => ({ ...DEFAULTS, ...(ctx.readState().devicesView || {}) }));
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const set = (patch) => setOpts((o) => ({ ...o, ...patch }));
  const [, setVersion] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [query, setQuery] = useState('');
  const [selKey, setSelKey] = useState(null);
  const [tables, setTables] = useState(S.tablesReady ? 'ready' : 'loading');
  const [, setScanTick] = useState(0);
  const bump = () => setScanTick((v) => v + 1);
  const errors = useRef({}); // device id → the last scan's error
  const activeRef = useRef(active);
  activeRef.current = active;

  // Saved: the options and the devices marked Mine.
  useEffect(() => { ctx.saveState({ devicesView: { ...opts, ...inv.toState() } }); }, [opts]);
  const saveMine = () => ctx.saveState({ devicesView: { ...optsRef.current, ...inv.toState() } });

  // The full name tables, once per window.
  useEffect(() => {
    let live = true;
    S.loadTables().then(() => { if (live) setTables('ready'); }, (e) => { if (live) setTables(ctx.errMsg(e)); });
    return () => { live = false; };
  }, []);

  // New sightings redraw the list (at most four times a second, while the tab is shown); a new
  // tracker alert is a toast even while it isn't.
  const alerted = useRef(new Set());
  useEffect(() => {
    const check = () => {
      for (const d of inv.alerts()) {
        if (alerted.current.has(d.key)) continue;
        alerted.current.add(d.key);
        const f = inv.following(d);
        ctx.toast(`Tracker alert: ${titleOf(d, I)} (${d.tracker.network}) is away from its owner and has been near you for ${span(f.minutes * 60e3)}.`, 'error');
      }
    };
    const off = inv.subscribe(() => { check(); if (activeRef.current) setVersion((v) => v + 1); });
    const devOff = devs.subscribe(bump);
    const capOff = ctx.capture.subscribe(() => { if (activeRef.current) bump(); }); // Radio starting or stopping
    check();
    return () => { off(); devOff(); capOff(); };
  }, []);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  // Closing the tab stops the boards' scans (main.js asks first).
  useEffect(() => () => { for (const job of ctx.scans.values()) { try { job.stop && job.stop(); } catch (_) { /* gone */ } } }, []);

  // ── Scanning ────────────────────────────────────────────────────────────────────────────
  const scan = async (dev) => {
    if (ctx.scans.has(dev.id)) return;
    if (!dev.port) { ctx.toast('Choose the board’s serial port first.'); return; }
    const SC = ctx.load('scanner'), R = ctx.load('records'), name = devs.nameOf(dev), o = optsRef.current;
    const job = { started: Date.now(), ble: 0, wifi: 0, note: '', running: false, stop: null };
    ctx.scans.set(dev.id, job);
    delete errors.current[dev.id];
    bump();
    let error = '';
    try {
      await dev.exclusive('Scanner', dev.link ? dev.baud : 115200, async (link) => {
        const { MicroPython } = ctx.load('upy');
        const mp = new MicroPython(link);
        job.stop = () => link.write('\x03');
        try {
          const lines = new SC.LineSplitter((line) => {
            const ob = SC.parseLine(line);
            if (!ob) return;
            const t = Date.now();
            if (ob.kind === 'ble') {
              job.ble++;
              S.ble(ob, name, t);
              if (optsRef.current.toPackets) { const rec = R.fromScan(ob, t, name); rec.noInventory = true; rec.source = name; ctx.capture.add(rec); }
            } else if (ob.kind === 'wifi') { job.wifi++; S.wifi(ob, name, t); }
            else if (ob.kind === 'note') { job.note = `${ob.what === 'ble' ? 'No Bluetooth' : 'No Wi-Fi'} (${ob.message})`; bump(); }
            else if (ob.kind === 'start') { job.running = true; bump(); }
          });
          const r = await mp.exec(SC.script({ active: o.active, wifi: o.wifi, wifiEvery: o.wifiEvery }), { timeout: 86400e3, stream: (text) => lines.push(text) });
          if (r.err && !/KeyboardInterrupt/.test(r.err)) error = lastLine(r.err);
        } finally { try { await mp.exitRaw(); } catch (_) { /* unplugged */ } }
      });
    } catch (e) {
      const m = ctx.errMsg(e);
      error = /No MicroPython REPL/.test(m) ? 'norepl' : m;
    } finally {
      ctx.scans.delete(dev.id);
      if (error) { errors.current[dev.id] = error; if (error !== 'norepl') ctx.toast(`${name}: ${error}`, 'error'); }
      bump();
    }
  };
  const stop = async (dev) => {
    const job = ctx.scans.get(dev.id);
    if (!job || !job.stop) return;
    try { await job.stop(); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const openFor = (dev, view) => { devs.select(dev.id); ctx.setTab(view); };

  // ── The list ────────────────────────────────────────────────────────────────────────────
  const typeSet = useMemo(() => new Set(opts.types), [opts.types]);
  const rows = N.view(inv, { types: typeSet, query, hideStale: opts.hideStale, hideMine: opts.hideMine, now, sort: opts.sort });
  const counts = N.typeCounts(inv);
  const alerts = inv.alerts(now);
  const sel = selKey ? inv.get(selKey) : null;
  const toggleType = (t) => set({ types: typeSet.has(t) ? opts.types.filter((x) => x !== t) : [...opts.types, t] });
  const setMine = (d, on) => { inv.setIgnored(d.key, on); saveMine(); };
  const showPackets = (d) => {
    const f = packetFilter(d);
    if (!f) return;
    if (ctx.showPackets) ctx.showPackets(f); else ctx.pendingFilter = f;
    ctx.setTab('packets');
  };
  const exportAs = async (kind) => {
    if (!inv.size) { ctx.toast('Nothing heard yet.'); return; }
    const target = await host.showFileDialog({ mode: 'save', title: kind === 'csv' ? 'Export Devices as CSV' : 'Export Devices as JSON', start: ctx.HOME, name: `devices-${stamp(Date.now())}.${kind}`, extensions: [kind], anchor: ctx.anchor() });
    if (!target) return;
    try {
      ctx.fs.writeFileSync(target, kind === 'csv' ? inv.toCSV() : JSON.stringify({ exported: new Date().toISOString(), devices: inv.toJSON() }, null, 1));
      ctx.announce(target.slice(0, target.lastIndexOf('/')) || '/');
      ctx.toast(`${inv.size.toLocaleString()} device${inv.size === 1 ? '' : 's'} saved to ${target.slice(target.lastIndexOf('/') + 1)}`);
    } catch (e) { ctx.toast(`Couldn't save it: ${ctx.errMsg(e)}`, 'error'); }
  };
  const clear = () => {
    if (inv.size && !ctx.win.confirm(`Forget the ${inv.size.toLocaleString()} devices heard so far? Devices marked Mine stay marked.`)) return;
    inv.clear(); alerted.current.clear(); setSelKey(null);
  };

  // Keyboard: ↑ ↓ move the selection, Escape closes the details.
  const onKey = (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === 'Escape') { setSelKey(null); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = rows.findIndex((d) => d.key === selKey), n = Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    if (rows[n]) setSelKey(rows[n].key);
  };

  // ── Render ──────────────────────────────────────────────────────────────────────────────
  const boards = devs.list.filter((d) => d.port);
  const radios = [...ctx.capture.sources];
  const shown = rows.slice(0, MAX_ROWS);
  const trackers = rows.filter((d) => d.type === 'tracker').length;
  return (
    <div className="ew-split ew-dv" onKeyDown={onKey}>
      <aside className="ew-side">
        <div className="ew-section" data-role="sources">
          <header>Listen with</header>
          {boards.length ? boards.map((d) => {
            const job = ctx.scans.get(d.id), err = errors.current[d.id], name = devs.nameOf(d);
            const busy = d.owner && d.owner !== 'Scanner';
            const live = radios.find((r) => r === `Radio · ${name}`);
            return (
              <div key={d.id} className={`ew-card ew-dv-source${job ? ' on' : ''}`} data-source-device={d.id}>
                <div className="ew-dv-source-head">
                  <span className="ms">{job ? 'radar' : 'developer_board'}</span>
                  <b>{name}</b>
                  {job
                    ? <button className="ew-btn small live" data-action="stop-scan" onClick={() => stop(d)} disabled={!job.stop}><span className="ms">stop</span>Stop</button>
                    : <button className="ew-btn small primary" data-action="scan" onClick={() => scan(d)} disabled={!!busy || d.gone} title="Scan with the board’s own Bluetooth and Wi-Fi (needs MicroPython on it)"><span className="ms">radar</span>Scan</button>}
                </div>
                <p className="ew-muted" data-status="scan">
                  {job ? (job.running ? `Scanning · ${job.ble.toLocaleString()} adverts · ${job.wifi.toLocaleString()} networks · ${N.ago(now - job.started).replace(' ago', '')}` : 'Starting…')
                    : live ? 'Radio is listening on it; what it decodes is listed here.'
                      : busy ? `In use (${d.owner}).`
                        : d.gone ? 'Unplugged.'
                          : 'Scans Bluetooth LE and Wi-Fi with the board’s own radio.'}
                </p>
                {job && job.note ? <p className="ew-muted warn">{job.note}</p> : null}
                {!job && err === 'norepl' ? (
                  <div className="ew-dv-norepl" data-role="no-repl">
                    <p className="ew-muted">This board didn’t answer as MicroPython. If it runs ESP-SDR, listen with Radio; or put MicroPython on it in Flash.</p>
                    <div className="ew-row">
                      <button className="ew-btn small" data-action="open-radio" onClick={() => openFor(d, 'radio')}><span className="ms">graphic_eq</span>Radio</button>
                      <button className="ew-btn small" data-action="open-flash" onClick={() => openFor(d, 'flash')}><span className="ms">bolt</span>Flash</button>
                    </div>
                  </div>
                ) : !job && err ? <p className="ew-muted error">{err}</p> : null}
              </div>
            );
          }) : (
            <div className="ew-dv-none">
              <p className="ew-text">No board connected. A board running MicroPython scans with its own radio; one running ESP-SDR (or an RTL-SDR dongle) listens through Radio.</p>
              {devs.serial ? <button className="ew-btn small" data-action="add-device" onClick={() => ctx.addDevice()}><span className="ms">add</span>Connect a board…</button> : null}
            </div>
          )}
          {radios.filter((r) => !boards.some((d) => r === `Radio · ${devs.nameOf(d)}`)).map((r) => <p key={r} className="ew-muted"><span className="ew-live"><i />{r}</span> adds what it decodes.</p>)}
        </div>
        <div className="ew-section">
          <header>Scan options</header>
          <label className="ew-check" title="The board asks each advertiser for its scan response, which often carries the name"><input type="checkbox" checked={opts.active} data-option="active" onChange={(e) => set({ active: e.target.checked })} />Ask for names (active scan)</label>
          <label className="ew-check"><input type="checkbox" checked={opts.wifi} data-option="wifi" onChange={(e) => set({ wifi: e.target.checked })} />Wi-Fi networks every
            <select className="ew-select ew-dv-every" value={opts.wifiEvery} onChange={(e) => set({ wifiEvery: Number(e.target.value) })} disabled={!opts.wifi} aria-label="Wi-Fi scan interval">
              {[10, 15, 30, 60].map((s) => <option key={s} value={s}>{`${s} s`}</option>)}
            </select>
          </label>
          <label className="ew-check"><input type="checkbox" checked={opts.toPackets} data-option="packets" onChange={(e) => set({ toPackets: e.target.checked })} />List adverts in Packets too</label>
          <p className="ew-muted">Changes apply the next time a board starts scanning.</p>
        </div>
        <div className="ew-section" data-role="kinds">
          <header>
            Show
            {opts.types.length ? <button className="ew-link" data-action="all-types" onClick={() => set({ types: [] })}>All kinds</button> : null}
          </header>
          <div className="ew-dv-chips">
            {TYPE_ORDER.filter((t) => counts[t] || typeSet.has(t)).map((t) => (
              <button key={t} className={`ew-dv-chip${typeSet.has(t) ? ' on' : ''}`} data-type={t} aria-pressed={typeSet.has(t)} onClick={() => toggleType(t)}>
                <span className="ms">{I.typeIcon(t)}</span>{I.typeLabel(t)}<i>{counts[t] || 0}</i>
              </button>
            ))}
            {!inv.size ? <p className="ew-muted">Kinds appear as devices are heard.</p> : null}
          </div>
          <label className="ew-check"><input type="checkbox" checked={opts.hideStale} data-option="hide-stale" onChange={(e) => set({ hideStale: e.target.checked })} />Only those heard in the last minute</label>
          <label className="ew-check"><input type="checkbox" checked={opts.hideMine} data-option="hide-mine" onChange={(e) => set({ hideMine: e.target.checked })} />Hide mine</label>
          <label className="ew-field">Sort by
            <select className="ew-select" value={opts.sort} data-option="sort" onChange={(e) => set({ sort: e.target.value })}>
              {SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
        </div>
        <div className="ew-section">
          <header>List</header>
          <div className="ew-row">
            <button className="ew-btn small" data-action="export-csv" onClick={() => exportAs('csv')}><span className="ms">table_view</span>CSV</button>
            <button className="ew-btn small" data-action="export-json" onClick={() => exportAs('json')}><span className="ms">data_object</span>JSON</button>
            <button className="ew-btn small" data-action="clear-devices" onClick={clear}><span className="ms">delete_sweep</span>Clear</button>
          </div>
          <p className="ew-muted" data-status="tables">
            {tables === 'ready' ? 'Makers from the Bluetooth SIG company list and the IEEE MAC registry.' : tables === 'loading' ? 'Loading the makers’ names…' : tables}
          </p>
        </div>
      </aside>
      <div className="ew-main">
        <div className="ew-dv-top">
          <span className="ms">search</span>
          <input className="ew-dv-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search names, makers, addresses…" spellCheck={false} data-role="device-search" onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }} />
          <span className="ew-dv-count" data-status="devices">{`${rows.length.toLocaleString()}${rows.length !== inv.size ? ` of ${inv.size.toLocaleString()}` : ''} device${inv.size === 1 ? '' : 's'}${trackers ? ` · ${trackers} tracker${trackers === 1 ? '' : 's'}` : ''}`}</span>
        </div>
        {alerts.map((d) => {
          const f = inv.following(d, now);
          return (
            <div key={d.key} className="ew-dv-alert" data-alert={d.key} role="alert">
              <span className="ms">warning</span>
              <span><b>{`${titleOf(d, I)} (${d.tracker.network})`}</b>{` is away from its owner and keeps showing up: ${f.count} times over ${span(f.minutes * 60e3)}. If it isn’t yours, someone may be tracking where you go.`}</span>
              <button className="ew-btn small" data-action="show-alert" onClick={() => setSelKey(d.key)}>Show</button>
              <button className="ew-btn small" data-action="alert-mine" onClick={() => setMine(d, true)}>It’s mine</button>
            </div>
          );
        })}
        <div className="ew-dv-list" tabIndex={0} data-role="devices">
          <div className="ew-dv-row head" aria-hidden="true"><span /><span>Device</span><span className="rd">Readings</span><span>Signal</span><span>Seen</span><span className="src">Heard by</span></div>
          {shown.map((d) => {
            const f = inv.following(d, now), mine = inv.isIgnored(d), stale = now - d.lastSeen > N.STALE;
            const sub = [d.name && d.model ? d.model : d.name ? I.typeLabel(d.type) : '', d.vendor, d.kind === 'wifi' ? `ch ${d.channel}` : ''].filter(Boolean).join(' · ');
            const readings = d.kind === 'wifi' ? [d.security || 'open'] : d.readings.filter((r) => r.label !== 'Battery').concat(d.readings.filter((r) => r.label === 'Battery')).slice(0, 3).map((r) => `${r.value}${r.unit ? ` ${r.unit}` : ''}`);
            return (
              <div key={d.key} className={`ew-dv-row${d.key === selKey ? ' selected' : ''}${stale ? ' stale' : ''}${f ? ' alert' : ''}`} data-key={d.key} data-type={d.type} onClick={() => setSelKey(d.key === selKey ? null : d.key)}>
                <span className={`ew-dv-icon${d.tracker && d.tracker.separated ? ' away' : ''}`} title={I.typeLabel(d.type)}><span className="ms">{I.typeIcon(d.type)}</span></span>
                <span className="ew-dv-name">
                  <b>{titleOf(d, I)}</b>
                  {d.tracker ? <span className={`ew-badge ${d.tracker.separated ? 'err' : 'warn'}`}>{d.tracker.separated ? 'away from owner' : d.tracker.network}</span> : null}
                  {mine ? <span className="ew-badge ok">mine</span> : null}
                  <i>{sub || d.address}</i>
                </span>
                <span className="rd">{readings.join(' · ')}</span>
                <span className="ew-dv-signal" title={d.rssi == null ? 'No signal reading' : `${d.rssi} dBm (strongest ${d.maxRssi} dBm)`}>
                  <span className={`ew-dv-bars b${bars(d.rssi)}`}><i /><i /><i /><i /></span>
                  <span className="num">{d.rssi == null ? '—' : d.rssi}</span>
                  <Spark history={d.history} now={now} />
                </span>
                <span className="ew-dv-seen"><span>{N.ago(now - d.lastSeen)}</span><i>{`×${d.count.toLocaleString()}`}</i></span>
                <span className="src">{Object.keys(d.sources).join(', ')}</span>
              </div>
            );
          })}
          {rows.length > MAX_ROWS ? <p className="ew-muted ew-pad">{`${(rows.length - MAX_ROWS).toLocaleString()} more. Search or pick a kind to narrow the list.`}</p> : null}
          {!rows.length ? (
            <div className="ew-dv-empty">
              <span className="ms">radar</span>
              <b>{inv.size ? 'Nothing matches' : 'Nothing heard yet'}</b>
              <p>{inv.size ? 'Change the search or the kinds shown.' : 'Press Scan beside a board running MicroPython, or start Radio on a board running ESP-SDR. Phones, watches, headphones, trackers, thermometers, beacons and Wi-Fi networks nearby will appear here.'}</p>
            </div>
          ) : null}
        </div>
        {sel ? <Details d={sel} now={now} I={I} N={N} inv={inv} onClose={() => setSelKey(null)} setMine={setMine} showPackets={showPackets} forget={() => { inv.remove(sel.key); setSelKey(null); }} /> : null}
      </div>
    </div>
  );
}

function Details({ d, now, I, N, inv, onClose, setMine, showPackets, forget }) {
  const mine = inv.isIgnored(d), f = inv.following(d, now), filter = packetFilter(d);
  const dist = N.distance(d.rssi, d.power1m);
  const raw = d.raw && d.raw.data ? Array.from(d.raw.data, (v) => v.toString(16).padStart(2, '0')).join(' ') : '';
  const info = [
    ['Kind', [I.typeLabel(d.type), d.model && d.model !== I.typeLabel(d.type) ? d.model : ''].filter(Boolean).join(' · ')],
    ['Maker', d.vendor ? `${d.vendor} (from the ${d.vendorFrom})` : 'unknown'],
    ['Address', d.address],
    d.addresses.length > 1 ? ['Addresses seen', d.addresses.join(', ')] : null,
    d.tracker ? ['Tracker', `${d.tracker.network}${d.tracker.kind ? ` · ${d.tracker.kind}` : ''}${d.tracker.separated ? ' · away from its owner' : d.tracker.separated === false ? ' · near its owner' : ''}${d.tracker.battery ? ` · battery ${d.tracker.battery}` : ''}`] : null,
    ['First seen', `${clock(d.firstSeen)} (${N.ago(now - d.firstSeen)})`],
    ['Last seen', `${clock(d.lastSeen)} (${N.ago(now - d.lastSeen)})`],
    ['Sightings', d.count.toLocaleString()],
    d.rssi != null ? ['Signal', `${d.rssi} dBm now, ${d.maxRssi} dBm at its strongest${dist != null ? `, roughly ${dist < 10 ? dist : Math.round(dist)} m away` : ''}`] : null,
    ['Heard by', Object.entries(d.sources).map(([k, v]) => `${k} (${v.toLocaleString()})`).join(', ') || '—'],
  ].filter(Boolean);
  const seen = new Set(info.map((x) => x[0]));
  const facts = d.facts.filter((x) => !seen.has(x[0]) && x[0] !== 'Address');
  return (
    <section className="ew-dv-detail" data-role="device-detail" data-key={d.key}>
      <header>
        <span className={`ew-dv-icon big${d.tracker && d.tracker.separated ? ' away' : ''}`}><span className="ms">{I.typeIcon(d.type)}</span></span>
        <div className="ew-dv-detail-title">
          <b data-status="detail-title">{titleOf(d, I)}</b>
          <i>{[I.typeLabel(d.type), d.vendor].filter(Boolean).join(' · ')}</i>
        </div>
        <span className="ew-spacer" />
        <button className={`ew-btn small${mine ? ' on' : ''}`} data-action="mine" aria-pressed={mine} onClick={() => setMine(d, !mine)} title="Your own device: no tracker alerts, and Hide mine hides it"><span className="ms">{mine ? 'check_circle' : 'person'}</span>{mine ? 'Mine' : 'Mark as mine'}</button>
        {filter ? <button className="ew-btn small" data-action="show-packets" onClick={() => showPackets(d)}><span className="ms">table_rows</span>Packets</button> : null}
        <button className="ew-btn small" data-action="forget" onClick={forget} title="Remove it from the list (it comes back when it's heard again)"><span className="ms">delete</span>Forget</button>
        <button className="ew-icon" data-action="close-detail" aria-label="Close the details" onClick={onClose}><span className="ms">close</span></button>
      </header>
      <div className="ew-dv-detail-body">
        <div className="ew-dv-detail-left">
          {f ? <p className="ew-text error">{`Away from its owner and seen ${f.count} times over ${span(f.minutes * 60e3)}.`}</p> : null}
          {d.readings.length ? (
            <div className="ew-dv-readings" data-role="readings">
              {d.readings.map((r) => <div key={`${r.label}|${r.unit}`} className="ew-dv-reading"><i>{r.label}</i><b>{`${r.value}${r.unit ? ` ${r.unit}` : ''}`}</b></div>)}
            </div>
          ) : null}
          {d.history.length ? <SignalChart history={d.history} now={now} /> : null}
        </div>
        <div className="ew-dv-detail-right">
          <div className="ew-grid">
            {info.map(([k, v]) => <React.Fragment key={k}><span>{k}</span><b>{v}</b></React.Fragment>)}
            {facts.map(([k, v], i) => <React.Fragment key={`f${i}`}><span>{k}</span><b>{v}</b></React.Fragment>)}
          </div>
          {raw ? <><p className="ew-muted">Advert data</p><pre className="ew-dv-raw" data-role="raw">{raw}</pre></> : null}
        </div>
      </div>
    </section>
  );
}

exports.default = DevicesTab;
exports.css = `
.ew-dv .ew-side { display: flex; flex-direction: column; }
.ew-link { border: 0; background: transparent; color: var(--accent); font: inherit; font-size: 11px; text-transform: none; letter-spacing: 0; cursor: pointer; padding: 0; }
.ew-dv-source { padding: 9px 10px 10px; }
.ew-dv-source.on { box-shadow: inset 0 0 0 1.5px var(--accent); }
.ew-dv-source-head { display: flex; align-items: center; gap: 8px; }
.ew-dv-source-head > .ms { font-size: 18px; color: var(--vs-text-3); }
.ew-dv-source.on .ew-dv-source-head > .ms { color: var(--accent); animation: ew-pulse 1.6s ease-in-out infinite; }
.ew-dv-source-head b { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-dv-source .ew-muted.warn { color: var(--warn); }
.ew-dv-source .ew-muted.error { color: var(--danger); }
.ew-dv-norepl .ew-row { margin-top: 6px; }
.ew-dv-every { height: 24px; margin-left: 2px; font-size: 11.5px; }
.ew-dv-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.ew-dv-chip { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px 0 6px; border: 0; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); font-size: 11.5px; font-weight: 550; cursor: pointer; }
.ew-dv-chip .ms { font-size: 14px; }
.ew-dv-chip i { font-style: normal; font-variant-numeric: tabular-nums; color: var(--vs-text-3); }
.ew-dv-chip:hover { color: var(--vs-text); }
.ew-dv-chip.on { background: var(--accent); color: #fff; box-shadow: none; }
.ew-dv-chip.on i { color: rgba(255, 255, 255, 0.8); }
.ew-dv-top { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--vs-separator); }
.ew-dv-top > .ms { font-size: 18px; color: var(--vs-text-3); }
.ew-dv-search { flex: 1; min-width: 0; height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); outline: none; }
.ew-dv-search:focus { box-shadow: inset 0 0 0 1px var(--accent); }
.ew-dv-count { font-size: 11.5px; color: var(--vs-text-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ew-dv-alert { display: flex; align-items: center; gap: 10px; padding: 9px 12px; background: rgba(255, 69, 58, 0.16); border-bottom: 1px solid var(--vs-separator); font-size: 12px; line-height: 1.4; color: var(--vs-text); }
.ew-dv-alert > .ms { font-size: 20px; color: var(--danger); }
.ew-dv-alert > span:not(.ms) { flex: 1; min-width: 0; }
.ew-dv-list { flex: 1; min-height: 0; overflow: auto; outline: none; }
.ew-dv-row { display: grid; grid-template-columns: 34px minmax(150px, 2.2fr) minmax(80px, 1fr) 138px 74px minmax(60px, 0.8fr); align-items: center; gap: 10px; min-height: 46px; padding: 4px 12px; border-bottom: 1px solid var(--vs-separator); font-size: 12px; cursor: default; }
.ew-dv-row:not(.head):hover { background: var(--vs-fill); }
.ew-dv-row.selected { background: var(--row-sel, rgba(10, 132, 255, 0.22)); }
.ew-dv-row.stale { opacity: 0.55; }
.ew-dv-row.alert { box-shadow: inset 3px 0 0 var(--danger); }
.ew-dv-row.head { position: sticky; top: 0; z-index: 1; min-height: 26px; background: var(--vs-dialog-bg); font-size: 10.5px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.04em; }
.ew-dv-row > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-dv-row .rd, .ew-dv-row .src { color: var(--vs-text-2); }
.ew-dv-icon { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 15px; background: var(--vs-fill-2); color: var(--vs-text-2); }
.ew-dv-icon .ms { font-size: 17px; }
.ew-dv-icon.away { box-shadow: 0 0 0 2px var(--danger); color: var(--danger); }
.ew-dv-icon.big { width: 38px; height: 38px; border-radius: 19px; flex-shrink: 0; }
.ew-dv-icon.big .ms { font-size: 21px; }
.ew-dv-name { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; }
.ew-dv-name b { font-weight: 600; color: var(--vs-text); overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.ew-dv-name .ew-badge.err { background: var(--danger); color: #fff; }
.ew-dv-name i { flex-basis: 100%; font-style: normal; font-size: 11px; color: var(--vs-text-3); overflow: hidden; text-overflow: ellipsis; }
.ew-dv-signal { display: flex; align-items: center; gap: 6px; }
.ew-dv-signal .num { width: 30px; text-align: right; font-family: var(--mono); font-size: 11px; font-variant-numeric: tabular-nums; color: var(--vs-text-2); }
.ew-dv-bars { display: inline-flex; align-items: flex-end; gap: 1.5px; height: 14px; }
.ew-dv-bars i { width: 3px; border-radius: 1px; background: var(--vs-fill-3); }
.ew-dv-bars i:nth-child(1) { height: 4px; } .ew-dv-bars i:nth-child(2) { height: 7px; } .ew-dv-bars i:nth-child(3) { height: 10px; } .ew-dv-bars i:nth-child(4) { height: 14px; }
.ew-dv-bars.b1 i:nth-child(-n+1), .ew-dv-bars.b2 i:nth-child(-n+2), .ew-dv-bars.b3 i:nth-child(-n+3), .ew-dv-bars.b4 i { background: var(--vs-text-2); }
.ew-dv-spark polyline { fill: none; stroke: var(--vs-text-3); stroke-width: 1.5; stroke-linejoin: round; stroke-linecap: round; }
.ew-dv-seen { display: flex; flex-direction: column; font-size: 11.5px; color: var(--vs-text-2); }
.ew-dv-seen i { font-style: normal; font-size: 10.5px; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.ew-dv-empty { display: flex; flex-direction: column; align-items: center; gap: 4px; max-width: 440px; margin: 48px auto; padding: 0 20px; text-align: center; color: var(--vs-text-3); line-height: 1.45; }
.ew-dv-empty > .ms { font-size: 34px; }
.ew-dv-empty b { font-size: 14px; color: var(--vs-text); }
.ew-dv-empty p { margin: 0; }
.ew-dv-detail { flex: 0 0 auto; max-height: 46%; display: flex; flex-direction: column; min-height: 0; border-top: 1px solid var(--vs-separator); }
.ew-dv-detail > header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--vs-separator); flex-wrap: wrap; }
.ew-dv-detail-title { display: flex; flex-direction: column; min-width: 0; }
.ew-dv-detail-title b { font-size: 14px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-dv-detail-title i { font-style: normal; font-size: 11.5px; color: var(--vs-text-3); }
.ew-dv-detail-body { display: flex; gap: 16px; padding: 10px 12px 12px; overflow: auto; min-height: 0; }
.ew-dv-detail-left { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.ew-dv-detail-right { flex: 1.1 1 0; min-width: 0; }
.ew-dv-readings { display: flex; flex-wrap: wrap; gap: 8px; }
.ew-dv-reading { display: flex; flex-direction: column; gap: 2px; min-width: 84px; padding: 7px 10px; border-radius: 10px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-dv-reading i { font-style: normal; font-size: 10.5px; color: var(--vs-text-3); }
.ew-dv-reading b { font-size: 16px; font-weight: 650; font-variant-numeric: tabular-nums; }
.ew-dv-chart { position: relative; width: 100%; }
.ew-dv-chart svg { display: block; }
.ew-dv-chart .grid line { stroke: var(--vs-separator); stroke-width: 1; }
.ew-dv-chart text { fill: var(--vs-text-3); font-size: 10px; font-family: var(--mono); }
.ew-dv-chart .line { fill: none; stroke: var(--accent); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.ew-dv-chart .dot { fill: var(--accent); }
.ew-dv-chart .hover line { stroke: var(--vs-text-3); stroke-dasharray: 3 3; }
.ew-dv-chart .hover circle { fill: var(--accent); stroke: var(--vs-dialog-bg); stroke-width: 2; }
.ew-dv-tip { position: absolute; top: 2px; padding: 3px 8px; border-radius: 7px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 4px 12px rgba(0, 0, 0, 0.25); font-size: 11px; color: var(--vs-text-2); white-space: nowrap; pointer-events: none; }
.ew-dv-tip b { color: var(--vs-text); }
.ew-dv-raw { margin: 4px 0 0; padding: 8px 10px; border-radius: 8px; background: var(--vs-recessed); font-family: var(--mono); font-size: 11px; line-height: 1.5; color: var(--vs-text-2); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.ew-dv-detail .ew-grid { grid-template-columns: max-content 1fr; }
@container (max-width: 760px) { .ew-dv-row { grid-template-columns: 34px minmax(130px, 2fr) 120px 66px; } .ew-dv-row .rd, .ew-dv-row .src { display: none; } .ew-dv-spark { display: none; } .ew-dv-detail-body { flex-direction: column; } }
`;
