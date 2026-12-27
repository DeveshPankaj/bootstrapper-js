// ESP Workbench › MicroPython examples: reading examples/index.json, the settings an example
// offers (single-line assignments near its top), and a small Python highlighter.
// Pure: unit-tested in testing/unit/esp-workbench.test.ts.
//
// A setting is a line `NAME = <value>` at the start of a line. Its value is a Python literal or
// one of the chip-dependent forms the examples use:
//   {"ESP32": 2, "ESP32C3": 8}.get(CHIP, 2)  (or .get(CHIP): None)      9 if CHIP in ("ESP32C3", "ESP32C6") else 0
//   CHIP in ("ESP32S3", "ESP32C3")
// Changing a setting replaces that one line with a literal; the file's other lines are never
// touched, and values are checked against the setting's kind first (never spliced as code).

const CHIPS = ['ESP32', 'ESP32S2', 'ESP32S3', 'ESP32C2', 'ESP32C3', 'ESP32C5', 'ESP32C6', 'ESP32H2', 'ESP32P4'];
const KINDS = ['pin', 'number', 'bool', 'text', 'password', 'choice', 'uuid', 'url'];
const NAME_RE = /^[A-Z_][A-Z0-9_]{0,39}$/;
const ID_RE = /^[a-z0-9_]{1,40}$/;
const ICON_RE = /^[a-z0-9_]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_RE = /^https?:\/\/[^\s"'\\]+$/;
// More files an example puts on the board (a package): relative paths, at most three deep.
const FILE_RE = /^[a-z0-9_]+(?:\/[a-z0-9_]+){0,2}\.(?:py|json|txt)$/;
const MAX_FILES = 40;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_EXAMPLES = 200;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const strList = (v, max, each) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, max).map((x) => x.slice(0, each)) : []);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

// 'ESP32C3 module with ESP32-C3' (os.uname().machine on a real C3), 'ESP32-C3' (esptool) → 'ESP32C3'.
function chipOf(s) {
  if (!s) return null;
  const all = String(s).toUpperCase().replace(/-/g, '').match(/ESP32(?:[SCHP]\d)?/g);
  const c = all && all[all.length - 1];
  return c && CHIPS.includes(c) ? c : null;
}
const chipLabel = (c) => (c === 'ESP32' ? 'ESP32' : c ? c.replace(/^ESP32/, 'ESP32-') : '');

function checkSetting(s, problems, where) {
  if (!s || typeof s !== 'object') { problems.push(`${where}: a setting isn't an object`); return null; }
  if (typeof s.name !== 'string' || !NAME_RE.test(s.name)) { problems.push(`${where}: bad setting name ${JSON.stringify(s.name)}`); return null; }
  if (!KINDS.includes(s.kind)) { problems.push(`${where}: ${s.name} has an unknown kind ${JSON.stringify(s.kind)}`); return null; }
  const out = { name: s.name, label: str(s.label, 60) || s.name, kind: s.kind, hint: str(s.hint, 160) };
  if (s.kind === 'number') { out.min = num(s.min); out.max = num(s.max); out.step = num(s.step); }
  if (s.kind === 'choice') {
    out.options = Array.isArray(s.options) ? s.options.filter((o) => typeof o === 'string' || num(o) !== undefined).slice(0, 20) : [];
    if (!out.options.length) { problems.push(`${where}: ${s.name} has no options`); return null; }
  }
  if (['text', 'password', 'uuid', 'url'].includes(s.kind)) {
    out.maxLength = Math.min(num(s.maxLength) || 64, 64);
    out.minLength = Math.max(0, Math.min(num(s.minLength) || 0, out.maxLength));
    if (s.optional === true) out.optional = true; // empty is allowed too (minLength is for the rest)
  }
  return out;
}

// The index, checked: entries that don't follow the rules are left out and listed in problems.
function checkIndex(raw) {
  const problems = [];
  const data = raw && typeof raw === 'object' ? raw : {};
  const categories = (Array.isArray(data.categories) ? data.categories : [])
    .filter((c) => Array.isArray(c) && typeof c[0] === 'string' && ID_RE.test(c[0]) && typeof c[1] === 'string')
    .slice(0, 20).map(([id, label]) => ({ id, label: label.slice(0, 40) }));
  const cats = new Set(categories.map((c) => c.id));
  const ids = new Set();
  const examples = [];
  for (const e of (Array.isArray(data.examples) ? data.examples : []).slice(0, MAX_EXAMPLES)) {
    const where = e && typeof e.id === 'string' ? e.id : `#${examples.length + 1}`;
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !ID_RE.test(e.id)) { problems.push(`${where}: bad id`); continue; }
    if (ids.has(e.id)) { problems.push(`${where}: the id is used twice`); continue; }
    if (e.file !== `${e.id}.py`) { problems.push(`${where}: the file must be ${e.id}.py`); continue; }
    if (!cats.has(e.category)) { problems.push(`${where}: unknown category ${JSON.stringify(e.category)}`); continue; }
    if (typeof e.title !== 'string' || !e.title) { problems.push(`${where}: no title`); continue; }
    const settings = [], names = new Set();
    for (const s of (Array.isArray(e.settings) ? e.settings : []).slice(0, 12)) {
      const c = checkSetting(s, problems, where);
      if (c && !names.has(c.name)) { names.add(c.name); settings.push(c); }
    }
    const files = [];
    for (const f of (Array.isArray(e.files) ? e.files : []).slice(0, MAX_FILES)) {
      if (typeof f !== 'string' || !FILE_RE.test(f) || f === e.file || files.includes(f)) { problems.push(`${where}: bad file ${JSON.stringify(f)}`); continue; }
      files.push(f);
    }
    ids.add(e.id);
    examples.push({
      id: e.id, file: e.file, category: e.category, title: e.title.slice(0, 60),
      icon: typeof e.icon === 'string' && ICON_RE.test(e.icon) ? e.icon : 'code',
      summary: str(e.summary, 200), about: str(e.about, 800), warn: str(e.warn, 400),
      needs: strList(e.needs, 6, 160), chips: strList(e.chips, CHIPS.length, 12).filter((c) => CHIPS.includes(c)),
      tags: strList(e.tags, 6, 20), settings, files,
    });
  }
  return { categories, examples, problems };
}

const compatible = (ex, chip) => !chip || !ex.chips.length || ex.chips.includes(chip);

// ── Setting lines ───────────────────────────────────────────────────────────────────────────
// Splits `value  # comment` at the first # outside a string.
function splitComment(rest) {
  let q = null;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; } else if (c === '"' || c === "'") q = c;
    else if (c === '#') return [rest.slice(0, i).trimEnd(), rest.slice(i)];
  }
  return [rest.trimEnd(), ''];
}

function findLine(lines, name) {
  const re = new RegExp(`^${name}\\s*=\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m) { const [value, comment] = splitComment(m[1]); return { index: i, value, comment }; }
  }
  return null;
}

const STR_ESC = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'", 0: '\0' };
// A Python literal the examples use: numbers, True/False/None, short strings. undefined otherwise.
function parseLiteral(src) {
  const s = src.trim();
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?(\d+\.\d*|\.\d+|\d+(\.\d*)?[eE][+-]?\d+)$/.test(s)) return parseFloat(s);
  if (/^0[xX][0-9a-fA-F]+$/.test(s)) return parseInt(s, 16);
  if (s === 'True') return true;
  if (s === 'False') return false;
  if (s === 'None') return null;
  const q = s[0];
  if (s.length < 2 || (q !== '"' && q !== "'") || s[s.length - 1] !== q) return undefined;
  let out = '';
  for (let i = 1; i < s.length - 1; i++) {
    const c = s[i];
    if (c === q) return undefined; // the string ended earlier: an expression, not one literal
    if (c === '\\') { const e = s[++i]; if (i >= s.length - 1) return undefined; out += e in STR_ESC ? STR_ESC[e] : `\\${e}`; } else out += c;
  }
  return out;
}
const chipList = (src) => (src.match(/["'](\w+)["']/g) || []).map((x) => x.slice(1, -1));

// What a setting's line gives on this chip: { value, auto } (auto: it depends on the chip), or
// null when the line isn't one of the forms above.
function resolveValue(value, chip) {
  let m = /^\{(.*)\}\.get\(CHIP(?:,\s*(.+))?\)$/.exec(value);
  if (m) {
    const map = {};
    for (const e of m[1].matchAll(/["'](\w+)["']\s*:\s*([^,}]+)/g)) map[e[1]] = parseLiteral(e[2]);
    const fallback = m[2] === undefined ? null : parseLiteral(m[2]);
    if (fallback === undefined || Object.values(map).some((v) => v === undefined)) return null;
    return { value: chip && chip in map ? map[chip] : fallback, auto: true, map, fallback };
  }
  m = /^(.+?)\s+if\s+CHIP\s+in\s+\(([^)]*)\)\s+else\s+(.+)$/.exec(value);
  if (m) {
    const a = parseLiteral(m[1]), b = parseLiteral(m[3]);
    if (a === undefined || b === undefined) return null;
    return { value: chip && chipList(m[2]).includes(chip) ? a : b, auto: true };
  }
  m = /^CHIP\s+in\s+\(([^)]*)\)$/.exec(value);
  if (m) return { value: !!chip && chipList(m[1]).includes(chip), auto: true };
  const v = parseLiteral(value);
  return v === undefined ? null : { value: v, auto: false };
}

// Every setting's value in this code on this chip: { NAME: { value, auto } | null }.
function settingValues(code, ex, chip) {
  const lines = String(code).split('\n'), out = {};
  for (const s of ex.settings) {
    const l = findLine(lines, s.name);
    out[s.name] = l ? resolveValue(l.value, chip) : null;
  }
  return out;
}

// A value as the Python literal for its setting, or { error }.
function literal(s, v) {
  if (s.kind === 'pin') {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? parseInt(v, 10) : v;
    if (n === null) return { text: 'None' };
    if (!Number.isInteger(n) || n < 0 || n > 56) return { error: 'a GPIO number from 0 to 56' };
    return { text: String(n) };
  }
  if (s.kind === 'number') {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    if (typeof n !== 'number' || !Number.isFinite(n)) return { error: 'a number' };
    if (s.min !== undefined && n < s.min) return { error: `at least ${s.min}` };
    if (s.max !== undefined && n > s.max) return { error: `at most ${s.max}` };
    const whole = s.step === undefined ? Number.isInteger(s.min === undefined ? 0 : s.min) && Number.isInteger(s.max === undefined ? 0 : s.max) : Number.isInteger(s.step);
    if (whole && !Number.isInteger(n)) return { error: 'a whole number' };
    return { text: String(n) };
  }
  if (s.kind === 'bool') {
    if (typeof v !== 'boolean') return { error: 'on or off' };
    return { text: v ? 'True' : 'False' };
  }
  if (s.kind === 'choice') {
    const o = s.options.find((x) => String(x) === String(v));
    if (o === undefined) return { error: `one of ${s.options.join(', ')}` };
    return { text: typeof o === 'number' ? String(o) : JSON.stringify(o) };
  }
  if (typeof v !== 'string') return { error: 'text' };
  if (CONTROL_RE.test(v)) return { error: 'text without control characters' };
  if (v.length > s.maxLength) return { error: `at most ${s.maxLength} characters` };
  if (v.length < s.minLength && !(s.optional && v === '')) return { error: `${s.optional ? 'empty, or ' : ''}at least ${s.minLength} characters` };
  if (s.kind === 'uuid' && !UUID_RE.test(v)) return { error: 'a UUID like 2f234454-cf6d-4a0f-adf2-f4911ba9ffa6' };
  if (s.kind === 'url' && !URL_RE.test(v)) return { error: 'a link starting with http:// or https://' };
  return { text: JSON.stringify(v) };
}

// The code with the given settings ({ NAME: value }) written into their lines: { code, changed
// (line indexes), errors: { NAME: message } }. Settings not in values are left alone.
function applySettings(code, ex, values) {
  const lines = String(code).split('\n'), changed = [], errors = {};
  for (const s of ex.settings) {
    if (!values || !Object.prototype.hasOwnProperty.call(values, s.name) || values[s.name] === undefined) continue;
    const l = findLine(lines, s.name);
    if (!l) { errors[s.name] = 'not in the file'; continue; }
    const lit = literal(s, values[s.name]);
    if (lit.error) { errors[s.name] = lit.error; continue; }
    const line = `${s.name} = ${lit.text}${l.comment ? `  ${l.comment}` : ''}`;
    if (line !== lines[l.index]) { lines[l.index] = line; changed.push(l.index); }
  }
  return { code: lines.join('\n'), changed, errors };
}

// ── Highlighting ────────────────────────────────────────────────────────────────────────────
const KEYWORDS = new Set('and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' '));
const CONSTANTS = new Set(['True', 'False', 'None']);
const BUILTINS = new Set(('abs all any bool bytearray bytes callable chr dict divmod enumerate Exception filter float getattr hasattr hex id int '
  + 'isinstance iter KeyboardInterrupt len list map max memoryview min next object open ord OSError pow print range repr reversed round '
  + 'set setattr sorted str sum super tuple type TypeError UnicodeError ValueError ImportError zip').split(' '));
const TOKEN = /(#[^\n]*)|((?:[rRbBuUfF]{1,2})?(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?))|(\b0[xX][0-9a-fA-F_]+\b|\b0[bB][01_]+\b|\b\d[\d_]*\.?\d*(?:[eE][+-]?\d+)?j?\b|\.\d+\b)|(@[A-Za-z_][\w.]*)|([A-Za-z_]\w*)|(\s+)|([\s\S])/y;

// Lines of [class, text] pieces; joining every piece's text with '\n' between lines gives the code
// back. Classes: c comment, s string, n number or constant, k keyword, b builtin, f defined name,
// d decorator, '' anything else.
function highlight(code) {
  const src = String(code);
  const lines = [[]];
  const push = (cls, text) => {
    const parts = text.split('\n');
    parts.forEach((p, i) => {
      if (i) lines.push([]);
      if (!p) return;
      const line = lines[lines.length - 1], last = line[line.length - 1];
      if (last && last[0] === cls) last[1] += p; else line.push([cls, p]);
    });
  };
  let nextIsName = false;
  TOKEN.lastIndex = 0;
  for (let m; TOKEN.lastIndex < src.length && (m = TOKEN.exec(src));) {
    if (m[1]) push('c', m[1]);
    else if (m[2]) push('s', m[2]);
    else if (m[3]) push('n', m[3]);
    else if (m[4]) push('d', m[4]);
    else if (m[5]) {
      const w = m[5];
      if (nextIsName) { push('f', w); nextIsName = false; continue; }
      push(KEYWORDS.has(w) ? 'k' : CONSTANTS.has(w) ? 'n' : BUILTINS.has(w) ? 'b' : '', w);
      if (w === 'def' || w === 'class') nextIsName = true;
      continue;
    } else push('', m[0]);
    if (!m[6]) nextIsName = false;
  }
  return lines;
}

exports.CHIPS = CHIPS;
exports.KINDS = KINDS;
exports.chipOf = chipOf;
exports.chipLabel = chipLabel;
exports.checkIndex = checkIndex;
exports.compatible = compatible;
exports.splitComment = splitComment;
exports.parseLiteral = parseLiteral;
exports.resolveValue = resolveValue;
exports.settingValues = settingValues;
exports.literal = literal;
exports.applySettings = applySettings;
exports.highlight = highlight;
