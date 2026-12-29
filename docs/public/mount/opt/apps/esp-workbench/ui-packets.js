// ESP Workbench › Packets: what the decoders heard, laid out like Wireshark.
//   - A display filter (filter.js: fields, comparisons, contains / matches, && || !), checked as
//     you type: green when it parses, red with the position when it doesn't.
//   - The packet list (virtualized: only the visible rows are in the page), coloured by protocol,
//     CRC errors in red; ↑ ↓ Home End PgUp PgDn move the selection.
//   - The details tree of the selected packet and its bytes: a node highlights its bytes, a byte
//     selects the innermost node that covers it.
//   - Endpoints: one row per device, aircraft or remote; a click filters on it.
//   - Open / Save as pcapng (records.js, pcap.js). Wireshark opens these files too: BLE is
//     LINKTYPE_BLUETOOTH_LE_LL_WITH_PHDR, Mode S and OOK use the user link types 147 and 148.
// Everything shown comes from radio traffic or a file: it's rendered as text, never as markup.
const React = platform.getService('React');
const { useState, useEffect, useRef, useMemo } = React;

const ROW = 22;
const ROW_CLASS = { BLE: 'ble', 'ADS-B': 'adsb', OOK: 'ook', 'Wi-Fi': 'wifi', '802.15.4': 'wpan', BT: 'bt', AIS: 'ais' };
const PRESETS = [
  ['ble', 'Bluetooth LE'],
  ['ble && ble.crc_ok == true', 'BLE, CRC correct'],
  ['ble.crc_ok == false', 'BLE, CRC errors'],
  ['ble.company == Apple', 'Apple devices'],
  ['ble.name', 'BLE devices with a name'],
  ['ble.ibeacon.uuid || ble.eddystone.url', 'Beacons'],
  ['adsb', 'ADS-B'],
  ['adsb.alt > 30000', 'Aircraft above 30,000 ft'],
  ['adsb.callsign', 'ADS-B with a callsign'],
  ['wlan', 'Wi-Fi'],
  ['wlan.ssid', 'Wi-Fi networks'],
  ['wpan', 'Zigbee and Thread'],
  ['bt', 'Bluetooth Classic'],
  ['ais', 'Ships (AIS)'],
  ['ook', 'On-off keyed remotes'],
];
const hex2 = (v) => v.toString(16).padStart(2, '0');
const p2 = (n) => String(n).padStart(2, '0');

function PacketsTab({ ctx, active }) {
  const cap = ctx.capture, host = ctx.platform.host, F = ctx.load('filter');
  const [version, setVersion] = useState(0);
  useEffect(() => cap.subscribe(() => setVersion((v) => v + 1)), []);
  const [filterText, setFilterText] = useState('');
  const [applied, setApplied] = useState({ text: '', ast: null });
  const [view, setView] = useState('list');
  const [selNo, setSelNo] = useState(null);
  const [selNode, setSelNode] = useState(null); // path "0.2.1"
  const [expanded, setExpanded] = useState(() => new Set(['0', '1', '2']));
  const [autoscroll, setAutoscroll] = useState(true);
  const [scroll, setScroll] = useState({ top: 0, height: 400 });
  const [epSort, setEpSort] = useState({ key: 'count', dir: -1 });
  const listRef = useRef(null);
  const fileRef = useRef(null); // the capture's file name, when opened from one

  // ── Filter ──────────────────────────────────────────────────────────────────────────────
  const parsed = useMemo(() => (filterText.trim() ? F.parse(filterText) : { ok: true, ast: null }), [filterText]);
  useEffect(() => {
    if (!parsed.ok) return undefined;
    const t = setTimeout(() => setApplied({ text: filterText.trim(), ast: parsed.ast }), 150);
    return () => clearTimeout(t);
  }, [parsed]);

  // The displayed rows, filtered incrementally while packets arrive.
  const shown = useRef({ ast: undefined, list: [], upto: 0, first: null });
  const displayed = useMemo(() => {
    const s = shown.current, all = cap.list;
    // The first record's identity changes when the list is cleared, replaced or trimmed.
    const head = all.length ? all[0] : null;
    if (s.ast !== applied.ast || s.first !== head || s.upto > all.length) { s.ast = applied.ast; s.list = []; s.upto = 0; s.first = head; }
    for (let i = s.upto; i < all.length; i++) { try { if (F.test(s.ast, all[i])) s.list.push(all[i]); } catch (_) { /* a bad field value */ } }
    s.upto = all.length;
    return s.list.slice();
  }, [version, applied]);
  const t0 = cap.list.length ? cap.list[0].time : 0;
  const selected = useMemo(() => (selNo == null ? null : cap.list.find((r) => r.no === selNo) || null), [selNo, version]);

  // Field names in the capture, for the filter's suggestions.
  const fieldNames = useMemo(() => {
    const names = new Set();
    for (const r of cap.list.slice(-3000)) for (const k in r.fields) names.add(k);
    return [...names].sort();
  }, [Math.floor(version / 8)]);

  // ── List scrolling ──────────────────────────────────────────────────────────────────────
  const onScroll = () => { const el = listRef.current; if (el) setScroll({ top: el.scrollTop, height: el.clientHeight }); };
  useEffect(() => {
    const el = listRef.current;
    if (!el) return undefined;
    const win = el.ownerDocument.defaultView, ro = new win.ResizeObserver(onScroll);
    ro.observe(el);
    onScroll();
    return () => ro.disconnect();
  }, [view]);
  useEffect(() => {
    const el = listRef.current;
    if (el && autoscroll && view === 'list') { el.scrollTop = el.scrollHeight; onScroll(); }
  }, [displayed.length, autoscroll, view]);
  const scrollToIndex = (i) => {
    const el = listRef.current;
    if (!el) return;
    if (i * ROW < el.scrollTop) el.scrollTop = i * ROW;
    else if ((i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * ROW - el.clientHeight;
  };
  const select = (rec) => { setSelNo(rec ? rec.no : null); setSelNode(null); };
  const onListKey = (e) => {
    if (!displayed.length) return;
    const idx = displayed.findIndex((r) => r.no === selNo);
    const page = Math.max(1, Math.floor((listRef.current ? listRef.current.clientHeight : 400) / ROW) - 1);
    const moves = { ArrowDown: idx + 1, ArrowUp: idx - 1, Home: 0, End: displayed.length - 1, PageDown: idx + page, PageUp: idx - page };
    if (!(e.key in moves)) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(displayed.length - 1, idx < 0 ? 0 : moves[e.key]));
    select(displayed[next]);
    setAutoscroll(next === displayed.length - 1 && autoscroll);
    scrollToIndex(next);
  };

  // ── Files ───────────────────────────────────────────────────────────────────────────────
  const openPath = (path) => {
    try {
      const bytes = new Uint8Array(ctx.fs.readFileSync(path));
      const packets = ctx.load('pcap').read(bytes);
      const R = ctx.load('records'), out = [];
      let skipped = 0;
      for (const p of packets) { let r = null; try { r = R.fromFile(p); } catch (_) { r = null; } if (r) out.push(r); else skipped++; }
      cap.replace(out);
      fileRef.current = path.slice(path.lastIndexOf('/') + 1);
      setSelNo(null); setAutoscroll(false);
      if (listRef.current) listRef.current.scrollTop = 0;
      ctx.toast(`${fileRef.current}: ${out.length.toLocaleString()} packet${out.length === 1 ? '' : 's'}${skipped ? `, ${skipped.toLocaleString()} of other kinds left out` : ''}${out.length > 50000 ? ' (the last 50,000 are shown)' : ''}`);
    } catch (e) { ctx.toast(`Couldn't open it: ${ctx.errMsg(e)}`, 'error'); }
  };
  useEffect(() => {
    ctx.openCapture = openPath;
    if (ctx.pendingCapture) { const p = ctx.pendingCapture; ctx.pendingCapture = null; openPath(p); }
    // Another tab shows packets through a filter (Devices › Show packets).
    const showFilter = (text) => { setFilterText(String(text || '')); setView('list'); };
    ctx.showPackets = showFilter;
    if (ctx.pendingFilter != null) { const f = ctx.pendingFilter; ctx.pendingFilter = null; showFilter(f); }
    return () => { if (ctx.openCapture === openPath) ctx.openCapture = null; if (ctx.showPackets === showFilter) ctx.showPackets = null; };
  }, []);
  const open = async () => {
    if (cap.list.length && !ctx.win.confirm(`Replace the ${cap.list.length.toLocaleString()} packets in the list?`)) return;
    const p = await host.showFileDialog({ title: 'Open a Capture', start: ctx.HOME, extensions: ['pcapng', 'pcap', 'cap'], typeLabel: 'Capture files', anchor: ctx.anchor() });
    if (p) openPath(p);
  };
  const save = async (onlyShown) => {
    const list = onlyShown ? displayed : cap.list;
    if (!list.length) return;
    const d = new Date();
    const name = `capture-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.pcapng`;
    const target = await host.showFileDialog({ mode: 'save', title: onlyShown ? 'Save the Displayed Packets' : 'Save the Capture', start: ctx.HOME, name, extensions: ['pcapng'], anchor: ctx.anchor() });
    if (!target) return;
    try {
      const bytes = ctx.load('records').toFile(list);
      ctx.fs.writeFileSync(target, Buffer.from(bytes));
      ctx.announce(target.slice(0, target.lastIndexOf('/')) || '/');
      ctx.toast(`Saved ${list.length.toLocaleString()} packet${list.length === 1 ? '' : 's'} to ${target.slice(target.lastIndexOf('/') + 1)}`);
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const clear = () => { if (cap.list.length && !ctx.win.confirm('Clear the packet list?')) return; cap.clear(); setSelNo(null); fileRef.current = null; setAutoscroll(true); };

  // ── Details ─────────────────────────────────────────────────────────────────────────────
  const tree = useMemo(() => {
    if (!selected) return [];
    const r = selected, f = r.fields, d = new Date(r.time);
    const frame = {
      label: `Frame ${r.no}: ${r.len} byte${r.len === 1 ? '' : 's'}${r.bad ? ', CRC error' : ''}`,
      children: [
        { label: `Arrival time: ${d.toLocaleString()}.${String(Math.floor(r.time % 1000)).padStart(3, '0')}` },
        { label: `Time since the first packet: ${((r.time - t0) / 1000).toFixed(6)} s` },
        { label: `Protocol: ${r.proto}` },
        ...(r.comment && r.comment !== r.info ? [{ label: `Comment: ${r.comment}` }] : []),
      ],
    };
    const out = [frame];
    if (r.proto === 'BLE' && (f['ble.channel'] != null || f['ble.rssi'] != null)) {
      out.push({ label: 'Bluetooth LE RF info', children: [
        ...(f['ble.channel'] != null ? [{ label: `Channel: ${f['ble.channel']}` }] : []),
        ...(f['ble.rssi'] != null ? [{ label: `Signal: ${f['ble.rssi']} dBFS` }] : []),
        ...(f['ble.snr'] != null ? [{ label: `SNR: ${f['ble.snr']} dB` }] : []),
        ...(f['ble.cfo_khz'] != null ? [{ label: `Carrier offset: ${f['ble.cfo_khz']} kHz` }] : []),
      ] });
    }
    return out.concat(r.tree || []);
  }, [selected]);
  const nodeAt = (path) => { let list = tree, n = null; for (const i of path.split('.').map(Number)) { n = list[i]; if (!n) return null; list = n.children || []; } return n; };
  const range = selNode ? nodeAt(selNode) : null;
  const hl = range && Number.isFinite(range.start) && Number.isFinite(range.end) ? [range.start, range.end] : null;
  // The innermost node that covers byte i.
  const pickByte = (i) => {
    let best = null;
    const walk = (list, prefix) => list.forEach((n, k) => {
      const path = prefix ? `${prefix}.${k}` : String(k);
      if (Number.isFinite(n.start) && n.start <= i && i < n.end) best = path;
      if (n.children) walk(n.children, path);
    });
    walk(tree, '');
    if (!best) return;
    setSelNode(best);
    setExpanded((s) => { const next = new Set(s); const parts = best.split('.'); for (let k = 1; k < parts.length; k++) next.add(parts.slice(0, k).join('.')); return next; });
  };
  const toggle = (path) => setExpanded((s) => { const next = new Set(s); if (next.has(path)) next.delete(path); else next.add(path); return next; });
  const renderTree = (list, prefix, depth) => list.map((n, k) => {
    const path = prefix ? `${prefix}.${k}` : String(k), kids = n.children && n.children.length, open = expanded.has(path);
    return (
      <React.Fragment key={path}>
        <div className={`ew-node${selNode === path ? ' selected' : ''}`} style={{ paddingLeft: 6 + depth * 16 }} data-node={path} onClick={() => setSelNode(path)} onDoubleClick={() => kids && toggle(path)}>
          <span className={`ew-twisty${kids ? '' : ' leaf'}`} onClick={(e) => { e.stopPropagation(); if (kids) toggle(path); }}>{kids ? (open ? '▾' : '▸') : ''}</span>
          <span className="ew-node-label">{n.label}</span>
        </div>
        {kids && open ? renderTree(n.children, path, depth + 1) : null}
      </React.Fragment>
    );
  });
  const copyHex = async () => {
    if (!selected) return;
    const hex = Array.from(selected.bytes, hex2).join('');
    try { await (ctx.win.navigator.clipboard || navigator.clipboard).writeText(hex); ctx.toast('Bytes copied as hex'); } catch (e) { ctx.toast(`Couldn't copy: ${ctx.errMsg(e)}`, 'error'); }
  };

  // ── Endpoints ───────────────────────────────────────────────────────────────────────────
  const endpoints = useMemo(() => {
    if (view !== 'endpoints') return [];
    const m = new Map();
    for (const r of displayed) {
      const f = r.fields;
      const key = r.proto === 'ADS-B' ? f['adsb.icao'] : r.proto === 'OOK' ? f['ook.data'] : r.src;
      if (!key) continue;
      const id = `${r.proto}:${key}`;
      let e = m.get(id);
      if (!e) { e = { id, proto: r.proto, key, name: '', count: 0, bad: 0, first: r.time, last: r.time, rssi: [], detail: '' }; m.set(id, e); }
      e.count++; if (r.bad) e.bad++;
      e.last = Math.max(e.last, r.time); e.first = Math.min(e.first, r.time);
      if (r.proto === 'BLE') { if (f['ble.name']) e.name = f['ble.name']; if (f['ble.company'] && !e.detail) e.detail = f['ble.company']; if (Number.isFinite(f['ble.rssi']) && e.rssi.length < 500) e.rssi.push(f['ble.rssi']); }
      if (r.proto === 'Wi-Fi') { if (f['wlan.ssid']) { e.name = f['wlan.ssid']; e.detail = f['wlan.security'] || ''; } }
      if (r.proto === 'AIS') { if (f['ais.name']) e.name = f['ais.name']; if (f['ais.speed'] != null) e.detail = `${f['ais.speed']} kt`; }
      if (r.proto === 'ADS-B') { if (f['adsb.callsign']) e.name = f['adsb.callsign']; if (f['adsb.alt'] != null) e.detail = `${f['adsb.alt']} ft`; }
      if (r.proto === 'OOK') { e.name = f['ook.ev1527.address'] ? `EV1527 0x${f['ook.ev1527.address']}` : `${f['ook.scheme']} ${f['ook.bits']} bits`; e.detail = f['ook.freq_mhz'] ? `${f['ook.freq_mhz']} MHz` : ''; }
    }
    const list = [...m.values()].map((e) => ({ ...e, rssiAvg: e.rssi.length ? Math.round(e.rssi.reduce((a, b) => a + b, 0) / e.rssi.length) : null }));
    const { key, dir } = epSort;
    list.sort((a, b) => { const x = a[key], y = b[key]; return (x == null ? -Infinity : x) > (y == null ? -Infinity : y) ? dir : (x == null ? -Infinity : x) < (y == null ? -Infinity : y) ? -dir : 0; });
    return list.slice(0, 2000);
  }, [displayed, view, epSort]);
  const filterOn = (e) => {
    const q = (v) => `"${String(v).replace(/["\\]/g, '')}"`;
    const text = e.proto === 'ADS-B' ? `adsb.icao == ${q(e.key)}` : e.proto === 'OOK' ? `ook.data == ${q(e.key)}` : `frame.src == ${q(e.key)}`;
    setFilterText(text); setView('list');
  };
  const sortBy = (key) => setEpSort((s) => (s.key === key ? { key, dir: -s.dir } : { key, dir: key === 'name' || key === 'key' || key === 'proto' ? 1 : -1 }));

  // ── Render ──────────────────────────────────────────────────────────────────────────────
  const n = displayed.length;
  const first = Math.max(0, Math.floor(scroll.top / ROW) - 8), last = Math.min(n, Math.ceil((scroll.top + scroll.height) / ROW) + 8);
  const rows = [];
  for (let i = first; i < last; i++) {
    const r = displayed[i];
    rows.push(
      <div key={r.no} className={`ew-prow ${ROW_CLASS[r.proto] || ''}${r.bad ? ' bad' : ''}${r.no === selNo ? ' selected' : ''}`} style={{ top: i * ROW }} data-no={r.no} onClick={() => { select(r); setAutoscroll(false); }}>
        <span className="num">{r.no}</span>
        <span className="num">{((r.time - t0) / 1000).toFixed(6)}</span>
        <span className="mono">{r.src}</span>
        <span className="mono">{r.dst}</span>
        <span>{r.proto}</span>
        <span className="num">{r.len}</span>
        <span>{r.info}</span>
      </div>,
    );
  }
  const bytes = selected ? selected.bytes : null;
  const hexRows = [];
  if (bytes) {
    for (let o = 0; o < bytes.length; o += 16) {
      const cells = [], chars = [];
      for (let i = o; i < o + 16; i++) {
        const inside = i < bytes.length, on = inside && hl && i >= hl[0] && i < hl[1];
        cells.push(<span key={i} className={`b${on ? ' hl' : ''}${i - o === 8 ? ' gap' : ''}`} onClick={inside ? () => pickByte(i) : undefined}>{inside ? hex2(bytes[i]) : '  '}</span>);
        if (inside) { const c = bytes[i]; chars.push(<span key={i} className={on ? 'hl' : ''} onClick={() => pickByte(i)}>{c >= 32 && c < 127 ? String.fromCharCode(c) : '·'}</span>); }
      }
      hexRows.push(<div key={o} className="ew-hexrow"><span className="off">{o.toString(16).padStart(4, '0')}</span><span className="bytes">{cells}</span><span className="chars">{chars}</span></div>);
    }
  }
  const live = [...cap.sources];
  const filterState = !filterText.trim() ? '' : parsed.ok ? ' valid' : ' invalid';
  return (
    <div className="ew-packets">
      <div className="ew-pk-bar">
        <button className="ew-btn small" data-action="open-capture" onClick={open}><span className="ms">folder_open</span>Open…</button>
        <button className="ew-btn small" data-action="save-capture" onClick={() => save(false)} disabled={!cap.list.length}><span className="ms">save</span>Save…</button>
        {applied.ast && n && n < cap.list.length ? <button className="ew-btn small" data-action="save-displayed" onClick={() => save(true)}>Save displayed…</button> : null}
        <button className="ew-btn small icon" data-action="clear-capture" title="Clear the list" onClick={clear} disabled={!cap.list.length}><span className="ms">delete</span></button>
        <div className={`ew-filter${filterState}`}>
          <span className="ms">filter_alt</span>
          <input value={filterText} onChange={(e) => setFilterText(e.target.value)} placeholder="Apply a display filter… (ble.company == Apple, adsb.alt > 30000, ook)" spellCheck={false} list="ew-fields" data-role="filter" title={parsed.ok ? '' : `${parsed.error} (at ${parsed.at})`} onKeyDown={(e) => { if (e.key === 'Escape') setFilterText(''); }} />
          <datalist id="ew-fields">{fieldNames.map((k) => <option key={k} value={k} />)}</datalist>
          {filterText ? <button className="ew-filter-x" title="Clear the filter" onClick={() => setFilterText('')}><span className="ms">close</span></button> : null}
          <select className="ew-filter-presets" value="" onChange={(e) => { if (e.target.value) setFilterText(e.target.value); }} title="Saved filters" aria-label="Saved filters">
            <option value="">Filters</option>
            {PRESETS.map(([f, label]) => <option key={f} value={f}>{label}</option>)}
          </select>
        </div>
        <div className="ew-seg small">
          <button className={view === 'list' ? 'on' : ''} data-view="list" onClick={() => setView('list')}>Packets</button>
          <button className={view === 'endpoints' ? 'on' : ''} data-view="endpoints" onClick={() => setView('endpoints')}>Endpoints</button>
        </div>
      </div>
      {view === 'list' ? (
        <>
          <div className="ew-pk-head"><span>No.</span><span>Time</span><span>Source</span><span>Destination</span><span>Protocol</span><span>Length</span><span>Info</span></div>
          <div className="ew-pk-list" ref={listRef} onScroll={(e) => { onScroll(); const el = e.currentTarget; if (el.scrollTop + el.clientHeight < el.scrollHeight - ROW * 2) { if (autoscroll && selNo != null) setAutoscroll(false); } }} tabIndex={0} onKeyDown={onListKey} data-role="packet-list">
            <div style={{ height: n * ROW, position: 'relative' }}>{rows}</div>
            {!n ? <div className="ew-empty ew-pk-empty">{cap.list.length ? 'No packets match the filter.' : live.length ? 'Listening…' : 'No packets yet. Start a radio with its decoder on, or open a capture file.'}</div> : null}
          </div>
          <div className="ew-pk-bottom">
            <div className="ew-pk-tree" data-role="details">{selected ? renderTree(tree, '', 0) : <div className="ew-muted ew-pad">Select a packet.</div>}</div>
            <div className="ew-pk-hex" data-role="hex">
              {bytes ? <div className="ew-hex-head"><span>{`${bytes.length} byte${bytes.length === 1 ? '' : 's'}${hl ? ` · ${hl[1] - hl[0]} selected at ${hl[0]}` : ''}`}</span><button className="ew-btn small" onClick={copyHex}><span className="ms">content_copy</span>Copy hex</button></div> : null}
              {hexRows}
            </div>
          </div>
        </>
      ) : (
        <div className="ew-pk-endpoints" data-role="endpoints">
          <table className="ew-table">
            <thead><tr>
              {[['proto', 'Protocol'], ['key', 'Address'], ['name', 'Name'], ['detail', 'Detail'], ['count', 'Packets'], ['bad', 'CRC errors'], ['rssiAvg', 'Signal'], ['last', 'Last seen']].map(([k, l]) => (
                <th key={k} onClick={() => sortBy(k)} className={epSort.key === k ? 'sorted' : ''}>{l}{epSort.key === k ? (epSort.dir > 0 ? ' ▲' : ' ▼') : ''}</th>
              ))}
            </tr></thead>
            <tbody>
              {endpoints.map((e) => (
                <tr key={e.id} onClick={() => filterOn(e)} title="Show only this one's packets">
                  <td>{e.proto}</td><td className="mono">{e.key}</td><td>{e.name}</td><td>{e.detail}</td>
                  <td className="mono">{e.count}</td><td className="mono">{e.bad || ''}</td><td className="mono">{e.rssiAvg != null ? `${e.rssiAvg} dBFS` : ''}</td>
                  <td className="mono">{((e.last - t0) / 1000).toFixed(1)} s</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!endpoints.length ? <div className="ew-empty">No endpoints yet.</div> : null}
        </div>
      )}
      <div className="ew-pk-status">
        <span data-status="packets">{`Packets: ${cap.list.length.toLocaleString()}`}{applied.ast ? ` · Displayed: ${n.toLocaleString()} (${cap.list.length ? ((n / cap.list.length) * 100).toFixed(1) : '0.0'}%)` : ''}</span>
        {fileRef.current ? <span className="ew-muted ew-inline">{fileRef.current}</span> : null}
        {!parsed.ok ? <span className="ew-filter-error" data-status="filter-error">{`${parsed.error} (at ${parsed.at})`}</span> : null}
        <span className="ew-spacer" />
        {live.length ? <span className="ew-live"><i />{`Live: ${live.join(', ')}`}</span> : null}
        <label className="ew-check ew-inline"><input type="checkbox" checked={autoscroll} onChange={(e) => setAutoscroll(e.target.checked)} />Follow new packets</label>
      </div>
    </div>
  );
}

exports.default = PacketsTab;
exports.css = `
.ew-packets { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.ew-pk-bar { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--vs-separator); }
.ew-filter { flex: 1; min-width: 160px; display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 4px 0 10px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-filter .ms { font-size: 16px; color: var(--vs-text-3); }
.ew-filter input { flex: 1; min-width: 0; height: 100%; border: 0; outline: none; background: transparent; font-family: var(--mono); font-size: 11.5px; }
.ew-filter.valid { box-shadow: inset 0 0 0 1.5px var(--ok); background: rgba(48, 209, 88, 0.1); }
.ew-filter.invalid { box-shadow: inset 0 0 0 1.5px var(--danger); background: rgba(255, 69, 58, 0.1); }
.ew-filter-x { display: inline-flex; border: 0; background: none; cursor: pointer; padding: 2px; color: var(--vs-text-3); }
.ew-filter-presets { height: 24px; border: 0; border-radius: 999px; background: var(--vs-fill-2); padding: 0 6px; outline: none; max-width: 90px; }
.ew-pk-head, .ew-prow { display: grid; grid-template-columns: 64px 92px minmax(90px, 1.1fr) minmax(80px, 1fr) 62px 54px minmax(160px, 3.2fr); gap: 0 10px; align-items: center; padding: 0 12px; }
.ew-pk-head { height: 24px; font-size: 10.5px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 1px solid var(--vs-separator); }
.ew-pk-list { flex: 1.2; min-height: 80px; overflow: auto; position: relative; outline: none; }
.ew-prow { position: absolute; left: 0; right: 0; height: ${ROW}px; font-size: 11.5px; cursor: default; }
.ew-prow > span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-prow .num { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 11px; }
.ew-prow .mono { font-size: 11px; }
.ew-prow.ble { background: var(--row-ble); } .ew-prow.adsb { background: var(--row-adsb); } .ew-prow.ook { background: var(--row-ook); }
.ew-prow.wifi { background: var(--row-wifi); } .ew-prow.wpan { background: var(--row-wpan); } .ew-prow.bt { background: var(--row-bt); } .ew-prow.ais { background: var(--row-ais); }
.ew-prow.bad { background: var(--row-bad); }
.ew-prow:hover { filter: brightness(1.15); }
.ew-prow.selected { background: var(--row-sel); color: var(--vs-text); }
.ew-pk-list:focus-visible .ew-prow.selected { box-shadow: inset 0 0 0 1px var(--vs-selected-rim); }
.ew-pk-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
.ew-pk-bottom { flex: 1; min-height: 120px; display: flex; border-top: 1px solid var(--vs-separator); }
.ew-pk-tree { flex: 1.2; min-width: 0; overflow: auto; padding: 4px 0; border-right: 1px solid var(--vs-separator); user-select: text; }
.ew-node { display: flex; align-items: flex-start; gap: 4px; padding: 2px 10px 2px 6px; font-size: 11.5px; line-height: 1.45; cursor: default; }
.ew-node:hover { background: var(--vs-fill); }
.ew-node.selected { background: var(--row-sel); }
.ew-twisty { width: 12px; flex-shrink: 0; color: var(--vs-text-3); cursor: pointer; text-align: center; }
.ew-twisty.leaf { cursor: default; }
.ew-node-label { overflow-wrap: anywhere; }
.ew-pk-hex { flex: 1; min-width: 0; overflow: auto; padding: 4px 10px 8px; font-family: var(--mono); font-size: 11.5px; line-height: 1.6; }
.ew-hex-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 0 6px; font-family: var(--vs-font); font-size: 11px; color: var(--vs-text-3); }
.ew-hexrow { display: flex; gap: 14px; white-space: pre; }
.ew-hexrow .off { color: var(--vs-text-3); }
.ew-hexrow .bytes { display: inline-flex; gap: 0; }
.ew-hexrow .b { padding: 0 3px; border-radius: 3px; cursor: default; }
.ew-hexrow .b.gap { margin-left: 8px; }
.ew-hexrow .chars span { cursor: default; border-radius: 2px; }
.ew-hexrow .hl { background: var(--hex-hl); color: var(--vs-text); }
.ew-pk-endpoints { flex: 1; min-height: 0; overflow: auto; }
.ew-pk-endpoints th { cursor: pointer; user-select: none; }
.ew-pk-endpoints th.sorted { color: var(--vs-text); }
.ew-pk-endpoints td { max-width: 260px; }
.ew-pk-endpoints tr:hover td { background: var(--vs-fill); cursor: pointer; }
.ew-pk-status { display: flex; align-items: center; gap: 12px; padding: 6px 12px; border-top: 1px solid var(--vs-separator); font-size: 11px; color: var(--vs-text-2); min-height: 32px; }
.ew-inline { margin: 0; }
.ew-filter-error { color: var(--danger); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-live { display: inline-flex; align-items: center; gap: 6px; color: var(--vs-text); }
.ew-live i { width: 8px; height: 8px; border-radius: 50%; background: var(--danger); animation: ew-pulse 1.2s ease-in-out infinite; }
@keyframes ew-pulse { 50% { opacity: 0.35; } }
.ew-pad { padding: 10px 12px; }
`;
