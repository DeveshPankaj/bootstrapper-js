// Task Manager: the open windows (apps) and the systemd services, with a details pane (show, end
// or force quit a window; start, stop, restart a service, run it at boot, read its log) and a
// live Performance view. A React app rendered into its window's document, in the glass look.
const platform = window.platform;
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo } = React;
const topWin = platform.window; // the desktop: every window shares its main thread and heap

const cmd = (name, ...args) => {
  const c = platform.host.getCommand(name);
  return c ? c.exec(...args) : undefined;
};
const cls = (...xs) => xs.filter(Boolean).join(' ');
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// ── Formatting ───────────────────────────────────────────────────────────────
function fmtDuration(ms) {
  if (ms == null || ms < 0) return '—';
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}
function fmtBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
const fmtClock = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—');

// ── Data ─────────────────────────────────────────────────────────────────────
// systemd itself (PID 1, `systemd.self`), the windows (`process.list`) and the units
// (`systemd.list`, src/core/systemd.ts) in one row shape, so they sort and group together.
const UNIT_ICONS = { cron: 'schedule', widgets: 'widgets', shell: 'terminal', heartbeat: 'monitor_heart', 'disk-usage-logger': 'hard_drive' };
const unitShort = (name) => String(name).replace(/\.service$/, '');
function buildRows() {
  const self = cmd('systemd.self');
  const system = self ? [{
    id: 'systemd-1', kind: 'system', pid: self.pid, name: self.name, title: self.name, sub: self.description,
    icon: 'memory', state: 'active', startedAt: self.startedAt, description: self.description,
  }] : [];
  const apps = (cmd('process.list') || []).map((p) => ({
    id: `app-${p.pid}`, kind: 'app', pid: p.pid, name: p.name, title: p.title || p.name, sub: p.name,
    icon: p.icon || 'apps', state: p.active ? 'active' : p.minimized ? 'minimized' : 'background',
    startedAt: p.startedAt, services: p.services || [],
  }));
  const services = (cmd('systemd.list') || []).map((u) => ({
    id: `svc-${u.name}`, kind: 'service', pid: u.mainPid, name: u.name, title: unitShort(u.name), sub: u.description || '',
    icon: UNIT_ICONS[unitShort(u.name)] || 'settings', state: u.status, startedAt: u.startedAt, unit: u,
  }));
  return { system, apps, services };
}
const KIND_LABELS = { app: 'App', service: 'Service', system: 'System' };
const STATUS = {
  app: { active: ['Active', 'green'], background: ['Open', 'accent'], minimized: ['Minimized', 'gray'] },
  service: { active: ['Running', 'green'], activating: ['Starting…', 'amber'], deactivating: ['Stopping…', 'amber'], inactive: ['Stopped', 'gray'], failed: ['Failed', 'red'] },
  system: { active: ['Running', 'green'] },
};
const statusOf = (row) => (STATUS[row.kind] || {})[row.state] || [String(row.state), 'gray'];
const isRunning = (row) => row.kind !== 'service' || row.state === 'active' || row.state === 'activating';
const uptimeOf = (row, now) => (row.startedAt && isRunning(row) ? Math.max(0, now - row.startedAt) : null);

const COLUMNS = [
  { key: 'title', label: 'Name' },
  { key: 'kind', label: 'Type' },
  { key: 'pid', label: 'PID' },
  { key: 'state', label: 'Status' },
  { key: 'uptime', label: 'Uptime' },
];
function sortRows(rows, key, dir, now) {
  const val = (r) => (key === 'uptime' ? uptimeOf(r, now) : key === 'state' ? statusOf(r)[0] : key === 'kind' ? KIND_LABELS[r.kind] : r[key]);
  const mul = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = val(a), bv = val(b);
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return (typeof av === 'string' ? av.localeCompare(bv) : av - bv) * mul;
  });
}
const matches = (row, q) => !q || [row.title, row.name, row.sub, String(row.pid ?? ''), KIND_LABELS[row.kind]].some((s) => s && String(s).toLowerCase().includes(q));

// ── Performance sampling ─────────────────────────────────────────────────────
// Browsers don't report CPU use. Every window runs on the desktop's main thread, so a busy
// app shows up as timer delay, long tasks and dropped frames, which is what's sampled here.
const HISTORY = 60;
function startSampler(onSample) {
  const w = topWin, perf = w.performance;
  let frames = 0, lagMax = 0, longCount = 0, longMs = 0, raf = 0;
  let lastLag = perf.now(), lastTick = perf.now();
  const frame = () => { frames++; raf = w.requestAnimationFrame(frame); };
  raf = w.requestAnimationFrame(frame);
  const lagTimer = w.setInterval(() => { const t = perf.now(); lagMax = Math.max(lagMax, t - lastLag - 100); lastLag = t; }, 100);
  let observer = null;
  try {
    observer = new w.PerformanceObserver((list) => { for (const e of list.getEntries()) { longCount++; longMs += e.duration; } });
    observer.observe({ type: 'longtask' });
  } catch (_) { observer = null; }
  const tick = w.setInterval(() => {
    const t = perf.now(), secs = Math.max(0.001, (t - lastTick) / 1000);
    lastTick = t;
    const mem = perf.memory;
    onSample({
      at: Date.now(),
      heap: mem ? mem.usedJSHeapSize : null,
      heapLimit: mem ? mem.jsHeapSizeLimit : null,
      fps: w.document.hidden ? null : Math.round(frames / secs),
      lag: Math.max(0, Math.round(lagMax)),
      longTasks: longCount, longMs: Math.round(longMs),
    });
    frames = 0; lagMax = 0; longCount = 0; longMs = 0;
  }, 1000);
  return () => { w.cancelAnimationFrame(raf); w.clearInterval(lagTimer); w.clearInterval(tick); if (observer) observer.disconnect(); };
}
const heapNow = () => { try { return topWin.performance.memory ? topWin.performance.memory.usedJSHeapSize : null; } catch (_) { return null; } };

// ── Small components ─────────────────────────────────────────────────────────
const Icon = ({ name, className }) => <span className={cls('ms', className)} aria-hidden="true">{name}</span>;
const Btn = ({ icon, kind, children, ...rest }) => (
  <button type="button" className={cls('tm-btn', kind)} {...rest}>{icon && <Icon name={icon} />}{children}</button>
);
const IconBtn = ({ icon, title, ...rest }) => (
  <button type="button" className="tm-icon-btn" title={title} aria-label={title} {...rest}><Icon name={icon} /></button>
);
const Status = ({ row }) => {
  const [label, color] = statusOf(row);
  return (
    <span className="tm-status" style={{ '--c': `var(--${color})` }}>
      <span className={cls('tm-dot', /…$/.test(label) && 'pulse')} />{label}
    </span>
  );
};
const Tile = ({ row, big }) => (
  <span className={cls('tm-tile', row.kind, row.state === 'failed' && 'failed', big && 'big')}><Icon name={row.icon} /></span>
);
const KV = ({ rows }) => (
  <div className="tm-kv">
    {rows.filter(Boolean).map(([k, v, mono]) => (
      <div className="tm-kv-row" key={k}><span className="tm-kv-key">{k}</span><span className={cls('tm-kv-val', mono && 'mono')}>{v}</span></div>
    ))}
  </div>
);
const Section = ({ title, aside, children }) => (
  <section className="tm-section">
    <div className="tm-section-title"><span>{title}</span>{aside}</div>
    {children}
  </section>
);

// A line chart of the last minute, newest on the right.
const Spark = ({ values, max, color }) => {
  const W = 300, H = 64;
  const vals = values.map((v) => (v == null ? 0 : v));
  if (vals.length < 2) return <div className="tm-spark empty" />;
  const ceil = Math.max(max || 0, Math.max(...vals) * 1.25, 1); // headroom, so a steady value isn't drawn on the top edge
  const step = W / (HISTORY - 1);
  const x0 = (HISTORY - vals.length) * step;
  const pts = vals.map((v, i) => [x0 + i * step, H - 2 - (v / ceil) * (H - 6)]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const area = `${line}L${pts[pts.length - 1][0].toFixed(1)},${H}L${pts[0][0].toFixed(1)},${H}Z`;
  return (
    <svg className="tm-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ color: `var(--${color})` }} aria-hidden="true">
      <path className="grid" d={`M0,${H / 2}H${W}`} />
      <path className="area" d={area} />
      <path className="line" d={line} />
    </svg>
  );
};

// ── Processes table ──────────────────────────────────────────────────────────
const SortHeader = ({ col, sort, onSort }) => {
  const active = sort.key === col.key;
  return (
    <th className={cls('tm-sortable', active && 'sorted')} onClick={() => onSort(col.key)} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      {col.label}{active && <Icon name={sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward'} />}
    </th>
  );
};

const Row = ({ row, now, indent, selected, own, onSelect, act }) => (
  <tr className={cls('tm-row', selected && 'selected')} aria-selected={selected} data-id={row.id}
    onClick={() => onSelect(row.id)} onDoubleClick={() => row.kind === 'app' && act.show(row)}>
    <td className="tm-name-cell" style={indent ? { paddingLeft: 12 + indent } : undefined}>
      <div className="tm-name">
        <Tile row={row} />
        <div className="tm-names">
          <span className="tm-row-title">{row.title}</span>
          {row.sub && row.sub !== row.title && <span className="tm-row-subname">{row.sub}</span>}
        </div>
        {own && <span className="tm-own">This window</span>}
      </div>
    </td>
    <td className="tm-muted">{KIND_LABELS[row.kind] || row.kind}</td>
    <td className="tm-muted tm-tabular">{row.pid ?? '—'}</td>
    <td><Status row={row} /></td>
    <td className="tm-muted tm-tabular">{fmtDuration(uptimeOf(row, now))}</td>
    <td className="tm-row-actions" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {row.kind === 'app' && <span>
        <IconBtn icon="open_in_new" title="Show the window" onClick={() => act.show(row)} />
        <button type="button" className="tm-action end" onClick={() => act.end(row)}>End</button>
      </span>}
      {row.kind === 'service' && <span>
        {isRunning(row) && <IconBtn icon="restart_alt" title="Restart" onClick={() => act.restart(row)} />}
        <button type="button" className="tm-action" onClick={() => (isRunning(row) ? act.stop(row) : act.start(row))}>{isRunning(row) ? 'Stop' : 'Start'}</button>
      </span>}
    </td>
  </tr>
);

const GroupHeader = ({ label, count, collapsed, onToggle, indent }) => (
  <tr className="tm-group-row" onClick={onToggle} aria-expanded={!collapsed}>
    <td colSpan={COLUMNS.length + 1} style={{ paddingLeft: 12 + indent }}>
      <Icon name="chevron_right" className={cls('tm-chevron', !collapsed && 'open')} />
      <span className="tm-group-label">{label}</span>
      <span className="tm-group-count">{count}</span>
    </td>
  </tr>
);

// ── Details pane ─────────────────────────────────────────────────────────────
const JournalLine = ({ line }) => {
  const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s(.*)$/.exec(line);
  const msg = m ? m[2] : line;
  return (
    <div className={cls('tm-log-line', /\b(fail|failed|error|crash)/i.test(msg) && 'err')}>
      {m && <span className="tm-log-time">{fmtClock(Date.parse(m[1]))}</span>}
      <span className="tm-log-msg">{msg}</span>
    </div>
  );
};
const Journal = ({ name, tick }) => {
  const lines = useMemo(() => cmd('systemd.journal', name, 100) || [], [name, tick]);
  const box = useRef(null);
  const stick = useRef(true);
  useEffect(() => { const el = box.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [lines.length, name]);
  return (
    <div className="tm-log" ref={box} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
      {lines.length ? lines.map((l, i) => <JournalLine key={i} line={l} />) : <div className="tm-log-empty">Nothing logged yet.</div>}
    </div>
  );
};

const Inspector = ({ row, now, own, counts, act, onClose }) => {
  const [label] = statusOf(row);
  const head = (
    <div className="tm-insp-head">
      <Tile row={row} big />
      <div className="tm-insp-names">
        <h2>{row.title}</h2>
        <p>{KIND_LABELS[row.kind]}{row.pid != null ? ` · PID ${row.pid}` : ' · not running'}</p>
      </div>
      <IconBtn icon="close" title="Close details" onClick={onClose} />
    </div>
  );
  if (row.kind === 'app') {
    return (
      <aside className="tm-inspector" aria-label={`${row.title} details`}>
        {head}
        <div className="tm-insp-status"><Status row={row} />{own && <span className="tm-own">This window</span>}</div>
        <div className="tm-insp-actions">
          <Btn kind="primary" icon="open_in_new" onClick={() => act.show(row)}>Show</Btn>
          <Btn icon="close" onClick={() => act.end(row)}>End Task</Btn>
          <Btn kind="danger" icon="dangerous" onClick={() => act.forceQuit(row)}>Force Quit</Btn>
        </div>
        <Section title="Details">
          <KV rows={[
            ['Command', row.name, true],
            ['Opened', fmtClock(row.startedAt)],
            ['Uptime', fmtDuration(uptimeOf(row, now))],
            ['Window', label],
          ]} />
        </Section>
        <Section title="Services It Uses" aside={<span className="tm-count">{row.services.length}</span>}>
          {row.services.length
            ? <div className="tm-chips">{row.services.map((s) => <span className="tm-chip" key={s}>{s}</span>)}</div>
            : <div className="tm-note">None so far.</div>}
        </Section>
        <p className="tm-note">End Task asks the app to close, as its close button does. Force Quit closes it at once, without letting it save. Windows share one memory heap, shown under Performance.</p>
      </aside>
    );
  }
  if (row.kind === 'service') {
    const u = row.unit, running = isRunning(row);
    return (
      <aside className="tm-inspector" aria-label={`${row.title} details`}>
        {head}
        <div className="tm-insp-status"><Status row={row} />{u.restartCount > 0 && <span className="tm-own">{plural(u.restartCount, 'restart')}</span>}</div>
        <p className="tm-insp-desc">{u.description}</p>
        <div className="tm-insp-actions">
          {running
            ? <Btn icon="stop_circle" onClick={() => act.stop(row)}>Stop</Btn>
            : <Btn kind="primary" icon="play_arrow" onClick={() => act.start(row)}>Start</Btn>}
          <Btn icon="restart_alt" onClick={() => act.restart(row)}>Restart</Btn>
        </div>
        <label className="tm-toggle">
          <input type="checkbox" checked={!!u.enabled} onChange={(e) => act.setEnabled(row, e.target.checked)} />
          <span className="tm-switch" aria-hidden="true" />
          <span><b>Start at boot</b><small>systemd starts it when the desktop loads.</small></span>
        </label>
        {u.lastError && <div className="tm-error-box" role="alert"><Icon name="error" /><span>{u.lastError}</span></div>}
        <Section title="Log" aside={<span className="tm-note">/var/log/systemd/{u.name}.log</span>}>
          <Journal name={u.name} tick={now} />
        </Section>
        <Section title="Details">
          <KV rows={[
            ['Unit', u.name, true],
            ['Runs', u.execStart, true],
            ['Restart', u.restart === 'no' ? 'Never' : u.restart === 'always' ? 'Always' : u.restart === 'on-failure' ? 'If it fails' : u.restart],
            ['Started', running ? fmtClock(row.startedAt) : '—'],
            ['Uptime', fmtDuration(uptimeOf(row, now))],
          ]} />
        </Section>
      </aside>
    );
  }
  return (
    <aside className="tm-inspector" aria-label="systemd details">
      {head}
      <div className="tm-insp-status"><Status row={row} /></div>
      <p className="tm-insp-desc">{row.description}. It starts the services at boot, restarts them by their policy, and can't be stopped.</p>
      <Section title="Details">
        <KV rows={[
          ['Started', fmtClock(row.startedAt)],
          ['Uptime', fmtDuration(uptimeOf(row, now))],
          ['Services', `${counts.running} of ${counts.services} running`],
          ['Windows', String(counts.apps)],
        ]} />
      </Section>
    </aside>
  );
};

// ── Performance ──────────────────────────────────────────────────────────────
const Card = ({ icon, title, color, value, sub, children }) => (
  <div className="tm-card" style={{ '--c': `var(--${color})` }}>
    <div className="tm-card-head"><Icon name={icon} />{title}</div>
    <div className="tm-card-value">{value}</div>
    <div className="tm-card-sub">{sub}</div>
    {children}
  </div>
);
const Axis = () => <div className="tm-spark-axis"><span>60 s ago</span><span>now</span></div>;
const Performance = ({ samples, storage, counts }) => {
  const last = samples[samples.length - 1] || {};
  const recent = samples.slice(-5);
  const lag = recent.length ? Math.max(...recent.map((s) => s.lag)) : 0;
  const longTasks = samples.reduce((n, s) => n + s.longTasks, 0);
  const longMs = samples.reduce((n, s) => n + s.longMs, 0);
  const [resp, respColor] = lag < 50 ? ['Smooth', 'green'] : lag < 250 ? ['Busy', 'amber'] : ['Struggling', 'red'];
  const heapPct = last.heap && last.heapLimit ? Math.round((last.heap / last.heapLimit) * 100) : null;
  const storePct = storage && storage.quota ? (storage.usage / storage.quota) * 100 : null;
  return (
    <div className="tm-perf">
      <div className="tm-cards">
        <Card icon="memory_alt" title="Memory" color="accent"
          value={last.heap != null ? fmtBytes(last.heap) : 'Not reported'}
          sub={last.heap != null ? `JavaScript heap of the desktop and its windows · ${heapPct}% of ${fmtBytes(last.heapLimit)}` : "This browser doesn't report memory use."}>
          <Spark values={samples.map((s) => s.heap)} color="accent" />
          <Axis />
        </Card>
        <Card icon="speed" title="Responsiveness" color={respColor}
          value={resp}
          sub={`Delay ${lag} ms · ${plural(longTasks, 'long task')} in the last minute${longTasks ? ` (${fmtDuration(longMs).replace(/^0s$/, `${longMs} ms`)})` : ''}`}>
          <Spark values={samples.map((s) => s.lag)} max={100} color={respColor} />
          <Axis />
        </Card>
        <Card icon="animation" title="Frame Rate" color="teal"
          value={last.fps != null ? `${last.fps} fps` : '—'}
          sub="Frames the desktop draws per second; it drops while the main thread is busy.">
          <Spark values={samples.map((s) => s.fps)} max={60} color="teal" />
          <Axis />
        </Card>
        <Card icon="hard_drive" title="Storage" color="purple"
          value={storage ? fmtBytes(storage.usage) : '—'}
          sub={storage ? `Used by this site's files and data · ${storePct < 0.1 ? '<0.1' : storePct.toFixed(1)}% of ${fmtBytes(storage.quota)}` : "This browser doesn't report storage use."}>
          <div className="tm-meter"><span style={{ width: `${Math.max(storePct || 0, storage ? 1 : 0)}%` }} /></div>
          <div className="tm-activity">
            <span><b>{counts.apps}</b> {counts.apps === 1 ? 'window' : 'windows'}</span>
            <span><b>{counts.running}</b> of {counts.services} services running</span>
            {counts.failed > 0 && <span className="err"><b>{counts.failed}</b> failed</span>}
          </div>
        </Card>
      </div>
      <p className="tm-note">Browsers don't report CPU use per app. Every window runs on the desktop's main thread, so a busy app shows up here as delay, long tasks and dropped frames.</p>
    </div>
  );
};

// ── App ──────────────────────────────────────────────────────────────────────
const App = ({ doc, ownPid }) => {
  const [data, setData] = useState(buildRows);
  const [now, setNow] = useState(Date.now());
  const [samples, setSamples] = useState([]);
  const [storage, setStorage] = useState(null);
  const [tab, setTab] = useState('processes');
  const [view, setView] = useState('flat');
  // PID ascending by default: systemd (PID 1) first, as in `ps`.
  const [sort, setSort] = useState({ key: 'pid', dir: 'asc' });
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [collapsed, setCollapsed] = useState({});
  const [confirm, setConfirm] = useState(null);
  const [toast, setToast] = useState({ m: '', show: false });
  const alive = useRef(true);
  const toastTimer = useRef(0);
  const wrapRef = useRef(null);
  const searchRef = useRef(null);

  const refresh = () => { if (alive.current) { setData(buildRows()); setNow(Date.now()); } };
  // Right away (so a switch never snaps back to its old state), then again once the change settles.
  const later = () => { refresh(); setTimeout(refresh, 150); setTimeout(refresh, 900); };
  const notify = (m) => { setToast({ m, show: true }); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => alive.current && setToast((t) => ({ ...t, show: false })), 1800); };

  useEffect(() => {
    alive.current = true;
    const stop = startSampler((s) => {
      if (!alive.current) return;
      setSamples((prev) => [...prev.slice(-(HISTORY - 1)), s]);
      refresh();
    });
    const readStorage = () => { try { topWin.navigator.storage.estimate().then((e) => alive.current && setStorage({ usage: e.usage || 0, quota: e.quota || 0 })).catch(() => {}); } catch (_) { /* not supported */ } };
    readStorage();
    const storageTimer = setInterval(readStorage, 10000);
    return () => { alive.current = false; stop(); clearInterval(storageTimer); clearTimeout(toastTimer.current); };
  }, []);

  const act = {
    show: (r) => { cmd('process.focus', r.pid); },
    end: (r) => { cmd('process.kill', r.pid); notify(`Ended ${r.title}`); later(); },
    forceQuit: (r) => setConfirm({
      title: `Force quit “${r.title}”?`,
      body: "The window closes at once. Anything it hasn't saved is lost.",
      label: 'Force Quit',
      run: () => { cmd('process.sigkill', r.pid); notify(`Force quit ${r.title}`); later(); },
    }),
    start: (r) => { cmd('systemd.start', r.name); notify(`Started ${r.title}`); later(); },
    stop: (r) => { cmd('systemd.stop', r.name); notify(`Stopped ${r.title}`); later(); },
    restart: (r) => { cmd('systemd.restart', r.name); notify(`Restarted ${r.title}`); later(); },
    setEnabled: (r, on) => { cmd(on ? 'systemd.enable' : 'systemd.disable', r.name); notify(on ? `${r.title} starts at boot` : `${r.title} no longer starts at boot`); later(); },
  };

  const all = [...data.system, ...data.apps, ...data.services];
  const q = query.trim().toLowerCase();
  const counts = {
    apps: data.apps.length,
    services: data.services.length,
    running: data.services.filter((s) => s.state === 'active').length,
    failed: data.services.filter((s) => s.state === 'failed').length,
  };
  const heap = samples.length ? samples[samples.length - 1].heap : heapNow();

  // The rows in display order (what the arrow keys walk through).
  let body, visible;
  if (view === 'flat') {
    visible = sortRows(all.filter((r) => matches(r, q)), sort.key, sort.dir, now);
    body = visible.map((r) => <Row key={r.id} row={r} now={now} selected={r.id === selectedId} own={r.pid === ownPid && r.kind === 'app'} onSelect={setSelectedId} act={act} />);
  } else {
    // systemd is the root; the windows and the services are groups beneath it.
    const groups = [
      { key: 'apps', label: 'Apps', rows: sortRows(data.apps.filter((r) => matches(r, q)), sort.key, sort.dir, now) },
      { key: 'services', label: 'Background Services (systemd)', rows: sortRows(data.services.filter((r) => matches(r, q)), sort.key, sort.dir, now) },
    ].filter((g) => !q || g.rows.length);
    const roots = data.system.filter((r) => matches(r, q) || groups.length);
    visible = [...roots, ...groups.flatMap((g) => (collapsed[g.key] ? [] : g.rows))];
    body = [
      ...roots.map((r) => <Row key={r.id} row={r} now={now} selected={r.id === selectedId} onSelect={setSelectedId} act={act} />),
      ...groups.map((g) => (
        <React.Fragment key={g.key}>
          <GroupHeader label={g.label} count={g.rows.length} indent={16} collapsed={!!collapsed[g.key]} onToggle={() => setCollapsed((c) => ({ ...c, [g.key]: !c[g.key] }))} />
          {!collapsed[g.key] && g.rows.map((r) => <Row key={r.id} row={r} now={now} indent={34} selected={r.id === selectedId} own={r.pid === ownPid && r.kind === 'app'} onSelect={setSelectedId} act={act} />)}
        </React.Fragment>
      )),
    ];
  }
  const selected = all.find((r) => r.id === selectedId) || null;

  // A selected process that ends leaves the details pane.
  useEffect(() => { if (selectedId && !selected) setSelectedId(null); }, [selectedId, selected]);
  useEffect(() => {
    const el = wrapRef.current && wrapRef.current.querySelector('.tm-row.selected');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);
  // ⌘F / Ctrl+F or / searches; Escape closes the dialog, then the details.
  useEffect(() => {
    const onKey = (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
      if (e.key === 'Escape') {
        if (confirm) { setConfirm(null); return; }
        if (typing && e.target === searchRef.current && query) { setQuery(''); return; }
        if (selectedId) { setSelectedId(null); return; }
      }
      if (tab === 'processes' && (((e.metaKey || e.ctrlKey) && e.key === 'f') || (e.key === '/' && !typing))) {
        e.preventDefault();
        if (searchRef.current) searchRef.current.focus();
      }
    };
    doc.addEventListener('keydown', onKey);
    return () => doc.removeEventListener('keydown', onKey);
  });

  const onTableKey = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!visible.length) return;
      const i = visible.findIndex((r) => r.id === selectedId);
      const n = e.key === 'ArrowDown' ? (i < 0 ? 0 : Math.min(visible.length - 1, i + 1)) : (i < 0 ? 0 : Math.max(0, i - 1));
      setSelectedId(visible[n].id);
    } else if (e.key === 'Enter' && selected && selected.kind === 'app') {
      act.show(selected);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
      if (selected.kind === 'app') act.end(selected);
      else if (selected.kind === 'service' && isRunning(selected)) act.stop(selected);
    }
  };
  const onSort = (key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'uptime' ? 'desc' : 'asc' }));

  return (
    <div className="task-manager">
      <div className="tm-toolbar">
        <div className="tm-tabs" role="tablist" aria-label="View">
          <button type="button" role="tab" aria-selected={tab === 'processes'} className={cls(tab === 'processes' && 'active')} onClick={() => setTab('processes')}><Icon name="view_list" />Processes</button>
          <button type="button" role="tab" aria-selected={tab === 'performance'} className={cls(tab === 'performance' && 'active')} onClick={() => setTab('performance')}><Icon name="monitoring" />Performance</button>
        </div>
        <span className="tm-spacer" />
        {tab === 'processes' && <>
          <label className="tm-search">
            <Icon name="search" />
            <input ref={searchRef} type="search" value={query} placeholder="Search name or PID" aria-label="Search processes" spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <div className="tm-segmented" role="group" aria-label="Layout">
            <button type="button" className={cls(view === 'flat' && 'active')} aria-pressed={view === 'flat'} onClick={() => setView('flat')}>Flat</button>
            <button type="button" className={cls(view === 'tree' && 'active')} aria-pressed={view === 'tree'} onClick={() => setView('tree')}>Tree</button>
          </div>
        </>}
      </div>

      {tab === 'processes' ? <>
        <div className="tm-summary">
          <span className="tm-stat"><Icon name="web_asset" /><b>{counts.apps}</b>{counts.apps === 1 ? 'window' : 'windows'}</span>
          <span className="tm-stat"><Icon name="settings" /><b>{counts.running}</b>of {counts.services} services running</span>
          {counts.failed > 0 && <span className="tm-stat err"><Icon name="error" /><b>{counts.failed}</b>failed</span>}
          <span className="tm-spacer" />
          {heap != null && (
            <button type="button" className="tm-stat tm-mem-chip" title="The JavaScript heap of the desktop and all its windows (they share one). See Performance." onClick={() => setTab('performance')}>
              <Icon name="memory_alt" />{fmtBytes(heap)} JS heap
            </button>
          )}
        </div>
        <div className="tm-body">
          <div className="tm-table-card">
            <div className="tm-table-wrap" ref={wrapRef} tabIndex={0} onKeyDown={onTableKey} aria-label="Processes">
              <table className="tm-table">
                <thead>
                  <tr>
                    {COLUMNS.map((c) => <SortHeader key={c.key} col={c} sort={sort} onSort={onSort} />)}
                    <th className="tm-actions-col"><span className="tm-sr">Actions</span></th>
                  </tr>
                </thead>
                <tbody>{body}</tbody>
              </table>
              {!visible.length && (
                <div className="tm-empty">
                  <Icon name={q ? 'search_off' : 'inbox'} />
                  {q ? <span>No process matches “{query.trim()}”.</span> : <span>No running processes or services.</span>}
                </div>
              )}
            </div>
            <div className="tm-table-foot">↑ ↓ to move · Return shows a window · Delete ends it · double-click a window to show it</div>
          </div>
          {selected && <Inspector row={selected} now={now} own={selected.kind === 'app' && selected.pid === ownPid} counts={counts} act={act} onClose={() => setSelectedId(null)} />}
        </div>
      </> : <Performance samples={samples} storage={storage} counts={counts} />}

      {confirm && (
        <div className="tm-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setConfirm(null); }}>
          <div className="tm-dialog" role="alertdialog" aria-modal="true" aria-label={confirm.title}>
            <Icon name="dangerous" className="tm-dialog-icon" />
            <h3>{confirm.title}</h3>
            <p>{confirm.body}</p>
            <div className="tm-dialog-actions">
              <Btn autoFocus onClick={() => setConfirm(null)}>Cancel</Btn>
              <Btn kind="danger solid" onClick={() => { const c = confirm; setConfirm(null); c.run(); }}>{confirm.label}</Btn>
            </div>
          </div>
        </div>
      )}
      <div className={cls('tm-toast', toast.show && 'show')} role="status" aria-live="polite">{toast.m}</div>
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the same --vs-* tokens as Settings, Files and Dev Utils). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.09);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.82);
  --vs-dialog-bg: rgba(54, 54, 60, 0.9);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --accent-soft: rgba(10, 132, 255, 0.24);
  --green: #30d158;
  --amber: #ffd60a;
  --red: #ff6961;
  --teal: #64d2ff;
  --purple: #bf5af2;
  --gray: rgba(255, 255, 255, 0.5);
  --err-text: #ffb4ae;
  --tm-head-bg: rgba(44, 44, 50, 0.55);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.56);
  --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.055);
  --vs-stroke: rgba(0, 0, 0, 0.07);
  --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.88);
  --vs-dialog-bg: rgba(246, 246, 249, 0.94);
  --accent: #007aff;
  --accent-soft: rgba(0, 122, 255, 0.13);
  --green: #248a3d;
  --amber: #b25000;
  --red: #d70015;
  --teal: #0071a4;
  --purple: #8944ab;
  --gray: rgba(0, 0, 0, 0.4);
  --err-text: #d70015;
  --tm-head-bg: rgba(250, 250, 252, 0.72);
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
[hidden] { display: none !important; }
button, input { font-family: inherit; font-size: 13px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined';
  font-style: normal;
  font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none;
  width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
.tm-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

.task-manager { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.tm-spacer { flex: 1; }

/* Toolbar */
.tm-toolbar { display: flex; align-items: center; gap: 10px; padding: 12px 16px 10px; flex-shrink: 0; }
.tm-tabs, .tm-segmented { display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: var(--vs-recessed); }
.tm-tabs button, .tm-segmented button {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 14px; border: 0; border-radius: 999px;
  background: transparent; color: var(--vs-text-2); font-weight: 500; cursor: pointer; transition: background 0.15s, color 0.15s;
}
.tm-tabs button .ms { font-size: 16px; }
.tm-tabs button:hover, .tm-segmented button:hover { color: var(--vs-text); }
.tm-tabs button.active, .tm-segmented button.active { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.tm-tabs button:focus-visible, .tm-segmented button:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.tm-segmented button { height: 26px; padding: 0 12px; font-size: 12px; }
.tm-search { display: flex; align-items: center; gap: 6px; width: 230px; height: 30px; padding: 0 10px; border-radius: 999px; background: var(--vs-recessed); color: var(--vs-text-3); }
.tm-search .ms { font-size: 16px; }
.tm-search input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; outline: 0; background: transparent; color: var(--vs-text); font-size: 12.5px; }
.tm-search input::placeholder { color: var(--vs-text-3); }
.tm-search input::-webkit-search-cancel-button { filter: grayscale(1); opacity: 0.6; }
.tm-search:focus-within { box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Summary */
.tm-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 0 16px 10px; flex-shrink: 0; }
.tm-stat {
  display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 11px; border: 0; border-radius: 999px;
  background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); font-size: 12px;
}
.tm-stat b { color: var(--vs-text); font-weight: 600; font-variant-numeric: tabular-nums; }
.tm-stat .ms { font-size: 15px; }
.tm-stat.err { color: var(--err-text); }
.tm-stat.err b { color: inherit; }
button.tm-stat { cursor: pointer; }
button.tm-stat:hover { background: var(--vs-fill-2); color: var(--vs-text); }
:root:not([data-appearance="light"]) .tm-stat.err { background: rgba(200, 30, 40, 0.88); color: #fff; box-shadow: none; }

/* Table */
.tm-body { flex: 1; min-height: 0; display: flex; gap: 12px; padding: 0 16px 16px; }
.tm-table-card { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.tm-table-wrap { flex: 1; min-height: 0; overflow: auto; outline: none; }
.tm-table-wrap:focus-visible { box-shadow: inset 0 0 0 2px var(--vs-selected-rim); border-radius: 16px 16px 0 0; }
.tm-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; color: var(--vs-text); } /* the window document is in quirks mode, where tables don't inherit the font size */
.tm-table thead th {
  position: sticky; top: 0; z-index: 1; height: 36px; padding: 0 12px; text-align: left; white-space: nowrap;
  font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; color: var(--vs-text-3);
  background: var(--tm-head-bg); -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px); border-bottom: 1px solid var(--vs-separator);
}
.tm-table th.tm-sortable { cursor: pointer; user-select: none; }
.tm-table th.tm-sortable:hover { color: var(--vs-text-2); }
.tm-table th.sorted { color: var(--vs-text); }
.tm-table th .ms { font-size: 14px; margin-left: 3px; vertical-align: -2px; }
.tm-row td { height: 46px; padding: 0 12px; border-bottom: 1px solid var(--vs-separator); vertical-align: middle; white-space: nowrap; transition: background 0.12s; }
.tm-row:hover td { background: var(--vs-fill); }
.tm-row.selected td { background: var(--accent-soft); }
.tm-row.selected td:first-child { box-shadow: inset 3px 0 0 var(--accent); }
.tm-name-cell { width: 99%; max-width: 0; }
.tm-name { display: flex; align-items: center; gap: 10px; min-width: 0; }
.tm-names { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }
.tm-row-title { overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
.tm-row-subname { overflow: hidden; text-overflow: ellipsis; color: var(--vs-text-3); font-size: 11.5px; }
.tm-own { flex-shrink: 0; padding: 2px 8px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 10.5px; font-weight: 600; }
.tm-muted { color: var(--vs-text-2); }
.tm-tabular { font-variant-numeric: tabular-nums; }
.tm-tile {
  display: grid; place-items: center; width: 28px; height: 28px; flex-shrink: 0; border-radius: 8px; color: #fff;
  background: linear-gradient(140deg, #64d2ff, #0a84ff); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.18), 0 1px 3px rgba(0, 0, 0, 0.18);
}
.tm-tile .ms { font-size: 17px; font-variation-settings: 'FILL' 1, 'wght' 400; }
.tm-tile.service { background: linear-gradient(140deg, #98989f, #5b5b63); }
.tm-tile.system { background: linear-gradient(140deg, #bf5af2, #5e5ce6); }
.tm-tile.failed { background: linear-gradient(140deg, #ff6961, #c41a16); }
.tm-tile.big { width: 44px; height: 44px; border-radius: 12px; }
.tm-tile.big .ms { font-size: 24px; }
.tm-status { display: inline-flex; align-items: center; gap: 7px; color: var(--vs-text-2); font-size: 12px; }
.tm-dot { width: 8px; height: 8px; flex-shrink: 0; border-radius: 50%; background: var(--c); box-shadow: 0 0 0 3px color-mix(in srgb, var(--c) 24%, transparent); }
.tm-dot.pulse { animation: tm-pulse 1s ease-in-out infinite; }
@keyframes tm-pulse { 50% { opacity: 0.35; } }
.tm-actions-col { width: 1%; }
.tm-row-actions { width: 1%; text-align: right; }
.tm-row-actions > span { display: inline-flex; align-items: center; gap: 4px; opacity: 0.6; transition: opacity 0.12s; }
.tm-row:hover .tm-row-actions > span, .tm-row.selected .tm-row-actions > span, .tm-row-actions > span:focus-within { opacity: 1; }
.tm-action {
  height: 26px; padding: 0 12px; border: 0; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text);
  font-size: 12px; font-weight: 500; cursor: pointer; box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.12s, color 0.12s;
}
.tm-action:hover { background: var(--vs-fill-3); }
.tm-action.end:hover { background: #d70015; color: #fff; box-shadow: none; }
.tm-action:focus-visible, .tm-icon-btn:focus-visible, .tm-btn:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.tm-icon-btn { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--vs-text-2); cursor: pointer; }
.tm-icon-btn:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.tm-icon-btn .ms { font-size: 17px; }
.tm-group-row td { height: 34px; padding: 0 12px; background: var(--vs-fill); border-bottom: 1px solid var(--vs-separator); cursor: pointer; font-size: 12px; user-select: none; }
.tm-group-row:hover td { background: var(--vs-fill-2); }
.tm-chevron { font-size: 18px; vertical-align: middle; color: var(--vs-text-2); transition: transform 0.15s var(--vs-ease); }
.tm-chevron.open { transform: rotate(90deg); }
.tm-group-label { margin-left: 4px; font-weight: 600; vertical-align: middle; }
.tm-group-count { margin-left: 8px; padding: 1px 7px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 11px; font-weight: 600; vertical-align: middle; }
.tm-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 48px 20px; color: var(--vs-text-3); text-align: center; }
.tm-empty .ms { font-size: 34px; }
.tm-table-foot { flex-shrink: 0; padding: 7px 14px; border-top: 1px solid var(--vs-separator); color: var(--vs-text-3); font-size: 11.5px; }

/* Details pane */
.tm-inspector {
  width: 320px; flex-shrink: 0; display: flex; flex-direction: column; gap: 14px; padding: 16px; overflow-y: auto;
  border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); animation: tm-in 0.2s var(--vs-ease);
}
@keyframes tm-in { from { opacity: 0; transform: translateX(8px); } }
.tm-insp-head { display: flex; align-items: flex-start; gap: 12px; }
.tm-insp-names { flex: 1; min-width: 0; }
.tm-insp-head h2 { margin: 2px 0 0; font-size: 15px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
.tm-insp-head p { margin: 2px 0 0; color: var(--vs-text-3); font-size: 12px; }
.tm-insp-status { display: flex; align-items: center; gap: 8px; }
.tm-insp-desc { margin: 0; color: var(--vs-text-2); line-height: 1.45; }
.tm-insp-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.tm-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 14px; border: 0; border-radius: 999px;
  background: var(--vs-fill-2); color: var(--vs-text); font-weight: 500; cursor: pointer; box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.12s, filter 0.12s;
}
.tm-btn:hover { background: var(--vs-fill-3); }
.tm-btn .ms { font-size: 16px; }
.tm-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.tm-btn.primary:hover, .tm-btn.solid:hover { filter: brightness(1.08); }
.tm-btn.danger { color: var(--err-text); }
.tm-btn.danger.solid { background: #d70015; color: #fff; box-shadow: none; }
.tm-section { display: flex; flex-direction: column; gap: 6px; }
.tm-section-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-left: 2px; color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; }
.tm-section-title .tm-note { text-transform: none; letter-spacing: 0; font-weight: 400; font-family: var(--mono); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tm-count { padding: 1px 7px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); letter-spacing: 0; }
.tm-kv { overflow: hidden; border-radius: 12px; background: var(--vs-recessed); }
.tm-kv-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 8px 12px; }
.tm-kv-row + .tm-kv-row { border-top: 1px solid var(--vs-separator); }
.tm-kv-key { flex-shrink: 0; color: var(--vs-text-2); }
.tm-kv-val { min-width: 0; text-align: right; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.tm-kv-val.mono { font-family: var(--mono); font-size: 11.5px; }
.tm-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.tm-chip { padding: 3px 9px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-family: var(--mono); font-size: 11px; }
.tm-note { margin: 0; color: var(--vs-text-3); font-size: 11.5px; line-height: 1.45; }
.tm-toggle { position: relative; display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 12px; background: var(--vs-recessed); cursor: pointer; }
.tm-toggle input { position: absolute; opacity: 0; pointer-events: none; }
.tm-toggle b { display: block; font-weight: 500; }
.tm-toggle small { display: block; margin-top: 1px; color: var(--vs-text-3); font-size: 11.5px; }
.tm-switch { position: relative; flex-shrink: 0; width: 36px; height: 22px; border-radius: 999px; background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.2s var(--vs-ease); }
.tm-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 18px; height: 18px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3); transition: transform 0.2s var(--vs-ease); }
.tm-toggle input:checked + .tm-switch { background: var(--green); }
.tm-toggle input:checked + .tm-switch::after { transform: translateX(14px); }
.tm-toggle input:focus-visible + .tm-switch { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.tm-error-box { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: 12px; background: color-mix(in srgb, var(--red) 14%, transparent); color: var(--red); line-height: 1.4; overflow-wrap: anywhere; }
.tm-error-box .ms { font-size: 17px; }
:root:not([data-appearance="light"]) .tm-error-box { background: rgba(200, 30, 40, 0.88); color: #fff; }
.tm-log { min-height: 110px; max-height: 200px; overflow: auto; padding: 8px 10px; border-radius: 12px; background: var(--vs-recessed); font: 11.5px/1.55 var(--mono); }
.tm-log-line { display: flex; gap: 8px; }
.tm-log-time { flex-shrink: 0; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.tm-log-msg { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.tm-log-line.err .tm-log-msg { color: var(--err-text); }
.tm-log-empty { color: var(--vs-text-3); font-family: var(--vs-font); }

/* Performance */
.tm-perf { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: 2px 16px 16px; overflow-y: auto; }
.tm-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
.tm-card { display: flex; flex-direction: column; gap: 3px; padding: 14px 16px 12px; border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.tm-card-head { display: flex; align-items: center; gap: 8px; color: var(--vs-text-2); font-size: 12px; font-weight: 600; }
.tm-card-head .ms { color: var(--c); font-size: 17px; font-variation-settings: 'FILL' 1, 'wght' 400; }
.tm-card-value { margin-top: 4px; font-size: 26px; font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
.tm-card-sub { min-height: 32px; color: var(--vs-text-2); font-size: 12px; line-height: 1.4; }
.tm-spark { display: block; width: 100%; height: 64px; margin-top: 6px; overflow: visible; }
.tm-spark.empty { border-bottom: 1px dashed var(--vs-separator); }
.tm-spark .grid { fill: none; stroke: var(--vs-separator); stroke-dasharray: 3 4; vector-effect: non-scaling-stroke; }
.tm-spark .area { fill: currentColor; opacity: 0.18; }
.tm-spark .line { fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.tm-spark-axis { display: flex; justify-content: space-between; margin-top: 4px; color: var(--vs-text-3); font-size: 10.5px; }
.tm-meter { height: 8px; margin-top: 14px; overflow: hidden; border-radius: 999px; background: var(--vs-recessed); }
.tm-meter > span { display: block; height: 100%; border-radius: inherit; background: var(--c); transition: width 0.4s var(--vs-ease); }
.tm-activity { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 16px; color: var(--vs-text-2); font-size: 12px; }
.tm-activity b { color: var(--vs-text); font-weight: 600; font-variant-numeric: tabular-nums; }
.tm-activity .err, .tm-activity .err b { color: var(--err-text); }

/* Dialog and toast */
.tm-overlay { position: absolute; inset: 0; z-index: 50; display: grid; place-items: center; padding: 20px; background: rgba(0, 0, 0, 0.28); animation: tm-fade 0.15s ease; }
@keyframes tm-fade { from { opacity: 0; } }
.tm-dialog {
  width: min(360px, 100%); display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 22px 20px 18px; text-align: center;
  border-radius: 22px; background: var(--vs-dialog-bg); -webkit-backdrop-filter: blur(40px) saturate(170%); backdrop-filter: blur(40px) saturate(170%);
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0, 0, 0, 0.35); animation: tm-pop 0.2s var(--vs-ease);
}
@keyframes tm-pop { from { opacity: 0; transform: scale(0.96); } }
.tm-dialog-icon { font-size: 34px; color: #ff453a; font-variation-settings: 'FILL' 1, 'wght' 400; }
.tm-dialog h3 { margin: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.tm-dialog p { margin: 0 0 8px; color: var(--vs-text-2); line-height: 1.45; }
.tm-dialog-actions { display: flex; gap: 8px; width: 100%; }
.tm-dialog-actions .tm-btn { flex: 1; }
.tm-toast {
  position: absolute; left: 50%; bottom: 18px; z-index: 60; padding: 7px 16px; border-radius: 999px; transform: translate(-50%, 12px);
  background: var(--vs-menu-bg); -webkit-backdrop-filter: blur(30px) saturate(170%); backdrop-filter: blur(30px) saturate(170%);
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0, 0, 0, 0.28); color: var(--vs-text); font-size: 12.5px; white-space: nowrap;
  opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 0.2s var(--vs-ease), transform 0.2s var(--vs-ease), visibility 0s linear 0.2s;
}
.tm-toast.show { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 0.2s var(--vs-ease), transform 0.2s var(--vs-ease); }
`;

// ── Window ───────────────────────────────────────────────────────────────────
const run = (body, props) => {
  if (!body) {
    platform.host.openWindow('ui.task-manager');
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.('Task Manager');
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  // This window's own pid, to mark its row ("This window").
  let ownPid = null;
  try { ownPid = Number(win.frameElement?.closest('.window')?.getAttribute('data-pid')) || null; } catch (_) { /* not framed */ }
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  const root = createRoot(container);
  root.render(<App doc={doc} ownPid={ownPid} />);
  props.setWindowView(true);
  // Room for the table and the details pane.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1000, vw - 16), height = Math.min(660, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.task-manager', run, {
  callable: true,
  icon: 'monitoring',
  title: 'Task Manager',
  description: 'Open windows and system services, with details, logs and live performance.',
  category: 'System',
  fullScreen: false,
});
