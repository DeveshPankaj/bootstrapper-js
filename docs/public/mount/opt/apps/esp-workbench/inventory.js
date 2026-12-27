// ESP Workbench: sightings → devices. Every advert, scan result or decoded packet that identify.js
// names is a sighting; the Inventory folds them into one entry per sender: what it is (the surest
// guess so far), its latest name, readings and facts, when it was first and last seen, how often,
// its signal over time, and which board heard it.
// A tracker that is away from its owner (Find My, Find My Device, Chipolo) and keeps showing up is
// flagged, the way AirGuard does it: at least 3 sightings, the first and the last at least 30
// minutes apart (150 for Apple's network), within the last 24 hours.
// No React, no DOM. Tests: testing/unit/esp-workbench.test.ts.

const DAY = 24 * 3600e3;
const HISTORY = 600; // signal points per device, at most one a second
const SIGHTING_GAP = 60e3; // sightings for the tracker rule: at most one a minute
const MAX_SIGHTINGS = 1440;
const FOLLOW_MIN = { 'Apple Find My': 150 * 60e3 };
const FOLLOW_DEFAULT = 30 * 60e3;
const FOLLOW_COUNT = 3;
const STALE = 60e3;

const keyOf = (id) => id.stableId || `${id.kind}:${id.address}`;

class Inventory {
  constructor({ maxDevices = 3000, now = () => Date.now() } = {}) {
    this.map = new Map(); this.maxDevices = maxDevices; this.now = now;
    this.ignored = new Set(); this.version = 0; this.total = 0; this.listeners = new Set(); this.timer = null;
  }
  subscribe(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
  // Listeners hear about changes at most four times a second (adverts come by the hundred).
  notify(now) {
    this.version++;
    if (now) { clearTimeout(this.timer); this.timer = null; for (const f of this.listeners) f(); return; }
    if (this.timer || !this.listeners.size) return;
    this.timer = setTimeout(() => { this.timer = null; for (const f of this.listeners) f(); }, 250);
  }

  // id: what identify.js made of it. seen: { time, rssi, source, raw (what to identify again
  // from when the name tables arrive), channel }.
  add(id, seen = {}) {
    if (!id || !id.kind) return null;
    const t = Number.isFinite(seen.time) ? seen.time : this.now(), key = keyOf(id);
    let d = this.map.get(key);
    if (!d) {
      d = { key, kind: id.kind, address: id.address, addresses: [], name: '', vendor: null, vendorFrom: '', type: 'unknown', sure: -1, model: '', tracker: null,
        readings: [], facts: [], firstSeen: t, lastSeen: t, count: 0, rssi: null, maxRssi: null, history: [], sightings: [], sources: {}, raw: null, channel: null, security: '', power1m: null, connectable: false };
      this.map.set(key, d);
      if (this.map.size > this.maxDevices) this.evict();
    }
    d.count++; this.total++;
    d.lastSeen = Math.max(d.lastSeen, t); d.firstSeen = Math.min(d.firstSeen, t);
    if (id.address && id.address !== d.address) d.address = id.address;
    if (id.address && !d.addresses.includes(id.address)) { d.addresses.push(id.address); if (d.addresses.length > 8) d.addresses.shift(); }
    if (id.name) d.name = id.name;
    if (id.sure > d.sure || (id.sure === d.sure && id.type !== 'unknown')) { d.type = id.type; d.sure = id.sure; }
    if (id.model && (!d.model || id.sure >= d.sure)) d.model = id.model;
    if (id.vendor && (!d.vendor || d.vendorFrom === 'MAC address')) { d.vendor = id.vendor; d.vendorFrom = id.vendorFrom; }
    if (id.tracker) d.tracker = { ...(d.tracker || {}), ...id.tracker };
    if (id.channel != null) d.channel = id.channel;
    if (seen.channel != null && id.kind === 'ble') d.channel = seen.channel;
    if (id.security) d.security = id.security;
    if (id.power1m != null) d.power1m = id.power1m;
    if (id.connectable) d.connectable = true;
    d.readings = merge(d.readings, id.readings, (r) => `${r.label}|${r.unit || ''}`);
    d.facts = merge(d.facts, id.facts, (f) => f[0]);
    if (seen.raw) d.raw = seen.raw;
    if (seen.source) d.sources[seen.source] = (d.sources[seen.source] || 0) + 1;
    if (Number.isFinite(seen.rssi)) {
      const last = d.history[d.history.length - 1];
      d.maxRssi = d.maxRssi == null ? seen.rssi : Math.max(d.maxRssi, seen.rssi);
      // The signal chart goes forward in time; a late report (a board's buffer) only counts above.
      if (!last || t >= last[0]) {
        d.rssi = seen.rssi;
        if (last && t - last[0] < 1000) last[1] = Math.max(last[1], seen.rssi);
        else { d.history.push([t, seen.rssi]); if (d.history.length > HISTORY) d.history.splice(0, d.history.length - HISTORY); }
      }
    }
    // Sightings stay in time order, at most one a minute, whatever order the reports come in.
    const sg = d.sightings;
    let at = sg.length;
    while (at > 0 && sg[at - 1] > t) at--;
    if (!((at > 0 && t - sg[at - 1] < SIGHTING_GAP) || (at < sg.length && sg[at] - t < SIGHTING_GAP))) { sg.splice(at, 0, t); if (sg.length > MAX_SIGHTINGS) sg.shift(); }
    this.notify();
    return d;
  }
  // The least recently seen go first, never a flagged tracker.
  evict() {
    const all = [...this.map.values()].filter((d) => !this.following(d)).sort((a, b) => a.lastSeen - b.lastSeen);
    for (const d of all.slice(0, Math.max(1, Math.floor(this.maxDevices / 10)))) this.map.delete(d.key);
  }
  get(key) { return this.map.get(key) || null; }
  list() { return [...this.map.values()]; }
  get size() { return this.map.size; }
  clear() { this.map.clear(); this.total = 0; this.notify(true); }
  remove(key) { if (this.map.delete(key)) this.notify(true); }
  setIgnored(key, on) { if (on) this.ignored.add(key); else this.ignored.delete(key); this.notify(true); }
  isIgnored(d) { return this.ignored.has(typeof d === 'string' ? d : d.key); }

  // A tracker away from its owner that keeps showing up: { minutes, count } or null.
  following(d, now = this.now()) {
    if (!d.tracker || !d.tracker.separated || this.ignored.has(d.key)) return null;
    const recent = d.sightings.filter((t) => now - t <= DAY);
    if (recent.length < FOLLOW_COUNT) return null;
    const span = recent[recent.length - 1] - recent[0];
    if (span < (FOLLOW_MIN[d.tracker.network] || FOLLOW_DEFAULT)) return null;
    return { minutes: Math.round(span / 60e3), count: recent.length };
  }
  alerts(now = this.now()) { return this.list().filter((d) => this.following(d, now)); }

  // Identify every device again from its last raw input (the name tables arrived).
  reidentify(fn) {
    for (const d of this.map.values()) {
      if (!d.raw) continue;
      let id = null;
      try { id = fn(d.raw); } catch (_) { id = null; }
      if (!id) continue;
      if (id.vendor) { d.vendor = id.vendor; d.vendorFrom = id.vendorFrom; }
      if (id.sure >= d.sure) { d.type = id.type; d.sure = id.sure; if (id.model) d.model = id.model; }
      d.facts = merge(d.facts, id.facts, (f) => f[0]);
    }
    this.notify(true);
  }

  // Saved between sessions: the ignore list only (sightings are of the moment).
  toState() { return { ignored: [...this.ignored].slice(-2000) }; }
  fromState(s) { if (s && Array.isArray(s.ignored)) this.ignored = new Set(s.ignored.filter((k) => typeof k === 'string' && k.length < 200)); }

  toJSON() {
    return this.list().map((d) => ({
      key: d.key, kind: d.kind, name: d.name, type: d.type, model: d.model, vendor: d.vendor, address: d.address, addresses: d.addresses,
      tracker: d.tracker, firstSeen: new Date(d.firstSeen).toISOString(), lastSeen: new Date(d.lastSeen).toISOString(), count: d.count,
      rssi: d.rssi, maxRssi: d.maxRssi, readings: d.readings, facts: d.facts, sources: d.sources, mine: this.ignored.has(d.key) || undefined,
    }));
  }
  toCSV() {
    const cols = ['name', 'type', 'model', 'vendor', 'kind', 'address', 'tracker', 'away from owner', 'first seen', 'last seen', 'sightings', 'rssi', 'max rssi', 'readings', 'heard by', 'mine'];
    const rows = this.list().sort((a, b) => b.lastSeen - a.lastSeen).map((d) => [
      d.name, d.type, d.model, d.vendor || '', d.kind, d.address, d.tracker ? d.tracker.network : '', d.tracker && d.tracker.separated ? 'yes' : '',
      new Date(d.firstSeen).toISOString(), new Date(d.lastSeen).toISOString(), d.count, d.rssi == null ? '' : d.rssi, d.maxRssi == null ? '' : d.maxRssi,
      d.readings.map((r) => `${r.label} ${r.value}${r.unit ? ` ${r.unit}` : ''}`).join('; '), Object.keys(d.sources).join(' '), this.ignored.has(d.key) ? 'yes' : '',
    ]);
    return [cols, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }
}

// Newer entries replace older ones with the same key; order: newest keys last.
function merge(old, add, keyFn) {
  if (!add || !add.length) return old;
  const m = new Map(old.map((x) => [keyFn(x), x]));
  for (const x of add) { m.delete(keyFn(x)); m.set(keyFn(x), x); }
  const out = [...m.values()];
  return out.length > 40 ? out.slice(-40) : out;
}
// Names come off the air: quote every cell, and keep a spreadsheet from reading one as a formula.
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const sig = (d) => (d.rssi == null ? -999 : d.rssi);
// The list as the Devices view shows it.
// opts: { types: Set of type ids (empty: all), query, hideStale, hideMine, now, sort: 'seen' | 'signal' | 'name' | 'first' | 'count' }.
function view(inv, { types = null, query = '', hideStale = false, hideMine = false, now = inv.now(), sort = 'seen' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const out = inv.list().filter((d) => {
    if (types && types.size && !types.has(d.type)) return false;
    if (hideStale && now - d.lastSeen > STALE) return false;
    if (hideMine && inv.ignored.has(d.key)) return false;
    if (q) {
      const hay = `${d.name} ${d.model} ${d.vendor || ''} ${d.address} ${d.type} ${d.tracker ? d.tracker.network : ''} ${d.addresses.join(' ')}`.toLowerCase();
      if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const by = {
    seen: (a, b) => b.lastSeen - a.lastSeen || sig(b) - sig(a),
    signal: (a, b) => sig(b) - sig(a) || b.lastSeen - a.lastSeen,
    name: (a, b) => (a.name || a.model || '~').localeCompare(b.name || b.model || '~') || b.lastSeen - a.lastSeen,
    first: (a, b) => b.firstSeen - a.firstSeen,
    count: (a, b) => b.count - a.count,
  }[sort] || ((a, b) => b.lastSeen - a.lastSeen);
  // Flagged trackers always come first.
  return out.sort((a, b) => (inv.following(b, now) ? 1 : 0) - (inv.following(a, now) ? 1 : 0) || by(a, b));
}
// Counts per type, for the filter chips.
function typeCounts(inv) {
  const c = {};
  for (const d of inv.map.values()) c[d.type] = (c[d.type] || 0) + 1;
  return c;
}
// "12 s ago", "4 min ago", "2 h ago".
function ago(ms) {
  if (ms < 1500) return 'now';
  if (ms < 60e3) return `${Math.round(ms / 1000)} s ago`;
  if (ms < 3600e3) return `${Math.round(ms / 60e3)} min ago`;
  if (ms < DAY) return `${Math.round(ms / 3600e3)} h ago`;
  return `${Math.round(ms / DAY)} d ago`;
}
// A rough distance from the signal: the log-distance model with the power expected at 1 m
// (identify.js: an iBeacon's own figure, the advertised Tx power less 41 dB, else -59 dBm) and an
// exponent of 2.5. Walls and bodies make it a hint, nothing more.
function distance(rssi, power1m) {
  if (!Number.isFinite(rssi)) return null;
  const ref = Number.isFinite(power1m) && power1m < 0 && power1m > -110 ? power1m : -59;
  return Math.round(10 ** ((ref - rssi) / 25) * 10) / 10;
}

exports.Inventory = Inventory;
exports.keyOf = keyOf;
exports.view = view;
exports.typeCounts = typeCounts;
exports.ago = ago;
exports.distance = distance;
exports.csvCell = csvCell;
exports.STALE = STALE;
