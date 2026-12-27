// ESP Workbench: Wireshark-style display filters for the Packets tab, parsed into a tree and
// evaluated against each packet's fields (never turned into code).
//   ble                                  the field exists (a protocol name is a field too)
//   ble.company == Apple                 ==  !=  >  <  >=  <=  (also eq ne gt lt ge le)
//   ble.name contains "Tag"              contains (case-insensitive), matches (a plain substring
//                                        list separated by |, no regular expressions)
//   adsb.alt > 30000 && !ble             && and || or ! not, parentheses
// Addresses compare without their separators and case (aa:bb… == AABB…). Strings may be quoted.
// parse(text) → { ok, ast } or { ok: false, error, at }; test(ast, packet) → boolean.
// Tests: testing/unit/esp-workbench.test.ts.

const OPS = { '==': 'eq', '!=': 'ne', '>': 'gt', '<': 'lt', '>=': 'ge', '<=': 'le', eq: 'eq', ne: 'ne', gt: 'gt', lt: 'lt', ge: 'ge', le: 'le', contains: 'contains', matches: 'matches' };
const MAX_LEN = 500;

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const two = src.slice(i, i + 2);
    if (['&&', '||', '==', '!=', '>=', '<='].includes(two)) { out.push({ t: 'op', v: two, at: i }); i += 2; continue; }
    if ('()!<>'.includes(c)) { out.push({ t: c === '(' || c === ')' ? c : 'op', v: c, at: i }); i++; continue; }
    if (c === '"') {
      let j = i + 1, s = '';
      while (j < src.length && src[j] !== '"') { if (src[j] === '\\' && j + 1 < src.length) j++; s += src[j]; j++; }
      if (j >= src.length) throw { message: 'Unterminated string', at: i };
      out.push({ t: 'str', v: s, at: i }); i = j + 1; continue;
    }
    const m = /^[A-Za-z0-9_.:\-+]+/.exec(src.slice(i));
    if (!m) throw { message: `Unexpected "${c}"`, at: i };
    out.push({ t: 'word', v: m[0], at: i });
    i += m[0].length;
  }
  return out;
}

function parse(text) {
  const src = String(text || '').trim();
  if (!src) return { ok: true, ast: null };
  if (src.length > MAX_LEN) return { ok: false, error: 'The filter is too long', at: MAX_LEN };
  let toks;
  try { toks = tokenize(src); } catch (e) { return { ok: false, error: e.message, at: e.at }; }
  let k = 0, depth = 0;
  const peek = () => toks[k], next = () => toks[k++];
  const isWord = (w) => peek() && peek().t === 'word' && peek().v.toLowerCase() === w;
  const fail = (msg, tok) => { throw { message: msg, at: tok ? tok.at : src.length }; };
  const orExpr = () => {
    let left = andExpr();
    while (peek() && ((peek().t === 'op' && peek().v === '||') || isWord('or'))) { next(); left = { or: [left, andExpr()] }; }
    return left;
  };
  const andExpr = () => {
    let left = notExpr();
    while (peek() && ((peek().t === 'op' && peek().v === '&&') || isWord('and'))) { next(); left = { and: [left, notExpr()] }; }
    return left;
  };
  const notExpr = () => {
    if (peek() && ((peek().t === 'op' && peek().v === '!') || isWord('not'))) { next(); return { not: notExpr() }; }
    return primary();
  };
  const primary = () => {
    const t = next();
    if (!t) fail('The filter ends too early');
    if (t.t === '(') {
      if (++depth > 32) fail('Too many parentheses', t);
      const e = orExpr();
      const c = next();
      if (!c || c.t !== ')') fail('Missing )', c);
      depth--;
      return e;
    }
    if (t.t !== 'word' || !/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/i.test(t.v)) fail(`Expected a field name, not "${t.v}"`, t);
    const field = t.v.toLowerCase();
    const o = peek();
    const op = o && ((o.t === 'op' && OPS[o.v] && o.v !== '!') ? OPS[o.v] : o.t === 'word' ? OPS[o.v.toLowerCase()] : null);
    if (!op || (o.t === 'word' && ['and', 'or', 'not'].includes(o.v.toLowerCase()))) return { has: field };
    next();
    const v = next();
    if (!v || (v.t !== 'word' && v.t !== 'str')) fail('Expected a value', v);
    return { cmp: op, field, value: v.v, quoted: v.t === 'str' };
  };
  try {
    const ast = orExpr();
    if (k < toks.length) fail(`Unexpected "${toks[k].v}"`, toks[k]);
    return { ok: true, ast };
  } catch (e) {
    return { ok: false, error: e.message || String(e), at: e.at == null ? 0 : e.at };
  }
}

const isAddr = (s) => /^([0-9a-f]{2}[:\-]){2,}[0-9a-f]{2}$/i.test(s);
const norm = (s) => String(s).toLowerCase().replace(isAddr(s) ? /[:\-]/g : /$^/, '');

function compare(op, actual, wanted) {
  if (actual == null) return false;
  if (op === 'contains') return String(actual).toLowerCase().includes(String(wanted).toLowerCase());
  if (op === 'matches') return String(wanted).toLowerCase().split('|').some((w) => w && String(actual).toLowerCase().includes(w));
  if (typeof actual === 'boolean') {
    const w = String(wanted).toLowerCase(), b = w === 'true' || w === '1' ? true : w === 'false' || w === '0' ? false : null;
    if (b == null) return false;
    return op === 'eq' ? actual === b : op === 'ne' ? actual !== b : false;
  }
  const wn = /^0x[0-9a-f]+$/i.test(wanted) ? parseInt(wanted, 16) : Number(wanted);
  if (typeof actual === 'number' && Number.isFinite(wn)) {
    switch (op) { case 'eq': return actual === wn; case 'ne': return actual !== wn; case 'gt': return actual > wn; case 'lt': return actual < wn; case 'ge': return actual >= wn; case 'le': return actual <= wn; default: return false; }
  }
  const a = norm(actual), w = norm(wanted);
  switch (op) { case 'eq': return a === w; case 'ne': return a !== w; case 'gt': return a > w; case 'lt': return a < w; case 'ge': return a >= w; case 'le': return a <= w; default: return false; }
}

// packet.fields: { 'ble.name': 'Tag', ble: true, 'frame.len': 30, … }.
function test(ast, packet) {
  if (!ast) return true;
  const f = packet.fields || {};
  if (ast.or) return test(ast.or[0], packet) || test(ast.or[1], packet);
  if (ast.and) return test(ast.and[0], packet) && test(ast.and[1], packet);
  if (ast.not) return !test(ast.not, packet);
  if (ast.has) return f[ast.has] != null && f[ast.has] !== false;
  return compare(ast.cmp, f[ast.field], ast.value);
}

exports.parse = parse;
exports.test = test;
