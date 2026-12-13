// SQLite Charts — query a SQLite database, chart the result, and keep charts on the desktop.
//
// - Glass window (props.setWindowMaterial('glass')), light or dark with the desktop
//   (platform.host.appearance$), with the --vs-* tokens the other glass apps use.
// - sql.js 1.10.3 from cdnjs with SRI (verify-viewers-cdn), loaded in a hidden frame.
// - Queries run on an in-memory copy of the file. A query that changes data marks the
//   database edited; Save writes it back, Revert reloads the file.
// - Charts (drawChart) are plain DOM, shared by the window and the desktop widget, and
//   follow one set of rules: bars in one hue with the value at the tip; lines 2px with
//   ringed markers and a crosshair; Share is one bar split into parts (up to 6, the rest
//   as "Other"); Number is one figure. Every value is also in the Table view.
// - Database values reach the page only as text (textContent / React text; audit APP-14).
// - The desktop widget type 'sqlite-chart' takes { dbPath, query, labelCol, valueCol,
//   valueCols?, chartType: 'bar'|'line'|'share'|'number' ('pie' from 1.x draws as Share),
//   combine?, sort?, limit?, autoRefresh, title }.
// - Recent files and each database's last query and chart are kept in
//   ~/.local/share/sqlite-charts/state.json.

const platform = window.platform;
const fs = platform.host.getFS();
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } = React;

const SQL_JS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.js';
const SQL_WASM_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.wasm';
const SQL_JS_SRI = 'sha384-8D3Rsfo535FqoC1pHCCQMrNf75UgzyoG/HQm9zOzITRrz3QKzecc2E7JXKGCXoWu'; // the .wasm is fetched by sql.js itself (no SRI possible)

const HOME = '/home/user1';
const STATE_DIR = `${HOME}/.local/share/sqlite-charts`;
const STATE_PATH = `${STATE_DIR}/state.json`;
const SAMPLE_PATH = `${HOME}/sample-charts.db`;
const DB_RE = /\.(db|sqlite|sqlite3|db3)$/i;
const MAX_TABLE_ROWS = 1000;
const MAX_BARS = 200;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

// ── sql.js ───────────────────────────────────────────────────────────────────
let _sqlPromise = null;
const loadSqlJs = () => {
  if (_sqlPromise) return _sqlPromise;
  _sqlPromise = new Promise((resolve, reject) => {
    const iframe = top.document.createElement('iframe');
    iframe.style.display = 'none';
    top.document.body.appendChild(iframe);
    const iframeWin = iframe.contentWindow;
    const script = iframeWin.document.createElement('script');
    script.src = SQL_JS_CDN;
    script.integrity = SQL_JS_SRI;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      const initFn = iframeWin.initSqlJs;
      if (!initFn) { reject(new Error('initSqlJs not found')); return; }
      initFn({ locateFile: () => SQL_WASM_CDN }).then(resolve).catch(reject);
    };
    script.onerror = () => { iframe.remove(); reject(new Error("Couldn't download sql.js. Check the connection and try again.")); };
    iframeWin.document.head.appendChild(script);
  });
  _sqlPromise.catch(() => { _sqlPromise = null; });
  return _sqlPromise;
};

// ── Helpers ──────────────────────────────────────────────────────────────────
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const baseName = (p) => String(p || '').split('/').filter(Boolean).pop() || String(p || '');
const dirName = (p) => { const s = String(p || ''); const i = s.lastIndexOf('/'); return i > 0 ? s.slice(0, i) : '/'; };
const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const tildify = (p) => (p === HOME ? '~' : String(p).startsWith(`${HOME}/`) ? `~${String(p).slice(HOME.length)}` : p);
const folderLabel = (dir) => (dir === HOME ? 'Home' : tildify(dir));
const exists = (p) => { try { return fs.existsSync(p); } catch (_) { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const mkdirp = (dir) => {
  let cur = '';
  for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
};
const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;
const plainIdent = (s) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : quoteIdent(s));
const sentence = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const fmtMs = (ms) => (ms < 1 ? 'under 1 ms' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const relTime = (at) => {
  const s = (Date.now() - Number(at)) / 1000;
  if (!Number.isFinite(s) || s < 0) return '';
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'Yesterday' : `${d} days ago`;
};
const refreshText = (s) => (s < 60 ? `${s}s` : `${Math.round(s / 60)}m`);

// A cell as text. sql.js gives BLOBs as Uint8Array.
const cellText = (v) => (v == null ? 'NULL' : v instanceof Uint8Array ? `BLOB (${v.length} bytes)` : String(v));
const toNumber = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const isNumericColumn = (values, ci) => {
  let seen = 0, nums = 0;
  for (const r of values) {
    if (seen >= 300) break;
    if (r[ci] == null) continue;
    seen++;
    if (toNumber(r[ci]) != null) nums++;
  }
  return seen > 0 && nums === seen;
};

// Statements that change the database or its settings.
const WRITE_RE = /\b(insert|update|delete|replace|create|drop|alter|attach|detach|vacuum|reindex|pragma|begin|commit|rollback|savepoint|release|analyze)\b/i;
const stripSql = (sql) => String(sql)
  .replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""')
  .replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const isReadOnly = (sql) => !WRITE_RE.test(stripSql(sql));
const totalChanges = (db) => { try { return Number(db.exec('SELECT total_changes()')[0].values[0][0]) || 0; } catch (_) { return 0; } };

// ── Saved state (~/.local/share/sqlite-charts/state.json) ────────────────────
// Other apps can write this file, so everything read from it is checked.
const readState = () => {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (_) { return {}; }
};
const updateState = (fn) => {
  const s = readState();
  fn(s);
  try { mkdirp(STATE_DIR); fs.writeFileSync(STATE_PATH, JSON.stringify(s)); } catch (_) { /* read-only: not remembered */ }
};
const recentFiles = () => (Array.isArray(readState().recent) ? readState().recent : [])
  .filter((r) => r && typeof r.path === 'string' && r.path.startsWith('/'));
const dbState = (path) => {
  const all = readState().dbs;
  const s = all && typeof all === 'object' ? all[path] : null;
  if (!s || typeof s !== 'object') return {};
  return {
    query: typeof s.query === 'string' ? s.query.slice(0, 20000) : '',
    view: s.view === 'chart' ? 'chart' : 'table',
    chart: s.chart && typeof s.chart === 'object' ? s.chart : null,
    columns: Array.isArray(s.columns) ? s.columns.map(String) : null,
    widget: s.widget && typeof s.widget === 'object' ? s.widget : null,
    history: Array.isArray(s.history) ? s.history.filter((h) => typeof h === 'string').slice(0, 20) : [],
  };
};

// .db files under the home folder and /tmp (not /mnt: listing a remote mount downloads it).
const findDatabases = () => {
  const out = [];
  let budget = 3000;
  const walk = (dir, depth) => {
    if (depth > 4 || out.length >= 40) return;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (const name of names) {
      if (--budget < 0) return;
      if (name.startsWith('.')) continue;
      const p = joinPath(dir, name);
      if (DB_RE.test(name)) { if (!isDir(p)) out.push(p); }
      else if (isDir(p)) walk(p, depth + 1);
    }
  };
  [HOME, '/tmp'].forEach((d) => walk(d, 0));
  return out;
};

// ── Sample database (fixed data, so it charts the same every time) ───────────
const seeded = (seed) => () => {
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const buildSample = (SQL) => {
  const r = seeded(7);
  const db = new SQL.Database();
  db.run('CREATE TABLE sales (month TEXT, month_no INTEGER, region TEXT, revenue INTEGER, expenses INTEGER)');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const regions = [['North', 42000], ['South', 36000], ['East', 30000], ['West', 26000]];
  months.forEach((m, i) => regions.forEach(([region, base]) => {
    const season = 1 + 0.2 * Math.sin(((i - 2) / 12) * 2 * Math.PI) + i * 0.02;
    const revenue = Math.round(base * season * (0.92 + r() * 0.16));
    const expenses = Math.round(revenue * (0.55 + r() * 0.12));
    db.run('INSERT INTO sales VALUES (?, ?, ?, ?, ?)', [m, i + 1, region, revenue, expenses]);
  }));
  db.run('CREATE TABLE products (name TEXT, category TEXT, price REAL, stock INTEGER)');
  [
    ['Desk Lamp', 'Home', 39.99, 140], ['Reading Chair', 'Home', 249, 18], ['Bookshelf', 'Home', 129, 32],
    ['Notebook', 'Office', 4.5, 620], ['Fountain Pen', 'Office', 34, 85], ['Desk Organizer', 'Office', 22, 210],
    ['Headphones', 'Electronics', 179, 64], ['Keyboard', 'Electronics', 89, 120], ['Monitor', 'Electronics', 329, 27],
    ['Webcam', 'Electronics', 69, 95], ['Water Bottle', 'Outdoor', 18, 300], ['Day Pack', 'Outdoor', 74, 56],
  ].forEach((p) => db.run('INSERT INTO products VALUES (?, ?, ?, ?)', p));
  db.run('CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, status TEXT, priority TEXT, created TEXT)');
  const statuses = ['done', 'done', 'done', 'in progress', 'in progress', 'to do', 'to do', 'blocked'];
  const priorities = ['low', 'medium', 'medium', 'high', 'urgent'];
  for (let i = 1; i <= 40; i++) {
    const day = new Date(Date.UTC(2026, 10, 1 + Math.floor(r() * 30))).toISOString().slice(0, 10);
    db.run('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)', [i, `Task ${i}`, statuses[Math.floor(r() * statuses.length)], priorities[Math.floor(r() * priorities.length)], day]);
  }
  db.run('CREATE TABLE visits (day TEXT, visits INTEGER, signups INTEGER)');
  for (let i = 0; i < 61; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const weekday = d.getUTCDay();
    const base = 900 + i * 9 + (weekday === 0 || weekday === 6 ? -260 : 60);
    const visits = Math.round(base * (0.9 + r() * 0.2));
    db.run('INSERT INTO visits VALUES (?, ?, ?)', [d.toISOString().slice(0, 10), visits, Math.round(visits * (0.03 + r() * 0.02))]);
  }
  const bytes = db.export();
  db.close();
  return bytes;
};
// Starting points for the sample database (shown until something has run).
const SAMPLE_QUERIES = [
  { label: 'Revenue by month', sql: 'SELECT month, SUM(revenue) AS revenue, SUM(expenses) AS expenses\nFROM sales\nGROUP BY month_no\nORDER BY month_no' },
  { label: 'Revenue by region', sql: 'SELECT region, SUM(revenue) AS revenue\nFROM sales\nGROUP BY region\nORDER BY revenue DESC' },
  { label: 'Tasks by status', sql: 'SELECT status, COUNT(*) AS tasks\nFROM tasks\nGROUP BY status\nORDER BY tasks DESC' },
  { label: 'Daily visits', sql: 'SELECT day, visits, signups\nFROM visits\nORDER BY day' },
  { label: 'Items in stock', sql: 'SELECT SUM(stock) AS "items in stock"\nFROM products' },
];
const isSampleSchema = (schema) => {
  const sales = schema.find((t) => t.name === 'sales');
  return !!sales && sales.columns.some((c) => c.name === 'month_no') && schema.some((t) => t.name === 'visits');
};

// ── Chart data ───────────────────────────────────────────────────────────────
const TYPES = [
  { id: 'bar', label: 'Bar', icon: 'bar_chart', hint: 'Compare amounts.' },
  { id: 'line', label: 'Line', icon: 'show_chart', hint: 'A trend, in the order of the rows.' },
  { id: 'share', label: 'Share', icon: 'stacked_bar_chart', hint: 'Parts of a whole: up to 6, the rest as Other.' },
  { id: 'number', label: 'Number', icon: 'tag', hint: 'One figure.' },
];
const COMBINE = {
  none: 'Show each row', sum: 'Add them up', avg: 'Average', count: 'Count the rows', min: 'Smallest', max: 'Largest',
};
const COMBINE_NUMBER = {
  none: 'First row', sum: 'Total', avg: 'Average', count: 'Number of rows', min: 'Smallest', max: 'Largest',
};
const COMBINE_SUB = { sum: 'added up', avg: 'averaged', count: 'counted', min: 'smallest value', max: 'largest value' };
const SORTS = { none: 'As returned', desc: 'Largest first', asc: 'Smallest first', label: 'Labels A to Z' };
const LIMITS = [[0, 'All'], [5, 'First 5'], [10, 'First 10'], [20, 'First 20'], [50, 'First 50']];
const REFRESH = [[0, 'Never'], [5, 'Every 5 seconds'], [10, 'Every 10 seconds'], [30, 'Every 30 seconds'], [60, 'Every minute'], [300, 'Every 5 minutes']];

const normType = (t) => (t === 'pie' ? 'share' : TYPES.some((x) => x.id === t) ? t : 'bar');
const colIndex = (v, n, fallback) => { const i = Number(v); return Number.isInteger(i) && i >= 0 && i < n ? i : fallback; };
const valueColsOf = (cfg, n) => {
  const raw = Array.isArray(cfg.valueCols) && cfg.valueCols.length ? cfg.valueCols : [cfg.valueCol ?? Math.min(1, n - 1)];
  const out = [];
  for (const c of raw) { const i = colIndex(c, n, -1); if (i >= 0 && !out.includes(i)) out.push(i); }
  return out.length ? out : [Math.min(1, n - 1)];
};
const newAcc = () => ({ sum: 0, n: 0, rows: 0, min: Infinity, max: -Infinity, first: null });
const addAcc = (a, v) => {
  a.rows++;
  if (v == null) return;
  if (a.n === 0) a.first = v;
  a.sum += v; a.n++;
  if (v < a.min) a.min = v;
  if (v > a.max) a.max = v;
};
const accValue = (a, kind) => (kind === 'count' ? a.rows : !a.n ? null
  : kind === 'avg' ? a.sum / a.n : kind === 'min' ? a.min : kind === 'max' ? a.max : kind === 'first' ? a.first : a.sum);

// A query result shaped for a chart: { type, labels, series: [{ name, values, slot }], total, labelName }
// (Number: { number, numberLabel }). `slot` is the series' place among the result's
// columns of numbers, so a series keeps its color when others are added or removed.
const prepare = (result, rawCfg) => {
  const columns = (result && result.columns) || [];
  const values = (result && result.values) || [];
  const n = columns.length;
  if (!n) return null;
  const cfg = rawCfg && typeof rawCfg === 'object' ? rawCfg : {};
  const type = normType(cfg.chartType);
  const lc = colIndex(cfg.labelCol, n, 0);
  let vcs = valueColsOf(cfg, n);
  vcs = type === 'share' || type === 'number' ? vcs.slice(0, 1) : vcs.slice(0, 4);
  const combine = COMBINE[cfg.combine] ? cfg.combine : 'none';
  const numericCols = columns.map((_, i) => i).filter((i) => isNumericColumn(values, i));
  const slotOf = (c) => { const k = numericCols.indexOf(c); return k < 0 ? 0 : k; };
  if (type === 'number') {
    const acc = newAcc();
    for (const r of values) addAcc(acc, toNumber(r[vcs[0]]));
    const kind = combine === 'none' ? 'first' : combine;
    const name = columns[vcs[0]];
    return {
      type, labels: [], series: [{ name, values: [], slot: 0 }], total: values.length, labelName: '',
      number: accValue(acc, kind),
      numberLabel: kind === 'first' ? name : kind === 'count' ? 'Number of rows' : `${COMBINE_NUMBER[kind]} of ${name}`,
    };
  }
  let rows;
  if (combine === 'none') {
    rows = values.map((r) => ({ label: cellText(r[lc]), nums: vcs.map((c) => toNumber(r[c])) }));
  } else {
    const groups = new Map();
    for (const r of values) {
      const key = cellText(r[lc]);
      let accs = groups.get(key);
      if (!accs) groups.set(key, (accs = vcs.map(newAcc)));
      vcs.forEach((c, k) => addAcc(accs[k], toNumber(r[c])));
    }
    rows = [...groups].map(([label, accs]) => ({ label, nums: accs.map((a) => accValue(a, combine)) }));
  }
  const first = (r, empty) => (r.nums[0] == null ? empty : r.nums[0]);
  if (cfg.sort === 'desc') rows.sort((a, b) => first(b, -Infinity) - first(a, -Infinity));
  else if (cfg.sort === 'asc') rows.sort((a, b) => first(a, Infinity) - first(b, Infinity));
  else if (cfg.sort === 'label') rows.sort((a, b) => collator.compare(a.label, b.label));
  const total = rows.length;
  const limit = Number(cfg.limit) > 0 ? Math.floor(Number(cfg.limit)) : 0;
  if (limit) rows = rows.slice(0, limit);
  return {
    type,
    labels: rows.map((r) => r.label),
    series: vcs.map((c, k) => ({ name: columns[c], values: rows.map((r) => r.nums[k]), slot: vcs.length === 1 ? 0 : slotOf(c) })),
    total,
    labelName: columns[lc],
  };
};

const TIME_RE = /^\d{4}-\d{2}(-\d{2})?([ T]\d{2}:\d{2}.*)?$/;
const MONTH_RE = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(\s+\d{2,4})?$/i;
const looksLikeTime = (vals) => {
  const sample = vals.filter((v) => v != null).slice(0, 60).map(String);
  if (sample.length < 3) return false;
  return sample.filter((s) => TIME_RE.test(s) || MONTH_RE.test(s)).length >= sample.length * 0.8;
};

// A first chart for a new result: labels from the first column of text, values from the
// first column of numbers. Dates or months make a line; one row makes a number; labels
// that repeat are added up.
const autoConfig = (result) => {
  const { columns, values } = result;
  const numeric = columns.map((_, i) => isNumericColumn(values, i));
  const numCols = numeric.map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
  let lc = numeric.findIndex((x) => !x);
  if (lc < 0) lc = 0;
  const others = numCols.filter((i) => i !== lc);
  const v0 = others.length ? others[0] : numCols[0];
  const base = { labelCol: lc, combine: 'none', sort: 'none', limit: 0, columns };
  if (v0 == null) return { ...base, chartType: 'bar', valueCols: [] };
  if (values.length === 1) return { ...base, chartType: 'number', valueCols: [v0] };
  const labels = values.map((r) => r[lc]);
  const repeats = new Set(labels.map(cellText)).size < labels.length;
  if (!looksLikeTime(labels)) return { ...base, chartType: 'bar', valueCols: [v0], combine: repeats ? 'sum' : 'none' };
  // A line also takes the other columns of numbers on a similar scale (one axis, never two).
  const peak = (c) => Math.max(...values.map((r) => Math.abs(toNumber(r[c]) ?? 0))) || 1;
  const p0 = peak(v0);
  const valueCols = [v0, ...others.filter((c) => c !== v0 && peak(c) <= p0 * 10 && peak(c) >= p0 / 10)].slice(0, 4);
  return { ...base, chartType: 'line', valueCols, combine: repeats ? 'sum' : 'none' };
};
const sanitizeCfg = (raw, result) => {
  const n = result.columns.length;
  const type = normType(raw.chartType);
  return {
    chartType: type,
    labelCol: colIndex(raw.labelCol, n, 0),
    valueCols: valueColsOf(raw, n).slice(0, type === 'share' || type === 'number' ? 1 : 4),
    combine: COMBINE[raw.combine] ? raw.combine : 'none',
    sort: SORTS[raw.sort] ? raw.sort : 'none',
    limit: LIMITS.some(([v]) => v === Number(raw.limit)) ? Number(raw.limit) : 0,
    columns: result.columns,
  };
};
const sameColumns = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((c, i) => c === b[i]);
const autoTitle = (columns, cfg) => {
  if (!cfg || !columns.length || !cfg.valueCols || !cfg.valueCols.length) return 'Chart';
  const type = normType(cfg.chartType);
  const names = valueColsOf(cfg, columns.length).map((i) => columns[i]);
  if (type === 'number') {
    if (cfg.combine === 'count') return 'Number of rows';
    return sentence(cfg.combine && cfg.combine !== 'none' ? `${COMBINE_NUMBER[cfg.combine]} of ${names[0]}` : names[0]);
  }
  const by = columns[colIndex(cfg.labelCol, columns.length, 0)];
  if (cfg.combine === 'count') return sentence(`Number of rows by ${by}`);
  const what = type === 'share' || names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const how = { avg: 'average ', min: 'smallest ', max: 'largest ' }[cfg.combine] || '';
  return sentence(`${how}${what} by ${by}`);
};

// ── Drawing (plain DOM; the window and the desktop widget share it) ──────────
// Categorical slots from the reference palette, checked with the dataviz validator
// against these surfaces (light card #f6f6f8 / widget #ececf0, dark card #1f1f24 /
// widget #3a3a42): every adjacent pair clears the colour-blind and normal-vision floors.
const SERIES = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'],
};
const OTHER_COLOR = { light: '#8e8e93', dark: '#636366' };
const CHROME = {
  light: { grid: 'rgba(0, 0, 0, 0.08)', axis: 'rgba(0, 0, 0, 0.24)', surface: '#f6f6f8', hover: 'rgba(0, 0, 0, 0.045)', tipBg: 'rgba(252, 252, 253, 0.97)', tipText: 'rgba(0, 0, 0, 0.86)', tipRim: 'rgba(0, 0, 0, 0.1)' },
  dark: { grid: 'rgba(255, 255, 255, 0.09)', axis: 'rgba(255, 255, 255, 0.26)', surface: '#1f1f24', hover: 'rgba(255, 255, 255, 0.06)', tipBg: 'rgba(42, 42, 48, 0.97)', tipText: 'rgba(255, 255, 255, 0.96)', tipRim: 'rgba(255, 255, 255, 0.12)' },
};
// Text on a filled block: white or near-black, whichever contrasts more with the fill.
const luminance = (hex) => {
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
const INK_DARK = '#1d1d1f';
const inkOn = (color) => {
  const l = luminance(color);
  return 1.05 / (l + 0.05) >= (l + 0.05) / (luminance(INK_DARK) + 0.05) ? '#ffffff' : INK_DARK;
};
const SVG_NS = 'http://www.w3.org/2000/svg';

const fmtNum = (v) => {
  if (v == null || !Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1e15) return v.toExponential(2);
  return v.toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) < 1 ? 4 : 2 });
};
const fmtCompact = (v) => {
  if (v == null || !Number.isFinite(v)) return '—';
  const a = Math.abs(v), sign = v < 0 ? '-' : '';
  for (const [n, u] of [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (a >= n) { const x = a / n; return `${sign}${x >= 100 ? Math.round(x) : +x.toFixed(1)}${u}`; }
  }
  return fmtNum(v);
};
const fmtTip = (v) => (v != null && Math.abs(v) >= 1e6 ? fmtCompact(v) : fmtNum(v));
// Days of one year read as "Oct 1" along an axis (the tooltip keeps the full label).
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const axisTexts = (labels) => {
  const m = labels.map((l) => /^(\d{4})-(\d{2})-(\d{2})$/.exec(l));
  if (!m.length || m.some((x) => !x || !MONTH_NAMES[Number(x[2]) - 1]) || m.some((x) => x[1] !== m[0][1])) return labels;
  return m.map((x) => `${MONTH_NAMES[Number(x[2]) - 1]} ${Number(x[3])}`);
};
const pctText = (p) => (p >= 10 || p === 0 ? `${Math.round(p)}%` : p >= 1 ? `${p.toFixed(1)}%` : '<1%');
const niceTicks = (min, max, count) => {
  if (min === max) { const d = Math.abs(min) || 1; min -= d / 2; max += d / 2; }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toPrecision(12));
  return { lo, hi, ticks };
};

const h = (doc, tag, css, text) => {
  const e = doc.createElement(tag);
  if (css) e.style.cssText = css;
  if (text != null) e.textContent = text;
  return e;
};
const s = (doc, tag, attrs) => {
  const e = doc.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  return e;
};

// One tooltip per chart: the value leads, the label follows (text only).
const makeTip = (root, mode) => {
  const c = CHROME[mode], doc = root.ownerDocument;
  const tip = h(doc, 'div', `position:absolute;z-index:5;left:0;top:0;pointer-events:none;display:none;min-width:80px;max-width:240px;padding:7px 10px;border-radius:10px;font-size:12px;line-height:1.4;background:${c.tipBg};color:${c.tipText};box-shadow:0 8px 24px rgba(0,0,0,0.22), inset 0 0 0 1px ${c.tipRim};`);
  tip.className = 'sc-tip';
  tip.setAttribute('role', 'tooltip');
  root.appendChild(tip);
  return {
    show(title, rows, x, y) {
      tip.textContent = '';
      tip.appendChild(h(doc, 'div', 'opacity:0.62;margin-bottom:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', title));
      for (const r of rows) {
        const line = h(doc, 'div', 'display:flex;align-items:center;gap:7px;white-space:nowrap;');
        if (r.color) line.appendChild(h(doc, 'span', `width:12px;height:2px;border-radius:1px;background:${r.color};flex-shrink:0;`));
        line.appendChild(h(doc, 'strong', 'font-weight:600;font-variant-numeric:tabular-nums;', r.value));
        if (r.name) line.appendChild(h(doc, 'span', 'opacity:0.62;overflow:hidden;text-overflow:ellipsis;', r.name));
        tip.appendChild(line);
      }
      tip.style.display = 'block';
      const W = root.clientWidth, H = root.clientHeight, tw = tip.offsetWidth, th = tip.offsetHeight;
      let left = x + 14;
      if (left + tw > W) left = Math.max(0, x - 14 - tw);
      const top = Math.max(0, Math.min(Math.max(0, H - th), y - th / 2));
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    },
    hide() { tip.style.display = 'none'; },
  };
};
const pointIn = (root, e) => { const r = root.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
const centerIn = (root, node) => {
  const r = root.getBoundingClientRect(), b = node.getBoundingClientRect();
  return [b.left - r.left + b.width / 2, b.top - r.top + b.height / 2];
};

const drawLegend = (root, items, o) => {
  const doc = root.ownerDocument;
  const box = h(doc, 'div', `display:flex;flex-wrap:wrap;gap:4px 14px;margin-bottom:${o.compact ? 6 : 12}px;font-size:${o.compact ? 10 : 12}px;`);
  box.className = 'sc-legend';
  for (const it of items) {
    const row = h(doc, 'div', 'display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;');
    row.appendChild(h(doc, 'span', it.line
      ? `width:14px;height:2px;border-radius:1px;background:${it.color};flex-shrink:0;`
      : `width:10px;height:10px;border-radius:2px;background:${it.color};flex-shrink:0;`));
    row.appendChild(h(doc, 'span', 'opacity:0.86;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', it.name));
    box.appendChild(row);
  }
  root.appendChild(box);
  return box;
};
const note = (root, text, o) => root.appendChild(h(root.ownerDocument, 'div', `font-size:${o.compact ? 10 : 12}px;opacity:0.55;margin-top:${o.compact ? 4 : 10}px;`, text));

// Bars: one row per label, growing from one baseline; 4px rounded at the data end;
// the value at the tip. Several value columns make grouped bars with a legend.
const drawBars = (root, d, o) => {
  const doc = root.ownerDocument, colors = SERIES[o.mode], c = CHROME[o.mode];
  const series = d.series;
  const rowsMax = o.compact ? 8 : MAX_BARS;
  const labels = d.labels.slice(0, rowsMax);
  const nums = series.flatMap((x) => x.values.slice(0, rowsMax)).filter((v) => v != null);
  const lo = Math.min(0, ...nums), hi = Math.max(0, ...nums), span = hi - lo || 1;
  const multi = series.length > 1;
  const thick = o.compact ? (multi ? 5 : 9) : (multi ? 10 : 16);
  const fsz = o.compact ? 10 : 12;
  const longest = Math.max(1, ...labels.map((l) => l.length));
  const labelW = o.compact ? Math.min(78, Math.max(36, longest * 6 + 4)) : Math.min(200, Math.max(56, Math.round(longest * 7) + 10));
  const valueW = o.compact ? 38 : 64;
  const showValues = !(o.compact && multi);
  if (multi) drawLegend(root, series.map((x) => ({ name: x.name, color: colors[x.slot % colors.length] })), o);
  const tip = makeTip(root, o.mode);
  const list = h(doc, 'div', `display:flex;flex-direction:column;gap:${o.compact ? 3 : 6}px;`);
  list.className = 'sc-bars';
  const zero = -lo / span;
  labels.forEach((label, i) => {
    const row = h(doc, 'div', `display:grid;grid-template-columns:${labelW}px minmax(0,1fr);align-items:center;column-gap:8px;border-radius:6px;outline:none;`);
    row.className = 'sc-bar-row';
    const lab = h(doc, 'div', `font-size:${fsz}px;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:0.8;`, label);
    lab.title = label;
    const plot = h(doc, 'div', 'position:relative;display:flex;flex-direction:column;gap:2px;padding:2px 0;');
    plot.appendChild(h(doc, 'div', `position:absolute;top:0;bottom:0;width:1px;left:calc((100% - ${valueW}px) * ${zero});background:${c.axis};`));
    series.forEach((x) => {
      const v = x.values[i];
      const line = h(doc, 'div', `display:flex;align-items:center;min-height:${thick}px;`);
      if (v == null) {
        line.appendChild(h(doc, 'div', `flex:0 0 calc((100% - ${valueW}px) * ${zero});`));
        line.appendChild(h(doc, 'div', `margin-left:6px;font-size:${fsz - 1}px;opacity:0.45;`, '—'));
      } else {
        const w = Math.abs(v) / span;
        line.appendChild(h(doc, 'div', `flex:0 0 calc((100% - ${valueW}px) * ${v >= 0 ? zero : zero - w});`));
        const bar = h(doc, 'div', `flex:0 0 calc((100% - ${valueW}px) * ${w});height:${thick}px;min-width:${v === 0 ? 0 : 2}px;background:${colors[x.slot % colors.length]};border-radius:${v >= 0 ? '0 4px 4px 0' : '4px 0 0 4px'};`);
        bar.className = 'sc-bar';
        line.appendChild(bar);
        if (showValues) line.appendChild(h(doc, 'div', `flex:0 0 auto;margin-left:6px;font-size:${fsz - 1}px;opacity:0.62;font-variant-numeric:tabular-nums;white-space:nowrap;`, fmtTip(v)));
      }
      plot.appendChild(line);
    });
    row.append(lab, plot);
    const show = (x, y) => tip.show(label, series.map((ser) => ({ color: colors[ser.slot % colors.length], value: fmtNum(ser.values[i]), name: multi ? ser.name : '' })), x, y);
    row.addEventListener('pointermove', (e) => { row.style.background = c.hover; show(...pointIn(root, e)); });
    row.addEventListener('pointerleave', () => { row.style.background = ''; tip.hide(); });
    if (!o.compact) {
      row.tabIndex = 0;
      row.setAttribute('aria-label', `${label}: ${series.map((ser) => `${multi ? `${ser.name} ` : ''}${fmtNum(ser.values[i])}`).join(', ')}`);
      row.addEventListener('focus', () => { row.style.background = c.hover; show(...centerIn(root, row)); });
      row.addEventListener('blur', () => { row.style.background = ''; tip.hide(); });
    }
    list.appendChild(row);
  });
  root.appendChild(list);
  if (d.labels.length > labels.length) note(root, o.compact ? `+${d.labels.length - labels.length} more` : `The first ${labels.length} of ${d.labels.length} are shown. Show or a GROUP BY makes fewer.`, o);
};

// Lines: 2px, markers with a ring in the surface colour, hairline grid, one axis.
// A crosshair snaps to the nearest row; arrow keys move it when the chart has focus.
const drawLine = (root, d, o) => {
  const doc = root.ownerDocument, colors = SERIES[o.mode], c = CHROME[o.mode];
  const series = d.series;
  const n = d.labels.length;
  const single = series.length === 1;
  const fsz = o.compact ? 9 : 11;
  let legendH = 0;
  if (!single) legendH = drawLegend(root, series.map((x) => ({ name: x.name, color: colors[x.slot % colors.length], line: true })), o).offsetHeight + (o.compact ? 6 : 12);
  const all = series.flatMap((x) => x.values).filter((v) => v != null);
  if (!all.length) { note(root, 'No numbers to draw.', o); return; }
  let min = Math.min(...all), max = Math.max(...all);
  if (min > 0 && min < max * 0.35) min = 0;
  if (max < 0 && max > min * 0.35) max = 0;
  const { lo, hi, ticks } = niceTicks(min, max, o.compact ? 3 : 5);
  const compactTicks = ticks.some((t) => Math.abs(t) >= 1e4);
  const tickText = (t) => (compactTicks ? fmtCompact(t) : fmtNum(t));
  const charW = fsz * 0.62;
  const W = Math.max(160, Math.round(o.width || root.clientWidth || 240));
  const H = o.compact ? 96 : Math.max(170, Math.round((o.height || 300) - legendH));
  const lastIdx = (x) => { for (let i = x.values.length - 1; i >= 0; i--) if (x.values[i] != null) return i; return -1; };
  const endText = single && !o.compact && lastIdx(series[0]) >= 0 ? fmtTip(series[0].values[lastIdx(series[0])]) : '';
  const left = Math.ceil(Math.max(...ticks.map((t) => tickText(t).length)) * charW) + 10;
  const right = endText ? Math.ceil(endText.length * charW * 1.15) + 16 : 12;
  const top = 8, bottom = o.compact ? 16 : 24;
  const pw = Math.max(20, W - left - right), ph = Math.max(20, H - top - bottom);
  const X = (i) => left + (n === 1 ? pw / 2 : (i / (n - 1)) * pw);
  const Y = (v) => top + (1 - (v - lo) / (hi - lo || 1)) * ph;
  const svg = s(doc, 'svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
  svg.style.cssText = `display:block;overflow:visible;outline:none;${o.compact ? 'width:100%;height:auto;' : ''}`;
  svg.classList.add('sc-line');
  const text = (x, y, str, attrs = {}) => {
    const t = s(doc, 'text', { x, y, 'font-size': fsz, fill: 'currentColor', 'dominant-baseline': 'middle', ...attrs });
    t.textContent = str;
    svg.appendChild(t);
    return t;
  };
  ticks.forEach((t) => {
    const y = Y(t);
    svg.appendChild(s(doc, 'line', { x1: left, x2: left + pw, y1: y, y2: y, stroke: t === lo || t === 0 ? c.axis : c.grid, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }));
    text(left - 7, y, tickText(t), { 'text-anchor': 'end', 'fill-opacity': 0.62 }).style.fontVariantNumeric = 'tabular-nums';
  });
  // Category labels along the bottom: every step-th one, the smallest step at which none
  // overlap (the first is left-aligned, the last right-aligned); the last replaces its
  // neighbour when both don't fit.
  const maxChars = o.compact ? 8 : 14;
  const axis = axisTexts(d.labels).map((str) => (str.length > maxChars ? `${str.slice(0, maxChars - 1)}…` : str));
  const anchorOf = (i) => (n > 1 && i === 0 ? 'start' : n > 1 && i === n - 1 ? 'end' : 'middle');
  const extent = (i) => {
    const w = axis[i].length * charW, x = X(i), a = anchorOf(i);
    return a === 'start' ? [x, x + w] : a === 'end' ? [x - w, x] : [x - w / 2, x + w / 2];
  };
  const gap = o.compact ? 8 : 14;
  const fits = (list) => list.every((i, k) => k === 0 || extent(list[k - 1])[1] + gap <= extent(i)[0]);
  let shown = [0];
  for (let step = 1; step <= n; step++) {
    const list = [];
    for (let i = 0; i < n; i += step) list.push(i);
    if (fits(list)) { shown = list; break; }
  }
  if (n > 1 && shown[shown.length - 1] !== n - 1) {
    if (fits([...shown, n - 1])) shown.push(n - 1);
    else if (shown.length > 1 && fits([...shown.slice(0, -1), n - 1])) shown = [...shown.slice(0, -1), n - 1];
  }
  shown.forEach((i) => text(X(i), H - bottom + (o.compact ? 10 : 15), axis[i], { 'text-anchor': anchorOf(i), 'fill-opacity': 0.62 }));
  const cross = s(doc, 'line', { x1: 0, x2: 0, y1: top, y2: top + ph, stroke: c.axis, 'stroke-width': 1, visibility: 'hidden', 'shape-rendering': 'crispEdges' });
  svg.appendChild(cross);
  const ring = o.surface || c.surface;
  const showDots = !o.compact && n <= 40;
  series.forEach((x) => {
    const color = colors[x.slot % colors.length];
    const segs = [];
    let cur = [];
    x.values.forEach((v, i) => { if (v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push([X(i), Y(v)]); });
    if (cur.length) segs.push(cur);
    const baseY = Y(lo <= 0 && hi >= 0 ? 0 : lo);
    for (const seg of segs) {
      if (seg.length < 2) continue;
      const path = seg.map(([px, py], k) => `${k ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
      if (single) svg.appendChild(s(doc, 'path', { d: `${path} L${seg[seg.length - 1][0].toFixed(1)} ${baseY} L${seg[0][0].toFixed(1)} ${baseY} Z`, fill: color, 'fill-opacity': 0.1, stroke: 'none' }));
      svg.appendChild(s(doc, 'path', { d: path, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    }
    const end = lastIdx(x);
    x.values.forEach((v, i) => {
      if (v == null || (!showDots && i !== end)) return;
      svg.appendChild(s(doc, 'circle', { cx: X(i), cy: Y(v), r: 4, fill: color, stroke: ring, 'stroke-width': 2 }));
    });
  });
  if (endText) {
    const i = lastIdx(series[0]);
    text(X(i) + 9, Y(series[0].values[i]), endText, { 'font-weight': 600 }).style.fontVariantNumeric = 'tabular-nums';
  }
  const focusDots = series.map((x) => {
    const dot = s(doc, 'circle', { cx: 0, cy: 0, r: 5, fill: colors[x.slot % colors.length], stroke: ring, 'stroke-width': 2, visibility: 'hidden' });
    svg.appendChild(dot);
    return dot;
  });
  root.appendChild(svg);
  const tip = makeTip(root, o.mode);
  let at = -1;
  const showAt = (i) => {
    at = i;
    const x = X(i);
    cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
    let yMin = top + ph;
    series.forEach((ser, k) => {
      const v = ser.values[i];
      if (v == null) { focusDots[k].setAttribute('visibility', 'hidden'); return; }
      focusDots[k].setAttribute('cx', x); focusDots[k].setAttribute('cy', Y(v)); focusDots[k].setAttribute('visibility', 'visible');
      yMin = Math.min(yMin, Y(v));
    });
    const r = root.getBoundingClientRect(), b = svg.getBoundingClientRect();
    const sx = b.width / W || 1;
    tip.show(d.labels[i], series.map((ser) => ({ color: colors[ser.slot % colors.length], value: fmtNum(ser.values[i]), name: single ? '' : ser.name })), b.left - r.left + x * sx, b.top - r.top + yMin * sx);
  };
  const hideAt = () => { cross.setAttribute('visibility', 'hidden'); focusDots.forEach((dot) => dot.setAttribute('visibility', 'hidden')); tip.hide(); };
  svg.addEventListener('pointermove', (e) => {
    const b = svg.getBoundingClientRect();
    const x = (e.clientX - b.left) * (W / (b.width || W));
    const i = n === 1 ? 0 : Math.round(((x - left) / pw) * (n - 1));
    showAt(Math.max(0, Math.min(n - 1, i)));
  });
  svg.addEventListener('pointerleave', hideAt);
  if (!o.compact) {
    svg.setAttribute('tabindex', '0');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `Line chart of ${series.map((x) => x.name).join(' and ')} by ${d.labelName}, ${n} points. Use the arrow keys to read the values.`);
    svg.addEventListener('focus', () => showAt(at < 0 ? n - 1 : at));
    svg.addEventListener('blur', hideAt);
    svg.addEventListener('keydown', (e) => {
      const next = e.key === 'ArrowRight' ? at + 1 : e.key === 'ArrowLeft' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
      if (next == null) return;
      e.preventDefault();
      showAt(Math.max(0, Math.min(n - 1, next)));
    });
  }
};

// Share: one bar split into parts with 2px gaps; a part's share is printed on it when
// it fits, otherwise next to its name in the legend.
const drawShare = (root, d, o) => {
  const doc = root.ownerDocument, colors = SERIES[o.mode];
  const values = d.series[0].values;
  let parts = d.labels.map((label, i) => ({ label, value: values[i] })).filter((p) => p.value != null && p.value > 0);
  const skipped = d.labels.length - parts.length;
  if (!parts.length) { note(root, 'Share needs values above zero.', o); return; }
  let otherCount = 0;
  if (parts.length > 6) {
    const keep = new Set([...parts].sort((a, b) => b.value - a.value).slice(0, 5));
    const rest = parts.filter((p) => !keep.has(p));
    otherCount = rest.length;
    parts = [...parts.filter((p) => keep.has(p)), { label: 'Other', value: rest.reduce((a, p) => a + p.value, 0), other: true }];
  }
  parts.forEach((p, i) => { p.color = p.other ? OTHER_COLOR[o.mode] : colors[i % colors.length]; });
  const total = parts.reduce((a, p) => a + p.value, 0);
  const W = Math.max(120, Math.round(o.width || root.clientWidth || 240));
  const barH = o.compact ? 20 : 28;
  const fsz = o.compact ? 10 : 12;
  if (!o.compact) {
    const cap = h(doc, 'div', 'display:flex;align-items:baseline;gap:8px;margin-bottom:10px;font-size:12px;');
    cap.append(h(doc, 'span', 'opacity:0.62;', 'Total'), h(doc, 'strong', 'font-size:15px;font-weight:600;', fmtNum(total)));
    root.appendChild(cap);
  }
  const tip = makeTip(root, o.mode);
  const room = W - 2 * (parts.length - 1);
  const printed = parts.map((p) => (room * p.value) / total >= pctText((p.value / total) * 100).length * (fsz * 0.62) + 14);
  const bar = h(doc, 'div', `display:flex;gap:2px;height:${barH}px;width:100%;`);
  bar.className = 'sc-share';
  parts.forEach((p, i) => {
    const pct = (p.value / total) * 100;
    const block = h(doc, 'div', `flex:${p.value} 1 0;min-width:2px;border-radius:4px;background:${p.color};color:${inkOn(p.color)};font-size:${fsz}px;font-weight:600;display:flex;align-items:center;padding-left:${printed[i] ? 7 : 0}px;white-space:nowrap;font-variant-numeric:tabular-nums;outline:none;`);
    block.className = 'sc-part';
    if (printed[i]) block.textContent = pctText(pct);
    const tipName = p.other ? `${pctText(pct)} · ${otherCount} more` : pctText(pct);
    const show = (x, y) => { block.style.filter = 'brightness(1.08)'; tip.show(p.label, [{ color: p.color, value: fmtNum(p.value), name: tipName }], x, y); };
    const hide = () => { block.style.filter = ''; tip.hide(); };
    block.addEventListener('pointermove', (e) => show(...pointIn(root, e)));
    block.addEventListener('pointerleave', hide);
    if (!o.compact) {
      block.tabIndex = 0;
      block.setAttribute('aria-label', `${p.label}: ${fmtNum(p.value)}, ${pctText(pct)}`);
      block.addEventListener('focus', () => show(...centerIn(root, block)));
      block.addEventListener('blur', hide);
    }
    bar.appendChild(block);
  });
  root.appendChild(bar);
  const legend = h(doc, 'div', o.compact
    ? 'display:flex;flex-direction:column;gap:3px;margin-top:8px;font-size:10px;'
    : 'display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:12px;font-size:12px;');
  legend.className = 'sc-legend';
  parts.forEach((p, i) => {
    const row = h(doc, 'div', 'display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;');
    row.appendChild(h(doc, 'span', `width:${o.compact ? 8 : 10}px;height:${o.compact ? 8 : 10}px;border-radius:2px;background:${p.color};flex-shrink:0;`));
    row.appendChild(h(doc, 'span', `opacity:0.86;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${o.compact ? 'max-width:150px;' : ''}`, p.label));
    if (!printed[i]) row.appendChild(h(doc, 'span', 'opacity:0.55;font-variant-numeric:tabular-nums;margin-left:auto;padding-left:4px;', pctText((p.value / total) * 100)));
    legend.appendChild(row);
  });
  root.appendChild(legend);
  if (skipped > 0 && !o.compact) note(root, `${skipped} ${skipped === 1 ? 'row has' : 'rows have'} no value above zero and ${skipped === 1 ? "isn't" : "aren't"} shown.`, o);
};

// Number: one figure, in the same sans as everything else.
const drawNumber = (root, d, o) => {
  const doc = root.ownerDocument;
  const v = d.number;
  const box = h(doc, 'div', o.compact ? 'padding:2px 0;' : 'display:flex;flex-direction:column;justify-content:center;min-height:180px;padding:8px 4px;');
  box.className = 'sc-number';
  const big = h(doc, 'div', `font-size:${o.compact ? 34 : 64}px;font-weight:600;line-height:1.05;letter-spacing:-0.02em;`, v != null && Math.abs(v) >= 1e6 ? fmtCompact(v) : fmtNum(v));
  big.title = fmtNum(v);
  box.append(big, h(doc, 'div', `font-size:${o.compact ? 11 : 13}px;opacity:0.62;margin-top:${o.compact ? 4 : 10}px;`, d.numberLabel));
  root.appendChild(box);
};

const drawChart = (root, spec) => {
  const doc = root.ownerDocument;
  root.textContent = '';
  root.style.position = 'relative';
  root.setAttribute('data-type', spec.type);
  const d = spec.data;
  if (!d || (spec.type !== 'number' && (!d.labels.length || !d.series.length))) {
    root.appendChild(h(doc, 'div', 'font-size:12px;opacity:0.62;padding:6px 0;', 'No data'));
    return;
  }
  ({ bar: drawBars, line: drawLine, share: drawShare, number: drawNumber }[spec.type] || drawBars)(root, d, spec);
};

// ── Desktop widget ───────────────────────────────────────────────────────────
const desktopMode = () => (platform.host.getAppearance && platform.host.getAppearance() === 'light' ? 'light' : 'dark');
const renderSqliteChartWidget = (container, config, api) => {
  const cfg = config && typeof config === 'object' ? config : {};
  const doc = container.ownerDocument;
  const type = normType(cfg.chartType);
  const head = h(doc, 'div', 'font-size:0.7rem;opacity:0.8;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;display:flex;align-items:center;gap:6px;max-width:260px;');
  head.appendChild(h(doc, 'span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', String(cfg.title || 'SQLite Chart')));
  const every = Number(cfg.autoRefresh) > 0 ? Math.max(5, Number(cfg.autoRefresh)) : 0;
  if (every) head.appendChild(h(doc, 'span', 'opacity:0.55;letter-spacing:0;text-transform:none;flex-shrink:0;', `↻ ${refreshText(every)}`));
  const area = h(doc, 'div', `position:relative;width:${type === 'number' ? 'auto' : '240px'};max-width:100%;`);
  container.append(head, area);
  let last = null;
  const draw = () => {
    if (!last) return;
    if (last.error) { area.textContent = ''; area.appendChild(h(doc, 'div', 'font-size:11px;opacity:0.62;max-width:240px;', last.error)); return; }
    drawChart(area, { type, data: last.data, mode: desktopMode(), compact: true, width: area.clientWidth || 240 });
  };
  const runQuery = () => {
    let bytes;
    try { bytes = fs.readFileSync(String(cfg.dbPath || '')); } catch (_) { last = { error: `Can't read ${baseName(cfg.dbPath) || 'the database'}.` }; draw(); return; }
    loadSqlJs().then((SQL) => {
      let db = null;
      try {
        db = new SQL.Database(new Uint8Array(bytes));
        const res = db.exec(String(cfg.query || ''));
        const result = res.length ? res[res.length - 1] : null;
        last = result ? { data: prepare(result, cfg) } : { error: 'The query returned no rows.' };
      } catch (e) {
        last = { error: `The query didn't run: ${String((e && e.message) || e)}` };
      } finally { try { db && db.close(); } catch (_) { /* closed */ } }
      draw();
    }).catch(() => { last = { error: "The SQL engine didn't load." }; draw(); });
  };
  runQuery();
  const timer = every ? setInterval(runQuery, every * 1000) : null;
  const sub = platform.host.appearance$ && platform.host.appearance$.subscribe(() => draw());
  api.onDestroy(() => { if (timer) clearInterval(timer); if (sub) sub.unsubscribe(); });
};

platform.host.registerWidgetType('sqlite-chart', renderSqliteChartWidget);

// ── React pieces ─────────────────────────────────────────────────────────────
const Icon = ({ name, className = '' }) => <span className={`ms ${className}`} aria-hidden="true">{name}</span>;
const IconBtn = ({ icon, label, onClick, disabled, testId, active }) => (
  <button type="button" className={`sc-icon-btn${active ? ' on' : ''}`} title={label} aria-label={label} onClick={onClick} disabled={disabled} data-testid={testId}>
    <Icon name={icon} />
  </button>
);
const useAppearance = () => {
  const [mode, setMode] = useState(desktopMode);
  useEffect(() => {
    const sub = platform.host.appearance$ && platform.host.appearance$.subscribe((a) => setMode(a === 'light' ? 'light' : 'dark'));
    return () => sub && sub.unsubscribe();
  }, []);
  return mode;
};

const ChartCanvas = ({ data, type, mode, compact, fill, testId }) => {
  const ref = useRef(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const RO = node.ownerDocument.defaultView.ResizeObserver;
    const measure = () => setSize((prev) => {
      const w = Math.round(node.clientWidth), hh = Math.round(node.clientHeight);
      return prev.w === w && (!fill || prev.h === hh) ? prev : { w, h: hh };
    });
    const ro = new RO(measure);
    ro.observe(node);
    measure();
    return () => ro.disconnect();
  }, [fill]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !size.w) return;
    drawChart(node, { type, data, mode, compact, width: size.w, height: size.h });
  }, [data, type, mode, compact, size]);
  return <div ref={ref} className={`sc-canvas${fill ? ' fill' : ''}${compact ? ' compact' : ''}`} data-testid={testId} />;
};

const Dialog = ({ title, onClose, children, actions, wide }) => {
  const ref = useRef(null);
  useEffect(() => {
    // The window's own document (`document` here is the desktop's).
    const doc = ref.current.ownerDocument;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div ref={ref} className="sc-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`sc-dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
        <div className="sc-dialog-actions">{actions}</div>
      </div>
    </div>
  );
};

// Browse the vfs for a database file.
const OpenDialog = ({ start, onDone, onCancel }) => {
  const [dir, setDir] = useState(() => (isDir(start) ? start : HOME));
  const listRef = useRef(null);
  useEffect(() => { listRef.current?.scrollTo?.(0, 0); listRef.current?.querySelector('button')?.focus(); }, [dir]);
  let entries = [], failed = false;
  try {
    entries = fs.readdirSync(dir).filter((n) => !n.startsWith('.')).map((n) => ({ name: n, path: joinPath(dir, n), dir: isDir(joinPath(dir, n)) }))
      .filter((e) => e.dir || DB_RE.test(e.name))
      .sort((a, b) => (a.dir === b.dir ? collator.compare(a.name, b.name) : a.dir ? -1 : 1)).slice(0, 500);
  } catch (_) { failed = true; }
  return (
    <Dialog title="Open a Database" wide onClose={onCancel} actions={[<button key="c" type="button" className="sc-btn" onClick={onCancel}>Cancel</button>]}>
      <div className="sc-picker-bar">
        <IconBtn icon="arrow_upward" label="Enclosing Folder" disabled={dir === '/'} onClick={() => setDir(dirName(dir))} />
        <IconBtn icon="home" label="Home" onClick={() => setDir(HOME)} />
        <div className="sc-picker-path" title={dir}>{tildify(dir)}</div>
      </div>
      <div className="sc-picker-list" ref={listRef} role="listbox" aria-label={`Contents of ${tildify(dir)}`}>
        {failed && <div className="sc-picker-empty">This folder can't be read.</div>}
        {!failed && !entries.length && <div className="sc-picker-empty">No folders or databases (.db, .sqlite) here</div>}
        {entries.map((it) => (
          <button key={it.path} type="button" role="option" aria-selected="false" className="sc-picker-item" data-path={it.path}
            onClick={() => (it.dir ? setDir(it.path) : onDone(it.path))}>
            <Icon name={it.dir ? 'folder' : 'database'} className={it.dir ? 'sc-folder-icon' : 'sc-file-icon'} />
            <span className="sc-picker-name">{it.name}</span>
            {it.dir && <Icon name="chevron_right" className="sc-picker-chev" />}
          </button>
        ))}
      </div>
    </Dialog>
  );
};

const Welcome = ({ engine, onOpen, onSample, onOpenPath, onRetry }) => {
  const [found] = useState(findDatabases);
  const recent = recentFiles().filter((r) => exists(r.path)).slice(0, 6);
  const others = found.filter((p) => !recent.some((r) => r.path === p)).slice(0, 8);
  const ready = engine.state === 'ready';
  const browserInstalled = !!platform.host.getCommand('ui.sqlite');
  const Row = ({ path, when }) => (
    <button type="button" className="sc-list-item" disabled={!ready} onClick={() => onOpenPath(path)} data-path={path}>
      <Icon name="database" className="sc-list-icon" />
      <span className="sc-list-text"><span className="sc-list-name">{baseName(path)}</span><span className="sc-list-path">{folderLabel(dirName(path))}</span></span>
      {when && <span className="sc-list-when">{when}</span>}
    </button>
  );
  return (
    <div className="sc-welcome">
      <div className="sc-hero">
        <div className="sc-hero-icon"><Icon name="bar_chart" /></div>
        <h1>SQLite Charts</h1>
        <p>Query a SQLite database, chart the result, and keep the charts you like on your desktop.</p>
        <div className="sc-hero-actions">
          <button type="button" className="sc-btn primary" onClick={onOpen} disabled={!ready} data-testid="sc-open"><Icon name="folder_open" />Open a Database…</button>
          <button type="button" className="sc-btn" onClick={onSample} disabled={!ready} data-testid="sc-sample"><Icon name="auto_awesome" />Try the Sample Database</button>
        </div>
        {engine.state === 'loading' && <div className="sc-engine"><span className="sc-spin" />Loading the SQL engine…</div>}
        {engine.state === 'error' && (
          <div className="sc-error" role="alert">
            <Icon name="error" />
            <div className="sc-error-body"><strong>The SQL engine didn't load</strong><div className="sc-error-msg">{engine.error}</div></div>
            <button type="button" className="sc-btn" onClick={onRetry}>Try Again</button>
          </div>
        )}
      </div>
      {recent.length > 0 && (
        <div className="sc-list">
          <h2 className="sc-h">Recent</h2>
          {recent.map((r) => <Row key={r.path} path={r.path} when={relTime(r.at)} />)}
        </div>
      )}
      {others.length > 0 && (
        <div className="sc-list">
          <h2 className="sc-h">On this computer</h2>
          {others.map((p) => <Row key={p} path={p} />)}
        </div>
      )}
      {!browserInstalled && (
        <p className="sc-foot-note">
          To edit tables row by row, get <button type="button" className="sc-link" onClick={() => platform.host.openWindow('ui.pkg-manager', 'sqlite-browser')}>SQLite Browser</button> in App Manager.
        </p>
      )}
    </div>
  );
};

const TableItem = ({ table, active, open, onShow, onToggle, onColumn }) => (
  <div className="sc-table">
    <div className={`sc-table-row${active ? ' on' : ''}`} data-table={table.name}>
      <button type="button" className="sc-chev" aria-label={`${open ? 'Hide' : 'Show'} the columns of ${table.name}`} aria-expanded={open} onClick={onToggle}>
        <Icon name={open ? 'expand_more' : 'chevron_right'} />
      </button>
      <button type="button" className="sc-table-name" onClick={onShow} title={`Show the rows of ${table.name}`}>
        <Icon name={table.kind === 'view' ? 'view_list' : 'table'} className="sc-table-icon" />
        <span className="sc-table-label">{table.name}</span>
        {table.rows != null && <span className="sc-table-count">{table.rows.toLocaleString()}</span>}
      </button>
    </div>
    {open && (
      <div className="sc-cols">
        {table.columns.map((c) => (
          <button key={c.name} type="button" className="sc-col" onClick={() => onColumn(c.name)} title={`Insert ${c.name} into the query`}>
            <Icon name={c.pk ? 'key' : 'remove'} className={c.pk ? 'sc-col-key' : 'sc-col-dot'} />
            <span className="sc-col-name">{c.name}</span>
            <span className="sc-col-type">{c.type.toLowerCase()}</span>
          </button>
        ))}
        {!table.columns.length && <div className="sc-col sc-col-empty">No columns</div>}
      </div>
    )}
  </div>
);

const ResultTable = ({ result }) => {
  const numeric = useMemo(() => result.columns.map((_, i) => isNumericColumn(result.values, i)), [result]);
  const rows = result.values.slice(0, MAX_TABLE_ROWS);
  return (
    <div className="sc-grid-wrap" data-testid="sc-table">
      <table className="sc-grid">
        <thead>
          <tr>
            <th className="sc-rn" aria-label="Row" />
            {result.columns.map((c, i) => <th key={i} className={numeric[i] ? 'num' : ''} title={c}>{c}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              <td className="sc-rn">{ri + 1}</td>
              {r.map((v, ci) => {
                if (v == null) return <td key={ci} className="null">NULL</td>;
                const t = cellText(v);
                return <td key={ci} className={numeric[ci] ? 'num' : ''} title={t.length > 40 ? t.slice(0, 2000) : undefined}>{t}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {result.values.length > MAX_TABLE_ROWS && <div className="sc-more">The first {MAX_TABLE_ROWS.toLocaleString()} of {result.values.length.toLocaleString()} rows are shown. Add a LIMIT or a WHERE to see others.</div>}
    </div>
  );
};

const Field = ({ label, children, htmlFor }) => (
  <div className="sc-field">
    {label && (htmlFor ? <label className="sc-label" htmlFor={htmlFor}>{label}</label> : <div className="sc-label">{label}</div>)}
    {children}
  </div>
);

const ChartView = ({ result, cfg, setCfg, mode, widget, setWidget, onAdd, dirty }) => {
  const { columns, values } = result;
  const numeric = useMemo(() => columns.map((_, i) => isNumericColumn(values, i)), [result]);
  const numCols = numeric.map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
  const data = useMemo(() => (cfg && cfg.valueCols.length ? prepare(result, cfg) : null), [result, cfg]);
  if (!numCols.length || !cfg || !cfg.valueCols.length) {
    return (
      <div className="sc-empty" data-testid="sc-no-chart">
        <Icon name="query_stats" />
        <h3>Nothing to chart yet</h3>
        <p>A chart needs a column of numbers. COUNT(*), SUM(…) or AVG(…) with a GROUP BY make one.</p>
      </div>
    );
  }
  const type = normType(cfg.chartType);
  const multi = type === 'bar' || type === 'line';
  const set = (patch) => setCfg({ ...cfg, ...patch });
  const setType = (t) => {
    const patch = { chartType: t };
    if (t === 'share' || t === 'number') patch.valueCols = cfg.valueCols.slice(0, 1);
    if (t === 'number' && cfg.combine === 'none' && values.length > 1) patch.combine = 'sum';
    set(patch);
  };
  const toggleValue = (c) => {
    const on = cfg.valueCols.includes(c);
    if (on && cfg.valueCols.length === 1) return;
    set({ valueCols: on ? cfg.valueCols.filter((x) => x !== c) : [...cfg.valueCols, c].sort((a, b) => a - b).slice(0, 4) });
  };
  const title = autoTitle(columns, cfg);
  const sub = [];
  if (type === 'number') sub.push(`From ${values.length.toLocaleString()} ${values.length === 1 ? 'row' : 'rows'}`);
  else {
    if (cfg.combine !== 'none' && data) sub.push(`Rows with the same ${data.labelName}: ${COMBINE_SUB[cfg.combine]}`);
    if (data && data.labels.length < data.total) sub.push(`${data.labels.length} of ${data.total} shown`);
    if (type === 'share') sub.push('Share of the total');
  }
  const colors = SERIES[mode];
  const slotOf = (c) => (cfg.valueCols.length === 1 ? 0 : numCols.indexOf(c));
  return (
    <div className="sc-chart-view">
      <div className="sc-card" data-testid="sc-chart-card">
        <div className="sc-card-head">
          <div className="sc-card-heading">
            <div className="sc-card-title" data-testid="sc-chart-title">{title}</div>
            {sub.length > 0 && <div className="sc-card-sub">{sub.join(' · ')}</div>}
          </div>
          <button type="button" className="sc-btn" onClick={onAdd} title="Keep this chart on the desktop, with the title and refresh set under On the desktop" data-testid="sc-add-widget"><Icon name="add_to_queue" />Add to Desktop</button>
        </div>
        <ChartCanvas data={data} type={type} mode={mode} fill={type === 'line'} testId="sc-chart" />
      </div>
      <aside className="sc-panel" aria-label="Chart settings">
        <Field label="Chart">
          <div className="sc-types" role="radiogroup" aria-label="Chart type">
            {TYPES.map((t) => (
              <button key={t.id} type="button" role="radio" aria-checked={type === t.id} className={`sc-type${type === t.id ? ' on' : ''}`}
                onClick={() => setType(t.id)} data-testid={`sc-type-${t.id}`}>
                <Icon name={t.icon} /><span>{t.label}</span>
              </button>
            ))}
          </div>
          <div className="sc-hint">{TYPES.find((t) => t.id === type).hint}</div>
        </Field>
        {type !== 'number' && (
          <Field label="Labels" htmlFor="sc-label-col">
            <select id="sc-label-col" className="sc-input" value={cfg.labelCol} onChange={(e) => set({ labelCol: Number(e.target.value) })} data-testid="sc-label-col">
              {columns.map((c, i) => <option key={i} value={i}>{c}</option>)}
            </select>
          </Field>
        )}
        {multi ? (
          <Field label="Values">
            <div className="sc-checks">
              {numCols.map((c) => {
                const on = cfg.valueCols.includes(c);
                return (
                  <label key={c} className={`sc-check${!on && cfg.valueCols.length >= 4 ? ' off' : ''}`}>
                    <input type="checkbox" checked={on} disabled={(!on && cfg.valueCols.length >= 4) || (on && cfg.valueCols.length === 1)} onChange={() => toggleValue(c)} data-testid={`sc-value-${c}`} />
                    <span className="sc-check-key" style={{ background: on ? colors[slotOf(c) % colors.length] : 'transparent' }} />
                    <span className="sc-check-name">{columns[c]}</span>
                  </label>
                );
              })}
            </div>
            {numCols.length > 1 && <div className="sc-hint">Up to 4. Columns share one axis, so pick ones on a similar scale.</div>}
          </Field>
        ) : (
          <Field label="Value" htmlFor="sc-value-col">
            <select id="sc-value-col" className="sc-input" value={cfg.valueCols[0]} onChange={(e) => set({ valueCols: [Number(e.target.value)] })} data-testid="sc-value-col">
              {numCols.map((c) => <option key={c} value={c}>{columns[c]}</option>)}
            </select>
          </Field>
        )}
        <Field label={type === 'number' ? 'From all rows' : 'Rows with the same label'} htmlFor="sc-combine">
          <select id="sc-combine" className="sc-input" value={cfg.combine} onChange={(e) => set({ combine: e.target.value })} data-testid="sc-combine">
            {Object.entries(type === 'number' ? COMBINE_NUMBER : COMBINE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
        {type !== 'number' && (
          <div className="sc-field-row">
            <Field label="Order" htmlFor="sc-sort">
              <select id="sc-sort" className="sc-input" value={cfg.sort} onChange={(e) => set({ sort: e.target.value })} data-testid="sc-sort">
                {Object.entries(SORTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
            <Field label="Show" htmlFor="sc-limit">
              <select id="sc-limit" className="sc-input" value={cfg.limit} onChange={(e) => set({ limit: Number(e.target.value) })} data-testid="sc-limit">
                {LIMITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
          </div>
        )}
        <div className="sc-divider" />
        <div className="sc-label">On the desktop</div>
        <div className="sc-widget-preview" aria-label="Widget preview">
          <div className="sc-widget-head">
            <span className="sc-widget-title">{(widget.title || title).trim() || 'SQLite Chart'}</span>
            {widget.autoRefresh > 0 && <span className="sc-widget-every">↻ {refreshText(widget.autoRefresh)}</span>}
          </div>
          <ChartCanvas data={data} type={type} mode={mode} compact testId="sc-preview" />
        </div>
        <Field label="Title" htmlFor="sc-widget-title">
          <input id="sc-widget-title" className="sc-input" value={widget.title} placeholder={title} maxLength={80} onChange={(e) => setWidget({ ...widget, title: e.target.value })} data-testid="sc-widget-title" />
        </Field>
        <Field label="Refresh" htmlFor="sc-refresh">
          <select id="sc-refresh" className="sc-input" value={widget.autoRefresh} onChange={(e) => setWidget({ ...widget, autoRefresh: Number(e.target.value) })} data-testid="sc-refresh">
            {REFRESH.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        {dirty && <div className="sc-hint warn"><Icon name="info" />The widget reads the saved file. Save first to include your changes.</div>}
      </aside>
    </div>
  );
};

// ── App ──────────────────────────────────────────────────────────────────────
const App = ({ props, initialPath }) => {
  const mode = useAppearance();
  const [engine, setEngine] = useState({ state: 'loading', error: '' });
  const sqlRef = useRef(null);
  const dbRef = useRef(null);
  const [dbPath, setDbPath] = useState(null);
  const [schema, setSchema] = useState([]);
  const [expanded, setExpanded] = useState(() => new Set());
  const [activeTable, setActiveTable] = useState('');
  const [query, setQuery] = useState('');
  const [lastRun, setLastRun] = useState('');
  const [result, setResult] = useState(null);
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [view, setView] = useState('table');
  const [cfg, setCfg] = useState(null);
  const [widget, setWidget] = useState({ title: '', autoRefresh: 0 });
  const [dirty, setDirty] = useState(false);
  const [history, setHistory] = useState([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [toast, setToast] = useState(null);
  const editorRef = useRef(null);
  const toastTimer = useRef(null);
  const pendingRef = useRef(null);
  const saveTimer = useRef(null);
  const flushState = () => {
    clearTimeout(saveTimer.current);
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return;
    updateState((st) => {
      const dbs = st.dbs && typeof st.dbs === 'object' && !Array.isArray(st.dbs) ? st.dbs : {};
      dbs[pending.path] = pending.entry;
      const keep = new Set(recentFiles().map((r) => r.path).concat(pending.path));
      for (const k of Object.keys(dbs)) if (!keep.has(k)) delete dbs[k];
      st.dbs = dbs;
    });
  };

  const flash = useCallback((text, bad = false) => {
    clearTimeout(toastTimer.current);
    setToast({ text, bad, id: Date.now() });
    toastTimer.current = setTimeout(() => setToast(null), 2800);
  }, []);

  const startEngine = useCallback(() => {
    setEngine({ state: 'loading', error: '' });
    loadSqlJs().then((SQL) => { sqlRef.current = SQL; setEngine({ state: 'ready', error: '' }); })
      .catch((err) => setEngine({ state: 'error', error: String((err && err.message) || err) }));
  }, []);
  useEffect(() => {
    startEngine();
    return () => { try { dbRef.current && dbRef.current.close(); } catch (_) { /* closed */ } clearTimeout(toastTimer.current); };
  }, []);

  const readSchema = (db) => {
    const out = [];
    try {
      const res = db.exec("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
      for (const [name, kind] of (res[0] ? res[0].values : [])) {
        const q = quoteIdent(name);
        let rows = null;
        if (kind === 'table') { try { rows = Number(db.exec(`SELECT COUNT(*) FROM ${q}`)[0].values[0][0]); } catch (_) { /* unreadable */ } }
        let columns = [];
        try { columns = ((db.exec(`PRAGMA table_info(${q})`)[0] || {}).values || []).map((r) => ({ name: String(r[1]), type: String(r[2] || ''), pk: !!r[5] })); } catch (_) { /* unreadable */ }
        out.push({ name: String(name), kind, rows, columns });
      }
    } catch (_) { /* not a database */ }
    return out;
  };

  const runSql = (sql, restore) => {
    const db = dbRef.current;
    const text = String(sql || '').trim();
    if (!db || !text) return;
    const t0 = performance.now();
    const before = totalChanges(db);
    let res;
    try { res = db.exec(text); } catch (e) {
      setError(String((e && e.message) || e));
      setInfo(null);
      return;
    }
    const ms = performance.now() - t0;
    const changed = totalChanges(db) - before;
    const write = !isReadOnly(text);
    if (changed > 0 || write) { setDirty(true); setSchema(readSchema(db)); }
    const last = res.length ? res[res.length - 1] : null;
    setError('');
    setResult(last);
    setLastRun(text);
    setInfo({ rows: last ? last.values.length : 0, cols: last ? last.columns.length : 0, ms, changed, empty: !last });
    if (last) {
      setCfg((prev) => {
        if (restore && restore.chart && sameColumns(restore.columns, last.columns)) return sanitizeCfg(restore.chart, last);
        if (prev && sameColumns(prev.columns, last.columns)) return prev;
        return autoConfig(last);
      });
    }
    setHistory((list) => [text, ...list.filter((x) => x !== text)].slice(0, 20));
    setHistoryOpen(false);
  };

  const openDb = (path) => {
    const SQL = sqlRef.current;
    if (!SQL) return false;
    let bytes;
    try { bytes = fs.readFileSync(path); } catch (_) { flash(`Can't read ${baseName(path)}.`, true); return false; }
    let next = null;
    try {
      next = new SQL.Database(new Uint8Array(bytes));
      next.exec('SELECT count(*) FROM sqlite_master');
    } catch (_) {
      try { next && next.close(); } catch (__) { /* closed */ }
      flash(`${baseName(path)} isn't a SQLite database.`, true);
      return false;
    }
    try { dbRef.current && dbRef.current.close(); } catch (_) { /* closed */ }
    dbRef.current = next;
    flushState();
    const saved = dbState(path);
    setDbPath(path);
    setDirty(false);
    setError('');
    setResult(null);
    setInfo(null);
    setCfg(null);
    setLastRun('');
    setActiveTable('');
    setHistoryOpen(false);
    setExpanded(new Set());
    setSchema(readSchema(next));
    setHistory(saved.history || []);
    setView(saved.view || 'table');
    setWidget({ title: '', autoRefresh: saved.widget && REFRESH.some(([v]) => v === Number(saved.widget.autoRefresh)) ? Number(saved.widget.autoRefresh) : 0 });
    setQuery(saved.query || '');
    updateState((st) => {
      const list = Array.isArray(st.recent) ? st.recent : [];
      st.recent = [{ path, at: Date.now() }, ...list.filter((r) => r && r.path !== path)].slice(0, 10);
    });
    if (props && props.setTitle) props.setTitle(`${baseName(path)} — SQLite Charts`);
    // Run the last query again, unless it changes something.
    if (saved.query && isReadOnly(saved.query)) runSql(saved.query, saved);
    return true;
  };

  const openSample = () => {
    const SQL = sqlRef.current;
    if (!SQL) return;
    let fresh = !exists(SAMPLE_PATH);
    if (!fresh) {
      // 1.x made a sample with random numbers under the same name; replace that one.
      try {
        const old = new SQL.Database(new Uint8Array(fs.readFileSync(SAMPLE_PATH)));
        fresh = !isSampleSchema(readSchema(old));
        old.close();
      } catch (_) { fresh = true; }
    }
    if (fresh) {
      try { fs.writeFileSync(SAMPLE_PATH, Buffer.from(buildSample(SQL))); } catch (e) { flash(`Couldn't create the sample: ${String((e && e.message) || e)}`, true); return; }
    }
    if (openDb(SAMPLE_PATH) && fresh) flash(`Created ${tildify(SAMPLE_PATH)}`);
  };

  useEffect(() => {
    if (engine.state === 'ready' && initialPath && !dbPath) openDb(initialPath);
  }, [engine.state]);

  // Remember this database's query, view and chart: shortly after a change, and at once
  // when another database opens or the window closes.
  useEffect(() => {
    if (!dbPath) return;
    const chart = cfg ? { chartType: cfg.chartType, labelCol: cfg.labelCol, valueCols: cfg.valueCols, combine: cfg.combine, sort: cfg.sort, limit: cfg.limit } : null;
    pendingRef.current = { path: dbPath, entry: { query: lastRun || query, view, chart, columns: cfg ? cfg.columns : null, widget: { autoRefresh: widget.autoRefresh }, history } };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushState, 400);
  }, [dbPath, lastRun, view, cfg, widget.autoRefresh, history]);
  useEffect(() => () => flushState(), []);

  const run = () => {
    const ta = editorRef.current;
    const selected = ta && ta.selectionStart !== ta.selectionEnd ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : '';
    runSql(selected.trim() ? selected : query);
  };
  const showTable = (t) => {
    const q = `SELECT * FROM ${plainIdent(t.name)} LIMIT 500`;
    setQuery(q);
    setActiveTable(t.name);
    runSql(q);
  };
  const tryQuery = (q) => { setQuery(q.sql); setActiveTable(''); runSql(q.sql); };
  const insertText = (text) => {
    const ta = editorRef.current;
    if (!ta) { setQuery((q) => q + text); return; }
    const a = ta.selectionStart, b = ta.selectionEnd;
    const next = ta.value.slice(0, a) + text + ta.value.slice(b);
    setQuery(next);
    requestAnimationFrame(() => { ta.focus(); ta.setSelectionRange(a + text.length, a + text.length); });
  };
  const save = () => {
    const db = dbRef.current;
    if (!db || !dbPath) return;
    try {
      fs.writeFileSync(dbPath, Buffer.from(db.export()));
      setDirty(false);
      setSchema(readSchema(db));
      flash(`Saved ${baseName(dbPath)}`);
    } catch (e) { flash(`Couldn't save: ${String((e && e.message) || e)}`, true); }
  };
  // Reload the file; the query stays, and runs again if it only reads.
  const revert = () => {
    const SQL = sqlRef.current;
    if (!SQL || !dbPath) return;
    let next;
    try { next = new SQL.Database(new Uint8Array(fs.readFileSync(dbPath))); } catch (e) { flash(`Couldn't read ${baseName(dbPath)}: ${String((e && e.message) || e)}`, true); return; }
    try { dbRef.current && dbRef.current.close(); } catch (_) { /* closed */ }
    dbRef.current = next;
    setDirty(false);
    setSchema(readSchema(next));
    setResult(null);
    setInfo(null);
    setError('');
    if (lastRun && isReadOnly(lastRun)) runSql(lastRun);
    flash('Changes thrown away');
  };
  const closeDb = () => {
    flushState();
    try { dbRef.current && dbRef.current.close(); } catch (_) { /* closed */ }
    dbRef.current = null;
    setDbPath(null);
    setResult(null);
    setInfo(null);
    setError('');
    setCfg(null);
    setDirty(false);
    if (props && props.setTitle) props.setTitle('SQLite Charts');
  };
  const addWidget = () => {
    if (!cfg || !result || !dbPath || !lastRun) return;
    const title = (widget.title.trim() || autoTitle(result.columns, cfg)).slice(0, 80);
    const config = {
      dbPath, query: lastRun, title,
      chartType: normType(cfg.chartType), labelCol: cfg.labelCol, valueCol: cfg.valueCols[0], valueCols: cfg.valueCols,
      combine: cfg.combine, sort: cfg.sort, limit: cfg.limit, autoRefresh: widget.autoRefresh,
    };
    try {
      platform.host.callCommand('add-persistent-widget', 'sqlite-chart', config, { title });
      flash(dirty ? `Added "${title}". It shows the saved file until you Save.` : `Added "${title}" to the desktop`);
      setWidget((w) => ({ ...w, title: '' }));
    } catch (e) { flash(`Couldn't add the widget: ${String((e && e.message) || e)}`, true); }
  };

  const onKeyDown = (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'o' && engine.state === 'ready') { e.preventDefault(); setDialog('open'); }
    else if (k === 's' && dirty) { e.preventDefault(); save(); }
  };

  const browserInstalled = !!platform.host.getCommand('ui.sqlite');
  const tables = schema.filter((t) => t.kind === 'table');
  const views = schema.filter((t) => t.kind === 'view');
  const sample = isSampleSchema(schema);

  return (
    <div className="sc" onKeyDown={onKeyDown}>
      {!dbPath ? (
        <Welcome engine={engine} onOpen={() => setDialog('open')} onSample={openSample} onOpenPath={openDb} onRetry={startEngine} />
      ) : (
        <>
          <header className="sc-toolbar">
            <div className="sc-db">
              <div className="sc-db-icon"><Icon name="database" /></div>
              <div className="sc-db-text">
                <div className="sc-db-name" data-testid="sc-db-name">
                  {baseName(dbPath)}
                  {dirty && <span className="sc-edited" data-testid="sc-edited">Edited</span>}
                </div>
                <div className="sc-db-path" title={dbPath}>{folderLabel(dirName(dbPath))}</div>
              </div>
            </div>
            <div className="sc-spacer" />
            {dirty && (
              <>
                <button type="button" className="sc-btn" onClick={revert} data-testid="sc-revert">Revert</button>
                <button type="button" className="sc-btn primary" onClick={save} data-testid="sc-save"><Icon name="save" />Save</button>
              </>
            )}
            {browserInstalled && <IconBtn icon="open_in_new" label="Open in SQLite Browser" onClick={() => platform.host.openWindow('ui.sqlite', dbPath)} />}
            <IconBtn icon="folder_open" label={`Open a Database… (${MOD}O)`} onClick={() => setDialog('open')} testId="sc-open-other" />
            <IconBtn icon="grid_view" label="All Databases" onClick={closeDb} testId="sc-close-db" />
          </header>
          <div className="sc-main">
            <aside className="sc-side" aria-label="Tables">
              <div className="sc-h">Tables</div>
              {tables.map((t) => (
                <TableItem key={t.name} table={t} active={activeTable === t.name} open={expanded.has(t.name)}
                  onShow={() => showTable(t)} onColumn={(c) => insertText(plainIdent(c))}
                  onToggle={() => setExpanded((prev) => { const next = new Set(prev); if (next.has(t.name)) next.delete(t.name); else next.add(t.name); return next; })} />
              ))}
              {!tables.length && <div className="sc-side-empty">No tables yet. A CREATE TABLE in the query makes one.</div>}
              {views.length > 0 && <div className="sc-h">Views</div>}
              {views.map((t) => (
                <TableItem key={t.name} table={t} active={activeTable === t.name} open={expanded.has(t.name)}
                  onShow={() => showTable(t)} onColumn={(c) => insertText(plainIdent(c))}
                  onToggle={() => setExpanded((prev) => { const next = new Set(prev); if (next.has(t.name)) next.delete(t.name); else next.add(t.name); return next; })} />
              ))}
            </aside>
            <section className="sc-work">
              <div className="sc-editor-box">
                <textarea ref={editorRef} className="sc-sql" value={query} spellCheck={false} autoComplete="off" aria-label="SQL query" data-testid="sc-sql"
                  placeholder={tables[0] ? `SELECT * FROM ${plainIdent(tables[0].name)}` : 'SELECT …'}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); run(); } }} />
                <div className="sc-editor-foot">
                  <span className="sc-hint">{MOD}{IS_MAC ? '' : ' '}Return runs the query, or the part you selected</span>
                  <div className="sc-spacer" />
                  <IconBtn icon="history" label="Recent Queries" onClick={() => setHistoryOpen((v) => !v)} disabled={!history.length} active={historyOpen} testId="sc-history" />
                  <button type="button" className="sc-btn primary" onClick={run} disabled={!query.trim()} data-testid="sc-run"><Icon name="play_arrow" />Run</button>
                </div>
                {historyOpen && (
                  <div className="sc-pop" role="listbox" aria-label="Recent queries">
                    {history.map((q, i) => (
                      <button key={i} type="button" role="option" aria-selected="false" className="sc-pop-item" title={q}
                        onClick={() => { setQuery(q); setHistoryOpen(false); editorRef.current && editorRef.current.focus(); }}>{q.replace(/\s+/g, ' ')}</button>
                    ))}
                  </div>
                )}
              </div>
              {error && (
                <div className="sc-error" role="alert" data-testid="sc-error">
                  <Icon name="error" />
                  <div className="sc-error-body"><strong>The query didn't run</strong><div className="sc-error-msg">{error}</div></div>
                </div>
              )}
              {info && !error && (
                <div className="sc-results-head">
                  {!info.empty && (
                    <div className="sc-seg" role="tablist" aria-label="Show the result as">
                      <button type="button" role="tab" aria-selected={view === 'table'} className={view === 'table' ? 'on' : ''} onClick={() => setView('table')} data-testid="sc-view-table"><Icon name="table_rows" />Table</button>
                      <button type="button" role="tab" aria-selected={view === 'chart'} className={view === 'chart' ? 'on' : ''} onClick={() => setView('chart')} data-testid="sc-view-chart"><Icon name="bar_chart" />Chart</button>
                    </div>
                  )}
                  <span className="sc-meta" data-testid="sc-meta">
                    {info.empty
                      ? (info.changed ? `${info.changed.toLocaleString()} ${info.changed === 1 ? 'row' : 'rows'} changed` : 'Done. Nothing to show.')
                      : `${info.rows.toLocaleString()} ${info.rows === 1 ? 'row' : 'rows'} · ${info.cols} ${info.cols === 1 ? 'column' : 'columns'}`}
                    {` · ${fmtMs(info.ms)}`}
                    {dirty && ' · not saved yet'}
                  </span>
                </div>
              )}
              <div className="sc-results">
                {!result && !error && !info && (
                  <div className="sc-empty" data-testid="sc-start">
                    <Icon name="table_view" />
                    <h3>Pick a table, or write a query</h3>
                    <p>{sample ? 'Or start with one of these:' : 'The rows show here, and Chart draws them.'}</p>
                    {sample && (
                      <div className="sc-chips">
                        {SAMPLE_QUERIES.map((q) => <button key={q.label} type="button" className="sc-chip" onClick={() => tryQuery(q)}>{q.label}</button>)}
                      </div>
                    )}
                  </div>
                )}
                {info && info.empty && !error && (
                  <div className="sc-empty"><Icon name="task_alt" /><h3>{info.changed ? 'Changes made' : 'Done'}</h3><p>{dirty ? 'Save writes the changes to the file. Revert throws them away.' : 'The query returned no rows.'}</p></div>
                )}
                {result && !error && view === 'table' && <ResultTable result={result} />}
                {result && !error && view === 'chart' && (
                  <ChartView result={result} cfg={cfg} setCfg={setCfg} mode={mode} widget={widget} setWidget={setWidget} onAdd={addWidget} dirty={dirty} />
                )}
              </div>
            </section>
          </div>
        </>
      )}
      {dialog === 'open' && (
        <OpenDialog start={dbPath ? dirName(dbPath) : HOME} onCancel={() => setDialog(null)} onDone={(p) => { setDialog(null); openDb(p); }} />
      )}
      {toast && <div key={toast.id} className={`sc-toast${toast.bad ? ' bad' : ''}`} role="status">{toast.text}</div>}
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the same --vs-* tokens as Settings, Files and Task Manager). The
   window paints the frosted material (props.setWindowMaterial('glass')); this page is
   transparent. data-appearance comes from platform.host.appearance$ (light / dark). */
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
  --vs-menu-bg: rgba(58, 58, 64, 0.86);
  --vs-dialog-bg: rgba(54, 54, 60, 0.92);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --accent-soft: rgba(10, 132, 255, 0.28);
  --err-text: #ffb4ae;
  --err-bg: rgba(255, 69, 58, 0.16);
  --warn-text: #ffd60a;
  --sc-card: rgba(28, 28, 32, 0.62);
  --sc-head-bg: rgba(38, 38, 44, 0.96);
  --sc-editor-bg: rgba(0, 0, 0, 0.22);
  --sc-widget-bg: rgba(64, 64, 72, 0.58);
  --sc-option-bg: #2c2c31;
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
  --vs-menu-bg: rgba(250, 250, 252, 0.92);
  --vs-dialog-bg: rgba(246, 246, 249, 0.96);
  --accent: #007aff;
  --accent-soft: rgba(0, 122, 255, 0.18);
  --err-text: #c4001a;
  --err-bg: rgba(255, 59, 48, 0.1);
  --warn-text: #9a5b00;
  --sc-card: rgba(250, 250, 252, 0.85);
  --sc-head-bg: rgba(246, 246, 249, 0.98);
  --sc-editor-bg: rgba(255, 255, 255, 0.62);
  --sc-widget-bg: rgba(255, 255, 255, 0.62);
  --sc-option-bg: #ffffff;
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button, input, select, textarea { font-family: inherit; font-size: 13px; color: inherit; }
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

.sc { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.sc-spacer { flex: 1; }
.sc-h { margin: 14px 8px 6px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vs-text-3); }

/* Buttons */
.sc-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 14px; border: 0; border-radius: 999px;
  background: var(--vs-fill-2); color: var(--vs-text); font-weight: 500; cursor: pointer; white-space: nowrap;
  box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.15s, opacity 0.15s;
}
.sc-btn .ms { font-size: 17px; }
.sc-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.sc-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.sc-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
.sc-btn.wide { width: 100%; }
.sc-btn:disabled { opacity: 0.4; cursor: default; }
.sc-btn:focus-visible, .sc-icon-btn:focus-visible, .sc-chip:focus-visible, .sc-type:focus-visible, .sc-list-item:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.sc-icon-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border: 0; border-radius: 50%;
  background: var(--vs-fill-2); color: var(--vs-text); cursor: pointer; box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: background 0.15s;
}
.sc-icon-btn .ms { font-size: 17px; }
.sc-icon-btn:hover:not(:disabled), .sc-icon-btn.on { background: var(--vs-fill-3); }
.sc-icon-btn:disabled { opacity: 0.35; cursor: default; }
.sc-link { border: 0; padding: 0; background: none; color: var(--accent); font: inherit; cursor: pointer; }
.sc-link:hover { text-decoration: underline; }

/* Welcome */
.sc-welcome { flex: 1; overflow: auto; display: flex; flex-direction: column; align-items: center; padding: 56px 24px 28px; }
.sc-hero { display: flex; flex-direction: column; align-items: center; text-align: center; max-width: 520px; }
.sc-hero-icon { display: grid; place-items: center; width: 64px; height: 64px; border-radius: 18px; background: linear-gradient(160deg, #3d9bff, #0a64d8); color: #fff; box-shadow: 0 10px 30px rgba(10, 100, 216, 0.35); }
.sc-hero-icon .ms { font-size: 34px; }
.sc-hero h1 { margin: 16px 0 6px; font-size: 24px; font-weight: 700; letter-spacing: -0.01em; }
.sc-hero p { margin: 0; color: var(--vs-text-2); font-size: 14px; line-height: 1.5; }
.sc-hero-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; margin-top: 22px; }
.sc-hero-actions .sc-btn { height: 34px; padding: 0 16px; }
.sc-engine { display: flex; align-items: center; gap: 8px; margin-top: 16px; color: var(--vs-text-3); font-size: 12.5px; }
.sc-spin { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--vs-fill-3); border-top-color: var(--vs-text-2); animation: sc-spin 0.8s linear infinite; }
@keyframes sc-spin { to { transform: rotate(360deg); } }
.sc-list { width: min(560px, 100%); margin-top: 30px; }
.sc-list .sc-h { margin-left: 12px; }
.sc-list-item { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 48px; padding: 6px 12px; border: 0; border-radius: 12px; background: transparent; text-align: left; cursor: pointer; }
.sc-list-item:hover:not(:disabled) { background: var(--vs-fill-2); }
.sc-list-item:disabled { opacity: 0.5; cursor: default; }
.sc-list-icon { font-size: 22px; color: var(--accent); }
.sc-list-text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.sc-list-name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-list-path { font-size: 12px; color: var(--vs-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-list-when { font-size: 12px; color: var(--vs-text-3); flex-shrink: 0; }
.sc-foot-note { margin: 34px 0 0; font-size: 12.5px; color: var(--vs-text-3); text-align: center; }

/* Toolbar */
.sc-toolbar { display: flex; align-items: center; gap: 8px; padding: 12px 16px 10px; flex-shrink: 0; }
.sc-db { display: flex; align-items: center; gap: 11px; min-width: 0; }
.sc-db-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px; background: linear-gradient(160deg, #3d9bff, #0a64d8); color: #fff; flex-shrink: 0; }
.sc-db-icon .ms { font-size: 20px; }
.sc-db-text { min-width: 0; }
.sc-db-name { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; overflow: hidden; white-space: nowrap; }
.sc-db-path { font-size: 12px; color: var(--vs-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-edited { display: inline-flex; align-items: center; height: 18px; padding: 0 8px; border-radius: 999px; background: var(--accent-soft); color: var(--vs-text); font-size: 11px; font-weight: 500; }

/* Layout */
.sc-main { flex: 1; min-height: 0; display: grid; grid-template-columns: 228px minmax(0, 1fr); }
.sc-side { overflow: auto; padding: 0 8px 14px 10px; }
.sc-side .sc-h:first-child { margin-top: 4px; }
.sc-side-empty { padding: 4px 10px; font-size: 12px; color: var(--vs-text-3); line-height: 1.45; }
.sc-table-row { display: flex; align-items: center; border-radius: 9px; }
.sc-table-row:hover { background: var(--vs-fill); }
.sc-table-row.on { background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.sc-chev { display: grid; place-items: center; width: 24px; height: 30px; border: 0; padding: 0; background: none; color: var(--vs-text-3); cursor: pointer; border-radius: 6px; flex-shrink: 0; }
.sc-chev:hover { color: var(--vs-text); }
.sc-chev .ms { font-size: 16px; }
.sc-table-name { display: flex; align-items: center; gap: 7px; flex: 1; min-width: 0; height: 30px; padding: 0 8px 0 0; border: 0; background: none; text-align: left; cursor: pointer; }
.sc-table-icon { font-size: 16px; color: var(--vs-text-2); }
.sc-table-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-table-count { font-size: 11.5px; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.sc-cols { display: flex; flex-direction: column; padding: 2px 0 6px 22px; }
.sc-col { display: flex; align-items: center; gap: 6px; height: 24px; padding: 0 8px 0 6px; border: 0; border-radius: 6px; background: none; text-align: left; font-size: 12px; color: var(--vs-text-2); cursor: pointer; }
.sc-col:hover { background: var(--vs-fill); color: var(--vs-text); }
.sc-col-empty { cursor: default; color: var(--vs-text-3); }
.sc-col-key { font-size: 13px; color: var(--warn-text); }
.sc-col-dot { font-size: 13px; color: var(--vs-text-3); }
.sc-col-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-col-type { font-family: var(--mono); font-size: 10.5px; color: var(--vs-text-3); }
.sc-work { display: flex; flex-direction: column; min-width: 0; min-height: 0; padding: 0 16px 14px 6px; }

/* Editor */
.sc-editor-box { position: relative; flex-shrink: 0; border-radius: 14px; background: var(--sc-editor-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke); transition: box-shadow 0.15s; }
.sc-editor-box:focus-within { box-shadow: 0 0 0 3px var(--accent-soft), inset 0 0 0 1px var(--accent); }
.sc-sql { display: block; width: 100%; min-height: 86px; height: 96px; max-height: 300px; padding: 12px 14px 4px; border: 0; outline: 0; resize: vertical; background: transparent; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; tab-size: 2; }
.sc-sql::placeholder { color: var(--vs-text-3); }
.sc-editor-foot { display: flex; align-items: center; gap: 8px; padding: 4px 8px 8px 14px; }
.sc-hint { font-size: 11.5px; color: var(--vs-text-3); line-height: 1.45; }
.sc-hint.warn { display: flex; gap: 6px; align-items: flex-start; color: var(--warn-text); }
.sc-hint.warn .ms { font-size: 15px; }
.sc-pop { position: absolute; right: 8px; top: calc(100% - 4px); z-index: 20; width: min(460px, calc(100% - 16px)); max-height: 280px; overflow: auto; padding: 6px; border-radius: 12px; background: var(--vs-menu-bg); backdrop-filter: blur(30px) saturate(160%); box-shadow: 0 12px 36px rgba(0, 0, 0, 0.3), inset 0 0 0 1px var(--vs-stroke); }
.sc-pop-item { display: block; width: 100%; padding: 7px 10px; border: 0; border-radius: 8px; background: none; text-align: left; font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.sc-pop-item:hover { background: var(--vs-fill-2); }

/* Errors, results header */
.sc-error { display: flex; align-items: flex-start; gap: 10px; margin-top: 10px; padding: 10px 12px; border-radius: 12px; background: var(--err-bg); color: var(--err-text); flex-shrink: 0; text-align: left; }
.sc-error > .ms { font-size: 19px; margin-top: 1px; }
.sc-error-body { flex: 1; min-width: 0; }
.sc-error-body strong { font-weight: 600; }
.sc-error-msg { margin-top: 2px; font-family: var(--mono); font-size: 12px; word-break: break-word; color: var(--vs-text); }
.sc-hero .sc-error { margin-top: 18px; align-items: center; }
.sc-results-head { display: flex; align-items: center; gap: 12px; padding: 12px 0 10px; flex-shrink: 0; }
.sc-seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: var(--vs-recessed); }
.sc-seg button { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 13px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2); font-weight: 500; font-size: 12.5px; cursor: pointer; transition: background 0.15s, color 0.15s; }
.sc-seg button .ms { font-size: 15px; }
.sc-seg button:hover { color: var(--vs-text); }
.sc-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.sc-seg button:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.sc-meta { font-size: 12px; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.sc-results { flex: 1; min-height: 0; display: flex; flex-direction: column; }

/* Empty states */
.sc-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 24px; text-align: center; color: var(--vs-text-2); }
.sc-empty > .ms { font-size: 38px; color: var(--vs-text-3); margin-bottom: 4px; }
.sc-empty h3 { margin: 0; font-size: 15px; font-weight: 600; color: var(--vs-text); }
.sc-empty p { margin: 0; max-width: 420px; font-size: 12.5px; line-height: 1.5; }
.sc-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 10px; max-width: 520px; }
.sc-chip { height: 30px; padding: 0 14px; border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 12.5px; cursor: pointer; }
.sc-chip:hover { background: var(--vs-fill-3); }

/* Table */
.sc-grid-wrap { flex: 1; min-height: 0; overflow: auto; border-radius: 14px; background: var(--sc-card); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.sc-grid { border-collapse: separate; border-spacing: 0; min-width: 100%; font-size: 12.5px; }
.sc-grid th { position: sticky; top: 0; z-index: 1; padding: 8px 12px; background: var(--sc-head-bg); border-bottom: 1px solid var(--vs-separator); text-align: left; font-weight: 600; color: var(--vs-text-2); white-space: nowrap; }
.sc-grid td { padding: 6px 12px; border-bottom: 1px solid var(--vs-separator); max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-grid .num { text-align: right; font-variant-numeric: tabular-nums; }
.sc-grid td.null { color: var(--vs-text-3); font-style: italic; }
.sc-grid .sc-rn { width: 1%; padding-right: 6px; color: var(--vs-text-3); text-align: right; font-variant-numeric: tabular-nums; }
.sc-grid tbody tr:hover td { background: var(--vs-fill); }
.sc-more { padding: 10px 14px; font-size: 12px; color: var(--vs-text-3); }

/* Chart */
.sc-chart-view { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 272px; gap: 14px; }
.sc-card { display: flex; flex-direction: column; min-height: 0; overflow: auto; padding: 16px 18px 18px; border-radius: 16px; background: var(--sc-card); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.sc-card-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 14px; flex-shrink: 0; }
.sc-card-heading { flex: 1; min-width: 0; }
.sc-card-title { font-size: 15px; font-weight: 600; }
.sc-card-sub { margin-top: 2px; font-size: 12px; color: var(--vs-text-3); }
.sc-canvas { position: relative; flex-shrink: 0; }
.sc-canvas.fill { flex: 1 1 0; min-height: 220px; overflow: hidden; }
.sc-panel { display: flex; flex-direction: column; gap: 14px; min-height: 0; overflow: auto; padding: 2px 4px 4px 2px; }
.sc-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.sc-field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.sc-label { font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vs-text-3); }
.sc-input { width: 100%; height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); outline: none; }
.sc-input:focus { box-shadow: 0 0 0 3px var(--accent-soft), inset 0 0 0 1px var(--accent); }
select.sc-input { cursor: pointer; }
select.sc-input option { background: var(--sc-option-bg); color: var(--vs-text); }
.sc-types { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.sc-type { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; height: 56px; border: 0; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); font-size: 11.5px; font-weight: 500; cursor: pointer; transition: background 0.15s, color 0.15s; }
.sc-type .ms { font-size: 21px; }
.sc-type:hover { color: var(--vs-text); background: var(--vs-fill-2); }
.sc-type.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 4px rgba(0, 0, 0, 0.14), inset 0 0 0 1.5px var(--accent); }
.sc-checks { display: flex; flex-direction: column; gap: 2px; }
.sc-check { display: flex; align-items: center; gap: 8px; min-height: 26px; padding: 0 4px; border-radius: 7px; font-size: 12.5px; cursor: pointer; }
.sc-check:hover { background: var(--vs-fill); }
.sc-check.off { opacity: 0.5; }
.sc-check input { margin: 0; accent-color: var(--accent); }
.sc-check-key { width: 12px; height: 3px; border-radius: 2px; flex-shrink: 0; box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.sc-check-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-divider { height: 1px; background: var(--vs-separator); margin: 2px 0; flex-shrink: 0; }
.sc-widget-preview { padding: 12px 14px; border-radius: 20px; background: var(--sc-widget-bg); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18), inset 0 0 0 1px var(--vs-stroke); }
.sc-widget-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; opacity: 0.8; }
.sc-widget-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-widget-every { opacity: 0.6; text-transform: none; letter-spacing: 0; flex-shrink: 0; }

/* Dialog */
.sc-overlay { position: absolute; inset: 0; z-index: 40; display: grid; place-items: center; background: rgba(0, 0, 0, 0.22); }
.sc-dialog { width: min(calc(100vw - 40px), 420px); display: flex; flex-direction: column; gap: 12px; padding: 18px; border-radius: 18px; background: var(--vs-dialog-bg); backdrop-filter: blur(30px) saturate(160%); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35), inset 0 0 0 1px var(--vs-stroke); }
.sc-dialog.wide { width: min(calc(100vw - 40px), 560px); }
.sc-dialog h2 { margin: 0; font-size: 15px; font-weight: 600; }
.sc-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.sc-picker-bar { display: flex; align-items: center; gap: 6px; }
.sc-picker-path { flex: 1; min-width: 0; height: 30px; line-height: 30px; padding: 0 12px; border-radius: 999px; background: var(--vs-recessed); font-size: 12.5px; color: var(--vs-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-picker-list { height: 300px; overflow: auto; padding: 4px; border-radius: 12px; background: var(--vs-recessed); }
.sc-picker-item { display: flex; align-items: center; gap: 9px; width: 100%; height: 32px; padding: 0 10px; border: 0; border-radius: 8px; background: none; text-align: left; cursor: pointer; }
.sc-picker-item:hover, .sc-picker-item:focus-visible { background: var(--vs-fill-2); outline: none; }
.sc-folder-icon { color: var(--accent); }
.sc-file-icon { color: var(--vs-text-2); }
.sc-picker-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-picker-chev { font-size: 16px; color: var(--vs-text-3); }
.sc-picker-empty { padding: 24px; text-align: center; color: var(--vs-text-3); font-size: 12.5px; }

/* Toast */
.sc-toast { position: absolute; left: 50%; bottom: 22px; z-index: 50; max-width: calc(100% - 40px); padding: 9px 16px; border-radius: 999px; background: var(--vs-menu-bg); backdrop-filter: blur(30px); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28), inset 0 0 0 1px var(--vs-stroke); font-size: 12.5px; font-weight: 500; transform: translateX(-50%); animation: sc-toast 0.25s var(--vs-ease); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-toast.bad { color: var(--err-text); }
@keyframes sc-toast { from { opacity: 0; transform: translate(-50%, 8px); } }
`;

// ── Window ───────────────────────────────────────────────────────────────────
const run = (body, props, ...rest) => {
  if (!body) {
    platform.host.openWindow('ui.sqlite-charts');
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.('SQLite Charts');
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(desktopMode());
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  const root = createRoot(container);
  const initialPath = typeof rest[0] === 'string' && rest[0].startsWith('/') ? rest[0] : null;
  root.render(<App props={props} initialPath={initialPath} />);
  props.setWindowView(true);
  // Room for the tables, the chart and its settings.
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1120, vw - 16), height = Math.min(720, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.sqlite-charts', run, {
  callable: true,
  icon: 'bar_chart',
  title: 'SQLite Charts',
  description: 'Query a SQLite database, chart the result, and keep charts on the desktop.',
  category: 'Data',
  fileExtensions: ['.db', '.sqlite', '.sqlite3', '.db3'],
});
