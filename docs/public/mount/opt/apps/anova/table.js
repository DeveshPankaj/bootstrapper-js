// ANOVA app (opt/apps/anova): reading data files into tables, without any UI.
//   - CSV, TSV and other delimited text (the delimiter is the one the first line has most of),
//     JSON (an array of row objects or arrays, or an object of columns);
//   - Excel .xlsx and OpenDocument .ods (zip + XML): every sheet, by name; cells are values
//     (a formula counts by its cached result);
//   - canonicalCsv: the exact bytes whose SHA-256 identifies the analysed data in the report.
// inflate(bytes) → Promise<Uint8Array> undoes raw deflate (main.js gives DecompressionStream).
// Unit-tested in testing/unit/anova.test.ts.

const MAX_ROWS = 200000, MAX_COLUMNS = 500, MAX_CELLS = 5e6, MAX_UNZIPPED = 128 * 1024 * 1024;
const utf8 = (u8) => new TextDecoder().decode(u8);

// ── Values ────────────────────────────────────────────────────────────────────────────────
const MISSING = new Set(['', 'na', 'n/a', 'nan', 'null', 'none', '.', '-', '?', '#n/a', 'missing']);
const isMissing = (s) => MISSING.has(String(s ?? '').trim().toLowerCase());
// A cell as a number: plain decimals, 1e3 notation, or a comma decimal ("5,3"); NaN otherwise.
function toNumber(s) {
  if (typeof s === 'number') return Number.isFinite(s) ? s : NaN;
  const t = String(s ?? '').trim();
  if (!t || isMissing(t)) return NaN;
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return Number(t);
  if (/^[-+]?\d+,\d+(e[-+]?\d+)?$/i.test(t)) return Number(t.replace(',', '.'));
  return NaN;
}
const cellText = (v) => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

// What a column holds: numbers (every value that isn't missing is a number) or text labels.
function columnInfo(values) {
  let numbers = 0, missing = 0;
  const levels = new Map();
  for (const v of values) {
    if (isMissing(v)) { missing++; continue; }
    if (Number.isFinite(toNumber(v))) numbers++;
    const key = String(v).trim();
    if (levels.size <= 200) levels.set(key, (levels.get(key) || 0) + 1);
  }
  const present = values.length - missing;
  return { kind: present > 0 && numbers === present ? 'number' : 'text', numbers, missing, present, distinct: levels.size, levels: levels.size <= 200 ? [...levels.keys()] : null };
}

// ── Delimited text ────────────────────────────────────────────────────────────────────────
function parseDelimited(text, delim) {
  const rows = [];
  let row = [], i = 0;
  const n = text.length;
  while (i < n && rows.length <= MAX_ROWS) {
    let cell;
    if (text[i] === '"') {
      let j = i + 1, s = '';
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) { s += text.slice(j); j = n; break; }
        s += text.slice(j, q);
        if (text[q + 1] === '"') { s += '"'; j = q + 2; } else { j = q + 1; break; }
      }
      let k = j;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      cell = s + text.slice(j, k);
      i = k;
    } else {
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      cell = text.slice(i, k);
      i = k;
    }
    row.push(cell);
    if (i >= n) { rows.push(row); row = null; break; }
    if (text[i] === delim) { i++; if (i >= n) { row.push(''); rows.push(row); row = null; } continue; }
    if (text[i] === '\r' && text[i + 1] === '\n') i++;
    i++;
    rows.push(row);
    row = [];
  }
  if (row && row.length) rows.push(row);
  return rows;
}
function detectDelimiter(text) {
  const first = text.slice(0, 20000).split(/\r?\n/).find((l) => l.trim()) || '';
  return [',', '\t', ';', '|'].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
}
function rowsFromText(text, ext = '') {
  text = String(text).replace(/^\uFEFF/, '');
  if (ext === '.json' || /^\s*[[{]/.test(text) && ext !== '.csv' && ext !== '.tsv') {
    let json;
    try { json = JSON.parse(text); } catch (e) { if (ext === '.json') throw new Error(`This JSON doesn't parse: ${e.message}`); }
    if (json !== undefined) return rowsFromJSON(json);
  }
  const delim = ext === '.tsv' || ext === '.tab' ? '\t' : detectDelimiter(text);
  return parseDelimited(text, delim);
}
function rowsFromJSON(json) {
  if (Array.isArray(json)) {
    if (!json.length) throw new Error('This JSON has no rows');
    if (Array.isArray(json[0])) return json.slice(0, MAX_ROWS + 1).map((r) => (Array.isArray(r) ? r.slice(0, MAX_COLUMNS).map(cellText) : []));
    const keys = [], seen = new Set();
    for (const row of json.slice(0, 2000)) if (row && typeof row === 'object') for (const k of Object.keys(row)) if (!seen.has(k) && keys.length < MAX_COLUMNS) { seen.add(k); keys.push(k); }
    if (!keys.length) throw new Error("This JSON's rows have no fields");
    return [keys, ...json.slice(0, MAX_ROWS).map((r) => keys.map((k) => cellText(r && typeof r === 'object' ? r[k] : null)))];
  }
  if (json && typeof json === 'object') {
    const keys = Object.keys(json).filter((k) => Array.isArray(json[k])).slice(0, MAX_COLUMNS);
    if (keys.length === 1 && !json[keys[0]].every((v) => v == null || typeof v !== 'object')) return rowsFromJSON(json[keys[0]]);
    if (keys.length) {
      const len = Math.min(MAX_ROWS, Math.max(...keys.map((k) => json[k].length)));
      return [keys, ...Array.from({ length: len }, (_, i) => keys.map((k) => cellText(json[k][i])))];
    }
  }
  throw new Error("This JSON isn't a table: use an array of rows or an object of columns");
}

// Rows of cells → { columns: [{ name, values }], rows }. header: true, false, or undefined (a
// first row with any non-numeric cell is a header).
function tableFromRows(rows, header) {
  rows = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim() !== ''));
  if (!rows.length) throw new Error('This sheet is empty');
  const width = Math.min(MAX_COLUMNS, Math.max(...rows.slice(0, 2000).map((r) => r.length)));
  const first = rows[0];
  const hasHeader = header === undefined ? first.some((h) => !isMissing(h) && !Number.isFinite(toNumber(h))) : !!header;
  const names = [], seen = new Set();
  for (let j = 0; j < width; j++) {
    let nm = hasHeader ? String(first[j] ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    if (!nm) nm = `Column ${j + 1}`;
    let u = nm, k = 2;
    while (seen.has(u)) u = `${nm} (${k++})`;
    seen.add(u);
    names.push(u);
  }
  const body = rows.slice(hasHeader ? 1 : 0, (hasHeader ? 1 : 0) + MAX_ROWS);
  if (body.length * width > MAX_CELLS) throw new Error(`This table is too large (${body.length} rows × ${width} columns)`);
  return { hasHeader, rows: body.length, columns: names.map((name, j) => ({ name, values: body.map((r) => String(r[j] ?? '').trim()) })) };
}

// ── XML and zip ───────────────────────────────────────────────────────────────────────────
const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlText = (s) => s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (m, e) => {
  if (e[0] !== '#') return XML_ENT[e] ?? m;
  const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});
const attr = (attrs, name) => { const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs); return m ? xmlText(m[1]) : null; };

function zipEntries(bytes) {
  const n = bytes.length, dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = n - 22; i >= Math.max(0, n - 65558); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This isn't a zip-based file (.xlsx or .ods)");
  const count = dv.getUint16(eocd + 10, true), cd = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cd === 0xffffffff) throw new Error('Zip64 files are not supported');
  const out = [];
  let p = cd;
  for (let k = 0; k < count && k < 20000; k++) {
    if (p + 46 > n || dv.getUint32(p, true) !== 0x02014b50) throw new Error('This file is damaged');
    const nameLen = dv.getUint16(p + 28, true), extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true);
    out.push({ name: utf8(bytes.subarray(p + 46, p + 46 + nameLen)), method: dv.getUint16(p + 10, true), csize: dv.getUint32(p + 20, true), usize: dv.getUint32(p + 24, true), local: dv.getUint32(p + 42, true) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
async function zipRead(bytes, entry, inflate) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), p = entry.local;
  if (p + 30 > bytes.length || dv.getUint32(p, true) !== 0x04034b50) throw new Error('This file is damaged');
  if (entry.usize > MAX_UNZIPPED) throw new Error(`${entry.name} is too large`);
  const start = p + 30 + dv.getUint16(p + 26, true) + dv.getUint16(p + 28, true);
  const data = bytes.subarray(start, start + entry.csize);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw new Error(`${entry.name} uses a compression method that isn't supported`);
  const out = await inflate(data);
  if (out.length > MAX_UNZIPPED) throw new Error(`${entry.name} is too large`);
  return out;
}

// ── Excel .xlsx ───────────────────────────────────────────────────────────────────────────
function xlsxSharedStrings(xml) {
  const out = [], re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < 2e6) {
    const body = m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    let s = '', t;
    const tr = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    while ((t = tr.exec(body))) s += xmlText(t[1]);
    out.push(s);
  }
  return out;
}
const colIndex = (letters) => { let n = 0; for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
function parseXlsxSheet(xml, shared = []) {
  const rows = [], rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let r;
  while ((r = rowRe.exec(xml)) && rows.length <= MAX_ROWS) {
    const ra = /\br="(\d+)"/.exec(r[1]), at = ra ? Number(ra[1]) - 1 : rows.length;
    const row = [], cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, body = r[2] || '';
    let c, col = 0;
    while ((c = cellRe.exec(body))) {
      const attrs = c[1], inner = c[2] || '';
      const ref = /\br="([A-Z]{1,3})\d*"/.exec(attrs);
      if (ref) col = colIndex(ref[1]);
      if (col < MAX_COLUMNS) {
        const type = (/\bt="(\w+)"/.exec(attrs) || [])[1] || 'n';
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        let val = '';
        if (type === 's') val = v ? shared[Number(v[1])] ?? '' : '';
        else if (type === 'inlineStr') { const tr = /<t\b[^>]*>([\s\S]*?)<\/t>/g; let t; while ((t = tr.exec(inner))) val += xmlText(t[1]); }
        else if (type === 'b') val = v ? (v[1].trim() === '1' ? 'TRUE' : 'FALSE') : '';
        else if (type !== 'e') val = v ? xmlText(v[1]) : '';
        row[col] = val;
      }
      col++;
    }
    while (rows.length < at && rows.length < MAX_ROWS) rows.push([]);
    rows.push(Array.from(row, (x) => x ?? ''));
  }
  return rows;
}
async function readXlsx(bytes, inflate) {
  const entries = zipEntries(bytes), byName = new Map(entries.map((e) => [e.name, e]));
  const text = async (name) => (byName.has(name) ? utf8(await zipRead(bytes, byName.get(name), inflate)) : null);
  const shared = xlsxSharedStrings((await text('xl/sharedStrings.xml')) || '');
  const workbook = await text('xl/workbook.xml'), rels = (await text('xl/_rels/workbook.xml.rels')) || '';
  const targets = new Map();
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = attr(m[1], 'Id'), target = attr(m[1], 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`);
  }
  let list = [];
  if (workbook) for (const m of workbook.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = attr(m[1], 'name'), id = attr(m[1], 'r:id');
    if (name && id && targets.has(id) && byName.has(targets.get(id))) list.push({ name, path: targets.get(id) });
  }
  if (!list.length) {
    const num = (e) => Number(/(\d+)\.xml$/.exec(e.name)[1]);
    list = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name)).sort((a, b) => num(a) - num(b)).map((e, i) => ({ name: `Sheet${i + 1}`, path: e.name }));
  }
  if (!list.length) throw new Error("This isn't an Excel workbook (.xlsx)");
  const sheets = [];
  for (const s of list.slice(0, 64)) sheets.push({ name: s.name, rows: parseXlsxSheet(await text(s.path), shared) });
  return sheets;
}

// ── OpenDocument .ods ─────────────────────────────────────────────────────────────────────
function odsCellText(inner) {
  const paras = [];
  for (const m of inner.matchAll(/<text:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/text:p>)/g)) {
    paras.push(xmlText((m[1] || '').replace(/<text:s\b[^>]*?c="(\d+)"[^>]*\/>/g, (_, c) => ' '.repeat(Math.min(100, Number(c)))).replace(/<text:s\b[^>]*\/>/g, ' ').replace(/<text:tab\b[^>]*\/>/g, '\t').replace(/<[^>]+>/g, '')));
  }
  return paras.join('\n');
}
function parseOdsTables(xml) {
  const sheets = [];
  for (const t of xml.matchAll(/<table:table\b([^>]*)>([\s\S]*?)<\/table:table>/g)) {
    const name = attr(t[1], 'table:name') || `Sheet${sheets.length + 1}`, rows = [];
    let pendingRows = 0;
    for (const r of t[2].matchAll(/<table:table-row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:table-row>)/g)) {
      const rowRep = Math.max(1, Number(attr(r[1], 'table:number-rows-repeated') || 1));
      const row = [];
      let pendingCells = 0;
      for (const c of (r[2] || '').matchAll(/<table:(?:table-cell|covered-table-cell)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:table-cell|covered-table-cell)>)/g)) {
        const rep = Math.max(1, Number(attr(c[1], 'table:number-columns-repeated') || 1));
        const type = attr(c[1], 'office:value-type');
        let val = '';
        if (type === 'float' || type === 'percentage' || type === 'currency') val = attr(c[1], 'office:value') ?? odsCellText(c[2] || '');
        else if (type === 'boolean') val = attr(c[1], 'office:boolean-value') === 'true' ? 'TRUE' : 'FALSE';
        else if (type === 'date') val = attr(c[1], 'office:date-value') ?? odsCellText(c[2] || '');
        else if (type === 'time') val = attr(c[1], 'office:time-value') ?? odsCellText(c[2] || '');
        else val = odsCellText(c[2] || '');
        if (val === '') { pendingCells += rep; continue; }
        while (pendingCells > 0 && row.length < MAX_COLUMNS) { row.push(''); pendingCells--; }
        pendingCells = 0;
        for (let k = 0; k < Math.min(rep, MAX_COLUMNS) && row.length < MAX_COLUMNS; k++) row.push(val);
      }
      if (!row.length) { pendingRows += rowRep; continue; }
      while (pendingRows > 0 && rows.length < MAX_ROWS) { rows.push([]); pendingRows--; }
      pendingRows = 0;
      for (let k = 0; k < Math.min(rowRep, MAX_ROWS) && rows.length < MAX_ROWS; k++) rows.push(row.slice());
    }
    sheets.push({ name, rows });
  }
  return sheets;
}
async function readOds(bytes, inflate) {
  const entries = zipEntries(bytes), e = entries.find((x) => x.name === 'content.xml');
  if (!e) throw new Error("This isn't an OpenDocument spreadsheet (.ods)");
  const sheets = parseOdsTables(utf8(await zipRead(bytes, e, inflate)));
  if (!sheets.length) throw new Error('This spreadsheet has no sheets');
  return sheets;
}

// ── Any supported file ────────────────────────────────────────────────────────────────────
const EXTENSIONS = ['.csv', '.tsv', '.tab', '.txt', '.json', '.xlsx', '.ods'];
const extOf = (name) => { const i = String(name).lastIndexOf('.'); return i > 0 ? String(name).slice(i).toLowerCase() : ''; };
// → [{ name, rows }] (one entry for text formats).
async function readFile(name, bytes, inflate) {
  const ext = extOf(name);
  if (ext === '.xlsx' || ext === '.xlsm') return readXlsx(bytes, inflate);
  if (ext === '.ods') return readOds(bytes, inflate);
  if (ext === '.xls') throw new Error('Old .xls workbooks are not supported: save it as .xlsx or .csv first');
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const names = zipEntries(bytes).map((e) => e.name);
    if (names.includes('xl/workbook.xml')) return readXlsx(bytes, inflate);
    if (names.includes('content.xml')) return readOds(bytes, inflate);
  }
  return [{ name: '', rows: rowsFromText(utf8(bytes), ext) }];
}

// ── The analysed data, canonically ─────────────────────────────────────────────────────────
// CSV with a header row, one row per observation in file order, numbers in their shortest
// round-trip form (String(Number)), fields quoted only when they hold , " CR or LF (quotes
// doubled), every line ending in LF, UTF-8. Its SHA-256 is the report's "data hash".
const csvField = (v) => { const s = typeof v === 'number' ? String(v) : String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const canonicalCsv = (header, rows) => [header, ...rows].map((r) => r.map(csvField).join(',')).join('\n') + '\n';

Object.assign(exports, {
  MAX_ROWS, MAX_COLUMNS, EXTENSIONS, extOf, isMissing, toNumber, columnInfo, parseDelimited, rowsFromText, rowsFromJSON,
  tableFromRows, zipEntries, zipRead, xlsxSharedStrings, parseXlsxSheet, readXlsx, parseOdsTables, readOds, readFile, canonicalCsv, csvField,
});
