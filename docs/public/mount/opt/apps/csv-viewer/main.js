// Spreadsheet (ui.csv-viewer): view and edit CSV / TSV files from the vfs.
//   - a cell grid (columns A, B, C…, rows 1, 2, 3…) that renders only the rows and columns in
//     view, so large files stay quick; the first row can be a frozen header row;
//   - select with the mouse or the keyboard, type to edit (or use the formula bar), copy / cut /
//     paste as tab-separated text, undo / redo, insert and delete rows and columns;
//   - formulas (=A1*2, =SUM(B2:B9), =IF(C2>10,"big","small")…) run on a small parser here, never
//     eval; references follow inserted / deleted rows and columns and pasted cells;
//   - sort by a column (undoable); filters per column and a search narrow the rows shown, and
//     Save always writes every row;
//   - a file keeps its delimiter, line endings and BOM; unsaved edits are kept as a draft in
//     ~/.local/share/spreadsheet/recovery and offered back when the file opens again;
//   - glass window in light and dark.
// Test: testing/scripts/test-spreadsheet.mjs
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo, useLayoutEffect } = React;
const fs = platform.host.getFS();

const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/spreadsheet`;
const RECOVERY_DIR = `${DATA_DIR}/recovery`;
const FILES_PATH = `${DATA_DIR}/files.json`; // recent files, with their header row and column widths
const ROW_H = 28, HEAD_H = 28, FILTER_H = 36, RN_W = 56, COL_W = 112, MIN_COL_W = 44, MAX_COL_W = 640;
const EXTRA_ROWS = 30, EXTRA_COLS = 3, BLANK_ROWS = 60, BLANK_COLS = 12;
const MAX_UNDO = 200, OVERSCAN = 6, MAX_RANGE = 500000;
const FILE_RE = /\.(csv|tsv|tab|txt)$/i;
const VFS_PATH_MIME = 'application/x-vfs-path';
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const SHIFT = IS_MAC ? '⇧' : 'Shift+';
const DELIMS = [[',', 'Comma'], ['\t', 'Tab'], [';', 'Semicolon'], ['|', 'Pipe']];

// ── Small helpers ────────────────────────────────────────────────────────────
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const plural = (n, word, many = word + 's') => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const errMsg = (e) => (e && e.message) || String(e);
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const parentOf = (p) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const tildify = (p) => (p === HOME ? '~' : p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);
const validName = (n) => {
  try { return platform.host.pathPolicy ? platform.host.pathPolicy.isValidName(n) : /^[^/\0]+$/.test(n) && n !== '.' && n !== '..'; } catch (_) { return false; }
};
const mkdirp = (dir) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } };
const writeJson = (p, v) => { try { mkdirp(parentOf(p)); fs.writeFileSync(p, JSON.stringify(v)); } catch (_) { /* best effort */ } };
const removeFile = (p) => { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) { /* gone already */ } };
const hashStr = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); };
const isTextField = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
function relTime(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return plural(Math.round(s / 60), 'minute') + ' ago';
  if (s < 86400) return plural(Math.round(s / 3600), 'hour') + ' ago';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Recent files ({ path, header, widths, opened }), newest first.
const loadFiles = () => { const v = readJson(FILES_PATH, []); return Array.isArray(v) ? v.filter((x) => x && typeof x.path === 'string') : []; };
const filePrefs = (path) => loadFiles().find((x) => x.path === path) || null;
function rememberFile(path, patch, opened) {
  if (!path) return;
  const list = loadFiles();
  const old = list.find((x) => x.path === path) || { path };
  const next = { ...old, ...patch, path, opened: opened ? Date.now() : old.opened || Date.now() };
  writeJson(FILES_PATH, (opened ? [next, ...list.filter((x) => x.path !== path)] : list.map((x) => (x.path === path ? next : x)).concat(list.some((x) => x.path === path) ? [] : [next])).slice(0, 20));
}
// Drafts of unsaved edits: one JSON file per document ({ path, name, when, header, fmt, text }).
const draftPath = (key) => `${RECOVERY_DIR}/${key}.json`;
const readDraft = (key) => { const d = readJson(draftPath(key), null); return d && typeof d.text === 'string' ? { ...d, key } : null; };
const removeDraft = (key) => key && removeFile(draftPath(key));
function listDrafts() {
  try {
    return fs.readdirSync(RECOVERY_DIR).filter((n) => n.endsWith('.json')).map((n) => readDraft(n.slice(0, -5))).filter(Boolean)
      .sort((a, b) => (b.when || 0) - (a.when || 0));
  } catch (_) { return []; }
}

// ── Delimited text ───────────────────────────────────────────────────────────
const NUM_RE = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const THOUSANDS_RE = /^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
function numberOf(s) {
  const t = String(s).trim();
  if (NUM_RE.test(t)) return parseFloat(t);
  if (THOUSANDS_RE.test(t)) return parseFloat(t.replace(/,/g, ''));
  return null;
}
const defaultFmt = () => ({ delim: ',', eol: '\n', bom: false, finalEol: true });
function parseDelimited(text, delim) {
  const rows = [];
  let row = [], cur = '', inQ = false;
  for (let i = 0, n = text.length; i < n; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += ch;
    } else if (ch === '"' && cur === '') inQ = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { row.push(cur); rows.push(row); row = []; cur = ''; if (ch === '\r' && text[i + 1] === '\n') i++; }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
// The delimiter comes from the extension (.tsv) or the first line; line endings and a BOM are kept.
function readTable(text, name) {
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const head = text.slice(0, 20000);
  let delim = /\.(tsv|tab)$/i.test(name) ? '\t' : null;
  if (!delim) {
    const first = head.split(/\r?\n/, 1)[0];
    let best = ',', bestN = 0;
    for (const [d] of DELIMS) { const n = first.split(d).length - 1; if (n > bestN) { best = d; bestN = n; } }
    delim = best;
  }
  return { data: parseDelimited(text, delim), fmt: { delim, eol: head.includes('\r\n') ? '\r\n' : '\n', bom, finalEol: !text || /\n$/.test(text) } };
}
const rowEmpty = (row) => !row || !row.some((v) => v);
function lastDataRow(data) { let r = data.length - 1; while (r >= 0 && rowEmpty(data[r])) r--; return r; }
function dataWidth(data) {
  let width = 0;
  for (const row of data) { if (!row) continue; let w = row.length; while (w > width && !row[w - 1]) w--; if (w > width) width = w; }
  return width;
}
// Every row gets the same number of fields; trailing empty rows and columns are dropped.
function writeTable(data, fmt) {
  const last = lastDataRow(data), width = dataWidth(data), d = fmt.delim;
  const q = (v) => { const s = v == null ? '' : String(v); return s.includes(d) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [];
  for (let r = 0; r <= last; r++) {
    const row = data[r] || [];
    const out = new Array(width);
    for (let c = 0; c < width; c++) out[c] = q(row[c]);
    lines.push(out.join(d));
  }
  return (fmt.bom ? '﻿' : '') + lines.join(fmt.eol) + (lines.length && fmt.finalEol ? fmt.eol : '');
}
// A first row of distinct, non-numeric labels over rows that differ from it is a header.
function guessHeader(data) {
  const last = lastDataRow(data);
  if (last < 1) return false;
  const first = (data[0] || []).map((v) => String(v).trim());
  const width = dataWidth(data);
  if (first.length < width || first.slice(0, width).some((v) => !v || numberOf(v) !== null)) return false;
  if (new Set(first.slice(0, width)).size !== width) return false;
  for (let c = 0; c < width; c++) {
    let nums = 0, n = 0;
    for (let r = 1; r <= Math.min(last, 20); r++) { const v = (data[r] || [])[c]; if (v) { n++; if (numberOf(v) !== null) nums++; } }
    if (n && nums / n > 0.6) return true;
  }
  return first.every((v) => v.length <= 32);
}
const rawOf = (data, r, c) => { const row = data[r]; const v = row && row[c]; return v == null ? '' : v; };
// New data with the given cells set; rows and cells past the end are added. Untouched rows are shared.
function withCells(data, changes) {
  const out = data.slice();
  const copied = new Set();
  for (const { r, c, v } of changes) {
    while (out.length <= r) out.push([]);
    if (!copied.has(r)) { out[r] = out[r] ? out[r].slice() : []; copied.add(r); }
    const row = out[r];
    while (row.length < c) row.push('');
    row[c] = v;
  }
  return out;
}

// ── Formulas ─────────────────────────────────────────────────────────────────
class FormulaError { constructor(code) { this.code = code; } }
const ERR = {
  div0: new FormulaError('#DIV/0!'), value: new FormulaError('#VALUE!'), ref: new FormulaError('#REF!'), name: new FormulaError('#NAME?'),
  num: new FormulaError('#NUM!'), na: new FormulaError('#N/A'), cycle: new FormulaError('#CYCLE!'), syntax: new FormulaError('#ERROR!'),
};
const ERR_BY_CODE = Object.fromEntries(Object.values(ERR).map((e) => [e.code, e]));
const isErr = (v) => v instanceof FormulaError;
const isFormula = (s) => typeof s === 'string' && s.length > 1 && s[0] === '=';
function colName(c) { let s = ''; for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; }
function colIndex(letters) { let n = 0; for (const ch of letters.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }
const cellName = (r, c) => `${colName(c)}${r + 1}`;
const parseRef = (s) => { const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(s); return m && +m[2] > 0 ? { r: +m[2] - 1, c: colIndex(m[1]) } : null; };
function fmtNum(n) {
  if (!isFinite(n)) return '#NUM!';
  if (Object.is(n, -0)) n = 0;
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  return String(parseFloat(n.toPrecision(12)));
}
// The status bar groups digits (9,990,000) and rounds away float noise.
const fmtStat = (n) => (isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 6 }) : '#NUM!');
const showValue = (v) => (v === null ? '' : typeof v === 'number' ? fmtNum(v) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : isErr(v) ? v.code : String(v));

const TOKEN = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)|("(?:[^"]|"")*")|(#(?:DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|CYCLE!|ERROR!))|(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)(?![A-Za-z0-9_(])|([A-Za-z_][A-Za-z0-9_.]*)|(<>|<=|>=|[-+*/^&=<>(),%]))/y;
function tokenize(src) {
  const toks = [];
  src = src.trim();
  for (let i = 0; i < src.length;) {
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m || TOKEN.lastIndex === i) throw ERR.syntax;
    i = TOKEN.lastIndex;
    if (m[1] != null) toks.push({ t: 'num', v: parseFloat(m[1]) });
    else if (m[2] != null) toks.push({ t: 'str', v: m[2].slice(1, -1).replace(/""/g, '"') });
    else if (m[3] != null) toks.push({ t: 'err', v: ERR_BY_CODE[m[3]] });
    else if (m[4] != null) toks.push({ t: 'ref', v: m[4] });
    else if (m[5] != null) toks.push({ t: 'name', v: m[5].toUpperCase() });
    else toks.push({ t: 'op', v: m[6] });
  }
  return toks;
}
// Precedence as in other spreadsheets: comparisons < & < + - < * / < ^ < % < unary minus.
function buildAst(toks) {
  let p = 0;
  const op = (v) => toks[p] && toks[p].t === 'op' && toks[p].v === v;
  const expect = (v) => { if (!op(v)) throw ERR.syntax; p++; };
  const binary = (next, ops) => () => {
    let left = next();
    while (toks[p] && toks[p].t === 'op' && ops.includes(toks[p].v)) { const o = toks[p++].v; left = { k: 'bin', o, l: left, r: next() }; }
    return left;
  };
  const primary = () => {
    const t = toks[p++];
    if (!t) throw ERR.syntax;
    if (t.t === 'num' || t.t === 'str' || t.t === 'err') return { k: 'lit', v: t.v };
    if (t.t === 'ref') {
      const [a, b] = t.v.split(':');
      const A = parseRef(a), B = b ? parseRef(b) : null;
      if (!A || (b && !B)) return { k: 'lit', v: ERR.ref };
      return B ? { k: 'range', r1: Math.min(A.r, B.r), c1: Math.min(A.c, B.c), r2: Math.max(A.r, B.r), c2: Math.max(A.c, B.c) } : { k: 'ref', r: A.r, c: A.c };
    }
    if (t.t === 'name') {
      if (op('(')) {
        p++;
        const args = [];
        if (!op(')')) for (;;) { args.push(expr()); if (!op(',')) break; p++; }
        expect(')');
        return { k: 'call', f: t.v, args };
      }
      if (t.v === 'TRUE' || t.v === 'FALSE') return { k: 'lit', v: t.v === 'TRUE' };
      return { k: 'lit', v: ERR.name };
    }
    if (t.v === '(') { const e = expr(); expect(')'); return e; }
    throw ERR.syntax;
  };
  const unary = () => {
    if (op('-') || op('+')) { const neg = toks[p++].v === '-'; const e = unary(); return { k: neg ? 'neg' : 'pos', e }; }
    return primary();
  };
  const postfix = () => { let e = unary(); while (op('%')) { p++; e = { k: 'pct', e }; } return e; };
  const power = binary(postfix, ['^']);
  const term = binary(power, ['*', '/']);
  const additive = binary(term, ['+', '-']);
  const concat = binary(additive, ['&']);
  const expr = binary(concat, ['=', '<>', '<', '>', '<=', '>=']);
  const ast = expr();
  if (p < toks.length) throw ERR.syntax;
  return ast;
}
const AST_CACHE = new Map();
function parseFormula(src) {
  let ast = AST_CACHE.get(src);
  if (ast) return ast;
  try { ast = buildAst(tokenize(src)); } catch (e) { ast = { k: 'lit', v: isErr(e) ? e : ERR.syntax }; }
  if (AST_CACHE.size > 5000) AST_CACHE.clear();
  AST_CACHE.set(src, ast);
  return ast;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function compareValues(a, b) {
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const rank = (v) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === 'string') return collator.compare(a, b);
  return a === b ? 0 : a < b ? -1 : 1;
}
// Built-in functions: (argument nodes, helpers) → value. Ranges feed the aggregate ones.
function numbersOf(args, x) {
  const out = [];
  x.each(args, (v, fromRange) => {
    if (isErr(v)) throw v;
    if (!fromRange) out.push(x.num(v));
    else if (typeof v === 'number') out.push(v);
  });
  return out;
}
const arg = (args, i, x) => { if (!args[i]) throw ERR.value; return x.evaluate(args[i]); };
const FUNCS = {
  SUM: (a, x) => numbersOf(a, x).reduce((s, v) => s + v, 0),
  AVERAGE: (a, x) => { const n = numbersOf(a, x); if (!n.length) throw ERR.div0; return n.reduce((s, v) => s + v, 0) / n.length; },
  MIN: (a, x) => { const n = numbersOf(a, x); return n.length ? n.reduce((m, v) => (v < m ? v : m)) : 0; },
  MAX: (a, x) => { const n = numbersOf(a, x); return n.length ? n.reduce((m, v) => (v > m ? v : m)) : 0; },
  MEDIAN: (a, x) => { const n = numbersOf(a, x).sort((p, q) => p - q); if (!n.length) throw ERR.num; const m = n.length >> 1; return n.length % 2 ? n[m] : (n[m - 1] + n[m]) / 2; },
  COUNT: (a, x) => { let n = 0; x.each(a, (v) => { if (typeof v === 'number') n++; }); return n; },
  COUNTA: (a, x) => { let n = 0; x.each(a, (v) => { if (v !== null && v !== '') n++; }); return n; },
  ROUND: (a, x) => { const v = x.num(arg(a, 0, x)); const f = Math.pow(10, a[1] ? Math.trunc(x.num(arg(a, 1, x))) : 0); return (Math.sign(v) * Math.round(Math.abs(v) * f)) / f; },
  ABS: (a, x) => Math.abs(x.num(arg(a, 0, x))),
  INT: (a, x) => Math.floor(x.num(arg(a, 0, x))),
  SQRT: (a, x) => { const v = x.num(arg(a, 0, x)); if (v < 0) throw ERR.num; return Math.sqrt(v); },
  POWER: (a, x) => { const v = Math.pow(x.num(arg(a, 0, x)), x.num(arg(a, 1, x))); if (!isFinite(v)) throw ERR.num; return v; },
  MOD: (a, x) => { const n = x.num(arg(a, 0, x)), d = x.num(arg(a, 1, x)); if (d === 0) throw ERR.div0; return n - d * Math.floor(n / d); },
  IF: (a, x) => (x.bool(arg(a, 0, x)) ? arg(a, 1, x) : a[2] ? x.evaluate(a[2]) : false),
  IFERROR: (a, x) => {
    try { const v = x.scalar(arg(a, 0, x)); if (isErr(v)) throw v; return v; } catch (e) { if (!isErr(e)) throw e; return a[1] ? x.evaluate(a[1]) : ''; }
  },
  AND: (a, x) => { let r = true; x.each(a, (v) => { if (v !== null) r = x.bool(v) && r; }); return r; },
  OR: (a, x) => { let r = false; x.each(a, (v) => { if (v !== null) r = x.bool(v) || r; }); return r; },
  NOT: (a, x) => !x.bool(arg(a, 0, x)),
  LEN: (a, x) => x.text(arg(a, 0, x)).length,
  UPPER: (a, x) => x.text(arg(a, 0, x)).toUpperCase(),
  LOWER: (a, x) => x.text(arg(a, 0, x)).toLowerCase(),
  TRIM: (a, x) => x.text(arg(a, 0, x)).trim().replace(/\s+/g, ' '),
  CONCAT: (a, x) => { let s = ''; x.each(a, (v) => { if (isErr(v)) throw v; s += x.text(v); }); return s; },
};
FUNCS.AVG = FUNCS.AVERAGE;
FUNCS.CONCATENATE = FUNCS.CONCAT;

// Values of one version of the data: numbers for numeric text, formulas evaluated (and cached).
function makeSheet(data) {
  const cache = new Map();
  const busy = new Set();
  const raw = (r, c) => rawOf(data, r, c);
  const valueAt = (r, c) => {
    const s = raw(r, c);
    if (!isFormula(s)) { if (s === '') return null; const n = numberOf(s); return n === null ? s : n; }
    const key = r * 65536 + c;
    if (cache.has(key)) return cache.get(key);
    if (busy.has(key)) return ERR.cycle;
    busy.add(key);
    let v;
    try { v = scalar(evaluate(parseFormula(s.slice(1)))); if (v === null) v = 0; } catch (e) { v = isErr(e) ? e : ERR.syntax; } // RangeError: too deep
    busy.delete(key);
    cache.set(key, v);
    return v;
  };
  const scalar = (v) => {
    if (v && v.k === 'range') { if (v.r1 === v.r2 && v.c1 === v.c2) return valueAt(v.r1, v.c1); throw ERR.value; }
    return v;
  };
  const num = (v) => {
    v = scalar(v);
    if (isErr(v)) throw v;
    if (v === null) return 0;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    const n = numberOf(v);
    if (n === null) { if (v === '') return 0; throw ERR.value; }
    return n;
  };
  const text = (v) => { v = scalar(v); if (isErr(v)) throw v; return showValue(v); };
  const bool = (v) => {
    v = scalar(v);
    if (isErr(v)) throw v;
    if (typeof v === 'boolean') return v;
    if (v === null) return false;
    if (typeof v === 'number') return v !== 0;
    const s = String(v).toUpperCase();
    if (s === 'TRUE') return true;
    if (s === 'FALSE') return false;
    throw ERR.value;
  };
  const each = (args, fn) => {
    for (const a of args) {
      if (a.k !== 'range') { fn(evaluate(a), false); continue; }
      if ((a.r2 - a.r1 + 1) * (a.c2 - a.c1 + 1) > MAX_RANGE) throw ERR.value;
      const end = Math.min(a.r2, data.length - 1); // rows past the data are empty
      for (let r = a.r1; r <= end; r++) for (let c = a.c1; c <= a.c2; c++) fn(valueAt(r, c), true);
    }
  };
  const helpers = { each, num, text, bool, scalar, evaluate: (n) => evaluate(n) };
  function evaluate(n) {
    if (!n) throw ERR.value;
    switch (n.k) {
      case 'lit': return n.v;
      case 'ref': return valueAt(n.r, n.c);
      case 'range': return n;
      case 'neg': return -num(evaluate(n.e));
      case 'pos': return num(evaluate(n.e));
      case 'pct': return num(evaluate(n.e)) / 100;
      case 'call': { const f = FUNCS[n.f]; if (!f) throw ERR.name; return f(n.args, helpers); }
      case 'bin': {
        const a = scalar(evaluate(n.l)), b = scalar(evaluate(n.r));
        if (isErr(a)) throw a;
        if (isErr(b)) throw b;
        switch (n.o) {
          case '+': return num(a) + num(b);
          case '-': return num(a) - num(b);
          case '*': return num(a) * num(b);
          case '/': { const d = num(b); if (d === 0) throw ERR.div0; return num(a) / d; }
          case '^': { const v = Math.pow(num(a), num(b)); if (!isFinite(v)) throw ERR.num; return v; }
          case '&': return text(a) + text(b);
          default: {
            const c = compareValues(a, b);
            return n.o === '=' ? c === 0 : n.o === '<>' ? c !== 0 : n.o === '<' ? c < 0 : n.o === '>' ? c > 0 : n.o === '<=' ? c <= 0 : c >= 0;
          }
        }
      }
    }
    throw ERR.syntax;
  }
  const display = (r, c) => { const s = raw(r, c); return isFormula(s) ? showValue(valueAt(r, c)) : s; };
  return { raw, valueAt, display };
}
// Rewrites a formula's references: fn(row, col, colAbsolute, rowAbsolute) → [row, col], or null
// for a reference that no longer exists (#REF!). Text in quotes is left alone.
const REF_IN_FORMULA = /("(?:[^"]|"")*")|(?<![A-Za-z0-9_.$])(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/g;
function mapRefs(src, fn) {
  if (!isFormula(src)) return src;
  return '=' + src.slice(1).replace(REF_IN_FORMULA, (m, str, d1, col, d2, row) => {
    if (str) return str;
    const res = fn(+row - 1, colIndex(col), !!d1, !!d2);
    return res ? `${d1}${colName(res[1])}${d2}${res[0] + 1}` : '#REF!';
  });
}
const fixFormulas = (data, fn) => data.map((row) => (row && row.some(isFormula) ? row.map((v) => (isFormula(v) ? mapRefs(v, fn) : v)) : row));
// Sorting: empty cells last either way; numbers before text.
function compareForSort(a, b, asc) {
  const empty = (v) => v === null || v === '';
  if (empty(a) || empty(b)) return empty(a) === empty(b) ? 0 : empty(a) ? 1 : -1;
  const rank = (v) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : typeof v === 'boolean' ? 2 : 3);
  let cmp = rank(a) - rank(b);
  if (!cmp) cmp = typeof a === 'number' ? a - b : typeof a === 'string' ? collator.compare(a, b) : String(showValue(a)).localeCompare(showValue(b));
  return asc ? cmp : -cmp;
}
// A column filter: text to look for, or =exact, <>text, >10, <=5…
function parseFilter(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const m = /^(<=|>=|<>|!=|=|<|>)\s*(.*)$/.exec(s);
  if (!m) { const t = s.toLowerCase(); return (sh, r, c) => sh.display(r, c).toLowerCase().includes(t); }
  const o = m[1] === '!=' ? '<>' : m[1], want = m[2].trim(), n = numberOf(want);
  return (sh, r, c) => {
    const shown = sh.display(r, c), x = numberOf(shown);
    if (o === '=' || o === '<>') { const eq = n !== null && x !== null ? x === n : shown.trim().toLowerCase() === want.toLowerCase(); return o === '=' ? eq : !eq; }
    if (x === null || n === null) return false;
    return o === '<' ? x < n : o === '>' ? x > n : o === '<=' ? x <= n : x >= n;
  };
}
let measureCtx = null;
function textWidth(s, bold) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = `${bold ? 600 : 400} 13px ${FONT}`;
  return measureCtx.measureText(s).width;
}
function fitWidth(sheet, data, c, header, maxRows = 2000) {
  let w = textWidth(colName(c), true);
  for (let r = 0, n = Math.min(data.length, maxRows); r < n; r++) {
    const s = sheet.display(r, c);
    if (s) w = Math.max(w, textWidth(s.length > 200 ? s.slice(0, 200) : s, header && r === 0));
  }
  return clamp(Math.ceil(w) + 22, MIN_COL_W, MAX_COL_W);
}
function initialWidths(data, header) {
  const sheet = makeSheet(data);
  return Array.from({ length: dataWidth(data) }, (_, c) => clamp(fitWidth(sheet, data, c, header, 300), 72, 320));
}

// ── Small components ─────────────────────────────────────────────────────────
const Icon = ({ name, className = '' }) => <span className={`ms ${className}`} aria-hidden="true">{name}</span>;
const IconBtn = ({ icon, label, kbd, ...rest }) => (
  <button type="button" className="ss-icon-btn" title={kbd ? `${label} (${kbd})` : label} aria-label={label} {...rest}><Icon name={icon} /></button>
);

const Menu = ({ menu, onClose }) => {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y, visibility: 'hidden' });
  useLayoutEffect(() => {
    const el = ref.current;
    const W = el.ownerDocument.documentElement.clientWidth, H = el.ownerDocument.documentElement.clientHeight;
    const { width, height } = el.getBoundingClientRect();
    setPos({ left: clamp(menu.x, 6, W - width - 6), top: menu.y + height > H - 6 ? Math.max(6, menu.y - height) : menu.y });
    const first = el.querySelector('button:not(:disabled)');
    (first || el).focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => {
    const d = ref.current.ownerDocument;
    const down = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    d.addEventListener('mousedown', down, true);
    return () => d.removeEventListener('mousedown', down, true);
  }, []);
  const onKeyDown = (e) => {
    const items = [...ref.current.querySelectorAll('button:not(:disabled)')];
    const i = items.indexOf(ref.current.ownerDocument.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(true); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = items.length; items[(i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n]?.focus(); }
  };
  return (
    <div ref={ref} className="ss-menu" role="menu" tabIndex={-1} style={pos} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {menu.items.filter(Boolean).map((it, i) => (it === '-' ? <div key={i} className="ss-menu-sep" role="separator" /> : (
        <button key={i} type="button" role={it.checked != null ? 'menuitemradio' : 'menuitem'} aria-checked={it.checked != null ? String(!!it.checked) : undefined}
          className={`ss-menu-item${it.danger ? ' danger' : ''}`} disabled={!!it.disabled} onClick={() => { onClose(true); it.run(); }}>
          <Icon name={it.checked != null ? (it.checked ? 'check' : '') : it.icon || ''} />
          <span className="ss-menu-label">{it.label}</span>
          {it.kbd && <span className="ss-kbd">{it.kbd}</span>}
        </button>
      )))}
    </div>
  );
};

const Dialog = ({ title, children, actions, onClose, wide }) => (
  <div className="ss-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className={`ss-dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <h2>{title}</h2>
      {children}
      <div className="ss-dialog-actions">{actions}</div>
    </div>
  </div>
);

// Browse the vfs: open a file, or pick a folder and a name to save under.
const FileDialog = ({ mode, start, initialName, onDone, onCancel }) => {
  const [dir, setDir] = useState(() => { try { return fs.statSync(start).isDirectory() ? start : HOME; } catch (_) { return HOME; } });
  const [name, setName] = useState(initialName || '');
  const [error, setError] = useState('');
  const nameRef = useRef(null);
  const listRef = useRef(null);
  useEffect(() => {
    const t = mode === 'save' ? nameRef.current : listRef.current?.querySelector('button');
    if (!t) return;
    t.focus();
    if (mode === 'save') { const dot = name.lastIndexOf('.'); t.setSelectionRange(0, dot > 0 ? dot : name.length); }
  }, []);
  useEffect(() => { listRef.current?.scrollTo?.(0, 0); }, [dir]);
  let entries = [], failed = false;
  try {
    entries = fs.readdirSync(dir).filter((n) => !n.startsWith('.')).map((n) => {
      const path = joinPath(dir, n);
      let isDir = false;
      try { isDir = fs.statSync(path).isDirectory(); } catch (_) { /* unreadable */ }
      return { name: n, path, isDir };
    }).filter((e) => e.isDir || FILE_RE.test(e.name))
      .sort((a, b) => (a.isDir === b.isDir ? collator.compare(a.name, b.name) : a.isDir ? -1 : 1)).slice(0, 500);
  } catch (_) { failed = true; }
  const submit = (e) => {
    if (e) e.preventDefault();
    let n = name.trim();
    if (!n) { setError('Give the file a name.'); return; }
    if (!/\.[A-Za-z0-9]{1,5}$/.test(n)) n += '.csv';
    if (!validName(n)) { setError("That name can't be used for a file."); return; }
    onDone(joinPath(dir, n));
  };
  const open = (it) => { if (it.isDir) setDir(it.path); else if (mode === 'open') onDone(it.path); else { setName(it.name); setError(''); } };
  return (
    <Dialog title={mode === 'open' ? 'Open' : 'Save As'} wide onClose={onCancel} actions={[
      <button key="c" type="button" className="ss-btn" onClick={onCancel}>Cancel</button>,
      mode === 'save' ? <button key="s" type="button" className="ss-btn primary" onClick={() => submit()}>Save</button> : null,
    ]}>
      <div className="ss-picker-bar">
        <IconBtn icon="arrow_upward" label="Enclosing Folder" disabled={dir === '/'} onClick={() => setDir(parentOf(dir))} />
        <IconBtn icon="home" label="Home" onClick={() => setDir(HOME)} />
        <div className="ss-picker-path" title={dir}>{tildify(dir)}</div>
      </div>
      <div className="ss-picker-list" ref={listRef} role="listbox" aria-label={`Contents of ${tildify(dir)}`}>
        {failed && <div className="ss-picker-empty">This folder can't be read.</div>}
        {!failed && !entries.length && <div className="ss-picker-empty">No folders or CSV / TSV files here</div>}
        {entries.map((it) => (
          <button key={it.path} type="button" role="option" aria-selected={mode === 'save' && !it.isDir && it.name === name} className={`ss-picker-item${mode === 'save' && !it.isDir && it.name === name ? ' on' : ''}`}
            data-path={it.path} onClick={() => open(it)} onDoubleClick={() => { if (mode === 'save' && !it.isDir) submit(); }}>
            <Icon name={it.isDir ? 'folder' : 'table_chart'} className={it.isDir ? 'ss-folder-icon' : 'ss-file-icon'} />
            <span className="ss-picker-name">{it.name}</span>
            {it.isDir && <Icon name="chevron_right" className="ss-picker-chev" />}
          </button>
        ))}
      </div>
      {mode === 'save' && (
        <form className="ss-save-row" onSubmit={submit}>
          <label htmlFor="ss-save-name">Name</label>
          <input id="ss-save-name" ref={nameRef} value={name} spellCheck={false} autoComplete="off" onChange={(e) => { setName(e.target.value); setError(''); }} />
        </form>
      )}
      {error && <div className="ss-dialog-error" role="alert">{error}</div>}
    </Dialog>
  );
};

const CellEditor = ({ value, left, width, onChange, onKeyDown, onBlur }) => {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const t = ref.current;
    t.focus({ preventScroll: true });
    t.setSelectionRange(t.value.length, t.value.length);
  }, []);
  useLayoutEffect(() => { const t = ref.current; t.style.height = '0px'; t.style.height = `${Math.max(ROW_H, t.scrollHeight)}px`; }, [value, width]);
  return <textarea ref={ref} className="ss-editor" value={value} spellCheck={false} aria-label="Cell contents" style={{ left, width }} onChange={onChange} onKeyDown={onKeyDown} onBlur={onBlur} />;
};

const Welcome = ({ onNew, onOpen, onOpenPath, onOpenDraft }) => {
  const recent = loadFiles().filter((f) => { try { return fs.existsSync(f.path); } catch (_) { return false; } }).slice(0, 8);
  const drafts = listDrafts().slice(0, 6);
  return (
    <div className="ss-welcome">
      <div className="ss-hero">
        <div className="ss-hero-icon"><Icon name="table_chart" /></div>
        <h1>Spreadsheet</h1>
        <p>Open a CSV or TSV file, or start a new sheet. Formulas like =SUM(B2:B9) work as well.</p>
        <div className="ss-hero-actions">
          <button type="button" className="ss-btn primary" onClick={onNew}><Icon name="add" />New Spreadsheet</button>
          <button type="button" className="ss-btn" onClick={onOpen}><Icon name="folder_open" />Open…</button>
        </div>
      </div>
      {drafts.length > 0 && (
        <section className="ss-list" aria-label="Unsaved changes">
          <h2>Unsaved Changes</h2>
          {drafts.map((d) => (
            <button key={d.key} type="button" className="ss-list-item ss-draft" onClick={() => onOpenDraft(d)}>
              <Icon name="history" />
              <span className="ss-list-name">{d.path ? baseName(d.path) : d.name || 'Untitled'}</span>
              <span className="ss-list-sub">{relTime(d.when || 0)}</span>
            </button>
          ))}
        </section>
      )}
      {recent.length > 0 && (
        <section className="ss-list" aria-label="Recent files">
          <h2>Recent</h2>
          {recent.map((f) => (
            <button key={f.path} type="button" className="ss-list-item ss-recent" title={f.path} data-path={f.path} onClick={() => onOpenPath(f.path)}>
              <Icon name="table_chart" />
              <span className="ss-list-name">{baseName(f.path)}</span>
              <span className="ss-list-sub">{tildify(parentOf(f.path))}</span>
            </button>
          ))}
        </section>
      )}
      <p className="ss-hint">You can also drop a CSV file here.</p>
    </div>
  );
};

// ── App ──────────────────────────────────────────────────────────────────────
const EMPTY = [];
const App = ({ props, hostDoc, initialPath }) => {
  const [book, setBookState] = useState(null);   // { path, name, fmt, header, data, key }
  const [saved, setSavedState] = useState(null); // { data, fmt } as last read or written; null: never saved
  const [sel, setSel] = useState({ r: 0, c: 0, er: 0, ec: 0 }); // active cell (r, c) and the range's far corner, in view rows
  const [edit, setEditState] = useState(null);   // { r, c, value, mode: 'replace' | 'edit', from: 'cell' | 'bar' }
  const [colW, setColW] = useState([]);
  const [filters, setFilters] = useState({});
  const [showFilters, setShowFilters] = useState(false);
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [toast, setToast] = useState(null);
  const [draft, setDraftState] = useState(null);
  const [dropping, setDropping] = useState(false);
  const [vp, setVp] = useState({ top: 0, left: 0, h: 600, w: 1000 });
  // Latest values for document listeners and for actions that run one after another.
  const st = useRef({ book: null, saved: null, edit: null, draft: null }).current;
  const undoStack = useRef([]).current, redoStack = useRef([]).current;
  const scrollRef = useRef(null), barRef = useRef(null), searchRef = useRef(null);
  const dragRef = useRef(null), clipRef = useRef(null), revealRef = useRef(null), toastTimer = useRef(0);
  const untitledKey = useRef(`u-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`).current;

  const setBook = (b) => { st.book = b; setBookState(b); };
  const setSaved = (s) => { st.saved = s; setSavedState(s); };
  const setEdit = (e) => { st.edit = e; setEditState(e); };
  const setDraft = (d) => { st.draft = d; setDraftState(d); };
  const isDirty = () => !!st.book && (!st.saved || st.book.data !== st.saved.data || st.book.fmt !== st.saved.fmt);
  const dirty = !!book && (!saved || book.data !== saved.data || book.fmt !== saved.fmt);

  // ── Derived view ──
  const data = book ? book.data : EMPTY;
  const F = book && book.header ? 1 : 0; // frozen header rows
  const sheet = useMemo(() => makeSheet(data), [data]);
  const width = useMemo(() => dataWidth(data), [data]);
  const lastRow = useMemo(() => lastDataRow(data), [data]);
  const colCount = Math.max(width + EXTRA_COLS, width ? 0 : BLANK_COLS);
  const activeFilters = useMemo(() => Object.entries(filters).map(([c, v]) => [+c, parseFilter(v)]).filter(([, f]) => f), [filters]);
  const q = query.trim().toLowerCase();
  const viewRows = useMemo(() => {
    if (!activeFilters.length && !q) return null;
    const out = F ? [0] : [];
    for (let r = F; r <= lastRow; r++) {
      if (!activeFilters.every(([c, f]) => f(sheet, r, c))) continue;
      if (q) { let hit = false; for (let c = 0; c < width && !hit; c++) hit = sheet.display(r, c).toLowerCase().includes(q); if (!hit) continue; }
      out.push(r);
    }
    return out;
  }, [sheet, activeFilters, q, F, lastRow, width]);
  const viewCount = viewRows ? viewRows.length : Math.max(lastRow + 1 + EXTRA_ROWS, BLANK_ROWS);
  const rowAt = (vr) => (viewRows ? viewRows[vr] : vr);
  const lefts = useMemo(() => { const a = [0]; for (let c = 0; c < colCount; c++) a.push(a[c] + (colW[c] || COL_W)); return a; }, [colW, colCount]);
  const totalW = lefts[colCount];
  const headH = HEAD_H + (showFilters ? FILTER_H : 0) + F * ROW_H;
  const bodyCount = Math.max(0, viewCount - F);
  const lastVr = viewRows ? Math.max(0, viewRows.length - 1) : Math.max(0, lastRow);
  const lastC = Math.max(0, width - 1);
  const sr0 = Math.min(sel.r, sel.er), sr1 = Math.max(sel.r, sel.er), sc0 = Math.min(sel.c, sel.ec), sc1 = Math.max(sel.c, sel.ec);
  const multi = sr0 !== sr1 || sc0 !== sc1;
  const dataRows = Math.max(0, lastRow + 1 - F);
  Object.assign(st, { sel, colW, dialog, viewCount, colCount });

  // ── Feedback ──
  const flash = (msg, kind = '', action = null) => {
    clearTimeout(toastTimer.current);
    setToast({ msg, kind, action, id: Date.now() });
    toastTimer.current = setTimeout(() => setToast(null), action ? 6000 : kind === 'err' ? 4200 : 2400);
  };
  const focusGrid = () => requestAnimationFrame(() => { if (scrollRef.current) scrollRef.current.focus({ preventScroll: true }); });

  // ── Documents ──
  const showBook = (b, savedState, widths) => {
    undoStack.length = 0; redoStack.length = 0;
    setEdit(null); setMenu(null); setFilters({}); setQuery(''); setShowFilters(false);
    setBook(b); setSaved(savedState); setColW(widths || []);
    const r = b.header && b.data.length > 1 ? 1 : 0;
    setSel({ r, c: 0, er: r, ec: 0 });
    if (scrollRef.current) { scrollRef.current.scrollTop = 0; scrollRef.current.scrollLeft = 0; }
    focusGrid();
  };
  const openFile = (path) => {
    let text;
    try {
      if (fs.statSync(path).isDirectory()) throw new Error("it's a folder");
      text = String(fs.readFileSync(path, 'utf8'));
    } catch (e) { flash(`Couldn't open ${baseName(path)}: ${errMsg(e)}`, 'err'); return false; }
    const { data: rows, fmt } = readTable(text, path);
    const pref = filePrefs(path);
    const header = pref && typeof pref.header === 'boolean' ? pref.header : guessHeader(rows);
    const key = `f-${hashStr(path)}`;
    showBook({ path, name: baseName(path), data: rows, fmt, header, key }, { data: rows, fmt },
      pref && Array.isArray(pref.widths) ? pref.widths.map((w) => clamp(+w || COL_W, MIN_COL_W, MAX_COL_W)) : initialWidths(rows, header));
    rememberFile(path, { header }, true);
    const d = readDraft(key);
    if (d && d.text !== writeTable(rows, fmt)) setDraft(d); else { if (d) removeDraft(key); setDraft(null); }
    return true;
  };
  const newSheet = () => {
    const rows = [];
    const fmt = defaultFmt();
    showBook({ path: null, name: 'Untitled.csv', data: rows, fmt, header: false, key: untitledKey }, { data: rows, fmt }, []);
    setDraft(null);
  };
  // A file from the computer, or an untitled draft: unsaved until Save As.
  const openUnsaved = (text, name, key, header, delim) => {
    const parsed = delim ? { data: parseDelimited(text.replace(/^﻿/, ''), delim), fmt: { ...defaultFmt(), delim } } : readTable(text, name);
    const h = typeof header === 'boolean' ? header : guessHeader(parsed.data);
    showBook({ path: null, name, data: parsed.data, fmt: parsed.fmt, header: h, key }, null, initialWidths(parsed.data, h));
    setDraft(null);
  };
  const openDraft = (d) => {
    if (d.path && fs.existsSync(d.path)) { guard(() => openFile(d.path)); return; }
    guard(() => openUnsaved(d.text, d.path ? baseName(d.path) : d.name || 'Untitled.csv', d.key, d.header, d.fmt && d.fmt.delim));
  };
  // Unsaved changes ask first: Save, Don't Save or Cancel.
  const guard = (then) => {
    if (st.edit) commitEdit(0, 0, false);
    if (isDirty()) setDialog({ kind: 'unsaved', then }); else then();
  };
  const openDialog = () => {
    const recent = loadFiles()[0];
    setMenu(null);
    setDialog({ kind: 'open', start: st.book && st.book.path ? parentOf(st.book.path) : recent ? parentOf(recent.path) : HOME });
  };
  const writeBook = (path, fmt, after) => {
    const b = st.book;
    try { mkdirp(parentOf(path)); fs.writeFileSync(path, writeTable(b.data, fmt)); } catch (e) { flash(`Couldn't save: ${errMsg(e)}`, 'err'); return; }
    const key = `f-${hashStr(path)}`;
    removeDraft(b.key);
    if (key !== b.key) removeDraft(key);
    setDraft(null);
    const nb = { ...b, path, name: baseName(path), fmt, key };
    setBook(nb);
    setSaved({ data: nb.data, fmt });
    rememberFile(path, { header: nb.header, widths: st.colW }, true);
    flash(`Saved “${nb.name}”`);
    if (after) after();
  };
  const save = (after) => {
    if (!st.book) return;
    if (st.edit) commitEdit(0, 0, false);
    if (!st.book.path) saveAs(after); else writeBook(st.book.path, st.book.fmt, after);
  };
  const saveAs = (after) => {
    if (!st.book) return;
    if (st.edit) commitEdit(0, 0, false);
    const b = st.book;
    const ext = b.fmt.delim === '\t' ? '.tsv' : '.csv';
    setMenu(null);
    setDialog({ kind: 'save', start: b.path ? parentOf(b.path) : HOME, name: b.path || /\.[A-Za-z0-9]{1,5}$/.test(b.name) ? b.name : b.name + ext, after });
  };
  // The extension picks the delimiter: .tsv saves tabs, .csv commas (or the file's own ; or |).
  const fmtFor = (path, fmt) => (/\.(tsv|tab)$/i.test(path) ? (fmt.delim === '\t' ? fmt : { ...fmt, delim: '\t' }) : /\.csv$/i.test(path) && fmt.delim === '\t' ? { ...fmt, delim: ',' } : fmt);
  const onSavePicked = (path, after) => {
    const fmt = fmtFor(path, st.book.fmt);
    if (path !== st.book.path && fs.existsSync(path)) { setDialog({ kind: 'replace', path, fmt, after }); return; }
    setDialog(null);
    writeBook(path, fmt, after);
  };
  const restoreDraft = () => {
    const d = st.draft, b = st.book;
    if (!d || !b) return;
    setDraft(null);
    commit(parseDelimited(d.text.replace(/^﻿/, ''), (d.fmt && d.fmt.delim) || b.fmt.delim));
    flash('Restored your unsaved changes.');
  };
  const discardDraft = () => { if (st.book) removeDraft(st.book.key); setDraft(null); focusGrid(); };
  // Unsaved edits are written to a draft a moment after each change, and when the window closes.
  const flushDraft = () => {
    const b = st.book;
    if (!b) return;
    if (isDirty()) writeJson(draftPath(b.key), { path: b.path, name: b.name, when: Date.now(), header: b.header, fmt: b.fmt, text: writeTable(b.data, b.fmt) });
    else if (!st.draft) removeDraft(b.key);
  };

  // ── Editing ──
  const commit = (next, nextSel, nextColW) => {
    const b = st.book;
    if (!b || next === b.data) return;
    undoStack.push({ data: b.data, sel: st.sel, colW: st.colW });
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
    setBook({ ...b, data: next });
    if (nextSel) setSel(nextSel);
    if (nextColW) setColW(nextColW);
  };
  const step = (from, to) => {
    const u = from.pop();
    if (!u || !st.book) return;
    to.push({ data: st.book.data, sel: st.sel, colW: st.colW });
    setEdit(null);
    setBook({ ...st.book, data: u.data });
    setSel(u.sel);
    setColW(u.colW);
  };
  const undo = () => step(undoStack, redoStack);
  const redo = () => step(redoStack, undoStack);
  const changeCells = (changes, nextSel) => {
    const real = changes.filter(({ r, c, v }) => rawOf(st.book.data, r, c) !== v);
    if (real.length) commit(withCells(st.book.data, real), nextSel); else if (nextSel) setSel(nextSel);
  };
  const go = (r, c, extend) => {
    r = clamp(r, 0, Math.max(0, st.viewCount - 1));
    c = clamp(c, 0, st.colCount - 1);
    revealRef.current = [r, c];
    setSel(extend ? { ...st.sel, er: r, ec: c } : { r, c, er: r, ec: c });
  };
  const startEdit = (mode, ch = '') => {
    const s = st.sel, r = rowAt(s.r);
    if (r == null || !st.book) return;
    revealRef.current = [s.r, s.c];
    setSel({ r: s.r, c: s.c, er: s.r, ec: s.c });
    setEdit({ r: s.r, c: s.c, value: mode === 'replace' ? ch : rawOf(st.book.data, r, s.c), mode, from: 'cell' });
  };
  const commitEdit = (dr = 0, dc = 0, focus = true) => {
    const ed = st.edit;
    if (!ed) return;
    setEdit(null);
    const r = rowAt(ed.r);
    const v = ed.value.replace(/\r/g, '');
    if (r != null && v !== rawOf(st.book.data, r, ed.c)) commit(withCells(st.book.data, [{ r, c: ed.c, v }]));
    if (dr || dc) go(ed.r + dr, ed.c + dc); else setSel({ r: ed.r, c: ed.c, er: ed.r, ec: ed.c });
    if (focus) focusGrid();
  };
  const cancelEdit = () => { setEdit(null); focusGrid(); };
  const selRows = () => { const out = []; for (let vr = sr0; vr <= sr1; vr++) { const r = rowAt(vr); if (r != null) out.push(r); } return out; };
  const clearSel = () => {
    const changes = [];
    for (const r of selRows()) { if (r >= st.book.data.length) break; for (let c = sc0; c <= sc1; c++) if (rawOf(st.book.data, r, c)) changes.push({ r, c, v: '' }); }
    if (changes.length) commit(withCells(st.book.data, changes));
  };
  const copySel = () => {
    const rows = selRows().filter((r) => r <= Math.max(lastRow, rowAt(sr0)));
    if (rows.length * (sc1 - sc0 + 1) > MAX_RANGE) { flash('That selection is too big to copy.', 'err'); return null; }
    const quote = (s) => (/[\t\n\r"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const cells = [], shown = [];
    for (const r of rows) {
      const rowRaw = [], rowShown = [];
      for (let c = sc0; c <= sc1; c++) { rowRaw.push(rawOf(st.book.data, r, c)); rowShown.push(quote(sheet.display(r, c))); }
      cells.push(rowRaw); shown.push(rowShown.join('\t'));
    }
    const text = shown.join('\n');
    clipRef.current = { text, cells, rows, c: sc0 };
    return text;
  };
  // Pasting text this window copied keeps its formulas, with their references moved along.
  const pasteText = (text) => {
    if (!st.book || text == null) return;
    const clip = clipRef.current && clipRef.current.text === text ? clipRef.current : null;
    const cells = clip ? clip.cells : parseDelimited(text.replace(/\r?\n$/, ''), '\t');
    if (!cells.length) return;
    const fill = cells.length === 1 && cells[0].length === 1 && multi;
    const nRows = fill ? sr1 - sr0 + 1 : cells.length;
    const nCols = fill ? sc1 - sc0 + 1 : cells.reduce((m, row) => Math.max(m, row.length), 1);
    const changes = [];
    let endVr = sr0;
    for (let i = 0; i < nRows; i++) {
      const vr = sr0 + i, r = rowAt(vr);
      if (r == null) break;
      endVr = vr;
      for (let j = 0; j < nCols; j++) {
        const si = fill ? 0 : i, sj = fill ? 0 : j, c = sc0 + j;
        let v = (cells[si] && cells[si][sj]) || '';
        if (clip && isFormula(v)) {
          const dr = r - clip.rows[si], dc = c - (clip.c + sj);
          v = mapRefs(v, (rr, cc, absC, absR) => { const nr = absR ? rr : rr + dr, nc = absC ? cc : cc + dc; return nr < 0 || nc < 0 ? null : [nr, nc]; });
        }
        changes.push({ r, c, v });
      }
    }
    changeCells(changes, { r: sr0, c: sc0, er: endVr, ec: sc0 + nCols - 1 });
  };
  const insertRows = (below) => {
    const rows = selRows();
    if (!rows.length) return;
    const n = rows.length, at = below ? rows[rows.length - 1] + 1 : rows[0];
    const d = st.book.data.slice();
    while (d.length < at) d.push([]);
    d.splice(at, 0, ...Array.from({ length: n }, () => []));
    commit(fixFormulas(d, (r, c) => [r >= at ? r + n : r, c]), viewRows ? null : { r: at, c: sc0, er: at + n - 1, ec: sc1 });
  };
  const deleteRows = () => {
    const rows = selRows().filter((r) => r < st.book.data.length);
    if (!rows.length) return;
    const gone = new Set(rows), sorted = [...gone].sort((a, b) => a - b);
    const before = (r) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < r) lo = m + 1; else hi = m; } return lo; };
    const d = st.book.data.filter((_, i) => !gone.has(i));
    commit(fixFormulas(d, (r, c) => (gone.has(r) ? null : [r - before(r), c])), { r: sr0, c: sel.c, er: sr0, ec: sel.c });
    flash(`Deleted ${plural(sorted.length, 'row')}`, '', { label: 'Undo', run: undo });
  };
  const insertCols = (right) => {
    const n = sc1 - sc0 + 1, at = right ? sc1 + 1 : sc0;
    const d = st.book.data.map((row) => (row && row.length > at ? [...row.slice(0, at), ...new Array(n).fill(''), ...row.slice(at)] : row));
    const w = st.colW.slice();
    while (w.length < at) w.push(COL_W);
    w.splice(at, 0, ...new Array(n).fill(COL_W));
    commit(fixFormulas(d, (r, c) => [r, c >= at ? c + n : c]), { r: sel.r, c: at, er: sel.er, ec: at + n - 1 }, w);
  };
  const deleteCols = () => {
    const n = sc1 - sc0 + 1;
    const d = st.book.data.map((row) => (row && row.length > sc0 ? [...row.slice(0, sc0), ...row.slice(sc1 + 1)] : row));
    const w = st.colW.slice();
    w.splice(sc0, n);
    commit(fixFormulas(d, (r, c) => (c >= sc0 && c <= sc1 ? null : [r, c > sc1 ? c - n : c])), { r: sel.r, c: sc0, er: sel.r, ec: sc0 }, w);
    flash(`Deleted ${plural(n, 'column')}`, '', { label: 'Undo', run: undo });
  };
  const colTitle = (c) => (F && rawOf(data, 0, c).trim() ? `“${rawOf(data, 0, c).trim()}”` : `column ${colName(c)}`);
  const sortBy = (c, asc) => {
    const d = st.book.data, top = st.book.header ? 1 : 0, last = lastDataRow(d);
    if (last <= top) return;
    const body = [];
    for (let r = top; r <= last; r++) body.push({ row: d[r], v: sheet.valueAt(r, c), i: r });
    body.sort((x, y) => compareForSort(x.v, y.v, asc) || x.i - y.i);
    commit(d.slice(0, top).concat(body.map((x) => x.row), d.slice(last + 1)));
    flash(`Sorted by ${colTitle(c)}, ${asc ? 'A to Z' : 'Z to A'}`, '', { label: 'Undo', run: undo });
  };
  const filterTo = (c, value) => { setShowFilters(true); setFilters((f) => ({ ...f, [c]: `=${value}` })); };
  const clearFilters = () => { setFilters({}); setQuery(''); focusGrid(); };
  const fitColumn = (c) => {
    const w = st.colW.slice();
    while (w.length <= c) w.push(COL_W);
    w[c] = fitWidth(sheet, st.book.data, c, !!st.book.header);
    setColW(w);
    if (st.book.path) rememberFile(st.book.path, { widths: w }, false);
  };
  const toggleHeader = () => {
    const b = st.book;
    setBook({ ...b, header: !b.header });
    if (b.path) rememberFile(b.path, { header: !b.header }, false);
    focusGrid();
  };
  const setDelim = (delim) => { const b = st.book; if (b.fmt.delim !== delim) setBook({ ...b, fmt: { ...b.fmt, delim } }); };
  const selectAll = () => setSel({ r: 0, c: 0, er: lastVr, ec: lastC });
  // Moves to the next / previous cell that matches the search.
  const findNext = (back) => {
    if (!q) return;
    const n = viewCount, cols = Math.max(1, width);
    let vr = sel.r, c = sel.c;
    for (let i = 0; i < n * cols; i++) {
      c += back ? -1 : 1;
      if (c >= cols) { c = 0; vr = (vr + 1) % n; } else if (c < 0) { c = cols - 1; vr = (vr - 1 + n) % n; }
      const r = rowAt(vr);
      if (r != null && sheet.display(r, c).toLowerCase().includes(q)) { go(vr, c); return; }
    }
  };

  // ── Menus ──
  const rowsLabel = () => (sr1 - sr0 + 1 === 1 ? 'Row' : `${sr1 - sr0 + 1} Rows`);
  const colsLabel = () => (sc1 - sc0 + 1 === 1 ? 'Column' : `${sc1 - sc0 + 1} Columns`);
  const cellMenuItems = (c) => {
    const r = rowAt(sel.r);
    const value = r == null ? '' : sheet.display(r, sel.c);
    return [
      { label: 'Cut', icon: 'content_cut', kbd: `${MOD}X`, run: () => { if (copySel() != null) clearSel(); } },
      { label: 'Copy', icon: 'content_copy', kbd: `${MOD}C`, run: () => { const t = copySel(); if (t != null) navigator.clipboard?.writeText?.(t)?.catch?.(() => {}); } },
      { label: 'Paste', icon: 'content_paste', kbd: `${MOD}V`, disabled: !clipRef.current, run: () => pasteText(clipRef.current.text) },
      '-',
      { label: `Insert ${rowsLabel()} Above`, icon: 'add_row_above', run: () => insertRows(false) },
      { label: `Insert ${rowsLabel()} Below`, icon: 'add_row_below', run: () => insertRows(true) },
      { label: `Delete ${rowsLabel()}`, icon: 'delete', run: deleteRows },
      '-',
      { label: `Insert ${colsLabel()} Left`, icon: 'add_column_left', run: () => insertCols(false) },
      { label: `Insert ${colsLabel()} Right`, icon: 'add_column_right', run: () => insertCols(true) },
      { label: `Delete ${colsLabel()}`, icon: 'delete_sweep', run: deleteCols },
      '-',
      { label: 'Sort A to Z', icon: 'arrow_upward', run: () => sortBy(c, true) },
      { label: 'Sort Z to A', icon: 'arrow_downward', run: () => sortBy(c, false) },
      value ? { label: `Show Only “${value.length > 24 ? value.slice(0, 23) + '…' : value}”`, icon: 'filter_alt', run: () => filterTo(sel.c, value) } : null,
      '-',
      { label: 'Clear Contents', icon: 'backspace', kbd: 'Delete', run: clearSel },
    ];
  };
  const colMenuItems = (c) => [
    { label: 'Sort A to Z', icon: 'arrow_upward', run: () => sortBy(c, true) },
    { label: 'Sort Z to A', icon: 'arrow_downward', run: () => sortBy(c, false) },
    { label: 'Filter…', icon: 'filter_alt', run: () => { setShowFilters(true); requestAnimationFrame(() => scrollRef.current?.querySelector(`.ss-filter[data-c="${c}"] input`)?.focus()); } },
    '-',
    { label: 'Fit Width to Contents', icon: 'fit_width', run: () => fitColumn(c) },
    '-',
    { label: `Insert ${colsLabel()} Left`, icon: 'add_column_left', run: () => insertCols(false) },
    { label: `Insert ${colsLabel()} Right`, icon: 'add_column_right', run: () => insertCols(true) },
    { label: `Delete ${colsLabel()}`, icon: 'delete_sweep', run: deleteCols },
  ];
  const selectCols = (a, b) => setSel({ r: 0, c: a, er: lastVr, ec: b });
  const openColMenu = (c, el) => {
    if (!(sc0 <= c && c <= sc1 && sr0 === 0 && sr1 >= lastVr)) selectCols(c, c);
    const r = el.getBoundingClientRect();
    setMenu({ x: r.left, y: r.bottom + 4, items: colMenuItems(c) });
  };
  const moreMenu = (el) => {
    const r = el.getBoundingClientRect();
    const b = st.book;
    setMenu({ x: r.left, y: r.bottom + 6, items: [
      { label: 'New Spreadsheet', icon: 'add', run: () => guard(newSheet) },
      { label: 'Open…', icon: 'folder_open', kbd: `${MOD}O`, run: openDialog },
      '-',
      { label: 'Save', icon: 'save', kbd: `${MOD}S`, run: () => save() },
      { label: 'Save As…', icon: 'save_as', kbd: `${SHIFT}${MOD}S`, run: () => saveAs() },
      { label: 'Revert to Saved', icon: 'restore', disabled: !b.path || !dirty, run: () => setDialog({ kind: 'revert' }) },
      '-',
      { label: 'Show in Files', icon: 'folder', disabled: !b.path, run: () => { try { platform.host.openWindow('explorer', parentOf(b.path)); } catch (_) { /* no Files */ } } },
      '-',
      ...DELIMS.map(([d, label]) => ({ label: `${label}-Separated`, checked: b.fmt.delim === d, run: () => setDelim(d) })),
    ] });
  };

  // ── Grid events ──
  const kindOf = (el) => el && el.closest && el.closest('[data-kind]');
  const onGridMouseDown = (e) => {
    const t = e.target;
    if (t.closest('input, textarea, button, .ss-resize')) return;
    const el = kindOf(t);
    if (!el) return;
    if (st.edit) commitEdit(0, 0, false);
    const kind = el.dataset.kind;
    const vr = el.dataset.r != null ? +el.dataset.r : 0, c = el.dataset.c != null ? +el.dataset.c : 0;
    const inside = vr >= sr0 && vr <= sr1 && c >= sc0 && c <= sc1;
    if (e.button === 2) { // keep a selection the click is in, so the menu acts on all of it
      if (kind === 'cell' && !inside) setSel({ r: vr, c, er: vr, ec: c });
      else if (kind === 'col' && !(c >= sc0 && c <= sc1 && sr0 === 0 && sr1 >= lastVr)) selectCols(c, c);
      else if (kind === 'row' && !(vr >= sr0 && vr <= sr1 && sc0 === 0)) setSel({ r: vr, c: 0, er: vr, ec: lastC });
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    scrollRef.current.focus({ preventScroll: true });
    const s = st.sel;
    if (kind === 'cell') setSel(e.shiftKey ? { ...s, er: vr, ec: c } : { r: vr, c, er: vr, ec: c });
    else if (kind === 'col') setSel(e.shiftKey ? { r: 0, c: s.c, er: lastVr, ec: c } : { r: 0, c, er: lastVr, ec: c });
    else if (kind === 'row') setSel(e.shiftKey ? { r: s.r, c: 0, er: vr, ec: lastC } : { r: vr, c: 0, er: vr, ec: lastC });
    else if (kind === 'corner') { selectAll(); return; }
    dragRef.current = { kind };
  };
  const onGridDoubleClick = (e) => {
    const el = kindOf(e.target);
    if (el && el.dataset.kind === 'cell' && !e.target.closest('textarea')) startEdit('edit');
  };
  const onGridContextMenu = (e) => {
    const el = kindOf(e.target);
    if (!el || e.target.closest('textarea, input')) return;
    e.preventDefault();
    const kind = el.dataset.kind;
    const c = el.dataset.c != null ? +el.dataset.c : sel.c;
    setMenu({ x: e.clientX, y: e.clientY, items: kind === 'col' || kind === 'corner' ? colMenuItems(c) : cellMenuItems(c) });
  };
  const startResize = (e, c) => {
    e.preventDefault(); e.stopPropagation();
    dragRef.current = { kind: 'resize', c, x: e.clientX, w: colW[c] || COL_W };
  };
  const onGridKeyDown = (e) => {
    if (st.edit || e.target !== scrollRef.current) return;
    const mod = e.metaKey || e.ctrlKey;
    const s = st.sel;
    const page = Math.max(1, Math.floor((vp.h - headH) / ROW_H) - 1);
    const ext = e.shiftKey;
    const from = ext ? { r: s.er, c: s.ec } : { r: s.r, c: s.c };
    const keys = {
      ArrowUp: () => go(mod ? 0 : from.r - 1, from.c, ext),
      ArrowDown: () => go(mod ? lastVr : from.r + 1, from.c, ext),
      ArrowLeft: () => go(from.r, mod ? 0 : from.c - 1, ext),
      ArrowRight: () => go(from.r, mod ? lastC : from.c + 1, ext),
      PageUp: () => go(from.r - page, from.c, ext),
      PageDown: () => go(from.r + page, from.c, ext),
      Home: () => go(mod ? 0 : from.r, 0, ext),
      End: () => go(mod ? lastVr : from.r, lastC, ext),
      Tab: () => go(s.r, s.c + (e.shiftKey ? -1 : 1)),
      Enter: () => startEdit('edit'),
      F2: () => startEdit('edit'),
      Delete: clearSel,
      Backspace: clearSel,
      Escape: () => setSel({ r: s.r, c: s.c, er: s.r, ec: s.c }),
    };
    if (keys[e.key] && !(mod && (e.key === 'Enter' || e.key === 'Tab'))) { e.preventDefault(); keys[e.key](); return; }
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); return; }
    if (!mod && !e.altKey && e.key.length === 1) { e.preventDefault(); startEdit('replace', e.key); }
  };
  const onEditorKeyDown = (e) => {
    const ed = st.edit;
    if (e.key === 'Enter' && e.altKey) {
      e.preventDefault();
      const t = e.target, at = t.selectionStart;
      setEdit({ ...ed, value: `${t.value.slice(0, at)}\n${t.value.slice(t.selectionEnd)}` });
      requestAnimationFrame(() => t.setSelectionRange(at + 1, at + 1));
    } else if (e.key === 'Enter') { e.preventDefault(); commitEdit(e.shiftKey ? -1 : 1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); commitEdit(0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
    else if (ed && ed.mode === 'replace' && ed.from === 'cell' && /^Arrow/.test(e.key) && !e.shiftKey) {
      e.preventDefault();
      const d = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
      commitEdit(d[0], d[1]);
    }
  };
  // Leaving the editor (or the formula bar) for anything but the other one keeps the edit.
  const onEditBlur = () => setTimeout(() => {
    const a = hostDoc.activeElement;
    if (st.edit && a !== barRef.current && !(a && a.classList && a.classList.contains('ss-editor'))) commitEdit(0, 0, false);
  }, 0);
  const activeRow = book ? rowAt(sel.r) : null;
  const barValue = edit ? edit.value : activeRow == null ? '' : rawOf(data, activeRow, sel.c);
  const onBarFocus = () => { if (!st.edit && activeRow != null) setEdit({ r: sel.r, c: sel.c, value: barValue, mode: 'edit', from: 'bar' }); };
  const onBarChange = (e) => setEdit({ ...(st.edit || { r: sel.r, c: sel.c, mode: 'edit' }), value: e.target.value, from: 'bar' });
  const onBarKeyDown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitEdit(1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); commitEdit(0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  };

  // Document-level listeners read these through st.act (always the latest render's).
  st.act = { save, saveAs, openDialog, undo, redo, copySel, clearSel, pasteText, multi, commitEdit };

  // ── Effects ──
  useEffect(() => {
    hostDoc.defaultView.__spreadsheet = { state: () => st };
    if (initialPath) { if (!openFile(initialPath)) setBook(null); }
    const offDestroy = props.onDestroy(() => flushDraft());
    const inGrid = () => hostDoc.activeElement === scrollRef.current && !st.edit && st.book;
    const onCopy = (e) => { if (!inGrid()) return; const t = st.act.copySel(); if (t == null) return; e.clipboardData.setData('text/plain', t); e.preventDefault(); };
    const onCut = (e) => { if (!inGrid()) return; const t = st.act.copySel(); if (t == null) return; e.clipboardData.setData('text/plain', t); e.preventDefault(); st.act.clearSel(); };
    const onPaste = (e) => { if (!inGrid()) return; e.preventDefault(); st.act.pasteText(e.clipboardData.getData('text/plain')); };
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (st.dialog && k !== 'z') return;
      if (k === 's') { e.preventDefault(); if (st.book) { if (e.shiftKey) st.act.saveAs(); else st.act.save(); } }
      else if (k === 'o') { e.preventDefault(); st.act.openDialog(); }
      else if (k === 'f') { e.preventDefault(); if (st.book && searchRef.current) { searchRef.current.focus(); searchRef.current.select(); } }
      else if ((k === 'z' || k === 'y') && st.book && !st.dialog && !isTextField(hostDoc.activeElement)) { e.preventDefault(); if (k === 'y' || e.shiftKey) st.act.redo(); else st.act.undo(); }
    };
    const onMove = (e) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === 'resize') { const w = st.colW.slice(); while (w.length <= d.c) w.push(COL_W); w[d.c] = clamp(d.w + e.clientX - d.x, MIN_COL_W, MAX_COL_W); setColW(w); return; }
      const s = scrollRef.current;
      if (!s) return;
      const rect = s.getBoundingClientRect();
      if (e.clientY > rect.bottom - 14) s.scrollTop += ROW_H; else if (e.clientY < rect.top + 40 && d.kind !== 'col') s.scrollTop -= ROW_H;
      if (e.clientX > rect.right - 14) s.scrollLeft += 40; else if (e.clientX < rect.left + RN_W && d.kind !== 'row') s.scrollLeft -= 40;
      const el = kindOf(hostDoc.elementFromPoint(e.clientX, e.clientY));
      if (!el) return;
      const vr = el.dataset.r != null ? +el.dataset.r : null, c = el.dataset.c != null ? +el.dataset.c : null;
      if (d.kind === 'cell' && vr != null && c != null) setSel((x) => (x.er === vr && x.ec === c ? x : { ...x, er: vr, ec: c }));
      else if (d.kind === 'col' && c != null) setSel((x) => (x.ec === c ? x : { ...x, ec: c }));
      else if (d.kind === 'row' && vr != null) setSel((x) => (x.er === vr ? x : { ...x, er: vr }));
    };
    const onUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      if (d && d.kind === 'resize' && st.book && st.book.path) rememberFile(st.book.path, { widths: st.colW }, false);
    };
    hostDoc.addEventListener('copy', onCopy);
    hostDoc.addEventListener('cut', onCut);
    hostDoc.addEventListener('paste', onPaste);
    hostDoc.addEventListener('keydown', onKey, true);
    hostDoc.addEventListener('mousemove', onMove);
    hostDoc.addEventListener('mouseup', onUp);
    return () => {
      if (typeof offDestroy === 'function') offDestroy();
      hostDoc.removeEventListener('copy', onCopy);
      hostDoc.removeEventListener('cut', onCut);
      hostDoc.removeEventListener('paste', onPaste);
      hostDoc.removeEventListener('keydown', onKey, true);
      hostDoc.removeEventListener('mousemove', onMove);
      hostDoc.removeEventListener('mouseup', onUp);
    };
  }, []);
  useEffect(() => { // the draft follows the edits
    if (!book) return undefined;
    const t = setTimeout(flushDraft, 900);
    return () => clearTimeout(t);
  }, [book, saved]);
  useEffect(() => { props.setTitle?.(book ? `${book.name}${dirty ? ' — Edited' : ''}` : 'Spreadsheet'); }, [book && book.name, dirty]);
  useEffect(() => { // the selection stays inside the rows and columns there are
    const r = Math.min(sel.r, viewCount - 1), er = Math.min(sel.er, viewCount - 1), c = Math.min(sel.c, colCount - 1), ec = Math.min(sel.ec, colCount - 1);
    if (r !== sel.r || er !== sel.er || c !== sel.c || ec !== sel.ec) setSel({ r: Math.max(0, r), c: Math.max(0, c), er: Math.max(0, er), ec: Math.max(0, ec) });
  }, [viewCount, colCount]);
  useLayoutEffect(() => {
    const s = scrollRef.current;
    if (!s) return undefined;
    const measure = () => setVp((v) => (v.h === s.clientHeight && v.w === s.clientWidth ? v : { ...v, h: s.clientHeight, w: s.clientWidth }));
    measure();
    const ro = new hostDoc.defaultView.ResizeObserver(measure);
    ro.observe(s);
    return () => ro.disconnect();
  }, [!!book]);
  useLayoutEffect(() => { // keyboard moves keep the cell in view
    const rv = revealRef.current, s = scrollRef.current;
    if (!rv || !s) return;
    revealRef.current = null;
    const [vr, c] = rv;
    if (vr >= F) {
      const top = (vr - F) * ROW_H, room = s.clientHeight - headH;
      if (top < s.scrollTop) s.scrollTop = top; else if (top + ROW_H > s.scrollTop + room) s.scrollTop = top + ROW_H - room;
    }
    const x = lefts[c] || 0, x2 = lefts[c + 1] || x, roomX = s.clientWidth - RN_W;
    if (x < s.scrollLeft) s.scrollLeft = x; else if (x2 > s.scrollLeft + roomX) s.scrollLeft = Math.min(x, x2 - roomX);
  });

  const stats = useMemo(() => {
    if (!book || !multi) return null;
    let count = 0, nums = 0, sum = 0, cells = 0;
    // The header row holds labels, not data: a selected column counts only its values.
    for (let vr = Math.max(sr0, F); vr <= sr1; vr++) {
      const r = rowAt(vr);
      if (r == null || r > lastRow) continue;
      for (let c = sc0; c <= sc1; c++) {
        if (++cells > 300000) return { count, nums, sum, partial: true };
        const v = sheet.valueAt(r, c);
        if (v === null || v === '') continue;
        count++;
        if (typeof v === 'number') { nums++; sum += v; }
      }
    }
    return { count, nums, sum };
  }, [sheet, viewRows, F, sr0, sr1, sc0, sc1, multi]);

  // ── Drop a file to open it ──
  const onDragOver = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    if (!types.includes(VFS_PATH_MIME) && !types.includes('Files') && !window.top?.__vfsDragPath) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dropping) setDropping(true);
  };
  const onDrop = (e) => {
    setDropping(false);
    const path = e.dataTransfer.getData(VFS_PATH_MIME) || window.top?.__vfsDragPath;
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!path && !file) return;
    e.preventDefault();
    if (path) { guard(() => openFile(path)); return; }
    file.text().then((text) => guard(() => openUnsaved(text, file.name, untitledKey))).catch((err) => flash(`Couldn't read ${file.name}: ${errMsg(err)}`, 'err'));
  };

  // ── Render ──
  const k0 = Math.max(0, Math.floor(vp.top / ROW_H) - OVERSCAN);
  const k1 = Math.min(bodyCount - 1, Math.ceil((vp.top + vp.h - headH) / ROW_H) + OVERSCAN);
  let c0 = 0;
  while (c0 < colCount - 1 && lefts[c0 + 1] <= vp.left) c0++;
  c0 = Math.max(0, c0 - 1);
  let c1 = c0;
  while (c1 < colCount - 1 && lefts[c1 + 1] < vp.left + vp.w - RN_W) c1++;
  c1 = Math.min(colCount - 1, c1 + 1);
  const cols = [];
  for (let c = c0; c <= c1; c++) cols.push(c);
  const pad = c0 > 0 ? <div className="ss-pad" style={{ width: lefts[c0] }} /> : null;

  const renderRow = (vr, frozen, top) => {
    const r = rowAt(vr);
    const inRows = vr >= sr0 && vr <= sr1;
    const cells = cols.map((c) => {
      let text = r == null ? '' : rawOf(data, r, c), cls = 'ss-cell';
      if (edit && edit.r === vr && edit.c === c) text = edit.value;
      else if (text) {
        if (isFormula(text)) {
          const v = sheet.valueAt(r, c);
          text = showValue(v);
          cls += typeof v === 'number' ? ' num fx' : isErr(v) ? ' err fx' : ' fx';
        } else if (numberOf(text) !== null) cls += ' num';
        if (q && text.toLowerCase().includes(q)) cls += ' hit';
      }
      if (inRows && c >= sc0 && c <= sc1) cls += vr === sel.r && c === sel.c ? ' active' : ' insel';
      return (
        <div key={c} className={cls} style={{ width: lefts[c + 1] - lefts[c] }} data-kind="cell" data-r={vr} data-c={c} title={text.length > 20 ? text : undefined}>{text}</div>
      );
    });
    const editing = edit && edit.r === vr && edit.from === 'cell';
    return (
      <div key={vr} className={`ss-row${frozen ? ' ss-frozen' : ''}`} style={frozen ? { width: RN_W + totalW } : { top, width: RN_W + totalW }}>
        <div className={`ss-rn${inRows && (multi ? sc0 === 0 && sc1 >= lastC : false) ? ' sel' : inRows ? ' on' : ''}`} data-kind="row" data-r={vr}>{r == null ? '' : r + 1}</div>
        {pad}
        {cells}
        {editing && (
          <CellEditor value={edit.value} left={RN_W + lefts[edit.c]}
            width={Math.max(lefts[edit.c + 1] - lefts[edit.c] + 1, Math.min(460, textWidth(edit.value.split('\n').reduce((a, b) => (b.length > a.length ? b : a), '')) + 30))}
            onChange={(e) => setEdit({ ...st.edit, value: e.target.value })} onKeyDown={onEditorKeyDown} onBlur={onEditBlur} />
        )}
      </div>
    );
  };

  const nameBox = !book ? '' : multi ? `${cellName(rowAt(sr0) ?? sr0, sc0)}:${cellName(rowAt(sr1) ?? sr1, sc1)}` : cellName(activeRow ?? sel.r, sel.c);
  const filtered = !!viewRows;
  const body = [];
  for (let k = k0; k <= k1; k++) body.push(renderRow(F + k, false, k * ROW_H));

  return (
    <div className={`ss-app${dropping ? ' dropping' : ''}`} onDragOver={onDragOver} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDropping(false); }} onDrop={onDrop}>
      {!book ? (
        <Welcome onNew={newSheet} onOpen={openDialog} onOpenPath={(p) => openFile(p)} onOpenDraft={openDraft} />
      ) : (
        <>
          <div className="ss-toolbar">
            <div className="ss-doc">
              <div className="ss-doc-icon"><Icon name="table_chart" /></div>
              <div className="ss-doc-text">
                <div className="ss-doc-name" title={book.path || book.name}>{book.name}{dirty && <span className="ss-edited">Edited</span>}</div>
                <div className="ss-doc-path">{book.path ? tildify(parentOf(book.path)) : 'Not saved yet'}</div>
              </div>
            </div>
            <div className="ss-group">
              <IconBtn icon="folder_open" label="Open…" kbd={`${MOD}O`} onClick={openDialog} />
              <IconBtn icon="save" label="Save" kbd={`${MOD}S`} className={`ss-icon-btn${dirty ? ' accent' : ''}`} onClick={() => save()} />
              <IconBtn icon="more_horiz" label="More" onClick={(e) => moreMenu(e.currentTarget)} />
            </div>
            <div className="ss-group">
              <IconBtn icon="undo" label="Undo" kbd={`${MOD}Z`} disabled={!undoStack.length} onClick={undo} />
              <IconBtn icon="redo" label="Redo" kbd={`${SHIFT}${MOD}Z`} disabled={!redoStack.length} onClick={redo} />
            </div>
            <button type="button" className={`ss-pill${book.header ? ' on' : ''}`} aria-pressed={!!book.header} onClick={toggleHeader} title="Keep the first row at the top, and leave it out of sorting and filters">
              <Icon name="table_rows" />Header Row
            </button>
            <button type="button" className={`ss-pill${showFilters ? ' on' : ''}`} aria-pressed={showFilters} onClick={() => setShowFilters(!showFilters)} title="A filter field above each column">
              <Icon name="filter_list" />Filters{activeFilters.length > 0 && <span className="ss-badge">{activeFilters.length}</span>}
            </button>
            <div className="ss-spacer" />
            <label className="ss-search">
              <Icon name="search" />
              <input ref={searchRef} type="search" placeholder="Search" aria-label="Search rows" value={query} spellCheck={false}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey); }
                  else if (e.key === 'Escape') { e.preventDefault(); setQuery(''); focusGrid(); }
                }} />
            </label>
          </div>
          <div className="ss-fbar">
            <div className="ss-namebox" title="Selected cells">{nameBox}</div>
            <span className="ss-fx" aria-hidden="true">fx</span>
            <input ref={barRef} className="ss-fbar-input" aria-label="Cell contents" spellCheck={false} autoComplete="off" value={barValue}
              placeholder={activeRow == null ? '' : 'Type a value or a formula, such as =SUM(B2:B9)'}
              onFocus={onBarFocus} onChange={onBarChange} onKeyDown={onBarKeyDown} onBlur={onEditBlur} />
          </div>
          {draft && (
            <div className="ss-banner" role="status">
              <Icon name="history" />
              <span>Unsaved changes to this file from {relTime(draft.when || 0)} were kept.</span>
              <span className="ss-spacer" />
              <button type="button" className="ss-btn sm" onClick={discardDraft}>Discard</button>
              <button type="button" className="ss-btn sm primary" onClick={restoreDraft}>Restore</button>
            </div>
          )}
          <div className="ss-gridwrap">
            <div ref={scrollRef} className="ss-scroll" tabIndex={0} role="grid" aria-label={book.name} aria-rowcount={viewCount} aria-colcount={colCount}
              onScroll={(e) => { const s = e.currentTarget; setVp((v) => (v.top === s.scrollTop && v.left === s.scrollLeft ? v : { ...v, top: s.scrollTop, left: s.scrollLeft })); }}
              onMouseDown={onGridMouseDown} onDoubleClick={onGridDoubleClick} onContextMenu={onGridContextMenu} onKeyDown={onGridKeyDown}>
              <div className="ss-canvas" style={{ width: RN_W + totalW, height: headH + bodyCount * ROW_H }}>
                <div className="ss-head" style={{ width: RN_W + totalW }}>
                  <div className="ss-hrow ss-colheads">
                    <div className="ss-corner" data-kind="corner" title="Select All" />
                    {pad}
                    {cols.map((c) => {
                      const on = c >= sc0 && c <= sc1;
                      const full = on && sr0 === 0 && sr1 >= lastVr && (multi || lastVr === 0);
                      return (
                        <div key={c} className={`ss-colhead${full ? ' sel' : on ? ' on' : ''}${filters[c] && filters[c].trim() ? ' filtered' : ''}`} style={{ width: lefts[c + 1] - lefts[c] }} data-kind="col" data-c={c}
                          title={F && rawOf(data, 0, c) ? `Column ${colName(c)}: ${rawOf(data, 0, c)}` : `Column ${colName(c)}`}>
                          <span className="ss-colname">{colName(c)}</span>
                          <button type="button" className="ss-col-btn" aria-label={`Column ${colName(c)} options`} tabIndex={-1} onClick={(e) => openColMenu(c, e.currentTarget)}><Icon name="expand_more" /></button>
                          <div className="ss-resize" title="Drag to resize, double-click to fit" onMouseDown={(e) => startResize(e, c)} onDoubleClick={(e) => { e.stopPropagation(); fitColumn(c); }} />
                        </div>
                      );
                    })}
                  </div>
                  {showFilters && (
                    <div className="ss-hrow ss-filters">
                      <div className="ss-corner"><Icon name="filter_alt" /></div>
                      {pad}
                      {cols.map((c) => (
                        <div key={c} className="ss-filter" data-c={c} style={{ width: lefts[c + 1] - lefts[c] }}>
                          <input value={filters[c] || ''} className={filters[c] && filters[c].trim() ? 'on' : ''} spellCheck={false} aria-label={`Filter column ${colName(c)}`}
                            placeholder={F && rawOf(data, 0, c) ? rawOf(data, 0, c) : 'Filter'} title="Rows whose cell contains this text. Also =exact, <>text, >10, <=5"
                            onChange={(e) => { const v = e.target.value; setFilters((f) => { const n = { ...f }; if (v) n[c] = v; else delete n[c]; return n; }); }}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); focusGrid(); } }} />
                        </div>
                      ))}
                    </div>
                  )}
                  {F ? renderRow(0, true) : null}
                </div>
                <div className="ss-body" style={{ height: bodyCount * ROW_H, width: RN_W + totalW }}>{body}</div>
              </div>
            </div>
            {filtered && bodyCount === 0 && (
              <div className="ss-nomatch">
                <Icon name="filter_alt_off" />
                <div>No rows match{q ? ` “${query.trim()}”` : ' the filters'}.</div>
                <button type="button" className="ss-btn sm" onClick={clearFilters}>Show All Rows</button>
              </div>
            )}
          </div>
          <div className="ss-status">
            <span>{filtered ? <><b>{plural(bodyCount, 'row')}</b> of {dataRows.toLocaleString()} shown</> : <><b>{plural(dataRows, 'row')}</b> · {plural(width, 'column')}</>}</span>
            {filtered && <button type="button" className="ss-link" onClick={clearFilters}>Show All</button>}
            {stats && (
              <span className="ss-stats">
                {stats.nums > 0 && <>Sum <b>{fmtStat(stats.sum)}</b> · Average <b>{fmtStat(stats.sum / stats.nums)}</b> · </>}
                Count <b>{stats.count.toLocaleString()}{stats.partial ? '+' : ''}</b>
              </span>
            )}
            <span className="ss-spacer" />
            <span title={`Saved with ${(DELIMS.find(([d]) => d === book.fmt.delim) || [, 'Comma'])[1].toLowerCase()}s between values`}>
              {book.fmt.delim === '\t' ? 'TSV' : 'CSV'} · {(DELIMS.find(([d]) => d === book.fmt.delim) || [, 'Comma'])[1]}{book.fmt.eol === '\r\n' ? ' · CRLF' : ''}
            </span>
          </div>
        </>
      )}
      {dropping && <div className="ss-drop"><Icon name="file_open" />Drop to open</div>}
      {menu && <Menu menu={menu} onClose={(refocus) => { setMenu(null); if (refocus && book) focusGrid(); }} />}
      {dialog && dialog.kind === 'open' && (
        <FileDialog mode="open" start={dialog.start} onCancel={() => setDialog(null)} onDone={(p) => { setDialog(null); guard(() => openFile(p)); }} />
      )}
      {dialog && dialog.kind === 'save' && (
        <FileDialog mode="save" start={dialog.start} initialName={dialog.name} onCancel={() => setDialog(null)} onDone={(p) => onSavePicked(p, dialog.after)} />
      )}
      {dialog && dialog.kind === 'replace' && (
        <Dialog title={`Replace “${baseName(dialog.path)}”?`} onClose={() => setDialog(null)} actions={[
          <button key="c" type="button" className="ss-btn" onClick={() => setDialog(null)}>Cancel</button>,
          <button key="r" type="button" className="ss-btn danger" autoFocus onClick={() => { const d = dialog; setDialog(null); writeBook(d.path, d.fmt, d.after); }}>Replace</button>,
        ]}>
          <p>A file with this name already exists in {tildify(parentOf(dialog.path))}. Replacing it overwrites its contents.</p>
        </Dialog>
      )}
      {dialog && dialog.kind === 'unsaved' && (
        <Dialog title={`Save changes to “${book ? book.name : ''}”?`} onClose={() => setDialog(null)} actions={[
          <button key="d" type="button" className="ss-btn" onClick={() => { const d = dialog; setDialog(null); if (st.book) removeDraft(st.book.key); setSaved({ data: st.book.data, fmt: st.book.fmt }); d.then(); }}>Don't Save</button>,
          <span key="s" className="ss-spacer" />,
          <button key="c" type="button" className="ss-btn" onClick={() => setDialog(null)}>Cancel</button>,
          <button key="v" type="button" className="ss-btn primary" autoFocus onClick={() => { const d = dialog; setDialog(null); save(d.then); }}>Save</button>,
        ]}>
          <p>Your changes will be lost if you don't save them.</p>
        </Dialog>
      )}
      {dialog && dialog.kind === 'revert' && (
        <Dialog title={`Revert “${book ? book.name : ''}”?`} onClose={() => setDialog(null)} actions={[
          <button key="c" type="button" className="ss-btn" onClick={() => setDialog(null)}>Cancel</button>,
          <button key="r" type="button" className="ss-btn danger" autoFocus onClick={() => { setDialog(null); removeDraft(st.book.key); openFile(st.book.path); }}>Revert</button>,
        ]}>
          <p>Your changes since the last save will be lost.</p>
        </Dialog>
      )}
      {toast && (
        <div key={toast.id} className={`ss-toast${toast.kind === 'err' ? ' err' : ''}`} role="status">
          <span>{toast.msg}</span>
          {toast.action && <button type="button" onClick={() => { setToast(null); toast.action.run(); }}>{toast.action.label}</button>}
        </div>
      )}
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the same --vs-* tokens as Settings, Files and Task Manager). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: ${FONT};
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.08);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.86);
  --vs-dialog-bg: rgba(54, 54, 60, 0.92);
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --accent-soft: rgba(10, 132, 255, 0.24);
  --accent-rim: rgba(10, 132, 255, 0.55);
  --green: #30d158;
  --red: #ff6961;
  --err-text: #ffb4ae;
  --hit: rgba(255, 214, 10, 0.26);
  /* Inside the dark glass tint's own range (rgba 96…44), so the sticky header reads as part of
     the window rather than a dark band; opaque enough that scrolled rows don't show through. */
  --ss-sticky: rgba(72, 72, 80, 0.95);
  --ss-frozen: rgba(80, 80, 88, 0.96);
  --ss-editor: rgba(30, 30, 36, 0.98);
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
  --vs-separator: rgba(0, 0, 0, 0.075);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.9);
  --vs-dialog-bg: rgba(246, 246, 249, 0.95);
  --accent: #007aff;
  --accent-soft: rgba(0, 122, 255, 0.13);
  --accent-rim: rgba(0, 122, 255, 0.5);
  --green: #248a3d;
  --red: #d70015;
  --err-text: #d70015;
  --hit: rgba(255, 204, 0, 0.32);
  --ss-sticky: rgba(244, 244, 247, 0.96);
  --ss-frozen: rgba(236, 236, 241, 0.97);
  --ss-editor: #fff;
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
[hidden] { display: none !important; }
button, input, textarea { font-family: inherit; font-size: 13px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
.ss-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.ss-spacer { flex: 1; }

/* Toolbar */
.ss-toolbar { display: flex; align-items: center; gap: 10px; padding: 12px 14px 10px; flex-shrink: 0; min-width: 0; }
.ss-doc { display: flex; align-items: center; gap: 10px; min-width: 0; max-width: 250px; margin-right: 2px; }
.ss-doc-icon { display: grid; place-items: center; width: 32px; height: 32px; flex-shrink: 0; border-radius: 9px; background: linear-gradient(180deg, #34c759, #1f8a3b); color: #fff; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.2), 0 2px 6px rgba(0, 0, 0, 0.18); }
.ss-doc-icon .ms { font-size: 20px; }
.ss-doc-text { min-width: 0; }
.ss-doc-name { overflow: hidden; font-size: 13.5px; font-weight: 600; white-space: nowrap; text-overflow: ellipsis; }
.ss-edited { margin-left: 7px; color: var(--vs-text-3); font-size: 12px; font-weight: 500; }
.ss-doc-path { overflow: hidden; color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; text-overflow: ellipsis; }
.ss-group { display: inline-flex; gap: 4px; flex-shrink: 0; }
.ss-icon-btn {
  display: grid; place-items: center; width: 30px; height: 30px; flex-shrink: 0; padding: 0; border: 0; border-radius: 999px;
  background: var(--vs-fill); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; transition: background 0.15s, opacity 0.15s;
}
.ss-icon-btn .ms { font-size: 18px; }
.ss-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.ss-icon-btn:disabled { opacity: 0.32; cursor: default; }
.ss-icon-btn.accent { background: var(--accent); color: #fff; box-shadow: none; }
.ss-icon-btn.accent:hover:not(:disabled) { background: var(--accent); filter: brightness(1.1); }
.ss-icon-btn:focus-visible, .ss-pill:focus-visible, .ss-btn:focus-visible, .ss-link:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.ss-pill {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; flex-shrink: 0; padding: 0 12px; border: 0; border-radius: 999px;
  background: var(--vs-fill); color: var(--vs-text-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 12.5px; font-weight: 500; cursor: pointer; transition: background 0.15s, color 0.15s;
}
.ss-pill .ms { font-size: 16px; }
.ss-pill:hover { color: var(--vs-text); background: var(--vs-fill-2); }
.ss-pill.on { background: var(--accent-soft); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--accent-rim); }
.ss-badge { display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--accent); color: #fff; font-size: 11px; font-weight: 600; }
.ss-search { display: flex; align-items: center; gap: 6px; width: 220px; min-width: 120px; height: 30px; padding: 0 10px; border-radius: 999px; background: var(--vs-recessed); color: var(--vs-text-3); flex-shrink: 1; }
.ss-search .ms { font-size: 16px; }
.ss-search input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; outline: 0; background: transparent; color: var(--vs-text); font-size: 12.5px; }
.ss-search input::placeholder { color: var(--vs-text-3); }
.ss-search:focus-within { box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Formula bar */
.ss-fbar { display: flex; align-items: center; gap: 8px; padding: 0 14px 10px; flex-shrink: 0; }
.ss-namebox { min-width: 78px; max-width: 160px; height: 28px; padding: 0 10px; overflow: hidden; border-radius: 8px; background: var(--vs-recessed); color: var(--vs-text-2); font: 12px/28px var(--mono); text-align: center; white-space: nowrap; text-overflow: ellipsis; }
.ss-fx { padding: 0 2px; color: var(--vs-text-3); font: italic 600 14px Georgia, "Times New Roman", serif; }
.ss-fbar-input { flex: 1; min-width: 0; height: 28px; padding: 0 10px; border: 0; border-radius: 8px; outline: 0; background: var(--vs-recessed); color: var(--vs-text); font: 12.5px var(--mono); }
.ss-fbar-input::placeholder { color: var(--vs-text-3); font-family: var(--vs-font); }
.ss-fbar-input:focus { box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Recovered draft */
.ss-banner { display: flex; align-items: center; gap: 10px; margin: 0 12px 10px; padding: 8px 10px 8px 14px; border-radius: 12px; background: var(--accent-soft); box-shadow: inset 0 0 0 1px var(--accent-rim); font-size: 12.5px; flex-shrink: 0; }
.ss-banner > .ms { color: var(--accent); }

/* Grid */
.ss-gridwrap { position: relative; flex: 1; min-height: 0; margin: 0 12px; overflow: hidden; border-radius: 12px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ss-scroll { position: absolute; inset: 0; overflow: auto; outline: none; cursor: cell; }
.ss-canvas { position: relative; min-width: 100%; }
.ss-head { position: sticky; top: 0; z-index: 3; }
.ss-hrow { position: relative; display: flex; }
.ss-pad { flex: none; }
.ss-colheads { height: ${HEAD_H}px; background: var(--ss-sticky); box-shadow: inset 0 -1px 0 var(--vs-stroke); }
.ss-corner { position: sticky; left: 0; z-index: 2; display: grid; place-items: center; width: ${RN_W}px; flex: none; background: var(--ss-sticky); border-right: 1px solid var(--vs-stroke); color: var(--vs-text-3); cursor: default; }
.ss-corner .ms { font-size: 15px; }
.ss-colhead { position: relative; display: flex; align-items: center; justify-content: center; flex: none; height: ${HEAD_H}px; border-right: 1px solid var(--vs-separator); color: var(--vs-text-3); font-size: 11.5px; font-weight: 600; user-select: none; cursor: default; }
.ss-colhead.on { color: var(--vs-text); background: var(--vs-fill); }
.ss-colhead.sel { color: var(--vs-text); background: var(--accent-soft); }
.ss-colhead.filtered .ss-colname::after { content: ''; display: inline-block; width: 5px; height: 5px; margin-left: 4px; border-radius: 50%; background: var(--accent); vertical-align: middle; }
.ss-col-btn { position: absolute; right: 6px; display: grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: var(--vs-text-2); opacity: 0; cursor: pointer; transition: opacity 0.12s; }
.ss-col-btn .ms { font-size: 16px; }
.ss-colhead:hover .ss-col-btn, .ss-colhead.sel .ss-col-btn { opacity: 1; }
.ss-col-btn:hover { background: var(--vs-fill-2); }
.ss-resize { position: absolute; top: 0; right: -1px; bottom: 0; z-index: 1; width: 7px; cursor: col-resize; }
.ss-resize:hover::after { content: ''; position: absolute; top: 6px; right: 2px; bottom: 6px; width: 2px; border-radius: 1px; background: var(--accent); }
.ss-filters { height: ${FILTER_H}px; background: var(--ss-sticky); box-shadow: inset 0 -1px 0 var(--vs-stroke); }
.ss-filters .ss-corner { color: var(--accent); }
.ss-filter { flex: none; padding: 5px 4px; border-right: 1px solid var(--vs-separator); }
.ss-filter input { width: 100%; height: 25px; padding: 0 8px; border: 0; border-radius: 7px; outline: 0; background: var(--vs-fill); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 12px; cursor: text; }
.ss-filter input::placeholder { color: var(--vs-text-3); }
.ss-filter input.on { background: var(--accent-soft); box-shadow: inset 0 0 0 1px var(--accent-rim); }
.ss-filter input:focus { box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.ss-body { position: relative; }
.ss-row { position: absolute; left: 0; display: flex; height: ${ROW_H}px; }
.ss-row.ss-frozen { position: relative; background: var(--ss-frozen); box-shadow: inset 0 -1px 0 var(--vs-stroke), 0 2px 6px rgba(0, 0, 0, 0.12); font-weight: 600; }
.ss-rn {
  position: sticky; left: 0; z-index: 1; width: ${RN_W}px; flex: none; height: ${ROW_H}px; padding-right: 10px;
  border-right: 1px solid var(--vs-stroke); border-bottom: 1px solid var(--vs-separator); background: var(--ss-sticky);
  color: var(--vs-text-3); font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums; line-height: ${ROW_H}px; text-align: right; user-select: none; cursor: default;
}
.ss-frozen .ss-rn { background: var(--ss-frozen); }
.ss-rn.on { color: var(--vs-text); background: linear-gradient(var(--vs-fill), var(--vs-fill)), var(--ss-sticky); }
.ss-rn.sel { color: var(--vs-text); background: linear-gradient(var(--accent-soft), var(--accent-soft)), var(--ss-sticky); }
.ss-cell {
  flex: none; height: ${ROW_H}px; padding: 0 8px; overflow: hidden; border-right: 1px solid var(--vs-separator); border-bottom: 1px solid var(--vs-separator);
  line-height: ${ROW_H - 1}px; white-space: nowrap; text-overflow: ellipsis; user-select: none;
}
.ss-cell.num { font-variant-numeric: tabular-nums; text-align: right; }
.ss-cell.err { color: var(--err-text); font-weight: 600; }
.ss-cell.hit { background: var(--hit); }
.ss-cell.insel { background: var(--accent-soft); }
.ss-cell.active { position: relative; box-shadow: inset 0 0 0 2px var(--accent); }
.ss-scroll:not(:focus) .ss-cell.active { box-shadow: inset 0 0 0 2px var(--accent-rim); }
.ss-editor {
  position: absolute; top: 0; z-index: 4; min-height: ${ROW_H}px; max-height: 240px; margin: 0; padding: 4px 7px; overflow: hidden; resize: none;
  border: 0; border-radius: 3px; outline: 0; background: var(--ss-editor); color: var(--vs-text); box-shadow: 0 0 0 2px var(--accent), 0 10px 28px rgba(0, 0, 0, 0.32);
  font: 400 13px/19px var(--vs-font); white-space: pre; cursor: text;
}
.ss-nomatch { position: absolute; top: 50%; left: 50%; display: flex; flex-direction: column; align-items: center; gap: 8px; transform: translate(-50%, -30%); color: var(--vs-text-2); text-align: center; pointer-events: none; }
.ss-nomatch .ms { font-size: 30px; color: var(--vs-text-3); }
.ss-nomatch button { pointer-events: auto; }

/* Status bar */
.ss-status { display: flex; align-items: center; gap: 12px; min-height: 36px; padding: 8px 18px 10px; flex-shrink: 0; color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; }
.ss-status b { color: var(--vs-text-2); font-weight: 600; }
.ss-stats { overflow: hidden; text-overflow: ellipsis; }
.ss-link { padding: 0; border: 0; border-radius: 4px; background: none; color: var(--accent); font-size: inherit; font-weight: 500; cursor: pointer; }

/* Buttons */
.ss-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 16px; border: 0; border-radius: 999px;
  background: var(--vs-fill-2); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.ss-btn .ms { font-size: 18px; }
.ss-btn:hover { background: var(--vs-fill-3); }
.ss-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.ss-btn.primary:hover { filter: brightness(1.08); }
.ss-btn.danger { background: var(--red); color: #fff; box-shadow: none; }
.ss-btn.sm { height: 26px; padding: 0 12px; font-size: 12px; }

/* Welcome */
.ss-welcome { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 22px; padding: 56px 24px 24px; overflow: auto; }
.ss-hero { display: flex; flex-direction: column; align-items: center; gap: 10px; max-width: 460px; text-align: center; }
.ss-hero-icon { display: grid; place-items: center; width: 72px; height: 72px; border-radius: 20px; background: linear-gradient(180deg, #34c759, #1f8a3b); color: #fff; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.2), 0 10px 30px rgba(0, 0, 0, 0.25); }
.ss-hero-icon .ms { font-size: 40px; }
.ss-hero h1 { margin: 6px 0 0; font-size: 26px; font-weight: 700; letter-spacing: -0.01em; }
.ss-hero p { margin: 0; color: var(--vs-text-2); line-height: 1.5; }
.ss-hero-actions { display: flex; gap: 10px; margin-top: 8px; }
.ss-list { display: flex; flex-direction: column; gap: 2px; width: min(460px, 100%); padding: 8px; border-radius: 16px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ss-list h2 { margin: 4px 10px 6px; color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }
.ss-list-item { display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 10px; border: 0; border-radius: 10px; background: transparent; color: var(--vs-text); text-align: left; cursor: pointer; }
.ss-list-item:hover, .ss-list-item:focus-visible { outline: none; background: var(--vs-fill-2); }
.ss-list-item > .ms { color: var(--green); }
.ss-draft > .ms { color: var(--accent); }
.ss-list-name { flex: 1; min-width: 0; overflow: hidden; font-weight: 500; white-space: nowrap; text-overflow: ellipsis; }
.ss-list-sub { max-width: 45%; overflow: hidden; color: var(--vs-text-3); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.ss-hint { margin: 0; color: var(--vs-text-3); font-size: 12px; }
.ss-drop { position: absolute; inset: 8px; z-index: 40; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; border: 2px dashed var(--accent); border-radius: 18px; background: var(--accent-soft); color: var(--vs-text); font-size: 15px; font-weight: 600; pointer-events: none; }
.ss-drop .ms { font-size: 34px; color: var(--accent); }

/* Menu */
.ss-menu {
  position: fixed; z-index: 60; min-width: 210px; max-width: 320px; padding: 6px; border-radius: 14px; outline: none;
  background: var(--vs-menu-bg); -webkit-backdrop-filter: blur(30px) saturate(170%); backdrop-filter: blur(30px) saturate(170%);
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 16px 44px rgba(0, 0, 0, 0.32);
}
.ss-menu-item { display: flex; align-items: center; gap: 10px; width: 100%; height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--vs-text); font-size: 13px; text-align: left; cursor: pointer; }
.ss-menu-item .ms { width: 18px; font-size: 17px; color: var(--vs-text-2); }
.ss-menu-item:hover:not(:disabled), .ss-menu-item:focus-visible { outline: none; background: var(--accent); color: #fff; }
.ss-menu-item:hover:not(:disabled) .ms, .ss-menu-item:focus-visible .ms { color: #fff; }
.ss-menu-item:disabled { opacity: 0.38; cursor: default; }
.ss-menu-label { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ss-kbd { color: var(--vs-text-3); font-size: 12px; }
.ss-menu-item:hover:not(:disabled) .ss-kbd, .ss-menu-item:focus-visible .ss-kbd { color: rgba(255, 255, 255, 0.8); }
.ss-menu-sep { height: 1px; margin: 5px 8px; background: var(--vs-separator); }

/* Dialogs */
.ss-overlay { position: absolute; inset: 0; z-index: 50; display: grid; place-items: center; padding: 20px; background: rgba(0, 0, 0, 0.22); }
.ss-dialog {
  display: flex; flex-direction: column; gap: 12px; width: min(calc(100vw - 40px), 400px); max-height: calc(100vh - 40px); padding: 20px; border-radius: 20px;
  background: var(--vs-dialog-bg); -webkit-backdrop-filter: blur(40px) saturate(170%); backdrop-filter: blur(40px) saturate(170%);
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0, 0, 0, 0.4);
}
.ss-dialog.wide { width: min(calc(100vw - 40px), 560px); }
.ss-dialog h2 { margin: 0; font-size: 15px; font-weight: 600; }
.ss-dialog p { margin: 0; color: var(--vs-text-2); line-height: 1.5; }
.ss-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.ss-dialog-error { color: var(--err-text); font-size: 12.5px; }
.ss-picker-bar { display: flex; align-items: center; gap: 6px; }
.ss-picker-path { flex: 1; min-width: 0; height: 30px; padding: 0 12px; overflow: hidden; border-radius: 999px; background: var(--vs-recessed); color: var(--vs-text-2); font-size: 12.5px; line-height: 30px; white-space: nowrap; text-overflow: ellipsis; }
.ss-picker-list { display: flex; flex-direction: column; gap: 1px; height: 280px; padding: 6px; overflow: auto; border-radius: 12px; background: var(--vs-recessed); }
.ss-picker-item { display: flex; align-items: center; gap: 10px; flex-shrink: 0; height: 32px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--vs-text); text-align: left; cursor: pointer; }
.ss-picker-item:hover, .ss-picker-item:focus-visible { outline: none; background: var(--vs-fill-2); }
.ss-picker-item.on { background: var(--accent); color: #fff; }
.ss-picker-name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ss-folder-icon { color: var(--accent); }
.ss-file-icon { color: var(--green); }
.ss-picker-item.on .ms { color: #fff; }
.ss-picker-chev { color: var(--vs-text-3); }
.ss-picker-empty { margin: auto; color: var(--vs-text-3); font-size: 12.5px; }
.ss-save-row { display: flex; align-items: center; gap: 10px; }
.ss-save-row label { color: var(--vs-text-2); font-size: 12.5px; }
.ss-save-row input { flex: 1; height: 32px; padding: 0 12px; border: 0; border-radius: 10px; outline: 0; background: var(--vs-recessed); color: var(--vs-text); }
.ss-save-row input:focus { box-shadow: 0 0 0 2px var(--vs-selected-rim); }

/* Toast */
.ss-toast {
  position: absolute; left: 50%; bottom: 46px; z-index: 70; display: flex; align-items: center; gap: 12px; max-width: calc(100% - 32px);
  padding: 6px 8px 6px 16px; border-radius: 999px; transform: translateX(-50%); animation: ss-toast-in 0.2s var(--vs-ease);
  background: var(--vs-menu-bg); -webkit-backdrop-filter: blur(30px) saturate(170%); backdrop-filter: blur(30px) saturate(170%);
  box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0, 0, 0, 0.28); font-size: 12.5px;
}
.ss-toast:not(:has(button)) { padding-right: 16px; }
.ss-toast span { min-height: 26px; overflow: hidden; line-height: 26px; white-space: nowrap; text-overflow: ellipsis; }
.ss-toast.err span { color: var(--err-text); }
.ss-toast button { height: 26px; padding: 0 12px; border: 0; border-radius: 999px; background: var(--vs-fill-2); color: var(--accent); font-size: 12.5px; font-weight: 600; cursor: pointer; }
@keyframes ss-toast-in { from { opacity: 0; transform: translate(-50%, 10px); } }
:root:not([data-appearance="light"]) .ss-toast.err { background: rgba(200, 30, 40, 0.9); }
:root:not([data-appearance="light"]) .ss-toast.err span { color: #fff; }
`;

// ── Window ───────────────────────────────────────────────────────────────────
const run = (body, props, filepath) => {
  const path = typeof filepath === 'string' ? filepath : '';
  if (!body) {
    if (path) platform.host.openWindow('ui.csv-viewer', path); else platform.host.openWindow('ui.csv-viewer');
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.(path ? baseName(path) : 'Spreadsheet');
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  const root = createRoot(container);
  root.render(<App props={props} hostDoc={doc} initialPath={path} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1060, vw - 16), height = Math.min(680, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.csv-viewer', run, {
  title: 'Spreadsheet',
  icon: 'table_chart',
  description: 'View and edit CSV and TSV files: formulas, sorting, filters, copy and paste, undo.',
  category: 'Office',
  fileExtensions: ['.csv', '.tsv'],
});
