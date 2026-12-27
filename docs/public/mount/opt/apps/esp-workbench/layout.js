// ESP Workbench: the panes and their tabs, as plain data (no React, no DOM), like an IDE's editor
// groups. A tab is a view of one device ("console@d2") or a view without one ("devices", "packets"); each
// tab is open at most once. Panes sit side by side, up to MAX_GROUPS, with widths in `sizes`.
//   layout = { groups: [{ tabs: [key, …], active: key | null }], focus: index, sizes: [fraction, …] }
// Every function returns a new layout and leaves the one it was given alone.
const MAX_GROUPS = 3;
const DEVICE_VIEWS = ['flash', 'console', 'upy', 'radio'];
const VIEWS = [...DEVICE_VIEWS, 'devices', 'packets'];

const tabKey = (view, devId) => (DEVICE_VIEWS.includes(view) ? `${view}@${devId}` : view);
const parseKey = (key) => { const [view, dev] = String(key).split('@'); return { view, dev: dev || null }; };
const isKey = (key) => { const { view, dev } = parseKey(key); return VIEWS.includes(view) && (DEVICE_VIEWS.includes(view) ? !!dev : !dev); };

const even = (n) => Array.from({ length: n }, () => 1 / n);
const clone = (l) => ({ groups: l.groups.map((g) => ({ tabs: g.tabs.slice(), active: g.active })), focus: l.focus, sizes: l.sizes.slice() });

function make(tabs = [], active) {
  return normalize({ groups: [{ tabs, active: active || tabs[tabs.length - 1] || null }], focus: 0, sizes: [1] });
}

// Keeps a layout valid: known, unique tabs; an active tab in each pane that has any; at least one
// pane; the focus on a pane; one size per pane, adding up to 1.
function normalize(input) {
  const l = input && Array.isArray(input.groups) ? input : { groups: [] };
  const seen = new Set();
  let groups = l.groups.slice(0, MAX_GROUPS).map((g) => {
    const tabs = (Array.isArray(g && g.tabs) ? g.tabs : []).filter((k) => typeof k === 'string' && isKey(k) && !seen.has(k) && seen.add(k));
    return { tabs, active: tabs.includes(g && g.active) ? g.active : tabs[0] || null };
  });
  if (!groups.length) groups = [{ tabs: [], active: null }];
  const focus = Number.isInteger(l.focus) ? Math.max(0, Math.min(groups.length - 1, l.focus)) : 0;
  let sizes = Array.isArray(l.sizes) && l.sizes.length === groups.length && l.sizes.every((s) => Number.isFinite(s) && s > 0) ? l.sizes.slice() : even(groups.length);
  const total = sizes.reduce((a, b) => a + b, 0);
  sizes = sizes.map((s) => s / total);
  return { groups, focus, sizes };
}

const where = (l, key) => l.groups.findIndex((g) => g.tabs.includes(key));

// Opens a tab, or shows it where it already is. A new tab goes into `group` (default: the pane with
// the focus), after that pane's active tab.
function open(l, key, group) {
  if (!isKey(key)) return l;
  const out = clone(l);
  const at = where(out, key);
  if (at >= 0) { out.groups[at].active = key; out.focus = at; return out; }
  const gi = Number.isInteger(group) && group >= 0 && group < out.groups.length ? group : out.focus;
  const g = out.groups[gi], after = g.tabs.indexOf(g.active);
  g.tabs.splice(after >= 0 ? after + 1 : g.tabs.length, 0, key);
  g.active = key; out.focus = gi;
  return out;
}

// Closes a tab. The pane shows its neighbour; a pane left empty goes, unless it's the only one.
function close(l, key) {
  const gi = where(l, key);
  if (gi < 0) return l;
  const out = clone(l), g = out.groups[gi], i = g.tabs.indexOf(key);
  g.tabs.splice(i, 1);
  if (g.active === key) g.active = g.tabs[Math.min(i, g.tabs.length - 1)] || null;
  if (!g.tabs.length && out.groups.length > 1) return removeGroup(out, gi);
  return out;
}

function removeGroup(l, gi) {
  if (l.groups.length <= 1 || gi < 0 || gi >= l.groups.length) return l;
  const out = clone(l);
  const freed = out.sizes[gi];
  out.groups.splice(gi, 1); out.sizes.splice(gi, 1);
  out.sizes[Math.max(0, gi - 1)] += freed; // the pane to its left takes the room
  out.focus = Math.min(out.focus > gi ? out.focus - 1 : out.focus, out.groups.length - 1);
  return normalize(out);
}

// A new empty pane to the right of `after` (default: the focused one), which gets the focus. Its
// room comes out of the pane it's split from.
function split(l, after) {
  if (l.groups.length >= MAX_GROUPS) return l;
  const out = clone(l);
  const gi = Number.isInteger(after) ? Math.max(0, Math.min(out.groups.length - 1, after)) : out.focus;
  const half = out.sizes[gi] / 2;
  out.sizes.splice(gi, 1, half, half);
  out.groups.splice(gi + 1, 0, { tabs: [], active: null });
  out.focus = gi + 1;
  return out;
}

// Moves a tab into pane `to` (before tab `before`, else at the end). `to` equal to the number of
// panes means a new pane on the right. The pane it left closes if it's empty now.
function move(l, key, to, before) {
  const from = where(l, key);
  if (from < 0) return l;
  let out = clone(l), target = to;
  if (target === out.groups.length) {
    if (out.groups.length >= MAX_GROUPS) return l;
    out = split(out, out.groups.length - 1);
    target = out.groups.length - 1;
  }
  if (!(target >= 0 && target < out.groups.length)) return l;
  const src = out.groups[from], i = src.tabs.indexOf(key);
  src.tabs.splice(i, 1);
  if (src.active === key) src.active = src.tabs[Math.min(i, src.tabs.length - 1)] || null;
  const dst = out.groups[target], at = before ? dst.tabs.indexOf(before) : -1;
  dst.tabs.splice(at >= 0 ? at : dst.tabs.length, 0, key);
  dst.active = key; out.focus = target;
  if (!src.tabs.length && from !== target && out.groups.length > 1) return removeGroup(out, from);
  return out;
}

function focus(l, gi) { if (gi === l.focus || gi < 0 || gi >= l.groups.length) return l; const out = clone(l); out.focus = gi; return out; }

// New widths for the two panes beside sash `gi` (between pane gi - 1 and gi): `share` is pane
// gi - 1's part of their room together, kept so neither gets under `min` of the whole.
function resize(l, gi, share, min = 0.12) {
  if (gi < 1 || gi >= l.groups.length) return l;
  const out = clone(l), both = out.sizes[gi - 1] + out.sizes[gi];
  const a = Math.max(min, Math.min(both - min, share * both));
  out.sizes[gi - 1] = a; out.sizes[gi] = both - a;
  return out;
}

// Every tab of a device goes (the device was removed).
function dropDevice(l, devId) {
  let out = l;
  for (const g of l.groups) for (const k of g.tabs) if (parseKey(k).dev === devId) out = close(out, k);
  return out;
}

// The tab that has the focus: the focused pane's active one.
const current = (l) => (l.groups[l.focus] && l.groups[l.focus].active) || null;

// Saved form: devices by their place in the device list, so a reopened window can map them to
// the ports it restores. `index(devId)` gives that place (or -1: the tab isn't saved).
function save(l, index) {
  const keyOut = (k) => { const { view, dev } = parseKey(k); if (!dev) return view; const i = index(dev); return i >= 0 ? `${view}@${i}` : null; };
  return {
    groups: l.groups.map((g) => ({ tabs: g.tabs.map(keyOut).filter(Boolean), active: g.active ? keyOut(g.active) : null })),
    focus: l.focus, sizes: l.sizes.map((s) => Math.round(s * 1000) / 1000),
  };
}
function restore(saved, idAt) {
  if (!saved || !Array.isArray(saved.groups)) return null;
  const keyIn = (k) => { const { view, dev } = parseKey(k); if (dev == null) return view; const id = idAt(Number(dev)); return id ? tabKey(view, id) : null; };
  const groups = saved.groups.slice(0, MAX_GROUPS).map((g) => ({
    tabs: (Array.isArray(g && g.tabs) ? g.tabs : []).filter((k) => typeof k === 'string').map(keyIn).filter(Boolean),
    active: g && typeof g.active === 'string' ? keyIn(g.active) : null,
  }));
  // Panes whose devices are all gone go too (but there's always one).
  const kept = groups.map((g, i) => [g, saved.sizes && saved.sizes[i]]).filter(([g]) => g.tabs.length);
  if (!kept.length) return null;
  return normalize({ groups: kept.map(([g]) => g), focus: Math.min(saved.focus | 0, kept.length - 1), sizes: kept.map(([, s]) => s) });
}

exports.MAX_GROUPS = MAX_GROUPS;
exports.DEVICE_VIEWS = DEVICE_VIEWS;
exports.VIEWS = VIEWS;
exports.tabKey = tabKey;
exports.parseKey = parseKey;
exports.isKey = isKey;
exports.make = make;
exports.normalize = normalize;
exports.where = where;
exports.open = open;
exports.close = close;
exports.removeGroup = removeGroup;
exports.split = split;
exports.move = move;
exports.focus = focus;
exports.resize = resize;
exports.dropDevice = dropDevice;
exports.current = current;
exports.save = save;
exports.restore = restore;
